import { TextSelection } from "prosemirror-state"
import { describe, expect, it } from "vitest"
import type { DocxEditorCommand } from "@filen/office/core/docx/edit"
import { convertText } from "../core/convert/text/index"
import { ZipArchive, bytesSource } from "../core/opc/index"
import { decodeUtf8 } from "../core/xml/index"
import { pageLines } from "./layoutFixtures"
import { odtBytes, odtLayout } from "./odtFixtures"
import { editOdt, paragraphAt, saveOdt, zipPartText } from "./odtWriteFixtures"

// Expected baseline distances are LibreOffice 7.5's PDF export of the same documents, in twips (10 pt lines: 230).
const STYLES =
	'<style:default-style style:family="paragraph"><style:paragraph-properties fo:margin-top="0in" fo:margin-bottom="0in"/><style:text-properties fo:font-family="&apos;Liberation Sans&apos;" fo:font-size="10pt"/></style:default-style>'
const THICK = 'fo:border="0.05in solid #000000"'

async function pitches(model: string | undefined, cell: string): Promise<number[]> {
	const rows = Array.from(
		{ length: 4 },
		(_, index) =>
			`<table:table-row><table:table-cell table:style-name="C"><text:p>row${index}</text:p></table:table-cell></table:table-row>`
	).join("")
	const { layout } = await odtLayout(
		odtBytes({
			styles: STYLES,
			automatic: `<style:style style:name="Tb" style:family="table"><style:table-properties style:width="6in" table:align="left"${model === undefined ? "" : ` table:border-model="${model}"`}/></style:style><style:style style:name="C" style:family="table-cell"><style:table-cell-properties fo:padding="0in" ${cell}/></style:style>`,
			body: `<text:p>before</text:p><table:table table:name="T" table:style-name="Tb"><table:table-column/>${rows}</table:table><text:p>after</text:p>`
		})
	)
	const page = layout.pages[0]
	const baselines = pageLines(layout, 0).map((_, index) => (page?.text.lineFloats[index * 5 + 2] ?? 0) * 15)

	return baselines.slice(1).map((baseline, index) => Math.round(baseline - (baselines[index] ?? 0)))
}

describe("the borders of an ODT table's cells", () => {
	it.each([
		["collapsing, a thin border once between rows", "collapsing", 'fo:border="0.0069in solid #000000"', [240, 240, 240, 240, 240]],
		["collapsing, a thick border once between rows", "collapsing", THICK, [302, 302, 302, 302, 302]],
		["separating, each cell's own top and bottom", "separating", THICK, [302, 374, 374, 374, 302]],
		["with no border model, as separating", undefined, THICK, [302, 374, 374, 374, 302]],
		[
			"collapsing, only tops",
			"collapsing",
			'fo:border-top="0.05in solid #000000" fo:border-bottom="none" fo:border-left="none" fo:border-right="none"',
			[302, 302, 302, 302, 230]
		],
		[
			"collapsing, only bottoms",
			"collapsing",
			'fo:border-bottom="0.05in solid #000000" fo:border-top="none" fo:border-left="none" fo:border-right="none"',
			[230, 302, 302, 302, 302]
		],
		[
			"collapsing, a double border as wide as its lines and gap",
			"collapsing",
			'fo:border="0.12in double #000000" style:border-line-width="0.04in 0.04in 0.04in"',
			[404, 404, 404, 404, 404]
		],
		[
			"separating, each cell's own double border",
			"separating",
			'fo:border="0.0361in double #000000" style:border-line-width="0.0154in 0.0053in 0.0154in"',
			[282, 334, 334, 334, 282]
		],
		[
			"collapsing, a double border with a narrow gap",
			"collapsing",
			'fo:border="0.0361in double #000000" style:border-line-width="0.0154in 0.0053in 0.0154in"',
			[282, 282, 282, 282, 282]
		]
	])("take room in the row: %s", async (_, model, cell, expected) => {
		const actual = await pitches(model, cell)
		expect(actual, actual.join(",")).toHaveLength(expected.length)

		actual.forEach((value, index) =>
			expect(Math.abs(value - (expected[index] ?? 0)), `${index}: ${actual.join(",")}`).toBeLessThanOrEqual(2)
		)
	})
})

