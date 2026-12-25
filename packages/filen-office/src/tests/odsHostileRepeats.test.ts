import { describe, expect, it } from "vitest"
import { bytesSource } from "../core/opc/index"
import { openOds } from "../core/ods/open"
import type { SheetValidationRule } from "../core/sheet/dv/xlsx"
import { SHEET_MAX_ROWS, type SheetCommand } from "../core/sheet/protocol"
import type { SheetStore } from "../core/xlsx/model/store"
import { RowFlag } from "../core/xlsx/model/types"
import { inThreadSheetHost } from "../dom/sheet/host"
import { createGridAxis } from "../react/sheet/axis"
import { rowsOf } from "../core/ods/write/table"
import { odsBytes, odsContent, table } from "./odsFixtures"
import { IMMEDIATE } from "./sheetSessionFixtures"
import { budget, cpuMs } from "./timing"

// A few kilobytes of OpenDocument can repeat a row or a cell millions of times: what each copy costs is charged to
// the workbook's limits, the copies of one note or link share it, and past a limit the file is refused as too large.

const HIDDEN_SHEET_ROWS =
	'<table:table-row table:visibility="collapse" table:number-rows-repeated="1048576"><table:table-cell/></table:table-row>'

describe("an ODS file's repeats", () => {
	it("opens forty sheets that each hide their rows to the grid's end, holding each run as one entry", async () => {
		const content =
			'<table:table-row><table:table-cell office:value-type="float" office:value="1"><text:p>1</text:p></table:table-cell></table:table-row>'
		const sheets = Array.from({ length: 40 }, (_, k) => table(`S${k}`, content + HIDDEN_SHEET_ROWS)).join("")
		const started = cpuMs()
		const result = await openOds(bytesSource(odsBytes({ body: sheets })))

		if (!result.ok) throw new Error(`${result.reason}: ${result.message}`)

		expect(cpuMs() - started).toBeLessThan(budget(5_000))
		expect(result.workbook.sheets).toHaveLength(40)

		for (const entry of result.workbook.sheets) {
			const model = entry.model

			if (model === null) throw new Error("no model")

			let stored = 0

			for (const block of (model.store as SheetStore).blocks) stored += block.rowCount

			// The content row alone is in the store; the hidden rows are one run.
			expect(stored).toBe(1)
			expect(model.rowRuns).toEqual([{ first: 1, last: SHEET_MAX_ROWS - 1, flags: RowFlag.HIDDEN, heightPt: Number.NaN }])
		}
	}, 60_000)

	it("shows those rows hidden in the sheet's layout, to the grid's end", async () => {
		const host = inThreadSheetHost()
		const opened = await host.open(
			odsBytes({
				body: table(
					"S",
					`<table:table-row><table:table-cell office:value-type="float" office:value="1"><text:p>1</text:p></table:table-cell></table:table-row>${HIDDEN_SHEET_ROWS}`
				)
			}),
			{ kind: "ods", slicing: IMMEDIATE },
			() => undefined
		)

		if (opened.kind !== "opened") throw new Error(opened.kind)

		const layout = await opened.session.layout(opened.info.sheets[0]?.id ?? 0)
		const axis = createGridAxis(layout.rows, layout.rowCount, 1)

		expect(layout.rowCount).toBe(SHEET_MAX_ROWS)
		expect(layout.rows.indices.length).toBe(1)
		expect(axis.hidden(1)).toBe(true)
		expect(axis.hidden(SHEET_MAX_ROWS - 1)).toBe(true)
		expect(axis.lastShown).toBe(0)
		opened.session.close()
	}, 60_000)

	it("charges each run of rows to the workbook's cell limit, refusing past it", async () => {
		// Hidden and shown rows in turn: no two runs join.
		const rows =
			'<table:table-row table:visibility="collapse"><table:table-cell/></table:table-row><table:table-row table:style-name="ro2"><table:table-cell/></table:table-row>'.repeat(
				600
			)
		const bytes = odsBytes({
			automatic:
				'<style:style style:name="ro2" style:family="table-row"><style:table-row-properties style:row-height="1in"/></style:style>',
			body: table("S", rows)
		})

		expect((await openOds(bytesSource(bytes))).ok).toBe(true)
		expect(await openOds(bytesSource(bytes), { readLimits: { maxCells: 1_000 } })).toMatchObject({ ok: false, reason: "tooLarge" })
	}, 60_000)

	it("refuses more sheets than the limit", async () => {
		const body = Array.from({ length: 5_000 }, (_, k) => `<table:table table:name="S${k}"/>`).join("")

		expect(await openOds(bytesSource(odsBytes({ body })))).toMatchObject({ ok: false, reason: "tooLarge" })
	}, 60_000)

	it("shows one link over a block of repeated linked cells, with one relationship for its target", async () => {
		const host = inThreadSheetHost()
		const opened = await host.open(
			odsBytes({
				body: table(
					"S",
					'<table:table-row table:number-rows-repeated="300"><table:table-cell table:number-columns-repeated="16384" office:value-type="string"><text:p><text:a xlink:href="https://example.com/">x</text:a></text:p></table:table-cell></table:table-row>'
				)
			}),
			{ kind: "ods", slicing: IMMEDIATE },
			() => undefined
		)

		if (opened.kind !== "opened") throw new Error(opened.kind)

		const sheet = opened.info.sheets[0]?.id ?? 0

		expect(await opened.session.query("link.get", { sheet, row: 0, col: 0 })).toMatchObject({ url: "https://example.com/" })
		expect(await opened.session.query("link.get", { sheet, row: 0, col: 16_383 })).toMatchObject({ url: "https://example.com/" })
		opened.session.close()
	}, 60_000)

	it("refuses a repeated note whose copies pass the limit, quickly", async () => {
		const started = cpuMs()
		const result = await openOds(
			bytesSource(
				odsBytes({
					body: table(
						"S",
						'<table:table-row table:number-rows-repeated="60"><table:table-cell table:number-columns-repeated="16384" office:value-type="float" office:value="1"><office:annotation><dc:creator>x</dc:creator><text:p>note</text:p></office:annotation><text:p>1</text:p></table:table-cell></table:table-row>'
					)
				})
			)
		)

		expect(result).toMatchObject({ ok: false, reason: "tooLarge" })
		expect(cpuMs() - started).toBeLessThan(budget(5_000))
	}, 60_000)

	it("shows every copy of a repeated note", async () => {
		const host = inThreadSheetHost()
		const opened = await host.open(
			odsBytes({
				body: table(
					"S",
					'<table:table-row table:number-rows-repeated="3"><table:table-cell table:number-columns-repeated="2" office:value-type="float" office:value="1"><office:annotation><dc:creator>Ann</dc:creator><text:p>note</text:p></office:annotation><text:p>1</text:p></table:table-cell></table:table-row>'
				)
			}),
			{ kind: "ods", slicing: IMMEDIATE },
			() => undefined
		)

		if (opened.kind !== "opened") throw new Error(opened.kind)

		const sheet = opened.info.sheets[0]?.id ?? 0

		for (const [row, col] of [
			[0, 0],
			[2, 1]
		] as const)
			expect(await opened.session.query("note.get", { sheet, row, col })).toMatchObject({ text: "note", author: "Ann" })
		opened.session.close()
	}, 60_000)

	it("keeps a cell whose internal link is malformed, without that link", async () => {
		const result = await openOds(
			bytesSource(
				odsBytes({
					body: table(
						"S",
						'<table:table-row><table:table-cell office:value-type="string"><text:p><text:a xlink:href="#%E0%A4%A">x</text:a></text:p></table:table-cell><table:table-cell office:value-type="float" office:value="5"><text:p>5</text:p></table:table-cell></table:table-row>'
					)
				})
			)
		)

		expect(result.ok).toBe(true)
		if (result.ok) expect(result.issues.some(issue => issue.kind === "link")).toBe(true)
	}, 60_000)
})

