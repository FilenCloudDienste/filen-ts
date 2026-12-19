import { TextSelection } from "prosemirror-state"
import { describe, expect, it } from "vitest"
import { bytesSource, OpcPackage } from "@filen/office/core/opc"
import { DocxEditorSession, parseDocxEditorCommand } from "@filen/office/core/docx/edit"
import { DocxSpelling, type SpellingChecker } from "@filen/office/core/docx/spelling"
import { saveDocx, writerProof } from "@filen/office/core/docx/write"
import { languageSlot } from "../core/docx/edit/handlers/formatting"
import { paragraphChangeFormat, textFormatChanges } from "../core/docx/review/formatChanges"
import { STYLES_PART, openBytes, type Opened } from "./docxEditFixtures"
import { buildDocx, p } from "./docxSynthetic"

// A paragraph's direction (w:bidi, ECMA-376 Part 1 §17.3.1.6) and the text's language (w:lang §17.3.2.20, w:noProof
// §17.3.2.21): set against what the styles give, resolved, reported, tracked, saved, and read by spelling.

const decoder = new TextDecoder()

const STYLES = STYLES_PART(
	'<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/></w:style>' +
		'<w:style w:type="table" w:styleId="Np"><w:name w:val="Np"/><w:rPr><w:noProof/></w:rPr></w:style>' +
		'<w:style w:type="paragraph" w:styleId="Rtl"><w:name w:val="Rtl"/><w:basedOn w:val="Normal"/><w:pPr><w:bidi/></w:pPr></w:style>' +
		'<w:style w:type="paragraph" w:styleId="German"><w:name w:val="German"/><w:basedOn w:val="Normal"/><w:rPr><w:lang w:val="de-DE"/></w:rPr></w:style>' +
		'<w:style w:type="paragraph" w:styleId="English"><w:name w:val="English"/><w:basedOn w:val="Normal"/><w:rPr><w:lang w:val="en-US"/></w:rPr></w:style>'
)

interface Doc extends Opened {
	readonly session: DocxEditorSession
}

async function open(body: string, tracking = false): Promise<Doc> {
	const opened = await openBytes(
		buildDocx({ body, parts: [STYLES], relationships: [{ id: "rIdS", type: "styles", target: "styles.xml" }] })
	)

	if (tracking) {
		opened.context.identity.author = "Ann"
		opened.context.review.tracking = true
	}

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

	return session.execute(parsed)
}

function attr(session: DocxEditorSession, index: number, name: string): unknown {
	return session.state.doc.child(index).attrs[name]
}

function runXml(text: string, rPr = ""): string {
	return `<w:r>${rPr}<w:t xml:space="preserve">${text}</w:t></w:r>`
}

describe("paragraph direction", () => {
	it("makes paragraphs right to left and back, resolves, reports and saves w:bidi", async () => {
		const doc = await open(p("One") + p("Two"))
		const session = doc.session

		select(session, 2)
		expect(session.snapshot().enabled["paragraph.rightToLeft"]).toBe(true)
		expect(session.snapshot().values.direction).toBe("ltr")
		expect(run(session, { type: "paragraph.rightToLeft" })).toBe(true)
		expect(attr(session, 0, "bidi")).toBe(true)
		expect(attr(session, 1, "bidi")).toBeNull()
		expect(session.formats.paragraph(session.state.doc.child(0)).props.bidi).toBe(true)
		expect(session.snapshot().values.direction).toBe("rtl")
		expect(await saved(doc)).toContain("<w:pPr><w:bidi/></w:pPr>")

		// Again changes nothing; back to left to right removes what the styles do not give.
		expect(run(session, { type: "paragraph.rightToLeft" })).toBe(false)
		expect(run(session, { type: "paragraph.leftToRight" })).toBe(true)
		expect(attr(session, 0, "bidi")).toBeNull()
		expect(await saved(doc)).not.toContain("bidi")

		session.execute({ type: "history.undo" })
		expect(attr(session, 0, "bidi")).toBe(true)
	})

	it("reports paragraphs of both directions as mixed", async () => {
		const doc = await open(p("A", "<w:bidi/>") + p("B"))
		const session = doc.session

		select(session, 2, 5)
		expect(session.snapshot().values.direction).toBe("mixed")
		run(session, { type: "paragraph.leftToRight" })
		expect(session.snapshot().values.direction).toBe("ltr")
		expect(attr(session, 0, "bidi")).toBeNull()
	})

	it("switches off a style's direction explicitly and leaves the style's to it", async () => {
		const doc = await open(p("Styled", '<w:pStyle w:val="Rtl"/>'))
		const session = doc.session

		select(session, 2)
		expect(session.snapshot().values.direction).toBe("rtl")
		run(session, { type: "paragraph.leftToRight" })
		expect(attr(session, 0, "bidi")).toBe(false)
		expect(await saved(doc)).toContain('<w:pPr><w:pStyle w:val="Rtl"/><w:bidi w:val="0"/></w:pPr>')

		run(session, { type: "paragraph.rightToLeft" })
		expect(attr(session, 0, "bidi")).toBeNull()
		expect(await saved(doc)).toContain('<w:pPr><w:pStyle w:val="Rtl"/></w:pPr>')
	})

	it("records the change as w:pPrChange while tracking", async () => {
		const doc = await open(p("Tracked"), true)
		const session = doc.session

		select(session, 2)
		run(session, { type: "paragraph.rightToLeft" })
		expect(paragraphChangeFormat(doc.context, session.story.part, session.state.doc.child(0))).toEqual([{ kind: "bidi", on: true }])
		expect(await saved(doc)).toMatch(/<w:pPr><w:bidi\/><w:pPrChange [^>]*><w:pPr\/><\/w:pPrChange><\/w:pPr>/)
	})
})

