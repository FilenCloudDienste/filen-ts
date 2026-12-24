import type { SheetCommand, SheetId, SheetProtectedAction, SheetRgb, SheetSummary } from "@filen/office/core/sheet"
import type { SheetGridModel } from "@filen/office/react/sheet"
import type { PreviewKey } from "@/lib/i18n"

// Excel's standard colours, in its palette's order (the theme's own colours depend on the file's theme).
export const TAB_COLORS: readonly { readonly rgb: SheetRgb; readonly key: PreviewKey }[] = [
	{ rgb: 0xc00000, key: "previewSheetColorDarkRed" },
	{ rgb: 0xff0000, key: "previewSheetColorRed" },
	{ rgb: 0xffc000, key: "previewSheetColorOrange" },
	{ rgb: 0xffff00, key: "previewSheetColorYellow" },
	{ rgb: 0x92d050, key: "previewSheetColorLightGreen" },
	{ rgb: 0x00b050, key: "previewSheetColorGreen" },
	{ rgb: 0x00b0f0, key: "previewSheetColorLightBlue" },
	{ rgb: 0x0070c0, key: "previewSheetColorBlue" },
	{ rgb: 0x002060, key: "previewSheetColorDarkBlue" },
	{ rgb: 0x7030a0, key: "previewSheetColorPurple" }
]

export function cssColor(rgb: SheetRgb): string {
	return `#${(rgb & 0xffffff).toString(16).padStart(6, "0")}`
}

// The actions of Excel's "Protect Sheet" dialog, in its order.
export const PROTECT_ACTIONS: readonly { readonly action: SheetProtectedAction; readonly key: PreviewKey }[] = [
	{ action: "selectLockedCells", key: "previewSheetAllowSelectLockedCells" },
	{ action: "selectUnlockedCells", key: "previewSheetAllowSelectUnlockedCells" },
	{ action: "formatCells", key: "previewSheetAllowFormatCells" },
	{ action: "formatColumns", key: "previewSheetAllowFormatColumns" },
	{ action: "formatRows", key: "previewSheetAllowFormatRows" },
	{ action: "insertColumns", key: "previewSheetAllowInsertColumns" },
	{ action: "insertRows", key: "previewSheetAllowInsertRows" },
	{ action: "insertHyperlinks", key: "previewSheetAllowInsertHyperlinks" },
	{ action: "deleteColumns", key: "previewSheetAllowDeleteColumns" },
	{ action: "deleteRows", key: "previewSheetAllowDeleteRows" },
	{ action: "sort", key: "previewSheetAllowSort" },
	{ action: "autoFilter", key: "previewSheetAllowAutoFilter" },
	{ action: "pivotTables", key: "previewSheetAllowPivotTables" },
	{ action: "objects", key: "previewSheetAllowObjects" },
	{ action: "scenarios", key: "previewSheetAllowScenarios" }
]

// Where "Move left" ("Move right") puts a sheet: past the next visible sheet that way (hidden ones in between are
// stepped over, as their tabs are not shown). Null at the end.
export function moveTarget(sheets: readonly SheetSummary[], sheet: SheetId, direction: -1 | 1): number | null {
	const index = sheets.findIndex(entry => entry.id === sheet)

	if (index < 0) {
		return null
	}

	for (let k = index + direction; k >= 0 && k < sheets.length; k += direction) {
		if (sheets[k]?.state === "visible") {
			return k
		}
	}

	return null
}

// The visible sheet shown once `sheet` is hidden or gone: the next one, else the one before.
export function nextShown(sheets: readonly SheetSummary[], sheet: SheetId): SheetId | null {
	const index = sheets.findIndex(entry => entry.id === sheet)

	for (let k = index + 1; k < sheets.length; k++) {
		if (sheets[k]?.state === "visible") {
			return sheets[k]?.id ?? null
		}
	}

	for (let k = index - 1; k >= 0; k--) {
		if (sheets[k]?.state === "visible") {
			return sheets[k]?.id ?? null
		}
	}

	return null
}

