// @vitest-environment happy-dom
import type { Node } from "prosemirror-model"
import { NodeSelection, TextSelection } from "prosemirror-state"
import { describe, expect, it } from "vitest"
import type { PagedEditor } from "@filen/office/core/docx/paged"
import { EditSink, turnedArrow } from "../react/docx/edit/sink"
import { buildDocx } from "./docxSynthetic"
import { pagedEditor } from "./pagedDomFixtures"

// Arrow keys in sideways table cells move as the text is drawn (Word): along bottom to top text Up goes on and Down
// back, across it Right goes to the next line; top to bottom text the other way round.

const SECTION =
	'<w:sectPr><w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="720" w:footer="720" w:gutter="0"/></w:sectPr>'
const TEXT = "alpha bravo charlie delta echo foxtrot golf hotel"

function p(text: string): string {
	return `<w:p><w:r><w:t xml:space="preserve">${text}</w:t></w:r></w:p>`
}

async function editorFor(direction: string): Promise<PagedEditor> {
	const { editor } = await pagedEditor(
		buildDocx({
			body:
				'<w:tbl><w:tblPr/><w:tblGrid><w:gridCol w:w="2880"/><w:gridCol w:w="2880"/></w:tblGrid>' +
				`<w:tr><w:trPr><w:trHeight w:val="1200" w:hRule="exact"/></w:trPr><w:tc><w:tcPr><w:textDirection w:val="${direction}"/></w:tcPr>${p(TEXT)}</w:tc>` +
				`<w:tc>${p("beside")}</w:tc></w:tr></w:tbl>${p("after")}${SECTION}`
		})
	)

	return editor
}

function find(doc: Node, text: string): number {
	let found = -1

	doc.descendants((node, pos) => {
		if (found >= 0) return false

		const at = node.isText ? (node.text ?? "").indexOf(text) : -1

		if (at >= 0) found = pos + at

		return found < 0
	})

	return found
}

function put(editor: PagedEditor, pos: number): void {
	editor.session.dispatch(editor.state.tr.setSelection(TextSelection.create(editor.state.doc, pos)))
}

describe("arrow keys in sideways cells", () => {
	it("moves along bottom to top text with Up and Down", async () => {
		const editor = await editorFor("btLr")
		const start = find(editor.state.doc, "bravo")

		put(editor, start)
		expect(editor.caretTurn()).toBe(270)

		expect(turnedArrow(editor, "ArrowUp", 270, false)).toBe(true)
		expect(editor.state.selection.head).toBe(start + 1)

		turnedArrow(editor, "ArrowDown", 270, false)
		turnedArrow(editor, "ArrowDown", 270, false)
		expect(editor.state.selection.head).toBe(start - 1)

		// Shift extends.
		turnedArrow(editor, "ArrowUp", 270, true)
		expect(editor.state.selection.from).toBe(start - 1)
		expect(editor.state.selection.to).toBe(start)
	})

	it("moves along top to bottom text with Down and Up", async () => {
		const editor = await editorFor("tbRl")
		const start = find(editor.state.doc, "bravo")

		put(editor, start)
		expect(editor.caretTurn()).toBe(90)

		turnedArrow(editor, "ArrowDown", 90, false)
		expect(editor.state.selection.head).toBe(start + 1)
	})

	it("moves to the next line across the text with Right in bottom to top text, Left in top to bottom", async () => {
		for (const [direction, turn, key] of [
			["btLr", 270, "ArrowRight"],
			["tbRl", 90, "ArrowLeft"]
		] as const) {
			const editor = await editorFor(direction)
			const first = find(editor.state.doc, "alpha")

			put(editor, first)

			const line = editor.caret()?.line ?? -1

			turnedArrow(editor, key, turn, false)

			const caret = editor.caret()

			expect(caret?.line).not.toBe(line)
			expect(caret?.turn).toBe(turn)
			expect(editor.state.selection.head).toBeGreaterThan(first)
		}
	})

	it("leaves upright text to the keys' usual moves", async () => {
		const editor = await editorFor("lrTb")

		put(editor, find(editor.state.doc, "bravo"))

		expect(editor.caretTurn()).toBe(0)
	})
})

