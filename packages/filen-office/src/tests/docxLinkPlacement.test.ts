import { describe, expect, it } from "vitest"
import { bytesSource } from "@filen/office/core/opc"
import { Item, RevisionView } from "@filen/office/core/docx"
import { DocxEngine, type DocxEvent, type DocxLinkTarget, type DocxPageData } from "@filen/office/dom/docx"
import { bookmarkParagraph, bookmarkSpelling, crossReferenceTarget, paragraphLinks, parseHyperlinkField } from "../dom/docx/links"
import { buildDocx, modelOf, type SyntheticDocx } from "./docxSynthetic"
import { engineServices } from "./engineFixtures"

// Every character half an em wide.
const run = (text: string): string => `<w:r><w:t xml:space="preserve">${text}</w:t></w:r>`

function field(instruction: string, result: string): string {
	return (
		'<w:r><w:fldChar w:fldCharType="begin"/></w:r>' +
		`<w:r><w:instrText xml:space="preserve"> ${instruction} </w:instrText></w:r>` +
		'<w:r><w:fldChar w:fldCharType="separate"/></w:r>' +
		run(result) +
		'<w:r><w:fldChar w:fldCharType="end"/></w:r>'
	)
}

const BOOKMARK = '<w:p><w:bookmarkStart w:id="0" w:name="Fig3"/>' + run("Figure 3") + '<w:bookmarkEnd w:id="0"/></w:p>'

interface Placed {
	readonly text: string
	readonly start: number
	readonly target: DocxLinkTarget | undefined
}

// The links of the first page as the text each covers, where it starts and its target.
async function placed(spec: SyntheticDocx): Promise<Placed[]> {
	const pages: DocxPageData[] = []
	const links: DocxLinkTarget[] = []
	const engine = new DocxEngine(bytesSource(buildDocx(spec)), engineServices(), (event: DocxEvent) => {
		if (event.type !== "pages") return

		for (const page of event.pages) pages[page.index] = page

		links.push(...event.links)
	})

	await engine.run()

	const first = pages[0]

	if (first === undefined) return []

	return Array.from({ length: first.linkCount }, (_, k) => {
		const at = k * 4
		const start = first.linkInts[at + 1] ?? 0

		return {
			text: (first.sourceTexts[first.linkInts[at] ?? 0] ?? "").slice(start, first.linkInts[at + 2]),
			start,
			target: links[first.linkInts[at + 3] ?? -1]
		}
	})
}

describe("link placement", () => {
	it("puts a link on its own words when the same words come earlier in the paragraph", async () => {
		const links = await placed({
			body:
				"<w:p>" +
				run("Click here to read, or ") +
				'<w:hyperlink r:id="rIdLink">' +
				run("here") +
				"</w:hyperlink>" +
				run(" to download") +
				"</w:p>",
			relationships: [{ id: "rIdLink", type: "hyperlink", target: "https://example.com/file", external: true }]
		})

		expect(links).toEqual([
			{ text: "here", start: "Click here to read, or ".length, target: { kind: "external", href: "https://example.com/file" } }
		])
	})

	it("places a link field after the same words", async () => {
		const links = await placed({
			body: "<w:p>" + run("Mail Mail ") + field('HYPERLINK "mailto:a@b.c"', "Mail") + "</w:p>"
		})

		expect(links.map(link => [link.text, link.start])).toEqual([["Mail", "Mail Mail ".length]])
	})

	it("makes REF and PAGEREF fields with \\h links to their bookmark", async () => {
		const links = await placed({
			body:
				"<w:p>" +
				run("See ") +
				field("REF Fig3 \\h", "Figure 3") +
				run(" on page ") +
				field("PAGEREF Fig3 \\h", "1") +
				"</w:p>" +
				BOOKMARK
		})

		expect(links.map(link => [link.text, link.start, link.target])).toEqual([
			["Figure 3", 4, { kind: "internal", anchor: "Fig3" }],
			["1", "See Figure 3 on page ".length, { kind: "internal", anchor: "Fig3" }]
		])
	})

	it("leaves a cross-reference without \\h as plain text", async () => {
		const links = await placed({ body: "<w:p>" + run("See ") + field("REF Fig3", "Figure 3") + "</w:p>" + BOOKMARK })

		expect(links).toEqual([])
	})

	it("gives a TOC entry's PAGEREF \\h inside its hyperlink one range, not two", async () => {
		const links = await placed({
			body:
				'<w:p><w:hyperlink w:anchor="Fig3">' +
				run("Figure 3\t") +
				field("PAGEREF Fig3 \\h", "1") +
				"</w:hyperlink></w:p>" +
				BOOKMARK
		})

		expect(links.map(link => [link.text, link.target])).toEqual([["Figure 3\t1", { kind: "internal", anchor: "Fig3" }]])
	})
})

