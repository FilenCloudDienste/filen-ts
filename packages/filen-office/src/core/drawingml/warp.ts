import { FRAGMENT_INTS, FragmentInt, LINE_FLOATS, LINE_INTS, LineFlag, LineFloat, LineInt } from "../text/displayList"
import { DrawingList, PATH_COMMAND_COORDS, PathCommand, type TextWarp } from "./displayList"
import { emitPaths, evaluateGuides } from "./geometry/evaluate"
import { parseProgram, type GeometryProgram } from "./geometry/program"
import { D, EMU_PER_PX, type DrawingReader } from "./reader"
import { PRESET_TEXT_WARP } from "./warps.generated"

// WordArt text warps (a:prstTxWarp, §20.1.9.19; the presets of §20.1.10.76 ST_TextShapeType in their ECMA-376 annex L
// definitions), shared by every host that draws DrawingML text. A warp's paths are evaluated in the text box. With two
// or more paths the text's extent (its lines' boxes) is mapped onto the first path (its top) and the last (its bottom);
// with one path the text sits on the path (its bottom edge on the point its horizontal centre reaches, turned to the
// path's direction there).
//
// The text painters place glyphs by one matrix per text box, so a warp is drawn as the affine map that fits it: exact
// for the straight-path presets (textPlain, textSlantUp/Down), through the paths' end points for curved ones, and
// for one path the tangent at the text's centre. Curved warps are reported as approximated.

export interface WarpFit {
	// Text box px → text box px.
	readonly matrix: readonly number[]
	// The warp bends the text; the matrix only fits it.
	readonly approximate: boolean
}

// The text's extent in text box px: left, top, right, bottom.
export type TextExtent = readonly [number, number, number, number]

// Points per flattened curve segment: enough for a tangent and end points, bounded for hostile adjust values.
const CURVE_STEPS = 16
const MAX_POINTS = 4096
// Adjust values a warp reads (a hostile list cannot grow the lookup without bound).
const MAX_ADJUST = 16

const compiled = new Map<string, GeometryProgram | null>()

function warpProgram(preset: string): GeometryProgram | undefined {
	if (typeof preset !== "string") return undefined

	let program = compiled.get(preset)

	if (program === undefined) {
		const encoded = Object.hasOwn(PRESET_TEXT_WARP, preset) ? PRESET_TEXT_WARP[preset] : undefined

		if (encoded === undefined) return undefined

		program = parseProgram(encoded)
		compiled.set(preset, program)
	}

	return program ?? undefined
}

// The warp an a:bodyPr (or wps:bodyPr) writes; undefined for none or textNoShape.
export function readWarp(reader: DrawingReader, bodyPr: number): TextWarp | undefined {
	const warp = reader.child(bodyPr, D.A, "prstTxWarp")
	const preset = warp < 0 ? undefined : reader.attr(warp, "prst")

	if (preset === undefined || preset === "textNoShape") return undefined

	const adjust = new Map<string, number>()

	for (const gd of reader.children(reader.child(warp, D.A, "avLst"), D.A, "gd")) {
		if (adjust.size >= MAX_ADJUST) break

		const [op, value] = (reader.attr(gd, "fmla") ?? "").trim().split(/\s+/)
		const number = Number(value)

		if (op === "val" && value !== undefined && value !== "" && Number.isFinite(number))
			adjust.set(reader.attr(gd, "name") ?? "", number)
	}

	return { preset, adjust }
}

// The warp a text body's a:bodyPr writes (`txBody` is p:txBody, dsp:txBody, xdr:txBody or a:txBody).
export function readTextWarp(reader: DrawingReader, txBody: number): TextWarp | undefined {
	return readWarp(reader, reader.child(txBody, D.A, "bodyPr"))
}

interface Evaluated {
	readonly width: number
	readonly height: number
	readonly paths: readonly Float64Array[] | undefined
	readonly approximate: boolean
	// Top and bottom paths whose fit collapses the text onto a line: drawn straight, and so approximate.
	readonly degenerate: boolean
}

// The box each warp was last evaluated in: a painter fits the same warp on every paint, the converter once before.
const evaluated = new WeakMap<TextWarp, Evaluated>()

function evaluate(warp: TextWarp, width: number, height: number): Evaluated {
	const known = typeof warp === "object" && warp !== null ? evaluated.get(warp) : undefined

	if (known !== undefined && known.width === width && known.height === height) return known

	const paths = flatten(warp, width, height)
	const degenerate = paths !== undefined && collapses(paths, width, height)
	const result = { width, height, paths, approximate: paths === undefined || degenerate || approximated(paths), degenerate }

	if (typeof warp === "object" && warp !== null) evaluated.set(warp, result)

	return result
}

