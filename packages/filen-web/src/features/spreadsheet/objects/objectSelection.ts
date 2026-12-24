import { useSyncExternalStore } from "react"
import type { SheetId } from "@filen/office/core/sheet"
import type { SheetGridModel } from "@filen/office/react/sheet"
import type { SheetDrawingObject } from "@filen/office/react/sheet/drawings"
import { createModelStore } from "@/features/spreadsheet/lib/modelStore"

// The drawing object or form control selected in a grid (instead of cells), shared by their overlays and what acts on
// it (the grid's menu, a chart's side panel): one at a time, so selecting either replaces the other. Named by sheet and
// key (an object's z-order); the object or control itself is read from the sheet's layout as it now is.

export interface ObjectSelection {
	readonly sheet: SheetId
	readonly key: number
}

type SelectionKind = "object" | "control"

interface Held {
	readonly kind: SelectionKind
	readonly at: ObjectSelection
}

// The same one named again changes nothing.
const store = createModelStore<Held | null>(null, (a, b) => a?.kind === b?.kind && a?.at.sheet === b?.at.sheet && a?.at.key === b?.at.key)

function selectionOf(held: Held | null, kind: SelectionKind): ObjectSelection | null {
	return held?.kind === kind ? held.at : null
}

// Null deselects one of this kind only.
function select(model: SheetGridModel, kind: SelectionKind, at: ObjectSelection | null): void {
	if (at !== null) store.set(model, { kind, at })
	else if (store.get(model)?.kind === kind) store.set(model, null)
}

export function selectObject(model: SheetGridModel, selection: ObjectSelection | null): void {
	select(model, "object", selection)
}

export function selectControl(model: SheetGridModel, selection: ObjectSelection | null): void {
	select(model, "control", selection)
}

export function selectedObjectKey(model: SheetGridModel): ObjectSelection | null {
	return selectionOf(store.get(model), "object")
}

export function useObjectSelection(model: SheetGridModel): ObjectSelection | null {
	return selectionOf(store.useValue(model), "object")
}

export function useControlSelection(model: SheetGridModel): ObjectSelection | null {
	return selectionOf(store.useValue(model), "control")
}

// The selected object as the sheet on show now lists it; null when none is selected (cells are) or it is gone.
export function useSelectedObject(model: SheetGridModel): { readonly sheet: SheetId; readonly object: SheetDrawingObject } | null {
	const selection = useObjectSelection(model)
	const snapshot = useSyncExternalStore(model.subscribe, model.getSnapshot, model.getSnapshot)

	if (selection?.sheet !== snapshot.sheet) {
		return null
	}

	const object = snapshot.layout?.extensions?.drawings?.objects.find(candidate => candidate.key === selection.key)

	return object === undefined ? null : { sheet: selection.sheet, object }
}
