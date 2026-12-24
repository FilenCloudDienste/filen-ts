import { afterAll, beforeAll, describe, expect, it } from "vitest"
import {
	SHEET_MAX_COLS,
	SHEET_MAX_ROWS,
	type SheetCommand,
	type SheetRange,
	type SheetRenderStyle,
	type SheetSessionApi
} from "../core/sheet/protocol"
import { axisEntryAt } from "../core/sheet/axisRuns"
import { borderPresetEdges } from "../core/sheet/style/borders"
import { odsProof } from "../core/ods/write/save"
import { inThreadSheetHost } from "../dom/sheet/host"
import { odsBytes, odsContent, table } from "./odsFixtures"
import { IMMEDIATE, changeOf, savedBytes, tileEntry } from "./sheetSessionFixtures"

// Whole columns, rows and sheets formatted over an OpenDocument sheet's empty formatted cells, which the store does not
// hold (XlsxStyleRuns): as shown, and as saved and read again.

const LAST_ROW = SHEET_MAX_ROWS - 1
const LAST_COL = SHEET_MAX_COLS - 1
const YELLOW = 0xffff00
const RED = 0xff0000

const fill = (name: string, color: string): string =>
	`<style:style style:name="${name}" style:family="table-cell"><style:table-cell-properties fo:background-color="${color}"/></style:style>`
const AUTOMATIC = fill("ce1", "#ffff00")

const cell = (repeat = 1, style = ""): string =>
	`<table:table-cell${style === "" ? "" : ` table:style-name="${style}"`} table:number-columns-repeated="${repeat}"/>`
const row = (cells: string, repeat = 1): string => `<table:table-row table:number-rows-repeated="${repeat}">${cells}</table:table-row>`
const TEXT = '<table:table-cell office:value-type="string"><text:p>a</text:p></table:table-cell>'

// B1:C5 yellow and empty, D6 text.
const BLOCK = row(cell() + cell(2, "ce1"), 5) + row(cell(3) + TEXT)

interface Opened {
	readonly session: SheetSessionApi
	readonly sheet: number
	readonly styles: SheetRenderStyle[]
}

async function openBytes(bytes: Uint8Array): Promise<Opened> {
	const result = await inThreadSheetHost().open(bytes, { kind: "ods", slicing: IMMEDIATE }, () => undefined)

	if (result.kind !== "opened") throw new Error(result.kind)

	const styles: SheetRenderStyle[] = []

	take(styles, result.info.styles)

	return { session: result.session, sheet: result.info.activeSheet, styles }
}

function take(
	into: SheetRenderStyle[],
	delta: { readonly from: number; readonly styles: readonly SheetRenderStyle[] } | null | undefined
): void {
	delta?.styles.forEach((style, i) => (into[delta.from + i] = style))
}

const open = (rows: string): Promise<Opened> => openBytes(odsBytes({ automatic: AUTOMATIC, body: table("S", rows) }))

// What a cell shows its look as: its own, else its row's, else its column's.
async function look(opened: Opened, at: number, col: number): Promise<SheetRenderStyle> {
	const { session, sheet, styles } = opened
	const answer = await session.tiles(sheet, Uint32Array.of(at >>> 6, col >>> 5))

	take(styles, answer.styles)

	const tile = answer.tiles[0]
	const entry = tile === undefined ? null : tileEntry(tile, at, col)

	if (entry !== null) return styles[entry.style] ?? {}

	const { rows, cols } = await session.layout(sheet)
	const rowAt = axisEntryAt(rows, at)
	const colAt = axisEntryAt(cols, col)

	if (rowAt >= 0 && ((rows.flags[rowAt] ?? 0) & 64) !== 0) return styles[rows.styles[rowAt] ?? 0] ?? {}

	return colAt >= 0 ? (styles[cols.styles[colAt] ?? 0] ?? {}) : {}
}

const fills = async (opened: Opened, places: readonly (readonly [number, number])[]): Promise<(number | undefined)[]> => {
	const out: (number | undefined)[] = []

	for (const [at, col] of places) out.push((await look(opened, at, col)).fill)

	return out
}

