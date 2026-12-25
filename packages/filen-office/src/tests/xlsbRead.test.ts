import { strFromU8, strToU8, unzipSync, zipSync } from "fflate"
import { describe, expect, it } from "vitest"
import { BIFF12, decompileFormula, type FormulaNames } from "../core/xls/formula"
import { SheetLossyReport, type SheetLossyFeature } from "../core/ods/convert/report"
import { XlsReadState, type XlsSheet } from "../core/xls/sheet"
import { XlsGlobals } from "../core/xls/workbook"
import { xlsbToXlsx } from "../core/xls/xlsb"
import { readXlsbComments, readXlsbSheet } from "../core/xls/xlsbSheet"
import { readXlsbStrings } from "../core/xls/xlsbWorkbook"
import { XlsxReadError } from "../core/xlsx/read/errors"
import { openXlsx } from "../core/xlsx/package/open"
import { bytesSource, type ByteSource } from "../core/opc/index"
import { MAX_WORKBOOK_CELLS } from "../core/sheet/cellBudget"
import { inThreadSheetHost } from "../dom/sheet/host"
import { IMMEDIATE, firstTile, tileEntry } from "./sheetSessionFixtures"
import { buildZip } from "./zipBuilder"

const MIB = 1024 * 1024

// Excel binary workbooks ([MS-XLSB] BIFF12) read into an .xlsx: built record by record into a package.

function u16(value: number): number[] {
	return [value & 0xff, (value >>> 8) & 0xff]
}

function u32(value: number): number[] {
	return [...u16(value & 0xffff), ...u16((value >>> 16) & 0xffff)]
}

function f64(value: number): number[] {
	const bytes = new Uint8Array(8)

	new DataView(bytes.buffer).setFloat64(0, value, true)

	return [...bytes]
}

// An XLWideString.
function wide(text: string): number[] {
	return [...u32(text.length), ...Array.from(text).flatMap(c => u16(c.charCodeAt(0)))]
}

// A record: its type and size as 7-bit variable-length integers, then its data.
function rec(id: number, data: readonly number[] = []): number[] {
	const varint = (value: number, max: number): number[] => {
		const out: number[] = []
		let left = value

		for (let k = 0; k < max; k++) {
			const byte = left & 0x7f

			left = Math.floor(left / 128)
			out.push(left > 0 ? byte | 0x80 : byte)

			if (left === 0) break
		}

		return out
	}

	return [...varint(id, 2), ...varint(data.length, 4), ...data]
}

// A Cell: its column and style.
function cell(col: number, xf = 0): number[] {
	return [...u32(col), ...u32(xf)]
}

// A CellParsedFormula: its tokens, then its extra data.
function fmla(tokens: readonly number[], extra: readonly number[] = []): number[] {
	return [...u32(tokens.length), ...tokens, ...u32(extra.length), ...extra]
}

// A BrtColor: 1 indexed, 2 RGB, 3 theme.
function color(type: number, index: number, tint = 0, rgb = 0): number[] {
	return [(type << 1) | (type === 2 ? 1 : 0), index, ...u16(tint & 0xffff), (rgb >> 16) & 0xff, (rgb >> 8) & 0xff, rgb & 0xff, 0xff]
}

// PtgRef (value class) with absolute or relative row and column.
function ref(row: number, col: number, rowRel = true, colRel = true): number[] {
	return [0x44, ...u32(row), ...u16(col | (rowRel ? 0x8000 : 0) | (colRel ? 0x4000 : 0))]
}

function int(value: number): number[] {
	return [0x1e, ...u16(value)]
}

function rfx(firstRow: number, lastRow: number, firstCol: number, lastCol: number): number[] {
	return [...u32(firstRow), ...u32(lastRow), ...u32(firstCol), ...u32(lastCol)]
}

function font(name: string, height: number, colorBytes: number[], options: { bold?: boolean; scheme?: number } = {}): number[] {
	return rec(43, [
		...u16(height),
		...u16(0),
		...u16(options.bold === true ? 700 : 400),
		...u16(0),
		0,
		2,
		0,
		0,
		...colorBytes,
		options.scheme ?? 0,
		...wide(name)
	])
}

function blxf(style: number, colorBytes: number[] = color(0, 0)): number[] {
	return [style, 0, ...colorBytes]
}

function xf(options: { font?: number; format?: number; fill?: number; border?: number; align?: number }): number[] {
	return rec(47, [
		...u16(0),
		...u16(options.format ?? 0),
		...u16(options.font ?? 0),
		...u16(options.fill ?? 0),
		...u16(options.border ?? 0),
		0,
		0,
		// alc, alcv bottom, fLocked.
		...u16((options.align ?? 0) | (2 << 3) | 0x1000),
		...u16(0)
	])
}

const REL = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"

interface Fixture {
	readonly workbook: number[]
	readonly styles?: number[]
	readonly strings?: number[]
	readonly sheets: readonly { readonly bytes: number[]; readonly rels?: string; readonly comments?: number[] }[]
	readonly theme?: string
}

