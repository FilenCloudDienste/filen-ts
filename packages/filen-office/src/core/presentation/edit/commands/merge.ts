import { DrawingList, PATH_COMMAND_COORDS, PathCommand } from "../../../drawingml/displayList"
import { PathFill } from "../../../drawingml/geometry/program"
import { EMU_PER_PX } from "../../../drawingml/reader"
import { boxTurn, geometryInto } from "../../geometryPaths"
import {
	PATH_CLOSE,
	PATH_LINE,
	PATH_MOVE,
	type CustomPath,
	type Geometry,
	type ShapeRef,
	type SlideRef,
	type TextBody,
	type Xfrm
} from "../../model"
import { MAX_REGIONS, regionFaces, ringComponents, signedArea, type Region, type Ring } from "../../pathBoolean"
import type { DeckOp } from "../ops"
import { oneStep } from "./batch"

// Merge Shapes: the filled outlines of several shapes (each as it shows on the slide: flips, then its turn) combined
// into custom outlines (a:custGeom, ECMA-376 Part 1 §20.1.9.8), curves flattened. Union keeps what any covers,
// Combine what an odd number covers, Intersect what all cover, Subtract the first minus the others, and Fragment
// cuts the shapes into every piece their outlines bound. The result takes the first shape's place and formatting (as
// PowerPoint takes the first selected): its outline and box are replaced (unturned) and the others deleted; Fragment's
// further pieces are copies of it without its text.

export type MergeKind = "union" | "combine" | "fragment" | "intersect" | "subtract"

export const MERGE_KINDS: readonly MergeKind[] = ["union", "combine", "fragment", "intersect", "subtract"]

export const MAX_MERGE_SHAPES = MAX_REGIONS

// A shape to merge: its id, its box on the slide and its outline (the session's shapeGeometry).
export interface MergeSource {
	readonly id: number
	readonly box: Xfrm
	readonly geometry: Geometry
}

// One outline of a merge, with the box it fills.
export interface MergedPiece {
	readonly xfrm: Xfrm
	readonly geometry: Geometry
}

// EMU per unit of the integer grid the outlines are merged on (about a hundredth of a pixel).
const GRID = 100
// px: how far a flattened curve may stray from the curve.
const TOLERANCE = 0.05
const MAX_CURVE_STEPS = 64
// Edges of all the outlines together (the work their cut pieces take is bounded apart, by regionFaces).
const MAX_EDGES = 12_000
// Fragment makes one shape per piece.
export const MAX_FRAGMENT_PIECES = 1000
// Pieces narrower on average than this (px), or smaller than MIN_AREA (px²), are slivers left where outlines that
// meet were flattened or rounded apart: dropped. Both shrink for shapes so small that a real piece could be.
const MIN_WIDTH = 2 * TOLERANCE
const MIN_AREA = 0.25
// px per unit of the grid.
const GRID_PX = GRID / EMU_PER_PX

const scratch = new DrawingList()

function curveSteps(dd: number, factor: number): number {
	return Math.min(MAX_CURVE_STEPS, Math.max(1, Math.ceil(Math.sqrt((dd * factor) / TOLERANCE))))
}

