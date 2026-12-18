import { colorChild, readColor, readColorIn, type DrawingTheme } from "./color"
import {
	dashPreset,
	isTileAlign,
	multiply,
	pathGradientCircle,
	patternPreset,
	rgba,
	type DrawingList,
	type GradientStops,
	type ImageTile,
	type Inset,
	type Paint,
	type Rgba,
	type Shadow,
	type Stroke
} from "./displayList"
import { invert, matrixOf, type Matrix } from "./paintShared"
import { readBlip, type ImageResolver } from "./picture"
import { D, EMU_PER_PX, type DrawingReader } from "./reader"

// Everything fill, line and effect reads need.
export interface PaintContext {
	readonly list: DrawingList
	readonly theme: DrawingTheme
	readonly images: ImageResolver
	// Draw a:outerShdw effects.
	readonly effects: boolean
	// The transform the host places the drawing by on the page (drawing px -> page px), when the drawing is a turned
	// part of it (a presentation layer carries a top-level shape's rotation): rotWithShape="0" fills and shadows keep
	// the page's orientation through it. Undefined when the drawing space is the page's.
	readonly outer?: readonly number[] | undefined
}

// A resolved fill: a paint index, NO_PAINT, or GROUP_PAINT (a:grpFill: the enclosing group's fill).
export const NO_PAINT = -1
export const GROUP_PAINT = -2

const FILL_ELEMENTS: ReadonlySet<string> = new Set(["noFill", "solidFill", "gradFill", "blipFill", "pattFill", "grpFill"])

const BLACK = rgba("000000")
const WHITE = rgba("FFFFFF")

// Where a shape's fill and shadow land: its item matrix (local px -> drawing space), its box (px) and the flips it shows
// (its own, toggled by its enclosing groups').
// rotWithShape="0" fills keep the page's orientation; shadows turn with the shape unless rotWithShape="0".
// placedOn takes the matrix on to the page (PaintContext.outer).
export interface ShapePlacement {
	readonly matrix: readonly number[]
	readonly width: number
	readonly height: number
	readonly flipH: boolean
	readonly flipV: boolean
}

// The placement with its matrix taken to the page (local px -> page px) through the host's outer transform.
function placedOn(context: PaintContext, placement: ShapePlacement): ShapePlacement {
	const outer = context.outer

	return outer === undefined ? placement : { ...placement, matrix: multiply(matrixOf(outer), matrixOf(placement.matrix)) }
}

// Whether a matrix mirrors (a negative determinant).
function mirrors(m: Matrix): boolean {
	return m[0] * m[3] - m[1] * m[2] < 0
}

// The shape's turn on the page in degrees clockwise (the flips it shows taken out of the item matrix); `placement` is
// already taken to the page (placedOn). A reflection the flips leave (a host's outer transform) is taken out as a
// horizontal flip, so a mirrored matrix never cancels to no turn.
function shapeTurn(placement: ShapePlacement): number {
	const m = matrixOf(placement.matrix)
	const v = placement.flipV ? -1 : 1
	let h = placement.flipH ? -1 : 1

	if (mirrors(m) !== h * v < 0) h = -h

	const a = m[0] * h
	const b = m[1] * h
	const c = m[2] * v
	const d = m[3] * v
	const turn = (Math.atan2(b - c, a + d) * 180) / Math.PI

	return Number.isFinite(turn) && Math.abs(turn) > 1e-9 ? turn : 0
}

// The fill element among a container's children (spPr, a:ln, a:tcPr...), or -1.
export function fillChild(reader: DrawingReader, container: number): number {
	return reader.childOf(container, D.A, FILL_ELEMENTS)
}

function insetOf(reader: DrawingReader, node: number): Inset {
	return {
		left: reader.fraction(node, "l", 0),
		top: reader.fraction(node, "t", 0),
		right: reader.fraction(node, "r", 0),
		bottom: reader.fraction(node, "b", 0)
	}
}

function gradientStops(context: PaintContext, reader: DrawingReader, gradient: number, placeholder: Rgba | undefined): GradientStops {
	const stops: [number, Rgba][] = []

	for (const gs of reader.children(reader.child(gradient, D.A, "gsLst"), D.A, "gs")) {
		const color = readColorIn(reader, gs, context.theme, placeholder)

		if (color !== undefined) stops.push([Math.min(1, Math.max(0, reader.fraction(gs, "pos", 0))), color])
	}

	stops.sort((a, b) => a[0] - b[0])

	return { offsets: Float32Array.from(stops, stop => stop[0]), colors: Uint32Array.from(stops, stop => stop[1]) }
}

