import path from "node:path"
import type * as Napi from "@filen/sdk-rs"
import { transferRetryStateOf, type TransferRetryState } from "@filen/shared/transferRetry"
import { DESKTOP_OFFLINE_UUID_RE, type DesktopSdkRef, type DesktopTransferError, type DesktopTransferOutcome } from "@filen/shared/desktop"
import { SdkShapeError, ubrnOf, wasmOf } from "@filen/shared/sdkShapes"
import { parseEnvelope, stringifyEnvelope } from "@filen/shared/session"
import {
	type FromNative,
	type HostFileTurn,
	type NativeOpArgs,
	type NativeOpResult,
	type NativeTransferEvent,
	type NativeTransferSpec,
	type NativeTreeEntry,
	SDK_VALUE_MAX_LENGTH,
	stableUuidSchema,
	TRANSFER_EVENTS_MAX,
	transferIdSchema,
	type TransfersOp
} from "../shared/nativeProtocol.ts"
import { isTempSessionFile } from "../shared/tempLayout.ts"
import { type CommitFs, commitDownload, makeFreeDirectory, stagingPathOf } from "./commitDownload.ts"
import { type CopyRange, CopySourceUnusable } from "./copyRange.ts"
import { napiTime } from "./offline/events.ts"
import type { OfflineExporter } from "./offline/export.ts"
import { freeCopyName, normalDirOf, type OpenResolveClient, resolveOpenCopy } from "./openCopyResolve.ts"
import { boundedCount } from "./preparations.ts"
import type { Quarantine } from "./quarantine.ts"
import { FEED_INTERVAL_MS } from "./reducer.ts"
import { classifyTransfer, classifyTransferItem, isCancelled, TransferCommitError, type TransferErrorSdk } from "./transferErrors.ts"

// Drive uploads and downloads on real paths, run on the napi client. Every call carries a ManagedFuture (abort and
// pause); the SDK caps concurrency client-wide (open files, request limiter), so each transfer is one call and there
// is no queue here. Progress is coalesced into one host message per round; nothing is timed while idle.

// The napi transfer surface the registry uses. SDK items reach it from sdkShapes, which builds each one for its
// variant and checks every field; the registry reads only the facts it needs off them (fileFacts).
export type TransferClient = Pick<Napi.JsClient, (typeof TRANSFER_METHODS)[number]> &
	// Absent from an addon older than the file turns: a take is then "unsupported" and the page's upload goes on without.
	Partial<Pick<Napi.JsClient, "takeFileTurn">>

export interface TransferSdk extends TransferErrorSdk, Pick<typeof Napi, "PauseSignal" | "ManagedAbortController"> {}

export interface TransferRegistry {
	start(specs: readonly NativeTransferSpec[]): void
	cancel(ids: readonly string[]): void
	setPaused(ids: readonly string[], paused: boolean): void
	listTree(args: {
		listingId: string
		items: readonly { ref: DesktopSdkRef; name: string }[]
		maxEntries: number
	}): Promise<{ entries: NativeTreeEntry[] } | { tooMany: number }>
	releaseTree(listingId: string): void
	// A turn among the client's files at once for an upload another client runs (the page's), in line with this client's
	// own transfers: resolves "held" once had, "released" once released or aborted before that, "unsupported" at once
	// without takeFileTurn. Held until released or abortAll; `paused` holds no place until resumed.
	takeTurn(id: string, paused: boolean): Promise<HostFileTurn>
	releaseTurns(ids: readonly string[]): void
	pauseTurn(id: string, paused: boolean): void
	// Aborts everything and posts nothing from then on: main's view of the host is the only source of "interrupted".
	abortAll(): void
	// Running transfers plus held listings.
	active(): number
}

const TRANSFER_METHODS = [
	"root",
	"uploadFile",
	"downloadFileToPath",
	"downloadDirRecursively",
	"listDirRecursiveWithPaths",
	"getFileByStableUuidOptional",
	"getDirOptional",
	"listDir"
] as const satisfies readonly (keyof Napi.JsClient)[]

function hasFunctions(value: object, names: readonly string[]): boolean {
	return names.every(name => typeof (value as Record<string, unknown>)[name] === "function")
}

// The addon and client as the registry's surface, or null when the loaded addon predates the transfer exports.
export function transferBindings(addon: object, client: object): { sdk: TransferSdk; client: TransferClient } | null {
	if (!hasFunctions(addon, ["PauseSignal", "ManagedAbortController"]) || !hasFunctions(client, TRANSFER_METHODS)) {
		return null
	}

	return { sdk: addon as TransferSdk, client: client as TransferClient }
}

// Per transfer, the per-item failures named in the log; the rest are only counted.
const LOGGED_ERRORS = 20

