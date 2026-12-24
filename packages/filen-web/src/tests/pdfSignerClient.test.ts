import { readFileSync } from "node:fs"
import { webcrypto } from "node:crypto"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import * as Comlink from "comlink"
import forge from "node-forge"
import type { AnyFile } from "@filen/sdk-rs"
import { createPdfSignerApi } from "@/features/pdf/workers/pdfSignerCore"
import { runPreviewDisposers } from "@/lib/workers/previewDisposers"
import { fakeInstance } from "@/tests/support/fakeInstance"

// The page side of the signer with both workers played on this thread (the core over Comlink on a MessageChannel):
// a modern container never starts the legacy signer; a legacy one is read again there and signed with. A worker can be
// one whose script failed to load (it only fires "error") or one that never answers.

const { sdkApi, recoverIfNewerBuild } = vi.hoisted(() => ({
	sdkApi: {
		openRangePort: vi.fn<(port: MessagePort, file: unknown, token: string) => Promise<void>>(),
		cancelPreviewDownload: vi.fn<(token: string) => Promise<void>>()
	},
	recoverIfNewerBuild: vi.fn()
}))

const started: string[] = []
const stopped: string[] = []
const broken = new Set<string>()
const silent = new Set<string>()
let breakLast: () => void = () => undefined

function fakeWorker(kind: string, legacy: boolean) {
	return class {
		private readonly port: MessagePort
		private readonly events = new EventTarget()

		constructor() {
			const { port1, port2 } = new MessageChannel()

			started.push(kind)

			if (!broken.has(kind) && !silent.has(kind)) Comlink.expose(createPdfSignerApi(webcrypto.subtle, legacy ? forge : null), port2)

			this.port = port1
			breakLast = () => {
				this.events.dispatchEvent(new Event("error"))
			}

			if (broken.has(kind)) queueMicrotask(breakLast)
		}

		postMessage(message: unknown, transfer: Transferable[]): void {
			this.port.postMessage(message, transfer)
		}

		addEventListener(type: "message" | "error" | "messageerror", listener: (event: Event) => void): void {
			if (type !== "message") {
				this.events.addEventListener(type, listener)

				return
			}

			this.port.addEventListener(type, listener)
			this.port.start()
		}

		removeEventListener(type: "message", listener: (event: MessageEvent) => void): void {
			this.port.removeEventListener(type, listener)
		}

		terminate(): void {
			stopped.push(kind)
			this.port.close()
		}
	}
}

vi.mock("@/features/pdf/workers/pdfSigner.worker.ts?worker", () => ({ default: fakeWorker("signer", false) }))
vi.mock("@/features/pdf/workers/pdfSignerLegacy.worker.ts?worker", () => ({ default: fakeWorker("legacy", true) }))
vi.mock("@/lib/sdk/client", () => ({ sdkApi }))
vi.mock("@/lib/appUpdate", () => ({ recoverIfNewerBuild }))

const { openPdfSigner } = await import("@/features/pdf/signing/signerClient")

function p12(name: string): File {
	return new File(
		[readFileSync(new URL(`../../../filen-office/src/tests/fixtures/pdfsign/p12/${name}.p12`, import.meta.url))],
		`${name}.p12`
	)
}

async function openLegacyContainer() {
	const opened = await openPdfSigner({ kind: "device", file: p12("legacy-3des") })

	if (!opened.ok) throw new Error(opened.reason)

	return opened.signer
}

beforeEach(() => {
	sdkApi.openRangePort.mockResolvedValue(undefined)
	sdkApi.cancelPreviewDownload.mockResolvedValue(undefined)
})

afterEach(() => {
	started.length = 0
	stopped.length = 0
	broken.clear()
	silent.clear()
})

