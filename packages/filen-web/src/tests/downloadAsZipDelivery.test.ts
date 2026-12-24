import { afterEach, describe, expect, it, vi } from "vitest"
import { streamsSafely, zipDelivery } from "@/features/drive/lib/downloadAsZip"
import { asErrorDTO } from "@/lib/sdk/errors"

const { triggerSwStreamDownload } = vi.hoisted(() => ({
	triggerSwStreamDownload: vi.fn<typeof import("@/features/drive/lib/saveDownload").triggerSwStreamDownload>()
}))

// A page without a save picker streams through the service worker; the one of the picked file is real.
vi.mock("@/features/drive/lib/saveDownload", async importOriginal => {
	const actual = await importOriginal<typeof import("@/features/drive/lib/saveDownload")>()

	return {
		...actual,
		canTransferStreams: () => true,
		assertSwControlled: vi.fn(),
		activeServiceWorker: () => Promise.resolve({}),
		saveStreamDownload: (name: string) =>
			actual.isFsaAvailable() ? actual.saveStreamDownload(name) : Promise.resolve(actual.swTarget(name)),
		triggerSwStreamDownload
	}
})

// A bulk Download as streams its archive through the service worker everywhere but Linux WebKit, which stops the
// page's requests while the download starts at a point the page cannot wait for.
describe("streamsSafely", () => {
	it.each([
		[
			"Safari on macOS",
			"Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Safari/605.1.15"
		],
		[
			"Safari on iOS",
			"Mozilla/5.0 (iPhone; CPU iPhone OS 26_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Mobile/15E148 Safari/604.1"
		],
		["Chrome on Linux", "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/155.0.0.0 Safari/537.36"],
		["Firefox on Linux", "Mozilla/5.0 (X11; Linux x86_64; rv:150.0) Gecko/20100101 Firefox/150.0"],
		[
			"Chrome on Android",
			"Mozilla/5.0 (Linux; Android 16) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/155.0.0.0 Mobile Safari/537.36"
		]
	])("streams on %s", (_name, userAgent) => {
		expect(streamsSafely(userAgent)).toBe(true)
	})

	it("gathers in memory on Linux WebKit", () => {
		expect(streamsSafely("Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Safari/605.1.15")).toBe(
			false
		)
	})
})

// The picked file of a bulk Download as is not written again (its PDFs are made as the archive is written), but a
// failure of the file itself reads as DownloadSaveFailed, and a cancel stays a cancel.
describe("the picked file of a bulk Download as", () => {
	afterEach(() => {
		vi.unstubAllGlobals()
	})

	async function pickedDelivery(sink: UnderlyingSink<Uint8Array>, write: () => Promise<void> = () => Promise.resolve()) {
		const writable = Object.assign(new WritableStream<Uint8Array>(sink), {
			write,
			seek: () => Promise.resolve(),
			truncate: () => Promise.resolve()
		})
		const createWritable = vi.fn(() => Promise.resolve(writable))

		vi.stubGlobal("window", { showSaveFilePicker: () => Promise.resolve({ kind: "file", name: "a.zip", createWritable }) })

		return { delivery: await zipDelivery("a.zip", new AbortController().signal, vi.fn(), vi.fn()), createWritable }
	}

	it("reports a commit that found the file changed as DownloadSaveFailed, without writing it again", async () => {
		const { delivery, createWritable } = await pickedDelivery({
			close: () => {
				throw new DOMException("changed", "InvalidStateError")
			}
		})

		const error = await delivery.sink.close().catch((e: unknown) => e)

		expect(asErrorDTO(error).kind).toBe("DownloadSaveFailed")
		expect(createWritable).toHaveBeenCalledOnce()
	})

	it("passes any other write failure through unchanged", async () => {
		const abort = new DOMException("aborted", "AbortError")
		const { delivery } = await pickedDelivery({}, () => Promise.reject(abort))

		await expect(delivery.sink.write(new Uint8Array([1]))).rejects.toBe(abort)
	})
})

// Through the service worker the archive may wait for its turn behind another download.
describe("the streamed download of a bulk Download as", () => {
	afterEach(() => {
		vi.unstubAllGlobals()
	})

	async function waitingDelivery(signal: AbortSignal) {
		vi.stubGlobal("window", {})
		vi.stubGlobal("navigator", { userAgent: "Firefox/150.0" })
		// Waits until it is dropped, as one still behind another download does.
		triggerSwStreamDownload.mockImplementation(
			(_save, _id, _readable, _size, _onCancel, _onStarted, dropped) =>
				new Promise((_resolve, reject) => {
					dropped?.addEventListener("abort", () => {
						reject(dropped.reason as Error)
					})
				})
		)

		const onEnded = vi.fn()
		const delivery = await zipDelivery("a.zip", signal, onEnded, vi.fn())

		await delivery.sink.write(new Uint8Array([1]))

		return { delivery, onEnded, dropped: triggerSwStreamDownload.mock.lastCall?.[6] }
	}

	it("is dropped when the archive cannot be finished, without ending the run a second time", async () => {
		const failure = new Error("no more pages")
		const { delivery, onEnded, dropped } = await waitingDelivery(new AbortController().signal)

		expect(dropped?.aborted).toBe(false)
		await delivery.fail(failure)
		await expect(delivery.saved()).rejects.toBe(failure)
		await new Promise(resolve => setTimeout(resolve, 0))

		expect(dropped?.reason).toBe(failure)
		expect(onEnded).not.toHaveBeenCalled()
	})

	it("is dropped at the run's Cancel", async () => {
		const run = new AbortController()
		const { dropped } = await waitingDelivery(run.signal)

		run.abort()

		expect(dropped?.aborted).toBe(true)
	})
})