function xlsbPackage(fixture: Fixture): Uint8Array {
	const files: Record<string, Uint8Array> = {}
	const relationships: string[] = []
	let overrides = ""

	fixture.sheets.forEach((sheet, k) => {
		const n = String(k + 1)

		files[`xl/worksheets/sheet${n}.bin`] = Uint8Array.from(sheet.bytes)
		relationships.push(`<Relationship Id="rId${n}" Type="${REL}/worksheet" Target="worksheets/sheet${n}.bin"/>`)
		overrides += `<Override PartName="/xl/worksheets/sheet${n}.bin" ContentType="application/vnd.ms-excel.worksheet"/>`

		let rels = sheet.rels ?? ""

		if (sheet.comments !== undefined) {
			files[`xl/comments${n}.bin`] = Uint8Array.from(sheet.comments)
			rels += `<Relationship Id="rIdC" Type="${REL}/comments" Target="../comments${n}.bin"/>`
		}

		if (rels !== "")
			files[`xl/worksheets/_rels/sheet${n}.bin.rels`] = strToU8(
				`<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${rels}</Relationships>`
			)
	})

	if (fixture.styles !== undefined) {
		files["xl/styles.bin"] = Uint8Array.from(fixture.styles)
		relationships.push(`<Relationship Id="rIdS" Type="${REL}/styles" Target="styles.bin"/>`)
	}

	if (fixture.strings !== undefined) {
		files["xl/sharedStrings.bin"] = Uint8Array.from(fixture.strings)
		relationships.push(`<Relationship Id="rIdT" Type="${REL}/sharedStrings" Target="sharedStrings.bin"/>`)
	}

	if (fixture.theme !== undefined) {
		files["xl/theme/theme1.xml"] = strToU8(fixture.theme)
		relationships.push(`<Relationship Id="rIdH" Type="${REL}/theme" Target="theme/theme1.xml"/>`)
	}

	files["xl/workbook.bin"] = Uint8Array.from(fixture.workbook)
	files["xl/_rels/workbook.bin.rels"] = strToU8(
		`<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${relationships.join("")}</Relationships>`
	)
	files["_rels/.rels"] = strToU8(
		`<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${REL}/officeDocument" Target="xl/workbook.bin"/></Relationships>`
	)
	files["[Content_Types].xml"] = strToU8(
		'<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
			'<Default Extension="bin" ContentType="application/vnd.ms-excel.sheet.binary.macroEnabled.main"/>' +
			'<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
			'<Default Extension="xml" ContentType="application/xml"/>' +
			`<Override PartName="/xl/workbook.bin" ContentType="application/vnd.ms-excel.sheet.binary.macroEnabled.main"/>${overrides}</Types>`
	)

	return zipSync(files)
}

function bundle(name: string, id: string, state = 0): number[] {
	return rec(156, [...u32(state), ...u32(1), ...wide(id), ...wide(name)])
}

// A two-sheet workbook: "Data" with values, formulas (plain, shared, string), formats, sizes, a merge, a link, a note,
// a frozen pane and protection; "Other" with the values the name "Total" covers.
function richWorkbook(theme?: string): Uint8Array {
	const workbook = [
		...rec(131),
		...rec(153, [...u32(0), ...u32(0), ...wide("")]),
		...rec(158, [...u32(0), ...u32(0), ...u32(0), ...u32(0), ...u32(600), ...u32(0), ...u32(0), 0x38]),
		...bundle("Data", "rId1"),
		...bundle("Other", "rId2"),
		...rec(357),
		...rec(362, [...u32(1), ...u32(0), ...u32(1), ...u32(1)]),
		// Total: Other!$A$1:$A$3 (PtgArea3d, reference class).
		...rec(39, [
			...u32(0),
			0,
			...u32(0xffffffff),
			...wide("Total"),
			...fmla([0x3b, ...u16(0), ...u32(0), ...u32(2), ...u16(0), ...u16(0)]),
			...u32(0xffffffff)
		]),
		...rec(132)
	]
	const styles = [
		...rec(278),
		...rec(44, [...u16(164), ...wide("0.000")]),
		...font("Calibri", 220, color(3, 1), { scheme: 2 }),
		...font("Verdana", 280, color(2, 0, 0, 0xff0000), { bold: true }),
		...rec(45, [...u32(0), ...color(0, 0), ...color(0, 0), ...new Array<number>(4 + 8 * 5 + 4).fill(0)]),
		...rec(45, [...u32(17), ...color(0, 0), ...color(0, 0), ...new Array<number>(4 + 8 * 5 + 4).fill(0)]),
		// Solid, accent 1 at 40% lighter.
		...rec(45, [...u32(1), ...color(3, 4, 13107), ...color(1, 64), ...new Array<number>(4 + 8 * 5 + 4).fill(0)]),
		...rec(46, [0, ...blxf(0), ...blxf(0), ...blxf(0), ...blxf(0), ...blxf(0)]),
		...rec(46, [0, ...blxf(0), ...blxf(1, color(1, 8)), ...blxf(0), ...blxf(0), ...blxf(0)]),
		...rec(617, u32(2)),
		...xf({}),
		...xf({ font: 1, format: 164, fill: 2, border: 1, align: 2 }),
		...rec(618),
		...rec(279)
	]
	const strings = [
		...rec(159, [...u32(2), ...u32(2)]),
		...rec(19, [0, ...wide("Item")]),
		...rec(19, [1, ...wide("Bold"), ...u32(2), ...u16(0), ...u16(0), ...u16(2), ...u16(1)]),
		...rec(160)
	]
	const data = [
		...rec(129),
		// BrtWsProp: fRowSumsBelow, fColSumsRight, a red tab.
		...rec(147, [0xc0, 0, 0, ...color(2, 0, 0, 0xc00000), ...u32(0xffffffff), ...u32(0xffffffff), ...wide("")]),
		...rec(133),
		// fDspGrid, fDspRwCol, fDspZeros, fSelected.
		...rec(137, [
			...u16(0x5c),
			...u32(0),
			...u32(0),
			...u32(0),
			64,
			0,
			...u16(0),
			...u16(100),
			...u16(0),
			...u16(0),
			...u16(0),
			...u32(0)
		]),
		...rec(151, [...f64(0), ...f64(1), ...u32(1), ...u32(0), ...u32(2), 0x01]),
		...rec(138),
		...rec(134),
		...rec(485, [...u32(0xffffffff), ...u16(9), ...u16(300), ...u16(0), 0, 0]),
		...rec(386),
		...rec(60, [...u32(0), ...u32(0), ...u32(20 * 256), ...u32(0), ...u16(0x02)]),
		...rec(387),
		...rec(145),
		// Row 1, 30 pt by hand.
		...rec(0, [...u32(0), ...u32(0), ...u16(600), 0, 0x20, 0, ...u32(0)]),
		...rec(7, [...cell(0), ...u32(0)]),
		...rec(7, [...cell(1, 1), ...u32(1)]),
		...rec(0, [...u32(1), ...u32(0), ...u16(0), 0, 0, 0, ...u32(0)]),
		...rec(2, [...cell(0), ...u32((4 << 2) | 2)]),
		...rec(9, [...cell(1, 1), ...f64(8), ...u16(0), ...fmla([...ref(1, 0, false, false), ...int(2), 0x05])]),
		// C2:C3 share =A2 (PtgRefN: same row, two columns left).
		...rec(9, [...cell(2), ...f64(4), ...u16(0), ...fmla([0x01, ...u32(1)], u32(2))]),
		...rec(427, [...rfx(1, 2, 2, 2), ...fmla([0x4c, ...u32(0), ...u16(0xc000 | (-2 & 0x3fff))])]),
		...rec(8, [...cell(3), ...wide("hi"), ...u16(0), ...fmla([0x17, ...u16(2), ...u16(0x68), ...u16(0x69)])]),
		...rec(0, [...u32(2), ...u32(0), ...u16(0), 0, 0, 0, ...u32(0)]),
		...rec(5, [...cell(0), ...f64(6)]),
		...rec(9, [...cell(2), ...f64(6), ...u16(0), ...fmla([0x01, ...u32(1)], u32(2))]),
		// A short real (BrtShortReal) after it: column D.
		...rec(16, [...u32(0), ...f64(1.5)]),
		...rec(0, [...u32(3), ...u32(0), ...u16(0), 0, 0, 0, ...u32(0)]),
		// SUM over the name, and over a whole column.
		...rec(9, [...cell(0), ...f64(6), ...u16(0), ...fmla([0x43, ...u32(1), 0x22, 1, ...u16(4)])]),
		...rec(9, [
			...cell(1),
			...f64(0),
			...u16(0),
			...fmla([0x25, ...u32(0), ...u32(0xfffff), ...u16(2 | 0xc000), ...u16(3 | 0xc000), 0x22, 1, ...u16(4)])
		]),
		...rec(146),
		...rec(535, [...u16(0xcc3d), ...u32(1), ...u32(0), ...u32(0), ...new Array<number>(13 * 4).fill(0)]),
		...rec(177, u32(1)),
		...rec(176, rfx(5, 5, 0, 2)),
		...rec(178),
		...rec(494, [...rfx(0, 0, 1, 1), ...wide("rIdL"), ...wide(""), ...wide(""), ...wide("")]),
		...rec(476, [...f64(0.5), ...f64(0.5), ...f64(1), ...f64(1), ...f64(0.25), ...f64(0.25)]),
		...rec(478, [
			...u32(9),
			...u32(90),
			...u32(600),
			...u32(600),
			...u32(1),
			...u32(1),
			...u32(1),
			...u32(1),
			...u16(0x02),
			...wide("")
		]),
		...rec(130)
	]
	const other = [
		...rec(129),
		...rec(145),
		...[0, 1, 2].flatMap(row => [
			...rec(0, [...u32(row), ...u32(0), ...u16(0), 0, 0, 0, ...u32(0)]),
			...rec(5, [...cell(0), ...f64(row + 1)])
		]),
		...rec(146),
		...rec(130)
	]
	const comments = [
		...rec(628),
		...rec(630),
		...rec(632, wide("Ann")),
		...rec(631),
		...rec(633),
		...rec(635, [...u32(0), ...rfx(0, 0, 0, 0), ...new Array<number>(16).fill(0)]),
		...rec(637, [0, ...wide("Check this")]),
		...rec(636),
		...rec(634),
		...rec(629)
	]

	return xlsbPackage({
		workbook,
		styles,
		strings,
		sheets: [
			{
				bytes: data,
				rels: `<Relationship Id="rIdL" Type="${REL}/hyperlink" Target="https://example.com/" TargetMode="External"/>`,
				comments
			},
			{ bytes: other }
		],
		...(theme !== undefined && { theme })
	})
}

