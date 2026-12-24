import { useSyncExternalStore } from "react"
import { useTranslation } from "react-i18next"
import {
	parseStyleDefinition,
	type DocxAlignment,
	type DocxEditorCommand,
	type DocxEditorSnapshot,
	type DocxLineSpacingRule,
	type DocxStyleDefinition,
	type DocxStyleKind
} from "@filen/office/core/docx/edit"
import { docxStyleList, type DocxStyleEntry, type DocxStyleValues, type PagedEditor } from "@filen/office/core/docx/paged"
import { single, styleLabel, pointsOf, pointsToTwips, type StyleLabel } from "@/features/preview/components/docxEditor.logic"
import { parseFontSize } from "@/features/preview/components/docxFormatControls.logic"

// The Styles gallery and pane over the document's styles (docxStyleList), and the New Style / Modify Style dialog's
// fields as typed.

// A style's name as shown: its own, or the app's for a built-in style the document does not define yet.
export function styleEntryLabel(entry: DocxStyleEntry, builtIn: (label: StyleLabel) => string): string {
	return entry.name ?? builtIn(styleLabel(entry.builtIn ?? "normal"))
}

// The name of the selection's paragraph style when no entry is it: a built-in style by the app's name for it.
export function paragraphStyleLabel(
	paragraph: DocxEditorSnapshot["paragraph"] | undefined,
	builtIn: (label: StyleLabel) => string
): string {
	const style = paragraph?.style

	if (style === undefined || style === null || style === "mixed") {
		return ""
	}

	return style === "custom" ? (paragraph?.styleName ?? "") : builtIn(styleLabel(style))
}

// A stable key for an entry (a built-in style the document lacks has no id yet).
export function styleEntryKey(entry: DocxStyleEntry): string {
	return entry.id ?? `builtin:${entry.builtIn ?? ""}`
}

// The command a picker sends for an entry.
export function applyStyleCommand(entry: DocxStyleEntry): DocxEditorCommand | undefined {
	if (entry.id !== null) {
		return { type: "style.apply", styleId: entry.id }
	}

	return entry.builtIn === null ? undefined : { type: "style.set", style: entry.builtIn }
}

// Whether an entry is the style of the selection: its paragraph style, or the character style at the caret.
export function styleEntryCurrent(entry: DocxStyleEntry, paragraph: DocxEditorSnapshot["paragraph"] | undefined): boolean {
	if (paragraph === undefined || entry.id === null) {
		return false
	}

	return entry.kind === "character" ? paragraph.characterStyleId === entry.id : paragraph.styleId === entry.id
}

// The gallery: quick styles the document's protection leaves usable, and the selection's own style when it is no
// quick one (so the picker shows it).
export function galleryEntries(
	entries: readonly DocxStyleEntry[],
	paragraph: DocxEditorSnapshot["paragraph"] | undefined
): DocxStyleEntry[] {
	return entries.filter(entry => (entry.quick && !entry.locked) || (entry.kind === "paragraph" && styleEntryCurrent(entry, paragraph)))
}

// The pane's list filtered by what is typed (case-insensitive, anywhere in the name).
export function filterStyleEntries(
	entries: readonly DocxStyleEntry[],
	query: string,
	label: (entry: DocxStyleEntry) => string
): readonly DocxStyleEntry[] {
	const needle = query.trim().toLocaleLowerCase()

	return needle === "" ? entries : entries.filter(entry => label(entry).toLocaleLowerCase().includes(needle))
}

// ---- New Style / Modify Style -------------------------------------------------------------------------------

export interface DocxStyleForm {
	readonly name: string
	readonly kind: DocxStyleKind
	// Style ids; "" for none.
	readonly basedOn: string
	readonly next: string
	readonly font: string
	// Points, as typed.
	readonly size: string
	readonly bold: boolean
	readonly italic: boolean
	readonly underline: boolean
	readonly strike: boolean
	// "RRGGBB", "" for automatic.
	readonly color: string
	readonly align: DocxAlignment | ""
	// Points, as typed.
	readonly before: string
	readonly after: string
	readonly rule: DocxLineSpacingRule
	// Lines for a multiple, else points.
	readonly at: string
}

