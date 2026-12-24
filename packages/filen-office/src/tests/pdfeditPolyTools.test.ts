import { describe, expect, it } from "vitest"
import type { PdfPoint, PdfRect } from "../core/pdfedit/annotations"
import { defaultPolyPoints, polyDraftPoints, polyKey, polyPointer, polyTool, type PolyState } from "../react/pdfedit/tools/poly"
import {
	CALLOUT_OFFSET,
	calloutAnchor,
	calloutLeader,
	calloutRect,
	TEXT_BOX_IDLE,
	TEXT_BOX_SIZE,
	textBoxAnchor,
	textBoxDraft,
	textBoxFinish,
	textBoxInput,
	textBoxKey,
	textBoxPointer
} from "../react/pdfedit/tools/textBox"
import type { ToolPointer } from "../react/pdfedit/tools/types"

// The vertex tools (polygon, cloud, polyline, perimeter, area) and the callout's placement: pointer gestures,
// keyboard placement and what each commits.

const BOX: PdfRect = [0, 0, 600, 800]
const PAGE = { page: 2, box: BOX }
const NO_ANNOTATIONS = { annotations: [], tolerance: 2 }

function pointer(type: ToolPointer["type"], point: PdfPoint, shift = false, page = 2): ToolPointer {
	return { type, page, box: BOX, point, shift }
}

function click(state: PolyState, point: PdfPoint, shift = false) {
	return polyPointer(polyPointer(state, pointer("down", point, shift)).state, pointer("up", point, shift))
}

describe("the vertex tool", () => {
	it("adds a vertex per click, follows the pointer, and finishes a polyline on a double click", () => {
		let state = click(polyTool(false), [100, 100]).state

		expect(state.path?.points).toEqual([[100, 100]])

		state = polyPointer(state, pointer("move", [150, 160])).state
		expect(polyDraftPoints(state.path ?? { page: 2, points: [], hover: null })).toEqual([
			[100, 100],
			[150, 160]
		])

		state = click(state, [200, 100]).state

		const done = click(state, [201, 101])

		expect(done.commit).toEqual({
			page: 2,
			points: [
				[100, 100],
				[200, 100]
			]
		})
		expect(done.state.path).toBeNull()
	})

	it("closes a polygon on its first vertex, never with fewer than three", () => {
		let state = click(polyTool(true), [100, 100]).state

		state = click(state, [200, 100]).state
		// A double click with two vertices finishes nothing.
		expect(click(state, [200, 100]).commit).toBeUndefined()
		// Nor does a click on the first vertex.
		expect(click(state, [100, 100]).commit).toBeUndefined()

		state = click(state, [150, 200]).state

		expect(click(state, [101, 99]).commit).toEqual({
			page: 2,
			points: [
				[100, 100],
				[200, 100],
				[150, 200]
			]
		})
	})

	it("snaps an edge to 45 degrees with Shift, keeps vertices on the page and ignores other pages", () => {
		let state = click(polyTool(false), [100, 100]).state

		state = click(state, [200, 110], true).state
		expect(state.path?.points[1]?.[1]).toBeCloseTo(100, 6)
		state = click(state, [900, 900]).state
		expect(state.path?.points[2]).toEqual([600, 800])
		expect(polyPointer(state, pointer("up", [10, 10], false, 3)).state).toBe(state)
	})

	it("shortens a snapped edge at the page edge, keeping its direction", () => {
		const start = click(polyTool(false), [500, 100]).state
		const hover = polyPointer(start, pointer("move", [590, 250], true)).state.path?.hover
		const vertex = click(start, [590, 250], true).state.path?.points[1]

		for (const point of [hover, vertex]) {
			expect(point?.[0]).toBeCloseTo(600, 6)
			expect(point?.[1]).toBeCloseTo(200, 6)
		}

		const along = click(click(polyTool(false), [590, 800]).state, [10, 800], true).state.path?.points[1]

		expect(along?.[0]).toBeCloseTo(10, 6)
		expect(along?.[1]).toBeCloseTo(800, 6)
	})

	it("takes Enter to finish, Backspace to drop a vertex and Escape to drop the path", () => {
		let state = click(click(polyTool(false), [100, 100]).state, [200, 100]).state
		const dropped = polyKey(state, { key: "Backspace" }, PAGE).state

		expect(dropped.path?.points).toEqual([[100, 100]])
		expect(polyKey(dropped, { key: "Enter" }, PAGE).commit).toBeUndefined()
		expect(polyKey(state, { key: "Escape" }, PAGE).state.path).toBeNull()
		expect(polyKey(state, { key: "Enter" }, PAGE).commit?.points).toHaveLength(2)

		state = polyKey(dropped, { key: "Backspace" }, PAGE).state
		expect(state.path).toBeNull()
		// A key the tool does not take keeps its state, so the host lets it through.
		expect(polyKey(state, { key: "ArrowLeft" }, PAGE).state).toBe(state)
	})

	it("places a default path from the keyboard", () => {
		let state = polyKey(polyTool(true), { key: "Enter" }, PAGE).state

		expect(state.placement).not.toBeNull()
		state = polyKey(state, { key: "ArrowRight", shift: true }, PAGE).state

		const placed = polyKey(state, { key: "Enter" }, PAGE)
		const rect = state.placement?.rect ?? [0, 0, 0, 0]

		expect(placed.commit).toEqual({ page: 2, points: defaultPolyPoints(true, rect) })
		expect(placed.commit?.points).toHaveLength(3)
		expect(defaultPolyPoints(false, [0, 0, 100, 50])).toEqual([
			[0, 50],
			[50, 0],
			[100, 50]
		])
		expect(polyKey(polyKey(polyTool(true), { key: "Enter" }, PAGE).state, { key: "Escape" }, PAGE).state.placement).toBeNull()
	})
})

