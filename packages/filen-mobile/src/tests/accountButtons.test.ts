import { vi, describe, it, expect, beforeEach } from "vitest"
vi.mock("@/lib/logger", async () => await import("@/tests/mocks/logger"))

const {
	mockMarkDirectorySizesStale,
	mockAccountQueryGet,
	mockAccountQueryPatch,
	mockInvalidateAfterDeleteAll,
	mockClearDotFilenDirectoryMemo
} = vi.hoisted(() => ({
	mockMarkDirectorySizesStale: vi.fn(),
	mockAccountQueryGet: vi.fn(),
	mockAccountQueryPatch: vi.fn(),
	mockInvalidateAfterDeleteAll: vi.fn(),
	mockClearDotFilenDirectoryMemo: vi.fn()
}))

vi.mock("@/lib/dotFilenDirectory", () => ({
	clearDotFilenDirectoryMemo: mockClearDotFilenDirectoryMemo
}))

vi.mock("@/features/drive/queries/useDirectorySize.query", () => ({
	markDirectorySizesStale: mockMarkDirectorySizesStale
}))

vi.mock("@/features/drive/queries/useDriveItems.query", () => ({
	driveItemsQueryInvalidateAfterDeleteAll: mockInvalidateAfterDeleteAll
}))

// --- hoisted mocks -----------------------------------------------------------

const {
	mockPromptsAlert,
	mockPromptsInput,
	mockAlertsError,
	mockAlertsNormal,
	mockGetSdkClients,
	mockAuthedSdkClient,
	mockRunWithLoading,
	mockRouterPush,
	mockOpenTrustedUrl,
	mockRefetch
} = vi.hoisted(() => {
	const mockAuthedSdkClient = {
		deleteAllVersions: vi.fn(),
		deleteAllItems: vi.fn(),
		deleteAccount: vi.fn(),
		changeEmail: vi.fn(),
		setVersioningEnabled: vi.fn(),
		setLoginAlertsEnabled: vi.fn(),
		disable2fa: vi.fn(),
		enable2faGetRecoveryKey: vi.fn(),
		setNickname: vi.fn()
	}

	const mockRefetch = vi.fn()

	return {
		mockPromptsAlert: vi.fn(),
		mockPromptsInput: vi.fn(),
		mockAlertsError: vi.fn(),
		mockAlertsNormal: vi.fn(),
		mockGetSdkClients: vi.fn().mockResolvedValue({ authedSdkClient: mockAuthedSdkClient }),
		mockAuthedSdkClient,
		mockRunWithLoading: vi.fn(),
		mockRouterPush: vi.fn(),
		mockOpenTrustedUrl: vi.fn(),
		mockRefetch
	}
})

vi.mock("@/lib/prompts", () => ({
	default: {
		alert: mockPromptsAlert,
		input: mockPromptsInput
	}
}))

vi.mock("@/lib/alerts", () => ({
	default: {
		error: mockAlertsError,
		normal: mockAlertsNormal
	}
}))

vi.mock("@/lib/auth", () => ({
	default: { getSdkClients: mockGetSdkClients }
}))

vi.mock("@/lib/i18n", async () => await import("@/tests/mocks/i18n"))

vi.mock("expo-router", () => ({
	router: { push: mockRouterPush }
}))

vi.mock("@/lib/openTrustedUrl", () => ({
	openTrustedUrl: mockOpenTrustedUrl
}))

vi.mock("@filen/shared", async () => ({
	...(await import("@/tests/mocks/filenShared")),
	formatBytes: (n: number) => `${n}B`
}))

vi.mock("@/lib/serializer", () => ({
	serializeRouteParam: vi.fn(x => JSON.stringify(x))
}))

vi.mock("@/components/ui/fullScreenLoadingModal", () => ({
	runWithLoading: mockRunWithLoading
}))

// shareTmpFile + writeTmpFile: not exercised in the branches we test, provide no-op stubs
vi.mock("@/lib/share", () => ({
	shareTmpFile: vi.fn()
}))

vi.mock("@/lib/tmp", () => ({
	writeTmpFile: vi.fn(async () => ({
		file: {
			uri: "file:///tmp/file.txt",
			name: "file.txt"
		},
		cleanup: vi.fn()
	}))
}))

vi.mock("@/lib/utils", () => ({
	convertBigInts: vi.fn(x => x)
}))

// settingsGroup.tsx imports native UI: mock it to avoid transform failures
vi.mock("@/components/ui/settingsGroup", () => ({}))
vi.mock("@/queries/useAccount.query", () => ({
	default: vi.fn(),
	accountQueryGet: mockAccountQueryGet,
	accountQueryPatch: mockAccountQueryPatch
}))
vi.mock("uniwind", () => ({
	useResolveClassNames: vi.fn(() => ({ color: "#ff0000" }))
}))

