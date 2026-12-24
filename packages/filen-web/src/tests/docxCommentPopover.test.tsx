// @vitest-environment happy-dom

import type { ComponentType } from "react"
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import { transformFileSync } from "@babel/core"
import type { DocxEditorCommand } from "@filen/office/core/docx/edit"
import { docxComments, type PagedEditor } from "@filen/office/core/docx/paged"
import type { FontExtents, TextMeasurer } from "@filen/office/core/text"
import type { DocxEditingHost } from "@filen/office/dom/docx/editing"
import type { DocxObjectPress } from "@filen/office/react/docx/editor"
import type { DocxCommentPopoverProps } from "@/features/preview/components/docxCommentPopover"
import { setOfficeViewSettings } from "@/features/office/lib/officeViewSettings"
import { registerAllActions } from "@/lib/keymap/actions"

// The comment popover of Mobile view on a real document: the thread it shows follows the document, goes with its
// comment, gives way to another one pressed, and keeps what is typed while the author's name is asked for. Text is
// measured by a stand-in. The popover rendered alone is compiled here as vite.config.ts compiles it (into a git-ignored
// directory inside the package): what the React Compiler keeps between renders must not be an old thread or author list.

const COMPILED_DIR = join(process.cwd(), `test-results/docx-comment-popover-${String(process.pid)}`)

interface OfficeView {
	authorName: string | null
	autosave: boolean
	loaded: boolean
}

const hooks = vi.hoisted(() => ({
	hosts: [] as DocxEditingHost[],
	settings: ((): OfficeView => ({ authorName: "Ann Lee", autosave: false, loaded: true }))()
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
	useOfficeSettings: () => hooks.settings,
	// Asked through the gate's dialog until the user gave a name.
	ensureAuthorName: (ask: () => Promise<string | null>) =>
		hooks.settings.authorName === null ? ask() : Promise.resolve(hooks.settings.authorName)
}))
vi.mock("sonner", () => ({
	toast: { warning: vi.fn(), info: vi.fn(), success: vi.fn(), error: vi.fn(), loading: vi.fn(), dismiss: vi.fn() }
}))
vi.mock("@/lib/useIsOnline", () => ({ useIsOnline: () => true }))
vi.mock("@/lib/log", () => ({ log: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() } }))

const { DocxEditView } = await import("@/features/preview/components/docxEditor")

registerAllActions()
vi.setConfig({ testTimeout: 30_000 })

const BYTES = new Uint8Array(readFileSync(join(process.cwd(), "../filen-office/src/tests/fixtures/04-comments-tracked.docx")))

let CompiledCommentPopover: ComponentType<DocxCommentPopoverProps>

beforeAll(async () => {
	const result = transformFileSync("src/features/preview/components/docxCommentPopover.tsx", {
		babelrc: false,
		configFile: false,
		presets: ["@babel/preset-typescript"],
		plugins: ["@babel/plugin-syntax-jsx", "babel-plugin-react-compiler"]
	})
	const path = join(COMPILED_DIR, "docxCommentPopover.jsx")

	expect(result?.code).toContain("react/compiler-runtime")
	mkdirSync(COMPILED_DIR, { recursive: true })
	writeFileSync(path, result?.code ?? "")
	CompiledCommentPopover = ((await import(/* @vite-ignore */ path)) as typeof import("@/features/preview/components/docxCommentPopover"))
		.DocxCommentPopover
}, 60_000)

afterAll(() => {
	rmSync(COMPILED_DIR, { recursive: true, force: true })
})

beforeEach(() => {
	setOfficeViewSettings({ docxView: "reflow" })
})

afterEach(() => {
	cleanup()
	hooks.hosts.length = 0
	hooks.settings = { authorName: "Ann Lee", autosave: false, loaded: true }
})

async function openEditor(): Promise<PagedEditor> {
	render(
		<DocxEditView
			bytes={BYTES}
			alt="review.docx"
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
		expect(document.querySelectorAll("span[data-fo-comment]").length).toBeGreaterThan(0)
	})

	return editor
}

// The text comment `id` is on.
function commented(id: string): HTMLElement {
	const found = document.querySelector<HTMLElement>(`span[data-fo-comment="${id}"]:not([contenteditable])`)

	if (found === null) {
		throw new Error(`comment ${id} is not shown`)
	}

	return found
}

