import { readColorIn, type DrawingTheme } from "../../drawingml/color"
import {
	DrawingList,
	ITEM_FLOATS,
	ITEM_INTS,
	ItemFlag,
	ItemFloat,
	ItemInt,
	ItemKind,
	PathCommand,
	rgba,
	type Paint,
	type Rgba
} from "../../drawingml/displayList"
import type { StyleRef } from "../../drawingml/fill"
import { BEVEL_DEFAULT, CAMERAS, MIN_DEPTH } from "../../drawingml/camera3d"
import { D, EMU_PER_PX, type DrawingReader } from "../../drawingml/reader"
import type { Bevel } from "../model"
import type { ResolveLevel } from "./resolve"
import type { RenderReport } from "./effects"

// 3D on a shape (ECMA-376 §20.1.5: a:scene3d, a:sp3d) as a parallel projection: the camera's rotation turns the
// shape's plane into an affine placement, an extrusion is swept behind the front face along the projected depth
// axis and a top bevel is drawn as lit and shaded bands inside the face's outline. Lighting is one directional
// light from the rig's direction; materials, contours and perspective foreshortening are approximated.

// Light rig directions (ST_LightRigDirection, §20.1.10.30) as where the light comes from on the slide (y down).
const LIGHT_DIRECTIONS: ReadonlyMap<string, readonly [number, number]> = new Map([
	["t", [0, -1]],
	["b", [0, 1]],
	["l", [-1, 0]],
	["r", [1, 0]],
	["tl", [-Math.SQRT1_2, -Math.SQRT1_2]],
	["tr", [Math.SQRT1_2, -Math.SQRT1_2]],
	["bl", [-Math.SQRT1_2, Math.SQRT1_2]],
	["br", [Math.SQRT1_2, Math.SQRT1_2]]
])

// Brightness and band opacity steps: shades of one face direction share one item.
const SHADE_STEPS = 8
// A cubic or quadratic segment as straight pieces.
const CURVE_PIECES = 8
// The longest miter of an inset corner, in bevel widths.
const MITER_LIMIT = 4
// Projections this close to edge-on draw no depth (their inverse would not be finite).
const EDGE_ON = 1e-3
// The most flattened outline points a shape's 3D is built from; past it the shape is drawn flat.
const MAX_OUTLINE_POINTS = 4096

export interface Shape3D {
	// The rotated plane as a 2D matrix about the box's centre (a b c d e f, drawing px); absent when the camera shows
	// the shape face on.
	readonly projection?: readonly number[]
	// The 3D rotation (row-major 3 x 3), what faces' normals turn by for lighting.
	readonly rotation: readonly number[]
	// Unit vector to the light, camera space (y down, z toward the viewer).
	readonly light: readonly [number, number, number]
	// Where the back of the extrusion lands relative to its front, drawing px before the projection.
	readonly depth?: readonly [number, number]
	readonly extrusionColor?: Rgba
	// The top bevel's width and height, px.
	readonly bevel?: readonly [number, number]
	// The text keeps facing the viewer (a:flatTx).
	readonly flatText: boolean
}

interface Found {
	readonly reader: DrawingReader
	readonly node: number
	readonly placeholder?: Rgba
}

