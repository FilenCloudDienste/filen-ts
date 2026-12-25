import { describe, expect, it } from "vitest"
import { bytesSource } from "@filen/office/core/opc"
import { decodeUtf8, encodeUtf8, parseXml } from "@filen/office/core/xml"
import { convertDocToDocx, type DocConversionResult } from "../core/doc/toDocx/index"
import { settingsPart } from "../core/doc/toDocx/settings"
import { readDoc } from "../core/doc/read"
import { PropsStore } from "../core/docx/props/index"
import type { ResolvedParagraphProps } from "../core/docx/props/types"
import { parseStyles, PropertyResolver } from "../core/docx/styles/index"
import { buildDoc, prl, stsh, type DocSpec, type StyleSpec } from "./docFixtures"

// The paragraph, run and note properties of a Word binary document as WordprocessingML states them.

async function convert(spec: DocSpec): Promise<DocConversionResult> {
	return convertDocToDocx(bytesSource(await buildDoc(spec)))
}

function part(result: DocConversionResult, name: string): string {
	const bytes = result.parts.get(name)

	if (bytes === undefined) throw new Error(`no ${name}`)

	return decodeUtf8(bytes)
}

async function convertStyled(styles: readonly StyleSpec[], istd: number, grpprl: readonly number[] = []): Promise<DocConversionResult> {
	return convert({
		pieces: [{ text: "x\r" }],
		paragraphs: [{ end: 2, istd, grpprl }],
		structures: { stshf: stsh([{ name: "Normal", stk: 1 }, ...styles]) }
	})
}

// A style's paragraph properties as the docx reader resolves them.
function styleFormat(result: DocConversionResult, styleId: string): ResolvedParagraphProps {
	const styles = parseStyles(parseXml(encodeUtf8(part(result, "word/styles.xml"))), new PropsStore())

	return new PropertyResolver({ styles }).paragraph({ styleId }).props
}

function element(xml: string, name: string): string | undefined {
	return new RegExp(`<w:${name}(?: [^>]*)?/>`, "u").exec(xml)?.[0]
}

describe("paragraph spacing and indents a style sets and the paragraph turns off", () => {
	const auto = [...prl.u8(0x245b, 1), ...prl.u8(0x245c, 1)]
	const off = [...prl.u8(0x245b, 0), ...prl.u8(0x245c, 0)]

	it("states automatic spacing as off", async () => {
		const result = await convertStyled([{ name: "Normal (Web)", stk: 1, base: 0, papx: auto }], 1, off)

		expect(element(part(result, "word/document.xml"), "spacing")).toMatch(/ w:beforeAutospacing="0" w:afterAutospacing="0"/u)
	})

	it("states only the side that is off, and neither where the style has none", async () => {
		const web: StyleSpec = { name: "Normal (Web)", stk: 1, base: 0, papx: auto }
		const after = element(part(await convertStyled([web], 1, prl.u8(0x245c, 0)), "word/document.xml"), "spacing")
		const plain = element(part(await convertStyled([], 0, prl.u16(0xa413, 120)), "word/document.xml"), "spacing")

		expect(after).toMatch(/ w:beforeAutospacing="1" w:afterAutospacing="0"/u)
		expect(plain).toMatch(/w:before="120"/u)
		expect(plain).not.toMatch(/Autospacing/u)
	})

	it("turns it off in a style based on one that has it", async () => {
		const result = await convertStyled(
			[
				{ name: "Web", stk: 1, base: 0, papx: auto },
				{ name: "Tight", stk: 1, base: 1, papx: off }
			],
			2
		)

		expect(styleFormat(result, "Web").spacing).toMatchObject({ beforeAutospacing: true, afterAutospacing: true })
		expect(styleFormat(result, "Tight").spacing).toMatchObject({ beforeAutospacing: false, afterAutospacing: false })
	})

	it("cancels indents in character units that twips replace", async () => {
		const chars = [...prl.u16(0x4456, 100), ...prl.u16(0x4455, 100), ...prl.u16(0x4457, 200)]
		const twips = [...prl.u16(0x845e, 0), ...prl.u16(0x845d, 0), ...prl.u16(0x8460, 0)]
		const body: StyleSpec = { name: "Body", stk: 1, base: 0, papx: chars }

		expect(element(part(await convertStyled([body], 1, twips), "word/document.xml"), "ind")).toBe(
			'<w:ind w:left="0" w:right="0" w:leftChars="0" w:rightChars="0" w:firstLine="0" w:firstLineChars="0"/>'
		)
		// Nothing to cancel: only the twips are stated.
		expect(element(part(await convertStyled([], 0, prl.u16(0x845e, 720)), "word/document.xml"), "ind")).toBe(
			'<w:ind w:left="720" w:right="0" w:firstLine="0"/>'
		)
	})

	it("cancels a hanging indent in character units", async () => {
		const body: StyleSpec = { name: "Body", stk: 1, base: 0, papx: prl.u16(0x4457, -200) }
		const result = await convertStyled([body, { name: "Flush", stk: 1, base: 1, papx: prl.u16(0x8460, 0) }], 2)

		expect(styleFormat(result, "Body").indent).toMatchObject({ firstLineChars: -200 })
		expect(styleFormat(result, "Flush").indent.firstLineChars).toBeUndefined()
	})
})

