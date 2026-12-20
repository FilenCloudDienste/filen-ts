import { bytesSource, type ByteSource } from "../opc/io"
import { xlsbToXlsx } from "../xls/xlsb"
import { openXlsx, sheetOpenFailure, XlsxReadError } from "../xlsx/read/index"
import { workbookReadLimits } from "../xlsx/read/limits"
import { XlsxDocument } from "../xlsx/edit/document"
import { hasMacros } from "../macros/types"
import { readBlock } from "../xlsx/edit/block"
import { clearCells, setArrayFormula, setCells, setTypedCells, typedCellRefusals } from "../xlsx/edit/cells"
import { copyCells, pasteCells, pastedText, sheetCellsText } from "../xlsx/edit/clipboard"
import { pasteSpecial } from "../xlsx/edit/pasteSpecial"
import { applyFormat } from "../xlsx/edit/format"
import { notesFeature } from "../xlsx/comments/feature"
import { linksFeature } from "../xlsx/hyperlinks/feature"
import { threadsFeature } from "../xlsx/threaded/feature"
import { filterFeature, visibleSelection } from "../xlsx/edit/filter"
import { formattingFeature } from "../xlsx/edit/formatFeature"
import { cellStylesFeature } from "../xlsx/edit/cellStyles"
import { fitSample, resizeAxis } from "../xlsx/edit/resize"
import { sortFeature } from "../xlsx/edit/sort"
import { dataToolsFeature } from "../xlsx/edit/dataTools"
import { dataSummaryFeature } from "../xlsx/edit/dataSummary"
import { whatIfFeature } from "../xlsx/edit/whatIf"
import { subtotalFeature } from "../xlsx/edit/subtotal"
import { tablesFeature } from "../xlsx/edit/tables"
import { addSheet, moveAxis, renameSheet } from "../xlsx/edit/structure-basic"
import { STRUCTURE_FEATURES } from "../xlsx/edit/structure-features"
import type { SheetEvent, SheetOpenFailure, SheetOpened, SheetSessionOptions } from "./protocol"
import { axisMoveOrder, moveAxisSpans } from "./axisSpans"
import { conditionalFormattingFeature } from "./cf/xlsx"
import { sparklinesFeature } from "./sparkline/xlsx"
import { xlsxClipboardHtmlFeature } from "./clipboard/xlsx"
import { dataValidationFeature } from "./dv/xlsx"
import { xlsxFillFeature } from "./fill/xlsx"
import { xlsxFindFeature } from "./find/xlsx"
import { xlsxAutoSumFeature } from "./functions/autoSumXlsx"
import { xlsxAuditFeature } from "./audit/xlsx"
import { xlsxAutoCompleteFeature } from "./autoComplete/xlsx"
import { xlsxNavigateFeature } from "./navigate/xlsx"
import { xlsxSelectionStatsFeature } from "./stats/xlsx"
import { xlsxPrintFeature } from "./print/xlsx"
import { digitWidthFeature } from "../xlsx/edit/digitWidth"
import { namesFeature } from "../xlsx/edit/names"
import { externalLinksFeature } from "../xlsx/edit/externalLinks"
import { calculationFeature } from "../xlsx/edit/calculation"
import { chartsFeature } from "../xlsx/charts/feature"
import { pivotFeature } from "../xlsx/pivot/feature"
import { slicersFeature } from "../xlsx/slicers/feature"
import { slicerInsertFeature } from "../xlsx/slicers/insert"
import { drawingsFeature } from "../xlsx/drawings/feature"
import { formControlsFeature } from "../xlsx/controls/feature"
import { saveAsFormatFeature } from "../ods/convert/feature"
import { parseCellInput } from "./input/cellInput"
import { defineSheetFeature, sheetRegistry, type SheetFeature } from "./registry"
import { RenderStyleTable, SheetSession, sessionFeature } from "./session"

// The xlsx session's own features (cells, formats, sizes, rows and columns, sheets, the clipboard) and the open
// that puts a session together. Later features join the list in their own modules.

