import type { Node } from "prosemirror-model"
import { TextSelection } from "prosemirror-state"
import { describe, expect, it } from "vitest"
import type { DocxAutoFormat, DocxEditorSession } from "@filen/office/core/docx/edit"
import { lineBreak } from "@filen/office/core/docx/paged"
import { nodeText, sessionOf } from "./docxEditFixtures"
import { p } from "./docxSynthetic"

function select(session: DocxEditorSession, from: number): void {
	session.dispatch(session.state.tr.setSelection(TextSelection.create(session.state.doc, from)))
}

// Types `text` at the caret one character at a time, as a view dispatches typing ("\t" as a tab).
function type(session: DocxEditorSession, text: string): void {
	for (const character of text) {
		if (character === "\t") session.dispatch(session.state.tr.replaceSelectionWith(session.state.schema.nodes["tab"]!.create()))
		else session.dispatch(session.state.tr.insertText(character))
	}
}

// A session on one paragraph (`xml`, empty by default) with the caret at its end, the text typed.
async function typed(text: string, autoFormat?: DocxAutoFormat, xml: string = p("")): Promise<DocxEditorSession> {
	const session = await sessionOf({ body: xml }, autoFormat === undefined ? {} : { autoFormat })

	select(session, session.state.doc.child(0).nodeSize - 1)
	type(session, text)

	return session
}

async function textOf(text: string, autoFormat?: DocxAutoFormat, xml?: string): Promise<string> {
	return nodeText((await typed(text, autoFormat, xml)).state.doc.child(0))
}

// [text, vertical alignment] of each text node of a paragraph.
function alignments(paragraph: Node): [string, string | undefined][] {
	const out: [string, string | undefined][] = []

	paragraph.forEach(child => {
		if (child.isText)
			out.push([child.text ?? "", child.marks.find(mark => mark.type.name === "vert_align")?.attrs["value"] as string | undefined])
	})

	return out
}

const OFF: DocxAutoFormat = { lists: false, quotes: false, replace: false, capitalize: false }

