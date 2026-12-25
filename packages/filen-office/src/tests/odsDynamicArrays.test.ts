import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { strFromU8, unzipSync } from "fflate"
import { bytesSource } from "../core/opc/index"
import { openOds } from "../core/ods/open"
import { convertSheet } from "../core/ods/convert/index"
import type { SheetCommand, SheetRange } from "../core/sheet/protocol"
import { inThreadSheetHost } from "../dom/sheet/host"
import { ODS_NS, odsBytes, odsContent, odsDocument, shownRows, table } from "./odsFixtures"
import { buildFixture, firstTile, IMMEDIATE, openFixture, refusalOf, tileTexts } from "./sheetSessionFixtures"

// Formulas Excel calculates as dynamic arrays, typed in an OpenDocument spreadsheet: they spill in the session, are
// written as matrix formulas over what they spill (ODF 1.3 Part 3 §19.680-§19.681) and spill again once reopened.

// `prepared`: with the engine built, as it is once the user set out to edit a while ago; else the first command comes
// before it, whatever builds it.
async function open(bytes: Uint8Array, prepared = true) {
	const host = inThreadSheetHost()
	const result = await host.open(
		bytes,
		{ kind: "ods", slicing: IMMEDIATE, settings: { clock: () => Date.UTC(2023, 2, 15, 12), author: "Test" } },
		() => undefined
	)

	if (result.kind !== "opened") throw new Error(result.kind === "failed" ? result.message : result.kind)

	if (prepared) await result.session.intent()

	return { session: result.session, sheet: result.info.sheets[0]?.id ?? 0 }
}

function set(sheet: number, row: number, col: number, input: string): SheetCommand {
	return { type: "cells.set", sheet, cells: { rows: Uint32Array.of(row), cols: Uint16Array.of(col), inputs: [input] } }
}

async function saved(session: Awaited<ReturnType<typeof open>>["session"]): Promise<Uint8Array> {
	const result = await session.save()

	if (!result.ok) throw new Error(`${result.reason}: ${result.message}`)

	return result.bytes
}

async function rows(bytes: Uint8Array): Promise<string[][]> {
	const opened = await openOds(bytesSource(bytes))

	if (!opened.ok) throw new Error(opened.message)

	const document = odsDocument(opened)

	await document.readyAllSheets()

	return shownRows(document, 0)
}

const cell = (value: number): string =>
	`<table:table-cell office:value-type="float" office:value="${value}"><text:p>${value}</text:p></table:table-cell>`
const SOURCE = table(
	"One",
	[
		[1, 10],
		[2, 20],
		[3, 30]
	]
		.map(([a, b]) => `<table:table-row>${cell(a ?? 0)}${cell(b ?? 0)}</table:table-row>`)
		.join("")
)

describe("dynamic arrays typed in an ODS", () => {
	it("are taken, spill, save as matrices over their spill and recalculate after a reopen", async () => {
		const { session, sheet } = await open(odsBytes({ body: SOURCE }))

		for (const [col, input] of [
			[2, "=SEQUENCE(3)"],
			[3, "=XLOOKUP(2,A1:A3,B1:B3)"],
			[4, "=SUM(A1:A3*2)"],
			[5, "=A1:A3*2"]
		] as const) {
			const result = await session.command(set(sheet, 0, col, input))

			expect(result.ok, input).toBe(true)
		}

		const written = await saved(session)
		const xml = strFromU8(unzipSync(written)["content.xml"] ?? new Uint8Array(0))

		session.close()

		expect(await rows(written)).toEqual([
			["1", "10", "1", "20", "12", "2"],
			["2", "20", "2", "", "", "4"],
			["3", "30", "3", "", "", "6"]
		])
		expect(xml).toMatch(
			/table:formula="of:=COM\.MICROSOFT\.SEQUENCE\(3\)" table:number-matrix-columns-spanned="1" table:number-matrix-rows-spanned="3"/
		)
		expect(xml).toMatch(
			/table:formula="of:=\[\.A1:\.A3\]\*2" table:number-matrix-columns-spanned="1" table:number-matrix-rows-spanned="3"/
		)
		expect(xml).not.toContain("metadata")

		// Reopened, the matrix is a dynamic array again: an input's change reaches every cell it spills over.
		const again = await open(written)

		expect((await again.session.command(set(again.sheet, 1, 0, "5"))).ok).toBe(true)
		expect((await again.session.command(set(again.sheet, 0, 6, "=SEQUENCE(2,2)"))).ok).toBe(true)

		const edited = await saved(again.session)

		again.session.close()

		expect(await rows(edited)).toEqual([
			["1", "10", "1", "#N/A", "18", "2", "1", "2"],
			["5", "20", "2", "", "", "10", "3", "4"],
			["3", "30", "3", "", "", "6"]
		])
	})

	it("leave ordinary formulas reading one value from a range so, copied or typed with the @ they show", async () => {
		const formula = (text: string): string =>
			`<table:table-cell table:formula="of:=${text}" office:value-type="float" office:value="2"><text:p>2</text:p></table:table-cell>`
		const rowsXml = SOURCE.replace(cell(10), `${cell(10)}${formula("Price*2")}${formula("[.A1:.A3]*2")}`)
		const { session, sheet } = await open(
			odsBytes({
				body:
					rowsXml +
					'<table:named-expressions><table:named-range table:name="Price" table:base-cell-address="$One.$A$1" table:cell-range-address="$One.$A$1:.$A$3"/></table:named-expressions>'
			})
		)
		const copy = await session.query("copy", { sheet, range: { startRow: 0, startCol: 2, endRow: 0, endCol: 3 }, cut: false })

		if (!("clip" in copy)) throw new Error("copy refused")

		const pasted = await session.command({
			type: "clipboard.paste",
			sheet,
			at: { row: 1, col: 4 },
			text: copy.text,
			clip: copy.clip
		})

		expect(pasted.ok).toBe(true)
		expect((await session.command(set(sheet, 2, 4, "=@A1:A3+1"))).ok).toBe(true)

		const written = await saved(session)

		session.close()
		expect((await rows(written)).map(shown => shown.slice(4))).toEqual([[], ["4", "0"], ["4"]])

		const xml = strFromU8(unzipSync(written)["content.xml"] ?? new Uint8Array(0))

		expect(xml.match(/table:formula="of:=Price\*2"/gu)).toHaveLength(2)
		expect(xml).toContain('table:formula="of:=[.A1:.A3]+1"')
		expect(xml).not.toContain("number-matrix")
	})

	it("take an ordinary formula copied from an older workbook as one, whatever its names are here", async () => {
		const older = await openFixture({
			sheets: [{ name: "One", body: '<sheetData><row r="1"><c r="B1"><f>Price*2+A1:A3</f><v>4</v></c></row></sheetData>' }],
			workbookTail: '<definedNames><definedName name="Price">One!$A$1:$A$3</definedName></definedNames>'
		})
		const range = { startRow: 0, startCol: 1, endRow: 0, endCol: 1 }
		const { html } = await older.session.query("copyHtml", { sheet: older.info.sheets[0]?.id ?? 0, range })
		const { session, sheet } = await open(odsBytes({ body: SOURCE }))
		const pasted = await session.command({ type: "clipboard.pasteHtml", sheet, at: { row: 0, col: 2 }, html: html ?? "", text: "" })

		expect(pasted.ok).toBe(true)

		const written = await saved(session)

		session.close()
		older.session.close()
		expect(strFromU8(unzipSync(written)["content.xml"] ?? new Uint8Array(0))).toContain('table:formula="of:=Price*2+[.B1:.B3]"')
	})

	it("convert to SpreadsheetML as array formulas without cell metadata the package lacks", async () => {
		const { session, sheet } = await open(odsBytes({ body: SOURCE }))

		expect((await session.command(set(sheet, 0, 2, "=A1:A3*2"))).ok).toBe(true)

		const written = await saved(session)

		session.close()

		const result = await convertSheet(written, "ods", "xlsx")

		if (!result.ok) throw new Error(`${result.reason}: ${result.message}`)

		const files = unzipSync(result.bytes)
		const sheetXml = strFromU8(files["xl/worksheets/sheet1.xml"] ?? new Uint8Array(0))

		expect(sheetXml).toContain('t="array" ref="C1:C3"')
		expect(sheetXml).not.toContain(" cm=")
	})
})