describe("language.set", () => {
	it("puts a language in the slot of its script", () => {
		expect(languageSlot("fr-FR")).toBe("latin")
		expect(languageSlot("ar-SA")).toBe("bidi")
		expect(languageSlot("he")).toBe("bidi")
		expect(languageSlot("th-TH")).toBe("bidi")
		expect(languageSlot("ja-JP")).toBe("eastAsia")
		expect(languageSlot("zh-Hant-TW")).toBe("eastAsia")
	})

	it("sets the selection's language, keeps the other slots, reports and saves it", async () => {
		const doc = await open(`<w:p>${runXml("Hello", '<w:rPr><w:lang w:val="en-US"/></w:rPr>')}</w:p>`)
		const session = doc.session

		select(session, 1, 6)
		expect(session.snapshot().values.language).toBe("en-US")
		expect(session.snapshot().values.noProof).toBe("off")
		expect(run(session, { type: "language.set", language: "ar-SA" })).toBe(true)
		expect(session.snapshot().values.language).toBe("ar-SA")
		expect(await saved(doc)).toContain('<w:lang w:val="ar-SA" w:bidi="ar-SA"/>')

		run(session, { type: "language.set", language: "de-DE", noProof: true })
		expect(session.snapshot().values.language).toBe("de-DE")
		expect(session.snapshot().values.noProof).toBe("on")

		const xml = await saved(doc)

		expect(xml).toContain('<w:lang w:val="de-DE" w:bidi="ar-SA"/>')
		expect(xml).toContain("<w:noProof/>")

		run(session, { type: "language.set", language: "de-DE", noProof: false })
		expect(await saved(doc)).not.toContain("noProof")
		expect(run(session, { type: "language.set", language: "de-DE", noProof: false })).toBe(false)
	})

	it("reports an East Asian language set on Latin text, in its own slot and the text's", async () => {
		const doc = await open(`<w:p>${runXml("Hello", '<w:rPr><w:lang w:val="en-US"/></w:rPr>')}</w:p>`)
		const session = doc.session

		select(session, 1, 6)
		run(session, { type: "language.set", language: "ja-JP" })
		expect(session.snapshot().values.language).toBe("ja-JP")
		expect(await saved(doc)).toContain('<w:lang w:val="ja-JP" w:eastAsia="ja-JP"/>')

		run(session, { type: "language.set", language: "de-DE" })
		expect(session.snapshot().values.language).toBe("de-DE")
		expect(await saved(doc)).toContain('<w:lang w:val="de-DE" w:eastAsia="ja-JP"/>')
	})

	it("reports a language set on complex script text from w:bidi", async () => {
		const doc = await open(`<w:p>${runXml("Hello", '<w:rPr><w:rtl/><w:lang w:bidi="ar-SA"/></w:rPr>')}</w:p>`)
		const session = doc.session

		select(session, 1, 6)
		expect(session.snapshot().values.language).toBe("ar-SA")
		run(session, { type: "language.set", language: "en-GB" })
		expect(session.snapshot().values.language).toBe("en-GB")
		expect(await saved(doc)).toContain('<w:lang w:val="en-GB" w:bidi="en-GB"/>')
	})

	it("applies Do not check spelling without a language", async () => {
		const doc = await open(
			`<w:p>${runXml("Hallo ", '<w:rPr><w:lang w:val="de-DE"/></w:rPr>')}${runXml("Hello", '<w:rPr><w:lang w:val="en-US"/></w:rPr>')}</w:p>`
		)
		const session = doc.session

		select(session, 1, 12)
		expect(session.snapshot().values.language).toBe("mixed")
		expect(run(session, { type: "language.set", noProof: true })).toBe(true)
		expect(session.snapshot().values.noProof).toBe("on")
		expect(session.snapshot().values.language).toBe("mixed")

		const xml = await saved(doc)

		expect(xml).toContain('<w:lang w:val="de-DE"/>')
		expect(xml).toContain('<w:lang w:val="en-US"/>')
		expect(xml.match(/<w:noProof\/>/g)).toHaveLength(2)
		expect(parseDocxEditorCommand({ type: "language.set" })).toBeUndefined()
	})

	it("switches a table style's noProof off explicitly", async () => {
		const doc = await open(
			'<w:tbl><w:tblPr><w:tblStyle w:val="Np"/></w:tblPr><w:tblGrid><w:gridCol w:w="4000"/></w:tblGrid>' +
				`<w:tr><w:tc><w:p>${runXml("Cell")}</w:p></w:tc></w:tr></w:tbl><w:p/>`
		)
		const session = doc.session

		select(session, 4, 8)
		expect(run(session, { type: "language.set", noProof: false })).toBe(true)
		expect(await saved(doc)).toContain('<w:noProof w:val="0"/>')
	})

	it("describes a tracked language change and Do not check spelling", async () => {
		const doc = await open(p("Hello"), true)
		const session = doc.session

		select(session, 1, 6)
		run(session, { type: "language.set", language: "en-GB", noProof: true })

		const node = session.state.doc.child(0).child(0)

		expect(textFormatChanges(doc.context, node, undefined)).toEqual([
			{ kind: "language", language: "en-GB" },
			{ kind: "noProof", on: true }
		])
	})

	it("is what spelling checks the text in, and noProof skips it", async () => {
		const doc = await open(`<w:p>${runXml("Haus wrold", '<w:rPr><w:lang w:val="en-US"/></w:rPr>')}</w:p>`)
		const session = doc.session
		const checker = new FixedChecker()
		const spelling = new DocxSpelling(session, checker, { now: () => 0, timers: IMMEDIATE })
		const marked = (): string[] => spelling.marks().map(mark => session.state.doc.textBetween(mark.from, mark.to))

		await settle()
		expect(marked()).toEqual(["Haus", "wrold"])

		select(session, 1, 5)
		run(session, { type: "language.set", language: "de-DE" })
		await settle()
		expect(marked()).toEqual(["wrold"])

		select(session, 6, 11)
		run(session, { type: "language.set", language: "en-US", noProof: true })
		await settle()
		expect(marked()).toEqual([])
		spelling.dispose()
	})

	it("re-checks a restyle that later steps in the same transaction move", async () => {
		const lang = '<w:rPr><w:lang w:val="en-US"/></w:rPr>'
		const doc = await open(`<w:p>${runXml("x", lang)}</w:p><w:p>${runXml("hello", lang)}</w:p><w:p>${runXml("wrold", lang)}</w:p>`)
		const session = doc.session
		const checker = new FixedChecker()
		const spelling = new DocxSpelling(session, checker, { now: () => 0, timers: IMMEDIATE })
		const marked = (): string[] => spelling.marks().map(mark => session.state.doc.textBetween(mark.from, mark.to))

		await settle()
		expect(marked()).toEqual(["x", "wrold"])

		const noProof = session.state.schema.marks["no_proof"]

		if (noProof === undefined) throw new Error("No no_proof mark")

		session.dispatch(session.state.tr.addMark(11, 16, noProof.create({ value: true })).insertText("hello hello ", 1))
		await settle()
		expect(session.state.doc.child(2).textContent).toBe("wrold")
		expect(marked()).toContain("x")
		expect(marked()).not.toContain("wrold")
		spelling.dispose()
	})

	it("re-checks a paragraph whose style changes its language, and again on undo", async () => {
		const doc = await open(p("Haus", '<w:pStyle w:val="English"/>'))
		const session = doc.session
		const checker = new FixedChecker()
		const spelling = new DocxSpelling(session, checker, { now: () => 0, timers: IMMEDIATE })
		const marked = (): string[] => spelling.marks().map(mark => session.state.doc.textBetween(mark.from, mark.to))

		await settle()
		expect(marked()).toEqual(["Haus"])

		select(session, 2)
		expect(run(session, { type: "style.apply", styleId: "German" })).toBe(true)
		expect(attr(session, 0, "styleId")).toBe("German")
		await settle()
		expect(marked()).toEqual([])

		session.execute({ type: "history.undo" })
		expect(attr(session, 0, "styleId")).toBe("English")
		await settle()
		expect(marked()).toEqual(["Haus"])
		spelling.dispose()
	})

	it("checks nothing again after formatting spelling does not read", async () => {
		const lang = '<w:rPr><w:lang w:val="en-US"/></w:rPr>'
		const doc = await open(`<w:p>${runXml("hello wrold", lang)}</w:p><w:p>${runXml("world", lang)}</w:p>`)
		const session = doc.session
		const checker = new FixedChecker()
		const spelling = new DocxSpelling(session, checker, { now: () => 0, timers: IMMEDIATE })
		const size = session.state.doc.content.size

		await settle()
		expect(checker.lookups).toBeGreaterThan(0)

		checker.lookups = 0
		select(session, 0, size)
		expect(run(session, { type: "format.bold" })).toBe(true)
		expect(run(session, { type: "paragraph.rightToLeft" })).toBe(true)
		await settle()
		expect(session.state.doc.child(0).firstChild?.marks.some(mark => mark.type.name === "bold")).toBe(true)
		expect(checker.lookups).toBe(0)
		spelling.dispose()
	})

	it("re-checks an undone mark change that displaced marks of its type", async () => {
		const doc = await open(
			`<w:p>${runXml("wrold ", '<w:rPr><w:noProof w:val="0"/><w:lang w:val="en-US"/></w:rPr>')}${runXml("hello", '<w:rPr><w:lang w:val="en-US"/></w:rPr>')}</w:p>`
		)
		const session = doc.session
		const checker = new FixedChecker()
		const spelling = new DocxSpelling(session, checker, { now: () => 0, timers: IMMEDIATE })
		const marked = (): string[] => spelling.marks().map(mark => session.state.doc.textBetween(mark.from, mark.to))
		const noProof = session.state.schema.marks["no_proof"]

		if (noProof === undefined) throw new Error("No no_proof mark")

		await settle()
		expect(marked()).toEqual(["wrold"])

		const tr = session.state.tr.addMark(1, 12, noProof.create({ value: true }))
		const inverse = tr.steps[0]?.invert(tr.docs[0] ?? session.state.doc)

		if (inverse === undefined) throw new Error("No step")

		expect(inverse.toJSON()).toMatchObject({ stepType: "markSet" })

		session.dispatch(tr)
		await settle()
		expect(marked()).toEqual([])

		session.dispatch(session.state.tr.step(inverse))
		await settle()
		expect(marked()).toEqual(["wrold"])
		spelling.dispose()
	})
})

