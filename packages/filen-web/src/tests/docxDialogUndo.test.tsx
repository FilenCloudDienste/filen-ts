// @vitest-environment happy-dom

import { readFileSync } from "node:fs"
import { join } from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import type { PagedEditor } from "@filen/office/core/docx/paged"
import type { FontExtents, TextMeasurer } from "@filen/office/core/text"
import type { DocxEditingHost } from "@filen/office/dom/docx/editing"
import "@/lib/i18n"
import { officeSettingsView } from "@/tests/support/officeSettingsView"
import { registerAllActions } from "@/lib/keymap/actions"

// A dialog's Apply is one undo step, however many commands it runs: Table properties and Paragraph through the
// editor's view on a real document, with tracked changes off and on.

const hooks = vi.hoisted(() => ({
	hosts: [] as DocxEditingHost[],
	// How often the author's name was asked for, and the name given (null: declined).
	asked: 0,
	author: "Ann" as string | null
}))

const measurer: TextMeasurer = {
	kerningControl: true,
	measure(font, _kerning, texts, count, widths) {
		const size = Number(/([\d.]+)px/.exec(font)?.[1] ?? "16")

		for (let i = 0; i < count; i++) widths[i] = (texts[i] ?? "").length * size * 0.5
	},
	fontExtents(font): FontExtents {
		const size = Number(/([\d.]+)px/.exec(font)?.[1] ?? "16")

		return { ascent: size * 0.8, descent: size * 0.2 }
	}
}

vi.mock("@/features/preview/lib/docxEngine", () => ({ DOCX_FONT_URLS: {} }))
vi.mock("@/features/preview/lib/docxEditing", async () => {
	const actual = await vi.importActual<typeof import("@/features/preview/lib/docxEditing")>("@/features/preview/lib/docxEditing")
	const { inThreadEditingHost } = await vi.importActual<typeof import("@filen/office/dom/docx/editing")>("@filen/office/dom/docx/editing")
	const { prepareDocxSave, writerProof } =
		await vi.importActual<typeof import("@filen/office/core/docx/write")>("@filen/office/core/docx/write")

	return {
		...actual,
		docxEditingHost: () => {
			const host = inThreadEditingHost(
				() => ({
					fontHost: { addBytes: () => Promise.resolve(true), addLocal: () => Promise.resolve(false), remove: () => undefined },
					replayFonts: false,
					fontAssets: { read: () => Promise.resolve(new Uint8Array(4)) },
					measurer,
					yield: () => new Promise<void>(resolve => setTimeout(resolve, 0)),
					sliceMs: 8
				}),
				{ proof: writerProof, writer: { prepare: prepareDocxSave } }
			)

			hooks.hosts.push(host)

			return host
		}
	}
})
vi.mock("@/features/spellcheck/lib/spellcheck", () => ({
	defaultSpellingLanguage: () => "en-US",
	documentSpellingChecker: {
		dictionaryFor: () => undefined,
		known: () => undefined,
		check: () => Promise.resolve(),
		suggest: () => Promise.resolve([]),
		addToDictionary: () => Promise.resolve(),
		subscribe: () => () => undefined
	}
}))
vi.mock("@/features/office/lib/officeSettings", () => ({
	loadOfficeSettings: () => Promise.resolve(),
	saveOfficeAutosave: () => Promise.resolve(),
	ensureAuthorName: () => {
		hooks.asked++

		return Promise.resolve(hooks.author)
	},
	useOfficeSettings: () => officeSettingsView({ authorName: "Ann", autosave: false })
}))
vi.mock("@/lib/useIsOnline", () => ({ useIsOnline: () => true }))
// The ribbon is wide enough for every group.
vi.mock("@/lib/useElementSize", () => ({ useElementSize: () => ({ width: 2400, height: 800 }) }))
vi.mock("@/lib/log", () => ({ log: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() } }))

const { DocxEditView } = await import("@/features/preview/components/docxEditor")

registerAllActions()
// Each test opens the document and lays out the whole ribbon: seconds on a loaded runner.
vi.setConfig({ testTimeout: 20_000 })

const BYTES = new Uint8Array(readFileSync(join(process.cwd(), "../filen-office/src/tests/fixtures/01-plain.docx")))

async function openEditor(): Promise<PagedEditor> {
	render(
		<DocxEditView
			bytes={BYTES}
			alt="report.docx"
			writable
			renamed={false}
			onDirtyChange={() => undefined}
			saveRef={{ current: null }}
			onAutosave={() => true}
			viewer={() => <div>viewer</div>}
		/>
	)

	const host = hooks.hosts.at(-1)

	if (host === undefined) {
		throw new Error("no editing host")
	}

	const editor: PagedEditor = await act(() => host.editor)

	await waitFor(() => {
		expect(screen.getByRole("textbox", { name: "report.docx" })).toBeTruthy()
	})

	return editor
}

async function track(editor: PagedEditor, on: boolean): Promise<void> {
	await act(async () => {
		await editor.execute({ type: "review.track", on })
	})
	hooks.asked = 0
}

// The commands the editor ran since, by type.
function commandsRun(editor: PagedEditor): () => string[] {
	const execute = vi.spyOn(editor.session, "execute")

	return () => execute.mock.calls.map(([command]) => command.type)
}

