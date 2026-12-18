import type { GridView, SheetGridSnapshot } from "@filen/office/react/sheet"
import type { GridFields } from "@/features/spreadsheet/hooks/useGridFields"
import { canFreezePanes, freezePane, viewOrigin, type FreezeCell, type FreezeTarget } from "@/features/spreadsheet/menus/structure.logic"

// What the structure menus run: the merge and freeze items (the toolbar's menus and the grid's share them).

export type MergeMode = "center" | "across" | "merge"

export const MERGE_ITEMS = [
	{ mode: "center", key: "previewSheetMergeCenter" },
	{ mode: "across", key: "previewSheetMergeAcross" },
	{ mode: "merge", key: "previewSheetMergeCells" }
] as const

// Whether the selection holds a merge to undo.
export function selectionHasMerge(grid: GridFields<"layout" | "selection">): boolean {
	const layout = grid.layout

	if (layout === null) {
		return false
	}

	return grid.model
		.merges(layout)
		.some(merge =>
			grid.selection.ranges.some(
				range =>
					range.startRow <= merge.endRow &&
					range.endRow >= merge.startRow &&
					range.startCol <= merge.endCol &&
					range.endCol >= merge.startCol
			)
		)
}

export const FREEZE_ITEMS = [
	{ target: "panes", key: "previewSheetFreezePanes" },
	{ target: "topRow", key: "previewSheetFreezeTopRow" },
	{ target: "firstColumn", key: "previewSheetFreezeFirstColumn" },
	{ target: "none", key: "previewSheetUnfreeze" }
] as const

// Freezes the active sheet's panes, from the first row and column `view` (the grid's view, as drawn) shows. A workbook
// writes them into the sheet's view (an edit, undone as one); a text file keeps them beside the file (useLocalPane,
// held by the grid's menu).
export function freezeTo(grid: GridFields<"selection" | "sheet">, target: FreezeTarget, view: GridView | null): void {
	const pane = freezePane(target, grid.selection.active, viewOrigin(view))

	// Panes at the view's first cell freeze nothing: the item leaves the panes as they are.
	if (target === "panes" && pane.rows === 0 && pane.cols === 0) {
		return
	}

	void grid.model.intent()
	void grid.model.command({ type: "view.freeze", sheet: grid.sheet, ...pane })
}

// `origin`: the view's first row and column (viewOrigin), as freezeTo would freeze from them.
export function freezeEnabled(grid: Pick<SheetGridSnapshot, "layout" | "selection">, target: FreezeTarget, origin: FreezeCell): boolean {
	const frozen = (grid.layout?.pane ?? null) !== null

	if (target === "none") {
		return frozen
	}

	// Freeze Panes is off while panes exist, as Excel swaps it for Unfreeze Panes: freezing again from a scrolled frozen
	// view would freeze every row above the active cell.
	return target !== "panes" || (!frozen && canFreezePanes(grid.selection.active, origin))
}
