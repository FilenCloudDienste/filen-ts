import fs from "node:fs"
import { Readable, Writable } from "node:stream"
import os from "node:os"
import path from "node:path"
import type { DesktopSdkRef, DesktopSdkVariant } from "@filen/shared/desktop"
import { ubrnOf } from "@filen/shared/sdkShapes"
import { parseEnvelope, stringifyEnvelope } from "@filen/shared/session"
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest"
import { FEED_INTERVAL_MS } from "../native/reducer.ts"
import { classifyTransfer, TransferCommitError } from "../native/transferErrors.ts"
import type {
	Dir,
	DirWithPath,
	File,
	FileWithPath,
	JsDirDownloadCallback,
	JsFileDownloadCallback,
	ManagedFuture,
	NonRootItem,
	TransferNetState
} from "@filen/sdk-rs"
import { cloningCopyFile, type CopyRange, type CopyRangeIo, CopySourceUnusable, createCopyRange } from "../native/copyRange.ts"
import type { OfflineExporter } from "../native/offline/export.ts"
import { createTransferRegistry } from "../native/transfers.ts"
import {
	type FromNative,
	fromNativeSchema,
	type NativeTransferEvent,
	type NativeTransferSpec,
	opResult,
	TRANSFER_EVENTS_MAX
} from "../shared/nativeProtocol.ts"
import { memoryFs } from "./fileFakes.ts"
import {
	FakeManagedAbortSignal,
	FakePauseSignal,
	FakeTransferClient,
	fakeSdk,
	fakeTransferSdk,
	REMOTE_ROOT,
	sdkError,
	sdkErrorValue,
	FILES_AT_ONCE,
	SPEED,
	wasmDir,
	wasmFile
} from "./nativeFakes.ts"

const hoisted = vi.hoisted(() => ({ client: null as unknown }))

// The host itself (native/index.ts), for the test that transfer ops need no engine: its addon, client and engine.
vi.mock("../native/addon.ts", async () => {
	const fakes = await import("./nativeFakes.ts")

	return { loadAddon: () => ({ ...fakes.fakeSdk, ...fakes.fakeTransferSdk }) }
})
vi.mock("../native/client.ts", () => ({ clientsFromSession: () => ({ sync: {}, transfers: hoisted.client }) }))
vi.mock("../native/engine.ts", () => ({ openEngine: () => new Promise(() => undefined) }))

const DIR = path.resolve("downloads")
const at = (...names: string[]) => path.join(DIR, ...names)
const ID = "0d3c6b1e-8f4a-4c2d-9b7e-5a1f3e2d4c6b"
const ID2 = "1e4d7c2f-9a5b-4d3e-8c8f-6b2a4f3e5d7c"
const FILE_UUID = "4f8e2c1a-3b5d-4e6f-8a9b-0c1d2e3f4a5b"
const DIR_UUID = "6c5d4e3f-2a1b-4c0d-9e8f-7a6b5c4d3e2f"
const NEW_DIR_UUID = "7d6e5f4a-3b2c-4d1e-8f9a-8b7c6d5e4f3a"
const LISTING = "2f5e8d3a-0b6c-4e4f-9d9a-7c3b5a4f6e8d"

function ref(variant: DesktopSdkVariant, value: unknown): DesktopSdkRef {
	return { variant, value: stringifyEnvelope(value) }
}

const FILE_REF = ref("AnyFile.File", wasmFile(FILE_UUID, 100_000n))
const PARENT_REF = ref("AnyNormalDir.Dir", wasmDir(DIR_UUID, "parent"))
const DIR_REF = ref("AnyDirWithContext.Normal.Dir", wasmDir(DIR_UUID, "Projects"))
const OFFLINE_DIR_REF = { variant: "AnyDirWithContext.Normal.Dir", value: DIR_REF.value } as const

function innerOf(value: unknown): unknown {
	return (value as { inner: unknown[] }).inner[0]
}

// What napi returns for these items.
const ubrnFile = (uuid = FILE_UUID, size = 100_000n) => innerOf(ubrnOf("AnyFile.File", wasmFile(uuid, size))) as File
const ubrnDir = (uuid = NEW_DIR_UUID) => innerOf(ubrnOf("AnyNormalDir.Dir", wasmDir(uuid, "Photos"))) as Dir
// A directory download's FileWithPath and DirWithPath: the SDK reports full local paths.
const fileAt = (filePath: string): FileWithPath => ({ path: filePath, file: ubrnFile() })
const dirAt = (dirPath: string): DirWithPath => ({ path: dirPath, dir: { tag: "Normal", inner: [ubrnDir()] } })

function downloadFile(
	id = ID,
	target = at("a.txt"),
	conflict: "replace" | "keepBoth" = "keepBoth"
): Extract<NativeTransferSpec, { t: "downloadFile" }> {
	return { id, t: "downloadFile", file: FILE_REF, path: target, conflict }
}

function setup(
	options: {
		platform?: NodeJS.Platform
		offline?: OfflineExporter | null
		offlineFile?: { path(uuid: string): string; missing(uuid: string): void } | null
		copyRange?: CopyRange
	} = {}
) {
	const client = new FakeTransferClient()
	const { fs: commitFs, state } = memoryFs()
	const copyRange = vi.fn<CopyRange>(options.copyRange ?? (() => Promise.reject(new Error("no copy expected"))))
	const fs = { ...commitFs, copyRange }
	const posts: FromNative[] = []
	const quarantine = { mark: vi.fn((_files: readonly string[], _directories: readonly string[]) => Promise.resolve()) }
	const onAuthFailed = vi.fn()
	const warn = vi.fn()
	const registry = createTransferRegistry({
		client,
		sdk: fakeTransferSdk,
		fs,
		quarantine,
		offline: options.offline ?? null,
		offlineFile: options.offlineFile ?? null,
		openCopiesDir: path.resolve("open"),
		platform: options.platform ?? "darwin",
		post: message => {
			posts.push(message)
		},
		onAuthFailed,
		log: { warn }
	})
	const events = (): NativeTransferEvent[] => posts.flatMap(message => (message.t === "transfers" ? message.events : []))
	const settled = (id = ID) => events().find(event => event.k === "settled" && event.id === id)

	return { client, fs, copyRange, state, posts, quarantine, onAuthFailed, warn, registry, events, settled }
}

// Lets the registry's awaits run, then one round.
const flush = () => vi.advanceTimersByTimeAsync(0)
const round = () => vi.advanceTimersByTimeAsync(FEED_INTERVAL_MS)

// What the SDK reports for a file of a directory download that failed on the disk.
const diskError = (name: string, message: string) => ({
	path: at("Projects", name),
	error: sdkErrorValue(fakeSdk.ErrorKind.Io, message),
	item: { tag: "File", inner: [ubrnFile()] } as unknown as NonRootItem
})

const DISK_FULL = "No space left on device (os error 28)"

function futureOf(call: { args: unknown[] }): ManagedFuture {
	return call.args[3] as ManagedFuture
}

beforeEach(() => {
	vi.useFakeTimers()
})

afterEach(() => {
	vi.useRealTimers()
})

