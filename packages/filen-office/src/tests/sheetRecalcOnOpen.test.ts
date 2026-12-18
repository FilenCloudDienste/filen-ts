import { describe, expect, it, vi } from "vitest"
import { bytesSource } from "../core/opc/index"
import { openXlsxSession } from "../core/sheet/commands"
import { CellFlag, type SheetEvent } from "../core/sheet/protocol"
import type { SheetChangeSink } from "../core/sheet/registry"
import { RenderStyleTable } from "../core/sheet/session"
import { XlsxDocument } from "../core/xlsx/edit/document"
import { cellKeyOf } from "../core/xlsx/edit/history"
import { openXlsx } from "../core/xlsx/read/index"
import { IMMEDIATE, cells, firstTile, openFixture, savedBytes, tileTexts } from "./sheetSessionFixtures"
import { budget, cpuMs } from "./timing"
import { buildFixture, parts } from "./xlsxWriteFixtures"

async function opened(body: string, workbookTail = ""): Promise<XlsxDocument> {
	const result = await openXlsx(bytesSource(buildFixture({ sheets: [{ name: "Data", body }], workbookTail })))

	if (!result.ok) throw new Error(result.reason)

	await result.workbook.loadAll(0)

	return new XlsxDocument(result.workbook, new RenderStyleTable(), { kind: "xlsx" })
}

function texts(document: XlsxDocument, refs: readonly (readonly [number, number])[]): string[] {
	const sheet = document.activeSheet()

	return refs.map(([row, col]) => document.cellView(sheet, row, col).text)
}

const ROW = [0, 1, 2, 3].map(col => [0, col] as const)
const COLUMN = [0, 1].map(row => [row, 0] as const)

