import path from "node:path"
import type * as Napi from "@filen/sdk-rs"
import type {
	DesktopOfflineEntry,
	DesktopOfflineItem,
	DesktopOfflineUuids,
	DesktopTransferError,
	DesktopTransferFiles,
	DesktopTransferOutcome
} from "@filen/shared/desktop"
import { isNetworkClassErrorKind, isTlsVerificationErrorKind, nameCollisionKey } from "@filen/shared/offlineRules"
import type { FromNative, NativeOpArgs } from "../../shared/nativeProtocol.ts"
import { offlineDbPath, offlineFilePath, offlineFilesDir, offlinePartPath, offlineStagingDir } from "../../shared/offlineLayout.ts"
import { classifyTransfer, classifyTransferItem, errorKindName, isCancelled, TransferCommitError } from "../transferErrors.ts"
import { isCorruptError, type OfflineDb, type OfflineEntryRow, type OfflineItemRow, openOfflineDb, wipeOfflineStore } from "./db.ts"
import { contextDir, itemRowOf, type ListedFile, listingRows, markTarget, offlineEntryOf, offlineItemOf } from "./entries.ts"
import { createOfflineFeed } from "./feed.ts"
import { createOfflineFiles, OFFLINE_DIR_MODE, type OfflineFs } from "./files.ts"
import { createOfflineScheduler, type OfflineJob } from "./schedule.ts"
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
}

export interface OfflineEngine {
	// Opens the store when its database exists, sweeps, posts the snapshot, queues unfinished items, starts the listener.
	start(): Promise<void>
	mark(items: NativeOpArgs<"offlineMark">["items"]): void
	cancel(ids: readonly string[]): void
	unmark(uuids: readonly string[]): Promise<void>
	items(): DesktopOfflineItem[]
	list(uuid: string): DesktopOfflineEntry[] | null
	search(query: string, limit: number): DesktopOfflineEntry[]
	removeAll(): Promise<void>
	syncNow(): void
	retry(uuids: readonly string[]): void
	missing(uuid: string): void
	// The network may be back (main's reconnectSocket nudge): a parked queue runs again.
	resume(): void
	close(): Promise<void>
}

