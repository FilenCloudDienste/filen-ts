import { useState, type ReactNode } from "react"
import { useVirtualList } from "@/lib/virtualList"
import { LIST_DIALOG_BODY_CLASS } from "@/components/dialogs/listDialog"

export interface DialogListRowsProps<T> {
	items: readonly T[]
	// A stable key for the item (its uuid or id).
	itemKey: (item: T) => string
	// A row's height, gap excluded; each row is measured, this only places the ones not yet measured.
	estimateSize: number
	renderItem: (item: T) => ReactNode
}

// The 2px gap between a list dialog's rows.
const ROW_GAP = 2
const OVERSCAN = 8

// A LIST_DIALOG_CLASS dialog's scrolling list of rows as a window over its items: a history of hundreds mounts what is
// in view. Its own component, so a scroll step re-renders only this.
export function DialogListRows<T>({ items, itemKey, estimateSize, renderItem }: DialogListRowsProps<T>) {
	const [scrollElement, setScrollElement] = useState<HTMLDivElement | null>(null)
	const list = useVirtualList({
		count: items.length,
		getScrollElement: () => scrollElement,
		estimateSize: () => estimateSize,
		gap: ROW_GAP,
		overscan: OVERSCAN,
		getItemKey: index => {
			const item = items[index]

			return item === undefined ? index : itemKey(item)
		}
	})

	return (
		<div
			ref={setScrollElement}
			className={`scrollbar-gutter-stable overflow-y-auto ${LIST_DIALOG_BODY_CLASS}`}
		>
			<ul
				className="relative w-full"
				style={{ height: list.totalSize }}
			>
				{list.virtualItems.map(row => {
					const item = items[row.index]

					return item === undefined ? null : (
						<li
							key={row.key}
							ref={list.handle.measureElement}
							data-index={row.index}
							aria-posinset={row.index + 1}
							aria-setsize={items.length}
							className="absolute top-0 left-0 w-full"
							style={{ transform: `translateY(${String(row.start)}px)` }}
						>
							{renderItem(item)}
						</li>
					)
				})}
			</ul>
		</div>
	)
}
