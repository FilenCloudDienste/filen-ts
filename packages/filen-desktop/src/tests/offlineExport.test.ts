import fs from "node:fs"
import fsp from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import type { AnyDirWithContext, File, ManagedFuture } from "@filen/sdk-rs"
import { afterEach, beforeEach, expect, test } from "vitest"
import { type OfflineEntryRow, type OfflineScope, openOfflineDb } from "../native/offline/db.ts"
import { commitDownload } from "../native/commitDownload.ts"
import { createOfflineEngine } from "../native/offline/engine.ts"
import { listingRows, rootDirRow } from "../native/offline/entries.ts"
import {
	createOfflineExporter,
	type OfflineExportFs,
	type OfflineExportRequest,
	type OfflineExportStore
} from "../native/offline/export.ts"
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
	scope: OfflineScope
}

// The store holds the tree ROOT: a.txt and sub/b.txt, both stored.
function fakeStore(): FakeStore {
	const store: FakeStore = {
		ok: true,
		id: 0n,
		held: true,
		scope: "own",
		rows: [row(ROOT, "directory", ""), row(SUB, "directory", "sub"), row(A, "file", "a.txt", 3), row(B, "file", "sub/b.txt", 5)],
		touched: [],
		missed: [],
		ready: () => Promise.resolve(),
		directory: uuid =>
			store.held && store.rows.some(entry => entry.uuid === uuid && entry.kind === "directory")
				? { root: ROOT, scope: store.scope, path: "" }
				: null,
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

function exporter(store: OfflineExportStore, platform: NodeJS.Platform = "darwin", files: OfflineExportFs = fsp) {
	return createOfflineExporter({ sdk: offlineSdk, sync, transfers, store, fs: files, platform, log: { warn: () => undefined } })
}

function request() {
	const placed: { staging: string; target: string }[] = []
	const quarantined: string[] = []
	const progress = { total: -1, bytes: -1, transferred: 0, done: 0, failed: 0 }
	const controller = new AbortController()
	const pause = { paused: false, waiting: [] as (() => void)[] }
	const value: OfflineExportRequest = {
		uuid: ROOT,
		dir: DIR,
		target,
		future: { abortSignal: undefined, pauseSignal: undefined } as unknown as ManagedFuture,
		signal: controller.signal,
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
		unpaused: () =>
			pause.paused
				? new Promise<void>(resolve => {
						pause.waiting.push(resolve)
					})
				: Promise.resolve(),
		place: async (staging, final) => {
			placed.push({ staging, target: final })
			await fsp.rename(staging, final)
			quarantined.push(final)
		},
		placeDirectories: directories => {
			quarantined.push(...directories)
		}
	}

	const resume = () => {
		pause.paused = false

		for (const wake of pause.waiting.splice(0)) {
			wake()
		}
	}

	return { value, placed, quarantined, progress, controller, pause, resume }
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

test("a copied file keeps the stored copy's modified date, set before it is placed", async () => {
	const store = fakeStore()
	const modified = new Date("2015-01-02T03:04:05Z")
	const atPlace: number[] = []
	const { value } = request()
	const { place } = value

	fs.utimesSync(path.join(storeDir, A), modified, modified)
	value.place = async (staging, final) => {
		atPlace.push(fs.statSync(staging).mtimeMs)
		await place(staging, final)
	}

	expect(await exporter(store).exportTree(value)).toBe("done")
	expect(atPlace).toContain(modified.getTime())
	expect(fs.statSync(path.join(target, "a.txt")).mtimeMs).toBe(modified.getTime())
})

test("a volume that takes no times still gets every copy", async () => {
	const store = fakeStore()
	const { value, progress } = request()
	const files: OfflineExportFs = { ...fsp, utimes: () => Promise.reject(Object.assign(new Error("ENOENT"), { code: "ENOENT" })) }

	expect(await exporter(store, "darwin", files).exportTree(value)).toBe("done")
	expect(progress).toMatchObject({ done: 2, failed: 0 })
	expect(store.missed).toEqual([])
	expect(transfers.calls).toEqual([])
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

	// The all-rows-present gate: a stored row that is not present lists first, with no id read, though passOk and the
	// ids hold.
	expect(await exporter(store).exportTree(value)).toBe("done")
	expect(sync.calls.map(call => call.method)).toEqual(["listDirRecursiveWithPaths"])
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

test("a shared tree lists once even when its pass and the drive ids say current", async () => {
	const store = fakeStore()

	store.scope = "shared"
	sync.listings.set(ROOT, listingOf([fileA, { file: fileB, path: "sub/b.txt" }, fileC], [{ dir: subDir, path: "sub" }]))

	const { value } = request()

	expect(await exporter(store).exportTree(value)).toBe("done")
	// No id read: drive events do not follow shared-in directories.
	expect(sync.calls.map(call => call.method)).toEqual(["listDirRecursiveWithPaths"])
	expect(transfers.calls.map(call => (call.args[0] as { inner: File[] }).inner[0]?.uuid)).toEqual([C])
	expect(read("a.txt")).toBe("aaa")
	expect(read("c.txt")).toBe("xx")
	expect(store.touched).toEqual([ROOT])
})

test("unsafe names are skipped and counted failed; nothing is written outside the target", async () => {
	const store = fakeStore()
	const legacy = napiDir("0a1b2c3d-0000-4000-8000-0000000000d1", { name: "a/b", parent: ROOT })
	const file = (n: number, name: string, at = name) => ({
		file: napiFile(`0a1b2c3d-0000-4000-8000-0000000001${String(n).padStart(2, "0")}`, { name, size: 1, parent: ROOT }),
		path: at
	})

	store.ok = false
	sync.listings.set(
		ROOT,
		listingOf(
			[
				fileA,
				file(1, "..", ".."),
				file(2, "etc.txt", "/etc.txt"),
				file(3, "CON"),
				file(4, "a:b"),
				file(5, "trail."),
				// A legacy name holding "/" and what is below it: skipped as the SDK does, never nested.
				file(6, "x.txt", "a/b/x.txt"),
				file(7, "y/z.txt", "y/z.txt")
			],
			[{ dir: legacy, path: "a/b" }]
		)
	)

	const outside = fs.readdirSync(tmp).sort()
	const darwin = request()

	expect(await exporter(store).exportTree(darwin.value)).toBe("completedWithErrors")
	// darwin holds CON, a:b and trail.; the rest are refused.
	expect(fs.readdirSync(target).sort()).toEqual(["CON", "a.txt", "a:b", "trail."])
	expect(darwin.progress).toMatchObject({ total: 8, done: 4, failed: 4 })
	expect(fs.readdirSync(tmp).sort()).toEqual(outside)

	fs.rmSync(target, { recursive: true, force: true })
	fs.mkdirSync(target)

	const win32 = request()

	expect(await exporter(store, "win32").exportTree(win32.value)).toBe("completedWithErrors")
	expect(fs.readdirSync(target).sort()).toEqual(["a.txt"])
	expect(win32.progress).toMatchObject({ total: 8, done: 1, failed: 7 })
	expect(fs.readdirSync(tmp).sort()).toEqual(outside)
})

test("a network failure stops the export with its error and keeps the made directories quarantined", async () => {
	const store = fakeStore()
	const other = napiDir("0a1b2c3d-0000-4000-8000-0000000000d2", { name: "other", parent: ROOT })
	const failure = sdkError(fakeSdk.ErrorKind.Reqwest, "offline")

	store.ok = false
	sync.listings.set(
		ROOT,
		listingOf(
			[fileA, { file: fileC, path: "other/c.txt" }, { file: fileB, path: "sub/b.txt" }],
			[
				{ dir: subDir, path: "sub" },
				{ dir: other, path: "other" }
			]
		)
	)
	transfers.fail("downloadFileToPath", failure)

	const { value, quarantined } = request()

	await expect(exporter(store).exportTree(value)).rejects.toBe(failure)
	expect(quarantined).toEqual(expect.arrayContaining([target, path.join(target, "sub"), path.join(target, "other")]))
	expect(leftovers()).toEqual([])
})

test("a full drive stops the export with its error", async () => {
	const store = fakeStore()
	const failure = sdkError(fakeSdk.ErrorKind.MaxStorageReached, "full")

	store.ok = false
	sync.listings.set(ROOT, listingOf([fileC, fileA]))
	transfers.fail("downloadFileToPath", failure)

	const { value, placed } = request()

	await expect(exporter(store).exportTree(value)).rejects.toBe(failure)
	// It stopped at the first download: the copy after it never ran.
	expect(placed).toEqual([])
})

test("a cancel mid-export leaves no staging file", async () => {
	const store = fakeStore()
	const { value, controller } = request()
	const reason = new Error("cancelled")

	value.place = () => {
		controller.abort(reason)

		return Promise.reject(reason)
	}

	await expect(exporter(store).exportTree(value)).rejects.toBe(reason)
	expect(leftovers()).toEqual([])
	expect(fs.readdirSync(target)).not.toContain("a.txt")
})

test("names differing only in case both land (keep both)", async () => {
	const store = fakeStore()
	const upper = napiFile("0a1b2c3d-0000-4000-8000-0000000000e1", { name: "A.txt", size: 1, parent: ROOT })
	const lower = napiFile("0a1b2c3d-0000-4000-8000-0000000000e2", { name: "a.txt", size: 2, parent: ROOT })

	store.ok = false
	store.rows = [row(ROOT, "directory", "")]
	sync.listings.set(ROOT, listingOf([upper, lower]))
	transfers.contents.set(upper.uuid, "U")
	transfers.contents.set(lower.uuid, "ll")

	const { value } = request()

	value.place = async (staging, final) => {
		await commitDownload(fsp, staging, final, "keepBoth")
	}

	expect(await exporter(store).exportTree(value)).toBe("done")
	expect(
		fs
			.readdirSync(target)
			.map(name => read(name))
			.sort()
	).toEqual(["U", "ll"])
})

test("a paused export copies nothing until it is resumed", async () => {
	const store = fakeStore()
	const { value, placed, pause, resume } = request()

	pause.paused = true

	const done = exporter(store).exportTree(value)

	await until(() => pause.waiting.length > 0)

	// Copies are local I/O: give them every chance to run while paused.
	for (let i = 0; i < 50; i++) {
		await new Promise<void>(resolve => setImmediate(resolve))
	}

	expect(placed).toEqual([])
	expect(fs.existsSync(path.join(target, "a.txt"))).toBe(false)
	resume()
	expect(await done).toBe("done")
	expect(placed).toHaveLength(2)
})

test("a stored file deleted remotely during the export is dropped, not failed", async () => {
	const store = fakeStore()

	fs.writeFileSync(path.join(storeDir, B), "bb")
	sync.listings.set(ROOT, listingOf([fileA], [{ dir: subDir, path: "sub" }]))

	const { value, progress } = request()

	expect(await exporter(store).exportTree(value)).toBe("done")
	expect(transfers.calls).toEqual([])
	expect(progress).toMatchObject({ total: 1, bytes: 3, done: 1, failed: 0 })
})

test("a stored copy replaced by a new version mid-export downloads the version now at its path", async () => {
	const store = fakeStore()
	const next = napiFile("0a1b2c3d-0000-4000-8000-0000000000aa", { name: "a.txt", size: 4, parent: ROOT })

	// The store adopted the new version: the old copy is gone, the listing holds the new uuid at a.txt.
	fs.rmSync(path.join(storeDir, A))
	sync.listings.set(ROOT, listingOf([next, { file: fileB, path: "sub/b.txt" }], [{ dir: subDir, path: "sub" }]))
	transfers.contents.set(next.uuid, "yyyy")

	const { value, progress } = request()

	expect(await exporter(store).exportTree(value)).toBe("done")
	expect(read("a.txt")).toBe("yyyy")
	expect(read("sub", "b.txt")).toBe("bbbbb")
	expect(progress).toMatchObject({ total: 2, bytes: 9, done: 2, failed: 0 })
})

test("a size past what the protocol counts is counted as 0, listed or found at a stored file's path", async () => {
	const listed = fakeStore()
	const crafted = { ...fileC, size: 2n ** 60n }

	listed.ok = false
	sync.listings.set(ROOT, listingOf([fileA, crafted]))
	transfers.contents.set(C, "xx")

	const first = request()

	expect(await exporter(listed).exportTree(first.value)).toBe("done")
	expect(first.progress).toMatchObject({ total: 2, bytes: 3, done: 2, failed: 0 })

	const store = fakeStore()
	const next = { ...napiFile("0a1b2c3d-0000-4000-8000-0000000000aa", { name: "a.txt", parent: ROOT }), size: 2n ** 60n }

	fs.rmSync(path.join(storeDir, A))
	sync.listings.set(ROOT, listingOf([next, { file: fileB, path: "sub/b.txt" }], [{ dir: subDir, path: "sub" }]))
	transfers.contents.set(next.uuid, "yyyy")

	const second = request()

	expect(await exporter(store).exportTree(second.value)).toBe("done")
	expect(second.progress).toMatchObject({ total: 2, bytes: 5, done: 2, failed: 0 })
})

test("an id read that fails without ending the export lists instead", async () => {
	const store = fakeStore()

	sync.fail("getLastEventIds", sdkError(fakeSdk.ErrorKind.Server, "refused"))

	const { value } = request()

	expect(await exporter(store).exportTree(value)).toBe("done")
	expect(sync.calls.map(call => call.method)).toEqual(["getLastEventIds", "listDirRecursiveWithPaths"])
})

test("a failed partial download takes back its streamed bytes", async () => {
	const store = fakeStore()

	store.ok = false
	sync.listings.set(ROOT, listingOf([fileA, fileC]))
	transfers.failAfterWrite.set(C, sdkError(fakeSdk.ErrorKind.Server, "broken"))

	const { value, progress } = request()

	expect(await exporter(store).exportTree(value)).toBe("completedWithErrors")
	expect(progress).toMatchObject({ transferred: 3, done: 1, failed: 1 })
	expect(leftovers()).toEqual([])
})
