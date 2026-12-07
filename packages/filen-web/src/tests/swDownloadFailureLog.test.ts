import { beforeEach, describe, expect, it, vi } from "vitest"
import { log } from "@/lib/log"
import { ErrorWithDTO, plainErrorDTO } from "@/lib/sdk/errors"

// One line per service-worker download that failed, with the worker's state read after the failure; none for a cancel,
// none twice for one failure, and never a request of its own.

const { controllerProtocolVersion, knownControllerProtocolVersion } = vi.hoisted(() => ({
	controllerProtocolVersion: vi.fn<() => Promise<number | null>>(),
	knownControllerProtocolVersion: vi.fn<() => number | undefined>()
}))

vi.mock("@/lib/sw/register", () => ({ controllerProtocolVersion, knownControllerProtocolVersion }))

const { logSwDownloadFailure, withSwFailureLog } = await import("@/lib/sw/downloadFailureLog")

function stubWorker(getRegistration: () => Promise<unknown>): void {
	vi.stubGlobal("navigator", {
		serviceWorker: { controller: { scriptURL: "https://app.example/sw.js" }, getRegistration }
	})
}

function unavailable(message: string): ErrorWithDTO {
	return new ErrorWithDTO(plainErrorDTO(message, "DownloadWorkerUnavailable"))
}

function lines(): string[] {
	return vi.mocked(log.warn).mock.calls.map(call => String(call[1]))
}

beforeEach(() => {
	vi.useRealTimers()
	knownControllerProtocolVersion.mockReset()
	knownControllerProtocolVersion.mockReturnValue(7)
	controllerProtocolVersion.mockReset()
	vi.mocked(log.warn).mockClear()
})

describe("logSwDownloadFailure", () => {
	it("logs the failure, elapsed time, controller, registration states and protocol, asking nothing of the network", async () => {
		stubWorker(() => Promise.resolve({ active: { state: "activated" }, waiting: { state: "installed" }, installing: null }))

		logSwDownloadFailure("file", Date.now() - 1500, unavailable("service worker did not respond"))

		await vi.waitFor(() => {
			expect(log.warn).toHaveBeenCalledOnce()
		})

		expect(vi.mocked(log.warn).mock.calls[0]?.[0]).toBe("sw-download")
		expect(lines()[0]).toMatch(
			/^failed what=file ms=1\d{3} controller=https:\/\/app\.example\/sw\.js reg=active:activated,waiting:installed,installing:- protocol=7 err=DownloadWorkerUnavailable: service worker did not respond$/u
		)
		expect(controllerProtocolVersion).not.toHaveBeenCalled()
	})

	it("says when no registration exists, and when no version is known", async () => {
		stubWorker(() => Promise.resolve(undefined))
		knownControllerProtocolVersion.mockReturnValue(undefined)

		logSwDownloadFailure("zip", Date.now(), unavailable("no active service worker"))

		await vi.waitFor(() => {
			expect(log.warn).toHaveBeenCalledOnce()
		})
		expect(lines()[0]).toContain("reg=none protocol=? ")
	})

	it("does not wait on a registration that never answers, or one that throws", async () => {
		vi.useFakeTimers()
		stubWorker(() => new Promise(() => undefined))

		logSwDownloadFailure("stream", Date.now(), new Error("boom"))
		await vi.advanceTimersByTimeAsync(2_000)

		stubWorker(() => {
			throw new Error("no")
		})
		logSwDownloadFailure("stream", Date.now(), new Error("boom"))
		await vi.advanceTimersByTimeAsync(0)

		expect(lines()).toEqual([expect.stringContaining("reg=? protocol=7 err=plain: boom"), expect.stringContaining("reg=? ")])
	})

	it("logs one failure once, however many steps see it", async () => {
		stubWorker(() => Promise.resolve(undefined))
		const error = unavailable("service worker request failed")

		logSwDownloadFailure("handoff", Date.now(), error)
		logSwDownloadFailure("file", Date.now(), error)
		await new Promise(resolve => setTimeout(resolve, 0))

		expect(lines()).toEqual([expect.stringMatching(/^failed what=handoff /u)])
	})

	it("logs nothing for a cancel", async () => {
		stubWorker(() => Promise.resolve(undefined))

		await expect(
			withSwFailureLog("file", () => Promise.reject(new ErrorWithDTO(plainErrorDTO("cancelled", "Cancelled"))))
		).rejects.toThrow("cancelled")
		await new Promise(resolve => setTimeout(resolve, 0))

		expect(log.warn).not.toHaveBeenCalled()
	})

	it("passes a success through untouched", async () => {
		await expect(withSwFailureLog("file", () => Promise.resolve(3))).resolves.toBe(3)
		expect(log.warn).not.toHaveBeenCalled()
	})

	it("keeps the step's own error when logging it fails", async () => {
		vi.stubGlobal("navigator", undefined)
		const error = unavailable("no active service worker")

		await expect(withSwFailureLog("file", () => Promise.reject(error))).rejects.toBe(error)
	})
})
