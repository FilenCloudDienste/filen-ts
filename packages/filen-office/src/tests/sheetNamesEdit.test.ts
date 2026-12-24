import { strFromU8, unzipSync } from "fflate"
import { describe, expect, it } from "vitest"
import { definedNameProblem, nameFromLabel } from "../core/sheet/definedNames"
import type { SheetCommandResult, SheetSessionApi, SheetTile } from "../core/sheet/protocol"
import { renameNameInFormula } from "../core/sheet/refs/formulaRefs"
import { pivotSource, renamePivotSourceName } from "../core/xlsx/refs/parts"
import { inThreadSheetHost } from "../dom/sheet/host"
import { buildXlsx } from "./oracles/sheet/synthetic"
import { odsBytes, odsContent, table } from "./odsFixtures"
import { cells, IMMEDIATE } from "./sheetSessionFixtures"

// Defined names defined, renamed, pointed elsewhere, deleted and made from labels (Excel's Name Manager, Define Name,
// the Name Box and Create from Selection).

describe("definedNameProblem", () => {
	it.each([
		["Rates", null],
		["_tax", null],
		["\\x", null],
		["Tax.Rate2", null],
		["Café", null],
		["Cafe\u0301", null],
		["ค่าเช่า", null],
		["हिन्दी", null],
		["می\u200cخواهم", null],
		["\u0301x", "invalid"],
		["\u200cx", "invalid"],
		["YTD2024", "reference"],
		["", "empty"],
		["x".repeat(256), "tooLong"],
		["2020", "invalid"],
		["My Name", "invalid"],
		["A1", "reference"],
		["xfd1048576", "reference"],
		["R", "reference"],
		["c", "reference"],
		["R1C1", "reference"],
		["RC", "reference"],
		["TRUE", "reference"],
		["_xlnm.Print_Area", "reserved"]
	])("%s: %s", (name, problem) => {
		expect(definedNameProblem(name)).toBe(problem)
	})
})

describe("nameFromLabel", () => {
	it.each([
		["Sales", "Sales"],
		["Unit price", "Unit_price"],
		["2020", "_2020"],
		["Q1", "_Q1"],
		["  ", null],
		["a-b", "a_b"],
		["ค่าเช่า", "ค่าเช่า"],
		["पिता जी", "पिता_जी"],
		["می\u200cخواهم", "می\u200cخواهم"],
		["\u0301x", "_x"],
		["Cafe\u0301", "Cafe\u0301"],
		["\u2764\ufe0f Likes", "___Likes"],
		["Sales \u2600\ufe0f", "Sales___"],
		["\u2139\ufe0f Info", "\u2139__Info"],
		["1\ufe0f\u20e3 First", "_1___First"],
		["\u{1f468}\u200d\u{1f469}\u200d\u{1f467} Family", "______Family"]
	])("%s: %s", (label, name) => {
		expect(nameFromLabel(label)).toBe(name)
	})

	it("cuts a long label to a name's length", () => {
		expect(nameFromLabel("x".repeat(40_000))).toBe("x".repeat(255))
		expect(nameFromLabel("1".repeat(40_000))).toBe(`_${"1".repeat(254)}`)
	})
})

