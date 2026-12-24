import path from "node:path"
import type * as Napi from "@filen/sdk-rs"
import type {
	DesktopOfflineEntry,
	DesktopOfflineItem,
	DesktopOfflineSearchWithin,
	DesktopOfflineUuids,
	DesktopTransferError,
	DesktopTransferOutcome
} from "@filen/shared/desktop"
import { isListingDegraded, isNetworkClassErrorKind, isTlsVerificationErrorKind, nameCollisionKey } from "@filen/shared/offlineRules"
import { SdkShapeError } from "@filen/shared/sdkShapes"
import type { FromNative, NativeOpArgs } from "../../shared/nativeProtocol.ts"
import { offlineDbPath, offlineFilePath, offlineFilesDir, offlinePartPath, offlineStagingDir } from "../../shared/offlineLayout.ts"
import { classifyTransfer, classifyTransferItem, errorKindName, isCancelled, TransferCommitError } from "../transferErrors.ts"
import {
	isCorruptError,
	type OfflineDb,
	type OfflineEntryPatch,
	type OfflineEntryRow,
	type OfflineItemRow,
	openOfflineDb,
	wipeOfflineStore
} from "./db.ts"
import { itemRowOf, type ListedFile, listingRows, markTarget, offlineEntryOf, offlineItemOf } from "./entries.ts"
import { type DriveMetaPatch, type DriveTouch, driveIdVerdict, OFFLINE_EVENT_TYPES, touchOf } from "./events.ts"
import { createOfflineExporter, type OfflineExporter } from "./export.ts"
import { createOfflineFeed } from "./feed.ts"
import { createOfflineFiles, OFFLINE_DIR_MODE, type OfflineFs } from "./files.ts"
import { type ReconcileDeps, reconcileOwn, reconcileParent, reconcileShared, reconcileTree, verifyDisk } from "./reconcile.ts"
import {
	createOfflineScheduler,
	jobKey,
	OFFLINE_FAILED_PASS_RETRY_MS,
	OFFLINE_ID_FLUSH_MS,
	OFFLINE_OVERDUE_DELAY_MS,
	OFFLINE_SAFETY_MS,
	OFFLINE_SHARED_MIN_GAP_MS,
	OFFLINE_SHARED_MS,
	type OfflineJob
} from "./schedule.ts"
import type { OfflineDownloadClient, OfflineListClient, OfflineSdk } from "./sdk.ts"

// The offline store: marked drive items kept as files/<uuid> with their metadata in SQLite. Every pass and download
// runs on one serial queue; the SDK parallelises inside a call. Reads answer from SQLite alone.

export interface OfflineEngineDeps {
	sdk: OfflineSdk
	sync: OfflineListClient
	transfers: OfflineDownloadClient
	dir: string
	fs: OfflineFs
	post(message: FromNative): void
	onAuthFailed(): void
	now(): number
	log: { info(message: string): void; warn(message: string): void }
	// Which names a directory export skips; the host's own by default.
	platform?: NodeJS.Platform
}

export interface OfflineEngine {
	// Opens the store when its database exists, sweeps, posts the snapshot, queues unfinished items, starts the listener.
	start(): Promise<void>
	mark(items: NativeOpArgs<"offlineMark">["items"]): void
	cancel(ids: readonly string[]): void
	unmark(uuids: readonly string[]): Promise<void>
	items(): DesktopOfflineItem[]
	list(uuid: string): DesktopOfflineEntry[] | null
	search(query: string, limit: number, within: DesktopOfflineSearchWithin | null): DesktopOfflineEntry[]
	removeAll(): Promise<void>
	syncNow(): void
	retry(uuids: readonly string[]): void
	missing(uuid: string): void
	// The network may be back (main's reconnectSocket nudge): a parked queue runs again.
	resume(): void
	// The tree's last pass ended without an item error and nothing touched it since (in memory, this run).
	passOk(root: string): boolean
	// Directory downloads served from the store (the transfer registry's).
	exporter(): OfflineExporter
	close(): Promise<void>
}

type MarkItem = NativeOpArgs<"offlineMark">["items"][number]

// One registration of the socket listener; a connect read in flight belongs to it.
interface Registration {
	abort: AbortController
	handle: Napi.ListenerHandle | null
	connecting: boolean
	connectAgain: boolean
}

// A row of a mark not settled yet.
interface Mark {
	item: MarkItem
	uuid: string
	controller: Napi.ManagedAbortController | null
	// This row inserted the item (it is its own, not "already offline").
	inserted: boolean
	// The first store's directory download ran; a re-run fetches only what is missing, file by file.
	staged: boolean
}

interface RowProgress {
	id: string
	size: number
	bytes: number
}

// One job's work on one item.
interface Run {
	root: string
	// The job's signal, also aborted by a store reset (`stopper`).
	signal: AbortSignal
	stopper: AbortController
	generation: number
	controller: Napi.ManagedAbortController
	future: Napi.ManagedFuture
	row: RowProgress | null
	// A network-class or TLS failure: the job ends "offline" and runs again.
	offline: boolean
	// The first localFull or storageFull (or a failure that ends the item): no more downloads.
	stop: DesktopTransferError | null
	failed: number
	firstFailure: DesktopTransferError | null
	// The listing left entries out or some did not decode: the row says so, the item stays usable.
	degraded: boolean
	// Items found inside this tree, by uuid, with their path in it; their entries are re-rooted when the run finishes.
	absorbed: Map<string, string>
	// The listed rows of entries the absorbed items still root.
	foreign: OfflineEntryRow[]
}

type Verdict =
	| { kind: "offline" }
	| { kind: "cancelled" }
	| { kind: "stop"; error: DesktopTransferError }
	| { kind: "failed"; error: DesktopTransferError }

const UNAVAILABLE: DesktopTransferError = { code: "hostUnavailable" }

const ZERO_TOTALS = { items: 0, errors: 0, totalBytes: 0 }

function emptyUuids(): DesktopOfflineUuids {
	return { files: [], directories: [], roots: [] }
}

function describe(error: DesktopTransferError): string {
	return `${error.code}${error.kind === undefined ? "" : ` (${error.kind})`}`
}

function inside(dir: string, target: string): boolean {
	const relative = path.relative(dir, target)

	return (
		path.isAbsolute(target) &&
		relative !== "" &&
		relative !== ".." &&
		!relative.startsWith(`..${path.sep}`) &&
		!path.isAbsolute(relative)
	)
}

// The key under which a case-insensitive disk may hold two staged paths as one. Fuller than nameCollisionKey (the shared
// name key of adoption, which stays as it is): lower → upper → lower also merges what case folding merges and
// toLowerCase alone does not (ς/σ, ſ/s, ϐ/β). Merging too much only downloads a file directly instead of staged.
function stagingKey(relative: string): string {
	return relative.normalize("NFC").toLowerCase().toUpperCase().toLowerCase()
}

