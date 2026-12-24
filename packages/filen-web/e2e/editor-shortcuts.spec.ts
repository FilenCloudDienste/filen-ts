import { test, expect } from "./fixtures"
import { bootTo, enterScratchDirectory, trashScratchDirectory, uploadFiles, LIVE_WRITE_TIMEOUT_MS } from "./helpers/listing"
import { focusEditorSurface } from "./helpers/editor"
import { resolveEditorModKey, resolveModKey } from "./helpers/modkey"
import { preview } from "@/locales/en/preview"

// The file editor's shortcuts on a real CodeMirror: find and replace (bound inside the editor, so the
// drive listing's own mod+f search stays out of it) opening the command bar's find field in place of
// CodeMirror's panel, Escape closing it without closing the file, the markdown formatting keys, the
// rendered/source switch (locked while dirty) and mod+s. Find, replace and the formatting keys are keymap
// actions, so they follow the app's "mod"; select all is CodeMirror's own, whose "mod" can differ from the app's
// under Playwright's device emulation (helpers/modkey.ts), hence the two resolvers. Then the arrow keys and the wheel in
// live preview, whose rows and heights only a browser lays out.
test.describe.configure({ mode: "default" })

test("the file editor's shortcuts: find, replace, markdown formatting, preview toggle and save", async ({ page }) => {
	const runId = crypto.randomUUID()
	const scratchName = `e2e-editor-keys-${runId}`
	const fileName = `e2e-editor-keys-${runId}.md`

	await bootTo(page)

	try {
		const { listbox } = await enterScratchDirectory(page, scratchName)

		await uploadFiles(page, [{ name: fileName, mimeType: "text/markdown", buffer: Buffer.from("plain words here", "utf8") }], listbox)

		const row = listbox.getByRole("option", { name: fileName })

		await row.dblclick()

		const dialog = page.getByRole("dialog")
		const appMod = await resolveModKey(page)
		const editorMod = await resolveEditorModKey(page)

		// An editable file opens in live preview; its key switches the same editor to the source.
		const content = dialog.locator(".cm-content")

		await expect(dialog.locator(".cm-editor.cm-lp")).toBeVisible({ timeout: 30_000 })
		await focusEditorSurface(content)
		await page.keyboard.press(`${appMod}+Alt+V`)
		await expect(dialog.locator(".cm-editor.cm-lp")).toHaveCount(0)
		await expect(content).toBeFocused()

		// Find opens the command bar's find field, not the listing's search nor CodeMirror's panel; Escape
		// closes it and leaves the file open.
		await page.keyboard.press(`${appMod}+F`)

		const findField = dialog.getByRole("searchbox", { name: preview.previewDocxFindPlaceholder })

		await expect(findField).toBeFocused()
		await expect(dialog.locator(".cm-search")).toHaveCount(0)
		await page.keyboard.press("Escape")
		await expect(findField).toHaveCount(0)
		await expect(dialog).toBeVisible()

		// Replace opens the same field with its replace field beside it.
		await focusEditorSurface(content)
		await page.keyboard.press(`${appMod}+Alt+F`)
		await expect(dialog.getByRole("textbox", { name: preview.previewDocxReplacePlaceholder })).toBeVisible()
		await expect(findField).toBeFocused()
		await page.keyboard.press("Escape")
		await expect(findField).toHaveCount(0)

		// Bold around a double-clicked word; the buffer is dirty, which locks the preview toggle.
		const line = content.getByText("plain words here")
		// Where "words" is drawn, by the fonts this browser has.
		const words = await line.evaluate(element => {
			const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT)

			for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
				const start = node.textContent?.indexOf("words") ?? -1

				if (start >= 0) {
					const range = document.createRange()

					range.setStart(node, start)
					range.setEnd(node, start + "words".length)

					const rect = range.getBoundingClientRect()
					const box = element.getBoundingClientRect()

					return { x: rect.left - box.left + rect.width / 2, y: rect.top - box.top + rect.height / 2 }
				}
			}

			throw new Error('no "words" in the line')
		})

		await line.dblclick({ position: words })
		await page.keyboard.press(`${appMod}+B`)
		await expect(content).toContainText("plain **words** here")
		await page.keyboard.press(`${appMod}+Shift+V`)
		await expect(content).toBeVisible()

		// A link around the whole line, with its url placeholder selected and typed over.
		await page.keyboard.press(`${editorMod}+A`)
		await page.keyboard.press(`${appMod}+K`)
		await page.keyboard.type("https://filen.io")
		await expect(content).toContainText("[plain **words** here](https://filen.io)")

		// mod+s saves: the Save button goes, as there is nothing left to save.
		const saveButton = dialog.getByRole("button", { name: "Save", exact: true })

		await expect(saveButton).toBeVisible()
		await page.keyboard.press(`${appMod}+S`)
		await expect(saveButton).toHaveCount(0, { timeout: LIVE_WRITE_TIMEOUT_MS })

		// The saved version opens in the editing view last chosen (Source), and the toggle, unlocked now, reads it.
		await expect(content).toContainText("[plain **words** here](https://filen.io)", { timeout: 30_000 })
		await focusEditorSurface(content)
		await page.keyboard.press(`${appMod}+Shift+V`)
		await expect(dialog.getByRole("link", { name: "plain words here" })).toBeVisible({ timeout: 30_000 })
	} finally {
		await page.keyboard.press("Escape").catch(() => undefined)
		await trashScratchDirectory(page, scratchName)
	}
})