// The 3D a resolved shape shows: its own (or its nearest level's) a:scene3d and a:sp3d, else its style's effect
// reference's; undefined when it is drawn flat (no camera turn, no extrusion or bevel).
export function readShape3D(
	levels: readonly ResolveLevel[],
	effectRef: StyleRef | undefined,
	theme: DrawingTheme,
	width: number,
	height: number,
	rotation: number,
	report: RenderReport
): Shape3D | undefined {
	const find = (name: string, among: readonly ResolveLevel[] = levels, styled = true): Found | undefined => {
		for (const level of among) {
			const source = level.source
			const node = source === undefined ? -1 : source.reader.child(source.properties, D.A, name)

			if (source !== undefined && node >= 0) return { reader: source.reader, node }
		}

		if (!styled) return undefined

		const node = effectRef === undefined || effectRef.node < 0 ? -1 : effectRef.reader.child(effectRef.node, D.A, name)

		return effectRef === undefined || node < 0
			? undefined
			: { reader: effectRef.reader, node, ...(effectRef.color === undefined ? {} : { placeholder: effectRef.color }) }
	}
	// An edited top bevel (props.bevel) stands for its level's a:sp3d, the rest of it the level's source's; a bevel is
	// written with its level's own a:scene3d (a default one where its source has none), so no farther one lights it.
	const edited = levels.findIndex(level => level.shape.props?.bevel !== undefined)
	const nearer = edited < 0 ? levels : levels.slice(0, edited + 1)
	const bevelEdit = edited < 0 ? undefined : levels[edited]?.shape.props?.bevel
	const scene = bevelEdit === undefined || bevelEdit === "none" ? find("scene3d") : find("scene3d", nearer, false)
	const solid = bevelEdit === undefined ? find("sp3d") : find("sp3d", nearer, false)

	if (scene === undefined && solid === undefined && (bevelEdit === undefined || bevelEdit === "none")) return undefined

	const turn = camera(scene, rotation, "scene3d", report)
	const r = turn.rotation
	const light = lightOf(scene)
	const flatText = levels.some(level => {
		const body = bodyPrOf(level)

		return body !== undefined && body.reader.child(body.node, D.A, "flatTx") >= 0
	})
	const projection = turn.flat ? undefined : projectionOf(r, width, height)

	let depth: readonly [number, number] | undefined
	let extrusionColor: Rgba | undefined
	let bevel: readonly [number, number] | undefined

	const h = solid === undefined ? 0 : Math.max(0, solid.reader.emu(solid.node, "extrusionH", 0)) / EMU_PER_PX

	// Perspective foreshortens a turned plane or an extrusion's sides; a face-on flat shape shows none.
	if (turn.perspective && (!turn.flat || h > 0)) report.approximate("scene3d:perspective")

	if (solid !== undefined) {
		const { reader, node } = solid
		const bevelT = reader.child(node, D.A, "bevelT")
		const bevelB = reader.child(node, D.A, "bevelB")
		const material = reader.attr(node, "prstMaterial")

		if (h > 0) {
			// The back of the extrusion in camera space, taken back through the face's own 2D placement.
			const sx = turn.slant === undefined ? -h * (r[2] ?? 0) : h * turn.slant[0]
			const sy = turn.slant === undefined ? -h * (r[5] ?? 0) : h * turn.slant[1]
			const [a = 1, c = 0, , b = 0, d = 1] = r
			const det = a * d - b * c

			if (Math.abs(det) > EDGE_ON) {
				const local: [number, number] = [(d * sx - c * sy) / det, (-b * sx + a * sy) / det]

				if (Math.hypot(local[0], local[1]) > MIN_DEPTH) depth = local
			}

			const clr = reader.child(node, D.A, "extrusionClr")

			extrusionColor = clr < 0 ? undefined : readColorIn(reader, clr, theme, solid.placeholder)
		}

		if (bevelEdit !== undefined) bevel = editedBevel(bevelEdit)
		else if (bevelT >= 0 && reader.attr(bevelT, "prst") !== "none") {
			const w = Math.max(0, reader.emu(bevelT, "w", BEVEL_DEFAULT)) / EMU_PER_PX
			const bh = Math.max(0, reader.emu(bevelT, "h", BEVEL_DEFAULT)) / EMU_PER_PX

			if (w > 0 && bh > 0) bevel = [w, bh]
		}

		if (reader.emu(node, "contourW", 0) > 0) report.approximate("sp3d:contour")
		// Drawn approximately, or not drawn: a bottom bevel and a material other than the default matte.
		if (
			depth !== undefined ||
			bevel !== undefined ||
			(bevelB >= 0 && reader.attr(bevelB, "prst") !== "none") ||
			(material !== undefined && material !== "warmMatte")
		)
			report.approximate("sp3d")
	}

	if (solid === undefined && bevelEdit !== undefined) {
		bevel = editedBevel(bevelEdit)

		if (bevel !== undefined) report.approximate("sp3d")
	}

	if (projection === undefined && depth === undefined && bevel === undefined) return undefined

	return {
		...(projection === undefined ? {} : { projection }),
		rotation: r,
		light,
		...(depth === undefined ? {} : { depth }),
		...(extrusionColor === undefined ? {} : { extrusionColor }),
		...(bevel === undefined ? {} : { bevel }),
		flatText
	}
}

// A level's a:bodyPr (its shape's own text body properties), or undefined.
function bodyPrOf(level: ResolveLevel): { readonly reader: DrawingReader; readonly node: number } | undefined {
	const source = level.source

	if (source === undefined) return undefined

	const node = source.reader.child(source.reader.child(source.element, D.P, "txBody"), D.A, "bodyPr")

	return node < 0 ? undefined : { reader: source.reader, node }
}

// A turn's top-left 2 x 2 as a 2D matrix about the box's centre.
function projectionOf(r: readonly number[], width: number, height: number): number[] {
	const [a = 1, c = 0, , b = 0, d = 1] = r
	const cx = width / 2
	const cy = height / 2

	return [a, b, c, d, cx - a * cx - c * cy, cy - b * cx - d * cy]
}

function editedBevel(edit: Bevel | "none"): readonly [number, number] | undefined {
	if (edit === "none") return undefined

	const w = Math.max(0, edit.w) / EMU_PER_PX
	const h = Math.max(0, edit.h) / EMU_PER_PX

	return w > 0 && h > 0 ? [w, h] : undefined
}

