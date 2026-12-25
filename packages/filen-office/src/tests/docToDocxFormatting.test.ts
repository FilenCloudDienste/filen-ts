import { describe, expect, it } from "vitest"
import { bytesSource } from "@filen/office/core/opc"
import { decodeUtf8 } from "@filen/office/core/xml"
import { convertDocToDocx } from "../core/doc/toDocx/index"
import { buildDoc, lists, prl, stsh, type DocSpec } from "./docFixtures"

// Paragraph, list, table and section formatting of Word binary documents whose layers or directions interact.

async function parts(spec: DocSpec): Promise<(name: string) => string> {
	const result = await convertDocToDocx(bytesSource(await buildDoc(spec)))

	return name => decodeUtf8(result.parts.get(`word/${name}.xml`) ?? new Uint8Array(0))
}

const document = async (spec: DocSpec): Promise<string> => (await parts(spec))("document")

const RTL = prl.u8(0x2441, 1)
const LTR = prl.u8(0x2441, 0)
const JC80_RIGHT = prl.u8(0x2403, 2)

describe("right-to-left paragraphs", () => {
	const one = async (grpprl: readonly number[]): Promise<string | undefined> =>
		/<w:pPr>(.*?)<\/w:pPr>/u.exec(await document({ pieces: [{ text: "a\r" }], paragraphs: [{ end: 2, grpprl }] }))?.[1]

	it("writes physical justification and indents from the leading side", async () => {
		expect(await one([...JC80_RIGHT, ...RTL])).toBe("<w:bidi/>")
		expect(await one([...prl.u8(0x2403, 0), ...RTL])).toBe('<w:bidi/><w:jc w:val="right"/>')
		expect(await one([...prl.u16(0x840e, 720), ...RTL])).toBe('<w:bidi/><w:ind w:left="720" w:right="0" w:firstLine="0"/>')
		expect(await one(JC80_RIGHT)).toBe('<w:jc w:val="right"/>')
	})

	it("compares paragraph and style each in its own direction", async () => {
		const read = await parts({
			pieces: [{ text: "a\rb\rc\r" }],
			structures: {
				stshf: stsh([
					{ name: "Normal", stk: 1, papx: [...JC80_RIGHT, ...RTL] },
					{ name: "Latin", stk: 1, papx: JC80_RIGHT }
				])
			},
			paragraphs: [{ end: 2 }, { end: 4, grpprl: [...prl.u8(0x2403, 0), ...LTR] }, { end: 6, istd: 1, grpprl: RTL }]
		})

		expect(read("styles")).toMatch(/w:styleId="Normal">.*?<w:pPr><w:bidi\/><\/w:pPr>/u)
		expect(read("styles")).toMatch(/w:styleId="Latin">.*?<w:pPr><w:jc w:val="right"\/><\/w:pPr>/u)
		expect(read("document")).toContain(
			'<w:p><w:r><w:t xml:space="preserve">a</w:t></w:r></w:p>' +
				'<w:p><w:pPr><w:bidi w:val="0"/></w:pPr><w:r><w:t xml:space="preserve">b</w:t></w:r></w:p>' +
				'<w:p><w:pPr><w:pStyle w:val="Latin"/><w:bidi/><w:jc w:val="left"/></w:pPr><w:r><w:t xml:space="preserve">c</w:t></w:r></w:p>'
		)
	})
})

describe("list level and direct indents", () => {
	const LIST = [...prl.u16(0x460b, 1), ...prl.u8(0x260a, 0)]
	const { plfLst, lstLength, plfLfo } = lists([
		{
			nfc: 0,
			text: "\u0000.",
			papx: Uint8Array.from([...prl.u16(0x840f, 1288), ...prl.u16(0x8411, -360), ...prl.u16(0x845e, 1288), ...prl.u16(0x8460, -360)])
		}
	])
	const indents = async (
		paragraphs: readonly { readonly istd?: number; readonly grpprl?: readonly number[] }[],
		extra: Partial<DocSpec> = {}
	): Promise<string[]> => {
		const read = await document({
			pieces: [{ text: "a\r".repeat(paragraphs.length) }],
			structures: {
				plfLst,
				plfLfo,
				stshf: stsh([
					{ name: "Normal", stk: 1 },
					{ name: "Listed", stk: 1, papx: [...LIST, ...prl.u16(0x845e, 5000), ...prl.u16(0x8460, 50)] }
				])
			},
			lengths: { plfLst: lstLength },
			paragraphs: paragraphs.map((paragraph, k) => ({ ...paragraph, end: 2 * (k + 1) })),
			...extra
		})

		return [...read.matchAll(/<w:ind [^>]*>/gu)].map(([ind]) => ind)
	}
	const ind = (left: number, hanging: number, right = 0): string =>
		`<w:ind w:left="${String(left)}" w:right="${String(right)}" w:hanging="${String(hanging)}"/>`

	it("keeps each indent given directly and takes the others from the level", async () => {
		expect(
			await indents([
				{ grpprl: LIST },
				{ grpprl: [...LIST, ...prl.u16(0x845e, 426), ...prl.u16(0x8460, -284)] },
				{ grpprl: [...LIST, ...prl.u16(0x845e, 426)] },
				{ grpprl: [...LIST, ...prl.u16(0x8460, -284)] },
				{ grpprl: [...LIST, ...prl.u16(0x840f, 426), ...prl.u16(0x8411, -284)] }
			])
		).toEqual([ind(1288, 360), ind(426, 284), ind(426, 360), ind(1288, 284), ind(426, 284)])
	})

	it("puts a style's list under the direct indents and over the style's own", async () => {
		expect(await indents([{ istd: 1 }, { istd: 1, grpprl: prl.u16(0x845e, 720) }])).toEqual([ind(1288, 360), ind(720, 360)])
	})

	it("adds a relative indent to the level's once", async () => {
		expect(await indents([{ grpprl: [...LIST, ...prl.u16(0x465f, 100)] }])).toEqual([ind(1388, 360)])
	})

	it("keeps the indents of a piece's Prm and of a huge PAPX", async () => {
		const huge = [...LIST, ...prl.u16(0x845e, 720)]

		expect(await indents([{ grpprl: LIST }], { pieces: [{ text: "a\r", prm: 1 }], prcs: [prl.u16(0x845e, 500)] })).toEqual([
			ind(500, 360)
		])
		expect(
			await indents([{ grpprl: prl.u32(0x6646, 0) }], {
				streams: [{ path: ["Data"], bytes: Uint8Array.from([huge.length, 0, ...huge]) }]
			})
		).toEqual([ind(720, 360)])
	})

	it("indents a right-to-left paragraph from its leading side", async () => {
		expect(await indents([{ grpprl: [...LIST, ...RTL] }, { grpprl: [...LIST, ...prl.u16(0x840e, 426), ...RTL] }])).toEqual([
			ind(1288, 360),
			ind(426, 360)
		])
	})
})

