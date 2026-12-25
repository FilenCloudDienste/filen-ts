import { unzipSync } from "fflate"
import { describe, expect, it } from "vitest"
import { BiffCursor, type BiffRecord, biffRecords } from "../core/xls/biff"
import { decompileFormula, type FormulaNames } from "../core/xls/formula"
import { SheetLossyReport, type SheetLossyFeature } from "../core/ods/convert/report"
import { XlsReadError, xlsToXlsx } from "../core/xls/index"
import { readSheet, XlsReadState } from "../core/xls/sheet"
import { readGlobals } from "../core/xls/workbook"
import { XlsxReadError } from "../core/xlsx/read/errors"
import { inThreadSheetHost } from "../dom/sheet/host"
import { xlsFile, xlsLabel, xlsNumber, xlsRecord, xlsWorkbookStream, type XlsSheetSpec } from "./encryption/xls"
import { axisEntryAt } from "../core/sheet/axisRuns"
import { AxisFlag, type SheetAxisLayout } from "../core/sheet/protocol"
import { IMMEDIATE, changeOf, firstTile, openFixture, savedBytes, tileEntry } from "./sheetSessionFixtures"

// Excel 97–2003 workbooks ([MS-XLS] BIFF8) read into an .xlsx: formulas from their parsed tokens, cell formats,
// sizes, names, notes, hyperlinks and view settings, built record by record.

function u16(value: number): number[] {
	return [value & 0xff, (value >>> 8) & 0xff]
}

function u32(value: number): number[] {
	return [...u16(value & 0xffff), ...u16(value >>> 16)]
}

function f64(value: number): number[] {
	const bytes = new Uint8Array(8)

	new DataView(bytes.buffer).setFloat64(0, value, true)

	return [...bytes]
}

function latin(text: string): number[] {
	return Array.from(text, c => c.charCodeAt(0))
}

function record(id: number, bytes: readonly number[]): Uint8Array {
	return xlsRecord(id, Uint8Array.from(bytes))
}

function font(name: string, options: { readonly height?: number; readonly bold?: boolean; readonly color?: number } = {}): Uint8Array {
	return record(0x0031, [
		...u16(options.height ?? 200),
		...u16(0),
		...u16(options.color ?? 0x7fff),
		...u16(options.bold === true ? 700 : 400),
		...u16(0),
		0,
		2,
		0,
		0,
		name.length,
		0,
		...latin(name)
	])
}

// An XF: font, number format, horizontal alignment, wrap, a thin bottom border and a solid fill of icv `fill`.
function xf(options: {
	readonly font?: number
	readonly format?: number
	readonly align?: number
	readonly fill?: number
	readonly style?: boolean
}): Uint8Array {
	const bottom = options.fill === undefined ? 0 : 1
	const pattern = options.fill === undefined ? 0 : 1

	return record(0x00e0, [
		...u16(options.font ?? 0),
		...u16(options.format ?? 0),
		...u16(options.style === true ? 0xfff5 : 0x0001),
		(options.align ?? 0) | 0x20,
		0,
		0,
		0,
		...u32(bottom << 12),
		...u32((8 << 7) | (pattern << 26)),
		...u16((options.fill ?? 64) | (65 << 7))
	])
}

function format(id: number, code: string): Uint8Array {
	return record(0x041e, [...u16(id), ...u16(code.length), 0, ...latin(code)])
}

function formula(row: number, col: number, value: number, tokens: readonly number[], xfIndex = 0): Uint8Array {
	return record(0x0006, [
		...u16(row),
		...u16(col),
		...u16(xfIndex),
		...f64(value),
		...u16(0),
		...u32(0),
		...u16(tokens.length),
		...tokens
	])
}

// A formula whose cached result is a string, in the STRING record after it.
function stringFormula(row: number, col: number, tokens: readonly number[], result: string): Uint8Array[] {
	return [
		record(0x0006, [
			...u16(row),
			...u16(col),
			...u16(0),
			0,
			0,
			0,
			0,
			0,
			0,
			0xff,
			0xff,
			...u16(0),
			...u32(0),
			...u16(tokens.length),
			...tokens
		]),
		record(0x0207, [...u16(result.length), 0, ...latin(result)])
	]
}

// PtgRef / PtgArea with relative rows and columns.
const ref = (row: number, col: number): number[] => [0x24, ...u16(row), ...u16(col | 0xc000)]
const area = (r1: number, c1: number, r2: number, c2: number): number[] => [
	0x25,
	...u16(r1),
	...u16(r2),
	...u16(c1 | 0xc000),
	...u16(c2 | 0xc000)
]
const int = (value: number): number[] => [0x1e, ...u16(value)]
const SUM_VAR = (argc: number): number[] => [0x42, argc, ...u16(4)]

const NO_NAMES: FormulaNames = { sheet: () => undefined, name: () => undefined, externName: () => undefined }

function parts(xlsx: Uint8Array): Record<string, string> {
	const files = unzipSync(xlsx)
	const out: Record<string, string> = {}

	for (const [name, bytes] of Object.entries(files)) out[name] = new TextDecoder().decode(bytes)

	return out
}

describe("a BIFF8 cursor across Continue records", () => {
	// `count` strings of ten narrow characters, a Continue record (its flag byte first) every `every` bytes.
	function joined(count: number, every: number): { data: Uint8Array; breaks: number[]; strings: string[]; starts: number[] } {
		const bytes: number[] = []
		const breaks: number[] = []
		const strings: string[] = []
		const starts: number[] = []

		for (let k = 0; k < count; k++) {
			const text = String.fromCharCode(97 + (k % 26)).repeat(9) + String(k % 10)

			strings.push(text)
			starts.push(bytes.length)

			for (const char of text) {
				if (bytes.length > 0 && bytes.length % every === 0) {
					breaks.push(bytes.length)
					bytes.push(0)
				}

				bytes.push(char.charCodeAt(0))
			}
		}

		return { data: Uint8Array.from(bytes), breaks, strings, starts }
	}

	it("reads every string across the breaks, scanning the break list once as it moves forward", () => {
		const { data, breaks, strings } = joined(5000, 64)
		let reads = 0
		const counted = new Proxy(breaks, {
			get(target, key, receiver) {
				if (typeof key === "string" && /^\d+$/.test(key)) reads++

				return Reflect.get(target, key, receiver) as unknown
			}
		})
		const cursor = new BiffCursor({ data, breaks: counted })

		expect(strings.map(() => cursor.chars(10, false))).toEqual(strings)
		expect(cursor.left).toBe(0)
		// Linear in strings and breaks, where a rescan from the first break per string is quadratic.
		expect(reads).toBeLessThan(4 * (strings.length + breaks.length))
	})

	it("finds its place again when moved back before a break it passed", () => {
		const { data, breaks, strings, starts } = joined(200, 64)
		const cursor = new BiffCursor({ data, breaks })

		for (let k = 0; k < 150; k++) cursor.chars(10, false)

		cursor.at = starts[20] ?? 0
		expect(cursor.chars(10, false)).toBe(strings[20])
		cursor.at = 0
		expect(strings.map(() => cursor.chars(10, false))).toEqual(strings)
	})
})

