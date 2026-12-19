import { existsSync, readFileSync, readdirSync } from "node:fs"
import { join } from "node:path"
import { strToU8, zipSync } from "fflate"
import { describe, expect, it } from "vitest"
import { CfbFile, cfbBytes } from "../../core/cfb"
import {
	XLM_LIMITS,
	isXlmAutoName,
	isXlmSheetContentType,
	isXlmSheetRelationship,
	readXlm,
	readXlmBiff,
	readXlmOoxml,
	type XlmRead
} from "../../core/macros/xlm"
import type { MacroXlm } from "../../core/macros/types"
import { OpcPackage, bytesSource } from "../../core/opc"
import { CORPUS_DIR } from "../corpusDir"
import { concat, latin1, u16, u32, utf16le } from "./fixtures/project"

function found(read: XlmRead): MacroXlm {
	if (read.kind !== "found") {
		throw new Error(`expected XLM, got ${JSON.stringify(read)}`)
	}

	return read.xlm
}

describe("XLM names and kinds", () => {
	it("recognizes auto-run names in any case, with or without _xlnm., and with a suffix", () => {
		for (const name of [
			"Auto_Open",
			"AUTO_OPEN",
			"auto_open",
			"_xlnm.Auto_Open",
			"_XLNM.auto_open",
			"Auto_Close",
			"auto_activate",
			"Auto_Deactivate",
			"Auto_Open21",
			"auto_openXyz"
		]) {
			expect(isXlmAutoName(name), name).toBe(true)
		}

		for (const name of ["AutoOpen", "Auto Open", "Open", "Print_Area", "_xlnm.Print_Area", "x_Auto_Open", ""]) {
			expect(isXlmAutoName(name), name).toBe(false)
		}
	})

	it("recognizes both macro sheet kinds by relationship and content type", () => {
		expect(isXlmSheetRelationship("http://schemas.microsoft.com/office/2006/relationships/xlMacrosheet")).toBe(true)
		expect(isXlmSheetRelationship("http://schemas.microsoft.com/office/2006/relationships/xlIntlMacrosheet")).toBe(true)
		expect(isXlmSheetRelationship("http://schemas.microsoft.com/office/2006/relationships/XLMACROSHEET")).toBe(true)
		expect(isXlmSheetRelationship("http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet")).toBe(false)
		expect(isXlmSheetRelationship("http://schemas.openxmlformats.org/officeDocument/2006/relationships/dialogsheet")).toBe(false)
		expect(isXlmSheetContentType("application/vnd.ms-excel.macrosheet+xml")).toBe(true)
		expect(isXlmSheetContentType("application/vnd.ms-excel.intlmacrosheet+xml")).toBe(true)
		expect(isXlmSheetContentType("application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml")).toBe(false)
	})
})

// --- OOXML ---

const MAIN_NS = "http://schemas.openxmlformats.org/spreadsheetml/2006/main"
const R_NS = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"
const REL = "http://schemas.openxmlformats.org/officeDocument/2006/relationships/"
const MS_REL = "http://schemas.microsoft.com/office/2006/relationships/"
const XLSX_MAIN = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"
const XLSB_MAIN = "application/vnd.ms-excel.sheet.binary.macroEnabled.main"

function rels(entries: readonly (readonly [id: string, type: string, target: string])[]): Uint8Array {
	return strToU8(
		`<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${entries
			.map(([id, type, target]) => `<Relationship Id="${id}" Type="${type}" Target="${target}"/>`)
			.join("")}</Relationships>`
	)
}

interface WorkbookFixture {
	readonly sheets: readonly (readonly [name: string, id: string])[]
	readonly names?: readonly string[]
	readonly relationships: readonly (readonly [id: string, type: string, target: string])[]
	readonly parts: Record<string, Uint8Array>
	readonly overrides?: readonly (readonly [part: string, type: string])[]
	// The workbook part's content type; undefined leaves it to the xml Default.
	readonly mainType?: string | undefined
}