// One undo gives `before` back, one redo what Apply made.
async function expectOneStep(editor: PagedEditor, before: PagedEditor["state"]["doc"]): Promise<void> {
	const after = editor.state.doc

	expect(after.eq(before)).toBe(false)
	await act(async () => {
		await editor.execute({ type: "history.undo" })
	})
	expect(editor.state.doc.toJSON()).toEqual(before.toJSON())
	await act(async () => {
		await editor.execute({ type: "history.redo" })
	})
	expect(editor.state.doc.toJSON()).toEqual(after.toJSON())
}

async function openTableProperties(editor: PagedEditor): Promise<HTMLElement> {
	await act(async () => {
		editor.selectParagraph(1)
		await editor.execute({ type: "table.insert", rows: 2, cols: 2 })
	})
	fireEvent.click(await screen.findByRole("tab", { name: "Table" }))
	fireEvent.click(await screen.findByRole("button", { name: "Properties…" }))

	return screen.findByRole("dialog", { name: "Table properties" })
}

// Changes the row breaking, the table's cell margins and the cell's own.
function changeTable(dialog: HTMLElement): void {
	const inDialog = within(dialog)
	const [top, cellTop] = inDialog.getAllByRole("textbox", { name: /^Top/ })

	if (top === undefined || cellTop === undefined) {
		throw new Error("no margin fields")
	}

	fireEvent.click(inDialog.getByRole("switch", { name: "Allow row to break across pages" }))
	fireEvent.change(top, { target: { value: "0.2" } })
	fireEvent.click(inDialog.getByRole("switch", { name: "Same as the whole table" }))
	fireEvent.change(cellTop, { target: { value: "0.1" } })
}

async function openParagraph(editor: PagedEditor): Promise<HTMLElement> {
	act(() => {
		editor.selectParagraph(1)
	})
	fireEvent.click(await screen.findByRole("button", { name: "Paragraph…" }))

	return screen.findByRole("dialog", { name: "Paragraph" })
}

// Changes the indent, the space before and the pagination.
async function changeParagraph(dialog: HTMLElement): Promise<void> {
	const inDialog = within(dialog)

	fireEvent.change(inDialog.getByRole("textbox", { name: /^Indent before text/ }), { target: { value: "0.5" } })
	fireEvent.change(inDialog.getByRole("textbox", { name: /^Space before/ }), { target: { value: "18" } })
	fireEvent.click(inDialog.getByRole("tab", { name: "Line and page breaks" }))
	fireEvent.click(await inDialog.findByRole("switch", { name: "Keep with next" }))
}

async function apply(dialog: HTMLElement, name: string): Promise<void> {
	await act(async () => {
		fireEvent.click(within(dialog).getByRole("button", { name: "Apply" }))
		await Promise.resolve()
	})
	await waitFor(() => {
		expect(screen.queryByRole("dialog", { name })).toBeNull()
	})
}

afterEach(() => {
	cleanup()
	hooks.hosts.length = 0
	hooks.asked = 0
	hooks.author = "Ann"
	vi.restoreAllMocks()
})

describe.each([false, true])("a dialog's Apply, with tracked changes on: %s", tracking => {
	it("is one undo and one redo from Table properties", async () => {
		const editor = await openEditor()
		const dialog = await openTableProperties(editor)

		await track(editor, tracking)
		changeTable(dialog)

		const before = editor.state.doc
		const run = commandsRun(editor)

		await apply(dialog, "Table properties")
		await waitFor(() => {
			expect(run()).toEqual(["table.row.allowBreak", "table.cellMargins", "table.cell.margins"])
		})
		await expectOneStep(editor, before)
	})

	it("is one undo and one redo from Paragraph", async () => {
		const editor = await openEditor()

		await track(editor, tracking)

		const dialog = await openParagraph(editor)

		await changeParagraph(dialog)

		const before = editor.state.doc
		const run = commandsRun(editor)

		await apply(dialog, "Paragraph")
		await waitFor(() => {
			expect(run().length).toBeGreaterThan(1)
		})
		await expectOneStep(editor, before)
	})
})

describe("a dialog's commands that need the author's name", () => {
	async function applyWithoutName(author: string | null): Promise<{ editor: PagedEditor; before: PagedEditor["state"]["doc"] }> {
		const editor = await openEditor()

		await track(editor, true)

		const dialog = await openParagraph(editor)

		await changeParagraph(dialog)

		const before = editor.state.doc

		act(() => {
			editor.body.session.context.identity.author = undefined
			editor.session.invalidate()
		})
		hooks.author = author
		await apply(dialog, "Paragraph")

		return { editor, before }
	}

	it("ask for it once and run as one step", async () => {
		const { editor, before } = await applyWithoutName("Bea")

		await waitFor(() => {
			expect(editor.state.doc.eq(before)).toBe(false)
		})
		expect(hooks.asked).toBe(1)
		expect(editor.body.session.context.identity.author).toBe("Bea")
		await expectOneStep(editor, before)
	})

	it("do not run once it was declined", async () => {
		const { editor, before } = await applyWithoutName(null)

		expect(hooks.asked).toBe(1)
		expect(editor.state.doc.eq(before)).toBe(true)
	})
})
