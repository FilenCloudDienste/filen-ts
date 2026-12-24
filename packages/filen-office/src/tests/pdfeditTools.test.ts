import { describe, expect, it } from "vitest"
import type { PdfAnnotationInfo, PdfPoint, PdfRect } from "../core/pdfedit/annotations"
import { INK_IDLE, inkPointer, smoothStroke, type InkState } from "../react/pdfedit/tools/ink"
import { markupPointer, markupTool, quadsFromLines, type PdfTextLine } from "../react/pdfedit/tools/markup"
import { dragRect, placementKey, rectPosition, startPlacement, type RectSize } from "../react/pdfedit/tools/placement"
import {
	RECT_TOOL_IDLE,
	rectToolKey,
	rectToolPointer,
	shapeKey,
	shapePointer,
	shapeTool,
	snapAngle,
	stampSize
} from "../react/pdfedit/tools/rectTools"
import { resizeRect, SELECT_IDLE, selectKey, selectPointer, selectRefresh, type SelectState } from "../react/pdfedit/tools/select"
import {
	TEXT_BOX_IDLE,
	TEXT_BOX_SIZE,
	textBoxDraft,
	textBoxDropped,
	textBoxEdit,
	textBoxFinish,
	textBoxInput,
	textBoxKey,
	textBoxPointer,
	type TextBoxState
} from "../react/pdfedit/tools/textBox"
import type { ToolPointer } from "../react/pdfedit/tools/types"

// The annotation tools' state machines: pointer gestures, keyboard placement and what each commits.

const BOX: PdfRect = [0, 0, 600, 800]
const PAGE = { page: 2, box: BOX }

function pointer(type: ToolPointer["type"], point: PdfPoint, shift = false): ToolPointer {
	return { type, page: 2, box: BOX, point, shift }
}

function info(id: number, rect: PdfRect, extra: Partial<PdfAnnotationInfo> = {}): PdfAnnotationInfo {
	return {
		page: 2,
		id,
		type: "Square",
		rect,
		color: [1, 0, 0],
		interiorColor: null,
		opacity: 1,
		width: 1,
		author: "",
		created: null,
		modified: null,
		text: "",
		replyTo: null,
		geometry: "rect",
		locked: false,
		...extra
	}
}

function expectRect(actual: PdfRect, expected: PdfRect): void {
	for (const side of [0, 1, 2, 3] as const) expect(actual[side]).toBeCloseTo(expected[side], 6)
}

describe("keyboard placement", () => {
	it("places at the page centre, moves, resizes and commits", () => {
		let placement = startPlacement(PAGE, { width: 100, height: 50 })

		expect(placement.rect).toEqual([250, 375, 350, 425])

		placement = placementKey(placement, { key: "ArrowRight", shift: true }).state ?? placement
		placement = placementKey(placement, { key: "ArrowDown" }).state ?? placement
		expect(placement.rect).toEqual([260, 376, 360, 426])

		placement = placementKey(placement, { key: "ArrowLeft", alt: true }).state ?? placement
		expect(placement.rect).toEqual([260, 376, 359, 426])

		const done = placementKey(placement, { key: "Enter" })

		expect(done).toEqual({ state: null, commit: [260, 376, 359, 426] })
		expect(placementKey(placement, { key: "Escape" })).toEqual({ state: null })
	})

	it("stays on the page and keeps a locked aspect", () => {
		let placement = startPlacement(PAGE, { width: 100, height: 50, aspect: 2, lockAspect: true }, [5, 5])

		expect(placement.rect).toEqual([0, 0, 100, 50])

		placement = placementKey(placement, { key: "ArrowLeft", shift: true }).state ?? placement
		expect(placement.rect).toEqual([0, 0, 100, 50])

		placement = placementKey(placement, { key: "ArrowRight", shift: true, alt: true }).state ?? placement
		expect(placement.rect).toEqual([0, 0, 110, 55])
	})

	it("clips an Alt-resize at the page edge, keeping the top left corner", () => {
		let placement = startPlacement(PAGE, { width: 100, height: 50 }, [595, 795])

		expect(placement.rect).toEqual([500, 750, 600, 800])

		placement = placementKey(placement, { key: "ArrowRight", shift: true, alt: true }).state ?? placement
		placement = placementKey(placement, { key: "ArrowDown", shift: true, alt: true }).state ?? placement
		expect(placement.rect).toEqual([500, 750, 600, 800])
	})

	it("stops an Alt-resize with a locked aspect at the page edge and at the minimum size, keeping the aspect", () => {
		const size = { width: 100, height: 50, aspect: 2, lockAspect: true }
		const resized = (at: PdfPoint, key: "ArrowRight" | "ArrowDown" | "ArrowLeft" | "ArrowUp", times: number): PdfRect => {
			let placement = startPlacement(PAGE, size, at)

			for (let press = 0; press < times; press++)
				placement = placementKey(placement, { key, shift: true, alt: true }).state ?? placement

			return placement.rect
		}

		// 20 points left to the right of it, then 10 below it.
		expect(resized([530, 100], "ArrowRight", 5)).toEqual([480, 75, 600, 135])
		expect(resized([530, 100], "ArrowDown", 5)).toEqual([480, 75, 600, 135])
		expect(resized([100, 765], "ArrowRight", 5)).toEqual([50, 740, 170, 800])
		expect(resized([100, 100], "ArrowLeft", 20)).toEqual([50, 75, 58, 79])
		expect(resized([100, 100], "ArrowUp", 20)).toEqual([50, 75, 58, 79])
	})

	it("announces the position the manual y-up conversion did", () => {
		const rect: PdfRect = [260.4, 374.2, 360.4, 425.2]
		const [x0, y0, x1, y1] = rect
		const page = { width: BOX[2], height: BOX[3] }
		const manual = { x: x0, y: page.height - y1, width: x1 - x0, height: y1 - y0 }

		expect(rectPosition(rect, BOX)).toEqual({
			left: Math.round(manual.x),
			top: Math.round(page.height - manual.y - manual.height),
			width: Math.round(manual.width),
			height: Math.round(manual.height)
		})
		expect(rectPosition(rect, BOX)).toEqual({ left: 260, top: 374, width: 100, height: 51 })
	})
})

