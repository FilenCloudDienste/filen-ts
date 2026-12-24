import {
	FRAGMENT_FLOATS,
	FRAGMENT_INTS,
	FRAGMENT_KIND_MASK,
	FragmentFloat,
	FragmentInt,
	FragmentKind,
	LINE_FLOATS,
	LINE_INTS,
	LineFloat,
	LineInt
} from "../../text/index"
import { ObjectKind, type ObjectTable } from "./objects"
import { Layer, OBJECT_FLOATS, OBJECT_INTS, type PageDisplayList } from "./output"

// Text turned sideways in a box of the page: a table cell's w:textDirection (ECMA-376 §17.4.72, ST_TextDirection
// §17.18.93) and a text box's wps:bodyPr@vert (§20.1.10.83). The lines, graphics and objects of a turn are laid out
// upright in the box's own frame: their x runs along the text from the box's left edge (the box's height is the
// line width), their y across it from the box's top (the box's width is the room for lines). A painter draws
// them through turnMatrix(); a page without turns has none of these records, so upright text costs nothing.
//
// turnFloats: x, y, width, height (the box in the frame it lies in), then a, b, c, d, e, f: a warped box's map (below).
// turnInts: angle (90: text runs top to bottom, the first line at the box's right; 270: bottom to top, the first line
// at its left; 180: upside down, its lines as long as the box is wide; 0: upright text drawn through the box's map,
// a WordArt warp's affine fit, ECMA-376 §20.1.9.19), then the lines, graphics and objects drawn turned as [from, to)
// ranges, the turn whose frame the box lies in (-1: the page's), and TurnFlag bits. A warped box's map takes a point
// (u, v) from its top left corner to (a u + c v + e, b u + d v + f) from that corner, so it moves with the box.
//
// Turns nest: a text box or table cell inside a section's turned page lies in the page turn's frame, and what it
// holds is drawn through both (turnMatrixAt). Each item is drawn through the innermost turn holding it (turnsOf).

export const TURN_FLOATS = 10
export const TURN_INTS = 9

export const TurnInt = {
	ANGLE: 0,
	LINE_FROM: 1,
	LINE_TO: 2,
	GRAPHIC_FROM: 3,
	GRAPHIC_TO: 4,
	OBJECT_FROM: 5,
	OBJECT_TO: 6,
	PARENT: 7,
	FLAGS: 8
} as const

export const TurnFlag = {
	// A section's sideways page: the inline objects on its own lines stand upright (pageObjects), laid out with
	// their height along the line (uprightWidth).
	UPRIGHT_OBJECTS: 1
} as const

export type TurnAngle = 90 | 270

// The angles a turn record takes (WARP: a warped box).
export type BoxAngle = TurnAngle | 180

export const WARP = 0

// [a, b, c, d, e, f]: (x, y) in the turn's frame is drawn at (a x + c y + e, b x + d y + f) on the page (the PDF and
// CSS matrix order).
export type TurnMatrix = readonly [number, number, number, number, number, number]

// How a table cell's text runs (ST_TextDirection, the transitional names and the strict ones): 90 for text read top
// to bottom (tbRl, tbRlV, tbLrV), 270 for bottom to top (btLr), 0 for horizontal text (lrTb, and lrTbV: horizontal
// lines whose East Asian characters lie sideways, which horizontal layout draws upright).
export function textDirectionTurn(value: string | undefined): 0 | TurnAngle {
	switch (value) {
		case "tbRl":
		case "rl":
		case "tbRlV":
		case "rlV":
		case "tbLrV":
		case "lrV":
			return 90
		case "btLr":
		case "lr":
			return 270
		default:
			return 0
	}
}

// Whether East Asian characters stand upright in a top to bottom cell (the "rotated" values, tbRlV and tbLrV: East
// Asian vertical writing) rather than lie sideways with the rest.
export function textDirectionUpright(value: string | undefined): boolean {
	return value === "tbRlV" || value === "rlV" || value === "tbLrV" || value === "lrV"
}

// Whether the lines of a top to bottom cell follow each other left to right (tbLrV) rather than right to left.
export function textDirectionLeftToRight(value: string | undefined): boolean {
	return value === "tbLrV" || value === "lrV"
}

