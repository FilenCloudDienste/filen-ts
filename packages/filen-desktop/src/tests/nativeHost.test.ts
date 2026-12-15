import { randomUUID } from "node:crypto"
import fs from "node:fs"
import fsp from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { DatabaseSync } from "node:sqlite"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { OpenedEngine } from "../native/engine.ts"
import { type HostPort, startHost } from "../native/index.ts"
import { createOfflineEngine } from "../native/offline/engine.ts"
import type { FromNative, NativeOpArgs, NativeTransferEvent } from "../shared/nativeProtocol.ts"
import { offlineDbPath, offlineFilePath } from "../shared/offlineLayout.ts"
import { FakeTransferClient, fakeEngine, fakeSdk, sdkError, FILES_AT_ONCE, SPEED } from "./nativeFakes.ts"
import { FakeOfflineClient, listingOf, napiDir, napiFile, offlineSdk, wasmDir, wasmFile, wasmRef } from "./offlineFakes.ts"

// The host's message loop (native/index.ts) on an injected port: its addon, client and engine are controlled here.
const hoisted = vi.hoisted(() => ({
	addonFails: false,
	client: null as unknown,
	transfersClient: null as unknown,
	network: (() => undefined) as (online: boolean) => void,
	open: (() => new Promise(() => undefined)) as () => Promise<unknown>
}))

vi.mock("../native/addon.ts", async () => {
	const fakes = await import("./nativeFakes.ts")

	return {
		loadAddon: () => {
			if (hoisted.addonFails) {
				throw new Error("dlopen failed")
			}

			return { ...fakes.fakeSdk, ...fakes.fakeTransferSdk, setNetworkOnline: (online: boolean) => hoisted.network(online) }
		}
	}
})
vi.mock("../native/client.ts", () => ({
	clientsFromSession: () => (hoisted.client === null ? null : { sync: hoisted.client, transfers: hoisted.transfersClient })
}))
vi.mock("../native/engine.ts", () => ({ openEngine: () => hoisted.open() }))

const SESSION = "session-blob-that-must-never-be-logged"
const TRANSFER = "0d3c6b1e-8f4a-4c2d-9b7e-5a1f3e2d4c6b"

function init(overrides: Record<string, unknown> = {}) {
	return {
		t: "init",
		addonPath: path.resolve("addon.node"),
		dir: path.resolve("user"),
		session: SESSION,
		logLevel: "Info",
		holdRemotes: [],
		macAddonPath: null,
		speed: SPEED,
		filesAtOnce: FILES_AT_ONCE,
		offlineDir: offlineDir,
		openCopiesDir: path.resolve("open-copies"),
		...overrides
	}
}

function setup() {
	const listeners: ((message: { data: unknown }) => void)[] = []
	const posts: FromNative[] = []
	const exit = vi.fn()
	const port: HostPort = {
		on: (_event, listener) => {
			listeners.push(listener)
		},
		postMessage: message => {
			posts.push(message)
		}
	}

	startHost(port, exit)

	return {
		posts,
		exit,
		send: (data: unknown) => {
			for (const listener of listeners) {
				listener({ data })
			}
		},
		replyTo: (id: number) => posts.find(message => message.t === "reply" && message.id === id),
		of: (t: FromNative["t"]) => posts.filter(message => message.t === t)
	}
}

let logged: string[]
let offlineDir = ""

beforeEach(() => {
	logged = []
	offlineDir = fs.mkdtempSync(path.join(os.tmpdir(), "native-host-offline-"))
	hoisted.addonFails = false
	hoisted.network = () => undefined
	hoisted.client = new FakeTransferClient()
	hoisted.transfersClient = new FakeTransferClient()
	hoisted.open = () => new Promise(() => undefined)

	for (const method of ["log", "error"] as const) {
		vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
			logged.push(args.map(String).join(" "))
		})
	}
})

afterEach(() => {
	vi.restoreAllMocks()
	fs.rmSync(offlineDir, { recursive: true, force: true })
})

