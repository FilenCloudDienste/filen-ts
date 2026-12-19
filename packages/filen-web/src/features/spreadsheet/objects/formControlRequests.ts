import type { SheetFormControlKind } from "@filen/office/core/sheet"
import type { SheetGridModel } from "@filen/office/react/sheet"

// A form control asked for from outside the form controls feature (the toolbar's Insert ribbon). The feature registers
// what inserts it while it is mounted; a request without one does nothing.

const handlers = new WeakMap<SheetGridModel, (kind: SheetFormControlKind) => void>()

export function registerFormControlInsert(model: SheetGridModel, handler: (kind: SheetFormControlKind) => void): () => void {
	handlers.set(model, handler)

	return () => {
		if (handlers.get(model) === handler) handlers.delete(model)
	}
}

export function requestFormControl(model: SheetGridModel, kind: SheetFormControlKind): void {
	handlers.get(model)?.(kind)
}
