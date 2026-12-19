import type { SparklineKind } from "@filen/office/core/sheet"
import type { SheetGridModel } from "@filen/office/react/sheet"

// Sparklines asked for from outside the sparklines feature (the toolbar's Insert menu), of a type. The feature
// registers what opens its dialog while it is mounted; a request without one does nothing.

const handlers = new WeakMap<SheetGridModel, (kind: SparklineKind) => void>()

export function registerSparklineInsert(model: SheetGridModel, handler: (kind: SparklineKind) => void): () => void {
	handlers.set(model, handler)

	return () => {
		if (handlers.get(model) === handler) handlers.delete(model)
	}
}

export function requestSparklines(model: SheetGridModel, kind: SparklineKind): void {
	handlers.get(model)?.(kind)
}
