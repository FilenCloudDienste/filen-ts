import { formulaAdjust, presetProgram } from "../drawingml/geometry/evaluate"
import { presetSites } from "./connectionSites"
import { lineEndXfrm, lineEnds } from "./edit/commands/shape"
import { shownThrough } from "./groupSpace"
import { PATH_CLOSE, PATH_CUBIC, PATH_LINE, PATH_MOVE, PATH_QUAD, type CustomPath, type Geometry, type ShapeNode, type Xfrm } from "./model"

// Glued connectors (a:stCxn, a:endCxn): where an end lands when the shape it is glued to moves, resizes, turns or
// flips, and where a connection site of a shape shows on the slide. Slide EMU throughout; a box's turn in 60,000ths
// of a degree, clockwise, its flips applied before the turn.

interface Point {
	readonly x: number
	readonly y: number
}

function radians(rot: number): number {
	return (rot / 60_000 / 180) * Math.PI
}

// A point of a box's own space (x, y from its top-left before its flips and turn) where it shows on the slide.
export function sitePoint(xfrm: Xfrm, x: number, y: number): Point {
	const angle = radians(xfrm.rot)
	const cos = Math.cos(angle)
	const sin = Math.sin(angle)
	const lx = (xfrm.flipH ? xfrm.cx - x : x) - xfrm.cx / 2
	const ly = (xfrm.flipV ? xfrm.cy - y : y) - xfrm.cy / 2

	return { x: xfrm.x + xfrm.cx / 2 + lx * cos - ly * sin, y: xfrm.y + xfrm.cy / 2 + lx * sin + ly * cos }
}

// A point glued to a shape whose box goes from `from` to `to`: the same place of the shape, its offset from the centre
// along the box's own axes scaled with the box and mirrored with its flips. A connection site is a point of the
// shape's geometry, which scales with its box, so it lands on the same site.
export function followBox(point: Point, from: Xfrm, to: Xfrm): Point {
	const before = radians(from.rot)
	const dx = point.x - (from.x + from.cx / 2)
	const dy = point.y - (from.y + from.cy / 2)
	let lx = dx * Math.cos(before) + dy * Math.sin(before)
	let ly = -dx * Math.sin(before) + dy * Math.cos(before)

	// An axis of no extent keeps the offset as it is.
	if (from.cx > 0) lx *= to.cx / from.cx
	if (from.cy > 0) ly *= to.cy / from.cy
	if (from.flipH !== to.flipH) lx = -lx
	if (from.flipV !== to.flipV) ly = -ly

	const after = radians(to.rot)

	return {
		x: to.x + to.cx / 2 + lx * Math.cos(after) - ly * Math.sin(after),
		y: to.y + to.cy / 2 + lx * Math.sin(after) + ly * Math.cos(after)
	}
}

// A connector's box with its ends at `start` and `end`: its turn kept, the box spanning the two ends along its own axes
// (an end past the other flips that axis), as dragging each end there would leave it.
export function withEnds(xfrm: Xfrm, start: Point, end: Point): Xfrm {
	return lineEndXfrm(lineEndXfrm(xfrm, "start", start), "end", end)
}

export function sameBox(a: Xfrm, b: Xfrm): boolean {
	return a.x === b.x && a.y === b.y && a.cx === b.cx && a.cy === b.cy && a.rot === b.rot && a.flipH === b.flipH && a.flipV === b.flipV
}

// sitePoint undone: a slide point in a box's own space (x, y from its top-left before its flips and turn).
export function boxPoint(xfrm: Xfrm, point: Point): Point {
	const angle = radians(xfrm.rot)
	const dx = point.x - (xfrm.x + xfrm.cx / 2)
	const dy = point.y - (xfrm.y + xfrm.cy / 2)
	const lx = dx * Math.cos(angle) + dy * Math.sin(angle) + xfrm.cx / 2
	const ly = -dx * Math.sin(angle) + dy * Math.cos(angle) + xfrm.cy / 2

	return { x: xfrm.flipH ? xfrm.cx - lx : lx, y: xfrm.flipV ? xfrm.cy - ly : ly }
}

export interface ShownShape {
	readonly shape: ShapeNode
	readonly box?: Xfrm
}

