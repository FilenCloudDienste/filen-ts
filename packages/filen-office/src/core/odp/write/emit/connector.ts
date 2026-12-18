import { DrawingList, PATH_COMMAND_COORDS, PathCommand } from "../../../drawingml/displayList"
import { appendArc, emitPaths, evaluateGuides, formulaAdjust, presetProgram } from "../../../drawingml/geometry/evaluate"
import { EMU_PER_PX } from "../../../drawingml/reader"
import { sitePoint } from "../../../presentation/connectors"
import {
	PATH_ARC,
	PATH_CLOSE,
	PATH_CUBIC,
	PATH_LINE,
	PATH_MOVE,
	PATH_QUAD,
	type CustomPath,
	type ShapeNode,
	type Xfrm
} from "../../../presentation/model"
import { odpTargetIds } from "../../../anim/odf"
import type { TimingTree } from "../../../anim/model"
import type { Affine } from "./shape"

// A connector as ODF draws it (ODF 1.3 Part 3 draw:connector): its kind (draw:type: an elbow is "standard",
// a curve "curve", a straight connector "line"), its ends (svg:x1 to svg:y2), its route in page space (svg:d, 1/100 mm
// as LibreOffice writes it, svg:viewBox sizing it), and the shapes its ends are glued to (draw:start-shape,
// draw:end-shape: their xml:id; draw:start-glue-point, draw:end-glue-point: one of their glue points).

const STRAIGHT: ReadonlySet<string> = new Set(["line", "straightConnector1"])
const EMU_PER_HMM = 360

// Whether a connector's outline is the straight segment between its ends.
export function isStraightConnector(shape: ShapeNode): boolean {
	const geometry = shape.props?.geometry

	return geometry === undefined || (geometry.kind === "preset" && STRAIGHT.has(geometry.preset))
}

// A connector's draw:type: a curved preset, or a route with curves, is a curve.
export function connectorType(shape: ShapeNode): string {
	const geometry = shape.props?.geometry

	if (geometry === undefined || isStraightConnector(shape)) return "line"
	if (geometry.kind === "preset") return geometry.preset.startsWith("curvedConnector") ? "curve" : "standard"

	return geometry.paths.some(path =>
		path.commands.some(command => command === PATH_CUBIC || command === PATH_QUAD || command === PATH_ARC)
	)
		? "curve"
		: "standard"
}

// The shapes of a page whose elements need an id: those its timing animates and those its connectors are glued to.
export function odpNamedShapes(slide: { readonly timing?: TimingTree; readonly shapes: readonly ShapeNode[] }): Set<number> {
	const out = odpGlueTargets(slide.shapes)

	for (const id of odpTargetIds(slide.timing)) out.add(id)

	return out
}

// The shapes a page's connectors are glued to.
export function odpGlueTargets(shapes: readonly ShapeNode[]): Set<number> {
	const out = new Set<number>()
	const walk = (shapes: readonly ShapeNode[]): void => {
		for (const shape of shapes) {
			if (shape.kind === "cxnSp") {
				if (shape.connection?.start !== undefined) out.add(shape.connection.start.id)
				if (shape.connection?.end !== undefined) out.add(shape.connection.end.id)
			}

			if (shape.children !== undefined) walk(shape.children)
		}
	}

	walk(shapes)

	return out
}

const scratch = new DrawingList()

// A custom outline's paths drawn for a w × h EMU box into `list` (px).
function customInto(list: DrawingList, paths: readonly CustomPath[], w: number, h: number): void {
	const end: [number, number] = [0, 0]

	for (const path of paths) {
		const sx = (path.w > 0 ? w / path.w : 1) / EMU_PER_PX
		const sy = (path.h > 0 ? h / path.h : 1) / EMU_PER_PX
		const coords = path.coords
		let at = 0
		let x = 0
		let y = 0
		let startX = 0
		let startY = 0
		let started = false
		const start = (): void => {
			if (!started) list.moveTo(x, y)

			started = true
		}
		const point = (): [number, number] => {
			const px = (coords[at] ?? 0) * sx
			const py = (coords[at + 1] ?? 0) * sy

			at += 2

			return [px, py]
		}

		for (const command of path.commands) {
			switch (command) {
				case PATH_MOVE:
					;[x, y] = point()
					startX = x
					startY = y
					list.moveTo(x, y)
					started = true
					break
				case PATH_LINE:
					start()
					;[x, y] = point()
					list.lineTo(x, y)
					break
				case PATH_CUBIC: {
					start()

					const [x1, y1] = point()
					const [x2, y2] = point()

					;[x, y] = point()
					list.cubicTo(x1, y1, x2, y2, x, y)
					break
				}
				case PATH_QUAD: {
					start()

					const [x1, y1] = point()

					;[x, y] = point()
					list.quadTo(x1, y1, x, y)
					break
				}
				case PATH_ARC: {
					start()

					const wR = coords[at] ?? 0
					const hR = coords[at + 1] ?? 0

					appendArc(
						list,
						x,
						y,
						Math.abs(wR * sx),
						Math.abs(hR * sy),
						coords[at + 2] ?? 0,
						coords[at + 3] ?? 0,
						end,
						Math.abs(wR),
						Math.abs(hR)
					)
					at += 4
					x = end[0]
					y = end[1]
					break
				}
				case PATH_CLOSE:
					if (started) list.close()

					x = startX
					y = startY
					break
				default:
					break
			}
		}
	}
}

