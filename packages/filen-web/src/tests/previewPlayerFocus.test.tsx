// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import { createElement } from "react"
import "@/lib/i18n"

// The preview player keeps the keyboard when its centre Play button or its notice goes. When playback fails it gives the keyboard up and
// leaves fullscreen: the failure's own buttons are outside the element in fullscreen and take no input there.

const source = vi.hoisted((): { status: string; silentCodec: string | null } => ({ status: "active", silentCodec: null }))

// The preview player without its source pipeline: the test drives the element and the playback status.
vi.mock("@/features/preview/hooks/usePreviewVideo", () => ({
	usePreviewVideo: () => ({
		controller: null,
		snapshot: { status: source.status, probe: null, decision: null, silentCodec: source.silentCodec, nativeAudio: null, audioIndex: -1 }
	})
}))
vi.mock("@/features/preview/hooks/usePreviewSubtitles", () => ({
	usePreviewSubtitles: () => ({ options: [], selected: "off", select: () => undefined, cues: null, failed: false })
}))
vi.mock("@/features/preview/components/mediaFailureState", () => ({
	MediaCannotStream: () => null,
	MediaContainerFailure: () => null,
	MediaFormatFailure: () => null,
	MediaPlaybackFailure: () => createElement("button", { type: "button" }, "Try again")
}))

import { registerAllActions } from "@/lib/keymap/actions"
import { VideoPlayer } from "@/features/preview/components/videoPlayer"
import { linkedFileItem } from "@/tests/fixtures/sdk"

registerAllActions()

const media = { paused: true, seeking: false, currentTime: 0 }
let focusVisible = false
let fullscreenElement: Element | null = null
const exitFullscreen = vi.fn(() => Promise.resolve())
const requestFullscreen = vi.fn(() => Promise.resolve())

function present<T>(value: T | null | undefined): T {
	if (value === null || value === undefined) {
		throw new Error("not found")
	}

	return value
}

function advance(ms: number): void {
	act(() => {
		vi.advanceTimersByTime(ms)
	})
}

function player(): HTMLElement {
	return present(document.querySelector<HTMLElement>("[data-preview-surface]"))
}

function video(): HTMLVideoElement {
	return present(player().querySelector("video"))
}

// The centre button comes before the control bar's own.
function centreButton(): HTMLElement {
	return present(screen.getAllByRole("button", { name: "Play" })[0])
}

function emit(...events: string[]): void {
	act(() => {
		for (const event of events) {
			video().dispatchEvent(new Event(event))
		}
	})
	// The element's state is read on the next frame.
	advance(20)
}

function element() {
	return createElement(VideoPlayer, { item: linkedFileItem("clip.mp4"), alt: "clip", downloadable: true, positionKey: "k" })
}

function openPaused(): ReturnType<typeof render> {
	const view = render(element())
	const target = video()

	Object.defineProperties(target, {
		paused: { configurable: true, get: () => media.paused },
		seeking: { configurable: true, get: () => media.seeking },
		readyState: { configurable: true, get: () => 4 },
		duration: { configurable: true, get: () => 600 },
		play: {
			configurable: true,
			value: () => {
				media.paused = false

				return Promise.resolve()
			}
		},
		pause: {
			configurable: true,
			value: () => {
				media.paused = true
			}
		}
	})
	emit("loadedmetadata", "durationchange", "canplay")

	return view
}

beforeEach(() => {
	vi.useFakeTimers()
	source.status = "active"
	source.silentCodec = null
	media.paused = true
	media.seeking = false
	focusVisible = false
	fullscreenElement = null
	exitFullscreen.mockClear()
	requestFullscreen.mockClear()
	Object.defineProperties(document, {
		fullscreenEnabled: { configurable: true, get: () => true },
		fullscreenElement: { configurable: true, get: () => fullscreenElement },
		exitFullscreen: { configurable: true, value: exitFullscreen }
	})
	Object.defineProperty(HTMLElement.prototype, "requestFullscreen", { configurable: true, value: requestFullscreen })

	const { matches } = Object.getOwnPropertyDescriptors(Element.prototype)

	vi.spyOn(Element.prototype, "matches").mockImplementation(function (this: Element, selector: string) {
		return selector === ":focus-visible"
			? focusVisible
			: (matches.value as (this: Element, selector: string) => boolean).call(this, selector)
	})
})

afterEach(() => {
	cleanup()
	vi.restoreAllMocks()
	vi.useRealTimers()

	for (const property of ["fullscreenEnabled", "fullscreenElement", "exitFullscreen"]) {
		Reflect.deleteProperty(document, property)
	}

	Reflect.deleteProperty(HTMLElement.prototype, "requestFullscreen")
})

