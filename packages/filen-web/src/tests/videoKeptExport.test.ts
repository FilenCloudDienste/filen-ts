// @vitest-environment jsdom

import { beforeEach, describe, expect, it, vi } from "vitest"
import type { ExternalToast } from "sonner"
import type { DriveItem } from "@/features/drive/lib/item"
import type { VideoExportRequest, VideoSaveOutcome, VideoSaveTarget } from "@/features/preview/videoEdit/types"
import type { VideoReopen } from "@/features/preview/videoEdit/reopen"
import { identityVideoRecipe } from "@/features/preview/videoEdit/lib/recipe"
import { makeTransfer } from "@/tests/fixtures/transfers"
import { FAKE_INFO } from "@/tests/support/fakeVideoEditClient"
import "@/lib/i18n"

// What becomes of a video save that fails without an editor: its request stays on the toast and on the failed row, runs
// again (as a copy once the file changed elsewhere) or opens in the editor, from one place only, and is offered again
// whenever that did not work out, on its row where the new run left none. A preview still open on the video follows a
// new run as its own save.

const h = vi.hoisted(() => ({
	started: [] as { request: unknown; finish: (outcome: VideoSaveOutcome) => void }[],
	exportRunning: false,
	reopens: [] as VideoReopen[],
	canReopen: true,
	recordOwnSave: vi.fn(),
	toast: {
		success: vi.fn(),
		error: vi.fn<(title: string, options?: ExternalToast) => void>(),
		dismiss: vi.fn()
	}
}))

vi.mock("sonner", () => ({ toast: h.toast }))
vi.mock("@/features/preview/lib/ownSaves", () => ({ recordOwnSave: h.recordOwnSave }))
vi.mock("@/features/preview/videoEdit/save", () => ({ isVideoExportRunning: () => h.exportRunning }))
vi.mock("@/features/preview/videoEdit/client", () => ({
	startVideoExport: (request: unknown) => {
		const done = Promise.withResolvers<VideoSaveOutcome>()

		h.started.push({ request, finish: done.resolve })

		return { done: done.promise, transferId: () => `run-${String(h.started.length)}` }
	}
}))
vi.mock("@/features/preview/videoEdit/reopen", () => ({
	requestVideoReopen: (reopen: VideoReopen) => {
		if (h.canReopen) {
			h.reopens.push(reopen)
		}

		return h.canReopen
	}
}))

import { useTransfersStore } from "@/features/transfers/store/useTransfersStore"
import { usePreviewUnsavedGuardStore } from "@/features/preview/store/usePreviewUnsavedGuard"
import { dropKeptVideoExports, followVideoExport, openVideoExport, retryVideoExport } from "@/features/preview/videoEdit/keptExport"

const SAVED = { type: "file", data: { uuid: "saved" } } as unknown as DriveItem

function request(target: VideoSaveTarget = "inPlace"): VideoExportRequest {
	return {
		item: { type: "file", data: { uuid: "video" } } as unknown as DriveItem,
		name: "clip.mp4",
		recipe: { ...identityVideoRecipe(100), keep: [{ start: 10, end: 20 }] },
		info: FAKE_INFO,
		target
	}
}

async function follow(kept: VideoExportRequest, outcome: VideoSaveOutcome, transferId: string | null): Promise<void> {
	followVideoExport(kept, { done: Promise.resolve(outcome), transferId: () => transferId })
	await Promise.resolve()
	await Promise.resolve()
}

function lastOffer(): ExternalToast {
	const options = h.toast.error.mock.lastCall?.[1]

	if (options === undefined) {
		throw new Error("nothing offered")
	}

	return options
}

function press(button: "action" | "cancel", options = lastOffer()): void {
	const shown = options[button] as unknown as { onClick: () => void }

	shown.onClick()
}

function rowIds(): string[] {
	return useTransfersStore.getState().transfers.map(row => row.id)
}

