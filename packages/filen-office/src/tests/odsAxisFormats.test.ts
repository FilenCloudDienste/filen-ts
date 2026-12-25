import { afterEach, describe, expect, it } from "vitest"
import { odsProof } from "../core/ods/write/save"
import { SHEET_MAX_COLS, SHEET_MAX_ROWS, type SheetCommand, type SheetRange, type SheetSessionApi } from "../core/sheet/protocol"
import type { SheetStore } from "../core/xlsx/model/store"
import { CellKind } from "../core/xlsx/model/types"
import { inThreadSheetHost } from "../dom/sheet/host"
import { openOds } from "../core/ods/open"
import { bytesSource } from "../core/opc/index"
import { odsBytes, odsContent, odsDocument, table } from "./odsFixtures"
import { budget, cpuMs } from "./timing"
import { changeOf, IMMEDIATE } from "./sheetSessionFixtures"

// Whole rows and columns of an .ods sheet formatted or pasted where its rows hold long runs of formatted empty cells,
// which the model keeps as runs and not as cells.

const LAST_ROW = SHEET_MAX_ROWS - 1
const LAST_COL = SHEET_MAX_COLS - 1
const RED = 0xff0000
const GREEN = 0x00ff00
const BLUE = 0x0000ff
const rows = (from: number, to = from): SheetRange => ({ startRow: from, startCol: 0, endRow: to, endCol: LAST_COL })
const columns = (from: number, to = from): SheetRange => ({ startRow: 0, startCol: from, endRow: LAST_ROW, endCol: to })

const fill = (name: string, color: string): string =>
	`<style:style style:name="${name}" style:family="table-cell" style:parent-style-name="Default"><style:table-cell-properties fo:background-color="${color}"/></style:style>`
const wide = (px: number): string =>
	`<style:style style:name="w${String(px)}" style:family="table-column"><style:table-column-properties style:column-width="${String(px * 0.75)}pt"/></style:style>`
const AUTOMATIC = fill("red", "#ff0000") + fill("green", "#00ff00") + [76, 85, 113, 189].map(wide).join("")
const empty = (count: number, style = ""): string =>
	`<table:table-cell${style === "" ? "" : ` table:style-name="${style}"`} table:number-columns-repeated="${String(count)}"/>`
const value = (style = ""): string =>
	`<table:table-cell${style === "" ? "" : ` table:style-name="${style}"`} office:value-type="float" office:value="1"><text:p>1</text:p></table:table-cell>`
const row = (cells: string, repeat = 1): string =>
	`<table:table-row${repeat === 1 ? "" : ` table:number-rows-repeated="${String(repeat)}"`}>${cells}</table:table-row>`

interface Looks {
	fill(row: number, col: number): number | null
	bold(row: number, col: number): boolean
	sides(row: number, col: number): string[]
	// The sizes parts of a cell's text have of their own.
	textSizes(row: number, col: number): number[]
	// Columns' widths in pixels.
	widths(cols: readonly number[]): number[]
}

async function looksOf(bytes: Uint8Array, sheet = 0): Promise<Looks> {
	const opened = await openOds(bytesSource(bytes))

	if (!opened.ok) throw new Error(opened.message)

	const document = odsDocument(opened)

	await document.readyAllSheets()

	const model = document.model(sheet)

	if (model === null) throw new Error("no sheet")

	const store = model.store as SheetStore
	const look = (at: number, col: number) => {
		const slot = store.locate(at, col)

		return document.styles.renderStyle(slot < 0 ? document.startingStyle(model, at, col) : store.style(slot))
	}

	const layout = document.layout(sheet)

	return {
		fill: (at, col) => look(at, col).fill ?? null,
		bold: (at, col) => look(at, col).bold === true,
		sides: (at, col) => (["top", "right", "bottom", "left"] as const).filter(side => look(at, col)[side] !== undefined),
		textSizes: (at, col) => {
			const slot = store.locate(at, col)
			const runs = store.kind(slot) === CellKind.SHARED_STRING ? document.workbook.sharedStrings.runs(store.value(slot)) : null

			return (runs ?? []).flatMap(({ font }) => font?.size ?? [])
		},
		widths: cols =>
			cols.map(col => {
				const { indices, counts, sizes, defaultSize } = layout.cols
				const at = indices.findIndex((first, k) => col >= first && col < first + (counts?.[k] ?? 1))

				return sizes[at] ?? defaultSize
			})
	}
}