function parts(xlsx: Uint8Array): Record<string, string> {
	return Object.fromEntries(Object.entries(unzipSync(xlsx)).map(([name, bytes]) => [name, strFromU8(bytes)]))
}

const NO_NAMES: FormulaNames = { sheet: () => undefined, name: () => undefined, externName: () => undefined }

describe("BIFF12 formula tokens", () => {
	it("reads 4-byte rows, 14-bit columns, whole columns and rows of the larger grid, and UTF-16 strings", () => {
		const decompile = (tokens: readonly number[], extra: readonly number[] = []): string | undefined =>
			decompileFormula(Uint8Array.from(tokens), Uint8Array.from(extra), NO_NAMES, null, BIFF12)

		expect(decompile(ref(1048575, 16383, false, false))).toBe("$XFD$1048576")
		expect(decompile([0x25, ...u32(0), ...u32(0xfffff), ...u16(2), ...u16(3)])).toBe("$C:$D")
		expect(decompile([0x25, ...u32(4), ...u32(4), ...u16(0), ...u16(0x3fff)])).toBe("$5:$5")
		expect(decompile([0x17, ...u16(3), ...u16(0x61), ...u16(0x22), ...u16(0x62)])).toBe('"a""b"')
		// An array constant: 2 rows of 2 (SerNum, SerStr, SerBool, SerErr).
		expect(
			decompile(
				[0x60, ...new Array<number>(14).fill(0)],
				[...u32(2), ...u32(2), 0, ...f64(1), 1, ...u16(1), ...u16(0x61), 2, 1, 4, 0x2a, 0, 0, 0]
			)
		).toBe('{1,"a";TRUE,#N/A}')
		// A table reference (PtgList) has no text here: the cell keeps its value.
		expect(decompile([0x18, 0x19, ...new Array<number>(12).fill(0)])).toBeUndefined()
	})

	it("resolves relative references against the formula's cell, wrapping past either edge", () => {
		const shared = (tokens: readonly number[], row: number, col: number): string | undefined =>
			decompileFormula(Uint8Array.from(tokens), new Uint8Array(0), NO_NAMES, { row, col }, BIFF12)

		expect(shared([0x4c, ...u32(0), ...u16(0xc000 | (-2 & 0x3fff))], 1, 2)).toBe("A2")
		expect(shared([0x4c, ...u32(-1 >>> 0), ...u16(0xc000)], 0, 0)).toBe("A1048576")
		expect(shared([0x4c, ...u32(0), ...u16(0xc000 | (-1 & 0x3fff))], 0, 0)).toBe("XFD1")
	})

	it("fills a shared formula's 3-D references down from its first cell, and reads a plain formula's as they stand", () => {
		const other: FormulaNames = { ...NO_NAMES, sheet: ixti => (ixti === 0 ? "Other!" : undefined) }
		// PtgRef3d: one row down, one column left (both relative); PtgArea3d: rows 0 to +2 relative, columns $A to $B.
		const down = Uint8Array.from([0x3a, ...u16(0), ...u32(1), ...u16(0xc000 | (-1 & 0x3fff))])
		const block = Uint8Array.from([0x3b, ...u16(0), ...u32(0), ...u32(2), ...u16(0x8000), ...u16(0x8001)])
		const decompile = (tokens: Uint8Array, base: { row: number; col: number } | null): string | undefined =>
			decompileFormula(tokens, new Uint8Array(0), other, base, BIFF12)

		expect(decompile(down, { row: 4, col: 2 })).toBe("Other!B6")
		expect(decompile(block, { row: 4, col: 2 })).toBe("Other!$A5:$B7")
		// A cell's own formula: a RgceLoc, the row and column themselves.
		expect(decompile(down, null)).toBe("Other!XFD2")
		expect(decompile(block, null)).toBe("Other!$A1:$B3")
	})
})