// A row of cells as markup: a number, an error's name, null for none, or markup of its own.
function row(...values: readonly (number | string | null)[]): string {
	return `<table:table-row>${values
		.map(value => (value === null ? "<table:table-cell/>" : typeof value === "number" ? cell(value) : value))
		.join("")}</table:table-row>`
}

// A matrix formula's first cell as another application, or a version before arrays were marked, writes it.
function matrix(formula: string, rowCount: number, cols: number, value: number | string): string {
	const result =
		typeof value === "number"
			? `office:value-type="float" office:value="${value}"`
			: 'office:value-type="float" office:value="0" calcext:value-type="error"'

	return `<table:table-cell table:formula="of:=${formula}" table:number-matrix-columns-spanned="${cols}" table:number-matrix-rows-spanned="${rowCount}" ${result}><text:p>${value}</text:p></table:table-cell>`
}

// The start tags of a content.xml's matrix cells.
function matrices(bytes: Uint8Array): string[] {
	return [...odsContent(bytes).matchAll(/<table:table-cell[^>]*number-matrix[^>]*>/g)].map(match => match[0])
}

const FREQUENCY = "FREQUENCY([.A1:.A5];[.B1:.B2])"

describe("matrix formulas of another application in an ODS", () => {
	// A1:A5 = 1..5, B1:B2 = 2, 4: FREQUENCY gives 2, 2, 1, over C1:C2 alone.
	const frequency = (below: number | null): Uint8Array =>
		odsBytes({
			body: table("One", row(1, 2, matrix(FREQUENCY, 2, 1, 2)) + row(2, 4, 2) + row(3, null, below) + row(4) + row(5))
		})

	for (const [label, below] of [
		["an occupied", 999],
		["a free", null]
	] as const)
		it(`keep a block smaller than its result beside ${label} cell`, async () => {
			const { session, sheet } = await open(frequency(below))

			expect((await session.command(set(sheet, 0, 0, "5"))).ok).toBe(true)

			const written = await saved(session)

			session.close()

			expect(await rows(written)).toEqual([
				["5", "2", "1"],
				["2", "4", "2"],
				["3", "", ...(below === null ? [] : [String(below)])].slice(0, below === null ? 1 : 3),
				["4"],
				["5"]
			])
			expect(matrices(written)).toHaveLength(1)
			expect(matrices(written)[0]).toContain('table:number-matrix-rows-spanned="2"')
		})

	it("keep a row repeated down their block, its undo and an edit inside it refused", async () => {
		// D1:E3 = {=A1:B1*2}.
		const bytes = odsBytes({
			body: table(
				"One",
				row(1, 2, null, matrix("[.A1:.B1]*2", 3, 2, 2), 4) + row(null, null, null, 2, 4) + row(null, null, null, 2, 4)
			)
		})
		const { session, sheet } = await open(bytes)
		const block = async (): Promise<(string | undefined)[]> => {
			const shown = tileTexts(await firstTile(session, sheet))

			return ["0,3", "0,4", "1,3", "1,4", "2,3", "2,4"].map(key => shown.get(key))
		}

		expect(refusalOf(await session.command(set(sheet, 1, 3, "7")))).toBe("arrayFormula")
		expect((await session.command(set(sheet, 0, 0, "5"))).ok).toBe(true)
		expect(await block()).toEqual(["10", "4", "10", "4", "10", "4"])

		const written = await saved(session)

		expect(matrices(written)[0]).toContain('table:number-matrix-columns-spanned="2" table:number-matrix-rows-spanned="3"')

		await session.undo()
		expect(await block()).toEqual(["2", "4", "2", "4", "2", "4"])
		session.close()
	})

	it("keep one cell of a wider result, beside a filled one", async () => {
		// LINEST(B1:B3;A1:A3) gives the slope and the intercept, one cell holding the slope.
		const { session, sheet } = await open(
			odsBytes({ body: table("One", row(1, 2, matrix("LINEST([.B1:.B3];[.A1:.A3])", 1, 1, 2), 77) + row(2, 4) + row(3, 6)) })
		)

		for (const [at, value] of [
			[0, "3"],
			[1, "6"],
			[2, "9"]
		] as const)
			expect((await session.command(set(sheet, at, 1, value))).ok).toBe(true)

		const written = await saved(session)

		session.close()
		expect(await rows(written)).toEqual([
			["1", "3", "3", "77"],
			["2", "6"],
			["3", "9"]
		])
		expect(matrices(written)[0]).toContain('table:number-matrix-rows-spanned="1"')
	})

	it("are written as they were by an edit elsewhere, in their row too", async () => {
		const { session, sheet } = await open(frequency(999))

		expect((await session.command(set(sheet, 6, 4, "x"))).ok).toBe(true)
		expect((await session.command(set(sheet, 0, 4, "y"))).ok).toBe(true)

		const written = await saved(session)

		session.close()
		expect(matrices(written)[0]).toBe(matrix(FREQUENCY, 2, 1, 2).replace(/<text:p>.*/, ""))
	})
})

