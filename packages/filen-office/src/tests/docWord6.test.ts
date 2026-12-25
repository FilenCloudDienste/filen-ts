import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import { bytesSource } from "@filen/office/core/opc"
import { DocError, docText, readDoc, readPrls, type DocModel, type DocTable } from "@filen/office/core/doc"
import { operandLength } from "../core/doc/sprms"
import { translateGrpprl, WORD6_SPRMS } from "../core/doc/word6"
import { convertDocToDocx } from "../core/doc/toDocx/index"
import { CORPUS_DIR } from "./corpusDir"
import { DATA_AT, TEXT_AT, anld6, buildWord6, fonts6, prl6, stsh6, type Word6Spec } from "./docWord6Fixtures"

// Word 6.0 and Word 95 documents: their Fib, 8-bit text in the document's or the font's code page, one-byte sprms,
// FKPs, STSH, sections, headers, comments, tables, pictures and autonumbering, read into the Word 97 model.

async function read(spec: Word6Spec): Promise<DocModel> {
	return readDoc(bytesSource(await buildWord6(spec)))
}

const u16 = (value: number): number[] => [value & 0xff, (value >>> 8) & 0xff]
const u32 = (value: number): number[] => [...u16(value & 0xffff), ...u16(value >>> 16)]

function plc(cps: readonly number[], elements: readonly (readonly number[])[] = []): Uint8Array {
	return Uint8Array.from([...cps.flatMap(u32), ...elements.flat()])
}

describe("Word 6/95 Fib", () => {
	it("reads Word 6 (nFib 0x65) and Word 95 (nFib 0x68) files", async () => {
		for (const nFib of [0x65, 0x68]) {
			const model = await read({ text: "Hello\r", nFib })

			expect([model.fib.nFib, model.text]).toEqual([nFib, "Hello\r"])
			expect(model.fib.word6?.codepage).toBe(1252)
		}
	})

	it("reads the Word 6 wIdent and the Word 97 one alike", async () => {
		expect((await read({ text: "a\r", wIdent: 0xa5ec })).text).toBe("a\r")
	})

	it("refuses an encrypted Word 6/95 file as encrypted", async () => {
		await expect(read({ text: "secret\r", flags: 0x0100 })).rejects.toMatchObject({ code: "encrypted", encryption: "unknown" })
	})

	it("refuses Word 2 and earlier as legacyVersion", async () => {
		const error = await read({ text: "old\r", nFib: 0x2d }).catch((caught: unknown) => caught)

		expect(error).toBeInstanceOf(DocError)
		expect([(error as DocError).code, (error as DocError).nFib]).toEqual(["legacyVersion", 0x2d])
	})
})

