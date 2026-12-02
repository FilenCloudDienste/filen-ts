// @vitest-environment happy-dom
import { vi, describe, it, expect, beforeEach, afterEach } from "vitest"
import { act, cleanup, render } from "@testing-library/react"
import { type Biometric } from "@/features/settings/biometric"

type GroupButton = {
	title: string
	subTitle?: string
	rightItem?: { type: string; value?: unknown; onValueChange?: (value: boolean) => Promise<void> | void }
}

const captured = vi.hoisted(() => ({
	groups: [] as GroupButton[][],
	loading: false
}))

const mocks = vi.hoisted(() => ({
	biometric: { enabled: false } as Biometric,
	setBiometric: vi.fn(),
	enableBiometric: vi.fn(async () => {}),
	query: { status: "pending", data: undefined } as { status: string; data: { hasHardware: boolean; isEnrolled: boolean } | undefined }
}))

vi.mock("@/lib/logger", async () => await import("@/tests/mocks/logger"))
vi.mock("react-i18next", async () => await import("@/tests/mocks/reactI18next"))
vi.mock("@/lib/secureStore", () => ({
	useSecureStore: (key: string) => (key === "biometric" ? [mocks.biometric, mocks.setBiometric] : [false, vi.fn()])
}))
vi.mock("@/queries/useLocalAuthentication.query", () => ({ default: () => mocks.query }))
vi.mock("@/features/settings/biometricButtons", () => ({ enableBiometric: mocks.enableBiometric }))
vi.mock("@/features/settings/fileProvider", () => ({ FILE_PROVIDER_ENABLED_SECURE_STORE_KEY: "fileProviderEnabled" }))
vi.mock("@/providers/actionSheet.provider", () => ({ actionSheet: { show: vi.fn() } }))
vi.mock("@/lib/router", () => ({ goBackIfPossible: vi.fn() }))
vi.mock("@/components/ui/settingsHeader", () => ({ default: () => null }))
vi.mock("@/components/ui/safeAreaView", () => ({ ScreenBody: ({ children }: { children: unknown }) => children }))
vi.mock("@/components/ui/settingsScrollView", () => ({ SettingsScrollView: ({ children }: { children: unknown }) => children }))
vi.mock("@/components/ui/settingsGroup", () => ({
	Group: ({ buttons }: { buttons: GroupButton[] }) => {
		captured.groups.push(buttons)

		return null
	}
}))
vi.mock("@/components/ui/loadingView", () => ({
	LoadingView: () => {
		captured.loading = true

		return null
	}
}))

import BiometricScreen from "@/features/settings/screens/biometric"

const ENABLED_LOCK: Biometric = {
	enabled: true,
	fallback: "1234",
	lockAfter: 0,
	lockedUntil: 0,
	lockedMultiplier: 1,
	pinOnly: true
}

function renderScreen(): GroupButton[] {
	captured.groups = []
	captured.loading = false
	render(<BiometricScreen />)

	return captured.groups.flat()
}

function row(buttons: GroupButton[], title: string): GroupButton | undefined {
	return buttons.find(button => button.title === title)
}

beforeEach(() => {
	vi.clearAllMocks()
	mocks.biometric = { enabled: false }
})

afterEach(() => {
	cleanup()
})

describe("biometric settings screen on a device without biometrics", () => {
	beforeEach(() => {
		mocks.query = { status: "success", data: { hasHardware: false, isEnrolled: false } }
	})

	it("offers the app lock instead of a 'not supported' dead end", () => {
		const buttons = renderScreen()
		const lockRow = row(buttons, "biometric_authentication")

		expect(lockRow?.rightItem?.type).toBe("switch")
		expect(lockRow?.subTitle).toBe("app_lock_passcode_only_description")
	})

	it("enables the lock through the regular enable flow", async () => {
		const lockRow = row(renderScreen(), "biometric_authentication")

		await act(async () => {
			await lockRow?.rightItem?.onValueChange?.(true)
		})

		expect(mocks.enableBiometric).toHaveBeenCalledOnce()
	})

	it("offers the lock when the hardware exists but nothing is enrolled", () => {
		mocks.query = { status: "success", data: { hasHardware: true, isEnrolled: false } }

		expect(row(renderScreen(), "biometric_authentication")?.rightItem?.type).toBe("switch")
	})

	it("hides the passcode-only toggle (it could not change anything) but keeps the lock timing", () => {
		mocks.biometric = ENABLED_LOCK
		const buttons = renderScreen()

		expect(row(buttons, "pin_only")).toBeUndefined()
		expect(row(buttons, "lock_app_after")).toBeDefined()
	})

	it("turns the lock off", async () => {
		mocks.biometric = ENABLED_LOCK
		const lockRow = row(renderScreen(), "biometric_authentication")

		await act(async () => {
			await lockRow?.rightItem?.onValueChange?.(false)
		})

		expect(mocks.setBiometric).toHaveBeenCalledWith({ enabled: false })
		expect(mocks.enableBiometric).not.toHaveBeenCalled()
	})

	it("still offers the lock when the capability check fails, claiming neither way about biometrics", () => {
		mocks.query = { status: "error", data: undefined }
		const lockRow = row(renderScreen(), "biometric_authentication")

		expect(lockRow?.rightItem?.type).toBe("switch")
		expect(lockRow?.subTitle).toBe("app_lock_biometrics_unknown_description")
	})

	it("keeps the passcode-only toggle reachable when the capability check fails", () => {
		mocks.query = { status: "error", data: undefined }
		mocks.biometric = ENABLED_LOCK

		expect(row(renderScreen(), "pin_only")?.rightItem?.type).toBe("switch")
	})
})

describe("biometric settings screen on a device with biometrics", () => {
	beforeEach(() => {
		mocks.query = { status: "success", data: { hasHardware: true, isEnrolled: true } }
	})

	it("enables the lock with biometrics", async () => {
		const lockRow = row(renderScreen(), "biometric_authentication")

		expect(lockRow?.subTitle).toBe("biometric_authentication_description")

		await act(async () => {
			await lockRow?.rightItem?.onValueChange?.(true)
		})

		expect(mocks.enableBiometric).toHaveBeenCalledOnce()
	})

	it("shows the passcode-only toggle once the lock is on", () => {
		mocks.biometric = { ...ENABLED_LOCK, pinOnly: false }

		expect(row(renderScreen(), "pin_only")?.rightItem?.type).toBe("switch")
	})
})

it("waits for the capability check before showing anything", () => {
	mocks.query = { status: "pending", data: undefined }

	expect(renderScreen()).toEqual([])
	expect(captured.loading).toBe(true)
})