// The shape's filled outline on the merge grid (units of GRID EMU from `origin`); undefined for an unknown preset or
// an empty box.
function shapeRegion(source: MergeSource, origin: { readonly x: number; readonly y: number }): Region | undefined {
	const box = source.box

	if (!(box.cx > 0) || !(box.cy > 0)) return undefined

	const list = scratch

	list.rewindPath(0, 0)

	const drawn = geometryInto(list, source.geometry, box.cx, box.cy)

	if (drawn === undefined) return undefined

	const paths = drawn.filter(path => path.fill !== PathFill.NONE)
	const { cos, sin } = boxTurn(box)
	const flipX = box.flipH ? -1 : 1
	const flipY = box.flipV ? -1 : 1
	const halfW = box.cx / 2
	const halfH = box.cy / 2
	const centreX = box.x + halfW - origin.x
	const centreY = box.y + halfH - origin.y
	const coords = list.coords
	const region: Ring[][] = []

	for (const path of paths) {
		const rings: Ring[] = []
		let ring: number[] = []
		let x = 0
		let y = 0
		const add = (px: number, py: number): void => {
			const lx = (px * EMU_PER_PX - halfW) * flipX
			const ly = (py * EMU_PER_PX - halfH) * flipY
			const gx = Math.round((lx * cos - ly * sin + centreX) / GRID)
			const gy = Math.round((lx * sin + ly * cos + centreY) / GRID)
			const n = ring.length

			if (n === 0 || ring[n - 2] !== gx || ring[n - 1] !== gy) ring.push(gx, gy)

			x = px
			y = py
		}
		const end = (): void => {
			const n = ring.length

			// The closing point is the start.
			if (n >= 4 && ring[0] === ring[n - 2] && ring[1] === ring[n - 1]) ring.length -= 2
			if (ring.length >= 6) rings.push(ring)

			ring = []
		}
		let at = path.firstCoord

		for (let k = path.firstCommand; k < path.firstCommand + path.commandCount; k++) {
			const command = list.commands[k]
			const c = (offset: number): number => coords[at + offset] ?? 0

			switch (command) {
				case PathCommand.MOVE:
					end()
					add(c(0), c(1))
					break
				case PathCommand.LINE:
					add(c(0), c(1))
					break
				case PathCommand.CUBIC: {
					const x0 = x
					const y0 = y
					const dd = Math.max(
						Math.hypot(x0 - 2 * c(0) + c(2), y0 - 2 * c(1) + c(3)),
						Math.hypot(c(0) - 2 * c(2) + c(4), c(1) - 2 * c(3) + c(5))
					)
					const steps = curveSteps(dd, 0.75)

					for (let s = 1; s <= steps; s++) {
						const t = s / steps
						const u = 1 - t

						add(
							u * u * u * x0 + 3 * u * u * t * c(0) + 3 * u * t * t * c(2) + t * t * t * c(4),
							u * u * u * y0 + 3 * u * u * t * c(1) + 3 * u * t * t * c(3) + t * t * t * c(5)
						)
					}
					break
				}
				case PathCommand.QUAD: {
					const x0 = x
					const y0 = y
					const steps = curveSteps(Math.hypot(x0 - 2 * c(0) + c(2), y0 - 2 * c(1) + c(3)), 0.25)

					for (let s = 1; s <= steps; s++) {
						const t = s / steps
						const u = 1 - t

						add(u * u * x0 + 2 * u * t * c(0) + t * t * c(2), u * u * y0 + 2 * u * t * c(1) + t * t * c(3))
					}
					break
				}
				default:
					end()
					break
			}

			at += PATH_COMMAND_COORDS[command ?? PathCommand.CLOSE] ?? 0
		}

		end()

		if (rings.length > 0) region.push(rings)
	}

	list.rewindPath(0, 0)

	return region
}

// Which coverage masks (bit k: inside shape k) each merge keeps, as a face label (0: dropped).
function labelOf(kind: MergeKind, count: number): (mask: number) => number {
	const all = count >= 31 ? 0x7fffffff : (1 << count) - 1

	switch (kind) {
		case "union":
			return mask => (mask === 0 ? 0 : 1)
		case "combine":
			return mask => {
				let bits = 0

				for (let m = mask; m !== 0; m &= m - 1) bits++

				return bits % 2
			}
		case "intersect":
			return mask => (mask === all ? 1 : 0)
		case "subtract":
			return mask => (mask === 1 ? 1 : 0)
		case "fragment":
			return mask => mask
	}
}

// Rings on the grid as a custom outline and the box it fills (unturned, unflipped).
function pieceOf(rings: readonly Ring[], origin: { readonly x: number; readonly y: number }): MergedPiece {
	let minX = Infinity
	let minY = Infinity
	let maxX = -Infinity
	let maxY = -Infinity

	for (const ring of rings) {
		for (let i = 0; i < ring.length; i += 2) {
			const x = (ring[i] ?? 0) * GRID + origin.x
			const y = (ring[i + 1] ?? 0) * GRID + origin.y

			minX = Math.min(minX, x)
			minY = Math.min(minY, y)
			maxX = Math.max(maxX, x)
			maxY = Math.max(maxY, y)
		}
	}

	const w = Math.max(1, maxX - minX)
	const h = Math.max(1, maxY - minY)
	let commandCount = 0
	let coordCount = 0

	for (const ring of rings) {
		commandCount += (ring.length >> 1) + 1
		coordCount += ring.length
	}

	const commands = new Uint8Array(commandCount)
	const coords = new Float64Array(coordCount)
	let c = 0
	let k = 0

	for (const ring of rings) {
		for (let i = 0; i < ring.length; i += 2) {
			commands[c++] = i === 0 ? PATH_MOVE : PATH_LINE
			coords[k++] = (ring[i] ?? 0) * GRID + origin.x - minX
			coords[k++] = (ring[i + 1] ?? 0) * GRID + origin.y - minY
		}

		commands[c++] = PATH_CLOSE
	}

	const path: CustomPath = { w, h, fill: "norm", stroke: true, extrusionOk: false, commands, coords }

	return {
		xfrm: { x: minX, y: minY, cx: w, cy: h, rot: 0, flipH: false, flipV: false },
		geometry: { kind: "custom", guides: [], paths: [path] }
	}
}