describe("transfer registry", () => {
	it("coalesces byte deltas into one progress event per interval", async () => {
		const { client, registry, posts } = setup()

		registry.start([downloadFile()])
		await flush()

		const callback = client.last("downloadFileToPath").args[2] as { onUpdate(bytes: bigint): void }

		for (let i = 0; i < 50; i++) {
			callback.onUpdate(1000n)
			await vi.advanceTimersByTimeAsync(4)
		}

		await round()

		expect(posts).toEqual([{ t: "transfers", events: [{ k: "progress", id: ID, size: 100_000, bytes: 50_000 }] }])
	})

	it("sends where the SDK holds a transfer on the network with its figures, until bytes move or it resumes", async () => {
		const { client, registry, posts } = setup()

		registry.start([downloadFile()])
		await round()
		posts.length = 0

		const callback = client.last("downloadFileToPath").args[2] as JsFileDownloadCallback
		const onNetworkState = callback.onNetworkState ?? (() => undefined)

		expect(callback.onNetworkState).toBeTypeOf("function")

		callback.onUpdate(10n)
		onNetworkState({ tag: "WaitingForNetwork" })
		await round()
		expect(posts.at(-1)).toEqual({
			t: "transfers",
			events: [{ k: "progress", id: ID, size: 100_000, bytes: 10, retry: "waitingForNetwork" }]
		})

		// A repeat is no news: nothing to post.
		posts.length = 0
		onNetworkState({ tag: "WaitingForNetwork" })
		await round()
		expect(posts).toEqual([])

		// Other chunks move while one waits: the state stays until the SDK says it resumed.
		callback.onUpdate(10n)
		await round()
		expect(posts.at(-1)).toEqual({
			t: "transfers",
			events: [{ k: "progress", id: ID, size: 100_000, bytes: 20, retry: "waitingForNetwork" }]
		})

		onNetworkState({ tag: "Retrying", inner: { attempt: 1, nextInMs: 1000n, errorKind: 0 } } as TransferNetState)
		await round()
		expect(posts.at(-1)).toMatchObject({ events: [{ k: "progress", bytes: 20, retry: "retrying" }] })

		onNetworkState({ tag: "Resumed" })
		await round()
		expect(posts.at(-1)).toEqual({ t: "transfers", events: [{ k: "progress", id: ID, size: 100_000, bytes: 20 }] })
	})

	it("posts nothing while idle", async () => {
		const { client, state, registry } = setup()

		expect(vi.getTimerCount()).toBe(0)
		registry.start([downloadFile()])
		await flush()
		state.files.add(at(`${ID}.filendl`))
		client.last("downloadFileToPath").resolve()
		await round()
		await round()

		expect(vi.getTimerCount()).toBe(0)
		expect(registry.active()).toBe(0)
	})

	it("orders a transfer's last progress before its settle in the same round", async () => {
		const { client, state, registry, posts } = setup()

		registry.start([downloadFile()])
		await round()
		posts.length = 0
		;(client.last("downloadFileToPath").args[2] as { onUpdate(bytes: bigint): void }).onUpdate(100_000n)
		state.files.add(at(`${ID}.filendl`))
		client.last("downloadFileToPath").resolve()
		await round()

		expect(posts).toHaveLength(1)
		expect(posts[0]).toEqual({
			t: "transfers",
			events: [
				{ k: "progress", id: ID, size: 100_000, bytes: 100_000 },
				{ k: "settled", id: ID, outcome: "done", savedPath: at("a.txt") }
			]
		})
	})

	it("passes a required managedFuture with a ManagedAbortController signal and a PauseSignal", async () => {
		const { client, registry } = setup()

		registry.start([downloadFile()])
		await flush()

		const future = futureOf(client.last("downloadFileToPath"))

		expect(Object.keys(future).sort()).toEqual(["abortSignal", "interactive", "pauseSignal"])
		expect(future.abortSignal).toBeInstanceOf(FakeManagedAbortSignal)
		expect(future.pauseSignal).toBeInstanceOf(FakePauseSignal)
	})

	it("marks only an interactive downloadFile's managedFuture interactive", async () => {
		const open = setup()
		const page = setup()

		open.registry.start([{ ...downloadFile(), interactive: true }])
		page.registry.start([downloadFile()])
		await flush()

		expect(futureOf(open.client.last("downloadFileToPath")).interactive).toBe(true)
		expect(futureOf(page.client.last("downloadFileToPath")).interactive).toBeUndefined()
	})

	it("cancel aborts the controller and settles cancelled", async () => {
		const { client, registry, settled } = setup()

		registry.start([downloadFile()])
		await flush()

		const call = client.last("downloadFileToPath")

		registry.cancel([ID])
		expect((futureOf(call).abortSignal as FakeManagedAbortSignal).aborted()).toBe(true)
		call.reject(sdkError(fakeSdk.ErrorKind.Cancelled))
		await round()

		expect(settled()).toEqual({ k: "settled", id: ID, outcome: "cancelled" })
	})

	it("cancelling an unknown id does nothing", async () => {
		const { registry, posts } = setup()

		registry.cancel([ID2])
		await round()

		expect(posts).toEqual([])
		expect(vi.getTimerCount()).toBe(0)
	})

	it("pause and resume call the transfer's PauseSignal and post nothing", async () => {
		const { client, registry, posts } = setup()

		registry.start([downloadFile()])
		await round()

		const pause = futureOf(client.last("downloadFileToPath")).pauseSignal as FakePauseSignal
		const before = posts.length

		registry.setPaused([ID], true)
		expect(pause.isPaused()).toBe(true)
		registry.setPaused([ID], false)
		expect(pause.isPaused()).toBe(false)
		await round()

		expect(posts).toHaveLength(before)
	})

	it("a root parent uses client.root() without a request", async () => {
		const { client, state, registry, settled } = setup()
		const local = path.resolve("b.txt")

		state.files.add(local)
		state.sizes.set(local, 42)
		registry.start([{ id: ID, t: "uploadFile", path: local, parent: ref("AnyNormalDir.Root", { uuid: REMOTE_ROOT }) }])
		await flush()

		const upload = client.last("uploadFile")

		expect(client.root).toHaveBeenCalledOnce()
		expect(upload.args[0]).toEqual({
			parent: { tag: "Root", inner: [{ uuid: REMOTE_ROOT }] },
			name: undefined,
			created: undefined,
			modified: undefined,
			mime: undefined,
			noExif: false,
			noExifOverride: false
		})
		expect(upload.args[1]).toBe(local)
		upload.resolve(ubrnFile())
		await round()

		expect(parseEnvelope((settled() as { uploaded: string }).uploaded)).toEqual(wasmFile(FILE_UUID, 100_000n))
	})

	it("the host uploads under spec.name", async () => {
		const { client, state, registry, settled } = setup()
		const local = path.resolve("b.txt")

		state.files.add(local)
		registry.start([{ id: ID, t: "uploadFile", path: local, parent: PARENT_REF, name: "b (edited copy).txt" }])
		await flush()

		const upload = client.last("uploadFile")

		expect(upload.args[0]).toMatchObject({ name: "b (edited copy).txt" })
		upload.resolve(ubrnFile())
		await round()

		expect(settled()).toMatchObject({
			outcome: "done",
			uploadedUuid: FILE_UUID,
			uploadedStableUuid: "9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d"
		})
	})

	it("the settle carries uploadedUuid even when the envelope is too large", async () => {
		const { client, state, registry, settled, warn } = setup()
		const local = path.resolve("b.txt")
		const large = innerOf(ubrnOf("AnyFile.File", wasmFile(FILE_UUID, 10n, "x".repeat(9000)))) as File

		state.files.add(local)
		registry.start([{ id: ID, t: "uploadFile", path: local, parent: PARENT_REF }])
		await flush()
		client.last("uploadFile").resolve(large)
		await round()

		expect(settled()).toEqual({
			k: "settled",
			id: ID,
			outcome: "done",
			uploadedUuid: FILE_UUID,
			uploadedStableUuid: "9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d"
		})
		expect(warn).toHaveBeenCalledWith(`transfer ${ID}: the uploaded File is too large to report`)
	})

	it("an uploaded file without a stable uuid or a valid uuid reports neither and still settles done", async () => {
		const { client, state, registry, settled } = setup()
		const local = path.resolve("b.txt")
		const file = { ...ubrnFile(), uuid: "not-a-uuid", stableUuid: undefined } as File

		state.files.add(local)
		registry.start([{ id: ID, t: "uploadFile", path: local, parent: PARENT_REF }])
		await flush()
		client.last("uploadFile").resolve(file)
		await round()

		const event = settled()

		expect(event).toMatchObject({ outcome: "done" })
		expect(event).not.toHaveProperty("uploadedUuid")
		expect(event).not.toHaveProperty("uploadedStableUuid")
	})

	it("counts directory files done and failed and settles completedWithErrors", async () => {
		const { client, registry, events, settled } = setup()

		registry.start([{ id: ID, t: "downloadDirectory", dir: DIR_REF, path: at("Projects") }])
		await flush()

		const download = client.last("downloadDirRecursively")
		const callback = download.args[1] as JsDirDownloadCallback

		callback.onScanComplete(1n, 3n, 300n)
		callback.onDownloadUpdate([], [fileAt(at("Projects", "a")), fileAt(at("Projects", "b"))], 200n)
		callback.onDownloadErrors([
			{
				path: at("Projects", "c.jpg"),
				error: sdkErrorValue(fakeSdk.ErrorKind.Io),
				item: { tag: "File", inner: [ubrnFile()] } as unknown as NonRootItem
			}
		])
		download.resolve()
		await round()

		expect(events()[0]).toEqual({
			k: "progress",
			id: ID,
			size: 300,
			bytes: 200
		})
		expect(settled()).toMatchObject({ outcome: "completedWithErrors" })
	})

	it("downloadOfflineDirectory falls back to downloadDirectory when the exporter answers notOffline", async () => {
		const exportTree = vi.fn<OfflineExporter["exportTree"]>(() => Promise.resolve("notOffline"))
		const { client, state, registry, settled } = setup({ offline: { exportTree } })

		registry.start([{ id: ID, t: "downloadOfflineDirectory", dir: OFFLINE_DIR_REF, uuid: DIR_UUID, path: at("Projects") }])
		await flush()

		expect(exportTree).toHaveBeenCalledOnce()
		expect(exportTree.mock.calls[0]?.[0]).toMatchObject({ uuid: DIR_UUID, target: at("Projects") })

		// The same free directory: no second "Projects (1)".
		const download = client.last("downloadDirRecursively")

		expect(download.args[0]).toBe(at("Projects"))
		expect(state.dirs.has(at("Projects (1)"))).toBe(false)
		;(download.args[1] as JsDirDownloadCallback).onScanComplete(0n, 1n, 10n)
		;(download.args[1] as JsDirDownloadCallback).onDownloadUpdate([], [fileAt(at("Projects", "a"))], 10n)
		download.resolve()
		await round()

		expect(settled()).toEqual({ k: "settled", id: ID, outcome: "done", savedPath: at("Projects") })
	})

	it("downloadOfflineDirectory reports files and bytes like a directory download", async () => {
		const exportTree = vi.fn<OfflineExporter["exportTree"]>(async request => {
			request.sink.scanned(3, 30)
			state.files.add(at("Projects", `${FILE_UUID}.filendl`))
			await request.place(at("Projects", `${FILE_UUID}.filendl`), at("Projects", "a.txt"))
			request.sink.bytes(10)
			request.sink.fileDone()
			request.sink.bytes(10)
			request.sink.fileDone()
			request.sink.fileFailed()
			request.placeDirectories([at("Projects", "sub")])

			return "completedWithErrors"
		})
		const { state, registry, settled, events, quarantine, client } = setup({ offline: { exportTree } })

		registry.start([{ id: ID, t: "downloadOfflineDirectory", dir: OFFLINE_DIR_REF, uuid: DIR_UUID, path: at("Projects") }])
		await round()

		expect(client.calls).toEqual([])
		expect(state.files.has(at("Projects", "a.txt"))).toBe(true)
		expect(state.files.has(at("Projects", `${FILE_UUID}.filendl`))).toBe(false)
		expect(quarantine.mark.mock.calls).toEqual([
			[[at("Projects", "a.txt")], []],
			[[], [at("Projects", "sub")]]
		])
		expect(
			events()
				.filter(event => event.k === "progress")
				.at(-1)
		).toEqual({
			k: "progress",
			id: ID,
			size: 30,
			bytes: 20
		})
		expect(settled()).toEqual({ k: "settled", id: ID, outcome: "completedWithErrors", savedPath: at("Projects") })
	})

	it("downloadOfflineDirectory settles error when the export stops on the network", async () => {
		const exportTree = vi.fn<OfflineExporter["exportTree"]>(() => Promise.reject(sdkError(fakeSdk.ErrorKind.Reqwest, "offline")))
		const { registry, settled } = setup({ offline: { exportTree } })

		registry.start([{ id: ID, t: "downloadOfflineDirectory", dir: OFFLINE_DIR_REF, uuid: DIR_UUID, path: at("Projects") }])
		await round()

		expect(settled()).toMatchObject({ outcome: "error", error: { kind: "Reqwest" } })
	})

	it("downloadOfflineDirectory waits while paused; a resume or a cancel ends the wait", async () => {
		let waited = 0
		const exportTree = vi.fn<OfflineExporter["exportTree"]>(async request => {
			await request.unpaused()
			waited += 1

			// As the exporter does once it may go on: a cancel aborted its signal.
			if (request.signal.aborted) {
				throw request.signal.reason
			}

			return "done"
		})
		const { registry, settled } = setup({ offline: { exportTree } })

		registry.start([
			{ id: ID, t: "downloadOfflineDirectory", dir: OFFLINE_DIR_REF, uuid: DIR_UUID, path: at("Projects") },
			{ id: ID2, t: "downloadOfflineDirectory", dir: OFFLINE_DIR_REF, uuid: DIR_UUID, path: at("Other") }
		])
		registry.setPaused([ID, ID2], true)
		await round()
		expect(waited).toBe(0)
		expect(settled()).toBeUndefined()

		registry.setPaused([ID], false)
		registry.cancel([ID2])
		await round()
		expect(waited).toBe(2)
		expect(settled()).toMatchObject({ outcome: "done" })
		expect(settled(ID2)).toMatchObject({ outcome: "cancelled" })
	})

	it("a directory download whose scan total exceeds done plus failed settles completedWithErrors", async () => {
		const { client, state, registry, settled } = setup()

		registry.start([{ id: ID, t: "downloadDirectory", dir: DIR_REF, path: at("Projects") }])
		await flush()

		const download = client.last("downloadDirRecursively")
		const callback = download.args[1] as JsDirDownloadCallback

		expect(state.dirs.has(at("Projects"))).toBe(true)
		expect(download.args[0]).toBe(at("Projects"))
		expect(download.args[2]).toEqual(ubrnOf("AnyDirWithContext.Normal.Dir", wasmDir(DIR_UUID, "Projects")))
		callback.onScanComplete(0n, 3n, 30n)
		callback.onDownloadUpdate([], [fileAt(at("Projects", "a")), fileAt(at("Projects", "b"))], 20n)
		download.resolve()
		await round()

		expect(settled()).toEqual({ k: "settled", id: ID, outcome: "completedWithErrors", savedPath: at("Projects") })
	})

	it("logs each directory download failure and scan failure with its classified reason, and the skipped entries", async () => {
		const { client, registry, warn } = setup()

		registry.start([{ id: ID, t: "downloadDirectory", dir: DIR_REF, path: at("Projects") }])
		await flush()

		const download = client.last("downloadDirRecursively")
		const callback = download.args[1] as JsDirDownloadCallback

		callback.onScanErrors([sdkErrorValue(fakeSdk.ErrorKind.Server, "listing refused")])
		callback.onScanComplete(0n, 4n, 40n)
		callback.onDownloadErrors([
			{
				path: at("Projects", "a"),
				error: sdkErrorValue(fakeSdk.ErrorKind.Io, "Permission denied (os error 13)"),
				item: { tag: "File", inner: [ubrnFile()] } as unknown as NonRootItem
			}
		])
		download.resolve()
		await round()

		expect(warn.mock.calls.map(([line]) => line)).toEqual([
			`transfer ${ID}: scanning an entry failed: unknown: listing refused`,
			`transfer ${ID}: ${at("Projects", "a")} failed: localDenied: Permission denied (os error 13)`,
			`transfer ${ID}: 2 skipped`
		])
	})

	it("a directory transfer cancelled after its scan logs no skipped line for the entries it never reached", async () => {
		const { client, registry, warn, settled } = setup()

		registry.start([{ id: ID, t: "downloadDirectory", dir: DIR_REF, path: at("Projects") }])
		await flush()

		const download = client.last("downloadDirRecursively")
		const callback = download.args[1] as JsDirDownloadCallback

		callback.onScanComplete(0n, 2000n, 20_000n)
		callback.onDownloadUpdate([], [fileAt(at("Projects", "a"))], 10n)
		registry.cancel([ID])
		download.reject(sdkError(fakeSdk.ErrorKind.Cancelled))
		await round()

		expect(settled()).toMatchObject({ outcome: "cancelled" })
		expect(warn).not.toHaveBeenCalled()
	})

	it("logs at most LOGGED_ERRORS directory download failures, then one line for the rest", async () => {
		const { client, registry, warn } = setup()

		registry.start([{ id: ID, t: "downloadDirectory", dir: DIR_REF, path: at("Projects") }])
		await flush()

		const download = client.last("downloadDirRecursively")
		const callback = download.args[1] as JsDirDownloadCallback

		callback.onScanErrors([sdkErrorValue(fakeSdk.ErrorKind.Io, "Device busy (os error 16)")])
		callback.onDownloadErrors(
			Array.from({ length: 24 }, (_, index) => ({
				path: at("Projects", `${String(index)}.jpg`),
				error: sdkErrorValue(fakeSdk.ErrorKind.Io, "Permission denied (os error 13)"),
				item: { tag: "File", inner: [ubrnFile()] } as unknown as NonRootItem
			}))
		)
		download.resolve()
		await round()

		const lines = warn.mock.calls.map(([line]) => line)

		expect(lines).toHaveLength(21)
		expect(lines[0]).toBe(`transfer ${ID}: scanning an entry failed: localInUse: Device busy (os error 16)`)
		expect(lines[1]).toBe(`transfer ${ID}: ${at("Projects", "0.jpg")} failed: localDenied: Permission denied (os error 13)`)
		expect(lines[20]).toBe(`transfer ${ID}: 5 more failed`)
	})

	it("a full disk stops a directory download, also past the logged failures and from a paused one, and settles localFull", async () => {
		const { client, registry, settled, warn } = setup()

		registry.start([{ id: ID, t: "downloadDirectory", dir: DIR_REF, path: at("Projects") }])
		await flush()

		const download = client.last("downloadDirRecursively")
		const callback = download.args[1] as JsDirDownloadCallback
		const abortSignal = futureOf(download).abortSignal as FakeManagedAbortSignal

		callback.onScanComplete(0n, 100n, 1000n)
		callback.onDownloadUpdate([], [fileAt(at("Projects", "a"))], 10n)
		callback.onDownloadErrors(Array.from({ length: 20 }, (_, n) => diskError(String(n), "Permission denied (os error 13)")))
		expect(abortSignal.aborted()).toBe(false)

		registry.setPaused([ID], true)
		callback.onDownloadErrors([diskError("b", DISK_FULL), diskError("c", DISK_FULL)])
		expect(abortSignal.aborted()).toBe(true)
		expect((futureOf(download).pauseSignal as FakePauseSignal).isPaused()).toBe(false)

		download.reject(sdkError(fakeSdk.ErrorKind.Cancelled))
		await round()

		expect(settled()).toEqual({ k: "settled", id: ID, outcome: "error", error: { code: "localFull", message: DISK_FULL } })
		expect(warn.mock.calls.at(-1)).toEqual([`transfer ${ID}: 2 more failed`])
	})

	it("a full disk reported just before a directory download resolves settles localFull, also behind the offline export", async () => {
		const exportTree = vi.fn<OfflineExporter["exportTree"]>(() => Promise.resolve("notOffline"))
		const { client, registry, settled } = setup({ offline: { exportTree } })

		registry.start([
			{ id: ID, t: "downloadDirectory", dir: DIR_REF, path: at("Projects") },
			{ id: ID2, t: "downloadOfflineDirectory", dir: OFFLINE_DIR_REF, uuid: DIR_UUID, path: at("Other") }
		])
		await flush()

		for (const download of client.of("downloadDirRecursively")) {
			;(download.args[1] as JsDirDownloadCallback).onDownloadErrors([diskError("a", DISK_FULL)])
			download.resolve()
		}

		await round()

		expect(settled()).toMatchObject({ outcome: "error", error: { code: "localFull" } })
		expect(settled(ID2)).toMatchObject({ outcome: "error", error: { code: "localFull" } })
	})

	it("a cancel after a full disk settles cancelled, whether the directory download rejects or resolves", async () => {
		const { client, registry, settled } = setup()

		registry.start([
			{ id: ID, t: "downloadDirectory", dir: DIR_REF, path: at("Projects") },
			{ id: ID2, t: "downloadDirectory", dir: DIR_REF, path: at("Other") }
		])
		await flush()

		const [first, second] = client.of("downloadDirRecursively")

		for (const download of [first, second]) {
			;(download?.args[1] as JsDirDownloadCallback).onDownloadErrors([diskError("a", DISK_FULL)])
		}

		registry.cancel([ID, ID2])
		first?.reject(sdkError(fakeSdk.ErrorKind.Cancelled))
		second?.resolve()
		await round()

		expect(settled()).toEqual({ k: "settled", id: ID, outcome: "cancelled" })
		expect(settled(ID2)).toEqual({ k: "settled", id: ID2, outcome: "cancelled" })
	})

	it("a directory download goes on past a file the disk refused", async () => {
		const { client, registry, settled } = setup()

		registry.start([{ id: ID, t: "downloadDirectory", dir: DIR_REF, path: at("Projects") }])
		await flush()

		const download = client.last("downloadDirRecursively")

		;(download.args[1] as JsDirDownloadCallback).onDownloadErrors([diskError("a", "Permission denied (os error 13)")])
		expect((futureOf(download).abortSignal as FakeManagedAbortSignal).aborted()).toBe(false)
		download.resolve()
		await round()

		expect(settled()).toEqual({ k: "settled", id: ID, outcome: "completedWithErrors", savedPath: at("Projects") })
	})

	it("totals past what the protocol counts are cut to its limit", async () => {
		const exportTree = vi.fn<OfflineExporter["exportTree"]>(request => {
			request.sink.scanned(2, 2 * (Number.MAX_SAFE_INTEGER - 1))

			return Promise.resolve("done")
		})
		const { client, registry, posts, events } = setup({ offline: { exportTree } })

		registry.start([
			{ id: ID, t: "downloadDirectory", dir: DIR_REF, path: at("Projects") },
			{ id: ID2, t: "downloadOfflineDirectory", dir: OFFLINE_DIR_REF, uuid: DIR_UUID, path: at("Other") }
		])
		await flush()
		;(client.last("downloadDirRecursively").args[1] as JsDirDownloadCallback).onScanComplete(0n, 1n, 2n ** 60n)
		await round()

		expect(posts).toHaveLength(1)
		expect(fromNativeSchema(posts[0])).toEqual(posts[0])
		expect(events().filter(event => event.k === "progress")).toEqual([
			{ k: "progress", id: ID2, size: Number.MAX_SAFE_INTEGER, bytes: 0 },
			{ k: "progress", id: ID, size: Number.MAX_SAFE_INTEGER, bytes: 0 }
		])
	})

	it("a listed file's size past what the protocol counts is cut to its limit, such a time left out", async () => {
		const { client, registry } = setup()
		const listed = registry.listTree({ listingId: LISTING, items: [{ ref: DIR_REF, name: "Projects" }], maxEntries: 100 })
		const file = ubrnFile(FILE_UUID, 2n ** 60n)

		if (file.meta.tag !== "Decoded") {
			throw new Error("expected decoded metadata")
		}

		await flush()
		client.last("listDirRecursiveWithPaths").resolve({
			dirs: [],
			files: [{ path: "b", file: { ...file, meta: { tag: "Decoded", inner: [{ ...file.meta.inner[0], modified: 2n ** 62n }] } } }]
		})

		const reply = await listed

		expect(opResult("transfersListTree").allows(reply)).toBe(true)
		expect(reply).toMatchObject({ entries: [{ directory: true }, { size: Number.MAX_SAFE_INTEGER, mtimeMs: null }] })
	})

	it("an unauthenticated failure calls onAuthFailed once", async () => {
		const { client, registry, onAuthFailed, settled } = setup()

		registry.start([downloadFile(), downloadFile(ID2, path.resolve("other", "a.txt"))])
		await flush()

		for (const call of client.of("downloadFileToPath")) {
			call.reject(sdkError(fakeSdk.ErrorKind.Unauthenticated))
		}

		await round()

		expect(onAuthFailed).toHaveBeenCalledOnce()
		expect(settled()).toMatchObject({ outcome: "error", error: { code: "unauthenticated", kind: "Unauthenticated" } })
		expect(settled(ID2)).toMatchObject({ outcome: "error", error: { code: "unauthenticated" } })
	})

	it("a payload the converter refuses settles invalidItem", async () => {
		const { client, registry, settled } = setup()

		registry.start([{ ...downloadFile(), file: ref("AnyFile.File", { uuid: FILE_UUID }) }])
		await round()

		expect(client.calls).toEqual([])
		expect(settled()).toMatchObject({ outcome: "error", error: { code: "invalidItem" } })
	})

	it("a file download goes through <id>.filendl and settles with the committed path", async () => {
		const { client, state, registry, settled } = setup()

		state.files.add(at("a.txt"))
		registry.start([downloadFile()])
		await flush()

		const call = client.last("downloadFileToPath")

		expect(call.args[0]).toEqual(ubrnOf("AnyFile.File", wasmFile(FILE_UUID, 100_000n)))
		expect(call.args[1]).toBe(at(`${ID}.filendl`))
		state.files.add(at(`${ID}.filendl`))
		call.resolve()
		await round()

		expect(settled()).toEqual({ k: "settled", id: ID, outcome: "done", savedPath: at("a (1).txt") })
		expect(state.files).toEqual(new Set([at("a.txt"), at("a (1).txt")]))
	})

	it("a cancelled file download removes its staging file", async () => {
		const { client, state, registry } = setup()

		registry.start([downloadFile()])
		await flush()
		state.files.add(at(`${ID}.filendl`))
		registry.cancel([ID])
		client.last("downloadFileToPath").reject(sdkError(fakeSdk.ErrorKind.Cancelled))
		await round()

		expect(state.files.size).toBe(0)
	})

	it("a cancel landing after the download but before the commit settles cancelled and removes the staging file", async () => {
		const { client, state, registry, quarantine, settled } = setup()

		registry.start([downloadFile()])
		await flush()
		state.files.add(at(`${ID}.filendl`))
		client.last("downloadFileToPath").resolve()
		registry.cancel([ID])
		await round()

		expect(settled()).toEqual({ k: "settled", id: ID, outcome: "cancelled" })
		expect(state.files.size).toBe(0)
		expect(quarantine.mark).not.toHaveBeenCalled()
	})

	it("a cancel landing once the commit started settles done", async () => {
		const { client, state, registry, settled } = setup()

		registry.start([downloadFile()])
		await flush()
		state.files.add(at(`${ID}.filendl`))
		state.fail = op => {
			if (op === "link") {
				registry.cancel([ID])
			}

			return undefined
		}
		client.last("downloadFileToPath").resolve()
		await round()

		expect(settled()).toEqual({ k: "settled", id: ID, outcome: "done", savedPath: at("a.txt") })
		expect(state.files).toEqual(new Set([at("a.txt")]))
	})

	it("cancel while paused resumes before it aborts", async () => {
		const { client, registry } = setup()

		registry.start([downloadFile()])
		await flush()

		const future = futureOf(client.last("downloadFileToPath"))
		const pause = future.pauseSignal as FakePauseSignal

		registry.setPaused([ID], true)

		const resume = vi.spyOn(pause, "resume")
		const abort = vi.spyOn(future.abortSignal as FakeManagedAbortSignal, "markAborted")

		registry.cancel([ID])

		expect(pause.isPaused()).toBe(false)
		expect(resume.mock.invocationCallOrder[0]).toBeLessThan(abort.mock.invocationCallOrder[0] ?? 0)
	})

	it("abortAll resumes paused transfers before it aborts them", async () => {
		const { client, registry } = setup()

		registry.start([downloadFile()])
		await flush()

		const pause = futureOf(client.last("downloadFileToPath")).pauseSignal as FakePauseSignal

		registry.setPaused([ID], true)
		registry.abortAll()

		expect(pause.isPaused()).toBe(false)
	})

	it("a replace download renames over the target", async () => {
		const { client, state, registry, settled } = setup()

		state.files.add(at("a.txt"))
		registry.start([downloadFile(ID, at("a.txt"), "replace")])
		await flush()
		state.files.add(at(`${ID}.filendl`))
		client.last("downloadFileToPath").resolve()
		await round()

		expect(settled()).toEqual({ k: "settled", id: ID, outcome: "done", savedPath: at("a.txt") })
		expect(state.files).toEqual(new Set([at("a.txt")]))
	})

	it("a failed file download removes its staging file", async () => {
		const { client, state, registry, settled } = setup()

		registry.start([downloadFile()])
		await flush()
		state.files.add(at(`${ID}.filendl`))
		client.last("downloadFileToPath").reject(sdkError(fakeSdk.ErrorKind.Io, "Broken pipe (os error 32)"))
		await round()

		expect(settled()).toMatchObject({ outcome: "error", error: { code: "unknown", kind: "Io" } })
		expect(state.files.size).toBe(0)
	})

	it("a transfer cancelled before its SDK call starts settles cancelled without calling the SDK", async () => {
		const { client, registry, settled } = setup()

		registry.start([downloadFile()])
		registry.cancel([ID])
		await round()

		expect(client.of("downloadFileToPath")).toEqual([])
		expect(settled()).toEqual({ k: "settled", id: ID, outcome: "cancelled" })
	})

	it("a download cancelled while it waits behind the same file settles cancelled at once and never starts", async () => {
		const { client, state, registry, settled } = setup()
		const third = "2f5e8d3a-0b6c-4e4f-9d9a-7c3b5a4f6e8e"

		registry.start([downloadFile(), downloadFile(ID2, at("a.txt")), downloadFile(third, at("a.txt"))])
		await flush()
		registry.cancel([ID2])
		await round()

		// The first still runs: the cancelled one left the queue without waiting for it.
		expect(settled(ID2)).toEqual({ k: "settled", id: ID2, outcome: "cancelled" })
		expect(settled()).toBeUndefined()
		expect(registry.active()).toBe(2)
		// The third still waits for the one that holds the SDK temp.
		expect(client.of("downloadFileToPath")).toHaveLength(1)

		state.files.add(at(`${ID}.filendl`))
		client.last("downloadFileToPath").resolve()
		await round()

		expect(settled()).toMatchObject({ outcome: "done" })
		expect(client.of("downloadFileToPath")).toHaveLength(2)
		expect(client.last("downloadFileToPath").args[1]).toBe(at(`${third}.filendl`))
	})

	it("a download started after a cancelled waiter left the queue still waits for the one holding the SDK temp", async () => {
		const { client, state, registry, settled } = setup()
		const third = "2f5e8d3a-0b6c-4e4f-9d9a-7c3b5a4f6e8e"

		registry.start([downloadFile(), downloadFile(ID2, at("a.txt"))])
		await flush()
		registry.cancel([ID2])
		await round()

		expect(settled(ID2)).toEqual({ k: "settled", id: ID2, outcome: "cancelled" })
		registry.start([downloadFile(third, at("a.txt"))])
		await flush()
		expect(client.of("downloadFileToPath")).toHaveLength(1)

		state.files.add(at(`${ID}.filendl`))
		client.last("downloadFileToPath").resolve()
		await round()

		expect(client.of("downloadFileToPath")).toHaveLength(2)
		expect(client.last("downloadFileToPath").args[1]).toBe(at(`${third}.filendl`))
	})

	it("a failed or cancelled directory download leaves what it wrote", async () => {
		const { client, state, registry, settled } = setup()

		registry.start([
			{ id: ID, t: "downloadDirectory", dir: DIR_REF, path: at("Projects") },
			{ id: ID2, t: "downloadDirectory", dir: DIR_REF, path: at("Other") }
		])
		await flush()

		const [failing, cancelling] = client.of("downloadDirRecursively")

		failing?.reject(sdkError(fakeSdk.ErrorKind.Io, "Broken pipe (os error 32)"))
		registry.cancel([ID2])
		cancelling?.reject(sdkError(fakeSdk.ErrorKind.Cancelled))
		await round()

		expect(settled()).toMatchObject({ outcome: "error" })
		expect(settled(ID2)).toMatchObject({ outcome: "cancelled" })
		expect(state.dirs).toEqual(new Set([at("Projects"), at("Other")]))
	})

	it("two downloads of one file into one directory run one after the other", async () => {
		const { client, state, registry } = setup()

		registry.start([downloadFile(), downloadFile(ID2, at("a.txt"))])
		await flush()

		expect(client.of("downloadFileToPath")).toHaveLength(1)
		state.files.add(at(`${ID}.filendl`))
		client.last("downloadFileToPath").resolve()
		await flush()

		expect(client.of("downloadFileToPath")).toHaveLength(2)
		expect(client.last("downloadFileToPath").args[1]).toBe(at(`${ID2}.filendl`))
	})

	it("listTree returns tooMany past maxEntries and holds nothing", async () => {
		const { client, registry } = setup()
		const listed = registry.listTree({ listingId: LISTING, items: [{ ref: DIR_REF, name: "Projects" }], maxEntries: 2 })

		await flush()
		client.last("listDirRecursiveWithPaths").resolve({
			dirs: [],
			files: [
				{ path: "a.txt", file: ubrnFile() },
				{ path: "b.txt", file: ubrnFile() },
				{ path: "c.txt", file: ubrnFile() }
			]
		})

		await expect(listed).resolves.toEqual({ tooMany: 4 })
		expect(registry.active()).toBe(0)
		expect(vi.getTimerCount()).toBe(0)
	})

	it("a held listing stays, with no timer, until main releases it", async () => {
		const { client, registry } = setup()
		const listed = registry.listTree({ listingId: LISTING, items: [{ ref: DIR_REF, name: "Projects" }], maxEntries: 100 })

		await flush()
		client
			.last("listDirRecursiveWithPaths")
			.resolve({ dirs: [{ path: "a", dir: ubrnDir() }], files: [{ path: "a/b.txt", file: ubrnFile() }] })

		await expect(listed).resolves.toEqual({
			entries: [
				{ segments: ["Projects"], directory: true, size: 0, mtimeMs: null, listIndex: null, source: 0 },
				{ segments: ["Projects", "a"], directory: true, size: 0, mtimeMs: null, listIndex: null, source: 0 },
				{ segments: ["Projects", "a", "b.txt"], directory: false, size: 100_000, mtimeMs: 2, listIndex: 0, source: 0 }
			]
		})
		expect(vi.getTimerCount()).toBe(0)
		await vi.advanceTimersByTimeAsync(24 * 60 * 60_000)
		expect(registry.active()).toBe(1)

		registry.start([{ id: ID, t: "downloadListed", listingId: LISTING, index: 0, path: at("b.txt") }])
		await flush()
		expect(client.last("downloadFileToPath").args[1]).toBe(at(`${ID}.filendl`))

		registry.releaseTree(LISTING)
		registry.cancel([ID])
		client.last("downloadFileToPath").reject(sdkError(fakeSdk.ErrorKind.Cancelled))
		await round()

		expect(registry.active()).toBe(0)
		expect(vi.getTimerCount()).toBe(0)
	})

	it("a listing released while it runs is not held", async () => {
		const { client, registry } = setup()
		const listed = registry.listTree({ listingId: LISTING, items: [{ ref: DIR_REF, name: "Projects" }], maxEntries: 100 })

		await flush()
		registry.releaseTree(LISTING)
		client.last("listDirRecursiveWithPaths").resolve({ dirs: [], files: [{ path: "b.txt", file: ubrnFile() }] })
		await listed

		expect(registry.active()).toBe(0)
	})

	it("a release stops the SDK listing it is waiting on and answers without logging a failure", async () => {
		const { client, registry, warn } = setup()
		const listed = registry.listTree({
			listingId: LISTING,
			items: [
				{ ref: DIR_REF, name: "Projects" },
				{ ref: DIR_REF, name: "More" }
			],
			maxEntries: 100
		})

		await flush()

		const signal = (client.last("listDirRecursiveWithPaths").args[3] as { signal: AbortSignal }).signal

		expect(signal.aborted).toBe(false)
		registry.releaseTree(LISTING)

		expect(signal.aborted).toBe(true)
		await expect(listed).resolves.toEqual({ entries: [] })
		expect(client.of("listDirRecursiveWithPaths")).toHaveLength(1)
		expect(registry.active()).toBe(0)
		expect(warn).not.toHaveBeenCalled()
	})

	it("abortAll stops every listing in flight", async () => {
		const { client, registry } = setup()
		const first = registry.listTree({ listingId: LISTING, items: [{ ref: DIR_REF, name: "Projects" }], maxEntries: 100 })
		const second = registry.listTree({ listingId: ID, items: [{ ref: DIR_REF, name: "Other" }], maxEntries: 100 })

		await flush()
		registry.abortAll()

		expect(client.of("listDirRecursiveWithPaths").map(call => (call.args[3] as { signal: AbortSignal }).signal.aborted)).toEqual([
			true,
			true
		])
		await expect(Promise.all([first, second])).resolves.toEqual([{ entries: [] }, { entries: [] }])
	})

	it("downloadListed reads the held listing and an unknown index settles invalidItem", async () => {
		const { client, state, registry, settled } = setup()
		const listed = registry.listTree({
			listingId: LISTING,
			items: [
				{ ref: DIR_REF, name: "Projects" },
				{ ref: FILE_REF, name: "a.txt" }
			],
			maxEntries: 100
		})

		await flush()
		client.last("listDirRecursiveWithPaths").resolve({ dirs: [], files: [{ path: "b.txt", file: ubrnFile() }] })
		const result = await listed

		expect("entries" in result ? result.entries.at(-1) : result).toEqual({
			segments: ["a.txt"],
			directory: false,
			size: 100_000,
			mtimeMs: 2,
			listIndex: null,
			source: 1
		})

		const temp = path.resolve("drag", "b.txt")

		registry.start([
			{ id: ID, t: "downloadListed", listingId: LISTING, index: 0, path: temp },
			{ id: ID2, t: "downloadListed", listingId: LISTING, index: 5, path: path.resolve("drag", "c.txt") }
		])
		await flush()

		const call = client.last("downloadFileToPath")

		expect(call.args[0]).toEqual({ tag: "File", inner: [ubrnFile()] })
		state.files.add(path.resolve("drag", `${ID}.filendl`))
		call.resolve()
		await round()

		expect(settled()).toEqual({ k: "settled", id: ID, outcome: "done", savedPath: temp })
		expect(settled(ID2)).toMatchObject({ outcome: "error", error: { code: "invalidItem" } })
	})

	it("abortAll aborts every running transfer and posts nothing", async () => {
		const { client, registry, posts } = setup()

		registry.start([downloadFile(), downloadFile(ID2, path.resolve("other", "a.txt"))])
		await flush()
		registry.abortAll()
		expect(client.of("downloadFileToPath")).toHaveLength(2)

		for (const call of client.of("downloadFileToPath")) {
			expect((futureOf(call).abortSignal as FakeManagedAbortSignal).aborted()).toBe(true)
			call.reject(sdkError(fakeSdk.ErrorKind.Cancelled))
		}

		await round()
		await round()

		expect(posts).toEqual([])
		expect(vi.getTimerCount()).toBe(0)
	})

	it("abortAll, then calls that resolve, posts nothing", async () => {
		const { client, state, registry, posts, quarantine } = setup()

		registry.start([downloadFile(), downloadFile(ID2, at("b.txt"))])
		await flush()
		registry.abortAll()
		state.files.add(at(`${ID}.filendl`))
		state.files.add(at(`${ID2}.filendl`))

		for (const call of client.of("downloadFileToPath")) {
			call.resolve()
		}

		await round()
		await round()

		expect(posts).toEqual([])
		expect(quarantine.mark).not.toHaveBeenCalled()
		expect(vi.getTimerCount()).toBe(0)
	})

	it("reports an unauthenticated failure again after the next start", async () => {
		const { client, registry, onAuthFailed } = setup()

		registry.start([downloadFile()])
		await flush()
		client.last("downloadFileToPath").reject(sdkError(fakeSdk.ErrorKind.Unauthenticated))
		await round()
		registry.start([downloadFile(ID2)])
		await flush()
		client.last("downloadFileToPath").reject(sdkError(fakeSdk.ErrorKind.Unauthenticated))
		await round()

		expect(onAuthFailed).toHaveBeenCalledTimes(2)
	})

	it("splits a round past TRANSFER_EVENTS_MAX events into several posts", async () => {
		const { registry, posts, events } = setup()
		const specs = Array.from({ length: TRANSFER_EVENTS_MAX + 1 }, (_, n) =>
			downloadFile(`${String(n).padStart(8, "0")}-0000-4000-8000-000000000000`, at(String(n), "a.txt"))
		)

		registry.start(specs)
		registry.cancel(specs.map(spec => spec.id))
		await round()

		expect(posts.length).toBeGreaterThan(1)
		expect(posts.every(message => message.t === "transfers" && message.events.length <= TRANSFER_EVENTS_MAX)).toBe(true)
		expect(events().filter(event => event.k === "settled")).toHaveLength(TRANSFER_EVENTS_MAX + 1)
	})

	it("progress while a listing is held posts after one interval, not at the listing's expiry", async () => {
		const { client, registry, posts } = setup()
		const listed = registry.listTree({ listingId: LISTING, items: [{ ref: DIR_REF, name: "Projects" }], maxEntries: 100 })

		await flush()
		client.last("listDirRecursiveWithPaths").resolve({ dirs: [], files: [{ path: "b.txt", file: ubrnFile() }] })
		await listed
		registry.start([downloadFile()])
		await flush()
		;(client.last("downloadFileToPath").args[2] as { onUpdate(bytes: bigint): void }).onUpdate(10n)
		await round()

		expect(posts).toEqual([{ t: "transfers", events: [{ k: "progress", id: ID, size: 100_000, bytes: 10 }] }])
		expect(registry.active()).toBe(2)
	})

	it("a committed file and each directory batch are marked by quarantine", async () => {
		const { client, state, registry, quarantine } = setup()

		registry.start([downloadFile(), { id: ID2, t: "downloadDirectory", dir: DIR_REF, path: at("Projects") }])
		await flush()
		state.files.add(at(`${ID}.filendl`))
		client.last("downloadFileToPath").resolve()

		const download = client.last("downloadDirRecursively")

		;(download.args[1] as JsDirDownloadCallback).onDownloadUpdate(
			[dirAt(at("Projects", "sub"))],
			[fileAt(at("Projects", "sub", "x.txt"))],
			1n
		)
		download.resolve()
		await round()

		expect(quarantine.mark.mock.calls).toEqual([
			[[at("Projects", "sub", "x.txt")], [at("Projects", "sub")]],
			[[at("a.txt")], []]
		])
	})

	it("batches that arrive while a mark is in flight join one next mark, which the transfer waits for", async () => {
		const { client, registry, quarantine, settled } = setup()
		let release: () => void = () => undefined

		quarantine.mark.mockImplementationOnce(
			() =>
				new Promise<void>(resolve => {
					release = resolve
				})
		)
		registry.start([{ id: ID2, t: "downloadDirectory", dir: DIR_REF, path: at("Projects") }])
		await flush()

		const download = client.last("downloadDirRecursively")
		const update = (download.args[1] as JsDirDownloadCallback).onDownloadUpdate

		update([], [fileAt(at("Projects", "a"))], 1n)
		update([dirAt(at("Projects", "d"))], [fileAt(at("Projects", "b"))], 1n)
		update([], [fileAt(at("Projects", "c"))], 1n)
		download.resolve()
		await round()

		expect(quarantine.mark).toHaveBeenCalledTimes(1)
		expect(settled(ID2)).toBeUndefined()

		release()
		await round()

		expect(quarantine.mark.mock.calls).toEqual([
			[[at("Projects", "a")], []],
			[[at("Projects", "b"), at("Projects", "c")], [at("Projects", "d")]]
		])
		expect(settled(ID2)).toMatchObject({ outcome: "done" })
	})

	it("a quarantine failure is logged and the transfer still settles done", async () => {
		const { client, state, registry, quarantine, warn, settled } = setup()

		quarantine.mark.mockRejectedValue(new Error("EPERM"))
		registry.start([downloadFile()])
		await flush()
		state.files.add(at(`${ID}.filendl`))
		client.last("downloadFileToPath").resolve()
		await round()

		expect(settled()).toMatchObject({ outcome: "done" })
		expect(warn).toHaveBeenCalledWith(expect.stringContaining(at("a.txt")))
	})
})