function contentTypes(overrides: readonly (readonly [part: string, type: string])[]): Uint8Array {
	return strToU8(
		`<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="xml" ContentType="application/xml"/>${overrides
			.map(([part, type]) => `<Override PartName="/${part}" ContentType="${type}"/>`)
			.join("")}</Types>`
	)
}

function workbookPackage(fixture: WorkbookFixture): Uint8Array {
	const names = fixture.names ?? []
	const workbook =
		`<workbook xmlns="${MAIN_NS}" xmlns:r="${R_NS}"><sheets>` +
		fixture.sheets.map(([name, id], k) => `<sheet name="${name}" sheetId="${k + 1}" r:id="${id}"/>`).join("") +
		"</sheets>" +
		(names.length === 0
			? ""
			: `<definedNames>${names.map(name => `<definedName name="${name}">Macro1!$A$1</definedName>`).join("")}</definedNames>`) +
		"</workbook>"

	const mainType = "mainType" in fixture ? fixture.mainType : XLSX_MAIN

	return zipSync({
		"[Content_Types].xml": contentTypes([
			...(mainType === undefined ? [] : [["xl/workbook.xml", mainType] as const]),
			...(fixture.overrides ?? [])
		]),
		"_rels/.rels": rels([["rId1", `${REL}officeDocument`, "xl/workbook.xml"]]),
		"xl/workbook.xml": strToU8(workbook),
		"xl/_rels/workbook.xml.rels": rels(fixture.relationships),
		...fixture.parts
	})
}

function macroSheet(rows: string): Uint8Array {
	return strToU8(
		`<?xml version="1.0"?><xm:macrosheet xmlns="${MAIN_NS}" xmlns:xm="http://schemas.microsoft.com/office/excel/2006/main"><sheetData>${rows}</sheetData></xm:macrosheet>`
	)
}

async function ooxml(bytes: Uint8Array): Promise<XlmRead> {
	return readXlmOoxml(await OpcPackage.open(bytesSource(bytes)))
}

const WORKSHEET = strToU8(`<worksheet xmlns="${MAIN_NS}"><sheetData/></worksheet>`)

