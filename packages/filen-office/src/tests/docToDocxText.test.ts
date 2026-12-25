import { describe, expect, it } from "vitest"
import { bytesSource } from "@filen/office/core/opc"
import { decodeUtf8, parseXml } from "@filen/office/core/xml"
import { convertDocToDocx, type DocConversionResult } from "../core/doc/toDocx/index"
import { parseNumbering } from "../core/docx/numbering/index"
import { PropsStore } from "../core/docx/props/index"
import { parseStyles, PropertyResolver } from "../core/docx/styles/index"
import { buildDoc, lists, plc, prl, stsh, type DocSpec, type ParagraphSpec, type RunSpec } from "./docFixtures"
import { find } from "./docxFixtures"

// What the text, notes, paragraph marks and tables of a Word binary document become in WordprocessingML.

const SPECIAL = prl.toggle(0x0855, 1)

async function convert(spec: DocSpec): Promise<DocConversionResult> {
	return convertDocToDocx(bytesSource(await buildDoc(spec)))
}

function part(result: DocConversionResult, name: string): string {
	const bytes = result.parts.get(name)

	if (bytes === undefined) throw new Error(`no ${name}`)

	parseXml(bytes)

	return decodeUtf8(bytes)
}

function le16(value: number): number[] {
	return [value & 0xff, (value >>> 8) & 0xff]
}

function le32(value: number): number[] {
	return [...le16(value & 0xffff), ...le16(value >>> 16)]
}

const paragraphs = (xml: string): number => (xml.match(/<w:p>|<w:p\/>/gu) ?? []).length

describe("the guard paragraph mark of headers and text boxes", () => {
	// Main "Body\r" (CPs 0–4), then the header document's stories by index (6 separators, then even header, odd header,
	// even footer, odd footer, first header, first footer) and its final mark.
	const headed = (stories: Readonly<Record<number, string>>, extra: Partial<DocSpec> = {}): Promise<DocConversionResult> => {
		const cps = [0]
		let text = ""

		for (let k = 0; k < 12; k++) {
			text += stories[k] ?? ""
			cps.push(text.length)
		}

		cps.push(text.length + 1)

		return convert({
			pieces: [{ text: `Body\r${text}\r` }],
			ccp: { text: 5, hdd: text.length + 1 },
			paragraphs: marks(`Body\r${text}\r`),
			...extra,
			structures: { plcfHdd: plc(cps), ...extra.structures }
		})
	}
	const marks = (text: string): ParagraphSpec[] => {
		const inTable = prl.u8(0x2416, 1)

		return [...text].flatMap((char, cp): ParagraphSpec[] =>
			char === "\r"
				? [{ end: cp + 1 }]
				: char === "\u0007"
					? [{ end: cp + 1, grpprl: text[cp - 1] === "\u0007" ? [...inTable, ...prl.u8(0x2417, 1)] : inTable }]
					: []
		)
	}

	it("leaves the guard out of headers and footers, and keeps their own empty lines", async () => {
		const result = await headed({ 7: "Hd\r\r", 9: "Ft\r\r\r" })

		expect(paragraphs(part(result, "word/header1.xml"))).toBe(1)
		expect(paragraphs(part(result, "word/footer1.xml"))).toBe(2)
	})

	it("keeps the only paragraph of a story, and the one after a table that ends it", async () => {
		const result = await headed({ 7: "Hd\r", 9: "c\u0007\u0007\r" })

		expect(paragraphs(part(result, "word/header1.xml"))).toBe(1)
		expect(part(result, "word/footer1.xml")).toMatch(/<\/w:tbl><w:p><\/w:p><\/w:ftr>$/u)
	})

	it("closes a bookmark that ends at the header's end", async () => {
		const name = "Head"
		const result = await headed(
			{ 7: "Hd\r\r" },
			{
				structures: {
					sttbfBkmk: Uint8Array.from([
						...le16(0xffff),
						...le16(1),
						...le16(0),
						...le16(name.length),
						...[...name].flatMap(char => le16(char.charCodeAt(0)))
					]),
					plcfBkf: plc([5, 10], [[0, 0, 0, 0]]),
					plcfBkl: plc([9, 10])
				}
			}
		)
		const header = part(result, "word/header1.xml")

		expect(header).toContain('<w:bookmarkStart w:id="0" w:name="Head"/>')
		expect(header).toContain('<w:bookmarkEnd w:id="0"/>')
		expect(paragraphs(header)).toBe(1)
	})

	it("leaves it out of text boxes", async () => {
		// OfficeArtContent (MS-DOC §2.9.172): the main document's drawing, a patriarch group holding text box 2000.
		const record = (version: number, instance: number, type: number, body: readonly number[]): number[] => [
			...le16(version | (instance << 4)),
			...le16(type),
			...le32(body.length),
			...body
		]
		const shape = (spid: number, type: number, flags: number): number[] =>
			record(0xf, 0, 0xf004, record(2, type, 0xf00a, [...le32(spid), ...le32(flags)]))
		const group = record(0xf, 0, 0xf003, [...shape(1024, 0, 0x5), ...shape(2000, 202, 0xa00)])
		const ftxbxs = (spid: number): number[] => [...le32(1), ...le32(0), ...le16(0), ...le32(0), ...le32(spid), ...le32(0)]
		const result = await convert({
			pieces: [{ text: "\u0008\rBoxed\r\r\r" }],
			runs: [{ start: 0, end: 1, grpprl: SPECIAL }],
			paragraphs: [{ end: 2 }, { end: 8 }, { end: 9 }, { end: 10 }],
			ccp: { text: 2, txbx: 7 },
			structures: {
				dggInfo: Uint8Array.from([...record(0xf, 0, 0xf000, []), 0, ...record(0xf, 0, 0xf002, group)]),
				plcSpaMom: plc(
					[0, 10],
					[[...le32(2000), ...le32(0), ...le32(0), ...le32(1440), ...le32(1440), ...le16(3 << 5), ...le32(0)]]
				),
				plcftxbxTxt: plc([0, 7, 8], [ftxbxs(2000), ftxbxs(0)])
			}
		})
		const box = /<w:txbxContent>[\s\S]*?<\/w:txbxContent>/u.exec(part(result, "word/document.xml"))?.[0] ?? ""

		expect(box).toContain(">Boxed<")
		expect(paragraphs(box)).toBe(1)
	})
})

