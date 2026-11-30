import fs from "node:fs"
import fsp from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import type { AnyDirWithContext, File, ManagedFuture } from "@filen/sdk-rs"
import { afterEach, beforeEach, expect, test } from "vitest"
import { type OfflineEntryRow, openOfflineDb } from "../native/offline/db.ts"
import { createOfflineEngine } from "../native/offline/engine.ts"
import { listingRows, rootDirRow } from "../native/offline/entries.ts"
import { createOfflineExporter, type OfflineExportRequest, type OfflineExportStore } from "../native/offline/export.ts"
import { isStagingName } from "../shared/nativeProtocol.ts"
import { offlineDbPath, offlineFilePath, offlineFilesDir } from "../shared/offlineLayout.ts"
import { fakeSdk, sdkError } from "./nativeFakes.ts"
import { FakeOfflineClient, listingOf, napiDir, napiFile, offlineSdk } from "./offlineFakes.ts"

const ROOT = "0a1b2c3d-0000-4000-8000-000000000001"
const SUB = "0a1b2c3d-0000-4000-8000-000000000002"
const A = "0a1b2c3d-0000-4000-8000-00000000000a"
const B = "0a1b2c3d-0000-4000-8000-00000000000b"
const C = "0a1b2c3d-0000-4000-8000-00000000000c"

let tmp = ""
let storeDir = ""
let target = ""
let sync: FakeOfflineClient
let transfers: FakeOfflineClient

beforeEach(() => {
	tmp = fs.mkdtempSync(path.join(os.tmpdir(), "offline-export-"))
	storeDir = path.join(tmp, "files")
	target = path.join(tmp, "Downloads", "Projects")
	fs.mkdirSync(storeDir, { recursive: true })
	fs.mkdirSync(target, { recursive: true })
	sync = new FakeOfflineClient()
	transfers = new FakeOfflineClient()
})

afterEach(() => {
	fs.rmSync(tmp, { recursive: true, force: true })
})

function row(uuid: string, kind: "file" | "directory", rowPath: string, size = 0, present = true): OfflineEntryRow {
	return {
		uuid,
		root: ROOT,
		parent: null,
		kind,
		name: path.posix.basename(rowPath),
		nameKey: path.posix.basename(rowPath).toLowerCase(),
		path: rowPath,
		size,
		mime: null,
		lastModified: null,
		created: null,
		timestamp: 0,
		color: null,
		stableUuid: null,
		present
	}
}

const rootDir = napiDir(ROOT, { name: "Projects" })
const subDir = napiDir(SUB, { name: "sub", parent: ROOT })
const fileA = napiFile(A, { name: "a.txt", size: 3, parent: ROOT })
const fileB = napiFile(B, { name: "b.txt", size: 5, parent: SUB })
const fileC = napiFile(C, { name: "c.txt", size: 2, parent: ROOT })
const DIR: AnyDirWithContext = { tag: "Normal", inner: [{ tag: "Dir", inner: [rootDir] }] } as unknown as AnyDirWithContext

interface FakeStore extends OfflineExportStore {
	ok: boolean
	id: bigint | null
	rows: OfflineEntryRow[]
	touched: string[]
	missed: string[]
	held: boolean
}

// The store holds the tree ROOT: a.txt and sub/b.txt, both stored.
function fakeStore(): FakeStore {
	const store: FakeStore = {
		ok: true,
		id: 0n,
		held: true,
		rows: [row(ROOT, "directory", ""), row(SUB, "directory", "sub"), row(A, "file", "a.txt", 3), row(B, "file", "sub/b.txt", 5)],
		touched: [],
		missed: [],
		ready: () => Promise.resolve(),
		directory: uuid =>
			store.held && store.rows.some(entry => entry.uuid === uuid && entry.kind === "directory") ? { root: ROOT, path: "" } : null,
		passOk: () => store.ok,
		lastId: () => store.id,
		subtree: () => store.rows,
		touch: root => store.touched.push(root),
		missing: uuid => store.missed.push(uuid),
		filePath: uuid => path.join(storeDir, uuid)
	}

	fs.writeFileSync(path.join(storeDir, A), "aaa")
	fs.writeFileSync(path.join(storeDir, B), "bbbbb")
	sync.listings.set(ROOT, listingOf([fileA, { file: fileB, path: "sub/b.txt" }], [{ dir: subDir, path: "sub" }]))

	return store
}

function exporter(store: OfflineExportStore) {
	return createOfflineExporter({ sdk: offlineSdk, sync, transfers, store, fs: fsp, platform: "darwin", log: { warn: () => undefined } })
}