describe("Word 6/95 text", () => {
	it("reads 8-bit text in the code page of the document's language", async () => {
		const russian = await read({ text: "\xcc\xe8\xf0\r", lid: 0x0419 })
		const english = await read({ text: "\x93quoted\x94\r" })

		expect(russian.text).toBe("Мир\r")
		expect(english.text).toBe("“quoted”\r")
	})

	it("reads Macintosh text when chse says so", async () => {
		expect((await read({ text: "\x8a\r", chse: 256 })).text).toBe("ä\r")
	})

	it("reads a run in its font's character set", async () => {
		const model = await read({
			text: "ab\xcc\xe8\xf0\r",
			structures: {
				sttbfFfn: fonts6([
					{ name: "Times New Roman", charset: 0 },
					{ name: "Times New Roman Cyr", charset: 204 }
				])
			},
			runs: [
				{ start: 0, end: 2, grpprl: [] },
				{ start: 2, end: 6, grpprl: prl6.u16(93, 1) }
			]
		})

		expect(model.text).toBe("abМир\r")
		expect(model.fonts.map(font => [font.name, font.charset])).toEqual([
			["Times New Roman", 0],
			["Times New Roman Cyr", 204]
		])
		expect(model.runs.at(-1)?.props.fontAscii).toBe(1)
	})

	it("reads the euro sign and z with caron of Windows-1252", async () => {
		expect((await read({ text: "\x80 5 \x8ei\x9eek\r" })).text).toBe("€ 5 Žižek\r")
	})

	it("reads runs in an ANSI or Mac charset font in the document's code page", async () => {
		const sttbfFfn = fonts6([
			{ name: "Times New Roman", charset: 0 },
			{ name: "Times", charset: 77 }
		])
		const runs = (end: number) => [
			{ start: 0, end: 3, grpprl: prl6.u16(93, 0) },
			{ start: 3, end, grpprl: prl6.u16(93, 1) }
		]
		const russian = await read({ text: "\xcc\xe8\xf0\xcc\xe8\xf0\r", lid: 0x0419, structures: { sttbfFfn }, runs: runs(7) })
		const mac = await read({ text: "\x8a\x8a\x8a\x8a\r", chse: 256, structures: { sttbfFfn }, runs: runs(5) })

		expect(russian.text).toBe("МирМир\r")
		expect(mac.text).toBe("ääää\r")
	})

	it("reads a fast-saved file's pieces with Word 6 sprms in their Prms", async () => {
		// Two pieces in reverse order; the second carries sprmCFBold as a Prm0 (isprm 85), the first a Prc.
		const second = TEXT_AT
		const first = TEXT_AT + 4
		const clx = [0x01, ...u16(2), ...prl6.u8(86, 1), 0x02, ...u32(4 * 3 + 8 * 2)]
		const pcds = [0, 0, ...u32(first), ...u16(1), 0, 0, ...u32(second), ...u16((1 << 8) | (85 << 1))]

		const model = await read({
			text: "two\rone ",
			flags: 0x0004,
			ccp: { text: 8 },
			structures: { clx: Uint8Array.from([...clx, ...u32(0), ...u32(4), ...u32(8), ...pcds]) }
		})

		expect(model.text).toBe("one two\r")
		expect(model.runs.map(run => [run.start, run.end, run.props.bold, run.props.italic])).toEqual([
			[0, 4, false, true],
			[4, 8, true, false]
		])
	})

	it("takes pages a PlcfBte leaves out from the Fib's first page and count", async () => {
		const model = await read({ text: "Bold\r", runs: [{ start: 0, end: 5, grpprl: prl6.u8(85, 1) }], bteOmitted: true })

		expect(model.runs[0]?.props.bold).toBe(true)
	})
})

