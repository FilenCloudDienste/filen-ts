import {
	MAX_TABLE_COLUMNS,
	type DocxEditorCommand,
	type DocxTableContext,
	type DocxTableSeparator,
	type DocxTableSortKind
} from "@filen/office/core/docx/edit"

// The Table tab's Sort, Formula and Convert dialogs, and Insert > Table's Convert Text to Table: their forms and the
// commands they send.

export interface DocxTableSortForm {
	readonly column: number
	readonly kind: DocxTableSortKind
	readonly descending: boolean
	readonly header: boolean
}

// By the selection's first column, as text, ascending; the first row a header when it repeats as one.
export function tableSortForm(table: DocxTableContext): DocxTableSortForm {
	return { column: Math.min(table.fromColumn, Math.max(0, table.columns - 1)), kind: "text", descending: false, header: table.headerRow }
}

export function tableSortCommand(form: DocxTableSortForm): DocxEditorCommand {
	return { type: "table.sort", ...form }
}

export const SEPARATOR_CHOICES = ["tab", "comma", "semicolon", "paragraph", "other"] as const

export type DocxSeparatorChoice = (typeof SEPARATOR_CHOICES)[number]

export interface DocxTableConvertForm {
	readonly separator: DocxSeparatorChoice
	// The separator "other" stands for.
	readonly char: string
	// Converting paragraphs a cell each: the cells of a row.
	readonly columns: string
}

export const TABLE_CONVERT_FORM: DocxTableConvertForm = { separator: "tab", char: "", columns: "2" }

// The command a convert dialog sends, or null while what it holds is no separator (or column count).
export function tableConvertCommand(toText: boolean, form: DocxTableConvertForm): DocxEditorCommand | null {
	let separator: DocxTableSeparator

	if (form.separator === "other") {
		const char = form.char.trim()

		// One character: a single code point, not a space.
		const point = char.codePointAt(0)

		if (point === undefined || String.fromCodePoint(point) !== char) return null

		separator = { char }
	} else {
		separator = form.separator
	}

	if (toText) return { type: "table.toText", separator }
	if (form.separator !== "paragraph") return { type: "table.fromText", separator }

	const columns = Number(form.columns.trim())

	return Number.isInteger(columns) && columns >= 1 && columns <= MAX_TABLE_COLUMNS ? { type: "table.fromText", separator, columns } : null
}

// The number formats Word's Formula dialog offers (its \# pictures); "" for none.
export const FORMULA_FORMATS = ["", "0", "0.00", "#,##0", "#,##0.00", "0%", "0.00%", "$#,##0.00;($#,##0.00)"] as const

// The formats with the separators of a document whose decimal symbol is `decimal` (w:decimalSymbol), as its Word
// writes them.
export function formulaFormats(decimal: string | undefined): readonly string[] {
	return decimal === "," ? FORMULA_FORMATS.map(format => format.replace(/[.,]/g, char => (char === "." ? "," : "."))) : FORMULA_FORMATS
}

// Word's first suggestion: the cells above when there are any, else those to the left.
export function suggestedFormula(table: DocxTableContext): string {
	return table.fromRow > 0 ? "=SUM(ABOVE)" : "=SUM(LEFT)"
}

// The formula field's code, or null when the formula does not start with "=" or the code would not fit a field.
export function formulaInstruction(formula: string, format: string): string | null {
	const text = formula.trim()

	if (!text.startsWith("=") || text.length < 2) return null

	const code = format === "" ? ` ${text} ` : ` ${text} \\# "${format}" `

	return code.length > 255 ? null : code
}
