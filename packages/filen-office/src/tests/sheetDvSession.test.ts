import { describe, expect, it, vi } from "vitest"
import type { SheetCommandResult } from "../core/sheet/protocol"
import type { Slicing } from "../core/slicing"
import { DocumentFormulaHost } from "../core/sheet/cf/host"
import {
	ruleForDialog,
	SHEET_INVALID_LIMIT,
	type SheetInvalidCells,
	type SheetInvalidResume,
	type SheetValidationRule
} from "../core/sheet/dv/xlsx"
import { inThreadSheetHost } from "../dom/sheet/host"
import { IMMEDIATE } from "./sheetCfFixtures"
import { cells, firstTile, savedBytes, tileEntry } from "./sheetSessionFixtures"
import { STYLES, buildFixture, parts, type Fixture } from "./xlsxWriteFixtures"
import { budget } from "./timing"

// Data validation in a session: which cells offer a list or show a message, a list's items, an entry checked as
// Excel checks what is typed, and validations set and cleared through the reference catalogue's sections.

async function open(fixture: Fixture, slicing: Slicing = IMMEDIATE) {
	const host = inThreadSheetHost()
	const bytes = buildFixture(fixture)
	const result = await host.open(bytes.slice(), { kind: "xlsx", slicing }, () => undefined)

	if (result.kind !== "opened") throw new Error(result.kind)

	const sheet = result.info.sheets[0]?.id ?? 0
	const layout = await result.session.layout(sheet)

	return { session: result.session, sheet, layout, bytes, info: result.info }
}

function ok(result: SheetCommandResult): void {
	if (!result.ok) throw new Error(`refused: ${result.refusal.reason} ${result.refusal.detail ?? ""}`)
}

// Slices of a thousand clock reads, each turn a macrotask: requests queued meanwhile are taken.
function TURNS(): Slicing {
	let tick = 0

	return {
		sliceMs: 1_000,
		now: () => ++tick,
		pause: () =>
			new Promise(resolve => {
				setTimeout(resolve, 0)
			})
	}
}

async function settle(): Promise<void> {
	for (let i = 0; i < 5; i++)
		await new Promise(resolve => {
			setTimeout(resolve, 0)
		})
}

// A walk that never reaches the limit: every cell of the last rule belongs to an earlier one, column A to one whole
// range and column B to a range per row, so the walk steps over a band of rows at a time.
const NEVER_LIMITED_ROWS = 29_997

const NEVER_LIMITED: Fixture = {
	sheets: [
		{
			name: "One",
			body:
				"<sheetData/>" +
				'<dataValidations count="4">' +
				[0, 1, 2]
					.map(part => {
						const cells = Array.from(
							{ length: NEVER_LIMITED_ROWS / 3 },
							(_, i) => `B${String(part * (NEVER_LIMITED_ROWS / 3) + i + 1)}`
						)

						return `<dataValidation type="whole" allowBlank="1" sqref="${part === 0 ? "A1:A1048576 " : ""}${cells.join(" ")}"><formula1>1</formula1><formula2>2</formula2></dataValidation>`
					})
					.join("") +
				`<dataValidation type="whole" sqref="A1:B${String(NEVER_LIMITED_ROWS)}"><formula1>1</formula1><formula2>2</formula2></dataValidation>` +
				"</dataValidations>"
		}
	]
}

// The second rule's cells all the first's, by two ranges each the sheet's full width: a walk steps over their rows.
const SHADOWED_ROWS: Fixture = {
	sheets: [
		{
			name: "One",
			body:
				"<sheetData/>" +
				'<dataValidations count="2">' +
				'<dataValidation type="none" sqref="A1:XFD524288 A524289:XFD1048576"/>' +
				'<dataValidation type="whole" allowBlank="0" sqref="A1:XFD1048576"><formula1>1</formula1><formula2>2</formula2></dataValidation>' +
				"</dataValidations>"
		}
	]
}

const X14 =
	'xmlns:x14="http://schemas.microsoft.com/office/spreadsheetml/2009/9/main" xmlns:xm="http://schemas.microsoft.com/office/excel/2006/main"'

const VALIDATED: Fixture = {
	sheets: [
		{
			name: "One",
			body:
				'<sheetData><row r="1"><c r="A1"><v>3</v></c></row><row r="3"><c r="C3" t="inlineStr"><is><t>Red</t></is></c></row>' +
				'<row r="4"><c r="C4" t="inlineStr"><is><t>Green</t></is></c></row><row r="5"><c r="C5"><v>0.5</v></c></row></sheetData>' +
				'<dataValidations count="5">' +
				'<dataValidation type="whole" allowBlank="1" showInputMessage="1" showErrorMessage="1" errorTitle="Out" error="1 to 10" promptTitle="Count" prompt="A whole number" sqref="A1:A10"><formula1>1</formula1><formula2>10</formula2></dataValidation>' +
				'<dataValidation type="list" showErrorMessage="1" sqref="B1:B5"><formula1>"Yes,No,Maybe"</formula1></dataValidation>' +
				'<dataValidation type="list" errorStyle="warning" showErrorMessage="1" sqref="D1"><formula1>$C$3:$C$5</formula1></dataValidation>' +
				'<dataValidation type="custom" showErrorMessage="1" sqref="E1:E5"><formula1>ISNUMBER(E1)</formula1></dataValidation>' +
				'<dataValidation type="textLength" operator="lessThanOrEqual" showErrorMessage="1" showDropDown="1" sqref="F1"><formula1>3</formula1></dataValidation>' +
				"</dataValidations>" +
				`<extLst><ext uri="{CCE6A557-97BC-4b89-ADB6-D9C93CAAB3DF}" ${X14}><x14:dataValidations count="1"><x14:dataValidation type="list" showErrorMessage="1">` +
				"<x14:formula1><xm:f>Two!$A$1:$A$2</xm:f></x14:formula1><xm:sqref>G1:G3</xm:sqref></x14:dataValidation></x14:dataValidations></ext></extLst>"
		},
		{
			name: "Two",
			body: '<sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>North</t></is></c></row><row r="2"><c r="A2" t="inlineStr"><is><t>South</t></is></c></row></sheetData>'
		}
	]
}

const LIST: SheetValidationRule = {
	type: "list",
	operator: "between",
	value1: "a,b,c",
	value2: "",
	allowBlank: true,
	inCellDropdown: true,
	showInputMessage: false,
	promptTitle: "",
	prompt: "",
	showErrorMessage: true,
	errorStyle: "stop",
	errorTitle: "",
	error: ""
}

