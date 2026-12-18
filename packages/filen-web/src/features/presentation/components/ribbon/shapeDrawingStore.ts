import { useSyncExternalStore } from "react"
import type { FreeformTool, SlideRef } from "@filen/office/core/presentation"
import { claimSlideDrawing } from "@/features/presentation/components/ribbon/slideDrawing"

// The Shapes gallery's drawing tool in use (Curve, Freeform, Scribble) and the slide it draws on.

export interface ShapeDrawingState {
	readonly tool?: FreeformTool
	readonly slide?: SlideRef
}

function createShapeDrawing() {
	let state: ShapeDrawingState = {}
	const listeners = new Set<() => void>()
	const set = (next: ShapeDrawingState): void => {
		state = next

		for (const listener of listeners) listener()
	}
	const reset = (): void => {
		if (state.tool !== undefined) set({})
	}

	return {
		subscribe: (listener: () => void): (() => void) => {
			listeners.add(listener)

			return () => {
				listeners.delete(listener)
			}
		},
		getSnapshot: (): ShapeDrawingState => state,
		draw: (slide: SlideRef, tool: FreeformTool): void => {
			claimSlideDrawing(reset)
			set({ tool, slide })
		},
		reset
	}
}

export const shapeDrawing = createShapeDrawing()

export function useShapeDrawing(): ShapeDrawingState {
	return useSyncExternalStore(shapeDrawing.subscribe, shapeDrawing.getSnapshot, shapeDrawing.getSnapshot)
}