// Rules and merges over whole columns change a million rows without cells: each stretch of them alike is one row
// element, or the file would hold more cells than a workbook opens with.
describe("an ODS save of rules and merges over formatted empty rows", () => {
	const LAST = SHEET_MAX_ROWS - 1
	const FORMAT =
		'<style:style style:name="s0" style:family="table-cell" style:parent-style-name="Default"><style:table-cell-properties fo:background-color="#ff0000"/></style:style>'
	const HEAD = Array.from(
		{ length: 5 },
		(_, row) =>
			`<table:table-row><table:table-cell office:value-type="float" office:value="${String(row)}"><text:p>${String(row)}</text:p></table:table-cell><table:table-cell table:style-name="s0" table:number-columns-repeated="16383"/></table:table-row>`
	).join("")
	const COLUMN = '<table:table-column table:number-columns-repeated="16384"/>'
	const FORMATTED_COLUMN = '<table:table-column table:default-cell-style-name="s0" table:number-columns-repeated="16384"/>'
	const empty = (attributes: string): string =>
		`<table:table-row table:number-rows-repeated="${String(SHEET_MAX_ROWS - 5)}"><table:table-cell${attributes} table:number-columns-repeated="16384"/></table:table-row>`
	const SHEETS = [
		["formatted rows", table("S", HEAD + empty(' table:style-name="s0"'), COLUMN)],
		["formatted columns", table("S", HEAD + empty(""), FORMATTED_COLUMN)],
		["formatted columns past the last row", table("S", HEAD, FORMATTED_COLUMN)]
	] as const
	const rule = (value2: string): SheetValidationRule => ({
		type: "whole",
		operator: "between",
		value1: "1",
		value2,
		allowBlank: true,
		inCellDropdown: true,
		showInputMessage: false,
		promptTitle: "",
		prompt: "",
		showErrorMessage: true,
		errorStyle: "stop",
		errorTitle: "",
		error: ""
	})
	const range = (startCol: number, startRow = 0, endRow = LAST, endCol = startCol) => ({ startRow, startCol, endRow, endCol })
	const set = (sheet: number, ranges: ReturnType<typeof range>[], value2: string | null): SheetCommand => ({
		type: "validation.set",
		sheet,
		ranges,
		rule: value2 === null ? null : rule(value2)
	})

	async function open(bytes: Uint8Array) {
		const opened = await inThreadSheetHost().open(bytes, { kind: "ods", slicing: IMMEDIATE }, () => undefined)

		if (opened.kind !== "opened") throw new Error(opened.kind === "failed" ? opened.message : opened.kind)

		await opened.session.intent()

		return { session: opened.session, sheet: opened.info.sheets[0]?.id ?? 0 }
	}

	// The sheet edited, saved and opened again with the default limits; its row elements few.
	async function edited(bytes: Uint8Array, edits: (sheet: number) => readonly SheetCommand[]) {
		const { session, sheet } = await open(bytes)

		for (const edit of edits(sheet)) expect(await session.command(edit)).toMatchObject({ ok: true })

		const saved = await session.save()

		session.close()

		if (!saved.ok) throw new Error(`${saved.reason}: ${saved.message}`)

		const content = odsContent(saved.bytes)

		expect(content.split("<table:table-row").length).toBeLessThan(20)
		expect([...content.matchAll(/<table:table-row\b[^>]*>/g)].reduce((rows, [tag]) => rows + rowsOf(tag), 0)).toBe(SHEET_MAX_ROWS)

		return { ...(await open(saved.bytes)), bytes: saved.bytes }
	}

	type Opened = Awaited<ReturnType<typeof edited>>

	const limits = async ({ session, sheet }: Opened, cells: readonly (readonly [number, number])[]) => {
		const out: (string | undefined)[] = []

		for (const [row, col] of cells) out.push((await session.query("validation.rule", { sheet, row, col }))?.value2)

		return out
	}
	const fills = async ({ session, sheet }: Opened) => {
		const out: unknown[] = []

		for (const [row, col] of [
			[2, 7],
			[600_000, 7],
			[LAST, 9]
		] as const)
			out.push((await session.query("cell", { sheet, row, col }))?.fill)

		return out
	}

	for (const [name, body] of SHEETS) {
		const source = odsBytes({ automatic: FORMAT, body })

		it(`sets a rule on a whole column over ${name}, and removes it again`, async () => {
			const before = await open(source)
			const ruled = await edited(source, sheet => [set(sheet, [range(7)], "100")])

			expect(
				await limits(ruled, [
					[0, 7],
					[5, 7],
					[LAST, 7],
					[LAST, 6],
					[LAST, 8]
				])
			).toEqual(["100", "100", "100", undefined, undefined])

			const plain = await edited(ruled.bytes, sheet => [set(sheet, [range(7)], null)])

			expect(
				await limits(plain, [
					[0, 7],
					[LAST, 7]
				])
			).toEqual([undefined, undefined])
			expect(await fills(ruled)).toEqual(await fills({ ...before, bytes: source }))
			expect(await fills(plain)).toEqual(await fills({ ...before, bytes: source }))
			before.session.close()
			ruled.session.close()
			plain.session.close()
		}, 60_000)

		it(`sets rules on parts of columns over ${name}`, async () => {
			const ruled = await edited(source, sheet => [
				set(sheet, [range(7, 100, 500_000)], "100"),
				set(sheet, [range(8, 1_000)], "200"),
				set(sheet, [range(7, 2_000, 3_000)], null)
			])

			expect(
				await limits(ruled, [
					[99, 7],
					[100, 7],
					[999, 8],
					[1_000, 8],
					[1_999, 7],
					[2_000, 7],
					[3_000, 7],
					[3_001, 7],
					[500_000, 7],
					[500_001, 7],
					[LAST, 8]
				])
			).toEqual([undefined, "100", undefined, "200", "100", undefined, undefined, "100", "100", undefined, "200"])
			ruled.session.close()
		}, 60_000)

		it(`merges two tall columns over ${name}, with a rule beside it`, async () => {
			const merged = await edited(source, sheet => [
				{ type: "merge.cells", sheet, ranges: [range(7, 0, 60_000, 8)], mode: "merge" },
				set(sheet, [range(9, 50)], "100")
			])

			expect([...(await merged.session.layout(merged.sheet)).merges]).toEqual([0, 7, 60_000, 8])
			expect(
				await limits(merged, [
					[49, 9],
					[50, 9],
					[LAST, 9]
				])
			).toEqual([undefined, "100", "100"])
			merged.session.close()
		}, 60_000)
	}
})
