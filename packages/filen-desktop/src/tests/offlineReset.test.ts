import { randomUUID } from "node:crypto"
import fs from "node:fs"
import fsp from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { afterEach, beforeEach, expect, test, vi } from "vitest"
import type { OfflineDb, OfflineDbOpen } from "../native/offline/db.ts"
import { createOfflineEngine, type OfflineEngine } from "../native/offline/engine.ts"
import type { FromNative, NativeOfflineMessage, NativeOpArgs, NativeTransferEvent } from "../shared/nativeProtocol.ts"
import { offlineDbPath, offlineFilePath, offlineFilesDir } from "../shared/offlineLayout.ts"
import { fakeSdk, sdkError } from "./nativeFakes.ts"
import { FakeOfflineClient, offlineSdk, wasmFile, wasmRef } from "./offlineFakes.ts"

// The next items() call of an opened store throws this, once.
const fault = vi.hoisted(() => ({ next: null as unknown }))

vi.mock("../native/offline/db.ts", async importOriginal => {
	const actual = await importOriginal<typeof import("../native/offline/db.ts")>()

	return {
		...actual,
		openOfflineDb: (...args: Parameters<typeof actual.openOfflineDb>): OfflineDbOpen => {
			const opened = actual.openOfflineDb(...args)

			if (!opened.ok) {
				return opened
			}

			const db: OfflineDb = {
				...opened.db,
				items: () => {
					const error = fault.next

					if (error !== null) {
						fault.next = null

						throw error
					}

					return opened.db.items()
				}
			}

			return { ok: true, db }
		}
	}
})

type MarkItem = NativeOpArgs<"offlineMark">["items"][number]

let dir = ""
let sync: FakeOfflineClient
let transfers: FakeOfflineClient
let posts: FromNative[] = []
let offline: OfflineEngine

beforeEach(async () => {
	dir = fs.mkdtempSync(path.join(os.tmpdir(), "offline-reset-"))
	sync = new FakeOfflineClient()
	transfers = new FakeOfflineClient()
	posts = []
	fault.next = null
	offline = createOfflineEngine({
		sdk: offlineSdk,
		sync,
		transfers,
		dir,
		fs: fsp,
		post: message => posts.push(message),
		onAuthFailed: () => undefined,
		now: () => 1_000,
		log: { info: () => undefined, warn: () => undefined }
	})
	await offline.start()
})

afterEach(async () => {
	await offline.close()
	fs.rmSync(dir, { recursive: true, force: true })
})

function settledOf(id: string): Extract<NativeTransferEvent, { k: "settled" }> | undefined {
	return posts
		.flatMap(message => (message.t === "transfers" ? message.events : []))
		.find((event): event is Extract<NativeTransferEvent, { k: "settled" }> => event.k === "settled" && event.id === id)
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

function markFile(content = "hello"): { item: MarkItem; uuid: string } {
	const uuid = randomUUID()

	transfers.contents.set(uuid, content)

	const item: MarkItem = {
		id: randomUUID(),
		uuid,
		kind: "file",
		ref: wasmRef("AnyFile.File", wasmFile(uuid, { size: Buffer.byteLength(content) })),
		name: "a.txt",
		size: Buffer.byteLength(content),
		parent: null
	}

	offline.mark([item])

	return { item, uuid }
}

test("a store found corrupt after it opened is wiped, fails its open rows and opens fresh", async () => {
	const ready = markFile()

	await until(() => settledOf(ready.item.id)?.outcome === "done")
	transfers.held.add("downloadFileToPath")

	const running = markFile()

	await until(() => transfers.of("downloadFileToPath").length === 2)

	const call = transfers.of("downloadFileToPath")[1]
	const future = call?.args[3] as { abortSignal: { aborted(): boolean } }
	// Queued behind the running mark of another item.
	let unmarked = false
	const unmark = offline.unmark([ready.uuid]).then(() => {
		unmarked = true
	})

	posts = []
	fault.next = { errcode: 11, message: "database disk image is malformed" }
	expect(() => offline.items()).toThrow()

	expect(fs.existsSync(offlineDbPath(dir))).toBe(false)
	expect(fs.existsSync(offlineFilesDir(dir))).toBe(false)
	expect(future.abortSignal.aborted()).toBe(true)
	await unmark
	expect(unmarked).toBe(true)
	call?.reject(sdkError(fakeSdk.ErrorKind.Cancelled, "cancelled"))
	await until(() => settledOf(running.item.id) !== undefined)
	expect(settledOf(running.item.id)).toMatchObject({ outcome: "error", error: { code: "unknown" } })
	await until(() => posts.some(message => message.t === "offline" && message.snapshot))

	const snapshot = posts.find((message): message is NativeOfflineMessage => message.t === "offline" && message.snapshot)

	expect(snapshot?.added).toEqual({ files: [], directories: [], roots: [] })
	expect(offline.items()).toEqual([])

	// The next mark opens a fresh store.
	transfers.held.delete("downloadFileToPath")

	const next = markFile("fresh")

	await until(() => settledOf(next.item.id)?.outcome === "done")
	expect(offline.items().map(item => item.uuid)).toEqual([next.uuid])
	expect(fs.readFileSync(offlineFilePath(dir, next.uuid), "utf8")).toBe("fresh")
})

test("an error that is not corruption wipes nothing", async () => {
	const { item, uuid } = markFile()

	await until(() => settledOf(item.id)?.outcome === "done")
	fault.next = { errcode: 5, message: "database is locked" }
	expect(() => offline.items()).toThrow()

	expect(fs.existsSync(offlineDbPath(dir))).toBe(true)
	expect(fs.readFileSync(offlineFilePath(dir, uuid), "utf8")).toBe("hello")
	expect(offline.items().map(entry => entry.uuid)).toEqual([uuid])
})