beforeEach(() => {
	dropKeptVideoExports()
	h.started = []
	h.reopens = []
	h.exportRunning = false
	h.canReopen = true
	h.toast.success.mockClear()
	h.toast.error.mockClear()
	h.toast.dismiss.mockClear()
	h.recordOwnSave.mockClear()
	usePreviewUnsavedGuardStore.setState({ dirty: false })
	useTransfersStore.setState({ transfers: [makeTransfer({ id: "row", status: "error" })] })
})

describe("followVideoExport", () => {
	it("tells a finished save and keeps nothing; a cancelled one says nothing", async () => {
		await follow(request("copy"), { status: "done", item: request().item }, "row")

		expect(h.toast.success).toHaveBeenCalledExactlyOnceWith("Saved a copy of clip.mp4")

		await follow(request(), { status: "cancelled" }, "row")

		expect(h.toast.error).not.toHaveBeenCalled()
		expect(useTransfersStore.getState().transfers[0]?.retry).toBeUndefined()
	})

	it("keeps the request on the failed row, never to restart by itself", async () => {
		const kept = request()

		await follow(kept, { status: "error", code: "stalled" }, "row")

		const row = useTransfersStore.getState().transfers[0]

		expect(row?.retry).toEqual({ kind: "videoExport", request: kept })
		expect(row?.networkFailedAt).toBeUndefined()
		expect(lastOffer()).toMatchObject({ description: "The export stopped making progress." })
		expect(lastOffer().duration).toBeLessThan(Infinity)
	})

	it.each([
		["offline", null],
		["quota", "gone"]
	] as const)("leaves the toast up until it is answered when no row keeps the request (%s)", async (reason, transferId) => {
		await follow(request(), { status: "refused", reason }, transferId)

		expect(lastOffer()).toMatchObject({
			duration: Infinity,
			action: { label: "Try again" },
			cancel: { label: "Open in editor" }
		})
	})
})

describe("Try again", () => {
	it("starts one save of the same request in place of the row, and tells how that one ends", async () => {
		const kept = request()

		await follow(kept, { status: "error", code: "uploadFailed" }, "row")
		press("action")
		// The toast is still fading out.
		press("action")
		press("cancel")

		expect(h.started.map(run => run.request)).toEqual([kept])
		expect(h.reopens).toEqual([])
		expect(rowIds()).toEqual([])

		useTransfersStore.getState().add(makeTransfer({ id: "run-1", status: "error" }))
		h.started[0]?.finish({ status: "error", code: "stalled" })
		await vi.waitFor(() => {
			expect(h.toast.error).toHaveBeenCalledTimes(2)
		})
		expect(rowIds()).toEqual(["run-1"])
		expect(useTransfersStore.getState().transfers[0]?.retry).toEqual({ kind: "videoExport", request: kept })
	})

	it.each([
		{ status: "refused", reason: "offline" },
		{ status: "refused", reason: "quota" },
		{ status: "error", code: "unknown" }
	] as const)("puts the failed row back when the new run left none ($status)", async outcome => {
		const kept = request()

		await follow(kept, { status: "error", code: "uploadFailed" }, "row")
		press("action")
		h.started[0]?.finish(outcome)
		await vi.waitFor(() => {
			expect(h.toast.error).toHaveBeenCalledTimes(2)
		})

		expect(rowIds()).toEqual(["row"])
		expect(useTransfersStore.getState().transfers[0]).toMatchObject({ status: "error", retry: { kind: "videoExport", request: kept } })
		expect(lastOffer().duration).toBeLessThan(Infinity)

		press("action")

		expect(rowIds()).toEqual([])
		expect(h.started).toHaveLength(2)
	})

	it("is followed by the preview the save was started from, as its own save", async () => {
		const settled = vi.fn()
		const saveStarted = vi.fn(() => settled)
		const kept = { ...request(), saveStarted }

		await follow(kept, { status: "error", code: "uploadFailed" }, "row")

		expect(saveStarted).not.toHaveBeenCalled()

		press("action")

		expect(saveStarted).toHaveBeenCalledExactlyOnceWith("inPlace")
		expect(settled).not.toHaveBeenCalled()

		h.started[0]?.finish({ status: "done", item: SAVED })
		await vi.waitFor(() => {
			expect(settled).toHaveBeenCalledExactlyOnceWith(SAVED)
		})
		expect(h.recordOwnSave).toHaveBeenCalledExactlyOnceWith("saved")
	})

	it("never replaces what is being edited by then with the version it saved", async () => {
		const settled = vi.fn()
		const kept = { ...request(), saveStarted: () => settled }

		retryVideoExport(kept, "row")
		usePreviewUnsavedGuardStore.setState({ dirty: true })
		h.started[0]?.finish({ status: "done", item: SAVED })
		await vi.waitFor(() => {
			expect(settled).toHaveBeenCalledExactlyOnceWith(null)
		})
	})

	it("takes the toast away when the row is retried", async () => {
		const kept = request()

		await follow(kept, { status: "error", code: "unknown" }, "row")
		retryVideoExport(kept, "row")

		expect(h.toast.dismiss).toHaveBeenCalledExactlyOnceWith(h.toast.error.mock.calls[0]?.[1]?.id)
		expect(h.started).toHaveLength(1)
	})

	it.each([
		["changed", "newer", "This file changed elsewhere"],
		["was deleted", null, "This file was deleted elsewhere"]
	])("says that the file %s elsewhere", async (_name, currentUuid, description) => {
		await follow(request(), { status: "remoteChanged", currentUuid }, null)

		expect(lastOffer()).toMatchObject({ description })
	})

	it("saves a copy instead once the file changed elsewhere", async () => {
		const kept = request()

		await follow(kept, { status: "remoteChanged", currentUuid: "newer" }, null)

		expect(lastOffer()).toMatchObject({ action: { label: "Save as copy" }, cancel: { label: "Open in editor" } })

		// Still so when the editor could not open.
		h.canReopen = false
		press("cancel")
		press("action")

		expect(h.started[0]?.request).toEqual({ ...kept, target: "copy" })
	})
})