describe("the preview player's centre Play button", () => {
	it("hands the video the keyboard at once, also where a click does not focus a button", () => {
		openPaused()
		fireEvent.click(centreButton())
		expect(document.activeElement).toBe(video())

		emit("play", "playing")
		expect(document.activeElement).toBe(video())

		fireEvent.keyDown(video(), { key: " ", code: "Space" })
		expect(media.paused).toBe(true)
	})

	it("pressed with the keyboard, lets the controls hide while the video plays", () => {
		openPaused()
		focusVisible = true
		act(() => {
			centreButton().focus()
		})
		fireEvent.click(centreButton())
		emit("play", "playing")
		advance(2600)
		expect(player().className).toContain("cursor-none")

		// A control focused with the keyboard still holds them.
		act(() => {
			screen.getByRole("button", { name: "Pause" }).focus()
		})
		advance(2600)
		expect(player().className).not.toContain("cursor-none")
	})

	it("focused, hands the video the keyboard when a seek puts the spinner in its place", () => {
		openPaused()
		focusVisible = true
		act(() => {
			centreButton().focus()
		})
		media.seeking = true
		emit("seeking")
		expect(document.activeElement).toBe(video())

		media.seeking = false
		emit("seeked")
		expect(document.activeElement).toBe(video())
	})

	it("focused, lets the controls hide when playback starts elsewhere", () => {
		openPaused()
		focusVisible = true
		act(() => {
			centreButton().focus()
		})
		media.paused = false
		emit("play", "playing")
		expect(document.activeElement).toBe(video())
		advance(2600)
		expect(player().className).toContain("cursor-none")
	})

	it("not focused, leaves the focus where it is", () => {
		openPaused()

		const slider = screen.getByRole("slider", { name: "Seek" })

		act(() => {
			slider.focus()
		})
		media.paused = false
		emit("play", "playing")
		expect(document.activeElement).toBe(slider)
	})
})

describe("the preview player's missing sound notice", () => {
	it("dismissed with the keyboard, hands the video the keyboard and lets the controls hide", () => {
		source.silentCodec = "ac3"
		openPaused()
		media.paused = false
		emit("play", "playing")
		focusVisible = true

		const dismiss = screen.getByRole("button", { name: "Dismiss" })

		act(() => {
			dismiss.focus()
		})
		advance(2600)
		expect(player().className).not.toContain("cursor-none")

		fireEvent.click(dismiss)
		expect(dismiss.isConnected).toBe(false)
		expect(document.activeElement).toBe(video())
		advance(2600)
		expect(player().className).toContain("cursor-none")

		fireEvent.keyDown(video(), { key: " ", code: "Space" })
		expect(media.paused).toBe(true)
	})
})

describe("the preview player when playback fails", () => {
	it("gives up the keyboard, so the arrow keys page instead of seeking the hidden video", () => {
		const view = openPaused()

		fireEvent.click(centreButton())
		emit("play")
		expect(document.activeElement).toBe(video())

		source.status = "failed"
		view.rerender(element())
		expect(document.activeElement).toBe(document.body)
	})

	it("gives it up too when the failure takes the focused centre button away", () => {
		const view = openPaused()

		act(() => {
			centreButton().focus()
		})
		source.status = "failed"
		view.rerender(element())
		expect(document.activeElement).toBe(document.body)
	})

	it("leaves the focus outside the player where it is", () => {
		const view = openPaused()
		const outside = document.body.appendChild(document.createElement("button"))

		outside.focus()
		source.status = "failed"
		view.rerender(element())
		expect(document.activeElement).toBe(outside)
		outside.remove()
	})
})

describe("the preview player in fullscreen", () => {
	function showFullscreen(target: Element | null): void {
		act(() => {
			fullscreenElement = target
			document.dispatchEvent(new Event("fullscreenchange"))
		})
	}

	it("leaves it when playback fails, and gives up the keyboard only once it ended", () => {
		const view = openPaused()

		act(() => {
			video().focus()
		})
		showFullscreen(player())
		expect(exitFullscreen).not.toHaveBeenCalled()

		source.status = "failed"
		view.rerender(element())
		expect(exitFullscreen).toHaveBeenCalledTimes(1)
		expect(requestFullscreen).not.toHaveBeenCalled()
		// Nothing outside the fullscreen element can take the focus yet.
		expect(document.activeElement).toBe(video())

		showFullscreen(null)
		expect(document.activeElement).toBe(document.body)
	})

	it("leaves it when the request is granted only after playback failed", () => {
		source.status = "unsupported"
		openPaused()
		expect(exitFullscreen).not.toHaveBeenCalled()

		showFullscreen(player())
		expect(exitFullscreen).toHaveBeenCalledTimes(1)
	})

	it("keeps a fullscreen of the whole page", () => {
		const view = openPaused()

		showFullscreen(document.documentElement)
		source.status = "failed"
		view.rerender(element())
		expect(exitFullscreen).not.toHaveBeenCalled()
	})
})
