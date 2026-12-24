import type { Locator, Page } from "@playwright/test"
import { macroXlsm } from "@filen/office/testing/macroXlsm"
import { test, expect } from "./fixtures"
import { LAZY_VIEWER_TIMEOUT_MS, LIVE_WRITE_TIMEOUT_MS, uploadFiles, withScratchDirectory } from "./helpers/listing"
import { trackCspViolations } from "./helpers/csp"
import { expectCell, openFromListing } from "./helpers/sheet"
import { preview } from "@/locales/en/preview"
import { macroDescriptor, macroBannerDisabled, macroRunConfirm } from "./helpers/macroText"

// Macros in a workbook (.xlsm): the banner says the workbook has them and runs nothing; View code lists the project;
// enabling runs nothing either, whatever the project's auto-run procedures (Workbook_Open, Auto_Open). A click on a
// shape carrying a macro is an ordinary click until macros are enabled; then a transparent shape's macro is refused,
// and a shown shape's first click asks once, runs its macro in the sandbox with the ribbon inert (Alt opens no KeyTips),
// keeps autosave paused until the post-run prompt is answered, and [Undo run] takes the whole run back as one step; the
// Run list runs a macro too, and [Keep changes] saves. A module with many attribute badges leaves View code its room for
// the code, and the banner and View code fit a phone. A macro's long message is answered on a phone held sideways, and what
// a macro printed is offered after its run. Write lane: the workbook is uploaded into the test's own scratch directory.
test.describe.configure({ mode: "default" })

const XLSM_MIME = "application/vnd.ms-excel.sheet.macroEnabled.12"
const MARKER = "Macro workbook fixture"
const FILLED = "Filled by the macro"
const AUTO_RAN = "AUTO RAN"
// The workbook's idle autosave pause, and a margin: a run's changes must outlast it unsaved.
const AUTOSAVE_WAIT_MS = 35_000

const AUTO = `    Range("C1").Value = "${AUTO_RAN}"`
const THIS_WORKBOOK = ['Attribute VB_Name = "ThisWorkbook"', "Private Sub Workbook_Open()", AUTO, "End Sub", ""].join("\r\n")
const MODULE = [
	'Attribute VB_Name = "Module1"',
	"Sub Auto_Open()",
	AUTO,
	"End Sub",
	"Sub Fill()",
	'    MsgBox "Filling the sheet"',
	`    Range("A2").Value = "${FILLED}"`,
	"End Sub",
	""
].join("\r\n")

const ASKED = "Summary opened"
const PRINTED = "rows added: 12"
// A titled message of several lines without a Cancel: only its buttons answer it.
const ASKING = [
	'Attribute VB_Name = "Module1"',
	"Sub Ask()",
	`    Debug.Print "${PRINTED}"`,
	'    If MsgBox("The import has finished." & vbCrLf & "12 rows were added, 3 were changed." & vbCrLf & "Open the summary now?", vbYesNo, "Import") = vbYes Then',
	`        Range("A2").Value = "${ASKED}"`,
	"    End If",
	"End Sub",
	""
].join("\r\n")

// A module whose every procedure has a description, each one a badge in View code.
const DESCRIBED = [
	'Attribute VB_Name = "Module1"',
	...Array.from({ length: 40 }, (_, index) => {
		const name = `Macro${String(index)}`

		return [`Sub ${name}()`, `Attribute ${name}.VB_Description = "Recorded macro ${String(index)}"`, "End Sub"].join("\r\n")
	}),
	""
].join("\r\n")

function banner(dialog: Locator): Locator {
	return dialog.getByRole("region", { name: preview.previewOfficeMacroBannerLabel, exact: true })
}

function shape(dialog: Locator, name: string): Locator {
	return dialog.locator(`.fo-sheet-object[aria-label="${name}"]`)
}

async function openWorkbook(page: Page, listbox: Locator, name: string, module = MODULE): Promise<Locator> {
	const bytes = await macroXlsm({
		modules: [
			{ name: "ThisWorkbook", kind: "document", source: THIS_WORKBOOK },
			{ name: "Module1", kind: "standard", source: module }
		],
		cells: { A1: MARKER },
		shapes: [
			{ name: "Fill button", macro: "[0]!Fill", from: [4, 1], to: [7, 4], fill: "4472C4", text: "Click to fill" },
			{ name: "Ghost", macro: "[0]!Fill", from: [4, 7], to: [7, 10], fill: null }
		]
	})

	await uploadFiles(page, [{ name, mimeType: XLSM_MIME, buffer: Buffer.from(bytes) }], listbox)

	const dialog = await openFromListing(page, listbox, name)

	await expectCell(dialog, "A1", MARKER, LAZY_VIEWER_TIMEOUT_MS)
	await expect(banner(dialog)).toBeVisible({ timeout: LAZY_VIEWER_TIMEOUT_MS })

	return dialog
}

