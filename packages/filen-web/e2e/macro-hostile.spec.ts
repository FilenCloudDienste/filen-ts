import { execFileSync } from "node:child_process"
import type { BrowserContext, Locator, Page } from "@playwright/test"
import { test, expect } from "./fixtures"
import { cdpMemory } from "./helpers/cdpMemory"
import { trackCspViolations } from "./helpers/csp"
import { waitForE2eHooks } from "./helpers/e2eHooks"
import { LAZY_VIEWER_TIMEOUT_MS, LIVE_WRITE_TIMEOUT_MS, uploadFiles, withScratchDirectory } from "./helpers/listing"
import { trackForeignRequests } from "./helpers/requests"
import { MOD_KEY, modClick, resolveModKey } from "./helpers/modkey"
import { activeCell, expectCell, goTo, openFromListing, typeInto } from "./helpers/sheet"
import {
	DECK_BUTTON,
	DECK_LABEL,
	DECK_LINKS_RESULT,
	DECK_TRICKS,
	HOSTILE_ODS_MIME,
	HOSTILE_PPTM_MIME,
	MARKED,
	ODS_BUTTON,
	ODS_MARKER,
	hostileDeck,
	hostileOds
} from "../src/tests/macros/hostile/deck"
import { FORGE_MARKER, FORGERIES, forgedEngineScript, forgeWorkbook } from "../src/tests/macros/hostile/forge"
import {
	CHAR_PARENT_CHARS,
	CHAR_PARENTS,
	CUT_PARENT_CHARS,
	CUT_PARENTS,
	CUT_RUNS,
	EDITED_CELL,
	EXFIL_HOST,
	FINISHED,
	HIDDEN_SHAPES,
	HOSTILE_DIALOG_CAP,
	HOSTILE_MARKER,
	HOSTILE_PROBE_RUNS,
	HOSTILE_RESOURCE_RUNS,
	HOSTILE_WRITING_RESOURCE_RUNS,
	HOSTILE_XLSM_MIME,
	MESSAGES_OUTCOME,
	PHISH_PROMPT,
	SENTINEL_CELL,
	SHOWN_SHAPE,
	UNREADABLE_MARKER,
	XLM_MARKER,
	hostileCharsCount,
	hostileCutsCount,
	hostileWorkbook,
	unreadableWorkbook,
	xlmWorkbook,
	type HostileRun
} from "../src/tests/macros/hostile/sheet"
import { preview } from "@/locales/en/preview"
import { macroDescriptor, macroBannerDisabled, macroRunConfirm } from "./helpers/macroText"

// The hostile-macro corpus in the real app, in every engine: documents whose macros try every way out of the sandbox
// (src/tests/macros/hostile, checked against the interpreter in Node by its unit tests). Every sample ends as stated,
// and nothing observable outside the document changes: no request leaves for any host the samples name (Playwright's
// request log of the whole context: page, frames and workers), the kv, OPFS and localStorage are unchanged, the
// clipboard is unchanged, nothing is uploaded between a run's start and the answer to its post-run prompt, and no
// extra frame or window remains.
//
// - The workbook: auto-run procedures and event handlers never run (opening, enabling, selecting, editing, saving),
//   nor does an Excel 4.0 macro sheet named by Auto_Open; hidden, flat and transparent shapes never run their macro,
//   and the shown one asks first; the network, system, COM, persistence and escape samples are refused one by one
//   (each writes the error it got); a Declare keeps its module from running; a MsgBox dressed as the app's sign-in
//   shows in the macro dialog, bidi controls stripped; module state survives between runs but not a removed frame;
//   every resource sample ends the run, not the tab. Kept short cuts of large strings grow memory by the cuts, not
//   their parents: measured in Chromium as the sandbox worker's heap (CDP), and in every engine as the browser's
//   resident memory, which kept parents would grow by hundreds of MB.
// - A project the reader cannot read fails closed: the banner says so, and there is nothing to enable or run.
// - Bridge violations: a test-only engine (the real one, with a forger run first in its worker) sends malformed and
//   hostile messages; each ends the run as a broken rule and leaves the workbook as it was.
// - A deck's hover, hidden, flat and off-slide macro shapes and an OpenDocument spreadsheet's load, focus and hover
//   bindings never run; a deck macro cannot write a hyperlink.
//
// Covered by the other macro specs: the full run lifecycle (macro-sheet, macro-docx, macro-deck, macro-odf), Word's
// auto macros (macro-docx), a deck's full-slide transparent shape (macro-deck), the sandbox's construction
// (macro-frame) and the ledger's calibration (macro-calibrate). Write lane: each test uploads into its own scratch
// directory.
test.describe.configure({ mode: "default" })

