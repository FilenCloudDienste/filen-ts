import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { AnyFile } from "@filen/sdk-rs"
import type { VideoProbe } from "@filen/shared/videos"
import type { DriveItem } from "@/features/drive/lib/item"
import { mergeProbe } from "@/features/videos/lib/probeService.logic"
import type { VideoEditRecipe, VideoSaveOutcome, VideoSourceInfo } from "@/features/preview/videoEdit/types"
import { newTextOverlay } from "@/features/preview/videoEdit/lib/recipe"

// client.ts's own seam: when it spins the preview worker up, what it forwards, the port it opens and cancels, plans
// answered from the pure plan, exports run as saves (startVideoSave) that outlive the editor, the iOS decoder
// hand-over, and teardown on dispose and logout. The worker, Comlink.wrap and the save are fakes, tested on their own.

const h = vi.hoisted(() => ({
	PreviewCtor: vi.fn(),
	wrap: vi.fn(),
	openRangePort: vi.fn(),
	cancelPreviewDownload: vi.fn(),
	probeRequest: vi.fn(),
	planExport: vi.fn(),
	startVideoSave: vi.fn(),
	encodeCapabilities: vi.fn(),
	ios: { value: false },
	terminated: 0
}))

vi.mock("@/features/preview/videoEdit/worker/preview.worker.ts?worker", () => ({ default: h.PreviewCtor }))
vi.mock("@/lib/appUpdate", () => ({ recoverIfNewerBuild: vi.fn() }))
vi.mock("@/lib/appleMobile", () => ({ isAppleMobile: () => h.ios.value }))
vi.mock("@/lib/sdk/client", () => ({ sdkApi: { openRangePort: h.openRangePort, cancelPreviewDownload: h.cancelPreviewDownload } }))
vi.mock("@/features/videos/lib/probeService", () => ({ probeService: { request: h.probeRequest } }))
vi.mock("@/features/preview/videoEdit/lib/plan", () => ({ planExport: h.planExport }))
vi.mock("@/features/preview/videoEdit/save", () => ({ startVideoSave: h.startVideoSave }))
vi.mock("@/features/preview/videoEdit/saveDeps", () => ({
	videoSaveDeps: () => ({ encodeCapabilities: h.encodeCapabilities, versioning: () => true, ios: () => h.ios.value })
}))
vi.mock("comlink", async importOriginal => {
	const actual = await importOriginal<typeof import("comlink")>()

	return { ...actual, wrap: h.wrap, transfer: <T>(value: T) => value, proxy: <T>(value: T) => value }
})

const INFO = { duration: 10, width: 1920, height: 1080, keyframes: new Float64Array([0, 2]) } as unknown as VideoSourceInfo
const RECIPE = { keep: [{ start: 0, end: 10 }], speed: 1, text: [] } as unknown as VideoEditRecipe
const FILE = { uuid: "file-uuid", size: 123_456n, decryptedMeta: { name: "clip.mp4" } } as unknown as AnyFile
const ITEM = { type: "file", data: FILE } as unknown as DriveItem
const PROBE = { v: 1, container: "mp4", index: "none", durationSec: 5, video: null, audio: [] } as unknown as VideoProbe

class FakeWorker extends EventTarget {
	public terminate(): void {
		h.terminated++
	}
}

function previewRemote() {
	return {
		open: vi.fn(() => Promise.resolve(INFO)),
		frameAt: vi.fn(() => Promise.resolve("bitmap")),
		stillAt: vi.fn(() => Promise.resolve("still")),
		filterThumbnails: vi.fn(() => Promise.resolve([{ filter: "vivid", bitmap: "thumb" }])),
		filmstrip: vi.fn(() => Promise.resolve([{ time: 1, bitmap: "still" }])),
		cancelFilmstrip: vi.fn(() => Promise.resolve()),
		watchWaveform: vi.fn(() => Promise.resolve()),
		unwatchWaveform: vi.fn(() => Promise.resolve()),
		suspendDecoding: vi.fn(() => Promise.resolve()),
		resumeDecoding: vi.fn(() => Promise.resolve()),
		close: vi.fn(() => Promise.resolve())
	}
}

interface FakeSave {
	finish: (outcome: VideoSaveOutcome) => void
	cancel: ReturnType<typeof vi.fn>
	detach: ReturnType<typeof vi.fn>
}

