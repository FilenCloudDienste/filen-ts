import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { Remote } from "comlink"
import type { AnyFile, StringifiedClient } from "@filen/sdk-rs"
import type { SdkWorkerApi } from "@/workers/sdk.worker"
import type { RangePortApi } from "@/lib/media/rangePort"
import { FTYP, audioEntry, box, concat, esds, hdlr, mdhd, mvhd, text, tkhd, trak, u32, zeros } from "@/tests/support/containerBytes"

// Whole-buffer preview reads stream through downloadFileToWriter into a JS buffer (never the SDK's
// downloadFile, whose whole-file Vec grows the shared wasm heap for good).
interface WriterParams {
	writer: WritableStream<Uint8Array>
	start: bigint
	end: bigint
	managedFuture: { abortSignal: AbortSignal; interactive?: boolean }
}

const { exposed, fakeClient, fakeUnauth } = vi.hoisted(() => {
	const fakeUnauth = {
		downloadFileToWriter: vi.fn<(params: WriterParams) => Promise<void>>(),
		makeThumbnailFromStream: vi.fn<(params: { reader: ReadableStream<Uint8Array>; knownSize: number }) => Promise<unknown>>(),
		downloadFile: vi.fn(),
		free: vi.fn()
	}

	return {
		exposed: new Map<"api", unknown>(),
		fakeUnauth,
		fakeClient: {
			root: () => ({ uuid: "root" }),
			getUnauthed: () => fakeUnauth,
			downloadFileToWriter: vi.fn<(params: WriterParams) => Promise<void>>(),
			downloadFile: vi.fn(),
			makeThumbnailFromStream: vi.fn<(params: { reader: ReadableStream<Uint8Array>; knownSize: number }) => Promise<unknown>>(),
			free: vi.fn()
		}
	}
})

vi.mock("@filen/sdk-rs", () => ({
	default: vi.fn(),
	initThreadPool: vi.fn(),
	UnauthClient: { from_config: () => ({ free: vi.fn(), fromStringified: () => fakeClient }) }
}))

vi.mock("comlink", () => ({
	expose: (api: unknown) => {
		exposed.set("api", api)
	},
	proxy: (value: unknown) => value,
	transfer: (value: unknown) => value
}))

await import("@/workers/sdk.worker")

const api = exposed.get("api") as Remote<SdkWorkerApi>

function fileOf(size: number): AnyFile {
	return { size: BigInt(size) } as unknown as AnyFile
}

// What the SDK does: the decrypted range in small frames into the JS writer.
async function writeFrames(params: WriterParams, frames: number[][]): Promise<void> {
	const w = params.writer.getWriter()

	for (const frame of frames) {
		await w.write(new Uint8Array(frame))
	}

	await w.close()
}

beforeEach(async () => {
	await api.injectClient("session" as unknown as StringifiedClient)
})

