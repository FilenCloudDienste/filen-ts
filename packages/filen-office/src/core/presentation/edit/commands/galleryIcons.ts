import { DrawingList, PATH_COMMAND_COORDS, PathCommand } from "../../../drawingml/displayList"
import { emitPaths, evaluateGuides, presetProgram } from "../../../drawingml/geometry/evaluate"
import { PathFill } from "../../../drawingml/geometry/program"
import { EMU_PER_PX } from "../../../drawingml/reader"
import { galleryLineEnds, galleryPresetOf, type GalleryPreset } from "./insert"

// The Shapes gallery's thumbnails: each entry's preset outline evaluated at its default adjustments on a square,
// as SVG path data (a line's arrowheads drawn on its ends). Evaluated once per entry when first shown.

export interface GalleryIconPath {
	readonly d: string
	readonly fill: boolean
	readonly stroke: boolean
}

export interface GalleryIcon {
	// Fits every path (a callout's leader runs outside the box).
	readonly viewBox: string
	readonly paths: readonly GalleryIconPath[]
}

// The square the outline is evaluated on, px.
const SIDE = 20
const ARROW = 4

const icons = new Map<GalleryPreset, GalleryIcon>()
const scratch = new DrawingList()

function n(value: number): string {
	return String(Math.round(value * 100) / 100)
}

// A filled triangle pointing from (fx, fy) to its tip (x, y).
function arrowHead(x: number, y: number, fx: number, fy: number): string {
	const length = Math.hypot(x - fx, y - fy)

	if (length === 0) return ""

	const ux = (x - fx) / length
	const uy = (y - fy) / length
	const bx = x - ux * ARROW
	const by = y - uy * ARROW
	const half = ARROW / 2

	return `M${n(x)} ${n(y)}L${n(bx - uy * half)} ${n(by + ux * half)}L${n(bx + uy * half)} ${n(by - ux * half)}Z`
}

export function galleryIcon(item: GalleryPreset): GalleryIcon | undefined {
	const cached = icons.get(item)

	if (cached !== undefined) return cached

	const program = presetProgram(galleryPresetOf(item, "pptx"))

	if (program === undefined) return undefined

	const emu = SIDE * EMU_PER_PX
	const slots = evaluateGuides(program, emu, emu, undefined)
	const list = scratch

	list.rewindPath(0, 0)

	const emitted = emitPaths(list, program, slots, emu, emu)
	const paths: GalleryIconPath[] = []
	let minX = 0
	let minY = 0
	let maxX = SIDE
	let maxY = SIDE
	// The first point, the one after it, the last and the one before it (a curve's last control): the ends' directions.
	let first: [number, number] | undefined
	let second: [number, number] | undefined
	let last: [number, number] = [0, 0]
	let beforeLast: [number, number] = [0, 0]

	for (const path of emitted) {
		let d = ""
		let coord = path.firstCoord

		for (let k = 0; k < path.commandCount; k++) {
			const command = list.commands[path.firstCommand + k] ?? PathCommand.CLOSE
			const count = PATH_COMMAND_COORDS[command] ?? 0

			d +=
				command === PathCommand.MOVE
					? "M"
					: command === PathCommand.LINE
						? "L"
						: command === PathCommand.CUBIC
							? "C"
							: command === PathCommand.QUAD
								? "Q"
								: "Z"

			for (let c = 0; c < count; c += 2) {
				const x = list.coords[coord++] ?? 0
				const y = list.coords[coord++] ?? 0

				d += `${c === 0 ? "" : " "}${n(x)} ${n(y)}`
				minX = Math.min(minX, x)
				minY = Math.min(minY, y)
				maxX = Math.max(maxX, x)
				maxY = Math.max(maxY, y)

				if (first === undefined) first = [x, y]
				else if (second === undefined) second = [x, y]

				beforeLast = last
				last = [x, y]
			}
		}

		paths.push({ d, fill: path.fill !== PathFill.NONE, stroke: path.stroke })
	}

	list.rewindPath(0, 0)

	const ends = galleryLineEnds(item)
	const heads = [
		...(ends.tail ? [arrowHead(last[0], last[1], beforeLast[0], beforeLast[1])] : []),
		...(ends.head && first !== undefined && second !== undefined ? [arrowHead(first[0], first[1], second[0], second[1])] : [])
	].join("")

	if (heads !== "") paths.push({ d: heads, fill: true, stroke: false })

	const pad = 1.5
	const icon: GalleryIcon = {
		viewBox: `${n(minX - pad)} ${n(minY - pad)} ${n(maxX - minX + 2 * pad)} ${n(maxY - minY + 2 * pad)}`,
		paths
	}

	icons.set(item, icon)

	return icon
}