import {
	buildDangerZoneButtons,
	buildProfileButtons,
	buildAccountToggleButtons,
	buildTwoFactorButtons
} from "@/features/settings/accountButtons"
import useDriveClipboardStore from "@/features/drive/store/useDriveClipboard.store"
import type { DriveItem } from "@/types"
import { run } from "@/tests/mocks/filenShared"
import type { TFunction } from "i18next"

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const t = ((key: string) => key) as TFunction

const textRed500 = { color: "#ef4444" } as import("@/hooks/useResolveClassNames").ResolvedStyle

type AccountQuerySuccess = Parameters<typeof buildDangerZoneButtons>[0]["accountQuery"]

function makeAccountQuery(
	overrides: Partial<{
		versionedStorage: bigint
		storageUsed: bigint
		twoFactorEnabled: boolean
		versioningEnabled: boolean
		loginAlertsEnabled: boolean
		email: string
		nickName: string | undefined
		personal: unknown
	}> = {}
): AccountQuerySuccess {
	return {
		status: "success" as const,
		data: {
			versionedStorage: 1000n,
			storageUsed: 2000n,
			twoFactorEnabled: false,
			versioningEnabled: true,
			loginAlertsEnabled: true,
			email: "user@example.com",
			nickName: "user",
			personal: {},
			...overrides
		},
		refetch: mockRefetch
	} as unknown as AccountQuerySuccess
}

/** Confirm all prompts (never cancel). */
function alwaysConfirm() {
	mockPromptsAlert.mockResolvedValue({ cancelled: false })
}

/** Make runWithLoading actually execute its callback. */
function runWithLoadingPassthrough() {
	mockRunWithLoading.mockImplementation(run)
}

beforeEach(() => {
	vi.clearAllMocks()
	// sensible defaults
	mockPromptsAlert.mockResolvedValue({ cancelled: false })
	mockPromptsInput.mockResolvedValue({ cancelled: false, value: "" })
	mockRunWithLoading.mockResolvedValue({ success: true, data: undefined })
	mockOpenTrustedUrl.mockResolvedValue(undefined)
	mockRefetch.mockResolvedValue(undefined)
	mockAuthedSdkClient.deleteAllVersions.mockResolvedValue(undefined)
	mockAuthedSdkClient.deleteAllItems.mockResolvedValue(undefined)
	mockAuthedSdkClient.deleteAccount.mockResolvedValue(undefined)
	mockAuthedSdkClient.changeEmail.mockResolvedValue(undefined)
})

// ---------------------------------------------------------------------------
// buildDangerZoneButtons
// ---------------------------------------------------------------------------

