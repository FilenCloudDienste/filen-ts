import { describe, expect, it } from "vitest"
import { Region, type DocumentLayout } from "@filen/office/core/docx"
import type { PagedEditor } from "@filen/office/core/docx/paged"
import { saveDocx } from "@filen/office/core/docx/write"
import { editHeader } from "../core/docx/stories/headers"
import { NUMBERING_PART, STYLES_PART } from "./docxEditFixtures"
import { buildDocx, type SyntheticDocx } from "./docxSynthetic"
import { layOut, pageLines } from "./layoutFixtures"
import { pageDigest, pagedEditor, savedDigest, settleAll } from "./pagedFixtures"

// STYLEREF in headers and footers (ECMA-376 Part 1 §17.16.5.59): each page shows the first paragraph in the style
// on it (\l: the last), else the last one before it, else the first in the document, as Word computes it per page.

const STYLES =
	'<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/></w:style>' +
	'<w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/><w:basedOn w:val="Normal"/><w:pPr><w:numPr><w:numId w:val="1"/></w:numPr><w:outlineLvl w:val="0"/></w:pPr></w:style>' +
	'<w:style w:type="paragraph" w:styleId="Heading2"><w:name w:val="heading 2"/><w:basedOn w:val="Normal"/></w:style>' +
	'<w:style w:type="character" w:styleId="Entry"><w:name w:val="Entry"/><w:rPr><w:b/></w:rPr></w:style>'
const NUMBERING =
	'<w:abstractNum w:abstractNumId="0"><w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="decimal"/><w:lvlText w:val="Chapter %1."/></w:lvl></w:abstractNum>' +
	'<w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num>' +
	'<w:abstractNum w:abstractNumId="1"><w:lvl w:ilvl="0"><w:start w:val="4"/><w:numFmt w:val="lowerRoman"/><w:lvlText w:val="Part %1)"/></w:lvl><w:lvl w:ilvl="1"><w:start w:val="1"/><w:numFmt w:val="decimal"/><w:isLgl/><w:lvlText w:val="%1.%2)"/></w:lvl></w:abstractNum>' +
	'<w:num w:numId="2"><w:abstractNumId w:val="1"/></w:num>'
const PAGE_BREAK = '<w:p><w:r><w:br w:type="page"/></w:r></w:p>'

function p(text: string, pPr = ""): string {
	return `<w:p>${pPr === "" ? "" : `<w:pPr>${pPr}</w:pPr>`}<w:r><w:t xml:space="preserve">${text}</w:t></w:r></w:p>`
}

function heading(text: string, level = 1, breakBefore = false): string {
	return p(text, `<w:pStyle w:val="Heading${String(level)}"/>${breakBefore ? "<w:pageBreakBefore/>" : ""}`)
}

// A paragraph of complex fields with their stored results.
function fields(...codes: readonly string[]): string {
	return `<w:p>${codes
		.map(
			(code, k) =>
				`${k === 0 ? "" : '<w:r><w:t xml:space="preserve"> | </w:t></w:r>'}<w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText xml:space="preserve"> ${code} </w:instrText></w:r><w:r><w:fldChar w:fldCharType="separate"/></w:r><w:r><w:t>Stored</w:t></w:r><w:r><w:fldChar w:fldCharType="end"/></w:r>`
		)
		.join("")}</w:p>`
}

function spec(body: string, header: string, footer = ""): SyntheticDocx {
	return {
		body:
			body +
			`<w:sectPr><w:headerReference w:type="default" r:id="rId20"/>${footer === "" ? "" : '<w:footerReference w:type="default" r:id="rId21"/>'}<w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="720" w:footer="720" w:gutter="0"/></w:sectPr>`,
		headers: { rId20: header },
		...(footer === "" ? {} : { footers: { rId21: footer } }),
		parts: [STYLES_PART(STYLES), NUMBERING_PART(NUMBERING)],
		relationships: [
			{ id: "rIdS", type: "styles", target: "styles.xml" },
			{ id: "rIdN", type: "numbering", target: "numbering.xml" }
		]
	}
}

