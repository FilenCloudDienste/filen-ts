import { afterEach, beforeAll, beforeEach, describe, expect, test, vi } from "vitest"
import type { Remote } from "comlink"
import type { AnyFile, StringifiedClient } from "@filen/sdk-rs"
import type { ThumbnailWorkerApi } from "@/workers/thumbnail.worker"
import { THUMB_PDF_READ_MAX } from "@/features/drive/lib/thumbnails.logic"

interface StreamParams {
	reader: ReadableStream<Uint8Array>
	knownSize: number
	managedFuture?: { abortSignal: AbortSignal }
}

interface PreviewStreamParams extends StreamParams {
	writer: WritableStream<Uint8Array>
}

interface WriterParams {
	writer: WritableStream<Uint8Array>
	start: bigint
	end: bigint
	managedFuture: { abortSignal: AbortSignal }
}

const { exposed, fakeClient, fakeUnauth } = vi.hoisted(() => {
	const fakeUnauth = {
		makeThumbnailFromStream: vi.fn<(params: StreamParams) => Promise<unknown>>(),
		writeEmbeddedPreviewFromStream: vi.fn<(params: PreviewStreamParams) => Promise<unknown>>(),
		free: vi.fn()
	}

	return {
		exposed: new Map<"api", unknown>(),
		fakeUnauth,
		fakeClient: {
			getUnauthed: () => fakeUnauth,
			downloadFileToWriter: vi.fn<(params: WriterParams) => Promise<void>>(),
			makeThumbnailInMemory: vi.fn<(params: unknown) => Promise<unknown>>(),
			makeThumbnailFromStream: vi.fn<(params: StreamParams) => Promise<unknown>>(),
			free: vi.fn()
		}
	}
})

vi.mock("@filen/sdk-rs", () => ({
	default: () => Promise.resolve(),
	initThreadPool: () => Promise.resolve(),
	UnauthClient: {
		from_config: () => ({ ...fakeUnauth, fromStringified: () => fakeClient })
	}
}))

vi.mock("comlink", () => ({
	expose: (api: unknown) => {
		exposed.set("api", api)
	},
	transfer: (value: unknown) => value
}))

await import("@/workers/thumbnail.worker")

const api = exposed.get("api") as Remote<ThumbnailWorkerApi>
const UUID = "0123abcd-0000-4000-8000-00000000beef"
const THUMBNAIL = { type: "thumbnail", thumbnail: { webpData: new Uint8Array([7]), width: 2, height: 3, fromEmbeddedPreview: false } }

function fileOf(size: number): AnyFile {
	return { uuid: UUID, size: BigInt(size) } as unknown as AnyFile
}

async function drain(reader: ReadableStream<Uint8Array>): Promise<number[]> {
	return [...new Uint8Array(await new Response(reader).arrayBuffer())]
}

const fetchMock = vi.fn<typeof fetch>()

beforeAll(async () => {
	await api.adoptSession({ apiKey: "k" } as unknown as StringifiedClient, {})
})

beforeEach(async () => {
	vi.stubGlobal("fetch", fetchMock)
	fetchMock.mockReset()
	fetchMock.mockImplementation(() => Promise.resolve(new Response(new Uint8Array([1, 2, 3]), { status: 200 })))
	fakeClient.makeThumbnailInMemory.mockReset()
	fakeClient.makeThumbnailInMemory.mockResolvedValue(THUMBNAIL)
	fakeClient.makeThumbnailFromStream.mockReset()
	fakeClient.downloadFileToWriter.mockReset()
	fakeUnauth.writeEmbeddedPreviewFromStream.mockReset()
	await api.setOfflineFiles([UUID])
	await api.setOfflineMode(true)
})

afterEach(() => {
	vi.unstubAllGlobals()
})