// The angle (degrees, the item's local space) that undoes the shape's turn for a fill with rotWithShape="0", else 0.
// A local space mirrored on the page (by any flip, its own, a group's or the host's) undoes the turn the other way round.
function pageTurn(context: PaintContext, reader: DrawingReader, fill: number, placement: ShapePlacement | undefined): number {
	if (placement === undefined || reader.bool(fill, "rotWithShape", true)) return 0

	const onPage = placedOn(context, placement)
	const turn = shapeTurn(onPage)

	return mirrors(matrixOf(onPage.matrix)) ? -turn : turn
}

// The item's local space turned by -`turn` degrees about the box's centre: a fill laid out upright in the box, kept
// upright on the page (rotWithShape="0").
function uprightMatrix(placement: ShapePlacement, turn: number): Matrix {
	const radians = (-turn * Math.PI) / 180
	const cos = Math.cos(radians)
	const sin = Math.sin(radians)
	const cx = placement.width / 2
	const cy = placement.height / 2

	return [cos, sin, -sin, cos, cx - (cos * cx - sin * cy), cy - (sin * cx + cos * cy)]
}

// An a:path gradient kept upright: its ellipse (as the painters draw it) turned back about the box's centre, with the
// first stop filling the focus. The plain path gradient when the box has no area.
export function uprightPathGradient(paint: Extract<Paint, { kind: "path" }>, placement: ShapePlacement, turn: number): Paint {
	const width = placement.width
	const height = placement.height

	if (!(width > 0 && height > 0)) return paint

	const { cx, cy, rx, ry, inner } = pathGradientCircle(paint, width, height)
	const matrix = multiply(uprightMatrix(placement, turn), [rx * width, 0, 0, ry * height, cx * width, cy * height])

	if (!matrix.every(Number.isFinite)) return paint

	return {
		kind: "gradient",
		type: "radial",
		stops: {
			offsets: Float32Array.from(paint.stops.offsets, offset => inner + Math.min(1, Math.max(0, offset)) * (1 - inner)),
			colors: paint.stops.colors
		},
		matrix,
		spread: "pad"
	}
}