// The outlines a merge of `shapes` (the first the one the others act on) makes: one for every kind but Fragment,
// which makes one per piece (the largest first). Empty when nothing is left (an Intersect of shapes that do not
// overlap); undefined for fewer than two shapes or more than MAX_MERGE_SHAPES, an outline this build cannot draw,
// outlines too detailed to merge, or a Fragment of more than MAX_FRAGMENT_PIECES pieces.
export function mergedOutlines(shapes: readonly MergeSource[], kind: MergeKind): MergedPiece[] | undefined {
	const first = shapes[0]

	if (first === undefined || shapes.length < 2 || shapes.length > MAX_MERGE_SHAPES) return undefined

	const origin = { x: Math.round(first.box.x + first.box.cx / 2), y: Math.round(first.box.y + first.box.cy / 2) }
	const regions: Region[] = []

	for (const shape of shapes) {
		const region = shapeRegion(shape, origin)

		if (region === undefined) return undefined

		regions.push(region)
	}

	const faces = regionFaces(regions, labelOf(kind, shapes.length), MAX_EDGES)

	if (faces === undefined) return undefined

	// px: the shortest side of any shape.
	const side = Math.min(...shapes.map(shape => Math.min(shape.box.cx, shape.box.cy))) / EMU_PER_PX
	const sliver: Sliver = { width: Math.min(MIN_WIDTH, side / 100), area: Math.min(MIN_AREA, (side / 20) ** 2) }

	if (kind !== "fragment") {
		const rings = (faces.get(1) ?? []).filter(ring => visible(Math.abs(signedArea(ring)), perimeter(ring), sliver))

		return rings.length === 0 ? [] : [pieceOf(rings, origin)]
	}

	const pieces: { readonly rings: Ring[]; readonly area: number }[] = []

	for (const rings of faces.values()) {
		for (const component of ringComponents(rings)) {
			const area = component.reduce((sum, ring) => sum + signedArea(ring), 0)

			if (
				!visible(
					area,
					component.reduce((sum, ring) => sum + perimeter(ring), 0),
					sliver
				)
			)
				continue
			if (pieces.length === MAX_FRAGMENT_PIECES) return undefined

			pieces.push({ rings: component, area })
		}
	}

	return pieces.sort((a, b) => b.area - a.area).map(piece => pieceOf(piece.rings, origin))
}

// The least mean width (px) and area (px²) of a piece that shows.
interface Sliver {
	readonly width: number
	readonly area: number
}

// Whether rings of twice the area `area2` and perimeter `length` (grid units) make a piece that shows.
function visible(area2: number, length: number, sliver: Sliver): boolean {
	const area = (area2 / 2) * GRID_PX * GRID_PX

	return area >= sliver.area && (2 * area) / (length * GRID_PX) >= sliver.width
}

function perimeter(ring: Ring): number {
	const n = ring.length >> 1
	let sum = 0

	for (let i = 0; i < n; i++) {
		const j = i + 1 === n ? 0 : i + 1

		sum += Math.hypot((ring[j * 2] ?? 0) - (ring[i * 2] ?? 0), (ring[j * 2 + 1] ?? 0) - (ring[i * 2 + 1] ?? 0))
	}

	return sum
}

// What a merge sends, as one step. `taken`: every shape id the slide holds (its outline's, hidden shapes and group
// members included), from which Fragment's copies are given ids of their own; `text`: whether the first shape holds a
// body, which Fragment's copies are given empty. "empty" when the merge leaves nothing, undefined when it cannot be
// made.
export function mergeShapesOp(
	slide: SlideRef,
	shapes: readonly MergeSource[],
	kind: MergeKind,
	options: { readonly taken?: Iterable<number>; readonly text?: boolean } = {}
): DeckOp | "empty" | undefined {
	const first = shapes[0]
	const pieces = mergedOutlines(shapes, kind)

	if (first === undefined || pieces === undefined) return undefined
	if (pieces.length === 0) return "empty"

	const ops: DeckOp[] = []
	const targets: ShapeRef[] = [{ slide, id: first.id }]

	if (pieces.length > 1) {
		if (options.taken === undefined) return undefined

		let next = Math.max(0, ...options.taken, ...shapes.map(shape => shape.id)) + 1

		for (let k = 1; k < pieces.length; k++) {
			const id = next++

			ops.push({ family: "shape", kind: "duplicate", slide, shapes: [first.id], dx: 0, dy: 0, ids: [id] })
			targets.push({ slide, id })
		}
	}

	pieces.forEach((piece, k) => {
		const target = targets[k]

		if (target === undefined) return

		ops.push(
			{ family: "shape", kind: "setXfrm", target, xfrm: piece.xfrm },
			{ family: "shape", kind: "setProps", target, props: { geometry: piece.geometry } }
		)

		if (k > 0 && options.text === true) ops.push({ family: "text", kind: "setText", target, body: emptyBody() })
	})

	const others = shapes.slice(1).map(shape => shape.id)

	if (others.length > 0) ops.push({ family: "shape", kind: "delete", slide, shapes: others })

	return oneStep(ops)[0]
}

function emptyBody(): TextBody {
	return { bodyPr: {}, paragraphs: [{ pPr: {}, runs: [] }] }
}
