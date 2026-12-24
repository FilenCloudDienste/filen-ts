import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest"
import { bytesSource } from "../core/opc/index"
import { openOds } from "../core/ods/open"
import { odsProof } from "../core/ods/write/save"
import { SheetView } from "../core/ods/write/sheet"
import type { SheetCommand } from "../core/sheet/protocol"
import { StoreSnapshot } from "../core/xlsx/edit/history"
import type { SheetStore } from "../core/xlsx/model/store"
import { CellKind, RowFlag, rowRunAt, type XlsxRowRun } from "../core/xlsx/model/types"
import { planRefEdit } from "../core/xlsx/refs/plan"
import { inThreadSheetHost } from "../dom/sheet/host"
import { odsBytes, odsContent, odsDocument, openOdsFixture, shownRows, table, type OdsParts } from "./odsFixtures"
import { IMMEDIATE } from "./sheetSessionFixtures"

// How the writer writes one table again: its repeated columns and page breaks, repeats in either quote, and the
// lookups of rows a large table is written through.

async function open(parts: OdsParts) {
	const host = inThreadSheetHost()
	const result = await host.open(odsBytes(parts), { kind: "ods", slicing: IMMEDIATE, settings: { author: "Test" } }, () => undefined)

	if (result.kind !== "opened") throw new Error(result.kind === "failed" ? result.message : result.kind)

	return { session: result.session, sheet: result.info.sheets[0]?.id ?? 0 }
}

type Session = Awaited<ReturnType<typeof open>>["session"]

async function run(session: Session, command: SheetCommand): Promise<void> {
	const result = await session.command(command)

	if (!result.ok) throw new Error(`${command.type}: ${JSON.stringify(result.refusal)}`)
}

async function saved(session: Session): Promise<Uint8Array> {
	const result = await session.save()

	if (!result.ok) throw new Error(`${result.reason}: ${result.message}`)

	return result.bytes
}

async function reopened(bytes: Uint8Array) {
	const opened = await openOds(bytesSource(bytes))

	if (!opened.ok) throw new Error(opened.message)

	const document = odsDocument(opened)

	await document.readyAllSheets()

	return { opened, document }
}

const number = (n: number, attributes = ""): string =>
	`<table:table-cell${attributes} office:value-type="float" office:value="${String(n)}"><text:p>${String(n)}</text:p></table:table-cell>`
const insert = (sheet: number, axis: "rows" | "cols", at: number): SheetCommand => ({ type: "axis.insert", sheet, axis, at, count: 1 })
const remove = (sheet: number, axis: "rows" | "cols", at: number): SheetCommand => ({ type: "axis.delete", sheet, axis, at, count: 1 })
const resize = (sheet: number, col: number): SheetCommand => ({
	type: "axis.resize",
	sheet,
	axis: "cols",
	indices: Uint32Array.of(col),
	sizes: Float32Array.of(150)
})

