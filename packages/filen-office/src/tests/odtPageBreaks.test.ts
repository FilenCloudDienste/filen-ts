import { TextSelection } from "prosemirror-state"
import { describe, expect, it } from "vitest"
import type { DocxEditorCommand } from "@filen/office/core/docx/edit"
import { bytesSource } from "@filen/office/core/opc"
import { decodeUtf8 } from "@filen/office/core/xml"
import { splitParagraph } from "../core/docx/paged/index"
import { translateOdt } from "../core/odt/index"
import { documentXml, layOutOdt, odtBytes, partText, translated, type OdtParts } from "./odtFixtures"
import { editOdt, odtEditsOf, paragraphAt, saveOdt, zipPartText, type OdtEditing } from "./odtWriteFixtures"

// Page breaks ODF asks for beside a block: before it (fo:break-before), after it (fo:break-after, WordprocessingML has
// none: the next block starts the page), and before a table (its first paragraph starts the page). Read, and kept as
// the edit shows them when a block beside one changes.

const STYLES =
	'<style:default-style style:family="paragraph"><style:text-properties fo:font-size="12pt"/></style:default-style>' +
	'<style:style style:name="Standard" style:family="paragraph"/>' +
	'<style:style style:name="Ends" style:family="paragraph" style:parent-style-name="Standard"><style:paragraph-properties fo:break-after="page"/></style:style>'
const paragraphStyle = (name: string, properties: string, parent = "Standard"): string =>
	`<style:style style:name="${name}" style:family="paragraph" style:parent-style-name="${parent}"><style:paragraph-properties ${properties}/></style:style>`
const tableStyle = (properties: string): string =>
	`<style:style style:name="Tab" style:family="table"><style:table-properties style:width="10cm" table:align="left" ${properties}/></style:style>`
const p = (text: string, style?: string): string => `<text:p${style === undefined ? "" : ` text:style-name="${style}"`}>${text}</text:p>`
const table = (...cells: string[]): string =>
	`<table:table table:name="T" table:style-name="Tab"><table:table-column table:number-columns-repeated="${cells.length}"/><table:table-row>${cells.map(text => `<table:table-cell>${text}</table:table-cell>`).join("")}</table:table-row></table:table>`

// The paragraphs of a document.xml, "|" before each that starts a page.
const shown = (document: string): string =>
	[...document.matchAll(/<w:p(?: [^>]*)?>.*?<\/w:p>|<w:p\/>/gsu)]
		.map(
			([paragraph]) =>
				`${/<w:pageBreakBefore\/>/u.test(paragraph) ? "|" : ""}${[...paragraph.matchAll(/<w:t(?: [^>]*)?>([^<]*)/gu)].map(match => match[1]).join("")}`
		)
		.join(" ")

const read = async (body: string, automatic = ""): Promise<string> => shown(await documentXml({ styles: STYLES, automatic, body }))
const pages = async (body: string, automatic = ""): Promise<number> =>
	(await layOutOdt(odtBytes({ styles: STYLES, automatic, body }))).pages

describe("ODT page breaks after a paragraph", () => {
	it("are read from its common style, directly and through an automatic one", async () => {
		const automatic = paragraphStyle("P1", 'fo:text-align="center"', "Ends") + paragraphStyle("P2", 'fo:break-after="auto"', "Ends")

		expect(await read(p("a", "Ends") + p("b"))).toBe("a |b")
		expect(await read(p("a", "P1") + p("b"), automatic)).toBe("a |b")
		expect(await read(p("a", "P2") + p("b"), automatic)).toBe("a b")
		expect(await pages(p("a", "Ends") + p("b", "P1") + p("c"), automatic)).toBe(3)
	})

	it("are one with those before it, the last stated nearest the paragraph in the place of any other", async () => {
		const styles = STYLES + paragraphStyle("Starts", 'fo:break-before="page"')
		const automatic =
			paragraphStyle("P1", 'fo:break-before="page"', "Ends") +
			paragraphStyle("P2", 'fo:break-before="auto"', "Ends") +
			paragraphStyle("P3", 'fo:break-after="page"', "Starts") +
			paragraphStyle("P4", 'fo:break-after="auto"', "Starts") +
			paragraphStyle("P5", 'fo:break-before="page" fo:break-after="page"') +
			paragraphStyle("P6", 'fo:break-after="page" fo:break-before="page"')
		const common =
			styles + paragraphStyle("C1", 'fo:break-before="page"', "Ends") + paragraphStyle("C2", 'fo:break-after="page"', "Starts")

		for (const [style, want] of [
			["Ends", "a b |c"],
			["Starts", "a |b c"],
			["P1", "a |b c"],
			["P2", "a b c"],
			["P3", "a b |c"],
			["P4", "a b c"],
			["P5", "a b |c"],
			["P6", "a |b c"]
		] as const) {
			const parts = { styles, automatic, body: p("a") + p("b", style) + p("c") }

			if (style !== "Starts") expect(shown(await documentXml(parts)), style).toBe(want)

			expect((await layOutOdt(odtBytes(parts))).pages, style).toBe(want.split("|").length)
		}

		for (const style of ["C1", "C2"]) {
			const parts = { styles: common, body: p("a") + p("b", style) + p("c") }

			expect((await layOutOdt(odtBytes(parts))).pages, style).toBe(2)
			expect(shown(await documentXml(parts)), style).toBe(style === "C1" ? "a b c" : "a b |c")
		}

		const tables = p("a") + table(p("b")) + p("c")

		expect(await read(tables, tableStyle('fo:break-before="page" fo:break-after="page"'))).toBe("a b |c")
		expect(await read(tables, tableStyle('fo:break-after="page" fo:break-before="page"'))).toBe("a |b c")
	})

	it("go to the next block of the body, past what the paragraph or a table holds", async () => {
		const note =
			'<text:note text:id="n1" text:note-class="footnote"><text:note-citation>1</text:note-citation><text:note-body><text:p>note</text:p></text:note-body></text:note>'
		const parts: OdtParts = { styles: STYLES, body: p(`a${note}`, "Ends") + p("b") }
		const translation = await translated(parts)

		expect(shown(partText(translation, "word/document.xml"))).toBe("a |b")
		expect(partText(translation, "word/footnotes.xml")).not.toContain("pageBreakBefore")
		expect(await read(table(p("cell")) + p("after"), tableStyle('fo:break-after="page"'))).toBe("cell |after")
		expect(await read(p("a", "Ends") + table(p("cell")) + p("after"), tableStyle(""))).toBe("a |cell after")
	})

	it("mean nothing in a table's cell", async () => {
		const automatic = tableStyle("") + paragraphStyle("P1", 'fo:break-after="page"')

		for (const style of ["Ends", "P1"]) {
			expect(await read(table(p("cell", style), p("next")) + p("after"), automatic)).toBe("cell next after")
			expect(await pages(table(p("cell", style)) + p("after"), automatic)).toBe(1)
		}

		const nested = table(p("x") + table(p("inner")).replace('"Tab"', '"In"') + p("y"))
		const breaking = tableStyle("") + tableStyle('fo:break-before="page" fo:break-after="page"').replace('"Tab"', '"In"')

		expect(await read(nested + p("after"), breaking)).toBe("x inner y after")
	})
})

describe("ODT page breaks before a table", () => {
	const auto = paragraphStyle("P1", 'fo:break-before="auto"')

	it("hold whatever its first paragraph's style says of its own", async () => {
		for (const [body, automatic] of [
			[p("a") + table(p("cell", "P1")), tableStyle('fo:break-before="page"') + auto],
			[p("a", "Ends") + table(p("cell", "P1")), tableStyle("") + auto]
		] as const) {
			const document = await documentXml({ styles: STYLES, automatic, body })

			expect(document.match(/<w:pageBreakBefore[^>]*>/gu)).toEqual(["<w:pageBreakBefore/>"])
			expect(await pages(body, automatic)).toBe(2)
		}
	})

	it("leave the other paragraphs of its first cell theirs", async () => {
		const document = await documentXml({
			styles: STYLES,
			automatic: tableStyle('fo:break-before="page"') + auto,
			body: p("a") + table(p("cell") + p("second", "P1"))
		})

		expect(document.match(/<w:pageBreakBefore[^>]*>/gu)).toEqual(["<w:pageBreakBefore/>", '<w:pageBreakBefore w:val="0"/>'])
	})
})