describe("an .xlsb read into an .xlsx", () => {
	it("keeps formulas, shared formulas, names, string results and short cells", async () => {
		const xlsx = parts((await xlsbToXlsx(richWorkbook())).xlsx)
		const sheet = xlsx["xl/worksheets/sheet1.xml"] ?? ""

		expect(sheet).toContain('<c r="B2" s="1"><f>$A$2*2</f><v>8</v></c>')
		expect(sheet).toContain('<c r="C2"><f t="shared" ref="C2:C3" si="0">A2</f><v>4</v></c>')
		expect(sheet).toContain('<c r="C3"><f t="shared" si="0"/><v>6</v></c>')
		expect(sheet).toContain('<c r="D2" t="str"><f>"hi"</f><v>hi</v></c>')
		expect(sheet).toContain('<c r="D3"><v>1.5</v></c>')
		expect(sheet).toContain("<f>SUM(Total)</f>")
		expect(sheet).toContain("<f>SUM(C:D)</f>")
		expect(xlsx["xl/workbook.xml"]).toContain('<definedName name="Total">Other!$A$1:$A$3</definedName>')
		expect(xlsx["xl/worksheets/sheet2.xml"]).toContain('<c r="A3"><v>3</v></c>')
	})

	it("keeps number formats, theme and RGB colors, fills, borders, alignment, sizes, merges, view and protection", async () => {
		const xlsx = parts((await xlsbToXlsx(richWorkbook())).xlsx)
		const styles = xlsx["xl/styles.xml"] ?? ""
		const sheet = xlsx["xl/worksheets/sheet1.xml"] ?? ""

		expect(styles).toContain('<numFmt numFmtId="164" formatCode="0.000"/>')
		expect(styles).toContain('<font><sz val="11"/><color theme="1"/><name val="Calibri"/><family val="2"/><scheme val="minor"/></font>')
		expect(styles).toContain('<font><b/><sz val="14"/><color rgb="FFFF0000"/><name val="Verdana"/><family val="2"/></font>')
		expect(styles).toContain(
			'<fill><patternFill patternType="solid"><fgColor theme="4" tint="0.4000061037018952"/></patternFill></fill>'
		)
		// The second font is font 1: BIFF12 has no gap at font 4.
		expect(styles).toMatch(/<xf numFmtId="164" fontId="1" fillId="2" borderId="1"[^>]*><alignment horizontal="center"\/><\/xf>/)
		expect(styles).toContain('<bottom style="thin"><color rgb="FF000000"/></bottom>')
		expect(sheet).toContain('<sheetPr><tabColor rgb="FFC00000"/></sheetPr>')
		expect(sheet).toContain('<sheetFormatPr baseColWidth="9" defaultRowHeight="15"/>')
		expect(sheet).toContain('<col min="1" max="1" width="20" customWidth="1"/>')
		expect(sheet).toContain('<row r="1" ht="30" customHeight="1">')
		expect(sheet).toContain('<mergeCell ref="A6:C6"/>')
		expect(sheet).toContain('<pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/>')
		expect(sheet).toContain('tabSelected="1"')
		expect(sheet).toContain(
			'<sheetProtection password="CC3D" sheet="1" objects="1" scenarios="1" selectLockedCells="1" selectUnlockedCells="1"/>'
		)
		expect(sheet).toContain('<pageMargins left="0.5" right="0.5" top="1" bottom="1" header="0.25" footer="0.25"/>')
		expect(sheet).toContain('<pageSetup paperSize="9" scale="90" orientation="landscape"/>')
	})

	it("keeps a note with its author, a hyperlink, rich text and the theme", async () => {
		const theme = '<?xml version="1.0"?><a:theme xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" name="T"/>'
		const xlsx = parts((await xlsbToXlsx(richWorkbook(theme))).xlsx)

		expect(xlsx["xl/comments1.xml"]).toContain("<authors><author>Ann</author></authors>")
		expect(xlsx["xl/comments1.xml"]).toContain('<comment ref="A1" authorId="0"><text><r><t>Check this</t></r></text></comment>')
		expect(xlsx["xl/worksheets/sheet1.xml"]).toMatch(/<hyperlink ref="B1" r:id="rId1"\/>/)
		expect(xlsx["xl/worksheets/_rels/sheet1.xml.rels"]).toContain('Target="https://example.com/" TargetMode="External"')
		// "Bold": its first two characters in font 0, the rest in font 1.
		expect(xlsx["xl/sharedStrings.xml"]).toContain(
			'<t>Bo</t></r><r><rPr><b/><sz val="14"/><color rgb="FFFF0000"/><rFont val="Verdana"/>'
		)
		expect(xlsx["xl/theme/theme1.xml"]).toBe(theme)
		expect(xlsx["xl/_rels/workbook.xml.rels"]).toContain('Target="theme/theme1.xml"')
	})

	it("lists what the copy leaves out", async () => {
		const sheet = [
			...rec(129),
			...rec(145),
			...rec(0, [...u32(0), ...u32(0), ...u16(0), 0, 0, 0, ...u32(0)]),
			// A table reference: the cell keeps its value.
			...rec(9, [...cell(0), ...f64(3), ...u16(0), ...fmla([0x18, 0x19, ...new Array<number>(12).fill(0)])]),
			...rec(146),
			...rec(461, new Array<number>(20).fill(0)),
			...rec(550, wide("rId9")),
			...rec(130)
		]
		const { xlsx, lossy } = await xlsbToXlsx(
			xlsbPackage({ workbook: [...rec(131), ...bundle("S", "rId1"), ...rec(132)], sheets: [{ bytes: sheet }] })
		)

		expect(lossy).toEqual([
			{ kind: "formula", count: 1, sheets: ["S"], formulas: [] },
			{ kind: "conditionalFormat", count: 1, sheets: ["S"] },
			{ kind: "picture", count: 1, sheets: ["S"] }
		])
		expect(parts(xlsx)["xl/worksheets/sheet1.xml"]).toContain('<c r="A1"><v>3</v></c>')
	})

	it("writes a negative first page number as the schema's unsigned one", async () => {
		const sheet = [
			...rec(129),
			...rec(145),
			...rec(146),
			...rec(478, [
				...u32(9),
				...u32(100),
				...u32(600),
				...u32(600),
				...u32(1),
				...u32(-1),
				...u32(1),
				...u32(1),
				...u16(0x80),
				...wide("")
			]),
			...rec(130)
		]
		const { xlsx } = await xlsbToXlsx(
			xlsbPackage({ workbook: [...rec(131), ...bundle("S", "rId1"), ...rec(132)], sheets: [{ bytes: sheet }] })
		)

		expect(parts(xlsx)["xl/worksheets/sheet1.xml"]).toContain('firstPageNumber="4294967295" useFirstPageNumber="1"')
	})

	it("keeps a split window: a BrtPane without fFrozen, its position in twips", async () => {
		const paned = async (pane: readonly number[]): Promise<string> => {
			const view = [
				...u16(0x5c),
				...u32(0),
				...u32(0),
				...u32(0),
				64,
				0,
				...u16(0),
				...u16(100),
				...u16(0),
				...u16(0),
				...u16(0),
				...u32(0)
			]
			const sheet = [
				...rec(129),
				...rec(133),
				...rec(137, view),
				...rec(151, pane),
				...rec(138),
				...rec(134),
				...rec(145),
				...rec(146),
				...rec(130)
			]
			const { xlsx } = await xlsbToXlsx(
				xlsbPackage({ workbook: [...rec(131), ...bundle("S", "rId1"), ...rec(132)], sheets: [{ bytes: sheet }] })
			)

			return parts(xlsx)["xl/worksheets/sheet1.xml"] ?? ""
		}

		// 1500 twips across and 2250.5 down, the bottom-right pane from C31.
		expect(await paned([...f64(1500), ...f64(2250.5), ...u32(30), ...u32(2), ...u32(0), 0x00])).toContain(
			'<pane xSplit="1500" ySplit="2250.5" topLeftCell="C31" activePane="bottomRight" state="split"/>'
		)
		// Columns only: no ySplit, the top-right pane active.
		expect(await paned([...f64(960), ...f64(0), ...u32(0), ...u32(4), ...u32(1), 0x00])).toContain(
			'<pane xSplit="960" topLeftCell="E1" activePane="topRight" state="split"/>'
		)
		// No position, or one that is not a number: no pane.
		expect(await paned([...f64(0), ...f64(0), ...u32(0), ...u32(0), ...u32(3), 0x00])).not.toContain("<pane")
		expect(await paned([...f64(Number.NaN), ...f64(300), ...u32(0), ...u32(0), ...u32(3), 0x00])).not.toContain("<pane")
	})

	it("keeps what a protected sheet still allows, and the defaults past a short protection record", async () => {
		const protectedSheet = async (flags: readonly number[]): Promise<string> => {
			const sheet = [...rec(129), ...rec(145), ...rec(146), ...rec(535, [...u16(0), ...u32(1), ...flags]), ...rec(130)]
			const { xlsx } = await xlsbToXlsx(
				xlsbPackage({ workbook: [...rec(131), ...bundle("S", "rId1"), ...rec(132)], sheets: [{ bytes: sheet }] })
			)

			return parts(xlsx)["xl/worksheets/sheet1.xml"] ?? ""
		}
		// fObjects, fScenarios, then fFormatCells .. fSelUnlockedCells: 1 where the action is allowed.
		const allowed = [1, 0, 1, 0, 0, 0, 0, 1, 0, 0, 1, 1, 0, 0, 1].flatMap(flag => u32(flag))

		expect(await protectedSheet(allowed)).toContain(
			'<sheetProtection sheet="1" scenarios="1" formatCells="0" insertHyperlinks="0" sort="0"/>'
		)
		expect(await protectedSheet([...u32(0), ...u32(0)])).toContain('<sheetProtection sheet="1" objects="1" scenarios="1"/>')
	})

	it("refuses a workbook past the shared-string limit as too large", () => {
		const strings = [...rec(159), ...rec(19, [0, ...wide("a")]), ...rec(19, [0, ...wide("b")]), ...rec(160)]
		let error: unknown

		try {
			readXlsbStrings(Uint8Array.from(strings), [], 1)
		} catch (thrown) {
			error = thrown
		}

		expect(error).toBeInstanceOf(XlsxReadError)
		expect((error as XlsxReadError).code).toBe("tooLarge")
	})

	it("stops a conversion whose signal is aborted", async () => {
		const controller = new AbortController()

		controller.abort()

		const error: unknown = await xlsbToXlsx(richWorkbook(), { signal: controller.signal }).catch((thrown: unknown) => thrown)

		expect(error).toBeInstanceOf(DOMException)
		expect((error as DOMException).name).toBe("AbortError")
	})

	it("refuses a workbook past the cell limit as too large, and a package with no workbook part", async () => {
		const error: unknown = await xlsbToXlsx(richWorkbook(), { maxTotalCells: 3 }).catch((thrown: unknown) => thrown)

		expect(error).toBeInstanceOf(XlsxReadError)
		expect((error as XlsxReadError).code).toBe("tooLarge")
		await expect(xlsbToXlsx(zipSync({ "a.txt": strToU8("x") }))).rejects.toThrow()
	})

	// Only the central directory's declared sizes are needed: a part refused at the gate is never inflated.
	function declaring(part: string, size: number): Uint8Array {
		return buildZip(
			Object.entries(unzipSync(richWorkbook("<a:theme/>"))).map(([name, data]) => ({
				name,
				data,
				...(name === part && { uncompressedSize: size })
			}))
		)
	}

	it("holds every part other than a sheet or the shared strings to 512 MiB under the largest budget", async () => {
		for (const part of [
			"xl/workbook.bin",
			"xl/styles.bin",
			"xl/theme/theme1.xml",
			"xl/_rels/workbook.bin.rels",
			"[Content_Types].xml"
		]) {
			const error: unknown = await xlsbToXlsx(declaring(part, 600 * MIB), { maxTotalCells: MAX_WORKBOOK_CELLS }).catch(
				(thrown: unknown) => thrown
			)

			expect(error).toBeInstanceOf(XlsxReadError)
			expect((error as XlsxReadError).code).toBe("tooLarge")
			expect((error as XlsxReadError).message).toBe(`Part ${part} is too large`)
		}

		// A sheet may pass the gate when the budget covers it.
		const sheet: unknown = await xlsbToXlsx(declaring("xl/worksheets/sheet1.bin", 600 * MIB), {
			maxTotalCells: MAX_WORKBOOK_CELLS
		}).catch((thrown: unknown) => thrown)

		expect(sheet instanceof Error ? sheet.message : "").not.toMatch(/^Part .* is too large$/)
	})
})

