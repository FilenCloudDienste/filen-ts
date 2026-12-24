import { beforeEach, describe, expect, it, vi } from "vitest"
import { unzipSync, zipSync } from "fflate"
import type { SheetRange, SheetSessionApi } from "../core/sheet/protocol"
import type { SheetPivotInfo, SheetPivotLayout } from "../core/xlsx/pivot/protocol"
import { decodeUtf8, encodeUtf8 } from "../core/xml/index"
import { odsBytes, table as odsTable } from "./odsFixtures"
import { settle } from "./sheetNotesFixtures"
import type { Fixture } from "./xlsxWriteFixtures"
import { cells, changeOf, openFixture, refusalOf, savedBytes, tileTexts } from "./sheetSessionFixtures"

// What a pivot table covers and reads: the cells beside its report filters stay the user's, the rows asked for stay its
// source's, its fields are found by name after the source's columns change, and the field list read after an edit takes
// what the edit read.

const reads = vi.hoisted(() => ({ count: 0 }))

vi.mock("../core/xlsx/pivot/open", async importOriginal => {
	const actual = await importOriginal<typeof import("../core/xlsx/pivot/open")>()

	return {
		...actual,
		readSource: (...args: Parameters<typeof actual.readSource>) => {
			reads.count++

			return actual.readSource(...args)
		}
	}
})

const PART = "xl/pivotTables/pivotTable1.xml"
const CACHE = "xl/pivotCache/pivotCacheDefinition1.xml"

function inline(ref: string, text: string): string {
	return `<c r="${ref}" t="inlineStr"><is><t>${text}</t></is></c>`
}

const ROWS: readonly (readonly [string, string, number, number])[] = [
	["East", "A", 10, 1],
	["West", "A", 20, 2],
	["East", "B", 5, 3],
	["West", "B", 7, 4]
]

const DATA: Fixture = {
	sheets: [
		{
			name: "Data",
			body:
				`<sheetData><row r="1">${inline("A1", "Region")}${inline("B1", "Product")}${inline("C1", "Sales")}${inline("D1", "Units")}</row>` +
				ROWS.map(([region, product, sales, units], index) => {
					const r = String(index + 2)

					return `<row r="${r}">${inline(`A${r}`, region)}${inline(`B${r}`, product)}<c r="C${r}"><v>${String(sales)}</v></c><c r="D${r}"><v>${String(units)}</v></c></row>`
				}).join("") +
				"</sheetData>"
		}
	]
}

