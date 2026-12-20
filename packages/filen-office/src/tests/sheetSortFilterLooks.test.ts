import { describe, expect, it } from "vitest"
import { readAutoFilter, criteriaMarkup, sortStateMarkup } from "../core/sheet/filter/autoFilter"
import { FilterTest, NO_ICON, filterIcon, type FilterCell } from "../core/sheet/filter/criteria"
import { entryCount } from "../core/sheet/axisRuns"
import { AxisFlag, type SheetCommandResult, type SheetLayout, type SheetOpened, type SheetTile } from "../core/sheet/protocol"
import {
	SortType,
	fillMatchValue,
	sortByProblem,
	sortOrder,
	sortPasses,
	sortValueScratch,
	SortListRanks,
	textSortKey
} from "../core/sheet/sort/order"
import { inThreadSheetHost } from "../dom/sheet/host"
import { IMMEDIATE, savedBytes, tileTexts } from "./sheetSessionFixtures"
import { STYLES, buildFixture, parts, type Fixture } from "./xlsxWriteFixtures"

// Sorting and filtering on what cells show besides their values: a fill or font colour (conditional formats applied),
// a conditional format's icon, and a custom list's order; the sort state and filter markup Excel reads back.

async function open(fixture: Fixture | Uint8Array): Promise<SheetOpened> {
	const bytes = fixture instanceof Uint8Array ? fixture : buildFixture(fixture)
	const result = await inThreadSheetHost().open(bytes.slice(), { kind: "xlsx", slicing: IMMEDIATE }, () => undefined)

	if (result.kind !== "opened") throw new Error(`expected an open, got ${result.kind}`)

	await result.session.intent()

	return result
}

function ok(result: SheetCommandResult): void {
	if (!result.ok) throw new Error(`refused: ${result.refusal.reason} (${result.refusal.detail ?? ""})`)
}

async function column(opened: SheetOpened, col: number, from: number, to: number): Promise<string[]> {
	const { tiles } = await opened.session.tiles(opened.info.sheets[0]!.id, Uint32Array.of(0, 0))
	const cells = tileTexts(tiles[0] as SheetTile)
	const out: string[] = []

	for (let row = from; row <= to; row++) out.push(cells.get(`${row},${col}`) ?? "")

	return out
}

function hiddenRows(layout: SheetLayout): number[] {
	const out: number[] = []

	layout.rows.indices.forEach((row, k) => {
		if (((layout.rows.flags[k] ?? 0) & AxisFlag.HIDDEN) !== 0) for (let n = 0; n < entryCount(layout.rows, k); n++) out.push(row + n)
	})

	return out
}

const inline = (ref: string, text: string, style = ""): string => `<c r="${ref}"${style} t="inlineStr"><is><t>${text}</t></is></c>`
const num = (ref: string, value: number, style = ""): string => `<c r="${ref}"${style}><v>${String(value)}</v></c>`
const rows = (cells: readonly string[][]): string =>
	`<sheetData>${cells.map((row, r) => `<row r="${String(r + 1)}">${row.join("")}</row>`).join("")}</sheetData>`

// Yellow fill (xf 2), red font (xf 3); dxf 0 a red fill, dxf 1 a blue font.
const LOOK_STYLES =
	'<fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><color rgb="FFFF0000"/><sz val="11"/><name val="Calibri"/></font></fonts>' +
	'<fills count="3"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill><fill><patternFill patternType="solid"><fgColor rgb="FFFFFF00"/></patternFill></fill></fills>' +
	'<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>' +
	'<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>' +
	'<cellXfs count="4"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/><xf numFmtId="14" fontId="0" fillId="0" borderId="0" xfId="0"/><xf numFmtId="0" fontId="0" fillId="2" borderId="0" xfId="0" applyFill="1"/><xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1"/></cellXfs>' +
	'<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>' +
	'<dxfs count="2"><dxf><fill><patternFill><bgColor rgb="FFFF0000"/></patternFill></fill></dxf><dxf><font><color rgb="FF0000FF"/></font></dxf></dxfs>'

const ARROWS =
	'<conditionalFormatting sqref="A2:A5"><cfRule type="iconSet" priority="1"><iconSet iconSet="3Arrows"><cfvo type="percent" val="0"/><cfvo type="percent" val="33"/><cfvo type="percent" val="67"/></iconSet></cfRule></conditionalFormatting>'