describe("placing a callout", () => {
	it("anchors where the press is and puts the box where the drag ends", () => {
		let step = textBoxPointer(TEXT_BOX_IDLE, pointer("down", [100, 300]), NO_ANNOTATIONS, true)

		step = textBoxPointer(step.state, pointer("move", [300, 200]), NO_ANNOTATIONS, true)
		expect(textBoxDraft(step.state)).toEqual({ page: 2, rect: calloutRect([100, 300], [300, 200], BOX) })
		expect(textBoxAnchor(step.state)?.anchor).toEqual([100, 300])

		step = textBoxPointer(step.state, pointer("up", [300, 200]), NO_ANNOTATIONS, true)

		const rect: PdfRect = [300, 200 - TEXT_BOX_SIZE.height / 2, 300 + TEXT_BOX_SIZE.width, 200 + TEXT_BOX_SIZE.height / 2]

		expect(step.state.editing).toEqual({ page: 2, rect, text: "", anchor: [100, 300] })
		expect(textBoxFinish(textBoxInput(step.state, "Look")).commit).toEqual({ page: 2, rect, text: "Look", anchor: [100, 300] })
	})

	it("puts a clicked callout's box up and to the right, and a box left of its anchor on the anchor's left", () => {
		const down = textBoxPointer(TEXT_BOX_IDLE, pointer("down", [100, 300]), NO_ANNOTATIONS, true)
		const up = textBoxPointer(down.state, pointer("up", [100, 300]), NO_ANNOTATIONS, true)

		expect(up.state.editing?.rect[0]).toBe(100 + CALLOUT_OFFSET)
		expect(calloutRect([300, 300], [200, 300], BOX)[2]).toBe(200)
	})

	it("never covers the anchor with the box, where the page's edge would push it back over it", () => {
		const inside = (rect: PdfRect, [x, y]: PdfPoint): boolean => x >= rect[0] && x <= rect[2] && y >= rect[1] && y <= rect[3]
		// A click near the top right corner: the box up and to the right would be pushed back over the anchor.
		const down = textBoxPointer(TEXT_BOX_IDLE, pointer("down", [590, 20]), NO_ANNOTATIONS, true)
		const up = textBoxPointer(down.state, pointer("up", [590, 20]), NO_ANNOTATIONS, true)

		expect(up.state.editing?.rect).toEqual([590 - CALLOUT_OFFSET - TEXT_BOX_SIZE.width, 0, 590 - CALLOUT_OFFSET, TEXT_BOX_SIZE.height])
		expect(up.state.editing?.anchor).toEqual([590, 20])

		// A drag that puts the box over its anchor at the page's right edge.
		let step = textBoxPointer(TEXT_BOX_IDLE, pointer("down", [590, 400]), NO_ANNOTATIONS, true)

		step = textBoxPointer(step.state, pointer("move", [596, 400]), NO_ANNOTATIONS, true)

		const rect = textBoxDraft(step.state)?.rect ?? [0, 0, 0, 0]

		expect(inside(rect, [590, 400])).toBe(false)
		expect(rect).toEqual([350, 380, 550, 420])

		// A page too narrow for the box beside the anchor on either side: it goes below it.
		const narrow = calloutRect([110, 5], [110, 5], [0, 0, 220, 800])

		expect(inside(narrow, [110, 5])).toBe(false)
		expect(narrow).toEqual([20, 5 + CALLOUT_OFFSET, 220, 5 + CALLOUT_OFFSET + TEXT_BOX_SIZE.height])
	})

	it("anchors a keyboard-placed callout outside its box, on the page", () => {
		let state = textBoxKey(TEXT_BOX_IDLE, { key: "Enter" }, PAGE, undefined, true).state

		state = textBoxKey(state, { key: "Enter" }, PAGE, undefined, true).state

		const editing = state.editing

		expect(editing?.anchor).toEqual(calloutAnchor(editing?.rect ?? [0, 0, 0, 0], BOX))
		// A box in the lower left corner points to its right instead (kept on the page).
		expect(calloutAnchor([0, 760, 200, 800], BOX)).toEqual([240, 800])
		expect(calloutLeader([100, 100, 300, 140], [20, 120])).toEqual({ from: [20, 120], to: [100, 120] })
		// A plain text box has no anchor.
		expect(textBoxKey(textBoxKey(TEXT_BOX_IDLE, { key: "Enter" }, PAGE).state, { key: "Enter" }, PAGE).state.editing?.anchor).toBe(
			undefined
		)
	})
})
