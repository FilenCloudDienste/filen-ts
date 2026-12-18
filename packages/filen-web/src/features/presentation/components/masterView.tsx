import { useState, type KeyboardEvent } from "react"
import { useTranslation } from "react-i18next"
import { LayoutTemplateIcon } from "lucide-react"
import { MasterRail, type PresentationDocument, type PresentationStore } from "@filen/office/react/presentation"
import { CloseMasterViewButton } from "@/features/presentation/components/ribbon/slideMaster"
import { RAIL_THUMB_WIDTH } from "@/features/presentation/components/slideRail"
import type { PresentationMasterView } from "@/features/presentation/hooks/usePresentationSession"
import { levelLabel, type MasterLevel } from "@/features/presentation/lib/masterView"

// The Slide Master view's frame: the rail of masters and layouts beside the slide, and the bar over the slide that
// says what is edited and closes the view.

// What a rail item adds to its thumbnail, and the rail's border (as the slide rail's).
const RAIL_ITEM_CHROME = 4 + 21 + 6 + 8 + 1

export function PresentationMasterRail({
	document,
	store,
	levels,
	master,
	onCommandKey
}: {
	document: PresentationDocument
	store: PresentationStore
	levels: readonly MasterLevel[]
	master: PresentationMasterView
	onCommandKey: (event: KeyboardEvent<HTMLDivElement>) => boolean
}) {
	const { t } = useTranslation("preview")
	const size = document.info?.size
	const [gutter, setGutter] = useState(0)
	const current = levels.findIndex(level => level.ref === master.ref)

	return (
		<div
			data-office-pane
			ref={node => {
				const rail = node?.firstElementChild

				if (rail instanceof HTMLElement) setGutter(rail.offsetWidth - rail.clientWidth)
			}}
			data-preview-surface
			className="h-full shrink-0 border-r border-border"
			style={{ width: RAIL_THUMB_WIDTH + RAIL_ITEM_CHROME + gutter }}
		>
			<MasterRail
				items={levels.map(level => ({ ref: level.ref, kind: level.kind, label: levelLabel(t, level) }))}
				thumbs={document.thumbs}
				aspect={size === undefined || size.cx <= 0 ? 0.5625 : size.cy / size.cx}
				current={Math.max(0, current)}
				onSelect={index => {
					const level = levels[index]

					if (level !== undefined) master.show(level.ref)
				}}
				requestThumbnails={(refs, widthPx) => {
					store.requestThumbnails(refs, widthPx)
				}}
				label={t("previewPptxMasterRailLabel")}
				thumbWidth={RAIL_THUMB_WIDTH}
				className="size-full scrollbar-gutter-stable"
				onCommandKey={onCommandKey}
			/>
		</div>
	)
}

export function MasterViewBar() {
	const { t } = useTranslation("preview")

	return (
		<div
			role="status"
			className="flex shrink-0 items-center gap-2 border-b border-border bg-muted/60 px-3 py-1 text-xs text-muted-foreground"
		>
			<LayoutTemplateIcon
				aria-hidden="true"
				className="size-3.5 shrink-0"
			/>
			<span className="min-w-0 flex-1 truncate">{t("previewPptxMasterViewNotice")}</span>
			<CloseMasterViewButton />
		</div>
	)
}
