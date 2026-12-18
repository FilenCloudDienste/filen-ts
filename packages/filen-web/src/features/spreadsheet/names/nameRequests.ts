import type { SheetGridModel } from "@filen/office/react/sheet"

// The defined-name dialogs asked for from outside the names feature (the Formulas ribbon). The feature registers what
// opens them while it is mounted; a request without one does nothing.

export type NameDialogRequest = "manager" | "define" | "fromSelection"

const handlers = new WeakMap<SheetGridModel, (request: NameDialogRequest) => void>()

export function registerNameDialogs(model: SheetGridModel, handler: (request: NameDialogRequest) => void): () => void {
	handlers.set(model, handler)

	return () => {
		if (handlers.get(model) === handler) handlers.delete(model)
	}
}

export function requestNameDialog(model: SheetGridModel, request: NameDialogRequest): void {
	handlers.get(model)?.(request)
}
