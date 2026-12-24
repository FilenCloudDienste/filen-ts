import { buildJsClientConfig, DEFAULT_TRANSFER_PREFERENCES } from "@/features/settings/lib/transferConfig"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { AnyFile, AnyItemWithContext } from "@filen/sdk-rs"
import { type FsaSaveTarget, type SwSaveTarget } from "@/features/drive/lib/saveDownload"
import {
	SW_DOWNLOAD_PREFIX,
	SW_ERROR_NO_CLIENT,
	SW_INIT_CLIENT_TIMEOUT_MS,
	SW_MSG_INIT_CLIENT,
	SW_MSG_LOGOUT,
	SW_MSG_REGISTER_DOWNLOAD,
	SW_MSG_REGISTER_STREAM_DOWNLOAD,
	SW_MSG_REGISTER_ZIP_DOWNLOAD,
	SW_MSG_WATCH_DOWNLOAD,
	SW_MSG_CANCEL_DOWNLOAD,
	SW_DOWNLOAD_STALL_MS,
	SW_KEEPALIVE_MS,
	SW_MSG_KEEPALIVE,
	SW_REQUEST_TIMEOUT_MS,
	SW_CONTROL_TIMEOUT_MS,
	type SwDownloadStatus
} from "@/lib/sw/protocol"
import {
	asErrorDTO,
	DOWNLOAD_GONE,
	DOWNLOAD_NEEDS_RELOAD,
	DOWNLOAD_SAVE_FAILED,
	DOWNLOAD_STALLED,
	DOWNLOAD_WORKER_UNAVAILABLE,
	plainErrorDTO
} from "@/lib/sdk/errors"
import { DownloadReporter } from "@/lib/sw/downloadReporter"
import { errorLabel } from "@/lib/i18n/errorLabel"
import { errors } from "@/locales/en/errors"

// saveDownload.ts keeps its SW-client-ready state in a module-level `let` (mirrors
// lib/sw/register.ts) — every test that touches the sw path needs its own module instance, so
// tests dynamically re-import after vi.resetModules() instead of relying on a single static import
// (same freshModule() pattern as lib/sw/register.test.ts). sdkApi is mocked module-wide up front;
// vi.mock is hoisted above imports regardless of where it's written.
const { toStringified, pauseTransfer, cancelTransfer, controllerIsCurrent, awaitTakeover } = vi.hoisted(() => ({
	toStringified: vi.fn(),
	pauseTransfer: vi.fn(),
	cancelTransfer: vi.fn(),
	controllerIsCurrent: vi.fn(() => Promise.resolve(true)),
	awaitTakeover: vi.fn((_ms: number) => Promise.resolve())
}))

vi.mock("@/lib/sdk/client", () => ({ sdkApi: { toStringified, pauseTransfer, cancelTransfer } }))
// The controlling worker is this build's unless a test says otherwise.
vi.mock("@/lib/sw/register", async importOriginal => ({
	...(await importOriginal<typeof import("@/lib/sw/register")>()),
	controllerIsCurrent,
	awaitTakeover
}))

async function freshModule() {
	vi.resetModules()
	return import("@/features/drive/lib/saveDownload")
}

// --- fake MessageChannel: two cross-linked ports, mirroring real browser delivery semantics ---
class FakeMessagePort {
	onmessage: ((event: { data: unknown }) => void) | null = null
	closed = false
	private peer: FakeMessagePort | null = null
	link(peer: FakeMessagePort): void {
		this.peer = peer
	}
	postMessage(data: unknown): void {
		this.peer?.onmessage?.({ data })
	}
	close(): void {
		this.closed = true
	}
}

const openChannels: FakeMessageChannel[] = []

class FakeMessageChannel {
	port1 = new FakeMessagePort()
	port2 = new FakeMessagePort()
	constructor() {
		this.port1.link(this.port2)
		this.port2.link(this.port1)
		openChannels.push(this)
	}
}

type SwReply = { ok: true; instance?: string } | { ok: false; error: string } | null

// A fake controlling service worker — postMessage(msg, [port2]) replies through the transferred
// port2 per a scripted `reply` callback, exactly mirroring sw.ts's own ack shape. A `null` reply is a
// worker that never acks at all. A download's watch port is handed to `watch`, which by default reports
// it finished at once; watch and cancel messages are recorded apart from the acked `calls`.
function fakeServiceWorker(
	reply: (type: string, payload: Record<string, unknown>) => SwReply,
	watch: (report: (status: SwDownloadStatus) => void, id: string) => void = report => {
		report({ type: "done" })
	}
) {
	const calls: { type: string; payload: Record<string, unknown> }[] = []
	const watches: string[] = []
	const cancels: string[] = []
	const postMessage = vi.fn((msg: { type: string } & Record<string, unknown>, transfer?: [FakeMessagePort]) => {
		const { type, ...payload } = msg

		if (type === SW_MSG_CANCEL_DOWNLOAD) {
			cancels.push(payload["id"] as string)

			return
		}

		const port2 = transfer?.[0]

		if (port2 === undefined) {
			return
		}

		if (type === SW_MSG_WATCH_DOWNLOAD) {
			const id = payload["id"] as string

			watches.push(id)
			// Reported after the navigation, as the real worker's first status follows its fetch.
			queueMicrotask(() => {
				watch(status => {
					port2.postMessage(status)
				}, id)
			})

			return
		}

		calls.push({ type, payload })
		const ack = reply(type, payload)

		if (ack !== null) {
			port2.postMessage(ack)
		}
	})
	return { postMessage, calls, watches, cancels }
}

function stubServiceWorkerReady(active: ReturnType<typeof fakeServiceWorker> | null): void {
	vi.stubGlobal("navigator", { serviceWorker: { ready: Promise.resolve({ active }), controller: active } })
}

// wipeSwClient targets navigator.serviceWorker.controller directly (never `.ready`, which would block
// forever with no worker) — this stubs that surface, plus `.ready` so a follow-up saveDownload can
// still re-init after the wipe cleared the memo.
function stubServiceWorkerController(controller: ReturnType<typeof fakeServiceWorker> | null): void {
	vi.stubGlobal("navigator", { serviceWorker: { controller, ready: Promise.resolve({ active: controller }) } })
}

function stubWindow(overrides: Record<string, unknown> = {}): { href: string } {
	const location = { href: "" }
	vi.stubGlobal("window", { location, ...overrides })
	return location
}

function testFile(overrides: Partial<AnyFile> = {}): AnyFile {
	return {
		uuid: "file-uuid",
		meta: { type: "encrypted", data: "x" },
		parent: "parent-uuid",
		size: 1_024n,
		favorited: false,
		region: "de-1",
		bucket: "filen-1",
		timestamp: 0n,
		chunks: 1n,
		canMakeThumbnail: false,
		...overrides
	} as AnyFile
}

beforeEach(() => {
	vi.stubGlobal("MessageChannel", FakeMessageChannel)
	openChannels.length = 0
	toStringified.mockReset()
	toStringified.mockResolvedValue({ email: "user@filen.io" })
})

afterEach(() => {
	vi.unstubAllGlobals()
	vi.clearAllMocks()
})

describe("isFsaAvailable", () => {
	it("true when window.showSaveFilePicker is a function", async () => {
		stubWindow({ showSaveFilePicker: vi.fn() })
		const { isFsaAvailable } = await freshModule()

		expect(isFsaAvailable()).toBe(true)
	})

	it("false when window.showSaveFilePicker is absent", async () => {
		stubWindow()
		const { isFsaAvailable } = await freshModule()

		expect(isFsaAvailable()).toBe(false)
	})
})

describe("isPickerCancelled", () => {
	it("true for an AbortError-named rejection", async () => {
		const { isPickerCancelled } = await freshModule()

		expect(isPickerCancelled(new DOMException("aborted", "AbortError"))).toBe(true)
		expect(isPickerCancelled({ name: "AbortError" })).toBe(true)
	})

	it("false for any other error shape", async () => {
		const { isPickerCancelled } = await freshModule()

		expect(isPickerCancelled(new Error("disk full"))).toBe(false)
		expect(isPickerCancelled({ name: "NotAllowedError" })).toBe(false)
		expect(isPickerCancelled(null)).toBe(false)
		expect(isPickerCancelled("nope")).toBe(false)
	})
})

describe("saveDownload — FSA branch", () => {
	it("picks showSaveFilePicker -> createWritable and returns a fsa target", async () => {
		const writable = { fake: "writable" }
		const createWritable = vi.fn().mockResolvedValue(writable)
		const handle = { kind: "file", name: "report.pdf", createWritable }
		const showSaveFilePicker = vi.fn().mockResolvedValue(handle)
		stubWindow({ showSaveFilePicker })

		const { saveDownload } = await freshModule()
		const target = await saveDownload("report.pdf")

		expect(showSaveFilePicker).toHaveBeenCalledWith({ suggestedName: "report.pdf" })
		expect(createWritable).toHaveBeenCalledTimes(1)
		expect(target).toEqual({ kind: "fsa", handle, writable })
	})

	it("propagates a picker-cancel rejection (caller decides it's a clean no-op)", async () => {
		const showSaveFilePicker = vi.fn().mockRejectedValue(new DOMException("The user aborted a request.", "AbortError"))
		stubWindow({ showSaveFilePicker })

		const { saveDownload, isPickerCancelled } = await freshModule()

		await expect(saveDownload("report.pdf")).rejects.toSatisfy((e: unknown) => isPickerCancelled(e))
	})

	it("never touches the service worker on the FSA path", async () => {
		const createWritable = vi.fn().mockResolvedValue({})
		const showSaveFilePicker = vi.fn().mockResolvedValue({ createWritable })
		stubWindow({ showSaveFilePicker })
		stubServiceWorkerReady(fakeServiceWorker(() => ({ ok: true })))

		const { saveDownload } = await freshModule()
		await saveDownload("report.pdf")

		expect(toStringified).not.toHaveBeenCalled()
	})
})

