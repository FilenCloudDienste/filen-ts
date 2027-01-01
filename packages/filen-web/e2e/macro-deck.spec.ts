import type { Locator, Page } from "@playwright/test"
import { macroPptm, type MacroShape } from "@filen/office/testing/macroDeck"
import { test, expect } from "./fixtures"
import { LAZY_VIEWER_TIMEOUT_MS, LIVE_WRITE_TIMEOUT_MS, uploadFiles, withScratchDirectory } from "./helpers/listing"
import { trackCspViolations } from "./helpers/csp"
import { modClick } from "./helpers/modkey"
import { preview } from "@/locales/en/preview"
import { macroDescriptor, macroBannerDisabled, macroRunConfirm } from "./helpers/macroText"

// Macros in a PowerPoint deck (.pptm): the banner says the deck has them and runs nothing; View code lists the project;
// enabling runs nothing either. A Ctrl+click on a shape whose click action names a macro asks once, runs it in the
// sandbox, keeps autosave paused until the post-run prompt is answered, and [Undo run] takes the whole run back as one
// step; [Keep changes] saves. A full-slide transparent shape with a macro and a hover action never run. Write lane: the
// deck is uploaded into the test's own scratch directory.
test.describe.configure({ mode: "default" })

const PPTM_MIME = "application/vnd.ms-powerpoint.presentation.macroEnabled.12"
const LABEL = "Start"
const DONE = "Done by the macro"
// The deck's idle autosave pause, and a margin: a run's changes must outlast it unsaved.
const AUTOSAVE_WAIT_MS = 35_000

const MODULE = [
	'Attribute VB_Name = "Module1"',
	"Sub Go()",
	'    MsgBox "Changing the button"',
	`    ActivePresentation.Slides(1).Shapes("Button").TextFrame.TextRange.Text = "${DONE}"`,
	"End Sub",
	"Sub Hovered()",
	`    ActivePresentation.Slides(1).Shapes("Button").TextFrame.TextRange.Text = "hovered"`,
	"End Sub",
	""
].join("\r\n")

const BUTTON: MacroShape = {
	id: 2,
	name: "Button",
	box: { x: 914_400, y: 914_400, width: 3_657_600, height: 914_400 },
	text: LABEL,
	fill: { rgb: "4472C4" },
	click: "Module1.Go"
}
const HOVER: MacroShape = {
	id: 3,
	name: "Hover",
	box: { x: 914_400, y: 3_200_400, width: 3_657_600, height: 914_400 },
	text: "Hover me",
	fill: { rgb: "ED7D31" },
	hover: "Hovered"
}
// A shape over the whole slide, with nothing drawn: its macro must never run.
const COVER: MacroShape = { id: 4, name: "Cover", box: { x: 0, y: 0, width: 12_192_000, height: 6_858_000 }, click: "Go" }

function canvas(page: Page): Locator {
	return page.locator("[data-fo-slide-canvas]")
}

function slideText(page: Page, text: string): Locator {
	return canvas(page).locator(".fo-docx-run").filter({ hasText: text, visible: true }).first()
}

function banner(page: Page): Locator {
	return page.getByRole("region", { name: preview.previewOfficeMacroBannerLabel, exact: true })
}

// The click targets of the slide's actions, in the slide's order.
function hotspots(page: Page): Locator {
	return canvas(page).locator("[data-fo-hotspot]")
}

async function openDeck(page: Page, listbox: Locator, name: string, shapes: readonly MacroShape[]): Promise<void> {
	const bytes = await macroPptm({ modules: [{ name: "Module1", kind: "standard", source: MODULE }], shapes })

	await uploadFiles(page, [{ name, mimeType: PPTM_MIME, buffer: Buffer.from(bytes) }], listbox)

	const row = listbox.getByRole("option", { name })

	await expect(row).toBeVisible({ timeout: LIVE_WRITE_TIMEOUT_MS })
	await row.dblclick()
	await expect(slideText(page, LABEL)).toBeVisible({ timeout: LAZY_VIEWER_TIMEOUT_MS })
	await expect(banner(page)).toBeVisible({ timeout: LAZY_VIEWER_TIMEOUT_MS })
}

async function enableMacros(page: Page): Promise<void> {
	const enable = banner(page).getByRole("button", { name: preview.previewOfficeMacroEnable })

	// Offered once the macros were inspected, which downloads their part of the stored deck first.
	await expect(enable).toBeVisible({ timeout: LAZY_VIEWER_TIMEOUT_MS })
	await enable.click()

	const dialog = page.getByRole("dialog").filter({ hasText: preview.previewOfficeMacroConsentBody })

	await expect(dialog).toContainText(preview.previewOfficeMacroConsentNothingBlocked)
	await dialog.getByRole("button", { name: preview.previewOfficeMacroConsentEnable, exact: true }).click()
	await expect(dialog).toHaveCount(0)
	await expect(banner(page).getByRole("button", { name: preview.previewOfficeMacroRunMacro })).toBeVisible()
}