// A client with the speed setters newer addons have.
function withSetters<T extends object>(client: T) {
	return Object.assign(client, {
		setConcurrency: vi.fn(() => Promise.resolve()),
		setRequestRateLimit: vi.fn(() => Promise.resolve()),
		setFileIoMemoryBudget: vi.fn(() => Promise.resolve()),
		setBandwidthLimits: vi.fn(() => Promise.resolve()),
		setMaxConcurrentFiles: vi.fn(() => Promise.resolve())
	})
}

// An engine that opens with no pairs.
function opensEngine() {
	const fake = fakeEngine([])

	hoisted.open = () => Promise.resolve({ engine: fake.handle, reset: false } satisfies OpenedEngine)

	return fake
}

describe("native host", () => {
	it("drops a malformed message, logging only a fixed line, never what it carried", () => {
		const host = setup()

		host.send({ t: "init", session: SESSION })

		expect(logged).toEqual(["rejected a malformed message"])
		expect(host.posts).toEqual([])
	})

	it("answers a malformed call with an id with invalid call", () => {
		const host = setup()

		host.send({ t: "call", id: 4, op: "listPairs", args: { session: SESSION, extra: 1 } })
		host.send({ t: "call", id: 5, op: "noSuchOp", args: {} })

		expect(host.posts).toEqual([
			{ t: "reply", id: 4, ok: false, error: { code: "unknown", message: "invalid call" } },
			{ t: "reply", id: 5, ok: false, error: { code: "unknown", message: "invalid call" } }
		])
		expect(logged.join("\n")).not.toContain(SESSION)
	})

	it("answers sync and mounts calls before ready with hostUnavailable", async () => {
		const host = setup()

		host.send(init())
		host.send({ t: "call", id: 1, op: "listPairs", args: {} })

		await vi.waitFor(() => {
			expect(host.replyTo(1)).toEqual({ t: "reply", id: 1, ok: false, error: { code: "hostUnavailable" } })
		})
	})

	it("posts fatal addonLoad when the addon does not load", async () => {
		hoisted.addonFails = true

		const host = setup()

		host.send(init())

		await vi.waitFor(() => {
			expect(host.of("fatal")).toEqual([{ t: "fatal", reason: "addonLoad" }])
		})
	})

	it("posts fatal session when the session builds no client", async () => {
		hoisted.client = null

		const host = setup()

		host.send(init())

		await vi.waitFor(() => {
			expect(host.of("fatal")).toEqual([{ t: "fatal", reason: "session" }])
		})
	})

	it("applies a speed change to the client it is for, through its setters, and only what changed", async () => {
		const sync = withSetters(new FakeTransferClient())
		const transfers = withSetters(new FakeTransferClient())

		hoisted.client = sync
		hoisted.transfersClient = transfers

		const host = setup()

		host.send(init())
		host.send({
			t: "speed",
			speed: { ...SPEED, transfers: { preset: "maximum", customConcurrency: 48, uploadKbps: 8, downloadKbps: 2000 } },
			filesAtOnce: { ...FILES_AT_ONCE, transfers: 0 }
		})
		await vi.waitFor(() => {
			expect(transfers.setBandwidthLimits).toHaveBeenCalled()
		})

		expect(transfers.setMaxConcurrentFiles).toHaveBeenCalledWith(0)
		expect(sync.setMaxConcurrentFiles).not.toHaveBeenCalled()

		expect(transfers.setConcurrency).toHaveBeenCalledWith(160)
		expect(transfers.setRequestRateLimit).toHaveBeenCalledWith(640)
		expect(transfers.setFileIoMemoryBudget).toHaveBeenCalledWith(BigInt(128 * 1_048_604))
		expect(transfers.setBandwidthLimits).toHaveBeenCalledWith(16, 2000)
		expect(sync.setConcurrency).not.toHaveBeenCalled()
		expect(sync.setBandwidthLimits).not.toHaveBeenCalled()
	})

	it("ignores a speed change before init, and drops a malformed one", () => {
		const host = setup()

		host.send({ t: "speed", speed: SPEED, filesAtOnce: FILES_AT_ONCE })
		host.send({
			t: "speed",
			speed: { ...SPEED, sync: { preset: "turbo", customConcurrency: 48, uploadKbps: 0, downloadKbps: 0 } },
			filesAtOnce: FILES_AT_ONCE
		})

		expect(host.posts).toEqual([])
		expect(logged).toEqual(["rejected a malformed message"])
	})

	it("keeps the network state sent before init and applies it once the addon loads, then forwards every one", async () => {
		const setNetworkOnline = vi.fn()

		hoisted.client = new FakeTransferClient()
		hoisted.network = setNetworkOnline

		const host = setup()

		host.send({ t: "network", online: false })

		expect(setNetworkOnline).not.toHaveBeenCalled()

		host.send(init())
		await vi.waitFor(() => {
			expect(setNetworkOnline.mock.calls).toEqual([[false]])
		})

		// The SDK may have flipped itself online after a probe: main's word goes through, repeat or not.
		host.send({ t: "network", online: false })
		host.send({ t: "network", online: true })

		expect(setNetworkOnline.mock.calls).toEqual([[false], [false], [true]])
	})

	it("ignores a second init", async () => {
		const open = vi.fn(() => new Promise(() => undefined))

		hoisted.open = open

		const host = setup()

		host.send(init())
		host.send(init())
		await vi.waitFor(() => {
			expect(open).toHaveBeenCalled()
		})
		await new Promise(resolve => setImmediate(resolve))

		expect(open).toHaveBeenCalledOnce()
	})

	it("posts authRevoked once after the server rejects the session, then answers unauthenticated", async () => {
		const fake = opensEngine()
		const host = setup()

		host.send(init())
		await vi.waitFor(() => {
			expect(host.of("ready")).toHaveLength(1)
		})

		fake.engine.listPairs.mockRejectedValue(sdkError(fakeSdk.ErrorKind.Unauthenticated))
		host.send({ t: "call", id: 1, op: "listPairs", args: {} })
		await vi.waitFor(() => {
			expect(host.replyTo(1)).toEqual({ t: "reply", id: 1, ok: false, error: { code: "unauthenticated" } })
		})

		const engineCalls = fake.engine.listPairs.mock.calls.length

		host.send({ t: "call", id: 2, op: "listPairs", args: {} })
		host.send({ t: "call", id: 3, op: "transfersCancel", args: { ids: [TRANSFER] } })
		await vi.waitFor(() => {
			expect(host.replyTo(3)).toBeDefined()
		})

		expect(host.replyTo(2)).toEqual({ t: "reply", id: 2, ok: false, error: { code: "unauthenticated" } })
		expect(host.replyTo(3)).toEqual({ t: "reply", id: 3, ok: false, error: { code: "unauthenticated" } })
		expect(fake.engine.listPairs.mock.calls.length).toBe(engineCalls)
		expect(host.of("authRevoked")).toHaveLength(1)
	})

	it("shuts down once: one stopped, one exit(0), and transfer calls answer hostUnavailable after", async () => {
		const fake = opensEngine()
		const host = setup()

		host.send(init())
		await vi.waitFor(() => {
			expect(host.of("ready")).toHaveLength(1)
		})

		host.send({ t: "shutdown" })
		host.send({ t: "shutdown" })
		host.send({ t: "call", id: 1, op: "transfersCancel", args: { ids: [TRANSFER] } })
		await vi.waitFor(() => {
			expect(host.exit).toHaveBeenCalled()
		})
		await new Promise(resolve => setImmediate(resolve))

		expect(host.of("stopped")).toHaveLength(1)
		expect(host.exit).toHaveBeenCalledOnce()
		expect(host.exit).toHaveBeenCalledWith(0)
		expect(fake.engine.close).toHaveBeenCalledOnce()
		expect(host.replyTo(1)).toEqual({ t: "reply", id: 1, ok: false, error: { code: "hostUnavailable" } })
	})
})

