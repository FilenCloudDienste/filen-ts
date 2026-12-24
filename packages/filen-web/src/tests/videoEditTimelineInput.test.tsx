// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { cleanup, fireEvent, render, screen } from "@testing-library/react"
import "@/lib/i18n"
import { VideoTimeline, type VideoTimelineProps } from "@/features/preview/videoEdit/components/videoTimeline"
import { EditorPlayback } from "@/features/preview/videoEdit/components/editorPlayback"
import { fullView, type SnapMark, type TimelineView } from "@/features/preview/videoEdit/lib/timeline.logic"
import { fakeVideoEditClient } from "@/tests/support/fakeVideoEditClient"

// The timeline's input and its chip row: the wheel pans a zoomed view whichever axis Shift leaves it on, one trim
// handle drags at a time, and snap chips never cover each other.

const DURATION = 100
// 10 px a second at the full view.
const WIDTH = 1000

class SizedResizeObserver {
	private readonly callback: ResizeObserverCallback

	public constructor(callback: ResizeObserverCallback) {
		this.callback = callback
	}

	public observe(): void {
		this.callback([{ contentRect: { width: WIDTH, height: 98 } } as ResizeObserverEntry], this)
	}

	public unobserve = vi.fn()

	public disconnect = vi.fn()
}

// Which element holds each pointer, as the browser keeps it.
const captured = new Map<number, Element>()

function mount(overrides: Partial<VideoTimelineProps> = {}) {
	const { client } = fakeVideoEditClient({ info: { duration: DURATION, keyframes: new Float64Array() } })
	const props: VideoTimelineProps = {
		client,
		playback: new EditorPlayback(),
		duration: DURATION,
		fps: 25,
		keyframes: new Float64Array(),
		keep: [{ start: 0, end: DURATION }],
		view: fullView(DURATION),
		selection: null,
		splits: [],
		snaps: [],
		locked: false,
		decodingSuspended: false,
		onView: vi.fn<(view: TimelineView) => void>(),
		onSeek: vi.fn(),
		onSelect: vi.fn(),
		onEdge: vi.fn(),
		onScrub: vi.fn(),
		onScrubEnd: vi.fn(),
		onLoupeCanvas: vi.fn(),
		onMakePrecise: vi.fn(),
		...overrides
	}
	const { rerender } = render(<VideoTimeline {...props} />)

	return {
		props,
		update: (next: Partial<VideoTimelineProps>): void => {
			rerender(
				<VideoTimeline
					{...props}
					{...next}
				/>
			)
		}
	}
}

function handle(name: string): HTMLElement {
	return screen.getByRole("slider", { name })
}

beforeEach(() => {
	captured.clear()
	vi.stubGlobal("ResizeObserver", SizedResizeObserver)
	vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null)
	vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, WIDTH, 98))
	Element.prototype.setPointerCapture = function (pointerId) {
		captured.set(pointerId, this)
	}
	Element.prototype.releasePointerCapture = function (pointerId) {
		captured.delete(pointerId)
	}
	Element.prototype.hasPointerCapture = function (pointerId) {
		return captured.get(pointerId) === this
	}
})

afterEach(() => {
	cleanup()
	vi.unstubAllGlobals()
	vi.restoreAllMocks()
})

describe("VideoTimeline wheel", () => {
	const panned = (wheel: WheelEventInit): TimelineView | undefined => {
		const onView = vi.fn<(view: TimelineView) => void>()

		mount({ view: { start: 40, end: 50 }, onView })
		fireEvent.wheel(screen.getByRole("group", { name: "Timeline" }), wheel)

		return onView.mock.calls[0]?.[0]
	}

	it.each([
		["a wheel whose value Shift moved sideways", { deltaX: 100, deltaY: 0 }, 41],
		["a wheel that stays vertical under Shift", { deltaX: 0, deltaY: 100 }, 41],
		["a vertical swipe with sideways noise", { deltaX: -1, deltaY: 40 }, 40.4]
	])("pans with Shift by %s", (_, deltas, start) => {
		expect(panned({ shiftKey: true, ...deltas })?.start).toBeCloseTo(start)
	})

	it("pans sideways only without Shift", () => {
		expect(panned({ deltaX: 100, deltaY: 300 })?.start).toBeCloseTo(41)
		cleanup()
		expect(panned({ deltaX: 0, deltaY: 100 })).toBeUndefined()
	})
})

