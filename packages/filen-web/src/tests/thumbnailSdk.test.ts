import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { AnyFile } from "@filen/sdk-rs"

// The thumbnail SDK's lifecycle over fake workers: started on the first decode, ended once idle, at sign-out and at
// any session change, and never asked for a session by a public link's decode. The SDK worker only hands over its
// module and its session; no decode reaches it.

const { wrap, sdkApi, BLOB } = vi.hoisted(() => ({
	wrap: vi.fn(),
	BLOB: { apiKey: "key-1" },
	sdkApi: {
		wasmModule: vi.fn(() => Promise.resolve(null)),
		toStringified: vi.fn<() => Promise<unknown>>()
	}
}))

class FakeWorker extends EventTarget {
	public readonly terminate = vi.fn()
}

const workers: FakeWorker[] = []

vi.mock("@/workers/thumbnail.worker.ts?worker", () => ({
	default: class extends FakeWorker {
		public constructor() {
			super()
			workers.push(this)
		}
	}
}))
vi.mock("comlink", async importOriginal => ({ ...(await importOriginal<typeof import("comlink")>()), wrap }))
vi.mock("@/lib/appUpdate", () => ({ recoverIfNewerBuild: vi.fn() }))
vi.mock("@/lib/sdk/client", () => ({ sdkApi }))
vi.mock("@/features/settings/lib/transferConfig", () => ({ getAppliedTransferConfig: () => ({ concurrency: 16, maxConcurrentFiles: 2 }) }))

const { releaseProxy: RELEASE } = await import("comlink")
const { thumbnailSdk, releaseIdleThumbnailSdk, setThumbnailOfflineSource } = await import("@/lib/sdk/thumbnailSdk")
const { releaseAllPreviewWorkers } = await import("@/lib/workers/ownedWorker")
const { runPreviewDisposers } = await import("@/lib/workers/previewDisposers")
const { trackSessionEpoch } = await import("@/lib/sdk/sessionEpoch")
const { setSdkRejectionObserver } = await import("@/lib/sdk/sessionHealth")
const { setSdkNetworkOnline } = await import("@/lib/sdk/sdkNetwork")

const THUMB = { type: "thumbnail", bytes: new Uint8Array([1]), width: 1, height: 1, fromEmbeddedPreview: false }

function fakeRemote() {
	return {
		start: vi.fn(() => Promise.resolve()),
		adoptSession: vi.fn(() => Promise.resolve()),
		makeThumbnail: vi.fn(() => Promise.resolve(THUMB)),
		makeLinkedThumbnail: vi.fn(() => Promise.resolve(THUMB)),
		makeArtFromRange: vi.fn(() => Promise.resolve(THUMB)),
		cancel: vi.fn(() => Promise.resolve()),
		setOfflineMode: vi.fn((_offline: boolean) => Promise.resolve()),
		setOfflineFiles: vi.fn((_uuids: string[]) => Promise.resolve()),
		setNetworkOnline: vi.fn((_online: boolean) => Promise.resolve()),
		[RELEASE]: vi.fn()
	}
}

let remotes: ReturnType<typeof fakeRemote>[] = []
const FILE = { uuid: "f" } as unknown as AnyFile
// A session call through the SDK worker, as the page makes one (lib/sdk/client.ts wraps sdkApi the same way).
const session = trackSessionEpoch({ logout: () => Promise.resolve() })

beforeEach(() => {
	workers.length = 0
	remotes = []
	sdkApi.toStringified.mockResolvedValue(BLOB)
	wrap.mockImplementation(() => {
		const remote = fakeRemote()

		remotes.push(remote)

		return remote
	})
})

afterEach(() => {
	runPreviewDisposers()
	vi.clearAllMocks()
	vi.useRealTimers()
})