describe("sort keys beyond the values", () => {
	it("puts the matching items first (last when descending), the rest in their order", () => {
		const matches = [false, true, false, true]
		const scratch = sortValueScratch()
		const order = (descending: boolean): number[] => [
			...sortOrder(4, sortPasses([{ index: 0, descending, by: { kind: "cellColor", color: 1 } }]), (_, item) =>
				fillMatchValue(scratch, matches[item] === true)
			)
		]

		expect(order(false)).toEqual([1, 3, 0, 2])
		expect(order(true)).toEqual([0, 2, 1, 3])
	})

	it("orders a custom list's values by the list, any case, the rest after them by value and blanks last", () => {
		const values = ["", "zed", "high", "LOW", "apple", "Medium"]
		const order = (descending: boolean): string[] => {
			const keys = [{ index: 0, descending, by: { kind: "list", items: ["Low", "Medium", "High"] } }] as const
			const passes = sortPasses(keys)
			const ranks = new SortListRanks(keys[0].by.items, descending)
			const scratch = sortValueScratch()

			return [
				...sortOrder(values.length, passes, (p, item) => {
					const text = values[item] ?? ""
					const type = text === "" ? SortType.BLANK : SortType.TEXT

					if (passes[p]?.read === "list") return ranks.fill(scratch, type, text)

					return { type, number: 0, key: textSortKey(text, false) }
				})
			].map(index => values[index] ?? "")
		}

		expect(order(false)).toEqual(["LOW", "Medium", "high", "apple", "zed", ""])
		expect(order(true)).toEqual(["high", "Medium", "LOW", "zed", "apple", ""])
	})
})

