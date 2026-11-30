import { randomUUID } from "node:crypto"
import path from "node:path"
import type { OpenDialogOptions, SaveDialogOptions } from "electron"
import {
	DESKTOP_OFFLINE_UUID_RE,
	type DesktopDownloadDirectoryChoice,
	type DesktopPrefs,
	type DesktopSdkRef,
	type DesktopSyncHostState,
	type DesktopTransfer,
	type DesktopTransferError,
	type DesktopTransferEvent,
	type DesktopTransferKind,
	type DesktopTransferOrigin,
	type DesktopTransferOutcome,
	type DesktopTransferProgress,
	type DesktopTransferResult,
	type DesktopTransferStart,
	type DesktopUploadParent,
	type DesktopUploadStart
} from "@filen/shared/desktop"
import { localCollisionKey, localName, type LocalPlatform } from "@filen/shared/localName"
import { CHANNELS, TRANSFER_ITEMS_MAX } from "../../shared/channels.ts"
import {
	type FromNative,
	LISTING_TTL_MS,
	type NativeTransferEvent,
	type NativeTransferSpec,
	type NativeTreeEntry,
	sdkValuesFit,
	specSdkLength,
	stagingName,
	TEXT_MAX,
	TRANSFER_SDK_MAX_LENGTH,
	UUID_STEM
} from "../../shared/nativeProtocol.ts"
import type { NativeSupervisor } from "../native/supervisor.ts"
import { LIST_TREE_TIMEOUT_MS, type NativeTransfersResult } from "../native/rpc.ts"
import type { Page } from "../pages.ts"
import type { StagingEntry, StagingJournal } from "./journal.ts"
import { freeTarget } from "./paths.ts"

// Drive transfers on real paths, run by the native host: where downloads go (dialogs, the download directory pref,
// keep-both names), the rows the page shows, the host's events fanned out per round, and every way a transfer ends
// without the host (a stopped host, a sign-out, a failed start). SDK values pass through untouched; main reads only a
// file's uuid, for the SDK temp's name.

export type DownloadDestination =
	// The download directory pref, else a dialog; `ask`: always the directory picker.
	| { kind: "prefs"; ask?: boolean }
	// Keep-both names inside `path`.
	| { kind: "directory"; path: string }
	// One item to exactly `path`: replace for the save dialog, macOS promise URLs and temp trees.
	| { kind: "exact"; path: string; conflict: "replace" | "keepBoth" }

// A destination with its dialog answered.
type ResolvedDestination = Exclude<DownloadDestination, { kind: "prefs" }>

export interface NativeDownloadItem {
	kind: DesktopTransferKind
	ref: DesktopSdkRef
	name: string
	size: number
}

// What a page row runs again from once it failed: an upload's local source and parent, a download's item and the
// destination its dialog resolved to (no dialog again).
type Reissue =
	| { direction: "upload"; path: string; parent: DesktopUploadParent }
	| { direction: "download"; item: NativeDownloadItem; destination: ResolvedDestination }

export interface DownloadSettle {
	id: string
	outcome: DesktopTransferOutcome
	error?: DesktopTransferError
	path: string | null
}

// uploadedUuid, uploadedStableUuid: the uploaded file's, when the host reported them (a file upload that settled done).
export interface UploadSettle {
	id: string
	outcome: DesktopTransferOutcome
	error?: DesktopTransferError
	uploadedUuid: string | null
	uploadedStableUuid: string | null
}

export interface UploadWatch {
	onSettled(settle: UploadSettle): void
}

// onTemp: once the host acked a file download, the file the SDK grows: join(dirname(target), fileUuid + ".filendl").
export interface DownloadWatch {
	onProgress?(id: string, bytes: number, size: number): void
	onTemp?(id: string, path: string): void
	onSettled(settle: DownloadSettle): void
}

// itemUuid: the item the row works on (DesktopTransfer.itemUuid).
export interface ExternalRowSpec {
	kind: DesktopTransferKind
	name: string
	parentUuid: string | null
	size: number
	itemUuid: string
}

// Rows another service runs on the host: direction "download", one group per call, revealable false; shown,
// progressed and settled from host events like the host's own; never paused (setPaused leaves them out before it
// pushes); a cancel goes to `cancel`. `acked`: the host took them; `failed`: it did not, which ends them.
export interface ExternalRows {
	ids: string[]
	acked(): void
	failed(error: DesktopTransferError): void
}