// The shapes of `shapes` (groups' members included) by id, each with its box as it shows on the slide through its
// groups (the first of an id in document order), in one walk.
export function shownShapes(shapes: readonly ShapeNode[]): Map<number, ShownShape> {
	const out = new Map<number, ShownShape>()
	const walk = (list: readonly ShapeNode[], chain: readonly Xfrm[]): void => {
		for (const shape of list) {
			if (!out.has(shape.id))
				out.set(
					shape.id,
					shape.xfrm === undefined ? { shape } : { shape, box: chain.length === 0 ? shape.xfrm : shownThrough(chain, shape.xfrm) }
				)

			if (shape.children !== undefined) walk(shape.children, shape.xfrm === undefined ? chain : [...chain, shape.xfrm])
		}
	}

	walk(shapes, [])

	return out
}

interface Ends {
	readonly start: Point
	readonly end: Point
}

// The first point of a path and its last (where its final command ends), in its own w × h space; undefined for one
// that does not start with a move or holds an arc.
function pathEndpoints(path: CustomPath): { readonly first: Point; readonly last: Point } | undefined {
	if (path.commands[0] !== PATH_MOVE) return undefined

	const coords = path.coords
	let at = 0
	let x = 0
	let y = 0
	let startX = 0
	let startY = 0

	for (const command of path.commands) {
		switch (command) {
			case PATH_MOVE:
				x = startX = coords[at] ?? 0
				y = startY = coords[at + 1] ?? 0
				at += 2
				break
			case PATH_LINE:
				x = coords[at] ?? 0
				y = coords[at + 1] ?? 0
				at += 2
				break
			case PATH_CUBIC:
				x = coords[at + 4] ?? 0
				y = coords[at + 5] ?? 0
				at += 6
				break
			case PATH_QUAD:
				x = coords[at + 2] ?? 0
				y = coords[at + 3] ?? 0
				at += 4
				break
			case PATH_CLOSE:
				x = startX
				y = startY
				break
			default:
				return undefined
		}
	}

	return { first: { x: coords[0] ?? 0, y: coords[1] ?? 0 }, last: { x, y } }
}

// A connector's ends on the slide (its box `xfrm`): a custom route's are its first and last points, which need not be
// corners of the box (an elbow that bends around a shape leaves it); any other outline's are the box's corners its
// flips name.
export function connectorEnds(shape: ShapeNode, xfrm: Xfrm): Ends {
	return routeEnds(shape.props?.geometry, xfrm)
}

// connectorEnds for a connector's outline `geometry`.
export function routeEnds(geometry: Geometry | undefined, xfrm: Xfrm): Ends {
	const first = geometry?.kind === "custom" ? geometry.paths[0] : undefined
	const last = geometry?.kind === "custom" ? geometry.paths.at(-1) : undefined
	const head = first === undefined ? undefined : pathEndpoints(first)
	const tail = last === undefined ? undefined : pathEndpoints(last)

	if (first === undefined || last === undefined || head === undefined || tail === undefined) return lineEnds(xfrm)

	const at = (path: CustomPath, point: Point): Point =>
		sitePoint(xfrm, point.x * (path.w > 0 ? xfrm.cx / path.w : 1), point.y * (path.h > 0 ? xfrm.cy / path.h : 1))

	return { start: at(first, head.first), end: at(last, tail.last) }
}

// How far (EMU) a point may be from another and be the same.
const SAME_POINT = 2

function samePoint(a: Point, b: Point): boolean {
	return Math.hypot(a.x - b.x, a.y - b.y) <= SAME_POINT
}

// The ways a connector's ends leave the shapes they are glued to (slide space; absent: the way each leaves now).
export interface Leaving {
	readonly start?: Point
	readonly end?: Point
}

// A glued connector's box, and its route when that changes too, with its ends (`ends` now) at `start` and `end`.
// A preset is stretched between them (withEnds), as PowerPoint re-routes one. A route of its own (`reshape`: a format
// that writes one) that is an elbow is rebuilt between the moved ends (elbowRoute), each end segment leaving its end
// the way `leaving` gives (the side of the shape it is glued to); any other route whose ends are its box's corners is
// stretched, and one whose ends are elsewhere (its box the bounds of a path that leaves the span of its ends) has each
// end dragged with the segment it starts or ends (movedSegments). A route's box is its new path's bounds.
export function reroutedConnector(
	shape: ShapeNode,
	xfrm: Xfrm,
	ends: Ends,
	start: Point,
	end: Point,
	reshape: boolean,
	leaving: Leaving = {}
): { readonly xfrm: Xfrm; readonly geometry?: Geometry } {
	return reroutedRoute(shape.props?.geometry, xfrm, ends, start, end, reshape, leaving)
}

