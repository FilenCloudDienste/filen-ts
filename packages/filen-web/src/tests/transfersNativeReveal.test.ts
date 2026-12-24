// @vitest-environment jsdom

// Show in directory on a finished download the desktop app saved: a local path, so its key works as its button does,
// offline too.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { createElement } from "react"
import { onlineManager } from "@tanstack/react-query"
import "@/lib/i18n"
import type { DriveItem } from "@/features/drive/lib/item"
import type { Transfer } from "@/features/transfers/store/useTransfersStore"
import { mockViewportHeight } from "@/tests/support/viewport"
import { makeTransfer } from "@/tests/fixtures/transfers"

const { reveal, open, navigate, toastError } = vi.hoisted(() => ({
	reveal: vi.fn(),
	open: vi.fn(),
	navigate: vi.fn(),
	toastError: vi.fn()
}))

vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: toastError, custom: vi.fn(), dismiss: vi.fn() } }))
vi.mock("@/lib/sdk/client", () => ({ sdkApi: {} }))
vi.mock("@/lib/desktop", async importOriginal => ({
	...(await importOriginal<typeof import("@/lib/desktop")>()),
	desktopBridge: () => ({ transfers: { reveal, open } })
}))
vi.mock("@/features/drive/lib/reveal", () => ({ defaultRevealDeps: {}, runOpenContainingDirectory: navigate }))

const { useTransfersStore } = await import("@/features/transfers/store/useTransfersStore")
const { TransfersScreen } = await import("@/features/transfers/screens/transfers")
const { registerAllActions } = await import("@/lib/keymap/actions")
const { liveActionIds } = await import("@/lib/keymap/liveActions")

registerAllActions()

const SAVED = makeTransfer({ id: "saved", direction: "download", status: "done", native: true, revealable: true })
// Only its identity is read here.
const UPLOADED = makeTransfer({ id: "uploaded", status: "done", item: { type: "file", data: { uuid: "f" } } as unknown as DriveItem })

function focusOnly(transfer: Transfer): HTMLElement {
	useTransfersStore.setState({ transfers: [transfer] })
	mockViewportHeight(element => element.classList.contains("overflow-y-auto"), 600)

	const { container } = render(createElement(TransfersScreen))
	const row = container.querySelector<HTMLElement>("[data-transfer-id]")

	if (row === null) {
		throw new Error("no row")
	}

	act(() => {
		row.focus()
	})

	return row
}

beforeEach(() => {
	vi.clearAllMocks()
	reveal.mockResolvedValue({ ok: true, value: null })
	open.mockResolvedValue({ ok: true, value: null })
	onlineManager.setOnline(true)
})

afterEach(() => {
	cleanup()
	onlineManager.setOnline(true)
})

describe("TransfersScreen — show a saved download in its directory", () => {
	it.each([true, false])("Enter on its row asks the desktop app (online: %s)", online => {
		onlineManager.setOnline(online)

		const row = focusOnly(SAVED)

		expect(liveActionIds(row)).toContain("transfers.rowShowInDirectory")
		// Cancelled, so the key does nothing else.
		expect(fireEvent.keyDown(row, { key: "Enter", code: "Enter" })).toBe(false)
		expect(reveal.mock.calls).toEqual([["saved"]])
		expect(navigate).not.toHaveBeenCalled()
	})

	it("says why it failed, from the key and from the button", async () => {
		reveal.mockResolvedValue({ ok: false, error: { code: "unknown", message: "moved" } })

		const row = focusOnly(SAVED)

		fireEvent.keyDown(row, { key: "Enter", code: "Enter" })
		await waitFor(() => {
			expect(toastError).toHaveBeenCalledTimes(1)
		})

		fireEvent.click(screen.getByRole("button", { name: "Show in directory" }))
		await waitFor(() => {
			expect(toastError).toHaveBeenCalledTimes(2)
		})
	})

	it("an upload's row still opens the item's directory, online only", () => {
		const row = focusOnly(UPLOADED)

		fireEvent.keyDown(row, { key: "Enter", code: "Enter" })
		expect(navigate).toHaveBeenCalledTimes(1)
		expect(reveal).not.toHaveBeenCalled()

		act(() => {
			onlineManager.setOnline(false)
		})
		expect(liveActionIds(row)).not.toContain("transfers.rowShowInDirectory")
		fireEvent.keyDown(row, { key: "Enter", code: "Enter" })
		expect(navigate).toHaveBeenCalledTimes(1)
	})
})
