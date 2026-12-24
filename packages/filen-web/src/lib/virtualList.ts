import { useLayoutEffect, useReducer, useRef, useState, useSyncExternalStore } from "react"
import {
	Virtualizer,
	elementScroll,
	observeElementOffset,
	observeElementRect,
	type Range,
	type VirtualItem,
	type VirtualizerOptions
} from "@tanstack/virtual-core"

export type { Range, VirtualItem, Virtualizer }

type Observed = "observeElementRect" | "observeElementOffset" | "scrollToFn"

export type VirtualListOptions<TScroll extends Element, TItem extends Element = Element> = Omit<
	VirtualizerOptions<TScroll, TItem>,
	Observed | "onChange"
> &
	Partial<Pick<VirtualizerOptions<TScroll, TItem>, Observed>> & {
		/**
		 * Also re-render when the range, the scrolling flag or the measurements change, and return them with the
		 * scroll offset. The engine notifies on those changes only, never on each scroll event, so `scrollOffset` is
		 * the offset as of the last of them: right for what follows the range (a pinned section header), not for
		 * anything placed per pixel. Only for lists that read them while rendering; every other list re-renders only
		 * when the drawn rows or the total size change.
		 */
		scrollState?: boolean
		/**
		 * The engine reads `estimateSize` again only when the row keys, count or paddings change, never because the
		 * function did. A list whose estimated sizes change on their own passes what they depend on here: when it
		 * changes, every row is sized again (and any measured size is dropped, so not for measured rows).
		 */
		sizeKey?: unknown
	}

/**
 * What a list renders from, immutable: a new object exactly when what it holds changes, so a compiled consumer
 * memoizes on it.
 */
export interface VirtualList<TScroll extends Element, TItem extends Element = Element> {
	readonly virtualItems: readonly VirtualItem[]
	readonly totalSize: number
	/**
	 * The engine, the same instance for the list's life: for imperative calls (scrollToIndex, measureElement as a
	 * ref, scrollToOffset) and reads inside event handlers, effects and the engine's own callbacks. Never read its
	 * state (range, scrollOffset, measurementsCache, getVirtualItems(), options) while rendering, also not through
	 * a copy of the handle or inside a function the render itself calls: a compiled component memoizes on this
	 * stable reference and keeps the value it read first. Pass `scrollState: true` and read the snapshot fields
	 * instead. The lint guard (oxlint.config.ts) catches the direct forms only.
	 */
	readonly handle: Virtualizer<TScroll, TItem>
}

/** The indexes in view, overscan excluded. */
export interface VisibleRange {
	readonly startIndex: number
	readonly endIndex: number
}

export interface VirtualListWithScrollState<TScroll extends Element, TItem extends Element = Element> extends VirtualList<TScroll, TItem> {
	readonly range: VisibleRange | null
	readonly scrollOffset: number
	readonly isScrolling: boolean
	readonly measurements: readonly VirtualItem[]
}

type Snapshot<TScroll extends Element, TItem extends Element> = VirtualListWithScrollState<TScroll, TItem>

// The installed virtual-core learns the scroll offset only from scroll events, and keeps the last one across a
// change of scroll element. A list whose container remounts (a loading or empty state in between) then lays out
// the rows for the old container's offset in a fresh one scrolled to the top: the rows above are never rendered,
// blank space until the next scroll. Reporting the element's own offset as it attaches keeps the two in step;
// scroll events take over from there. For vertical lists; the default of every useVirtualList.
export function observeElementOffsetFromAttach<TScroll extends Element, TItem extends Element>(
	instance: Virtualizer<TScroll, TItem>,
	callback: (offset: number, isScrolling: boolean) => void
): (() => void) | undefined {
	if (instance.scrollElement !== null) {
		callback(instance.scrollElement.scrollTop, false)
	}

	return observeElementOffset(instance, callback)
}

// The rows a virtualizer renders, plus the one holding the cursor when it scrolled out of range: focus never lands on
// an unmounted one.
export function withActiveRow(indexes: number[], activeRow: number, count: number): number[] {
	if (activeRow < 0 || activeRow >= count || indexes.includes(activeRow)) {
		return indexes
	}

	return [...indexes, activeRow].sort((a, b) => a - b)
}

function sameItems(previous: readonly VirtualItem[], next: readonly VirtualItem[]): boolean {
	if (previous === next) {
		return true
	}

	if (previous.length !== next.length) {
		return false
	}

	for (let i = 0; i < next.length; i++) {
		const a = previous[i]
		const b = next[i]

		if (
			a === undefined ||
			b === undefined ||
			a.key !== b.key ||
			a.index !== b.index ||
			a.start !== b.start ||
			a.size !== b.size ||
			a.lane !== b.lane
		) {
			return false
		}
	}

	return true
}