describe("tables and sections", () => {
	it("fixes the columns of a table without sprmTFAutofit", async () => {
		const inTable = prl.u8(0x2416, 1)
		const table = (row: readonly number[]): Promise<string> =>
			document({
				pieces: [{ text: "a\u0007\u0007b\r" }],
				paragraphs: [
					{ end: 2, grpprl: inTable },
					{ end: 3, grpprl: [...inTable, ...prl.u8(0x2417, 1), 0x08, 0xd6, 6, 0, 1, 0, 0, 0xd0, 0x07, ...row] },
					{ end: 5 }
				]
			})

		expect(await table([])).toContain('<w:tblLayout w:type="fixed"/>')
		expect(await table(prl.u8(0x3615, 1))).not.toContain("w:tblLayout")
		// White text on the only shading Word 97 writes.
		expect(await table([0x09, 0xd6, 2, 0x02, 4])).toContain('<w:shd w:val="solid" w:color="0000FF" w:fill="auto"/>')
	})

	it("opens a section that forms protection leaves out", async () => {
		const read = await document({
			pieces: [{ text: "a\u000cb\u000cc\r" }],
			paragraphs: [{ end: 2 }, { end: 4 }, { end: 6 }],
			sections: [
				{ end: 2, grpprl: prl.u8(0x3006, 1) },
				{ end: 4, grpprl: prl.u8(0x3006, 0) },
				{ end: 6, grpprl: [] }
			]
		})

		expect([...read.matchAll(/<w:sectPr>.*?<\/w:sectPr>/gu)].map(([section]) => /<w:formProt[^>]*>/u.exec(section)?.[0])).toEqual([
			'<w:formProt w:val="0"/>',
			undefined,
			undefined
		])
	})
})

describe("cell margins", () => {
	it("writes the margins of cells that differ from the table's", async () => {
		const inTable = prl.u8(0x2416, 1)
		const def = [0x08, 0xd6, 8, 0, 2, 0, 0, 0xd0, 0x07, 0x88, 0x13]
		const cssa = (sprm: number, first: number, lim: number, sides: number, twips: number): number[] => [
			sprm & 0xff,
			sprm >>> 8,
			6,
			first,
			lim,
			sides,
			3,
			twips & 0xff,
			twips >>> 8
		]
		const row = (end: number, grpprl: readonly number[]): { readonly end: number; readonly grpprl: readonly number[] }[] => [
			{ end: end - 3, grpprl: inTable },
			{ end: end - 1, grpprl: inTable },
			{ end, grpprl: [...inTable, ...prl.u8(0x2417, 1), ...def, ...grpprl] }
		]
		const read = await document({
			pieces: [{ text: "a\u0007b\u0007\u0007c\u0007d\u0007\u0007e\r" }],
			paragraphs: [
				// The table takes left 108 from its first row, whose second cell has its own margins.
				...row(5, [...cssa(0xd634, 0, 1, 0b0010, 108), ...cssa(0xd632, 1, 2, 0b0010, 1134), ...cssa(0xd632, 1, 2, 0b0101, 113)]),
				// A row with other defaults, and a cell that sets one side back.
				...row(10, [...cssa(0xd634, 0, 1, 0b0010, 0), ...cssa(0xd632, 1, 2, 0b0010, 108)]),
				{ end: 12 }
			]
		})

		expect(read).toContain('<w:tblCellMar><w:left w:w="108" w:type="dxa"/><w:right w:w="0" w:type="dxa"/></w:tblCellMar>')
		expect([...read.matchAll(/<w:tcPr>.*?<\/w:tcPr>/gu)].map(([cell]) => /<w:tcMar>.*?<\/w:tcMar>/u.exec(cell)?.[0])).toEqual([
			undefined,
			'<w:tcMar><w:top w:w="113" w:type="dxa"/><w:left w:w="1134" w:type="dxa"/><w:bottom w:w="113" w:type="dxa"/></w:tcMar>',
			'<w:tcMar><w:left w:w="0" w:type="dxa"/></w:tcMar>',
			undefined
		])
	})
})
