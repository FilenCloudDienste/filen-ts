// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { mockViewportHeight } from "@/tests/support/viewport"
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import { onlineManager } from "@tanstack/react-query"
import "@/lib/i18n"

const { retryFailedExtract, hideJobToast, showJobToast, navigate } = vi.hoisted(() => ({
	retryFailedExtract: vi.fn<(jobId: string) => string | null>(),
	hideJobToast: vi.fn(),
	showJobToast: vi.fn(),
	navigate: vi.fn()
}))

vi.mock("@/lib/sdk/client", () => ({ sdkApi: {} }))
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn(), custom: vi.fn(), dismiss: vi.fn() } }))
vi.mock("@/features/drive/lib/archiveJobs", () => ({ retryFailedExtract }))
vi.mock("@/features/transfers/lib/jobToast", () => ({ hideJobToast, showJobToast }))
vi.mock("@tanstack/react-router", () => ({ useNavigate: () => navigate }))

import { JobReportDialog } from "@/features/transfers/components/jobReportDialog"
import { useDriveJobsStore } from "@/features/transfers/store/useDriveJobsStore"
import type { DriveJob } from "@/features/drive/lib/driveJobs.logic"
import type { ExtractSkipped } from "@filen/shared"
import { compressJob, createdDirectory, extractFailure, extractJob } from "@/tests/support/archiveJobFixtures"
import { createCopyJob } from "@/features/drive/lib/copy.logic"
import { COPY_CARD_FAILURES_SHOWN } from "@/features/transfers/components/copyJobToast.logic"

const ENTRY = { archive: "a", index: 0 }
const ERROR = { species: "plain" as const, message: "m", label: "l" }

function seed(job: DriveJob): void {
	useDriveJobsStore.setState({ jobs: { [job.id]: job }, cancelPromptId: null, passwordPromptId: null, reportJobId: null })
}

function open(id = "job"): void {
	act(() => {
		useDriveJobsStore.getState().setReportJobId(id)
	})
}

// The list is 384px tall.
function mockListViewport(): void {
	mockViewportHeight(element => element.classList.contains("overflow-y-auto") && element.classList.contains("h-96"), 384)
}

function skipped(path: string, reason: ExtractSkipped["reason"]): ExtractSkipped {
	return { entry: ENTRY, path, pathTruncated: false, bytes: 0, reason }
}

beforeEach(() => {
	seed(extractJob({ outcome: { status: "done" } }))
})

afterEach(() => {
	cleanup()
	onlineManager.setOnline(true)
})

