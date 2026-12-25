// @vitest-environment happy-dom
import { unzipSync } from "fflate"
import { TextSelection, type Transaction } from "prosemirror-state"
import type { EditorView } from "prosemirror-view"
import { afterEach, describe, expect, it, vi } from "vitest"
import type { PagedEditor } from "@filen/office/core/docx/paged"
import { saveDocx } from "@filen/office/core/docx/write"
import { EditSink } from "@filen/office/react/docx/editor"
import { docxComments } from "../core/docx/review/comments"
import { ReflowView } from "../react/docx/reflow/view"
import { buildDocx, p } from "./docxSynthetic"
import { emptyDocxDocument } from "./docxDocumentStubs.dom"
import { pagedEditor } from "./pagedDomFixtures"

// The pages' input view and Mobile view share one input pipeline (edit/storyInput): a cut event behaves alike.

const DOC = buildDocx({ body: p("Alpha beta gamma") + p("Second paragraph") })

const cleanups: (() => void)[] = []

afterEach(() => {
	for (const cleanup of cleanups.splice(0)) cleanup()
})

const SURFACES: readonly { readonly name: string; open(editor: PagedEditor): EditorView }[] = [
	{
		name: "the pages' input view",
		open(editor) {
			const host = document.createElement("div")

			document.body.appendChild(host)

			const sink = new EditSink(editor, host, { label: "Document", caretClientRect: () => undefined })

			cleanups.push(() => {
				sink.destroy()
				host.remove()
			})

			return sink.view
		}
	},
	{
		name: "Mobile view",
		open(editor) {
			const scroller = document.createElement("div")

			document.body.appendChild(scroller)

			const reflow = new ReflowView(editor, scroller, {
				label: "Document",
				readOnly: false,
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

			return view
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
					const view = surface.open(editor)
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
					const view = surface.open(editor)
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
			const view = surface.open(editor)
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
			const view = surface.open(editor)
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
}
