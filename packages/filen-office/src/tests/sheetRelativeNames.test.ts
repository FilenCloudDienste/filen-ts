import { strFromU8, unzipSync } from "fflate"
import { describe, expect, it } from "vitest"
import type { SheetCommandResult, SheetSessionApi, SheetTile } from "../core/sheet/protocol"
import {
	absoluteReferences,
	definedNameAt,
	holdsRelativeReference,
	positionedNames,
	qualifyReferences,
	readsBeforeFirstCell,
	relativeNameAt,
	ruleFormulaAt
} from "../core/sheet/refs/formulaRefs"
import { FormulaShift } from "../core/xlsx/refs/formulas"
import { inThreadSheetHost } from "../dom/sheet/host"
import { buildXlsx } from "./oracles/sheet/synthetic"
import { odsBytes, table } from "./odsFixtures"
import { IMMEDIATE } from "./sheetSessionFixtures"
import { budget, cpuMs } from "./timing"

// Defined names holding relative references (no $), which Excel and LibreOffice read against the cell of each
// formula using them. SpreadsheetML stores them as read from A1.

describe("relative name references", () => {
	it.each([
		["S!A1", true],
		["S!$A1", true],
		["S!$A$1:$A9", true],
		["S!A:A", true],
		["S!1:1", true],
		["S!$A$1", false],
		["S!$A$1:$B$9", false],
		["S!$A:$A", false],
		["S!$1:$1", false],
		["[1]S!A1", false],
		["SUM(S!$A$1:$A$3)*2", false],
		['"A1"&S!$B$2', false]
	])("%s: %s", (formula, relative) => {
		expect(holdsRelativeReference(formula)).toBe(relative)
	})

	it("moves only the relative parts, wrapping past the grid's edges", () => {
		expect(relativeNameAt("S!A1", 2, 1)).toBe("S!B3")
		expect(relativeNameAt("S!$A1:A$2", 4, 2)).toBe("S!$A5:C$2")
		expect(relativeNameAt("S!XFD1", 0, 1)).toBe("S!A1")
		expect(relativeNameAt("S!A1048576", 3, 0)).toBe("S!A3")
		expect(relativeNameAt("S!B2", -2, -3)).toBe("S!XFC1048576")
		expect(relativeNameAt("S!A:A", 9, 2)).toBe("S!C:C")
		expect(relativeNameAt("S!1:1", 9, 2)).toBe("S!10:10")
		expect(relativeNameAt("'My data'!A1", 1, 1)).toBe("'My data'!B2")
	})

	it.each([
		["$A$1:$A$2", "'My data'!$A$1:$A$2"],
		["A1,$B:$B,3:4", "'My data'!A1,'My data'!$B:$B,'My data'!3:4"],
		["OFFSET($A$1,0,0,COUNTA(Other!$A:$A),1)", "OFFSET('My data'!$A$1,0,0,COUNTA(Other!$A:$A),1)"],
		["_xlfn.ANCHORARRAY($A$1)", "_xlfn.ANCHORARRAY('My data'!$A$1)"],
		["Other!A1+'Two words'!B2+Jan:Mar!C3", "Other!A1+'Two words'!B2+Jan:Mar!C3"],
		["[1]S!A1+'[2]My data'!A1", "[1]S!A1+'[2]My data'!A1"],
		["!A1+!$B$2:$B$3", "!A1+!$B$2:$B$3"],
		["#REF!$A$1", "#REF!$A$1"],
		['"A1!"&LOG10(5)&Table1[A1]&Rates*0.2', '"A1!"&LOG10(5)&Table1[A1]&Rates*0.2'],
		['"!"&A1', "\"!\"&'My data'!A1"],
		["_xlfn.LAMBDA(x,x+1)", "_xlfn.LAMBDA(x,x+1)"]
	])("gives only the references without a sheet one: %s", (formula, qualified) => {
		expect(qualifyReferences(formula, "My data")).toBe(qualified)
	})

	it("reads a built-in name's references as written, any other name's from the cell", () => {
		expect(definedNameAt({ name: "Total", formula: "S!A1:$B2" }, 2, 1)).toBe("S!B3:$B4")
		expect(definedNameAt({ name: "Print_Area", formula: "S!A1" }, 2, 1)).toBe("S!B3")

		for (const name of ["_xlnm.Print_Area", "_XLNM.Print_Titles", "_xlnm.Criteria"]) {
			expect(definedNameAt({ name, formula: "S!A1:$B2" }, 2, 1)).toBe("S!A1:$B2")
		}
	})

	it.each([
		["'My data'!A1:$C10", "'My data'!$A$1:$C$10"],
		["S!A:B,S!1:2,S!D5", "S!$A:$B,S!$1:$2,S!$D$5"],
		["OFFSET(S!A1,0,0,COUNTA(S!$A:$A),1)", "OFFSET(S!$A$1,0,0,COUNTA(S!$A:$A),1)"],
		["[1]S!A1", "[1]S!A1"],
		["S!$A$1", "S!$A$1"]
	])("makes references absolute: %s", (formula, absolute) => {
		expect(absoluteReferences(formula)).toBe(absolute)
	})

	it.each([
		["S!B2:B10", false],
		["S!A1:A1048576", false],
		["S!A:B", false],
		["S!$XFD$1048576", false],
		["S!$XFC1:$XFD9", false],
		["[1]S!XFD1", false],
		// B2:B10, $A$1:B2, B$2:B$10 and B:B as typed at D5 or D20.
		["S!XFC1048574:XFC6", true],
		["S!XFC1048559:XFC1048567", true],
		["S!$A$1:XFC1048574", true],
		["S!XFC$2:XFC$10", true],
		["S!XFC:XFC", true]
	])("%s refers to cells before the first row or column: %s", (formula, before) => {
		expect(readsBeforeFirstCell(formula)).toBe(before)
	})

	it("reads a rule's formula against its cell likewise, moving references into other workbooks too", () => {
		expect(ruleFormulaAt("B10>=B9", -9, 0)).toBe("B1>=B1048576")
		expect(ruleFormulaAt("B1>=B1048576", 9, 0)).toBe("B10>=B9")
		expect(ruleFormulaAt("$B2<>$A1", -1, -1)).toBe("$B1<>$A1048576")
		expect(ruleFormulaAt("SUM(B8:B10)", -9, 0)).toBe("SUM(B1048575:B1)")
		expect(ruleFormulaAt("SUM(B1048575:B1)", 9, 0)).toBe("SUM(B8:B10)")
		expect(ruleFormulaAt("[1]S!A1>$A$1", -1, -1)).toBe("[1]S!XFD1048576>$A$1")
		expect(ruleFormulaAt("A1>A:A", 0, 1)).toBe("B1>B:B")
	})

	it("keeps an anchored formula's reference round the grid's edge at its offset", () => {
		const still = (row: number, col: number) => ({ was: { row, col }, now: { row, col } })
		const shifted = (type: "insert" | "delete", axis: "rows" | "cols", at: number, count: number): FormulaShift =>
			new FormulaShift({ kind: "axis", target: "Data", shift: { type, axis, at, count } })
		const insertRow = shifted("insert", "rows", 4, 1)
		const insertCol = shifted("insert", "cols", 0, 2)
		const deleteRow = shifted("delete", "rows", 4, 1)

		expect(insertRow.shiftAnchored("B1>=B1048576+$B$9", "Data", 0, 0, still(0, 1))).toBe("B1>=B1048576+$B$10")
		expect(deleteRow.shiftAnchored("Data!B1>=Data!B1048576", "Data", 0, 0, still(0, 1))).toBe("Data!B1>=Data!B1048576")
		expect(insertRow.shiftAnchored("SUM(B1048575:B2)", "Data", 0, 0, still(0, 1))).toBe("SUM(B1048575:B2)")
		expect(insertCol.shiftAnchored("A1>XFD1", "Data", 0, 0, { was: { row: 0, col: 0 }, now: { row: 0, col: 2 } })).toBe("C1>B1")
		// A range down to the last row is no wrapped one, nor is a reference to another sheet or an absolute one.
		expect(insertRow.shiftAnchored("COUNTIF(A2:A1048576,A2)", "Data", 0, 0, still(1, 0))).toBe("COUNTIF(A2:A1048576,A2)")
		expect(deleteRow.shiftAnchored("$B$1048576+Other!B1048576", "Data", 0, 0, still(0, 1))).toBe("$B$1048575+Other!B1048576")
	})

	it("spells names in place: a reference bare, anything else in parentheses, through names read in turn", () => {
		const names: Record<string, { formula: string; scope: string | null }> = {
			LEFT: { formula: "S!XFD1", scope: null },
			TWICE: { formula: "Left*2", scope: null },
			PAIR: { formula: "S!A1:B1", scope: null }
		}
		const definition = (upper: string): { formula: string; scope: string | null } | undefined => names[upper]

		expect(positionedNames("Left+SUM(Pair)", "S", 2, 3, definition)).toBe("S!C3+SUM(S!D3:E3)")
		expect(positionedNames("Twice", "S", 4, 1, definition)).toBe("(S!A5*2)")
		expect(positionedNames("S!Left", "S", 0, 2, definition)).toBe("S!B1")
		expect(positionedNames('"Left"&LEFT("ab",1)&Rates', "S", 0, 2, definition)).toBe('"Left"&LEFT("ab",1)&Rates')
	})

	it("gives null for names reading one another without end", () => {
		const names: Record<string, { formula: string; scope: string | null }> = {
			A: { formula: "B+S!A1", scope: null },
			B: { formula: "A", scope: null }
		}

		expect(positionedNames("A*2", "S", 1, 1, upper => names[upper])).toBeNull()
	})

	it("gives null for names spelling more text than any formula is given", () => {
		// Each name reads the one before twice: the text doubles with each.
		const names = new Map<string, { formula: string; scope: string | null }>([["NM_0", { formula: "S!XFD1", scope: null }]])

		// 30 levels: within the depth names may nest, so only the text budget stops it.
		for (let i = 1; i <= 30; i++) names.set(`NM_${String(i)}`, { formula: `NM_${String(i - 1)}+NM_${String(i - 1)}`, scope: null })

		const started = cpuMs()

		expect(positionedNames("NM_30", "S", 1, 1, upper => names.get(upper))).toBeNull()
		expect(cpuMs() - started).toBeLessThan(budget(2000))
		expect(positionedNames("NM_4", "S", 1, 1, upper => names.get(upper))).not.toBeNull()
	})

	it("keeps a stored name's relative ends as written through an edit, moving its absolute ones", () => {
		const insertCol = new FormulaShift({ kind: "axis", target: "S", shift: { type: "insert", axis: "cols", at: 0, count: 1 } })
		const deleteCol = new FormulaShift({ kind: "axis", target: "S", shift: { type: "delete", axis: "cols", at: 0, count: 1 } })
		const insertRow = new FormulaShift({ kind: "axis", target: "S", shift: { type: "insert", axis: "rows", at: 0, count: 2 } })
		const band = new FormulaShift({
			kind: "axis",
			target: "S",
			shift: { type: "insert", axis: "cols", at: 0, count: 1, band: { start: 0, end: 5 } }
		})

		expect(insertCol.shiftName("S!$A1:B1", null)).toBe("S!$B1:B1")
		expect(insertCol.shiftName("S!B1:$C1", null)).toBe("S!B1:$D1")
		expect(insertCol.shiftName("S!A1:B1", null)).toBe("S!A1:B1")
		expect(insertCol.shiftName("S!$A$1:$B$1", null)).toBe("S!$B$1:$C$1")
		expect(insertCol.shiftName("S!A$1:B$1", null)).toBe("S!A$1:B$1")
		expect(insertRow.shiftName("S!$A1:B$1", null)).toBe("S!$A1:B$3")
		expect(band.shiftName("S!$A1:B1", null)).toBe("S!$B1:B1")
		// The absolute end deleted with everything up to the relative one: what is left of it.
		expect(deleteCol.shiftName("S!$A1:C1", null)).toBe("S!$A1:C1")
		expect(deleteCol.shiftName("S!$B1:C1", null)).toBe("S!$A1:C1")
		expect(deleteCol.shiftName("S!$B1:A1", null)).toBe("S!$A1:A1")
		// The relative end is an offset, not a column the delete could take: the range keeps what is left of it.
		expect(deleteCol.shiftName("S!$A1:A1", null)).toBe("S!$A1:A1")
		expect(deleteCol.shiftName("S!A1:$A1", null)).toBe("S!A1:$A1")
		expect(deleteCol.shiftName("S!$A$1:A1", null)).toBe("S!$A$1:A1")
		expect(deleteCol.shiftName("S!$C1:A1", null)).toBe("S!$B1:A1")
		expect(
			new FormulaShift({ kind: "axis", target: "S", shift: { type: "delete", axis: "rows", at: 0, count: 1 } }).shiftName(
				"S!A$1:A1",
				null
			)
		).toBe("S!A$1:A1")
		expect(
			new FormulaShift({
				kind: "axis",
				target: "S",
				shift: { type: "delete", axis: "cols", at: 0, count: 1, band: { start: 0, end: 5 } }
			}).shiftName("S!$A1:A1", null)
		).toBe("S!$A1:A1")
		expect(deleteCol.shiftName("S!$A$1", null)).toBe("S!#REF!")
	})
})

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

