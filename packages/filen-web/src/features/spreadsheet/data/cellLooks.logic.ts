import type { SheetCellIcon, SheetCellLooks, SheetRgb, SheetSortBy } from "@filen/office/core/sheet"

// What the Sort by color and Filter by color menus and the Sort dialog's colour and icon levels offer from the colours
// and icons a column's cells show, and the labels of the custom lists a level orders by.

// A colour or icon a column's cells show, as a sort key orders on it.
export type LookPick = Exclude<SheetSortBy, { kind: "list" }>

export interface OfferedLooks {
	readonly fills: readonly (SheetRgb | null)[]
	readonly fonts: readonly (SheetRgb | null)[]
	readonly icons: readonly SheetCellIcon[]
}

const NOTHING: OfferedLooks = { fills: [], fonts: [], icons: [] }

// As Excel's menus: the fill and font colours only when the cells show more than one, the icons when any shows one.
export function offeredLooks(looks: SheetCellLooks | null | undefined): OfferedLooks {
	if (looks === null || looks === undefined) return NOTHING

	return {
		fills: looks.fills.length > 1 ? looks.fills : [],
		fonts: looks.fonts.length > 1 ? looks.fonts : [],
		icons: looks.icons
	}
}

export function anyOffered(looks: OfferedLooks): boolean {
	return looks.fills.length > 0 || looks.fonts.length > 0 || looks.icons.length > 0
}

// Every look a Sort dialog level can order on, by its kind: what the cells show, whichever count.
export function looksOfKind(looks: SheetCellLooks | null, kind: LookPick["kind"]): LookPick[] {
	if (looks === null) return []

	switch (kind) {
		case "cellColor":
		case "fontColor":
			return (kind === "cellColor" ? looks.fills : looks.fonts).map(color => ({ kind, color }))
		case "icon":
			return looks.icons.map(icon => ({ kind: "icon", iconSet: icon.iconSet, iconId: icon.iconId }))
	}
}

// A look as one string: a select's value.
export function lookValue(look: LookPick): string {
	return look.kind === "icon"
		? `icon:${look.iconSet}:${String(look.iconId)}`
		: `${look.kind}:${look.color === null ? "none" : String(look.color)}`
}

export function hexColor(rgb: SheetRgb): string {
	return `#${rgb.toString(16).padStart(6, "0")}`
}

// A custom list as an order option names it: its first items, then an ellipsis.
export function listLabel(items: readonly string[], reversed: boolean, shown = 4): string {
	const ordered = reversed ? [...items].reverse() : items
	const head = ordered.slice(0, shown).join(", ")

	return ordered.length > shown ? `${head}, …` : head
}
