// @vitest-environment happy-dom

import "@/tests/support/officeKeys"
import type { ComponentType } from "react"
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest"
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { stubElementSize } from "@/tests/stubElementSize"
import {
	DOCX_EDITOR_COMMANDS,
	NO_REVIEW,
	NO_VALUES,
	datePictures,
	parseDocxEditorCommand,
	type DocxBookmark,
	type DocxEditorSnapshot,
	type DocxFieldContext
} from "@filen/office/core/docx/edit"
import type { PagedEditor } from "@filen/office/core/docx/paged"
import { SMARTART_LAYOUTS } from "@filen/office/core/smartart"
import type { DocxEditorHandle, DocxObjectPress } from "@filen/office/react/docx/editor"
import { slotCommands, type DocxInputRequest } from "@/features/preview/components/docxEditor.logic"
import { fieldChipAction, linkTarget } from "@/features/preview/components/docxInsert.logic"
import type { DocxCommandProps } from "@/features/preview/components/docxRibbon.logic"
import "@/lib/i18n"

// The ribbon's Insert, Layout and References dropdowns (their items run commands or ask for their input) and the
// dialogs they ask: a link (to an
// address, a heading by its position, editing one preselecting it), a date previewed, bookmarks, a table's size.

const paged = vi.hoisted(() => ({
	outline: [] as { level: number; text: string; pos: number }[],
	bookmarks: [] as Pick<DocxBookmark, "name" | "id" | "from" | "start" | "end">[],
	kept: { delete: new Set<string>(), rename: new Set<string>() },
	hidden: new Map<string, { hidden: boolean; start: string; startPos: number }>(),
	dateFields: true,
	listeners: new Set<() => void>()
}))

vi.mock("@filen/office/core/docx/paged", async () => ({
	...(await vi.importActual<typeof import("@filen/office/core/docx/paged")>("@filen/office/core/docx/paged")),
	docxOutline: () => ({ doc: null, entries: paged.outline }),
	docxBookmarks: () => paged.bookmarks,
	commandHeldOf: () => paged.dateFields,
	goToOutlineEntry: () => true
}))
const previewed = vi.hoisted(() => vi.fn())

vi.mock("@filen/office/react/docx", async () => ({
	...(await vi.importActual<typeof import("@filen/office/react/docx")>("@filen/office/react/docx")),
	docxSmartArtPreview: previewed
}))
vi.mock("@filen/office/core/docx/edit", async () => ({
	...(await vi.importActual<typeof import("@filen/office/core/docx/edit")>("@filen/office/core/docx/edit")),
	sessionBookmarks: () => ({ byName: paged.hidden }),
	canDeleteBookmark: (_editor: unknown, name: string) => !paged.kept.delete.has(name),
	canRenameBookmark: (_editor: unknown, name: string) => !paged.kept.rename.has(name)
}))

const { ChartMenu, ConvertNotesMenu, DocxBreaksMenu, FormControlMenu, PicturesMenu, ShapesMenu, SmartArtMenu, TableMenu, WordArtButton } =
	await import("@/features/preview/components/docxInsertMenu")
const { DocxInsertDialogs } = await import("@/features/preview/components/docxInsertDialogs")

function snapshot(enabled: Partial<DocxEditorSnapshot["enabled"]> = {}, field: DocxFieldContext | null = null): DocxEditorSnapshot {
	return {
		version: 1,
		readOnly: false,
		readOnlyReasons: [],
		dirty: false,
		canUndo: false,
		canRedo: false,
		selection: { empty: true, from: 1, to: 1, locked: null, paragraphs: 1 },
		formats: { bold: "off", italic: "off", underline: "off", strike: "off" },
		paragraph: { style: "normal", styleName: null, styleId: null, characterStyleId: null, align: "start", list: "none", level: null },
		values: NO_VALUES,
		context: {
			story: { kind: "body", index: 0 },
			table: null,
			drawing: null,
			drawings: null,
			control: null,
			field,
			link: null,
			comment: null,
			equation: null
		},
		review: NO_REVIEW,
		enabled: {
			...(Object.fromEntries(DOCX_EDITOR_COMMANDS.map(command => [command.type, true])) as DocxEditorSnapshot["enabled"]),
			...enabled
		}
	}
}

function renderMenu(Menu: ComponentType<DocxCommandProps>, commands = slotCommands("insert"), readOnly = false) {
	const execute = vi.fn()
	const requestInput = vi.fn()

	render(
		<Menu
			commands={commands}
			snapshot={snapshot()}
			readOnly={readOnly}
			execute={execute}
			requestInput={requestInput}
		/>
	)

	return { execute, requestInput }
}

function subscribe(listener: () => void): () => void {
	paged.listeners.add(listener)

	return () => {
		paged.listeners.delete(listener)
	}
}

// A bookmark as listed: its markers in the text, unless stated.
function bookmarkAt(name: string, from: number, start: DocxBookmark["start"] = "inline", end: DocxBookmark["end"] = "inline") {
	return { name, id: "1", from, start, end }
}

