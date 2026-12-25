import { strFromU8, strToU8, unzipSync } from "fflate"
import type { Node } from "prosemirror-model"
import { NodeSelection, TextSelection } from "prosemirror-state"
import { describe, expect, it } from "vitest"
import type { DocxEditorCommand } from "@filen/office/core/docx/edit"
import { readRtf } from "../core/rtf/index"
import { encodeText } from "../core/rtf/write/encode"
import { openRtfSource, proveRtf, writeRtf, type RtfSource } from "../core/rtf/write/writer"
import { editRtf, editsOf, latin1, paragraphs, PNG, saveRtf, scriptedEdits, type RtfEditing } from "./rtfWriteFixtures"
import { budget, cpuMs } from "./timing"

async function bodyXml(bytes: Uint8Array): Promise<string> {
	const read = await readRtf(bytes)

	if (!read.ok) throw new Error(read.reason)

	return strFromU8(unzipSync(read.docx)["word/document.xml"] ?? new Uint8Array())
}

function text(xml: string): string {
	return [...xml.matchAll(/<w:p[ >].*?<\/w:p>|<w:p\/>/gu)]
		.map(paragraph => [...paragraph[0].matchAll(/<w:t(?: [^>]*)?>([^<]*)<\/w:t>/gu)].map(match => match[1]).join(""))
		.join("\n")
}

const DOC = latin1(
	"{\\rtf1\\ansi\\ansicpg1252\\deff0{\\fonttbl{\\f0\\froman Times New Roman;}{\\f1\\fswiss Arial;}}{\\colortbl;\\red255\\green0\\blue0;}" +
		"\\pard\\plain\\f0\\fs24 First paragraph here\\par\n" +
		"\\pard\\plain\\f0\\fs24 Second {\\b bold} paragraph\\par\n" +
		"\\pard\\plain\\f1\\fs20\\cf1 Third one in red\\par\n" +
		"\\pard\\plain\\f0\\fs24 Fourth paragraph text\\par\n" +
		"\\trowd\\trgaph108\\trleft-108\\cellx3000\\cellx6000\\pard\\plain\\intbl A1 cell\\cell B1 cell\\cell\\row\n" +
		"\\pard\\plain\\f0\\fs24 Fifth caf\\'e9 paragraph\\par\n" +
		"}"
)

