import type { Locator, Page } from "@playwright/test"
import { basicListeners, macroOdp, macroOds, macroOdt, type OdfMacroLibrary } from "@filen/office/testing/macroOdf"
import { test, expect } from "./fixtures"
import { LAZY_VIEWER_TIMEOUT_MS, LIVE_WRITE_TIMEOUT_MS, uploadFiles, withScratchDirectory } from "./helpers/listing"
import { trackCspViolations } from "./helpers/csp"
import { modClick } from "./helpers/modkey"
import { expectCell, openFromListing } from "./helpers/sheet"
import { preview } from "@/locales/en/preview"
import { macroDescriptor, macroBannerDisabled, macroRunConfirm } from "./helpers/macroText"

// LibreOffice Basic in OpenDocument files, in each host: the banner says the file has macros and runs nothing; View code
// lists the project with its event bindings and the linked library it refuses. Once enabled, a spreadsheet's push
// button (its action) and a presentation's shape (its click) ask once and run their procedure in the sandbox; a hover
// or focus binding never runs, and neither does anything before enabling. A text document's push button runs the same
// way, and a procedure runs from its Run list. Each run's changes are one undo step, held unsaved until the post-run
// prompt is answered; [Keep changes] stores them. Write lane: each file is uploaded into the test's own scratch directory.
test.describe.configure({ mode: "default" })

const ODS_MIME = "application/vnd.oasis.opendocument.spreadsheet"
const ODP_MIME = "application/vnd.oasis.opendocument.presentation"
const ODT_MIME = "application/vnd.oasis.opendocument.text"
const MARKER = "Basic fixture"
const FILLED = "Filled by the macro"
const HOVERED = "HOVER RAN"
const WRITTEN = "Written by the macro"

const SHEET_MODULE = [
	"Sub Fill",
	'  MsgBox "Filling the sheet"',
	`  ThisComponent.Sheets.getByIndex(0).getCellRangeByName("A2").setString("${FILLED}")`,
	"End Sub",
	"Sub Hovered",
	`  ThisComponent.Sheets.getByIndex(0).getCellRangeByName("C1").setString("${HOVERED}")`,
	"End Sub",
	""
].join("\n")
const DECK_MODULE = ["Sub Go", '  MsgBox "Hello from Basic"', "End Sub", "Sub Hovered", '  MsgBox "' + HOVERED + '"', "End Sub", ""].join(
	"\n"
)
const TEXT_MODULE = [
	"Sub Write",
	`  ThisComponent.Text.setString("${WRITTEN}")`,
	"End Sub",
	"Sub Hovered",
	'  MsgBox "' + HOVERED + '"',
	"End Sub",
	""
].join("\n")
const BUTTON_LABEL = "Write it"

function libraries(source: string): readonly OdfMacroLibrary[] {
	return [
		{ name: "Standard", modules: [{ name: "Module1", source }] },
		{ name: "Shared", linked: true }
	]
}

function banner(scope: Page | Locator): Locator {
	return scope.getByRole("region", { name: preview.previewOfficeMacroBannerLabel, exact: true })
}

async function upload(page: Page, listbox: Locator, name: string, mimeType: string, bytes: Uint8Array): Promise<void> {
	await uploadFiles(page, [{ name, mimeType, buffer: Buffer.from(bytes) }], listbox)
	await expect(listbox.getByRole("option", { name })).toBeVisible({ timeout: LIVE_WRITE_TIMEOUT_MS })
}

async function viewCode(page: Page, scope: Page | Locator): Promise<void> {
	await banner(scope).getByRole("button", { name: preview.previewOfficeMacroViewCode }).click()

	const code = page.getByRole("dialog").filter({ hasText: "Module1" })

	await expect(code).toBeVisible()
	await expect(code).toContainText(preview.previewOfficeMacroViewEvents)
	await expect(code).toContainText(preview.previewOfficeMacroViewRefusedLibraries)
	await expect(code).toContainText("Shared")
	await page.keyboard.press("Escape")
	await expect(code).toHaveCount(0)
}