describe("a block a file does not mark, whose stored results are not what its formula gives now", () => {
	const NOON = new Date(2023, 2, 15, 12)
	const DAY = (Date.UTC(2023, 2, 15) - Date.UTC(1899, 11, 30)) / 86_400_000
	const sum = (formula: string, value: number): string => matrix(formula, 1, 1, value).replace(/ table:number-matrix-\S+/g, "")
	// D1:E3 = {=TODAY()-A1:B1}, stored on an earlier day; C1:C4 = {=A1:A2*2}, one row more than its result twice.
	const repeated = table(
		"One",
		row(DAY - 100, DAY - 200, null, matrix("TODAY()-[.A1:.B1]", 3, 2, 10), 20, sum("SUM([.D1:.E3])", 90)) +
			row(null, null, null, 10, 20) +
			row(null, null, null, 10, 20)
	)
	const longer = (stored: number | null): string =>
		table(
			"One",
			row(1, sum("[.C2]", stored ?? 0), matrix("[.A1:.A2]*2", 4, 1, stored ?? 0)) +
				row(2, null, stored) +
				row(3, null, stored) +
				row(4, null, stored)
		)

	beforeEach(() => {
		vi.useFakeTimers({ toFake: ["Date"], now: NOON })
	})

	afterEach(() => {
		vi.useRealTimers()
	})

	for (const [label, body, input, expected] of [
		["on another day", repeated, String(DAY - 101), { "0,3": "101", "2,3": "101", "0,4": "200", "2,4": "200", "0,5": "903" }],
		["wrong", longer(77), "5", { "0,2": "10", "1,2": "4", "2,2": "#N/A", "3,2": "#N/A", "0,1": "4" }],
		["missing", longer(null), "5", { "0,2": "10", "1,2": "4", "2,2": "#N/A", "3,2": "#N/A", "0,1": "4" }]
	] as const)
		it(`gives an edit every result it calculates, stored ${label}`, async () => {
			const shown: Record<string, string | undefined>[] = []

			// Marked as a block, the same.
			for (const mark of ["", ' filen:dynamic-array="false"']) {
				const { session, sheet } = await open(
					odsBytes({
						namespaces: `${ODS_NS} xmlns:filen="urn:filen:office"`,
						body: body.replace(/(rows-spanned="[34]")/, `$1${mark}`)
					})
				)

				expect((await session.command(set(sheet, 0, 0, input))).ok).toBe(true)

				const texts = tileTexts(await firstTile(session, sheet))

				shown.push(Object.fromEntries(Object.keys(expected).map(key => [key, texts.get(key)])))
				session.close()
			}

			expect(shown).toEqual([expected, expected])
		})
})

describe("a first command sent before the engine is built, to an unmarked block", () => {
	// D1:E3 = {=A1:B1*2}, its row repeated down.
	const repeated = odsBytes({
		body: table("One", row(1, 2, null, matrix("[.A1:.B1]*2", 3, 2, 2), 4) + row(null, null, null, 2, 4) + row(null, null, null, 2, 4))
	})
	const inner: SheetRange = { startRow: 1, startCol: 3, endRow: 1, endCol: 3 }
	const commands: readonly (readonly [string, (sheet: number) => SheetCommand])[] = [
		["clears an inner cell", sheet => ({ type: "cells.clear", sheet, ranges: [inner], what: "contents" })],
		["types into an inner cell", sheet => set(sheet, 1, 3, "77")],
		["fills an inner cell", sheet => ({ type: "fill.copy", sheet, ranges: [{ ...inner, startCol: 2 }], direction: "right" })]
	]

	for (const [label, command] of commands)
		it(`is refused where it ${label}`, async () => {
			const { session, sheet } = await open(repeated, false)

			expect(refusalOf(await session.command(command(sheet)))).toBe("arrayFormula")
			expect((await session.command(set(sheet, 0, 0, "5"))).ok).toBe(true)

			const written = await saved(session)

			session.close()
			expect(await rows(written)).toEqual([
				["5", "2", "", "10", "4"],
				["", "", "", "10", "4"],
				["", "", "", "10", "4"]
			])
		})

	it("is refused on a group of sheets", async () => {
		const { session, sheet } = await open(repeated, false)

		expect(refusalOf(await session.command({ type: "sheets.group", sheets: [sheet], command: set(sheet, 1, 3, "77") }))).toBe(
			"arrayFormula"
		)
		session.close()
	})

	it("is refused in a sheet of so many blocks that the engine is built again with them", async () => {
		const count = 300
		const body = Array.from({ length: count }, (_, i) => {
			const at = 2 * i + 1

			return row(at, 1, null, matrix(`[.A${at}:.B${at}]*2`, 2, 2, 2 * at), 2) + row(null, null, null, 2 * at, 2)
		}).join("")
		const { session, sheet } = await open(odsBytes({ body: table("One", body) }), false)

		expect(refusalOf(await session.command(set(sheet, 1, 3, "77")))).toBe("arrayFormula")
		expect((await session.command(set(sheet, 0, 0, "5"))).ok).toBe(true)

		const written = await saved(session)

		session.close()
		expect((await rows(written)).slice(0, 4)).toEqual([
			["5", "1", "", "10", "2"],
			["", "", "", "10", "2"],
			["3", "1", "", "6", "2"],
			["", "", "", "6", "2"]
		])
	})

	it("enters an array on its first cell over the whole block", async () => {
		const { session, sheet } = await open(repeated, false)
		const first: SheetRange = { startRow: 0, startCol: 3, endRow: 0, endCol: 3 }

		expect((await session.command({ type: "cells.array", sheet, range: first, entry: "=A1:B1*3" })).ok).toBe(true)

		const written = await saved(session)

		session.close()
		expect(matrices(written)[0]).toContain('table:number-matrix-columns-spanned="2" table:number-matrix-rows-spanned="3"')
		expect(await rows(written)).toEqual([
			["1", "2", "", "3", "6"],
			["", "", "", "3", "6"],
			["", "", "", "3", "6"]
		])
	})
})