describe("buildDangerZoneButtons", () => {
	it("returns exactly 3 buttons", () => {
		const buttons = buildDangerZoneButtons({
			t,
			accountQuery: makeAccountQuery(),
			textRed500
		})

		expect(buttons).toHaveLength(3)
	})

	it("all buttons require online", () => {
		const buttons = buildDangerZoneButtons({
			t,
			accountQuery: makeAccountQuery(),
			textRed500
		})

		for (const btn of buttons) {
			expect(btn.requiresOnline).toBe(true)
		}
	})

	describe("delete versioned files button — versionedStorage guard", () => {
		it("does NOT call prompts.alert when versionedStorage===0n", async () => {
			const accountQuery = makeAccountQuery({ versionedStorage: 0n })
			const buttons = buildDangerZoneButtons({
				t,
				accountQuery: accountQuery,
				textRed500
			})
			const btn = buttons[0]

			await btn?.onPress?.()

			expect(mockPromptsAlert).not.toHaveBeenCalled()
		})

		it("does NOT call prompts.alert when versionedStorage===0 (number coercion stays falsy)", async () => {
			// bigint 0n <= 0 is true in JS — the guard fires for 0n
			const accountQuery = makeAccountQuery({ versionedStorage: 0n })
			const buttons = buildDangerZoneButtons({
				t,
				accountQuery: accountQuery,
				textRed500
			})
			const btn = buttons[0]

			await btn?.onPress?.()

			expect(mockPromptsAlert).not.toHaveBeenCalled()
		})

		it("calls prompts.alert when versionedStorage > 0n and confirmed twice → calls deleteAllVersions", async () => {
			alwaysConfirm()
			runWithLoadingPassthrough()

			const accountQuery = makeAccountQuery({ versionedStorage: 1000n })
			const buttons = buildDangerZoneButtons({
				t,
				accountQuery: accountQuery,
				textRed500
			})
			const btn = buttons[0]

			await btn?.onPress?.()

			// Two confirmation dialogs
			expect(mockPromptsAlert).toHaveBeenCalledTimes(2)
			expect(mockAuthedSdkClient.deleteAllVersions).toHaveBeenCalledTimes(1)
		})

		it("aborts after first cancel without calling deleteAllVersions", async () => {
			mockPromptsAlert.mockResolvedValueOnce({ cancelled: true })
			runWithLoadingPassthrough()

			const accountQuery = makeAccountQuery({ versionedStorage: 1000n })
			const buttons = buildDangerZoneButtons({
				t,
				accountQuery: accountQuery,
				textRed500
			})
			const btn = buttons[0]

			await btn?.onPress?.()

			expect(mockAuthedSdkClient.deleteAllVersions).not.toHaveBeenCalled()
		})
	})

	describe("delete all files button", () => {
		it("still deletes at storageUsed===0n (directories and empty files count no bytes)", async () => {
			alwaysConfirm()
			runWithLoadingPassthrough()

			const accountQuery = makeAccountQuery({ storageUsed: 0n })
			const buttons = buildDangerZoneButtons({
				t,
				accountQuery: accountQuery,
				textRed500
			})
			const btn = buttons[1]

			await btn?.onPress?.()

			expect(mockPromptsAlert).toHaveBeenCalledTimes(2)
			expect(mockAuthedSdkClient.deleteAllItems).toHaveBeenCalledTimes(1)
		})

		it("calls deleteAllItems when storageUsed > 0n and confirmed twice", async () => {
			alwaysConfirm()
			runWithLoadingPassthrough()

			const accountQuery = makeAccountQuery({ storageUsed: 5000n })
			const buttons = buildDangerZoneButtons({
				t,
				accountQuery: accountQuery,
				textRed500
			})
			const btn = buttons[1]

			await btn?.onPress?.()

			expect(mockAuthedSdkClient.deleteAllItems).toHaveBeenCalledTimes(1)
			// Drive listings don't wait for the socket echo, which a down socket never delivers.
			expect(mockInvalidateAfterDeleteAll).toHaveBeenCalledTimes(1)
			expect(mockClearDotFilenDirectoryMemo).toHaveBeenCalledTimes(1)
		})

		it("empties the drive clipboard once the items are deleted, and only then", async () => {
			alwaysConfirm()
			runWithLoadingPassthrough()

			const entry = { mode: "copy" as const, items: [{ type: "file", data: { uuid: "a" } } as unknown as DriveItem] }
			const button = buildDangerZoneButtons({
				t,
				accountQuery: makeAccountQuery({ storageUsed: 5000n }),
				textRed500
			})[1]

			useDriveClipboardStore.getState().set(entry)
			mockAuthedSdkClient.deleteAllItems.mockRejectedValueOnce(new Error("offline"))

			await button?.onPress?.()

			expect(useDriveClipboardStore.getState().entry).toBe(entry)

			await button?.onPress?.()

			expect(useDriveClipboardStore.getState().entry).toBeNull()
		})
	})

	describe("request account deletion button — 2FA branch", () => {
		it("skips 2FA prompt when twoFactorEnabled===false and calls deleteAccount(undefined)", async () => {
			alwaysConfirm()
			runWithLoadingPassthrough()

			const accountQuery = makeAccountQuery({ twoFactorEnabled: false })
			const buttons = buildDangerZoneButtons({
				t,
				accountQuery: accountQuery,
				textRed500
			})
			const btn = buttons[2]

			await btn?.onPress?.()

			expect(mockPromptsInput).not.toHaveBeenCalled()
			expect(mockAuthedSdkClient.deleteAccount).toHaveBeenCalledTimes(1)
			expect(mockAuthedSdkClient.deleteAccount).toHaveBeenCalledWith(undefined)
		})

		it("shows 2FA input and forwards code when twoFactorEnabled===true", async () => {
			// Confirm the two alert prompts then provide 2FA code
			mockPromptsAlert.mockResolvedValueOnce({ cancelled: false }).mockResolvedValueOnce({ cancelled: false })
			mockPromptsInput.mockResolvedValueOnce({ cancelled: false, value: "123456" })
			runWithLoadingPassthrough()

			const accountQuery = makeAccountQuery({ twoFactorEnabled: true })
			const buttons = buildDangerZoneButtons({
				t,
				accountQuery: accountQuery,
				textRed500
			})
			const btn = buttons[2]

			await btn?.onPress?.()

			expect(mockPromptsInput).toHaveBeenCalledTimes(1)
			expect(mockAuthedSdkClient.deleteAccount).toHaveBeenCalledTimes(1)
			expect(mockAuthedSdkClient.deleteAccount).toHaveBeenCalledWith("123456")
		})

		it("aborts when 2FA prompt is cancelled", async () => {
			mockPromptsAlert.mockResolvedValueOnce({ cancelled: false }).mockResolvedValueOnce({ cancelled: false })
			mockPromptsInput.mockResolvedValueOnce({ cancelled: true })
			runWithLoadingPassthrough()

			const accountQuery = makeAccountQuery({ twoFactorEnabled: true })
			const buttons = buildDangerZoneButtons({
				t,
				accountQuery: accountQuery,
				textRed500
			})
			const btn = buttons[2]

			await btn?.onPress?.()

			expect(mockAuthedSdkClient.deleteAccount).not.toHaveBeenCalled()
		})

		it("aborts when 2FA code is empty string", async () => {
			mockPromptsAlert.mockResolvedValueOnce({ cancelled: false }).mockResolvedValueOnce({ cancelled: false })
			mockPromptsInput.mockResolvedValueOnce({ cancelled: false, value: "" })
			runWithLoadingPassthrough()

			const accountQuery = makeAccountQuery({ twoFactorEnabled: true })
			const buttons = buildDangerZoneButtons({
				t,
				accountQuery: accountQuery,
				textRed500
			})
			const btn = buttons[2]

			await btn?.onPress?.()

			expect(mockAuthedSdkClient.deleteAccount).not.toHaveBeenCalled()
		})
	})
})

