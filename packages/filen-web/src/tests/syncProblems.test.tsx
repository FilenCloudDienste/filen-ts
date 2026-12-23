// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { create } from "zustand"
import type {
	DesktopSyncDeletionDecision,
	DesktopSyncProblem,
	DesktopSyncProblemCause,
	DesktopSyncRetryOutcome
} from "@filen/shared/desktop"
import { DESKTOP_SYNC_PROBLEM_CAUSES } from "@filen/shared/desktop"
import "@/lib/i18n"
import { EN_CATALOGS } from "@/lib/i18n/catalog"
import { PROBLEM_CAUSE_KEY } from "@/features/sync/lib/syncErrors.logic"

const { api, copyText, toast } = vi.hoisted(() => ({
	api: { problems: vi.fn(), retryAll: vi.fn(), heldDeletions: vi.fn() },
	copyText: vi.fn(() => Promise.resolve(true)),
	toast: { success: vi.fn(), warning: vi.fn(), error: vi.fn() }
}))

function pairOf(
	overrides: {
		failed?: number
		retrying?: boolean
		retryId?: number
		retryOutcome?: DesktopSyncRetryOutcome | null
		problemsRevision?: string | null
		paused?: boolean
		heldDeletions?: number
		deletionDecision?: DesktopSyncDeletionDecision
	} = {}
) {
	const { failed = 0, heldDeletions = 0, ...rest } = overrides

	return {
		id: "7",
		issues: { conflicts: 0, heldDeletions, unsyncable: 0, unsyncableUnlisted: 0, skippedSymlinks: 0, failed },
		lastError: null as string | null,
		halted: null,
		refused: null,
		paused: false,
		lastSyncedAt: 1,
		retrying: false,
		retryId: 0,
		retryOutcome: null as DesktopSyncRetryOutcome | null,
		problemsRevision: "1" as string | null,
		...rest
	}
}

function problem(relPath: string, detail: string, cause: DesktopSyncProblemCause = "accessDenied"): DesktopSyncProblem {
	return { key: `${relPath}:${cause}`, relPath, cause, detail, retryPending: false }
}

function page(entries: DesktopSyncProblem[], fields: { total?: number; more?: boolean; revision?: string } = {}) {
	return { ok: true, value: { total: entries.length, more: false, revision: "1", entries, ...fields } }
}

const useStore = create(() => ({ overview: { host: { state: "running" }, pairs: [pairOf()] } }))

function push(pair: ReturnType<typeof pairOf>): void {
	act(() => {
		useStore.setState({ overview: { host: { state: "running" }, pairs: [pair] } })
	})
}

vi.mock("sonner", () => ({ toast }))
vi.mock("@/lib/copyText", () => ({ copyText }))
vi.mock("@/features/sync/lib/syncStore", () => ({ syncApi: () => api, useSyncStore: useStore }))

const { IssuesTab } = await import("@/features/sync/components/issuesTab")

beforeEach(() => {
	api.problems.mockResolvedValue(page([problem("a", "a: denied"), problem("", "connect: timed out", "serverUnreachable")]))
	api.retryAll.mockResolvedValue({ ok: true, value: null })
	push(pairOf({ failed: 2 }))
})

afterEach(() => {
	cleanup()
	vi.clearAllMocks()
})

