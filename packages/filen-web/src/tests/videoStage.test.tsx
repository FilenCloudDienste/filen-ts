// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import { createElement, useState, type ReactElement, type ReactNode } from "react"
import "@/lib/i18n"

const narrow = vi.hoisted(() => ({ value: false }))

vi.mock("@/features/shell/hooks/useIsNarrowViewport", () => ({ useIsNarrowViewport: () => narrow.value }))
vi.mock("@/lib/useWindowLayer", () => ({ useWindowLayer: vi.fn() }))

import { VideoStage, type VideoStageProps } from "@/components/media/video/videoStage"
import { ChoiceRow, StageCenterCard, StageNotice } from "@/components/media/video/stageCards"
import { TracksPopover } from "@/components/media/video/tracksPopover"
import { useStagePopupOpen } from "@/components/media/video/stageContext"
import type { VideoKeyAction } from "@/lib/media/videoKeys.logic"
import { useWindowLayer } from "@/lib/useWindowLayer"

let video: HTMLVideoElement | null = null

function props(overrides: Partial<VideoStageProps> = {}): VideoStageProps {
	return {
		title: "Movie",
		backLabel: "Back",
		onBack: () => undefined,
		videoLabel: "Movie",
		onVideo: element => {
			video = element
		},
		chapters: [],
		cues: null,
		cueOffset: 0,
		loading: false,
		hasNext: false,
		hasPrevious: false,
		trailing: () => null,
		holdControls: false,
		onAction: () => false,
		...overrides
	}
}

// jsdom's media element doesn't play: the stage reads these.
function playing(element: HTMLVideoElement): void {
	Object.defineProperty(element, "paused", { configurable: true, get: () => false })
	Object.defineProperty(element, "readyState", { configurable: true, get: () => 4 })
	Object.defineProperty(element, "duration", { configurable: true, get: () => 600 })
	fireEvent(element, new Event("play"))
}

function stageRoot(): HTMLElement {
	return screen.getByRole("dialog", { name: "Movie" })
}

function controlsHidden(): boolean {
	return stageRoot().className.includes("cursor-none")
}

function startPlaying(): void {
	const element = video

	if (element === null) {
		throw new Error("no video")
	}

	act(() => {
		playing(element)
	})
}

function Popup({ open }: { open: boolean }): ReactElement {
	useStagePopupOpen(open)

	return createElement("span", null, open ? "open" : "closed")
}

const CHOICES = [
	{ value: "a", label: "Small" },
	{ value: "b", label: "Normal" },
	{ value: "c", label: "Large" }
] as const

function Choices({ onChange }: { onChange: (value: string) => void }): ReactElement {
	const [value, setValue] = useState("b")

	return createElement(ChoiceRow<string>, {
		label: "Size",
		options: CHOICES,
		value,
		onChange: next => {
			setValue(next)
			onChange(next)
		}
	})
}

function radio(name: string): HTMLElement {
	return screen.getByRole("radio", { name })
}

// Every focus counts as a keyboard one, as Chromium counts a script's focus after a key press.
function mockFocusVisible(focusVisible: () => boolean): void {
	const { matches } = Object.getOwnPropertyDescriptors(Element.prototype)

	vi.spyOn(Element.prototype, "matches").mockImplementation(function (this: Element, selector: string) {
		return selector === ":focus-visible"
			? focusVisible()
			: (matches.value as (this: Element, selector: string) => boolean).call(this, selector)
	})
}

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

// The enabled seek slider: jsdom reports a duration only as stubbed.
function seekSlider(): HTMLInputElement {
	fireEvent(present(video), new Event("durationchange"))

	const slider = screen.getByRole<HTMLInputElement>("slider", { name: "Seek" })

	expect(slider.disabled).toBe(false)

	return slider
}

function rail(slider: HTMLElement): HTMLElement {
	return present(slider.parentElement)
}

// The picture's own click target.
function surface(): HTMLElement {
	return present(stageRoot().querySelector<HTMLElement>('.absolute.inset-0[aria-hidden="true"]'))
}