// The text's own 3D (a:bodyPr's a:scene3d and a:sp3d, from the nearest level that has them): its camera turn as a 2D
// matrix about the box's centre, applied over what the text is otherwise placed through; undefined when it shows the
// text face on. Bevelled or extruded glyphs are drawn flat.
export function readText3D(levels: readonly ResolveLevel[], width: number, height: number, report: RenderReport): number[] | undefined {
	let scene: Found | undefined
	let solid: Found | undefined

	for (const level of levels) {
		const body = bodyPrOf(level)

		if (body === undefined) continue

		const sceneNode = scene === undefined ? body.reader.child(body.node, D.A, "scene3d") : -1
		const solidNode = solid === undefined ? body.reader.child(body.node, D.A, "sp3d") : -1

		if (sceneNode >= 0) scene = { reader: body.reader, node: sceneNode }
		if (solidNode >= 0) solid = { reader: body.reader, node: solidNode }
		if (scene !== undefined && solid !== undefined) break
	}

	if (solid !== undefined) {
		const { reader, node } = solid
		const bevel = (name: string): boolean => {
			const child = reader.child(node, D.A, name)

			return child >= 0 && reader.attr(child, "prst") !== "none"
		}

		if (reader.emu(node, "extrusionH", 0) > 0 || reader.emu(node, "contourW", 0) > 0 || bevel("bevelT") || bevel("bevelB"))
			report.approximate("text3d:sp3d")
	}

	if (scene === undefined) return undefined

	const turn = camera(scene, 0, "text3d", report)

	if (turn.perspective && !turn.flat) report.approximate("text3d:perspective")

	return turn.flat ? undefined : projectionOf(turn.rotation, width, height)
}

// The camera's rotation: its own a:rot (latitude about x after longitude about y, then the revolution in the view's
// plane: a shape's is its own turn, which the layer's placement carries), else its preset's.
interface Camera {
	readonly rotation: number[]
	readonly flat: boolean
	readonly perspective: boolean
	readonly slant?: readonly [number, number]
}

function camera(scene: Found | undefined, rotation: number, key: "scene3d" | "text3d", report: RenderReport): Camera {
	const node = scene === undefined ? -1 : scene.reader.child(scene.node, D.A, "camera")

	if (scene === undefined || node < 0) return { rotation: IDENTITY3, flat: true, perspective: false }

	const reader = scene.reader
	const preset = CAMERAS.get(reader.attr(node, "prst") ?? "")
	const rot = reader.child(node, D.A, "rot")
	const radians = (degrees: number): number => (degrees * Math.PI) / 180
	const perspective = preset?.perspective === true

	if (rot >= 0) {
		const lat = reader.angle(rot, "lat", 0)
		const lon = reader.angle(rot, "lon", 0)
		const rev = reader.angle(rot, "rev", 0)

		const tilt = times(rotateX(radians(lat)), rotateY(radians(lon)))
		const tilted = !isIdentity(tilt)

		if (key === "scene3d" && tilted && Math.abs(normalized(rev - rotation)) > 0.5) report.approximate(`${key}:revolution`)
		if (tilted) report.approximate(key)

		const r = key === "text3d" && Math.abs(normalized(rev)) > 1e-9 ? times(rotateZ(radians(rev)), tilt) : tilt
		const flat = isIdentity(r)

		// Face-on text shows no foreshortening, turned in its plane or not.
		return {
			rotation: r,
			flat,
			perspective: perspective && (key === "scene3d" || tilted),
			...(flat && preset?.slant !== undefined ? { slant: slantOf(preset.slant) } : {})
		}
	}

	if (preset === undefined) return { rotation: IDENTITY3, flat: true, perspective: false }

	const r = times(times(rotateX(radians(preset.x / 60000)), rotateY(radians(preset.y / 60000))), rotateZ(radians(preset.z / 60000)))
	const flat = isIdentity(r)

	if (!flat) report.approximate(key)

	return { rotation: r, flat, perspective, ...(preset.slant === undefined ? {} : { slant: slantOf(preset.slant) }) }
}

// An oblique camera's depth axis: toward the side it looks from, the preset's share of the depth long.
function slantOf([ox, oy, share]: readonly [number, number, number]): readonly [number, number] {
	const length = Math.hypot(ox, oy)

	return length === 0 ? [0, 0] : [((ox / length) * share) / 100, ((oy / length) * share) / 100]
}

function lightOf(scene: Found | undefined): [number, number, number] {
	const rig = scene === undefined ? -1 : scene.reader.child(scene.node, D.A, "lightRig")
	const [x, y] = LIGHT_DIRECTIONS.get(scene === undefined || rig < 0 ? "t" : (scene.reader.attr(rig, "dir") ?? "t")) ?? [0, -1]
	const length = Math.hypot(x, y, 1)

	return [x / length, y / length, 1 / length]
}

const IDENTITY3: number[] = [1, 0, 0, 0, 1, 0, 0, 0, 1]

function normalized(degrees: number): number {
	const turned = degrees % 360

	return turned > 180 ? turned - 360 : turned < -180 ? turned + 360 : turned
}

function isIdentity(r: readonly number[]): boolean {
	return r.every((value, k) => Math.abs(value - (IDENTITY3[k] ?? 0)) < 1e-9)
}

function rotateX(angle: number): number[] {
	const c = Math.cos(angle)
	const s = Math.sin(angle)

	return [1, 0, 0, 0, c, -s, 0, s, c]
}