// The conversion of a workbook of `sheets`, its parts as text; `links`: workbook records after the sheets (names, links).
async function convert(
	sheets: Fixture["sheets"],
	options: { readonly names?: readonly string[]; readonly ids?: readonly string[]; readonly links?: readonly number[] } = {}
): Promise<{ readonly files: Record<string, string>; readonly lossy: readonly SheetLossyFeature[] }> {
	const bundles = (options.ids ?? sheets.map((_, k) => `rId${String(k + 1)}`)).flatMap((id, k) =>
		bundle(options.names?.[k] ?? `S${String(k + 1)}`, id)
	)
	const { xlsx, lossy } = await xlsbToXlsx(
		xlsbPackage({ workbook: [...rec(131), ...bundles, ...(options.links ?? []), ...rec(132)], sheets })
	)

	return { files: parts(xlsx), lossy }
}

// BrtName for the workbook or (`itab`, 0-based) a sheet.
function name(flags: number, text: string, tokens: readonly number[], itab = 0xffffffff): number[] {
	return rec(39, [...u32(flags), 0, ...u32(itab), ...wide(text), ...fmla(tokens), ...u32(0xffffffff)])
}

// BrtRowHdr: its height in twips and its flags (fDyZero 0x1000, fUnsynced 0x2000, fGhostDirty 0x4000).
function row(index: number, height = 0, flags = 0): number[] {
	return rec(0, [...u32(index), ...u32(0), ...u16(height), ...u16(flags), 0, ...u32(0)])
}