// ---------------------------------------------------------------------------
// buildProfileButtons
// ---------------------------------------------------------------------------

describe("buildProfileButtons", () => {
	it("returns buttons array with expected items", () => {
		const buttons = buildProfileButtons({
			t,
			accountQuery: makeAccountQuery()
		})

		// At minimum the 5 known buttons
		expect(buttons.length).toBeGreaterThanOrEqual(5)
	})

	describe("change email — email mismatch guard", () => {
		it("calls alerts.error with email_addresses_do_not_match and does NOT call getSdkClients", async () => {
			// newEmail prompt
			mockPromptsInput
				.mockResolvedValueOnce({ cancelled: false, value: "new@example.com" })
				// confirmNewEmail prompt (different value)
				.mockResolvedValueOnce({ cancelled: false, value: "other@example.com" })

			const buttons = buildProfileButtons({
				t,
				accountQuery: makeAccountQuery()
			})
			const changeEmailBtn = buttons[0]

			await changeEmailBtn?.onPress?.()

			expect(mockAlertsError).toHaveBeenCalledTimes(1)
			expect(mockAlertsError).toHaveBeenCalledWith("email_addresses_do_not_match")
			expect(mockGetSdkClients).not.toHaveBeenCalled()
		})

		it("does NOT call alerts.error when emails match", async () => {
			mockPromptsInput
				.mockResolvedValueOnce({ cancelled: false, value: "new@example.com" })
				.mockResolvedValueOnce({ cancelled: false, value: "new@example.com" })
				// password prompt
				.mockResolvedValueOnce({ cancelled: false, value: "secret" })
			runWithLoadingPassthrough()

			const buttons = buildProfileButtons({
				t,
				accountQuery: makeAccountQuery()
			})
			const changeEmailBtn = buttons[0]

			await changeEmailBtn?.onPress?.()

			expect(mockAlertsError).not.toHaveBeenCalledWith("email_addresses_do_not_match")
		})
	})

	describe("change email — empty newEmail guard", () => {
		it("short-circuits without calling confirmEmail prompt when newEmail is empty after trim", async () => {
			mockPromptsInput.mockResolvedValueOnce({ cancelled: false, value: "   " })

			const buttons = buildProfileButtons({
				t,
				accountQuery: makeAccountQuery()
			})
			const changeEmailBtn = buttons[0]

			await changeEmailBtn?.onPress?.()

			// Only one input call (for the first email prompt)
			expect(mockPromptsInput).toHaveBeenCalledTimes(1)
			expect(mockGetSdkClients).not.toHaveBeenCalled()
		})
	})

	describe("change email — empty confirmNewEmail guard", () => {
		it("short-circuits without calling password prompt when confirmNewEmail is empty after trim", async () => {
			mockPromptsInput
				.mockResolvedValueOnce({ cancelled: false, value: "new@example.com" })
				.mockResolvedValueOnce({ cancelled: false, value: "   " })

			const buttons = buildProfileButtons({
				t,
				accountQuery: makeAccountQuery()
			})
			const changeEmailBtn = buttons[0]

			await changeEmailBtn?.onPress?.()

			// Two input calls (new email + confirm), then short-circuit before password
			expect(mockPromptsInput).toHaveBeenCalledTimes(2)
			expect(mockGetSdkClients).not.toHaveBeenCalled()
		})
	})

	describe("change email — empty password guard", () => {
		it("short-circuits without calling getSdkClients when password is empty", async () => {
			mockPromptsInput
				.mockResolvedValueOnce({ cancelled: false, value: "new@example.com" })
				.mockResolvedValueOnce({ cancelled: false, value: "new@example.com" })
				// empty password
				.mockResolvedValueOnce({ cancelled: false, value: "" })

			const buttons = buildProfileButtons({
				t,
				accountQuery: makeAccountQuery()
			})
			const changeEmailBtn = buttons[0]

			await changeEmailBtn?.onPress?.()

			expect(mockGetSdkClients).not.toHaveBeenCalled()
		})
	})

	describe("more account settings", () => {
		it("opens the web app account settings after confirmation", async () => {
			mockPromptsAlert.mockResolvedValueOnce({ cancelled: false })

			const buttons = buildProfileButtons({
				t,
				accountQuery: makeAccountQuery()
			})
			// "more_account_settings" is the last button (index 4)
			const moreBtn = buttons[4]

			await moreBtn?.onPress?.()

			expect(mockOpenTrustedUrl).toHaveBeenCalledTimes(1)
			expect(mockOpenTrustedUrl).toHaveBeenCalledWith("settings", "https://app.filen.io/#/settings/account")
		})

		it("does not open anything when the prompt is cancelled", async () => {
			mockPromptsAlert.mockResolvedValueOnce({ cancelled: true })

			const buttons = buildProfileButtons({
				t,
				accountQuery: makeAccountQuery()
			})
			const moreBtn = buttons[4]

			await moreBtn?.onPress?.()

			expect(mockOpenTrustedUrl).not.toHaveBeenCalled()
		})
	})
})