// Whether East Asian characters stand upright in a section whose text runs top to bottom: vertical East Asian
// writing (Word and LibreOffice lay out a tbRl section so; a table cell turns its characters with the line).
export function sectionUpright(value: string | undefined): boolean {
	return textDirectionTurn(value) === 90
}

// How a text box's text runs (ST_TextVerticalType): vert, eaVert and mongolianVert top to bottom, vert270 bottom to
// top; stacked WordArt text and horizontal text are not turned.
export function verticalTurn(value: string | undefined): 0 | TurnAngle {
	if (value === "vert" || value === "eaVert" || value === "mongolianVert") return 90
	if (value === "vert270") return 270

	return 0
}

export function turnMatrix(angle: number, x: number, y: number, width: number, height: number): TurnMatrix {
	// Turned about the box's corner, then moved back onto the box.
	if (angle === 270) return [0, -1, 1, 0, x - y, y + height + x]
	if (angle === 180) return [-1, 0, 0, -1, 2 * x + width, 2 * y + height]

	return [0, 1, -1, 0, x + width + y, y - x]
}

// A warped box's map (TURN_FLOATS a..f, from its top left corner (x, y)) on the frame it lies in.
function warpMatrix(x: number, y: number, a: number, b: number, c: number, d: number, e: number, f: number): TurnMatrix {
	return [a, b, c, d, x + e - a * x - c * y, y + f - b * x - d * y]
}

// Turn record `turn`'s own matrix, onto the frame it lies in.
function recordMatrix(floats: ArrayLike<number>, ints: ArrayLike<number>, turn: number): TurnMatrix {
	const f = turn * TURN_FLOATS
	const angle = ints[turn * TURN_INTS] ?? 90
	const x = floats[f] ?? 0
	const y = floats[f + 1] ?? 0

	if (angle === WARP)
		return warpMatrix(
			x,
			y,
			floats[f + 4] ?? 1,
			floats[f + 5] ?? 0,
			floats[f + 6] ?? 0,
			floats[f + 7] ?? 1,
			floats[f + 8] ?? 0,
			floats[f + 9] ?? 0
		)

	return turnMatrix(angle, x, y, floats[f + 2] ?? 0, floats[f + 3] ?? 0)
}

// `inner` drawn through `outer`.
export function composeTurns(outer: TurnMatrix, inner: TurnMatrix): TurnMatrix {
	return [
		outer[0] * inner[0] + outer[2] * inner[1],
		outer[1] * inner[0] + outer[3] * inner[1],
		outer[0] * inner[2] + outer[2] * inner[3],
		outer[1] * inner[2] + outer[3] * inner[3],
		outer[0] * inner[4] + outer[2] * inner[5] + outer[4],
		outer[1] * inner[4] + outer[3] * inner[5] + outer[5]
	]
}

// Turn `turn`'s matrix onto the page, through the turns it lies in.
export function turnMatrixAt(floats: ArrayLike<number>, ints: ArrayLike<number>, turn: number): TurnMatrix {
	let m = recordMatrix(floats, ints, turn)

	// A turn's frame is always added after it: the chain only climbs.
	for (let at = turn, parent = ints[turn * TURN_INTS + TurnInt.PARENT] ?? -1; parent > at;) {
		m = composeTurns(recordMatrix(floats, ints, parent), m)
		at = parent
		parent = ints[parent * TURN_INTS + TurnInt.PARENT] ?? -1
	}

	return m
}

// How far a matrix turns what it draws, clockwise in page coordinates: the quarter turn nearest to where it takes the
// frame's y axis (the direction across a line, a caret's), so a warp's sheared or scaled fit counts as upright.
export function turnAngleOf(m: TurnMatrix): 0 | BoxAngle {
	if (Math.abs(m[3]) >= Math.abs(m[2])) return m[3] < 0 ? 180 : 0

	return m[2] < 0 ? 90 : 270
}

// A turn of `physical` (as the page shows it) inside a frame already turned by `frame`: what is left to turn.
export function turnWithin(physical: 0 | TurnAngle, frame: 0 | TurnAngle): 0 | BoxAngle {
	const angle = (physical - frame + 360) % 360

	return angle === 90 || angle === 180 || angle === 270 ? angle : 0
}

