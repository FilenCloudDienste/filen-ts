import { clampedRatio } from "@filen/shared"
import { driveJobRate, type DriveJob } from "@/features/drive/lib/driveJobs.logic"
import {
	computeTransfersSpeed,
	positionOf,
	transferById,
	transfersIndexOf,
	type ParentUnits,
	type SpeedSample,
	type TransfersStore,
	type UploadBatch
} from "@/features/transfers/store/useTransfersStore"
import { steadyEtaSeconds } from "@/features/transfers/components/transferRow.logic"
import { groupRows, TRANSFER_GROUP, transferGroupOf, type TransferGroup } from "@/features/transfers/lib/order"
import { ROW_HEIGHT, TILE_ROW_HEIGHT } from "@/features/drive/lib/gridLayout"
import type { DriveViewMode } from "@/features/drive/lib/preferences"

// Uploads and drive jobs running into a directory, as the rows its listing shows above its items. A unit
// is one plain upload (a transfer), one directory upload's top-level directory (a run, however many files
// it holds) or one drive job (its single transfers row). Up to MAX_UNIT_ROWS running units get a row each
// and more fold into one summary row; failed uploads the same, below them (a failed job is its card's to
// report). Running rows go in the order every transfer list keeps (lib/order.ts): moving, then waiting
// their turn, then paused. Rows are keyed by string so the listing's membership read compares shallowly and
// changes only when a row comes, goes, changes state or a group crosses the threshold, never on a progress
// tick.
// Plain uploads and jobs are read off the rows' index (transfersIndexOf), so no read walks the rows.
export type PendingRowKey =
	| `upload:${string}`
	| `failedUpload:${string}`
	| `directory:${string}`
	| `failedDirectory:${string}`
	| `job:${string}`
	| "uploading"
	| "failed"

export type PendingRowKind = "upload" | "failedUpload" | "directory" | "failedDirectory" | "job" | "uploading" | "failed"

export function parsePendingRowKey(key: PendingRowKey): { kind: PendingRowKind; id: string } {
	const index = key.indexOf(":")

	if (index === -1) {
		return { kind: key === "uploading" ? "uploading" : "failed", id: "" }
	}

	const kind = key.slice(0, index)

	return {
		kind: kind === "upload" || kind === "failedUpload" || kind === "directory" || kind === "job" ? kind : "failedDirectory",
		id: key.slice(index + 1)
	}
}

const MAX_UNIT_ROWS = 3

export type PendingUploadsState = Pick<TransfersStore, "transfers" | "uploadBatches" | "batchSpeedSamples">

const NO_UNITS: ParentUnits = { uploads: new Set(), failed: new Set(), jobs: new Set() }

function unitsInto(state: PendingUploadsState, parentUuid: string | null): ParentUnits {
	return transfersIndexOf(state.transfers).units.get(parentUuid) ?? NO_UNITS
}

function isDirectoryRunInto(batch: UploadBatch, parentUuid: string | null): boolean {
	return batch.ref.directoryName !== undefined && batch.ref.parentUuid === parentUuid
}

// A cancelled run starts nothing more and its files are on their way out: it leaves the listing at once.
function isLiveRun(batch: UploadBatch): boolean {
	return batch.running && !batch.cancelled
}

// A directory run that ended with failures stays as a failed unit until dismissed.
function isFailedDirectoryRun(batch: UploadBatch): boolean {
	return !batch.running && batch.failed > 0
}

interface UnitCounts {
	running: number
	failed: number
}

function countUnits(state: PendingUploadsState, parentUuid: string | null): UnitCounts {
	const units = unitsInto(state, parentUuid)
	let running = units.uploads.size + units.jobs.size
	let failed = units.failed.size

	for (const id in state.uploadBatches) {
		const batch = state.uploadBatches[id]

		if (batch === undefined || !isDirectoryRunInto(batch, parentUuid)) {
			continue
		}

		if (isLiveRun(batch)) {
			running++
		} else if (isFailedDirectoryRun(batch)) {
			failed++
		}
	}

	return { running, failed }
}

// The block's height for `rows` rows, which the listing reserves above its items: list rows are ROW_HEIGHT
// tall, tiles fill tile rows.
export function pendingBlockHeight(rows: number, viewMode: DriveViewMode, columns: number): number {
	return viewMode === "list" ? rows * ROW_HEIGHT : Math.ceil(rows / columns) * TILE_ROW_HEIGHT
}

function rowsFor(units: number): number {
	return units > MAX_UNIT_ROWS ? 1 : units
}

