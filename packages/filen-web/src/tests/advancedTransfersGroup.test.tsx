// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from "vitest"
import { createElement, type ComponentType } from "react"
import { cleanup, render, screen } from "@testing-library/react"
import { settings as EN_SETTINGS } from "@/locales/en/settings"

// Settings → Advanced: the Transfers group sets this browser's own client; the desktop app sets its transfers under
// Settings › Desktop, so the group is not shown there.
const { desktop } = vi.hoisted(() => ({ desktop: { on: false } }))

vi.mock("@/lib/desktop", async importOriginal => ({
	...(await importOriginal<typeof import("@/lib/desktop")>()),
	isDesktopApp: () => desktop.on
}))
vi.mock("@/lib/log", () => ({
	LOG_RING_MAX: 100,
	log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), dump: () => [] }
}))
vi.mock("@/features/settings/components/advanced/transferConfigRow", () => ({ TransferConfigRow: () => null }))
vi.mock("@/features/settings/components/advanced/archiveMemoryRow", () => ({ ArchiveMemoryRow: () => null }))
vi.mock("@/features/settings/components/advanced/uploadsRow", () => ({ UploadsRow: () => null }))
vi.mock("@/features/settings/components/advanced/logsBlock", () => ({ LogsBlock: () => null }))
vi.mock("@/features/settings/components/advanced/aboutRows", () => ({ AboutRows: () => null }))
vi.mock("@/features/settings/components/advanced/versionRow", () => ({ VersionRow: () => null }))
vi.mock("@/features/settings/components/advanced/thirdPartyNoticesRow", () => ({ ThirdPartyNoticesRow: () => null }))
vi.mock("@/features/settings/components/advanced/dotFilenRow", () => ({ DotFilenRow: () => null }))
vi.mock("@/features/settings/components/advanced/analyticsRow", () => ({ AnalyticsRow: () => null }))
vi.mock("@/features/settings/components/storage/storageCaches", () => ({ StorageCaches: () => null }))
vi.mock("@/features/settings/components/storage/offlineItems", () => ({ OfflineItems: () => null }))

await import("@/lib/i18n")

// The page reads the bridge once, at module load.
async function advancedPage(onDesktop: boolean): Promise<ComponentType> {
	desktop.on = onDesktop
	vi.resetModules()

	const { Route } = await import("@/routes/_app/settings/advanced")

	return Route.options.component as ComponentType
}

afterEach(() => {
	cleanup()
})

describe("the Advanced page's Transfers group", () => {
	it("shows in a browser", async () => {
		render(createElement(await advancedPage(false)))

		expect(screen.getByRole("heading", { name: EN_SETTINGS.settingsAdvancedTransferTitle })).toBeTruthy()
	})

	it("is not shown in the desktop app", async () => {
		render(createElement(await advancedPage(true)))

		expect(screen.queryByRole("heading", { name: EN_SETTINGS.settingsAdvancedTransferTitle })).toBeNull()
		expect(screen.getByRole("heading", { name: EN_SETTINGS.settingsLogsTitle })).toBeTruthy()
	})
})