describe("JobReportDialog", () => {
	it("stays closed, mounting no body, until a job with a report is asked for", () => {
		render(<JobReportDialog />)
		open()

		expect(screen.queryByRole("dialog")).toBeNull()
	})

	it("groups an extract's report by reason, macOS metadata collapsed and misleading names revealed", async () => {
		mockListViewport()
		seed(
			extractJob({
				outcome: { status: "doneWithIssues" },
				counts: { ...extractJob().counts, filesDone: 7 },
				skipped: {
					items: [
						skipped("link", { type: "symlink", target: "../etc/passwd" }),
						skipped("__MACOSX/._a", { type: "macMetadata" })
					],
					omitted: 0
				},
				misleadingNames: { items: [{ entry: ENTRY, path: "invoice‮fdp.exe" }], omitted: 0 }
			})
		)
		render(<JobReportDialog />)
		open()

		const dialog = await screen.findByRole("dialog")

		expect(dialog.textContent).toContain("7 extracted · 2 skipped · 0 failed")
		expect(dialog.textContent).toContain("Names with invisible or direction-changing characters")
		expect(dialog.textContent).toContain("Points to ../etc/passwd")
		expect(dialog.textContent).toContain("invoice⟨U+202E⟩fdp.exe")
		expect(dialog.textContent).not.toContain("__MACOSX/._a")

		fireEvent.click(within(dialog).getByRole("button", { name: /macOS metadata/ }))

		expect(dialog.textContent).toContain("__MACOSX/._a")
	})

	it("retries the failed entries from their heading as a new job whose card replaces this one's", async () => {
		mockListViewport()
		retryFailedExtract.mockReturnValue("retry")
		seed(
			extractJob({
				outcome: { status: "doneWithIssues" },
				failures: { items: [extractFailure("a.txt", 0, ERROR)], omitted: 0 }
			})
		)
		render(<JobReportDialog />)
		open()

		fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Retry failed" }))

		expect(retryFailedExtract).toHaveBeenCalledWith("job")
		expect(useDriveJobsStore.getState().reportJobId).toBeNull()
		expect(hideJobToast).toHaveBeenCalledWith("job")
		expect(showJobToast).toHaveBeenCalledWith("retry")
	})

	it("disables the retry while offline, saying why, and leaves the report open", async () => {
		mockListViewport()
		onlineManager.setOnline(false)
		seed(
			extractJob({
				outcome: { status: "doneWithIssues" },
				failures: { items: [extractFailure("a.txt", 0, ERROR)], omitted: 0 }
			})
		)
		render(<JobReportDialog />)
		open()

		const retry = within(await screen.findByRole("dialog")).getByRole("button", { name: "Retry failed" })

		expect(retry.getAttribute("aria-disabled")).toBe("true")
		expect(retry.title).toBe("Unavailable while offline")

		fireEvent.click(retry)

		expect(retryFailedExtract).not.toHaveBeenCalled()

		act(() => {
			onlineManager.setOnline(true)
		})

		expect(retry.getAttribute("aria-disabled")).toBeNull()
	})

	it("offers no retry for failures that cannot go anywhere again", async () => {
		mockListViewport()
		seed(
			extractJob({
				outcome: { status: "doneWithIssues" },
				failures: { items: [{ ...extractFailure("a.txt", 0, ERROR), retry: null }], omitted: 0 }
			})
		)
		render(<JobReportDialog />)
		open()

		expect(within(await screen.findByRole("dialog")).queryByRole("button", { name: "Retry failed" })).toBeNull()
	})

	it("shows where the job landed, as the card does, but nothing a stop sent to the trash", async () => {
		mockListViewport()

		const failures = { items: [extractFailure("a.txt", 0, ERROR)], omitted: 0 }

		seed(extractJob({ outcome: { status: "doneWithIssues" }, failures, firstCreated: createdDirectory("photos") }))

		const view = render(<JobReportDialog />)

		open()

		expect(within(await screen.findByRole("dialog")).getByRole("button", { name: "Show in directory" })).toBeTruthy()

		view.unmount()
		seed(
			extractJob({
				outcome: { status: "doneWithIssues" },
				failures,
				firstCreated: createdDirectory("photos"),
				cancelRequest: "trash"
			})
		)
		render(<JobReportDialog />)
		open()

		expect(within(await screen.findByRole("dialog")).queryByRole("button", { name: "Show in directory" })).toBeNull()
	})

	it("renders only the lines in view of a report thousands of lines long", async () => {
		mockListViewport()
		seed(
			extractJob({
				outcome: { status: "doneWithIssues" },
				renamed: {
					items: Array.from({ length: 5000 }, (_, index) => ({
						entry: { archive: "a", index },
						path: `file-${String(index)}.txt`,
						name: `file-${String(index)} (1).txt`,
						reason: "duplicateName" as const
					})),
					omitted: 0
				}
			})
		)
		render(<JobReportDialog />)
		open()

		const dialog = await screen.findByRole("dialog")
		const rendered = within(dialog).getAllByText(/^Renamed to /).length

		// 384px of 44px rows, a heading, and 10 lines of overscan either side at most.
		expect(rendered).toBeGreaterThan(0)
		expect(rendered).toBeLessThanOrEqual(Math.ceil(384 / 44) + 10)
	})

	it("names a compress's originals, the uuid standing in for one it cannot name", async () => {
		mockListViewport()
		seed(
			compressJob({
				outcome: { status: "doneWithIssues" },
				dispositions: [
					{ uuid: "known", outcome: { type: "kept", reason: { type: "changed" }, bytesFreed: 0 } },
					{ uuid: "unknown-uuid", outcome: { type: "kept", reason: { type: "hasVersions" }, bytesFreed: 0 } }
				],
				sourceNames: { known: "Holiday.jpg" }
			})
		)
		render(<JobReportDialog />)
		open()

		const dialog = await screen.findByRole("dialog")

		expect(dialog.textContent).toContain("Holiday.jpg")
		expect(dialog.textContent).toContain("unknown-uuid")
		expect(dialog.textContent).toContain("It changed while the job ran")
	})

	it("lists a copy's failures once there are more than its card shows, and none before", async () => {
		mockListViewport()

		const failures = Array.from({ length: COPY_CARD_FAILURES_SHOWN + 1 }, (_, index) => ({
			sourceUuid: `s${String(index)}`,
			sourcePath: `dir/file-${String(index)}.txt`,
			destName: `file-${String(index)}.txt`,
			error: ERROR
		}))
		const copy = { ...createCopyJob("job", { uuid: null, name: "Photos" }, 1), outcome: { status: "doneWithFailures" as const } }

		seed({ ...copy, failures: failures.slice(0, COPY_CARD_FAILURES_SHOWN) })
		render(<JobReportDialog />)
		open()

		expect(screen.queryByRole("dialog")).toBeNull()

		act(() => {
			useDriveJobsStore.getState().setReportJobId(null)
		})
		seed({ ...copy, failures })
		open()

		const dialog = await screen.findByRole("dialog")

		expect(within(dialog).getByRole("button", { name: /Failed/ }).textContent).toContain(String(COPY_CARD_FAILURES_SHOWN + 1))
		expect(dialog.textContent).toContain("dir/file-0.txt")
		expect(within(dialog).queryByRole("button", { name: "Retry failed" })).toBeNull()
	})

	it("closes when its job leaves the store, forgetting its id", async () => {
		mockListViewport()
		seed(extractJob({ outcome: { status: "doneWithIssues" }, failures: { items: [extractFailure("a", 0, ERROR)], omitted: 0 } }))
		render(<JobReportDialog />)
		open()
		await screen.findByRole("dialog")

		act(() => {
			useDriveJobsStore.getState().remove("job")
		})

		await waitFor(() => {
			expect(screen.queryByRole("dialog")).toBeNull()
		})
		// Its id goes too, so a job of the same id later does not reopen it.
		expect(useDriveJobsStore.getState().reportJobId).toBeNull()
	})
})