function request() {
	const placed: { staging: string; target: string }[] = []
	const quarantined: string[] = []
	const progress = { total: -1, bytes: -1, transferred: 0, done: 0, failed: 0 }
	const value: OfflineExportRequest = {
		uuid: ROOT,
		dir: DIR,
		target,
		future: { abortSignal: undefined, pauseSignal: undefined } as unknown as ManagedFuture,
		signal: new AbortController().signal,
		sink: {
			scanned: (files, bytes) => {
				progress.total = files
				progress.bytes = bytes
			},
			bytes: delta => {
				progress.transferred += delta
			},
			fileDone: () => {
				progress.done += 1
			},
			fileFailed: () => {
				progress.failed += 1
			}
		},
		place: async (staging, final) => {
			placed.push({ staging, target: final })
			await fsp.rename(staging, final)
			quarantined.push(final)
		},
		placeDirectories: directories => {
			quarantined.push(...directories)
		}
	}

	return { value, placed, quarantined, progress }
}

async function until(check: () => boolean): Promise<void> {
	for (let i = 0; i < 2_000; i++) {
		if (check()) {
			return
		}

		await new Promise<void>(resolve => setImmediate(resolve))
	}

	throw new Error("timed out")
}

function read(...names: string[]): string {
	return fs.readFileSync(path.join(target, ...names), "utf8")
}

function leftovers(): string[] {
	return fs.readdirSync(target, { recursive: true, encoding: "utf8" }).filter(name => isStagingName(path.basename(name)))
}

test("a current tree copies every file from the store with one getLastEventIds and no listing", async () => {
	const store = fakeStore()
	const { value, progress } = request()

	expect(await exporter(store).exportTree(value)).toBe("done")
	expect(sync.calls.map(call => call.method)).toEqual(["getLastEventIds"])
	expect(transfers.calls).toEqual([])
	expect(read("a.txt")).toBe("aaa")
	expect(read("sub", "b.txt")).toBe("bbbbb")
	expect(progress).toEqual({ total: 2, bytes: 8, transferred: 8, done: 2, failed: 0 })
	expect(store.touched).toEqual([])
	expect(leftovers()).toEqual([])
})

test("a pending re-list makes the export list the tree once first", async () => {
	const store = fakeStore()

	// A queued or debounced job clears passOk.
	store.ok = false
	sync.listings.set(ROOT, listingOf([fileA, { file: fileB, path: "sub/b.txt" }, fileC], [{ dir: subDir, path: "sub" }]))

	const { value, progress } = request()

	expect(await exporter(store).exportTree(value)).toBe("done")
	expect(sync.calls.map(call => call.method)).toEqual(["listDirRecursiveWithPaths"])
	// What the store holds is copied; the new file is downloaded.
	expect(transfers.calls.map(call => call.method)).toEqual(["downloadFileToPath"])
	expect((transfers.calls[0]?.args[0] as { inner: File[] }).inner[0]?.uuid).toBe(C)
	expect(read("c.txt")).toBe("xx")
	expect(read("a.txt")).toBe("aaa")
	expect(progress).toMatchObject({ total: 3, done: 3, failed: 0 })
	expect(store.touched).toEqual([ROOT])
	expect(leftovers()).toEqual([])
})

test("a drive id past the last delivered one makes the export list the tree once first", async () => {
	const store = fakeStore()

	sync.lastEventIds = { ...sync.lastEventIds, drive: 5n }

	const { value } = request()

	expect(await exporter(store).exportTree(value)).toBe("done")
	expect(sync.calls.map(call => call.method)).toEqual(["getLastEventIds", "listDirRecursiveWithPaths"])
	expect(transfers.calls).toEqual([])
	expect(store.touched).toEqual([ROOT])
})

test("a failed last pass makes the export list the tree once first", async () => {
	const dir = path.join(tmp, "offline")

	fs.mkdirSync(offlineFilesDir(dir), { recursive: true })

	const opened = openOfflineDb(offlineDbPath(dir), { warn: () => undefined })

	if (!opened.ok) {
		throw new Error("store not opened")
	}

	const listing = listingOf([fileA, { file: fileB, path: "sub/b.txt" }], [{ dir: subDir, path: "sub" }])
	const rows = listingRows(ROOT, listing)
	const rootRow = rootDirRow(rootDir)

	if (rootRow === null) {
		throw new Error("root without a name")
	}

	opened.db.putItem({
		uuid: ROOT,
		kind: "directory",
		scope: "own",
		parentUuid: rootRow.parent,
		context: null,
		name: rootRow.name,
		markedAt: 1,
		state: "ready",
		error: null,
		size: 0,
		files: 0,
		storedFiles: 0,
		stableUuid: null
	})
	opened.db.upsertEntries([
		rootRow,
		...rows.dirs,
		...rows.files.flatMap(file => (file.row === null ? [] : [{ ...file.row, present: true }]))
	])
	opened.db.close()
	fs.writeFileSync(offlineFilePath(dir, A), "aaa")
	fs.writeFileSync(offlineFilePath(dir, B), "bbbbb")
	sync.dirs.set(ROOT, rootDir)
	sync.listings.set(ROOT, listing)

	const engine = createOfflineEngine({
		sdk: offlineSdk,
		sync,
		transfers,
		dir,
		fs: fsp,
		post: () => undefined,
		onAuthFailed: () => undefined,
		now: () => Date.now(),
		log: { info: () => undefined, warn: () => undefined }
	})
	const calls = (from: number) => sync.calls.slice(from).map(call => call.method)

	try {
		await engine.start()
		await until(() => sync.listeners.size === 1)
		// The connect adopts the drive counter.
		sync.emit({ tag: "AuthSuccess" })
		await until(() => sync.of("getLastEventIds").length === 1)

		// A pass that succeeded: the export copies from the store.
		engine.retry([ROOT])
		await until(() => engine.passOk(ROOT))

		let from = sync.calls.length

		expect(await engine.exporter().exportTree(request().value)).toBe("done")
		expect(calls(from)).toEqual(["getLastEventIds"])

		// A pass that failed with an item error: the export lists first.
		sync.fail("listDirRecursiveWithPaths", sdkError(fakeSdk.ErrorKind.Io, "boom"))
		engine.retry([ROOT])
		await until(() => engine.items()[0]?.state === "error")
		expect(engine.passOk(ROOT)).toBe(false)
		fs.rmSync(target, { recursive: true, force: true })
		fs.mkdirSync(target)
		from = sync.calls.length

		expect(await engine.exporter().exportTree(request().value)).toBe("done")
		expect(calls(from)).toEqual(["listDirRecursiveWithPaths"])
		expect(transfers.of("downloadFileToPath")).toEqual([])
		expect(read("sub", "b.txt")).toBe("bbbbb")
	} finally {
		await engine.close()
	}
})