describe("an array put back by an undo", () => {
	const cleared = (sheet: number, col: number): SheetCommand => ({
		type: "cells.clear",
		sheet,
		ranges: [{ startRow: 0, startCol: col, endRow: 8999, endCol: col }],
		what: "contents"
	})
	const BODY =
		'<row r="1"><c r="A1"><v>1</v></c><c r="B1"><v>2</v></c><c r="C1"><f t="array" ref="C1:C2">FREQUENCY(A1:A5,B1:B2)</f><v>2</v></c></row>'
	const XLSX = `<sheetData>${BODY}<row r="2"><c r="A2"><v>2</v></c><c r="B2"><v>4</v></c><c r="C2"><v>2</v></c></row><row r="3"><c r="A3"><v>3</v></c></row><row r="4"><c r="A4"><v>4</v></c></row><row r="5"><c r="A5"><v>5</v></c></row></sheetData>`
	const opened = {
		ods: () => open(odsBytes({ body: table("One", row(1, 2, matrix(FREQUENCY, 2, 1, 2)) + row(2, 4, 2) + row(3) + row(4) + row(5)) })),
		xlsx: async () => {
			const { session, info } = await openFixture({ sheets: [{ name: "One", body: XLSX }] })

			await session.intent()

			return { session, sheet: info.sheets[0]?.id ?? 0 }
		}
	}

	for (const kind of ["ods", "xlsx"] as const)
		for (const [label, command] of [
			["clear", (sheet: number) => cleared(sheet, 2)],
			["deletion of its rows", (sheet: number): SheetCommand => ({ type: "axis.delete", sheet, axis: "rows", at: 0, count: 2 })]
		] as const)
			it(`calculates a block again after the undo of a ${label} (${kind})`, async () => {
				const { session, sheet } = await opened[kind]()

				expect((await session.command(command(sheet))).ok).toBe(true)
				expect((await session.undo()).ok).toBe(true)
				// 1 of 5, 2, 3, 4, 5 up to 2; 2 up to 4.
				expect((await session.command(set(sheet, 0, 0, "5"))).ok).toBe(true)
				expect((await session.command(set(sheet, 0, 5, "=SUM(C1:C2)"))).ok).toBe(true)

				const shown = tileTexts(await firstTile(session, sheet))

				expect(["0,2", "1,2", "0,5"].map(key => shown.get(key))).toEqual(["1", "2", "3"])
				session.close()
			})

	for (const [label, row, input] of [
		["a value typed into its cells", 1, "7"],
		["a formula giving more in its place", 0, "=SEQUENCE(A2*2)"]
	] as const)
		it(`spills a dynamic one again after the undo of ${label}`, async () => {
			const { session, sheet } = await open(odsBytes({ body: SOURCE }))

			expect((await session.command(set(sheet, 0, 3, "=SEQUENCE(A3)"))).ok).toBe(true)
			expect((await session.command(set(sheet, row, 3, input))).ok).toBe(true)
			expect((await session.undo()).ok).toBe(true)
			expect((await session.command(set(sheet, 2, 0, "4"))).ok).toBe(true)

			const shown = tileTexts(await firstTile(session, sheet))

			expect(["0,3", "1,3", "2,3", "3,3"].map(key => shown.get(key))).toEqual(["1", "2", "3", "4"])
			session.close()
		})

	const typed = {
		ods: () => open(odsBytes({ body: SOURCE })),
		xlsx: async () => {
			const { session, info } = await openFixture({
				sheets: [
					{
						name: "One",
						body: `<sheetData>${[1, 2, 3].map(n => `<row r="${n}"><c r="A${n}"><v>${n}</v></c><c r="B${n}"><v>${n * 10}</v></c></row>`).join("")}</sheetData>`
					}
				]
			})

			await session.intent()

			return { session, sheet: info.sheets[0]?.id ?? 0 }
		}
	}

	for (const kind of ["ods", "xlsx"] as const) {
		const deleted = (axis: "rows" | "cols", at: number) => (sheet: number) =>
			({ type: "axis.delete", sheet, axis, at, count: 1 }) satisfies SheetCommand

		for (const [label, formula, own, command, input, expected] of [
			[
				"an input's edit, made again",
				"=A1:A3*B1",
				null,
				(sheet: number) => set(sheet, 1, 0, "7"),
				[1, 0, "7"],
				["10|", "70|", "30|", "|"]
			],
			["the deletion of its second row", "=A1:A3*2", null, deleted("rows", 1), [0, 0, "9"], ["18|", "4|", "6|", "|"]],
			["the deletion of its last row", "=SORT(A1:A3)", null, deleted("rows", 2), [2, 0, "0"], ["0|", "1|", "2|", "|"]],
			["the deletion of its second column", "=A1:B1*2", null, deleted("cols", 4), [0, 1, "9"], ["2|18", "|", "|", "|"]],
			["a deletion it then shrinks after", "=SEQUENCE(A2,2)", null, deleted("rows", 1), [1, 0, "1"], ["1|2", "|", "|", "|"]],
			// Without its second row it gives four rows, for the two it has.
			[
				"a deletion it grew after",
				"=SEQUENCE(6-SUM(A1:A3)*2+A3*2)",
				[0, "2"],
				deleted("rows", 1),
				[0, 0, "0"],
				["1|", "2|", "|", "|"]
			],
			[
				"cells deleted out of its range",
				"=A1:A3*2",
				null,
				(sheet: number): SheetCommand => ({
					type: "cells.shift",
					sheet,
					range: { startRow: 1, startCol: 3, endRow: 1, endCol: 3 },
					edit: "delete",
					axis: "rows"
				}),
				[0, 0, "9"],
				["18|", "4|", "6|", "|"]
			],
			["the deletion of the value blocking it", "=A1:A3*2", [1, "0"], deleted("rows", 1), [0, 0, "9"], ["#SPILL!|", "0|", "|", "|"]]
		] as const)
			for (const again of [false, true])
				it(`spills a dynamic one after the undo of ${label}${again ? ", redone and undone" : ""} (${kind})`, async () => {
					const { session, sheet } = await typed[kind]()

					if (own !== null) expect((await session.command(set(sheet, own[0], own[0] === 0 ? 0 : 3, own[1]))).ok).toBe(true)

					expect((await session.command(set(sheet, 0, 3, formula))).ok).toBe(true)

					const before = tileTexts(await firstTile(session, sheet))

					expect((await session.command(command(sheet))).ok).toBe(true)
					expect((await session.undo()).ok).toBe(true)

					if (again) {
						expect((await session.redo()).ok).toBe(true)
						expect((await session.undo()).ok).toBe(true)
					}

					expect(tileTexts(await firstTile(session, sheet))).toEqual(before)
					expect((await session.command(set(sheet, input[0], input[1], input[2]))).ok).toBe(true)

					const shown = tileTexts(await firstTile(session, sheet))

					expect([0, 1, 2, 3].map(at => `${shown.get(`${at},3`) ?? ""}|${shown.get(`${at},4`) ?? ""}`)).toEqual(expected)
					session.close()
				})
	}

	for (const kind of ["ods", "xlsx"] as const) {
		const column = async ({ session, sheet }: Awaited<ReturnType<typeof open>>): Promise<(string | undefined)[]> => {
			const shown = tileTexts(await firstTile(session, sheet))

			return ["0,3", "1,3", "2,3", "3,3", "0,5"].map(key => shown.get(key))
		}

		for (const input of ["", "7"])
			it(`shows and saves a dynamic one whole under manual calculation, ${input === "" ? "cleared" : "written over"}, calculated and put back (${kind})`, async () => {
				const opened = await typed[kind]()
				const { session, sheet } = opened
				const run = async (command: SheetCommand): Promise<void> => {
					expect((await session.command(command)).ok).toBe(true)
				}

				await run({ type: "calc.mode", mode: "manual" })
				await run(set(sheet, 0, 3, "=A1:A3*2"))
				await run(set(sheet, 0, 5, "=SUM(D1:D3)"))
				await run({ type: "calc.now" })
				await run(set(sheet, 0, 3, input))
				await run({ type: "calc.now" })
				expect((await session.undo()).ok).toBe(true)
				await run({ type: "calc.now" })
				expect(await column(opened)).toEqual(["2", "4", "6", undefined, "12"])

				if (kind === "ods") expect((await rows(await saved(session))).map(cells => cells[3])).toEqual(["2", "4", "6"])
				else
					expect(strFromU8(unzipSync(await saved(session))["xl/worksheets/sheet1.xml"] ?? new Uint8Array(0))).toMatch(
						/ref="D1:D3">A1:A3\*2<\/f><v>2<[\s\S]*<c r="D2"><v>4<[\s\S]*<c r="D3"><v>6</u
					)

				// Redone and undone again, an input changed in between.
				expect((await session.redo()).ok).toBe(true)
				await run({ type: "calc.now" })
				expect(await column(opened)).toEqual([
					input === "" ? undefined : input,
					undefined,
					undefined,
					undefined,
					input === "" ? "0" : input
				])
				expect((await session.undo()).ok).toBe(true)
				await run(set(sheet, 1, 0, "5"))
				await run({ type: "calc.now" })
				expect(await column(opened)).toEqual(["2", "10", "6", undefined, "18"])
				session.close()
			})

		it(`shows a dynamic one reading a range whose sort was put back, both calculated when asked (${kind})`, async () => {
			const opened = await typed[kind]()
			const { session, sheet } = opened
			const run = async (command: SheetCommand): Promise<void> => {
				expect((await session.command(command)).ok).toBe(true)
			}

			// The sorted cells hold a formula, which calculates what manual calculation holds.
			await run(set(sheet, 0, 1, "=A1*10"))
			await run(set(sheet, 0, 3, "=A1:A3*2"))
			await run(set(sheet, 0, 5, "=SUM(D1:D2)"))
			await run({ type: "calc.mode", mode: "manual" })
			await run({
				type: "sort.apply",
				sheet,
				range: { startRow: 0, startCol: 0, endRow: 2, endCol: 1 },
				orientation: "rows",
				header: false,
				caseSensitive: false,
				keys: [{ index: 0, descending: true }]
			})
			await run({ type: "calc.now" })
			expect(await column(opened)).toEqual(["6", "4", "2", undefined, "10"])
			expect((await session.undo()).ok).toBe(true)
			await run({ type: "calc.now" })
			expect(await column(opened)).toEqual(["2", "4", "6", undefined, "6"])
			session.close()
		})

		it(`takes back what a cleared array left for Calculate Now, after another one typed there was undone (${kind})`, async () => {
			const opened = await typed[kind]()
			const { session, sheet } = opened

			for (const command of [
				{ type: "calc.mode", mode: "manual" },
				set(sheet, 0, 3, "=SEQUENCE(A2)"),
				set(sheet, 0, 3, ""),
				set(sheet, 0, 3, "=SORT(A1:A3)")
			] satisfies SheetCommand[])
				expect((await session.command(command)).ok).toBe(true)

			expect((await session.undo()).ok).toBe(true)
			expect((await session.command(set(sheet, 0, 0, "3"))).ok).toBe(true)
			expect((await session.command({ type: "calc.now" })).ok).toBe(true)
			expect(await column(opened)).toEqual([undefined, undefined, undefined, undefined, undefined])
			session.close()
		})

		for (const [label, first, second, reach] of [
			["fewer", "=1+2", "=1+1", 3],
			["more", "=1+1", "=2+2", 2]
		] as const)
			it(`saves the range of a dynamic one whose input was edited to give ${label} cells and put back, under manual calculation (${kind})`, async () => {
				const { session, sheet } = await typed[kind]()

				for (const command of [
					set(sheet, 0, 2, first),
					set(sheet, 0, 3, "=SEQUENCE(C1)"),
					set(sheet, 0, 5, "=SUM(D1:D9)"),
					{ type: "calc.mode", mode: "manual" },
					set(sheet, 0, 2, second)
				] satisfies SheetCommand[])
					expect((await session.command(command)).ok).toBe(true)

				expect((await session.undo()).ok).toBe(true)
				expect((await session.command({ type: "calc.now" })).ok).toBe(true)

				const bytes = await saved(session)

				session.close()

				if (kind === "ods") expect(matrices(bytes)[0]).toContain(`table:number-matrix-rows-spanned="${reach}"`)
				else expect(strFromU8(unzipSync(bytes)["xl/worksheets/sheet1.xml"] ?? new Uint8Array(0))).toContain(`ref="D1:D${reach}"`)

				const again = await inThreadSheetHost().open(bytes, { kind, slicing: IMMEDIATE }, () => undefined)

				if (again.kind !== "opened") throw new Error(again.kind)

				await again.session.intent()

				const reopened = { session: again.session, sheet: again.info.sheets[0]?.id ?? 0 }

				expect((await reopened.session.command({ type: "calc.mode", mode: "auto" })).ok).toBe(true)
				expect((await reopened.session.command(set(reopened.sheet, 0, 2, "=2+2"))).ok).toBe(true)
				expect(await column(reopened)).toEqual(["1", "2", "3", "4", "10"])
				reopened.session.close()
			})

		for (const [label, before, undos] of [
			["whose input was edited, both undone", ["=1+2"], 2],
			["typed where a longer one was cleared", [], 1]
		] as const)
			it(`leaves no value of another one typed over a dynamic one ${label}, under manual calculation (${kind})`, async () => {
				const opened = await typed[kind]()
				const { session, sheet } = opened
				const run = async (command: SheetCommand): Promise<void> => {
					expect((await session.command(command)).ok).toBe(true)
				}

				await run(set(sheet, 0, 2, "=1+1"))
				await run(set(sheet, 0, 5, "=SUM(D1:D9)"))
				await run({ type: "calc.mode", mode: "manual" })

				if (before.length === 0) {
					await run(set(sheet, 0, 3, "=SEQUENCE(A3)*5"))
					await run(set(sheet, 0, 3, ""))
				}

				await run(set(sheet, 0, 3, "=SEQUENCE(C1)"))

				for (const input of before) await run(set(sheet, 0, 2, input))

				await run(set(sheet, 0, 3, "=SORT(A1:A3)"))

				for (let i = 0; i < undos; i++) expect((await session.undo()).ok).toBe(true)

				await run({ type: "calc.now" })
				expect(await column(opened)).toEqual(["1", "2", undefined, undefined, "3"])
				// Free to spill there again.
				await run(set(sheet, 0, 2, "=2+2"))
				await run({ type: "calc.now" })
				expect(await column(opened)).toEqual(["1", "2", "3", "4", "10"])
				session.close()
			})
	}

	it("spills a dynamic one again, over more cells than the engine is given at once too", async () => {
		const { session, sheet } = await open(odsBytes({ body: SOURCE }))

		expect((await session.command(set(sheet, 0, 3, "=A1:A3*2"))).ok).toBe(true)
		expect((await session.command(set(sheet, 0, 4, "=SEQUENCE(9000)*A1"))).ok).toBe(true)
		expect((await session.command(set(sheet, 0, 5, "=SUM(E1:E9000)"))).ok).toBe(true)

		for (const col of [3, 4]) {
			expect((await session.command(cleared(sheet, col))).ok).toBe(true)
			expect((await session.undo()).ok).toBe(true)
		}

		expect((await session.command(set(sheet, 0, 0, "10"))).ok).toBe(true)

		const shown = tileTexts(await firstTile(session, sheet))

		expect(["0,3", "1,3", "2,3", "0,4", "1,4", "0,5"].map(key => shown.get(key))).toEqual(["20", "4", "6", "10", "20", "405045000"])
		session.close()
	})
})

