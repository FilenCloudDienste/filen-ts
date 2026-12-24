// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { QueryClient } from "@tanstack/react-query"
import type { File } from "@filen/sdk-rs"

// The preview's item menu and the dialog it opened belong to the file they were opened on. The pager steps to the
// neighbour the moment that file leaves its listing elsewhere, and neither may go on to act on that one.

const { deleteItemsPermanently, renameItem } = vi.hoisted(() => ({
	deleteItemsPermanently: vi.fn<(items: unknown[]) => Promise<unknown>>(),
	renameItem: vi.fn<(item: unknown, name: string) => Promise<unknown>>()
}))

vi.mock("@/queries/client", () => ({ queryClient: new QueryClient() }))
vi.mock("sonner", () => ({
	toast: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn(), warning: vi.fn(), info: vi.fn(), dismiss: vi.fn() })
}))
vi.mock("@tanstack/react-router", () => ({
	useBlocker: () => ({ status: "idle" }),
	useNavigate: () => vi.fn(),
	useRouterState: () => "/trash"
}))
vi.mock("@/lib/keymap/useAction", () => ({ useAction: vi.fn(), IN_EDITORS: {}, IN_EDITORS_AND_FIELDS: {} }))
vi.mock("@/lib/keymap/kbd", () => ({ Kbd: () => null }))
vi.mock("@/lib/useIsOnline", () => ({ useIsOnline: () => true }))
vi.mock("@/features/preview/components/previewBody", () => ({ PreviewBody: () => null }))
vi.mock("@/features/drive/hooks/useNameFieldCheck", () => ({
	useNameFieldCheck: () => ({ error: null, warning: null, blocked: () => false })
}))
vi.mock("@/features/drive/lib/actions", async importOriginal => ({
	...(await importOriginal<typeof import("@/features/drive/lib/actions")>()),
	deleteItemsPermanently,
	renameItem
}))

import "@/lib/i18n"
import { narrowItem } from "@/features/drive/lib/item"
import type { DriveVariant } from "@/features/drive/lib/preferences"
import { useDriveDialogHost } from "@/features/drive/hooks/useDriveDialogHost"
import { discardListingPatches, driveListingQueryKey, flushListingCreates } from "@/features/drive/queries/drive"
import { handleDriveEvent } from "@/features/drive/lib/socketHandlers"
import { queryClient } from "@/queries/client"
import { testUuid } from "@/tests/support/uuid"

function file(name: string, parent: File["parent"]): File {
	return {
		uuid: testUuid(name),
		stableUUID: testUuid(`stable-${name}`),
		parent,
		size: 1n,
		favorited: false,
		region: "de-1",
		bucket: "filen-1",
		timestamp: 1n,
		chunks: 1n,
		canMakeThumbnail: false,
		meta: { type: "decoded", data: { name: `${name}.pdf`, mime: "application/pdf", modified: 1n, size: 1n, key: "k", version: 2 } }
	}
}

const DIRECTORY = testUuid("directory")

function Host({ variant, parent }: { variant: DriveVariant; parent: File["parent"] }) {
	const host = useDriveDialogHost({ variant, hiddenNoticeApplies: false })

	return (
		<>
			<button
				type="button"
				onClick={() => {
					host.openPreview([narrowItem(file("a", parent)), narrowItem(file("b", parent))], 0)
				}}
			>
				open
			</button>
			{host.renderActiveDialog()}
		</>
	)
}

function openPreview(variant: DriveVariant, parent: File["parent"]): void {
	render(
		<Host
			variant={variant}
			parent={parent}
		/>
	)
	fireEvent.click(screen.getByText("open"))
}

async function chooseFromMenu(name: RegExp): Promise<void> {
	fireEvent.click(await screen.findByRole("button", { name: "More actions" }))
	fireEvent.click(await screen.findByRole("menuitem", { name }))
}

function restoredElsewhere(name: string): void {
	handleDriveEvent({ type: "drive", inner: { type: "fileRestore", file: file(name, DIRECTORY) }, driveMessageId: 0n })
}

function movedElsewhere(name: string): void {
	handleDriveEvent({ type: "drive", inner: { type: "fileMove", file: file(name, testUuid("elsewhere")) }, driveMessageId: 0n })
}

async function settle(): Promise<void> {
	await act(async () => {
		await new Promise(resolve => setTimeout(resolve, 20))
	})
}

beforeEach(() => {
	deleteItemsPermanently.mockReset().mockImplementation(items => Promise.resolve({ succeeded: items, failed: [] }))
	renameItem.mockReset()
	queryClient.setQueryData(driveListingQueryKey({ variant: "trash", uuid: null }), [
		narrowItem(file("a", "trash")),
		narrowItem(file("b", "trash"))
	])
})

afterEach(() => {
	cleanup()
	// Landed first: an event still waiting for that is replayed to the next preview that opens.
	flushListingCreates()
	discardListingPatches()
	queryClient.clear()
})

describe("the preview's item menu when its file leaves elsewhere", () => {
	it("closes a permanent delete's confirm, which never turns on the neighbour", async () => {
		openPreview("trash", "trash")
		await chooseFromMenu(/^Delete permanently/)

		const confirm = await screen.findByRole("button", { name: "Delete permanently" })

		act(() => {
			restoredElsewhere("a")
		})
		fireEvent.click(confirm)
		await settle()

		expect(deleteItemsPermanently).not.toHaveBeenCalled()
		expect(screen.queryByRole("alertdialog")).toBeNull()
		expect(screen.getByRole("heading", { name: "b.pdf" })).toBeDefined()
	})

	it("closes a rename", async () => {
		openPreview("drive", DIRECTORY)
		await chooseFromMenu(/^Rename/)
		await screen.findByRole("dialog", { name: "Rename" })

		act(() => {
			movedElsewhere("a")
		})
		await settle()

		expect(screen.queryByRole("dialog", { name: "Rename" })).toBeNull()
	})

	it("closes the dropdown", async () => {
		openPreview("drive", DIRECTORY)
		fireEvent.click(await screen.findByRole("button", { name: "More actions" }))
		await screen.findByRole("menuitem", { name: /^Rename/ })

		act(() => {
			movedElsewhere("a")
		})
		await waitFor(() => {
			expect(screen.queryByRole("menuitem", { name: /^Rename/ })).toBeNull()
		})
	})

	it("keeps the neighbour's own dialog open, and usable, when the first file's run settles", async () => {
		let finish: () => void = () => undefined

		deleteItemsPermanently.mockImplementationOnce(
			items =>
				new Promise(resolve => {
					finish = () => {
						resolve({ succeeded: items, failed: [] })
					}
				})
		)
		openPreview("trash", "trash")
		await chooseFromMenu(/^Delete permanently/)
		fireEvent.click(await screen.findByRole("button", { name: "Delete permanently" }))
		expect(deleteItemsPermanently).toHaveBeenCalledOnce()

		// The delete's own echo, ahead of its response.
		act(() => {
			handleDriveEvent({
				type: "drive",
				inner: { type: "fileDeletedPermanent", uuid: testUuid("a"), stableUUID: testUuid("stable-a"), versioned: false },
				driveMessageId: 0n
			})
		})
		await settle()
		await chooseFromMenu(/^Delete permanently/)

		const confirm = await screen.findByRole("button", { name: "Delete permanently" })

		expect((confirm as HTMLButtonElement).disabled).toBe(false)

		await act(async () => {
			finish()
			await Promise.resolve()
		})
		await settle()

		expect(screen.queryByRole("alertdialog")).not.toBeNull()
	})
})
