// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import "@/lib/i18n"

vi.mock("@/lib/sdk/client", () => ({
	sdkApi: { cancelTransfer: vi.fn(), pauseTransfer: vi.fn(), resumeTransfer: vi.fn() }
}))

const { useTransfersStore } = await import("@/features/transfers/store/useTransfersStore")
const { useDriveJobsStore } = await import("@/features/transfers/store/useDriveJobsStore")
const { createCopyJob } = await import("@/features/drive/lib/copy.logic")
const { PendingUploads, PendingUploadsBar } = await import("@/features/drive/components/pendingUploads")
const { makeTransfer } = await import("@/tests/fixtures/transfers")

const DIR = "dir-uuid"
const OTHER_DIR = "other-dir-uuid"

function store() {
	return useTransfersStore.getState()
}

function block(parentUuid: string) {
	return (
		<PendingUploads
			parentUuid={parentUuid}
			viewMode="list"
			columns={1}
			blockRef={null}
		/>
	)
}

function startUploads(ids: readonly string[], parentUuid = DIR): void {
	const run = { id: `run-${ids.join("-")}`, parentUuid }

	store().startUploadBatch(run)

	for (const id of ids) {
		store().add({ ...makeTransfer({ id, name: `${id}.txt`, size: 1_000 }), batch: run })
	}
}

function startDirectoryRun(id: string, totals = { files: 0, bytes: 0 }, scanning = false): void {
	store().startUploadBatch({ id, parentUuid: DIR, directoryName: id }, totals, { scanning })
}

function startJob(id: string, size: number, retryState: "retrying" | "waitingForNetwork"): void {
	store().add(makeTransfer({ id, name: id, direction: "copy", status: "copying", parentUuid: DIR, size }))
	useDriveJobsStore.setState({ jobs: { [id]: { ...createCopyJob(id, { uuid: DIR, name: "Dir" }, 1), retryState } } })
}

function row(name: string): string {
	return screen.getByRole("listitem", { name }).textContent
}

function pressCancel(name: string): void {
	fireEvent.click(within(screen.getByRole("listitem", { name })).getByRole("button", { name: "Cancel" }))
}

async function dialogGone(): Promise<void> {
	await waitFor(() => {
		expect(screen.queryByRole("alertdialog")).toBeNull()
	})
}

beforeEach(() => {
	useTransfersStore.setState({ transfers: [], speedSamples: [], rowSpeedSamples: {}, uploadBatches: {}, batchSpeedSamples: {} })
	useDriveJobsStore.setState({ jobs: {} })
})

afterEach(() => {
	cleanup()
})

describe("PendingUploads — the summary's Cancel confirm", () => {
	it("stays closed when the summary row comes back after its confirm closed itself", async () => {
		startUploads(["a", "b", "c", "d"])
		render(block(DIR))
		pressCancel("Uploading 4 files")

		expect(await screen.findByRole("alertdialog")).toBeTruthy()

		act(() => {
			store().settle("a", "done")
		})
		await dialogGone()
		act(() => {
			startUploads(["e"])
		})

		expect(screen.queryByRole("alertdialog")).toBeNull()
		expect(row("Uploading 4 files")).toBeTruthy()
	})

	it("does not carry over to another directory's summary row", async () => {
		startUploads(["a", "b", "c", "d"])
		startUploads(["e", "f", "g", "h", "i"], OTHER_DIR)

		const { rerender } = render(block(DIR))

		pressCancel("Uploading 4 files")

		expect(await screen.findByRole("alertdialog")).toBeTruthy()

		rerender(block(OTHER_DIR))
		await dialogGone()
	})

	it("asks for directory uploads that counted no files, and stops them", async () => {
		for (const id of ["one", "two", "three", "four"]) {
			startDirectoryRun(id)
		}

		render(block(DIR))
		pressCancel("4 transfers in progress")

		const dialog = await screen.findByRole("alertdialog")

		expect(dialog.textContent).toContain("4 transfers into this directory will stop.")

		fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }))

		expect(Object.values(store().uploadBatches).every(batch => batch.cancelled)).toBe(true)
	})
})

describe("PendingUploads — held rows", () => {
	it("says a directory upload is paused, also while it is still walked", () => {
		startDirectoryRun("Photos", { files: 2, bytes: 1_000 })
		startDirectoryRun("Videos", { files: 0, bytes: 0 }, true)
		render(block(DIR))

		expect(row("Photos")).not.toContain("Paused")
		expect(row("Videos")).toContain("Scanning")

		act(() => {
			store().setPausedMany(new Set(["Photos", "Videos"]), true)
		})

		expect(row("Photos")).toContain("Paused")
		expect(row("Videos")).toContain("Paused")
		expect(row("Videos")).not.toContain("Scanning")
	})

	it("says a directory upload is held on the network", () => {
		startDirectoryRun("Photos", { files: 2, bytes: 1_000 })
		store().startRunFile({ id: "file", batchId: "Photos", size: 500, counted: 500 })
		render(block(DIR))

		act(() => {
			store().setProgressMany({ file: 100 }, { file: "waitingForNetwork" })
		})

		expect(row("Photos")).toContain("Waiting for connection…")

		act(() => {
			store().setProgressMany({ file: 100 }, { file: "retrying" })
		})

		expect(row("Photos")).toContain("Retrying…")

		act(() => {
			store().setProgressMany({ file: 200 }, { file: null })
		})

		expect(row("Photos")).not.toContain("Retrying…")
	})

	it("says a drive job is held on the network, also before its size is known", () => {
		startJob("copy", 1_000, "waitingForNetwork")
		render(block(DIR))

		expect(row("copy")).toContain("Waiting for connection…")

		act(() => {
			startJob("unsized", 0, "retrying")
		})

		expect(row("unsized")).toContain("Retrying…")
	})
})

describe("PendingUploadsBar", () => {
	it("counts a directory upload without files as running, not as failed", () => {
		startDirectoryRun("Template")

		const { container } = render(
			<PendingUploadsBar
				parentUuid={DIR}
				onShow={vi.fn()}
			/>
		)

		expect(container.textContent).toContain("1 transfer in progress")
		expect(container.textContent).not.toContain("failed")

		act(() => {
			store().failUploadBatchItems("Template", 1)
			store().endUploadBatch("Template")
		})

		expect(container.textContent).toBe("1 upload failed")
	})
})
