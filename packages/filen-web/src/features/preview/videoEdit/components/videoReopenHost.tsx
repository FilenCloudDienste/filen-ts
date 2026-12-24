import { useEffect, useState } from "react"
import { useRouterState } from "@tanstack/react-router"
import type { DriveItem } from "@/features/drive/lib/item"
import { PreviewOverlay } from "@/features/preview/components/previewOverlay"
import { usePreviewDialogState } from "@/features/preview/hooks/usePreviewDialogState"
import { dropPendingReopen, hostVideoReopens } from "@/features/preview/videoEdit/reopen"

interface OpenedVideo {
	kind: "preview"
	items: DriveItem[]
	index: number
	routeId: string | undefined
}

// The preview a kept video save opens in when none is open on its video, wherever in the app the user is (reopen.ts).
export function VideoReopenHost() {
	const routeId = useRouterState({ select: state => state.matches.at(-1)?.routeId })
	const [opened, setOpened] = useState<OpenedVideo | null>(null)
	const { stepPreview, removeCurrentPreviewItem } = usePreviewDialogState(setOpened, true)
	const closed = opened === null

	// Leaving the route closes it, as it unmounts a listing's preview (whose unsaved-edits question that navigation asks).
	if (opened !== null && opened.routeId !== routeId) {
		setOpened(null)
	}

	useEffect(() => {
		return hostVideoReopens(item => {
			setOpened({ kind: "preview", items: [item], index: 0, routeId })
		})
	}, [routeId])

	useEffect(() => {
		if (closed) {
			dropPendingReopen()
		}
	}, [closed])

	return opened === null ? null : (
		<PreviewOverlay
			variant="drive"
			items={opened.items}
			index={opened.index}
			keepsMoved
			onStep={stepPreview}
			onClose={() => {
				setOpened(null)
			}}
			onItemRemoved={removeCurrentPreviewItem}
		/>
	)
}
