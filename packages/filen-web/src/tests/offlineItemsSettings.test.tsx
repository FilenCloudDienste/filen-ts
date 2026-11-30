// @vitest-environment jsdom

// Settings > Advanced, the desktop app's Offline items group: what the offline store holds and Remove all.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import { onlineManager } from "@tanstack/react-query"
import type { DesktopOfflineStatus } from "@filen/shared/desktop"
import { formatBytes } from "@filen/shared"

const mocks = vi.hoisted(() => ({
	desktop: { present: true },
	status: { current: null as DesktopOfflineStatus | null },
	removeAll: vi.fn(),
	toastError: vi.fn()
}))

vi.mock("@/lib/desktop", async importOriginal => ({
	...(await importOriginal<typeof import("@/lib/desktop")>()),
	desktopBridge: () => (mocks.desktop.present ? { offline: { removeAll: mocks.removeAll } } : undefined),
	isDesktopApp: () => mocks.desktop.present
}))
vi.mock("@/lib/sdk/client", () => ({ sdkApi: {} }))
vi.mock("sonner", () => ({ toast: { error: mocks.toastError, success: vi.fn(), dismiss: vi.fn() } }))
vi.mock("@/features/offline/lib/offlineStore", () => ({
	useOfflineStatus: () => mocks.status.current,
	offlineMarks: () => undefined
}))

import "@/lib/i18n"

const { OfflineItems } = await import("@/features/settings/components/storage/offlineItems")

const BYTES = 3 * 1024 * 1024

beforeEach(() => {
	mocks.desktop.present = true
	mocks.status.current = { items: 4, errors: 0, totalBytes: BYTES, syncing: false }
	mocks.removeAll.mockReset()
	mocks.removeAll.mockResolvedValue({ ok: true, value: null })
})

afterEach(() => {
	cleanup()
	onlineManager.setOnline(true)
})

async function confirmRemoveAll(): Promise<void> {
	fireEvent.click(screen.getByRole("button", { name: "Remove all offline items" }))

	const dialog = await screen.findByRole("alertdialog")

	expect(within(dialog).getByText("Remove all offline items?")).toBeTruthy()
	expect(within(dialog).getByText("The copies on this device are deleted. Nothing is removed from your drive.")).toBeTruthy()
	expect(mocks.removeAll).not.toHaveBeenCalled()

	fireEvent.click(within(dialog).getByRole("button", { name: "Remove" }))
	await waitFor(() => {
		expect(screen.queryByRole("alertdialog")).toBeNull()
	})
}

describe("Settings Offline items group", () => {
	it("shows the total and item count in its own group", () => {
		render(<OfflineItems />)

		expect(screen.getByText("Offline items")).toBeTruthy()
		expect(screen.getByText("Files and directories kept on this device so they open without a connection.")).toBeTruthy()
		expect(screen.getByText("Stored on this device")).toBeTruthy()
		expect(screen.getByText(`4 items · ${formatBytes(BYTES)}`)).toBeTruthy()

		cleanup()
		mocks.status.current = { items: 1, errors: 0, totalBytes: 10, syncing: false }
		render(<OfflineItems />)
		expect(screen.getByText(`1 item · ${formatBytes(10)}`)).toBeTruthy()
	})

	it("before the store's first snapshot, and with nothing stored, there is nothing to remove", () => {
		mocks.status.current = null
		render(<OfflineItems />)
		expect(screen.getByRole("button", { name: "Remove all offline items" }).hasAttribute("disabled")).toBe(true)

		cleanup()
		mocks.status.current = { items: 0, errors: 0, totalBytes: 0, syncing: false }
		render(<OfflineItems />)
		expect(screen.getByText(`0 items · ${formatBytes(0)}`)).toBeTruthy()
		expect(screen.getByRole("button", { name: "Remove all offline items" }).hasAttribute("disabled")).toBe(true)
	})

	it("Remove all asks first and calls removeAll once confirmed", async () => {
		render(<OfflineItems />)

		fireEvent.click(screen.getByRole("button", { name: "Remove all offline items" }))

		const dialog = await screen.findByRole("alertdialog")

		fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }))
		await waitFor(() => {
			expect(screen.queryByRole("alertdialog")).toBeNull()
		})
		expect(mocks.removeAll).not.toHaveBeenCalled()

		await confirmRemoveAll()
		expect(mocks.removeAll).toHaveBeenCalledTimes(1)
	})

	it("after Remove all, focus lands on the total, as the trigger has nothing left to remove", async () => {
		render(<OfflineItems />)

		await confirmRemoveAll()
		await waitFor(() => {
			expect(document.activeElement?.textContent).toBe(`4 items · ${formatBytes(BYTES)}`)
		})
	})

	it("works offline", async () => {
		onlineManager.setOnline(false)
		render(<OfflineItems />)

		expect(screen.getByRole("button", { name: "Remove all offline items" }).hasAttribute("disabled")).toBe(false)
		await confirmRemoveAll()
		expect(mocks.removeAll).toHaveBeenCalledTimes(1)
		expect(mocks.toastError).not.toHaveBeenCalled()
	})

	it("a failed removal shows its error", async () => {
		mocks.removeAll.mockRejectedValue(new Error("disk"))
		render(<OfflineItems />)

		await confirmRemoveAll()
		expect(mocks.toastError).toHaveBeenCalledTimes(1)
	})

	it("a browser shows no offline group", () => {
		mocks.desktop.present = false
		mocks.status.current = null
		const { container } = render(<OfflineItems />)

		expect(container.innerHTML).toBe("")
		expect(screen.queryByText("Offline items")).toBeNull()
	})
})