function sizeText(halfPoints: number): string {
	return String(halfPoints / 2)
}

function lineText(rule: DocxLineSpacingRule, value: number): string {
	return rule === "auto" ? String(Math.round((value / 240) * 100) / 100) : String(pointsOf(value))
}

// What a style defines, as the dialog shows it.
export function styleFormOf(values: DocxStyleValues): DocxStyleForm {
	return {
		name: values.name,
		kind: values.kind,
		basedOn: values.basedOn ?? "",
		next: values.next ?? "",
		font: values.font,
		size: sizeText(values.size),
		bold: values.bold,
		italic: values.italic,
		underline: values.underline,
		strike: values.strike,
		color: values.color ?? "",
		align: values.align ?? "",
		before: String(pointsOf(values.spaceBefore)),
		after: String(pointsOf(values.spaceAfter)),
		rule: values.lineSpacing.rule,
		at: lineText(values.lineSpacing.rule, values.lineSpacing.value)
	}
}

// Word's New Style from the selection: what the selection shows (where it is one value), based on its paragraph
// style (`base`, its definition as the dialog shows it).
export function newStyleForm(base: DocxStyleForm, snapshot: DocxEditorSnapshot | undefined, name: string): DocxStyleForm {
	if (snapshot === undefined) {
		return { ...base, name, next: "" }
	}

	const values = snapshot.values
	const font = single(values.font)
	const size = single(values.size)
	const color = single(values.colorRgb)
	const spacing = single(values.spacing)
	const line = single(values.lineSpacing)
	const align = single(snapshot.paragraph.align)
	const on = (state: "on" | "off" | "mixed", fallback: boolean): boolean => (state === "mixed" ? fallback : state === "on")

	return {
		...base,
		name,
		basedOn: snapshot.paragraph.styleId ?? base.basedOn,
		next: "",
		font: font ?? base.font,
		size: size === undefined ? base.size : sizeText(size),
		bold: on(snapshot.formats.bold, base.bold),
		italic: on(snapshot.formats.italic, base.italic),
		underline: on(snapshot.formats.underline, base.underline),
		strike: on(snapshot.formats.strike, base.strike),
		color: color === undefined ? base.color : color === "auto" ? "" : color,
		align: align === undefined || align === "other" ? base.align : align,
		before: spacing === undefined ? base.before : String(pointsOf(spacing.before)),
		after: spacing === undefined ? base.after : String(pointsOf(spacing.after)),
		rule: line?.rule ?? base.rule,
		at: line === undefined ? base.at : lineText(line.rule, line.value)
	}
}

// The definition the dialog's fields give: what changed from `initial` (modifying), or for a new style (`creating`)
// what differs from the style it is based on (`initial`: that style's values, null for none), as Word stores only
// what differs so later changes to the base reach it. Null when a field holds no valid value (the command parser's
// bounds are the dialog's).
export function styleDefinitionOf(initial: DocxStyleForm | null, form: DocxStyleForm, creating = false): DocxStyleDefinition | null {
	const changed = (key: keyof DocxStyleForm): boolean => initial === null || initial[key] !== form[key]
	const out: Record<string, unknown> = {}

	if (!creating && changed("name")) {
		out["name"] = form.name.trim()
	}

	if (creating) {
		// A new character style based on none is based on the default character style (the command's default).
		if (form.basedOn !== "" || form.kind === "paragraph") {
			out["basedOn"] = form.basedOn === "" ? null : form.basedOn
		}
	} else if (changed("basedOn")) {
		out["basedOn"] = form.basedOn === "" ? null : form.basedOn
	}

	if (form.kind === "paragraph" && (creating ? form.next !== "" : changed("next"))) {
		out["next"] = form.next === "" ? null : form.next
	}

	if (changed("font")) {
		const font = form.font.trim()

		if (font !== "" || !creating) {
			out["font"] = font === "" ? null : font
		}
	}

	if (changed("size")) {
		const size = parseFontSize(form.size)

		if (size === null) {
			return null
		}

		out["size"] = size
	}

	for (const key of ["bold", "italic", "underline", "strike"] as const) {
		if (changed(key)) {
			out[key] = form[key]
		}
	}

	// Automatic is a colour of its own, not the base's or the document defaults'.
	if (changed("color")) {
		out["color"] = form.color === "" ? "auto" : form.color
	}

	if (form.kind === "paragraph") {
		if (changed("align") && (form.align !== "" || !creating)) {
			out["align"] = form.align === "" ? null : form.align
		}

		for (const [key, field] of [
			["spaceBefore", "before"],
			["spaceAfter", "after"]
		] as const) {
			if (changed(field)) {
				const twips = pointsToTwips(form[field])

				if (Number.isNaN(twips) || twips < 0) {
					return null
				}

				out[key] = twips
			}
		}

		if (changed("rule") || changed("at")) {
			const amount = Number(form.at.trim().replace(",", "."))
			const value = form.rule === "auto" ? Math.round(amount * 240) : Math.round(amount * 20)

			if (form.at.trim() === "" || !Number.isFinite(amount)) {
				return null
			}

			out["lineSpacing"] = { rule: form.rule, value }
		}
	}

	return parseStyleDefinition(out) ?? null
}