const WORDS: Readonly<Record<string, ReadonlySet<string>>> = { en: new Set(["hello", "world"]), de: new Set(["haus"]) }

class FixedChecker implements SpellingChecker {
	private readonly cache = new Map<string, boolean>()
	// Verdicts asked for: a pass scanning a paragraph asks for each of its words.
	lookups = 0

	open(): () => void {
		return () => {}
	}

	dictionaryFor(language: string): string | undefined {
		return language.startsWith("en") ? "en" : language.startsWith("de") ? "de" : undefined
	}

	known(dictionary: string, word: string): boolean | undefined {
		this.lookups++

		return this.cache.get(`${dictionary}:${word}`)
	}

	check(dictionary: string, words: Iterable<string>): Promise<void> {
		for (const word of words) this.cache.set(`${dictionary}:${word}`, WORDS[dictionary]?.has(word.toLowerCase()) === true)

		return Promise.resolve()
	}

	suggest(): Promise<readonly string[]> {
		return Promise.resolve([])
	}

	addToDictionary(): Promise<void> {
		return Promise.resolve()
	}

	subscribe(): () => void {
		return () => {}
	}
}

const IMMEDIATE = {
	set: (callback: () => void) => setTimeout(callback, 0),
	clear: (handle: unknown) => {
		clearTimeout(handle as ReturnType<typeof setTimeout>)
	}
}

async function settle(): Promise<void> {
	for (let k = 0; k < 20; k++) await new Promise(resolve => setTimeout(resolve, 0))
}
