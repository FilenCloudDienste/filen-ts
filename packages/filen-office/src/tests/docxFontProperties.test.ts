import type { Node } from "prosemirror-model"
import { TextSelection } from "prosemirror-state"
import { describe, expect, it } from "vitest"
import { bytesSource, OpcPackage } from "@filen/office/core/opc"
import { DocxEditorSession, docxSchema, parseDocxEditorCommand } from "@filen/office/core/docx/edit"
import { saveDocx, writerProof } from "@filen/office/core/docx/write"
import { docxKeyBindings, docxKeyFor } from "../core/docx/edit/keys"
import { resolveChanges, storyReviewIndex } from "../core/docx/review/accept"
import { openBytes, type Opened } from "./docxEditFixtures"
import { NAMESPACES, buildDocx, p } from "./docxSynthetic"

// Character properties beyond the toolbar's (Word's Font dialog), Change Case's explicit cases, Move Up and Down,
// and the keys inserting nonbreaking characters.

const marks = docxSchema.marks
const decoder = new TextDecoder()

interface Doc extends Opened {
	readonly session: DocxEditorSession
}

async function open(body: string): Promise<Doc> {
	const opened = await openBytes(buildDocx({ body }))

	return { ...opened, session: new DocxEditorSession(opened.context, { proof: writerProof(opened.context) }) }
}

async function saved(doc: Doc): Promise<string> {
	const result = await saveDocx({ pkg: doc.pkg, context: doc.context, sessions: [doc.session] })

	if (result.bytes === undefined) throw new Error("No bytes")

	const xml = decoder.decode(await (await OpcPackage.open(bytesSource(result.bytes))).read("word/document.xml"))

	return xml.slice(xml.indexOf("<w:body>") + 8, xml.lastIndexOf("</w:body>"))
}

function select(session: DocxEditorSession, from: number, to: number = from): void {
	session.dispatch(session.state.tr.setSelection(TextSelection.create(session.state.doc, from, to)))
}

function run(session: DocxEditorSession, command: object): boolean {
	const parsed = parseDocxEditorCommand(command)

	if (parsed === undefined) throw new Error(`Invalid ${JSON.stringify(command)}`)

	return session.execute(parsed) === true
}

function markOf(node: Node | null | undefined, name: keyof typeof marks): Record<string, unknown> | undefined {
	return node?.marks.find(mark => mark.type === marks[name])?.attrs
}

function text(session: DocxEditorSession): string {
	return session.state.doc.textBetween(0, session.state.doc.content.size, "\n")
}

function paragraphs(session: DocxEditorSession): string[] {
	const out: string[] = []

	session.state.doc.forEach(node => {
		out.push(node.textContent)
	})

	return out
}

