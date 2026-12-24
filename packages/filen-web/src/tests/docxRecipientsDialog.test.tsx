// @vitest-environment happy-dom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import type { MergeRecipients } from "@filen/office/core/docx/edit"
import type { PagedEditor } from "@filen/office/core/docx/paged"
import "@/lib/i18n"

// The mail merge dialogs that stay open after a command: Select Recipients reads its file in the file's encoding, and
// both keep the focus on a control of theirs that can still be used.

const merge = vi.hoisted(() => ({
	recipients: undefined as MergeRecipients | undefined,
	record: -1
}))

vi.mock("@filen/office/core/docx/edit", async () => ({
	...(await vi.importActual<typeof import("@filen/office/core/docx/edit")>("@filen/office/core/docx/edit")),
	mergeRecipients: () => merge.recipients,
	mergeRecord: () => merge.record
}))
vi.mock("@filen/encoding-detect", () => ({
	EncodingDetector: { instantiate: () => Promise.resolve({ guess: () => "windows-1252" }) }
}))

const { DocxMergePreviewDialog, DocxRecipientsDialog } = await import("@/features/preview/components/docxCitationDialogs")

const editor = { body: { session: { context: {} } } } as unknown as PagedEditor

function list(records: number): MergeRecipients {
	return { fields: ["Name"], records: Array.from({ length: records }, (_, index) => [`Name ${String(index)}`]) }
}

// "Name;Straße\r\nMüller;A 1", one byte a character.
const LEGACY = Uint8Array.from("Name;Stra\u00dfe\r\nM\u00fcller;A 1", char => char.charCodeAt(0))

function utf16(text: string): Uint8Array<ArrayBuffer> {
	const units = Uint16Array.from(`\ufeff${text}`, char => char.charCodeAt(0))

	return new Uint8Array(units.buffer)
}

function renderRecipients() {
	const run = vi.fn((value: object) => {
		merge.recipients = "text" in value && value.text !== "" ? list(1) : undefined

		return true
	})

	render(
		<DocxRecipientsDialog
			editor={editor}
			enabled={() => true}
			run={run}
			close={vi.fn()}
		/>
	)

	return run
}

function pick(bytes: Uint8Array<ArrayBuffer>): void {
	fireEvent.change(screen.getByLabelText("Recipient list"), { target: { files: [new File([bytes], "list.csv")] } })
}

beforeEach(() => {
	vi.stubGlobal("fetch", () => Promise.resolve(new Response()))
	vi.stubGlobal("WebAssembly", { ...WebAssembly, compileStreaming: () => Promise.resolve({}) })
})

afterEach(() => {
	cleanup()
	vi.unstubAllGlobals()
	merge.recipients = undefined
	merge.record = -1
})

describe("DocxRecipientsDialog", () => {
	it.each([
		["a codepage", LEGACY, "Name;Straße\r\nMüller;A 1"],
		["UTF-16", utf16("Name\tStraße\r\nMüller\tA 1"), "Name\tStraße\r\nMüller\tA 1"],
		["UTF-8", new TextEncoder().encode("Name;Straße\r\nMüller;A 1"), "Name;Straße\r\nMüller;A 1"]
	])("reads a list in %s", async (_name, bytes, text) => {
		const run = renderRecipients()

		pick(bytes)

		expect(await screen.findByText("Recipients: 1, fields: 1.")).toBeTruthy()
		expect(run.mock.calls.map(call => call[0])).toEqual([{ type: "merge.recipients", text }])
	})

	it("keeps the focus in the dialog once a list is loaded or removed", async () => {
		const run = renderRecipients()

		pick(LEGACY)

		await waitFor(() => {
			expect(document.activeElement).toBe(screen.getByRole("button", { name: "Done" }))
		})
		expect(run).toHaveBeenLastCalledWith(expect.anything(), { keepFocus: true })

		const remove = screen.getByRole("button", { name: "Remove list" })

		remove.focus()
		fireEvent.click(remove)

		expect(run).toHaveBeenLastCalledWith({ type: "merge.recipients", text: "" }, { keepFocus: true })
		expect(screen.queryByRole("button", { name: "Remove list" })).toBeNull()
		expect(document.activeElement).toBe(screen.getByLabelText("Recipient list"))
	})
})

describe("DocxMergePreviewDialog", () => {
	it("keeps the focus on the step button, on the other one at either end of the list", () => {
		merge.recipients = list(3)
		merge.record = 0

		const run = vi.fn(() => true)

		render(
			<DocxMergePreviewDialog
				editor={editor}
				enabled={() => true}
				run={run}
				close={vi.fn()}
			/>
		)

		const previous = screen.getByRole("button", { name: "Previous" })
		const next = screen.getByRole("button", { name: "Next" })

		next.focus()
		fireEvent.click(next)
		expect(run).toHaveBeenLastCalledWith({ type: "merge.preview", record: 1 }, { keepFocus: true })
		expect(document.activeElement).toBe(next)

		fireEvent.click(next)
		expect(next.hasAttribute("disabled")).toBe(true)
		expect(document.activeElement).toBe(previous)

		fireEvent.click(previous)
		fireEvent.click(previous)
		expect(run).toHaveBeenLastCalledWith({ type: "merge.preview", record: 0 }, { keepFocus: true })
		expect(previous.hasAttribute("disabled")).toBe(true)
		expect(document.activeElement).toBe(next)
	})
})
