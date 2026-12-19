import { MAX_TWIPS, type DocxEditorCommand, type DocxRowHeightRule, type DocxTableContext } from "@filen/office/core/docx/edit"
import { fromTwips, toTwips, type DocxLengthUnit } from "@/features/preview/components/docxEditor.logic"

// The Table Properties dialog (the Table tab's Properties…): the selected rows' height and breaking, the table's
// default cell margins and the selected cells' own. Lengths are edited as text in the locale's unit; what changed is
// sent as commands.

export interface DocxTablePropertiesForm {
	readonly rule: DocxRowHeightRule
	readonly height: string
	readonly rowBreaks: boolean
	readonly top: string
	readonly bottom: string
	readonly left: string
	readonly right: string
	// The selected cells take the table's margins (no w:tcMar of their own).
	readonly cellSame: boolean
	readonly cell: Readonly<Record<MarginSide, string>>
}

export const TABLE_MARGIN_SIDES = ["top", "bottom", "left", "right"] as const

type MarginSide = (typeof TABLE_MARGIN_SIDES)[number]
type Margins = Readonly<Record<MarginSide, number>>

function marginTexts(margins: Margins, unit: DocxLengthUnit): Record<MarginSide, string> {
	return {
		top: String(fromTwips(margins.top, unit)),
		bottom: String(fromTwips(margins.bottom, unit)),
		left: String(fromTwips(margins.left, unit)),
		right: String(fromTwips(margins.right, unit))
	}
}

export function tablePropertiesForm(table: DocxTableContext, unit: DocxLengthUnit): DocxTablePropertiesForm {
	return {
		rule: table.rowHeightRule,
		height: table.rowHeightRule === "auto" ? "" : String(fromTwips(table.rowHeight, unit)),
		rowBreaks: table.rowBreaks,
		...marginTexts(table.cellMargins, unit),
		cellSame: table.ownMargins === null,
		cell: marginTexts(table.ownMargins ?? table.cellMargins, unit)
	}
}

// A length the dialog takes (twips, 0 to Word's 22 inches), or NaN; `positive`: more than 0.
function lengthOf(text: string, unit: DocxLengthUnit, positive: boolean): number {
	const twips = toTwips(text, unit)

	return Number.isNaN(twips) || twips < (positive ? 1 : 0) || twips > MAX_TWIPS ? Number.NaN : twips
}

// The margins the form's fields give, each kept at its exact twips while typed again as shown (the fields round
// them); null while one is not valid.
function marginsOf(texts: Readonly<Record<MarginSide, string>>, before: Margins, unit: DocxLengthUnit): Margins | null {
	const out: Record<MarginSide, number> = { top: 0, bottom: 0, left: 0, right: 0 }

	for (const side of TABLE_MARGIN_SIDES) {
		const twips = lengthOf(texts[side], unit, false)

		if (Number.isNaN(twips)) return null

		out[side] = String(fromTwips(before[side], unit)) === texts[side].trim() ? before[side] : twips
	}

	return out
}

const sameMargins = (a: Margins, b: Margins): boolean => TABLE_MARGIN_SIDES.every(side => a[side] === b[side])

// The commands the form sends against what the table had (`table`): none for what is as it was; null while a
// length is not valid.
export function tablePropertiesCommands(
	table: DocxTableContext,
	form: DocxTablePropertiesForm,
	unit: DocxLengthUnit
): DocxEditorCommand[] | null {
	const out: DocxEditorCommand[] = []

	if (form.rule === "auto") {
		if (table.rowHeightRule !== "auto") out.push({ type: "table.row.height", twips: 0, rule: "auto" })
	} else {
		const typed = lengthOf(form.height, unit, true)

		if (Number.isNaN(typed)) return null

		// Typed again as shown, the height keeps its exact twips (the field rounds them).
		const twips =
			table.rowHeightRule !== "auto" && String(fromTwips(table.rowHeight, unit)) === form.height.trim() ? table.rowHeight : typed

		if (twips !== table.rowHeight || form.rule !== table.rowHeightRule) out.push({ type: "table.row.height", twips, rule: form.rule })
	}

	if (form.rowBreaks !== table.rowBreaks) out.push({ type: "table.row.allowBreak", allow: form.rowBreaks })

	const before = table.cellMargins
	const next = marginsOf(form, before, unit)

	if (next === null) return null
	if (!sameMargins(next, before)) out.push({ type: "table.cellMargins", ...next })

	if (form.cellSame) {
		if (table.ownMargins !== null) out.push({ type: "table.cell.margins", margins: null })
	} else {
		const own = table.ownMargins ?? before
		const cell = marginsOf(form.cell, own, unit)

		if (cell === null) return null
		if (table.ownMargins === null || !sameMargins(cell, own)) out.push({ type: "table.cell.margins", margins: cell })
	}

	return out
}