// The listed files a case-insensitive or normalising disk could merge with another entry: the name key of the whole
// relative path repeats, for the file itself or for any directory above it (sibling directories `Docs` and `docs`
// become one directory there, so their files share paths). Files and directories count together.
function collisions(dirs: readonly OfflineEntryRow[], files: readonly ListedFile[]): Set<string> {
	const counts = new Map<string, number>()
	const keyed: { uuid: string; key: string }[] = []

	const count = (key: string): void => {
		counts.set(key, (counts.get(key) ?? 0) + 1)
	}

	for (const row of dirs) {
		count(stagingKey(row.path))
	}

	for (const { row } of files) {
		if (row !== null) {
			const key = stagingKey(row.path)

			count(key)
			keyed.push({ uuid: row.uuid, key })
		}
	}

	const colliding = new Set<string>()

	for (const { uuid, key } of keyed) {
		let repeated = (counts.get(key) ?? 0) > 1

		// "/" is never part of a name, and NFC leaves it a boundary, so each prefix up to one is an ancestor's key.
		for (let at = key.indexOf("/"); !repeated && at !== -1; at = key.indexOf("/", at + 1)) {
			repeated = (counts.get(key.slice(0, at)) ?? 0) > 1
		}

		if (repeated) {
			colliding.add(uuid)
		}
	}

	return colliding
}

