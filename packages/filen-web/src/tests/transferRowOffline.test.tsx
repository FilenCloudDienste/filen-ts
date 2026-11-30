// @vitest-environment jsdom

// A failed row's Retry and Upload again need the network: disabled offline, saying why.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { cleanup, render, screen } from "@testing-library/react"
import { onlineManager } from "@tanstack/react-query"
import "@/lib/i18n"

vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn(), custom: vi.fn(), dismiss: vi.fn() } }))

import { TransferRow } from "@/features/transfers/components/transferRow"
import { TRANSFER_GROUP } from "@/features/transfers/lib/order"
import type { Transfer } from "@/features/transfers/store/useTransfersStore"
import { plainErrorDTO } from "@/lib/sdk/errors"
import { makeTransfer } from "@/tests/fixtures/transfers"

function renderRow(transfer: Transfer): void {
	render(
		<TransferRow
			transfer={transfer}
			group={TRANSFER_GROUP.failed}
			onRequestCancel={vi.fn()}
			onShowInDirectory={vi.fn()}
			tabStop={false}
		/>
	)
}

const retryable = makeTransfer({
	id: "a",
	status: "error",
	error: plainErrorDTO("nope"),
	retry: { kind: "upload", file: new File(["x"], "a") }
})
const sourceless = makeTransfer({ id: "b", status: "error", error: plainErrorDTO("nope") })

beforeEach(() => {
	onlineManager.setOnline(true)
})

afterEach(() => {
	cleanup()
	onlineManager.setOnline(true)
})

describe("TransferRow offline", () => {
	it("an offline-origin row is flagged and shows cancel but no pause", () => {
		render(
			<TransferRow
				transfer={makeTransfer({ id: "o", direction: "download", status: "downloading", native: true, offline: true })}
				group={TRANSFER_GROUP.active}
				onRequestCancel={vi.fn()}
				onShowInDirectory={vi.fn()}
				tabStop={false}
			/>
		)

		expect(screen.getByRole("button", { name: "Cancel" })).toBeDefined()
		expect(screen.queryByRole("button", { name: "Pause" })).toBeNull()
	})

	it("a failed offline-store row offers Retry", () => {
		renderRow(
			makeTransfer({
				id: "o",
				direction: "download",
				status: "error",
				error: plainErrorDTO("nope"),
				native: true,
				offline: true,
				offlineItem: "item"
			})
		)

		expect(screen.getByRole("button", { name: "Retry" })).toBeDefined()
	})

	it("disables Retry and Upload again offline with the offline reason", () => {
		onlineManager.setOnline(false)
		renderRow(retryable)
		renderRow(sourceless)

		const retry = screen.getByRole("button", { name: "Retry" })
		const again = screen.getByRole("button", { name: "Upload again" })

		for (const button of [retry, again]) {
			expect(button.getAttribute("aria-disabled")).toBe("true")
			expect(document.getElementById(button.getAttribute("aria-describedby") ?? "")?.textContent).toBe("Unavailable while offline")
		}
	})

	it("leaves them enabled online", () => {
		renderRow(retryable)
		renderRow(sourceless)

		for (const name of ["Retry", "Upload again"]) {
			const button = screen.getByRole("button", { name })

			expect(button.getAttribute("aria-disabled")).toBeNull()
			expect(button.getAttribute("aria-describedby")).toBeNull()
		}
	})
})