describe("Word 6/95 properties", () => {
	it("translates character and paragraph sprms", async () => {
		const model = await read({
			text: "Big\r",
			runs: [{ start: 0, end: 4, grpprl: [...prl6.u8(85, 1), ...prl6.u16(99, 48), ...prl6.u8(98, 6), ...prl6.u8(94, 1)] }],
			paragraphs: [{ end: 4, grpprl: [...prl6.u8(5, 1), ...prl6.u16(17, 720), ...prl6.u16(19, -360), ...prl6.u16(21, 240)] }]
		})
		const run = model.runs[0]?.props
		const para = model.paragraphs[0]?.props

		expect([run?.bold, run?.size, run?.color, run?.underline]).toEqual([true, 48, 0xff0000, 1])
		expect([para?.jc, para?.left, para?.firstLine, para?.before]).toEqual([1, 720, -360, 240])
		expect(model.untypedSprms.size).toBe(0)
	})

	it("reads the STSH with 8-bit names, Word 6 sprms and its default font", async () => {
		const model = await read({
			text: "Head\r",
			paragraphs: [{ end: 5, istd: 1 }],
			structures: {
				stshf: stsh6(
					[
						{ name: "Normal", stk: 1, chpx: prl6.u16(99, 24) },
						{ name: "\xdcberschrift", stk: 1, base: 0, papx: prl6.u8(5, 2), chpx: prl6.u8(85, 1) }
					],
					1
				)
			}
		})

		expect(model.styles.styles.map(style => style?.name)).toEqual(["Normal", "Überschrift"])
		expect(model.styles.fonts).toEqual({ ascii: 1, eastAsia: 1, other: 1, bi: 0 })
		expect([model.paragraphs[0]?.props.jc, model.runs[0]?.props.bold, model.runs[0]?.props.size]).toEqual([2, true, 24])
	})

	it("reads the section's page setup and its headers by sprmSGprfIhdt", async () => {
		const text = "Body\rHead\rFoot\r"
		const model = await read({
			text,
			ccp: { text: 5, hdd: 10 },
			sepx: [...prl6.u16(164, 16838), ...prl6.u16(165, 11906), ...prl6.u8(162, 2), ...prl6.u8(153, 0x02 | 0x08)],
			paragraphs: [{ end: 5 }, { end: 10 }, { end: 15 }],
			// No note separators (Dop.grpfIhdt 0): the odd header and the odd footer are the first two stories.
			structures: { plcfHdd: plc([0, 5, 10, 10]), dop: new Uint8Array(84) }
		})
		const headers = model.sections[0]?.headers

		expect([model.sections[0]?.props.pageWidth, model.sections[0]?.props.pageHeight, model.sections[0]?.props.landscape]).toEqual([
			16838,
			11906,
			true
		])
		expect([headers?.oddHeader, headers?.oddFooter, headers?.evenHeader]).toEqual([
			{ kind: "headers", start: 5, end: 10 },
			{ kind: "headers", start: 10, end: 15 },
			undefined
		])
	})

	it("reads a table row with its Word 6 cell borders", async () => {
		// sprmTDefTable: cb (one more than the rest), itcMac, rgdxaCenter, then 10-byte TCs with 16-bit Brcs.
		const single = 1 | (1 << 3)
		const tc = [...u16(0), ...u16(single), ...u16(single), ...u16(single), ...u16(single)]
		const defTable = [190, ...u16(1 + 6 + 20 + 1), 2, ...u16(0), ...u16(1440), ...u16(2880), ...tc, ...tc]
		const cell = prl6.u8(24, 1)
		const model = await read({
			text: "A\x07B\x07\x07",
			paragraphs: [
				{ end: 2, grpprl: cell },
				{ end: 4, grpprl: cell },
				{ end: 5, grpprl: [...cell, ...prl6.u8(25, 1), ...defTable, 191, 4, 0x09, 4, 0, 20, 0, ...prl6.u16(189, 300)] }
			]
		})
		const table = model.blocks.get("main")?.[0] as DocTable | undefined
		const row = model.paragraphs[2]?.row

		expect(table?.rows[0]?.cells).toHaveLength(2)
		expect(row?.cells.map(cellProps => [cellProps.left, cellProps.right])).toEqual([
			[0, 1440],
			[1440, 2880]
		])
		expect(row?.cells[0]?.borderTop).toMatchObject({ width: 6, type: 1 })
		expect(row?.cells.map(cellProps => cellProps.shading)).toEqual([
			{ fore: 0x000080, back: "auto", pattern: 1 },
			{ fore: "auto", back: "auto", pattern: 5 }
		])
		expect(row?.height).toBe(300)
	})

	it("reads comments with 8-bit initials and authors", async () => {
		const atrd = [3, ..."ABC".split("").map(char => char.charCodeAt(0)), 0, 0, 0, 0, 0, 0, ...u16(0), ...u16(0), ...u16(0), ...u32(0)]

		const model = await read({
			text: "Hi\x05\rNote\r",
			ccp: { text: 4, atn: 5 },
			paragraphs: [{ end: 4 }, { end: 9 }],
			structures: {
				plcfandRef: plc([2, 4], [atrd]),
				plcfandTxt: plc([0, 5, 6]),
				grpXstAtnOwners: Uint8Array.from([5, ..."Alice".split("").map(char => char.charCodeAt(0))])
			}
		})

		expect(model.comments).toEqual([
			{
				reference: 2,
				text: { kind: "comments", start: 4, end: 9 },
				author: "Alice",
				initials: "ABC",
				date: undefined,
				rangeStart: undefined,
				rangeEnd: undefined
			}
		])
	})

	it("reads bookmark names from a Word 6 STTB", async () => {
		const model = await read({
			text: "Mark\r",
			structures: {
				sttbfBkmk: Uint8Array.from([...u16(2 + 1 + 4), 4, ..."here".split("").map(char => char.charCodeAt(0))]),
				plcfBkf: plc([0, 5], [[...u16(0), ...u16(0)]]),
				plcfBkl: plc([4, 5])
			}
		})

		expect(model.bookmarks).toEqual([{ name: "here", start: 0, end: 4, column: undefined }])
	})
})