// Enough paragraphs and a table for every scripted edit.
const SCRIPT = latin1(
	"{\\rtf1\\ansi\\ansicpg1252\\deff0{\\fonttbl{\\f0\\froman Times New Roman;}}" +
		["one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "eleven"]
			.map(word => `\\pard\\plain\\f0\\fs24 Paragraph ${word} of the script\\par\n`)
			.join("") +
		"\\trowd\\trgaph108\\trleft-108\\cellx3000\\cellx6000\\pard\\plain\\intbl A1 cell\\cell B1 cell\\cell\\row\n" +
		"\\trowd\\trgaph108\\trleft-108\\cellx3000\\cellx6000\\pard\\plain\\intbl A2 cell\\cell B2 cell\\cell\\row\n" +
		"\\pard\\plain\\f0\\fs24 Paragraph twelve stays as it was\\par\n}"
)

describe("RTF text encoding", () => {
	it("escapes RTF syntax and writes other characters as \\uN with an ANSI fallback, or ? where the code page has none", () => {
		expect(encodeText("a\\b{c}", 1252).rtf).toBe("a\\\\b\\{c\\}")
		expect(encodeText("é€", 1252)).toEqual({ rtf: "\\u233\\'e9\\u8364\\'80", unicode: true })
		expect(encodeText("Ж", 1252).rtf).toBe("\\u1046?")
		expect(encodeText("Ж", 1251).rtf).toBe("\\u1046\\'c6")
		// Past U+7FFF a signed value; past U+FFFF the UTF-16 pair.
		expect(encodeText("", 1252).rtf).toBe("\\u-3913?")
		expect(encodeText("😀", 1252).rtf).toBe("\\u-10179?\\u-8704?")
	})
})

describe("RTF writer", () => {
	it("writes an untouched document byte for byte", async () => {
		const editing = await editRtf(DOC)
		const written = await saveRtf(editing)

		expect(written.bytes).toEqual(DOC)
	})

	it("keeps unchanged paragraphs' bytes and writes an edited one in full that reads back as edited", async () => {
		const editing = await editRtf(DOC)
		const session = editing.session
		const first = paragraphs(session.state.doc)[0]

		if (first === undefined) throw new Error("no paragraph")

		expect(session.dispatch(session.state.tr.insertText("New ", first.pos + 1))).toBe(true)

		const written = await saveRtf(editing)
		const out = strFromU8(written.bytes, true)

		expect(written.written).toBe(1)
		expect(out).toContain("\\pard\\plain\\f0\\fs24 Second {\\b bold} paragraph\\par\n")
		expect(out).toContain("{\\colortbl;\\red255\\green0\\blue0;}")
		expect(text(await bodyXml(written.bytes))).toBe(
			"New First paragraph here\nSecond bold paragraph\nThird one in red\nFourth paragraph text\nA1 cell\nB1 cell\nFifth café paragraph"
		)
	})

	// The header's tables the file lacks and a block before its first are written at the same place.
	it.each([
		[{ type: "list.bullet" }, "<w:numPr>"],
		[{ type: "list.numbered" }, "<w:numPr>"],
		[{ type: "style.set", style: "heading1" }, "<w:pStyle "],
		[{ type: "color.text", color: { kind: "rgb", value: "00B050" } }, 'w:val="00B050"'],
		[{ type: "comment.add", text: "Remark" }, "<w:commentReference "]
	] as unknown as readonly (readonly [DocxEditorCommand, string])[])(
		"writes missing header tables before a block written in before the table a document starts with: %j",
		async (command, want) => {
			const row = (a: string, b: string): string => `\\trowd\\cellx3000\\cellx6000\\pard\\intbl ${a}\\cell ${b}\\cell\\row `
			const bytes = latin1(`{\\rtf1\\ansi\\deff0{\\fonttbl{\\f0 Arial;}}${row("A1", "B1")}${row("A2", "B2")}\\pard After\\par}`)

			for (const first of [{ type: "table.split" }, { type: "table.toText", separator: "tab" }] as DocxEditorCommand[]) {
				const editing = await editRtf(bytes)
				const { session } = editing
				const at = (): number => {
					let first = -1

					session.state.doc.descendants((node, pos) => {
						if (first < 0 && node.type.name === "paragraph") first = pos + 1
					})

					return first
				}
				const select = (length: number): boolean =>
					session.dispatch(session.state.tr.setSelection(TextSelection.create(session.state.doc, at(), at() + length)))

				select(0)
				expect(await editing.editor.execute(first)).toBe(true)
				if (first.type === "table.split") session.dispatch(session.state.tr.insertText("New", at()))
				select(2)
				expect(await editing.editor.execute(command)).toBe(true)

				const reread = await bodyXml((await saveRtf(editing)).bytes)

				expect(reread).toContain(want)
				expect(text(reread)).toBe(first.type === "table.split" ? "New\nA1\nB1\nA2\nB2\nAfter" : "A1B1\nA2B2\nAfter")
			}
		}
	)

	it("keeps a cell ending in a nested table byte for byte when another cell of its row is edited", async () => {
		const nested = "\\pard\\intbl\\itap2 N1\\nestcell{\\*\\nesttableprops\\trowd\\cellx2000\\nestrow}"
		const bytes = latin1(
			"{\\rtf1\\ansi\\ansicpg1252\\deff0{\\fonttbl{\\f0\\froman Times New Roman;}}" +
				`\\trowd\\cellx3000\\cellx6000\\pard\\intbl A1 cell\\cell${nested}\\row\\pard After\\par}`
		)
		const editing = await editRtf(bytes)
		const session = editing.session
		const a1 = paragraphs(session.state.doc, true).find(paragraph => paragraph.node.textContent === "A1 cell")

		if (a1 === undefined) throw new Error("no A1")

		expect(session.dispatch(session.state.tr.insertText("New ", a1.pos + 1))).toBe(true)

		const written = await saveRtf(editing)
		const out = strFromU8(written.bytes, true)

		// The cell's synthetic last paragraph (after its nested table) pairs with itself: nothing new is written there.
		expect(written.written).toBe(1)
		expect(out).toContain(`${nested}\\row`)
		expect(out).not.toContain("{\\pard\\plain\\intbl\\cell}")
		expect(out).toContain("New A1 cell")
	})

	it("writes the scripted edits so that the file reads back as the edit made it", async () => {
		const editing = await editRtf(SCRIPT)
		const done = await scriptedEdits(editing)

		expect(done).toEqual([
			"type",
			"format",
			"delete",
			"row",
			"list",
			"heading",
			"table",
			"merge",
			"nested",
			"section",
			"page",
			"picture"
		])

		const written = await saveRtf(editing)
		const out = strFromU8(written.bytes, true)

		expect(written.rounds).toBeGreaterThanOrEqual(1)
		// A heading style added to the style sheet; a table with borders, cells merged (one cell over the edge the row
		// below keeps), a table nested in a cell; a section break and the page set up again; a PNG in \shppict with its
		// metafile copy.
		expect(out).toMatch(/\{\\s\d+\\sbasedon0\\snext0[^}]*heading 1;\}/u)
		expect(out).toContain("\\trbrdrt\\brdrs\\brdrw10")
		expect(out).toContain("\\clwWidth6108\\cellx6000{")
		expect(out).not.toContain("\\clmrg")
		expect(out).toContain("{\\*\\nesttableprops\\trowd")
		expect(out).toContain("\\sect")
		expect(out).toContain("\\lndscpsxn")
		expect(out).toContain("\\cols2")
		expect(out).toContain("{\\*\\shppict{\\pict{\\*\\picprop{\\sp{\\sn wzDescription}{\\sv Three dots}}}\\pngblip")
		expect(out).toContain("{\\nonshppict{\\pict\\wmetafile8")
		// Untouched paragraphs keep their bytes.
		expect(out).toContain("\\pard\\plain\\f0\\fs24 Paragraph twelve stays as it was\\par\n")
	})

	it("adds a colour the source has not to the end of its colour table", async () => {
		const editing = await editRtf(DOC)
		const session = editing.session
		const first = paragraphs(session.state.doc)[0]

		if (first === undefined) throw new Error("no paragraph")

		session.dispatch(session.state.tr.setSelection(TextSelection.create(session.state.doc, first.pos + 1, first.pos + 6)))
		expect(session.execute({ type: "color.text", color: { kind: "rgb", value: "00B050" } })).toBe(true)

		const out = strFromU8((await saveRtf(editing)).bytes, true)

		expect(out).toContain("{\\colortbl;\\red255\\green0\\blue0;\\red0\\green176\\blue80;}")
		expect(out).toContain("\\cf2")
	})

	it("proves every paragraph of a plain document writable", async () => {
		const editing = await editRtf(DOC)
		const proof = await proveRtf(editing.source)

		expect(proof.locked).toEqual([])
		expect(proof.written).toBeGreaterThan(0)
	})

	it("writes the track-changes switch as \\revisions after the header, and removes every one when it is turned off", async () => {
		const editing = await editRtf(DOC)

		editing.opened.context.review.tracking = true

		const on = (await saveRtf(editing)).bytes
		const onText = strFromU8(on, true)

		expect(onText).toContain("{\\colortbl;\\red255\\green0\\blue0;}\\revisions")
		expect(onText.replace("\\revisions", "")).toBe(strFromU8(DOC, true))

		const reread = await editRtf(on)

		expect(reread.opened.context.review.tracking).toBe(true)
		reread.opened.context.review.tracking = false
		expect((await saveRtf(reread)).bytes).toEqual(DOC)
	})

	it("writes tracked typing and a tracked paragraph split as revision marks, the new mark's at its \\par", async () => {
		const editing = await editRtf(DOC)
		const session = editing.session
		const first = paragraphs(session.state.doc)[0]

		if (first === undefined) throw new Error("no paragraph")

		editing.opened.context.review.tracking = true
		expect(session.dispatch(session.state.tr.insertText("New ", first.pos + 1))).toBe(true)
		expect(session.dispatch(session.state.tr.split(first.pos + 5))).toBe(true)

		const written = await saveRtf(editing)
		const out = strFromU8(written.bytes, true)
		const xml = await bodyXml(written.bytes)

		expect(out).toContain("\\revisions")
		expect(out).toMatch(/\\revised\\revauth\d+\\revdttm\d+ New\b/u)
		expect(xml).toMatch(/<w:pPr><w:rPr><w:ins w:id="\d+" w:author="Filen" w:date="[^"]+"\/>/u)
		expect(text(xml).split("\n").slice(0, 3)).toEqual(["New ", "First paragraph here", "Second bold paragraph"])
	})

	it("writes the tracked deletion of a paragraph break the author has just added over its insertion", async () => {
		const editing = await editRtf(DOC)
		const { session, opened } = editing
		const [first] = paragraphs(session.state.doc)

		if (first === undefined) throw new Error("no paragraph")

		opened.context.review.tracking = true
		expect(session.dispatch(session.state.tr.split(first.pos + 6))).toBe(true)
		// "st", the break and " p".
		expect(session.dispatch(session.state.tr.delete(first.pos + 4, first.pos + 10))).toBe(true)

		const { bytes } = await saveRtf(editing)
		const xml = await bodyXml(bytes)

		expect(strFromU8(bytes, true)).toMatch(/\\revised\\revauth\d+\\revdttm\d+\\deleted\\revauthdel\d+\\revdttmdel\d+/u)
		expect(xml).toMatch(/<w:rPr><w:ins w:id="\d+" w:author="Filen" [^>]*\/><w:del w:id="\d+" w:author="Filen" [^>]*\/>/u)

		// Accepted or rejected, the two are one paragraph again.
		for (const type of ["review.acceptAll", "review.rejectAll"] as const) {
			const back = await editRtf(bytes)

			expect(await back.editor.execute({ type })).toBe(true)
			expect(paragraphs(back.session.state.doc)[0]?.node.textContent).toBe(
				type === "review.acceptAll" ? "Firaragraph here" : "First paragraph here"
			)
			await expect(saveRtf(back)).resolves.toBeDefined()
		}
	})

	it("writes tracked formatting, paragraph, cell and page changes as old properties that read back as the changes", async () => {
		const editing = await editRtf(DOC)
		const session = editing.session
		const body = paragraphs(session.state.doc)
		const second = body[1]
		const third = body[2]
		const cell = paragraphs(session.state.doc, true)[0]

		if (second === undefined || third === undefined || cell === undefined) throw new Error("no paragraphs")

		editing.opened.context.review.tracking = true
		session.dispatch(session.state.tr.setSelection(TextSelection.create(session.state.doc, second.pos + 1, second.pos + 7)))
		expect(session.execute({ type: "color.text", color: { kind: "rgb", value: "00B050" } })).toBe(true)
		session.dispatch(session.state.tr.setSelection(TextSelection.create(session.state.doc, third.pos + 1)))
		expect(session.execute({ type: "align.center" })).toBe(true)
		expect(await editing.editor.execute({ type: "page.setup", orientation: "landscape" })).toBe(true)
		session.dispatch(session.state.tr.setSelection(TextSelection.create(session.state.doc, cell.pos + 1)))
		expect(session.execute({ type: "table.cell.vAlign", align: "center" })).toBe(true)

		const written = await saveRtf(editing)
		const out = strFromU8(written.bytes, true)
		const xml = await bodyXml(written.bytes)

		expect(out).toMatch(/\{\\\*\\oldcprops\\plain[^}]*\\crauth\d+\\crdate\d+\}/u)
		expect(out).toMatch(/\{\\\*\\oldpprops\\pard[^}]*\\prauth\d+\\prdate\d+\}/u)
		expect(out).toMatch(/\{\\\*\\oldtprops\\trowd[^}]*\\trauth\d+\\trdate\d+\}/u)
		expect(out).toMatch(/\{\\\*\\oldsprops\\sectd[^}]*\\srauth\d+\\srdate\d+\}/u)
		expect(xml).toMatch(/<w:rPrChange w:id="\d+" w:author="Filen" w:date="[^"]+"><w:rPr>(?:(?!<\/w:rPr>).)*<\/w:rPr><\/w:rPrChange>/u)
		expect(xml).toMatch(/<w:jc w:val="center"\/>(?:<w:rPr>.*?<\/w:rPr>)?<w:pPrChange w:id="\d+" w:author="Filen"/u)
		expect(xml).toMatch(/<w:vAlign w:val="center"\/><w:tcPrChange w:id="\d+" w:author="Filen" w:date="[^"]+"><w:tcPr>/u)
		expect(xml).toMatch(/<w:pgSz w:w="15840" w:h="12240" w:orient="landscape"\/>.*<w:sectPrChange w:id="\d+" w:author="Filen"/u)
		// Untouched paragraphs keep their bytes.
		expect(out).toContain("\\pard\\plain\\f0\\fs24 Fourth paragraph text\\par\n")
	})

	it("writes a tracked change of a table's grid as each row's old definition", async () => {
		const uneven = latin1(
			"{\\rtf1\\ansi\\ansicpg1252\\deff0{\\fonttbl{\\f0 Times New Roman;}}" +
				"\\trowd\\trgaph108\\trleft-108\\cellx2000\\cellx6000\\pard\\plain\\intbl A1 cell\\cell B1 cell\\cell\\row\n" +
				"\\trowd\\trgaph108\\trleft-108\\cellx2000\\cellx6000\\pard\\plain\\intbl A2 cell\\cell B2 cell\\cell\\row\n" +
				"\\pard\\plain\\f0\\fs24 After the table\\par\n}"
		)
		const editing = await editRtf(uneven)
		const session = editing.session
		const cell = paragraphs(session.state.doc, true)[0]

		if (cell === undefined) throw new Error("no cell")

		editing.opened.context.review.tracking = true
		session.dispatch(session.state.tr.setSelection(TextSelection.create(session.state.doc, cell.pos + 1)))
		expect(session.execute({ type: "table.distributeColumns" })).toBe(true)

		const written = await saveRtf(editing)
		const out = strFromU8(written.bytes, true)
		const xml = await bodyXml(written.bytes)

		expect(
			out.match(/\{\\\*\\oldtprops\\trowd[^}]*\\cellx2000\\clftsWidth3\\clwWidth4000\\cellx6000[^}]*\\trauth\d+\\trdate\d+\}/gu)
				?.length
		).toBe(2)
		expect(xml).toMatch(
			/<w:tblGridChange w:id="\d+"><w:tblGrid><w:gridCol w:w="2108"\/><w:gridCol w:w="4000"\/><\/w:tblGrid><\/w:tblGridChange>/u
		)
		expect(out).toContain("\\trleft-108\\clftsWidth3\\clwWidth3054\\cellx2946\\clftsWidth3\\clwWidth3054\\cellx6000")
		expect(text(xml)).toBe("A1 cell\nB1 cell\nA2 cell\nB2 cell\nAfter the table")
	})

	it("reads old properties as the change they revert, with the author and date around them", async () => {
		const xml = await bodyXml(
			latin1(
				"{\\rtf1\\ansi\\deff0{\\fonttbl{\\f0 Times New Roman;}}{\\*\\revtbl {Unknown;}{Ann;}}" +
					"\\pard\\plain\\qc{\\*\\oldpprops\\pard\\qr\\prauth1\\prdate131474048}\\f0 {\\b\\i\\crauth1\\crdate131474048{\\*\\oldcprops \\b0\\i0\\crauth1\\crdate131474048}is a} test\\par}"
			)
		)

		expect(xml).toContain(
			'<w:rPr><w:rFonts w:ascii="Times New Roman" w:hAnsi="Times New Roman"/><w:b/><w:i/><w:rPrChange w:id="1" w:author="Ann" w:date="2025-06-04T10:00:00Z"><w:rPr><w:rFonts w:ascii="Times New Roman" w:hAnsi="Times New Roman"/><w:b w:val="0"/><w:i w:val="0"/></w:rPr></w:rPrChange></w:rPr>'
		)
		expect(xml).toMatch(
			/<w:jc w:val="center"\/>.*<w:pPrChange w:id="\d+" w:author="Ann" w:date="2025-06-04T10:00:00Z"><w:pPr><w:jc w:val="right"\/><\/w:pPr><\/w:pPrChange>/u
		)
	})

	it("refuses a tracked row insertion: RTF 1.9.1 tracks rows only by \\trauthN and \\trdateN", async () => {
		const editing = await editRtf(DOC, { format: "docx" })
		const session = editing.session
		const cell = paragraphs(session.state.doc, true)[0]

		if (cell === undefined) throw new Error("no cell")

		editing.opened.context.review.tracking = true
		session.dispatch(session.state.tr.setSelection(TextSelection.create(session.state.doc, cell.pos + 1)))
		expect(session.execute({ type: "table.row.insertBelow" })).toBe(true)

		await expect(saveRtf(editing)).rejects.toThrow(/RTF 1\.9\.1/u)
	})

	it("writes a cell's tracked insertion and deletion as \\clins and \\cldel with their author and date", async () => {
		const tracked = latin1(
			"{\\rtf1\\ansi\\ansicpg1252\\deff0{\\fonttbl{\\f0 Times New Roman;}}{\\*\\revtbl {Unknown;}{Bo;}}" +
				"\\trowd\\trgaph108\\trleft-108\\clins\\clinsauth1\\clinsdttm131474048\\cellx3000\\cldel\\cldelauth1\\cldeldttm131474048\\cellx6000" +
				"\\pard\\plain\\intbl A1 cell\\cell B1 cell\\cell\\row\n" +
				"\\pard\\plain\\f0\\fs24 After the table\\par\n}"
		)
		const editing = await editRtf(tracked)
		const session = editing.session
		const cell = paragraphs(session.state.doc, true)[0]

		if (cell === undefined) throw new Error("no cell")

		expect(session.dispatch(session.state.tr.insertText("Edited ", cell.pos + 1))).toBe(true)

		const written = await saveRtf(editing)
		const out = strFromU8(written.bytes, true)

		expect(written.written).toBeGreaterThan(0)
		expect(out).toMatch(/\\clins\\clinsauth1\\clinsdttm\d+/u)
		expect(out).toMatch(/\\cldel\\cldelauth1\\cldeldttm\d+/u)

		const xml = await bodyXml(written.bytes)

		expect(xml).toMatch(/<w:cellIns w:id="\d+" w:author="Bo" w:date="[^"]+"\/>/u)
		expect(xml).toMatch(/<w:cellDel w:id="\d+" w:author="Bo" w:date="[^"]+"\/>/u)
		expect(text(xml)).toBe("Edited A1 cell\nB1 cell\nAfter the table")
	})

	it("refuses an edit part it has no RTF for, writing nothing", async () => {
		const editing = await editRtf(DOC)

		await expect(writeRtf(editing.source, { parts: new Map([["word/settings.xml", latin1("<x/>")]]) })).rejects.toThrow(/settings/u)
	})

	it("keeps what an edited paragraph sets to itself: a following paragraph without \\pard reads as it did", async () => {
		const shared = latin1(
			"{\\rtf1\\ansi\\deff0{\\fonttbl{\\f0 Times New Roman;}}\\pard\\plain\\qc\\f0 {Centred one.\n\\par Centred two.\n\\par Centred three.}\\par\n}"
		)
		const editing = await editRtf(shared)
		const session = editing.session
		const second = paragraphs(session.state.doc)[1]

		if (second === undefined) throw new Error("no paragraph")

		session.dispatch(session.state.tr.setSelection(TextSelection.create(session.state.doc, second.pos + 1)))
		expect(session.execute({ type: "align.end" })).toBe(true)

		const out = strFromU8((await saveRtf(editing)).bytes, true)

		// The edited paragraph in a group of its own; the third keeps its bytes and its centring.
		expect(out).toMatch(/\{\\pard\\plain\\qr[^}]*Centred two\.\}[^{]*\\par\}/u)
		expect(out).toContain("Centred three.}")
		expect((await bodyXml(new TextEncoder().encode(out))).match(/<w:jc w:val="center"\/>/gu)?.length).toBe(2)
	})

	it("writes a link the edit made as a HYPERLINK field", async () => {
		const editing = await editRtf(DOC)
		const session = editing.session
		const first = paragraphs(session.state.doc)[0]

		if (first === undefined) throw new Error("no paragraph")

		session.dispatch(session.state.tr.setSelection(TextSelection.create(session.state.doc, first.pos + 1, first.pos + 6)))
		expect(session.execute({ type: "link.set", target: "https://filen.io/" })).toBe(true)

		const out = strFromU8((await saveRtf(editing)).bytes, true)

		expect(out).toContain('{\\field\\plain{\\*\\fldinst{\\plain HYPERLINK "https://filen.io/"}}')
		expect(text(await bodyXml(new TextEncoder().encode(out)))).toContain("First paragraph here")
	})

	it("locks a paragraph holding source the reader keeps only as bytes, and keeps the rest editable", async () => {
		const shape = latin1(
			"{\\rtf1\\ansi\\deff0{\\fonttbl{\\f0 Times New Roman;}}\\pard\\plain Plain paragraph\\par\n" +
				"\\pard\\plain Before {\\*\\unknowndest kept bytes} after\\par\n}"
		)
		const editing = await editRtf(shape)

		expect(editing.locked).toBe(1)

		const proof = await proveRtf(editing.source)

		expect(proof.locked.map(block => block.reason)).toEqual(["preserved"])
	})
})

