import { refuseOffline } from "@/lib/refuseOffline"
import { isDirectoryRunRow, useTransfersStore, type FailedDirectory, type Transfer } from "@/features/transfers/store/useTransfersStore"

// Running a failed transfer again, from what its row kept (Transfer.retry): the user's own request, so no retry
// policy of the SDK's is repeated here. A retried row leaves the list; the new run adds its own. Imports nothing that
// starts a transfer, so the upload runners can offer it (retryActions.ts starts them for a row).

export type StartFileUploads = (files: File[], parentUuid: string | null) => void
export type StartDirectoryUploads = (directories: FailedDirectory[]) => void

// What the failed directory rows among `rows` retry, together: they end in one summary.
export function failedDirectoriesOf(rows: readonly Transfer[]): FailedDirectory[] {
	return rows.flatMap(row => (row.retry?.kind === "directory" ? row.retry.directories : []))
}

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

// Re-runs the retryable file rows into the directory each went to, one run per directory, and takes them, the failed
// directories' and the download rows out of the list. Returns the other rows among them, for the caller to start (a
// native row leaves the list once main re-issued it, a video export's with its new run).
export function retryUploadRows(rows: readonly Transfer[], start: StartFileUploads): Transfer[] {
	const uploads = new Map<string | null, File[]>()
	const others: Transfer[] = []
	const retried = new Set<string>()

	for (const row of rows) {
		if (row.status !== "error" || row.retry === undefined) {
			continue
		}

		if (row.retry.kind === "native" || row.retry.kind === "videoExport") {
			others.push(row)

			continue
		}

		retried.add(row.id)

		if (row.retry.kind !== "upload") {
			others.push(row)

			continue
		}

		const files = uploads.get(row.parentUuid)

		if (files === undefined) {
			uploads.set(row.parentUuid, [row.retry.file])
		} else {
			files.push(row.retry.file)
		}
	}

	if (retried.size > 0) {
		useTransfersStore.getState().removeMany(retried)
	}

	for (const [parentUuid, files] of uploads) {
		start(files, parentUuid)
	}

	return others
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
		if (refuseOffline()) {
			return
		}

		const directories = failedDirectoriesOf(retryUploadRows(failedRows(), start))

		if (directories.length > 0) {
			startDirectories?.(directories)
		}
	}
}