// The warp's paths in a w × h px box, each flattened to points (x, y pairs); shared, not to be modified.
export function warpPaths(warp: TextWarp, width: number, height: number): readonly Float64Array[] | undefined {
	return evaluate(warp, width, height).paths
}

function flatten(warp: TextWarp, width: number, height: number): Float64Array[] | undefined {
	const program = typeof warp === "object" && warp !== null ? warpProgram(warp.preset) : undefined

	if (program === undefined || !(width > 0) || !(height > 0) || !Number.isFinite(width) || !Number.isFinite(height)) return undefined

	const adjust = warp.adjust instanceof Map ? warp.adjust : undefined
	const w = width * EMU_PER_PX
	const h = height * EMU_PER_PX
	const slots = evaluateGuides(program, w, h, name => {
		const value: unknown = adjust?.get(name)

		return typeof value === "number" && Number.isFinite(value) ? value : undefined
	})
	const list = new DrawingList()
	const paths = emitPaths(list, program, slots, w, h)
	const out: Float64Array[] = []
	let budget = MAX_POINTS

	for (const path of paths) {
		const points: number[] = []
		let coord = path.firstCoord
		let x = 0
		let y = 0

		for (let k = 0; k < path.commandCount && points.length < budget * 2; k++) {
			const command = list.commands[path.firstCommand + k] ?? PathCommand.CLOSE
			const at = (offset: number): number => list.coords[coord + offset] ?? 0

			if (command === PathCommand.MOVE || command === PathCommand.LINE) {
				x = at(0)
				y = at(1)
				points.push(x, y)
			} else if (command === PathCommand.CUBIC || command === PathCommand.QUAD) {
				const cubic = command === PathCommand.CUBIC
				const [x1, y1, x2, y2, x3, y3] = cubic
					? [at(0), at(1), at(2), at(3), at(4), at(5)]
					: [at(0), at(1), at(0), at(1), at(2), at(3)]

				for (let step = 1; step <= CURVE_STEPS; step++) {
					const t = step / CURVE_STEPS
					const u = 1 - t

					if (cubic) {
						points.push(
							u * u * u * x + 3 * u * u * t * x1 + 3 * u * t * t * x2 + t * t * t * x3,
							u * u * u * y + 3 * u * u * t * y1 + 3 * u * t * t * y2 + t * t * t * y3
						)
					} else {
						points.push(u * u * x + 2 * u * t * x1 + t * t * x3, u * u * y + 2 * u * t * y1 + t * t * y3)
					}
				}

				x = x3
				y = y3
			}

			coord += PATH_COMMAND_COORDS[command] ?? 0
		}

		budget -= points.length / 2

		if (points.length >= 4) out.push(Float64Array.from(points))
	}

	return out.length === 0 ? undefined : out
}

// Laid-out text lines (core/text display list records), as a text page or a page's display list holds them.
export interface WarpLines {
	readonly lineFloats: ArrayLike<number>
	readonly lineInts: ArrayLike<number>
	readonly fragmentInts: ArrayLike<number>
}

// A text style's room about the baseline (px, its baseline shift included): its ascent above, its descent below;
// undefined for a style not known.
export interface WarpStyles {
	ascent(style: number): number | undefined
	descent(style: number): number | undefined
}

// Styles that carry their own metrics (px; `shift` raises the baseline), as a text page's style table does.
export function listedStyles(styles: readonly { readonly ascent: number; readonly descent: number; readonly shift: number }[]): WarpStyles {
	return {
		ascent: style => {
			const known = styles[style]

			return known === undefined ? undefined : known.ascent + known.shift
		},
		descent: style => {
			const known = styles[style]

			return known === undefined ? undefined : known.descent - known.shift
		}
	}
}

