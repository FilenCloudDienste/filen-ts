// @vitest-environment happy-dom
import { unzipSync } from "fflate"
import { TextSelection, type Transaction } from "prosemirror-state"
import type { EditorView } from "prosemirror-view"
import { afterEach, describe, expect, it, vi } from "vitest"
import { docxSchema } from "@filen/office/core/docx/edit"
import type { PagedEditor } from "@filen/office/core/docx/paged"
import { saveDocx } from "@filen/office/core/docx/write"
import { EditSink } from "@filen/office/react/docx/editor"
import { docxComments } from "../core/docx/review/comments"
import { ReflowView } from "../react/docx/reflow/view"
import { buildDocx, p } from "./docxSynthetic"
import { emptyDocxDocument } from "./docxDocumentStubs.dom"
import { pagedEditor } from "./pagedDomFixtures"

// The pages' input view and Mobile view share one input pipeline (edit/storyInput): a cut, the app's own Cut and
// Select All behave alike.

const DOC = buildDocx({ body: p("Alpha beta gamma") + p("Second paragraph") })

// Longer than the blocks either view holds around the caret.
const LONG = buildDocx({ body: Array.from({ length: 60 }, (_, index) => p(`Paragraph ${String(index)}`)).join("") })

const { insertion, deletion, move_from, move_to } = docxSchema.marks
const REVISIONS: ReadonlySet<unknown> = new Set([insertion, deletion, move_from, move_to])

const cleanups: (() => void)[] = []

afterEach(() => {
	for (const cleanup of cleanups.splice(0)) cleanup()
	// happy-dom keeps a selection in what was removed.
	document.getSelection()?.removeAllRanges()
})

// What the app's own commands call.
type Commands = Pick<EditSink, "clipboardContent" | "deleteSelection" | "focus" | "paste" | "selectAll">

const SURFACES: readonly {
	readonly name: string
	open(editor: PagedEditor, readOnly?: boolean): { readonly view: EditorView; readonly commands: Commands }
}[] = [
	{
		name: "the pages' input view",
		open(editor, readOnly = false) {
			const host = document.createElement("div")

			document.body.appendChild(host)

			const sink = new EditSink(editor, host, { label: "Document", readOnly, caretClientRect: () => undefined })

			cleanups.push(() => {
				sink.destroy()
				host.remove()
			})

			return { view: sink.view, commands: sink }
		}
	},
	{
		name: "Mobile view",
		open(editor, readOnly = false) {
			const scroller = document.createElement("div")

			document.body.appendChild(scroller)

			const reflow = new ReflowView(editor, scroller, {
				label: "Document",
				readOnly,
				apple: false,
				onFind: undefined,
				marks: [],
				interactions: undefined,
				document: emptyDocxDocument()
			})

			cleanups.push(() => {
				reflow.destroy()
				scroller.remove()
			})

			const view = reflow.viewOf(editor.body.session.story.story.index)

			if (view === undefined) throw new Error("no body view")

			return { view, commands: reflow }
		}
	}
]

function cutEvent(): { event: Event; data: Map<string, string> } {
	const data = new Map<string, string>()
	const event = new Event("cut", { bubbles: true, cancelable: true })

	Object.defineProperty(event, "clipboardData", {
		value: {
			clearData: () => data.clear(),
			setData: (type: string, value: string) => data.set(type, value),
			getData: (type: string) => data.get(type) ?? ""
		}
	})

	return { event, data }
}

const text = (value: string): string => `<w:r><w:t xml:space="preserve">${value}</w:t></w:r>`

// Text with something between "Alpha" and "beta" that does not show.
const BESIDE: readonly (readonly [string, string])[] = [
	["a comment's reference alone", '<w:r><w:commentReference w:id="0"/></w:r>'],
	[
		"the end of a comment's range and its reference",
		'<w:commentRangeStart w:id="0"/><w:commentRangeEnd w:id="0"/><w:r><w:commentReference w:id="0"/></w:r>'
	],
	["a bookmark", '<w:bookmarkStart w:id="5" w:name="here"/><w:bookmarkEnd w:id="5"/>']
]