describe("rect tools", () => {
	it("drags a rect, a constrained square, and places a click at the default size", () => {
		let state = rectToolPointer(RECT_TOOL_IDLE, pointer("down", [100, 100]), { width: 40, height: 20 }).state

		state = rectToolPointer(state, pointer("move", [160, 130]), { width: 40, height: 20 }).state

		const step = rectToolPointer(state, pointer("up", [160, 130]), { width: 40, height: 20 })

		expect(step.commit).toEqual({ page: 2, rect: [100, 100, 160, 130] })
		expect(dragRect([100, 100], [160, 130], true, undefined)).toEqual([100, 100, 160, 160])
		expect(dragRect([100, 100], [40, 130], true, 2)).toEqual([40, 100, 100, 130])

		const click = rectToolPointer(
			rectToolPointer(RECT_TOOL_IDLE, pointer("down", [100, 100]), { width: 40, height: 20 }).state,
			pointer("up", [101, 100]),
			{ width: 40, height: 20 }
		)

		expect(click.commit).toEqual({ page: 2, rect: [80, 90, 120, 110] })
	})

	it("keeps a constrained drag on the page, from its anchor and in its aspect, and places it as shown", () => {
		const dragged = (size: RectSize, from: PdfPoint, to: PdfPoint): PdfRect => {
			const moved = rectToolPointer(
				rectToolPointer(RECT_TOOL_IDLE, pointer("down", from), size).state,
				pointer("move", to, true),
				size
			).state
			const shown = moved.drag?.rect ?? [0, 0, 0, 0]
			const placed = rectToolPointer(moved, pointer("up", to, true), size).commit?.rect ?? [0, 0, 0, 0]

			expectRect(placed, shown)

			return shown
		}
		const stamp: RectSize = { width: 150, height: 45, aspect: 10 / 3, lockAspect: true }
		const shape: RectSize = { width: 120, height: 80 }

		// Towards each edge the drag asks for more than the room left.
		expectRect(dragged(stamp, [100, 100], [200, 350]), [100, 100, 600, 250])
		expectRect(dragged(stamp, [500, 100], [400, 350]), [0, 100, 500, 250])
		expectRect(dragged(shape, [550, 100], [560, 220]), [550, 100, 600, 150])
		expectRect(dragged(shape, [100, 780], [200, 790]), [100, 780, 120, 800])
		expectRect(dragged(shape, [100, 20], [200, 10]), [100, 0, 120, 20])

		// Straight along the edge the anchor lies on: to the side with room.
		expectRect(dragged(shape, [600, 100], [600, 200]), [500, 100, 600, 200])
		expectRect(dragged(shape, [100, 800], [200, 800]), [100, 700, 200, 800])
		expectRect(dragged(shape, [300, 100], [300, 200]), [300, 100, 400, 200])

		// Short of the edge it stays on the side it grew to, however far the drag goes, as with a sideways point of drag.
		expectRect(dragged(stamp, [400, 100], [400, 150]), [400, 100, 400 + 500 / 3, 150])
		expectRect(dragged(stamp, [400, 100], [400, 250]), [400, 100, 600, 160])
		expectRect(dragged(stamp, [400, 100], [401, 250]), [400, 100, 600, 160])
		expectRect(dragged(shape, [100, 750], [300, 750]), [100, 750, 150, 800])

		// The minimum size keeps the aspect too, moved inside where the room is shorter.
		expectRect(dragged(stamp, [100, 100], [104, 100]), [100, 100, 100 + 40 / 3, 104])
		expectRect(dragged(shape, [599, 100], [600, 150]), [596, 100, 600, 104])
	})

	it("keeps a keyboard placement while the pointer hovers or lets go without a press, and drops it on a press", () => {
		const size = { width: 40, height: 20 }
		const placing = rectToolKey(RECT_TOOL_IDLE, { key: "Enter" }, PAGE, size).state

		for (const type of ["move", "up", "cancel"] as const) {
			expect(rectToolPointer(placing, pointer(type, [10, 10]), size)).toEqual({ state: placing })
			expect(rectToolPointer(placing, pointer(type, [10, 10]), size).state).toBe(placing)
		}

		expect(rectToolPointer(placing, pointer("down", [10, 10]), size).state.placement).toBeNull()

		for (const kind of ["Square", "Circle"] as const) {
			const idle = shapeTool(kind)
			const shape = shapeKey(idle, { key: "Enter" }, PAGE).state

			expect(shape.placement).not.toBeNull()
			expect(shapePointer(shape, pointer("move", [10, 10])).state).toBe(shape)
			expect(shapePointer(shape, pointer("up", [10, 10])).state).toBe(shape)
			expect(shapePointer(idle, pointer("move", [10, 10])).state).toBe(idle)
			expect(shapePointer(shape, pointer("down", [10, 10])).state.placement).toBeNull()
		}
	})

	it("places from the keyboard", () => {
		const started = rectToolKey(RECT_TOOL_IDLE, { key: "Enter" }, PAGE, { width: 40, height: 20 })

		expect(started.state.placement?.rect).toEqual([280, 390, 320, 410])
		expect(rectToolKey(started.state, { key: "Enter" }, PAGE, { width: 40, height: 20 }).commit).toEqual({
			page: 2,
			rect: [280, 390, 320, 410]
		})
		expect(rectToolKey(RECT_TOOL_IDLE, { key: "ArrowLeft" }, PAGE, { width: 40, height: 20 }).state).toBe(RECT_TOOL_IDLE)
	})

	it("draws shapes and lines, snapping lines to 45°", () => {
		let ellipse = shapeTool("Circle")

		ellipse = shapePointer(ellipse, pointer("down", [10, 10])).state
		ellipse = shapePointer(ellipse, pointer("move", [50, 30])).state
		expect(shapePointer(ellipse, pointer("up", [50, 30])).commit).toEqual({ kind: "Circle", page: 2, rect: [10, 10, 50, 30] })

		let line = shapePointer(shapeTool("Line"), pointer("down", [100, 100])).state

		line = shapePointer(line, pointer("move", [200, 190], true)).state

		const drawn = shapePointer(line, pointer("up", [200, 190]))

		expect(drawn.commit?.kind).toBe("Line")

		if (drawn.commit?.kind !== "Line") throw new Error("no line")

		expect(drawn.commit.to[0] - 100).toBeCloseTo(drawn.commit.to[1] - 100, 6)
		expect(snapAngle([0, 0], [10, 1])).toEqual([Math.hypot(10, 1), 0])

		const clicked = shapePointer(shapePointer(shapeTool("Line"), pointer("down", [100, 100])).state, pointer("up", [100, 100]))

		expect(clicked.commit).toEqual({ kind: "Line", page: 2, from: [100, 100], to: [220, 100] })

		const measureClick = shapePointer(
			shapePointer(shapeTool("Line"), pointer("down", [100, 100]), false).state,
			pointer("up", [100, 100]),
			false
		)

		expect(measureClick.commit).toBeUndefined()
		expect(measureClick.state.line).toBeNull()

		let measured = shapePointer(shapeTool("Line"), pointer("down", [100, 100]), false).state

		measured = shapePointer(measured, pointer("move", [160, 100]), false).state
		expect(shapePointer(measured, pointer("up", [160, 100]), false).commit).toEqual({
			kind: "Line",
			page: 2,
			from: [100, 100],
			to: [160, 100]
		})

		const keyed = shapeKey(shapeKey(shapeTool("Line"), { key: "Enter" }, PAGE).state, { key: "Enter" }, PAGE)

		expect(keyed.commit).toEqual({ kind: "Line", page: 2, from: [240, 360], to: [360, 440] })
	})

	it("shortens a snapped line at the page edge, keeping its direction", () => {
		const drawn = (from: PdfPoint, to: PdfPoint): PdfPoint => {
			const line = shapePointer(shapePointer(shapeTool("Line"), pointer("down", from)).state, pointer("move", to, true)).state
			const commit = shapePointer(line, pointer("up", to, true)).commit

			if (commit?.kind !== "Line") throw new Error("no line")

			return commit.to
		}
		const expectPoint = (actual: PdfPoint, expected: PdfPoint): void => {
			expect(actual[0]).toBeCloseTo(expected[0], 6)
			expect(actual[1]).toBeCloseTo(expected[1], 6)
		}

		expectPoint(drawn([500, 100], [590, 250]), [600, 200])
		expectPoint(drawn([100, 100], [10, 250]), [0, 200])
		expectPoint(drawn([100, 700], [250, 790]), [200, 800])
		// Along the edges, where the snapped direction's rounding leaves the page.
		expectPoint(drawn([590, 800], [10, 800]), [10, 800])
		expectPoint(drawn([0, 790], [0, 10]), [0, 10])
		expectPoint(drawn([600, 10], [600, 790]), [600, 790])
	})

	it("sizes stamps by their aspect", () => {
		expect(stampSize(300, 100)).toEqual({ width: 150, height: 50, aspect: 3, lockAspect: true })
		expect(stampSize(100, 400)).toEqual({ width: 50, height: 200, aspect: 0.25, lockAspect: true })
		expect(stampSize(0, 0).aspect).toBe(1)
	})
})