// Lines [from, to)'s extent in px: their horizontal extent, from the tallest ascent above the first line's baseline
// to the deepest descent below the last's (the fonts' own metrics, not the line spacing; lines with content, all
// lines when none has: the spaces ending stacked text are none, as they are no part of a horizontal line's width).
function textExtent(lines: WarpLines, from: number, to: number, styles: WarpStyles): TextExtent | undefined {
	for (const filled of [true, false]) {
		let x0 = Infinity
		let y0 = Infinity
		let x1 = -Infinity
		let y1 = -Infinity

		for (let line = from; line < to; line++) {
			const first = lines.lineInts[line * LINE_INTS + LineInt.FIRST_FRAGMENT] ?? 0
			const count = lines.lineInts[line * LINE_INTS + LineInt.FRAGMENT_COUNT] ?? 0
			const hanging = ((lines.lineInts[line * LINE_INTS + LineInt.FLAGS] ?? 0) & LineFlag.HANGING) !== 0

			if (filled && (count === 0 || hanging)) continue

			const top = lines.lineFloats[line * LINE_FLOATS + LineFloat.TOP] ?? 0
			const height = lines.lineFloats[line * LINE_FLOATS + LineFloat.HEIGHT] ?? 0
			const baseline = lines.lineFloats[line * LINE_FLOATS + LineFloat.BASELINE] ?? 0
			const x = lines.lineFloats[line * LINE_FLOATS + LineFloat.X] ?? 0
			const width = lines.lineFloats[line * LINE_FLOATS + LineFloat.WIDTH] ?? 0
			let ascent = 0
			let descent = 0

			for (let fragment = first; fragment < first + count; fragment++) {
				const style = lines.fragmentInts[fragment * FRAGMENT_INTS + FragmentInt.STYLE] ?? -1

				ascent = Math.max(ascent, styles.ascent(style) ?? 0)
				descent = Math.max(descent, styles.descent(style) ?? 0)
			}

			x0 = Math.min(x0, x)
			x1 = Math.max(x1, x + width)
			y0 = Math.min(y0, ascent > 0 ? baseline - ascent : top)
			y1 = Math.max(y1, descent > 0 ? baseline + descent : top + height)
		}

		if (x1 > x0 && y1 > y0) return [x0, y0, x1, y1]
	}

	return undefined
}

function straight(points: Float64Array): boolean {
	const n = points.length / 2

	if (n <= 2) return true

	const x0 = points[0] ?? 0
	const y0 = points[1] ?? 0
	const dx = (points[points.length - 2] ?? 0) - x0
	const dy = (points[points.length - 1] ?? 0) - y0
	const length = Math.hypot(dx, dy)

	if (length === 0) return false

	for (let k = 1; k < n - 1; k++) {
		const distance = Math.abs(((points[k * 2] ?? 0) - x0) * dy - ((points[k * 2 + 1] ?? 0) - y0) * dx) / length

		if (distance > length * 1e-3) return false
	}

	return true
}

// The point `fraction` of the way along a polyline.
function along(points: Float64Array, fraction: number): [number, number] {
	const n = points.length / 2
	let total = 0

	for (let k = 1; k < n; k++)
		total += Math.hypot((points[k * 2] ?? 0) - (points[k * 2 - 2] ?? 0), (points[k * 2 + 1] ?? 0) - (points[k * 2 - 1] ?? 0))

	let remaining = Math.min(1, Math.max(0, fraction)) * total

	for (let k = 1; k < n; k++) {
		const ax = points[k * 2 - 2] ?? 0
		const ay = points[k * 2 - 1] ?? 0
		const dx = (points[k * 2] ?? 0) - ax
		const dy = (points[k * 2 + 1] ?? 0) - ay
		const length = Math.hypot(dx, dy)

		if (length > 0 && (remaining <= length || k === n - 1)) {
			const t = Math.min(1, remaining / length)

			return [ax + dx * t, ay + dy * t]
		}

		remaining -= length
	}

	return [points[0] ?? 0, points[1] ?? 0]
}

// The directions of the top path (u: its end points, averaged with the bottom's) and of the left edge (e: averaged
// with the right's), so a trapezoid maps to its mean parallelogram: [ux, uy, ex, ey].
function pathFrame(paths: readonly Float64Array[]): [number, number, number, number] {
	const top = paths[0] ?? new Float64Array(0)
	const bottom = paths[paths.length - 1] ?? new Float64Array(0)
	const t0x = top[0] ?? 0
	const t0y = top[1] ?? 0
	const t1x = top[top.length - 2] ?? 0
	const t1y = top[top.length - 1] ?? 0
	const b0x = bottom[0] ?? 0
	const b0y = bottom[1] ?? 0
	const b1x = bottom[bottom.length - 2] ?? 0
	const b1y = bottom[bottom.length - 1] ?? 0

	return [(t1x - t0x + (b1x - b0x)) / 2, (t1y - t0y + (b1y - b0y)) / 2, (b0x - t0x + (b1x - t1x)) / 2, (b0y - t0y + (b1y - t1y)) / 2]
}

// Whether the paths' fit maps the text onto (nearly) a line: top and bottom paths with the same end points (textButton)
// or of no length, as adjust values can make them. Relative to the text box's area, so independent of the text.
function collapses(paths: readonly Float64Array[], width: number, height: number): boolean {
	if (paths.length < 2) return false

	const [ux, uy, ex, ey] = pathFrame(paths)

	return !(Math.abs(ux * ey - uy * ex) > width * height * 1e-6)
}