// An object standing upright in a sideways frame takes its height along the line and its width across it.
export function uprightAscent(width: number, height: number, ascent: number): number {
	return height > 0 ? (width * ascent) / height : width
}

// A point of the turn's frame on the page.
export function turnX(m: TurnMatrix, x: number, y: number): number {
	return m[0] * x + m[2] * y + m[4]
}

export function turnY(m: TurnMatrix, x: number, y: number): number {
	return m[1] * x + m[3] * y + m[5]
}

// A page point in the turn's frame (0 for a map that collapses the frame, which layout never adds).
export function unturnX(m: TurnMatrix, x: number, y: number): number {
	const det = m[0] * m[3] - m[1] * m[2]

	return det === 0 ? 0 : (m[3] * (x - m[4]) - m[2] * (y - m[5])) / det
}

export function unturnY(m: TurnMatrix, x: number, y: number): number {
	const det = m[0] * m[3] - m[1] * m[2]

	return det === 0 ? 0 : (m[0] * (y - m[5]) - m[1] * (x - m[4])) / det
}

export interface TurnedRect {
	x: number
	y: number
	width: number
	height: number
}

// A box of the turn's frame as the box it covers on the page (its corners' bounds, written into `out`).
export function turnRect(m: TurnMatrix, x: number, y: number, width: number, height: number, out: TurnedRect): TurnedRect {
	// The map's linear part spans the box from its first corner: each axis's two signed extents.
	const ax = m[0] * width
	const cx = m[2] * height
	const by = m[1] * width
	const dy = m[3] * height
	const x0 = turnX(m, x, y) + Math.min(0, ax) + Math.min(0, cx)
	const y0 = turnY(m, x, y) + Math.min(0, by) + Math.min(0, dy)

	out.x = x0
	out.y = y0
	out.width = Math.abs(ax) + Math.abs(cx)
	out.height = Math.abs(by) + Math.abs(dy)

	return out
}

// The turn each of `count` items is drawn through, -1 for none: items [from, to) of each turn, the ranges at
// `fromInt` and `fromInt + 1` of its ints, the innermost turn holding an item (added first) winning. Undefined when
// the page has no turns.
export function turnsOf(
	turnCount: number,
	turnInts: ArrayLike<number> | undefined,
	count: number,
	fromInt: number
): Int32Array | undefined {
	if (turnCount <= 0 || turnInts === undefined) return undefined

	const out = new Int32Array(count).fill(-1)

	for (let t = 0; t < turnCount; t++) {
		const to = Math.min(count, turnInts[t * TURN_INTS + fromInt + 1] ?? 0)

		for (let k = Math.max(0, turnInts[t * TURN_INTS + fromInt] ?? 0); k < to; k++) if (out[k] === -1) out[k] = t
	}

	return out
}

// Per object of a page's object list (its `placed` objects, then the inline objects of lines `inlineLines`), the turn
// it is drawn through, -1 for none; undefined when the page has no turns.
export function objectTurnsOf(
	turnCount: number,
	turnInts: ArrayLike<number>,
	lineCount: number,
	placed: number,
	inlineLines: readonly number[]
): Int32Array | undefined {
	const lines = turnsOf(turnCount, turnInts, lineCount, TurnInt.LINE_FROM)
	const objects = turnsOf(turnCount, turnInts, placed, TurnInt.OBJECT_FROM)

	if (lines === undefined || objects === undefined) return undefined

	const out = new Int32Array(placed + inlineLines.length)

	out.set(objects)

	for (let k = 0; k < inlineLines.length; k++) out[placed + k] = lines[inlineLines[k] ?? -1] ?? -1

	return out
}

export interface PageObjects {
	readonly count: number
	readonly floats: Float32Array
	readonly ints: Int32Array
	// The line of each inline object (filled only when the page has turns; -1 for one standing upright, its box
	// on the page), for objectTurnsOf().
	readonly lines: readonly number[]
}