describe("XLM in OOXML workbooks", () => {
	it("lists xlMacrosheet and xlIntlMacrosheet sheets with their formulas", async () => {
		const bytes = workbookPackage({
			sheets: [
				["Sheet1", "rId1"],
				["Macro1", "rId2"],
				["Intl", "rId3"]
			],
			relationships: [
				["rId1", `${REL}worksheet`, "worksheets/sheet1.xml"],
				["rId2", `${MS_REL}xlMacrosheet`, "macrosheets/sheet1.xml"],
				["rId3", `${MS_REL}xlIntlMacrosheet`, "macrosheets/intl1.xml"]
			],
			parts: {
				"xl/worksheets/sheet1.xml": WORKSHEET,
				"xl/macrosheets/sheet1.xml": macroSheet(
					'<row r="1"><c r="A1"><f>EXEC("calc.exe")</f></c><c r="B1" t="s"><v>0</v></c></row>' +
						'<row r="3"><c r="A3"><f>HALT()</f></c><c><f>RETURN()</f></c></row>' +
						'<row><c r="$C$4"><f t="shared" ref="C4:C6" si="0">CHAR(65)</f></c></row>' +
						'<row r="5"><c r="C5"><f t="shared" si="0"/></c></row>'
				),
				"xl/macrosheets/intl1.xml": macroSheet('<row r="2"><c r="B2"><f>ALERT("x")</f></c></row>')
			}
		})
		const xlm = found(await ooxml(bytes))

		expect(xlm.autoNames).toEqual([])
		expect(xlm.sheets).toEqual([
			{
				name: "Macro1",
				formulas: [
					{ ref: "A1", formula: 'EXEC("calc.exe")' },
					{ ref: "A3", formula: "HALT()" },
					{ ref: "B3", formula: "RETURN()" },
					{ ref: "C4:C6", formula: "CHAR(65)" }
				]
			},
			{ name: "Intl", formulas: [{ ref: "B2", formula: 'ALERT("x")' }] }
		])
	})

	it("finds a macro sheet by content type, and one no sheet element names", async () => {
		const bytes = workbookPackage({
			sheets: [["Sheet1", "rId1"]],
			relationships: [
				["rId1", `${REL}worksheet`, "worksheets/sheet1.xml"],
				["rId2", `${REL}worksheet`, "worksheets/sheet2.xml"]
			],
			overrides: [["xl/worksheets/sheet2.xml", "application/vnd.ms-excel.intlmacrosheet+xml"]],
			parts: { "xl/worksheets/sheet1.xml": WORKSHEET, "xl/worksheets/sheet2.xml": macroSheet("") }
		})

		expect(found(await ooxml(bytes)).sheets).toEqual([{ name: "xl/worksheets/sheet2.xml", formulas: [] }])
	})

	it("lists Auto_Open names in any case, also without a macro sheet", async () => {
		const bytes = workbookPackage({
			sheets: [["Sheet1", "rId1"]],
			names: ["auto_OPEN", "_xlnm.Auto_Close", "Auto_Activate", "Print_Area", "Auto_Open2"],
			relationships: [["rId1", `${REL}worksheet`, "worksheets/sheet1.xml"]],
			parts: { "xl/worksheets/sheet1.xml": WORKSHEET }
		})
		const xlm = found(await ooxml(bytes))

		expect(xlm.sheets).toEqual([])
		expect(xlm.autoNames).toEqual(["auto_OPEN", "_xlnm.Auto_Close", "Auto_Activate", "Auto_Open2"])
	})

	it("finds nothing in a workbook without macro sheets or auto-run names, nor in another package", async () => {
		const plain = workbookPackage({
			sheets: [["Sheet1", "rId1"]],
			names: ["Print_Area"],
			relationships: [["rId1", `${REL}worksheet`, "worksheets/sheet1.xml"]],
			parts: { "xl/worksheets/sheet1.xml": WORKSHEET }
		})

		expect(await ooxml(plain)).toEqual({ kind: "none" })
		expect(await readXlm(bytesSource(plain))).toEqual({ kind: "none" })

		const docx = zipSync({
			"[Content_Types].xml": strToU8('<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>'),
			"_rels/.rels": rels([["rId1", `${REL}officeDocument`, "word/document.xml"]]),
			"word/document.xml": strToU8('<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"/>')
		})

		expect(await ooxml(docx)).toEqual({ kind: "none" })
	})

	it("decides from the main part's content type, never reading a document's or presentation's main part", async () => {
		for (const [type, part] of [
			["application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml", "word/document.xml"],
			["application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml", "ppt/presentation.xml"]
		] as const) {
			const bytes = zipSync({
				"[Content_Types].xml": contentTypes([[part, type]]),
				"_rels/.rels": rels([["rId1", `${REL}officeDocument`, part]]),
				// Malformed and over the size cap: either would make a read part unreadable.
				[part]: new Uint8Array(XLM_LIMITS.partBytes + 1).fill(0x3c)
			})

			expect(await ooxml(bytes), type).toEqual({ kind: "none" })
			expect(await readXlm(bytesSource(bytes)), type).toEqual({ kind: "none" })
		}

		// A workbook main part without a workbook content type is still a workbook, as Filen's xlsx opener reads it:
		// untyped (left to the xml Default), application/xml, unknown or parameterized.
		for (const mainType of [
			undefined,
			"application/xml",
			"application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml; x=1",
			"application/x-unknown"
		]) {
			const bytes = workbookPackage({
				sheets: [["Macro1", "rId1"]],
				names: ["Auto_Open"],
				relationships: [["rId1", `${MS_REL}xlMacrosheet`, "macrosheets/sheet1.xml"]],
				parts: { "xl/macrosheets/sheet1.xml": macroSheet('<row r="1"><c r="A1"><f>EXEC("calc")</f></c></row>') },
				mainType
			})
			const xlm = found(await ooxml(bytes))

			expect(xlm.autoNames, String(mainType)).toEqual(["Auto_Open"])
			expect(xlm.sheets, String(mainType)).toEqual([{ name: "Macro1", formulas: [{ ref: "A1", formula: 'EXEC("calc")' }] }])
			expect((await readXlm(bytesSource(bytes))).kind, String(mainType)).toBe("found")
		}

		// Template, macro-enabled and add-in workbooks, any case.
		for (const mainType of [
			"application/vnd.openxmlformats-officedocument.spreadsheetml.template.main+xml",
			"application/vnd.ms-excel.sheet.macroEnabled.main+xml",
			"application/vnd.ms-excel.template.macroEnabled.main+xml",
			"application/vnd.ms-excel.addin.macroEnabled.main+xml",
			"APPLICATION/VND.MS-EXCEL.SHEET.MACROENABLED.MAIN+XML"
		]) {
			const bytes = workbookPackage({
				sheets: [["Sheet1", "rId1"]],
				names: ["Auto_Open"],
				relationships: [["rId1", `${REL}worksheet`, "worksheets/sheet1.xml"]],
				parts: { "xl/worksheets/sheet1.xml": WORKSHEET },
				mainType
			})

			expect(found(await ooxml(bytes)).autoNames, mainType).toEqual(["Auto_Open"])
		}
	})

	it("lists a macro sheet whose part is malformed or missing without formulas, and refuses a malformed workbook", async () => {
		const bytes = workbookPackage({
			sheets: [
				["Bad", "rId1"],
				["Gone", "rId2"]
			],
			relationships: [
				["rId1", `${MS_REL}xlMacrosheet`, "macrosheets/sheet1.xml"],
				["rId2", `${MS_REL}xlMacrosheet`, "macrosheets/missing.xml"]
			],
			parts: { "xl/macrosheets/sheet1.xml": strToU8("<macrosheet><sheetData><row>") }
		})

		expect(found(await ooxml(bytes)).sheets).toEqual([
			{ name: "Bad", formulas: [] },
			{ name: "Gone", formulas: [] }
		])

		const broken = zipSync({
			"[Content_Types].xml": contentTypes([["xl/workbook.xml", XLSX_MAIN]]),
			"_rels/.rels": rels([["rId1", `${REL}officeDocument`, "xl/workbook.xml"]]),
			"xl/workbook.xml": strToU8(`<!DOCTYPE workbook [<!ENTITY a "b">]><workbook xmlns="${MAIN_NS}"/>`)
		})

		expect((await ooxml(broken)).kind).toBe("unreadable")
	})

	it("caps the formulas listed", async () => {
		const cells = Array.from({ length: XLM_LIMITS.formulas + 10 }, (_, k) => `<c><f>A${k}</f></c>`).join("")
		const bytes = workbookPackage({
			sheets: [["Macro1", "rId1"]],
			relationships: [["rId1", `${MS_REL}xlMacrosheet`, "macrosheets/sheet1.xml"]],
			parts: { "xl/macrosheets/sheet1.xml": macroSheet(`<row r="1">${cells}</row>`) }
		})

		expect(found(await ooxml(bytes)).sheets[0]!.formulas).toHaveLength(XLM_LIMITS.formulas)
	})
})

