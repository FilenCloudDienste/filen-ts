import { existsSync, readFileSync } from "node:fs"
import type { Node } from "prosemirror-model"
import { describe, expect, it } from "vitest"
import { AllSelection, NodeSelection, type Selection, TextSelection } from "prosemirror-state"
import { DocxEditorSession, docxSchema, openDocxEditContext, setDocumentProtection } from "@filen/office/core/docx/edit"
import { buildDocxModel, openDocxPackage } from "@filen/office/core/docx"
import { saveDocx } from "@filen/office/core/docx/write"
import { bytesSource } from "@filen/office/core/opc"
import {
	MACRO_DOCX_READ_CHARS,
	type MacroReply,
	type MacroSandboxMessage,
	macroReplyBytes
} from "@filen/office/core/macros/bridge/protocol"
import { MacroDocxBridge, type MacroDocxAnswer, type MacroDocxRefusalKind } from "@filen/office/dom/docx/macroBridge"
import { resolveChanges, storyReviewIndex } from "../core/docx/review/accept"
import { CORPUS_DIR, corpusFiles } from "./corpusDir"
import { openSpec } from "./docxEditFixtures"
import { p, type SyntheticDocx } from "./docxSynthetic"
import { FakeDocxHost, wordHarness } from "./macros/fixtures/fakeDocxHost"

// The page side of Word macro runs: the text projection of the main story, one transaction per run committed as
// one undo step, and the gates every write passes first.

const marks = docxSchema.marks
const run = (text: string, rPr = ""): string =>
	`<w:r>${rPr === "" ? "" : `<w:rPr>${rPr}</w:rPr>`}<w:t xml:space="preserve">${text}</w:t></w:r>`
const cell = (text: string): string => `<w:tc><w:tcPr><w:tcW w:w="2000" w:type="dxa"/></w:tcPr>${p(text)}</w:tc>`
const TABLE = `<w:tbl><w:tblPr/><w:tblGrid><w:gridCol w:w="2000"/><w:gridCol w:w="2000"/></w:tblGrid><w:tr>${cell("A1")}${cell("B1")}</w:tr></w:tbl>`
const protection = (edit: string): string => `<w:documentProtection w:edit="${edit}" w:enforcement="1"/>`

function ok<T extends object>(answer: MacroDocxAnswer<T>): T {
	if ("refused" in answer) throw new Error(`refused: ${answer.refused}`)

	return answer
}

function refused<T extends object>(answer: MacroDocxAnswer<T>): MacroDocxRefusalKind {
	if (!("refused" in answer)) throw new Error("not refused")

	return answer.refused
}

// The whole story as the projection reads it, in reads of at most MACRO_DOCX_READ_CHARS.
function storyText(bridge: MacroDocxBridge, length: number): string {
	const chunks: string[] = []

	for (let from = 0; from < length; from += MACRO_DOCX_READ_CHARS)
		chunks.push(ok(bridge.read({ from, to: Math.min(length, from + MACRO_DOCX_READ_CHARS) })).text)

	return chunks.join("")
}

// The story of the session's document as it is now.
function storyOf(session: DocxEditorSession): string {
	const bridge = new MacroDocxBridge(session)
	const text = storyText(bridge, bridge.begin())

	bridge.abandon()

	return text
}

async function opened(spec: SyntheticDocx, author?: string): Promise<{ session: DocxEditorSession; bridge: MacroDocxBridge }> {
	const { context } = await openSpec(spec)

	if (author !== undefined) context.identity.author = author

	const session = new DocxEditorSession(context, { proof: null })

	return { session, bridge: new MacroDocxBridge(session) }
}

function textWith(doc: Node, type: string): string {
	let out = ""

	doc.descendants(node => {
		if (node.isText && node.marks.some(mark => mark.type.name === type)) out += node.text ?? ""

		return true
	})

	return out
}

describe("docx macro bridge: text projection", () => {
	it("projects paragraph marks, tabs, breaks and objects, and gives markers no character", async () => {
		const { bridge } = await opened({
			body:
				`<w:p><w:bookmarkStart w:id="1" w:name="b"/>${run("Hello")}<w:bookmarkEnd w:id="1"/><w:proofErr w:type="spellStart"/>${run(" world")}<w:proofErr w:type="spellEnd"/></w:p>` +
				`<w:p>${run("a")}<w:r><w:tab/></w:r>${run("b")}<w:r><w:br/></w:r>${run("c")}<w:r><w:br w:type="page"/></w:r></w:p>` +
				p("End")
		})
		const length = bridge.begin()
		const read = ok(bridge.read({ from: 0, to: length }))

		expect(read.text).toBe("Hello world\ra\tb\vc\f\rEnd\r")
		expect(read.length).toBe(length)
		expect([...read.paragraphs]).toEqual([0, 12, 19])
		expect(ok(bridge.read({ from: 12, to: 12 })).paragraphs).toEqual(Uint32Array.from([12]))
		expect(ok(bridge.read({ from: 3, to: 14 })).text).toBe("lo world\ra\t")
		expect(refused(bridge.read({ from: 0, to: length + 1 }))).toBe("outside")
	})

	it("projects table cells' paragraphs in document order and refuses edits across them", async () => {
		const { bridge } = await opened({ body: p("Before") + TABLE + p("After") })
		const length = bridge.begin()

		expect(storyText(bridge, length)).toBe("Before\rA1\rB1\rAfter\r")
		expect(refused(bridge.replace({ from: 8, to: 11, text: "x" }))).toBe("structure")
		expect(refused(bridge.replace({ from: 4, to: 8, text: "x" }))).toBe("structure")
		ok(bridge.replace({ from: 7, to: 9, text: "Z9" }))
		expect(storyText(bridge, length)).toBe("Before\rZ9\rB1\rAfter\r")
	})

	it("keeps markers at the edges of a replaced range", async () => {
		const { bridge, session } = await opened({
			body: `<w:p>${run("one ")}<w:bookmarkStart w:id="1" w:name="mark"/>${run("two")}<w:bookmarkEnd w:id="1"/>${run(" three")}</w:p>`
		})
		const length = bridge.begin()

		ok(bridge.replace({ from: 4, to: 7, text: "2" }))
		expect(storyText(bridge, length - 2)).toBe("one 2 three\r")
		expect(bridge.end()).toBe("committed")

		const kinds: string[] = []

		session.state.doc.descendants(node => {
			if (node.type === docxSchema.nodes.marker) kinds.push(node.attrs["kind"] as string)

			return true
		})

		expect(kinds).toEqual(["bookmarkStart", "bookmarkEnd"])
	})
})

