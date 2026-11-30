// @vitest-environment jsdom

// The page's mirror of the desktop offline store: its uuid sets, and their stored files pushed to the SDK worker and
// the thumbnail worker as deltas once each holds the whole set.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { AnyFile } from "@filen/sdk-rs"
import type { DesktopOfflineEvent, DesktopOfflineStatus, DesktopOfflineUuids } from "@filen/shared/desktop"

const { desktop, sdkApi, wrap, calls } = vi.hoisted(() => {
	const listeners: ((event: unknown) => void)[] = []
	const desktop: { listeners: typeof listeners; bridge: object | undefined } = {
		listeners,
		bridge: {
			offline: {
				onEvents: (callback: (event: unknown) => void) => {
					listeners.push(callback)

					return () => undefined
				}
			}
		}
	}

	return {
		calls: [] as string[],
		wrap: vi.fn(),
		desktop,
		sdkApi: {
			wasmModule: () => Promise.resolve(null),
			setOfflineFiles: vi.fn((_uuids: string[]) => Promise.resolve()),
			changeOfflineFiles: vi.fn((_added: string[], _removed: string[]) => Promise.resolve())
		}
	}
})

vi.mock("@/workers/thumbnail.worker.ts?worker", () => ({
	default: class extends EventTarget {
		public readonly terminate = vi.fn()
	}
}))
vi.mock("comlink", async importOriginal => ({ ...(await importOriginal<typeof import("comlink")>()), wrap }))
vi.mock("@/lib/appUpdate", () => ({ recoverIfNewerBuild: vi.fn() }))
vi.mock("@/lib/sdk/client", () => ({ sdkApi }))
vi.mock("@/features/settings/lib/transferConfig", () => ({ getAppliedTransferConfig: () => ({}) }))
vi.mock("@/lib/desktop", () => ({ desktopBridge: () => desktop.bridge }))

import { releaseProxy } from "comlink"
import { onlineManager } from "@tanstack/react-query"
import { act, renderHook } from "@testing-library/react"
import {
	isStoredFile,
	loadOffline,
	offlineMarks,
	onOfflineChanged,
	useOfflineHas,
	useOfflineStore
} from "@/features/offline/lib/offlineStore"
import { thumbnailSdk } from "@/lib/sdk/thumbnailSdk"
import { runPreviewDisposers } from "@/lib/workers/previewDisposers"

const STATUS: DesktopOfflineStatus = { items: 1, errors: 0, totalBytes: 10, syncing: false }
const NONE: DesktopOfflineUuids = { files: [], directories: [], roots: [] }
const FILE = { uuid: "f" } as unknown as AnyFile

function uuids(overrides: Partial<DesktopOfflineUuids>): DesktopOfflineUuids {
	return { ...NONE, ...overrides }
}

function emit(event: DesktopOfflineEvent): void {
	for (const listener of desktop.listeners) {
		listener(event)
	}
}

function snapshot(local: Partial<DesktopOfflineUuids>): void {
	emit({ t: "snapshot", status: STATUS, local: uuids(local) })
}

function change(added: Partial<DesktopOfflineUuids>, removed: Partial<DesktopOfflineUuids>, rows = true): void {
	emit({ t: "changed", status: STATUS, added: uuids(added), removed: uuids(removed), rows })
}

function fakeRemote(start: () => Promise<void> = () => Promise.resolve()) {
	const logged =
		(name: string) =>
		(...args: unknown[]): Promise<void> => {
			calls.push(`${name}${JSON.stringify(args)}`)

			return Promise.resolve()
		}

	return {
		start: vi.fn(start),
		setOfflineMode: vi.fn(logged("setOfflineMode")),
		setOfflineFiles: vi.fn(logged("setOfflineFiles")),
		changeOfflineFiles: vi.fn(logged("changeOfflineFiles")),
		makeLinkedThumbnail: vi.fn(logged("makeLinkedThumbnail")),
		[releaseProxy]: vi.fn()
	}
}

let remotes: ReturnType<typeof fakeRemote>[] = []
let nextStart: (() => Promise<void>) | undefined

const { setOfflineFiles, changeOfflineFiles } = sdkApi

beforeEach(() => {
	loadOffline()
	snapshot({})
	onlineManager.setOnline(true)
	runPreviewDisposers()
	remotes = []
	calls.length = 0
	nextStart = undefined
	wrap.mockImplementation(() => {
		const remote = fakeRemote(nextStart)

		remotes.push(remote)

		return remote
	})
	vi.clearAllMocks()
})

afterEach(() => {
	runPreviewDisposers()
	onlineManager.setOnline(true)
})

// A synced thumbnail worker: one decode started it.
async function startThumbnailWorker(): Promise<ReturnType<typeof fakeRemote>> {
	await thumbnailSdk.makeLinkedThumbnail(FILE, 1, 1, 80)

	const remote = remotes.at(-1)

	if (remote === undefined) {
		throw new Error("no thumbnail worker")
	}

	return remote
}