function opened(bytes: Uint8Array): Promise<RtfSource> {
	return openRtfSource(bytes).then(source => {
		if (source === undefined) throw new Error("not RTF")

		return source
	})
}

// The translation's part `name` with `from` replaced by `to` (once), as the docx writer would write the edit.
async function replaced(source: RtfSource, name: string, from: string, to: string): Promise<Uint8Array> {
	const xml = strFromU8(await source.translation.read(name))

	if (!xml.includes(from)) throw new Error(`${from} is not in ${name}`)

	return strToU8(xml.replace(from, to))
}

// The least CPU time of `runs` runs of `work`, and its last result.
async function leastCpu<T>(runs: number, work: () => Promise<T>): Promise<{ ms: number; result: T }> {
	let ms = Infinity
	let result: T | undefined

	for (let run = 0; run < runs; run++) {
		const started = cpuMs()

		result = await work()
		ms = Math.min(ms, cpuMs() - started)
	}

	return { ms, result: result as T }
}

const NOTED_HEADER = "{\\rtf1\\ansi\\ansicpg1252\\deff0{\\fonttbl{\\f0\\froman Times New Roman;}}"

function noted(count: number): Uint8Array {
	let body = ""

	for (let k = 0; k < count; k++)
		body += `\\pard\\plain\\f0\\fs24 Text ${k} here{\\super\\chftn}{\\footnote\\pard\\plain{\\super\\chftn} Note ${k}.}\\par\n`

	return latin1(`${NOTED_HEADER}${body}}`)
}

