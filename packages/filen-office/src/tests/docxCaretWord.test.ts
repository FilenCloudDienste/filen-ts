import type { Node } from "prosemirror-model"
import { TextSelection } from "prosemirror-state"
import { describe, expect, it } from "vitest"
import type { DocxEditorSession } from "@filen/office/core/docx/edit"
import { wordAround } from "../core/docx/edit/formats"
import { sessionOf } from "./docxEditFixtures"

// The word a caret is inside of, with inline atoms that show nothing in it or next to it.

const run = (text: string): string => `<w:r><w:t xml:space="preserve">${text}</w:t></w:r>`
const para = (...content: string[]): string => `<w:p>${content.join("")}</w:p>`
const BOOKMARK = '<w:bookmarkStart w:id="0" w:name="_GoBack"/><w:bookmarkEnd w:id="0"/>'
const COMMENT_END = '<w:commentRangeEnd w:id="0"/><w:r><w:commentReference w:id="0"/></w:r>'
const COMMENT = `<w:commentRangeStart w:id="0"/>${COMMENT_END}`

const ATOMS: readonly (readonly [string, string])[] = [
	["a bookmark", BOOKMARK],
	["a proofing mark", '<w:proofErr w:type="spellStart"/>'],
	["a recorded page break", "<w:r><w:lastRenderedPageBreak/></w:r>"],
	["a comment", COMMENT]
]

function caret(session: DocxEditorSession, at: number): DocxEditorSession {
	session.dispatch(session.state.tr.setSelection(TextSelection.create(session.state.doc, at)))

	return session
}

function wordOf(session: DocxEditorSession): string | undefined {
	const word = wordAround(session.state)

	return word === undefined ? undefined : session.state.doc.textBetween(word.from, word.to, undefined, "|")
}

function bold(doc: Node): string {
	let out = ""

	doc.descendants(node => {
		if (node.isText && node.marks.some(mark => mark.type.name === "bold")) out += node.text ?? ""

		return true
	})

	return out
}

describe("the word around a caret", () => {
	it.each(ATOMS)("goes on past %s", async (_, atom) => {
		// "say hel" ends at 8, the atoms' own positions after it.
		const body = para(run("say hel"), atom, run("lo now"))
		const session = await sessionOf({ body })
		const size = session.state.doc.child(0).content.size - "say hello now".length

		// In either half, before, between and after the atoms.
		for (let at = 6; at <= 9 + size; at++) {
			const word = wordAround(caret(session, at).state)

			expect(word, String(at)).toEqual({ from: 5, to: 10 + size })
		}

		caret(session, 9 + size)
		expect(session.execute({ type: "format.bold" })).toBe(true)
		expect(bold(session.state.doc)).toBe("hello")
		expect(session.execute({ type: "format.changeCase", mode: "upper" })).toBe(true)
		expect(session.state.doc.textContent).toBe("say HELLO now")
	})

	it("loses a format all of its text has, whatever a comment reference in it has", async () => {
		const formatted = (text: string): string =>
			`<w:r><w:rPr><w:b/><w:caps/><w:vertAlign w:val="superscript"/></w:rPr><w:t xml:space="preserve">${text}</w:t></w:r>`
		const body = para('<w:commentRangeStart w:id="0"/>', formatted("say hel"), COMMENT_END, formatted("lo now"))
		const marked = (doc: Node, name: string): string => {
			let out = ""

			doc.descendants(node => {
				if (node.isText && node.marks.some(mark => mark.type.name === name && mark.attrs["value"] !== false)) out += node.text ?? ""

				return true
			})

			return out
		}

		// The word at the caret, and all of the paragraph selected.
		for (const whole of [false, true]) {
			const session = await sessionOf({ body })
			const { doc } = session.state

			if (whole) session.dispatch(session.state.tr.setSelection(TextSelection.create(doc, 1, doc.content.size - 1)))
			else caret(session, 8)

			expect(marked(doc, "bold")).toBe("say hello now")

			if (whole) expect(session.snapshot().formats.bold).toBe("on")

			for (const type of ["format.bold", "format.allCaps", "format.superscript"] as const)
				expect(session.execute({ type })).toBe(true)

			for (const name of ["bold", "caps", "vert_align"]) {
				const left = whole ? "" : "say  now"

				expect(marked(session.state.doc, name), `${name} ${String(whole)}`).toBe(left)
			}
		}
	})

	it.each(ATOMS)("ends at its own characters, %s next to it", async (_, atom) => {
		const session = await sessionOf({
			body: para(run("say "), atom, run("hello"), atom.replaceAll('w:id="0"', 'w:id="1"'), run(" now"))
		})
		const size = (session.state.doc.child(0).content.size - "say hello now".length) / 2
		const from = 5 + size
		const to = from + 5

		expect(wordAround(caret(session, from + 2).state)).toEqual({ from, to })

		// At either edge, on both sides of the atoms, the caret is outside.
		for (let at = 5; at <= from; at++) expect(wordOf(caret(session, at)), String(at)).toBeUndefined()
		for (let at = to; at <= to + size; at++) expect(wordOf(caret(session, at)), String(at)).toBeUndefined()

		expect(session.execute({ type: "format.bold" })).toBe(true)
		expect(bold(session.state.doc)).toBe("")
	})

	it("still ends at what shows something", async () => {
		const session = await sessionOf({ body: para(run("hel"), "<w:r><w:tab/></w:r>", run("lo")) })

		expect(wordOf(caret(session, 3))).toBe("hel")
	})

	it("ends at the edge of an editable range, so the part of a word in it can be formatted", async () => {
		const session = await sessionOf({
			body: para(run("hel"), '<w:permStart w:id="3" w:edGrp="everyone"/>', run("lo now"), '<w:permEnd w:id="3"/>'),
			settings: '<w:documentProtection w:edit="readOnly" w:enforcement="1"/>'
		})

		caret(session, 6)
		expect(session.execute({ type: "format.bold" })).toBe(true)
		expect(bold(session.state.doc)).toBe("lo")
	})
})
