import type { Locator, Page } from "@playwright/test"
import { macroButtonParagraph, macroDocm } from "@filen/office/testing/macroDocm"
import { test, expect } from "./fixtures"
import { LAZY_VIEWER_TIMEOUT_MS, LIVE_WRITE_TIMEOUT_MS, uploadFiles, withScratchDirectory } from "./helpers/listing"
import { trackCspViolations } from "./helpers/csp"
import { preview } from "@/locales/en/preview"
import { macroDescriptor, macroBannerDisabled, macroRunConfirm } from "./helpers/macroText"

// Macros in a Word document (.docm): the banner says the document has them and runs nothing; View code lists the
// project; enabling runs nothing either, whatever the project's auto-run procedures (Document_Open, AutoOpen,
// AutoExec). A double click on a MACROBUTTON field asks once, runs its macro in the sandbox with the ribbon inert,
// keeps autosave paused until the post-run prompt is answered, and [Undo run] takes the whole run back as one step;
// the Run list runs a macro too, and [Keep changes] saves. Write lane: the document is uploaded into the test's own
// scratch directory.
test.describe.configure({ mode: "default" })

const DOCM_MIME = "application/vnd.ms-word.document.macroEnabled.12"
const MARKER = "Macro document fixture"
const BUTTON = "Click to stamp"
const STAMP = "Stamped by the macro."
const AUTO_RAN = "AUTO RAN"
// The document's idle autosave pause, and a margin: a run's changes must outlast it unsaved.
const AUTOSAVE_WAIT_MS = 35_000

const AUTO = `    ActiveDocument.Content.InsertBefore "${AUTO_RAN} "`
const THIS_DOCUMENT = ['Attribute VB_Name = "ThisDocument"', "Private Sub Document_Open()", AUTO, "End Sub", ""].join("\r\n")
const MODULE = [
	'Attribute VB_Name = "Module1"',
	"Sub AutoOpen()",
	AUTO,
	"End Sub",
	"Sub AutoExec()",
	AUTO,
	"End Sub",
	"Sub Stamp()",
	'    MsgBox "Stamping the document"',
	`    ActiveDocument.Content.InsertBefore "${STAMP} "`,
	"End Sub",
	""
].join("\r\n")

function pageText(page: Page, text: string): Locator {
	return page.locator(".fo-docx-page").getByText(text).first()
}

function banner(page: Page): Locator {
	return page.getByRole("region", { name: preview.previewOfficeMacroBannerLabel, exact: true })
}

async function openDocument(page: Page, listbox: Locator, name: string): Promise<void> {
	const bytes = await macroDocm({
		modules: [
			{ name: "ThisDocument", kind: "document", source: THIS_DOCUMENT },
			{ name: "Module1", kind: "standard", source: MODULE }
		],
		body: `<w:p><w:r><w:t>${MARKER}</w:t></w:r></w:p>${macroButtonParagraph("Module1.Stamp", `"${BUTTON}"`)}`
	})

	await uploadFiles(page, [{ name, mimeType: DOCM_MIME, buffer: Buffer.from(bytes) }], listbox)

	const row = listbox.getByRole("option", { name })

	await expect(row).toBeVisible({ timeout: LIVE_WRITE_TIMEOUT_MS })
	await row.dblclick()
	await expect(pageText(page, MARKER)).toBeVisible({ timeout: LAZY_VIEWER_TIMEOUT_MS })
	await expect(page.getByRole("button", { name: preview.previewDocxBold, exact: true })).toBeEnabled({ timeout: LAZY_VIEWER_TIMEOUT_MS })
	await expect(banner(page)).toBeVisible({ timeout: LAZY_VIEWER_TIMEOUT_MS })
}

async function enableMacros(page: Page): Promise<void> {
	await banner(page).getByRole("button", { name: preview.previewOfficeMacroEnable }).click()

	const dialog = page.getByRole("dialog").filter({ hasText: preview.previewOfficeMacroConsentBody })

	await expect(dialog).toContainText(preview.previewOfficeMacroConsentNothingBlocked)
	await dialog.getByRole("button", { name: preview.previewOfficeMacroConsentEnable, exact: true }).click()
	await expect(dialog).toHaveCount(0)
	await expect(banner(page).getByRole("button", { name: preview.previewOfficeMacroRunMacro })).toBeVisible()
}

// Closing the document asks about unsaved changes; the dialog is cancelled, the document stays open.
async function expectUnsaved(page: Page): Promise<void> {
	const ask = page.getByRole("alertdialog", { name: preview.previewUnsavedChangesTitle })

	// The first Escape may only leave the editing area.
	await expect(async () => {
		await page.keyboard.press("Escape")
		await expect(ask).toBeVisible({ timeout: 1000 })
	}).toPass({ timeout: 10_000 })
	await ask.getByRole("button", { name: "Cancel" }).click()
	await expect(ask).toHaveCount(0)
}