async function enableMacros(page: Page, dialog: Locator): Promise<void> {
	await banner(dialog).getByRole("button", { name: preview.previewOfficeMacroEnable }).click()

	const consent = page.getByRole("dialog").filter({ hasText: preview.previewOfficeMacroConsentBody })

	await expect(consent).toContainText(preview.previewOfficeMacroConsentNothingBlocked)
	await consent.getByRole("button", { name: preview.previewOfficeMacroConsentEnable, exact: true }).click()
	await expect(consent).toHaveCount(0)
	await expect(banner(dialog).getByRole("button", { name: preview.previewOfficeMacroRunMacro })).toBeVisible()
}

// Closing the workbook asks about unsaved changes; the question is cancelled, the workbook stays open.
async function expectUnsaved(page: Page): Promise<void> {
	const ask = page.getByRole("alertdialog", { name: preview.previewUnsavedChangesTitle })

	await expect(async () => {
		await page.keyboard.press("Escape")
		await expect(ask).toBeVisible({ timeout: 1000 })
	}).toPass({ timeout: 10_000 })
	await ask.getByRole("button", { name: "Cancel" }).click()
	await expect(ask).toHaveCount(0)
}

test("a workbook's macro runs only when asked, as one undo step, with autosave held until the prompt is answered", async ({ page }) => {
	test.slow()

	const cspViolations = trackCspViolations(page)

	await withScratchDirectory(page, "macro-sheet", async ({ listbox, runId }) => {
		const dialog = await openWorkbook(page, listbox, `e2e-macro-sheet-${runId}.xlsm`)

		// Disabled on open: nothing ran, and a click on the shape only selects it.
		await expect(banner(dialog)).toContainText(macroDescriptor("VBA"))
		await expect(banner(dialog)).toContainText(macroBannerDisabled("VBA"))
		await expectCell(dialog, "C1", "")
		await shape(dialog, "Fill button").click()
		await expect(shape(dialog, "Fill button")).toHaveAttribute("data-selected", "")
		await expect(page.getByRole("alertdialog")).toHaveCount(0)

		// View code lists the project; enabling runs nothing.
		await banner(dialog).getByRole("button", { name: preview.previewOfficeMacroViewCode }).click()

		const code = page.getByRole("dialog").filter({ hasText: "Module1" })

		await expect(code).toBeVisible()
		await page.keyboard.press("Escape")
		await expect(code).toHaveCount(0)
		await enableMacros(page, dialog)
		await expectCell(dialog, "C1", "")

		// A transparent shape's macro is refused, with no question asked.
		await shape(dialog, "Ghost").click()
		await expect(page.getByText(preview.previewOfficeMacroTriggerHidden)).toBeVisible()
		await expect(page.getByRole("alertdialog")).toHaveCount(0)

		// The first click on a shown shape asks first.
		await shape(dialog, "Fill button").click()

		const confirm = page.getByRole("alertdialog")

		await expect(confirm).toContainText(macroRunConfirm("Module1.Fill"))
		await confirm.getByRole("button", { name: preview.previewOfficeMacroRun, exact: true }).click()

		// The run holds the ribbon inert while its MsgBox waits: Alt opens no KeyTips.
		const message = page.locator("[data-slot='macro-dialog']")

		await expect(message).toContainText("Filling the sheet")
		await expect(page.getByRole("region", { name: preview.previewOfficeMacroRunningLabel })).toBeVisible()
		await expect(dialog.locator("[data-sheet-pane='toolbar'][inert]")).toBeAttached()
		await page.keyboard.press("Alt")
		await expect(page.locator("[data-ribbon-keytips]")).toHaveCount(0)
		await message.getByRole("button", { name: preview.previewOfficeMacroButtonOk, exact: true }).click()

		// The prompt: the change is made, and not saved while unanswered.
		const prompt = page.getByRole("region", { name: preview.previewOfficeMacroFinishedLabel })

		await expect(prompt).toBeVisible()
		await expect(dialog.locator("[data-sheet-pane='toolbar'][inert]")).toHaveCount(0)
		await expectCell(dialog, "A2", FILLED)
		await page.waitForTimeout(AUTOSAVE_WAIT_MS)
		await expectUnsaved(page)

		// [Undo run]: the whole run back in one step.
		await prompt.getByRole("button", { name: preview.previewOfficeMacroUndoRun }).click()
		await expect(prompt).toHaveCount(0)
		await expectCell(dialog, "A2", "")

		// The Run list runs it too, without the trigger's confirm; [Keep changes] saves.
		await banner(dialog).getByRole("button", { name: preview.previewOfficeMacroRunMacro }).click()

		const list = page.getByRole("dialog").filter({ hasText: preview.previewOfficeMacroRunListTitle })

		await list.getByRole("option", { name: /^Fill/ }).click()
		await list.getByRole("button", { name: preview.previewOfficeMacroRun, exact: true }).click()
		await message.getByRole("button", { name: preview.previewOfficeMacroButtonOk, exact: true }).click()
		await expect(prompt).toBeVisible()
		await prompt.getByRole("button", { name: preview.previewOfficeMacroKeepChanges }).click()
		await expect(prompt).toHaveCount(0, { timeout: LIVE_WRITE_TIMEOUT_MS })
		await expectCell(dialog, "A2", FILLED)

		// Saved: closing asks nothing; no auto-run procedure ran at any point.
		await expectCell(dialog, "C1", "")
		await expect(async () => {
			await page.keyboard.press("Escape")
			await expect(page.getByRole("alertdialog", { name: preview.previewUnsavedChangesTitle })).toHaveCount(0)
			await expect(dialog.getByRole("grid")).toHaveCount(0)
		}).toPass({ timeout: LIVE_WRITE_TIMEOUT_MS })
	})
	expect(cspViolations).toEqual([])
})