let preview: ReturnType<typeof previewRemote>
let saves: FakeSave[] = []
let workers: FakeWorker[] = []

async function load() {
	vi.resetModules()

	const { releaseProxy } = await import("comlink")

	preview = previewRemote()
	workers = []
	h.PreviewCtor.mockImplementation(function Preview() {
		const worker = new FakeWorker()

		workers.push(worker)

		return worker
	})
	// As comlink's own: every use after releaseProxy throws.
	h.wrap.mockImplementation(() => {
		let released = false
		const target = {
			...preview,
			[releaseProxy]: vi.fn(() => {
				released = true
			})
		}

		return new Proxy(target, {
			get(object, key, receiver) {
				if (released && key !== releaseProxy) {
					throw new Error("Proxy has been released and is not useable")
				}

				return Reflect.get(object, key, receiver) as unknown
			}
		})
	})

	return import("@/features/preview/videoEdit/client")
}

async function flush(): Promise<void> {
	for (let i = 0; i < 20; i++) {
		await Promise.resolve()
	}
}

beforeEach(() => {
	for (const mock of [
		h.PreviewCtor,
		h.wrap,
		h.openRangePort,
		h.cancelPreviewDownload,
		h.probeRequest,
		h.planExport,
		h.startVideoSave,
		h.encodeCapabilities
	]) {
		mock.mockReset()
	}

	h.openRangePort.mockResolvedValue(undefined)
	h.probeRequest.mockResolvedValue(mergeProbe(null, "full", PROBE, 1))
	h.encodeCapabilities.mockResolvedValue({ videoEncoder: true })
	h.planExport.mockReturnValue({ mode: "copy" })
	h.ios.value = false
	h.terminated = 0
	saves = []
	h.startVideoSave.mockImplementation(() => {
		const done = Promise.withResolvers<VideoSaveOutcome>()
		const save: FakeSave = {
			finish: done.resolve,
			cancel: vi.fn(() => {
				done.resolve({ status: "cancelled" })
			}),
			detach: vi.fn()
		}

		saves.push(save)

		return { id: "save", done: done.promise, cancel: save.cancel, detach: save.detach }
	})
})

afterEach(() => {
	vi.useRealTimers()
})