function fakeEditor(): PagedEditor {
	return {
		activeStory: 0,
		body: {
			session: {
				story: { story: { index: 0 } },
				state: { doc: { resolve: (pos: number) => ({ before: () => pos - 1 }) } },
				subscribe
			}
		},
		selection: () => ({ from: 3, to: 3, anchor: 3, head: 3, empty: true, node: false }),
		// The caret's language: none set (the date dialog then offers Word's English (United States) formats).
		session: { state: { storedMarks: null, selection: { $from: { parent: { isTextblock: false } } } }, subscribe },
		select: vi.fn(),
		exitStory: vi.fn()
	} as unknown as PagedEditor
}

function renderDialog(type: DocxInputRequest["type"], state = snapshot()) {
	const execute = vi.fn()
	const onDone = vi.fn()

	render(
		<DocxInsertDialogs
			request={{ type, nonce: 4 }}
			editor={fakeEditor()}
			snapshot={state}
			readOnly={false}
			execute={execute}
			onDone={onDone}
		/>
	)

	return { execute, onDone }
}

// Picks an option of a select the way a pointer does.
async function choose(label: string | HTMLElement, option: string): Promise<void> {
	const trigger = typeof label === "string" ? screen.getByLabelText(label) : label

	fireEvent.pointerDown(trigger, { pointerType: "mouse", button: 0 })
	fireEvent.mouseDown(trigger, { button: 0 })
	fireEvent.click(trigger)

	const item = await screen.findByRole("option", { name: option })

	fireEvent.pointerDown(item, { pointerType: "mouse", button: 0 })
	fireEvent.mouseUp(item, { button: 0 })
	fireEvent.click(item)
}

// The bookmark list is virtualized: the DOM test environment lays nothing out, so it gets a box to window over.
let restoreSize: () => void = () => undefined

beforeAll(() => {
	restoreSize = stubElementSize({ clientHeight: 224, clientWidth: 400 })
})

afterAll(() => {
	restoreSize()
})

afterEach(() => {
	cleanup()
	paged.outline = []
	paged.bookmarks = []
	paged.kept.delete.clear()
	paged.kept.rename.clear()
	paged.hidden.clear()
})