const STORE = path.resolve("store", "files")
const offlineFileOf = () => ({ path: vi.fn((uuid: string) => path.join(STORE, uuid)), missing: vi.fn() })
const offlineDownload = (): Extract<NativeTransferSpec, { t: "downloadFile" }> => ({ ...downloadFile(), offline: true })
const TIMES = { atime: new Date("2015-01-03T00:00:00Z"), mtime: new Date("2015-01-02T00:00:00Z") }
const fsError = (code: string) => Object.assign(new Error(code), { code })

// A copy's io over the memory fs: no clone (`cloneError`), the source as given, the target added to the files.
function streamIo(state: { files: Set<string> }, source: () => Readable, cloneError = "ENOTSUP"): CopyRangeIo {
	return {
		copyFile: () => Promise.reject(fsError(cloneError)),
		stat: () => Promise.resolve({ size: 0, ...TIMES }),
		utimes: () => Promise.resolve(),
		createReadStream: source,
		createWriteStream: target => {
			state.files.add(target)

			return new Writable({
				write: (_chunk, _encoding, callback) => {
					callback()
				}
			})
		}
	}
}

describe("transfer registry: offline file downloads", () => {
	it("an offline download copies the store file into staging, commits and quarantines it", async () => {
		const offlineFile = offlineFileOf()
		const { client, copyRange, state, registry, quarantine, events, settled } = setup({
			offlineFile,
			copyRange: (_source, target, _signal, onBytes) => {
				state.files.add(target)
				void onBytes(100_000)

				return Promise.resolve()
			}
		})

		registry.start([offlineDownload()])
		await round()

		expect(copyRange).toHaveBeenCalledWith(
			path.join(STORE, FILE_UUID),
			at(`${ID}.filendl`),
			expect.any(AbortSignal),
			expect.any(Function)
		)
		expect(client.calls).toEqual([])
		expect(settled()).toEqual({ k: "settled", id: ID, outcome: "done", savedPath: at("a.txt") })
		expect(state.files).toEqual(new Set([at("a.txt")]))
		expect(quarantine.mark).toHaveBeenCalledWith([at("a.txt")], [])
		expect(events().find(event => event.k === "progress")).toMatchObject({ k: "progress", id: ID, size: 100_000, bytes: 100_000 })
		expect(offlineFile.missing).not.toHaveBeenCalled()
	})

	it("a copy without reflink streams with progress", async () => {
		const io = { createReadStream: () => Readable.from([Buffer.alloc(40_000), Buffer.alloc(60_000)]) }
		const chunks: number[] = []
		const { state, registry, settled, events } = setup({
			offlineFile: offlineFileOf(),
			copyRange: (source, target, signal, onBytes) => {
				const copy = createCopyRange(streamIo(state, io.createReadStream))

				return copy(source, target, signal, n => {
					chunks.push(n)

					return onBytes(n)
				})
			}
		})

		registry.start([offlineDownload()])
		await round()

		expect(chunks).toEqual([40_000, 60_000])
		expect(settled()).toMatchObject({ outcome: "done", savedPath: at("a.txt") })
		expect(events().find(event => event.k === "progress")).toMatchObject({ k: "progress", bytes: 100_000 })

		// Every volume that cannot clone streams.
		for (const code of ["EXDEV", "ENOSYS", "EINVAL", "ENOTTY"]) {
			const target = at(`${code}.filendl`)

			await createCopyRange(streamIo(state, () => Readable.from([Buffer.alloc(5)]), code))(
				"s",
				target,
				new AbortController().signal,
				() => undefined
			)

			expect(state.files.has(target), code).toBe(true)
		}

		// A clone counts its whole size at once.
		const cloned: number[] = []

		await createCopyRange({
			...streamIo(state, () => {
				throw new Error("no stream expected")
			}),
			copyFile: () => Promise.resolve(),
			stat: () => Promise.resolve({ size: 7, ...TIMES })
		})("s", "t", new AbortController().signal, n => {
			cloned.push(n)

			return undefined
		})

		expect(cloned).toEqual([7])
	})

	it("a cancel during a streamed copy stops it promptly and removes the staging file", async () => {
		const source = new Readable({ read: () => undefined })
		const { state, registry, settled } = setup({
			offlineFile: offlineFileOf(),
			copyRange: createCopyRange(streamIo({ files: new Set() }, () => source))
		})

		registry.start([offlineDownload()])
		await flush()
		// What the write stream made, in the memory fs.
		state.files.add(at(`${ID}.filendl`))
		source.push(Buffer.alloc(1000))
		await flush()
		registry.cancel([ID])
		await round()

		expect(settled()).toEqual({ k: "settled", id: ID, outcome: "cancelled" })
		expect(source.destroyed).toBe(true)
		expect(source.readableEnded).toBe(false)
		expect(state.files.has(at(`${ID}.filendl`))).toBe(false)
	})

	it("a paused streamed copy waits for the resume", async () => {
		const source = new Readable({ read: () => undefined })
		const written: number[] = []
		const { state, registry, settled } = setup({
			offlineFile: offlineFileOf(),
			copyRange: createCopyRange({
				...streamIo({ files: new Set() }, () => source),
				createWriteStream: () =>
					new Writable({
						write: (chunk: Buffer, _encoding, callback) => {
							written.push(chunk.length)
							callback()
						}
					})
			})
		})

		registry.start([offlineDownload()])
		await flush()
		state.files.add(at(`${ID}.filendl`))
		registry.setPaused([ID], true)
		source.push(Buffer.alloc(100_000))
		await flush()

		expect(written).toEqual([])

		registry.setPaused([ID], false)
		source.push(null)
		await round()

		expect(written).toEqual([100_000])
		expect(settled()).toMatchObject({ outcome: "done" })
	})

	it("a missing store copy is reported and downloads from the network", async () => {
		const offlineFile = offlineFileOf()
		const { client, state, registry, settled } = setup({
			offlineFile,
			copyRange: createCopyRange({
				...streamIo({ files: new Set() }, () => Readable.from([])),
				copyFile: () => Promise.reject(fsError("ENOENT")),
				stat: () => Promise.reject(fsError("ENOENT"))
			})
		})

		registry.start([offlineDownload()])
		await flush()

		expect(offlineFile.missing).toHaveBeenCalledWith(FILE_UUID)
		expect(client.last("downloadFileToPath").args[1]).toBe(at(`${ID}.filendl`))

		state.files.add(at(`${ID}.filendl`))
		client.last("downloadFileToPath").resolve()
		await round()

		expect(settled()).toMatchObject({ outcome: "done", savedPath: at("a.txt") })
	})

	it("a store copy of another size is reported and downloads from the network, its bytes taken back", async () => {
		const offlineFile = offlineFileOf()
		const { client, state, registry, settled, events } = setup({
			offlineFile,
			copyRange: (_source, target, _signal, onBytes) => {
				state.files.add(target)
				void onBytes(10)

				return Promise.resolve()
			}
		})

		registry.start([offlineDownload()])
		await flush()

		expect(offlineFile.missing).toHaveBeenCalledWith(FILE_UUID)
		// The partial copy is gone before the SDK writes the staging path.
		expect(state.files.has(at(`${ID}.filendl`))).toBe(false)

		state.files.add(at(`${ID}.filendl`))
		client.last("downloadFileToPath").resolve()
		await round()

		expect(settled()).toMatchObject({ outcome: "done" })
		expect(events().find(event => event.k === "progress")).toMatchObject({ k: "progress", bytes: 0 })
	})

	it("a missing store copy of an empty file is reported and downloads from the network", async () => {
		const offlineFile = offlineFileOf()
		const { client, state, registry, settled } = setup({
			offlineFile,
			copyRange: createCopyRange({
				...streamIo({ files: new Set() }, () => Readable.from([])),
				copyFile: () => Promise.reject(fsError("ENOENT")),
				stat: () => Promise.reject(fsError("ENOENT"))
			})
		})

		registry.start([{ ...offlineDownload(), file: ref("AnyFile.File", wasmFile(FILE_UUID, 0n)) }])
		await flush()

		expect(offlineFile.missing).toHaveBeenCalledWith(FILE_UUID)
		expect(client.last("downloadFileToPath").args[1]).toBe(at(`${ID}.filendl`))

		state.files.add(at(`${ID}.filendl`))
		client.last("downloadFileToPath").resolve()
		await round()

		expect(settled()).toMatchObject({ outcome: "done", savedPath: at("a.txt") })
	})

	it("a store copy that cannot be read mid-stream is reported and downloads from the network", async () => {
		const offlineFile = offlineFileOf()
		const source = new Readable({ read: () => undefined })
		const { client, state, registry, settled, events } = setup({
			offlineFile,
			copyRange: createCopyRange(streamIo({ files: new Set() }, () => source))
		})

		registry.start([offlineDownload()])
		await flush()
		state.files.add(at(`${ID}.filendl`))
		source.push(Buffer.alloc(1000))
		await flush()
		source.destroy(fsError("EIO"))
		await flush()

		expect(offlineFile.missing).toHaveBeenCalledWith(FILE_UUID)
		expect(state.files.has(at(`${ID}.filendl`))).toBe(false)

		state.files.add(at(`${ID}.filendl`))
		client.last("downloadFileToPath").resolve()
		await round()

		expect(settled()).toMatchObject({ outcome: "done" })
		expect(
			events()
				.filter(event => event.k === "progress")
				.at(-1)
		).toMatchObject({ bytes: 0 })
	})

	it("a streamed copy whose target fails is not reported as a missing store copy", async () => {
		const offlineFile = offlineFileOf()
		const { client, registry, settled } = setup({
			offlineFile,
			copyRange: createCopyRange({
				...streamIo({ files: new Set() }, () => Readable.from([Buffer.alloc(10), Buffer.alloc(10)])),
				createWriteStream: () =>
					new Writable({
						write: (_chunk, _encoding, callback) => {
							callback(fsError("ENOSPC"))
						}
					})
			})
		})

		registry.start([offlineDownload()])
		await round()

		expect(settled()).toMatchObject({ outcome: "error", error: { code: "localFull" } })
		expect(offlineFile.missing).not.toHaveBeenCalled()
		expect(client.calls).toEqual([])
	})

	it("a copy that fails on the target fails the download and removes the staging file", async () => {
		const offlineFile = offlineFileOf()
		const { client, state, registry, settled } = setup({
			offlineFile,
			copyRange: (_source, target) => {
				state.files.add(target)

				return Promise.reject(fsError("ENOSPC"))
			}
		})

		registry.start([offlineDownload()])
		await round()

		expect(settled()).toMatchObject({ outcome: "error" })
		expect(client.calls).toEqual([])
		expect(offlineFile.missing).not.toHaveBeenCalled()
		expect(state.files.has(at(`${ID}.filendl`))).toBe(false)
	})

	it("a uuid that is not a uuid never reaches a path", async () => {
		const offlineFile = offlineFileOf()
		const { client, copyRange, registry } = setup({ offlineFile })

		registry.start([{ ...offlineDownload(), file: ref("AnyFile.File", wasmFile("../../secret", 10n)) }])
		await flush()

		expect(offlineFile.path).not.toHaveBeenCalled()
		expect(copyRange).not.toHaveBeenCalled()
		expect(client.last("downloadFileToPath").args[1]).toBe(at(`${ID}.filendl`))
	})

	it("downloadStored copies the store file, commits it and quarantines it", async () => {
		const offlineFile = offlineFileOf()
		const target = path.resolve("open", "s-abc123", "a.txt")
		const { client, copyRange, state, registry, quarantine, events, settled } = setup({
			offlineFile,
			copyRange: (_source, staging, _signal, onBytes) => {
				state.files.add(staging)
				void onBytes(100_000)

				return Promise.resolve()
			}
		})

		state.files.add(path.join(STORE, FILE_UUID))
		state.sizes.set(path.join(STORE, FILE_UUID), 100_000)
		state.files.add(target)
		registry.start([{ id: ID, t: "downloadStored", uuid: FILE_UUID, path: target }])
		await round()

		expect(copyRange).toHaveBeenCalledWith(
			path.join(STORE, FILE_UUID),
			path.join(path.dirname(target), `${ID}.filendl`),
			expect.any(AbortSignal),
			expect.any(Function)
		)
		expect(client.calls).toEqual([])
		expect(settled()).toEqual({ k: "settled", id: ID, outcome: "done", savedPath: target })
		expect(state.files).toEqual(new Set([path.join(STORE, FILE_UUID), target]))
		expect(quarantine.mark).toHaveBeenCalledWith([target], [])
		expect(events().find(event => event.k === "progress")).toMatchObject({ size: 100_000, bytes: 100_000 })
		expect(offlineFile.missing).not.toHaveBeenCalled()
	})

	it("downloadStored of a copy gone from disk fails localMissing", async () => {
		const offlineFile = offlineFileOf()
		const target = path.resolve("open", "s-abc123", "a.txt")
		const { client, copyRange, state, registry, quarantine, settled } = setup({ offlineFile })

		registry.start([{ id: ID, t: "downloadStored", uuid: FILE_UUID, path: target }])
		await round()

		expect(copyRange).not.toHaveBeenCalled()
		expect(client.calls).toEqual([])
		expect(offlineFile.missing).toHaveBeenCalledWith(FILE_UUID)
		expect(settled()).toMatchObject({ outcome: "error", error: { code: "localMissing" } })
		expect(state.files).toEqual(new Set())
		expect(quarantine.mark).not.toHaveBeenCalled()
	})

	it("downloadStored of a copy that goes during the copy fails localMissing and removes the staging file", async () => {
		const offlineFile = offlineFileOf()
		const target = path.resolve("open", "s-abc123", "a.txt")
		const { state, registry, settled } = setup({
			offlineFile,
			copyRange: (_source, staging) => {
				state.files.add(staging)

				return Promise.reject(new CopySourceUnusable("ENOENT"))
			}
		})

		state.files.add(path.join(STORE, FILE_UUID))
		state.sizes.set(path.join(STORE, FILE_UUID), 10)
		registry.start([{ id: ID, t: "downloadStored", uuid: FILE_UUID, path: target }])
		await round()

		expect(offlineFile.missing).toHaveBeenCalledWith(FILE_UUID)
		expect(settled()).toMatchObject({ outcome: "error", error: { code: "localMissing" } })
		expect(state.files).toEqual(new Set([path.join(STORE, FILE_UUID)]))
	})

	it("downloadStored outside an open-copies session directory fails invalidItem", async () => {
		const offlineFile = offlineFileOf()
		const { client, copyRange, state, registry, settled, quarantine } = setup({ offlineFile })

		state.files.add(path.join(STORE, FILE_UUID))
		state.sizes.set(path.join(STORE, FILE_UUID), 10)

		for (const target of [
			path.resolve("open", "a.txt"),
			path.resolve("open", "s-abc123", "deeper", "a.txt"),
			path.resolve("elsewhere", "s-abc123", "a.txt"),
			path.resolve("open", "s-abc123", "..", "..", "a.txt"),
			path.resolve("open", "x-abc123", "a.txt")
		]) {
			registry.start([{ id: ID, t: "downloadStored", uuid: FILE_UUID, path: target }])
			await round()

			expect(settled(), target).toMatchObject({ outcome: "error", error: { code: "invalidItem" } })
		}

		expect(copyRange).not.toHaveBeenCalled()
		expect(client.calls).toEqual([])
		expect(offlineFile.path).not.toHaveBeenCalled()
		expect(quarantine.mark).not.toHaveBeenCalled()
	})

	it("downloadStored without a store fails invalidItem", async () => {
		const { client, copyRange, registry, settled } = setup({ offlineFile: null })

		registry.start([{ id: ID, t: "downloadStored", uuid: FILE_UUID, path: path.resolve("open", "a.txt") }])
		await round()

		expect(copyRange).not.toHaveBeenCalled()
		expect(client.calls).toEqual([])
		expect(settled()).toMatchObject({ outcome: "error", error: { code: "invalidItem" } })
	})

	it("offline is ignored when the host has no store", async () => {
		const { client, copyRange, registry } = setup({ offlineFile: null })

		registry.start([offlineDownload()])
		await flush()

		expect(copyRange).not.toHaveBeenCalled()
		expect(client.last("downloadFileToPath").args[1]).toBe(at(`${ID}.filendl`))
	})
})