// A connector's route as svg:d and svg:viewBox in page space (1/100 mm): its outline drawn in its box, placed by the
// box's flips and turn and by `m`, its groups' mapping, and its ends (page EMU, x1 y1 x2 y2: where the route starts and
// ends, which need not be corners of its box). Undefined for a straight connector, or an outline that is neither a
// preset nor a custom one.
export interface ConnectorRoute {
	readonly d: string
	readonly viewBox: string
	readonly ends: readonly [number, number, number, number]
}

export function connectorRoute(shape: ShapeNode, xfrm: Xfrm, m: Affine): ConnectorRoute | undefined {
	const geometry = shape.props?.geometry

	if (geometry === undefined || isStraightConnector(shape)) return undefined

	const list = scratch
	const w = Math.max(xfrm.cx, 0)
	const h = Math.max(xfrm.cy, 0)

	list.rewindPath(0, 0)

	if (geometry.kind === "preset") {
		const program = presetProgram(geometry.preset)

		if (program === undefined) return undefined

		const adjust =
			geometry.guides.length === 0
				? undefined
				: formulaAdjust(new Map(geometry.guides.map(guide => [guide.name, guide.formula])), program)

		emitPaths(list, program, evaluateGuides(program, w, h, adjust), w, h)
	} else customInto(list, geometry.paths, w, h)

	let d = ""
	let left = Number.POSITIVE_INFINITY
	let top = Number.POSITIVE_INFINITY
	let right = Number.NEGATIVE_INFINITY
	let bottom = Number.NEGATIVE_INFINITY
	let at = 0
	let lastX = 0
	let lastY = 0
	let startX = 0
	let startY = 0
	// The route's first point and where it ends now (1/100 mm), and where the subpath drawn last starts.
	let first: [number, number] | undefined
	let end: [number, number] = [0, 0]
	let subpath: [number, number] = [0, 0]
	const page = (x: number, y: number): [number, number] => {
		const local = sitePoint(xfrm, x * EMU_PER_PX, y * EMU_PER_PX)
		const px = Math.round((m.a * local.x + m.c * local.y + m.e) / EMU_PER_HMM)
		const py = Math.round((m.b * local.x + m.d * local.y + m.f) / EMU_PER_HMM)

		if (px < left) left = px
		if (px > right) right = px
		if (py < top) top = py
		if (py > bottom) bottom = py

		end = [px, py]

		return end
	}
	const coordinate = (k: number): number => list.coords[at + k] ?? 0
	const pair = ([x, y]: [number, number]): string => `${String(x)} ${String(y)}`

	for (let k = 0; k < list.commandCount; k++) {
		const command = list.commands[k] ?? PathCommand.CLOSE

		switch (command) {
			case PathCommand.MOVE:
				d += `M${pair(page(coordinate(0), coordinate(1)))} `
				first ??= end
				subpath = end
				lastX = startX = coordinate(0)
				lastY = startY = coordinate(1)
				break
			case PathCommand.LINE:
				d += `L${pair(page(coordinate(0), coordinate(1)))} `
				lastX = coordinate(0)
				lastY = coordinate(1)
				break
			case PathCommand.CUBIC:
				d += `C${pair(page(coordinate(0), coordinate(1)))} ${pair(page(coordinate(2), coordinate(3)))} ${pair(page(coordinate(4), coordinate(5)))} `
				lastX = coordinate(4)
				lastY = coordinate(5)
				break
			case PathCommand.QUAD: {
				// The reader takes moveto, lineto, curveto and close: a quadratic as the cubic it is.
				const qx = coordinate(0)
				const qy = coordinate(1)
				const x = coordinate(2)
				const y = coordinate(3)

				d += `C${pair(page(lastX + ((qx - lastX) * 2) / 3, lastY + ((qy - lastY) * 2) / 3))} ${pair(page(x + ((qx - x) * 2) / 3, y + ((qy - y) * 2) / 3))} ${pair(page(x, y))} `
				lastX = x
				lastY = y
				break
			}
			default:
				d += "Z "
				end = subpath
				lastX = startX
				lastY = startY
		}

		at += PATH_COMMAND_COORDS[command] ?? 0
	}

	list.rewindPath(0, 0)

	if (d === "" || first === undefined) return undefined

	return {
		d: d.trimEnd(),
		viewBox: `0 0 ${String(Math.max(1, right - left))} ${String(Math.max(1, bottom - top))}`,
		ends: [first[0] * EMU_PER_HMM, first[1] * EMU_PER_HMM, end[0] * EMU_PER_HMM, end[1] * EMU_PER_HMM]
	}
}

const GLUE = / draw:(start|end)-shape="([^"]*)" draw:\1-glue-point="\d+"/gu
const XML_ID = / xml:id="([^"]*)"/gu

// Markup written new for a page with the glue of each connector end whose shape it does not hold taken off (a shape the
// writer left out), and how many it took off.
export function withoutDanglingGlue(markup: string): { readonly markup: string; readonly dropped: number } {
	if (!markup.includes("-shape=")) return { markup, dropped: 0 }

	const ids = new Set<string>()

	for (const match of markup.matchAll(XML_ID)) ids.add(match[1] ?? "")

	let dropped = 0
	const out = markup.replace(GLUE, (whole: string, _which: string, id: string) => {
		if (ids.has(id)) return whole

		dropped++

		return ""
	})

	return { markup: out, dropped }
}