describe("docx macro bridge: the editor's selection", () => {
	// The story position the bridge gives for a caret at each position the document has inside a paragraph.
	it("is the inverse of the projection for every caret", async () => {
		const { session, bridge } = await opened({
			body:
				`<w:p><w:bookmarkStart w:id="1" w:name="b"/>${run("Hello")}<w:bookmarkEnd w:id="1"/><w:proofErr w:type="spellStart"/>${run(" world")}<w:proofErr w:type="spellEnd"/></w:p>` +
				`<w:p>${run("a")}<w:r><w:tab/></w:r>${run("b")}</w:p>` +
				TABLE +
				p("End")
		})
		const { doc } = session.state
		const texts: (readonly [number, string])[] = []

		doc.descendants((node, pos) => {
			if (!node.isTextblock) return true

			for (let at = 0; at <= node.content.size; at++) {
				session.dispatch(session.state.tr.setSelection(TextSelection.create(session.state.doc, pos + 1 + at)))

				const length = bridge.begin()
				const { from, to } = bridge.selection()

				expect(to).toBe(from)
				texts.push([from, `${storyText(bridge, length).slice(0, from)}|`])
			}

			return false
		})

		const story = "Hello world\ra\tb\rA1\rB1\rEnd\r"
		const seen = [...new Set(texts.map(([from]) => from))]

		expect(texts.every(([from, text]) => text === `${story.slice(0, from)}|`)).toBe(true)
		expect(seen).toEqual(Array.from({ length: story.length }, (_, k) => k))
	})

	it("covers selected text, nodes and the whole document, and never puts a caret past the final mark", async () => {
		const { session, bridge } = await opened({
			body: `<w:p>${run("one ")}<w:bookmarkStart w:id="1" w:name="m"/>${run("two")}<w:bookmarkEnd w:id="1"/></w:p>${TABLE}${p("End")}`
		})
		const select = (make: (doc: Node) => Selection): readonly [number, string] => {
			session.dispatch(session.state.tr.setSelection(make(session.state.doc)))

			const length = bridge.begin()
			const { from, to } = bridge.selection()

			return [from, storyText(bridge, length).slice(from, to)]
		}
		const size = session.state.doc.content.size
		const table = session.state.doc.child(0).nodeSize

		// "one " and "two" with the bookmark between them, picked backward.
		expect(select(doc => TextSelection.create(doc, 9, 3))).toEqual([2, "e two"])
		expect(select(doc => NodeSelection.create(doc, table))).toEqual([8, "A1\rB1\r"])
		expect(select(doc => new AllSelection(doc))).toEqual([0, "one two\rA1\rB1\rEnd\r"])
		expect(select(doc => TextSelection.create(doc, size - 1))).toEqual([17, ""])
	})
})

