import type { SheetFilterCriteria, SheetRange } from "@filen/office/core/sheet"
import type { SheetGridModel } from "@filen/office/react/sheet"
import type { DialogOperator, FilterKind } from "@/features/spreadsheet/data/sortFilter.logic"
import { createModelStore } from "@/features/spreadsheet/lib/modelStore"

// What the sort and filter UI has open on a grid, shared by what opens it (a header's button, the toolbar's menu,
// the grid's menu, the shortcuts) and the extension that renders it: the filter menu of a header, the custom sort
// dialog, a condition dialog or the Top 10 dialog. One at a time.

export type SortFilterOpen =
	| { readonly type: "menu"; readonly row: number; readonly col: number }
	// `filtered`: opened from a cell of the filter whose range it is.
	| { readonly type: "sort"; readonly range: SheetRange; readonly header: boolean; readonly key: number; readonly filtered?: boolean }
	| {
			readonly type: "condition"
			readonly row: number
			readonly col: number
			readonly header: string
			readonly kind: FilterKind
			// The condition picked (two for "between"); none opens on the column's stored conditions.
			readonly first?: DialogOperator
			readonly second?: DialogOperator
			readonly criteria: SheetFilterCriteria | null
	  }
	| {
			readonly type: "top10"
			readonly row: number
			readonly col: number
			readonly header: string
			readonly criteria: SheetFilterCriteria | null
	  }

const store = createModelStore<SortFilterOpen | null>(null)

export function setSortFilterOpen(model: SheetGridModel, open: SortFilterOpen | null): void {
	store.set(model, open)
}

export function useSortFilterOpen(model: SheetGridModel): SortFilterOpen | null {
	return store.useValue(model)
}
