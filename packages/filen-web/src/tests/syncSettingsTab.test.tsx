// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from "vitest"
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import type { DesktopSyncErrorCode, DesktopSyncPair } from "@filen/shared/desktop"
import "@/lib/i18n"
import { useSyncStore } from "@/features/sync/lib/syncStore"

// The Settings tab's Pause row is gated like the detail header's: a running pair whose cloud directory was deleted
// keeps retrying, which resumes it after a restore from the trash.

const { reveal, toast } = vi.hoisted(() => ({
	reveal: vi.fn((_pairId: string, _target: string): Promise<unknown> => Promise.resolve({ ok: true, value: null })),
	toast: { error: vi.fn(), info: vi.fn() }
}))

vi.mock("sonner", () => ({ toast }))
vi.mock("@/lib/desktop", async original => ({
	...(await original<typeof import("@/lib/desktop")>()),
	desktopBridge: () => ({ sync: { reveal } })
}))
vi.mock("@/features/sync/hooks/useRemoteDirectoryName", () => ({ useRemoteDirectoryName: () => "Projects" }))
vi.mock("@/features/sync/components/removePairDialog", () => ({ RemovePairDialog: () => null }))
vi.mock("@/features/sync/components/backlogDialog", () => ({ BacklogDialog: () => null }))

const { SettingsTab } = await import("@/features/sync/components/settingsTab")

afterEach(() => {
	cleanup()
	vi.clearAllMocks()
	useSyncStore.setState({ overview: null })
})

const PAIR: DesktopSyncPair = {
	id: "pair-1",
	name: "Projects",
	localRoot: "/Users/a/Projects",
	remoteRoot: "remote-uuid",
	mode: "twoWay",
	paused: false,
	phase: "remoteRootDeleted",
	progress: null,
	transfers: [],
	lastSyncedAt: null,
	retrying: false,
	retryId: 0,
	retryOutcome: null,
	problemsRevision: null,
	lastError: null,
	issues: { conflicts: 0, heldDeletions: 0, unsyncable: 0, unsyncableUnlisted: 0, skippedSymlinks: 0, failed: 0 },
	degraded: { local: null, remote: null },
	stage: null,
	halted: "remoteRootDeleted",
	refused: null,
	review: null,
	notices: [],
	rootProblem: null,
	holds: [],
	info: []
}

function show(pair: DesktopSyncPair): void {
	useSyncStore.setState({ overview: { host: { state: "running" }, pairs: [pair], importNote: null } })
	render(<SettingsTab pairId={pair.id} />)
}

describe("SettingsTab pause row", () => {
	it("cannot pause a running pair whose cloud directory was deleted", () => {
		show(PAIR)

		expect(screen.getByRole("button", { name: "Pause" }).hasAttribute("disabled")).toBe(true)
	})

	it("can resume such a pair once it is paused", () => {
		show({ ...PAIR, paused: true })

		expect(screen.getByRole("button", { name: "Resume" }).hasAttribute("disabled")).toBe(false)
	})

	it("can pause an idle pair", () => {
		show({ ...PAIR, phase: "idle", halted: null })

		expect(screen.getByRole("button", { name: "Pause" }).hasAttribute("disabled")).toBe(false)
	})
})

describe("SettingsTab mode and sync now rows", () => {
	const modeDisabled = (): boolean => screen.getByRole("combobox").hasAttribute("disabled")
	const syncNowDisabled = (): boolean => screen.getByRole("button", { name: "Sync now" }).hasAttribute("disabled")

	it("offers neither for a pair the engine does not hold", () => {
		for (const phase of ["waitingForRoot", "unsupported"] as const) {
			show({ ...PAIR, phase, halted: null })

			expect(modeDisabled()).toBe(true)
			expect(syncNowDisabled()).toBe(true)
			cleanup()
		}

		show({ ...PAIR, phase: "preparing", halted: null, holds: ["driveRoot"] })

		expect(modeDisabled()).toBe(true)
	})

	it("offers the mode of a preparing pair and both of an idle one", () => {
		show({ ...PAIR, phase: "preparing", halted: null })

		expect(modeDisabled()).toBe(false)
		expect(syncNowDisabled()).toBe(true)
		cleanup()

		show({ ...PAIR, phase: "idle", halted: null })

		expect(modeDisabled()).toBe(false)
		expect(syncNowDisabled()).toBe(false)
	})
})

describe("SettingsTab bin row", () => {
	async function showBin(code: DesktopSyncErrorCode): Promise<void> {
		reveal.mockResolvedValueOnce({ ok: false, error: { code } })
		show({ ...PAIR, phase: "idle", halted: null })
		fireEvent.click(screen.getByRole("button", { name: "Show", description: "Bin" }))
		await waitFor(() => {
			expect(toast.info.mock.calls.length + toast.error.mock.calls.length).toBe(1)
		})
		expect(reveal).toHaveBeenCalledExactlyOnceWith("pair-1", "bin")
	}

	it("says without an error that a bin the pair never used is empty", async () => {
		await showBin("binMissing")

		expect(toast.info).toHaveBeenCalledWith("This pair's bin is empty.")
	})

	it("reports a missing local directory as an error", async () => {
		await showBin("localRootMissing")

		expect(toast.error).toHaveBeenCalledWith("The directory on this device is missing.")
	})
})