describe("renameNameInFormula", () => {
	const workbook = { from: "Rates", to: "Prices", scope: null, hidden: (sheet: string) => sheet === "Hiding" }

	it("renames each reference to a workbook name, whatever its case", () => {
		expect(renameNameInFormula("SUM(Rates)+rates*2", "S", workbook)).toBe("SUM(Prices)+Prices*2")
	})

	it("leaves strings, longer names, functions, tables, errors and other workbooks' names", () => {
		expect(renameNameInFormula('"Rates"&RatesX&Rates.Old&Rates[Col]&[1]!Rates&[1]Sheet!Rates&#NAME?', "S", workbook)).toBe(
			'"Rates"&RatesX&Rates.Old&Rates[Col]&[1]!Rates&[1]Sheet!Rates&#NAME?'
		)
		expect(renameNameInFormula("SUM(Sum)+sum(1)", "S", { ...workbook, from: "Sum", to: "Total" })).toBe("SUM(Total)+sum(1)")
	})

	it("renames each call of a name holding a LAMBDA", () => {
		expect(renameNameInFormula("MyFn(2)+MyFn+myfn (3)", "S", { ...workbook, from: "MyFn", to: "NewFn" })).toBe(
			"NewFn(2)+NewFn+NewFn (3)"
		)
	})

	it("leaves a workbook name a sheet's own name of the same name hides there", () => {
		expect(renameNameInFormula("Rates", "Hiding", workbook)).toBe("Rates")
		expect(renameNameInFormula("Rates+Hiding!Rates+'Other one'!Rates", "S", workbook)).toBe("Prices+Hiding!Rates+'Other one'!Prices")
	})

	it("renames a sheet's own name on that sheet and where it names the sheet", () => {
		const local = { from: "Rates", to: "Prices", scope: "My Sheet", hidden: () => false }

		expect(renameNameInFormula("Rates", "My Sheet", local)).toBe("Prices")
		expect(renameNameInFormula("Rates", "S", local)).toBe("Rates")
		expect(renameNameInFormula("'My Sheet'!Rates+Rates", "S", local)).toBe("'My Sheet'!Prices+Rates")
	})

	it("renames in a formula of no sheet only a workbook name", () => {
		expect(renameNameInFormula("Rates*2", null, workbook)).toBe("Prices*2")
		expect(renameNameInFormula("Rates*2", null, { ...workbook, scope: "S" })).toBe("Rates*2")
	})
})

describe("renamePivotSourceName", () => {
	it("names a pivot cache's named source anew", () => {
		const cache = (source: string): Uint8Array =>
			new TextEncoder().encode(
				`<pivotCacheDefinition xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><cacheSource type="worksheet"><worksheetSource ${source}/></cacheSource></pivotCacheDefinition>`
			)

		expect(pivotSource(renamePivotSourceName(cache('name="Rates"'), "Prices", "p"), "p")?.name).toBe("Prices")

		const ranged = cache('ref="A1:B4" sheet="S"')

		expect(renamePivotSourceName(ranged, "Prices", "p")).toBe(ranged)
	})
})

