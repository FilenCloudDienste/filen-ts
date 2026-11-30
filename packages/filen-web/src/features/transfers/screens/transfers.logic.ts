import { clampedRatio, isJobRunning } from "@filen/shared"
import { isActiveTransfer, isUnpausable, transfersIndexOf, type Transfer } from "@/features/transfers/store/useTransfersStore"
import type { DriveJob } from "@/features/drive/lib/driveJobs.logic"
import { NO_SYNC_ACTIVITY, type ExternalTransferRow, type SyncActivity } from "@/features/transfers/lib/externalTransfers.logic"
import {
	externalTransferGroupOf,
	groupEnd,
	groupRows,
	TRANSFER_GROUP,
	transferGroupOf,
	type TransferGroup
} from "@/features/transfers/lib/order"

// The screen's rows, the desktop app's sync and mounts ones among them, in the order every transfer list keeps
// (lib/order.ts): by state, each state in start order, which is the store's own order (rows only append), the page's
// rows before the desktop app's. Rows before `activeEnd` are still in flight (the Active section), the rest finished.
// `queued`: rows whose wait the store does not hold (a drive job waiting for the archive slot, a directory upload still
// being walked). O(n) and comparison-free, so a progress tick keeps every row in place.
export type TransfersListRow = Transfer | ExternalTransferRow

export interface TransfersDisplayList {
	rows: TransfersListRow[]
	activeEnd: number
}

export function isExternalRow(row: TransfersListRow): row is ExternalTransferRow {
	return "kind" in row
}

export function transfersListRowGroup(row: TransfersListRow, queued: ReadonlySet<string>): TransferGroup {
	return isExternalRow(row) ? externalTransferGroupOf(row) : transferGroupOf(row, queued.has(row.id))
}

export function buildTransfersDisplayList(
	transfers: readonly Transfer[],
	external: readonly ExternalTransferRow[],
	queued: ReadonlySet<string>
): TransfersDisplayList {
	const grouped = groupRows<TransfersListRow>([transfers, external], row => transfersListRowGroup(row, queued))

	return { rows: grouped.rows, activeEnd: groupEnd(grouped, TRANSFER_GROUP.paused) }
}

// Bulk-header target selection. Each helper returns exactly the id list its header button hands to
// features/transfers/lib/control.ts, and an empty return doubles as the button's own disable signal
// (`.length === 0`) — the screen never duplicates the selection rule between "what runs" and "when is
// this greyed out".

// The drive jobs that have ended. Such a job's row stays active while what it made moves to the trash,
// which can be neither paused nor stopped.
export function endedJobIds(jobs: Readonly<Record<string, DriveJob>>): Set<string> {
	const ended = new Set<string>()

	for (const job of Object.values(jobs)) {
		if (!isJobRunning(job)) {
			ended.add(job.id)
		}
	}

	return ended
}

// An active row, left out while its drive job has ended, as the row hides its own controls then.
function isControllableTransfer(transfer: Transfer, endedJobs: ReadonlySet<string>): boolean {
	return isActiveTransfer(transfer.status) && !endedJobs.has(transfer.id)
}

// Cancel-all's targets: every active transfer, paused or not — mirrors the row's own Cancel button,
// always present on an active row regardless of `paused`.
export function cancellableTransferIds(transfers: Transfer[], endedJobs: ReadonlySet<string>): string[] {
	return transfers.filter(transfer => isControllableTransfer(transfer, endedJobs)).map(transfer => transfer.id)
}

// A download the browser itself is saving that already holds bytes: stopping it leaves the partial file
// with the browser, which keeps it for its own retry.
export function leavesBrowserPartial(transfer: Transfer): boolean {
	return transfer.browserManaged === true && transfer.bytesTransferred > 0
}

// Whether Cancel all stops any such download.
export function cancelAllLeavesBrowserPartial(transfers: Transfer[], endedJobs: ReadonlySet<string>): boolean {
	return transfers.some(transfer => isControllableTransfer(transfer, endedJobs) && leavesBrowserPartial(transfer))
}

// Pause-all's targets: active AND not yet paused — an already-paused row has nothing left to pause.
export function pausableTransferIds(transfers: Transfer[], endedJobs: ReadonlySet<string>): string[] {
	return transfers
		.filter(transfer => isControllableTransfer(transfer, endedJobs) && !transfer.paused && !isUnpausable(transfer))
		.map(transfer => transfer.id)
}

// Resume-all's targets: active AND currently paused — the mirror image of pausableTransferIds.
export function resumableTransferIds(transfers: Transfer[], endedJobs: ReadonlySet<string>): string[] {
	return transfers.filter(transfer => isControllableTransfer(transfer, endedJobs) && transfer.paused).map(transfer => transfer.id)
}

// The aggregate speed/progress readout's own render gate (the rail's transfers ring tooltip, this screen's
// header) — mirrors mobile's floating pill: nothing renders while no transfer is active, even if a
// just-settled batch left a stale percent/speed sitting in the aggregate object for one more tick
// (useTransfersAggregate/computeTransfersAggregate — store/useTransfersStore.ts — never itself resets
// speed to 0 the instant the last transfer finishes; the rolling window just ages out over the next
// few seconds). A single shared predicate keeps both call sites' "when do we show this" rule in sync.
export function shouldShowTransfersAggregate(activeCount: number): boolean {
	return activeCount > 0
}

export interface TransfersRingState {
	visible: boolean
	// Nothing at all: shown only because the transfers screen is open.
	empty: boolean
	// The page's active rows, the sync transfers and the drive cache's pending uploads.
	activeCount: number
	// The page's own active rows: the speed is theirs alone.
	ownActive: boolean
	// The page holds rows, of any status.
	ownRows: boolean
	// 0-100 over the active rows and sync transfers of known size; 100 once only finished rows are left, 0 with none.
	percent: number
	// A row failed, wholly or in part, and was not cleared yet.
	failed: boolean
}

// The rail's transfers ring. Shown while the store holds any row (active, failed or finished and not yet cleared), so
// exactly while the transfers screen has something to list, and always on that screen so its own entry never vanishes
// under the pointer when the list is cleared. Rows live in memory and leave on "Clear finished", a row's remove, or a
// reload. In the desktop app it also shows while sync moves files or the drive's cache has uploads pending, from what
// reaches the page without subscribing (externalTransfers.logic.ts): sync's bytes count towards the ring, the drive's
// uploads only keep it up, as their bytes are not known without the 1 s stats poll. Read off the rows' index,
// so a progress tick costs it nothing however many rows there are.
export function transfersRingState(
	transfers: readonly Transfer[],
	onTransfersScreen: boolean,
	sync: SyncActivity = NO_SYNC_ACTIVITY,
	mountsPending = 0
): TransfersRingState {
	// computeTransfersAggregate's rule: a row of unknown size (a zip still walking its tree) has no share.
	const { activeCount: ownActive, activeTransferred, activeSize, failedCount } = transfersIndexOf(transfers)
	const transferred = sync.bytes + activeTransferred
	const total = sync.total + activeSize
	const failed = failedCount > 0
	const activeCount = ownActive + sync.count + mountsPending
	const empty = transfers.length === 0 && activeCount === 0

	return {
		visible: onTransfersScreen || !empty,
		empty,
		activeCount,
		ownActive: ownActive > 0,
		ownRows: transfers.length > 0,
		percent: empty ? 0 : activeCount === 0 ? 100 : clampedRatio(transferred, total, 100),
		failed
	}
}