describe("BIFF8 formula tokens", () => {
	it("writes operators with the parentheses their precedence needs and the ones the formula has", () => {
		// (1+2)*3 written without PtgParen, as tools other than Excel do.
		const tokens = Uint8Array.from([...int(1), ...int(2), 0x03, ...int(3), 0x05])

		expect(decompileFormula(tokens, new Uint8Array(0), NO_NAMES)).toBe("(1+2)*3")
		// 1-(2-3): the right operand of a left-associative operator.
		expect(decompileFormula(Uint8Array.from([...int(1), ...int(2), ...int(3), 0x04, 0x04]), new Uint8Array(0), NO_NAMES)).toBe(
			"1-(2-3)"
		)
		// -2^2 binds the negation first, as Excel does.
		expect(decompileFormula(Uint8Array.from([...int(2), 0x13, ...int(2), 0x07]), new Uint8Array(0), NO_NAMES)).toBe("-2^2")
		// An explicit parenthesis is kept.
		expect(decompileFormula(Uint8Array.from([...int(1), 0x15, 0x14]), new Uint8Array(0), NO_NAMES)).toBe("(1)%")
	})

	it("calls fixed and variable functions, SUM through tAttrSum, and skips tAttr jumps", () => {
		// IF(A1>0,"yes",ROUND(B1,2)) as Excel writes it, with tAttrIf and tAttrGoto.
		const tokens = Uint8Array.from([
			...ref(0, 0),
			...int(0),
			0x0d,
			0x19,
			0x02,
			...u16(9),
			0x17,
			3,
			0,
			...latin("yes"),
			0x19,
			0x08,
			...u16(12),
			...ref(0, 1),
			...int(2),
			0x41,
			...u16(27),
			0x19,
			0x08,
			...u16(3),
			0x42,
			3,
			...u16(1)
		])

		expect(decompileFormula(tokens, new Uint8Array(0), NO_NAMES)).toBe('IF(A1>0,"yes",ROUND(B1,2))')
		expect(decompileFormula(Uint8Array.from([...area(0, 0, 9, 0), 0x19, 0x10, 0, 0]), new Uint8Array(0), NO_NAMES)).toBe("SUM(A1:A10)")
	})

	it("reads whole columns and rows, absolute references and array constants", () => {
		const wholeColumn = Uint8Array.from([0x25, ...u16(0), ...u16(0xffff), ...u16(2), ...u16(3)])
		const wholeRow = Uint8Array.from([0x25, ...u16(4), ...u16(4), ...u16(0x4000), ...u16(0x40ff)])

		expect(decompileFormula(wholeColumn, new Uint8Array(0), NO_NAMES)).toBe("$C:$D")
		expect(decompileFormula(wholeRow, new Uint8Array(0), NO_NAMES)).toBe("$5:$5")

		// {1,"a";TRUE,#N/A}: PtgArray, its values in the extra data.
		const extra = Uint8Array.from([
			1,
			...u16(1),
			0x01,
			...f64(1),
			0x02,
			...u16(1),
			0,
			...latin("a"),
			0x04,
			1,
			0,
			0,
			0,
			0,
			0,
			0,
			0,
			0x10,
			0x2a,
			0,
			0,
			0,
			0,
			0,
			0,
			0
		])

		expect(decompileFormula(Uint8Array.from([0x60, 0, 0, 0, 0, 0, 0, 0]), extra, NO_NAMES)).toBe('{1,"a";TRUE,#N/A}')
	})

	it("resolves a shared formula's relative references against its cell, and gives up on what it cannot say", () => {
		// PtgRefN one column left, same row.
		const left = Uint8Array.from([0x2c, ...u16(0), ...u16(0xff | 0xc000)])

		expect(decompileFormula(left, new Uint8Array(0), NO_NAMES, { row: 4, col: 3 })).toBe("C5")
		// A reference into another workbook (an XTI the names do not know) and a macro command (fCeFunc).
		expect(decompileFormula(Uint8Array.from([0x3a, ...u16(3), ...u16(0), ...u16(0)]), new Uint8Array(0), NO_NAMES)).toBeUndefined()
		expect(decompileFormula(Uint8Array.from([0x42, 0, ...u16(0x8001)]), new Uint8Array(0), NO_NAMES)).toBeUndefined()
	})

	it("fills a shared formula's 3-D references down from its first cell, and reads a plain formula's as they stand", () => {
		const other: FormulaNames = { ...NO_NAMES, sheet: ixti => (ixti === 0 ? "Other!" : undefined) }
		// PtgRef3d: one row down, same column (both relative); PtgArea3d: rows 0 to +2 relative, columns $A to $B.
		const down = Uint8Array.from([0x3a, ...u16(0), ...u16(1), ...u16(0xc000)])
		const block = Uint8Array.from([0x3b, ...u16(0), ...u16(0), ...u16(2), ...u16(0x8000), ...u16(0x8001)])

		expect(decompileFormula(down, new Uint8Array(0), other, { row: 4, col: 2 })).toBe("Other!C6")
		expect(decompileFormula(block, new Uint8Array(0), other, { row: 4, col: 2 })).toBe("Other!$A5:$B7")
		// Past the last row, an offset wraps around the grid, as a PtgRefN's does.
		expect(
			decompileFormula(Uint8Array.from([0x3a, ...u16(0), ...u16(0xffff), ...u16(0xc000)]), new Uint8Array(0), other, {
				row: 0,
				col: 0
			})
		).toBe("Other!A65536")
		// A cell's own formula: a RgceLoc, the row and column themselves.
		expect(decompileFormula(down, new Uint8Array(0), other)).toBe("Other!A2")
		expect(decompileFormula(block, new Uint8Array(0), other)).toBe("Other!$A1:$B3")
	})
})