// One fill element -> paint index, NO_PAINT or GROUP_PAINT; undefined when it paints nothing usable.
export function readFillElement(
	context: PaintContext,
	reader: DrawingReader,
	fill: number,
	placeholder?: Rgba,
	placement?: ShapePlacement
): number | undefined {
	if (fill < 0) return undefined

	const list = context.list

	switch (reader.local(fill)) {
		case "noFill":
			return NO_PAINT
		case "grpFill":
			return GROUP_PAINT
		case "solidFill": {
			const color = readColorIn(reader, fill, context.theme, placeholder)

			return color === undefined ? undefined : list.paint({ kind: "solid", color })
		}
		case "gradFill": {
			const stops = gradientStops(context, reader, fill, placeholder)

			if (stops.offsets.length === 0) return undefined
			if (stops.offsets.length === 1) return list.paint({ kind: "solid", color: stops.colors[0] ?? BLACK })

			const path = reader.child(fill, D.A, "path")

			if (path >= 0) {
				const shape = reader.attr(path, "path")
				const paint: Extract<Paint, { kind: "path" }> = {
					kind: "path",
					shape: shape === "rect" ? "rect" : shape === "shape" ? "shape" : "circle",
					stops,
					focus: insetOf(reader, reader.child(path, D.A, "fillToRect"))
				}
				const turn = pageTurn(context, reader, fill, placement)

				return list.paint(turn === 0 || placement === undefined ? paint : uprightPathGradient(paint, placement, turn))
			}

			const linear = reader.child(fill, D.A, "lin")
			const angle = linear < 0 ? 90 : reader.angle(linear, "ang", 0)

			return list.paint({
				kind: "linear",
				stops,
				angle: angle - pageTurn(context, reader, fill, placement),
				scaled: linear >= 0 && reader.bool(linear, "scaled", false)
			})
		}
		case "pattFill": {
			const preset = reader.attr(fill, "prst") ?? "pct5"

			return list.paint({
				kind: "pattern",
				pattern: patternPreset(preset),
				foreground: readColorIn(reader, reader.child(fill, D.A, "fgClr"), context.theme, placeholder) ?? BLACK,
				background: readColorIn(reader, reader.child(fill, D.A, "bgClr"), context.theme, placeholder) ?? WHITE
			})
		}
		case "blipFill": {
			const image = readBlip(context, reader, fill, placeholder)

			if (image < 0) return undefined

			const tile = reader.child(fill, D.A, "tile")
			const stretch = reader.child(fill, D.A, "stretch")
			const turn = pageTurn(context, reader, fill, placement)

			if (tile >= 0) {
				const flip = reader.attr(tile, "flip")
				const align = reader.attr(tile, "algn") ?? "tl"
				const tiling: ImageTile = {
					tx: reader.emu(tile, "tx", 0) / EMU_PER_PX,
					ty: reader.emu(tile, "ty", 0) / EMU_PER_PX,
					sx: reader.fraction(tile, "sx", 1),
					sy: reader.fraction(tile, "sy", 1),
					flip: flip === "x" || flip === "y" || flip === "xy" ? flip : "none",
					align: isTileAlign(align) ? align : "tl",
					// Kept upright: the tiling plane turned back about the box's centre.
					...(turn === 0 || placement === undefined ? {} : { matrix: uprightMatrix(placement, turn) })
				}

				return list.paint({ kind: "image", image, stretch: undefined, tile: tiling })
			}

			const inset = insetOf(reader, reader.child(stretch, D.A, "fillRect"))
			const stretched: Paint = { kind: "image", image, stretch: inset, tile: undefined }

			if (turn === 0 || placement === undefined) return list.paint(stretched)

			// Kept upright: the stretched picture laid out in the box, turned back about the box's centre, once (clipped to
			// the shape). A picture box with no area keeps the stretch, which draws nothing.
			const width = placement.width * (1 - inset.left - inset.right)
			const height = placement.height * (1 - inset.top - inset.bottom)
			const matrix = multiply(uprightMatrix(placement, turn), [
				1,
				0,
				0,
				1,
				placement.width * inset.left,
				placement.height * inset.top
			])

			if (!(width > 0 && height > 0) || !matrix.every(Number.isFinite)) return list.paint(stretched)

			return list.paint({
				kind: "image",
				image,
				stretch: undefined,
				tile: {
					tx: 0,
					ty: 0,
					sx: 1,
					sy: 1,
					flip: "none",
					align: "tl",
					width,
					height,
					matrix,
					clamp: true
				}
			})
		}
		default:
			return undefined
	}
}

// A style matrix reference (a:fillRef/a:lnRef/a:effectRef @idx with its colour) resolved against the
// theme's format scheme: the node of the referenced entry and the colour phClr stands for.
export interface StyleRef {
	readonly reader: DrawingReader
	readonly node: number
	readonly color: Rgba | undefined
}

export function styleRef(
	context: PaintContext,
	reader: DrawingReader,
	ref: number,
	kind: "fill" | "line" | "effect"
): StyleRef | undefined {
	if (ref < 0) return undefined

	const formats = context.theme.formats
	const index = reader.number(ref, "idx", 0)
	const color = readColor(reader, colorChild(reader, ref), context.theme)

	if (formats === undefined || index <= 0) return { reader, node: -1, color }

	// Fill indices from 1001 address the background fill list (§20.1.4.2.10).
	const entries =
		kind === "fill" ? (index >= 1001 ? formats.backgroundFills : formats.fills) : kind === "line" ? formats.lines : formats.effects
	const node = entries[(index >= 1001 ? index - 1001 : index - 1) | 0] ?? -1

	return { reader: formats.reader, node, color }
}

// The fill of a shape: its own fill element, else the style's fill reference.
export function shapeFill(
	context: PaintContext,
	reader: DrawingReader,
	spPr: number,
	fillRef: StyleRef | undefined,
	placement?: ShapePlacement
): number | undefined {
	const own = readFillElement(context, reader, fillChild(reader, spPr), undefined, placement)

	if (own !== undefined) return own
	if (fillRef === undefined || fillRef.node < 0) return undefined

	return readFillElement(context, fillRef.reader, fillRef.node, fillRef.color, placement)
}

const ARROW_SIZES: Readonly<Record<string, number>> = { sm: 2, med: 3, lg: 5 }

function arrowSize(size: string | undefined): number {
	return size !== undefined && Object.hasOwn(ARROW_SIZES, size) ? (ARROW_SIZES[size] ?? 3) : 3
}

