// @vitest-environment jsdom

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest"
import { cleanup, fireEvent, render, screen } from "@testing-library/react"
import { createElement } from "react"
import type { PagedEditor } from "@filen/office/core/docx/paged"
import { DocxCaptionDialog, DocxCrossReferenceDialog, DocxIndexEntryDialog } from "@/features/preview/components/docxReferenceDialogs"
import { stubElementSize } from "@/tests/stubElementSize"

const targets = vi.hoisted(() => ({
	headings: [{ pos: 0, number: "1", text: "Methods" }],
	numbered: [],
	captions: [{ pos: 20, label: "Figure", text: "Figure 1: Results", numberEnd: 30 }],
	labels: ["Figure", "Table", "Equation"],
	notes: [
		{ pos: 40, kind: "footnote", label: "†" },
		{ pos: 50, kind: "endnote", label: "i" }
	],
	bookmarks: []
}))
const refusal = vi.hoisted(() => ({ value: undefined as "body" | "self" | undefined }))
const opendocument = vi.hoisted(() => ({ value: false }))
const bodyWalks = vi.hoisted(() => ({ count: 0 }))

vi.mock("@filen/office/core/docx/paged", () => ({
	docxReferenceTargets: () => {
		bodyWalks.count++

		return targets
	},
	docxBookmarks: () => [{ name: "Total" }, { name: "bookmark=id.30j0zll" }, { name: "Two words" }],
	docxCaptionLabels: () => targets.labels,
	commandHeldOf: (_editor: unknown, command: { show: string; hyperlink: boolean; position: boolean }) =>
		!opendocument.value || (command.show === "page" && command.hyperlink && !command.position)
}))
// A native select in place of the popup one (jsdom has no layout for it to open in).
vi.mock("@/features/preview/components/docxFields", async importOriginal => ({
	...(await importOriginal<typeof import("@/features/preview/components/docxFields")>()),
	DocxChoiceField: (props: {
		label: string
		value: string
		items: readonly { value: string; label: string }[]
		onChange: (value: string) => void
	}) =>
		createElement(
			"select",
			{
				"aria-label": props.label,
				value: props.value,
				onChange: (event: { target: { value: string } }) => {
					props.onChange(event.target.value)
				}
			},
			props.items.map(item => createElement("option", { key: item.value, value: item.value }, item.label))
		)
}))
vi.mock("@filen/office/core/docx/edit", async importOriginal => ({
	...(await importOriginal<typeof import("@filen/office/core/docx/edit")>()),
	crossReferenceRefusal: () => refusal.value
}))

let restoreSize: () => void = () => undefined

beforeAll(() => {
	restoreSize = stubElementSize({ clientHeight: 224, clientWidth: 400 })
})

afterAll(() => {
	restoreSize()
})

afterEach(() => {
	cleanup()
	refusal.value = undefined
	opendocument.value = false
	bodyWalks.count = 0
})

function formOf(element: HTMLElement): HTMLFormElement {
	const form = element.closest("form")

	if (form === null) throw new Error("no form")

	return form
}

const session = { state: { doc: { resolve: () => ({ parent: { isTextblock: false } }) }, selection: { from: 0, to: 0 } } }
const editor = { session, body: { session } } as unknown as PagedEditor

