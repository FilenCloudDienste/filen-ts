// @vitest-environment happy-dom

// The page of a public file link: one file, no list behind it.

import { vi, describe, it, expect, beforeEach, afterEach } from "vitest"

const mocks = vi.hoisted(() => ({
	createMenuButtons: vi.fn(),
	getFileUrl: null as (() => string) | null,
	rightItems: undefined as unknown
}))

vi.mock("@/lib/logger", async () => await import("@/tests/mocks/logger"))
vi.mock("react-i18next", async () => await import("@/tests/mocks/reactI18next"))
vi.mock("react-native", () => ({ ScrollView: () => null }))
vi.mock("expo-router", () => ({ useLocalSearchParams: () => ({ item: '{"type":"file","data":{"uuid":"f1"}}' }) }))
vi.mock("@/hooks/useDismissStack", () => ({ default: () => () => {} }))
vi.mock("@/stores/useHttp.store", () => ({
	default: (selector: (state: unknown) => unknown) => selector({ getFileUrl: mocks.getFileUrl })
}))
vi.mock("zustand/shallow", async () => await import("@/tests/mocks/zustandShallow"))
vi.mock("@/lib/decryption", () => ({ driveItemDisplayName: () => "name" }))
vi.mock("@/components/ui/driveItemHero", () => ({ default: () => null }))
vi.mock("@/components/ui/safeAreaView", () => ({ ScreenBody: () => null }))
vi.mock("@/components/ui/view", () => ({ default: () => null }))
vi.mock("@/components/ui/settingsHeader", () => ({
	default: ({ rightItems }: { rightItems?: unknown }) => {
		mocks.rightItems = rightItems

		return null
	}
}))
vi.mock("@/components/dismissStack", () => ({ default: () => null }))
vi.mock("@/components/cannotDecryptScreen", () => ({ default: () => null }))
vi.mock("@/features/drive/components/information", () => ({ Information: () => null }))
vi.mock("@/features/drive/components/itemDetailLayout", () => ({ ITEM_DETAIL_CONTENT_CLASS: "" }))
vi.mock("@/features/drive/components/item/menuActions", () => ({ createMenuButtons: mocks.createMenuButtons }))
vi.mock("@/features/drive/hooks/useLinkSaveable", () => ({ default: () => false }))
vi.mock("@/features/drive/linkedSave", () => ({ linkSaveTarget: () => null }))

import { cleanup, render } from "@testing-library/react"
import LinkedFile from "@/features/drive/screens/linkedFile"

const DOWNLOAD = { id: "download", title: "download" }

beforeEach(() => {
	mocks.getFileUrl = () => "url"
	mocks.rightItems = undefined
	mocks.createMenuButtons.mockReset().mockReturnValue([DOWNLOAD])
})

afterEach(() => {
	cleanup()
})

describe("the menu of a public file link", () => {
	it("is built without a selection", () => {
		render(<LinkedFile />)

		expect(mocks.createMenuButtons).toHaveBeenCalledWith(expect.objectContaining({ selectable: false }))
		expect(mocks.rightItems).toEqual([{ type: "ellipsisMenu", buttons: [DOWNLOAD] }])
	})

	it("has no trigger when nothing is on offer", () => {
		mocks.createMenuButtons.mockReturnValue([])
		render(<LinkedFile />)

		expect(mocks.rightItems).toBeUndefined()
	})

	it("has no trigger while the file server is down", () => {
		mocks.getFileUrl = null
		render(<LinkedFile />)

		expect(mocks.rightItems).toBeUndefined()
	})
})
