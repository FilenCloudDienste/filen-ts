import { isJobRunning } from "@filen/shared"
import { jobRevealItem, type DriveJob } from "@/features/drive/lib/driveJobs.logic"
import type { DriveItem } from "@/features/drive/lib/item"
import { isActiveTransfer, isDriveJobDirection, isUnpausable, type Transfer } from "@/features/transfers/store/useTransfersStore"
import { offersNativeReveal } from "@/features/transfers/components/transferRow.logic"
import { hasClosest } from "@/lib/domTarget"

// A transfer row's marker: its transfer's id (transferRow.tsx).
export const TRANSFER_ROW_ATTRIBUTE = "data-transfer-id"

// The transfer whose row itself holds focus, or null: a key pressed on one of the row's buttons is that button's.
export function focusedTransferId(target: EventTarget | null): string | null {
	if (!hasClosest(target)) {
		return null
	}

	const row = target.closest(`[${TRANSFER_ROW_ATTRIBUTE}]`)

	return row === target ? row.getAttribute(TRANSFER_ROW_ATTRIBUTE) : null
}

// Where focus goes once a prompt closes (its finalFocus). A prompt the focused row's own key opened gives it back to the
// list's row in the Tab order: that row, or the one in its place once it is gone. The prompt's own default does not, as
// the button it focuses first is all it remembers.
export function rowPromptFocus(fromRow: boolean): HTMLElement | true {
	return (fromRow ? document.querySelector<HTMLElement>(`[${TRANSFER_ROW_ATTRIBUTE}][tabindex="0"]`) : null) ?? true
}

// What a row's keys may do, the same gates its buttons show under (transferRow.tsx): an active row pauses and
// cancels unless its job already ended (what it made is moving to the trash), a browser-managed or offline-store
// download never pauses; a finished row is removed, and opens where it landed when that is known: an item in the drive,
// or the file the desktop app saved.
export type TransferRowCommand = "pause" | "cancel" | "remove" | "reveal" | "details"

export function transferRowCommands(transfer: Transfer, job: DriveJob | undefined): ReadonlySet<TransferRowCommand> {
	const commands = new Set<TransferRowCommand>()
	const isJob = isDriveJobDirection(transfer.direction)

	if (isJob && job !== undefined) {
		commands.add("details")
	}

	if (isActiveTransfer(transfer.status)) {
		if (isJob && job !== undefined && !isJobRunning(job)) {
			return commands
		}

		if (!isUnpausable(transfer)) {
			commands.add("pause")
		}

		commands.add("cancel")

		return commands
	}

	commands.add("remove")

	if (offersNativeReveal(transfer) || landedRevealItem(transfer, isJob ? job : undefined) !== null) {
		commands.add("reveal")
	}

	return commands
}

// Where a finished transfer's "Show in directory" goes: the landed upload's file, or a job's own result.
export function landedRevealItem(transfer: Transfer, job: DriveJob | undefined): DriveItem | null {
	if (transfer.status !== "done" && transfer.status !== "completedWithErrors") {
		return null
	}

	return transfer.item ?? (job === undefined ? null : jobRevealItem(job))
}