describe("font.set", () => {
	it("parses only valid properties and refuses both of an exclusive pair", () => {
		expect(parseDocxEditorCommand({ type: "font.set", underline: "wave", position: -6 })).toEqual({
			type: "font.set",
			underline: "wave",
			position: -6
		})
		expect(parseDocxEditorCommand({ type: "font.set" })).toBeUndefined()
		expect(parseDocxEditorCommand({ type: "font.set", underline: "zigzag" })).toBeUndefined()
		expect(parseDocxEditorCommand({ type: "font.set", scale: 0 })).toBeUndefined()
		expect(parseDocxEditorCommand({ type: "font.set", scale: 601 })).toBeUndefined()
		expect(parseDocxEditorCommand({ type: "font.set", kern: -1 })).toBeUndefined()
		expect(parseDocxEditorCommand({ type: "font.set", emboss: true, imprint: true })).toBeUndefined()
		expect(parseDocxEditorCommand({ type: "font.set", outline: true, emboss: true })).toBeUndefined()
		expect(parseDocxEditorCommand({ type: "font.set", underlineColor: { kind: "rgb", value: "FF0000" } })).toEqual({
			type: "font.set",
			underlineColor: { kind: "rgb", value: "FF0000" }
		})
	})

	it("keys a theme underline colour as the text colour is, from the file and as just set", async () => {
		const doc = await open(
			'<w:p><w:r><w:rPr><w:u w:val="single" w:color="1F3864" w:themeColor="accent1" w:themeShade="80"/></w:rPr><w:t>Theme</w:t></w:r></w:p>' +
				'<w:p><w:r><w:rPr><w:u w:val="single" w:color="00FF00"/></w:rPr><w:t>Green</w:t></w:r></w:p>' +
				p("Plain")
		)
		const session = doc.session

		select(session, 2)
		expect(session.snapshot().values.underlineColor).toBe("theme:accent1/shade:128")
		expect(session.snapshot().values.underlineColorRgb).toBe("1F3864")
		select(session, 10)
		expect(session.snapshot().values.underlineColor).toBe("00FF00")

		const plain = session.state.doc.child(0).nodeSize + session.state.doc.child(1).nodeSize + 1

		select(session, plain, plain + 5)
		expect(
			run(session, { type: "font.set", underline: "single", underlineColor: { kind: "theme", theme: "accent1", tint: 153 } })
		).toBe(true)

		const values = session.snapshot().values

		expect(values.underlineColor).toBe("theme:accent1/tint:153")
	})

	it("applies underline style and colour, effects, scale, kerning and position, and saves them", async () => {
		const doc = await open(p("Hello world"))
		const session = doc.session

		select(session, 1, 6)
		expect(
			run(session, {
				type: "font.set",
				underline: "dotted",
				underlineColor: { kind: "rgb", value: "FF0000" },
				hidden: true,
				outline: true,
				shadow: true,
				scale: 150,
				kern: 24,
				position: 6,
				spacing: 40
			})
		).toBe(true)

		const node = session.state.doc.nodeAt(1)

		expect(markOf(node, "underline")).toMatchObject({ style: "dotted", value: "FF0000" })
		expect(markOf(node, "vanish")).toEqual({ value: true })
		expect(markOf(node, "scale")).toEqual({ value: 150 })
		expect(markOf(node, "kern")).toEqual({ value: 24 })
		expect(markOf(node, "position")).toEqual({ value: 6 })

		const values = session.snapshot().values

		expect(values.underline).toBe("dotted")
		expect(values.underlineColor).toBe("FF0000")
		expect(values.underlineColorRgb).toBe("FF0000")
		expect(values.hidden).toBe("on")
		expect(values.outline).toBe("on")
		expect(values.shadow).toBe("on")
		expect(values.scale).toBe(150)
		expect(values.kerning).toBe(24)
		expect(values.position).toBe(6)
		expect(values.charSpacing).toBe(40)

		const xml = await saved(doc)

		expect(xml).toContain('<w:u w:val="dotted" w:color="FF0000"/>')
		expect(xml).toContain("<w:vanish/>")
		expect(xml).toContain("<w:outline/>")
		expect(xml).toContain("<w:shadow/>")
		expect(xml).toContain('<w:w w:val="150"/>')
		expect(xml).toContain('<w:kern w:val="24"/>')
		expect(xml).toContain('<w:position w:val="6"/>')
		expect(xml).toContain('<w:spacing w:val="40"/>')
		// In schema order (CT_RPr): outline, shadow, vanish, then spacing, w, kern, position.
		expect(xml).toMatch(
			/<w:outline\/><w:shadow\/><w:vanish\/><w:spacing w:val="40"\/><w:w w:val="150"\/><w:kern w:val="24"\/><w:position w:val="6"\/>/
		)
	})

	it("turns off what an effect excludes, and leaves out what the styles already give", async () => {
		const doc = await open('<w:p><w:r><w:rPr><w:outline/><w:shadow/><w:position w:val="4"/></w:rPr><w:t>Raised</w:t></w:r></w:p>')
		const session = doc.session

		select(session, 1, 7)
		expect(run(session, { type: "font.set", emboss: true, position: 0 })).toBe(true)

		const node = session.state.doc.nodeAt(1)

		expect(markOf(node, "emboss")).toEqual({ value: true })
		expect(markOf(node, "outline")).toBeUndefined()
		expect(markOf(node, "shadow")).toBeUndefined()
		expect(markOf(node, "position")).toBeUndefined()

		const xml = await saved(doc)

		expect(xml).toContain("<w:emboss/>")
		expect(xml).not.toContain("<w:outline")
		expect(xml).not.toContain("<w:position")
	})

	it("reads a file's hidden, raised, scaled and kerned text as editable marks and keeps it on save", async () => {
		const doc = await open(
			'<w:p><w:r><w:rPr><w:imprint/><w:vanish/><w:w w:val="80"/><w:kern w:val="28"/><w:position w:val="-4"/></w:rPr><w:t>Note</w:t></w:r></w:p>'
		)
		const session = doc.session
		const node = session.state.doc.nodeAt(1)

		expect(markOf(node, "vanish")).toEqual({ value: true })
		expect(markOf(node, "imprint")).toEqual({ value: true })
		expect(markOf(node, "scale")).toEqual({ value: 80 })
		expect(markOf(node, "position")).toEqual({ value: -4 })
		select(session, 1, 5)
		expect(session.snapshot().values.hidden).toBe("on")
		expect(session.snapshot().values.position).toBe(-4)
		// Clearing direct formatting takes them away (Word's Ctrl+Space).
		expect(run(session, { type: "format.clear" })).toBe(true)
		expect(session.snapshot().values.hidden).toBe("off")

		const xml = await saved(doc)

		expect(xml).not.toContain("<w:vanish")
		expect(xml).not.toContain("<w:position")
	})

	it("keeps an underline colour without a kind through other formatting", async () => {
		const doc = await open('<w:p><w:r><w:rPr><w:u w:color="FF0000"/></w:rPr><w:t>Plain</w:t></w:r></w:p>')
		const session = doc.session

		select(session, 1, 6)
		expect(session.snapshot().values.underline).toBe("none")
		expect(run(session, { type: "format.bold" })).toBe(true)
		expect(await saved(doc)).toContain('<w:rPr><w:b/><w:bCs/><w:u w:color="FF0000"/></w:rPr>')
		expect(run(session, { type: "format.underline" })).toBe(true)
		expect(session.snapshot().values.underline).toBe("single")
		expect(await saved(doc)).toMatch(/<w:rPr><w:b\/><w:bCs\/><w:u w:val="single"[^>]*\/><\/w:rPr>/)
	})

	it("keeps out-of-range scale and kerning savable when a run is written afresh", async () => {
		for (const [rPr, mark, written] of [
			['<w:w w:val="0"/>', "scale", '<w:w w:val="100"/>'],
			['<w:w w:val="900"/>', "scale", '<w:w w:val="600"/>'],
			['<w:kern w:val="-4"/>', "kern", '<w:kern w:val="0"/>']
		] as const) {
			const doc = await open(`<w:p><w:r><w:rPr>${rPr}</w:rPr><w:t>Odd</w:t></w:r></w:p>`)
			const session = doc.session

			// Untouched, the source's bytes stand.
			expect(await saved(doc)).toContain(rPr)

			// Without its source run (a copy into another part, a tracked formatting change), the run is written from
			// its marks.
			expect(session.dispatch(session.state.tr.removeMark(1, 4, marks.run))).toBe(true)
			expect(markOf(session.state.doc.nodeAt(1), mark)).toBeDefined()
			expect(await saved(doc)).toContain(written)
		}
	})

	it("writes an automatic underline colour over a style's coloured underline", async () => {
		const styles = `<w:styles ${NAMESPACES}><w:style w:type="character" w:styleId="Red"><w:name w:val="Red"/><w:rPr><w:u w:val="single" w:color="FF0000"/></w:rPr></w:style></w:styles>`
		const opened = await openBytes(
			buildDocx({
				body: '<w:p><w:r><w:rPr><w:rStyle w:val="Red"/></w:rPr><w:t>Styled</w:t></w:r></w:p>',
				parts: [
					{
						name: "word/styles.xml",
						contentType: "application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml",
						data: styles
					}
				],
				relationships: [{ id: "rIdS", type: "styles", target: "styles.xml" }]
			})
		)
		const doc = { ...opened, session: new DocxEditorSession(opened.context, { proof: writerProof(opened.context) }) }
		const session = doc.session

		select(session, 1, 7)
		expect(run(session, { type: "font.set", underline: "single", underlineColor: { kind: "auto" } })).toBe(true)
		expect(markOf(session.state.doc.nodeAt(1), "underline")).toMatchObject({ style: "single", value: "auto" })
		expect(await saved(doc)).toContain('<w:u w:val="single" w:color="auto"/>')
	})

	it("toggles hidden text with format.hidden", async () => {
		const doc = await open(p("Secret"))
		const session = doc.session

		select(session, 1, 7)
		expect(run(session, { type: "format.hidden" })).toBe(true)
		expect(markOf(session.state.doc.nodeAt(1), "vanish")).toEqual({ value: true })
		expect(run(session, { type: "format.hidden" })).toBe(true)
		expect(markOf(session.state.doc.nodeAt(1), "vanish")).toBeUndefined()
	})

	it("binds hidden text to Ctrl+Shift+H off Apple platforms only", () => {
		const event = { key: "H", code: "KeyH", ctrlKey: true, metaKey: false, shiftKey: true, altKey: false }
		const run = docxKeyFor(event, docxKeyBindings(false, false), false)

		expect(run?.kind === "command" ? run.command.type : undefined).toBe("format.hidden")
		expect(docxKeyFor({ ...event, ctrlKey: false, metaKey: true }, docxKeyBindings(true, false), true)?.kind).toBe("app")
	})
})