// ---------------------------------------------------------------------------
// buildAccountToggleButtons
// ---------------------------------------------------------------------------

describe("buildAccountToggleButtons", () => {
	it("returns exactly 2 buttons", () => {
		const buttons = buildAccountToggleButtons({
			t,
			accountQuery: makeAccountQuery()
		})

		expect(buttons).toHaveLength(2)
	})

	it("file-versioning switch value mirrors accountQuery.data.versioningEnabled (true)", () => {
		const buttons = buildAccountToggleButtons({
			t,
			accountQuery: makeAccountQuery({ versioningEnabled: true })
		})
		const btn = buttons[0]

		expect(btn?.rightItem).toBeDefined()
		expect(btn?.rightItem?.type).toBe("switch")

		if (btn?.rightItem?.type === "switch") {
			expect(btn.rightItem.value).toBe(true)
		}
	})

	it("file-versioning switch value mirrors accountQuery.data.versioningEnabled (false)", () => {
		const buttons = buildAccountToggleButtons({
			t,
			accountQuery: makeAccountQuery({ versioningEnabled: false })
		})
		const btn = buttons[0]

		if (btn?.rightItem?.type === "switch") {
			expect(btn.rightItem.value).toBe(false)
		}
	})

	it("login-alerts switch value mirrors accountQuery.data.loginAlertsEnabled (true)", () => {
		const buttons = buildAccountToggleButtons({
			t,
			accountQuery: makeAccountQuery({ loginAlertsEnabled: true })
		})
		const btn = buttons[1]

		if (btn?.rightItem?.type === "switch") {
			expect(btn.rightItem.value).toBe(true)
		}
	})

	it("login-alerts switch value mirrors accountQuery.data.loginAlertsEnabled (false)", () => {
		const buttons = buildAccountToggleButtons({
			t,
			accountQuery: makeAccountQuery({ loginAlertsEnabled: false })
		})
		const btn = buttons[1]

		if (btn?.rightItem?.type === "switch") {
			expect(btn.rightItem.value).toBe(false)
		}
	})

	it("both buttons require online", () => {
		const buttons = buildAccountToggleButtons({
			t,
			accountQuery: makeAccountQuery()
		})

		for (const btn of buttons) {
			expect(btn.requiresOnline).toBe(true)
		}
	})
})

// ---------------------------------------------------------------------------
// buildTwoFactorButtons
// ---------------------------------------------------------------------------