// A list table's lists 1..count, one level each.
function manyLists(count: number): string {
	let lists = ""

	for (let k = 1; k <= count; k++)
		lists += `{\\list\\listtemplateid${k}{\\listlevel\\levelnfc0\\levelstartat1{\\leveltext\\'02\\'00.;}\\fi-360\\li720}\\listid${k}}`

	return lists
}

describe("RTF writer, large documents", () => {
	it("proves and saves a document of thousands of footnotes in time linear in their count", { timeout: budget(120_000) }, async () => {
		const source = await opened(noted(5000))
		const proof = await leastCpu(1, () => proveRtf(source))

		expect(proof.result.locked).toEqual([])
		expect(proof.result.written).toBe(10_000)
		// Quadratic in the notes, the proof took over 3 s here.
		expect(proof.ms).toBeLessThan(budget(1500))

		const change = {
			parts: new Map([["word/document.xml", await replaced(source, "word/document.xml", ">Text 0 here<", ">Typed text 0 here<")]])
		}
		const save = await leastCpu(1, () => writeRtf(source, change))
		const out = strFromU8(save.result.bytes, true)

		expect(save.result.written).toBe(1)
		expect(out).toContain("Typed text 0 here")
		expect(out).toContain(
			"\\pard\\plain\\f0\\fs24 Text 4999 here{\\super\\chftn}{\\footnote\\pard\\plain{\\super\\chftn} Note 4999.}\\par\n"
		)
		expect(save.ms).toBeLessThan(budget(1500))
		expect(save.result.bytes).toEqual((await writeRtf(source, change, { span: false })).bytes)
	})

	it("writes a footnote the edit holds twice under one id from the first of them", async () => {
		const source = await opened(noted(2))
		const notes = strFromU8(await source.translation.read("word/footnotes.xml"))
		const second = notes.slice(notes.indexOf('<w:footnote w:id="2">'), notes.indexOf("</w:footnotes>"))
		const edited = notes
			.replace(" Note 0.", " Edited note 0.")
			.replace("</w:footnotes>", `${second.replace('w:id="2"', 'w:id="1"').replace(" Note 1.", " Shadow note.")}</w:footnotes>`)
		const out = strFromU8((await writeRtf(source, { parts: new Map([["word/footnotes.xml", strToU8(edited)]]) })).bytes, true)

		expect(out).toContain("Edited note 0.")
		expect(out).not.toContain("Shadow note.")
		expect(out).toContain(" Note 1.}")
	})

	it(
		"saves a table of thousands of rows with its first row taken out and its last edited, keeping every row between",
		{ timeout: budget(60_000) },
		async () => {
			let body = ""

			for (let k = 0; k < 2100; k++)
				body += `\\trowd\\trgaph108\\trleft-108\\cellx3000\\cellx6000\\pard\\plain\\intbl A${k}\\cell B${k}\\cell\\row\n`

			const source = await opened(latin1(`${NOTED_HEADER}${body}\\pard\\plain After\\par\n}`))
			const proof = await proveRtf(source)

			expect(proof.locked).toEqual([])
			expect(proof.written).toBe(4201)

			// A middle of 2100 x 2099 rows once had no pairs (past 4M cells): rows went by position, each one off by
			// one, and every row was written anew.
			const xml = strFromU8(await source.translation.read("word/document.xml"))
			const firstRow = xml.indexOf("<w:tr")
			const edited = (xml.slice(0, firstRow) + xml.slice(xml.indexOf("</w:tr>") + "</w:tr>".length)).replace(
				">A2099<",
				">Typed A2099<"
			)
			const written = await writeRtf(source, { parts: new Map([["word/document.xml", strToU8(edited)]]) })
			const out = strFromU8(written.bytes, true)

			expect(written.written).toBe(1)
			expect(out).not.toContain("A0\\cell")
			expect(out).toContain("Typed A2099")
			expect(out).toContain("\\trowd\\trgaph108\\trleft-108\\cellx3000\\cellx6000\\pard\\plain\\intbl A1\\cell B1\\cell\\row\n")
			expect(out).toContain("\\trowd\\trgaph108\\trleft-108\\cellx3000\\cellx6000\\pard\\plain\\intbl A1050\\cell B1050\\cell\\row\n")
			expect(out).toContain("\\trowd\\trgaph108\\trleft-108\\cellx3000\\cellx6000\\pard\\plain\\intbl A2098\\cell B2098\\cell\\row\n")
			expect(out).toContain("\\pard\\plain After\\par\n")
		}
	)

	it("keeps every paragraph between two edits thousands of paragraphs apart", { timeout: budget(60_000) }, async () => {
		let body = ""

		for (let k = 0; k < 3000; k++) body += `\\pard\\plain\\f0\\fs24 Text ${k} here\\par\n`

		const source = await opened(latin1(`${NOTED_HEADER}${body}}`))
		const xml = strFromU8(await source.translation.read("word/document.xml"))
		const edited = xml.replace(">Text 0 here<", ">Typed text 0 here<").replace(">Text 2999 here<", ">Typed text 2999 here<")
		// A middle of 2998 x 2998 blocks once had no pairs (past 4M cells) and wrote every block anew.
		const written = await writeRtf(source, { parts: new Map([["word/document.xml", strToU8(edited)]]) })
		const out = strFromU8(written.bytes, true)

		expect(written.written).toBe(2)
		expect(out).toContain("Typed text 0 here")
		expect(out).toContain("Typed text 2999 here")
		expect(out).toContain("\\pard\\plain\\f0\\fs24 Text 1500 here\\par\n")
		expect(text(await bodyXml(written.bytes)).split("\n")).toHaveLength(3000)
	})

	it("adds a list after 200,000 lists of the source, numbering it after the largest", { timeout: budget(120_000) }, async () => {
		// The 200,000 lists are a temporary of the source text: nothing holds them while the source is written.
		const source = await opened(
			latin1(
				`${NOTED_HEADER}{\\*\\listtable${manyLists(200_000)}}{\\*\\listoverridetable{\\listoverride\\listid1\\listoverridecount0\\ls1}}` +
					"\\pard\\plain\\ls1\\ilvl0 Item one\\par\n\\pard\\plain Plain\\par\n}"
			)
		)

		// A definition of its own (a copy of the first list's): a new list table entry.
		const numbering = strFromU8(await source.translation.read("word/numbering.xml"))
		const first = /<w:abstractNum w:abstractNumId="0">.*?<\/w:abstractNum>/su.exec(numbering)?.[0] ?? ""
		const copy = first.replace('w:abstractNumId="0"', 'w:abstractNumId="200000"')
		const written = await writeRtf(source, {
			parts: new Map([
				[
					"word/numbering.xml",
					strToU8(
						numbering.replace(
							"</w:numbering>",
							`${copy}<w:num w:numId="2"><w:abstractNumId w:val="200000"/></w:num></w:numbering>`
						)
					)
				],
				[
					"word/document.xml",
					await replaced(
						source,
						"word/document.xml",
						"<w:p><w:r><w:t>Plain",
						'<w:p><w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="2"/></w:numPr></w:pPr><w:r><w:t>Plain'
					)
				]
			])
		})

		expect(strFromU8(written.bytes, true)).toContain("{\\listoverride\\listid200001\\listoverridecount0\\ls2}")
	})

	it("adds a style after 200,000 styles of the source, numbering it after the largest", { timeout: budget(120_000) }, async () => {
		const added = async (count: number): Promise<string> => {
			let styles = ""

			for (let k = 1; k <= count; k++) styles += `{\\s${k} Style ${k};}`

			const source = await opened(latin1(`${NOTED_HEADER}{\\stylesheet{\\s0 Normal;}${styles}}\\pard\\plain Plain\\par\n}`))
			const written = await writeRtf(source, {
				parts: new Map([
					[
						"word/styles.xml",
						await replaced(
							source,
							"word/styles.xml",
							"</w:styles>",
							'<w:style w:type="paragraph" w:customStyle="1" w:styleId="Added"><w:name w:val="Added style"/><w:basedOn w:val="Normal"/><w:pPr><w:jc w:val="center"/></w:pPr></w:style></w:styles>'
						)
					],
					[
						"word/document.xml",
						await replaced(source, "word/document.xml", "<w:p><w:r>", '<w:p><w:pPr><w:pStyle w:val="Added"/></w:pPr><w:r>')
					]
				])
			})

			return strFromU8(written.bytes, true)
		}

		expect(await added(3)).toContain("{\\s3 Style 3;}{\\s4\\sbasedon0\\qc Added style;}}")
		expect(await added(200_000)).toContain("{\\s200000 Style 200000;}{\\s200001\\sbasedon0\\qc Added style;}}")
	})
})