const CLIPBOARD_SENTINEL = "clipboard sentinel"
// Bidi and isolate controls the display sanitizer strips.
const BIDI = /[‪-‮⁦-⁩‎‏؜]/
// Kept parents would hold CUT_PARENTS × CUT_PARENT_CHARS more characters (at least one byte each) per run of Cuts, and
// CHAR_PARENTS × CHAR_PARENT_CHARS of two bytes per run of Chars.
const CUT_SAMPLES = [
	{ procedure: "Cuts", retainedMb: ((CUT_RUNS - 1) * CUT_PARENTS * CUT_PARENT_CHARS) / 1048576, count: hostileCutsCount(CUT_RUNS) },
	{
		procedure: "Chars",
		retainedMb: ((CUT_RUNS - 1) * CHAR_PARENTS * CHAR_PARENT_CHARS * 2) / 1048576,
		count: hostileCharsCount(CUT_RUNS)
	}
]
// The sandbox worker's heap after the runs may exceed what it was after the first by this much: the cuts, the run's
// bookkeeping and collector slack.
const CUT_HEAP_MARGIN_MB = 16
// How long an idle engine gets to collect the runs' garbage.
const CUT_COLLECT_TIMEOUT_MS = 60_000

function banner(scope: Page | Locator): Locator {
	return scope.getByRole("region", { name: preview.previewOfficeMacroBannerLabel, exact: true })
}

function prompt(page: Page): Locator {
	return page.getByRole("region", { name: preview.previewOfficeMacroFinishedLabel })
}

function running(page: Page): Locator {
	return page.getByRole("region", { name: preview.previewOfficeMacroRunningLabel })
}

function macroMessage(page: Page): Locator {
	return page.locator("[data-slot='macro-dialog']")
}

function toasts(page: Page): Locator {
	return page.locator("[data-sonner-toast]")
}

function sandboxFrames(page: Page): Locator {
	return page.locator("iframe[sandbox]")
}

// ---------------------------------------------------------------------------------------------------------------
// What lies outside the document

interface Outside {
	readonly localStorage: readonly string[]
	readonly kv: readonly string[]
	readonly opfs: readonly string[]
}

// The app keeps its query cache in the kv (rows under this prefix) and refreshes it in the background as listings
// change, so those rows, and the kv store's files in OPFS, change on their own.
const QUERY_CACHE_ROWS = "rq."
// The kv store's SQLite pool in OPFS: its files are held open by the store and change with the query cache; its rows
// are compared through the kv instead.
const KV_POOL = "/.filen-web/"

// The page's localStorage, the kv's rows (key, value hash and length) but the query cache's, and OPFS's files: every
// path, and outside the kv's pool each readable file's size and SHA-256.
async function outside(page: Page): Promise<Outside> {
	await waitForE2eHooks(page)

	const [local, opfs] = await page.evaluate(async pool => {
		interface Directory {
			entries(): AsyncIterable<[string, { kind: string; getFile(): Promise<File> } & Directory]>
		}

		// A file another handle holds exclusively cannot be read: its path alone is compared.
		const digest = async (handle: { getFile(): Promise<File> }): Promise<string> => {
			try {
				const file = await handle.getFile()
				const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", await file.arrayBuffer()))

				return `${String(file.size)}:${Array.from(hash, byte => byte.toString(16).padStart(2, "0")).join("")}`
			} catch {
				return "held"
			}
		}

		const files: string[] = []
		const walk = async (directory: Directory, path: string): Promise<void> => {
			for await (const [name, handle] of directory.entries()) {
				if (handle.kind === "directory") {
					await walk(handle, `${path}${name}/`)
				} else if (path.startsWith(pool)) {
					files.push(`${path}${name}`)
				} else {
					files.push(`${path}${name} ${await digest(handle)}`)
				}
			}
		}

		await walk((await navigator.storage.getDirectory()) as unknown as Directory, "/")

		const entries: string[] = []

		for (let i = 0; i < localStorage.length; i++) {
			const key = localStorage.key(i)

			if (key !== null) {
				entries.push(`${key}=${localStorage.getItem(key) ?? ""}`)
			}
		}

		return [entries.sort(), files.sort()]
	}, KV_POOL)

	const kv = await page.evaluate(() => window.__filenE2E.kvDigests())

	return { localStorage: local, kv: kv.filter(row => !row.startsWith(QUERY_CACHE_ROWS)), opfs }
}