describe("Change Case modes", () => {
	it("changes to sentence case, toggle case and each fixed case", async () => {
		const doc = await open(p("hELLO wORLD. tHIS iS iT! (yes) ok") + p("second LINE"))
		const session = doc.session
		const all = (): void => {
			select(session, 1, session.state.doc.content.size - 1)
		}

		all()
		expect(run(session, { type: "format.changeCase", mode: "toggle" })).toBe(true)
		expect(text(session)).toBe("Hello World. This Is It! (YES) OK\nSECOND line")
		all()
		expect(run(session, { type: "format.changeCase", mode: "sentence" })).toBe(true)
		// A sentence may open with a bracket or a quote.
		expect(text(session)).toBe("Hello world. This is it! (Yes) ok\nSecond line")
		all()
		expect(run(session, { type: "format.changeCase", mode: "upper" })).toBe(true)
		expect(text(session)).toBe("HELLO WORLD. THIS IS IT! (YES) OK\nSECOND LINE")
		all()
		expect(run(session, { type: "format.changeCase", mode: "title" })).toBe(true)
		expect(text(session)).toBe("Hello World. This Is It! (Yes) Ok\nSecond Line")
		all()
		expect(run(session, { type: "format.changeCase", mode: "lower" })).toBe(true)
		expect(text(session)).toBe("hello world. this is it! (yes) ok\nsecond line")
		// A case the text already has changes nothing.
		all()
		expect(run(session, { type: "format.changeCase", mode: "lower" })).toBe(false)
	})

	it("starts no sentence or word at a marker, a deletion or an object inside a paragraph", async () => {
		const r = (value: string): string => `<w:r><w:t xml:space="preserve">${value}</w:t></w:r>`
		const doc = await open(
			`<w:p>${r("hELLO ")}<w:bookmarkStart w:id="0" w:name="_GoBack"/><w:bookmarkEnd w:id="0"/>${r("wORLD.")}</w:p>` +
				`<w:p>${r("tHE ")}<w:del w:id="1" w:author="A" w:date="2026-01-01T00:00:00Z"><w:r><w:delText xml:space="preserve">bROWN </w:delText></w:r></w:del>${r("fOX.")}</w:p>` +
				`<w:p>${r("sEE")}<w:fldSimple w:instr=" PAGE "><w:r><w:t>1</w:t></w:r></w:fldSimple>${r(" tHIS")}<w:proofErr w:type="spellStart"/>${r("iS.")}<w:r><w:tab/></w:r>${r("nEXT")}</w:p>`
		)
		const session = doc.session
		const all = (): void => {
			select(session, 1, session.state.doc.content.size - 1)
		}

		all()
		expect(run(session, { type: "format.changeCase", mode: "sentence" })).toBe(true)
		// The deleted revision keeps its case; the field and the tab show no text here.
		expect(text(session)).toBe("Hello world.\nThe bROWN fox.\nSee thisis.Next")

		const word = await open(`<w:p>${r("hel")}<w:bookmarkStart w:id="0" w:name="a"/><w:bookmarkEnd w:id="0"/>${r("lo world")}</w:p>`)

		select(word.session, 1, word.session.state.doc.content.size - 1)
		expect(run(word.session, { type: "format.changeCase", mode: "title" })).toBe(true)
		expect(text(word.session)).toBe("Hello World")
	})

	it("writes the final sigma at the end of a word only, whatever pieces the word is in", async () => {
		const r = (value: string, props = ""): string => `<w:r>${props}<w:t xml:space="preserve">${value}</w:t></w:r>`
		const bold = "<w:rPr><w:b/></w:rPr>"
		const cases: readonly [body: string, mode: string | undefined, expected: string][] = [
			[p("ΟΔΟΣ ΣΑΣ οδός ΣΟΣτος"), "toggle", "οδος σας ΟΔΌΣ σοσΤΟΣ"],
			[p("ΟΔΟΣ ΩΣ"), "title", "Οδος Ως"],
			[p("ΟΔΟΣ ΩΣ. ΩΣ ΝΑΙ"), "sentence", "Οδος ως. Ως ναι"],
			[p("Σ ΟΔΟΣ’ ΑΣ\u0301"), "lower", "σ οδος’ ας\u0301"],
			[`<w:p>${r("ΟΔΟ")}${r("Σ", bold)}</w:p>`, "lower", "οδος"],
			[`<w:p>${r("ΣΟΣ")}${r("ΤΟΣ", bold)}</w:p>`, "lower", "σοστος"],
			[`<w:p>${r("ΣΟΣ")}${r("ΤΟΣ", bold)}</w:p>`, undefined, "σοστος"],
			[`<w:p>${r("ΣΟΣ")}<w:bookmarkStart w:id="0" w:name="a"/><w:bookmarkEnd w:id="0"/>${r("ΤΟΣ")}</w:p>`, "sentence", "Σοστος"],
			[`<w:p>${r("ΟΔΟΣ")}<w:r><w:tab/></w:r>${r("ΟΔΟΣ")}</w:p>${p("ΟΔΟΣ")}`, "lower", "οδοςοδος\nοδος"],
			// "İ" gets longer; a sigma that is lower case already stays as it is.
			[p("İΟΣ οδοσ ςΑ"), "lower", "i\u0307ος οδοσ ςα"],
			[p("ΟΔΟΣ οδος"), "upper", "ΟΔΟΣ ΟΔΟΣ"]
		]

		for (const [body, mode, expected] of cases) {
			const { session } = await open(body)

			select(session, 1, session.state.doc.content.size - 1)
			expect(run(session, { type: "format.changeCase", ...(mode === undefined ? {} : { mode }) })).toBe(true)
			expect(text(session)).toBe(expected)
		}
	})

	it("reads the word around a selection inside it for the form of a sigma", async () => {
		const r = (value: string, props = ""): string => `<w:r>${props}<w:t xml:space="preserve">${value}</w:t></w:r>`
		const bold = "<w:rPr><w:b/></w:rPr>"
		const deleted = '<w:del w:id="1" w:author="B" w:date="2026-01-01T00:00:00Z"><w:r><w:delText>ΤΟΣ</w:delText></w:r></w:del>'
		const cases: readonly [body: string, from: number, to: number, mode: string | undefined, expected: string][] = [
			[p("ΣΟΣΤΟΣ"), 1, 4, "lower", "σοσΤΟΣ"],
			[p("ΣΟΣΤΟΣ"), 1, 4, undefined, "σοσΤΟΣ"],
			[p("ΣΟΣΤΟΣ"), 1, 4, "title", "ΣοσΤΟΣ"],
			[p("ΟΔΟΣ"), 4, 5, "lower", "ΟΔΟς"],
			[p("ΟΔΟΣ"), 4, 5, "toggle", "ΟΔΟς"],
			[`<w:p>${r("ΣΟΣ", bold)}${r("ΤΟΣ")}</w:p>`, 1, 4, "lower", "σοσΤΟΣ"],
			// What ends the word outside the selection: a space, a tab, the paragraph.
			[p("ΟΔΟΣ ΟΔΟΣ"), 4, 5, "lower", "ΟΔΟς ΟΔΟΣ"],
			[`<w:p>${r("ΟΔΟΣ")}<w:r><w:tab/></w:r>${r("ΟΔΟΣ")}</w:p>`, 1, 5, "lower", "οδοςΟΔΟΣ"],
			[`<w:p>${r("ΟΔΟΣ")}<w:r><w:tab/></w:r>${r("Σ")}</w:p>`, 6, 7, "lower", "ΟΔΟΣσ"],
			[`${p("ΟΔΟΣ")}${p("ΣΑΣ")}`, 7, 8, "lower", "ΟΔΟΣ\nσΑΣ"],
			// Deleted text is no part of the word.
			[`<w:p>${r("ΣΟΣ")}${deleted}</w:p>`, 1, 4, "lower", "σοςΤΟΣ"]
		]

		for (const [body, from, to, mode, expected] of cases) {
			const { session } = await open(body)

			select(session, from, to)
			expect(run(session, { type: "format.changeCase", ...(mode === undefined ? {} : { mode }) })).toBe(true)
			expect(text(session)).toBe(expected)
		}
	})

	it("toggles an accented Greek capital to its lower case", async () => {
		const { session } = await open('<w:p><w:r><w:rPr><w:lang w:val="el-GR"/></w:rPr><w:t>ΌΧΙ</w:t></w:r></w:p>')

		select(session, 1, 4)
		expect(run(session, { type: "format.changeCase", mode: "toggle" })).toBe(true)
		expect(text(session)).toBe("όχι")
	})

	it("keeps the caret at its place in the changed word while changes are tracked, where typing goes on", async () => {
		const deleted = (value: string): string =>
			`<w:del w:id="1" w:author="B" w:date="2026-01-01T00:00:00Z"><w:r><w:delText>${value}</w:delText></w:r></w:del>`
		const piece = (value: string): string => `<w:r><w:t xml:space="preserve">${value}</w:t></w:r>`
		const inserted = (value: string): string => `<w:ins w:id="2" w:author="Ann" w:date="2026-01-01T00:00:00Z">${piece(value)}</w:ins>`
		const live = (session: DocxEditorSession, from: number, to: number): string => {
			let out = ""

			session.state.doc.nodesBetween(from, to, (node, pos) => {
				if (node.isText && markOf(node, "deletion") === undefined)
					out += (node.text ?? "").slice(Math.max(0, from - pos), Math.max(0, to - pos))
			})

			return out
		}
		// The body, the caret, the text not deleted around the caret after each press, and what is deleted first.
		const cases: readonly [body: string, caret: number, presses: readonly string[], erased?: readonly [number, number]][] = [
			[p("Hello world"), 4, ["HEL|LO world", "hel|lo world", "Hel|lo world", "HEL|LO world"]],
			[p("HELLO world"), 4, ["hel|lo world", "Hel|lo world"]],
			// The change ends before the caret.
			[p("hello world"), 4, ["Hel|lo world", "HEL|LO world", "hel|lo world"]],
			[p("HEllo"), 3, ["HE|LLO", "he|llo"]],
			// One letter becomes two.
			[p("Straße"), 6, ["STRAS|SE", "stras|se"]],
			[p("ßAB"), 3, ["SSA|B", "ssa|b"]],
			[`<w:p>${piece("He")}<w:r><w:rPr><w:b/></w:rPr><w:t>llo</w:t></w:r></w:p>`, 5, ["HELL|O", "hell|o", "Hell|o"]],
			// Deleted before: next to the caret, before the word, and inside it.
			[`<w:p>${deleted("x")}${piece("Hello")}</w:p>`, 2, ["|HELLO", "|hello"]],
			[`<w:p>${piece("a ")}${deleted("xy")}${piece("Hello")}</w:p>`, 7, ["a HE|LLO", "a he|llo"]],
			[`<w:p>${piece("He")}${deleted("xy")}${piece("llo")}</w:p>`, 6, ["HEL|LO", "hel|lo"]],
			// Just deleted before the caret by the same author: one change with what the command deletes.
			[p("HELLO world"), 4, ["he|lo world", "He|lo world", "HE|LO world"], [3, 4]],
			[p("Hello world"), 4, ["HE|LO world", "he|lo world"], [3, 4]],
			[p("hELLO"), 4, ["HE|LO", "he|lo", "He|lo"], [3, 4]],
			[p("HELLO"), 5, ["he|o"], [3, 5]],
			[p("HELLO"), 2, ["|ello", "|Ello", "|ELLO"], [1, 2]],
			// Beside the author's own insertion, which is deleted for real.
			[`<w:p>${piece("HELLO")}${inserted("S")}</w:p>`, 4, ["he|los", "He|los"], [3, 4]],
			[`<w:p>${piece("HELLO")}${inserted("S")}</w:p>`, 2, ["|ellos", "|Ellos"], [1, 2]]
		]

		for (const [body, caret, presses, erased] of cases) {
			for (let count = 1; count <= presses.length; count++) {
				const { session } = await open(body)

				session.context.identity.author = "Ann"
				session.context.review.tracking = true

				if (erased !== undefined) expect(session.dispatch(session.state.tr.delete(...erased))).toBe(true)

				select(session, caret)

				for (let k = 0; k < count; k++) expect(run(session, { type: "format.changeCase" }), presses[k]).toBe(true)

				const at = session.state.selection.from
				const expected = presses[count - 1] ?? ""

				expect(session.state.selection.empty).toBe(true)
				expect(`${live(session, 0, at)}|${live(session, at, session.state.doc.content.size)}`).toBe(expected)
				expect(session.dispatch(session.state.tr.insertText("X"))).toBe(true)
				expect(live(session, 0, session.state.doc.content.size)).toBe(expected.replace("|", "X"))
			}
		}
	})

	it("refuses an unknown mode", () => {
		expect(parseDocxEditorCommand({ type: "format.changeCase", mode: "camel" })).toBeUndefined()
	})
})

