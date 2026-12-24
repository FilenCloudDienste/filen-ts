// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { focusWhenMounted } from "@/lib/focusWhenMounted"

function button(label: string): HTMLButtonElement {
	const element = document.createElement("button")

	element.textContent = label
	document.body.append(element)

	return element
}

describe("focusWhenMounted", () => {
	let frames: FrameRequestCallback[] = []

	function runFrame(): void {
		const pending = frames

		frames = []

		for (const frame of pending) {
			frame(performance.now())
		}
	}

	beforeEach(() => {
		frames = []
		vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => frames.push(callback))
	})

	afterEach(() => {
		document.body.replaceChildren()
	})

	it("focuses the target at once when it is there", () => {
		const target = button("a")

		focusWhenMounted({}, () => target, 3)

		expect(document.activeElement).toBe(target)
	})

	it("looks again on later frames until the target mounts, and gives up after its frames", () => {
		const owner = {}
		let target: HTMLElement | null = null

		focusWhenMounted(owner, () => target, 2)
		runFrame()
		target = button("late")
		runFrame()

		expect(document.activeElement).toBe(target)

		const never = vi.fn(() => null)

		focusWhenMounted(owner, never, 2)
		runFrame()
		runFrame()
		runFrame()

		expect(never).toHaveBeenCalledTimes(3)
		expect(frames).toEqual([])
	})

	// Two quick key presses: the second row mounts first, and the first request, still waiting, must not take focus
	// back to its row when it mounts a frame later.
	it("drops an older request of the same owner once a newer one is made", () => {
		const owner = {}
		let first: HTMLElement | null = null
		const second = button("second")

		focusWhenMounted(owner, () => first, 3)
		focusWhenMounted(owner, () => second, 3)
		expect(document.activeElement).toBe(second)

		first = button("first")
		runFrame()
		runFrame()

		expect(document.activeElement).toBe(second)
	})

	it("focuses without scrolling only when asked to", () => {
		const target = button("a")
		const focus = vi.spyOn(target, "focus")

		focusWhenMounted({}, () => target, 3)
		focusWhenMounted({}, () => target, 3, { preventScroll: true })

		expect(focus.mock.calls.map(([options]) => options?.preventScroll ?? false)).toEqual([false, true])
	})

	it("focuses the fallback only once its frames are spent", () => {
		const fallback = button("fallback")

		focusWhenMounted({}, () => null, 1, { fallback: () => fallback })
		expect(document.activeElement).toBe(document.body)

		runFrame()
		expect(document.activeElement).toBe(fallback)
		expect(frames).toEqual([])
	})

	it("leaves another owner's request alone", () => {
		let first: HTMLElement | null = null

		focusWhenMounted({}, () => first, 3)
		focusWhenMounted({}, () => null, 3)

		first = button("first")
		runFrame()

		expect(document.activeElement).toBe(first)
	})
})