describe("names in a workbook", () => {
	async function open(definedNames?: string) {
		const bytes = buildXlsx({
			sheets: [
				{
					name: "S",
					body:
						'<sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>Price</t></is></c><c r="B1" t="inlineStr"><is><t>Unit qty</t></is></c>' +
						'<c r="D1"><f>SUM(Rates)</f><v>6</v></c><c r="E1" t="e"><f>Total*2</f><v>#NAME?</v></c></row>' +
						'<row r="2"><c r="A2"><v>1</v></c><c r="B2"><v>10</v></c></row>' +
						'<row r="3"><c r="A3"><v>2</v></c><c r="B3"><v>20</v></c></row>' +
						'<row r="4"><c r="A4"><v>3</v></c><c r="B4"><v>30</v></c></row></sheetData>'
				},
				{ name: "T", body: '<sheetData><row r="1"><c r="A1"><f>INDEX(Rates,1)</f><v>1</v></c></row></sheetData>' }
			],
			application: { name: "Microsoft Excel", version: "16.0300" },
			calcPr: 'calcId="191029"',
			...(definedNames !== undefined && { definedNames })
		})
		const result = await inThreadSheetHost().open(bytes, { kind: "xlsx", slicing: IMMEDIATE }, () => undefined)

		if (result.kind !== "opened") throw new Error(`expected an open, got ${result.kind}`)

		await result.session.intent()

		return { session: result.session, sheet: result.info.sheets[0]?.id ?? 0, other: result.info.sheets[1]?.id ?? 0 }
	}

	async function texts(session: SheetSessionApi, sheet: number, cells: readonly string[]): Promise<string[]> {
		const { tiles } = await session.tiles(sheet, Uint32Array.of(0, 0))
		const tile = tiles[0] as SheetTile

		return cells.map(cell => {
			const position = ((Number(cell.slice(1)) - 1) << 5) | (cell.charCodeAt(0) - 65)

			for (let i = 0; i < tile.count; i++) {
				if (tile.positions[i] !== position) continue

				const text = tile.texts[i] ?? -1

				return text < 0 ? "" : (tile.strings[text] ?? "")
			}

			return ""
		})
	}

	function ok(result: SheetCommandResult): void {
		if (!result.ok) throw new Error(`refused: ${result.refusal.reason} ${result.refusal.detail ?? ""}`)
	}

	function refusal(result: SheetCommandResult): string {
		return result.ok ? "ok" : `${result.refusal.reason}:${result.refusal.detail ?? ""}`
	}

	async function saved(session: SheetSessionApi): Promise<Record<string, string>> {
		const result = await session.save()

		if (!result.ok) throw new Error(result.reason)

		const files = unzipSync(result.bytes)
		const out: Record<string, string> = {}

		for (const [name, bytes] of Object.entries(files)) if (name.endsWith(".xml")) out[name] = strFromU8(bytes)

		return out
	}

	const RATES = '<definedName name="Rates">S!$A$2:$A$4</definedName>'

	it("defines a name what read #NAME? then calculates with, and takes it back on undo", async () => {
		const { session, sheet } = await open(RATES)

		ok(await session.command({ type: "names.define", name: "Total", scope: null, formula: "=S!$D$1" }))
		expect(await texts(session, sheet, ["E1"])).toEqual(["12"])
		expect(await session.query("names.list", {})).toContainEqual({ name: "Total", sheet: null, formula: "S!$D$1" })

		const files = await saved(session)

		expect(files["xl/workbook.xml"]).toContain('<definedName name="Total">S!$D$1</definedName>')

		ok(await session.undo())
		expect(await texts(session, sheet, ["E1"])).toEqual(["#NAME?"])
		expect((await session.query("names.list", {})).map(name => name.name)).toEqual(["Rates"])
		session.close()
	})

	it("refuses a name a scope holds, one that reads as a cell and a formula that does not read", async () => {
		const { session, sheet } = await open(RATES)

		expect(refusal(await session.command({ type: "names.define", name: "rates", scope: null, formula: "S!$A$1" }))).toBe(
			"definedName:taken"
		)
		expect(refusal(await session.command({ type: "names.define", name: "B2", scope: null, formula: "S!$A$1" }))).toBe(
			"definedName:reference"
		)
		expect(refusal(await session.command({ type: "names.define", name: "Fine", scope: null, formula: "=SUM(" }))).toBe("formula:")
		// A sheet's own name of the same name is another name.
		ok(await session.command({ type: "names.define", name: "Rates", scope: sheet, formula: "S!$B$2:$B$4" }))
		session.close()
	})

	it("renames a name in every formula that reads it, and back on undo", async () => {
		const { session, sheet, other } = await open(RATES)

		ok(
			await session.command({
				type: "names.define",
				name: "Prices",
				scope: null,
				formula: "S!$A$2:$A$4",
				replaces: { name: "Rates", scope: null }
			})
		)
		expect(await texts(session, sheet, ["D1"])).toEqual(["6"])
		expect(await session.query("names.list", {})).toEqual([{ name: "Prices", sheet: null, formula: "S!$A$2:$A$4" }])

		let files = await saved(session)

		expect(files["xl/worksheets/sheet1.xml"]).toContain("<f>SUM(Prices)</f>")
		expect(files["xl/worksheets/sheet2.xml"]).toContain("<f>INDEX(Prices,1)</f>")
		expect(files["xl/workbook.xml"]).toContain('<definedName name="Prices">S!$A$2:$A$4</definedName>')

		ok(await session.undo())
		files = await saved(session)
		expect(files["xl/worksheets/sheet1.xml"]).toContain("<f>SUM(Rates)</f>")
		expect(files["xl/worksheets/sheet2.xml"]).toContain("<f>INDEX(Rates,1)</f>")

		ok(await session.redo())
		expect(await texts(session, other, ["A1"])).toEqual(["1"])
		session.close()
	})

	it("points a name elsewhere and recalculates what reads it", async () => {
		const { session, sheet } = await open(RATES)

		ok(
			await session.command({
				type: "names.define",
				name: "Rates",
				scope: null,
				formula: "S!$B$2:$B$4",
				replaces: { name: "Rates", scope: null }
			})
		)
		expect(await texts(session, sheet, ["D1"])).toEqual(["60"])
		ok(await session.undo())
		expect(await texts(session, sheet, ["D1"])).toEqual(["6"])
		session.close()
	})

	it("deletes a name: what read it reads #NAME?", async () => {
		const { session, sheet } = await open(RATES)

		ok(await session.command({ type: "names.delete", names: [{ name: "Rates", scope: null }] }))
		expect(await texts(session, sheet, ["D1"])).toEqual(["#NAME?"])
		expect(await session.query("names.list", {})).toEqual([])
		expect((await saved(session))["xl/workbook.xml"]).not.toContain("definedName")

		ok(await session.undo())
		expect(await texts(session, sheet, ["D1"])).toEqual(["6"])
		expect(refusal(await session.command({ type: "names.delete", names: [{ name: "Gone", scope: null }] }))).toBe("definedName:missing")
		session.close()
	})

	const LAMBDA = '<definedName name="MyFn">_xlfn.LAMBDA(_xlpm.x,_xlpm.x*2)</definedName>'

	async function openLambda() {
		const bytes = buildXlsx({
			sheets: [{ name: "S", body: '<sheetData><row r="1"><c r="A1"><f>MyFn(3)+1</f><v>7</v></c></row></sheetData>' }],
			application: { name: "Microsoft Excel", version: "16.0300" },
			calcPr: 'calcId="191029"',
			definedNames: LAMBDA
		})
		const result = await inThreadSheetHost().open(bytes, { kind: "xlsx", slicing: IMMEDIATE }, () => undefined)

		if (result.kind !== "opened") throw new Error(`expected an open, got ${result.kind}`)

		await result.session.intent()

		return { session: result.session, sheet: result.info.sheets[0]?.id ?? 0 }
	}

	it("renames a name holding a LAMBDA in every call of it", async () => {
		const { session, sheet } = await openLambda()

		ok(
			await session.command({
				type: "names.define",
				name: "NewFn",
				scope: null,
				formula: "_xlfn.LAMBDA(_xlpm.x,_xlpm.x*2)",
				replaces: { name: "MyFn", scope: null }
			})
		)
		expect(await texts(session, sheet, ["A1"])).toEqual(["7"])
		expect((await saved(session))["xl/worksheets/sheet1.xml"]).toContain("<f>NewFn(3)+1</f>")
		session.close()
	})

	it("deletes a name holding a LAMBDA: each call of it reads #NAME?", async () => {
		const { session, sheet } = await openLambda()

		ok(await session.command({ type: "names.delete", names: [{ name: "MyFn", scope: null }] }))
		expect(await texts(session, sheet, ["A1"])).toEqual(["#NAME?"])
		ok(await session.undo())
		expect(await texts(session, sheet, ["A1"])).toEqual(["7"])
		session.close()
	})

	it("makes names from a selection's top row", async () => {
		const { session, sheet } = await open(RATES)

		ok(
			await session.command({
				type: "names.fromSelection",
				sheet,
				range: { startRow: 0, startCol: 0, endRow: 3, endCol: 1 },
				top: true,
				left: false,
				bottom: false,
				right: false
			})
		)
		expect(await session.query("names.list", {})).toEqual([
			{ name: "Rates", sheet: null, formula: "S!$A$2:$A$4" },
			{ name: "Price", sheet: null, formula: "S!$A$2:$A$4" },
			{ name: "Unit_qty", sheet: null, formula: "S!$B$2:$B$4" }
		])
		ok(await session.undo())
		expect(await session.query("names.list", {})).toHaveLength(1)
		expect(
			refusal(
				await session.command({
					type: "names.fromSelection",
					sheet,
					range: { startRow: 4, startCol: 4, endRow: 6, endCol: 6 },
					top: true,
					left: false,
					bottom: false,
					right: false
				})
			)
		).toBe("definedName:labels")
		session.close()
	})

	it("makes a name of each label that differs only in its vowel signs", async () => {
		const { session, sheet } = await open()

		ok(
			await session.command({
				type: "cells.set",
				sheet,
				cells: cells([
					[0, 0, "पिता"],
					[0, 1, "पीता"],
					[0, 3, "=SUM(पीता)"]
				])
			})
		)
		ok(
			await session.command({
				type: "names.fromSelection",
				sheet,
				range: { startRow: 0, startCol: 0, endRow: 3, endCol: 1 },
				top: true,
				left: false,
				bottom: false,
				right: false
			})
		)
		expect(await session.query("names.list", {})).toEqual([
			{ name: "पिता", sheet: null, formula: "S!$A$2:$A$4" },
			{ name: "पीता", sheet: null, formula: "S!$B$2:$B$4" }
		])
		expect(await texts(session, sheet, ["D1"])).toEqual(["60"])
		session.close()
	})

	it("makes names from top and left labels, leaving the corner cell out", async () => {
		const { session, sheet } = await open()

		ok(
			await session.command({
				type: "names.fromSelection",
				sheet,
				range: { startRow: 0, startCol: 0, endRow: 3, endCol: 1 },
				top: true,
				left: true,
				bottom: false,
				right: false
			})
		)
		expect(await session.query("names.list", {})).toEqual([
			{ name: "Unit_qty", sheet: null, formula: "S!$B$2:$B$4" },
			{ name: "_1", sheet: null, formula: "S!$B$2" },
			{ name: "_2", sheet: null, formula: "S!$B$3" },
			{ name: "_3", sheet: null, formula: "S!$B$4" }
		])
		session.close()
	})

	it("makes names from bottom and right labels, leaving the corner cell out", async () => {
		const { session, sheet } = await open()

		ok(
			await session.command({
				type: "names.fromSelection",
				sheet,
				range: { startRow: 0, startCol: 0, endRow: 3, endCol: 1 },
				top: false,
				left: false,
				bottom: true,
				right: true
			})
		)
		expect(await session.query("names.list", {})).toEqual([
			{ name: "_3", sheet: null, formula: "S!$A$1:$A$3" },
			{ name: "Unit_qty", sheet: null, formula: "S!$A$1" },
			{ name: "_10", sheet: null, formula: "S!$A$2" },
			{ name: "_20", sheet: null, formula: "S!$A$3" }
		])
		session.close()
	})

	it("points a workbook name a label makes again at the label's cells, and back on undo", async () => {
		const { session, sheet } = await open(`${RATES}<definedName name="price">S!$Z$1</definedName>`)

		ok(
			await session.command({
				type: "names.fromSelection",
				sheet,
				range: { startRow: 0, startCol: 0, endRow: 3, endCol: 0 },
				top: true,
				left: false,
				bottom: false,
				right: false
			})
		)
		expect(await session.query("names.list", {})).toEqual([
			{ name: "Rates", sheet: null, formula: "S!$A$2:$A$4" },
			{ name: "price", sheet: null, formula: "S!$A$2:$A$4" }
		])
		ok(await session.undo())
		expect(await session.query("names.list", {})).toContainEqual({ name: "price", sheet: null, formula: "S!$Z$1" })
		session.close()
	})
})

