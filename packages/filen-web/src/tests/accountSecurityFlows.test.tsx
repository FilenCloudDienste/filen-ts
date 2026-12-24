// @vitest-environment jsdom

import { beforeEach, describe, expect, it, vi } from "vitest"
import { createElement, type ComponentType } from "react"
import { act, fireEvent, render, renderHook, screen, waitFor, within } from "@testing-library/react"
import type { StringifiedClient, UserInfo } from "@filen/sdk-rs"
import { onlineManager } from "@tanstack/react-query"
import { createMemoryHistory, createRootRoute, createRoute, createRouter, RouterProvider } from "@tanstack/react-router"

// The Account and Security rows that patch the held account instead of reading it back, with only the
// worker boundary, the session store and the toasts mocked: getUserInfo's call count is the read count.
const { getUserInfo, changeEmail, enable2FA, disable2FA, deleteAccount, changePassword } = vi.hoisted(() => ({
	getUserInfo: vi.fn<() => Promise<UserInfo>>(),
	changeEmail: vi.fn<(password: string, email: string) => Promise<void>>(),
	enable2FA: vi.fn<(code: string) => Promise<string>>(),
	disable2FA: vi.fn<(code: string) => Promise<void>>(),
	deleteAccount: vi.fn<(code: string | undefined) => Promise<void>>(),
	changePassword: vi.fn<(params: { currentPassword: string; newPassword: string }) => Promise<StringifiedClient>>()
}))

vi.mock("@/lib/sdk/client", () => ({ sdkApi: { getUserInfo, changeEmail, enable2FA, disable2FA, deleteAccount, changePassword } }))
vi.mock("@/lib/sdk/session", () => ({ persistSession: vi.fn(() => Promise.resolve()), clearSession: vi.fn(), broadcastAuth: vi.fn() }))
vi.mock("@/queries/client", async () => ({ queryClient: (await import("@/tests/testQueryClient")).createTestQueryClient() }))

const { toastSuccess, toastError, toastWarning } = vi.hoisted(() => ({ toastSuccess: vi.fn(), toastError: vi.fn(), toastWarning: vi.fn() }))

vi.mock("sonner", () => ({ toast: { success: toastSuccess, error: toastError, warning: toastWarning } }))

import "@/lib/i18n"
import { i18n } from "@/lib/i18n"
import { settings as EN_SETTINGS } from "@/locales/en/settings"
import { auth as EN_AUTH } from "@/locales/en/auth"
import { common as EN_COMMON } from "@/locales/en/common"
import { queryClient } from "@/queries/client"
import { queryClientWrapper } from "@/tests/testQueryClient"
import { ACCOUNT_QUERY_KEY, useAccountQuery, useMasterKeysNotExported, type AccountQuerySuccess } from "@/queries/account"
import { addAccountStorageUsed } from "@/features/drive/lib/quota"
import { hasUnloadHold } from "@/lib/unloadGuard"
import { ChangeEmailRow } from "@/features/settings/components/account/changeEmail"
import { TwoFactorRow } from "@/features/settings/components/security/twoFactor"
import { DeleteAccountRow } from "@/features/settings/components/security/deleteAccount"
import { ChangePasswordRow } from "@/features/settings/components/security/changePassword"

const ACCOUNT: UserInfo = {
	id: 1n,
	email: "user@example.com",
	isPremium: false,
	storageUsed: 10n,
	maxStorage: 100n,
	avatarUrl: undefined,
	rootDirUuid: "root-0000-0000-0000-000000000000",
	twoFactorEnabled: false,
	twoFactorKey: "SETUPKEY",
	unfinishedFiles: 0n,
	unfinishedStorage: 0n,
	versionedFiles: 0n,
	versionedStorage: 0n,
	versioningEnabled: false,
	loginAlertsEnabled: false,
	affBalance: 0,
	affCount: 0n,
	affEarnings: 0,
	affId: "",
	affRate: 0,
	personal: {
		city: undefined,
		companyName: undefined,
		country: undefined,
		firstName: undefined,
		lastName: undefined,
		postalCode: undefined,
		street: undefined,
		streetNumber: undefined,
		vatId: undefined
	},
	plans: [],
	refId: "",
	refLimit: 0n,
	refStorage: 0n,
	referCount: 0n,
	referStorage: 0n,
	nickName: undefined,
	displayName: "user",
	appearOffline: false,
	subs: [],
	subsInvoices: [],
	didExportMasterKeys: true
}

const wrapper = queryClientWrapper(queryClient)

