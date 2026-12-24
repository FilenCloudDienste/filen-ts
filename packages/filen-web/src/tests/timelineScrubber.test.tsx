// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, fireEvent, render } from "@testing-library/react"
import { buildPhotosTimeline, type TimelineDate } from "@/features/photos/lib/timeline"
import { TimelineScrubber } from "@/features/photos/components/timelineScrubber"

// The Photos timeline rail beside the grid: the wheel and a finger over it scroll the grid, a finger on the handle
// drags it from where it was grabbed, and a mouse press still jumps.

const VIEWPORT = 600
const RAIL_HEIGHT = 624
// The rail minus its inset at both ends.
const TRACK_TOP = 12
const TRACK_LENGTH = 600

const DATES: TimelineDate[] = Array.from({ length: 1000 }, (_, index) => ({ year: 2024 - Math.floor(index / 100), month: 5 }))
const TIMELINE = buildPhotosTimeline(DATES, 1, 100, 0)
const MAX_SCROLL = TIMELINE.totalSize - VIEWPORT

let notifyResize: () => void = () => undefined

class FakeResizeObserver {
	public constructor(callback: () => void) {
		notifyResize = callback
	}

	public observe(): void {
		// The test notifies.
	}

	public disconnect(): void {
		// Nothing is observed.
	}
}

interface Harness {
	rail: HTMLElement
	grid: HTMLDivElement
	handleY: () => number
	pillShown: () => boolean
}

// jsdom lays nothing out and scrolls nothing: the grid gets a scroll position with the browser's clamping.
function mountRail(): Harness {
	const grid = document.createElement("div")
	let top = 0

	Object.defineProperty(grid, "clientHeight", { value: VIEWPORT })
	Object.defineProperty(grid, "scrollTop", {
		get: () => top,
		set: (value: number) => {
			top = Math.min(Math.max(value, 0), MAX_SCROLL)
			grid.dispatchEvent(new Event("scroll"))
		}
	})
	grid.scrollTo = ((options: ScrollToOptions) => {
		grid.scrollTop = options.top ?? grid.scrollTop
	}) as typeof grid.scrollTo
	grid.scrollBy = ((options: ScrollToOptions) => {
		grid.scrollTop += options.top ?? 0
	}) as typeof grid.scrollBy

	const { container } = render(
		<TimelineScrubber
			timeline={TIMELINE}
			scrollElement={grid}
		/>
	)

	act(() => {
		notifyResize()
	})

	const rail = container.firstElementChild

	if (!(rail instanceof HTMLElement)) {
		throw new Error("no rail")
	}

	return {
		rail,
		grid,
		handleY: () => TRACK_TOP + (top / MAX_SCROLL) * TRACK_LENGTH,
		pillShown: () => rail.querySelector(".rounded-full.opacity-100") !== null
	}
}

function touch(clientY: number, init: Record<string, unknown> = {}): Record<string, unknown> {
	return { pointerId: 1, pointerType: "touch", isPrimary: true, button: 0, clientY, ...init }
}

function scrollGridTo(grid: HTMLDivElement, top: number): void {
	act(() => {
		grid.scrollTop = top
		vi.advanceTimersByTime(5000)
	})
}

beforeEach(() => {
	vi.useFakeTimers()
	vi.stubGlobal("ResizeObserver", FakeResizeObserver)
	vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(RAIL_HEIGHT)
	HTMLElement.prototype.setPointerCapture = () => undefined
})

afterEach(() => {
	vi.useRealTimers()
	vi.unstubAllGlobals()
	vi.restoreAllMocks()
})

describe("the wheel over the rail", () => {
	it("scrolls the grid", () => {
		const { rail, grid } = mountRail()

		fireEvent.wheel(rail, { deltaY: 400 })
		expect(grid.scrollTop).toBe(400)

		fireEvent.wheel(rail, { deltaY: -150 })
		expect(grid.scrollTop).toBe(250)
	})

	it("reads a wheel that reports lines or pages", () => {
		const { rail, grid } = mountRail()

		fireEvent.wheel(rail, { deltaY: 3, deltaMode: 1 })
		expect(grid.scrollTop).toBe(48)

		fireEvent.wheel(rail, { deltaY: 1, deltaMode: 2 })
		expect(grid.scrollTop).toBe(48 + VIEWPORT)
	})

	it("leaves a zoom to the browser", () => {
		const { rail, grid } = mountRail()

		fireEvent.wheel(rail, { deltaY: 400, ctrlKey: true })
		expect(grid.scrollTop).toBe(0)
	})
})

