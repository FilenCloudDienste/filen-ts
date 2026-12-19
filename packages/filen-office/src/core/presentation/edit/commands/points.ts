import { CURVE_STEPS } from "../../../anim/motion"
import { KIND_ORDER, type EditablePath } from "../../../anim/motionEdit"
import { DrawingList, PATH_COMMAND_COORDS, PathCommand } from "../../../drawingml/displayList"
import { PATH_FILL_NAMES } from "../../../drawingml/geometry/program"
import { EMU_PER_PX } from "../../../drawingml/reader"
import { DEFAULT_PRESENTATION_BUDGETS } from "../../budget"
import { geometryInto } from "../../geometryPaths"
import { PATH_CLOSE, PATH_CUBIC, PATH_LINE, PATH_MOVE, type CustomPath, type Geometry, type SlideRef, type Xfrm } from "../../model"
import type { DeckOp } from "../ops"
import { oneStep } from "./batch"
import { cubicExtremes } from "./insert"

// Edit Points on a shape's outline: the outline (a preset at its adjust values, or a custom one) as one editable path
// in the terms the path editor uses (slide fractions relative to an origin, the box's centre by default, as the shape
// shows: flips, then its turn), and an edited path written back as a custom outline (a:custGeom, ECMA-376 Part 1 §20.1.9.8) with its box
// fitted to the path, the turn and flips kept. Only an outline of one subpath is editable.

export interface ShapeOutline {
	readonly path: EditablePath
	readonly fill: CustomPath["fill"]
	readonly stroke: boolean
}

export interface SlideSize {
	readonly cx: number
	readonly cy: number
}

export interface SlidePoint {
	readonly x: number
	readonly y: number
}

function centre(box: Xfrm): SlidePoint {
	return { x: box.x + box.cx / 2, y: box.y + box.cy / 2 }
}

const CORNER = KIND_ORDER.indexOf("corner")
// px: a closing point this near the start is the start.
const SAME_PX = 1e-3
const scratch = new DrawingList()

function turn(box: Xfrm): { readonly cos: number; readonly sin: number } {
	const angle = (box.rot / 60000 / 180) * Math.PI

	return { cos: Math.cos(angle), sin: Math.sin(angle) }
}