// What the listing reads: how many rows there are, which sizes the space they take above the items. A
// number, so a progress tick never re-renders the listing. Allocates nothing.
export function pendingRowCount(state: PendingUploadsState, parentUuid: string | null): number {
	const { running, failed } = countUnits(state, parentUuid)

	return rowsFor(running) + rowsFor(failed)
}

// The rows, running units first by state (directory runs, then plain uploads and drive jobs, each in start
// order, within a state), failed after. Only the few rows it gives are ever put in order. `waitingJobs`: the
// drive jobs waiting for the archive slot, which their jobs hold rather than their rows.
export function pendingUploadRowKeys(
	state: PendingUploadsState,
	parentUuid: string | null,
	waitingJobs: ReadonlySet<string>
): PendingRowKey[] {
	const { running, failed } = countUnits(state, parentUuid)
	const keys: PendingRowKey[] = []

	if (running > MAX_UNIT_ROWS) {
		keys.push("uploading")
	} else if (running > 0) {
		const units: PendingRowKey[] = []

		pushUnitRows(state, parentUuid, units, "running")
		keys.push(...groupRows([units], key => pendingRowGroup(state, key, waitingJobs)).rows)
	}

	if (failed > MAX_UNIT_ROWS) {
		keys.push("failed")
	} else if (failed > 0) {
		pushUnitRows(state, parentUuid, keys, "failed")
	}

	return keys
}

function pushUnitRows(state: PendingUploadsState, parentUuid: string | null, keys: PendingRowKey[], kind: "running" | "failed"): void {
	for (const id in state.uploadBatches) {
		const batch = state.uploadBatches[id]

		if (batch === undefined || !isDirectoryRunInto(batch, parentUuid)) {
			continue
		}

		if (kind === "running" && isLiveRun(batch)) {
			keys.push(`directory:${id}`)
		} else if (kind === "failed" && isFailedDirectoryRun(batch)) {
			keys.push(`failedDirectory:${id}`)
		}
	}

	const units = unitsInto(state, parentUuid)
	const rows: { position: number; key: PendingRowKey }[] = []

	if (kind === "running") {
		for (const id of units.uploads) {
			rows.push({ position: positionOf(state.transfers, id), key: `upload:${id}` })
		}

		for (const id of units.jobs) {
			rows.push({ position: positionOf(state.transfers, id), key: `job:${id}` })
		}
	} else {
		for (const id of units.failed) {
			rows.push({ position: positionOf(state.transfers, id), key: `failedUpload:${id}` })
		}
	}

	// Start order, which is the rows' own.
	rows.sort((a, b) => a.position - b.position)

	for (const row of rows) {
		keys.push(row.key)
	}
}

// The id the order follows a row by (useGroupMoves): its unit's, which a failed upload or directory run keeps though its
// key, and so its row, changes.
export function pendingRowOrderId(key: PendingRowKey): string {
	const { kind, id } = parsePendingRowKey(key)

	switch (kind) {
		case "failedUpload":
			return `upload:${id}`
		case "failedDirectory":
			return `directory:${id}`
		default:
			return key
	}
}

// A row's state in the order (lib/order.ts): a directory run waits while it is walked, a job while its job waits for
// the archive slot.
export function pendingRowGroup(state: PendingUploadsState, key: PendingRowKey, waitingJobs: ReadonlySet<string>): TransferGroup {
	const { kind, id } = parsePendingRowKey(key)

	switch (kind) {
		case "uploading":
			return TRANSFER_GROUP.active
		case "failed":
		case "failedUpload":
		case "failedDirectory":
			return TRANSFER_GROUP.failed
		case "directory": {
			const row = transferById(state.transfers, id)
			const scanning = state.uploadBatches[id]?.scanning === true

			return row === undefined ? (scanning ? TRANSFER_GROUP.queued : TRANSFER_GROUP.active) : transferGroupOf(row, scanning)
		}
		default: {
			const row = transferById(state.transfers, id)

			return row === undefined ? TRANSFER_GROUP.active : transferGroupOf(row, waitingJobs.has(id))
		}
	}
}

export interface PendingGroupFigures {
	// Files still uploading.
	files: number
	// Drive jobs still running.
	jobs: number
	// Bytes of the files still counted, net of failed ones, and how many of them moved.
	bytes: number
	transferred: number
}

function addRun(figures: PendingGroupFigures, batch: UploadBatch): void {
	figures.files += batch.files - batch.settledFiles
	figures.bytes += batch.bytes - batch.failedBytes
	figures.transferred += batch.transferred
}