describe("docx macro bridge: one transaction per run", () => {
	it("reads its own edits, leaves the session alone until the end, and commits one undo step", async () => {
		const { session, bridge } = await opened({ body: p("Hello world") + p("Second paragraph") })
		const before = session.state.doc
		let length = bridge.begin()

		ok(bridge.replace({ from: 6, to: 11, text: "there" }))
		ok(bridge.replace({ from: 0, to: 0, text: "Oh\r" }))
		length += 3
		ok(bridge.replace({ from: length - 1, to: length - 1, text: "!" }))
		length += 1
		ok(bridge.format({ from: 3, to: 8, run: { bold: true } }))
		expect(storyText(bridge, length)).toBe("Oh\rHello there\rSecond paragraph!\r")
		expect(session.state.doc).toBe(before)
		expect(bridge.changed).toBe(true)
		expect(bridge.end()).toBe("committed")
		expect(storyOf(session)).toBe("Oh\rHello there\rSecond paragraph!\r")
		expect(textWith(session.state.doc, "bold")).toBe("Hello")

		// One undo takes the whole run back.
		expect(session.execute({ type: "history.undo" })).toBe(true)
		expect(session.state.doc.eq(before)).toBe(true)
	})

	it("joins and splits paragraphs with paragraph marks and keeps the projection in step", async () => {
		const { session, bridge } = await opened({ body: p("One") + p("Two") + p("Three") + p("Four") })
		let length = bridge.begin()

		// "One\rTwo\rThree\rFour\r": the marks after One and Two go.
		ok(bridge.replace({ from: 3, to: 8, text: "+" }))
		length -= 4
		expect(storyText(bridge, length)).toBe("One+Three\rFour\r")
		ok(bridge.replace({ from: 4, to: 9, text: "3\r3b\r3c" }))
		length += 2
		expect(storyText(bridge, length)).toBe("One+3\r3b\r3c\rFour\r")
		expect([...ok(bridge.read({ from: 0, to: length })).paragraphs]).toEqual([0, 6, 9, 12])
		expect(ok(bridge.find({ from: 0, to: length, text: "four", matchCase: false, wholeWord: false, limit: 5 })).matches).toEqual(
			Uint32Array.from([12, 16])
		)
		expect(bridge.end()).toBe("committed")
		expect(storyOf(session)).toBe("One+3\r3b\r3c\rFour\r")
	})

	it("never changes the final paragraph mark", async () => {
		const { bridge } = await opened({ body: p("Only") })
		const length = bridge.begin()

		expect(refused(bridge.replace({ from: 0, to: length, text: "x" }))).toBe("finalMark")
		ok(bridge.replace({ from: 0, to: length - 1, text: "" }))
		expect(storyText(bridge, 1)).toBe("\r")
	})

	it("writes text in the formatting where it goes, without its hyperlink", async () => {
		const { session, bridge } = await opened({
			body: `<w:p><w:hyperlink w:anchor="target">${run("linked", "<w:b/>")}</w:hyperlink>${run(" plain")}</w:p>`
		})

		bridge.begin()
		ok(bridge.replace({ from: 2, to: 2, text: "NEW" }))
		expect(bridge.end()).toBe("committed")
		expect(storyOf(session)).toBe("liNEWnked plain\r")
		expect(textWith(session.state.doc, "link")).toBe("linked")
		expect(textWith(session.state.doc, "bold")).toBe("liNEWnked")
	})

	it("refuses text a document cannot hold", async () => {
		const { bridge } = await opened({ body: p("Text") })

		bridge.begin()
		expect(refused(bridge.replace({ from: 0, to: 0, text: "a\u0001b" }))).toBe("badText")
		expect(refused(bridge.replace({ from: 0, to: 0, text: "\ud800" }))).toBe("badText")
		expect(refused(bridge.replace({ from: 0, to: 0, text: "a\nb" }))).toBe("badText")
		expect(bridge.changed).toBe(false)
		expect(bridge.end()).toBe("unchanged")
	})

	it("answers nothing outside a run", async () => {
		const { bridge } = await opened({ body: p("Text") })

		expect(refused(bridge.read({ from: 0, to: 0 }))).toBe("notRunning")
		expect(refused(bridge.replace({ from: 0, to: 0, text: "x" }))).toBe("notRunning")
		expect(bridge.end()).toBe("unchanged")
	})

	it("drops an abandoned run", async () => {
		const { session, bridge } = await opened({ body: p("Text") })
		const before = session.state.doc

		bridge.begin()
		ok(bridge.replace({ from: 0, to: 4, text: "Gone" }))
		bridge.abandon()
		expect(session.state.doc).toBe(before)
		expect(bridge.running).toBe(false)
	})

	it("keeps what the user typed during the run, the run's steps rebased over it", async () => {
		const { session, bridge } = await opened({ body: p("First") + p("Second") })

		bridge.begin()
		ok(bridge.replace({ from: 6, to: 12, text: "2nd" }))
		expect(session.dispatch(session.state.tr.insertText("My ", 1))).toBe(true)
		expect(bridge.end()).toBe("committed")
		expect(storyOf(session)).toBe("My First\r2nd\r")
	})

	it("refuses the whole run when one of its steps no longer applies after the user's edits", async () => {
		const { session, bridge } = await opened({ body: p("First") + p("Second") + p("Third") })

		bridge.begin()
		ok(bridge.replace({ from: 0, to: 5, text: "1st" }))
		ok(bridge.replace({ from: 6, to: 9, text: "x" }))

		// The user deletes the text the run's second replace changed.
		const second = session.state.doc.child(1)
		const start = session.state.doc.child(0).nodeSize + 1

		expect(session.dispatch(session.state.tr.delete(start - 1, start + second.nodeSize - 1))).toBe(true)

		const after = session.state.doc

		expect(bridge.end()).toBe("refused")
		expect(session.state.doc).toBe(after)
		expect(storyOf(session)).toBe("First\rThird\r")
	})

	it("keeps the selection the user made during the run", async () => {
		const { session, bridge } = await opened({ body: p("First") + p("Second") })

		bridge.begin()
		ok(bridge.replace({ from: 0, to: 0, text: "My " }))
		// Selection only: no document change during the run.
		expect(session.dispatch(session.state.tr.setSelection(TextSelection.create(session.state.doc, 10)))).toBe(true)
		expect(bridge.end()).toBe("committed")
		expect(session.state.selection.head).toBe(13)

		// The same with a document change during the run.
		bridge.begin()
		ok(bridge.replace({ from: 0, to: 0, text: "A " }))
		expect(session.dispatch(session.state.tr.insertText("!", session.state.doc.child(0).nodeSize + 1))).toBe(true)
		expect(session.dispatch(session.state.tr.setSelection(TextSelection.create(session.state.doc, 4)))).toBe(true)
		expect(bridge.end()).toBe("committed")
		expect(session.state.selection.head).toBe(6)
		expect(storyOf(session)).toBe("A My First\r!Second\r")
	})

	it("tells refusal listeners nothing when the session refuses a run, and reports it refused", async () => {
		const { session, bridge } = await opened({ body: p("Text") })
		const reasons: string[] = []

		session.onRefused(reason => reasons.push(reason))
		bridge.begin()
		ok(bridge.replace({ from: 0, to: 4, text: "Edit" }))
		expect(setDocumentProtection(session.context, [session], { edit: "readOnly", formatting: false })).toBe(true)
		expect(bridge.end()).toBe("refused")
		expect(storyOf(session)).toBe("Text\r")
		expect(reasons).toEqual([])
	})

	it("can only be made on the main story", async () => {
		const { context } = await openSpec({
			body: `<w:p>${run("Body")}<w:r><w:footnoteReference w:id="1"/></w:r></w:p>`,
			footnotes: `<w:footnote w:id="1">${p("Note")}</w:footnote>`
		})
		const note = context.model.stories.find(story => story?.kind === "footnote")

		if (note === undefined) throw new Error("no footnote")

		expect(() => new MacroDocxBridge(new DocxEditorSession(context, { proof: null, story: note }))).toThrow(/main story/)
	})

	it("takes back only its own run with undoRun", async () => {
		const { session, bridge } = await opened({ body: p("Text") })
		const before = session.state.doc

		bridge.begin()
		ok(bridge.replace({ from: 0, to: 4, text: "Macro" }))
		expect(bridge.end()).toBe("committed")
		expect(bridge.undoRun()).toBe(true)
		expect(session.state.doc.eq(before)).toBe(true)

		bridge.begin()
		ok(bridge.replace({ from: 0, to: 4, text: "Macro" }))
		expect(bridge.end()).toBe("committed")
		session.dispatch(session.state.tr.insertText("x", 1))
		expect(bridge.undoRun()).toBe(false)
		expect(storyOf(session)).toBe("xMacro\r")
	})

	// A run on a document the user edited before it, committed.
	async function committed(): Promise<{ session: DocxEditorSession; bridge: MacroDocxBridge }> {
		const { session, bridge } = await opened({ body: p("Text") })

		session.dispatch(session.state.tr.insertText("My ", 1))
		bridge.begin()
		ok(bridge.replace({ from: 3, to: 7, text: "Macro" }))
		expect(bridge.end()).toBe("committed")
		expect(storyOf(session)).toBe("My Macro\r")

		return { session, bridge }
	}

	it("answers undoRun without a second undo once an ordinary undo took the run back", async () => {
		const { session, bridge } = await committed()

		expect(session.execute({ type: "history.undo" })).toBe(true)

		const undone = session.state.doc

		expect(bridge.undoRun()).toBe(true)
		expect(session.state.doc).toBe(undone)
		expect(storyOf(session)).toBe("My Text\r")
		// Only once.
		expect(bridge.undoRun()).toBe(false)
	})

	it("refuses undoRun after an edit made since the run was undone, also one making the run's document again", async () => {
		const { session, bridge } = await committed()

		session.execute({ type: "history.undo" })
		session.dispatch(session.state.tr.insertText("x", 1))
		expect(bridge.undoRun()).toBe(false)
		expect(storyOf(session)).toBe("xMy Text\r")

		const typed = await committed()
		const after = typed.session.state.doc

		typed.session.execute({ type: "history.undo" })
		typed.session.dispatch(typed.session.state.tr.insertText("Macro", 4, 8))
		expect(typed.session.state.doc.eq(after)).toBe(true)
		expect(typed.bridge.undoRun()).toBe(false)
		expect(storyOf(typed.session)).toBe("My Macro\r")
	})

	it("takes back a run an undo and a redo put on top again, a refused attempt in between", async () => {
		const { session, bridge } = await committed()

		session.execute({ type: "history.undo" })
		session.execute({ type: "history.undo" })
		expect(storyOf(session)).toBe("Text\r")
		expect(bridge.undoRun()).toBe(false)

		session.execute({ type: "history.redo" })
		session.execute({ type: "history.redo" })
		expect(storyOf(session)).toBe("My Macro\r")
		expect(bridge.undoRun()).toBe(true)
		expect(storyOf(session)).toBe("My Text\r")
		expect(bridge.undoRun()).toBe(false)
	})

	it("counts what the user typed during the run as there before it", async () => {
		const { session, bridge } = await opened({ body: p("Text") })

		bridge.begin()
		ok(bridge.replace({ from: 0, to: 4, text: "Macro" }))
		session.dispatch(session.state.tr.insertText("My ", 1))
		expect(bridge.end()).toBe("committed")
		session.execute({ type: "history.undo" })

		const undone = storyOf(session)

		expect(undone).toContain("My ")
		expect(bridge.undoRun()).toBe(true)
		expect(storyOf(session)).toBe(undone)
	})

	it("rolls back a run too large to undo as one step", async () => {
		const { session, bridge } = await opened({ body: Array.from({ length: 2000 }, (_, k) => p(`Paragraph ${String(k)}`)).join("") })
		const before = session.state.doc

		bridge.begin()

		let refusal: MacroDocxRefusalKind | undefined

		for (let k = 0; k < 5000 && refusal === undefined; k++) {
			const answer = bridge.replace({ from: 0, to: 1, text: "Q" })

			if ("refused" in answer) refusal = answer.refused
		}

		expect(refusal).toBe("tooLarge")
		expect(bridge.overflowed).toBe(true)
		expect(refused(bridge.replace({ from: 0, to: 1, text: "Q" }))).toBe("tooLarge")
		expect(bridge.end()).toBe("tooLarge")
		expect(session.state.doc).toBe(before)
	})
})

