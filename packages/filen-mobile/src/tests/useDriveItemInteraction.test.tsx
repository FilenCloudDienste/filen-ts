// @vitest-environment happy-dom
import { vi, describe, it, expect, beforeEach, afterEach } from "vitest"
import { cleanup, renderHook } from "@testing-library/react"

vi.mock("@filen/sdk-rs", () => ({}))
vi.mock("@/lib/cache", () => ({ default: { directoryUuidToAnySharedDirWithContext: new Map() } }))
vi.mock("@/lib/router", () => ({ router: { push: vi.fn() } }))
vi.mock("@/lib/previewType", () => ({ getDriveItemPreviewType: () => "image" }))
vi.mock("@/hooks/useFileKindVerdict", () => ({ default: () => undefined }))
vi.mock("@/features/drive/store/useDriveSelect.store", () => ({
	default: (selector: (state: unknown) => unknown) => selector({}),
	selectDriveSelectSelection: () => []
}))
vi.mock("@/stores/useDrivePreview.store", () => ({ default: { getState: () => ({ open: mocks.open }) } }))
vi.mock("@/features/drive/driveSelectors", () => ({
	isDriveItemDisabled: ({ item, drivePath }: { item: DriveItem; drivePath: DrivePath }) =>
		Boolean(drivePath.selectOptions) && item.data.undecryptable,
	isDriveItemNavigateOnly: () => false,
	nextDriveSelectSelection: () => [],
	resolveDriveNavigationTarget: () => null,
	isFileItem: (item: DriveItem) => item.type === "file" || item.type === "sharedRootFile",
	driveItemHasLeadingCheckbox: ({ areDriveItemsSelected }: { areDriveItemsSelected: boolean }) => areDriveItemsSelected
}))

const mocks = vi.hoisted(() => ({ open: vi.fn() }))

import useDriveItemInteraction from "@/features/drive/hooks/useDriveItemInteraction"
import useDriveStore from "@/features/drive/store/useDrive.store"
import type { ListRenderItemInfo } from "@/components/ui/virtualList"
import type { DrivePath } from "@/hooks/useDrivePath"
import type { DriveItem } from "@/types"

const DRIVE = { type: "drive", uuid: null } as DrivePath

function file(uuid: string, undecryptable = false): DriveItem {
	return { type: "file", data: { uuid, undecryptable } } as unknown as DriveItem
}

function sharedWith(uuid: string, id: bigint): DriveItem {
	return {
		type: "sharedRootFile",
		data: { uuid, undecryptable: false, sharingRole: { tag: "Receiver", inner: [{ id, email: `${id}@x.com` }] } }
	} as unknown as DriveItem
}

function interaction(item: DriveItem, drivePath = DRIVE, listItems: DriveItem[] = [item]) {
	return renderHook(() =>
		useDriveItemInteraction({
			info: { item } as ListRenderItemInfo<DriveItem>,
			drivePath,
			getListItems: () => listItems
		})
	).result
}

const selected = () => useDriveStore.getState().selectedItems

beforeEach(() => {
	mocks.open.mockClear()
	useDriveStore.getState().clearSelectedItems()
})

afterEach(() => {
	cleanup()
})

describe("an item that can't be decrypted", () => {
	const good = file("good")
	const broken = file("broken", true)

	it("is ticked and unticked by its checkbox and its row while a selection is active", () => {
		useDriveStore.getState().selectAllItems([good])

		interaction(broken).current.checkbox.onValueChange?.()

		expect(selected()).toEqual([good, broken])

		interaction(broken).current.onPress()

		expect(selected()).toEqual([good])
	})

	it("stays inert with nothing selected", () => {
		interaction(broken).current.onPress()

		expect(selected()).toEqual([])
		expect(mocks.open).not.toHaveBeenCalled()
	})

	it("never touches a lingering selection from a picker", () => {
		useDriveStore.getState().selectAllItems([good])

		interaction(broken, { ...DRIVE, selectOptions: { id: "pick", intention: "move" } } as DrivePath).current.onPress()

		expect(selected()).toEqual([good])
	})
})

describe("a file shared with several people", () => {
	it("is one preview page, the tapped row", () => {
		const alice = sharedWith("report", 1n)
		const bob = sharedWith("report", 2n)
		const other = sharedWith("photo", 1n)

		interaction(bob, { type: "sharedOut", uuid: null } as DrivePath, [other, alice, bob]).current.onPress()

		const items = (mocks.open.mock.calls[0]?.[0] as { items: { data: DriveItem }[] }).items

		expect(items.map(item => item.data)).toEqual([other, bob])
	})
})