// A sheet a command added: the one in `after` that `before` lacks.
export function addedSheet(before: readonly SheetSummary[], after: readonly SheetSummary[] | undefined): SheetId | null {
	if (after === undefined) {
		return null
	}

	const known = new Set(before.map(entry => entry.id))

	return after.find(entry => !known.has(entry.id))?.id ?? null
}

// Runs a command that adds a sheet (insert, duplicate), and shows the sheet it added. A refusal is the model's
// refusal handler's to say.
export function addSheetAndShow(model: SheetGridModel, command: SheetCommand): Promise<void> {
	const before = model.getSnapshot().sheets

	void model.intent()

	return model.command(command).then(
		result => {
			const added = result.ok ? addedSheet(before, result.change.sheets) : null

			if (added !== null) {
				model.setSheet(added)
			}
		},
		() => undefined
	)
}

// Shift+F11 (Excel's Insert Sheet): a new worksheet in front of the active one, shown. The index counts hidden sheets.
export function insertSheetBefore(model: SheetGridModel, name: string): Promise<void> {
	const { sheets, sheet } = model.getSnapshot()
	const index = sheets.findIndex(entry => entry.id === sheet)

	return addSheetAndShow(model, index < 0 ? { type: "sheet.add", name } : { type: "sheet.add", name, index })
}

// How far the tab bar scrolls to show all of a tab, both as laid out now: 0 when it does. A tab wider than the bar
// shows its start.
export function revealDelta(bar: { left: number; right: number }, tab: { left: number; right: number }): number {
	if (tab.left < bar.left) {
		return tab.left - bar.left
	}

	return tab.right > bar.right ? Math.min(tab.right - bar.right, tab.left - bar.left) : 0
}

// Where a tab dragged over the bar would land: before or after the tab `sheet`.
export interface TabDrop {
	readonly sheet: SheetId
	readonly after: boolean
}

// Whether two landing points are one: both none, or the same side of the same tab.
export function sameDrop(a: TabDrop | null, b: TabDrop | null): boolean {
	if (a === null || b === null) return a === b

	return a.sheet === b.sheet && a.after === b.after
}

// Where a tab dropped on `over` goes (before it, or after it when `after`): the position in the sheet order, hidden
// sheets counted, the dropped sheet still in its place.
export function dropPoint(sheets: readonly SheetSummary[], over: SheetId, after: boolean): number | null {
	const index = sheets.findIndex(entry => entry.id === over)

	return index < 0 ? null : after ? index + 1 : index
}

// The command a tab dragged to `point` (dropPoint) runs: the sheet moved there, or a copy of it put there (Ctrl-drag,
// Option-drag on a Mac). Null when the sheet would stay where it is.
export function dropCommand(sheets: readonly SheetSummary[], sheet: SheetId, point: number, copy: boolean): SheetCommand | null {
	const from = sheets.findIndex(entry => entry.id === sheet)

	if (from < 0 || point < 0 || point > sheets.length) {
		return null
	}

	if (copy) {
		return { type: "sheet.duplicate", sheet, index: point }
	}

	// Its place in the order once taken out of where it was.
	const to = point > from ? point - 1 : point

	return to === from ? null : { type: "sheet.move", sheet, to }
}

// The sheets a click on `clicked` groups with the one shown: Shift takes every visible sheet between them, Ctrl
// (Command on a Mac) adds or takes out the one clicked (never the one shown), as Excel's and Calc's tabs do.
export function clickedGroup(
	shown: readonly SheetSummary[],
	group: readonly SheetId[],
	active: SheetId,
	clicked: SheetId,
	mode: "range" | "toggle"
): SheetId[] {
	if (mode === "range") {
		const a = shown.findIndex(entry => entry.id === active)
		const b = shown.findIndex(entry => entry.id === clicked)

		if (a < 0 || b < 0) {
			return [...group]
		}

		return shown.slice(Math.min(a, b), Math.max(a, b) + 1).map(entry => entry.id)
	}

	const current = group.length > 0 ? group : [active]

	if (clicked === active) {
		return [...current]
	}

	return current.includes(clicked) ? current.filter(id => id !== clicked) : [...current, clicked]
}