// A workbook with styles, names, formulas, sizes, a note, a hyperlink and a frozen pane on "Data", and "Other".
async function richWorkbook(): Promise<Uint8Array> {
	const globals = [
		...["Arial", "Arial", "Arial", "Arial"].map(name => font(name)),
		font("Verdana", { height: 280, bold: true, color: 10 }),
		format(164, "0.000"),
		// 15 style XFs, then the cell XFs: 15 default, 16 bold red fill, 17 date, 18 a locale built-in date (56).
		...Array.from({ length: 15 }, () => xf({ style: true })),
		xf({}),
		xf({ font: 5, format: 164, align: 2, fill: 13 }),
		xf({ format: 14 }),
		xf({ format: 56 }),
		record(0x00fc, [
			...u32(3),
			...u32(3),
			...u16(4),
			0,
			...latin("Item"),
			...u16(4),
			0x08,
			...u16(1),
			...latin("Bold"),
			...u16(2),
			...u16(5),
			...u16(4),
			0,
			...latin("Note")
		]),
		record(0x01ae, [...u16(2), 0x01, 0x04]),
		record(0x0017, [...u16(2), ...u16(0), ...u16(1), ...u16(1), ...u16(0), ...u16(0), ...u16(0)]),
		// NAME "Total" = Other!$A$1:$A$3, for the workbook.
		record(0x0018, [
			...u16(0),
			0,
			5,
			...u16(11),
			...u16(0),
			...u16(0),
			0,
			0,
			0,
			0,
			0,
			...latin("Total"),
			0x3b,
			...u16(0),
			...u16(0),
			...u16(2),
			...u16(0),
			...u16(0)
		]),
		// NAME _FilterDatabase (built-in 0x0D), hidden, local to Data.
		record(0x0018, [
			...u16(0x21),
			0,
			1,
			...u16(11),
			...u16(0),
			...u16(1),
			0,
			0,
			0,
			0,
			0,
			0x0d,
			0x3b,
			...u16(1),
			...u16(0),
			...u16(3),
			...u16(0),
			...u16(1)
		])
	]
	const txo = xlsRecord(0x01b6, Uint8Array.from([...u16(0x0212), ...u16(0), 0, 0, 0, 0, 0, 0, ...u16(10), ...u16(16), 0, 0, 0, 0]))
	const data = [
		record(0x0055, u16(9)),
		record(0x0225, [...u16(0), ...u16(300)]),
		record(0x007d, [...u16(0), ...u16(0), ...u16(20 * 256), ...u16(0), ...u16(0x0002), ...u16(0)]),
		record(0x0208, [...u16(0), ...u16(0), ...u16(3), ...u16(600), ...u16(0), ...u16(0), ...u16(0x01c0), ...u16(15)]),
		record(0x00fd, [...u16(0), ...u16(0), ...u16(16), ...u32(0)]),
		record(0x00fd, [...u16(0), ...u16(1), ...u16(15), ...u32(1)]),
		record(0x00fd, [...u16(0), ...u16(2), ...u16(15), ...u32(2)]),
		xlsNumber(1, 0, 4),
		xlsNumber(2, 0, 6),
		record(0x0203, [...u16(1), ...u16(1), ...u16(17), ...f64(45658)]),
		record(0x0203, [...u16(1), ...u16(2), ...u16(18), ...f64(45658)]),
		formula(3, 0, 20, [...area(1, 0, 2, 0), ...SUM_VAR(1), ...int(2), 0x05]),
		formula(3, 1, 9, [0x23, ...u32(1)]),
		formula(3, 2, 1, [0x3a, ...u16(0), ...u16(0), ...u16(0x8000 | 0x4000)]),
		...stringFormula(3, 3, [0x17, 2, 0, ...latin("hi")], "hi"),
		// A shared formula over E2:E4 (each cell its row's A), its record after the first cell that uses it.
		formula(1, 4, 4, [0x01, ...u16(1), ...u16(4)]),
		record(0x04bc, [...u16(1), ...u16(3), 4, 4, 0, 3, ...u16(5), 0x2c, ...u16(0), ...u16(0xfc | 0xc000)]),
		formula(2, 4, 6, [0x01, ...u16(1), ...u16(4)]),
		formula(3, 4, 20, [0x01, ...u16(1), ...u16(4)]),
		record(0x00e5, [...u16(1), ...u16(5), ...u16(5), ...u16(0), ...u16(2)]),
		// A note on A1: its OBJ (ot 0x19, id 1), TXO with its text and runs in Continue records, NOTE.
		record(0x005d, [...u16(0x15), ...u16(0x12), ...u16(0x19), ...u16(1), ...new Array<number>(14).fill(0), ...u16(0), ...u16(0)]),
		txo,
		record(0x003c, [0, ...latin("Check this")]),
		record(0x003c, new Array<number>(16).fill(0)),
		record(0x001c, [...u16(0), ...u16(0), ...u16(0), ...u16(1), ...u16(3), 0, ...latin("Ann"), 0]),
		// A URL hyperlink on B1.
		record(0x01b8, [
			...u16(0),
			...u16(0),
			...u16(1),
			...u16(1),
			...new Array<number>(16).fill(0),
			...u32(2),
			...u32(0x03),
			0xe0,
			0xc9,
			0xea,
			0x79,
			0xf9,
			0xba,
			0xce,
			0x11,
			0x8c,
			0x82,
			0x00,
			0xaa,
			0x00,
			0x4b,
			0xa9,
			0x0b,
			...u32(("https://example.com/".length + 1) * 2),
			...Array.from("https://example.com/\0", c => u16(c.charCodeAt(0))).flat()
		]),
		record(0x009d, u16(4)),
		// WINDOW2 (frozen, selected) and a pane frozen below row 1.
		record(0x023e, [...u16(0x02be), ...u16(0), ...u16(0), ...u16(64), ...u16(0), ...u16(0), ...u16(0), ...u32(0)]),
		record(0x0041, [...u16(0), ...u16(1), ...u16(1), ...u16(0), 2, 0]),
		record(0x0012, u16(1)),
		record(0x0013, u16(0xcc3d))
	]
	const other = [xlsNumber(0, 0, 1), xlsNumber(1, 0, 2), xlsNumber(2, 0, 3), xlsLabel(3, 0, "plain")]

	return xlsFile(
		xlsWorkbookStream(
			[
				{ name: "Data", records: data },
				{ name: "Other", records: other }
			],
			undefined,
			globals
		)
	)
}

