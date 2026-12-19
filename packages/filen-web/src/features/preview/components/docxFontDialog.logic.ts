import {
	DOCX_FONT_EXCLUSIVE,
	MAX_FONT_POSITION,
	MAX_FONT_SCALE,
	type DocxEditorCommand,
	type DocxFontFlag,
	type DocxFontProperties,
	type DocxTextColor,
	type DocxUnderlineStyle,
	type DocxValuesSnapshot,
	type FormatState
} from "@filen/office/core/docx/edit"
import { single } from "@/features/preview/components/docxEditor.logic"

// Word's Font dialog (Writer's Character dialog) as a form: underline style and colour, the effects, and the
// advanced character spacing, scale, position and kerning. Only what the user changed is applied, so a property
// the selection holds several values of stays as it is unless set.

export type DocxFontDialogFlag = DocxFontFlag | "superscript" | "subscript"

export const DOCX_FONT_DIALOG_FLAGS: readonly DocxFontDialogFlag[] = [
	"strike",
	"doubleStrike",
	"superscript",
	"subscript",
	"smallCaps",
	"caps",
	"hidden",
	"outline",
	"shadow",
	"emboss",
	"imprint"
]

export type DocxFontSpacingKind = "normal" | "expanded" | "condensed"
export type DocxFontPositionKind = "normal" | "raised" | "lowered"

export interface DocxFontForm {
	// "" where the selection holds several.
	readonly underline: DocxUnderlineStyle | ""
	// "auto", "RRGGBB", a theme colour's swatch key ("theme:accent1/tint:153"), or "" where the selection holds several.
	readonly underlineColor: string
	// The underline colour shown: "auto" or "RRGGBB", "" where the selection holds several.
	readonly underlineColorRgb: string
	// The colour picked in the dialog (a theme colour is known only by it).
	readonly underlineColorPick?: DocxTextColor
	readonly flags: Readonly<Record<DocxFontDialogFlag, boolean | "mixed">>
	// Percent, as typed.
	readonly scale: string
	readonly spacing: DocxFontSpacingKind | ""
	// Points, as typed.
	readonly spacingBy: string
	readonly position: DocxFontPositionKind | ""
	readonly positionBy: string
	readonly kerning: boolean | "mixed"
	// Points, as typed.
	readonly kernFrom: string
}

// Word's largest character spacing and the font sizes it kerns from, in points.
const MAX_SPACING_POINTS = 1584
const MAX_KERN_POINTS = 1638

function flag(value: FormatState | null | undefined): boolean | "mixed" {
	return value === "on" ? true : value === "mixed" ? "mixed" : false
}

function points(halfPoints: number): string {
	return String(halfPoints / 2)
}

export function fontForm(values: DocxValuesSnapshot, strike: FormatState | undefined): DocxFontForm {
	const vertAlign = values.vertAlign
	const spacing = values.charSpacing
	const position = values.position
	const kerning = values.kerning
	const size = single(values.size)

	return {
		underline: single(values.underline as DocxUnderlineStyle | "mixed" | null) ?? "",
		underlineColor: single(values.underlineColor) ?? "",
		underlineColorRgb: single(values.underlineColorRgb) ?? "",
		flags: {
			strike: flag(strike),
			doubleStrike: flag(values.doubleStrike),
			superscript: vertAlign === "mixed" ? "mixed" : vertAlign === "superscript",
			subscript: vertAlign === "mixed" ? "mixed" : vertAlign === "subscript",
			smallCaps: flag(values.smallCaps),
			caps: flag(values.allCaps),
			hidden: flag(values.hidden),
			outline: flag(values.outline),
			shadow: flag(values.shadow),
			emboss: flag(values.emboss),
			imprint: flag(values.imprint)
		},
		scale: typeof values.scale === "number" ? String(values.scale) : "",
		spacing: typeof spacing === "number" ? (spacing > 0 ? "expanded" : spacing < 0 ? "condensed" : "normal") : "",
		spacingBy: typeof spacing === "number" && spacing !== 0 ? String(Math.abs(spacing) / 20) : "",
		position: typeof position === "number" ? (position > 0 ? "raised" : position < 0 ? "lowered" : "normal") : "",
		positionBy: typeof position === "number" && position !== 0 ? points(Math.abs(position)) : "",
		kerning: kerning === "mixed" ? "mixed" : typeof kerning === "number" && kerning > 0,
		kernFrom: typeof kerning === "number" && kerning > 0 ? points(kerning) : points(size ?? 2)
	}
}