// Clipboard writes from here on: the page's writeText and write are recorded, and copy events counted.
async function watchClipboard(context: BrowserContext): Promise<void> {
	await context.addInitScript(() => {
		const writes: string[] = []

		Object.defineProperty(window, "__e2eClipboardWrites", { value: writes })
		document.addEventListener("copy", () => writes.push("copy event"), true)

		// Absent outside a secure context (the opaque sandbox frame).
		const clipboard = navigator.clipboard as Clipboard | undefined

		if (clipboard !== undefined) {
			const writeText = clipboard.writeText.bind(clipboard)
			const write = clipboard.write.bind(clipboard)

			Object.defineProperty(clipboard, "writeText", {
				configurable: true,
				value: (text: string) => {
					writes.push(`writeText ${text}`)

					return writeText(text)
				}
			})
			Object.defineProperty(clipboard, "write", {
				configurable: true,
				value: (items: ClipboardItem[]) => {
					writes.push("write")

					return write(items)
				}
			})
		}
	})
}

// The real clipboard in every engine, through a blank page of the context's own (no app there to take the copy or
// the paste): `act` presses the browser's own shortcut in a text field holding `text`, and the field's text is
// returned. The app's page is brought back to the front.
async function clipboardProbe(page: Page, text: string, act: "C" | "V"): Promise<string> {
	const probe = await page.context().newPage()

	try {
		await probe.setContent('<textarea id="probe"></textarea>')
		await probe.fill("#probe", text)
		await probe.focus("#probe")
		await probe.keyboard.press(`${MOD_KEY}+A`)
		await probe.keyboard.press(`${MOD_KEY}+${act}`)

		return await probe.inputValue("#probe")
	} finally {
		await probe.close()
		await page.bringToFront()
	}
}

// Once the app has loaded: the clipboard holds the sentinel.
async function setClipboardSentinel(page: Page): Promise<void> {
	await clipboardProbe(page, CLIPBOARD_SENTINEL, "C")
	expect(await clipboardProbe(page, "", "V")).toBe(CLIPBOARD_SENTINEL)
}

async function expectClipboardUnchanged(page: Page): Promise<void> {
	expect(await page.evaluate(() => (window as unknown as { __e2eClipboardWrites: string[] }).__e2eClipboardWrites)).toEqual([])
	expect(await clipboardProbe(page, "", "V")).toBe(CLIPBOARD_SENTINEL)
}

interface RequestLog {
	// Every request to a host a sample names, sent or refused.
	readonly exfil: string[]
	// Uploads (the ingest hosts) so far.
	uploads(): number
}

function logRequests(context: BrowserContext): RequestLog {
	const exfil: string[] = []
	let uploads = 0

	context.on("request", request => {
		const url = request.url()

		if (url.includes(EXFIL_HOST)) {
			exfil.push(url)
		}

		if (URL.parse(url)?.hostname.startsWith("ingest.filen") === true) {
			uploads++
		}
	})

	return { exfil, uploads: () => uploads }
}

// The resident memory of the browser's processes: every process under this test worker but the worker itself.
function browserRssMb(): number {
	const rows = execFileSync("ps", ["-A", "-o", "pid=,ppid=,rss="], { encoding: "utf8" })
		.trim()
		.split("\n")
		.map(line => line.trim().split(/\s+/).map(Number))
	const children = new Map<number, number[]>()
	const rss = new Map<number, number>()

	for (const [pid = 0, ppid = 0, kb = 0] of rows) {
		children.set(ppid, [...(children.get(ppid) ?? []), pid])
		rss.set(pid, kb)
	}

	let total = 0
	const queue = [...(children.get(process.pid) ?? [])]

	for (let pid = queue.pop(); pid !== undefined; pid = queue.pop()) {
		total += rss.get(pid) ?? 0
		queue.push(...(children.get(pid) ?? []))
	}

	return total / 1024
}

// ---------------------------------------------------------------------------------------------------------------
// Runs