describe("the Insert, Layout and References dropdowns", () => {
	it("inserts a shape picked from Word's gallery, which has no action buttons", async () => {
		const { execute } = renderMenu(ShapesMenu)

		fireEvent.click(screen.getByRole("button", { name: "Shapes" }))
		fireEvent.click(await screen.findByRole("menuitem", { name: "Oval" }))
		expect(execute).toHaveBeenLastCalledWith({ type: "shape.insert", preset: "ellipse" })

		fireEvent.click(screen.getByRole("button", { name: "Shapes" }))
		expect(await screen.findByRole("menuitem", { name: "Right arrow" })).toBeDefined()
		expect(screen.queryByRole("menuitem", { name: "Action button: go home" })).toBeNull()
	})

	it("inserts a chart of the type picked over sample data the command accepts", async () => {
		const { execute } = renderMenu(ChartMenu)

		fireEvent.click(screen.getByRole("button", { name: "Chart" }))
		fireEvent.click(await screen.findByRole("menuitem", { name: "Pie" }))

		const command = execute.mock.lastCall?.[0] as { type: string; chart: string; cells: unknown[][] }

		expect(command).toMatchObject({ type: "chart.insert", chart: "pie" })
		expect(command.cells).toHaveLength(5)
		expect(parseDocxEditorCommand(command)).toEqual(command)
	})

	it("shows each SmartArt layout with its preview, drawn by the document's own renderer", async () => {
		vi.stubGlobal("IntersectionObserver", undefined)
		previewed.mockReset()
		previewed.mockResolvedValue({ width: 84, height: 63, close: vi.fn() })

		try {
			renderMenu(SmartArtMenu)
			fireEvent.click(screen.getByRole("button", { name: "Insert a SmartArt graphic" }))

			const item = await screen.findByRole("menuitem", { name: "Basic list" })

			expect(item.querySelector("canvas")).not.toBeNull()
			await waitFor(() => {
				expect(previewed).toHaveBeenCalledTimes(SMARTART_LAYOUTS.length)
			})
			expect(previewed).toHaveBeenCalledWith(
				{ uniqueId: expect.stringContaining("list-basic") as string, source: "gallery" },
				expect.objectContaining({ widthPx: expect.any(Number) as number })
			)
		} finally {
			vi.unstubAllGlobals()
		}
	})

	it("asks for the text of a SmartArt graphic of the layout picked, and inserts the outline typed, a tab a level down", async () => {
		const { requestInput } = renderMenu(SmartArtMenu)

		fireEvent.click(screen.getByRole("button", { name: "Insert a SmartArt graphic" }))
		fireEvent.click(await screen.findByRole("menuitem", { name: "Basic list" }))

		const layout = requestInput.mock.lastCall?.[1] as string

		expect(requestInput).toHaveBeenLastCalledWith("smartArt.insert", expect.stringContaining("list-basic"))
		cleanup()

		const execute = vi.fn()

		render(
			<DocxInsertDialogs
				request={{ type: "smartArt.insert", nonce: 5, detail: layout }}
				editor={fakeEditor()}
				snapshot={snapshot()}
				readOnly={false}
				execute={execute}
				onDone={vi.fn()}
			/>
		)

		const field = screen.getByLabelText<HTMLTextAreaElement>("Text")

		fireEvent.change(field, { target: { value: "One" } })
		field.setSelectionRange(3, 3)
		fireEvent.keyDown(field, { key: "Tab" })
		expect(field.value).toBe("One\t")
		fireEvent.change(field, { target: { value: "One\n\tTwo" } })
		fireEvent.click(screen.getByRole("button", { name: "Insert" }))
		expect(execute).toHaveBeenLastCalledWith({ type: "smartArt.insert", layout, text: "One\n\tTwo" })
	})

	it("asks for WordArt's text", () => {
		const { requestInput } = renderMenu(WordArtButton)

		fireEvent.click(screen.getByRole("button", { name: "WordArt" }))
		expect(requestInput).toHaveBeenLastCalledWith("textBox.insert", "wordArt")
	})

	it("inserts a table of the size picked on its grid, or asks for its size", async () => {
		const { execute, requestInput } = renderMenu(TableMenu)

		fireEvent.click(screen.getByRole("button", { name: "Table" }))
		fireEvent.click(await screen.findByRole("button", { name: "3 × 2 table" }))
		expect(execute).toHaveBeenLastCalledWith({ type: "table.insert", cols: 3, rows: 2 })

		fireEvent.click(screen.getByRole("button", { name: "Table" }))
		fireEvent.click(await screen.findByRole("menuitem", { name: "Insert table…" }))
		expect(requestInput).toHaveBeenLastCalledWith("table.insert")
	})

	it("breaks the page, the line or the section of the kind picked", async () => {
		const { execute } = renderMenu(DocxBreaksMenu, [...slotCommands("insert"), ...slotCommands("layout")])

		fireEvent.click(screen.getByRole("button", { name: "Breaks" }))
		fireEvent.click(await screen.findByRole("menuitem", { name: "Page break" }))
		expect(execute).toHaveBeenLastCalledWith({ type: "insert.pageBreak" })

		fireEvent.click(screen.getByRole("button", { name: "Breaks" }))
		fireEvent.click(await screen.findByRole("menuitem", { name: "Column break" }))
		expect(execute).toHaveBeenLastCalledWith({ type: "insert.columnBreak" })

		fireEvent.click(screen.getByRole("button", { name: "Breaks" }))
		fireEvent.click(await screen.findByRole("menuitem", { name: "Next page" }))
		expect(execute).toHaveBeenLastCalledWith({ type: "insert.sectionBreak", kind: "nextPage" })
	})

	it("leaves the focus in the document after a command (the host gives it back)", async () => {
		const area = document.createElement("textarea")

		document.body.append(area)
		area.focus()

		const { execute } = renderMenu(ConvertNotesMenu, slotCommands("references"))

		execute.mockImplementation(() => {
			area.focus()
		})
		fireEvent.click(screen.getByRole("button", { name: "Convert all notes" }))
		fireEvent.click(await screen.findByRole("menuitem", { name: "Convert all to endnotes" }))
		expect(execute).toHaveBeenCalledWith({ type: "note.convertAll", to: "endnote" })
		await waitFor(() => {
			expect(screen.queryByRole("menu")).toBeNull()
		})
		expect(document.activeElement).toBe(area)
		area.remove()
	})

	it("offers nothing that writes while read-only", () => {
		renderMenu(PicturesMenu, slotCommands("insert"), true)

		expect(screen.getByRole("button", { name: "Picture" }).hasAttribute("disabled")).toBe(true)
		cleanup()
		renderMenu(FormControlMenu, slotCommands("insert"), true)
		expect(screen.getByRole("button", { name: "Form control" }).hasAttribute("disabled")).toBe(true)
	})
})