const NO_ANNOTATIONS = { annotations: [], tolerance: 2 }

describe("text box", () => {
	it("places a box, takes text and commits on finish or a press outside", () => {
		let state = textBoxPointer(TEXT_BOX_IDLE, pointer("down", [100, 100]), NO_ANNOTATIONS).state

		state = textBoxPointer(state, pointer("up", [100, 100]), NO_ANNOTATIONS).state
		expect(state.editing).toEqual({ page: 2, rect: [0, 80, 200, 120], text: "" })

		state = textBoxInput(state, "Hello")
		// A press inside the box is the editor's.
		expect(textBoxPointer(state, pointer("down", [50, 100]), NO_ANNOTATIONS).state).toBe(state)
		expect(textBoxPointer(state, pointer("down", [500, 500]), NO_ANNOTATIONS).commit).toEqual({
			page: 2,
			rect: [0, 80, 200, 120],
			text: "Hello"
		})
		expect(textBoxFinish(state).commit?.text).toBe("Hello")
	})

	it("lets a key it does not take through, the same state back, so the editor's shortcuts still work", () => {
		expect(textBoxKey(TEXT_BOX_IDLE, { key: "Escape" }, PAGE).state).toBe(TEXT_BOX_IDLE)
		expect(textBoxKey(TEXT_BOX_IDLE, { key: "Delete" }, PAGE).state).toBe(TEXT_BOX_IDLE)
		expect(textBoxKey(TEXT_BOX_IDLE, { key: "Enter" }, PAGE).state).not.toBe(TEXT_BOX_IDLE)
	})

	it("drops an empty new box and Escape; keeps an emptied existing one for the host to delete", () => {
		const placed = textBoxKey(textBoxKey(TEXT_BOX_IDLE, { key: "Enter" }, PAGE).state, { key: "Enter" }, PAGE).state

		expect(placed.editing?.rect).toEqual([200, 380, 400, 420])
		expect(textBoxFinish(textBoxInput(placed, "  ")).commit).toBeUndefined()
		expect(textBoxKey(textBoxInput(placed, "x"), { key: "Escape" }, PAGE)).toEqual({ state: TEXT_BOX_IDLE })
		expect(textBoxFinish(textBoxInput(textBoxEdit(2, 7, [1, 1, 50, 20], "old"), "")).commit).toEqual({
			page: 2,
			rect: [1, 1, 50, 20],
			text: "",
			id: 7
		})
	})

	it("leaves an existing box alone when its text did not change", () => {
		const rect = [1, 1, 50, 20] as const
		const opened = textBoxEdit(2, 7, rect, "one\rtwo")
		const kept = { state: TEXT_BOX_IDLE }

		expect(textBoxFinish(opened)).toEqual(kept)
		expect(textBoxPointer(opened, pointer("down", [500, 500]), NO_ANNOTATIONS)).toEqual(kept)
		// The editor's own line endings are not a change; anything typed is.
		expect(textBoxFinish(textBoxInput(opened, "one\ntwo"))).toEqual(kept)
		expect(textBoxFinish(textBoxInput(textBoxInput(opened, "one\ntwo!"), "one\ntwo"))).toEqual(kept)
		expect(textBoxFinish(textBoxInput(opened, "one\ntwo ")).commit).toEqual({ page: 2, rect, text: "one\ntwo ", id: 7 })
	})

	it("never hands over a box that opened blank for deletion; text typed into it commits", () => {
		const blank = textBoxEdit(2, 7, [1, 1, 50, 20], "")

		expect(textBoxFinish(blank)).toEqual({ state: TEXT_BOX_IDLE })
		expect(textBoxFinish(textBoxInput(blank, " \n"))).toEqual({ state: TEXT_BOX_IDLE })
		expect(textBoxFinish(textBoxInput(blank, "x")).commit?.text).toBe("x")
		expect(textBoxFinish(textBoxInput(textBoxEdit(2, 7, [1, 1, 50, 20], "old"), " ")).commit?.text).toBe(" ")
	})

	it("shows the default box from the press, following the pointer, and places it where it was shown", () => {
		let state: TextBoxState = textBoxPointer(TEXT_BOX_IDLE, pointer("down", [300, 300]), NO_ANNOTATIONS).state

		expect(textBoxDraft(state)).toEqual({ page: 2, rect: [200, 280, 400, 320] })

		// Within the click slop the ghost follows the pointer.
		state = textBoxPointer(state, pointer("move", [302, 301]), NO_ANNOTATIONS).state

		const ghost = textBoxDraft(state)?.rect

		expect(ghost).toEqual([302 - TEXT_BOX_SIZE.width / 2, 281, 302 + TEXT_BOX_SIZE.width / 2, 321])

		state = textBoxPointer(state, pointer("up", [302, 301]), NO_ANNOTATIONS).state
		expect(state.editing?.rect).toEqual(ghost)

		// Past the slop it becomes the dragged-out rect.
		state = textBoxPointer(TEXT_BOX_IDLE, pointer("down", [300, 300]), NO_ANNOTATIONS).state
		state = textBoxPointer(state, pointer("move", [360, 340]), NO_ANNOTATIONS).state
		expect(textBoxDraft(state)?.rect).toEqual([300, 300, 360, 340])
	})

	it("moves an existing box pressed on, keeping the grab offset, and places nothing", () => {
		const box = info(9, [100, 100, 300, 140], { type: "FreeText", text: "Hi" })
		const context = { annotations: [box], tolerance: 2 }
		let state: TextBoxState = textBoxPointer(TEXT_BOX_IDLE, pointer("down", [250, 130]), context).state

		expect(state.drag).toBeNull()
		expect(textBoxDraft(state)).toBeNull()

		// Within the slop nothing moves (and the state is kept).
		expect(textBoxPointer(state, pointer("move", [251, 130]), context).state).toBe(state)

		state = textBoxPointer(state, pointer("move", [270, 150]), context).state
		expect(textBoxDraft(state)).toEqual({ page: 2, rect: [120, 120, 320, 160] })

		const step = textBoxPointer(state, pointer("up", [270, 150]), context)

		expect(step).toEqual({ state: TEXT_BOX_IDLE, commit: { kind: "move", ref: { page: 2, id: 9 }, dx: 20, dy: 20 } })
	})

	it("edits an existing box clicked without moving; places over a locked one", () => {
		const box = info(9, [100, 100, 300, 140], { type: "FreeText", text: "Hi" })
		const context = { annotations: [box], tolerance: 2 }
		const down = textBoxPointer(TEXT_BOX_IDLE, pointer("down", [250, 130]), context).state
		const click = textBoxPointer(down, pointer("up", [251, 130]), context)

		expect(click.commit).toBeUndefined()
		expect(click.state).toEqual(textBoxEdit(2, 9, [100, 100, 300, 140], "Hi"))

		const locked = { annotations: [{ ...box, locked: true }], tolerance: 2 }

		expect(textBoxPointer(TEXT_BOX_IDLE, pointer("down", [250, 130]), locked).state.drag).not.toBeNull()
	})

	it("tells when a new box ends with nothing to commit", () => {
		const placed = textBoxPointer(
			textBoxPointer(TEXT_BOX_IDLE, pointer("down", [300, 300]), NO_ANNOTATIONS).state,
			pointer("up", [300, 300]),
			NO_ANNOTATIONS
		).state
		const outside = textBoxPointer(placed, pointer("down", [10, 700]), NO_ANNOTATIONS)

		expect(outside).toEqual({ state: TEXT_BOX_IDLE })
		expect(textBoxDropped(placed, outside)).toBe(true)
		expect(textBoxDropped(placed, textBoxKey(textBoxInput(placed, "x"), { key: "Escape" }, PAGE))).toBe(true)
		// A box with text commits; an existing box is the host's to update or delete.
		expect(textBoxDropped(placed, textBoxFinish(textBoxInput(placed, "x")))).toBe(false)

		const existing = textBoxEdit(2, 7, [1, 1, 50, 20], "old")

		expect(textBoxDropped(existing, { state: TEXT_BOX_IDLE })).toBe(false)
		expect(textBoxDropped(TEXT_BOX_IDLE, { state: TEXT_BOX_IDLE })).toBe(false)
	})
})