export const cellsFeature = defineSheetFeature<XlsxDocument>({
	id: "cells",
	commands: {
		"cells.set": {
			info: { write: true },
			run: (context, command) =>
				setCells(context.doc, command.sheet, { ...command.cells, typed: true }, context.changes, undefined, context.slicing)
		},
		"cells.values": {
			info: { write: true },
			run: (context, command) => setTypedCells(context.doc, command.sheet, command.cells, context.changes, context.slicing)
		},
		"cells.array": {
			info: { write: true },
			run: (context, command) =>
				setArrayFormula(context.doc, command.sheet, command.range, command.entry, context.changes, context.slicing)
		},
		"cells.clear": {
			info: { write: true },
			run: async (context, command) =>
				clearCells(
					context.doc,
					command.sheet,
					await visibleSelection(context.doc, command.sheet, command.ranges),
					command.what,
					context.changes,
					context.slicing
				)
		}
	},
	queries: {
		"cells.block": { run: (context, request) => readBlock(context.doc, request) },
		"cells.refusals": { run: (context, request) => typedCellRefusals(context.doc, request.sheet, request.cells, context.slicing) },
		macroProject: {
			run: async context => {
				const own = context.doc.macroPackage
				const opc = context.doc.workbook.opc

				// A package held in memory (an OpenDocument workbook's) is no file a project reads from.
				if (own === undefined && (!hasMacros(context.doc.macroFacts()) || !opc.hasArchive)) return null

				const source = own ?? opc.zip.source
				const bytes = await source.read(0, source.size)

				// The caller's own copy, which it may hand on (transfer): a read may be a view of the package itself.
				return { bytes: bytes.slice() }
			}
		},
		codeNames: {
			run: async context => {
				const names: { sheet: number; codeName: string }[] = []

				for (const summary of context.doc.sheets()) {
					try {
						if (!context.doc.isReady(summary.id)) await context.doc.ready(summary.id, context.slicing, context.signal)
					} catch (error) {
						// A sheet that does not read has no module to name; an aborted read answers nothing.
						if (context.signal?.aborted === true) throw error

						continue
					}

					const codeName = context.doc.model(summary.id)?.codeName

					if (codeName !== undefined) names.push({ sheet: summary.id, codeName })
				}

				return names
			}
		},
		formulaPreview: {
			run: (context, request) => {
				const parsed = parseCellInput(request.formula)

				return parsed.type === "formula"
					? context.doc.previewFormula(request.sheet, parsed.formula, context.slicing, context.signal)
					: { refused: "formula" }
			}
		}
	}
})

export const formatFeature = defineSheetFeature<XlsxDocument>({
	id: "format",
	commands: {
		"format.apply": {
			info: { write: true, protection: "formatCells" },
			run: async (context, command) =>
				applyFormat(
					context.doc,
					command.sheet,
					await visibleSelection(context.doc, command.sheet, command.ranges),
					command.patch,
					context.changes,
					context.slicing
				)
		}
	}
})

export const axisFeature = defineSheetFeature<XlsxDocument>({
	id: "axis",
	commands: {
		"axis.insert": {
			info: { write: true },
			run: (context, command) =>
				moveAxisSpans(axisMoveOrder(command), context.changes, span =>
					moveAxis(context.doc, command.sheet, command.axis, "insert", span.at, span.count, context.changes, context.slicing)
				)
		},
		"axis.delete": {
			info: { write: true },
			run: (context, command) =>
				moveAxisSpans(axisMoveOrder(command), context.changes, span =>
					moveAxis(context.doc, command.sheet, command.axis, "delete", span.at, span.count, context.changes, context.slicing)
				)
		},
		"axis.resize": {
			info: { write: true },
			run: (context, command) => {
				const refusal = context.doc.protects(command.sheet, command.axis === "rows" ? "formatRows" : "formatColumns")

				return refusal !== null
					? { refused: refusal }
					: resizeAxis(context.doc, command.sheet, command.axis, command.indices, command.sizes, context.changes)
			}
		}
	},
	queries: {
		fitSample: { run: (context, request) => fitSample(context.doc, request.sheet, request.axis, request.index, request.limit) }
	}
})

export const sheetsFeature = defineSheetFeature<XlsxDocument>({
	id: "sheets",
	commands: {
		"sheet.add": {
			info: { write: true, structure: true },
			run: (context, command) => addSheet(context.doc, command.name, command.index, context.changes, context.slicing)
		},
		"sheet.rename": {
			info: { write: true, structure: true },
			run: (context, command) => renameSheet(context.doc, command.sheet, command.name, context.changes, context.slicing)
		}
	}
})

export const clipboardFeature = defineSheetFeature<XlsxDocument>({
	id: "clipboard",
	commands: {
		"clipboard.paste": {
			info: { write: true },
			run: (context, command) =>
				command.special === undefined
					? pasteCells(
							context.doc,
							command.sheet,
							command.at,
							pastedText(context.doc, command.clip, command.text),
							command.clip,
							context.changes,
							context.slicing,
							command.values === true,
							command.target
						)
					: pasteSpecial(
							context.doc,
							command.sheet,
							command.at,
							pastedText(context.doc, command.clip, command.text),
							command.clip,
							command.special,
							context.changes,
							context.slicing,
							command.target
						)
		}
	},
	queries: {
		copy: { run: (context, request) => copyCells(context.doc, request.sheet, request.range, request.cut, request.text !== false) },
		text: { run: (context, request) => sheetCellsText(context.doc, request.sheet, request.range, request.maxChars) }
	}
})

