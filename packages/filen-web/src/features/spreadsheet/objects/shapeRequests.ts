import type { SheetShapePreset } from "@filen/office/core/sheet"
import type { SheetGridModel } from "@filen/office/react/sheet"

// A shape or text box asked for from outside the objects feature (the toolbar's Insert menu). The feature registers
// what inserts it while it is mounted; a request without one does nothing.

const handlers = new WeakMap<SheetGridModel, (preset: SheetShapePreset) => void>()

export function registerShapeInsert(model: SheetGridModel, handler: (preset: SheetShapePreset) => void): () => void {
	handlers.set(model, handler)

	return () => {
		if (handlers.get(model) === handler) handlers.delete(model)
	}
}

export function requestShape(model: SheetGridModel, preset: SheetShapePreset): void {
	handlers.get(model)?.(preset)
}

// The icon picker asked for from outside the objects feature (the toolbar's Insert menu).
const iconHandlers = new WeakMap<SheetGridModel, () => void>()

export function registerIconsOpen(model: SheetGridModel, handler: () => void): () => void {
	iconHandlers.set(model, handler)

	return () => {
		if (iconHandlers.get(model) === handler) iconHandlers.delete(model)
	}
}

export function requestIcons(model: SheetGridModel): void {
	iconHandlers.get(model)?.()
}
