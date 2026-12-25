import type { KeyboardEvent } from "react"
import type { SlideRef } from "../../../core/presentation/model"
import { PageRail, PageRailThumb } from "../../shared/pageRail"
import type { PresentationThumb } from "../store"
import { DEFAULT_THUMB_WIDTH } from "./SlideRail"
import { useThumbnailRelease } from "./thumbnailRelease"

// The Slide Master view's rail: each master (numbered) followed by its layouts, drawn smaller and set in under it, as
// PowerPoint's master view lists them. The shared page rail (virtualized, keyboard navigation) with the slide rail's
// look; thumbnails are asked for as items come into view.

export interface MasterRailItem {
	readonly ref: SlideRef
	readonly kind: "master" | "layout"
	// Its accessible name ("Slide Master: Office Theme", "Title Slide Layout").
	readonly label: string
}

export interface MasterRailProps {
	readonly items: readonly MasterRailItem[]
	readonly thumbs: ReadonlyMap<SlideRef, PresentationThumb>
	// Slide height / width.
	readonly aspect: number
	readonly current: number
	readonly onSelect: (index: number) => void
	readonly requestThumbnails: (refs: readonly SlideRef[], widthPx: number) => void
	readonly label: string
	// CSS px.
	readonly thumbWidth?: number
	readonly className?: string
	// The host's keys, before the rail's own: true when it handled the key.
	readonly onCommandKey?: (event: KeyboardEvent<HTMLDivElement>) => boolean
}

const PREFIX = "fo-slide-rail"
// A layout's thumbnail beside its master's.
const LAYOUT_SCALE = 0.8

export function MasterRail({
	items,
	thumbs,
	aspect,
	current,
	onSelect,
	requestThumbnails,
	label,
	thumbWidth,
	className,
	onCommandKey
}: MasterRailProps) {
	useThumbnailRelease(requestThumbnails)

	// Each master's number, by item index.
	const numbers = new Map<number, number>()

	for (const [index, item] of items.entries()) if (item.kind === "master") numbers.set(index, numbers.size + 1)

	return (
		<PageRail
			count={items.length}
			itemKey={index => items[index]?.ref ?? index}
			aspect={aspect}
			current={current}
			onSelect={onSelect}
			label={label}
			itemLabel={index => items[index]?.label ?? ""}
			renderItem={(index, size) => {
				const item = items[index]
				const layout = item?.kind === "layout"
				const width = layout ? Math.round(size.width * LAYOUT_SCALE) : size.width
				const height = layout ? Math.round(size.height * LAYOUT_SCALE) : size.height

				return (
					<>
						<span
							className="fo-slide-rail-number"
							aria-hidden="true"
						>
							{numbers.get(index) ?? ""}
						</span>
						<span style={{ display: "flex", flex: "1 1 auto", justifyContent: "flex-end" }}>
							<PageRailThumb
								bitmap={item === undefined ? undefined : thumbs.get(item.ref)?.bitmap}
								width={width}
								height={height}
								classPrefix={PREFIX}
							/>
						</span>
					</>
				)
			}}
			onWindow={(indices, widthPx) => {
				const refs: SlideRef[] = []

				for (const index of indices) {
					const item = items[index]

					if (item !== undefined) refs.push(item.ref)
				}

				requestThumbnails(refs, widthPx)
			}}
			thumbsVersion={thumbs}
			orientation="vertical"
			thumbWidth={thumbWidth ?? DEFAULT_THUMB_WIDTH}
			overscan={3}
			{...(className === undefined ? {} : { className })}
			classPrefix={PREFIX}
			focusMode="activedescendant"
			itemAttributes={index => ({ "data-fo-level": items[index]?.kind })}
			{...(onCommandKey === undefined ? {} : { onCommandKey })}
		/>
	)
}