// A whole mouse press: what it closes is told by its click, after what it opens.
async function press(target: Element): Promise<void> {
	const pointer = { pointerType: "mouse", button: 0, isPrimary: true, clientX: 5, clientY: 5, detail: 1 }

	fireEvent.pointerDown(target, pointer)
	fireEvent.mouseDown(target, pointer)
	await settled()
	fireEvent.pointerUp(target, pointer)
	fireEvent.mouseUp(target, pointer)
	fireEvent.click(target, pointer)
	await settled()
}

async function settled(): Promise<void> {
	await act(() => new Promise(resolve => setTimeout(resolve, 50)))
}

async function run(editor: PagedEditor, command: DocxEditorCommand): Promise<void> {
	await act(() => editor.execute(command))
	await settled()
}

function popover(): HTMLElement | null {
	return document.querySelector<HTMLElement>("[data-slot=popover-content]")
}

function shownPopover(): HTMLElement {
	const shown = popover()

	if (shown === null) {
		throw new Error("no popover")
	}

	return shown
}

async function openReview(): Promise<void> {
	fireEvent.click(await screen.findByRole("tab", { name: "Review" }))
}

// The popover alone in a container, its props the same throughout, with the press on thread `id`.
function renderPressed(editor: PagedEditor, id: string, container: HTMLDivElement): void {
	const pressed: DocxObjectPress = {
		hit: { kind: "commentMarker", part: id, story: 0, pos: 0 },
		page: 0,
		x: 5,
		y: 5,
		clientX: 5,
		clientY: 5,
		pointerType: "mouse",
		pointerId: 1,
		clicks: 1,
		shiftKey: false
	}

	render(
		<CompiledCommentPopover
			editor={editor}
			snapshot={undefined}
			surface="reflow"
			container={container}
			zoom={1}
			readOnly={false}
			execute={() => undefined}
			withAuthor={() => undefined}
			press={pressed}
			onPressDone={() => undefined}
			inputRequest={null}
			requestInput={() => undefined}
			onInputDone={() => undefined}
		/>
	)
}

describe("the thread shown", () => {
	it("follows an edit, a resolve and the authors, though no prop changes", async () => {
		const editor = await openEditor()

		renderPressed(editor, "0", document.body as HTMLDivElement)
		expect(shownPopover().textContent).toContain("Please rephrase this sentence.")

		await run(editor, { type: "comment.edit", id: "0", text: "Edited text" })
		expect(shownPopover().textContent).toContain("Edited text")
		expect(shownPopover().textContent).not.toContain("Please rephrase")

		// The third to write here: the colour is theirs only once the authors are read anew.
		await run(editor, { type: "comment.reply", id: "0", text: "Shorter now" })
		expect(shownPopover().textContent).toContain("Shorter now")
		expect(shownPopover().innerHTML).toContain("--fo-revision-3")

		await run(editor, { type: "comment.resolve", id: "0" })
		expect(within(shownPopover()).getByText("Resolved")).toBeTruthy()
	})

	it("gives each author the colour the pages give them", async () => {
		await openEditor()

		const colors: (string | undefined)[] = []

		for (const id of ["0", "1"]) {
			await press(commented(id))
			colors.push(/--fo-revision-\d+/.exec(shownPopover().innerHTML)?.[0])
		}

		expect(colors).toEqual(["--fo-revision-1", "--fo-revision-2"])
	})

	it("stays closed when the deletion of its thread is undone", async () => {
		const editor = await openEditor()
		const store = docxComments(editor)

		await press(commented("0"))
		expect(popover()).not.toBeNull()

		await run(editor, { type: "comment.delete", id: "0" })
		expect(store.threads()).toHaveLength(1)
		expect(popover()).toBeNull()

		await run(editor, { type: "history.undo" })
		expect(store.threads()).toHaveLength(2)
		expect(popover()).toBeNull()

		// Pressed again, it opens.
		await press(commented("0"))
		expect(popover()).not.toBeNull()
	})

	it("gives way to another thread in one press, and closes on a press elsewhere", async () => {
		const editor = await openEditor()
		const texts = docxComments(editor)
			.threads()
			.map(thread => thread.comment.text)

		await press(commented("0"))
		expect(shownPopover().textContent).toContain(texts[0])

		await press(commented("1"))
		expect(shownPopover().textContent).toContain(texts[1])

		await press(document.body)
		expect(popover()).toBeNull()
	})

	it("closes on a press elsewhere in the dialog the document is shown in", async () => {
		const editor = await openEditor()
		const dialog = document.createElement("div")
		const container = document.createElement("div")

		dialog.dataset["slot"] = "dialog-content"
		dialog.append(container)
		document.body.append(dialog)
		renderPressed(editor, "0", container)
		expect(popover()).not.toBeNull()

		await press(dialog)
		expect(popover()).toBeNull()
		dialog.remove()
	})
})