describe("Word 6/95 translation", () => {
	it("keeps every operand that carries over unchanged at its Word 97 size", () => {
		for (const [sprm, target] of WORD6_SPRMS) {
			const variable = target >> 13 === 6
			const operand = variable
				? [3, 1, 2, 3]
				: Array.from({ length: operandLength(new Uint8Array(8), 0, 8, target) }, (_, k) => k + 1)
			const prls = readPrls(translateGrpprl(Uint8Array.from([sprm, ...operand]), 0, operand.length + 1), 0, Infinity)

			expect(prls.map(entry => [entry.sprm, [...entry.operand]])).toEqual([[target, operand]])
		}
	})

	it("converts borders, fonts and symbols to their Word 97 forms", () => {
		const prls = readPrls(
			translateGrpprl(Uint8Array.from([...prl6.u16(38, 2 | (1 << 3) | (6 << 6)), ...prl6.u16(93, 3), 74, 3, ...u16(2), 0xb7]), 0, 13),
			0,
			Infinity
		)

		expect(prls.map(entry => [entry.sprm.toString(16), [...entry.operand]])).toEqual([
			["6424", [12, 1, 6, 0]],
			["4a4f", [3, 0]],
			["4a50", [3, 0]],
			["4a51", [3, 0]],
			["6a09", [2, 0, 0xb7, 0xf0]]
		])
	})

	it("converts cell shading without the spare byte after it", () => {
		const prls = readPrls(translateGrpprl(Uint8Array.from([191, 4, 0x29, 4, 0, 20, 0, ...prl6.u16(189, 300)]), 0, 10), 0, Infinity)

		expect(prls.map(entry => [entry.sprm, [...entry.operand]])).toEqual([
			[0xd609, [4, 0x29, 4, 0, 20]],
			[0x9407, u16(300)]
		])
	})

	it("ends at a truncated sprm and keeps what precedes it", () => {
		expect(readPrls(translateGrpprl(Uint8Array.from([85, 1, 99, 24]), 0, 4), 0, Infinity).map(entry => entry.sprm)).toEqual([0x0835])
	})
})

