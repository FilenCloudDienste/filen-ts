import { beforeEach, describe, expect, it, vi } from "vitest"
import type { Remote } from "comlink"
import type { StringifiedClient } from "@filen/sdk-rs"
import type { SdkWorkerApi } from "@/workers/sdk.worker"
import type { FileTurnBroker } from "@/workers/fileTurns"

// uploadFile's turns among the desktop host's files at once, against a stand-in client and broker: the wasm module and
// Comlink's expose are replaced, the worker's upload path and workers/fileTurns.ts are the real ones.
interface UploadParams {
	managedFuture: { abortSignal?: AbortSignal; pauseSignal?: { isPaused(): boolean } }
}

const { exposed, fakeClient } = vi.hoisted(() => ({
	exposed: new Map<"api", unknown>(),
	fakeClient: {
		root: () => ({ uuid: "root" }),
		uploadFileFromReader: vi.fn<(params: UploadParams) => Promise<unknown>>(),
		free: () => undefined
	}
}))

vi.mock("@filen/sdk-rs", () => {
	class PauseSignal {
		#paused = false

		isPaused(): boolean {
			return this.#paused
		}

		pause(): void {
			this.#paused = true
		}

		resume(): void {
			this.#paused = false
		}

		free(): void {
			// nothing to release in the stand-in
		}
	}

	return {
		default: vi.fn(),
		initThreadPool: vi.fn(),
		setNetworkOnline: vi.fn(),
		PauseSignal,
		UnauthClient: { from_config: () => ({ free: vi.fn(), fromStringified: () => fakeClient }) }
	}
})

vi.mock("comlink", () => ({
	expose: (api: unknown) => {
		exposed.set("api", api)
	},
	proxy: (value: unknown) => value,
	transfer: (value: unknown) => value
}))

await import("@/workers/sdk.worker")

const api = exposed.get("api") as Remote<SdkWorkerApi>

const T1 = "0d3c6b1e-8f4a-4c2d-9b7e-5a1f3e2d4c6b"
const T2 = "1e4d7c2f-9a5b-4d3e-8c8f-6b2a4f3e5d7c"
const RUN = "2f5e8d3a-0b6c-4e4f-9d9a-7c3b5a4f6e8d"

const file = (name = "a.txt") => new File(["abc"], name, { type: "text/plain" })

// A broker serving one place at a time, in the order turns were asked for, as the host's line does.
function lineBroker() {
	const waiting: { id: string; grant: (held: boolean) => void }[] = []
	let holder: string | null = null
	const log: string[] = []
	const next = () => {
		if (holder === null) {
			const first = waiting.shift()

			if (first !== undefined) {
				holder = first.id
				first.grant(true)
			}
		}
	}
	const broker = {
		take: vi.fn(
			(id: string, paused: boolean, _control: string) =>
				new Promise<boolean>(resolve => {
					log.push(`take ${paused ? "paused" : "running"}`)
					waiting.push({ id, grant: resolve })
					next()
				})
		),
		release: vi.fn((id: string) => {
			log.push("release")

			const at = waiting.findIndex(entry => entry.id === id)

			if (at >= 0) {
				waiting.splice(at, 1)[0]?.grant(false)
			} else if (holder === id) {
				holder = null
				next()
			}

			return Promise.resolve()
		}),
		pause: vi.fn((_id: string, paused: boolean) => {
			log.push(paused ? "pause" : "resume")

			return Promise.resolve()
		})
	} satisfies FileTurnBroker

	return { broker, log }
}

// A deferred SDK upload per call, settled by the test.
function deferredUploads() {
	const pending: { params: UploadParams; settle: () => void; fail: (error: unknown) => void }[] = []

	fakeClient.uploadFileFromReader.mockImplementation(
		params =>
			new Promise((resolve, reject) => {
				const settle = () => {
					resolve({ uuid: "uploaded" })
				}

				const signal = params.managedFuture.abortSignal

				// As the SDK: an aborted future rejects at once.
				if (signal?.aborted === true) {
					reject(new Error("cancelled"))

					return
				}

				pending.push({ params, settle, fail: reject })
				signal?.addEventListener("abort", () => {
					reject(new Error("cancelled"))
				})
			})
	)

	return pending
}

beforeEach(async () => {
	fakeClient.uploadFileFromReader.mockReset()
	await api.injectClient("session" as unknown as StringifiedClient)
})

