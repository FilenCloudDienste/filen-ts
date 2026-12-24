import { refuseOffline } from "@/lib/refuseOffline"
import {
	isDirectoryRunRow,
	transferById,
	useTransfersStore,
	type FailedDirectory,
	type Transfer
} from "@/features/transfers/store/useTransfersStore"

// Running a failed transfer again, from what its row kept (Transfer.retry): the user's own request, so no retry
// policy of the SDK's is repeated here. A retried row leaves the list in the tick its new run adds its own, and stays
// when that run never starts (no storage left, a dismissed prompt or save picker). Imports nothing that starts a
// transfer, so the upload runners can offer it (retryActions.ts starts them for a row).

// A file to upload and the directory it goes into, null for the root.
export interface UploadTarget {
	file: File
	parentUuid: string | null
}

// What a new run tells of the rows it re-runs, by their index in what it was given (all of them without): `taken` once it
// holds them or has nothing of them left to run, false once it refused them.
export type RetrySettle = (taken: boolean, indexes?: readonly number[]) => void
export type StartFileUploads = (uploads: UploadTarget[], settle: RetrySettle) => Promise<void>
export type StartDirectoryUploads = (directories: FailedDirectory[], settle: RetrySettle) => Promise<void>

// Failed rows whose new run has neither taken nor refused them yet. They still show Retry, which must not start them twice.
const pending = new Set<string>()

// A failed offline-store row retries through the store by its item (nativeTransfers.ts's retryOfflineRows).
export function canRetry(transfer: Transfer): boolean {
	return transfer.status === "error" && (transfer.retry !== undefined || transfer.offlineItem !== undefined)
}

// A failed desktop app open-in-app save, the only native upload left: it read a path the page never held, so the picker
// opens on its directory instead. No other upload without a source can be picked again: what it sent was made by the page
// (a video export), or picking it would leave its purpose behind (a chat attachment).
export function canUploadAgain(transfer: Transfer): boolean {
	return (
		transfer.native === true &&
		transfer.direction === "upload" &&
		transfer.status === "error" &&
		transfer.retry === undefined &&
		!isDirectoryRunRow(transfer)
	)
}

// The rows a retry may start now.
export function startableRows(rows: readonly Transfer[]): Transfer[] {
	return rows.filter(row => canRetry(row) && !pending.has(row.id))
}

// Starts a new run for failed `rows` (startableRows), holding off any other retry of each until the run took or refused
// it, or ended. `start` runs synchronously: a save picker needs the click.
export async function runRetry(rows: readonly Transfer[], start: (settle: RetrySettle) => Promise<void>): Promise<void> {
	const open = new Set(rows.map(row => row.id))

	function release(ids: Iterable<string>): void {
		for (const id of ids) {
			if (open.delete(id)) {
				pending.delete(id)
			}
		}
	}

	for (const id of open) {
		pending.add(id)
	}

	try {
		await start((taken, indexes) => {
			const settled = indexes === undefined ? rows : indexes.flatMap(index => rows[index] ?? [])

			release(settled.map(row => row.id))

			if (taken) {
				removeRetried(settled)
			}
		})
	} finally {
		release(open)
	}
}

// Takes rows a new run holds out of the list. Directories that failed onto a running upload's last row since it was
// retried (failRunDirectory) stay on it.
function removeRetried(rows: readonly Transfer[]): void {
	const store = useTransfersStore.getState()
	const gone = new Set<string>()

	for (const row of rows) {
		const current = transferById(store.transfers, row.id)?.retry

		if (row.retry?.kind === "directory" && current?.kind === "directory" && current.directories.length > row.retry.directories.length) {
			const directories = current.directories.slice(row.retry.directories.length)

			store.setRetry(row.id, { ...current, directories })
			store.setSize(
				row.id,
				directories.reduce((sum, directory) => sum + directory.files.reduce((bytes, entry) => bytes + entry.file.size, 0), 0)
			)
		} else {
			gone.add(row.id)
		}
	}

	if (gone.size > 0) {
		store.removeMany(gone)
	}
}

// Re-runs the retryable upload rows: the files together, each into the directory it went to, and the failed directories
// together. Either ends in one summary.
export function retryUploadRows(rows: readonly Transfer[], start: StartFileUploads, startDirectories?: StartDirectoryUploads): void {
	const fileRows: Transfer[] = []
	const uploads: UploadTarget[] = []
	const directoryRows: Transfer[] = []
	const directories: FailedDirectory[] = []

	for (const row of startableRows(rows)) {
		if (row.retry?.kind === "directory") {
			directoryRows.push(row)
			directories.push(...row.retry.directories)
		} else if (row.retry?.kind === "upload") {
			fileRows.push(row)
			uploads.push({ file: row.retry.file, parentUuid: row.parentUuid })
		}
	}

	if (uploads.length > 0) {
		void runRetry(fileRows, settle => start(uploads, settle))
	}

	if (directories.length > 0 && startDirectories !== undefined) {
		void runRetry(directoryRows, settle => startDirectories(directories, settle))
	}
}

// The summary toast's "Retry failed" for the upload runs `batchIds`: the retryable failed rows they left, read again
// when clicked (one removed meanwhile stays removed). Undefined when none can be retried. Only the page's own runs
// offer it, whose rows are never native (a native group's summary has no Retry).
// `startDirectories`: a directory upload's, the only one that leaves directory rows.
export function retryFailedRuns(
	batchIds: ReadonlySet<string>,
	start: StartFileUploads,
	startDirectories?: StartDirectoryUploads
): (() => void) | undefined {
	function failedRows(): Transfer[] {
		return useTransfersStore
			.getState()
			.transfers.filter(transfer => transfer.batch !== undefined && batchIds.has(transfer.batch.id) && canRetry(transfer))
	}

	if (failedRows().length === 0) {
		return undefined
	}

	return () => {
		if (!refuseOffline()) {
			retryUploadRows(failedRows(), start, startDirectories)
		}
	}
}