// --- xlsb ---

// A BIFF12 record: type and size as 7-bit variable-length integers.
function biff12(type: number, data: Uint8Array = new Uint8Array(0)): Uint8Array {
	const varint = (value: number, max: number): number[] => {
		const out: number[] = []

		do {
			out.push((value & 0x7f) | (value > 0x7f && out.length + 1 < max ? 0x80 : 0))
			value >>>= 7
		} while (value > 0)

		return out
	}

	return concat(Uint8Array.of(...varint(type, 2), ...varint(data.length, 4)), data)
}

function wide(text: string): Uint8Array {
	return concat(u32(text.length), utf16le(text))
}

// BrtBundleSh: hsState, iTabID, strRelID, strName.
function bundleSheet(name: string, id: string): Uint8Array {
	return biff12(156, concat(u32(0), u32(1), wide(id), wide(name)))
}

// BrtName: flags, chKey, itab, name, then the formula (left out).
function brtName(name: string, builtin = false): Uint8Array {
	return biff12(39, concat(u32(builtin ? 0x20 : 0), Uint8Array.of(0), u32(0xffffffff), wide(name)))
}

function xlsbPackage(records: readonly Uint8Array[], relationships: readonly (readonly [id: string, type: string, target: string])[]) {
	return zipSync({
		"[Content_Types].xml": strToU8(
			`<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="bin" ContentType="application/vnd.ms-excel.worksheet"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.bin" ContentType="${XLSB_MAIN}"/><Override PartName="/xl/macrosheets/sheet2.bin" ContentType="application/vnd.ms-excel.macrosheet"/></Types>`
		),
		"_rels/.rels": rels([["rId1", `${REL}officeDocument`, "xl/workbook.bin"]]),
		"xl/workbook.bin": concat(biff12(131), ...records, biff12(132)),
		"xl/_rels/workbook.bin.rels": rels(relationships),
		"xl/worksheets/sheet1.bin": new Uint8Array(8),
		"xl/macrosheets/sheet1.bin": new Uint8Array(8),
		"xl/macrosheets/sheet2.bin": new Uint8Array(8)
	})
}