describe("an array moved over cells it spilled the same values into", () => {
	const sheets = {
		ods: () => open(odsBytes({ body: SOURCE })),
		xlsx: async () => {
			const { session, info } = await openFixture({ sheets: [{ name: "One", body: "<sheetData/>" }] })

			await session.intent()

			return { session, sheet: info.sheets[0]?.id ?? 0 }
		}
	}
	// The array stands in row 1 (or 2) of D or E, four cells long; its total far from it.
	const shift = (sheet: number, edit: "insert" | "delete", axis: "rows" | "cols"): SheetCommand => ({
		type: "cells.shift",
		sheet,
		range: { startRow: 0, startCol: 3, endRow: 0, endCol: 3 },
		edit,
		axis
	})

	for (const kind of ["ods", "xlsx"] as const)
		for (const [label, down, across, values, total] of [
			["equal numbers", "SEQUENCE(4,1,5,0)", "SEQUENCE(1,4,5,0)", ["5", "5", "5", "5"], "20"],
			["two equal numbers side by side", "IF(SEQUENCE(4)=3,1,2)", "IF(SEQUENCE(1,4)=3,1,2)", ["2", "2", "1", "2"], "7"],
			["zeros", "SEQUENCE(4)*0", "SEQUENCE(1,4)*0", ["0", "0", "0", "0"], "0"],
			["equal texts", 'REPT("yes",SEQUENCE(4)^0)', 'REPT("yes",SEQUENCE(1,4)^0)', ["yes", "yes", "yes", "yes"], "0"]
		] as const)
			for (const axis of ["rows", "cols"] as const)
				for (const edit of ["insert", "delete"] as const)
					it(`keeps all of ${label}, cells ${edit === "insert" ? "inserted" : "deleted"} ${axis === "rows" ? "above" : "beside"} it (${kind})`, async () => {
						const { session, sheet } = await sheets[kind]()
						const run = async (command: SheetCommand): Promise<void> => {
							expect((await session.command(command)).ok).toBe(true)
						}
						const at = edit === "insert" ? 0 : 1
						const from = axis === "rows" ? ([at, 3] as const) : ([0, 3 + at] as const)
						// Six cells from where it can stand first: the four it has, and none left behind.
						const shown = async (source: Awaited<ReturnType<typeof open>>): Promise<string[]> => {
							const texts = tileTexts(await firstTile(source.session, source.sheet))
							const cells = Array.from({ length: 6 }, (_, k) => (axis === "rows" ? `${k},3` : `0,${3 + k}`))

							return [...cells, "20,0", "20,1"].map(key => texts.get(key) ?? "")
						}
						const placed = (offset: number): string[] => [
							...Array.from({ length: 6 }, (_, k) => values[k - offset] ?? ""),
							total,
							"4"
						]
						const range = axis === "rows" ? "D1:D9" : "D1:L1"

						await run(set(sheet, from[0], from[1], `=${axis === "rows" ? down : across}`))
						await run(set(sheet, 20, 0, `=SUM(${range})`))
						await run(set(sheet, 20, 1, `=COUNTA(${range})`))
						expect(await shown({ session, sheet })).toEqual(placed(at))
						await run(shift(sheet, edit, axis))
						expect(await shown({ session, sheet })).toEqual(placed(1 - at))
						expect((await session.undo()).ok).toBe(true)
						expect(await shown({ session, sheet })).toEqual(placed(at))
						expect((await session.redo()).ok).toBe(true)
						expect(await shown({ session, sheet })).toEqual(placed(1 - at))

						const again = await inThreadSheetHost().open(await saved(session), { kind, slicing: IMMEDIATE }, () => undefined)

						if (again.kind !== "opened") throw new Error(again.kind)

						expect(await shown({ session: again.session, sheet: again.info.sheets[0]?.id ?? 0 })).toEqual(placed(1 - at))
						again.session.close()
						session.close()
					})
})