describe("results calculated again on open", () => {
	it("calculates a volatile formula and what reads it, keeping every other stored result", async () => {
		// The file's results are stale: C1 is 5, so OFFSET gives 5 and B1 10; D1's stale 99 reads nothing volatile.
		const document = await opened(
			'<sheetData><row r="1"><c r="A1"><f>OFFSET(C1,0,0)</f><v>0</v></c><c r="B1"><f>A1*2</f><v>0</v></c>' +
				'<c r="C1"><v>5</v></c><c r="D1"><f>C1+1</f><v>99</v></c></row></sheetData>'
		)

		expect(document.needsPreparing(false)).toBe(true)
		expect(texts(document, ROW)).toEqual(["0", "0", "5", "99"])

		document.buildEngine()
		expect(texts(document, ROW)).toEqual(["5", "10", "5", "99"])
		document.dropEngine()
	})

	// A volatile result that happens to equal the stored one (RANDBETWEEN drawing the cached number) is still one this
	// open calculated: another open calculates it again, so what the file stores is no result the session kept.
	it("marks a volatile result and what reads it as recalculated where they equal the stored results", async () => {
		const recalculated = (document: XlsxDocument, row: number, col: number): boolean =>
			document.shownResults.get(document.activeSheet())?.get(cellKeyOf(row, col))?.recalculated === true
		const document = await opened(
			'<sheetData><row r="1"><c r="A1"><f>OFFSET(C1,0,0)</f><v>5</v></c><c r="B1"><f>A1*2</f><v>10</v></c>' +
				'<c r="C1"><v>5</v></c><c r="D1"><f>C1+1</f><v>6</v></c></row></sheetData>'
		)

		document.buildEngine()
		expect(texts(document, ROW)).toEqual(["5", "10", "5", "6"])
		expect([recalculated(document, 0, 0), recalculated(document, 0, 1), recalculated(document, 0, 3)]).toEqual([true, true, false])
		document.dropEngine()

		// Under fullCalcOnLoad every formula is calculated, but a result the file holds is shown again only where it
		// is volatile or reads one (one entry per formula cell otherwise).
		const full = await opened(
			'<sheetData><row r="1"><c r="A1"><f>OFFSET(C1,0,0)</f><v>5</v></c><c r="B1"><f>A1*2</f><v>10</v></c>' +
				'<c r="C1"><v>5</v></c><c r="D1"><f>C1+1</f><v>6</v></c></row></sheetData>',
			'<calcPr calcId="0" fullCalcOnLoad="1"/>'
		)

		full.buildEngine()
		expect(texts(full, ROW)).toEqual(["5", "10", "5", "6"])
		expect([recalculated(full, 0, 0), recalculated(full, 0, 1), recalculated(full, 0, 3)]).toEqual([true, true, false])
		full.dropEngine()

		// RANDBETWEEN drawing the stored 37.
		const random = vi.spyOn(Math, "random").mockReturnValue(0.365)

		try {
			const drawn = await opened(
				'<sheetData><row r="1"><c r="A1"><f ca="1">RANDBETWEEN(1,100)</f><v>37</v></c><c r="B1"><f ca="1">A1*2</f><v>74</v></c></row></sheetData>'
			)

			drawn.buildEngine()
			expect(texts(drawn, ROW.slice(0, 2))).toEqual(["37", "74"])
			expect([recalculated(drawn, 0, 0), recalculated(drawn, 0, 1)]).toEqual([true, true])
			drawn.dropEngine()
		} finally {
			random.mockRestore()
		}
	})

	it("needs no engine to view a workbook whose results are all stored and none volatile", async () => {
		const document = await opened(
			'<sheetData><row r="1"><c r="A1"><f>C1+1</f><v>9</v></c><c r="B1" t="str"><f>"TODAY()"&amp;MYTODAY(1)</f><v>x</v></c><c r="C1"><v>5</v></c></row></sheetData>'
		)

		expect(document.needsPreparing(false)).toBe(false)
	})

	it("calculates every cell of a shared volatile formula", async () => {
		const document = await opened(
			'<sheetData><row r="1"><c r="A1"><f t="shared" ref="A1:A2" si="0">OFFSET(C1,0,0)</f><v>0</v></c><c r="C1"><v>5</v></c></row>' +
				'<row r="2"><c r="A2"><f t="shared" si="0"/><v>0</v></c><c r="C2"><v>6</v></c></row></sheetData>'
		)

		expect(document.needsPreparing(false)).toBe(true)
		document.buildEngine()
		expect(texts(document, COLUMN)).toEqual(["5", "6"])
		document.dropEngine()
	})

	it("calculates every formula under calcPr fullCalcOnLoad, a held one keeping its stored result", async () => {
		const body =
			'<sheetData><row r="1"><c r="A1"><f>C1*2</f><v>0</v></c><c r="B1"><f>GETPIVOTDATA(C1,C3)</f><v>7</v></c>' +
			'<c r="C1"><v>4</v></c><c r="D1"><f>A1+1</f><v>0</v></c></row></sheetData>'
		const stale = await opened(body)

		expect(stale.needsPreparing(false)).toBe(false)

		const document = await opened(body, '<calcPr calcId="0" fullCalcOnLoad="1"/>')

		expect(document.needsPreparing(false)).toBe(true)
		document.buildEngine()
		expect(texts(document, ROW)).toEqual(["8", "7", "4", "9"])
		document.dropEngine()
	})

	it("shows the same once the engine is built again", async () => {
		const document = await opened(
			'<sheetData><row r="1"><c r="A1"><f>OFFSET(C1,0,0)</f><v>0</v></c><c r="C1"><v>5</v></c></row></sheetData>'
		)

		document.buildEngine()
		expect(texts(document, [[0, 0]])).toEqual(["5"])
		document.dropEngine()
		document.buildEngine()
		expect(texts(document, [[0, 0]])).toEqual(["5"])
		document.dropEngine()
	})

	it("stays within budget over many volatile formulas", async () => {
		const rows = Array.from(
			{ length: 2000 },
			(_, row) =>
				`<row r="${String(row + 1)}"><c r="A${String(row + 1)}"><f>OFFSET(C${String(row + 1)},0,0)</f><v>0</v></c>` +
				`<c r="B${String(row + 1)}"><f>A${String(row + 1)}+1</f><v>0</v></c><c r="C${String(row + 1)}"><v>${String(row)}</v></c></row>`
		).join("")
		const document = await opened(`<sheetData>${rows}</sheetData>`)
		const start = cpuMs()

		document.buildEngine()

		const ms = cpuMs() - start

		expect(texts(document, [[1999, 1]])).toEqual(["2000"])
		expect(ms).toBeLessThan(budget(400))
		document.dropEngine()
	})
})