function isRunningInto(batch: UploadBatch | undefined, parentUuid: string | null): batch is UploadBatch {
	return batch !== undefined && isLiveRun(batch) && batch.ref.parentUuid === parentUuid
}

// The summary row and the scrolled-away bar: every running run and drive job into the directory (the summary
// stands only when all of its running units are folded into it). Read off the runs' own totals, so its
// cost does not grow with the number of files. Speeds are left to the row: they read the clock, which a
// store selector must not.
export function pendingSummaryFigures(state: PendingUploadsState, parentUuid: string | null): PendingGroupFigures {
	const figures: PendingGroupFigures = { files: 0, jobs: 0, bytes: 0, transferred: 0 }

	for (const id in state.uploadBatches) {
		const batch = state.uploadBatches[id]

		if (isRunningInto(batch, parentUuid)) {
			addRun(figures, batch)
		}
	}

	for (const id of unitsInto(state, parentUuid).jobs) {
		const job = transferById(state.transfers, id)

		if (job !== undefined) {
			figures.jobs += 1
			figures.bytes += job.size
			figures.transferred += job.bytesTransferred
		}
	}

	return figures
}

// The summary's upload speed windows, one per running run into the directory; each keeps its identity
// until its own run moves. Drive jobs carry their rate on their job instead (pendingJobSpeed).
export function pendingSummarySamples(state: PendingUploadsState, parentUuid: string | null): (readonly SpeedSample[])[] {
	const samples: (readonly SpeedSample[])[] = []

	for (const id in state.uploadBatches) {
		const windowSamples = state.batchSpeedSamples[id]

		if (windowSamples !== undefined && isRunningInto(state.uploadBatches[id], parentUuid)) {
			samples.push(windowSamples)
		}
	}

	return samples
}

// The running drive jobs into the directory, by job id.
export function pendingJobIds(state: PendingUploadsState, parentUuid: string | null): string[] {
	return [...unitsInto(state, parentUuid).jobs]
}

// Their combined speed, off each job's own rate, which also counts the files it has not reached yet.
export function pendingJobSpeed(jobs: Readonly<Record<string, DriveJob>>, ids: readonly string[]): number {
	let speed = 0

	for (const id of ids) {
		const job = jobs[id]
		const rate = job === undefined ? null : driveJobRate(job)

		speed += rate?.bytesPerSecond ?? 0
	}

	return speed
}

// One directory run's row.
export function pendingRunFigures(state: PendingUploadsState, batchId: string): PendingGroupFigures {
	const figures: PendingGroupFigures = { files: 0, jobs: 0, bytes: 0, transferred: 0 }
	const batch = state.uploadBatches[batchId]

	if (batch !== undefined) {
		addRun(figures, batch)
	}

	return figures
}

// The combined speed of a group's runs.
export function pendingGroupSpeed(samples: readonly (readonly SpeedSample[])[], now: number = Date.now()): number {
	let speed = 0

	for (const windowSamples of samples) {
		speed += computeTransfersSpeed(windowSamples, now)
	}

	return speed
}

// The failed summary row's count: failed units into the directory.
export function pendingFailedCount(state: PendingUploadsState, parentUuid: string | null): number {
	return countUnits(state, parentUuid).failed
}

// The running units into the directory. A directory run counts from its start, before its walk found a file and
// for as long as a tree without any takes.
export function pendingRunningUnits(state: PendingUploadsState, parentUuid: string | null): number {
	return countUnits(state, parentUuid).running
}

// What a group's running line counts: its files and drive jobs, or its units while it has no file to count.
// Zero once nothing runs.
export function pendingRunningCount(figures: Pick<PendingGroupFigures, "files" | "jobs">, units: number): number {
	return figures.files === 0 ? units : figures.files + figures.jobs
}

export interface PendingGroupProgress {
	percent: number
	etaSeconds: number | null
}

// A group's 0-100 percent and its time left at `speed`, stepped like a transfer row's.
export function pendingGroupProgress(figures: PendingGroupFigures, speed: number): PendingGroupProgress {
	const left = Math.max(0, figures.bytes - figures.transferred)

	return {
		percent: clampedRatio(figures.transferred, figures.bytes, 100),
		etaSeconds: speed > 0 && figures.bytes > 0 ? steadyEtaSeconds(left / speed) : null
	}
}

export interface PendingTargets {
	transferIds: Set<string>
	batchIds: Set<string>
	// Drive jobs, which stop through their own cancel and keep what they made.
	jobIds: Set<string>
}

