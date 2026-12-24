import { afterEach, describe, expect, it, vi } from "vitest"

// rasterDecode.ts's client-side contract: lazily spins up + memoizes a pool of two workers (never
// at module load), wraps each with Comlink, and forwards transform()/decodeRgba() calls through it. The worker
// itself is rasterDecode.worker.ts, which rasterDecode.worker.test.ts already pins over a real MessageChannel — this
// file only needs to prove rasterDecode.ts's OWN seam (lazy spin-up, memoization, retry-after-failure,
// transfer of a private copy, pass-through of the transform result/opts), so both the `?worker` constructor and
// Comlink.wrap are replaced with plain fakes rather than a second real worker boundary.

const { WorkerCtor, wrap, transformMock, decodeRgbaMock, transferSpy, terminateMock, releaseMock, recoverIfNewerBuild } = vi.hoisted(
	() => ({
		decodeRgbaMock: vi.fn(),
		recoverIfNewerBuild: vi.fn(),
		WorkerCtor: vi.fn(),
		wrap: vi.fn(),
		transformMock: vi.fn(),
		transferSpy: vi.fn(),
		terminateMock: vi.fn(),
		releaseMock: vi.fn()
	})
)

vi.mock("@/features/preview/workers/rasterDecode.worker.ts?worker", () => ({ default: WorkerCtor }))
vi.mock("@/lib/appUpdate", () => ({ recoverIfNewerBuild }))

// wrap() is faked (no real postMessage boundary here — that round trip, including genuine buffer
// detachment, is already proven by rasterDecode.worker.test.ts). transfer() stays real but spied on: it's
// rasterDecode.ts's own responsibility to mark the bytes as transferable with the right transfer
// list, which is what this file actually needs to pin.
vi.mock("comlink", async importOriginal => {
	const actual = await importOriginal<typeof import("comlink")>()

	return {
		...actual,
		wrap,
		transfer: (obj: unknown, transfers: readonly Transferable[]) => {
			transferSpy(obj, transfers)
			return actual.transfer(obj as never, transfers as Transferable[])
		}
	}
})

// The real worker's EventTarget, so a test can fire the error a missing worker file raises.
class FakeWorkerTarget extends EventTarget {
	fake = "worker-instance"
	terminate = terminateMock
}

async function freshModule() {
	vi.resetModules()
	WorkerCtor.mockReset()
	wrap.mockReset()
	transformMock.mockReset()
	recoverIfNewerBuild.mockReset()
	WorkerCtor.mockImplementation(function FakeWorker() {
		return new FakeWorkerTarget()
	})
	const { releaseProxy } = await import("comlink")
	decodeRgbaMock.mockReset()
	wrap.mockImplementation(() => ({ transform: transformMock, decodeRgba: decodeRgbaMock, [releaseProxy]: releaseMock }))
	const module = await import("@/features/preview/lib/rasterDecode")
	// The registry of the same module instance the pool registered its workers with.
	const { releaseAllPreviewWorkers } = await import("@/lib/workers/ownedWorker")

	return { ...module, releaseAllPreviewWorkers }
}

afterEach(() => {
	vi.clearAllMocks()
	vi.useRealTimers()
})

