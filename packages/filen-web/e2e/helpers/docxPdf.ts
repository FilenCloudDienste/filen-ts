import { readFileSync } from "node:fs"
import type { Locator, Page } from "@playwright/test"
import * as pdfjs from "pdfjs-dist/legacy/build/pdf.mjs"
import { expect } from "../fixtures"
import { preview } from "@/locales/en/preview"
import { menuItemName } from "./menu"

// File ▸ Download as ▸ PDF from a Word document's toolbar in `scope` (the page, or an overlay holding the viewer), then
// every page in its dialog; the menus and the dialog open on the page.
export async function downloadDocxPdf(page: Page, scope: Page | Locator = page): Promise<void> {
	await scope.getByRole("button", { name: preview.previewDocxFileMenu, exact: true }).click()
	await page.getByRole("menuitem", { name: menuItemName(preview.previewDocxDownloadAs) }).click()
	await page.getByRole("menuitem", { name: menuItemName(preview.previewDocxDownloadPdf) }).click()
	await confirmDocxPdfOptions(page)
}

// Download as PDF's dialog for a Word document, left at its defaults (every page, the final document): its Download
// starts the export and closes it.
export async function confirmDocxPdfOptions(page: Page): Promise<void> {
	const options = page.getByRole("dialog", { name: preview.previewDocxPdfOptionsTitle, exact: true })

	await expect(options.getByRole("radio", { name: preview.previewDocxPdfOptionsAll, exact: true })).toBeChecked()
	await options.getByRole("button", { name: preview.previewDocxPdfOptionsSubmit, exact: true }).click()
	await expect(options).toHaveCount(0)
}

// A downloaded PDF read back with pdf.js: the document and the text of every page, a line per page.
export async function readPdf(path: string, password?: string): Promise<{ pdf: pdfjs.PDFDocumentProxy; text: string }> {
	const pdf = await pdfjs.getDocument({
		data: new Uint8Array(readFileSync(path)),
		verbosity: 0,
		...(password === undefined ? {} : { password })
	}).promise
	let text = ""

	for (let index = 1; index <= pdf.numPages; index++) {
		const content = await (await pdf.getPage(index)).getTextContent()

		text += content.items.map(item => ("str" in item ? item.str : "")).join("") + "\n"
	}

	return { pdf, text }
}