export interface TransfersService {
	startDownload(request: {
		items: readonly NativeDownloadItem[]
		destination: DownloadDestination
		origin: DesktopTransferOrigin
		watch?: DownloadWatch
		revealable?: boolean
	}): Promise<DesktopTransferResult<DesktopTransferStart>>
	listTree(request: {
		listingId: string
		items: readonly NativeDownloadItem[]
		maxEntries: number
	}): Promise<DesktopTransferResult<{ entries: NativeTreeEntry[] } | { tooMany: number }>>
	// Files of a held listing into exact temp paths (drag-out only): rows with origin "drag", never revealable.
	startListedDownload(request: {
		listingId: string
		entries: readonly { index: number; path: string; name: string; size: number }[]
		watch: DownloadWatch
	}): Promise<DesktopTransferResult<DesktopTransferStart>>
	releaseTree(listingId: string): void
	// Rows only, nothing sent: the caller starts them on the host and reports the answer.
	startExternal(request: {
		userId: string
		origin: "offline"
		rows: readonly ExternalRowSpec[]
		cancel(ids: readonly string[]): void
	}): ExternalRows
	// `name`: the cloud name of the one file in `paths` (invalidItem with any other count); a directory path with a name
	// is skipped.
	startUpload(request: {
		paths: readonly string[]
		parent: DesktopUploadParent
		origin: DesktopTransferOrigin
		name?: string
		uploadWatch?: UploadWatch
	}): Promise<DesktopTransferResult<DesktopUploadStart>>
	// The offline store's copy of file `uuid` to exactly `target` (a temp path main made), never downloaded: one row with
	// origin "open", never revealable, never retried.
	startStoredDownload(request: {
		uuid: string
		name: string
		size: number
		target: string
		watch: DownloadWatch
	}): Promise<DesktopTransferResult<DesktopTransferStart>>
	// Called once for every row that settles done; returns the unsubscribe.
	onSettledDone(listener: () => void): () => void
	pickUpload(kind: DesktopTransferKind, parent: DesktopUploadParent): Promise<DesktopTransferResult<DesktopTransferStart>>
	// Failed page rows of the signed-in user run again as new rows, each record taken once. One upload per parent, one
	// download per destination; `skipped`: indexes of ids without a record, or whose path is gone.
	retry(ids: readonly string[]): Promise<DesktopTransferResult<DesktopUploadStart>>
	cancel(ids: readonly string[]): void
	setPaused(ids: readonly string[], paused: boolean): void
	list(): DesktopTransfer[]
	subscribe(page: Page, on: boolean): void
	pageGone(pageId: number): void
	reveal(id: string): Promise<DesktopTransferResult<null>>
	open(id: string): Promise<DesktopTransferResult<null>>
	chooseDownloadDirectory(): Promise<DesktopDownloadDirectoryChoice>
	nativeEvent(message: Extract<FromNative, { t: "transfers" }>, userId: string): void
	hostChanged(state: DesktopSyncHostState, generation: number): void
	// No host call: the host's own shutdown aborts what it runs. Ends every row now; the returned call removes their
	// staging files, once the host has stopped writing them.
	signedOut(): () => Promise<void>
	// Running transfers plus held listings (of `userId` when given): the host stays up while this is above 0.
	active(userId?: string): number
}

export interface TransfersServiceDeps {
	supervisor: Pick<NativeSupervisor, "callTransfers" | "callTransfersIfRunning" | "user" | "ensure" | "generation">
	prefs: { get(): DesktopPrefs; setDownloadDirectory(path: string | null): Promise<DesktopPrefs> }
	dialogs: { save(options: SaveDialogOptions): Promise<string | null>; open(options: OpenDialogOptions): Promise<string[] | null> }
	fs: {
		stat(path: string): Promise<{ isFile(): boolean; isDirectory(): boolean; size: number } | null>
		// lstat-like: a dangling link counts as there.
		exists(path: string): Promise<boolean>
	}
	shell: { showItemInFolder(path: string): void; openPath(path: string): Promise<string> }
	journal: StagingJournal
	// The offline store as main mirrors it, read when a download is planned.
	offline: { localPath(uuid: string): string | null; holdsDirectory(uuid: string): boolean }
	downloadsDir(): string
	platform: NodeJS.Platform
	now(): number
	log: { info(message: string): void; warn(message: string): void }
}

// Finished downloads reveal and open can still reach; oldest dropped first.
const FINISHED_KEPT = 200
// Failed rows retry can run again; oldest settled dropped first. The page keeps its newest-started 200 finished rows,
// which may have settled in any order, so main keeps far more than that window to answer every Retry it shows.
const FAILED_KEPT = TRANSFER_ITEMS_MAX

interface Row {
	transfer: DesktopTransfer
	userId: string
	// Download target (the host's savedPath once settled), an upload's local source; null for none. Logged at settle.
	path: string | null
	// The host generation that acked the start; null until then.
	generation: number | null
	watch: DownloadWatch | undefined
	uploadWatch: UploadWatch | undefined
	// The SDK temp a file download grows, reported to watch.onTemp on the ack.
	temp: string | null
	reservation: string | null
	// A cancel asked for before the ack; sent with it.
	cancelled: boolean
	// What retry re-runs it from once it failed; null for rows not started by the page (drag-outs, external rows).
	reissue: Reissue | null
	// An external row's cancel, instead of transfersCancel; null for the host's own transfers.
	external: ((ids: readonly string[]) => void) | null
}

interface Listing {
	userId: string
	usedAt: number
	generation: number
}

interface PlannedRow {
	spec: NativeTransferSpec
	row: Row
	staging: StagingEntry | null
}

const UNAUTHENTICATED = { ok: false, error: { code: "unauthenticated" } } as const

const INVALID = { ok: false, error: { code: "invalidItem" } } as const

const CANCELED = { ok: true, value: { status: "canceled" } } as const

// The longest cloud name an upload takes (the protocol's uploadFile name).
const UPLOAD_NAME_MAX = 1024

type HostSettle = Pick<Extract<NativeTransferEvent, { k: "settled" }>, "uploaded" | "uploadedUuid" | "uploadedStableUuid" | "savedPath">

export function localPlatformOf(platform: NodeJS.Platform): LocalPlatform {
	return platform === "win32" || platform === "darwin" ? platform : "linux"
}

const UUID_KEY = '{"uuid":"'

// The uuid of a file ref, for the SDK temp's name; null when the value does not name one. A wasm File serializes its
// uuid first, read without parsing the value; any other order is parsed.
export function fileUuidOf(ref: DesktopSdkRef): string | null {
	if (ref.value.startsWith(UUID_KEY) && ref.value.charAt(UUID_KEY.length + 36) === '"') {
		const uuid = ref.value.slice(UUID_KEY.length, UUID_KEY.length + 36)

		return UUID_STEM.test(uuid) ? uuid : null
	}

	try {
		const value: unknown = JSON.parse(ref.value)
		const uuid = typeof value === "object" && value !== null && "uuid" in value ? value.uuid : undefined

		return typeof uuid === "string" && UUID_STEM.test(uuid) ? uuid : null
	} catch {
		return null
	}
}

// The file variants the offline store marks: an own file and one shared with the user. A linked (anonymous) file never
// takes the local path.
function storedFileVariant(ref: DesktopSdkRef): boolean {
	return ref.variant === "AnyFile.File" || ref.variant === "AnyFile.Shared"
}