describe("custom note marks", () => {
	// Main "See" + mark + "\r" (CPs 0–4), the note mark + " note\r" (5–11), the final mark (12).
	const noted = (kind: "ftn" | "edn", mark: string, grpprl: readonly number[]): Promise<DocConversionResult> => {
		const run = (start: number): RunSpec => ({ start, end: start + 1, grpprl })
		const ref = plc([3, 5], [[0, 0]])
		const text = plc([0, 7, 8])

		return convert({
			pieces: [{ text: `See${mark}\r${mark} note\r\r` }],
			runs: grpprl.length === 0 ? [] : [run(3), run(5)],
			ccp: { text: 5, [kind]: 7 },
			paragraphs: [{ end: 5 }, { end: 12 }, { end: 13 }],
			structures: kind === "ftn" ? { plcffndRef: ref, plcffndTxt: text } : { plcfendRef: ref, plcfendTxt: text }
		})
	}
	// sprmCSymbol: font 0, character F02A.
	const symbol = prl.u32(0x6a09, 0xf02a0000)

	it("writes a symbol mark after its reference, with or without fSpec", async () => {
		for (const [kind, element] of [
			["ftn", "footnoteReference"],
			["edn", "endnoteReference"]
		] as const) {
			for (const grpprl of [[...SPECIAL, ...symbol], symbol]) {
				const document = part(await noted(kind, "(", grpprl), "word/document.xml")

				expect(document).toMatch(
					new RegExp(
						`<w:${element} w:customMarkFollows="1" w:id="1"/></w:r><w:r>(<w:rPr>.*?</w:rPr>)?<w:sym w:char="F02A"/></w:r>`,
						"u"
					)
				)
				expect(document).not.toContain(">(<")
			}
		}
	})

	it("writes a text mark, and the parenthesis of a symbol character without a symbol", async () => {
		for (const [mark, grpprl] of [
			["*", []],
			["(", SPECIAL]
		] as const) {
			const result = await noted("ftn", mark, grpprl)

			expect(part(result, "word/document.xml")).toContain(
				`<w:footnoteReference w:customMarkFollows="1" w:id="1"/></w:r><w:r><w:t xml:space="preserve">${mark}</w:t></w:r>`
			)
			expect(result.notConverted).toEqual([])
		}
	})
})