describe("RTF writer: deleted pictures", () => {
	const HEX = [...PNG].map(byte => byte.toString(16).padStart(2, "0")).join("")
	const PICT = `{\\*\\shppict{\\pict\\pngblip\\picw2\\pich2\\picwgoal600\\pichgoal600 ${HEX}}}{\\nonshppict{\\pict\\pngblip\\picw2\\pich2\\picwgoal600\\pichgoal600 ${HEX}}}`
	const pictured = async (...bodies: string[]): Promise<RtfEditing> =>
		editRtf(
			latin1(`{\\rtf1\\ansi\\deff0{\\fonttbl{\\f0 Arial;}}${bodies.map(each => `\\pard\\plain\\f0\\fs24 ${each}\\par\n`).join("")}}`)
		)
	const save = async (editing: RtfEditing): Promise<{ out: string; body: string; drawings: number }> => {
		const { bytes } = await saveRtf(editing)
		const body = await bodyXml(bytes)

		return { out: strFromU8(bytes, true), body: text(body), drawings: [...body.matchAll(/<w:drawing>/gu)].length }
	}
	const deleteFirst = async (editing: RtfEditing): Promise<void> => {
		let at = -1

		editing.session.state.doc.descendants((node, pos) => {
			if (at < 0 && node.type.name === "drawing") at = pos

			return at < 0
		})
		editing.session.dispatch(editing.session.state.tr.setSelection(NodeSelection.create(editing.session.state.doc, at)))
		expect(await editing.editor.execute({ type: "drawing.delete" })).toBe(true)
	}

	it("saves a deleted picture, no copy of it left", async () => {
		const editing = await pictured(`One ${PICT} two`, "Three")

		await deleteFirst(editing)

		const { out, body, drawings } = await save(editing)

		expect(body).toBe("One  two\nThree")
		expect(drawings).toBe(0)
		expect(out).not.toContain(HEX)
	})

	it("saves a deleted picture's paragraph with what was typed elsewhere", async () => {
		const editing = await pictured("One", PICT, "Three")
		const { session } = editing

		expect(session.dispatch(session.state.tr.insertText("typed ", 1))).toBe(true)

		const from = session.state.doc.child(0).nodeSize

		expect(session.dispatch(session.state.tr.delete(from, from + session.state.doc.child(1).nodeSize))).toBe(true)

		const { out, body } = await save(editing)

		expect(body).toBe("typed One\nThree")
		expect(out).not.toContain(HEX)
	})

	it("keeps the other of two like pictures", async () => {
		const editing = await pictured(`One ${PICT}`, `Two ${PICT}`)

		await deleteFirst(editing)

		const { body, drawings } = await save(editing)

		expect(body).toBe("One \nTwo ")
		expect(drawings).toBe(1)
	})

	it("still refuses other parts the edit removed", async () => {
		const editing = await pictured("One")

		await expect(writeRtf(editing.source, { ...(await editsOf(editing)), removed: ["word/header1.xml"] })).rejects.toThrow(
			"the edit removed word/header1.xml"
		)
	})
})

