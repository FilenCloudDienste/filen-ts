import { EMU_PER_PX } from "../../../core/drawingml/reader"
import { DRAWING_HANDLES, HANDLE_PLACES } from "../../../core/docx/objects/hits"
import {
	canMove,
	canResize,
	canTurn,
	constrainMove,
	dragTurn,
	duplicateOp,
	glueOp,
	lineEndXfrm,
	lineEnds,
	movedXfrm,
	resizedXfrm,
	scaledXfrm,
	snappedEnd,
	turnedXfrm,
	xfrmsOp,
	type DrawingHandle,
	type LineEnd,
	type PlacedShape
} from "../../../core/presentation/edit/commands/shape"
import { croppedFrame, pictureFrameOp } from "../../../core/presentation/edit/commands/picture"
import { adjustHandles, adjustOp, adjustedGeometry } from "../../../core/presentation/edit/commands/adjust"
import type { DeckOp } from "../../../core/presentation/edit/ops"
import type { SlideRender } from "../../../core/presentation/output"
import type { ConnectionEnd, EdgeFractions, PresetGeometry, SlideGuide, SlideRef, Xfrm } from "../../../core/presentation/model"
import { boxPoint as ownPoint, draggedEnd, routeEnds, sitePoint } from "../../../core/presentation/connectors"
import { SnapTargets, type Guide, type SnapGrid, type Spacing } from "./guides"
import { boundsOf, clickTarget, unionBounds, unturned, type Bounds, type ClickTarget } from "./selection"

// One pointer drag on the selection, headless: moving it (copying it with Ctrl), resizing it by a handle of one of
// its shapes (the rest follow by the same proportions), turning it by that shape's rotate handle, dragging one end of
// a line, or reshaping one shape by an adjust handle of its preset outline. The
// file's own locks hold: a shape locked against moving, resizing or turning shows no handle for it and keeps its box
// while the rest of the selection changes, and a locked aspect keeps the proportions (Shift frees them, as in
// PowerPoint). move() gives the boxes to show (the
// page previews them as CSS transforms of the painted layers, so nothing is laid out until the drop) and the
// guides; end() the one op the drag ends with. Slide EMU throughout; screen px only in the grab distances.

export { DRAWING_HANDLES, type DrawingHandle }

// How far from a handle's centre a press still takes it (screen px), and how far above the top edge the rotate
// handle sits.
export const HANDLE_GRAB_PX = 8
export const ROTATE_OFFSET_PX = 24
// More selected shapes than this show their frames only (no handles): a marquee over a busy slide stays cheap.
export const HANDLES_LIMIT = 64
// A press must move this far (screen px) before it becomes a move or a marquee.
export const DRAG_START_PX = 3

export interface Point {
	readonly x: number
	readonly y: number
}

export type HandleHit =
	| { readonly kind: "resize"; readonly id: number; readonly handle: DrawingHandle }
	| { readonly kind: "rotate"; readonly id: number }
	| { readonly kind: "end"; readonly id: number; readonly end: LineEnd }
	// A picture's crop handle (its box's handles while it crops).
	| { readonly kind: "crop"; readonly id: number; readonly handle: DrawingHandle }
	// An adjust handle of a preset outline: its index in the preset's a:ahLst.
	| { readonly kind: "adjust"; readonly id: number; readonly index: number }

// A point of the box given as fractions of its width and height (from its top-left as it shows unturned), turned
// with it about its centre. EMU.
export function boxPoint(xfrm: Xfrm, fx: number, fy: number, outY = 0): Point {
	const angle = (xfrm.rot / 60000 / 180) * Math.PI
	const cos = Math.cos(angle)
	const sin = Math.sin(angle)
	const lx = (fx - 0.5) * xfrm.cx
	const ly = (fy - 0.5) * xfrm.cy - outY

	return { x: xfrm.x + xfrm.cx / 2 + lx * cos - ly * sin, y: xfrm.y + xfrm.cy / 2 + lx * sin + ly * cos }
}

export function handlePoint(xfrm: Xfrm, handle: DrawingHandle): Point {
	const [fx, fy] = HANDLE_PLACES[handle]

	return boxPoint(xfrm, fx, fy)
}