for (const surface of SURFACES) {
	describe(`Backspace and Delete in ${surface.name}`, () => {
		it("leave what does not show beside the caret and act on the text past it", async () => {
			for (const [name, between] of BESIDE) {
				for (const key of ["Backspace", "Delete"]) {
					const { editor, pkg, context } = await pagedEditor(
						buildDocx({
							body: `<w:p>${text("Alpha")}${between}${text("beta")}</w:p>`,
							comments: '<w:comment w:id="0" w:author="Bo"><w:p><w:r><w:t>Note</w:t></w:r></w:p></w:comment>'
						})
					)
					const { view } = surface.open(editor)
					const session = editor.body.session
					const before = session.state.doc
					const first = 6
					const last = before.child(0).nodeSize - 5
					const [from, to] = key === "Backspace" ? [last, first] : [first, last]
					const event = new KeyboardEvent("keydown", {
						key,
						keyCode: key === "Backspace" ? 8 : 46,
						bubbles: true,
						cancelable: true
					})

					session.dispatch(session.state.tr.setSelection(TextSelection.create(before, from)))
					view.dom.dispatchEvent(event)
					// The browser deletes the letter there.
					expect(event.defaultPrevented, `${name} ${key}`).toBe(false)
					expect(session.state.selection.head, `${name} ${key}`).toBe(to)
					expect(session.state.doc.eq(before), `${name} ${key}`).toBe(true)

					// A view that takes out the node beside the caret all the same leaves it standing.
					session.dispatch(
						key === "Backspace" ? session.state.tr.delete(last - 1, last) : session.state.tr.delete(first, first + 1)
					)
					expect(session.state.doc.textContent, `${name} ${key}`).toBe("Alphabeta")
					expect(docxComments(editor).threads(), `${name} ${key}`).toHaveLength(name === "a bookmark" ? 0 : 1)

					const saved = new TextDecoder().decode(
						unzipSync((await saveDocx({ pkg, context, sessions: editor.sessions })).bytes as Uint8Array)["word/document.xml"]
					)

					expect(saved, `${name} ${key}`).toContain(name === "a bookmark" ? "<w:bookmarkStart " : "<w:commentReference ")
				}
			}
		})

		it("keep the caret where a protected document can be typed in", async () => {
			const open = '<w:permStart w:id="3" w:edGrp="everyone"/>'
			const close = '<w:permEnd w:id="3"/>'
			const mark = '<w:bookmarkStart w:id="5" w:name="here"/><w:bookmarkEnd w:id="5"/>'
			const control = `${mark}<w:sdt><w:sdtPr><w:text/></w:sdtPr><w:sdtContent>${text("Ann")}</w:sdtContent></w:sdt>${mark}`
			const cases: readonly (readonly [string, string, number, number])[] = [
				["readOnly", `${open}${text("Ann")}${close}${mark}`, 1, 4],
				["readOnly", `${open}${close}${mark}`, 1, 1],
				["forms", `${open}${text("Ann")}${close}${mark}`, 1, 4],
				["forms", `${open}${close}${mark}`, 1, 1],
				["forms", control, 2, 5]
			]

			for (const [mode, inner, first, last] of cases) {
				for (const key of ["Backspace", "Delete"]) {
					const { editor } = await pagedEditor(
						buildDocx({
							body: `<w:p>${text("Name: ")}${inner}${text(" tail")}</w:p>`,
							settings: `<w:documentProtection w:edit="${mode}" w:enforcement="1"/>`
						})
					)
					const { view } = surface.open(editor)
					const session = editor.body.session
					const caret = 7 + (key === "Backspace" ? first : last)
					const label = `${mode} ${inner} ${key}`

					session.dispatch(session.state.tr.setSelection(TextSelection.create(session.state.doc, caret)))
					view.dom.dispatchEvent(
						new KeyboardEvent("keydown", { key, keyCode: key === "Backspace" ? 8 : 46, bubbles: true, cancelable: true })
					)
					expect(session.dispatch(session.state.tr.insertText("x")), label).toBe(true)
					expect(session.state.doc.textContent, label).toBe(
						`Name: ${last === first ? "x" : key === "Backspace" ? "xAnn" : "Annx"} tail`
					)
				}
			}
		})

		it("join paragraphs past a marker at their edge", async () => {
			const { editor } = await pagedEditor(
				buildDocx({
					body: `${p("One")}<w:p><w:bookmarkStart w:id="5" w:name="here"/><w:bookmarkEnd w:id="5"/>${text("Two")}</w:p>`
				})
			)
			const { view } = surface.open(editor)
			const session = editor.body.session

			session.dispatch(session.state.tr.setSelection(TextSelection.create(session.state.doc, 8)))
			view.dom.dispatchEvent(new KeyboardEvent("keydown", { key: "Backspace", keyCode: 8, bubbles: true, cancelable: true }))
			expect(session.state.doc.childCount).toBe(1)
			expect(session.state.doc.textContent).toBe("OneTwo")
		})
	})

	describe(`A cut in ${surface.name}`, () => {
		it("writes the selection, deletes it as a cut and scrolls it into view", async () => {
			const { editor } = await pagedEditor(DOC)
			const { view } = surface.open(editor)
			const session = editor.body.session
			const dispatched: Transaction[] = []
			const dispatch = session.dispatch.bind(session)

			vi.spyOn(session, "dispatch").mockImplementation(tr => {
				dispatched.push(tr)

				return dispatch(tr)
			})
			session.dispatch(session.state.tr.setSelection(TextSelection.create(session.state.doc, 1, 7)))

			const { event, data } = cutEvent()

			view.dom.dispatchEvent(event)

			expect(data.get("text/plain")).toBe("Alpha ")
			expect(session.state.doc.child(0).textContent).toBe("beta gamma")

			const cut = dispatched.find(tr => tr.getMeta("uiEvent") === "cut")

			expect(cut?.scrolledIntoView).toBe(true)
		})
	})

	describe(`The app's Cut in ${surface.name}`, () => {
		it("is recorded as a move with the paste that follows it, while changes are tracked", async () => {
			const { editor, context } = await pagedEditor(DOC)

			context.identity.author = "Ann"
			context.review.tracking = true

			const { commands } = surface.open(editor)
			const session = editor.body.session

			session.dispatch(session.state.tr.setSelection(TextSelection.create(session.state.doc, 7, 11)))

			const content = commands.clipboardContent()

			if (content === undefined) throw new Error("nothing copied")

			expect(commands.deleteSelection()).toBe(true)
			session.dispatch(session.state.tr.setSelection(TextSelection.atEnd(session.state.doc)))
			expect(commands.paste(content)).toBe(true)

			const revised: string[] = []

			session.state.doc.descendants(node => {
				for (const mark of node.marks) if (REVISIONS.has(mark.type)) revised.push(`${mark.type.name}:${node.text ?? ""}`)
			})
			expect(revised).toEqual(["move_from:beta", "move_to:beta"])
		})
	})

	describe(`Focus in ${surface.name}, read-only`, () => {
		// A view that is not editable takes keys and copies only with focus and the document's selection in it.
		const open = async (): Promise<{ readonly view: EditorView; readonly commands: Commands }> => {
			const { editor } = await pagedEditor(LONG)
			const opened = surface.open(editor, true)

			document.getSelection()?.removeAllRanges()

			return opened
		}
		const selectionIn = (view: EditorView): boolean => view.dom.contains(document.getSelection()?.anchorNode ?? null)

		it("goes to the view with its selection", async () => {
			const { view, commands } = await open()

			commands.focus()
			expect(view.dom.tabIndex).toBe(0)
			expect(document.activeElement).toBe(view.dom)
			expect(selectionIn(view)).toBe(true)
		})

		it("reached by Tab, has the selection in the view once all is selected", async () => {
			const { view, commands } = await open()

			view.dom.focus()
			expect(selectionIn(view)).toBe(false)
			commands.selectAll()
			expect(selectionIn(view)).toBe(true)
		})
	})

	describe(`Select All in ${surface.name}`, () => {
		for (const readOnly of [false, true]) {
			it(`takes the A key on layouts without Latin letters${readOnly ? ", read-only" : ""}`, async () => {
				const { editor } = await pagedEditor(LONG)
				const { view } = surface.open(editor, readOnly)
				const session = editor.body.session
				const press = (init: KeyboardEventInit): boolean =>
					!view.dom.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ctrlKey: true, ...init }))
				const selected = (): readonly number[] => [session.state.selection.from, session.state.selection.to]
				const caret = session.state.doc.content.size - 10
				const all = [0, session.state.doc.content.size]

				for (const [key, code, taken] of [
					["ф", "KeyA", true],
					["α", "KeyA", true],
					// AZERTY: A is on the Q key, and the A key types q.
					["a", "KeyQ", true],
					["q", "KeyA", false],
					// One-handed Dvorak: the A key types - or 7.
					["-", "KeyA", false],
					["7", "KeyA", false],
					["ф", "KeyF", false]
				] as const) {
					session.dispatch(session.state.tr.setSelection(TextSelection.create(session.state.doc, caret)))
					expect([key, code, press({ key, code })]).toEqual([key, code, taken])
					expect(selected()).toEqual(taken ? all : [caret, caret])
				}
			})
		}
	})
}
