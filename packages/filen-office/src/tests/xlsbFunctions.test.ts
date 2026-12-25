import { strFromU8, strToU8, unzipSync, zipSync } from "fflate"
import { describe, expect, it } from "vitest"
import { BIFF8, BIFF12, decompileFormula, type FormulaDialect, type FormulaNames } from "../core/xls/formula"
import { xlsbToXlsx } from "../core/xls/xlsb"

// The functions only BIFF12 has an index for ([MS-XLSB] Ftab, 380 on), and defined names of an .xlsb.

const u16 = (value: number): number[] => [value & 0xff, (value >>> 8) & 0xff]
const u32 = (value: number): number[] => [...u16(value & 0xffff), ...u16(value >>> 16)]
const wide = (text: string): number[] => [...u32(text.length), ...Array.from(text).flatMap(c => u16(c.charCodeAt(0)))]
const int = (value: number): number[] => [0x1e, ...u16(value)]
const func = (index: number): number[] => [0x41, ...u16(index)]
const funcVar = (argc: number, index: number): number[] => [0x42, argc, ...u16(index)]
const area = (lastRow: number, col: number): number[] => [0x25, ...u32(0), ...u32(lastRow), ...u16(col | 0xc000), ...u16(col | 0xc000)]

// A record of up to 127 bytes, or up to 16383 with a second size byte.
function rec(id: number, data: readonly number[] = []): number[] {
	const varint = (value: number): number[] => (value < 128 ? [value] : [(value & 0x7f) | 0x80, value >>> 7])

	return [...varint(id), ...varint(data.length), ...data]
}

const parsed = (tokens: readonly number[]): number[] => [...u32(tokens.length), ...tokens, ...u32(0)]

const NO_NAMES: FormulaNames = { sheet: () => undefined, name: () => undefined, externName: () => undefined }

function decompile(tokens: readonly number[], dialect: FormulaDialect = BIFF12): string | undefined {
	return decompileFormula(Uint8Array.from(tokens), new Uint8Array(0), NO_NAMES, null, dialect)
}

describe("BIFF12 functions past the BIFF8 table", () => {
	it("reads calls with a fixed argument count", () => {
		// IFERROR as Excel writes it: a PtgAttrIfError after its first argument.
		expect(decompile([...int(1), 0x19, 0x80, ...u16(9), ...int(2), 0x19, 0x02, ...u16(3), ...func(480)])).toBe("IFERROR(1,2)")
		expect(decompile([...int(1), ...int(2), ...func(449)])).toBe("EDATE(1,2)")
		expect(decompile([...int(1), ...func(385)])).toBe("HEX2DEC(1)")
		expect(decompile([425, 426, 427, 428].flatMap(index => [...int(1), ...int(2), ...func(index)]).concat(funcVar(4, 4)))).toBe(
			"SUM(BESSELJ(1,2),BESSELK(1,2),BESSELY(1,2),BESSELI(1,2))"
		)
		expect(decompile([...int(1), ...int(2), ...int(3), ...func(468)])).toBe("CONVERT(1,2,3)")
		expect(decompile([...int(1), ...int(2), ...int(3), ...int(4), ...int(5), ...int(6), ...func(448)])).toBe("CUMIPMT(1,2,3,4,5,6)")
	})

	it("reads calls that name their own argument count", () => {
		const call = (argc: number, index: number): string | undefined =>
			decompile([...Array.from({ length: argc }, (_, k) => int(k + 1)).flat(), ...funcVar(argc, index)])

		expect(call(1, 380)).toBe("CUBEVALUE(1)")
		expect(call(3, 383)).toBe("CUBERANKEDMEMBER(1,2,3)")
		expect(call(2, 384)).toBe("HEX2BIN(1,2)")
		expect(call(2, 449)).toBe("EDATE(1,2)")
		expect(call(3, 451)).toBe("YEARFRAC(1,2,3)")
		expect(call(2, 465)).toBe("WEEKNUM(1,2)")
		expect(call(3, 469)).toBe("ACCRINT(1,2,3)")
		expect(call(2, 472)).toBe("NETWORKDAYS(1,2)")
		expect(call(3, 477)).toBe("CUBEKPIMEMBER(1,2,3)")
		expect(call(2, 480)).toBe("IFERROR(1,2)")
		expect(call(2, 481)).toBe("COUNTIFS(1,2)")
		expect(call(3, 482)).toBe("SUMIFS(1,2,3)")
		expect(call(2, 483)).toBe("AVERAGEIF(1,2)")
		expect(call(3, 484)).toBe("AVERAGEIFS(1,2,3)")
		expect(call(1, 485)).toBeUndefined()
	})

	it("has none of them in BIFF8", () => {
		expect(decompile([...int(1), ...int(2), ...func(480)], BIFF8)).toBeUndefined()
		expect(decompile([...int(1), ...int(2), ...funcVar(2, 482)], BIFF8)).toBeUndefined()
		expect(decompile([...int(1), ...int(2), ...func(27)], BIFF8)).toBe("ROUND(1,2)")
	})
})

const OFFICE = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"
const PACKAGE = "http://schemas.openxmlformats.org/package/2006"