// `offset`: ROTATE_OFFSET_PX in EMU at the current zoom.
export function rotatePoint(xfrm: Xfrm, offset: number): Point {
	return boxPoint(xfrm, 0.5, 0, offset)
}

// The handles a box shows: none on a box too small to hold them apart (only its corners then), the side handles
// only where the side is long enough.
export function shownHandles(xfrm: Xfrm, emuPerScreenPx: number): readonly DrawingHandle[] {
	const minimum = HANDLE_GRAB_PX * 2 * emuPerScreenPx

	if (xfrm.cx < minimum && xfrm.cy < minimum) return ["nw", "ne", "se", "sw"]

	return DRAWING_HANDLES.filter(handle => {
		const [fx, fy] = HANDLE_PLACES[handle]

		if (fx === 0.5) return xfrm.cx >= minimum
		if (fy === 0.5) return xfrm.cy >= minimum

		return true
	})
}

// The box handles a selected shape offers: none on a line (its ends instead) or a shape the file locks against
// resizing.
export function boxHandles(shape: PlacedShape, emuPerScreenPx: number): readonly DrawingHandle[] {
	return shape.line === true || !canResize(shape) ? [] : shownHandles(shape.xfrm, emuPerScreenPx)
}

// Whether a selected shape shows its rotate handle (not a line, not locked against turning).
export function hasRotateHandle(shape: PlacedShape): boolean {
	return canTurn(shape)
}

// Whether a selected shape shows its two end handles (a line the file lets resize).
export function hasEndHandles(shape: PlacedShape): boolean {
	return shape.line === true && canResize(shape)
}

// A selected line's two ends as they show: a route's own first and last points, else its box's corners.
export function endsOf(shape: PlacedShape): { readonly start: Point; readonly end: Point } {
	return shape.route === undefined ? lineEnds(shape.xfrm) : routeEnds(shape.route, shape.xfrm)
}

// Whether a selected shape shows the adjust handles of its outline (not where the file locks them, ECMA-376 Part 1
// §20.1.2.2 noAdjustHandles).
export function hasAdjustHandles(shape: PlacedShape): shape is PlacedShape & { readonly adjust: PresetGeometry } {
	return shape.adjust !== undefined && shape.locks?.noAdjustHandles !== true
}

// A selected shape's adjust handles where they show on the slide (EMU), in a:ahLst order; none on a box with no area.
export function adjustPoints(shape: PlacedShape): Point[] {
	const xfrm = shape.xfrm

	if (!hasAdjustHandles(shape) || !(xfrm.cx > 0 || xfrm.cy > 0)) return []

	return adjustHandles(shape.adjust, xfrm.cx, xfrm.cy).map(point => sitePoint(xfrm, point.x, point.y))
}

// The crop handles of a picture that crops: its box's handles (a box too small for them its corners only), none
// where the file locks it against resizing.
export function cropHandles(shape: PlacedShape, emuPerScreenPx: number): readonly DrawingHandle[] {
	return canResize(shape) ? shownHandles(shape.xfrm, emuPerScreenPx) : []
}

// The nearest of `points` within `grab` of a slide point, the last one first; its index.
function nearestPoint(points: readonly Point[], point: Point, grab: number): number | undefined {
	let best: number | undefined
	let nearest = grab

	for (let index = points.length - 1; index >= 0; index--) {
		const target = points[index] as Point
		const distance = Math.hypot(target.x - point.x, target.y - point.y)

		if (distance < nearest || (best === undefined && distance === nearest)) {
			nearest = distance
			best = index
		}
	}

	return best
}

