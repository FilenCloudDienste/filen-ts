// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { QueryClient } from "@tanstack/react-query"
import type { Dir } from "@filen/sdk-rs"

const { deleteItemsPermanently } = vi.hoisted(() => ({
	deleteItemsPermanently: vi.fn((items: unknown[]) => Promise.resolve({ succeeded: items, failed: [] }))
}))

vi.mock("@/queries/client", () => ({ queryClient: new QueryClient() }))
vi.mock("@tanstack/react-router", () => ({ useRouterState: () => "/trash" }))
vi.mock("@/lib/dotFilen", () => ({ knownDotFilenUuid: () => null, onDotFilenSubdirForgotten: () => undefined }))
vi.mock("@/features/preview/components/previewOverlay", () => ({ PreviewOverlay: () => null }))
vi.mock("@/features/drive/lib/actions", async importOriginal => ({
	...(await importOriginal<typeof import("@/features/drive/lib/actions")>()),
	deleteItemsPermanently
}))

import "@/lib/i18n"
import { narrowItem, type DriveItem } from "@/features/drive/lib/item"
import { useDriveDialogHost } from "@/features/drive/hooks/useDriveDialogHost"
import { discardListingPatches, driveListingQueryKey } from "@/features/drive/queries/drive"
import { handleDriveEvent } from "@/features/drive/lib/socketHandlers"
import { queryClient } from "@/queries/client"
import { testUuid } from "@/tests/support/uuid"

function dir(name: string, parent: Dir["parent"]): Dir {
	return {
		uuid: testUuid(name),
		parent,
		color: "default",
		timestamp: 0n,
		favorited: false,
		meta: { type: "decoded", data: { name } }
	}
}

function trashed(name: string): DriveItem {
	return narrowItem(dir(name, "trash"))
}

const a = trashed("a")
const b = trashed("b")
const c = trashed("c")

function restoredElsewhere(name: string): void {
	handleDriveEvent({ type: "drive", inner: { type: "folderRestore", dir: dir(name, testUuid("parent")) }, driveMessageId: 0n })
}

function setTrash(items: DriveItem[]): void {
	queryClient.setQueryData(driveListingQueryKey({ variant: "trash", uuid: null }), items)
}

function Host({ items }: { items: DriveItem[] }) {
	const host = useDriveDialogHost({ variant: "trash", hiddenNoticeApplies: false })

	return (
		<>
			<button
				type="button"
				onClick={() => {
					host.handleDialogAction("delete", items)
				}}
			>
				open
			</button>
			{host.renderActiveDialog()}
		</>
	)
}

async function openConfirm(items: DriveItem[]): Promise<HTMLElement> {
	render(<Host items={items} />)
	fireEvent.click(screen.getByText("open"))

	return await screen.findByRole("button", { name: "Delete permanently" })
}

beforeEach(() => {
	deleteItemsPermanently.mockClear()
	setTrash([a, b])
})

afterEach(() => {
	cleanup()
	discardListingPatches()
	queryClient.clear()
})

// The confirm holds the items it opened on, and the delete runs by uuid wherever an item is by then.
describe("useDriveDialogHost — deleting permanently from the trash", () => {
	it("leaves out an item restored elsewhere while the confirm was open", async () => {
		const confirm = await openConfirm([a, b])

		setTrash([b])

		await act(async () => {
			fireEvent.click(confirm)
			await Promise.resolve()
		})

		expect(deleteItemsPermanently).toHaveBeenCalledOnce()
		expect(deleteItemsPermanently.mock.calls[0]?.[0]).toEqual([b])
	})

	it("leaves out every item of a burst of restores, landed in the listing or not", async () => {
		setTrash([a, b, c])

		const confirm = await openConfirm([a, b, c])

		await act(async () => {
			restoredElsewhere("a")
			restoredElsewhere("b")
			fireEvent.click(confirm)
			await Promise.resolve()
		})

		expect(deleteItemsPermanently.mock.calls[0]?.[0]).toEqual([c])
	})

	it("closes and deletes nothing when none is left in the trash", async () => {
		const confirm = await openConfirm([a])

		setTrash([])

		await act(async () => {
			fireEvent.click(confirm)
			await Promise.resolve()
		})

		await waitFor(() => {
			expect(screen.queryByRole("alertdialog")).toBeNull()
		})
		expect(deleteItemsPermanently).not.toHaveBeenCalled()
	})

	it("deletes every item the trash still holds", async () => {
		const confirm = await openConfirm([a, b])

		await act(async () => {
			fireEvent.click(confirm)
			await Promise.resolve()
		})

		expect(deleteItemsPermanently.mock.calls[0]?.[0]).toEqual([a, b])
	})
})
