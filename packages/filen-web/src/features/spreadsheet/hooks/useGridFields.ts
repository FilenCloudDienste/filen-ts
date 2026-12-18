import { useState, useSyncExternalStore } from "react"
import type { SheetGridModel, SheetGridSnapshot } from "@filen/office/react/sheet"

// Some of the grid's snapshot, with its model: what a control around the grid reads of it.
export type GridFields<K extends keyof SheetGridSnapshot> = Pick<SheetGridSnapshot, K> & { readonly model: SheetGridModel }

// The fields last read: the same object until one of them changes.
class FieldsView<K extends keyof SheetGridSnapshot> {
	readonly model: SheetGridModel
	private readonly keys: readonly K[]
	// The snapshot `fields` was taken from (it carries the others too, typed away).
	private source: SheetGridSnapshot | null = null
	private fields: GridFields<K> | null = null

	constructor(model: SheetGridModel, keys: readonly K[]) {
		this.model = model
		this.keys = keys
	}

	read = (): GridFields<K> => {
		const snapshot = this.model.getSnapshot()
		const { source, fields } = this

		if (source !== null && fields !== null && this.keys.every(key => source[key] === snapshot[key])) {
			return fields
		}

		const next = { ...snapshot, model: this.model }

		this.source = snapshot
		this.fields = next

		return next
	}
}

// The snapshot's `keys` (a constant list): the caller renders again only when one of them changes, not on every
// keystroke of an entry or move of the selection that the snapshot also carries.
export function useGridFields<K extends keyof SheetGridSnapshot>(model: SheetGridModel, keys: readonly K[]): GridFields<K> {
	const [view, setView] = useState(() => new FieldsView(model, keys))
	let current = view

	if (view.model !== model) {
		current = new FieldsView(model, keys)
		setView(current)
	}

	return useSyncExternalStore(model.subscribe, current.read, current.read)
}
