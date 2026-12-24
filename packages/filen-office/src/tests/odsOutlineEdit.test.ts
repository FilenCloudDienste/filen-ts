import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { bytesSource } from "../core/opc/index"
import { openOds } from "../core/ods/open"
import { odsProof } from "../core/ods/write/save"
import type { SheetCommand, SheetOutlineEdit } from "../core/sheet/protocol"
import type { SheetStore } from "../core/xlsx/model/store"
import { ColFlag, RowFlag, rowRunAt, type XlsxSheetModel } from "../core/xlsx/model/types"
import { inThreadSheetHost } from "../dom/sheet/host"
import { odsBytes, odsContent, odsDocument, table, type OdsParts } from "./odsFixtures"
import { IMMEDIATE } from "./sheetSessionFixtures"

// Row and column groups edited on an OpenDocument spreadsheet: the source's table:table-row-group wrappers written
// again from the rows' outline levels, collapsed groups as table:display="false", and the file read back alike.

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

const outline = (sheet: number, axis: "rows" | "cols", edit: SheetOutlineEdit): SheetCommand => ({
	type: "axis.outline",
	sheet,
	axis,
	edit
})

async function saved(session: Session): Promise<Uint8Array> {
	const result = await session.save()

	if (!result.ok) throw new Error(`${result.reason}: ${result.message}`)

	return result.bytes
}

async function model(bytes: Uint8Array): Promise<XlsxSheetModel> {
	const opened = await openOds(bytesSource(bytes))

	if (!opened.ok) throw new Error(opened.message)

	await odsDocument(opened).readyAllSheets()

	const sheet = opened.workbook.sheets[0]?.model

	if (sheet === null || sheet === undefined) throw new Error("No sheet")

	return sheet
}

function rowFlags(sheet: XlsxSheetModel, row: number): number {
	const store = sheet.store as SheetStore
	const block = store.blocks[store.blockOf(row)]
	const index = block === undefined ? -1 : block.rowIndex(row)

	return block !== undefined && index >= 0 ? (block.rowFlags[index] ?? 0) : (rowRunAt(sheet.rowRuns, row)?.flags ?? 0)
}

const rowLevel = (sheet: XlsxSheetModel, row: number): number => (rowFlags(sheet, row) & RowFlag.OUTLINE_MASK) >> RowFlag.OUTLINE_SHIFT
const rowHidden = (sheet: XlsxSheetModel, row: number): boolean => (rowFlags(sheet, row) & RowFlag.HIDDEN) !== 0
const rowCollapsed = (sheet: XlsxSheetModel, row: number): boolean => (rowFlags(sheet, row) & RowFlag.COLLAPSED) !== 0
const colLevel = (sheet: XlsxSheetModel, col: number): number =>
	((sheet.cols.find(range => range.first <= col && col <= range.last)?.flags ?? 0) & ColFlag.OUTLINE_MASK) >> ColFlag.OUTLINE_SHIFT

const value = (n: number): string =>
	`<table:table-cell office:value-type="float" office:value="${String(n)}"><text:p>${String(n)}</text:p></table:table-cell><table:table-cell table:number-columns-repeated="3"/>`
const row = (n: number, attributes = ""): string => `<table:table-row${attributes}>${value(n)}</table:table-row>`
const hiddenRow = (n: number): string => row(n, ' table:visibility="collapse"')
const COLUMNS = '<table:table-column table:number-columns-repeated="4"/>'
const groupOpens = (content: string): number => content.match(/<table:table-row-group\b/g)?.length ?? 0
const groupCloses = (content: string): number => content.match(/<\/table:table-row-group>/g)?.length ?? 0
const headerRows = (content: string): string => /<table:table-header-rows>(.*?)<\/table:table-header-rows>/s.exec(content)?.[1] ?? ""

// Every save proved by the whole file too.
beforeAll(() => {
	odsProof.whole = true
})
afterAll(() => {
	odsProof.whole = false
})