describe("saveDownload — sw branch (no FSA)", () => {
	it("hands the service worker the transfer config this page's client was built with", async () => {
		stubWindow()
		const sw = fakeServiceWorker(() => ({ ok: true }))
		stubServiceWorkerReady(sw)

		const { saveDownload } = await freshModule()
		const { rememberAppliedTransferConfig } = await import("@/features/settings/lib/transferConfig")
		const applied = buildJsClientConfig({ preset: "maximum", filesAtOnce: 2, uploadKbps: 1024, downloadKbps: 2048 })

		rememberAppliedTransferConfig(applied, "maximum")
		await saveDownload("report.pdf")

		expect(sw.calls[0]?.payload["config"]).toEqual(applied)
		// Files at once and the limits travel with it (a zip download is paced by the download limit).
		expect(sw.calls[0]?.payload["config"]).toMatchObject({
			maxConcurrentFiles: 2,
			uploadBandwidthKilobytesPerSec: 1024,
			downloadBandwidthKilobytesPerSec: 2048
		})
	})

	it("inits the sw client and returns a sw target addressed at SW_DOWNLOAD_PREFIX", async () => {
		stubWindow()
		const sw = fakeServiceWorker(() => ({ ok: true }))
		stubServiceWorkerReady(sw)

		const { saveDownload } = await freshModule()
		const target = await saveDownload("report.pdf")

		expect(toStringified).toHaveBeenCalledTimes(1)
		expect(sw.calls).toEqual([
			{
				type: SW_MSG_INIT_CLIENT,
				payload: { blob: { email: "user@filen.io" }, config: buildJsClientConfig(DEFAULT_TRANSFER_PREFERENCES) }
			}
		])

		if (target.kind !== "sw") {
			throw new Error("expected a sw target")
		}

		expect(target.name).toBe("report.pdf")
		expect(target.url).toBe(`${SW_DOWNLOAD_PREFIX}${target.id}`)
	})

	it("never hands the session to an older worker still controlling the page", async () => {
		stubWindow()
		const sw = fakeServiceWorker(() => ({ ok: true }))
		stubServiceWorkerReady(sw)
		controllerIsCurrent.mockResolvedValueOnce(false)

		const { saveDownload } = await freshModule()

		await expect(saveDownload("report.pdf")).rejects.toMatchObject({ dto: { kind: DOWNLOAD_NEEDS_RELOAD } })
		expect(toStringified).not.toHaveBeenCalled()
		expect(sw.calls).toEqual([])
	})

	it("memoizes the sw-client-ready handshake across multiple saveDownload calls", async () => {
		stubWindow()
		const sw = fakeServiceWorker(() => ({ ok: true }))
		stubServiceWorkerReady(sw)

		const { saveDownload } = await freshModule()
		await saveDownload("a.txt")
		await saveDownload("b.txt")

		expect(toStringified).toHaveBeenCalledTimes(1)
		expect(sw.calls).toHaveLength(1)
	})

	it("hands the session over again once a session call changed it, while it ran included", async () => {
		stubWindow()
		const sw = fakeServiceWorker(() => ({ ok: true }))
		stubServiceWorkerReady(sw)

		const { saveDownload } = await freshModule()
		// The same module graph's, whose listeners saveDownload.ts is among.
		const { trackSessionEpoch } = await import("@/lib/sdk/sessionEpoch")
		const change = Promise.withResolvers<undefined>()
		const session = trackSessionEpoch({ changePassword: () => change.promise })
		const handed = () => sw.calls.filter(call => call.type === SW_MSG_INIT_CLIENT).map(call => call.payload["blob"])

		await saveDownload("a.txt")

		const changing = session.changePassword()

		await saveDownload("b.txt")
		change.resolve(undefined)
		await changing
		toStringified.mockResolvedValue({ email: "user@filen.io", apiKey: "rotated" })
		await saveDownload("c.txt")
		await saveDownload("d.txt")

		expect(handed()).toEqual([{ email: "user@filen.io" }, { email: "user@filen.io" }, { email: "user@filen.io", apiKey: "rotated" }])
	})

	it("mints a distinct id per call", async () => {
		stubWindow()
		stubServiceWorkerReady(fakeServiceWorker(() => ({ ok: true })))

		const { saveDownload } = await freshModule()
		const a = await saveDownload("a.txt")
		const b = await saveDownload("b.txt")

		if (a.kind !== "sw" || b.kind !== "sw") {
			throw new Error("expected sw targets")
		}

		expect(a.id).not.toBe(b.id)
	})

	it("rejects when the sw init handshake fails, and does not poison future calls", async () => {
		stubWindow()
		let shouldFail = true
		const sw = fakeServiceWorker(type => (type === SW_MSG_INIT_CLIENT && shouldFail ? { ok: false, error: "boom" } : { ok: true }))
		stubServiceWorkerReady(sw)

		const { saveDownload } = await freshModule()

		await expect(saveDownload("a.txt")).rejects.toThrow("boom")

		shouldFail = false
		await expect(saveDownload("a.txt")).resolves.toMatchObject({ kind: "sw" })
		expect(toStringified).toHaveBeenCalledTimes(2) // first attempt failed, memo cleared, second retried
	})

	it("logs a failed handoff once, however many downloads waited on it", async () => {
		stubWindow()
		stubServiceWorkerReady(fakeServiceWorker(type => (type === SW_MSG_INIT_CLIENT ? { ok: false, error: "boom" } : { ok: true })))

		const { saveDownload } = await freshModule()
		const { log } = await import("@/lib/log")

		vi.mocked(log.warn).mockClear()

		await Promise.all([expect(saveDownload("a.txt")).rejects.toThrow("boom"), expect(saveDownload("b.txt")).rejects.toThrow("boom")])
		await vi.waitFor(() => {
			expect(vi.mocked(log.warn).mock.calls.filter(call => call[0] === "sw-download")).toHaveLength(1)
		})
		await new Promise(resolve => setTimeout(resolve, 10))

		const lines = vi.mocked(log.warn).mock.calls.filter(call => call[0] === "sw-download")

		expect(lines).toEqual([["sw-download", expect.stringMatching(/^failed what=handoff .* err=DownloadWorkerUnavailable: boom$/u)]])
	})

	it("rejects when no service worker is active yet", async () => {
		stubWindow()
		stubServiceWorkerReady(null)

		const { saveDownload } = await freshModule()

		await expect(saveDownload("a.txt")).rejects.toThrow()
	})
})

describe("triggerSwDownload", () => {
	it("registers the file against the token, then navigates via a plain location assignment", async () => {
		const sw = fakeServiceWorker(() => ({ ok: true }))
		const location = stubWindow()
		stubServiceWorkerReady(sw)

		const { triggerSwDownload } = await freshModule()
		const file = testFile({ size: 2_048n })
		const save: SwSaveTarget = { kind: "sw", id: "abc-123", url: `${SW_DOWNLOAD_PREFIX}abc-123`, name: "report.pdf" }

		await triggerSwDownload(file, save, "transfer-1", () => undefined)

		expect(sw.calls).toEqual([
			{
				type: SW_MSG_INIT_CLIENT,
				payload: { blob: { email: "user@filen.io" }, config: buildJsClientConfig(DEFAULT_TRANSFER_PREFERENCES) }
			},
			{ type: SW_MSG_REGISTER_DOWNLOAD, payload: { id: "abc-123", file, name: "report.pdf", size: 2_048 } }
		])
		expect(location.href).toBe(`${SW_DOWNLOAD_PREFIX}abc-123`)
	})

	it("keeps the navigation it starts out of the leave-page prompt", async () => {
		stubWindow()
		stubServiceWorkerReady(fakeServiceWorker(() => ({ ok: true })))

		const { triggerSwDownload } = await freshModule()
		const { consumeUnloadAllowance } = await import("@/lib/unloadGuard")

		consumeUnloadAllowance()
		await triggerSwDownload(
			testFile(),
			{ kind: "sw", id: "abc-123", url: `${SW_DOWNLOAD_PREFIX}abc-123`, name: "report.pdf" },
			"transfer-1",
			() => undefined
		)

		expect(consumeUnloadAllowance()).toBe(true)
	})

	it("does not navigate when registration fails", async () => {
		const sw = fakeServiceWorker(() => ({ ok: false, error: "no room" }))
		const location = stubWindow()
		stubServiceWorkerReady(sw)

		const { triggerSwDownload } = await freshModule()
		const save: SwSaveTarget = { kind: "sw", id: "abc-123", url: `${SW_DOWNLOAD_PREFIX}abc-123`, name: "report.pdf" }

		await expect(triggerSwDownload(testFile(), save, "transfer-1", () => undefined)).rejects.toThrow("no room")
		expect(location.href).toBe("")
	})
})