// The nearest of a box's handles within `grab` of a slide point. A press inside the box reaches a handle over a quarter
// of the side at most: the middle half of a short side is the box's own. A side too short for handles in its middle
// leaves its whole length to the corners at the ends of the longer one.
function nearestHandle(
	xfrm: Xfrm,
	handles: readonly DrawingHandle[],
	point: Point,
	grab: number
): { readonly handle: DrawingHandle; readonly distance: number } | undefined {
	const at = unturned(xfrm, point.x, point.y)
	const inside = Math.abs(at.dx) <= xfrm.cx / 2 && Math.abs(at.dy) <= xfrm.cy / 2
	const reachX = inside ? Math.min(grab, xfrm.cx / 4) : grab
	const reachY = inside ? Math.min(grab, xfrm.cy / 4) : grab
	const cornerReachX = xfrm.cy > xfrm.cx && !handles.includes("n") ? grab : reachX
	const cornerReachY = xfrm.cx > xfrm.cy && !handles.includes("e") ? grab : reachY
	let best: DrawingHandle | undefined
	let nearest = grab

	for (const handle of handles) {
		const [fx, fy] = HANDLE_PLACES[handle]
		const dx = Math.abs(at.dx - (fx - 0.5) * xfrm.cx)
		const dy = Math.abs(at.dy - (fy - 0.5) * xfrm.cy)

		if (fx !== 0.5 && dx > (fy === 0.5 ? reachX : cornerReachX)) continue
		if (fy !== 0.5 && dy > (fx === 0.5 ? reachY : cornerReachY)) continue

		const distance = Math.hypot(dx, dy)

		if (distance < nearest || (best === undefined && distance === nearest)) {
			nearest = distance
			best = handle
		}
	}

	return best === undefined ? undefined : { handle: best, distance: nearest }
}

// The handle of a selected shape under a slide point: front shapes first, then the shape's adjust handles, its line
// ends, its rotate and box handles, the nearest of each. `grab` and `offset` in EMU. `cropping`:
// the picture whose crop handles show in place of its others.
export function handleAt(
	shapes: readonly PlacedShape[],
	point: Point,
	grab: number,
	offset: number,
	emuPerScreenPx: number,
	cropping?: number
): HandleHit | undefined {
	for (let k = shapes.length - 1; k >= 0; k--) {
		const shape = shapes[k] as PlacedShape

		if (shape.id === cropping) {
			const crop = nearestHandle(shape.xfrm, cropHandles(shape, emuPerScreenPx), point, grab)

			if (crop !== undefined) return { kind: "crop", id: shape.id, handle: crop.handle }

			continue
		}

		// Adjust handles over the box's (PowerPoint draws them on top), the last one first.
		const adjust = nearestPoint(adjustPoints(shape), point, grab)

		if (adjust !== undefined) return { kind: "adjust", id: shape.id, index: adjust }

		if (hasEndHandles(shape)) {
			const ends = endsOf(shape)
			const end = nearestPoint([ends.start, ends.end], point, grab)

			if (end !== undefined) return { kind: "end", id: shape.id, end: end === 0 ? "start" : "end" }
		}

		const resize = nearestHandle(shape.xfrm, boxHandles(shape, emuPerScreenPx), point, grab)

		if (hasRotateHandle(shape)) {
			const knob = rotatePoint(shape.xfrm, offset)

			if (Math.hypot(knob.x - point.x, knob.y - point.y) <= (resize?.distance ?? grab)) return { kind: "rotate", id: shape.id }
		}

		if (resize !== undefined) return { kind: "resize", id: shape.id, handle: resize.handle }
	}

	return undefined
}

// The selected shapes as the pointer meets them. `scale`: screen px per slide px; `touch`: a finger, which covers more
// than a pointer, so handles grab from twice as far.
export interface HandleSpace {
	readonly placed: readonly PlacedShape[]
	readonly scale: number
	readonly editable: boolean
	readonly touch?: boolean
	readonly cropping?: number | undefined
}

// Screen px as slide EMU.
function screenEmu(px: number, scale: number): number {
	return (px * EMU_PER_PX) / (scale > 0 ? scale : 1)
}

function grabOf(space: HandleSpace): number {
	return screenEmu((space.touch === true ? 2 : 1) * HANDLE_GRAB_PX, space.scale)
}

// The handle shown under a slide point (EMU).
export function shownHandleAt(space: HandleSpace, point: Point): HandleHit | undefined {
	const { placed, scale, editable, cropping } = space

	if (!editable || placed.length > HANDLES_LIMIT) return undefined

	return handleAt(placed, point, grabOf(space), screenEmu(ROTATE_OFFSET_PX, scale), screenEmu(1, scale), cropping)
}