function rotateY(angle: number): number[] {
	const c = Math.cos(angle)
	const s = Math.sin(angle)

	return [c, 0, s, 0, 1, 0, -s, 0, c]
}

function rotateZ(angle: number): number[] {
	const c = Math.cos(angle)
	const s = Math.sin(angle)

	return [c, -s, 0, s, c, 0, 0, 0, 1]
}

function times(m: readonly number[], n: readonly number[]): number[] {
	const out = [0, 0, 0, 0, 0, 0, 0, 0, 0]

	for (let row = 0; row < 3; row++)
		for (let col = 0; col < 3; col++) {
			let sum = 0

			for (let k = 0; k < 3; k++) sum += (m[row * 3 + k] ?? 0) * (n[k * 3 + col] ?? 0)

			out[row * 3 + col] = sum
		}

	return out
}

// How lit a face whose outward normal is (nx, ny, nz) in the shape's space is: the cosine to the light after the
// camera's turn (negative: facing away).
function lit(solid: Shape3D, nx: number, ny: number, nz: number): number {
	const r = solid.rotation
	const [lx, ly, lz] = solid.light
	const x = (r[0] ?? 1) * nx + (r[1] ?? 0) * ny + (r[2] ?? 0) * nz
	const y = (r[3] ?? 0) * nx + (r[4] ?? 1) * ny + (r[5] ?? 0) * nz
	const z = (r[6] ?? 0) * nx + (r[7] ?? 0) * ny + (r[8] ?? 1) * nz
	const length = Math.hypot(x, y, z) || 1

	return (x * lx + y * ly + z * lz) / length
}

// The closed outlines a filled item shows, as x y pairs in drawing space (curves flattened).
function outlines(list: DrawingList, item: number): number[][] {
	const f = item * ITEM_FLOATS
	const floats = list.itemFloats
	const a = floats[f + ItemFloat.A] ?? 1
	const b = floats[f + ItemFloat.B] ?? 0
	const c = floats[f + ItemFloat.C] ?? 0
	const d = floats[f + ItemFloat.D] ?? 1
	const e = floats[f + ItemFloat.E] ?? 0
	const ff = floats[f + ItemFloat.F] ?? 0
	const out: number[][] = []
	let current: number[] = []
	const add = (x: number, y: number): void => {
		current.push(a * x + c * y + e, b * x + d * y + ff)
	}
	const flush = (): void => {
		if (current.length >= 6) out.push(current)

		current = []
	}
	const count = list.itemInt(item, ItemInt.COMMAND_COUNT)

	if (count <= 0) {
		const x = floats[f + ItemFloat.X] ?? 0
		const y = floats[f + ItemFloat.Y] ?? 0
		const w = floats[f + ItemFloat.WIDTH] ?? 0
		const h = floats[f + ItemFloat.HEIGHT] ?? 0

		add(x, y)
		add(x + w, y)
		add(x + w, y + h)
		add(x, y + h)
		flush()

		return out
	}

	const commands = list.commands
	const coords = list.coords
	const first = list.itemInt(item, ItemInt.FIRST_COMMAND)
	let at = list.itemInt(item, ItemInt.FIRST_COORD)
	let x = 0
	let y = 0

	for (let k = first; k < first + count; k++) {
		switch (commands[k]) {
			case PathCommand.MOVE:
				flush()
				x = coords[at] ?? 0
				y = coords[at + 1] ?? 0
				add(x, y)
				at += 2
				break
			case PathCommand.LINE:
				x = coords[at] ?? 0
				y = coords[at + 1] ?? 0
				add(x, y)
				at += 2
				break
			case PathCommand.QUAD: {
				const qx = coords[at] ?? 0
				const qy = coords[at + 1] ?? 0
				const ex = coords[at + 2] ?? 0
				const ey = coords[at + 3] ?? 0

				for (let p = 1; p <= CURVE_PIECES; p++) {
					const t = p / CURVE_PIECES
					const u = 1 - t

					add(u * u * x + 2 * u * t * qx + t * t * ex, u * u * y + 2 * u * t * qy + t * t * ey)
				}

				x = ex
				y = ey
				at += 4
				break
			}
			case PathCommand.CUBIC: {
				const x1 = coords[at] ?? 0
				const y1 = coords[at + 1] ?? 0
				const x2 = coords[at + 2] ?? 0
				const y2 = coords[at + 3] ?? 0
				const ex = coords[at + 4] ?? 0
				const ey = coords[at + 5] ?? 0

				for (let p = 1; p <= CURVE_PIECES; p++) {
					const t = p / CURVE_PIECES
					const u = 1 - t

					add(
						u * u * u * x + 3 * u * u * t * x1 + 3 * u * t * t * x2 + t * t * t * ex,
						u * u * u * y + 3 * u * u * t * y1 + 3 * u * t * t * y2 + t * t * t * ey
					)
				}

				x = ex
				y = ey
				at += 6
				break
			}
			case PathCommand.CLOSE:
				flush()
				break
			default:
				break
		}
	}

	flush()

	return out
}