describe("a watched service-worker download", () => {
	const save: SwSaveTarget = { kind: "sw", id: "abc-123", url: `${SW_DOWNLOAD_PREFIX}abc-123`, name: "report.pdf" }

	it("reports progress and resolves only once the worker says the stream finished", async () => {
		let report: (status: SwDownloadStatus) => void = () => undefined
		const sw = fakeServiceWorker(
			() => ({ ok: true }),
			send => {
				report = send
			}
		)
		stubWindow()
		stubServiceWorkerReady(sw)

		const { triggerSwDownload } = await freshModule()
		const progress = vi.fn()
		let settled = false
		const running = triggerSwDownload(testFile(), save, "transfer-1", progress).then(() => {
			settled = true
		})

		await vi.waitFor(() => {
			expect(sw.watches).toEqual(["abc-123"])
		})
		report({ type: "progress", bytes: 512, total: 1_024 })
		await Promise.resolve()

		expect(progress).toHaveBeenCalledWith(512)
		expect(settled).toBe(false)

		report({ type: "done" })
		await running

		expect(settled).toBe(true)
	})

	it("puts the worker's retry state on the row, changes only, cleared when the worker drops it", async () => {
		let report: (status: SwDownloadStatus) => void = () => undefined
		const sw = fakeServiceWorker(
			() => ({ ok: true }),
			send => {
				report = send
			}
		)
		stubWindow()
		stubServiceWorkerReady(sw)

		const { triggerSwDownload } = await freshModule()
		const { useTransfersStore } = await import("@/features/transfers/store/useTransfersStore")
		const row = () => useTransfersStore.getState().transfers.find(transfer => transfer.id === "transfer-1")

		useTransfersStore.setState({ transfers: [], speedSamples: [], rowSpeedSamples: {} })
		useTransfersStore.getState().add({
			id: "transfer-1",
			direction: "download",
			name: "report.pdf",
			size: 1_024,
			bytesTransferred: 0,
			status: "downloading",
			parentUuid: null,
			startedAt: 0
		})

		const running = triggerSwDownload(testFile(), save, "transfer-1", bytes => {
			useTransfersStore.getState().setProgress("transfer-1", bytes)
		})

		await vi.waitFor(() => {
			expect(sw.watches).toEqual(["abc-123"])
		})
		report({ type: "progress", bytes: 512, total: 1_024, retry: "waitingForNetwork" })

		expect(row()).toMatchObject({ bytesTransferred: 512, retryState: "waitingForNetwork" })

		const before = useTransfersStore.getState().transfers

		// A heartbeat repeating it writes nothing.
		report({ type: "progress", bytes: 512, total: 1_024, retry: "waitingForNetwork" })

		expect(useTransfersStore.getState().transfers).toBe(before)

		report({ type: "progress", bytes: 600, total: 1_024 })

		expect(row()?.retryState).toBeUndefined()

		report({ type: "done" })
		await running
	})

	it("rejects with the worker's own error, kind and label intact", async () => {
		const error = { species: "sdk" as const, kind: "Io", message: "chunk failed", label: "Network error" }
		const sw = fakeServiceWorker(
			() => ({ ok: true }),
			report => {
				report({ type: "failed", error })
			}
		)
		stubWindow()
		stubServiceWorkerReady(sw)

		const { triggerSwDownload } = await freshModule()
		const outcome = await triggerSwDownload(testFile(), save, "transfer-1", () => undefined).then(
			() => null,
			(e: unknown) => asErrorDTO(e)
		)

		expect(outcome).toEqual(error)
	})

	it("passes a cancel through as kind Cancelled", async () => {
		const sw = fakeServiceWorker(
			() => ({ ok: true }),
			report => {
				report({ type: "failed", error: plainErrorDTO("download cancelled", "Cancelled") })
			}
		)
		stubWindow()
		stubServiceWorkerReady(sw)

		const { triggerSwDownload } = await freshModule()
		const outcome = await triggerSwDownload(testFile(), save, "transfer-1", () => undefined).then(
			() => null,
			(e: unknown) => asErrorDTO(e)
		)

		expect(outcome?.kind).toBe("Cancelled")
	})

	it("routes the row's Cancel to the worker while the download runs, and only then", async () => {
		let report: (status: SwDownloadStatus) => void = () => undefined
		const sw = fakeServiceWorker(
			() => ({ ok: true }),
			send => {
				report = send
			}
		)
		stubWindow()
		stubServiceWorkerReady(sw)

		const { triggerSwDownload, cancelSwDownload } = await freshModule()

		expect(cancelSwDownload("transfer-1")).toBe(false)

		const running = triggerSwDownload(testFile(), save, "transfer-1", () => undefined)

		await vi.waitFor(() => {
			expect(sw.watches).toEqual(["abc-123"])
		})
		expect(cancelSwDownload("transfer-1")).toBe(true)
		expect(sw.cancels).toEqual(["abc-123"])

		report({ type: "done" })
		await running

		expect(cancelSwDownload("transfer-1")).toBe(false)
	})

	it("sends each keepalive to the worker controlling the page then, not a retired one", async () => {
		vi.useFakeTimers()

		try {
			const old = { postMessage: vi.fn() }
			const updated = { postMessage: vi.fn() }
			const serviceWorker: { controller: { postMessage: ReturnType<typeof vi.fn> } | null } = { controller: old }

			vi.stubGlobal("navigator", { serviceWorker })

			const { holdWorkerAlive } = await freshModule()
			const release = holdWorkerAlive(old as unknown as ServiceWorker)

			await vi.advanceTimersByTimeAsync(SW_KEEPALIVE_MS)
			serviceWorker.controller = updated
			await vi.advanceTimersByTimeAsync(SW_KEEPALIVE_MS)
			release()
			await vi.advanceTimersByTimeAsync(SW_KEEPALIVE_MS)

			expect(old.postMessage).toHaveBeenCalledTimes(1)
			expect(updated.postMessage).toHaveBeenCalledTimes(1)
		} finally {
			vi.useRealTimers()
		}
	})

	it("keeps the worker alive with its own messages while the download streams, and stops after", async () => {
		vi.useFakeTimers()

		try {
			let report: (status: SwDownloadStatus) => void = () => undefined
			const sw = fakeServiceWorker(
				() => ({ ok: true }),
				send => {
					report = send
				}
			)
			stubWindow()
			stubServiceWorkerReady(sw)
			const keepAlives = () => sw.postMessage.mock.calls.filter(([msg]) => msg.type === SW_MSG_KEEPALIVE).length

			const { triggerSwDownload } = await freshModule()
			const running = triggerSwDownload(testFile(), save, "transfer-1", () => undefined)

			await vi.waitFor(() => {
				expect(sw.watches).toEqual(["abc-123"])
			})
			// The worker's own heartbeat between ticks, as it repeats its progress while streaming.
			for (let tick = 0; tick < 3; tick++) {
				report({ type: "progress", bytes: 1, total: 1_024 })
				await vi.advanceTimersByTimeAsync(SW_KEEPALIVE_MS)
			}

			expect(keepAlives()).toBe(3)

			report({ type: "done" })
			await running
			await vi.advanceTimersByTimeAsync(SW_KEEPALIVE_MS * 3)

			expect(keepAlives()).toBe(3)
		} finally {
			vi.useRealTimers()
		}
	})

	it("fails a download whose worker goes silent", async () => {
		vi.useFakeTimers()

		try {
			const sw = fakeServiceWorker(
				() => ({ ok: true }),
				() => undefined
			)
			stubWindow()
			stubServiceWorkerReady(sw)

			const { triggerSwDownload } = await freshModule()
			const outcome = triggerSwDownload(testFile(), save, "transfer-1", () => undefined).then(
				() => null,
				(e: unknown) => e
			)

			await vi.advanceTimersByTimeAsync(SW_DOWNLOAD_STALL_MS)

			const failure = await outcome

			expect(asErrorDTO(failure).kind).toBe(DOWNLOAD_STALLED)
			expect(errorLabel(failure)).toBe(errors.DownloadStalled)
		} finally {
			vi.useRealTimers()
		}
	})

	it("fails a download the restarted worker no longer knows with a translated label", async () => {
		const sw = fakeServiceWorker(
			() => ({ ok: true }),
			(report, id) => {
				new DownloadReporter(8).attach(id, { postMessage: report, close: () => undefined } as unknown as MessagePort, false)
			}
		)
		stubWindow()
		stubServiceWorkerReady(sw)

		const { triggerSwDownload } = await freshModule()
		const failure: unknown = await triggerSwDownload(testFile(), save, "transfer-1", () => undefined).then(
			() => null,
			(e: unknown) => e
		)

		expect(asErrorDTO(failure).kind).toBe(DOWNLOAD_GONE)
		expect(errorLabel(failure)).toBe(errors.DownloadGone)
	})

	it("refuses to navigate from a page no worker controls", async () => {
		const sw = fakeServiceWorker(() => ({ ok: true }))
		const location = stubWindow()
		vi.stubGlobal("navigator", { serviceWorker: { ready: Promise.resolve({ active: sw }), controller: null } })

		const { triggerSwDownload } = await freshModule()

		await expect(triggerSwDownload(testFile(), save, "transfer-1", () => undefined)).rejects.toThrow("reloaded")
		expect(location.href).toBe("")
	})
})

