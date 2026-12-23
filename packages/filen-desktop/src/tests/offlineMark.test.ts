import { randomUUID } from "node:crypto"
import fs from "node:fs"
import fsp from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { DatabaseSync } from "node:sqlite"
import type { File } from "@filen/sdk-rs"
import type { DesktopTransferError, DesktopTransferOutcome } from "@filen/shared/desktop"
import { type } from "arktype"
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest"
import { createOfflineEngine, type OfflineEngine } from "../native/offline/engine.ts"
import { createOfflineFeed } from "../native/offline/feed.ts"
import {
	type FromNative,
	fromNativeSchema,
	type NativeOfflineMessage,
	type NativeOpArgs,
	type NativeTransferEvent,
	OFFLINE_OPS,
	TEXT_MAX
} from "../shared/nativeProtocol.ts"
import { offlineDbPath, offlineFilePath, offlineFilesDir, offlinePartPath, offlineStagingDir } from "../shared/offlineLayout.ts"
import { fakeSdk, sdkError, sdkErrorValue } from "./nativeFakes.ts"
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
	wasmSharedDir
} from "./offlineFakes.ts"

type MarkItem = NativeOpArgs<"offlineMark">["items"][number]

let dir = ""
let sync: FakeOfflineClient
let transfers: FakeOfflineClient
let posts: FromNative[] = []
let engines: OfflineEngine[] = []
let warnings: string[] = []
const onAuthFailed = vi.fn<() => void>()

beforeEach(() => {
	dir = fs.mkdtempSync(path.join(os.tmpdir(), "offline-mark-"))
	sync = new FakeOfflineClient()
	transfers = new FakeOfflineClient()
	posts = []
	engines = []
	warnings = []
	onAuthFailed.mockReset()
})

afterEach(async () => {
	for (const engine of engines) {
		await engine.close()
	}

	fs.rmSync(dir, { recursive: true, force: true })
})

function engine(fs: typeof fsp = fsp): OfflineEngine {
	const created = createOfflineEngine({
		sdk: offlineSdk,
		sync,
		transfers,
		dir,
		fs,
		post: message => posts.push(message),
		onAuthFailed,
		now: () => 1_000,
		log: { info: () => undefined, warn: message => warnings.push(message) }
	})

	engines.push(created)

	return created
}

async function started(): Promise<OfflineEngine> {
	const created = engine()

	await created.start()

	return created
}

function events(): NativeTransferEvent[] {
	return posts.flatMap(message => (message.t === "transfers" ? message.events : []))
}

function offlineMessages(): NativeOfflineMessage[] {
	return posts.filter((message): message is NativeOfflineMessage => message.t === "offline")
}

function settledOf(id: string): Extract<NativeTransferEvent, { k: "settled" }> | undefined {
	return events().find((event): event is Extract<NativeTransferEvent, { k: "settled" }> => event.k === "settled" && event.id === id)
}

async function settled(id: string): Promise<{ outcome: DesktopTransferOutcome; error?: DesktopTransferError }> {
	return vi.waitFor(
		() => {
			const event = settledOf(id)

			if (event === undefined) {
				throw new Error(`${id} not settled`)
			}

			return { outcome: event.outcome, ...(event.error === undefined ? {} : { error: event.error }) }
		},
		{ timeout: 3_000, interval: 20 }
	)
}

async function until(check: () => boolean): Promise<void> {
	await vi.waitFor(
		() => {
			if (!check()) {
				throw new Error("not yet")
			}
		},
		{ timeout: 3_000, interval: 10 }
	)
}

function fileItem(
	file: { uuid: string; name: string; size: number; parent?: string; stableUuid?: string | null },
	parent: MarkItem["parent"] = null
): MarkItem {
	return {
		id: randomUUID(),
		uuid: file.uuid,
		kind: "file",
		ref: wasmRef("AnyFile.File", wasmFile(file.uuid, file)),
		name: file.name,
		size: file.size,
		parent
	}
}

function dirItem(uuid: string, name = `dir-${uuid}`): MarkItem {
	return {
		id: randomUUID(),
		uuid,
		kind: "directory",
		ref: wasmRef("AnyDirWithContext.Normal.Dir", wasmDir(uuid, { name })),
		name,
		size: 0,
		parent: null
	}
}

