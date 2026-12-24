import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest"

// An object-valued preference changed by field: each change lands on the row as it stands, so what another tab stored
// since this one booted survives it.

const { stored, failures, kvSetJson, warn } = vi.hoisted(() => {
	const rows = new Map<string, unknown>()
	const failing = { reads: false, writes: false }

	return {
		stored: rows,
		failures: failing,
		warn: vi.fn(),
		kvSetJson: vi.fn((key: string, value: unknown) => {
			if (failing.writes) {
				return Promise.reject(new Error("write failed"))
			}

			rows.set(key, value)

			return Promise.resolve()
		})
	}
})

vi.mock("@/lib/storage/adapter", () => ({
	kvGetJson: (key: string) => (failures.reads ? Promise.reject(new Error("read failed")) : Promise.resolve(stored.get(key) ?? null)),
	kvSetJson
}))

vi.mock("@/lib/log", () => ({ log: { debug: vi.fn(), info: vi.fn(), warn, error: vi.fn() } }))

const OFFICE = "office.viewSettings.v1"
const CODE = "preview.codeView.v1"
const MARKDOWN = "preview.markdownView.v1"
const SECTIONS = "chats.collapsedSections.v1"
const OCR = "pdf.ocrLanguages.v1"

// A tab: its own instance of every module over the shared kv store, booted.
async function openTab() {
	vi.resetModules()

	const office = await import("@/features/office/lib/officeViewSettings")
	const code = await import("@/features/preview/lib/codeViewSettings")
	const markdown = await import("@/features/preview/lib/markdownView")
	const sections = await import("@/features/chats/lib/sidebarSections")
	const ocr = await import("@/features/pdf/ocr/ocrLanguagePreference")

	await Promise.all([
		office.loadOfficeViewSettings(),
		code.loadCodeViewSettings(),
		markdown.loadMarkdownView(),
		sections.loadCollapsedChatSections(),
		ocr.loadOcrLanguages()
	])

	return { ...office, ...code, ...markdown, ...sections, ...ocr }
}

function settle(): Promise<void> {
	return new Promise(resolve => setTimeout(resolve, 0))
}

// The first import transforms the whole module graph, which takes longer than a test's time under load.
beforeAll(async () => {
	await openTab()
}, 60_000)

beforeEach(() => {
	stored.clear()
	failures.reads = false
	failures.writes = false
	vi.clearAllMocks()
})

