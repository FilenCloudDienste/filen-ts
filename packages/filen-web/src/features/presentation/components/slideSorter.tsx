import type { KeyboardEvent } from "react"
import { useTranslation } from "react-i18next"
import { SlideRail, type PresentationDocument, type PresentationStore } from "@filen/office/react/presentation"
import type { SlideRailEditing } from "@/features/presentation/components/slideRail"

// The Slide Sorter: every slide as a grid of thumbnails in place of the slide (only the rows in view mounted), with
// its sections, the rail's selection, dragging and keys. Enter or a double-click opens a slide in the Normal view.
// Its zoom sizes the thumbnails (lib/slideSorter.ts).

export function PresentationSlideSorter({
	document,
	store,
	current,
	thumbWidth,
	onSelect,
	onOpen,
	edit
}: {
	document: PresentationDocument
	store: PresentationStore
	current: number
	thumbWidth: number
	onSelect: (index: number) => void
	// The slide shown in the Normal view.
	onOpen: (index: number) => void
	edit?: SlideRailEditing
}) {
	const { t } = useTranslation("preview")
	const size = document.info?.size
	const sections = document.info?.sections ?? []
	const onCommandKey = (event: KeyboardEvent<HTMLDivElement>): boolean => {
		if (event.key === "Enter" && !event.shiftKey && !event.altKey && !event.ctrlKey && !event.metaKey) {
			event.preventDefault()
			event.stopPropagation()
			onOpen(current)

			return true
		}

		return edit?.onCommandKey(event) ?? false
	}

	return (
		<div
			data-office-pane
			data-preview-surface
			data-fo-slide-sorter
			// The grid's drop marker stands between two cells: a narrow bar, not the rail's line across.
			className="min-h-0 min-w-0 flex-1 [&_.fo-slide-rail-drop[data-fo-axis]]:right-auto! [&_.fo-slide-rail-drop[data-fo-axis]]:w-0.5!"
			onDoubleClick={event => {
				const item = event.target instanceof Element ? event.target.closest<HTMLElement>("[data-fo-index]") : null
				const index = item === null ? Number.NaN : Number(item.dataset["foIndex"])

				if (Number.isInteger(index)) onOpen(index)
			}}
		>
			<SlideRail
				slides={document.slides}
				thumbs={document.thumbs}
				aspect={size === undefined || size.cx <= 0 ? 0.5625 : size.cy / size.cx}
				current={current}
				onSelect={onSelect}
				requestThumbnails={(refs, widthPx) => {
					store.requestThumbnails(refs, widthPx)
				}}
				label={t("previewPptxSorterLabel")}
				slideLabel={(index, count, hidden, section) => {
					const label = t(hidden ? "previewPptxSlideHiddenLabel" : "previewPptxSlideLabel", { current: index + 1, total: count })

					return section === undefined ? label : t("previewPptxEditorSectionStart", { section, slide: label })
				}}
				layout="grid"
				thumbWidth={thumbWidth}
				className="size-full"
				{...(sections.length === 0 ? {} : { sections })}
				{...(edit ?? {})}
				onCommandKey={onCommandKey}
			/>
		</div>
	)
}