describe("ink", () => {
	it("collects a stroke, drops jitter and commits it smoothed", () => {
		let state: InkState = inkPointer(INK_IDLE, pointer("down", [0, 0])).state

		for (let x = 1; x <= 100; x++) state = inkPointer(state, pointer("move", [x, x % 2 === 0 ? 0.2 : 0])).state

		// Points closer than the minimum step are dropped.
		state = inkPointer(state, pointer("move", [100.1, 0])).state
		expect(state.stroke?.length).toBe(202)

		const step = inkPointer(state, pointer("up", [100, 0]))

		expect(step.state).toBe(INK_IDLE)
		expect(step.commit?.page).toBe(2)
		// The jitter smoothed away: a straight line needs its two ends.
		expect(step.commit?.points).toEqual([
			[0, 0],
			[100, 0.2]
		])
	})

	it("keeps corners and makes a tap a dot", () => {
		const points = new Float64Array([0, 0, 50, 0, 100, 0, 100, 50, 100, 100])
		const smoothed = smoothStroke(points, points.length)

		expect(smoothed[0]).toEqual([0, 0])
		expect(smoothed[smoothed.length - 1]).toEqual([100, 100])
		expect(smoothed.length).toBeGreaterThanOrEqual(3)
		expect(smoothStroke(new Float64Array([5, 5]), 2)).toEqual([
			[5, 5],
			[5.01, 5]
		])
		expect(inkPointer(inkPointer(INK_IDLE, pointer("down", [1, 1])).state, pointer("cancel", [1, 1])).state).toBe(INK_IDLE)
	})
})