// What a press at a slide point (EMU) takes: a handle of the selected shapes first, whatever the modifiers (Shift on a
// corner keeps the proportions, Ctrl resizes from the centre), else the shape a click there selects.
export type PressTarget = { readonly kind: "handle"; readonly hit: HandleHit } | { readonly kind: "shape"; readonly target: ClickTarget }

export function pressTarget(
	render: SlideRender | undefined,
	ids: readonly number[],
	space: HandleSpace,
	point: Point
): PressTarget | undefined {
	const hit = shownHandleAt(space, point)

	if (hit !== undefined) return { kind: "handle", hit }

	const target = clickTarget(render, ids, point, grabOf(space) * 0.5)

	return target === undefined ? undefined : { kind: "shape", target }
}

const CURSORS = ["ew-resize", "nwse-resize", "ns-resize", "nesw-resize"] as const
const HANDLE_ANGLE: Readonly<Record<DrawingHandle, number>> = { e: 0, se: 45, s: 90, sw: 135, w: 180, nw: 225, n: 270, ne: 315 }

// The resize cursor a handle shows on a turned box: the nearest of the four.
export function handleCursor(xfrm: Xfrm, handle: DrawingHandle): string {
	const angle = HANDLE_ANGLE[handle] + xfrm.rot / 60000
	const step = Math.round((((angle % 180) + 180) % 180) / 45) % 4

	return CURSORS[step] as string
}

// The CSS matrix (slide px) that shows what was painted in box `from` in box `to`: the unturned unit box of
// `from` mapped back, then onto `to`. Applied before a layer's own matrix.
export function previewMatrix(from: Xfrm, to: Xfrm): number[] {
	const unit = (xfrm: Xfrm): number[] => {
		const angle = (xfrm.rot / 60000 / 180) * Math.PI
		const cos = Math.cos(angle)
		const sin = Math.sin(angle)
		const w = Math.max(1, xfrm.cx) / EMU_PER_PX
		const h = Math.max(1, xfrm.cy) / EMU_PER_PX
		const cx = (xfrm.x + xfrm.cx / 2) / EMU_PER_PX
		const cy = (xfrm.y + xfrm.cy / 2) / EMU_PER_PX

		// translate(centre) · rotate · scale(w, h) · translate(-0.5, -0.5)
		return [cos * w, sin * w, -sin * h, cos * h, cx - 0.5 * (cos * w - sin * h), cy - 0.5 * (sin * w + cos * h)]
	}
	const a = unit(to)
	const b = unit(from)
	// b⁻¹
	const det = (b[0] as number) * (b[3] as number) - (b[1] as number) * (b[2] as number)
	const [b0, b1, b2, b3, b4, b5] = b as [number, number, number, number, number, number]
	const inverse = [b3 / det, -b1 / det, -b2 / det, b0 / det, (b2 * b5 - b3 * b4) / det, (b1 * b4 - b0 * b5) / det]

	return multiply(a, inverse)
}

export function multiply(m: readonly number[], n: readonly number[]): number[] {
	const [a = 1, b = 0, c = 0, d = 1, e = 0, f = 0] = m
	const [p = 1, q = 0, r = 0, s = 1, t = 0, u = 0] = n

	return [a * p + c * q, b * p + d * q, a * r + c * s, b * r + d * s, a * t + c * u + e, b * t + d * u + f]
}

export type DragKind = "move" | "resize" | "rotate" | "end" | "crop" | "adjust"

export interface DragModifiers {
	// Shift: along one axis (move), proportions kept (corner resize), 15° steps (rotate).
	readonly shift: boolean
	// Ctrl: resize from the centre; a move drag copies (Ctrl+drag), read again on every frame so a press or release
	// during the drag decides at the drop.
	readonly ctrl: boolean
	// Alt: no snapping.
	readonly alt: boolean
}