describe("print titles and page breaks of an OpenDocument table's columns", () => {
	const AUTOMATIC =
		'<style:style style:name="co1" style:family="table-column"><style:table-column-properties fo:break-before="auto" style:column-width="60pt"/></style:style>' +
		'<style:style style:name="co2" style:family="table-column"><style:table-column-properties fo:break-before="page" style:column-width="60pt"/></style:style>'
	const ROWS = `<table:table-row>${[1, 2, 3, 4, 5, 6].map(n => number(n)).join("")}</table:table-row>`.repeat(3)
	const plain = (count: number): string => `<table:table-column table:style-name="co1" table:number-columns-repeated="${String(count)}"/>`
	const breaking = (count: number): string =>
		`<table:table-column table:style-name="co2" table:number-columns-repeated="${String(count)}"/>`
	const titled = (inner: string): string => `<table:table-header-columns>${inner}</table:table-header-columns>`

	async function edited(columns: string, edits: (sheet: number) => readonly SheetCommand[]) {
		const { session, sheet } = await open({ automatic: AUTOMATIC, body: table("S", ROWS, columns) })

		for (const edit of edits(sheet)) await run(session, edit)

		const bytes = await saved(session)

		session.close()

		const { opened } = await reopened(bytes)
		const source = opened.workbook.definedNames.find(name => name.name === "_xlnm.Print_Titles")

		return { content: odsContent(bytes), titles: source?.formula, breaks: await breaksOf(bytes) }
	}

	// The columns whose style starts a page, from the markup itself.
	async function breaksOf(bytes: Uint8Array): Promise<number[]> {
		const content = odsContent(bytes)
		const paged = new Set(
			[...content.matchAll(/<style:style style:name="([^"]+)" style:family="table-column">(.*?)<\/style:style>/gs)]
				.filter(([, , properties]) => properties?.includes('fo:break-before="page"') === true)
				.map(([, name]) => name)
		)
		const out: number[] = []
		let col = 0

		for (const [tag] of content.matchAll(/<table:table-column\b[^>]*>/g)) {
			const repeat = Number(/number-columns-repeated="(\d+)"/.exec(tag)?.[1] ?? "1")

			if (paged.has(/style-name="([^"]+)"/.exec(tag)?.[1])) for (let k = 0; k < repeat; k++) out.push(col + k)

			col += repeat
		}

		return out
	}

	const both = [false, true]

	afterEach(() => {
		odsProof.whole = false
	})

	it.each(both)("keeps both when a column is resized, inserted or deleted (proved whole: %s)", async whole => {
		odsProof.whole = whole

		const columns = titled(plain(1)) + plain(2) + breaking(1) + plain(2)

		expect(await edited(columns, sheet => [resize(sheet, 2)])).toMatchObject({ titles: "'S'!$A:$A", breaks: [3] })
		expect(await edited(columns, sheet => [insert(sheet, "cols", 2)])).toMatchObject({ titles: "'S'!$A:$A", breaks: [4] })
		expect(await edited(columns, sheet => [remove(sheet, "cols", 1)])).toMatchObject({ titles: "'S'!$A:$A", breaks: [2] })
		expect(await edited(columns, sheet => [remove(sheet, "cols", 3)])).toMatchObject({ titles: "'S'!$A:$A", breaks: [] })
		// The break column itself, at a width no page-break style of the source has.
		expect(await edited(columns, sheet => [resize(sheet, 3)])).toMatchObject({ titles: "'S'!$A:$A", breaks: [3] })
	})

	it("saves a column resized or inserted together with a row inserted", async () => {
		const columns = titled(plain(1)) + plain(2) + breaking(1) + plain(2)

		expect(await edited(columns, sheet => [resize(sheet, 2), insert(sheet, "rows", 1)])).toMatchObject({
			titles: "'S'!$A:$A",
			breaks: [3]
		})
		expect(await edited(columns, sheet => [insert(sheet, "cols", 1), insert(sheet, "rows", 1)])).toMatchObject({
			titles: "'S'!$A:$A",
			breaks: [4]
		})
	})

	it("keeps the break of every column of a repeated run, still one element", async () => {
		const { breaks, content } = await edited(plain(1) + breaking(3) + plain(2), sheet => [resize(sheet, 5)])

		expect(breaks).toEqual([1, 2, 3])
		expect(content.match(/<table:table-column\b[^>]*table:style-name="co2"[^>]*>/g)).toHaveLength(1)
		expect((await edited(plain(1) + breaking(3) + plain(2), sheet => [insert(sheet, "cols", 2)])).breaks).toEqual([1, 3, 4])
	})

	it("closes the title columns' wrapper around a column group's start and end", async () => {
		const group = (inner: string): string => `<table:table-column-group>${inner}</table:table-column-group>`
		const inside = await edited(plain(1) + group(titled(plain(2)) + plain(1)) + plain(2), sheet => [resize(sheet, 5)])

		expect(inside.titles).toBe("'S'!$B:$C")
		expect(inside.content).toMatch(
			/<table:table-column-group><table:table-header-columns>(?:<table:table-column [^>]*>)+<\/table:table-header-columns>/
		)

		const across = await edited(titled(plain(1)) + group(titled(plain(1)) + plain(1)) + plain(3), sheet => [resize(sheet, 5)])

		expect(across.titles).toBe("'S'!$A:$B")
		expect(across.content).toMatch(
			/<\/table:table-header-columns><table:table-column-group><table:table-header-columns><table:table-column [^>]*><\/table:table-header-columns>/
		)

		for (const [wrapped] of across.content.matchAll(/<table:table-header-columns>.*?<\/table:table-header-columns>/gs))
			expect(wrapped).not.toContain("table-column-group")
	})
})