describe("sort.apply by colour, icon and custom list", () => {
	const COLOURED: Fixture = {
		sheets: [
			{
				name: "Data",
				body:
					rows([
						[inline("A1", "Item")],
						[num("A2", 1)],
						[num("A3", 2, ' s="2"')],
						[num("A4", 3, ' s="3"')],
						[num("A5", 4, ' s="2"')]
					]) + '<autoFilter ref="A1:A5"/>'
			}
		],
		styles: LOOK_STYLES
	}
	const range = { startRow: 0, startCol: 0, endRow: 4, endCol: 0 }

	it("sorts a fill colour on top or at the bottom, and writes the sort condition Excel reads", async () => {
		const opened = await open(COLOURED)
		const sheet = opened.info.sheets[0]!.id

		ok(
			await opened.session.command({
				type: "sort.apply",
				sheet,
				range,
				orientation: "rows",
				header: true,
				caseSensitive: false,
				keys: [{ index: 0, descending: false, by: { kind: "cellColor", color: 0xffff00 } }]
			})
		)
		expect(await column(opened, 0, 1, 4)).toEqual(["2", "4", "1", "3"])
		expect(parts(await savedBytes(opened.session))["xl/worksheets/sheet1.xml"]).toMatch(
			/<sortCondition sortBy="cellColor" dxfId="\d+" ref="A2:A5"\/>/
		)

		ok(await opened.session.undo())
		ok(
			await opened.session.command({
				type: "sort.apply",
				sheet,
				range,
				orientation: "rows",
				header: true,
				caseSensitive: false,
				keys: [{ index: 0, descending: true, by: { kind: "fontColor", color: 0xff0000 } }]
			})
		)
		expect(await column(opened, 0, 1, 4)).toEqual(["1", "2", "4", "3"])
		opened.session.close()
	})

	it("sorts by the colour and the icon conditional formatting shows", async () => {
		const opened = await open({
			sheets: [
				{
					name: "Data",
					body:
						rows([
							[inline("A1", "N"), inline("B1", "M")],
							[num("A2", 1), num("B2", 7)],
							[num("A3", 5), num("B3", 2)],
							[num("A4", 9), num("B4", 8)],
							[num("A5", 3), num("B5", 1)]
						]) +
						ARROWS +
						'<conditionalFormatting sqref="B2:B5"><cfRule type="cellIs" dxfId="0" priority="2" operator="greaterThan"><formula>5</formula></cfRule></conditionalFormatting>'
				}
			],
			styles: LOOK_STYLES
		})
		const sheet = opened.info.sheets[0]!.id
		const sort = async (
			key: number,
			by: { kind: "icon"; iconSet: string; iconId: number } | { kind: "cellColor"; color: number }
		): Promise<void> => {
			ok(
				await opened.session.command({
					type: "sort.apply",
					sheet,
					range: { startRow: 0, startCol: 0, endRow: 4, endCol: 1 },
					orientation: "rows",
					header: true,
					caseSensitive: false,
					keys: [{ index: key, descending: false, by }]
				})
			)
		}

		// 1 and 3 show the down arrow, 5 the side one, 9 the up one.
		await sort(0, { kind: "icon", iconSet: "3Arrows", iconId: 2 })
		expect(await column(opened, 0, 1, 4)).toEqual(["9", "1", "5", "3"])
		ok(await opened.session.undo())

		await sort(1, { kind: "cellColor", color: 0xff0000 })
		expect(await column(opened, 1, 1, 4)).toEqual(["7", "8", "2", "1"])

		const looks = await opened.session.query("sort.looks", {
			sheet,
			range: { startRow: 0, startCol: 0, endRow: 4, endCol: 1 },
			orientation: "rows",
			header: true,
			key: 0
		})

		// In the order met: the sort by column B left 1, 9, 5, 3 in column A.
		expect(looks.icons).toEqual([
			{ iconSet: "3Arrows", iconId: 0 },
			{ iconSet: "3Arrows", iconId: 2 },
			{ iconSet: "3Arrows", iconId: 1 }
		])
		expect(
			(
				await opened.session.query("sort.looks", {
					sheet,
					range: { startRow: 0, startCol: 0, endRow: 4, endCol: 1 },
					orientation: "rows",
					header: true,
					key: 1
				})
			).fills
		).toEqual([0xff0000, null])
		opened.session.close()
	})

	it("sorts by a custom list and writes it as the sort condition's customList", async () => {
		const opened = await open({
			sheets: [
				{
					name: "Data",
					body:
						rows([
							[inline("A1", "Level")],
							[inline("A2", "High")],
							[inline("A3", "other")],
							[inline("A4", "low")],
							[inline("A5", "Medium")]
						]) + '<autoFilter ref="A1:A5"/>'
				}
			],
			styles: STYLES
		})

		ok(
			await opened.session.command({
				type: "sort.apply",
				sheet: opened.info.sheets[0]!.id,
				range,
				orientation: "rows",
				header: true,
				caseSensitive: false,
				keys: [{ index: 0, descending: false, by: { kind: "list", items: ["Low", "Medium", "High"] } }]
			})
		)
		expect(await column(opened, 0, 1, 4)).toEqual(["low", "Medium", "High", "other"])
		expect(parts(await savedBytes(opened.session))["xl/worksheets/sheet1.xml"]).toContain(
			'<sortCondition customList="Low,Medium,High" ref="A2:A5"/>'
		)
		opened.session.close()
	})

	it("applies a filter's sort state again on Reapply: a custom list, a colour from its dxf, over the rows shown", async () => {
		const reapplied = async (sortState: string, filterColumn = ""): Promise<{ values: string[]; hidden: number[] }> => {
			const opened = await open({
				sheets: [
					{
						name: "Data",
						body:
							rows([
								[inline("A1", "Level"), inline("B1", "N")],
								[inline("A2", "High"), num("B2", 1)],
								[inline("A3", "other"), num("B3", 2, ' s="2"')],
								[inline("A4", "low"), num("B4", 3)],
								[inline("A5", "Medium"), num("B5", 4, ' s="2"')]
							]) + `<autoFilter ref="A1:B5">${filterColumn}${sortState}</autoFilter>`
					}
				],
				styles: LOOK_STYLES.replace('<dxfs count="2">', '<dxfs count="3">').replace(
					"</dxfs>",
					'<dxf><fill><patternFill><bgColor rgb="FFFFFF00"/></patternFill></fill></dxf></dxfs>'
				)
			})
			const sheet = opened.info.sheets[0]!.id

			ok(await opened.session.command({ type: "filter.reapply", sheet, row: 0, col: 0 }))

			const out = { values: await column(opened, 0, 1, 4), hidden: hiddenRows(await opened.session.layout(sheet)) }

			ok(await opened.session.undo())
			expect(await column(opened, 0, 1, 4)).toEqual(["High", "other", "low", "Medium"])
			opened.session.close()

			return out
		}

		expect(await reapplied('<sortState ref="A2:B5"><sortCondition customList="Low,Medium,High" ref="A2:A5"/></sortState>')).toEqual({
			values: ["low", "Medium", "High", "other"],
			hidden: []
		})
		expect(await reapplied('<sortState ref="A2:B5"><sortCondition sortBy="cellColor" dxfId="2" ref="B2:B5"/></sortState>')).toEqual({
			values: ["other", "Medium", "High", "low"],
			hidden: []
		})
		// Rows the filter hides stay where they are; the shown ones are sorted among themselves.
		expect(
			await reapplied(
				'<sortState ref="A2:B5"><sortCondition descending="1" ref="A2:A5"/></sortState>',
				'<filterColumn colId="1"><customFilters><customFilter operator="notEqual" val="2"/></customFilters></filterColumn>'
			)
		).toEqual({ values: ["Medium", "other", "low", "High"], hidden: [2] })
		// A sortBy this reader does not know leaves the order alone.
		expect(await reapplied('<sortState ref="A2:B5"><sortCondition sortBy="future" ref="A2:A5"/></sortState>')).toEqual({
			values: ["High", "other", "low", "Medium"],
			hidden: []
		})
	})

	it("refuses a key whose colour, icon or list is not one", async () => {
		const opened = await open(COLOURED)
		const refusal = async (by: Parameters<typeof sortPasses>[0][number]["by"]): Promise<string | null> => {
			const result = await opened.session.command({
				type: "sort.apply",
				sheet: opened.info.sheets[0]!.id,
				range,
				orientation: "rows",
				header: true,
				caseSensitive: false,
				keys: [{ index: 0, descending: false, ...(by !== undefined && { by }) }]
			})

			return result.ok ? null : `${result.refusal.reason}:${result.refusal.detail ?? ""}`
		}

		expect(await refusal({ kind: "list", items: [] })).toBe("unsupported:sortKeys")
		// A sort condition's customList is comma-separated: an item holding a comma would not read back as one.
		expect(await refusal({ kind: "list", items: ["Smith, J", "Doe"] })).toBe("unsupported:sortKeys")
		expect(sortByProblem({ kind: "list", items: ["Smith, J", "Doe"] })).toBe(true)
		expect(sortByProblem({ kind: "list", items: ["Smith J", "Doe"] })).toBe(false)
		expect(await refusal({ kind: "icon", iconSet: "7Unknown", iconId: 0 })).toBe("unsupported:sortKeys")
		expect(await refusal({ kind: "cellColor", color: -5 })).toBe("unsupported:sortKeys")
		opened.session.close()
	})
})

