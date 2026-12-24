import { unwritableText } from "../numfmt/edit"
import type { SheetRenderStyle } from "../protocol"

// Named cell styles (ECMA-376 Part 1 §18.8.7 cellStyle): the workbook's own and Excel's built-in ones it does not
// hold yet, as the Cell Styles gallery groups them.

// Excel's gallery sections: Good, Bad and Neutral; Data and Model; Titles and Headings; Themed Cell Styles; Number
// Format; and Custom, the workbook's own.
export type SheetCellStyleGroup = "goodBadNeutral" | "dataModel" | "titles" | "themed" | "number" | "custom"

export interface SheetCellStyleEntry {
	// As the file names it (Excel writes built-in names in English and shows them in its own language).
	readonly name: string
	// The built-in style it is (§18.8.7 builtinId); absent for a style of the workbook's own.
	readonly builtinId?: number
	readonly group: SheetCellStyleGroup
	// How a cell of the style looks.
	readonly look: SheetRenderStyle
	// Its number format code ("General" when it has none).
	readonly numFmt: string
	// The workbook defines it (a built-in one is added on its first use).
	readonly defined: boolean
}

// The longest style name Excel takes.
export const SHEET_CELL_STYLE_NAME_MAX = 255

// Why a style may not take the name (null when it may): blank, longer than Excel takes, or holding a character
// XML cannot carry.
export function cellStyleNameProblem(name: string): "empty" | "tooLong" | "unwritable" | null {
	const trimmed = name.trim()

	if (trimmed === "") return "empty"
	if (trimmed.length > SHEET_CELL_STYLE_NAME_MAX) return "tooLong"

	return unwritableText(trimmed) ? "unwritable" : null
}

declare module "../protocol" {
	interface SheetCommandMap {
		// The cells take the named style (a built-in one the workbook lacks is added first): the parts the style sets
		// replace the cells' own, the rest stay. Unknown names are refused ("unsupported", detail "cellStyle").
		"cellStyle.apply": { readonly sheet: SheetId; readonly ranges: readonly SheetRange[]; readonly name: string }
		// Excel's New Cell Style and a style redefined by example: the style takes the format of the cell at
		// row/col. A name the workbook has is redefined, its cells following; a new name is added.
		"cellStyle.define": { readonly sheet: SheetId; readonly row: number; readonly col: number; readonly name: string }
	}

	interface SheetQueryMap {
		// Every style the gallery offers, in its order, and the style of the cell at row/col (null when it has none
		// the workbook names). `unlisted` are the names a new style cannot take although no entry has them: the
		// workbook's styles the gallery leaves out, and a built-in style's own name where the file calls it otherwise.
		// A caller holding `revision` gets both lists empty while they are as it has them.
		"cellStyle.list": {
			request: { readonly sheet: SheetId; readonly row: number; readonly col: number; readonly revision?: number }
			result: {
				readonly styles: readonly SheetCellStyleEntry[]
				readonly unlisted: readonly string[]
				readonly current: string | null
				readonly revision: number
			}
		}
	}
}
