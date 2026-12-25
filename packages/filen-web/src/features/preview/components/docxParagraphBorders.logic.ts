import {
	DOCX_PARAGRAPH_BORDER_SIDES,
	type DocxEditorCommand,
	type DocxParagraphBorder,
	type DocxParagraphBorderSide,
	type DocxParagraphBordersValue,
	type DocxValuesSnapshot
} from "@filen/office/core/docx/edit"
import type { PreviewKey } from "@/lib/i18n"

// Word's Borders ▾ for paragraphs: one side switched on or off, the box, every side and the lines between, or
// none. A side is drawn as Word's default border (a single ½ pt automatic line, 1 pt from the text above and
// below, 4 pt before and after it).

export type DocxBordersPreset = DocxParagraphBorderSide | "none" | "all" | "outside"

interface BordersPreset {
	readonly preset: DocxBordersPreset
	readonly label: PreviewKey
}

const BORDER_PRESETS: readonly BordersPreset[] = [
	{ preset: "bottom", label: "previewDocxBorderBottom" },
	{ preset: "top", label: "previewDocxBorderTop" },
	{ preset: "start", label: "previewDocxBorderStart" },
	{ preset: "end", label: "previewDocxBorderEnd" },
	{ preset: "none", label: "previewDocxBorderNone" },
	{ preset: "all", label: "previewDocxBorderAll" },
	{ preset: "outside", label: "previewDocxBorderOutside" },
	{ preset: "between", label: "previewDocxBorderInside" }
]

const HORIZONTAL: DocxParagraphBorder = { style: "single", size: 4, color: "auto", space: 1 }
const VERTICAL: DocxParagraphBorder = { style: "single", size: 4, color: "auto", space: 4 }

function defaultBorder(side: DocxParagraphBorderSide): DocxParagraphBorder {
	return side === "start" || side === "end" ? VERTICAL : HORIZONTAL
}

// The sides the selected paragraphs all show, or undefined while they differ or nothing is selected.
export function bordersShown(values: DocxValuesSnapshot | undefined): DocxParagraphBordersValue | undefined {
	const borders = values?.borders

	return borders === undefined || borders === null || borders === "mixed" ? undefined : borders
}

export function isSide(preset: DocxBordersPreset): preset is DocxParagraphBorderSide {
	return preset !== "none" && preset !== "all" && preset !== "outside"
}

// The menu's items: a side's only where the document's format holds a border there.
export function bordersPresets(held: readonly DocxParagraphBorderSide[] = DOCX_PARAGRAPH_BORDER_SIDES): readonly BordersPreset[] {
	return BORDER_PRESETS.filter(({ preset }) => !isSide(preset) || held.includes(preset))
}

// The command a preset runs: a side's item switches that side off where every paragraph has it, else on. All sets
// every side the document's format holds (`held`), none takes every one away.
export function bordersCommand(
	preset: DocxBordersPreset,
	shown: DocxParagraphBordersValue | undefined,
	held: readonly DocxParagraphBorderSide[] = DOCX_PARAGRAPH_BORDER_SIDES
): DocxEditorCommand {
	const sides: readonly DocxParagraphBorderSide[] = isSide(preset)
		? [preset]
		: preset === "outside"
			? ["top", "start", "bottom", "end"]
			: preset === "all"
				? held
				: DOCX_PARAGRAPH_BORDER_SIDES
	const off = preset === "none" || (isSide(preset) && shown?.[preset] === true)

	return { type: "paragraph.borders", ...Object.fromEntries(sides.map(side => [side, off ? null : defaultBorder(side)])) }
}