describe("repeats an OpenDocument table writes in either quote", () => {
	const REPEATS: readonly (readonly [string, (name: string, n: number) => string])[] = [
		["double quotes", (name, n) => ` ${name}="${String(n)}"`],
		["single quotes", (name, n) => ` ${name}='${String(n)}'`],
		["space around the sign", (name, n) => ` ${name} = "${String(n)}"`],
		["single quotes and space", (name, n) => ` ${name}\t=\n'${String(n)}'`]
	]
	const set = (sheet: number, row: number, col: number): SheetCommand => ({
		type: "cells.set",
		sheet,
		cells: { rows: Uint32Array.of(row), cols: Uint16Array.of(col), inputs: ["9"] }
	})
	const EDITS: readonly (readonly [string, (sheet: number) => SheetCommand, readonly (readonly string[])[]])[] = [
		["a cell edited", sheet => set(sheet, 1, 1), [["5", "5", "5", "7"], ["5", "9", "5", "7"], ["5", "5", "5", "7"], ["8"]]],
		[
			"a cell edited past the last row",
			sheet => set(sheet, 5, 1),
			[["5", "5", "5", "7"], ["5", "5", "5", "7"], ["5", "5", "5", "7"], ["8"], [], ["", "9"]]
		],
		[
			"a row inserted",
			sheet => insert(sheet, "rows", 1),
			[["5", "5", "5", "7"], [], ["5", "5", "5", "7"], ["5", "5", "5", "7"], ["8"]]
		],
		["a row deleted", sheet => remove(sheet, "rows", 1), [["5", "5", "5", "7"], ["5", "5", "5", "7"], ["8"]]],
		[
			"a column inserted",
			sheet => insert(sheet, "cols", 1),
			[["5", "", "5", "5", "7"], ["5", "", "5", "5", "7"], ["5", "", "5", "5", "7"], ["8"]]
		],
		["a column deleted", sheet => remove(sheet, "cols", 1), [["5", "5", "7"], ["5", "5", "7"], ["5", "5", "7"], ["8"]]]
	]

	afterEach(() => {
		odsProof.whole = false
	})

	describe.each(REPEATS)("%s", (_form, repeat) => {
		const rows = "table:number-rows-repeated"
		const cols = "table:number-columns-repeated"
		const body = table(
			"S",
			`<table:table-row${repeat(rows, 3)}>${number(5, repeat(cols, 3))}${number(7)}</table:table-row>` +
				`<table:table-row>${number(8)}<table:table-cell${repeat(cols, 3)}/></table:table-row>` +
				`<table:table-row${repeat(rows, 20)}><table:table-cell${repeat(cols, 4)}/></table:table-row>`,
			`<table:table-column${repeat(cols, 4)}/>`
		)

		it.each(EDITS)("%s", async (_name, command, expected) => {
			for (const whole of [false, true]) {
				odsProof.whole = whole

				const { session, sheet } = await open({ body })

				await run(session, command(sheet))

				const bytes = await saved(session)

				expect(shownRows((await reopened(bytes)).document, 0)).toEqual(expected)

				// No tag names an attribute twice.
				for (const [tag] of odsContent(bytes).matchAll(/<table:table-(?:row|cell)\b[^>]*>/g))
					expect(tag.match(/number-(?:rows|columns)-repeated/g)?.length ?? 0, tag).toBeLessThanOrEqual(1)

				session.close()
			}
		})
	})

	it("reads no repeat out of another attribute's value", async () => {
		const { session, sheet } = await open({
			body: table(
				"S",
				`<table:table-row><table:table-cell office:value-type="string" office:string-value="a table:number-columns-repeated='3' b"><text:p>a</text:p></table:table-cell>${number(7)}</table:table-row>`,
				'<table:table-column table:number-columns-repeated="4"/>'
			)
		})

		await run(session, insert(sheet, "cols", 1))
		expect(shownRows((await reopened(await saved(session))).document, 0)[0]?.slice(1)).toEqual(["", "7"])
	})
})

