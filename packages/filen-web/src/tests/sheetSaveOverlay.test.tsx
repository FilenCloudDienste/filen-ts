// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { createElement, useEffect } from "react"
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { QueryClient } from "@tanstack/react-query"

// The spreadsheet's idle autosave goes through the overlay's one save path: the viewer asks (onAutosave), the
// overlay writes and uploads as for Save, and refuses while a save is in flight; a sign-out asked during such a
// save waits for it to settle, then proceeds with nothing lost.

const harness = vi.hoisted(() => ({
	// The editor's write, settled by the test.
	write: null as null | { resolve: (bytes: Uint8Array) => void; reject: (error: unknown) => void },
	uploads: 0,
	uploaded: [] as string[],
	fail: false,
	commits: 0,
	// What each write was asked with.
	asked: [] as unknown[]
}))

vi.mock("@/queries/client", () => ({ queryClient: new QueryClient() }))
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn(), info: vi.fn() } }))
vi.mock("@tanstack/react-router", () => ({
	useBlocker: () => ({ status: "idle" }),
	useNavigate: () => vi.fn(),
	useRouterState: () => "/drive"
}))
vi.mock("@/lib/keymap/useAction", () => ({ useAction: vi.fn(), IN_EDITORS: {}, IN_EDITORS_AND_FIELDS: {} }))
vi.mock("@/lib/useIsOnline", () => ({ useIsOnline: () => true }))
vi.mock("@/features/preview/lib/previewCache", async () => ({
	...(await vi.importActual<typeof import("@/features/preview/lib/previewCache")>("@/features/preview/lib/previewCache")),
	loadPreviewBytes: () => Promise.resolve()
}))
vi.mock("@/features/drive/lib/actions", async () => ({
	...(await vi.importActual<typeof import("@/features/drive/lib/actions")>("@/features/drive/lib/actions")),
	currentRootUuid: () => "00000000-0000-0000-0000-0000000000aa"
}))
vi.mock("@/features/drive/lib/previewSave.logic", async () => {
	const actual = await vi.importActual<typeof import("@/features/drive/lib/previewSave.logic")>("@/features/drive/lib/previewSave.logic")

	return {
		...actual,
		runPreviewSave: (_deps: unknown, args: { item: import("@/features/drive/lib/item").DriveItem }) => {
			harness.uploads++
			harness.uploaded.push(args.item.data.uuid)

			return Promise.resolve(
				harness.fail ? { status: "error", dto: { species: "plain", message: "offline" } } : { status: "success", item: args.item }
			)
		}
	}
})

// The spreadsheet viewer's double: hands the overlay a save source writing when the test says, reports unsaved
// edits, and keeps the overlay's autosave request for the test to make.
function source(options?: unknown): Promise<{ bytes: Uint8Array; commit: () => void }> {
	harness.asked.push(options)

	const written = shown?.item

	return new Promise((resolve, reject) => {
		harness.write = {
			resolve: bytes => {
				resolve({
					bytes,
					commit: () => {
						harness.commits++

						// A viewer that left the slot meanwhile reports nothing.
						if (shown?.item === written) {
							dirtyChange?.(false)
						}
					}
				})
			},
			reject
		}
	})
}

let dirtyChange: ((dirty: boolean) => void) | undefined
let autosave: (() => boolean) | undefined
// What the overlay shows in the slot.
let shown: { item: DriveItem; editable: boolean | undefined; onOpenFile: ((item: DriveItem) => void) | undefined } | undefined

vi.mock("@/features/spreadsheet/sheetViewer", () => ({
	SheetViewer: ({
		item,
		editable,
		saveRef,
		onDirtyChange,
		onAutosave,
		onOpenFile
	}: {
		item: DriveItem
		editable?: boolean
		saveRef: { current: unknown }
		onDirtyChange: (dirty: boolean) => void
		onAutosave?: () => boolean
		onOpenFile?: (item: DriveItem) => void
	}) => {
		useEffect(() => {
			shown = { item, editable, onOpenFile }
		})
		useEffect(() => {
			saveRef.current = source
			dirtyChange = onDirtyChange
			autosave = onAutosave
			onDirtyChange(true)
		}, [saveRef, onDirtyChange, onAutosave])

		return null
	}
}))

import "@/lib/i18n"
import { registerAllActions } from "@/lib/keymap/actions"
import { usePreviewUnsavedGuardStore } from "@/features/preview/store/usePreviewUnsavedGuard"
import { narrowItem, type DriveItem } from "@/features/drive/lib/item"
import { PreviewOverlay } from "@/features/preview/components/previewOverlay"
import { SaveRefusedError } from "@/features/drive/lib/previewSave.logic"
import { emitPreviewItemRemoved } from "@/features/preview/lib/previewReconcile"
import { preview } from "@/locales/en/preview"

registerAllActions()

const XLSX_MIME = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"

function budget(uuid: DriveItem["data"]["uuid"] = "11111111-1111-1111-1111-111111111111", name = "budget.xlsx", mime = XLSX_MIME) {
	return narrowItem({
		uuid,
		stableUUID: undefined,
		parent: "22222222-2222-2222-2222-222222222222",
		size: 1_024n,
		favorited: false,
		region: "de-1",
		bucket: "filen-1",
		timestamp: 1_700_000_000_000n,
		chunks: 1n,
		canMakeThumbnail: false,
		meta: {
			type: "decoded",
			data: {
				name,
				mime,
				modified: 1_700_000_000_000n,
				size: 1_024n,
				key: "key",
				version: 2
			}
		}
	})
}