async function open(body: string, cols = "", more = "", styles = "") {
	const bytes = odsBytes({ automatic: AUTOMATIC + styles, body: table("One", body, cols) + more })
	const result = await inThreadSheetHost().open(
		bytes.slice(),
		{ kind: "ods", slicing: IMMEDIATE, settings: { author: "Ann" } },
		() => undefined
	)

	if (result.kind !== "opened") throw new Error(result.kind)

	const { session, info } = result
	const sheet = info.sheets[0]?.id ?? 0

	await session.intent()

	const saved = async (): Promise<Uint8Array> => {
		const out = await session.save()

		if (!out.ok) throw new Error(`${out.reason}: ${out.message}`)

		return out.bytes
	}

	return { session, sheet, second: info.sheets[1]?.id ?? 0, bytes, saved, looks: async (at = 0) => looksOf(await saved(), at) }
}

async function run(session: SheetSessionApi, command: SheetCommand): Promise<void> {
	const result = await session.command(command)

	if (!result.ok) throw new Error(JSON.stringify(result.refusal))
}

type Way = "paste" | "all" | "formats" | "cut"

async function paste(
	session: SheetSessionApi,
	sheet: number,
	from: SheetRange,
	to: number,
	way: Way,
	col = 0,
	target = sheet,
	area?: SheetRange
): Promise<void> {
	const copy = await session.query("copy", { sheet, range: from, cut: way === "cut" })

	if (!("clip" in copy)) throw new Error("copy refused")

	await run(session, {
		type: "clipboard.paste",
		sheet: target,
		at: { row: to, col },
		text: copy.text,
		clip: copy.clip,
		...(area !== undefined && { target: area }),
		...((way === "all" || way === "formats") && {
			special: { paste: way, operation: "none", skipBlanks: false, transpose: false }
		})
	})
}

const fills = (looks: Looks, at: number): (number | null)[] => [0, 1, 40, 1999, 2000, LAST_COL].map(col => looks.fill(at, col))

afterEach(() => {
	odsProof.whole = false
})

describe("whole rows of an .ods sheet", () => {
	// Row 1 plain, 2 red and 3 green to the last column, 4 red from B to its 2,000th column.
	const ROWS =
		row(value() + empty(LAST_COL)) +
		row(value("red") + empty(LAST_COL, "red")) +
		row(empty(SHEET_MAX_COLS, "green")) +
		row(value() + empty(1999, "red") + empty(SHEET_MAX_COLS - 2000))

	it.each(["paste", "all", "formats", "cut"] as const)("bring their formats over the runs of the row they land on (%s)", async way => {
		for (const [from, to, want] of [
			[1, 2, [RED, RED, RED, RED, RED, RED]],
			[0, 1, [null, null, null, null, null, null]],
			[3, 2, [null, RED, RED, RED, null, null]],
			[2, 3, [GREEN, GREEN, GREEN, GREEN, GREEN, GREEN]]
		] as const) {
			const { session, sheet, bytes, looks } = await open(ROWS)

			await paste(session, sheet, rows(from), to, way)

			const after = await looks()

			expect(fills(after, to)).toEqual(want)
			expect(fills(after, 5)).toEqual([null, null, null, null, null, null])
			await session.undo()

			const undone = await looks()
			const source = await looksOf(bytes)

			for (const at of [0, 1, 2, 3]) expect(fills(undone, at)).toEqual(fills(source, at))

			await session.redo()
			expect(fills(await looks(), to)).toEqual(want)
			session.close()
		}
	})

	it("take a fill and lose their formats, the runs' cells too", async () => {
		const { session, sheet, looks } = await open(ROWS)

		await run(session, { type: "format.apply", sheet, ranges: [rows(3)], patch: { fill: BLUE } })
		await run(session, { type: "format.apply", sheet, ranges: [rows(1)], patch: { bold: true } })
		await run(session, { type: "format.clear", sheet, ranges: [rows(2)] })

		const after = await looks()

		expect(fills(after, 3)).toEqual([BLUE, BLUE, BLUE, BLUE, BLUE, BLUE])
		expect(fills(after, 1)).toEqual([RED, RED, RED, RED, RED, RED])
		expect([after.bold(1, 0), after.bold(1, 50), after.bold(1, LAST_COL), after.bold(0, 50)]).toEqual([true, true, true, false])
		expect(fills(after, 2)).toEqual([null, null, null, null, null, null])
		session.close()
	})
})