describe("formulas reading relative names", () => {
	// Left: the cell one column left of the formula's. Pair: the two cells two and one column left. Twice: Left read
	// through another name. Local: T's own name for the cell above, hiding the workbook's (Left) nowhere.
	const NAMES =
		'<definedName name="Left">S!XFD1</definedName>' +
		'<definedName name="Pair">S!XFC1:XFD1</definedName>' +
		'<definedName name="Twice">Left*2</definedName>' +
		'<definedName name="Up" localSheetId="1">T!A1048576</definedName>' +
		'<definedName name="Mixed">S!$A1</definedName>'

	async function open() {
		const bytes = buildXlsx({
			sheets: [
				{
					name: "S",
					body:
						'<sheetData><row r="1"><c r="A1"><v>1</v></c><c r="B1"><v>2</v></c><c r="C1"><f>SUM(Pair)</f><v>0</v></c></row>' +
						'<row r="2"><c r="A2"><v>5</v></c><c r="B2"><f>Left*10</f><v>0</v></c><c r="C2"><f>Twice</f><v>0</v></c><c r="D2"><f>INDIRECT("Left")</f><v>42</v></c></row></sheetData>'
				},
				{
					name: "T",
					body: '<sheetData><row r="1"><c r="A1"><v>7</v></c></row><row r="2"><c r="A2"><f>Up+1</f><v>0</v></c></row></sheetData>'
				}
			],
			application: { name: "Microsoft Excel", version: "16.0300" },
			// Recalculated on open: the stored results (0) are not what the names read.
			calcPr: 'calcId="191029" fullCalcOnLoad="1"',
			definedNames: NAMES
		})
		const result = await inThreadSheetHost().open(bytes, { kind: "xlsx", slicing: IMMEDIATE }, () => undefined)

		if (result.kind !== "opened") throw new Error(`expected an open, got ${result.kind}`)

		await result.session.intent()

		return { session: result.session, s: result.info.sheets[0]?.id ?? 0, t: result.info.sheets[1]?.id ?? 1 }
	}

	it("calculates each against its own cell, and again when what it reads changes", async () => {
		const { session, s, t } = await open()

		expect(await texts(session, s, ["C1", "B2", "C2"])).toEqual(["3", "50", "100"])
		expect(await texts(session, t, ["A2"])).toEqual(["8"])

		ok(
			await session.command({
				type: "cells.set",
				sheet: s,
				cells: { rows: Uint32Array.of(1), cols: Uint16Array.of(0), inputs: ["6"] }
			})
		)
		expect(await texts(session, s, ["B2"])).toEqual(["60"])

		// The formulas and names are saved as written: nothing spelled in place reaches the file.
		const saved = await session.save()

		if (!saved.ok) throw new Error(saved.reason)

		const files = unzipSync(saved.bytes)
		const sheet = strFromU8(files["xl/worksheets/sheet1.xml"] ?? new Uint8Array())
		const workbook = strFromU8(files["xl/workbook.xml"] ?? new Uint8Array())

		expect(sheet).toContain("<f>Left*10</f>")
		expect(sheet).toContain("<f>SUM(Pair)</f>")
		expect(workbook).toContain('<definedName name="Left">S!XFD1</definedName>')
		session.close()
	})

	it("reads a name made relative, or made absolute, anew", async () => {
		const { session, s } = await open()

		ok(
			await session.command({
				type: "names.define",
				name: "Left",
				scope: null,
				formula: "=S!$A$1",
				replaces: { name: "Left", scope: null }
			})
		)
		expect(await texts(session, s, ["B2", "C2"])).toEqual(["10", "2"])

		ok(
			await session.command({
				type: "names.define",
				name: "Left",
				scope: null,
				formula: "=S!XFD1",
				replaces: { name: "Left", scope: null }
			})
		)
		expect(await texts(session, s, ["B2", "C2"])).toEqual(["50", "100"])
		session.close()
	})

	async function savedWorkbook(session: SheetSessionApi): Promise<string> {
		const saved = await session.save()

		if (!saved.ok) throw new Error(saved.reason)

		return strFromU8(unzipSync(saved.bytes)["xl/workbook.xml"] ?? new Uint8Array())
	}

	it("keeps the file's result for INDIRECT naming one", async () => {
		const { session, s } = await open()

		expect(await texts(session, s, ["D2"])).toEqual(["42"])
		session.close()
	})

	it("keeps their relative references through columns inserted and deleted, saved as written", async () => {
		const { session, s } = await open()

		// A column before everything: the formulas move with what they read.
		ok(await session.command({ type: "axis.insert", sheet: s, axis: "cols", at: 0, count: 1 }))
		expect(await texts(session, s, ["D1", "C2", "D2"])).toEqual(["3", "50", "100"])

		let workbook = await savedWorkbook(session)

		expect(workbook).toContain('<definedName name="Left">S!XFD1</definedName>')
		expect(workbook).toContain('<definedName name="Pair">S!XFC1:XFD1</definedName>')
		// The absolute column moves, the relative row stays.
		expect(workbook).toContain('<definedName name="Mixed">S!$B1</definedName>')

		// A formula given again reads the name as saved.
		ok(
			await session.command({
				type: "cells.set",
				sheet: s,
				cells: { rows: Uint32Array.of(1), cols: Uint16Array.of(2), inputs: ["=Left*10"] }
			})
		)
		expect(await texts(session, s, ["C2"])).toEqual(["50"])

		// A column between a formula and what it read: the formula reads the new, empty column.
		ok(await session.command({ type: "axis.insert", sheet: s, axis: "cols", at: 2, count: 1 }))
		expect(await texts(session, s, ["D2", "E2"])).toEqual(["0", "0"])

		ok(await session.undo())
		expect(await texts(session, s, ["C2", "D2"])).toEqual(["50", "100"])

		ok(await session.redo())
		expect(await texts(session, s, ["D2", "E2"])).toEqual(["0", "0"])

		ok(await session.undo())

		// The column read deleted: each formula reads the cells now to its left.
		ok(await session.command({ type: "axis.delete", sheet: s, axis: "cols", at: 1, count: 1 }))
		expect(await texts(session, s, ["B2", "C1"])).toEqual(["0", "2"])

		// The sheet's first column deleted: the formula there reads the grid's last (wrapping).
		ok(await session.command({ type: "axis.delete", sheet: s, axis: "cols", at: 0, count: 1 }))
		expect(await texts(session, s, ["A2", "B1"])).toEqual(["0", "2"])

		workbook = await savedWorkbook(session)

		expect(workbook).toContain('<definedName name="Left">S!XFD1</definedName>')
		expect(workbook).toContain('<definedName name="Pair">S!XFC1:XFD1</definedName>')
		session.close()
	})

	it("keeps their relative references through rows inserted and deleted, saved as written", async () => {
		const { session, s, t } = await open()

		ok(await session.command({ type: "axis.insert", sheet: t, axis: "rows", at: 1, count: 1 }))
		// Up+1 moved to A3, reading the new, empty A2.
		expect(await texts(session, t, ["A3"])).toEqual(["1"])

		ok(await session.command({ type: "axis.delete", sheet: t, axis: "rows", at: 1, count: 1 }))
		expect(await texts(session, t, ["A2"])).toEqual(["8"])

		ok(await session.command({ type: "axis.delete", sheet: s, axis: "rows", at: 0, count: 1 }))
		expect(await texts(session, s, ["B1", "C1"])).toEqual(["50", "100"])

		const workbook = await savedWorkbook(session)

		expect(workbook).toContain('<definedName name="Up" localSheetId="1">T!A1048576</definedName>')
		expect(workbook).toContain('<definedName name="Left">S!XFD1</definedName>')
		expect(workbook).toContain('<definedName name="Mixed">S!$A1</definedName>')
		session.close()
	})

	it("keeps their relative references through cells shifted", async () => {
		const { session, s } = await open()

		ok(
			await session.command({
				type: "cells.shift",
				sheet: s,
				range: { startRow: 0, startCol: 0, endRow: 1, endCol: 0 },
				edit: "insert",
				axis: "cols"
			})
		)
		expect(await texts(session, s, ["D1", "C2", "D2"])).toEqual(["3", "50", "100"])

		const workbook = await savedWorkbook(session)

		expect(workbook).toContain('<definedName name="Left">S!XFD1</definedName>')
		session.close()
	})

	it("calculates a typed formula reading one", async () => {
		const { session, s } = await open()

		ok(
			await session.command({
				type: "cells.set",
				sheet: s,
				cells: { rows: Uint32Array.of(0), cols: Uint16Array.of(3), inputs: ["=Left+100"] }
			})
		)
		expect(await texts(session, s, ["D1"])).toEqual(["103"])
		session.close()
	})
})