beforeEach(() => {
	vi.useFakeTimers()
	HTMLElement.prototype.setPointerCapture = vi.fn()
	HTMLElement.prototype.hasPointerCapture = vi.fn(() => true)
	narrow.value = false
	video = null
})

afterEach(() => {
	cleanup()
	vi.restoreAllMocks()
	vi.mocked(useWindowLayer).mockClear()
	vi.useRealTimers()
})

describe("VideoStage", () => {
	it("registers a black dark layer and reserves the window buttons on the right", () => {
		render(createElement(VideoStage, props()))

		const topBar = screen.getByRole("heading", { name: "Movie" }).parentElement

		// The layers' 56 px header line, which the window buttons centre on.
		expect(topBar?.className).toContain("h-[calc(3.5rem+env(safe-area-inset-top))]")
		expect(topBar?.className).toContain("calc(var(--window-inset-right)+0.75rem)")
		expect(topBar?.className).not.toContain("--window-inset-top")
		expect(useWindowLayer).toHaveBeenLastCalledWith({ background: "black", dark: true })
	})

	it("phone: the centre buttons take no pointer while the controls are hidden", () => {
		narrow.value = true
		render(createElement(VideoStage, props()))

		const element = video

		if (element === null) {
			throw new Error("no video")
		}

		act(() => {
			playing(element)
		})

		expect(screen.getAllByRole("button", { name: "Back 10 seconds" })[0]?.className).toContain("pointer-events-auto")

		act(() => {
			vi.advanceTimersByTime(3100)
		})

		expect(screen.getAllByRole("button", { name: "Back 10 seconds" })[0]?.className).toContain("pointer-events-none")
	})

	it("leaves Escape inside a popup to the popup, and takes it on the stage", () => {
		const onAction = vi.fn((_action: VideoKeyAction) => false)
		const onBack = vi.fn()

		render(
			createElement(
				VideoStage,
				props({
					onAction,
					onBack,
					trailing: (): ReactNode =>
						createElement("div", { "data-stage-popup": "" }, createElement("button", { type: "button" }, "inside"))
				})
			)
		)

		fireEvent.keyDown(screen.getByRole("button", { name: "inside" }), { key: "Escape", code: "Escape" })
		expect(onAction).not.toHaveBeenCalled()
		expect(onBack).not.toHaveBeenCalled()

		// Nothing of the caller's is open over the picture: Escape leaves the player.
		fireEvent.keyDown(stageRoot(), { key: "Escape", code: "Escape" })
		expect(onAction).toHaveBeenCalledWith({ type: "dismiss" })
		expect(onBack).toHaveBeenCalledTimes(1)
	})

	it("closes the caller's panel on Escape before the player", () => {
		const onBack = vi.fn()

		render(createElement(VideoStage, props({ onAction: action => action.type === "dismiss", onBack })))

		fireEvent.keyDown(stageRoot(), { key: "Escape", code: "Escape" })
		expect(onBack).not.toHaveBeenCalled()
	})

	it("fires a toggle once for a held key, and leaves a key a text field types", () => {
		const onAction = vi.fn((_action: VideoKeyAction) => true)

		render(
			createElement(
				VideoStage,
				props({
					onAction,
					trailing: (): ReactNode => createElement("input", { "aria-label": "field" })
				})
			)
		)

		fireEvent.keyDown(stageRoot(), { key: "c", code: "KeyC" })
		fireEvent.keyDown(stageRoot(), { key: "c", code: "KeyC", repeat: true })
		expect(onAction).toHaveBeenCalledTimes(1)
		expect(onAction).toHaveBeenCalledWith({ type: "toggleSubtitles" })

		fireEvent.keyDown(screen.getByRole("textbox", { name: "field" }), { key: "c", code: "KeyC" })
		expect(onAction).toHaveBeenCalledTimes(1)
	})

	it("drops a pending coalesced seek when the element is emptied (the next item)", () => {
		render(createElement(VideoStage, props()))

		const element = video

		if (element === null) {
			throw new Error("no video")
		}

		act(() => {
			playing(element)
		})
		element.currentTime = 100

		fireEvent.keyDown(stageRoot(), { key: "l", code: "KeyL" })
		fireEvent.keyDown(stageRoot(), { key: "l", code: "KeyL" })

		const afterFirst = element.currentTime

		fireEvent(element, new Event("emptied"))
		element.currentTime = 0

		act(() => {
			vi.advanceTimersByTime(500)
		})

		expect(afterFirst).toBe(110)
		expect(element.currentTime).toBe(0)
	})

	it("gives the keyboard back to the stage when a card closes", () => {
		const { rerender } = render(
			createElement(
				VideoStage,
				props({
					centerCard: createElement(StageCenterCard, {
						title: "Still watching?",
						onEscape: () => undefined,
						actions: createElement("button", { type: "button", "data-primary": "" }, "Continue")
					})
				})
			)
		)

		act(() => {
			vi.advanceTimersByTime(20)
		})

		expect(document.activeElement?.textContent).toBe("Continue")

		rerender(createElement(VideoStage, props({ centerCard: null })))

		act(() => {
			vi.advanceTimersByTime(50)
		})

		expect(document.activeElement).toBe(stageRoot())
	})

	it("takes the keyboard back when the focused Next button unmounts at the queue's end", () => {
		const { rerender } = render(createElement(VideoStage, props({ hasNext: true, onNext: () => undefined })))
		const next = screen.getByRole("button", { name: "Next episode" })

		next.focus()
		expect(document.activeElement).toBe(next)

		rerender(createElement(VideoStage, props({ hasNext: false, onNext: () => undefined })))
		expect(document.activeElement).toBe(stageRoot())
	})

	it("takes the keyboard back when a focused corner card button unmounts", () => {
		const { rerender } = render(
			createElement(VideoStage, props({ cornerCard: createElement("button", { type: "button" }, "Skip intro") }))
		)
		const skip = screen.getByRole("button", { name: "Skip intro" })

		skip.focus()
		expect(document.activeElement).toBe(skip)

		rerender(createElement(VideoStage, props({ cornerCard: null })))
		expect(document.activeElement).toBe(stageRoot())
	})

	it("leaves focus inside a stage popup when a control unmounts", () => {
		const trailing = (): ReactNode =>
			createElement("div", { "data-stage-popup": "" }, createElement("button", { type: "button" }, "inside"))
		const { rerender } = render(createElement(VideoStage, props({ hasNext: true, onNext: () => undefined, trailing })))
		const inside = screen.getByRole("button", { name: "inside" })

		inside.focus()
		rerender(createElement(VideoStage, props({ hasNext: false, onNext: () => undefined, trailing })))
		expect(document.activeElement).toBe(inside)
	})

	it("lets the controls hide while the stage itself holds a keyboard focus", () => {
		const { matches } = Object.getOwnPropertyDescriptors(Element.prototype)

		vi.spyOn(Element.prototype, "matches").mockImplementation(function (this: Element, selector: string) {
			return selector === ":focus-visible"
				? true
				: (matches.value as (this: Element, selector: string) => boolean).call(this, selector)
		})

		render(createElement(VideoStage, props({ trailing: () => createElement("button", { type: "button" }, "Tracks") })))
		startPlaying()
		fireEvent.focus(stageRoot())

		act(() => {
			vi.advanceTimersByTime(3100)
		})

		expect(controlsHidden()).toBe(true)

		// A control reached by keyboard holds them.
		fireEvent.focus(screen.getByRole("button", { name: "Tracks" }))
		expect(controlsHidden()).toBe(false)
		vi.restoreAllMocks()
	})

	it("holds the controls while a popup shows, and lets go however it closes", () => {
		const view = render(createElement(VideoStage, props({ trailing: () => createElement(Popup, { open: true }) })))

		startPlaying()
		act(() => {
			vi.advanceTimersByTime(3100)
		})
		expect(controlsHidden()).toBe(false)

		// Closed through its prop (no open-change event).
		view.rerender(createElement(VideoStage, props({ trailing: () => createElement(Popup, { open: false }) })))
		act(() => {
			vi.advanceTimersByTime(3100)
		})
		expect(controlsHidden()).toBe(true)

		view.rerender(createElement(VideoStage, props({ trailing: () => createElement(Popup, { open: true }) })))
		expect(controlsHidden()).toBe(false)

		// Unmounted with the bar when a failure replaces it.
		view.rerender(
			createElement(
				VideoStage,
				props({ trailing: () => createElement(Popup, { open: true }), failure: createElement("p", null, "Failed") })
			)
		)
		act(() => {
			vi.advanceTimersByTime(3100)
		})
		expect(controlsHidden()).toBe(true)
	})

	it("shows notices in a status region that was there before the text", () => {
		const view = render(createElement(VideoStage, props()))
		const region = screen.getByRole("status")

		expect(region.textContent).toBe("")

		view.rerender(createElement(VideoStage, props({ notice: createElement(StageNotice, null, "You're offline") })))
		expect(screen.getByRole("status")).toBe(region)
		expect(region.textContent).toBe("You're offline")
	})

	it("announces through a live region that was there before the text", () => {
		const view = render(createElement(VideoStage, props()))
		const region = stageRoot().querySelector("[aria-live=polite]")

		expect(region?.textContent).toBe("")

		view.rerender(createElement(VideoStage, props({ announcement: "Up next: Episode 2" })))
		expect(stageRoot().querySelector("[aria-live=polite]")).toBe(region)
		expect(region?.textContent).toBe("Up next: Episode 2")
	})

	it("ChoiceRow: one Tab stop on the checked radio; arrows and Home/End move and select, wrapping", () => {
		const onChange = vi.fn()

		render(createElement(Choices, { onChange }))

		expect(radio("Small").tabIndex).toBe(-1)
		expect(radio("Normal").tabIndex).toBe(0)
		expect(radio("Large").tabIndex).toBe(-1)

		radio("Normal").focus()
		fireEvent.keyDown(radio("Normal"), { key: "ArrowRight" })
		expect(document.activeElement).toBe(radio("Large"))
		expect(radio("Large").getAttribute("aria-checked")).toBe("true")
		expect(radio("Large").tabIndex).toBe(0)

		fireEvent.keyDown(radio("Large"), { key: "ArrowRight" })
		expect(document.activeElement).toBe(radio("Small"))
		expect(onChange).toHaveBeenLastCalledWith("a")

		fireEvent.keyDown(radio("Small"), { key: "ArrowUp" })
		expect(document.activeElement).toBe(radio("Large"))

		fireEvent.keyDown(radio("Large"), { key: "Home" })
		expect(document.activeElement).toBe(radio("Small"))
		fireEvent.keyDown(radio("Small"), { key: "End" })
		expect(document.activeElement).toBe(radio("Large"))
		expect(onChange).toHaveBeenLastCalledWith("c")
	})

	it("TracksPopover: arrows move focus without selecting a track", () => {
		const onAudio = vi.fn()

		const popover = createElement(TracksPopover, {
			label: "Tracks",
			audio: [
				{ id: "en", label: "English" },
				{ id: "de", label: "German", disabled: true },
				{ id: "fr", label: "French" }
			],
			audioValue: "en",
			onAudio,
			subtitles: [],
			subtitleValue: null,
			onSubtitle: () => undefined,
			onOpenChange: () => undefined,
			open: true
		})

		// Inside the stage: the popover portals into its container.
		render(createElement(VideoStage, props({ trailing: () => popover })))

		act(() => {
			vi.advanceTimersByTime(20)
		})

		expect(radio("English").tabIndex).toBe(0)
		expect(radio("French").tabIndex).toBe(-1)

		radio("English").focus()
		fireEvent.keyDown(radio("English"), { key: "ArrowDown" })
		// The disabled option is skipped.
		expect(document.activeElement).toBe(radio("French"))
		expect(onAudio).not.toHaveBeenCalled()
		expect(radio("English").getAttribute("aria-checked")).toBe("true")
	})
})