describe("what reads an array a value is typed in the way of", () => {
	const sheets = {
		ods: () => open(odsBytes({ body: SOURCE })),
		xlsx: async () => {
			const { session, info } = await openFixture({ sheets: [{ name: "One", body: "<sheetData/>" }] })

			await session.intent()

			return { session, sheet: info.sheets[0]?.id ?? 0 }
		}
	}
	// Each reader, what it gives while the array spills and while it is blocked.
	const readers = [
		["=D1+1", "2", "#SPILL!"],
		["=SUM(D1:D9)", "6", "#SPILL!"],
		["=D2*2", "4", "14"],
		["=COUNT(D1:D3)", "3", "1"],
		['=SUM(INDIRECT("D1:D3"))', "6", "#SPILL!"],
		["=IFERROR(SUM(D1:D3),99)", "6", "99"]
	] as const

	for (const kind of ["ods", "xlsx"] as const)
		it(`calculates again as it is blocked, undone, redone and cleared (${kind})`, async () => {
			const opened = await sheets[kind]()
			const { session, sheet } = opened
			// The spill range itself, which OpenFormula cannot say.
			const list = kind === "xlsx" ? [...readers, ["=SUM(D1#)", "6", "#SPILL!"] as const] : readers
			const shown = async (): Promise<(string | undefined)[]> => {
				const texts = tileTexts(await firstTile(session, sheet))

				return list.map((_, k) => texts.get(`20,${String(k)}`))
			}
			const spilled = list.map(([, value]) => value)
			const blocked = list.map(([, , value]) => value)

			expect((await session.command(set(sheet, 0, 3, "=SEQUENCE(3)"))).ok).toBe(true)

			for (const [k, [formula]] of list.entries()) expect((await session.command(set(sheet, 20, k, formula))).ok).toBe(true)

			expect(await shown()).toEqual(spilled)
			expect((await session.command(set(sheet, 1, 3, "7"))).ok).toBe(true)
			expect(await shown()).toEqual(blocked)
			expect((await session.undo()).ok).toBe(true)
			expect(await shown()).toEqual(spilled)
			expect((await session.redo()).ok).toBe(true)
			expect(await shown()).toEqual(blocked)
			expect((await session.command(set(sheet, 1, 3, ""))).ok).toBe(true)
			expect(await shown()).toEqual(spilled)
			session.close()
		})
})