// The form with `name` switched: a flag turned on turns off the ones Word allows only one of with it.
export function withFlag(form: DocxFontForm, name: DocxFontDialogFlag, on: boolean): DocxFontForm {
	const flags: Record<DocxFontDialogFlag, boolean | "mixed"> = { ...form.flags, [name]: on }

	if (on) {
		const others: readonly DocxFontDialogFlag[] =
			name === "superscript" ? ["subscript"] : name === "subscript" ? ["superscript"] : DOCX_FONT_EXCLUSIVE[name]

		for (const other of others) flags[other] = false
	}

	return { ...form, flags }
}

// A number typed with either decimal separator; NaN for anything else (nothing typed included).
function typed(text: string): number {
	const trimmed = text.trim()

	return trimmed === "" ? Number.NaN : Number(trimmed.replace(",", "."))
}

// What the form sets that differs from `initial`; null when it is invalid or sets nothing.
export function fontProperties(initial: DocxFontForm, form: DocxFontForm): DocxFontProperties | null {
	const out: { -readonly [K in keyof DocxFontProperties]: DocxFontProperties[K] } = {}

	if (form.underline !== "" && (form.underline !== initial.underline || form.underlineColor !== initial.underlineColor))
		out.underline = form.underline
	if (form.underline !== "none" && form.underlineColor !== "" && form.underlineColor !== initial.underlineColor)
		out.underlineColor =
			form.underlineColorPick ?? (form.underlineColor === "auto" ? { kind: "auto" } : { kind: "rgb", value: form.underlineColor })

	for (const name of DOCX_FONT_DIALOG_FLAGS) {
		const value = form.flags[name]

		if (value === "mixed" || value === initial.flags[name] || name === "superscript" || name === "subscript") continue

		out[name] = value
	}

	if (form.flags.superscript !== initial.flags.superscript || form.flags.subscript !== initial.flags.subscript)
		out.vertAlign = form.flags.superscript === true ? "superscript" : form.flags.subscript === true ? "subscript" : "baseline"

	if (form.scale !== initial.scale) {
		const scale = typed(form.scale)

		if (!Number.isInteger(scale) || scale < 1 || scale > MAX_FONT_SCALE) return null

		out.scale = scale
	}

	if (form.spacing !== initial.spacing || form.spacingBy !== initial.spacingBy) {
		if (form.spacing === "") return null

		const by = form.spacing === "normal" ? 0 : typed(form.spacingBy)

		if (!Number.isFinite(by) || by < 0 || by > MAX_SPACING_POINTS) return null

		out.spacing = Math.round(by * 20) * (form.spacing === "condensed" ? -1 : 1)
	}

	if (form.position !== initial.position || form.positionBy !== initial.positionBy) {
		if (form.position === "") return null

		const by = form.position === "normal" ? 0 : typed(form.positionBy)

		if (!Number.isFinite(by) || by < 0 || Math.round(by * 2) > MAX_FONT_POSITION) return null

		out.position = Math.round(by * 2) * (form.position === "lowered" ? -1 : 1)
	}

	if (form.kerning !== "mixed" && (form.kerning !== initial.kerning || (form.kerning && form.kernFrom !== initial.kernFrom))) {
		const from = form.kerning ? typed(form.kernFrom) : 0

		if (!Number.isFinite(from) || from < 0 || from > MAX_KERN_POINTS || (form.kerning && Math.round(from * 2) < 1)) return null

		out.kern = Math.round(from * 2)
	}

	return Object.keys(out).length === 0 ? null : out
}

export function fontCommand(initial: DocxFontForm, form: DocxFontForm): DocxEditorCommand | null {
	const properties = fontProperties(initial, form)

	return properties === null ? null : { type: "font.set", ...properties }
}
