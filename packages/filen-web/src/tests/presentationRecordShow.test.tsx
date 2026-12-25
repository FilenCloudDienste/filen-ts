// @vitest-environment happy-dom

import { afterEach, describe, expect, it, vi } from "vitest"
import { useEffect } from "react"
import { act, cleanup, fireEvent, render, renderHook, screen } from "@testing-library/react"
import { slideRef, type DeckOp, type InsertedImage, type SlideRef } from "@filen/office/core/presentation"
import type { CommandResult, MediaInsertSource } from "@filen/office/dom/presentation"
import {
	NarrationRecorder,
	RehearsalClock,
	type PresentationDocument,
	type ShowController,
	type ShowEvent,
	type TakeRecorder
} from "@filen/office/react/presentation"
import { RehearsalBar } from "@/features/presentation/components/slideshow/rehearsalBar"
import { openNarration, useRehearsal, type Rehearsal } from "@/features/presentation/components/slideshow/rehearsal"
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

// After lose() no recorder starts, as MediaRecorder on an ended microphone.
function recorder(): { readonly recorder: NarrationRecorder; readonly made: FakeRecorder[]; readonly lose: () => void } {
	const made: FakeRecorder[] = []
	let lost = false
	const stream = { getTracks: () => [{ stop: () => undefined }] }

	return {
		made,
		lose: () => {
			lost = true
		},
		recorder: new NarrationRecorder(stream, "audio/mp4", () => {
			const next = new FakeRecorder()

			if (lost)
				next.start = () => {
					throw new DOMException("inactive stream", "NotSupportedError")
				}

			made.push(next)

			return next
		})
	}
}

// A running rehearsal with its bar drawn, driven by the show's events at the times given.
function running(narration?: NarrationRecorder) {
	const listeners = new Map<string, Set<(event: ShowEvent) => void>>()
	const controller = {
		on: (type: string, listener: (event: ShowEvent) => void) => {
			const set = listeners.get(type) ?? new Set()

			listeners.set(type, set.add(listener))

			return () => set.delete(listener)
		}
	} as unknown as ShowController
	const deck = { session: {}, info: { format: "pptx" } } as unknown as PresentationDocument
	const now = vi.spyOn(performance, "now").mockReturnValue(0)
	const hook: { current: Rehearsal | undefined } = { current: undefined }

	function Host() {
		const rehearsal = useRehearsal({ deck, editable: true, returnFocus: () => null })

		useEffect(() => {
			hook.current = rehearsal
		})

		return (
			<>
				{rehearsal.bar}
				{rehearsal.prompt}
			</>
		)
	}

	render(<Host />)
	act(() => {
		hook.current?.begin(narration)
	})
	act(() => {
		hook.current?.attach(controller)
	})

	const emit = (at: number, ...events: ShowEvent[]): void => {
		now.mockReturnValue(at)
		act(() => {
			for (const event of events) for (const listener of listeners.get(event.type) ?? []) listener(event)
		})
	}

	return {
		emit,
		microphoneLost: (): void => {
			act(() => {
				hook.current?.microphoneLost()
			})
		},
		click: (at: number, name: string): void => {
			now.mockReturnValue(at)
			fireEvent.click(screen.getByRole("button", { name }))
		},
		finish: async (at: number): Promise<void> => {
			now.mockReturnValue(at)
			await act(async () => {
				hook.current?.finish()
				await Promise.resolve()
				await Promise.resolve()
			})
		}
	}
}

const slideEvent = (index: number): ShowEvent => ({ type: "slide", index, slide: slideRef(256 + index), step: 0, steps: 0 })
const END: ShowEvent = { type: "screen", screen: "end" }
// The player shows its stage again just before it says which slide it went to.
const STAGE: ShowEvent = { type: "screen", screen: "slide" }

describe("the rehearsal's times", () => {
	it("starts the slide's time from zero when the slide changes while timing is paused", () => {
		const show = running()

		show.emit(0, slideEvent(0))
		show.click(45_000, "Pause timing")
		expect(screen.getByLabelText("Slide time").textContent).toBe("0:45")

		show.emit(50_000, slideEvent(1))
		expect(screen.getByLabelText("Slide time").textContent).toBe("0:00")
		expect(screen.getByLabelText("Total time").textContent).toBe("0:45")
	})
})

