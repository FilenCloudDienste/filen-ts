// @vitest-environment happy-dom

import { afterEach, describe, expect, it, vi } from "vitest"
import { cleanup, fireEvent, render, screen } from "@testing-library/react"
import type { DocxCurrentPageSetup, PagedEditor, pageSetupSupportOf } from "@filen/office/core/docx/paged"
import "@/lib/i18n"

// Page setup as one dialog: prefilled lengths kept to the twip whatever two fields show, negative top and
// bottom margins, Custom staying chosen, "Whole document" applying the section's setup everywhere, and a
// refusal keeping the dialog open with why.

type Support = ReturnType<typeof pageSetupSupportOf>

const setup = vi.hoisted(() => ({
	current: undefined as DocxCurrentPageSetup | undefined,
	design: true,
	support: undefined as Support | undefined
}))

vi.mock("@filen/office/core/docx/paged", async () => ({
	...(await vi.importActual<typeof import("@filen/office/core/docx/paged")>("@filen/office/core/docx/paged")),
	currentPageSetup: () => setup.current,
	pageDesignSupportedOf: () => setup.design,
	pageSetupSupportOf: () => setup.support
}))

const { DocxPageSetupDialog } = await import("@/features/preview/components/docxPageSetupDialog")

const LETTER: DocxCurrentPageSetup = {
	size: { width: 12_240, height: 15_840 },
	orientation: "portrait",
	// 1440 and 1441 twips both show as 1".
	margins: { top: 1440, bottom: 1440, left: 1441, right: 1440, header: 720, footer: 720, gutter: 0 },
	columns: { count: 1, space: 720, separator: false },
	verticalAlignment: "top",
	pageBorders: null,
	mirrorMargins: false,
	pageNumbers: { start: null, format: "decimal" },
	lineNumbers: null
}

const WORD: Support = {
	page: true,
	verticalAlignment: true,
	mirrorMargins: true,
	pageNumbers: true,
	lineNumbers: true,
	unequalColumns: true
}
const ODT: Support = {
	page: true,
	verticalAlignment: false,
	mirrorMargins: true,
	pageNumbers: false,
	lineNumbers: false,
	unequalColumns: false
}
const RTF: Support = {
	page: true,
	verticalAlignment: true,
	mirrorMargins: false,
	pageNumbers: true,
	lineNumbers: true,
	unequalColumns: true
}

function renderDialog(applies = true, current = LETTER, support = WORD) {
	setup.current = current
	setup.design = support === WORD
	setup.support = support

	const execute = vi.fn(() => applies)
	const onInputDone = vi.fn()
	// No snapshot read while rendering: whether page.setup can run comes from the toolbar's.
	const editor = { execute } as unknown as PagedEditor

	vi.spyOn(navigator, "language", "get").mockReturnValue("en-US")
	render(
		<DocxPageSetupDialog
			editor={editor}
			readOnly={false}
			enabled
			inputRequest={{ type: "page.setup", nonce: 4 }}
			requestInput={vi.fn()}
			onInputDone={onInputDone}
		/>
	)

	return { execute, onInputDone }
}

afterEach(() => {
	cleanup()
})

// Picks a select's option as a mouse does.
function choose(option: HTMLElement): void {
	fireEvent.pointerDown(option, { pointerType: "mouse", button: 0 })
	fireEvent.mouseDown(option, { button: 0 })
	fireEvent.pointerUp(option, { pointerType: "mouse", button: 0 })
	fireEvent.mouseUp(option, { button: 0 })
	fireEvent.click(option)
}