type MarkItem = NativeOpArgs<"offlineMark">["items"][number]

// Both clients with the offline store's methods: the host builds its offline engine on them.
function offlineClients(): { sync: FakeOfflineClient; transfers: FakeOfflineClient } {
	const sync = new FakeOfflineClient()
	const transfers = new FakeOfflineClient()

	hoisted.client = sync
	hoisted.transfersClient = transfers

	return { sync, transfers }
}

function fileItem(uuid: string, content: string): MarkItem {
	const size = Buffer.byteLength(content)

	return {
		id: randomUUID(),
		uuid,
		kind: "file",
		ref: wasmRef("AnyFile.File", wasmFile(uuid, { name: "a.txt", size })),
		name: "a.txt",
		size,
		parent: null
	}
}

// A directory of one file, listed on `sync` and downloaded on `transfers`.
function dirItem(sync: FakeOfflineClient, transfers: FakeOfflineClient): MarkItem {
	const uuid = randomUUID()
	const content = "content of a.txt"
	const file = napiFile(randomUUID(), { parent: uuid, name: "a.txt", size: Buffer.byteLength(content) })

	transfers.contents.set(file.uuid, content)
	sync.listings.set(uuid, listingOf([file]))
	transfers.listings.set(uuid, listingOf([file]))
	sync.dirs.set(uuid, napiDir(uuid))

	return {
		id: randomUUID(),
		uuid,
		kind: "directory",
		ref: wasmRef("AnyDirWithContext.Normal.Dir", wasmDir(uuid, { name: "d" })),
		name: "d",
		size: 0,
		parent: null
	}
}