describe("transformHeicBytesOwned", () => {
	it("spins up the worker lazily — not constructed until the first call", async () => {
		await freshModule()

		expect(WorkerCtor).not.toHaveBeenCalled()
	})

	it("constructs the worker, wraps it with Comlink, and returns the resolved Blob", async () => {
		const { transformHeicBytesOwned } = await freshModule()
		const blob = new Blob(["jpeg"], { type: "image/jpeg" })
		transformMock.mockResolvedValue(blob)

		const result = await transformHeicBytesOwned(new Uint8Array([1, 2, 3]))

		expect(WorkerCtor).toHaveBeenCalledTimes(1)
		expect(wrap).toHaveBeenCalledWith(expect.objectContaining({ fake: "worker-instance" }))
		expect(result).toBe(blob)
	})

	it("checks for a newer build when the worker fails to start", async () => {
		const { transformHeicBytesOwned } = await freshModule()
		transformMock.mockResolvedValue(new Blob())

		await transformHeicBytesOwned(new Uint8Array([1]))

		const worker = WorkerCtor.mock.results[0]?.value as EventTarget | undefined

		expect(recoverIfNewerBuild).not.toHaveBeenCalled()
		worker?.dispatchEvent(new Event("error"))
		expect(recoverIfNewerBuild).toHaveBeenCalledTimes(1)
	})

	it("memoizes the worker across multiple calls — one spin-up for the tab session", async () => {
		const { transformHeicBytesOwned } = await freshModule()
		transformMock.mockResolvedValue(new Blob())

		await transformHeicBytesOwned(new Uint8Array([1]))
		await transformHeicBytesOwned(new Uint8Array([2]))

		expect(WorkerCtor).toHaveBeenCalledTimes(1)
		expect(wrap).toHaveBeenCalledTimes(1)
	})

	// The worker call takes bytes and nothing else: the encode-variant option existed only for the old
	// HEIC thumbnail generator, and thumbnails are the SDK's job now.
	it("passes nothing beyond the bytes", async () => {
		const { transformHeicBytesOwned } = await freshModule()
		transformMock.mockResolvedValue(new Blob())

		await transformHeicBytesOwned(new Uint8Array([1]))

		expect(transformMock.mock.calls[0]?.[1]).toBeUndefined()
	})

	it("does not cache a failed spin-up — the next call gets a fresh worker instead of staying broken", async () => {
		const { transformHeicBytesOwned } = await freshModule()
		WorkerCtor.mockImplementationOnce(function FailingWorker() {
			throw new Error("worker spin-up failed")
		})
		transformMock.mockResolvedValue(new Blob())

		await expect(transformHeicBytesOwned(new Uint8Array([1]))).rejects.toThrow("worker spin-up failed")
		await expect(transformHeicBytesOwned(new Uint8Array([2]))).resolves.toBeInstanceOf(Blob)

		expect(WorkerCtor).toHaveBeenCalledTimes(2)
	})

	it("propagates a transform rejection from the worker without retrying", async () => {
		const { transformHeicBytesOwned } = await freshModule()
		transformMock.mockRejectedValue(new Error("heic transform failed"))

		await expect(transformHeicBytesOwned(new Uint8Array([1]))).rejects.toThrow("heic transform failed")
		await expect(transformHeicBytesOwned(new Uint8Array([2]))).rejects.toThrow("heic transform failed")
		// One worker call per transform: a rejection is surfaced, never retried.
		expect(transformMock).toHaveBeenCalledTimes(2)
	})

	// Transform and RGBA decode share one libheif module per worker, and an aborted module fails every later call.
	it("ends a worker whose transform failed, so the next transform gets a fresh one", async () => {
		const { transformHeicBytesOwned } = await freshModule()

		transformMock.mockRejectedValueOnce(new Error("RuntimeError: Aborted(OOM)"))

		await expect(transformHeicBytesOwned(new Uint8Array([1]))).rejects.toThrow("Aborted(OOM)")

		transformMock.mockResolvedValue(new Blob())

		await expect(transformHeicBytesOwned(new Uint8Array([2]))).resolves.toBeInstanceOf(Blob)
		expect(terminateMock).toHaveBeenCalledOnce()
		expect(WorkerCtor).toHaveBeenCalledTimes(2)
	})

	it("answers null for a translucent image, keeping the worker", async () => {
		const { transformHeicBytesOwned } = await freshModule()

		transformMock.mockRejectedValueOnce(Object.assign(new Error("translucent"), { name: "TranslucentImageError" }))

		await expect(transformHeicBytesOwned(new Uint8Array([1]))).resolves.toBeNull()

		transformMock.mockResolvedValue(new Blob())

		await expect(transformHeicBytesOwned(new Uint8Array([2]))).resolves.toBeInstanceOf(Blob)
		expect(terminateMock).not.toHaveBeenCalled()
		expect(WorkerCtor).toHaveBeenCalledOnce()
	})

	// The upload path reads each file fresh and never touches the buffer again, so no copy is made.
	it("transfers an owned buffer as is, without copying it", async () => {
		const { transformHeicBytesOwned } = await freshModule()
		transformMock.mockResolvedValue(new Blob())
		const bytes = new Uint8Array([1, 2, 3])

		await transformHeicBytesOwned(bytes)

		expect(transformMock.mock.calls[0]?.[0]).toBe(bytes)
		expect(transferSpy).toHaveBeenCalledWith(bytes, [bytes.buffer])
	})
})

