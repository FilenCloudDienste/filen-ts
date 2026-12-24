// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react"
import { create } from "zustand"
import type { DesktopSyncEntries, DesktopSyncHeldConflict, DesktopSyncResult } from "@filen/shared/desktop"
import "@/lib/i18n"

const { api } = vi.hoisted(() => ({
	api: { conflicts: vi.fn(), resolveConflict: vi.fn() }
}))

function pairOf(conflicts: number, id = "7") {
	return {
		id,
		issues: { conflicts, heldDeletions: 0, unsyncable: 0, unsyncableUnlisted: 0, skippedSymlinks: 0, failed: 0 },
		lastError: null,
		halted: null,
		refused: null,
		paused: false,
		lastSyncedAt: 1,
		retrying: false,
		retryId: 0,
		retryOutcome: null,
		problemsRevision: null
	}
}

const useStore = create(() => ({ overview: { host: { state: "running" }, pairs: [pairOf(0)] } }))

function push(conflicts: number): void {
	act(() => {
		useStore.setState({ overview: { host: { state: "running" }, pairs: [pairOf(conflicts), pairOf(conflicts, "8")] } })
	})
}

vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn(), info: vi.fn(), loading: vi.fn() } }))
vi.mock("@/features/sync/lib/syncStore", () => ({ syncApi: () => api, useSyncStore: useStore }))

const { IssuesTab } = await import("@/features/sync/components/issuesTab")

// What the shell holds, and the reads it has not answered yet: each answers with what was held when it was asked.
let held: string[] = []
let unanswered: (() => void)[] = []

async function answer(reads = unanswered.length): Promise<void> {
	await act(async () => {
		for (const run of unanswered.splice(0, reads)) {
			run()
		}

		await Promise.resolve()
	})
}

function rowOf(path: string): HTMLElement | null {
	return screen.queryAllByTitle(path)[0]?.closest<HTMLElement>("[data-slot=settings-row]") ?? null
}

async function keepLocal(path: string): Promise<void> {
	const row = rowOf(path)

	if (row === null) {
		throw new Error(`no row for ${path}`)
	}

	await act(async () => {
		fireEvent.click(within(row).getByRole("button", { name: "Keep this device's" }))
		await Promise.resolve()
	})
}

beforeEach(() => {
	unanswered = []
	api.conflicts.mockImplementation((_pairId: string, offset: number, limit: number) => {
		const entries = held.slice(offset, offset + limit).map((relPath): DesktopSyncHeldConflict => ({
			relPath,
			local: "file",
			remote: "file",
			resolutions: ["keepLocal", "keepRemote", "keepBoth"]
		}))
		const value = { total: held.length, entries }

		return new Promise<DesktopSyncResult<DesktopSyncEntries<DesktopSyncHeldConflict>>>(resolve => {
			unanswered.push(() => {
				resolve({ ok: true, value })
			})
		})
	})
	api.resolveConflict.mockImplementation((_pairId: string, relPath: string) => {
		held = held.filter(path => path !== relPath)

		return Promise.resolve({ ok: true, value: { quarantined: null, keptAs: null } })
	})
})

afterEach(() => {
	cleanup()
	vi.resetAllMocks()
})

describe("a pair's conflicts", () => {
	it("stay listed as far as they were loaded while a resolution lowers their count", async () => {
		held = Array.from({ length: 250 }, (_, index) => `p${String(index)}`)
		push(250)
		render(<IssuesTab pairId="7" />)
		await answer()
		fireEvent.click(screen.getByRole("button", { name: /more/i }))
		await answer()
		expect(rowOf("p199")).not.toBeNull()

		await keepLocal("p180")
		expect(rowOf("p180")).toBeNull()

		push(249)
		expect(rowOf("p0")).not.toBeNull()
		expect(rowOf("p199")).not.toBeNull()
		expect(rowOf("p180")).toBeNull()

		// Read again in place, both pages.
		await answer()
		await answer()
		expect(rowOf("p199")).not.toBeNull()
		expect(rowOf("p200")).not.toBeNull()
		expect(rowOf("p201")).toBeNull()
		expect(rowOf("p180")).toBeNull()
	})

	it("keep a row resolved while the list is read again hidden, though that read still lists it", async () => {
		held = ["a", "b", "c"]
		push(3)
		render(<IssuesTab pairId="7" />)
		await answer()

		await keepLocal("a")
		push(2)
		await keepLocal("b")

		// The read asked for between the two resolutions.
		await answer()
		expect(rowOf("b")).toBeNull()
		expect(rowOf("c")).not.toBeNull()

		push(1)
		await answer()
		expect(rowOf("a")).toBeNull()
		expect(rowOf("b")).toBeNull()
		expect(rowOf("c")).not.toBeNull()
	})

	it("show a resolved path again once it conflicts again, though the count is what it was", async () => {
		held = ["a", "b"]
		push(2)
		render(<IssuesTab pairId="7" />)
		await answer()

		await keepLocal("a")
		push(1)
		await answer()
		expect(rowOf("a")).toBeNull()

		held = ["a", "b"]
		push(2)
		await answer()
		expect(rowOf("a")).not.toBeNull()
	})

	it("hide nothing of another pair for a path resolved in this one", async () => {
		held = ["a", "b"]
		push(2)

		let resolved: () => void = () => undefined

		api.resolveConflict.mockImplementationOnce(
			() =>
				new Promise(resolve => {
					resolved = () => {
						resolve({ ok: true, value: { quarantined: null, keptAs: null } })
					}
				})
		)

		const { rerender } = render(<IssuesTab pairId="7" />)

		await answer()
		await keepLocal("a")
		rerender(<IssuesTab pairId="8" />)
		await answer()
		await act(async () => {
			resolved()
			await Promise.resolve()
		})

		expect(rowOf("a")).not.toBeNull()
	})
})