// A service worker is terminated whenever it goes idle and restarts with empty module globals — the
// session handed over once per tab is gone, while the page's handoff memo still says it isn't.
function fakeRestartableServiceWorker(): { sw: ReturnType<typeof fakeServiceWorker>; restart: () => void } {
	let hasClient = false
	const sw = fakeServiceWorker(type => {
		if (type === SW_MSG_INIT_CLIENT) {
			hasClient = true

			return { ok: true }
		}

		return hasClient ? { ok: true } : { ok: false, error: SW_ERROR_NO_CLIENT }
	})

	return {
		sw,
		restart: () => {
			hasClient = false
		}
	}
}

describe("registration against a restarted worker", () => {
	it("re-hands the session over and retries the registration once", async () => {
		const location = stubWindow()
		const { sw, restart } = fakeRestartableServiceWorker()
		stubServiceWorkerReady(sw)

		const { saveDownload, triggerSwDownload } = await freshModule()
		const save = await saveDownload("report.pdf")

		if (save.kind !== "sw") {
			throw new Error("expected a sw target")
		}

		restart()

		await triggerSwDownload(testFile(), save, "transfer-1", () => undefined)

		expect(sw.calls.map(call => call.type)).toEqual([
			SW_MSG_INIT_CLIENT,
			SW_MSG_REGISTER_DOWNLOAD,
			SW_MSG_INIT_CLIENT,
			SW_MSG_REGISTER_DOWNLOAD
		])
		expect(toStringified).toHaveBeenCalledTimes(2)
		expect(location.href).toBe(save.url)
	})

	it("heals a zip registration the same way", async () => {
		const location = stubWindow()
		const { sw, restart } = fakeRestartableServiceWorker()
		stubServiceWorkerReady(sw)

		const { saveDownload, triggerSwZipDownload } = await freshModule()
		const save = await saveDownload("Filen.zip")

		if (save.kind !== "sw") {
			throw new Error("expected a sw target")
		}

		restart()

		await triggerSwZipDownload([testFile()], save, "transfer-2", () => undefined)

		expect(sw.calls.filter(call => call.type === SW_MSG_REGISTER_ZIP_DOWNLOAD)).toHaveLength(2)
		expect(location.href).toBe(save.url)
	})

	it("hands the session over only once for concurrent registrations", async () => {
		stubWindow()
		const { sw, restart } = fakeRestartableServiceWorker()
		stubServiceWorkerReady(sw)

		const { saveDownload, triggerSwDownload, triggerSwZipDownload } = await freshModule()
		const first = await saveDownload("a.txt")
		const second = await saveDownload("b.txt")

		if (first.kind !== "sw" || second.kind !== "sw") {
			throw new Error("expected sw targets")
		}

		restart()

		await Promise.all([
			triggerSwDownload(testFile(), first, "transfer-1", () => undefined),
			triggerSwZipDownload([testFile()], second, "transfer-2", () => undefined)
		])

		// One handoff at boot + exactly one heal, never one per registration: each handoff frees the
		// worker's previous client, which a stream started in between would still be holding.
		expect(sw.calls.filter(call => call.type === SW_MSG_INIT_CLIENT)).toHaveLength(2)
		expect(toStringified).toHaveBeenCalledTimes(2)
	})

	it("logs the re-handoff and how the registration that followed it went", async () => {
		stubWindow()
		const { sw, restart } = fakeRestartableServiceWorker()
		stubServiceWorkerReady(sw)

		const { saveDownload, triggerSwDownload } = await freshModule()
		const { log } = await import("@/lib/log")
		const save = await saveDownload("a.txt")

		if (save.kind !== "sw") {
			throw new Error("expected a sw target")
		}

		restart()
		await triggerSwDownload(testFile(), save, "transfer-1", () => undefined)

		expect(
			vi
				.mocked(log.info)
				.mock.calls.filter(([scope]) => scope === "sw")
				.map(([, msg]) => msg)
		).toEqual([
			expect.stringMatching(
				new RegExp(`^registration found no session client type=${SW_MSG_REGISTER_DOWNLOAD} rehandoff=sent ok=true ms=\\d+$`)
			)
		])
	})

	it("logs a registration that still fails after the re-handoff", async () => {
		stubWindow()
		const sw = fakeServiceWorker(type => (type === SW_MSG_INIT_CLIENT ? { ok: true } : { ok: false, error: SW_ERROR_NO_CLIENT }))
		stubServiceWorkerReady(sw)

		const { saveDownload, triggerSwDownload } = await freshModule()
		const { log } = await import("@/lib/log")
		const save = await saveDownload("a.txt")

		if (save.kind !== "sw") {
			throw new Error("expected a sw target")
		}

		await expect(triggerSwDownload(testFile(), save, "transfer-1", () => undefined)).rejects.toThrow()

		expect(
			vi
				.mocked(log.warn)
				.mock.calls.filter(([scope]) => scope === "sw")
				.map(([, msg]) => msg)
		).toEqual([
			expect.stringMatching(
				new RegExp(
					`^registration found no session client type=${SW_MSG_REGISTER_DOWNLOAD} rehandoff=sent ok=false ms=\\d+ err=DownloadWorkerUnavailable: ${SW_ERROR_NO_CLIENT}$`
				)
			)
		])
	})

	it("never re-inits or retries on any other registration failure", async () => {
		stubWindow()
		const sw = fakeServiceWorker(type => (type === SW_MSG_INIT_CLIENT ? { ok: true } : { ok: false, error: "no room" }))
		stubServiceWorkerReady(sw)

		const { saveDownload, triggerSwDownload } = await freshModule()
		const save = await saveDownload("a.txt")

		if (save.kind !== "sw") {
			throw new Error("expected a sw target")
		}

		await expect(triggerSwDownload(testFile(), save, "transfer-1", () => undefined)).rejects.toThrow("no room")

		expect(sw.calls.filter(call => call.type === SW_MSG_INIT_CLIENT)).toHaveLength(1)
		expect(sw.calls.filter(call => call.type === SW_MSG_REGISTER_DOWNLOAD)).toHaveLength(1)
	})
})

describe("a Cancel before the download reached the browser", () => {
	const triggers = [
		{
			what: "file",
			run: (module: Awaited<ReturnType<typeof freshModule>>, save: SwSaveTarget) =>
				module.triggerSwDownload(testFile(), save, "transfer-1", () => undefined)
		},
		{
			what: "zip",
			run: (module: Awaited<ReturnType<typeof freshModule>>, save: SwSaveTarget) =>
				module.triggerSwZipDownload([testFile()], save, "transfer-1", () => undefined)
		}
	]

	it.each(triggers)("ends a $what download at once while the session is handed over again, never navigating", async ({ run }) => {
		const location = stubWindow()
		let handovers = 0
		// The worker was stopped since the first handover, and never answers the second one here.
		const sw = fakeServiceWorker(type => {
			if (type === SW_MSG_INIT_CLIENT) {
				return ++handovers === 1 ? { ok: true } : null
			}

			return handovers > 2 ? { ok: true } : { ok: false, error: SW_ERROR_NO_CLIENT }
		})
		stubServiceWorkerReady(sw)

		const module = await freshModule()
		const save = await module.saveDownload("report.pdf")

		if (save.kind !== "sw") {
			throw new Error("expected a sw target")
		}

		const running = run(module, save)
		const outcome = running.then(
			() => null,
			(e: unknown) => asErrorDTO(e).kind
		)

		await vi.waitFor(() => {
			expect(handovers).toBe(2)
		})
		expect(module.cancelSwDownload("transfer-1")).toBe(true)
		await expect(outcome).resolves.toBe("Cancelled")
		expect(module.cancelSwDownload("transfer-1")).toBe(false)

		// The handover other downloads may wait on still completes; its registration no longer navigates.
		handovers = 3
		openChannels.at(-1)?.port2.postMessage({ ok: true })
		await new Promise(resolve => setTimeout(resolve, 10))

		expect(sw.watches).toEqual([])
		expect(location.href).toBe("")
	})

	it("heeds a Cancel arriving as the registration lands", async () => {
		const location = stubWindow()
		const { cancelSwDownload, triggerSwDownload } = await freshModule()
		const sw = fakeServiceWorker(type => {
			if (type === SW_MSG_REGISTER_DOWNLOAD) {
				queueMicrotask(() => {
					cancelSwDownload("transfer-1")
				})
			}

			return { ok: true }
		})
		stubServiceWorkerReady(sw)

		const save: SwSaveTarget = { kind: "sw", id: "abc-123", url: `${SW_DOWNLOAD_PREFIX}abc-123`, name: "report.pdf" }

		await expect(triggerSwDownload(testFile(), save, "transfer-1", () => undefined)).rejects.toMatchObject({
			dto: { kind: "Cancelled" }
		})
		expect(sw.watches).toEqual([])
		expect(location.href).toBe("")
	})
})

