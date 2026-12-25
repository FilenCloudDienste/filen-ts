import { TextSelection } from "prosemirror-state"
import { describe, expect, it } from "vitest"
import type { DocxEditorCommand } from "@filen/office/core/docx/edit"
import { bytesSource } from "@filen/office/core/opc"
import { decodeUtf8 } from "@filen/office/core/xml"
import { translateOdt } from "../core/odt/index"
import { pageLines } from "./layoutFixtures"
import { documentXml, odtBytes, odtLayout, type OdtParts } from "./odtFixtures"
import { editOdt, enterStory, paragraphAt, saveOdt, zipPartText, type OdtEditing } from "./odtWriteFixtures"

// Tables of right-to-left ODF text (style:writing-mode of the table, else of what holds it): the first column on the
// right, borders and padding from the start edge, the alignment and indents on the sides they name (LibreOffice, measured).

const STYLES =
	'<style:default-style style:family="paragraph"><style:text-properties fo:font-size="12pt"/></style:default-style><style:style style:name="Standard" style:family="paragraph"/>'
const layout = (mode: string): string =>
	`<style:page-layout style:name="pm1"><style:page-layout-properties fo:page-width="21cm" fo:page-height="29.7cm" fo:margin-top="2cm" fo:margin-bottom="2cm" fo:margin-left="2cm" fo:margin-right="2cm"${mode}/></style:page-layout>`
const RL = ' style:writing-mode="rl-tb"'
const LR = ' style:writing-mode="lr-tb"'
const PAGE = ' style:writing-mode="page"'
const LEFT = ' style:width="10cm" table:align="left"'
const RIGHT = ' style:width="10cm" table:align="right"'
const cell = (text: string, style = ""): string => `<table:table-cell${style}><text:p>${text}</text:p></table:table-cell>`
const table = (row: string): string =>
	`<table:table table:name="T" table:style-name="T"><table:table-column table:style-name="C" table:number-columns-repeated="2"/>${row}</table:table>`
const row = (...cells: string[]): string => `<table:table-row>${cells.join("")}</table:table-row>`

function parts(
	page: string,
	properties: string,
	cellStyle = "",
	body = table(row(cell("one"), cell("two"))) + "<text:p>end</text:p>"
): OdtParts {
	return {
		styles: STYLES,
		stylesAutomatic: layout(page),
		automatic: `<style:style style:name="T" style:family="table"><style:table-properties${properties}/></style:style><style:style style:name="C" style:family="table-column"><style:table-column-properties style:column-width="5cm"/></style:style>${cellStyle}`,
		body
	}
}

const CM = 96 / 2.54
// Where a table's cells "one" and "two" show, in centimetres from the page's left edge.
async function columns(content: OdtParts): Promise<readonly [number, number]> {
	const { layout: laid } = await odtLayout(odtBytes(content))
	const x = (text: string): number => pageLines(laid, 0).find(line => line.text === text)?.x ?? Number.NaN

	return [x("one") / CM, x("two") / CM]
}