describe("sdk worker whole-buffer preview reads", () => {
	it("streams the whole file range into one buffer", async () => {
		fakeClient.downloadFileToWriter.mockImplementation(params => writeFrames(params, [[1, 2], [3, 4], [5]]))

		const bytes = await api.downloadFileBytes(fileOf(5), "p1", true)

		expect(Array.from(bytes)).toEqual([1, 2, 3, 4, 5])
		expect(fakeClient.downloadFileToWriter).toHaveBeenCalledTimes(1)
		// Read interactive: no file place, never paced behind transfers.
		expect(fakeClient.downloadFileToWriter.mock.calls[0]?.[0]).toMatchObject({
			start: 0n,
			end: 5n,
			managedFuture: { interactive: true }
		})
		expect(fakeClient.downloadFile).not.toHaveBeenCalled()
	})

	it("returns an empty buffer for a 0-byte file", async () => {
		fakeClient.downloadFileToWriter.mockImplementation(params => writeFrames(params, []))

		const bytes = await api.downloadFileBytes(fileOf(0), "p2", true)

		expect(bytes.length).toBe(0)
	})

	it("aborts the in-flight read through its preview token", async () => {
		let signal: AbortSignal | undefined

		fakeClient.downloadFileToWriter.mockImplementation(params => {
			signal = params.managedFuture.abortSignal

			return new Promise<void>((_resolve, reject) => {
				params.managedFuture.abortSignal.addEventListener("abort", () => {
					reject(new Error("Cancelled"))
				})
			})
		})

		const pending = api.downloadFileBytes(fileOf(3), "p3", true)

		await api.cancelPreviewDownload("p3")

		await expect(pending).rejects.toThrow("Cancelled")
		expect(signal?.aborted).toBe(true)
	})

	it("streams the anon read through the linked unauth client and frees it", async () => {
		fakeUnauth.downloadFileToWriter.mockImplementation(params => writeFrames(params, [[9, 8, 7]]))

		const bytes = await api.downloadLinkedFileBytesAnon(fileOf(3), "p4", true)

		expect(Array.from(bytes)).toEqual([9, 8, 7])
		expect(fakeUnauth.downloadFileToWriter.mock.calls[0]?.[0]).toMatchObject({ start: 0n, end: 3n })
		expect(fakeUnauth.downloadFile).not.toHaveBeenCalled()
		expect(fakeUnauth.free).toHaveBeenCalledTimes(1)
	})

	it("reads an anon byte range through the linked unauth client and frees it", async () => {
		fakeUnauth.downloadFileToWriter.mockClear()
		fakeUnauth.free.mockClear()
		fakeUnauth.downloadFileToWriter.mockImplementation(params => writeFrames(params, [[4, 5]]))

		const bytes = await api.readLinkedFileBytesRangeAnon(fileOf(10), 3, 5, "p5")

		expect(Array.from(bytes)).toEqual([4, 5])
		expect(fakeUnauth.downloadFileToWriter.mock.calls[0]?.[0]).toMatchObject({ start: 3n, end: 5n })
		expect(fakeUnauth.free).toHaveBeenCalledTimes(1)
	})

	it("aborts an anon byte range through its preview token", async () => {
		let signal: AbortSignal | undefined

		fakeUnauth.downloadFileToWriter.mockImplementation(params => {
			signal = params.managedFuture.abortSignal

			return new Promise<void>((_resolve, reject) => {
				params.managedFuture.abortSignal.addEventListener("abort", () => {
					reject(new Error("Cancelled"))
				})
			})
		})

		const pending = api.readLinkedFileBytesRangeAnon(fileOf(10), 0, 4, "p6")

		await vi.waitFor(() => {
			expect(signal).toBeDefined()
		})
		await api.cancelPreviewDownload("p6")

		await expect(pending).rejects.toThrow("Cancelled")
		expect(signal?.aborted).toBe(true)
	})

	it("finishes an anon whole read past the commit fraction, as the session's does", async () => {
		let signal: AbortSignal | undefined
		const done = Promise.withResolvers<undefined>()

		fakeUnauth.downloadFileToWriter.mockImplementation(async params => {
			signal = params.managedFuture.abortSignal

			const w = params.writer.getWriter()

			await w.write(new Uint8Array([1, 2, 3]))
			await done.promise
			await w.write(new Uint8Array([4]))
			await w.close()
		})

		const pending = api.downloadLinkedFileBytesAnon(fileOf(4), "p7", true)

		await vi.waitFor(() => {
			expect(signal).toBeDefined()
		})
		await api.cancelPreviewDownloadIfEarly("p7", 0.5)
		done.resolve(undefined)

		expect(Array.from(await pending)).toEqual([1, 2, 3, 4])
		expect(signal?.aborted).toBe(false)
	})

	it("refuses to store a public link thumbnail outside a tab's directory", async () => {
		await expect(api.storeLinkedThumbnail("../thumbnails", "u1", new Uint8Array(1))).rejects.toThrow()
	})
})

describe("sdk worker video probe", () => {
	const mp4 = concat(
		FTYP,
		box(
			"moov",
			mvhd({ duration: 2000 }),
			trak(tkhd({ id: 1 }), [mdhd({}), hdlr("soun")], audioEntry("mp4a", {}, esds(0x40, [0x11, 0x90])))
		),
		box("mdat", zeros(64))
	)

	it("reads the probe by range through the SDK and hands back only the record", async () => {
		fakeClient.downloadFileToWriter.mockImplementation(params =>
			writeFrames(params, [Array.from(mp4.subarray(Number(params.start), Number(params.end)))])
		)

		const probe = await api.readVideoProbe(fileOf(mp4.length), "uuid", "card", "v1")

		expect(probe).toMatchObject({ container: "mp4", durationSec: 2, audio: [{ codecString: "mp4a.40.2", ch: 2, rate: 48000 }] })
		expect(fakeClient.downloadFileToWriter.mock.calls[0]?.[0]).toMatchObject({ start: 0n, end: BigInt(mp4.length) })
	})

	it("resolves null for a container it does not read", async () => {
		const wave = concat(text("RIFF"), u32(100), text("WAVE"), zeros(100))

		fakeClient.downloadFileToWriter.mockImplementation(params =>
			writeFrames(params, [Array.from(wave.subarray(Number(params.start), Number(params.end)))])
		)

		expect(await api.readVideoProbe(fileOf(wave.length), "uuid", "full", "v2")).toBeNull()
	})

	it("aborts its range reads through its preview token", async () => {
		let signal: AbortSignal | undefined

		fakeClient.downloadFileToWriter.mockImplementation(params => {
			signal = params.managedFuture.abortSignal

			return new Promise<void>((_resolve, reject) => {
				params.managedFuture.abortSignal.addEventListener("abort", () => {
					reject(new Error("Cancelled"))
				})
			})
		})

		const pending = api.readVideoProbe(fileOf(mp4.length), "uuid", "full", "v3")

		await api.cancelPreviewDownload("v3")

		await expect(pending).rejects.toThrow("block read failed")
		expect(signal?.aborted).toBe(true)
	})
})