export type ArrowType = "triangle" | "stealth" | "diamond" | "oval" | "arrow"

export interface LineEnd {
	readonly type: ArrowType
	// Multiples of the line width.
	readonly width: number
	readonly length: number
}

export interface LineStyle {
	readonly stroke: number
	readonly head: LineEnd | undefined
	readonly tail: LineEnd | undefined
}

function lineEnd(reader: DrawingReader, node: number): LineEnd | undefined {
	const type = reader.attr(node, "type")

	if (node < 0 || type === undefined || type === "none") return undefined
	if (type !== "triangle" && type !== "stealth" && type !== "diamond" && type !== "oval" && type !== "arrow") return undefined

	return { type, width: arrowSize(reader.attr(node, "w")), length: arrowSize(reader.attr(node, "len")) }
}

// a:ln properties, each falling back to the referenced theme line (and its phClr colour).
export function shapeLine(context: PaintContext, reader: DrawingReader, ln: number, lnRef: StyleRef | undefined): LineStyle | undefined {
	const base = lnRef !== undefined && lnRef.node >= 0 ? lnRef : undefined
	const pick = <T>(read: (r: DrawingReader, node: number) => T | undefined): T | undefined =>
		(ln >= 0 ? read(reader, ln) : undefined) ?? (base === undefined ? undefined : read(base.reader, base.node))
	let paint = ln >= 0 ? readFillElement(context, reader, fillChild(reader, ln)) : undefined

	if (paint === undefined && base !== undefined)
		paint = readFillElement(context, base.reader, fillChild(base.reader, base.node), base.color)
	// An a:ln with nothing but a width still strokes with the reference colour.
	if (paint === undefined && lnRef?.color !== undefined && (ln >= 0 || base !== undefined))
		paint = context.list.paint({ kind: "solid", color: lnRef.color })
	if (paint === undefined || paint === NO_PAINT || paint === GROUP_PAINT) return undefined

	const width = (pick((r, node) => (r.attr(node, "w") === undefined ? undefined : r.emu(node, "w", 0))) ?? 9525) / EMU_PER_PX
	const dash = pick((r, node) => r.attr(r.child(node, D.A, "prstDash"), "val"))
	const customNode = pick((r, node) => {
		const custom = r.child(node, D.A, "custDash")

		return custom < 0 ? undefined : { r, custom }
	})
	let customDash: Float32Array | null = null

	if (customNode !== undefined) {
		const values: number[] = []

		for (const ds of customNode.r.children(customNode.custom, D.A, "ds")) {
			values.push(customNode.r.fraction(ds, "d", 1), customNode.r.fraction(ds, "sp", 1))
		}

		if (values.length > 0) customDash = Float32Array.from(values)
	}

	const cap = pick((r, node) => r.attr(node, "cap"))
	const join = pick((r, node) =>
		r.child(node, D.A, "round") >= 0
			? "round"
			: r.child(node, D.A, "bevel") >= 0
				? "bevel"
				: r.child(node, D.A, "miter") >= 0
					? "miter"
					: undefined
	)
	const miterLimit = pick((r, node) => {
		const miter = r.child(node, D.A, "miter")

		return miter < 0 ? undefined : r.fraction(miter, "lim", 8)
	})
	const compound = pick((r, node) => r.attr(node, "cmpd"))
	const stroke: Stroke = {
		// A zero width is the thinnest line the device draws.
		width: width > 0 ? width : 1,
		paint,
		dash: dashPreset(dash),
		customDash,
		cap: cap === "rnd" ? "round" : cap === "sq" ? "square" : "flat",
		join: join ?? "round",
		miterLimit: miterLimit ?? 8,
		compound: compound === "dbl" || compound === "thickThin" || compound === "thinThick" || compound === "tri" ? compound : "sng",
		inset: pick((r, node) => r.attr(node, "algn")) === "in"
	}

	return {
		stroke: context.list.stroke(stroke),
		head: pick((r, node) => lineEnd(r, r.child(node, D.A, "headEnd"))),
		tail: pick((r, node) => lineEnd(r, r.child(node, D.A, "tailEnd")))
	}
}