describe("an .xls read into an .xlsx", () => {
	it("keeps formulas, shared formulas, names and string results", async () => {
		const xlsx = parts((await xlsToXlsx(await richWorkbook())).xlsx)
		const sheet = xlsx["xl/worksheets/sheet1.xml"] ?? ""

		expect(sheet).toContain('<c r="A4"><f>SUM(A2:A3)*2</f><v>20</v></c>')
		expect(sheet).toContain("<f>Total</f>")
		expect(sheet).toContain("<f>Other!A1</f>")
		expect(sheet).toContain('<c r="D4" t="str"><f>"hi"</f><v>hi</v></c>')
		expect(sheet).toContain('<c r="E2"><f t="shared" ref="E2:E4" si="0">A2</f><v>4</v></c>')
		expect(sheet).toContain('<c r="E3"><f t="shared" si="0"/><v>6</v></c>')
		expect(sheet).toContain('<c r="E4"><f t="shared" si="0"/><v>20</v></c>')
		expect(xlsx["xl/workbook.xml"]).toContain('<definedName name="Total">Other!$A$1:$A$3</definedName>')
		expect(xlsx["xl/workbook.xml"]).toContain(
			'<definedName name="_xlnm._FilterDatabase" localSheetId="0" hidden="1">Data!$A$1:$B$4</definedName>'
		)
	})

	it("keeps number formats, fonts, fills, borders, alignment, sizes, merges, view and protection", async () => {
		const xlsx = parts((await xlsToXlsx(await richWorkbook())).xlsx)
		const styles = xlsx["xl/styles.xml"] ?? ""
		const sheet = xlsx["xl/worksheets/sheet1.xml"] ?? ""

		expect(styles).toContain('<numFmt numFmtId="164" formatCode="0.000"/>')
		expect(styles).toContain('<font><b/><sz val="14"/><color rgb="FFFF0000"/><name val="Verdana"/><family val="2"/></font>')
		expect(styles).toContain('<fill><patternFill patternType="solid"><fgColor rgb="FFFFFF00"/></patternFill></fill>')
		expect(styles).toMatch(/<xf numFmtId="164" fontId="4" fillId="2" borderId="1"[^>]*><alignment horizontal="center"\/><\/xf>/)
		expect(styles).toContain('<bottom style="thin"><color rgb="FF000000"/></bottom>')
		// The date format keeps its id; so does an East Asian locale's built-in one, which no FORMAT record defines.
		expect(styles).toMatch(/<xf numFmtId="14" fontId="0"/)
		expect(styles).toMatch(/<xf numFmtId="56" fontId="0"/)
		expect(sheet).toContain('<sheetFormatPr baseColWidth="9" defaultRowHeight="15"/>')
		expect(sheet).toContain('<col min="1" max="1" width="20" customWidth="1"/>')
		expect(sheet).toContain('<row r="1" s="15" customFormat="1" ht="30" customHeight="1">')
		expect(sheet).toContain('<mergeCell ref="A6:C6"/>')
		expect(sheet).toContain('<pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/>')
		expect(sheet).toContain('tabSelected="1"')
		expect(sheet).toContain('<sheetProtection password="CC3D" sheet="1"/>')
		expect(sheet).toContain('<autoFilter ref="A1:B4"/>')
	})

	it("keeps a split window: a PANE without WINDOW2's frozen flag, its position in twips", async () => {
		const window2 = (flags: number): Uint8Array =>
			record(0x023e, [...u16(flags), ...u16(0), ...u16(0), ...u16(64), ...u16(0), ...u16(0), ...u16(0), ...u32(0)])
		const sheetOf = async (records: Uint8Array[]): Promise<string> =>
			parts((await xlsToXlsx(await xlsFile(xlsWorkbookStream([{ name: "S", records }])))).xlsx)["xl/worksheets/sheet1.xml"] ?? ""
		// Split 1500 twips across and 3000 down, the bottom-right pane from C31.
		const both = await sheetOf([
			xlsNumber(0, 0, 1),
			window2(0x02b6),
			record(0x0041, [...u16(1500), ...u16(3000), ...u16(30), ...u16(2), 0, 0])
		])

		expect(both).toContain('<pane xSplit="1500" ySplit="3000" topLeftCell="C31" activePane="bottomRight" state="split"/>')
		expect(both).not.toContain('state="frozen"')

		// Rows only: no xSplit, the bottom-left pane active.
		const rows = await sheetOf([
			xlsNumber(0, 0, 1),
			window2(0x02b6),
			record(0x0041, [...u16(0), ...u16(450), ...u16(9), ...u16(0), 2, 0])
		])

		expect(rows).toContain('<pane ySplit="450" topLeftCell="A10" activePane="bottomLeft" state="split"/>')

		// No position: no pane at all.
		const none = await sheetOf([
			xlsNumber(0, 0, 1),
			window2(0x02b6),
			record(0x0041, [...u16(0), ...u16(0), ...u16(0), ...u16(0), 3, 0])
		])

		expect(none).not.toContain("<pane")
	})

	it("keeps a note with its author, a hyperlink and rich text", async () => {
		const xlsx = parts((await xlsToXlsx(await richWorkbook())).xlsx)

		expect(xlsx["xl/comments1.xml"]).toContain("<authors><author>Ann</author></authors>")
		expect(xlsx["xl/comments1.xml"]).toContain('<comment ref="A1" authorId="0"><text><r><t>Check this</t></r></text></comment>')
		expect(xlsx["xl/drawings/vmlDrawing1.vml"]).toContain("<x:Row>0</x:Row>")
		expect(xlsx["xl/worksheets/sheet1.xml"]).toMatch(/<hyperlink ref="B1" r:id="rId1"\/>/)
		expect(xlsx["xl/worksheets/_rels/sheet1.xml.rels"]).toContain('Target="https://example.com/" TargetMode="External"')
		// "Bold": its first two characters plain, the rest in font 5 (the fifth FONT record, as BIFF skips index 4).
		expect(xlsx["xl/sharedStrings.xml"]).toContain('<si><r><t>Bo</t></r><r><rPr><b/><sz val="14"/>')
	})

	it("opens view-only through the legacy opener, its formulas and formats in place", async () => {
		const host = inThreadSheetHost({ legacy: file => xlsToXlsx(file) })
		const result = await host.open(await richWorkbook(), { kind: "xls", slicing: IMMEDIATE }, () => undefined)

		if (result.kind !== "opened") throw new Error(`expected an open, got ${result.kind}`)

		try {
			expect(result.info.writability).toEqual({ state: "viewOnly", reason: "legacyFormat" })
			expect(result.info.sheets.map(sheet => sheet.name)).toEqual(["Data", "Other"])

			const tile = await firstTile(result.session, result.info.sheets[0]?.id ?? 0)

			expect(tileEntry(tile, 3, 0)).toMatchObject({ text: "20", input: "=SUM(A2:A3)*2" })
			expect(tileEntry(tile, 2, 4)?.input).toBe("=A3")
			expect(tileEntry(tile, 1, 1)?.text).toBe("1/1/2025")
			expect(tileEntry(tile, 0, 0)?.text).toBe("Item")
		} finally {
			result.session.close()
		}
	})

	it("writes a package the xlsx session opens", async () => {
		const opened = await openFixture((await xlsToXlsx(await richWorkbook())).xlsx)

		try {
			expect(opened.info.sheets.map(sheet => sheet.name)).toEqual(["Data", "Other"])
		} finally {
			opened.session.close()
		}
	})

	it("lists what the copy leaves out, and a save as .xlsx reports it", async () => {
		const chart = record(0x005d, [...u16(0x15), ...u16(0x12), ...u16(0x05), ...u16(2), ...new Array<number>(14).fill(0)])
		const validation = record(0x01be, new Array<number>(20).fill(0))
		// A formula calling a macro command (fCeFunc), which a cell formula cannot hold.
		const command = formula(0, 1, 0, [0x42, 0, ...u16(0x8001)])
		const file = await xlsFile(xlsWorkbookStream([{ name: "Data", records: [xlsNumber(0, 0, 1), chart, validation, command] }]))
		const { lossy } = await xlsToXlsx(file)

		expect(lossy).toEqual([
			{ kind: "formula", count: 1, sheets: ["Data"], formulas: [] },
			{ kind: "dataValidation", count: 1, sheets: ["Data"] },
			{ kind: "chart", count: 1, sheets: ["Data"] }
		])
		expect((await xlsToXlsx(await richWorkbook())).lossy).toEqual([])

		const host = inThreadSheetHost({ legacy: bytes => xlsToXlsx(bytes) })
		const result = await host.open(file, { kind: "xls", slicing: IMMEDIATE }, () => undefined)

		if (result.kind !== "opened") throw new Error(`expected an open, got ${result.kind}`)

		try {
			const answer = await result.session.query("saveAs.format", { format: "xlsx" })

			expect(answer.ok && answer.lossy.map(feature => feature.kind)).toEqual(["formula", "dataValidation", "chart"])
		} finally {
			result.session.close()
		}
	})

	it("refuses an earlier BIFF version, and a workbook past the cell limit as too large", async () => {
		const one = await xlsFile(xlsWorkbookStream([{ name: "S", records: [xlsNumber(0, 0, 1)] }]))
		const error: unknown = await xlsToXlsx(one, { maxTotalCells: 0 }).catch((thrown: unknown) => thrown)

		expect(error instanceof Error && "code" in error && error.code).toBe("tooLarge")

		// A BOF of BIFF5 (vers 0x0500).
		const old = xlsWorkbookStream([{ name: "S", records: [] }])

		old[4] = 0x00
		old[5] = 0x05

		const thrown: unknown = await xlsToXlsx(await xlsFile(old)).catch((caught: unknown) => caught)

		expect(thrown).toBeInstanceOf(XlsReadError)
		expect(thrown instanceof XlsReadError && thrown.code).toBe("version")
	})
})

// ARRAY (§2.4.4) or TABLE (§2.4.329) after the FORMULA whose PtgExp or PtgTbl names it: RefU, flags, then the rest.
function refU(firstRow: number, lastRow: number, firstCol: number, lastCol: number): number[] {
	return [...u16(firstRow), ...u16(lastRow), firstCol, lastCol]
}

// A cell whose formula is the shared, array or table formula at (`row`, `col`): PtgExp (0x01) or PtgTbl (0x02).
function following(row: number, col: number, value: number, of: { readonly row: number; readonly col: number }, ptg = 0x01): Uint8Array {
	return formula(row, col, value, [ptg, ...u16(of.row), ...u16(of.col)])
}

// The offsets of each record of `stream` with type `id`.
function recordOffsets(stream: Uint8Array, id: number): number[] {
	const out: number[] = []

	for (let at = 0; at + 4 <= stream.length; at += 4 + ((stream[at + 2] ?? 0) | ((stream[at + 3] ?? 0) << 8)))
		if (((stream[at] ?? 0) | ((stream[at + 1] ?? 0) << 8)) === id) out.push(at)

	return out
}