async function enableMacros(page: Page, scope: Page | Locator): Promise<void> {
	await banner(scope).getByRole("button", { name: preview.previewOfficeMacroEnable }).click()

	const dialog = page.getByRole("dialog").filter({ hasText: preview.previewOfficeMacroConsentBody })

	await dialog.getByRole("button", { name: preview.previewOfficeMacroConsentEnable, exact: true }).click()
	await expect(dialog).toHaveCount(0)
	await expect(banner(scope).getByRole("button", { name: preview.previewOfficeMacroRunMacro })).toBeVisible()
}

function macroMessage(page: Page): Locator {
	return page.locator("[data-slot='macro-dialog']")
}

function prompt(page: Page): Locator {
	return page.getByRole("region", { name: preview.previewOfficeMacroFinishedLabel })
}

test("a spreadsheet's Basic button runs only when pressed after enabling, as one undo step", async ({ page }) => {
	test.slow()

	const cspViolations = trackCspViolations(page)

	await withScratchDirectory(page, "macro-ods", async ({ listbox, runId }) => {
		const name = `e2e-macro-ods-${runId}.ods`
		const shape = (label: string): Locator => dialog.locator(`.fo-sheet-object[aria-label="${label}"]`)
		const rect = 'svg:width="4cm" svg:height="1cm" svg:x="5cm"'

		await upload(
			page,
			listbox,
			name,
			ODS_MIME,
			macroOds({
				libraries: libraries(SHEET_MODULE),
				rows: `<table:table-row><table:table-cell office:value-type="string"><text:p>${MARKER}</text:p></table:table-cell></table:table-row>`,
				forms: `<form:form form:name="Standard"><form:button form:name="Fill" xml:id="c1" form:id="c1" form:label="Fill the sheet">${basicListeners("form:performaction", "Standard.Module1.Fill")}</form:button></form:form>`,
				automatic:
					'<style:style style:name="gr1" style:family="graphic"><style:graphic-properties draw:fill="solid" draw:fill-color="#4472c4"/></style:style>',
				shapes:
					`<draw:control draw:name="Fill button" draw:control="c1" ${rect} svg:y="1cm"/>` +
					`<draw:custom-shape draw:name="Hover me" draw:style-name="gr1" ${rect} svg:y="3cm">${basicListeners("dom:mouseover", "Standard.Module1.Hovered")}<text:p>Hover me</text:p><draw:enhanced-geometry draw:type="rectangle"/></draw:custom-shape>`
			})
		)

		const dialog = await openFromListing(page, listbox, name)

		await expectCell(dialog, "A1", MARKER, LAZY_VIEWER_TIMEOUT_MS)
		await expect(banner(dialog)).toContainText(macroDescriptor("LibreOffice Basic"), { timeout: LAZY_VIEWER_TIMEOUT_MS })
		await expect(banner(dialog)).toContainText(macroBannerDisabled("LibreOffice Basic"))

		// Disabled: a click on the button only selects it. A press on a selected object moves it, so Escape lets it go.
		await shape("Fill button").click()
		await expect(page.getByRole("alertdialog")).toHaveCount(0)
		await shape("Fill button").press("Escape")
		await expect(shape("Fill button")).not.toHaveAttribute("data-selected", "")
		await viewCode(page, dialog)
		await enableMacros(page, dialog)

		// Hovering a shape bound to a macro runs nothing.
		await shape("Hover me").hover()
		await expect(page.getByRole("region", { name: preview.previewOfficeMacroRunningLabel })).toHaveCount(0)
		await expectCell(dialog, "C1", "")

		// The first press asks first, then runs in the sandbox.
		await shape("Fill button").click()

		const confirm = page.getByRole("alertdialog")

		await expect(confirm).toContainText(macroRunConfirm("Module1.Fill"))
		await confirm.getByRole("button", { name: preview.previewOfficeMacroRun, exact: true }).click()
		await expect(macroMessage(page)).toContainText("Filling the sheet")
		await macroMessage(page).getByRole("button", { name: preview.previewOfficeMacroButtonOk, exact: true }).click()
		await expect(prompt(page)).toBeVisible()
		await expectCell(dialog, "A2", FILLED)

		// [Undo run]: the whole run back in one step.
		await prompt(page).getByRole("button", { name: preview.previewOfficeMacroUndoRun }).click()
		await expect(prompt(page)).toHaveCount(0)
		await expectCell(dialog, "A2", "")
		await expectCell(dialog, "C1", "")
	})
	expect(cspViolations).toEqual([])
})