// The first a:outerShdw of an a:effectLst (own, else the referenced theme effect), when effects are on.
export function shapeShadow(
	context: PaintContext,
	reader: DrawingReader,
	spPr: number,
	effectRef: StyleRef | undefined,
	placement?: ShapePlacement
): number {
	if (!context.effects) return -1

	const own = reader.child(spPr, D.A, "effectLst")
	let source: DrawingReader = reader
	let list = own
	let placeholder: Rgba | undefined

	if (own < 0 && effectRef !== undefined && effectRef.node >= 0) {
		source = effectRef.reader
		list = source.child(effectRef.node, D.A, "effectLst")
		placeholder = effectRef.color
	}

	const shadow = source.child(list, D.A, "outerShdw")

	if (shadow < 0) return -1

	const color = readColorIn(source, shadow, context.theme, placeholder)

	if (color === undefined) return -1

	const distance = source.emu(shadow, "dist", 0) / EMU_PER_PX
	// With rotWithShape (the default) the offset, scale and skew turn with the shape; all are read on the page.
	const rotates = source.bool(shadow, "rotWithShape", true)
	const onPage = placement === undefined ? undefined : placedOn(context, placement)
	const turn = onPage !== undefined && rotates ? shapeTurn(onPage) : 0
	const direction = ((source.angle(shadow, "dir", 0) + turn) * Math.PI) / 180
	const [dx, dy] = drawingOffset(context.outer, distance * Math.cos(direction), distance * Math.sin(direction))
	const sx = source.fraction(shadow, "sx", 1)
	const sy = source.fraction(shadow, "sy", 1)
	const matrix =
		onPage === undefined
			? undefined
			: shadowMatrix(
					onPage,
					sx,
					sy,
					source.angle(shadow, "kx", 0),
					source.angle(shadow, "ky", 0),
					source.attr(shadow, "algn") ?? "b",
					rotates,
					turn
				)
	const value: Shadow = {
		color,
		blur: source.emu(shadow, "blurRad", 0) / EMU_PER_PX,
		dx,
		dy,
		sx,
		sy,
		...(matrix === undefined ? {} : { matrix })
	}

	return context.list.shadow(value)
}

// A page-space offset (px) in drawing space: through the inverse of the outer transform's linear part.
function drawingOffset(outer: readonly number[] | undefined, dx: number, dy: number): [number, number] {
	if (outer === undefined) return [dx, dy]

	const m = matrixOf(outer)
	const inverse = invert([m[0], m[1], m[2], m[3], 0, 0])

	if (inverse === null) return [dx, dy]

	const x = inverse[0] * dx + inverse[2] * dy
	const y = inverse[1] * dx + inverse[3] * dy

	return Number.isFinite(x) && Number.isFinite(y) ? [x, y] : [dx, dy]
}

// ST_RectAlignment as fractions of a box.
const ALIGN_POINTS: Readonly<Record<string, readonly [number, number]>> = {
	tl: [0, 0],
	t: [0.5, 0],
	tr: [1, 0],
	l: [0, 0.5],
	ctr: [0.5, 0.5],
	r: [1, 0.5],
	bl: [0, 1],
	b: [0.5, 1],
	br: [1, 1]
}