describe("a touch on the rail", () => {
	it("pans the grid with the finger away from the handle, without a jump", () => {
		const { rail, grid } = mountRail()

		scrollGridTo(grid, 1000)

		fireEvent.pointerDown(rail, touch(500))
		expect(grid.scrollTop).toBe(1000)

		fireEvent.pointerMove(rail, touch(420))
		expect(grid.scrollTop).toBe(1080)

		fireEvent.pointerMove(rail, touch(550))
		expect(grid.scrollTop).toBe(950)
	})

	it("turns around at once after a pan past either end of the grid", () => {
		const { rail, grid } = mountRail()

		fireEvent.pointerDown(rail, touch(400))
		fireEvent.pointerMove(rail, touch(600))
		expect(grid.scrollTop).toBe(0)

		fireEvent.pointerMove(rail, touch(550))
		expect(grid.scrollTop).toBe(50)

		fireEvent.pointerUp(rail, touch(550))
		scrollGridTo(grid, MAX_SCROLL)

		fireEvent.pointerDown(rail, touch(300))
		fireEvent.pointerMove(rail, touch(100))
		expect(grid.scrollTop).toBe(MAX_SCROLL)

		fireEvent.pointerMove(rail, touch(150))
		expect(grid.scrollTop).toBe(MAX_SCROLL - 50)
	})

	it("keeps up with a slow pan while the grid scrolls in whole pixels", () => {
		const { rail, grid } = mountRail()

		grid.scrollBy = ((options: ScrollToOptions) => {
			grid.scrollTop = Math.round(grid.scrollTop + (options.top ?? 0))
		}) as typeof grid.scrollBy
		scrollGridTo(grid, 1000)

		fireEvent.pointerDown(rail, touch(500))

		for (let moved = 0.25; moved <= 10; moved += 0.25) {
			fireEvent.pointerMove(rail, touch(500 - moved))
		}

		expect(grid.scrollTop).toBe(1010)
	})

	it("drags the handle from where it was grabbed", () => {
		const { rail, grid, handleY } = mountRail()

		scrollGridTo(grid, MAX_SCROLL / 2)

		const grabbed = handleY() + 15

		fireEvent.pointerDown(rail, touch(grabbed))
		expect(grid.scrollTop).toBe(MAX_SCROLL / 2)

		fireEvent.pointerMove(rail, touch(grabbed + TRACK_LENGTH / 4))
		expect(grid.scrollTop).toBeCloseTo((MAX_SCROLL * 3) / 4)
	})

	it.each(["pointerUp", "pointerCancel"] as const)("ends on %s, and the month pill goes", type => {
		const { rail, grid, handleY, pillShown } = mountRail()

		scrollGridTo(grid, MAX_SCROLL / 2)
		expect(pillShown()).toBe(false)

		fireEvent.pointerDown(rail, touch(handleY()))
		expect(pillShown()).toBe(true)

		fireEvent[type](rail, touch(handleY()))
		expect(pillShown()).toBe(false)

		fireEvent.pointerMove(rail, touch(600))
		expect(grid.scrollTop).toBe(MAX_SCROLL / 2)
		expect(pillShown()).toBe(false)
	})

	it("ignores a second finger", () => {
		const { rail, grid } = mountRail()

		scrollGridTo(grid, 1000)

		const second = { pointerId: 2, isPrimary: false }

		fireEvent.pointerDown(rail, touch(500))
		fireEvent.pointerDown(rail, touch(300, second))
		fireEvent.pointerMove(rail, touch(100, second))
		fireEvent.pointerUp(rail, touch(100, second))
		expect(grid.scrollTop).toBe(1000)

		fireEvent.pointerMove(rail, touch(490))
		expect(grid.scrollTop).toBe(1010)
	})
})

describe("a mouse press on the rail", () => {
	it("jumps there and follows the drag", () => {
		const { rail, grid } = mountRail()
		const mouse = { pointerId: 1, pointerType: "mouse", isPrimary: true, button: 0 }

		fireEvent.pointerDown(rail, { ...mouse, clientY: TRACK_TOP + TRACK_LENGTH / 2 })
		expect(grid.scrollTop).toBeCloseTo(MAX_SCROLL / 2)

		fireEvent.pointerMove(rail, { ...mouse, clientY: TRACK_TOP + TRACK_LENGTH / 4 })
		expect(grid.scrollTop).toBeCloseTo(MAX_SCROLL / 4)

		fireEvent.pointerUp(rail, { ...mouse, clientY: TRACK_TOP })
		fireEvent.pointerMove(rail, { ...mouse, clientY: TRACK_TOP })
		expect(grid.scrollTop).toBeCloseTo(MAX_SCROLL / 4)
	})
})