async function drain(): Promise<void> {
	await act(async () => {
		for (let i = 0; i < 20; i++) {
			await new Promise(resolve => setTimeout(resolve, 0))
		}
	})
	await waitFor(() => {
		expect(queryClient.isFetching()).toBe(0)
	})
}

function cached(): UserInfo | undefined {
	return queryClient.getQueryData<UserInfo>(ACCOUNT_QUERY_KEY)
}

function renderRow(row: ComponentType<{ accountQuery: AccountQuerySuccess }>) {
	function Page() {
		const accountQuery = useAccountQuery()

		return accountQuery.status === "success" ? createElement(row, { accountQuery }) : null
	}

	return render(createElement(Page), { wrapper })
}

beforeEach(() => {
	queryClient.clear()
	getUserInfo.mockImplementation(() => Promise.resolve({ ...ACCOUNT }))
	changeEmail.mockResolvedValue(undefined)
	disable2FA.mockResolvedValue(undefined)
	deleteAccount.mockResolvedValue(undefined)
	changePassword.mockResolvedValue({ email: "user@example.com" } as StringifiedClient)
})

describe("change email", () => {
	// The server only records a pending change and mails a link: nothing local changes, nothing is read.
	it("says where the confirmation went, for long enough to act on, without reading or re-saving anything", async () => {
		renderRow(ChangeEmailRow)
		await drain()

		fireEvent.click(screen.getByRole("button", { name: EN_SETTINGS.settingsChangeEmailAction }))
		const dialog = await screen.findByRole("dialog")
		fireEvent.change(within(dialog).getByLabelText(EN_SETTINGS.settingsChangeEmailNew), { target: { value: "new@example.com" } })
		fireEvent.change(within(dialog).getByLabelText(EN_SETTINGS.settingsChangeEmailConfirm), { target: { value: "new@example.com" } })
		fireEvent.change(within(dialog).getByLabelText(EN_SETTINGS.settingsChangeEmailPassword), { target: { value: "pw" } })
		fireEvent.click(within(dialog).getByRole("button", { name: EN_SETTINGS.settingsChangeEmailAction }))
		await drain()

		expect(changeEmail).toHaveBeenCalledExactlyOnceWith("pw", "new@example.com")
		expect(toastSuccess).toHaveBeenCalledExactlyOnceWith(i18n.t("settings:settingsChangeEmailSuccess", { email: "new@example.com" }), {
			duration: 10_000
		})
		expect(toastSuccess.mock.calls[0]?.[0]).toContain("new@example.com")
		expect(toastWarning).not.toHaveBeenCalled()
		expect(cached()?.email).toBe("user@example.com")
		expect(getUserInfo).toHaveBeenCalledOnce()
		await waitFor(() => {
			expect(screen.queryByRole("dialog")).toBeNull()
		})
	})

	it("keeps the dialog open on a refusal", async () => {
		changeEmail.mockRejectedValue({ species: "plain", message: "boom", label: "boom" })
		renderRow(ChangeEmailRow)
		await drain()

		fireEvent.click(screen.getByRole("button", { name: EN_SETTINGS.settingsChangeEmailAction }))
		const dialog = await screen.findByRole("dialog")
		fireEvent.change(within(dialog).getByLabelText(EN_SETTINGS.settingsChangeEmailNew), { target: { value: "new@example.com" } })
		fireEvent.change(within(dialog).getByLabelText(EN_SETTINGS.settingsChangeEmailConfirm), { target: { value: "new@example.com" } })
		fireEvent.change(within(dialog).getByLabelText(EN_SETTINGS.settingsChangeEmailPassword), { target: { value: "pw" } })
		fireEvent.click(within(dialog).getByRole("button", { name: EN_SETTINGS.settingsChangeEmailAction }))
		await drain()

		expect(toastError).toHaveBeenCalledExactlyOnceWith("boom")
		expect(toastSuccess).not.toHaveBeenCalled()
		expect(screen.getByRole("dialog")).toBeDefined()
	})
})

