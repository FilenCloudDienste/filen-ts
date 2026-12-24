import { vi, describe, it, expect } from "vitest"

vi.mock("expo-localization", () => ({
	getLocales: () => [{ languageTag: "en-US" }]
}))
vi.mock("@/lib/logger", async () => await import("@/tests/mocks/logger"))
vi.mock("react-i18next", async () => await import("@/tests/mocks/reactI18next"))
vi.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ bottom: 0 }) }))
vi.mock("@/hooks/useDismissStack", () => ({ default: () => () => {} }))
vi.mock("@/hooks/useResolveClassNames", () => ({ useResolveClassNames: () => ({}) }))
vi.mock("@/components/ui/text", () => ({ default: () => null }))
vi.mock("@/components/ui/safeAreaView", () => ({ ScreenBody: () => null }))
vi.mock("@/components/ui/settingsHeader", () => ({ default: () => null }))
vi.mock("@/components/ui/virtualList", () => ({ default: () => null }))
vi.mock("@/components/ui/listEmpty", () => ({ default: () => null }))
vi.mock("@/components/ui/pressables", () => ({ PressableOpacity: () => null }))

import { formatTimestamp } from "@/features/settings/screens/logs"
import { setIntlLanguage } from "@/lib/time"

describe("log viewer timestamps", () => {
	it("tells entries logged at the same time of day on different days apart", () => {
		expect(formatTimestamp(new Date(2026, 11, 24, 2, 4, 7, 31).getTime())).toBe("12/24/2026 02:04:07.031")
		expect(formatTimestamp(new Date(2026, 11, 23, 2, 4, 7, 31).getTime())).toBe("12/23/2026 02:04:07.031")
	})

	it("shows the date of an entry from today too", () => {
		const now = new Date()

		expect(formatTimestamp(now.getTime())).toMatch(new RegExp(`^\\d{2}/\\d{2}/${now.getFullYear()} \\d{2}:\\d{2}:\\d{2}\\.\\d{3}$`))
	})

	it("orders the date the way the app language does", () => {
		setIntlLanguage("de")

		expect(formatTimestamp(new Date(2026, 11, 3, 14, 5, 9, 120).getTime())).toBe("03.12.2026 14:05:09.120")

		setIntlLanguage("en-US")
	})
})