describe("ODS outline edits", () => {
	it("groups rows of a sheet with none, written as a table:table-row-group", async () => {
		const { session, sheet } = await open({ body: table("S", row(1) + row(2) + row(3) + row(4), COLUMNS) })

		await run(session, outline(sheet, "rows", { op: "group", spans: [{ start: 1, end: 2 }] }))

		const bytes = await saved(session)
		const content = odsContent(bytes)

		expect(groupOpens(content)).toBe(1)
		expect(groupCloses(content)).toBe(1)

		const back = await model(bytes)

		expect([0, 1, 2, 3].map(r => rowLevel(back, r))).toEqual([0, 1, 1, 0])
	})

	it("outlines rows from an OpenDocument summary formula and clears the outline again", async () => {
		const total =
			'<table:table-row><table:table-cell table:formula="of:=SUM([.A1:.A3])" office:value-type="float" office:value="6"><text:p>6</text:p></table:table-cell><table:table-cell table:number-columns-repeated="3"/></table:table-row>'
		const { session, sheet } = await open({ body: table("S", row(1) + row(2) + row(3) + total, COLUMNS) })

		await run(session, { type: "outline.sheet", sheet, op: "auto" })

		const grouped = await saved(session)

		const back = await model(grouped)

		expect(groupOpens(odsContent(grouped))).toBe(1)
		expect([0, 1, 2, 3].map(r => rowLevel(back, r))).toEqual([1, 1, 1, 0])

		await run(session, { type: "outline.sheet", sheet, op: "clear" })

		expect(groupOpens(odsContent(await saved(session)))).toBe(0)
	})

	it("expands and collapses a group Calc wrote, its display written with it", async () => {
		const rows = row(1) + `<table:table-row-group table:display="false">${hiddenRow(2)}${hiddenRow(3)}</table:table-row-group>` + row(4)
		const { session, sheet } = await open({ body: table("S", rows, COLUMNS) })

		await run(session, outline(sheet, "rows", { op: "expand", at: 1, level: 1 }))

		const expanded = await saved(session)
		const content = odsContent(expanded)

		expect(content).not.toContain('table:display="false"')
		expect(groupOpens(content)).toBe(1)

		const open1 = await model(expanded)

		expect([1, 2].map(r => rowHidden(open1, r))).toEqual([false, false])
		expect([0, 1, 2, 3].map(r => rowLevel(open1, r))).toEqual([0, 1, 1, 0])
		expect(rowCollapsed(open1, 3)).toBe(false)

		await run(session, outline(sheet, "rows", { op: "collapse", at: 1, level: 1 }))

		const collapsed = await saved(session)

		expect(odsContent(collapsed)).toContain('<table:table-row-group table:display="false">')

		const open2 = await model(collapsed)

		expect([1, 2].map(r => rowHidden(open2, r))).toEqual([true, true])
		expect(rowCollapsed(open2, 3)).toBe(true)
	})

	it("ungroups a group Calc wrote and nests a new one inside another", async () => {
		const rows = row(1) + `<table:table-row-group>${row(2)}${row(3)}${row(4)}</table:table-row-group>` + row(5)
		const { session, sheet } = await open({ body: table("S", rows, COLUMNS) })

		await run(session, outline(sheet, "rows", { op: "group", spans: [{ start: 2, end: 2 }] }))

		const nested = await model(await saved(session))

		expect([0, 1, 2, 3, 4].map(r => rowLevel(nested, r))).toEqual([0, 1, 2, 1, 0])

		await run(session, outline(sheet, "rows", { op: "ungroup", spans: [{ start: 1, end: 3 }] }))

		const bytes = await saved(session)
		const flat = await model(bytes)

		expect([0, 1, 2, 3, 4].map(r => rowLevel(flat, r))).toEqual([0, 0, 1, 0, 0])
		expect(groupOpens(odsContent(bytes))).toBe(1)
	})

	it("writes the header rows' wrapper inside the group of its rows, never a group inside it", async () => {
		const rows = `<table:table-header-rows>${row(1)}${row(2)}</table:table-header-rows>` + row(3) + row(4)
		const { session, sheet } = await open({ body: table("S", rows, COLUMNS) })

		await run(session, outline(sheet, "rows", { op: "group", spans: [{ start: 0, end: 2 }] }))

		const bytes = await saved(session)
		const content = odsContent(bytes)

		expect(groupOpens(content)).toBe(1)
		expect(groupCloses(content)).toBe(1)
		expect(content).toContain("<table:table-row-group><table:table-header-rows>")
		expect(headerRows(content)).not.toContain("table:table-row-group")

		const back = await model(bytes)

		expect([0, 1, 2, 3].map(r => rowLevel(back, r))).toEqual([1, 1, 1, 0])
	})

	it("opens a group after the header rows when it starts past them", async () => {
		const rows = `<table:table-header-rows>${row(1)}</table:table-header-rows>` + row(2) + row(3) + row(4)
		const { session, sheet } = await open({ body: table("S", rows, COLUMNS) })

		await run(session, outline(sheet, "rows", { op: "group", spans: [{ start: 1, end: 2 }] }))

		const content = odsContent(await saved(session))

		expect(content).toContain("</table:table-header-rows><table:table-row-group>")
		expect(headerRows(content)).not.toContain("table:table-row-group")
	})

	it("refuses a group that would split the header rows' outline level", async () => {
		const rows = `<table:table-header-rows>${row(1)}${row(2)}</table:table-header-rows>` + row(3) + row(4)
		const { session, sheet } = await open({ body: table("S", rows, COLUMNS) })
		const result = await session.command(outline(sheet, "rows", { op: "group", spans: [{ start: 1, end: 2 }] }))

		expect(result.ok ? null : result.refusal).toEqual({ reason: "unsupported", detail: "headerRowsOutline" })

		// Nothing of it kept: the file saves with no group.
		const content = odsContent(await saved(session))

		expect(groupOpens(content)).toBe(0)
		expect(content).toContain("<table:table-header-rows>")
	})

	it("leaves out a table:table-rows wrapper, which holds no group, when rows are regrouped", async () => {
		const rows = `<table:table-header-rows>${row(1)}</table:table-header-rows><table:table-rows>${row(2)}${row(3)}${row(4)}</table:table-rows>`
		const { session, sheet } = await open({ body: table("S", rows, COLUMNS) })

		await run(session, outline(sheet, "rows", { op: "group", spans: [{ start: 1, end: 2 }] }))

		const bytes = await saved(session)
		const content = odsContent(bytes)

		expect(content).not.toContain("table:table-rows")
		expect(groupOpens(content)).toBe(1)
		expect(groupCloses(content)).toBe(1)

		const back = await model(bytes)

		expect([0, 1, 2, 3].map(r => rowLevel(back, r))).toEqual([0, 1, 1, 0])
	})

	it("writes a group split by rows inserted inside it", async () => {
		const rows = row(1) + `<table:table-row-group>${row(2)}${row(3)}</table:table-row-group>` + row(4)
		const { session, sheet } = await open({ body: table("S", rows, COLUMNS) })

		await run(session, outline(sheet, "rows", { op: "group", spans: [{ start: 3, end: 3 }] }))
		await run(session, { type: "axis.insert", sheet, axis: "rows", at: 3, count: 2 })

		const bytes = await saved(session)
		const content = odsContent(bytes)

		// The rows inserted take no level: the group ends before them and opens again after.
		expect(groupOpens(content)).toBe(2)
		expect(groupCloses(content)).toBe(2)

		const back = await model(bytes)

		expect(rowLevel(back, 1)).toBe(1)
		expect(rowLevel(back, 2)).toBe(1)
		expect(rowLevel(back, 3)).toBe(0)
		expect(rowLevel(back, 5)).toBe(1)
	})

	const insertRow = (sheet: number, at: number): SheetCommand => ({ type: "axis.insert", sheet, axis: "rows", at, count: 1 })
	const levels = (sheet: XlsxSheetModel, count: number): number[] => Array.from({ length: count }, (_, r) => rowLevel(sheet, r))
	const COLLAPSED_GROUP = '<table:table-row-group table:display="false">'

	it("writes a group rows alone were inserted into, no outline edited", async () => {
		const group = `<table:table-row-group>${row(2)}${row(3)}${row(4)}</table:table-row-group>`
		const repeated = `<table:table-row-group>${row(2, ' table:number-rows-repeated="3"')}</table:table-row-group>`

		for (const inner of [group, repeated])
			for (const [at, expected] of [
				[0, [0, 0, 1, 1, 1, 0]],
				[1, [0, 0, 1, 1, 1, 0]],
				[2, [0, 1, 0, 1, 1, 0]],
				[3, [0, 1, 1, 0, 1, 0]],
				[4, [0, 1, 1, 1, 0, 0]],
				[5, [0, 1, 1, 1, 0, 0]]
			] as const) {
				const { session, sheet } = await open({ body: table("S", row(1) + inner + row(5), COLUMNS) })

				await run(session, insertRow(sheet, at))

				const bytes = await saved(session)
				const content = odsContent(bytes)

				expect(levels(await model(bytes), 6), `at ${String(at)}`).toEqual(expected)
				expect(groupOpens(content)).toBe(groupCloses(content))
				session.close()
			}
	})

	it("keeps rows inserted between a group's blank rows in it once the rows below them are deleted", async () => {
		const blank = (attributes = ""): string =>
			`<table:table-row${attributes}><table:table-cell table:number-columns-repeated="4"/></table:table-row>`
		const single = blank() + blank()
		const repeated = blank(' table:number-rows-repeated="2"')

		for (const [inner, tail, start] of [
			[single, row(99), "<table:table-row-group>"],
			[repeated, row(99), "<table:table-row-group>"],
			[single, "", "<table:table-row-group>"],
			[single.replaceAll("<table:table-row", '<table:table-row table:visibility="collapse"'), row(99), COLLAPSED_GROUP]
		] as const) {
			const { session, sheet } = await open({ body: table("S", `${row(2)}${start}${inner}</table:table-row-group>${tail}`, COLUMNS) })

			await run(session, insertRow(sheet, 2))
			await run(session, { type: "axis.delete", sheet, axis: "rows", at: 3, count: 1 })

			const bytes = await saved(session)
			const content = odsContent(bytes)

			expect(levels(await model(bytes), 4)).toEqual([0, 1, 1, 0])
			expect(content.split(start)).toHaveLength(2)
			expect(groupCloses(content)).toBe(1)
			session.close()
		}
	})

	it("leaves the source's groups as written where rows inserted have their level", async () => {
		const blank =
			'<table:table-row table:number-rows-repeated="3"><table:table-cell table:number-columns-repeated="4"/></table:table-row>'
		const group = (inner: string): string => `<table:table-row-group>${inner}</table:table-row-group>`
		const { session, sheet } = await open({ body: table("S", group(blank) + group(row(4)) + row(5), COLUMNS) })

		await run(session, insertRow(sheet, 1))

		const bytes = await saved(session)

		expect(levels(await model(bytes), 6)).toEqual([1, 1, 1, 1, 1, 0])
		expect(groupOpens(odsContent(bytes))).toBe(2)
		session.close()
	})

	it("writes nested groups rows alone were inserted into", async () => {
		const rows =
			row(1) +
			`<table:table-row-group>${row(2)}<table:table-row-group>${row(3)}${row(4)}</table:table-row-group>${row(5)}</table:table-row-group>` +
			row(6)

		for (const [at, expected] of [
			[1, [0, 0, 1, 2, 2, 1, 0]],
			[2, [0, 1, 0, 2, 2, 1, 0]],
			[3, [0, 1, 2, 0, 2, 1, 0]],
			[4, [0, 1, 2, 2, 0, 1, 0]],
			[5, [0, 1, 2, 2, 1, 0, 0]]
		] as const) {
			const { session, sheet } = await open({ body: table("S", rows, COLUMNS) })

			await run(session, insertRow(sheet, at))
			expect(levels(await model(await saved(session)), 7), `at ${String(at)}`).toEqual(expected)
			session.close()
		}
	})

	it("keeps a collapsed group collapsed on both sides of rows inserted into it", async () => {
		const collapsed = `${COLLAPSED_GROUP}${hiddenRow(2)}${hiddenRow(3)}${hiddenRow(4)}</table:table-row-group>`
		const displays = (content: string): number => content.split(COLLAPSED_GROUP).length - 1

		for (const [tail, at, groups] of [
			[row(5), 1, 1],
			[row(5), 2, 2],
			[row(5), 3, 2],
			// The group ends the table: no row of it is its summary.
			["", 2, 2]
		] as const) {
			const { session, sheet } = await open({ body: table("S", row(1) + collapsed + tail, COLUMNS) })

			await run(session, insertRow(sheet, at))

			const bytes = await saved(session)
			const back = await model(bytes)

			expect(displays(odsContent(bytes)), `at ${String(at)}`).toBe(groups)
			expect(groupOpens(odsContent(bytes))).toBe(groups)
			expect([0, 1, 2, 3, 4].map(r => rowHidden(back, r))).toEqual([0, 1, 2, 3, 4].map(r => r !== 0 && r !== at))
			session.close()
		}
	})

	it("keeps the inner of two groups ending together the collapsed one", async () => {
		const rows = `${row(1)}<table:table-row-group>${row(2)}${COLLAPSED_GROUP}${hiddenRow(3)}${hiddenRow(4)}</table:table-row-group></table:table-row-group>${row(5)}`
		const { session, sheet } = await open({ body: table("S", rows, COLUMNS) })

		await run(session, insertRow(sheet, 2))

		const bytes = await saved(session)

		expect(levels(await model(bytes), 6)).toEqual([0, 1, 0, 2, 2, 0])
		expect(odsContent(bytes)).toContain(`<table:table-row-group>${COLLAPSED_GROUP}${hiddenRow(3)}`)
		expect(odsContent(bytes).split(COLLAPSED_GROUP)).toHaveLength(2)
	})

	it("keeps nested and touching groups' display when rows go into another group", async () => {
		const open1 = `<table:table-row-group>${row(1)}${row(2)}</table:table-row-group>`
		const end = "</table:table-row-group>"
		const shown = "<table:table-row-group>"

		for (const [groups, expected] of [
			// Two ending on the same row: both collapsed, the outer or the inner alone.
			[COLLAPSED_GROUP + hiddenRow(4) + COLLAPSED_GROUP + hiddenRow(5) + end + end, [1, 2]],
			[COLLAPSED_GROUP + hiddenRow(4) + shown + hiddenRow(5) + end + end, [1, 2]],
			[shown + hiddenRow(4) + COLLAPSED_GROUP + hiddenRow(5) + end + end, [1, 2]],
			// Two starting on the same row.
			[COLLAPSED_GROUP + COLLAPSED_GROUP + hiddenRow(4) + end + hiddenRow(5) + end, [2, 1]],
			// Next to each other with no row between them.
			[COLLAPSED_GROUP + hiddenRow(4) + end + shown + row(5) + end, [1, 1]],
			[shown + row(4) + end + COLLAPSED_GROUP + hiddenRow(5) + end, [1, 1]],
			[COLLAPSED_GROUP + hiddenRow(4) + end + COLLAPSED_GROUP + hiddenRow(5) + end, [1, 1]]
		] as const) {
			const { session, sheet } = await open({ body: table("S", open1 + row(3) + groups + row(6), COLUMNS) })

			await run(session, insertRow(sheet, 1))

			const bytes = await saved(session)

			expect(levels(await model(bytes), 7)).toEqual([1, 0, 1, 0, ...expected, 0])
			expect(odsContent(bytes)).toContain(row(3) + groups + row(6))
			session.close()
		}
	})

	it("keeps a collapsed group apart from the one after it, rows inserted or deleted in them", async () => {
		const collapsed = `${COLLAPSED_GROUP}${hiddenRow(1)}${hiddenRow(2)}${hiddenRow(3)}</table:table-row-group>`
		const next = `<table:table-row-group>${row(4)}${row(5)}</table:table-row-group>`
		const { session, sheet } = await open({ body: table("S", collapsed + next + row(6), COLUMNS) })

		await run(session, { type: "axis.delete", sheet, axis: "rows", at: 1, count: 1 })
		await run(session, insertRow(sheet, 3))

		const content = odsContent(await saved(session))

		expect(content).toContain(
			`${COLLAPSED_GROUP}${hiddenRow(1)}${hiddenRow(3)}</table:table-row-group><table:table-row-group>${row(4)}</table:table-row-group>`
		)
		expect(groupOpens(content)).toBe(3)
		expect(content.split(COLLAPSED_GROUP)).toHaveLength(2)
	})

	it("leaves a collapsed group as written when rows go in or out next to it", async () => {
		const collapsed = `${COLLAPSED_GROUP}${hiddenRow(2)}${hiddenRow(3)}</table:table-row-group>`
		const edits: SheetCommand["type"][] = ["axis.insert", "axis.delete"]

		for (const type of edits) {
			const { session, sheet } = await open({ body: table("S", row(1) + collapsed + row(4) + row(5), COLUMNS) })

			await run(session, { type, sheet, axis: "rows", at: 3, count: 1 } as SheetCommand)
			expect(odsContent(await saved(session))).toContain(collapsed)
			session.close()
		}
	})

	it("keeps another group collapsed when rows go into one and right after the other", async () => {
		const rows =
			`<table:table-row-group>${row(1)}${row(2)}</table:table-row-group>${row(3)}` +
			`${COLLAPSED_GROUP}${hiddenRow(4)}${hiddenRow(5)}</table:table-row-group>${row(6)}`
		const { session, sheet } = await open({ body: table("S", rows, COLUMNS) })

		await run(session, insertRow(sheet, 5))
		await run(session, insertRow(sheet, 1))

		const bytes = await saved(session)

		expect(levels(await model(bytes), 8)).toEqual([1, 0, 1, 0, 1, 1, 0, 0])
		expect(odsContent(bytes).split(COLLAPSED_GROUP)).toHaveLength(2)
	})

	it("writes a group rows were inserted into below its header rows", async () => {
		const rows = `<table:table-row-group><table:table-header-rows>${row(1)}</table:table-header-rows>${row(2)}${row(3)}</table:table-row-group>${row(4)}`
		const { session, sheet } = await open({ body: table("S", rows, COLUMNS) })

		await run(session, insertRow(sheet, 2))

		const bytes = await saved(session)

		expect(levels(await model(bytes), 5)).toEqual([1, 1, 0, 1, 0])
		expect(headerRows(odsContent(bytes))).toContain("<text:p>1</text:p>")
	})

	it("groups and collapses columns, written as a table:table-column-group", async () => {
		const { session, sheet } = await open({ body: table("S", row(1) + row(2), COLUMNS) })

		await run(session, outline(sheet, "cols", { op: "group", spans: [{ start: 1, end: 2 }] }))

		const bytes = await saved(session)

		expect(odsContent(bytes)).toContain("<table:table-column-group")

		const back = await model(bytes)

		expect([0, 1, 2, 3].map(c => colLevel(back, c))).toEqual([0, 1, 1, 0])

		await run(session, outline(sheet, "cols", { op: "collapse", at: 1, level: 1 }))

		const collapsed = await saved(session)

		expect(odsContent(collapsed)).toContain('<table:table-column-group table:display="false">')
		expect(
			(await model(collapsed)).cols.some(range => range.first <= 1 && range.last >= 1 && (range.flags & ColFlag.HIDDEN) !== 0)
		).toBe(true)
	})
})