describe("DocxInsertDialogs", () => {
	it("inserts a text box or WordArt holding the lines typed, and edits a new text box's text", () => {
		const execute = vi.fn()
		const view = (detail: string | undefined, type: DocxInputRequest["type"] = "textBox.insert", state = snapshot()) => (
			<DocxInsertDialogs
				request={{ type, nonce: 4, ...(detail === undefined ? {} : { detail }) }}
				editor={fakeEditor()}
				snapshot={state}
				readOnly={false}
				execute={execute}
				onDone={vi.fn()}
			/>
		)
		render(view(undefined))

		fireEvent.change(screen.getByLabelText("Text"), { target: { value: "One\nTwo" } })
		fireEvent.click(screen.getByRole("button", { name: "Insert" }))
		expect(execute).toHaveBeenLastCalledWith({ type: "textBox.insert", text: "One\nTwo" })

		cleanup()
		render(view("wordArt"))
		fireEvent.change(screen.getByLabelText("Text"), { target: { value: "Title" } })
		fireEvent.click(screen.getByRole("button", { name: "Insert" }))
		expect(execute).toHaveBeenLastCalledWith({ type: "textBox.insert", text: "Title", wordArt: true })

		cleanup()

		const state = snapshot()

		render(
			view(undefined, "drawing.text", {
				...state,
				context: { ...state.context, drawing: { text: "Old" } as NonNullable<DocxEditorSnapshot["context"]["drawing"]> }
			})
		)
		expect(screen.getByLabelText<HTMLTextAreaElement>("Text").value).toBe("Old")
		fireEvent.change(screen.getByLabelText("Text"), { target: { value: "New" } })
		fireEvent.click(screen.getByRole("button", { name: "Apply" }))
		expect(execute).toHaveBeenLastCalledWith({ type: "drawing.text", text: "New" })
	})

	it("links the selection to a typed address, adding the scheme", () => {
		const { execute, onDone } = renderDialog("link.set")

		fireEvent.change(screen.getByLabelText("Text to display"), { target: { value: "Example" } })
		fireEvent.change(screen.getByLabelText("Address"), { target: { value: "example.com" } })
		fireEvent.click(screen.getByRole("button", { name: "Insert" }))

		expect(execute).toHaveBeenCalledWith({ type: "link.set", target: "https://example.com", text: "Example" })
		expect(onDone).toHaveBeenCalledWith(4)
	})

	it("links new addresses to the web, email or a phone only, and edits a link's text without its target", () => {
		const { execute } = renderDialog("link.set")
		const insert = screen.getByRole("button", { name: "Insert" })
		const address = screen.getByLabelText("Address")

		for (const typed of ["ftp://files.example.com", "sms:123", "C:\\Reports\\a.docx"]) {
			fireEvent.change(address, { target: { value: typed } })
			expect(screen.getByRole("alert").textContent).toBe(
				"Links can go to web (http, https), email (mailto) and phone (tel) addresses only."
			)
			expect(address.getAttribute("aria-invalid")).toBe("true")
			expect(insert.hasAttribute("disabled") || insert.getAttribute("aria-disabled") === "true").toBe(true)
		}

		fireEvent.change(address, { target: { value: "tel:+491234" } })
		expect(screen.queryByRole("alert")).toBeNull()
		fireEvent.click(insert)
		expect(execute).toHaveBeenCalledWith({ type: "link.set", target: "tel:+491234" })
		cleanup()

		const state = snapshot()
		const edited = renderDialog("link.set", {
			...state,
			context: { ...state.context, link: { target: "file:///C:/a.docx", anchor: null, text: "local file" } }
		})

		expect(screen.queryByRole("alert")).toBeNull()
		fireEvent.change(screen.getByLabelText("Text to display"), { target: { value: "the file" } })
		fireEvent.click(screen.getByRole("button", { name: "Apply" }))
		expect(edited.execute).toHaveBeenCalledWith({ type: "link.set", target: "file:///C:/a.docx", text: "the file" })
	})

	it("keeps an edited link's untouched target verbatim, and reads a changed one as typed", () => {
		const state = snapshot()

		// The command carries the target as a file writes it (a space encoded), never a web address made of it.
		for (const [target, written] of [
			["appendix.docx", "appendix.docx"],
			["../reports/q3.docx", "../reports/q3.docx"],
			["onenote:x", "onenote:x"],
			["my notes.docx", "my%20notes.docx"]
		] as const) {
			const { execute } = renderDialog("link.set", {
				...state,
				context: { ...state.context, link: { target, anchor: null, text: "old" } }
			})
			const apply = screen.getByRole("button", { name: "Apply" })

			fireEvent.change(screen.getByLabelText("Text to display"), { target: { value: "new" } })
			expect(screen.queryByRole("alert")).toBeNull()
			expect(apply.hasAttribute("disabled") || apply.getAttribute("aria-disabled") === "true").toBe(false)
			fireEvent.click(apply)
			expect(execute).toHaveBeenCalledWith({ type: "link.set", target: written, text: "new" })
			cleanup()
		}

		const { execute } = renderDialog("link.set", {
			...state,
			context: { ...state.context, link: { target: "appendix.docx", anchor: null, text: "old" } }
		})

		fireEvent.change(screen.getByLabelText("Address"), { target: { value: "example.com" } })
		fireEvent.click(screen.getByRole("button", { name: "Apply" }))
		expect(execute).toHaveBeenCalledWith({ type: "link.set", target: "https://example.com", text: "old" })
	})

	// Word stores https://example.com/docs#install as the target plus an anchor.
	it("edits a web link with an anchor as a web address, its target and anchor kept", () => {
		const state = snapshot()
		const linked = {
			...state,
			context: { ...state.context, link: { target: "https://example.com/docs", anchor: "install", text: "Install" } }
		}
		const unchanged = renderDialog("link.set", linked)

		expect(screen.getByLabelText<HTMLInputElement>("Address").value).toBe("https://example.com/docs")
		fireEvent.click(screen.getByRole("button", { name: "Apply" }))
		expect(unchanged.execute).toHaveBeenCalledWith({
			type: "link.set",
			target: "https://example.com/docs",
			anchor: "install",
			text: "Install"
		})
		cleanup()

		const edited = renderDialog("link.set", linked)

		fireEvent.change(screen.getByLabelText("Text to display"), { target: { value: "Setup" } })
		fireEvent.click(screen.getByRole("button", { name: "Apply" }))
		expect(edited.execute).toHaveBeenCalledWith({
			type: "link.set",
			target: "https://example.com/docs",
			anchor: "install",
			text: "Setup"
		})
		cleanup()

		// A new address is the whole target: the old anchor does not go with it.
		const retargeted = renderDialog("link.set", linked)

		fireEvent.change(screen.getByLabelText("Address"), { target: { value: "example.org" } })
		fireEvent.click(screen.getByRole("button", { name: "Apply" }))
		expect(retargeted.execute).toHaveBeenCalledWith({ type: "link.set", target: "https://example.org", text: "Install" })
	})

	// A file may hold w:anchor="" beside its target: that is no anchor.
	it("edits a web link with an empty anchor as its target alone", () => {
		const state = snapshot()
		const { execute } = renderDialog("link.set", {
			...state,
			context: { ...state.context, link: { target: "https://example.com/docs", anchor: "", text: "x" } }
		})

		fireEvent.change(screen.getByLabelText("Text to display"), { target: { value: "Docs" } })

		const apply = screen.getByRole("button", { name: "Apply" })

		expect(apply.hasAttribute("disabled") || apply.getAttribute("aria-disabled") === "true").toBe(false)
		fireEvent.click(apply)
		expect(execute).toHaveBeenCalledWith({ type: "link.set", target: "https://example.com/docs", text: "Docs" })
	})

	it("offers no text for a link holding a picture, tab or field, and sends none", () => {
		const state = snapshot()
		const { execute } = renderDialog("link.set", {
			...state,
			context: { ...state.context, link: { target: "https://example.com/docs", anchor: null, text: "Chapter\ufffc12" } }
		})

		expect(screen.queryByLabelText("Text to display")).toBeNull()
		fireEvent.change(screen.getByLabelText("Address"), { target: { value: "example.org" } })
		fireEvent.click(screen.getByRole("button", { name: "Apply" }))
		expect(execute).toHaveBeenCalledWith({ type: "link.set", target: "https://example.org" })
	})

	it("links to a heading by its position (the core makes or reuses its hidden bookmark); empty ones are not offered", async () => {
		paged.outline = [
			{ level: 0, text: " ", pos: 4 },
			{ level: 0, text: "Über uns", pos: 10 }
		]

		const { execute } = renderDialog("link.set")

		await choose("Link to", "Place in this document")
		fireEvent.click(screen.getByRole("button", { name: "Insert" }))

		expect(execute.mock.calls).toEqual([[{ type: "link.set", heading: 10 }]])
	})

	it("edits a link to a heading with that heading picked", () => {
		paged.outline = [
			{ level: 0, text: "Intro", pos: 2 },
			{ level: 0, text: "Results", pos: 10 }
		]
		paged.hidden.set("_toc123456789", { hidden: true, start: "inline", startPos: 11 })

		const state = snapshot()
		const { execute } = renderDialog("link.set", {
			...state,
			context: { ...state.context, link: { target: null, anchor: "_Toc123456789", text: "Results" } }
		})

		fireEvent.click(screen.getByRole("button", { name: "Apply" }))
		expect(execute).toHaveBeenCalledWith({ type: "link.set", heading: 10, text: "Results" })
	})

	it("names the place a link goes to when it is no heading and no bookmark listed, and keeps it", () => {
		paged.outline = [{ level: 1, text: "Results", pos: 9 }]
		paged.bookmarks = [bookmarkAt("Intro", 2)]

		const base = snapshot()
		const edit = (anchor: string) =>
			renderDialog("link.set", {
				...base,
				context: { ...base.context, link: { target: null, anchor, text: "Jump" } }
			})
		const hidden = edit("_top")

		expect(screen.getByLabelText("Place").querySelector("[data-slot='select-value']")?.textContent).toBe("_top")
		fireEvent.click(screen.getByRole("button", { name: "Apply" }))
		expect(hidden.execute).toHaveBeenCalledWith({ type: "link.set", anchor: "_top", text: "Jump" })
		cleanup()

		// Bookmark names are case-insensitive.
		const listed = edit("intro")

		expect(screen.getByLabelText("Place").querySelector("[data-slot='select-value']")?.textContent).toBe("Intro")
		fireEvent.click(screen.getByRole("button", { name: "Apply" }))
		expect(listed.execute).toHaveBeenCalledWith({ type: "link.set", anchor: "Intro", text: "Jump" })
	})

	it("inserts a date as text in the format picked, previewed, or a field that updates automatically", () => {
		const { execute } = renderDialog("insert.date")

		expect(screen.getAllByRole("radio").length).toBeGreaterThan(10)
		fireEvent.click(screen.getByRole("button", { name: "Insert" }))
		expect(execute).toHaveBeenCalledWith({ type: "insert.date", format: "M/d/yyyy", field: false })
		cleanup()

		const field = renderDialog("insert.date")

		fireEvent.click(screen.getByRole("switch", { name: "Update automatically" }))
		fireEvent.click(screen.getByRole("button", { name: "Insert" }))
		expect(field.execute).toHaveBeenCalledWith({ type: "insert.date", format: "M/d/yyyy", field: true })
	})

	it("offers no date that updates where the document's format holds no date field", () => {
		paged.dateFields = false

		const { execute } = renderDialog("insert.date")

		paged.dateFields = true
		expect(screen.queryByRole("switch", { name: "Update automatically" })).toBeNull()
		fireEvent.click(screen.getByRole("button", { name: "Insert" }))
		expect(execute).toHaveBeenCalledWith({ type: "insert.date", format: "M/d/yyyy", field: false })
	})

	it("adds a bookmark with a valid name and explains an invalid one", () => {
		paged.bookmarks = [bookmarkAt("Intro", 2)]

		const { execute } = renderDialog("bookmark.add")

		fireEvent.change(screen.getByLabelText("Bookmark name"), { target: { value: "intro" } })
		expect(screen.getByText("A bookmark with this name already exists.")).toBeTruthy()
		fireEvent.change(screen.getByLabelText("Bookmark name"), { target: { value: "1st" } })
		expect(screen.getByText(/starts with a letter/)).toBeTruthy()
		fireEvent.change(screen.getByLabelText("Bookmark name"), { target: { value: "Summary" } })
		// Enter adds, as the Add button does.
		fireEvent.submit(screen.getByLabelText("Bookmark name"))
		expect(execute).toHaveBeenCalledWith({ type: "bookmark.add", name: "Summary" }, { keepFocus: true })
		fireEvent.change(screen.getByLabelText("Bookmark name"), { target: { value: "Closing" } })
		fireEvent.click(screen.getByRole("button", { name: "Add" }))
		expect(execute).toHaveBeenLastCalledWith({ type: "bookmark.add", name: "Closing" }, { keepFocus: true })

		fireEvent.click(screen.getByRole("button", { name: "Intro" }))
		fireEvent.click(screen.getByRole("button", { name: "Delete" }))
		expect(execute).toHaveBeenLastCalledWith({ type: "bookmark.delete", name: "Intro" }, { keepFocus: true })
	})

	it("seeds a reference's field code with a bookmark the code can name", async () => {
		const code = (): string => screen.getByLabelText<HTMLInputElement>("Field code").value

		paged.bookmarks = [bookmarkAt("Two words", 2), bookmarkAt("a$&b", 5)]
		renderDialog("insert.field")
		await choose(screen.getByRole("combobox"), "Bookmark text (REF)")
		expect(code()).toBe(" REF a$&b \\h ")
		cleanup()

		paged.bookmarks = [bookmarkAt("Two words", 2)]
		renderDialog("insert.field")
		await choose(screen.getByRole("combobox"), "Bookmark text (REF)")
		expect(code()).toBe(" REF _Ref1 \\h ")
	})

	it("deletes, renames and edits a link to a bookmark another producer named", () => {
		const name = "bookmark=id.30j0zll"

		paged.bookmarks = [bookmarkAt(name, 2)]

		const { execute } = renderDialog("bookmark.add")

		fireEvent.click(screen.getByRole("button", { name }))
		fireEvent.change(screen.getByLabelText("Bookmark name"), { target: { value: "Summary" } })
		fireEvent.click(screen.getByRole("button", { name: "Rename" }))
		expect(execute).toHaveBeenLastCalledWith({ type: "bookmark.rename", name, to: "Summary" }, { keepFocus: true })
		fireEvent.click(screen.getByRole("button", { name }))
		fireEvent.click(screen.getByRole("button", { name: "Delete" }))
		expect(execute).toHaveBeenLastCalledWith({ type: "bookmark.delete", name }, { keepFocus: true })
		cleanup()

		const base = snapshot()
		const link = renderDialog("link.set", {
			...base,
			context: { ...base.context, link: { target: null, anchor: name, text: "Jump" } }
		})

		fireEvent.change(screen.getByLabelText("Text to display"), { target: { value: "Go" } })
		fireEvent.click(screen.getByRole("button", { name: "Apply" }))
		expect(link.execute).toHaveBeenCalledWith({ type: "link.set", anchor: name, text: "Go" })
	})

	it("offers to delete and rename only the bookmarks a command can change", () => {
		const disabled = (button: string): boolean => screen.getByRole<HTMLButtonElement>("button", { name: button }).disabled
		const offered = (name: string): string[] => {
			fireEvent.click(screen.getByRole("button", { name }))

			return ["Go to", "Delete", "Rename"].filter(button => !disabled(button))
		}

		paged.bookmarks = [
			bookmarkAt("Inside", 2),
			bookmarkAt("Between", 3, "listed", "listed"),
			bookmarkAt("Object", 5, "kept", "kept"),
			bookmarkAt("Across", 7, "inline", "kept"),
			// A text box's: kept bytes for the body, its own story changes it while it is edited.
			bookmarkAt("Boxed", 9, "kept", "kept")
		]
		paged.kept.delete = new Set(["Object", "Across"])
		paged.kept.rename = new Set(["Object", "Between"])
		renderDialog("bookmark.add")
		fireEvent.change(screen.getByLabelText("Bookmark name"), { target: { value: "Summary" } })
		expect(offered("Inside")).toEqual(["Go to", "Delete", "Rename"])
		expect(offered("Between")).toEqual(["Go to", "Delete"])
		expect(offered("Object")).toEqual(["Go to"])
		expect(offered("Across")).toEqual(["Go to", "Rename"])
		expect(offered("Boxed")).toEqual(["Go to", "Delete", "Rename"])

		// The document changed under the dialog.
		paged.kept.delete.add("Boxed")
		act(() => {
			for (const listener of paged.listeners) listener()
		})
		expect(disabled("Delete")).toBe(true)
		cleanup()

		// The commands reach the body's bookmarks from a header too.
		render(
			<DocxInsertDialogs
				request={{ type: "bookmark.add", nonce: 4 }}
				editor={Object.assign(fakeEditor(), { activeStory: 1 })}
				snapshot={snapshot()}
				readOnly={false}
				execute={vi.fn()}
				onDone={vi.fn()}
			/>
		)
		fireEvent.change(screen.getByLabelText("Bookmark name"), { target: { value: "Summary" } })
		expect(offered("Inside")).toEqual(["Go to", "Delete", "Rename"])
	})

	it("keeps the focus in the bookmark dialog after each change, in the name field", () => {
		paged.bookmarks = [bookmarkAt("Intro", 2)]

		renderDialog("bookmark.add")

		const field = screen.getByLabelText<HTMLInputElement>("Bookmark name")

		for (const [button, value] of [
			["Add", "Summary"],
			["Rename", "Start"],
			["Delete", ""]
		] as const) {
			fireEvent.change(field, { target: { value } })

			if (button !== "Add") {
				fireEvent.click(screen.getByRole("button", { name: "Intro" }))
			}

			const pressed = screen.getByRole("button", { name: button })

			pressed.focus()
			expect(document.activeElement).toBe(pressed)
			fireEvent.click(pressed)
			expect(document.activeElement).toBe(field)
			expect(field.value).toBe("")
		}
	})

	it("lists a bookmark once its command ran, however late (the author's name is asked first)", () => {
		paged.bookmarks = [bookmarkAt("Intro", 2)]

		const { execute } = renderDialog("bookmark.add")
		const field = screen.getByLabelText<HTMLInputElement>("Bookmark name")
		const changed = (bookmarks: typeof paged.bookmarks): void => {
			act(() => {
				paged.bookmarks = bookmarks

				for (const listener of paged.listeners) {
					listener()
				}
			})
		}

		fireEvent.change(field, { target: { value: "One" } })
		fireEvent.click(screen.getByRole("button", { name: "Add" }))
		expect(execute).toHaveBeenCalledOnce()
		expect(screen.queryByRole("button", { name: "One" })).toBeNull()
		changed([...paged.bookmarks, bookmarkAt("One", 5)])
		expect(screen.getByRole("button", { name: "One" })).toBeTruthy()
		fireEvent.change(field, { target: { value: "one" } })
		expect(screen.getByText("A bookmark with this name already exists.")).toBeTruthy()

		fireEvent.click(screen.getByRole("button", { name: "Intro" }))
		fireEvent.click(screen.getByRole("button", { name: "Delete" }))
		changed([bookmarkAt("One", 5)])
		expect(screen.queryByRole("button", { name: "Intro" })).toBeNull()

		cleanup()
		expect(paged.listeners.size).toBe(0)
	})

	it("shows the bookmark gone to and gives the document the focus before the dialog closes", () => {
		paged.bookmarks = [bookmarkAt("Intro", 2)]

		const steps: string[] = []
		const step = (name: string) => () => {
			steps.push(name)
		}
		const select = vi.fn(step("select"))
		const editor = Object.assign(fakeEditor(), { select }) as unknown as PagedEditor

		render(
			<DocxInsertDialogs
				request={{ type: "bookmark.add", nonce: 4 }}
				editor={editor}
				snapshot={snapshot()}
				readOnly={false}
				execute={vi.fn()}
				handleRef={{ current: { scrollToCaret: step("scroll"), focus: step("focus") } as unknown as DocxEditorHandle }}
				onDone={step("close")}
			/>
		)
		fireEvent.click(screen.getByRole("button", { name: "Intro" }))
		fireEvent.click(screen.getByRole("button", { name: "Go to" }))
		expect(select).toHaveBeenCalledWith({ pos: 2, affinity: 1, page: 0, line: 0, atom: false })
		expect(steps).toEqual(["select", "scroll", "focus", "close"])

		steps.length = 0
		fireEvent.click(screen.getByRole("button", { name: "Close" }))
		expect(steps).toEqual(["focus", "close"])
	})

	it("edits alt text with its line breaks kept", () => {
		const base = snapshot()
		const text = "A table\n\nDescription automatically generated"
		const { execute, onDone } = renderDialog("drawing.altText", {
			...base,
			context: { ...base.context, drawing: { altText: text } as DocxEditorSnapshot["context"]["drawing"] }
		})
		const field = screen.getByLabelText<HTMLTextAreaElement>("Description")

		expect(field.tagName).toBe("TEXTAREA")
		expect(field.value).toBe(text)
		expect(document.activeElement).toBe(field)
		// Typing replaces the text there when the dialog opens; a later focus (the window's) keeps the caret.
		expect([field.selectionStart, field.selectionEnd]).toEqual([0, text.length])
		field.setSelectionRange(3, 3)
		field.blur()
		field.focus()
		expect([field.selectionStart, field.selectionEnd]).toEqual([3, 3])
		fireEvent.change(field, { target: { value: `${text}.` } })
		fireEvent.click(screen.getByRole("button", { name: "Apply" }))
		expect(execute).toHaveBeenCalledExactlyOnceWith({ type: "drawing.altText", text: `${text}.` })
		expect(onDone).toHaveBeenCalledWith(4)
	})

	it("inserts a table of the size typed", () => {
		const { execute } = renderDialog("table.insert")

		fireEvent.change(screen.getByLabelText("Columns"), { target: { value: "4" } })
		fireEvent.click(screen.getByRole("button", { name: "Insert" }))
		expect(execute).toHaveBeenCalledWith({ type: "table.insert", rows: 2, cols: 4 })
	})
})