describe("classifyTransfer", () => {
	it("names local failures from the SDK's io text and from node's codes", () => {
		const io = (message: string, platform: NodeJS.Platform) =>
			classifyTransfer(fakeTransferSdk, sdkError(fakeSdk.ErrorKind.Io, message), platform).code

		expect(io("No such file or directory (os error 2)", "darwin")).toBe("localMissing")
		expect(io("Permission denied (os error 13)", "linux")).toBe("localDenied")
		expect(io("No space left on device (os error 28)", "linux")).toBe("localFull")
		expect(io("Broken pipe (os error 32)", "linux")).toBe("unknown")
		expect(io("The system cannot find the path specified. (os error 3)", "win32")).toBe("localMissing")
		expect(io("Access is denied. (os error 5)", "win32")).toBe("localDenied")
		expect(io("The process cannot access the file because it is being used by another process. (os error 32)", "win32")).toBe(
			"localInUse"
		)
		expect(io("There is not enough space on the disk. (os error 112)", "win32")).toBe("localFull")
		expect(classifyTransfer(fakeTransferSdk, Object.assign(new Error("x"), { code: "ENOSPC" })).code).toBe("localFull")
		expect(classifyTransfer(fakeTransferSdk, new TransferCommitError("localInUse", "in use")).code).toBe("localInUse")
	})

	it("reads io codes as Win32 error codes on win32 only", () => {
		const io = (os: number, platform: NodeJS.Platform) =>
			classifyTransfer(fakeTransferSdk, sdkError(fakeSdk.ErrorKind.Io, `x (os error ${String(os)})`), platform).code

		expect([32, 33, 39, 112, 16].map(os => io(os, "win32"))).toEqual(["localInUse", "localInUse", "localFull", "localFull", "unknown"])
		expect([32, 33, 39, 112, 16].map(os => io(os, "linux"))).toEqual(["unknown", "unknown", "unknown", "unknown", "localInUse"])
		expect([32, 33, 39, 112, 16].map(os => io(os, "darwin"))).toEqual(["unknown", "unknown", "unknown", "unknown", "localInUse"])
		expect([2, 20, 1, 13, 30, 28].map(os => io(os, "darwin"))).toEqual([
			"localMissing",
			"localMissing",
			"localDenied",
			"localDenied",
			"localDenied",
			"localFull"
		])
		expect([2, 3, 5].map(os => io(os, "win32"))).toEqual(["localMissing", "localMissing", "localDenied"])
	})

	it("maps a full account to storageFull and keeps the kind name", () => {
		expect(classifyTransfer(fakeTransferSdk, sdkError(fakeSdk.ErrorKind.MaxStorageReached, "full"))).toEqual({
			code: "storageFull",
			kind: "MaxStorageReached",
			message: "full"
		})
	})
})