describe("double lines of nearly one width", () => {
	// Whole widths an eighth of a point apart, all read as lines of six to eight eighths.
	const WIDTHS = [18, 19, 20, 21, 22, 23]
	const line = (eighths: number): string => {
		const outer = Math.round(eighths / 3) / 8

		return `${String(outer)}pt ${String((eighths - 2 * outer * 8) / 8)}pt ${String(outer)}pt`
	}
	const properties = (eighths: number): string =>
		`fo:border="${String(eighths / 8)}pt double #ff0000" style:border-line-width="${line(eighths)}" fo:padding="0.1cm"`
	const DOCUMENT = {
		automatic: WIDTHS.map(
			width =>
				`<style:style style:name="C${String(width)}" style:family="table-cell"><style:table-cell-properties ${properties(width)}/></style:style>` +
				`<style:style style:name="P${String(width)}" style:family="paragraph"><style:paragraph-properties ${properties(width)}/></style:style>`
		).join(""),
		body:
			`<table:table table:name="T"><table:table-column table:number-columns-repeated="6"/><table:table-row>${WIDTHS.map(width => `<table:table-cell table:style-name="C${String(width)}"><text:p>c${String(width)}</text:p></table:table-cell>`).join("")}</table:table-row></table:table>` +
			`${WIDTHS.map(width => `<text:p text:style-name="P${String(width)}">p${String(width)}</text:p>`).join("")}<text:p>end</text:p>`
	}
	// What each paragraph's or cell's style now gives its bottom line, by its text.
	const saved = async (at: number, command: object): Promise<Map<string, string | undefined>> => {
		const e = await editOdt(odtBytes(DOCUMENT))

		e.session.dispatch(e.session.state.tr.setSelection(TextSelection.create(e.session.state.doc, paragraphAt(e, at) + 1)))
		expect(await e.editor.execute(command as DocxEditorCommand)).toBe(true)

		const content = await zipPartText((await saveOdt(e)).bytes)
		const lines = new Map(
			[
				...content.matchAll(
					/<style:style style:name="([^"]+)" style:family="(?:table-cell|paragraph)"[^>]*?(?:\/>|>.*?<\/style:style>)/gsu
				)
			].map(match => [match[1], /style:border-line-width(?:-bottom)?="([^"]*)"/u.exec(match[0])?.[1]])
		)

		return new Map(
			[
				...content.matchAll(/<table:table-cell [^>]*?table:style-name="([^"]*)"[^>]*><text:p[^>]*>(c\d\d)</gu),
				...content.matchAll(/<text:p text:style-name="([^"]*)"[^>]*>(p\d\d)</gu)
			].map(match => [match[2] ?? "", lines.get(match[1] ?? "")])
		)
	}

	it.each([
		["a cell's vertical alignment", 0, { type: "table.cell.vAlign", align: "bottom" }],
		["a row put below", 0, { type: "table.row.insertBelow" }],
		["a column put beside", 0, { type: "table.column.insertRight" }],
		["a paragraph's alignment", 6, { type: "align.center" }],
		["one side of a paragraph taken away", 6, { type: "paragraph.borders", top: null }]
	])("each keep their own lines: %s", async (_name, first, command) => {
		for (let k = 0; k < WIDTHS.length; k++) {
			const lines = await saved(first + k, command)

			for (const width of WIDTHS) {
				expect(lines.get(`c${String(width)}`)).toBe(line(width))
				expect(lines.get(`p${String(width)}`)).toBe(line(width))
			}
		}
	})

	it("are whole eighths of a point in a converted .docx", async () => {
		const converted = await convertText(odtBytes(DOCUMENT), "odt", "docx")

		if (!converted.ok) throw new Error(converted.refusal.message)

		const archive = await ZipArchive.open(bytesSource(converted.bytes))
		const entry = archive.get("word/document.xml")
		const xml = entry === undefined ? "" : decodeUtf8(await archive.read(entry))
		const sizes = new Set([...xml.matchAll(/w:val="double" w:sz="([^"]*)"/gu)].map(match => match[1]))

		expect([...sizes].sort()).toEqual(["6", "7", "8"])
	})
})