// A download that hangs until its managed future aborts.
function hangingDownload(signals: AbortSignal[]): (params: WriterParams) => Promise<void> {
	return params => {
		signals.push(params.managedFuture.abortSignal)

		return new Promise<void>((_resolve, reject) => {
			if (params.managedFuture.abortSignal.aborted) {
				reject(new Error("Cancelled"))

				return
			}

			params.managedFuture.abortSignal.addEventListener("abort", () => {
				reject(new Error("Cancelled"))
			})
		})
	}
}

describe("sdk worker preview cancels", () => {
	it("starts a read aborted when its token was cancelled before the read registered", async () => {
		const signals: AbortSignal[] = []

		fakeClient.downloadFileToWriter.mockImplementation(hangingDownload(signals))

		await api.cancelPreviewDownload("early")

		await expect(api.downloadFileBytes(fileOf(3), "early", true)).rejects.toThrow("Cancelled")
		expect(signals[0]?.aborted).toBe(true)
	})

	it("cancels a probe unless it is within the given blocks of its current budget", async () => {
		const signals: AbortSignal[] = []

		fakeClient.downloadFileToWriter.mockImplementation(hangingDownload(signals))

		// Nothing read yet out of a card's four blocks.
		const kept = api.readVideoProbe(fileOf(10_000_000), "uuid", "card", "keep")

		await vi.waitFor(() => {
			expect(signals).toHaveLength(1)
		})
		await api.cancelPreviewDownloadUnlessFinishing("keep", 4)
		expect(signals[0]?.aborted).toBe(false)

		await api.cancelPreviewDownloadUnlessFinishing("keep", 1)
		expect(signals[0]?.aborted).toBe(true)
		await expect(kept).rejects.toThrow()
	})

	it.each([
		{ written: 1, aborted: true },
		{ written: 5, aborted: false },
		{ written: 6, aborted: false }
	])("cancels a whole-buffer read that has $written of 10 bytes unless it is past half", async ({ written, aborted }) => {
		const signals: AbortSignal[] = []
		const hang = hangingDownload(signals)

		// The bytes reach the writer (and so the read's progress) before the download hangs.
		fakeClient.downloadFileToWriter.mockImplementation(async params => {
			await params.writer.getWriter().write(new Uint8Array(written))

			return hang(params)
		})

		const read = api.downloadFileBytes(fileOf(10), "thumb", true)

		await vi.waitFor(() => {
			expect(signals).toHaveLength(1)
		})
		await api.cancelPreviewDownloadIfEarly("thumb", 0.5)

		expect(signals[0]?.aborted).toBe(aborted)

		await api.cancelPreviewDownload("thumb")
		await expect(read).rejects.toThrow("Cancelled")
	})

	it("cancels a read under an unknown token whatever the fraction", async () => {
		const signals: AbortSignal[] = []

		fakeClient.downloadFileToWriter.mockImplementation(hangingDownload(signals))

		await api.cancelPreviewDownloadIfEarly("unknown", 0)

		await expect(api.downloadFileBytes(fileOf(10), "unknown", true)).rejects.toThrow("Cancelled")
		expect(signals[0]?.aborted).toBe(true)
	})
})

// Decodes grow the wasm heap for good, so they run in the thumbnail SDK worker (thumbnailWorker.test.ts), never here.
describe("sdk worker thumbnail decodes", () => {
	it("exposes no decode", () => {
		for (const method of [
			"makeSdkThumbnail",
			"makeSdkThumbnailFromFile",
			"makeLinkedSdkThumbnailAnon",
			"makeLinkedSdkThumbnailFromFileAnon",
			"makeArtFromRange"
		]) {
			expect(method in api).toBe(false)
		}
	})
})

// Comlink.expose (mocked above) records whatever it last exposed: after opening a range port, that is the
// port's own API.
function exposedRangePort(): RangePortApi {
	return exposed.get("api") as RangePortApi
}