describe("a pair's problems", () => {
	it("are listed with their cause, path and detail, the pair's own at its root, and copied as path and detail", async () => {
		render(<IssuesTab pairId="7" />)

		expect(await screen.findByText("This device denies access to it. a: denied")).toBeTruthy()
		expect(screen.getByText("The server can't be reached. connect: timed out")).toBeTruthy()
		expect(screen.getByText("/")).toBeTruthy()

		fireEvent.click(screen.getByRole("button", { name: "Copy" }))
		await waitFor(() => {
			expect(copyText).toHaveBeenCalledExactlyOnceWith("a: a: denied\n/: connect: timed out", expect.any(String))
		})
	})

	it("say when the engine has more than it keeps, once every page is read", async () => {
		api.problems.mockResolvedValue(page([problem("a", "a: denied")], { more: true }))
		render(<IssuesTab pairId="7" />)

		expect(await screen.findByText("and more that aren't listed")).toBeTruthy()
	})

	it("are all copied, the pages not shown too", async () => {
		const entries = Array.from({ length: 250 }, (_, index) => problem(`p${String(index)}`, "denied"))

		api.problems.mockImplementation((_pairId: string, offset: number, limit: number) =>
			Promise.resolve(page(entries.slice(offset, offset + limit), { total: 250 }))
		)
		render(<IssuesTab pairId="7" />)
		await screen.findByText("p99")
		expect(screen.queryByText("p100")).toBeNull()

		fireEvent.click(screen.getByRole("button", { name: "Copy" }))
		await waitFor(() => {
			expect(copyText).toHaveBeenCalledExactlyOnceWith(
				entries.map(entry => `${entry.relPath}: ${entry.detail}`).join("\n"),
				expect.any(String)
			)
		})
		// In one read, so the lines are of one revision.
		expect(api.problems).toHaveBeenLastCalledWith("7", 0, 1000)
	})

	it("leave the clipboard alone when none are left by then", async () => {
		render(<IssuesTab pairId="7" />)
		await screen.findByText("This device denies access to it. a: denied")
		api.problems.mockResolvedValue(page([]))

		fireEvent.click(screen.getByRole("button", { name: "Copy" }))
		await waitFor(() => {
			expect(api.problems).toHaveBeenLastCalledWith("7", 0, 1000)
		})
		await waitFor(() => {
			expect(screen.getByRole("button", { name: "Copy" }).hasAttribute("disabled")).toBe(false)
		})
		expect(copyText).not.toHaveBeenCalled()
	})

	it("are read again when their revision changes, not when a sync ends without changing them", async () => {
		render(<IssuesTab pairId="7" />)
		await screen.findByText("This device denies access to it. a: denied")
		expect(api.problems).toHaveBeenCalledOnce()

		push({ ...pairOf({ failed: 2 }), lastSyncedAt: 2 })
		expect(api.problems).toHaveBeenCalledOnce()

		api.problems.mockResolvedValue(page([problem("b", "b: in use", "fileInUse")], { revision: "2" }))
		push(pairOf({ failed: 1, problemsRevision: "2" }))

		expect(await screen.findByText("Another app has it open. b: in use")).toBeTruthy()
		expect(screen.queryByText("This device denies access to it. a: denied")).toBeNull()
	})

	it("are read again from the start when a page is of another revision than the first, and shown of that one", async () => {
		const older = Array.from({ length: 150 }, (_, index) => problem(`old${String(index)}`, "denied"))
		const newer = Array.from({ length: 150 }, (_, index) => problem(`new${String(index)}`, "denied"))

		api.problems.mockImplementation((_pairId: string, offset: number, limit: number) =>
			Promise.resolve(page(older.slice(offset, offset + limit), { total: 150, revision: "1" }))
		)
		render(<IssuesTab pairId="7" />)
		await screen.findByText("old99")

		// The problems change without the overview saying so yet: the next page is of revision 2.
		api.problems.mockImplementation((_pairId: string, offset: number, limit: number) =>
			Promise.resolve(page(newer.slice(offset, offset + limit), { total: 150, revision: "2" }))
		)
		fireEvent.click(screen.getByRole("button", { name: /more/i }))

		// As far as it was read, under revision 2 alone.
		expect(await screen.findByText("new99")).toBeTruthy()
		expect(screen.queryByText("old0")).toBeNull()
		expect(screen.queryByText("new100")).toBeNull()
		expect(api.problems.mock.calls.map(call => Number(call[1]))).toEqual([0, 100, 0])

		// The overview's word on the same revision reads nothing again; the rest follows on.
		push(pairOf({ failed: 150, problemsRevision: "2" }))
		expect(api.problems).toHaveBeenCalledTimes(3)
		fireEvent.click(screen.getByRole("button", { name: /more/i }))
		expect(await screen.findByText("new149")).toBeTruthy()
	})

	it("keep the first page of the last read, not of one it replaced that answered after it", async () => {
		const older = Array.from({ length: 150 }, (_, index) => problem(`old${String(index)}`, "denied"))
		const newer = Array.from({ length: 150 }, (_, index) => problem(`new${String(index)}`, "denied"))
		let answerOlder: (value: ReturnType<typeof page>) => void = () => undefined

		// The first read is still out when the overview tells revision 2, which reads the list again.
		api.problems.mockImplementationOnce(
			() =>
				new Promise(resolve => {
					answerOlder = resolve
				})
		)
		api.problems.mockImplementation((_pairId: string, offset: number, limit: number) =>
			Promise.resolve(page(newer.slice(offset, offset + limit), { total: 150, revision: "2" }))
		)
		render(<IssuesTab pairId="7" />)
		push(pairOf({ failed: 150, problemsRevision: "2" }))
		expect(await screen.findByText("new99")).toBeTruthy()

		// The replaced read answers last, of revision 1.
		await act(async () => {
			answerOlder(page(older.slice(0, 100), { total: 150, revision: "1" }))
			await Promise.resolve()
		})
		expect(screen.queryByText("old0")).toBeNull()

		// The next page is of the revision of the first shown: it follows on.
		fireEvent.click(screen.getByRole("button", { name: /more/i }))
		expect(await screen.findByText("new149")).toBeTruthy()
		expect(api.problems.mock.calls.map(call => Number(call[1]))).toEqual([0, 0, 100])
	})

	it("are read again from the start when a page is of the revision they are read under but the first was not", async () => {
		const older = Array.from({ length: 150 }, (_, index) => problem(`old${String(index)}`, "denied"))
		const newer = Array.from({ length: 150 }, (_, index) => problem(`new${String(index)}`, "denied"))

		// The overview tells revision 2, but the first page read is still of revision 1.
		push(pairOf({ failed: 150, problemsRevision: "2" }))
		api.problems.mockResolvedValueOnce(page(older.slice(0, 100), { total: 150, revision: "1" }))
		api.problems.mockImplementation((_pairId: string, offset: number, limit: number) =>
			Promise.resolve(page(newer.slice(offset, offset + limit), { total: 150, revision: "2" }))
		)
		render(<IssuesTab pairId="7" />)
		await screen.findByText("old99")

		fireEvent.click(screen.getByRole("button", { name: /more/i }))

		expect(await screen.findByText("new99")).toBeTruthy()
		expect(screen.queryByText("old0")).toBeNull()
		expect(api.problems.mock.calls.map(call => Number(call[1]))).toEqual([0, 100, 0])

		fireEvent.click(screen.getByRole("button", { name: /more/i }))
		expect(await screen.findByText("new149")).toBeTruthy()

		// The overview's word on the same revision reads nothing again.
		push({ ...pairOf({ failed: 150, problemsRevision: "2" }), lastSyncedAt: 2 })
		expect(api.problems).toHaveBeenCalledTimes(4)
	})

	it("have a label for every cause the engine names", () => {
		const sync: Record<string, string> = EN_CATALOGS.sync

		for (const cause of DESKTOP_SYNC_PROBLEM_CAUSES) {
			expect(sync[PROBLEM_CAUSE_KEY[cause]]).toBeTruthy()
		}
	})
})

