import type { SheetId } from "../../sheet/protocol"
import { defineSheetFeature, type SheetHandled } from "../../sheet/registry"
import type { XlsxSheetModel, XlsxSheetView } from "../model/types"
import type { XlsxDocument } from "./document"
import { setSheetView } from "./structure-view"

// Gridlines and row and column headings shown or hidden (ECMA-376 Part 1 §18.3.1.87 sheetView showGridLines and
// showRowColHeaders), written into the sheet's first view. An OpenDocument spreadsheet holds the headings once for
// the whole document (LibreOffice's view setting HasColumnRowHeaders): there they change on every sheet.

// "view.show" is declared with the text sessions' own handler (core/sheet/text.ts), which keeps it in the session alone.

export interface ShowRequest {
	readonly gridLines?: boolean
	readonly headings?: boolean
}

export async function showView(
	document: XlsxDocument,
	sheet: SheetId,
	request: ShowRequest,
	changes: { layout(sheet: SheetId): void }
): Promise<SheetHandled> {
	const { gridLines, headings } = request
	const everySheet = headings !== undefined && document.workbook.format === "ods"

	if (document.model(sheet) === null || document.entry(sheet)?.kind !== "worksheet")
		return { refused: { reason: "unsupported", detail: "sheet" } }

	// Every sheet read first, so none read later keeps the source's headers.
	if (everySheet) {
		await document.readyAllSheets()

		if (!document.allReady) return { refused: { reason: "structureLocked", detail: "unreadSheet" } }
	}

	const model = document.model(sheet)

	if (model === null) return { refused: { reason: "unsupported", detail: "sheet" } }

	const edits: { readonly sheet: SheetId; readonly model: XlsxSheetModel; readonly view: XlsxSheetView }[] = []
	const edit = (id: SheetId, target: XlsxSheetModel, withGrid: boolean): void => {
		const before = target.view
		const view: XlsxSheetView = {
			...before,
			...(withGrid && gridLines !== undefined && { gridLines }),
			...(headings !== undefined && { headings })
		}

		if (view.gridLines !== before.gridLines || view.headings !== before.headings) edits.push({ sheet: id, model: target, view })
	}

	edit(sheet, model, true)

	if (everySheet)
		for (const entry of document.workbook.sheets) {
			const other = entry.id === sheet || entry.kind !== "worksheet" ? null : document.model(entry.id)

			if (other !== null) edit(entry.id, other, false)
		}

	if (edits.length === 0) return null

	const workbook = document.workbook
	const apply = (): (() => void)[] => edits.map(({ model: target, view }) => setSheetView(workbook, target, view))
	let restores = apply()

	for (const { sheet: id } of edits) changes.layout(id)

	return {
		bytes: 128 * edits.length,
		undo: sink => {
			for (let i = restores.length - 1; i >= 0; i--) restores[i]?.()
			for (const { sheet: id } of edits) sink.layout(id)
		},
		redo: sink => {
			restores = apply()
			for (const { sheet: id } of edits) sink.layout(id)
		}
	}
}

export const showViewFeature = defineSheetFeature<XlsxDocument>({
	id: "showView",
	commands: {
		"view.show": {
			info: { write: true },
			run: (context, command) => showView(context.doc, command.sheet, command, context.changes)
		}
	}
})