describe("text markup", () => {
	const lines: PdfTextLine[] = [
		{ rect: [10, 10, 110, 22], edges: [10, 20, 30, 40, 50, 60, 70, 80, 90, 100, 110] },
		{ rect: [10, 30, 70, 42], edges: [10, 20, 30, 40, 50, 60, 70] }
	]

	it("computes quads between two points across lines", () => {
		expect(quadsFromLines(lines, [31, 15], [52, 35])).toEqual([
			[30, 10, 110, 10, 30, 22, 110, 22],
			[10, 30, 50, 30, 10, 42, 50, 42]
		])
		// Backwards is the same selection.
		expect(quadsFromLines(lines, [52, 35], [31, 15])).toEqual(quadsFromLines(lines, [31, 15], [52, 35]))
		expect(quadsFromLines(lines, [31, 15], [32, 15])).toEqual([])
		expect(quadsFromLines([], [0, 0], [1, 1])).toEqual([])
	})

	it("commits the drag's quads once over text", () => {
		const geometry = { quads: (_page: number, from: PdfPoint, to: PdfPoint) => quadsFromLines(lines, from, to) }
		let state = markupPointer(markupTool("Underline"), pointer("down", [11, 15]), geometry).state

		state = markupPointer(state, pointer("move", [60, 15]), geometry).state
		expect(state.drag?.quads).toHaveLength(1)

		const done = markupPointer(state, pointer("up", [60, 15]), geometry)

		expect(done.commit).toEqual({ kind: "Underline", page: 2, quads: [[10, 10, 60, 10, 10, 22, 60, 22]] })

		const nothing = markupPointer(
			markupPointer(markupTool("Highlight"), pointer("down", [11, 15]), geometry).state,
			pointer("up", [11, 15]),
			geometry
		)

		expect(nothing.commit).toBeUndefined()
	})
})