export const XLSX_FEATURES: readonly SheetFeature<XlsxDocument>[] = [
	cellsFeature,
	formatFeature,
	formattingFeature,
	cellStylesFeature,
	axisFeature,
	sheetsFeature,
	clipboardFeature,
	...STRUCTURE_FEATURES,
	xlsxFindFeature,
	xlsxNavigateFeature,
	xlsxSelectionStatsFeature,
	xlsxAutoSumFeature,
	xlsxAuditFeature,
	xlsxAutoCompleteFeature,
	xlsxPrintFeature,
	digitWidthFeature,
	namesFeature,
	externalLinksFeature,
	calculationFeature,
	drawingsFeature,
	formControlsFeature,
	chartsFeature,
	xlsxFillFeature,
	xlsxClipboardHtmlFeature,
	notesFeature,
	threadsFeature,
	linksFeature,
	sortFeature,
	dataToolsFeature,
	subtotalFeature,
	dataSummaryFeature,
	whatIfFeature,
	filterFeature,
	tablesFeature,
	dataValidationFeature,
	pivotFeature,
	slicersFeature,
	slicerInsertFeature,
	sparklinesFeature,
	saveAsFormatFeature,
	// Last: a rule's look goes over what the features before it gave the cell.
	conditionalFormattingFeature
]

export type XlsxSessionOpen =
	| ({ readonly kind: "opened" } & SheetOpened & { readonly session: SheetSession<XlsxDocument> })
	| { readonly kind: "failed"; readonly reason: SheetOpenFailure; readonly message: string }
	| { readonly kind: "aborted" }

// An Excel binary workbook (.xlsb) opens from its conversion to an .xlsx, view-only as a legacy workbook does, with what
// the conversion left out; the conversion is held to the session's cell budget.
async function openBinaryWorkbook(
	source: ByteSource,
	options: SheetSessionOptions,
	onEvent: (event: SheetEvent) => void,
	features: readonly SheetFeature<XlsxDocument>[]
): Promise<XlsxSessionOpen> {
	let converted

	try {
		converted = await xlsbToXlsx(source, {
			...(options.maxCells !== undefined && { maxTotalCells: options.maxCells }),
			...(options.signal !== undefined && { signal: options.signal })
		})
	} catch (error) {
		if (options.signal?.aborted === true) return { kind: "aborted" }

		const reason = error instanceof XlsxReadError && error.code === "tooLarge" ? "tooLarge" : "malformed"

		return { kind: "failed", reason, message: error instanceof Error ? error.message : String(error) }
	}

	if (options.signal?.aborted === true) return { kind: "aborted" }

	return openXlsxSession(
		bytesSource(converted.xlsx),
		{
			...options,
			kind: "xlsb",
			legacyLosses: converted.lossy,
			legacyMacroFacts: converted.macroFacts,
			// The conversion keeps no project: a decrypted original is the only copy of it the page can read.
			...(options.encryption !== undefined && hasMacros(converted.macroFacts) && { macroPackage: source })
		},
		onEvent,
		features
	)
}

// Opens an xlsx (or its decrypted package) as a session: the package read, the active sheet parsed, the rest in
// idle slices. `features` adds to the base list.
export async function openXlsxSession(
	source: ByteSource,
	options: SheetSessionOptions,
	onEvent: (event: SheetEvent) => void,
	features: readonly SheetFeature<XlsxDocument>[] = []
): Promise<XlsxSessionOpen> {
	const opened = await openXlsx(source, {
		...(options.maxCells !== undefined && { readLimits: workbookReadLimits(options.maxCells) }),
		...(options.slicing !== undefined && { slicing: options.slicing }),
		...(options.signal !== undefined && { signal: options.signal })
	})

	if (!opened.ok) {
		if (opened.reason === "aborted") return { kind: "aborted" }
		if (opened.binary === true) return openBinaryWorkbook(source, options, onEvent, features)

		return {
			kind: "failed",
			reason: opened.reason === "encrypted" || opened.reason === "legacyBinary" ? "unsupported" : sheetOpenFailure(opened.reason),
			message: opened.message
		}
	}

	const styles = new RenderStyleTable()
	const document = new XlsxDocument(opened.workbook, styles, {
		kind: options.kind,
		...(options.settings !== undefined && { settings: options.settings }),
		...(options.writeUnlocked !== undefined && { writeUnlocked: options.writeUnlocked }),
		...(options.editSigned !== undefined && { editSigned: options.editSigned }),
		...(options.encryption !== undefined && { encryption: options.encryption }),
		...(options.legacyLosses !== undefined && { legacyLosses: options.legacyLosses }),
		...(options.macroPackage !== undefined && { macroPackage: options.macroPackage })
	})
	const session = new SheetSession(
		document,
		styles,
		{ features: own => sheetRegistry([...XLSX_FEATURES, ...features, sessionFeature(own)]) },
		options,
		onEvent
	)

	try {
		const info = await session.start(options.signal)

		return { kind: "opened", session, info }
	} catch (error) {
		session.close()

		if (error instanceof XlsxReadError) {
			if (error.code === "aborted") return { kind: "aborted" }

			return { kind: "failed", reason: error.code === "tooLarge" ? "tooLarge" : "malformed", message: error.message }
		}

		throw error
	}
}