test("a presentation's Basic click runs only after enabling; a hover binding never does", async ({ page }) => {
	const cspViolations = trackCspViolations(page)

	await withScratchDirectory(page, "macro-odp", async ({ listbox, runId }) => {
		const name = `e2e-macro-odp-${runId}.odp`
		const canvas = page.locator("[data-fo-slide-canvas]")
		const slideText = (text: string): Locator => canvas.locator(".fo-docx-run").filter({ hasText: text, visible: true }).first()
		const automatic =
			'<style:style style:name="gr1" style:family="graphic"><style:graphic-properties draw:fill="solid" draw:fill-color="#4472c4"/></style:style>'

		await upload(
			page,
			listbox,
			name,
			ODP_MIME,
			macroOdp({
				libraries: libraries(DECK_MODULE),
				automatic,
				shapes:
					`<draw:custom-shape draw:name="Button" draw:style-name="gr1" svg:width="8cm" svg:height="2cm" svg:x="2cm" svg:y="2cm">${basicListeners("dom:click", "Standard.Module1.Go")}<text:p>Start</text:p><draw:enhanced-geometry draw:type="rectangle"/></draw:custom-shape>` +
					`<draw:custom-shape draw:name="Hover" draw:style-name="gr1" svg:width="8cm" svg:height="2cm" svg:x="2cm" svg:y="8cm">${basicListeners("dom:mouseover", "Standard.Module1.Hovered")}<text:p>Hover me</text:p><draw:enhanced-geometry draw:type="rectangle"/></draw:custom-shape>`
			})
		)
		await listbox.getByRole("option", { name }).dblclick()
		await expect(slideText("Start")).toBeVisible({ timeout: LAZY_VIEWER_TIMEOUT_MS })
		await expect(banner(page)).toContainText(macroDescriptor("LibreOffice Basic"), { timeout: LAZY_VIEWER_TIMEOUT_MS })

		// Disabled: a Ctrl+click is an ordinary (refused) action.
		const hotspot = canvas.locator("[data-fo-hotspot]").first()

		await modClick(hotspot)
		await expect(page.getByRole("alertdialog")).toHaveCount(0)
		await viewCode(page, page)
		await enableMacros(page, page)

		await slideText("Hover me").hover({ force: true })
		await expect(macroMessage(page)).toHaveCount(0)

		await modClick(hotspot)

		const confirm = page.getByRole("alertdialog")

		await expect(confirm).toContainText(macroRunConfirm("Module1.Go"))
		await confirm.getByRole("button", { name: preview.previewOfficeMacroRun, exact: true }).click()
		await expect(macroMessage(page)).toContainText("Hello from Basic")
		await macroMessage(page).getByRole("button", { name: preview.previewOfficeMacroButtonOk, exact: true }).click()
		await expect(page.getByRole("region", { name: preview.previewOfficeMacroRunningLabel })).toHaveCount(0)
		await expect(page.getByText(HOVERED)).toHaveCount(0)
	})
	expect(cspViolations).toEqual([])
})