describe("DocxPageSetupDialog", () => {
	it("reads lengths left as shown to the twip, each field its own", () => {
		const { execute } = renderDialog()

		expect(screen.getByRole<HTMLInputElement>("textbox", { name: "Top (in)" }).value).toBe("1")
		expect(screen.getByRole<HTMLInputElement>("textbox", { name: "Left (in)" }).value).toBe("1")
		// Nothing changed: nothing to apply (the top is not read as the left's 1441).
		expect(screen.getByRole("button", { name: "Apply" }).hasAttribute("disabled")).toBe(true)
		fireEvent.change(screen.getByRole("textbox", { name: "Right (in)" }), { target: { value: "1.5" } })
		fireEvent.click(screen.getByRole("button", { name: "Apply" }))
		expect(execute).toHaveBeenCalledWith({
			type: "page.setup",
			margins: { top: 1440, bottom: 1440, left: 1441, right: 2160 },
			scope: "section"
		})
	})

	it("takes negative top and bottom margins, never negative sides", () => {
		const { execute } = renderDialog()

		fireEvent.change(screen.getByRole("textbox", { name: "Top (in)" }), { target: { value: "-0.5" } })
		fireEvent.click(screen.getByRole("button", { name: "Apply" }))
		expect(execute.mock.lastCall).toMatchObject([{ margins: { top: -720 } }])

		fireEvent.change(screen.getByRole("textbox", { name: "Left (in)" }), { target: { value: "-1" } })
		expect(screen.getByText("Some sizes aren't valid.")).toBeTruthy()
	})

	it("keeps Custom chosen for the paper and margins, and offers Office 2003 Default", async () => {
		renderDialog()

		fireEvent.click(screen.getByRole("combobox", { name: "Margins" }))
		expect(await screen.findByRole("option", { name: "Office 2003 Default" })).toBeTruthy()
		choose(screen.getByRole("option", { name: "Custom" }))
		expect(screen.getByRole("combobox", { name: "Margins" }).textContent).toContain("Custom")

		fireEvent.click(screen.getByRole("combobox", { name: "Paper size" }))
		choose(await screen.findByRole("option", { name: "Custom" }))
		expect(screen.getByRole("combobox", { name: "Paper size" }).textContent).toContain("Custom")
	})

	it("sets Word's Mirrored margins: inside and outside, with mirror margins on", async () => {
		const { execute } = renderDialog()

		fireEvent.click(screen.getByRole("combobox", { name: "Margins" }))
		choose(await screen.findByRole("option", { name: "Mirrored" }))
		expect(screen.getByRole<HTMLInputElement>("textbox", { name: "Inside (in)" }).value).toBe("1.25")
		expect(screen.getByRole<HTMLInputElement>("textbox", { name: "Outside (in)" }).value).toBe("1")
		expect(screen.getByRole("switch", { name: "Mirror margins" }).getAttribute("aria-checked")).toBe("true")
		fireEvent.click(screen.getByRole("button", { name: "Apply" }))
		expect(execute).toHaveBeenCalledWith({
			type: "page.setup",
			margins: { top: 1440, bottom: 1440, left: 1800, right: 1440 },
			mirrorMargins: true,
			scope: "section"
		})

		// Another preset turns them off again, as Word's gallery does.
		fireEvent.click(screen.getByRole("combobox", { name: "Margins" }))
		choose(await screen.findByRole("option", { name: "Normal" }))
		expect(screen.getByRole("switch", { name: "Mirror margins" }).getAttribute("aria-checked")).toBe("false")
		expect(screen.getByRole("textbox", { name: "Left (in)" })).toBeTruthy()
	})

	it("applies the section's setup to every section for Whole document, nothing else changed", async () => {
		const { execute } = renderDialog()

		fireEvent.click(screen.getByRole("combobox", { name: "Apply to" }))
		choose(await screen.findByRole("option", { name: "Whole document" }))
		fireEvent.click(screen.getByRole("button", { name: "Apply" }))
		expect(execute).toHaveBeenCalledWith({
			type: "page.setup",
			size: { width: 12_240, height: 15_840 },
			orientation: "portrait",
			margins: { top: 1440, bottom: 1440, left: 1441, right: 1440 },
			columns: { count: 1 },
			verticalAlignment: "top",
			lineNumbers: null,
			scope: "document"
		})
	})

	it("keeps a document's Left columns where it keeps no page design, offering no other and sending none for Whole document", async () => {
		// Word's Left preset over 6.5" of text.
		const left = {
			...LETTER,
			margins: { ...LETTER.margins, left: 1440 },
			columns: {
				count: 2,
				space: 720,
				separator: false,
				widths: [
					{ width: 2640, space: 720 },
					{ width: 6000, space: 0 }
				]
			}
		}
		const { execute } = renderDialog(true, left, ODT)

		fireEvent.click(screen.getByRole("combobox", { name: "Columns" }))
		expect(await screen.findByRole("option", { name: "Left" })).toBeTruthy()
		expect(screen.queryByRole("option", { name: "Right" })).toBeNull()
		fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" })
		fireEvent.click(screen.getByRole("combobox", { name: "Apply to" }))
		choose(await screen.findByRole("option", { name: "Whole document" }))
		fireEvent.click(screen.getByRole("button", { name: "Apply" }))
		expect(execute).toHaveBeenCalledWith({
			type: "page.setup",
			size: { width: 12_240, height: 15_840 },
			orientation: "portrait",
			margins: { top: 1440, bottom: 1440, left: 1440, right: 1440 },
			lineNumbers: null,
			scope: "document"
		})
	})

	it("turns the page landscape when the typed width is the longer side, the margins as shown", () => {
		const { execute } = renderDialog()

		fireEvent.change(screen.getByRole("textbox", { name: "Width (in)" }), { target: { value: "11" } })
		fireEvent.change(screen.getByRole("textbox", { name: "Height (in)" }), { target: { value: "8.5" } })
		expect(screen.getByRole("combobox", { name: "Orientation" }).textContent).toContain("Landscape")
		fireEvent.click(screen.getByRole("button", { name: "Apply" }))
		expect(execute).toHaveBeenCalledWith({
			type: "page.setup",
			size: { width: 12_240, height: 15_840 },
			orientation: "landscape",
			margins: { top: 1440, bottom: 1440, left: 1441, right: 1440 },
			scope: "section"
		})
	})

	it("keeps the chosen orientation for a square paper", () => {
		const { execute } = renderDialog()

		fireEvent.change(screen.getByRole("textbox", { name: "Width (in)" }), { target: { value: "11" } })
		expect(screen.getByRole("combobox", { name: "Orientation" }).textContent).toContain("Portrait")
		fireEvent.click(screen.getByRole("button", { name: "Apply" }))
		expect(execute.mock.lastCall).toMatchObject([{ size: { width: 15_840, height: 15_840 }, orientation: "portrait" }])
	})

	it("never turns the margins while a length is typed digit by digit", () => {
		const { execute } = renderDialog()
		const width = screen.getByRole("textbox", { name: "Width (in)" })

		fireEvent.change(screen.getByRole("textbox", { name: "Right (in)" }), { target: { value: "1.5" } })
		fireEvent.change(screen.getByRole("textbox", { name: "Height (in)" }), { target: { value: "8.5" } })

		for (const text of ["1", "11", "1", "11"]) {
			fireEvent.change(width, { target: { value: text } })
		}

		expect(screen.getByRole<HTMLInputElement>("textbox", { name: "Top (in)" }).value).toBe("1")
		expect(screen.getByRole<HTMLInputElement>("textbox", { name: "Right (in)" }).value).toBe("1.5")
		expect(screen.getByRole("combobox", { name: "Orientation" }).textContent).toContain("Landscape")
		fireEvent.click(screen.getByRole("button", { name: "Apply" }))
		expect(execute.mock.lastCall).toMatchObject([
			{ orientation: "landscape", margins: { top: 1440, bottom: 1440, left: 1441, right: 2160 } }
		])
	})

	it("stays open and says so when the document refuses the settings", () => {
		const { execute, onInputDone } = renderDialog(false)

		fireEvent.change(screen.getByRole("textbox", { name: "Bottom (in)" }), { target: { value: "2" } })
		fireEvent.click(screen.getByRole("button", { name: "Apply" }))
		expect(execute).toHaveBeenCalledTimes(1)
		expect(onInputDone).not.toHaveBeenCalled()
		expect(screen.getByRole("alert").textContent).toBe("These settings can't be saved in this document. Try other values.")
	})

	it("gives every section Right columns in a document saved as RTF, which keeps no page borders", async () => {
		const { execute } = renderDialog(true, LETTER, RTF)

		fireEvent.click(screen.getByRole("combobox", { name: "Columns" }))
		choose(await screen.findByRole("option", { name: "Right" }))
		fireEvent.click(screen.getByRole("combobox", { name: "Apply to" }))
		choose(await screen.findByRole("option", { name: "Whole document" }))
		fireEvent.click(screen.getByRole("button", { name: "Apply" }))
		expect(execute.mock.lastCall).toMatchObject([{ columns: { count: 2, widths: [{}, {}] }, verticalAlignment: "top" }])
		expect(execute.mock.lastCall).not.toMatchObject([{ pageBorders: expect.anything() as unknown }])
	})

	it("offers a document saved as RTF only what it keeps, the vertical alignment for every section", async () => {
		const { execute } = renderDialog(true, LETTER, RTF)

		expect(screen.queryByRole("switch", { name: "Mirror margins" })).toBeNull()
		expect(screen.getByRole("combobox", { name: "Line numbers" })).toBeTruthy()
		expect(screen.queryByRole("combobox", { name: "Page borders" })).toBeNull()
		expect(screen.getByRole("combobox", { name: "Vertical alignment" })).toBeTruthy()
		expect(screen.getByRole("textbox", { name: "Start page numbers at" })).toBeTruthy()

		fireEvent.click(screen.getByRole("combobox", { name: "Margins" }))
		expect(await screen.findByRole("option", { name: "Normal" })).toBeTruthy()
		expect(screen.queryByRole("option", { name: "Mirrored" })).toBeNull()
		fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" })

		fireEvent.click(screen.getByRole("combobox", { name: "Apply to" }))
		choose(await screen.findByRole("option", { name: "Whole document" }))
		fireEvent.click(screen.getByRole("button", { name: "Apply" }))
		expect(execute).toHaveBeenCalledWith({
			type: "page.setup",
			size: { width: 12_240, height: 15_840 },
			orientation: "portrait",
			margins: { top: 1440, bottom: 1440, left: 1441, right: 1440 },
			columns: { count: 1 },
			verticalAlignment: "top",
			lineNumbers: null,
			scope: "document"
		})
	})

	it("offers mirror margins alone while the page cannot change", () => {
		const { execute } = renderDialog(true, LETTER, { ...ODT, page: false })

		expect(screen.queryAllByRole("combobox")).toEqual([])
		expect(screen.queryAllByRole("textbox")).toEqual([])
		fireEvent.click(screen.getByRole("switch", { name: "Mirror margins" }))
		fireEvent.click(screen.getByRole("button", { name: "Apply" }))
		expect(execute).toHaveBeenCalledWith({ type: "page.setup", mirrorMargins: true, scope: "section" })
	})

	it("offers an OpenDocument text no line numbers, page numbering or vertical alignment", () => {
		renderDialog(true, LETTER, ODT)
		expect(screen.queryByRole("combobox", { name: "Line numbers" })).toBeNull()
		expect(screen.getByRole("switch", { name: "Mirror margins" })).toBeTruthy()
		expect(screen.queryByRole("textbox", { name: "Start page numbers at" })).toBeNull()
		expect(screen.queryByRole("combobox", { name: "Vertical alignment" })).toBeNull()
	})
})