describe("relative names in an OpenDocument spreadsheet", () => {
	it("reads a name relative to its base cell against each formula's cell", async () => {
		const cells = (...contents: string[]): string => `<table:table-row>${contents.join("")}</table:table-row>`
		const value = (n: number): string =>
			`<table:table-cell office:value-type="float" office:value="${String(n)}"><text:p>${String(n)}</text:p></table:table-cell>`
		const formula = (text: string): string =>
			`<table:table-cell table:formula="of:=${text}" office:value-type="float" office:value="0"><text:p>0</text:p></table:table-cell>`
		const bytes = odsBytes({
			body:
				table("S", cells(value(1), formula("Left*2")) + cells(value(1), formula("Left*2"))) +
				'<table:named-expressions><table:named-range table:name="Left" table:base-cell-address="$S.$B$1" table:cell-range-address="$S.A1"/></table:named-expressions>'
		})
		const result = await inThreadSheetHost().open(bytes, { kind: "ods", slicing: IMMEDIATE }, () => undefined)

		if (result.kind !== "opened") throw new Error(result.kind)

		await result.session.intent()

		const sheet = result.info.sheets[0]?.id ?? 0

		ok(
			await result.session.command({
				type: "cells.set",
				sheet,
				cells: { rows: Uint32Array.of(0, 1), cols: Uint16Array.of(0, 0), inputs: ["3", "4"] }
			})
		)
		expect(await texts(result.session, sheet, ["B1", "B2"])).toEqual(["6", "8"])
		result.session.close()
	})
})