describe("data validation in a session", () => {
	it("lays out the cells that offer a list or show an input message", async () => {
		const { layout, session } = await open(VALIDATED)
		const validations = layout.extensions?.validations

		expect(validations?.entries).toEqual([
			{ dropdown: false, promptTitle: "Count", prompt: "A whole number" },
			{ dropdown: true, promptTitle: null, prompt: null },
			{ dropdown: true, promptTitle: null, prompt: null },
			{ dropdown: true, promptTitle: null, prompt: null }
		])
		// F1's list is hidden (showDropDown="1") and shows no message: not laid out.
		expect([...(validations?.ranges ?? [])].slice(-4)).toEqual([0, 6, 2, 6])
		session.close()
	})

	it("gives a list's items: typed, from cells as shown, and from another sheet not read yet", async () => {
		const { session, sheet } = await open(VALIDATED)

		expect((await session.query("validation.list", { sheet, row: 0, col: 1 }))?.items.map(item => item.text)).toEqual([
			"Yes",
			"No",
			"Maybe"
		])
		expect((await session.query("validation.list", { sheet, row: 0, col: 3 }))?.items).toEqual([
			{ text: "Red", input: "Red" },
			{ text: "Green", input: "Green" },
			{ text: "0.5", input: "0.5" }
		])
		expect((await session.query("validation.list", { sheet, row: 1, col: 6 }))?.items.map(item => item.text)).toEqual([
			"North",
			"South"
		])
		expect(await session.query("validation.list", { sheet, row: 0, col: 0 })).toBeNull()
		session.close()
	})

	// Excel's list leaves out the space typed after each comma, and LibreOffice reads the list without it; the file
	// keeps the formula as written.
	it("offers and takes a literal list's items without the spaces after its commas", async () => {
		const formula = '<formula1>"Yes, No,  Maybe"</formula1>'
		const { session, sheet } = await open({
			sheets: [
				{
					name: "One",
					body: `<sheetData/><dataValidations count="1"><dataValidation type="list" showErrorMessage="1" sqref="A1:A5">${formula}</dataValidation></dataValidations>`
				}
			]
		})

		expect((await session.query("validation.list", { sheet, row: 0, col: 0 }))?.items).toEqual([
			{ text: "Yes", input: "Yes" },
			{ text: "No", input: "No" },
			{ text: "Maybe", input: "Maybe" }
		])
		expect(await session.query("validation.check", { sheet, row: 0, col: 0, input: "No" })).toBeNull()
		expect(await session.query("validation.check", { sheet, row: 0, col: 0, input: "maybe" })).toBeNull()
		expect(await session.query("validation.check", { sheet, row: 0, col: 0, input: "Perhaps" })).not.toBeNull()

		ok(await session.command({ type: "cells.set", sheet, cells: cells([[0, 0, "No"]]) }))
		expect(parts(await savedBytes(session))["xl/worksheets/sheet1.xml"]).toContain(formula)
		session.close()
	})

	it("reads a list named by a defined name on a sheet not read yet", async () => {
		const { session, sheet } = await open({
			sheets: [
				{
					name: "One",
					body: '<sheetData/><dataValidations count="1"><dataValidation type="list" showErrorMessage="1" sqref="A1"><formula1>Regions</formula1></dataValidation></dataValidations>'
				},
				VALIDATED.sheets[1] as NonNullable<Fixture["sheets"][number]>
			],
			workbookTail: '<definedNames><definedName name="Regions">Two!$A$1:$A$2</definedName></definedNames>'
		})

		expect((await session.query("validation.list", { sheet, row: 0, col: 0 }))?.items.map(item => item.text)).toEqual([
			"North",
			"South"
		])
		expect(await session.query("validation.check", { sheet, row: 0, col: 0, input: "west" })).not.toBeNull()
		session.close()
	})

	it("checks an entry as Excel does", async () => {
		const { session, sheet } = await open(VALIDATED)
		const check = (row: number, col: number, input: string) => session.query("validation.check", { sheet, row, col, input })

		expect(await check(1, 0, "5")).toBeNull()
		expect(await check(1, 0, "11")).toEqual({ style: "stop", title: "Out", message: "1 to 10" })
		expect(await check(1, 0, "2.5")).not.toBeNull()
		expect(await check(1, 0, "abc")).not.toBeNull()
		// A formula's result is checked.
		expect(await check(1, 0, "=4*3")).not.toBeNull()
		expect(await check(1, 0, "=A1*2")).toBeNull()
		// Clearing a cell is never checked.
		expect(await check(1, 0, "")).toBeNull()
		expect(await check(0, 1, "yes")).toBeNull()
		expect(await check(0, 1, "Perhaps")).toEqual({ style: "stop", title: null, message: null })
		expect(await check(0, 3, "green")).toBeNull()
		expect(await check(0, 3, "Blue")).toMatchObject({ style: "warning" })
		expect(await check(0, 4, "12")).toBeNull()
		expect(await check(0, 4, "twelve")).not.toBeNull()
		expect(await check(0, 5, "abcd")).not.toBeNull()
		expect(await check(0, 6, "South")).toBeNull()
		expect(await check(0, 6, "East")).not.toBeNull()
		// No validation there.
		expect(await check(9, 9, "anything")).toBeNull()
		session.close()
	})

	// The rules' own evaluator lacks these functions: the workbook's engine calculates them, built for it in a workbook
	// with no formula, the entry under check spelled into the formula in its cell's place.
	it("checks rules calling functions only the workbook's engine calculates, and lists what they give", async () => {
		const { session, sheet } = await open({
			sheets: [
				{
					name: "One",
					body:
						'<sheetData><row r="1"><c r="C1" t="inlineStr"><is><t>b</t></is></c></row><row r="2"><c r="C2" t="inlineStr"><is><t>a</t></is></c></row>' +
						'<row r="3"><c r="C3" t="inlineStr"><is><t>b</t></is></c></row><row r="4"><c r="C4"><v>7</v></c></row></sheetData>' +
						'<dataValidations count="4">' +
						'<dataValidation type="custom" showErrorMessage="1" sqref="A1:A5"><formula1>TRUNC(A1)=A1</formula1></dataValidation>' +
						'<dataValidation type="custom" showErrorMessage="1" sqref="B1"><formula1>ISNUMBER(_xlfn.XMATCH(B1,$C$1:$C$3))</formula1></dataValidation>' +
						'<dataValidation type="list" showErrorMessage="1" sqref="D1"><formula1>_xlfn.UNIQUE($C$1:$C$3)</formula1></dataValidation>' +
						'<dataValidation type="whole" operator="lessThanOrEqual" showErrorMessage="1" sqref="E1"><formula1>_xlfn.MAXIFS($C$1:$C$4,$C$1:$C$4,"&gt;0")</formula1></dataValidation>' +
						"</dataValidations>"
				}
			]
		})
		const check = (row: number, col: number, input: string) => session.query("validation.check", { sheet, row, col, input })

		expect(await check(2, 0, "4")).toBeNull()
		expect(await check(2, 0, "4.5")).not.toBeNull()
		expect(await check(0, 1, "a")).toBeNull()
		expect(await check(0, 1, "z")).not.toBeNull()
		expect(await check(0, 3, "a")).toBeNull()
		expect(await check(0, 3, "z")).not.toBeNull()
		expect(await check(0, 4, "7")).toBeNull()
		expect(await check(0, 4, "8")).not.toBeNull()
		// A typed formula only the engine calculates is checked by its result.
		expect(await check(2, 0, "=TRUNC(9.5)")).toBeNull()
		expect(await check(0, 4, "=TRUNC(9.5)")).not.toBeNull()
		expect((await session.query("validation.list", { sheet, row: 0, col: 3 }))?.items.map(item => item.text)).toEqual(["b", "a"])
		session.close()
	})

	it("reads text in a custom formula's arithmetic as the workbook does, typed or held", async () => {
		const { session, sheet } = await open({
			sheets: [
				{
					name: "One",
					body:
						'<sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>2024-01-05</t></is></c></row><row r="2"><c r="A2" t="inlineStr"><is><t>9000-01-05</t></is></c></row>' +
						'<row r="3"><c r="A3" t="inlineStr"><is><t>stone</t></is></c></row></sheetData>' +
						'<dataValidations count="1"><dataValidation type="custom" allowBlank="1" showErrorMessage="1" sqref="A1:A5"><formula1>VALUE(A1)&lt;TODAY()</formula1></dataValidation></dataValidations>'
				}
			]
		})
		// "'" keeps what is typed as text.
		const check = (input: string) => session.query("validation.check", { sheet, row: 4, col: 0, input })

		expect(await check("'2024-01-05")).toBeNull()
		expect(await check("'9000-01-05")).not.toBeNull()
		expect(await check("'stone")).not.toBeNull()
		expect([...(await session.query("validation.invalid", { sheet })).cells]).toEqual([1, 0, 2, 0])
		session.close()
	})

	it("writes and reads numbers as text in the session's locale in a custom formula, typed or held", async () => {
		const rule = (column: string, formula: string) =>
			`<dataValidation type="custom" allowBlank="1" showErrorMessage="1" sqref="${column}1:${column}5"><formula1>${formula}</formula1></dataValidation>`
		const { session, sheet } = await open({
			sheets: [
				{
					name: "One",
					body:
						'<sheetData><row r="1"><c r="A1"><v>12.5</v></c><c r="B1"><v>12.5</v></c><c r="C1"><v>12.5</v></c></row>' +
						'<row r="2"><c r="A2"><v>12.555</v></c><c r="B2"><v>12</v></c><c r="C2"><v>0.25</v></c></row></sheetData>' +
						`<dataValidations count="3">${rule("A", 'VALUE(TEXT(A1,"0.00"))=A1')}${rule("B", 'ISNUMBER(FIND(",",B1))')}${rule("C", "--LEFT(C1,4)&gt;1")}</dataValidations>`
				}
			]
		})

		session.configure({ locale: { decimal: ",", group: ".", argument: ";", dateOrder: "dmy" } })

		const check = (col: number, input: string) => session.query("validation.check", { sheet, row: 4, col, input })

		for (const col of [0, 1, 2]) expect(await check(col, "12,5"), String(col)).toBeNull()

		expect(await check(0, "12,555")).not.toBeNull()
		expect(await check(1, "12")).not.toBeNull()
		expect(await check(2, "0,25")).not.toBeNull()
		expect([...(await session.query("validation.invalid", { sheet })).cells]).toEqual([1, 0, 1, 1, 1, 2])
		session.close()
	})

	// The engine reads the entry's cell as it stands: spelled into the formula only where the formula names the cell
	// itself. Reached otherwise (a defined name, INDIRECT, OFFSET, a 3D reference), nothing is judged, as with what the
	// rules cannot calculate at all; a name reaching other cells is calculated.
	it("judges no entry a rule only the engine calculates reads other than by its cell's own reference", async () => {
		const rule = (sqref: string, formula: string) =>
			`<dataValidation type="custom" showErrorMessage="1" sqref="${sqref}"><formula1>${formula}</formula1></dataValidation>`
		const { session, sheet } = await open({
			sheets: [
				{
					name: "One",
					body:
						'<sheetData><row r="1"><c r="A1"><v>4.5</v></c><c r="B1"><v>4.5</v></c><c r="C1"><v>4.5</v></c><c r="D1"><v>4.5</v></c>' +
						'<c r="E1"><v>4.5</v></c><c r="F1"><v>4.5</v></c><c r="H1"><v>2</v></c></row></sheetData>' +
						'<dataValidations count="6">' +
						rule("A1", "TRUNC(Me)=Me") +
						rule("B1", "TRUNC(Deep)=Deep") +
						rule("C1", 'TRUNC(INDIRECT("C1"))=C1') +
						rule("D1", "TRUNC(OFFSET(D1,0,0))=D1") +
						rule("E1", "TRUNC(SUM(One:Two!E1))=E1") +
						rule("F1", "TRUNC(F1)=F1+Other-2") +
						"</dataValidations>"
				},
				{ name: "Two", body: "<sheetData/>" }
			],
			workbookTail:
				'<definedNames><definedName name="Me">One!$A$1</definedName><definedName name="Deep">Inner</definedName><definedName name="Inner">One!$B$1</definedName><definedName name="Other">One!$H$1</definedName></definedNames>'
		})
		const check = (col: number, input: string) => session.query("validation.check", { sheet, row: 0, col, input })

		for (const col of [0, 1, 2, 3, 4]) {
			expect(await check(col, "4")).toBeNull()
			expect(await check(col, "4.5")).toBeNull()
		}

		expect(await check(5, "4")).toBeNull()
		expect(await check(5, "4.5")).not.toBeNull()
		session.close()
	})

	it("compares an entry with its bounds and list to 15 significant digits", async () => {
		const { session, sheet } = await open({
			sheets: [
				{
					name: "One",
					body:
						'<sheetData><row r="1"><c r="C1"><v>0.3</v></c></row></sheetData><dataValidations count="3">' +
						'<dataValidation type="decimal" operator="equal" showErrorMessage="1" sqref="A1"><formula1>0.3</formula1></dataValidation>' +
						'<dataValidation type="decimal" operator="lessThanOrEqual" showErrorMessage="1" sqref="A2"><formula1>0.3</formula1></dataValidation>' +
						'<dataValidation type="list" showErrorMessage="1" sqref="A3"><formula1>$C$1</formula1></dataValidation>' +
						"</dataValidations>"
				}
			]
		})
		const check = (row: number, input: string) => session.query("validation.check", { sheet, row, col: 0, input })

		expect(await check(0, "=0.1+0.2")).toBeNull()
		expect(await check(1, "=0.1+0.2")).toBeNull()
		expect(await check(2, "=0.1+0.2")).toBeNull()
		expect(await check(0, "0.30000000000001")).not.toBeNull()
		session.close()
	})

	it("reads an entry and a dialog's bounds in the session's locale", async () => {
		const { session, sheet } = await open({
			sheets: [
				{
					name: "One",
					body: '<sheetData/><dataValidations count="1"><dataValidation type="decimal" showErrorMessage="1" sqref="A1"><formula1>1</formula1><formula2>2</formula2></dataValidation></dataValidations>'
				}
			]
		})

		session.configure({ locale: { decimal: ",", group: ".", argument: ";", dateOrder: "dmy" } })

		expect(await session.query("validation.check", { sheet, row: 0, col: 0, input: "1,5" })).toBeNull()
		// A list's items are entered as the locale types them.
		ok(
			await session.command({
				type: "validation.set",
				sheet,
				ranges: [{ startRow: 5, startCol: 0, endRow: 5, endCol: 0 }],
				rule: { ...LIST, value1: "=$A$7" }
			})
		)
		ok(
			await session.command({
				type: "cells.set",
				sheet,
				cells: { rows: Uint32Array.of(6), cols: Uint16Array.of(0), inputs: ["2,75"] }
			})
		)
		expect((await session.query("validation.list", { sheet, row: 5, col: 0 }))?.items).toEqual([{ text: "2,75", input: "2,75" }])
		expect(await session.query("validation.check", { sheet, row: 0, col: 0, input: "2,5" })).not.toBeNull()

		ok(
			await session.command({
				type: "validation.set",
				sheet,
				ranges: [{ startRow: 1, startCol: 0, endRow: 1, endCol: 0 }],
				rule: { ...LIST, type: "decimal", operator: "greaterThan", value1: "0,25" }
			})
		)
		ok(
			await session.command({
				type: "validation.set",
				sheet,
				ranges: [{ startRow: 2, startCol: 0, endRow: 2, endCol: 0 }],
				rule: { ...LIST, type: "custom", value1: "=AND(A3>0;A3<5)" }
			})
		)
		ok(
			await session.command({
				type: "validation.set",
				sheet,
				ranges: [{ startRow: 3, startCol: 0, endRow: 3, endCol: 0 }],
				rule: { ...LIST, value1: "x;y" }
			})
		)
		// Before the first date there is, a number.
		ok(
			await session.command({
				type: "validation.set",
				sheet,
				ranges: [{ startRow: 4, startCol: 0, endRow: 4, endCol: 0 }],
				rule: { ...LIST, type: "date", operator: "greaterThan", value1: "-1,5" }
			})
		)

		const xml = parts(await savedBytes(session))["xl/worksheets/sheet1.xml"] ?? ""

		expect(xml).toContain("<formula1>0.25</formula1>")
		expect(xml).toContain("<formula1>AND(A3&gt;0,A3&lt;5)</formula1>")
		expect(xml).toContain('<formula1>"x,y"</formula1>')
		// The dialog shows them as the locale types them.
		expect(await session.query("validation.rule", { sheet, row: 1, col: 0 })).toMatchObject({ value1: "0,25" })
		expect(await session.query("validation.rule", { sheet, row: 2, col: 0 })).toMatchObject({ value1: "=AND(A3>0;A3<5)" })
		expect(await session.query("validation.rule", { sheet, row: 3, col: 0 })).toMatchObject({ value1: "x;y" })
		expect(await session.query("validation.rule", { sheet, row: 4, col: 0 })).toMatchObject({ value1: "-1,5" })
		session.close()
	})

	it("shows the line breaks of Excel's messages, and keeps text that looks like an escape", async () => {
		const long = `${"p".repeat(120)}_x000a_${"q".repeat(120)}_x000a__x000a_x`
		const { session, sheet, layout } = await open({
			sheets: [
				{
					name: "One",
					body:
						'<sheetData/><dataValidations count="1"><dataValidation type="whole" allowBlank="1" showInputMessage="1" showErrorMessage="1" ' +
						`errorTitle="t_x0041_" error="c_x000a_d" promptTitle="_x005F_x0041_" prompt="${long}" sqref="A1:A3"><formula1>1</formula1><formula2>2</formula2></dataValidation></dataValidations>`
				}
			]
		})
		const prompt = `${"p".repeat(120)}\n${"q".repeat(120)}\n\nx`

		expect(layout.extensions?.validations?.entries).toEqual([{ dropdown: false, promptTitle: "_x0041_", prompt }])
		expect(await session.query("validation.check", { sheet, row: 0, col: 0, input: "9" })).toEqual({
			style: "stop",
			title: "tA",
			message: "c\nd"
		})

		const held = await session.query("validation.rule", { sheet, row: 0, col: 0 })

		expect(held).toMatchObject({ errorTitle: "tA", error: "c\nd", promptTitle: "_x0041_", prompt })

		if (held === null) throw new Error("no rule")

		// Within Excel's limits as text, though its escapes are not.
		const typed = { ...held, error: "_x0042_\n_x005F_" }

		ok(
			await session.command({
				type: "validation.set",
				sheet,
				ranges: [{ startRow: 0, startCol: 0, endRow: 2, endCol: 0 }],
				rule: typed
			})
		)
		expect(await session.query("validation.rule", { sheet, row: 0, col: 0 })).toEqual(typed)
		session.close()
	})

	it("sets a rule back unchanged whose messages hold line breaks and escapes of characters XML cannot hold", async () => {
		const messages = 'errorTitle="t_x0000_" error="e_xFFFE_" promptTitle="p_xD800_" prompt="_x0007__x000a_b"'
		const { session, sheet } = await open({
			sheets: [
				{
					name: "One",
					body: `<sheetData/><dataValidations count="1"><dataValidation type="whole" allowBlank="1" showInputMessage="1" ${messages} sqref="A1:A3"><formula1>1</formula1><formula2>2</formula2></dataValidation></dataValidations>`
				}
			]
		})
		const set = (rule: SheetValidationRule) =>
			session.command({ type: "validation.set", sheet, ranges: [{ startRow: 0, startCol: 0, endRow: 4, endCol: 0 }], rule })
		const held = await session.query("validation.rule", { sheet, row: 0, col: 0 })

		if (held === null) throw new Error("no rule")

		ok(await set(held))
		expect(await session.query("validation.rule", { sheet, row: 4, col: 0 })).toEqual(held)
		expect(parts(await savedBytes(session))["xl/worksheets/sheet1.xml"]).toContain(messages)
		// A formula has no such escapes.
		expect(await set({ ...held, value1: '="\u0007"' })).toMatchObject({ ok: false, refusal: { reason: "unsupported" } })
		session.close()
	})

	it("lets anything through a validation without an error alert", async () => {
		const { session, sheet } = await open({
			sheets: [
				{
					name: "One",
					body: '<sheetData/><dataValidations count="1"><dataValidation type="whole" sqref="A1"><formula1>1</formula1><formula2>2</formula2></dataValidation></dataValidations>'
				}
			]
		})

		expect(await session.query("validation.check", { sheet, row: 0, col: 0, input: "99" })).toBeNull()
		session.close()
	})

	it("marks the cells whose stored value breaks their validation, whatever its alert", async () => {
		const { session, sheet } = await open({
			sheets: [
				{
					name: "One",
					body:
						'<sheetData><row r="1"><c r="A1"><v>3</v></c><c r="B1" t="inlineStr"><is><t>yes</t></is></c><c r="C1" t="inlineStr"><is><t>North</t></is></c></row>' +
						'<row r="2"><c r="A2"><v>11</v></c><c r="B2" t="inlineStr"><is><t>Perhaps</t></is></c><c r="C2" t="inlineStr"><is><t>East</t></is></c></row>' +
						'<row r="3"><c r="A3" t="inlineStr"><is><t>abc</t></is></c></row>' +
						'<row r="5"><c r="A5"><f>6*2</f><v>12</v></c></row></sheetData>' +
						'<dataValidations count="4">' +
						'<dataValidation type="whole" allowBlank="1" showErrorMessage="1" sqref="A1:A10"><formula1>1</formula1><formula2>10</formula2></dataValidation>' +
						'<dataValidation type="list" sqref="B1:B3"><formula1>"Yes,No"</formula1></dataValidation>' +
						'<dataValidation type="list" allowBlank="1" sqref="C1:C4"><formula1>Two!$A$1:$A$2</formula1></dataValidation>' +
						// Held whole by the first rule's range: its cells are that rule's.
						'<dataValidation type="textLength" allowBlank="1" sqref="A1:A2"><formula1>0</formula1><formula2>99</formula2></dataValidation>' +
						"</dataValidations>"
				},
				{
					name: "Two",
					body: '<sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>North</t></is></c></row><row r="2"><c r="A2" t="inlineStr"><is><t>South</t></is></c></row></sheetData>'
				}
			]
		})
		const marked = async (): Promise<string[]> => {
			const result = await session.query("validation.invalid", { sheet })

			expect(result.more).toBe(false)

			return Array.from(
				{ length: result.cells.length / 2 },
				(_, i) => `${String(result.cells[2 * i])},${String(result.cells[2 * i + 1])}`
			)
		}

		// A2 out of bounds, A3 text, A5 a formula's result; B2 off the list, B3 blank where blanks are not ignored; C2
		// off a list read from a sheet not read yet.
		expect(await marked()).toEqual(["1,0", "2,0", "4,0", "1,1", "2,1", "1,2"])

		// A corrected value is no longer marked.
		ok(await session.command({ type: "cells.set", sheet, cells: cells([[1, 0, "5"]]) }))
		expect(await marked()).toEqual(["2,0", "4,0", "1,1", "2,1", "1,2"])
		session.close()
	})

	it("marks by rules calling functions only the workbook's engine calculates as an entry is checked", async () => {
		const rule = (sqref: string, formula: string) =>
			`<dataValidation type="custom" allowBlank="1" showErrorMessage="1" sqref="${sqref}"><formula1>${formula}</formula1></dataValidation>`
		const { session, sheet } = await open({
			sheets: [
				{
					name: "One",
					body:
						'<sheetData><row r="1"><c r="A1"><v>4.5</v></c><c r="B1"><v>4.5</v></c></row><row r="2"><c r="A2"><v>4</v></c></row></sheetData>' +
						`<dataValidations count="2">${rule("A1:A2", "TRUNC(A1)=A1")}${rule("B1", "TRUNC(Me)=Me")}</dataValidations>`
				}
			],
			workbookTail: '<definedNames><definedName name="Me">One!$B$1</definedName></definedNames>'
		})

		// B1's rule reads its cell by a name: not judged, as when typed.
		expect([...(await session.query("validation.invalid", { sheet })).cells]).toEqual([0, 0])
		expect(await session.query("validation.check", { sheet, row: 0, col: 1, input: "4.5" })).toBeNull()
		session.close()
	})

	it("marks by lists of whole columns, arrays and relative ranges as each value is checked", async () => {
		const text = (ref: string, value: string) => `<c r="${ref}" t="inlineStr"><is><t>${value}</t></is></c>`
		const list = (sqref: string, formula: string, blank = "1") =>
			`<dataValidation type="list" allowBlank="${blank}" sqref="${sqref}"><formula1>${formula}</formula1></dataValidation>`
		const { session, sheet } = await open({
			sheets: [
				{
					name: "One",
					body:
						`<sheetData><row r="1">${text("A1", "north")}${text("B1", "5")}${text("C1", "x")}${text("D1", "x")}${text("H1", "North")}<c r="J1"><v>1</v></c></row>` +
						`<row r="2">${text("A2", "East")}<c r="B2"><v>5</v></c>${text("C2", "x")}${text("D2", "yy")}<c r="H2"><v>5</v></c><c r="I2"><v>7</v></c><c r="J2"><v>2</v></c></row>` +
						'<row r="3"><c r="A3"><v>2</v></c><c r="B3"><v>2</v></c></row></sheetData>' +
						'<dataValidations count="5">' +
						list("A1:B2", "$H:$H") +
						// Relative: A3 reads I2, B3 J2.
						list("A3:B3", "I2:I2") +
						// A list of nothing takes anything where blanks are ignored.
						list("C1", "$M:$M") +
						list("C2", "$M:$M", "0") +
						// The blank rest of the column gives "x" past what it holds.
						list("D1:D2", "$M:$M&amp;&quot;x&quot;") +
						"</dataValidations>"
				}
			]
		})

		expect([...(await session.query("validation.invalid", { sheet })).cells]).toEqual([1, 0, 2, 0, 1, 2, 1, 3])
		session.close()
	})

	it("marks many texts against one list as each is checked alone", async () => {
		const values = ["x", "y", "true", "ÜNÏ", "no", "#N/A", "TRUE", "ünï", "North", "nor", "x"]
		const texts = (col: string) => values.map((value, i) => `<c r="${col}${String(i + 1)}" t="inlineStr"><is><t>${value}</t></is></c>`)
		const [a, b, c] = [texts("A"), texts("B"), texts("C")]
		const held = [
			'<c r="H1" t="inlineStr"><is><t>north</t></is></c>',
			"",
			'<c r="H3" t="b"><v>1</v></c>',
			'<c r="H4" t="e"><v>#N/A</v></c>',
			'<c r="H5" t="inlineStr"><is><t>Ünï</t></is></c>',
			'<c r="H6"><v>5</v></c>'
		]
		const list = (col: string, formula: string) =>
			`<dataValidation type="list" allowBlank="1" showErrorMessage="1" sqref="${col}1:${col}${String(values.length)}"><formula1>${formula}</formula1></dataValidation>`
		const { session, sheet } = await open({
			sheets: [
				{
					name: "One",
					body:
						`<sheetData>${values.map((_, i) => `<row r="${String(i + 1)}">${a[i] ?? ""}${b[i] ?? ""}${c[i] ?? ""}${held[i] ?? ""}</row>`).join("")}</sheetData>` +
						`<dataValidations count="3">${list("A", "$H$1:$H$9")}${list("B", "$M$1:$M$9")}${list("C", "$M$1:$M$9&amp;&quot;x&quot;")}</dataValidations>`
				}
			]
		})
		const { cells: found } = await session.query("validation.invalid", { sheet })
		const marked = (col: number) => values.filter((_, row) => found.some((at, i) => i % 2 === 0 && at === row && found[i + 1] === col))

		expect(marked(0)).toEqual(["x", "y", "no", "#N/A", "nor", "x"])
		expect(marked(1)).toEqual([])
		expect(marked(2)).toEqual(["y", "true", "ÜNÏ", "no", "#N/A", "TRUE", "ünï", "North", "nor"])
		session.close()
	})

	it("reads a range its rules share once a slice, not once a cell", async () => {
		const count = 3_000
		const rows = Array.from({ length: count }, (_, i) => {
			const r = String(i + 1)

			return `<row r="${r}"><c r="A${r}"><v>${r}</v></c><c r="B${r}"><v>${i === count - 1 ? "0" : r}</v></c><c r="H${r}"><v>${r}</v></c></row>`
		})
		const { session, sheet } = await open({
			sheets: [
				{
					name: "One",
					body:
						`<sheetData>${rows.join("")}</sheetData>` +
						'<dataValidations count="2">' +
						`<dataValidation type="custom" allowBlank="1" sqref="A1:A${String(count)}"><formula1>COUNTIF($A$1:$A$${String(count)},A1)=1</formula1></dataValidation>` +
						`<dataValidation type="list" allowBlank="1" sqref="B1:B${String(count)}"><formula1>$H:$H</formula1></dataValidation>` +
						"</dataValidations>"
				}
			]
		})
		const reads = vi.spyOn(DocumentFormulaHost.prototype, "forEach")

		try {
			expect([...(await session.query("validation.invalid", { sheet })).cells]).toEqual([count - 1, 1])
			// One slice (IMMEDIATE), two ranges: each read for the first cell and again to be kept.
			expect(reads.mock.calls.length).toBeLessThanOrEqual(8)
		} finally {
			reads.mockRestore()
		}

		session.close()
	})

	it("judges enough cells a slice to be worth its reads where they take longer than the slice", async () => {
		const count = 3_000
		// Column A's numbers all differ, B's come in pairs, C's are A's again.
		const rows = Array.from({ length: count }, (_, i) => {
			const r = String(i + 1)

			return `<row r="${r}"><c r="A${r}"><v>${r}</v></c><c r="B${r}"><v>${String(i >> 1)}</v></c><c r="C${r}"><v>${r}</v></c></row>`
		})
		const forEach = DocumentFormulaHost.prototype.forEach
		// Per rule: the ranges read, and the longest time between two turns.
		const walk = async (sqref: string, formula: string, cost: number) => {
			let time = 0
			let turned = 0
			let longest = 0
			const { session, sheet } = await open(
				{
					sheets: [
						{
							name: "One",
							body: `<sheetData>${rows.join("")}</sheetData><dataValidations count="1"><dataValidation type="custom" allowBlank="1" sqref="${sqref}"><formula1>${formula}</formula1></dataValidation></dataValidations>`
						}
					]
				},
				{
					sliceMs: 8,
					now: () => (time += 0.01),
					pause: () => {
						longest = Math.max(longest, time - turned)
						turned = time

						return Promise.resolve()
					}
				}
			)
			const reads = vi.spyOn(DocumentFormulaHost.prototype, "forEach").mockImplementation(function (
				this: DocumentFormulaHost,
				ref,
				visit
			) {
				time += cost
				forEach.call(this, ref, visit)
			})

			turned = time
			longest = 0

			try {
				expect((await session.query("validation.invalid", { sheet })).cells.length).toBe(0)

				return { reads: reads.mock.calls.length, longest }
			} finally {
				reads.mockRestore()
				session.close()
			}
		}

		for (const cost of [5, 20, 400]) {
			expect((await walk(`A1:A${String(count)}`, "COUNTIF($A:$A,A1)=1", cost)).reads).toBeLessThan(count / 50)
			expect((await walk(`B1:B${String(count)}`, "COUNTIF($B:$B,B1)=2", cost)).reads).toBeLessThan(count / 50)
		}

		expect((await walk(`A1:C${String(count)}`, "COUNTIF(A:A,A1)&lt;3", 20)).reads).toBeLessThan(count / 50)

		// Ranges of one cell each, which no slice has a use for twice: turns are still given.
		const relative = await walk(`A1:A${String(count)}`, "COUNTIF(A1:A9,A1)=1", 5)

		expect(relative.reads).toBeGreaterThanOrEqual(count)
		expect(relative.longest).toBeLessThan(400)
	})

	it("reads its ranges anew after a turn an edit may have taken", async () => {
		const count = 200
		const rows = Array.from({ length: count }, (_, i) => {
			const r = String(i + 1)

			return `<row r="${r}"><c r="A${r}"><v>1</v></c><c r="H${r}"><v>1</v></c></row>`
		})
		// Each turn changes what the list offers.
		let tick = 0
		let turn: (() => void) | null = null
		const { session, sheet } = await open(
			{
				sheets: [
					{
						name: "One",
						body: `<sheetData>${rows.join("")}</sheetData><dataValidations count="1"><dataValidation type="list" allowBlank="1" sqref="A1:A${String(count)}"><formula1>$H$1:$H$9</formula1></dataValidation></dataValidations>`
					}
				]
			},
			{
				sliceMs: 40,
				now: () => ++tick,
				pause: () => {
					turn?.()

					return Promise.resolve()
				}
			}
		)
		const forEach = DocumentFormulaHost.prototype.forEach
		let offered = 1
		const reads = vi.spyOn(DocumentFormulaHost.prototype, "forEach").mockImplementation(function (
			this: DocumentFormulaHost,
			ref,
			visit
		) {
			forEach.call(this, ref, () => undefined)
			visit(0, 7, offered)
		})

		turn = () => {
			offered = 2
		}

		try {
			const { cells: found } = await session.query("validation.invalid", { sheet })

			// The first slice's cells are on the list, every later one's are not.
			expect(found.length).toBeGreaterThan(0)
			expect(found.length).toBeLessThan(2 * count)
			expect(found[found.length - 2]).toBe(count - 1)
			expect(found.length / 2).toBe(count - (found[0] ?? 0))
		} finally {
			reads.mockRestore()
		}

		session.close()
	})

	it("stops marking at the limit and says more break their validation", async () => {
		const { session, sheet } = await open({
			sheets: [
				{
					name: "One",
					body: '<sheetData/><dataValidations count="1"><dataValidation type="whole" sqref="A1:XFD1048576"><formula1>1</formula1><formula2>2</formula2></dataValidation></dataValidations>'
				}
			]
		})
		const result = await session.query("validation.invalid", { sheet })

		expect(result.cells.length).toBe(2 * SHEET_INVALID_LIMIT)
		expect(result.more).toBe(true)
		expect(Array.from(result.cells.subarray(0, 4))).toEqual([0, 0, 0, 1])
		session.close()
	})

	it("judges a cell an earlier rule's range holds by that rule only", async () => {
		const { session, sheet } = await open({
			sheets: [
				{
					name: "One",
					body:
						'<sheetData><row r="2"><c r="A2"><v>5</v></c></row><row r="3"><c r="A3"><v>99</v></c></row></sheetData>' +
						'<dataValidations count="2">' +
						'<dataValidation type="whole" allowBlank="1" sqref="A1:A10"><formula1>1</formula1><formula2>10</formula2></dataValidation>' +
						'<dataValidation type="whole" sqref="A2:A3"><formula1>50</formula1><formula2>60</formula2></dataValidation>' +
						"</dataValidations>"
				}
			]
		})
		const result = await session.query("validation.invalid", { sheet })

		// A2 meets the first rule though not the second; A3 breaks the first and is marked once.
		expect(Array.from(result.cells)).toEqual([2, 0])
		expect(result.more).toBe(false)
		session.close()
	})

	it("marks blanks where blanks are not ignored only in cells no earlier rule holds", async () => {
		const { session, sheet } = await open({
			sheets: [
				{
					name: "One",
					body:
						'<sheetData><row r="2"><c r="A2"><v>99</v></c></row></sheetData>' +
						'<dataValidations count="2">' +
						'<dataValidation type="whole" allowBlank="1" sqref="A1:A2 A3:A4"><formula1>1</formula1><formula2>10</formula2></dataValidation>' +
						'<dataValidation type="whole" sqref="A1:A6"><formula1>1</formula1><formula2>10</formula2></dataValidation>' +
						"</dataValidations>"
				}
			]
		})
		const result = await session.query("validation.invalid", { sheet })

		expect(Array.from(result.cells)).toEqual([1, 0, 4, 0, 5, 0])
		session.close()
	})

	it("marks stored cells across many rows of a whole-column rule in order", async () => {
		const rows = Array.from({ length: 200 }, (_, i) => `<row r="${String(i + 1)}"><c r="A${String(i + 1)}"><v>9</v></c></row>`)
		const { session, sheet } = await open({
			sheets: [
				{
					name: "One",
					body:
						`<sheetData>${rows.join("")}<row r="300"><c r="A300"><v>1</v></c></row></sheetData>` +
						'<dataValidations count="1"><dataValidation type="whole" allowBlank="1" sqref="A1:A1048576"><formula1>1</formula1><formula2>2</formula2></dataValidation></dataValidations>'
				}
			]
		})
		const result = await session.query("validation.invalid", { sheet })

		expect(result.cells).toEqual(Uint32Array.from(Array.from({ length: 200 }, (_, i) => [i, 0]).flat()))
		expect(result.more).toBe(false)
		session.close()
	})

	it("steps over the rows an earlier rule's range holds across the whole width", async () => {
		const { session, sheet } = await open(SHADOWED_ROWS)
		const started = performance.now()
		const result = await session.query("validation.invalid", { sheet })

		expect(result.cells.length).toBe(0)
		expect(result.more).toBe(false)
		expect(performance.now() - started).toBeLessThan(budget(1_000))
		session.close()
	})

	it("steps over an earlier rule's columns and marks the blanks between them", async () => {
		const { session, sheet } = await open({
			sheets: [
				{
					name: "One",
					body:
						"<sheetData/>" +
						'<dataValidations count="2">' +
						'<dataValidation type="none" sqref="A1:B2 D1:XFD2 A3:XFD1048576"/>' +
						'<dataValidation type="whole" allowBlank="0" sqref="A1:XFD1048576"><formula1>1</formula1><formula2>2</formula2></dataValidation>' +
						"</dataValidations>"
				}
			]
		})
		const result = await session.query("validation.invalid", { sheet })

		expect(Array.from(result.cells)).toEqual([0, 2, 1, 2])
		expect(result.more).toBe(false)
		session.close()
	})

	it("steps over the columns many narrow earlier ranges hold without judging them one by one", async () => {
		const columns = Array.from({ length: 64 }, (_, i) => {
			const letter = (i < 26 ? "" : String.fromCharCode(64 + Math.floor(i / 26))) + String.fromCharCode(65 + (i % 26))

			return `${letter}1:${letter}1048576`
		})
		const { session, sheet } = await open({
			sheets: [
				{
					name: "One",
					body:
						"<sheetData/>" +
						'<dataValidations count="2">' +
						`<dataValidation type="none" sqref="${columns.join(" ")}"/>` +
						'<dataValidation type="whole" allowBlank="0" sqref="A1:BL1048576"><formula1>1</formula1><formula2>2</formula2></dataValidation>' +
						"</dataValidations>"
				}
			]
		})
		const started = performance.now()
		const result = await session.query("validation.invalid", { sheet })

		expect(result.cells.length).toBe(0)
		expect(result.more).toBe(false)
		expect(result.unfinished).toBe(false)
		expect(performance.now() - started).toBeLessThan(budget(1_000))
		session.close()
	})

	it("steps over the rows of many ranges whose every column earlier ranges hold, each in one step", async () => {
		const columns = Array.from({ length: 4_096 }, (_, i) => {
			let name = ""

			for (let n = i + 1; n > 0; n = Math.floor((n - 1) / 26)) name = String.fromCharCode(65 + ((n - 1) % 26)) + name

			return `${name}1:${name}1048576`
		})
		const { session, sheet } = await open({
			sheets: [
				{
					name: "One",
					body:
						"<sheetData/>" +
						'<dataValidations count="2">' +
						'<dataValidation type="none" sqref="A1:XFD524288 A524289:XFD1048576"/>' +
						`<dataValidation type="whole" allowBlank="0" sqref="${columns.join(" ")}"><formula1>1</formula1><formula2>2</formula2></dataValidation>` +
						"</dataValidations>"
				}
			]
		})
		const started = performance.now()
		const result = await session.query("validation.invalid", { sheet })

		expect(result.cells.length).toBe(0)
		expect(result.more).toBe(false)
		expect(result.unfinished).toBe(false)
		expect(performance.now() - started).toBeLessThan(budget(3_000))
		session.close()
	})

	it("judges every cell of a range no earlier range meets, however many ranges earlier rules have", async () => {
		// An earlier list rule over many scattered single cells, as sorting or inserting rows leaves behind.
		const scattered = Array.from({ length: 2_000 }, (_, i) => `Z${String(i * 2 + 1)}`)
		const rows = Array.from({ length: 20_000 }, (_, i) => `<row r="${String(i + 1)}"><c r="A${String(i + 1)}"><v>1</v></c></row>`)
		const { session, sheet } = await open({
			sheets: [
				{
					name: "One",
					body:
						`<sheetData>${rows.join("")}<row r="20001"><c r="A20001"><v>7</v></c></row></sheetData>` +
						'<dataValidations count="2">' +
						`<dataValidation type="list" allowBlank="1" sqref="${scattered.join(" ")}"><formula1>"a,b"</formula1></dataValidation>` +
						'<dataValidation type="whole" allowBlank="0" sqref="A1:A20001"><formula1>1</formula1><formula2>2</formula2></dataValidation>' +
						"</dataValidations>"
				}
			]
		})
		const result = await session.query("validation.invalid", { sheet })

		expect(Array.from(result.cells)).toEqual([20_000, 0])
		expect(result.more).toBe(false)
		expect(result.unfinished).toBe(false)
		session.close()
	})

	it("marks the blanks between scattered earlier cells inside the range", async () => {
		const { session, sheet } = await open({
			sheets: [
				{
					name: "One",
					body:
						'<sheetData><row r="2"><c r="B2"><v>1</v></c></row></sheetData>' +
						'<dataValidations count="2">' +
						'<dataValidation type="none" sqref="A1 C1 B3 A2:A3"/>' +
						'<dataValidation type="whole" allowBlank="0" sqref="A1:C3"><formula1>1</formula1><formula2>2</formula2></dataValidation>' +
						"</dataValidations>"
				}
			]
		})
		const result = await session.query("validation.invalid", { sheet })

		expect(Array.from(result.cells)).toEqual([0, 1, 1, 2, 2, 2])
		expect(result.unfinished).toBe(false)
		session.close()
	})

	it("stops a walk its earlier rules' overlapping ranges would draw out, and says it did not finish", async () => {
		// Every column held by its own range, cut into many bands of rows by single cells: each band holds them all.
		const columns = Array.from({ length: 16_384 }, (_, i) => {
			let name = ""

			for (let n = i + 1; n > 0; n = Math.floor((n - 1) / 26)) name = String.fromCharCode(65 + ((n - 1) % 26)) + name

			return `${name}1:${name}1048576`
		})
		const cuts = Array.from({ length: 1_024 }, (_, i) => `A${String(i * 2 + 2)}`)
		const { session, sheet } = await open({
			sheets: [
				{
					name: "One",
					body:
						"<sheetData/>" +
						'<dataValidations count="4">' +
						`<dataValidation type="none" sqref="${columns.slice(0, 8_192).join(" ")}"/>` +
						`<dataValidation type="none" sqref="${columns.slice(8_192).join(" ")}"/>` +
						`<dataValidation type="none" sqref="${cuts.join(" ")}"/>` +
						'<dataValidation type="whole" allowBlank="0" sqref="A1:XFD1048576"><formula1>1</formula1><formula2>2</formula2></dataValidation>' +
						"</dataValidations>"
				}
			]
		})
		const started = performance.now()
		const result = await session.query("validation.invalid", { sheet })

		expect(result.cells.length).toBe(0)
		expect(result.more).toBe(false)
		expect(result.unfinished).toBe(true)
		expect(result.resume).toBeNull()
		expect(performance.now() - started).toBeLessThan(budget(10_000))
		session.close()
	})

	it("stops a walk whose cells all belong to earlier rules once aborted", async () => {
		const { session, sheet } = await open(NEVER_LIMITED, TURNS())

		// What the open queued (its preview's end) has run: nothing waits behind the walk.
		await settle()

		// Aborted after a few turns: the walk never reaches the limit, so only the abort ends it.
		let reads = 0
		const signal = {
			get aborted(): boolean {
				reads++

				return reads > 5
			}
		}
		const result = await session.query("validation.invalid", { sheet }, { signal })

		expect(result.cells.length).toBe(0)
		expect(result.resume).toBeNull()
		expect(reads).toBeLessThan(20)
		session.close()
	})

	it("stops a walk for an entry's check and its edit queued behind it, which then run at once", async () => {
		const { session, sheet } = await open(NEVER_LIMITED, TURNS())

		await settle()

		const scan = session.query("validation.invalid", { sheet })

		// The walk is under way, giving turns.
		await settle()

		const check = session.query("validation.check", { sheet, row: 0, col: 0, input: "5" })
		const edit = session.command({ type: "cells.set", sheet, cells: cells([[0, 0, "1"]]) })
		const bounded = <T>(work: Promise<T>): Promise<T> =>
			Promise.race([work, new Promise<never>((_, reject) => setTimeout(() => reject(new Error("waited behind the walk")), 2_000))])

		// The rule shows no error message: the entry may be written.
		expect(await bounded(check)).toBeNull()
		ok(await bounded(edit))

		const found = await scan

		expect(found.resume).not.toBeNull()
		expect(found.more).toBe(false)
		session.close()
	})

	it("goes on from where a stopped walk stopped, and starts over once the sheet changed", async () => {
		// A walked cell by cell (blanks marked), every tenth row's value out of bounds; B's stored cells walked in bands,
		// every seventh row's out of bounds.
		const rows = Array.from({ length: 3_000 }, (_, i) => {
			const r = String(i + 1)

			return `<row r="${r}"><c r="A${r}"><v>${i % 10 === 0 ? "9" : "1"}</v></c>${i % 7 === 0 ? `<c r="B${r}"><v>9</v></c>` : ""}</row>`
		})
		const { session, sheet } = await open(
			{
				sheets: [
					{
						name: "One",
						body:
							`<sheetData>${rows.join("")}</sheetData>` +
							'<dataValidations count="2">' +
							'<dataValidation type="whole" sqref="A1:A3000"><formula1>1</formula1><formula2>2</formula2></dataValidation>' +
							'<dataValidation type="whole" allowBlank="1" sqref="B1:B1048576"><formula1>1</formula1><formula2>2</formula2></dataValidation>' +
							"</dataValidations>"
					}
				]
			},
			TURNS()
		)

		await settle()

		const whole = await session.query("validation.invalid", { sheet })

		expect(whole.resume).toBeNull()
		expect(whole.cells.length).toBe(2 * (300 + 429))

		// Each walk stopped by a layout request queued behind it, then asked again from where it stopped.
		const walk = async (resume: SheetInvalidResume | null): Promise<SheetInvalidCells> => {
			const scan = session.query("validation.invalid", resume === null ? { sheet } : { sheet, resume })

			await new Promise(resolve => {
				setTimeout(resolve, 0)
			})
			await session.layout(sheet)

			return scan
		}
		// Whether `a` is past `b` in walk order (rule, range, row, column).
		const past = (a: SheetInvalidResume, b: SheetInvalidResume): boolean => {
			const keys = [a.rule - b.rule, a.range - b.range, a.row - b.row, a.col - b.col]

			return (keys.find(key => key !== 0) ?? 0) > 0
		}
		const stops: SheetInvalidResume[] = []
		let found = await walk(null)

		while (found.resume !== null && stops.length < 100) {
			stops.push(found.resume)
			found = await walk(found.resume)
		}

		expect(stops.length).toBeGreaterThan(1)
		expect(found.cells).toEqual(whole.cells)

		for (let i = 0; i < stops.length; i++) {
			const stop = stops[i]

			if (stop === undefined) continue

			// What a stopped walk found is what the whole walk found first, and each goes on past the one before.
			expect(stop.cells).toEqual(whole.cells.subarray(0, stop.cells.length))

			const before = stops[i - 1]

			if (before !== undefined) expect(past(stop, before)).toBe(true)
		}

		// A cursor read before an edit starts the walk over: A1 now holds a valid value.
		const stale = stops[0]

		if (stale === undefined) throw new Error("no stop")

		ok(await session.command({ type: "cells.set", sheet, cells: cells([[0, 0, "1"]]) }))

		const fresh = await session.query("validation.invalid", { sheet })

		expect(Array.from(fresh.cells.subarray(0, 2))).toEqual([10, 0])
		expect(await session.query("validation.invalid", { sheet, resume: stale })).toEqual(fresh)
		session.close()
	})

	it("sets a validation, splitting the ones the cells had and keeping their formulas for their cells", async () => {
		const { session, sheet, bytes } = await open(VALIDATED)

		ok(
			await session.command({
				type: "validation.set",
				sheet,
				ranges: [{ startRow: 0, startCol: 4, endRow: 1, endCol: 4 }],
				rule: LIST
			})
		)

		const xml = parts(await savedBytes(session))["xl/worksheets/sheet1.xml"] ?? ""

		expect(xml).toContain(
			'<dataValidation type="custom" showErrorMessage="1" sqref="E3:E5"><formula1>ISNUMBER(E3)</formula1></dataValidation>'
		)
		expect(xml).toContain(
			'<dataValidation type="list" allowBlank="1" showErrorMessage="1" sqref="E1:E2"><formula1>"a,b,c"</formula1></dataValidation></dataValidations>'
		)
		expect(xml).toContain('<dataValidations count="6">')
		expect(await session.query("validation.rule", { sheet, row: 1, col: 4 })).toMatchObject({ type: "list", value1: "a,b,c" })
		expect(await session.query("validation.check", { sheet, row: 1, col: 4, input: "B" })).toBeNull()

		ok(await session.undo())
		expect(parts(await savedBytes(session))["xl/worksheets/sheet1.xml"]).toBe(parts(bytes)["xl/worksheets/sheet1.xml"])
		session.close()
	})

	it("clears validations, the Excel 2010 ones in the extLst too", async () => {
		const { session, sheet } = await open(VALIDATED)

		ok(
			await session.command({
				type: "validation.set",
				sheet,
				ranges: [{ startRow: 0, startCol: 0, endRow: 9, endCol: 7 }],
				rule: null
			})
		)

		const xml = parts(await savedBytes(session))["xl/worksheets/sheet1.xml"] ?? ""

		expect(xml).not.toContain("dataValidation")
		expect(xml).not.toContain("extLst")
		expect(await session.query("validation.rule", { sheet, row: 0, col: 0 })).toBeNull()
		session.close()
	})

	// Two Excel 2010 lists beside a sparkline extension, which an edit of the lists keeps.
	const SPARKLINES =
		`<ext uri="{05C60535-1F16-4fd2-B633-F4F36F0B64E0}" ${X14}><x14:sparklineGroups><x14:sparklineGroup><x14:sparklines>` +
		"<x14:sparkline><xm:f>One!A1:A3</xm:f><xm:sqref>K1</xm:sqref></x14:sparkline></x14:sparklines></x14:sparklineGroup></x14:sparklineGroups></ext>"
	const list = (sqref: string): string =>
		`<x14:dataValidation type="list" showErrorMessage="1"><x14:formula1><xm:f>Two!$A$1:$A$2</xm:f></x14:formula1><xm:sqref>${sqref}</xm:sqref></x14:dataValidation>`
	const extended = (rules: readonly string[]): Fixture => ({
		sheets: [
			{
				name: "One",
				body:
					"<sheetData/>" +
					`<extLst><ext uri="{CCE6A557-97BC-4b89-ADB6-D9C93CAAB3DF}" ${X14}><x14:dataValidations count="${String(rules.length)}">${rules.join("")}</x14:dataValidations></ext>${SPARKLINES}</extLst>`
			},
			VALIDATED.sheets[1] as NonNullable<Fixture["sheets"][number]>
		]
	})

	it.each([
		["cleared", [list("G1:G3")], null],
		["replaced", [list("G1:G3")], LIST],
		["both cleared", [list("G1:G2"), list("G3")], null]
	] as const)("leaves another extension beside the last Excel 2010 rules %s", async (_name, rules, rule) => {
		const { session, sheet, bytes } = await open(extended(rules))

		ok(await session.command({ type: "validation.set", sheet, ranges: [{ startRow: 0, startCol: 6, endRow: 2, endCol: 6 }], rule }))

		const xml = parts(await savedBytes(session))["xl/worksheets/sheet1.xml"] ?? ""

		expect(xml).toContain(`<extLst>${SPARKLINES}</extLst>`)
		expect(xml).not.toContain("x14:dataValidation")
		expect(xml.includes("<dataValidation ")).toBe(rule !== null)
		ok(await session.undo())
		expect(parts(await savedBytes(session))["xl/worksheets/sheet1.xml"]).toBe(parts(bytes)["xl/worksheets/sheet1.xml"])
		session.close()
	})

	it("keeps an Excel 2010 rule the cut leaves beside one that goes", async () => {
		const { session, sheet } = await open(extended([list("G1:G2"), list("G3:G4")]))

		ok(
			await session.command({
				type: "validation.set",
				sheet,
				ranges: [{ startRow: 0, startCol: 6, endRow: 2, endCol: 6 }],
				rule: null
			})
		)

		const xml = parts(await savedBytes(session))["xl/worksheets/sheet1.xml"] ?? ""

		expect(xml).toContain(`<x14:dataValidations count="1">${list("G4")}</x14:dataValidations>`)
		expect(xml).toContain(SPARKLINES)
		session.close()
	})

	const ASCENDING: Fixture = {
		sheets: [
			{
				name: "One",
				body:
					'<sheetData><row r="4"><c r="B4"><v>30</v></c></row><row r="9"><c r="B9"><v>40</v></c></row></sheetData>' +
					'<dataValidations count="1"><dataValidation type="custom" showErrorMessage="1" sqref="B1:B10"><formula1>B1&gt;=B1048576</formula1></dataValidation></dataValidations>'
			}
		]
	}
	const custom = (value1: string): SheetValidationRule => ({ ...LIST, type: "custom", value1 })
	const ruleIn = async (session: Awaited<ReturnType<typeof open>>["session"]): Promise<string | undefined> =>
		/<dataValidation [^>]*sqref="[^"]*"><formula1>[^<]*/u.exec(parts(await savedBytes(session))["xl/worksheets/sheet1.xml"] ?? "")?.[0]

	it("writes a formula typed below the ranges' first cell round the grid's edge, and reads it so", async () => {
		const { session, sheet } = await open(ASCENDING)
		const ranges = [{ startRow: 0, startCol: 1, endRow: 9, endCol: 1 }]
		const check = (row: number, input: string) => session.query("validation.check", { sheet, row, col: 1, input })
		const at = { row: 9, col: 1 }

		ok(await session.command({ type: "validation.set", sheet, ranges, rule: custom("=B10>=B9"), at }))
		expect(await ruleIn(session)).toMatch(/sqref="B1:B10"><formula1>B1&gt;=B1048576$/u)
		expect(await check(9, "50")).toBeNull()
		expect(await check(9, "39")).not.toBeNull()
		expect(await check(4, "31")).toBeNull()
		expect(await check(4, "29")).not.toBeNull()

		// A range straddling the edge reads as typed again in the cells below.
		ok(await session.command({ type: "validation.set", sheet, ranges, rule: custom("=SUM(B8:B10)<100"), at }))
		expect(await ruleIn(session)).toMatch(/<formula1>SUM\(B1048575:B1\)&lt;100$/u)
		expect(await check(9, "59")).toBeNull()
		expect(await check(9, "61")).not.toBeNull()
		session.close()
	})

	it("shows a rule's formulas as typed for the cell asked for, and saves them unchanged", async () => {
		const { session, sheet } = await open(ASCENDING)
		const ranges = [{ startRow: 0, startCol: 1, endRow: 9, endCol: 1 }]
		const shown = async (row: number) => {
			const rule = await session.query("validation.rule", { sheet, row, col: 1 })

			if (rule === null) throw new Error("no rule")

			return rule
		}

		for (const [rule, first, fifth] of [
			// Wraps round the grid's edge for the first cell.
			[custom("=B1>=B1048576"), ["=B1>=B1048576", ""], ["=B5>=B4", ""]],
			[custom("=B1>$A$1"), ["=B1>$A$1", ""], ["=B5>$A$1", ""]],
			[{ ...LIST, value1: "=D1:D3" }, ["=D1:D3", ""], ["=D5:D7", ""]],
			[LIST, ["a,b,c", ""], ["a,b,c", ""]],
			[{ ...LIST, type: "whole", value1: "=A1", value2: "10" } satisfies SheetValidationRule, ["=A1", "10"], ["=A5", "10"]]
		] as const) {
			ok(await session.command({ type: "validation.set", sheet, ranges, rule }))

			const written = await ruleIn(session)

			expect([(await shown(0)).value1, (await shown(0)).value2]).toEqual(first)

			const held = await shown(4)

			expect([held.value1, held.value2]).toEqual(fifth)

			// Set back unchanged over the whole range, and on the cell alone.
			ok(await session.command({ type: "validation.set", sheet, ranges, rule: held, at: { row: 4, col: 1 } }))
			expect(await ruleIn(session)).toBe(written)
			ok(
				await session.command({
					type: "validation.set",
					sheet,
					ranges: [{ startRow: 4, startCol: 1, endRow: 4, endCol: 1 }],
					rule: held,
					at: { row: 4, col: 1 }
				})
			)
			expect([(await shown(4)).value1, (await shown(4)).value2]).toEqual(fifth)
		}

		session.close()
	})

	it("keeps a wrapped reference when a rule's first cell goes, and when rows or cells move", async () => {
		const { session, sheet } = await open(ASCENDING)
		const check = (row: number, input: string) => session.query("validation.check", { sheet, row, col: 1, input })

		ok(await session.command({ type: "axis.insert", sheet, axis: "rows", at: 6, count: 1 }))
		expect(await ruleIn(session)).toMatch(/sqref="B1:B11"><formula1>B1&gt;=B1048576$/u)
		ok(await session.command({ type: "axis.delete", sheet, axis: "rows", at: 6, count: 1 }))
		expect(await ruleIn(session)).toMatch(/sqref="B1:B10"><formula1>B1&gt;=B1048576$/u)
		ok(await session.command({ type: "axis.insert", sheet, axis: "rows", at: 0, count: 1 }))
		expect(await ruleIn(session)).toMatch(/sqref="B2:B11"><formula1>B2&gt;=B1$/u)
		ok(await session.undo())
		ok(
			await session.command({
				type: "validation.set",
				sheet,
				ranges: [{ startRow: 0, startCol: 1, endRow: 0, endCol: 1 }],
				rule: null
			})
		)
		expect(await ruleIn(session)).toMatch(/sqref="B2:B10"><formula1>B2&gt;=B1$/u)
		expect(await check(9, "50")).toBeNull()
		expect(await check(9, "39")).not.toBeNull()
		session.close()
	})

	it("adds the section where the sheet had none, at its place, and moves it with an inserted row", async () => {
		const { session, sheet } = await open({
			sheets: [
				{
					name: "One",
					body: '<sheetData/><pageMargins left="0.7" right="0.7" top="0.75" bottom="0.75" header="0.3" footer="0.3"/>'
				}
			]
		})

		ok(
			await session.command({
				type: "validation.set",
				sheet,
				ranges: [{ startRow: 2, startCol: 0, endRow: 4, endCol: 0 }],
				rule: { ...LIST, type: "custom", value1: "=A3>B3" },
				at: { row: 3, col: 0 }
			})
		)
		ok(await session.command({ type: "axis.insert", sheet, axis: "rows", at: 0, count: 1 }))

		const xml = parts(await savedBytes(session))["xl/worksheets/sheet1.xml"] ?? ""

		// Typed for A4 (the active cell), written for A3, then moved down a row.
		expect(xml).toContain(
			'<sheetData/><dataValidations count="1"><dataValidation type="custom" allowBlank="1" showErrorMessage="1" sqref="A4:A6"><formula1>A3&gt;B3</formula1></dataValidation></dataValidations><pageMargins'
		)
		session.close()
	})

	it("copies a validation a sheet was given with the sheet", async () => {
		const { session, sheet } = await open({ sheets: [{ name: "One", body: "<sheetData/>" }] })

		ok(
			await session.command({
				type: "validation.set",
				sheet,
				ranges: [{ startRow: 0, startCol: 0, endRow: 0, endCol: 0 }],
				rule: LIST
			})
		)
		ok(await session.command({ type: "sheet.duplicate", sheet }))

		const saved = parts(await savedBytes(session))

		expect(saved["xl/worksheets/sheet2.xml"]).toContain(
			'<dataValidation type="list" allowBlank="1" showErrorMessage="1" sqref="A1"><formula1>"a,b,c"</formula1></dataValidation>'
		)
		session.close()
	})

	it("refuses what the file cannot hold, and on a protected sheet", async () => {
		const { session, sheet } = await open(VALIDATED)
		const range = [{ startRow: 20, startCol: 0, endRow: 20, endCol: 0 }]
		const refusal = async (rule: SheetValidationRule) => {
			const result = await session.command({ type: "validation.set", sheet, ranges: range, rule })

			return result.ok ? null : result.refusal.reason
		}

		expect(await refusal({ ...LIST, value1: "x".repeat(256) })).toBe("tooLarge")
		expect(await refusal({ ...LIST, value1: "=SUM(" })).toBe("formula")
		expect(await refusal({ ...LIST, type: "whole", value1: "ten", value2: "20" })).toBe("formula")
		expect(await refusal({ ...LIST, errorTitle: "t".repeat(33) })).toBe("tooLarge")
		// A message escapes such a character, a list's source cannot.
		expect(await refusal({ ...LIST, value1: "a,\u0001" })).toBe("unsupported")
		expect(await refusal({ ...LIST, prompt: "\u0001" })).toBeNull()
		session.close()

		const locked = await open({ sheets: [{ name: "One", body: '<sheetData/><sheetProtection sheet="1"/>' }] })
		const result = await locked.session.command({ type: "validation.set", sheet: locked.sheet, ranges: range, rule: LIST })

		expect(result.ok ? null : result.refusal.reason).toBe("protectedSheet")
		locked.session.close()
	})
})