// A workbook of the sheets "Data" and "Costs", `names` between its links and its end, and `cells` in row 1 of "Data".
function xlsb(names: readonly number[], cells: readonly number[]): Uint8Array {
	const sheet = (content: readonly number[]): Uint8Array =>
		Uint8Array.from([
			...rec(129),
			...rec(145),
			...rec(0, [...u32(0), ...u32(0), ...u16(0), 0, 0, 0, ...u32(0)]),
			...content,
			...rec(146),
			...rec(130)
		])
	const bundle = (name: string, id: string): number[] => rec(156, [...u32(0), ...u32(1), ...wide(id), ...wide(name)])
	const relationships = (content: string): Uint8Array =>
		strToU8(`<?xml version="1.0"?><Relationships xmlns="${PACKAGE}/relationships">${content}</Relationships>`)

	return zipSync({
		"[Content_Types].xml": strToU8(
			`<?xml version="1.0"?><Types xmlns="${PACKAGE}/content-types">` +
				'<Default Extension="bin" ContentType="application/vnd.ms-excel.sheet.binary.macroEnabled.main"/>' +
				'<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/></Types>'
		),
		"_rels/.rels": relationships(`<Relationship Id="rId1" Type="${OFFICE}/officeDocument" Target="xl/workbook.bin"/>`),
		"xl/workbook.bin": Uint8Array.from([
			...rec(131),
			...bundle("Data", "rId1"),
			...bundle("Costs", "rId2"),
			// BrtSupSelf, and an XTI for the first sheet.
			...rec(357),
			...rec(362, [...u32(1), ...u32(0), ...u32(0), ...u32(0)]),
			...names,
			...rec(132)
		]),
		"xl/_rels/workbook.bin.rels": relationships(
			[1, 2]
				.map(n => `<Relationship Id="rId${String(n)}" Type="${OFFICE}/worksheet" Target="worksheets/sheet${String(n)}.bin"/>`)
				.join("")
		),
		"xl/worksheets/sheet1.bin": sheet(cells),
		"xl/worksheets/sheet2.bin": sheet([])
	})
}

// BrtFmlaNum with the value 7.
function formula(col: number, tokens: readonly number[]): number[] {
	return rec(9, [...u32(col), ...u32(0), 0, 0, 0, 0, 0, 0, 0x1c, 0x40, ...u16(0), ...parsed(tokens)])
}

function name(text: string, tokens: readonly number[], sheet = 0xffffffff): number[] {
	return rec(39, [...u32(0), 0, ...u32(sheet), ...wide(text), ...parsed(tokens), ...u32(0xffffffff)])
}

async function converted(names: readonly number[], cells: readonly number[]): Promise<{ workbook: string; sheet: string; lossy: unknown }> {
	const { xlsx, lossy } = await xlsbToXlsx(xlsb(names, cells))
	const files = unzipSync(xlsx)
	const text = (path: string): string => strFromU8(files[path] ?? new Uint8Array(0))

	return { workbook: text("xl/workbook.xml"), sheet: text("xl/worksheets/sheet1.xml"), lossy }
}

describe("an .xlsb read into an .xlsx", () => {
	it("keeps a SUMIFS and an IFERROR formula with their values", async () => {
		const { sheet, lossy } = await converted(
			[],
			[
				...formula(3, [...area(8, 0), ...area(8, 1), ...int(5), ...funcVar(3, 482)]),
				...formula(4, [...int(1), ...int(0), 0x06, 0x19, 0x80, ...u16(6), ...int(3), ...func(480)])
			]
		)

		expect(sheet).toContain("<f>SUMIFS(A1:A9,B1:B9,5)</f><v>7</v>")
		expect(sheet).toContain("<f>IFERROR(1/0,3)</f><v>7</v>")
		expect(lossy).toEqual([])
	})

	it("names the sheet of another sheet's local name", async () => {
		const target = [0x3a, ...u16(0), ...u32(0), ...u16(5)]
		const { sheet } = await converted(
			[...name("Rate", target, 0), ...name("Rate", target, 1), ...name("Total", target)],
			[
				...formula(3, [0x59, ...u16(0), ...u32(2)]),
				...formula(4, [0x59, ...u16(0), ...u32(3)]),
				...formula(5, [0x59, ...u16(0), ...u32(1)])
			]
		)

		expect(sheet).toContain("<f>Costs!Rate</f>")
		expect(sheet).toContain("<f>Total</f>")
		expect(sheet).toContain("<f>Rate</f>")
	})

	it("reads a name's area from the first row down to the row above as cells, not a whole column", async () => {
		const down = (firstCol: number, lastCol: number): number[] => [
			0x3b,
			...u16(0),
			...u32(0),
			...u32(0xfffff),
			...u16(firstCol),
			...u16(lastCol)
		]
		const { workbook } = await converted([...name("Above", down(0x4000, 0xc000)), ...name("Whole", down(0xc000, 0xc000))], [])

		expect(workbook).toContain('<definedName name="Above">Data!A$1:A1048576</definedName>')
		expect(workbook).toContain('<definedName name="Whole">Data!A:A</definedName>')
	})
})