describe("typing without an author name", () => {
	const dismissals: readonly (readonly [string, () => Element | null])[] = [
		["the dialog's close button", () => screen.getByRole("button", { name: "Close" })],
		["the dialog's backdrop", () => document.querySelector("[data-slot=dialog-overlay]")]
	]

	async function dismissName(target: () => Element | null): Promise<void> {
		// Pressed into first, as one does before giving up.
		await press(await screen.findByRole("textbox", { name: "Name" }))

		const pressed = target()

		if (pressed === null) {
			throw new Error("nothing to dismiss the dialog with")
		}

		await press(pressed)
		await waitFor(() => {
			expect(screen.queryByRole("textbox", { name: "Name" })).toBeNull()
		})
	}

	it.each(dismissals)("keeps a new comment when %s dismisses the question", async (_, target) => {
		hooks.settings = { authorName: null, autosave: false, loaded: true }

		const editor = await openEditor()

		await openReview()
		fireEvent.click(await screen.findByRole("button", { name: "New comment" }))
		fireEvent.change(await screen.findByRole("textbox", { name: "Add a comment" }), { target: { value: "Kept draft" } })
		await press(screen.getByRole("button", { name: "Comment" }))
		await dismissName(target)

		expect(screen.getByRole("textbox", { name: "Add a comment" })).toHaveProperty("value", "Kept draft")
		expect(docxComments(editor).threads()).toHaveLength(2)

		// Nothing asked any more: a press outside keeps what was typed, and closes once nothing is.
		await press(document.body)
		expect(screen.getByRole("textbox", { name: "Add a comment" })).toHaveProperty("value", "Kept draft")
		fireEvent.change(screen.getByRole("textbox", { name: "Add a comment" }), { target: { value: "" } })
		await press(document.body)
		expect(popover()).toBeNull()
	})

	it("opens no thread pressed while a new comment is written, then or after it", async () => {
		const editor = await openEditor()

		await openReview()
		fireEvent.click(await screen.findByRole("button", { name: "New comment" }))
		fireEvent.change(await screen.findByRole("textbox", { name: "Add a comment" }), { target: { value: "Written" } })
		await press(commented("0"))
		expect(screen.getByRole("textbox", { name: "Add a comment" })).toHaveProperty("value", "Written")

		// Escape on its buttons drops it, as in its field.
		fireEvent.keyDown(within(shownPopover()).getByRole("button", { name: "Comment" }), { key: "Escape" })
		await waitFor(() => {
			expect(popover()).toBeNull()
		})
		expect(docxComments(editor).threads()).toHaveLength(2)

		await press(commented("0"))
		expect(shownPopover().textContent).toContain(docxComments(editor).threads()[0]?.comment.text)
	})

	it("keeps a reply when the question is dismissed", async () => {
		hooks.settings = { authorName: null, autosave: false, loaded: true }
		await openEditor()
		await press(commented("0"))
		fireEvent.click(within(shownPopover()).getByRole("button", { name: "Reply" }))
		fireEvent.change(within(shownPopover()).getByRole("textbox", { name: "Reply" }), { target: { value: "Kept reply" } })
		await press(within(shownPopover()).getByRole("button", { name: "Reply" }))
		await dismissName(() => screen.getByRole("button", { name: "Close" }))

		expect(within(shownPopover()).getByRole("textbox", { name: "Reply" })).toHaveProperty("value", "Kept reply")
	})
})

describe("Show Markup in Mobile view", () => {
	it("lists the reviewers, with no page laid out", async () => {
		await openEditor()
		await openReview()
		fireEvent.click(screen.getByRole("button", { name: "Markup" }))
		fireEvent.click(await screen.findByRole("menuitem", { name: "Specific people" }))
		expect(await screen.findByRole("menuitemcheckbox", { name: "Alice" })).toBeTruthy()
		expect(screen.getByRole("menuitemcheckbox", { name: "Bob" })).toBeTruthy()
	})
})