test("View code keeps room for the code beside many badges, and it and the banner fit a phone", async ({ page }) => {
	await withScratchDirectory(page, "macro-view", async ({ listbox, runId }) => {
		const dialog = await openWorkbook(page, listbox, `e2e-macro-view-${runId}.xlsm`, DESCRIBED)
		const viewCode = banner(dialog).getByRole("button", { name: preview.previewOfficeMacroViewCode })
		const code = page.getByRole("dialog").filter({ hasText: "Module1" })
		const source = code.locator("[data-slot='macro-source']")

		for (const [viewport, minWidth] of [
			[{ width: 1280, height: 720 }, 500],
			[{ width: 390, height: 844 }, 250]
		] as const) {
			await page.setViewportSize(viewport)

			for (const name of [preview.previewOfficeMacroViewCode, preview.previewOfficeMacroEnable]) {
				// 0.99: a text-sized box can end a fraction of a pixel outside.
				await expect(banner(dialog).getByRole("button", { name })).toBeInViewport({ ratio: 0.99 })
			}

			await expect.poll(async () => (await banner(dialog).locator("p").boundingBox())?.width ?? 0).toBeGreaterThanOrEqual(200)

			await viewCode.click()
			await code.getByRole("button", { name: /^Module1/ }).click()
			await expect(code.getByRole("group", { name: "Module1", exact: true }).locator("[data-macro-attribute]")).toHaveCount(41)
			await expect.poll(async () => (await source.boundingBox())?.height ?? 0).toBeGreaterThanOrEqual(150)
			await expect.poll(async () => (await source.boundingBox())?.width ?? 0).toBeGreaterThanOrEqual(minWidth)
			await page.keyboard.press("Escape")
			await expect(code).toHaveCount(0)
		}
	})
})

test("a macro's long message can be answered in a short window, and what the macro printed is offered after it", async ({ page }) => {
	await withScratchDirectory(page, "macro-short", async ({ listbox, runId }) => {
		const dialog = await openWorkbook(page, listbox, `e2e-macro-short-${runId}.xlsm`, ASKING)
		const message = page.locator("[data-slot='macro-dialog']")
		const list = page.getByRole("dialog").filter({ hasText: preview.previewOfficeMacroRunListTitle })
		const size = page.viewportSize()
		const ask = async (): Promise<void> => {
			await banner(dialog).getByRole("button", { name: preview.previewOfficeMacroRunMacro }).click()
			await list.getByRole("option", { name: /^Ask/ }).click()
			await list.getByRole("button", { name: preview.previewOfficeMacroRun, exact: true }).click()
			await expect(message).toContainText("Open the summary now?")
		}

		await enableMacros(page, dialog)

		// No: nothing changed, so there is no prompt, only what was printed.
		await ask()
		await message.getByRole("button", { name: preview.previewOfficeMacroButtonNo, exact: true }).click()

		const printed = page.getByRole("region", { name: preview.previewOfficeMacroOutputLabel })

		await printed.getByRole("button", { name: preview.previewOfficeMacroShowOutput }).click()
		await expect(printed).toContainText(PRINTED)
		await printed.getByRole("button", { name: "Close" }).click()
		await expect(printed).toHaveCount(0)

		// Taller than the sheet's area on a phone held sideways: the message scrolls to its buttons.
		await ask()
		await page.setViewportSize({ width: 844, height: 340 })

		const yes = message.getByRole("button", { name: preview.previewOfficeMacroButtonYes, exact: true })

		await yes.scrollIntoViewIfNeeded()
		await expect(yes).toBeInViewport({ ratio: 0.99 })
		await yes.click()

		if (size !== null) {
			await page.setViewportSize(size)
		}

		const prompt = page.getByRole("region", { name: preview.previewOfficeMacroFinishedLabel })

		await expectCell(dialog, "A2", ASKED)
		await prompt.getByRole("button", { name: preview.previewOfficeMacroUndoRun }).click()
		await expect(prompt).toHaveCount(0)
		await expectCell(dialog, "A2", "")
	})
})