// The engine's current state, as the previous snapshot when nothing a consumer can see changed.
function read<TScroll extends Element, TItem extends Element>(
	engine: Virtualizer<TScroll, TItem>,
	previous: Snapshot<TScroll, TItem> | null,
	scrollState: boolean
): Snapshot<TScroll, TItem> {
	const items = engine.getVirtualItems()
	const totalSize = engine.getTotalSize()
	const range = engine.range
	const scrollOffset = engine.scrollOffset ?? 0
	const isScrolling = engine.isScrolling
	const measurements = engine.measurementsCache

	if (previous === null) {
		return { virtualItems: items, totalSize, handle: engine, range, scrollOffset, isScrolling, measurements }
	}

	const itemsSame = sameItems(previous.virtualItems, items)

	if (
		itemsSame &&
		previous.totalSize === totalSize &&
		(!scrollState ||
			(previous.range?.startIndex === range?.startIndex &&
				previous.range?.endIndex === range?.endIndex &&
				previous.scrollOffset === scrollOffset &&
				previous.isScrolling === isScrolling &&
				previous.measurements === measurements))
	) {
		return previous
	}

	return {
		virtualItems: itemsSame ? previous.virtualItems : items,
		totalSize,
		handle: engine,
		range,
		scrollOffset,
		isScrolling,
		measurements
	}
}

function createStore<TScroll extends Element, TItem extends Element>(options: VirtualizerOptions<TScroll, TItem>) {
	const listeners = new Set<() => void>()
	const store = {
		handle: new Virtualizer<TScroll, TItem>(options),
		snapshot: null as Snapshot<TScroll, TItem> | null,
		scrollState: false,
		// The engine notifies on a range, scrolling or size change; consumers hear only of what they render.
		onChange: (): void => {
			const next = read(store.handle, store.snapshot, store.scrollState)

			if (next === store.snapshot) {
				return
			}

			store.snapshot = next

			for (const listener of listeners) {
				listener()
			}
		},
		// Render: the caller's options, then the state they produce (a new count or key function changes the rows
		// without a notify).
		update: (next: VirtualizerOptions<TScroll, TItem>, scrollState: boolean): void => {
			store.scrollState = scrollState
			store.handle.setOptions(next)
			store.snapshot = read(store.handle, store.snapshot, scrollState)
		},
		subscribe: (listener: () => void): (() => void) => {
			listeners.add(listener)

			return () => {
				listeners.delete(listener)
			}
		},
		getSnapshot: (): Snapshot<TScroll, TItem> => {
			store.snapshot ??= read(store.handle, null, store.scrollState)

			return store.snapshot
		}
	}

	return store
}

function resolve<TScroll extends Element, TItem extends Element>(
	options: VirtualListOptions<TScroll, TItem>,
	onChange: () => void
): VirtualizerOptions<TScroll, TItem> {
	return {
		observeElementRect,
		observeElementOffset: observeElementOffsetFromAttach,
		scrollToFn: elementScroll,
		...options,
		onChange
	}
}

/**
 * A virtualized list over @tanstack/virtual-core for compiled components. Re-renders its caller only when the drawn
 * rows or the total size change (plus the range, offset and measurements with `scrollState: true`), reports a
 * replaced scroll element's own offset (observeElementOffsetFromAttach) and hands imperative calls to `handle`.
 */
export function useVirtualList<TScroll extends Element, TItem extends Element>(
	options: VirtualListOptions<TScroll, TItem> & { scrollState: true }
): VirtualListWithScrollState<TScroll, TItem>
export function useVirtualList<TScroll extends Element, TItem extends Element>(
	options: VirtualListOptions<TScroll, TItem>
): VirtualList<TScroll, TItem>
export function useVirtualList<TScroll extends Element, TItem extends Element>(
	options: VirtualListOptions<TScroll, TItem>
): VirtualListWithScrollState<TScroll, TItem> {
	// Uncompiled on purpose: it drives a mutable engine during render (setOptions, then a read of its state) the way
	// TanStack's own React adapter does. Its callers compile, as they see only the immutable snapshot.
	"use no memo"

	const [store] = useState(() => createStore(resolve(options, () => undefined)))
	const { handle } = store

	store.update(resolve(options, store.onChange), options.scrollState === true)

	const snapshot = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot)
	const [, catchUp] = useReducer((n: number) => n + 1, 0)

	useLayoutEffect(() => handle._didMount(), [handle])

	useLayoutEffect(() => {
		handle._willUpdate()
	})

	// Sized again once committed, so the notify it raises is drawn by the catch-up below, before paint.
	const sizedFor = useRef(options.sizeKey)

	useLayoutEffect(() => {
		if (!Object.is(sizedFor.current, options.sizeKey)) {
			sizedFor.current = options.sizeKey
			handle.measure()
		}
	})

	// Attaching to the scroll element notifies from the layout effect above, before useSyncExternalStore has
	// subscribed (a passive effect, after paint): draw that state before the first paint, not one frame late.
	useLayoutEffect(() => {
		if (store.getSnapshot() !== snapshot) {
			catchUp()
		}
	})

	return snapshot
}