describe("the certificate signer's workers", () => {
	it("signs with a modern container without starting the legacy signer", async () => {
		const opened = await openPdfSigner({ kind: "device", file: p12("p256") })

		if (!opened.ok) throw new Error(opened.reason)

		expect((await opened.signer.unlock("fixture-password")).ok).toBe(true)
		expect((await opened.signer.sign(new Uint8Array(32))).length).toBeGreaterThan(0)

		opened.signer.terminate()

		expect(started).toEqual(["signer"])
		expect(stopped).toEqual(["signer"])
	})

	it("reads a legacy container again in the legacy signer and signs there", async () => {
		const opened = await openPdfSigner({ kind: "device", file: p12("legacy-3des") })

		if (!opened.ok) throw new Error(opened.reason)

		// The container's integrity check needs no legacy cipher: a wrong password is told without the legacy signer.
		expect(await opened.signer.unlock("wrong")).toEqual({ ok: false, reason: "password" })
		expect(started).toEqual(["signer"])
		expect((await opened.signer.unlock("fixture-password")).ok).toBe(true)
		expect(stopped).toEqual(["signer"])
		expect((await opened.signer.sign(new Uint8Array(32))).length).toBeGreaterThan(0)

		opened.signer.terminate()

		expect(started).toEqual(["signer", "legacy"])
		expect(stopped).toEqual(["signer", "legacy"])
	})

	it("starts the legacy signer once for a key no signer takes", async () => {
		const opened = await openPdfSigner({ kind: "device", file: p12("brainpool") })

		if (!opened.ok) throw new Error(opened.reason)

		expect(await opened.signer.unlock("fixture-password")).toEqual({ ok: false, reason: "algorithm" })
		expect(await opened.signer.unlock("fixture-password")).toEqual({ ok: false, reason: "algorithm" })
		expect(started).toEqual(["signer", "legacy"])

		opened.signer.terminate()
	})
})

describe("a signer whose worker is gone", () => {
	it("answers readFailed when its script does not load, and looks for a newer build", async () => {
		broken.add("signer")

		expect(await openPdfSigner({ kind: "device", file: p12("p256") })).toEqual({ ok: false, reason: "readFailed" })
		expect(stopped).toEqual(["signer"])
		expect(recoverIfNewerBuild).toHaveBeenCalledTimes(1)
	})

	it("drops the drive file's range port when it broke before the port was served", async () => {
		broken.add("signer")
		sdkApi.openRangePort.mockImplementation(() => new Promise(resolve => setTimeout(resolve, 5)))

		expect(await openPdfSigner({ kind: "drive", file: fakeInstance<AnyFile>({ size: 10n }) })).toEqual({
			ok: false,
			reason: "readFailed"
		})
		expect(stopped).toEqual(["signer"])
		expect(sdkApi.cancelPreviewDownload).toHaveBeenCalledExactlyOnceWith(sdkApi.openRangePort.mock.lastCall?.[2])
	})

	it("answers readFailed when only the legacy signer does not load, and tries it again at the next unlock", async () => {
		const signer = await openLegacyContainer()

		broken.add("legacy")
		expect(await signer.unlock("fixture-password")).toEqual({ ok: false, reason: "readFailed" })
		expect(stopped).toEqual(["legacy"])

		broken.clear()
		expect((await signer.unlock("fixture-password")).ok).toBe(true)
		expect((await signer.sign(new Uint8Array(32))).length).toBeGreaterThan(0)

		signer.terminate()
		expect(started).toEqual(["signer", "legacy", "legacy"])
		expect(stopped).toEqual(["legacy", "signer", "legacy"])
	})

	it("stops a legacy signer that is still loading when it is terminated", async () => {
		const signer = await openLegacyContainer()

		silent.add("legacy")

		const unlocked = signer.unlock("fixture-password")

		await vi.waitFor(() => {
			expect(started).toEqual(["signer", "legacy"])
		})
		signer.terminate()

		expect([...stopped].sort()).toEqual(["legacy", "signer"])
		expect(await unlocked).toEqual({ ok: false, reason: "readFailed" })
		expect(stopped).toHaveLength(2)
		expect(recoverIfNewerBuild).not.toHaveBeenCalled()
	})

	it.each([
		[
			"breaks",
			() => {
				breakLast()
			}
		],
		["is ended at sign-out", runPreviewDisposers]
	])("rejects a signature when the worker %s", async (_how, end) => {
		const opened = await openPdfSigner({ kind: "device", file: p12("p256") })

		if (!opened.ok) throw new Error(opened.reason)

		await opened.signer.unlock("fixture-password")

		const signature = opened.signer.sign(new Uint8Array(32))

		end()

		await expect(signature).rejects.toThrow()
		expect(stopped).toEqual(["signer"])
	})
})