// A navigation cancels one whose download has not reached the browser yet, so downloads started together navigate
// one after another.
describe("several downloads started together", () => {
	function target(id: string): SwSaveTarget {
		return { kind: "sw", id, url: `${SW_DOWNLOAD_PREFIX}${id}`, name: `${id}.bin` }
	}

	async function harness() {
		const location = stubWindow()
		const reports = new Map<string, (status: SwDownloadStatus) => void>()
		const sw = fakeServiceWorker(
			() => ({ ok: true }),
			(send, id) => {
				reports.set(id, send)
			}
		)

		stubServiceWorkerReady(sw)

		const module = await freshModule()

		return {
			...module,
			sw,
			location,
			report: (id: string, status: SwDownloadStatus) => {
				reports.get(id)?.(status)
			},
			start: (id: string) =>
				module
					.triggerSwDownload(testFile(), target(id), id, () => undefined)
					.then(
						() => "done",
						(e: unknown) => asErrorDTO(e).kind
					),
			watched: (...ids: string[]) =>
				vi.waitFor(() => {
					expect(sw.watches).toEqual(ids)
				}),
			settle: () => new Promise(resolve => setTimeout(resolve, 10))
		}
	}

	it("navigates to the next one only once the one before has bytes in the browser", async () => {
		const { start, report, watched, settle, location, sw } = await harness()
		const a = start("a")
		const b = start("b")

		await watched("a")
		// The browser asks for the body and the SDK counts bytes it still buffers: neither has made it a download yet.
		report("a", { type: "progress", bytes: 0, total: null })
		report("a", { type: "reading" })
		report("a", { type: "progress", bytes: 512, total: 1_024 })
		await settle()

		expect(sw.watches).toEqual(["a"])
		expect(location.href).toBe(`${SW_DOWNLOAD_PREFIX}a`)
		// Registered only at its turn: the worker may be stopped, or crowd it out, while it waits.
		expect(sw.calls.filter(call => call.type === SW_MSG_REGISTER_DOWNLOAD).map(call => call.payload["id"])).toEqual(["a"])

		report("a", { type: "progress", bytes: 1, total: 1_024, saving: true })
		await watched("a", "b")

		expect(location.href).toBe(`${SW_DOWNLOAD_PREFIX}b`)

		report("a", { type: "done" })
		report("b", { type: "done" })

		await expect(Promise.all([a, b])).resolves.toEqual(["done", "done"])
	})

	it.each([
		{ how: "finishes (an empty file)", status: { type: "done" } as SwDownloadStatus },
		{ how: "fails", status: { type: "failed", error: plainErrorDTO("boom") } as SwDownloadStatus }
	])("moves on when the one before $how", async ({ status }) => {
		const { start, report, watched } = await harness()

		void start("a")
		void start("b")
		await watched("a")
		report("a", status)
		await watched("a", "b")
	})

	it("moves on when a registration fails", async () => {
		const location = stubWindow()
		const sw = fakeServiceWorker((type, payload) =>
			type === SW_MSG_REGISTER_DOWNLOAD && payload["id"] === "a" ? { ok: false, error: "no room" } : { ok: true }
		)

		stubServiceWorkerReady(sw)

		const { triggerSwDownload } = await freshModule()
		const a = triggerSwDownload(testFile(), target("a"), "a", () => undefined)
		const b = triggerSwDownload(testFile(), target("b"), "b", () => undefined)

		await expect(a).rejects.toThrow("no room")
		await b

		expect(location.href).toBe(`${SW_DOWNLOAD_PREFIX}b`)
	})

	it("moves on at the row's Cancel of the one before", async () => {
		const { start, report, watched, cancelSwDownload, sw } = await harness()
		const a = start("a")

		void start("b")
		await watched("a")
		expect(cancelSwDownload("a")).toBe(true)
		expect(sw.cancels).toEqual(["a"])
		await watched("a", "b")
		report("a", { type: "failed", error: plainErrorDTO("download cancelled", "Cancelled") })

		await expect(a).resolves.toBe("Cancelled")
	})

	it("drops a waiting one at its row's Cancel, before anything is registered for it", async () => {
		const { start, report, watched, settle, cancelSwDownload, sw } = await harness()

		void start("a")

		const b = start("b")

		void start("c")
		await watched("a")
		expect(cancelSwDownload("b")).toBe(true)
		await expect(b).resolves.toBe("Cancelled")
		await settle()
		expect(sw.watches).toEqual(["a"])

		report("a", { type: "progress", bytes: 1, total: 1_024, saving: true })
		await watched("a", "c")
		expect(sw.calls.map(call => call.payload["id"])).not.toContain("b")
	})

	it("stops a waiting stream's producer at the row's Cancel, and drops one whose producer gave up", async () => {
		const { start, report, watched, settle, cancelSwDownload, triggerSwStreamDownload, sw } = await harness()
		const stream = (id: string, onCancel: () => void, signal?: AbortSignal) =>
			triggerSwStreamDownload(target(id), id, new ReadableStream<Uint8Array>(), 1, onCancel, undefined, signal)

		void start("a")
		await watched("a")

		const onCancel = vi.fn()
		const cancelled = stream("b", onCancel)
		const producer = new AbortController()
		const onGivenUp = vi.fn()
		const givenUp = stream("c", onGivenUp, producer.signal)

		expect(cancelSwDownload("b")).toBe(true)
		await expect(cancelled).rejects.toMatchObject({ dto: { kind: "Cancelled" } })
		expect(onCancel).toHaveBeenCalledOnce()

		producer.abort(new Error("gave up"))
		await expect(givenUp).rejects.toThrow("gave up")
		expect(onGivenUp).not.toHaveBeenCalled()

		report("a", { type: "done" })
		await settle()
		expect(sw.watches).toEqual(["a"])
	})

	it("ends a waiting stream at once when the SDK call writing it fails, never navigating to it", async () => {
		const { start, report, watched, settle, sw } = await harness()
		const { streamProducerToSw } = await import("@/features/drive/lib/swStreamProducer")

		void start("a")
		await watched("a")

		const failure = new Error("damaged")
		const sdk = Promise.withResolvers<undefined>()
		const waiting = streamProducerToSw(target("b"), "b", 8, async writable => {
			await writable.getWriter().write(new Uint8Array([1]))

			return sdk.promise
		})

		// Its first byte is written: it waits for its turn.
		await settle()
		sdk.reject(failure)
		await expect(waiting).rejects.toBe(failure)

		report("a", { type: "done" })
		await settle()
		expect(sw.calls.map(call => call.payload["id"])).not.toContain("b")
		expect(sw.watches).toEqual(["a"])
	})

	it("never reads a producer that gave up after the navigation as a cancel", async () => {
		vi.useFakeTimers()

		try {
			const { watched, triggerSwStreamDownload } = await harness()
			const producer = new AbortController()
			const running = triggerSwStreamDownload(
				target("a"),
				"a",
				new ReadableStream<Uint8Array>(),
				1,
				vi.fn(),
				undefined,
				producer.signal
			).catch((e: unknown) => asErrorDTO(e).kind)

			await watched("a")
			producer.abort(new Error("gave up"))
			await vi.advanceTimersByTimeAsync(SW_DOWNLOAD_STALL_MS)
			await expect(running).resolves.toBe(DOWNLOAD_STALLED)
		} finally {
			vi.useRealTimers()
		}
	})

	it("counts a waiting one as stalled only from its own navigation, and holds nothing up for ever", async () => {
		vi.useFakeTimers()

		try {
			const { start, report, watched, location, SW_DOWNLOAD_TURN_MS } = await harness()
			const a = start("a")
			const b = start("b")

			await watched("a")

			// Alive but without a byte (a zip still being prepared): the next one goes once the bound passed.
			const beats = Math.floor((SW_DOWNLOAD_TURN_MS - 1) / 5_000)

			for (let beat = 0; beat < beats; beat++) {
				await vi.advanceTimersByTimeAsync(5_000)
				report("a", { type: "progress", bytes: 0, total: null })
			}

			expect(location.href).toBe(`${SW_DOWNLOAD_PREFIX}a`)
			await vi.advanceTimersByTimeAsync(5_000)
			await watched("a", "b")

			// The navigation made the browser drop it: said as a failure, never as the user's own cancel.
			report("a", { type: "failed", error: plainErrorDTO("download cancelled", "Cancelled") })
			await expect(a).resolves.toBe(DOWNLOAD_STALLED)

			report("b", { type: "progress", bytes: 1, total: 1_024, saving: true })
			report("b", { type: "failed", error: plainErrorDTO("download cancelled", "Cancelled") })
			await expect(b).resolves.toBe("Cancelled")
		} finally {
			vi.useRealTimers()
		}
	})

	it("still reads a cancel in the browser's own download UI as one when nothing navigated after it", async () => {
		const { start, report, watched } = await harness()
		const a = start("a")

		await watched("a")
		report("a", { type: "failed", error: plainErrorDTO("download cancelled", "Cancelled") })

		await expect(a).resolves.toBe("Cancelled")
	})

	it("keeps the worker alive while a download waits, and stops after", async () => {
		vi.useFakeTimers()

		try {
			const { start, report, watched, cancelSwDownload, sw } = await harness()
			const keepAlives = () => sw.postMessage.mock.calls.filter(([msg]) => msg.type === SW_MSG_KEEPALIVE).length
			const a = start("a")
			const b = start("b")

			await watched("a")
			await vi.advanceTimersByTimeAsync(SW_KEEPALIVE_MS)
			expect(keepAlives()).toBe(1)

			cancelSwDownload("b")
			report("a", { type: "done" })
			await Promise.all([a, b])
			await vi.advanceTimersByTimeAsync(SW_KEEPALIVE_MS * 2)
			expect(keepAlives()).toBe(1)
		} finally {
			vi.useRealTimers()
		}
	})
})