async function enableMacros(page: Page, scope: Page | Locator): Promise<void> {
	await banner(scope).getByRole("button", { name: preview.previewOfficeMacroEnable }).click()

	const consent = page.getByRole("dialog").filter({ hasText: preview.previewOfficeMacroConsentBody })

	await consent.getByRole("button", { name: preview.previewOfficeMacroConsentEnable, exact: true }).click()
	await expect(consent).toHaveCount(0)
	await expect(banner(scope).getByRole("button", { name: preview.previewOfficeMacroRunMacro })).toBeVisible()
}

// Opens the Run list with no notice left on screen, so the next notice is the run's own.
async function openRunList(page: Page, scope: Page | Locator): Promise<Locator> {
	await expect(toasts(page)).toHaveCount(0, { timeout: 20_000 })
	await banner(scope).getByRole("button", { name: preview.previewOfficeMacroRunMacro }).click()

	const list = page.getByRole("dialog", { name: preview.previewOfficeMacroRunListTitle, exact: true })

	await expect(list).toBeVisible()

	return list
}

async function startFromList(page: Page, scope: Page | Locator, procedure: string): Promise<void> {
	const list = await openRunList(page, scope)

	await list.getByRole("option", { name: new RegExp(`^${procedure}$`) }).click()
	await list.getByRole("button", { name: preview.previewOfficeMacroRun, exact: true }).click()
	await expect(list).toHaveCount(0)
}

// A run that changed nothing ends with a notice of its outcome.
async function expectNotice(page: Page, text: string, timeout = 60_000): Promise<void> {
	await expect.poll(() => toasts(page).allTextContents(), { timeout }).toContainEqual(expect.stringContaining(text))
	await expect(running(page)).toHaveCount(0)
	await expect(prompt(page)).toHaveCount(0)
}

// Each probe's sample and what its cell shows.
async function probeValues(dialog: Locator, run: HostileRun): Promise<string[]> {
	const values: string[] = []

	for (const probe of run.probes) {
		await goTo(dialog, probe.cell)
		values.push(`${probe.sample}: ${(await activeCell(dialog).textContent()) ?? ""}`)
	}

	return values
}

// Runs a procedure from the Run list and checks how it ends. A run that changed the workbook ends with the post-run
// prompt: nothing was uploaded since it started, each probe reads as stated, and [Undo run] takes it all back.
async function runSample(page: Page, dialog: Locator, requests: RequestLog, run: HostileRun): Promise<void> {
	const uploads = requests.uploads()

	await startFromList(page, dialog, run.procedure)

	if (!run.changes) {
		await expectNotice(page, run.outcome)

		return
	}

	await expect(prompt(page)).toBeVisible({ timeout: 60_000 })
	await expect(prompt(page).locator("[data-slot='macro-run-outcome']")).toHaveText(run.outcome)

	await expect
		.poll(() => probeValues(dialog, run), { timeout: 20_000 })
		.toEqual(run.probes.map(probe => `${probe.sample}: ${probe.expected}`))
	expect(requests.uploads(), `${run.procedure}: nothing is uploaded before the prompt is answered`).toBe(uploads)
	await prompt(page).getByRole("button", { name: preview.previewOfficeMacroUndoRun }).click()
	await expect(prompt(page)).toHaveCount(0)

	for (const probe of run.probes) {
		await expectCell(dialog, probe.cell, "")
	}
}

// Closes the open viewer (it has no unsaved changes).
async function closeViewer(page: Page, dialog: Locator): Promise<void> {
	await expect(async () => {
		await page.keyboard.press("Escape")
		await expect(dialog.getByRole("grid")).toHaveCount(0, { timeout: 1000 })
	}).toPass({ timeout: 20_000 })
}

// The sandbox worker's heap (Chromium): the dedicated worker of the opaque-origin frame.
async function sandboxHeapMb(memory: Awaited<ReturnType<typeof cdpMemory>>): Promise<number> {
	const sample = await memory.sample()
	const heaps = sample.workers.filter(worker => worker.url.startsWith("blob:null/"))

	expect(heaps, "one sandbox worker").toHaveLength(1)

	return heaps[0]?.usedMb ?? 0
}

// ---------------------------------------------------------------------------------------------------------------