describe("paragraph.move", () => {
	it("moves the selected paragraphs up and down, keeping the selection on them", async () => {
		const doc = await open(p("One") + p("Two") + p("Three") + p("Four"))
		const session = doc.session

		// Inside "Three".
		select(session, 12)
		expect(run(session, { type: "paragraph.move", direction: -1 })).toBe(true)
		expect(paragraphs(session)).toEqual(["One", "Three", "Two", "Four"])
		expect(session.state.selection.$from.parent.textContent).toBe("Three")
		expect(run(session, { type: "paragraph.move", direction: -1 })).toBe(true)
		expect(paragraphs(session)).toEqual(["Three", "One", "Two", "Four"])
		// Nothing above the first.
		expect(run(session, { type: "paragraph.move", direction: -1 })).toBe(false)

		// "One" and "Two" together, down past "Four".
		const one = session.state.doc.child(0).nodeSize + 1

		select(session, one + 1, one + session.state.doc.child(1).nodeSize + 2)
		expect(run(session, { type: "paragraph.move", direction: 1 })).toBe(true)
		expect(run(session, { type: "paragraph.move", direction: 1 })).toBe(false)
		expect(paragraphs(session)).toEqual(["Three", "Four", "One", "Two"])
		expect(session.state.selection.$from.parent.textContent).toBe("One")
		expect(session.state.selection.$to.parent.textContent).toBe("Two")
		expect(run(session, { type: "history.undo" })).toBe(true)
		expect(paragraphs(session)).toEqual(["Three", "One", "Two", "Four"])

		const xml = await saved(doc)

		expect(xml.indexOf(">Three<")).toBeLessThan(xml.indexOf(">One<"))
		expect(xml.indexOf(">Two<")).toBeLessThan(xml.indexOf(">Four<"))
	})

	it("records the selected paragraph as moved when tracking, keeping the selection on the moved copy", async () => {
		for (const direction of [-1, 1] as const) {
			const doc = await open(p("One") + p("Two") + p("Three"))
			const session = doc.session

			session.context.review.tracking = true
			session.context.identity.author = "Ann"
			// "wo" of "Two".
			select(session, 7, 9)
			expect(run(session, { type: "paragraph.move", direction })).toBe(true)

			const { from, to, $from } = session.state.selection

			expect(session.state.doc.textBetween(from, to)).toBe("wo")
			expect(marks.move_to.isInSet($from.nodeAfter?.marks ?? [])).toBeDefined()

			const xml = await saved(doc)
			const moveFrom = /<w:moveFrom w:id="\d+" w:author="Ann"[^>]*><w:r><w:t>Two<\/w:t><\/w:r><\/w:moveFrom>/
			const moveTo = /<w:moveTo w:id="\d+" w:author="Ann"[^>]*><w:r><w:t>Two<\/w:t><\/w:r><\/w:moveTo>/

			expect(xml).toMatch(moveFrom)
			expect(xml).toMatch(moveTo)
			// The neighbour's text is not recorded at all. Moved down to the body's end, the copy ends with the
			// body's final paragraph mark, which stays plain: the neighbour's mark records the move instead.
			expect(xml).toContain('<w:p><w:r><w:t xml:space="preserve">One</w:t></w:r></w:p>')
			if (direction < 0) {
				expect(xml).toContain('<w:p><w:r><w:t xml:space="preserve">Three</w:t></w:r></w:p>')
				// The moved paragraph marks are the move's sides, as Word writes them.
				expect(xml).toMatch(/<w:p><w:pPr><w:rPr><w:moveTo [^>]*\/><\/w:rPr><\/w:pPr><w:moveToRangeStart /)
				expect(xml).toMatch(/<w:p><w:pPr><w:rPr><w:moveFrom [^>]*\/><\/w:rPr><\/w:pPr><w:moveFromRangeStart /)
			} else {
				expect(xml).toMatch(
					/<w:p><w:pPr><w:rPr><w:moveTo [^>]*\/><\/w:rPr><\/w:pPr><w:r><w:t xml:space="preserve">Three<\/w:t><\/w:r>/
				)
				expect(xml).toMatch(/<w:p><w:moveTo [^>]*><w:r><w:t>Two<\/w:t><\/w:r><\/w:moveTo><w:moveToRangeEnd w:id="\d+"\/><\/w:p>$/)
			}
			if (direction < 0) expect(xml.search(moveTo)).toBeLessThan(xml.indexOf(">One<"))
			else expect(xml.search(moveTo)).toBeGreaterThan(xml.indexOf(">Three<"))

			const names = [...xml.matchAll(/RangeStart w:id="\d+" w:name="([^"]+)"/g)].map(match => match[1])

			expect(names).toHaveLength(2)
			expect(names[0]).toBe(names[1])

			const result = await saveDocx({ pkg: doc.pkg, context: doc.context, sessions: [session] })

			if (result.bytes === undefined) throw new Error("No bytes")

			const reopened = new DocxEditorSession((await openBytes(result.bytes)).context)

			expect(paragraphs(reopened)).toEqual(direction < 0 ? ["Two", "One", "Two", "Three"] : ["One", "Two", "Three", "Two"])
		}
	})

	it("accepts and rejects a tracked paragraph move as a whole", async () => {
		for (const accept of [true, false]) {
			const doc = await open(p("One") + p("Two") + p("Three") + p("Four"))
			const session = doc.session

			session.context.review.tracking = true
			session.context.identity.author = "Ann"
			// "Two" and "Three" together, up past "One".
			select(session, 7, 14)
			expect(run(session, { type: "paragraph.move", direction: -1 })).toBe(true)
			expect(paragraphs(session)).toEqual(["Two", "Three", "One", "Two", "Three", "Four"])
			expect(session.dispatch(resolveChanges(session, storyReviewIndex(session), { all: true }, accept).tr as never)).toBe(true)
			expect(paragraphs(session)).toEqual(accept ? ["Two", "Three", "One", "Four"] : ["One", "Two", "Three", "Four"])
			await expect(saved(doc)).resolves.toBeDefined()
		}
	})

	// Body and table-cell edges: the container's final paragraph mark cannot be removed, so resolving the move
	// gives back exactly the moved or the original paragraphs, with their properties.
	it("resolves a tracked move at a container's end to exactly the moved or the original paragraphs", async () => {
		const jc = (text: string, align: string) => p(text, `<w:jc w:val="${align}"/>`)
		const cell = (body: string) =>
			`<w:tbl><w:tblGrid><w:gridCol w:w="2000"/></w:tblGrid><w:tr><w:tc>${body}</w:tc></w:tr></w:tbl>` + p("After")
		// Each paragraph of the body, or of the table cell, as its text and alignment.
		const read = (session: DocxEditorSession): string[] => {
			const out: string[] = []

			session.state.doc.descendants(node => {
				if (node.type === docxSchema.nodes.table) return true
				if (node.type !== docxSchema.nodes.paragraph)
					return node.type === docxSchema.nodes.table_row || node.type === docxSchema.nodes.table_cell

				if (node.textContent !== "After") out.push(`${node.textContent}:${String(node.attrs["align"])}`)

				return false
			})

			return out
		}
		const body = jc("One", "left") + jc("Two", "center") + jc("Three", "right")
		const cases = [
			// Down past the body's last paragraph, one and two of them.
			{ body, from: "Two", to: "Two", direction: 1, moved: ["One:left", "Three:right", "Two:center"] },
			{ body, from: "One", to: "Two", direction: 1, moved: ["Three:right", "One:left", "Two:center"] },
			// Up from the body's last paragraph, one and two of them.
			{ body: jc("One", "left") + jc("Two", "center"), from: "Two", to: "Two", direction: -1, moved: ["Two:center", "One:left"] },
			{ body, from: "Two", to: "Three", direction: -1, moved: ["Two:center", "Three:right", "One:left"] },
			// Down past a table cell's last paragraph, and up from it.
			{ body: cell(jc("A", "left") + jc("B", "center")), from: "A", to: "A", direction: 1, moved: ["B:center", "A:left"] },
			{ body: cell(jc("A", "left") + jc("B", "center")), from: "B", to: "B", direction: -1, moved: ["B:center", "A:left"] },
			// Paragraphs with the same properties need no property change.
			{ body: cell(p("A") + p("B")), from: "A", to: "A", direction: 1, moved: ["B:null", "A:null"] }
		] as const
		const at = (session: DocxEditorSession, text: string): number => {
			let found = -1

			session.state.doc.descendants((node, pos) => {
				if (found < 0 && node.isText && node.text === text) found = pos + 1

				return found < 0
			})

			return found
		}

		for (const { body, from, to, direction, moved } of cases) {
			for (const accept of [true, false]) {
				const doc = await open(body)
				const session = doc.session
				const original = read(session)

				session.context.review.tracking = true
				session.context.identity.author = "Ann"
				select(session, at(session, from), at(session, to))
				expect(run(session, { type: "paragraph.move", direction })).toBe(true)
				expect(session.state.selection.$from.parent.textContent).toBe(from)
				expect(session.state.selection.$to.parent.textContent).toBe(to)

				// Before resolving, the container's final paragraph mark is recorded as nothing.
				const tracked = await saved(doc)
				const final = tracked.slice(0, body.includes("<w:tbl>") ? tracked.indexOf("</w:tc>") : undefined)

				expect(final.slice(final.lastIndexOf("<w:p>"))).not.toMatch(/<w:rPr><w:(ins|del|moveTo|moveFrom) /)
				expect(session.dispatch(resolveChanges(session, storyReviewIndex(session), { all: true }, accept).tr as never)).toBe(true)
				expect(read(session)).toEqual(accept ? moved : original)

				const xml = await saved(doc)

				expect(xml).not.toMatch(/<w:(ins|del|moveFrom|moveTo|pPrChange) /)
			}
		}
	})

	// A copy moved again changes its move: Accept All gives exactly the paragraphs as shown, Reject All the original.
	it("changes the move when a moved copy is moved again", async () => {
		const cell = (body: string) =>
			`<w:tbl><w:tblGrid><w:gridCol w:w="2000"/></w:tblGrid><w:tr><w:tc>${body}</w:tc></w:tr></w:tbl>` + p("After")
		const read = (session: DocxEditorSession): string[] => {
			const out: string[] = []

			session.state.doc.descendants(node => {
				if (node.type !== docxSchema.nodes.paragraph) return true
				if (node.textContent !== "After") out.push(node.textContent)

				return false
			})

			return out
		}
		// What the markup shows: deleted paragraphs left out.
		const shownText = (session: DocxEditorSession): string[] => {
			const out: string[] = []

			session.state.doc.descendants(node => {
				if (node.type !== docxSchema.nodes.paragraph) return true

				let text = ""

				node.forEach(child => {
					if (child.isText && marks.move_from.isInSet(child.marks) === undefined) text += child.text ?? ""
				})

				if (node.textContent !== "After" && (text !== "" || node.textContent === "")) out.push(text)

				return false
			})

			return out
		}
		const at = (session: DocxEditorSession, text: string): number => {
			let found = -1

			session.state.doc.descendants((node, pos) => {
				if (found < 0 && node.isText && node.text === text) found = pos + 1

				return found < 0
			})

			return found
		}
		const five = ["One", "Two", "Three", "Four", "Five"].map(text => p(text)).join("")
		const three = p("One") + p("Two") + p("Three")
		const cases = [
			{ body: five, text: "Three", moves: [-1, 1], moved: ["One", "Two", "Three", "Four", "Five"] },
			{ body: five, text: "Three", moves: [-1, -1], moved: ["Three", "One", "Two", "Four", "Five"] },
			{ body: five, text: "Three", moves: [1, -1], moved: ["One", "Two", "Three", "Four", "Five"] },
			{ body: five, text: "Three", moves: [1, 1], moved: ["One", "Two", "Four", "Five", "Three"] },
			{ body: five, text: "Three", moves: [-1, -1, 1, 1, 1], moved: ["One", "Two", "Four", "Three", "Five"] },
			// At the body's end.
			{ body: three, text: "Three", moves: [-1, 1], moved: ["One", "Two", "Three"] },
			{ body: three, text: "Three", moves: [-1, -1], moved: ["Three", "One", "Two"] },
			{ body: three, text: "One", moves: [1, 1], moved: ["Two", "Three", "One"] },
			{ body: three, text: "Two", moves: [1, -1, -1], moved: ["Two", "One", "Three"] },
			// In a table cell, and at its end.
			{ body: cell(p("A") + p("B") + p("C")), text: "C", moves: [-1, -1], moved: ["C", "A", "B"] },
			{ body: cell(p("A") + p("B") + p("C")), text: "A", moves: [1, 1], moved: ["B", "C", "A"] },
			{ body: cell(p("A") + p("B") + p("C")), text: "B", moves: [1, -1], moved: ["A", "B", "C"] }
		] as const

		for (const { body, text: moving, moves, moved } of cases) {
			for (const accept of [true, false]) {
				const doc = await open(body)
				const session = doc.session
				const original = read(session)

				session.context.review.tracking = true
				session.context.identity.author = "Ann"
				select(session, at(session, moving))

				for (const direction of moves) {
					expect(run(session, { type: "paragraph.move", direction }), `${moving} ${moves.join()}`).toBe(true)
					// The caret stays on the paragraph shown.
					expect(session.state.selection.$from.parent.textContent).toBe(moving)
					expect(marks.move_from.isInSet(session.state.selection.$from.nodeAfter?.marks ?? [])).toBeUndefined()
				}

				expect(shownText(session)).toEqual(moved)

				const tracked = await saved(doc)

				// A move is never recorded deleted inside another.
				expect(tracked).not.toMatch(/<w:del [^>]*[^/]>(?:(?!<\/w:del>).)*<w:moveTo /)
				expect(tracked).not.toMatch(/<w:moveTo [^>]*[^/]>(?:(?!<\/w:moveTo>).)*<w:del /)

				const outcome = resolveChanges(session, storyReviewIndex(session), { all: true }, accept)

				if (outcome.tr !== null) expect(session.dispatch(outcome.tr)).toBe(true)
				expect(read(session), `${moving} ${moves.join()} ${String(accept)}`).toEqual(accept ? moved : original)
				expect(await saved(doc)).not.toMatch(/<w:(ins|del|moveFrom|moveTo|pPrChange) /)
			}
		}
	})

	it("changes the move of several paragraphs moved again", async () => {
		for (const accept of [true, false]) {
			const doc = await open(["One", "Two", "Three", "Four", "Five"].map(text => p(text)).join(""))
			const session = doc.session

			session.context.review.tracking = true
			session.context.identity.author = "Ann"
			// "Two" and "Three" together, down twice.
			select(session, 7, 14)
			expect(run(session, { type: "paragraph.move", direction: 1 })).toBe(true)
			expect(run(session, { type: "paragraph.move", direction: 1 })).toBe(true)
			expect(session.state.selection.$from.parent.textContent).toBe("Two")
			expect(session.state.selection.$to.parent.textContent).toBe("Three")
			expect(paragraphs(session)).toEqual(["One", "Two", "Three", "Four", "Five", "Two", "Three"])
			expect(session.dispatch(resolveChanges(session, storyReviewIndex(session), { all: true }, accept).tr as never)).toBe(true)
			expect(paragraphs(session)).toEqual(accept ? ["One", "Four", "Five", "Two", "Three"] : ["One", "Two", "Three", "Four", "Five"])
		}
	})

	it("resolves either side of a paragraph move with the other, paragraph marks included", async () => {
		for (const side of ["move_to", "move_from"] as const) {
			for (const accept of [true, false]) {
				const doc = await open(p("One") + p("Two") + p("Three") + p("Four"))
				const session = doc.session

				session.context.review.tracking = true
				session.context.identity.author = "Ann"
				select(session, 12)
				expect(run(session, { type: "paragraph.move", direction: -1 })).toBe(true)

				let id: string | undefined

				session.state.doc.descendants(node => {
					const mark = node.marks.find(found => found.type === marks[side])

					if (mark !== undefined) id = String(mark.attrs["id"])

					return id === undefined
				})

				if (id === undefined) throw new Error("No move")

				expect(session.dispatch(resolveChanges(session, storyReviewIndex(session), { id }, accept).tr as never)).toBe(true)
				expect(paragraphs(session)).toEqual(accept ? ["One", "Three", "Two", "Four"] : ["One", "Two", "Three", "Four"])
				expect(await saved(doc)).not.toMatch(/<w:(ins|del|moveFrom|moveTo|pPrChange) /)
			}
		}
	})

	// Saved and opened again, the move is one read from a file: its paragraph marks are still its sides. At a
	// container's end, the final paragraph's property change is part of the move too.
	it("resolves a paragraph move, saved and opened again or not, by either side or all, and moves its copy again", async () => {
		const jc = (text: string, align: string) => p(text, `<w:jc w:val="${align}"/>`)
		const cell = (body: string) =>
			`<w:tbl><w:tblGrid><w:gridCol w:w="2000"/></w:tblGrid><w:tr><w:tc>${body}</w:tc></w:tr></w:tbl>` + p("After")
		const read = (session: DocxEditorSession): string[] => {
			const out: string[] = []

			session.state.doc.descendants(node => {
				if (node.type !== docxSchema.nodes.paragraph) return true
				if (node.textContent !== "After") out.push(`${node.textContent}:${String(node.attrs["align"])}`)

				return false
			})

			return out
		}
		const at = (session: DocxEditorSession, text: string): number => {
			let found = -1

			session.state.doc.descendants((node, pos) => {
				if (found < 0 && node.isText && node.text === text && marks.move_from.isInSet(node.marks) === undefined) found = pos + 1

				return found < 0
			})

			return found
		}
		const idOf = (session: DocxEditorSession, side: "move_to" | "move_from"): string => {
			let id: string | undefined

			session.state.doc.descendants(node => {
				const mark = node.marks.find(found => found.type === marks[side])

				if (mark !== undefined) id = String(mark.attrs["id"])

				return id === undefined
			})

			if (id === undefined) throw new Error("No move")

			return id
		}
		const reopen = async (doc: Doc): Promise<DocxEditorSession> => {
			const result = await saveDocx({ pkg: doc.pkg, context: doc.context, sessions: [doc.session] })

			if (result.bytes === undefined) throw new Error("No bytes")

			const opened = await openBytes(result.bytes)
			const session = new DocxEditorSession(opened.context, { proof: writerProof(opened.context) })

			session.context.review.tracking = true
			session.context.identity.author = "Ann"

			return session
		}
		const four = jc("One", "left") + jc("Two", "center") + jc("Three", "right") + jc("Four", "left")
		const three = jc("One", "left") + jc("Two", "center") + jc("Three", "right")
		const cases = [
			{ body: four, text: "Three", direction: -1, moved: ["One:left", "Three:right", "Two:center", "Four:left"] },
			// At the body's end, down and up.
			{ body: three, text: "Two", direction: 1, moved: ["One:left", "Three:right", "Two:center"] },
			{ body: three, text: "Three", direction: -1, moved: ["One:left", "Three:right", "Two:center"] },
			// At a table cell's end.
			{ body: cell(jc("A", "left") + jc("B", "center")), text: "A", direction: 1, moved: ["B:center", "A:left"] },
			{ body: cell(jc("A", "left") + jc("B", "center")), text: "B", direction: -1, moved: ["B:center", "A:left"] }
		] as const

		for (const { body, text: moving, direction, moved } of cases) {
			for (const scope of ["move_to", "move_from", "all"] as const) {
				for (const [reopened, accept] of [
					[false, true],
					[false, false],
					[true, true],
					[true, false]
				] as const) {
					const doc = await open(body)
					const original = read(doc.session)

					doc.session.context.review.tracking = true
					doc.session.context.identity.author = "Ann"
					select(doc.session, at(doc.session, moving))
					expect(run(doc.session, { type: "paragraph.move", direction })).toBe(true)

					const session = reopened ? await reopen(doc) : doc.session
					const label = `${moving} ${String(direction)} ${scope} ${String(reopened)} ${String(accept)}`
					const outcome = resolveChanges(
						session,
						storyReviewIndex(session),
						scope === "all" ? { all: true } : { id: idOf(session, scope) },
						accept
					)

					if (outcome.tr !== null) expect(session.dispatch(outcome.tr)).toBe(true)
					expect(read(session), label).toEqual(accept ? moved : original)
					// Nothing of the move is left.
					expect(resolveChanges(session, storyReviewIndex(session), { all: true }, true).tr, label).toBeNull()
				}
			}

			// The copy moved again after opening: back to where it came from, no move stays.
			const doc = await open(body)
			const original = read(doc.session)

			doc.session.context.review.tracking = true
			doc.session.context.identity.author = "Ann"
			select(doc.session, at(doc.session, moving))
			expect(run(doc.session, { type: "paragraph.move", direction })).toBe(true)

			const session = await reopen(doc)

			select(session, at(session, moving))
			expect(run(session, { type: "paragraph.move", direction: -direction })).toBe(true)
			expect(read(session)).toEqual(original)
			expect(resolveChanges(session, storyReviewIndex(session), { all: true }, true).tr).toBeNull()
		}

		// Moved twice the same way, opened between: Accept All gives the paragraphs as shown, Reject All the original.
		for (const accept of [true, false]) {
			const doc = await open(four)
			const original = read(doc.session)

			doc.session.context.review.tracking = true
			doc.session.context.identity.author = "Ann"
			select(doc.session, at(doc.session, "Three"))
			expect(run(doc.session, { type: "paragraph.move", direction: -1 })).toBe(true)

			const session = await reopen(doc)

			select(session, at(session, "Three"))
			expect(run(session, { type: "paragraph.move", direction: -1 })).toBe(true)
			expect(session.dispatch(resolveChanges(session, storyReviewIndex(session), { all: true }, accept).tr as never)).toBe(true)
			expect(read(session)).toEqual(accept ? ["Three:right", "One:left", "Two:center", "Four:left"] : original)
		}
	})

	// A move cannot hold another: such paragraphs, and a move whose side would end its container without a plain
	// paragraph mark before it, are not moved while tracking.
	it("does not move another author's moved copy, or what a move's records stand in", async () => {
		const cell = (body: string) =>
			`<w:tbl><w:tblGrid><w:gridCol w:w="2000"/></w:tblGrid><w:tr><w:tc>${body}</w:tc></w:tr></w:tbl>` + p("After")
		const at = (session: DocxEditorSession, text: string): number => {
			let found = -1

			session.state.doc.descendants((node, pos) => {
				if (found < 0 && node.isText && node.text === text && marks.move_from.isInSet(node.marks) === undefined) found = pos + 1

				return found < 0
			})

			return found
		}
		const cases = [
			// Bob moving Ann's copy.
			{ body: p("One") + p("Two") + p("Three") + p("Four"), first: "Three", second: { author: "Bob", text: "Three", direction: 1 } },
			// The paragraph whose mark records the source of a move ending the body.
			{ body: p("One") + p("Two") + p("Three"), first: "Three", second: { author: "Ann", text: "Two", direction: -1 } },
			// A cell's last paragraph, after a moved source: its side would end the cell with nothing to record it.
			{ body: cell(p("A") + p("B") + p("C")), first: "B", second: { author: "Ann", text: "C", direction: -1 } }
		] as const

		for (const { body, first, second } of cases) {
			const doc = await open(body)
			const session = doc.session

			session.context.review.tracking = true
			session.context.identity.author = "Ann"
			select(session, at(session, first))
			expect(run(session, { type: "paragraph.move", direction: -1 })).toBe(true)

			const before = session.state.doc

			session.context.identity.author = second.author
			select(session, at(session, second.text))
			expect(run(session, { type: "paragraph.move", direction: second.direction }), second.text).toBe(false)
			expect(session.state.doc.eq(before)).toBe(true)
		}
	})

	// At a container's end only a move is recorded: an equation (whose deletion is recorded inside it) or an
	// empty paragraph is not moved there or from there while tracking.
	it("does not move an equation's or an empty paragraph to or from a container's end", async () => {
		const cell = (body: string) =>
			`<w:tbl><w:tblGrid><w:gridCol w:w="2000"/></w:tblGrid><w:tr><w:tc>${body}</w:tc></w:tr></w:tbl>` + p("After")
		const math = (text: string) => `<w:p><w:r><w:t>${text}</w:t></w:r><m:oMath><m:r><m:t>x</m:t></m:r></m:oMath></w:p>`
		const empty = "<w:p/>"
		const cases = [
			{ body: p("One") + math("Two") + p("Three"), index: 1, direction: 1 },
			{ body: p("One") + p("Two") + math("Three"), index: 2, direction: -1 },
			{ body: p("One") + p("Two") + empty, index: 2, direction: -1 },
			{ body: p("One") + empty + p("Three"), index: 1, direction: 1 },
			{ body: cell(p("A") + math("B") + p("C")), index: 1, direction: 1 },
			{ body: cell(p("A") + p("B") + math("C")), index: 2, direction: -1 },
			{ body: cell(p("A") + p("B") + empty), index: 2, direction: -1 },
			{ body: cell(p("A") + empty + p("C")), index: 1, direction: 1 }
		] as const
		// The inside of the paragraph at `index` of the body, or of the table cell.
		const inside = (session: DocxEditorSession, index: number): number => {
			const doc = session.state.doc
			const table = doc.firstChild?.type === docxSchema.nodes.table ? doc.firstChild : null
			// Body start, else the cell's content: table, row and cell starts.
			const container = table?.firstChild?.firstChild ?? doc
			let pos = table === null ? 0 : 3

			for (let k = 0; k < index; k++) pos += container.child(k).nodeSize

			return pos + 1
		}

		for (const { body, index, direction } of cases) {
			const doc = await open(body)
			const session = doc.session
			const before = session.state.doc

			session.context.review.tracking = true
			session.context.identity.author = "Ann"
			select(session, inside(session, index))
			expect(run(session, { type: "paragraph.move", direction }), body).toBe(false)
			expect(session.state.doc.eq(before)).toBe(true)

			// Untracked, it moves.
			session.context.review.tracking = false
			expect(run(session, { type: "paragraph.move", direction }), body).toBe(true)
		}
	})

	it("takes back a moved copy and its move in one undo step", async () => {
		const doc = await open(p("One") + p("Two") + p("Three"))
		const session = doc.session

		session.context.review.tracking = true
		session.context.identity.author = "Ann"
		select(session, 12)
		expect(run(session, { type: "paragraph.move", direction: -1 })).toBe(true)

		const once = session.state.doc

		expect(run(session, { type: "paragraph.move", direction: -1 })).toBe(true)
		expect(paragraphs(session)).toEqual(["Three", "One", "Two", "Three"])
		expect(run(session, { type: "history.undo" })).toBe(true)
		expect(session.state.doc.eq(once)).toBe(true)
		expect(run(session, { type: "history.undo" })).toBe(true)
		expect(paragraphs(session)).toEqual(["One", "Two", "Three"])
	})

	it("does not move part of a moved copy", async () => {
		const doc = await open(p("One") + p("Two") + p("Three") + p("Four"))
		const session = doc.session

		session.context.review.tracking = true
		session.context.identity.author = "Ann"
		// "Two" and "Three" together, up past "One"; then "Two"'s copy alone.
		select(session, 7, 14)
		expect(run(session, { type: "paragraph.move", direction: -1 })).toBe(true)

		const before = session.state.doc

		select(session, 3)
		expect(session.state.selection.$from.parent.textContent).toBe("Two")
		expect(run(session, { type: "paragraph.move", direction: 1 })).toBe(false)
		expect(session.state.doc.eq(before)).toBe(true)
	})

	it("does not move a paragraph holding a section break", async () => {
		const doc = await open(
			p("One") + '<w:p><w:pPr><w:sectPr><w:type w:val="nextPage"/></w:sectPr></w:pPr><w:r><w:t>Two</w:t></w:r></w:p>' + p("Three")
		)
		const session = doc.session

		select(session, 2)
		expect(run(session, { type: "paragraph.move", direction: 1 })).toBe(false)
		select(session, session.state.doc.child(0).nodeSize + session.state.doc.child(1).nodeSize + 2)
		expect(run(session, { type: "paragraph.move", direction: -1 })).toBe(false)
		expect(paragraphs(session)).toEqual(["One", "Two", "Three"])
	})

	it("binds Alt+Shift+Up and Down, Control+Shift+Up and Down on Apple platforms", () => {
		const up = { key: "ArrowUp", code: "ArrowUp", ctrlKey: false, metaKey: false, shiftKey: true, altKey: true }
		const command = (event: typeof up, apple: boolean) => {
			const found = docxKeyFor(event, docxKeyBindings(apple, false), apple)

			return found?.kind === "command" ? found.command : undefined
		}

		expect(command(up, false)).toEqual({ type: "paragraph.move", direction: -1 })
		expect(command({ ...up, key: "ArrowDown", code: "ArrowDown" }, false)).toEqual({ type: "paragraph.move", direction: 1 })
		expect(command({ ...up, altKey: false, ctrlKey: true }, true)).toEqual({ type: "paragraph.move", direction: -1 })
	})
})

