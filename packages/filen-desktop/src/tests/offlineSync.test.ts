import { randomUUID } from "node:crypto"
import fs from "node:fs"
import fsp from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { DatabaseSync } from "node:sqlite"
import type { Dir, File, SharedRootDirsAndFiles, SocketEvent } from "@filen/sdk-rs"
import { stringifyEnvelope } from "@filen/shared/session"
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest"
import { type OfflineMetaKey, type OfflineScope, openOfflineDb } from "../native/offline/db.ts"
import { createOfflineEngine, type OfflineEngine } from "../native/offline/engine.ts"
import { listingRows, rootDirRow, standaloneRow } from "../native/offline/entries.ts"
import { parentUuidOf } from "../native/offline/events.ts"
import type { OfflineFs } from "../native/offline/files.ts"
import { type ReconcileDeps, verifyDisk } from "../native/offline/reconcile.ts"
import {
	OFFLINE_FAILED_PASS_RETRY_MS,
	OFFLINE_ID_FLUSH_MS,
	OFFLINE_OVERDUE_DELAY_MS,
	OFFLINE_SAFETY_MS,
	OFFLINE_SHARED_MS
} from "../native/offline/schedule.ts"
import { FEED_INTERVAL_MS } from "../native/reducer.ts"
import type { FromNative, NativeOfflineMessage, NativeOpArgs, NativeTransferEvent } from "../shared/nativeProtocol.ts"
import { offlineDbPath, offlineFilePath, offlineFilesDir } from "../shared/offlineLayout.ts"
import { fakeSdk, sdkError } from "./nativeFakes.ts"
import {
	FakeOfflineClient,
	listingOf,
	napiDir,
	napiFile,
	offlineSdk,
	REMOTE_ROOT,
	wasmDir,
	wasmFile,
	wasmRef,
	wasmSharedFile
} from "./offlineFakes.ts"

type MarkItem = NativeOpArgs<"offlineMark">["items"][number]
type Listed = File | { file: File; path: string }
type ListedDir = Dir | { dir: Dir; path: string }

const NOW = Date.UTC(2026, 10, 30, 12)
const MINUTE = 60_000
const ROLE = { tag: "Receiver", inner: [{ email: "sharer@example.com", id: 7n }] }

let dir = ""
let sync: FakeOfflineClient
let transfers: FakeOfflineClient
let posts: FromNative[] = []
let engines: OfflineEngine[] = []

beforeEach(() => {
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date", "performance"] })
	vi.setSystemTime(NOW)
	dir = fs.mkdtempSync(path.join(os.tmpdir(), "offline-sync-"))
	sync = new FakeOfflineClient()
	transfers = new FakeOfflineClient()
	posts = []
	engines = []
})

afterEach(async () => {
	for (const engine of engines) {
		await engine.close()
	}

	vi.useRealTimers()
	fs.rmSync(dir, { recursive: true, force: true })
})

function engine(files: OfflineFs = fsp): OfflineEngine {
	const created = createOfflineEngine({
		sdk: offlineSdk,
		sync,
		transfers,
		dir,
		fs: files,
		post: message => posts.push(message),
		onAuthFailed: () => undefined,
		now: () => Date.now(),
		log: { info: () => undefined, warn: () => undefined }
	})

	engines.push(created)

	return created
}

// Lets pending I/O and promise chains run without moving the fake clock (unless `step`). Gives up only after 2000 turns
// and 5 s of real time (hrtime is not faked): real disk and SQLite work can take longer than 2000 turns under a loaded
// parallel run.
async function until(check: () => boolean, label = "condition", step = 0): Promise<void> {
	const started = process.hrtime.bigint()

	for (let i = 0; ; i++) {
		if (check()) {
			return
		}

		if (i >= 2_000 && process.hrtime.bigint() - started >= 5_000_000_000n) {
			throw new Error(`timed out waiting for ${label}`)
		}

		await new Promise<void>(resolve => setImmediate(resolve))
		await vi.advanceTimersByTimeAsync(step)
	}
}

async function settle(): Promise<void> {
	for (let i = 0; i < 40; i++) {
		await new Promise<void>(resolve => setImmediate(resolve))
		await vi.advanceTimersByTimeAsync(0)
	}
}

async function advance(ms: number): Promise<void> {
	await vi.advanceTimersByTimeAsync(ms)
	await settle()
}

function methods(client: FakeOfflineClient, from = 0): string[] {
	return client.calls.slice(from).map(call => call.method)
}

function count(client: FakeOfflineClient, method: string): number {
	return client.calls.filter(call => call.method === method).length
}

function stored(uuid: string): string | null {
	try {
		return fs.readFileSync(offlineFilePath(dir, uuid), "utf8")
	} catch {
		return null
	}
}

function filesOnDisk(): string[] {
	try {
		return fs.readdirSync(offlineFilesDir(dir)).sort()
	} catch {
		return []
	}
}

function metaOf(key: OfflineMetaKey): string | undefined {
	const db = new DatabaseSync(offlineDbPath(dir))

	try {
		const row = db.prepare("SELECT value FROM meta WHERE key = ?").get(key)

		return typeof row?.["value"] === "string" ? row["value"] : undefined
	} finally {
		db.close()
	}
}

function trashed<T extends File | Dir>(value: T): T {
	return { ...value, parent: { tag: "Trash", inner: ["trash"] } }
}

function sharedRootContext(uuid: string, name: string): string {
	return stringifyEnvelope({
		tag: "Shared",
		inner: [
			{
				dir: {
					tag: "Root",
					inner: [
						{
							inner: { uuid, color: { tag: "Default" }, timestamp: 3n, meta: { tag: "Decoded", inner: [{ name }] } },
							sharingRole: ROLE,
							writeAccess: false
						}
					]
				},
				shareInfo: ROLE
			}
		]
	})
}

function sharedDirContext(dirValue: Dir): string {
	return stringifyEnvelope({
		tag: "Shared",
		inner: [{ dir: { tag: "Dir", inner: [{ inner: dirValue, sharedTag: true }] }, shareInfo: ROLE }]
	})
}

interface TreeSeed {
	root: Dir
	files?: Listed[]
	dirs?: ListedDir[]
	scope?: OfflineScope
	context?: string | null
}

interface FileSeed {
	file: File
	scope?: OfflineScope
	parent?: string | null
	context?: string | null
}

function content(file: File): string {
	return "x".repeat(Number(file.size))
}

// Writes the store as a finished pass left it (every file stored), and the matching remote state on `sync`.
function seed(trees: TreeSeed[], standalone: FileSeed[] = [], meta: Partial<Record<OfflineMetaKey, string>> = {}): void {
	fs.mkdirSync(offlineFilesDir(dir), { recursive: true })

	const opened = openOfflineDb(offlineDbPath(dir), { warn: () => undefined })

	if (!opened.ok) {
		throw new Error("store not opened")
	}

	const db = opened.db

	db.transaction(() => {
		for (const tree of trees) {
			const rootRow = rootDirRow(tree.root)

			if (rootRow === null) {
				throw new Error("root without a name")
			}

			const scope = tree.scope ?? "own"
			const listing = listingOf(tree.files ?? [], tree.dirs ?? [])
			const rows = listingRows(tree.root.uuid, listing)

			db.putItem({
				uuid: tree.root.uuid,
				kind: "directory",
				scope,
				parentUuid: rootRow.parent,
				context: tree.context ?? null,
				name: rootRow.name,
				markedAt: 1,
				state: "ready",
				error: null,
				size: 0,
				files: 0,
				storedFiles: 0,
				stableUuid: null
			})
			db.upsertEntries([rootRow, ...rows.dirs])

			for (const { file, row } of rows.files) {
				if (row !== null) {
					db.upsertEntries([{ ...row, present: true }])
					fs.writeFileSync(offlineFilePath(dir, file.uuid), content(file))
				}
			}

			db.refreshItemTotals(tree.root.uuid)
			sync.dirs.set(tree.root.uuid, tree.root)
			sync.listings.set(tree.root.uuid, listing)
		}

		for (const one of standalone) {
			const scope = one.scope ?? "own"
			const parent = one.parent === undefined ? parentUuidOf(one.file.parent) : one.parent
			const row = standaloneRow(one.file, parent, scope === "own" ? (one.file.stableUuid ?? null) : null)

			if (row === null) {
				throw new Error("file without a name")
			}

			db.putItem({
				uuid: one.file.uuid,
				kind: "file",
				scope,
				parentUuid: parent,
				context: one.context ?? null,
				name: row.name,
				markedAt: 1,
				state: "ready",
				error: null,
				size: 0,
				files: 1,
				storedFiles: 0,
				stableUuid: null
			})
			db.upsertEntries([{ ...row, present: true }])
			db.refreshItemTotals(one.file.uuid)
			fs.writeFileSync(offlineFilePath(dir, one.file.uuid), content(one.file))
			sync.files.set(one.file.uuid, one.file)
		}

		for (const [key, value] of Object.entries(meta)) {
			db.setMeta(key as OfflineMetaKey, value)
		}
	})
	db.close()
}

