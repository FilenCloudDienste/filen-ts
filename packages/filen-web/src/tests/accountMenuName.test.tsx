// @vitest-environment jsdom

import { describe, expect, it, vi } from "vitest"
import { fireEvent, render, screen } from "@testing-library/react"
import type { UserAccountSubs } from "@filen/sdk-rs"

// The withdrawal entry stays out of the account button (no dot, no status in its name) and sits as a plain item
// right above Sign out while a window is open.
const { withdrawal } = vi.hoisted(() => ({
	withdrawal: { current: undefined as UserAccountSubs | undefined }
}))

vi.mock("@/queries/account", async () => ({
	...(await vi.importActual<object>("@/queries/account")),
	useAccountQuery: () => ({ data: undefined })
}))
vi.mock("@/features/settings/hooks/useWithdrawalNotice", () => ({
	useWithdrawalNotice: () => ({ now: 0, sub: withdrawal.current })
}))
vi.mock("@/features/shell/hooks/useUnsyncedWork", () => ({ useHasUnsyncedWork: () => false }))
vi.mock("@/providers/themeProvider", () => ({ useTheme: () => ({ toggleTheme: vi.fn() }) }))
vi.mock("@tanstack/react-router", async () => ({
	...(await vi.importActual<object>("@tanstack/react-router")),
	useNavigate: () => vi.fn()
}))

import "@/lib/i18n"
import { AccountMenu } from "@/features/shell/components/iconRail"
import { registerAllActions } from "@/lib/keymap/actions"

// The menu binds its keys.
registerAllActions()

describe("AccountMenu", () => {
	it("names the account button Account, with or without an open withdrawal window", () => {
		withdrawal.current = { id: "sub-1" } as UserAccountSubs

		try {
			const { unmount } = render(<AccountMenu />)

			expect(screen.getByRole("button", { name: "Account" })).toBeTruthy()
			unmount()
		} finally {
			withdrawal.current = undefined
		}

		render(<AccountMenu />)

		expect(screen.getByRole("button", { name: "Account" })).toBeTruthy()
	})

	it("lists Withdraw from contract right above Sign out while a window is open", async () => {
		withdrawal.current = { id: "sub-1" } as UserAccountSubs

		try {
			render(<AccountMenu />)
			fireEvent.click(screen.getByRole("button", { name: "Account" }))

			const names = (await screen.findAllByRole("menuitem")).map(item => item.textContent)
			const withdraw = names.findIndex(name => name.startsWith("Withdraw from contract"))

			expect(withdraw).toBeGreaterThan(0)
			expect(names[withdraw + 1]).toMatch(/^Sign out/)
		} finally {
			withdrawal.current = undefined
		}
	})

	it("has no withdrawal item without an open window", async () => {
		render(<AccountMenu />)
		fireEvent.click(screen.getByRole("button", { name: "Account" }))

		const names = (await screen.findAllByRole("menuitem")).map(item => item.textContent)

		expect(names.some(name => name.startsWith("Withdraw from contract"))).toBe(false)
	})
})
