import type { CSSProperties } from "react"
import {
	cellStyleNameProblem,
	type SheetBorderLine,
	type SheetCellStyleEntry,
	type SheetCellStyleGroup,
	type SheetRenderStyle
} from "@filen/office/core/sheet"
import { legibleColor } from "@/features/office/lib/legibleColor"
import { cssColor } from "@/features/spreadsheet/tabs/sheetTabs.logic"
import type { PreviewKey } from "@/lib/i18n"

// The Cell Styles gallery and the Styles pane: the sections styles go in, a style's look as a swatch shows it, and
// the name a new style may take.

// Excel's gallery sections, in its order.
export const CELL_STYLE_GROUPS: readonly { readonly group: SheetCellStyleGroup; readonly key: PreviewKey }[] = [
	{ group: "custom", key: "previewSheetCellStylesGroupCustom" },
	{ group: "goodBadNeutral", key: "previewSheetCellStylesGroupGoodBadNeutral" },
	{ group: "dataModel", key: "previewSheetCellStylesGroupDataModel" },
	{ group: "titles", key: "previewSheetCellStylesGroupTitles" },
	{ group: "themed", key: "previewSheetCellStylesGroupThemed" },
	{ group: "number", key: "previewSheetCellStylesGroupNumber" }
]

// The styles by section, sections without any left out.
export function groupedStyles(
	styles: readonly SheetCellStyleEntry[]
): { readonly group: SheetCellStyleGroup; readonly key: PreviewKey; readonly styles: readonly SheetCellStyleEntry[] }[] {
	return CELL_STYLE_GROUPS.map(section => ({ ...section, styles: styles.filter(style => style.group === section.group) })).filter(
		section => section.styles.length > 0
	)
}

export function filterStyles(styles: readonly SheetCellStyleEntry[], query: string): readonly SheetCellStyleEntry[] {
	const wanted = query.trim().toLowerCase()

	return wanted === "" ? styles : styles.filter(style => style.name.toLowerCase().includes(wanted))
}

// An automatic (black) line follows the grid's: the app's text colour, black on a fill.
function borderCss(line: SheetBorderLine | undefined, filled: boolean): string | undefined {
	if (line === undefined) {
		return undefined
	}

	const width = line.style === "thick" ? 3 : line.style === "medium" || line.style === "double" ? 2 : 1
	const kind = line.style === "double" ? "double" : line.style.includes("dash") ? "dashed" : line.style === "dotted" ? "dotted" : "solid"

	return `${String(line.style === "double" ? 3 : width)}px ${kind} ${line.color === 0 && !filled ? "var(--foreground)" : cssColor(line.color)}`
}

// How a swatch shows a style: its font's weight, slant, lines and colour, its fill and borders, its size bounded
// so a title stays a swatch. The file's font family is not put into CSS. On a fill the text is as in the grid
// (automatic: black); without one it is on the app's surface.
export function styleSwatchCss(look: SheetRenderStyle): CSSProperties {
	const lines = [look.underline === undefined ? "" : "underline", look.strike === true ? "line-through" : ""].filter(line => line !== "")
	const filled = look.fill !== undefined || look.pattern !== undefined

	return {
		fontWeight: look.bold === true ? 700 : 400,
		fontStyle: look.italic === true ? "italic" : "normal",
		fontSize: `${String(Math.min(16, Math.max(11, look.size ?? 11)))}px`,
		textDecorationLine: lines.length === 0 ? "none" : lines.join(" "),
		...(filled ? { color: cssColor(look.color ?? 0) } : look.color !== undefined && { color: legibleColor(cssColor(look.color)) }),
		...(look.fill !== undefined && { backgroundColor: cssColor(look.fill) }),
		...(look.pattern !== undefined && { backgroundColor: cssColor(look.pattern.background) }),
		...(look.top !== undefined && { borderTop: borderCss(look.top, filled) }),
		...(look.right !== undefined && { borderRight: borderCss(look.right, filled) }),
		...(look.bottom !== undefined && { borderBottom: borderCss(look.bottom, filled) }),
		...(look.left !== undefined && { borderLeft: borderCss(look.left, filled) })
	}
}

function nameKey(name: string): string {
	return name.trim().toLowerCase()
}

// Why a new style may not take the name (null when it may): what the workbook refuses (none, too long, a character
// it cannot hold), or another style's, `unlisted` being the names the list leaves out.
export function styleNameProblem(
	name: string,
	styles: readonly SheetCellStyleEntry[],
	unlisted: readonly string[] = []
): "empty" | "tooLong" | "unwritable" | "taken" | null {
	const problem = cellStyleNameProblem(name)

	if (problem !== null) {
		return problem
	}

	const key = nameKey(name)

	return styles.some(style => nameKey(style.name) === key) || unlisted.some(other => nameKey(other) === key) ? "taken" : null
}

// Excel's suggestion for a new style: "Style 1", the first number no style has.
export function newStyleName(
	styles: readonly SheetCellStyleEntry[],
	label: (number: number) => string,
	unlisted: readonly string[] = []
): string {
	for (let number = 1; ; number++) {
		const name = label(number)

		if (styleNameProblem(name, styles, unlisted) === null) {
			return name
		}
	}
}

// Normal is what every cell without a format shows: it is applied, never redefined.
export function redefinable(style: SheetCellStyleEntry): boolean {
	return style.builtinId !== 0
}
