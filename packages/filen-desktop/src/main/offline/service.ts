import { type } from "arktype"
import type {
	DesktopOfflineEntry,
	DesktopOfflineEvent,
	DesktopOfflineItem,
	DesktopOfflineMarkItem,
	DesktopOfflineResult,
	DesktopOfflineSearchWithin,
	DesktopOfflineStatus,
	DesktopOfflineUuids,
	DesktopTransferError,
	DesktopTransferStart
} from "@filen/shared/desktop"
import { CHANNELS } from "../../shared/channels.ts"
import {
	type FromNative,
	hostBatches,
	markItemSdkLength,
	type NativeOpArgs,
	type NativeOpResult,
	type OfflineOp
} from "../../shared/nativeProtocol.ts"
import { offlineFilePath } from "../../shared/offlineLayout.ts"
import { serialQueue } from "../../shared/serial.ts"
import { type AtomicFile, codedError, errorCode } from "../atomicFile.ts"
import type { NativeSupervisor } from "../native/supervisor.ts"
import type { Page } from "../pages.ts"
import type { TransfersService } from "../transfers/service.ts"

// Main's side of the host's offline store: the marks' transfers rows, the store's calls, a mirror of its uuids (what
// pages see and what the filen:// route serves from) and whether the user has items, which keeps the host running.

export interface OfflineServiceDeps {
	supervisor: Pick<NativeSupervisor, "callOffline" | "callOfflineIfRunning" | "user" | "ensure">
	transfers: Pick<TransfersService, "startExternal">
	// The user's offline directory, created owner-only.
	dirFor(userId: string): Promise<string>
	// <offlineDir>/status.json: { "version": 1, "hasItems": boolean }.
	statusFile(dir: string): AtomicFile
	log: { info(message: string): void; warn(message: string): void }
}

export interface OfflineService {
	mark(items: readonly DesktopOfflineMarkItem[]): Promise<DesktopOfflineResult<DesktopTransferStart>>
	unmark(uuids: readonly string[]): Promise<DesktopOfflineResult<null>>
	items(): Promise<DesktopOfflineResult<DesktopOfflineItem[]>>
	listDirectory(uuid: string): Promise<DesktopOfflineResult<DesktopOfflineEntry[] | null>>
	search(query: string, limit: number, within: DesktopOfflineSearchWithin | null): Promise<DesktopOfflineResult<DesktopOfflineEntry[]>>
	syncNow(): Promise<DesktopOfflineResult<null>>
	retry(uuids: readonly string[]): Promise<DesktopOfflineResult<null>>
	removeAll(): Promise<DesktopOfflineResult<null>>
	subscribe(page: Page, on: boolean): void
	pageGone(pageId: number): void
	nativeEvent(message: Extract<FromNative, { t: "offline" }>, userId: string): void
	// A host process started or ended (the supervisor's onHostReset): a round it sent in part is dropped.
	hostReset(): void
	// Demand: answered from the status file, read once per user.
	hasItems(userId: string): Promise<boolean>
	// For the filen:// route: the stored copy of a file uuid the store holds, else null.
	localPath(uuid: string): string | null
	// Whether the store holds the directory uuid (the mirror's directories): its download is then a
	// downloadOfflineDirectory, which falls back to downloadDirectory in the host when it does not hold it any more.
	holdsDirectory(uuid: string): boolean
	// For the filen:// route: a copy the route found missing; sent only to a running host.
	missing(uuid: string): void
	// Forgets what it holds of a user (sign-out), once the host stopped: the mirror and the cached status; subscribed
	// pages get an empty snapshot. Settles once no status write or directory creation begun before it is running, so the
	// store's directory can be deleted then.
	signedOut(): Promise<void>
}

const KINDS = ["files", "directories", "roots"] as const

type Mirror = Record<(typeof KINDS)[number], Set<string>>

interface Round {
	userId: string
	snapshot: boolean
	// Any message of the round said its rows changed.
	rows: boolean
	added: DesktopOfflineUuids
	removed: DesktopOfflineUuids
}

const IDLE_STATUS: DesktopOfflineStatus = { items: 0, errors: 0, totalBytes: 0, syncing: false }

const STATUS_VERSION = 1

const statusSchema = type({ version: "1", hasItems: "boolean" })

const UNAUTHENTICATED = { ok: false, error: { code: "unauthenticated" } } as const

function emptyUuids(): DesktopOfflineUuids {
	return { files: [], directories: [], roots: [] }
}

function append(into: DesktopOfflineUuids, from: DesktopOfflineUuids): void {
	for (const kind of KINDS) {
		const list = into[kind]

		for (const uuid of from[kind]) {
			list.push(uuid)
		}
	}
}