const run = async ({ session, styles }: Opened, command: SheetCommand): Promise<void> =>
	take(styles, changeOf(await session.command(command)).styles)

const range = (startRow: number, startCol: number, endRow: number, endCol: number): SheetRange => ({ startRow, startCol, endRow, endCol })
const COLUMN_B = range(0, 1, LAST_ROW, 1)
const ROW_3 = range(2, 0, 2, LAST_COL)
const ALL = range(0, 0, LAST_ROW, LAST_COL)

const paint = (opened: Opened, target: SheetRange): Promise<void> =>
	run(opened, { type: "format.apply", sheet: opened.sheet, ranges: [target], patch: { fill: RED } })
const clear = (opened: Opened, target: SheetRange): Promise<void> =>
	run(opened, { type: "format.clear", sheet: opened.sheet, ranges: [target] })

async function expectFills(
	opened: Opened,
	places: readonly (readonly [number, number])[],
	expected: readonly (number | undefined)[]
): Promise<string> {
	expect(await fills(opened, places)).toEqual(expected)

	const bytes = await savedBytes(opened.session)
	const again = await openBytes(bytes)

	expect(await fills(again, places)).toEqual(expected)
	again.session.close()

	return odsContent(bytes)
}

// B1, B3, B5, C3, B8 (below the block), A3.
const PLACES = [
	[0, 1],
	[2, 1],
	[4, 1],
	[2, 2],
	[7, 1],
	[2, 0]
] as const
const SOURCE = [YELLOW, YELLOW, YELLOW, YELLOW, undefined, undefined]

// Every save proved by the whole file too where the rows it wrote proved it.
beforeAll(() => {
	odsProof.whole = true
})
afterAll(() => {
	odsProof.whole = false
})