// The shape's outline as one editable path; undefined for an outline of more than one subpath (or none), an unknown
// preset, an empty box, or a path past the editor's segment budget.
export function shapeOutline(
	geometry: Geometry,
	box: Xfrm,
	size: SlideSize,
	origin: SlidePoint = centre(box),
	maxSegments: number = DEFAULT_PRESENTATION_BUDGETS.timing.motionSegments
): ShapeOutline | undefined {
	if (!(box.cx > 0) || !(box.cy > 0) || !(size.cx > 0) || !(size.cy > 0)) return undefined

	const list = scratch

	list.rewindPath(0, 0)

	const drawn = geometryInto(list, geometry, box.cx, box.cy)
	const only = drawn?.length === 1 ? drawn[0] : undefined

	if (only === undefined) return undefined

	const xs: number[] = []
	const ys: number[] = []
	const curves: number[] = []
	const controls: number[] = []
	const coords = list.coords
	let closed = false
	let at = 0
	let flattened = 0

	for (let k = 0; k < list.commandCount; k++) {
		const command = list.commands[k]
		const count = PATH_COMMAND_COORDS[command ?? PathCommand.CLOSE] ?? 0
		const c = (offset: number): number => coords[at + offset] ?? 0

		// A second subpath, or anything after the close.
		if (closed || (command === PathCommand.MOVE && xs.length > 0)) return undefined

		const lastX = xs.at(-1) ?? 0
		const lastY = ys.at(-1) ?? 0

		switch (command) {
			case PathCommand.MOVE:
				xs.push(c(0))
				ys.push(c(1))
				break
			case PathCommand.LINE:
				xs.push(c(0))
				ys.push(c(1))
				curves.push(0)
				controls.push(
					lastX + (c(0) - lastX) / 3,
					lastY + (c(1) - lastY) / 3,
					lastX + ((c(0) - lastX) * 2) / 3,
					lastY + ((c(1) - lastY) * 2) / 3
				)
				flattened++
				break
			case PathCommand.CUBIC:
				xs.push(c(4))
				ys.push(c(5))
				curves.push(1)
				controls.push(c(0), c(1), c(2), c(3))
				flattened += CURVE_STEPS
				break
			case PathCommand.QUAD:
				// Raised to a cubic: the same curve.
				xs.push(c(2))
				ys.push(c(3))
				curves.push(1)
				controls.push(
					lastX + ((c(0) - lastX) * 2) / 3,
					lastY + ((c(1) - lastY) * 2) / 3,
					c(2) + ((c(0) - c(2)) * 2) / 3,
					c(3) + ((c(1) - c(3)) * 2) / 3
				)
				flattened += CURVE_STEPS
				break
			default: {
				closed = true

				const n = xs.length

				if (n > 1 && Math.abs((xs[n - 1] ?? 0) - (xs[0] ?? 0)) <= SAME_PX && Math.abs((ys[n - 1] ?? 0) - (ys[0] ?? 0)) <= SAME_PX) {
					// The last segment already returns to the start: it is the closing one.
					xs.pop()
					ys.pop()
				} else {
					curves.push(0)
					controls.push(
						lastX + ((xs[0] ?? 0) - lastX) / 3,
						lastY + ((ys[0] ?? 0) - lastY) / 3,
						lastX + (((xs[0] ?? 0) - lastX) * 2) / 3,
						lastY + (((ys[0] ?? 0) - lastY) * 2) / 3
					)
					flattened++
				}
			}
		}

		at += count

		if (flattened > maxSegments) return undefined
	}

	list.rewindPath(0, 0)

	if (xs.length < 2) return undefined

	const { cos, sin } = turn(box)
	const flipX = box.flipH ? -1 : 1
	const flipY = box.flipV ? -1 : 1
	const halfW = box.cx / 2
	const halfH = box.cy / 2
	const dx = box.x + halfW - origin.x
	const dy = box.y + halfH - origin.y
	// Local px to slide fractions from the origin.
	const place = (values: number[], into: Float64Array): void => {
		for (let i = 0; i < values.length; i += 2) {
			const lx = ((values[i] ?? 0) * EMU_PER_PX - halfW) * flipX
			const ly = ((values[i + 1] ?? 0) * EMU_PER_PX - halfH) * flipY

			into[i] = (lx * cos - ly * sin + dx) / size.cx
			into[i + 1] = (lx * sin + ly * cos + dy) / size.cy
		}
	}
	const anchors: number[] = []

	for (let i = 0; i < xs.length; i++) anchors.push(xs[i] ?? 0, ys[i] ?? 0)

	const placedAnchors = new Float64Array(anchors.length)
	const placedControls = new Float64Array(controls.length)

	place(anchors, placedAnchors)
	place(controls, placedControls)

	const n = xs.length
	const path: EditablePath = {
		xs: Float64Array.from({ length: n }, (_, i) => placedAnchors[i * 2] ?? 0),
		ys: Float64Array.from({ length: n }, (_, i) => placedAnchors[i * 2 + 1] ?? 0),
		kinds: new Uint8Array(n).fill(CORNER),
		curves: Uint8Array.from(curves),
		controls: placedControls,
		closed
	}

	return { path, fill: PATH_FILL_NAMES[only.fill] as CustomPath["fill"], stroke: only.stroke }
}

