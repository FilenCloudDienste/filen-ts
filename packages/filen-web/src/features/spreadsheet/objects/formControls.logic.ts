import type { SheetFormControl, SheetFormControlFormat, SheetFormControlKind } from "@filen/office/core/sheet"
import type { PreviewKey } from "@/lib/i18n"

// Form controls' names in the UI, the kinds the Insert ribbon offers, and what a Format Control dialog's fields send.

export const FORM_CONTROL_KEYS: Readonly<Record<SheetFormControlKind, PreviewKey>> = {
	checkBox: "previewSheetFormControlCheckBox",
	optionButton: "previewSheetFormControlOptionButton",
	dropDown: "previewSheetFormControlDropDown",
	listBox: "previewSheetFormControlListBox",
	spinner: "previewSheetFormControlSpinner",
	scrollBar: "previewSheetFormControlScrollBar",
	button: "previewSheetFormControlButton",
	groupBox: "previewSheetFormControlGroupBox",
	label: "previewSheetFormControlLabel",
	editBox: "previewSheetFormControlEditBox"
}

// The text a new control of each kind shows ({{n}}: the next number of its kind), for the kinds that show text.
export const FORM_CONTROL_NAME_KEYS: Partial<Readonly<Record<SheetFormControlKind, PreviewKey>>> = {
	checkBox: "previewSheetFormControlNameCheckBox",
	optionButton: "previewSheetFormControlNameOptionButton",
	button: "previewSheetFormControlNameButton",
	groupBox: "previewSheetFormControlNameGroupBox",
	label: "previewSheetFormControlNameLabel"
}

// Excel's Developer ▸ Insert ▸ Form Controls, in its order (an edit box belongs to dialog sheets only).
export const INSERTABLE_FORM_CONTROLS: readonly SheetFormControlKind[] = [
	"button",
	"dropDown",
	"checkBox",
	"spinner",
	"listBox",
	"optionButton",
	"groupBox",
	"label",
	"scrollBar"
]

// Kinds that are of use only once linked: their Format Control dialog opens as they are inserted.
export function opensFormatOnInsert(kind: SheetFormControlKind): boolean {
	return kind === "dropDown" || kind === "listBox" || kind === "spinner" || kind === "scrollBar"
}

export function holdsText(kind: SheetFormControlKind): boolean {
	return kind === "checkBox" || kind === "optionButton" || kind === "button" || kind === "groupBox" || kind === "label"
}

export interface FormControlFields {
	readonly text: string
	readonly link: string
	readonly range: string
	readonly lines: string
	readonly value: string
	readonly min: string
	readonly max: string
	readonly step: string
	readonly page: string
}

export function fieldsOf(control: SheetFormControl, value: number): FormControlFields {
	return {
		text: control.text,
		link: control.link ?? "",
		range: control.range ?? "",
		lines: String(control.lines),
		value: String(value),
		min: String(control.min),
		max: String(control.max),
		step: String(control.step),
		page: String(control.page)
	}
}

function integer(text: string): number | null {
	const value = Number(text.trim())

	return text.trim() !== "" && Number.isInteger(value) ? value : null
}

// What the dialog's fields change, and the state or value to set apart (formControl.set writes a linked cell); null
// when a number field does not read.
export function formatOf(
	control: SheetFormControl,
	before: FormControlFields,
	after: FormControlFields
): { readonly format: SheetFormControlFormat; readonly value: number | null } | null {
	const format: { -readonly [K in keyof SheetFormControlFormat]: SheetFormControlFormat[K] } = {}
	const kind = control.kind

	if (holdsText(kind) && after.text !== before.text) format.text = after.text
	if (kind !== "button" && kind !== "groupBox" && kind !== "label" && after.link.trim() !== before.link.trim())
		format.link = after.link.trim()
	if ((kind === "dropDown" || kind === "listBox") && after.range.trim() !== before.range.trim()) format.range = after.range.trim()

	const numbers: readonly (readonly ["lines" | "min" | "max" | "step" | "page", boolean])[] = [
		["lines", kind === "dropDown"],
		["min", kind === "spinner" || kind === "scrollBar"],
		["max", kind === "spinner" || kind === "scrollBar"],
		["step", kind === "spinner" || kind === "scrollBar"],
		["page", kind === "scrollBar"]
	]

	for (const [field, offered] of numbers) {
		if (!offered || after[field] === before[field]) continue

		const read = integer(after[field])

		if (read === null) return null

		format[field] = read
	}

	let value: number | null = null

	if (after.value !== before.value && kind !== "button" && kind !== "groupBox" && kind !== "label") {
		value = integer(after.value)

		if (value === null) return null
	}

	return { format, value }
}