beforeEach(() => {
	harness.write = null
	harness.uploads = 0
	harness.uploaded = []
	harness.fail = false
	harness.commits = 0
	harness.asked = []
	autosave = undefined
	shown = undefined
	usePreviewUnsavedGuardStore.setState({ dirty: false, logoutRequest: null })
})

afterEach(() => {
	cleanup()
	usePreviewUnsavedGuardStore.setState({ dirty: false, logoutRequest: null })
})

describe("PreviewOverlay — a spreadsheet's idle autosave", () => {
	it("saves through the overlay, refuses a second while one is in flight, and a sign-out waits for it", async () => {
		const onClose = vi.fn()

		render(
			createElement(PreviewOverlay, {
				variant: "drive" as const,
				items: [budget()],
				index: 0,
				onStep: vi.fn(),
				onClose,
				onItemRemoved: vi.fn()
			})
		)

		await screen.findByRole("button", { name: "Save" })
		await waitFor(() => {
			expect(autosave).toBeDefined()
		})

		let started = false

		act(() => {
			started = autosave?.() === true
		})
		expect(started).toBe(true)
		await waitFor(() => {
			expect(harness.write).not.toBeNull()
		})
		// One save at a time: the next pause tries again.
		act(() => {
			started = autosave?.() === true
		})
		expect(started).toBe(false)

		const resolve = vi.fn()

		act(() => {
			usePreviewUnsavedGuardStore.setState({ logoutRequest: { resolve } })
		})
		expect(screen.queryByRole("alertdialog")).toBeNull()
		expect(resolve).not.toHaveBeenCalled()

		await act(async () => {
			harness.write?.resolve(new Uint8Array([1, 2, 3]))
			await Promise.resolve()
		})
		await waitFor(() => {
			expect(resolve).toHaveBeenCalledExactlyOnceWith(true)
		})
		expect(harness.uploads).toBe(1)
		expect(harness.commits).toBe(1)
		expect(onClose).toHaveBeenCalled()
	})
})

describe("PreviewOverlay — a spreadsheet's edits written as a new file", () => {
	it("tells the editor its view is replaced after that write, and not after a save", async () => {
		const items = [budget()]

		render(
			createElement(PreviewOverlay, {
				variant: "drive" as const,
				items,
				index: 0,
				onStep: vi.fn(),
				onClose: vi.fn(),
				onItemRemoved: vi.fn()
			})
		)
		await screen.findByRole("button", { name: "Save" })
		fireEvent.click(screen.getByRole("button", { name: "Save" }))
		await waitFor(() => {
			expect(harness.asked).toEqual([{ auto: false, leaving: false }])
		})
		await act(async () => {
			harness.write?.reject(new SaveRefusedError("previewSheetTextUnsent"))
			await new Promise(resolve => setTimeout(resolve, 0))
		})

		act(() => {
			emitPreviewItemRemoved("11111111-1111-1111-1111-111111111111")
		})
		fireEvent.click(await screen.findByRole("button", { name: preview.previewRemoteSaveAsNew }))
		await waitFor(() => {
			expect(harness.asked).toEqual([
				{ auto: false, leaving: false },
				{ auto: false, leaving: true }
			])
		})
		await act(async () => {
			harness.write?.reject(new SaveRefusedError("previewSheetTextUnsent"))
			await new Promise(resolve => setTimeout(resolve, 0))
		})
		await waitFor(() => {
			expect(screen.queryByRole("alertdialog")).toBeNull()
		})
		expect(harness.uploads).toBe(0)
	})
})

describe("PreviewOverlay — a text file's .xlsx copy opened while the file is being saved", () => {
	const copy = budget("33333333-3333-3333-3333-333333333333", "data.xlsx")

	async function copyOpenedDuringSave(): Promise<void> {
		render(
			createElement(PreviewOverlay, {
				variant: "drive" as const,
				items: [budget("11111111-1111-1111-1111-111111111111", "data.csv", "text/csv")],
				index: 0,
				onStep: vi.fn(),
				onClose: vi.fn(),
				onItemRemoved: vi.fn()
			})
		)
		await screen.findByRole("button", { name: "Save" })
		await waitFor(() => {
			expect(autosave).toBeDefined()
		})
		act(() => {
			expect(autosave?.()).toBe(true)
		})
		await waitFor(() => {
			expect(harness.write).not.toBeNull()
		})
		act(() => {
			shown?.onOpenFile?.(copy)
		})
		await waitFor(() => {
			expect(shown).toMatchObject({ item: copy, editable: true })
		})
	}

	async function finishWrite(): Promise<void> {
		const write = harness.write

		harness.write = null

		await act(async () => {
			write?.resolve(new Uint8Array([1, 2, 3]))
			await new Promise(resolve => setTimeout(resolve, 0))
		})
	}

	it("stays on the copy, editable, once the save lands", async () => {
		await copyOpenedDuringSave()
		await finishWrite()

		expect(harness.uploaded).toEqual(["11111111-1111-1111-1111-111111111111"])
		expect(shown).toMatchObject({ item: copy, editable: true })
	})

	it("runs a save of the copy's own edits, asked for meanwhile, on the copy", async () => {
		await copyOpenedDuringSave()
		act(() => {
			expect(autosave?.()).toBe(false)
		})
		await finishWrite()
		await waitFor(() => {
			expect(harness.write).not.toBeNull()
		})
		await finishWrite()

		expect(harness.uploaded).toEqual(["11111111-1111-1111-1111-111111111111", copy.data.uuid])
		expect(shown).toMatchObject({ item: copy, editable: true })
	})
})