describe("an .xls's array formulas, data tables and what it leaves out", () => {
	it("keeps an array formula on its first cell and the others as values", async () => {
		const tokens = [...area(0, 0, 1, 0), ...int(2), 0x05]
		const records = [
			xlsNumber(0, 0, 1),
			xlsNumber(1, 0, 2),
			following(0, 1, 2, { row: 0, col: 1 }),
			record(0x0221, [...refU(0, 1, 1, 1), ...u16(0), ...u32(0), ...u16(tokens.length), ...tokens]),
			following(1, 1, 4, { row: 0, col: 1 })
		]
		const { xlsx, lossy } = await xlsToXlsx(await xlsFile(xlsWorkbookStream([{ name: "S", records }])))
		const sheet = parts(xlsx)["xl/worksheets/sheet1.xml"] ?? ""

		expect(sheet).toContain('<c r="B1"><f t="array" ref="B1:B2">A1:A2*2</f><v>2</v></c>')
		expect(sheet).toContain('<c r="B2"><v>4</v></c>')
		expect(lossy).toEqual([])
	})

	it("keeps one- and two-input data tables with their input cells", async () => {
		const records = [
			following(2, 2, 0, { row: 2, col: 2 }, 0x02),
			record(0x0236, [...refU(2, 3, 2, 3), ...u16(0x08), ...u16(0), ...u16(0), ...u16(1), ...u16(0)]),
			following(2, 5, 0, { row: 2, col: 5 }, 0x02),
			record(0x0236, [...refU(2, 3, 5, 5), ...u16(0x04), ...u16(0), ...u16(1), ...u16(0), ...u16(0)])
		]
		const sheet = parts((await xlsToXlsx(await xlsFile(xlsWorkbookStream([{ name: "S", records }])))).xlsx)["xl/worksheets/sheet1.xml"]

		expect(sheet).toContain('<f t="dataTable" ref="C3:D4" dt2D="1" r1="A1" r2="A2"/>')
		expect(sheet).toContain('<f t="dataTable" ref="F3:F4" dtr="1" r1="B1"/>')
	})

	it("reads a shared formula whose SHRFMLA follows a cell other than its first", async () => {
		// E2:E4, each cell its row's A; E3 comes first, its PtgExp naming E2.
		const records = [
			following(2, 4, 6, { row: 1, col: 4 }),
			record(0x04bc, [...u16(1), ...u16(3), 4, 4, 0, 3, ...u16(5), 0x2c, ...u16(0), ...u16(0xfc | 0xc000)]),
			following(1, 4, 4, { row: 1, col: 4 }),
			following(3, 4, 20, { row: 1, col: 4 })
		]
		const sheet = parts((await xlsToXlsx(await xlsFile(xlsWorkbookStream([{ name: "S", records }])))).xlsx)["xl/worksheets/sheet1.xml"]

		expect(sheet).toContain('<c r="E2"><f t="shared" ref="E2:E4" si="0">A2</f><v>4</v></c>')
		expect(sheet).toContain('<c r="E3"><f t="shared" si="0"/><v>6</v></c>')
		expect(sheet).toContain('<c r="E4"><f t="shared" si="0"/><v>20</v></c>')
	})

	it("counts a cell whose shared formula is missing, and an array constant with a nil value", async () => {
		const nil = Uint8Array.from([1, ...u16(0), 0x01, ...f64(1), 0x00, 0, 0, 0, 0, 0, 0, 0, 0])

		expect(decompileFormula(Uint8Array.from([0x60, 0, 0, 0, 0, 0, 0, 0]), nil, NO_NAMES)).toBeUndefined()

		const records = [following(0, 0, 7, { row: 5, col: 5 })]
		const { xlsx, lossy } = await xlsToXlsx(await xlsFile(xlsWorkbookStream([{ name: "S", records }])))

		expect(parts(xlsx)["xl/worksheets/sheet1.xml"]).toContain('<c r="A1"><v>7</v></c>')
		expect(lossy).toEqual([{ kind: "formula", count: 1, sheets: ["S"], formulas: [] }])
	})

	it("keeps a hyperlink's display text apart from its target, and a note shown all the time", async () => {
		const display = "Disp\0"
		const url = "https://example.com/\0"
		const records = [
			// hlstmfHasMoniker, hlstmfHasDisplayName, hlstmfMonikerSavedAsStr.
			record(0x01b8, [
				...u16(0),
				...u16(0),
				...u16(0),
				...u16(0),
				...new Array<number>(16).fill(0),
				...u32(2),
				...u32(0x111),
				...u32(display.length),
				...Array.from(display, c => u16(c.charCodeAt(0))).flat(),
				...u32(url.length),
				...Array.from(url, c => u16(c.charCodeAt(0))).flat()
			]),
			record(0x005d, [...u16(0x15), ...u16(0x12), ...u16(0x19), ...u16(1), ...new Array<number>(14).fill(0), ...u16(0), ...u16(0)]),
			xlsRecord(0x01b6, Uint8Array.from([...u16(0x0212), ...u16(0), 0, 0, 0, 0, 0, 0, ...u16(2), ...u16(16), 0, 0, 0, 0])),
			record(0x003c, [0, ...latin("Hi")]),
			record(0x003c, new Array<number>(16).fill(0)),
			// fShow.
			record(0x001c, [...u16(1), ...u16(0), ...u16(0x02), ...u16(1), ...u16(1), 0, ...latin("A"), 0])
		]
		const xlsx = parts((await xlsToXlsx(await xlsFile(xlsWorkbookStream([{ name: "S", records }])))).xlsx)

		expect(xlsx["xl/worksheets/sheet1.xml"]).toContain('<hyperlink ref="A1" r:id="rId1" display="Disp"/>')
		expect(xlsx["xl/worksheets/_rels/sheet1.xml.rels"]).toContain('Target="https://example.com/" TargetMode="External"')
		expect(xlsx["xl/drawings/vmlDrawing1.vml"]).toContain("visibility:visible")
		expect(xlsx["xl/drawings/vmlDrawing1.vml"]).toContain("<x:Visible/>")
	})

	it("keeps an RSTRING's runs and the workbook's protection, and counts AutoFilter criteria", async () => {
		const globals = [
			...["Arial", "Arial", "Arial", "Arial"].map(name => font(name)),
			font("Verdana", { bold: true }),
			record(0x0012, u16(1)),
			record(0x0019, u16(1)),
			record(0x0013, u16(0xcc3d))
		]
		const records = [
			record(0x00d6, [...u16(0), ...u16(0), ...u16(15), ...u16(4), 0, ...latin("Bold"), ...u16(1), ...u16(2), ...u16(5)]),
			record(0x009d, u16(1)),
			record(0x009e, [...u16(0), ...u16(0), ...new Array<number>(20).fill(0)])
		]
		const { xlsx, lossy } = await xlsToXlsx(await xlsFile(xlsWorkbookStream([{ name: "S", records }], undefined, globals)))
		const files = parts(xlsx)

		expect(files["xl/sharedStrings.xml"]).toContain("<si><r><t>Bo</t></r><r><rPr><b/>")
		expect(files["xl/workbook.xml"]).toContain('<workbookProtection workbookPassword="CC3D" lockStructure="1" lockWindows="1"/>')
		expect(lossy).toEqual([{ kind: "filter", count: 1, sheets: ["S"] }])
	})

	it("keeps a negative first page number, written as the schema's unsigned one", async () => {
		// SETUP: paper, scale, iPageStart, fit to 1 by 1, grbit with fPortrait and fUsePage.
		const setup = (first: number): Uint8Array =>
			record(0x00a1, [
				...u16(9),
				...u16(100),
				...u16(first & 0xffff),
				...u16(1),
				...u16(1),
				...u16(0x82),
				...u32(0),
				...f64(0.5),
				...f64(0.5),
				...u16(1)
			])
		const { xlsx } = await xlsToXlsx(
			await xlsFile(
				xlsWorkbookStream([
					{ name: "A", records: [xlsNumber(0, 0, 1), setup(-1)] },
					{ name: "B", records: [xlsNumber(0, 0, 1), setup(7)] }
				])
			)
		)
		const { session } = await openFixture(xlsx)

		expect(parts(xlsx)["xl/worksheets/sheet1.xml"]).toContain('firstPageNumber="4294967295" useFirstPageNumber="1"')
		expect((await session.query("print.settings", { sheet: 0 }))?.setup.firstPageNumber).toBe(-1)
		expect((await session.query("print.settings", { sheet: 1 }))?.setup.firstPageNumber).toBe(7)
	})

	it("leaves a sheet that does not start where its BOUNDSHEET says empty and reads the others", async () => {
		const stream = xlsWorkbookStream([
			{ name: "Good", records: [xlsNumber(0, 0, 1)] },
			{ name: "Bad", records: [xlsNumber(0, 0, 2)] }
		])
		const second = recordOffsets(stream, 0x0085)[1] ?? 0

		stream.set([0xff, 0xff, 0xff, 0x00], second + 4)

		const { xlsx, lossy } = await xlsToXlsx(await xlsFile(stream))
		const files = parts(xlsx)

		expect(files["xl/worksheets/sheet1.xml"]).toContain("<v>1</v>")
		expect(files["xl/worksheets/sheet2.xml"]).toContain("<sheetData></sheetData>")
		expect(lossy).toEqual([{ kind: "other", count: 1, sheets: ["Bad"] }])
	})

	it("skips the Continue records of a record it does not read and joins those of a record it does", () => {
		const continued = (id: number): Uint8Array[] => [record(id, [1, 2, 3, 4]), record(0x003c, new Array<number>(64).fill(0x06))]
		const read = (id: number): BiffRecord[] => [
			...biffRecords(Uint8Array.from([...continued(id), xlsNumber(0, 0, 3)].flatMap(part => [...part])), 0)
		]
		const [skipped, after] = read(0x00ec)

		expect(skipped?.id).toBe(0x00ec)
		expect(skipped?.data.length).toBe(4)
		expect(skipped?.breaks).toEqual([])
		expect(after?.id).toBe(0x0203)

		const [joined, next] = read(0x0204)

		expect(joined?.data.length).toBe(68)
		expect(joined?.breaks).toEqual([4])
		expect(joined?.data[4]).toBe(0x06)
		expect(next?.id).toBe(0x0203)
	})

	it("notes a sheet whose BOUNDSHEET points at another kind of substream and leaves it empty", async () => {
		const stream = xlsWorkbookStream([
			{ name: "Good", records: [xlsNumber(0, 0, 1)] },
			{ name: "Module", records: [xlsNumber(0, 0, 2)], dt: 0x0006 }
		])
		const { xlsx, lossy } = await xlsToXlsx(await xlsFile(stream))
		const files = parts(xlsx)

		expect(files["xl/worksheets/sheet2.xml"]).toContain("<sheetData></sheetData>")
		expect(lossy).toEqual([{ kind: "other", count: 1, sheets: ["Module"] }])
	})

	it("drops a file hyperlink that climbs more parent directories than any path can", async () => {
		const fileLink = (up: number): Uint8Array =>
			record(0x01b8, [
				...u16(0),
				...u16(0),
				...u16(0),
				...u16(0),
				...new Array<number>(16).fill(0),
				...u32(2),
				// hlstmfHasMoniker, hlstmfIsAbsolute clear: a relative file moniker.
				...u32(0x01),
				...[0x03, 0x03, 0, 0, 0, 0, 0, 0, 0xc0, 0, 0, 0, 0, 0, 0, 0x46],
				...u16(up),
				...u32(6),
				...latin("a.xls"),
				0,
				...new Array<number>(24).fill(0),
				...u32(0)
			])
		const { xlsx, lossy } = await xlsToXlsx(await xlsFile(xlsWorkbookStream([{ name: "S", records: [fileLink(2), fileLink(0xffff)] }])))
		const files = parts(xlsx)

		expect(files["xl/worksheets/_rels/sheet1.xml.rels"]).toContain('Target="../../a.xls"')
		expect(files["xl/worksheets/sheet1.xml"]?.match(/<hyperlink /g)?.length).toBe(1)
		expect(lossy).toEqual([{ kind: "other", count: 1, sheets: ["S"] }])
	})
})