describe("a formatted row of an .ods sheet", () => {
	it("keeps a cell plain that is cleared after it", async () => {
		const { session, sheet, looks } = await open(row(value() + value()))

		await run(session, { type: "format.apply", sheet, ranges: [rows(0)], patch: { fill: BLUE } })
		await run(session, { type: "format.clear", sheet, ranges: [{ startRow: 0, startCol: 0, endRow: 0, endCol: 0 }] })
		expect(fills(await looks(), 0)).toEqual([null, BLUE, BLUE, BLUE, BLUE, BLUE])
		session.close()
	})
})

describe("formatted empty cells below the last value of an .ods sheet", () => {
	// Values in A1:C2, A red and B green down to row 20, C plain; rows 31 on green in C to the grid's last. Column G is
	// red by default, with green cells of its own in rows 3 to 40.
	const G = `${empty(3)}${empty(1, "green")}`
	const BELOW =
		row(value("red") + value("green") + value(), 2) +
		row(empty(1, "red") + empty(1, "green") + empty(1) + G, 18) +
		row(empty(3) + G, 10) +
		row(empty(2) + empty(1, "green") + G, 10) +
		row(empty(2) + empty(1, "green"), SHEET_MAX_ROWS - 40)
	const COLS =
		'<table:table-column table:number-columns-repeated="6"/><table:table-column table:default-cell-style-name="red"/><table:table-column table:number-columns-repeated="4"/>'
	const AT = [0, 1, 2, 10, 19, 20, 29, 30, 39, 40, 5000, LAST_ROW]
	const shows = (looks: Looks, cols: readonly number[]): (number | null)[][] => AT.map(at => cols.map(col => looks.fill(at, col)))

	it.each(["paste", "all", "formats", "cut", "move"] as const)("go along with whole columns (%s)", async way => {
		for (const to of [4, 6, 9]) {
			const { session, sheet, bytes, saved, looks } = await open(BELOW, COLS)
			const source = await looksOf(bytes)

			if (way === "move")
				await run(session, { type: "cells.move", sheet, range: columns(0, 2), to: { row: 0, col: to }, copy: false, replace: true })
			else await paste(session, sheet, columns(0, 2), 0, way, to)

			const after = await looks()

			expect(shows(after, [to, to + 1, to + 2])).toEqual(shows(source, [0, 1, 2]))
			expect(shows(after, [to - 1, to + 3])).toEqual(shows(source, [to - 1, to + 3]))
			expect((await saved()).length).toBeLessThan(10_000)
			await session.undo()
			expect(shows(await looks(), [0, 1, 2, 4, 5, 6, 7, 8, 9, 10])).toEqual(shows(source, [0, 1, 2, 4, 5, 6, 7, 8, 9, 10]))
			await session.redo()
			expect(shows(await looks(), [to, to + 1, to + 2])).toEqual(shows(source, [0, 1, 2]))
			session.close()
		}
	})

	it("go along with each repeat of the columns", async () => {
		const { session, sheet, bytes, looks } = await open(BELOW, COLS)
		const source = await looksOf(bytes)

		await paste(session, sheet, columns(0, 1), 0, "paste", 5, sheet, columns(5, 10))
		expect(shows(await looks(), [4, 5, 6, 7, 8, 9, 10, 11])).toEqual(shows(source, [4, 0, 1, 0, 1, 0, 1, 11]))
		session.close()
	})

	it.each(["paste", "all", "formats"] as const)("stay when the whole sheet is pasted in place (%s)", async way => {
		const { session, sheet, bytes, looks } = await open(BELOW, COLS)
		const source = await looksOf(bytes)
		const cols = [0, 1, 2, 3, 5, 6, 7, LAST_COL]

		await paste(session, sheet, rows(0, LAST_ROW), 0, way)
		expect(shows(await looks(), cols)).toEqual(shows(source, cols))
		await session.undo()
		expect(shows(await looks(), cols)).toEqual(shows(source, cols))
		session.close()
	})

	it.each(["paste", "formats"] as const)("go to another sheet with the whole sheet, and back (%s)", async way => {
		const blank = table("Two", row(empty(1)))
		const { session, sheet, second, bytes, saved, looks } = await open(BELOW, COLS, blank)
		const source = await looksOf(bytes)
		const cols = [0, 1, 2, 3, 5, 6, 7, LAST_COL]

		await paste(session, sheet, rows(0, LAST_ROW), 0, way, 0, second)
		expect(shows(await looks(1), cols)).toEqual(shows(source, cols))
		expect((await saved()).length).toBeLessThan(10_000)
		await session.undo()
		expect(shows(await looks(1), cols)).toEqual(AT.map(() => cols.map(() => null)))
		session.close()
	})

	it("go to a new sheet as runs", async () => {
		const { session, sheet, bytes, saved, looks } = await open(BELOW, COLS)
		const source = await looksOf(bytes)

		const added = changeOf(await session.command({ type: "sheet.add", name: "New", index: 1 })).sheets?.find(
			({ name }) => name === "New"
		)

		await paste(session, sheet, columns(0, 2), 0, "paste", 1, added?.id ?? -1)
		expect(shows(await looks(1), [0, 1, 2, 3, 4])).toEqual(shows(source, [3, 0, 1, 2, 3]))
		expect((await saved()).length).toBeLessThan(20_000)
		session.close()
	})
})