describe("right-to-left ODT tables", () => {
	it("run from the right by their own direction, else the page's", async () => {
		const cases: readonly [string, string, boolean][] = [
			["", LEFT, false],
			["", LEFT + PAGE, false],
			["", LEFT + RL, true],
			[RL, LEFT, true],
			[RL, LEFT + PAGE, true],
			[RL, LEFT + LR, false],
			[RL, "", true],
			["", ` table:align="margins"${RL}`, true]
		]

		for (const [page, properties, rtl] of cases) {
			const content = parts(page, properties)
			const [one, two] = await columns(content)

			expect(one > two, `${page}|${properties}`).toBe(rtl)
			expect((await documentXml(content)).includes("<w:tblPr><w:bidiVisual/><w:tblW ")).toBe(rtl)
		}
	})

	it("nest in the direction of the cell's table", async () => {
		const inner = `<table:table-cell>${table(row(cell("one"), cell("two"))).replace('table:style-name="T"', "")}</table:table-cell>`
		const document = await documentXml(parts("", LEFT + RL, "", table(row(inner, cell("x"))) + "<text:p>end</text:p>"))

		expect(document.match(/<w:bidiVisual\/>/gu)).toHaveLength(2)
	})

	it("stay on the side of the page they are aligned to, by their indent", async () => {
		// The page's text runs from 2 cm to 19 cm; the text of a left-to-right paragraph starts at its cell's left edge.
		const at = async (properties: string): Promise<number> => {
			const content = parts("", properties + RL)
			const mode = `<style:style style:name="L" style:family="paragraph" style:parent-style-name="Standard"><style:paragraph-properties${LR}/></style:style>`
			const [, two] = await columns({
				...content,
				automatic: content.automatic + mode,
				body: content.body.replaceAll("<text:p>", '<text:p text:style-name="L">')
			})

			return two
		}

		expect(await at(LEFT)).toBeCloseTo(2, 1)
		expect(await at(`${LEFT} fo:margin-left="3cm"`)).toBeCloseTo(5, 1)
		expect(await at(RIGHT)).toBeCloseTo(9, 1)
		expect(await at(' style:width="10cm" table:align="center"')).toBeCloseTo(5.5, 1)
		expect(await at(' table:align="margins" fo:margin-left="3cm" fo:margin-right="1cm"')).toBeCloseTo(5, 1)
	})

	it("have each cell's borders and padding from its start edge", async () => {
		const style =
			'<style:style style:name="B" style:family="table-cell"><style:table-cell-properties fo:border-left="1pt solid #ff0000" fo:padding-left="1cm"/></style:style>'
		const body = table(row(cell("one", ' table:style-name="B"'), cell("two"))) + "<text:p>end</text:p>"

		const sides = async (properties: string, mode = ""): Promise<string> => {
			const document = await documentXml(
				parts("", properties, style.replace("fo:border-left", `${mode.trim()} fo:border-left`), body)
			)
			const border = /<w:tcBorders><w:(\w+) /u.exec(document)?.[1] ?? ""

			return `${border} ${/<w:(\w+) w:w="567" w:type="dxa"\/>/u.exec(document)?.[1] ?? ""}`
		}

		// ODF's left is the start edge's, the right one in a right-to-left cell. WordprocessingML's left border is the
		// table's start edge's, and its left margin on the left.
		expect(await sides(LEFT)).toBe("left left")
		expect(await sides(LEFT + RL)).toBe("left right")
		expect(await sides(LEFT + RL, LR)).toBe("right left")
		expect(await sides(LEFT, RL)).toBe("right right")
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

async function save(content: OdtParts, ...edits: Edit[]): Promise<{ document: string; table: string; cells: string }> {
	const e = await editOdt(odtBytes(content))

	expect(e.locked).toBe(0)

	for (const edit of edits) await edit(e)

	const { bytes } = await saveOdt(e)
	const xml = await zipPartText(bytes)
	const read = await translateOdt(bytesSource(bytes))

	if (!read.ok) throw new Error(read.message)

	const name = /<table:table [^>]*table:style-name="([^"]+)"/u.exec(xml)?.[1] ?? ""

	return {
		document: decodeUtf8(read.translation.parts.get("word/document.xml") as Uint8Array),
		table: /<style:table-properties[^>]*>/u.exec(xml.slice(xml.indexOf(`style:name="${name}"`)))?.[0] ?? "",
		cells: (xml.match(/<style:table-cell-properties[^>]*>/gu) ?? []).join("")
	}
}

describe("right-to-left ODT tables in a save", () => {
	const bordered =
		'<style:style style:name="B" style:family="table-cell"><style:table-cell-properties fo:border-left="1pt solid #ff0000" fo:padding-left="1cm"/></style:style>'
	const body =
		table(row(cell("one", ' table:style-name="B"'), cell("two")) + row(cell("three", ' table:style-name="B"'), cell("four"))) +
		"<text:p>end</text:p>"
	const pages = [
		["", LEFT + RL],
		[RL, LEFT],
		["", ` fo:margin-left="3cm" fo:margin-right="1cm" table:align="margins"${RL}`],
		["", RIGHT + RL]
	] as const

	it("keep their direction, alignment and borders, a row or column added or removed", async () => {
		for (const [page, properties] of pages)
			for (const type of [
				"table.row.insertBelow",
				"table.row.delete",
				"table.column.insertRight",
				"table.column.insertLeft",
				"table.column.delete"
			]) {
				const content = parts(page, properties, bordered, body)
				const was = await documentXml(content)
				const written = await save(content, command(1, { type }))
				const sides = (xml: string): string | undefined => /<w:tblPr>.*?<\/w:tblPr>/su.exec(xml)?.[0].replace(/<w:tblW [^>]*>/u, "")

				expect(sides(written.document), `${page}|${properties}|${type}`).toBe(sides(was))
				expect(written.document).not.toContain("<w:tcBorders><w:right ")
				expect(written.document).not.toContain('<w:left w:w="567"')
				expect(written.cells).not.toMatch(/fo:border-right|fo:padding-right="28/u)
			}
	})

	it("written anew state their direction, and the side of the page they are on", async () => {
		const { table: written } = await save(parts("", LEFT + RL, bordered, body), command(0, { type: "table.column.insertRight" }))

		expect(written).toContain('style:writing-mode="rl-tb"')
		expect(written).toContain('table:align="left"')
	})

	it("leave a left-to-right one on a right-to-left page as it is", async () => {
		const content = parts(RL, LEFT + LR, bordered, body)
		const { document, table: written } = await save(content, command(0, { type: "table.column.insertRight" }))

		expect(document).not.toContain("bidiVisual")
		expect(written).toContain('style:writing-mode="lr-tb"')
	})

	it("take a table inserted on their page from the left, as the editor shows it", async () => {
		const content = parts(RL, LEFT, "", "<text:p>start</text:p><text:p>end</text:p>")
		const { document } = await save(content, command(0, { type: "table.insert", rows: 1, cols: 2 }))

		expect(document).toContain("<w:tbl>")
		expect(document).not.toContain("bidiVisual")
	})

	it("leave the paragraphs around one in a header the direction the edit gives them", async () => {
		const header = `<style:header>${table(row(cell("one"), cell("two")))}<text:p>below</text:p></style:header>`
		const content: OdtParts = {
			styles: STYLES,
			stylesAutomatic: `${layout("")}<style:style style:name="T" style:family="table"><style:table-properties${LEFT + RL}/></style:style><style:style style:name="C" style:family="table-column"><style:table-column-properties style:column-width="5cm"/></style:style>`,
			masters: `<style:master-page style:name="Standard" style:page-layout-name="pm1">${header}</style:master-page>`,
			body: "<text:p>end</text:p>"
		}

		for (const [text, type, turned] of [
			["below", "paragraph.rightToLeft", /<w:p>(?:(?!<\/w:p>).)*<w:bidi\/>(?:(?!<\/w:p>).)*below/su],
			["one", "table.toText", /<w:p>(?:(?!<\/w:p>).)*<w:bidi\/>(?:(?!<\/w:p>).)*one/su]
		] as const) {
			const e = await editOdt(odtBytes(content))

			enterStory(e, "header")

			const { state } = e.editor
			let at = -1

			state.doc.descendants((node, pos) => {
				if (node.isText && node.text === text) at = pos
			})
			e.editor.dispatch(state.tr.setSelection(TextSelection.create(state.doc, at)))
			expect(await e.editor.execute({ type } as DocxEditorCommand)).toBe(true)

			const { bytes } = await saveOdt(e)
			const read = await translateOdt(bytesSource(bytes))

			if (!read.ok) throw new Error(read.message)

			const name = [...read.translation.parts.keys()].find(part => part.startsWith("word/header")) ?? ""

			expect(decodeUtf8(read.translation.parts.get(name) as Uint8Array), type).toMatch(turned)
		}
	})

	it("take rows beside a cell of another direction", async () => {
		const other = `<style:style style:name="B" style:family="table-cell"><style:table-cell-properties${LR} fo:padding-left="1cm"/></style:style>`

		for (const [page, properties] of [
			[RL, LEFT],
			["", LEFT + RL],
			[RL, LEFT + RL]
		] as const)
			for (const type of ["table.row.insertAbove", "table.row.insertBelow", "table.column.insertRight"])
				for (const paragraph of [0, 1]) {
					const { document } = await save(parts(page, properties, other, body), command(paragraph, { type }))

					expect(document.match(/<w:bidiVisual\/>/gu), `${page}|${properties}|${type}`).toHaveLength(1)
				}
	})

	it("take a paragraph turned the other way in a cell of its own direction", async () => {
		const other = `<style:style style:name="B" style:family="table-cell"><style:table-cell-properties${RL}/></style:style>`
		const { document } = await save(parts("", LEFT, other, body), command(0, { type: "paragraph.leftToRight" }))

		expect(/<w:p>(?:(?!<\/w:p>).)*one/su.exec(document)?.[0]).not.toContain("<w:bidi/>")
	})

	it("take a paragraph given a style of the other direction", async () => {
		const styled = `<style:style style:name="Left" style:family="paragraph" style:parent-style-name="Standard"><style:paragraph-properties${LR}/></style:style>`
		const own =
			'<style:style style:name="P1" style:family="paragraph" style:parent-style-name="Standard"><style:paragraph-properties fo:margin-top="0.1cm"/></style:style>'
		const content = parts("", LEFT + RL, own, body.replace("<text:p>", '<text:p text:style-name="P1">'))
		const e = await editOdt(odtBytes({ ...content, styles: content.styles + styled }))

		await command(0, { type: "style.apply", styleId: "Left" })(e)

		const read = await editOdt((await saveOdt(e)).bytes)

		expect(read.session.state.doc.nodeAt(paragraphAt(read, 0))?.attrs["bidi"]).toBe(
			e.session.state.doc.nodeAt(paragraphAt(e, 0))?.attrs["bidi"]
		)
	})

	it("leave text boxes the direction they had when their table goes", async () => {
		const graphic = (name: string, properties: string): string =>
			`<style:style style:name="${name}" style:family="graphic"><style:graphic-properties style:wrap="none"${properties}/></style:style>`
		const frame = (text: string, style: string): string =>
			`<draw:frame draw:name="${text}" draw:style-name="${style}" text:anchor-type="paragraph" svg:width="3cm" svg:height="1cm"><draw:text-box><text:p>${text}</text:p></draw:text-box></draw:frame>`
		const group = `<draw:g draw:name="g" draw:style-name="G" text:anchor-type="paragraph">${frame("in", "G").replace(' text:anchor-type="paragraph"', "")}</draw:g>`
		const boxed = (inner: string): string => table(row(cell(`${inner}x`), cell("two"))) + "<text:p>end</text:p>"
		const direction = (document: string, text: string): string | undefined =>
			/<w:bidi(?: [^>]*)?\/>/u.exec(
				document
					.slice(0, document.indexOf(`>${text}<`))
					.split("<w:txbxContent>")
					.at(-1) ?? ""
			)?.[0]

		for (const [page, properties] of [
			["", LEFT + RL],
			[RL, LEFT + LR]
		] as const)
			for (const inner of [
				frame("in", "G"),
				frame("in", "Common"),
				frame("in", "GL"),
				group,
				`<draw:a xlink:type="simple" xlink:href="https://example.org/">${frame("in", "G")}</draw:a>`
			]) {
				const content = parts(page, properties, graphic("G", "") + graphic("GL", LR), boxed(inner))
				const styled = { ...content, styles: content.styles + graphic("Common", "") }
				const was = await documentXml(styled)
				const { document } = await save(styled, command(1, { type: "table.toText" }))

				expect(document).not.toContain("<w:tbl>")
				expect(direction(document, "in"), `${page}|${inner}`).toBe(direction(was, "in"))
			}

		// One of the page's text put in the table.
		const content = parts(
			"",
			LEFT + RL,
			graphic("G", ""),
			`<text:p>${frame("in", "G")}x</text:p>${table(row(cell("one"), cell("two")))}<text:p>end</text:p>`
		)
		const { document } = await save(content, e => {
			const { state } = e.editor
			const paragraph = state.doc.nodeAt(0)

			if (paragraph === null) throw new Error("no paragraph")

			const tr = state.tr.delete(0, paragraph.nodeSize)

			tr.insert(tr.mapping.map(paragraphAt(e, 1)), paragraph)
			e.editor.dispatch(tr)
		})

		expect(document.indexOf(">in<")).toBeGreaterThan(document.indexOf("<w:tbl>"))
		expect(direction(document, "in")).toBeUndefined()
	})

	it("move to the side they are aligned to", async () => {
		const content = parts("", LEFT + RL, bordered, body)

		expect((await save(content, command(0, { type: "table.align", align: "end" }))).table).toContain('table:align="left"')
		expect((await save(content, command(0, { type: "table.align", align: "center" }))).table).toContain('table:align="center"')
	})
})