export function createOfflineEngine(deps: OfflineEngineDeps): OfflineEngine {
	const { sdk, sync, transfers, dir, fs, log } = deps
	const files = createOfflineFiles(dir, fs)
	const feed = createOfflineFeed(deps.post)
	const marks = new Map<string, Mark>()
	// Callers waiting for a job to have run (unmark, removeAll).
	const waiters = new Map<OfflineJob, () => void>()
	let store: OfflineDb | null = null
	let opening: Promise<OfflineDb | null> | null = null
	// Set for this run when the store cannot be opened (a newer schema, a failed migration).
	let unavailable = false
	// Bumped when the store is reset: a run of an older one stops.
	let generation = 0
	let closing = false
	let authReported = false
	let started = false
	// Jobs wait for start()'s sweep, which must not race a download.
	let ready: Promise<void> = Promise.resolve()
	// The runs waiting on the SDK, which a store reset stops.
	const runs = new Set<Run>()
	// Unmark jobs that empty the store's directories once they ran (removeAll).
	const sweepAfter = new WeakSet<OfflineJob>()
	// The uuids of each unmark job: covers() asks once per queued job.
	const unmarkSets = new WeakMap<OfflineJob, Set<string>>()
	// Aborted by a store reset: the reconcile passes running.
	const stoppers = new Set<AbortController>()
	// The socket listener (separate from the notifier's), registered while an item exists; `active` once its counters
	// and timers are set up.
	let listening: Registration | null = null
	let active = false
	// The last drive message id followed, persisted at most every OFFLINE_ID_FLUSH_MS while dirty and on close.
	let lastId: bigint | null = null
	// A stored id that does not parse: what it stood for is unknown, so the next id read is a gap, not a first.
	let idUnreadable = false
	let idDirty = false
	let flushTimer: ReturnType<typeof setTimeout> | null = null
	const passOk = new Map<string, boolean>()
	// The passes whose listing is running, by job key: an event edited in place under one re-lists it after, as that
	// listing read the state before the edit and writes it back.
	const listingNow = new Map<string, OfflineJob>()
	// The passes that listed while no event id was followed, by job key: events between their listing and the first id
	// read are not known to be followed, so they list again once one is.
	const unanchored = new Map<string, OfflineJob>()
	// Per tree, how often a job for it was queued or debounced: a pass records passOk only when it did not change.
	const touchedCount = new Map<string, number>()

	const scheduler = createOfflineScheduler({
		run: (job, signal) => runJob(job, signal),
		covers,
		onBusy: () => postStatus(),
		now: deps.now
	})

	function db(): OfflineDb {
		if (store === null) {
			throw new TransferCommitError("hostUnavailable", "offline store closed")
		}

		return store
	}

	function postStatus(): void {
		feed.status({ ...(store === null ? ZERO_TOTALS : store.totals()), syncing: scheduler.busy() })
	}

	function requireAvailable(): void {
		if (unavailable) {
			throw new TransferCommitError("hostUnavailable", "offline store unavailable")
		}
	}

	// A read: a corrupt store is reset, then the error goes to the caller.
	function read<T>(fn: (db: OfflineDb) => T, empty: T): T {
		requireAvailable()

		if (store === null) {
			return empty
		}

		try {
			return fn(store)
		} catch (error) {
			if (isCorruptError(error)) {
				resetStore()
			}

			throw error
		}
	}

	// The store found corrupt after it opened: wiped like a corrupt open, every row not settled fails.
	function resetStore(): void {
		log.warn("offline: store reset (corrupt)")
		generation += 1
		stopListener(false)
		store?.close()
		store = null

		for (const stopper of stoppers) {
			stopper.abort()
		}

		for (const run of runs) {
			run.stopper.abort()
			run.controller.abort()
		}

		wipeOfflineStore(offlineDbPath(dir))

		// Nothing they would remove is left.
		for (const job of scheduler.drop(() => true)) {
			resolveWaiter(job)
		}

		for (const [id, mark] of marks) {
			mark.controller?.abort()
			feed.settled(id, "error", { code: "unknown", message: "offline store reset" })
		}

		marks.clear()
		feed.snapshot(emptyUuids())
		postStatus()
	}

	async function openStore(): Promise<OfflineDb | null> {
		if (store !== null) {
			return store
		}

		if (unavailable || closing) {
			return null
		}

		opening ??= (async () => {
			try {
				await fs.mkdir(offlineFilesDir(dir), { recursive: true, mode: OFFLINE_DIR_MODE })

				const opened = openOfflineDb(offlineDbPath(dir), log)

				if (!opened.ok) {
					log.warn("offline: the store was written by a newer version; offline is unavailable")
					unavailable = true

					return null
				}

				if (closing) {
					opened.db.close()

					return null
				}

				store = opened.db

				return store
			} catch (error) {
				log.warn(
					`offline: the store did not open; offline is unavailable: ${error instanceof Error ? error.message : String(error)}`
				)
				unavailable = true

				return null
			} finally {
				opening = null
			}
		})()

		return opening
	}

	function settleMark(id: string, outcome: DesktopTransferOutcome, error?: DesktopTransferError): void {
		marks.delete(id)
		feed.settled(id, outcome, error)
	}

	function reportAuth(error: DesktopTransferError): void {
		if (error.code === "unauthenticated" && !authReported) {
			authReported = true
			deps.onAuthFailed()
		}
	}

	function verdict(error: unknown, item: boolean): Verdict {
		const kind = errorKindName(sdk, error)

		if (kind === "Cancelled" || isCancelled(sdk, error)) {
			return { kind: "cancelled" }
		}

		if (isNetworkClassErrorKind(kind) || isTlsVerificationErrorKind(kind)) {
			return { kind: "offline" }
		}

		const classified = item ? classifyTransferItem(sdk, error) : classifyTransfer(sdk, error)

		reportAuth(classified)

		return classified.code === "localFull" || classified.code === "storageFull"
			? { kind: "stop", error: classified }
			: { kind: "failed", error: classified }
	}

	function alive(run: Run): boolean {
		return !run.signal.aborted && !closing && run.generation === generation && store !== null && store.item(run.root) !== undefined
	}

	function halted(run: Run): boolean {
		return run.offline || run.stop !== null || !alive(run)
	}

	function report(run: Run): void {
		const row = run.row

		if (row !== null) {
			feed.progress(row.id, row.size, Math.min(row.bytes, row.size))
		}
	}

	function addBytes(run: Run, delta: bigint): void {
		if (run.row !== null) {
			run.row.bytes += Number(delta)
			report(run)
		}
	}

	function failedOne(run: Run, error: DesktopTransferError): void {
		run.failed += 1
		run.firstFailure ??= error
	}

	// A failure that ended the job's work (a listing, a lookup): offline or the item's error.
	function thrown(run: Run, error: unknown): void {
		if (isCorruptError(error)) {
			throw error
		}

		if (run.signal.aborted || run.generation !== generation) {
			return
		}

		const result = verdict(error, false)

		if (result.kind === "offline") {
			run.offline = true
		} else if (result.kind !== "cancelled") {
			run.stop ??= result.error
			log.warn(`offline: ${run.root} failed: ${describe(result.error)}`)
		}
	}

	function newRun(root: string, signal: AbortSignal, row: RowProgress | null): Run {
		const controller = new sdk.ManagedAbortController()
		const stopper = new AbortController()

		return {
			root,
			signal: AbortSignal.any([signal, stopper.signal]),
			stopper,
			generation,
			controller,
			future: { abortSignal: controller.signal(), pauseSignal: undefined, interactive: undefined },
			row,
			offline: false,
			stop: null,
			failed: 0,
			firstFailure: null,
			degraded: false,
			absorbed: new Map(),
			foreign: []
		}
	}

	// The job's abort stops the SDK call it waits on.
	async function withAbort<T>(run: Run, work: () => Promise<T>): Promise<T> {
		const abort = (): void => run.controller.abort()

		run.signal.addEventListener("abort", abort)
		runs.add(run)

		try {
			return await work()
		} finally {
			runs.delete(run)
			run.signal.removeEventListener("abort", abort)
		}
	}

	// One file to files/<uuid>.part on the transfers client, then under its uuid. False when the run should stop.
	async function downloadOne(run: Run, file: Napi.AnyFile, uuid: string, size: number): Promise<boolean> {
		if (await files.holds(uuid, size)) {
			if (!alive(run)) {
				return false
			}

			db().setPresent(uuid, true)

			return true
		}

		try {
			await transfers.downloadFileToPath(file, offlinePartPath(dir, uuid), { onUpdate: delta => addBytes(run, delta) }, run.future)

			// Re-checked before the commit: an item gone meanwhile keeps no copy.
			if (!alive(run)) {
				await files.removePart(uuid)

				return false
			}

			await files.commit(uuid, size)
		} catch (error) {
			await files.removePart(uuid)

			if (!alive(run)) {
				return false
			}

			const result = verdict(error, false)

			switch (result.kind) {
				case "offline":
					run.offline = true

					return false
				case "cancelled":
					return false
				case "stop":
					run.stop ??= result.error
					log.warn(`offline: ${uuid} not stored: ${describe(result.error)}`)

					return false
				case "failed":
					log.warn(`offline: ${uuid} not stored: ${describe(result.error)}`)
					failedOne(run, result.error)

					return true
			}
		}

		if (!alive(run)) {
			return false
		}

		db().setPresent(uuid, true)

		return true
	}

	interface Pending {
		file: Napi.File
		size: number
		collides: boolean
	}

	// The name key of a staged path relative to staging: one key per file a case-insensitive disk holds there.
	function stagedKey(stagingDir: string, target: string): string {
		return stagingKey(path.relative(stagingDir, target))
	}

	// Moves the staged files the SDK reported to files/<uuid>: only listed, not colliding, of the listed size, and never
	// from a path a stored copy was linked to (whatever is there is that copy, or what the SDK kept in its place).
	async function adopt(
		run: Run,
		stagingDir: string,
		batch: readonly Napi.FileWithPath[],
		pending: Map<string, Pending>,
		linked: ReadonlySet<string>
	): Promise<void> {
		const moved: string[] = []

		for (const staged of batch) {
			const uuid = staged.file.uuid
			const wanted = pending.get(uuid)

			if (
				wanted === undefined ||
				wanted.collides ||
				!inside(stagingDir, staged.path) ||
				linked.has(stagedKey(stagingDir, staged.path)) ||
				!alive(run)
			) {
				continue
			}

			try {
				const stat = await fs.stat(staged.path)

				if (!stat.isFile() || stat.size !== wanted.size || !alive(run)) {
					continue
				}

				await fs.rename(staged.path, offlineFilePath(dir, uuid))
			} catch {
				// Downloaded again by uuid.
				continue
			}

			moved.push(uuid)
		}

		if (moved.length === 0 || !alive(run)) {
			return
		}

		const current = db()

		current.transaction(() => {
			for (const uuid of moved) {
				current.setPresent(uuid, true)
			}
		})

		for (const uuid of moved) {
			pending.delete(uuid)
		}
	}

	// Lists the tree on the sync client, stores its rows and downloads what is not stored. `stage`: the row id of a
	// first store, which downloads the whole directory into staging first (`staged` is called as it starts).
	async function fillTree(run: Run, target: Napi.AnyDirWithContext, stage: string | null, staged?: () => void): Promise<void> {
		let scanErrors = 0
		const listing = await sync.listDirRecursiveWithPaths(
			target,
			undefined,
			{
				onErrors: errors => {
					scanErrors += errors.length
				}
			},
			{ signal: run.signal }
		)

		if (!alive(run)) {
			return
		}

		if (scanErrors > 0) {
			log.warn(`offline: ${run.root}: ${String(scanErrors)} entries not listed`)
		}

		const { dirs, files: listed } = listingRows(run.root, listing)

		run.degraded = isListingDegraded({ scanErrors, unreadableListedFiles: listed.filter(file => file.row === null).length })

		const current = db()
		const own = current.treeEntries(run.root)
		const items = new Set(current.items().map(item => item.uuid))
		const foreignPresent = new Map<string, boolean>()

		for (const row of [...dirs, ...listed.flatMap(file => (file.row === null ? [] : [file.row]))]) {
			if (row.uuid !== run.root && items.has(row.uuid)) {
				run.absorbed.set(row.uuid, row.path)

				for (const entry of current.treeEntries(row.uuid).values()) {
					foreignPresent.set(entry.uuid, entry.present)
				}
			}
		}

		const rows: OfflineEntryRow[] = []
		const colliding = collisions(dirs, listed)
		// Stored copies the staged download should find in place instead of fetching them again.
		const stored: { uuid: string; path: string }[] = []
		const pending = new Map<string, Pending>()
		let size = 0
		let storedBytes = 0

		for (const row of dirs) {
			if (foreignPresent.has(row.uuid)) {
				run.foreign.push(row)
			} else {
				rows.push(row)
			}
		}

		for (const { file, row } of listed) {
			if (row === null) {
				continue
			}

			const present = foreignPresent.get(row.uuid) ?? own.get(row.uuid)?.present ?? false

			row.present = present
			size += row.size

			if (present) {
				storedBytes += row.size

				if (!colliding.has(row.uuid)) {
					stored.push({ uuid: row.uuid, path: row.path })
				}
			} else {
				pending.set(row.uuid, { file, size: row.size, collides: colliding.has(row.uuid) })
			}

			if (foreignPresent.has(row.uuid)) {
				run.foreign.push(row)
			} else {
				rows.push(row)
			}
		}

		current.transaction(() => {
			if (current.item(run.root) !== undefined) {
				current.upsertEntries(rows)
			}
		})

		if (run.row !== null) {
			run.row.size = size
			run.row.bytes = storedBytes
			report(run)
		}

		if (pending.size > 0 && stage !== null) {
			staged?.()
			await stagedDownload(run, target, stage, pending, stored)
		}

		for (const [uuid, wanted] of pending) {
			if (halted(run)) {
				return
			}

			if (!(await downloadOne(run, { tag: "File", inner: [wanted.file] }, uuid, wanted.size))) {
				return
			}
		}
	}

	// Hard links of the stored copies at their listed paths in staging: the SDK keeps a local file that matches the
	// remote one (its hash, or else its size and a time not older), so it fetches none of them. A link that fails only
	// costs that download. Never a move: a crash would then let the start sweep delete copies SQLite lists as stored.
	// Returns the stagedKey of every path linked.
	async function linkStored(run: Run, stagingDir: string, stored: readonly { uuid: string; path: string }[]): Promise<Set<string>> {
		const linked = new Set<string>()
		let failed = 0

		// The item is checked once by the caller; per file only what changes without a query.
		for (const copy of stored) {
			const target = path.join(stagingDir, copy.path)

			if (run.signal.aborted || closing || run.generation !== generation) {
				break
			}

			if (!inside(stagingDir, target)) {
				continue
			}

			try {
				await fs.mkdir(path.dirname(target), { recursive: true, mode: OFFLINE_DIR_MODE })
				await fs.link(offlineFilePath(dir, copy.uuid), target)
				linked.add(stagedKey(stagingDir, target))
			} catch {
				failed += 1
			}
		}

		if (failed > 0) {
			log.info(`offline: ${run.root}: ${String(failed)} stored copies not linked into staging`)
		}

		return linked
	}

	async function stagedDownload(
		run: Run,
		target: Napi.AnyDirWithContext,
		stage: string,
		pending: Map<string, Pending>,
		stored: readonly { uuid: string; path: string }[]
	): Promise<void> {
		const stagingDir = await files.staging(stage)
		let moving = Promise.resolve()
		let corrupt: unknown = null

		const linked = await linkStored(run, stagingDir, stored)

		if (!alive(run)) {
			return
		}

		try {
			await transfers.downloadDirRecursively(
				stagingDir,
				{
					onQueryDownloadProgress: () => undefined,
					onScanProgress: () => undefined,
					onScanErrors: () => undefined,
					onScanComplete: () => undefined,
					onDownloadUpdate: (_dirs, downloaded, bytes) => {
						addBytes(run, bytes)

						if (downloaded.length > 0) {
							moving = moving
								.then(() => adopt(run, stagingDir, downloaded, pending, linked))
								.catch((error: unknown) => {
									if (isCorruptError(error)) {
										corrupt = error
										// Nothing more can be stored: stop the download.
										run.controller.abort()

										return
									}

									log.warn(
										`offline: ${run.root}: staged files not moved: ${error instanceof Error ? error.message : String(error)}`
									)
								})
						}
					},
					onDownloadErrors: errors => {
						for (const failure of errors) {
							const result = verdict(failure.error, true)

							if (result.kind === "offline") {
								run.offline = true
							} else if (result.kind === "stop") {
								run.stop ??= result.error
							}
						}

						// Every other failure is downloaded again by uuid.
						if (run.offline || run.stop !== null) {
							run.controller.abort()
						}
					}
				},
				target,
				run.future
			)
		} catch (error) {
			if (!run.offline && run.stop === null && alive(run)) {
				const result = verdict(error, false)

				if (result.kind === "offline") {
					run.offline = true
				} else if (result.kind === "stop") {
					run.stop = result.error
				}
			}
		}

		await moving

		if (corrupt !== null) {
			throw corrupt
		}

		if (run.stop !== null) {
			log.warn(`offline: ${run.root} stopped: ${describe(run.stop)}`)
		}
	}

	// Re-roots what the absorbed items held into this tree and drops their item rows. Inside a transaction.
	function absorb(current: OfflineDb, run: Run): string[] {
		const absorbed: string[] = []

		for (const [uuid, at] of run.absorbed) {
			if (current.item(uuid) === undefined) {
				continue
			}

			const held = current.treeEntries(uuid)
			const moved: OfflineEntryRow[] = []
			const listed = new Set<string>()

			for (const row of run.foreign) {
				const entry = held.get(row.uuid)

				if (entry !== undefined) {
					listed.add(row.uuid)
					moved.push({ ...row, present: entry.present })
				}
			}

			// What the listing did not show (metadata that did not decode) keeps its place below the absorbed root.
			for (const entry of held.values()) {
				if (!listed.has(entry.uuid)) {
					moved.push({ ...entry, root: run.root, path: entry.path === "" ? at : `${at}/${entry.path}` })
				}
			}

			current.upsertEntries(moved)
			current.dropItemRow(uuid)
			absorbed.push(uuid)
		}

		return absorbed
	}

	// Totals, state and the added uuids of an item whose run ended (not offline, not aborted).
	function finish(run: Run, error: DesktopTransferError | null): string[] {
		const current = db()
		let absorbed: string[] = []

		current.transaction(() => {
			if (current.item(run.root) === undefined) {
				return
			}

			absorbed = absorb(current, run)
			current.refreshItemTotals(run.root)
			current.setItemState(run.root, error === null ? "ready" : "error", error)
		})

		const added = emptyUuids()

		for (const entry of current.treeEntries(run.root).values()) {
			if (entry.kind === "directory") {
				added.directories.push(entry.uuid)
			} else if (entry.present) {
				added.files.push(entry.uuid)
			}
		}

		added.roots.push(run.root)
		feed.removed({ roots: absorbed })
		feed.added(added)

		// An absorbed item's own row (a mark of it that ran before) is done: its copies are kept.
		for (const [id, mark] of marks) {
			if (mark.inserted && absorbed.includes(mark.uuid)) {
				settleMark(id, "done")
			}
		}

		postStatus()

		return absorbed
	}

	async function runMark(rowId: string, signal: AbortSignal): Promise<"done" | "offline"> {
		const mark = marks.get(rowId)

		if (mark === undefined) {
			return "done"
		}

		const current = await openStore()

		// Cancelled or unmarked meanwhile: whoever did it settled the row.
		if (signal.aborted || marks.get(rowId) !== mark) {
			return "done"
		}

		if (current === null) {
			settleMark(rowId, "error", UNAVAILABLE)

			return "done"
		}

		if (!mark.inserted && (current.entry(mark.uuid) !== undefined || current.item(mark.uuid) !== undefined)) {
			settleMark(rowId, "done")

			return "done"
		}

		let target: ReturnType<typeof markTarget>

		try {
			target = markTarget(mark.item)
		} catch (error) {
			settleMark(rowId, "error", classifyTransfer(sdk, error))

			return "done"
		}

		if (!mark.inserted) {
			current.transaction(() => {
				current.putItem(itemRowOf(target, deps.now()))
				current.upsertEntries([target.entry])
			})
			mark.inserted = true
			feed.added({ roots: [target.uuid], directories: target.kind === "directory" ? [target.uuid] : [] })
			postStatus()
			ensureListener()
		}

		const run = newRun(target.uuid, signal, { id: rowId, size: target.entry.size, bytes: 0 })

		mark.controller = run.controller

		try {
			await withAbort(run, async () => {
				if (target.file !== null) {
					report(run)

					if (current.entry(target.uuid)?.present !== true) {
						await downloadOne(run, target.file, target.uuid, target.entry.size)
					}
				} else if (target.dir !== null) {
					const dirTarget = target.dir

					await listing([{ t: "tree", root: target.uuid, full: false }], () =>
						fillTree(run, dirTarget, mark.staged ? null : rowId, () => {
							mark.staged = true
						})
					)
				}
			})
		} catch (error) {
			thrown(run, error)
		} finally {
			mark.controller = null

			if (target.kind === "directory") {
				await files.dropStaging(rowId).catch((error: unknown) => {
					log.warn(`offline: staging of ${rowId} not removed: ${error instanceof Error ? error.message : String(error)}`)
				})
			}
		}

		if (signal.aborted || closing || run.generation !== generation || marks.get(rowId) !== mark) {
			return "done"
		}

		if (run.offline) {
			return "offline"
		}

		// A single file has nothing to complete with errors: its failure is the item's.
		const error = run.stop ?? run.firstFailure

		finish(run, error)

		if (run.stop !== null || (target.kind === "file" && error !== null)) {
			settleMark(rowId, "error", error ?? undefined)
		} else {
			// Files that failed report the first one's error; a degraded listing alone reports none.
			settleMark(rowId, run.failed > 0 || run.degraded ? "completedWithErrors" : "done", error ?? undefined)
		}

		return "done"
	}

	async function runUnmark(uuids: readonly string[]): Promise<void> {
		const wanted = new Set(uuids)
		const current = store

		if (current !== null) {
			const roots = uuids.filter(uuid => current.item(uuid) !== undefined)
			const removed = emptyUuids()
			const copies: string[] = []

			for (const root of roots) {
				for (const entry of current.treeEntries(root).values()) {
					if (entry.kind === "directory") {
						removed.directories.push(entry.uuid)
					} else {
						copies.push(entry.uuid)

						if (entry.present) {
							removed.files.push(entry.uuid)
						}
					}
				}
			}

			removed.roots.push(...roots)
			current.transaction(() => {
				for (const root of roots) {
					current.deleteItem(root)
				}
			})
			// The feed tells SQLite, which changed already, whether the copies go or not.
			feed.removed(removed)
			await files.remove(copies)
		}

		for (const [id, mark] of marks) {
			if (wanted.has(mark.uuid)) {
				settleMark(id, "cancelled")
			}
		}

		postStatus()
	}

	async function runJobOnce(job: OfflineJob, signal: AbortSignal): Promise<"done" | "offline"> {
		await ready

		if (job.t === "mark") {
			return runMark(job.rowId, signal)
		}

		if (job.t === "unmark") {
			if (!sweepAfter.has(job)) {
				await runUnmark(job.uuids)

				return "done"
			}

			// removeAll: every item at the time it runs, then the directories, inside the queue so no mark races it.
			// The directories are emptied even when a copy could not be removed (that failure still ends the job).
			try {
				await runUnmark(store === null ? [] : store.items().map(item => item.uuid))
			} finally {
				await fs.rm(offlineStagingDir(dir), { recursive: true, force: true })
				await files.sweep(store === null ? new Set() : store.entryUuids())
			}

			return "done"
		}

		if (store === null || signal.aborted) {
			return "done"
		}

		// A store reset stops the pass too.
		const stopper = new AbortController()

		stoppers.add(stopper)

		try {
			const pass = reconcileDeps(store, AbortSignal.any([signal, stopper.signal]))

			switch (job.t) {
				case "tree": {
					const seen = seenOf([job.root])
					const outcome = await listing([{ t: "tree", root: job.root, full: false }], () =>
						reconcileTree(pass, job.root, job.full)
					)

					record(seen, outcome, pass.signal)

					return outcome
				}
				case "parent":
					return await listing([job], () => reconcileParent(pass, job.parent))
				case "shared":
					return await runShared(pass, job.manual)
				case "own":
					return await runOwn(pass)
				case "verify":
					await verifyDisk(pass)

					return "done"
			}
		} finally {
			stoppers.delete(stopper)
		}
	}

	function reconcileDeps(current: OfflineDb, signal: AbortSignal): ReconcileDeps {
		return {
			db: current,
			sync,
			transfers,
			files,
			feed,
			sdk,
			signal,
			log,
			onAuthFailed: () => reportAuth({ code: "unauthenticated" })
		}
	}

	function treesOf(scope: OfflineItemRow["scope"]): string[] {
		return (store?.items() ?? []).filter(item => item.kind === "directory" && item.scope === scope).map(item => item.uuid)
	}

	// The job of every item of a scope a pass lists, each as the pass of that item alone.
	function passJobs(scope: OfflineItemRow["scope"]): OfflineJob[] {
		return (store?.items() ?? []).filter(item => item.scope === scope).map(item => jobFor(item, false))
	}

	// Runs a pass's listing with its jobs registered as listing (and, with no event id followed yet, as unanchored).
	async function listing<T>(jobs: readonly OfflineJob[], work: () => Promise<T>): Promise<T> {
		const keys: string[] = []

		for (const job of jobs) {
			const key = jobKey(job)

			keys.push(key)
			listingNow.set(key, job)

			if (lastId === null) {
				unanchored.set(key, job)
			}
		}

		try {
			return await work()
		} finally {
			for (const key of keys) {
				listingNow.delete(key)
			}
		}
	}

	// An entry an event edited in place: a listing running over it read it before the edit and writes that back, so its
	// pass is touched (which also keeps that pass from being recorded current). With nothing listing, nothing to do.
	function relistIfListing(current: OfflineDb, entry: OfflineEntryRow, roots: readonly string[]): void {
		if (listingNow.size === 0) {
			return
		}

		const jobs: OfflineJob[] = roots.map(root => ({ t: "tree", root, full: false }))

		if (entry.kind === "file" && entry.root === entry.uuid) {
			const item = current.item(entry.uuid)

			if (item !== undefined) {
				jobs.push(jobFor(item, false))
			}
		}

		for (const job of jobs) {
			if (listingNow.has(jobKey(job))) {
				touch(job)
			}
		}
	}

	function seenOf(roots: readonly string[]): Map<string, number> {
		return new Map(roots.map(root => [root, touchedCount.get(root) ?? 0]))
	}

	// passOk of the trees a pass listed: a tree touched while it ran is not known current.
	function record(seen: ReadonlyMap<string, number>, outcome: "done" | "offline", signal: AbortSignal): void {
		if (outcome !== "done" || signal.aborted || store === null) {
			return
		}

		for (const [root, count] of seen) {
			if ((touchedCount.get(root) ?? 0) === count) {
				const item = store.item(root)

				if (item === undefined) {
					passOk.delete(root)
				} else {
					passOk.set(root, item.state === "ready")
				}
			}
		}
	}

	function metaTime(key: "lastOwnCheckAt" | "lastSharedCheckAt"): number | null {
		const value = Number(store?.getMeta(key))

		return Number.isFinite(value) ? value : null
	}

	// Stores when the pass ran and arms the next one; a pass that went offline runs again first. One that threw stores
	// nothing and runs again after OFFLINE_FAILED_PASS_RETRY_MS (its timer already fired, so nothing else would).
	async function stamped(
		key: "lastOwnCheckAt" | "lastSharedCheckAt",
		pass: ReconcileDeps,
		run: () => Promise<"done" | "offline">
	): Promise<"done" | "offline"> {
		const arm = (at: number): void => {
			if (key === "lastOwnCheckAt") {
				scheduler.armOwn(at)
			} else {
				scheduler.armShared(at)
			}
		}

		let outcome: "done" | "offline"

		try {
			outcome = await run()
		} catch (error) {
			if (!pass.signal.aborted && !closing) {
				arm(deps.now() - (key === "lastOwnCheckAt" ? OFFLINE_SAFETY_MS : OFFLINE_SHARED_MS) + OFFLINE_FAILED_PASS_RETRY_MS)
			}

			throw error
		}

		if (outcome === "done" && !pass.signal.aborted && store !== null) {
			const at = deps.now()

			store.setMeta(key, String(at))
			arm(at)
		}

		return outcome
	}

	async function runOwn(pass: ReconcileDeps): Promise<"done" | "offline"> {
		// Replaces a timer due while the pass runs, which would list everything again right after it. Every end re-arms it.
		scheduler.armOwn(deps.now())

		const seen = seenOf(treesOf("own"))
		const outcome = await stamped("lastOwnCheckAt", pass, () => listing(passJobs("own"), () => reconcileOwn(pass)))

		record(seen, outcome, pass.signal)

		return outcome
	}

	async function runShared(pass: ReconcileDeps, manual: boolean): Promise<"done" | "offline"> {
		const last = metaTime("lastSharedCheckAt")

		// An automatic pass (a connect, the 60 min timer) within the gap of the last one is skipped, never for a time in
		// the future (the clock was set back since).
		if (!manual && last !== null) {
			const since = deps.now() - last

			if (since >= 0 && since < OFFLINE_SHARED_MIN_GAP_MS) {
				scheduler.armShared(last)

				return "done"
			}
		}

		const seen = seenOf(treesOf("shared"))
		const outcome = await stamped("lastSharedCheckAt", pass, () => listing(passJobs("shared"), () => reconcileShared(pass)))

		record(seen, outcome, pass.signal)

		return outcome
	}

	async function runJob(job: OfflineJob, signal: AbortSignal): Promise<"done" | "offline"> {
		try {
			return await runJobOnce(job, signal)
		} catch (error) {
			if (isCorruptError(error)) {
				resetStore()

				return "done"
			}

			const classified = classifyTransfer(sdk, error)

			log.warn(`offline: ${job.t} failed: ${describe(classified)}`)

			if (job.t === "mark" && marks.has(job.rowId)) {
				settleMark(job.rowId, "error", classified)
			}

			// The rows a cancel handed to this unmark end with its failure; a row never waits for a host exit.
			if (job.t === "unmark") {
				const wanted = new Set(job.uuids)

				for (const [id, mark] of marks) {
					if (mark.inserted && wanted.has(mark.uuid)) {
						mark.controller?.abort()
						settleMark(id, "error", classified)
					}
				}
			}

			return "done"
		} finally {
			resolveWaiter(job)
			afterJob()
		}
	}

	// Totals may have changed; the last item gone stops the listener and forgets the counters.
	function afterJob(): void {
		if (store === null || closing) {
			return
		}

		try {
			if (active && store.totals().items === 0) {
				stopListener(true)
			}

			postStatus()
		} catch (error) {
			if (isCorruptError(error)) {
				resetStore()
			}
		}
	}

	function resolveWaiter(job: OfflineJob): void {
		const waiter = waiters.get(job)

		if (waiter !== undefined) {
			waiters.delete(job)
			waiter()
		}
	}

	// Whether running `by` makes `job` redundant: an unmark covers the passes of the items it removes; an own pass (and a
	// manual shared one, never skipped) the tree and parent passes of its scope. Acyclic: nothing covers those two.
	function covers(by: OfflineJob, job: OfflineJob): boolean {
		if (by.t === "own" || (by.t === "shared" && by.manual)) {
			const scope = by.t === "own" ? "own" : "shared"

			if (job.t === "tree") {
				return store?.item(job.root)?.scope === scope
			}

			if (job.t === "parent") {
				return (store?.itemsWithParent(job.parent) ?? []).some(item => item.kind === "file" && item.scope === scope)
			}

			return false
		}

		if (by.t !== "unmark") {
			return false
		}

		const wanted = unmarkSets.get(by) ?? new Set(by.uuids)

		unmarkSets.set(by, wanted)

		switch (job.t) {
			case "mark": {
				const mark = marks.get(job.rowId)

				return mark !== undefined && wanted.has(mark.uuid)
			}
			case "tree":
				return wanted.has(job.root)
			case "parent": {
				const files = (store?.itemsWithParent(job.parent) ?? []).filter(item => item.kind === "file")

				return files.length > 0 && files.every(item => wanted.has(item.uuid))
			}
			default:
				return false
		}
	}

	function unmarkJob(uuids: readonly string[], sweep = false): Promise<void> {
		if (closing) {
			return Promise.resolve()
		}

		return new Promise(resolve => {
			const job: OfflineJob = { t: "unmark", uuids: [...uuids] }

			if (sweep) {
				sweepAfter.add(job)
			}

			waiters.set(job, resolve)
			scheduler.first(job)
		})
	}

	function cancelRows(ids: readonly string[]): void {
		const wanted = new Set(ids)
		const unmarks: string[] = []

		scheduler.drop(job => job.t === "mark" && wanted.has(job.rowId))

		for (const id of ids) {
			const mark = marks.get(id)

			if (mark === undefined) {
				continue
			}

			// Not inserted: nothing to remove (a running one notices the row went before it inserts).
			if (mark.inserted) {
				unmarks.push(mark.uuid)
			} else {
				settleMark(id, "cancelled")
			}
		}

		if (unmarks.length > 0) {
			void unmarkJob(unmarks)
		}
	}

	// The job of an item's own pass: a tree, its standalone parent, or (a file at the shared root) the shared pass.
	function jobFor(item: OfflineItemRow, full: boolean): OfflineJob {
		if (item.kind === "directory") {
			return { t: "tree", root: item.uuid, full }
		}

		return item.parentUuid === null ? { t: "shared", manual: true } : { t: "parent", parent: item.parentUuid }
	}

	// A job about to be queued or debounced: the trees it lists are no longer known current.
	function invalidate(job: OfflineJob): void {
		const roots = job.t === "tree" ? [job.root] : job.t === "own" ? treesOf("own") : job.t === "shared" ? treesOf("shared") : []

		for (const root of roots) {
			passOk.delete(root)
			touchedCount.set(root, (touchedCount.get(root) ?? 0) + 1)
		}
	}

	function touch(job: OfflineJob): void {
		invalidate(job)
		scheduler.touch(job)
	}

	function queue(job: OfflineJob): void {
		invalidate(job)
		scheduler.now(job)
	}

	function parseId(value: string | undefined): bigint | null {
		return value !== undefined && /^\d+$/.test(value) ? BigInt(value) : null
	}

	// Counters, timers and the listener, once an item exists. A time never stored is now: the first mark lists what it
	// marks, so no pass is owed.
	function ensureListener(): void {
		const current = store

		if (closing || current === null) {
			return
		}

		if (!active) {
			active = true
			const storedId = current.getMeta("driveMessageId")

			lastId = parseId(storedId)
			idUnreadable = storedId !== undefined && lastId === null
			idDirty = false

			const now = deps.now()
			let ownAt = metaTime("lastOwnCheckAt")
			let sharedAt = metaTime("lastSharedCheckAt")

			if (ownAt === null) {
				ownAt = now
				current.setMeta("lastOwnCheckAt", String(now))
			}

			if (sharedAt === null) {
				sharedAt = now
				current.setMeta("lastSharedCheckAt", String(now))
			}

			// With an id stored, the connect about to come decides whether an own pass is owed: one overdue waits for it.
			scheduler.armOwn(storedId === undefined ? ownAt : Math.max(ownAt, now - OFFLINE_SAFETY_MS + OFFLINE_OVERDUE_DELAY_MS))
			scheduler.armShared(sharedAt)
		}

		register()
	}

	// Registers the listener when items exist and none is registered (also after a registration was rejected).
	function register(): void {
		if (!active || listening !== null || closing || store === null) {
			return
		}

		const registration: Registration = { abort: new AbortController(), handle: null, connecting: false, connectAgain: false }

		listening = registration
		sync.addEventListener({ onEvent: event => onSocketEvent(registration, event) }, [...OFFLINE_EVENT_TYPES], {
			signal: registration.abort.signal
		}).then(
			handle => {
				if (listening === registration) {
					registration.handle = handle
				} else {
					handle.uniffiDestroy()
				}
			},
			(error: unknown) => {
				if (listening === registration) {
					listening = null
					log.warn(`offline: listener not started: ${describe(classifyTransfer(sdk, error))}`)
				}
			}
		)
	}

	// `forget`: the last item went, so the counters are not followed any more; the next mark starts them again.
	function stopListener(forget: boolean): void {
		const registration = listening

		listening = null
		registration?.abort.abort()
		registration?.handle?.uniffiDestroy()
		active = false
		scheduler.disarm()

		if (flushTimer !== null) {
			clearTimeout(flushTimer)
			flushTimer = null
		}

		if (forget && store !== null) {
			store.deleteMeta("driveMessageId")
			store.deleteMeta("lastOwnCheckAt")
			store.deleteMeta("lastSharedCheckAt")
		}

		lastId = null
		idUnreadable = false
		idDirty = false
		unanchored.clear()
		passOk.clear()
		touchedCount.clear()
	}

	function markDirty(): void {
		idDirty = true

		if (flushTimer === null) {
			flushTimer = setTimeout(() => {
				flushTimer = null
				flushId()
			}, OFFLINE_ID_FLUSH_MS)
		}
	}

	function flushId(): void {
		if (!idDirty || lastId === null || store === null) {
			return
		}

		idDirty = false

		try {
			store.setMeta("driveMessageId", lastId.toString())
		} catch (error) {
			if (isCorruptError(error)) {
				resetStore()
			} else {
				log.warn(`offline: event id not stored: ${error instanceof Error ? error.message : String(error)}`)
			}
		}
	}

	function onSocketEvent(registration: Registration, event: Napi.SocketEvent): void {
		if (listening !== registration || closing || store === null) {
			return
		}

		try {
			switch (event.tag) {
				case "AuthSuccess":
					scheduler.resume()
					void connected(registration)

					return
				case "Drive":
					driveEvent(event.inner[0].driveMessageId, event.inner[0].inner)

					return
				case "DriveMalformed":
					driveEvent(event.inner[0].driveMessageId, null)

					return
				default:
					return
			}
		} catch (error) {
			if (isCorruptError(error)) {
				resetStore()

				return
			}

			log.warn(`offline: event not applied: ${error instanceof Error ? error.message : String(error)}`)
		}
	}

	// Every socket connect (and the replay on registration): one getLastEventIds. A counter that moved past the one
	// followed means events were missed; one never followed is adopted as it is.
	async function connected(registration: Registration): Promise<void> {
		if (registration.connecting) {
			registration.connectAgain = true

			return
		}

		registration.connecting = true

		try {
			do {
				registration.connectAgain = false

				let drive: bigint

				try {
					drive = (await sync.getLastEventIds({ signal: registration.abort.signal })).drive
				} catch (error) {
					if (!registration.abort.signal.aborted) {
						log.warn(`offline: event ids not read: ${describe(classifyTransfer(sdk, error))}`)
					}

					return
				}

				const current = store

				if (listening !== registration || closing || current === null) {
					return
				}

				if (lastId === null) {
					if (idUnreadable) {
						queue({ t: "own" })
						idUnreadable = false
					}

					lastId = drive
					// Stored at once: a crash before the flush would adopt a later id over the events missed meanwhile.
					idDirty = true
					flushId()

					relistUnanchored(queue)
				} else if (drive > lastId) {
					queue({ t: "own" })
					lastId = drive
					markDirty()
				}

				if (current.items().some(item => item.scope === "shared")) {
					queue({ t: "shared", manual: false })
				}
			} while (registration.connectAgain)
		} catch (error) {
			if (isCorruptError(error)) {
				resetStore()
			}
		} finally {
			registration.connecting = false
		}
	}

	// The first id is followed from now on: what listed before it may have missed an event it counts as followed.
	function relistUnanchored(add: (job: OfflineJob) => void): void {
		const jobs = [...unanchored.values()]

		unanchored.clear()

		for (const job of jobs) {
			add(job)
		}
	}

	function driveEvent(id: bigint, event: Napi.DriveEvent | null): void {
		scheduler.resume()

		const verdict = driveIdVerdict(lastId, id)

		if (verdict === "duplicate") {
			return
		}

		if (verdict === "gap" || (verdict === "first" && idUnreadable)) {
			touch({ t: "own" })
		}

		idUnreadable = false

		lastId = id
		markDirty()

		// Debounced, so it merges with what this event itself touches.
		if (verdict === "first") {
			relistUnanchored(touch)
		}

		if (event === null) {
			touch({ t: "own" })

			return
		}

		applyTouch(touchOf(event))
	}

	function applyTouch(change: DriveTouch): void {
		const current = db()

		switch (change.kind) {
			case "none":
				return
			case "all":
				touch({ t: "own" })

				return
			case "meta":
				applyMeta(current, change.uuid, change.patch)

				return
			case "items":
				applyItems(current, change)

				return
		}
	}

	// A decoded metadata change, in place: a rename also renames the paths below it.
	function applyMeta(current: OfflineDb, uuid: string, patch: DriveMetaPatch): void {
		const entry = current.entry(uuid)

		if (entry === undefined) {
			return
		}

		const update: OfflineEntryPatch = {}

		if (patch.name !== undefined) {
			update.name = patch.name
			update.nameKey = nameCollisionKey(patch.name)
		}

		if (patch.mime !== undefined && entry.kind === "file") {
			update.mime = patch.mime
		}

		if (patch.lastModified !== undefined && entry.kind === "file") {
			update.lastModified = patch.lastModified
		}

		if (patch.created !== undefined) {
			update.created = patch.created
		}

		if (patch.color !== undefined && entry.kind === "directory") {
			update.color = patch.color
		}

		current.transaction(() => {
			current.updateEntry(uuid, update)

			const name = patch.name

			if (name === undefined || name === entry.name) {
				return
			}

			const item = current.item(uuid)

			if (item !== undefined) {
				current.putItem({ ...item, name })
			}

			if (entry.path === "") {
				return
			}

			const cut = entry.path.lastIndexOf("/")
			const renamed = cut === -1 ? name : `${entry.path.slice(0, cut + 1)}${name}`

			current.upsertEntries([{ ...entry, ...update, path: renamed }])

			if (entry.kind === "directory") {
				current.movePaths(entry.root, entry.path, entry.root, renamed)
			}
		})
		relistIfListing(current, entry, [entry.root])
		feed.touched()
		postStatus()
	}

	// An entry the event moved into a directory of another marked tree goes over now, copies kept: whichever tree is
	// listed first then finds it where it is.
	function moveAcross(current: OfflineDb, uuid: string, into: OfflineEntryRow): void {
		const entry = current.entry(uuid)

		if (entry === undefined || entry.root === uuid || entry.root === into.root) {
			return
		}

		const path = into.path === "" ? entry.name : `${into.path}/${entry.name}`

		current.transaction(() => {
			current.upsertEntries([{ ...entry, root: into.root, parent: into.uuid, path }])

			if (entry.kind === "directory") {
				current.movePaths(entry.root, entry.path, into.root, path)
			}

			current.refreshItemTotals(entry.root)
			current.refreshItemTotals(into.root)
		})
		relistIfListing(current, entry, [entry.root, into.root])
		feed.touched()
	}

	// Point queries only: a change next to a marked item costs nothing.
	function applyItems(current: OfflineDb, change: Extract<DriveTouch, { kind: "items" }>): void {
		for (const parent of change.parents) {
			const root = current.rootOf(parent)

			if (root !== undefined) {
				touch({ t: "tree", root, full: false })
			}

			// A new version of a standalone file.
			if (change.newName !== null && current.standaloneByNameKey(parent, nameCollisionKey(change.newName)) !== undefined) {
				touch({ t: "parent", parent })
			}
		}

		const into = change.parents.length === 1 && change.parents[0] !== undefined ? current.entry(change.parents[0]) : undefined

		for (const uuid of change.uuids) {
			if (into?.kind === "directory") {
				moveAcross(current, uuid, into)
			}

			const root = current.rootOf(uuid)

			if (root === uuid) {
				const item = current.item(uuid)

				if (item !== undefined) {
					touch(jobFor(item, true))
				}
			} else if (root !== undefined) {
				touch({ t: "tree", root, full: false })
			}

			// A marked item's parent moved, was trashed or deleted.
			for (const item of current.itemsWithParent(uuid)) {
				touch(jobFor(item, true))
			}
		}
	}

	function reportMissing(uuid: string): void {
		missingCopy(uuid).catch((error: unknown) => {
			log.warn(`offline: missing copy not recorded: ${error instanceof Error ? error.message : String(error)}`)
		})
	}

	// A stored copy reported absent: checked on disk first (a reader's failure is not a missing copy), then marked so,
	// and its tree listed again.
	async function missingCopy(uuid: string): Promise<void> {
		const size = read(current => {
			const entry = current.entry(uuid)

			return entry?.kind === "file" && entry.present ? entry.size : null
		}, null)

		// A stat that fails for another reason says nothing either way: the copy counts as missing.
		if (size !== null && (await files.holds(uuid, size).catch(() => false))) {
			return
		}

		if (closing) {
			return
		}

		read(current => {
			const entry = current.entry(uuid)

			if (entry === undefined || entry.kind !== "file") {
				return
			}

			const item = current.item(entry.root)

			if (entry.present) {
				current.transaction(() => {
					current.setPresent(uuid, false)
					current.refreshItemTotals(entry.root)
				})
				feed.removed({ files: [uuid] })
				postStatus()
			}

			if (item !== undefined) {
				touch(jobFor(item, false))
			}
		}, undefined)
	}

	const exporter = createOfflineExporter({
		sdk,
		sync,
		transfers,
		fs,
		platform: deps.platform ?? process.platform,
		log,
		store: {
			ready: () => ready,
			directory: uuid => {
				if (unavailable || store === null) {
					return null
				}

				try {
					const entry = store.entry(uuid)

					const item = entry?.kind === "directory" ? store.item(entry.root) : undefined

					return entry === undefined || item === undefined ? null : { root: entry.root, scope: item.scope, path: entry.path }
				} catch (error) {
					if (!isCorruptError(error)) {
						throw error
					}

					resetStore()

					return null
				}
			},
			passOk: root => passOk.get(root) === true,
			lastId: () => lastId,
			subtree: (root, at) => read(current => current.subtree(root, at), []),
			touch: root => {
				read(current => {
					const item = current.item(root)

					if (item !== undefined) {
						touch(jobFor(item, false))
					}
				}, undefined)
			},
			missing: reportMissing,
			filePath: uuid => offlineFilePath(dir, uuid)
		}
	})

	return {
		start: () => {
			if (started) {
				return ready
			}

			started = true
			ready = (async () => {
				const exists = await fs.stat(offlineDbPath(dir)).then(
					() => true,
					() => false
				)

				if (closing) {
					return
				}

				// No store: say so, so main's demand learns there is nothing to keep (a mark cut short before the
				// store was made, or a status it could not read).
				if (!exists) {
					feed.snapshot(emptyUuids())
					postStatus()

					return
				}

				const current = await openStore()

				if (current === null) {
					return
				}

				await files.sweep(current.entryUuids())
				feed.snapshot(current.snapshot())
				postStatus()

				const items = current.items()

				// Left downloading by a crash or a kill mid-mark (main settled its row interrupted).
				for (const item of items) {
					if (item.state === "downloading") {
						queue(jobFor(item, true))
					}
				}

				if (items.length > 0) {
					// Items but no event id stored: a run ended before its first id was flushed, so what changed while
					// it was down is unknown. Every item lists again once an id is followed.
					if (current.getMeta("driveMessageId") === undefined) {
						for (const item of items) {
							const job = jobFor(item, false)

							unanchored.set(jobKey(job), job)
						}
					}

					ensureListener()
				}
			})().catch((error: unknown) => {
				if (isCorruptError(error)) {
					resetStore()

					return
				}

				log.warn(`offline: start failed: ${error instanceof Error ? error.message : String(error)}`)
			})

			return ready
		},
		mark: items => {
			if (closing) {
				return
			}

			authReported = false

			let queued = false

			for (const item of items) {
				if (marks.has(item.id)) {
					log.warn(`offline: row ${item.id} is already marking`)

					continue
				}

				if (unavailable) {
					feed.settled(item.id, "error", UNAVAILABLE)

					continue
				}

				let uuid: string

				try {
					uuid = markTarget(item).uuid

					// The transfers row main keeps for it is named by the uuid the page sent: it must be the ref's own.
					if (uuid !== item.uuid) {
						throw new SdkShapeError("mark: the uuid is not its item's")
					}
				} catch (error) {
					feed.settled(item.id, "error", classifyTransfer(sdk, error))

					continue
				}

				// A mark is the user's attempt: it resumes a queue parked on a failure, like a retry, before it is queued
				// (once it runs, a resume would run it twice when it fails offline).
				if (!queued) {
					queued = true
					register()
					scheduler.resume()
				}

				marks.set(item.id, { item, uuid, controller: null, inserted: false, staged: false })
				scheduler.now({ t: "mark", rowId: item.id })
			}
		},
		cancel: ids => {
			cancelRows(ids)
		},
		unmark: async uuids => {
			requireAvailable()
			await unmarkJob(uuids)
		},
		items: () => read(current => current.items().map(offlineItemOf), []),
		list: uuid =>
			read(current => (current.entry(uuid)?.kind === "directory" ? current.children(uuid).map(offlineEntryOf) : null), null),
		search: (query, limit, within) => read(current => current.search(nameCollisionKey(query), limit, within).map(offlineEntryOf), []),
		removeAll: async () => {
			requireAvailable()
			cancelRows([...marks.keys()])
			// The uuids let it abort a running pass of those items; it removes every item there is when it runs.
			await unmarkJob(
				read(current => current.items().map(item => item.uuid), []),
				true
			)
		},
		syncNow: () => {
			if (!read(() => true, false)) {
				return
			}

			register()
			scheduler.resume()
			queue({ t: "verify" })
			queue({ t: "own" })
			queue({ t: "shared", manual: true })
		},
		retry: uuids => {
			const items = read(current => uuids.flatMap(uuid => current.item(uuid) ?? []), [])

			register()
			scheduler.resume()

			for (const item of items) {
				queue(jobFor(item, true))
			}
		},
		missing: reportMissing,
		resume: () => {
			register()
			scheduler.resume()
		},
		passOk: root => passOk.get(root) === true,
		exporter: () => exporter,
		close: async () => {
			closing = true
			await scheduler.stop()
			flushId()
			stopListener(false)
			feed.stop()
			store?.close()
			store = null

			for (const waiter of waiters.values()) {
				waiter()
			}

			waiters.clear()
		}
	}
}
