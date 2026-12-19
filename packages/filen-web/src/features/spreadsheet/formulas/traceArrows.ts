import type { SheetId, SheetRange, SheetTraceArea } from "@filen/office/core/sheet"
import type { GridCanvas, GridRect, SheetGridLayer } from "@filen/office/react/sheet"

// Excel's tracer arrows (Formulas ▸ Trace Precedents and Trace Dependents): from what a formula reads to the
// formula's cell, a dot where the arrow starts and a head where it ends, a range read outlined. An end on another
// sheet is a dashed arrow from (or to) a sheet mark beside the cell on show, as Excel draws one.

export interface SheetCellAt {
	readonly sheet: SheetId
	readonly row: number
	readonly col: number
}

// One arrow: `from` (a cell or a range) is read by the formula at `to`.
export interface TraceArrow {
	readonly from: SheetTraceArea
	readonly to: SheetCellAt
}

// The cells one click traces at most (a range read gives its cells to the next level up to this).
export const TRACE_FRONTIER = 64

export function cellKey(cell: SheetCellAt): string {
	return `${String(cell.sheet)}:${String(cell.row)}:${String(cell.col)}`
}

function areaOf(cell: SheetCellAt): SheetTraceArea {
	return { sheet: cell.sheet, startRow: cell.row, startCol: cell.col, endRow: cell.row, endCol: cell.col }
}

// The arrows one level of tracing adds, from what the cells of `frontier` answered (precedents: the areas each reads;
// dependents: the formulas reading each), and the cells the next level starts from: those not traced yet, a range's
// cells among them, at most TRACE_FRONTIER.
export function traceLevel(
	direction: "precedents" | "dependents",
	answers: readonly { readonly cell: SheetCellAt; readonly areas: readonly SheetTraceArea[] }[],
	traced: ReadonlySet<string>
): { readonly arrows: TraceArrow[]; readonly next: SheetCellAt[] } {
	const arrows: TraceArrow[] = []
	const next: SheetCellAt[] = []
	const seen = new Set(traced)

	const reach = (cell: SheetCellAt): void => {
		const key = cellKey(cell)

		if (next.length < TRACE_FRONTIER && !seen.has(key)) {
			seen.add(key)
			next.push(cell)
		}
	}

	for (const { cell, areas } of answers) {
		for (const area of areas) {
			if (direction === "precedents") {
				arrows.push({ from: area, to: cell })

				for (let row = area.startRow; row <= area.endRow && next.length < TRACE_FRONTIER; row++) {
					for (let col = area.startCol; col <= area.endCol && next.length < TRACE_FRONTIER; col++) {
						reach({ sheet: area.sheet, row, col })
					}
				}
			} else {
				const dependent = { sheet: area.sheet, row: area.startRow, col: area.startCol }

				arrows.push({ from: areaOf(cell), to: dependent })
				reach(dependent)
			}
		}
	}

	return { arrows, next }
}

// Arrows already drawn are not drawn twice.
export function mergeArrows(drawn: readonly TraceArrow[], added: readonly TraceArrow[]): TraceArrow[] {
	const key = (arrow: TraceArrow): string =>
		`${String(arrow.from.sheet)}:${String(arrow.from.startRow)}:${String(arrow.from.startCol)}:${String(arrow.from.endRow)}:${String(arrow.from.endCol)}>${cellKey(arrow.to)}`
	const known = new Set(drawn.map(key))
	const merged = [...drawn]

	for (const arrow of added) {
		const k = key(arrow)

		if (!known.has(k)) {
			known.add(k)
			merged.push(arrow)
		}
	}

	return merged
}

function center(rect: GridRect): { x: number; y: number } {
	return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 }
}

function rangeOf(area: SheetTraceArea): SheetRange {
	return { startRow: area.startRow, startCol: area.startCol, endRow: area.endRow, endCol: area.endCol }
}