describe("results calculated on open while viewing", () => {
	const sink: SheetChangeSink = {
		content: () => undefined,
		look: () => undefined,
		moved: () => undefined,
		layout: () => undefined,
		sheets: () => undefined,
		select: () => undefined
	}
	const included = (spy: { mock: { calls: unknown[][] } }): readonly ReadonlySet<number>[] | undefined =>
		spy.mock.calls[0]?.[1] as readonly ReadonlySet<number>[] | undefined
	const workbook = async (sheets: { name: string; body: string }[], workbookTail = ""): Promise<XlsxDocument> => {
		const result = await openXlsx(bytesSource(buildFixture({ sheets, workbookTail })))

		if (!result.ok) throw new Error(result.reason)

		await result.workbook.loadAll(0)

		return new XlsxDocument(result.workbook, new RenderStyleTable(), { kind: "xlsx" })
	}
	// Values nothing reads: what the view's engine leaves out.
	const filler = `<row r="5">${"ABCDEFGHIJKLMNOP"
		.split("")
		.map((col, index) => `<c r="${col}5"><v>${String(index)}</v></c>`)
		.join("")}</row>`
	// A1 volatile (RANDBETWEEN drawing 37), B1 reads it, C1 reads B1 and D1 (stale: E1*10 is 30), F1 stale and read by
	// nothing recalculated, G1 without a stored result, H1 without one reading A1 and I1 (stale) reading H1.
	const body =
		'<sheetData><row r="1"><c r="A1"><f ca="1">RANDBETWEEN(1,100)</f><v>1</v></c><c r="B1"><f>A1*2</f><v>0</v></c>' +
		'<c r="C1"><f>B1+D1</f><v>0</v></c><c r="D1"><f>E1*10</f><v>0</v></c><c r="E1"><v>3</v></c>' +
		'<c r="F1"><f>E1+1</f><v>99</v></c><c r="G1"><f>E1*3</f></c><c r="H1"><f>A1+1</f></c>' +
		`<c r="I1"><f>H1*2</f><v>0</v></c></row>${filler}</sheetData>`
	const ROW9 = [0, 1, 2, 3, 4, 5, 6, 7, 8].map(col => [0, col] as const)

	it("shows what the whole workbook's engine would, building one of the cells involved alone and keeping none", async () => {
		const random = vi.spyOn(Math, "random").mockReturnValue(0.365)

		try {
			const full = await opened(body)

			full.buildEngine()

			const expected = texts(full, ROW9)

			full.dropEngine()
			expect(expected).toEqual(["37", "74", "104", "0", "3", "99", "9", "38", "76"])

			const document = await opened(body)
			const build = vi.spyOn(document, "buildEngine")

			expect(document.needsPreparing(false)).toBe(true)
			await document.prepare(sink, false)

			expect(texts(document, ROW9)).toEqual(expected)
			expect(document.engine).toBeNull()
			expect(document.needsPreparing(false)).toBe(false)
			expect(document.needsPreparing(true)).toBe(true)

			// A1, B1, C1, D1 (read by C1), E1 (read by D1 and G1), G1, H1, I1: not F1, nor the row nothing reads.
			const cells = [...(included(build)?.[0] ?? [])].sort((a, b) => a - b)

			expect(cells).toEqual([0, 1, 2, 3, 4, 6, 7, 8].map(col => cellKeyOf(0, col)))
		} finally {
			random.mockRestore()
		}
	})

	it("follows what reads a recalculated result through other sheets and defined names", async () => {
		const random = vi.spyOn(Math, "random").mockReturnValue(0.365)

		try {
			const sheets = [
				{
					name: "Data",
					body: `<sheetData><row r="1"><c r="A1"><f ca="1">RANDBETWEEN(1,100)</f><v>1</v></c></row>${filler}</sheetData>`
				},
				{
					name: "Report",
					body:
						'<sheetData><row r="1"><c r="A1"><f>Data!A1+1</f><v>0</v></c><c r="B1"><f>Drawn*2</f><v>0</v></c>' +
						`<c r="C1"><f>A1+B1</f><v>0</v></c></row>${filler}</sheetData>`
				}
			]
			const names = '<definedNames><definedName name="Drawn">Data!$A$1</definedName></definedNames>'
			const document = await workbook(sheets, names)
			const report = document.sheets()[1]?.id ?? 0

			await document.prepare(sink, false)

			expect(document.engine).toBeNull()
			expect([0, 1, 2].map(col => document.cellView(report, 0, col).text)).toEqual(["38", "74", "112"])
		} finally {
			random.mockRestore()
		}
	})

	it("builds the whole workbook's engine when what a formula reads is not known", async () => {
		const offset = await opened(
			`<sheetData><row r="1"><c r="A1"><f>OFFSET(C1,0,0)</f><v>0</v></c><c r="C1"><v>5</v></c></row>${filler}</sheetData>`
		)

		await offset.prepare(sink, false)
		expect(offset.engine).not.toBeNull()
		expect(texts(offset, [[0, 0]])).toEqual(["5"])
		offset.dropEngine()

		// A relative name reads cells by where it is read.
		const relative = await workbook(
			[
				{
					name: "Data",
					body: `<sheetData><row r="1"><c r="A1"><f>NOW()+Next</f><v>0</v></c><c r="B1"><v>5</v></c></row>${filler}</sheetData>`
				}
			],
			'<definedNames><definedName name="Next">Data!B1</definedName></definedNames>'
		)

		await relative.prepare(sink, false)
		expect(relative.engine).not.toBeNull()
		relative.dropEngine()
	})

	// Values nothing reads, ten a row from column K on, from `first` (1-based) on.
	const values = (first: number, count: number): string =>
		Array.from(
			{ length: count },
			(_, index) =>
				`<row r="${String(first + index)}">${"KLMNOPQRST"
					.split("")
					.map(col => `<c r="${col}${String(first + index)}"><v>1</v></c>`)
					.join("")}</row>`
		).join("")

	it("builds the whole workbook's engine when what it calculates is most of the workbook", async () => {
		const random = vi.spyOn(Math, "random").mockReturnValue(0.365)

		try {
			const document = await opened(body.replace(filler, ""))

			await document.prepare(sink, false)
			expect(document.engine).not.toBeNull()
			expect(texts(document, ROW9)).toEqual(["37", "74", "104", "0", "3", "99", "9", "38", "76"])
			document.dropEngine()
		} finally {
			random.mockRestore()
		}
	})

	it("builds the whole workbook's engine under calcPr fullCalcOnLoad", async () => {
		const document = await opened(body, '<calcPr calcId="0" fullCalcOnLoad="1"/>')

		await document.prepare(sink, false)
		expect(document.engine).not.toBeNull()
		document.dropEngine()
	})

	it("builds the whole workbook's engine when what reads a recalculated result is a chain too long to follow", async () => {
		// A1 volatile, each cell below reading the one above: `length` passes.
		const chain = (length: number): string =>
			'<row r="1"><c r="A1"><f ca="1">RANDBETWEEN(1,100)</f><v>0</v></c></row>' +
			Array.from(
				{ length: length - 1 },
				(_, index) => `<row r="${String(index + 2)}"><c r="A${String(index + 2)}"><f>A${String(index + 1)}+1</f><v>0</v></c></row>`
			).join("")
		const random = vi.spyOn(Math, "random").mockReturnValue(0.365)

		try {
			const short = await opened(`<sheetData>${chain(20)}${values(100, 20)}</sheetData>`)

			await short.prepare(sink, false)
			expect(short.engine).toBeNull()
			expect(texts(short, [[19, 0]])).toEqual(["56"])

			const long = await opened(`<sheetData>${chain(40)}${values(100, 20)}</sheetData>`)

			await long.prepare(sink, false)
			expect(long.engine).not.toBeNull()
			expect(texts(long, [[39, 0]])).toEqual(["76"])
			long.dropEngine()
		} finally {
			random.mockRestore()
		}
	})

	it("builds the whole workbook's engine once following what reads a recalculated result costs too much", async () => {
		// 200 volatile cells in B and D, 400 formulas reading C1:C200 between them (which nothing recalculated is in):
		// one pass tries 200 cells for each, far past the budget, while what is calculated is little of the workbook.
		const rows = (withReaders: boolean): string =>
			Array.from({ length: 400 }, (_, index) => {
				const row = String(index + 1)
				const volatile =
					index < 200 ? `<c r="B${row}"><f ca="1">RAND()</f><v>0</v></c><c r="D${row}"><f ca="1">RAND()</f><v>0</v></c>` : ""

				return `<row r="${row}">${volatile}${withReaders ? `<c r="E${row}"><f>SUM(C1:C200)</f><v>0</v></c>` : ""}</row>`
			}).join("")

		const within = await opened(`<sheetData>${rows(false)}${values(500, 120)}</sheetData>`)

		await within.prepare(sink, false)
		expect(within.engine).toBeNull()

		const over = await opened(`<sheetData>${rows(true)}${values(500, 120)}</sheetData>`)
		const build = vi.spyOn(over, "buildEngine")
		// Set lookups made before the whole engine is built.
		const lookups = async (): Promise<number> => {
			const has = vi.spyOn(Set.prototype, "has")

			try {
				await over.prepare(sink, false)

				const built = build.mock.invocationCallOrder[0] ?? 0

				return has.mock.invocationCallOrder.filter(order => order < built).length
			} finally {
				has.mockRestore()
			}
		}
		const before = await lookups()

		expect(over.engine).not.toBeNull()
		// It gives up within the budget (2,000 cells, 16,000 tests), not after the pass's 80,000 lookups.
		expect(before).toBeGreaterThan(0)
		expect(before).toBeLessThan(30_000)
		over.dropEngine()
	})

	it("builds the whole workbook's engine for editing", async () => {
		const document = await opened(body)

		await document.prepare(sink)
		expect(document.engine).not.toBeNull()
		document.dropEngine()
	})

	it("shows the results a session only viewing calculates on open, keeping no engine", async () => {
		const random = vi.spyOn(Math, "random").mockReturnValue(0.365)

		try {
			const events: SheetEvent[] = []
			const bytes = buildFixture({
				sheets: [
					{
						name: "Data",
						body:
							'<sheetData><row r="1"><c r="A1"><f ca="1">RANDBETWEEN(1,100)</f><v>1</v></c><c r="B1"><f>A1*2</f><v>0</v></c></row>' +
							`${filler}</sheetData>`
					}
				]
			})
			const result = await openXlsxSession(bytesSource(bytes), { kind: "xlsx", slicing: IMMEDIATE }, event => events.push(event))

			if (result.kind !== "opened") throw new Error(`expected an open, got ${result.kind}`)

			const { session } = result
			const sheet = result.info.sheets[0]?.id ?? 0

			try {
				// Calculated once the session has been quiet a moment: asked for less often than that.
				await vi.waitFor(
					async () => {
						const tile = tileTexts(await firstTile(session, sheet))

						expect([tile.get("0,0"), tile.get("0,1")]).toEqual(["37", "74"])
					},
					{ timeout: 5_000, interval: 500 }
				)
				expect(session.document.engine).toBeNull()
				expect(session.document.needsPreparing(false)).toBe(false)
				expect(events.some(event => event.type === "engine")).toBe(false)
			} finally {
				session.close()
			}
		} finally {
			random.mockRestore()
		}
	})
})