describe("thumbnail worker, stored offline files", () => {
	test("online thumbnails of stored files keep the SDK's ranged read", async () => {
		await api.setOfflineMode(false)

		await expect(api.makeThumbnail(fileOf(10), 384, 768, 80)).resolves.toMatchObject({ type: "thumbnail" })
		expect(fakeClient.makeThumbnailInMemory).toHaveBeenCalledTimes(1)
		expect(fetchMock).not.toHaveBeenCalled()
	})

	test("offline thumbnails of stored files read the local copy", async () => {
		fakeClient.makeThumbnailFromStream.mockImplementation(async params => {
			expect(await drain(params.reader)).toEqual([1, 2, 3])

			return THUMBNAIL
		})

		await expect(api.makeThumbnail(fileOf(3), 384, 768, 80)).resolves.toMatchObject({ type: "thumbnail" })
		expect(fetchMock.mock.calls[0]?.[0]).toBe(`/__offline/${UUID}`)
		expect(fakeClient.makeThumbnailFromStream.mock.calls[0]?.[0]).toMatchObject({ knownSize: 3, maxWidth: 384, maxHeight: 768 })
		expect(fakeClient.makeThumbnailInMemory).not.toHaveBeenCalled()
	})

	test("a stored image above 64 MiB never streams locally", async () => {
		await api.makeThumbnail(fileOf(THUMB_PDF_READ_MAX + 1), 384, 768, 80)

		expect(fetchMock).not.toHaveBeenCalled()
		expect(fakeClient.makeThumbnailInMemory).toHaveBeenCalledTimes(1)
	})

	test("a throw from the local decode falls back to the SDK once", async () => {
		// The route broke mid-body: the read fails, not the decode, and the SDK reads it once.
		fetchMock.mockImplementation(() =>
			Promise.resolve(
				new Response(
					new ReadableStream<Uint8Array>({
						pull(controller) {
							controller.error(new Error("EIO"))
						}
					}),
					{ status: 200 }
				)
			)
		)
		fakeClient.makeThumbnailFromStream.mockImplementation(async params => {
			await drain(params.reader)

			return THUMBNAIL
		})

		await expect(api.makeThumbnail(fileOf(3), 384, 768, 80)).resolves.toMatchObject({ type: "thumbnail" })
		expect(fakeClient.makeThumbnailInMemory).toHaveBeenCalledTimes(1)

		// Suspended: the next read goes straight to the SDK.
		await api.makeThumbnail(fileOf(3), 384, 768, 80)

		expect(fetchMock).toHaveBeenCalledTimes(1)
		expect(fakeClient.makeThumbnailInMemory).toHaveBeenCalledTimes(2)
	})

	test("a decoder rejecting bytes the route served throws, keeps the uuid and reads no network", async () => {
		fakeClient.makeThumbnailFromStream.mockImplementation(async params => {
			await drain(params.reader)

			throw new Error("corrupt")
		})

		await expect(api.makeThumbnail(fileOf(3), 384, 768, 80)).rejects.toMatchObject({ label: "corrupt" })
		expect(fakeClient.makeThumbnailInMemory).not.toHaveBeenCalled()

		await expect(api.makeThumbnail(fileOf(3), 384, 768, 80)).rejects.toMatchObject({ label: "corrupt" })
		expect(fetchMock).toHaveBeenCalledTimes(2)
	})

	test("a route error is read again once before the SDK", async () => {
		fetchMock.mockResolvedValueOnce(new Response(null, { status: 500 }))
		fakeClient.makeThumbnailFromStream.mockResolvedValue(THUMBNAIL)

		await api.makeThumbnail(fileOf(3), 384, 768, 80)

		expect(fetchMock).toHaveBeenCalledTimes(2)
		expect(fakeClient.makeThumbnailFromStream).toHaveBeenCalledTimes(1)
		expect(fakeClient.makeThumbnailInMemory).not.toHaveBeenCalled()
	})

	test("a suspended uuid reads locally again after the store's next delta", async () => {
		fetchMock.mockResolvedValueOnce(new Response(null, { status: 500 }))
		fetchMock.mockResolvedValueOnce(new Response(null, { status: 500 }))
		fakeClient.makeThumbnailFromStream.mockResolvedValue(THUMBNAIL)

		await api.makeThumbnail(fileOf(3), 384, 768, 80)
		expect(fakeClient.makeThumbnailInMemory).toHaveBeenCalledTimes(1)

		await api.changeOfflineFiles(["ffffffff-0000-4000-8000-000000000000"], [])
		await api.makeThumbnail(fileOf(3), 384, 768, 80)

		expect(fetchMock).toHaveBeenCalledTimes(3)
		expect(fakeClient.makeThumbnailFromStream).toHaveBeenCalledTimes(1)
	})

	test("a delta that removes a suspended uuid keeps it out", async () => {
		fetchMock.mockResolvedValueOnce(new Response(null, { status: 404 }))

		await api.makeThumbnail(fileOf(3), 384, 768, 80)
		await api.changeOfflineFiles([], [UUID])
		await api.makeThumbnail(fileOf(3), 384, 768, 80)

		expect(fetchMock).toHaveBeenCalledTimes(1)
		expect(fakeClient.makeThumbnailInMemory).toHaveBeenCalledTimes(2)
	})

	test("offline art of a stored file pipes the local range into the decoder", async () => {
		fetchMock.mockImplementation(() => Promise.resolve(new Response(new Uint8Array([0xff, 0xd8, 0xff, 0xe0]), { status: 206 })))
		fakeClient.makeThumbnailFromStream.mockImplementation(async params => {
			expect(await drain(params.reader)).toEqual([0xff, 0xd8, 0xff, 0xe0])

			return THUMBNAIL
		})

		await expect(
			api.makeArtFromRange(fileOf(100), { offset: 10, size: 4 }, { maxWidth: 1, maxHeight: 1, lossyQuality: 1 }, "art")
		).resolves.toMatchObject({ type: "thumbnail" })
		expect(new Headers(fetchMock.mock.calls[0]?.[1]?.headers).get("range")).toBe("bytes=10-13")
		expect(fakeClient.downloadFileToWriter).not.toHaveBeenCalled()
	})

	test("a 404 for art drops the uuid and downloads the range once", async () => {
		fetchMock.mockImplementation(() => Promise.resolve(new Response(null, { status: 404 })))
		fakeClient.downloadFileToWriter.mockImplementation(async params => {
			const w = params.writer.getWriter()

			await w.write(new Uint8Array([0xff, 0xd8, 0xff, 0xe0]))
			await w.close()
		})
		fakeClient.makeThumbnailFromStream.mockImplementation(async params => {
			await drain(params.reader)

			return THUMBNAIL
		})

		await expect(
			api.makeArtFromRange(fileOf(100), { offset: 10, size: 4 }, { maxWidth: 1, maxHeight: 1, lossyQuality: 1 }, "art")
		).resolves.toMatchObject({ type: "thumbnail" })
		expect(fakeClient.downloadFileToWriter).toHaveBeenCalledTimes(1)
		expect(fakeClient.downloadFileToWriter.mock.calls[0]?.[0]).toMatchObject({ start: 10n, end: 14n })
	})

	test("a RAW's preview is lifted from the whole local copy", async () => {
		fakeUnauth.writeEmbeddedPreviewFromStream.mockImplementation(async params => {
			expect(await drain(params.reader)).toEqual([1, 2, 3])
			expect(params.knownSize).toBe(3)

			const w = params.writer.getWriter()

			await w.write(new Uint8Array([9, 9]))
			await w.close()

			return { type: "preview", bytes: 2n }
		})

		const result = await api.makeLocalRawPreview(UUID, 3, "raw")

		expect(result?.type).toBe("preview")
		expect(result?.type === "preview" ? result.blob.size : 0).toBe(2)
		expect(new Headers(fetchMock.mock.calls[0]?.[1]?.headers).has("range")).toBe(false)
	})

	test("a RAW whose copy is gone answers null and drops the uuid", async () => {
		fetchMock.mockImplementation(() => Promise.resolve(new Response(null, { status: 404 })))

		await expect(api.makeLocalRawPreview(UUID, 3, "raw")).resolves.toBeNull()
		expect(fakeUnauth.writeEmbeddedPreviewFromStream).not.toHaveBeenCalled()
	})

	test("a RAW past 64 MiB answers null without reading the copy", async () => {
		await expect(api.makeLocalRawPreview(UUID, THUMB_PDF_READ_MAX + 1, "big")).resolves.toBeNull()
		expect(fetchMock).not.toHaveBeenCalled()
	})

	test("a RAW cancelled before it starts rejects without a fallback", async () => {
		await api.cancel("early")

		await expect(api.makeLocalRawPreview(UUID, 3, "early")).rejects.toMatchObject({ kind: "AbortError" })
	})
})
