import type { DriveItem } from "@/features/drive/lib/item"
import type { VideoExportRequest } from "@/features/preview/videoEdit/types"
import type { EnterVideoEditOutcome } from "@/features/preview/videoEdit/useVideoEditMode"
import { openDialogCount } from "@/lib/keymap/dialogGuard"

// Opening a kept save in the editor again: by the preview already open on its video, else in one the shell opens for it
// (videoReopenHost.tsx), whose edit sessions (usePreviewEditSessions) then take it.

export interface VideoReopen {
	request: VideoExportRequest
	// Told once how it went; "superseded" when the preview was left before the editor opened.
	settled: (outcome: EnterVideoEditOutcome) => void
}

type Taker = (reopen: VideoReopen) => boolean

const takers = new Set<Taker>()
let openPreview: ((item: DriveItem) => void) | null = null
// What the shell's preview was opened for, until its edit sessions take it.
let pending: VideoReopen | null = null

// Whether the editor is opening. Not over another preview or dialog (only one preview may hold unsaved edits), nor under
// one or a running slideshow in the video's own preview.
export function requestVideoReopen(reopen: VideoReopen): boolean {
	const dialogs = openDialogCount()
	const slideshow = document.querySelector("[data-slideshow-bar]") !== null

	if (dialogs <= 1 && !slideshow && [...takers].some(take => take(reopen))) {
		return true
	}

	if (dialogs > 0 || openPreview === null) {
		return false
	}

	dropPendingReopen()
	pending = reopen
	openPreview(reopen.request.item)

	return true
}

// `taker` is offered every request, and the pending one once the effects of its commit ran (a StrictMode double mount
// would otherwise cancel what its first run took).
export function takeVideoReopens(taker: Taker): () => void {
	takers.add(taker)
	queueMicrotask(() => {
		if (pending !== null && takers.has(taker) && taker(pending)) {
			pending = null
		}
	})

	return () => {
		takers.delete(taker)
	}
}

export function hostVideoReopens(open: (item: DriveItem) => void): () => void {
	openPreview = open

	return () => {
		if (openPreview === open) {
			openPreview = null
		}
	}
}

// The shell's preview closed before the editor could open.
export function dropPendingReopen(): void {
	const dropped = pending

	pending = null
	dropped?.settled("superseded")
}
