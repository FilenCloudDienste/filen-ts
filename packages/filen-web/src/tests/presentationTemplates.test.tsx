// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from "vitest"
import { cleanup, fireEvent, render, screen } from "@testing-library/react"
import type { DriveItem } from "@/features/drive/lib/item"
import type { PresentationFileMenuContext } from "@/features/presentation/components/fileMenu/save"
import "@/lib/i18n"

// File ▸ New presentation in the preview: what it made is opened through the overlay's `open`, and the overlay is told
// when it is done, also when nothing was made.

const { create } = vi.hoisted(() => ({ create: vi.fn() }))

vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }))
vi.mock("@/lib/log", () => ({ log: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() } }))
vi.mock("@/lib/sdk/client", () => ({ sdkApi: {} }))
vi.mock("@/lib/useIsOnline", () => ({ useIsOnline: () => true }))
vi.mock("@/features/drive/lib/createTextFile", () => ({ runCreateFile: create }))
vi.mock("@/features/drive/lib/nameTaken", () => ({ takenNamesInDirectory: () => Promise.resolve(new Set()) }))
vi.mock("@/features/drive/lib/createOfficeFile", async importOriginal => ({
	...(await importOriginal<typeof import("@/features/drive/lib/createOfficeFile")>()),
	officeFileBytes: () => Promise.resolve(new Uint8Array(1))
}))

const { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger } = await import("@/components/ui/dropdown-menu")
const { PresentationTemplatesEntries } = await import("@/features/presentation/components/fileMenu/templates")
const { PreviewReplaceContext } = await import("@/features/preview/lib/previewReplace")
const { ownedFileItem } = await import("@/tests/fixtures/sdk")

const made = ownedFileItem("Untitled presentation.pptx", "application/octet-stream")

async function chooseNew(): Promise<{ open: ReturnType<typeof vi.fn>; settled: ReturnType<typeof vi.fn> }> {
	const open = vi.fn<(item: DriveItem) => void>()
	const settled = vi.fn<() => void>()
	const context = {
		saveCopy: { item: ownedFileItem("deck.pptx", "application/octet-stream") },
		close: vi.fn()
	} as unknown as PresentationFileMenuContext

	render(
		<PreviewReplaceContext
			value={make => {
				make(open, settled)
			}}
		>
			<DropdownMenu defaultOpen>
				<DropdownMenuTrigger>File</DropdownMenuTrigger>
				<DropdownMenuContent>
					<PresentationTemplatesEntries context={context} />
				</DropdownMenuContent>
			</DropdownMenu>
		</PreviewReplaceContext>
	)
	fireEvent.click(await screen.findByRole("menuitem", { name: "New presentation" }))
	fireEvent.click(await screen.findByRole("menuitem", { name: /pptx/u }))
	await vi.waitFor(() => {
		expect(settled).toHaveBeenCalledTimes(1)
	})

	return { open, settled }
}

afterEach(() => {
	cleanup()
	create.mockReset()
})

describe("File ▸ New presentation in the preview", () => {
	it("opens the file it made, then says it is done", async () => {
		create.mockResolvedValue({ status: "success", item: made })

		const { open, settled } = await chooseNew()

		expect(open.mock.calls).toEqual([[made]])
		expect(open.mock.invocationCallOrder[0]).toBeLessThan(settled.mock.invocationCallOrder[0] ?? 0)
	})

	it("says it is done when the upload failed, opening nothing", async () => {
		create.mockRejectedValue(new Error("offline"))

		const { open } = await chooseNew()

		expect(open).not.toHaveBeenCalled()
	})
})
