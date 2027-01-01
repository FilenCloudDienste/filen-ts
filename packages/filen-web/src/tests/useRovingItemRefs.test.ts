// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { renderHook } from "@testing-library/react"
import { useRovingItemRefs } from "@/features/drive/hooks/useRovingItemRefs"

let frames: FrameRequestCallback[] = []

function flushFrame(): void {
	const pending = frames

	frames = []

	for (const callback of pending) {
		callback(0)
	}
}

function tile(): HTMLDivElement {
	const el = document.createElement("div")

	el.tabIndex = 0
	document.body.appendChild(el)

	return el
}

beforeEach(() => {
	frames = []
	vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
		frames.push(callback)

		return frames.length
	})
})

afterEach(() => {
	vi.unstubAllGlobals()
	document.body.replaceChildren()
})

describe("useRovingItemRefs", () => {
	it("focuses an already-mounted item on the next frame", () => {
		const { result } = renderHook(() => useRovingItemRefs())
		const el = tile()

		result.current.registerRef(3, el)
		result.current.focusItem(3)

		expect(document.activeElement).not.toBe(el)

		flushFrame()

		expect(document.activeElement).toBe(el)
		expect(frames).toHaveLength(0)
	})

	it("onlyFromPage leaves focus where something took it before the frame", () => {
		const { result } = renderHook(() => useRovingItemRefs())
		const el = tile()
		const other = tile()

		result.current.registerRef(0, el)
		result.current.focusItem(0, { onlyFromPage: true })
		other.focus()
		flushFrame()

		expect(document.activeElement).toBe(other)
		expect(frames).toHaveLength(0)

		other.blur()
		result.current.focusItem(0, { onlyFromPage: true })
		flushFrame()

		expect(document.activeElement).toBe(el)
	})

	it("onlyFromPage moves no focus behind an open dialog", () => {
		const { result } = renderHook(() => useRovingItemRefs())
		const dialog = document.createElement("div")

		dialog.setAttribute("role", "dialog")
		dialog.setAttribute("data-open", "")
		dialog.setAttribute("data-open", "")
		result.current.registerRef(0, tile())
		result.current.focusItem(0, { onlyFromPage: true })
		document.body.appendChild(dialog)
		flushFrame()

		expect(document.activeElement).toBe(document.body)
		expect(frames).toHaveLength(0)
	})

	it("polls until the item mounts", () => {
		const { result } = renderHook(() => useRovingItemRefs())
		const el = tile()

		result.current.focusItem(5)
		flushFrame()
		flushFrame()
		result.current.registerRef(5, el)
		flushFrame()

		expect(document.activeElement).toBe(el)
	})

	it("gives up after a bounded number of frames", () => {
		const { result } = renderHook(() => useRovingItemRefs())

		result.current.focusItem(1)

		let flushed = 0

		while (frames.length > 0) {
			flushFrame()
			flushed++
		}

		expect(flushed).toBe(11)
	})

	it("lets a newer request invalidate an older, still-polling one", () => {
		const { result } = renderHook(() => useRovingItemRefs())
		const older = tile()
		const newer = tile()

		result.current.focusItem(1)
		result.current.focusItem(2)
		result.current.registerRef(1, older)
		result.current.registerRef(2, newer)
		flushFrame()

		expect(document.activeElement).toBe(newer)
		expect(frames).toHaveLength(0)
	})

	it("leaves the focus to a dialog opened before the move, but moves within one open all along", () => {
		const { result } = renderHook(() => useRovingItemRefs())
		const el = tile()
		const dialog = document.createElement("div")
		const field = document.createElement("input")

		dialog.setAttribute("role", "dialog")
		dialog.setAttribute("data-open", "")
		dialog.append(field)
		result.current.registerRef(4, el)
		result.current.focusItem(4)
		document.body.append(dialog)
		field.focus()
		flushFrame()

		expect(document.activeElement).toBe(field)

		result.current.focusItem(4)
		flushFrame()

		expect(document.activeElement).toBe(el)
	})
})
