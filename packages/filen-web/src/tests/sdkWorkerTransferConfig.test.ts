import { beforeEach, describe, expect, it, vi } from "vitest"
import type { Remote } from "comlink"
import type { AnyFile, StringifiedClient } from "@filen/sdk-rs"
import type { SdkWorkerApi } from "@/workers/sdk.worker"
import type { TransferClientConfig } from "@/features/settings/lib/transferConfig"

// The worker's signed-in client takes a Transfers change through its live setters. A download feeding an upload takes
// no file place; saves and exports are bulk (they queue for one and take the limits).
interface DownloadParams {
	writer: WritableStream<Uint8Array>
	managedFuture: { interactive?: boolean }
}

const { exposed, fakeClient, fakeUnauth } = vi.hoisted(() => {
	const fakeUnauth = {
		downloadFileToWriter: vi.fn<(params: DownloadParams) => Promise<void>>(),
		free: vi.fn()
	}

	return {
		exposed: new Map<"api", unknown>(),
		fakeUnauth,
		fakeClient: {
			getUnauthed: () => fakeUnauth,
			root: () => ({ uuid: "root" }),
			setConcurrency: vi.fn<(n: number) => Promise<void>>(),
			setRequestRateLimit: vi.fn<(n: number) => Promise<void>>(),
			setFileIoMemoryBudget: vi.fn<(n: bigint) => Promise<void>>(),
			setMaxConcurrentFiles: vi.fn<(n: number) => Promise<void>>(),
			setBandwidthLimits: vi.fn<(up: number, down: number) => Promise<void>>(),
			uploadFileFromReader: vi.fn<(params: { reader: ReadableStream<Uint8Array> }) => Promise<unknown>>(),
			downloadFileToWriter: vi.fn<(params: DownloadParams) => Promise<void>>(),
			free: vi.fn()
		}
	}
})

vi.mock("@filen/sdk-rs", () => ({
	default: vi.fn(),
	initThreadPool: vi.fn(),
	// What a save's transfer controls make; never paused here.
	PauseSignal: class {
		isPaused(): boolean {
			return false
		}

		free = vi.fn()
	},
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

const CONFIG: TransferClientConfig = {
	concurrency: 12,
	fileIoMemoryBudget: 8,
	rateLimitPerSec: 64,
	maxConcurrentFiles: 2,
	uploadBandwidthKilobytesPerSec: 1024,
	downloadBandwidthKilobytesPerSec: 5120
}

beforeEach(async () => {
	for (const setter of [
		fakeClient.setConcurrency,
		fakeClient.setRequestRateLimit,
		fakeClient.setFileIoMemoryBudget,
		fakeClient.setMaxConcurrentFiles,
		fakeClient.setBandwidthLimits
	]) {
		setter.mockResolvedValue(undefined)
	}

	await api.injectClient("session" as unknown as StringifiedClient)
})

describe("sdk worker applyTransferConfig", () => {
	it("sets files at once and both bandwidth limits on the running client, with the rest", async () => {
		await api.applyTransferConfig(CONFIG)

		expect(fakeClient.setConcurrency).toHaveBeenCalledWith(12)
		expect(fakeClient.setRequestRateLimit).toHaveBeenCalledWith(64)
		expect(fakeClient.setFileIoMemoryBudget).toHaveBeenCalledWith(8n)
		expect(fakeClient.setMaxConcurrentFiles).toHaveBeenCalledExactlyOnceWith(2)
		expect(fakeClient.setBandwidthLimits).toHaveBeenCalledExactlyOnceWith(1024, 5120)
	})
})

describe("sdk worker rewriteJpegOrientation", () => {
	it("downloads the source interactive, so the upload it feeds cannot wait on its file place", async () => {
		fakeClient.uploadFileFromReader.mockImplementation(async ({ reader }) => {
			await reader.pipeTo(new WritableStream()).catch(() => undefined)

			return { uuid: "new" }
		})
		fakeClient.downloadFileToWriter.mockImplementation(async ({ writer }) => {
			await writer.close()
		})

		await api.rewriteJpegOrientation({ size: 0n } as unknown as AnyFile, 6, null, "a.jpg", "image/jpeg").catch(() => undefined)

		expect(fakeClient.downloadFileToWriter).toHaveBeenCalledOnce()
		expect(fakeClient.downloadFileToWriter.mock.calls[0]?.[0].managedFuture.interactive).toBe(true)
	})
})

async function closeWriter({ writer }: DownloadParams): Promise<void> {
	await writer.close()
}

describe("sdk worker bulk downloads", () => {
	beforeEach(() => {
		fakeClient.downloadFileToWriter.mockReset()
		fakeClient.downloadFileToWriter.mockImplementation(closeWriter)
		fakeUnauth.downloadFileToWriter.mockReset()
		fakeUnauth.downloadFileToWriter.mockImplementation(closeWriter)
	})

	it("reads an export's bytes as a bulk download, and a preview's as interactive", async () => {
		await api.downloadFileBytes({ size: 0n } as unknown as AnyFile, "export", false)
		await api.downloadFileBytes({ size: 0n } as unknown as AnyFile, "preview", true)

		expect(fakeClient.downloadFileToWriter.mock.calls.map(([params]) => params.managedFuture.interactive)).toEqual([false, true])

		await api.downloadLinkedFileBytesAnon({ size: 0n } as unknown as AnyFile, "anon-export", false)

		expect(fakeUnauth.downloadFileToWriter.mock.calls[0]?.[0].managedFuture.interactive).toBe(false)
	})

	it("saves a file to disk as a bulk download", async () => {
		await api.downloadFileToWriter({ size: 0n } as unknown as AnyFile, "save", new WritableStream())

		expect(fakeClient.downloadFileToWriter).toHaveBeenCalledOnce()
		expect(fakeClient.downloadFileToWriter.mock.calls[0]?.[0].managedFuture.interactive).toBeUndefined()
	})

	it("saves a public link's file as a bulk download", async () => {
		await api.downloadLinkedFileToWriterAnon({ size: 0n } as unknown as AnyFile, "anon-save", new WritableStream(), () => undefined)

		expect(fakeUnauth.downloadFileToWriter).toHaveBeenCalledOnce()
		expect(fakeUnauth.downloadFileToWriter.mock.calls[0]?.[0].managedFuture.interactive).toBeUndefined()
	})
})
