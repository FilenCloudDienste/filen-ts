import { strFromU8, unzipSync } from "fflate"
import { describe, expect, it } from "vitest"
import { relativeNameAt } from "../core/sheet/refs/formulaRefs"
import { decompileFormula, type FormulaNames } from "../core/xls/formula"
import { xlsToXlsx } from "../core/xls/index"
import { xlsFile, xlsNumber, xlsRecord, xlsWorkbookStream } from "./encryption/xls"

// Defined names of an Excel 97–2003 workbook ([MS-XLS] BIFF8): their relative references and the sheets they are local
// to, read into an .xlsx.

const u16 = (value: number): number[] => [value & 0xff, (value >>> 8) & 0xff]

const record = (id: number, bytes: readonly number[]): Uint8Array => xlsRecord(id, Uint8Array.from(bytes))

// A SUPBOOK for the workbook itself, and an XTI for each sheet and one for the workbook (its sheets -2).
const LINKS = [
	record(0x01ae, [...u16(2), 0x01, 0x04]),
	record(0x0017, [
		...u16(3),
		...[...u16(0), ...u16(0), ...u16(0)],
		...[...u16(0), ...u16(1), ...u16(1)],
		...[...u16(0), ...u16(0xfffe), ...u16(0xfffe)]
	])
]

// A NAME record, for the workbook or local to a sheet; a built-in name (flag 0x20) has its code for a text.
function name(text: string, tokens: readonly number[], sheet = -1, flags = 0): Uint8Array {
	return record(0x0018, [
		...u16(flags),
		0,
		text.length,
		...u16(tokens.length),
		...u16(0),
		...u16(sheet + 1),
		0,
		0,
		0,
		0,
		0,
		...Array.from(text, c => c.charCodeAt(0)),
		...tokens
	])
}

function formula(row: number, col: number, tokens: readonly number[]): Uint8Array {
	return record(0x0006, [
		...u16(row),
		...u16(col),
		...u16(0),
		...new Array<number>(8).fill(0),
		...u16(0),
		...u16(0),
		...u16(0),
		...u16(tokens.length),
		...tokens
	])
}

const ROW = 0x8000
const COL = 0x4000
const BOTH = ROW | COL

// PtgRef3d and PtgArea3d into the first sheet; a column carries its relative flags.
const ref3d = (row: number, col: number): number[] => [0x3a, ...u16(0), ...u16(row), ...u16(col)]
const area3d = (firstRow: number, lastRow: number, firstCol: number, lastCol: number): number[] => [
	0x3b,
	...u16(0),
	...u16(firstRow),
	...u16(lastRow),
	...u16(firstCol),
	...u16(lastCol)
]

async function converted(
	globals: readonly Uint8Array[],
	records: readonly Uint8Array[] = []
): Promise<{ workbook: string; sheet: string }> {
	const stream = xlsWorkbookStream(
		[
			{ name: "Data", records: [xlsNumber(0, 0, 1), ...records] },
			{ name: "Costs 1", records: [xlsNumber(0, 0, 2)] }
		],
		undefined,
		[...LINKS, ...globals]
	)
	const files = unzipSync((await xlsToXlsx(await xlsFile(stream))).xlsx)
	const text = (path: string): string => strFromU8(files[path] ?? new Uint8Array(0))

	return { workbook: text("xl/workbook.xml"), sheet: text("xl/worksheets/sheet1.xml") }
}

// A name's formula as the workbook part holds it.
async function definition(tokens: readonly number[]): Promise<string | undefined> {
	return /<definedName name="probe">([^<]*)</.exec((await converted([name("probe", tokens)])).workbook)?.[1]
}