describe("empty formatted cells of an OpenDocument sheet", () => {
	const cases: readonly (readonly [string, SheetRange, readonly (number | undefined)[], readonly (number | undefined)[]])[] = [
		["a column", COLUMN_B, [RED, RED, RED, YELLOW, RED, undefined], [undefined, undefined, undefined, YELLOW, undefined, undefined]],
		["a row", ROW_3, [YELLOW, RED, YELLOW, RED, undefined, RED], [YELLOW, undefined, YELLOW, undefined, undefined, undefined]],
		["the sheet", ALL, [RED, RED, RED, RED, RED, RED], [undefined, undefined, undefined, undefined, undefined, undefined]]
	]

	for (const [name, target, painted, cleared] of cases) {
		it(`take the format of ${name}, and give it back on undo`, async () => {
			const opened = await open(BLOCK)

			await paint(opened, target)

			const content = await expectFills(opened, PLACES, painted)

			// Rows alike stay one row element.
			if (target === COLUMN_B) expect(content).toMatch(/<table:table-row[^>]* table:number-rows-repeated="5"/)

			changeOf(await opened.session.undo())
			await expectFills(opened, PLACES, SOURCE)
			changeOf(await opened.session.redo())
			await expectFills(opened, PLACES, painted)
			opened.session.close()
		})

		it(`lose their format with that of ${name}`, async () => {
			const opened = await open(BLOCK)

			await clear(opened, target)
			await expectFills(opened, PLACES, cleared)
			changeOf(await opened.session.undo())
			await expectFills(opened, PLACES, SOURCE)
			opened.session.close()
		})
	}

	it("lose their format in a formatted column", async () => {
		const opened = await openBytes(
			odsBytes({
				automatic: AUTOMATIC + fill("ce2", "#00ff00"),
				body: table("S", BLOCK, '<table:table-column table:number-columns-repeated="4" table:default-cell-style-name="ce2"/>')
			})
		)

		await clear(opened, ROW_3)
		await expectFills(opened, PLACES, [YELLOW, undefined, YELLOW, undefined, 0x00ff00, undefined])
		opened.session.close()
	})

	it("keep their fill inside an outside border, at its edges too", async () => {
		const opened = await open(BLOCK)

		await run(opened, {
			type: "format.borders",
			sheet: opened.sheet,
			ranges: [range(0, 1, LAST_ROW, 2)],
			edges: borderPresetEdges("outside")
		})

		const sides = async (from: Opened, at: number, col: number): Promise<string[]> => {
			const style = await look(from, at, col)

			return (["top", "right", "bottom", "left"] as const).filter(side => style[side] !== undefined)
		}
		const again = await openBytes(await savedBytes(opened.session))

		for (const shown of [opened, again]) {
			expect(await fills(shown, PLACES)).toEqual(SOURCE)
			expect(await sides(shown, 0, 1)).toEqual(["top", "left"])
			expect(await sides(shown, 0, 2)).toEqual(["top", "right"])
			expect(await sides(shown, 2, 1)).toEqual(["left"])
			expect(await sides(shown, 2, 2)).toEqual(["right"])
			expect(await sides(shown, 7, 1)).toEqual(["left"])
		}

		again.session.close()
		changeOf(await opened.session.undo())
		await expectFills(opened, PLACES, SOURCE)
		opened.session.close()
	})

	it("above a range starting inside the grid keep their format", async () => {
		// A range of more cells than one edit writes one by one: from row 3 down.
		const opened = await open(BLOCK)

		await paint(opened, range(2, 1, LAST_ROW, 2))
		await expectFills(
			opened,
			[
				[0, 1],
				[1, 2],
				[2, 1],
				[4, 2],
				[7, 1]
			],
			[YELLOW, YELLOW, RED, RED, RED]
		)
		opened.session.close()
	})

	it("take a format by the million", async () => {
		const opened = await open(row(cell(3) + TEXT) + row(cell() + cell(5, "ce1"), SHEET_MAX_ROWS - 1))
		const places = [
			[1, 1],
			[500_000, 1],
			[LAST_ROW, 1],
			[500_000, 2],
			[500_000, 0]
		] as const

		await paint(opened, COLUMN_B)

		const content = await expectFills(opened, places, [RED, RED, RED, YELLOW, undefined])

		expect(content.length).toBeLessThan(10_000)
		await clear(opened, ALL)
		await expectFills(opened, places, [undefined, undefined, undefined, undefined, undefined])
		changeOf(await opened.session.undo())
		changeOf(await opened.session.undo())
		await expectFills(opened, places, [YELLOW, YELLOW, YELLOW, YELLOW, undefined])
		opened.session.close()
	})

	it("move with rows inserted, deleted and undone after they took a format", async () => {
		const opened = await open(BLOCK)
		const move = (type: "axis.insert" | "axis.delete", at: number, count: number): Promise<void> => {
			const rows = { sheet: opened.sheet, axis: "rows", at, count } as const

			return run(opened, type === "axis.insert" ? { type, ...rows } : { type, ...rows })
		}
		const places = [0, 1, 2, 3, 4, 5, 6].map(at => [at, 2] as const)

		await paint(opened, ROW_3)
		await move("axis.insert", 0, 1)
		await expectFills(opened, places, [undefined, YELLOW, YELLOW, RED, YELLOW, YELLOW, undefined])
		await move("axis.delete", 1, 1)
		await expectFills(opened, places, [undefined, YELLOW, RED, YELLOW, YELLOW, undefined, undefined])

		for (let k = 0; k < 3; k++) changeOf(await opened.session.undo())

		await expectFills(opened, places, [YELLOW, YELLOW, YELLOW, YELLOW, YELLOW, undefined, undefined])
		opened.session.close()
	})

	// The model holds them as the column's alone; the file's cells still name the format the column had.
	it("take a column's format where they name the one it had", async () => {
		const column = '<table:table-column table:number-columns-repeated="4" table:default-cell-style-name="ce1"/>'
		const opened = await openBytes(
			odsBytes({ automatic: AUTOMATIC, body: table("S", row(cell() + cell(2, "ce1"), 5) + row(cell(3) + TEXT), column) })
		)

		await paint(opened, COLUMN_B)
		await expectFills(opened, PLACES, [RED, RED, RED, YELLOW, RED, YELLOW])
		await run(opened, { type: "axis.insert", sheet: opened.sheet, axis: "cols", at: 0, count: 1 })
		await expectFills(
			opened,
			[
				[2, 2],
				[2, 3]
			],
			[RED, YELLOW]
		)
		opened.session.close()
	})

	it("stay as the file has them where a column they do not name takes a format", async () => {
		const column = '<table:table-column table:number-columns-repeated="8" table:default-cell-style-name="ce1"/>'
		const named = row(TEXT + cell() + cell(2, "ce1") + TEXT)
		const opened = await openBytes(odsBytes({ automatic: AUTOMATIC, body: table("S", row(cell(8, "ce1")) + named, column) }))
		const places = [
			[0, 6],
			[1, 6],
			[1, 1],
			[1, 2]
		] as const

		await paint(opened, range(0, 6, LAST_ROW, 6))

		const content = await expectFills(opened, places, [RED, RED, YELLOW, YELLOW])

		// The row naming the column's format is written again, the other one copied.
		expect(content).toContain(named)
		expect(content).not.toContain(row(cell(8, "ce1")))
		// D, the last one the second row names.
		await paint(opened, range(0, 3, LAST_ROW, 3))
		expect(
			await expectFills(
				opened,
				[
					[1, 2],
					[1, 3],
					[1, 5]
				],
				[YELLOW, RED, YELLOW]
			)
		).not.toContain(named)
		opened.session.close()
	})

	it("take a column's format where they name the one it had and columns were moved", async () => {
		const column = '<table:table-column table:number-columns-repeated="8" table:default-cell-style-name="ce1"/>'
		const rows = row(cell() + cell(1, "ce1"), 5) + row(cell(5) + cell(1, "ce1") + TEXT)
		const opened = await openBytes(odsBytes({ automatic: AUTOMATIC, body: table("S", rows, column) }))

		await run(opened, { type: "axis.insert", sheet: opened.sheet, axis: "cols", at: 0, count: 4 })
		await paint(opened, range(0, 5, LAST_ROW, 5))
		await expectFills(
			opened,
			[
				[0, 5],
				[5, 5],
				[5, 9],
				[5, 6]
			],
			[RED, RED, YELLOW, YELLOW]
		)
		await run(opened, { type: "axis.delete", sheet: opened.sheet, axis: "cols", at: 0, count: 6 })
		await paint(opened, range(0, 3, LAST_ROW, 3))
		await expectFills(
			opened,
			[
				[0, 3],
				[5, 3],
				[5, 2],
				[5, 4]
			],
			[RED, RED, YELLOW, YELLOW]
		)
		opened.session.close()
	})

	it("keep their column's old format above a range starting inside the grid, where they name none", async () => {
		const column = '<table:table-column table:number-columns-repeated="4" table:default-cell-style-name="ce1"/>'
		const opened = await openBytes(odsBytes({ automatic: AUTOMATIC, body: table("S", row(cell(3) + TEXT, 5), column) }))

		await clear(opened, range(1, 1, LAST_ROW, 1))
		await expectFills(opened, PLACES, [YELLOW, undefined, undefined, YELLOW, undefined, YELLOW])
		// D1 holds text.
		await clear(opened, range(1, 3, LAST_ROW, 3))
		await expectFills(
			opened,
			[
				[0, 3],
				[1, 3],
				[7, 3]
			],
			[YELLOW, undefined, undefined]
		)
		opened.session.close()
	})

	it("show no format in a row that has one", async () => {
		const opened = await open(BLOCK)

		await paint(opened, ROW_3)
		await clear(opened, range(1, 1, LAST_ROW, 2))
		await expectFills(opened, PLACES, [YELLOW, undefined, undefined, undefined, undefined, RED])
		opened.session.close()
	})

	it("take a column's format where columns were inserted before it", async () => {
		const opened = await open(BLOCK)

		await run(opened, { type: "axis.insert", sheet: opened.sheet, axis: "cols", at: 0, count: 1 })
		await paint(opened, range(0, 2, LAST_ROW, 2))
		await expectFills(
			opened,
			[
				[0, 1],
				[2, 2],
				[2, 3],
				[7, 2]
			],
			[undefined, RED, YELLOW, RED]
		)
		opened.session.close()
	})
})