describe("a source cell naming no style", () => {
	const typed =
		'<table:table-cell office:value-type="date" office:date-value="2024-03-05"><text:p>on <text:a xlink:href="https://example.com/">5 March</text:a></text:p></table:table-cell>' +
		'<table:table-cell office:value-type="date" office:date-value="1850-03-05"><text:p>5 March 1850</text:p></table:table-cell>' +
		'<table:table-cell office:value-type="time" office:time-value="PT01H30M00S"><text:p>1.30 h</text:p></table:table-cell>' +
		'<table:table-cell office:value-type="percentage" office:value="0.125"><text:p>12,5 %</text:p></table:table-cell>' +
		'<table:table-cell office:value-type="currency" office:currency="EUR" office:value="1234.5"><text:p>1.234,50 €</text:p></table:table-cell>' +
		'<table:table-cell xml:id="q1" table:protected="true" office:value-type="currency" office:currency="EUR" office:value="2"><text:p>2 €</text:p><text:p>net</text:p></table:table-cell>'
	const last = SHEET_MAX_COLS - 7
	const ROW = row(typed + value() + empty(last))

	it("keeps its bytes when another cell of its row, or another column, changes", async () => {
		for (const cols of ["", '<table:table-column table:number-columns-repeated="16384" table:default-cell-style-name="red"/>']) {
			const { session, sheet, saved } = await open(ROW + ROW, cols)

			await run(session, { type: "cells.set", sheet, cells: { rows: Uint32Array.of(0), cols: Uint16Array.of(6), inputs: ["5"] } })
			expect(odsContent(await saved()).split(typed)).toHaveLength(3)
			await run(session, { type: "format.apply", sheet, ranges: [columns(6)], patch: { fill: BLUE } })
			expect(odsContent(await saved()).split(typed)).toHaveLength(3)
			session.close()
		}
	})

	it("keeps its bytes but for the style it now names where its row's or column's changed", async () => {
		for (const range of [columns(4), rows(0)]) {
			const { session, sheet, saved, looks } = await open(ROW)

			await run(session, { type: "format.apply", sheet, ranges: [range], patch: { fill: BLUE } })
			await run(session, {
				type: "format.apply",
				sheet,
				ranges: [{ startRow: 0, startCol: 4, endRow: 0, endCol: 4 }],
				patch: { fill: null }
			})
			expect(odsContent(await saved())).toMatch(
				/<table:table-cell [^>]*office:currency="EUR"[^>]*office:value="1234.5"[^>]*><text:p>1.234,50 €<\/text:p>/u
			)

			const after = await looks()

			expect([after.fill(0, 4), after.fill(range.endRow === 0 ? 0 : 1, range.endRow === 0 ? 40 : 4)]).toEqual([null, BLUE])
			session.close()
		}
	})

	it("keeps its look in a column or row whose format changes without its own", async () => {
		const side = (name: string): string => `fo:border-${name}="0.74pt solid #ff0000"`
		const bordered = (name: string, on: string): string =>
			`<style:style style:name="${name}" style:family="table-cell" style:parent-style-name="Default"><style:table-cell-properties ${side(on)}/></style:style>`
		const line = { style: "thin", color: RED } as const

		for (const [inside, name, on, range] of [
			["insideHorizontal", "low", "bottom", columns(0)],
			["insideVertical", "far", "right", rows(0)]
		] as const) {
			const { session, sheet, looks } = await open(
				row(value() + value()) + row(value() + value()),
				`<table:table-column table:number-columns-repeated="16384" table:default-cell-style-name="${name}"/>`,
				"",
				bordered(name, on)
			)

			await run(session, { type: "format.borders", sheet, ranges: [range], edges: { [inside]: line } })

			const after = await looks()

			// A1 has the one line already, its column or row takes the other too.
			expect([after.sides(0, 0), after.sides(1, 0), after.sides(0, 1)]).toEqual(
				inside === "insideHorizontal" ? [["bottom"], ["top", "bottom"], ["bottom"]] : [["right"], ["right"], ["right", "left"]]
			)
			session.close()
		}
	})
})