describe("RTF writer: headers and footers", () => {
	const LINES = ["One", "Two", "Three"].map(word => `\\pard\\plain\\f0\\fs24 ${word} para\\par\n`).join("")
	const lettered = (kind: "header" | "footer"): Uint8Array =>
		latin1(
			`{\\rtf1\\ansi\\deff0{\\fonttbl{\\f0 Arial;}}\\sectd\\margl1440{\\${kind} \\pard\\plain\\f0\\fs24 Old letterhead\\par}${LINES}}`
		)
	const enter = async (kind: "header" | "footer"): Promise<RtfEditing> => {
		const editing = await editRtf(lettered(kind))

		expect(await editing.editor.execute({ type: `${kind}.edit` })).toBe(true)
		expect(editing.editor.session).not.toBe(editing.session)

		return editing
	}
	const typed = async (kind: "header" | "footer"): Promise<RtfEditing> => {
		const editing = await enter(kind)
		const session = editing.editor.session

		expect(session.dispatch(session.state.tr.insertText("New", 1, 4))).toBe(true)
		editing.editor.exitStory()
		editing.session.dispatch(editing.session.state.tr.setSelection(TextSelection.create(editing.session.state.doc, 1)))

		return editing
	}
	// The story's part in the file read again, with its relationships.
	const storyXml = async (bytes: Uint8Array, kind: "header" | "footer"): Promise<string> => {
		const read = await readRtf(bytes)

		if (!read.ok) throw new Error(read.reason)

		return Object.entries(unzipSync(read.docx))
			.filter(([name]) => new RegExp(`^word/(?:_rels/)?${kind}\\d+\\.xml`, "u").test(name))
			.map(([, part]) => strFromU8(part))
			.join("")
	}

	for (const kind of ["header", "footer"] as const) {
		it(`writes an edited ${kind} in every copy of it a changed page setup and a new section need`, async () => {
			// Before the section's first text, the break takes the source's group over: the second section shows the first's.
			for (const [command, copies] of [
				[{ type: "page.setup", margins: { left: 1080 } }, 2],
				[{ type: "insert.sectionBreak", kind: "nextPage" }, 1]
			] as const) {
				const editing = await typed(kind)

				expect(await editing.editor.execute(command)).toBe(true)

				const out = strFromU8((await saveRtf(editing)).bytes, true)

				expect(out.split(`{\\${kind}`), command.type).toHaveLength(copies + 1)
				expect(out.match(/New letterhead/gu), command.type).toHaveLength(copies)
				expect(out, command.type).not.toContain("Old letterhead")
			}
		})

		it(`saves a picture, a link and a new heading style added in a ${kind}`, async () => {
			const picture = await enter(kind)
			const media = picture.editor.session.context.media.add(PNG)

			if (media === undefined) throw new Error("no media")

			expect(await picture.editor.execute({ type: "image.insert", media, altText: "Logo" })).toBe(true)

			const drawn = await storyXml((await saveRtf(picture)).bytes, kind)

			expect(drawn).toContain("<w:drawing>")
			expect(drawn).toMatch(/Target="media\/[^"]+"/u)

			const link = await enter(kind)
			const session = link.editor.session

			session.dispatch(session.state.tr.setSelection(TextSelection.create(session.state.doc, 1, 4)))
			expect(await link.editor.execute({ type: "link.set", target: "https://example.com/a" })).toBe(true)
			expect(await storyXml((await saveRtf(link)).bytes, kind)).toContain("https://example.com/a")

			const heading = await enter(kind)

			expect(await heading.editor.execute({ type: "style.set", style: "heading1" })).toBe(true)

			const { bytes } = await saveRtf(heading)

			expect(strFromU8(bytes, true)).toContain("heading 1;}")
			expect(await storyXml(bytes, kind)).toMatch(/<w:pStyle w:val="[^"]+"\/>/u)
		})
	}
})

describe("RTF writer: tables a header lacks", () => {
	const BODY = "\\pard\\plain\\f0\\fs24 First para\\par\n\\pard\\plain\\f0\\fs24 Second para\\par\n}"

	it("keeps an author's name holding a replacement pattern as it is", async () => {
		for (const name of ["Ca$$h", "A$'B", "A$&B", "A$`B"]) {
			const editing = await editRtf(latin1(`{\\rtf1\\ansi\\deff0{\\fonttbl{\\f0 Arial;}}${BODY}`))
			const session = editing.session

			editing.opened.context.identity.author = name
			editing.opened.context.review.tracking = true
			expect(session.dispatch(session.state.tr.insertText("New ", 1))).toBe(true)

			const { bytes } = await saveRtf(editing)

			expect(strFromU8(bytes, true)).toContain(`{${name};}`)
			expect(await bodyXml(bytes)).toContain(`w:author="${name.replace("&", "&amp;").replace("'", "&apos;")}"`)
		}
	})

	it("adds the font, colour, style and list tables in the order they refer to each other", async () => {
		const tables = ["{\\fonttbl", "{\\colortbl", "{\\stylesheet", "{\\*\\listtable", "{\\*\\listoverridetable", "{\\*\\revtbl"]

		for (const fonts of ["{\\fonttbl{\\f0 Arial;}}", ""]) {
			const editing = await editRtf(latin1(`{\\rtf1\\ansi\\deff0${fonts}${BODY}`))
			const session = editing.session

			session.dispatch(session.state.tr.setSelection(TextSelection.create(session.state.doc, 1)))
			expect(session.execute({ type: "style.set", style: "heading1" })).toBe(true)
			session.dispatch(
				session.state.tr.setSelection(TextSelection.create(session.state.doc, session.state.doc.child(0).nodeSize + 1))
			)
			expect(session.execute({ type: "list.bullet" })).toBe(true)
			editing.opened.context.review.tracking = true
			expect(session.dispatch(session.state.tr.insertText("New "))).toBe(true)

			const out = strFromU8((await saveRtf(editing)).bytes, true)
			const places = tables.map(table => out.indexOf(table))

			expect(places, fonts).not.toContain(-1)
			expect(places).toEqual([...places].sort((a, b) => a - b))
			for (const table of tables) expect(out.split(table), table).toHaveLength(2)
		}
	})
})

