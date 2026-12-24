import { useLayoutEffect, useState, type MouseEvent } from "react"
import type { ListPointerSelection } from "@/lib/useListPointerSelection"

export interface ListRowCallbacks<TKind, TItem> {
	onAction: (kind: TKind, item: TItem) => void
	onPointerSelect: ListPointerSelection["handlePointerSelect"]
	onToggleSelect: ListPointerSelection["toggleAt"]
	// The selection index of the row with this list key, -1 for a row no longer listed.
	indexOf: (rowKey: string) => number
}

export interface ListRowHandlers {
	onPointerSelect: (event: MouseEvent, pointerType: string) => boolean
	onLongPress: () => void
}

export interface ListRowHandlerCache<TKind, TItem> {
	onAction: ListRowCallbacks<TKind, TItem>["onAction"]
	rowFor: (rowKey: string) => ListRowHandlers
	setLatest: (callbacks: ListRowCallbacks<TKind, TItem>) => void
}

function createListRowHandlerCache<TKind, TItem>(initial: ListRowCallbacks<TKind, TItem>): ListRowHandlerCache<TKind, TItem> {
	let latest = initial
	const byKey = new Map<string, ListRowHandlers>()

	return {
		onAction: (kind, item) => {
			latest.onAction(kind, item)
		},
		rowFor: rowKey => {
			let handlers = byKey.get(rowKey)

			if (handlers === undefined) {
				handlers = {
					onPointerSelect: (event, pointerType) => latest.onPointerSelect(latest.indexOf(rowKey), event, pointerType),
					onLongPress: () => {
						latest.onToggleSelect(latest.indexOf(rowKey))
					}
				}

				byKey.set(rowKey, handlers)
			}

			return handlers
		},
		setLatest: callbacks => {
			latest = callbacks
		}
	}
}

// Identity-stable row handlers for a virtualized click-to-select list: the list host renders on every range change, and
// closures built there per row would re-render every mounted row with it (the React Compiler memoizes nothing inside a
// map callback). Each row's handlers are bound to its list key once and call the newest callbacks, with the row's index
// at that moment, when they run (set after every commit, so before any event can reach a row).
export function useListRowHandlers<TKind, TItem>(callbacks: ListRowCallbacks<TKind, TItem>): ListRowHandlerCache<TKind, TItem> {
	const [cache] = useState(() => createListRowHandlerCache(callbacks))

	useLayoutEffect(() => {
		cache.setLatest(callbacks)
	})

	return cache
}
