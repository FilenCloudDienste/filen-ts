import { readXls, writeXlsx } from "hucre/xlsx"
import {
	XlsReadError,
	XlsxReadError,
	legacyWorkbookMacroFacts,
	xlsToXlsx as biff8ToXlsx,
	type XlsConversion
} from "@filen/office/core/xlsx"

// hucre's .xls reader raises its cell limit as a plain ParseError; only the message tells it from damage.
const CELL_LIMIT = /^Sheet spans \d+ cells, over the \d+ limit\./

// An .xls as an .xlsx, with what the copy leaves out. Worker-side. A BIFF8 workbook (Excel 97 and later) is read by
// the office reader: values, formulas, formats, sizes, names, notes and hyperlinks. One of an earlier BIFF version
// (Excel 5.0/95) goes through hucre's reader, which keeps its sheets' values and merges alone. A workbook past
// `maxTotalCells` throws an XlsxReadError "tooLarge", as an .xlsx past it does.
export async function xlsToXlsx(bytes: Uint8Array, maxTotalCells?: number): Promise<XlsConversion> {
	try {
		return await biff8ToXlsx(bytes, maxTotalCells === undefined ? {} : { maxTotalCells })
	} catch (error) {
		if (!(error instanceof XlsReadError && error.code === "version")) throw error
	}

	const workbook = await readXls(bytes, maxTotalCells === undefined ? {} : { maxTotalCells }).catch((error: unknown) => {
		throw error instanceof Error && error.name === "ParseError" && CELL_LIMIT.test(error.message)
			? new XlsxReadError("tooLarge", error.message)
			: error
	})

	const xlsx = await writeXlsx({
		sheets: workbook.sheets.map(sheet => ({
			name: sheet.name,
			rows: sheet.rows,
			...(sheet.cells === undefined ? {} : { cells: sheet.cells }),
			...(sheet.merges === undefined ? {} : { merges: sheet.merges })
		}))
	})

	return { xlsx, lossy: [{ kind: "valuesOnly", count: 1, sheets: [] }], macroFacts: await legacyWorkbookMacroFacts(bytes) }
}
