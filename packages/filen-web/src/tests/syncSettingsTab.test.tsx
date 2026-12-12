// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from "vitest"
import { cleanup, render, screen } from "@testing-library/react"
import type { DesktopSyncPair } from "@filen/shared/desktop"
import "@/lib/i18n"
import { useSyncStore } from "@/features/sync/lib/syncStore"

// The Settings tab's Pause row is gated like the detail header's: a running pair whose cloud directory was deleted
// keeps retrying, which resumes it after a restore from the trash.

vi.mock("@/features/sync/hooks/useRemoteDirectoryName", () => ({ useRemoteDirectoryName: () => "Projects" }))
vi.mock("@/features/sync/components/removePairDialog", () => ({ RemovePairDialog: () => null }))
vi.mock("@/features/sync/components/backlogDialog", () => ({ BacklogDialog: () => null }))

const { SettingsTab } = await import("@/features/sync/components/settingsTab")

afterEach(() => {
	cleanup()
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