describe("rows of an .ods sheet ending in formatted cells", () => {
	// A row written again leaves out the repeat of 1.
	const at = (n: number): string =>
		row(value() + empty(LAST_COL, n % 2 === 0 ? "red" : "green")).replace(">", ' table:number-rows-repeated="1">')
	const many = Array.from({ length: 200 }, (_, k) => at(k))
	const written = async (saved: () => Promise<Uint8Array>): Promise<number[]> => {
		const now = [...odsContent(await saved()).matchAll(/<table:table-row.*?<\/table:table-row>/gu)].map(([found]) => found)

		return many.flatMap((source, k) => (now[k] === source ? [] : [k]))
	}

	it.each([false, true])("are written again only where their formats changed (the whole file proved: %s)", async whole => {
		odsProof.whole = whole

		const { session, sheet, saved, looks } = await open(many.join(""))

		await run(session, { type: "format.apply", sheet, ranges: [rows(3)], patch: { bold: true } })
		expect(await written(saved)).toEqual([3])
		await run(session, { type: "format.apply", sheet, ranges: [rows(120, 121), rows(50)], patch: { fill: BLUE } })
		expect(await written(saved)).toEqual([3, 50, 120, 121])

		const after = await looks()

		expect([after.bold(3, 0), after.bold(3, 9), after.bold(4, 9), after.fill(121, 9), after.fill(122, 9)]).toEqual([
			true,
			true,
			false,
			BLUE,
			RED
		])
		// They move with their rows.
		await run(session, { type: "axis.insert", sheet, axis: "rows", at: 10, count: 2 })
		await run(session, { type: "axis.delete", sheet, axis: "rows", at: 100, count: 5 })

		const moved = await looks()

		expect([moved.bold(3, 9), moved.fill(52, 9), moved.fill(117, 9), moved.fill(118, 9), moved.fill(119, 9)]).toEqual([
			true,
			BLUE,
			BLUE,
			BLUE,
			RED
		])

		for (let k = 0; k < 4; k++) await session.undo()

		expect(await written(saved)).toEqual([])
		session.close()
	})
})

