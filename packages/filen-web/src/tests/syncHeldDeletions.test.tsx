// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import { create } from "zustand"
import type { DesktopSyncHeldDeletions, DesktopSyncResult } from "@filen/shared/desktop"
import "@/lib/i18n"
import { registerAllActions } from "@/lib/keymap/actions"

const { api } = vi.hoisted(() => ({
	api: { heldDeletions: vi.fn(), approveDeletions: vi.fn(), restoreDeletions: vi.fn() }
}))

function pairOf(lastSyncedAt: number, paused = false) {
	return {
		id: "7",
		issues: { conflicts: 0, heldDeletions: 20, unsyncable: 0, unsyncableUnlisted: 0, skippedSymlinks: 0, failed: 0 },
		lastError: null,
		halted: null,
		refused: null,
		paused,
		lastSyncedAt,
		retrying: false,
		retryId: 0,
		retryOutcome: null,
		problemsRevision: null
	}
}

const useStore = create(() => ({ overview: { host: { state: "running" }, pairs: [pairOf(1)] } }))

// A pass ended: the overview says when, with as many deletions held as before.
async function push(lastSyncedAt: number, paused = false): Promise<void> {
	await act(async () => {
		useStore.setState({ overview: { host: { state: "running" }, pairs: [pairOf(lastSyncedAt, paused)] } })
		await Promise.resolve()
	})
}

vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() } }))
vi.mock("@/features/sync/lib/syncStore", () => ({ syncApi: () => api, useSyncStore: useStore }))

const { IssuesTab } = await import("@/features/sync/components/issuesTab")

registerAllActions()

function held(passToken: string, fields: Partial<DesktopSyncHeldDeletions> = {}): DesktopSyncResult<DesktopSyncHeldDeletions> {
	return { ok: true, value: { passToken, reason: "exceededThreshold", total: 20, entries: [], gaps: [], gapsTotal: 0, ...fields } }
}

const INCOMPLETE = held("t1", { reason: "scanIncomplete", gaps: [{ relPath: "locked", cause: "unreadable", kind: null }], gapsTotal: 1 })

const INCOMPLETE_REASON = /because a scan didn't finish/

const keepThem = () => screen.getByRole("button", { name: "Keep them" })
const approve = () => screen.getByRole("button", { name: "Approve deletions" })

beforeEach(async () => {
	api.approveDeletions.mockResolvedValue({ ok: true, value: null })
	api.restoreDeletions.mockResolvedValue({ ok: true, value: null })
	await push(1)
})

afterEach(() => {
	cleanup()
	vi.resetAllMocks()
})

