import type { SheetId, SheetLayout, SheetRange } from "@filen/office/core/sheet"
import type { SheetPageSetup } from "@filen/office/core/sheet/print"
import type { GridCanvas, GridPaintScene } from "@filen/office/react/sheet"
import { clampRanges, printSheet } from "@filen/office/react/sheet/print"

// Page breaks on the grid, as Excel's Page Break Preview draws them: the edges of the pages the sheet prints on, a
// manual break as a solid line, a break the pagination placed as a dashed one, and the printed ranges outlined.

// One edge: across `from` to `to` on the other axis, at the top (left) of `index`, or past it when `after`.
export interface PageEdge {
	readonly axis: "rows" | "cols"
	readonly index: number
	readonly after: boolean
	readonly from: number
	readonly to: number
	readonly manual: boolean
}

export interface PageBreakLines {
	readonly sheet: SheetId
	readonly edges: readonly PageEdge[]
}

// Pages laid out at most for the lines: past this the edges stop (a whole empty grid at 10 %).
const MAX_PREVIEW_PAGES = 2000

// The page edges of a sheet: its print area's ranges, else what the layout uses, cut as they print.
export function pageBreakLines(sheet: SheetId, layout: SheetLayout, setup: SheetPageSetup): PageBreakLines {
	const used: SheetRange | null =
		layout.rowCount > 0 && layout.colCount > 0
			? { startRow: 0, startCol: 0, endRow: layout.rowCount - 1, endCol: layout.colCount - 1 }
			: null
	const ranges = setup.printArea === null ? (used === null ? [] : [used]) : clampRanges(setup.printArea, used)

	if (ranges.length === 0) return { sheet, edges: [] }

	const printed = printSheet(sheet, "", layout, setup, ranges, MAX_PREVIEW_PAGES)
	const edges: PageEdge[] = []
	const seen = new Set<string>()
	const manualRows = new Set(setup.rowBreaks)
	const manualCols = new Set(setup.colBreaks)
	const add = (edge: PageEdge): void => {
		const key = `${edge.axis}:${String(edge.index)}:${String(edge.after)}:${String(edge.from)}:${String(edge.to)}`

		if (!seen.has(key)) {
			seen.add(key)
			edges.push(edge)
		}
	}

	for (const page of printed.pagination.pages) {
		const range = ranges[page.range]

		if (range === undefined) continue

		// The page's own top and left edges: a break inside the range, the range's edge at its start.
		const top = page.rows.first
		const left = page.cols.first

		add({
			axis: "rows",
			index: top,
			after: false,
			from: range.startCol,
			to: range.endCol,
			manual: top !== range.startRow && manualRows.has(top)
		})
		add({
			axis: "cols",
			index: left,
			after: false,
			from: range.startRow,
			to: range.endRow,
			manual: left !== range.startCol && manualCols.has(left)
		})

		if (page.rows.last === range.endRow)
			add({ axis: "rows", index: range.endRow, after: true, from: range.startCol, to: range.endCol, manual: false })
		if (page.cols.last === range.endCol)
			add({ axis: "cols", index: range.endCol, after: true, from: range.startRow, to: range.endRow, manual: false })
	}

	return { sheet, edges }
}

// Page Break Preview's pass over the grid ("chrome" stage): the lines for the sheet shown (none when `lines` is
// another sheet's).
export function paintPageBreaks(canvas: GridCanvas, scene: GridPaintScene, lines: PageBreakLines | null): void {
	if (lines === null || lines.sheet !== scene.sheet || lines.edges.length === 0) return

	canvas.strokeStyle = scene.theme.selectionLine
	canvas.lineWidth = 1

	// Only the edges a pane shows are measured: a long sheet has thousands.
	const shown = (edge: PageEdge): boolean =>
		scene.panes.some(pane => {
			const along = edge.axis === "rows" ? pane.rows : pane.cols
			const across = edge.axis === "rows" ? pane.cols : pane.rows

			return edge.index >= along.first && edge.index <= along.last && edge.to >= across.first && edge.from <= across.last
		})

	for (const edge of lines.edges) {
		if (!shown(edge)) continue

		const range =
			edge.axis === "rows"
				? { startRow: edge.index, endRow: edge.index, startCol: edge.from, endCol: edge.to }
				: { startRow: edge.from, endRow: edge.to, startCol: edge.index, endCol: edge.index }

		canvas.setLineDash(edge.manual ? [] : [4, 3])
		canvas.beginPath()

		for (const rect of scene.rangeRects(range)) {
			if (edge.axis === "rows") {
				const y = Math.round(edge.after ? rect.y + rect.height : rect.y) - 0.5

				canvas.moveTo(rect.x, y)
				canvas.lineTo(rect.x + rect.width, y)
			} else {
				const x = Math.round(edge.after ? rect.x + rect.width : rect.x) - 0.5

				canvas.moveTo(x, rect.y)
				canvas.lineTo(x, rect.y + rect.height)
			}
		}

		canvas.stroke()
	}

	canvas.setLineDash([])
}