describe("XLM in binary (xlsb) workbooks", () => {
	it("lists macro sheets by relationship or content type, by name, and auto-run names", async () => {
		const bytes = xlsbPackage(
			[
				bundleSheet("Sheet1", "rId1"),
				bundleSheet("Macro1", "rId2"),
				bundleSheet("Hidden", "rId3"),
				brtName("Print_Area", true),
				brtName("Auto_Open", true),
				brtName("auto_close_x")
			],
			[
				["rId1", `${REL}worksheet`, "worksheets/sheet1.bin"],
				["rId2", `${MS_REL}xlMacrosheet`, "macrosheets/sheet1.bin"],
				["rId3", `${REL}worksheet`, "macrosheets/sheet2.bin"]
			]
		)

		expect(found(await readXlm(bytesSource(bytes)))).toEqual({
			sheets: [
				{ name: "Macro1", formulas: [] },
				{ name: "Hidden", formulas: [] }
			],
			autoNames: ["Auto_Open", "auto_close_x"]
		})
	})

	it("finds nothing in a plain xlsb, and calls a malformed workbook.bin unreadable", async () => {
		const plain = xlsbPackage(
			[bundleSheet("Sheet1", "rId1"), brtName("Print_Area", true)],
			[["rId1", `${REL}worksheet`, "worksheets/sheet1.bin"]]
		)

		expect(await readXlm(bytesSource(plain))).toEqual({ kind: "none" })

		const relationships = [["rId1", `${REL}worksheet`, "worksheets/sheet1.bin"]] as const

		for (const records of [
			// A name longer than its record.
			[biff12(39, concat(u32(0), Uint8Array.of(0), u32(0), u32(1000)))],
			// A record type of more than two bytes.
			[Uint8Array.of(0x80, 0x80, 0x80, 0x01, 0x00)],
			// A record size past the end.
			[Uint8Array.of(0x01, 0x7f)]
		]) {
			expect((await readXlm(bytesSource(xlsbPackage(records, relationships)))).kind).toBe("unreadable")
		}

		// A sheet record laid out otherwise only loses the sheet's name.
		const odd = xlsbPackage(
			[biff12(156, concat(u32(0), u32(0), u32(1), wide("rId1"), wide("Macro1")))],
			[["rId1", `${MS_REL}xlMacrosheet`, "macrosheets/sheet1.bin"]]
		)

		expect(found(await readXlm(bytesSource(odd))).sheets).toEqual([{ name: "xl/macrosheets/sheet1.bin", formulas: [] }])
	})
})