// The conversion of a workbook of `sheets`, its parts as text.
async function convert(
	sheets: readonly XlsSheetSpec[],
	globals: readonly Uint8Array[] = []
): Promise<{ readonly files: Record<string, string>; readonly lossy: readonly SheetLossyFeature[] }> {
	const { xlsx, lossy } = await xlsToXlsx(await xlsFile(xlsWorkbookStream(sheets, undefined, globals)))

	return { files: parts(xlsx), lossy }
}

// NAME for the workbook or (`itab`, 1-based) a sheet.
function name(flags: number, text: string, tokens: readonly number[], itab = 0): Uint8Array {
	return record(0x0018, [
		...u16(flags),
		0,
		text.length,
		...u16(tokens.length),
		...u16(0),
		...u16(itab),
		0,
		0,
		0,
		0,
		0,
		...latin(text),
		...tokens
	])
}

describe("what an .xls sheet keeps of its own", () => {
	it("does not count the placeholder name of a function newer than BIFF8 as lost, but counts a macro's", async () => {
		// PtgErr #NAME?, and a call through PtgName: the name, three arguments, PtgFuncVar 255.
		const placeholder = name(0x0b, "_xlfn.RRI", [0x1c, 0x1d])
		const call = formula(0, 0, 1, [0x23, ...u32(1), ...int(1), ...int(2), ...int(3), 0x42, 4, ...u16(255)])
		const clean = await convert([{ name: "S", records: [call] }], [placeholder])

		expect(clean.files["xl/worksheets/sheet1.xml"]).toContain("<f>_xlfn.RRI(1,2,3)</f>")
		expect(clean.lossy).toEqual([])

		const macro = await convert([{ name: "S", records: [call] }], [placeholder, name(0x0e, "Update_Click", [])])

		expect(macro.lossy).toEqual([{ kind: "definedName", count: 1, sheets: [] }])
	})

	it("leaves a saved custom view's page settings, breaks and filter out of the sheet's", async () => {
		const page = (header: string, margin: number, portrait: boolean, row: number): Uint8Array[] => [
			record(0x001b, [...u16(1), ...u16(row), ...u16(0), ...u16(255)]),
			record(0x0014, [...u16(header.length), 0, ...latin(header)]),
			record(0x0026, f64(margin)),
			record(0x00a1, [
				...u16(9),
				...u16(100),
				...u16(1),
				...u16(1),
				...u16(1),
				...u16(portrait ? 0x02 : 0),
				...u16(600),
				...u16(600),
				...f64(0.5),
				...f64(0.5),
				...u16(1)
			])
		]
		const merge = record(0x00e5, [...u16(1), ...u16(5), ...u16(5), ...u16(0), ...u16(2)])
		const own = [xlsNumber(0, 0, 1), ...page("Sheet", 0.25, true, 10)]
		const view = [
			record(0x01aa, new Array<number>(64).fill(0)),
			...page("View", 2, false, 20),
			record(0x009d, u16(1)),
			record(0x009e, new Array<number>(24).fill(0))
		]
		const end = record(0x01ab, u16(1))
		const plain = await convert([{ name: "S", records: [...own, merge] }])
		const viewed = await convert([{ name: "S", records: [...own, ...view, end, ...view, end, merge] }])

		expect(plain.files["xl/worksheets/sheet1.xml"]).toContain('<brk id="10" ')
		expect(viewed).toEqual(plain)

		// A block without its end hides neither the sheet's records after it nor the next sheet.
		const cut = await convert([
			{ name: "S", records: [...own, ...view, merge] },
			{ name: "T", records: own }
		])

		expect(cut.files["xl/worksheets/sheet1.xml"]).toBe(plain.files["xl/worksheets/sheet1.xml"])
		expect(cut.files["xl/worksheets/sheet2.xml"]).toContain("<oddHeader>Sheet</oddHeader>")
	})

	it("writes a shared string for the texts cells refer to, not for a formula's inline result", async () => {
		const { files, lossy } = await convert([
			{
				name: "S",
				records: [
					...stringFormula(0, 0, [0x17, 2, 0, ...latin("hi")], "inline"),
					xlsLabel(0, 1, "label"),
					// A macro command: the formula does not read, its text stays.
					...stringFormula(0, 2, [0x42, 0, ...u16(0x8001)], "kept"),
					record(0x00d6, [...u16(0), ...u16(3), ...u16(15), ...u16(4), 0, ...latin("Rich"), ...u16(1), ...u16(2), ...u16(0)]),
					// An index past the end stays past it.
					record(0x00fd, [...u16(0), ...u16(4), ...u16(15), ...u32(99)])
				]
			}
		])
		const sheet = files["xl/worksheets/sheet1.xml"] ?? ""
		const strings = files["xl/sharedStrings.xml"] ?? ""

		expect(sheet).toContain('<c r="A1" t="str"><f>"hi"</f><v>inline</v></c>')
		expect(sheet).toMatch(/<c r="B1"[^>]* t="s"><v>0<\/v>/)
		expect(sheet).toMatch(/<c r="C1"[^>]* t="s"><v>1<\/v>/)
		expect(sheet).toMatch(/<c r="D1"[^>]* t="s"><v>2<\/v>/)
		expect(sheet).toMatch(/<c r="E1"[^>]* t="s"><v>99<\/v>/)
		expect(strings).toContain('count="3" uniqueCount="3"')
		expect(strings).toMatch(/<si><t>label<\/t><\/si><si><t>kept<\/t><\/si><si><r><t>Ri<\/t><\/r><r>/)
		expect(strings).not.toContain("inline")
		expect(lossy).toEqual([{ kind: "formula", count: 1, sheets: ["S"], formulas: [] }])
	})

	it("keeps the rows without a record hidden, and one whose record says nothing else shown", async () => {
		// A ROW with no height, format or flag.
		const row = record(0x0208, [...u16(4), ...u16(0), ...u16(0), ...u16(0), ...u16(0), ...u16(0), ...u16(0x100), ...u16(15)])
		const sheet = async (flags: number, height: number): Promise<string> =>
			(await convert([{ name: "S", records: [record(0x0225, [...u16(flags), ...u16(height)]), row, xlsNumber(0, 0, 1)] }])).files[
				"xl/worksheets/sheet1.xml"
			] ?? ""
		const hidden = await sheet(0x02, 0)

		expect(hidden).toContain('<sheetFormatPr defaultRowHeight="12.75" zeroHeight="1"/>')
		expect(hidden).toContain('<row r="5"/>')

		const shown = await sheet(0, 300)

		expect(shown).toContain('<sheetFormatPr defaultRowHeight="15"/>')
		expect(shown).not.toContain('<row r="5"')
		expect(await sheet(0, 0)).toContain('<sheetFormatPr defaultRowHeight="12.75"/>')
	})

	it("counts a conditional format stored only as a CF12", async () => {
		const { lossy } = await convert([
			{ name: "S", records: [record(0x0879, new Array<number>(40).fill(0)), record(0x087a, new Array<number>(60).fill(0))] }
		])

		expect(lossy).toEqual([{ kind: "conditionalFormat", count: 1, sheets: ["S"] }])
	})

	it("keeps the AutoFilter of a sheet whose name has a comma, and none over two areas", async () => {
		const links = [record(0x01ae, [...u16(1), 0x01, 0x04]), record(0x0017, [...u16(1), ...u16(0), ...u16(0), ...u16(0)])]
		// PtgArea3d (reference class) over A1:B4 and D1:E4.
		const first = [0x3b, ...u16(0), ...u16(0), ...u16(3), ...u16(0), ...u16(1)]
		const second = [0x3b, ...u16(0), ...u16(0), ...u16(3), ...u16(3), ...u16(4)]
		const sheet = async (sheetName: string, tokens: readonly number[]): Promise<string> => {
			// The built-in name 0x0D: _FilterDatabase.
			const filter = name(0x21, "\r", tokens, 1)

			return (
				(await convert([{ name: sheetName, records: [xlsNumber(0, 0, 1), record(0x009d, u16(1))] }], [...links, filter])).files[
					"xl/worksheets/sheet1.xml"
				] ?? ""
			)
		}

		expect(await sheet("Sales, 2025", first)).toContain('<autoFilter ref="A1:B4"/>')
		expect(await sheet("It's, new!", first)).toContain('<autoFilter ref="A1:B4"/>')
		expect(await sheet("S", first)).toContain('<autoFilter ref="A1:B4"/>')
		// PtgUnion.
		expect(await sheet("S", [...first, ...second, 0x10])).not.toContain("<autoFilter")
	})
})

