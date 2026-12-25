import type { SheetSlicerItem } from "@filen/office/core/sheet"

// Slicers in the sheet view: which items a click selects (Excel's rules).

export interface SlicerClick {
	// Ctrl/Cmd held, or the slicer's Multi-Select on: the item is added or taken away.
	readonly toggle: boolean
	// Shift held: the items from the anchor to this one.
	readonly range: boolean
}

// The keys selected after a click on `key` (null: every item, the filter cleared). A click selects that item alone and
// Shift those listed between, also when that is every item listed: the slicer may hide others (`unlisted`). Toggling
// keeps the hidden ones as they are and never leaves none selected (the last one stays), as Excel's slicers do.
export function slicerSelection(
	items: readonly SheetSlicerItem[],
	key: string,
	click: SlicerClick,
	anchor: string | null,
	unlisted: readonly SheetSlicerItem[] = []
): readonly string[] | null {
	if (click.range && anchor !== null) {
		const from = items.findIndex(item => item.key === anchor)
		const to = items.findIndex(item => item.key === key)

		if (from >= 0 && to >= 0) {
			return items.slice(Math.min(from, to), Math.max(from, to) + 1).map(item => item.key)
		}
	}

	if (!click.toggle) return [key]

	const selected = [...items, ...unlisted].filter(item => item.selected).map(item => item.key)
	const next = selected.includes(key) ? selected.filter(entry => entry !== key) : [...selected, key]

	if (next.length === 0) return selected

	return next.length === items.length + unlisted.length ? null : next
}