describe("buildTwoFactorButtons", () => {
	it("returns exactly 1 button", () => {
		const buttons = buildTwoFactorButtons({
			t,
			accountQuery: makeAccountQuery()
		})

		expect(buttons).toHaveLength(1)
	})

	it("2FA switch requires online", () => {
		const buttons = buildTwoFactorButtons({
			t,
			accountQuery: makeAccountQuery()
		})

		expect(buttons[0]?.requiresOnline).toBe(true)
	})

	it("switch value mirrors accountQuery.data.twoFactorEnabled (false)", () => {
		const buttons = buildTwoFactorButtons({
			t,
			accountQuery: makeAccountQuery({ twoFactorEnabled: false })
		})
		const btn = buttons[0]

		if (btn?.rightItem?.type === "switch") {
			expect(btn.rightItem.value).toBe(false)
		}
	})

	it("switch value mirrors accountQuery.data.twoFactorEnabled (true)", () => {
		const buttons = buildTwoFactorButtons({
			t,
			accountQuery: makeAccountQuery({ twoFactorEnabled: true })
		})
		const btn = buttons[0]

		if (btn?.rightItem?.type === "switch") {
			expect(btn.rightItem.value).toBe(true)
		}
	})

	describe("disable flow (twoFactorEnabled===true)", () => {
		it("calls disable2fa with the provided code", async () => {
			// Confirm the disable alert, then provide 2FA code via input
			mockPromptsAlert.mockResolvedValueOnce({ cancelled: false })
			mockPromptsInput.mockResolvedValueOnce({ cancelled: false, value: "654321" })
			runWithLoadingPassthrough()

			const accountQuery = makeAccountQuery({ twoFactorEnabled: true })
			const buttons = buildTwoFactorButtons({
				t,
				accountQuery: accountQuery
			})
			const btn = buttons[0]

			if (btn?.rightItem?.type === "switch") {
				await btn.rightItem.onValueChange(false)
			}

			expect(mockAuthedSdkClient.disable2fa).toHaveBeenCalledTimes(1)
			expect(mockAuthedSdkClient.disable2fa).toHaveBeenCalledWith("654321")
		})

		it("aborts disable when 2FA prompt is cancelled", async () => {
			mockPromptsAlert.mockResolvedValueOnce({ cancelled: false })
			mockPromptsInput.mockResolvedValueOnce({ cancelled: true })
			runWithLoadingPassthrough()

			const accountQuery = makeAccountQuery({ twoFactorEnabled: true })
			const buttons = buildTwoFactorButtons({
				t,
				accountQuery: accountQuery
			})
			const btn = buttons[0]

			if (btn?.rightItem?.type === "switch") {
				await btn.rightItem.onValueChange(false)
			}

			expect(mockAuthedSdkClient.disable2fa).not.toHaveBeenCalled()
		})

		it("aborts disable when confirm alert is cancelled", async () => {
			mockPromptsAlert.mockResolvedValueOnce({ cancelled: true })
			runWithLoadingPassthrough()

			const accountQuery = makeAccountQuery({ twoFactorEnabled: true })
			const buttons = buildTwoFactorButtons({
				t,
				accountQuery: accountQuery
			})
			const btn = buttons[0]

			if (btn?.rightItem?.type === "switch") {
				await btn.rightItem.onValueChange(false)
			}

			expect(mockAuthedSdkClient.disable2fa).not.toHaveBeenCalled()
		})
	})

	describe("enable flow (twoFactorEnabled===false)", () => {
		it("calls enable2faGetRecoveryKey with the provided code", async () => {
			mockPromptsInput.mockResolvedValueOnce({ cancelled: false, value: "123456" })
			mockAuthedSdkClient.enable2faGetRecoveryKey.mockResolvedValueOnce("recovery-key-abc")
			runWithLoadingPassthrough()

			const accountQuery = makeAccountQuery({ twoFactorEnabled: false })
			const buttons = buildTwoFactorButtons({
				t,
				accountQuery: accountQuery
			})
			const btn = buttons[0]

			if (btn?.rightItem?.type === "switch") {
				await btn.rightItem.onValueChange(true)
			}

			expect(mockAuthedSdkClient.enable2faGetRecoveryKey).toHaveBeenCalledTimes(1)
			expect(mockAuthedSdkClient.enable2faGetRecoveryKey).toHaveBeenCalledWith("123456")
		})

		it("aborts enable when 2FA code prompt is cancelled", async () => {
			mockPromptsInput.mockResolvedValueOnce({ cancelled: true })
			runWithLoadingPassthrough()

			const accountQuery = makeAccountQuery({ twoFactorEnabled: false })
			const buttons = buildTwoFactorButtons({
				t,
				accountQuery: accountQuery
			})
			const btn = buttons[0]

			if (btn?.rightItem?.type === "switch") {
				await btn.rightItem.onValueChange(true)
			}

			expect(mockAuthedSdkClient.enable2faGetRecoveryKey).not.toHaveBeenCalled()
		})

		it("aborts enable when 2FA code is empty string", async () => {
			mockPromptsInput.mockResolvedValueOnce({ cancelled: false, value: "" })
			runWithLoadingPassthrough()

			const accountQuery = makeAccountQuery({ twoFactorEnabled: false })
			const buttons = buildTwoFactorButtons({
				t,
				accountQuery: accountQuery
			})
			const btn = buttons[0]

			if (btn?.rightItem?.type === "switch") {
				await btn.rightItem.onValueChange(true)
			}

			expect(mockAuthedSdkClient.enable2faGetRecoveryKey).not.toHaveBeenCalled()
		})
	})
})

// ---------------------------------------------------------------------------
// Account writes patch the field they set instead of rereading the whole account
// ---------------------------------------------------------------------------