describe("native host", () => {
	it("transfer ops are answered before the sync engine opens", async () => {
		const client = new FakeTransferClient()
		const listeners: ((message: { data: unknown }) => void)[] = []
		const posts: FromNative[] = []
		const offlineDir = fs.mkdtempSync(path.join(os.tmpdir(), "native-transfers-offline-"))

		onTestFinished(() => {
			fs.rmSync(offlineDir, { recursive: true, force: true })
		})
		hoisted.client = client

		const { startHost } = await import("../native/index.ts")

		startHost(
			{
				on: (_event, listener) => {
					listeners.push(listener)
				},
				postMessage: message => {
					posts.push(message)
				}
			},
			vi.fn()
		)

		const send = (data: unknown) => {
			for (const listener of listeners) {
				listener({ data })
			}
		}

		send({
			t: "init",
			addonPath: path.resolve("addon.node"),
			dir: path.resolve("user"),
			session: "s",
			logLevel: "Info",
			holdRemotes: [],
			macAddonPath: null,
			speed: SPEED,
			filesAtOnce: FILES_AT_ONCE,
			offlineDir,
			openCopiesDir: path.join(offlineDir, "open-copies")
		})
		await flush()
		send({ t: "call", id: 1, op: "transfersStart", args: { specs: [downloadFile()] } })
		send({ t: "call", id: 2, op: "listPairs", args: {} })
		await flush()

		expect(posts).toContainEqual({ t: "reply", id: 1, ok: true, value: null })
		expect(posts).toContainEqual({ t: "reply", id: 2, ok: false, error: { code: "hostUnavailable" } })
		expect(client.of("downloadFileToPath")).toHaveLength(1)
	})
})