function signedArea(points: readonly number[]): number {
	let sum = 0
	const n = points.length / 2

	for (let k = 0; k < n; k++) {
		const j = (k + 1) % n

		sum += (points[k * 2] ?? 0) * (points[j * 2 + 1] ?? 0) - (points[j * 2] ?? 0) * (points[k * 2 + 1] ?? 0)
	}

	return sum / 2
}

// The colour a face of an item is seen in when the solid gives none: its fill's (a gradient's first stop).
function faceColor(paint: Paint | undefined): Rgba | undefined {
	switch (paint?.kind) {
		case "solid":
			return paint.color
		case "linear":
		case "path":
		case "gradient":
			return paint.stops.colors[0]
		case "pattern":
			return paint.foreground
		default:
			return undefined
	}
}

function shaded(color: Rgba, brightness: number): Rgba {
	const channel = (shift: number): number => Math.round(((color >>> shift) & 255) * brightness)

	return ((channel(24) << 24) | (channel(16) << 16) | (channel(8) << 8) | (color & 255)) >>> 0
}

// The items the shape's face is made of: what is filled, drawn and not text.
function faceItems(list: DrawingList, end: number): number[] {
	const out: number[] = []

	for (let item = 0; item < end; item++) {
		const kind = list.kind(item)
		const flags = list.itemInt(item, ItemInt.FLAGS)

		if ((flags & ItemFlag.HIDDEN) !== 0 || (flags & ItemFlag.DECORATION) !== 0) continue
		if (kind === ItemKind.IMAGE || (kind === ItemKind.PATH && list.itemInt(item, ItemInt.FILL) >= 0)) out.push(item)
	}

	return out
}

// Flattened outline points of a filled item, counted from its commands without flattening them.
function outlinePoints(list: DrawingList, item: number): number {
	const count = list.itemInt(item, ItemInt.COMMAND_COUNT)

	if (count <= 0) return 4

	const commands = list.commands
	const first = list.itemInt(item, ItemInt.FIRST_COMMAND)
	let points = 0

	for (let k = first; k < first + count; k++) {
		const command = commands[k]

		points += command === PathCommand.QUAD || command === PathCommand.CUBIC ? CURVE_PIECES : command === PathCommand.CLOSE ? 0 : 1
	}

	return points
}

// The nonzero winding of `polygons` at (x, y); its parity is the even-odd rule's.
function windingAt(polygons: readonly Contour[], x: number, y: number): number {
	let winding = 0

	for (const { points, box } of polygons) {
		if (y < box[1] || y >= box[3] || x > box[2]) continue

		const n = points.length / 2

		for (let k = 0; k < n; k++) {
			const j = (k + 1) % n
			const x0 = points[k * 2] ?? 0
			const y0 = points[k * 2 + 1] ?? 0
			const x1 = points[j * 2] ?? 0
			const y1 = points[j * 2 + 1] ?? 0
			const side = (x1 - x0) * (y - y0) - (x - x0) * (y1 - y0)

			if (y0 <= y) {
				if (y1 > y && side > 0) winding++
			} else if (y1 <= y && side < 0) winding--
		}
	}

	return winding
}

// A flattened subpath with the sign that turns its edges' (ey, -ex) normals away from the item's material: its
// winding's for an outer contour, the opposite for a hole.
interface Contour {
	readonly points: number[]
	readonly box: readonly [number, number, number, number]
	outward: number
}

function contoursOf(list: DrawingList, item: number): Contour[] {
	const out: Contour[] = []

	for (const points of outlines(list, item)) {
		let minX = Infinity
		let minY = Infinity
		let maxX = -Infinity
		let maxY = -Infinity

		for (let k = 0; k < points.length; k += 2) {
			const x = points[k] ?? 0
			const y = points[k + 1] ?? 0

			minX = Math.min(minX, x)
			maxX = Math.max(maxX, x)
			minY = Math.min(minY, y)
			maxY = Math.max(maxY, y)
		}

		out.push({ points, box: [minX, minY, maxX, maxY], outward: Math.sign(signedArea(points)) || 1 })
	}

	if (out.length < 2) return out

	// Which side of each subpath the fill is on: probed just either side of its longest edge's midpoint.
	const evenOdd = (list.itemInt(item, ItemInt.FLAGS) & ItemFlag.EVEN_ODD) !== 0
	const filled = (x: number, y: number): boolean => {
		const winding = windingAt(out, x, y)

		return evenOdd ? (winding & 1) !== 0 : winding !== 0
	}

	for (const contour of out) {
		const { points } = contour
		const n = points.length / 2
		let best = -1
		let bestLength = 0

		for (let k = 0; k < n; k++) {
			const j = (k + 1) % n
			const length = Math.hypot((points[j * 2] ?? 0) - (points[k * 2] ?? 0), (points[j * 2 + 1] ?? 0) - (points[k * 2 + 1] ?? 0))

			if (length > bestLength) {
				best = k
				bestLength = length
			}
		}

		if (best < 0) continue

		const j = (best + 1) % n
		const ex = (points[j * 2] ?? 0) - (points[best * 2] ?? 0)
		const ey = (points[j * 2 + 1] ?? 0) - (points[best * 2 + 1] ?? 0)
		const mx = ((points[best * 2] ?? 0) + (points[j * 2] ?? 0)) / 2
		const my = ((points[best * 2 + 1] ?? 0) + (points[j * 2 + 1] ?? 0)) / 2
		const step = Math.min(0.01, bestLength / 100) / bestLength
		const nx = contour.outward * ey * step
		const ny = contour.outward * -ex * step

		if (filled(mx + nx, my + ny) && !filled(mx - nx, my - ny)) contour.outward = -contour.outward
	}

	return out
}