describe("Open in editor", () => {
	it("hands the request to the editor, then drops the row and the toast", async () => {
		const kept = request()

		await follow(kept, { status: "error", code: "unknown" }, "row")
		openVideoExport(kept, "row")

		expect(h.reopens[0]?.request).toBe(kept)
		expect(rowIds()).toEqual(["row"])

		h.reopens[0]?.settled("ready")

		expect(rowIds()).toEqual([])
		expect(h.toast.error).toHaveBeenCalledTimes(1)
	})

	it.each([
		["failed", "This video couldn't be opened for editing."],
		["unavailable", "This video can't be edited in this browser."],
		["superseded", undefined]
	] as const)("offers the request again when the editor did not open (%s)", async (outcome, description) => {
		await follow(request(), { status: "refused", reason: "quota" }, null)
		press("cancel")
		h.reopens[0]?.settled(outcome)

		expect(h.toast.error).toHaveBeenCalledTimes(2)
		expect(lastOffer().description).toBe(description)
		expect(lastOffer().duration).toBe(Infinity)
	})

	it("offers the request again, saying why, while a save of the video runs or something else is open", () => {
		h.exportRunning = true
		openVideoExport(request(), null)

		expect(lastOffer().description).toBe("This video is still being saved. Edit it again once that save finishes.")

		h.exportRunning = false
		h.canReopen = false
		openVideoExport(request(), null)

		expect(lastOffer().description).toBe("Close what's open first, then open the video in the editor.")
	})
})

describe("dropKeptVideoExports", () => {
	it("takes every kept request's toast away", async () => {
		await follow(request(), { status: "refused", reason: "offline" }, null)
		await follow(request(), { status: "refused", reason: "offline" }, null)
		dropKeptVideoExports()

		expect(h.toast.dismiss.mock.calls.flat()).toEqual(h.toast.error.mock.calls.map(call => call[1]?.id))
	})
})