function region(layout: DocumentLayout, kind: number): string[] {
	return layout.pages.map((_, page) =>
		pageLines(layout, page)
			.filter(line => line.region === kind)
			.map(line => line.text)
			.join("|")
	)
}

// Page 1 before any chapter; Alpha from page 2, carried to page 3; Beta and Gamma on page 4.
const BOOK =
	p("front") +
	heading("Alpha", 1, true) +
	p("a") +
	PAGE_BREAK +
	heading("Section", 2) +
	p("b") +
	heading("Beta", 1, true) +
	p("c") +
	heading("Gamma") +
	p("d")

describe("STYLEREF in headers and footers", () => {
	it("shows the page's first heading, the last with \\l, the one before, and the first in the document before any", async () => {
		const result = await layOut(buildDocx(spec(BOOK, fields('STYLEREF "Heading 1"', 'STYLEREF "heading 1" \\l', "STYLEREF 2"))))

		expect(region(result, Region.HEADER)).toEqual([
			"Alpha | Alpha | Section",
			"Alpha | Alpha | Section",
			"Alpha | Alpha | Section",
			"Beta | Gamma | Section"
		])
	})

	it("shows the heading's list number with \\n, without its words with \\t, and changes case with \\*", async () => {
		const result = await layOut(
			buildDocx(spec(BOOK, fields('STYLEREF "Heading 1" \\n', 'STYLEREF "Heading 1" \\n \\t', 'STYLEREF "Heading 1" \\l \\* Upper')))
		)
		const headers = region(result, Region.HEADER)

		// Page 1: the first heading's number is not counted before it is laid out: the stored result.
		expect(headers[0]).toBe("Stored | Stored | ALPHA")
		expect(headers.slice(1)).toEqual(["Chapter 1 | 1 | ALPHA", "Chapter 1 | 1 | ALPHA", "Chapter 2 | 2 | GAMMA"])
	})

	it("keeps a letter or roman list number itself with \\t, dropping the level text's words", async () => {
		const part = p("Alpha", '<w:pStyle w:val="Heading1"/><w:numPr><w:ilvl w:val="0"/><w:numId w:val="2"/></w:numPr>')
		const result = await layOut(buildDocx(spec(part, fields('STYLEREF "Heading 1" \\n', 'STYLEREF "Heading 1" \\n \\t'))))

		expect(region(result, Region.HEADER)).toEqual(["Part iv) | iv)"])
	})

	it("shows only the number with \\s, delimiters inside it kept, and keeps the stored result with \\p", async () => {
		const numbered = (level: number, list: number): string =>
			p(
				"Alpha",
				`<w:pStyle w:val="Heading1"/><w:numPr><w:ilvl w:val="${String(level)}"/><w:numId w:val="${String(list)}"/></w:numPr>`
			)
		const shown = async (body: string): Promise<string[]> =>
			region(await layOut(buildDocx(spec(body, fields("STYLEREF 1 \\s", "STYLEREF 1 \\p")))), Region.HEADER)

		// "Chapter %1.", "Part %1)" and "%1.%2)".
		expect(await shown(numbered(0, 1))).toEqual(["1 | Stored"])
		expect(await shown(numbered(0, 2))).toEqual(["iv | Stored"])
		expect(await shown(numbered(1, 2))).toEqual(["4.1 | Stored"])
	})

	it("finds text in a character style, first and last on the page", async () => {
		const entry = (word: string, rest: string): string =>
			`<w:p><w:r><w:rPr><w:rStyle w:val="Entry"/></w:rPr><w:t>${word}</w:t></w:r><w:r><w:t xml:space="preserve"> ${rest}</w:t></w:r></w:p>`
		const result = await layOut(
			buildDocx(
				spec(
					entry("apple", "a fruit") + entry("apricot", "another") + PAGE_BREAK + entry("banana", "yellow"),
					fields("STYLEREF Entry", "STYLEREF Entry \\l")
				)
			)
		)

		expect(region(result, Region.HEADER)).toEqual(["apple | apricot", "banana | banana"])
	})

	it("keeps the stored result for a style the document lacks, for a locked field and in the body", async () => {
		const locked =
			'<w:p><w:r><w:fldChar w:fldCharType="begin" w:fldLock="1"/></w:r><w:r><w:instrText xml:space="preserve"> STYLEREF "Heading 1" </w:instrText></w:r><w:r><w:fldChar w:fldCharType="separate"/></w:r><w:r><w:t>Locked</w:t></w:r><w:r><w:fldChar w:fldCharType="end"/></w:r></w:p>'
		const result = await layOut(
			buildDocx(spec(heading("Alpha") + fields('STYLEREF "Heading 1"'), fields('STYLEREF "No Such Style"') + locked))
		)

		expect(region(result, Region.HEADER)).toEqual(["Stored|Locked"])
		expect(region(result, Region.BODY)).toEqual(["Chapter 1.Alpha|Stored"].map(text => text.replace("Chapter 1.", "Chapter 1.\t")))
	})

	it("follows an edit of the heading", async () => {
		const { editor } = await pagedEditor(buildDocx(spec(heading("Alpha") + p("text"), "", fields('STYLEREF "Heading 1"'))))
		const session = editor.session

		await settleAll(editor)
		expect(region(editor.layout, Region.FOOTER)).toEqual(["Alpha"])

		session.dispatch(session.state.tr.insertText("Omega", 1, 6))
		await settleAll(editor)
		expect(region(editor.layout, Region.FOOTER)).toEqual(["Omega"])
		editor.dispose()
	})

	it("follows edits of the first heading in the document on the pages before it", async () => {
		const { editor } = await pagedEditor(buildDocx(spec(p("front") + heading("Alpha", 1, true), fields('STYLEREF "Heading 1"'))))
		const session = editor.session

		await settleAll(editor)
		expect(region(editor.layout, Region.HEADER)).toEqual(["Alpha", "Alpha"])

		// An edit before the heading leaves it the first.
		session.dispatch(session.state.tr.insertText("x", 1))
		await settleAll(editor)
		expect(region(editor.layout, Region.HEADER)).toEqual(["Alpha", "Alpha"])

		// The heading's own text and style.
		const at = session.state.doc.child(0).nodeSize

		session.dispatch(session.state.tr.insertText("Omega", at + 1, at + 6))
		await settleAll(editor)
		expect(region(editor.layout, Region.HEADER)).toEqual(["Omega", "Omega"])

		session.dispatch(session.state.tr.setNodeAttribute(0, "styleId", "Heading1"))
		await settleAll(editor)
		expect(region(editor.layout, Region.HEADER)).toEqual(["xfront", "Omega"])

		session.dispatch(session.state.tr.setNodeAttribute(at, "styleId", "Normal").setNodeAttribute(0, "styleId", null))
		await settleAll(editor)
		expect(region(editor.layout, Region.HEADER)[0]).toBe("Stored")
		editor.dispose()
	})

	it("leaves out text boxes and tracked deletions when it looks for text in a character style", async () => {
		const entry = (word: string): string => `<w:r><w:rPr><w:rStyle w:val="Entry"/></w:rPr><w:t>${word}</w:t></w:r>`
		const plain = '<w:r><w:t xml:space="preserve"> x </w:t></w:r>'
		const box = (word: string, rPr = ""): string =>
			`<w:r>${rPr}<w:pict><v:shape id="b" type="#_x0000_t202" style="position:absolute;margin-left:300pt;margin-top:0;width:80pt;height:30pt"><v:textbox><w:txbxContent><w:p>${entry(word)}</w:p></w:txbxContent></v:textbox></v:shape></w:pict></w:r>`
		const deleted =
			'<w:del w:id="1" w:author="A" w:date="2026-01-01T00:00:00Z"><w:r><w:rPr><w:rStyle w:val="Entry"/></w:rPr><w:delText>gone</w:delText></w:r></w:del>'
		const cases: readonly (readonly [string, string])[] = [
			// A box before the text, and in the middle of it.
			[`<w:p>${box("box")}${entry("apple")}</w:p><w:p>${entry("later")}</w:p>`, "apple | later"],
			[`<w:p>${entry("app")}${box("box", '<w:rPr><w:rStyle w:val="Entry"/></w:rPr>')}${entry("le")}</w:p>`, "apple | apple"],
			[`<w:p>${deleted}${plain}${entry("apple")}</w:p>`, "apple | apple"],
			[`<w:p>${entry("apple")}</w:p><w:p>${deleted}</w:p>`, "apple | apple"],
			// A run holding a break alone.
			[`<w:p><w:r><w:rPr><w:rStyle w:val="Entry"/></w:rPr><w:br/></w:r>${plain}${entry("apple")}</w:p>`, "apple | apple"]
		]

		for (const [body, shown] of cases) {
			const result = await layOut(buildDocx(spec(body, fields("STYLEREF Entry", "STYLEREF Entry \\l"))))

			expect(region(result, Region.HEADER)).toEqual([shown])
		}
	})

	it("leaves out a heading deleted whole with tracked changes, not one left empty", async () => {
		const mark = '<w:del w:id="2" w:author="A" w:date="2026-01-01T00:00:00Z"/>'
		const deleted = (paragraph: string): string =>
			`<w:p><w:pPr><w:pStyle w:val="Heading1"/>${paragraph}</w:pPr><w:del w:id="1" w:author="A" w:date="2026-01-01T00:00:00Z"><w:r><w:delText>gone</w:delText></w:r></w:del></w:p>`
		const shown = async (body: string): Promise<string[]> =>
			region(await layOut(buildDocx(spec(body, fields('STYLEREF "Heading 1"', 'STYLEREF "Heading 1" \\l')))), Region.HEADER)

		expect(await shown(deleted(`<w:rPr>${mark}</w:rPr>`) + p("text") + heading("Alpha"))).toEqual(["Alpha | Alpha"])
		expect(await shown(deleted("") + p("text") + heading("Alpha"))).toEqual([" | Alpha"])
	})

	it("comes up to date on every page before the first heading when that changes, goes or another comes first", async () => {
		const front = ["one", "two", "three"].map(text => p(text) + PAGE_BREAK).join("")
		const bytes = buildDocx(
			spec(
				front + p("four") + heading("Alpha") + p("text") + PAGE_BREAK + heading("Beta") + p("end"),
				fields('STYLEREF "Heading 1"', "STYLEREF Entry")
			)
		)
		const { editor, pkg, context } = await pagedEditor(bytes)
		const session = editor.session
		const positionOf = (text: string): number => {
			let found = -1

			session.state.doc.descendants((node, pos) => {
				if (node.isTextblock && node.textContent === text) found = pos
			})

			expect(found).toBeGreaterThanOrEqual(0)

			return found
		}
		const settled = async (headings: readonly string[]): Promise<void> => {
			await settleAll(editor)
			expect(region(editor.layout, Region.HEADER)).toEqual(headings.map(text => `${text} | Stored`))

			const saved = await saveDocx({ pkg, context, sessions: [session] })

			expect(pageDigest(editor.layout)).toEqual(await savedDigest(saved.bytes ?? new Uint8Array()))
		}

		await settled(["Alpha", "Alpha", "Alpha", "Alpha", "Beta"])

		const at = positionOf("Alpha")

		// Twice, the pages before not shown in between.
		editor.setVisible(3, 3)
		session.dispatch(session.state.tr.insertText("Omeg", at + 1, at + 6))
		session.dispatch(session.state.tr.insertText("a", at + 5))
		await settled(["Omega", "Omega", "Omega", "Omega", "Beta"])

		session.dispatch(session.state.tr.setNodeAttribute(at, "styleId", "Normal"))
		await settled(["Beta", "Beta", "Beta", "Beta", "Beta"])

		// None left: the stored result.
		session.dispatch(session.state.tr.setNodeAttribute(positionOf("Beta"), "styleId", "Normal"))
		await settled(["Stored", "Stored", "Stored", "Stored", "Stored"])

		session.dispatch(session.state.tr.setNodeAttribute(positionOf("three"), "styleId", "Heading1"))
		await settled(["three", "three", "three", "three", "three"])
		editor.dispose()
	})

	it("shows on every page when it is inserted into a header or footer", async () => {
		const books: readonly (readonly [string, readonly string[]])[] = [
			[["Alpha", "Beta", "Gamma"].map((text, k) => heading(text, 1, k > 0) + p("x")).join(""), ["Alpha", "Beta", "Gamma"]],
			// The first heading on a later page, and one without any after it.
			[
				p("front") + PAGE_BREAK + p("matter") + heading("Alpha", 1, true) + PAGE_BREAK + p("x") + heading("Beta", 1, true) + p("y"),
				["Alpha", "Alpha", "Alpha", "Alpha", "Beta"]
			]
		]
		const insert = async (editor: PagedEditor, kind: "header" | "footer", page: number): Promise<void> => {
			expect(editHeader(editor, kind, page)).toBe(true)
			expect(await editor.execute({ type: "insert.field", instruction: ' STYLEREF "Heading 1" ' })).toBe(true)
		}

		for (const [body, headings] of books) {
			for (const kind of ["header", "footer"] as const) {
				// The header looks for another style already.
				const { editor } = await pagedEditor(buildDocx(spec(body, fields("STYLEREF Entry"), p("Foot "))))
				const at = kind === "header" ? Region.HEADER : Region.FOOTER
				const rest = kind === "header" ? "Stored" : "Foot "

				await settleAll(editor)
				editor.setVisible(headings.length - 1, headings.length - 1)
				await insert(editor, kind, headings.length - 1)
				await settleAll(editor)
				expect(region(editor.layout, at)).toEqual(headings.map(text => text + rest))

				await editor.execute({ type: "history.undo" })
				await settleAll(editor)
				expect(region(editor.layout, at)).toEqual(headings.map(() => rest))

				await editor.execute({ type: "history.redo" })
				await settleAll(editor)
				expect(region(editor.layout, at)).toEqual(headings.map(text => text + rest))
				editor.dispose()
			}
		}
	})

	it("lays out the headers alone when an edit of one brings no other style", async () => {
		const { editor } = await pagedEditor(buildDocx(spec(BOOK, fields('STYLEREF "Heading 1"'))))

		await settleAll(editor)
		expect(editHeader(editor, "header", 0)).toBe(true)
		editor.session.dispatch(editor.session.state.tr.insertText("H ", 1))
		expect(editor.layout.final).toBe(true)
		await settleAll(editor)
		expect(region(editor.layout, Region.HEADER)).toEqual(["H Alpha", "H Alpha", "H Alpha", "H Beta"])
		editor.dispose()
	})

	it("is updated in the body from the nearest paragraph in the style before it, else after it", async () => {
		const { editor } = await pagedEditor(
			buildDocx(
				spec(
					fields('STYLEREF "Heading 1"') +
						heading("Alpha") +
						p("text") +
						fields('STYLEREF "Heading 1" \\* Upper', "STYLEREF 1 \\n", "STYLEREF 1 \\s", "STYLEREF 1 \\p"),
					""
				)
			)
		)
		const session = editor.session
		const results = (): string[] => {
			const out: string[] = []

			session.state.doc.descendants(node => {
				if (node.type.name === "field") out.push(node.attrs["result"] as string)
			})

			return out
		}

		expect(await editor.execute({ type: "field.updateAll" })).toBe(true)
		// The first finds the heading after it; a list number and a position keep the stored result.
		expect(results()).toEqual(["Alpha", "ALPHA", "Stored", "Stored", "Stored"])
		editor.dispose()
	})
})
