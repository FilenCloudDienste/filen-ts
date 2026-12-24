import { useLayoutEffect, useRef, type RefObject } from "react"
import { type Virtualizer } from "@/lib/virtualList"
import { type PhotoItem } from "@/features/photos/lib/captureSort"
import { timelineAnchorAt, timelineAnchorOffset, type PhotosTimeline, type TimelineAnchor } from "@/features/photos/lib/timeline"

interface Layout {
	scrollElement: HTMLDivElement
	timeline: PhotosTimeline
	items: PhotoItem[]
}

interface HeldAnchor extends TimelineAnchor {
	uuid: string
	// Where the last write left the grid, and the engine's offset before it: until the write's scroll event arrives
	// the engine still reports that one.
	written: number
	before: number
}

// A changed column count or cell size moves every row, while the browser keeps the pixel offset: puts the photo that
// was at the top back there. The photo is held until the user scrolls, as reading it again off each layout would drift
// toward its row's first photo through a resize.
export function useTimelineScrollAnchor(
	scrollElement: HTMLDivElement | null,
	// Whether the element is laid out: a hidden grid's fallback layout says nothing.
	measured: boolean,
	timeline: PhotosTimeline,
	items: PhotoItem[],
	virtualizerRef: RefObject<Virtualizer<HTMLDivElement, Element> | null>
): void {
	const layoutRef = useRef<Layout | null>(null)
	const heldRef = useRef<HeldAnchor | null>(null)

	useLayoutEffect(() => {
		if (scrollElement === null || !measured) {
			return
		}

		const previous = layoutRef.current

		layoutRef.current = { scrollElement, timeline, items }

		if (previous?.scrollElement !== scrollElement) {
			heldRef.current = null

			return
		}

		if (previous.timeline.columns === timeline.columns && previous.timeline.cellSize === timeline.cellSize) {
			// Other photos in the same rows: what is at the top now is not what was held.
			if (previous.items !== items) {
				heldRef.current = null
			}

			return
		}

		if (scrollElement.scrollTop <= 0) {
			heldRef.current = null

			return
		}

		// Not the element's own: the browser may have clamped it to the new, shorter content already.
		const offset = virtualizerRef.current?.scrollOffset ?? scrollElement.scrollTop
		let held = heldRef.current

		if (held === null || (Math.abs(offset - held.written) >= 1 && offset !== held.before)) {
			const anchor = timelineAnchorAt(previous.timeline, offset)
			const uuid = anchor === null ? undefined : previous.items[anchor.item]?.data.uuid

			held = anchor === null || uuid === undefined ? null : { ...anchor, uuid, written: offset, before: offset }
		}

		heldRef.current = held

		if (held === null) {
			return
		}

		const { uuid } = held
		const item = previous.items === items ? held.item : items.findIndex(candidate => candidate.data.uuid === uuid)
		const top = timelineAnchorOffset(timeline, { ...held, item })

		if (top === null) {
			heldRef.current = null

			return
		}

		scrollElement.scrollTo({ top, behavior: "instant" })
		heldRef.current = { ...held, item, written: scrollElement.scrollTop, before: offset }
	}, [scrollElement, measured, timeline, items, virtualizerRef])
}
