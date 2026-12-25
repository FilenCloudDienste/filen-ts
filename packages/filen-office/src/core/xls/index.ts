import { CfbFile } from "../cfb/index"
import { NO_MACRO_FACTS, type MacroFacts } from "../macros/types"
import { isXlmAutoName, readXlmBiff } from "../macros/xlm"
import { SheetLossyReport, type SheetLossyFeature } from "../ods/convert/report"
import { bytesSource } from "../opc/index"
import { XlsxReadError } from "../xlsx/read/errors"
import { workbookReadLimits, type XlsxLimits } from "../xlsx/read/limits"
import { XlsReadError } from "./errors"
import { newSheet, readSheet, XlsReadState, type XlsSheet } from "./sheet"
import { readGlobals, type XlsGlobals } from "./workbook"
import { writeXlsxPackage } from "./write"

export { XlsReadError, type XlsReadErrorCode } from "./errors"

export interface XlsConversion {
	readonly xlsx: Uint8Array
	// What the copy leaves out, by kind.
	readonly lossy: readonly SheetLossyFeature[]
	// What macros the source workbook holds, for the macro notice: the copy keeps none of them.
	readonly macroFacts: MacroFacts
}

export interface XlsToXlsxOptions {
	// Cells (stored, blank ones with a format among them) across every sheet; past it an XlsxReadError "tooLarge".
	readonly maxTotalCells?: number
}

// An Excel 97–2003 workbook (BIFF8, [MS-XLS]) as an .xlsx: cell values and formulas (shared and array ones kept as
// such), number formats, fonts, fills, borders and alignment, column widths and row heights, merged cells, defined
// names, notes, hyperlinks, data tables, frozen panes and view settings, sheet and workbook protection and page setup.
// What it does not read (charts, pictures and other drawing objects, conditional formats, data validation, pivot
// tables, AutoFilter criteria, macros, links to other workbooks and the formulas that use them) is listed in `lossy`;
// such a formula keeps its cached value, a sheet whose substream is not where its BOUNDSHEET says is left empty. An
// earlier BIFF version throws an XlsReadError "version"; damaged globals throw what their reader raises.
export async function xlsToXlsx(file: Uint8Array, options: XlsToXlsxOptions = {}): Promise<XlsConversion> {
	const cfb = await CfbFile.open(bytesSource(file))
	const entry = cfb.entry("Workbook")

	if (entry?.kind !== "stream") {
		throw cfb.entry("Book")?.kind === "stream"
			? new XlsReadError("version", "an Excel 5.0/95 workbook (BIFF5)")
			: new XlsReadError("malformed", "no Workbook stream")
	}

	const stream = await cfb.read("Workbook")
	const globals = readGlobals(stream)
	const maxCells = options.maxTotalCells ?? Number.POSITIVE_INFINITY

	throwIfTooManySheets(globals.sheets.length, workbookReadLimits(maxCells))

	const losses = new SheetLossyReport(globals.sheets.map(sheet => sheet.name))

	const macroFacts = workbookMacroFacts(
		cfb.entry("_VBA_PROJECT_CUR") !== undefined,
		globals.sheets.some(sheet => sheet.kind === "macro") || globals.names.some(name => isXlmAutoName(name.name))
	)

	if (macroFacts.vba) losses.note("macros", undefined)

	losses.note("externalLink", undefined, globals.supBooks.filter(book => book.kind === "external").length)
	losses.note("definedName", undefined, lostNameCount(globals))

	for (const sheet of globals.sheets) {
		if (sheet.kind === "chart") losses.note("chart", sheet.name)
		else if (sheet.kind === "other") losses.note("other", sheet.name)
	}

	const state = new XlsReadState(globals, losses, maxCells)
	// The substreams read, by offset: a second sheet naming one is left empty, as no writer shares them.
	const claimed = new Set<number>()
	const sheets: XlsSheet[] = globals.sheets.map(bound => {
		if (bound.kind !== "worksheet" && bound.kind !== "macro") return newSheet(bound)

		if (claimed.has(bound.offset)) {
			losses.note("other", bound.name)

			return newSheet(bound)
		}

		claimed.add(bound.offset)

		return readSheet(stream, bound, state)
	})

	return { xlsx: await writeXlsxPackage({ globals, sheets, extraStrings: state.extraStrings }), lossy: losses.list(), macroFacts }
}

export function throwIfTooManySheets(count: number, limits: XlsxLimits): void {
	if (count > limits.maxSheets)
		throw new XlsxReadError("tooLarge", `The workbook holds ${String(count)} sheets, over the ${String(limits.maxSheets)} limit.`)
}

// The defined names the copy leaves out: those with no formula it can write. A "_xlfn." name is only what a call to a
// function newer than the file format points to; the formula names the function itself.
export function lostNameCount(globals: XlsGlobals): number {
	return globals.names.filter(name => name.formula === undefined && !/^_xlfn\./i.test(name.name)).length
}

export function workbookMacroFacts(vba: boolean, xlm: boolean): MacroFacts {
	return vba || xlm ? { ...NO_MACRO_FACTS, vba, xlm } : NO_MACRO_FACTS
}

// The macro facts of a .xls of any BIFF version, read apart from its cells (an Excel 5.0/95 workbook, which another
// reader converts): a _VBA_PROJECT_CUR storage, Excel 4.0 macro sheets and auto-run names. A workbook whose globals
// cannot be listed (damaged, encrypted) counts as holding Excel 4.0 macros, so the notice still shows.
export async function legacyWorkbookMacroFacts(file: Uint8Array): Promise<MacroFacts> {
	const cfb = await CfbFile.open(bytesSource(file))
	const xlm = await readXlmBiff(cfb)

	return workbookMacroFacts(cfb.entry("_VBA_PROJECT_CUR") !== undefined, xlm.kind !== "none")
}