describe("legacy array formulas", () => {
	it("calculates one of a single cell as an array, its first value, and what reads it", async () => {
		const { session, info } = await openFixture({
			sheets: [
				{
					name: "One",
					body:
						'<sheetData><row r="1"><c r="A1"><v>1</v></c><c r="B1"><v>1</v></c><c r="C1"><f t="array" ref="C1">SUM(A1:A2*B1:B2)</f><v>19</v></c>' +
						'<c r="D1"><f>C1+1</f><v>20</v></c><c r="E1"><f t="array" ref="E1">A1:A2*10</f><v>10</v></c></row>' +
						'<row r="2"><c r="A2"><v>9</v></c><c r="B2"><v>2</v></c></row></sheetData>'
				}
			]
		})
		const one = info.sheets[0]?.id ?? 0
		const shown = async (): Promise<(string | undefined)[]> => {
			const tile = tileTexts(await firstTile(session, one))

			return [tile.get("0,2"), tile.get("0,3"), tile.get("0,4"), tile.get("1,4")]
		}

		const result = await session.command({ type: "cells.set", sheet: one, cells: cells([[0, 0, "3"]]) })

		expect(result.ok).toBe(true)
		expect(await shown()).toEqual(["21", "22", "30", undefined])

		const files = parts(await savedBytes(session))

		expect(files["xl/workbook.xml"] ?? "").not.toMatch(/fullCalcOnLoad="(?:1|true)"/)
		expect(files["xl/worksheets/sheet1.xml"] ?? "").toMatch(/<c r="C1"[^>]*><f t="array" ref="C1">SUM\(A1:A2\*B1:B2\)<\/f><v>21<\/v>/)
		session.close()
	})

	it("is not flagged as cached when it is calculated, of one cell or over a block", async () => {
		const document = await opened(
			'<sheetData><row r="1"><c r="A1"><v>2</v></c><c r="B1"><f t="array" ref="B1">SUM(A1:A2*2)</f><v>4</v></c>' +
				'<c r="C1"><f t="array" ref="C1:C2">A1:A2*2</f><v>4</v></c></row><row r="2"><c r="C2"><v>0</v></c></row></sheetData>'
		)
		const sheet = document.activeSheet()

		document.buildEngine()
		expect(document.cellView(sheet, 0, 1).flags & CellFlag.CACHED).toBe(0)
		expect(document.cellView(sheet, 0, 2).flags & CellFlag.CACHED).toBe(0)
		document.dropEngine()
	})
})