describe("VideoStage: using a control", () => {
	it("restarts the hide timer on a press of the bar", () => {
		const onInteraction = vi.fn()

		render(createElement(VideoStage, props({ onInteraction })))
		startPlaying()

		const forward = screen.getByRole("button", { name: "Forward 10 seconds" })

		advance(2500)
		fireEvent.pointerDown(forward, { pointerType: "touch" })
		fireEvent.pointerUp(forward, { pointerType: "touch" })
		expect(onInteraction).toHaveBeenCalled()

		advance(1000)
		expect(controlsHidden()).toBe(false)
		advance(2100)
		expect(controlsHidden()).toBe(true)
	})

	it("restarts the hide timer when a button is pressed by its own key", () => {
		const onInteraction = vi.fn()

		render(createElement(VideoStage, props({ onInteraction })))
		startPlaying()
		advance(3100)
		expect(controlsHidden()).toBe(true)

		// A click with no pointer: Space on a button a mouse click left focused.
		fireEvent.click(screen.getByRole("button", { name: "Forward 10 seconds" }))
		expect(controlsHidden()).toBe(false)
		expect(onInteraction).toHaveBeenCalled()
	})

	it("phone: restarts the hide timer on a press of the centre buttons", () => {
		narrow.value = true
		render(createElement(VideoStage, props()))
		startPlaying()
		advance(2500)

		const forward = screen.getByRole("button", { name: "Forward 10 seconds" })

		fireEvent.pointerDown(forward, { pointerType: "touch" })
		fireEvent.pointerUp(forward, { pointerType: "touch" })
		advance(1000)
		expect(controlsHidden()).toBe(false)
	})

	it.each(["pointerUp", "pointerCancel"] as const)("keeps the controls for an idle period after a long touch scrub ends (%s)", end => {
		mockFocusVisible(() => false)
		render(createElement(VideoStage, props()))
		startPlaying()

		const slider = seekSlider()

		fireEvent.pointerDown(rail(slider), { pointerType: "touch", pointerId: 1 })
		expect(document.activeElement).toBe(slider)
		advance(4000)
		expect(controlsHidden()).toBe(false)

		fireEvent[end](rail(slider), { pointerType: "touch", pointerId: 1 })
		advance(2900)
		expect(controlsHidden()).toBe(false)
		advance(200)
		expect(controlsHidden()).toBe(true)
	})

	it("keeps the controls through a long touch drag of the volume slider", () => {
		const onInteraction = vi.fn()

		render(createElement(VideoStage, props({ onInteraction })))
		startPlaying()

		const slider = screen.getByRole("slider", { name: "Volume" })

		fireEvent.pointerDown(slider, { pointerType: "touch", pointerId: 1 })
		onInteraction.mockClear()

		for (const value of ["0.8", "0.6", "0.4", "0.2"]) {
			advance(1000)
			fireEvent.change(slider, { target: { value } })
			expect(controlsHidden()).toBe(false)
		}

		expect(onInteraction).toHaveBeenCalledTimes(4)
		advance(3100)
		expect(controlsHidden()).toBe(true)
	})

	it.each([
		["Seek", "ArrowRight"],
		["Seek", "Home"],
		["Volume", "ArrowUp"]
	])("shows the controls for the %s slider's own %s, and counts it as an interaction", (name, key) => {
		const onInteraction = vi.fn()

		mockFocusVisible(() => false)
		render(createElement(VideoStage, props({ onInteraction })))
		startPlaying()
		seekSlider()

		const slider = screen.getByRole("slider", { name })

		slider.focus()
		advance(3100)
		expect(controlsHidden()).toBe(true)

		fireEvent.keyDown(slider, { key })
		expect(controlsHidden()).toBe(false)
		expect(onInteraction).toHaveBeenCalledTimes(1)
	})

	it("doesn't take the focus a drag of the seek bar gives for a keyboard focus", () => {
		mockFocusVisible(() => true)
		render(createElement(VideoStage, props({ trailing: () => createElement("button", { type: "button" }, "Tracks") })))
		startPlaying()

		const slider = seekSlider()

		fireEvent.pointerDown(rail(slider), { pointerType: "mouse", pointerId: 1 })
		expect(document.activeElement).toBe(slider)
		fireEvent.pointerUp(rail(slider), { pointerType: "mouse", pointerId: 1 })
		advance(3100)
		expect(controlsHidden()).toBe(true)

		// Tab still brings them back.
		act(() => {
			screen.getByRole("button", { name: "Tracks" }).focus()
		})
		advance(3100)
		expect(controlsHidden()).toBe(false)
	})

	it("lets go of a keyboard focus the seek bar already had once a pointer drags it", () => {
		mockFocusVisible(() => true)
		render(createElement(VideoStage, props()))
		startPlaying()

		const slider = seekSlider()

		act(() => {
			slider.focus()
		})
		advance(3100)
		expect(controlsHidden()).toBe(false)

		fireEvent.pointerDown(rail(slider), { pointerType: "mouse", pointerId: 1 })
		fireEvent.pointerUp(rail(slider), { pointerType: "mouse", pointerId: 1 })
		advance(3100)
		expect(controlsHidden()).toBe(true)
	})

	it.each(["Back", "Skip intro"])("doesn't hide the controls under a press of %s that ends the keyboard focus", name => {
		mockFocusVisible(() => true)
		render(
			createElement(
				VideoStage,
				props({
					trailing: () => createElement("button", { type: "button" }, "Tracks"),
					cornerCard: createElement("button", { type: "button" }, "Skip intro")
				})
			)
		)
		startPlaying()
		act(() => {
			screen.getByRole("button", { name: "Tracks" }).focus()
		})
		advance(3100)
		expect(controlsHidden()).toBe(false)

		// Hidden controls take no pointer and the corner card moves down with them: the click would miss.
		fireEvent.pointerDown(screen.getByRole("button", { name }), { pointerType: "touch" })
		expect(controlsHidden()).toBe(false)
		advance(3100)
		expect(controlsHidden()).toBe(true)
	})

	it("leaves hidden controls hidden when the corner card is pressed", () => {
		render(createElement(VideoStage, props({ cornerCard: createElement("button", { type: "button" }, "Skip intro") })))
		startPlaying()
		advance(3100)
		expect(controlsHidden()).toBe(true)

		// Shown, they would move the card up from under the press.
		fireEvent.pointerDown(screen.getByRole("button", { name: "Skip intro" }), { pointerType: "touch" })
		expect(controlsHidden()).toBe(true)
	})
})

