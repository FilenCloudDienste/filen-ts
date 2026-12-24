// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { createElement, useEffect, useState } from "react"
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { onlineManager, QueryClient } from "@tanstack/react-query"
import { blankDocx, retypePackage } from "@filen/office/core/templates"
import type { ConvertedCopyOutcome } from "@/features/drive/lib/convertedCopy"
import type { DocxTemplateControl } from "@/features/preview/components/docxFileMenu"
import type { DocxEditingProps } from "@/features/preview/components/docxViewer"
import { common } from "@/locales/en/common"
import { createTestQueryClient, queryClientWrapper } from "@/tests/testQueryClient"

// The Word viewer in the overlay's slot: a rename keeps the open editor and what it was opened as, a document held in
// the worker is opened once, and a document made from a template takes the slot only over nothing unsaved.

const state = vi.hoisted(() => ({
	files: new Map<string, Uint8Array>(),
	unmounts: 0,
	formats: [] as string[],
	hostOpens: 0,
	template: undefined as DocxTemplateControl | undefined,
	type: undefined as ((text: string) => void) | undefined,
	finish: undefined as ((outcome: ConvertedCopyOutcome) => void) | undefined,
	toasts: [] as string[]
}))

vi.mock("@/queries/client", () => ({ queryClient: new QueryClient() }))
vi.mock("sonner", () => ({
	toast: {
		success: (message: string) => state.toasts.push(message),
		error: (message: string) => state.toasts.push(message),
		warning: vi.fn(),
		info: vi.fn(),
		dismiss: vi.fn()
	}
}))
vi.mock("@tanstack/react-router", () => ({
	useBlocker: () => ({ status: "idle" }),
	useNavigate: () => vi.fn(),
	useRouterState: () => "/drive"
}))
vi.mock("@/lib/keymap/useAction", () => ({ useAction: vi.fn(), IN_EDITORS: {}, IN_EDITORS_AND_FIELDS: {} }))
vi.mock("@/lib/useIsOnline", () => ({ useIsOnline: () => true }))
vi.mock("@/features/preview/hooks/usePreviewBytes", () => {
	const plain = new Uint8Array([0x50, 0x4b, 3, 4])

	return {
		usePreviewBytes: (item: DriveItem) => ({
			status: "success",
			bytes: state.files.get(item.data.uuid) ?? plain,
			refetch: () => undefined
		})
	}
})
vi.mock("@/features/preview/lib/fileBytes", () => ({
	loadDriveFileBytes: (item: DriveItem) => Promise.resolve(state.files.get(item.data.uuid) ?? new Uint8Array(0))
}))
vi.mock("@/features/drive/lib/convertedCopy", () => ({
	uploadConvertedCopy: () =>
		new Promise<ConvertedCopyOutcome>(resolve => {
			state.finish = resolve
		})
}))
vi.mock("@/features/preview/lib/docxEngine", () => {
	const session = () => {
		state.hostOpens++

		return {
			objects: () => Promise.resolve([]),
			media: () => Promise.resolve(null),
			locate: () => Promise.resolve(null),
			find: () => Promise.resolve(new Int32Array(0)),
			close: () => undefined
		}
	}
	const open = () =>
		Promise.resolve({
			kind: "opened",
			document: {
				host: session,
				bytes: { size: 4, read: () => Promise.resolve(new Uint8Array(0)) },
				integrity: undefined,
				checkPassword: undefined,
				untranslated: 0,
				macros: false,
				take: () => Promise.resolve(new Uint8Array([1])),
				macroPackage: () => Promise.resolve(new Uint8Array(0)),
				prove: () => Promise.resolve([]),
				release: () => undefined
			}
		})

	return {
		prewarmDocxWorker: () => undefined,
		DOCX_FONT_URLS: {},
		docxHost: session,
		docxRtf: { open },
		docxOdt: { open }
	}
})
vi.mock("@/features/preview/components/rtfDocument", async () => {
	const actual = await vi.importActual<typeof import("@/features/preview/components/rtfDocument")>(
		"@/features/preview/components/rtfDocument"
	)

	return {
		RtfDocument: (props: Parameters<typeof actual.RtfDocument>[0]) => {
			state.formats.push(props.format ?? "rtf")

			return createElement(actual.RtfDocument, props)
		}
	}
})
vi.mock("@/features/preview/components/docxEditor", () => {
	function DocxEditView({
		alt,
		template,
		writable,
		renamed,
		onDirtyChange
	}: { alt: string; template?: DocxTemplateControl } & Pick<DocxEditingProps, "writable" | "renamed" | "onDirtyChange">) {
		const [text, setText] = useState("")

		useEffect(() => {
			state.template = template
			state.type = setText
		}, [template])

		useEffect(
			() => () => {
				state.unmounts++
				state.type = undefined
			},
			[]
		)

		useEffect(() => {
			onDirtyChange(text !== "")
		}, [text, onDirtyChange])

		return createElement(
			"div",
			{ "data-testid": "editor", "data-name": alt, "data-writable": String(writable), "data-renamed": String(renamed) },
			text
		)
	}

	return { DocxEditView, DocxProtectedEditView: DocxEditView }
})