describe("VideoTimeline trim handles", () => {
	it("keeps a drag on its handle when a second finger presses another one", () => {
		const { props } = mount()
		const start = handle("Start of part 1")
		const end = handle("End of part 1")

		fireEvent.pointerDown(start, { pointerId: 1, pointerType: "touch", button: 0, clientX: 0 })
		fireEvent.pointerMove(start, { pointerId: 1, pointerType: "touch", clientX: 100 })
		fireEvent.pointerDown(end, { pointerId: 2, pointerType: "touch", button: 0, clientX: 1000 })
		fireEvent.pointerMove(end, { pointerId: 2, pointerType: "touch", clientX: 900 })
		fireEvent.pointerUp(end, { pointerId: 2, pointerType: "touch", button: 0, clientX: 900 })

		expect(props.onEdge).not.toHaveBeenCalled()
		expect(props.onScrubEnd).not.toHaveBeenCalled()

		fireEvent.pointerMove(start, { pointerId: 1, pointerType: "touch", clientX: 110 })
		fireEvent.pointerUp(start, { pointerId: 1, pointerType: "touch", button: 0, clientX: 110 })

		expect(vi.mocked(props.onEdge).mock.calls).toEqual([[0, "start", 11, undefined]])
		expect(end.style.left).toBe("1000px")
		// The second press never reached the track under the handles.
		expect(props.onSeek).not.toHaveBeenCalled()
		expect(props.onSelect).not.toHaveBeenCalled()
	})

	it("ends a drag whose handle went away, whatever the same mouse does next", () => {
		const { props, update } = mount({
			keep: [
				{ start: 0, end: 40 },
				{ start: 60, end: DURATION }
			]
		})
		const loupe = document.querySelector("canvas.aspect-video")?.parentElement

		fireEvent.pointerDown(handle("Start of part 2"), { pointerId: 1, pointerType: "mouse", button: 0, clientX: 600 })
		fireEvent.pointerMove(handle("Start of part 2"), { pointerId: 1, pointerType: "mouse", clientX: 620 })
		expect(loupe?.hidden).toBe(false)
		expect(props.onScrubEnd).not.toHaveBeenCalled()

		update({ keep: [{ start: 0, end: DURATION }] })
		expect(loupe?.hidden).toBe(true)
		expect(props.onScrubEnd).toHaveBeenCalledTimes(1)

		// The mouse keeps its pointer id: neither hovering nor releasing over another handle drags on.
		vi.mocked(props.onScrub).mockClear()
		fireEvent.pointerMove(handle("End of part 1"), { pointerId: 1, pointerType: "mouse", clientX: 990 })
		fireEvent.pointerUp(handle("End of part 1"), { pointerId: 1, pointerType: "mouse", button: 0, clientX: 990 })

		expect(props.onScrub).not.toHaveBeenCalled()
		expect(props.onEdge).not.toHaveBeenCalled()
		expect(loupe?.hidden).toBe(true)
	})

	it("ends a drag when another part takes over its handle", () => {
		const { props, update } = mount({
			keep: [
				{ start: 0, end: 20 },
				{ start: 30, end: 50 },
				{ start: 60, end: DURATION }
			]
		})
		const start = handle("Start of part 2")
		const loupe = document.querySelector("canvas.aspect-video")?.parentElement

		fireEvent.pointerDown(start, { pointerId: 1, pointerType: "mouse", button: 0, clientX: 300 })
		fireEvent.pointerMove(start, { pointerId: 1, pointerType: "mouse", clientX: 350 })

		// The first two parts join: the handle under the pointer now trims what was part 3.
		update({
			keep: [
				{ start: 0, end: 50 },
				{ start: 60, end: DURATION }
			]
		})
		expect(handle("Start of part 2")).toBe(start)
		expect(loupe?.hidden).toBe(true)
		expect(props.onScrubEnd).toHaveBeenCalledTimes(1)
		expect(captured.size).toBe(0)

		fireEvent.pointerMove(start, { pointerId: 1, pointerType: "mouse", clientX: 360 })
		fireEvent.pointerUp(start, { pointerId: 1, pointerType: "mouse", button: 0, clientX: 360 })

		expect(props.onEdge).not.toHaveBeenCalled()
		expect(props.onScrubEnd).toHaveBeenCalledTimes(1)
		expect(start.style.left).toBe("600px")
	})

	it("puts a dragged handle back when the parts change around it", () => {
		const { props, update } = mount({
			keep: [
				{ start: 0, end: 40 },
				{ start: 60, end: DURATION }
			]
		})
		const start = handle("Start of part 1")

		fireEvent.pointerDown(start, { pointerId: 1, pointerType: "mouse", button: 0, clientX: 0 })
		fireEvent.pointerMove(start, { pointerId: 1, pointerType: "mouse", clientX: 100 })
		// The handle's own edge stays where it was, so no render moves it back.
		update({ keep: [{ start: 0, end: DURATION }] })

		expect(start.style.left).toBe("0px")
		expect(props.onScrubEnd).toHaveBeenCalledTimes(1)
	})

	it("drags again after a dragged handle went away", () => {
		const { props, update } = mount({
			keep: [
				{ start: 0, end: 40 },
				{ start: 60, end: DURATION }
			]
		})

		fireEvent.pointerDown(handle("Start of part 2"), { pointerId: 1, pointerType: "touch", button: 0, clientX: 600 })
		update({ keep: [{ start: 0, end: DURATION }] })

		const start = handle("Start of part 1")

		fireEvent.pointerDown(start, { pointerId: 2, pointerType: "touch", button: 0, clientX: 0 })
		fireEvent.pointerMove(start, { pointerId: 2, pointerType: "touch", clientX: 100 })
		fireEvent.pointerUp(start, { pointerId: 2, pointerType: "touch", button: 0, clientX: 100 })

		expect(vi.mocked(props.onEdge).mock.calls).toEqual([[0, "start", 10, undefined]])
	})
})