// A paragraph with a drop cap, whose letters WordprocessingML has as a paragraph before it.
const capStyle = (name: string, properties: string, parent = "Standard"): string =>
	`<style:style style:name="${name}" style:family="paragraph" style:parent-style-name="${parent}"><style:paragraph-properties ${properties}><style:drop-cap style:lines="2" style:length="1"/></style:paragraph-properties></style:style>`
const CHAPTERS =
	STYLES + paragraphStyle("Starts", 'fo:break-before="page"') + capStyle("Chap", 'fo:break-before="page"') + capStyle("Plain", "")

describe("ODT page breaks before a drop cap", () => {
	it("start one page, its letters and text together", async () => {
		const automatic = capStyle("On", "", "Starts") + capStyle("Off", 'fo:break-before="auto"', "Starts")

		for (const [body, want] of [
			[p("a") + p("Drop", "Chap") + p("z"), 2],
			[p("a", "Ends") + p("Drop", "Chap") + p("z"), 2],
			[p("a") + p("Drop", "On") + p("z"), 2],
			[p("a") + p("Drop", "Off") + p("z"), 1],
			[p("a", "Ends") + p("Drop", "Off") + p("z"), 2],
			[p("a", "Ends") + p("Drop", "Plain") + p("z"), 2]
		] as const)
			expect((await layOutOdt(odtBytes({ styles: CHAPTERS, automatic, body }))).pages, body).toBe(want)
	})
})

type Edit = (e: OdtEditing) => Promise<void> | void

const command =
	(paragraph: number, value: object): Edit =>
	async e => {
		const at = paragraphAt(e, paragraph) + 1

		e.session.dispatch(e.session.state.tr.setSelection(TextSelection.create(e.session.state.doc, at)))
		expect(await e.editor.execute(value as DocxEditorCommand)).toBe(true)
	}
const type =
	(paragraph: number, text: string): Edit =>
	e => {
		e.session.dispatch(e.session.state.tr.insertText(text, paragraphAt(e, paragraph) + 1))
	}
const enter =
	(paragraph: number, offset: number): Edit =>
	e => {
		const at = paragraphAt(e, paragraph) + 1 + offset

		e.session.dispatch(e.session.state.tr.setSelection(TextSelection.create(e.session.state.doc, at)))

		const split = splitParagraph(e.session.state, e.session.formats)

		if (split === null) throw new Error("no split")

		e.session.dispatch(split)
	}
const remove =
	(paragraph: number): Edit =>
	e => {
		const at = paragraphAt(e, paragraph)

		e.session.dispatch(e.session.state.tr.delete(at, at + (e.session.state.doc.nodeAt(at)?.nodeSize ?? 0)))
	}
const flow = (paragraph: number, pageBreakBefore: boolean): Edit => command(paragraph, { type: "paragraph.flow", pageBreakBefore })

interface Saved {
	shown: string
	body: string
	automatic: string
}

async function save(body: string, automatic: string, ...edits: Edit[]): Promise<Saved> {
	const e = await editOdt(odtBytes({ styles: STYLES, automatic, body }))

	expect(e.locked).toBe(0)

	return edited(e, edits)
}

async function run(e: OdtEditing, edits: readonly Edit[]): Promise<OdtEditing> {
	for (const edit of edits) await edit(e)

	return e
}

async function edited(e: OdtEditing, edits: readonly Edit[]): Promise<Saved> {
	await run(e, edits)

	const { bytes } = await saveOdt(e)
	const content = await zipPartText(bytes)
	const back = await translateOdt(bytesSource(bytes))

	if (!back.ok) throw new Error(back.message)

	return {
		shown: shown(decodeUtf8(back.translation.parts.get("word/document.xml") as Uint8Array)),
		body: content.slice(content.indexOf("<office:text>") + 13, content.indexOf("</office:text>")),
		automatic: content.slice(0, content.indexOf("<office:body>"))
	}
}