// libheif's wasm heap only ever grows, so an idle worker is torn down rather than kept for the session.
describe("heic worker lifetime", () => {
	it("terminates the worker once idle, and spins up a fresh one for the next transform", async () => {
		const { transformHeicBytesOwned } = await freshModule()
		vi.useFakeTimers()
		transformMock.mockResolvedValue(new Blob())

		await transformHeicBytesOwned(new Uint8Array([1]))
		await vi.advanceTimersByTimeAsync(29_999)

		expect(terminateMock).not.toHaveBeenCalled()

		await vi.advanceTimersByTimeAsync(1)

		expect(releaseMock).toHaveBeenCalledTimes(1)
		expect(terminateMock).toHaveBeenCalledTimes(1)

		await transformHeicBytesOwned(new Uint8Array([2]))

		expect(WorkerCtor).toHaveBeenCalledTimes(2)
	})

	it("never idles out while a transform is still running", async () => {
		const { transformHeicBytesOwned } = await freshModule()
		vi.useFakeTimers()
		let finish: (blob: Blob) => void = () => undefined
		transformMock.mockImplementation(
			() =>
				new Promise<Blob>(resolve => {
					finish = resolve
				})
		)

		const running = transformHeicBytesOwned(new Uint8Array([1]))

		await vi.advanceTimersByTimeAsync(60_000)

		expect(terminateMock).not.toHaveBeenCalled()

		finish(new Blob())
		await running
		await vi.advanceTimersByTimeAsync(30_000)

		expect(terminateMock).toHaveBeenCalledTimes(1)
	})

	// Sign-out does not wait for a decode: the worker holding this account's photo ends at once.
	it("is terminated at sign-out while busy, and its transform rejects as cancelled", async () => {
		const { transformHeicBytesOwned, releaseAllPreviewWorkers } = await freshModule()
		transformMock.mockImplementation(() => new Promise<Blob>(() => undefined))

		const running = transformHeicBytesOwned(new Uint8Array([1]))

		await vi.waitFor(() => {
			expect(transformMock).toHaveBeenCalledTimes(1)
		})
		releaseAllPreviewWorkers()

		await expect(running).rejects.toMatchObject({ name: "AbortError" })
		expect(terminateMock).toHaveBeenCalledTimes(1)
	})

	// A preview stepped past while its transform waited for a worker posts nothing at all.
	it("never posts a decode whose caller went away while it waited", async () => {
		const { transformHeicBytesOwned, decodeHeicRgba } = await freshModule()
		const finishers: ((blob: Blob) => void)[] = []
		transformMock.mockImplementation(
			() =>
				new Promise<Blob>(resolve => {
					finishers.push(resolve)
				})
		)

		const busy = [transformHeicBytesOwned(new Uint8Array([1])), transformHeicBytesOwned(new Uint8Array([2]))]
		const gone = new AbortController()
		const waiting = decodeHeicRgba(new Uint8Array([3]), gone.signal)

		await vi.waitFor(() => {
			expect(transformMock).toHaveBeenCalledTimes(2)
		})
		gone.abort()

		for (const finish of finishers) {
			finish(new Blob())
		}

		await Promise.all(busy)

		await expect(waiting).rejects.toThrow()
		expect(transformMock).toHaveBeenCalledTimes(2)
		expect(decodeRgbaMock).not.toHaveBeenCalled()
	})
})

// Two workers decode side by side; a third transform waits for one of them rather than queueing a copy
// of its file inside a busy worker.
describe("heic worker pool", () => {
	function held() {
		const finishers: ((blob: Blob) => void)[] = []

		transformMock.mockImplementation(
			() =>
				new Promise<Blob>(resolve => {
					finishers.push(resolve)
				})
		)

		return finishers
	}

	it("runs two transforms at once, each on its own worker, and holds a third until one frees", async () => {
		const { transformHeicBytesOwned } = await freshModule()
		const finishers = held()

		const first = transformHeicBytesOwned(new Uint8Array([1]))
		const second = transformHeicBytesOwned(new Uint8Array([2]))
		const third = transformHeicBytesOwned(new Uint8Array([3]))

		await vi.waitFor(() => {
			expect(transformMock).toHaveBeenCalledTimes(2)
		})
		await Promise.resolve()

		expect(WorkerCtor).toHaveBeenCalledTimes(2)
		expect(transformMock).toHaveBeenCalledTimes(2)

		finishers[0]?.(new Blob())
		await first

		await vi.waitFor(() => {
			expect(transformMock).toHaveBeenCalledTimes(3)
		})
		expect(WorkerCtor).toHaveBeenCalledTimes(2)

		finishers[1]?.(new Blob())
		finishers[2]?.(new Blob())

		await Promise.all([second, third])
	})

	it("keeps reusing one worker for transforms that never overlap", async () => {
		const { transformHeicBytesOwned } = await freshModule()
		transformMock.mockResolvedValue(new Blob())

		for (let i = 0; i < 4; i++) {
			await transformHeicBytesOwned(new Uint8Array([i]))
		}

		expect(WorkerCtor).toHaveBeenCalledTimes(1)
	})

	it("releases both workers on logout", async () => {
		const { transformHeicBytesOwned, releaseAllPreviewWorkers } = await freshModule()
		vi.useFakeTimers()
		const finishers = held()

		const both = [transformHeicBytesOwned(new Uint8Array([1])), transformHeicBytesOwned(new Uint8Array([2]))]

		await vi.waitFor(() => {
			expect(transformMock).toHaveBeenCalledTimes(2)
		})

		for (const finish of finishers) {
			finish(new Blob())
		}

		await Promise.all(both)
		releaseAllPreviewWorkers()

		expect(terminateMock).toHaveBeenCalledTimes(2)
		expect(releaseMock).toHaveBeenCalledTimes(2)
	})
})

