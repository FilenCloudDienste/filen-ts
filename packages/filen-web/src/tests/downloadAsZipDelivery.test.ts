import { afterEach, describe, expect, it, vi } from "vitest"
import { streamsSafely, zipDelivery } from "@/features/drive/lib/downloadAsZip"
import { asErrorDTO } from "@/lib/sdk/errors"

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