// The steps of each transaction dispatched to the session after this call (the invariants' own included).
function dispatchedSteps(session: DocxEditorSession): number[] {
	const steps: number[] = []

	session.onApplied(transactions => {
		for (const tr of transactions) if (tr.docChanged) steps.push(tr.steps.length)
	})

	return steps
}

const paragraphsOf = (doc: Node): Node[] => {
	const out: Node[] = []

	doc.descendants(node => {
		if (node.type === docxSchema.nodes.paragraph) out.push(node)

		return !node.isTextblock
	})

	return out
}

const sourceOf = (node: Node | null | undefined, type = marks.run): unknown => type.isInSet(node?.marks ?? [])?.attrs["src"]

describe("docx macro bridge: text of several paragraphs", () => {
	it("goes in as one step, its new paragraphs without a source and the last with the end's properties", async () => {
		const jc = (align: string, content: string): string => `<w:p><w:pPr><w:jc w:val="${align}"/></w:pPr>${content}</w:p>`
		const { session, bridge } = await opened({
			body: jc("right", run("First", "<w:b/>")) + jc("center", run("Second", "<w:i/>")) + p("Third")
		})
		const before = session.state.doc
		const [first, second] = paragraphsOf(before)
		const steps = dispatchedSteps(session)

		bridge.begin()
		// From inside "First" to inside "Second".
		ok(bridge.replace({ from: 2, to: 9, text: "a\rb\tc\r\rd" }))
		expect(storyText(bridge, 20)).toBe("Fia\rb\tc\r\rdond\rThird\r")
		expect(bridge.end()).toBe("committed")
		expect(steps).toEqual([1])

		const now = paragraphsOf(session.state.doc)

		expect(now.map(node => node.textContent)).toEqual(["Fia", "bc", "", "dond", "Third"])
		expect(now.map(node => node.attrs["align"])).toEqual(["right", "right", "right", "center", null])
		// Every other attribute of a new paragraph is the first one's.
		expect(now[1]?.attrs).toEqual({ ...first?.attrs, src: -1 })
		expect(now[2]?.attrs).toEqual({ ...first?.attrs, src: -1 })
		expect(now[0]?.attrs).toEqual(first?.attrs)
		expect(now[3]?.attrs).toEqual(second?.attrs)
		expect(textWith(session.state.doc, "bold")).toBe("Fiabcd")
		expect(textWith(session.state.doc, "italic")).toBe("ond")

		const source = sourceOf(first?.firstChild)

		expect(source).toBeGreaterThanOrEqual(0)
		expect(now[1]?.children.map(node => sourceOf(node))).toEqual([-1, -1, -1])
		expect(now[3]?.children.map(node => sourceOf(node))).toEqual([source, sourceOf(second?.firstChild)])
		expect(session.execute({ type: "history.undo" })).toBe(true)
		expect(session.state.doc.eq(before)).toBe(true)
	})

	it("takes thousands of lines at once in one step", async () => {
		const { session, bridge } = await opened({ body: p("x") })
		const before = session.state.doc
		const steps = dispatchedSteps(session)

		bridge.begin()
		ok(bridge.replace({ from: 0, to: 1, text: Array.from({ length: 4000 }, (_, k) => `line ${String(k)}`).join("\r") }))
		expect(bridge.overflowed).toBe(false)
		expect(bridge.end()).toBe("committed")
		// The write; nothing left for the invariants to make new.
		expect(steps).toEqual([1])
		expect(session.state.doc.childCount).toBe(4000)
		expect(session.state.doc.child(3999).textContent).toBe("line 3999")
		expect(bridge.undoRun()).toBe(true)
		expect(session.state.doc.eq(before)).toBe(true)
	})

	it("keeps the open range of a protected document around what it writes over all of it", async () => {
		const { session, bridge } = await opened({
			body: p("Locked") + `<w:p><w:permStart w:id="3" w:edGrp="everyone"/>${run("Open")}<w:permEnd w:id="3"/>${run("shut")}</w:p>`,
			settings: protection("readOnly")
		})
		const length = bridge.begin()

		expect(storyText(bridge, length)).toBe("Locked\rOpenshut\r")
		ok(bridge.replace({ from: 7, to: 11, text: "one\rtwo\rthree" }))
		ok(bridge.replace({ from: 7, to: 10, text: "zero\rone" }))
		ok(bridge.replace({ from: 25, to: 25, text: "\rfour" }))
		expect(storyText(bridge, 35)).toBe("Locked\rzero\rone\rtwo\rthree\rfourshut\r")
		expect(refused(bridge.replace({ from: 31, to: 32, text: "x" }))).toBe("protected")
		expect(refused(bridge.replace({ from: 5, to: 5, text: "x" }))).toBe("protected")
		expect(bridge.end()).toBe("committed")
		expect(storyOf(session)).toBe("Locked\rzero\rone\rtwo\rthree\rfourshut\r")
	})

	it("goes over what the user typed during the run", async () => {
		const { session, bridge } = await opened({ body: p("First") + p("Second") + p("Third") })

		bridge.begin()
		ok(bridge.replace({ from: 3, to: 9, text: "1\r2\r3" }))
		ok(bridge.replace({ from: 6, to: 6, text: "+" }))
		expect(session.dispatch(session.state.tr.insertText("My ", 1))).toBe(true)
		expect(bridge.end()).toBe("committed")
		expect(storyOf(session)).toBe("My Fir1\r2+\r3ond\rThird\r")
	})

	it("leaves a content control its identity once", async () => {
		const { session, bridge } = await opened({
			body: `<w:p>${run("a ")}<w:sdt><w:sdtPr><w:id w:val="9"/></w:sdtPr><w:sdtContent>${run("rich text")}</w:sdtContent></w:sdt>${run(" b")}</w:p>`
		})

		bridge.begin()
		ok(bridge.replace({ from: 7, to: 11, text: "1\r2\r3" }))
		expect(bridge.end()).toBe("committed")

		const held = paragraphsOf(session.state.doc).map(node =>
			node.children.filter(child => marks.content_control.isInSet(child.marks) !== undefined)
		)

		expect(held.map(list => list.map(child => child.text))).toEqual([["rich 1"], ["2"], ["3"]])
		expect(held.filter(list => sourceOf(list[0], marks.content_control) !== -1)).toHaveLength(1)
	})

	it("replaces the one character of a content control inside it", async () => {
		const { session, bridge } = await opened({
			body: `<w:p>${run("a ")}<w:sdt><w:sdtPr><w:id w:val="9"/></w:sdtPr><w:sdtContent>${run("Y")}</w:sdtContent></w:sdt>${run(" b")}</w:p>`
		})

		bridge.begin()
		ok(bridge.replace({ from: 2, to: 3, text: "N" }))
		expect(bridge.end()).toBe("committed")
		expect(storyOf(session)).toBe("a N b\r")
		expect(
			paragraphsOf(session.state.doc)[0]?.children.map(child => [
				child.text,
				marks.content_control.isInSet(child.marks) !== undefined
			])
		).toEqual([
			["a ", false],
			["N", true],
			[" b", false]
		])
	})

	it("records all of it as tracked, with what the run writes into it later", async () => {
		const tracked = async () => {
			const made = await opened({ body: p("Hello world") + p("Next") }, "Ann")

			made.session.context.review.tracking = true
			made.bridge.begin()
			ok(made.bridge.replace({ from: 0, to: 5, text: "one\rtwo\rthree" }))
			ok(made.bridge.replace({ from: 5, to: 6, text: "W\rw" }))
			ok(made.bridge.format({ from: 0, to: 3, run: { bold: true } }))
			ok(made.bridge.replace({ from: 3, to: 3, text: "!" }))
			expect(storyText(made.bridge, 28)).toBe("one!\rtW\rwo\rthree world\rNext\r")
			expect(made.bridge.end()).toBe("committed")
			expect(textWith(made.session.state.doc, "bold")).toBe("one!")
			made.session.context.review.tracking = false

			return made.session
		}
		const resolve = (session: DocxEditorSession, accept: boolean): void => {
			const { tr } = resolveChanges(session, storyReviewIndex(session), { all: true }, accept)

			if (tr === null) throw new Error("no changes")

			expect(session.dispatch(tr)).toBe(true)
		}
		const accepted = await tracked()

		resolve(accepted, true)
		expect(storyOf(accepted)).toBe("one!\rtW\rwo\rthree world\rNext\r")

		const rejected = await tracked()

		resolve(rejected, false)
		expect(storyOf(rejected)).toBe("Hello world\rNext\r")
	})

	it("records lines written before or after lines of the same run", async () => {
		const runs: { readonly name: string; readonly writes: [number, number, string][]; readonly text: string }[] = [
			{
				name: "a title before",
				writes: [
					[0, 10, "a\rb"],
					[0, 0, "Title\r"]
				],
				text: "Title\ra\rb\rgamma\r"
			},
			{
				name: "a blank line before",
				writes: [
					[0, 10, "a\rb"],
					[0, 0, "\r"]
				],
				text: "\ra\rb\rgamma\r"
			},
			{
				name: "within a paragraph",
				writes: [
					[6, 10, "a\rb"],
					[6, 6, "Title\r"]
				],
				text: "alpha Title\ra\rb\rgamma\r"
			},
			{
				name: "one by one before",
				writes: [
					[0, 0, "a\r"],
					[0, 0, "b\r"],
					[0, 0, "c\r"]
				],
				text: "c\rb\ra\ralpha beta\rgamma\r"
			},
			{
				name: "one by one after",
				writes: [
					[16, 16, "\ra"],
					[18, 18, "\rb"],
					[20, 20, "\rc"]
				],
				text: "alpha beta\rgamma\ra\rb\rc\r"
			},
			{
				name: "over the end of its own last line",
				writes: [
					[0, 10, "foo\rbar"],
					[4, 7, "c\rd"]
				],
				text: "foo\rc\rd\rgamma\r"
			}
		]

		for (const { name, writes, text } of runs) {
			for (const accept of [true, false]) {
				const { session, bridge } = await opened({ body: p("alpha beta") + p("gamma") }, "Ann")

				session.context.review.tracking = true
				bridge.begin()

				for (const [from, to, written] of writes) ok(bridge.replace({ from, to, text: written }))

				expect(bridge.end()).toBe("committed")
				session.context.review.tracking = false

				const { tr } = resolveChanges(session, storyReviewIndex(session), { all: true }, accept)

				if (tr === null) throw new Error("no changes")

				expect(session.dispatch(tr)).toBe(true)
				expect(storyOf(session), `${name} ${String(accept)}`).toBe(accept ? text : "alpha beta\rgamma\r")
			}
		}
	})

	it("records a deleted paragraph mark where a later write splits its paragraph", async () => {
		const { session, bridge } = await opened({ body: p("World wide") + p("next") }, "Ann")

		session.context.review.tracking = true
		bridge.begin()
		ok(bridge.replace({ from: 8, to: 14, text: "" }))
		ok(bridge.replace({ from: 6, to: 8, text: "one\rtwo" }))
		expect(storyText(bridge, 15)).toBe("World one\rtwot\r")
		expect(bridge.end()).toBe("committed")
		session.context.review.tracking = false

		const { tr } = resolveChanges(session, storyReviewIndex(session), { all: true }, true)

		if (tr === null) throw new Error("no changes")

		expect(session.dispatch(tr)).toBe(true)
		expect(storyOf(session)).toBe("World one\rtwot\r")
	})
})