// An engine started on the seeded store, its listener registered.
async function running(files?: OfflineFs): Promise<OfflineEngine> {
	const created = engine(files)

	await created.start()
	await until(() => sync.listeners.size === 1, "listener")

	return created
}

function drive(id: bigint, inner: unknown): SocketEvent {
	return { tag: "Drive", inner: [{ driveMessageId: id, inner }] } as unknown as SocketEvent
}

const FAVORITE = { tag: "ItemFavorite", inner: [{ uuid: "x", favorited: true }] }

function fileNew(file: File): unknown {
	return { tag: "FileNew", inner: [{ file }] }
}

const AUTH: SocketEvent = { tag: "AuthSuccess" }

function newDir(name: string, parent = REMOTE_ROOT): Dir {
	return napiDir(randomUUID(), { name, parent })
}

function newFile(parent: string, name: string, options: { size?: number; stableUuid?: string } = {}): File {
	return napiFile(randomUUID(), { parent, name, ...options })
}

function offlineMessages(from = 0): NativeOfflineMessage[] {
	return posts.slice(from).filter((message): message is NativeOfflineMessage => message.t === "offline")
}

function uuidCount(message: NativeOfflineMessage): number {
	return [message.added, message.removed].reduce((sum, side) => sum + side.files.length + side.directories.length + side.roots.length, 0)
}

function names(offline: OfflineEngine, uuid: string): string[] {
	return (offline.list(uuid) ?? []).map(entry => entry.name).sort()
}