// The command the dialog sends: a new style (`base`: the values of the style it is based on, null for none), or
// the changes to the one it modifies (none when nothing changed).
export function styleDialogCommand(
	modifying: string | null,
	initial: DocxStyleForm,
	form: DocxStyleForm,
	base: DocxStyleForm | null = null
): DocxEditorCommand | null | undefined {
	const definition = modifying === null ? styleDefinitionOf(base, form, true) : styleDefinitionOf(initial, form)

	if (definition === null) {
		return null
	}

	if (modifying === null) {
		const name = form.name.trim()

		return name === "" ? null : { type: "style.create", kind: form.kind, name, definition }
	}

	return Object.keys(definition).length === 0 ? undefined : { type: "style.modify", styleId: modifying, definition }
}

// A name for a new style the document leaves free (`free`): Word's Style1, Style2, ...
export function newStyleName(make: (number: number) => string, free: (name: string) => boolean): string {
	for (let number = 1; ; number++) {
		const name = make(number)

		if (free(name)) {
			return name
		}
	}
}

// Word's Update Style to Match Selection: the style takes what the selection shows (where it is one value).
export function matchSelectionCommand(values: DocxStyleValues, snapshot: DocxEditorSnapshot): DocxEditorCommand | undefined {
	const initial = styleFormOf(values)
	const form = newStyleForm(initial, snapshot, initial.name)
	const definition = styleDefinitionOf(initial, { ...form, basedOn: initial.basedOn, next: initial.next })

	return definition === null || Object.keys(definition).length === 0
		? undefined
		: { type: "style.modify", styleId: values.id, definition }
}

// ---- hooks ------------------------------------------------------------------------------------------------

// The document's styles as the editor holds them now: the same list while the definitions are (docxStyleList), read
// again when the editor says its document-level state changed.
export function useDocxStyleList(editor: PagedEditor | undefined): readonly DocxStyleEntry[] {
	return useSyncExternalStore(
		listener => (editor === undefined ? () => undefined : editor.subscribe(listener)),
		() => (editor === undefined ? NO_ENTRIES : docxStyleList(editor).entries)
	)
}

const NO_ENTRIES: readonly DocxStyleEntry[] = []

// Names styles as the pickers show them.
function useBuiltInLabel(): (label: StyleLabel) => string {
	const { t } = useTranslation("preview")

	return label => (label.key === "previewDocxStyleHeading" ? t(label.key, { level: label.level }) : t(label.key))
}

export function useStyleEntryLabel(): (entry: DocxStyleEntry) => string {
	const builtIn = useBuiltInLabel()

	return entry => styleEntryLabel(entry, builtIn)
}

// The selection's paragraph style named (paragraphStyleLabel).
export function useParagraphStyleLabel(): (paragraph: DocxEditorSnapshot["paragraph"] | undefined) => string {
	const builtIn = useBuiltInLabel()

	return paragraph => paragraphStyleLabel(paragraph, builtIn)
}