describe("select", () => {
	const square = info(1, [100, 100, 200, 150])
	const markup = info(2, [150, 120, 300, 140], { type: "Highlight", geometry: null })
	const context = { annotations: [square, markup], tolerance: 3 }

	// Pressed, not yet released.
	function pressed(): SelectState {
		return selectPointer(SELECT_IDLE, pointer("down", [110, 110]), context).state
	}

	function selected(): SelectState {
		return selectPointer(pressed(), pointer("up", [110, 110]), context).state
	}

	it("selects the topmost annotation and deselects on empty page", () => {
		const step = selectPointer(SELECT_IDLE, pointer("down", [160, 130]), context)

		expect(step.state.selected?.id).toBe(2)
		expect(step.state.drag).toBeNull()
		expect(step.commit).toEqual({ kind: "select", ref: { page: 2, id: 2 } })
		expect(selectPointer(step.state, pointer("down", [500, 500]), context)).toEqual({
			state: SELECT_IDLE,
			commit: { kind: "select", ref: null }
		})
	})

	it("moves with one commit at the end and ignores a click", () => {
		let state = pressed()

		state = selectPointer(state, pointer("move", [130, 140]), context).state
		state = selectPointer(state, pointer("move", [140, 150]), context).state

		const step = selectPointer(state, pointer("up", [140, 150]), context)

		expect(step.commit).toEqual({ kind: "move", ref: { page: 2, id: 1 }, dx: 30, dy: 40 })
		expect(step.state.selected?.rect).toEqual([130, 140, 230, 190])

		const click = selectPointer(pressed(), pointer("up", [110, 110]), context)

		expect(click.commit).toBeUndefined()
	})

	it("resizes from a handle, keeping the minimum size", () => {
		let state = selected()

		state = selectPointer(state, pointer("down", [200, 150]), context).state
		expect(state.drag?.kind).toBe("resize")

		state = selectPointer(state, pointer("move", [260, 170]), context).state
		expect(selectPointer(state, pointer("up", [260, 170]), context).commit).toEqual({
			kind: "resize",
			ref: { page: 2, id: 1 },
			rect: [100, 100, 260, 170]
		})
		expect(resizeRect([0, 0, 10, 10], "nw", 50, 50, false, BOX)).toEqual([6, 6, 10, 10])
		expect(resizeRect([0, 0, 20, 10], "se", 20, 0, true, BOX)).toEqual([0, 0, 40, 20])
	})

	it("keeps a resize inside the page box, at least the minimum size", () => {
		let state = selected()

		state = selectPointer(state, pointer("down", [200, 150]), context).state
		state = selectPointer(state, pointer("move", [900, 1000]), context).state
		expect(selectPointer(state, pointer("up", [900, 1000]), context).commit).toEqual({
			kind: "resize",
			ref: { page: 2, id: 1 },
			rect: [100, 100, 600, 800]
		})

		const rect: PdfRect = [100, 100, 200, 150]

		expect(resizeRect(rect, "nw", -500, -500, false, BOX)).toEqual([0, 0, 200, 150])
		expect(resizeRect(rect, "n", 0, -500, false, BOX)).toEqual([100, 0, 200, 150])
		expect(resizeRect(rect, "e", 900, 0, false, BOX)).toEqual([100, 100, 600, 150])
		expect(resizeRect(rect, "s", 0, 900, false, BOX)).toEqual([100, 100, 200, 800])
		expect(resizeRect(rect, "w", -500, 0, false, BOX)).toEqual([0, 100, 200, 150])
		// Past the opposite edge: the minimum size wins.
		expect(resizeRect(rect, "se", -500, -500, false, BOX)).toEqual([100, 100, 104, 104])
		// Shift: the aspect (2:1) is kept and the height capped to the room left; the width shrinks to match.
		expect(resizeRect([100, 600, 200, 650], "se", 900, 0, true, BOX)).toEqual([100, 600, 500, 800])
		expect(resizeRect([100, 20, 200, 70], "nw", -900, 0, true, BOX)).toEqual([60, 0, 200, 70])
		expect(resizeRect([100, 600, 200, 650], "sw", -50, 0, true, BOX)).toEqual([50, 600, 200, 675])
	})

	it("nudges, resizes, deletes and deselects from the keyboard; never moves markups or locked ones", () => {
		const state = selected()

		expect(selectKey(state, { key: "ArrowRight", shift: true }, BOX).commit).toEqual({
			kind: "move",
			ref: { page: 2, id: 1 },
			dx: 10,
			dy: 0
		})
		expect(selectKey(state, { key: "ArrowDown", alt: true }, BOX).commit).toEqual({
			kind: "resize",
			ref: { page: 2, id: 1 },
			rect: [100, 100, 200, 151]
		})
		expect(selectKey(state, { key: "Delete" }, BOX).commit).toEqual({ kind: "delete", ref: { page: 2, id: 1 } })
		expect(selectKey(state, { key: "Escape" }, BOX).commit).toEqual({ kind: "select", ref: null })

		const onMarkup = selectPointer(SELECT_IDLE, pointer("down", [250, 130]), context).state

		expect(selectKey(onMarkup, { key: "ArrowLeft" }, BOX).commit).toBeUndefined()

		const locked = selectPointer(SELECT_IDLE, pointer("down", [110, 110]), {
			annotations: [info(3, [100, 100, 200, 150], { locked: true })],
			tolerance: 3
		}).state

		expect(locked.drag).toBeNull()
		expect(selectKey(locked, { key: "Backspace" }, BOX).commit).toBeUndefined()
	})

	it("keeps a keyboard nudge and resize inside the page box", () => {
		const nearEdge: SelectState = { selected: info(4, [520, 100, 595, 150]), drag: null }

		const nudged = selectKey(nearEdge, { key: "ArrowRight", shift: true }, BOX)

		expect(nudged.commit).toEqual({ kind: "move", ref: { page: 2, id: 4 }, dx: 5, dy: 0 })
		expect(nudged.state.selected?.rect).toEqual([525, 100, 600, 150])
		expect(selectKey(nudged.state, { key: "ArrowRight", shift: true }, BOX)).toEqual({ state: nudged.state })
		expect(selectKey(nudged.state, { key: "ArrowLeft" }, BOX).commit).toEqual({
			kind: "move",
			ref: { page: 2, id: 4 },
			dx: -1,
			dy: 0
		})

		const resized = selectKey(nearEdge, { key: "ArrowRight", alt: true, shift: true }, BOX)

		expect(resized.commit).toEqual({ kind: "resize", ref: { page: 2, id: 4 }, rect: [520, 100, 600, 150] })
		expect(selectKey(resized.state, { key: "ArrowRight", alt: true }, BOX)).toEqual({ state: resized.state })

		const small: SelectState = { selected: info(5, [595, 0, 600, 5]), drag: null }

		expect(selectKey(small, { key: "ArrowUp", alt: true, shift: true }, BOX).commit).toEqual({
			kind: "resize",
			ref: { page: 2, id: 5 },
			rect: [595, 0, 600, 4]
		})
	})

	it("refreshes the selection after a change and drops it when gone", () => {
		const state = selected()

		expect(selectRefresh(state, 2, [{ ...square, rect: [0, 0, 5, 5] }]).selected?.rect).toEqual([0, 0, 5, 5])
		expect(selectRefresh(state, 2, [])).toBe(SELECT_IDLE)
		expect(selectRefresh(state, 1, [])).toBe(state)
	})
})