describe("what an .xlsb sheet keeps of its own", () => {
	it("does not count the placeholder name of a newer function as lost, but counts a macro's", async () => {
		// fHidden, fFunc, fProc, fFutureFunction; its formula is #NAME?.
		const placeholder = name(0x0b | 0x8000, "_xlfn.RRI", [0x1c, 0x1d])
		const call = fmla([0x23, ...u32(1), ...int(1), ...int(2), ...int(3), 0x42, 4, ...u16(255)])
		const sheets = [
			{ bytes: [...rec(129), ...rec(145), ...row(0), ...rec(9, [...cell(0), ...f64(1), ...u16(0), ...call]), ...rec(146)] }
		]
		const clean = await convert(sheets, { links: placeholder })

		expect(clean.files["xl/worksheets/sheet1.xml"]).toContain("<f>_xlfn.RRI(1,2,3)</f>")
		expect(clean.lossy).toEqual([])

		const macro = await convert(sheets, { links: [...placeholder, ...name(0x0e, "Update_Click", [])] })

		expect(macro.lossy).toEqual([{ kind: "definedName", count: 1, sheets: [] }])
	})

	it("leaves a saved custom view's pane, breaks, header and filter out of the sheet's", async () => {
		const breaks = [...rec(392, new Array<number>(8).fill(0)), ...rec(396, [...u32(7), ...u32(0), ...u32(16383), ...u32(1), ...u32(0)])]
		const own = [...rec(129), ...rec(145), ...row(0), ...rec(5, [...cell(0), ...f64(1)]), ...rec(146)]
		const view = [
			...rec(423, new Array<number>(60).fill(0)),
			...rec(151, [...f64(0), ...f64(3), ...u32(3), ...u32(0), ...u32(2), 0x01]),
			...breaks,
			...rec(393),
			...rec(479, [...u16(0), ...wide("&CView"), ...wide("")]),
			...rec(161, rfx(0, 3, 0, 1)),
			...rec(163, [...u32(0), ...u16(0)])
		]
		const after = [...rec(176, rfx(5, 5, 0, 2)), ...breaks, ...rec(393), ...rec(130)]
		const plain = await convert([{ bytes: [...own, ...after] }])
		const viewed = await convert([{ bytes: [...own, ...rec(422), ...view, ...rec(424), ...view, ...rec(424), ...rec(425), ...after] }])

		expect(plain.files["xl/worksheets/sheet1.xml"]).toContain('<rowBreaks count="1"')
		expect(viewed).toEqual(plain)

		// A view without its end ends with the views.
		expect(await convert([{ bytes: [...own, ...rec(422), ...view, ...rec(425), ...after] }])).toEqual(plain)
	})

	it("writes a shared string for the texts cells refer to, not for a formula's inline result", async () => {
		const { files } = await convert([
			{
				bytes: [
					...rec(129),
					...rec(145),
					...row(0),
					...rec(8, [...cell(0), ...wide("inline"), ...u16(0), ...fmla([0x17, ...u16(1), ...u16(0x68)])]),
					...rec(6, [...cell(1), ...wide("plain")]),
					// A table reference: the formula does not read, its text stays.
					...rec(8, [...cell(2), ...wide("kept"), ...u16(0), ...fmla([0x18, 0x19, ...new Array<number>(12).fill(0)])]),
					...rec(146)
				]
			}
		])
		const sheet = files["xl/worksheets/sheet1.xml"] ?? ""

		expect(sheet).toContain('<c r="A1" t="str"><f>"h"</f><v>inline</v></c>')
		expect(sheet).toContain('<c r="B1" t="s"><v>0</v></c>')
		expect(sheet).toContain('<c r="C1" t="s"><v>1</v></c>')
		expect(files["xl/sharedStrings.xml"]).toContain('count="2" uniqueCount="2"><si><t>plain</t></si><si><t>kept</t></si></sst>')
	})

	// BrtWsFmtInfo: the default height and its flags (fDyZero 0x02).
	const format = (height: number, flags = 0): number[] => rec(485, [...u32(0xffffffff), ...u16(9), ...u16(height), ...u16(flags), 0, 0])

	it("keeps the rows without a record hidden, and one whose record says nothing else shown", async () => {
		const sheet = async (height: number, flags: number): Promise<string> =>
			(await convert([{ bytes: [...rec(129), ...format(height, flags), ...rec(145), ...row(4), ...rec(146)] }])).files[
				"xl/worksheets/sheet1.xml"
			] ?? ""
		const hidden = await sheet(0, 0x02)

		expect(hidden).toContain('<sheetFormatPr baseColWidth="9" defaultRowHeight="12.75" zeroHeight="1"/>')
		expect(hidden).toContain('<row r="5"/>')

		const shown = await sheet(300, 0)

		expect(shown).toContain('<sheetFormatPr baseColWidth="9" defaultRowHeight="15"/>')
		expect(shown).not.toContain("<row ")
	})

	it("keeps the height Excel fitted to a row, without marking it as set by hand", async () => {
		const { files } = await convert([
			{
				bytes: [
					...rec(129),
					...format(300),
					...rec(145),
					...row(0, 600),
					...row(1, 300),
					...row(2, 600, 0x1000),
					...row(3, 300, 0x2000),
					...rec(146)
				]
			}
		])

		expect(files["xl/worksheets/sheet1.xml"]).toContain(
			'<sheetData><row r="1" ht="30"/><row r="3" ht="30" hidden="1"/><row r="4" ht="15" customHeight="1"/></sheetData>'
		)

		// Without BrtWsFmtInfo, against the default the copy is written with.
		const bare = await convert([{ bytes: [...rec(129), ...rec(145), ...row(0, 255), ...row(1, 300), ...rec(146)] }])

		expect(bare.files["xl/worksheets/sheet1.xml"]).toContain('<sheetData><row r="2" ht="15"/></sheetData>')
	})

	it("keeps the AutoFilter of a sheet whose name has a comma", async () => {
		const sheets = [{ bytes: [...rec(129), ...rec(145), ...rec(146), ...rec(161, rfx(0, 9, 0, 3)), ...rec(162)] }]
		const links = [
			...rec(357),
			...rec(362, [...u32(1), ...u32(0), ...u32(0), ...u32(0)]),
			// fHidden, fBuiltin.
			...name(0x21, "_FilterDatabase", [0x3b, ...u16(0), ...u32(0), ...u32(9), ...u16(0), ...u16(3)], 0)
		]

		for (const sheetName of ["S", "Sales, 2025"])
			expect((await convert(sheets, { names: [sheetName], links })).files["xl/worksheets/sheet1.xml"]).toContain(
				'<autoFilter ref="A1:D10"/>'
			)
	})
})

