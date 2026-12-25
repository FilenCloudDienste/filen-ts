import { ItemFlag, ItemInt, ItemKind, ITEM_INTS } from "../../../core/drawingml/displayList"
import {
	AxisFlag,
	CellFlag,
	TILE_COLS,
	TILE_ROWS,
	tileKey,
	type SheetId,
	type SheetLayout,
	type SheetRange
} from "../../../core/sheet/protocol"
import type { SheetDrawingData } from "../../../core/xlsx/drawings/render"
import { axisEntry } from "../axis"
import type { GridAxes, SheetGridModel } from "../model"
import type { SheetBox } from "./geometry"

// Black text of a drawing that fills nothing (a text box or WordArt without a fill) stands on the cells: it takes the
// theme's text colour where they have no fill either, as the text of such cells does (paint/cells.ts), and keeps the
// file's black over anything the file filled, which it was chosen for.

// The colour such text is painted in: black until the object's element sets the property.
export const OBJECT_INK = "var(--fo-sheet-object-ink, #000000)"

const BLACK = 0x000000ff

// A box past this many rows or columns keeps the file's colour.
const MAX_ROWS = 4096
const MAX_COLS = 512

// Whether a drawing is black text (and lines) with nothing filled, pictured or cast behind it.
export function inkable(drawing: SheetDrawingData): boolean {
	if ((drawing.effects?.length ?? 0) > 0 || drawing.itemEffects !== undefined) return false

	let black = false

	for (let item = 0; item < drawing.itemCount; item++) {
		const at = item * ITEM_INTS
		const int = (index: number): number => drawing.itemInts[at + index] ?? -1

		if ((int(ItemInt.FLAGS) & ItemFlag.HIDDEN) !== 0) continue
		if (int(ItemInt.FILL) >= 0 || int(ItemInt.SHADOW) >= 0 || int(ItemInt.KIND) === ItemKind.IMAGE) return false
		if (int(ItemInt.KIND) !== ItemKind.TEXT) continue

		const text = drawing.texts[int(ItemInt.REF)]

		if (text?.kind !== "body") return false

		black ||= text.paragraphs.some(paragraph => paragraph.runs.some(run => run.color === BLACK && run.text !== ""))
	}

	return black
}

// The box a drawing's text reaches, in fractions of the object's box as drawn (text that does not wrap runs past it).
export interface InkReach {
	readonly left: number
	readonly top: number
	readonly right: number
	readonly bottom: number
}

export function inkReach(svg: SVGSVGElement, drawing: SheetDrawingData): InkReach | null {
	if (!(drawing.width > 0) || !(drawing.height > 0)) return null

	try {
		const box = svg.getBBox()

		return {
			left: Math.min(0, box.x / drawing.width),
			top: Math.min(0, box.y / drawing.height),
			right: Math.max(1, (box.x + box.width) / drawing.width),
			bottom: Math.max(1, (box.y + box.height) / drawing.height)
		}
	} catch {
		// Not laid out (Firefox throws then).
		return null
	}
}

// The part of the sheet that text covers for an object in `box`.
export function reachBox(box: SheetBox, reach: InkReach, mirrored: boolean): SheetBox {
	const left = mirrored ? 1 - reach.right : reach.left
	const right = mirrored ? 1 - reach.left : reach.right

	return {
		x: box.x + left * box.width,
		y: box.y + reach.top * box.height,
		width: (right - left) * box.width,
		height: (reach.bottom - reach.top) * box.height
	}
}

export function overlapping(a: SheetBox, b: SheetBox): boolean {
	return a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height
}

// Whether no cell under `box` has a fill (a data bar counts as one); undefined while some of them are not loaded.
export function unfilledCells(
	model: SheetGridModel,
	sheet: SheetId,
	layout: SheetLayout,
	axes: GridAxes,
	box: SheetBox
): boolean | undefined {
	const range: SheetRange = {
		startRow: axes.rows.indexAt(Math.max(0, box.y)),
		startCol: axes.cols.indexAt(Math.max(0, box.x)),
		endRow: axes.rows.indexAt(Math.max(0, box.y, box.y + box.height - 1)),
		endCol: axes.cols.indexAt(Math.max(0, box.x, box.x + box.width - 1))
	}

	if (range.endRow - range.startRow >= MAX_ROWS || range.endCol - range.startCol >= MAX_COLS) return false

	const filled = (index: number): boolean => {
		const style = model.style(index)

		return style.fill !== undefined || style.pattern !== undefined
	}
	// The styles of rows and columns, which their cells without an entry take.
	const rowFilled = (row: number): boolean => {
		const entry = axisEntry(layout.rows, row)

		return entry !== null && (entry.flags & AxisFlag.STYLED) !== 0 && filled(entry.style)
	}
	const colFilled = (col: number): boolean => filled(axisEntry(layout.cols, col)?.style ?? 0)

	for (let row = range.startRow; row <= range.endRow; row++) if (rowFilled(row)) return false
	for (let col = range.startCol; col <= range.endCol; col++) if (colFilled(col)) return false

	let known = true

	// A merge shows its first cell's fill, which may lie outside the box.
	for (const merge of model.merges(layout)) {
		if (
			merge.startRow > range.endRow ||
			merge.endRow < range.startRow ||
			merge.startCol > range.endCol ||
			merge.endCol < range.startCol ||
			(merge.startRow >= range.startRow && merge.startCol >= range.startCol)
		)
			continue

		const found = model.entry(sheet, merge.startRow, merge.startCol)

		if (found !== null ? filled(found.tile.styles[found.entry] ?? 0) : rowFilled(merge.startRow) || colFilled(merge.startCol))
			return false
		if (!model.tileHeld(sheet, merge.startRow, merge.startCol)) known = false
	}

	for (let tileRow = Math.floor(range.startRow / TILE_ROWS); tileRow * TILE_ROWS <= range.endRow; tileRow++) {
		for (let tileCol = Math.floor(range.startCol / TILE_COLS); tileCol * TILE_COLS <= range.endCol; tileCol++) {
			const tile = model.tiles.peek(tileKey(sheet, tileRow, tileCol))

			if (tile === undefined) {
				known = false
				continue
			}

			for (let entry = 0; entry < tile.count; entry++) {
				const position = tile.positions[entry] ?? 0
				const row = tileRow * TILE_ROWS + Math.floor(position / TILE_COLS)
				const col = tileCol * TILE_COLS + (position % TILE_COLS)

				if (row < range.startRow || row > range.endRow || col < range.startCol || col > range.endCol) continue
				if (((tile.flags[entry] ?? 0) & CellFlag.CF_BAR) !== 0 || filled(tile.styles[entry] ?? 0)) return false
			}
		}
	}

	return known ? true : undefined
}