describe("ODT page breaks in a save", () => {
	const own = paragraphStyle("P1", 'fo:break-after="page"')
	const mastered = (name: string, properties = "", parent = "Standard", page = "Standard"): string =>
		`<style:style style:name="${name}" style:family="paragraph" style:parent-style-name="${parent}" style:master-page-name="${page}"><style:paragraph-properties ${properties}/></style:style>`

	it("stay where the edit shows them, the paragraph asking for one or the one after it changed", async () => {
		for (const style of ["Ends", "P1"]) {
			const body = p("start") + p("a", style) + p("b") + p("c")
			const cases: readonly [string, Edit[], string][] = [
				["typed into", [type(1, "X")], "start Xa |b c"],
				["the next typed into", [type(2, "X")], "start a |Xb c"],
				["both typed into", [type(1, "X"), type(2, "Y")], "start Xa |Yb c"],
				["split", [enter(1, 1)], "start a  |b c"],
				["split at its start", [enter(1, 0)], "start  a |b c"],
				["the next deleted", [remove(2)], "start a c"],
				["the next deleted, the last typed into", [remove(2), type(2, "X")], "start a Xc"],
				["deleted", [remove(1)], "start |b c"],
				["deleted, the next typed into", [remove(1), type(1, "X")], "start |Xb c"],
				["the next no longer starting a page", [flow(2, false)], "start a b c"],
				["the last starting one too", [flow(3, true)], "start a |b |c"]
			]

			for (const [name, edits, want] of cases) expect((await save(body, own, ...edits)).shown, `${style}: ${name}`).toBe(want)
		}
	})

	it("stay both before and after a paragraph whose style asks for one after it", async () => {
		// Every style written gives one break: LibreOffice keeps no other.
		const single = (automatic: string): void => {
			for (const [tag] of automatic.matchAll(/<style:(?:paragraph|table)-properties [^>]*>/gu))
				expect(tag.includes("fo:break-before") && tag.includes("fo:break-after"), tag).toBe(false)
		}
		const cases: readonly [string, string, Edit[], string][] = [
			["the one before it deleted", p("start") + p("a", "S") + p("b", "S") + p("c") + p("d"), [remove(1)], "start |b |c d"],
			["a page break given", p("start") + p("b", "S") + p("c") + p("d"), [flow(1, true)], "start |b |c d"],
			[
				"a page break given, the next typed into",
				p("start") + p("b", "S") + p("c") + p("d"),
				[flow(1, true), type(2, "X")],
				"start |b |Xc d"
			],
			[
				"three in a row, the one before them deleted",
				p("start") + p("a", "S") + p("b", "S") + p("c", "S") + p("d"),
				[remove(1)],
				"start |b |c |d"
			],
			["a table after it", p("start") + p("a", "S") + p("b", "S") + table(p("c")) + p("d"), [remove(1)], "start |b |c d"],
			["a page break taken back", p("start") + p("a", "S") + p("b", "S") + p("c") + p("d"), [flow(2, false)], "start a b |c d"]
		]

		for (const style of ["Ends", "P1"])
			for (const [name, body, edits, want] of cases) {
				const saved = await save(body.replaceAll('"S"', `"${style}"`), own + tableStyle(""), ...edits)

				expect(saved.shown, `${style}: ${name}`).toBe(want)
				single(saved.automatic)
			}
	})

	it("show a style's before them where the paragraph's own style stated another", async () => {
		const styles = STYLES + paragraphStyle("Starts", 'fo:break-before="page"')
		const apply = command(1, { type: "style.apply", styleId: "Starts" })
		// As LibreOffice writes a paragraph without breaks.
		const none = 'fo:break-before="auto" fo:break-after="auto"'

		for (const [properties, parent, edit, want] of [
			[none, "Standard", apply, 2],
			['fo:break-after="auto"', "Standard", apply, 2],
			['fo:break-after="page"', "Standard", apply, 3],
			[none, "Starts", flow(1, true), 2],
			[none, "Starts", command(1, { type: "align.center" }), 1],
			['fo:break-after="page"', "Starts", flow(1, true), 3],
			['fo:break-after="page"', "Starts", command(1, { type: "align.center" }), 2]
		] as const)
			for (const typed of [false, true]) {
				const automatic = paragraphStyle("P1", properties, parent)
				const e = await editOdt(odtBytes({ styles, automatic, body: p("start") + p("a", "P1") + p("b") }))

				await edit(e)
				if (typed) type(2, "X")(e)

				expect((await layOutOdt((await saveOdt(e)).bytes)).pages, `${properties} over ${parent}`).toBe(want)
			}
	})

	it("stay in a row of blocks of a page each, one changed", async () => {
		const names = ["b", "c", "d", "e", "f", "g", "h", "i"]
		const list =
			'<text:list-style style:name="L1"><text:list-level-style-number text:level="1" style:num-format="1"/></text:list-style>'

		for (const style of ["Ends", "P1"])
			for (const row of [
				names.map(name => p(name, style)),
				names.map((name, k) => (k % 2 === 0 ? p(name, style) : table(p(name)))),
				[
					`<text:list text:style-name="L1">${names.map(name => `<text:list-item>${p(name, style)}</text:list-item>`).join("")}</text:list>`
				]
			]) {
				const body = p("start") + p("a", style) + row.join("") + p("end")
				const automatic = own + list + tableStyle('fo:break-after="page"')
				const rest = `${names.map(name => `|${name}`).join(" ")} |end`

				expect((await save(body, automatic, remove(1))).shown).toBe(`start ${rest}`)
				expect((await save(body, automatic, enter(1, 0))).shown).toBe(`start  a ${rest}`)
				expect((await save(body, automatic, flow(1, true))).shown).toBe(`start |a ${rest}`)
				expect((await save(body, automatic, command(1, { type: "style.apply", styleId: "Standard" }))).shown).toBe(
					`start a ${rest}`
				)
			}
	})

	it("go from a table the document starts with", async () => {
		const automatic = tableStyle('fo:break-before="page"')

		expect((await save(table(p("cell"), p("x")) + p("b"), automatic, flow(0, false))).shown).toBe("cell x b")
	})

	it("stay beside a table with a background image", async () => {
		const automatic =
			'<style:style style:name="Tab" style:family="table"><style:table-properties style:width="10cm" table:align="left"><style:background-image xlink:href="Pictures/a.png"/></style:table-properties></style:style>'
		const body = p("start") + p("a", "Ends") + table(p("cell")) + p("b")

		expect((await save(body, automatic, enter(1, 1))).shown).toBe("start a  |cell b")

		const removed = await save(body, automatic, remove(1))

		expect(removed.shown).toBe("start |cell b")
		expect(removed.automatic.match(/<style:background-image[^>]*xlink:href="Pictures\/a.png"/gu)).toHaveLength(2)
	})

	it("stay beside alike empty paragraphs, only one of them asking for one", async () => {
		for (const style of ["Ends", "P1"])
			for (const [at, want] of [
				[1, "start  |b"],
				[2, "start  |b"]
			] as const) {
				const body = `${p("start")}<text:p/><text:p text:style-name="${style}"/>${p("b")}`

				expect((await save(body, own, remove(at))).shown, style).toBe(want)
				expect((await save(body, own, remove(at), type(2, "X"))).shown, style).toBe(want.replace("b", "Xb"))
			}
	})

	it("stay in and beside lists", async () => {
		const automatic =
			own +
			'<text:list-style style:name="L1"><text:list-level-style-number text:level="1" style:num-format="1" style:num-suffix="."><style:list-level-properties text:list-level-position-and-space-mode="label-alignment"><style:list-level-label-alignment text:label-followed-by="listtab" fo:text-indent="-0.635cm" fo:margin-left="1.27cm"/></style:list-level-properties></text:list-level-style-number></text:list-style>'
		const list = (...items: string[]): string =>
			`<text:list text:style-name="L1">${items.map(item => `<text:list-item>${item}</text:list-item>`).join("")}</text:list>`

		for (const style of ["Ends", "P1"]) {
			const inList = p("start") + list(p("a"), p("b", style)) + p("c") + p("d")
			const after = p("start") + p("a", style) + list(p("b"), p("c")) + p("d")

			expect((await save(inList, automatic, remove(3))).shown).toBe("start a b d")
			expect((await save(inList, automatic, type(2, "X"))).shown).toBe("start a Xb |c d")
			expect((await save(inList, automatic, remove(2))).shown).toBe("start a |c d")
			expect((await save(after, automatic, remove(1))).shown).toBe("start |b c d")
			expect((await save(after, automatic, flow(2, false))).shown).toBe("start a b c d")
			expect((await save(after, automatic, type(3, "X"))).shown).toBe("start a |b Xc d")
		}
	})

	it("go with a drop cap", async () => {
		const automatic =
			own +
			'<style:style style:name="P9" style:family="paragraph" style:parent-style-name="Standard"><style:paragraph-properties><style:drop-cap style:lines="2" style:length="1"/></style:paragraph-properties></style:style>'
		const body = p("start") + p("a", "Ends") + p("Dropped", "P9") + p("c")

		expect((await save(body, automatic)).shown).toBe("start a |D ropped c")
		expect((await save(body, automatic, type(0, "X"))).body).toBe(body.replace("start", "Xstart"))
		expect((await save(body, automatic, remove(1))).shown).toBe("start |D ropped c")

		expect((await save(body, automatic, flow(2, false))).shown).toBe("start a D ropped c")

		// The block that gave the break restyled or written anew.
		const plain = command(1, { type: "style.apply", styleId: "Standard" })

		expect((await save(body, automatic, plain)).shown).toBe("start a |D ropped c")

		const after = p("start") + table(p("a")) + p("Dropped", "P9") + p("c")

		expect(
			(await save(after, automatic + tableStyle('fo:break-after="page"'), command(1, { type: "table.align", align: "center" }))).shown
		).toBe("start a |D ropped c")
	})

	it("go with a drop cap whose common style asks for one", async () => {
		const automatic = own + capStyle("Off", 'fo:break-before="auto"', "Starts")
		const saved = async (body: string, ...edits: Edit[]): Promise<{ pages: number; body: string }> => {
			const e = await editOdt(odtBytes({ styles: CHAPTERS, automatic, body }))

			for (const edit of edits) await edit(e)

			const { bytes } = await saveOdt(e)
			const content = await zipPartText(bytes)

			return {
				pages: (await layOutOdt(bytes)).pages,
				body: content.slice(content.indexOf("<office:text>") + 13, content.indexOf("</office:text>"))
			}
		}
		const body = p("a") + p("Drop", "Chap") + p("z")

		// Paragraphs of the edit: a, D, rop, z.
		expect((await saved(body, type(2, "X"))).body).toBe(body.replace("Drop", "DXrop"))
		expect((await saved(body, type(0, "X"))).pages).toBe(2)
		expect((await saved(body, enter(2, 1))).pages).toBe(2)
		expect((await saved(body, flow(1, false))).pages).toBe(1)
		expect((await saved(body, command(2, { type: "paragraph.spacing", before: 6 }))).pages).toBe(2)
		// The letters keep the style that asks for the page.
		expect((await saved(body, command(2, { type: "style.apply", styleId: "Standard" }))).pages).toBe(2)

		for (const before of ["Ends", "P1"]) {
			const off = p("a", before) + p("Drop", "Off") + p("z")

			expect((await saved(off, type(2, "X"))).pages).toBe(2)
			expect((await saved(off, remove(1))).pages, before).toBe(1)
			expect((await saved(off, remove(0))).pages).toBe(1)
			expect((await saved(off, flow(1, false))).pages).toBe(1)
		}
	})

	it("stay off after a paragraph whose own style takes back its common style's", async () => {
		const automatic = capStyle("C1", 'fo:break-after="auto"', "Ends")
		const body = p("s") + p("Drop", "C1") + p("e") + p("f")

		expect((await save(body, automatic, enter(2, 1))).shown).toBe("s D r op e f")
		expect((await save(body, automatic, command(2, { type: "table.insert", rows: 1, cols: 1 }))).shown.replace(/ +/gu, " ")).toBe(
			"s D rop e f"
		)
	})

	it("stay before and after a section of columns", async () => {
		const automatic =
			own +
			tableStyle('fo:break-after="page"') +
			tableStyle("").replace('"Tab"', '"In"') +
			'<style:style style:name="S" style:family="section"><style:section-properties><style:columns fo:column-count="2" fo:column-gap="0.5cm"/></style:section-properties></style:style>'
		const section = (name: string, ...paragraphs: string[]): string =>
			`<text:section text:style-name="S" text:name="${name}">${paragraphs.join("")}</text:section>`
		const saved = async (body: string, ...edits: Edit[]): Promise<string> =>
			(await edited(await editOdt(odtBytes({ styles: STYLES, automatic, body })), edits)).shown
		const standard = (paragraph: number): Edit => command(paragraph, { type: "style.apply", styleId: "Standard" })

		for (const style of ["Ends", "P1"]) {
			const body = p("start") + section("A", p("a"), p("b", style)) + section("B", p("c"), p("d")) + p("end")

			expect(await saved(body, type(1, "X"))).toBe("start Xa b |c d end")
			expect(await saved(body, type(2, "X"))).toBe("start a Xb |c d end")
			expect(await saved(body, standard(2)), style).toBe("start a b |c d end")

			const empty = p("start") + section("A", p("a", style), p("")) + section("B", p("c")) + p("end")

			expect(await saved(empty, type(1, "X"))).toBe("start Xa | c end")
			expect(await saved(empty, flow(2, false))).toBe("start a  c end")
		}

		// The translation adds a paragraph ending the section after the table.
		const body = p("start") + table(p("a"), p("b")) + section("B", p("c"), p("d")) + p("end")

		expect(await saved(body, type(1, "X"))).toBe("start Xa b  |c d end")
		expect(await saved(body, command(1, { type: "table.align", align: "center" }))).toBe("start a b  |c d end")

		const two = body.replace("<table:table ", `${table(p("x")).replace('"Tab"', '"In"')}<table:table `)

		expect(await saved(two, command(2, { type: "table.delete" }))).toBe("start x  |c d end")

		// Its last block (locked, as the section is), asking for a page, before another one than it was.
		const ends = p("start") + section("B", p("c"), table(p("a"), p("b"))) + p("d") + p("end")

		expect(await saved(ends, remove(1))).toBe("start c a b  end")
		expect(await saved(ends, flow(1, false))).toBe("start c a b  d end")
		expect(await saved(ends, type(1, "X"))).toBe("start c a b  |Xd end")
	})

	it("stay before the text after a section of columns, by the page style it names and with none left there", async () => {
		const automatic =
			own +
			tableStyle('fo:break-after="page"') +
			mastered("Again", 'fo:text-align="center"', "Standard", "Standard") +
			'<style:style style:name="S" style:family="section"><style:section-properties><style:columns fo:column-count="2" fo:column-gap="0.5cm"/></style:section-properties></style:style>'
		const section = `<text:section text:style-name="S" text:name="A">${p("a") + p("b")}</text:section>`
		const saved = async (body: string, edit: Edit): Promise<{ shown: string; content: string }> => {
			const e = await editOdt(odtBytes({ styles: STYLES, automatic, body }))

			return { shown: (await edited(e, [edit])).shown, content: await zipPartText((await saveOdt(e)).bytes) }
		}

		// Named by the first block of a section on the page before it, the page style would start a page of that section's own.
		expect((await saved(p("s") + section + p("c") + p("d", "Again") + p("e"), remove(3))).shown).toBe("s a b |d e")
		expect((await saved(p("s") + section + p("c", "Again"), remove(3))).shown).toBe("s a b")

		// The empty paragraph that ended the section before stays, no block standing before it any more.
		const { shown: left, content } = await saved(table(p("t")) + section + p("c"), command(0, { type: "table.delete" }))

		expect(left).toBe(" |a b c")
		expect(content).toContain(section)
	})

	it("go with the last section, all of it deleted and a table put where another started it", async () => {
		const automatic = tableStyle("").replace('style:family="table"', '$& style:master-page-name="Two"')
		const masters =
			'<style:master-page style:name="Standard" style:page-layout-name="pm1"/><style:master-page style:name="Two" style:page-layout-name="pm1"/>'

		for (const edits of [
			[command(2, { type: "table.delete" })],
			[command(2, { type: "table.delete" }), command(1, { type: "table.insert", rows: 1, cols: 1 })]
		]) {
			const e = await editOdt(odtBytes({ styles: STYLES, automatic, masters, body: p("a") + p("b") + table(p("c")) }))

			expect((await edited(e, edits)).shown.replace(/ +/gu, " ")).toBe("a b")
		}
	})

	it("do not come with a common style that names the page style, one of another given it", async () => {
		const styles = STYLES + mastered("Names", 'fo:break-before="auto"') + mastered("None", "", "Names", "")
		const e = await editOdt(odtBytes({ styles, body: p("a", "Names") + p("b", "None") + p("c") }))

		expect((await edited(e, [command(1, { type: "style.apply", styleId: "Names" })])).shown).toBe("a b c")
	})

	it("stay before a section of columns behind a list written anew", async () => {
		const automatic =
			own +
			mastered("P2", "", "Standard", "Two") +
			tableStyle("") +
			'<text:list-style style:name="L1"><text:list-level-style-number text:level="1" style:num-format="1"/></text:list-style><style:style style:name="S" style:family="section"><style:section-properties><style:columns fo:column-count="2" fo:column-gap="0.5cm"/></style:section-properties></style:style>'
		const masters =
			'<style:master-page style:name="Standard" style:page-layout-name="pm1"/><style:master-page style:name="Two" style:page-layout-name="pm1"/>'
		const item = (...paragraphs: string[]): string => `<text:list-item>${paragraphs.join("")}</text:list-item>`
		const body = `<text:list text:style-name="L1">${item(p("a"), p("b", "P1"))}${item(p("c"), p("d"))}${item(p("e", "P1"))}</text:list><text:section text:style-name="S" text:name="A">${table(p("t"))}${p("m", "P2")}</text:section>`
		const e = await editOdt(odtBytes({ styles: STYLES, automatic, masters, body }))

		expect((await edited(e, [enter(1, 1)])).shown.replace(/ +/gu, " ")).toBe("a b |c d e |t m")
	})

	it("stay before blocks that name the page style of a section the edit joins to the one before", async () => {
		const automatic = tableStyle("").replace('style:family="table"', '$& style:master-page-name="Two"')
		const styles = CHAPTERS + capStyle("Cap", "").replace('style:family="paragraph"', '$& style:master-page-name="Two"')
		const body = p("abcd") + p("wxyz") + table(p("t")) + p("Drop", "Cap") + p("z")
		const e = await editOdt(odtBytes({ styles, automatic, masters: TWO, body }))
		// The end of the first section with it: a table in the place of "cdwx".
		const insert: Edit = async ({ session, editor }) => {
			session.dispatch(
				session.state.tr.setSelection(TextSelection.create(session.state.doc, paragraphAt(e, 0) + 3, paragraphAt(e, 1) + 3))
			)
			expect(await editor.execute({ type: "table.insert", rows: 1, cols: 1 })).toBe(true)
		}

		expect((await edited(e, [insert])).shown).toBe("ab  yz t |D rop z")
	})

	it("stay in a section of columns behind a paragraph that names a page style and asks for one, others put before it", async () => {
		const automatic =
			paragraphStyle("P1", "", "Ends").replace('style:family="paragraph"', '$& style:master-page-name="Standard"') +
			'<style:style style:name="S" style:family="section"><style:section-properties><style:columns fo:column-count="2" fo:column-gap="0.5cm"/></style:section-properties></style:style>'
		const section = `<text:section text:style-name="S" text:name="A">${p("e")}</text:section>`
		const e = await editOdt(odtBytes({ styles: STYLES, automatic, masters: TWO, body: p("a") + p("bcd") + p("Next", "P1") + section }))
		const saved = await edited(e, [enter(1, 1), enter(2, 1), command(3, { type: "insert.sectionBreak", kind: "nextPage" })])

		expect(saved.shown.replace(/ +/gu, " ")).toBe("a b c d |Next |e")
		expect(saved.body).toContain(section)
	})

	it("stay in a section of columns behind a list given an item", async () => {
		const automatic =
			'<text:list-style style:name="L1"><text:list-level-style-number text:level="1" style:num-format="1"/></text:list-style><style:style style:name="S" style:family="section"><style:section-properties><style:columns fo:column-count="2" fo:column-gap="0.5cm"/></style:section-properties></style:style>'
		const section = `<text:section text:style-name="S" text:name="A">${p("d", "Ends")}${p("e")}</text:section>`
		const items = [p("a"), p("b"), p("c", "Ends")].map(item => `<text:list-item>${item}</text:list-item>`).join("")
		const copy: Edit = e => {
			const at = paragraphAt(e, 1)
			const item = e.session.state.doc.nodeAt(at)

			if (item === null) throw new Error("no paragraph")

			e.session.dispatch(e.session.state.tr.insert(at, item.copy(item.content)))
		}
		const saved = await save(p("start") + `<text:list text:style-name="L1">${items}</text:list>` + section, automatic, copy)

		expect(saved.shown).toBe("start a a b c |d |e")
		expect(saved.body).toContain(section)
	})

	it("leave the start tags of what stands as it did", async () => {
		const body = p("start") + p("a", "Ends") + p("b") + p("c")

		expect((await save(body, "", type(1, "X"))).body).toBe(body.replace(">a<", ">Xa<"))
		expect((await save(body, "", type(2, "X"))).body).toBe(body.replace(">b<", ">Xb<"))
		expect((await save(body, "", type(3, "X"))).body).toBe(body.replace(">c<", ">Xc<"))
		// A page break given to another paragraph is its own.
		expect((await save(body, "", flow(3, true))).shown).toBe("start a |b |c")
	})

	it("come with a style that asks for one only where the edit shows them", async () => {
		const apply = command(1, { type: "style.apply", styleId: "Ends" })

		expect((await save(p("start") + p("a") + p("b"), "", apply)).shown).toBe("start a b")
		expect((await save(p("start") + p("a") + p("b"), "", apply, flow(2, true))).shown).toBe("start a |b")
	})

	it("stay around a table asking for one after it", async () => {
		const automatic = tableStyle('fo:break-after="page"')
		const body = p("start") + table(p("cell"), p("x")) + p("b") + p("c")

		for (const [edits, want] of [
			[[type(1, "X")], "start Xcell x |b c"],
			[[type(3, "X")], "start cell x |Xb c"],
			[[remove(3)], "start cell x c"],
			[[flow(3, false)], "start cell x b c"]
		] as const)
			expect((await save(body, automatic, ...edits)).shown).toBe(want)
	})

	it("go from a table whose first paragraph no longer starts a page", async () => {
		const automatic = tableStyle('fo:break-before="page"') + paragraphStyle("P1", 'fo:break-before="auto"')

		for (const style of [undefined, "P1"]) {
			const {
				shown: read,
				automatic: styles,
				body
			} = await save(p("a") + table(p("cell", style), p("x")) + p("b"), automatic, flow(1, false))
			const name = /<table:table [^>]*table:style-name="([^"]+)"/u.exec(body)?.[1] ?? ""

			expect(read).toBe("a cell x b")
			expect(styles.slice(styles.indexOf(`style:name="${name}"`)).split("</style:style>")[0]).not.toContain('fo:break-before="page"')
		}
	})

	it("go from a table after a paragraph asking for one", async () => {
		const body = p("a", "Ends") + table(p("cell"), p("x")) + p("b")

		expect((await save(body, tableStyle(""), flow(1, false))).shown).toBe("a cell x b")
		expect((await save(body, tableStyle(""), remove(0))).shown).toBe("|cell x b")
		expect((await save(p("start") + body, tableStyle(""), remove(1))).shown).toBe("start |cell x b")
	})

	it("change nothing of the other blocks where one of a row that each ask for one changes", async () => {
		const names = ["b", "c", "d", "e", "f", "g"]
		const rest = names.map(name => `|${name}`).join(" ")
		const copy: Edit = e => {
			const at = paragraphAt(e, 1)
			const node = e.session.state.doc.nodeAt(at)

			if (node !== null) e.session.dispatch(e.session.state.tr.insert(at, node))
		}

		for (const style of ["Ends", "P1"]) {
			const row = names.map(name => p(name, style)).join("")
			const body = p("start") + p("a", style) + row + p("end")

			for (const [edit, want] of [
				[remove(1), `start ${rest} |end`],
				[copy, `start a a ${rest} |end`],
				[enter(1, 1), `start a  ${rest} |end`],
				[command(1, { type: "align.center" }), `start a ${rest} |end`],
				[command(2, { type: "align.center" }), `start a ${rest} |end`]
			] as const) {
				const written = await save(body, own, edit)

				expect(written.shown).toBe(want)
				// All but the one centred.
				expect(written.body).toContain(row.slice(row.indexOf(p("c", style))))
			}
		}
	})

	it("are not asked for by a style made from one that does where the edit shows none", async () => {
		const create = (paragraph: number): Edit =>
			command(paragraph, { type: "style.create", kind: "paragraph", name: "Mine", definition: { basedOn: "Ends", bold: true } })

		expect((await save(p("start") + p("a", "Ends") + p("b"), "", create(1), enter(1, 1))).shown).toBe("start a  |b")
		expect((await save(p("start") + p("a", "Ends") + p("b"), "", create(1))).shown).toBe("start a |b")
		expect((await save(p("start") + p("a") + p("b"), "", create(1))).shown).toBe("start a b")
	})

	it("stay as they are where a style is based on another", async () => {
		const styles =
			STYLES + paragraphStyle("Starts", 'fo:break-before="page"') + paragraphStyle("Mine", "") + paragraphStyle("Last", "", "Ends")

		for (const [style, base, want] of [
			["Mine", "Ends", "start a b"],
			["Last", "Standard", "start a |b"]
		] as const) {
			const e = await editOdt(odtBytes({ styles, body: p("start") + p("a", style) + p("b") }))

			expect((await edited(e, [command(1, { type: "style.modify", styleId: style, definition: { basedOn: base } })])).shown).toBe(
				want
			)
		}
	})

	it("stay before the paragraphs of a style based on one that starts a page, whatever they ask for after them", async () => {
		const styles = STYLES + paragraphStyle("Starts", 'fo:break-before="page"') + paragraphStyle("Mine", "")
		const automatic =
			tableStyle("") + paragraphStyle("P1", 'fo:break-after="page"', "Mine") + paragraphStyle("P2", 'fo:break-before="auto"', "Mine")

		for (const body of [
			p("start") + p("a", "Mine") + p("b", "P1") + p("c") + p("d", "P1") + p("e", "P2") + p("f"),
			p("start") + table(p("a", "P1"), p("b", "P1")) + p("c") + p("d", "P1") + p("e", "P1") + p("f")
		]) {
			const e = await editOdt(odtBytes({ styles, automatic, body }))
			const pagesOf = async (docx: string): Promise<string> =>
				[...docx.matchAll(/<w:p(?: [^>]*)?>.*?<\/w:p>/gsu)]
					.map(([paragraph]) =>
						/<w:pageBreakBefore\/>/u.test(paragraph) ||
						(/w:val="Mine"/u.test(paragraph) && !/<w:pageBreakBefore/u.test(paragraph))
							? "|"
							: "-"
					)
					.join("")

			await command(1, { type: "style.modify", styleId: "Mine", definition: { basedOn: "Starts" } })(e)

			const edit = decodeUtf8(
				(await odtEditsOf(e)).parts.get("word/document.xml") ?? (e.source.translation.parts.get("word/document.xml") as Uint8Array)
			)
			const { bytes } = await saveOdt(e)
			const back = await translateOdt(bytesSource(bytes))

			if (!back.ok) throw new Error(back.message)

			expect(await pagesOf(decodeUtf8(back.translation.parts.get("word/document.xml") as Uint8Array))).toBe(await pagesOf(edit))
		}
	})

	it("stay as they were beside a table whose first cell's paragraph asks for one", async () => {
		const automatic = own + tableStyle("") + paragraphStyle("P2", 'fo:break-before="page"')
		const body = p("start") + p("a") + table(p("b", "P2")) + p("c")

		// Neither the paragraph before the table nor the table asks for it.
		expect((await save(body, automatic, type(1, "X"))).body).toContain(p("Xa"))
		expect((await save(body, automatic, command(1, { type: "align.center" }))).automatic.match(/fo:break-after="page"/gu)).toHaveLength(
			1
		)

		// Nor does one the document starts with, whose own after it stays.
		const first = table(p("b", "P2"), p("x")) + p("c") + p("d")

		for (const edit of [type(0, "X"), command(0, { type: "align.center" })]) {
			const breaking = tableStyle('fo:break-after="page"') + paragraphStyle("P2", 'fo:break-before="page"')

			expect((await save(first, breaking, edit)).shown.replace("X", "")).toBe("|b x |c d")
		}
	})

	it("go with their blocks where all were formatted and one split, before a section of columns too", async () => {
		const columns =
			'<style:style style:name="S" style:family="section"><style:section-properties><style:columns fo:column-count="2" fo:column-gap="0.5cm"/></style:section-properties></style:style>'
		const body = `${p("start")}${table(p("t"))}${p("a", "Ends")}${p("b", "Ends")}<text:section text:style-name="S" text:name="A">${p("c")}${p("d")}</text:section>${p("end")}`
		const bold: Edit = async e => {
			const { state } = e.session

			// Up to the section.
			e.session.dispatch(state.tr.setSelection(TextSelection.create(state.doc, 1, paragraphAt(e, 3) + 2)))
			expect(await e.editor.execute({ type: "format.bold" })).toBe(true)
		}
		const e = await editOdt(odtBytes({ styles: STYLES, automatic: columns + tableStyle('fo:break-after="page"'), body }))
		const { shown: read, automatic } = await edited(e, [bold, enter(0, 2)])

		expect(read.replace(/ +/gu, " ")).toBe("st art t |a |b |c d end")
		expect(automatic).not.toContain('fo:break-before="page"')
	})

	it("leave the paragraphs of one list item that ask for one editable", async () => {
		const list =
			'<text:list-style style:name="L1"><text:list-level-style-number text:level="1" style:num-format="1"/></text:list-style>'

		for (const styles of [
			["Standard", "Ends", "Ends"],
			["Ends", "Ends", "P1"],
			["P1", "Ends", "Ends"]
		]) {
			const items = styles.map((style, index) => p("abc"[index] ?? "", style)).join("")
			// No block is locked (save).
			const written = await save(
				`<text:list text:style-name="L1"><text:list-item>${items}</text:list-item></text:list>${p("end")}`,
				own + list,
				type(1, "X")
			)

			expect(written.shown).toBe(styles[0] === "Standard" ? "a Xb |c |end" : "a |Xb |c |end")
		}
	})

	const move = (paragraph: number, direction: -1 | 1): Edit => command(paragraph, { type: "paragraph.move", direction })

	it("go from a block that names a page style and comes first after an edit", async () => {
		const styles = STYLES + mastered("Mast")
		const automatic =
			own + paragraphStyle("P2", 'fo:text-align="center"', "Ends") + mastered("P3", 'fo:text-align="center"', "Mast") + tableStyle("")
		const center = command(3, { type: "style.modify", styleId: "Standard", definition: { alignment: "center" } })

		for (const cover of ["Ends", "P1", "P2"])
			for (const heading of ["Mast", "P3"])
				for (const [edits, want] of [
					[[remove(0)], "|two three end"],
					[[remove(0), type(0, "X")], "|Xtwo three end"],
					[[remove(0), center], "|two three end"],
					[[move(0, 1)], "|two one three end"],
					[[move(1, -1)], "|two one three end"]
				] as const) {
					const body = p("one", cover) + p("two", heading) + p("three") + p("end") + p("z")
					const e = await editOdt(odtBytes({ styles, automatic, body }))

					expect(e.locked).toBe(0)
					expect((await edited(e, edits)).shown, `${cover} ${heading} ${want}`).toBe(`${want} z`)
				}

		const plain = await editOdt(odtBytes({ styles, automatic, body: p("one") + p("two", "Mast") + p("three") + p("end") }))

		expect(
			(
				await edited(plain, [
					remove(0),
					command(2, { type: "style.modify", styleId: "Standard", definition: { alignment: "center" } })
				])
			).shown
		).toBe("|two three end")
	})

	it("stay where both the paragraph asking for one and the next, starting one itself, take another style", async () => {
		const list =
			'<text:list-style style:name="L1"><text:list-level-style-number text:level="1" style:num-format="1"/></text:list-style>'
		const styles =
			STYLES +
			paragraphStyle("Starts", 'fo:break-before="page"') +
			paragraphStyle("Heading", "") +
			paragraphStyle("Other", 'fo:break-before="page"')
		const automatic =
			own + list + paragraphStyle("P2", 'fo:text-align="center"', "Ends") + paragraphStyle("P3", 'fo:text-align="center"', "Starts")
		const listed = (...blocks: string[]): string =>
			`<text:list text:style-name="L1">${blocks.map(block => `<text:list-item>${block}</text:list-item>`).join("")}</text:list>`

		for (const ends of ["Ends", "P1", "P2"])
			for (const starts of ["Starts", "P3"])
				for (const styleId of ["Standard", "Heading", "Other"])
					for (const [from, to] of [
						[0, 3],
						[1, 2],
						[0, 2],
						[1, 3],
						[2, 2]
					] as const)
						for (const inList of [false, true]) {
							const blocks = [p("aa"), p("bb", ends), p("cc", starts), p("dd")]
							const e = await editOdt(
								odtBytes({ styles, automatic, body: inList ? listed(...blocks) + p("z") : blocks.join("") })
							)
							const { state } = e.session

							e.session.dispatch(
								state.tr.setSelection(TextSelection.create(state.doc, paragraphAt(e, from) + 1, paragraphAt(e, to) + 3))
							)
							expect(await e.editor.execute({ type: "style.apply", styleId })).toBe(true)

							const { shown: read } = await edited(e, [])

							// Another style starting a page says so itself.
							if (styleId !== "Other") expect(read, `${ends} ${starts} ${styleId} ${from}-${to}`).toContain("bb |cc")
						}
	})

	it("leave the blocks around paragraphs that name a page style and ask for a break after them editable", async () => {
		const both = mastered("Both", 'fo:break-after="page"', "Standard", "Two")
		const masters =
			'<style:master-page style:name="Standard" style:page-layout-name="pm1"/><style:master-page style:name="Two" style:page-layout-name="pm1"/>'
		const list =
			'<text:list-style style:name="L1"><text:list-level-style-number text:level="1" style:num-format="1"/></text:list-style>'

		for (const [body, want] of [
			[p("a", "Both") + p("b", "Both") + p("c"), "a |b |c"],
			[p("s") + p("a", "Both") + p("b") + p("c", "Both") + p("d"), "s a |b |c |d"],
			[
				`<text:list text:style-name="L1"><text:list-item>${p("a", "Both")}</text:list-item><text:list-item>${p("b", "Both")}</text:list-item><text:list-item>${p("c")}</text:list-item></text:list>`,
				"a |b |c"
			]
		] as const)
			for (let at = 0; at < want.split(" ").length; at++) {
				const e = await editOdt(odtBytes({ styles: STYLES + both, automatic: list, masters, body }))

				expect(e.locked, body).toBe(0)
				expect((await edited(e, [type(at, "X")])).shown).toBe(
					want
						.split(" ")
						.map((text, k) => (k === at ? text.replace(/\w/u, "X$&") : text))
						.join(" ")
				)
			}
	})

	const TWO =
		'<style:master-page style:name="Standard" style:page-layout-name="pm1"/><style:master-page style:name="Two" style:page-layout-name="pm1"/>'

	it("are none of a style that names a page style, applied where the edit shows no page starting", async () => {
		const create: DocxEditorCommand = {
			type: "style.create",
			kind: "paragraph",
			name: "Mine",
			definition: { basedOn: "Both", bold: true }
		}

		for (const page of ["Standard", "Two"])
			for (const properties of ["", 'fo:break-after="page"', 'fo:break-before="page" fo:break-after="page"'])
				for (const styles of [
					mastered("Both", properties, "Standard", page),
					mastered("Base", 'fo:break-before="auto"', "Standard", page) + paragraphStyle("Both", properties, "Base")
				])
					for (const before of ["", "P1"])
						for (const [count, at] of [
							[2, 1],
							[3, 1],
							[3, 2]
						] as const)
							for (const edit of [{ type: "style.apply", styleId: "Both" } as const, create]) {
								const e = await editOdt(
									odtBytes({
										styles: STYLES + styles,
										automatic: paragraphStyle("P1", 'fo:text-align="center"'),
										masters: TWO,
										body: ["a", "b", "c"]
											.slice(0, count)
											.map(text => p(text, before === "" ? undefined : before))
											.join("")
									})
								)

								expect((await edited(e, [command(at, edit)])).shown, `${page} ${properties} ${count}.${at}`).toBe(
									["a", "b", "c"].slice(0, count).join(" ")
								)
							}
	})

	it("are none before a paragraph that asks for one after it and takes a style that names a page style", async () => {
		const styles = STYLES + paragraphStyle("Starts", 'fo:break-before="page"') + mastered("Heading", 'fo:break-before="page"')
		const automatic = paragraphStyle("P1", 'fo:break-after="page"', "Starts")

		for (const [after, want] of [
			["", "a b"],
			[p("c"), "a b |c"]
		] as const) {
			const e = await editOdt(odtBytes({ styles, automatic, body: p("a") + p("b", "P1") + after }))

			expect((await edited(e, [command(1, { type: "style.apply", styleId: "Heading" })])).shown).toBe(want)
		}
	})

	it("go from a paragraph given one before it while the style of the next is based on its own", async () => {
		const styles = STYLES + paragraphStyle("Starts", 'fo:break-before="page"') + paragraphStyle("Kid", "", "Starts")
		const based = command(0, { type: "style.modify", styleId: "Kid", definition: { basedOn: "Ends" } })

		for (const edits of [
			[flow(0, true), based],
			[based, flow(0, true)]
		]) {
			const e = await editOdt(odtBytes({ styles, body: p("a", "Ends") + p("b", "Kid") + p("c") }))
			const written = await edited(e, edits)

			expect(written.shown).toContain("|b")
			expect(written.automatic).toContain('fo:break-before="page"')
		}
	})

	it("are none before a style that says so, based on one that starts a page", async () => {
		const list =
			'<text:list-style style:name="L1"><text:list-level-style-number text:level="1" style:num-format="1"/></text:list-style>'
		const section =
			'<style:style style:name="Sec" style:family="section"><style:section-properties><style:columns fo:column-count="2" fo:column-gap="0.5cm"/></style:section-properties></style:style>'
		const automatic = tableStyle("") + list + section + paragraphStyle("P1", 'fo:text-align="center"', "Own")

		for (const none of ['fo:break-before="auto" fo:break-after="auto"', 'fo:break-after="auto" fo:break-before="auto"'])
			for (const style of ["Own", "P1"])
				for (const body of [
					p("mid", style),
					p("a") + p("mid", style),
					p("a") + table(p("mid", style)),
					`${p("a")}<text:list text:style-name="L1"><text:list-item>${p("mid", style)}</text:list-item></text:list>`,
					`${p("a")}<text:section text:style-name="Sec" text:name="S">${p("mid", style)}</text:section>${p("z")}`
				])
					for (const styleId of ["Own", "Kid"]) {
						const styles =
							STYLES +
							paragraphStyle("Starts", 'fo:break-before="page"') +
							paragraphStyle("Kid", 'fo:margin-top="0.2cm"') +
							paragraphStyle("Own", none, "Kid")
						const e = await editOdt(odtBytes({ styles, automatic, body }))

						expect(decodeUtf8(e.source.translation.parts.get("word/styles.xml") as Uint8Array)).toMatch(
							/w:styleId="Own">.*?<w:pageBreakBefore w:val="0"\/>/u
						)
						// The body as it was.
						expect(
							(await edited(e, [command(0, { type: "style.modify", styleId, definition: { basedOn: "Starts" } })])).body,
							`${none} ${styleId}`
						).toBe(body)
					}
	})

	it("are shown before a paragraph whose own style says none or one after it, its common style based on one that starts a page", async () => {
		const list =
			'<text:list-style style:name="L1"><text:list-level-style-number text:level="1" style:num-format="1"/></text:list-style>'
		const section =
			'<style:style style:name="Sec" style:family="section"><style:section-properties><style:columns fo:column-count="2" fo:column-gap="0.5cm"/></style:section-properties></style:style>'
		const based = command(0, { type: "style.modify", styleId: "Kid", definition: { basedOn: "Starts" } })

		for (const kid of ["", 'fo:break-after="page"'])
			for (const properties of [
				'fo:break-before="auto" fo:break-after="auto"',
				'fo:break-after="auto" fo:break-before="auto"',
				'fo:break-after="auto"',
				'fo:break-after="page"',
				'fo:break-before="auto"'
			]) {
				const styles = STYLES + paragraphStyle("Starts", 'fo:break-before="page"') + paragraphStyle("Kid", kid)
				const automatic = tableStyle("") + list + section + paragraphStyle("P1", properties, "Kid")
				// A "no" before it stays one.
				const starts = !properties.endsWith('before="auto"')

				for (const [body, sections] of [
					[p("a") + p("mid", "P1") + p("z"), false],
					[p("a") + table(p("mid", "P1")) + p("z"), false],
					[
						`${p("a")}<text:list text:style-name="L1"><text:list-item>${p("mid", "P1")}</text:list-item></text:list>${p("z")}`,
						false
					],
					[`<text:section text:style-name="Sec" text:name="S">${p("mid", "P1")}${p("q")}</text:section>${p("z")}`, true]
				] as const)
					for (const more of sections ? [[]] : [[], [type(1, "X")], [enter(1, 1)], [command(1, { type: "align.center" })]]) {
						const e = await editOdt(odtBytes({ styles, automatic, body }))
						const { bytes } = await saveOdt(await run(e, [based, ...more]))

						// The save reads back as the edit shows it, or is refused.
						if (sections) continue

						expect((await layOutOdt(bytes)).pages >= 2, `${kid} ${properties} ${body}`).toBe(
							starts || properties === 'fo:break-after="page"'
						)
					}
			}
	})

	it("stay as given by the end of one section to the next, a paragraph before split", async () => {
		const section = (name: string, text: string): string =>
			`<text:section text:style-name="${name}" text:name="S${text.length}">${text}</text:section>`
		const automatic =
			'<style:style style:name="Plain" style:family="section"><style:section-properties/></style:style>' +
			'<style:style style:name="Sec" style:family="section"><style:section-properties><style:columns fo:column-count="2" fo:column-gap="0.5cm"/></style:section-properties></style:style>'
		const columns = section("Sec", p("c", "Ends")) + section("Sec", p("d") + p("e"))
		const e = await editOdt(odtBytes({ styles: STYLES, automatic, body: section("Plain", p("a") + p("bb", "Ends")) + columns }))

		expect((await edited(e, [enter(1, 1)])).body).toContain(columns)
	})

	it("go where they are turned off for a paragraph whose common style was based on one that starts a page", async () => {
		const styles = STYLES + paragraphStyle("Starts", 'fo:break-before="page"') + paragraphStyle("Kid", "")
		const automatic = paragraphStyle("P1", 'fo:break-before="auto" fo:break-after="auto"', "Kid")
		const e = await editOdt(odtBytes({ styles, automatic, body: p("a") + p("b", "P1") + p("c", "P1") }))
		const { bytes } = await saveOdt(
			await run(e, [command(0, { type: "style.modify", styleId: "Kid", definition: { basedOn: "Starts" } }), flow(1, false)])
		)

		expect((await layOutOdt(bytes)).pages).toBe(2)
		expect(await zipPartText(bytes)).toMatch(/<text:p text:style-name="P1">c</u)
	})

	it("go where they are turned off for a table that names a page style", async () => {
		for (const page of ["Standard", "Two"]) {
			const automatic = tableStyle('fo:break-before="page"').replace('style:family="table"', `$& style:master-page-name="${page}"`)
			const e = await editOdt(odtBytes({ styles: STYLES, automatic, masters: TWO, body: p("a") + table(p("cell")) + p("b") }))
			const written = await edited(e, page === "Two" ? [flow(1, false)] : [flow(1, false), remove(0)])

			expect(written.shown).toBe(page === "Two" ? "a cell b" : "cell b")
		}
	})

	it("stay before a table where the style of the paragraph before it is based on one that starts a page", async () => {
		const styles = STYLES + paragraphStyle("Starts", 'fo:break-before="page"') + paragraphStyle("Mine", "", "Ends")

		for (const [automatic, style] of [
			["", "Mine"],
			[paragraphStyle("P1", 'fo:text-align="center"', "Mine"), "P1"]
		] as const)
			for (const body of [
				p("start") + p("a", style) + table(p("cell")) + p("z"),
				p("a", style) + table(p("cell")) + p("b", style) + table(p("cell")) + p("z")
			])
				for (const more of [[], [type(0, "X")]]) {
					const e = await editOdt(odtBytes({ styles, automatic: automatic + tableStyle(""), body }))
					const { bytes } = await saveOdt(
						await run(e, [command(0, { type: "style.modify", styleId: "Mine", definition: { basedOn: "Starts" } }), ...more])
					)

					// One before each paragraph of the style but where the document starts, one before each table.
					expect((await layOutOdt(bytes)).pages, body).toBe(body.startsWith(p("start")) ? 3 : 4)
				}
	})

	it("come before a paragraph with a drop cap whose text alone takes a style that starts a page", async () => {
		const automatic = capStyle("Cap", "", "Standard")

		for (const styleId of ["Starts", "Standard"]) {
			const e = await editOdt(odtBytes({ styles: CHAPTERS, automatic, body: p("a") + p("Drop", "Cap") + p("z") }))
			const { bytes } = await saveOdt(await run(e, [command(2, { type: "style.apply", styleId })]))

			expect((await layOutOdt(bytes)).pages).toBe(styleId === "Starts" ? 2 : 1)
		}
	})

	it("stay where a section's paragraph takes a style whose base of a base starts a page", async () => {
		const styles = STYLES + paragraphStyle("Starts", 'fo:break-before="page"') + paragraphStyle("Mine", "", "Ends")
		const section = (name: string, text: string): string =>
			`<text:section text:style-name="${name}" text:name="S${text.length}">${text}</text:section>`
		const automatic =
			'<style:style style:name="Plain" style:family="section"><style:section-properties/></style:style>' +
			'<style:style style:name="Sec" style:family="section"><style:section-properties><style:columns fo:column-count="2" fo:column-gap="0.5cm"/></style:section-properties></style:style>'
		const based = command(0, { type: "style.modify", styleId: "Ends", definition: { basedOn: "Starts" } })

		for (const [name, more] of [
			["Plain", ""],
			["Sec", ""],
			["Sec", section("Sec", p("d"))]
		] as const)
			for (const edits of [[based], [based, type(1, "X")]]) {
				const body = p("start") + section(name, p("a", "Mine") + p("b", "Ends") + p("c", "Mine")) + more + p("z")
				const e = await editOdt(odtBytes({ styles, automatic, body }))
				const { bytes } = await saveOdt(await run(e, edits))

				// One before each paragraph of the section, and the one the last asked for.
				if (name === "Plain") expect((await layOutOdt(bytes)).pages).toBe(5)
			}
	})

	it("stay with a style based on one that the same edit bases on another", async () => {
		for (const [mine, kid, base, want] of [
			["Starts", "Ends", "Starts", "start |a b"],
			["Ends", "Standard", "Starts", "start |a |b"],
			["Ends", "Starts", "Standard", "start a |b"]
		] as const) {
			const styles =
				STYLES +
				paragraphStyle("Starts", 'fo:break-before="page"') +
				paragraphStyle("Mine", "", mine) +
				paragraphStyle("Kid", "", kid)
			const e = await editOdt(odtBytes({ styles, body: p("start") + p("a", "Mine") + p("b") }))
			const { bytes } = await saveOdt(
				await run(e, [
					command(0, { type: "style.modify", styleId: "Kid", definition: { basedOn: base } }),
					command(0, { type: "style.modify", styleId: "Mine", definition: { basedOn: "Kid" } })
				])
			)

			expect((await layOutOdt(bytes)).pages, `${mine} ${kid}`).toBe(want.split("|").length)
		}
	})

	it("stay with a drop cap in a table's cell", async () => {
		const styles = CHAPTERS + capStyle("Cap", "")
		const cell = p("start") + table(p("Drop", "Cap") + p("b")) + p("z")
		const save = async (body: string, automatic: string, ...edits: Edit[]): Promise<string> => {
			const e = await editOdt(odtBytes({ styles, automatic: automatic + tableStyle(""), body }))

			return (await edited(e, edits)).shown
		}
		const based = command(0, { type: "style.modify", styleId: "Cap", definition: { basedOn: "Starts" } })

		// Paragraphs of the edit: start, D, rop, b, z.
		expect(await save(cell, "", based)).toBe("start D rop b z")
		expect(await save(cell, "", based, type(2, "X"))).toBe("start D Xrop b z")
		expect(await save(cell, "", flow(2, true))).toContain("|")

		// The table's page break, no longer before the cell's first paragraph.
		const copied = await save(p("start", "Ends") + table(p("Drop", "Cap")) + p("z"), "", e => {
			const at = paragraphAt(e, 1)
			const first = e.session.state.doc.nodeAt(paragraphAt(e, 0))

			if (first === null) throw new Error("no paragraph")

			e.session.dispatch(e.session.state.tr.insert(at, first.copy(first.content)))
		})

		expect(copied.split(" ").filter(text => text.replace("|", "") === "start")).toHaveLength(2)
	})

	it("stay with a drop cap whose letters or text take a style that names a page style, or that come after a copy", async () => {
		const styles = CHAPTERS + mastered("Mas") + capStyle("Cap", "")
		const automatic = capStyle("P2", "", "Cap").replace('style:family="paragraph"', '$& style:master-page-name="Standard"')
		const section = '<style:style style:name="Sec" style:family="section"><style:section-properties/></style:style>'
		const saved = async (body: string, ...edits: Edit[]): Promise<string> =>
			(await edited(await editOdt(odtBytes({ styles, automatic: automatic + section, masters: TWO, body })), edits)).shown
		const copy: Edit = e => {
			const at = paragraphAt(e, 1)
			const letters = e.session.state.doc.nodeAt(at)

			if (letters === null) throw new Error("no paragraph")

			e.session.dispatch(e.session.state.tr.insert(at, letters.copy(letters.content)))
		}

		// Paragraphs of the edit: a, D, rop, z. The text put in a style that names a page style starts none.
		expect(await saved(p("a") + p("Drop", "Cap") + p("z"), command(2, { type: "style.apply", styleId: "Mas" }))).toBe("a D rop z")
		// The letters alone put in a style that starts a page.
		expect(await saved(p("a") + p("Drop", "P2") + p("z"), flow(1, false), command(1, { type: "style.apply", styleId: "Starts" }))).toBe(
			"a |D rop z"
		)

		for (const body of [
			p("a") + p("Drop", "P2") + p("z"),
			`${p("a")}<text:section text:style-name="Sec" text:name="S">${p("Drop", "P2")}${p("z")}</text:section>`
		])
			expect(await saved(body, copy)).toBe("a |D |D rop z")
	})

	it("stay before blocks that name the page style of a section the edit breaks before them", async () => {
		const named = (style: string): string =>
			style.replace(/ style:family="(?:paragraph|table)"/u, '$& style:master-page-name="Standard"')
		const automatic = named(paragraphStyle("P1", "")) + named(capStyle("P2", "")) + named(tableStyle(""))
		const breakAt = (paragraph: number): Edit => command(paragraph, { type: "insert.sectionBreak", kind: "nextPage" })
		const saved = async (body: string, ...edits: Edit[]): Promise<Saved> =>
			edited(await editOdt(odtBytes({ styles: CHAPTERS, automatic, masters: TWO, body })), edits)
		const chapters = p("a") + p("b") + p("c") + p("Next", "P1") + p("d") + p("Drop", "P2") + p("e") + table(p("cell")) + p("z")
		const alone = await saved(chapters, breakAt(1))

		// The paragraph the section starts at, and those after it, name the copy of the page style it goes by (two in one style).
		expect(alone.shown).toBe("a  b c |Next d |D rop e |cell z")
		expect(alone.automatic.match(/style:master-page-name="Standard_1"/gu)?.length).toBe(3)

		// Of two breaks, each part's.
		expect((await saved(chapters, breakAt(1), breakAt(5))).shown).toBe("a  b c |Next  d |D rop e |cell z")

		// Paragraphs of the edit: a, the one with the break, b, c, Next, d, D, rop, e, cell, z.
		for (const [edit, want] of [
			[type(4, "x"), "a  b c |xNext d |D rop e |cell z"],
			[type(7, "x"), "a  b c |Next d |D xrop e |cell z"],
			[enter(7, 1), "a  b c |Next d |D r op e |cell z"],
			[command(7, { type: "align.center" }), "a  b c |Next d |D rop e |cell z"],
			[type(9, "x"), "a  b c |Next d |D rop e |xcell z"],
			[flow(4, false), "a  b c Next d |D rop e |cell z"]
		] as const)
			expect((await saved(chapters, breakAt(1), edit)).shown).toBe(want)
	})
})
