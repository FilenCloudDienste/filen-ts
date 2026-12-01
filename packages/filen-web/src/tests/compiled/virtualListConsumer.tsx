import { useRef } from "react"
import { useVirtualList, type VirtualList } from "@/lib/virtualList"

export interface Row {
	id: string
	label: string
}

// A list the React Compiler memoizes, as every app list is: rows are memoized on the snapshot's fields, so a
// stale snapshot (a mutable instance read during render) would freeze them.
export function VirtualListConsumer({
	rows,
	scrollState,
	onRender,
	onList
}: {
	rows: readonly Row[]
	scrollState: boolean
	onRender: () => void
	onList: (list: VirtualList<HTMLDivElement>) => void
}) {
	const scrollRef = useRef<HTMLDivElement>(null)
	const list = useVirtualList({
		count: rows.length,
		getScrollElement: () => scrollRef.current,
		estimateSize: () => 20,
		overscan: 0,
		getItemKey: index => rows[index]?.id ?? index,
		scrollState
	})

	onRender()
	onList(list)

	return (
		<div
			ref={scrollRef}
			data-testid="scroller"
		>
			<div style={{ height: list.totalSize }}>
				{list.virtualItems.map(item => (
					<div
						key={item.key}
						data-row={rows[item.index]?.label}
					/>
				))}
			</div>
		</div>
	)
}