describe("select: a callout's anchor", () => {
	const callout = info(4, [100, 100, 300, 140], { type: "FreeText", anchor: [50, 200] })
	const context = { annotations: [callout], tolerance: 4 }

	it("drags the anchor of a selected callout and commits it once, leaving the box", () => {
		const selected: SelectState = { selected: callout, drag: null }
		let step = selectPointer(selected, pointer("down", [52, 201]), context)

		expect(step.state.drag?.kind).toBe("anchor")

		step = selectPointer(step.state, pointer("move", [-30, 260]), context)
		// Kept on the page.
		expect(step.state.drag?.anchor).toEqual([0, 260])
		expect(step.state.drag?.rect).toEqual(callout.rect)

		step = selectPointer(step.state, pointer("up", [-30, 260]), context)
		expect(step.commit).toEqual({ kind: "anchor", ref: { page: 2, id: 4 }, anchor: [0, 260] })
		expect(step.state).toEqual({ selected: { ...callout, anchor: [0, 260] }, drag: null })
	})

	it("commits nothing for a click on the anchor, and never drags a locked callout's anchor", () => {
		const down = selectPointer({ selected: callout, drag: null }, pointer("down", [50, 200]), context)

		expect(selectPointer(down.state, pointer("up", [50, 200]), context).commit).toBeUndefined()

		const locked = { ...callout, locked: true }

		expect(selectPointer({ selected: locked, drag: null }, pointer("down", [50, 200]), context).state.drag).toBeNull()
	})
})