describe("arrays entered here in an ODS", () => {
	const array = (sheet: number, range: SheetRange, entry: string): SheetCommand => ({ type: "cells.array", sheet, range, entry })

	it("keep a Ctrl+Shift+Enter block larger or as large as its result once reopened", async () => {
		const { session, sheet } = await open(odsBytes({ body: SOURCE }))

		// D1:D5 past its three values; F1:F3 as many, F4 filled below.
		expect((await session.command(array(sheet, { startRow: 0, startCol: 3, endRow: 4, endCol: 3 }, "=A1:A3*2"))).ok).toBe(true)
		expect((await session.command(array(sheet, { startRow: 0, startCol: 5, endRow: 2, endCol: 5 }, "=B1:B3*2"))).ok).toBe(true)

		const written = await saved(session)

		session.close()
		expect(matrices(written).map(tag => /filen:dynamic-array="(\w+)"/.exec(tag)?.[1])).toEqual(["false", "false"])

		const again = await open(written)

		expect(refusalOf(await again.session.command(set(again.sheet, 1, 5, "7")))).toBe("arrayFormula")
		expect((await again.session.command(set(again.sheet, 0, 0, "9"))).ok).toBe(true)

		const edited = await saved(again.session)

		again.session.close()
		expect(await rows(edited)).toEqual([
			["9", "10", "", "18", "", "20"],
			["2", "20", "", "4", "", "40"],
			["3", "30", "", "6", "", "60"],
			["", "", "", "#N/A"],
			["", "", "", "#N/A"]
		])
	})

	it("gain or lose the mark when an array is entered again as the other kind", async () => {
		const first = await open(odsBytes({ body: SOURCE }))

		expect((await first.session.command(set(first.sheet, 0, 3, "=A1:A3*2"))).ok).toBe(true)

		const dynamic = await saved(first.session)

		first.session.close()
		expect(matrices(dynamic)[0]).toContain('filen:dynamic-array="true"')

		const second = await open(dynamic)

		expect((await second.session.command(array(second.sheet, { startRow: 0, startCol: 3, endRow: 2, endCol: 3 }, "=A1:A3*2"))).ok).toBe(
			true
		)

		const fixed = await saved(second.session)

		second.session.close()
		expect(matrices(fixed)[0]).toContain('filen:dynamic-array="false"')
	})

	it("marks an unmarked matrix entered again over the same cells", async () => {
		const bytes = odsBytes({ body: table("One", row(1, matrix("[.A1:.A2]*2", 2, 1, 2)) + row(2, 4)) })
		const { session, sheet } = await open(bytes)

		expect((await session.command(array(sheet, { startRow: 0, startCol: 1, endRow: 1, endCol: 1 }, "=A1:A2*2"))).ok).toBe(true)

		const written = await saved(session)

		session.close()
		expect(matrices(written)[0]).toContain('filen:dynamic-array="false"')
	})

	it("keep a formula lifted over a range spilling once reopened", async () => {
		// LEN(A1:A3) gives an array though none of its functions returns one.
		const { session, sheet } = await open(odsBytes({ body: SOURCE }))

		expect((await session.command(set(sheet, 0, 3, "=LEN(A1:A3)"))).ok).toBe(true)

		const written = await saved(session)

		session.close()
		expect(matrices(written)[0]).toContain('table:number-matrix-rows-spanned="3" filen:dynamic-array="true"')

		const again = await open(written)

		expect((await again.session.command(set(again.sheet, 1, 3, "7"))).ok).toBe(true)
		expect(tileTexts(await firstTile(again.session, again.sheet)).get("0,3")).toBe("#SPILL!")
		again.session.close()
	})

	it("carry the mark to a copied sheet", async () => {
		const { session, sheet } = await open(odsBytes({ body: SOURCE }))

		expect((await session.command(set(sheet, 0, 3, "=A1:A3*2"))).ok).toBe(true)
		expect((await session.command(array(sheet, { startRow: 0, startCol: 5, endRow: 3, endCol: 5 }, "=B1:B3*2"))).ok).toBe(true)
		expect((await session.command({ type: "sheet.duplicate", sheet })).ok).toBe(true)

		const written = await saved(session)

		session.close()
		expect(matrices(written).map(tag => /filen:dynamic-array="(\w+)"/.exec(tag)?.[1])).toEqual(["true", "false", "true", "false"])
	})

	it("write no attribute of our own into a conforming document", async () => {
		const namespaces = ODS_NS.split(" ")
			.filter(entry => !entry.startsWith("xmlns:loext") && !entry.startsWith("xmlns:calcext"))
			.join(" ")
		const { session, sheet } = await open(odsBytes({ body: SOURCE, namespaces }))

		expect((await session.command(set(sheet, 0, 3, "=A1:A3*2"))).ok).toBe(true)
		expect((await session.command(set(sheet, 0, 4, "=LEN(A1:A3)"))).ok).toBe(true)
		expect((await session.command(array(sheet, { startRow: 0, startCol: 5, endRow: 3, endCol: 5 }, "=B1:B3*2"))).ok).toBe(true)

		const written = await saved(session)

		session.close()
		expect(odsContent(written)).not.toContain("filen")

		// Unmarked, the first still spills once reopened and the last still fills its block.
		const again = await open(written)

		expect((await again.session.command(set(again.sheet, 1, 3, "7"))).ok).toBe(true)
		expect(refusalOf(await again.session.command(set(again.sheet, 1, 5, "7")))).toBe("arrayFormula")
		expect(tileTexts(await firstTile(again.session, again.sheet)).get("0,3")).toBe("#SPILL!")
		again.session.close()
	})
})