describe("filters by icon and by colours conditional formatting shows", () => {
	it("judges an icon filter, the no-icon one too, and lists the column's icons and colours", async () => {
		const opened = await open({
			sheets: [
				{
					name: "Data",
					body:
						rows([[inline("A1", "N")], [num("A2", 1)], [num("A3", 5)], [num("A4", 9)], [num("A5", 3)]]) +
						'<autoFilter ref="A1:A5"/>' +
						ARROWS
				}
			],
			styles: LOOK_STYLES
		})
		const sheet = opened.info.sheets[0]!.id

		ok(
			await opened.session.command({
				type: "filter.column",
				sheet,
				row: 0,
				col: 0,
				criteria: { kind: "icon", iconSet: "3Arrows", iconId: 0 }
			})
		)
		expect(hiddenRows(await opened.session.layout(sheet))).toEqual([2, 3])
		expect(parts(await savedBytes(opened.session))["xl/worksheets/sheet1.xml"]).toContain(
			'<filterColumn colId="0"><iconFilter iconSet="3Arrows" iconId="0"/></filterColumn>'
		)

		ok(
			await opened.session.command({
				type: "filter.column",
				sheet,
				row: 0,
				col: 0,
				criteria: { kind: "icon", iconSet: "3Arrows", iconId: -1 }
			})
		)
		expect(hiddenRows(await opened.session.layout(sheet))).toEqual([1, 2, 3, 4])

		ok(await opened.session.command({ type: "filter.column", sheet, row: 0, col: 0, criteria: null }))

		const values = await opened.session.query("filter.values", { sheet, row: 0, col: 0, limit: 100 })

		expect(values?.looks.icons).toEqual([
			{ iconSet: "3Arrows", iconId: 0 },
			{ iconSet: "3Arrows", iconId: 1 },
			{ iconSet: "3Arrows", iconId: 2 }
		])
		expect(values?.looks.fills).toEqual([null])
		opened.session.close()
	})

	it("reapplies an icon filter a file holds, as Excel shows it", async () => {
		const opened = await open({
			sheets: [
				{
					name: "Data",
					body:
						rows([[inline("A1", "N")], [num("A2", 1)], [num("A3", 5)], [num("A4", 9)], [num("A5", 3)]]) +
						'<autoFilter ref="A1:A5"><filterColumn colId="0"><iconFilter iconSet="3Arrows" iconId="2"/></filterColumn></autoFilter>' +
						ARROWS
				}
			],
			styles: LOOK_STYLES
		})
		const sheet = opened.info.sheets[0]!.id

		ok(await opened.session.command({ type: "filter.reapply", sheet, row: 0, col: 0 }))
		expect(hiddenRows(await opened.session.layout(sheet))).toEqual([1, 2, 4])
		opened.session.close()
	})

	it("filters by a fill or font colour conditional formatting gives, over the cells' own", async () => {
		const opened = await open({
			sheets: [
				{
					name: "Data",
					body:
						rows([[inline("A1", "N")], [num("A2", 7)], [num("A3", 2, ' s="2"')], [num("A4", 8, ' s="3"')], [num("A5", 1)]]) +
						'<autoFilter ref="A1:A5"/>' +
						'<conditionalFormatting sqref="A2:A5"><cfRule type="cellIs" dxfId="0" priority="1" operator="greaterThan"><formula>5</formula></cfRule><cfRule type="cellIs" dxfId="1" priority="2" operator="lessThan"><formula>2</formula></cfRule></conditionalFormatting>'
				}
			],
			styles: LOOK_STYLES
		})
		const sheet = opened.info.sheets[0]!.id

		ok(
			await opened.session.command({
				type: "filter.column",
				sheet,
				row: 0,
				col: 0,
				criteria: { kind: "color", cell: true, color: 0xff0000 }
			})
		)
		expect(hiddenRows(await opened.session.layout(sheet))).toEqual([2, 4])

		// A3 keeps its own yellow fill.
		ok(
			await opened.session.command({
				type: "filter.column",
				sheet,
				row: 0,
				col: 0,
				criteria: { kind: "color", cell: true, color: 0xffff00 }
			})
		)
		expect(hiddenRows(await opened.session.layout(sheet))).toEqual([1, 3, 4])

		// A5's font is blue by its rule; A4's red is its own.
		ok(
			await opened.session.command({
				type: "filter.column",
				sheet,
				row: 0,
				col: 0,
				criteria: { kind: "color", cell: false, color: 0x0000ff }
			})
		)
		expect(hiddenRows(await opened.session.layout(sheet))).toEqual([1, 2, 3])

		ok(await opened.session.command({ type: "filter.column", sheet, row: 0, col: 0, criteria: null }))

		const values = await opened.session.query("filter.values", { sheet, row: 0, col: 0, limit: 100 })

		expect(values?.looks.fills).toEqual([0xff0000, 0xffff00, null])
		expect(values?.looks.fonts).toEqual([null, 0xff0000, 0x0000ff])
		expect(values?.looks.icons).toEqual([])
		opened.session.close()
	})

	it("reads and writes an icon filter for the cells with no icon (no iconId)", () => {
		const filter = readAutoFilter(
			'<autoFilter ref="A1:A5"><filterColumn colId="0"><iconFilter iconSet="3Arrows"/></filterColumn></autoFilter>'
		)

		expect(filter?.columns[0]?.criteria).toEqual({ kind: "icon", iconSet: "3Arrows", iconId: -1 })
		expect(criteriaMarkup("", { kind: "icon", iconSet: "3Arrows", iconId: -1 })).toBe('<iconFilter iconSet="3Arrows"/>')
		expect(
			readAutoFilter(
				'<autoFilter ref="A1:A5"><filterColumn colId="0"><iconFilter iconSet="3Arrows" iconId="x"/></filterColumn></autoFilter>'
			)?.columns[0]?.unknown
		).toBe(true)

		const blank: FilterCell = { type: SortType.BLANK, number: 0, text: "", date: false }
		const test = new FilterTest(
			{ kind: "icon", iconSet: "3Arrows", iconId: 1 },
			{ threshold: Number.NaN, average: Number.NaN, from: Number.NaN, to: Number.NaN },
			() => null
		)

		expect(test.passes(blank, undefined, () => filterIcon("3Arrows", 1))).toBe(true)
		expect(test.passes(blank, undefined, () => NO_ICON)).toBe(false)
		expect(test.passes(blank)).toBe(false)
	})
})