test("a Word document's macro runs only when asked, as one undo step, with autosave held until the prompt is answered", async ({
	page
}) => {
	const cspViolations = trackCspViolations(page)

	await withScratchDirectory(page, "macro-docx", async ({ listbox, runId }) => {
		await openDocument(page, listbox, `e2e-macro-docx-${runId}.docm`)

		// Disabled on open: nothing ran, and a double click on the button is an ordinary one.
		await expect(banner(page)).toContainText(macroDescriptor("VBA"))
		await expect(banner(page)).toContainText(macroBannerDisabled("VBA"))
		await pageText(page, BUTTON).dblclick()
		await expect(page.getByRole("alertdialog")).toHaveCount(0)
		await expect(page.locator(".fo-docx-page").getByText(AUTO_RAN)).toHaveCount(0)

		// View code lists the project; enabling runs nothing.
		await banner(page).getByRole("button", { name: preview.previewOfficeMacroViewCode }).click()

		const code = page.getByRole("dialog").filter({ hasText: "Module1" })

		await expect(code).toBeVisible()
		await page.keyboard.press("Escape")
		await expect(code).toHaveCount(0)
		await enableMacros(page)
		await expect(page.locator(".fo-docx-page").getByText(AUTO_RAN)).toHaveCount(0)

		// The first trigger asks first.
		await pageText(page, BUTTON).dblclick()

		const confirm = page.getByRole("alertdialog")

		await expect(confirm).toContainText(macroRunConfirm("Module1.Stamp"))
		await confirm.getByRole("button", { name: preview.previewOfficeMacroRun, exact: true }).click()

		// The run holds the ribbon inert while its MsgBox waits.
		const message = page.locator("[data-slot='macro-dialog']")

		await expect(message).toContainText("Stamping the document")
		await expect(page.getByRole("region", { name: preview.previewOfficeMacroRunningLabel })).toBeVisible()
		await expect(page.locator("[data-office-ribbon][inert]").first()).toBeAttached()
		await page.keyboard.press("Alt")
		await expect(page.locator("[data-ribbon-keytips]")).toHaveCount(0)
		await message.getByRole("button", { name: preview.previewOfficeMacroButtonOk, exact: true }).click()

		// The prompt: the change is made, and not saved while unanswered.
		const prompt = page.getByRole("region", { name: preview.previewOfficeMacroFinishedLabel })

		await expect(prompt).toBeVisible()
		await expect(pageText(page, STAMP)).toBeVisible()
		await expect(page.locator("[data-office-ribbon][inert]")).toHaveCount(0)
		await page.waitForTimeout(AUTOSAVE_WAIT_MS)
		await expectUnsaved(page)

		// [Undo run]: the whole run back in one step.
		await prompt.getByRole("button", { name: preview.previewOfficeMacroUndoRun }).click()
		await expect(prompt).toHaveCount(0)
		await expect(page.locator(".fo-docx-page").getByText(STAMP)).toHaveCount(0)

		// The Run list runs it too, without the trigger's confirm; [Keep changes] saves.
		await banner(page).getByRole("button", { name: preview.previewOfficeMacroRunMacro }).click()

		const list = page.getByRole("dialog").filter({ hasText: preview.previewOfficeMacroRunListTitle })

		await list.getByRole("option", { name: /Stamp/ }).click()
		await list.getByRole("button", { name: preview.previewOfficeMacroRun, exact: true }).click()
		await message.getByRole("button", { name: preview.previewOfficeMacroButtonOk, exact: true }).click()
		await expect(prompt).toBeVisible()
		await prompt.getByRole("button", { name: preview.previewOfficeMacroKeepChanges }).click()
		await expect(prompt).toHaveCount(0, { timeout: LIVE_WRITE_TIMEOUT_MS })
		await expect(pageText(page, STAMP)).toBeVisible()

		// Saved: closing asks nothing; no auto-run procedure ran at any point.
		await expect(page.locator(".fo-docx-page").getByText(AUTO_RAN)).toHaveCount(0)
		await expect(async () => {
			await page.keyboard.press("Escape")
			await expect(page.getByRole("alertdialog", { name: preview.previewUnsavedChangesTitle })).toHaveCount(0)
			await expect(pageText(page, MARKER)).toHaveCount(0)
		}).toPass({ timeout: LIVE_WRITE_TIMEOUT_MS })
	})
	expect(cspViolations).toEqual([])
})
