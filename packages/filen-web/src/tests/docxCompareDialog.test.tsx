// @vitest-environment happy-dom

import { afterEach, describe, expect, it, vi } from "vitest"
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import type { PagedEditor } from "@filen/office/core/docx/paged"
import { DocxCompareDialog } from "@/features/preview/components/docxCompareDialog"
import "@/lib/i18n"

const reads = vi.hoisted(() => ({
	outcome: "changes" as "same" | "kept" | "changes" | "tooLarge",
	// The worker's read of a revised document: unreadable unless a test says otherwise.
	paragraphs: vi.fn(
		(
			_bytes: Uint8Array,
			_from: string,
			_options: { readonly signal?: AbortSignal; readonly owned?: boolean }
		): Promise<{ kind: "paragraphs"; paragraphs: string[] } | { kind: "unreadable" } | { kind: "aborted" }> =>
			Promise.resolve({ kind: "unreadable" })
	)
}))

vi.mock("@/features/preview/lib/docxEngine", () => ({
	docxConvert: { paragraphs: reads.paragraphs }
}))

vi.mock("@filen/encoding-detect", () => ({
	EncodingDetector: { instantiate: () => Promise.resolve({ guess: () => "windows-1252" }) }
}))

vi.mock("@filen/office/core/docx/edit", async () => ({
	...(await vi.importActual<typeof import("@filen/office/core/docx/edit")>("@filen/office/core/docx/edit")),
	compareOutcome: () => reads.outcome
}))

// Review ▸ Compare: the chosen revised version's paragraphs run review.compare; an identical one, or one that
// cannot be read, says so instead.

const editor = { body: { session: {} } } as unknown as PagedEditor

function choose(name: string, content: string | Uint8Array<ArrayBuffer>): void {
	const input = document.querySelector<HTMLInputElement>('input[type="file"]')

	if (input === null) throw new Error("no file input")

	fireEvent.change(input, { target: { files: [new File([content], name)] } })
}