describe("looks conditional formatting cannot decide here, no-icon markup, and many blocks", () => {
	// A rule whose formula is not calculated here: whether it holds on a cell, and so the cell's look, is unknown.
	const UNDECIDED =
		'<conditionalFormatting sqref="A2:A5"><cfRule type="expression" dxfId="0" priority="1"><formula>WEBSERVICE("x")=""</formula></cfRule></conditionalFormatting>'
	const undecided: Fixture = {
		sheets: [
			{
				name: "Data",
				body:
					rows([[inline("A1", "N")], [num("A2", 1)], [num("A3", 5)], [num("A4", 9)], [num("A5", 3)]]) +
					'<autoFilter ref="A1:A5"/>' +
					UNDECIDED +
					ARROWS.replace('priority="1"', 'priority="2"')
			}
		],
		styles: LOOK_STYLES
	}

	it("refuses a colour or icon sort and a colour or icon filter whose looks are not decided here", async () => {
		const opened = await open(undecided)
		const sheet = opened.info.sheets[0]!.id
		const range = { startRow: 0, startCol: 0, endRow: 4, endCol: 0 }
		const refusal = (result: SheetCommandResult): string | null =>
			result.ok ? null : `${result.refusal.reason}:${result.refusal.detail ?? ""}`
		const sort = async (by: { kind: "icon"; iconSet: string; iconId: number } | { kind: "cellColor"; color: number }) =>
			refusal(
				await opened.session.command({
					type: "sort.apply",
					sheet,
					range,
					orientation: "rows",
					header: true,
					caseSensitive: false,
					keys: [{ index: 0, descending: false, by }]
				})
			)

		expect(await sort({ kind: "cellColor", color: 0xff0000 })).toBe("unsupported:sortColor")
		expect(await sort({ kind: "icon", iconSet: "3Arrows", iconId: 0 })).toBe("unsupported:sortIcon")
		expect(
			refusal(
				await opened.session.command({
					type: "filter.column",
					sheet,
					row: 0,
					col: 0,
					criteria: { kind: "color", cell: true, color: 0xff0000 }
				})
			)
		).toBe("filterCriteria:colorFilter")
		expect(
			refusal(
				await opened.session.command({
					type: "filter.column",
					sheet,
					row: 0,
					col: 0,
					criteria: { kind: "icon", iconSet: "3Arrows", iconId: 0 }
				})
			)
		).toBe("filterCriteria:iconFilter")
		expect(await column(opened, 0, 1, 4)).toEqual(["1", "5", "9", "3"])
		expect(hiddenRows(await opened.session.layout(sheet))).toEqual([])

		const values = await opened.session.query("filter.values", { sheet, row: 0, col: 0, limit: 100 })

		expect(values?.looks.undecided).toBe(true)
		expect(values?.looks.icons).toEqual([])
		opened.session.close()
	})

	it("reads the looks a rule gives blank cells past the cells the sheet holds", async () => {
		// Values in A only; a containsBlanks rule fills E2:E8 red, past the last column and row the sheet holds.
		const opened = await open({
			sheets: [
				{
					name: "Data",
					body:
						rows([[inline("A1", "N")], [num("A2", 1)], [num("A3", 2)], [num("A4", 3)]]) +
						'<autoFilter ref="A1:E8"/>' +
						'<conditionalFormatting sqref="E2:E8"><cfRule type="containsBlanks" dxfId="0" priority="1"><formula>LEN(TRIM(E2))=0</formula></cfRule></conditionalFormatting>'
				}
			],
			styles: LOOK_STYLES
		})
		const sheet = opened.info.sheets[0]!.id
		const values = await opened.session.query("filter.values", { sheet, row: 0, col: 4, limit: 100 })

		expect(values?.looks.fills).toEqual([0xff0000])

		ok(
			await opened.session.command({
				type: "filter.column",
				sheet,
				row: 0,
				col: 4,
				criteria: { kind: "color", cell: true, color: 0xff0000 }
			})
		)
		expect(hiddenRows(await opened.session.layout(sheet))).toEqual([])

		ok(
			await opened.session.command({
				type: "filter.column",
				sheet,
				row: 0,
				col: 4,
				criteria: { kind: "color", cell: true, color: null }
			})
		)
		expect(hiddenRows(await opened.session.layout(sheet))).toEqual([1, 2, 3, 4, 5, 6, 7])
		opened.session.close()
	})

	it("sorts by the look a rule gives blank rows past the cells the sheet holds", async () => {
		const opened = await open({
			sheets: [
				{
					name: "Data",
					body:
						rows([[inline("A1", "N")], [num("A2", 1)], [num("A3", 2)], [num("A4", 3)]]) +
						'<conditionalFormatting sqref="A2:A8"><cfRule type="containsBlanks" dxfId="0" priority="1"><formula>LEN(TRIM(A2))=0</formula></cfRule></conditionalFormatting>'
				}
			],
			styles: LOOK_STYLES
		})
		const sheet = opened.info.sheets[0]!.id

		ok(
			await opened.session.command({
				type: "sort.apply",
				sheet,
				range: { startRow: 0, startCol: 0, endRow: 7, endCol: 0 },
				orientation: "rows",
				header: true,
				caseSensitive: false,
				keys: [{ index: 0, descending: true, by: { kind: "cellColor", color: 0xff0000 } }]
			})
		)
		expect(await column(opened, 0, 1, 7)).toEqual(["1", "2", "3", "", "", "", ""])
		opened.session.close()
	})

	it("lists the looks a whole-column rule gives a filter reaching the sheet's last row", async () => {
		const opened = await open({
			sheets: [
				{
					name: "Data",
					body:
						rows([[inline("A1", "N")], [num("A2", 1)], [num("A3", 2)], [num("A4", 3)]]) +
						'<autoFilter ref="A1:A1048576"/>' +
						'<conditionalFormatting sqref="A:A"><cfRule type="containsBlanks" dxfId="0" priority="1"><formula>LEN(TRIM(A1))=0</formula></cfRule></conditionalFormatting>'
				}
			],
			styles: LOOK_STYLES
		})
		const sheet = opened.info.sheets[0]!.id
		const values = await opened.session.query("filter.values", { sheet, row: 0, col: 0, limit: 100 })

		expect(values?.looks.undecided).toBe(false)
		expect(new Set(values?.looks.fills)).toEqual(new Set([null, 0xff0000]))
		opened.session.close()
	})

	it("offers, filters and sorts by no 2010 icon set, whose names the sort and filter markup cannot hold", async () => {
		const opened = await open({
			sheets: [
				{
					name: "Data",
					body:
						rows([[inline("A1", "N")], [num("A2", 1)], [num("A3", 5)], [num("A4", 9)], [num("A5", 3)]]) +
						'<autoFilter ref="A1:A5"/>' +
						ARROWS.replace("3Arrows", "3Stars")
				}
			],
			styles: LOOK_STYLES
		})
		const sheet = opened.info.sheets[0]!.id
		const range = { startRow: 0, startCol: 0, endRow: 4, endCol: 0 }
		const outcome = (result: SheetCommandResult): string | null =>
			result.ok ? null : `${result.refusal.reason}:${result.refusal.detail ?? ""}`
		const sort = async (by: { kind: "icon"; iconSet: string; iconId: number }): Promise<string | null> =>
			outcome(
				await opened.session.command({
					type: "sort.apply",
					sheet,
					range,
					orientation: "rows",
					header: true,
					caseSensitive: false,
					keys: [{ index: 0, descending: false, by }]
				})
			)
		const filter = async (iconSet: string, iconId: number): Promise<string | null> =>
			outcome(
				await opened.session.command({ type: "filter.column", sheet, row: 0, col: 0, criteria: { kind: "icon", iconSet, iconId } })
			)

		expect((await opened.session.query("filter.values", { sheet, row: 0, col: 0, limit: 100 }))?.looks.icons).toEqual([])
		expect((await opened.session.query("sort.looks", { sheet, range, key: 0, orientation: "rows", header: true }))?.icons).toEqual([])

		expect(await filter("3Stars", 0)).toBe("unsupported:iconFilter")
		expect(await filter("3Stars", -1)).toBe("unsupported:iconFilter")
		expect(await filter("", -1)).toBe("unsupported:iconFilter")
		expect(await sort({ kind: "icon", iconSet: "3Stars", iconId: 0 })).toBe("unsupported:sortKeys")
		expect(await sort({ kind: "icon", iconSet: "5Boxes", iconId: -1 })).toBe("unsupported:sortKeys")
		expect(await sort({ kind: "icon", iconSet: "", iconId: -1 })).toBe("unsupported:sortKeys")
		expect(sortByProblem({ kind: "icon", iconSet: "Foo", iconId: -1 })).toBe(true)
		expect(sortByProblem({ kind: "icon", iconSet: "3Arrows", iconId: -1 })).toBe(false)
		expect(sortByProblem({ kind: "icon", iconSet: "NoIcons", iconId: -1 })).toBe(false)
		expect(sortByProblem({ kind: "icon", iconSet: "5Quarters", iconId: 4 })).toBe(false)
		expect(sortByProblem({ kind: "icon", iconSet: "5Quarters", iconId: 5 })).toBe(true)

		const xml = parts(await savedBytes(opened.session))["xl/worksheets/sheet1.xml"]

		expect(xml).not.toContain("<iconFilter")
		expect(xml).not.toContain("<sortState")
		opened.session.close()
	})

	it("names the column's own icon set for no icon, and never writes NoIcons", async () => {
		const opened = await open({
			sheets: [
				{
					name: "Data",
					body:
						rows([[inline("A1", "N")], [num("A2", 1)], [num("A3", 5)], [num("A4", 9)], [num("A5", 3)], [num("A6", 4)]]) +
						'<autoFilter ref="A1:A6"/>' +
						ARROWS.replace("3Arrows", "3Flags")
				}
			],
			styles: LOOK_STYLES
		})
		const sheet = opened.info.sheets[0]!.id
		const values = await opened.session.query("filter.values", { sheet, row: 0, col: 0, limit: 100 })
		const none = values?.looks.icons.find(icon => icon.iconId === -1)

		expect(none).toEqual({ iconSet: "3Flags", iconId: -1 })

		ok(
			await opened.session.command({
				type: "filter.column",
				sheet,
				row: 0,
				col: 0,
				criteria: { kind: "icon", iconSet: none?.iconSet ?? "", iconId: -1 }
			})
		)
		expect(hiddenRows(await opened.session.layout(sheet))).toEqual([1, 2, 3, 4])

		const xml = parts(await savedBytes(opened.session))["xl/worksheets/sheet1.xml"]

		expect(xml).toContain('<filterColumn colId="0"><iconFilter iconSet="3Flags"/></filterColumn>')
		expect(xml).not.toContain("NoIcons")
		expect(criteriaMarkup("", { kind: "icon", iconSet: "NoIcons", iconId: -1 })).toBe('<iconFilter iconSet="3Arrows"/>')
		expect(
			sortStateMarkup("", {
				ref: { startRow: 1, startCol: 0, endRow: 4, endCol: 0 },
				caseSensitive: false,
				columnSort: false,
				conditions: [
					{
						ref: { startRow: 1, startCol: 0, endRow: 4, endCol: 0 },
						descending: false,
						by: { sortBy: "icon", iconSet: "NoIcons", iconId: -1 }
					}
				]
			})
		).toBe('<sortState ref="A2:A5"><sortCondition sortBy="icon" ref="A2:A5"/></sortState>')
		opened.session.close()
	})

	it("reads the looks of many one-row blocks and overlapping parts as the grid shows them", async () => {
		const count = 400
		const cells: string[][] = [[inline("A1", "N")]]
		let blocks = ""

		for (let row = 2; row <= count + 1; row++) {
			cells.push([num(`A${String(row)}`, row)])
			// Every other row its own red-fill block; the rest blue font, through two overlapping parts of one block.
			blocks +=
				row % 2 === 0
					? `<conditionalFormatting sqref="A${String(row)}"><cfRule type="expression" dxfId="0" priority="${String(row)}"><formula>TRUE</formula></cfRule></conditionalFormatting>`
					: `<conditionalFormatting sqref="A${String(row)} A${String(row)}:A${String(row)}"><cfRule type="expression" dxfId="1" priority="${String(row)}"><formula>TRUE</formula></cfRule></conditionalFormatting>`
		}

		const opened = await open({
			sheets: [{ name: "Data", body: rows(cells) + `<autoFilter ref="A1:A${String(count + 1)}"/>` + blocks }],
			styles: LOOK_STYLES
		})
		const sheet = opened.info.sheets[0]!.id
		const values = await opened.session.query("filter.values", { sheet, row: 0, col: 0, limit: 10 })

		expect(values?.looks.fills).toEqual([0xff0000, null])
		expect(values?.looks.fonts).toEqual([null, 0x0000ff])

		ok(
			await opened.session.command({
				type: "filter.column",
				sheet,
				row: 0,
				col: 0,
				criteria: { kind: "color", cell: false, color: 0x0000ff }
			})
		)

		const hidden = hiddenRows(await opened.session.layout(sheet))

		expect(hidden.length).toBe(count / 2)
		expect(hidden.every(row => row % 2 === 1)).toBe(true)
		opened.session.close()
	})

	it("leaves the sort state alone on Reapply where protection allows filtering but not sorting", async () => {
		// xf 4: unlocked, so only the protection's sort setting stands in the way.
		const styles = LOOK_STYLES.replace('<cellXfs count="4">', '<cellXfs count="5">').replace(
			"</cellXfs>",
			'<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0" applyProtection="1"><protection locked="0"/></xf></cellXfs>'
		)
		const reapplied = async (protection: string): Promise<string[]> => {
			const opened = await open({
				sheets: [
					{
						name: "Data",
						body:
							rows([
								[inline("A1", "Level", ' s="4"')],
								[inline("A2", "High", ' s="4"')],
								[inline("A3", "other", ' s="4"')],
								[inline("A4", "low", ' s="4"')],
								[inline("A5", "Medium", ' s="4"')]
							]) +
							protection +
							'<autoFilter ref="A1:A5"><sortState ref="A2:A5"><sortCondition customList="Low,Medium,High" ref="A2:A5"/></sortState></autoFilter>'
					}
				],
				styles
			})

			ok(await opened.session.command({ type: "filter.reapply", sheet: opened.info.sheets[0]!.id, row: 0, col: 0 }))

			const out = await column(opened, 0, 1, 4)

			opened.session.close()

			return out
		}

		expect(await reapplied('<sheetProtection sheet="1" autoFilter="0" sort="1"/>')).toEqual(["High", "other", "low", "Medium"])
		expect(await reapplied('<sheetProtection sheet="1" autoFilter="0" sort="0"/>')).toEqual(["low", "Medium", "High", "other"])
	})
})