import "@/lib/i18n"
import { registerAllActions } from "@/lib/keymap/actions"
import type { DriveItem } from "@/features/drive/lib/item"
import { DocxViewer } from "@/features/preview/components/docxViewer"
import { PreviewOverlay } from "@/features/preview/components/previewOverlay"
import { usePreviewUnsavedGuardStore } from "@/features/preview/store/usePreviewUnsavedGuard"
import { linkedFileItem, ownedFileItem } from "@/tests/fixtures/sdk"
import { testUuid } from "@/tests/support/uuid"

registerAllActions()

function file(name: string, id = "file"): DriveItem {
	return ownedFileItem(name, "application/octet-stream", { uuid: testUuid(id) })
}

function overlay(items: DriveItem[], index = 0) {
	return createElement(PreviewOverlay, {
		variant: "drive" as const,
		items,
		index,
		onStep: vi.fn(),
		onClose: vi.fn(),
		onItemRemoved: vi.fn()
	})
}

beforeEach(() => {
	state.files.clear()
	state.unmounts = 0
	state.formats = []
	state.hostOpens = 0
	state.template = undefined
	state.type = undefined
	state.finish = undefined
	state.toasts = []
	usePreviewUnsavedGuardStore.setState({ dirty: false, logoutRequest: null })
})

afterEach(() => {
	onlineManager.setOnline(true)
	cleanup()
	usePreviewUnsavedGuardStore.setState({ dirty: false, logoutRequest: null })
})

// Into the editor on screen, once its effects ran.
async function type(text: string): Promise<void> {
	await waitFor(() => {
		expect(state.type).toBeDefined()
	})
	act(() => {
		state.type?.(text)
	})
}

describe("a rename of the open document", () => {
	it.each([
		["letter.rtf", "letter.docx"],
		["letter.rtf", "letter.txt"],
		["letter.rtf", "letter.odt"],
		["letter.odt", "letter.docx"],
		["letter.odt", "letter.rtf"],
		["letter.docx", "letter.odt"],
		["letter.docx", "letter.rtf"]
	])("keeps %s's editor and its edits as %s, read-only until renamed back", async (from, to) => {
		const { rerender } = render(overlay([file(from)]))
		const editor = await screen.findByTestId("editor")

		await type("typed words")
		expect(usePreviewUnsavedGuardStore.getState().dirty).toBe(true)

		rerender(overlay([file(to)]))
		await act(async () => {
			await Promise.resolve()
		})

		expect(screen.getByTestId("editor")).toBe(editor)
		expect(editor.textContent).toBe("typed words")
		expect(state.unmounts).toBe(0)
		expect(editor.dataset).toMatchObject({ name: to, writable: "false", renamed: "true" })
		expect(usePreviewUnsavedGuardStore.getState().dirty).toBe(true)

		rerender(overlay([file(from)]))

		expect(screen.getByTestId("editor")).toBe(editor)
		expect(editor.textContent).toBe("typed words")
		expect(editor.dataset).toMatchObject({ name: from, writable: "true", renamed: "false" })
		// Another format would read the document again.
		expect(new Set(state.formats).size).toBe(from.endsWith(".docx") ? 0 : 1)
	})
})

