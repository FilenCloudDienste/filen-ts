import { test, expect } from "./fixtures"
import { LAZY_VIEWER_TIMEOUT_MS, uploadFiles, withScratchDirectory } from "./helpers/listing"
import { DOCX_FIXTURE_TEXT, DOCX_MIME, docxFixtureBytes } from "./helpers/docxFixtures"
import { closeOfficeDocument, ribbonButton, ribbonCommands, ribbonControl, ribbonTab } from "./helpers/ribbon"
import { preview } from "@/locales/en/preview"

// The office ribbon showing its tabs only, in a real browser: a press on a tab reaches the shown row's own dismissal
// before the tab's click, which synthetic events do not reproduce.

test("tabs only: a tab shows and hides its commands, one Escape closes them, and find shows under the tabs", async ({ page }) => {
	await withScratchDirectory(page, "ribbon-tabs-only", async ({ listbox, runId }) => {
		const name = `e2e-${runId}-notes.docx`
		const row = ribbonCommands(page)
		const home = preview.previewOfficeRibbonTabHome
		const text = page.locator(".fo-docx-page").getByText(DOCX_FIXTURE_TEXT["notes.docx"], { exact: true }).first()

		// Room for the Home tab's groups in full.
		await page.setViewportSize({ width: 1600, height: 900 })
		await uploadFiles(page, [{ name, mimeType: DOCX_MIME, buffer: docxFixtureBytes("notes.docx") }], listbox)
		await listbox.getByRole("option", { name }).dblclick()
		await expect(text).toBeVisible({ timeout: LAZY_VIEWER_TIMEOUT_MS })
		await expect(page.getByRole("button", { name: preview.previewDocxBold, exact: true })).toBeEnabled({
			timeout: LAZY_VIEWER_TIMEOUT_MS
		})
		await page.getByRole("button", { name: preview.previewOfficeRibbonCollapse, exact: true }).click()
		await expect(row).toHaveCount(0)

		// The tab again hides its row, with focus in the document or in a field of the row; another tab swaps it.
		await ribbonTab(page, home)
		await expect(row).toBeVisible()
		await ribbonTab(page, home)
		await expect(row).toHaveCount(0)
		await ribbonTab(page, home)
		await (await ribbonControl(page, page, preview.previewOfficeRibbonFont, preview.previewDocxFontSize, "combobox")).focus()
		await ribbonTab(page, home)
		await expect(row).toHaveCount(0)
		await ribbonTab(page, home)
		await expect(row).toBeVisible()
		await ribbonTab(page, preview.previewOfficeRibbonTabInsert)
		await expect(row.getByRole("group", { name: preview.previewOfficeRibbonIllustrations, exact: true })).toBeVisible()

		// A press on the document hides it.
		await text.click()
		await expect(row).toHaveCount(0)

		// One Escape on a command whose tooltip shows.
		await ribbonTab(page, home)

		const bold = await ribbonButton(page, page, preview.previewOfficeRibbonFormatting, preview.previewDocxBold)

		// Hovered: focus moved by script after a mouse press shows no tooltip.
		await bold.hover()
		await bold.focus()
		await expect(page.locator("[data-slot='tooltip-content']")).toBeVisible()
		await page.keyboard.press("Escape")
		await expect(row).toHaveCount(0)

		// Find and replace shows under the tabs, takes focus and stays until it is closed, no row left behind.
		const field = page.getByRole("searchbox", { name: preview.previewDocxFindPlaceholder, exact: true })

		await text.click()
		await page.keyboard.press("Control+h")
		await expect(field).toBeFocused()
		await field.fill("fixture")

		const next = page.getByRole("button", { name: preview.previewDocxFindNext, exact: true })

		await expect(next).toBeEnabled()
		await next.click()
		await ribbonTab(page, home)
		await expect(field).toBeVisible()
		await field.press("Escape")
		await expect(field).toHaveCount(0)
		await expect(row).toHaveCount(0)

		await page.getByRole("button", { name: preview.previewOfficeRibbonExpand, exact: true }).click()
		await expect(row).toBeVisible()
		await text.click()
		await closeOfficeDocument(page, row)
	})
})