describe("offline store", () => {
	it("without the bridge nothing subscribes and marks are undefined", async () => {
		const bridge = desktop.bridge

		desktop.bridge = undefined
		vi.resetModules()

		try {
			const fresh = await import("@/features/offline/lib/offlineStore")
			const before = desktop.listeners.length

			fresh.loadOffline()

			expect(desktop.listeners).toHaveLength(before)
			expect(fresh.offlineMarks()).toBeUndefined()
			expect(fresh.isStoredFile("a")).toBe(false)
			expect(fresh.useOfflineStore.getState()).toEqual({ status: null, version: 0 })
			expect(setOfflineFiles).not.toHaveBeenCalled()
		} finally {
			desktop.bridge = bridge
		}
	})

	it("subscribes once however often it is loaded", () => {
		loadOffline()
		loadOffline()

		expect(desktop.listeners).toHaveLength(1)
	})

	it("a snapshot replaces the sets and posts the file list once to both workers", async () => {
		const remote = await startThumbnailWorker()
		const listener = vi.fn()
		const unsubscribe = onOfflineChanged(listener)

		snapshot({ files: ["a", "b"], directories: ["d"], roots: ["r"] })
		snapshot({ files: ["c"], directories: [], roots: ["r2"] })
		unsubscribe()

		const marks = offlineMarks()

		expect([...(marks?.files ?? [])]).toEqual(["c"])
		expect([...(marks?.directories ?? [])]).toEqual([])
		expect([...(marks?.roots ?? [])]).toEqual(["r2"])
		expect(isStoredFile("c")).toBe(true)
		expect(isStoredFile("a")).toBe(false)
		expect(setOfflineFiles.mock.calls).toEqual([[["a", "b"]], [["c"]]])
		expect(remote.setOfflineFiles.mock.calls).toEqual([[["a", "b"]], [["c"]]])
		expect(remote.changeOfflineFiles).not.toHaveBeenCalled()
		expect(listener).toHaveBeenCalledTimes(2)
		expect(useOfflineStore.getState().status).toEqual(STATUS)
	})

	it("a change posts only its deltas to both workers", async () => {
		const files = Array.from({ length: 100_000 }, (_, index) => `f${String(index)}`)

		snapshot({ files })

		const remote = await startThumbnailWorker()

		vi.clearAllMocks()
		change({ files: ["new"] }, { files: ["f0"] })

		expect(changeOfflineFiles.mock.calls).toEqual([[["new"], ["f0"]]])
		expect(remote.changeOfflineFiles.mock.calls).toEqual([[["new"], ["f0"]]])
		expect(setOfflineFiles).not.toHaveBeenCalled()
		expect(remote.setOfflineFiles).not.toHaveBeenCalled()
		expect(isStoredFile("new")).toBe(true)
		expect(isStoredFile("f0")).toBe(false)
		expect(offlineMarks()?.files.size).toBe(100_000)
	})

	it("a change without file uuids posts nothing to the workers", async () => {
		const remote = await startThumbnailWorker()
		const version = useOfflineStore.getState().version

		vi.clearAllMocks()
		change({ directories: ["d"], roots: ["d"] }, {})

		expect(offlineMarks()?.directories.has("d")).toBe(true)
		expect(useOfflineStore.getState().version).toBe(version + 1)

		// A status flip carries no uuids: only the status changes.
		const syncing = { ...STATUS, syncing: true }

		emit({ t: "changed", status: syncing, added: NONE, removed: NONE, rows: false })

		expect(useOfflineStore.getState()).toEqual({ status: syncing, version: version + 1 })
		expect(changeOfflineFiles).not.toHaveBeenCalled()
		expect(setOfflineFiles).not.toHaveBeenCalled()
		expect(remote.changeOfflineFiles).not.toHaveBeenCalled()
		expect(remote.setOfflineFiles).not.toHaveBeenCalled()
	})

	it("a thumbnail worker started later gets the mode and set before any delta; an empty set is not posted", async () => {
		const empty = await startThumbnailWorker()

		expect(empty.setOfflineMode.mock.calls).toEqual([[false]])
		expect(empty.setOfflineFiles).not.toHaveBeenCalled()
		runPreviewDisposers()
		calls.length = 0

		snapshot({ files: ["a"] })
		onlineManager.setOnline(false)

		const started = Promise.withResolvers<undefined>()

		nextStart = () => started.promise

		const decode = thumbnailSdk.makeLinkedThumbnail(FILE, 1, 1, 80)

		// Not synced yet: the delta waits in the set the worker is handed once started.
		change({ files: ["b"] }, {})
		started.resolve(undefined)
		await decode
		change({ files: ["c"] }, {})

		expect(calls).toEqual([
			"setOfflineMode[true]",
			'setOfflineFiles[["a","b"]]',
			`makeLinkedThumbnail${JSON.stringify([FILE, 1, 1, 80])}`,
			'changeOfflineFiles[["c"],[]]'
		])
	})

	it("going offline and back online reaches the thumbnail worker", async () => {
		const remote = await startThumbnailWorker()

		remote.setOfflineMode.mockClear()
		onlineManager.setOnline(false)
		onlineManager.setOnline(true)

		expect(remote.setOfflineMode.mock.calls).toEqual([[true], [false]])
	})

	it("useOfflineHas re-renders a row only when its own uuid flips", () => {
		let aRenders = 0
		let zRenders = 0
		const a = renderHook(() => {
			aRenders++

			return useOfflineHas("files", "a")
		})
		const z = renderHook(() => {
			zRenders++

			return useOfflineHas("files", "z")
		})

		act(() => {
			change({ files: ["a"] }, {})
		})
		act(() => {
			change({ files: ["b"] }, {})
		})

		expect(a.result.current).toBe(true)
		expect(z.result.current).toBe(false)
		expect(aRenders).toBe(2)
		expect(zRenders).toBe(1)
	})
})