describe("change detection", () => {
	test("no listener, timers or requests while no item is marked", async () => {
		const offline = engine()

		await offline.start()
		// The empty snapshot start posts for main's demand, once; nothing is timed after it.
		await advance(FEED_INTERVAL_MS)

		expect(offlineMessages()).toHaveLength(1)
		expect(sync.calls).toEqual([])
		expect(transfers.calls).toEqual([])
		expect(vi.getTimerCount()).toBe(0)
		expect(fs.existsSync(offlineDbPath(dir))).toBe(false)
	})

	test("the first mark makes no own pass", async () => {
		const offline = engine()

		await offline.start()

		const uuid = randomUUID()
		const item: MarkItem = {
			id: randomUUID(),
			uuid,
			kind: "file",
			ref: wasmRef("AnyFile.File", wasmFile(uuid, { name: "a.txt", size: 1 })),
			name: "a.txt",
			size: 1,
			parent: null
		}

		offline.mark([item])
		await until(
			() =>
				posts.some(
					message => message.t === "transfers" && message.events.some((event: NativeTransferEvent) => event.k === "settled")
				),
			"settled",
			50
		)
		await until(() => sync.listeners.size === 1, "listener")
		sync.lastEventIds = { ...sync.lastEventIds, drive: 40n }
		sync.emit(AUTH)
		await advance(OFFLINE_ID_FLUSH_MS)

		expect(methods(sync)).toEqual(["addEventListener", "getLastEventIds"])
		expect(metaOf("driveMessageId")).toBe("40")
		// Stored as the mark ran: the 6 h pass is not owed yet.
		expect(Number(metaOf("lastOwnCheckAt"))).toBeGreaterThanOrEqual(NOW)
	})

	test("an event inside a marked tree re-lists it once after 2 s", async () => {
		const root = newDir("R")

		seed([{ root, files: [newFile(root.uuid, "a.txt")] }])
		await running()

		const base = sync.calls.length

		sync.emit(drive(1n, fileNew(newFile(root.uuid, "b.txt"))))
		await advance(400)
		sync.emit(drive(2n, fileNew(newFile(root.uuid, "c.txt"))))
		await advance(400)
		sync.emit(drive(3n, fileNew(newFile(root.uuid, "d.txt"))))
		await advance(1_999)

		expect(methods(sync, base)).toEqual([])

		await advance(1)
		await until(() => count(sync, "listDirRecursiveWithPaths") === 1, "listing")
		await advance(5_000)

		expect(methods(sync, base)).toEqual(["listDirRecursiveWithPaths"])
	})

	test("an upload next to a marked directory makes no request", async () => {
		const parent = newDir("P")
		const root = newDir("R", parent.uuid)

		seed([{ root, files: [newFile(root.uuid, "a.txt")] }], [], { driveMessageId: "0" })
		await running()

		const base = sync.calls.length

		sync.emit(drive(1n, fileNew(newFile(parent.uuid, "sibling.txt"))))
		sync.emit(drive(2n, fileNew(newFile(parent.uuid, "a.txt"))))
		await advance(5_000)

		expect(methods(sync, base)).toEqual([])
		expect(transfers.calls).toEqual([])
	})

	test("a decoded rename of a stored entry is applied without a request", async () => {
		const root = newDir("R")
		const sub = newDir("S", root.uuid)
		const a = newFile(root.uuid, "a.txt")
		const b = newFile(sub.uuid, "b.txt")

		seed([{ root, files: [a, { file: b, path: "S/b.txt" }], dirs: [sub] }], [], { driveMessageId: "0" })

		const offline = await running()
		const base = sync.calls.length

		sync.emit(
			drive(1n, { tag: "FolderMetadataChanged", inner: [{ uuid: sub.uuid, meta: { tag: "Decoded", inner: [{ name: "T" }] } }] })
		)
		sync.emit(
			drive(2n, {
				tag: "FileMetadataChanged",
				inner: [
					{
						uuid: a.uuid,
						metadata: {
							tag: "Decoded",
							inner: [{ name: "z.txt", mime: "text/plain", modified: 9n, size: 1n, key: "k", version: 2 }]
						}
					}
				]
			})
		)
		sync.emit(drive(3n, { tag: "FolderColorChanged", inner: [{ uuid: sub.uuid, color: { tag: "Red" } }] }))
		await advance(5_000)

		expect(methods(sync, base)).toEqual([])
		expect(names(offline, root.uuid)).toEqual(["T", "z.txt"])
		expect(offline.list(root.uuid)?.find(entry => entry.uuid === sub.uuid)?.color).toBe("red")
		expect(offline.list(sub.uuid)?.map(entry => entry.path)).toEqual(["T/b.txt"])
		expect(offline.search("z.t", 10, null).map(entry => entry.uuid)).toEqual([a.uuid])
	})

	test("a rename posts one empty delta round so main re-reads", async () => {
		const root = newDir("R")
		const sub = newDir("S", root.uuid)
		const deep = newDir("U", sub.uuid)
		const b = newFile(deep.uuid, "b.txt")

		seed([{ root, files: [{ file: b, path: "S/U/b.txt" }], dirs: [sub, { dir: deep, path: "S/U" }] }])

		const offline = await running()

		await advance(1_000)

		const from = posts.length

		sync.emit(
			drive(1n, { tag: "FolderMetadataChanged", inner: [{ uuid: sub.uuid, meta: { tag: "Decoded", inner: [{ name: "S2" }] } }] })
		)
		await advance(1_000)

		const rounds = offlineMessages(from)

		expect(rounds).toHaveLength(1)
		expect(rounds[0]).toMatchObject({ snapshot: false, final: true })
		expect(rounds.map(uuidCount)).toEqual([0])
		expect(offline.list(deep.uuid)?.map(entry => entry.path)).toEqual(["S2/U/b.txt"])
		expect(offline.list(sub.uuid)?.map(entry => entry.path)).toEqual(["S2/U"])

		// A listing that renames posts one too.
		sync.listings.set(
			root.uuid,
			listingOf(
				[{ file: napiFile(b.uuid, { parent: deep.uuid, name: "c.txt" }), path: "S2/U/c.txt" }],
				[napiDir(sub.uuid, { parent: root.uuid, name: "S2" }), { dir: deep, path: "S2/U" }]
			)
		)

		const next = posts.length

		offline.retry([root.uuid])
		await until(() => count(sync, "listDirRecursiveWithPaths") === 1, "listing")
		await advance(1_000)

		expect(offlineMessages(next).map(uuidCount)).toEqual([0])
		expect(names(offline, deep.uuid)).toEqual(["c.txt"])
	})

	test("a rejected listener registration is retried on the reconnect nudge", async () => {
		seed([{ root: newDir("R"), files: [] }])
		sync.fail("addEventListener", sdkError(fakeSdk.ErrorKind.Server))

		const offline = engine()

		await offline.start()
		await settle()

		expect(sync.listeners.size).toBe(0)

		offline.resume()
		await until(() => sync.listeners.size === 1, "registered")

		expect(count(sync, "addEventListener")).toBe(2)
	})

	test("a new version next to a standalone file lists its parent once", async () => {
		const parent = newDir("P")
		const old = newFile(parent.uuid, "doc.txt")
		const next = newFile(parent.uuid, "doc.txt")

		seed([], [{ file: old }])
		sync.dirs.set(parent.uuid, parent)
		sync.normalDirs.set(parent.uuid, { dirs: [], files: [next] })

		const offline = await running()
		const base = sync.calls.length

		sync.emit(drive(1n, fileNew(next)))
		sync.emit(drive(2n, fileNew(newFile(parent.uuid, "DOC.txt"))))
		await advance(2_000)
		await until(() => offline.items().some(item => item.uuid === next.uuid), "adopted")
		// The old copy is removed after the store stops naming it, so the item swap alone does not mean it is gone.
		await until(() => stored(old.uuid) === null, "old copy removed")
		await advance(5_000)

		expect(methods(sync, base)).toEqual(["getDirOptional", "listDir"])
		expect(offline.items().map(item => item.uuid)).toEqual([next.uuid])
		expect(stored(next.uuid)).toBe(content(next))
		expect(stored(old.uuid)).toBeNull()
	})

	test("rename and move are metadata-only", async () => {
		const root = newDir("R")
		const d1 = newDir("D1", root.uuid)
		const d2 = newDir("D2", root.uuid)
		const a = newFile(d1.uuid, "a.txt")
		const b = newFile(root.uuid, "b.txt")

		seed([{ root, files: [b, { file: a, path: "D1/a.txt" }], dirs: [d1, d2] }])

		const offline = await running()

		sync.listings.set(
			root.uuid,
			listingOf(
				[napiFile(b.uuid, { parent: root.uuid, name: "b2.txt" }), { file: a, path: "D2/D1/a.txt" }],
				[d2, { dir: napiDir(d1.uuid, { parent: d2.uuid, name: "D1" }), path: "D2/D1" }]
			)
		)
		offline.retry([root.uuid])
		await until(() => count(sync, "listDirRecursiveWithPaths") === 1, "listing")
		await settle()

		expect(transfers.calls).toEqual([])
		expect(names(offline, root.uuid)).toEqual(["D2", "b2.txt"])
		expect(offline.list(d2.uuid)?.map(entry => entry.uuid)).toEqual([d1.uuid])
		expect(offline.list(d1.uuid)?.map(entry => [entry.path, entry.stored])).toEqual([["D2/D1/a.txt", true]])
		expect(filesOnDisk()).toEqual([a.uuid, b.uuid].sort())
	})

	test("a new version is stored before the old copy goes", async () => {
		const root = newDir("R")
		const old = newFile(root.uuid, "a.txt")
		const next = newFile(root.uuid, "a.txt", { stableUuid: `s-${old.uuid}` })

		seed([{ root, files: [old] }])

		const offline = await running()

		sync.listings.set(root.uuid, listingOf([next]))
		transfers.held.add("downloadFileToPath")
		offline.retry([root.uuid])
		await until(() => count(transfers, "downloadFileToPath") === 1, "download")

		expect(stored(old.uuid)).toBe(content(old))
		expect(
			offline
				.list(root.uuid)
				?.map(entry => entry.uuid)
				.sort()
		).toEqual([old.uuid, next.uuid].sort())

		transfers.calls[0]?.resolve()
		await until(() => stored(old.uuid) === null, "old copy removed")

		expect(stored(next.uuid)).toBe(content(next))
		expect(offline.list(root.uuid)?.map(entry => entry.uuid)).toEqual([next.uuid])
	})

	test("a new version keeps the file's stableUuid under its new uuid; list and search return it", async () => {
		const root = newDir("R")
		const old = newFile(root.uuid, "report.txt", { stableUuid: "stable-1" })
		const next = newFile(root.uuid, "report.txt", { stableUuid: "stable-1" })

		seed([{ root, files: [old] }])

		const offline = await running()

		sync.listings.set(root.uuid, listingOf([next]))
		offline.retry([root.uuid])
		await until(() => stored(old.uuid) === null, "old copy removed")

		expect(offline.list(root.uuid)?.map(entry => [entry.uuid, entry.stableUuid, entry.stored])).toEqual([[next.uuid, "stable-1", true]])
		expect(offline.search("report", 10, null).map(entry => entry.uuid)).toEqual([next.uuid])
	})

	test("a new version that fails to download keeps the old copy", async () => {
		const root = newDir("R")
		const old = newFile(root.uuid, "a.txt")
		const next = newFile(root.uuid, "a.txt")

		seed([{ root, files: [old] }])

		const offline = await running()

		sync.listings.set(root.uuid, listingOf([next]))
		transfers.fail("downloadFileToPath", sdkError(fakeSdk.ErrorKind.Server, "boom"))
		offline.retry([root.uuid])
		await until(() => offline.items()[0]?.state === "error", "item error")

		expect(stored(old.uuid)).toBe(content(old))
		expect(stored(next.uuid)).toBeNull()
		expect(offline.list(root.uuid)?.find(entry => entry.uuid === old.uuid)?.stored).toBe(true)
	})

	test("a degraded listing deletes nothing", async () => {
		const root = newDir("R")
		const a = newFile(root.uuid, "a.txt")
		const b = newFile(root.uuid, "b.txt")

		seed([{ root, files: [a, b] }])

		const offline = await running()

		sync.listings.set(root.uuid, listingOf([a]))
		sync.held.add("listDirRecursiveWithPaths")
		offline.retry([root.uuid])
		await until(() => count(sync, "listDirRecursiveWithPaths") === 1, "listing")

		const call = sync.calls.find(one => one.method === "listDirRecursiveWithPaths")
		const errors = call?.args[2] as { onErrors(errors: unknown[]): void }

		errors.onErrors([sdkError(fakeSdk.ErrorKind.Server)])
		call?.resolve()
		await until(() => offline.items()[0]?.state === "ready" && count(sync, "listDirRecursiveWithPaths") === 1, "pass")
		await settle()

		expect(names(offline, root.uuid)).toEqual(["a.txt", "b.txt"])
		expect(stored(b.uuid)).toBe(content(b))
	})

	test("an undecryptable listed entry keeps its stored row and name", async () => {
		const root = newDir("R")
		const a = newFile(root.uuid, "a.txt")

		seed([{ root, files: [a] }])

		const offline = await running()

		sync.listings.set(root.uuid, listingOf([{ file: napiFile(a.uuid, { parent: root.uuid, undecryptable: true }), path: "x" }]))
		offline.retry([root.uuid])
		await until(() => count(sync, "listDirRecursiveWithPaths") === 1, "listing")
		await settle()

		expect(offline.list(root.uuid)?.map(entry => [entry.name, entry.path, entry.stored])).toEqual([["a.txt", "a.txt", true]])
		expect(stored(a.uuid)).toBe(content(a))
	})

	test("a trashed marked root is removed", async () => {
		const root = newDir("R")
		const a = newFile(root.uuid, "a.txt")

		seed([{ root, files: [a] }])

		const offline = await running()

		sync.dirs.set(root.uuid, trashed(root))
		offline.retry([root.uuid])
		await until(() => offline.items().length === 0 && filesOnDisk().length === 0, "removed")

		expect(filesOnDisk()).toEqual([])
		expect(count(sync, "listDirRecursiveWithPaths")).toBe(0)
	})

	test("a root whose parent directory is trashed is removed", async () => {
		const parent = newDir("P")
		const root = newDir("R", parent.uuid)

		seed([{ root, files: [newFile(root.uuid, "a.txt")] }])
		sync.dirs.set(parent.uuid, trashed(parent))

		const offline = await running()

		offline.retry([root.uuid])
		await until(() => offline.items().length === 0 && filesOnDisk().length === 0, "removed")

		expect(filesOnDisk()).toEqual([])
	})

	test("a deleted own standalone parent follows the file by uuid", async () => {
		const parent = newDir("P")
		const moved = newDir("Q")
		const file = newFile(parent.uuid, "a.txt")

		seed([], [{ file }])
		sync.dirs.set(parent.uuid, parent)
		sync.fail("listDir", sdkError(fakeSdk.ErrorKind.FolderNotFound))
		sync.files.set(file.uuid, { ...file, parent: { tag: "Uuid", inner: [moved.uuid] } })

		const offline = await running()
		const base = sync.calls.length

		offline.retry([file.uuid])
		await until(() => offline.items()[0]?.parentUuid === moved.uuid, "followed")

		expect(methods(sync, base)).toEqual(["getDirOptional", "listDir", "getFileByStableUuidOptional"])
		expect(stored(file.uuid)).toBe(content(file))
	})

	describe("an own standalone file edited and also renamed or moved", () => {
		// The archived version still answers for its uuid, alive and under its old name and parent; the parent lists neither.
		function edited(options: { withoutStableUuid?: boolean; moved?: Dir; unreadSibling?: boolean } = {}): { old: File; head: File } {
			const parent = newDir("P")
			const current = newFile(parent.uuid, "report.docx", { stableUuid: "stable-1" })
			const old = options.withoutStableUuid === true ? { ...current, stableUuid: undefined } : current
			const head = newFile((options.moved ?? parent).uuid, "report final.docx", { stableUuid: "stable-1" })

			seed([], [{ file: old }])
			sync.dirs.set(parent.uuid, parent)
			sync.files.set(current.uuid, current)
			sync.heads.set("stable-1", head)

			if (options.unreadSibling === true) {
				const unread = napiFile("unread", { parent: parent.uuid, undecryptable: true })

				sync.normalDirs.set(parent.uuid, { dirs: [], files: [unread] })
			}

			return { old, head }
		}

		test("a renamed new version replaces the old copy, from one file lookup", async () => {
			const { old, head } = edited()
			const offline = await running()

			offline.retry([old.uuid])
			await until(() => stored(old.uuid) === null, "old copy removed")

			expect(stored(head.uuid)).toBe(content(head))
			expect(offline.items().map(item => [item.uuid, item.name, item.state])).toEqual([[head.uuid, "report final.docx", "ready"]])
			expect(count(sync, "getFileByStableUuidOptional")).toBe(1)
			expect(count(sync, "getFileOptional")).toBe(0)
		})

		test("an unread file in the parent's listing does not hold back the new version", async () => {
			const { old, head } = edited({ unreadSibling: true })
			const offline = await running()

			offline.retry([old.uuid])
			await until(() => stored(old.uuid) === null, "old copy removed")

			expect(stored(head.uuid)).toBe(content(head))
		})

		test("without a stableUuid, an unread file in the parent's listing keeps the old copy without a lookup", async () => {
			const { old } = edited({ unreadSibling: true, withoutStableUuid: true })
			const offline = await running()

			offline.retry([old.uuid])
			await until(() => count(sync, "listDir") === 1, "listing")
			await settle()

			expect(stored(old.uuid)).toBe(content(old))
			expect(count(sync, "getFileOptional")).toBe(0)
		})

		test("a moved new version is stored under its own parent", async () => {
			const moved = newDir("Q")
			const { old, head } = edited({ moved })

			sync.dirs.set(moved.uuid, moved)

			const offline = await running()

			offline.retry([old.uuid])
			await until(() => stored(old.uuid) === null, "old copy removed")

			expect(offline.items().map(item => [item.uuid, item.parentUuid])).toEqual([[head.uuid, moved.uuid]])
		})

		test("a row without a stableUuid finds the new version through the archived one's answer", async () => {
			const { old, head } = edited({ withoutStableUuid: true })
			const offline = await running()

			offline.retry([old.uuid])
			await until(() => stored(old.uuid) === null, "old copy removed")

			expect(stored(head.uuid)).toBe(content(head))
			expect(count(sync, "getFileOptional")).toBe(1)
		})

		test("a new version in a trashed directory removes the copy without a download", async () => {
			const moved = newDir("Q")
			const { old } = edited({ moved })

			sync.dirs.set(moved.uuid, trashed(moved))

			const offline = await running()

			offline.retry([old.uuid])
			await until(() => offline.items().length === 0 && filesOnDisk().length === 0, "removed")

			expect(transfers.calls).toEqual([])
		})

		test.each<[string, (head: File) => void]>([
			["whose parent does not resolve", head => sync.heads.set("stable-1", { ...head, parent: { tag: "Uuid", inner: ["gone"] } })],
			["that does not decrypt", head => sync.heads.set("stable-1", { ...head, meta: { tag: "Encrypted", inner: ["002encrypted"] } })],
			["that fails to download", () => transfers.fail("downloadFileToPath", sdkError(fakeSdk.ErrorKind.Server, "boom"))]
		])("a new version %s keeps the old copy", async (_what, given) => {
			const { old, head } = edited()

			given(head)

			const offline = await running()

			offline.retry([old.uuid])
			await until(() => count(sync, "getFileByStableUuidOptional") === 1, "lookup")
			await settle()

			expect(offline.items().map(item => item.uuid)).toEqual([old.uuid])
			expect(stored(old.uuid)).toBe(content(old))
			expect(stored(head.uuid)).toBeNull()
		})
	})

	test("a shared root missing from listInSharedRoot is removed", async () => {
		const root = newDir("Shared")

		seed([{ root, files: [newFile(root.uuid, "a.txt")], scope: "shared", context: sharedRootContext(root.uuid, "Shared") }])

		const offline = await running()

		offline.retry([root.uuid])
		await until(() => offline.items().length === 0 && filesOnDisk().length === 0, "removed")

		expect(count(sync, "listInSharedRoot")).toBe(1)
		expect(filesOnDisk()).toEqual([])
	})

	test("a shared listing failing with WrongPassword removes its copy", async () => {
		const root = newDir("Inside")

		seed([{ root, files: [newFile(root.uuid, "a.txt")], scope: "shared", context: sharedDirContext(root) }])

		const offline = await running()

		sync.fail("listDirRecursiveWithPaths", sdkError(fakeSdk.ErrorKind.WrongPassword))
		offline.retry([root.uuid])
		await until(() => offline.items().length === 0 && filesOnDisk().length === 0, "removed")

		expect(filesOnDisk()).toEqual([])
	})

	test("a shared-root file missing from listInSharedRoot is removed", async () => {
		const file = newFile(REMOTE_ROOT, "shared.txt")

		seed([], [{ file, scope: "shared", parent: null }])

		const offline = await running()

		offline.syncNow()
		await until(() => offline.items().length === 0 && filesOnDisk().length === 0, "removed")

		expect(count(sync, "listInSharedRoot")).toBe(1)
		expect(filesOnDisk()).toEqual([])
	})

	test("a directory moved between marked trees is re-rooted without a download", async () => {
		const a = newDir("A")
		const b = newDir("B")
		const d = newDir("d", a.uuid)
		const f = newFile(d.uuid, "f.txt")

		seed([
			{ root: a, files: [{ file: f, path: "d/f.txt" }], dirs: [d] },
			{ root: b, files: [] }
		])

		const offline = await running()
		const movedDir = napiDir(d.uuid, { parent: b.uuid, name: "d" })

		sync.listings.set(a.uuid, listingOf([]))
		sync.listings.set(b.uuid, listingOf([{ file: f, path: "d/f.txt" }], [movedDir]))
		sync.emit(drive(1n, { tag: "FolderMove", inner: [{ dir: movedDir }] }))
		await advance(2_000)
		await until(() => count(sync, "listDirRecursiveWithPaths") >= 1, "listing")
		await advance(5_000)

		expect(transfers.calls).toEqual([])
		expect(offline.list(d.uuid)?.map(entry => [entry.uuid, entry.root, entry.path, entry.stored])).toEqual([
			[f.uuid, b.uuid, "d/f.txt", true]
		])
		expect(names(offline, a.uuid)).toEqual([])
		expect(stored(f.uuid)).toBe(content(f))
	})

	test.each([
		["listed before", "00000000-0000-4000-8000-00000000000a", "ffffffff-0000-4000-8000-00000000000b"],
		["listed after", "ffffffff-0000-4000-8000-00000000000a", "00000000-0000-4000-8000-00000000000b"]
	])("an own pass keeps a directory moved into a tree %s the source", async (_order, aUuid, bUuid) => {
		const a = napiDir(aUuid, { name: "A" })
		const b = napiDir(bUuid, { name: "B" })
		const d = newDir("d", a.uuid)
		const f = newFile(d.uuid, "f.txt")

		seed(
			[
				{ root: a, files: [{ file: f, path: "d/f.txt" }], dirs: [d] },
				{ root: b, files: [] }
			],
			[],
			{ driveMessageId: "4" }
		)

		const offline = await running()
		const movedDir = napiDir(d.uuid, { parent: b.uuid, name: "d" })

		// No move event was heard: the gap's own pass lists both trees.
		sync.listings.set(a.uuid, listingOf([]))
		sync.listings.set(b.uuid, listingOf([{ file: f, path: "d/f.txt" }], [movedDir]))
		sync.emit(drive(7n, FAVORITE))
		await advance(2_000)
		await until(() => count(sync, "listDirRecursiveWithPaths") === 2, "own pass")
		await advance(1_000)

		expect(transfers.calls).toEqual([])
		expect(offline.list(d.uuid)?.map(entry => [entry.root, entry.path, entry.stored])).toEqual([[b.uuid, "d/f.txt", true]])
		expect(names(offline, a.uuid)).toEqual([])
		expect(stored(f.uuid)).toBe(content(f))
	})

	test("a marked root found inside another marked tree is absorbed with its paths", async () => {
		const a = newDir("A")
		const x = newDir("X")
		const g = newFile(x.uuid, "g.txt")

		seed([
			{ root: a, files: [] },
			{ root: x, files: [g] }
		])

		const offline = await running()
		const movedX = napiDir(x.uuid, { parent: a.uuid, name: "X" })

		sync.listings.set(a.uuid, listingOf([{ file: g, path: "X/g.txt" }], [movedX]))
		offline.retry([a.uuid])
		await until(() => offline.items().length === 1, "absorbed")

		expect(offline.items().map(item => item.uuid)).toEqual([a.uuid])
		expect(offline.list(x.uuid)?.map(entry => [entry.root, entry.path, entry.stored])).toEqual([[a.uuid, "X/g.txt", true]])
		expect(transfers.calls).toEqual([])
		expect(stored(g.uuid)).toBe(content(g))
	})

	test("a gap in driveMessageId runs the own pass", async () => {
		const root = newDir("R")

		seed([{ root, files: [newFile(root.uuid, "a.txt")] }], [], { driveMessageId: "4" })
		await running()

		const base = sync.calls.length

		sync.emit(drive(5n, FAVORITE))
		await advance(3_000)

		expect(methods(sync, base)).toEqual([])

		sync.emit(drive(7n, FAVORITE))
		await advance(2_000)
		await until(() => count(sync, "listDirRecursiveWithPaths") === 1, "own pass")

		expect(methods(sync, base)).toEqual(["getDirOptional", "listDirRecursiveWithPaths"])
	})

	test("a redelivered id is a duplicate", async () => {
		const root = newDir("R")

		seed([{ root, files: [newFile(root.uuid, "a.txt")] }], [], { driveMessageId: "4" })
		await running()

		const base = sync.calls.length

		sync.emit(drive(5n, FAVORITE))
		sync.emit(drive(5n, fileNew(newFile(root.uuid, "b.txt"))))
		await advance(5_000)

		expect(methods(sync, base)).toEqual([])
	})

	test("connecting with an unchanged drive counter makes one request plus the shared pass", async () => {
		const own = newDir("Own")
		const shared = newDir("Inside")

		seed(
			[
				{ root: own, files: [newFile(own.uuid, "a.txt")] },
				{ root: shared, files: [], scope: "shared", context: sharedDirContext(shared) }
			],
			[],
			{ driveMessageId: "9", lastOwnCheckAt: String(NOW), lastSharedCheckAt: String(NOW - 20 * MINUTE) }
		)
		sync.lastEventIds = { ...sync.lastEventIds, drive: 9n }
		await running()

		const base = sync.calls.length

		sync.emit(AUTH)
		await until(() => count(sync, "listDirRecursiveWithPaths") === 1, "shared pass")
		await settle()

		expect(methods(sync, base)).toEqual(["getLastEventIds", "listDirRecursiveWithPaths"])
		expect((sync.calls.at(-1)?.args[0] as { tag: string }).tag).toBe("Shared")
	})

	test("connecting with a moved drive counter runs the own pass", async () => {
		const root = newDir("R")

		seed([{ root, files: [newFile(root.uuid, "a.txt")] }], [], { driveMessageId: "9" })
		sync.lastEventIds = { ...sync.lastEventIds, drive: 12n }
		await running()

		const base = sync.calls.length

		sync.emit(AUTH)
		await until(() => count(sync, "listDirRecursiveWithPaths") === 1, "own pass")
		await advance(OFFLINE_ID_FLUSH_MS)

		expect(methods(sync, base)).toEqual(["getLastEventIds", "getDirOptional", "listDirRecursiveWithPaths"])
		expect(metaOf("driveMessageId")).toBe("12")
	})

	test("connecting with a stored id that does not parse runs the own pass", async () => {
		const root = newDir("R")

		seed([{ root, files: [newFile(root.uuid, "a.txt")] }], [], { driveMessageId: "not-a-number" })
		sync.lastEventIds = { ...sync.lastEventIds, drive: 12n }
		await running()

		const base = sync.calls.length

		sync.emit(AUTH)
		await until(() => count(sync, "listDirRecursiveWithPaths") === 1, "own pass")
		await advance(OFFLINE_ID_FLUSH_MS)

		expect(methods(sync, base)).toEqual(["getLastEventIds", "getDirOptional", "listDirRecursiveWithPaths"])
		expect(metaOf("driveMessageId")).toBe("12")
	})

	test("the own pass runs 6 h after the last one and the shared pass 60 min after the last one", async () => {
		const own = newDir("Own")
		const shared = newDir("Inside")

		seed(
			[
				{ root: own, files: [newFile(own.uuid, "a.txt")] },
				{ root: shared, files: [], scope: "shared", context: sharedDirContext(shared) }
			],
			[],
			{ lastOwnCheckAt: String(NOW), lastSharedCheckAt: String(NOW) }
		)
		await running()

		const sharedListings = (): number =>
			sync.calls.filter(call => call.method === "listDirRecursiveWithPaths" && (call.args[0] as { tag: string }).tag === "Shared")
				.length

		await advance(OFFLINE_SHARED_MS - 1)

		expect(sharedListings()).toBe(0)

		await advance(1)
		await until(() => sharedListings() === 1, "shared pass")

		expect(count(sync, "getDirOptional")).toBe(0)

		await advance(OFFLINE_SHARED_MS)
		await until(() => sharedListings() === 2, "shared pass re-armed")
		await advance(OFFLINE_SAFETY_MS - 2 * OFFLINE_SHARED_MS - 1)

		expect(count(sync, "getDirOptional")).toBe(0)

		await advance(1)
		await until(() => count(sync, "getDirOptional") === 1, "own pass")
		await advance(OFFLINE_SAFETY_MS - 1)

		expect(count(sync, "getDirOptional")).toBe(1)

		await advance(1)
		await until(() => count(sync, "getDirOptional") === 2, "own pass re-armed")
	})

	test("a reconnect within 10 min of a shared pass skips it; Sync now runs it anyway", async () => {
		const shared = newDir("Inside")

		seed([{ root: shared, files: [], scope: "shared", context: sharedDirContext(shared) }], [], {
			driveMessageId: "1",
			lastOwnCheckAt: String(NOW),
			lastSharedCheckAt: String(NOW - 5 * MINUTE)
		})
		sync.lastEventIds = { ...sync.lastEventIds, drive: 1n }

		const offline = await running()
		const base = sync.calls.length

		sync.emit(AUTH)
		await advance(1_000)

		expect(methods(sync, base)).toEqual(["getLastEventIds"])

		offline.syncNow()
		await until(() => count(sync, "listDirRecursiveWithPaths") === 1, "shared pass")
	})

	test("a shared pass stored in the future (a clock set back since) does not skip the next one", async () => {
		const shared = newDir("Inside")

		seed([{ root: shared, files: [], scope: "shared", context: sharedDirContext(shared) }], [], {
			driveMessageId: "1",
			lastOwnCheckAt: String(NOW),
			lastSharedCheckAt: String(NOW + 8 * 60 * MINUTE)
		})
		sync.lastEventIds = { ...sync.lastEventIds, drive: 1n }
		await running()

		sync.emit(AUTH)
		await until(() => count(sync, "listDirRecursiveWithPaths") === 1, "shared pass")
		await settle()

		expect(Number(metaOf("lastSharedCheckAt"))).toBe(Date.now())

		// Stored at the current time: the next connect skips again.
		sync.emit(AUTH)
		await advance(1_000)

		expect(count(sync, "listDirRecursiveWithPaths")).toBe(1)
	})

	test("an overdue own pass and a moved counter at start list each tree once, however long the pass takes", async () => {
		const trees = [newDir("A"), newDir("B"), newDir("C")]

		seed(
			trees.map(root => ({ root, files: [newFile(root.uuid, "a.txt")] })),
			[],
			{ driveMessageId: "9", lastOwnCheckAt: String(NOW - 7 * 60 * MINUTE), lastSharedCheckAt: String(NOW) }
		)
		sync.lastEventIds = { ...sync.lastEventIds, drive: 12n }
		sync.held.add("listDirRecursiveWithPaths")
		await running()

		sync.emit(AUTH)

		for (let listed = 1; listed <= trees.length; listed++) {
			await until(() => count(sync, "listDirRecursiveWithPaths") === listed, `listing ${String(listed)}`)
			await advance(OFFLINE_OVERDUE_DELAY_MS)
			sync.of("listDirRecursiveWithPaths").at(-1)?.resolve()
		}

		await settle()

		const at = Number(metaOf("lastOwnCheckAt"))

		expect(at).toBeGreaterThan(NOW)

		await advance(OFFLINE_SAFETY_MS - 1_000)

		expect(count(sync, "listDirRecursiveWithPaths")).toBe(trees.length)

		// The next one comes 6 h after the pass ended.
		await advance(1_000)
		await until(() => count(sync, "listDirRecursiveWithPaths") === trees.length + 1, "next own pass")
	})

	test("an overdue own pass runs shortly after start when the counter did not move", async () => {
		const root = newDir("R")

		seed([{ root, files: [newFile(root.uuid, "a.txt")] }], [], {
			driveMessageId: "9",
			lastOwnCheckAt: String(NOW - 7 * 60 * MINUTE),
			lastSharedCheckAt: String(NOW)
		})
		sync.lastEventIds = { ...sync.lastEventIds, drive: 9n }
		await running()

		sync.emit(AUTH)
		await advance(OFFLINE_OVERDUE_DELAY_MS - 1)

		expect(count(sync, "listDirRecursiveWithPaths")).toBe(0)

		await advance(1)
		await until(() => count(sync, "listDirRecursiveWithPaths") === 1, "own pass")
		await advance(OFFLINE_SAFETY_MS - 1_000)

		expect(count(sync, "listDirRecursiveWithPaths")).toBe(1)
	})

	test("a marked file inside a shared directory is kept current by listing its parent", async () => {
		const parent = newDir("Inside")
		const old = newFile(parent.uuid, "notes.txt")
		const next = newFile(parent.uuid, "notes.txt")

		seed([], [{ file: old, scope: "shared", parent: parent.uuid, context: sharedDirContext(parent) }])
		sync.sharedDirs.set(parent.uuid, { dirs: [], files: [next] })

		const offline = await running()
		const base = sync.calls.length

		offline.syncNow()
		await until(() => offline.items().some(item => item.uuid === next.uuid), "adopted")
		// The old copy is removed after the store stops naming it, so the item swap alone does not mean it is gone.
		await until(() => stored(old.uuid) === null, "old copy removed")
		await settle()

		expect(methods(sync, base)).toEqual(["listSharedDir"])
		expect(stored(next.uuid)).toBe(content(next))
		expect(offline.items()[0]?.stableUuid).toBeNull()
	})

	test("a network failure mid-pass deletes nothing and resumes on AuthSuccess", async () => {
		const root = newDir("R")
		const a = newFile(root.uuid, "a.txt")

		seed([{ root, files: [a] }], [], { driveMessageId: "1" })
		sync.lastEventIds = { ...sync.lastEventIds, drive: 1n }

		const offline = await running()

		sync.fail("listDirRecursiveWithPaths", sdkError(fakeSdk.ErrorKind.Reqwest))
		offline.retry([root.uuid])
		await until(() => count(sync, "listDirRecursiveWithPaths") === 1, "listing")
		await settle()

		const base = sync.calls.length

		await advance(60_000)

		expect(methods(sync, base)).toEqual([])
		expect(offline.items()[0]?.error).toBeNull()
		expect(names(offline, root.uuid)).toEqual(["a.txt"])
		expect(stored(a.uuid)).toBe(content(a))

		sync.emit(AUTH)
		await until(() => count(sync, "listDirRecursiveWithPaths") === 2, "rerun")

		expect(methods(sync, base)).toEqual(["getLastEventIds", "getDirOptional", "listDirRecursiveWithPaths"])
	})

	test("a connect while a listing is in flight lists again when that listing then fails on the network", async () => {
		const root = newDir("R")

		seed([{ root, files: [newFile(root.uuid, "a.txt")] }], [], { driveMessageId: "1" })
		sync.lastEventIds = { ...sync.lastEventIds, drive: 1n }

		const offline = await running()

		sync.held.add("listDirRecursiveWithPaths")
		offline.retry([root.uuid])
		await until(() => count(sync, "listDirRecursiveWithPaths") === 1, "listing")

		sync.emit(AUTH)
		await settle()
		sync.held.delete("listDirRecursiveWithPaths")
		sync.of("listDirRecursiveWithPaths")[0]?.reject(sdkError(fakeSdk.ErrorKind.Reqwest))
		await until(() => offline.passOk(root.uuid), "rerun")

		expect(count(sync, "listDirRecursiveWithPaths")).toBe(2)
	})

	test("a parked queue resumes on the next drive event, Sync now or the reconnect nudge", async () => {
		const root = newDir("R")

		seed([{ root, files: [newFile(root.uuid, "a.txt")] }])

		const offline = await running()
		const listings = (): number => count(sync, "listDirRecursiveWithPaths")

		for (let i = 0; i < 3; i++) {
			sync.fail("listDirRecursiveWithPaths", sdkError(fakeSdk.ErrorKind.Reqwest))
		}

		offline.retry([root.uuid])
		await until(() => listings() === 1, "first")
		await advance(10_000)

		expect(listings()).toBe(1)

		sync.emit(drive(1n, FAVORITE))
		await until(() => listings() === 2, "drive event")
		await advance(10_000)

		expect(listings()).toBe(2)

		offline.resume()
		await until(() => listings() === 3, "nudge")
		await advance(10_000)

		expect(listings()).toBe(3)

		offline.syncNow()
		await until(() => listings() >= 4, "sync now")
	})

	test("a TLS failure parks like a network failure", async () => {
		const root = newDir("R")

		seed([{ root, files: [newFile(root.uuid, "a.txt")] }])

		const offline = await running()

		sync.fail("listDirRecursiveWithPaths", sdkError(fakeSdk.ErrorKind.TlsVerification))
		offline.retry([root.uuid])
		await until(() => count(sync, "listDirRecursiveWithPaths") === 1, "listing")
		await advance(10_000)

		expect(count(sync, "listDirRecursiveWithPaths")).toBe(1)
		expect(offline.items()[0]?.error).toBeNull()

		offline.resume()
		await until(() => count(sync, "listDirRecursiveWithPaths") === 2, "rerun")
	})

	test("unmark during a tree pass leaves no rows or files", async () => {
		const root = newDir("R")
		const a = newFile(root.uuid, "a.txt")
		const added = newFile(root.uuid, "new.txt")

		seed([{ root, files: [a] }])

		const offline = await running()

		sync.listings.set(root.uuid, listingOf([a, added]))
		transfers.held.add("downloadFileToPath")
		offline.retry([root.uuid])
		await until(() => count(transfers, "downloadFileToPath") === 1, "download")

		const unmarked = offline.unmark([root.uuid])

		transfers.calls[0]?.resolve()
		await unmarked
		await advance(1_000)

		expect(offline.items()).toEqual([])
		expect(filesOnDisk()).toEqual([])
		expect(sync.listeners.size).toBe(0)
		expect(vi.getTimerCount()).toBe(0)
	})

	test("an unmark landing as a download commits leaves no copy", async () => {
		const root = newDir("R")
		const a = newFile(root.uuid, "a.txt")
		const added = newFile(root.uuid, "new.txt")
		let unmarked: Promise<void> | null = null
		let offline: OfflineEngine | null = null

		seed([{ root, files: [a] }])

		// The unmark arrives while the commit renames the part: the pass sees its abort only after the copy exists.
		const files: OfflineFs = {
			...fsp,
			link: fsp.link,
			rename: async (from, to) => {
				await fsp.rename(from, to)

				if (to === offlineFilePath(dir, added.uuid) && offline !== null) {
					unmarked = offline.unmark([root.uuid])
				}
			}
		}

		offline = await running(files)
		sync.listings.set(root.uuid, listingOf([a, added]))
		offline.retry([root.uuid])
		await until(() => unmarked !== null, "unmark")
		await unmarked
		await settle()

		expect(offline.items()).toEqual([])
		expect(filesOnDisk()).toEqual([])
	})

	test("Sync now stats every stored file and downloads a missing one", async () => {
		const root = newDir("R")
		const a = newFile(root.uuid, "a.txt")
		const b = newFile(root.uuid, "b.txt")

		seed([{ root, files: [a, b] }])

		const offline = await running()

		fs.rmSync(offlineFilePath(dir, a.uuid))
		offline.syncNow()
		await until(() => stored(a.uuid) !== null, "downloaded")
		await settle()

		expect(transfers.calls.map(call => (call.args[0] as { inner: [{ uuid: string }] }).inner[0].uuid)).toEqual([a.uuid])
		expect(stored(b.uuid)).toBe(content(b))
	})

	test("Sync now marks a page's missing copies absent in one transaction", async () => {
		const copies = Array.from({ length: 2_500 }, (_, index) => ({ uuid: `u${String(index).padStart(5, "0")}`, size: 1 }))
		const missing = new Set(["u00001", "u00002", "u00999", "u02400"])
		let open = false
		let transactions = 0
		const absent: string[] = []
		const db = {
			presentFilesPage: (after: string, limit: number) => copies.filter(copy => copy.uuid > after).slice(0, limit),
			rootOf: () => "root",
			setPresent: (uuid: string, present: boolean) => {
				expect(open).toBe(true)
				expect(present).toBe(false)
				absent.push(uuid)
			},
			refreshItemTotals: () => undefined,
			transaction: (work: () => void) => {
				transactions += 1
				open = true

				try {
					work()
				} finally {
					open = false
				}
			}
		}
		const removed: unknown[] = []

		await verifyDisk({
			db,
			files: { holds: (uuid: string) => Promise.resolve(!missing.has(uuid)) },
			feed: { removed: (uuids: unknown) => removed.push(uuids) },
			signal: new AbortController().signal,
			log: { info: () => undefined, warn: () => undefined }
		} as unknown as ReconcileDeps)

		expect(absent).toEqual([...missing])
		// One per page with a missing copy, then the totals.
		expect(transactions).toBe(3)
		expect(removed).toEqual([{ files: [...missing] }])
	})

	test("a failure recording missing copies never hides the stat error that ended Sync now", async () => {
		const warnings: string[] = []
		const deps = {
			db: {
				presentFilesPage: (after: string) =>
					after === ""
						? [
								{ uuid: "a", size: 1 },
								{ uuid: "b", size: 1 }
							]
						: [],
				rootOf: () => "root",
				setPresent: () => undefined,
				refreshItemTotals: () => undefined,
				transaction: () => {
					throw new Error("disk I/O error")
				}
			},
			files: {
				holds: (uuid: string) =>
					uuid === "a" ? Promise.resolve(false) : Promise.reject(Object.assign(new Error("denied"), { code: "EACCES" }))
			},
			feed: { removed: () => undefined },
			signal: new AbortController().signal,
			log: { info: () => undefined, warn: (message: string) => warnings.push(message) }
		} as unknown as ReconcileDeps

		await expect(verifyDisk(deps)).rejects.toThrow("denied")
		expect(warnings).toEqual(["offline: missing copies not recorded: disk I/O error"])
	})

	test("missing() marks a copy absent and re-lists its tree", async () => {
		const root = newDir("R")
		const a = newFile(root.uuid, "a.txt")

		seed([{ root, files: [a] }])

		const offline = await running()

		fs.rmSync(offlineFilePath(dir, a.uuid))
		offline.missing(a.uuid)
		await until(() => offline.list(root.uuid)?.[0]?.stored === false, "absent")
		await advance(2_000)
		// The copy is on disk at its rename; the row is marked present right after.
		await until(() => offline.list(root.uuid)?.[0]?.stored === true, "stored")

		expect(stored(a.uuid)).not.toBeNull()
		expect(count(sync, "listDirRecursiveWithPaths")).toBe(1)
	})

	test("missing() for a copy still on disk at its size changes nothing", async () => {
		const root = newDir("R")
		const a = newFile(root.uuid, "a.txt")

		seed([{ root, files: [a] }])

		const offline = await running()
		const from = posts.length

		offline.missing(a.uuid)
		await advance(FEED_INTERVAL_MS + 5_000)

		expect(offline.list(root.uuid)?.[0]?.stored).toBe(true)
		expect(offlineMessages(from).some(message => message.removed.files.includes(a.uuid))).toBe(false)
		expect(count(sync, "listDirRecursiveWithPaths")).toBe(0)
	})

	test("the event id is flushed within 30 s and on close", async () => {
		const root = newDir("R")

		seed([{ root, files: [] }])

		const offline = await running()

		sync.emit(drive(5n, FAVORITE))
		await advance(OFFLINE_ID_FLUSH_MS - 1)

		expect(metaOf("driveMessageId")).toBeUndefined()

		await advance(1)

		expect(metaOf("driveMessageId")).toBe("5")

		sync.emit(drive(6n, FAVORITE))
		await offline.close()

		expect(metaOf("driveMessageId")).toBe("6")
	})

	test("event ids above 2^53 compare and persist exactly", async () => {
		const root = newDir("R")

		seed([{ root, files: [] }], [], { driveMessageId: "9007199254740993" })
		await running()

		const base = sync.calls.length

		sync.emit(drive(9007199254740994n, fileNew(newFile(root.uuid, "b.txt"))))
		await advance(2_000)
		await until(() => count(sync, "listDirRecursiveWithPaths") === 1, "tree pass")
		await advance(OFFLINE_ID_FLUSH_MS)

		// "next", not a gap: the tree alone is listed, no own pass.
		expect(methods(sync, base)).toEqual(["listDirRecursiveWithPaths"])
		expect(metaOf("driveMessageId")).toBe("9007199254740994")
	})
})