describe("crossReferenceTarget", () => {
	it("reads the bookmark of REF, PAGEREF and NOTEREF with \\h only", () => {
		expect(crossReferenceTarget("REF _Ref123 \\h")).toEqual({ kind: "internal", anchor: "_Ref123", tooltip: undefined })
		expect(crossReferenceTarget(" PAGEREF _Toc9 \\h ")).toEqual({ kind: "internal", anchor: "_Toc9", tooltip: undefined })
		expect(crossReferenceTarget("NOTEREF _Ref7 \\f \\H")).toEqual({ kind: "internal", anchor: "_Ref7", tooltip: undefined })
		expect(crossReferenceTarget("REF _Ref123 \\p")).toBeUndefined()
		expect(crossReferenceTarget("REF \\h")).toBeUndefined()
		expect(crossReferenceTarget("SEQ Figure \\h")).toBeUndefined()
	})
})

describe("paragraphLinks without a map", () => {
	it("leaves out a link whose words occur more than once rather than guess", async () => {
		const model = await modelOf({
			body:
				"<w:p>" +
				run("here and ") +
				'<w:hyperlink w:anchor="a">' +
				run("here") +
				"</w:hyperlink>" +
				run(", then ") +
				'<w:hyperlink w:anchor="b">' +
				run("there") +
				"</w:hyperlink></w:p>"
		})
		const part = model.parts[model.stories[0]?.part ?? -1]

		expect(part).toBeDefined()

		if (part === undefined) return

		const paragraph = part.kinds.indexOf(Item.Paragraph)
		const text = part.paragraphText(paragraph)

		expect(paragraphLinks(part, paragraph, text, RevisionView.Final).map(link => text.slice(link.start, link.end))).toEqual(["there"])
	})
})

describe("link targets with an anchor", () => {
	const link = (attributes: string): string => `<w:p><w:hyperlink ${attributes}>${run("link")}</w:hyperlink></w:p>`

	async function targets(body: string, target: string): Promise<(DocxLinkTarget | undefined)[]> {
		return (await placed({ body, relationships: [{ id: "rIdL", type: "hyperlink", target, external: true }] })).map(
			found => found.target
		)
	}

	it("makes a relationship's anchor the place in its outside target", async () => {
		expect(await targets(link('r:id="rIdL" w:anchor="install"'), "https://e.example/docs")).toEqual([
			{ kind: "external", href: "https://e.example/docs#install" }
		])
		expect(await targets(link('r:id="rIdL" w:anchor="a b#é"'), "https://e.example/docs#")).toEqual([
			{ kind: "external", href: "https://e.example/docs#a%20b%23%C3%A9" }
		])
		// A fragment of its own stays; an empty anchor is none.
		expect(await targets(link('r:id="rIdL" w:anchor="b"'), "https://e.example/docs#a")).toEqual([
			{ kind: "external", href: "https://e.example/docs#a" }
		])
		expect(await targets(link('r:id="rIdL" w:anchor="" w:docLocation="sec"'), "https://e.example/docs")).toEqual([
			{ kind: "external", href: "https://e.example/docs#sec" }
		])
		expect(await targets(link('r:id="rIdL" w:anchor="install"'), " https://e.example/docs ")).toEqual([
			{ kind: "external", href: "https://e.example/docs#install" }
		])
	})

	it("keeps an anchor alone, and one beside a target no link opens, inside the document", async () => {
		expect(await targets(link('w:anchor="here"'), "https://e.example/")).toEqual([{ kind: "internal", anchor: "here" }])

		for (const target of ["ms-help://MS.X/doc.htm", "file:///C:/a.docx", "other.docx"])
			expect(await targets(link('r:id="rIdL" w:anchor="here"'), target)).toEqual([{ kind: "internal", anchor: "here" }])
	})

	it("reads a HYPERLINK field with a URL and \\l the same way", () => {
		const target = (instruction: string): unknown => {
			const { tooltip: _, ...rest } = parseHyperlinkField(instruction) ?? { tooltip: undefined }

			return rest
		}

		expect(target('HYPERLINK "https://e.example/docs" \\l "sec" \\o "Tip"')).toEqual({
			kind: "external",
			href: "https://e.example/docs#sec"
		})
		expect(target('HYPERLINK "https://e.example/docs#a" \\l "sec"')).toEqual({ kind: "external", href: "https://e.example/docs#a" })
		expect(target('HYPERLINK "https://e.example/docs" \\l ""')).toEqual({ kind: "external", href: "https://e.example/docs" })
		expect(target('HYPERLINK "" \\l "sec"')).toEqual({ kind: "internal", anchor: "sec" })
		expect(target('HYPERLINK "file:///C:/a.docx" \\l "sec"')).toEqual({ kind: "internal", anchor: "sec" })
	})
})