describe("insert logic", () => {
	it("reads typed link addresses as Word does", () => {
		expect(linkTarget("example.com/a")).toBe("https://example.com/a")
		expect(linkTarget("http://example.com")).toBe("http://example.com")
		expect(linkTarget("me@example.com")).toBe("mailto:me@example.com")
		// "host:port" is no scheme.
		expect(linkTarget("example.com:8080/a")).toBe("https://example.com:8080/a")
		expect(linkTarget("localhost:3000")).toBe("https://localhost:3000")
		expect(linkTarget("ftp://files.example.com")).toBe("ftp://files.example.com")
		expect(linkTarget("tel:+491234")).toBe("tel:+491234")
		// A Windows path is a file link (never https://C:...).
		// As Word writes it: backslashes kept, only spaces and non-ASCII percent-encoded.
		expect(linkTarget("C:\\Reports\\Q3 plan.docx")).toBe("file:///C:\\Reports\\Q3%20plan.docx")
		expect(linkTarget("C:\\a\\Q#1 50% é.docx")).toBe("file:///C:\\a\\Q#1%2050%%20%C3%A9.docx")
		expect(linkTarget("\\\\server\\share\\a.pdf")).toBe("file://server/share/a.pdf")
		expect(linkTarget("  ")).toBeNull()
		expect(linkTarget("two words")).toBeNull()
	})

	it("offers the caret language's date formats: Word's for English (United States), the language's own else", () => {
		expect(datePictures(undefined)[0]).toBe("M/d/yyyy")
		expect(datePictures("en-US")).toContain("dddd, MMMM d, yyyy")

		const german = datePictures("de-DE")

		// The numeric short date with a four-digit year first.
		expect(german[0]).toBe("dd.MM.yyyy")
		expect(german).toContain("d. MMMM yyyy")
		expect(german).toContain("yyyy-MM-dd")
		expect(german).not.toContain("M/d/yyyy")

		for (const picture of [...german, ...datePictures("fr-FR"), ...datePictures("ja-JP")]) {
			expect(parseDocxEditorCommand({ type: "insert.date", format: picture }), picture).toBeDefined()
		}
	})

	it("offers the chip's action only while its command is enabled", () => {
		const field: DocxFieldContext = { type: "PAGE", updatable: true, toc: false, instruction: " PAGE ", refusal: null }
		const toc: DocxFieldContext = { type: "TOC", updatable: true, toc: true, instruction: " TOC ", refusal: null }
		const press = (kind: "field" | "noteRef", part?: string): DocxObjectPress => ({
			hit: { kind, story: 0, pos: 4, ...(part === undefined ? {} : { part }) },
			page: 0,
			x: 0,
			y: 0,
			clientX: 0,
			clientY: 0,
			pointerType: "mouse",
			pointerId: 1,
			clicks: 1,
			shiftKey: false
		})

		expect(fieldChipAction(press("field"), snapshot({}, field), false)).toBe("field")
		expect(fieldChipAction(press("field"), snapshot({ "field.update": false }, field), false)).toBeNull()
		expect(fieldChipAction(press("field", "toc"), snapshot({}, toc), false)).toBe("toc")
		expect(fieldChipAction(press("field", "toc"), snapshot({ "toc.update": false }, toc), false)).toBeNull()
		expect(fieldChipAction(press("field"), snapshot({}, field), true)).toBeNull()
		expect(fieldChipAction(press("noteRef"), snapshot(), false)).toBe("note")
		expect(fieldChipAction(null, snapshot(), false)).toBeNull()
	})
})