// A remote file with its content on the transfers client.
function remoteFile(parent: string, name: string, content = `content of ${name}`): File {
	const uuid = randomUUID()

	transfers.contents.set(uuid, content)

	return napiFile(uuid, { parent, name, size: Buffer.byteLength(content) })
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

function markFile(target: OfflineEngine, name = "a.txt", content = "hello"): { item: MarkItem; uuid: string } {
	const uuid = randomUUID()

	transfers.contents.set(uuid, content)

	const item = fileItem({ uuid, name, size: Buffer.byteLength(content) })

	target.mark([item])

	return { item, uuid }
}

function markDir(target: OfflineEngine, files: File[], uuid = randomUUID()): MarkItem {
	sync.listings.set(uuid, listingOf(files))
	// What the directory download writes by default.
	transfers.listings.set(uuid, listingOf(files))
	sync.dirs.set(uuid, napiDir(uuid))

	const item = dirItem(uuid)

	target.mark([item])

	return item
}

describe("marking", () => {
	test("marking a file stores it as files/<uuid> on the transfers client and settles its row done", async () => {
		const offline = await started()
		const { item, uuid } = markFile(offline)

		expect(await settled(item.id)).toEqual({ outcome: "done" })
		expect(transfers.of("downloadFileToPath")).toHaveLength(1)
		expect(transfers.of("downloadFileToPath")[0]?.args[1]).toBe(offlinePartPath(dir, uuid))
		expect(stored(uuid)).toBe("hello")
		expect(filesOnDisk()).toEqual([uuid])
		// The listener registration is the only call on the sync client.
		expect(sync.calls.map(call => call.method)).toEqual(["addEventListener"])

		const rowEvents = events().filter(event => event.id === item.id)

		expect(rowEvents.map(event => event.k)).toContain("progress")
		expect(rowEvents.at(-1)?.k).toBe("settled")
		await until(() => offlineMessages().some(message => message.added.files.includes(uuid)))

		const added = offlineMessages().find(message => message.added.files.includes(uuid))

		expect(added?.added.roots).toContain(uuid)
		expect(added?.snapshot).toBe(false)
	})

	test("an item whose uuid is not its ref's is refused and nothing is marked", async () => {
		const offline = await started()
		const uuid = randomUUID()
		const item = { ...fileItem({ uuid, name: "a.txt", size: 5 }), uuid: randomUUID() }

		transfers.contents.set(uuid, "hello")
		offline.mark([item])

		expect(await settled(item.id)).toEqual({ outcome: "error", error: expect.objectContaining({ code: "invalidItem" }) })
		expect(offline.items()).toEqual([])
		expect(transfers.of("downloadFileToPath")).toHaveLength(0)
	})

	test("marking a directory lists it on sync once and moves each staged file to files/<uuid>", async () => {
		const offline = await started()
		const root = randomUUID()
		const files = [remoteFile(root, "one.txt"), remoteFile(root, "two.txt")]
		const item = markDir(offline, files, root)

		expect(await settled(item.id)).toEqual({ outcome: "done" })
		expect(sync.of("listDirRecursiveWithPaths")).toHaveLength(1)
		expect(transfers.of("listDirRecursiveWithPaths")).toHaveLength(0)
		expect(transfers.of("downloadDirRecursively")).toHaveLength(1)
		expect(sync.of("downloadDirRecursively")).toHaveLength(0)
		expect(transfers.of("downloadFileToPath")).toHaveLength(0)

		for (const file of files) {
			expect(stored(file.uuid)).toBe(transfers.contents.get(file.uuid))
		}

		expect(fs.existsSync(path.join(offlineStagingDir(dir), item.id))).toBe(false)
		expect(filesOnDisk()).toEqual(files.map(file => file.uuid).sort())
	})

	test("colliding names are downloaded by uuid, never taken from staging", async () => {
		const offline = await started()
		const root = randomUUID()
		const upper = remoteFile(root, "A.txt", "upper case")
		const lower = remoteFile(root, "a.txt", "lower case")

		// One file on a case-insensitive disk: the second write lands on the first.
		transfers.staged.set(root, [{ path: "a.txt", file: upper, content: "lower case" }])

		const item = markDir(offline, [upper, lower], root)

		expect(await settled(item.id)).toEqual({ outcome: "done" })
		expect(
			transfers
				.of("downloadFileToPath")
				.map(call => (call.args[0] as { inner: [File] }).inner[0].uuid)
				.sort()
		).toEqual([upper.uuid, lower.uuid].sort())
		expect(stored(upper.uuid)).toBe("upper case")
		expect(stored(lower.uuid)).toBe("lower case")
	})

	test("names a case-folding disk merges and toLowerCase does not (ς/σ) are downloaded by uuid", async () => {
		const offline = await started()
		const root = randomUUID()
		const final = remoteFile(root, "ς.txt", "final")
		const medial = remoteFile(root, "σ.txt", "media")

		// One file on a case-folding disk: the second write lands on the first, at the same size.
		transfers.staged.set(root, [
			{ path: "ς.txt", file: final, content: "media" },
			{ path: "ς.txt", file: medial, content: "media" }
		])

		const item = markDir(offline, [final, medial], root)

		expect(await settled(item.id)).toEqual({ outcome: "done" })
		expect(
			transfers
				.of("downloadFileToPath")
				.map(call => (call.args[0] as { inner: [File] }).inner[0].uuid)
				.sort()
		).toEqual([final.uuid, medial.uuid].sort())
		expect(stored(final.uuid)).toBe("final")
		expect(stored(medial.uuid)).toBe("media")
	})

	test("a listed file the directory download skipped is downloaded by uuid", async () => {
		const offline = await started()
		const root = randomUUID()
		const kept = remoteFile(root, "kept.txt")
		const skipped = remoteFile(root, "con")

		transfers.staged.set(root, [{ path: "kept.txt", file: kept }])

		const item = markDir(offline, [kept, skipped], root)

		expect(await settled(item.id)).toEqual({ outcome: "done" })
		expect(transfers.of("downloadFileToPath").map(call => (call.args[0] as { inner: [File] }).inner[0].uuid)).toEqual([skipped.uuid])
		expect(stored(skipped.uuid)).toBe(transfers.contents.get(skipped.uuid))
	})

	test("a directory with entries the listing could not read settles completedWithErrors and stays ready", async () => {
		const offline = await started()
		const root = randomUUID()
		const file = remoteFile(root, "one.txt")

		sync.held.add("listDirRecursiveWithPaths")

		const item = markDir(offline, [file], root)

		await until(() => sync.of("listDirRecursiveWithPaths").length === 1)

		const listing = sync.of("listDirRecursiveWithPaths")[0]
		const errors = listing?.args[2] as { onErrors(errors: unknown[]): void }

		errors.onErrors([sdkError(fakeSdk.ErrorKind.Server)])
		listing?.resolve()

		expect(await settled(item.id)).toEqual({ outcome: "completedWithErrors" })
		expect(offline.items()).toMatchObject([{ uuid: root, state: "ready", error: null, files: 1, storedFiles: 1 }])
		expect(stored(file.uuid)).toBe("content of one.txt")
	})

	test("a directory with a listed file whose metadata did not decode settles completedWithErrors", async () => {
		const offline = await started()
		const root = randomUUID()
		const file = remoteFile(root, "one.txt")
		const item = markDir(offline, [file, napiFile(randomUUID(), { parent: root, undecryptable: true })], root)

		expect(await settled(item.id)).toEqual({ outcome: "completedWithErrors" })
		expect(offline.items()).toMatchObject([{ uuid: root, state: "ready", error: null, files: 1, storedFiles: 1 }])
	})

	test("a directory with a file that failed settles completedWithErrors with the item's error", async () => {
		const offline = await started()
		const root = randomUUID()
		const kept = remoteFile(root, "kept.txt")
		const failing = remoteFile(root, "failing.txt")

		transfers.staged.set(root, [{ path: "kept.txt", file: kept }])
		transfers.held.add("downloadFileToPath")

		const item = markDir(offline, [kept, failing], root)

		await until(() => transfers.of("downloadFileToPath").length === 1)
		transfers.of("downloadFileToPath")[0]?.reject(sdkError(fakeSdk.ErrorKind.Server))

		const { outcome, error } = await settled(item.id)

		expect(outcome).toBe("completedWithErrors")
		expect(error).toBeDefined()
		expect(offline.items()).toMatchObject([{ uuid: root, state: "error", error, storedFiles: 1 }])
	})

	test("a staged file whose size differs from the listing is downloaded by uuid", async () => {
		const offline = await started()
		const root = randomUUID()
		const file = remoteFile(root, "a.txt", "12345")

		transfers.staged.set(root, [{ path: "a.txt", file, content: "123" }])

		const item = markDir(offline, [file], root)

		expect(await settled(item.id)).toEqual({ outcome: "done" })
		expect(transfers.of("downloadFileToPath")).toHaveLength(1)
		expect(stored(file.uuid)).toBe("12345")
	})

	test("a full disk fails only its item after one download", async () => {
		const offline = await started()
		const root = randomUUID()
		const files = [remoteFile(root, "a.txt"), remoteFile(root, "b.txt")]

		transfers.staged.set(root, [])
		transfers.downloadErrors.set(root, [
			{
				error: sdkErrorValue(fakeSdk.ErrorKind.Io, "No space left on device (os error 28)"),
				path: path.join(dir, "x"),
				item: { tag: "File", inner: [files[0] as File] }
			}
		])

		const full = markDir(offline, files, root)
		const other = markFile(offline)

		expect(await settled(full.id)).toMatchObject({ outcome: "error", error: { code: "localFull" } })
		expect(await settled(other.item.id)).toEqual({ outcome: "done" })
		expect(transfers.of("downloadDirRecursively")).toHaveLength(1)
		// Only the other item's file.
		expect(transfers.of("downloadFileToPath")).toHaveLength(1)
		expect(filesOnDisk().filter(name => name.endsWith(".part"))).toEqual([])

		const items = offline.items()

		expect(items.find(entry => entry.uuid === root)).toMatchObject({ state: "error", error: { code: "localFull" } })
		expect(items.find(entry => entry.uuid === other.uuid)).toMatchObject({ state: "ready", error: null })
		expect(fs.existsSync(path.join(offlineStagingDir(dir), full.id))).toBe(false)
	})

	test("a mark interrupted by the network finishes after resume", async () => {
		const offline = await started()
		const root = randomUUID()
		const files = [remoteFile(root, "a.txt")]

		sync.fail("listDirRecursiveWithPaths", sdkError(fakeSdk.ErrorKind.Reqwest, "offline"))

		const item = markDir(offline, files, root)

		await until(() => sync.of("listDirRecursiveWithPaths").length === 1)
		await new Promise(resolve => setTimeout(resolve, 50))
		expect(settledOf(item.id)).toBeUndefined()
		expect(offline.items()).toMatchObject([{ uuid: root, state: "downloading", error: null }])
		expect(transfers.calls).toHaveLength(0)

		offline.resume()

		expect(await settled(item.id)).toEqual({ outcome: "done" })
		expect(sync.of("listDirRecursiveWithPaths")).toHaveLength(2)
		expect(stored(files[0]?.uuid ?? "")).toBe(transfers.contents.get(files[0]?.uuid ?? ""))
		expect(offline.items()).toMatchObject([{ uuid: root, state: "ready" }])
	})

	test("a mark that fails on the network is tried once", async () => {
		const offline = await started()

		transfers.fail("downloadFileToPath", sdkError(fakeSdk.ErrorKind.Reqwest, "offline"))

		const { item } = markFile(offline)

		await until(() => transfers.of("downloadFileToPath").length === 1)
		await new Promise(resolve => setTimeout(resolve, 50))

		expect(transfers.of("downloadFileToPath")).toHaveLength(1)
		expect(settledOf(item.id)).toBeUndefined()
	})

	test("a mark resumes a parked queue: the parked pass runs again, then the mark", async () => {
		const offline = await started()
		const root = randomUUID()
		const files = [remoteFile(root, "a.txt")]

		sync.fail("listDirRecursiveWithPaths", sdkError(fakeSdk.ErrorKind.Reqwest, "offline"))

		const parked = markDir(offline, files, root)

		await until(() => sync.of("listDirRecursiveWithPaths").length === 1)
		await new Promise(resolve => setTimeout(resolve, 50))
		expect(settledOf(parked.id)).toBeUndefined()

		const { item } = markFile(offline, "b.txt")

		expect(await settled(parked.id)).toEqual({ outcome: "done" })
		expect(await settled(item.id)).toEqual({ outcome: "done" })
	})

	test("marks run one at a time", async () => {
		const offline = await started()

		transfers.held.add("downloadFileToPath")

		const first = markFile(offline, "a.txt")
		const second = markFile(offline, "b.txt")

		await until(() => transfers.of("downloadFileToPath").length === 1)
		await new Promise(resolve => setTimeout(resolve, 50))
		expect(transfers.of("downloadFileToPath")).toHaveLength(1)

		transfers.of("downloadFileToPath")[0]?.resolve()
		expect(await settled(first.item.id)).toEqual({ outcome: "done" })
		await until(() => transfers.of("downloadFileToPath").length === 2)
		transfers.of("downloadFileToPath")[1]?.resolve()
		expect(await settled(second.item.id)).toEqual({ outcome: "done" })
	})

	test("marking an item already offline settles its row done without a request", async () => {
		const offline = await started()
		const { item, uuid } = markFile(offline)

		await settled(item.id)

		const again = { ...item, id: randomUUID() }

		offline.mark([again])
		expect(await settled(again.id)).toEqual({ outcome: "done" })
		expect(transfers.calls).toHaveLength(1)
		expect(offline.items().map(entry => entry.uuid)).toEqual([uuid])
	})

	test("marking an ancestor of a marked item absorbs it without downloading it again", async () => {
		const offline = await started()
		const root = randomUUID()
		const child = remoteFile(root, "child.txt")
		const first = fileItem({ uuid: child.uuid, name: "child.txt", size: Number(child.size), parent: root })

		offline.mark([first])
		await settled(first.id)

		const parent = markDir(offline, [child], root)

		expect(await settled(parent.id)).toEqual({ outcome: "done" })
		expect(transfers.of("downloadFileToPath")).toHaveLength(1)
		expect(transfers.of("downloadDirRecursively")).toHaveLength(0)
		expect(offline.items().map(entry => entry.uuid)).toEqual([root])
		expect(offline.list(root)?.map(entry => ({ uuid: entry.uuid, root: entry.root, stored: entry.stored }))).toEqual([
			{ uuid: child.uuid, root, stored: true }
		])
		expect(stored(child.uuid)).toBe(transfers.contents.get(child.uuid))
		await until(() => offlineMessages().some(message => message.removed.roots.includes(child.uuid)))
	})

	test("files below directories whose names differ only in case are downloaded by uuid", async () => {
		const offline = await started()
		const root = randomUUID()
		const upperDir = napiDir(randomUUID(), { parent: root, name: "Docs" })
		const lowerDir = napiDir(randomUUID(), { parent: root, name: "docs" })
		const first = remoteFile(upperDir.uuid, "a.txt", "first copy")
		const second = remoteFile(lowerDir.uuid, "a.txt", "other copy")

		sync.listings.set(
			root,
			listingOf(
				[
					{ file: first, path: "Docs/a.txt" },
					{ file: second, path: "docs/a.txt" }
				],
				[upperDir, lowerDir]
			)
		)
		// Merged on the disk: the second is kept in place as a same-size file and reported as downloaded.
		transfers.staged.set(root, [
			{ path: "Docs/a.txt", file: first },
			{ path: "Docs/a.txt", file: second }
		])

		const item = dirItem(root)

		offline.mark([item])

		expect(await settled(item.id)).toEqual({ outcome: "done" })
		expect(transfers.kept).toHaveLength(1)
		expect(
			transfers
				.of("downloadFileToPath")
				.map(call => (call.args[0] as { inner: [File] }).inner[0].uuid)
				.sort()
		).toEqual([first.uuid, second.uuid].sort())
		expect(stored(first.uuid)).toBe("first copy")
		expect(stored(second.uuid)).toBe("other copy")
	})

	test("marking an ancestor finds stored copies in staging instead of downloading them again", async () => {
		const offline = await started()
		const root = randomUUID()
		const child = remoteFile(root, "child.txt", "stored before")
		const sibling = remoteFile(root, "sibling.txt")
		const first = fileItem({ uuid: child.uuid, name: "child.txt", size: Number(child.size), parent: root })

		offline.mark([first])
		await settled(first.id)

		const parent = markDir(offline, [child, sibling], root)

		expect(await settled(parent.id)).toEqual({ outcome: "done" })
		expect(transfers.of("downloadDirRecursively")).toHaveLength(1)
		expect(transfers.kept).toEqual([path.join(offlineStagingDir(dir), parent.id, "child.txt")])
		// Only the first mark's download.
		expect(transfers.of("downloadFileToPath")).toHaveLength(1)
		expect(stored(child.uuid)).toBe("stored before")
		expect(stored(sibling.uuid)).toBe(transfers.contents.get(sibling.uuid))
		expect(fs.existsSync(path.join(offlineStagingDir(dir), parent.id))).toBe(false)
		expect(offline.list(root)?.every(entry => entry.stored && entry.root === root)).toBe(true)
	})

	test("what the directory download reports at a linked copy's path is never stored under another uuid", async () => {
		const offline = await started()
		const root = randomUUID()
		const stored1 = remoteFile(root, "A.txt", "bytes of A")
		const other = remoteFile(root, "P.txt", "bytes of P")
		const first = fileItem({ uuid: stored1.uuid, name: "A.txt", size: Number(stored1.size), parent: root })

		offline.mark([first])
		await settled(first.id)

		// The tree changed before the SDK listed it: P now sits at A's path, same size, and the linked copy is kept.
		transfers.staged.set(root, [{ path: "A.txt", file: other }])

		const parent = markDir(offline, [stored1, other], root)

		expect(await settled(parent.id)).toEqual({ outcome: "done" })
		expect(transfers.kept).toEqual([path.join(offlineStagingDir(dir), parent.id, "A.txt")])
		expect(transfers.of("downloadFileToPath").map(call => (call.args[0] as { inner: [File] }).inner[0].uuid)).toEqual([
			stored1.uuid,
			other.uuid
		])
		expect(stored(other.uuid)).toBe("bytes of P")
		expect(stored(stored1.uuid)).toBe("bytes of A")
	})

	test("a staged file reported outside its staging directory is downloaded by uuid", async () => {
		const offline = await started()
		const root = randomUUID()
		const file = remoteFile(root, "a.txt")

		transfers.staged.set(root, [{ path: "../escaped.txt", file }])

		const item = markDir(offline, [file], root)

		expect(await settled(item.id)).toEqual({ outcome: "done" })
		expect(transfers.of("downloadFileToPath").map(call => (call.args[0] as { inner: [File] }).inner[0].uuid)).toEqual([file.uuid])
		expect(stored(file.uuid)).toBe(transfers.contents.get(file.uuid))
	})

	test("a download that wrote its part file and then failed leaves no part and no copy", async () => {
		const offline = await started()
		const uuid = randomUUID()

		transfers.contents.set(uuid, "hello")
		transfers.failAfterWrite.set(uuid, sdkError(fakeSdk.ErrorKind.Server, "failed"))

		const item = fileItem({ uuid, name: "a.txt", size: 5 })

		offline.mark([item])

		expect(await settled(item.id)).toMatchObject({ outcome: "error", error: { code: "unknown" } })
		expect(filesOnDisk()).toEqual([])
		expect(offline.items()).toMatchObject([{ uuid, state: "error" }])
	})

	test("a download of the wrong size is not stored", async () => {
		const offline = await started()
		const uuid = randomUUID()

		transfers.contents.set(uuid, "abc")

		const item = fileItem({ uuid, name: "a.txt", size: 5 })

		offline.mark([item])

		expect(await settled(item.id)).toMatchObject({ outcome: "error", error: { code: "unknown", message: "size mismatch" } })
		expect(filesOnDisk()).toEqual([])
	})

	test("staging goes when a staged download ends offline", async () => {
		const offline = await started()
		const root = randomUUID()
		const files = [remoteFile(root, "a.txt")]

		transfers.staged.set(root, [])
		transfers.downloadErrors.set(root, [
			{
				error: sdkErrorValue(fakeSdk.ErrorKind.Reqwest, "offline"),
				path: path.join(dir, "x"),
				item: { tag: "File", inner: [files[0] as File] }
			}
		])

		const item = markDir(offline, files, root)

		await until(() => transfers.of("downloadDirRecursively").length === 1)
		await new Promise(resolve => setTimeout(resolve, 50))
		expect(settledOf(item.id)).toBeUndefined()
		expect(fs.existsSync(path.join(offlineStagingDir(dir), item.id))).toBe(false)
		expect(offline.items()).toMatchObject([{ uuid: root, state: "downloading", error: null }])

		offline.resume()

		expect(await settled(item.id)).toEqual({ outcome: "done" })
		expect(stored(files[0]?.uuid ?? "")).toBe(transfers.contents.get(files[0]?.uuid ?? ""))
	})
})

describe("cancel and unmark", () => {
	test("cancelling a queued mark before it runs settles cancelled and inserts nothing", async () => {
		const offline = await started()

		transfers.held.add("downloadFileToPath")

		const first = markFile(offline, "a.txt")
		const queued = markFile(offline, "b.txt")

		await until(() => transfers.of("downloadFileToPath").length === 1)
		offline.cancel([queued.item.id])
		expect(await settled(queued.item.id)).toEqual({ outcome: "cancelled" })

		transfers.of("downloadFileToPath")[0]?.resolve()
		await settled(first.item.id)
		await new Promise(resolve => setTimeout(resolve, 50))
		expect(transfers.of("downloadFileToPath")).toHaveLength(1)
		expect(offline.items().map(entry => entry.uuid)).toEqual([first.uuid])
	})

	test("cancelling a running mark aborts the download, removes the item and settles cancelled", async () => {
		const offline = await started()

		transfers.held.add("downloadFileToPath")

		const { item, uuid } = markFile(offline)

		await until(() => transfers.of("downloadFileToPath").length === 1)

		const call = transfers.of("downloadFileToPath")[0]
		const future = call?.args[3] as { abortSignal: { aborted(): boolean } }

		offline.cancel([item.id])
		await until(() => future.abortSignal.aborted())
		call?.reject(sdkError(fakeSdk.ErrorKind.Cancelled, "cancelled"))

		expect(await settled(item.id)).toEqual({ outcome: "cancelled" })
		expect(offline.items()).toEqual([])
		expect(stored(uuid)).toBeNull()
		expect(filesOnDisk()).toEqual([])
	})

	test("a cancel whose unmark fails still settles the row, with the failure", async () => {
		let failRm = false
		const offline = engine({
			...fsp,
			rm: (target, options) =>
				failRm && String(target).includes(`${path.sep}files${path.sep}`)
					? Promise.reject(Object.assign(new Error("denied"), { code: "EACCES" }))
					: fsp.rm(target, options)
		})

		await offline.start()
		transfers.held.add("downloadFileToPath")

		const { item } = markFile(offline)

		await until(() => transfers.of("downloadFileToPath").length === 1)
		failRm = true
		offline.cancel([item.id])
		transfers.of("downloadFileToPath")[0]?.reject(sdkError(fakeSdk.ErrorKind.Cancelled, "cancelled"))

		expect(await settled(item.id)).toMatchObject({ outcome: "error" })
	})

	test("a store that does not exist posts an empty snapshot and status at start", async () => {
		await started()
		await until(() => offlineMessages().length > 0)

		expect(offlineMessages()).toEqual([
			{
				t: "offline",
				snapshot: true,
				final: true,
				rows: true,
				status: { items: 0, errors: 0, totalBytes: 0, syncing: false },
				added: { files: [], directories: [], roots: [] },
				removed: { files: [], directories: [], roots: [] }
			}
		])
		expect(fs.existsSync(path.join(dir, "offline.db"))).toBe(false)
	})

	test("unmark removes entries and files and posts the removed uuids", async () => {
		const offline = await started()
		const root = randomUUID()
		const sub = napiDir(randomUUID(), { parent: root, name: "sub" })
		const top = remoteFile(root, "top.txt")
		const deep = remoteFile(sub.uuid, "deep.txt")

		sync.listings.set(root, listingOf([top, { file: deep, path: "sub/deep.txt" }], [sub]))

		const item = dirItem(root)

		offline.mark([item])
		await settled(item.id)
		await offline.unmark([root])

		expect(offline.items()).toEqual([])
		expect(offline.list(root)).toBeNull()
		expect(filesOnDisk()).toEqual([])
		await until(() => offlineMessages().some(message => message.removed.roots.includes(root)))

		const removed = offlineMessages().find(message => message.removed.roots.includes(root))

		expect(removed?.removed.files.sort()).toEqual([top.uuid, deep.uuid].sort())
		expect(removed?.removed.directories.sort()).toEqual([root, sub.uuid].sort())
	})

	test("an unmark right after a mark finished posts the removal of what the mark posted at its start", async () => {
		const offline = await started()
		const root = randomUUID()

		transfers.held.add("downloadDirRecursively")

		const item = markDir(offline, [remoteFile(root, "one.txt")], root)

		await until(() => offlineMessages().some(message => message.added.roots.includes(root)))
		await until(() => transfers.of("downloadDirRecursively").length === 1)
		transfers.of("downloadDirRecursively")[0]?.resolve()
		await until(() => offline.items()[0]?.state === "ready")
		await offline.unmark([root])
		await settled(item.id)
		await until(() => offlineMessages().some(message => message.removed.roots.includes(root)))

		const held = new Set<string>()

		for (const message of offlineMessages()) {
			for (const uuid of [...message.removed.roots, ...message.removed.directories]) {
				held.delete(uuid)
			}

			for (const uuid of [...message.added.roots, ...message.added.directories]) {
				held.add(uuid)
			}
		}

		expect([...held]).toEqual([])
	})

	test("unmark removes each copy with one rm", async () => {
		const removals: string[] = []
		const offline = engine({
			...fsp,
			rm: (target, options) => {
				removals.push(String(target))

				return fsp.rm(target, options)
			}
		})

		await offline.start()

		const root = randomUUID()
		const files = [remoteFile(root, "a.txt"), remoteFile(root, "b.txt"), remoteFile(root, "c.txt")]
		const item = markDir(offline, files, root)

		await settled(item.id)
		removals.length = 0
		await offline.unmark([root])

		expect(removals.sort()).toEqual(files.map(file => offlineFilePath(dir, file.uuid)).sort())
		expect(filesOnDisk()).toEqual([])
	})

	test("removeAll empties the store", async () => {
		const offline = await started()
		const root = randomUUID()
		const dirMark = markDir(offline, [remoteFile(root, "a.txt")], root)
		const fileMark = markFile(offline)

		await settled(dirMark.id)
		await settled(fileMark.item.id)
		fs.mkdirSync(path.join(offlineStagingDir(dir), "left"), { recursive: true })
		await offline.removeAll()

		expect(offline.items()).toEqual([])
		expect(filesOnDisk()).toEqual([])
		expect(fs.existsSync(offlineStagingDir(dir))).toBe(false)
	})

	// An rm that fails for one copy (EPERM: a scanner holding it on Windows).
	function failingRm(blocked: () => string | null): typeof fsp {
		return {
			...fsp,
			rm: (target, options) =>
				String(target) === blocked()
					? Promise.reject(Object.assign(new Error("operation not permitted"), { code: "EPERM" }))
					: fsp.rm(target, options)
		}
	}

	test("an unmark whose rm fails for one copy removes the others, posts every uuid and logs the failure", async () => {
		let blocked: string | null = null
		const offline = engine(failingRm(() => blocked))

		await offline.start()

		const root = randomUUID()
		const files = [remoteFile(root, "a.txt"), remoteFile(root, "b.txt"), remoteFile(root, "c.txt")]
		const item = markDir(offline, files, root)

		await settled(item.id)
		blocked = offlineFilePath(dir, files[1]?.uuid ?? "")
		await offline.unmark([root])

		expect(offline.items()).toEqual([])
		expect(filesOnDisk()).toEqual([files[1]?.uuid])
		await until(() => offlineMessages().some(message => message.removed.roots.includes(root)))
		expect(
			offlineMessages()
				.flatMap(message => message.removed.files)
				.sort()
		).toEqual(files.map(file => file.uuid).sort())
		expect(warnings.some(message => message.includes("unmark failed"))).toBe(true)
	})

	test("removeAll empties staging even when a copy's rm fails", async () => {
		let blocked: string | null = null
		const offline = engine(failingRm(() => blocked))

		await offline.start()

		const root = randomUUID()
		const files = [remoteFile(root, "a.txt"), remoteFile(root, "b.txt")]
		const item = markDir(offline, files, root)

		await settled(item.id)
		fs.mkdirSync(path.join(offlineStagingDir(dir), "left"), { recursive: true })
		blocked = offlineFilePath(dir, files[0]?.uuid ?? "")
		await offline.removeAll()

		expect(offline.items()).toEqual([])
		expect(fs.existsSync(offlineStagingDir(dir))).toBe(false)
		expect(filesOnDisk()).toEqual([files[0]?.uuid])
	})
})

describe("reads", () => {
	test("list answers a directory's children from SQLite and null for an unknown uuid", async () => {
		const offline = await started()
		const root = randomUUID()
		const sub = napiDir(randomUUID(), { parent: root, name: "sub" })
		const top = remoteFile(root, "top.txt")
		const deep = remoteFile(sub.uuid, "deep.txt")

		sync.listings.set(root, listingOf([top, { file: deep, path: "sub/deep.txt" }], [sub]))

		const item = dirItem(root, "Root")

		offline.mark([item])
		await settled(item.id)

		const calls = sync.calls.length + transfers.calls.length

		expect(
			offline
				.list(root)
				?.map(entry => ({ name: entry.name, kind: entry.kind, path: entry.path, stored: entry.stored }))
				.sort((a, b) => a.name.localeCompare(b.name))
		).toEqual([
			{ name: "sub", kind: "directory", path: "sub", stored: true },
			{ name: "top.txt", kind: "file", path: "top.txt", stored: true }
		])
		expect(offline.list(sub.uuid)?.map(entry => entry.path)).toEqual(["sub/deep.txt"])
		expect(offline.list(randomUUID())).toBeNull()
		expect(offline.list(top.uuid)).toBeNull()
		expect(sync.calls.length + transfers.calls.length).toBe(calls)
	})

	test("a pre-1970 time and an over-long name reach main as a valid listing", async () => {
		const offline = await started()
		const root = randomUUID()
		const name = `${"n".repeat(5_000)}.txt`
		const old = remoteFile(root, "old.txt")
		const long = remoteFile(root, name)
		const sub = napiDir(randomUUID(), { parent: root, name: "sub" })

		for (const file of [old, long]) {
			if (file.meta.tag === "Decoded") {
				file.meta.inner[0].modified = -86_400_000n
				file.meta.inner[0].created = 2n ** 63n - 1n
			}
		}

		sub.timestamp = -1n
		sync.listings.set(root, listingOf([old, { file: long, path: "long.txt" }], [sub]))

		const item = dirItem(root, "Root")

		offline.mark([item])
		await settled(item.id)

		const entries = offline.list(root) ?? []
		const reply = OFFLINE_OPS.offlineList.result({ entries })

		expect(reply).not.toBeInstanceOf(type.errors)
		expect(entries).toHaveLength(3)
		expect(entries.find(entry => entry.uuid === old.uuid)).toMatchObject({ lastModified: null, created: null })
		expect(entries.find(entry => entry.uuid === long.uuid)?.name).toHaveLength(TEXT_MAX)
		expect(entries.find(entry => entry.uuid === sub.uuid)?.timestamp).toBe(0)
		// The store keeps the whole name, so search still finds it by its end.
		expect(offline.search("n.txt", 10, null).map(entry => entry.uuid)).toEqual([long.uuid])
		expect(OFFLINE_OPS.offlineItems.result({ items: offline.items() })).not.toBeInstanceOf(type.errors)
	})

	test("search matches an NFC-lowercased substring and honours the limit", async () => {
		const offline = await started()
		const root = randomUUID()
		const files = [remoteFile(root, "Ärger.txt"), remoteFile(root, "ÄRGERLICH.md"), remoteFile(root, "other.txt")]
		const item = markDir(offline, files, root)

		await settled(item.id)

		// NFD query, upper case.
		expect(new Set(offline.search("A\u0308RGER", 10, null).map(entry => entry.name))).toEqual(
			new Set(["\u00c4rger.txt", "\u00c4RGERLICH.md"])
		)
		expect(offline.search("ärger", 1, null)).toHaveLength(1)
		expect(offline.search("missing", 10, null)).toEqual([])
	})

	test("items reports size, files, storedFiles and a file item's stableUuid (null for directories)", async () => {
		const offline = await started()
		const root = randomUUID()
		const files = [remoteFile(root, "a.txt", "12345"), remoteFile(root, "b.txt", "123")]
		const dirMark = markDir(offline, files, root)
		const fileUuid = randomUUID()

		transfers.contents.set(fileUuid, "1234567")

		const fileMark = fileItem({ uuid: fileUuid, name: "f.txt", size: 7, stableUuid: "stable-1" })

		offline.mark([fileMark])
		await settled(dirMark.id)
		await settled(fileMark.id)

		const items = offline.items()

		expect(items.find(entry => entry.uuid === root)).toMatchObject({
			kind: "directory",
			scope: "own",
			state: "ready",
			size: 8,
			files: 2,
			storedFiles: 2,
			stableUuid: null,
			markedAt: 1_000
		})
		expect(items.find(entry => entry.uuid === fileUuid)).toMatchObject({
			kind: "file",
			scope: "own",
			parentUuid: REMOTE_ROOT,
			size: 7,
			files: 1,
			storedFiles: 1,
			stableUuid: "stable-1"
		})
	})

	test("a marked own file stores its stableUuid; a file inside a shared directory stores null", async () => {
		const offline = await started()
		const own = markFile(offline)
		const sharedParent = randomUUID()
		const sharedUuid = randomUUID()

		transfers.contents.set(sharedUuid, "shared")

		const shared = fileItem(
			{ uuid: sharedUuid, name: "s.txt", size: 6, parent: sharedParent, stableUuid: null },
			wasmRef("AnyDirWithContext.Shared.Dir", wasmSharedDir(sharedParent))
		)

		offline.mark([shared])
		await settled(own.item.id)
		expect(await settled(shared.id)).toEqual({ outcome: "done" })

		const items = offline.items()

		expect(items.find(entry => entry.uuid === own.uuid)?.stableUuid).toBe(`s-${own.uuid}`)
		expect(items.find(entry => entry.uuid === sharedUuid)).toMatchObject({
			scope: "shared",
			parentUuid: sharedParent,
			stableUuid: null
		})
		expect(offline.search("s.txt", 10, null)[0]?.stableUuid).toBeNull()
		expect(stored(sharedUuid)).toBe("shared")
	})
})

describe("values other clients made", () => {
	test("an off-spec uuid and a 2^60 size in a shared tree never make main refuse a message, across a restart", async () => {
		const first = await started()
		const root = randomUUID()
		// Version and variant digits RFC 4122 does not know; the SDK accepts any 128 bits.
		const offSpec = napiFile("0123abcd-0000-0000-0000-00000000000f", { parent: root, name: "odd.txt", size: 5 })
		const huge = napiFile(randomUUID(), { parent: root, name: "huge.bin", size: 2 ** 60 })
		const valid = (): boolean => posts.every(message => message.t !== "offline" || !(fromNativeSchema(message) instanceof type.errors))

		transfers.contents.set(offSpec.uuid, "hello")
		transfers.contents.set(huge.uuid, "x")
		sync.listings.set(root, listingOf([offSpec, huge]))

		const item: MarkItem = {
			id: randomUUID(),
			uuid: root,
			kind: "directory",
			ref: wasmRef("AnyDirWithContext.Shared.Dir", wasmSharedDir(root, { name: "Shared" })),
			name: "Shared",
			size: 0,
			parent: null
		}

		first.mark([item])
		await settled(item.id)
		await until(() => offlineMessages().some(message => message.added.files.includes(offSpec.uuid)))

		expect(valid()).toBe(true)
		expect(OFFLINE_OPS.offlineList.result({ entries: first.list(root) ?? [] })).not.toBeInstanceOf(type.errors)
		expect(
			first
				.list(root)
				?.map(entry => entry.uuid)
				.sort()
		).toEqual([offSpec.uuid, huge.uuid].sort())
		expect(OFFLINE_OPS.offlineItems.result({ items: first.items() })).not.toBeInstanceOf(type.errors)
		expect(stored(offSpec.uuid)).toBe("hello")

		await first.close()
		posts = []

		const second = await started()

		await until(() => offlineMessages().some(message => message.snapshot && message.final))

		expect(valid()).toBe(true)
		expect(offlineMessages().find(message => message.snapshot)?.added.files).toContain(offSpec.uuid)
		expect(OFFLINE_OPS.offlineList.result({ entries: second.list(root) ?? [] })).not.toBeInstanceOf(type.errors)
	})
})

describe("lifecycle", () => {
	test("start sweeps part files, SDK temps, staging and unnamed copies", async () => {
		const first = await started()
		const { item, uuid: kept } = markFile(first)

		await settled(item.id)
		await first.close()

		const a = randomUUID()
		const orphan = randomUUID()

		fs.writeFileSync(offlinePartPath(dir, a), "part")
		fs.writeFileSync(path.join(offlineFilesDir(dir), `${a}.filendl`), "temp")
		fs.writeFileSync(offlineFilePath(dir, orphan), "orphan")
		fs.mkdirSync(path.join(offlineStagingDir(dir), "x"), { recursive: true })
		fs.writeFileSync(path.join(offlineStagingDir(dir), "x", "y"), "staged")

		await started()

		expect(filesOnDisk()).toEqual([kept])
		expect(fs.existsSync(offlineStagingDir(dir))).toBe(false)
	})

	test("start queues an item left downloading by a crash and completes it", async () => {
		const first = await started()
		const root = randomUUID()
		const files = [remoteFile(root, "a.txt"), remoteFile(root, "b.txt")]

		sync.fail("listDirRecursiveWithPaths", sdkError(fakeSdk.ErrorKind.Reqwest, "offline"))
		markDir(first, files, root)
		await until(() => sync.of("listDirRecursiveWithPaths").length === 1)
		await first.close()

		posts = []

		const second = await started()

		await until(() => second.items()[0]?.state === "ready")
		expect(second.items()[0]).toMatchObject({ uuid: root, files: 2, storedFiles: 2 })

		for (const file of files) {
			expect(stored(file.uuid)).toBe(transfers.contents.get(file.uuid))
		}

		await until(() => offlineMessages().some(message => message.snapshot))

		const snapshot = offlineMessages().find(message => message.snapshot)

		expect(snapshot?.added.roots).toEqual([root])
		expect(snapshot?.final).toBe(true)
	})

	test("a copy committed before a crash is taken without downloading it again", async () => {
		const first = await started()
		const root = randomUUID()
		const file = remoteFile(root, "a.txt", "committed")

		// Listed and recorded, then the staged download went offline.
		transfers.staged.set(root, [])
		transfers.downloadErrors.set(root, [
			{ error: sdkErrorValue(fakeSdk.ErrorKind.Reqwest, "offline"), path: path.join(dir, "x"), item: { tag: "File", inner: [file] } }
		])
		markDir(first, [file], root)
		await until(() => transfers.of("downloadDirRecursively").length === 1)
		await new Promise(resolve => setTimeout(resolve, 50))
		await first.close()
		// The rename landed; marking it present did not.
		fs.writeFileSync(offlineFilePath(dir, file.uuid), "committed")

		const second = await started()

		await until(() => second.items()[0]?.state === "ready")
		expect(second.items()[0]).toMatchObject({ uuid: root, files: 1, storedFiles: 1 })
		expect(sync.of("listDirRecursiveWithPaths")).toHaveLength(2)
		expect(transfers.of("downloadFileToPath")).toHaveLength(0)
		expect(stored(file.uuid)).toBe("committed")
	})

	test("start opens nothing when no database exists and posts only an empty snapshot", async () => {
		await started()
		await new Promise(resolve => setTimeout(resolve, 350))

		expect(fs.existsSync(offlineDbPath(dir))).toBe(false)
		// Only the empty snapshot main's demand needs.
		expect(posts.map(message => message.t)).toEqual(["offline"])
		expect(sync.calls).toEqual([])
		expect(transfers.calls).toEqual([])
	})

	test("a newer store schema makes offline unavailable without touching the store", async () => {
		const db = new DatabaseSync(offlineDbPath(dir))

		db.exec("PRAGMA user_version = 99")
		db.close()
		fs.mkdirSync(offlineFilesDir(dir))
		fs.writeFileSync(offlineFilePath(dir, "kept"), "kept")

		const before = fs.readFileSync(offlineDbPath(dir))
		const offline = await started()

		expect(() => offline.items()).toThrow(expect.objectContaining({ code: "hostUnavailable" }))

		const item = fileItem({ uuid: randomUUID(), name: "a.txt", size: 1 })

		offline.mark([item])
		expect(await settled(item.id)).toMatchObject({ outcome: "error", error: { code: "hostUnavailable" } })
		expect(filesOnDisk()).toEqual(["kept"])
		expect(fs.readFileSync(offlineDbPath(dir))).toEqual(before)
		expect(transfers.calls).toEqual([])
	})

	test("close during a mark aborts it and closes the store", async () => {
		const offline = await started()
		const root = randomUUID()

		sync.held.add("listDirRecursiveWithPaths")

		const item = markDir(offline, [remoteFile(root, "a.txt")], root)

		await until(() => sync.of("listDirRecursiveWithPaths").length === 1)

		const signal = (sync.of("listDirRecursiveWithPaths")[0]?.args[3] as { signal: AbortSignal }).signal

		await offline.close()

		expect(signal.aborted).toBe(true)
		expect(settledOf(item.id)).toBeUndefined()
		expect(transfers.calls).toEqual([])
		// The store is closed: a second connection can take an exclusive lock.
		const probe = new DatabaseSync(offlineDbPath(dir))

		probe.exec("BEGIN EXCLUSIVE; COMMIT")
		probe.close()
	})

	test("an Unauthenticated failure reports the session revoked", async () => {
		const offline = await started()

		transfers.fail("downloadFileToPath", sdkError(fakeSdk.ErrorKind.Unauthenticated, "revoked"))

		const { item } = markFile(offline)

		expect(await settled(item.id)).toMatchObject({ outcome: "error", error: { code: "unauthenticated" } })
		expect(onAuthFailed).toHaveBeenCalledTimes(1)
	})
})

describe("feed", () => {
	test("feed: a round says whether rows changed; a status change alone does not", () => {
		vi.useFakeTimers()

		try {
			const messages: FromNative[] = []
			const feed = createOfflineFeed(message => messages.push(message), 250)
			const status = { items: 1, errors: 0, totalBytes: 10, syncing: false }
			const rounds = (): [boolean, boolean][] => {
				const posted = messages.flatMap(message =>
					message.t === "offline" ? [[message.snapshot, message.rows] as [boolean, boolean]] : []
				)

				messages.length = 0

				return posted
			}

			feed.status(status)
			vi.advanceTimersByTime(250)
			expect(rounds()).toEqual([[false, false]])

			feed.status({ ...status, syncing: true })
			vi.advanceTimersByTime(250)
			expect(rounds()).toEqual([[false, false]])

			// A rename: no uuid set changes.
			feed.touched()
			vi.advanceTimersByTime(250)
			expect(rounds()).toEqual([[false, true]])

			feed.added({ files: ["a"] })
			vi.advanceTimersByTime(250)
			expect(rounds()).toEqual([[false, true]])

			// Removed, then stored again within one round: the sets are as before, the row may not be.
			feed.removed({ files: ["a"] })
			feed.added({ files: ["a"] })
			vi.advanceTimersByTime(250)
			expect(rounds()).toEqual([[false, true]])

			// Rows touched before a snapshot are part of it.
			feed.touched()
			feed.snapshot({ files: ["a"], directories: [], roots: ["a"] })
			vi.advanceTimersByTime(250)
			expect(rounds()).toEqual([[true, true]])
			feed.stop()
		} finally {
			vi.useRealTimers()
		}
	})

	test("feed: one final offline message per round, at most 20 000 uuids each", () => {
		vi.useFakeTimers()

		try {
			const messages: FromNative[] = []
			const feed = createOfflineFeed(message => messages.push(message), 250)
			const status = { items: 1, errors: 0, totalBytes: 10, syncing: false }
			const uuids = (count: number, prefix: string) => Array.from({ length: count }, (_, i) => `${prefix}-${String(i)}`)

			feed.status(status)
			feed.snapshot({ files: uuids(25_000, "f"), directories: uuids(10, "d"), roots: ["r"] })
			vi.advanceTimersByTime(250)

			const snapshot = messages.filter((message): message is NativeOfflineMessage => message.t === "offline")

			expect(snapshot.map(message => [message.snapshot, message.final, message.rows])).toEqual([
				[true, false, true],
				[true, true, true]
			])
			expect(
				snapshot.every(
					message => message.removed.files.length + message.removed.directories.length + message.removed.roots.length === 0
				)
			).toBe(true)
			expect(snapshot.reduce((sum, message) => sum + message.added.files.length, 0)).toBe(25_000)

			for (const message of snapshot) {
				expect(message.added.files.length + message.added.directories.length + message.added.roots.length).toBeLessThanOrEqual(
					20_000
				)
			}

			messages.length = 0

			// A delta over the cap spans messages too; an add then remove of one uuid posts the removal alone.
			feed.added({ files: uuids(30_000, "g") })
			feed.removed({ files: uuids(15_000, "f") })
			feed.added({ roots: ["gone"] })
			feed.removed({ roots: ["gone"] })
			feed.progress("row", 10, 5)
			vi.advanceTimersByTime(249)
			expect(messages).toEqual([])
			vi.advanceTimersByTime(1)

			expect(messages[0]?.t).toBe("transfers")

			const delta = messages.filter((message): message is NativeOfflineMessage => message.t === "offline")

			expect(delta.map(message => [message.snapshot, message.final, message.rows])).toEqual([
				[false, false, true],
				[false, false, true],
				[false, true, true]
			])
			expect(delta.reduce((sum, message) => sum + message.added.files.length, 0)).toBe(30_000)
			expect(delta.reduce((sum, message) => sum + message.removed.files.length, 0)).toBe(15_000)
			expect(delta.flatMap(message => message.added.roots)).toEqual([])
			expect(delta.flatMap(message => message.removed.roots)).toEqual(["gone"])

			for (const message of delta) {
				const count =
					message.added.files.length +
					message.added.directories.length +
					message.added.roots.length +
					message.removed.files.length +
					message.removed.directories.length +
					message.removed.roots.length

				expect(count).toBeLessThanOrEqual(20_000)
				expect(message.status).toEqual(status)
			}

			// Idle: nothing timed.
			messages.length = 0
			vi.advanceTimersByTime(10_000)
			expect(messages).toEqual([])
			expect(vi.getTimerCount()).toBe(0)
			feed.stop()
		} finally {
			vi.useRealTimers()
		}
	})
})
