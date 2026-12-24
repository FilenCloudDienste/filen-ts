import { strFromU8, strToU8 } from "fflate"
import { describe, expect, it } from "vitest"
import { charWords, paraWords, writeRow, type EmitContext } from "../core/rtf/write/emit"
import { RtfOut, joinChunks } from "../core/rtf/write/out"
import { parseXml, type XmlDocument } from "../core/xml/index"

// The words WordprocessingML properties are written as: fonts, colours and styles numbered as they come.

function context(): EmitContext {
	const numbers = new Map<string, number>()
	const number = (value: string): number => {
		const known = numbers.get(value) ?? numbers.size + 1

		numbers.set(value, known)

		return known
	}
	const none = (): never => {
		throw new Error("not in these tests")
	}

	return {
		codepage: 1252,
		font: number,
		color: value => (value === "auto" ? 0 : number(value)),
		style: number,
		list: none,
		author: () => 1,
		note: none,
		comment: none,
		commentTag: none,
		picture: none,
		hyperlink: none
	}
}

function words(xml: string, write: (document: XmlDocument, node: number, out: RtfOut) => void): string {
	const root = xml.replace(">", ' xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">')
	const document = parseXml(strToU8(root))
	const out = new RtfOut()

	write(document, document.documentElement(), out)

	return strFromU8(joinChunks(out.finish()), true).trim()
}

const run = (properties: string): string =>
	words(`<w:rPr>${properties}</w:rPr>`, (document, node, out) => charWords(document, node, context(), out))

describe("RTF run properties of the two scripts", () => {
	const BOTH =
		'<w:rFonts w:ascii="Arial" w:hAnsi="Arial" w:cs="David"/><w:b/><w:iCs/><w:color w:val="auto"/><w:sz w:val="20"/><w:szCs w:val="32"/>'
	const LANG = '<w:lang w:val="en-US" w:bidi="he-IL"/>'

	it("writes a left-to-right run's complex-script ones under \\rtlch, its own after \\ltrch", () => {
		expect(run(`${BOTH}${LANG}`)).toBe("\\rtlch\\af1\\ai\\afs32\\alang1037\\ltrch\\f2\\b\\cf0\\fs20\\lang1033\\langnp1033")
		expect(run('<w:bCs w:val="0"/>')).toBe("\\rtlch\\ab0\\ltrch")
	})

	it("writes a right-to-left run's plain ones under \\ltrch, its own after \\rtlch", () => {
		expect(run(`${BOTH}<w:rtl/>${LANG}`)).toBe("\\ltrch\\af1\\ab\\afs20\\alang1033\\rtlch\\f2\\i\\cf0\\fs32\\lang1037\\langnp1037")
		expect(run('<w:szCs w:val="28"/><w:rtl/>')).toBe("\\ltrch\\rtlch\\fs28")
	})

	it("writes no direction for a run of one script, and both words for one whose direction is stated off", () => {
		expect(run('<w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:b/><w:sz w:val="20"/>')).toBe("\\f1\\b\\fs20")
		expect(run('<w:sz w:val="20"/><w:rtl w:val="0"/>')).toBe("\\rtlch\\ltrch\\fs20")
	})

	it("keeps the East Asian and high ANSI fonts after the plain one", () => {
		const fonts = '<w:rFonts w:ascii="Arial" w:hAnsi="Calibri" w:eastAsia="SimSun" w:cs="David"/>'

		expect(run(fonts)).toBe("\\rtlch\\af1\\ltrch\\f2\\dbch\\af3\\hich\\af4")
		expect(run(`${fonts}<w:rtl/>`)).toBe("\\ltrch\\af1\\rtlch\\f2\\dbch\\af3\\hich\\af4")
	})
})

describe("RTF border shadows", () => {
	const sides = (name: string, style: string): string => `<w:${name} w:val="${style}" w:sz="4" w:space="0" w:color="auto" w:shadow="1"/>`

	it("writes the shadow of a run's, paragraph's, table's and cell's border before its line style", () => {
		expect(run(sides("bdr", "double"))).toBe("\\chbrdr\\brdrsh\\brdrdb\\brdrw10")
		expect(
			words(`<w:pPr><w:pBdr>${sides("top", "single")}</w:pBdr></w:pPr>`, (document, node, out) =>
				paraWords(document, node, context(), out)
			)
		).toBe("\\brdrt\\brdrsh\\brdrs\\brdrw10")

		const table = words(
			`<w:tbl><w:tblPr><w:tblBorders>${sides("top", "single")}</w:tblBorders></w:tblPr><w:tblGrid><w:gridCol w:w="3000"/></w:tblGrid>` +
				`<w:tr><w:tc><w:tcPr><w:tcBorders>${sides("left", "double")}</w:tcBorders></w:tcPr></w:tc></w:tr></w:tbl>`,
			(document, node, out) => {
				const tblPr = document.firstChildElement(node)
				const row = document.nextSiblingElement(document.nextSiblingElement(tblPr))

				writeRow(document, tblPr, row, context(), out, { cell: () => undefined })
			}
		)

		expect(table).toContain("\\trbrdrt\\brdrsh\\brdrs\\brdrw10")
		expect(table).toContain("\\clbrdrl\\brdrsh\\brdrdb\\brdrw10")
	})

	it("writes none where it is stated off or there is no line", () => {
		expect(run('<w:bdr w:val="single" w:sz="4" w:shadow="0"/>')).toBe("\\chbrdr\\brdrs\\brdrw10")
		expect(run('<w:bdr w:val="none" w:shadow="1"/>')).toBe("\\chbrdr\\brdrnone")
	})
})

describe("RTF rows of a large table", () => {
	it("looks for the table's grid without going through its rows", () => {
		const rows = 200
		const xml = `<w:tbl><w:tblPr/><w:tblGrid><w:gridCol w:w="3000"/></w:tblGrid>${"<w:tr><w:tc/></w:tr>".repeat(rows)}</w:tbl>`
		let steps = 0

		words(xml, (document, node, out) => {
			const tblPr = document.firstChildElement(node)
			const next = document.nextSiblingElement.bind(document)

			document.nextSiblingElement = at => {
				steps++

				return next(at)
			}

			for (let row = next(next(tblPr)); row >= 0; row = next(row))
				writeRow(document, tblPr, row, context(), out, { cell: () => undefined })
		})

		// The rows are gone through once (the edges they divide), not per row.
		expect(steps).toBeLessThan(rows * 20)
	})
})
