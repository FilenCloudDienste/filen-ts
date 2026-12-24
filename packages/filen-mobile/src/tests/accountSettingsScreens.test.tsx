// @vitest-environment happy-dom
import { vi, describe, it, expect, beforeEach, afterEach } from "vitest"
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import { type ReactNode } from "react"

type GroupButton = { title: string; requiresOnline?: boolean; onPress?: () => Promise<void> | void }

type AccountQueryState = {
	status: "pending" | "error" | "success"
	data: { email: string; didExportMasterKeys: boolean; twoFactorEnabled: boolean; twoFactorKey?: string } | undefined
	refetch: () => Promise<void>
}

const captured = vi.hoisted(() => ({
	buttons: [] as GroupButton[]
}))

const mocks = vi.hoisted(() => ({
	query: { status: "pending", data: undefined, refetch: vi.fn() } as AccountQueryState,
	accountQueryPatch: vi.fn(),
	changePassword: vi.fn(async (_params: { currentPassword: string; newPassword: string }) => {}),
	inputPrompt: vi.fn(async (..._args: unknown[]): Promise<string | null> => null),
	copyToClipboard: vi.fn(async (..._args: unknown[]) => {})
}))

vi.mock("@/lib/logger", async () => await import("@/tests/mocks/logger"))
vi.mock("react-i18next", async () => await import("@/tests/mocks/reactI18next"))
vi.mock("@/lib/alerts", async () => await import("@/tests/mocks/alerts"))
vi.mock("@/components/ui/fullScreenLoadingModal", async () => await import("@/tests/mocks/fullScreenLoadingModal"))
vi.mock("@/queries/useAccount.query", () => ({ default: () => mocks.query, accountQueryPatch: mocks.accountQueryPatch }))
vi.mock("@/lib/auth", () => ({ default: { changePassword: mocks.changePassword, getSdkClients: vi.fn() } }))
vi.mock("@/lib/promptFlow", () => ({ inputPrompt: mocks.inputPrompt, confirmPrompt: vi.fn(async () => false) }))
vi.mock("@/lib/clipboard", () => ({ copyToClipboard: mocks.copyToClipboard }))
vi.mock("@/lib/tmp", () => ({ writeTmpFile: vi.fn() }))
vi.mock("@/lib/share", () => ({ shareTmpFile: vi.fn() }))
vi.mock("@/lib/router", () => ({ goBackIfPossible: vi.fn() }))
vi.mock("@/lib/systemPresentation", () => ({ withSystemPresentation: vi.fn() }))
vi.mock("expo-image-picker", () => ({}))
vi.mock("@/hooks/useMediaPermissions", () => ({ hasAllNeededMediaPermissions: vi.fn() }))
vi.mock("@/hooks/useIsOnline", () => ({ default: () => false }))
vi.mock("@/hooks/useDismissStack", () => ({ default: () => vi.fn() }))
vi.mock("@/hooks/useResolveClassNames", () => ({ useResolveClassNames: () => ({ color: "red" }) }))
vi.mock("@/features/settings/privacyScreen", () => ({ usePrivacyScreenEnabled: () => [false, vi.fn()] }))
vi.mock("@/features/settings/avatarUpload", () => ({ prepareAvatarFileForUpload: vi.fn() }))
vi.mock("@/features/settings/accountButtons", () => ({
	buildDangerZoneButtons: () => [],
	buildProfileButtons: () => [],
	buildAccountToggleButtons: () => [],
	buildLogoutButtons: () => [{ title: "logout" }],
	buildTwoFactorButtons: () => [{ title: "two_factor_authentication" }]
}))
vi.mock("@expo/vector-icons/Ionicons", () => ({ default: () => null }))
vi.mock("@/components/ui/avatar", () => ({ default: () => null }))
vi.mock("@/components/ui/pressables", () => ({ PressableScale: ({ children }: { children?: ReactNode }) => children }))
vi.mock("@/components/ui/view", () => ({ default: ({ children }: { children?: ReactNode }) => children }))
vi.mock("@/components/ui/text", () => ({ default: ({ children }: { children?: ReactNode }) => children }))
vi.mock("@/components/ui/button", () => ({
	default: ({ children, onPress }: { children?: ReactNode; onPress?: () => void }) => <button onClick={onPress}>{children}</button>
}))
vi.mock("@/components/ui/settingsHeader", () => ({ default: () => null }))
vi.mock("@/components/ui/safeAreaView", () => ({ ScreenBody: ({ children }: { children?: ReactNode }) => children }))
vi.mock("@/components/ui/settingsScrollView", () => ({ SettingsScrollView: ({ children }: { children?: ReactNode }) => children }))
vi.mock("@/components/ui/settingsGroup", () => ({
	Group: ({ buttons }: { buttons: GroupButton[] }) => {
		captured.buttons.push(...buttons)

		return null
	}
}))
vi.mock("@/components/ui/loadingView", () => ({ LoadingView: () => <div data-testid="loading" /> }))
vi.mock("@/components/ui/listEmpty", () => ({
	LoadErrorEmpty: ({ onRetry }: { onRetry: () => void }) => <button data-testid="load-error" onClick={onRetry} />
}))
vi.mock("react-qr-code", () => ({ default: ({ value }: { value: string }) => <div data-testid="qr">{value}</div> }))