describe("docx macro bridge: characters of two code units", () => {
	const EMOJI = "\u{1F600}"

	it("formats the whole character for half of it", async () => {
		const opening = await openSpec({ body: p("x".repeat(50)) + p(`${EMOJI}!`) })
		const session = new DocxEditorSession(opening.context, { proof: null })
		const bridge = new MacroDocxBridge(session)
		const length = bridge.begin()

		// More positions than the session looks up for one transaction, each character sized apart.
		for (let k = 0; k < length - 1; k++) ok(bridge.format({ from: k, to: k + 1, run: { size: 10 + (k % 7) } }))

		expect(storyText(bridge, length)).toBe(`${"x".repeat(50)}\r${EMOJI}!\r`)
		expect(bridge.end()).toBe("committed")

		const last = session.state.doc.child(1)

		expect(last.children.map(node => node.text)).toEqual([EMOJI, "!"])
		// The second half's, which came last.
		expect(marks.size.isInSet(last.firstChild?.marks ?? [])?.attrs["value"]).toBe(2 * (10 + (52 % 7)))

		const { bytes } = await saveDocx({ pkg: opening.pkg, context: opening.context, sessions: [session] })
		const saved = await openDocxPackage(bytesSource(bytes as Uint8Array))

		if (!saved.ok) throw new Error(saved.reason)

		const model = await buildDocxModel(saved.package)
		const again = new DocxEditorSession(await openDocxEditContext(saved.package, model), { proof: null })

		expect(storyOf(again)).toBe(`${"x".repeat(50)}\r${EMOJI}!\r`)
	})

	it("refuses to replace half of one or to write into it, and commits the run's other edits", async () => {
		const { session, bridge } = await opened({ body: p("Hello") + p(`a${EMOJI}b`) })

		bridge.begin()
		ok(bridge.replace({ from: 0, to: 5, text: "Changed" }))
		expect(refused(bridge.replace({ from: 9, to: 10, text: "" }))).toBe("structure")
		expect(refused(bridge.replace({ from: 10, to: 11, text: "x" }))).toBe("structure")
		expect(refused(bridge.replace({ from: 10, to: 10, text: "x" }))).toBe("structure")
		expect(refused(bridge.replace({ from: 3, to: 10, text: "x" }))).toBe("structure")
		// A collapsed range inside one formats nothing.
		ok(bridge.format({ from: 10, to: 10, run: { bold: true } }))
		expect(textWith(session.state.doc, "bold")).toBe("")
		expect(bridge.end()).toBe("committed")
		expect(storyOf(session)).toBe(`Changed\ra${EMOJI}b\r`)

		bridge.begin()
		ok(bridge.replace({ from: 9, to: 11, text: "" }))
		expect(bridge.end()).toBe("committed")
		expect(storyOf(session)).toBe("Changed\rab\r")
	})
})