export interface DragFrame {
	// A move drag's copies: `shapes` are the boxes the copies land in (the movable shapes only), the originals stay.
	readonly copy?: true
	readonly shapes: readonly PlacedShape[]
	readonly guides: readonly Guide[]
	readonly spacing: readonly Spacing[]
	// A connector's end dragged over a shape: that shape's connection sites, and the one the end glues to.
	readonly sites?: readonly Point[]
	readonly glued?: Point
}

// A shape a connector's end can glue to: its box as it shows and its connection sites (x y pairs in EMU of the box
// before its turn and flips, a:cxnLst order).
export interface GlueTarget {
	readonly id: number
	readonly xfrm: Xfrm
	readonly sites: readonly number[]
}

interface PlacedSites {
	readonly id: number
	readonly bounds: Bounds
	readonly points: readonly Point[]
	// The centre of its box (EMU): a site leaves the shape out from it.
	readonly centre: Point
}

export interface ShapeDragOptions {
	readonly kind: DragKind
	readonly slide: SlideRef
	// The selected shapes, as they are now.
	readonly shapes: readonly PlacedShape[]
	// The shape whose handle was pressed (resize, rotate).
	readonly id?: number
	readonly handle?: DrawingHandle
	// The end of the line pressed (kind "end").
	readonly end?: LineEnd
	// The picture's crop as the drag starts (kind "crop").
	readonly crop?: EdgeFractions
	// The adjust handle pressed (kind "adjust"): its index in the outline's a:ahLst.
	readonly adjust?: number
	readonly start: Point
	// The other shapes' bounds, the slide's size, the grid objects snap to and the drawing guides shown (absent: none),
	// for snapping (absent: no snapping).
	readonly snap?: {
		readonly others: readonly Bounds[]
		readonly slide: { readonly cx: number; readonly cy: number }
		readonly grid?: SnapGrid
		readonly guides?: readonly SlideGuide[]
	}
	// The snap distance in EMU at the current zoom.
	readonly threshold: number
	// What a connector's end (kind "end") glues to: the other shapes with connection sites.
	readonly glue?: readonly GlueTarget[]
}

export class ShapeDrag {
	readonly kind: DragKind
	private readonly options: ShapeDragOptions
	private readonly targets: SnapTargets | undefined
	private readonly primary: PlacedShape | undefined
	private frame: DragFrame
	// A move drag's offset at its last frame (EMU).
	private offset = { dx: 0, dy: 0 }
	// A connector end drag: the sites on the slide (placed on the first frame) and the one the end glues to now.
	private sites: readonly PlacedSites[] | undefined
	private glued: ConnectionEnd | undefined
	// Whether the end left the point it was pressed at: a click on its handle keeps the glue it has.
	private endMoved = false
	// A crop drag's crop at its last frame.
	private cropped: EdgeFractions | undefined
	// An adjust drag's outline at its last frame (undefined: as it was).
	private adjusted: PresetGeometry | undefined

	constructor(options: ShapeDragOptions) {
		this.kind = options.kind
		this.options = options
		this.targets =
			options.snap === undefined
				? undefined
				: new SnapTargets(options.snap.others, options.snap.slide, options.snap.grid, options.snap.guides)
		this.primary = options.shapes.find(shape => shape.id === options.id) ?? options.shapes[options.shapes.length - 1]
		this.frame = { shapes: options.shapes, guides: [], spacing: [] }
		this.cropped = options.crop
	}

	get current(): DragFrame {
		return this.frame
	}

	// A crop drag's crop at its last frame.
	get crop(): EdgeFractions | undefined {
		return this.cropped
	}

	// The shape an adjust drag reshapes.
	get adjusting(): number | undefined {
		return this.kind === "adjust" ? this.primary?.id : undefined
	}