describe("the character style of a paragraph mark", () => {
	it("stays on the mark, so it formats list numbers and empty lines", async () => {
		const { plfLst, lstLength, plfLfo } = lists([{ nfc: 0, text: "\u0000." }])
		const result = await convert({
			pieces: [{ text: "item\r\r" }],
			// sprmCIstd over the text and both marks.
			runs: [{ start: 0, end: 6, grpprl: prl.u16(0x4a30, 1) }],
			paragraphs: [{ end: 5, grpprl: prl.u16(0x460b, 1) }, { end: 6 }],
			structures: {
				plfLst,
				plfLfo,
				stshf: stsh([
					{ name: "Normal", stk: 1 },
					// 28pt, red, underlined.
					{ name: "Big", stk: 2, chpx: [...prl.u16(0x4a43, 56), ...prl.u8(0x2a42, 6), ...prl.u8(0x2a3e, 1)] }
				])
			},
			lengths: { plfLst: lstLength }
		})
		const xml = part(result, "word/document.xml")

		expect(xml).toContain('<w:p><w:pPr><w:rPr><w:rStyle w:val="Big"/></w:rPr></w:pPr></w:p>')

		const store = new PropsStore()
		const styles = parseStyles(parseXml(result.parts.get("word/styles.xml") ?? new Uint8Array()), store)
		const numbering = parseNumbering(parseXml(result.parts.get("word/numbering.xml") ?? new Uint8Array()), store, styles)
		const resolver = new PropertyResolver({ styles, numbering })
		const document = parseXml(result.parts.get("word/document.xml") ?? new Uint8Array())
		const item = resolver.paragraph(store.paragraph(document, find(document, "w:pPr")))

		expect(resolver.paragraphMark(item)).toMatchObject({ size: 56, color: "FF0000", underline: { style: "single" } })
		expect(resolver.listMarker(item)).toMatchObject({ size: 56, color: "FF0000", underline: undefined })
	})
})

describe("the position of a table whose rows start at different edges", () => {
	const width = (sprm: number, value: number): number[] => [...le16(sprm), 3, ...le16(value)]

	// One-cell rows of [left, right] with more table sprms on each row mark.
	const table = async (rows: readonly (readonly [number, number, ...number[][]])[]): Promise<string> => {
		const inTable = prl.u8(0x2416, 1)
		const result = await convert({
			pieces: [{ text: `${"a\u0007\u0007".repeat(rows.length)}\r` }],
			paragraphs: [
				...rows.flatMap(([left, right, ...sprms], k): ParagraphSpec[] => [
					{ end: 3 * k + 2, grpprl: inTable },
					{
						end: 3 * k + 3,
						grpprl: [
							...inTable,
							...prl.u8(0x2417, 1),
							// sprmTDefTable: cb, itcMac 1, rgdxaCenter, one TC80.
							...[0x08, 0xd6, ...le16(1 + 1 + 4 + 20), 1, ...le16(left), ...le16(right), ...new Array<number>(20).fill(0)],
							...sprms.flat()
						]
					}
				]),
				{ end: 3 * rows.length + 1 }
			]
		})

		return part(result, "word/document.xml")
	}
	const indents = (xml: string): readonly (readonly (string | undefined)[])[] => [
		[/<w:tblInd w:w="(-?\d+)"/u.exec(xml)?.[1]],
		[...xml.matchAll(/<w:tr>(.*?)<\/w:tr>/gu)].map(([, row]) => /<w:wBefore w:w="(\d+)"/u.exec(row ?? "")?.[1])
	]
	const INDENT = 0xf661
	const BEFORE = 0xf617

	it("counts an indented first row's offset once", async () => {
		expect(
			indents(
				await table([
					[2000, 6000],
					[0, 6000]
				])
			)
		).toEqual([["0"], ["2000", undefined]])
		// The offset in the row's own table indent.
		expect(
			indents(
				await table([
					[0, 6000, width(INDENT, 108)],
					[-108, 6000, width(INDENT, 0)]
				])
			)
		).toEqual([["0"], ["108", undefined]])
	})

	it("keeps the table's indent where the offset is the row's width before", async () => {
		expect(
			indents(
				await table([
					[2000, 6000, width(INDENT, 300), width(BEFORE, 2000)],
					[0, 6000, width(INDENT, 300)]
				])
			)
		).toEqual([["300"], ["2000", undefined]])
	})

	it("keeps the first row's indent where a later row is the indented one", async () => {
		expect(
			indents(
				await table([
					[500, 6000],
					[2000, 6000]
				])
			)
		).toEqual([["500"], [undefined, "1500"]])
	})
})