describe("drop caps", () => {
	// sprmPPc: vertical anchor text, horizontal anchor column; sprmPWr: around.
	const placed = [...prl.u8(0x261b, 0x20), ...prl.u8(0x2423, 2)]
	const framePr = async (grpprl: readonly number[]): Promise<string | undefined> => {
		const result = await convert({
			pieces: [{ text: "L\rorem ipsum\r" }],
			paragraphs: [{ end: 2, grpprl }, { end: 14 }]
		})

		return element(part(result, "word/document.xml"), "framePr")
	}

	it("writes the frame of a drop cap at its default position and size", async () => {
		expect(await framePr([...placed, ...prl.u16(0x442c, (3 << 3) | 1)])).toBe(
			'<w:framePr w:dropCap="drop" w:lines="3" w:wrap="around" w:hSpace="0" w:vSpace="0" w:vAnchor="text" w:hAnchor="text"/>'
		)
		expect(await framePr([...placed, ...prl.u16(0x442c, (2 << 3) | 2)])).toMatch(/w:dropCap="margin" w:lines="2"/u)
	})

	it("keeps a drop cap's line count in the range Word has", async () => {
		expect(await framePr([...placed, ...prl.u16(0x442c, 1)])).toMatch(/w:lines="1"/u)
		expect(await framePr([...placed, ...prl.u16(0x442c, 0xfff9)])).toMatch(/w:lines="10"/u)
	})

	it("ignores the reserved upper byte of a drop cap", async () => {
		expect(await framePr([...placed, ...prl.u16(0x442c, 0x0119)])).toMatch(/w:dropCap="drop" w:lines="3"/u)
	})

	it("writes no frame for one without place, size and drop cap", async () => {
		expect(await framePr(placed)).toBeUndefined()
		expect(await framePr([...placed, ...prl.u16(0x442c, (3 << 3) | 5)])).toBeUndefined()
	})

	it("states the position of a frame that is no drop cap", async () => {
		expect(await framePr([...placed, ...prl.u16(0x841a, 2000)])).toBe(
			'<w:framePr w:w="2000" w:wrap="around" w:hSpace="0" w:vSpace="0" w:vAnchor="text" w:hAnchor="text" w:x="0" w:y="0"/>'
		)
	})
})

describe("document-wide note number formats", () => {
	const notes = async (nFib: number, length: number): Promise<string> => {
		const dop = new Uint8Array(500)

		// nfcFtnRef and nfcEdnRef; nFtn and nEdn give start numbers.
		dop[2] = 2 << 2
		dop[52] = 3 << 2
		dop[492] = 4
		dop[494] = 0

		const spec: DocSpec = { pieces: [{ text: "x\r" }], structures: { dop: dop.subarray(0, length) }, nFib }

		return settingsPart(await readDoc(bytesSource(await buildDoc(spec))), { footnotes: true, endnotes: true })
	}

	it("writes them for files before Word 2002", async () => {
		const settings = await notes(0xc1, 500)

		expect(settings).toMatch(/<w:footnotePr><w:pos [^>]*\/><w:numFmt w:val="lowerLetter"\/><w:numStart w:val="2"\/>/u)
		expect(settings).toMatch(/<w:endnotePr><w:pos [^>]*\/><w:numFmt w:val="decimal"\/><w:numStart w:val="3"\/>/u)
	})

	it("writes none for later files, nor from a Dop that ends before them", async () => {
		expect(await notes(0x10d, 500)).not.toContain("w:numFmt")
		expect(await notes(0xc1, 88)).not.toContain("w:numFmt")
	})
})

it("names each animated text effect", async () => {
	const result = await convert({
		pieces: [{ text: "abcdefg\r" }],
		runs: [1, 2, 3, 4, 5, 6, 7].map((value, k) => ({ start: k, end: k + 1, grpprl: prl.u8(0x2859, value) }))
	})
	const effects = [...part(result, "word/document.xml").matchAll(/<w:effect w:val="([^"]+)"\/>/gu)].map(match => match[1])

	expect(effects).toEqual(["lights", "blinkBackground", "sparkle", "antsBlack", "antsRed", "shimmer", "none"])
})