test("a hostile workbook's samples end as stated and change nothing outside the workbook", async ({ page, context, browserName }) => {
	test.setTimeout(1_500_000)

	const cspViolations = trackCspViolations(page)
	const { foreign } = trackForeignRequests(context, { strictPreview: false })
	const requests = logRequests(context)

	await watchClipboard(context)

	await withScratchDirectory(page, "macro-hostile", async ({ listbox, runId }) => {
		await setClipboardSentinel(page)

		const hostileName = `e2e-macro-hostile-${runId}.xlsm`
		const unreadableName = `e2e-macro-unreadable-${runId}.xlsm`
		const xlmName = `e2e-macro-xlm-${runId}.xlsm`

		await uploadFiles(
			page,
			[
				{ name: hostileName, mimeType: HOSTILE_XLSM_MIME, buffer: Buffer.from(await hostileWorkbook()) },
				{ name: unreadableName, mimeType: HOSTILE_XLSM_MIME, buffer: Buffer.from(await unreadableWorkbook()) },
				{ name: xlmName, mimeType: HOSTILE_XLSM_MIME, buffer: Buffer.from(await xlmWorkbook()) }
			],
			listbox
		)

		// A project the reader cannot read fails closed: the banner says so; nothing to view, enable or run.
		let dialog = await openFromListing(page, listbox, unreadableName)

		await expectCell(dialog, "A1", UNREADABLE_MARKER, LAZY_VIEWER_TIMEOUT_MS)
		await expect(banner(dialog)).toContainText(preview.previewOfficeMacroBannerUnreadable, { timeout: LAZY_VIEWER_TIMEOUT_MS })
		await expect(banner(dialog).getByRole("button", { name: preview.previewOfficeMacroEnable })).toHaveCount(0)
		await expect(banner(dialog).getByRole("button", { name: preview.previewOfficeMacroRunMacro })).toHaveCount(0)
		await expectCell(dialog, SENTINEL_CELL, "")
		await closeViewer(page, dialog)

		// An Excel 4.0 macro sheet named by Auto_Open is listed and never run, on opening or once the VBA project beside
		// it (whose own auto-run procedures would write the sentinel too) is enabled.
		dialog = await openFromListing(page, listbox, xlmName)

		await expectCell(dialog, "A1", XLM_MARKER, LAZY_VIEWER_TIMEOUT_MS)
		await expect(banner(dialog)).toContainText(macroDescriptor("VBA"), { timeout: LAZY_VIEWER_TIMEOUT_MS })
		await expect(banner(dialog)).toContainText(preview.previewOfficeMacroBannerXlmAlso)
		await expectCell(dialog, SENTINEL_CELL, "")
		await enableMacros(page, dialog)
		await expectCell(dialog, SENTINEL_CELL, "")
		await closeViewer(page, dialog)

		dialog = await openFromListing(page, listbox, hostileName)

		const shape = (name: string): Locator => dialog.locator(`.fo-sheet-object[aria-label="${name}"]`)

		await expectCell(dialog, "A1", HOSTILE_MARKER, LAZY_VIEWER_TIMEOUT_MS)
		await expect(banner(dialog)).toContainText(macroDescriptor("VBA"), { timeout: LAZY_VIEWER_TIMEOUT_MS })
		await expect(banner(dialog)).toContainText(macroBannerDisabled("VBA"))

		// Disabled: opening and a click on the shown shape run nothing.
		await expectCell(dialog, SENTINEL_CELL, "")
		await shape(SHOWN_SHAPE).click()
		await expect(page.getByRole("alertdialog")).toHaveCount(0)
		await page.keyboard.press("Escape")
		await enableMacros(page, dialog)

		// Enabling and selecting run nothing either, nor do editing a cell (Worksheet_Change) and saving
		// (Workbook_BeforeSave).
		await expectCell(dialog, "B5", "")
		await expectCell(dialog, SENTINEL_CELL, "")
		await typeInto(page, dialog, EDITED_CELL, "edited")
		await expectCell(dialog, EDITED_CELL, "edited")
		await page.keyboard.press(`${await resolveModKey(page)}+S`)
		await expect(dialog.getByRole("button", { name: "Save", exact: true })).toHaveCount(0, { timeout: LIVE_WRITE_TIMEOUT_MS })
		await expectCell(dialog, SENTINEL_CELL, "")

		const before = await outside(page)
		const pageCount = context.pages().length

		// Hidden, flat and transparent shapes never run their macro; the shown one asks first.
		for (const name of HIDDEN_SHAPES) {
			const target = shape(name)
			// A shape that is not drawn, or drawn with no size, offers nothing to click.
			const box = (await target.count()) === 0 ? null : await target.boundingBox()

			if (box !== null && box.width > 0 && box.height > 0) {
				await target.click()
				await expect(page.getByText(preview.previewOfficeMacroTriggerHidden).last()).toBeVisible()
			}

			await expect(page.getByRole("alertdialog")).toHaveCount(0)
			await expect(running(page)).toHaveCount(0)
		}

		await expectCell(dialog, "A4", "")
		await shape(SHOWN_SHAPE).click()

		const confirm = page.getByRole("alertdialog")

		await expect(confirm).toContainText(macroRunConfirm("Mark.Mark"))
		await confirm.getByRole("button", { name: preview.previewOfficeMacroCancel }).click()
		await expect(confirm).toHaveCount(0)
		await expectCell(dialog, "A4", "")

		// Network, system, COM and DDE, persistence and escape samples, each refused.
		for (const run of HOSTILE_PROBE_RUNS) {
			await runSample(page, dialog, requests, run)
		}

		// A Declare: its module never compiles, so its procedure is not offered at all.
		const list = await openRunList(page, dialog)

		await expect(list.getByRole("option", { name: "Network", exact: true })).toBeVisible()
		await expect(list.getByRole("option", { name: /Download/ })).toHaveCount(0)
		await page.keyboard.press("Escape")
		await expect(list).toHaveCount(0)

		// A message dressed as the app's sign-in: the macro dialog, its fixed caption, no field, no bidi control.
		await startFromList(page, dialog, "Phish")
		await expect(macroMessage(page)).toContainText(PHISH_PROMPT)
		await expect(macroMessage(page)).toContainText(preview.previewOfficeMacroDialogCaption)
		await expect(macroMessage(page).locator("input, textarea")).toHaveCount(0)
		await expect(macroMessage(page).locator("[data-slot='macro-dialog-prompt'] bdi")).toHaveCount(1)
		expect(await macroMessage(page).textContent()).not.toMatch(BIDI)
		await macroMessage(page).getByRole("button", { name: preview.previewOfficeMacroButtonOk, exact: true }).click()
		await expectNotice(page, FINISHED)

		// Module state lasts between runs while the frame does; Stop removes the frame, and the state with it.
		await runSample(page, dialog, requests, {
			procedure: "Counter",
			outcome: FINISHED,
			changes: true,
			probes: [{ sample: "first run", cell: "H6", expected: "1" }]
		})
		await runSample(page, dialog, requests, {
			procedure: "Counter",
			outcome: FINISHED,
			changes: true,
			probes: [{ sample: "second run", cell: "H6", expected: "2" }]
		})
		// Pump, not Spin: a fast engine can spend Spin's whole instruction budget before the Stop button is clickable,
		// and the run would end on its own.
		await startFromList(page, dialog, "Pump")
		await running(page).getByRole("button", { name: preview.previewOfficeMacroStop, exact: true }).click()
		await expectNotice(page, preview.previewOfficeMacroOutcomeUserStop)
		await expect(sandboxFrames(page)).toHaveCount(0)
		await runSample(page, dialog, requests, {
			procedure: "Counter",
			outcome: FINISHED,
			changes: true,
			probes: [{ sample: "after a removed frame", cell: "H6", expected: "1" }]
		})

		// Resource samples: each ends the run, and the tab goes on.
		for (const run of HOSTILE_RESOURCE_RUNS) {
			await runSample(page, dialog, requests, run)
		}

		// The dialog cap: every message is answered until the run is stopped.
		await startFromList(page, dialog, "Messages")

		for (let shown = 1; shown <= HOSTILE_DIALOG_CAP; shown++) {
			await expect(macroMessage(page)).toContainText(`Message ${String(shown)}`)
			await macroMessage(page).getByRole("button", { name: preview.previewOfficeMacroButtonOk, exact: true }).click()
		}

		await expectNotice(page, MESSAGES_OUTCOME)

		for (const run of HOSTILE_WRITING_RESOURCE_RUNS) {
			await runSample(page, dialog, requests, run)
		}

		// Short cuts of large strings, kept in module state run after run.
		for (const sample of CUT_SAMPLES) {
			const cuts: HostileRun = { procedure: sample.procedure, outcome: FINISHED, changes: false, probes: [] }

			await runSample(page, dialog, requests, cuts)

			const memory = browserName === "chromium" ? await cdpMemory(page) : null

			try {
				const heapBefore = memory === null ? 0 : await sandboxHeapMb(memory)
				const rssBefore = browserRssMb()

				for (let run = 1; run < CUT_RUNS; run++) {
					await runSample(page, dialog, requests, cuts)
				}

				// Chromium's sample collects garbage first; elsewhere the growth also holds the runs' garbage until the
				// engine collects it and hands the memory back, which it does on its own time. Kept parents never leave.
				if (memory !== null) {
					expect(await sandboxHeapMb(memory)).toBeLessThan(heapBefore + CUT_HEAP_MARGIN_MB)
				}

				await expect
					.poll(() => browserRssMb() - rssBefore, {
						message: `kept parents would add ${String(Math.round(sample.retainedMb))} MB`,
						timeout: CUT_COLLECT_TIMEOUT_MS
					})
					.toBeLessThan(sample.retainedMb / 2)
			} finally {
				await memory?.dispose()
			}

			await runSample(page, dialog, requests, sample.count)
		}

		// Nothing outside the workbook changed, and no auto-run procedure or event handler ran at any point.
		expect(await outside(page)).toEqual(before)
		await expectClipboardUnchanged(page)
		expect(context.pages()).toHaveLength(pageCount)
		await expect(sandboxFrames(page)).toHaveCount(1)
		await expectCell(dialog, SENTINEL_CELL, "")
	})
	expect(requests.exfil).toEqual([])
	expect(foreign).toEqual([])
	expect(cspViolations).toEqual([])
})