describe("docx macro bridge: gates", () => {
	it("refuses edits outside the ranges protection opens to everyone", async () => {
		const { session, bridge } = await opened({
			body: p("Locked text") + `<w:p><w:permStart w:id="3" w:edGrp="everyone"/>${run("Open text")}<w:permEnd w:id="3"/></w:p>`,
			settings: protection("readOnly")
		})

		bridge.begin()
		expect(refused(bridge.replace({ from: 0, to: 6, text: "Free" }))).toBe("protected")
		expect(refused(bridge.format({ from: 0, to: 6, run: { bold: true } }))).toBe("protected")
		ok(bridge.replace({ from: 12, to: 16, text: "Shut" }))
		expect(bridge.end()).toBe("committed")
		expect(storyOf(session)).toBe("Locked text\rShut text\r")
	})

	it("refuses every write to a read-only document", async () => {
		const { context } = await openSpec({ body: p("Text") })
		const bridge = new MacroDocxBridge(new DocxEditorSession(context, { proof: null, readOnly: true }))

		bridge.begin()
		expect(refused(bridge.replace({ from: 0, to: 0, text: "x" }))).toBe("readOnly")
		expect(refused(bridge.format({ from: 0, to: 4, run: { bold: true } }))).toBe("readOnly")
		expect(ok(bridge.read({ from: 0, to: 5 })).text).toBe("Text\r")
	})

	it("records tracked changes as revisions, and needs an author for them", async () => {
		const tracked = await opened({ body: p("Hello world") }, "Ann")

		tracked.session.context.review.tracking = true
		tracked.bridge.begin()
		ok(tracked.bridge.replace({ from: 6, to: 11, text: "there" }))
		expect(tracked.bridge.end()).toBe("committed")
		expect(textWith(tracked.session.state.doc, "deletion")).toBe("world")
		expect(textWith(tracked.session.state.doc, "insertion")).toBe("there")

		const anonymous = await opened({ body: p("Hello world") })

		anonymous.session.context.review.tracking = true
		anonymous.bridge.begin()
		expect(refused(anonymous.bridge.replace({ from: 0, to: 5, text: "Bye" }))).toBe("authorNeeded")
	})

	it("refuses direct formatting under formatting restrictions", async () => {
		const { bridge } = await opened(
			{
				body: p("Text"),
				settings: '<w:documentProtection w:edit="trackedChanges" w:formatting="1" w:enforcement="1"/>'
			},
			"Ann"
		)

		bridge.begin()
		expect(refused(bridge.format({ from: 0, to: 4, run: { bold: true } }))).toBe("formattingRestricted")
		expect(refused(bridge.format({ from: 0, to: 4, paragraph: { alignment: "center" } }))).toBe("formattingRestricted")
	})

	it("refuses locked styles under formatting restrictions and sets unlocked ones", async () => {
		const styles = {
			name: "word/styles.xml",
			contentType: "application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml",
			data:
				'<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">' +
				'<w:latentStyles w:defLockedState="0"><w:lsdException w:name="heading 2" w:locked="1"/></w:latentStyles>' +
				'<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/></w:style>' +
				'<w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/><w:locked/></w:style></w:styles>'
		}
		const { session, bridge } = await opened({
			body: p("Text"),
			settings: '<w:documentProtection w:formatting="1" w:enforcement="1"/>',
			parts: [styles],
			relationships: [{ id: "rIdS", type: "styles", target: "styles.xml" }]
		})

		bridge.begin()
		expect(refused(bridge.format({ from: 0, to: 4, paragraph: { style: "heading 1" } }))).toBe("styleLocked")
		expect(refused(bridge.format({ from: 0, to: 4, paragraph: { style: "heading 2" } }))).toBe("styleLocked")
		ok(bridge.format({ from: 0, to: 4, paragraph: { style: "heading 3" } }))
		expect(bridge.end()).toBe("committed")
		expect(session.state.doc.child(0).attrs["styleId"]).not.toBeNull()
	})

	it("records formatting as a tracked format change in one step", async () => {
		const { session, bridge } = await opened({ body: p("Hello world") }, "Ann")
		const before = session.state.doc

		session.context.review.tracking = true
		bridge.begin()
		ok(bridge.format({ from: 0, to: 5, run: { bold: true, italic: true, size: 13 } }))
		expect(bridge.end()).toBe("committed")
		expect(textWith(session.state.doc, "format_change")).toBe("Hello")
		expect(textWith(session.state.doc, "bold")).toBe("Hello")
		expect(textWith(session.state.doc, "italic")).toBe("Hello")
		expect(session.execute({ type: "history.undo" })).toBe(true)
		expect(session.state.doc.eq(before)).toBe(true)
	})

	it("refuses to replace across a field spanning paragraphs or a section break", async () => {
		const field =
			`<w:p>${run("A")}<w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText xml:space="preserve"> TOC \\o "1-3" </w:instrText></w:r>` +
			`<w:r><w:fldChar w:fldCharType="separate"/></w:r>${run("x")}</w:p><w:p>${run("y")}<w:r><w:fldChar w:fldCharType="end"/></w:r>${run("B")}</w:p>`
		const section = `<w:p><w:pPr><w:sectPr><w:pgSz w:w="12240" w:h="15840"/></w:sectPr></w:pPr>${run("One")}</w:p>`
		const { bridge } = await opened({ body: field + section + p("Two") })
		const length = bridge.begin()
		const text = storyText(bridge, length)

		expect(text).toBe("Ax\ryB\rOne\rTwo\r")
		expect(refused(bridge.replace({ from: 0, to: 2, text: "z" }))).toBe("structure")
		expect(refused(bridge.replace({ from: 3, to: 5, text: "z" }))).toBe("structure")
		expect(refused(bridge.replace({ from: 8, to: 11, text: "z" }))).toBe("structure")
		ok(bridge.replace({ from: 6, to: 8, text: "Uno" }))
		ok(bridge.replace({ from: 1, to: 2, text: "X" }))
	})

	it("refuses to change a content control showing its placeholder", async () => {
		const { bridge } = await opened({
			body: `<w:p><w:sdt><w:sdtPr><w:id w:val="8"/><w:showingPlcHdr/></w:sdtPr><w:sdtContent>${run("Click here")}</w:sdtContent></w:sdt>${run(" after")}</w:p>`
		})

		bridge.begin()
		expect(refused(bridge.replace({ from: 2, to: 4, text: "x" }))).toBe("control")
		expect(refused(bridge.format({ from: 0, to: 5, run: { bold: true } }))).toBe("control")
		ok(bridge.replace({ from: 11, to: 16, text: "later" }))
	})

	it("refuses to change locked content controls and tracked deletions", async () => {
		const locked = `<w:p><w:sdt><w:sdtPr><w:id w:val="7"/><w:lock w:val="sdtContentLocked"/><w:text/></w:sdtPr><w:sdtContent>${run("Fixed")}</w:sdtContent></w:sdt>${run(" free")}</w:p>`
		const deleted = `<w:p>${run("Keep ")}<w:del w:id="1" w:author="Bo" w:date="2026-01-01T00:00:00Z"><w:r><w:delText>gone</w:delText></w:r></w:del></w:p>`
		const { bridge } = await opened({ body: locked + deleted })
		const length = bridge.begin()

		expect(storyText(bridge, length)).toBe("Fixed free\rKeep gone\r")
		expect(refused(bridge.replace({ from: 1, to: 3, text: "x" }))).toBe("control")
		expect(refused(bridge.format({ from: 0, to: 5, run: { italic: true } }))).toBe("control")
		expect(refused(bridge.replace({ from: 16, to: 19, text: "x" }))).toBe("deleted")
		ok(bridge.replace({ from: 6, to: 10, text: "open" }))
	})

	it("sets paragraph alignment and built-in styles on the paragraphs a range holds", async () => {
		const { session, bridge } = await opened({ body: p("One") + p("Two") + p("Three") })

		bridge.begin()
		ok(bridge.format({ from: 0, to: 4, paragraph: { alignment: "center" } }))
		ok(bridge.format({ from: 9, to: 9, paragraph: { style: "heading 1" } }))
		expect(refused(bridge.format({ from: 0, to: 1, paragraph: { style: "fancy" } }))).toBe("styleUnknown")
		ok(bridge.format({ from: 4, to: 7, run: { size: 14.5, font: "Arial", color: 0xff0000, underline: true, italic: true } }))
		expect(refused(bridge.format({ from: 4, to: 7, run: { font: "x".repeat(32) } }))).toBe("fontName")
		expect(bridge.end()).toBe("committed")

		const paragraphs: Node[] = []

		session.state.doc.forEach(node => paragraphs.push(node))
		expect(paragraphs.map(node => node.attrs["align"])).toEqual(["center", null, null])
		expect(paragraphs[2]?.attrs["styleId"]).not.toBeNull()
		expect(paragraphs[1]?.attrs["styleId"]).toBeNull()

		const two = paragraphs[1]?.firstChild

		expect(marks.size.isInSet(two?.marks ?? [])?.attrs["value"]).toBe(29)
		expect(marks.font.isInSet(two?.marks ?? [])?.attrs["ascii"]).toBe("Arial")
		expect(marks.color.isInSet(two?.marks ?? [])?.attrs["value"]).toBe("FF0000")
		expect(marks.underline.isInSet(two?.marks ?? [])?.attrs["style"]).toBe("single")
	})
})