test("a copy whose size differs from the listing is downloaded instead", async () => {
	const store = fakeStore()

	fs.writeFileSync(path.join(storeDir, B), "bb")

	const { value, progress } = request()

	expect(await exporter(store).exportTree(value)).toBe("done")
	expect(sync.calls.map(call => call.method)).toEqual(["getLastEventIds", "listDirRecursiveWithPaths"])
	expect(transfers.calls.map(call => call.method)).toEqual(["downloadFileToPath"])
	expect(read("sub", "b.txt")).toBe("xxxxx")
	expect(store.missed).toEqual([B])
	expect(progress).toMatchObject({ done: 2, failed: 0 })
	expect(leftovers()).toEqual([])
})

test("a file the store does not hold is downloaded on the transfers client", async () => {
	const store = fakeStore()

	store.rows = store.rows.map(entry => (entry.uuid === B ? { ...entry, present: false } : entry))

	const { value } = request()

	expect(await exporter(store).exportTree(value)).toBe("done")
	expect(sync.calls.map(call => call.method)).toEqual(["getLastEventIds", "listDirRecursiveWithPaths"])
	expect(sync.of("downloadFileToPath")).toEqual([])
	expect(transfers.calls.map(call => call.method)).toEqual(["downloadFileToPath"])
	expect(read("sub", "b.txt")).toBe("xxxxx")
	expect(read("a.txt")).toBe("aaa")
})

test("every placed file goes through place; store files are never quarantined", async () => {
	const store = fakeStore()

	store.ok = false
	sync.listings.set(ROOT, listingOf([fileA, { file: fileB, path: "sub/b.txt" }, fileC], [{ dir: subDir, path: "sub" }]))

	const { value, placed, quarantined } = request()

	expect(await exporter(store).exportTree(value)).toBe("done")
	expect(placed.map(entry => entry.target).sort()).toEqual(
		[path.join(target, "a.txt"), path.join(target, "c.txt"), path.join(target, "sub", "b.txt")].sort()
	)

	for (const entry of placed) {
		expect(path.dirname(entry.staging)).toBe(path.dirname(entry.target))
		expect(isStagingName(path.basename(entry.staging))).toBe(true)
	}

	expect(quarantined.some(at => at.startsWith(storeDir))).toBe(false)
	expect(quarantined).toContain(path.join(target, "sub"))
	// The stored copies are where they were, unchanged.
	expect(fs.readFileSync(path.join(storeDir, A), "utf8")).toBe("aaa")
	expect(fs.readFileSync(path.join(storeDir, B), "utf8")).toBe("bbbbb")
})

test("an unmarked directory answers notOffline", async () => {
	const store = fakeStore()

	store.held = false

	const { value, placed } = request()

	expect(await exporter(store).exportTree(value)).toBe("notOffline")
	expect(sync.calls).toEqual([])
	expect(transfers.calls).toEqual([])
	expect(placed).toEqual([])

	// The engine's own exporter, with no store at all.
	const engine = createOfflineEngine({
		sdk: offlineSdk,
		sync,
		transfers,
		dir: path.join(tmp, "offline"),
		fs: fsp,
		post: () => undefined,
		onAuthFailed: () => undefined,
		now: () => Date.now(),
		log: { info: () => undefined, warn: () => undefined }
	})

	try {
		await engine.start()
		expect(await engine.exporter().exportTree(request().value)).toBe("notOffline")
		expect(sync.calls).toEqual([])
	} finally {
		await engine.close()
	}
})