describe("References dialogs", () => {
	it("inserts a cross-reference to the heading picked, as a hyperlink to its text", () => {
		const run = vi.fn(() => true)
		const close = vi.fn()

		render(createElement(DocxCrossReferenceDialog, { editor, enabled: () => true, run, close }))
		fireEvent.click(screen.getByRole("button", { name: "1 Methods" }))
		fireEvent.submit(formOf(screen.getByRole("button", { name: "1 Methods" })))

		expect(run).toHaveBeenCalledWith({
			type: "crossref.insert",
			target: { kind: "paragraph", pos: 0 },
			show: "text",
			hyperlink: true,
			position: false
		})
		expect(close).toHaveBeenCalled()
	})

	it("offers notes by the marks the page shows", () => {
		const run = vi.fn(() => true)

		render(createElement(DocxCrossReferenceDialog, { editor, enabled: () => true, run, close: () => undefined }))
		fireEvent.change(screen.getByRole("combobox", { name: "previewDocxRefKind" }), { target: { value: "footnote" } })
		expect(screen.getByRole("button", { name: "†" })).toBeTruthy()
		fireEvent.change(screen.getByRole("combobox", { name: "previewDocxRefKind" }), { target: { value: "endnote" } })
		fireEvent.click(screen.getByRole("button", { name: "i" }))
		fireEvent.submit(formOf(screen.getByRole("button", { name: "i" })))
		expect(run).toHaveBeenCalledWith({
			type: "crossref.insert",
			target: { kind: "note", pos: 50 },
			show: "note",
			hyperlink: true,
			position: false
		})
	})

	it("offers above/below for a page number", () => {
		const run = vi.fn(() => true)

		render(createElement(DocxCrossReferenceDialog, { editor, enabled: () => true, run, close: () => undefined }))
		fireEvent.click(screen.getByRole("button", { name: "1 Methods" }))
		fireEvent.change(screen.getByRole("combobox", { name: "previewDocxRefShow" }), { target: { value: "page" } })
		fireEvent.click(screen.getByRole("switch", { name: "previewDocxRefIncludePosition" }))
		fireEvent.submit(formOf(screen.getByRole("button", { name: "1 Methods" })))

		expect(run).toHaveBeenCalledWith({
			type: "crossref.insert",
			target: { kind: "paragraph", pos: 0 },
			show: "page",
			hyperlink: true,
			position: true
		})
	})

	it("offers the page number alone, as a link, where the document holds no other reference", () => {
		const run = vi.fn(() => true)

		opendocument.value = true
		render(createElement(DocxCrossReferenceDialog, { editor, enabled: () => true, run, close: () => undefined }))
		expect(screen.getAllByRole("option").map(option => option.getAttribute("value"))).not.toContain("text")
		expect(screen.queryByRole("switch", { name: "previewDocxRefHyperlink" })).toBeNull()
		expect(screen.queryByRole("switch", { name: "previewDocxRefIncludePosition" })).toBeNull()

		fireEvent.click(screen.getByRole("button", { name: "1 Methods" }))
		fireEvent.submit(formOf(screen.getByRole("button", { name: "1 Methods" })))
		expect(run).toHaveBeenCalledWith({
			type: "crossref.insert",
			target: { kind: "paragraph", pos: 0 },
			show: "page",
			hyperlink: true,
			position: false
		})
	})

	it("says why a reference cannot go inside the text it refers to, and does not insert it", () => {
		const run = vi.fn(() => true)

		refusal.value = "self"
		render(createElement(DocxCrossReferenceDialog, { editor, enabled: () => true, run, close: () => undefined }))
		fireEvent.click(screen.getByRole("button", { name: "1 Methods" }))
		expect(screen.getByText("previewDocxRefSelf")).toBeTruthy()
		fireEvent.submit(formOf(screen.getByRole("button", { name: "1 Methods" })))
		expect(run).not.toHaveBeenCalled()
	})

	it("offers bookmarks alone outside the body, without walking the body", () => {
		const run = vi.fn(() => true)
		const note = { session: { ...session }, body: { session } } as unknown as PagedEditor

		render(createElement(DocxCrossReferenceDialog, { editor: note, enabled: () => true, run, close: () => undefined }))
		expect(bodyWalks.count).toBe(0)
		fireEvent.click(screen.getByRole("button", { name: "Total" }))
		fireEvent.submit(formOf(screen.getByRole("button", { name: "Total" })))
		expect(run).toHaveBeenCalledWith({
			type: "crossref.insert",
			target: { kind: "bookmark", name: "Total" },
			show: "text",
			hyperlink: true,
			position: false
		})
	})

	it("offers the bookmarks a field code can name, whatever producer named them", () => {
		const run = vi.fn(() => true)
		const note = { session: { ...session }, body: { session } } as unknown as PagedEditor

		render(createElement(DocxCrossReferenceDialog, { editor: note, enabled: () => true, run, close: () => undefined }))
		expect(screen.queryByRole("button", { name: "Two words" })).toBeNull()
		fireEvent.click(screen.getByRole("button", { name: "bookmark=id.30j0zll" }))
		fireEvent.submit(formOf(screen.getByRole("button", { name: "bookmark=id.30j0zll" })))
		expect(run).toHaveBeenCalledWith({
			type: "crossref.insert",
			target: { kind: "bookmark", name: "bookmark=id.30j0zll" },
			show: "text",
			hyperlink: true,
			position: false
		})
	})

	it("refuses an index entry holding a colon or a quote", () => {
		const run = vi.fn(() => true)

		render(createElement(DocxIndexEntryDialog, { editor, enabled: () => true, run, close: () => undefined }))

		const input = screen.getAllByRole("textbox")[0] as HTMLInputElement

		fireEvent.change(input, { target: { value: 'a"b' } })
		fireEvent.submit(formOf(input))
		expect(run).not.toHaveBeenCalled()
		fireEvent.change(input, { target: { value: "Fruit" } })
		fireEvent.submit(formOf(input))
		expect(run).toHaveBeenCalledWith({ type: "index.mark", entry: "Fruit" })
	})

	it("says why a new caption label is refused, on its own field", () => {
		const run = vi.fn(() => true)

		render(createElement(DocxCaptionDialog, { editor, enabled: () => true, run, close: () => undefined }))

		const input = screen.getByRole("textbox", { name: "previewDocxCaptionNewLabel" })

		expect(screen.queryByRole("alert")).toBeNull()

		for (const label of ["Fig.", "1st"]) {
			fireEvent.change(input, { target: { value: label } })
			expect(screen.getByRole("alert").textContent).toBe("previewDocxCaptionLabelInvalid")
			expect(input.getAttribute("aria-invalid")).toBe("true")
			expect(input.closest("[data-invalid]")).not.toBeNull()
		}

		// Cleared or only spaces: the label chosen is used.
		for (const label of ["Plate", " ", ""]) {
			fireEvent.change(input, { target: { value: label } })
			expect(screen.queryByRole("alert")).toBeNull()
			expect(input.getAttribute("aria-invalid")).toBeNull()
		}

		expect(run).not.toHaveBeenCalled()
	})

	it("says why an index entry is refused on the field that holds it", () => {
		render(createElement(DocxIndexEntryDialog, { editor, enabled: () => true, run: () => true, close: () => undefined }))

		const inputs = ["previewDocxIndexEntry", "previewDocxIndexSubentry", "previewDocxIndexSee"].map(name =>
			screen.getByRole("textbox", { name })
		)
		const invalid = (): boolean[] => inputs.map(input => input.getAttribute("aria-invalid") === "true")

		// An empty main entry says nothing, and is not blamed on a field that is right.
		expect(screen.queryByRole("alert")).toBeNull()

		inputs.forEach((input, index) => {
			fireEvent.change(input, { target: { value: "Python: history" } })
			expect(screen.getByRole("alert").textContent).toBe("previewDocxIndexTextInvalid")
			expect(invalid()).toEqual(inputs.map((_, other) => other === index))
			fireEvent.change(input, { target: { value: "Python" } })
			expect(screen.queryByRole("alert")).toBeNull()
			fireEvent.change(input, { target: { value: "" } })
			expect(screen.queryByRole("alert")).toBeNull()
		})
	})
})