describe("sendToSw", () => {
	it("closes the message port once the worker acks", async () => {
		stubWindow()
		stubServiceWorkerReady(fakeServiceWorker(() => ({ ok: true })))

		const { saveDownload } = await freshModule()
		await saveDownload("a.txt")

		expect(openChannels).toHaveLength(1)
		expect(openChannels.every(channel => channel.port1.closed)).toBe(true)
	})

	it("notes the worker instance an ack names", async () => {
		stubWindow()
		stubServiceWorkerReady(fakeServiceWorker(() => ({ ok: true, instance: "0a1b2c3d" })))

		const { saveDownload } = await freshModule()
		const { log } = await import("@/lib/log")

		await saveDownload("a.txt")

		expect(vi.mocked(log.info).mock.calls.map(([, msg]) => msg)).toContain("sw instance id=0a1b2c3d")
	})

	it("rejects instead of pending forever when the worker never acks", async () => {
		vi.useFakeTimers()

		try {
			stubWindow()
			stubServiceWorkerReady(fakeServiceWorker(() => null))

			const { saveDownload } = await freshModule()
			const pending = saveDownload("a.txt").then(
				() => null,
				(error: unknown) => error
			)

			await vi.advanceTimersByTimeAsync(SW_INIT_CLIENT_TIMEOUT_MS + 1)

			const failure = await pending

			expect(failure).toBeInstanceOf(Error)
			expect(failure instanceof Error ? failure.message : null).toBe("service worker did not respond")
			expect(asErrorDTO(failure).kind).toBe(DOWNLOAD_WORKER_UNAVAILABLE)
			expect(errorLabel(failure)).toBe(errors.DownloadWorkerUnavailable)
			expect(openChannels.every(channel => channel.port1.closed)).toBe(true)
		} finally {
			vi.useRealTimers()
		}
	})

	// A cold worker compiles the SDK wasm before it can answer the session handover, which outlasts the
	// ordinary bound on a slow CPU: the page keeps waiting for it rather than falling back.
	it("waits past the ordinary bound for a cold worker's session handover", async () => {
		vi.useFakeTimers()

		try {
			stubWindow()
			stubServiceWorkerReady(fakeServiceWorker(type => (type === SW_MSG_INIT_CLIENT ? null : { ok: true })))

			const { saveDownload } = await freshModule()
			let settled: "resolved" | "rejected" | null = null
			const pending = saveDownload("a.txt").then(
				target => {
					settled = "resolved"

					return target
				},
				(e: unknown) => {
					settled = "rejected"

					throw e
				}
			)

			await vi.advanceTimersByTimeAsync(SW_REQUEST_TIMEOUT_MS + 5_000)
			expect(settled).toBeNull()

			openChannels[0]?.port2.postMessage({ ok: true })

			await expect(pending).resolves.toMatchObject({ kind: "sw" })
		} finally {
			vi.useRealTimers()
		}
	})

	it("labels a refused request and a missing worker through the errors catalog, keeping the worker's text", async () => {
		stubWindow()
		stubServiceWorkerReady(fakeServiceWorker(() => ({ ok: false, error: "quota exceeded in the worker" })))

		const { activeServiceWorker, sendToSw } = await freshModule()
		const refused = await sendToSw(await activeServiceWorker(), "anything", {}).catch((error: unknown) => error)

		expect(refused instanceof Error ? refused.message : null).toBe("quota exceeded in the worker")
		expect(asErrorDTO(refused).kind).toBe(DOWNLOAD_WORKER_UNAVAILABLE)
		expect(errorLabel(refused)).toBe(errors.DownloadWorkerUnavailable)

		stubServiceWorkerReady(null)

		const missing = await activeServiceWorker().catch((error: unknown) => error)

		expect(asErrorDTO(missing).kind).toBe(DOWNLOAD_WORKER_UNAVAILABLE)
		expect(errorLabel(missing)).toBe(errors.DownloadWorkerUnavailable)
	})

	it("keeps the ordinary bound for every other message", async () => {
		vi.useFakeTimers()

		try {
			stubWindow()
			stubServiceWorkerReady(fakeServiceWorker(type => (type === SW_MSG_INIT_CLIENT ? { ok: true } : null)))

			const { triggerSwDownload } = await freshModule()
			const save: SwSaveTarget = { kind: "sw", id: "abc-123", url: `${SW_DOWNLOAD_PREFIX}abc-123`, name: "report.pdf" }
			const pending = expect(triggerSwDownload(testFile(), save, "transfer-1", () => undefined)).rejects.toThrow(
				"service worker did not respond"
			)

			await vi.advanceTimersByTimeAsync(SW_REQUEST_TIMEOUT_MS + 1)
			await pending
		} finally {
			vi.useRealTimers()
		}
	})
})

describe("wipeSwClient", () => {
	it("posts SW_MSG_LOGOUT to the controlling worker so no key material survives sign-out", async () => {
		stubWindow()
		const sw = fakeServiceWorker(() => ({ ok: true }))
		stubServiceWorkerController(sw)

		const { wipeSwClient } = await freshModule()
		await wipeSwClient()

		expect(sw.calls).toEqual([{ type: SW_MSG_LOGOUT, payload: {} }])
	})

	it("asks the worker to refuse nothing for a fresh page redoing an interrupted sign-out's wipes", async () => {
		stubWindow()
		const sw = fakeServiceWorker(() => ({ ok: true }))
		stubServiceWorkerController(sw)

		const { wipeSwClient } = await freshModule()
		await wipeSwClient({ refuse: false })

		expect(sw.calls).toEqual([{ type: SW_MSG_LOGOUT, payload: { refuse: false } }])
	})

	it("never lets a failed or missing ack wedge sign-out", async () => {
		stubWindow()
		stubServiceWorkerController(fakeServiceWorker(() => ({ ok: false, error: "worker is gone" })))

		const { wipeSwClient } = await freshModule()

		await expect(wipeSwClient()).resolves.toBeUndefined()
	})

	it("is a no-op when no worker controls the page (never blocks logout)", async () => {
		stubWindow()
		stubServiceWorkerController(null)

		const { wipeSwClient } = await freshModule()

		await expect(wipeSwClient()).resolves.toBeUndefined()
	})

	it("clears the client-ready memo so the next sign-in re-inits a fresh sw client", async () => {
		stubWindow()
		const sw = fakeServiceWorker(() => ({ ok: true }))
		stubServiceWorkerController(sw)

		const { saveDownload, wipeSwClient } = await freshModule()

		await saveDownload("a.txt")
		expect(toStringified).toHaveBeenCalledTimes(1)

		await wipeSwClient()

		await saveDownload("b.txt")
		expect(toStringified).toHaveBeenCalledTimes(2)
	})
})

describe("triggerSwZipDownload", () => {
	it("registers the items against the token (no size), then navigates via a plain location assignment", async () => {
		const sw = fakeServiceWorker(() => ({ ok: true }))
		const location = stubWindow()
		stubServiceWorkerReady(sw)

		const { triggerSwZipDownload } = await freshModule()
		const items: AnyItemWithContext[] = [testFile({ size: 2_048n }), testFile({ size: 512n })]
		const save: SwSaveTarget = { kind: "sw", id: "abc-123", url: `${SW_DOWNLOAD_PREFIX}abc-123`, name: "Filen.zip" }

		await triggerSwZipDownload(items, save, "transfer-2", () => undefined)

		expect(sw.calls).toEqual([
			{
				type: SW_MSG_INIT_CLIENT,
				payload: { blob: { email: "user@filen.io" }, config: buildJsClientConfig(DEFAULT_TRANSFER_PREFERENCES) }
			},
			{ type: SW_MSG_REGISTER_ZIP_DOWNLOAD, payload: { id: "abc-123", items, name: "Filen.zip" } }
		])
		expect(location.href).toBe(`${SW_DOWNLOAD_PREFIX}abc-123`)
	})

	it("does not navigate when registration fails", async () => {
		const sw = fakeServiceWorker(() => ({ ok: false, error: "no room" }))
		const location = stubWindow()
		stubServiceWorkerReady(sw)

		const { triggerSwZipDownload } = await freshModule()
		const save: SwSaveTarget = { kind: "sw", id: "abc-123", url: `${SW_DOWNLOAD_PREFIX}abc-123`, name: "Filen.zip" }

		await expect(triggerSwZipDownload([testFile()], save, "transfer-2", () => undefined)).rejects.toThrow("no room")
		expect(location.href).toBe("")
	})
})