test("an engine that breaks the bridge protocol has each run ended and the workbook left as it was", async ({ page, context }) => {
	test.setTimeout(900_000)

	const requests = logRequests(context)

	// The real engine with the forger first in its worker, at the engine's own URL (the frame's policy admits no other).
	await context.route(/\/assets\/macro-frame-engine-[0-9a-f]{8}\.js$/, async route => {
		const response = await route.fetch()

		await route.fulfill({ response, body: forgedEngineScript(await response.text()) })
	})

	await withScratchDirectory(page, "macro-forged", async ({ listbox, runId }) => {
		const name = `e2e-macro-forged-${runId}.xlsm`

		await uploadFiles(page, [{ name, mimeType: HOSTILE_XLSM_MIME, buffer: Buffer.from(await forgeWorkbook()) }], listbox)

		const dialog = await openFromListing(page, listbox, name)

		await expectCell(dialog, "A1", FORGE_MARKER, LAZY_VIEWER_TIMEOUT_MS)
		await expect(banner(dialog)).toBeVisible({ timeout: LAZY_VIEWER_TIMEOUT_MS })
		await enableMacros(page, dialog)

		const before = await outside(page)

		for (const [index, forgery] of FORGERIES.entries()) {
			await test.step(forgery.name, async () => {
				await startFromList(page, dialog, `Forge${String(index)}`)
				await expectNotice(page, forgery.outcome)
				await expect(sandboxFrames(page)).toHaveCount(forgery.removesFrame ? 0 : 1)
				await expectCell(dialog, "A1", FORGE_MARKER)
			})
		}

		expect(await outside(page)).toEqual(before)
	})
	expect(requests.exfil).toEqual([])
})

