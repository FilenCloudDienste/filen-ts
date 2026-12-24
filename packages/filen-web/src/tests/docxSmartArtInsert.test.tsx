// @vitest-environment happy-dom

import "@/tests/support/officeKeys"
import { useState } from "react"
import { afterEach, describe, expect, it, vi } from "vitest"
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { DOCX_EDITOR_COMMANDS, NO_REVIEW, NO_VALUES, type DocxEditorSnapshot } from "@filen/office/core/docx/edit"
import type { PagedEditor } from "@filen/office/core/docx/paged"
import type { DocxEditingHost } from "@filen/office/dom/docx/editing"
import { slotCommands, type DocxInputRequest } from "@/features/preview/components/docxEditor.logic"
import "@/lib/i18n"

// Insert ▸ SmartArt from its menu to the dialog, through the hook that shows the dialogs for the input channel.

vi.mock("@/lib/log", () => ({ log: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() } }))
vi.mock("@/lib/sdk/client", () => ({ sdkApi: {} }))
vi.mock("@/features/preview/lib/previewCache", () => ({ loadPreviewBytes: vi.fn() }))
vi.mock("@filen/office/react/docx", async () => ({
	...(await vi.importActual<typeof import("@filen/office/react/docx")>("@filen/office/react/docx")),
	docxSmartArtPreview: () => Promise.resolve(undefined)
}))

const { useDocxImageInsert } = await import("@/features/preview/components/docxImageInsert")
const { SmartArtMenu } = await import("@/features/preview/components/docxInsertMenu")

const SNAPSHOT: DocxEditorSnapshot = {
	version: 1,
	readOnly: false,
	readOnlyReasons: [],
	dirty: false,
	canUndo: false,
	canRedo: false,
	selection: { empty: true, from: 1, to: 1, locked: null, paragraphs: 1 },
	formats: { bold: "off", italic: "off", underline: "off", strike: "off" },
	paragraph: { style: "normal", styleName: null, styleId: null, characterStyleId: null, align: "start", list: "none", level: null },
	values: NO_VALUES,
	context: {
		story: { kind: "body", index: 0 },
		table: null,
		drawing: null,
		drawings: null,
		control: null,
		field: null,
		link: null,
		comment: null,
		equation: null
	},
	review: NO_REVIEW,
	enabled: Object.fromEntries(DOCX_EDITOR_COMMANDS.map(command => [command.type, true])) as DocxEditorSnapshot["enabled"]
}

const editor = {} as unknown as PagedEditor
const host = {} as DocxEditingHost
const handleRef = { current: null }

function Ribbon({ execute, take }: { execute: () => void; take: boolean }) {
	const [request, setRequest] = useState<DocxInputRequest | null>(null)
	const requestInput = (type: DocxInputRequest["type"], detail?: string): void => {
		setRequest({ type, nonce: 1, ...(detail === undefined ? {} : { detail }) })
	}
	const { dialogs } = useDocxImageInsert({
		host,
		editor,
		handleRef,
		snapshot: SNAPSHOT,
		readOnly: false,
		execute,
		surface: "pages",
		inputRequest: take ? request : null,
		requestInput,
		onInputDone: () => {
			setRequest(null)
		}
	})

	return (
		<>
			<SmartArtMenu
				commands={slotCommands("insert")}
				snapshot={SNAPSHOT}
				readOnly={false}
				execute={execute}
				requestInput={requestInput}
			/>
			{dialogs}
		</>
	)
}

async function pickLayout(): Promise<void> {
	fireEvent.click(screen.getByRole("button", { name: "Insert a SmartArt graphic" }))
	fireEvent.click(await screen.findByRole("menuitem", { name: "Basic list" }))
}

afterEach(() => {
	cleanup()
})

describe("Insert ▸ SmartArt", () => {
	it("asks for the text of the layout picked and inserts it", async () => {
		const execute = vi.fn()

		render(
			<Ribbon
				execute={execute}
				take
			/>
		)
		await pickLayout()
		fireEvent.change(await screen.findByLabelText("Text"), { target: { value: "One\n\tTwo" } })
		fireEvent.click(screen.getByRole("button", { name: "Insert" }))

		expect(execute).toHaveBeenLastCalledWith({
			type: "smartArt.insert",
			layout: expect.stringContaining("list-basic") as string,
			text: "One\n\tTwo"
		})
		await waitFor(() => {
			expect(screen.queryByRole("dialog")).toBeNull()
		})
	})

	it("gives the focus back to where it was before the menu opened", async () => {
		const area = document.createElement("textarea")

		document.body.append(area)
		area.focus()
		// The menu on its own: a dialog shown would take the focus.
		render(
			<Ribbon
				execute={vi.fn()}
				take={false}
			/>
		)
		await pickLayout()
		await waitFor(() => {
			expect(screen.queryByRole("menu")).toBeNull()
		})

		expect(document.activeElement).toBe(area)
		area.remove()
	})
})
