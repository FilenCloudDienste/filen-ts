// @vitest-environment jsdom

import { describe, expect, it, vi } from "vitest"
import { act, fireEvent, render, screen } from "@testing-library/react"
import i18n from "i18next"
import { PdfPageMarksDialog } from "@/features/pdf/pages/pageMarksDialog"
import { checkPageMarks, defaultPageMarksForm, type PageMarksPlan } from "@/features/pdf/pages/pageMarks.logic"
import { pageChangeAnnouncement } from "@/features/pdf/pages/organise.logic"
import { PAGES_TOOLS } from "@/features/pdf/tools/pages.tool"
import { pdfToolGroupLabelKey, pdfToolGroups } from "@/features/pdf/ribbon/pdfRibbon.logic"
import type { PdfPolicyState } from "@/features/pdf/tools/registry"
import { PDF_MARK_SLOTS, PDF_MARK_TEXT_MAX, PDF_UNRESTRICTED, PDF_UNSIGNED, toolAvailability } from "@filen/office/core/pdfedit"
import { previewPdfPages } from "@/locales/en/previewPdf/pages"
import "@/lib/i18n"

// Watermark, Header & Footer and Bates numbering: the form's plan, the dialogs, the Pages tab's tools.

i18n.addResourceBundle("en", "preview", previewPdfPages, true, false)

const PDF_ALL_TOOLS = toolAvailability(PDF_UNSIGNED, PDF_UNRESTRICTED)

describe("page marks form", () => {
	it("plans a footer with page numbers on every page by default", () => {
		const { plan, invalid } = checkPageMarks(defaultPageMarksForm("headerFooter", "Page {page} of {pages}"), 3)

		expect(invalid.size).toBe(0)
		expect(plan).toEqual({
			pages: [0, 1, 2],
			spec: {
				kind: "headerFooter",
				slots: { bottomCenter: "Page {page} of {pages}" },
				firstNumber: 1,
				margin: { x: 36, y: 36 },
				style: { face: "sans", bold: false, size: 10, color: 0, opacity: 1 }
			}
		})
	})

	it("plans a watermark on typed pages, its opacity a fraction", () => {
		const form = { ...defaultPageMarksForm("watermark"), text: "DRAFT", pages: "range" as const, range: "2-3" }
		const { plan } = checkPageMarks(form, 4)

		expect(plan?.pages).toEqual([1, 2])
		expect(plan?.spec).toEqual({
			kind: "watermark",
			text: "DRAFT",
			angle: 45,
			style: { face: "sans", bold: true, size: 72, color: 0x808080, opacity: 0.3 }
		})
	})

	it("names each invalid field and plans nothing", () => {
		const watermark = checkPageMarks({ ...defaultPageMarksForm("watermark"), opacity: "0", angle: "x", size: "2" }, 4)

		expect(watermark.plan).toBeNull()
		expect([...watermark.invalid].sort()).toEqual(["angle", "opacity", "size", "text"])

		const header = checkPageMarks(
			{ ...defaultPageMarksForm("headerFooter"), slots: { ...defaultPageMarksForm("bates").slots }, pages: "range", range: "9" },
			4
		)

		expect([...header.invalid].sort()).toEqual(["range", "slots"])

		const bates = checkPageMarks({ ...defaultPageMarksForm("bates"), digits: "16", start: "-1", margin: "" }, 4)

		expect([...bates.invalid].sort()).toEqual(["digits", "margin", "start"])
	})

	it("announces the marked pages", () => {
		const t = i18n.getFixedT("en", "preview")

		expect(pageChangeAnnouncement(t, { kind: "marked", pages: [2] })).toBe("Marks added to page 3")
		expect(pageChangeAnnouncement(t, { kind: "marked", pages: [0, 1] })).toBe("Marks added to 2 pages")
	})
})

