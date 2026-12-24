// @vitest-environment happy-dom
import { vi, describe, it, expect, beforeEach, afterEach } from "vitest"
import { cleanup, render } from "@testing-library/react"

const h = vi.hoisted(() => ({ owned: undefined as boolean | undefined }))

vi.mock("react-i18next", async () => await import("@/tests/mocks/reactI18next"))
vi.mock("@/components/ui/menu", () => ({ default: ({ children }: { children: unknown }) => children }))
vi.mock("@/features/drive/components/item/menuActions", () => ({ createMenuButtons: vi.fn(() => []) }))
vi.mock("@/features/drive/components/clipboardMenu", () => ({ offersPasteInto: () => false }))
vi.mock("@/features/drive/store/useDriveClipboard.store", () => ({ default: () => null }))
vi.mock("@/features/drive/hooks/useLinkSaveable", () => ({ default: () => h.owned === false, useLinkOwned: () => h.owned }))
vi.mock("@/features/drive/linkedSave", () => ({ linkSaveTarget: () => null }))

import Menu from "@/features/drive/components/item/menu"
import { createMenuButtons } from "@/features/drive/components/item/menuActions"
import type { DrivePath } from "@/hooks/useDrivePath"
import type { DriveItem } from "@/types"

beforeEach(() => {
	vi.clearAllMocks()
})

afterEach(() => {
	cleanup()
})

describe("a link view's row menu", () => {
	it.each([
		[true, false],
		[false, true],
		[undefined, false]
	])("with the link's ownership answered %s, is saveable: %s", (owned, linkSaveable) => {
		h.owned = owned

		render(
			<Menu
				type="context"
				item={{ type: "directory", data: { uuid: "d1", decryptedMeta: { name: "d1" } } } as unknown as DriveItem}
				drivePath={{ type: "linked", uuid: null } as DrivePath}
				isStoredOffline={false}
			>
				d1
			</Menu>
		)

		expect(createMenuButtons).toHaveBeenLastCalledWith(expect.objectContaining({ linkOwned: owned, linkSaveable }))
	})
})
