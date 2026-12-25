import { SHEET_MAX_COLS, SHEET_MAX_ROWS, type SheetId } from "../../sheet/protocol"
import { defineSheetFeature, type SheetHandled } from "../../sheet/registry"
import type { XlsxSheetView } from "../model/types"
import { TWIPS_PER_PIXEL } from "../read/worksheet"
import type { XlsxDocument } from "./document"
import { requestedSplit, type SplitRequest } from "../../sheet/split"
import { setSheetView } from "./structure-view"

// Frozen panes (ECMA-376 Part 1 §18.3.1.66 pane, state "frozen"): the rows above and the columns left of the
// scrolling pane stay in view. Written into the sheet's first view: xSplit and ySplit count the frozen columns and
// rows from the view's first cell (MS-OI29500 §2.1.640 d), the pane's topLeftCell is the scrolling pane's first
// cell, and the active pane is the one that scrolls. As in Excel and Calc, the frozen rows (columns) need not start at
// the sheet's first: a view scrolled down freezes from the first row it shows, and the view then starts there.

// "view.freeze" is declared with the text sessions' own handler (core/sheet/text.ts), which keeps it in the
// session alone.

export interface FreezeRequest {
	// How many rows and columns are frozen (0 and 0 unfreeze).
	readonly rows: number
	readonly cols: number
	// The first frozen row and column (by default the sheet's first): where the view starts on a frozen axis.
	readonly firstRow?: number
	readonly firstCol?: number
	// The scrolling pane's first cell (by default the first after the frozen ones).
	readonly topRow?: number
	readonly leftCol?: number
}

export function freezePanes(
	document: XlsxDocument,
	sheet: SheetId,
	request: FreezeRequest,
	changes: { layout(sheet: SheetId): void }
): SheetHandled {
	const model = document.model(sheet)
	const { rows, cols } = request
	// An axis with nothing frozen keeps where the view starts.
	const firstRow = rows > 0 ? (request.firstRow ?? 0) : 0
	const firstCol = cols > 0 ? (request.firstCol ?? 0) : 0
	const top = request.topRow ?? firstRow + rows
	const left = request.leftCol ?? firstCol + cols

	if (model === null || document.entry(sheet)?.kind !== "worksheet") return { refused: { reason: "unsupported", detail: "sheet" } }
	if (
		![rows, cols, firstRow, firstCol, top, left].every(Number.isInteger) ||
		rows < 0 ||
		cols < 0 ||
		firstRow < 0 ||
		firstCol < 0 ||
		firstRow + rows >= SHEET_MAX_ROWS ||
		firstCol + cols >= SHEET_MAX_COLS ||
		top < firstRow + rows ||
		left < firstCol + cols ||
		top >= SHEET_MAX_ROWS ||
		left >= SHEET_MAX_COLS
	)
		return { refused: { reason: "tooLarge" } }

	const before = model.view
	const frozen = rows === 0 && cols === 0 ? null : { rows, cols, topLeftRow: top, topLeftCol: left }
	const current = before.frozen
	const viewTop = rows > 0 ? firstRow : before.topRow
	const viewLeft = cols > 0 ? firstCol : before.leftCol

	if (
		(frozen === null || before.split === undefined) &&
		viewTop === before.topRow &&
		viewLeft === before.leftCol &&
		(frozen === null
			? current === null
			: current !== null &&
				current.rows === frozen.rows &&
				current.cols === frozen.cols &&
				current.topLeftRow === frozen.topLeftRow &&
				current.topLeftCol === frozen.topLeftCol)
	)
		return null

	// Frozen panes replace a split window, as in Excel and Calc.
	const next: XlsxSheetView = { ...before, frozen, topRow: viewTop, leftCol: viewLeft }
	const view = frozen === null ? next : withoutSplit(next)
	const apply = (): (() => void) => setSheetView(document.workbook, model, view)
	let restore = apply()

	changes.layout(sheet)

	return {
		bytes: 256,
		undo: sink => {
			restore()
			sink.layout(sheet)
		},
		redo: sink => {
			restore = apply()
			sink.layout(sheet)
		}
	}
}

export function withoutSplit(view: XlsxSheetView): XlsxSheetView {
	if (view.split === undefined) return view

	const { split: _split, ...rest } = view

	return rest
}

// A split window (§18.3.1.66 pane, state "split"): panes that scroll on their own, divided `x` and `y` pixels (at
// 100 %) from the cells' top left. The top-left pane starts at the view's first cell, the bottom-right at the pane's
// topLeftCell. A split replaces frozen panes, as in Excel and Calc. The position is held as the file states it: in whole
// twips, or in whole pixels in an OpenDocument spreadsheet's settings.xml.

// "view.split" is declared with the text sessions' own handler (core/sheet/text.ts).

export function splitPanes(
	document: XlsxDocument,
	sheet: SheetId,
	request: SplitRequest,
	changes: { layout(sheet: SheetId): void }
): SheetHandled {
	const model = document.model(sheet)

	if (model === null || document.entry(sheet)?.kind !== "worksheet") return { refused: { reason: "unsupported", detail: "sheet" } }

	const before = model.view
	const perPixel = document.workbook.format === "ods" ? 1 : TWIPS_PER_PIXEL
	const stated = (pixels: number): number => Math.round(pixels * perPixel) / perPixel
	const split = requestedSplit({ ...request, x: stated(request.x), y: stated(request.y) }, before.topRow, before.leftCol)

	if (split === "refused") return { refused: { reason: "tooLarge" } }

	let view: XlsxSheetView

	if (split === null) {
		if (before.split === undefined) return null

		view = withoutSplit(before)
	} else {
		const next = { x: split.x, y: split.y, topLeftRow: split.topRow, topLeftCol: split.leftCol }
		const current = before.split

		if (
			before.frozen === null &&
			before.topRow === split.firstRow &&
			before.leftCol === split.firstCol &&
			current !== undefined &&
			current.x === next.x &&
			current.y === next.y &&
			current.topLeftRow === next.topLeftRow &&
			current.topLeftCol === next.topLeftCol
		)
			return null

		view = { ...before, frozen: null, split: next, topRow: split.firstRow, leftCol: split.firstCol }
	}

	const apply = (): (() => void) => setSheetView(document.workbook, model, view)
	let restore = apply()

	changes.layout(sheet)

	return {
		bytes: 256,
		undo: sink => {
			restore()
			sink.layout(sheet)
		},
		redo: sink => {
			restore = apply()
			sink.layout(sheet)
		}
	}
}

export const freezeFeature = defineSheetFeature<XlsxDocument>({
	id: "freeze",
	commands: {
		"view.freeze": {
			info: { write: true },
			run: (context, command) => freezePanes(context.doc, command.sheet, command, context.changes)
		},
		"view.split": {
			info: { write: true },
			run: (context, command) => splitPanes(context.doc, command.sheet, command, context.changes)
		}
	}
})