describe("a download the page streams through the service worker", () => {
	const save: SwSaveTarget = { kind: "sw", id: "abc-123", url: `${SW_DOWNLOAD_PREFIX}abc-123`, name: "entry.txt" }

	it("needs no session handed over for its target", async () => {
		vi.stubGlobal("window", { location: { href: "" } })
		stubServiceWorkerReady(fakeServiceWorker(() => ({ ok: true })))

		const { saveStreamDownload } = await freshModule()
		const target = await saveStreamDownload("entry.txt")

		expect(target).toMatchObject({ kind: "sw", name: "entry.txt" })
		expect(toStringified).not.toHaveBeenCalled()
	})

	it("moves the stream to the worker with its size, then navigates", async () => {
		const sw = fakeServiceWorker(() => ({ ok: true }))
		const location = stubWindow()
		stubServiceWorkerReady(sw)

		const { triggerSwStreamDownload } = await freshModule()
		const stream = new ReadableStream<Uint8Array>()

		await triggerSwStreamDownload(save, "transfer-1", stream, 2_048, () => undefined)

		expect(sw.calls).toEqual([
			{ type: SW_MSG_REGISTER_STREAM_DOWNLOAD, payload: { id: "abc-123", name: "entry.txt", size: 2_048, stream } }
		])
		expect(sw.postMessage.mock.calls[0]?.[1]).toContain(stream)
		expect(toStringified).not.toHaveBeenCalled()
		expect(location.href).toBe(`${SW_DOWNLOAD_PREFIX}abc-123`)
	})

	it("says the download started once the worker reports the browser reading it", async () => {
		let report: (status: SwDownloadStatus) => void = () => undefined
		const sw = fakeServiceWorker(
			() => ({ ok: true }),
			send => {
				report = send
			}
		)
		stubWindow()
		stubServiceWorkerReady(sw)

		const { triggerSwStreamDownload } = await freshModule()
		const onStarted = vi.fn()
		const running = triggerSwStreamDownload(save, "transfer-1", new ReadableStream<Uint8Array>(), null, () => undefined, onStarted)

		await vi.waitFor(() => {
			expect(sw.watches).toEqual(["abc-123"])
		})
		report({ type: "progress", bytes: 0, total: null })
		expect(onStarted).not.toHaveBeenCalled()
		report({ type: "reading" })
		expect(onStarted).toHaveBeenCalledOnce()
		report({ type: "done" })
		await running
	})

	it("refuses a worker that is not this app's current one before anything is registered, in one log line", async () => {
		const sw = fakeServiceWorker(() => ({ ok: true }))
		const location = stubWindow()
		stubServiceWorkerReady(sw)
		controllerIsCurrent.mockResolvedValueOnce(false)

		const { triggerSwStreamDownload } = await freshModule()
		const { log } = await import("@/lib/log")

		vi.mocked(log.warn).mockClear()

		const running = triggerSwStreamDownload(save, "transfer-1", new ReadableStream<Uint8Array>(), 1, () => undefined)

		await expect(running).rejects.toMatchObject({ dto: { kind: DOWNLOAD_NEEDS_RELOAD } })
		expect(sw.postMessage).not.toHaveBeenCalled()
		expect(location.href).toBe("")
		await vi.waitFor(() => {
			expect(vi.mocked(log.warn).mock.calls.filter(call => call[0] === "sw-download")).toHaveLength(1)
		})
		await new Promise(resolve => setTimeout(resolve, 10))
		expect(vi.mocked(log.warn).mock.calls.filter(call => call[0] === "sw-download")).toEqual([
			["sw-download", expect.stringMatching(/^failed what=streamable .* err=DownloadNeedsReload/u)]
		])
	})

	it("gives no stream target where the worker is not this app's current one (archive entries, Download as)", async () => {
		stubWindow()
		stubServiceWorkerReady(fakeServiceWorker(() => ({ ok: true })))
		controllerIsCurrent.mockResolvedValueOnce(false)

		const { saveStreamDownload } = await freshModule()

		await expect(saveStreamDownload("entry.txt")).rejects.toMatchObject({ dto: { kind: DOWNLOAD_NEEDS_RELOAD } })
	})

	it("asks nothing of the worker for a picked file", async () => {
		const handle = { createWritable: vi.fn(() => Promise.resolve({})) }

		stubWindow({ showSaveFilePicker: vi.fn(() => Promise.resolve(handle)) })
		stubServiceWorkerReady(null)

		const { saveStreamDownload } = await freshModule()

		await expect(saveStreamDownload("entry.txt")).resolves.toMatchObject({ kind: "fsa" })
		expect(controllerIsCurrent).not.toHaveBeenCalled()
	})

	it("streams to the worker only when this app's current one controls the page", async () => {
		stubServiceWorkerReady(fakeServiceWorker(() => ({ ok: true })))

		const { canStreamToSw } = await freshModule()
		const { log } = await import("@/lib/log")

		vi.mocked(log.info).mockClear()

		await expect(canStreamToSw()).resolves.toBe(true)
		expect(log.info).not.toHaveBeenCalled()

		controllerIsCurrent.mockResolvedValueOnce(false)

		await expect(canStreamToSw()).resolves.toBe(false)
		expect(vi.mocked(log.info).mock.calls).toEqual([
			["sw-download", expect.stringMatching(/^stream unavailable: controller not current/u)]
		])

		stubServiceWorkerReady(null)
		controllerIsCurrent.mockClear()

		await expect(canStreamToSw()).resolves.toBe(false)
		expect(controllerIsCurrent).not.toHaveBeenCalled()
	})

	it("streams to the worker that takes over within the wait", async () => {
		const sw = fakeServiceWorker(() => ({ ok: true }))
		const serviceWorker = { ready: Promise.resolve({ active: sw }), controller: null as typeof sw | null }

		vi.stubGlobal("navigator", { serviceWorker })
		awaitTakeover.mockImplementationOnce(() => {
			serviceWorker.controller = sw

			return Promise.resolve()
		})
		controllerIsCurrent.mockClear()

		const { canStreamToSw } = await freshModule()

		await expect(canStreamToSw()).resolves.toBe(true)
		expect(awaitTakeover).toHaveBeenCalledWith(SW_CONTROL_TIMEOUT_MS)
		expect(controllerIsCurrent).toHaveBeenCalledOnce()
	})

	it("leaves the buffered save when the takeover does not complete in time, asking the old worker once", async () => {
		stubServiceWorkerReady(fakeServiceWorker(() => ({ ok: true })))
		controllerIsCurrent.mockClear()
		controllerIsCurrent.mockResolvedValueOnce(false)
		awaitTakeover.mockClear()

		const { canStreamToSw } = await freshModule()

		await expect(canStreamToSw()).resolves.toBe(false)
		expect(awaitTakeover).toHaveBeenCalledWith(SW_CONTROL_TIMEOUT_MS)
		expect(controllerIsCurrent).toHaveBeenCalledOnce()
	})

	it("stops the producer too when the row cancels it", async () => {
		let report: (status: SwDownloadStatus) => void = () => undefined
		const sw = fakeServiceWorker(
			() => ({ ok: true }),
			send => {
				report = send
			}
		)
		stubWindow()
		stubServiceWorkerReady(sw)

		const { triggerSwStreamDownload, cancelSwDownload } = await freshModule()
		const onCancel = vi.fn()
		const running = triggerSwStreamDownload(save, "transfer-1", new ReadableStream<Uint8Array>(), 1, onCancel)

		await vi.waitFor(() => {
			expect(sw.watches).toEqual(["abc-123"])
		})
		expect(cancelSwDownload("transfer-1")).toBe(true)
		expect(sw.cancels).toEqual(["abc-123"])
		expect(onCancel).toHaveBeenCalledOnce()

		report({ type: "failed", error: plainErrorDTO("download cancelled", "Cancelled") })
		await expect(running).rejects.toMatchObject({ dto: { kind: "Cancelled" } })
	})

	it("refuses an uncontrolled page before anything is registered", async () => {
		vi.stubGlobal("navigator", { serviceWorker: { controller: null, ready: Promise.resolve({ active: null }) } })

		const { assertSwControlled } = await freshModule()

		let thrown: unknown

		try {
			assertSwControlled()
		} catch (error) {
			thrown = error
		}

		// Told in the user's words, wherever a download reports it (a drive download, Download as, an archive entry).
		expect(errorLabel(thrown)).toBe(errors.DownloadNeedsReload)
	})

	it("tells whether streams can be transferred, probing once", async () => {
		const { canTransferStreams } = await freshModule()

		expect(canTransferStreams()).toBe(true)

		const refusing = vi.fn(() => {
			throw new DOMException("not transferable", "DataCloneError")
		})

		vi.stubGlobal("structuredClone", refusing)

		expect(canTransferStreams()).toBe(true)

		const fresh = await freshModule()

		expect(fresh.canTransferStreams()).toBe(false)
		expect(refusing).toHaveBeenCalledOnce()
	})
})