describe("docx AutoCorrect as you type", () => {
	it("replaces entries of the replacement list when a word ends", async () => {
		expect(await textOf("I saw teh cat ")).toBe("I saw the cat ")
		expect(await textOf("I saw Teh, TEH; adn alot. ")).toBe("I saw The, THE; and a lot. ")
		// Punctuation alone does not end a word: an address keeps what it holds.
		expect(await textOf("Visit fo.com")).toBe("Visit fo.com")
		expect(await textOf("so i think ")).toBe("So I think ")
		// Nothing changes before the word ends.
		expect(await textOf("We saw teh")).toBe("We saw teh")
	})

	it("replaces symbols as soon as their last character is typed", async () => {
		expect(await textOf("Text (c)")).toBe("Text ©")
		expect(await textOf("Brand(tm) and (r)")).toBe("Brand™ and ®")
		expect(await textOf("Go -->")).toBe("Go →")
		expect(await textOf("Wait...")).toBe("Wait…")
		expect(await textOf("Back <-- ")).toBe("Back ← ")
	})

	it("turns hyphens into dashes, fractions into their characters and ordinals into superscript", async () => {
		expect(await textOf("Wait--what ")).toBe("Wait—what ")
		expect(await textOf("Yes - no ")).toBe("Yes – no ")
		expect(await textOf("Yes -- no ")).toBe("Yes – no ")
		expect(await textOf("Add 1/2 cup and 3/4 ")).toBe("Add ½ cup and ¾ ")
		// A date is no fraction.
		expect(await textOf("On 1/2/2024 ")).toBe("On 1/2/2024 ")

		const session = await typed("The 21st and 12th ")

		expect(alignments(session.state.doc.child(0))).toEqual([
			["The 21", undefined],
			["st", "superscript"],
			[" and 12", undefined],
			["th", "superscript"],
			[" ", undefined]
		])
		// A wrong suffix is no ordinal.
		expect(alignments((await typed("The 2st ")).state.doc.child(0))).toEqual([["The 2st ", undefined]])
	})

	it("capitalises the first letter of a sentence", async () => {
		expect(await textOf("hello world. this is it! and? yes ")).toBe("Hello world. This is it! And? Yes ")
		// Abbreviations, initials, ellipses and numbers before a period end no sentence.
		expect(await textOf("We met e.g. there, Dr. who and J. smith… then no. 5 ")).toBe(
			"We met e.g. there, Dr. who and J. smith… then no. 5 "
		)
		// After a closing quote or bracket the sentence still ended.
		expect(await textOf('He said "go." then (ok.) again ')).toBe("He said “go.” Then (ok.) Again ")
		// Words with capitals and addresses stay as typed.
		expect(await textOf("iPhone ")).toBe("iPhone ")
		expect(await textOf("www.example.com ")).toBe("www.example.com ")
		// The first word after a tab at the paragraph start.
		expect(await textOf("\tintro ")).toBe("\tIntro ")
		// Turkish capitals in Turkish text.
		expect(await textOf(". istanbul ", undefined, '<w:p><w:r><w:rPr><w:lang w:val="tr-TR"/></w:rPr><w:t>Bu</w:t></w:r></w:p>')).toBe(
			"Bu. İstanbul "
		)
	})

	it("corrects TWo INitial CApitals but not plural abbreviations", async () => {
		expect(await textOf("THe end ")).toBe("The end ")
		expect(await textOf("Two IDs and CDs ")).toBe("Two IDs and CDs ")
	})

	it("replaces English entries in English text only, symbols in every language", async () => {
		const german = '<w:p><w:r><w:rPr><w:lang w:val="de-DE"/></w:rPr><w:t>Ja</w:t></w:r></w:p>'

		expect(await textOf(" teh (c)", undefined, german)).toBe("Ja teh ©")
	})

	it("corrects words with an apostrophe, the replacement's as the typed one", async () => {
		const straight: DocxAutoFormat = { lists: true, quotes: false }

		expect(await textOf("so i'm here i'll go doens't ")).toBe("So I’m here I’ll go doesn’t ")
		expect(await textOf("we dont and Doesnt and don't ")).toBe("We don’t and Doesn’t and don’t ")
		expect(await textOf("he said \"i've ")).toBe("He said “I’ve ")
		expect(await textOf("so i'm here dont ", straight)).toBe("So I'm here don't ")

		// Straight ones already there (the smart quote undone) stay straight.
		expect(await textOf(" ", undefined, p("Well i'm"))).toBe("Well I'm ")
	})

	it("changes nothing in a word that is right, whatever its apostrophe", async () => {
		for (const word of ["I'm", "I’m", "I’VE"]) {
			const session = await typed(" ", undefined, p(`Well ${word}`))

			expect(nodeText(session.state.doc.child(0))).toBe(`Well ${word} `)
			// The space is the only undo step.
			session.execute({ type: "history.undo" })
			expect(nodeText(session.state.doc.child(0))).toBe(`Well ${word}`)
		}
	})

	it("keeps the Dutch digraph IJ whole", async () => {
		for (const language of ["nl-NL", "nl-BE", "NL"]) {
			const dutch: DocxAutoFormat = { lists: true, quotes: true, language }

			expect(await textOf("IJsland en IJssel ", dutch)).toBe("IJsland en IJssel ")
			expect(await textOf("ijs is koud. ijzer ook ", dutch)).toBe("IJs is koud. IJzer ook ")
			expect(await textOf("THuis ", dutch)).toBe("Thuis ")
		}

		// Dutch names in other text stay as typed; only Dutch capitalises both letters.
		expect(await textOf("The IJsselmeer ")).toBe("The IJsselmeer ")
		expect(await textOf("ijsselmeer ")).toBe("Ijsselmeer ")
	})

	it("takes the user's language for text without one", async () => {
		const italian: DocxAutoFormat = { lists: true, quotes: true, language: "it-IT" }

		expect(await textOf("vedo i ragazzi ", italian)).toBe("Vedo i ragazzi ")
		expect(await textOf("pa i vi teh ", { ...italian, language: "ca-ES" })).toBe("Pa i vi teh ")
		// The text's own language comes first.
		expect(await textOf(" i saw teh ", italian, '<w:p><w:r><w:rPr><w:lang w:val="en-GB"/></w:rPr><w:t>So</w:t></w:r></w:p>')).toBe(
			"So I saw the "
		)
	})

	it("leaves units with a decimal prefix in their capitals", async () => {
		expect(await textOf("The MHz and GHz band, THz rays ")).toBe("The MHz and GHz band, THz rays ")
		expect(await textOf("At 5 KWh ")).toBe("At 5 KWh ")
		expect(await textOf("THe end ")).toBe("The end ")
	})

	it("reads a word with periods inside as an abbreviation", async () => {
		expect(await textOf("The U.S. army ")).toBe("The U.S. army ")
		expect(await textOf("He, a.k.a. the boss, has a Ph.D. in law ")).toBe("He, a.k.a. the boss, has a Ph.D. in law ")
		expect(await textOf("It ends. then ")).toBe("It ends. Then ")
	})

	it("is its own undo step, so undo gives back what was typed", async () => {
		const session = await typed("so teh ")

		expect(nodeText(session.state.doc.child(0))).toBe("So the ")
		session.execute({ type: "history.undo" })
		expect(nodeText(session.state.doc.child(0))).toBe("So teh ")
		session.execute({ type: "history.undo" })
		expect(nodeText(session.state.doc.child(0))).toBe("So ")
	})

	it("keeps the formatting of the text it replaces", async () => {
		const session = await typed(" teh ", undefined, "<w:p><w:r><w:rPr><w:b/></w:rPr><w:t>Bold</w:t></w:r></w:p>")
		const paragraph = session.state.doc.child(0)

		expect(nodeText(paragraph)).toBe("Bold the ")
		paragraph.forEach(child => {
			if (child.isText) expect(child.marks.map(mark => mark.type.name)).toContain("bold")
		})
	})

	it("corrects the word a line break or Enter ends", async () => {
		const session = await typed("so")

		session.dispatch(lineBreak(session.state)!)
		expect(nodeText(session.state.doc.child(0))).toBe("So\n")

		const entered = await typed("well teh")
		const caret = entered.state.selection.from

		entered.dispatch(entered.state.tr.split(caret))

		const tr = entered.autoCorrection(caret)

		expect(tr).not.toBeNull()
		entered.dispatch(tr!)
		expect(nodeText(entered.state.doc.child(0))).toBe("Well the")
		expect(entered.autoCorrection(caret)).toBeNull()

		const contracted = await typed("well i'm")
		const end = contracted.state.selection.from

		contracted.dispatch(contracted.state.tr.split(end))
		contracted.dispatch(contracted.autoCorrection(end)!)
		expect(nodeText(contracted.state.doc.child(0))).toBe("Well I’m")
	})

	it("capitalises the first word after a line break that follows a sentence", async () => {
		const session = await typed("Hello.")

		session.dispatch(lineBreak(session.state)!)
		type(session, "world ")
		expect(nodeText(session.state.doc.child(0))).toBe("Hello.\nWorld ")

		const unended = await typed("Hello")

		unended.dispatch(lineBreak(unended.state)!)
		type(unended, "world ")
		expect(nodeText(unended.state.doc.child(0))).toBe("Hello\nworld ")
	})

	it("leaves links, fields and deleted text alone", async () => {
		const linked = await typed(" ", undefined, '<w:p><w:hyperlink w:anchor="x"><w:r><w:t>teh</w:t></w:r></w:hyperlink></w:p>')

		expect(nodeText(linked.state.doc.child(0))).toBe("teh ")

		const deleted = await typed(" ", undefined, '<w:p><w:del w:id="1" w:author="A"><w:r><w:delText>teh</w:delText></w:r></w:del></w:p>')

		expect(nodeText(deleted.state.doc.child(0))).toContain("teh")
	})

	it("leaves a field alone and corrects the word after it", async () => {
		const field =
			'<w:p><w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText xml:space="preserve"> AUTHOR </w:instrText></w:r>' +
			'<w:r><w:fldChar w:fldCharType="separate"/></w:r><w:r><w:t>teh</w:t></w:r><w:r><w:fldChar w:fldCharType="end"/></w:r></w:p>'
		const session = await typed("teh ", undefined, field)
		const paragraph = session.state.doc.child(0)

		expect(paragraph.child(0).type.name).toBe("field")
		expect(paragraph.child(0).attrs["result"]).toBe("teh")
		expect(paragraph.textContent).toBe("the ")
	})

	it("reads only the end of a long paragraph", async () => {
		const long = `${"word ".repeat(2000)}end.`

		expect(await textOf(" so teh ", undefined, p(long))).toBe(`${long} So the `)
	})

	it("reads past Word's rendered page break as past other marks without text", async () => {
		const leading = [
			"",
			'<w:proofErr w:type="spellStart"/>',
			'<w:bookmarkStart w:id="0" w:name="b"/><w:bookmarkEnd w:id="0"/>',
			"<w:r><w:lastRenderedPageBreak/></w:r>"
		]

		for (const mark of leading) {
			expect(await textOf("there ", undefined, `<w:p>${mark}</w:p>`), mark).toBe("There ")
			expect(await textOf("there ", undefined, `<w:p><w:r><w:t xml:space="preserve">It ended. </w:t></w:r>${mark}</w:p>`), mark).toBe(
				"It ended. There "
			)
		}

		// A word the break lies in is left as it is: replacing it would remove the break.
		const split = "<w:p><w:r><w:t>so t</w:t></w:r><w:r><w:lastRenderedPageBreak/><w:t>eh</w:t></w:r></w:p>"

		expect(await textOf(" ", undefined, split)).toBe("so teh ")
	})

	it("corrects text but raises no ordinal where the document's protection allows only styles", async () => {
		const settings = '<w:documentProtection w:formatting="1" w:enforcement="1"/>'
		const open = async (body: string): Promise<DocxEditorSession> => {
			const session = await sessionOf({ body, settings })

			select(session, session.state.doc.child(0).nodeSize - 1)

			return session
		}
		const session = await open(p(""))

		type(session, "On teh 1st ")
		expect(alignments(session.state.doc.child(0))).toEqual([["On the 1st ", undefined]])

		// The word Enter ends.
		expect((await open(p("The 1st"))).autoCorrection(8)).toBeNull()
		expect((await sessionOf({ body: p("The 1st") })).autoCorrection(8)).not.toBeNull()
	})

	it("does nothing with every switch off", async () => {
		expect(await textOf("so teh (c) 1st 1/2 a--b THe ", OFF)).toBe("so teh (c) 1st 1/2 a--b THe ")
		expect(await textOf("so teh (c) THe ", { ...OFF, replace: true })).toBe("so the © THe ")
		expect(await textOf("so teh (c) THe ", { ...OFF, capitalize: true })).toBe("So teh (c) The ")
	})
})
