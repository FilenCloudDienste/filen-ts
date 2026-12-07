// @vitest-environment jsdom

import { describe, expect, it, vi } from "vitest"
import { fireEvent, render, screen } from "@testing-library/react"
import type { UserAccountSubs } from "@filen/sdk-rs"

// Billing lives on the web: the desktop app never offers the withdrawal entry, whatever the account holds.
const { seen } = vi.hoisted(() => ({ seen: [] as (readonly UserAccountSubs[])[] }))

vi.mock("@/lib/desktop", async () => ({
	...(await vi.importActual<object>("@/lib/desktop")),
	desktopBridge: () => ({})
}))
vi.mock("@/queries/account", async () => ({
	...(await vi.importActual<object>("@/queries/account")),
	useAccountQuery: () => ({ data: { subs: [{ id: "sub-1" }] } })
}))
vi.mock("@/features/settings/hooks/useWithdrawalNotice", () => ({
	useWithdrawalNotice: (subs: readonly UserAccountSubs[]) => {
		seen.push(subs)

		return { now: 0, sub: subs[0] }
	}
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

registerAllActions()

describe("AccountMenu in the desktop app", () => {
	it("never looks at subscriptions or lists Withdraw from contract", async () => {
		render(<AccountMenu />)
		fireEvent.click(screen.getByRole("button", { name: "Account" }))

		const names = (await screen.findAllByRole("menuitem")).map(item => item.textContent)

		expect(seen.length).toBeGreaterThan(0)
		expect(seen.every(subs => subs.length === 0)).toBe(true)
		expect(names.some(name => name.startsWith("Withdraw from contract"))).toBe(false)
	})
})