function renamedDir(value: Dir, name: string): Dir {
	return { ...value, meta: { tag: "Decoded", inner: [{ name, created: 1n }] } }
}

function sharedRootFile(file: File, sharer = 7n): SharedRootDirsAndFiles["files"][number] {
	const sharingRole = { tag: "Sharer", inner: [{ email: "sharer@example.com", id: sharer }] }

	return { ...file, sharingRole, sharedTag: true } as unknown as SharedRootDirsAndFiles["files"][number]
}

describe("row rounds", () => {
	interface Round {
		rows: boolean
		errors: number
	}

	function rounds(from: number): Round[] {
		return offlineMessages(from).map(message => ({ rows: message.rows, errors: message.status.errors }))
	}

	// Retries the tree, waits for its pass (which may fail at the root's lookup) and returns the rounds it posted.
	async function pass(offline: OfflineEngine, root: Dir): Promise<Round[]> {
		const from = posts.length
		const looked = count(sync, "getDirOptional")

		offline.retry([root.uuid])
		await until(() => count(sync, "getDirOptional") > looked, "pass")
		await settle()
		await advance(FEED_INTERVAL_MS)

		return rounds(from)
	}

	test("a tree's error and its recovery say that rows changed; a pass that changes nothing posts none", async () => {
		const root = newDir("R")

		seed([{ root, files: [newFile(root.uuid, "a.txt")] }])

		const offline = await running()

		await advance(FEED_INTERVAL_MS)
		sync.fail("getDirOptional", sdkError(fakeSdk.ErrorKind.Server, "boom"))

		expect(await pass(offline, root)).toEqual([{ rows: true, errors: 1 }])
		expect(offline.items()[0]?.state).toBe("error")

		sync.fail("getDirOptional", sdkError(fakeSdk.ErrorKind.Server, "boom"))

		expect(await pass(offline, root)).toEqual([])
		expect(await pass(offline, root)).toEqual([{ rows: true, errors: 0 }])
		expect(offline.items()[0]?.state).toBe("ready")
		expect(await pass(offline, root)).toEqual([])
	})

	test("a download that fails after the listing's round says that rows changed", async () => {
		const root = newDir("R")
		const a = newFile(root.uuid, "a.txt")

		seed([{ root, files: [a] }])

		const offline = await running()

		await advance(FEED_INTERVAL_MS)
		sync.listings.set(root.uuid, listingOf([a, newFile(root.uuid, "b.txt")]))
		transfers.held.add("downloadFileToPath")

		const from = posts.length

		offline.retry([root.uuid])
		await until(() => count(transfers, "downloadFileToPath") === 1, "download")
		await advance(FEED_INTERVAL_MS)

		expect(rounds(from)).toEqual([{ rows: true, errors: 0 }])

		const next = posts.length

		transfers.of("downloadFileToPath")[0]?.reject(sdkError(fakeSdk.ErrorKind.Server, "boom"))
		await settle()
		await advance(FEED_INTERVAL_MS)

		expect(rounds(next)).toEqual([{ rows: true, errors: 1 }])
		expect(offline.items()[0]).toMatchObject({ state: "error", files: 2, storedFiles: 1 })
	})

	test("a standalone file listed again after an error says that rows changed", async () => {
		const parent = newDir("P")
		const file = newFile(parent.uuid, "a.txt")

		seed([], [{ file }])
		sync.dirs.set(parent.uuid, parent)
		sync.normalDirs.set(parent.uuid, { dirs: [], files: [file] })

		const offline = await running()

		await advance(FEED_INTERVAL_MS)
		sync.fail("listDir", sdkError(fakeSdk.ErrorKind.Server, "boom"))

		const states: [string | undefined, Round[]][] = []

		for (let i = 0; i < 3; i++) {
			const from = posts.length

			offline.retry([file.uuid])
			await until(() => count(sync, "listDir") === i + 1, "listing")
			await settle()
			await advance(FEED_INTERVAL_MS)
			states.push([offline.items()[0]?.state, rounds(from)])
		}

		expect(states).toEqual([
			["error", [{ rows: true, errors: 1 }]],
			["ready", [{ rows: true, errors: 0 }]],
			["ready", []]
		])
	})
})