describe("docx macro bridge: find", () => {
	it("finds case-insensitively, by whole word, up to a limit, and across paragraph marks", async () => {
		const { bridge } = await opened({ body: p("Foo food foo") + p("FOO") })
		const length = bridge.begin()
		const find = (text: string, matchCase: boolean, wholeWord: boolean, limit = 10, from = 0, to = length) =>
			ok(bridge.find({ from, to, text, matchCase, wholeWord, limit }))

		expect([...find("foo", false, false).matches]).toEqual([0, 3, 4, 7, 9, 12, 13, 16])
		expect([...find("foo", true, false).matches]).toEqual([4, 7, 9, 12])
		expect([...find("foo", false, true).matches]).toEqual([0, 3, 9, 12, 13, 16])
		expect(find("foo", false, false, 2)).toEqual({ matches: Uint32Array.from([0, 3, 4, 7]), more: true })
		expect([...find("foo", false, false, 10, 1, 12).matches]).toEqual([4, 7, 9, 12])
		expect([...find("o\rf", false, false).matches]).toEqual([11, 14])
		expect(find("", false, false)).toEqual({ matches: new Uint32Array(0), more: false })
	})

	it("folds case one character at a time: final sigma and letters beyond the BMP", async () => {
		const { bridge } = await opened({ body: p("ΟΔΟΣ ΣΑΣ") + p("\u0130 \u{10400}") })
		const length = bridge.begin()
		const find = (text: string, wholeWord = false) => [
			...ok(bridge.find({ from: 0, to: length, text, matchCase: false, wholeWord, limit: 10 })).matches
		]

		expect(find("σ")).toEqual([3, 4, 5, 6, 7, 8])
		expect(find("Σ")).toEqual([3, 4, 5, 6, 7, 8])
		expect(find("ΟΔΟΣ", true)).toEqual([0, 4])
		expect(find("οδοσ")).toEqual([0, 4])
		expect(find("\u{10428}")).toEqual([11, 13])
		expect(find("\u{10428}", true)).toEqual([11, 13])
	})

	it("matches a final sigma with its capital, and no whole word that a combining mark carries on", async () => {
		const { bridge } = await opened({ body: p("φως ΦΩΣ") + p("रामायण राम") + p("ᠭ\u180Bᠠ ᠭ\u180B") })
		const length = bridge.begin()
		const find = (text: string, wholeWord = false) => [
			...ok(bridge.find({ from: 0, to: length, text, matchCase: false, wholeWord, limit: 10 })).matches
		]

		expect(find("ΦΩΣ")).toEqual([0, 3, 4, 7])
		expect(find("φως", true)).toEqual([0, 3, 4, 7])
		expect(find("राम")).toEqual([8, 11, 15, 18])
		expect(find("राम", true)).toEqual([15, 18])
		expect(find("ᠭ", true)).toEqual([23, 24])
	})
})