describe("VideoTimeline snap chips", () => {
	const mark = (actual: number, delta: number): SnapMark => ({ requested: actual - delta, actual, delta, chip: true })
	const shown = (): string[] =>
		screen
			.queryAllByText(/^Snaps/)
			.filter(label => getComputedStyle(label).visibility !== "hidden")
			.map(label => label.textContent)

	it("hides a chip that would cover the one before it, and shows it once zooming parts them", () => {
		const measure = vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(180)
		const snaps = [mark(20, 2), mark(29, 3), mark(80, 4)]
		const { update } = mount({ snaps })

		expect(shown()).toEqual(["Snaps 2.0 s later", "Snaps 4.0 s later"])
		// The hidden chip's button is out of the tab order; its ghost still marks the snap.
		expect(screen.getAllByRole("button", { name: "Make precise" })).toHaveLength(2)
		expect(document.querySelectorAll("[data-snap-ghost]")).toHaveLength(3)

		const measured = measure.mock.calls.length

		update({ snaps, view: { start: 10, end: 90 } })
		expect(shown()).toEqual(["Snaps 2.0 s later", "Snaps 4.0 s later"])
		update({ snaps, view: { start: 5, end: 35 } })
		expect(shown()).toEqual(["Snaps 2.0 s later", "Snaps 3.0 s later"])
		// A chip's width is read once for its text, never again for a pan or zoom.
		expect(measured).toBe(3)
		expect(measure).toHaveBeenCalledTimes(measured)
	})
})
