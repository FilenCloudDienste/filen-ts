// @vitest-environment happy-dom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, render, renderHook, screen } from "@testing-library/react"
import { toast } from "sonner"
import { slideRef } from "@filen/office/core/presentation"
import type { OpenInfo } from "@filen/office/dom/presentation"
import { IDLE_PRESENTATION, type PresentationDocument, type PresentationStore } from "@filen/office/react/presentation"
import "@/lib/i18n"

// Record Slide Show asks for the microphone before the show starts: an answer that comes after the deck closed, or
// after a later Record click, lets go of its microphone instead of leaving it on with nothing recording.

vi.mock("@/lib/storage/adapter", () => ({
	kvGetJson: () => Promise.resolve(null),
	kvSetJson: () => Promise.resolve(),
	kvDelete: () => Promise.resolve()
}))
vi.mock("@/lib/trustedLinks/trustedDomainsQuery", () => ({
	useTrustedDomainsQuery: () => ({ data: new Set<string>(), refetch: () => Promise.resolve() })
}))
vi.mock("@/lib/media/fullscreen", () => ({ fullscreenSupported: () => false }))
vi.mock("@/features/presentation/components/slideshow/deckSlideShow", () => ({ DeckSlideShow: () => null }))

const { useDeckPresentation } = await import("@/features/presentation/hooks/useDeckPresentation")

const SLIDES = [0].map(n => ({ ref: slideRef(256 + n), hidden: false }))
const INFO = { format: "pptx", slides: SLIDES, size: { cx: 9144000, cy: 6858000 }, customShows: [], editable: true } as unknown as OpenInfo
const deck: PresentationDocument = { ...IDLE_PRESENTATION, status: "ready", slides: SLIDES, info: INFO }
const store = {} as PresentationStore

interface Asked {
	readonly stopped: () => boolean
	readonly answer: () => void
}

const asked: Asked[] = []

beforeEach(() => {
	asked.length = 0

	vi.stubGlobal("MediaRecorder", { isTypeSupported: () => true })
	Object.defineProperty(navigator, "mediaDevices", {
		configurable: true,
		value: {
			getUserMedia: () =>
				new Promise(resolve => {
					let stopped = false
					const stream = {
						getTracks: () => [
							{
								stop: () => {
									stopped = true
								}
							}
						]
					}

					asked.push({
						stopped: () => stopped,
						answer: () => {
							resolve(stream)
						}
					})
				})
		}
	})
})

afterEach(() => {
	cleanup()
	vi.restoreAllMocks()
	vi.unstubAllGlobals()
	Reflect.deleteProperty(navigator, "mediaDevices")
})

function hook() {
	return renderHook(() =>
		useDeckPresentation({ store, deck, index: 0, go: () => undefined, focusSlide: { current: null }, editable: true })
	)
}

async function answer(which: Asked | undefined): Promise<void> {
	await act(async () => {
		which?.answer()
		await new Promise(resolve => setTimeout(resolve, 0))
	})
}

describe("Record Slide Show microphone", () => {
	it("lets go of a microphone granted after the deck closed", async () => {
		const { result, unmount } = hook()

		act(() => {
			result.current.startRecording?.()
		})
		unmount()
		await answer(asked[0])

		expect(asked).toHaveLength(1)
		expect(asked[0]?.stopped()).toBe(true)
	})

	it("records with the last Record click's microphone and lets go of the earlier one", async () => {
		const { result, unmount } = hook()

		act(() => {
			result.current.startRecording?.()
			result.current.startRecording?.()
		})
		await answer(asked[0])
		await answer(asked[1])

		expect(asked[0]?.stopped()).toBe(true)
		expect(asked[1]?.stopped()).toBe(false)
		expect(result.current.showing).toBe(true)

		// The deck closing under the recording lets go of its microphone too.
		unmount()
		expect(asked[1]?.stopped()).toBe(true)
	})

	it("says that the microphone is gone, and no longer that it records, when it ends while recording", async () => {
		const error = vi.spyOn(toast, "error").mockReturnValue(0)
		const track: { onended: (() => void) | null; stop: () => void } = { onended: null, stop: () => undefined }

		Object.defineProperty(navigator, "mediaDevices", {
			configurable: true,
			value: { getUserMedia: () => Promise.resolve({ getTracks: () => [track] }) }
		})

		const { result } = hook()

		await act(async () => {
			result.current.startRecording?.()
			await new Promise(resolve => setTimeout(resolve, 0))
		})
		expect(result.current.showing).toBe(true)
		expect(error).not.toHaveBeenCalled()

		const { rerender } = render(<>{result.current.layer}</>)

		expect(screen.getByRole("toolbar", { name: "Recording" })).toBeTruthy()

		act(() => track.onended?.())
		rerender(<>{result.current.layer}</>)
		expect(screen.queryByRole("toolbar", { name: "Recording" })).toBeNull()
		expect(error).toHaveBeenCalledExactlyOnceWith("The microphone isn't available. Allow microphone access to record narration.")
	})
})