describe("a changed field of a stored object", () => {
	it("keeps the fields another tab changed since this one booted", async () => {
		const a = await openTab()
		const b = await openTab()

		b.setOfficeViewSettings({ autoReplace: false })
		b.setCodeViewSettings({ wrap: false })
		b.setMarkdownView({ edit: "source" })
		b.toggleChatSection("direct")
		b.setOcrLanguages(["fra"])
		await settle()

		a.setOfficeViewSettings({ ruler: false })
		a.setCodeViewSettings({ fontSize: 20 })
		a.setMarkdownView({ read: true })
		a.toggleChatSection("groups")
		a.markOcrLanguagesDownloaded(["fra"])
		await settle()

		const c = await openTab()

		expect(c.officeViewSettings()).toMatchObject({ autoReplace: false, ruler: false })
		expect(c.getMarkdownView()).toEqual({ edit: "source", read: true })
		expect(stored.get(CODE)).toEqual({ wrap: false, lineNumbers: true, fontSize: 20 })
		expect(stored.get(SECTIONS)).toEqual({ direct: true, groups: true })
		expect(stored.get(OCR)).toEqual({ languages: ["fra"], downloaded: ["fra"] })
		// The tab that made the change holds what it stored.
		expect(a.officeViewSettings()).toEqual(c.officeViewSettings())
	})

	it("keeps the recognition models another tab downloaded", async () => {
		const a = await openTab()
		const b = await openTab()

		b.markOcrLanguagesDownloaded(["fra"])
		await settle()
		a.markOcrLanguagesDownloaded(["deu"])
		await settle()

		expect(stored.get(OCR)).toEqual({ languages: null, downloaded: ["fra", "deu"] })
	})

	it("stores a value this tab already held when another tab stored a different one", async () => {
		const a = await openTab()
		const b = await openTab()

		b.setOfficeViewSettings({ autoReplace: false })
		await settle()
		a.setOfficeViewSettings({ autoReplace: true })
		await settle()

		expect(stored.get(OFFICE)).toMatchObject({ autoReplace: true })
	})

	it("stores a section as this tab showed it after the click", async () => {
		const a = await openTab()
		const b = await openTab()

		b.toggleChatSection("direct")
		await settle()
		a.toggleChatSection("direct")
		await settle()

		expect(stored.get(SECTIONS)).toEqual({ direct: true, groups: false })
	})

	it("shows every change at once, never goes back to an older one, and writes no unchanged row", async () => {
		const tab = await openTab()
		const seen: boolean[] = []

		tab.setOfficeViewSettings({ ruler: false })
		expect(tab.officeViewSettings().ruler).toBe(false)

		for (let turn = 0; turn < 8; turn++) {
			await Promise.resolve()

			if (turn === 2) {
				tab.setOfficeViewSettings({ ruler: true })
			}

			seen.push(tab.officeViewSettings().ruler ?? true)
		}

		await settle()
		expect(seen).toEqual([false, false, true, true, true, true, true, true])
		expect(stored.get(OFFICE)).toMatchObject({ ruler: true })

		const writes = kvSetJson.mock.calls.length

		tab.setOfficeViewSettings({ ruler: true })
		await settle()
		expect(kvSetJson).toHaveBeenCalledTimes(writes)
	})

	it("keeps a change made while boot still reads", async () => {
		stored.set(MARKDOWN, { edit: "source", read: false })
		vi.resetModules()

		const markdown = await import("@/features/preview/lib/markdownView")
		const loading = markdown.loadMarkdownView()

		markdown.setMarkdownView({ read: true })
		await loading
		expect(markdown.getMarkdownView()).toEqual({ edit: "source", read: true })
		await settle()
		expect(stored.get(MARKDOWN)).toEqual({ edit: "source", read: true })
	})

	it("replaces a missing or invalid row with the held value and the change", async () => {
		const tab = await openTab()

		tab.setCodeViewSettings({ wrap: false })
		await settle()
		stored.delete(CODE)
		tab.setCodeViewSettings({ fontSize: 20 })
		await settle()

		expect(stored.get(CODE)).toEqual({ wrap: false, lineNumbers: true, fontSize: 20 })
	})

	it("leaves the row alone when it cannot be read, and stores the change with the next one", async () => {
		const row = { markup: "all", docxView: "pages", slideRail: false, notesPane: true }

		stored.set(OFFICE, row)
		failures.reads = true

		const tab = await openTab()

		tab.setOfficeViewSettings({ pdfa: true })
		await settle()

		expect(tab.officeViewSettings().pdfa).toBe(true)
		expect(stored.get(OFFICE)).toBe(row)
		expect(kvSetJson).not.toHaveBeenCalled()
		expect(warn).toHaveBeenCalled()

		failures.reads = false
		tab.setOfficeViewSettings({ ruler: false })
		await settle()

		expect(stored.get(OFFICE)).toEqual({ ...row, pdfa: true, ruler: false })
		expect(tab.officeViewSettings()).toEqual({ ...row, pdfa: true, ruler: false })
	})

	it("holds a change whose write failed and stores it with the next one", async () => {
		const tab = await openTab()

		failures.writes = true
		tab.setCodeViewSettings({ wrap: false })
		await settle()
		expect(stored.has(CODE)).toBe(false)

		failures.writes = false
		tab.setCodeViewSettings({ lineNumbers: false })
		await settle()
		expect(stored.get(CODE)).toMatchObject({ wrap: false, lineNumbers: false })
	})
})
