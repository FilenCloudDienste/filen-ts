// @vitest-environment jsdom

// The preview header menu's delete, unshare and link removal keep the confirm's own spinner while they run and then
// toast only their result; its trash runs unconfirmed, its toast showing it run and offering Undo. In the words of the
// same action anywhere else.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import { createElement, useState } from "react"
import { QueryClient } from "@tanstack/react-query"
import type { File, UuidStr } from "@filen/sdk-rs"

const { trashItems, disableLinks, toast } = vi.hoisted(() => ({
	trashItems: vi.fn(),
	disableLinks: vi.fn(),
	toast: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn(), warning: vi.fn(), dismiss: vi.fn() })
}))

vi.mock("@/queries/client", () => ({ queryClient: new QueryClient() }))
vi.mock("sonner", () => ({ toast }))
vi.mock("@tanstack/react-router", () => ({
	useBlocker: () => ({ status: "idle" }),
	useNavigate: () => vi.fn(),
	useRouterState: () => "/drive"
}))
vi.mock("@/lib/keymap/useAction", () => ({ useAction: vi.fn(), IN_EDITORS: {}, IN_EDITORS_AND_FIELDS: {} }))
vi.mock("@/lib/keymap/kbd", () => ({ Kbd: () => null }))
vi.mock("@/lib/useIsOnline", () => ({ useIsOnline: () => true }))
vi.mock("@/features/preview/components/pdfViewer", () => ({ PdfViewer: () => null }))
vi.mock("@/features/drive/lib/actions", async importOriginal => ({
	...(await importOriginal<typeof import("@/features/drive/lib/actions")>()),
	trashItems,
	disableLinks
}))
vi.mock("@/features/drive/hooks/useNameFieldCheck", () => ({
	useNameFieldCheck: () => ({ error: null, warning: null, blocked: () => false })
}))

import "@/lib/i18n"
import { narrowItem, type DriveItem } from "@/features/drive/lib/item"
import { PreviewOverlay } from "@/features/preview/components/previewOverlay"
import { usePreviewDialogState } from "@/features/preview/hooks/usePreviewDialogState"
import type { PreviewDialogFields } from "@/features/preview/lib/previewReconcile"

function pdfNamed(uuid: string, name: string): DriveItem {
	return narrowItem({
		uuid: uuid as UuidStr,
		stableUUID: undefined,
		parent: "parent-0000-0000-0000-000000000000" as UuidStr,
		size: 1n,
		favorited: false,
		region: "de-1",
		bucket: "filen-1",
		timestamp: 0n,
		chunks: 1n,
		canMakeThumbnail: false,
		meta: { type: "decoded", data: { name, mime: "application/pdf", modified: 0n, size: 1n, key: "k", version: 2 } }
	} satisfies File)
}

const REPORT = pdfNamed("report-0000-0000-0000-000000000000", "report.pdf")
const SECOND = pdfNamed("second-0000-0000-0000-000000000000", "second.pdf")

beforeEach(() => {
	vi.clearAllMocks()
})

afterEach(() => {
	cleanup()
})

async function chooseFromMenu(name: string): Promise<void> {
	fireEvent.click(screen.getByRole("button", { name: "More actions" }))
	fireEvent.click(await screen.findByRole("menuitem", { name }))
}

async function trashFromMenu(): Promise<void> {
	await chooseFromMenu("Trash")
}

// The drive's dialog host: its pager steps and drops slots as the overlay asks.
function DialogHost() {
	const [dialog, setDialog] = useState<PreviewDialogFields | null>({ kind: "preview", items: [REPORT, SECOND], index: 0 })
	const { stepPreview, removeCurrentPreviewItem } = usePreviewDialogState(setDialog)

	return dialog?.index === undefined
		? null
		: createElement(PreviewOverlay, {
				variant: "drive",
				items: dialog.items,
				index: dialog.index,
				onStep: stepPreview,
				onClose: vi.fn(),
				onItemRemoved: removeCurrentPreviewItem
			})
}

// A trash of the first file under way, and its answer.
async function trashPending(): Promise<(outcome: unknown) => Promise<void>> {
	let finish: (outcome: unknown) => void = () => undefined

	trashItems.mockReturnValue(
		new Promise(resolve => {
			finish = resolve
		})
	)
	render(createElement(DialogHost))
	await trashFromMenu()

	return outcome =>
		act(async () => {
			finish(outcome)
			await Promise.resolve()
		})
}

function renameField(): HTMLInputElement | null {
	return screen.queryByRole<HTMLInputElement>("textbox", { name: "Name" })
}