// A connector's box and route with one end dragged to `to` and the other where it is (reroutedConnector), the dragged
// end leaving `to` the way `leave` gives (absent: the way it leaves now).
export function draggedEnd(
	geometry: Geometry | undefined,
	xfrm: Xfrm,
	which: "start" | "end",
	to: Point,
	leave?: Point
): { readonly xfrm: Xfrm; readonly geometry?: Geometry } {
	const ends = routeEnds(geometry, xfrm)
	const leaving = leave === undefined ? {} : which === "start" ? { start: leave } : { end: leave }

	return reroutedRoute(geometry, xfrm, ends, which === "start" ? to : ends.start, which === "end" ? to : ends.end, true, leaving)
}

// reroutedConnector for a connector's outline `geometry`.
export function reroutedRoute(
	geometry: Geometry | undefined,
	xfrm: Xfrm,
	ends: Ends,
	start: Point,
	end: Point,
	reshape: boolean,
	leaving: Leaving = {}
): { readonly xfrm: Xfrm; readonly geometry?: Geometry } {
	if (!reshape || geometry?.kind !== "custom") return { xfrm: withEnds(xfrm, start, end) }

	const corners = lineEnds(xfrm)
	const cornered = samePoint(ends.start, corners.start) && samePoint(ends.end, corners.end)

	return draggedRoute(geometry, xfrm, ends, start, end, leaving, cornered) ?? { xfrm: withEnds(xfrm, start, end) }
}

// A point turned by `angle` radians about the slide's origin (by minus a box's turn: onto the box's own axes).
function turned(point: Point, angle: number): Point {
	const cos = Math.cos(angle)
	const sin = Math.sin(angle)

	return { x: point.x * cos - point.y * sin, y: point.x * sin + point.y * cos }
}

// How far (EMU, 5 mm) an elbow's end segment leaves its glue point at least, or its own length when shorter.
const ESCAPE = 180_000

interface Spot {
	x: number
	y: number
}

// The way an end segment leaves its end: along x or y, towards larger (1) or smaller (-1) values.
interface Way {
	readonly horizontal: boolean
	readonly sign: number
}

function near(a: number, b: number): boolean {
	return Math.abs(a - b) <= SAME_POINT
}

// The axis a direction runs nearest to; undefined for none.
function wayOf(direction: Point | undefined): Way | undefined {
	if (direction === undefined || (direction.x === 0 && direction.y === 0)) return undefined

	const horizontal = Math.abs(direction.x) >= Math.abs(direction.y)

	return { horizontal, sign: Math.sign(horizontal ? direction.x : direction.y) }
}

// Points without one repeating the one before it, nor the middle of three on one line (no bend there).
function simplified(points: readonly Spot[]): Spot[] {
	const out: Spot[] = []

	for (const point of points) {
		const last = out.at(-1)

		if (last !== undefined && samePoint(last, point)) continue

		const before = out.at(-2)

		if (
			before !== undefined &&
			last !== undefined &&
			((near(before.x, last.x) && near(last.x, point.x)) || (near(before.y, last.y) && near(last.y, point.y)))
		)
			out[out.length - 1] = point
		else out.push(point)
	}

	return out
}

// A route's points, at least two.
function routePoints(points: readonly Spot[]): Spot[] {
	const out = simplified(points)

	return out.length === 1 ? [out[0] as Spot, out[0] as Spot] : out
}

