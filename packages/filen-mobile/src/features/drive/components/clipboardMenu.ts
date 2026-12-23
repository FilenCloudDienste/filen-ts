import { type TFunction } from "i18next"
import { type AnyNormalDir } from "@filen/sdk-rs"
import { run } from "@filen/shared"
import { type MenuButton } from "@/components/ui/menu"
import { runWithLoading } from "@/components/ui/fullScreenLoadingModal"
import type { DriveItem } from "@/types"
import type { DrivePath } from "@/hooks/useDrivePath"
import { isOwnEditableView } from "@/features/drive/driveSelectors"
import alerts from "@/lib/alerts"
import logger from "@/lib/logger"
import copyRunner from "@/features/copy/copyRunner"
import { canPasteInto } from "@/features/drive/clipboard"
import { copyDestinationOf } from "@/features/drive/copyDestination"
import { restoreFailedCut, takeCutForPaste } from "@/features/drive/clipboardFollow"
import { confirmDotFilenOperation } from "@/features/drive/dotFilenGuard"
import { planMove, runPlannedMove } from "@/features/drive/nameConflicts"
import useDriveClipboardStore, { type DriveClipboardEntry } from "@/features/drive/store/useDriveClipboard.store"

// Pastes the clipboard into `targetDir`. A copy starts one copy job and stays on the clipboard for more
// pastes; a cut moves each item behind the full-screen loader like Move, leaves the clipboard as it
// starts, and puts back whatever failed to move (as it is by then).
export async function pasteClipboard({ targetDir, allowCut }: { targetDir: AnyNormalDir; allowCut: boolean }): Promise<void> {
	const entry = useDriveClipboardStore.getState().entry

	// The menu may be older than the clipboard.
	if (!canPasteInto({ entry, targetUuid: targetDir.inner[0].uuid, allowCut }) || entry === null) {
		return
	}

	if (entry.mode === "copy") {
		const started = await run(async () => {
			return copyRunner.start({
				items: entry.items,
				destination: copyDestinationOf(targetDir),
				destinationDir: targetDir
			})
		})

		if (!started.success) {
			logger.error("drive", "paste: copy failed to start", { error: started.error, count: entry.items.length })
			alerts.error(started.error)
		}

		return
	}

	// Asked before the cut is taken, so a cancel leaves it on the clipboard; a cut replaced meanwhile isn't pasted.
	if (!(await confirmDotFilenOperation("move", entry.items)) || useDriveClipboardStore.getState().entry !== entry) {
		return
	}

	const moves = await planMove({ items: entry.items, newParent: targetDir })

	if (moves === null || moves.length === 0 || useDriveClipboardStore.getState().entry !== entry) {
		return
	}

	takeCutForPaste({ mode: "cut", items: moves.map(move => move.item) })

	const result = await runWithLoading(async () => {
		return await Promise.allSettled(moves.map(move => runPlannedMove(move, targetDir)))
	})

	const failedIndexes: number[] = []
	let firstError: unknown = result.success ? null : result.error

	if (result.success) {
		result.data.forEach((outcome, index) => {
			if (outcome.status === "rejected") {
				failedIndexes.push(index)
				firstError ??= outcome.reason
			}
		})
	} else {
		moves.forEach((_, index) => {
			failedIndexes.push(index)
		})
	}

	restoreFailedCut(failedIndexes)

	if (failedIndexes.length === 0) {
		return
	}

	logger.error("drive", "paste: move failed", { error: firstError, failed: failedIndexes.length, count: moves.length })
	alerts.error(firstError)
}

function pasteTitle(entry: DriveClipboardEntry, t: TFunction): string {
	return entry.items.length === 1 ? t("paste") : t("paste_items", { count: entry.items.length })
}

// "Paste" and "Clear clipboard" for the directory on screen (header menu and the empty-state Add menu),
// present while the clipboard holds something. Paste is disabled where it can't land.
export function buildPasteHereMenuButtons({
	entry,
	targetDir,
	allowCut,
	t
}: {
	entry: DriveClipboardEntry | null
	targetDir: AnyNormalDir | null
	allowCut: boolean
	t: TFunction
}): MenuButton[] {
	if (entry === null) {
		return []
	}

	return [
		{
			id: "paste",
			title: pasteTitle(entry, t),
			icon: "paste",
			requiresOnline: true,
			disabled: targetDir === null || !canPasteInto({ entry, targetUuid: targetDir.inner[0].uuid, allowCut }),
			onPress: async () => {
				if (targetDir) {
					await pasteClipboard({ targetDir, allowCut })
				}
			}
		},
		{
			id: "clearClipboard",
			title: t("clear_clipboard"),
			icon: "clearClipboard",
			onPress: () => {
				useDriveClipboardStore.getState().clear()
			}
		}
	]
}

// Own directory rows in the writable browsing views; only these rows follow the clipboard.
export function offersPasteInto(drivePath: DrivePath, item: DriveItem): boolean {
	return item.type === "directory" && isOwnEditableView(drivePath)
}

// "Paste into" on a directory row: only where the paste can land.
export function buildPasteIntoMenuButton({
	entry,
	targetDir,
	allowCut,
	t
}: {
	entry: DriveClipboardEntry | null
	targetDir: AnyNormalDir | undefined
	allowCut: boolean
	t: TFunction
}): MenuButton | null {
	if (!entry || !targetDir || !canPasteInto({ entry, targetUuid: targetDir.inner[0].uuid, allowCut })) {
		return null
	}

	return {
		id: "pasteInto",
		title: t("paste_into"),
		icon: "paste",
		requiresOnline: true,
		onPress: async () => {
			await pasteClipboard({ targetDir, allowCut })
		}
	}
}