describe("held deletions", () => {
	const PARTIAL = /^Some or all of the deletions you approved couldn't be applied/

	it("say above the list that a decision wasn't carried out, while it is so, with the same deletions still held", async () => {
		api.heldDeletions.mockResolvedValue({
			ok: true,
			value: { passToken: "t1", reason: "scanIncomplete", total: 1, entries: [], gaps: [], gapsTotal: 0 }
		})
		push(pairOf({ heldDeletions: 1 }))
		render(<IssuesTab pairId="7" />)

		const reason = await screen.findByText(/because a scan didn't finish/)

		expect(screen.queryByText(PARTIAL)).toBeNull()

		push(pairOf({ heldDeletions: 1, deletionDecision: "approvalPartial" }))
		expect(screen.getByText(PARTIAL).compareDocumentPosition(reason)).toBe(Node.DOCUMENT_POSITION_FOLLOWING)
		// From the overview: the list itself is not read again.
		expect(api.heldDeletions).toHaveBeenCalledOnce()

		push(pairOf({ heldDeletions: 1 }))
		expect(screen.queryByText(PARTIAL)).toBeNull()
	})
})

describe("Retry all", () => {
	const button = () => screen.getByRole("button", { name: /Retry all/ })

	// The tab with the problems list read, so no read lands after the test.
	async function shown(): Promise<void> {
		render(<IssuesTab pairId="7" />)
		await screen.findByText("This device denies access to it. a: denied")
	}

	it("is busy while a retry's sync runs, whoever asked for it", async () => {
		push(pairOf({ failed: 2, retrying: true, retryId: 1 }))
		await shown()
		expect(button().hasAttribute("disabled")).toBe(true)

		push(pairOf({ failed: 2 }))
		await waitFor(() => {
			expect(button().hasAttribute("disabled")).toBe(false)
		})
	})

	it("stays busy until its sync ended, then tells what is left", async () => {
		await shown()
		fireEvent.click(button())
		push(pairOf({ failed: 2, retrying: true, retryId: 1 }))

		await waitFor(() => {
			expect(api.retryAll).toHaveBeenCalledOnce()
		})
		expect(button().hasAttribute("disabled")).toBe(true)
		expect(toast.warning).not.toHaveBeenCalled()

		push(pairOf({ failed: 2, retryId: 1, retryOutcome: "remaining" }))
		await waitFor(() => {
			expect(button().hasAttribute("disabled")).toBe(false)
		})
		expect(toast.warning).toHaveBeenCalledExactlyOnceWith("Retry finished. Some issues still need attention.")
	})

	it("tells that everything is resolved, though its section is gone", async () => {
		push(pairOf({ failed: 2, retrying: true, retryId: 1 }))
		await shown()
		push(pairOf({ retryId: 1, retryOutcome: "resolved" }))

		expect(toast.success).toHaveBeenCalledExactlyOnceWith("All problems resolved.")
	})

	it("tells that it failed", async () => {
		push(pairOf({ failed: 2, retrying: true, retryId: 1 }))
		await shown()
		push(pairOf({ failed: 2, retryId: 1, retryOutcome: "failed" }))

		expect(toast.error).toHaveBeenCalledExactlyOnceWith("The retry couldn't finish.")
	})

	it("claims nothing when it ended without a sync, as a pause ends it", async () => {
		push(pairOf({ failed: 2, retrying: true, retryId: 1 }))
		await shown()
		push(pairOf({ failed: 2, paused: true }))

		expect(toast.warning).not.toHaveBeenCalled()
		expect(toast.success).not.toHaveBeenCalled()
		expect(toast.error).not.toHaveBeenCalled()
	})

	it("tells an outcome once, not again on the next push", async () => {
		push(pairOf({ failed: 2, retrying: true, retryId: 1 }))
		await shown()
		push(pairOf({ retryId: 1, retryOutcome: "resolved" }))
		push({ ...pairOf({ retryId: 1, retryOutcome: "resolved" }), lastSyncedAt: 3 })

		expect(toast.success).toHaveBeenCalledOnce()
	})

	it("tells the outcome of a retry whose run it never saw, as the pushes can skip it", async () => {
		await shown()
		push(pairOf({ failed: 2, retryId: 1, retryOutcome: "remaining" }))

		expect(toast.warning).toHaveBeenCalledExactlyOnceWith("Retry finished. Some issues still need attention.")

		// Another retry, its run skipped too, with the same outcome.
		push(pairOf({ failed: 2, retryId: 2, retryOutcome: "remaining" }))
		expect(toast.warning).toHaveBeenCalledTimes(2)
	})

	it("tells nothing of an outcome there before the tab showed, but of the next retry's", async () => {
		push(pairOf({ failed: 2, retryId: 1, retryOutcome: "remaining" }))
		await shown()
		expect(toast.warning).not.toHaveBeenCalled()

		push(pairOf({ retryId: 2, retryOutcome: "resolved" }))
		expect(toast.success).toHaveBeenCalledOnce()
	})
})