describe("the limits an .xlsb is read within", () => {
	const one = [...rec(129), ...rec(145), ...row(0), ...rec(5, [...cell(0), ...f64(1)]), ...rec(146), ...rec(130)]
	const comments = [
		...rec(632, wide("Ann")),
		...rec(635, [...u32(0), ...rfx(0, 0, 0, 0), ...new Array<number>(16).fill(0)]),
		...rec(637, [0, ...wide("Check this")])
	]

	it("reads a part for the first sheet that names it only, whatever its case", async () => {
		const { files, lossy } = await convert(
			[
				{ bytes: one, comments },
				{ bytes: one, rels: `<Relationship Id="rIdC" Type="${REL}/comments" Target="../COMMENTS1.bin"/>` }
			],
			{ ids: ["rId1", "rId1", "rId2"] }
		)

		expect(files["xl/worksheets/sheet1.xml"]).toContain('<c r="A1"><v>1</v></c>')
		expect(files["xl/worksheets/sheet2.xml"]).toContain("<sheetData></sheetData>")
		expect(files["xl/worksheets/sheet3.xml"]).toContain('<c r="A1"><v>1</v></c>')
		expect(files["xl/comments1.xml"]).toContain("Check this")
		expect(files["xl/comments3.xml"]).toBeUndefined()
		expect(lossy).toEqual([{ kind: "other", count: 2, sheets: ["S2", "S3"] }])
	})

	it("refuses a workbook past the sheet limit as too large", async () => {
		const error: unknown = await convert([{ bytes: one }], { ids: new Array<string>(4097).fill("rId1") }).catch(
			(thrown: unknown) => thrown
		)

		expect(error).toBeInstanceOf(XlsxReadError)
		expect((error as XlsxReadError).code).toBe("tooLarge")
	})

	it.each([
		["merges", 1_000_000, rec(176, rfx(5, 5, 0, 2))],
		["colRanges", 262_144, rec(60, [...u32(0), ...u32(0), ...u32(2560), ...u32(0), ...u16(0x02)])],
		["rows", 10, row(0, 600)],
		["links", 1_000_000, rec(494, [...rfx(0, 0, 1, 1), ...wide(""), ...wide("A1"), ...wide(""), ...wide("")])],
		["breaks", 1_000_000, [...rec(392), ...rec(396, [...u32(7), ...u32(0), ...u32(16383), ...u32(1), ...u32(0)])]],
		["notes", 1_000_000, comments.slice(rec(632, wide("Ann")).length)],
		["blocks", 1_000_000, rec(427, [...rfx(1, 2, 2, 2), ...fmla(int(1))])]
	] as const)("counts %s across every sheet and refuses one past the limit", (kind, max, item) => {
		const bound = { name: "S", state: "visible", kind: "worksheet", offset: 0 } as const
		const state = new XlsReadState(new XlsGlobals(BIFF12), new SheetLossyReport(["S"]), 10)
		const bytes = Uint8Array.from(item)
		const read = (): void => {
			const sheet = readXlsbSheet(kind === "notes" ? new Uint8Array(0) : bytes, bound, state, new Map())

			if (kind === "notes") readXlsbComments(bytes, sheet, state)
		}

		for (let k = 1; k < max; k++) state.take(kind)

		read()

		let error: unknown

		try {
			read()
		} catch (thrown) {
			error = thrown
		}

		expect(error).toBeInstanceOf(XlsxReadError)
		expect((error as XlsxReadError).code).toBe("tooLarge")
	})

	it("writes a target many links share once", async () => {
		const target = "https://example.com/a?b=c"
		const link = (row: number): number[] => rec(494, [...rfx(row, row, 1, 1), ...wide("rIdL"), ...wide(""), ...wide(""), ...wide("")])
		const { files } = await convert([
			{
				bytes: [...one, ...link(0), ...link(1), ...link(2)],
				rels: `<Relationship Id="rIdL" Type="${REL}/hyperlink" Target="${target}" TargetMode="External"/>`
			}
		])

		expect(files["xl/worksheets/sheet1.xml"]?.match(/<hyperlink ref="B[123]" r:id="rId1"\/>/g)).toHaveLength(3)
		expect(files["xl/worksheets/_rels/sheet1.xml.rels"]?.split(target)).toHaveLength(2)
	})

	it("refuses formulas whose names take too much text as too large", () => {
		const bound = { name: "S", state: "visible", kind: "worksheet", offset: 0 } as const
		const globals = new XlsGlobals(BIFF12)
		const tokens = Uint8Array.from(int(1))

		globals.addRawName(
			"a".repeat(1 << 20),
			-1,
			false,
			{ id: 39, data: tokens, breaks: [], offset: 0, end: tokens.length },
			0,
			tokens.length,
			tokens.length
		)
		globals.resolveNames()

		const read = (cells: number): XlsSheet => {
			const state = new XlsReadState(globals, new SheetLossyReport(["S"]), 1000)
			const named = Array.from({ length: cells }, (_, k) =>
				rec(9, [...cell(k), ...f64(1), ...u16(0), ...fmla([0x43, ...u32(1)])])
			).flat()

			return readXlsbSheet(Uint8Array.from([...row(0), ...named]), bound, state, new Map())
		}

		expect(read(100).formulas.size).toBe(100)
		expect(() => read(200)).toThrow(XlsxReadError)
	})

	it("counts a formula block no cell named before it only", () => {
		const bound = { name: "S", state: "visible", kind: "worksheet", offset: 0 } as const
		const state = new XlsReadState(new XlsGlobals(BIFF12), new SheetLossyReport(["S"]), 10)
		const bytes = Uint8Array.from([
			...row(1),
			...rec(9, [...cell(2), ...f64(1), ...u16(0), ...fmla([0x01, ...u32(1)], u32(2))]),
			...rec(427, [...rfx(1, 2, 2, 2), ...fmla(int(1))])
		])

		for (let k = 0; k < 1_000_000; k++) state.take("blocks")

		expect([...readXlsbSheet(bytes, bound, state, new Map()).formulas.values()]).toHaveLength(1)
	})
})