// Over real files: the store's copy carries the cloud file's modified date.
describe("createCopyRange", () => {
	let dir: string
	let source: string
	let target: string

	beforeEach(() => {
		vi.useRealTimers()
		dir = fs.mkdtempSync(path.join(os.tmpdir(), "filen-copy-range-"))
		source = path.join(dir, "source")
		target = path.join(dir, "target")
		fs.writeFileSync(source, "content")
		fs.utimesSync(source, TIMES.atime, TIMES.mtime)
	})

	afterEach(() => {
		fs.rmSync(dir, { recursive: true, force: true })
	})

	const realIo: CopyRangeIo = {
		copyFile: () => Promise.reject(fsError("ENOSYS")),
		stat: fs.promises.stat,
		utimes: fs.promises.utimes,
		createReadStream: fs.createReadStream,
		createWriteStream: fs.createWriteStream
	}
	const copy = (io: Partial<CopyRangeIo>, bytes: number[] = []) =>
		createCopyRange({ ...realIo, ...io })(source, target, new AbortController().signal, n => {
			bytes.push(n)

			return undefined
		})

	it.each([
		["streamed", {}],
		["cloned", { copyFile: (from: string, to: string) => fs.promises.writeFile(to, fs.readFileSync(from)) }]
	])("a %s copy keeps the source's modified date", async (_kind, io) => {
		await copy(io)

		expect(fs.readFileSync(target, "utf8")).toBe("content")
		expect(fs.statSync(target).mtimeMs).toBe(TIMES.mtime.getTime())
	})

	it("a target that takes no times is still copied, even when the failure reads like a missing source", async () => {
		// The store dropped the source once it was copied.
		await copy({
			utimes: () => {
				fs.rmSync(source)

				return Promise.reject(fsError("ENOENT"))
			}
		})

		expect(fs.readFileSync(target, "utf8")).toBe("content")
	})

	it("a source whose times cannot be read is still copied", async () => {
		await copy({ stat: () => Promise.reject(fsError("EIO")) })

		expect(fs.readFileSync(target, "utf8")).toBe("content")
	})

	it("clones through the macOS addon, counted at once, without reading the source", async () => {
		const copyFile = vi.fn(() => Promise.reject(fsError("ENOSYS")))
		const cloneFile = vi.fn((from: string, to: string) => fs.promises.copyFile(from, to))
		const bytes: number[] = []

		await copy(
			{
				copyFile: cloningCopyFile({ cloneFile }, copyFile),
				createReadStream: () => {
					throw new Error("no stream expected")
				}
			},
			bytes
		)

		expect(cloneFile).toHaveBeenCalledWith(source, target)
		expect(copyFile).not.toHaveBeenCalled()
		expect(bytes).toEqual([7])
	})

	it("copies as without the addon what clonefile cannot clone, or without the export", async () => {
		const refused = cloningCopyFile({ cloneFile: () => Promise.reject(fsError("cloneFailed")) }, realIo.copyFile)

		// A leftover of an earlier copy: clonefile refuses an existing target.
		fs.writeFileSync(target, "leftover, longer than the source")
		await copy({ copyFile: refused })

		expect(fs.readFileSync(target, "utf8")).toBe("content")
		expect(cloningCopyFile(null, realIo.copyFile)).toBe(realIo.copyFile)
		expect(cloningCopyFile({}, realIo.copyFile)).toBe(realIo.copyFile)
	})
})