for (const whole of [false, true])
	describe(`whole columns of an .ods sheet${whole ? ", proved by the whole file" : ""}`, () => {
		it("format runs over any number of rows, without a cell for each", async () => {
			odsProof.whole = whole

			const { session, sheet, looks, saved } = await open(row(value()) + row(empty(100, "red"), LAST_ROW))

			await run(session, { type: "format.apply", sheet, ranges: [columns(1, 2)], patch: { bold: true } })

			const after = await looks()

			for (const at of [1, 2, 500_000, LAST_ROW])
				expect([0, 1, 2, 3].map(col => [after.fill(at, col), after.bold(at, col)])).toEqual([
					[RED, false],
					[RED, true],
					[RED, true],
					[RED, false]
				])

			expect((await saved()).length).toBeLessThan(10_000)
			await run(session, { type: "format.apply", sheet, ranges: [{ ...rows(0, LAST_ROW) }], patch: { fill: BLUE } })
			expect(fills(await looks(), LAST_ROW)).toEqual([BLUE, BLUE, BLUE, BLUE, BLUE, BLUE])
			session.close()
		})

		it("format the empty cells the file names their column's own style for", async () => {
			odsProof.whole = whole

			const { session, sheet, looks } = await open(
				row(value()) + row(empty(3, "red")) + row(value()),
				'<table:table-column table:number-columns-repeated="4" table:default-cell-style-name="red"/>'
			)

			await run(session, { type: "format.apply", sheet, ranges: [columns(1)], patch: { fill: BLUE } })

			const after = await looks()

			expect([0, 1, 2, 3].map(at => after.fill(at, 1))).toEqual([BLUE, BLUE, BLUE, BLUE])
			expect(after.fill(1, 2)).toBe(RED)
			await session.undo()
			expect((await looks()).fill(1, 1)).toBe(RED)
			session.close()
		})

		it("formatted below a row leave its cells as they were", async () => {
			odsProof.whole = whole

			const { session, sheet, looks } = await open(row(value() + value()) + row(value() + value()) + row(value() + value()))

			await run(session, { type: "format.apply", sheet, ranges: [{ ...columns(1), startRow: 2 }], patch: { fill: BLUE } })

			const after = await looks()

			expect([0, 1, 2, 3, LAST_ROW].map(at => after.fill(at, 1))).toEqual([null, null, BLUE, BLUE, BLUE])
			session.close()
		})

		it("leave a cell cleared after them plain where the file gives it no style", async () => {
			odsProof.whole = whole

			const { session, sheet, looks, saved } = await open(row(value() + value()) + row(value() + value()))

			await run(session, { type: "format.apply", sheet, ranges: [columns(1)], patch: { fill: BLUE } })
			await run(session, { type: "format.clear", sheet, ranges: [{ startRow: 0, startCol: 1, endRow: 0, endCol: 1 }] })

			const after = await looks()

			expect([after.fill(0, 1), after.fill(1, 1), after.fill(5, 1), after.fill(0, 0)]).toEqual([null, BLUE, BLUE, null])
			expect(odsContent(await saved())).toContain('table:style-name="Default"')
			session.close()
		})
	})

describe("the widths of an .ods sheet's columns", () => {
	const column = (px: number, count: number, style = "Default"): string =>
		`<table:table-column table:style-name="w${String(px)}" table:number-columns-repeated="${String(count)}" table:default-cell-style-name="${style}"/>`
	const SHAPES = [
		// Every column of the grid declared, or 1,024 of them, as older files do.
		...[SHEET_MAX_COLS, 1024].map(total => column(76, 1) + column(113, 1) + column(189, 1) + column(76, 1) + column(85, total - 4)),
		column(85, 1024),
		column(113, 1, "red") + column(76, 1) + column(113, 2, "green") + column(76, 1020)
	]
	const COLS = [0, 1, 2, 3, 4, 5, 6, 7, 8, 1023, 1024, 5000, LAST_COL]
	const CELLS = row(value() + value() + value("red")) + row(value() + empty(1) + value())
	const all = rows(0, LAST_ROW)
	const ways: readonly (readonly [string, (session: SheetSessionApi, sheet: number, second: number) => Promise<void>])[] = [
		[
			"columns moved",
			(session, sheet) =>
				run(session, { type: "cells.move", sheet, range: columns(4, 5), to: { row: 0, col: 0 }, copy: false, replace: true })
		],
		["columns pasted", (session, sheet) => paste(session, sheet, columns(4, 7), 0, "paste")],
		["columns cut", (session, sheet) => paste(session, sheet, columns(4, 5), 0, "cut")],
		["columns' formats pasted", (session, sheet) => paste(session, sheet, columns(4, 5), 0, "formats")],
		["the sheet pasted in place", (session, sheet) => paste(session, sheet, all, 0, "paste")],
		["all of the sheet pasted in place", (session, sheet) => paste(session, sheet, all, 0, "all")],
		["the sheet's formats pasted in place", (session, sheet) => paste(session, sheet, all, 0, "formats")],
		["the sheet pasted on another", (session, sheet, second) => paste(session, second, all, 0, "paste", 0, sheet)],
		[
			"columns made bold",
			(session, sheet) => run(session, { type: "format.apply", sheet, ranges: [columns(0, 5)], patch: { bold: true } })
		],
		[
			"every column made bold, then plain",
			async (session, sheet) => {
				await run(session, { type: "format.apply", sheet, ranges: [columns(0, LAST_COL)], patch: { bold: true } })
				await run(session, { type: "format.clear", sheet, ranges: [columns(0, LAST_COL)] })
			}
		],
		["columns' formats cleared", (session, sheet) => run(session, { type: "format.clear", sheet, ranges: [columns(0, 3)] })]
	]

	it.each(ways)("stay with %s", async (_name, edit) => {
		for (const cols of SHAPES) {
			const second = table("Two", CELLS, column(189, 2, "green") + column(76, 1022))
			const { session, sheet, second: other, bytes, looks } = await open(CELLS, cols, second)
			const widths = (await looksOf(bytes)).widths(COLS)

			await edit(session, sheet, other)
			expect((await looks()).widths(COLS)).toEqual(widths)
			expect((await looks(1)).widths(COLS)).toEqual((await looksOf(bytes, 1)).widths(COLS))
			await session.undo()
			expect((await looks()).widths(COLS)).toEqual(widths)
			session.close()
		}
	})
})