describe("decodeRasterRgba", () => {
	// The preview keeps its downloaded bytes and hands the same Uint8Array to every decode of them.
	it("transfers a private copy of the input, leaving the caller's bytes intact", async () => {
		const { decodeRasterRgba } = await freshModule()
		decodeRgbaMock.mockImplementation((_format: string, sent: Uint8Array) => {
			structuredClone(sent, { transfer: [sent.buffer] })

			return Promise.resolve({ width: 1, height: 1, data: new Uint8ClampedArray(4), hasAlpha: false })
		})
		const bytes = new Uint8Array([1, 2, 3])

		await decodeRasterRgba("heic", bytes, Number.POSITIVE_INFINITY)
		await decodeRasterRgba("heic", bytes, Number.POSITIVE_INFINITY)

		const sent = decodeRgbaMock.mock.calls[0]?.[1] as Uint8Array
		expect(sent).not.toBe(bytes)
		expect(transferSpy).toHaveBeenCalledWith(sent, [sent.buffer])
		expect(Array.from(bytes)).toEqual([1, 2, 3])
	})

	it("ends a worker whose decode failed, so the next decode gets a fresh one", async () => {
		const { decodeRasterRgba } = await freshModule()

		decodeRgbaMock.mockRejectedValueOnce(new Error("RuntimeError: Aborted(OOM)"))

		await expect(decodeRasterRgba("jxl", new Uint8Array([1]), 100)).rejects.toThrow("Aborted(OOM)")

		decodeRgbaMock.mockResolvedValue({ width: 1, height: 1, data: new Uint8ClampedArray(4), hasAlpha: false })

		await expect(decodeRasterRgba("jxl", new Uint8Array([2]), 100)).resolves.toMatchObject({ width: 1 })
		expect(terminateMock).toHaveBeenCalledOnce()
		expect(WorkerCtor).toHaveBeenCalledTimes(2)
	})

	it("keeps a worker that only refused a header over the budget", async () => {
		const { decodeRasterRgba } = await freshModule()

		decodeRgbaMock.mockRejectedValueOnce(Object.assign(new Error("above the pixel budget"), { name: "RasterBudgetError" }))

		await expect(decodeRasterRgba("qoi", new Uint8Array([1]), 1)).rejects.toThrow("above the pixel budget")

		decodeRgbaMock.mockResolvedValue({ width: 1, height: 1, data: new Uint8ClampedArray(4), hasAlpha: false })

		await decodeRasterRgba("qoi", new Uint8Array([2]), 100)
		expect(terminateMock).not.toHaveBeenCalled()
		expect(WorkerCtor).toHaveBeenCalledTimes(1)
	})

	// A wasm heap never shrinks: one a large decode grew is not kept for the next picture.
	it("retires a worker after a decode that grew its heap past 128 MiB, and keeps it after a smaller one", async () => {
		const { decodeRasterRgba } = await freshModule()
		const decoded = (width: number, height: number) => ({ width, height, data: new Uint8ClampedArray(4), hasAlpha: false })

		// A 12 MP iPhone HEIC: about 70 MiB of libheif heap.
		decodeRgbaMock.mockResolvedValueOnce(decoded(4032, 3024))
		await decodeRasterRgba("heic", new Uint8Array([1]), Number.POSITIVE_INFINITY)
		expect(terminateMock).not.toHaveBeenCalled()

		// A 48 MP one: about 280 MiB.
		decodeRgbaMock.mockResolvedValueOnce(decoded(8064, 6048))
		await expect(decodeRasterRgba("heic", new Uint8Array([2]), Number.POSITIVE_INFINITY)).resolves.toMatchObject({ width: 8064 })
		expect(terminateMock).toHaveBeenCalledOnce()

		// QOI decodes in JS and leaves no heap behind, however large.
		decodeRgbaMock.mockResolvedValueOnce(decoded(8064, 6048))
		await decodeRasterRgba("qoi", new Uint8Array([3]), Number.POSITIVE_INFINITY)
		expect(terminateMock).toHaveBeenCalledOnce()
		expect(WorkerCtor).toHaveBeenCalledTimes(2)
	})
})