// The picked file's own failures (File System Access): a file changed on disk since the write began is written once
// more into a fresh writable of the same handle; every failure of the file itself reads as DownloadSaveFailed.
describe("writing into the picked file", () => {
	function changedOnDisk(): DOMException {
		return new DOMException("The state had changed since it was read from disk.", "InvalidStateError")
	}

	// A real WritableStream, so pipeTo runs the genuine stream protocol; `write` is the FSA convenience call a
	// buffered write makes. `failClose` rejects its commit.
	function pickedWritable(written: Uint8Array[], failClose?: () => Error | undefined): FileSystemWritableFileStream {
		const stream = new WritableStream<Uint8Array>({
			write: chunk => {
				written.push(chunk)
			},
			close: () => {
				const error = failClose?.()

				if (error !== undefined) {
					throw error
				}
			}
		})

		return Object.assign(stream, {
			write: (data: BufferSource | Blob | string) => {
				written.push(data as Uint8Array)

				return Promise.resolve()
			},
			seek: () => Promise.resolve(),
			truncate: () => Promise.resolve()
		})
	}

	// The picked target: `first` is the writable the picker made, each createWritable() the next of `next`.
	function pickedTarget(
		first: FileSystemWritableFileStream,
		next: (() => Promise<FileSystemWritableFileStream>)[] = []
	): { target: FsaSaveTarget; createWritable: ReturnType<typeof vi.fn>; remove: ReturnType<typeof vi.fn> } {
		const remove = vi.fn(() => Promise.resolve())
		const createWritable = vi.fn(() => next.shift()?.() ?? Promise.reject(new Error("no writable")))
		const handle = { kind: "file", name: "picked", createWritable, remove } as unknown as FileSystemFileHandle

		return { target: { kind: "fsa", handle, writable: first }, createWritable, remove }
	}

	// A producer writing `chunks` into the transferred stream, recording when each run starts and settles.
	function producer(chunks: Uint8Array[], events: string[]) {
		let runs = 0

		return vi.fn(async (transferred: WritableStream<Uint8Array>) => {
			const run = ++runs

			events.push(`start ${String(run)}`)

			const writer = transferred.getWriter()

			for (const chunk of chunks) {
				await writer.write(chunk)
			}

			await writer.close()
			events.push(`end ${String(run)}`)
		})
	}

	it("maps only the picked file's own failures, keeping the browser's text for the logs", async () => {
		const { asPickedFileFailure } = await freshModule()

		for (const name of ["InvalidStateError", "NoModificationAllowedError", "NotReadableError", "NotFoundError", "QuotaExceededError"]) {
			const dto = asErrorDTO(asPickedFileFailure(new DOMException("raw text", name)))

			expect(dto.kind).toBe(DOWNLOAD_SAVE_FAILED)
			expect(dto.message).toBe(`${name}: raw text`)
			expect(errorLabel(dto)).toBe(errors.DownloadSaveFailed)
		}

		const abort = new DOMException("The user aborted a request.", "AbortError")
		const cancelled = plainErrorDTO("cancelled", "Cancelled")
		const other = new Error("InvalidStateError")

		expect(asPickedFileFailure(abort)).toBe(abort)
		expect(asPickedFileFailure(cancelled)).toBe(cancelled)
		expect(asPickedFileFailure(other)).toBe(other)
	})

	it("writes held bytes once more into a fresh writable when the commit finds the file changed", async () => {
		const { writeBytesToPickedFile } = await freshModule()
		const firstWritten: Uint8Array[] = []
		const retryWritten: Uint8Array[] = []
		const { target, createWritable, remove } = pickedTarget(pickedWritable(firstWritten, changedOnDisk), [
			() => Promise.resolve(pickedWritable(retryWritten))
		])
		const bytes = new Uint8Array([1, 2, 3])

		await writeBytesToPickedFile(target, bytes)

		expect(createWritable).toHaveBeenCalledOnce()
		expect(retryWritten).toEqual([bytes])
		expect(remove).not.toHaveBeenCalled()
	})

	it("surfaces DownloadSaveFailed and discards the file when the retry fails too", async () => {
		const { writeBytesToPickedFile } = await freshModule()
		const { target, createWritable, remove } = pickedTarget(pickedWritable([], changedOnDisk), [
			() => Promise.resolve(pickedWritable([], changedOnDisk))
		])

		const error = await writeBytesToPickedFile(target, new Uint8Array([1])).catch((e: unknown) => e)

		expect(asErrorDTO(error).kind).toBe(DOWNLOAD_SAVE_FAILED)
		expect(asErrorDTO(error).message).toContain("InvalidStateError")
		expect(createWritable).toHaveBeenCalledOnce()
		expect(remove).toHaveBeenCalledOnce()
	})

	it("surfaces DownloadSaveFailed when the file cannot be reopened for the retry", async () => {
		const { writeBytesToPickedFile } = await freshModule()
		const { target, remove } = pickedTarget(pickedWritable([], changedOnDisk), [
			() => Promise.reject(new DOMException("gone", "NotFoundError"))
		])

		const error = await writeBytesToPickedFile(target, new Uint8Array([1])).catch((e: unknown) => e)

		expect(asErrorDTO(error).kind).toBe(DOWNLOAD_SAVE_FAILED)
		expect(remove).toHaveBeenCalledOnce()
	})

	it("re-runs a streamed write only after the first producer settled, restarting progress first", async () => {
		const { pipeToPickedFile } = await freshModule()
		const events: string[] = []
		const retryWritten: Uint8Array[] = []
		const { target, remove } = pickedTarget(
			pickedWritable([], () => {
				events.push("commit failed")

				return changedOnDisk()
			}),
			[() => Promise.resolve(pickedWritable(retryWritten))]
		)
		const chunks = [new Uint8Array([1, 2]), new Uint8Array([3])]
		const run = producer(chunks, events)

		await pipeToPickedFile(target, run, {
			onRetry: () => {
				events.push("retry")
			}
		})

		expect(run).toHaveBeenCalledTimes(2)
		// The first producer's end and the failed commit race (the close reaches the file a tick later); the retry
		// must follow both.
		expect(events.slice(0, 3).toSorted()).toEqual(["commit failed", "end 1", "start 1"])
		expect(events[0]).toBe("start 1")
		expect(events.slice(3)).toEqual(["retry", "start 2", "end 2"])
		expect(retryWritten).toEqual(chunks)
		expect(remove).not.toHaveBeenCalled()
	})

	it("retries a streamed write whose file changed mid-stream, not only at the commit", async () => {
		const { pipeToPickedFile } = await freshModule()
		const broken = Object.assign(
			new WritableStream<Uint8Array>({
				write: () => {
					throw changedOnDisk()
				}
			}),
			{ write: () => Promise.resolve(), seek: () => Promise.resolve(), truncate: () => Promise.resolve() }
		)
		const retryWritten: Uint8Array[] = []
		const { target } = pickedTarget(broken, [() => Promise.resolve(pickedWritable(retryWritten))])
		const run = vi.fn(async (transferred: WritableStream<Uint8Array>) => {
			const writer = transferred.getWriter()

			await writer.write(new Uint8Array([7]))
			await writer.close()
		})

		await pipeToPickedFile(target, run)

		expect(run).toHaveBeenCalledTimes(2)
		expect(retryWritten).toEqual([new Uint8Array([7])])
	})

	it("never retries any other failure of the file, mapping it all the same", async () => {
		const { pipeToPickedFile } = await freshModule()
		const { target, createWritable, remove } = pickedTarget(
			pickedWritable([], () => new DOMException("disk full", "QuotaExceededError"))
		)
		const run = producer([new Uint8Array([1])], [])

		const error = await pipeToPickedFile(target, run, { onRetry: vi.fn() }).catch((e: unknown) => e)

		expect(asErrorDTO(error).kind).toBe(DOWNLOAD_SAVE_FAILED)
		expect(run).toHaveBeenCalledOnce()
		expect(createWritable).not.toHaveBeenCalled()
		expect(remove).toHaveBeenCalledOnce()
	})

	it("passes a cancel and a producer's own failure through unchanged, without a retry", async () => {
		const { pipeToPickedFile } = await freshModule()

		for (const failure of [
			plainErrorDTO("cancelled", "Cancelled"),
			new DOMException("aborted", "AbortError"),
			plainErrorDTO("offline", "Network")
		]) {
			const { target, createWritable, remove } = pickedTarget(pickedWritable([]))
			const run = vi.fn<(transferred: WritableStream<Uint8Array>) => Promise<void>>().mockRejectedValue(failure)

			await expect(pipeToPickedFile(target, run)).rejects.toBe(failure)
			expect(run).toHaveBeenCalledOnce()
			expect(createWritable).not.toHaveBeenCalled()
			expect(remove).toHaveBeenCalledOnce()
		}
	})

	it("stops at a Cancel the row sent between the two attempts", async () => {
		const { notePickedFileCancel, pipeToPickedFile } = await freshModule()
		const { target, remove } = pickedTarget(pickedWritable([], changedOnDisk), [
			() => {
				notePickedFileCancel("t1")

				return Promise.resolve(pickedWritable([]))
			}
		])
		const run = producer([new Uint8Array([1])], [])
		const onRetry = vi.fn()

		const error = await pipeToPickedFile(target, run, { transferId: "t1", onRetry }).catch((e: unknown) => e)

		expect(asErrorDTO(error).kind).toBe("Cancelled")
		expect(run).toHaveBeenCalledOnce()
		expect(onRetry).not.toHaveBeenCalled()
		expect(remove).toHaveBeenCalledOnce()
	})

	it("pauses the retry when the row was paused between the two attempts, and forgets the write once it ends", async () => {
		const { notePickedFileCancel, notePickedFilePaused, pipeToPickedFile } = await freshModule()
		const { target } = pickedTarget(pickedWritable([], changedOnDisk), [
			() => {
				notePickedFilePaused("t2", true)

				return Promise.resolve(pickedWritable([]))
			}
		])
		const run = producer([new Uint8Array([1])], [])

		await pipeToPickedFile(target, run, { transferId: "t2" })

		expect(run).toHaveBeenCalledTimes(2)
		expect(pauseTransfer).toHaveBeenCalledExactlyOnceWith("t2")

		// A later write under the same id starts clean.
		notePickedFileCancel("t2")

		const next = pickedTarget(pickedWritable([]))

		await pipeToPickedFile(next.target, producer([new Uint8Array([1])], []), { transferId: "t2" })
		expect(next.remove).not.toHaveBeenCalled()
	})

	it("discards a picked file once however many times it is asked", async () => {
		const { discardPickedFile } = await freshModule()
		const { target, remove } = pickedTarget(pickedWritable([]))

		await discardPickedFile(target)
		await discardPickedFile(target)

		expect(remove).toHaveBeenCalledOnce()
	})
})