type OfflineDirRef = Extract<NativeTransferSpec, { t: "downloadOfflineDirectory" }>["dir"]

// A directory ref the offline store can hold, with its uuid; null for any other (the drive root, a linked directory)
// or a value that names none. An own Dir carries its uuid on top, a shared one inside its `dir.inner`.
function offlineDirOf(ref: DesktopSdkRef): { ref: OfflineDirRef; uuid: string } | null {
	const variant = ref.variant

	if (
		variant !== "AnyDirWithContext.Normal.Dir" &&
		variant !== "AnyDirWithContext.Shared.Dir" &&
		variant !== "AnyDirWithContext.Shared.Root"
	) {
		return null
	}

	try {
		const value: unknown = JSON.parse(ref.value)
		const dir: unknown =
			variant === "AnyDirWithContext.Normal.Dir"
				? value
				: typeof value === "object" &&
					  value !== null &&
					  "dir" in value &&
					  typeof value.dir === "object" &&
					  value.dir !== null &&
					  "inner" in value.dir
					? value.dir.inner
					: undefined
		const uuid = typeof dir === "object" && dir !== null && "uuid" in dir ? dir.uuid : undefined

		return typeof uuid === "string" && DESKTOP_OFFLINE_UUID_RE.test(uuid) ? { ref: { variant, value: ref.value }, uuid } : null
	} catch {
		return null
	}
}

// Specs in host calls of at most the protocol's count and SDK size each (usually one; an upload repeats its parent per
// spec).
function batches(specs: readonly NativeTransferSpec[]): NativeTransferSpec[][] {
	if (specs.length <= TRANSFER_ITEMS_MAX && sdkValuesFit(specs, specSdkLength)) {
		return [[...specs]]
	}

	const result: NativeTransferSpec[][] = []
	let batch: NativeTransferSpec[] = []
	let length = 0

	for (const spec of specs) {
		const size = specSdkLength(spec)

		if (batch.length === TRANSFER_ITEMS_MAX || (batch.length > 0 && length + size > TRANSFER_SDK_MAX_LENGTH)) {
			result.push(batch)
			batch = []
			length = 0
		}

		batch.push(spec)
		length += size
	}

	result.push(batch)

	return result
}