// Nodes drawn as nothing (Word's w:proofErr around a word, bookmarks, a comment's range and reference, a rendered page
// break): an arrow key steps past them with the character after them, never on them alone.
describe("arrow keys beside what is drawn as nothing", () => {
	const run = (text: string): string => `<w:r><w:t xml:space="preserve">${text}</w:t></w:r>`
	const PROOF = (word: string): string => `<w:proofErr w:type="spellStart"/>${run(word)}<w:proofErr w:type="spellEnd"/>`
	const COMMENTED = (word: string): string =>
		`<w:commentRangeStart w:id="3"/>${run(word)}<w:commentRangeEnd w:id="3"/><w:r><w:commentReference w:id="3"/></w:r>`
	const BOOKMARKED = (word: string): string =>
		`<w:bookmarkStart w:id="7" w:name="b"/><w:proofErr w:type="spellStart"/>${run(word)}<w:bookmarkEnd w:id="7"/>`

	async function sinkOf(
		body: string
	): Promise<{ readonly editor: PagedEditor; press(key: string, shiftKey?: boolean): boolean; close(): void }> {
		const { editor } = await pagedEditor(
			buildDocx({ body, comments: '<w:comment w:id="3" w:author="A"><w:p><w:r><w:t>Remark</w:t></w:r></w:p></w:comment>' })
		)
		const host = document.createElement("div")

		document.body.appendChild(host)

		const sink = new EditSink(editor, host, { label: "Document", caretClientRect: () => undefined })

		return {
			editor,
			press(key, shiftKey = false) {
				const event = new KeyboardEvent("keydown", { key, shiftKey, bubbles: true, cancelable: true })

				sink.view.dom.dispatchEvent(event)

				return event.defaultPrevented
			},
			close() {
				sink.destroy()
				host.remove()
				editor.dispose()
			}
		}
	}

	it.each([
		["proofing marks", PROOF],
		["a comment", COMMENTED],
		["a bookmark and a proofing mark", BOOKMARKED]
	])("steps one character into and out of a word in %s", async (_name, marked) => {
		const { editor, press, close } = await sinkOf(`<w:p>${run("one ")}${marked("two")}${run(" six")}</w:p>`)
		const doc = editor.state.doc
		const start = find(doc, "one ") + 4
		const word = find(doc, "two")
		const after = find(doc, " six")

		put(editor, start)
		expect(press("ArrowRight")).toBe(true)
		expect(editor.state.selection.head).toBe(word + 1)

		put(editor, word + 3)
		expect(press("ArrowRight", true)).toBe(true)
		expect([editor.state.selection.anchor, editor.state.selection.head]).toEqual([word + 3, after + 1])

		put(editor, after)
		expect(press("ArrowLeft")).toBe(true)
		expect(editor.state.selection.head).toBe(word + 2)

		put(editor, word)
		expect(press("ArrowLeft")).toBe(true)
		expect(editor.state.selection.head).toBe(start - 1)

		close()
	})

	it.each([
		["an emoji with a skin tone", "\u{1f44d}\u{1f3fd}"],
		["a flag", "\u{1f1e9}\u{1f1ea}"],
		["a joined emoji", "\u{1f468}\u200d\u{1f469}\u200d\u{1f467}"],
		["a letter and its combining accent", "e\u0301"],
		["a Devanagari syllable", "\u0915\u093f"]
	])("keeps %s whole beside a bookmark and a proofing mark", async (_name, cluster) => {
		const { editor, press, close } = await sinkOf(
			`<w:p>${run(`ab ${cluster}`)}${BOOKMARKED(`${cluster}x${cluster}`)}<w:proofErr w:type="spellEnd"/>${run(`${cluster} cd`)}</w:p>`
		)
		const doc = editor.state.doc
		const size = cluster.length
		const word = find(doc, `${cluster}x${cluster}`)
		const before = find(doc, `ab ${cluster}`) + 3 + size
		const after = find(doc, `${cluster} cd`)

		for (const [from, key, to] of [
			[before, "ArrowRight", word + size],
			[word, "ArrowLeft", before - size],
			[word + 2 * size + 1, "ArrowRight", after + size],
			[after, "ArrowLeft", word + size + 1]
		] as const) {
			put(editor, from)
			expect(press(key)).toBe(true)
			expect(editor.state.selection.head).toBe(to)
		}

		close()
	})

	it("moves the drawn caret with each press where a line wraps beside a marked word", async () => {
		const { editor, press, close } = await sinkOf(
			`<w:p>${Array.from({ length: 60 }, (_, k) => PROOF(`word${String(k)}`) + run(" ")).join("")}</w:p>`
		)
		const wraps: number[] = []

		for (let pos = 1; pos < editor.state.doc.content.size - 1; pos++) if (editor.geometry.wrapsAt(pos)) wraps.push(pos)

		const first = wraps[0] ?? -1

		for (const [key, from] of [
			["ArrowRight", first],
			["ArrowLeft", first + 1]
		] as const) {
			put(editor, from)

			const before = editor.caret()

			expect(press(key)).toBe(true)

			const now = editor.caret()

			expect([now?.line, now?.x]).not.toEqual([before?.line, before?.x])
		}

		close()
	})

	it("goes on to the next paragraph past marks at a paragraph's end", async () => {
		const { editor, press, close } = await sinkOf(`<w:p>${PROOF("one")}</w:p><w:p>${PROOF("two")}</w:p>`)
		const doc = editor.state.doc
		const end = find(doc, "one") + 3

		put(editor, end)
		expect(press("ArrowRight")).toBe(true)
		expect(editor.state.selection.$head.parent.textContent).toBe("two")

		put(editor, find(doc, "two"))
		expect(press("ArrowLeft")).toBe(true)
		expect(editor.state.selection.$head.parent.textContent).toBe("one")

		close()
	})

	// Every position a repeated key gets to, until it is left to the browser or stays put.
	function walk(editor: PagedEditor, press: (key: string) => boolean, key: string): number[] {
		const heads = [editor.state.selection.head]

		for (let k = 0; k < 400; k++) {
			if (!press(key) || editor.state.selection.head === heads.at(-1)) break

			heads.push(editor.state.selection.head)
		}

		return heads
	}

	const HEBREW = "\u05e9\u05dc\u05d5\u05dd"
	const rtl = (content: string): string => `<w:p><w:pPr><w:bidi/></w:pPr>${content}</w:p>`
	const rtlRun = (text: string): string => `<w:r><w:rPr><w:rtl/></w:rPr><w:t xml:space="preserve">${text}</w:t></w:r>`
	const HEADING = `<w:bookmarkStart w:id="7" w:name="b"/><w:bookmarkEnd w:id="7"/>${rtlRun(HEBREW)}<w:proofErr w:type="spellEnd"/>`

	it.each([
		["marked right-to-left paragraphs", true, HEADING, HEBREW.length + 1],
		["a marked word at the right of left-to-right text", false, run("ab ") + HEADING, 2],
		["a marked word at the left of left-to-right text", false, HEADING + run(" ab"), 2],
		// Its start is drawn at the left edge, where Left goes on.
		["right-to-left paragraphs of left-to-right text", true, PROOF("abc"), 1],
		["right-to-left paragraphs of marks alone", true, '<w:proofErr w:type="spellStart"/><w:proofErr w:type="spellEnd"/>', 1],
		[
			"right-to-left paragraphs ending in hidden text",
			true,
			`${HEADING}<w:r><w:rPr><w:vanish/><w:rtl/></w:rPr><w:t>${HEBREW}</w:t></w:r>`,
			HEBREW.length + 1
		]
	])("goes through %s without turning back", async (_name, turned, content, presses) => {
		const beside = turned ? rtl(rtlRun(HEBREW)) : `<w:p>${run("abcd")}</w:p>`
		const { editor, press, close } = await sinkOf(beside + (turned ? rtl(content) : `<w:p>${content}</w:p>`) + beside)
		const doc = editor.state.doc
		const paragraphOf = (pos: number): number => doc.resolve(pos).index(0)

		for (const forward of [true, false]) {
			// From the letter before the edge facing the paragraph, on until it is behind.
			const from = forward ? doc.child(0).nodeSize - 1 : doc.content.size - doc.child(2).nodeSize + 1
			const target = forward ? 2 : 0
			const heads: number[] = []

			put(editor, from)

			for (let k = 0; k < 30 && paragraphOf(editor.state.selection.head) !== target; k++) {
				// Left to the browser: on by a position, as in left-to-right text.
				if (!press(turned === forward ? "ArrowLeft" : "ArrowRight")) {
					const next = TextSelection.findFrom(
						doc.resolve(editor.state.selection.head + (forward ? 1 : -1)),
						forward ? 1 : -1,
						true
					)

					put(editor, next?.head ?? -1)
				}

				heads.push(editor.state.selection.head)
			}

			expect(paragraphOf(editor.state.selection.head)).toBe(target)
			expect(new Set(heads).size).toBe(heads.length)
			expect(heads.filter(pos => paragraphOf(pos) === 1).length).toBeGreaterThanOrEqual(presses)
		}

		close()
	})

	it.each([
		["where they wrap", " "],
		["at line breaks", "<w:br/>"]
	])("goes through the lines of right-to-left text %s", async (_name, between) => {
		const separator = between === " " ? rtlRun(" ") : `<w:r>${between}</w:r>`
		const body = Array.from({ length: between === " " ? 40 : 3 }, () => HEADING.replaceAll('w:id="7"', 'w:id="8"')).join(separator)
		const { editor, press, close } = await sinkOf(rtl(rtlRun(HEBREW)) + rtl(body) + rtl(rtlRun(HEBREW)))
		const doc = editor.state.doc

		for (const [key, from] of [
			["ArrowLeft", doc.child(0).nodeSize + 1],
			["ArrowRight", doc.content.size - doc.child(2).nodeSize - 1]
		] as const) {
			put(editor, from)

			const heads = walk(editor, press, key).filter(pos => doc.resolve(pos).index(0) === 1)
			const forward = key === "ArrowLeft"
			const lines = new Set(heads.map(pos => editor.geometry.locate(pos)?.top))

			expect(lines.size).toBeGreaterThan(1)
			expect(heads).toEqual(heads.toSorted((a, b) => (forward ? a - b : b - a)))
			expect(new Set(heads).size).toBe(heads.length)
			expect(heads.length).toBeGreaterThan(doc.child(1).textContent.length * 0.9)
			expect(editor.state.selection.$head.index(0)).toBe(forward ? 2 : 0)
		}

		close()
	})

	const EQUATION = "<m:oMath><m:r><m:t>x</m:t></m:r></m:oMath>"
	const PICTURE =
		'<w:r><w:drawing><wp:inline xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing"><wp:extent cx="914400" cy="914400"/><wp:docPr id="1" name="Figure"/>' +
		'<a:graphic xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><a:graphicData uri="http://schemas.microsoft.com/office/word/2010/wordprocessingShape">' +
		'<wps:wsp xmlns:wps="http://schemas.microsoft.com/office/word/2010/wordprocessingShape"><wps:cNvSpPr/><wps:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="914400" cy="914400"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></wps:spPr><wps:bodyPr/></wps:wsp>' +
		"</a:graphicData></a:graphic></wp:inline></w:drawing></w:r>"

	it.each([
		["a bookmarked equation", EQUATION, "math", '<w:bookmarkStart w:id="7" w:name="b"/>', '<w:bookmarkEnd w:id="7"/>'],
		["a bookmarked picture", PICTURE, "drawing", '<w:bookmarkStart w:id="7" w:name="b"/>', '<w:bookmarkEnd w:id="7"/>'],
		[
			"a commented picture",
			PICTURE,
			"drawing",
			'<w:commentRangeStart w:id="3"/>',
			'<w:commentRangeEnd w:id="3"/><w:r><w:commentReference w:id="3"/></w:r>'
		]
	])("selects %s, extends over it with Shift", async (_name, object, type, before, after) => {
		const { editor, press, close } = await sinkOf(`<w:p>${run("ab")}${before}${object}${after}${run("cd")}</w:p>`)
		const doc = editor.state.doc
		const left = find(doc, "ab") + 2
		const right = find(doc, "cd")

		for (const [key, from, to] of [
			["ArrowRight", left, right],
			["ArrowLeft", right, left]
		] as const) {
			put(editor, from)
			expect(press(key)).toBe(true)

			const selection = editor.state.selection

			expect(selection instanceof NodeSelection ? selection.node.type.name : "").toBe(type)

			// Past it, then on to the letter beyond.
			expect(press(key)).toBe(true)
			expect(editor.state.selection.empty).toBe(true)
			expect(press(key)).toBe(true)
			expect(editor.state.selection.head).toBe(key === "ArrowRight" ? to + 1 : to - 1)

			put(editor, from)
			expect(press(key, true)).toBe(true)
			expect(editor.state.selection).toBeInstanceOf(TextSelection)
			expect(editor.state.doc.slice(editor.state.selection.from, editor.state.selection.to).content.childCount).toBeGreaterThan(1)
		}

		close()
	})

	it("steps over a tab beside a mark as over a character", async () => {
		const { editor, press, close } = await sinkOf(`<w:p>${PROOF("one")}<w:r><w:tab/></w:r>${PROOF("two")}</w:p>`)

		put(editor, find(editor.state.doc, "one") + 3)
		expect(press("ArrowRight")).toBe(true)
		expect(editor.state.selection.empty).toBe(true)
		expect(editor.state.selection.$head.nodeBefore?.type.name).toBe("tab")

		close()
	})

	it("moves with each press along sideways text", async () => {
		const { editor } = await pagedEditor(
			buildDocx({
				body:
					'<w:tbl><w:tblPr/><w:tblGrid><w:gridCol w:w="2880"/></w:tblGrid><w:tr><w:trPr><w:trHeight w:val="1200" w:hRule="exact"/></w:trPr>' +
					`<w:tc><w:tcPr><w:textDirection w:val="tbRl"/></w:tcPr><w:p>${PROOF("one")}${run(" ")}${PROOF("two")}</w:p></w:tc></w:tr></w:tbl>${p("after")}${SECTION}`
			})
		)

		put(editor, find(editor.state.doc, "one"))

		const steps: number[] = []

		for (let k = 0; k < 6; k++) {
			turnedArrow(editor, "ArrowDown", 90, false)
			steps.push(editor.state.selection.$head.parent.textBetween(0, editor.state.selection.$head.parentOffset).length)
		}

		expect(steps).toEqual([1, 2, 3, 4, 5, 6])
	})
})