function emptyTargets(): PendingTargets {
	return { transferIds: new Set(), batchIds: new Set(), jobIds: new Set() }
}

// What a row's Cancel stops: the upload itself, a directory run with its running files, or every running
// upload and drive job into the directory. Runs are marked too, so they start nothing more. A job row's
// own Cancel asks through the job's prompt instead (DriveJobCancelDialog).
export function pendingCancelTargets(state: PendingUploadsState, key: PendingRowKey, parentUuid: string | null): PendingTargets {
	const targets = emptyTargets()
	const { kind, id } = parsePendingRowKey(key)

	if (kind === "upload") {
		targets.transferIds.add(id)

		return targets
	}

	// A directory run stops through its own row, which stands for all of its files.
	if (kind === "directory") {
		targets.batchIds.add(id)
		targets.transferIds.add(id)

		return targets
	}

	if (kind !== "uploading") {
		return targets
	}

	for (const batchId in state.uploadBatches) {
		const batch = state.uploadBatches[batchId]

		if (batch?.running === true && batch.ref.parentUuid === parentUuid) {
			targets.batchIds.add(batchId)

			if (batch.ref.directoryName !== undefined) {
				targets.transferIds.add(batchId)
			}
		}
	}

	const units = unitsInto(state, parentUuid)

	for (const transferId of units.uploads) {
		const batchId = transferById(state.transfers, transferId)?.batch?.id

		if (batchId !== undefined && targets.batchIds.has(batchId)) {
			targets.transferIds.add(transferId)
		}
	}

	for (const jobId of units.jobs) {
		targets.jobIds.add(jobId)
	}

	return targets
}

// What a failed row's Dismiss removes: the failed upload, the failed directory run, or every failed unit
// into the directory.
export function pendingDismissTargets(state: PendingUploadsState, key: PendingRowKey, parentUuid: string | null): PendingTargets {
	const targets = emptyTargets()
	const { kind, id } = parsePendingRowKey(key)

	if (kind === "failedUpload") {
		targets.transferIds.add(id)
	} else if (kind === "failedDirectory") {
		targets.batchIds.add(id)
	} else if (kind === "failed") {
		for (const batchId in state.uploadBatches) {
			const batch = state.uploadBatches[batchId]

			if (batch !== undefined && isDirectoryRunInto(batch, parentUuid) && isFailedDirectoryRun(batch)) {
				targets.batchIds.add(batchId)
			}
		}

		for (const transferId of unitsInto(state, parentUuid).failed) {
			targets.transferIds.add(transferId)
		}
	}

	return targets
}

// What the summary's stopped jobs leave: a copy or an extract keeps what it already made, a compress nothing.
export type PendingCancelKept = "copied" | "extracted" | "copiedOrExtracted" | null

export type PendingCancelSubject = { name: string } | { files: number; jobs: number; kept: PendingCancelKept; archives: number }

function runningJobsInto(state: PendingUploadsState, parentUuid: string | null): { kept: PendingCancelKept; archives: number } {
	let copied = false
	let extracted = false
	let archives = 0

	for (const id of unitsInto(state, parentUuid).jobs) {
		const direction = transferById(state.transfers, id)?.direction

		copied ||= direction === "copy"
		extracted ||= direction === "extract"
		archives += direction === "compress" ? 1 : 0
	}

	return { kept: copied && extracted ? "copiedOrExtracted" : copied ? "copied" : extracted ? "extracted" : null, archives }
}

// What a row's Cancel confirm names: the upload's or directory's name, or for the summary how many files
// still upload and drive jobs still run, and what those jobs leave. Both are zero while only directory runs
// without files are left. Null once there is nothing left to cancel, which closes the confirm.
export function pendingCancelSubject(
	state: PendingUploadsState,
	key: PendingRowKey,
	parentUuid: string | null
): PendingCancelSubject | null {
	const { kind, id } = parsePendingRowKey(key)

	switch (kind) {
		case "upload": {
			const transfer = transferById(state.transfers, id)

			return transfer?.status === "uploading" ? { name: transfer.name } : null
		}
		case "directory": {
			const batch = state.uploadBatches[id]

			return batch?.running === true && !batch.cancelled && batch.ref.directoryName !== undefined
				? { name: batch.ref.directoryName }
				: null
		}
		case "uploading": {
			const { files, jobs } = pendingSummaryFigures(state, parentUuid)

			return files > 0 || pendingRunningUnits(state, parentUuid) > 0 ? { files, jobs, ...runningJobsInto(state, parentUuid) } : null
		}
		default:
			return null
	}
}
