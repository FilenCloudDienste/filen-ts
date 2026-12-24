// @vitest-environment happy-dom
import { vi, describe, it, expect, beforeEach, afterEach } from "vitest"
import { act, cleanup, render } from "@testing-library/react"
import { type ReactNode } from "react"

type GroupButton = { title: string; onPress?: () => void }

const captured = vi.hoisted(() => ({
	buttons: [] as GroupButton[],
	calls: [] as string[]
}))

const mocks = vi.hoisted(() => ({
	confirmed: true
}))

vi.mock("@/lib/logger", async () => await import("@/tests/mocks/logger"))
vi.mock("react-i18next", async () => await import("@/tests/mocks/reactI18next"))
vi.mock("@/lib/i18n", async () => await import("@/tests/mocks/i18n"))
vi.mock("@/lib/alerts", async () => await import("@/tests/mocks/alerts"))
vi.mock("@/components/ui/fullScreenLoadingModal", async () => await import("@/tests/mocks/fullScreenLoadingModal"))
vi.mock("@/features/offline/offline", () => ({
	default: {
		clearAll: vi.fn(async () => {
			captured.calls.push("offline.clearAll")
		})
	}
}))
vi.mock("@/features/offline/offlineSync", () => ({
	default: {
		cancel: vi.fn(() => {
			captured.calls.push("offlineSync.cancel")
		})
	}
}))
vi.mock("@/lib/promptFlow", () => ({ confirmPrompt: vi.fn(async () => mocks.confirmed), inputPrompt: vi.fn(async () => null) }))
vi.mock("@/lib/prompts", () => ({ default: {} }))
vi.mock("@/lib/auth", () => ({ default: {} }))
vi.mock("@/lib/thumbnails", () => ({ default: {} }))
vi.mock("@/lib/fileCache", () => ({ default: {} }))
vi.mock("@/lib/rawPreviewCache", () => ({ default: {} }))
vi.mock("@/lib/sandboxCache", () => ({ default: {} }))
vi.mock("@/lib/imageConversion", () => ({ CONVERT_HEIC_TO_JPG_ENABLED_SECURE_STORE_KEY: "heic", DEFAULT_CONVERT_HEIC_TO_JPG_ENABLED: false }))
vi.mock("@/lib/tmp", () => ({ sweepTmpDir: vi.fn() }))
vi.mock("@/lib/fsUtils", () => ({ sweepStrayDownloadFiles: vi.fn() }))
vi.mock("@/lib/share", () => ({ shareTmpFile: vi.fn() }))
vi.mock("@/lib/secureStore", () => ({ useSecureStore: (_key: string, initial: unknown) => [initial, vi.fn()] }))
vi.mock("@/hooks/useDismissStack", () => ({ default: () => vi.fn() }))
vi.mock("@/features/audio/audioCache", () => ({ default: {} }))
vi.mock("@/features/settings/diagnostics", () => ({ default: {} }))
vi.mock("@/features/settings/queries/useCacheSizes.query", () => ({
	default: () => ({ data: undefined }),
	invalidateCacheSizesQuery: vi.fn(async () => {})
}))
vi.mock("@/features/settings/components/customNumberField", () => ({
	useCustomChoice: () => ({ selected: false }),
	CustomNumberField: () => null
}))
vi.mock("@/features/drive/driveHiddenItems", () => ({ useShowDotFilen: () => [false, vi.fn()] }))
vi.mock("@/features/transfers/foregroundService", () => ({
	default: {},
	TRANSFERS_FOREGROUND_SERVICE_ENABLED_SECURE_STORE_KEY: "service",
	DEFAULT_TRANSFERS_FOREGROUND_SERVICE_ENABLED: true,
	backgroundTransfersNotificationGap: () => null
}))
vi.mock("@/features/transfers/store/useTransfers.store", () => ({ default: { getState: () => ({ transfers: [] }) } }))
vi.mock("@/features/cameraUpload/store/useCameraUpload.store", () => ({ default: { getState: () => ({ syncing: false }) } }))
vi.mock("@/providers/actionSheet.provider", () => ({ actionSheet: {} }))
vi.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }) }))
vi.mock("expo-image", () => ({
	Image: {
		clearMemoryCache: vi.fn(async () => true),
		clearDiskCache: vi.fn(async () => true)
	}
}))
vi.mock("@/components/ui/view", () => ({
	default: ({ children }: { children?: ReactNode }) => children,
	KeyboardAwareScrollView: ({ children }: { children?: ReactNode }) => children
}))
vi.mock("@/components/ui/settingsHeader", () => ({ default: () => null }))
vi.mock("@/components/ui/safeAreaView", () => ({ ScreenBody: ({ children }: { children?: ReactNode }) => children }))
vi.mock("@/components/ui/settingsGroup", () => ({
	Group: ({ buttons }: { buttons: GroupButton[] }) => {
		captured.buttons.push(...buttons)

		return null
	}
}))

import Advanced from "@/features/settings/screens/advanced"

async function pressClearOfflineFiles(): Promise<void> {
	render(<Advanced />)

	await act(async () => {
		captured.buttons.find(button => button.title === "clear_offline_files")?.onPress?.()
	})
}

describe("Advanced settings: clear offline files", () => {
	beforeEach(() => {
		captured.buttons = []
		captured.calls = []
		mocks.confirmed = true
	})

	afterEach(() => {
		cleanup()
	})

	it("ends a running sync pass before it wipes the store", async () => {
		await pressClearOfflineFiles()

		expect(captured.calls).toEqual(["offlineSync.cancel", "offline.clearAll"])
	})

	it("does nothing when the prompt is dismissed", async () => {
		mocks.confirmed = false

		await pressClearOfflineFiles()

		expect(captured.calls).toEqual([])
	})
})
