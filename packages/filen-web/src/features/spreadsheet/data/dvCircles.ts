import type { GridCanvas, GridRect, SheetGridLayer } from "@filen/office/react/sheet"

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

// `cells`: (row, col) pairs of the sheet on show. Cells off screen or hidden are skipped.
export function circlesLayer(cells: Uint32Array): SheetGridLayer {
	return {
		id: "validationCircles",
		stage: "chrome",
		paint(canvas, scene) {
			const scale = Math.max(0.5, scene.scale)
			const pad = 4 * scale
			const { width, height } = scene.view

			canvas.strokeStyle = CIRCLE_COLOR
			canvas.lineWidth = 1.5 * scale
			canvas.setLineDash([])
			canvas.beginPath()

			for (let i = 0; i + 1 < cells.length; i += 2) {
				const box = scene.cellBox(cells[i] ?? 0, cells[i + 1] ?? 0)

				if (
					box === null ||
					box.x + box.width + pad < 0 ||
					box.y + box.height + pad < 0 ||
					box.x - pad > width ||
					box.y - pad > height
				) {
					continue
				}

				ellipseAround(canvas, box, scale)
			}

			canvas.stroke()
		}
	}
}