// A quad's corners appended turned the positive way.
function pushQuad(out: number[], x0: number, y0: number, x1: number, y1: number, x2: number, y2: number, x3: number, y3: number): void {
	// Twice the signed area (shoelace over the four corners).
	const area = x0 * y1 - x1 * y0 + (x1 * y2 - x2 * y1) + (x2 * y3 - x3 * y2) + (x3 * y0 - x0 * y3)

	if (area < 0) out.push(x3, y3, x2, y2, x1, y1, x0, y0)
	else out.push(x0, y0, x1, y1, x2, y2, x3, y3)
}

// Quadrilaterals by fill colour, emitted as one path item each (every quad turned the same way, so a nonzero fill
// draws their union); flat x y runs of 8 per quad.
class Faces {
	private readonly byColor = new Map<Rgba, number[]>()

	add(color: Rgba, x0: number, y0: number, x1: number, y1: number, x2: number, y2: number, x3: number, y3: number): void {
		let held = this.byColor.get(color)

		if (held === undefined) {
			held = []
			this.byColor.set(color, held)
		}

		pushQuad(held, x0, y0, x1, y1, x2, y2, x3, y3)
	}

	get empty(): boolean {
		return this.byColor.size === 0
	}

	// Every quad, of all colours, as flat runs of 8.
	*quads(): Generator<readonly number[]> {
		yield* this.byColor.values()
	}

	emit(list: DrawingList, source: number): number {
		let added = 0

		for (const [color, quads] of this.byColor) {
			const firstCommand = list.commandCount
			const firstCoord = list.coordCount

			for (let k = 0; k < quads.length; k += 8) {
				list.moveTo(quads[k] ?? 0, quads[k + 1] ?? 0)
				list.lineTo(quads[k + 2] ?? 0, quads[k + 3] ?? 0)
				list.lineTo(quads[k + 4] ?? 0, quads[k + 5] ?? 0)
				list.lineTo(quads[k + 6] ?? 0, quads[k + 7] ?? 0)
				list.close()
			}

			list.addItem(
				ItemKind.PATH,
				[1, 0, 0, 1, 0, 0],
				0,
				0,
				list.width,
				list.height,
				firstCommand,
				firstCoord,
				list.paint({ kind: "solid", color }),
				-1,
				-1,
				-1,
				0,
				source
			)
			added++
		}

		return added
	}
}

// Moves the last `count` items of the list to stand before item `at`.
function moveLastItems(list: DrawingList, at: number, count: number): void {
	const total = list.itemCount
	const start = total - count

	if (count <= 0 || at >= start) return

	const rotate = <T extends Float32Array | Int32Array>(array: T, stride: number): void => {
		const moved = array.slice(start * stride, total * stride)

		array.copyWithin((at + count) * stride, at * stride, start * stride)
		array.set(moved, at * stride)
	}

	rotate(list.itemFloats, ITEM_FLOATS)
	rotate(list.itemInts, ITEM_INTS)
	rotate(list.itemBounds, 4)

	if (list.itemClips !== null) rotate(list.itemClips, 1)
	if (list.itemEffects !== null) rotate(list.itemEffects, 1)
}

// Where 3D items went into a drawing: `count` items before what was item `at`.
export interface Inserted {
	readonly at: number
	readonly count: number
}

// The drawing the faces are read from when it is not the one drawn into: the list before its metafile pictures were
// expanded (a picture's face is its frame) and where each of its items starts in the drawn list.
export interface FaceSource {
	readonly list: DrawingList
	readonly starts: Int32Array
}

