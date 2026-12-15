import { describe, expect, it, vi } from "vitest"
import type { Remote } from "comlink"
import type { AnyFile, StringifiedClient } from "@filen/sdk-rs"
import type { ThumbnailWorkerApi } from "@/workers/thumbnail.worker"
import { text } from "@/tests/support/containerBytes"

interface WriterParams {
	writer: WritableStream<Uint8Array>
	start: bigint
	end: bigint
	managedFuture: { abortSignal: AbortSignal; interactive?: boolean }
}

interface StreamParams {
	reader: ReadableStream<Uint8Array>
	knownSize: number
	managedFuture?: { abortSignal: AbortSignal }
}

const { exposed, fakeClient, fakeUnauth, initSdk, initThreadPool, fromStringified } = vi.hoisted(() => {
	const fakeUnauth = {
		makeThumbnailInMemory: vi.fn<(params: unknown) => Promise<unknown>>(),
		makeThumbnailFromStream: vi.fn<(params: StreamParams) => Promise<unknown>>(),
		free: vi.fn()
	}

	return {
		exposed: new Map<"api", unknown>(),
		fakeUnauth,
		initSdk: vi.fn<(options: unknown) => Promise<void>>(() => Promise.resolve()),
		initThreadPool: vi.fn<(threads: number) => Promise<void>>(() => Promise.resolve()),
		fromStringified: vi.fn(),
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
	default: initSdk,
	initThreadPool,
	UnauthClient: {
		from_config: () => ({
			...fakeUnauth,
			fromStringified: (blob: unknown) => {
				fromStringified(blob)

				return fakeClient
			}
		})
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
const THUMBNAIL = { type: "thumbnail", thumbnail: { webpData: new Uint8Array([7]), width: 2, height: 3, fromEmbeddedPreview: false } }

function fileOf(size: number): AnyFile {
	return { size: BigInt(size) } as unknown as AnyFile
}

async function writeFrames(params: WriterParams, frames: number[][]): Promise<void> {
	const w = params.writer.getWriter()

	for (const frame of frames) {
		await w.write(new Uint8Array(frame))
	}

	await w.close()
}

async function drain(params: StreamParams): Promise<number[]> {
	const received: number[] = []
	const reader = params.reader.getReader()

	for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
		received.push(...chunk.value)
	}

	return received
}

// The tests run in order on one worker module: before adoptSession, there is no session.
describe("thumbnail worker", () => {
	it("starts the SDK from a handed module with its own small thread pool", async () => {
		const module = Object.create(WebAssembly.Module.prototype) as WebAssembly.Module

		await api.start(module, 2, { thumbnailDecodeConcurrency: 3 })

		expect(initSdk).toHaveBeenCalledWith({ module_or_path: module })
		expect(initThreadPool).toHaveBeenCalledWith(2)
	})

	it("refuses a drive decode before it holds a session", async () => {
		await expect(api.makeThumbnail(fileOf(10), 384, 768, 80)).rejects.toMatchObject({ message: "no authenticated client" })
	})

	it("decodes a public link's bytes without a session, on one client of its own", async () => {
		fakeUnauth.makeThumbnailFromStream.mockResolvedValue({ type: "unsupported" })

		await expect(api.makeLinkedThumbnailFromFile(new File([new Uint8Array(3)], "a.jpg"), 1, 1, 1)).resolves.toEqual({
			type: "unsupported"
		})
		expect(fakeUnauth.makeThumbnailFromStream.mock.calls[0]?.[0]).toMatchObject({ knownSize: 3 })
		expect(fakeUnauth.free).not.toHaveBeenCalled()
	})

	it("builds its client from the page's session once", async () => {
		const blob = { apiKey: "k" } as unknown as StringifiedClient

		await api.adoptSession(blob, { concurrency: 4 })

		expect(fromStringified).toHaveBeenCalledWith(blob)
		await expect(api.adoptSession(blob, {})).rejects.toMatchObject({ message: "the thumbnail SDK already holds a session" })
	})

	it("decodes a drive file through the session's client", async () => {
		fakeClient.makeThumbnailInMemory.mockResolvedValue(THUMBNAIL)

		await expect(api.makeThumbnail(fileOf(10), 384, 768, 80)).resolves.toMatchObject({ type: "thumbnail", bytes: new Uint8Array([7]) })
		expect(fakeClient.makeThumbnailInMemory).toHaveBeenCalledWith({ file: fileOf(10), maxWidth: 384, maxHeight: 768, lossyQuality: 80 })
	})

	it("decodes a public link's file through the session's unauthed view, freed after", async () => {
		fakeUnauth.makeThumbnailInMemory.mockResolvedValue({ type: "overBudget" })
		fakeUnauth.free.mockClear()

		await expect(api.makeLinkedThumbnail(fileOf(10), 1, 1, 1)).resolves.toEqual({ type: "overBudget" })
		expect(fakeUnauth.free).toHaveBeenCalledTimes(1)
	})

	it("decodes an audio cover in hand", async () => {
		fakeClient.makeThumbnailFromStream.mockImplementation(async params => {
			expect(await drain(params)).toEqual([1, 2, 3])

			return THUMBNAIL
		})

		await expect(api.makeCoverThumbnail(new Uint8Array([1, 2, 3]), 384, 384, 80)).resolves.toMatchObject({ type: "thumbnail" })
	})

	it("streams only the art range into the decoder", async () => {
		const jpeg = [0xff, 0xd8, 0xff, 0xe0, 0, 16, 0x4a, 0x46, 0x49, 0x46, 0, 1, 1, 1]
		let received: number[] = []

		fakeClient.downloadFileToWriter.mockImplementation(params => writeFrames(params, [jpeg.slice(0, 5), jpeg.slice(5)]))
		fakeClient.makeThumbnailFromStream.mockImplementation(async params => {
			received = await drain(params)

			return THUMBNAIL
		})

		const made = await api.makeArtFromRange(
			fileOf(1000),
			{ offset: 100, size: jpeg.length },
			{ maxWidth: 342, maxHeight: 513, lossyQuality: 80 },
			"art1"
		)

		expect(made).toMatchObject({ type: "thumbnail", width: 2, height: 3 })
		expect(received).toEqual(jpeg)
		// The art read is interactive: no file place, never paced behind transfers.
		expect(fakeClient.downloadFileToWriter.mock.calls.at(-1)?.[0]).toMatchObject({
			start: 100n,
			end: BigInt(100 + jpeg.length),
			managedFuture: { interactive: true }
		})
	})

	it("answers notImage for art bytes that are no image", async () => {
		fakeClient.downloadFileToWriter.mockImplementation(params => writeFrames(params, [Array.from(text("<html>not a picture</html>"))]))
		fakeClient.makeThumbnailFromStream.mockImplementation(async params => {
			// Rejects once the sniff errors the stream.
			await drain(params)

			return { type: "unsupported" }
		})

		expect(
			await api.makeArtFromRange(fileOf(1000), { offset: 0, size: 26 }, { maxWidth: 342, maxHeight: 513, lossyQuality: 80 }, "art2")
		).toEqual({ type: "notImage" })
	})

	it("cancels art through its token, even a cancel that came first", async () => {
		const signals: AbortSignal[] = []

		fakeClient.downloadFileToWriter.mockImplementation(
			params =>
				new Promise<void>((_resolve, reject) => {
					const signal = params.managedFuture.abortSignal

					signals.push(signal)

					if (signal.aborted) {
						reject(new Error("Cancelled"))
					}

					signal.addEventListener("abort", () => {
						reject(new Error("Cancelled"))
					})
				})
		)
		fakeClient.makeThumbnailFromStream.mockImplementation(
			params =>
				new Promise((_resolve, reject) => {
					const signal = params.managedFuture?.abortSignal

					if (signal?.aborted === true) {
						reject(new Error("Cancelled"))
					}

					signal?.addEventListener("abort", () => {
						reject(new Error("Cancelled"))
					})
				})
		)

		const running = api.makeArtFromRange(fileOf(100), { offset: 0, size: 10 }, { maxWidth: 1, maxHeight: 1, lossyQuality: 1 }, "art3")

		await vi.waitFor(() => {
			expect(signals).toHaveLength(1)
		})
		await api.cancel("art3")
		await expect(running).rejects.toBeDefined()
		expect(signals[0]?.aborted).toBe(true)

		await api.cancel("art4")
		await expect(
			api.makeArtFromRange(fileOf(100), { offset: 0, size: 10 }, { maxWidth: 1, maxHeight: 1, lossyQuality: 1 }, "art4")
		).rejects.toBeDefined()
		expect(signals[1]?.aborted).toBe(true)
	})
})