	move(point: Point, modifiers: DragModifiers): DragFrame {
		const { start, shapes } = this.options
		let dx = point.x - start.x
		let dy = point.y - start.y

		switch (this.kind) {
			case "move": {
				const constrained = modifiers.shift ? constrainMove(dx, dy) : { dx, dy }
				const moving = shapes.filter(canMove)
				const bounds = unionBounds(moving.map(shape => boundsOf(movedXfrm(shape.xfrm, constrained.dx, constrained.dy))))
				let guides: readonly Guide[] = []
				let spacing: readonly Spacing[] = []

				dx = constrained.dx
				dy = constrained.dy

				if (this.targets !== undefined && bounds !== undefined && !modifiers.alt) {
					const snap = this.targets.snapMove(bounds, this.options.threshold, {
						x: !modifiers.shift || constrained.dx !== 0,
						y: !modifiers.shift || constrained.dy !== 0
					})

					dx += snap.dx
					dy += snap.dy
					guides = snap.guides
					spacing = snap.spacing
				}

				this.offset = { dx, dy }
				this.frame = modifiers.ctrl
					? { copy: true, shapes: moving.map(shape => ({ ...shape, xfrm: movedXfrm(shape.xfrm, dx, dy) })), guides, spacing }
					: {
							shapes: shapes.map(shape => (canMove(shape) ? { ...shape, xfrm: movedXfrm(shape.xfrm, dx, dy) } : shape)),
							guides,
							spacing
						}
				break
			}
			case "resize":
				this.frame = this.resize(dx, dy, modifiers)
				break
			case "crop": {
				const primary = this.primary
				const handle = this.options.handle

				if (primary === undefined || handle === undefined) break

				const next = croppedFrame(primary.xfrm, this.options.crop, handle, dx, dy)

				this.cropped = next.crop
				this.frame = {
					shapes: shapes.map(shape => (shape.id === primary.id ? { ...shape, xfrm: next.xfrm } : shape)),
					guides: [],
					spacing: []
				}
				break
			}
			case "end":
				if (dx !== 0 || dy !== 0) this.endMoved = true
				this.frame = this.lineEnd(point, modifiers)
				break
			case "adjust":
				this.frame = this.adjust(point)
				break
			case "rotate": {
				const primary = this.primary

				if (primary === undefined) break

				const turn = dragTurn(primary.xfrm, start, point)

				this.frame = {
					shapes: shapes.map(shape =>
						canTurn(shape) ? { ...shape, xfrm: turnedXfrm(shape.xfrm, turn, modifiers.shift) } : shape
					),
					guides: [],
					spacing: []
				}
				break
			}
		}

		return this.frame
	}

	private resize(dx: number, dy: number, modifiers: DragModifiers): DragFrame {
		const primary = this.primary
		const handle = this.options.handle

		if (primary === undefined || handle === undefined) return this.frame

		const [fx, fy] = HANDLE_PLACES[handle]
		const corner = fx !== 0.5 && fy !== 0.5
		// A locked aspect keeps the proportions on every handle; Shift frees it on a corner, and keeps them on one
		// otherwise.
		const locked = primary.locks?.noChangeAspect === true
		const sizing = { keepRatio: corner ? modifiers.shift !== locked : locked, fromCentre: modifiers.ctrl }
		let next = resizedXfrm(primary.xfrm, handle, dx, dy, sizing)
		let guides: Guide[] = []

		// An unturned box snaps the edges its handle moves, to a line or else the grid (not while proportions are kept:
		// both edges would pull).
		if (this.targets !== undefined && primary.xfrm.rot === 0 && !sizing.keepRatio && !modifiers.alt) {
			const threshold = this.options.threshold
			const xEdge = fx === 1 ? next.x + next.cx : fx === 0 ? next.x : undefined
			const yEdge = fy === 1 ? next.y + next.cy : fy === 0 ? next.y : undefined
			const snapX = xEdge === undefined ? undefined : this.targets.snapEdges("x", [xEdge], threshold)
			const snapY = yEdge === undefined ? undefined : this.targets.snapEdges("y", [yEdge], threshold)

			if (snapX !== undefined || snapY !== undefined) {
				next = resizedXfrm(primary.xfrm, handle, dx + (snapX?.delta ?? 0), dy + (snapY?.delta ?? 0), sizing)

				const landed = boundsOf(next)

				guides = [
					...(snapX?.line === true ? this.targets.guidesAt("x", [fx === 1 ? landed.r : landed.x], landed) : []),
					...(snapY?.line === true ? this.targets.guidesAt("y", [fy === 1 ? landed.b : landed.y], landed) : [])
				]
			}
		}

		const sx = primary.xfrm.cx > 0 ? next.cx / primary.xfrm.cx : 1
		const sy = primary.xfrm.cy > 0 ? next.cy / primary.xfrm.cy : 1

		return {
			shapes: this.options.shapes.map(shape =>
				shape.id === primary.id
					? { ...shape, xfrm: next }
					: canResize(shape) && shape.line !== true
						? { ...shape, xfrm: scaledXfrm(shape.xfrm, handle, sx, sy, sizing.fromCentre) }
						: shape
			),
			guides,
			spacing: []
		}
	}