describe("the limits an .xls is read within", () => {
	it("reads a substream for the first sheet that names it only", async () => {
		const stream = xlsWorkbookStream([
			{ name: "One", records: [xlsNumber(0, 0, 1)] },
			{ name: "Two", records: [xlsNumber(0, 0, 2)] }
		])
		const [first = 0, second = 0] = recordOffsets(stream, 0x0085)

		stream.set(stream.subarray(first + 4, first + 8), second + 4)

		const { xlsx, lossy } = await xlsToXlsx(await xlsFile(stream))
		const files = parts(xlsx)

		expect(files["xl/worksheets/sheet1.xml"]).toContain("<v>1</v>")
		expect(files["xl/worksheets/sheet2.xml"]).toContain("<sheetData></sheetData>")
		expect(lossy).toEqual([{ kind: "other", count: 1, sheets: ["Two"] }])
	})

	it("refuses sheets whose substreams overlap as too large", async () => {
		// Each sheet's BOF lies in the data of the one before, and all of them reach the same cells.
		const names = Array.from({ length: 8 }, (_, k) => `S${String(k)}`)
		const nested = names.map((_, k) => [...u16(0x0809), ...u16((names.length - k) * 8 - 4), ...u16(0x0600), ...u16(0x0010)])
		const body = [...nested.map(bytes => Uint8Array.from(bytes)), xlsLabel(0, 0, "x".repeat(8000)), record(0x000a, [])]
		const globals = xlsWorkbookStream(names.map(name => ({ name, records: [] })))
		const start = recordOffsets(globals, 0x000a)[0] ?? 0
		const stream = Uint8Array.from([...globals.subarray(0, start + 4), ...body.flatMap(part => [...part])])

		for (const [k, at] of recordOffsets(stream, 0x0085).entries()) stream.set(u32(start + 4 + k * 8), at + 4)

		const error: unknown = await xlsToXlsx(await xlsFile(stream)).catch((thrown: unknown) => thrown)

		expect(error).toBeInstanceOf(XlsxReadError)
		expect((error as XlsxReadError).code).toBe("tooLarge")
	})

	it("reads each sheet of a workbook whose sheets have no end record", async () => {
		const names = ["A", "B", "C", "D", "E", "F"]
		const stream = xlsWorkbookStream(
			names.map((name, k) => ({ name, records: [xlsLabel(0, 0, `${name}1`.repeat(400)), xlsNumber(1, 0, k)] }))
		)

		// The globals keep theirs; an unknown record takes the place of each sheet's.
		for (const at of recordOffsets(stream, 0x000a).slice(1)) stream.set(u16(0x0fff), at)

		const { xlsx, lossy } = await xlsToXlsx(await xlsFile(stream))
		const files = parts(xlsx)

		for (const k of names.keys())
			expect(files[`xl/worksheets/sheet${String(k + 1)}.xml`]).toContain(`<v>${String(k)}</v></c></row></sheetData>`)

		expect(lossy).toEqual([])
	})

	it("refuses notes that repeat one object's text past what the file holds as too large", async () => {
		const text = "x".repeat(4000)
		const notes = (count: number): Uint8Array[] => [
			record(0x005d, [...u16(0x15), ...u16(0x12), ...u16(0x19), ...u16(1), ...new Array<number>(14).fill(0), ...u16(0), ...u16(0)]),
			record(0x01b6, [...u16(0x0212), ...u16(0), 0, 0, 0, 0, 0, 0, ...u16(text.length), ...u16(16), 0, 0, 0, 0]),
			record(0x003c, [0, ...latin(text)]),
			...Array.from({ length: count }, (_, k) =>
				record(0x001c, [...u16(k), ...u16(0), ...u16(0), ...u16(1), ...u16(1), 0, ...latin("A"), 0])
			)
		]
		const read = async (count: number): Promise<unknown> =>
			xlsToXlsx(await xlsFile(xlsWorkbookStream([{ name: "S", records: notes(count) }]))).catch((thrown: unknown) => thrown)

		expect(await read(1)).not.toBeInstanceOf(Error)

		const error = await read(100)

		expect(error).toBeInstanceOf(XlsxReadError)
		expect((error as XlsxReadError).code).toBe("tooLarge")
	})

	it("refuses a workbook past the sheet limit as too large", async () => {
		const sheets = Array.from({ length: 4097 }, (_, k) => ({ name: `S${String(k)}`, records: [] }))
		const error: unknown = await xlsToXlsx(await xlsFile(xlsWorkbookStream(sheets))).catch((thrown: unknown) => thrown)

		expect(error).toBeInstanceOf(XlsxReadError)
		expect((error as XlsxReadError).code).toBe("tooLarge")
	})

	it.each([
		["merges", 1_000_000, record(0x00e5, [...u16(1), ...u16(5), ...u16(5), ...u16(0), ...u16(2)])],
		["colRanges", 262_144, record(0x007d, [...u16(0), ...u16(0), ...u16(2560), ...u16(0), ...u16(2), ...u16(0)])],
		["rows", 10, record(0x0208, [...u16(0), ...u16(0), ...u16(1), ...u16(300), ...u32(0), ...u16(0x100), ...u16(15)])],
		[
			"links",
			1_000_000,
			// hlstmfHasLocationStr: "A1".
			record(0x01b8, [...new Array<number>(24).fill(0), ...u32(2), ...u32(0x08), ...u32(3), ...u16(0x41), ...u16(0x31), ...u16(0)])
		],
		["notes", 1_000_000, record(0x001c, [...u16(0), ...u16(0), ...u16(0), ...u16(1), ...u16(1), 0, ...latin("A"), 0])],
		["breaks", 1_000_000, record(0x001b, [...u16(1), ...u16(3), ...u16(0), ...u16(255)])],
		["blocks", 1_000_000, record(0x04bc, [...u16(1), ...u16(3), 4, 4, 0, 3, ...u16(3), ...int(1)])]
	] as const)("counts %s across every sheet and refuses one past the limit", (kind, max, item) => {
		const stream = xlsWorkbookStream([
			{ name: "One", records: [item] },
			{ name: "Two", records: [item] }
		])
		const globals = readGlobals(stream)
		const state = new XlsReadState(globals, new SheetLossyReport(["One", "Two"]), 10)
		const [one, two] = globals.sheets

		for (let k = 1; k < max; k++) state.take(kind)

		if (one === undefined || two === undefined) throw new Error("expected two sheets")

		readSheet(stream, one, state)

		let error: unknown

		try {
			readSheet(stream, two, state)
		} catch (thrown) {
			error = thrown
		}

		expect(error).toBeInstanceOf(XlsxReadError)
		expect((error as XlsxReadError).code).toBe("tooLarge")
	})

	it("counts a formula block no cell named before it only", () => {
		const stream = xlsWorkbookStream([
			{
				name: "One",
				records: [
					formula(1, 4, 1, [0x01, ...u16(1), ...u16(4)]),
					record(0x04bc, [...u16(1), ...u16(3), 4, 4, 0, 3, ...u16(3), ...int(1)])
				]
			}
		])
		const globals = readGlobals(stream)
		const state = new XlsReadState(globals, new SheetLossyReport(["One"]), 10)
		const [one] = globals.sheets

		if (one === undefined) throw new Error("expected a sheet")

		for (let k = 0; k < 1_000_000; k++) state.take("blocks")

		expect([...readSheet(stream, one, state).formulas.values()]).toHaveLength(1)
	})
})