function settle(): Promise<void> {
	return new Promise(resolve => setTimeout(resolve, 0))
}

describe("sdk worker public-link streaming", () => {
	it("serves a linked file's ranges through the unauthenticated client and frees it once the port shuts", async () => {
		const { port1 } = new MessageChannel()

		fakeUnauth.downloadFileToWriter.mockImplementation(params => writeFrames(params, [[1, 2, 3]]))
		await api.openLinkedRangePortAnon(port1, fileOf(10), "anon-port")

		const range = exposedRangePort()
		const bytes = await range.read(2, 5, 1)

		expect(Array.from(bytes)).toEqual([1, 2, 3])
		expect(fakeUnauth.downloadFileToWriter.mock.calls[0]?.[0]).toMatchObject({ start: 2n, end: 5n })
		expect(fakeClient.downloadFileToWriter).not.toHaveBeenCalled()
		expect(fakeUnauth.downloadFile).not.toHaveBeenCalled()
		expect(fakeUnauth.free).not.toHaveBeenCalled()

		range.close()
		await settle()
		await settle()

		expect(fakeUnauth.free).toHaveBeenCalledTimes(1)

		// A read that reaches the port after its shutdown never touches the freed client.
		await expect(range.read(0, 2, 2)).rejects.toThrow()
		expect(fakeUnauth.downloadFileToWriter).toHaveBeenCalledTimes(1)
		expect(fakeUnauth.free).toHaveBeenCalledTimes(1)
	})

	it("frees the client only after a read cancelled with the token has settled", async () => {
		const { port1 } = new MessageChannel()
		const signals: AbortSignal[] = []
		const release = Promise.withResolvers<undefined>()

		fakeUnauth.downloadFileToWriter.mockImplementation(async params => {
			signals.push(params.managedFuture.abortSignal)
			await release.promise
			throw new Error("Cancelled")
		})
		await api.openLinkedRangePortAnon(port1, fileOf(10), "anon-cancel")

		const pending = exposedRangePort().read(0, 4, 1)

		await vi.waitFor(() => {
			expect(signals).toHaveLength(1)
		})
		await api.cancelPreviewDownload("anon-cancel")

		expect(signals[0]?.aborted).toBe(true)
		expect(fakeUnauth.free).not.toHaveBeenCalled()

		release.resolve(undefined)
		await expect(pending).rejects.toThrow("Cancelled")
		await settle()

		expect(fakeUnauth.free).toHaveBeenCalledTimes(1)
	})

	it("probes a linked video through the unauthenticated client", async () => {
		const mp4 = concat(
			FTYP,
			box(
				"moov",
				mvhd({ duration: 2000 }),
				trak(tkhd({ id: 1 }), [mdhd({}), hdlr("soun")], audioEntry("mp4a", {}, esds(0x40, [0x11, 0x90])))
			),
			box("mdat", zeros(64))
		)

		fakeUnauth.downloadFileToWriter.mockImplementation(params =>
			writeFrames(params, [Array.from(mp4.subarray(Number(params.start), Number(params.end)))])
		)

		const probe = await api.readLinkedVideoProbeAnon(fileOf(mp4.length), "full", "anon-probe")

		expect(probe).toMatchObject({ container: "mp4", durationSec: 2 })
		expect(fakeClient.downloadFileToWriter).not.toHaveBeenCalled()
		expect(fakeUnauth.free).toHaveBeenCalledTimes(1)
	})
})