describe("races and recovery", () => {
	test("a rename while a tree's listing is in flight re-lists the tree, which is not recorded current meanwhile", async () => {
		const root = newDir("R")
		const sub = newDir("S", root.uuid)
		const a = newFile(sub.uuid, "a.txt")

		seed([{ root, files: [{ file: a, path: "S/a.txt" }], dirs: [sub] }], [], { driveMessageId: "0" })

		const offline = await running()
		const stale = listingOf([{ file: a, path: "S/a.txt" }], [sub])

		sync.held.add("listDirRecursiveWithPaths")
		sync.emit(drive(1n, fileNew(newFile(root.uuid, "n.txt"))))
		await advance(5_000)
		await until(() => count(sync, "listDirRecursiveWithPaths") === 1, "listing")

		sync.emit(
			drive(2n, { tag: "FolderMetadataChanged", inner: [{ uuid: sub.uuid, meta: { tag: "Decoded", inner: [{ name: "T" }] } }] })
		)
		await settle()

		expect(names(offline, root.uuid)).toEqual(["T"])

		// The listing read before the rename lands; the remote now holds T.
		sync.held.delete("listDirRecursiveWithPaths")
		sync.listings.set(root.uuid, listingOf([{ file: a, path: "T/a.txt" }], [{ dir: renamedDir(sub, "T"), path: "T" }]))
		sync.of("listDirRecursiveWithPaths")[0]?.resolve(stale)
		await settle()

		expect(offline.passOk(root.uuid)).toBe(false)
		expect(count(sync, "listDirRecursiveWithPaths")).toBe(1)

		await advance(5_000)
		await until(() => count(sync, "listDirRecursiveWithPaths") === 2, "second listing")
		await settle()

		expect(names(offline, root.uuid)).toEqual(["T"])
		expect(offline.list(sub.uuid)?.map(entry => entry.path)).toEqual(["T/a.txt"])
		expect(offline.passOk(root.uuid)).toBe(true)
	})

	test("a scheduled own pass that throws stores no time and runs again after 15 min", async () => {
		const root = newDir("R")
		const a = newFile(root.uuid, "a.txt")
		const b = newFile(root.uuid, "b.txt")
		const lastAt = String(NOW - OFFLINE_SAFETY_MS)

		seed([{ root, files: [a, b] }], [], { driveMessageId: "1", lastOwnCheckAt: lastAt, lastSharedCheckAt: String(NOW) })
		// b is gone remotely, and its copy cannot be removed.
		sync.listings.set(root.uuid, listingOf([a]))

		const blocked = offlineFilePath(dir, b.uuid)

		await running({
			...fsp,
			rm: (target, options) =>
				String(target) === blocked
					? Promise.reject(Object.assign(new Error("operation not permitted"), { code: "EPERM" }))
					: fsp.rm(target, options)
		})
		await advance(OFFLINE_OVERDUE_DELAY_MS)
		await until(() => count(sync, "listDirRecursiveWithPaths") === 1, "own pass")
		await settle()

		expect(metaOf("lastOwnCheckAt")).toBe(lastAt)

		await advance(OFFLINE_FAILED_PASS_RETRY_MS - 1_000)

		expect(count(sync, "getDirOptional")).toBe(1)

		await advance(1_000)
		await until(() => count(sync, "getDirOptional") === 2, "retried own pass")
		await settle()

		expect(Number(metaOf("lastOwnCheckAt"))).toBeGreaterThan(NOW)
	})

	test("a directory listed before the first event id was read lists again once it is", async () => {
		const offline = engine()

		await offline.start()

		const uuid = randomUUID()

		sync.listings.set(uuid, listingOf([newFile(uuid, "a.txt")]))
		transfers.listings.set(uuid, listingOf([newFile(uuid, "a.txt")]))

		const item: MarkItem = {
			id: randomUUID(),
			uuid,
			kind: "directory",
			ref: wasmRef("AnyDirWithContext.Normal.Dir", wasmDir(uuid, { name: "D" })),
			name: "D",
			size: 0,
			parent: null
		}

		offline.mark([item])
		await until(
			() =>
				posts.some(
					message => message.t === "transfers" && message.events.some((event: NativeTransferEvent) => event.k === "settled")
				),
			"settled",
			50
		)
		await until(() => sync.listeners.size === 1, "listener")

		expect(count(sync, "listDirRecursiveWithPaths")).toBe(1)

		sync.lastEventIds = { ...sync.lastEventIds, drive: 40n }
		sync.emit(AUTH)
		await until(() => count(sync, "listDirRecursiveWithPaths") === 2, "re-list")
		await advance(OFFLINE_SAFETY_MS / 2)

		// The tree alone, not the full own pass, and once.
		expect(count(sync, "listDirRecursiveWithPaths")).toBe(2)
		expect(count(sync, "getDirOptional")).toBe(0)
		// Stored at once, not after the 30 s flush.
		expect(metaOf("driveMessageId")).toBe("40")
	})

	test("a store with items and no stored event id lists them again on the first connect", async () => {
		const root = newDir("R")

		seed([{ root, files: [newFile(root.uuid, "a.txt")] }], [], { lastOwnCheckAt: String(NOW), lastSharedCheckAt: String(NOW) })
		sync.lastEventIds = { ...sync.lastEventIds, drive: 5n }
		await running()

		const base = sync.calls.length

		sync.emit(AUTH)
		await until(() => count(sync, "listDirRecursiveWithPaths") === 1, "re-list")
		await settle()

		expect(methods(sync, base)).toEqual(["getLastEventIds", "listDirRecursiveWithPaths"])
		expect(metaOf("driveMessageId")).toBe("5")
	})

	test.each([
		["while the id read is in flight", true, FAVORITE],
		["after the id read failed", false, FAVORITE],
		// Its own pass lists no shared tree.
		["from a malformed event", true, null]
	])("the first event id coming from an event lists again what was listed before it: %s", async (_when, held, inner) => {
		const root = newDir("R")

		seed(
			[
				{
					root,
					files: [newFile(root.uuid, "a.txt")],
					...(inner === null ? { scope: "shared", context: sharedDirContext(root) } : {})
				}
			],
			[],
			{ lastOwnCheckAt: String(NOW), lastSharedCheckAt: String(NOW) }
		)
		sync.lastEventIds = { ...sync.lastEventIds, drive: 50n }

		if (held) {
			sync.held.add("getLastEventIds")
		} else {
			sync.fail("getLastEventIds", sdkError(fakeSdk.ErrorKind.Reqwest, "connection reset"))
		}

		await running()
		sync.emit(AUTH)
		await until(() => count(sync, "getLastEventIds") === 1, "id read")
		await settle()
		sync.emit(inner === null ? ({ tag: "DriveMalformed", inner: [{ driveMessageId: 50n }] } as SocketEvent) : drive(50n, inner))
		await settle()

		if (held) {
			sync.of("getLastEventIds")[0]?.resolve()
		}

		await advance(OFFLINE_ID_FLUSH_MS)

		expect(count(sync, "listDirRecursiveWithPaths")).toBe(1)
		expect(metaOf("driveMessageId")).toBe("50")
	})

	test("a new version at the shared-with-me root replaces the marked file, downloaded as shared", async () => {
		const old = newFile(REMOTE_ROOT, "Report.txt")
		const next = newFile(REMOTE_ROOT, "report.TXT".normalize("NFD"), { size: 3 })

		seed([], [{ file: old, scope: "shared", parent: null }])
		sync.sharedRoot = { dirs: [], files: [sharedRootFile(next)] }

		const offline = await running()
		const from = posts.length

		offline.syncNow()
		await until(() => offline.items()[0]?.uuid === next.uuid && stored(old.uuid) === null, "adopted")
		await advance(FEED_INTERVAL_MS)

		expect(offline.items()).toHaveLength(1)
		expect(stored(next.uuid)).toBe(content(next))
		expect(transfers.of("downloadFileToPath").map(call => (call.args[0] as { tag: string }).tag)).toEqual(["Shared"])

		const messages = offlineMessages(from)

		expect(messages.some(message => message.removed.roots.includes(old.uuid))).toBe(true)
		expect(messages.some(message => message.added.roots.includes(next.uuid))).toBe(true)
	})

	test("a same-named file of another sharer does not replace a marked file gone from the shared-with-me root", async () => {
		const mine = newFile(REMOTE_ROOT, "invoice.pdf")
		const other = { ...newFile(REMOTE_ROOT, "invoice.pdf"), timestamp: 9n }

		seed([], [{ file: mine, scope: "shared", parent: null }])
		sync.sharedRoot = { dirs: [], files: [sharedRootFile(mine), sharedRootFile(other, 8n)] }

		const offline = await running()

		// Marked by an older version, without its sharer: the listing that still holds it tells.
		offline.syncNow()
		await until(() => count(sync, "listInSharedRoot") === 1, "first pass")
		await settle()

		expect(offline.items().map(item => item.uuid)).toEqual([mine.uuid])

		sync.sharedRoot = { dirs: [], files: [sharedRootFile(other, 8n)] }
		offline.syncNow()
		await until(() => offline.items().length === 0, "removed")
		await settle()

		expect(filesOnDisk()).toEqual([])
		expect(transfers.calls).toEqual([])
	})

	test("the sharer's new version is adopted next to another sharer's file of that name", async () => {
		const mine = newFile(REMOTE_ROOT, "invoice.pdf")
		const next = { ...newFile(REMOTE_ROOT, "invoice.pdf"), timestamp: 4n }
		const last = { ...newFile(REMOTE_ROOT, "invoice.pdf"), timestamp: 5n }
		const other = { ...newFile(REMOTE_ROOT, "invoice.pdf"), timestamp: 9n }
		const offline = engine()

		await offline.start()
		offline.mark([
			{
				id: randomUUID(),
				uuid: mine.uuid,
				kind: "file",
				ref: wasmRef("AnyFile.Shared", wasmSharedFile(mine.uuid, { name: "invoice.pdf" })),
				name: "invoice.pdf",
				size: 1,
				parent: null
			}
		])
		await until(() => offline.items()[0]?.state === "ready", "marked")

		// The sharer stays known across versions.
		for (const version of [next, last]) {
			sync.sharedRoot = { dirs: [], files: [sharedRootFile(version), sharedRootFile(other, 8n)] }
			offline.syncNow()
			await until(() => offline.items()[0]?.uuid === version.uuid, "adopted")
			await settle()
		}

		expect(offline.items()).toHaveLength(1)
		expect(filesOnDisk()).toEqual([last.uuid])
	})

	test.each([
		["two files of the sharer have its name", 4n, [7n, 7n]],
		["its sharer is unknown and two sharers list its name", 4n, [7n, 8n]],
		["the only file of its name is older", 2n, [7n]]
	])("a marked file gone from the shared-with-me root is removed when %s", async (_when, timestamp, sharers) => {
		const mine = newFile(REMOTE_ROOT, "invoice.pdf")

		seed([], [{ file: mine, scope: "shared", parent: null }])
		sync.sharedRoot = {
			dirs: [],
			files: sharers.map(sharer => sharedRootFile({ ...newFile(REMOTE_ROOT, "invoice.pdf"), timestamp }, sharer))
		}

		const offline = await running()

		offline.syncNow()
		await until(() => offline.items().length === 0, "removed")
		await settle()

		expect(filesOnDisk()).toEqual([])
		expect(transfers.calls).toEqual([])
	})

	test("a shared-with-me root listing with an undecryptable file removes no marked file", async () => {
		const file = newFile(REMOTE_ROOT, "shared.txt")

		seed([], [{ file, scope: "shared", parent: null }])
		sync.sharedRoot = { dirs: [], files: [sharedRootFile(napiFile(randomUUID(), { undecryptable: true }))] }

		const offline = await running()

		offline.syncNow()
		await until(() => count(sync, "listInSharedRoot") === 1, "shared pass")
		await settle()

		expect(offline.items().map(item => item.uuid)).toEqual([file.uuid])
		expect(stored(file.uuid)).toBe(content(file))
	})
})