describe("a document held in the worker, shown only", () => {
	it("is opened once, whatever its host renders again", async () => {
		const item = linkedFileItem("letter.rtf", { size: 4n })
		const viewer = () => (
			<DocxViewer
				item={item}
				alt="letter.rtf"
				onOpenFile={() => undefined}
			/>
		)
		const { rerender } = render(viewer(), { wrapper: queryClientWrapper(createTestQueryClient()) })

		await waitFor(() => {
			expect(state.hostOpens).toBe(1)
		})

		rerender(viewer())
		rerender(viewer())
		await act(async () => {
			await Promise.resolve()
		})

		expect(state.hostOpens).toBe(1)
	})
})

describe("New document from template", () => {
	async function start(items: DriveItem[]): Promise<ReturnType<typeof render>> {
		const template = await retypePackage(await blankDocx({ locale: "en-US" }), "template")

		state.files.set(testUuid("file"), template?.bytes ?? new Uint8Array(0))

		const view = render(overlay(items))

		await waitFor(() => {
			expect(state.template).toBeDefined()
		})
		act(() => {
			state.template?.onSelect()
		})
		await vi.waitFor(() => {
			expect(state.finish).toBeDefined()
		})

		return view
	}

	async function uploaded(): Promise<void> {
		await act(async () => {
			state.finish?.({ status: "saved", item: file("Letter.docx", "made"), name: "Letter.docx" })
			await Promise.resolve()
		})
		await vi.waitFor(() => {
			expect(state.toasts).toHaveLength(1)
		})
	}

	it("says it needs the network offline, making nothing", async () => {
		render(overlay([file("Letter.dotx")]))
		await waitFor(() => {
			expect(state.template).toBeDefined()
		})

		onlineManager.setOnline(false)
		act(() => {
			state.template?.onSelect()
		})

		expect(state.toasts).toEqual([common.offlineActionDisabled])
		expect(state.template?.pending).toBe(false)
	})

	it("opens in the template's place at once when nothing was edited", async () => {
		await start([file("Letter.dotx")])
		await uploaded()

		expect(screen.getByTestId("editor").dataset["name"]).toBe("Letter.docx")
		expect(screen.queryByRole("alertdialog")).toBeNull()
	})

	it("asks first about edits made to the template while it was uploaded", async () => {
		await start([file("Letter.dotx")])

		const editor = screen.getByTestId("editor")

		await type("typed meanwhile")
		await uploaded()
		await screen.findByRole("alertdialog", { name: "Unsaved changes" })

		expect(screen.getByTestId("editor")).toBe(editor)
		expect(editor.textContent).toBe("typed meanwhile")

		fireEvent.click(screen.getByRole("button", { name: "Discard" }))

		await vi.waitFor(() => {
			expect(screen.getByTestId("editor").dataset["name"]).toBe("Letter.docx")
		})
	})

	it("leaves another file stepped to meanwhile on screen, and the template in its slot", async () => {
		const items = [file("Letter.dotx"), file("other.docx", "other")]
		const { rerender } = await start(items)

		rerender(overlay(items, 1))
		await vi.waitFor(() => {
			expect(screen.getByTestId("editor").dataset["name"]).toBe("other.docx")
		})
		await type("typed in the other")
		await uploaded()

		expect(screen.getByTestId("editor").dataset["name"]).toBe("other.docx")
		expect(screen.queryByRole("alertdialog")).toBeNull()

		await type("")
		rerender(overlay(items, 0))

		expect((await screen.findByTestId("editor")).dataset["name"]).toBe("Letter.dotx")
	})
})