// An elbow from `p0` to `pn` built afresh, each end segment leaving its end the way it gives, ESCAPE long at least: one
// bend where the two end segments' lines cross ahead of both, a step halfway between ends that face each other, a
// U past both ends that leave the same way, else a step between the two end segments.
function freshElbow(p0: Spot, way0: Way, pn: Spot, wayN: Way): Spot[] {
	const out = (point: Spot, way: Way): Spot =>
		way.horizontal ? { x: point.x + way.sign * ESCAPE, y: point.y } : { x: point.x, y: point.y + way.sign * ESCAPE }
	const a = out(p0, way0)
	const b = out(pn, wayN)
	const ahead = (point: Spot, from: Spot, way: Way): boolean => way.sign * (way.horizontal ? point.x - from.x : point.y - from.y) >= 0

	if (way0.horizontal !== wayN.horizontal) {
		const corner = way0.horizontal ? { x: b.x, y: a.y } : { x: a.x, y: b.y }

		if (ahead(corner, a, way0) && ahead(corner, b, wayN)) return routePoints([p0, corner, pn])

		return routePoints([p0, a, way0.horizontal ? { x: a.x, y: b.y } : { x: b.x, y: a.y }, b, pn])
	}

	const along = (point: Spot): number => (way0.horizontal ? point.x : point.y)
	const at = (value: number, across: Spot): Spot => (way0.horizontal ? { x: value, y: across.y } : { x: across.x, y: value })

	if (way0.sign === wayN.sign) {
		const far = way0.sign > 0 ? Math.max(along(a), along(b)) : Math.min(along(a), along(b))

		return routePoints([p0, at(far, a), at(far, b), pn])
	}

	if (way0.sign * (along(b) - along(a)) >= 0) {
		const middle = (along(a) + along(b)) / 2

		return routePoints([p0, at(middle, a), at(middle, b), pn])
	}

	const step = way0.horizontal ? (p0.y + pn.y) / 2 : (p0.x + pn.x) / 2
	const across = (point: Spot): Spot => (way0.horizontal ? { x: point.x, y: step } : { x: step, y: point.y })

	return routePoints([p0, a, across(a), across(b), b, pn])
}

// An elbow (one path of straight segments, each horizontal or vertical on the box's own axes) with its ends moved by
// `ds` and `de`, rebuilt as an Impress standard connector keeps one: each end segment leaves its end the way it did
// (or the way `leave0`, `leaveN` give: a route built afresh when that is another), at least ESCAPE (or its own
// length) long, and the segments between keep their places where they can. A run of segments along one line is one
// segment. Undefined for a path that is not such an elbow.
function elbowRoute(coords: Float64Array, ds: Point, de: Point, leave0: Way | undefined, leaveN: Way | undefined): Spot[] | undefined {
	const read: Spot[] = []

	for (let k = 0; k + 1 < coords.length; k += 2) read.push({ x: coords[k] ?? 0, y: coords[k + 1] ?? 0 })

	const points = simplified(read)
	const n = points.length - 1

	if (n < 1) return undefined

	// Each segment's axis: horizontal (its points share y) or vertical (they share x).
	const horizontal: boolean[] = []

	for (let k = 0; k < n; k++) {
		const a = points[k] as Spot
		const b = points[k + 1] as Spot

		if (near(a.y, b.y)) horizontal.push(true)
		else if (near(a.x, b.x)) horizontal.push(false)
		else return undefined
	}

	const first = points[0] as Spot
	const last = points[n] as Spot
	const p0 = { x: first.x + ds.x, y: first.y + ds.y }
	const pn = { x: last.x + de.x, y: last.y + de.y }
	const h0 = horizontal[0] === true
	const hn = horizontal[n - 1] === true
	const second = points[1] as Spot
	const penultimate = points[n - 1] as Spot
	// How far each end segment runs from its end along its axis (signed: the way it leaves).
	const length0 = h0 ? second.x - first.x : second.y - first.y
	const lengthN = hn ? penultimate.x - last.x : penultimate.y - last.y
	const way0: Way = { horizontal: h0, sign: Math.sign(length0) }
	const wayN: Way = { horizontal: hn, sign: Math.sign(lengthN) }
	const same = (a: Way, b: Way | undefined): boolean => b === undefined || (a.horizontal === b.horizontal && a.sign === b.sign)

	if (!same(way0, leave0) || !same(wayN, leaveN)) return freshElbow(p0, leave0 ?? way0, pn, leaveN ?? wayN)

	// One straight segment: kept while its ends stay on one line, else a step halfway.
	if (n === 1) return (h0 ? near(p0.y, pn.y) : near(p0.x, pn.x)) ? [p0, pn] : freshElbow(p0, way0, pn, wayN)

	// Segment k's channel: the coordinate its points share (y of a horizontal one, x of a vertical one).
	const channels = points.slice(0, n).map((point, k) => (horizontal[k] === true ? point.y : point.x))
	// Where each end segment must reach at least, on its own axis.
	const reach0 = (h0 ? p0.x : p0.y) + way0.sign * Math.min(Math.abs(length0), ESCAPE)
	const reachN = (hn ? pn.x : pn.y) + wayN.sign * Math.min(Math.abs(lengthN), ESCAPE)
	// An end segment's stub: the point it reaches at its least.
	const stub0 = h0 ? { x: reach0, y: p0.y } : { x: p0.x, y: reach0 }
	const stubN = hn ? { x: reachN, y: pn.y } : { x: pn.x, y: reachN }

	channels[0] = h0 ? p0.y : p0.x
	channels[n - 1] = hn ? pn.y : pn.x

	if (n === 2) {
		// One bend: where the two end segments meet, unless that turns either back into its end; then a bend past each
		// stub.
		if (way0.sign * (channels[1] as number) < way0.sign * reach0 || wayN.sign * (channels[0] as number) < wayN.sign * reachN)
			return routePoints([p0, stub0, h0 ? { x: stub0.x, y: stubN.y } : { x: stubN.x, y: stub0.y }, stubN, pn])
	} else if (n === 3) {
		// The middle segment, across both end segments: past both stubs when they leave the same way, between them
		// when they face each other and have room, else a step halfway between the ends past each stub.
		const middle = channels[1] as number
		const s = way0.sign

		if (way0.sign === wayN.sign) channels[1] = s > 0 ? Math.max(middle, reach0, reachN) : Math.min(middle, reach0, reachN)
		else if (s * reach0 <= s * reachN)
			channels[1] = s > 0 ? Math.min(Math.max(middle, reach0), reachN) : Math.max(Math.min(middle, reach0), reachN)
		else {
			const step = h0 ? (p0.y + pn.y) / 2 : (p0.x + pn.x) / 2

			return routePoints(
				h0
					? [p0, stub0, { x: stub0.x, y: step }, { x: stubN.x, y: step }, stubN, pn]
					: [p0, stub0, { x: step, y: stub0.y }, { x: step, y: stubN.y }, stubN, pn]
			)
		}
	} else {
		// The segments after the first and before the last move out to the stubs when the ends came too close.
		if (way0.sign * (channels[1] as number) < way0.sign * reach0) channels[1] = reach0
		if (wayN.sign * (channels[n - 2] as number) < wayN.sign * reachN) channels[n - 2] = reachN
	}

	const out: Spot[] = [p0]

	// Each bend where its two segments' channels cross.
	for (let k = 1; k < n; k++) {
		const before = channels[k - 1] as number
		const after = channels[k] as number

		out.push(horizontal[k - 1] === true ? { x: after, y: before } : { x: before, y: after })
	}

	out.push(pn)

	return routePoints(out)
}