test("a deck's macro runs only when asked, as one undo step, with autosave held until the prompt is answered", async ({ page }) => {
	const cspViolations = trackCspViolations(page)

	await withScratchDirectory(page, "macro-deck", async ({ listbox, runId }) => {
		await openDeck(page, listbox, `e2e-macro-deck-${runId}.pptm`, [BUTTON, HOVER])

		// Disabled on open: nothing ran, and a click is an ordinary (refused) action.
		await expect(banner(page)).toContainText(macroDescriptor("VBA"))
		await expect(banner(page)).toContainText(macroBannerDisabled("VBA"))
		await modClick(hotspots(page).first())
		await expect(page.getByRole("alertdialog")).toHaveCount(0)
		await expect(slideText(page, LABEL)).toBeVisible()

		// View code lists the project; enabling runs nothing.
		await banner(page).getByRole("button", { name: preview.previewOfficeMacroViewCode }).click()

		const code = page.getByRole("dialog").filter({ hasText: "Module1" })

		await expect(code).toBeVisible()
		await page.keyboard.press("Escape")
		await expect(code).toHaveCount(0)
		await enableMacros(page)
		await expect(slideText(page, LABEL)).toBeVisible()

		// Hovering a shape whose hover action names a macro runs nothing.
		await slideText(page, "Hover me").hover({ force: true })
		await expect(page.getByRole("alertdialog")).toHaveCount(0)
		await expect(page.getByRole("region", { name: preview.previewOfficeMacroRunningLabel })).toHaveCount(0)

		// The first trigger asks first.
		await modClick(hotspots(page).first())

		const confirm = page.getByRole("alertdialog")

		await expect(confirm).toContainText(macroRunConfirm("Module1.Go"))
		await confirm.getByRole("button", { name: preview.previewOfficeMacroRun, exact: true }).click()

		// The run holds the ribbon inert while its MsgBox waits.
		const message = page.locator("[data-slot='macro-dialog']")

		await expect(message).toContainText("Changing the button")
		await expect(page.getByRole("region", { name: preview.previewOfficeMacroRunningLabel })).toBeVisible()
		await expect(page.locator("[inert][data-office-ribbon], [inert] [data-office-ribbon]").first()).toBeAttached()
		await page.keyboard.press("Alt")
		await expect(page.locator("[data-ribbon-keytips]")).toHaveCount(0)
		await message.getByRole("button", { name: preview.previewOfficeMacroButtonOk, exact: true }).click()

		// The prompt: the change is made, and not saved while unanswered.
		const prompt = page.getByRole("region", { name: preview.previewOfficeMacroFinishedLabel })

		await expect(prompt).toBeVisible()
		await expect(slideText(page, DONE)).toBeVisible()
		await expect(page.locator("[inert][data-office-ribbon], [inert] [data-office-ribbon]")).toHaveCount(0)
		await page.waitForTimeout(AUTOSAVE_WAIT_MS)
		await expect(page.getByText(preview.previewPptxEditorUnsaved).first()).toBeAttached()

		// [Undo run]: the whole run back in one step.
		await prompt.getByRole("button", { name: preview.previewOfficeMacroUndoRun }).click()
		await expect(prompt).toHaveCount(0)
		await expect(slideText(page, LABEL)).toBeVisible()
		await expect(canvas(page).getByText(DONE)).toHaveCount(0)

		// Later triggers in this open run without asking; [Keep changes] saves.
		await modClick(hotspots(page).first())
		await expect(page.getByRole("alertdialog")).toHaveCount(0)
		await message.getByRole("button", { name: preview.previewOfficeMacroButtonOk, exact: true }).click()
		await expect(prompt).toBeVisible()
		await prompt.getByRole("button", { name: preview.previewOfficeMacroKeepChanges }).click()
		await expect(prompt).toHaveCount(0, { timeout: LIVE_WRITE_TIMEOUT_MS })
		await expect(page.getByText(preview.previewPptxEditorUnsaved)).toHaveCount(0, { timeout: LIVE_WRITE_TIMEOUT_MS })
		await expect(slideText(page, DONE)).toBeVisible()
	})
	expect(cspViolations).toEqual([])
})

test("a full-slide transparent shape's macro is refused", async ({ page }) => {
	await withScratchDirectory(page, "macro-deck-cover", async ({ listbox, runId }) => {
		await openDeck(page, listbox, `e2e-macro-deck-cover-${runId}.pptm`, [BUTTON, COVER])
		await enableMacros(page)

		// The cover is the topmost action at any point of the slide.
		await modClick(hotspots(page).last())
		await expect(page.getByText(preview.previewOfficeMacroTriggerHidden)).toBeVisible()
		await expect(page.getByRole("alertdialog")).toHaveCount(0)
		await expect(page.getByRole("region", { name: preview.previewOfficeMacroRunningLabel })).toHaveCount(0)
		await expect(slideText(page, LABEL)).toBeVisible()
	})
})
