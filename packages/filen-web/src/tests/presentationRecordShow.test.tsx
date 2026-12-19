// @vitest-environment happy-dom

import { afterEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, fireEvent, render, renderHook, screen } from "@testing-library/react"
import { slideRef, type DeckOp, type InsertedImage, type SlideRef } from "@filen/office/core/presentation"
import type { CommandResult, MediaInsertSource } from "@filen/office/dom/presentation"
import {
	NarrationRecorder,
	RehearsalClock,
	type PresentationDocument,
	type ShowController,
	type TakeRecorder
} from "@filen/office/react/presentation"
import { RehearsalBar } from "@/features/presentation/components/slideshow/rehearsalBar"
import { useRehearsal } from "@/features/presentation/components/slideshow/rehearsal"
import "@/lib/i18n"

// Record Slide Show on the page: the bar pauses, resumes and repeats the narration with the timing and says it
// records; when the show ends, keeping the recording registers each slide's take and inserts it as the slide's
// narration with the timings, as one change.

const POSTER: InsertedImage = { bytes: new Uint8Array([1]), contentType: "image/png", width: 1, height: 1 }

vi.mock("@/features/presentation/hooks/useMediaInsert", () => ({ audioIcon: () => Promise.resolve(POSTER) }))

afterEach(() => {
	cleanup()
	vi.restoreAllMocks()
})

class FakeRecorder implements TakeRecorder {
	state: "inactive" | "recording" | "paused" = "inactive"
	readonly calls: string[] = []
	private readonly data: ((event: { readonly data: Blob }) => void)[] = []
	private readonly stops: (() => void)[] = []

	start(): void {
		this.state = "recording"
		this.calls.push("start")
	}

	pause(): void {
		this.state = "paused"
		this.calls.push("pause")
	}

	resume(): void {
		this.state = "recording"
		this.calls.push("resume")
	}

	stop(): void {
		this.state = "inactive"
		this.calls.push("stop")

		const data = new Blob([new Uint8Array(64)], { type: "audio/mp4" })

		queueMicrotask(() => {
			for (const listener of this.data) listener({ data })
			for (const listener of this.stops) listener()
		})
	}

	addEventListener(type: "dataavailable" | "stop" | "error", listener: never): void {
		if (type === "dataavailable") this.data.push(listener)
		else if (type === "stop") this.stops.push(listener)
	}
}

function recorder(): { readonly recorder: NarrationRecorder; readonly made: FakeRecorder[] } {
	const made: FakeRecorder[] = []
	const stream = { getTracks: () => [{ stop: () => undefined }] }

	return {
		made,
		recorder: new NarrationRecorder(stream, "audio/mp4", () => {
			const next = new FakeRecorder()

			made.push(next)

			return next
		})
	}
}

describe("Record Slide Show", () => {
	it("pauses, resumes and repeats the narration with the timing, and says it records", () => {
		const { recorder: narration, made } = recorder()
		const clock = new RehearsalClock(performance.now())

		narration.slide(slideRef(256), performance.now())
		clock.show(slideRef(256), performance.now())
		render(
			<RehearsalBar
				clock={clock}
				recorder={narration}
				controller={() => undefined}
			/>
		)

		expect(screen.getByRole("toolbar", { name: "Recording" })).toBeTruthy()
		expect(screen.getByRole("status").textContent).toBe("Recording")

		fireEvent.click(screen.getByRole("button", { name: "Pause recording" }))
		expect(made[0]?.state).toBe("paused")
		expect(screen.getByRole("status").textContent).toBe("Paused")

		fireEvent.click(screen.getByRole("button", { name: "Resume recording" }))
		expect(made[0]?.state).toBe("recording")

		fireEvent.click(screen.getByRole("button", { name: "Record this slide again" }))
		expect(made[0]?.state).toBe("inactive")
		expect(made[1]?.state).toBe("recording")
	})

	it("keeps each slide's take as its narration with the timings, as one change", async () => {
		const { recorder: narration } = recorder()
		const commands: DeckOp[] = []
		const sources: MediaInsertSource[] = []
		let id = 0
		const session = {
			registerMedia: (source: MediaInsertSource) => {
				sources.push(source)

				return Promise.resolve({ id: ++id, kind: "audio", contentType: "audio/mp4", size: 64, crc32: 1 })
			},
			command: (op: DeckOp): Promise<CommandResult> => {
				commands.push(op)

				return Promise.resolve({ ok: true, revision: 1, dirty: true })
			}
		}
		const deck = {
			session,
			info: { format: "pptx", size: { cx: 9_144_000, cy: 6_858_000 }, show: undefined }
		} as unknown as PresentationDocument
		const listeners = new Map<string, (event: never) => void>()
		const controller = {
			on: (type: string, listener: (event: never) => void) => {
				listeners.set(type, listener)

				return () => listeners.delete(type)
			}
		} as unknown as ShowController
		const now = vi.spyOn(performance, "now").mockReturnValue(0)
		const { result } = renderHook(() => useRehearsal({ deck, editable: true, returnFocus: () => null }))

		act(() => {
			result.current.begin(narration)
		})
		act(() => {
			result.current.attach(controller)
		})

		const show = (slide: SlideRef, at: number): void => {
			now.mockReturnValue(at)
			listeners.get("slide")?.({ type: "slide", slide } as never)
		}

		show(slideRef(256), 0)
		show(slideRef(257), 4000)
		now.mockReturnValue(6000)
		listeners.get("screen")?.({ type: "screen", screen: "end" } as never)

		const { rerender } = render(<>{result.current.prompt}</>)

		act(() => {
			result.current.finish()
		})
		await act(async () => {
			await Promise.resolve()
			await Promise.resolve()
		})
		rerender(<>{result.current.prompt}</>)

		expect(await screen.findByRole("alertdialog", { name: "Keep the recording?" })).toBeTruthy()

		fireEvent.click(screen.getByRole("button", { name: "Keep recording" }))
		await vi.waitFor(() => {
			expect(commands).toHaveLength(1)
		})

		expect(sources).toHaveLength(2)
		expect(sources[0]).toMatchObject({ kind: "file", file: { name: "Recorded narration.m4a", type: "audio/mp4" } })

		const [op] = commands

		expect(op).toMatchObject({
			family: "batch",
			ops: [
				{
					family: "media",
					kind: "insertNarration",
					slide: slideRef(256),
					shape: { name: "Recorded narration", xfrm: { x: 9_144_000 - 457_200, y: 6_858_000 - 457_200 } },
					media: { id: 1, poster: POSTER, durationMs: 4000 }
				},
				{ family: "media", kind: "insertNarration", slide: slideRef(257), media: { id: 2, durationMs: 2000 } },
				{
					family: "transition",
					kind: "setAdvance",
					timings: [
						{ slide: slideRef(256), afterMs: 4000 },
						{ slide: slideRef(257), afterMs: 2000 }
					]
				}
			]
		})
	})
})