// Draws a shape's extrusion under its face and its top bevel over it (under its text), in the drawing's own space;
// the projection is the layer's. What was inserted, in order, for the callers that index items. A shape whose
// outlines pass the point budget is drawn flat.
export function drawShape3D(list: DrawingList, solid: Shape3D, report: RenderReport, from?: FaceSource): Inserted[] {
	const inserted: Inserted[] = []
	const depth = solid.depth
	const bevel = solid.bevel

	if (depth === undefined && bevel === undefined) return inserted

	const source = from?.list ?? list
	const cut = firstText(source)
	const items = faceItems(source, cut)

	if (items.length === 0) return inserted

	let points = 0

	for (const item of items) points += outlinePoints(source, item)

	if (points > MAX_OUTLINE_POINTS) {
		report.approximate("sp3d:complex")

		return inserted
	}

	const shapes = items.map(item => ({ item, contours: contoursOf(source, item) }))
	const sourceId = source.itemInt(items[0] ?? 0, ItemInt.SOURCE)

	if (depth !== undefined) {
		const [dx, dy] = depth
		const faces = new Faces()

		for (const { item, contours } of shapes) {
			const fill = source.itemInt(item, ItemInt.FILL)
			const base = solid.extrusionColor ?? faceColor(source.paints[fill]) ?? rgba("808080")

			for (const { points: polygon, outward } of contours) {
				const n = polygon.length / 2

				for (let k = 0; k < n; k++) {
					const j = (k + 1) % n
					const px = polygon[k * 2] ?? 0
					const py = polygon[k * 2 + 1] ?? 0
					const qx = polygon[j * 2] ?? 0
					const qy = polygon[j * 2 + 1] ?? 0
					const ex = qx - px
					const ey = qy - py
					const length = Math.hypot(ex, ey)

					if (length === 0) continue

					// Outward normal of the edge; the side is seen when the depth recedes past it.
					const nx = (outward * ey) / length
					const ny = (outward * -ex) / length

					if (nx * dx + ny * dy <= 0) continue

					const brightness = 0.35 + 0.65 * Math.max(0, lit(solid, nx, ny, 0))
					const step = Math.round(brightness * SHADE_STEPS) / SHADE_STEPS

					faces.add(shaded(base, step), px, py, qx, qy, qx + dx, qy + dy, px + dx, py + dy)
				}
			}
		}

		const first = shapes[0]?.item ?? 0
		const back = solid.extrusionColor ?? faceColor(source.paints[source.itemInt(first, ItemInt.FILL)]) ?? rgba("808080")
		const caster = shadowCaster(
			list,
			solid,
			shapes,
			faces,
			back,
			from === undefined ? cut : (from.starts[cut] ?? list.itemCount),
			sourceId
		)
		const scope = list.effectScope
		// A metafile picture's shadow is an effect of its items, no item's own: its sides, and a fill drawn between the two,
		// cast it with them.
		const picture = caster > 0 || faces.empty ? undefined : items.find(item => source.itemInt(item, ItemInt.SHADOW) >= 0)
		const start = picture === undefined ? undefined : from?.starts[picture]

		if (start !== undefined) {
			list.effectScope = list.itemEffect(start)

			for (let item = 0; item < start; item++) list.setItemEffects(item, list.effectScope)
		}

		const count = caster + faces.emit(list, sourceId)

		list.effectScope = scope
		moveLastItems(list, 0, count)

		if (count > 0) inserted.push({ at: 0, count })
	}

	if (bevel !== undefined) {
		const [width, height] = bevel
		const flat = lit(solid, 0, 0, 1)
		const faces = new Faces()
		const normals: number[] = []
		const inner: number[] = []

		for (const { contours } of shapes) {
			for (const { points: polygon, outward, box } of contours) {
				const n = polygon.length / 2
				const w = Math.min(width, (box[2] - box[0]) / 4, (box[3] - box[1]) / 4)

				if (!(w > 0.25)) continue

				normals.length = 0
				inner.length = 0

				for (let k = 0; k < n; k++) {
					const j = (k + 1) % n
					const ex = (polygon[j * 2] ?? 0) - (polygon[k * 2] ?? 0)
					const ey = (polygon[j * 2 + 1] ?? 0) - (polygon[k * 2 + 1] ?? 0)
					const length = Math.hypot(ex, ey)

					normals.push(length === 0 ? 0 : (outward * ey) / length, length === 0 ? 0 : (outward * -ex) / length)
				}

				// Each corner moved into the material along its bisector (mitered, bounded).
				for (let k = 0; k < n; k++) {
					const prev = (k + n - 1) % n
					const ax = normals[prev * 2] ?? 0
					const ay = normals[prev * 2 + 1] ?? 0
					const bx = normals[k * 2] ?? 0
					const by = normals[k * 2 + 1] ?? 0
					const denom = 1 + ax * bx + ay * by
					let mx = denom > 1e-6 ? ((ax + bx) * w) / denom : bx * w
					let my = denom > 1e-6 ? ((ay + by) * w) / denom : by * w
					const reach = Math.hypot(mx, my)

					if (reach > w * MITER_LIMIT) {
						mx = (mx / reach) * w * MITER_LIMIT
						my = (my / reach) * w * MITER_LIMIT
					}

					inner.push((polygon[k * 2] ?? 0) - mx, (polygon[k * 2 + 1] ?? 0) - my)
				}

				// A slope rising from the edge into the material: its normal leans out by the bevel's height over its width.
				const lean = height / width

				for (let k = 0; k < n; k++) {
					const nx = normals[k * 2] ?? 0
					const ny = normals[k * 2 + 1] ?? 0

					if (nx === 0 && ny === 0) continue

					const delta = lit(solid, nx * lean, ny * lean, 1) - flat
					const step = Math.round(Math.min(1, Math.abs(delta) * 1.5) * SHADE_STEPS) / SHADE_STEPS

					if (step === 0) continue

					const j = (k + 1) % n

					faces.add(
						rgba(delta > 0 ? "FFFFFF" : "000000", step * 0.6),
						polygon[k * 2] ?? 0,
						polygon[k * 2 + 1] ?? 0,
						polygon[j * 2] ?? 0,
						polygon[j * 2 + 1] ?? 0,
						inner[j * 2] ?? 0,
						inner[j * 2 + 1] ?? 0,
						inner[k * 2] ?? 0,
						inner[k * 2 + 1] ?? 0
					)
				}
			}
		}

		// The source's first text (the shape's own story, not a metafile's) in the drawn list, after the sides.
		const at = (from === undefined ? cut : (from.starts[cut] ?? list.itemCount)) + (inserted[0]?.count ?? 0)
		const count = faces.emit(list, sourceId)

		moveLastItems(list, at, count)

		if (count > 0) inserted.push({ at, count })
	}

	return inserted
}