function axisFlags(layout: SheetAxisLayout, index: number): number {
	const k = axisEntryAt(layout, index)

	return k < 0 ? 0 : (layout.flags[k] ?? 0)
}

describe("an .xls's row and column groups", () => {
	// ROW: rw, colMic, colMac, miyRw, reserved, unused, flags (outline level 0-2, fCollapsed 0x10, fDyZero 0x20,
	// fUnsynced 0x40, 0x100 always set), ixfe.
	const row = (index: number, flags: number): Uint8Array =>
		record(0x0208, [...u16(index), ...u16(0), ...u16(1), ...u16(300), ...u16(0), ...u16(0), ...u16(0x100 | flags), ...u16(15)])
	// COLINFO: colFirst, colLast, coldx, ixfe, flags (fHidden 0x01, level 8-10, fCollapsed 0x1000), reserved.
	const col = (index: number, flags: number): Uint8Array =>
		record(0x007d, [...u16(index), ...u16(index), ...u16(10 * 256), ...u16(0), ...u16(flags), ...u16(0)])
	const records = [
		// WSBOOL: summaries above and left (fRowSumsBelow 0x40, fColSumsRight 0x80 clear).
		record(0x0081, u16(0x0401)),
		col(1, 0x0100 | 0x01),
		col(2, 0x0200 | 0x01),
		col(0, 0x1000),
		row(0, 0x10),
		row(1, 0x01 | 0x20 | 0x40),
		row(2, 0x02 | 0x20 | 0x40)
	]

	it("keeps levels, collapsed groups and summary placement, and the outline depths", async () => {
		const sheet =
			parts((await xlsToXlsx(await xlsFile(xlsWorkbookStream([{ name: "S", records }])))).xlsx)["xl/worksheets/sheet1.xml"] ?? ""

		expect(sheet).toContain('<outlinePr summaryBelow="0" summaryRight="0"/>')
		expect(sheet).toMatch(/<sheetFormatPr [^>]*outlineLevelRow="2" outlineLevelCol="2"\/>/)
		expect(sheet).toMatch(/<row r="1"[^>]* collapsed="1"/)
		expect(sheet).toMatch(/<row r="2"[^>]* hidden="1" outlineLevel="1"/)
		expect(sheet).toMatch(/<row r="3"[^>]* hidden="1" outlineLevel="2"/)
		expect(sheet).toMatch(/<col min="1" max="1" [^>]*collapsed="1"\/>/)
		expect(sheet).toMatch(/<col min="3" max="3" [^>]*hidden="1"[^>]* outlineLevel="2"\/>/)
	})

	it("opens with its groups collapsed and expands them as an .xlsx group", async () => {
		const { session, info } = await openFixture((await xlsToXlsx(await xlsFile(xlsWorkbookStream([{ name: "S", records }])))).xlsx)

		try {
			const id = info.sheets[0]!.id
			const layout = await session.layout(id)

			expect(layout.summaryAbove).toBe(true)
			expect(layout.summaryLeft).toBe(true)
			expect((axisFlags(layout.rows, 1) & AxisFlag.OUTLINE_MASK) >> AxisFlag.OUTLINE_SHIFT).toBe(1)
			expect((axisFlags(layout.rows, 2) & AxisFlag.OUTLINE_MASK) >> AxisFlag.OUTLINE_SHIFT).toBe(2)
			expect(axisFlags(layout.rows, 1) & AxisFlag.HIDDEN).not.toBe(0)
			expect(axisFlags(layout.cols, 2) & AxisFlag.HIDDEN).not.toBe(0)

			const level = changeOf(
				await session.command({ type: "axis.outline", sheet: id, axis: "rows", edit: { op: "level", level: 3 } })
			)
			const rows = level.layouts[0]?.layout.rows

			expect(rows === undefined ? -1 : axisFlags(rows, 1) & AxisFlag.HIDDEN).toBe(0)
			expect(rows === undefined ? -1 : axisFlags(rows, 2) & AxisFlag.HIDDEN).toBe(0)

			changeOf(
				await session.command({
					type: "axis.outline",
					sheet: id,
					axis: "cols",
					edit: { op: "ungroup", spans: [{ start: 1, end: 2 }] }
				})
			)

			const saved = parts(await savedBytes(session))["xl/worksheets/sheet1.xml"] ?? ""

			expect(saved).toMatch(/<sheetFormatPr [^>]*outlineLevelCol="1"/)
			expect(saved).not.toMatch(/<row r="2"[^>]* hidden="1"/)
		} finally {
			session.close()
		}
	})
})