describe("disabling two-factor authentication", () => {
	it("confirms it, flips the row at once, and reads once for the new setup key", async () => {
		getUserInfo.mockImplementationOnce(() => Promise.resolve({ ...ACCOUNT, twoFactorEnabled: true, twoFactorKey: undefined }))
		renderRow(TwoFactorRow)
		await drain()

		fireEvent.click(screen.getByRole("button", { name: EN_AUTH.twoFactorDisableSubmit }))
		fireEvent.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: EN_AUTH.twoFactorDisableSubmit }))
		const codeDialog = await screen.findByRole("dialog")
		fireEvent.change(within(codeDialog).getByLabelText(EN_AUTH.twoFactorCode), { target: { value: "123456" } })
		fireEvent.click(within(codeDialog).getByRole("button", { name: EN_AUTH.twoFactorDisableSubmit }))
		await drain()

		expect(disable2FA).toHaveBeenCalledExactlyOnceWith("123456")
		expect(toastSuccess).toHaveBeenCalledExactlyOnceWith(EN_SETTINGS.settingsTwoFactorDisabledSuccess)
		expect(cached()).toMatchObject({ twoFactorEnabled: false, twoFactorKey: "SETUPKEY" })
		expect(getUserInfo).toHaveBeenCalledTimes(2)
	})
})

// As long as the key the server generates.
const RECOVERY_KEY = "aB3dE6gH9jK2mN5pQ8sT1vW4yZ7bC0eF"

function codeField(): HTMLInputElement {
	return within(screen.getByRole("dialog")).getByLabelText<HTMLInputElement>(EN_AUTH.twoFactorCode)
}

function recoveryKeyField(): HTMLInputElement {
	return within(screen.getByRole("dialog")).getByLabelText<HTMLInputElement>(EN_AUTH.twoFactorRecoveryKeyInput)
}

function clickInDialog(name: string, role: "dialog" | "alertdialog" = "dialog"): void {
	fireEvent.click(within(screen.getByRole(role)).getByRole("button", { name }))
}

describe.each([
	{
		action: "disabling two-factor authentication",
		row: TwoFactorRow,
		submit: EN_AUTH.twoFactorDisableSubmit,
		confirms: 1,
		request: disable2FA
	},
	{
		action: "requesting account deletion",
		row: DeleteAccountRow,
		submit: EN_AUTH.deleteAccountSubmit,
		confirms: 2,
		request: deleteAccount
	}
])("the two-factor prompt for $action", ({ row, submit, confirms, request }) => {
	async function openPrompt(): Promise<void> {
		fireEvent.click(screen.getByRole("button", { name: submit }))

		for (let i = 0; i < confirms; i++) {
			await waitFor(() => {
				clickInDialog(submit, "alertdialog")
			})
		}

		await screen.findByRole("dialog")
	}

	beforeEach(async () => {
		getUserInfo.mockImplementation(() => Promise.resolve({ ...ACCOUNT, twoFactorEnabled: true, twoFactorKey: undefined }))
		renderRow(row)
		await drain()
		await openPrompt()
	})

	// jsdom does not truncate to maxlength, so the attribute itself is what proves the key fits.
	it("takes the whole recovery key, trimmed", async () => {
		expect(codeField().getAttribute("maxlength")).toBe("6")

		clickInDialog(EN_AUTH.twoFactorUseRecoveryKey)
		await drain()

		const field = recoveryKeyField()

		expect(field.hasAttribute("maxlength")).toBe(false)
		expect(field.hasAttribute("inputmode")).toBe(false)
		expect(document.activeElement).toBe(field)
		expect(within(screen.getByRole("dialog")).getByText(EN_AUTH.twoFactorEnterRecoveryKeyBody)).toBeDefined()

		fireEvent.change(field, { target: { value: ` ${RECOVERY_KEY}\n` } })
		clickInDialog(submit)
		await drain()

		expect(request).toHaveBeenCalledExactlyOnceWith(RECOVERY_KEY)
		expect(screen.queryByRole("dialog")).toBeNull()
	})

	it("starts blank after every switch, and in code mode each time it opens", async () => {
		fireEvent.change(codeField(), { target: { value: "123" } })
		clickInDialog(EN_AUTH.twoFactorUseRecoveryKey)
		await drain()
		expect(recoveryKeyField().value).toBe("")

		fireEvent.change(recoveryKeyField(), { target: { value: RECOVERY_KEY } })
		clickInDialog(EN_AUTH.twoFactorUseCode)
		await drain()
		expect(codeField().value).toBe("")

		clickInDialog(EN_AUTH.twoFactorUseRecoveryKey)
		await drain()
		fireEvent.keyDown(recoveryKeyField(), { key: "Escape" })
		await drain()
		expect(screen.queryByRole("dialog")).toBeNull()

		await openPrompt()
		expect(codeField().value).toBe("")
		expect(request).not.toHaveBeenCalled()
	})

	it("keeps the recovery key in place when the server refuses it", async () => {
		request.mockRejectedValue({ species: "plain", message: "boom", label: "boom" })
		clickInDialog(EN_AUTH.twoFactorUseRecoveryKey)
		await drain()
		fireEvent.change(recoveryKeyField(), { target: { value: RECOVERY_KEY } })
		clickInDialog(submit)
		await drain()

		expect(toastError).toHaveBeenCalledExactlyOnceWith("boom")
		expect(recoveryKeyField().value).toBe(RECOVERY_KEY)
	})
})