// --- BIFF ---

function biffRecord(id: number, data: Uint8Array): Uint8Array {
	return concat(u16(id), u16(data.length), data)
}

function bof(version = 0x0600): Uint8Array {
	return biffRecord(0x0809, concat(u16(version), u16(0x0005), new Uint8Array(12)))
}

const EOF = biffRecord(0x000a, new Uint8Array(0))

// BoundSheet8: lbPlyPos, hsState, dt, then a ShortXLUnicodeString (BIFF8) or cch + bytes (BIFF5).
function boundSheet(name: string, dt: number, biff8 = true, hidden = 0): Uint8Array {
	const text = biff8 ? concat(Uint8Array.of(name.length, 0x01), utf16le(name)) : concat(Uint8Array.of(name.length), latin1(name))

	return biffRecord(0x0085, concat(u32(0), Uint8Array.of(hidden, dt), text))
}

// Lbl: flags, chKey, cch, cce, then 8 bytes, then the name (BIFF8: high-byte flag first).
function lbl(name: string | number, biff8 = true): Uint8Array {
	const builtin = typeof name === "number"
	const chars = builtin ? String.fromCharCode(name) : name
	const head = concat(u16(builtin ? 0x0020 : 0), Uint8Array.of(0, chars.length), u16(0), new Uint8Array(8))

	return biffRecord(0x0018, concat(head, biff8 ? concat(Uint8Array.of(0x00), latin1(chars)) : latin1(chars)))
}

async function xls(records: readonly Uint8Array[], stream = "Workbook"): Promise<CfbFile> {
	return CfbFile.open(bytesSource(await cfbBytes([{ path: [stream], bytes: concat(...records) }])))
}

describe("XLM in BIFF workbooks", () => {
	it("lists macro sheets (sheet type 1, hidden ones too) and built-in and named auto-run names", async () => {
		const cfb = await xls([
			bof(),
			boundSheet("Sheet1", 0),
			boundSheet("Macro1", 1, true, 2),
			boundSheet("Chart1", 2),
			lbl(0x01),
			lbl(0x06),
			lbl("auto_open_x"),
			lbl("Total"),
			lbl(0x0a),
			EOF,
			// A substream after the globals is not read.
			bof(),
			boundSheet("Later", 1),
			EOF
		])

		expect(found(await readXlmBiff(cfb))).toEqual({
			sheets: [{ name: "Macro1", formulas: [] }],
			autoNames: ["Auto_Open", "auto_open_x", "Auto_Activate"]
		})
	})

	it("reads BIFF5 (Book stream) names in the workbook codepage", async () => {
		const cfb = await xls(
			[bof(0x0500), biffRecord(0x0042, u16(1252)), boundSheet("Makroé", 1, false), lbl("AUTO_CLOSE", false), EOF],
			"Book"
		)

		expect(found(await readXlmBiff(cfb))).toEqual({ sheets: [{ name: "Makroé", formulas: [] }], autoNames: ["AUTO_CLOSE"] })
	})

	it("finds nothing in a workbook without macro sheets", async () => {
		expect(await readXlmBiff(await xls([bof(), boundSheet("Sheet1", 0), lbl(0x06), EOF]))).toEqual({ kind: "none" })
	})

	it("calls encrypted, cut and malformed streams unreadable without throwing", async () => {
		const filePass = biffRecord(0x002f, concat(u16(0), u16(0x1234), u16(0x5678)))

		expect(await readXlmBiff(await xls([bof(), filePass, boundSheet("Macro1", 1), EOF]))).toEqual({
			kind: "unreadable",
			reason: "The workbook is encrypted"
		})
		expect(
			found(await readXlmBiff(await xls([bof(), filePass, boundSheet("Macro1", 1), EOF]), { decrypted: true })).sheets
		).toHaveLength(1)

		const cut = concat(bof(), boundSheet("Macro1", 1))

		expect((await readXlmBiff(await xls([cut.subarray(0, cut.length - 3)]))).kind).toBe("unreadable")
		expect((await readXlmBiff(await xls([latin1("not a workbook stream")]))).kind).toBe("unreadable")
		expect((await readXlmBiff(await xls([bof(), biffRecord(0x0085, Uint8Array.of(0, 0, 0, 0, 0, 1, 40)), EOF]))).kind).toBe(
			"unreadable"
		)
		expect((await readXlmBiff(await xls([bof(), biffRecord(0x0018, new Uint8Array(4)), EOF]))).kind).toBe("unreadable")
	})

	it("dispatches compound files and zips from bytes", async () => {
		const bytes = await cfbBytes([{ path: ["Workbook"], bytes: concat(bof(), boundSheet("Macro1", 1), EOF) }])

		expect(found(await readXlm(bytesSource(bytes))).sheets).toEqual([{ name: "Macro1", formulas: [] }])
		expect(await readXlm(bytesSource(latin1("plain text")))).toEqual({ kind: "none" })
		expect((await readXlm(bytesSource(concat(latin1("PK\u0003\u0004"), new Uint8Array(64))))).kind).toBe("unreadable")
	})
})