// The same data at F1.
const DATA_AT_F: Fixture = {
	sheets: DATA.sheets.map(sheet => ({
		...sheet,
		body: (sheet.body ?? "").replace(/ r="([A-D])(?=\d)/g, (_, col: string) => ` r="${String.fromCharCode(col.charCodeAt(0) + 5)}`)
	}))
}

const SALES: SheetPivotLayout["values"] = [{ field: 2, fn: "sum" }]
const BY_REGION: SheetPivotLayout = { rows: [0], cols: [], filters: [], values: SALES, hidden: [] }
const PRODUCTS_FILTERED: SheetPivotLayout = { rows: [], cols: [1], filters: [0], values: SALES, hidden: [] }

interface Opened {
	readonly session: SheetSessionApi
	readonly sheet: number
	set(entries: Parameters<typeof cells>[0]): Promise<void>
	texts(...at: readonly (readonly [number, number])[]): Promise<(string | undefined)[]>
	info(): Promise<SheetPivotInfo>
	update(layout: SheetPivotLayout, source?: string): Promise<void>
	refresh(): Promise<void>
	saved(part: string): Promise<string>
}

// The data with a pivot table of `range` at F1 beside it (or at `target`).
async function open(options: {
	readonly fixture?: Fixture
	readonly range?: SheetRange
	readonly layout?: SheetPivotLayout
	readonly target?: { readonly row: number; readonly col: number }
}): Promise<Opened> {
	const { session, info } = await openFixture(options.fixture ?? DATA)
	const sheet = info.sheets[0]?.id ?? 0

	// The sheet read whole, as it is once shown.
	await session.layout(sheet)
	await settle()

	changeOf(
		await session.command({
			type: "pivot.create",
			sheet,
			range: options.range ?? { startRow: 0, startCol: 0, endRow: 4, endCol: 3 },
			target: { sheet, ...(options.target ?? { row: 0, col: 5 }) },
			layout: options.layout ?? BY_REGION
		})
	)

	return {
		session,
		sheet,
		set: async entries => {
			changeOf(await session.command({ type: "cells.set", sheet, cells: cells(entries) }))
		},
		texts: async (...at) => {
			const tile = (await session.tiles(sheet, Uint32Array.of(0, 0))).tiles[0]
			const shown = tile === undefined ? new Map<string, string>() : tileTexts(tile)

			return at.map(([row, col]) => shown.get(`${String(row)},${String(col)}`))
		},
		info: async () => {
			const read = await session.query("pivot.get", { sheet, part: PART })

			if (read === null) throw new Error("no pivot table")

			return read
		},
		update: async (layout, source) => {
			changeOf(await session.command({ type: "pivot.update", sheet, part: PART, layout, ...(source !== undefined && { source }) }))
		},
		refresh: async () => {
			changeOf(await session.command({ type: "pivot.refresh", sheet, part: PART }))
		},
		saved: async part => decodeUtf8(unzipSync(await savedBytes(session))[part] ?? new Uint8Array(0))
	}
}

const sourceRef = (cache: string): string | undefined => /<worksheetSource ref="([^"]*)"/.exec(cache)?.[1]

describe("the cells a pivot table covers", () => {
	// The table's body at F3:I5 under its one filter at F1:G1.
	const BESIDE = [
		[0, 7],
		[0, 8],
		[1, 5],
		[1, 6]
	] as const

	it("keeps what is beside its report filters and in the row under them", async () => {
		const pivot = await open({ layout: PRODUCTS_FILTERED })

		await pivot.set([
			[0, 7, "=1+41"],
			[0, 8, "NOTE"],
			[1, 5, "under"],
			[1, 6, "title"]
		])

		const kept = ["42", "NOTE", "under", "title"]

		await pivot.refresh()
		expect(await pivot.texts(...BESIDE)).toEqual(kept)
		await pivot.update({ ...PRODUCTS_FILTERED, hidden: [{ field: 0, keys: ["swest"] }] })
		expect(await pivot.texts(...BESIDE)).toEqual(kept)
		expect(await pivot.texts([0, 5], [0, 6], [4, 8])).toEqual(["Region", "East", "15"])
		pivot.session.close()
	})

	it("is refreshed beside merged cells, and made where its filters leave what is there alone", async () => {
		const pivot = await open({ layout: PRODUCTS_FILTERED })

		changeOf(
			await pivot.session.command({
				type: "merge.cells",
				sheet: pivot.sheet,
				ranges: [{ startRow: 0, startCol: 7, endRow: 0, endCol: 8 }],
				mode: "merge"
			})
		)
		await pivot.refresh()
		await pivot.set([[7, 7, "beside"]])
		changeOf(
			await pivot.session.command({
				type: "pivot.create",
				sheet: pivot.sheet,
				range: { startRow: 0, startCol: 0, endRow: 4, endCol: 3 },
				target: { sheet: pivot.sheet, row: 9, col: 5 },
				layout: PRODUCTS_FILTERED
			})
		)
		expect(await pivot.texts([7, 5], [7, 7])).toEqual(["Region", "beside"])
		pivot.session.close()
	})

	it("keeps what is between report filters side by side", async () => {
		const made = await open({ layout: PRODUCTS_FILTERED })
		const files: Record<string, Uint8Array> = unzipSync(await savedBytes(made.session))

		made.session.close()

		const part = decodeUtf8(files[PART] ?? new Uint8Array(0))

		expect(part).toContain('colPageCount="1"')
		files[PART] = encodeUtf8(part.replace('colPageCount="1"', 'colPageCount="2"'))

		const { session, info } = await openFixture(zipSync(files))
		const sheet = info.sheets[0]?.id ?? 0

		changeOf(
			await session.command({
				type: "cells.set",
				sheet,
				cells: cells([
					[0, 7, "between"],
					[0, 8, "Product"],
					[0, 10, "after"]
				])
			})
		)
		changeOf(await session.command({ type: "pivot.refresh", sheet, part: PART }))

		const tile = (await session.tiles(sheet, Uint32Array.of(0, 0))).tiles[0]
		const shown = tile === undefined ? new Map<string, string>() : tileTexts(tile)

		expect(["0,5", "0,7", "0,8", "0,10"].map(at => shown.get(at))).toEqual(["Region", "between", undefined, "after"])
		session.close()
	})

	it("clears the filters it loses, and does not cover what is there with those it gains", async () => {
		const pivot = await open({ layout: PRODUCTS_FILTERED })

		await pivot.update({ ...PRODUCTS_FILTERED, filters: [] })
		expect(await pivot.texts([0, 5], [0, 6], [2, 5])).toEqual([undefined, undefined, "Sum of Sales"])

		await pivot.set([[0, 6, "MINE"]])
		expect(
			refusalOf(await pivot.session.command({ type: "pivot.update", sheet: pivot.sheet, part: PART, layout: PRODUCTS_FILTERED }))
		).toBe("pivotOverlap")
		expect(await pivot.texts([0, 6])).toEqual(["MINE"])

		// A second filter lowers the body over what was under the first.
		await pivot.set([[0, 6, ""]])
		await pivot.update(PRODUCTS_FILTERED)
		await pivot.set([[1, 5, "under"]])
		expect(
			refusalOf(
				await pivot.session.command({
					type: "pivot.update",
					sheet: pivot.sheet,
					part: PART,
					layout: { ...PRODUCTS_FILTERED, filters: [0, 3] }
				})
			)
		).toBe("pivotOverlap")
		pivot.session.close()
	})
})

describe("a pivot table's source reference", () => {
	const ADDED = [
		[5, 0, "North"],
		[5, 1, "A"],
		[5, 2, "1000"],
		[5, 3, "5"]
	] as const

	it("keeps the rows asked for: those added below the data later are read", async () => {
		const pivot = await open({ range: { startRow: 0, startCol: 0, endRow: 1_048_575, endCol: 3 } })

		expect(sourceRef(await pivot.saved(CACHE))).toBe("A1:D1048576")
		expect((await pivot.info()).source).toBe("Data!$A$1:$D$1048576")
		await pivot.set([...ADDED])
		await pivot.refresh()
		expect(await pivot.texts([4, 5], [4, 6])).toEqual(["Grand Total", "1042"])

		// Laid out again, and read from another range with rows to spare.
		await pivot.update({ ...BY_REGION, compact: false })
		expect(sourceRef(await pivot.saved(CACHE))).toBe("A1:D1048576")
		await pivot.update(BY_REGION, "Data!A1:D500")
		expect(sourceRef(await pivot.saved(CACHE))).toBe("A1:D500")
		pivot.session.close()
	})

	it("ends at its columns' last values, however far down the table beside it or another cell reaches", async () => {
		const TALL: SheetPivotLayout = { ...BY_REGION, rows: [0, 1, 2, 3] }
		const blanks = async (pivot: Opened): Promise<number> => {
			const tile = (await pivot.session.tiles(pivot.sheet, Uint32Array.of(0, 0))).tiles[0]

			return [
				...(tile === undefined ? [] : tileTexts(tile).values()),
				...(await pivot.info()).fields.flatMap(field => field.items.map(item => item.label))
			].filter(text => text === "(blank)").length
		}

		for (const endRow of [1_048_575, 499]) {
			const pivot = await open({ range: { startRow: 0, startCol: 0, endRow, endCol: 3 }, layout: TALL })

			await pivot.refresh()
			expect(await blanks(pivot)).toBe(0)
			await pivot.update({ ...TALL, compact: false })
			expect(await blanks(pivot)).toBe(0)
			// Past the rows asked for, and a cell of its own columns that shows nothing.
			await pivot.set([
				[299, 9, "note"],
				[599, 9, "note"],
				[99, 0, '=""']
			])
			await pivot.refresh()
			expect(await blanks(pivot)).toBe(0)
			pivot.session.close()
		}
	})

	it("keeps only the columns that have names, so a table beside whole rows is not read", async () => {
		const pivot = await open({ range: { startRow: 0, startCol: 0, endRow: 499, endCol: 16_383 } })

		expect(sourceRef(await pivot.saved(CACHE))).toBe("A1:D500")
		await pivot.refresh()
		pivot.session.close()
	})

	it("ends at the data for a table placed below it, which would read itself", async () => {
		const pivot = await open({ range: { startRow: 0, startCol: 0, endRow: 499, endCol: 3 }, target: { row: 19, col: 0 } })

		expect(sourceRef(await pivot.saved(CACHE))).toBe("A1:D5")
		await pivot.refresh()
		expect(await pivot.texts([20, 0], [21, 0], [22, 0], [22, 1])).toEqual(["East", "West", "Grand Total", "42"])
		pivot.session.close()
	})

	it("ends at the data once a refresh widens the table into the rows to spare", async () => {
		// Left of its source and below the data, at B10:E14.
		const pivot = await open({
			fixture: DATA_AT_F,
			range: { startRow: 0, startCol: 5, endRow: 1_048_575, endCol: 8 },
			target: { row: 9, col: 1 },
			layout: { ...BY_REGION, cols: [1] }
		})

		expect(sourceRef(await pivot.saved(CACHE))).toBe("F1:I1048576")
		await pivot.set([
			[5, 5, "North"],
			[5, 6, "C"],
			[5, 7, "7"],
			[5, 8, "5"]
		])

		for (let k = 0; k < 3; k++) {
			await pivot.refresh()
			expect(await pivot.texts([10, 4], [10, 5], [14, 1], [14, 5])).toEqual(["C", "Grand Total", "Grand Total", "49"])
			expect((await pivot.info()).source).toBe("Data!$F$1:$I$6")
		}

		// Undone to before it grew, its source has the rows to spare again.
		for (let k = 0; k < 3; k++) await pivot.session.undo()

		expect(sourceRef(await pivot.saved(CACHE))).toBe("F1:I1048576")
		await pivot.session.redo()
		expect(sourceRef(await pivot.saved(CACHE))).toBe("F1:I6")
		pivot.session.close()
	})
})

it("lets cells below a source with rows to spare shift, those among its records not", async () => {
	const pivot = await open({ range: { startRow: 0, startCol: 0, endRow: 1_048_575, endCol: 3 } })
	const { session, sheet } = pivot
	const shift = (at: number, col: number, axis: "rows" | "cols", edit: "insert" | "delete"): ReturnType<typeof session.command> =>
		session.command({ type: "cells.shift", sheet, range: { startRow: at, startCol: col, endRow: at, endCol: col }, axis, edit })

	await pivot.set([[30, 4, "note"]])

	for (const axis of ["rows", "cols"] as const) for (const edit of ["insert", "delete"] as const) changeOf(await shift(20, 3, axis, edit))

	expect(sourceRef(await pivot.saved(CACHE))).toBe("A1:D1048576")
	expect(refusalOf(await shift(4, 3, "rows", "insert"))).toBe("pivot")
	await pivot.set([[40, 0, "record"]])
	expect(refusalOf(await shift(20, 3, "rows", "insert"))).toBe("pivot")
	session.close()
})

describe("a pivot table's fields after its source's columns change", () => {
	const areas = (info: SheetPivotInfo): unknown => {
		const name = (field: number): string | undefined => info.fields[field]?.name

		return {
			rows: info.layout.rows.map(name),
			values: info.layout.values.map(value => name(value.field)),
			refusal: info.rewriteRefusal
		}
	}
	const totals = [
		[1, 6],
		[2, 6],
		[3, 6]
	] as const
	const insert = async (pivot: Opened, type: "axis.insert" | "axis.delete", at: number): Promise<void> => {
		const move = { sheet: pivot.sheet, axis: "cols", at, count: 1 } as const

		changeOf(await pivot.session.command(type === "axis.insert" ? { type, ...move } : { type, ...move }))
	}
	// The totals, the table moved by `by` columns with those its source gained or lost.
	const shown = (pivot: Opened, by: number): Promise<(string | undefined)[]> =>
		pivot.texts(...totals.map(([row, col]) => [row, col + by] as const))

	it("are those of the same names, a column inserted or deleted before them", async () => {
		const pivot = await open({})

		await insert(pivot, "axis.insert", 1)
		await pivot.set([[0, 1, "Year"]])

		const inserted = await pivot.info()

		expect(areas(inserted)).toEqual({ rows: ["Region"], values: ["Sales"], refusal: null })
		await pivot.update({ ...inserted.layout, compact: false })
		expect(await shown(pivot, 1)).toEqual(["15", "27", "42"])
		expect(await pivot.saved(PART)).toContain('<dataField name="Sum of Sales" fld="3"')

		await insert(pivot, "axis.delete", 1)
		await insert(pivot, "axis.delete", 1)

		const deleted = await pivot.info()

		expect(areas(deleted)).toEqual({ rows: ["Region"], values: ["Sales"], refusal: null })
		await pivot.update(deleted.layout)
		expect(await shown(pivot, -1)).toEqual(["15", "27", "42"])
		pivot.session.close()
	})

	it("are found from the field list's own when another source is typed", async () => {
		const pivot = await open({})

		await insert(pivot, "axis.insert", 1)
		await pivot.set([[0, 1, "Year"]])
		await pivot.update((await pivot.info()).layout, "Data!A1:E4")
		expect(await shown(pivot, 1)).toEqual(["15", "20", "35"])
		pivot.session.close()
	})

	it("lose the one deleted, and keep one renamed in its place", async () => {
		const pivot = await open({})

		await pivot.set([[0, 2, "Revenue"]])
		expect(areas(await pivot.info())).toEqual({ rows: ["Region"], values: ["Revenue"], refusal: null })
		await pivot.update((await pivot.info()).layout)
		expect(await shown(pivot, 0)).toEqual(["15", "27", "42"])

		await insert(pivot, "axis.delete", 2)
		expect(areas(await pivot.info())).toEqual({ rows: ["Region"], values: [], refusal: null })
		pivot.session.close()
	})

	it("follow their names when two columns change places", async () => {
		const pivot = await open({})

		await pivot.set([
			[0, 2, "Units"],
			[0, 3, "Sales"]
		])
		expect(areas(await pivot.info())).toEqual({ rows: ["Region"], values: ["Sales"], refusal: null })
		await pivot.update((await pivot.info()).layout)
		expect(await shown(pivot, 0)).toEqual(["4", "6", "10"])
		pivot.session.close()
	})
})

describe("the field list read after an edit", () => {
	beforeEach(() => {
		reads.count = 0
	})

	const regions = async (pivot: Opened): Promise<(string | undefined)[]> =>
		(await pivot.info()).fields[0]?.items.map(item => item.label) ?? []

	it("takes the source the edit read", async () => {
		const pivot = await open({})

		expect(reads.count).toBe(1)
		expect(await regions(pivot)).toEqual(["East", "West"])
		expect(reads.count).toBe(1)

		await pivot.update({ ...BY_REGION, rows: [1] })
		expect((await pivot.info()).layout.rows).toEqual([1])
		await pivot.refresh()
		expect(await regions(pivot)).toEqual(["East", "West"])
		expect(reads.count).toBe(3)
		pivot.session.close()
	})

	it("reads the source again after another edit, an undo, a redo and a rollback", async () => {
		const pivot = await open({})
		const { session } = pivot

		await pivot.update({ ...BY_REGION, rows: [1] })
		await pivot.set([[1, 0, "North"]])
		expect(await regions(pivot)).toEqual(["East", "North", "West"])

		// Undone to the update's own state, and past it.
		await session.undo()
		expect(await regions(pivot)).toEqual(["East", "West"])
		await session.undo()
		expect((await pivot.info()).layout.rows).toEqual([0])
		await session.redo()
		await session.redo()
		expect(await regions(pivot)).toEqual(["East", "North", "West"])

		await session.group("begin")
		await pivot.set([[2, 0, "South"]])
		await pivot.refresh()
		await session.group("rollback")
		expect(await regions(pivot)).toEqual(["East", "North", "West"])
		pivot.session.close()
	})

	it("reads the source again when it holds formulas", async () => {
		const pivot = await open({})

		await pivot.set([[4, 3, '=GETPIVOTDATA("Sum of Sales",$F$1)']])
		await pivot.set([[1, 2, "11"]])
		await pivot.refresh()
		expect((await pivot.info()).fields[3]?.items.map(item => item.label)).toEqual(["1", "2", "3", "43"])
		pivot.session.close()
	})
})

it("refuses a pivot table in an OpenDocument file", async () => {
	const row = (...texts: string[]): string =>
		`<table:table-row>${texts.map(text => `<table:table-cell office:value-type="string"><text:p>${text}</text:p></table:table-cell>`).join("")}</table:table-row>`
	const { session, info } = await openFixture(odsBytes({ body: odsTable("One", row("Region", "Kind") + row("East", "A")) }), {
		kind: "ods"
	})
	const sheet = info.sheets[0]?.id ?? 0

	for (const target of [null, { sheet, row: 0, col: 4 }]) {
		const result = await session.command({
			type: "pivot.create",
			sheet,
			range: { startRow: 0, startCol: 0, endRow: 1, endCol: 1 },
			target
		})

		expect(result).toMatchObject({ ok: false, refusal: { reason: "unsupported", detail: "pivotTables" }, state: { canUndo: false } })
	}

	session.close()
})