describe("bookmarks a link names", () => {
	it("are matched exactly first, else in any case, the first of several", () => {
		const spelling = bookmarkSpelling(["Mixed", "mixed", "Section2", "SECTION2"])

		expect(["mixed", "Mixed", "MIXED", "section2", "other"].map(spelling)).toEqual(["mixed", "Mixed", "Mixed", "Section2", undefined])
	})

	it("between blocks go to the next paragraph of their story, at its end to the one before", async () => {
		const mark = (id: number, name: string): string => `<w:bookmarkStart w:id="${id}" w:name="${name}"/><w:bookmarkEnd w:id="${id}"/>`
		const para = (text: string): string => `<w:p>${run(text)}</w:p>`
		const model = await modelOf({
			body:
				mark(1, "beforeParagraph") +
				para("one") +
				mark(2, "beforeTable") +
				`<w:tbl><w:tblGrid><w:gridCol w:w="2000"/></w:tblGrid><w:tr><w:tc>${mark(3, "inCell")}${para("two")}</w:tc></w:tr></w:tbl>` +
				mark(4, "beforeControl") +
				`<w:sdt><w:sdtContent>${para("three")}</w:sdtContent></w:sdt>` +
				`<w:p>${mark(5, "inside")}${run("four")}</w:p>` +
				mark(6, "atEnd"),
			footnotes: `<w:footnote w:id="1">${para("note one")}${mark(7, "noteEnd")}</w:footnote><w:footnote w:id="2">${para("note two")}</w:footnote>`
		})
		const texts = new Map<string, string>()

		for (const part of model.parts) {
			for (let k = 0; k < part.bookmarks.count; k++)
				texts.set(part.bookmarkName(k) ?? "", part.paragraphText(bookmarkParagraph(part, part.bookmarks.start[k] ?? -1)))
		}

		expect(Object.fromEntries(texts)).toEqual({
			beforeParagraph: "one",
			beforeTable: "two",
			inCell: "two",
			beforeControl: "three",
			inside: "four",
			atEnd: "four",
			noteEnd: "note one"
		})

		// One that is laid out is preferred; without any the nearest stays.
		const body = model.parts[0]
		const start = body?.bookmarks.start[0] ?? -1

		if (body === undefined) throw new Error("No body")

		const shown = (text: string) => (paragraph: number) => body.paragraphText(paragraph) === text

		expect(body.paragraphText(bookmarkParagraph(body, start, shown("three")))).toBe("three")
		expect(body.paragraphText(bookmarkParagraph(body, start, shown("none")))).toBe("one")
	})

	it("are found in a long run of them at the end of a story", async () => {
		const box = `<w:r><w:pict><v:shape><v:textbox><w:txbxContent><w:p>${run("box")}</w:p></w:txbxContent></v:textbox></v:shape></w:pict></w:r>`
		const model = await modelOf({
			body: `<w:p>${run("last")}${box}</w:p>${Array.from({ length: 20_000 }, (_, k) => `<w:bookmarkStart w:id="${k}" w:name="b${k}"/>`).join("")}`
		})
		const body = model.parts[0]

		if (body === undefined) throw new Error("No body")

		const paragraph = body.kinds.indexOf(Item.Paragraph)

		expect(body.bookmarks.count).toBe(20_000)
		// The paragraph itself, not the one of the text box in it.
		expect(new Set(Array.from(body.bookmarks.start, start => bookmarkParagraph(body, start)))).toEqual(new Set([paragraph]))
	})
})