// --- Corpus ---

const WORKBOOK_DIRS = ["xls", "xlt", "xlsx", "xlsm", "xltm", "xltx", "xlsb"].filter(dir => existsSync(join(CORPUS_DIR, dir)))
// Documents and presentations: never XLM, whatever their size or shape.
const OTHER_DIRS = ["docx", "docm", "dotx", "dotm", "pptx", "pptm", "potx", "potm", "ppsx", "ppsm"].filter(dir =>
	existsSync(join(CORPUS_DIR, dir))
)

describe.skipIf(WORKBOOK_DIRS.length === 0)("corpus workbooks", () => {
	it("read without throwing, and the known macro sheets are found", { timeout: 120_000 }, async () => {
		const results = new Map<string, XlmRead>()

		for (const dir of WORKBOOK_DIRS) {
			for (const name of readdirSync(join(CORPUS_DIR, dir))) {
				results.set(`${dir}/${name}`, await readXlm(bytesSource(new Uint8Array(readFileSync(join(CORPUS_DIR, dir, name))))))
			}
		}

		const poi60405 = results.get("xls/poi__60405.xls")

		if (poi60405 !== undefined) {
			expect(found(poi60405)).toEqual({ sheets: [{ name: "Macro1", formulas: [] }], autoNames: ["Auto_Open"] })
		}

		const xlmmacro = results.get("xlsm/poi__xlmmacro.xlsm")

		if (xlmmacro !== undefined) {
			expect(found(xlmmacro).sheets.map(sheet => sheet.name)).toEqual(["Macro1"])
		}

		for (const [path, result] of results) {
			if (path.startsWith("xlsb/")) {
				expect(result, path).toEqual({ kind: "none" })
			}
		}
	})
})

describe.skipIf(OTHER_DIRS.length === 0)("corpus documents and presentations", () => {
	it("have no XLM", { timeout: 300_000 }, async () => {
		for (const dir of OTHER_DIRS) {
			for (const name of readdirSync(join(CORPUS_DIR, dir))) {
				const result = await readXlm(bytesSource(new Uint8Array(readFileSync(join(CORPUS_DIR, dir, name)))))

				expect(result, `${dir}/${name}`).toEqual({ kind: "none" })
			}
		}
	})
})