export function traceLayer(arrows: readonly TraceArrow[], shown: SheetId): SheetGridLayer {
	return {
		id: "traceArrows",
		stage: "chrome",
		paint(canvas, scene) {
			const scale = Math.max(0.5, scene.scale)

			canvas.lineWidth = 1.5 * scale

			for (const arrow of arrows) {
				const fromHere = arrow.from.sheet === shown
				const toHere = arrow.to.sheet === shown

				if (!fromHere && !toHere) {
					continue
				}

				const fromBox = fromHere ? scene.cellBox(arrow.from.startRow, arrow.from.startCol) : null
				const toBox = toHere ? scene.cellBox(arrow.to.row, arrow.to.col) : null

				if ((fromHere && fromBox === null) || (toHere && toBox === null)) {
					continue
				}

				// The grid's own colours: arrows within the sheet in the selection's, those to or from another in the text's.
				const color = fromHere && toHere ? scene.theme.selectionLine : scene.theme.text

				canvas.strokeStyle = color
				canvas.fillStyle = color

				// A range read is outlined.
				if (fromHere && (arrow.from.endRow > arrow.from.startRow || arrow.from.endCol > arrow.from.startCol)) {
					canvas.beginPath()

					for (const rect of scene.rangeRects(rangeOf(arrow.from))) {
						canvas.rect(rect.x + 1, rect.y + 1, Math.max(0, rect.width - 2), Math.max(0, rect.height - 2))
					}

					canvas.stroke()
				}

				const mark = 18 * scale
				let start: { x: number; y: number }
				let end: { x: number; y: number }

				if (fromBox !== null && toBox !== null) {
					start = center(fromBox)
					end = center(toBox)
				} else if (toBox !== null) {
					// From another sheet: a sheet mark up and left of the formula's cell.
					end = center(toBox)
					start = { x: end.x - 3 * mark, y: end.y - 2 * mark }
					sheetMark(canvas, start, mark, scene.theme.background)
				} else if (fromBox !== null) {
					// To another sheet: a sheet mark up and right of the cell read.
					start = center(fromBox)
					end = { x: start.x + 3 * mark, y: start.y - 2 * mark }
					sheetMark(canvas, end, mark, scene.theme.background)
				} else {
					continue
				}

				canvas.setLineDash(fromHere && toHere ? [] : [4 * scale, 3 * scale])
				canvas.beginPath()
				canvas.moveTo(start.x, start.y)
				canvas.lineTo(end.x, end.y)
				canvas.stroke()
				canvas.setLineDash([])

				// The dot where the arrow starts, the head where it ends.
				const dot = 5 * scale

				canvas.fillRect(start.x - dot / 2, start.y - dot / 2, dot, dot)

				const angle = Math.atan2(end.y - start.y, end.x - start.x)
				const head = 7 * scale

				canvas.beginPath()
				canvas.moveTo(end.x - head * Math.cos(angle - Math.PI / 7), end.y - head * Math.sin(angle - Math.PI / 7))
				canvas.lineTo(end.x, end.y)
				canvas.lineTo(end.x - head * Math.cos(angle + Math.PI / 7), end.y - head * Math.sin(angle + Math.PI / 7))
				canvas.stroke()
			}
		}
	}
}

// A small grid of cells standing for another sheet, centred on `at`, filled with the grid's background.
function sheetMark(canvas: GridCanvas, at: { x: number; y: number }, size: number, fill: string): void {
	const x = at.x - size / 2
	const y = at.y - size / 2

	canvas.save()
	canvas.fillStyle = fill
	canvas.fillRect(x, y, size, size)
	canvas.setLineDash([])
	canvas.beginPath()
	canvas.rect(x, y, size, size)
	canvas.moveTo(x, y + size / 2)
	canvas.lineTo(x + size, y + size / 2)
	canvas.moveTo(x + size / 2, y)
	canvas.lineTo(x + size / 2, y + size)
	canvas.stroke()
	canvas.restore()
}