export function createOfflineService(deps: OfflineServiceDeps): OfflineService {
	const { supervisor, transfers, log } = deps
	const pages = new Map<number, Page>()
	// Pages whose subscribe waits for the signed-in user; they join `pages` with their snapshot, so it comes first.
	const joining = new Map<number, object>()
	const writes = serialQueue()
	// The signed-in user's store as the host last reported it; null before any round or after a sign-out.
	let mirror: { userId: string; status: DesktopOfflineStatus; sets: Mirror } | null = null
	// The round being received; applied at its final message.
	let round: Round | null = null
	let dir: { userId: string; promise: Promise<string>; path: string | null } | null = null
	// What the status file says (or is about to, once `lastWrite` settles).
	let stored: { userId: string; value: boolean } | null = null
	let reading: { userId: string; promise: Promise<boolean> } | null = null
	let lastWrite: Promise<void> = Promise.resolve()
	// Rounds waiting for their user's directory, so the mirror never names a file localPath cannot place.
	let queued = 0
	let chain: Promise<void> = Promise.resolve()
	let pendingMarks = 0
	// Bumped by each sign-out: work begun before one leaves nothing behind.
	let signOuts = 0

	// `epoch`: the sign-outs when the caller learned `userId`; a user signed out since never gets a directory again, so
	// nothing re-creates one the sign-out deleted.
	function dirPath(userId: string, epoch: number): Promise<string> {
		if (epoch !== signOuts) {
			return Promise.reject(codedError("signedOut"))
		}

		if (dir?.userId !== userId) {
			const entry: { userId: string; promise: Promise<string>; path: string | null } = {
				userId,
				promise: deps.dirFor(userId),
				path: null
			}

			dir = entry
			entry.promise.then(
				resolved => {
					entry.path = resolved
				},
				() => {
					// Tried again on the next use.
					if (dir === entry) {
						dir = null
					}
				}
			)
		}

		return dir.promise
	}

	async function readStatus(userId: string, epoch: number): Promise<boolean> {
		try {
			const data = await deps.statusFile(await dirPath(userId, epoch)).read()

			if (data === null) {
				return false
			}

			const parsed = statusSchema(JSON.parse(data.toString("utf8")))

			if (!(parsed instanceof type.errors)) {
				return parsed.hasItems
			}

			log.warn("offline: status unreadable: invalid")
		} catch (error) {
			log.warn(`offline: status unreadable: ${errorCode(error)}`)
		}

		// Never hide items: the host starts, and its first snapshot writes the truth.
		return true
	}

	function hasItems(userId: string, since = signOuts): Promise<boolean> {
		// A user signed out since has nothing here.
		if (since !== signOuts) {
			return Promise.resolve(false)
		}

		if (stored?.userId === userId) {
			return Promise.resolve(stored.value)
		}

		if (reading?.userId !== userId) {
			const epoch = signOuts
			const entry = { userId, promise: readStatus(userId, epoch) }

			entry.promise = entry.promise.then(value => {
				if (reading === entry) {
					reading = null
				}

				if (epoch !== signOuts) {
					return value
				}

				// A write while reading is newer than the file.
				if (stored?.userId !== userId) {
					stored = { userId, value }
				}

				return stored.value
			})
			reading = entry
		}

		return reading.promise
	}

	// Writes the status file when `value` differs from what it holds; settles once it is written. Refused for a user
	// signed out since `epoch`.
	function store(userId: string, value: boolean, epoch = signOuts): Promise<void> {
		if (epoch !== signOuts || (stored?.userId === userId && stored.value === value)) {
			return lastWrite
		}

		stored = { userId, value }

		lastWrite = writes(async () => {
			// A newer value queued behind this one, or a sign-out, supersedes it.
			if (epoch !== signOuts || stored?.userId !== userId || stored.value !== value) {
				return
			}

			const data = Buffer.from(JSON.stringify({ version: STATUS_VERSION, hasItems: value }))

			await deps.statusFile(await dirPath(userId, epoch)).write(data)
		}).catch((error: unknown) => {
			log.warn(`offline: status not written: ${errorCode(error)}`)
		})

		return lastWrite
	}

	// Writes the status and re-evaluates demand when it changed.
	function storeAndEnsure(userId: string, value: boolean): Promise<void> | null {
		if (stored?.userId === userId && stored.value === value) {
			return null
		}

		return store(userId, value).then(() => {
			supervisor.ensure("offline")
		})
	}

	function send(event: DesktopOfflineEvent, to: Iterable<Page> = pages.values()): void {
		for (const page of to) {
			page.send(CHANNELS.offlineEvents, event)
		}
	}

	function local(): DesktopOfflineUuids {
		if (mirror === null) {
			return emptyUuids()
		}

		const { sets } = mirror

		return { files: [...sets.files], directories: [...sets.directories], roots: [...sets.roots] }
	}

	function apply(done: Round, status: DesktopOfflineStatus): void {
		if (mirror?.userId !== done.userId) {
			mirror = { userId: done.userId, status: IDLE_STATUS, sets: { files: new Set(), directories: new Set(), roots: new Set() } }
		}

		mirror.status = status

		if (done.snapshot) {
			mirror.sets = {
				files: new Set(done.added.files),
				directories: new Set(done.added.directories),
				roots: new Set(done.added.roots)
			}
			send({ t: "snapshot", status, local: done.added })
		} else {
			for (const kind of KINDS) {
				const set = mirror.sets[kind]

				for (const uuid of done.removed[kind]) {
					set.delete(uuid)
				}

				for (const uuid of done.added[kind]) {
					set.add(uuid)
				}
			}

			send({ t: "changed", status, added: done.added, removed: done.removed, rows: done.rows })
		}

		// A mark the host has not counted yet keeps the items.
		void storeAndEnsure(done.userId, status.items > 0 || pendingMarks > 0)
	}

	// `dir` is only ever the signed-in user's (demand, a mark or a call asked for it, or a round checked below) and a
	// sign-out clears it, so a round of its user applies at once; any other waits for the check.
	function finish(done: Round, status: DesktopOfflineStatus): void {
		if (queued === 0 && dir?.userId === done.userId && dir.path !== null) {
			apply(done, status)

			return
		}

		const epoch = signOuts

		queued++
		chain = chain
			.then(async () => {
				// A late round of a user who signed out never reaches the next one's pages, nor creates their directory.
				if ((await signedIn().catch(() => null)) !== done.userId || epoch !== signOuts) {
					log.warn("offline: a round of a user not signed in; dropped")

					return
				}

				try {
					await dirPath(done.userId, epoch)
				} catch (error) {
					log.warn(`offline: directory unavailable: ${errorCode(error)}`)
				}

				if (epoch === signOuts) {
					apply(done, status)
				}
			})
			.finally(() => {
				queued--
			})
	}

	async function signedIn(): Promise<string | null> {
		return (await supervisor.user())?.userId ?? null
	}

	// A read or write on the store: answered here as `local` while the user has no items, so no host starts for it.
	async function storeCall<K extends OfflineOp, T>(
		op: K,
		args: NativeOpArgs<K>,
		local: T,
		pick: (value: NativeOpResult<K>) => T
	): Promise<DesktopOfflineResult<T>> {
		const epoch = signOuts
		const userId = await signedIn()

		if (userId === null) {
			return UNAUTHENTICATED
		}

		const items = await hasItems(userId, epoch)

		if (epoch !== signOuts) {
			return UNAUTHENTICATED
		}

		if (!items) {
			return { ok: true, value: local }
		}

		const result = await supervisor.callOffline(op, args, userId)

		return result.ok ? { ok: true, value: pick(result.value) } : result
	}

	function done(): null {
		return null
	}

	function warnFailed(op: string): (result: DesktopOfflineResult<unknown>) => void {
		return result => {
			if (!result.ok && result.error.code !== "hostUnavailable") {
				log.warn(`offline: ${op} failed: ${result.error.code}`)
			}
		}
	}

	async function mark(items: readonly DesktopOfflineMarkItem[]): Promise<DesktopOfflineResult<DesktopTransferStart>> {
		// Before the user is read: a sign-out during the read counts too.
		const epoch = signOuts
		const userId = await signedIn()

		if (userId === null) {
			return UNAUTHENTICATED
		}

		if (items.length === 0) {
			return { ok: true, value: { status: "started", ids: [] } }
		}

		pendingMarks++

		// Rows of the calls the host took, one list per call.
		const taken: string[][] = []
		let before: boolean
		let error: DesktopTransferError | null = null

		try {
			before = await hasItems(userId, epoch)
			// Stored before the host hears of the mark: a crash never hides a marked item from demand.
			await store(userId, true, epoch)

			if (epoch !== signOuts) {
				return UNAUTHENTICATED
			}

			const rows = transfers.startExternal({
				userId,
				origin: "offline",
				rows: items.map(item => ({ kind: item.kind, name: item.name, parentUuid: null, size: item.size, itemUuid: item.uuid })),
				cancel: ids => {
					void supervisor.callOffline("offlineCancel", { ids: [...ids] }, userId).then(warnFailed("offlineCancel"))
				}
			})
			const marked = items.map((item, index) => ({
				uuid: item.uuid,
				kind: item.kind,
				ref: item.ref,
				name: item.name,
				size: item.size,
				parent: item.parent,
				id: rows.ids[index] ?? ""
			}))

			// One call (more only past the protocol's limits), all or nothing: a failed one ends every row, and what earlier
			// ones marked is cancelled.
			for (const items of hostBatches(marked, markItemSdkLength)) {
				if (epoch !== signOuts) {
					return UNAUTHENTICATED
				}

				const ids = items.map(item => item.id)
				const result = await supervisor.callOffline("offlineMark", { items }, userId)

				if (result.ok) {
					rows.acked(ids)
					taken.push(ids)

					continue
				}

				error = result.error
				rows.failed(error)

				// Timed out: the host may have marked them still.
				for (const part of error.code === "timeout" ? [...taken, ids] : taken) {
					void supervisor.callOfflineIfRunning("offlineCancel", { ids: part }, userId).then(warnFailed("offlineCancel"))
				}

				break
			}

			if (error === null) {
				return { ok: true, value: { status: "started", ids: rows.ids } }
			}
		} finally {
			pendingMarks--
		}

		log.warn(`offline: mark failed: ${error.code}`)

		if (epoch === signOuts) {
			// What the host took it holds until it handled the cancel; its next round says what is left.
			const known = taken.length > 0 || (mirror?.userId === userId ? mirror.status.items > 0 : before)

			await storeAndEnsure(userId, known || pendingMarks > 0)
		}

		return { ok: false, error }
	}

	return {
		mark,
		unmark: uuids =>
			uuids.length === 0 ? Promise.resolve({ ok: true, value: null }) : storeCall("offlineUnmark", { uuids: [...uuids] }, null, done),
		items: () => storeCall("offlineItems", {}, [], value => value.items),
		listDirectory: uuid => storeCall("offlineList", { uuid }, null, value => ("entries" in value ? value.entries : null)),
		search: (query, limit, within) => storeCall("offlineSearch", { query, limit, within }, [], value => value.entries),
		syncNow: () => storeCall("offlineSyncNow", {}, null, done),
		retry: uuids =>
			uuids.length === 0 ? Promise.resolve({ ok: true, value: null }) : storeCall("offlineRetry", { uuids: [...uuids] }, null, done),
		removeAll: () => storeCall("offlineRemoveAll", {}, null, done),
		subscribe: (page, on) => {
			if (!on) {
				pages.delete(page.id)
				joining.delete(page.id)

				return
			}

			const ticket = {}

			joining.set(page.id, ticket)
			void signedIn()
				.catch(() => null)
				.then(userId => {
					if (joining.get(page.id) !== ticket) {
						return
					}

					joining.delete(page.id)
					pages.set(page.id, page)

					// Only the signed-in user's store: a mirror another user left is never shown.
					const own = userId !== null && mirror?.userId === userId ? mirror : null

					send({ t: "snapshot", status: own?.status ?? IDLE_STATUS, local: own === null ? emptyUuids() : local() }, [page])
				})
		},
		pageGone: pageId => {
			pages.delete(pageId)
			joining.delete(pageId)
		},
		nativeEvent: (message, userId) => {
			// A host never changes the kind or the user mid-round; one that did is dropped, not mixed in.
			if (round !== null && (round.snapshot !== message.snapshot || round.userId !== userId)) {
				log.warn(`offline: ${round.snapshot ? "snapshot" : "delta"} round cut short; dropped`)
				round = null
			}

			round ??= { userId, snapshot: message.snapshot, rows: false, added: emptyUuids(), removed: emptyUuids() }
			round.rows ||= message.rows
			append(round.added, message.added)
			append(round.removed, message.removed)

			if (!message.final) {
				return
			}

			const ended = round

			round = null
			finish(ended, message.status)
		},
		hostReset: () => {
			round = null
		},
		hasItems: userId => hasItems(userId),
		localPath: uuid =>
			mirror !== null && dir?.userId === mirror.userId && dir.path !== null && mirror.sets.files.has(uuid)
				? offlineFilePath(dir.path, uuid)
				: null,
		holdsDirectory: uuid => mirror?.sets.directories.has(uuid) === true,
		missing: uuid => {
			if (mirror === null) {
				return
			}

			void supervisor.callOfflineIfRunning("offlineMissing", { uuid }, mirror.userId).then(warnFailed("offlineMissing"))
		},
		signedOut: async () => {
			const running = [lastWrite, chain, reading?.promise, dir?.promise]

			signOuts++
			mirror = null
			round = null
			stored = null
			reading = null
			dir = null
			send({ t: "snapshot", status: IDLE_STATUS, local: emptyUuids() })

			await Promise.allSettled(running)
		}
	}
}