	// The pressed adjust handle follows the pointer (by the offset it was pressed at): the outline's values it sets as
	// its preset gives them for the point, within their limits. The box stays.
	private adjust(point: Point): DragFrame {
		const primary = this.primary
		const index = this.options.adjust

		if (primary === undefined || index === undefined || !hasAdjustHandles(primary)) return this.frame

		const xfrm = primary.xfrm
		const handle = adjustHandles(primary.adjust, xfrm.cx, xfrm.cy)[index]

		if (handle === undefined) return this.frame

		const from = ownPoint(xfrm, this.options.start)
		const to = ownPoint(xfrm, point)

		this.adjusted = adjustedGeometry(primary.adjust, xfrm.cx, xfrm.cy, index, {
			x: handle.x + to.x - from.x,
			y: handle.y + to.y - from.y
		})

		const shown = this.adjusted ?? primary.adjust

		return {
			shapes: this.options.shapes.map(shape => (shape.id === primary.id ? { ...shape, adjust: shown } : shape)),
			guides: [],
			spacing: []
		}
	}

	// The connection sites a connector's end glues to, placed on the slide once per drag.
	private placedSites(): readonly PlacedSites[] {
		this.sites ??= (this.options.glue ?? []).map(target => {
			const points: Point[] = []

			for (let k = 0; k + 1 < target.sites.length; k += 2)
				points.push(sitePoint(target.xfrm, target.sites[k] as number, target.sites[k + 1] as number))

			return {
				id: target.id,
				bounds: boundsOf(target.xfrm),
				points,
				centre: { x: target.xfrm.x + target.xfrm.cx / 2, y: target.xfrm.y + target.xfrm.cy / 2 }
			}
		})

		return this.sites
	}

	// The site a connector's end at `point` glues to (the nearest within the snap distance), and the sites of the shape
	// it is over (front shapes first), shown while it is.
	private glueAt(point: Point): {
		readonly sites?: readonly Point[]
		readonly site?: Point
		readonly glued?: ConnectionEnd
		// The way the end leaves the shape at the site: out from its centre.
		readonly leave?: Point
	} {
		const reach = this.options.threshold
		let best: { site: Point; sites: readonly Point[]; glued: ConnectionEnd; distance: number; centre: Point } | undefined
		let over: readonly Point[] | undefined
		const sites = this.placedSites()

		for (let k = sites.length - 1; k >= 0; k--) {
			const target = sites[k] as PlacedSites
			const { bounds } = target

			if (point.x < bounds.x - reach || point.x > bounds.r + reach || point.y < bounds.y - reach || point.y > bounds.b + reach)
				continue

			over ??= target.points

			for (let idx = 0; idx < target.points.length; idx++) {
				const site = target.points[idx] as Point
				const distance = Math.hypot(site.x - point.x, site.y - point.y)

				if (distance <= reach && (best === undefined || distance < best.distance))
					best = { site, sites: target.points, glued: { id: target.id, idx }, distance, centre: target.centre }
			}
		}

		if (best !== undefined)
			return {
				sites: best.sites,
				site: best.site,
				glued: best.glued,
				leave: { x: best.site.x - best.centre.x, y: best.site.y - best.centre.y }
			}

		return over === undefined ? {} : { sites: over }
	}