describe("the rows a written sheet is read through", () => {
	// A small generator of its own: the same cases every run.
	const random = (seed: number): (() => number) => {
		let state = seed

		return () => {
			state = (Math.imul(state, 1664525) + 1013904223) >>> 0

			return state / 0x100000000
		}
	}

	it("finds the next stored row as the list of them does", async () => {
		const next = random(7)
		let rows = ""
		let row = 0

		// Rows in several blocks of the store, gaps of all sizes between them.
		for (let k = 0; k < 3000; k++) {
			const gap = next() < 0.6 ? 0 : Math.floor(next() * (next() < 0.01 ? 3000 : 6))

			if (gap > 0) rows += `<table:table-row table:number-rows-repeated="${String(gap)}"><table:table-cell/></table:table-row>`

			rows += `<table:table-row>${number(row)}</table:table-row>`
			row += gap + 1
		}

		const opened = await openOdsFixture({ body: table("S", rows) })
		const model = opened.workbook.sheets[0]?.model

		if (model === null || model === undefined) throw new Error("No sheet")

		const view = new SheetView(odsDocument(opened), model)
		const stored = view.storeRowsIn(0, row)

		expect((model.store as SheetStore).blocks.length).toBeGreaterThan(1)
		expect(stored[stored.length - 1]).toBe(row - 1)

		for (let k = 0; k < 3000; k++) {
			const from = Math.floor(next() * (row + 10))
			const to = from + Math.floor(next() * (next() < 0.5 ? 8 : row))

			expect(view.nextStoreRow(from, to), `${String(from)} to ${String(to)}`).toBe(stored.find(at => at >= from && at < to) ?? to)
		}
	})

	it("finds the runs of rows in a range as a filter over them does", async () => {
		const opened = await openOdsFixture({ body: table("S", `<table:table-row>${number(1)}</table:table-row>`) })
		const model = opened.workbook.sheets[0]?.model

		if (model === null || model === undefined) throw new Error("No sheet")

		const next = random(11)
		const view = new SheetView(odsDocument(opened), model)

		for (const count of [0, 1, 2, 400]) {
			const runs: XlsxRowRun[] = []
			let row = 1

			for (let k = 0; k < count; k++) {
				const first = row + Math.floor(next() * 3)
				const last = first + Math.floor(next() * 5)

				runs.push({ first, last, flags: k, heightPt: 10 })
				row = last + 1
			}

			model.rowRuns = runs

			for (let k = 0; k < 1500; k++) {
				const from = Math.floor(next() * (row + 5))
				const to = from + Math.floor(next() * (next() < 0.5 ? 4 : row))

				expect(view.runsIn(from, to)).toEqual(runs.filter(run => run.last >= from && run.first < to))
			}
		}
	})
})