// A directory transfer's files, which decide whether it settles done or completedWithErrors.
interface DirectoryFiles {
	done: number
	failed: number
	// The message of the first file that failed on a full disk, which ended the download.
	full: string | null
}

interface Entry {
	readonly id: string
	readonly spec: NativeTransferSpec
	readonly controller: Napi.ManagedAbortController
	readonly pause: Napi.PauseSignal
	readonly future: Napi.ManagedFuture
	// Stops the calls that take an AbortSignal (an offline directory export's listing and lookups).
	readonly abort: AbortController
	size: number
	bytes: number
	// Where the SDK holds it on the network (onNetworkState), sent with its figures; only the SDK's resume or end clears
	// it (other chunks move while one waits).
	retry: TransferRetryState | null
	// Directory transfers: counts only, never the items.
	files: DirectoryFiles | null
	// Directory downloads: the files the scan found, which done + failed must reach.
	scanTotal: number | null
	dirty: boolean
	cancelled: boolean
	// The file is being put under its final name: a cancel from here on no longer stops it.
	committing: boolean
	// Set while the download waits behind another of the same file into the same directory: a cancel calls it, so the
	// entry leaves the queue at once.
	waiting: (() => void) | null
	logged: number
	// Waiting for a resume (an offline directory export between files); a resume or a cancel calls them.
	readonly resumed: Set<() => void>
	// The quarantine marks in flight, which the transfer waits for before it settles.
	marking: Promise<void>
	// Paths that arrived while a mark was in flight, marked together next; null while none is.
	unmarked: { files: string[]; directories: string[] } | null
}

type Settled = {
	uploaded?: string | undefined
	uploadedUuid?: string
	uploadedStableUuid?: string
	savedPath?: string | undefined
	outcome?: DesktopTransferOutcome
}

type Obj = Record<string, unknown>

function obj(value: unknown): Obj {
	return typeof value === "object" && value !== null ? (value as Obj) : {}
}

// The record inside a `{ tag, inner: [record] }` enum value.
function innerOf(value: unknown): unknown {
	const inner = obj(value)["inner"]

	return Array.isArray(inner) ? inner[0] : undefined
}

// Bounded: a file's size is what its uploader's metadata says, and main refuses a count past the protocol's limit.
function count(value: unknown): number {
	return typeof value === "bigint" && value > 0n ? boundedCount(value) : 0
}

// What the registry reads off a ubrn File (or SharedFile/LinkedFile): never its keys.
function fileFacts(file: unknown): { uuid: string; stableUuid: string | null; size: number; mtimeMs: number | null } {
	const record = obj(file)

	if (typeof record["uuid"] !== "string") {
		throw new SdkShapeError("file: expected a uuid")
	}

	const meta = obj(record["meta"])
	const modified = meta["tag"] === "Decoded" ? obj(innerOf(meta))["modified"] : undefined

	return {
		uuid: record["uuid"],
		stableUuid: typeof record["stableUuid"] === "string" ? record["stableUuid"] : null,
		size: count(record["size"]),
		mtimeMs: typeof modified === "bigint" ? napiTime(modified) : null
	}
}

// sdkShapes builds the napi value of the ref's variant and checks every field, so the value is that variant's enum.
function fileOf(ref: DesktopSdkRef): Napi.AnyFile {
	if (!ref.variant.startsWith("AnyFile.")) {
		throw new SdkShapeError("file: expected an AnyFile")
	}

	return ubrnOf(ref.variant, parseEnvelope(ref.value)) as Napi.AnyFile
}

function dirWithContextOf(ref: DesktopSdkRef): Napi.AnyDirWithContext {
	if (!ref.variant.startsWith("AnyDirWithContext.")) {
		throw new SdkShapeError("directory: expected an AnyDirWithContext")
	}

	return ubrnOf(ref.variant, parseEnvelope(ref.value)) as Napi.AnyDirWithContext
}

// A file turn the page's upload takes: its pause and abort, and the turn once had.
interface Turn {
	readonly controller: Napi.ManagedAbortController
	readonly pause: Napi.PauseSignal
	held: Napi.FileTurn | null
}

// A sentinel for a transfer cancelled before its SDK call started.
class Cancelled extends Error {}