describe("enabling two-factor authentication", () => {
	// The app shows the recovery key only once, from the answer to this request, so the page has to outlive it.
	async function submitCode(): Promise<{ settle: PromiseWithResolvers<string>; leave: () => Promise<string> }> {
		const settle = Promise.withResolvers<string>()

		enable2FA.mockReturnValue(settle.promise)

		const rootRoute = createRootRoute()
		const router = createRouter({
			routeTree: rootRoute.addChildren([
				createRoute({ getParentRoute: () => rootRoute, path: "/", component: () => null }),
				createRoute({
					getParentRoute: () => rootRoute,
					path: "/security",
					component: function Page() {
						const accountQuery = useAccountQuery()

						return accountQuery.status === "success" ? createElement(TwoFactorRow, { accountQuery }) : null
					}
				})
			]),
			history: createMemoryHistory({ initialEntries: ["/security"] })
		})

		render(createElement(RouterProvider, { router }), { wrapper })
		fireEvent.click(await screen.findByRole("button", { name: EN_SETTINGS.settingsTwoFactorSetUpAction }))
		await screen.findByRole("dialog")
		clickInDialog(EN_SETTINGS.settingsTwoFactorContinue)
		await drain()
		expect(codeField().getAttribute("maxlength")).toBe("6")
		expect(screen.queryByRole("button", { name: EN_AUTH.twoFactorUseRecoveryKey })).toBeNull()
		fireEvent.change(codeField(), { target: { value: "123456" } })
		expect(hasUnloadHold()).toBe(false)
		clickInDialog(EN_AUTH.twoFactorEnableSubmit)
		await drain()
		expect(enable2FA).toHaveBeenCalledExactlyOnceWith("123456")

		return {
			settle,
			leave: async () => {
				// A memory history asks its blockers for a push only, never for a back.
				router.history.push("/")
				await drain()

				return router.state.location.pathname
			}
		}
	}

	it("holds the page from the request until the recovery key is confirmed", async () => {
		const { settle, leave } = await submitCode()

		expect(hasUnloadHold()).toBe(true)
		expect(await leave()).toBe("/security")

		await act(async () => {
			settle.resolve(RECOVERY_KEY)
			await settle.promise
		})
		await drain()

		expect(screen.getByText(RECOVERY_KEY)).toBeDefined()
		expect(hasUnloadHold()).toBe(true)
		expect(await leave()).toBe("/security")

		clickInDialog(EN_AUTH.recoveryKeySavedConfirm)
		await drain()

		expect(hasUnloadHold()).toBe(false)
		expect(await leave()).toBe("/")
	})

	it("lets go of the page when the request fails", async () => {
		const { settle, leave } = await submitCode()

		await act(async () => {
			settle.reject({ species: "plain", message: "boom", label: "boom" })
			await settle.promise.catch(() => undefined)
		})
		await drain()

		expect(toastError).toHaveBeenCalledExactlyOnceWith("boom")
		expect(hasUnloadHold()).toBe(false)
		expect(await leave()).toBe("/")
	})
})

describe("two-factor authentication offline", () => {
	it("keeps the set-up action focusable and says why it is disabled, without opening the setup", async () => {
		renderRow(TwoFactorRow)
		await drain()

		act(() => {
			onlineManager.setOnline(false)
		})

		try {
			const setUp = screen.getByRole("button", { name: EN_SETTINGS.settingsTwoFactorSetUpAction })

			expect(setUp.getAttribute("aria-disabled")).toBe("true")
			expect(setUp.hasAttribute("disabled")).toBe(false)
			expect(setUp.getAttribute("title")).toBeNull()
			expect(document.getElementById(setUp.getAttribute("aria-describedby") ?? "")?.textContent).toBe(EN_COMMON.offlineActionDisabled)

			setUp.focus()
			expect(document.activeElement).toBe(setUp)
			fireEvent.click(setUp)
			fireEvent.keyDown(setUp, { key: "Enter" })
			expect(screen.queryByRole("dialog")).toBeNull()
		} finally {
			act(() => {
				onlineManager.setOnline(true)
			})
		}

		const online = screen.getByRole("button", { name: EN_SETTINGS.settingsTwoFactorSetUpAction })

		expect(online.getAttribute("aria-disabled")).toBeNull()
		expect(online.getAttribute("aria-describedby")).toBeNull()
	})
})

