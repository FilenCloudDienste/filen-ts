import type { PdfWidgetOption, PdfWidgetType } from "./state"

// Authoring a form's fields (ISO 32000-1 §12.7): the kinds of field a form gets, the properties a field's dialog
// changes, and the rules both the page and the engine check (the engine refuses what breaks them).

export type PdfDesignFieldKind = Extract<PdfWidgetType, "text" | "checkbox" | "radio" | "combobox" | "listbox">

export const PDF_DESIGN_FIELD_KINDS: readonly PdfDesignFieldKind[] = ["text", "checkbox", "radio", "combobox", "listbox"]

export function isDesignFieldKind(value: unknown): value is PdfDesignFieldKind {
	return typeof value === "string" && (PDF_DESIGN_FIELD_KINDS as readonly string[]).includes(value)
}

// The longest partial field name, tooltip, export value and option text a field takes; the most options.
export const PDF_FIELD_NAME_MAX = 128
export const PDF_FIELD_TOOLTIP_MAX = 1000
export const PDF_FIELD_EXPORT_MAX = 128
export const PDF_FIELD_OPTION_MAX = 1000
export const PDF_FIELD_OPTIONS_MAX = 1000
// The largest /MaxLen a text field takes (0: no limit).
export const PDF_FIELD_MAX_LENGTH = 100_000

// The size a field is placed at by a click, in points, by kind.
export const PDF_FIELD_SIZES: Readonly<Record<PdfDesignFieldKind, { readonly width: number; readonly height: number }>> = {
	text: { width: 160, height: 22 },
	checkbox: { width: 14, height: 14 },
	radio: { width: 14, height: 14 },
	combobox: { width: 160, height: 22 },
	listbox: { width: 160, height: 66 }
}

// The base of a new field's name, numbered from 1 ("Text1", "Check Box2"), as form authoring tools name them.
const NAME_BASES: Readonly<Record<PdfDesignFieldKind, string>> = {
	text: "Text",
	checkbox: "Check Box",
	radio: "Group",
	combobox: "Dropdown",
	listbox: "List Box"
}

// A radio button's export value base ("Choice1").
export const PDF_RADIO_EXPORT_BASE = "Choice"

// The first `base<n>` (n from 1) not in `taken`.
export function numberedName(base: string, taken: ReadonlySet<string>): string {
	for (let number = 1; ; number++) {
		const name = `${base}${number}`

		if (!taken.has(name)) return name
	}
}

export function fieldNameBase(kind: PdfDesignFieldKind): string {
	return NAME_BASES[kind]
}

export function newFieldName(kind: PdfDesignFieldKind, taken: ReadonlySet<string>): string {
	return numberedName(NAME_BASES[kind], taken)
}

export type PdfFieldNameProblem = "empty" | "period" | "tooLong" | "taken"

// A partial field name's problem, or null: never empty, never a period (it separates a fully qualified name's parts,
// §12.7.3.2), at most PDF_FIELD_NAME_MAX characters.
export function fieldNameProblem(name: string): Exclude<PdfFieldNameProblem, "taken"> | null {
	if (name.trim().length === 0) return "empty"
	if (name.includes(".")) return "period"
	if (name.length > PDF_FIELD_NAME_MAX) return "tooLong"

	return null
}

export type PdfExportValueProblem = "empty" | "off" | "tooLong"

// A check box's or radio button's on state: a name, never "Off" (the off state's name, §12.7.4.2.3).
export function exportValueProblem(value: string): PdfExportValueProblem | null {
	if (value.length === 0) return "empty"
	if (value === "Off") return "off"
	if (value.length > PDF_FIELD_EXPORT_MAX) return "tooLong"

	return null
}

// What a field's properties change; absent: kept. Options, multiline and the like apply only to the kinds that have
// them (the engine refuses them on another).
export interface PdfFieldProperties {
	// The field's partial name (its last part).
	readonly name?: string
	// /TU, its accessible name; "" removes it.
	readonly tooltip?: string
	readonly required?: boolean
	readonly readOnly?: boolean
	// Text fields.
	readonly multiline?: boolean
	// Text fields; 0: no limit.
	readonly maxLength?: number
	// Dropdowns and list boxes.
	readonly options?: readonly PdfWidgetOption[]
	// A dropdown that takes text of its own.
	readonly editable?: boolean
	// A list box that takes several choices.
	readonly multiSelect?: boolean
	// A check box's or radio button's on state (this widget's).
	readonly exportValue?: string
}

// Options typed one per line: each line a label, its export value the one `previous` gave that label, else the label;
// blank lines and repeats dropped.
export function optionsFromLines(text: string, previous: readonly PdfWidgetOption[] = []): PdfWidgetOption[] {
	const labels = new Set<string>()
	const values = new Set<string>()
	const options: PdfWidgetOption[] = []

	for (const line of text.split(/\r\n?|\n/u)) {
		const label = line.trim()

		if (label.length === 0 || label.length > PDF_FIELD_OPTION_MAX || labels.has(label)) continue

		const value = previous.find(option => option.label === label)?.value ?? label

		if (values.has(value)) continue

		labels.add(label)
		values.add(value)
		options.push({ value, label })

		if (options.length >= PDF_FIELD_OPTIONS_MAX) break
	}

	return options
}