function markCall(id: number, item: MarkItem) {
	return { t: "call", id, op: "offlineMark", args: { items: [item] } }
}

function settledOf(posts: FromNative[], id: string): Extract<NativeTransferEvent, { k: "settled" }> | undefined {
	return posts
		.flatMap(message => (message.t === "transfers" ? message.events : []))
		.find((event): event is Extract<NativeTransferEvent, { k: "settled" }> => event.k === "settled" && event.id === id)
}

describe("native host: offline", () => {
	it("offline calls answer before the engine is ready", async () => {
		offlineClients()

		const host = setup()
		const unknown = randomUUID()

		host.send(init())
		host.send({ t: "call", id: 1, op: "offlineItems", args: {} })
		host.send({ t: "call", id: 2, op: "listPairs", args: {} })

		await vi.waitFor(() => {
			expect(host.replyTo(2)).toBeDefined()
		})
		expect(host.replyTo(2)).toEqual({ t: "reply", id: 2, ok: false, error: { code: "hostUnavailable" } })

		// Once the store started (no database here), reads answer from it.
		let id = 100

		await vi.waitFor(async () => {
			id += 1
			host.send({ t: "call", id, op: "offlineItems", args: {} })
			await new Promise(resolve => setImmediate(resolve))
			expect(host.replyTo(id)).toEqual({ t: "reply", id, ok: true, value: { items: [] } })
		})

		host.send({ t: "call", id: 4, op: "offlineList", args: { uuid: unknown } })
		host.send({ t: "call", id: 5, op: "offlineSearch", args: { query: "a", limit: 10, within: null } })
		await vi.waitFor(() => {
			expect(host.replyTo(5)).toBeDefined()
		})

		expect(host.replyTo(4)).toEqual({ t: "reply", id: 4, ok: true, value: { missing: true } })
		expect(host.replyTo(5)).toEqual({ t: "reply", id: 5, ok: true, value: { entries: [] } })
		expect(host.of("ready")).toEqual([])
	})

	it("offline reads answer hostUnavailable until the store started, never an empty answer", async () => {
		offlineClients()

		const host = setup()

		host.send(init())
		// Sent in the same turn as init: the store's start (a stat of offline.db) has not settled.
		host.send({ t: "call", id: 1, op: "offlineItems", args: {} })
		host.send({ t: "call", id: 2, op: "offlineList", args: { uuid: randomUUID() } })
		host.send({ t: "call", id: 3, op: "offlineSearch", args: { query: "a", limit: 10, within: null } })

		await vi.waitFor(() => {
			expect(host.replyTo(3)).toBeDefined()
		})

		for (const id of [1, 2, 3]) {
			expect(host.replyTo(id)).toMatchObject({ t: "reply", id, ok: false, error: { code: "hostUnavailable" } })
		}
	})

	it("a group call rejected Unauthenticated posts authRevoked and answers unauthenticated", async () => {
		const transfers = new FakeTransferClient()

		hoisted.transfersClient = transfers

		const host = setup()

		host.send(init())
		host.send({
			t: "call",
			id: 1,
			op: "transfersListTree",
			args: {
				listingId: randomUUID(),
				items: [{ ref: wasmRef("AnyDirWithContext.Normal.Dir", wasmDir(randomUUID(), { name: "d" })), name: "d" }],
				maxEntries: 10
			}
		})
		await vi.waitFor(() => {
			expect(transfers.of("listDirRecursiveWithPaths")).toHaveLength(1)
		})
		transfers.last("listDirRecursiveWithPaths").reject(sdkError(fakeSdk.ErrorKind.Unauthenticated))

		await vi.waitFor(() => {
			expect(host.replyTo(1)).toMatchObject({ t: "reply", id: 1, ok: false, error: { code: "unauthenticated" } })
		})
		expect(host.of("authRevoked")).toHaveLength(1)

		host.send({ t: "call", id: 2, op: "transfersCancel", args: { ids: [TRANSFER] } })
		host.send({ t: "call", id: 3, op: "offlineItems", args: {} })
		await vi.waitFor(() => {
			expect(host.replyTo(3)).toBeDefined()
		})
		expect(host.replyTo(2)).toEqual({ t: "reply", id: 2, ok: false, error: { code: "unauthenticated" } })
		// No offline exports on these fakes: the group is missing, which answers before the revoked check.
		expect(host.replyTo(3)).toEqual({ t: "reply", id: 3, ok: false, error: { code: "hostUnavailable" } })
		expect(host.of("authRevoked")).toHaveLength(1)
	})

	it("offline calls answer hostUnavailable without the offline exports", async () => {
		const host = setup()

		host.send(init())
		host.send({ t: "call", id: 1, op: "offlineItems", args: {} })

		await vi.waitFor(() => {
			expect(host.replyTo(1)).toEqual({ t: "reply", id: 1, ok: false, error: { code: "hostUnavailable" } })
		})
		expect(logged).toContain("the addon has no offline exports: offline is unavailable")
	})

	it("offline listings go to the sync client and downloads to the transfers client", async () => {
		const { sync, transfers } = offlineClients()
		const host = setup()
		const item = dirItem(sync, transfers)

		host.send(init())
		host.send(markCall(1, item))

		await vi.waitFor(() => {
			expect(settledOf(host.posts, item.id)).toMatchObject({ outcome: "done" })
		})

		expect(host.replyTo(1)).toEqual({ t: "reply", id: 1, ok: true, value: null })
		expect(sync.of("listDirRecursiveWithPaths")).toHaveLength(1)
		expect(transfers.of("listDirRecursiveWithPaths")).toHaveLength(0)
		expect(transfers.of("downloadDirRecursively")).toHaveLength(1)
		expect(sync.of("downloadDirRecursively")).toHaveLength(0)
		expect(sync.of("addEventListener")).toHaveLength(1)
		expect(transfers.of("addEventListener")).toHaveLength(0)
	})

	it("an existing store posts its snapshot after init; a missing one posts an empty one and creates nothing", async () => {
		const seedSync = new FakeOfflineClient()
		const seedTransfers = new FakeOfflineClient()
		const seedPosts: FromNative[] = []
		const seed = createOfflineEngine({
			sdk: offlineSdk,
			sync: seedSync,
			transfers: seedTransfers,
			dir: offlineDir,
			fs: fsp,
			post: message => seedPosts.push(message),
			onAuthFailed: () => undefined,
			now: Date.now,
			log: { info: () => undefined, warn: () => undefined }
		})
		const uuid = randomUUID()
		const item = fileItem(uuid, "hello")

		seedTransfers.contents.set(uuid, "hello")
		await seed.start()
		seed.mark([item])
		await vi.waitFor(() => {
			expect(settledOf(seedPosts, item.id)).toMatchObject({ outcome: "done" })
		})
		await seed.close()
		expect(fs.readFileSync(offlineFilePath(offlineDir, uuid), "utf8")).toBe("hello")

		offlineClients()

		const host = setup()

		host.send(init())
		await vi.waitFor(() => {
			expect(host.of("offline")).toMatchObject([
				{ t: "offline", snapshot: true, final: true, added: { files: [uuid], roots: [uuid] } }
			])
		})

		offlineClients()

		const empty = fs.mkdtempSync(path.join(os.tmpdir(), "native-host-offline-"))
		const fresh = setup()

		try {
			fresh.send(init({ offlineDir: empty }))
			fresh.send({ t: "call", id: 1, op: "offlineItems", args: {} })
			await vi.waitFor(() => {
				expect(fresh.replyTo(1)).toBeDefined()
			})
			await new Promise(resolve => setTimeout(resolve, 350))

			// Main's demand learns there is nothing to keep.
			expect(fresh.of("offline")).toEqual([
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
			expect(fs.existsSync(offlineDbPath(empty))).toBe(false)
		} finally {
			fs.rmSync(empty, { recursive: true, force: true })
		}
	})

	it("reconnectSocket resumes a parked offline queue", async () => {
		const { sync, transfers } = offlineClients()
		const host = setup()
		const item = dirItem(sync, transfers)

		sync.fail("listDirRecursiveWithPaths", sdkError(fakeSdk.ErrorKind.Reqwest, "offline"))
		host.send(init())
		host.send(markCall(1, item))

		await vi.waitFor(() => {
			expect(sync.of("listDirRecursiveWithPaths")).toHaveLength(1)
		})
		await new Promise(resolve => setTimeout(resolve, 50))
		expect(settledOf(host.posts, item.id)).toBeUndefined()

		host.send({ t: "reconnectSocket" })

		await vi.waitFor(() => {
			expect(settledOf(host.posts, item.id)).toMatchObject({ outcome: "done" })
		})
		expect(sync.of("listDirRecursiveWithPaths")).toHaveLength(2)
	})

	it("shutdown during a mark aborts it and closes the store before stopped", async () => {
		const { sync, transfers } = offlineClients()

		opensEngine()

		const host = setup()
		const item = dirItem(sync, transfers)

		sync.held.add("listDirRecursiveWithPaths")
		host.send(init())
		host.send(markCall(1, item))

		await vi.waitFor(() => {
			expect(sync.of("listDirRecursiveWithPaths")).toHaveLength(1)
		})

		const signal = (sync.of("listDirRecursiveWithPaths")[0]?.args[3] as { signal: AbortSignal }).signal

		host.send({ t: "shutdown" })
		await vi.waitFor(() => {
			expect(host.of("stopped")).toHaveLength(1)
		})

		expect(signal.aborted).toBe(true)
		expect(transfers.calls).toEqual([])
		// The store is closed: a second connection can take an exclusive lock.
		const probe = new DatabaseSync(offlineDbPath(offlineDir))

		probe.exec("BEGIN EXCLUSIVE; COMMIT")
		probe.close()

		host.send({ t: "call", id: 2, op: "offlineItems", args: {} })
		expect(host.replyTo(2)).toEqual({ t: "reply", id: 2, ok: false, error: { code: "hostUnavailable" } })
	})

	it("an Unauthenticated offline failure posts authRevoked", async () => {
		const { transfers } = offlineClients()
		const host = setup()
		const uuid = randomUUID()
		const item = fileItem(uuid, "hello")

		transfers.fail("downloadFileToPath", sdkError(fakeSdk.ErrorKind.Unauthenticated, "revoked"))
		host.send(init())
		host.send(markCall(1, item))

		await vi.waitFor(() => {
			expect(host.of("authRevoked")).toHaveLength(1)
		})

		host.send({ t: "call", id: 2, op: "offlineItems", args: {} })
		await vi.waitFor(() => {
			expect(host.replyTo(2)).toEqual({ t: "reply", id: 2, ok: false, error: { code: "unauthenticated" } })
		})
		expect(logged.join("\n")).not.toContain(SESSION)
	})
})