describe("page marks dialogs", () => {
	it("adds Bates numbers, showing the first number, and closes once added", async () => {
		const onAdd = vi.fn((_plan: PageMarksPlan) => Promise.resolve(true))
		const onClose = vi.fn()

		render(
			<PdfPageMarksDialog
				kind="bates"
				pageCount={5}
				online
				onAdd={onAdd}
				onClose={onClose}
			/>
		)

		fireEvent.change(screen.getByLabelText("Prefix"), { target: { value: "ACME" } })
		fireEvent.change(screen.getByLabelText("Start number"), { target: { value: "41" } })
		expect(screen.getByText("First page: ACME000041")).toBeTruthy()

		await act(async () => {
			fireEvent.click(screen.getByRole("button", { name: "Add" }))
			await Promise.resolve()
		})

		expect(onAdd).toHaveBeenCalledTimes(1)
		expect(onAdd.mock.calls[0]).toMatchObject([
			{ pages: [0, 1, 2, 3, 4], spec: { kind: "bates", prefix: "ACME", start: 41, digits: 6, slot: "bottomRight" } }
		])
		expect(onClose).toHaveBeenCalled()
	})

	it("holds Add while the watermark has no text, and says what is wrong with a field", () => {
		render(
			<PdfPageMarksDialog
				kind="watermark"
				pageCount={2}
				online
				onAdd={vi.fn(() => Promise.resolve(true))}
				onClose={vi.fn()}
			/>
		)

		const add = screen.getByRole("button", { name: "Add" })

		expect(add.hasAttribute("disabled")).toBe(true)
		fireEvent.change(screen.getByLabelText("Text"), { target: { value: "DRAFT" } })
		expect(add.hasAttribute("disabled")).toBe(false)
		fireEvent.change(screen.getByLabelText("Opacity (%)"), { target: { value: "150" } })
		expect(screen.getByText("Enter a whole number from 1 to 100")).toBeTruthy()
		expect(add.hasAttribute("disabled")).toBe(true)
	})

	it("caps every typed text at the engine's text limit", () => {
		const props = { pageCount: 2, online: true, onAdd: vi.fn(() => Promise.resolve(true)), onClose: vi.fn() }
		const capped = (container: HTMLElement) =>
			Array.from(container.querySelectorAll("input")).filter(input => input.maxLength === PDF_MARK_TEXT_MAX).length

		const watermark = render(
			<PdfPageMarksDialog
				kind="watermark"
				{...props}
			/>
		)

		expect(screen.getByLabelText<HTMLInputElement>("Text").maxLength).toBe(PDF_MARK_TEXT_MAX)
		watermark.unmount()

		const headerFooter = render(
			<PdfPageMarksDialog
				kind="headerFooter"
				{...props}
			/>
		)

		expect(capped(document.body)).toBe(PDF_MARK_SLOTS.length)
		headerFooter.unmount()

		render(
			<PdfPageMarksDialog
				kind="bates"
				{...props}
			/>
		)

		expect(screen.getByLabelText<HTMLInputElement>("Prefix").maxLength).toBe(PDF_MARK_TEXT_MAX)
		expect(screen.getByLabelText<HTMLInputElement>("Suffix").maxLength).toBe(PDF_MARK_TEXT_MAX)
	})

	it("starts the footer in the app's language, with both codes", async () => {
		i18n.addResourceBundle("de", "preview", { previewPdfMarksFooterDefault: "Seite {{page}} von {{pages}}" }, true, true)
		await i18n.changeLanguage("de")

		try {
			const { container } = render(
				<PdfPageMarksDialog
					kind="headerFooter"
					pageCount={2}
					online
					onAdd={vi.fn(() => Promise.resolve(true))}
					onClose={vi.fn()}
				/>
			)
			const values = Array.from(container.ownerDocument.querySelectorAll("input"), input => input.value)

			expect(values).toContain("Seite {page} von {pages}")
		} finally {
			await act(() => i18n.changeLanguage("en"))
		}
	})

	it("is not submitted offline", () => {
		render(
			<PdfPageMarksDialog
				kind="headerFooter"
				pageCount={2}
				online={false}
				onAdd={vi.fn(() => Promise.resolve(true))}
				onClose={vi.fn()}
			/>
		)

		expect(screen.getByLabelText<HTMLInputElement>("Footer center").value).toBe("Page {page} of {pages}")
		expect(screen.getByRole("button", { name: "Add" }).hasAttribute("disabled")).toBe(true)
	})
})

describe("page marks tools", () => {
	it("sit in their own Pages group as content changes", () => {
		const group = pdfToolGroups(PAGES_TOOLS, "pages").find(candidate => candidate.id === "pagesMarks")

		expect(group?.tools.map(tool => tool.id)).toEqual(["pages.watermark", "pages.headerFooter", "pages.bates"])
		expect(group === undefined ? null : pdfToolGroupLabelKey(group)).toBe("previewPdfMarksGroup")

		const signed: PdfPolicyState = { online: true, editable: true, tools: { ...PDF_ALL_TOOLS, content: "signed" } }

		for (const tool of group?.tools ?? []) {
			expect(tool.toolClass).toBe("content")
			expect(tool.commands).toEqual(["pageMarks.add"])
			expect(tool.enabledWhen(signed)).toEqual({ enabled: false, reasonKey: "previewPdfToolSigned" })
			expect(tool.enabledWhen({ ...signed, tools: PDF_ALL_TOOLS })).toEqual({ enabled: true })
		}
	})
})

describe("export as images tool", () => {
	// The image files are written unencrypted: only owner access (an unencrypted document has it) may make them.
	it("is offered only with owner access, like no other copy", () => {
		const images = PAGES_TOOLS.find(tool => tool.id === "pages.exportImages")
		const extract = PAGES_TOOLS.find(tool => tool.id === "pages.extract")
		const userOnly = toolAvailability(PDF_UNSIGNED, { ...PDF_UNRESTRICTED, owner: false, print: false, edit: false })
		const policy: PdfPolicyState = { online: true, editable: true, tools: userOnly }

		expect(userOnly.pages).toBeNull()
		expect(extract?.enabledWhen(policy)).toEqual({ enabled: true })
		expect(images?.enabledWhen(policy)).toEqual({ enabled: false, reasonKey: "previewPdfOwnerRestricted" })
		expect(images?.enabledWhen({ ...policy, tools: PDF_ALL_TOOLS })).toEqual({ enabled: true })
		// A signed document's pictures carry no signatures, like its other copies.
		expect(images?.enabledWhen({ ...policy, tools: { ...PDF_ALL_TOOLS, pages: "signed", security: "signed" } })).toEqual({
			enabled: true
		})
	})
})