describe("a BIFF8 name's relative references", () => {
	it("reads offsets up and left as negative, wrapped in the larger grid", async () => {
		const above = await definition(ref3d(0xffff, BOTH))

		expect(above).toBe("Data!A1048576")
		expect(relativeNameAt(above ?? "", 1, 0)).toBe("Data!A1")
		expect(await definition(ref3d(0, 0xff | BOTH))).toBe("Data!XFD1")
		expect(await definition(ref3d(0x8000, 0x80 | BOTH))).toBe("Data!XAG1015809")
		// An area from two rows up to one row up.
		expect(await definition(area3d(0xfffe, 0xffff, BOTH, BOTH))).toBe("Data!A1048575:A1048576")
	})

	it("keeps offsets down and right, and absolute parts, as they are", async () => {
		expect(await definition(ref3d(0x7fff, 0x7f | BOTH))).toBe("Data!DX32768")
		expect(await definition(ref3d(0xffff, 0xff))).toBe("Data!$IV$65536")
		expect(await definition(ref3d(0xffff, 0xff | ROW))).toBe("Data!$IV1048576")
		expect(await definition(ref3d(0xffff, 0xff | COL))).toBe("Data!XFD$65536")
	})

	it("reads PtgRefN and PtgAreaN the same way", async () => {
		expect(await definition([0x2c, ...u16(0xffff), ...u16(0xff | BOTH)])).toBe("XFD1048576")
		expect(await definition([0x2d, ...u16(0xffff), ...u16(0), ...u16(BOTH), ...u16(BOTH)])).toBe("A1048576:A1")
	})

	it("keeps whole columns and rows, but not an area from the first row down to a relative one", async () => {
		expect(await definition(area3d(0, 0xffff, 2, 3))).toBe("Data!$C:$D")
		expect(await definition(area3d(0, 0xffff, BOTH, BOTH))).toBe("Data!A:A")
		// The whole column to the left, and the whole row above.
		expect(await definition(area3d(0, 0xffff, 0xff | COL, 0xff | COL))).toBe("Data!XFD:XFD")
		expect(await definition(area3d(0xffff, 0xffff, ROW, 0xff | ROW))).toBe("Data!1048576:1048576")
		expect(await definition(area3d(0, 0xffff, COL, BOTH))).toBe("Data!A$1:A1048576")
		expect(await definition(area3d(0, 0, ROW, 0xff | BOTH))).toBe("Data!$A1:XFD1")
	})

	it("reads a built-in name's fixed range where it is stored, past the middle of the grid too", async () => {
		const range = area3d(0, 39_999, BOTH, 0x8b | BOTH)
		const { workbook } = await converted([
			name("\u0006", range, 0, 0x20),
			name("\u0007", area3d(39_999, 39_999, BOTH, 0xff | BOTH), 0, 0x20),
			name("\u000d", range, 0, 0x21),
			name("probe", range)
		])
		const names = [...workbook.matchAll(/<definedName name="([^"]*)"[^>]*>([^<]*)</g)].map(match => [match[1], match[2]])

		expect(names).toEqual([
			["_xlnm.Print_Area", "Data!A1:EJ40000"],
			["_xlnm.Print_Titles", "Data!40000:40000"],
			["_xlnm._FilterDatabase", "Data!A1:EJ40000"],
			["probe", "Data!A1:XAR1023040"]
		])
	})

	it("leaves a cell's and a shared formula's references in the BIFF8 grid", () => {
		const names: FormulaNames = { sheet: () => "Data!", name: () => undefined, externName: () => undefined }
		const up = Uint8Array.from(ref3d(0xffff, BOTH))
		const down = Uint8Array.from(area3d(0, 0xffff, COL, BOTH))

		expect(decompileFormula(up, new Uint8Array(0), names)).toBe("Data!A65536")
		expect(decompileFormula(up, new Uint8Array(0), names, { row: 0, col: 0 })).toBe("Data!A65536")
		expect(decompileFormula(down, new Uint8Array(0), names)).toBe("Data!A:A")
	})
})

describe("a name local to a sheet, used from another one", () => {
	// PtgNameX: an XTI, then a name's index.
	const nameX = (ixti: number, index: number): number[] => [0x39, ...u16(ixti), ...u16(index), ...u16(0)]
	const globals = [
		name("Rate", ref3d(0, 5), 0),
		name("Rate", [0x3a, ...u16(1), ...u16(0), ...u16(5)], 1),
		name("Total", ref3d(0, 6)),
		// Local to a sheet the workbook does not have.
		name("Lost", ref3d(0, 7), 9),
		// A name whose definition uses the local one.
		name("Twice", [...nameX(2, 2), 0x1e, ...u16(2), 0x05])
	]

	it("names the sheet the name is local to, whichever sheets the link gives", async () => {
		const { workbook, sheet } = await converted(globals, [
			formula(1, 0, nameX(1, 2)),
			formula(2, 0, nameX(2, 2)),
			formula(3, 0, nameX(2, 3)),
			formula(4, 0, nameX(2, 4)),
			// PtgName: a name as the formula's own sheet sees it.
			formula(5, 0, [0x23, ...u16(1), ...u16(0)])
		])

		expect([...sheet.matchAll(/<f>([^<]*)<\/f>/g)].map(match => match[1])).toEqual([
			"'Costs 1'!Rate",
			"'Costs 1'!Rate",
			"Total",
			"Lost",
			"Rate"
		])
		expect(workbook).toContain('<definedName name="Rate" localSheetId="1">\'Costs 1\'!$F$1</definedName>')
		expect(workbook).toContain("<definedName name=\"Twice\">'Costs 1'!Rate*2</definedName>")
	})

	it("leaves the sheet out in that sheet's own cells", async () => {
		const { sheet } = await converted(globals, [formula(1, 0, nameX(0, 1)), formula(2, 0, nameX(2, 1))])

		expect([...sheet.matchAll(/<f>([^<]*)<\/f>/g)].map(match => match[1])).toEqual(["Rate", "Rate"])
	})

	it("leaves the sheet out where a name of that sheet uses it", async () => {
		const twice = (index: number): number[] => [...nameX(2, index), 0x1e, ...u16(2), 0x05]
		const { workbook } = await converted([...globals, name("Own", twice(2), 1), name("Other", twice(2), 0)])

		expect(workbook).toContain('<definedName name="Own" localSheetId="1">Rate*2</definedName>')
		expect(workbook).toContain('<definedName name="Other" localSheetId="0">\'Costs 1\'!Rate*2</definedName>')
	})
})