describe("changing the password", () => {
	it("announces the requirement from a live region that is there before the first character", async () => {
		render(createElement(ChangePasswordRow))
		fireEvent.click(screen.getByRole("button", { name: EN_AUTH.changePasswordTitle }))
		const password = await screen.findByLabelText(EN_AUTH.changePasswordNew)
		const region = screen.getByRole("dialog").querySelector("form [aria-live]")

		expect(region?.textContent).toBe("")

		fireEvent.change(password, { target: { value: "a" } })

		expect(region?.isConnected).toBe(true)
		expect(region?.textContent).toContain("Use at least 10 characters")
		expect(region?.contains(document.getElementById(password.getAttribute("aria-describedby") ?? ""))).toBe(true)
	})

	it("brings the master-keys reminders back without reading the account now", async () => {
		renderRow(() => createElement(ChangePasswordRow))
		await drain()

		fireEvent.click(screen.getByRole("button", { name: EN_AUTH.changePasswordTitle }))
		const dialog = await screen.findByRole("dialog")
		fireEvent.change(within(dialog).getByLabelText(EN_AUTH.changePasswordCurrent), { target: { value: "old password" } })
		fireEvent.change(within(dialog).getByLabelText(EN_AUTH.changePasswordNew), { target: { value: "Tr0ub4dor&3-horse-staple" } })
		fireEvent.change(within(dialog).getByLabelText(EN_AUTH.changePasswordConfirm), { target: { value: "Tr0ub4dor&3-horse-staple" } })
		fireEvent.click(within(dialog).getByRole("button", { name: EN_AUTH.changePasswordSubmit }))
		await drain()

		expect(changePassword).toHaveBeenCalledOnce()
		expect(cached()?.didExportMasterKeys).toBe(false)
		expect(queryClient.getQueryState(ACCOUNT_QUERY_KEY)?.isInvalidated).toBe(true)
		expect(getUserInfo).toHaveBeenCalledOnce()
	})

	it("gives the focus back to the field that submitted once a refusal enables it again", async () => {
		changePassword.mockRejectedValue({ species: "plain", message: "boom", label: "boom" })
		render(createElement(ChangePasswordRow))
		fireEvent.click(screen.getByRole("button", { name: EN_AUTH.changePasswordTitle }))
		const dialog = await screen.findByRole("dialog")
		const confirm = within(dialog).getByLabelText(EN_AUTH.changePasswordConfirm)
		fireEvent.change(within(dialog).getByLabelText(EN_AUTH.changePasswordCurrent), { target: { value: "wrong password" } })
		fireEvent.change(within(dialog).getByLabelText(EN_AUTH.changePasswordNew), { target: { value: "Tr0ub4dor&3-horse-staple" } })
		fireEvent.change(confirm, { target: { value: "Tr0ub4dor&3-horse-staple" } })
		confirm.focus()
		fireEvent.submit(confirm)
		// Browsers drop the focus to the page when the focused field is disabled; jsdom keeps it.
		expect(confirm.hasAttribute("disabled")).toBe(true)
		confirm.blur()

		await waitFor(() => {
			expect(toastError).toHaveBeenCalledExactlyOnceWith("boom")
		})
		expect(confirm.hasAttribute("disabled")).toBe(false)
		expect(document.activeElement).toBe(confirm)
	})
})

describe("useMasterKeysNotExported", () => {
	it("follows the held account's export flag, never reading for it", async () => {
		getUserInfo.mockImplementation(() => Promise.resolve({ ...ACCOUNT, didExportMasterKeys: false }))

		const { result } = renderHook(() => useMasterKeysNotExported(), { wrapper })

		expect(result.current).toBe(false)
		await drain()
		expect(result.current).toBe(true)
		expect(getUserInfo).toHaveBeenCalledOnce()
	})

	// The account is patched once per uploaded file: the rail entry must not re-render for each.
	it("does not re-render its subscriber for a storage patch", async () => {
		let renders = 0

		renderHook(
			() => {
				renders++

				return useMasterKeysNotExported()
			},
			{ wrapper }
		)
		await drain()

		const settled = renders

		act(() => {
			addAccountStorageUsed(5n)
			addAccountStorageUsed(5n)
		})
		await drain()

		expect(renders).toBe(settled)
	})
})