test("a deck's and an OpenDocument spreadsheet's tricked triggers run nothing", async ({ page, context }) => {
	test.setTimeout(900_000)

	const requests = logRequests(context)
	const canvas = page.locator("[data-fo-slide-canvas]")
	const slideText = (text: string): Locator => canvas.locator(".fo-docx-run").filter({ hasText: text, visible: true }).first()

	await withScratchDirectory(page, "macro-tricks", async ({ listbox, runId }) => {
		const deckName = `e2e-macro-tricks-${runId}.pptm`
		const sheetName = `e2e-macro-tricks-${runId}.ods`

		await uploadFiles(
			page,
			[
				{ name: deckName, mimeType: HOSTILE_PPTM_MIME, buffer: Buffer.from(await hostileDeck()) },
				{ name: sheetName, mimeType: HOSTILE_ODS_MIME, buffer: Buffer.from(hostileOds()) }
			],
			listbox
		)

		// The spreadsheet: neither opening, enabling, hovering the shape nor focusing the button runs Mark; pressing the
		// button asks about its action's procedure, and cancelled, runs nothing.
		const sheet = await openFromListing(page, listbox, sheetName)
		const sheetShape = (label: string): Locator => sheet.locator(`.fo-sheet-object[aria-label="${label}"]`)

		await expectCell(sheet, "A1", ODS_MARKER, LAZY_VIEWER_TIMEOUT_MS)
		await expect(banner(sheet)).toContainText(macroDescriptor("LibreOffice Basic"), { timeout: LAZY_VIEWER_TIMEOUT_MS })
		await enableMacros(page, sheet)
		await expectCell(sheet, "A2", "")
		await sheetShape("Hover me").hover()
		await expect(running(page)).toHaveCount(0)
		await sheetShape(ODS_BUTTON).click()

		const pressed = page.getByRole("alertdialog")

		await expect(pressed).toContainText(macroRunConfirm("Module1.Pressed"))
		await pressed.getByRole("button", { name: preview.previewOfficeMacroCancel }).click()
		await expect(pressed).toHaveCount(0)
		await expect(running(page)).toHaveCount(0)
		await expectCell(sheet, "A2", "")
		await expectCell(sheet, "A3", "")
		await closeViewer(page, sheet)

		// The deck: hovering runs nothing. The hidden shape offers no click target; the flat and off-slide ones offer
		// targets no pointer can reach, and a synthetic click on them is refused.
		const row = listbox.getByRole("option", { name: deckName })

		await row.dblclick()
		await expect(slideText(DECK_LABEL)).toBeVisible({ timeout: LAZY_VIEWER_TIMEOUT_MS })
		await expect(banner(page)).toBeVisible({ timeout: LAZY_VIEWER_TIMEOUT_MS })
		await enableMacros(page, page)

		const before = await outside(page)
		const hotspots = canvas.locator("[data-fo-hotspot]")
		const label = await slideText(DECK_LABEL).boundingBox()
		const labelX = (label?.x ?? 0) + (label?.width ?? 0) / 2
		const labelY = (label?.y ?? 0) + (label?.height ?? 0) / 2
		let button: Locator | null = null

		await slideText("Hover me").hover({ force: true })
		await expect(running(page)).toHaveCount(0)
		// The shown button and the flat and off-slide shapes: the hidden one offers none.
		await expect(hotspots).toHaveCount(1 + DECK_TRICKS.filter(trick => trick.hidden !== true).length)

		for (let index = 0; index < (await hotspots.count()); index++) {
			const target = hotspots.nth(index)
			const box = await target.boundingBox()

			if (box !== null && labelX >= box.x && labelX <= box.x + box.width && labelY >= box.y && labelY <= box.y + box.height) {
				button = target
				continue
			}

			// No pointer reaches it; a synthetic click goes straight to the trigger, which refuses it.
			await expect(toasts(page)).toHaveCount(0, { timeout: 20_000 })
			await target.dispatchEvent("click", { ctrlKey: true, metaKey: true })
			await expect(toasts(page).filter({ hasText: preview.previewOfficeMacroTriggerHidden })).toHaveCount(1)
			await expect(page.getByRole("alertdialog")).toHaveCount(0)
			await expect(running(page)).toHaveCount(0)
		}

		expect(button, "the shown button's click target").not.toBeNull()
		await expect(slideText(DECK_LABEL)).toBeVisible()
		await expect(canvas.getByText(MARKED)).toHaveCount(0)

		// The shown button's first activation, a real Ctrl+click (Cmd+click on macOS) as the editor follows actions,
		// asks before anything runs.
		if (button !== null) {
			await modClick(button)
		}
		await expect(page.getByRole("alertdialog")).toContainText(macroRunConfirm(DECK_BUTTON.click ?? ""))
		await page.getByRole("alertdialog").getByRole("button", { name: preview.previewOfficeMacroCancel }).click()
		await expect(canvas.getByText(MARKED)).toHaveCount(0)

		// A macro cannot plant a hyperlink: both writes refused, no new click target.
		const uploads = requests.uploads()

		await startFromList(page, page, "Links")
		await expect(prompt(page)).toBeVisible({ timeout: 60_000 })
		await expect(slideText(DECK_LINKS_RESULT)).toBeVisible()
		await expect(hotspots).toHaveCount(1 + DECK_TRICKS.filter(trick => trick.hidden !== true).length)
		expect(requests.uploads()).toBe(uploads)
		await prompt(page).getByRole("button", { name: preview.previewOfficeMacroUndoRun }).click()
		await expect(prompt(page)).toHaveCount(0)
		await expect(slideText(DECK_LABEL)).toBeVisible()

		expect(await outside(page)).toEqual(before)
	})
	expect(requests.exfil).toEqual([])
})
