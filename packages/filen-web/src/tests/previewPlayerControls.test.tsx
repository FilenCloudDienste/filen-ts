// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import { createElement } from "react"
import "@/lib/i18n"

// The preview player without its source pipeline: the test drives the element.
vi.mock("@/features/preview/hooks/usePreviewVideo", () => ({ usePreviewVideo: () => ({ controller: null, snapshot: null }) }))
vi.mock("@/features/preview/hooks/usePreviewSubtitles", () => ({
	usePreviewSubtitles: () => ({ options: [], selected: "off", select: () => undefined, cues: null, failed: false })
}))

import { VideoPlayer } from "@/features/preview/components/videoPlayer"
import { linkedFileItem } from "@/tests/fixtures/sdk"

let focusVisible = false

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

function controlsHidden(): boolean {
	return player().className.includes("cursor-none")
}

function openPlaying(): void {
	render(createElement(VideoPlayer, { item: linkedFileItem("clip.mp4"), alt: "clip", downloadable: true, positionKey: "k" }))

	const element = present(player().querySelector("video"))

	Object.defineProperty(element, "paused", { configurable: true, get: () => false })
	Object.defineProperty(element, "readyState", { configurable: true, get: () => 4 })
	Object.defineProperty(element, "duration", { configurable: true, get: () => 600 })

	act(() => {
		for (const event of ["loadedmetadata", "durationchange", "play", "playing"]) {
			element.dispatchEvent(new Event(event))
		}
	})
	// The element's state is read on the next frame.
	advance(20)
}

function slider(name: string): HTMLInputElement {
	const found = screen.getByRole<HTMLInputElement>("slider", { name })

	expect(found.disabled).toBe(false)

	return found
}

beforeEach(() => {
	vi.useFakeTimers()
	focusVisible = false
	HTMLElement.prototype.setPointerCapture = vi.fn()
	HTMLElement.prototype.hasPointerCapture = vi.fn(() => true)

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
})

describe("the preview player's controls", () => {
	it.each([
		["Seek", "ArrowRight"],
		["Seek", "Home"],
		["Volume", "ArrowUp"]
	])("show for the %s slider's own %s", (name, key) => {
		openPlaying()

		const input = slider(name)

		input.focus()
		advance(2600)
		expect(controlsHidden()).toBe(true)

		fireEvent.keyDown(input, { key })
		expect(controlsHidden()).toBe(false)
	})

	it("stay for an idle period after a long touch scrub", () => {
		openPlaying()

		const rail = present(slider("Seek").parentElement)

		fireEvent.pointerDown(rail, { pointerType: "touch", pointerId: 1 })
		advance(4000)
		fireEvent.pointerUp(rail, { pointerType: "touch", pointerId: 1 })
		advance(2400)
		expect(controlsHidden()).toBe(false)
		advance(200)
		expect(controlsHidden()).toBe(true)
	})

	it("hide after a drag of the seek bar, whose focus is no keyboard focus, and stay for a Tab", () => {
		focusVisible = true
		openPlaying()

		const input = slider("Seek")
		const rail = present(input.parentElement)

		fireEvent.pointerDown(rail, { pointerType: "mouse", pointerId: 1 })
		expect(document.activeElement).toBe(input)
		fireEvent.pointerUp(rail, { pointerType: "mouse", pointerId: 1 })
		advance(2600)
		expect(controlsHidden()).toBe(true)

		act(() => {
			slider("Volume").focus()
		})
		advance(2600)
		expect(controlsHidden()).toBe(false)
	})
})