import Account from "@/features/settings/screens/account"
import Security from "@/features/settings/screens/security"
import TwoFactor from "@/features/settings/screens/twoFactor"
import alerts from "@/lib/alerts"

const ACCOUNT = {
	email: "user+test@example.com",
	didExportMasterKeys: true,
	twoFactorEnabled: false,
	twoFactorKey: "JBSWY3DPEHPK3PXP"
}

const STRONG_PASSWORD = "Correct-Horse-7"

function row(title: string): GroupButton | undefined {
	return captured.buttons.find(button => button.title === title)
}

// Answers the prompts in order, then presses the change-password row.
async function changePassword(...answers: (string | null)[]): Promise<void> {
	for (const answer of answers) {
		mocks.inputPrompt.mockResolvedValueOnce(answer)
	}

	render(<Security />)

	await act(async () => {
		await row("change_password")?.onPress?.()
	})
}

beforeEach(() => {
	vi.clearAllMocks()
	mocks.inputPrompt.mockReset().mockResolvedValue(null)
	captured.buttons = []
	mocks.query = { status: "success", data: ACCOUNT, refetch: vi.fn(async () => {}) }
})

afterEach(() => {
	cleanup()
})

describe.each([
	{ name: "Account", Screen: Account, rowTitle: "logout" },
	{ name: "Security", Screen: Security, rowTitle: "biometric_authentication" },
	{ name: "TwoFactor", Screen: TwoFactor, rowTitle: "two_factor_authentication" }
])("$name screen", ({ Screen, rowTitle }) => {
	it("keeps showing the cached account when a refetch failed", () => {
		mocks.query.status = "error"

		render(<Screen />)

		expect(row(rowTitle)).toBeDefined()
		expect(screen.queryByTestId("load-error")).toBeNull()
	})

	it("offers a retry when the read failed with nothing cached", () => {
		mocks.query.status = "error"
		mocks.query.data = undefined

		render(<Screen />)
		fireEvent.click(screen.getByTestId("load-error"))

		expect(mocks.query.refetch).toHaveBeenCalledOnce()
		expect(captured.buttons).toEqual([])
	})

	it("waits for the first read", () => {
		mocks.query.status = "pending"
		mocks.query.data = undefined

		render(<Screen />)

		expect(screen.getByTestId("loading")).toBeDefined()
		expect(captured.buttons).toEqual([])
	})
})

describe("Security change password", () => {
	it("refuses a weak new password before asking to confirm it", async () => {
		await changePassword("a", "a", "current")

		expect(alerts.error).toHaveBeenCalledWith("password_too_weak_to_register")
		expect(mocks.inputPrompt).toHaveBeenCalledOnce()
		expect(mocks.changePassword).not.toHaveBeenCalled()
	})

	it("accepts a weak current password and marks the master keys as not exported", async () => {
		await changePassword(STRONG_PASSWORD, STRONG_PASSWORD, "a")

		expect(mocks.changePassword).toHaveBeenCalledWith({ currentPassword: "a", newPassword: STRONG_PASSWORD })
		expect(mocks.accountQueryPatch).toHaveBeenCalledExactlyOnceWith({ didExportMasterKeys: false })
		expect(alerts.normal).toHaveBeenCalledWith("password_changed_successfully")
	})

	it("leaves the export flag alone when the change fails", async () => {
		mocks.changePassword.mockRejectedValueOnce(new Error("wrong password"))

		await changePassword(STRONG_PASSWORD, STRONG_PASSWORD, "current")

		expect(alerts.error).toHaveBeenCalledOnce()
		expect(mocks.accountQueryPatch).not.toHaveBeenCalled()
	})
})

it("disables the master key export while offline", () => {
	render(<Security />)

	expect(row("export_master_keys")?.requiresOnline).toBe(true)
})

describe("TwoFactor setup key", () => {
	it("encodes an otpauth URI in the QR code", () => {
		render(<TwoFactor />)

		expect(screen.getByTestId("qr").textContent).toBe("otpauth://totp/Filen%3Auser%2Btest%40example.com?secret=JBSWY3DPEHPK3PXP")
	})

	it("copies the bare secret", async () => {
		render(<TwoFactor />)

		await act(async () => {
			fireEvent.click(screen.getByText("copy_secret"))
		})

		expect(mocks.copyToClipboard.mock.calls[0]?.[0]).toBe("JBSWY3DPEHPK3PXP")
	})
})