describe("Word 6/95 autonumbering", () => {
	it("numbers consecutive numbered paragraphs as one list and restarts after an unnumbered one", async () => {
		const numbered = [...prl6.u8(13, 10), ...anld6({ after: "." })]
		const model = await read({
			text: "a\rb\rplain\rc\r",
			paragraphs: [{ end: 2, grpprl: numbered }, { end: 4, grpprl: numbered }, { end: 10 }, { end: 12, grpprl: numbered }]
		})

		expect(docText(model)).toBe("1. a\n2. b\nplain\n1. c\n")
		expect(model.lists.instances).toHaveLength(2)
		expect(model.paragraphs.map(paragraph => paragraph.props.ilfo)).toEqual([1, 1, 0, 2])
	})

	it("shows a symbol-font bullet", async () => {
		const model = await read({
			text: "item\r",
			structures: {
				sttbfFfn: fonts6([
					{ name: "Times New Roman", charset: 0 },
					{ name: "Symbol", charset: 2 }
				])
			},
			paragraphs: [{ end: 5, grpprl: [...prl6.u8(13, 11), ...anld6({ before: "\xb7", ftc: 1 })] }]
		})

		expect(model.paragraphs[0]?.list?.bullet).toBe(0xf0b7)
		expect(model.lists.lists[0]?.levels[0]?.nfc).toBe(0x17)
	})

	it("numbers outline levels from the section's OLST, upper levels included", async () => {
		// OLST: nine ANLVs (level 1 starts at 4; level 2 shows level 1 too), four flag bytes, 64 characters.
		const anlv = (start: number, prev: boolean): number[] => [
			0,
			0,
			0,
			prev ? 0x04 : 0,
			0,
			0,
			...u16(0xffff),
			...u16(0),
			...u16(start),
			0,
			0,
			0,
			0
		]
		const olst = [
			133,
			212,
			...anlv(4, false),
			...anlv(1, true),
			...Array.from({ length: 7 }, () => anlv(1, false)).flat(),
			0,
			0,
			0,
			0,
			...new Array<number>(64).fill(0)
		]
		const level2 = [...prl6.u8(13, 2), ...anld6({ before: ".", prev: true })]
		const model = await read({
			text: "x\ry\r",
			sepx: olst,
			paragraphs: [
				{ end: 2, grpprl: level2 },
				{ end: 4, grpprl: level2 }
			]
		})

		expect(docText(model)).toBe("4.1 x\n4.2 y\n")
	})
})

describe("Word 6/95 pictures", () => {
	it("converts a PICF metafile in the WordDocument stream", async () => {
		const wmf = Uint8Array.from({ length: 24 }, (_, k) => k + 1)
		// PICF: lcb, cbHeader 0x3A, METAFILEPICT (mm 8), rcWinMF, dxaGoal, dyaGoal, mx, my, crop, flags, four Brcs, origin.
		const picf = Uint8Array.from([
			...u32(0x3a + wmf.length),
			...u16(0x3a),
			...u16(8),
			...u16(0),
			...u16(0),
			...u16(0),
			...new Array<number>(14).fill(0),
			...u16(1440),
			...u16(720),
			...u16(1000),
			...u16(1000),
			...new Array<number>(8 + 2 + 8 + 4).fill(0),
			...wmf
		])
		const result = await convertDocToDocx(
			bytesSource(
				await buildWord6({
					text: "\x01\r",
					data: picf,
					runs: [{ start: 0, end: 2, grpprl: [...prl6.u8(117, 1), ...prl6.sized(68, u32(DATA_AT))] }]
				})
			)
		)

		expect(result.parts.get("word/media/image1.wmf")).toEqual(wmf)
	})
})

const CORPUS = join(CORPUS_DIR, "doc")

describe.skipIf(!existsSync(join(CORPUS, "poi__Bug60942b.doc")))("Word 6/95 corpus files", () => {
	const text = async (name: string): Promise<string> =>
		docText(await readDoc(bytesSource(new Uint8Array(readFileSync(join(CORPUS, name))))))
			.replace(/\s+/gu, " ")
			.trim()

	it("reads Cyrillic text in a font with a Russian character set", async () => {
		expect(await text("poi__Bug60942b.doc")).toBe("Четыре балла и семь лет")
	})

	it("numbers paragraphs and outline levels as LibreOffice does", async () => {
		expect(await text("lo__tdf150197_anlv2ListFormat.doc")).toBe(
			"Test for tested outline numbers. 1. This is 1 2. This is 2. 4.1 This is 2.1 4.2 This is 2.2 4.3 This is 2.3 1. This is 3 2. This is 4 4.4 This is 4.1 4.5 This is 4.2 End of Doc."
		)
	})

	it("reads cp1252 quotes of a Word 6 letter", async () => {
		expect(await text("poi__57843.doc")).toContain("have used the “voting machines” in each of those places.")
	})
})