// `cornered`: the route's ends are its box's corners (a route that is no elbow is then stretched: undefined).
function draggedRoute(
	geometry: Geometry & { readonly kind: "custom" },
	xfrm: Xfrm,
	ends: Ends,
	start: Point,
	end: Point,
	leaving: Leaving,
	cornered: boolean
): { readonly xfrm: Xfrm; readonly geometry?: Geometry } | undefined {
	const paths = geometry.paths
	const first = paths[0]
	const last = paths.at(-1)

	if (first === undefined || last === undefined || paths.some(path => pathEndpoints(path) === undefined)) return undefined

	const angle = radians(xfrm.rot)
	const ds = turned({ x: start.x - ends.start.x, y: start.y - ends.start.y }, -angle)
	const de = turned({ x: end.x - ends.end.x, y: end.y - ends.end.y }, -angle)
	const leave0 = wayOf(leaving.start === undefined ? undefined : turned(leaving.start, -angle))
	const leaveN = wayOf(leaving.end === undefined ? undefined : turned(leaving.end, -angle))

	// Both ends moved alike: the connector moves whole.
	if (samePoint(ds, de))
		return { xfrm: { ...xfrm, x: Math.round(xfrm.x + start.x - ends.start.x), y: Math.round(xfrm.y + start.y - ends.start.y) } }

	// Every path's points on the box's own axes (slide EMU turned back), so an elbow's segments are horizontal or vertical.
	let points = paths.map(path => {
		const out = new Float64Array(path.coords.length)
		const kx = path.w > 0 ? xfrm.cx / path.w : 1
		const ky = path.h > 0 ? xfrm.cy / path.h : 1

		for (let k = 0; k + 1 < path.coords.length; k += 2) {
			const point = turned(sitePoint(xfrm, (path.coords[k] ?? 0) * kx, (path.coords[k + 1] ?? 0) * ky), -angle)

			out[k] = point.x
			out[k + 1] = point.y
		}

		return out
	})
	let commands = paths.map(path => path.commands)
	const elbow =
		paths.length === 1 && first.commands.every((command, index) => (index === 0 ? command === PATH_MOVE : command === PATH_LINE))
			? elbowRoute(points[0] as Float64Array, ds, de, leave0, leaveN)
			: undefined

	if (elbow !== undefined) {
		const coords = new Float64Array(elbow.length * 2)
		const lines = new Uint8Array(elbow.length).fill(PATH_LINE)

		lines[0] = PATH_MOVE
		elbow.forEach((point, index) => {
			coords[index * 2] = point.x
			coords[index * 2 + 1] = point.y
		})
		points = [coords]
		commands = [lines]
	} else {
		if (cornered) return undefined
		if (!movedSegments(points, last.commands, first, last, ds, de)) return undefined
	}

	let left = Number.POSITIVE_INFINITY
	let top = Number.POSITIVE_INFINITY
	let right = Number.NEGATIVE_INFINITY
	let bottom = Number.NEGATIVE_INFINITY

	for (const coords of points)
		for (let k = 0; k + 1 < coords.length; k += 2) {
			left = Math.min(left, coords[k] ?? 0)
			right = Math.max(right, coords[k] ?? 0)
			top = Math.min(top, coords[k + 1] ?? 0)
			bottom = Math.max(bottom, coords[k + 1] ?? 0)
		}

	if (!Number.isFinite(left) || !Number.isFinite(top)) return undefined

	const cx = Math.round(right - left)
	const cy = Math.round(bottom - top)
	const centre = turned({ x: left + (right - left) / 2, y: top + (bottom - top) / 2 }, angle)
	const routed = points.map((coords, index) => {
		for (let k = 0; k + 1 < coords.length; k += 2) {
			coords[k] = Math.round((coords[k] ?? 0) - left)
			coords[k + 1] = Math.round((coords[k + 1] ?? 0) - top)
		}

		return { ...(paths[index] as CustomPath), w: cx, h: cy, commands: commands[index] as Uint8Array, coords }
	})

	return {
		xfrm: { ...xfrm, x: Math.round(centre.x - cx / 2), y: Math.round(centre.y - cy / 2), cx, cy, flipH: false, flipV: false },
		geometry: { ...geometry, paths: routed }
	}
}