describe("sdk worker range reads of stored offline files", () => {
	const UUID = "0123abcd-0000-4000-8000-00000000beef"
	const stored = { uuid: UUID, size: 10n } as unknown as AnyFile
	const fetchMock = vi.fn<typeof fetch>()

	beforeEach(async () => {
		vi.stubGlobal("fetch", fetchMock)
		fetchMock.mockReset()
		fakeClient.downloadFileToWriter.mockReset()
		fakeUnauth.downloadFileToWriter.mockReset()
		await api.setOfflineFiles([UUID])
	})

	afterEach(async () => {
		vi.unstubAllGlobals()
		await api.setOfflineFiles([])
	})

	it("reads a stored file's exact range from the local copy, with no download", async () => {
		fetchMock.mockResolvedValue(new Response(new Uint8Array([4, 5]), { status: 206 }))

		const bytes = await api.readFileBytesRange(stored, 3, 5, "s1")

		expect(Array.from(bytes)).toEqual([4, 5])
		expect(fetchMock.mock.calls[0]?.[0]).toBe(`/__offline/${UUID}`)
		expect(new Headers(fetchMock.mock.calls[0]?.[1]?.headers).get("range")).toBe("bytes=3-4")
		expect(fakeClient.downloadFileToWriter).not.toHaveBeenCalled()
	})

	it("a 404 drops the uuid and reads through the SDK once", async () => {
		fetchMock.mockResolvedValue(new Response(null, { status: 404 }))
		fakeClient.downloadFileToWriter.mockImplementation(params => writeFrames(params, [[4, 5]]))

		expect(Array.from(await api.readFileBytesRange(stored, 3, 5, "s2"))).toEqual([4, 5])
		expect(Array.from(await api.readFileBytesRange(stored, 3, 5, "s3"))).toEqual([4, 5])
		expect(fetchMock).toHaveBeenCalledTimes(1)
		expect(fakeClient.downloadFileToWriter).toHaveBeenCalledTimes(2)
	})

	it("a route error is read again once before the SDK", async () => {
		fetchMock.mockRejectedValueOnce(new TypeError("fetch failed"))
		fetchMock.mockResolvedValueOnce(new Response(new Uint8Array([4, 5]), { status: 206 }))

		expect(Array.from(await api.readFileBytesRange(stored, 3, 5, "s4"))).toEqual([4, 5])
		expect(fetchMock).toHaveBeenCalledTimes(2)
		expect(fakeClient.downloadFileToWriter).not.toHaveBeenCalled()
	})

	it("a route failing twice reads through the SDK and reads locally again after the store's next delta", async () => {
		fetchMock.mockResolvedValueOnce(new Response(null, { status: 500 }))
		fetchMock.mockResolvedValueOnce(new Response(null, { status: 500 }))
		fetchMock.mockResolvedValueOnce(new Response(new Uint8Array([4, 5]), { status: 206 }))
		fakeClient.downloadFileToWriter.mockImplementation(params => writeFrames(params, [[4, 5]]))

		await api.readFileBytesRange(stored, 3, 5, "s5")
		await api.readFileBytesRange(stored, 3, 5, "s6")
		expect(fetchMock).toHaveBeenCalledTimes(2)
		expect(fakeClient.downloadFileToWriter).toHaveBeenCalledTimes(2)

		await api.changeOfflineFiles([], [])
		expect(Array.from(await api.readFileBytesRange(stored, 3, 5, "s7"))).toEqual([4, 5])
		expect(fetchMock).toHaveBeenCalledTimes(3)
		expect(fakeClient.downloadFileToWriter).toHaveBeenCalledTimes(2)
	})

	it("offline, with no delta coming, a suspended copy is read locally again after 30 s", async () => {
		vi.useFakeTimers({ toFake: ["Date"] })

		try {
			fetchMock.mockResolvedValueOnce(new Response(null, { status: 500 }))
			fetchMock.mockResolvedValueOnce(new Response(null, { status: 500 }))
			fetchMock.mockResolvedValueOnce(new Response(new Uint8Array([4, 5]), { status: 206 }))
			fakeClient.downloadFileToWriter.mockImplementation(params => writeFrames(params, [[4, 5]]))

			await api.readFileBytesRange(stored, 3, 5, "s8")
			vi.advanceTimersByTime(29_999)
			await api.readFileBytesRange(stored, 3, 5, "s9")
			expect(fetchMock).toHaveBeenCalledTimes(2)

			vi.advanceTimersByTime(1)
			expect(Array.from(await api.readFileBytesRange(stored, 3, 5, "s10"))).toEqual([4, 5])
			expect(fetchMock).toHaveBeenCalledTimes(3)
			expect(fakeClient.downloadFileToWriter).toHaveBeenCalledTimes(2)
		} finally {
			vi.useRealTimers()
		}
	})

	it("a window past the end reads what the copy has, as the SDK does", async () => {
		fetchMock.mockResolvedValue(new Response(new Uint8Array([8, 9]), { status: 206 }))

		expect(Array.from(await api.readFileBytesRange(stored, 8, 20, "s8"))).toEqual([8, 9])
		expect(new Headers(fetchMock.mock.calls[0]?.[1]?.headers).get("range")).toBe("bytes=8-9")
		expect(Array.from(await api.readFileBytesRange(stored, 12, 20, "s9"))).toEqual([])
		expect(fetchMock).toHaveBeenCalledTimes(1)
	})

	it("a public link's range never reads the local copy", async () => {
		fakeUnauth.downloadFileToWriter.mockImplementation(params => writeFrames(params, [[4, 5]]))

		await api.readLinkedFileBytesRangeAnon(stored, 3, 5, "s4")

		expect(fetchMock).not.toHaveBeenCalled()
	})
})