export function createTransfersService(deps: TransfersServiceDeps): TransfersService {
	const { supervisor, dialogs, fs, journal, log } = deps
	const local = localPlatformOf(deps.platform)
	const rows = new Map<string, Row>()
	// Finished, revealable downloads: id → path, insertion order = age.
	const finished = new Map<string, string>()
	// Failed rows retry can run again: id → their user and source, insertion order = age.
	const failedRows = new Map<string, { userId: string; reissue: Reissue }>()
	const listings = new Map<string, Listing>()
	// listTree calls the host has not answered yet: listingId → their user, and whether main released them meanwhile.
	const listingsPending = new Map<string, { userId: string; released: boolean }>()
	// dirname + "\0" + collision key of the names in-flight downloads were given.
	const reserved = new Set<string>()
	const pages = new Map<number, Page>()
	let hostRunning = false
	// Bumped by each sign-out: a start begun before one must not reach the host.
	let signOuts = 0
	let lastDir: string | null = null
	let listingTimer: NodeJS.Timeout | undefined
	const settledDone = new Set<() => void>()

	function push(events: readonly DesktopTransferEvent[]): void {
		if (events.length === 0) {
			return
		}

		for (const page of pages.values()) {
			page.send(CHANNELS.transfersEvents, events)
		}
	}

	function reservationOf(target: string): string {
		return `${path.dirname(target)}\0${localCollisionKey(path.basename(target))}`
	}

	// Claims the candidate's name when nothing in flight holds it and nothing is on disk there.
	async function taken(candidate: string): Promise<boolean> {
		const key = reservationOf(candidate)

		if (reserved.has(key)) {
			return true
		}

		reserved.add(key)

		let exists: boolean

		try {
			exists = await fs.exists(candidate)
		} catch (error) {
			reserved.delete(key)

			throw error
		}

		if (exists) {
			reserved.delete(key)

			return true
		}

		return false
	}

	function release(planned: readonly PlannedRow[]): void {
		for (const { row } of planned) {
			if (row.reservation !== null) {
				reserved.delete(row.reservation)
			}
		}
	}

	// Sets `id`, dropping the oldest entry past `limit`.
	function keep<T>(map: Map<string, T>, id: string, value: T, limit: number): void {
		map.set(id, value)

		if (map.size > limit) {
			for (const oldest of map.keys()) {
				map.delete(oldest)

				break
			}
		}
	}

	function forget(row: Row): void {
		rows.delete(row.transfer.id)

		if (row.reservation !== null) {
			reserved.delete(row.reservation)
		}
	}

	// Ends a row and returns its settled event; `savedPath` from the host replaces the planned path.
	function settle(row: Row, outcome: DesktopTransferOutcome, error?: DesktopTransferError, host: HostSettle = {}) {
		const id = row.transfer.id
		const target = host.savedPath ?? row.path
		const uploaded = host.uploaded

		forget(row)

		const line = `transfers: ${id} ${outcome}${error === undefined ? "" : `: ${error.code}`}${target === null ? "" : ` ${target}`}`

		if (outcome === "error") {
			log.warn(line)
		} else {
			log.info(line)
		}

		if (row.transfer.revealable && target !== null && (outcome === "done" || outcome === "completedWithErrors")) {
			keep(finished, id, target, FINISHED_KEPT)
		}

		if (outcome === "error" && row.reissue !== null) {
			keep(failedRows, id, { userId: row.userId, reissue: row.reissue }, FAILED_KEPT)
		}

		row.watch?.onSettled({ id, outcome, ...(error === undefined ? {} : { error }), path: target })
		row.uploadWatch?.onSettled({
			id,
			outcome,
			...(error === undefined ? {} : { error }),
			uploadedUuid: host.uploadedUuid ?? null,
			uploadedStableUuid: host.uploadedStableUuid ?? null
		})

		if (outcome === "done") {
			for (const listener of settledDone) {
				listener()
			}
		}

		return {
			t: "settled",
			id,
			outcome,
			...(error === undefined ? {} : { error }),
			...(uploaded === undefined ? {} : { uploaded })
		} satisfies DesktopTransferEvent
	}

	function discard(ids: readonly string[]): Promise<void> {
		return ids.length === 0
			? Promise.resolve()
			: journal.discard(ids).catch((caught: unknown) => {
					log.warn(`transfers: staging not discarded: ${caught instanceof Error ? caught.message : String(caught)}`)
				})
	}

	// Rows that end without the host; returns their ids.
	function endLocally(ended: readonly Row[], outcome: DesktopTransferOutcome, error?: DesktopTransferError): string[] {
		if (ended.length > 0) {
			push(ended.map(row => settle(row, outcome, error)))
		}

		return ended.map(row => row.transfer.id)
	}

	// Rows that end without the host: their staging files are removed here.
	function settleLocally(ended: readonly Row[], outcome: DesktopTransferOutcome, error?: DesktopTransferError): void {
		void discard(endLocally(ended, outcome, error))
	}

	function activeOf(userId?: string): number {
		let count = 0

		for (const row of rows.values()) {
			if (userId === undefined || row.userId === userId) {
				count++
			}
		}

		for (const listing of listings.values()) {
			if (userId === undefined || listing.userId === userId) {
				count++
			}
		}

		return count
	}

	function idle(reason: string, userId: string): void {
		if (activeOf(userId) === 0) {
			supervisor.ensure(reason)
		}
	}

	// One timer while main holds listings: the first to pass the host's TTL.
	function armListings(): void {
		clearTimeout(listingTimer)
		listingTimer = undefined

		let at = Infinity

		for (const listing of listings.values()) {
			at = Math.min(at, listing.usedAt + LISTING_TTL_MS)
		}

		if (at === Infinity) {
			return
		}

		listingTimer = setTimeout(
			() => {
				listingTimer = undefined

				const now = deps.now()
				let expired = false

				for (const [id, listing] of listings) {
					if (listing.usedAt + LISTING_TTL_MS <= now) {
						listings.delete(id)
						expired = true
					}
				}

				armListings()

				if (expired) {
					supervisor.ensure("listing expired")
				}
			},
			Math.max(0, at - deps.now())
		)
	}

	function sendIfRunning(op: "transfersCancel" | "transfersPause", byUser: Map<string, string[]>, paused?: boolean): void {
		for (const [userId, ids] of byUser) {
			const sent =
				op === "transfersCancel"
					? supervisor.callTransfersIfRunning(op, { ids }, userId)
					: supervisor.callTransfersIfRunning(op, { ids, paused: paused === true }, userId)

			void sent.then(result => {
				if (!result.ok && result.error.code !== "hostUnavailable") {
					log.warn(`transfers: ${op} failed: ${result.error.code}`)
				}
			})
		}
	}

	function sendRelease(listingId: string, userId: string): void {
		void supervisor.callTransfersIfRunning("transfersReleaseTree", { listingId }, userId)
	}

	function snapshot(): DesktopTransfer[] {
		return [...rows.values()].map(row => ({ ...row.transfer, files: row.transfer.files === null ? null : { ...row.transfer.files } }))
	}

	function byUser(list: readonly Row[]): Map<string, string[]> {
		const grouped = new Map<string, string[]>()

		for (const row of list) {
			const ids = grouped.get(row.userId) ?? []

			ids.push(row.transfer.id)
			grouped.set(row.userId, ids)
		}

		return grouped
	}

	function newRow(
		userId: string,
		fields: Pick<
			DesktopTransfer,
			"direction" | "kind" | "origin" | "group" | "name" | "parentUuid" | "size" | "revealable" | "itemUuid"
		>,
		extra: {
			path: string | null
			reissue: Reissue | null
			watch?: DownloadWatch | undefined
			uploadWatch?: UploadWatch | undefined
			temp?: string | null
			reservation?: string | null
			external?: (ids: readonly string[]) => void
		}
	): Row {
		return {
			transfer: { id: randomUUID(), ...fields, bytes: 0, files: null, paused: false, startedAt: deps.now() },
			userId,
			path: extra.path,
			generation: null,
			watch: extra.watch,
			uploadWatch: extra.uploadWatch,
			temp: extra.temp ?? null,
			reservation: extra.reservation ?? null,
			cancelled: false,
			reissue: extra.reissue,
			external: extra.external ?? null
		}
	}

	// Records the rows, journals their staging, shows them, then hands them to the host in one call (more only past the
	// protocol's size). All or nothing: a failed call ends its rows and the later ones here and cancels the rows earlier
	// calls started (the host settles those). `epoch`: the sign-out count when the action began; `into`: where they go,
	// for the log.
	async function begin(
		userId: string,
		planned: readonly PlannedRow[],
		epoch: number,
		into: string
	): Promise<DesktopTransferResult<string[]>> {
		if (epoch !== signOuts) {
			release(planned)

			return UNAUTHENTICATED
		}

		for (const { row } of planned) {
			rows.set(row.transfer.id, row)
		}

		journal.add(planned.flatMap(item => (item.staging === null ? [] : [item.staging])))
		push([{ t: "added", transfers: planned.map(item => ({ ...item.row.transfer })) }])

		let failure: DesktopTransferError | null = null
		const acked: Row[] = []

		for (const batch of batches(planned.map(item => item.spec))) {
			// A sign-out ended every row.
			if (epoch !== signOuts) {
				return UNAUTHENTICATED
			}

			const ids = batch.map(spec => spec.id)

			if (failure !== null) {
				settleLocally(
					ids.flatMap(id => rows.get(id) ?? []),
					"error",
					failure
				)

				continue
			}

			const result: NativeTransfersResult<"transfersStart"> = await supervisor.callTransfers(
				"transfersStart",
				{ specs: batch },
				userId
			)
			// Rows a sign-out ended meanwhile are gone.
			const own = ids.flatMap(id => rows.get(id) ?? [])

			if (!result.ok) {
				failure = result.error

				if (failure.code === "timeout") {
					// The host may run them still.
					sendIfRunning("transfersCancel", new Map([[userId, ids]]))
				}

				settleLocally(own, "error", failure)

				const started = acked.filter(row => rows.get(row.transfer.id) === row && !row.cancelled)

				for (const row of started) {
					row.cancelled = true
				}

				sendIfRunning("transfersCancel", byUser(started))

				continue
			}

			const generation = supervisor.generation()
			const cancelled: Row[] = []
			const paused: Row[] = []

			for (const row of own) {
				row.generation = generation
				acked.push(row)

				if (row.cancelled) {
					cancelled.push(row)
				} else if (row.transfer.paused) {
					paused.push(row)
				}

				if (row.temp !== null) {
					row.watch?.onTemp?.(row.transfer.id, row.temp)
				}
			}

			sendIfRunning("transfersPause", byUser(paused), true)
			sendIfRunning("transfersCancel", byUser(cancelled))
		}

		if (failure !== null) {
			log.warn(`transfers: start failed: ${failure.code}`)
			idle("transfers settled", userId)

			return { ok: false, error: failure }
		}

		const direction = planned[0]?.row.transfer.direction ?? "download"

		log.info(`transfers: ${String(planned.length)} ${direction}${planned.length === 1 ? "" : "s"} started into ${into}`)

		return { ok: true, value: planned.map(item => item.row.transfer.id) }
	}

	async function existingDirectory(target: string): Promise<boolean> {
		return (await fs.stat(target))?.isDirectory() === true
	}

	async function pickDirectory(): Promise<string | null> {
		const picked = await dialogs.open({ properties: ["openDirectory", "createDirectory"], defaultPath: lastDir ?? deps.downloadsDir() })
		const dir = picked?.[0]

		if (dir === undefined) {
			return null
		}

		lastDir = dir

		return dir
	}

	// Where a `prefs` download goes: the pref's directory, else a save dialog for one file, else a directory picker.
	async function resolvePrefs(items: readonly NativeDownloadItem[], ask: boolean): Promise<ResolvedDestination | null> {
		const fixed = deps.prefs.get().downloadDirectory

		if (!ask && fixed !== null) {
			if (await existingDirectory(fixed)) {
				return { kind: "directory", path: fixed }
			}

			log.warn(`transfers: download directory ${fixed} is gone; asking`)
		}

		const [only] = items

		if (!ask && items.length === 1 && only?.kind === "file") {
			const saved = await dialogs.save({ defaultPath: path.join(lastDir ?? deps.downloadsDir(), localName(only.name, local)) })

			if (saved === null) {
				return null
			}

			lastDir = path.dirname(saved)

			return { kind: "exact", path: saved, conflict: "replace" }
		}

		const dir = await pickDirectory()

		return dir === null ? null : { kind: "directory", path: dir }
	}

	async function planDownload(
		item: NativeDownloadItem,
		destination: ResolvedDestination,
		common: { userId: string; group: string; origin: DesktopTransferOrigin; revealable: boolean; watch: DownloadWatch | undefined }
	): Promise<PlannedRow> {
		let target: string
		let reservation: string | null = null

		if (destination.kind === "exact") {
			target = destination.path
		} else {
			target = await freeTarget(destination.path, localName(item.name, local), item.kind, taken)
			reservation = reservationOf(target)
		}

		const uuid = item.kind === "file" ? fileUuidOf(item.ref) : null
		const row = newRow(
			common.userId,
			{
				direction: "download",
				kind: item.kind,
				origin: common.origin,
				group: common.group,
				name: item.name,
				parentUuid: null,
				size: item.size,
				revealable: common.revealable
			},
			{
				path: target,
				reissue: common.origin === "page" ? { direction: "download", item, destination } : null,
				watch: common.watch,
				temp: uuid === null ? null : path.join(path.dirname(target), stagingName(uuid)),
				reservation
			}
		)
		const id = row.transfer.id

		if (item.kind === "directory") {
			const stored = offlineDirOf(item.ref)

			if (stored !== null && deps.offline.holdsDirectory(stored.uuid)) {
				return {
					spec: { id, t: "downloadOfflineDirectory", dir: stored.ref, uuid: stored.uuid, path: target },
					row,
					staging: { id, dir: target, names: [], tree: true }
				}
			}

			return {
				spec: { id, t: "downloadDirectory", dir: item.ref, path: target },
				row,
				staging: { id, dir: target, names: [], tree: true }
			}
		}

		return {
			spec: {
				id,
				t: "downloadFile",
				file: item.ref,
				path: target,
				conflict: destination.kind === "exact" ? destination.conflict : "keepBoth",
				...(uuid !== null && storedFileVariant(item.ref) && deps.offline.localPath(uuid) !== null ? { offline: true as const } : {})
			},
			row,
			staging: { id, dir: path.dirname(target), names: [stagingName(id), ...(uuid === null ? [] : [stagingName(uuid)])], tree: false }
		}
	}

	// Every item's row in one destination; reservations made are released when one fails.
	async function planDownloads(
		items: readonly NativeDownloadItem[],
		destination: ResolvedDestination,
		common: Parameters<typeof planDownload>[2]
	): Promise<PlannedRow[]> {
		const planned: PlannedRow[] = []

		try {
			for (const item of items) {
				planned.push(await planDownload(item, destination, common))
			}
		} catch (error) {
			release(planned)

			throw error
		}

		return planned
	}

	// A row per path that is a file or a directory; `skipped`: the indexes of the rest. `name` (one file only) is the
	// cloud name.
	async function planUpload(
		userId: string,
		request: {
			paths: readonly string[]
			parent: DesktopUploadParent
			origin: DesktopTransferOrigin
			name?: string | undefined
			uploadWatch?: UploadWatch | undefined
		}
	): Promise<{ planned: PlannedRow[]; skipped: number[] }> {
		const group = randomUUID()
		const stats = await Promise.all(request.paths.map(target => fs.stat(target)))
		const planned: PlannedRow[] = []
		const skipped: number[] = []

		stats.forEach((stat, index) => {
			const local = request.paths[index] ?? ""
			const name = path.basename(local)
			const directory = stat?.isDirectory() === true

			if (stat === null || (!directory && !stat.isFile()) || name.length === 0 || name.length > 255) {
				log.warn(`transfers: ${local} not uploaded: ${stat === null ? "missing" : "not a file or directory"}`)
				skipped.push(index)

				return
			}

			if (directory && request.name !== undefined) {
				log.warn(`transfers: ${local} not uploaded: a name is for a file`)
				skipped.push(index)

				return
			}

			const row = newRow(
				userId,
				{
					direction: "upload",
					kind: directory ? "directory" : "file",
					origin: request.origin,
					group,
					name: request.name ?? name,
					parentUuid: request.parent.uuid,
					size: directory ? 0 : stat.size,
					revealable: false
				},
				{
					path: local,
					reissue: request.origin === "page" ? { direction: "upload", path: local, parent: request.parent } : null,
					uploadWatch: request.uploadWatch
				}
			)
			const id = row.transfer.id

			planned.push({
				spec: directory
					? { id, t: "uploadDirectory", path: local, parent: request.parent.ref, name }
					: {
							id,
							t: "uploadFile",
							path: local,
							parent: request.parent.ref,
							...(request.name === undefined ? {} : { name: request.name })
						},
				row,
				staging: null
			})
		})

		return { planned, skipped }
	}

	async function startUpload(request: {
		paths: readonly string[]
		parent: DesktopUploadParent
		origin: DesktopTransferOrigin
		name?: string
		uploadWatch?: UploadWatch
	}): Promise<DesktopTransferResult<DesktopUploadStart>> {
		if (
			request.name !== undefined &&
			(request.paths.length !== 1 || request.name.length === 0 || request.name.length > UPLOAD_NAME_MAX)
		) {
			return INVALID
		}

		const user = await supervisor.user()

		if (user === null) {
			return UNAUTHENTICATED
		}

		const epoch = signOuts
		const { planned, skipped } = await planUpload(user.userId, request)

		if (planned.length === 0) {
			return { ok: true, value: { status: "started", ids: [], skipped } }
		}

		const result = await begin(user.userId, planned, epoch, `directory ${request.parent.uuid}`)

		return result.ok ? { ok: true, value: { status: "started", ids: result.value, skipped } } : result
	}

	// An absolute target with no `:` below its root on Windows, where one names an NTFS stream.
	function usableTarget(target: string): boolean {
		if (deps.platform !== "win32") {
			return path.isAbsolute(target)
		}

		return path.win32.isAbsolute(target) && !target.slice(path.win32.parse(target).root.length).includes(":")
	}

	async function finishedPath(id: string): Promise<string | null> {
		const target = finished.get(id)

		return target !== undefined && (await fs.exists(target)) ? target : null
	}

	return {
		startDownload: async request => {
			const user = await supervisor.user()

			if (user === null) {
				return UNAUTHENTICATED
			}

			const epoch = signOuts
			const destination =
				request.destination.kind === "prefs"
					? await resolvePrefs(request.items, request.destination.ask === true)
					: request.destination

			if (destination === null) {
				return CANCELED
			}

			if (destination.kind === "exact" && request.items.length !== 1) {
				return INVALID
			}

			const common = {
				userId: user.userId,
				group: randomUUID(),
				origin: request.origin,
				revealable: request.revealable ?? request.origin === "page",
				watch: request.watch
			}
			const planned = await planDownloads(request.items, destination, common)
			const into = destination.kind === "directory" ? destination.path : path.dirname(destination.path)
			const result = await begin(user.userId, planned, epoch, into)

			return result.ok ? { ok: true, value: { status: "started", ids: result.value } } : result
		},
		listTree: async request => {
			const user = await supervisor.user()

			if (user === null) {
				return UNAUTHENTICATED
			}

			const args = {
				listingId: request.listingId,
				items: request.items.map(item => ({ ref: item.ref, name: item.name })),
				maxEntries: request.maxEntries
			}
			const pending = { userId: user.userId, released: false }

			listingsPending.set(request.listingId, pending)

			let result: NativeTransfersResult<"transfersListTree">

			try {
				result = await supervisor.callTransfers("transfersListTree", args, user.userId, LIST_TREE_TIMEOUT_MS)
			} finally {
				listingsPending.delete(request.listingId)
			}

			if (pending.released) {
				// Released while listing: the host was told to stop or free it, so nothing is held here.
				return result
			}

			if (!result.ok) {
				if (result.error.code === "timeout" || result.error.code === "hostUnavailable") {
					// A host that finished the listing after all must not hold it.
					sendRelease(request.listingId, user.userId)
				}

				return result
			}

			if ("entries" in result.value && result.value.entries.some(entry => entry.listIndex !== null)) {
				listings.set(request.listingId, { userId: user.userId, usedAt: deps.now(), generation: supervisor.generation() })
				armListings()
			}

			return result
		},
		startListedDownload: async request => {
			const listing = listings.get(request.listingId)

			if (listing === undefined) {
				return INVALID
			}

			listing.usedAt = deps.now()
			armListings()

			const group = randomUUID()
			const planned = request.entries.map((entry): PlannedRow => {
				const row = newRow(
					listing.userId,
					{
						direction: "download",
						kind: "file",
						origin: "drag",
						group,
						name: entry.name,
						parentUuid: null,
						size: entry.size,
						revealable: false
					},
					{ path: entry.path, reissue: null, watch: request.watch }
				)
				const id = row.transfer.id

				return {
					spec: { id, t: "downloadListed", listingId: request.listingId, index: entry.index, path: entry.path },
					row,
					staging: { id, dir: path.dirname(entry.path), names: [stagingName(id)], tree: false }
				}
			})

			if (planned.length === 0) {
				return { ok: true, value: { status: "started", ids: [] } }
			}

			const result = await begin(listing.userId, planned, signOuts, path.dirname(request.entries[0]?.path ?? ""))

			return result.ok ? { ok: true, value: { status: "started", ids: result.value } } : result
		},
		startExternal: request => {
			const group = randomUUID()
			const own = request.rows.map(spec =>
				newRow(
					request.userId,
					{
						direction: "download",
						kind: spec.kind,
						origin: request.origin,
						group,
						name: spec.name,
						parentUuid: spec.parentUuid,
						size: spec.size,
						revealable: false,
						itemUuid: spec.itemUuid
					},
					{ path: null, reissue: null, external: request.cancel }
				)
			)

			for (const row of own) {
				rows.set(row.transfer.id, row)
			}

			if (own.length > 0) {
				push([{ t: "added", transfers: own.map(row => ({ ...row.transfer })) }])
			}

			// Rows a settle, a sign-out or a host stop ended meanwhile are gone.
			const live = () => own.filter(row => rows.get(row.transfer.id) === row)

			return {
				ids: own.map(row => row.transfer.id),
				acked: () => {
					const generation = supervisor.generation()
					const cancelled: string[] = []

					for (const row of live()) {
						row.generation = generation

						if (row.cancelled) {
							cancelled.push(row.transfer.id)
						}
					}

					// Asked for before the host knew the rows.
					if (cancelled.length > 0) {
						request.cancel(cancelled)
					}
				},
				failed: error => {
					endLocally(live(), "error", error)
					idle("transfers settled", request.userId)
				}
			}
		},
		releaseTree: listingId => {
			const listing = listings.get(listingId)

			if (listing === undefined) {
				const pending = listingsPending.get(listingId)

				// A listing still in flight: the release aborts its SDK walk now, not on the listing's timeout.
				if (pending !== undefined && !pending.released) {
					pending.released = true
					sendRelease(listingId, pending.userId)
				}

				return
			}

			listings.delete(listingId)
			armListings()
			sendRelease(listingId, listing.userId)
			idle("listing released", listing.userId)
		},
		startUpload,
		startStoredDownload: async request => {
			if (!DESKTOP_OFFLINE_UUID_RE.test(request.uuid) || !usableTarget(request.target)) {
				return INVALID
			}

			const user = await supervisor.user()

			if (user === null) {
				return UNAUTHENTICATED
			}

			const row = newRow(
				user.userId,
				{
					direction: "download",
					kind: "file",
					origin: "open",
					group: randomUUID(),
					name: request.name,
					parentUuid: null,
					size: request.size,
					revealable: false
				},
				{ path: request.target, reissue: null, watch: request.watch }
			)
			const id = row.transfer.id
			const result = await begin(
				user.userId,
				[
					{
						spec: { id, t: "downloadStored", uuid: request.uuid, path: request.target },
						row,
						staging: { id, dir: path.dirname(request.target), names: [stagingName(id)], tree: false }
					}
				],
				signOuts,
				path.dirname(request.target)
			)

			return result.ok ? { ok: true, value: { status: "started", ids: result.value } } : result
		},
		onSettledDone: listener => {
			settledDone.add(listener)

			return () => {
				settledDone.delete(listener)
			}
		},
		retry: async ids => {
			const user = await supervisor.user()

			if (user === null) {
				return UNAUTHENTICATED
			}

			const epoch = signOuts
			const skipped: number[] = []
			const taken: [string, { userId: string; reissue: Reissue }][] = []
			const uploads = new Map<string, { parent: DesktopUploadParent; paths: string[]; indexes: number[] }>()
			// A directory's downloads share one start; an exact path (a save dialog's) is one item's alone.
			const downloads = new Map<string, { destination: ResolvedDestination; items: NativeDownloadItem[] }>()

			ids.forEach((id, index) => {
				const record = failedRows.get(id)

				if (record?.userId !== user.userId) {
					skipped.push(index)

					return
				}

				failedRows.delete(id)
				taken.push([id, record])

				const { reissue } = record

				if (reissue.direction === "upload") {
					const upload = uploads.get(reissue.parent.uuid) ?? { parent: reissue.parent, paths: [], indexes: [] }

					upload.paths.push(reissue.path)
					upload.indexes.push(index)
					uploads.set(reissue.parent.uuid, upload)

					return
				}

				const key = reissue.destination.kind === "directory" ? `directory\0${reissue.destination.path}` : `exact\0${id}`
				const download = downloads.get(key) ?? { destination: reissue.destination, items: [] }

				download.items.push(reissue.item)
				downloads.set(key, download)
			})

			const starts: { planned: PlannedRow[]; into: string }[] = []

			try {
				for (const upload of uploads.values()) {
					const plan = await planUpload(user.userId, { paths: upload.paths, parent: upload.parent, origin: "page" })

					for (const at of plan.skipped) {
						const index = upload.indexes[at]

						if (index !== undefined) {
							skipped.push(index)
						}
					}

					starts.push({ planned: plan.planned, into: `directory ${upload.parent.uuid}` })
				}

				for (const { destination, items } of downloads.values()) {
					const common = { userId: user.userId, group: randomUUID(), origin: "page" as const, revealable: true, watch: undefined }

					starts.push({
						planned: await planDownloads(items, destination, common),
						into: destination.kind === "directory" ? destination.path : path.dirname(destination.path)
					})
				}
			} catch (error) {
				for (const start of starts) {
					release(start.planned)
				}

				// Nothing started: the records stay for the next retry, unless a sign-out dropped them meanwhile.
				if (epoch === signOuts) {
					for (const [id, record] of taken) {
						failedRows.set(id, record)
					}
				}

				throw error
			}

			const started: string[] = []

			for (const { planned, into } of starts) {
				if (planned.length === 0) {
					continue
				}

				const result = await begin(user.userId, planned, epoch, into)

				if (!result.ok && epoch !== signOuts) {
					return UNAUTHENTICATED
				}

				// A start the host refused showed its rows and ended them as errors, each with a record of its own: they
				// replace the retried rows as the started ones do.
				started.push(...planned.map(item => item.row.transfer.id))
			}

			return { ok: true, value: { status: "started", ids: started, skipped: skipped.sort((a, b) => a - b) } }
		},
		pickUpload: async (kind, parent) => {
			if ((await supervisor.user()) === null) {
				return UNAUTHENTICATED
			}

			const paths = await dialogs.open({ properties: [kind === "file" ? "openFile" : "openDirectory", "multiSelections"] })

			if (paths === null || paths.length === 0) {
				return CANCELED
			}

			const result = await startUpload({ paths, parent, origin: "page" })

			return result.ok && result.value.status === "started"
				? { ok: true, value: { status: "started", ids: result.value.ids } }
				: result
		},
		cancel: ids => {
			const known = ids.flatMap(id => {
				const row = rows.get(id)

				if (row === undefined || row.cancelled) {
					return []
				}

				row.cancelled = true

				return [row]
			})

			// Not yet acked: sent with the ack.
			const acked = known.filter(row => row.generation !== null)
			const external = new Map<(ids: readonly string[]) => void, string[]>()

			for (const row of acked) {
				if (row.external === null) {
					continue
				}

				const ids = external.get(row.external)

				if (ids === undefined) {
					external.set(row.external, [row.transfer.id])
				} else {
					ids.push(row.transfer.id)
				}
			}

			sendIfRunning("transfersCancel", byUser(acked.filter(row => row.external === null)))

			for (const [cancel, cancelled] of external) {
				cancel(cancelled)
			}
		},
		setPaused: (ids, paused) => {
			const changed = ids.flatMap(id => {
				const row = rows.get(id)

				// External rows never pause.
				if (row === undefined || row.external !== null || row.transfer.paused === paused) {
					return []
				}

				row.transfer.paused = paused

				return [row]
			})

			if (changed.length === 0) {
				return
			}

			sendIfRunning("transfersPause", byUser(changed.filter(row => row.generation !== null)), paused)
			push([{ t: "paused", ids: changed.map(row => row.transfer.id), paused }])
		},
		list: snapshot,
		subscribe: (page, on) => {
			if (!on) {
				pages.delete(page.id)

				return
			}

			pages.set(page.id, page)
			page.send(CHANNELS.transfersEvents, [{ t: "snapshot", transfers: snapshot() }] satisfies DesktopTransferEvent[])
		},
		pageGone: pageId => {
			pages.delete(pageId)
		},
		reveal: async id => {
			const target = await finishedPath(id)

			if (target === null) {
				return { ok: false, error: { code: "localMissing" } }
			}

			deps.shell.showItemInFolder(target)

			return { ok: true, value: null }
		},
		open: async id => {
			const target = await finishedPath(id)

			if (target === null) {
				return { ok: false, error: { code: "localMissing" } }
			}

			const refusal = await deps.shell.openPath(target)

			return refusal === ""
				? { ok: true, value: null }
				: { ok: false, error: { code: "unknown", message: refusal.slice(0, TEXT_MAX) } }
		},
		chooseDownloadDirectory: async () => {
			const picked = await dialogs.open({
				properties: ["openDirectory", "createDirectory"],
				defaultPath: deps.prefs.get().downloadDirectory ?? deps.downloadsDir()
			})
			const dir = picked?.[0]

			if (dir === undefined) {
				return { status: "canceled" }
			}

			await deps.prefs.setDownloadDirectory(dir)

			return { status: "chosen", path: dir }
		},
		nativeEvent: (message, userId) => {
			const updates: DesktopTransferProgress[] = []
			const settled: DesktopTransferEvent[] = []

			for (const event of message.events) {
				const row = rows.get(event.id)

				if (row === undefined || row.userId !== userId) {
					continue
				}

				if (event.k === "progress") {
					row.transfer.size = event.size
					row.transfer.bytes = event.bytes
					row.transfer.files = event.files
					updates.push({ id: event.id, size: event.size, bytes: event.bytes, files: event.files })
					row.watch?.onProgress?.(event.id, event.bytes, event.size)
				} else {
					settled.push(settle(row, event.outcome, event.error, event))
				}
			}

			push(updates.length === 0 ? settled : [{ t: "progress", updates }, ...settled])

			if (settled.length > 0) {
				journal.remove(settled.flatMap(event => (event.t === "settled" ? [event.id] : [])))
				idle("transfers settled", userId)
			}
		},
		hostChanged: (state, generation) => {
			const was = hostRunning

			hostRunning = state.state === "running"

			if (!was || hostRunning) {
				return
			}

			for (const [id, listing] of listings) {
				if (listing.generation === generation) {
					listings.delete(id)
				}
			}

			armListings()
			settleLocally(
				[...rows.values()].filter(row => row.generation === generation),
				"error",
				{ code: "interrupted" }
			)
		},
		signedOut: () => {
			const all = [...rows.values()]

			signOuts++
			listings.clear()
			armListings()
			finished.clear()
			failedRows.clear()
			lastDir = null

			const ids = endLocally(all, "cancelled")

			return () => discard(ids)
		},
		active: activeOf
	}
}