describe("an .xlsb opened in a session", () => {
	it("marks the package as a binary workbook where it opens", async () => {
		const opened = await openXlsx(bytesSource(richWorkbook()))

		expect(opened.ok).toBe(false)
		expect(!opened.ok && opened.binary).toBe(true)
	})

	it("opens view-only from its conversion, formulas and formats in place, whatever name it has", async () => {
		const host = inThreadSheetHost()

		for (const kind of ["xlsb", "xlsx"] as const) {
			const result = await host.open(richWorkbook(), { kind, slicing: IMMEDIATE }, () => undefined)

			if (result.kind !== "opened") throw new Error(`expected an open, got ${result.kind}`)

			try {
				expect(result.info.writability).toEqual({ state: "viewOnly", reason: "legacyFormat" })
				expect(result.info.sheets.map(sheet => sheet.name)).toEqual(["Data", "Other"])

				const tile = await firstTile(result.session, result.info.sheets[0]?.id ?? 0)

				expect(tileEntry(tile, 1, 1)).toMatchObject({ text: "8.000", input: "=$A$2*2" })
				expect(tileEntry(tile, 2, 2)?.input).toBe("=A3")
				expect(tileEntry(tile, 0, 0)?.text).toBe("Item")
			} finally {
				result.session.close()
			}
		}

		host.dispose()
	})

	it("comes back aborted when the signal fires during the conversion", async () => {
		const bytes = richWorkbook()
		const signal = { aborted: false }
		let tailReads = 0
		// The package is opened twice: once where it is told apart, once by the conversion. The second read of its
		// end (the central directory) is the conversion starting.
		const source: ByteSource = {
			size: bytes.length,
			read(offset, length) {
				if (offset + length === bytes.length && ++tailReads === 2) signal.aborted = true

				return Promise.resolve(bytes.subarray(offset, offset + length))
			}
		}
		const host = inThreadSheetHost()
		const result = await host.open(source, { kind: "xlsb", slicing: IMMEDIATE, signal }, () => undefined)

		expect(tailReads).toBe(2)
		expect(result).toEqual({ kind: "aborted" })
		host.dispose()
	})

	it("fails as too large when the conversion passes the cell budget", async () => {
		const host = inThreadSheetHost({ maxCells: 3 })
		const result = await host.open(richWorkbook(), { kind: "xlsb", slicing: IMMEDIATE }, () => undefined)

		expect(result).toMatchObject({ kind: "failed", reason: "tooLarge" })
		host.dispose()
	})
})