describe("percent cells and times under a validation", () => {
	it("offers a percent cell as its percentage, which enters it", async () => {
		const { session, sheet } = await open({
			sheets: [
				{
					name: "One",
					body:
						'<sheetData><row r="1"><c r="A1" s="1"><v>1.2</v></c><c r="C1" s="1"/></row><row r="2"><c r="A2" s="1"><v>1</v></c></row></sheetData>' +
						'<dataValidations count="1"><dataValidation type="list" showErrorMessage="1" sqref="C1"><formula1>$A$1:$A$2</formula1></dataValidation></dataValidations>'
				}
			],
			// cellXfs 1: "0%" (built-in 9).
			styles: STYLES.replace(
				/<cellXfs count="2">(.*?)<\/cellXfs>/u,
				'<cellXfs count="2"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/><xf numFmtId="9" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/></cellXfs>'
			)
		})
		const items = (await session.query("validation.list", { sheet, row: 0, col: 2 }))?.items ?? []

		expect(items).toEqual([
			{ text: "120%", input: "120%" },
			{ text: "100%", input: "100%" }
		])

		for (const item of items) {
			expect(await session.query("validation.check", { sheet, row: 0, col: 2, input: item.input })).toBeNull()
			ok(await session.command({ type: "cells.set", sheet, cells: cells([[0, 2, item.input]]) }))
			expect(tileEntry(await firstTile(session, sheet), 0, 2)?.text).toBe(item.text)
		}

		session.close()
	})

	it("gives a time rule's bounds as times in the 1904 date system, midnight too", () => {
		const rule = {
			ranges: [{ startRow: 0, startCol: 0, endRow: 0, endCol: 0 }],
			type: "time",
			operator: "between",
			formula1: "0",
			formula2: "0.75",
			allowBlank: true,
			hideDropDown: false,
			showInputMessage: false,
			showErrorMessage: true,
			errorStyle: "stop",
			errorTitle: null,
			error: null,
			promptTitle: null,
			prompt: null,
			extended: false
		} as const

		for (const date1904 of [true, false]) {
			const shown = ruleForDialog(rule, { row: 0, col: 0 }, date1904)

			expect([shown.value1, shown.value2]).toEqual(["00:00", "18:00"])
		}
	})
})
