import { describe, expect, it } from "vitest"
import { AxisFlag, type SheetCommand, type SheetRenderStyle, type SheetStyleAppend, type SheetTile } from "../core/sheet/protocol"
import { entryCount } from "../core/sheet/axisRuns"
import { inThreadSheetHost } from "../dom/sheet/host"
import { IMMEDIATE, STYLES_WITH, tileEntry } from "./sheetCfFixtures"
import { budget } from "./timing"
import { buildFixture } from "./xlsxWriteFixtures"

// Array formulas in conditional formats that compare a range with itself: a tile is built in one turn of the worker, so
// what its cells calculate together is bounded, and a rule past the bound is on none of the tile's cells.

const RED = 0xffc7ce
const GREEN = 0xc6efce
const ROWS = 1_000
// Every name looked for in every name, for each cell anew.
const HEAVY = 'SUM(COUNTIF($A$1:$A$1000,"*"&$A$1:$A$1000&$E1&"*"))>0'
const fill = (rgb: string): string => `<dxf><fill><patternFill><bgColor rgb="${rgb}"/></patternFill></fill></dxf>`

// Column A: names of 1,000 people (`count`) in no order, B the amounts, C the group of each, D what the rules are on.
async function open(rules: readonly string[], count = ROWS, others: readonly { readonly name: string; readonly body: string }[] = []) {
	const rows = Array.from({ length: count }, (_, index) => {
		const r = String(index + 1)

		return `<row r="${r}"><c r="A${r}" t="inlineStr"><is><t>${nameOf(index)}</t></is></c><c r="B${r}"><v>${String(amountOf(index))}</v></c><c r="C${r}"><v>${String(index % 10)}</v></c><c r="D${r}"><v>1</v></c></row>`
	}).join("")
	const cf = rules
		.map(
			(formula, index) =>
				`<cfRule type="expression" dxfId="${String(index)}" priority="${String(index + 1)}"><formula>${formula.replace(/&/gu, "&amp;").replace(/</gu, "&lt;")}</formula></cfRule>`
		)
		.join("")
	const styles: SheetRenderStyle[] = []
	const add = (append: SheetStyleAppend | undefined): void => {
		append?.styles.forEach((style, i) => {
			styles[append.from + i] = style
		})
	}
	const result = await inThreadSheetHost().open(
		buildFixture({
			sheets: [
				{
					name: "One",
					body: `<sheetData>${rows}</sheetData><conditionalFormatting sqref="D1:D${String(count)}">${cf}</conditionalFormatting>`
				},
				...others
			],
			styles: STYLES_WITH([fill("FFFFC7CE"), fill("FFC6EFCE")])
		}),
		{ kind: "xlsx", slicing: IMMEDIATE },
		() => {}
	)

	if (result.kind !== "opened") throw new Error(result.kind)

	add(result.info.styles)

	const { session } = result
	const sheet = result.info.sheets[0]?.id ?? 0

	await session.layout(sheet)

	// The fills of D's 64 cells of a tile (the first) and the time it took.
	const firstTile = async (at = 0, on = sheet): Promise<{ fills: (number | null | undefined)[]; ms: number }> => {
		const start = performance.now()
		const answer = await session.tiles(on, Uint32Array.of(at, 0))
		const ms = performance.now() - start

		add(answer.styles)

		const tile = answer.tiles[0] as SheetTile

		return { fills: Array.from({ length: 64 }, (_, row) => styles[tileEntry(tile, at * 64 + row, 3)?.style ?? 0]?.fill), ms }
	}

	return { session, sheet, sheets: result.info.sheets.map(({ id }) => id), firstTile }
}

async function firstTile(rules: readonly string[]): Promise<{ fills: (number | null | undefined)[]; ms: number }> {
	const opened = await open(rules)
	const tile = await opened.firstTile()

	opened.session.close()

	return tile
}

function nameOf(index: number): string {
	return `Name ${String((index * 7919) % ROWS).padStart(4, "0")}`
}

function amountOf(index: number): number {
	return (index * 7) % ROWS
}