type MarkItem = NativeOpArgs<"offlineMark">["items"][number]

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
	files: DesktopTransferFiles | null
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
		count(nameCollisionKey(row.path))
	}

	for (const { row } of files) {
		if (row !== null) {
			const key = nameCollisionKey(row.path)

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
		store?.close()
		store = null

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
			feed.progress(row.id, row.size, Math.min(row.bytes, row.size), row.files)
		}
	}

	function addBytes(run: Run, delta: bigint): void {
		if (run.row !== null) {
			run.row.bytes += Number(delta)
			report(run)
		}
	}

	function failedOne(run: Run, error: DesktopTransferError, size: number): void {
		run.failed += 1
		run.firstFailure ??= error

		if (run.row?.files) {
			run.row.files.failed += 1
			run.row.files.failedBytes += size
			report(run)
		}
	}

	function storedOne(run: Run): void {
		if (run.row?.files) {
			run.row.files.done += 1
			report(run)
		}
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
			future: { abortSignal: controller.signal(), pauseSignal: undefined },
			row,
			offline: false,
			stop: null,
			failed: 0,
			firstFailure: null,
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
			storedOne(run)

			return true
		}

		try {
			await transfers.downloadFileToPath(file, offlinePartPath(dir, uuid), { onUpdate: delta => addBytes(run, delta) }, run.future)

			// Re-checked before the commit: an item gone meanwhile keeps no copy.
			if (!alive(run)) {
				await removePart(uuid)

				return false
			}

			await files.commit(uuid, size)
		} catch (error) {
			await removePart(uuid)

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
					failedOne(run, result.error, size)

					return true
			}
		}

		if (!alive(run)) {
			return false
		}

		db().setPresent(uuid, true)
		storedOne(run)

		return true
	}

	async function removePart(uuid: string): Promise<void> {
		await fs.rm(offlinePartPath(dir, uuid), { recursive: false, force: true }).catch(() => undefined)
	}

	interface Pending {
		file: Napi.File
		size: number
		collides: boolean
	}

	// The name key of a staged path relative to staging: one key per file a case-insensitive disk holds there.
	function stagedKey(stagingDir: string, target: string): string {
		return nameCollisionKey(path.relative(stagingDir, target))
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
			storedOne(run)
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
		const progress: DesktopTransferFiles = { total: 0, done: 0, failed: 0, failedBytes: 0 }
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
			progress.total += 1
			size += row.size

			if (present) {
				progress.done += 1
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
			run.row.files = progress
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
		}

		const run = newRun(target.uuid, signal, { id: rowId, size: target.entry.size, bytes: 0, files: null })

		mark.controller = run.controller

		try {
			await withAbort(run, async () => {
				if (target.file !== null) {
					report(run)

					if (current.entry(target.uuid)?.present !== true) {
						await downloadOne(run, target.file, target.uuid, target.entry.size)
					}
				} else if (target.dir !== null) {
					await fillTree(run, target.dir, mark.staged ? null : rowId, () => {
						mark.staged = true
					})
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
			settleMark(rowId, run.failed > 0 ? "completedWithErrors" : "done")
		}

		return "done"
	}

	async function ownDir(uuid: string, signal: AbortSignal): Promise<Napi.AnyDirWithContext | null> {
		const found = await sync.getDirOptional(uuid, { signal })

		return found === undefined ? null : { tag: "Normal", inner: [{ tag: "Dir", inner: [found] }] }
	}

	async function fileOf(item: OfflineItemRow, signal: AbortSignal): Promise<Napi.AnyFile | null> {
		if (item.scope === "own") {
			const found = await sync.getFileOptional(item.uuid, { signal })

			return found === undefined || found.parent.tag === "Trash" ? null : { tag: "File", inner: [found] }
		}

		if (item.context === null) {
			const shared = (await sync.listInSharedRoot({ signal })).files.find(file => file.uuid === item.uuid)

			return shared === undefined ? null : { tag: "Shared", inner: [shared] }
		}

		const context = contextDir(item.context)

		if (context.tag !== "Shared") {
			return null
		}

		const listed = await sync.listSharedDir(context.inner[0].dir, context.inner[0].shareInfo, { signal })
		const file = listed.files.find(candidate => candidate.uuid === item.uuid)

		return file === undefined ? null : { tag: "File", inner: [file] }
	}

	// Stores what an item is missing: a tree is listed again, a file looked up. Deletes nothing.
	async function complete(item: OfflineItemRow, signal: AbortSignal): Promise<"done" | "offline"> {
		const run = newRun(item.uuid, signal, null)

		try {
			await withAbort(run, async () => {
				if (item.kind === "directory") {
					const target = item.context === null ? await ownDir(item.uuid, run.signal) : contextDir(item.context)

					if (target !== null && alive(run)) {
						await fillTree(run, target, null)
					}

					return
				}

				const entry = db().entry(item.uuid)

				if (entry === undefined || entry.present) {
					return
				}

				const file = await fileOf(item, run.signal)

				if (file !== null && alive(run)) {
					await downloadOne(run, file, item.uuid, entry.size)
				}
			})
		} catch (error) {
			thrown(run, error)
		}

		if (!alive(run)) {
			return "done"
		}

		if (run.offline) {
			return "offline"
		}

		finish(run, run.stop ?? run.firstFailure)

		return "done"
	}

	async function completeAll(items: readonly OfflineItemRow[], signal: AbortSignal): Promise<"done" | "offline"> {
		for (const item of items) {
			if (signal.aborted) {
				return "done"
			}

			if ((await complete(item, signal)) === "offline") {
				return "offline"
			}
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
			await files.remove(copies)
			feed.removed(removed)
		}

		for (const [id, mark] of marks) {
			if (wanted.has(mark.uuid)) {
				settleMark(id, "cancelled")
			}
		}

		postStatus()
	}

	// Stats every stored copy, a page at a time; a missing or wrong-sized one becomes absent.
	async function verifyDisk(signal: AbortSignal): Promise<void> {
		const roots = new Set<string>()
		const gone: string[] = []
		let after = ""

		for (;;) {
			const page = db().presentFilesPage(after, 1000)

			for (const copy of page) {
				if (signal.aborted) {
					return
				}

				if (!(await files.holds(copy.uuid, copy.size))) {
					const current = db()
					const root = current.rootOf(copy.uuid)

					current.setPresent(copy.uuid, false)
					gone.push(copy.uuid)

					if (root !== undefined) {
						roots.add(root)
					}
				}
			}

			const last = page.at(-1)

			if (last === undefined || page.length < 1000) {
				break
			}

			after = last.uuid
		}

		const current = db()

		for (const root of roots) {
			current.refreshItemTotals(root)
		}

		feed.removed({ files: gone })
		postStatus()
	}

	function jobFor(item: OfflineItemRow): OfflineJob {
		if (item.scope === "shared") {
			return { t: "shared", manual: true }
		}

		return item.kind === "file" && item.parentUuid !== null
			? { t: "parent", parent: item.parentUuid }
			: { t: "tree", root: item.uuid, full: true }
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
			await runUnmark(store === null ? [] : store.items().map(item => item.uuid))
			await fs.rm(offlineStagingDir(dir), { recursive: true, force: true })
			await files.sweep(store === null ? new Set() : store.entryUuids())

			return "done"
		}

		if (store === null || signal.aborted) {
			return "done"
		}

		const current = store

		switch (job.t) {
			case "tree": {
				const item = current.item(job.root)

				return item === undefined ? "done" : complete(item, signal)
			}
			case "parent":
				return completeAll(
					current.itemsWithParent(job.parent).filter(item => item.kind === "file" && item.scope === "own"),
					signal
				)
			case "shared":
				return completeAll(
					current.items().filter(item => item.scope === "shared"),
					signal
				)
			case "own":
				return completeAll(
					current.items().filter(item => item.scope === "own"),
					signal
				)
			case "verify":
				await verifyDisk(signal)

				return "done"
		}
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

			return "done"
		} finally {
			resolveWaiter(job)
		}
	}

	function resolveWaiter(job: OfflineJob): void {
		const waiter = waiters.get(job)

		if (waiter !== undefined) {
			waiters.delete(job)
			waiter()
		}
	}

	// Whether running `by` makes `job` redundant: an unmark covers the passes of the items it removes.
	function covers(by: OfflineJob, job: OfflineJob): boolean {
		if (by.t !== "unmark") {
			return false
		}

		const wanted = new Set(by.uuids)

		switch (job.t) {
			case "mark": {
				const mark = marks.get(job.rowId)

				return mark !== undefined && wanted.has(mark.uuid)
			}
			case "tree":
				return wanted.has(job.root)
			case "parent": {
				const files = (store?.itemsWithParent(job.parent) ?? []).filter(item => item.kind === "file" && item.scope === "own")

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

				if (!exists || closing) {
					return
				}

				const current = await openStore()

				if (current === null) {
					return
				}

				await files.sweep(current.entryUuids())
				feed.snapshot(current.snapshot())
				postStatus()

				// Left downloading by a crash or a kill mid-mark (main settled its row interrupted).
				for (const item of current.items()) {
					if (item.state === "downloading") {
						scheduler.now(jobFor(item))
					}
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
				} catch (error) {
					feed.settled(item.id, "error", classifyTransfer(sdk, error))

					continue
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
		search: (query, limit) => read(current => current.search(nameCollisionKey(query), limit).map(offlineEntryOf), []),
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

			scheduler.now({ t: "verify" })
			scheduler.now({ t: "own" })
			scheduler.now({ t: "shared", manual: true })
			scheduler.resume()
		},
		retry: uuids => {
			const items = read(current => uuids.flatMap(uuid => current.item(uuid) ?? []), [])

			for (const item of items) {
				scheduler.now(jobFor(item))
			}

			scheduler.resume()
		},
		missing: uuid => {
			read(current => {
				const entry = current.entry(uuid)

				if (entry === undefined || entry.kind !== "file") {
					return
				}

				const item = current.item(entry.root)

				if (entry.present) {
					current.setPresent(uuid, false)
					current.refreshItemTotals(entry.root)
					feed.removed({ files: [uuid] })
					postStatus()
				}

				if (item !== undefined) {
					scheduler.now(jobFor(item))
				}
			}, undefined)
		},
		resume: () => {
			scheduler.resume()
		},
		close: async () => {
			closing = true
			await scheduler.stop()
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
