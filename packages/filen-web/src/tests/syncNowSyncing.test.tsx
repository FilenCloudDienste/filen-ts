// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from "vitest"
import { cleanup, render, screen } from "@testing-library/react"
import { create } from "zustand"
import type { DesktopSyncTransfer } from "@filen/shared/desktop"
import "@/lib/i18n"

const useStore = create(() => ({ overview: { pairs: [{ id: "7", transfers: [] as DesktopSyncTransfer[] }] } }))

vi.mock("@/features/sync/lib/syncStore", () => ({
	syncApi: () => ({ activity: () => Promise.resolve([]), onActivity: () => () => undefined }),
	useSyncStore: useStore
}))

const { ActivityTab } = await import("@/features/sync/components/activityTab")

const MIB = 1024 * 1024
const UPLOAD: DesktopSyncTransfer = { relPath: "videos/clip.mp4", direction: "upload", bytes: 312 * MIB, total: 842.13 * MIB }

async function shown(transfer: DesktopSyncTransfer): Promise<void> {
	useStore.setState({ overview: { pairs: [{ id: "7", transfers: [transfer] }] } })
	render(<ActivityTab pairId="7" />)
	await screen.findByText("Now syncing")
}

afterEach(() => {
	cleanup()
})

describe("a transfer syncing now", () => {
	it("has its figures under its name, a fixed number of decimals, and whole in their title", async () => {
		await shown(UPLOAD)

		const figures = screen.getByTitle("312.0 MiB / 842.1 MiB")

		expect(figures.textContent).toBe("312.0 MiB / 842.1 MiB")
		expect(figures.previousElementSibling).toBe(screen.getByText("clip.mp4"))
	})

	it("says what holds it before its figures", async () => {
		await shown({ ...UPLOAD, retry: "waitingForNetwork" })

		expect(screen.getByTitle("Waiting for connection… · 312.0 MiB / 842.1 MiB")).toBeTruthy()
	})
})