// The affine map drawing text of `extent` warped in its width × height px text box; undefined when the warp is
// unknown, its fit collapses the text (drawn straight, reported as approximated) or the extent is empty.
export function fitWarp(warp: TextWarp, extent: TextExtent, width: number, height: number): WarpFit | undefined {
	const [x0, y0, x1, y1] = extent
	const tw = x1 - x0
	const th = y1 - y0

	if (!(tw > 0) || !(th > 0)) return undefined

	const { paths, approximate, degenerate } = evaluate(warp, width, height)

	if (paths === undefined || degenerate) return undefined

	if (paths.length === 1) {
		const path = paths[0] ?? new Float64Array(0)
		const fraction = (x0 + x1) / 2 / width
		const [px, py] = along(path, fraction)
		// The direction across a short stretch around the point, not one flattened segment's.
		const [ax, ay] = along(path, fraction - 0.01)
		const [bx, by] = along(path, fraction + 0.01)
		const angle = Math.atan2(by - ay, bx - ax)
		const cos = Math.cos(angle)
		const sin = Math.sin(angle)
		// The text's bottom centre onto the point, turned to the path's direction there.
		const cx = (x0 + x1) / 2

		return {
			matrix: [cos, sin, -sin, cos, px - (cos * cx - sin * y1), py - (sin * cx + cos * y1)],
			approximate
		}
	}

	const top = paths[0] ?? new Float64Array(0)
	const bottom = paths[paths.length - 1] ?? new Float64Array(0)
	const t0x = top[0] ?? 0
	const t0y = top[1] ?? 0
	const b0x = bottom[0] ?? 0
	const b0y = bottom[1] ?? 0
	const [ux, uy, ex, ey] = pathFrame(paths)
	const ox = (t0x + b0x) / 2 - ex / 2
	const oy = (t0y + b0y) / 2 - ey / 2
	const a = ux / tw
	const b = uy / tw
	const c = ex / th
	const d = ey / th

	return { matrix: [a, b, c, d, ox - a * x0 - c * y0, oy - b * x0 - d * y0], approximate }
}

// Whether one affine map only fits the warp's paths: any curved path, or top and bottom paths that are not parallel
// segments of the same length. Independent of the text, so a host can tell before it is laid out.
function approximated(paths: readonly Float64Array[]): boolean {
	const top = paths[0] ?? new Float64Array(0)

	if (paths.length === 1) return !straight(top)

	const bottom = paths[paths.length - 1] ?? new Float64Array(0)
	const t0x = top[0] ?? 0
	const t0y = top[1] ?? 0
	const b0x = bottom[0] ?? 0
	const b0y = bottom[1] ?? 0
	const tx = (top[top.length - 2] ?? 0) - t0x
	const ty = (top[top.length - 1] ?? 0) - t0y
	const bx = (bottom[bottom.length - 2] ?? 0) - b0x
	const by = (bottom[bottom.length - 1] ?? 0) - b0y
	// The mean of the left and right edges' directions.
	const ex = b0x - t0x + (bx - tx) / 2
	const ey = b0y - t0y + (by - ty) / 2
	const parallel = Math.abs(tx - bx) + Math.abs(ty - by) <= (Math.hypot((tx + bx) / 2, (ty + by) / 2) + Math.hypot(ex, ey)) * 1e-3

	return !(parallel && paths.every(straight))
}

// Whether a warp in a width × height px text box is drawn only approximately: unknown (drawn straight), or fitted by
// one affine map to curved or non-parallel paths, or drawn straight where the fit collapses the text.
export function warpApproximated(warp: TextWarp, width: number, height: number): boolean {
	return evaluate(warp, width, height).approximate
}

// Whether a warp in a width × height px text box has paths a fit can map text onto: known and not collapsing.
// Independent of the text (cached per box size), so a host can tell before laying it out.
export function warpFits(warp: TextWarp, width: number, height: number): boolean {
	const { paths, degenerate } = evaluate(warp, width, height)

	return paths !== undefined && !degenerate
}

// The affine map (text box px → text box px) drawing lines [from, to) (their fragments styled by `styles`) warped in
// their width × height px text box, whose top left corner the lines' coordinates put at (x, y); undefined when the
// warp is unknown or there is no text to place.
export function fitTextWarp(
	warp: TextWarp,
	lines: WarpLines,
	from: number,
	to: number,
	styles: WarpStyles,
	width: number,
	height: number,
	x = 0,
	y = 0
): WarpFit | undefined {
	const extent = textExtent(lines, from, to, styles)

	return extent === undefined ? undefined : fitWarp(warp, [extent[0] - x, extent[1] - y, extent[2] - x, extent[3] - y], width, height)
}