describe("an .ods sheet declaring few columns or none", () => {
	it.each([false, true])("is saved once all of it is formatted (the whole file proved: %s)", async whole => {
		odsProof.whole = whole

		for (const cells of [empty(3) + empty(SHEET_MAX_COLS - 3), value(), value() + empty(3000, "red")]) {
			const { session, sheet, looks } = await open(row(cells))

			await run(session, { type: "format.apply", sheet, ranges: [rows(0, LAST_ROW)], patch: { fill: BLUE } })

			const after = await looks()

			for (const at of [0, 1, LAST_ROW]) expect(fills(after, at)).toEqual([BLUE, BLUE, BLUE, BLUE, BLUE, BLUE])

			session.close()
		}
	})
})

describe("rows of an .ods sheet whose empty cells name their column's own style", () => {
	const COLS =
		'<table:table-column table:default-cell-style-name="red"/><table:table-column table:number-columns-repeated="16383" table:default-cell-style-name="green"/>'
	const lines = Array.from({ length: 40 }, (_, k) =>
		row(k === 7 ? empty(1, "red") + empty(LAST_COL, "green") : empty(1, "red") + value() + empty(1, "green"))
	)
	const written = async (saved: () => Promise<Uint8Array>): Promise<number[]> => {
		const now = [...odsContent(await saved()).matchAll(/<table:table-row.*?<\/table:table-row>/gu)].map(([found]) => found)

		return lines.flatMap((source, k) => (now[k] === source ? [] : [k]))
	}

	it("are written again only where that column's style changed", async () => {
		const { session, sheet, saved, looks } = await open(lines.join(""), COLS)

		await run(session, { type: "format.apply", sheet, ranges: [columns(20)], patch: { bold: true } })
		expect(await written(saved)).toEqual([7])
		expect([(await looks()).bold(7, 20), (await looks()).bold(6, 20), (await looks()).bold(7, 21)]).toEqual([true, true, false])
		await session.undo()
		expect(await written(saved)).toEqual([])
		// Rows and columns moved before.
		await run(session, { type: "axis.insert", sheet, axis: "rows", at: 3, count: 2 })
		await run(session, { type: "axis.insert", sheet, axis: "cols", at: 0, count: 1 })
		await run(session, { type: "axis.delete", sheet, axis: "cols", at: 0, count: 1 })
		await run(session, { type: "format.apply", sheet, ranges: [columns(0)], patch: { fill: BLUE } })

		const after = await looks()

		for (const at of [0, 2, 3, 4, 5, 9, 41, 42]) expect([after.fill(at, 0), after.fill(at, 2)]).toEqual([BLUE, GREEN])

		session.close()
	})

	it("stay as they are where the sheet's formats are pasted in place, but for the rows holding values", async () => {
		const { session, sheet, saved } = await open(lines.join(""), COLS)

		await paste(session, sheet, rows(0, LAST_ROW), 0, "formats")
		expect(await written(saved)).not.toContain(7)
		session.close()
	})
})