describe("PreviewOverlay header menu trash", () => {
	it("trashes unconfirmed, then steps past the trashed file, offering Undo", async () => {
		let finish: (outcome: unknown) => void = () => undefined
		trashItems.mockReturnValue(
			new Promise(resolve => {
				finish = resolve
			})
		)
		const onItemRemoved = vi.fn()
		render(
			createElement(PreviewOverlay, { variant: "drive", items: [REPORT], index: 0, onStep: vi.fn(), onClose: vi.fn(), onItemRemoved })
		)

		await trashFromMenu()

		expect(screen.queryByRole("alertdialog")).toBeNull()
		expect(trashItems).toHaveBeenCalledExactlyOnceWith([REPORT], expect.any(Function), expect.any(Function))
		expect(toast).toHaveBeenCalledWith("Moving report.pdf to trash", expect.anything())

		await act(async () => {
			finish({ succeeded: [REPORT], failed: [] })
			await Promise.resolve()
		})

		expect(toast.success).toHaveBeenCalledExactlyOnceWith("Moved report.pdf to trash", expect.anything())
		expect(toast.success.mock.lastCall?.[1]).toMatchObject({ action: { label: "Undo" } })
		expect(onItemRemoved).toHaveBeenCalledExactlyOnceWith(REPORT.data.uuid)
	})

	it("keeps the file on a failed trash, saying why", async () => {
		trashItems.mockResolvedValueOnce({
			succeeded: [],
			failed: [{ item: REPORT, error: { species: "plain", message: "Not allowed", label: "Not allowed" } }]
		})
		const onItemRemoved = vi.fn()
		render(
			createElement(PreviewOverlay, { variant: "drive", items: [REPORT], index: 0, onStep: vi.fn(), onClose: vi.fn(), onItemRemoved })
		)

		await trashFromMenu()
		await act(async () => {
			await Promise.resolve()
		})

		expect(toast.error).toHaveBeenCalledExactlyOnceWith(
			"Couldn't move report.pdf to trash",
			expect.objectContaining({ description: "Not allowed" })
		)
		expect(onItemRemoved).not.toHaveBeenCalled()
	})
	it("leaves a dialog opened on the next file alone, open and editable", async () => {
		const settle = await trashPending()

		fireEvent.click(screen.getByRole("button", { name: /^Next/ }))
		await chooseFromMenu("Rename")
		expect(renameField()?.value).toBe("second.pdf")
		expect(renameField()?.readOnly).toBe(false)

		await settle({ succeeded: [REPORT], failed: [] })

		expect(renameField()?.value).toBe("second.pdf")
		expect(renameField()?.readOnly).toBe(false)
	})

	it("closes a dialog opened on the trashed file, never handing it the next one", async () => {
		const settle = await trashPending()

		await chooseFromMenu("Rename")
		expect(renameField()?.value).toBe("report.pdf")

		await settle({ succeeded: [REPORT], failed: [] })

		expect(renameField()).toBeNull()
		expect(screen.getByRole("dialog", { name: /second\.pdf/ })).toBeTruthy()
	})

	it("keeps a dialog opened on the file whose trash failed", async () => {
		const settle = await trashPending()

		await chooseFromMenu("Rename")
		await settle({
			succeeded: [],
			failed: [{ item: REPORT, error: { species: "plain", message: "Not allowed", label: "Not allowed" } }]
		})

		expect(renameField()?.value).toBe("report.pdf")
		expect(renameField()?.readOnly).toBe(false)
	})
})

describe("PreviewOverlay header menu link removal", () => {
	function renderLinked(): ReturnType<typeof vi.fn> {
		const onItemRemoved = vi.fn()

		render(
			createElement(PreviewOverlay, { variant: "links", items: [REPORT], index: 0, onStep: vi.fn(), onClose: vi.fn(), onItemRemoved })
		)

		return onItemRemoved
	}

	it("confirms, disables the link and keeps the file open", async () => {
		disableLinks.mockResolvedValue({ succeeded: [REPORT], failed: [] })
		const onItemRemoved = renderLinked()

		await chooseFromMenu("Disable public link")
		expect(screen.getByRole("alertdialog", { name: "Disable public links?" })).toBeTruthy()
		expect(disableLinks).not.toHaveBeenCalled()

		await act(async () => {
			fireEvent.click(screen.getByRole("button", { name: "Disable public link" }))
			await Promise.resolve()
		})

		expect(disableLinks).toHaveBeenCalledOnce()
		expect(disableLinks.mock.lastCall?.[0]).toEqual([REPORT])
		expect(toast.success).toHaveBeenCalledExactlyOnceWith("Disabled the link to report.pdf", expect.anything())
		expect(screen.queryByRole("alertdialog")).toBeNull()
		expect(onItemRemoved).not.toHaveBeenCalled()
	})

	it("frees the overlay for another dialog once cancelled", async () => {
		renderLinked()

		await chooseFromMenu("Disable public link")
		fireEvent.click(screen.getByRole("button", { name: "Cancel" }))
		expect(screen.queryByRole("alertdialog")).toBeNull()
		expect(disableLinks).not.toHaveBeenCalled()

		await chooseFromMenu("Rename")
		expect(renameField()?.value).toBe("report.pdf")
	})
})