describe("RTF writer: before a table", () => {
	// The paragraph before the table ends its group, as Word writes it, or none.
	const rows = ["1", "2"].map(row => `\\trowd\\cellx3000\\cellx6000\\pard\\plain\\intbl A${row}\\cell B${row}\\cell\\row\n`).join("")
	const nested = "\\pard\\plain\\intbl\\itap2 N1\\nestcell N2\\nestcell{\\*\\nesttableprops\\trowd\\cellx1000\\cellx2000\\nestrow}"
	const document = (before: string): Uint8Array =>
		latin1(`{\\rtf1\\ansi\\deff0{\\fonttbl{\\f0 Arial;}}\\pard\\plain First\\par ${before}\\pard\\plain After\\par}`)
	const DOCUMENTS = {
		grouped: document(`\\pard\\plain {\\insrsid1 Before\\par }${rows}`),
		bold: document(`{\\b Before\\par }${rows}`),
		plain: document(`\\pard\\plain Before\\par ${rows}`),
		// The first row's definition inside the group, and around it.
		defined: document(`{\\b Before\\par \\trowd\\cellx3000\\cellx6000}\\pard\\plain\\intbl A1\\cell B1\\cell\\row ${rows}`),
		section: document(`{\\b Before\\sect }\\sectd\\sbknone${rows}`),
		nested: document(`\\trowd\\cellx6000\\pard\\plain\\intbl {\\b Before\\par }${nested}\\pard\\plain\\intbl Below\\cell\\row `)
	}
	const shape = (doc: Node): string[] => {
		const out: string[] = []

		doc.descendants(node => {
			if (node.type.name === "table_row") out.push(`row of ${node.childCount}`)
			else if (node.type.name === "paragraph") out.push(node.textContent)
		})

		return out
	}
	type Step = "enter" | "line" | "above" | "split" | "typed"
	const SEQUENCES: readonly (readonly Step[])[] = [
		["above"],
		["enter", "above"],
		["above", "enter"],
		["enter", "typed", "above", "typed"],
		["above", "split"],
		["split", "above"],
		["line", "above"],
		["above", "line"],
		["enter", "line", "above", "above", "split"]
	]

	for (const [name, bytes] of Object.entries(DOCUMENTS)) {
		it(`writes new paragraphs and new first rows in their order (${name})`, async () => {
			for (const steps of SEQUENCES) {
				const editing = await editRtf(bytes)
				const { session, editor } = editing
				const place = (word: string): number => {
					const found = paragraphs(session.state.doc, name === "nested" || word !== "Before")

					return found.find(({ node }) => node.textContent.startsWith(word))?.pos ?? -1
				}
				const select = (pos: number): boolean =>
					session.dispatch(session.state.tr.setSelection(TextSelection.create(session.state.doc, pos)))
				const cell = (): number => {
					let at = -1

					session.state.doc.descendants((node, pos) => {
						if (node.isText && node.text === (name === "nested" ? "N1" : "A1")) at = pos

						return at < 0
					})

					return at
				}

				for (const step of steps) {
					const what = `${steps.join()}: ${step}`

					if (step === "typed") expect(session.dispatch(session.state.tr.insertText("typed")), what).toBe(true)
					else if (step === "enter")
						expect(session.dispatch(session.state.tr.split(place("Before") + 1 + "Before".length)), what).toBe(true)
					else {
						select(step === "line" ? place("Before") + 1 : cell())
						expect(
							await editor.execute(
								step === "line"
									? { type: "insert.horizontalLine" }
									: { type: step === "above" ? "table.row.insertAbove" : "table.split" }
							),
							what
						).toBe(true)
					}
				}

				const written = text(await bodyXml((await saveRtf(editing)).bytes))
				const shown: string[] = []

				session.state.doc.descendants(node => {
					if (node.type.name === "paragraph") shown.push(node.textContent)
				})

				expect(written, steps.join()).toBe(shown.join("\n"))
			}
		})
	}

	it("moves a section break to the end of its split last paragraph without writing the section again", async () => {
		const section = "\\sectd\\sbkpage\\margl1000{\\footer \\pard\\plain Foot\\par}"

		for (const last of ["Ends\\sect ", "\\sect ", "{\\b Ends\\sect }", "{\\b \\sect }"])
			for (const line of [true, false]) {
				const editing = await editRtf(
					latin1(
						`{\\rtf1\\ansi\\deff0{\\fonttbl{\\f0 Arial;}}${section}\\pard\\plain One\\par ${last}\\sectd\\margl2000\\pard\\plain Two\\par}`
					)
				)
				const { session, editor } = editing
				const at = session.state.doc.child(0).nodeSize + session.state.doc.child(1).nodeSize - 1

				if (line) {
					session.dispatch(session.state.tr.setSelection(TextSelection.create(session.state.doc, at)))
					expect(await editor.execute({ type: "insert.horizontalLine" })).toBe(true)
				} else expect(session.dispatch(session.state.tr.split(at))).toBe(true)

				const { bytes } = await saveRtf(editing)
				const broken = (await editRtf(bytes)).session.state.doc

				expect(strFromU8(bytes, true).match(/\\sectd/gu)).toHaveLength(2)
				expect(Array.from({ length: broken.childCount }, (_unused, k) => broken.child(k).attrs["sectPr"] !== -1)).toEqual(
					Array.from({ length: broken.childCount }, (_unused, k) => k === broken.childCount - 2)
				)
			}
	})

	it("leaves the section after such a break as it is when its first paragraph is edited too", async () => {
		const header = "{\\header \\pard\\plain Letterhead\\par}"
		const bytes = latin1(
			`{\\rtf1\\ansi\\deff0{\\fonttbl{\\f0 Arial;}}\\sectd\\margl1000${header}\\pard\\plain One\\par \\pard\\plain Ends\\sect \\sectd\\sbkpage\\margl2000\\pard\\plain Two\\par \\pard\\plain Three\\par}`
		)

		for (const line of [true, false])
			for (const edit of ["type", "bold", "split", "delete"]) {
				const editing = await editRtf(bytes)
				const { session, editor } = editing
				const find = (word: string): number =>
					paragraphs(session.state.doc).find(({ node }) => node.textContent.startsWith(word))?.pos ?? -1
				const select = (from: number, to = from): boolean =>
					session.dispatch(session.state.tr.setSelection(TextSelection.create(session.state.doc, from, to)))
				const what = `${line ? "line" : "split"}, ${edit}`

				if (line) {
					select(find("Ends") + 1 + "Ends".length)
					expect(await editor.execute({ type: "insert.horizontalLine" }), what).toBe(true)
				} else expect(session.dispatch(session.state.tr.split(find("Ends") + 3)), what).toBe(true)

				const two = find("Two")

				if (edit === "bold") {
					select(two + 1, two + 4)
					expect(await editor.execute({ type: "format.bold" }), what).toBe(true)
				} else {
					const tr = session.state.tr

					if (edit === "type") tr.insertText("typed", two + 1)
					else if (edit === "split") tr.split(two + 2)
					else tr.delete(two, two + 5)

					expect(session.dispatch(tr), what).toBe(true)
				}

				const written = (await saveRtf(editing)).bytes
				const rtf = strFromU8(written, true)

				expect(rtf.match(/\\sectd/gu), what).toHaveLength(2)
				expect(rtf.split(header), what).toHaveLength(2)
				expect(text(await bodyXml(written)), what).toBe(
					Array.from({ length: session.state.doc.childCount }, (_unused, k) => session.state.doc.child(k).textContent).join("\n")
				)
			}
	})

	it("writes a table inserted before an edited one, or in the place of a deleted one, as one of its own", async () => {
		for (const [name, bytes] of Object.entries(DOCUMENTS)) {
			// (The nested table is its cell's only one: a table put before it is one more there.)
			const cell = name === "nested" ? "N1" : "A1"
			const edits = {
				row: { type: "table.row.insertBelow" },
				shade: { type: "table.cell.shading", fill: "FFFF00" },
				align: { type: "table.align", align: "center" },
				delete: { type: "table.delete" }
			} as const

			for (const edit of ["type", "row", "shade", "align", "delete"] as const)
				for (const first of [true, false]) {
					const editing = await editRtf(bytes)
					const { session, editor } = editing
					const what = `${name}: ${edit}, ${first ? "before" : "after"} the insertion`
					const find = (word: string): number => {
						let at = -1

						session.state.doc.descendants((node, pos) => {
							if (at < 0 && node.isText && node.text === word) at = pos

							return at < 0
						})

						return at
					}
					const select = (pos: number): boolean =>
						session.dispatch(session.state.tr.setSelection(TextSelection.create(session.state.doc, pos)))
					const insert = async (): Promise<void> => {
						select(find("Before") + "Before".length)
						expect(await editor.execute({ type: "table.insert", rows: 1, cols: 3 }), what).toBe(true)
					}

					if (!first) await insert()

					select(find(cell))

					if (edit === "type") expect(session.dispatch(session.state.tr.insertText("typed")), what).toBe(true)
					else expect(await editor.execute(edits[edit]), what).toBe(true)

					if (first) await insert()

					const saved = await editRtf((await saveRtf(editing)).bytes)

					expect(saved.locked, what).toBe(0)
					expect(shape(saved.session.state.doc), what).toEqual(shape(session.state.doc))
				}
		}
	})

	it("writes a table inserted before the document's first block, a table, as one of its own", async () => {
		const defined = "\\trowd\\cellx3000\\cellx6000"
		const cells = (row: number): string => `\\pard\\plain\\intbl A${row}\\cell B${row}\\cell`

		for (const table of [
			// The rows' definitions before their cells, around them and after them.
			`${defined}${cells(1)}\\row ${defined}${cells(2)}\\row `,
			`${defined}${cells(1)}${defined}\\row ${defined}${cells(2)}${defined}\\row `,
			`${cells(1)}${defined}\\row ${cells(2)}${defined}\\row `,
			`{${defined}${cells(1)}\\row }{${defined}${cells(2)}\\row }`
		])
			for (const section of ["", `\\sectd\\margl1000{\\header ${defined}${cells(3)}\\row \\pard\\plain Head\\par}`])
				for (const typed of [true, false]) {
					const editing = await editRtf(
						latin1(`{\\rtf1\\ansi\\deff0{\\fonttbl{\\f0 Arial;}}${section}${table}\\pard\\plain After\\par}`)
					)
					const { session, editor } = editing
					const at = (word: string): number => {
						let found = -1

						session.state.doc.descendants((node, pos) => {
							if (node.isText && node.text === word) found = pos
						})

						return found
					}

					session.dispatch(session.state.tr.setSelection(TextSelection.create(session.state.doc, at("A1"))))
					expect(await editor.execute({ type: "table.split" })).toBe(true)
					session.dispatch(session.state.tr.setSelection(TextSelection.create(session.state.doc, 1)))
					expect(await editor.execute({ type: "table.insert", rows: 1, cols: 3 })).toBe(true)
					if (typed) expect(session.dispatch(session.state.tr.insertText("typed", at("A2")))).toBe(true)

					const saved = await editRtf((await saveRtf(editing)).bytes)

					expect(saved.locked, section + table).toBe(0)
					expect(shape(saved.session.state.doc), section + table).toEqual(shape(session.state.doc))
				}
	})

	it("writes them in a header too", async () => {
		const editing = await editRtf(
			latin1(
				`{\\rtf1\\ansi\\deff0{\\fonttbl{\\f0 Arial;}}\\sectd{\\header \\pard\\plain {\\b Before\\par }${rows}\\pard\\plain End\\par}\\pard\\plain Body\\par}`
			)
		)

		expect(await editing.editor.execute({ type: "header.edit" })).toBe(true)

		const session = editing.editor.session
		const at = (word: string): number => {
			let found = -1

			session.state.doc.descendants((node, pos) => {
				if (node.isText && node.text === word) found = pos
			})

			return found
		}

		expect(session.dispatch(session.state.tr.split(at("Before") + "Before".length))).toBe(true)
		session.dispatch(session.state.tr.setSelection(TextSelection.create(session.state.doc, at("A1"))))
		expect(await editing.editor.execute({ type: "table.row.insertAbove" })).toBe(true)

		const { bytes } = await saveRtf(editing)

		expect((await editRtf(bytes)).locked).toBe(0)
	})
})