describe("a repeated .ods value naming no style", () => {
	it("shows the format of each column it is in, also once its row is written again", async () => {
		const cell =
			'<table:table-cell table:number-columns-repeated="4" office:value-type="percentage" office:value="0.5"><text:p>50%</text:p></table:table-cell>'
		const { session, sheet, bytes, saved, looks } = await open(
			row(cell + value()),
			'<table:table-column/><table:table-column table:number-columns-repeated="2" table:default-cell-style-name="red"/>'
		)
		const shown = (seen: Looks): (number | null)[] => [0, 1, 2, 3, 4].map(col => seen.fill(0, col))

		expect(shown(await looksOf(bytes))).toEqual([null, RED, RED, null, null])
		await run(session, { type: "cells.set", sheet, cells: { rows: Uint32Array.of(0), cols: Uint16Array.of(4), inputs: ["5"] } })
		expect(shown(await looks())).toEqual([null, RED, RED, null, null])
		expect(odsContent(await saved())).toContain('office:value-type="percentage"')
		session.close()
	})

	it("has one link over the columns it is in", async () => {
		const {
			session,
			sheet,
			bytes: source,
			saved
		} = await open(
			row(
				'<table:table-cell table:number-columns-repeated="3" office:value-type="string"><text:p><text:a xlink:href="https://example.com/">there</text:a></text:p></table:table-cell>'
			),
			'<table:table-column/><table:table-column table:default-cell-style-name="red"/>'
		)

		await run(session, { type: "cells.set", sheet, cells: { rows: Uint32Array.of(0), cols: Uint16Array.of(5), inputs: ["5"] } })

		for (const bytes of [source, await saved()]) {
			const opened = await openOds(bytesSource(bytes))

			if (!opened.ok) throw new Error(opened.message)

			const markup = (opened.workbook.sheets[0]?.model?.sections ?? []).map(({ bytes: section }) =>
				new TextDecoder().decode(section ?? new Uint8Array(0))
			)

			expect(markup.join("").match(/<hyperlink ref="[^"]*"/g)).toEqual(['<hyperlink ref="A1:C1"'])
		}

		session.close()
	})
})

describe("many rows of an .ods sheet ending in formatted cells", () => {
	it.each(["format", "clear", "borders"] as const)("take a format range by range in little time (%s)", async kind => {
		const count = 10_000
		const body = Array.from({ length: count }, (_, k) => row(value() + empty(LAST_COL, k % 2 === 0 ? "red" : "green"))).join("")
		const { session, sheet, looks } = await open(body)
		// As a filter splits a selection.
		const ranges = Array.from({ length: count / 4 }, (_, k) => rows(k * 4))
		const line = { style: "thin" } as const
		const started = cpuMs()

		await run(
			session,
			kind === "format"
				? { type: "format.apply", sheet, ranges, patch: { fill: BLUE } }
				: kind === "clear"
					? { type: "format.clear", sheet, ranges }
					: { type: "format.borders", sheet, ranges, edges: { top: line, bottom: null } }
		)
		// Going through every row of the sheet for each took five seconds.
		expect(cpuMs() - started).toBeLessThan(budget(1_500))

		const after = await looks()
		const now = kind === "format" ? BLUE : kind === "clear" ? null : RED

		expect([0, 1, 3, 4, 9_996, 9_997].map(at => after.fill(at, 50))).toEqual([now, GREEN, GREEN, now, now, GREEN])
		session.close()
	})
})

describe("whole rows of a filtered .ods sheet", () => {
	it("made bold leave the hidden ones, their partly formatted texts too", async () => {
		const rich = (n: number): string =>
			`<table:table-cell office:value-type="string"><text:p>${String(n)}</text:p></table:table-cell><table:table-cell office:value-type="string"><text:p>a<text:span text:style-name="big">b</text:span></text:p></table:table-cell>`
		const big = '<style:style style:name="big" style:family="text"><style:text-properties fo:font-size="20pt"/></style:style>'
		const { session, sheet, saved } = await open(
			Array.from({ length: 6 }, (_, k) => row(rich(k % 2) + empty(LAST_COL - 1, "red"))).join(""),
			"",
			"",
			big
		)
		const seen = async () => {
			const looks = await looksOf(await saved())

			return [0, 1, 2, 3, 4, 5].map(at => [looks.bold(at, 1), looks.bold(at, 9), looks.textSizes(at, 1)])
		}

		await run(session, {
			type: "filter.toggle",
			sheet,
			range: { startRow: 0, startCol: 0, endRow: 5, endCol: 1 },
			active: { row: 0, col: 0 }
		})
		await run(session, {
			type: "filter.column",
			sheet,
			row: 0,
			col: 0,
			criteria: { kind: "values", values: ["1"], blank: false, dates: [] }
		})
		await run(session, { type: "format.apply", sheet, ranges: [rows(1, 5)], patch: { bold: true, size: 14 } })

		const on = [true, true, []]
		const off = [false, false, [20]]

		expect(await seen()).toEqual([off, on, off, on, off, on])
		await session.undo()
		expect(await seen()).toEqual([off, off, off, off, off, off])
		session.close()
	})
})