describe("DocxCompareDialog", () => {
	afterEach(() => {
		cleanup()
		reads.outcome = "changes"
		reads.paragraphs.mockClear()
		vi.unstubAllGlobals()
	})

	it("reads a revised document in the document worker, and ends the read when closed", async () => {
		const run = vi.fn(() => true)
		const close = vi.fn()

		reads.paragraphs.mockImplementationOnce(() => Promise.resolve({ kind: "paragraphs", paragraphs: ["Revised"] }))
		render(
			<DocxCompareDialog
				editor={editor}
				enabled
				run={run}
				close={close}
			/>
		)
		choose("revised.docx", "PK")

		await waitFor(() => {
			expect(close).toHaveBeenCalled()
		})
		expect(reads.paragraphs).toHaveBeenCalledWith(expect.any(Uint8Array), "docx", expect.objectContaining({ owned: true }))
		expect(run).toHaveBeenCalledWith({ type: "review.compare", paragraphs: ["Revised"] })

		cleanup()

		let signal: AbortSignal | undefined

		reads.paragraphs.mockImplementationOnce((_bytes, _from, options) => {
			signal = options.signal

			return new Promise(() => undefined)
		})

		const later = vi.fn(() => true)

		render(
			<DocxCompareDialog
				editor={editor}
				enabled
				run={later}
				close={vi.fn()}
			/>
		)
		choose("revised.odt", "odt")
		await waitFor(() => {
			expect(signal).toBeDefined()
		})
		expect(signal?.aborted).toBe(false)
		for (const button of screen.getAllByRole("button", { name: "Close" })) fireEvent.click(button)
		expect(signal?.aborted).toBe(true)
		expect(later).not.toHaveBeenCalled()
	})

	it("compares a plain text version line by line, then closes", async () => {
		const run = vi.fn(() => true)
		const close = vi.fn()

		render(
			<DocxCompareDialog
				editor={editor}
				enabled
				run={run}
				close={close}
			/>
		)
		choose("revised.txt", "One\r\nTwo\n")

		await waitFor(() => {
			expect(close).toHaveBeenCalled()
		})
		expect(run).toHaveBeenCalledWith({ type: "review.compare", paragraphs: ["One", "Two"] })
	})

	it.each([
		["UTF-16", new Uint8Array(Uint16Array.from("\ufeffCaf\u00e9 costs\r\nplain line", char => char.charCodeAt(0)).buffer)],
		["a codepage", Uint8Array.from("Caf\u00e9 costs\r\nplain line", char => char.charCodeAt(0))]
	])("reads a plain text version in %s", async (_name, bytes) => {
		vi.stubGlobal("fetch", () => Promise.resolve(new Response()))
		vi.stubGlobal("WebAssembly", { ...WebAssembly, compileStreaming: () => Promise.resolve({}) })

		const run = vi.fn(() => true)

		render(
			<DocxCompareDialog
				editor={editor}
				enabled
				run={run}
				close={vi.fn()}
			/>
		)
		choose("revised.txt", bytes)

		await waitFor(() => {
			expect(run).toHaveBeenCalledWith({ type: "review.compare", paragraphs: ["Café costs", "plain line"] })
		})
	})

	it("says when the texts are the same", async () => {
		reads.outcome = "same"

		const run = vi.fn(() => true)

		render(
			<DocxCompareDialog
				editor={editor}
				enabled
				run={run}
				close={vi.fn()}
			/>
		)
		choose("revised.txt", "One")

		expect(await screen.findByText("The documents have the same text.")).toBeTruthy()
		expect(run).not.toHaveBeenCalled()
	})

	it("says when the documents differ in too many places", async () => {
		reads.outcome = "tooLarge"

		const run = vi.fn(() => true)

		render(
			<DocxCompareDialog
				editor={editor}
				enabled
				run={run}
				close={vi.fn()}
			/>
		)
		choose("revised.txt", "One")

		expect(await screen.findByText("The documents differ in too many places to compare.")).toBeTruthy()
		expect(run).not.toHaveBeenCalled()
	})

	it("drops the comparison when closed while the file is read", async () => {
		const run = vi.fn(() => true)
		const close = vi.fn()

		render(
			<DocxCompareDialog
				editor={editor}
				enabled
				run={run}
				close={close}
			/>
		)
		choose("revised.txt", "One\nTwo")
		for (const button of screen.getAllByRole("button", { name: "Close" })) fireEvent.click(button)

		await new Promise(resolve => setTimeout(resolve, 20))
		expect(close).toHaveBeenCalled()
		expect(run).not.toHaveBeenCalled()
	})

	it("refuses a file it cannot read as a document", async () => {
		const run = vi.fn(() => true)

		render(
			<DocxCompareDialog
				editor={editor}
				enabled
				run={run}
				close={vi.fn()}
			/>
		)
		choose("revised.odt", "not a document")

		expect(await screen.findByText("This file can't be compared with the document.")).toBeTruthy()
		choose("picture.png", "x")
		expect(run).not.toHaveBeenCalled()
	})

	it("stays open and says so when no difference could be recorded, running nothing", async () => {
		reads.outcome = "kept"

		const run = vi.fn(() => true)
		const close = vi.fn()

		render(
			<DocxCompareDialog
				editor={editor}
				enabled
				run={run}
				close={close}
			/>
		)
		choose("revised.txt", "One")

		expect(await screen.findByText("This file can't be compared with the document.")).toBeTruthy()
		expect(run).not.toHaveBeenCalled()
		expect(close).not.toHaveBeenCalled()
	})

	it("stays open and says so when the command is refused", async () => {
		const run = vi.fn(() => false)
		const close = vi.fn()

		render(
			<DocxCompareDialog
				editor={editor}
				enabled
				run={run}
				close={close}
			/>
		)
		choose("revised.txt", "One")

		expect(await screen.findByText("This file can't be compared with the document.")).toBeTruthy()
		expect(run).toHaveBeenCalled()
		expect(close).not.toHaveBeenCalled()
	})
})