// The whole solid casts the shape's outer shadow: the shadow moves from the face item that carried it (before `end`)
// to one item, under the sides, whose path is the face's outline joined with every side (outer contours and quads
// turned the positive way, holes the other, so a nonzero fill is their union), in the carrier's own space so a
// shadow's alignment to its box holds. Its fill is the extrusion's back (`base` shaded), seen only through gaps the
// sides leave. 1 when added, else 0.
function shadowCaster(
	list: DrawingList,
	solid: Shape3D,
	shapes: readonly { readonly item: number; readonly contours: readonly Contour[] }[],
	faces: Faces,
	base: Rgba,
	end: number,
	source: number
): number {
	let carrier = -1

	for (let item = 0; item < end && carrier < 0; item++)
		if (list.kind(item) !== ItemKind.TEXT && list.itemInt(item, ItemInt.SHADOW) >= 0) carrier = item

	if (carrier < 0 || faces.empty) return 0

	const f = carrier * ITEM_FLOATS
	const floats = list.itemFloats
	const a = floats[f + ItemFloat.A] ?? 1
	const b = floats[f + ItemFloat.B] ?? 0
	const c = floats[f + ItemFloat.C] ?? 0
	const d = floats[f + ItemFloat.D] ?? 1
	const e = floats[f + ItemFloat.E] ?? 0
	const ff = floats[f + ItemFloat.F] ?? 0
	const det = a * d - b * c

	if (!(Math.abs(det) > 1e-9)) return 0

	const local = (x: number, y: number): [number, number] => [(d * (x - e) - c * (y - ff)) / det, (-b * (x - e) + a * (y - ff)) / det]
	const path = (points: readonly number[], start: number, n: number, reversed: boolean): void => {
		for (let k = 0; k < n; k++) {
			const at = start + (reversed ? n - 1 - k : k)
			const [x, y] = local(points[at * 2] ?? 0, points[at * 2 + 1] ?? 0)

			if (k === 0) list.moveTo(x, y)
			else list.lineTo(x, y)
		}

		list.close()
	}
	const firstCommand = list.commandCount
	const firstCoord = list.coordCount

	for (const { contours } of shapes)
		for (const { points, outward } of contours) {
			const area = signedArea(points)
			// An outer contour's outward sign is its winding's; a hole's is the opposite.
			const hole = outward !== (Math.sign(area) || 1)

			path(points, 0, points.length / 2, hole ? area > 0 : area < 0)
		}

	for (const quads of faces.quads()) for (let k = 0; k < quads.length; k += 8) path(quads, k / 2, 4, false)

	const back = Math.round((0.35 + 0.65 * Math.max(0, lit(solid, 0, 0, -1))) * SHADE_STEPS) / SHADE_STEPS

	list.addItem(
		ItemKind.PATH,
		[a, b, c, d, e, ff],
		floats[f + ItemFloat.X] ?? 0,
		floats[f + ItemFloat.Y] ?? 0,
		floats[f + ItemFloat.WIDTH] ?? 0,
		floats[f + ItemFloat.HEIGHT] ?? 0,
		firstCommand,
		firstCoord,
		list.paint({ kind: "solid", color: shaded(base, back) }),
		-1,
		-1,
		list.itemInt(carrier, ItemInt.SHADOW),
		0,
		source
	)
	list.itemInts[carrier * ITEM_INTS + ItemInt.SHADOW] = -1

	return 1
}

// The first text item (where a shape's text cuts its drawing), or the item count.
function firstText(list: DrawingList): number {
	for (let item = 0; item < list.itemCount; item++) if (list.kind(item) === ItemKind.TEXT) return item

	return list.itemCount
}

// An item index after the insertions.
export function shiftedItem(at: number, inserted: readonly Inserted[]): number {
	let out = at

	for (const step of inserted) if (out >= step.at) out += step.count

	return out
}