test("a text document's Basic button and Run list run their procedure only after enabling, as one undo step", async ({ page }) => {
	test.slow()

	const cspViolations = trackCspViolations(page)

	await withScratchDirectory(page, "macro-odt", async ({ listbox, runId }) => {
		const name = `e2e-macro-odt-${runId}.odt`
		const pageText = (text: string): Locator => page.locator(".fo-docx-page").getByText(text).first()
		const place = 'text:anchor-type="paragraph" svg:width="5cm" svg:height="1cm" svg:x="1cm"'

		await upload(
			page,
			listbox,
			name,
			ODT_MIME,
			macroOdt({
				libraries: libraries(TEXT_MODULE),
				paragraphs: [MARKER],
				forms: `<form:form form:name="Standard"><form:button form:name="Write" xml:id="c1" form:id="c1" form:label="${BUTTON_LABEL}">${basicListeners("form:performaction", "Standard.Module1.Write")}</form:button></form:form>`,
				automatic:
					'<style:style style:name="gr1" style:family="graphic"><style:graphic-properties draw:fill="solid" draw:fill-color="#4472c4" style:wrap="none"/></style:style>',
				body:
					`<text:p>Button <draw:control draw:name="Write button" draw:control="c1" ${place} svg:y="0cm"/></text:p>` +
					`<text:p>Shape <draw:custom-shape draw:name="Hover me" draw:style-name="gr1" ${place} svg:y="0cm">${basicListeners("dom:mouseover", "Standard.Module1.Hovered")}<draw:enhanced-geometry svg:viewBox="0 0 21600 21600" draw:type="rectangle"/></draw:custom-shape></text:p>`
			})
		)
		await listbox.getByRole("option", { name }).dblclick()
		await expect(pageText(MARKER)).toBeVisible({ timeout: LAZY_VIEWER_TIMEOUT_MS })
		await expect(page.getByRole("button", { name: preview.previewDocxBold, exact: true })).toBeEnabled({
			timeout: LAZY_VIEWER_TIMEOUT_MS
		})
		await expect(banner(page)).toContainText(macroDescriptor("LibreOffice Basic"), { timeout: LAZY_VIEWER_TIMEOUT_MS })
		// Disabled: a click on the button is an ordinary press.
		await pageText(BUTTON_LABEL).click()
		await expect(page.getByRole("alertdialog")).toHaveCount(0)
		await viewCode(page, page)
		await enableMacros(page, page)
		await expect(pageText(MARKER)).toBeVisible()

		// Hovering a shape bound to a macro runs nothing.
		await pageText("Shape").hover()
		await page.mouse.move(0, 0)
		await expect(macroMessage(page)).toHaveCount(0)

		// The first click asks first, then runs in the sandbox.
		await pageText(BUTTON_LABEL).click()

		const confirm = page.getByRole("alertdialog")

		await expect(confirm).toContainText(macroRunConfirm("Module1.Write"))
		await confirm.getByRole("button", { name: preview.previewOfficeMacroRun, exact: true }).click()
		await expect(prompt(page)).toBeVisible()
		await expect(pageText(WRITTEN)).toBeVisible()
		await prompt(page).getByRole("button", { name: preview.previewOfficeMacroUndoRun }).click()
		await expect(prompt(page)).toHaveCount(0)
		await expect(pageText(MARKER)).toBeVisible()
		await expect(page.locator(".fo-docx-page").getByText(WRITTEN)).toHaveCount(0)

		await banner(page).getByRole("button", { name: preview.previewOfficeMacroRunMacro }).click()

		const list = page.getByRole("dialog").filter({ hasText: preview.previewOfficeMacroRunListTitle })

		await list.getByRole("option", { name: /^Write/ }).click()
		await list.getByRole("button", { name: preview.previewOfficeMacroRun, exact: true }).click()
		await expect(prompt(page)).toBeVisible()
		await expect(pageText(WRITTEN)).toBeVisible()

		// [Keep changes]: the run's changes are stored with the file.
		await prompt(page).getByRole("button", { name: preview.previewOfficeMacroKeepChanges }).click()
		await expect(prompt(page)).toHaveCount(0, { timeout: LIVE_WRITE_TIMEOUT_MS })
		await expect(pageText(WRITTEN)).toBeVisible()

		// Saved: closing asks nothing.
		await expect(async () => {
			await page.keyboard.press("Escape")
			await expect(page.getByRole("alertdialog", { name: preview.previewUnsavedChangesTitle })).toHaveCount(0)
			await expect(page.locator(".fo-docx-page")).toHaveCount(0)
		}).toPass({ timeout: LIVE_WRITE_TIMEOUT_MS })
	})
	expect(cspViolations).toEqual([])
})
