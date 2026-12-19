import type { SheetGridModel } from "@filen/office/react/sheet"

// Insert ▸ Slicer and Timeline asked for from outside the objects feature (the toolbar's Insert ribbon). The feature
// registers what opens the field picker while it is mounted; a request without one does nothing.

export type SlicerInsertKind = "slicer" | "timeline"

const handlers = new WeakMap<SheetGridModel, (kind: SlicerInsertKind) => void>()

export function registerSlicerInsert(model: SheetGridModel, handler: (kind: SlicerInsertKind) => void): () => void {
	handlers.set(model, handler)

	return () => {
		if (handlers.get(model) === handler) handlers.delete(model)
	}
}

export function requestSlicerInsert(model: SheetGridModel, kind: SlicerInsertKind): void {
	handlers.get(model)?.(kind)
}