describe("VideoStage: pressing the picture", () => {
	function pressPicture(pointerType: "mouse" | "touch"): void {
		fireEvent.pointerDown(surface(), { pointerType, button: 0 })
		fireEvent.pointerUp(surface(), { pointerType, button: 0 })
	}

	it("only closes an open popup; without one it toggles playback", () => {
		const pause = vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => undefined)
		const onInteraction = vi.fn()
		const view = render(createElement(VideoStage, props({ onInteraction, trailing: () => createElement(Popup, { open: true }) })))

		startPlaying()
		pressPicture("mouse")
		expect(pause).not.toHaveBeenCalled()
		expect(onInteraction).not.toHaveBeenCalled()

		view.rerender(createElement(VideoStage, props({ onInteraction, trailing: () => createElement(Popup, { open: false }) })))
		pressPicture("mouse")
		expect(pause).toHaveBeenCalledTimes(1)
		expect(onInteraction).toHaveBeenCalledTimes(1)
	})

	it.each([{ popup: true }, { popup: false }])("leaves playback as it was on a double click (popup open: $popup)", ({ popup }) => {
		vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(function (this: HTMLMediaElement) {
			Object.defineProperty(this, "paused", { configurable: true, get: () => true })
		})
		vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(function (this: HTMLMediaElement) {
			Object.defineProperty(this, "paused", { configurable: true, get: () => false })

			return Promise.resolve()
		})

		const view = render(createElement(VideoStage, props({ trailing: () => createElement(Popup, { open: popup }) })))

		startPlaying()

		// The first press closes the popup, so the second is the only one to reach playback.
		for (const detail of [1, 2]) {
			fireEvent.pointerDown(surface(), { pointerType: "mouse", button: 0 })
			fireEvent.mouseDown(surface(), { button: 0, detail })
			fireEvent.pointerUp(surface(), { pointerType: "mouse", button: 0 })
			view.rerender(createElement(VideoStage, props({ trailing: () => createElement(Popup, { open: false }) })))
		}

		fireEvent.doubleClick(surface())
		advance(1000)

		expect(present(video).paused).toBe(false)
	})

	it("ignores a press that began on a control, or was cancelled", () => {
		const pause = vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => undefined)

		render(createElement(VideoStage, props()))
		startPlaying()

		// Begun on the picture and released over a control: nothing left over for the next press.
		fireEvent.pointerDown(surface(), { pointerType: "mouse", button: 0 })
		fireEvent.pointerDown(screen.getByRole("button", { name: "Forward 10 seconds" }), { pointerType: "mouse", button: 0 })
		fireEvent.pointerUp(surface(), { pointerType: "mouse", button: 0 })
		expect(pause).not.toHaveBeenCalled()

		fireEvent.pointerDown(surface(), { pointerType: "mouse", button: 0 })
		fireEvent.pointerCancel(surface(), { pointerType: "mouse" })
		fireEvent.pointerUp(surface(), { pointerType: "mouse", button: 0 })
		expect(pause).not.toHaveBeenCalled()
	})

	it("touch: a tap hides shown controls and shows hidden ones, but leaves them up when it only closed a popup", () => {
		const view = render(createElement(VideoStage, props({ trailing: () => createElement(Popup, { open: true }) })))

		startPlaying()
		pressPicture("touch")
		view.rerender(createElement(VideoStage, props({ trailing: () => createElement(Popup, { open: false }) })))
		expect(controlsHidden()).toBe(false)

		advance(500)
		pressPicture("touch")
		expect(controlsHidden()).toBe(true)

		advance(500)
		pressPicture("touch")
		expect(controlsHidden()).toBe(false)
	})

	it("touch: a tap hides controls that only a keyboard focus held", () => {
		mockFocusVisible(() => true)
		render(createElement(VideoStage, props({ trailing: () => createElement("button", { type: "button" }, "Tracks") })))
		startPlaying()
		act(() => {
			screen.getByRole("button", { name: "Tracks" }).focus()
		})
		advance(3100)
		expect(controlsHidden()).toBe(false)

		pressPicture("touch")
		expect(controlsHidden()).toBe(true)
	})
})

