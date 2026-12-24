// @vitest-environment happy-dom
import { vi, describe, it, expect, beforeEach, afterEach } from "vitest"
import { act, cleanup, render } from "@testing-library/react"

type GroupButton = { title: string; onPress?: () => void }
type SheetButton = { title: string; onPress: () => Promise<void> }

const CURRENT_BUDGET_BYTES = 1024 * 1024 * 1024

const mocks = vi.hoisted(() => ({
	rows: [] as GroupButton[],
	setCacheBudget: vi.fn(async (_bytes: number) => {}),
	setEnabled: vi.fn(),
	showSheet: vi.fn((_options: { buttons: SheetButton[] }) => {}),
	alertError: vi.fn()
}))

vi.mock("@/lib/logger", async () => await import("@/tests/mocks/logger"))
vi.mock("react-i18next", async () => await import("@/tests/mocks/reactI18next"))
vi.mock("@/lib/secureStore", () => ({ default: { set: vi.fn() }, useSecureStore: () => [true, mocks.setEnabled] }))
vi.mock("@/features/settings/biometric", () => ({
	BIOMETRIC_SECURE_STORE_KEY: "biometric",
	useBiometric: () => [{ enabled: false }, vi.fn()]
}))
vi.mock("@/features/settings/fileProvider", () => ({
	FILE_PROVIDER_ENABLED_SECURE_STORE_KEY: "fileProviderEnabled",
	FileProviderNotEnabledError: class FileProviderNotEnabledError extends Error {},
	default: { setCacheBudget: mocks.setCacheBudget }
}))
vi.mock("@/features/settings/queries/useFileProviderCacheBudget.query", () => ({
	default: () => ({ data: CURRENT_BUDGET_BYTES }),
	invalidateFileProviderCacheBudgetQuery: vi.fn(async () => {})
}))
vi.mock("@/hooks/useDeviceDiskSpace", () => ({ default: () => 100 * CURRENT_BUDGET_BYTES }))
vi.mock("@/providers/actionSheet.provider", () => ({ actionSheet: { show: mocks.showSheet } }))
vi.mock("@/lib/alerts", () => ({ default: { error: mocks.alertError } }))
vi.mock("@/lib/prompts", () => ({ default: {} }))
vi.mock("@/lib/promptFlow", () => ({ confirmPrompt: vi.fn() }))
vi.mock("@/lib/router", () => ({ goBackIfPossible: vi.fn() }))
vi.mock("@/components/ui/text", () => ({ default: () => null }))
vi.mock("@/components/ui/settingsHeader", () => ({ default: () => null }))
vi.mock("@/components/ui/safeAreaView", () => ({ ScreenBody: ({ children }: { children: unknown }) => children }))
vi.mock("@/components/ui/settingsScrollView", () => ({ SettingsScrollView: ({ children }: { children: unknown }) => children }))
vi.mock("@/components/ui/settingsGroup", () => ({
	Group: ({ buttons }: { buttons: GroupButton[] }) => {
		mocks.rows = buttons

		return null
	}
}))

import FileProviderSettings from "@/features/settings/screens/fileProvider"
import { FileProviderNotEnabledError } from "@/features/settings/fileProvider"

async function pickAnotherCacheSize(): Promise<void> {
	render(<FileProviderSettings />)

	mocks.rows.find(row => row.title === "cache_size")?.onPress?.()

	const other = mocks.showSheet.mock.lastCall?.[0].buttons.find(button => !button.title.includes("(current)"))

	expect(other).toBeDefined()

	await act(async () => {
		await other?.onPress()
	})

	expect(mocks.setCacheBudget).toHaveBeenCalledOnce()
}

beforeEach(() => {
	vi.clearAllMocks()
	mocks.setCacheBudget.mockResolvedValue(undefined)
})

afterEach(() => {
	cleanup()
})

describe("file provider cache size", () => {
	it("stays quiet and shows the provider as off when it was turned off before the size could be saved", async () => {
		mocks.setCacheBudget.mockRejectedValue(new FileProviderNotEnabledError())

		await pickAnotherCacheSize()

		expect(mocks.alertError).not.toHaveBeenCalled()
		expect(mocks.setEnabled).toHaveBeenCalledWith(false)
	})

	it("reports any other failed save and leaves the switch on", async () => {
		const error = new Error("auth.json could not be read")

		mocks.setCacheBudget.mockRejectedValue(error)

		await pickAnotherCacheSize()

		expect(mocks.alertError).toHaveBeenCalledWith(error)
		expect(mocks.setEnabled).not.toHaveBeenCalled()
	})
})
