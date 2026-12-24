// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, renderHook } from "@testing-library/react"
import type { ReactElement } from "react"
import type { File, SharedFile } from "@filen/sdk-rs"
import "@/lib/i18n"

const { renameItem, deleteItemsPermanently } = vi.hoisted(() => ({
	renameItem: vi.fn(),
	deleteItemsPermanently: vi.fn((items: unknown[]) => Promise.resolve({ succeeded: items, failed: [] }))
}))

vi.mock("@/lib/sdk/client", () => ({ sdkApi: {} }))
vi.mock("@/queries/client", async () => {
	const { QueryClient } = await import("@tanstack/react-query")

	return { queryClient: new QueryClient() }
})
vi.mock("@/features/drive/lib/actions", async importOriginal => ({
	...(await importOriginal<typeof import("@/features/drive/lib/actions")>()),
	renameItem,
	deleteItemsPermanently
}))
vi.mock("@/features/drive/components/moveTargetDialog", () => ({ MoveTargetDialog: () => null }))
vi.mock("@/features/drive/components/itemDialogs", () => ({ ItemDialog: () => null, RenameItemDialog: () => null }))

import { narrowItem, type DriveItem } from "@/features/drive/lib/item"
import type { DriveVariant } from "@/features/drive/lib/preferences"
import { driveListingQueryKey } from "@/features/drive/queries/drive"
import { usePreviewItemMenu } from "@/features/preview/hooks/usePreviewItemMenu"
import { queryClient } from "@/queries/client"
import { testUuid } from "@/tests/support/uuid"
import { receiverRole } from "@/tests/fixtures/sdk"

const CONTENT = {
	uuid: testUuid("f"),
	size: 1n,
	region: "de-1",
	bucket: "filen-1",
	timestamp: 1n,
	chunks: 1n,
	canMakeThumbnail: false,
	meta: { type: "decoded", data: { name: "old.txt", mime: "text/plain", modified: 1n, size: 1n, key: "k", version: 2 } }
} satisfies Partial<File>
const RAW: SharedFile = { ...CONTENT, sharedTag: true, sharingRole: receiverRole(7, "bob@filen.io") }
const ROW = narrowItem(RAW)

// The user's own file, as an action on the row returns it.
function own(overrides: Partial<File>): DriveItem {
	return narrowItem({ ...CONTENT, stableUUID: testUuid("stable"), parent: testUuid("dir"), favorited: false, ...overrides })
}

function renderMenu(commitSaved: (frozenUuid: string, item: DriveItem) => void, variant: DriveVariant = "sharedOut", item = ROW) {
	return renderHook(() =>
		usePreviewItemMenu({
			variant,
			driveItem: item,
			rawDriveItem: item,
			saving: false,
			remote: { expectOwnChange: vi.fn(), forgetOwnChange: vi.fn() } as unknown as Parameters<typeof usePreviewItemMenu>[0]["remote"],
			mountedRef: { current: true },
			commitSaved,
			onItemRemoved: vi.fn(),
			onClose: vi.fn(),
			onFavoriteToggled: undefined,
			onSourcesDisposing: undefined,
			compressParentNaming: undefined
		})
	)
}

afterEach(() => {
	cleanup()
	queryClient.clear()
	vi.clearAllMocks()
})

describe("usePreviewItemMenu on a file shared out on its own", () => {
	it("keeps the row and its share through a rename, taking the name", async () => {
		const commitSaved = vi.fn<(frozenUuid: string, item: DriveItem) => void>()
		const { result } = renderMenu(commitSaved)

		renameItem.mockResolvedValueOnce({
			status: "success",
			item: own({
				meta: { type: "decoded", data: { name: "new.txt", mime: "text/plain", modified: 1n, size: 1n, key: "k", version: 2 } }
			})
		})
		act(() => {
			result.current.openMenuDialog("rename")
		})
		await act(async () => {
			;(result.current.renderMenuDialog() as ReactElement<{ onSubmit: (value: string) => void }>).props.onSubmit("new.txt")
			await Promise.resolve()
		})

		const item = commitSaved.mock.calls[0]?.[1]

		expect(item?.data.decryptedMeta?.name).toBe("new.txt")
		expect(item).toMatchObject({ type: "sharedRootFile", data: { sharingRole: RAW.sharingRole, shareSource: RAW } })
	})

	it("keeps them through a favorite, taking the flag", () => {
		const commitSaved = vi.fn<(frozenUuid: string, item: DriveItem) => void>()
		const { result } = renderMenu(commitSaved)

		act(() => {
			result.current.handleMenuFavoriteToggled(own({ favorited: true }))
		})

		expect(commitSaved).toHaveBeenCalledExactlyOnceWith(ROW.data.uuid, { ...ROW, data: { ...ROW.data, favorited: true } })
	})
})

describe("usePreviewItemMenu — deleting permanently from the trash", () => {
	const item = own({})

	async function confirmDelete(trash: DriveItem[]) {
		const { result } = renderMenu(vi.fn(), "trash", item)

		act(() => {
			result.current.openMenuDialog("delete")
		})
		// Changed elsewhere while the confirm was open.
		queryClient.setQueryData(driveListingQueryKey({ variant: "trash", uuid: null }), trash)
		await act(async () => {
			;(result.current.renderMenuDialog() as ReactElement<{ onConfirm: () => void }>).props.onConfirm()
			await Promise.resolve()
		})

		return result
	}

	it("deletes the file the trash still holds", async () => {
		await confirmDelete([item])

		expect(deleteItemsPermanently).toHaveBeenCalledOnce()
		expect(deleteItemsPermanently.mock.calls[0]?.[0]).toEqual([item])
	})

	it("closes and deletes nothing once the file was restored elsewhere", async () => {
		const result = await confirmDelete([])

		expect(deleteItemsPermanently).not.toHaveBeenCalled()
		expect(result.current.renderMenuDialog()).toBeNull()
	})
})