	// The line pressed with its end `end` at `to`: a route re-routed between its ends (draggedEnd; the end leaving `to`
	// the way `leave` gives, glued to a shape's side), any other line's box spanning them (lineEndXfrm).
	private withEnd(primary: PlacedShape, end: LineEnd, to: Point, snap: boolean, leave?: Point): PlacedShape {
		if (primary.route === undefined) return { ...primary, xfrm: lineEndXfrm(primary.xfrm, end, to, snap) }

		const ends = routeEnds(primary.route, primary.xfrm)
		const at = snap ? snappedEnd(end === "start" ? ends.end : ends.start, to) : to
		const next = draggedEnd(primary.route, primary.xfrm, end, at, leave)

		return { ...primary, xfrm: next.xfrm, ...(next.geometry === undefined ? {} : { route: next.geometry }) }
	}

	// One end of the line pressed follows the pointer (gluing a connector's end to a connection site under it, else
	// snapping to the other shapes' edges and centres, or with Shift to 15° steps from the other end); the rest of the
	// selection stays. Alt does neither.
	private lineEnd(point: Point, modifiers: DragModifiers): DragFrame {
		const primary = this.primary
		const end = this.options.end

		if (primary === undefined || end === undefined) return this.frame

		const glue = primary.connection !== undefined && !modifiers.alt ? this.glueAt(point) : {}

		this.glued = glue.glued

		if (glue.site !== undefined) {
			const next = this.withEnd(primary, end, glue.site, false, glue.leave)

			return {
				shapes: this.options.shapes.map(shape => (shape.id === primary.id ? next : shape)),
				guides: [],
				spacing: [],
				...(glue.sites === undefined ? {} : { sites: glue.sites }),
				glued: glue.site
			}
		}

		let to = point
		let guides: Guide[] = []

		if (this.targets !== undefined && !modifiers.shift && !modifiers.alt) {
			const threshold = this.options.threshold
			const snapX = this.targets.snapEdges("x", [point.x], threshold)
			const snapY = this.targets.snapEdges("y", [point.y], threshold)

			to = { x: point.x + (snapX?.delta ?? 0), y: point.y + (snapY?.delta ?? 0) }

			const at = { x: to.x, y: to.y, r: to.x, b: to.y }

			guides = [
				...(snapX?.line === true ? this.targets.guidesAt("x", [to.x], at) : []),
				...(snapY?.line === true ? this.targets.guidesAt("y", [to.y], at) : [])
			]
		}

		const next = this.withEnd(primary, end, to, modifiers.shift)

		return {
			shapes: this.options.shapes.map(shape => (shape.id === primary.id ? next : shape)),
			guides,
			spacing: [],
			...(glue.sites === undefined ? {} : { sites: glue.sites })
		}
	}

	// The op the drag ends with; undefined when no box changed. A copying move ends in one duplicate (one undo step)
	// of the movable shapes, back to front as given, at the drop's offset.
	end(): DeckOp | undefined {
		if (this.frame.copy === true) {
			const { dx, dy } = this.offset

			if (dx === 0 && dy === 0) return undefined

			// A selection inside a group shares its members' space.
			return duplicateOp(
				this.options.slide,
				this.frame.shapes.map(shape => shape.id),
				dx,
				dy,
				this.options.shapes[0]?.space
			)
		}

		const primary = this.primary

		// An adjust handle's drop: the shape's outline with the values it set.
		if (this.kind === "adjust")
			return primary === undefined || this.adjusted === undefined
				? undefined
				: adjustOp(this.options.slide, primary.id, this.adjusted)

		// A crop handle's drop: the crop and the box in one step.
		if (this.kind === "crop") {
			const box = this.frame.shapes.find(shape => shape.id === primary?.id)

			return primary === undefined || box === undefined
				? undefined
				: pictureFrameOp(this.options.slide, primary, this.options.crop, { xfrm: box.xfrm, crop: this.cropped })
		}

		const move = xfrmsOp(this.options.slide, this.options.shapes, this.frame.shapes)
		const end = this.options.end

		// A connector's end glues to the site it was dropped on, or comes off the one it was on.
		if (this.kind === "end" && primary !== undefined && end !== undefined) {
			if (!this.endMoved) return undefined

			return glueOp(this.options.slide, primary, end, this.glued, move)
		}

		return move
	}
}
