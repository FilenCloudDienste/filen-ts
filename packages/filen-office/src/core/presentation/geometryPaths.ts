import type { DrawingList } from "../drawingml/displayList"
import { appendArc, emitPaths, evaluateGuides, formulaAdjust, presetProgram } from "../drawingml/geometry/evaluate"
import { PATH_FILL_NAMES } from "../drawingml/geometry/program"
import { EMU_PER_PX } from "../drawingml/reader"
import { PATH_ARC, PATH_CLOSE, PATH_CUBIC, PATH_LINE, PATH_MOVE, PATH_QUAD, type CustomPath, type Geometry, type Xfrm } from "./model"

// A model outline (a preset with its adjust values, or a custom one) drawn for a w × h EMU box into a display list
// (px of the box before its turn and flips), arcs as cubics.

// One drawn path: its PathFill, whether it is stroked, and its commands and coordinates in the list.
export interface DrawnGeometryPath {
	readonly fill: number
	readonly stroke: boolean
	readonly firstCommand: number
	readonly firstCoord: number
	readonly commandCount: number
}

// The cosine and sine of a box's turn (60000ths of a degree, clockwise on the slide).
export function boxTurn(box: Xfrm): { readonly cos: number; readonly sin: number } {
	const angle = (box.rot / 60000 / 180) * Math.PI

	return { cos: Math.cos(angle), sin: Math.sin(angle) }
}

// A custom outline's paths drawn for a w × h EMU box into `list` (px).
export function customInto(list: DrawingList, paths: readonly CustomPath[], w: number, h: number): void {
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

// `geometry` drawn for a w × h EMU box into `list` (px), one entry per path it holds; undefined for a preset this
// build does not know.
export function geometryInto(list: DrawingList, geometry: Geometry, w: number, h: number): DrawnGeometryPath[] | undefined {
	if (geometry.kind === "custom") {
		return geometry.paths.map(path => {
			const firstCommand = list.commandCount
			const firstCoord = list.coordCount

			customInto(list, [path], w, h)

			return {
				fill: Math.max(0, PATH_FILL_NAMES.indexOf(path.fill)),
				stroke: path.stroke,
				firstCommand,
				firstCoord,
				commandCount: list.commandCount - firstCommand
			}
		})
	}

	const program = presetProgram(geometry.preset)

	if (program === undefined) return undefined

	const adjust =
		geometry.guides.length === 0
			? undefined
			: formulaAdjust(new Map(geometry.guides.map(guide => [guide.name, guide.formula])), program)

	return emitPaths(list, program, evaluateGuides(program, w, h, adjust), w, h)
}
