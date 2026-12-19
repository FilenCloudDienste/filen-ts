import type { SheetGridModel } from "@filen/office/react/sheet"
import { createModelStore } from "@/features/spreadsheet/lib/modelStore"

// Whether a grid's Styles pane is shown, shared by the gallery that toggles it and the view that holds it.

const store = createModelStore(false)

export function setCellStylesPaneOpen(model: SheetGridModel, open: boolean): void {
	store.set(model, open)
}

export function useCellStylesPaneOpen(model: SheetGridModel): boolean {
	return store.useValue(model)
}