describe("back from the end screen while recording", () => {
	it("times the slide gone to with its narration, pauses both, and keeps the last slide's take", async () => {
		const { recorder: narration, made } = recorder()
		const stop = vi.spyOn(narration, "stop")
		const show = running(narration)

		show.emit(0, slideEvent(0))
		show.emit(10_000, slideEvent(1))
		show.emit(12_000, END)
		show.emit(20_000, STAGE, slideEvent(0))
		expect(made).toHaveLength(3)

		show.click(25_000, "Pause recording")
		expect(made[2]?.state).toBe("paused")
		expect(screen.getByRole("status").textContent).toBe("Paused")

		show.click(60_000, "Resume recording")
		expect(made[2]?.state).toBe("recording")
		show.emit(85_000, END)
		await show.finish(90_000)

		const takes = await (stop.mock.results[0]?.value as ReturnType<NarrationRecorder["stop"]>)

		expect([...takes].map(([slide, take]) => [slide, take.durationMs])).toEqual(
			expect.arrayContaining([
				[slideRef(256), 30_000],
				[slideRef(257), 2_000]
			])
		)
		// 10 + 2 + 30 seconds, the end screen left out.
		expect(screen.getByRole("alertdialog", { name: "Keep the recording?" }).textContent).toContain("0:42")
	})

	it("records the last slide again when the show only steps back to it", async () => {
		const { recorder: narration, made } = recorder()
		const stop = vi.spyOn(narration, "stop")
		const show = running(narration)

		show.emit(0, slideEvent(0))
		show.emit(4_000, END)
		show.emit(10_000, { type: "screen", screen: "slide", returned: true })
		expect(made[1]?.state).toBe("recording")
		expect(screen.getByLabelText("Slide time").textContent).toBe("0:00")

		await show.finish(17_000)

		const takes = await (stop.mock.results[0]?.value as ReturnType<NarrationRecorder["stop"]>)

		expect(takes.get(slideRef(256))?.durationMs).toBe(7_000)
	})

	it("keeps the last slide's take when the show steps back through it to the slide before", async () => {
		const { recorder: narration } = recorder()
		const stop = vi.spyOn(narration, "stop")
		const kept = vi.spyOn(RehearsalClock.prototype, "timings")
		const show = running(narration)

		show.emit(0, slideEvent(0))
		show.emit(10_000, slideEvent(1))
		show.emit(30_000, END)
		show.emit(40_000, { type: "screen", screen: "slide", returned: true })
		show.emit(40_250, slideEvent(0))
		await show.finish(45_250)

		const takes = await (stop.mock.results[0]?.value as ReturnType<NarrationRecorder["stop"]>)

		expect(takes.get(slideRef(256))?.durationMs).toBe(5_000)
		expect(takes.get(slideRef(257))?.durationMs).toBe(20_000)
		expect(kept.mock.results[0]?.value).toEqual(
			new Map([
				[slideRef(256), 5_000],
				[slideRef(257), 20_000]
			])
		)
	})
})

describe("the microphone gone while recording", () => {
	it("offers the takes made before it with every slide's time", async () => {
		const { recorder: narration, lose } = recorder()
		const show = running(narration)

		show.emit(0, slideEvent(0))
		show.emit(4_000, slideEvent(1))
		lose()
		show.emit(7_000, slideEvent(2))
		show.emit(9_000, END)
		await show.finish(10_000)

		const text = screen.getByRole("alertdialog", { name: "Keep the recording?" }).textContent

		expect(text).toContain("0:09")
		expect(text).toContain("2 slides")
	})

	it("no longer says it records, times the slides on, and still offers the takes", async () => {
		const { recorder: narration, lose } = recorder()
		const show = running(narration)

		show.emit(0, slideEvent(0))
		show.emit(4_000, slideEvent(1))
		expect(screen.getByRole("status").textContent).toBe("Recording")

		lose()
		show.microphoneLost()
		expect(screen.queryByRole("status")).toBeNull()
		expect(screen.getByRole("toolbar", { name: "Rehearsal" })).toBeTruthy()

		show.click(6_000, "Pause timing")
		show.click(16_000, "Resume timing")
		show.emit(19_000, END)
		await show.finish(20_000)

		const text = screen.getByRole("alertdialog", { name: "Keep the recording?" }).textContent

		expect(text).toContain("0:09")
		expect(text).toContain("2 slides")
	})

	it("says so once while it records, and no more once the recording ended", async () => {
		const streams: { active: boolean; readonly track: { onended: (() => void) | null; stop: () => void } }[] = []
		const made: string[] = []

		class Recorder extends FakeRecorder {
			static readonly isTypeSupported = (): boolean => true

			constructor(_stream: unknown, options: { readonly mimeType: string }) {
				super()
				made.push(options.mimeType)
			}
		}

		vi.stubGlobal("MediaRecorder", Recorder)
		Object.defineProperty(navigator, "mediaDevices", {
			configurable: true,
			value: {
				getUserMedia: () => {
					const track = { onended: null, stop: vi.fn() }
					const stream = { active: true, track, getTracks: () => [track] }

					streams.push(stream)

					return Promise.resolve(stream)
				}
			}
		})

		try {
			const lost = vi.fn()
			const narration = await openNarration(lost)
			const [stream] = streams

			if (typeof narration === "string" || stream === undefined) throw new Error("no recorder")

			narration.slide(slideRef(256), 0)
			narration.slide(slideRef(257), 4_000)
			expect(lost).not.toHaveBeenCalled()

			// Safari would start a recorder on the ended microphone, and record nothing over the take there is.
			stream.active = false
			vi.spyOn(performance, "now").mockReturnValue(6_000)
			stream.track.onended?.()
			expect(lost).toHaveBeenCalledOnce()
			narration.slide(slideRef(256), 7_000)
			expect(made).toHaveLength(2)

			const takes = await narration.stop(9_000)

			expect(takes.get(slideRef(256))?.durationMs).toBe(4_000)
			// Chromium leaves the recorder running: the take ends with the microphone all the same.
			expect(takes.get(slideRef(257))?.durationMs).toBe(2_000)
			expect(stream.track.stop).toHaveBeenCalledOnce()
			expect(stream.track.onended).toBeNull()
		} finally {
			vi.unstubAllGlobals()
			Reflect.deleteProperty(navigator, "mediaDevices")
		}
	})
})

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