describe("VideoStage: loading on a phone", () => {
	it("spins inside the centre button, which still plays and pauses", () => {
		narrow.value = true
		render(createElement(VideoStage, props({ loading: true })))

		const spinners = stageRoot().querySelectorAll("[data-slot=spinner]")
		const [centre] = screen.getAllByRole("button", { name: "Play" })

		expect(spinners).toHaveLength(1)
		expect(centre?.contains(spinners[0] ?? null)).toBe(true)
		expect(centre?.querySelectorAll("svg")).toHaveLength(1)
		// The button's name is its action, so the state is said beside it.
		expect(screen.getAllByRole("status").map(status => status.textContent)).toContain("Loading")
	})

	it("puts the slow stall's text and Retry outside the centre button row", () => {
		narrow.value = true

		const onRetry = vi.fn()

		render(createElement(VideoStage, props({ onRetry })))
		startPlaying()
		Object.defineProperty(video, "readyState", { configurable: true, get: () => 1 })
		fireEvent(present(video), new Event("waiting"))
		advance(15_100)

		const retry = screen.getByRole("button", { name: "Try again" })
		const [centre] = screen.getAllByRole("button", { name: "Pause" })

		expect(centre?.parentElement?.contains(retry)).toBe(false)
		fireEvent.click(retry)
		expect(onRetry).toHaveBeenCalledTimes(1)
	})

	it("keeps the spinner over the picture on a wide stage", () => {
		render(createElement(VideoStage, props({ loading: true })))

		const spinners = stageRoot().querySelectorAll("[data-slot=spinner]")

		expect(spinners).toHaveLength(1)
		expect(spinners[0]?.closest("button")).toBeNull()
	})
})