describe("rows without cells an edit gives one, then moves or deletes", () => {
	const valued = (n: number): string => `<table:table-row>${number(n)}</table:table-row>`
	const empty = (attributes = ""): string => `<table:table-row${attributes}><table:table-cell/></table:table-row>`
	const HIDDEN = ' table:visibility="collapse"'
	const type = (sheet: number, row: number): SheetCommand => ({
		type: "cells.set",
		sheet,
		cells: { rows: Uint32Array.of(row), cols: Uint16Array.of(0), inputs: ["9"] }
	})

	beforeAll(() => {
		odsProof.whole = true
	})
	afterAll(() => {
		odsProof.whole = false
	})

	async function rowsOf(session: Session) {
		const { opened, document } = await reopened(await saved(session))
		const sheet = opened.workbook.sheets[0]?.model
		const store = sheet?.store as SheetStore
		const flagged = (mask: number): number[] =>
			Array.from({ length: 12 }, (_, row) => row).filter(row => {
				const block = store.blocks[store.blockOf(row)]
				const index = block === undefined ? -1 : block.rowIndex(row)
				const flags = block !== undefined && index >= 0 ? (block.rowFlags[index] ?? 0) : (rowRunAt(sheet?.rowRuns, row)?.flags ?? 0)

				return (flags & mask) !== 0
			})

		return { hidden: flagged(RowFlag.HIDDEN), grouped: flagged(RowFlag.OUTLINE_MASK), shown: shownRows(document, 0) }
	}

	it("leaves no hidden row behind a deleted one", async () => {
		const { session, sheet } = await open({ body: table("S", valued(1) + valued(2) + empty(HIDDEN) + valued(4)) })

		await run(session, type(sheet, 2))
		await run(session, { type: "axis.delete", sheet, axis: "rows", at: 2, count: 2 })
		expect(await rowsOf(session)).toEqual({ hidden: [], grouped: [], shown: [["1"], ["2"]] })

		// The row as it was, with its cell and without it.
		await session.undo()
		expect(await rowsOf(session)).toMatchObject({ hidden: [2], shown: [["1"], ["2"], ["9"], ["4"]] })
		await session.undo()
		expect(await rowsOf(session)).toMatchObject({ hidden: [2], shown: [["1"], ["2"], [], ["4"]] })
		session.close()
	})

	it("saves after the rows at a group's end are deleted", async () => {
		const group = `<table:table-row-group>${valued(2)}${empty()}</table:table-row-group>`
		const { session, sheet } = await open({ body: table("S", valued(1) + group + valued(4)) })

		await run(session, type(sheet, 2))
		await run(session, { type: "axis.delete", sheet, axis: "rows", at: 2, count: 2 })
		expect(await rowsOf(session)).toEqual({ hidden: [], grouped: [1], shown: [["1"], ["2"]] })
		session.close()
	})

	it("has every run again once the rows and cells are undone", async () => {
		const opened = await openOdsFixture({ body: table("S", valued(1) + empty(HIDDEN) + valued(3) + empty(HIDDEN) + valued(5)) })
		const model = opened.workbook.sheets[0]?.model
		const store = model?.store as SheetStore
		const runs = model?.rowRuns
		const cells = new StoreSnapshot(store, true)

		// The second run's row is stored now, the first's is not.
		store.setCell(3, 0, CellKind.NUMBER, 9, 0, -1)
		expect(model?.rowRuns).toHaveLength(1)

		const planned = await planRefEdit(opened.workbook, {
			kind: "axis",
			sheet: 0,
			shift: { type: "delete", axis: "rows", at: 0, count: 1 }
		})

		if (!planned.ok) throw new Error(planned.refusal.reason)

		planned.plan.apply()
		expect(model?.rowRuns).toMatchObject([{ first: 0, last: 0 }])
		planned.plan.revert()
		cells.restore(store)
		expect(runs).toHaveLength(2)
		expect(model?.rowRuns).toEqual(runs)
	})

	it("moves a run no row of which is empty any more, and brings it back on undo", async () => {
		const rows = valued(1) + valued(2) + empty(HIDDEN) + valued(4) + valued(5) + empty(HIDDEN) + valued(7)
		const { session, sheet } = await open({ body: table("S", rows) })

		await run(session, type(sheet, 2))
		await run(session, insert(sheet, "rows", 1))
		expect(await rowsOf(session)).toMatchObject({ hidden: [3, 6] })
		await run(session, remove(sheet, "rows", 3))
		expect(await rowsOf(session)).toMatchObject({ hidden: [5] })

		await session.undo()
		await session.undo()
		await session.undo()
		expect(await rowsOf(session)).toMatchObject({ hidden: [2, 5], shown: [["1"], ["2"], [], ["4"], ["5"], [], ["7"]] })
		session.close()
	})
})

describe("a table written from the model", () => {
	beforeAll(() => {
		odsProof.whole = true
	})
	afterAll(() => {
		odsProof.whole = false
	})

	it("writes a copied sheet's rows between empty ones", async () => {
		const blank = '<table:table-row table:number-rows-repeated="2"><table:table-cell/></table:table-row>'
		const rows = Array.from({ length: 600 }, (_, k) => `<table:table-row>${number(k)}</table:table-row>${blank}`).join("")
		const { session, sheet } = await open({ body: table("S", rows) })

		await run(session, { type: "sheet.duplicate", sheet })

		const { document } = await reopened(await saved(session))

		expect(shownRows(document, 1)).toEqual(shownRows(document, 0))
	})
})
