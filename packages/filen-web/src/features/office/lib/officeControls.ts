import type { DocxTextColor } from "@filen/office/core/docx/edit"
import type { TFunction } from "i18next"
import type { PreviewKey } from "@/lib/i18n"

// What the office editors' controls share (the DOCX editor and the spreadsheet toolbar), in a module that reaches no
// editor code.

// Keeps focus where it was (the document): a pressed toolbar or chip button never takes it.
export function keepFocus(event: { preventDefault: () => void }): void {
	event.preventDefault()
}

// What a colour swatch is called: a colour's name, with how much lighter or darker a theme variation is.
export interface DocxSwatchLabel {
	readonly name: PreviewKey
	readonly tone?: { readonly lighter: boolean; readonly percent: number }
}

export interface DocxSwatch {
	// The colour as the snapshot's values name it ("RRGGBB", "theme:accent1/tint:153"): the chosen one is marked.
	readonly key: string
	// What it shows, "RRGGBB".
	readonly rgb: string
	readonly label: DocxSwatchLabel
	readonly color: DocxTextColor
}

// Word's standard colours (Excel offers the same).
export const STANDARD_SWATCHES: readonly DocxSwatch[] = (
	[
		["C00000", "previewOfficeColorDarkRed"],
		["FF0000", "previewOfficeColorRed"],
		["FFC000", "previewOfficeColorOrange"],
		["FFFF00", "previewOfficeColorYellow"],
		["92D050", "previewOfficeColorLightGreen"],
		["00B050", "previewOfficeColorGreen"],
		["00B0F0", "previewOfficeColorLightBlue"],
		["0070C0", "previewOfficeColorBlue"],
		["002060", "previewOfficeColorDarkBlue"],
		["7030A0", "previewOfficeColorPurple"]
	] as const
).map(([rgb, name]) => ({ key: rgb, rgb, label: { name }, color: { kind: "rgb", value: rgb } }))

// Word's and PowerPoint's Shape Outline > Weight, in points.
export const OUTLINE_WEIGHTS: readonly number[] = [0.25, 0.5, 0.75, 1, 1.5, 2.25, 3, 4.5, 6]

// A swatch's accessible name: its colour, and how much lighter or darker a theme variation is.
export function swatchName(t: TFunction<"preview">, label: DocxSwatchLabel): string {
	const name = t(label.name)

	if (label.tone === undefined) {
		return name
	}

	return t(label.tone.lighter ? "previewOfficeColorLighter" : "previewOfficeColorDarker", {
		color: name,
		percent: label.tone.percent
	})
}