describe("thumbnail SDK lifecycle", () => {
	it("starts one worker on the first decode, with the session copied once, and reuses it", async () => {
		expect(workers).toHaveLength(0)

		await thumbnailSdk.makeThumbnail(FILE, 384, 768, 80)
		await thumbnailSdk.makeThumbnail(FILE, 384, 768, 80)

		expect(workers).toHaveLength(1)
		expect(remotes[0]?.start).toHaveBeenCalledOnce()
		expect(remotes[0]?.start).toHaveBeenCalledWith(null, 2, { concurrency: 16, maxConcurrentFiles: 2, thumbnailDecodeConcurrency: 3 })
		expect(remotes[0]?.adoptSession).toHaveBeenCalledOnce()
		expect(remotes[0]?.adoptSession).toHaveBeenCalledWith(BLOB, {
			concurrency: 16,
			maxConcurrentFiles: 2,
			thumbnailDecodeConcurrency: 3
		})
		expect(remotes[0]?.makeThumbnail).toHaveBeenCalledTimes(2)
	})

	it("terminates the worker once it has sat idle, and a later decode starts a fresh one", async () => {
		vi.useFakeTimers()

		await thumbnailSdk.makeThumbnail(FILE, 384, 768, 80)
		await vi.advanceTimersByTimeAsync(59_000)
		expect(workers[0]?.terminate).not.toHaveBeenCalled()
		await vi.advanceTimersByTimeAsync(1_000)
		expect(workers[0]?.terminate).toHaveBeenCalledOnce()

		await thumbnailSdk.makeThumbnail(FILE, 384, 768, 80)
		expect(workers).toHaveLength(2)
		expect(remotes[1]?.adoptSession).toHaveBeenCalledOnce()
	})

	it("terminates a busy worker at sign-out, rejecting its decode", async () => {
		wrap.mockImplementationOnce(() => {
			const remote = fakeRemote()

			remote.makeThumbnail.mockImplementation(() => new Promise(() => undefined))
			remotes.push(remote)

			return remote
		})

		const pending = thumbnailSdk.makeThumbnail(FILE, 384, 768, 80)

		await vi.waitFor(() => {
			expect(remotes[0]?.makeThumbnail).toHaveBeenCalled()
		})
		releaseAllPreviewWorkers()

		await expect(pending).rejects.toMatchObject({ name: "AbortError" })
		expect(workers[0]?.terminate).toHaveBeenCalledOnce()
	})

	it("ends the worker on a session change, so another sign-in never reuses the old session", async () => {
		await thumbnailSdk.makeThumbnail(FILE, 384, 768, 80)
		await session.logout()

		expect(workers[0]?.terminate).toHaveBeenCalledOnce()

		const next = { apiKey: "key-2" }

		sdkApi.toStringified.mockResolvedValue(next)
		await thumbnailSdk.makeThumbnail(FILE, 384, 768, 80)

		expect(workers).toHaveLength(2)
		expect(remotes[1]?.adoptSession).toHaveBeenCalledWith(next, expect.anything())
	})

	it("fails a decode whose session copy a session change overtook, and holds no copy", async () => {
		const copy = Promise.withResolvers<unknown>()

		sdkApi.toStringified.mockReturnValueOnce(copy.promise)

		const pending = thumbnailSdk.makeThumbnail(FILE, 384, 768, 80)

		await vi.waitFor(() => {
			expect(sdkApi.toStringified).toHaveBeenCalled()
		})
		await session.logout()
		copy.resolve(BLOB)

		await expect(pending).rejects.toBeDefined()
		expect(remotes[0]?.adoptSession).not.toHaveBeenCalled()
	})

	it("decodes a public link's file without a session, and keeps that worker across a session change", async () => {
		await thumbnailSdk.makeLinkedThumbnail(FILE, 384, 768, 80)
		await session.logout()

		expect(sdkApi.toStringified).not.toHaveBeenCalled()
		expect(remotes[0]?.adoptSession).not.toHaveBeenCalled()
		expect(workers[0]?.terminate).not.toHaveBeenCalled()
	})

	it("lets the app lock end an idle worker at once", async () => {
		await thumbnailSdk.makeThumbnail(FILE, 384, 768, 80)
		releaseIdleThumbnailSdk()

		expect(workers[0]?.terminate).toHaveBeenCalledOnce()
	})

	it("replaces a worker whose SDK failed to start", async () => {
		wrap.mockImplementationOnce(() => {
			const remote = fakeRemote()

			remote.start.mockRejectedValue(new Error("pool"))
			remotes.push(remote)

			return remote
		})

		await expect(thumbnailSdk.makeThumbnail(FILE, 384, 768, 80)).rejects.toBeDefined()
		expect(workers[0]?.terminate).toHaveBeenCalledOnce()
		await expect(thumbnailSdk.makeThumbnail(FILE, 384, 768, 80)).resolves.toEqual(THUMB)
		expect(workers).toHaveLength(2)
	})

	it("never hands a failed decode to the connectivity observer, even a network-class one", async () => {
		const observer = vi.fn()
		const off = setSdkRejectionObserver(observer)
		const network = { species: "sdk", kind: "Reqwest", label: "", message: "" }

		wrap.mockImplementationOnce(() => {
			const remote = fakeRemote()

			remote.makeThumbnail.mockRejectedValue(network)
			remotes.push(remote)

			return remote
		})

		await expect(thumbnailSdk.makeThumbnail(FILE, 384, 768, 80)).rejects.toBe(network)
		await Promise.resolve()

		expect(observer).not.toHaveBeenCalled()

		off()
	})
})

