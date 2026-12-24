import type { SheetRange } from "@filen/office/core/sheet"
import type { GridCanvas, GridPane, GridRect, SheetGridLayer } from "@filen/office/react/sheet"

// Excel's validation circles (Data ▸ Data Validation ▸ Circle Invalid Data, Calc's Mark Invalid Data): a red ellipse
// around each cell whose value breaks its validation, over the cells and the selection.

// Excel draws them red whatever the sheet's colours.
export const CIRCLE_COLOR = "#e0201b"

// Segments of the polyline an ellipse is drawn as (the grid's canvas draws lines, not arcs).
const SEGMENTS = 24

// An ellipse a little larger than the cell's box, as Excel draws it past the cell's edges.
export function ellipseAround(canvas: GridCanvas, box: GridRect, scale: number): void {
	const pad = 3 * scale
	const rx = box.width / 2 + pad
	const ry = box.height / 2 + pad
	const cx = box.x + box.width / 2
	const cy = box.y + box.height / 2

	canvas.moveTo(cx + rx, cy)

	for (let i = 1; i <= SEGMENTS; i++) {
		const angle = (i / SEGMENTS) * 2 * Math.PI

		canvas.lineTo(cx + rx * Math.cos(angle), cy + ry * Math.sin(angle))
	}
}

function overlaps(range: SheetRange, pane: GridPane): boolean {
	return (
		range.startRow <= pane.rows.last &&
		range.endRow >= pane.rows.first &&
		range.startCol <= pane.cols.last &&
		range.endCol >= pane.cols.first
	)
}

// `cells`: (row, col) pairs of the sheet on show. Drawn per pane, clipped to it, around the cells (or their merges) the
// pane shows: a cell scrolled behind the frozen ones has a box over them, so its box does not tell.
export function circlesLayer(cells: Uint32Array): SheetGridLayer {
	return {
		id: "validationCircles",
		stage: "chrome",
		paint(canvas, scene) {
			const scale = Math.max(0.5, scene.scale)
			const merges = scene.model.merges(scene.layout)
			const ranges: SheetRange[] = []

			for (let i = 0; i + 1 < cells.length; i += 2) {
				const row = cells[i] ?? 0
				const col = cells[i + 1] ?? 0
				const merge = merges.find(
					found => row >= found.startRow && row <= found.endRow && col >= found.startCol && col <= found.endCol
				)

				ranges.push(merge ?? { startRow: row, startCol: col, endRow: row, endCol: col })
			}

			canvas.strokeStyle = CIRCLE_COLOR
			canvas.lineWidth = 1.5 * scale
			canvas.setLineDash([])

			for (const pane of scene.panes) {
				const boxes: GridRect[] = []

				for (const range of ranges) {
					const box = overlaps(range, pane) ? scene.cellBox(range.startRow, range.startCol, pane) : null

					if (box !== null) boxes.push(box)
				}

				if (boxes.length === 0) continue

				canvas.save()
				canvas.beginPath()
				canvas.rect(pane.clip.x, pane.clip.y, pane.clip.width, pane.clip.height)
				canvas.clip()
				canvas.beginPath()

				for (const box of boxes) ellipseAround(canvas, box, scale)

				canvas.stroke()
				canvas.restore()
			}
		}
	}
}