// a:outerShdw's scale (sx, sy) and skew (kx, ky, degrees clockwise) about its alignment point (§20.1.8.49) as a
// transform of the item's local space; undefined when the shadow is a plain copy. With rotWithShape they act in the
// shape's turned frame about a point of its own box, else in the page's frame about a point of its bounding box.
// `placement` is taken to the page (placedOn), so the page's frame holds through a host's outer transform.
function shadowMatrix(
	placement: ShapePlacement,
	sx: number,
	sy: number,
	kx: number,
	ky: number,
	align: string,
	turns: boolean,
	turn: number
): number[] | undefined {
	if (sx === 1 && sy === 1 && kx === 0 && ky === 0) return undefined
	if (![sx, sy, kx, ky].every(Number.isFinite)) return undefined

	// Skews of ±90° and beyond have no finite transform.
	const skew = (degrees: number): number => Math.tan((Math.max(-89, Math.min(89, degrees)) * Math.PI) / 180)
	// skew * scale: x' = sx x + tan(kx) sy y, y' = tan(ky) sx x + sy y.
	let linear: Matrix = [sx, skew(ky) * sx, skew(kx) * sy, sy, 0, 0]
	const item = matrixOf(placement.matrix)
	const [ax, ay] = Object.hasOwn(ALIGN_POINTS, align) ? (ALIGN_POINTS[align] ?? [0.5, 1]) : [0.5, 1]
	let anchorX: number
	let anchorY: number

	if (turns) {
		if (turn !== 0) {
			const radians = (turn * Math.PI) / 180
			const cos = Math.cos(radians)
			const sin = Math.sin(radians)

			linear = multiply(multiply([cos, sin, -sin, cos, 0, 0], linear), [cos, -sin, sin, cos, 0, 0])
		}

		// The point of the shape's own box as it is seen (its flips undone).
		const x = (placement.flipH ? 1 - ax : ax) * placement.width
		const y = (placement.flipV ? 1 - ay : ay) * placement.height

		anchorX = item[0] * x + item[2] * y + item[4]
		anchorY = item[1] * x + item[3] * y + item[5]
	} else {
		let minX = Infinity
		let minY = Infinity
		let maxX = -Infinity
		let maxY = -Infinity

		for (const [x, y] of [
			[0, 0],
			[placement.width, 0],
			[0, placement.height],
			[placement.width, placement.height]
		] as const) {
			const px = item[0] * x + item[2] * y + item[4]
			const py = item[1] * x + item[3] * y + item[5]

			minX = Math.min(minX, px)
			minY = Math.min(minY, py)
			maxX = Math.max(maxX, px)
			maxY = Math.max(maxY, py)
		}

		anchorX = minX + ax * (maxX - minX)
		anchorY = minY + ay * (maxY - minY)
	}

	const [a, b, c, d] = linear
	const around: Matrix = [a, b, c, d, anchorX - (a * anchorX + c * anchorY), anchorY - (b * anchorX + d * anchorY)]
	const inverse = invert(item)

	if (inverse === null) return undefined

	const matrix = multiply(inverse, multiply(around, item))

	return matrix.every(Number.isFinite) ? matrix : undefined
}

// An effect of an a:effectLst as drawn around a shape (§20.1.8): colours resolved, sizes in px, directions in
// degrees clockwise. A prstShdw is its offset at the preset's colour (the preset's shape is not drawn).
export type ShapeEffect =
	| {
			readonly kind: "outerShadow" | "innerShadow"
			readonly color: Rgba
			readonly blur: number
			readonly dx: number
			readonly dy: number
			readonly sx: number
			readonly sy: number
	  }
	| { readonly kind: "glow"; readonly color: Rgba; readonly radius: number }
	| { readonly kind: "softEdge"; readonly radius: number }
	| { readonly kind: "blur"; readonly radius: number }
	| {
			readonly kind: "reflection"
			readonly blur: number
			readonly startAlpha: number
			readonly endAlpha: number
			readonly endPos: number
			readonly distance: number
			readonly direction: number
	  }

export interface ShapeEffects {
	readonly effects: readonly ShapeEffect[]
	// Per effect, the element it was read from (outerShdw, prstShdw…).
	readonly sources: readonly string[]
	// Effect elements read but not drawn as written (a preset shadow's shape, a shadow's skew or alignment, an
	// effect DAG, 3D), by local name.
	readonly approximated: readonly string[]
	// Effect elements after the first of their kind: CT_EffectList (§20.1.8.26) holds each kind at most once, so
	// only the first is read and the rest are counted, not drawn.
	readonly repeated: number
}

const NO_EFFECTS: ShapeEffects = { effects: [], sources: [], approximated: [], repeated: 0 }