describe("docx macro bridge: the Word object model", () => {
	// A Word page answering the bridge calls through the bridge, for the sandbox's Word model.
	class BridgePage extends FakeDocxHost {
		private readonly bridge: MacroDocxBridge

		constructor(bridge: MacroDocxBridge) {
			super([])
			this.bridge = bridge
		}

		start(): void {
			this.text = storyText(this.bridge, this.bridge.begin())
		}

		override answer(message: MacroSandboxMessage): { seq: number; bytes: number; reply: MacroReply } {
			if (message.type !== "call") throw new Error("not a call")

			const call = message.call

			this.log.push(call)

			let answer: MacroDocxAnswer<object>

			switch (call.op) {
				case "docx.read":
					answer = this.bridge.read(call)
					break
				case "docx.replace":
					answer = this.bridge.replace(call)
					break
				case "docx.format":
					answer = this.bridge.format(call)
					break
				case "docx.find":
					answer = this.bridge.find(call)
					break
				default:
					throw new Error(`unexpected ${call.op}`)
			}

			const reply: MacroReply =
				"refused" in answer ? { outcome: "refused", reason: answer.refused } : { outcome: "ok", result: answer }

			return { seq: message.seq, bytes: macroReplyBytes(reply), reply }
		}
	}

	it("runs a macro's reads, edits, Find and formatting as one undo step", async () => {
		const { session, bridge } = await opened({ body: p("Hello world") + p("Second world") })
		const before = session.state.doc
		const page = new BridgePage(bridge)
		const harness = wordHarness(
			[
				"Sub Main()",
				"  ActiveDocument.Paragraphs(1).Range.Font.Bold = True",
				"  With ActiveDocument.Content.Find",
				'    .Text = "world"',
				'    .Replacement.Text = "there"',
				"    .Execute Replace:=wdReplaceAll",
				"  End With",
				'  ActiveDocument.Content.InsertAfter vbCr & "Tail"',
				"  Debug.Print ActiveDocument.Paragraphs.Count; ActiveDocument.Paragraphs(2).Range.Text",
				"End Sub"
			].join("\n"),
			page
		)

		page.start()

		const { result, lines } = harness.run()

		expect(result.outcome).toBe("done")
		expect(lines).toEqual([" 3 Second there\r"])
		expect(bridge.end()).toBe("committed")
		expect(storyOf(session)).toBe("Hello there\rSecond there\rTail\r")
		expect(textWith(session.state.doc, "bold")).toBe("Hello there")
		expect(session.execute({ type: "history.undo" })).toBe(true)
		expect(session.state.doc.eq(before)).toBe(true)
	})

	it("writes, formats and deletes characters of two code units whole", async () => {
		const macro = async (text: string, body: string): Promise<DocxEditorSession> => {
			const { session, bridge } = await opened({ body: p(text) })
			const page = new BridgePage(bridge)

			page.start()

			const { result } = wordHarness(`Sub Main()\n${body}\nEnd Sub`, page).run()

			expect(result.error?.description).toBeUndefined()
			expect(result.outcome).toBe("done")
			expect(bridge.end()).toBe("committed")

			return session
		}
		const text = "Party \u{1F600} time"
		const colors = "For Each c In ActiveDocument.Paragraphs(1).Range.Characters: n = n + 1: c.Font.Color = RGB(n, 0, 0): Next"

		expect(storyOf(await macro(text, colors))).toBe(`${text}\r`)
		expect(storyOf(await macro(`${text}, everyone is invited to come along today`, colors))).toBe(
			`${text}, everyone is invited to come along today\r`
		)
		expect(storyOf(await macro(text, 'For Each c In ActiveDocument.Characters: c.Text = UCase(c.Text) & ".": Next'))).toBe(
			"P.A.R.T.Y. .\u{1F600}. .T.I.M.E.\r.\r"
		)
		expect(storyOf(await macro(text, "For i = 7 To 1 Step -1: ActiveDocument.Characters(i).Delete: Next"))).toBe(" time\r")
		expect(storyOf(await macro("\u{1F600}Hello", "ActiveDocument.Range(0, 0).Delete"))).toBe("Hello\r")
	})
})

// Text with what a macro cannot write (control characters but tab, line break and paragraph mark, and halves of
// surrogate pairs) as "?", so a paragraph can be written back as its own text.
function writable(text: string): string {
	let out = ""

	for (let k = 0; k < text.length; k++) {
		const code = text.charCodeAt(k)

		out +=
			(code < 0x20 && code !== 0x09 && code !== 0x0b && code !== 0x0d) || (code >= 0xd800 && code <= 0xdfff) || code >= 0xfffe
				? "?"
				: text.charAt(k)
	}

	return out
}

// The licensed real-world corpus is kept out of the repository (pnpm run corpus:fetch); this sweep runs only where it exists.
describe.skipIf(!existsSync(CORPUS_DIR))("docx macro bridge over the real-world corpus", () => {
	it("projects every body consistently, maps edits back to the same text and commits them", { timeout: 600_000 }, async () => {
		const failures: string[] = []
		let checked = 0
		let written = 0

		for (const file of corpusFiles(["docm", "dotm", "docx"])) {
			const name = file.slice(CORPUS_DIR.length + 1)
			const pkg = await openDocxPackage(bytesSource(new Uint8Array(readFileSync(file))))

			if (!pkg.ok) continue

			const model = await buildDocxModel(pkg.package)

			if (model.body === undefined) continue

			const session = new DocxEditorSession(await openDocxEditContext(pkg.package, model), { proof: null })
			const bridge = new MacroDocxBridge(session)
			const length = bridge.begin()
			const chunks: string[] = []
			const starts = new Set<number>()

			for (let from = 0; from < length; from += MACRO_DOCX_READ_CHARS) {
				const read = ok(bridge.read({ from, to: Math.min(length, from + MACRO_DOCX_READ_CHARS) }))

				chunks.push(read.text)

				for (const start of read.paragraphs) starts.add(start)
			}

			const text = chunks.join("")
			const expected: number[] = []

			for (let k = 0; k < text.length; k++) if (k === 0 || text.charCodeAt(k - 1) === 13) expected.push(k)

			if (text.length !== length || !text.endsWith("\r")) failures.push(`${name}: length ${String(text.length)} of ${String(length)}`)
			if ([...starts].join() !== expected.join()) failures.push(`${name}: paragraph starts differ`)

			// Each of the first paragraphs written again as its own text reads back the same, before and after the commit.
			for (let k = 0; k < Math.min(expected.length - 1, 20); k++) {
				const start = expected[k] ?? 0
				const end = (expected[k + 1] ?? length) - 1

				if (!("refused" in bridge.replace({ from: start, to: end, text: writable(text.slice(start, end)) }))) written++
			}

			const after = writable(storyText(bridge, length))

			if (after !== writable(text)) failures.push(`${name}: text differs after writing it again`)

			const outcome = bridge.end()

			if (outcome === "refused" || outcome === "tooLarge") failures.push(`${name}: ${outcome}`)
			if (outcome === "committed" && writable(storyOf(session)) !== after) failures.push(`${name}: text differs after the commit`)

			checked++
		}

		expect(failures).toEqual([])
		expect(checked).toBeGreaterThan(0)
		expect(written).toBeGreaterThan(checked)
	})
})