describe("names in an OpenDocument spreadsheet", () => {
	it("saves a name defined, renamed and the formulas that read it", async () => {
		const cell = (value: number): string =>
			`<table:table-row><table:table-cell office:value-type="float" office:value="${String(value)}"><text:p>${String(value)}</text:p></table:table-cell></table:table-row>`
		const bytes = odsBytes({
			body:
				table(
					"S",
					`${cell(1)}${cell(2)}<table:table-row><table:table-cell table:formula="of:=SUM(Rates)" office:value-type="float" office:value="3"><text:p>3</text:p></table:table-cell></table:table-row>`
				) +
				'<table:named-expressions><table:named-range table:name="Rates" table:base-cell-address="$S.$A$1" table:cell-range-address="$S.$A$1:.$A$2"/></table:named-expressions>'
		})
		const result = await inThreadSheetHost().open(bytes, { kind: "ods", slicing: IMMEDIATE }, () => undefined)

		if (result.kind !== "opened") throw new Error(result.kind)

		const { session } = result

		await session.intent()

		const renamed = await session.command({
			type: "names.define",
			name: "Prices",
			scope: null,
			formula: "S!$A$1:$A$2",
			replaces: { name: "Rates", scope: null }
		})
		const defined = await session.command({ type: "names.define", name: "First", scope: null, formula: "S!$A$1" })

		expect([renamed.ok, defined.ok]).toEqual([true, true])

		const saved = await session.save()

		if (!saved.ok) throw new Error(saved.reason)

		const content = odsContent(saved.bytes)

		expect(content).toContain('table:formula="of:=SUM(Prices)"')
		expect(content).toContain('table:name="Prices"')
		expect(content).toContain('table:name="First"')
		expect(content).not.toContain('table:name="Rates"')
		session.close()
	})
})