describe("dynamic arrays of an ODS saved before they were marked", () => {
	it("spill again: over more cells once their input is longer", async () => {
		// C1:C2 = SEQUENCE(A1), A1 = 2.
		const bytes = odsBytes({ body: table("One", row(2, null, matrix("COM.MICROSOFT.SEQUENCE([.A1])", 2, 1, 1)) + row(null, null, 2)) })
		const { session, sheet } = await open(bytes)

		expect((await session.command(set(sheet, 0, 0, "4"))).ok).toBe(true)

		const written = await saved(session)

		session.close()
		expect(await rows(written)).toEqual([
			["4", "", "1"],
			["", "", "2"],
			["", "", "3"],
			["", "", "4"]
		])
		expect(matrices(written)[0]).toContain('table:number-matrix-rows-spanned="4" filen:dynamic-array="true"')
	})

	it("spill once what blocked one stored as #SPILL! is cleared", async () => {
		const bytes = odsBytes({
			body: table("One", row(1, null, matrix("[.A1:.A3]*2", 1, 1, "#SPILL!")) + row(2, null, 999) + row(3))
		})
		const { session, sheet } = await open(bytes)

		expect(
			(
				await session.command({
					type: "cells.clear",
					sheet,
					ranges: [{ startRow: 1, startCol: 2, endRow: 1, endCol: 2 }],
					what: "contents"
				})
			).ok
		).toBe(true)

		const written = await saved(session)

		session.close()
		expect(await rows(written)).toEqual([
			["1", "", "2"],
			["2", "", "4"],
			["3", "", "6"]
		])
	})
})

describe("array formulas converted from SpreadsheetML to ODS", () => {
	it("are marked dynamic or fixed by their cell metadata", async () => {
		const host = inThreadSheetHost()
		const source = buildFixture({
			sheets: [
				{
					name: "One",
					body: '<sheetData><row r="1"><c r="A1"><v>1</v></c><c r="F1"><f t="array" ref="F1:F2">A1:A2*3</f><v>3</v></c></row><row r="2"><c r="A2"><v>2</v></c><c r="F2"><v>6</v></c></row></sheetData>'
				}
			]
		})
		const opened = await host.open(source, { kind: "xlsx", slicing: IMMEDIATE }, () => undefined)

		if (opened.kind !== "opened") throw new Error(opened.kind)

		await opened.session.intent()
		expect((await opened.session.command(set(opened.info.sheets[0]?.id ?? 0, 0, 3, "=A1:A2*2"))).ok).toBe(true)

		const result = await convertSheet(await saved(opened.session), "xlsx", "ods")

		opened.session.close()

		if (!result.ok) throw new Error(`${result.reason}: ${result.message}`)

		expect(matrices(result.bytes).map(tag => /filen:dynamic-array="(\w+)"/.exec(tag)?.[1])).toEqual(["true", "false"])
	})
})