describe("sdk worker file turns", () => {
	// First: the broker is set once for the worker's lifetime.
	it("in a browser takes no turn and uploads as before", async () => {
		fakeClient.uploadFileFromReader.mockResolvedValue({ uuid: "uploaded" })

		await api.uploadFile(null, T1, file())
		await api.pauseTransfer(T1)

		expect(fakeClient.uploadFileFromReader).toHaveBeenCalledOnce()
	})

	it("each upload waits for its turn, in order, and gives it back when it settles", async () => {
		const { broker, log } = lineBroker()
		const pending = deferredUploads()

		await api.setFileTurnBroker(broker)

		const first = api.uploadFile(null, T1, file())
		const second = api.uploadFile(null, T2, file("b.txt"))

		await vi.waitFor(() => {
			expect(pending).toHaveLength(1)
		})
		expect(broker.take).toHaveBeenCalledTimes(2)

		pending[0]?.settle()
		await first
		await vi.waitFor(() => {
			expect(pending).toHaveLength(2)
		})

		pending[1]?.fail(new Error("network"))
		await expect(second).rejects.toThrow("network")
		expect(log).toEqual(["take running", "take running", "release", "release"])
		expect(broker.release.mock.calls.map(([id]) => id)).toEqual(broker.take.mock.calls.map(([id]) => id))
	})

	it("a cancel while in line gives the turn back and the upload ends cancelled", async () => {
		const { broker } = lineBroker()
		const pending = deferredUploads()

		await api.setFileTurnBroker(broker)

		const first = api.uploadFile(null, T1, file())

		await vi.waitFor(() => {
			expect(pending).toHaveLength(1)
		})

		const second = api.uploadFile(null, T2, file("b.txt"))

		await vi.waitFor(() => {
			expect(broker.take).toHaveBeenCalledTimes(2)
		})
		await api.cancelTransfer(T2)

		await expect(second).rejects.toThrow("cancelled")
		expect(broker.release).toHaveBeenCalledExactlyOnceWith(broker.take.mock.calls[1]?.[0])

		pending[0]?.settle()
		await first
		expect(broker.release).toHaveBeenCalledTimes(2)
	})

	it("forwards a pause and resume to the turn, and a directory run's pause to the turns of its files", async () => {
		const { broker, log } = lineBroker()
		const pending = deferredUploads()

		await api.setFileTurnBroker(broker)

		const single = api.uploadFile(null, T1, file())

		await vi.waitFor(() => {
			expect(pending).toHaveLength(1)
		})
		await api.pauseTransfer(T1)
		await api.resumeTransfer(T1)
		expect(broker.pause.mock.calls).toEqual([
			[broker.take.mock.calls[0]?.[0], true],
			[broker.take.mock.calls[0]?.[0], false]
		])
		pending[0]?.settle()
		await single

		// A run paused before its file starts: the file's turn is taken paused, and the run's resume reaches it.
		await api.openTransferRun(RUN)
		await api.pauseTransfer(RUN)

		const runFile = api.uploadFile(null, T2, file("b.txt"), RUN)

		await vi.waitFor(() => {
			expect(pending).toHaveLength(2)
		})
		await api.resumeTransfer(RUN)
		pending[1]?.settle()
		await runFile

		expect(log.slice(-3)).toEqual(["take paused", "resume", "release"])
		expect(broker.pause).toHaveBeenLastCalledWith(broker.take.mock.calls[1]?.[0], false)
		await api.releaseJob(RUN)
	})

	it("a turn the host refused fails the upload rather than starting it outside the limit", async () => {
		const { broker } = lineBroker()

		await api.setFileTurnBroker({ ...broker, take: () => Promise.reject(new Error("no file turn from the host: unknown")) })
		await expect(api.uploadFile(null, T1, file())).rejects.toThrow("no file turn")
		expect(fakeClient.uploadFileFromReader).not.toHaveBeenCalled()
	})

	it("a port upload takes a turn only when asked (a video export), an editor's save none", async () => {
		const { broker } = lineBroker()
		const pending = deferredUploads()

		await api.setFileTurnBroker(broker)

		const save = new MessageChannel()
		const saved = api.uploadFileFromPort(null, "a.txt", "text/plain", save.port1, { transferId: T1 })

		await vi.waitFor(() => {
			expect(pending).toHaveLength(1)
		})
		expect(broker.take).not.toHaveBeenCalled()
		pending[0]?.settle()
		await saved.catch(() => undefined)

		const exportPort = new MessageChannel()
		const exported = api.uploadFileFromPort(null, "b.mp4", "video/mp4", exportPort.port1, { transferId: T2, fileTurn: true })

		await vi.waitFor(() => {
			expect(pending).toHaveLength(2)
		})
		expect(broker.take).toHaveBeenCalledExactlyOnceWith(expect.any(String), false, T2)
		await api.cancelTransfer(T2)
		await expect(exported).rejects.toThrow()
		expect(broker.release).toHaveBeenCalledExactlyOnceWith(broker.take.mock.calls[0]?.[0])
		save.port2.close()
		exportPort.port2.close()
	})
})