// A route that is no elbow (curves, several paths, slanted segments) with its ends moved by `ds` and `de` in place
// (`points`: each path's points on the box's own axes): each end dragged with the segment it starts or ends, a
// horizontal or vertical segment's far point moved across it so it stays so, a curve's control point moved with its
// end. False when the last path has no end point.
function movedSegments(
	points: readonly Float64Array[],
	lastCommands: Uint8Array,
	first: CustomPath,
	last: CustomPath,
	ds: Point,
	de: Point
): boolean {
	const head = points[0] as Float64Array
	const tail = points.at(-1) as Float64Array
	// The coordinate index of each command's end point in the last path (-1 for a close).
	const stops: number[] = []
	let at = 0

	for (const command of lastCommands) {
		const size = command === PATH_CUBIC ? 6 : command === PATH_QUAD ? 4 : command === PATH_CLOSE ? 0 : 2

		stops.push(size === 0 ? -1 : at + size - 2)
		at += size
	}

	const endAt = stops.at(-1) ?? -1

	if (endAt < 0) return false

	const moves: { readonly coords: Float64Array; readonly k: number; readonly dx: number; readonly dy: number }[] = []
	const move = (coords: Float64Array, k: number, dx: number, dy: number): void => {
		// A point both ends move along the same axis moves once.
		if (!moves.some(each => each.coords === coords && each.k === k && (each.dx === 0) === (dx === 0) && (each.dy === 0) === (dy === 0)))
			moves.push({ coords, k, dx, dy })
	}
	const axisMove = (coords: Float64Array, k: number, fromX: number, fromY: number, d: Point): void => {
		const x = coords[k] ?? 0
		const y = coords[k + 1] ?? 0

		if (Math.abs(x - fromX) <= SAME_POINT) move(coords, k, d.x, 0)
		else if (Math.abs(y - fromY) <= SAME_POINT) move(coords, k, 0, d.y)
	}
	const second = first.commands[1]

	// The start's segment: a line's far end along it, a curve's first control point with it.
	if (second === PATH_LINE && !(first === last && first.commands.length === 2)) axisMove(head, 2, head[0] ?? 0, head[1] ?? 0, ds)
	else if (second === PATH_CUBIC || second === PATH_QUAD) move(head, 2, ds.x, ds.y)

	// The end's segment, alike.
	const final = lastCommands.at(-1)
	const before = stops.at(-2) ?? -1

	if (final === PATH_LINE && before >= 0 && !(first === last && before === 0))
		axisMove(tail, before, tail[endAt] ?? 0, tail[endAt + 1] ?? 0, de)
	else if (final === PATH_CUBIC || final === PATH_QUAD) move(tail, endAt - 2, de.x, de.y)

	moves.push({ coords: head, k: 0, dx: ds.x, dy: ds.y }, { coords: tail, k: endAt, dx: de.x, dy: de.y })

	for (const { coords, k, dx, dy } of moves) {
		coords[k] = (coords[k] ?? 0) + dx
		coords[k + 1] = (coords[k + 1] ?? 0) + dy
	}

	return true
}