describe("held deletions after another pass", () => {
	it("are what that pass held, though it held as many", async () => {
		api.heldDeletions.mockResolvedValueOnce(INCOMPLETE).mockResolvedValue(held("t2"))
		render(<IssuesTab pairId="7" />)
		await screen.findByText(INCOMPLETE_REASON)
		expect(keepThem().hasAttribute("disabled")).toBe(true)

		await push(2)
		await waitFor(() => {
			expect(keepThem().hasAttribute("disabled")).toBe(false)
		})
		expect(screen.queryByText(INCOMPLETE_REASON)).toBeNull()

		fireEvent.click(approve())
		fireEvent.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Approve deletions" }))
		await waitFor(() => {
			expect(api.approveDeletions).toHaveBeenCalledExactlyOnceWith("7", "t2")
		})
	})

	it("show the last list until they are read", async () => {
		let land: (value: DesktopSyncResult<DesktopSyncHeldDeletions>) => void = () => undefined

		api.heldDeletions.mockResolvedValueOnce(INCOMPLETE).mockImplementationOnce(
			() =>
				new Promise(resolve => {
					land = resolve
				})
		)
		render(<IssuesTab pairId="7" />)
		await screen.findByText(INCOMPLETE_REASON)

		await push(2)
		expect(api.heldDeletions).toHaveBeenCalledTimes(2)
		expect(screen.queryByText(INCOMPLETE_REASON)).not.toBeNull()

		await act(async () => {
			land(held("t2"))
			await Promise.resolve()
		})
		expect(screen.queryByText(INCOMPLETE_REASON)).toBeNull()
	})

	it("close a confirmation opened for others, and keep one opened for the same", async () => {
		api.heldDeletions.mockResolvedValue(held("t1"))
		render(<IssuesTab pairId="7" />)
		await waitFor(() => {
			expect(approve().hasAttribute("disabled")).toBe(false)
		})
		fireEvent.click(approve())
		await screen.findByRole("alertdialog")

		await push(2)
		expect(api.heldDeletions).toHaveBeenCalledTimes(2)
		expect(screen.queryByRole("alertdialog")).not.toBeNull()

		api.heldDeletions.mockResolvedValue(held("t2"))
		await push(3)
		await waitFor(() => {
			expect(screen.queryByRole("alertdialog")).toBeNull()
		})

		// The first ones held again: the closed confirmation stays closed.
		api.heldDeletions.mockResolvedValue(held("t1"))
		await push(4)
		expect(screen.queryByRole("alertdialog")).toBeNull()
		expect(api.approveDeletions).not.toHaveBeenCalled()
	})

	it("are not approved by a click on a confirmation that is closing", async () => {
		api.heldDeletions.mockResolvedValue(held("t1"))
		render(<IssuesTab pairId="7" />)
		await waitFor(() => {
			expect(approve().hasAttribute("disabled")).toBe(false)
		})
		fireEvent.click(approve())

		const dialog = await screen.findByRole("alertdialog")
		const confirm = within(dialog).getByRole("button", { name: "Approve deletions" })

		// An exit animation that never ends, so the closing dialog stays mounted.
		Object.defineProperty(Element.prototype, "getAnimations", {
			configurable: true,
			value: () => [{ finished: new Promise(() => undefined), playState: "running", pending: false }]
		})

		try {
			api.heldDeletions.mockResolvedValue(held("t2"))
			await push(2)
			await waitFor(() => {
				expect(dialog.hasAttribute("data-closed")).toBe(true)
			})
			expect(confirm.isConnected).toBe(true)

			await act(async () => {
				fireEvent.click(confirm)
				await Promise.resolve()
			})
			expect(api.approveDeletions).not.toHaveBeenCalled()
		} finally {
			Reflect.deleteProperty(Element.prototype, "getAnimations")
		}
	})

	it("offer to try again when they could not be read, with nothing to approve", async () => {
		api.heldDeletions.mockResolvedValueOnce(held("t1"))
		render(<IssuesTab pairId="7" />)
		await waitFor(() => {
			expect(approve().hasAttribute("disabled")).toBe(false)
		})

		api.heldDeletions.mockResolvedValueOnce({ ok: false, error: { code: "timeout" } }).mockResolvedValue(held("t2"))
		await push(2)

		const retry = await screen.findByRole("button", { name: "Try again" })

		expect(approve().hasAttribute("disabled")).toBe(true)
		fireEvent.click(retry)
		await waitFor(() => {
			expect(approve().hasAttribute("disabled")).toBe(false)
		})
	})

	it("keep a decision taken while paused as long as they are the same", async () => {
		await push(1, true)
		api.heldDeletions.mockResolvedValue(held("t1"))
		render(<IssuesTab pairId="7" />)
		await waitFor(() => {
			expect(approve().hasAttribute("disabled")).toBe(false)
		})
		fireEvent.click(approve())
		fireEvent.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Approve deletions" }))
		expect(await screen.findByText("Approved. Applies when you resume.")).toBeTruthy()

		await push(2, true)
		expect(api.heldDeletions).toHaveBeenCalledTimes(2)
		expect(screen.queryByText("Approved. Applies when you resume.")).not.toBeNull()

		api.heldDeletions.mockResolvedValue(held("t2"))
		await push(3, true)
		await waitFor(() => {
			expect(screen.queryByText("Approved. Applies when you resume.")).toBeNull()
		})
	})
})