describe("array formulas over a range for each of its cells", () => {
	it("rank text and take the best of a group within one tile's turn", async () => {
		const { fills, ms } = await firstTile([
			'SUMPRODUCT(($A$1:$A$1000=$A1)*(COUNTIF($A$1:$A$1000,"<"&$A$1:$A$1000)<100))>0',
			"$B1>=SUMPRODUCT(LARGE(($C$1:$C$1000=$C1)*$B$1:$B$1000,ROW($1:$50)))/50"
		])

		expect(ms).toBeLessThan(budget(1_500))

		for (const [row, shown] of fills.entries()) {
			const group = Array.from({ length: ROWS }, (_, index) => index)
				.filter(index => index % 10 === row % 10)
				.map(amountOf)
				.sort((a, b) => b - a)
			const best = group.slice(0, 50).reduce((sum, amount) => sum + amount, 0) / 50

			expect(shown, String(row)).toBe(nameOf(row) < "Name 0100" ? RED : amountOf(row) >= best ? GREEN : undefined)
		}
	})

	it("are on no cell of a tile that would calculate them too long, beside rules that are", async () => {
		const { fills, ms } = await firstTile(["SUM(COUNTIF($C1,{1,2}))>0", HEAVY])

		expect(ms).toBeLessThan(budget(3_000))
		expect(fills).toEqual(Array.from({ length: 64 }, (_, row) => (row % 10 === 1 || row % 10 === 2 ? RED : undefined)))
	})

	// Growing with the row, such a rule is too much for the last tiles alone.
	it("are given up on where they cost too much, not on the tiles or the sheets around", async () => {
		const formula = 'SUM(COUNTIF($A$1:$A1,"*"&$A$1:$A1&"*"))>0'
		const few = `<sheetData>${Array.from({ length: 3 }, (_, r) => `<row r="${String(r + 1)}"><c r="A${String(r + 1)}" t="inlineStr"><is><t>a</t></is></c><c r="D${String(r + 1)}"><v>1</v></c></row>`).join("")}</sheetData>`
		const {
			session,
			sheets,
			firstTile: tile
		} = await open([formula, 'SUM(COUNTIF($A$1:$A$1000,"*"&$A$1:$A$1000&$E1&"*"))>0'], ROWS, [
			{
				name: "Few",
				body: `${few}<conditionalFormatting sqref="D1:D3"><cfRule type="expression" dxfId="1" priority="1"><formula>${HEAVY.replace(/&/gu, "&amp;")}</formula></cfRule></conditionalFormatting>`
			}
		])
		const red = Array.from({ length: 64 }, () => RED)
		const none = Array.from({ length: 64 }, () => undefined)

		expect((await tile()).fills).toEqual(red)
		expect((await tile(14)).fills).toEqual(none)
		expect((await tile()).fills).toEqual(red)
		expect((await tile(14)).ms).toBeLessThan(budget(20))

		await session.layout(sheets[1] ?? -1)
		expect((await tile(0, sheets[1])).fills).toEqual([...none.keys()].map(row => (row < 3 ? GREEN : undefined)))
		session.close()
	})

	// Each call finds its count among those kept: few cells are walked, and what takes time is making the calls.
	it("are given up on for how many calls they make too", async () => {
		for (const [last, shown] of [
			[2_000, RED],
			[6_000, undefined]
		] as const) {
			const { session, firstTile: tile } = await open([`SUM(COUNTIF($C$1:$C$6000,$C$1:$C$${String(last)}+0*$B1))>0`], 6_000)
			const { fills, ms } = await tile()

			expect(ms).toBeLessThan(budget(2_000))
			expect(fills).toEqual(Array.from({ length: 64 }, () => shown))
			session.close()
		}
	})

	// Text and date functions cost far less per cell of an array than criteria do: a rule over all of a tile's columns.
	it("stay where they look for each of a list's words in every cell of a tile", async () => {
		const words = Array.from({ length: 200 }, (_, r) => `<c r="AZ${String(r + 1)}" t="inlineStr"><is><t>word${String(r)}</t></is></c>`)
		const rows = Array.from({ length: 200 }, (_, r) => {
			const cells = Array.from({ length: 32 }, (_, c) => {
				const name = c < 26 ? String.fromCharCode(65 + c) : `A${String.fromCharCode(65 + c - 26)}`

				return `<c r="${name}${String(r + 1)}" t="inlineStr"><is><t>${c === 3 && r % 10 === 0 ? "a word199 here" : "none"}</t></is></c>`
			})

			return `<row r="${String(r + 1)}">${cells.join("")}${words[r] ?? ""}</row>`
		})
		const {
			session,
			sheets,
			firstTile: tile
		} = await open([], 1, [
			{
				name: "Words",
				body: `<sheetData>${rows.join("")}</sheetData><conditionalFormatting sqref="A1:AF200"><cfRule type="expression" dxfId="0" priority="1"><formula>SUMPRODUCT(--ISNUMBER(SEARCH($AZ$1:$AZ$200,A1)))&gt;0</formula></cfRule></conditionalFormatting>`
			}
		])

		await session.layout(sheets[1] ?? -1)
		expect((await tile(0, sheets[1])).fills).toEqual(Array.from({ length: 64 }, (_, row) => (row % 10 === 0 ? RED : undefined)))
		session.close()
	})

	// The last tile's 40 rows are within the bound that 64 are past.
	it("stay on a tile covering fewer cells than one they are given up on", async () => {
		const { session, firstTile: tile } = await open(['SUM(COUNTIF($A$1:$A$190,"*"&$A$1:$A$190&$E1&"*"))>0'])
		const last = Array.from({ length: 64 }, (_, row) => (row < 40 ? RED : undefined))

		expect((await tile(15)).fills).toEqual(last)
		expect((await tile()).fills).toEqual(Array.from({ length: 64 }, () => undefined))
		expect((await tile(15)).fills).toEqual(last)
		session.close()
	})

	it("stay on the tiles whose cells take a cheap branch", async () => {
		const { session, firstTile: tile } = await open([`IF(ROW()>896,${HEAVY},$B1>5)`])
		const cheap = Array.from({ length: 64 }, (_, row) => (amountOf(row) > 5 ? RED : undefined))

		expect((await tile()).fills).toEqual(cheap)
		expect((await tile(15)).fills).toEqual(Array.from({ length: 64 }, () => undefined))
		expect((await tile()).fills).toEqual(cheap)
		session.close()
	})

	it("take the first row's number from ROW over a whole column", async () => {
		const { fills } = await firstTile(["ROW(A:A)=1"])

		expect(fills).toEqual(Array.from({ length: 64 }, () => RED))
	})

	it("take one value from a range where a function takes one, in a tile and down the whole column", async () => {
		const {
			session,
			sheet,
			firstTile: tile
		} = await open(["COUNTIF($C$1:$C$4000,C1:C4000)>399", "COUNTIF($A$1:$A$4000,A1:A4000)>1"], 4_000)
		const { fills, ms } = await tile()

		expect(ms).toBeLessThan(budget(500))
		expect(fills).toEqual(Array.from({ length: 64 }, () => RED))

		const range = { startRow: 0, startCol: 0, endRow: 3_999, endCol: 3 }

		expect((await session.command({ type: "filter.toggle", sheet, range, active: { row: 0, col: 0 } })).ok).toBe(true)

		const start = performance.now()

		expect(await session.command(byColor(sheet))).toMatchObject({ ok: true })
		expect(performance.now() - start).toBeLessThan(budget(1_000))
		session.close()
	})

	// Each a tile's cells calculate well within bounds, and a column's together would not.
	it.each([
		"$B1*3>=SUMPRODUCT(LARGE(($C$1:$C$1200=$C1)*$B$1:$B$1200,ROW($1:$50)))/50",
		'SUM(COUNTIFS($A$1:$A$1200,"*"&$C1,$B$1:$B$1200,{">5","<2"}))>3'
	])("%s is filtered and sorted by as the tiles show it", async formula => {
		const { session, sheet, firstTile: tile } = await open([formula], 1_200)
		const { fills } = await tile()
		const range = { startRow: 0, startCol: 0, endRow: 1_199, endCol: 3 }

		expect(fills).toContain(RED)
		expect((await session.command({ type: "filter.toggle", sheet, range, active: { row: 0, col: 0 } })).ok).toBe(true)
		expect(await session.command(byColor(sheet))).toMatchObject({ ok: true })

		const { rows } = await session.layout(sheet)
		const hidden = new Set<number>()

		rows.indices.forEach((row, k) => {
			if (((rows.flags[k] ?? 0) & AxisFlag.HIDDEN) !== 0) for (let n = 0; n < entryCount(rows, k); n++) hidden.add(row + n)
		})

		// The header stays.
		for (let row = 1; row < 64; row++) expect(hidden.has(row), String(row)).toBe(fills[row] !== RED)

		expect((await session.command({ type: "filter.toggle", sheet, range, active: { row: 0, col: 0 } })).ok).toBe(true)
		expect(
			await session.command({
				type: "sort.apply",
				sheet,
				range,
				orientation: "rows",
				header: false,
				caseSensitive: false,
				keys: [{ index: 3, descending: false, by: { kind: "cellColor", color: RED } }]
			})
		).toMatchObject({ ok: true })
		session.close()
	})
})

function byColor(sheet: number): SheetCommand {
	return { type: "filter.column", sheet, row: 0, col: 3, criteria: { kind: "color", cell: true, color: RED } }
}