describe("createVideoEditClient", () => {
	it("starts nothing until asked, then opens the source once through one range port with the stored probe", async () => {
		const { createVideoEditClient } = await load()
		const client = createVideoEditClient({ item: ITEM })

		expect(h.PreviewCtor).not.toHaveBeenCalled()

		const [a, b] = await Promise.all([client.loadSource(), client.loadSource()])

		expect(a).toBe(INFO)
		expect(b).toBe(INFO)
		expect(h.PreviewCtor).toHaveBeenCalledTimes(1)
		expect(h.openRangePort).toHaveBeenCalledTimes(1)
		expect(h.probeRequest).toHaveBeenCalledTimes(1)
		expect(preview.open).toHaveBeenCalledTimes(1)
		expect(preview.open).toHaveBeenCalledWith(expect.objectContaining({ size: 123_456, probe: PROBE }))
		client.dispose()
	})

	it("takes a probe the caller holds, and refuses a directory", async () => {
		const { createVideoEditClient } = await load()
		const client = createVideoEditClient({ item: ITEM, probe: null })

		await client.loadSource()

		expect(h.probeRequest).not.toHaveBeenCalled()
		expect(preview.open).toHaveBeenCalledWith(expect.objectContaining({ probe: null }))
		expect(() => createVideoEditClient({ item: { type: "directory", data: {} } as unknown as DriveItem })).toThrow()
		client.dispose()
	})

	it("leaves the facts to the demuxer when only an outdated probe can be had", async () => {
		h.probeRequest.mockResolvedValue({ ...mergeProbe(null, "full", PROBE, 1), rev: 5 })

		const { createVideoEditClient } = await load()
		const client = createVideoEditClient({ item: ITEM })

		await client.loadSource()

		expect(preview.open).toHaveBeenCalledWith(expect.objectContaining({ probe: null }))
		client.dispose()
	})

	it("forwards frames, filmstrips and waveforms to the preview worker", async () => {
		const { createVideoEditClient } = await load()
		const client = createVideoEditClient({ item: ITEM })

		expect(await client.frameAt(2, RECIPE, 640)).toBe("bitmap")
		expect(preview.frameAt).toHaveBeenCalledWith(2, RECIPE, 640)
		expect(await client.filmstrip([1, 2], 48)).toEqual([{ time: 1, bitmap: "still" }])

		const onUpdate = vi.fn()
		const stop = client.waveform({ start: 0, end: 10 }, 200, onUpdate)

		await flush()

		expect(preview.watchWaveform).toHaveBeenCalledWith(expect.any(Number), { start: 0, end: 10 }, 200, expect.any(Function))

		const peaks = new Float32Array([0.5])
		const sent = (preview.watchWaveform.mock.calls[0] as unknown[] | undefined)?.[3] as (peaks: Float32Array) => void

		sent(peaks)
		expect(onUpdate).toHaveBeenCalledTimes(1)
		expect(onUpdate.mock.calls[0]?.[0]).toBe(peaks)

		stop()
		stop()
		await flush()

		expect(preview.unwatchWaveform).toHaveBeenCalledTimes(1)

		// Sent before the worker heard of the stop, arriving after it: another view's peaks.
		sent(new Float32Array([0.9]))
		expect(onUpdate).toHaveBeenCalledTimes(1)
		client.dispose()
	})

	it("supersedes a running filmstrip request with a newer one", async () => {
		const { createVideoEditClient } = await load()
		const client = createVideoEditClient({ item: ITEM })
		const first = Promise.withResolvers<unknown>()

		preview.filmstrip.mockImplementationOnce(() => first.promise as never)

		const pending = client.filmstrip([1], 48)

		await flush()
		await client.filmstrip([2], 48)

		expect(preview.cancelFilmstrip).toHaveBeenCalledTimes(1)
		first.resolve([])
		expect(await pending).toEqual([])
		client.dispose()
	})

	it("plans from the source, the encoders and the file's context, without a worker of its own", async () => {
		const { createVideoEditClient } = await load()
		const client = createVideoEditClient({ item: ITEM })

		expect(await client.plan(RECIPE)).toEqual({ mode: "copy" })
		expect(h.planExport).toHaveBeenCalledWith(RECIPE, INFO, { videoEncoder: true }, { name: "clip.mp4", versioning: true, ios: false })
		expect(h.PreviewCtor).toHaveBeenCalledTimes(1)
		client.dispose()
	})

	it("plans for the file's name as the preview shows it now, while that is the version it opened", async () => {
		const { createVideoEditClient } = await load()
		const client = createVideoEditClient({ item: ITEM })
		const named = (uuid: string): DriveItem =>
			({ ...ITEM, data: { ...ITEM.data, uuid, decryptedMeta: { name: "clip.mkv" } } }) as unknown as DriveItem

		for (const [current, name] of [
			[named(ITEM.data.uuid), "clip.mkv"],
			[named("newer"), "clip.mp4"]
		] as const) {
			await client.plan(RECIPE, current)
			expect(h.planExport.mock.lastCall?.[3]).toMatchObject({ name })
		}

		client.dispose()
	})

	it("exports as a save of the opened source and passes its outcome through", async () => {
		const { createVideoEditClient } = await load()
		const client = createVideoEditClient({ item: ITEM })
		const onProgress = vi.fn()
		const running = client.exportVideo(RECIPE, "copy", onProgress)

		await flush()

		expect(h.startVideoSave).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({ item: ITEM, recipe: RECIPE, info: INFO, target: "copy" }),
			onProgress
		)

		const request = h.startVideoSave.mock.calls[0]?.[1] as { copySuffix: (n: number) => string }

		expect(request.copySuffix(1)).not.toBe(request.copySuffix(2))

		saves[0]?.finish({ status: "remoteChanged", currentUuid: "other" })

		expect(await running.done).toEqual({ status: "remoteChanged", currentUuid: "other" })
		client.dispose()
	})

	it("saves the file as the preview shows it now, while that is the version it opened", async () => {
		const { createVideoEditClient } = await load()
		// Nested in a directory the user shares: listed without a stable id.
		const opened = { ...ITEM, type: "sharedFile", data: { ...ITEM.data, stableUUID: undefined } } as unknown as DriveItem
		const moved = { ...ITEM, data: { ...ITEM.data, parent: "elsewhere" } } as unknown as DriveItem
		const newer = { ...ITEM, data: { ...ITEM.data, uuid: "newer" } } as unknown as DriveItem
		const client = createVideoEditClient({ item: opened })

		for (const [current, saved] of [
			[moved, moved],
			[newer, opened]
		] as const) {
			h.startVideoSave.mockClear()
			client.exportVideo(RECIPE, "inPlace", vi.fn(), current)
			await flush()

			expect((h.startVideoSave.mock.calls[0]?.[1] as { item: DriveItem }).item).toBe(saved)
		}

		client.dispose()
	})

	it("ends an export that threw as a failed one", async () => {
		const { startVideoExport } = await load()

		h.startVideoSave.mockImplementationOnce(() => ({
			id: "save",
			done: Promise.reject(new Error("no answer")),
			cancel: vi.fn(),
			detach: vi.fn()
		}))

		const run = startVideoExport({ item: ITEM, name: "clip.mp4", recipe: RECIPE, info: INFO, target: "inPlace" })

		expect(await run.done).toEqual({ status: "error", code: "unknown" })
	})

	it("runs a kept save again without a preview worker, taking the decoder on iOS and giving it back", async () => {
		h.ios.value = true

		const { createVideoEditClient, startVideoExport } = await load()
		const open = createVideoEditClient({ item: ITEM, recipe: RECIPE })

		expect(open.initialRecipe).toBe(RECIPE)

		const run = startVideoExport({ item: ITEM, name: "clip.mp4", recipe: RECIPE, info: INFO, target: "copy" })

		expect(run.transferId()).toBeNull()
		await flush()

		expect(h.PreviewCtor).not.toHaveBeenCalled()
		expect(h.startVideoSave.mock.calls[0]?.[1]).toMatchObject({ item: ITEM, recipe: RECIPE, info: INFO, target: "copy" })
		expect(run.transferId()).toBe("save")
		expect(open.isDecodingSuspended()).toBe(true)

		saves[0]?.finish({ status: "error", code: "uploadFailed" })
		expect(await run.done).toEqual({ status: "error", code: "uploadFailed" })
		expect(open.isDecodingSuspended()).toBe(false)
		open.dispose()
	})

	it("runs a kept save with its text boxes held inside the output, as the editor does", async () => {
		const { startVideoExport } = await load()
		const kept = {
			...RECIPE,
			keep: [{ start: 0, end: 10 }],
			speed: 2,
			text: [newTextOverlay("cut", "Cut", 4, 10), newTextOverlay("hidden", "Hidden", 6, 10)]
		}

		startVideoExport({ item: ITEM, name: "clip.mp4", recipe: kept, info: INFO, target: "copy" })
		await flush()

		expect(h.startVideoSave.mock.calls[0]?.[1]).toMatchObject({ recipe: { text: [{ id: "cut", startSec: 4, endSec: 5 }] } })
	})

	it("cancels a save, and one cancelled before it started never starts", async () => {
		const { createVideoEditClient } = await load()
		const client = createVideoEditClient({ item: ITEM })
		const early = client.exportVideo(RECIPE, "copy", vi.fn())

		early.cancel()

		expect(await early.done).toEqual({ status: "cancelled" })
		expect(h.startVideoSave).not.toHaveBeenCalled()

		const later = client.exportVideo(RECIPE, "copy", vi.fn())

		await flush()
		later.cancel()

		expect(saves[0]?.cancel).toHaveBeenCalledTimes(1)
		expect(await later.done).toEqual({ status: "cancelled" })
		client.dispose()
	})

	it("detaches a save to its transfer row, and dispose never stops a running save", async () => {
		const { createVideoEditClient } = await load()
		const client = createVideoEditClient({ item: ITEM })
		const running = client.exportVideo(RECIPE, "inPlace", vi.fn())

		await flush()
		running.detachToTransfer()
		client.dispose()

		expect(saves[0]?.detach).toHaveBeenCalledTimes(1)
		expect(saves[0]?.cancel).not.toHaveBeenCalled()

		saves[0]?.finish({ status: "done", item: ITEM })
		expect(await running.done).toEqual({ status: "done", item: ITEM })

		// Detached before the save started: detached as soon as it does.
		const other = createVideoEditClient({ item: ITEM })
		const early = other.exportVideo(RECIPE, "copy", vi.fn())

		early.detachToTransfer()
		await flush()

		expect(saves[1]?.detach).toHaveBeenCalledTimes(1)
		other.dispose()
	})

	it("hands the preview's decoder to an export on iOS and takes it back after", async () => {
		h.ios.value = true

		const { createVideoEditClient } = await load()
		const client = createVideoEditClient({ item: ITEM })
		const running = client.exportVideo(RECIPE, "inPlace", vi.fn())

		await flush()

		expect(preview.suspendDecoding).toHaveBeenCalledTimes(1)
		expect(preview.resumeDecoding).not.toHaveBeenCalled()

		saves[0]?.finish({ status: "done", item: ITEM })
		await running.done
		await flush()

		expect(preview.resumeDecoding).toHaveBeenCalledTimes(1)
		client.dispose()
	})

	it("forwards filter thumbnails to the preview worker", async () => {
		const { createVideoEditClient } = await load()
		const client = createVideoEditClient({ item: ITEM })

		expect(await client.filterThumbnails(3, RECIPE, [null, "vivid"], 64)).toEqual([{ filter: "vivid", bitmap: "thumb" }])
		expect(preview.filterThumbnails).toHaveBeenCalledWith(3, RECIPE, [null, "vivid"], 64)
		client.dispose()
	})

	it("keeps the decoder handed over across editors on iOS, answering frame requests itself meanwhile", async () => {
		h.ios.value = true

		const { createVideoEditClient } = await load()
		const first = createVideoEditClient({ item: ITEM })
		const changes = vi.fn()

		first.onDecodingSuspendedChange(changes)

		const running = first.exportVideo(RECIPE, "inPlace", vi.fn())

		await flush()

		expect(first.isDecodingSuspended()).toBe(true)
		expect(changes).toHaveBeenLastCalledWith(true)
		await expect(first.frameAt(1, RECIPE, 640)).rejects.toMatchObject({ name: "AbortError" })
		await expect(first.filterThumbnails(1, RECIPE, [null], 64)).rejects.toMatchObject({ name: "AbortError" })
		expect(await first.filmstrip([1], 48)).toEqual([])
		expect(preview.frameAt).not.toHaveBeenCalled()

		// The editor closes; another opens on the file while the export runs: still suspended, and never resumed by
		// the first editor going away.
		first.dispose()

		const second = createVideoEditClient({ item: ITEM })

		expect(second.isDecodingSuspended()).toBe(true)
		expect(preview.resumeDecoding).not.toHaveBeenCalled()

		saves[0]?.finish({ status: "done", item: ITEM })
		await running.done
		await flush()

		expect(preview.resumeDecoding).toHaveBeenCalledTimes(1)
		expect(second.isDecodingSuspended()).toBe(false)
		// The first editor's listener went with it.
		expect(changes).toHaveBeenCalledTimes(1)
		second.dispose()
	})

	it("starts a preview worker spun up during an export suspended", async () => {
		h.ios.value = true

		const { createVideoEditClient } = await load()
		const exporting = createVideoEditClient({ item: ITEM })
		const running = exporting.exportVideo(RECIPE, "inPlace", vi.fn())

		await flush()
		exporting.dispose()

		// The worker goes (here at once); the next editor gets a new one.
		const { releaseVideoEditWorkers } = await import("@/features/preview/videoEdit/client")

		releaseVideoEditWorkers()
		preview.suspendDecoding.mockClear()

		const next = createVideoEditClient({ item: ITEM })

		await next.loadSource()

		expect(preview.suspendDecoding).toHaveBeenCalledTimes(1)
		expect(preview.suspendDecoding.mock.invocationCallOrder[0]).toBeLessThan(preview.open.mock.invocationCallOrder.at(-1) ?? 0)

		saves[0]?.finish({ status: "done", item: ITEM })
		await running.done
		next.dispose()
	})

	it("never starts a save cancelled while the decoder was being handed over", async () => {
		h.ios.value = true

		const { createVideoEditClient } = await load()
		const client = createVideoEditClient({ item: ITEM })

		await client.loadSource()

		const handedOver = Promise.withResolvers<undefined>()

		preview.suspendDecoding.mockImplementationOnce(() => handedOver.promise)

		const running = client.exportVideo(RECIPE, "inPlace", vi.fn())

		await flush()
		running.cancel()
		handedOver.resolve(undefined)

		expect(await running.done).toEqual({ status: "cancelled" })
		expect(h.startVideoSave).not.toHaveBeenCalled()
		await flush()
		expect(client.isDecodingSuspended()).toBe(false)
		client.dispose()
	})

	it("starts an iOS export whose decoder hand-over never answers once the worker is lost", async () => {
		h.ios.value = true

		const { createVideoEditClient } = await load()
		const client = createVideoEditClient({ item: ITEM })

		await client.loadSource()
		preview.suspendDecoding.mockImplementationOnce(() => new Promise<undefined>(() => undefined))

		const running = client.exportVideo(RECIPE, "inPlace", vi.fn())

		await flush()
		expect(h.startVideoSave).not.toHaveBeenCalled()

		workers[0]?.dispatchEvent(new Event("error"))
		await flush()

		expect(h.startVideoSave).toHaveBeenCalledTimes(1)
		saves[0]?.finish({ status: "done", item: ITEM })
		expect(await running.done).toEqual({ status: "done", item: ITEM })
		client.dispose()
	})

	it("closes the source and its port on dispose, and the worker once idle", async () => {
		vi.useFakeTimers()

		const { createVideoEditClient } = await load()
		const client = createVideoEditClient({ item: ITEM })

		await client.loadSource()
		client.dispose()
		await vi.advanceTimersByTimeAsync(0)

		expect(preview.close).toHaveBeenCalledTimes(1)
		expect(h.cancelPreviewDownload).toHaveBeenCalledTimes(1)
		expect(h.terminated).toBe(0)

		await vi.advanceTimersByTimeAsync(30_000)

		expect(h.terminated).toBe(1)
		await expect(client.frameAt(0, RECIPE, 10)).rejects.toThrow(/disposed/)
	})

	it("rejects a frame in flight when the worker is lost, and asks the next one of a fresh worker with the source reopened", async () => {
		const { createVideoEditClient, PreviewWorkerLostError } = await load()
		const client = createVideoEditClient({ item: ITEM })

		preview.frameAt.mockImplementationOnce(() => new Promise<never>(() => undefined))

		const inFlight = client.frameAt(1, RECIPE, 640)

		await flush()
		workers[0]?.dispatchEvent(new Event("error"))

		await expect(inFlight).rejects.toBeInstanceOf(PreviewWorkerLostError)
		// The lost worker's range port is cancelled with it.
		expect(h.cancelPreviewDownload).toHaveBeenCalledTimes(1)
		expect(h.terminated).toBe(1)

		expect(await client.frameAt(2, RECIPE, 640)).toBe("bitmap")
		expect(h.PreviewCtor).toHaveBeenCalledTimes(2)
		expect(h.openRangePort).toHaveBeenCalledTimes(2)
		expect(preview.open).toHaveBeenCalledTimes(2)
		client.dispose()
	})

	it("ends its use of a lost worker, so dispose afterwards closes the port and the next worker idles out", async () => {
		vi.useFakeTimers()

		const { createVideoEditClient } = await load()
		const client = createVideoEditClient({ item: ITEM })

		await client.loadSource()
		workers[0]?.dispatchEvent(new Event("error"))
		await vi.advanceTimersByTimeAsync(0)

		// Reacquired, then closed: both ports cancelled, and the second worker goes once idle.
		await client.loadSource()
		client.dispose()
		await vi.advanceTimersByTimeAsync(0)

		expect(h.cancelPreviewDownload).toHaveBeenCalledTimes(2)
		expect(h.terminated).toBe(1)

		await vi.advanceTimersByTimeAsync(30_000)

		expect(h.terminated).toBe(2)
	})

	it("disposes cleanly after its worker was lost", async () => {
		const { createVideoEditClient } = await load()
		const client = createVideoEditClient({ item: ITEM })

		await client.loadSource()
		workers[0]?.dispatchEvent(new Event("error"))
		await flush()

		expect(() => {
			client.dispose()
		}).not.toThrow()
		await flush()

		expect(h.cancelPreviewDownload).toHaveBeenCalledTimes(1)
		expect(preview.close).not.toHaveBeenCalled()
	})

	it("ends every client and the worker at logout", async () => {
		const { createVideoEditClient, releaseVideoEditWorkers } = await load()
		const client = createVideoEditClient({ item: ITEM })

		await client.loadSource()
		releaseVideoEditWorkers()
		await flush()

		expect(preview.close).toHaveBeenCalledTimes(1)
		expect(h.terminated).toBe(1)
	})
})