// The page's placed objects plus its inline ones, which the text layout carries as object fragments on their lines
// (box: the fragment's x and width, the object's ascent above the baseline), as OBJECT_FLOATS / OBJECT_INTS records.
// Those on the lines of a turn with TurnFlag.UPRIGHT_OBJECTS get their upright box on the page.
export function pageObjects(page: PageDisplayList, table: ObjectTable | undefined): PageObjects {
	const text = page.text
	const floats = Array.from(page.objectFloats.subarray(0, page.objectCount * OBJECT_FLOATS))
	const ints = Array.from(page.objectInts.subarray(0, page.objectCount * OBJECT_INTS))
	const lines: number[] = []
	const lineTurns = turnsOf(page.turnCount, page.turnInts, text.lineCount, TurnInt.LINE_FROM)
	const matrices: (TurnMatrix | undefined)[] = []
	const rect: TurnedRect = { x: 0, y: 0, width: 0, height: 0 }

	for (let line = 0; line < text.lineCount; line++) {
		const baseline = text.lineFloats[line * LINE_FLOATS + LineFloat.BASELINE] ?? 0
		const first = text.lineInts[line * LINE_INTS + LineInt.FIRST_FRAGMENT] ?? 0
		const count = text.lineInts[line * LINE_INTS + LineInt.FRAGMENT_COUNT] ?? 0

		for (let k = first; k < first + count; k++) {
			if (((text.fragmentInts[k * FRAGMENT_INTS + FragmentInt.INFO] ?? 0) & FRAGMENT_KIND_MASK) !== FragmentKind.OBJECT) continue

			const id = text.fragmentInts[k * FRAGMENT_INTS + FragmentInt.AUX] ?? -1
			const height = table?.heights[id] ?? 0

			// Without a height only a line drawn flat shows, and an equation (a phantom of zero extents).
			if (id < 0 || !(height > 0 || (table?.widths[id] ?? 0) > 0 || table?.kinds[id] === ObjectKind.MATH)) continue

			const turn = lineTurns?.[line] ?? -1

			if (turn >= 0 && ((page.turnInts[turn * TURN_INTS + TurnInt.FLAGS] ?? 0) & TurnFlag.UPRIGHT_OBJECTS) !== 0) {
				const width = table?.widths[id] ?? 0
				const m = (matrices[turn] ??= turnMatrixAt(page.turnFloats, page.turnInts, turn))

				turnRect(
					m,
					text.fragmentFloats[k * FRAGMENT_FLOATS + FragmentFloat.X] ?? 0,
					baseline - uprightAscent(width, height, table?.ascents[id] ?? height),
					text.fragmentFloats[k * FRAGMENT_FLOATS + FragmentFloat.WIDTH] ?? height,
					width,
					rect
				)
				floats.push(rect.x, rect.y, rect.width, rect.height)
				ints.push(id, Layer.TEXT, text.lineInts[line * LINE_INTS + LineInt.SOURCE] ?? -1)
				lines.push(-1)

				continue
			}

			floats.push(
				text.fragmentFloats[k * FRAGMENT_FLOATS + FragmentFloat.X] ?? 0,
				baseline - (table?.ascents[id] ?? height),
				text.fragmentFloats[k * FRAGMENT_FLOATS + FragmentFloat.WIDTH] ?? table?.widths[id] ?? 0,
				height
			)
			ints.push(id, Layer.TEXT, text.lineInts[line * LINE_INTS + LineInt.SOURCE] ?? -1)

			if (page.turnCount > 0) lines.push(line)
		}
	}

	return { count: ints.length / OBJECT_INTS, floats: Float32Array.from(floats), ints: Int32Array.from(ints), lines }
}

// The CSS transform placing an element whose box starts at (x, y) of the page through matrix `m`, about the
// element's top left corner (transform-origin 0 0).
export function turnTransform(m: TurnMatrix, x: number, y: number): string {
	const round = (value: number): number => Math.round(value * 100) / 100

	return `matrix(${m[0]},${m[1]},${m[2]},${m[3]},${round(turnX(m, x, y) - x)},${round(turnY(m, x, y) - y)})`
}

// turnTransform() as declarations to add to an element's style.
export function turnCss(m: TurnMatrix, x: number, y: number): string {
	return `transform:${turnTransform(m, x, y)};transform-origin:0 0;`
}