describe("RTF rows with tracked property changes", () => {
	const paragraph = (text: string): string => `\\pard\\plain ${text}\\par `
	const old = "{\\*\\oldtprops\\trowd\\trgaph108\\trleft0\\cellx3000\\cellx6000\\trauth1\\trdate132959489}"
	const cells = (...texts: readonly string[]): string => `\\pard\\plain\\intbl ${texts.map(text => `${text}\\cell`).join(" ")}`
	// Rows defined before their cells, and before and after them.
	const forms: readonly (readonly [string, (definition: string, content: string) => string])[] = [
		["before the cells", (definition, content) => `${definition}${content}\\row\n`],
		["before and after the cells", (definition, content) => `${definition}${content}\\pard\\plain\\intbl {${definition}\\row }\n`]
	]
	const file = (body: string): Uint8Array =>
		latin1(
			`{\\rtf1\\ansi\\deff0{\\fonttbl{\\f0 Arial;}}{\\*\\revtbl {Unknown;}{Ann;}}${paragraph("Before")}${body}${paragraph("After")}}`
		)
	const select = ({ session }: RtfEditing, text: string): void => {
		let at = -1

		session.state.doc.descendants((node, pos) => {
			if (node.isTextblock && node.textContent === text) at = pos + 1
		})

		if (at < 0) throw new Error(`no ${text}`)

		session.dispatch(session.state.tr.setSelection(TextSelection.create(session.state.doc, at)))
	}
	const rowsOf = ({ session }: RtfEditing): string[][] => {
		const out: string[][] = []

		session.state.doc.descendants(node => {
			if (node.type.name === "table_row") out.push(node.children.map(cell => cell.textContent))
		})

		return out
	}
	const two = [
		["B1", "B2"],
		["C1", "C2"]
	]

	describe.each(forms)("defined %s", (_name, row) => {
		const title = row("\\trowd\\trgaph108\\trleft0\\cellx6000", cells("Title"))
		const changed = row(`\\trowd\\trgaph108\\trrh600\\trleft0\\cellx3000\\cellx6000${old}`, cells("B1", "B2"))
		const last = row("\\trowd\\trgaph108\\trleft0\\cellx3000\\cellx6000", cells("C1", "C2"))

		it.each<[string, DocxEditorCommand, string[][]]>([
			["accepted", { type: "review.acceptAll" }, [["Title"], ...two]],
			["rejected", { type: "review.rejectAll" }, [["Title"], ...two]],
			["shaded", { type: "table.cell.shading", fill: "FFFF00" }, [["Title"], ...two]],
			["deleted", { type: "table.row.delete" }, [["Title"], ["C1", "C2"]]],
			["without a column", { type: "table.column.delete" }, [["Title"], ["B2"], ["C2"]]]
		])("save %s below a row of another shape", async (name, command, rows) => {
			const editing = await editRtf(file(title + changed + last))

			expect(editing.locked).toBe(0)
			select(editing, "B1")
			expect(await editing.editor.execute(command)).toBe(true)

			const { bytes } = await saveRtf(editing)
			const back = await editRtf(bytes)

			expect(back.locked).toBe(0)
			expect(rowsOf(back)).toEqual(rows)
			// The old definition stays with a change that does, and goes with its row's.
			expect(strFromU8(bytes, true).includes("\\oldtprops")).toBe(name === "shaded" || name === "without a column")
		})
	})

	it("keep what a table after them relies on when they go", async () => {
		const editing = await editRtf(
			file(
				`\\trowd\\trgaph108\\trrh600\\trleft0\\cellx3000\\cellx6000${old}${cells("B1", "B2")}\\row ${paragraph("Between")}${cells("C1", "C2")}\\row `
			)
		)

		expect(editing.locked).toBe(0)
		select(editing, "B1")
		expect(await editing.editor.execute({ type: "table.row.delete" })).toBe(true)

		const { bytes } = await saveRtf(editing)

		expect(rowsOf(await editRtf(bytes))).toEqual([["C1", "C2"]])
		expect(await bodyXml(bytes)).toContain('w:author="Ann"')
	})

	// RTF 1.9.1 gives the changes of a row one author and one date.
	describe("made at different times", () => {
		const line = { style: "single", size: 8, color: "0000FF" } as const
		const all: DocxEditorCommand = { type: "table.borders", preset: "all", border: line }
		const shade: DocxEditorCommand = { type: "table.cell.shading", fill: "FFFF00" }
		const row = (...texts: readonly string[]): string => `\\trowd\\trgaph108\\trleft0\\cellx3000\\cellx6000${cells(...texts)}\\row\n`
		const plain = row("A1", "A2") + row("B1", "B2") + row("C1", "C2")

		it.each<[string, readonly (readonly [string, DocxEditorCommand])[]]>([
			[
				"a cell shaded, then given borders",
				[
					["B1", shade],
					["B1", all]
				]
			],
			[
				"a cell shaded, then given borders outside",
				[
					["B1", shade],
					["B1", { type: "table.borders", preset: "outside", border: line }]
				]
			],
			[
				"a cell given borders, then the one above shaded",
				[
					["B1", all],
					["A2", shade]
				]
			],
			[
				"a cell given borders, then its row and the one above a height",
				[
					["B1", all],
					["B1", { type: "table.row.height", twips: 600, rule: "atLeast" }],
					["A1", { type: "table.row.height", twips: 600, rule: "atLeast" }]
				]
			],
			[
				"a table aligned, then a cell given borders",
				[
					["B1", { type: "table.align", align: "center" }],
					["B1", all]
				]
			]
		])("save: %s", async (_name, steps) => {
			const editing = await editRtf(file(plain))
			let now = Date.UTC(2026, 0, 1, 10, 0)

			Object.assign(editing.opened.context.identity, { now: () => now })
			editing.opened.context.review.tracking = true

			for (const [text, command] of steps) {
				select(editing, text)
				expect(await editing.editor.execute(command)).toBe(true)
				now += 600_000
			}

			const back = await editRtf((await saveRtf(editing)).bytes)

			expect(back.locked).toBe(0)
			expect(await back.editor.execute({ type: "review.rejectAll" })).toBe(true)
			expect((await bodyXml((await saveRtf(back)).bytes)).replaceAll(/<w:tcW [^>]*>/gu, "")).not.toMatch(
				/tcBorders|w:shd|w:trHeight|w:jc/u
			)
		})

		it.each([
			["below a row", "\\trrh600\\trleft0\\cellx3000\\cellx6000", "A1", "B1"],
			["in a cell", "\\trleft0\\clvertalc\\cellx3000\\cellx6000", "B1", "A1"]
		])("save a cell's borders %s another author changed", async (_name, words, first, second) => {
			const changed = `\\trowd\\trgaph108${words}${old}${cells(first, first.replace("1", "2"))}\\row\n`
			const plainRow = row(second, second.replace("1", "2"))
			const editing = await editRtf(file(first === "A1" ? changed + plainRow : plainRow + changed))

			editing.opened.context.review.tracking = true
			select(editing, "B1")
			expect(await editing.editor.execute(all)).toBe(true)

			const back = await editRtf((await saveRtf(editing)).bytes)

			expect(back.locked).toBe(0)
			expect(rowsOf(back)).toEqual([
				["A1", "A2"],
				["B1", "B2"]
			])
		})

		it("keep each time in a DOCX", async () => {
			const editing = await editRtf(file(plain), { format: "docx" })
			let now = Date.UTC(2026, 0, 1, 10, 0)

			Object.assign(editing.opened.context.identity, { now: () => now })
			editing.opened.context.review.tracking = true
			select(editing, "B1")
			expect(await editing.editor.execute(shade)).toBe(true)
			now += 600_000
			select(editing, "B2")
			expect(await editing.editor.execute(shade)).toBe(true)
			await expect(saveRtf(editing)).rejects.toThrow(/different times/u)
		})
	})
})