describe("nonbreaking characters", () => {
	it("inserts a nonbreaking space with Ctrl+Shift+Space off Apple platforms", async () => {
		const doc = await open(p("ab"))
		const session = doc.session
		const found = docxKeyFor(
			{ key: " ", code: "Space", ctrlKey: true, metaKey: false, shiftKey: true, altKey: false },
			docxKeyBindings(false, false),
			false
		)

		expect(found?.kind).toBe("command")

		if (found?.kind !== "command") return

		select(session, 2)
		expect(session.execute(found.command)).toBe(true)
		expect(text(session)).toBe("a b")
		// On a Mac Cmd+Shift+Space stays clear formatting.
		const apple = docxKeyFor(
			{ key: " ", code: "Space", ctrlKey: false, metaKey: true, shiftKey: true, altKey: false },
			docxKeyBindings(true, false),
			true
		)

		expect(apple?.kind === "command" ? apple.command.type : undefined).toBe("format.clear")
	})

	it("inserts a nonbreaking hyphen through its rebindable key", async () => {
		const doc = await open(p("ab"))
		const session = doc.session
		const found = docxKeyFor(
			{ key: "_", code: "Minus", ctrlKey: true, metaKey: false, shiftKey: true, altKey: true },
			{ ...docxKeyBindings(false, false), "insert.nonBreakingHyphen": "mod+alt+shift+minus" },
			false
		)

		if (found?.kind !== "command") throw new Error("Unbound")

		select(session, 2)
		expect(session.execute(found.command)).toBe(true)
		expect(session.state.doc.child(0).child(1).type).toBe(docxSchema.nodes.hyphen)
		expect(await saved(doc)).toContain("<w:noBreakHyphen/>")
	})
})
