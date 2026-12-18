import type { SheetGridModel } from "@filen/office/react/sheet"

// The Create PivotTable dialog asked for from outside the pivot feature (the toolbar's Insert ribbon). The feature
// registers what opens it while it is mounted; a request without one does nothing.

const handlers = new WeakMap<SheetGridModel, () => void>()

export function registerPivotInsert(model: SheetGridModel, handler: () => void): () => void {
	handlers.set(model, handler)

	return () => {
		if (handlers.get(model) === handler) handlers.delete(model)
	}
}

export function requestPivot(model: SheetGridModel): void {
	handlers.get(model)?.()
}