describe("account writes — patch vs reread", () => {
	beforeEach(() => {
		runWithLoadingPassthrough()
	})

	async function flipSwitch(buttons: ReturnType<typeof buildAccountToggleButtons>, index: number, value: boolean) {
		const btn = buttons[index]

		if (btn?.rightItem?.type === "switch") {
			await btn.rightItem.onValueChange(value)
		}
	}

	it("file versioning: patches the value it sent, no reread", async () => {
		await flipSwitch(
			buildAccountToggleButtons({ t, accountQuery: makeAccountQuery({ versioningEnabled: true }) }),
			0,
			false
		)

		expect(mockAuthedSdkClient.setVersioningEnabled).toHaveBeenCalledWith(false)
		expect(mockAccountQueryPatch).toHaveBeenCalledWith({ versioningEnabled: false })
		expect(mockRefetch).not.toHaveBeenCalled()
	})

	it("login alerts: patches the value it sent, no reread", async () => {
		await flipSwitch(
			buildAccountToggleButtons({ t, accountQuery: makeAccountQuery({ loginAlertsEnabled: false }) }),
			1,
			true
		)

		expect(mockAuthedSdkClient.setLoginAlertsEnabled).toHaveBeenCalledWith(true)
		expect(mockAccountQueryPatch).toHaveBeenCalledWith({ loginAlertsEnabled: true })
		expect(mockRefetch).not.toHaveBeenCalled()
	})

	it("a failed write patches nothing", async () => {
		mockAuthedSdkClient.setVersioningEnabled.mockRejectedValueOnce(new Error("boom"))

		await flipSwitch(
			buildAccountToggleButtons({ t, accountQuery: makeAccountQuery({ versioningEnabled: true }) }),
			0,
			false
		)

		expect(mockAccountQueryPatch).not.toHaveBeenCalled()
		expect(mockAlertsError).toHaveBeenCalledTimes(1)
	})

	it("nickname: patches the trimmed name it sent, no reread", async () => {
		mockPromptsInput.mockResolvedValueOnce({ cancelled: false, value: "  new name  " })

		const buttons = buildProfileButtons({ t, accountQuery: makeAccountQuery() })
		const nicknameBtn = buttons.find(b => b.title === "change_nickname")

		await nicknameBtn?.onPress?.()

		expect(mockAuthedSdkClient.setNickname).toHaveBeenCalledWith("new name")
		expect(mockAccountQueryPatch).toHaveBeenCalledWith({ nickName: "new name" })
		expect(mockRefetch).not.toHaveBeenCalled()
	})

	it("nickname: refuses one the server would reject, sending nothing", async () => {
		mockPromptsInput.mockResolvedValueOnce({ cancelled: false, value: "jane.doe" })

		await buildProfileButtons({ t, accountQuery: makeAccountQuery() })
			.find(b => b.title === "change_nickname")
			?.onPress?.()

		expect(mockAlertsError).toHaveBeenCalledExactlyOnceWith(t("nickname_invalid"))
		expect(mockAuthedSdkClient.setNickname).not.toHaveBeenCalled()
		expect(mockAccountQueryPatch).not.toHaveBeenCalled()
	})

	it("nickname: an empty one clears it, patched out rather than stored as empty", async () => {
		mockPromptsInput.mockResolvedValueOnce({ cancelled: false, value: "   " })

		await buildProfileButtons({ t, accountQuery: makeAccountQuery() })
			.find(b => b.title === "change_nickname")
			?.onPress?.()

		expect(mockAuthedSdkClient.setNickname).toHaveBeenCalledWith(undefined)
		expect(mockAccountQueryPatch).toHaveBeenCalledWith({ nickName: undefined })
	})

	it("nickname: the prompt opens with the current one, and saving it unchanged sends nothing", async () => {
		// Predates the current rule, so validating it would show an error.
		const nickName = "jane.doe"

		mockPromptsInput.mockResolvedValueOnce({ cancelled: false, value: nickName })

		await buildProfileButtons({ t, accountQuery: makeAccountQuery({ nickName }) })
			.find(b => b.title === "change_nickname")
			?.onPress?.()

		expect(mockPromptsInput).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ defaultValue: nickName }))
		expect(mockAlertsError).not.toHaveBeenCalled()
		expect(mockAuthedSdkClient.setNickname).not.toHaveBeenCalled()
		expect(mockAccountQueryPatch).not.toHaveBeenCalled()
	})

	it("nickname: an empty save with none set sends nothing", async () => {
		mockPromptsInput.mockResolvedValueOnce({ cancelled: false, value: "" })

		await buildProfileButtons({ t, accountQuery: makeAccountQuery({ nickName: undefined }) })
			.find(b => b.title === "change_nickname")
			?.onPress?.()

		expect(mockAuthedSdkClient.setNickname).not.toHaveBeenCalled()
	})

	it("enabling 2FA patches it on and withholds the key like getUserInfo does, no reread", async () => {
		mockPromptsInput.mockResolvedValueOnce({ cancelled: false, value: "123456" })
		mockAuthedSdkClient.enable2faGetRecoveryKey.mockResolvedValueOnce("recovery-key")

		const buttons = buildTwoFactorButtons({ t, accountQuery: makeAccountQuery({ twoFactorEnabled: false }) })

		if (buttons[0]?.rightItem?.type === "switch") {
			await buttons[0].rightItem.onValueChange(true)
		}

		expect(mockAccountQueryPatch).toHaveBeenCalledWith({ twoFactorEnabled: true, twoFactorKey: undefined })
		expect(mockRefetch).not.toHaveBeenCalled()
	})

	it("disabling 2FA patches it off, then rereads (the next setup key only comes from the server)", async () => {
		mockPromptsAlert.mockResolvedValueOnce({ cancelled: false })
		mockPromptsInput.mockResolvedValueOnce({ cancelled: false, value: "654321" })

		const buttons = buildTwoFactorButtons({ t, accountQuery: makeAccountQuery({ twoFactorEnabled: true }) })

		if (buttons[0]?.rightItem?.type === "switch") {
			await buttons[0].rightItem.onValueChange(false)
		}

		// The reread never throws and keeps the old row when it fails, so the switch depends on the patch.
		expect(mockAccountQueryPatch).toHaveBeenCalledExactlyOnceWith({ twoFactorEnabled: false })
		expect(mockRefetch).toHaveBeenCalledTimes(1)
		expect(mockAccountQueryPatch).toHaveBeenCalledBefore(mockRefetch)
	})

	it("a refused 2FA disable patches nothing", async () => {
		mockPromptsInput.mockResolvedValueOnce({ cancelled: false, value: "654321" })
		mockAuthedSdkClient.disable2fa.mockRejectedValueOnce(new Error("wrong code"))

		const buttons = buildTwoFactorButtons({ t, accountQuery: makeAccountQuery({ twoFactorEnabled: true }) })

		if (buttons[0]?.rightItem?.type === "switch") {
			await buttons[0].rightItem.onValueChange(false)
		}

		expect(mockAccountQueryPatch).not.toHaveBeenCalled()
		expect(mockAlertsError).toHaveBeenCalledTimes(1)
	})

	it("requesting account deletion neither rereads nor patches (it only sends an email)", async () => {
		alwaysConfirm()

		const buttons = buildDangerZoneButtons({
			t,
			accountQuery: makeAccountQuery({ twoFactorEnabled: false }),
			textRed500
		})

		await buttons[2]?.onPress?.()

		expect(mockAuthedSdkClient.deleteAccount).toHaveBeenCalledTimes(1)
		expect(mockRefetch).not.toHaveBeenCalled()
		expect(mockAccountQueryPatch).not.toHaveBeenCalled()
	})

	// The server only records a pending change and mails a link: nothing local changes until it is clicked.
	it("changing email says where the confirmation went, without a reread or a patch", async () => {
		mockPromptsInput
			.mockResolvedValueOnce({ cancelled: false, value: "new@example.com" })
			.mockResolvedValueOnce({ cancelled: false, value: "new@example.com" })
			.mockResolvedValueOnce({ cancelled: false, value: "secret" })

		await buildProfileButtons({ t, accountQuery: makeAccountQuery() })[0]?.onPress?.()

		expect(mockAuthedSdkClient.changeEmail).toHaveBeenCalledWith("secret", "new@example.com")
		expect(mockAlertsNormal).toHaveBeenCalledExactlyOnceWith(t("change_email_confirmation_sent", { email: "new@example.com" }))
		expect(mockRefetch).not.toHaveBeenCalled()
		expect(mockAccountQueryPatch).not.toHaveBeenCalled()
	})

	// The server only queues the deletion and serves cached figures for a while: a reread would show the old ones.
	it.each([
		{ cached: { versionedStorage: 30n, storageUsed: 100n }, storageUsed: 70n },
		{ cached: { versionedStorage: 30n, storageUsed: 10n }, storageUsed: 0n }
	])("deleting all versions takes their bytes off the cached account, no reread: $storageUsed", async ({ cached, storageUsed }) => {
		alwaysConfirm()
		mockAccountQueryGet.mockReturnValue(cached)

		// The rendered figures are older than the cached ones.
		await buildDangerZoneButtons({
			t,
			accountQuery: makeAccountQuery({ versionedStorage: 10n, storageUsed: 50n }),
			textRed500
		})[0]?.onPress?.()

		expect(mockAccountQueryPatch).toHaveBeenCalledExactlyOnceWith({ versionedFiles: 0n, versionedStorage: 0n, storageUsed })
		expect(mockMarkDirectorySizesStale).toHaveBeenCalledTimes(1)
		expect(mockAlertsNormal).toHaveBeenCalledExactlyOnceWith("delete_versioned_files_started")
		expect(mockRefetch).not.toHaveBeenCalled()
	})

	it("deleting all items patches every storage figure to zero, no reread", async () => {
		alwaysConfirm()

		await buildDangerZoneButtons({ t, accountQuery: makeAccountQuery(), textRed500 })[1]?.onPress?.()

		expect(mockAccountQueryPatch).toHaveBeenCalledExactlyOnceWith({ versionedFiles: 0n, versionedStorage: 0n, storageUsed: 0n })
		expect(mockMarkDirectorySizesStale).toHaveBeenCalledTimes(1)
		expect(mockAlertsNormal).toHaveBeenCalledExactlyOnceWith("delete_all_files_and_directories_started")
		expect(mockRefetch).not.toHaveBeenCalled()
	})

	it.each([
		["versions", 0, mockAuthedSdkClient.deleteAllVersions],
		["items", 1, mockAuthedSdkClient.deleteAllItems]
	] as const)("a failed delete of all %s patches nothing and reports only the error", async (_, index, sdkCall) => {
		alwaysConfirm()
		sdkCall.mockRejectedValueOnce(new Error("boom"))

		await buildDangerZoneButtons({ t, accountQuery: makeAccountQuery(), textRed500 })[index]?.onPress?.()

		expect(mockAccountQueryPatch).not.toHaveBeenCalled()
		expect(mockAlertsNormal).not.toHaveBeenCalled()
		expect(mockAlertsError).toHaveBeenCalledTimes(1)
	})
})