test("the arrow keys walk every row of a wrapped line before they enter the table or formula beside it", async ({ page }) => {
	const runId = crypto.randomUUID()
	const scratchName = `e2e-editor-rows-${runId}`
	const fileName = `e2e-editor-rows-${runId}.md`
	const words = "word ".repeat(120).trim()
	const markdown = `# ${words}\n| a | b |\n| --- | --- |\n| 1 | 2 |\n\n\`\`\`math\nx^2\n\`\`\`\n${words}`

	await bootTo(page)

	try {
		const { listbox } = await enterScratchDirectory(page, scratchName)

		await uploadFiles(page, [{ name: fileName, mimeType: "text/markdown", buffer: Buffer.from(markdown, "utf8") }], listbox)
		await listbox.getByRole("option", { name: fileName }).dblclick()

		const live = page.getByRole("dialog").locator(".cm-editor.cm-lp")
		const editorMod = await resolveEditorModKey(page)

		await expect(live).toBeVisible({ timeout: 30_000 })
		await focusEditorSurface(live.locator(".cm-content"))

		// A block is drawn until the cursor is in it, so the presses it takes are the rows walked.
		for (const { start, key, block } of [
			{ start: "Home", key: "ArrowDown", block: live.locator(".cm-lp-table") },
			{ start: "End", key: "ArrowUp", block: live.locator(".cm-lp-embed-block") }
		]) {
			await page.keyboard.press(`${editorMod}+${start}`)
			await expect(block).toHaveCount(1)

			let presses = 0

			while (presses < 100 && (await block.count()) === 1) {
				await page.keyboard.press(key)
				presses++
			}

			expect(presses).toBeGreaterThan(2)
			await expect(block).toHaveCount(0)
		}
	} finally {
		await page.keyboard.press("Escape").catch(() => undefined)
		await trashScratchDirectory(page, scratchName)
	}
})

// Its drawn table and its source differ in height by thousands of pixels, and it is drawn only while it is near.
test("the wheel gets past a long table in live preview and back up", async ({ page }) => {
	const runId = crypto.randomUUID()
	const scratchName = `e2e-editor-wheel-${runId}`
	const fileName = `e2e-editor-wheel-${runId}.md`
	const paragraphs = (count: number) => Array.from({ length: count }, (_, index) => `Paragraph ${String(index)} with **bold** text.\n`)
	const rows = Array.from({ length: 200 }, (_, index) => `| row ${String(index)} | word word |`)
	const markdown = [...paragraphs(30), "| name | value |", "| --- | --- |", ...rows, "", ...paragraphs(200)].join("\n")

	await bootTo(page)

	try {
		const { listbox } = await enterScratchDirectory(page, scratchName)

		await uploadFiles(page, [{ name: fileName, mimeType: "text/markdown", buffer: Buffer.from(markdown, "utf8") }], listbox)
		await listbox.getByRole("option", { name: fileName }).dblclick()

		const live = page.getByRole("dialog").locator(".cm-editor.cm-lp")
		const scroller = live.locator(".cm-scroller")

		await expect(live).toBeVisible({ timeout: 30_000 })
		await scroller.hover()

		const fromEnd = () => scroller.evaluate(element => element.scrollHeight - element.clientHeight - element.scrollTop)
		const fromStart = () => scroller.evaluate(element => element.scrollTop)

		for (const { delta, left } of [
			{ delta: 600, left: fromEnd },
			{ delta: -600, left: fromStart }
		]) {
			for (let step = 0; step < 150 && (await left()) > 1; step++) {
				await page.mouse.wheel(0, delta)
				await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
			}

			expect(await left()).toBeLessThanOrEqual(1)
		}
	} finally {
		await page.keyboard.press("Escape").catch(() => undefined)
		await trashScratchDirectory(page, scratchName)
	}
})