export function createTransferRegistry(
	deps: {
		client: TransferClient
		sdk: TransferSdk
		fs: CommitFs & { copyRange: CopyRange }
		quarantine: Quarantine
		// The offline store's copy of a file uuid, for a downloadFile marked offline, and a copy found gone; null without
		// a store (then it downloads).
		offlineFile: { path(uuid: string): string; missing(uuid: string): void } | null
		// Serves downloadOfflineDirectory from the offline store; null without one (then it is a downloadDirectory).
		offline: OfflineExporter | null
		// downloadStored writes only to <openCopiesDir>/s-XXXXXX/<name>.
		openCopiesDir: string
		platform: NodeJS.Platform
		post(message: FromNative): void
		onAuthFailed(): void
		log: { warn(message: string): void }
	},
	intervalMs = FEED_INTERVAL_MS
): TransferRegistry {
	const { client, sdk, fs, quarantine, platform, log } = deps
	const entries = new Map<string, Entry>()
	const dirty = new Set<Entry>()
	let settles: NativeTransferEvent[] = []
	// The files of each listing main holds, until it releases it.
	const listings = new Map<string, Napi.File[]>()
	const turns = new Map<string, Turn>()
	// A turn's last pause state or its release that came before its take: main forwards them as soon as it has them, and
	// a take that waited for this host to start can arrive after them. Taken by the take (or ended by a release); the
	// rare one whose take never comes goes with the host.
	const early = new Map<string, boolean | "released">()
	// Listings in flight, each with what stops its SDK calls: a release aborts and removes it, so the listing stops and
	// nothing it found is held.
	const pendingListings = new Map<string, AbortController>()
	// dirname + "\0" + file uuid → the last download into that directory of that file. The SDK's own temp is
	// `<file uuid>.filendl` beside the target and is truncated on open, so these run one after the other.
	const chains = new Map<string, Promise<unknown>>()
	let timer: ReturnType<typeof setTimeout> | null = null
	let closed = false
	let authReported = false

	// One timer: the next round while something is waiting to be posted.
	function arm(): void {
		if (!closed && timer === null && (dirty.size > 0 || settles.length > 0)) {
			timer = setTimeout(round, intervalMs)
		}
	}

	function round(): void {
		timer = null

		if (closed) {
			return
		}

		const events: NativeTransferEvent[] = []

		for (const entry of dirty) {
			entry.dirty = false
			events.push({
				k: "progress",
				id: entry.id,
				size: entry.size,
				bytes: entry.bytes,
				...(entry.retry === null ? {} : { retry: entry.retry })
			})
		}

		dirty.clear()
		events.push(...settles)
		settles = []

		for (let start = 0; start < events.length; start += TRANSFER_EVENTS_MAX) {
			deps.post({ t: "transfers", events: events.slice(start, start + TRANSFER_EVENTS_MAX) })
		}

		arm()
	}

	function touch(entry: Entry): void {
		if (!entry.dirty && !closed) {
			entry.dirty = true
			dirty.add(entry)
			arm()
		}
	}

	function addBytes(entry: Entry, delta: bigint): void {
		entry.bytes += Number(delta)
		touch(entry)
	}

	// The SDK's onNetworkState for `entry`: changes only.
	function netState(entry: Entry): (state: Napi.TransferNetState) => void {
		return state => {
			const retry = transferRetryStateOf(state.tag)

			if (retry !== entry.retry) {
				entry.retry = retry
				touch(entry)
			}
		}
	}

	// Bounded here too: an export's total is a sum of sizes.
	function resize(entry: Entry, total: number): void {
		const size = Math.min(total, Number.MAX_SAFE_INTEGER)

		if (entry.size !== size) {
			entry.size = size
			touch(entry)
		}
	}

	function itemError(error: unknown): DesktopTransferError {
		return classifyTransferItem(sdk, error, platform)
	}

	// A full disk ends the download: the SDK would fetch the start of every file left only to fail writing it. Not a
	// cancel, so downloadDirectory settles it with the reason.
	function failed(entry: Entry, files: DirectoryFiles, items: readonly { path?: string; error?: unknown }[]): void {
		for (const item of items) {
			files.failed++

			const logs = entry.logged < LOGGED_ERRORS
			const reason = item.error !== undefined && (logs || files.full === null) ? itemError(item.error) : null

			if (reason?.code === "localFull" && files.full === null) {
				files.full = reason.message ?? ""
				entry.controller.abort()
				entry.pause.resume()
			}

			if (logs) {
				entry.logged++
				log.warn(
					`transfer ${entry.id}: ${item.path ?? "scanning an entry"} failed${reason === null ? "" : `: ${reason.code}`}${reason?.message === undefined ? "" : `: ${reason.message}`}`
				)
			}
		}
	}

	// What the per-item lines left out: the failures past the cap and the entries the SDK skipped.
	function logUnlisted(entry: Entry, outcome: DesktopTransferOutcome): void {
		const files = entry.files

		if (files === null) {
			return
		}

		if (files.failed > entry.logged) {
			log.warn(`transfer ${entry.id}: ${files.failed - entry.logged} more failed`)
		}

		// A cancelled or failed transfer never reached the rest; only a finished one skipped them.
		if (outcome === "completedWithErrors" && entry.scanTotal !== null && entry.scanTotal > files.done + files.failed) {
			log.warn(`transfer ${entry.id}: ${entry.scanTotal - files.done - files.failed} skipped`)
		}
	}

	// Marked before the transfer settles, so nothing can be opened unmarked; a failure only logs. Batches that arrive
	// while a mark is in flight join one next mark, so a slow mark never holds an array per SDK batch.
	function mark(entry: Entry, files: string[], directories: string[]): void {
		if (entry.unmarked !== null) {
			for (const file of files) {
				entry.unmarked.files.push(file)
			}

			for (const directory of directories) {
				entry.unmarked.directories.push(directory)
			}

			return
		}

		entry.marking = drainMarks(entry, files, directories)
	}

	async function drainMarks(entry: Entry, files: string[], directories: string[]): Promise<void> {
		let next = { files, directories }

		for (;;) {
			const unmarked = { files: [] as string[], directories: [] as string[] }

			entry.unmarked = unmarked

			await quarantine.mark(next.files, next.directories).catch((error: unknown) => {
				const count = next.files.length + next.directories.length
				const more = count > 1 ? ` and ${String(count - 1)} more` : ""

				log.warn(
					`quarantine of ${next.files[0] ?? next.directories[0] ?? ""}${more} failed: ${error instanceof Error ? error.message : String(error)}`
				)
			})

			if (unmarked.files.length + unmarked.directories.length === 0) {
				entry.unmarked = null

				return
			}

			next = unmarked
		}
	}

	function wake(entry: Entry): void {
		for (const resume of entry.resumed) {
			resume()
		}

		entry.resumed.clear()
	}

	// A paused call waits on its PauseSignal and would never see the abort.
	function stop(entry: Entry): void {
		entry.cancelled = true
		entry.pause.resume()
		entry.controller.abort()
		entry.abort.abort()
		wake(entry)
		entry.waiting?.()
	}

	// Gives a turn back: at once when had, else its abort drops it from the line (a paused one's abort takes effect on
	// its resume, so it is resumed after).
	function giveBack(turn: Turn): void {
		if (turn.held !== null) {
			turn.held.release()

			return
		}

		turn.controller.abort()
		turn.pause.resume()
	}

	function ensureRunning(entry: Entry): void {
		if (entry.cancelled) {
			throw new Cancelled()
		}
	}

	// Its turn comes when the previous download of the file into the directory settled, or at once when it is cancelled
	// meanwhile; a cancelled one never runs.
	async function turn(entry: Entry, previous: Promise<unknown>): Promise<void> {
		ensureRunning(entry)

		await Promise.race([
			previous,
			new Promise<void>(resolve => {
				entry.waiting = resolve
			})
		])
		entry.waiting = null
		ensureRunning(entry)
	}

	async function chained<T>(entry: Entry, target: string, fileUuid: string, run: () => Promise<T>): Promise<T> {
		const key = `${path.dirname(target)}\0${fileUuid}`
		const previous = chains.get(key) ?? Promise.resolve()
		const current = turn(entry, previous).then(run)
		// The next one waits for the download that holds the SDK temp, also when this one left the queue early.
		const tail = Promise.all([previous, current.catch(() => undefined)])

		chains.set(key, tail)

		// Dropped once the tail settled, never when this entry left early, so a later download still finds the holder.
		void tail.then(() => {
			if (chains.get(key) === tail) {
				chains.delete(key)
			}
		})

		return current
	}

	// Settles at once unless the entry is paused; else on its resume or cancel.
	function unpaused(entry: Entry): Promise<void> | undefined {
		return entry.pause.isPaused() && !entry.cancelled
			? new Promise<void>(resolve => {
					entry.resumed.add(resolve)
				})
			: undefined
	}

	// The store's copy of `uuid` into the staging path; false when the store no longer holds it as it should (gone,
	// unreadable or of another size), reported and its bytes taken back, so the caller downloads instead.
	async function copyStored(
		entry: Entry,
		offlineFile: { path(uuid: string): string; missing(uuid: string): void },
		uuid: string,
		size: number,
		staging: string
	): Promise<boolean> {
		let copied = 0
		let unusable = false

		try {
			await fs.copyRange(offlineFile.path(uuid), staging, entry.abort.signal, n => {
				copied += n
				addBytes(entry, BigInt(n))

				return unpaused(entry)
			})
		} catch (error) {
			if (!(error instanceof CopySourceUnusable)) {
				throw error
			}

			unusable = true
		}

		if (!unusable && copied === size) {
			return true
		}

		ensureRunning(entry)
		offlineFile.missing(uuid)
		addBytes(entry, BigInt(-copied))
		await fs.unlink(staging).catch((error: unknown) => {
			if (obj(error)["code"] !== "ENOENT") {
				throw error
			}
		})

		return false
	}

	// `write` fills the staging file `<id>.filendl` beside the target; the file is then put at the target and marked. The
	// staging file goes when a step fails.
	async function placeFile(
		entry: Entry,
		target: string,
		conflict: "replace" | "keepBoth",
		write: (staging: string) => Promise<void>
	): Promise<string> {
		const staging = stagingPathOf(target, entry.id)

		try {
			ensureRunning(entry)
			await write(staging)
			// A cancel that landed after the SDK finished but before the commit still wins.
			ensureRunning(entry)
			entry.committing = true

			const final = await commitDownload(fs, staging, target, conflict, platform)

			mark(entry, [final], [])

			return final
		} catch (error) {
			await fs.unlink(staging).catch((unlinkError: unknown) => {
				if (obj(unlinkError)["code"] !== "ENOENT") {
					log.warn(`staging file ${staging} not removed: ${String(obj(unlinkError)["code"])}`)
				}
			})

			throw error
		}
	}

	function downloadTo(
		entry: Entry,
		file: Napi.AnyFile,
		target: string,
		conflict: "replace" | "keepBoth",
		stored: { uuid: string; size: number } | null = null
	): Promise<string> {
		return placeFile(entry, target, conflict, async staging => {
			const offlineFile = deps.offlineFile

			if (stored === null || offlineFile === null || !(await copyStored(entry, offlineFile, stored.uuid, stored.size, staging))) {
				await client.downloadFileToPath(
					file,
					staging,
					{ onUpdate: delta => addBytes(entry, delta), onNetworkState: netState(entry) },
					entry.future
				)
			}
		})
	}

	// The store's copy of `uuid`, never downloaded: one gone from disk is reported to the store and fails localMissing.
	function copyFromStore(
		entry: Entry,
		offlineFile: { path(uuid: string): string; missing(uuid: string): void },
		uuid: string,
		target: string
	): Promise<string> {
		return placeFile(entry, target, "replace", async staging => {
			const size = await fs.stat(offlineFile.path(uuid)).then(
				stat => stat.size,
				(error: unknown) => {
					if (obj(error)["code"] !== "ENOENT") {
						throw error
					}

					return null
				}
			)

			if (size === null) {
				offlineFile.missing(uuid)
			} else {
				resize(entry, size)

				if (await copyStored(entry, offlineFile, uuid, size, staging)) {
					return
				}
			}

			throw new TransferCommitError("localMissing", `${uuid} is not in the offline store`)
		})
	}

	// The uploaded file's ids for the settle, each only as the protocol takes it.
	function uploadedIdsOf(entry: Entry, file: unknown): Pick<Settled, "uploadedUuid" | "uploadedStableUuid"> {
		let facts: ReturnType<typeof fileFacts>

		try {
			facts = fileFacts(file)
		} catch (error) {
			log.warn(`transfer ${entry.id}: the uploaded file has no uuid: ${error instanceof Error ? error.message : String(error)}`)

			return {}
		}

		return {
			...(transferIdSchema.allows(facts.uuid) ? { uploadedUuid: facts.uuid } : {}),
			...(facts.stableUuid !== null && stableUuidSchema.allows(facts.stableUuid) ? { uploadedStableUuid: facts.stableUuid } : {})
		}
	}

	// The created item as the capped envelope the page holds; left out (with a warning) when it does not convert.
	function envelopeOf(entry: Entry, kind: "File", value: unknown): string | undefined {
		try {
			const envelope = stringifyEnvelope(wasmOf(kind, value))

			if (envelope.length <= SDK_VALUE_MAX_LENGTH) {
				return envelope
			}
		} catch (error) {
			log.warn(
				`transfer ${entry.id}: the uploaded ${kind} did not convert: ${error instanceof Error ? error.message : String(error)}`
			)

			return undefined
		}

		log.warn(`transfer ${entry.id}: the uploaded ${kind} is too large to report`)

		return undefined
	}

	function directoryFiles(entry: Entry): DirectoryFiles {
		const files = { done: 0, failed: 0, full: null }

		entry.files = files

		return files
	}

	// The SDK's own directory download into `created`.
	async function downloadDirectory(entry: Entry, target: Napi.AnyDirWithContext, created: string, files: DirectoryFiles): Promise<void> {
		const call = client.downloadDirRecursively(
			created,
			{
				onQueryDownloadProgress: () => undefined,
				onScanProgress: (_dirs, _knownFiles, knownBytes) => {
					resize(entry, count(knownBytes))
				},
				onScanErrors: errors => {
					failed(
						entry,
						files,
						errors.map(error => ({ error }))
					)
				},
				onScanComplete: (_dirs, totalFiles, totalBytes) => {
					entry.scanTotal = count(totalFiles)
					resize(entry, count(totalBytes))
				},
				onDownloadUpdate: (dirs, downloaded, bytes) => {
					files.done += downloaded.length

					// The SDK reports each entry by its full local path (below `created`).
					if (dirs.length + downloaded.length > 0) {
						mark(
							entry,
							downloaded.map(item => item.path),
							dirs.map(item => item.path)
						)
					}

					addBytes(entry, bytes)
				},
				onDownloadErrors: errors => {
					failed(
						entry,
						files,
						errors.map(error => ({ path: error.path, error: error.error }))
					)
				},
				onNetworkState: netState(entry)
			},
			target,
			entry.future
		)

		await call.catch((error: unknown) => {
			if (files.full === null) {
				throw error
			}
		})

		// Its last failures can be reported just before it resolves, too late for the abort.
		if (files.full !== null) {
			ensureRunning(entry)

			throw new TransferCommitError("localFull", files.full)
		}
	}

	async function execute(entry: Entry): Promise<Settled> {
		const spec = entry.spec

		switch (spec.t) {
			case "downloadFile": {
				const file = fileOf(spec.file)
				const facts = fileFacts(innerOf(file))

				resize(entry, facts.size)

				// The host's own uuid, checked before it names a path in the store.
				const stored =
					spec.offline === true && DESKTOP_OFFLINE_UUID_RE.test(facts.uuid) ? { uuid: facts.uuid, size: facts.size } : null

				return {
					savedPath: await chained(entry, spec.path, facts.uuid, () => downloadTo(entry, file, spec.path, spec.conflict, stored))
				}
			}
			case "downloadListed": {
				const file = listings.get(spec.listingId)?.[spec.index]

				if (file === undefined) {
					throw new TransferCommitError("invalidItem", "no such listed file")
				}

				const facts = fileFacts(file)

				resize(entry, facts.size)

				return {
					savedPath: await chained(entry, spec.path, facts.uuid, () =>
						downloadTo(entry, { tag: "File", inner: [file] }, spec.path, "replace")
					)
				}
			}
			case "downloadStored": {
				const offlineFile = deps.offlineFile

				if (!isTempSessionFile(deps.openCopiesDir, spec.path)) {
					throw new TransferCommitError("invalidItem", "not an open copy path")
				}

				if (offlineFile === null) {
					throw new TransferCommitError("invalidItem", "no offline store")
				}

				return { savedPath: await copyFromStore(entry, offlineFile, spec.uuid, spec.path) }
			}
			case "downloadDirectory": {
				const target = dirWithContextOf(spec.dir)
				const files = directoryFiles(entry)

				ensureRunning(entry)

				// What a failed or cancelled download already wrote stays: it is the user's directory now.
				const created = await makeFreeDirectory(fs, spec.path)

				await downloadDirectory(entry, target, created, files)

				return { savedPath: created }
			}
			case "downloadOfflineDirectory": {
				const target = dirWithContextOf(spec.dir)
				const files = directoryFiles(entry)

				ensureRunning(entry)

				const created = await makeFreeDirectory(fs, spec.path)
				const outcome =
					deps.offline === null
						? "notOffline"
						: await deps.offline.exportTree({
								uuid: spec.uuid,
								dir: target,
								target: created,
								future: entry.future,
								signal: entry.abort.signal,
								sink: {
									scanned: (total, bytes) => {
										entry.scanTotal = total
										resize(entry, bytes)
									},
									bytes: delta => {
										entry.bytes += delta
										touch(entry)
									},
									fileDone: () => {
										files.done += 1
									},
									fileFailed: () => {
										files.failed += 1
									}
								},
								unpaused: () => unpaused(entry) ?? Promise.resolve(),
								// keepBoth, unlike the SDK's directory download (which replaces unless the same file): two
								// remote names that differ only in case both land on a case-insensitive disk.
								place: async (staging, final) => {
									ensureRunning(entry)
									mark(entry, [await commitDownload(fs, staging, final, "keepBoth", platform)], [])
								},
								placeDirectories: directories => {
									mark(entry, [], [...directories])
								}
							})

				if (outcome === "notOffline") {
					await downloadDirectory(entry, target, created, files)

					return { savedPath: created }
				}

				return { savedPath: created, outcome }
			}
			case "uploadFile": {
				const parent = normalDirOf(client, spec.parent)

				resize(entry, (await fs.stat(spec.path)).size)
				ensureRunning(entry)

				const file = await client.uploadFile(
					{
						parent,
						name: spec.name,
						created: undefined,
						modified: undefined,
						mime: undefined,
						noExif: false,
						noExifOverride: false
					},
					spec.path,
					{ onUpdate: delta => addBytes(entry, delta), onNetworkState: netState(entry) },
					entry.future
				)

				return { uploaded: envelopeOf(entry, "File", file), ...uploadedIdsOf(entry, file) }
			}
		}
	}

	function completed(entry: Entry): DesktopTransferOutcome {
		const files = entry.files

		if (files === null) {
			return "done"
		}

		// Entries the SDK skipped (unsafe names) are in the scan total but neither done nor failed.
		const skipped = entry.scanTotal !== null && entry.scanTotal > files.done + files.failed

		return files.failed > 0 || skipped ? "completedWithErrors" : "done"
	}

	async function run(entry: Entry): Promise<void> {
		let settled: Settled = {}
		let outcome: DesktopTransferOutcome
		let error: DesktopTransferError | undefined

		try {
			settled = await execute(entry)
			outcome = settled.outcome ?? completed(entry)
		} catch (caught) {
			if ((entry.cancelled && !entry.committing) || caught instanceof Cancelled || isCancelled(sdk, caught)) {
				outcome = "cancelled"
			} else {
				outcome = "error"
				error = classifyTransfer(sdk, caught, platform)
				log.warn(`transfer ${entry.id} failed: ${error.code}${error.message === undefined ? "" : `: ${error.message}`}`)

				if (error.code === "unauthenticated" && !authReported) {
					authReported = true
					deps.onAuthFailed()
				}
			}
		}

		logUnlisted(entry, outcome)
		await entry.marking
		entries.delete(entry.id)

		if (closed) {
			return
		}

		settles.push({
			k: "settled",
			id: entry.id,
			outcome,
			...(error === undefined ? {} : { error }),
			...(settled.uploaded === undefined ? {} : { uploaded: settled.uploaded }),
			...(settled.uploadedUuid === undefined ? {} : { uploadedUuid: settled.uploadedUuid }),
			...(settled.uploadedStableUuid === undefined ? {} : { uploadedStableUuid: settled.uploadedStableUuid }),
			...(settled.savedPath === undefined ? {} : { savedPath: settled.savedPath })
		})
		arm()
	}

	return {
		start: specs => {
			if (closed) {
				return
			}

			authReported = false

			for (const spec of specs) {
				if (entries.has(spec.id)) {
					log.warn(`transfer ${spec.id} is already running`)

					continue
				}

				const controller = new sdk.ManagedAbortController()
				const pause = new sdk.PauseSignal()
				const entry: Entry = {
					id: spec.id,
					spec,
					controller,
					pause,
					// Open-in-app runs ahead of bulk transfers, outside the files-at-once cap.
					future: {
						abortSignal: controller.signal(),
						pauseSignal: pause,
						interactive: spec.t === "downloadFile" && spec.interactive === true ? true : undefined
					},
					abort: new AbortController(),
					resumed: new Set(),
					size: 0,
					bytes: 0,
					retry: null,
					files: null,
					scanTotal: null,
					dirty: false,
					cancelled: false,
					committing: false,
					waiting: null,
					logged: 0,
					marking: Promise.resolve(),
					unmarked: null
				}

				entries.set(spec.id, entry)
				void run(entry)
			}
		},
		cancel: ids => {
			for (const id of ids) {
				const entry = entries.get(id)

				if (entry !== undefined && !entry.cancelled) {
					stop(entry)
				}
			}
		},
		setPaused: (ids, paused) => {
			for (const id of ids) {
				const pause = entries.get(id)?.pause

				if (paused) {
					pause?.pause()
				} else {
					pause?.resume()

					const entry = entries.get(id)

					if (entry !== undefined) {
						wake(entry)
					}
				}
			}
		},
		listTree: async ({ listingId, items, maxEntries }) => {
			const tree: NativeTreeEntry[] = []
			const files: Napi.File[] = []
			const controller = new AbortController()
			const { signal } = controller

			pendingListings.set(listingId, controller)

			try {
				for (const [source, item] of items.entries()) {
					// Released: main no longer waits for the answer.
					if (signal.aborted) {
						return { entries: [] }
					}

					if (item.ref.variant.startsWith("AnyFile.")) {
						const facts = fileFacts(innerOf(fileOf(item.ref)))

						tree.push({
							segments: [item.name],
							directory: false,
							size: facts.size,
							mtimeMs: facts.mtimeMs,
							listIndex: null,
							source
						})
					} else {
						const listed = await client
							.listDirRecursiveWithPaths(
								dirWithContextOf(item.ref),
								undefined,
								{
									onErrors: errors => {
										log.warn(`listing ${item.name}: ${String(errors.length)} entries not listed`)
									}
								},
								{ signal }
							)
							.catch((error: unknown) => {
								if (signal.aborted) {
									return null
								}

								throw error
							})

						// Released while it listed: the SDK stopped, nothing to answer.
						if (listed === null) {
							return { entries: [] }
						}

						const known = tree.length + 1 + listed.dirs.length + listed.files.length

						if (known > maxEntries) {
							return { tooMany: known }
						}

						tree.push({ segments: [item.name], directory: true, size: 0, mtimeMs: null, listIndex: null, source })

						for (const dir of listed.dirs) {
							if (dir.path !== "") {
								tree.push({
									segments: [item.name, ...dir.path.split("/")],
									directory: true,
									size: 0,
									mtimeMs: null,
									listIndex: null,
									source
								})
							}
						}

						for (const file of listed.files) {
							const facts = fileFacts(file.file)

							tree.push({
								segments: [item.name, ...file.path.split("/")],
								directory: false,
								size: facts.size,
								mtimeMs: facts.mtimeMs,
								listIndex: files.length,
								source
							})
							files.push(file.file)
						}
					}

					if (tree.length > maxEntries) {
						return { tooMany: tree.length }
					}
				}
			} finally {
				if (pendingListings.get(listingId) === controller) {
					pendingListings.delete(listingId)
				}

				// Released (or aborted) while listing: nothing is held.
				if (signal.aborted || closed) {
					files.length = 0
				}
			}

			if (files.length > 0) {
				listings.set(listingId, files)
			}

			return { entries: tree }
		},
		releaseTree: listingId => {
			pendingListings.get(listingId)?.abort()
			pendingListings.delete(listingId)
			listings.delete(listingId)
		},
		takeTurn: async (id, paused) => {
			if (closed || turns.has(id)) {
				throw new Error(closed ? "transfers stopped" : `turn ${id} is already taken`)
			}

			if (client.takeFileTurn === undefined) {
				return "unsupported"
			}

			const before = early.get(id)

			early.delete(id)

			if (before === "released") {
				return "released"
			}

			const controller = new sdk.ManagedAbortController()
			const pause = new sdk.PauseSignal()
			const turn: Turn = { controller, pause, held: null }

			if (before ?? paused) {
				pause.pause()
			}

			turns.set(id, turn)

			let held: Napi.FileTurn

			try {
				held = await client.takeFileTurn({ abortSignal: controller.signal(), pauseSignal: pause, interactive: undefined })
			} catch (error) {
				// Released while in line (by main or abortAll).
				if (turns.get(id) !== turn) {
					return "released"
				}

				turns.delete(id)

				throw error
			}

			if (turns.get(id) !== turn) {
				held.release()

				return "released"
			}

			turn.held = held

			return "held"
		},
		releaseTurns: ids => {
			for (const id of ids) {
				const turn = turns.get(id)

				if (turn === undefined) {
					early.set(id, "released")
				} else {
					turns.delete(id)
					giveBack(turn)
				}
			}
		},
		pauseTurn: (id, paused) => {
			const pause = turns.get(id)?.pause

			if (pause === undefined) {
				if (early.get(id) !== "released") {
					early.set(id, paused)
				}
			} else if (paused) {
				pause.pause()
			} else {
				pause.resume()
			}
		},
		abortAll: () => {
			closed = true

			for (const turn of turns.values()) {
				giveBack(turn)
			}

			turns.clear()
			early.clear()

			if (timer !== null) {
				clearTimeout(timer)
				timer = null
			}

			for (const entry of entries.values()) {
				stop(entry)
			}

			listings.clear()

			for (const controller of pendingListings.values()) {
				controller.abort()
			}

			pendingListings.clear()
			dirty.clear()
			settles = []
		},
		active: () => entries.size + listings.size
	}
}

export type TransferOpHandlers = { [K in TransfersOp]: (args: NativeOpArgs<K>) => Promise<NativeOpResult<K>> }

export function transferOps(registry: TransferRegistry, client: OpenResolveClient): TransferOpHandlers {
	return {
		transfersStart: args => {
			registry.start(args.specs)

			return Promise.resolve(null)
		},
		transfersCancel: args => {
			registry.cancel(args.ids)

			return Promise.resolve(null)
		},
		transfersPause: args => {
			registry.setPaused(args.ids, args.paused)

			return Promise.resolve(null)
		},
		transfersListTree: args => registry.listTree(args),
		transfersReleaseTree: args => {
			registry.releaseTree(args.listingId)

			return Promise.resolve(null)
		},
		transfersTakeTurn: async args => ({ turn: await registry.takeTurn(args.id, args.paused) }),
		transfersReleaseTurns: args => {
			registry.releaseTurns(args.ids)

			return Promise.resolve(null)
		},
		transfersPauseTurn: args => {
			registry.pauseTurn(args.id, args.paused)

			return Promise.resolve(null)
		},
		transfersOpenResolve: args => resolveOpenCopy(client, args),
		transfersFreeName: args => freeCopyName(client, args)
	}
}