// The effects of a shape's properties: its own a:effectLst (or a:effectDag, counted as approximated), else the
// one its style's effect reference names in the theme. Read whether or not `context.effects` is on.
export function shapeEffects(context: PaintContext, reader: DrawingReader, spPr: number, effectRef: StyleRef | undefined): ShapeEffects {
	let source: DrawingReader = reader
	let list = reader.child(spPr, D.A, "effectLst")
	let placeholder: Rgba | undefined
	const approximated: string[] = []

	if (list < 0 && reader.child(spPr, D.A, "effectDag") >= 0) return { effects: [], sources: [], approximated: ["effectDag"], repeated: 0 }

	if (list < 0 && effectRef !== undefined && effectRef.node >= 0) {
		source = effectRef.reader
		list = source.child(effectRef.node, D.A, "effectLst")
		placeholder = effectRef.color

		if (list < 0 && source.child(effectRef.node, D.A, "effectDag") >= 0) approximated.push("effectDag")
	}

	if (list < 0) return approximated.length === 0 ? NO_EFFECTS : { effects: [], sources: [], approximated, repeated: 0 }

	const document = source.document
	const effects: ShapeEffect[] = []
	const sources: string[] = []
	const color = (node: number): Rgba | undefined => readColorIn(source, node, context.theme, placeholder)
	// In drawing space; an a:outerShdw with rotWithShape="0" keeps its direction on the page (through the outer transform).
	const offset = (node: number): { dx: number; dy: number } => {
		const distance = source.emu(node, "dist", 0) / EMU_PER_PX
		const direction = (source.angle(node, "dir", 0) * Math.PI) / 180
		const dx = distance * Math.cos(direction)
		const dy = distance * Math.sin(direction)

		if (source.local(node) !== "outerShdw" || source.bool(node, "rotWithShape", true)) return { dx, dy }

		const [x, y] = drawingOffset(context.outer, dx, dy)

		return { dx: x, dy: y }
	}

	const seen = new Set<string>()
	let repeated = 0

	for (let effect = document.firstChildElement(list); effect >= 0; effect = document.nextSiblingElement(effect)) {
		if (source.group(effect) !== D.A) continue

		const local = document.localName(effect)

		if (seen.has(local)) {
			repeated++

			continue
		}

		seen.add(local)

		switch (local) {
			case "outerShdw":
			case "innerShdw": {
				const shadowColor = color(effect)

				if (shadowColor === undefined) break

				const sx = source.fraction(effect, "sx", 1)
				const sy = source.fraction(effect, "sy", 1)

				// The painters draw the shadow at the shape's size, unskewed: a scaled or skewed shadow is not as written.
				if (
					local === "outerShdw" &&
					(sx !== 1 ||
						sy !== 1 ||
						source.attr(effect, "kx") !== undefined ||
						source.attr(effect, "ky") !== undefined ||
						source.attr(effect, "algn") !== undefined)
				)
					approximated.push(local)

				effects.push({
					kind: local === "outerShdw" ? "outerShadow" : "innerShadow",
					color: shadowColor,
					blur: source.emu(effect, "blurRad", 0) / EMU_PER_PX,
					...offset(effect),
					sx,
					sy
				})
				sources.push(local)

				break
			}
			case "prstShdw": {
				const shadowColor = color(effect)

				if (shadowColor === undefined) break

				approximated.push(local)
				effects.push({ kind: "outerShadow", color: shadowColor, blur: 0, ...offset(effect), sx: 1, sy: 1 })
				sources.push(local)

				break
			}
			case "glow": {
				const glowColor = color(effect)
				const radius = source.emu(effect, "rad", 0) / EMU_PER_PX

				if (glowColor !== undefined && radius > 0) {
					effects.push({ kind: "glow", color: glowColor, radius })
					sources.push(local)
				}

				break
			}
			case "softEdge": {
				const radius = source.emu(effect, "rad", 0) / EMU_PER_PX

				if (radius > 0) {
					effects.push({ kind: "softEdge", radius })
					sources.push(local)
				}

				break
			}
			case "blur": {
				const radius = source.emu(effect, "rad", 0) / EMU_PER_PX

				if (radius > 0) {
					effects.push({ kind: "blur", radius })
					sources.push(local)
				}
				if (source.bool(effect, "grow", true) === false) approximated.push("blur")

				break
			}
			case "reflection": {
				// §20.1.8.50 defaults: stA 100%, endA 0%, endPos 100%; skew, scale other than a mirror and the fade
				// direction are not drawn.
				if (
					source.attr(effect, "kx") !== undefined ||
					source.attr(effect, "ky") !== undefined ||
					source.fraction(effect, "sy", -1) !== -1 ||
					source.attr(effect, "fadeDir") !== undefined
				)
					approximated.push(local)

				effects.push({
					kind: "reflection",
					blur: source.emu(effect, "blurRad", 0) / EMU_PER_PX,
					startAlpha: source.fraction(effect, "stA", 1),
					endAlpha: source.fraction(effect, "endA", 0),
					endPos: source.fraction(effect, "endPos", 1),
					distance: source.emu(effect, "dist", 0) / EMU_PER_PX,
					direction: source.angle(effect, "dir", 0)
				})
				sources.push(local)

				break
			}
			default:
				// fillOverlay and the effect-container forms are not drawn.
				approximated.push(local)
		}
	}

	return { effects, sources, approximated, repeated }
}