// An edited outline (in shapeOutline's terms for `box` and `origin`) as one step: the shape's outline replaced by the
// path as a custom one, and its box fitted to the path with the same turn and flips. Undefined for a path of fewer
// than two points.
export function editPointsOp(
	slide: SlideRef,
	id: number,
	box: Xfrm,
	outline: Pick<ShapeOutline, "fill" | "stroke">,
	path: EditablePath,
	size: SlideSize,
	origin: SlidePoint = centre(box)
): DeckOp | undefined {
	const n = path.xs.length

	if (n < 2) return undefined

	const segments = path.closed ? n : n - 1
	const { cos, sin } = turn(box)
	const flipX = box.flipH ? -1 : 1
	const flipY = box.flipV ? -1 : 1
	const old = centre(box)
	// Slide fractions from the origin into the box's own axes about its old centre (the turn undone, then the flips).
	const local = (fx: number, fy: number): [number, number] => {
		const sx = fx * size.cx + origin.x - old.x
		const sy = fy * size.cy + origin.y - old.y

		return [(sx * cos + sy * sin) * flipX, (-sx * sin + sy * cos) * flipY]
	}
	const ux: number[] = []
	const uy: number[] = []
	const cs: number[] = []

	for (let i = 0; i < n; i++) {
		const [x, y] = local(path.xs[i] ?? 0, path.ys[i] ?? 0)

		ux.push(x)
		uy.push(y)
	}

	for (let s = 0; s < segments; s++) {
		const o = s * 4
		const [x1, y1] = local(path.controls[o] ?? 0, path.controls[o + 1] ?? 0)
		const [x2, y2] = local(path.controls[o + 2] ?? 0, path.controls[o + 3] ?? 0)

		cs.push(x1, y1, x2, y2)
	}

	const extentX = [...ux]
	const extentY = [...uy]

	for (let s = 0; s < segments; s++) {
		if (path.curves[s] !== 1) continue

		const to = (s + 1) % n

		cubicExtremes(ux[s] ?? 0, cs[s * 4] ?? 0, cs[s * 4 + 2] ?? 0, ux[to] ?? 0, extentX)
		cubicExtremes(uy[s] ?? 0, cs[s * 4 + 1] ?? 0, cs[s * 4 + 3] ?? 0, uy[to] ?? 0, extentY)
	}

	const left = Math.min(...extentX)
	const top = Math.min(...extentY)
	const w = Math.max(1, Math.round(Math.max(...extentX) - left))
	const h = Math.max(1, Math.round(Math.max(...extentY) - top))
	// The new box's centre in the old one's axes, back on the slide (flips, then the turn).
	const mx = (left + w / 2) * flipX
	const my = (top + h / 2) * flipY
	const cx = old.x + mx * cos - my * sin
	const cy = old.y + mx * sin + my * cos
	const xfrm: Xfrm = { ...box, x: Math.round(cx - w / 2), y: Math.round(cy - h / 2), cx: w, cy: h }
	const lastClosing = path.closed && path.curves[segments - 1] !== 1
	const commands = new Uint8Array(1 + segments + (path.closed ? 1 : 0) - (lastClosing ? 1 : 0))
	const coords: number[] = [Math.round((ux[0] ?? 0) - left), Math.round((uy[0] ?? 0) - top)]
	let c = 0

	commands[c++] = PATH_MOVE

	for (let s = 0; s < segments; s++) {
		// A closed path's closing line is the close itself.
		if (lastClosing && s === segments - 1) break

		const to = (s + 1) % n

		if (path.curves[s] === 1) {
			commands[c++] = PATH_CUBIC

			for (let k = 0; k < 4; k += 2) coords.push(Math.round((cs[s * 4 + k] ?? 0) - left), Math.round((cs[s * 4 + k + 1] ?? 0) - top))
		} else commands[c++] = PATH_LINE

		coords.push(Math.round((ux[to] ?? 0) - left), Math.round((uy[to] ?? 0) - top))
	}

	if (path.closed) commands[c] = PATH_CLOSE

	const custom: CustomPath = {
		w,
		h,
		fill: outline.fill,
		stroke: outline.stroke,
		extrusionOk: false,
		commands,
		coords: Float64Array.from(coords)
	}
	const target = { slide, id }

	return oneStep([
		{ family: "shape", kind: "setXfrm", target, xfrm },
		{ family: "shape", kind: "setProps", target, props: { geometry: { kind: "custom", guides: [], paths: [custom] } } }
	])[0]
}