describe("thumbnail SDK art cancellation", () => {
	const RANGE = { offset: 0, size: 10 }
	const SIZE = { maxWidth: 1, maxHeight: 1, lossyQuality: 1 }

	it("forwards a cancel to the running worker", async () => {
		await thumbnailSdk.makeArtFromRange(FILE, RANGE, SIZE, "t1")
		thumbnailSdk.cancel("t1")

		expect(remotes[0]?.cancel).toHaveBeenCalledWith("t1")
	})

	it("never sends a decode whose cancel reached no worker", async () => {
		runPreviewDisposers()
		thumbnailSdk.cancel("t2")

		await expect(thumbnailSdk.makeArtFromRange(FILE, RANGE, SIZE, "t2")).rejects.toMatchObject({ name: "AbortError" })
		expect(remotes.at(-1)?.makeArtFromRange).not.toHaveBeenCalled()
	})
})

describe("thumbnail SDK offline state", () => {
	it("a worker that started before the offline source was set gets the mode once it is", async () => {
		await thumbnailSdk.makeLinkedThumbnail(FILE, 384, 768, 80)

		expect(remotes[0]?.setOfflineMode).not.toHaveBeenCalled()

		setThumbnailOfflineSource({ files: () => [], size: () => 0, offline: () => true })

		expect(remotes[0]?.setOfflineMode.mock.calls).toEqual([[true]])
		expect(remotes[0]?.setOfflineFiles).not.toHaveBeenCalled()
	})
})

describe("thumbnail SDK network state", () => {
	it("tells a started worker of each change, and a new worker only when it starts offline, before its start", async () => {
		await thumbnailSdk.makeLinkedThumbnail(FILE, 384, 768, 80)

		expect(remotes[0]?.setNetworkOnline).not.toHaveBeenCalled()

		setSdkNetworkOnline(false)

		expect(remotes[0]?.setNetworkOnline.mock.calls).toEqual([[false]])

		runPreviewDisposers()
		await thumbnailSdk.makeLinkedThumbnail(FILE, 384, 768, 80)

		const next = remotes.at(-1)

		expect(next?.setNetworkOnline.mock.calls).toEqual([[false]])
		expect(next?.setNetworkOnline.mock.invocationCallOrder[0]).toBeLessThan(next?.start.mock.invocationCallOrder[0] ?? 0)

		setSdkNetworkOnline(true)

		expect(next?.setNetworkOnline.mock.calls).toEqual([[false], [true]])
	})
})