// The glue points ODF gives every shape (draw:start-glue-point and draw:end-glue-point 0 to 3, as LibreOffice numbers
// them): the middles of its top, right, bottom and left sides, as fractions of its box before its turn and flips.
const ODF_GLUE_POINTS: readonly (readonly [number, number])[] = [
	[0.5, 0],
	[1, 0.5],
	[0.5, 1],
	[0, 0.5]
]

// Where ODF glue point `index` of a box shows on the slide; undefined for one past the four every shape has.
export function odfGluePoint(box: Xfrm, index: number): Point | undefined {
	const at = ODF_GLUE_POINTS[index]

	return at === undefined ? undefined : sitePoint(box, at[0] * box.cx, at[1] * box.cy)
}

// The ODF glue point (0 to 3) at a point of a w × h box's own space (x, y from its top-left before its flips and
// turn); undefined for a point at none of them.
export function odfGlueAt(w: number, h: number, x: number, y: number): number | undefined {
	const slack = Math.max(SAME_POINT, Math.max(Math.abs(w), Math.abs(h)) * 1e-3)
	const index = ODF_GLUE_POINTS.findIndex(([fx, fy]) => Math.abs(fx * w - x) <= slack && Math.abs(fy * h - y) <= slack)

	return index < 0 ? undefined : index
}

// The connection sites of a shape for a w × h box (x y pairs in its own space, a:cxnLst order): a preset's, any other
// outline a rectangle's (the middles of its top, left, bottom and right sides).
function shapeSites(shape: ShapeNode, w: number, h: number): Float64Array {
	const geometry = shape.props?.geometry
	const preset = geometry === undefined ? "rect" : geometry.kind === "preset" ? geometry.preset : undefined
	const program = preset === undefined || geometry === undefined || geometry.guides.length === 0 ? undefined : presetProgram(preset)
	const adjust =
		program === undefined || geometry === undefined
			? undefined
			: formulaAdjust(new Map(geometry.guides.map(guide => [guide.name, guide.formula])), program)

	return (preset === undefined ? undefined : presetSites(preset, w, h, adjust)) ?? presetSites("rect", w, h) ?? new Float64Array(0)
}

// Where connection site `idx` of a shape (its box `box` on the slide) shows; undefined for an index past its sites.
export function siteAt(shape: ShapeNode, box: Xfrm, idx: number): Point | undefined {
	const sites = shapeSites(shape, box.cx, box.cy)
	const x = sites[idx * 2]
	const y = sites[idx * 2 + 1]

	return x === undefined || y === undefined ? undefined : sitePoint(box, x, y)
}

// The connection site of a shape (its box `box` on the slide) nearest a slide point (shapeSites).
export function nearestSite(shape: ShapeNode, box: Xfrm, point: Point): number {
	const sites = shapeSites(shape, box.cx, box.cy)
	const local = boxPoint(box, point)
	let best = 0
	let distance = Number.POSITIVE_INFINITY

	for (let k = 0; k + 1 < sites.length; k += 2) {
		const d = Math.hypot((sites[k] ?? 0) - local.x, (sites[k + 1] ?? 0) - local.y)

		if (d < distance) {
			best = k / 2
			distance = d
		}
	}

	return best
}
