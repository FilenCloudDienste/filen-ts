import { describe, expect, it } from "vitest"
import { axisEntryAt } from "../core/sheet/axisRuns"
import { outlineDepth, outlineGroups } from "../core/sheet/outlineGroups"
import { AxisFlag, type SheetAxisLayout } from "../core/sheet/protocol"
import {
	assignPieces,
	autoOutline,
	clearOutline,
	colsWithBits,
	diffPieces,
	nestSpans,
	outlineEdit,
	runsWithBits,
	summarySpans,
	type OutlinePiece
} from "../core/xlsx/edit/outline"
import { ColFlag, RowFlag } from "../core/xlsx/model/types"
import { parts } from "./xlsxWriteFixtures"
import { changeOf, openFixture, refusalOf, savedBytes } from "./sheetSessionFixtures"
import { budget } from "./timing"

// Row and column groups: the outline bits an edit gives, and the session's command written and undone.

const L1 = 1 << RowFlag.OUTLINE_SHIFT
const L2 = 2 << RowFlag.OUTLINE_SHIFT
const H = RowFlag.HIDDEN
const C = RowFlag.COLLAPSED

function entries(list: readonly OutlinePiece[]) {
	return {
		length: list.length,
		first: (k: number) => list[k]?.first ?? 0,
		last: (k: number) => list[k]?.last ?? 0,
		level: (k: number) => ((list[k]?.bits ?? 0) & RowFlag.OUTLINE_MASK) >> RowFlag.OUTLINE_SHIFT
	}
}

describe("outline groups", () => {
	it("finds each level's maximal runs, a gap ending every group", () => {
		const groups = outlineGroups(
			entries([
				{ first: 1, last: 2, bits: L1 },
				{ first: 3, last: 4, bits: L2 },
				{ first: 5, last: 5, bits: L1 },
				{ first: 8, last: 9, bits: L1 }
			])
		)

		expect(groups[0]).toEqual([
			{ level: 1, start: 1, end: 5 },
			{ level: 1, start: 8, end: 9 }
		])
		expect(groups[1]).toEqual([{ level: 2, start: 3, end: 4 }])
		expect(outlineDepth(groups)).toBe(2)
	})
})

describe("outline pieces", () => {
	it("assigns bits across pieces and gaps, joining alike neighbours", () => {
		const list = assignPieces(
			[{ first: 2, last: 3, bits: H }],
			[
				{ first: 0, last: 4, bits: bits => bits | L1 },
				{ first: 6, last: 6, bits: bits => bits | C }
			]
		)

		expect(list).toEqual([
			{ first: 0, last: 1, bits: L1 },
			{ first: 2, last: 3, bits: L1 | H },
			{ first: 4, last: 4, bits: L1 },
			{ first: 6, last: 6, bits: C }
		])
		expect(diffPieces([{ first: 2, last: 3, bits: H }], list)).toEqual({ writes: list, hidden: false })
	})

	it("reports a write wherever the bits differ, 0 where they were taken off", () => {
		const { writes, hidden } = diffPieces([{ first: 1, last: 3, bits: L1 | H }], [{ first: 1, last: 2, bits: L1 }])

		expect(writes).toEqual([
			{ first: 1, last: 2, bits: L1 },
			{ first: 3, last: 3, bits: 0 }
		])
		expect(hidden).toBe(true)
	})
})

describe("outline edits", () => {
	// Rows 1-4 grouped (2-3 a level deeper), summary row 5.
	const NESTED: readonly OutlinePiece[] = [
		{ first: 1, last: 1, bits: L1 },
		{ first: 2, last: 3, bits: L2 },
		{ first: 4, last: 4, bits: L1 }
	]

	it("groups and ungroups, keeping levels within 0 to 7", () => {
		expect(
			outlineEdit(
				[],
				{
					op: "group",
					spans: [
						{ start: 1, end: 3 },
						{ start: 2, end: 4 }
					]
				},
				true,
				100
			)
		).toEqual([{ first: 1, last: 4, bits: L1 }])
		expect(outlineEdit(NESTED, { op: "ungroup", spans: [{ start: 1, end: 4 }] }, true, 100)).toEqual([{ first: 2, last: 3, bits: L1 }])
		expect(
			outlineEdit([{ first: 0, last: 0, bits: 7 << RowFlag.OUTLINE_SHIFT }], { op: "group", spans: [{ start: 0, end: 0 }] }, true, 9)
		).toEqual([{ first: 0, last: 0, bits: 7 << RowFlag.OUTLINE_SHIFT }])
	})

	it("collapses a group: its detail hidden, its summary after it marked", () => {
		expect(outlineEdit(NESTED, { op: "collapse", at: 1, level: 1 }, true, 100)).toEqual([
			{ first: 1, last: 1, bits: L1 | H },
			{ first: 2, last: 3, bits: L2 | H },
			{ first: 4, last: 4, bits: L1 | H },
			{ first: 5, last: 5, bits: C }
		])
		// Summaries above: the row before the group.
		expect(outlineEdit(NESTED, { op: "collapse", at: 3, level: 2 }, false, 100)).toEqual([
			{ first: 1, last: 1, bits: L1 | C },
			{ first: 2, last: 3, bits: L2 | H },
			{ first: 4, last: 4, bits: L1 }
		])
		expect(outlineEdit(NESTED, { op: "collapse", at: 7, level: 1 }, true, 100)).toBeNull()
	})

	it("expands a group, leaving a collapsed group inside it collapsed", () => {
		const collapsed = outlineEdit(NESTED, { op: "collapse", at: 2, level: 2 }, true, 100) ?? []
		const outer = outlineEdit(collapsed, { op: "collapse", at: 1, level: 1 }, true, 100) ?? []

		expect(outlineEdit(outer, { op: "expand", at: 1, level: 1 }, true, 100)).toEqual([
			{ first: 1, last: 1, bits: L1 },
			{ first: 2, last: 3, bits: L2 | H },
			{ first: 4, last: 4, bits: L1 | C }
		])
	})

	it("expands an outer group over many collapsed inner groups in one pass, keeping each collapsed", () => {
		// A subtotal outline: 20,000 level-2 groups of two rows, each closed by a level-1 summary row.
		const groups = 20_000
		const list: OutlinePiece[] = []

		for (let g = 0; g < groups; g++) {
			list.push({ first: 3 * g + 1, last: 3 * g + 2, bits: L2 }, { first: 3 * g + 3, last: 3 * g + 3, bits: L1 })
		}

		const limit = 3 * groups + 10
		const two = outlineEdit(list, { op: "level", level: 2 }, true, limit) ?? []
		const outer = outlineEdit(two, { op: "collapse", at: 1, level: 1 }, true, limit) ?? []
		const started = performance.now()
		const expanded = outlineEdit(outer, { op: "expand", at: 1, level: 1 }, true, limit)

		// One pass over the pieces, not one per inner group (seconds at this size).
		expect(performance.now() - started).toBeLessThan(budget(1000))
		expect(expanded).toEqual(two)
	})

	it("shows the outline to a level", () => {
		expect(outlineEdit(NESTED, { op: "level", level: 2 }, true, 100)).toEqual([
			{ first: 1, last: 1, bits: L1 },
			{ first: 2, last: 3, bits: L2 | H },
			{ first: 4, last: 4, bits: L1 | C }
		])
		const one = outlineEdit(NESTED, { op: "level", level: 1 }, true, 100) ?? []

		expect(one).toEqual([
			{ first: 1, last: 1, bits: L1 | H },
			{ first: 2, last: 3, bits: L2 | H },
			// The inner group's summary too: expanding the outer group keeps it collapsed.
			{ first: 4, last: 4, bits: L1 | H | C },
			{ first: 5, last: 5, bits: C }
		])
		expect(outlineEdit(one, { op: "level", level: 3 }, true, 100)).toEqual(NESTED)
	})

	it("shows a collapsed group's detail as it is ungrouped, and drops the stale summary mark", () => {
		const collapsed = outlineEdit([{ first: 1, last: 2, bits: L1 }], { op: "collapse", at: 1, level: 1 }, true, 100) ?? []

		expect(outlineEdit(collapsed, { op: "ungroup", spans: [{ start: 1, end: 2 }] }, true, 100)).toEqual([])
	})

	// Rows 1-10 grouped, summary row 11; rows 2-4 a level deeper, summary row 5.
	const DEEP: readonly OutlinePiece[] = [
		{ first: 1, last: 1, bits: L1 },
		{ first: 2, last: 4, bits: L2 },
		{ first: 5, last: 10, bits: L1 }
	]
	const outerCollapsed = (list: readonly OutlinePiece[]): readonly OutlinePiece[] =>
		outlineEdit(list, { op: "collapse", at: 1, level: 1 }, true, 100) ?? []

	it("shows nested detail of a collapsed group as it is ungrouped, keeping inner collapsed groups hidden", () => {
		const ungroupOuter = { op: "ungroup", spans: [{ start: 1, end: 10 }] } as const

		expect(outlineEdit(outerCollapsed(DEEP), ungroupOuter, true, 100)).toEqual([{ first: 2, last: 4, bits: L1 }])

		const innerCollapsed = outerCollapsed(outlineEdit(DEEP, { op: "collapse", at: 2, level: 2 }, true, 100) ?? [])

		expect(outlineEdit(innerCollapsed, ungroupOuter, true, 100)).toEqual([
			{ first: 2, last: 4, bits: L1 | H },
			{ first: 5, last: 5, bits: C }
		])
		// Detail still inside the collapsed group stays hidden.
		expect(outlineEdit(outerCollapsed(DEEP), { op: "ungroup", spans: [{ start: 2, end: 4 }] }, true, 100)).toEqual([
			{ first: 1, last: 10, bits: L1 | H },
			{ first: 11, last: 11, bits: C }
		])
	})

	it("clears an outline whose outer group is collapsed and inner group expanded, showing all detail", () => {
		expect(clearOutline(outerCollapsed(DEEP), true, 1000)).toEqual([])
	})
})

describe("show and hide detail", () => {
	// Rows 1-4 grouped, summary row 5; rows 2-3 a level deeper, summary row 4.
	const NESTED: readonly OutlinePiece[] = [
		{ first: 1, last: 1, bits: L1 },
		{ first: 2, last: 3, bits: L2 },
		{ first: 4, last: 4, bits: L1 }
	]

	it("hides the detail a summary row closes", () => {
		const inner = outlineEdit(NESTED, { op: "hideDetail", at: 4 }, true, 100)

		expect(inner).toEqual(outlineEdit(NESTED, { op: "collapse", at: 2, level: 2 }, true, 100))

		const outer = outlineEdit(inner ?? [], { op: "hideDetail", at: 5 }, true, 100)

		expect(outer).toEqual(outlineEdit(inner ?? [], { op: "collapse", at: 1, level: 1 }, true, 100))
		expect(outlineEdit(outer ?? [], { op: "hideDetail", at: 5 }, true, 100)).toBeNull()
	})

	it("hides the innermost shown group holding a detail row", () => {
		expect(outlineEdit(NESTED, { op: "hideDetail", at: 1 }, true, 100)).toEqual(
			outlineEdit(NESTED, { op: "collapse", at: 1, level: 1 }, true, 100)
		)
		expect(outlineEdit(NESTED, { op: "hideDetail", at: 3 }, true, 100)).toEqual(
			outlineEdit(NESTED, { op: "collapse", at: 3, level: 2 }, true, 100)
		)
		expect(outlineEdit(NESTED, { op: "hideDetail", at: 20 }, true, 100)).toBeNull()
	})

	it("shows a collapsed group a summary row closes, a collapsed group inside it left so", () => {
		const inner = outlineEdit(NESTED, { op: "collapse", at: 2, level: 2 }, true, 100) ?? []
		const both = outlineEdit(inner, { op: "collapse", at: 1, level: 1 }, true, 100) ?? []
		const shown = outlineEdit(both, { op: "showDetail", at: 5 }, true, 100)

		expect(shown).toEqual(inner)
		expect(outlineEdit(shown ?? [], { op: "showDetail", at: 4 }, true, 100)).toEqual(NESTED)
		expect(outlineEdit(NESTED, { op: "showDetail", at: 5 }, true, 100)).toBeNull()
	})

	it("finds the summary before its group when summaries are above", () => {
		expect(outlineEdit(NESTED, { op: "hideDetail", at: 0 }, false, 100)).toEqual(
			outlineEdit(NESTED, { op: "collapse", at: 1, level: 1 }, false, 100)
		)
	})
})

describe("auto and clear outline", () => {
	it("takes summary ranges beside a formula, on its sheet, on either axis", () => {
		const formulas: [number, number, string][] = [
			[4, 1, "SUM(B2:B4)"],
			[4, 2, "SUBTOTAL(9,C2:C4)"],
			[1, 5, "SUM(B2:E2)"],
			[9, 1, "SUM(B2:B4)+B5"],
			[6, 1, "Other!B2:B6"],
			[7, 1, "B7"],
			[8, 1, "SUM(B1:B3)"]
		]
		const spans = summarySpans(
			visit => {
				for (const [row, col, text] of formulas) visit(row, col, text)
			},
			"One",
			{ rows: true, cols: true }
		)

		expect(spans.rows).toEqual([{ start: 1, end: 3 }])
		expect(spans.cols).toEqual([{ start: 1, end: 4 }])
		expect(
			summarySpans(
				visit => {
					visit(0, 1, "SUM(B2:B4)")
				},
				"One",
				{ rows: false, cols: true }
			).rows
		).toEqual([{ start: 1, end: 3 }])
	})

	it("nests spans into levels, leaving out crossing and touching ones", () => {
		expect(
			nestSpans([
				{ start: 1, end: 9 },
				{ start: 1, end: 3 },
				{ start: 5, end: 7 },
				{ start: 6, end: 12 },
				{ start: 4, end: 4 },
				{ start: 20, end: 22 }
			])
		).toEqual([
			[
				{ start: 1, end: 9 },
				{ start: 20, end: 22 }
			],
			[
				{ start: 1, end: 3 },
				{ start: 5, end: 7 }
			]
		])
	})

	it("clears every level, showing collapsed detail, and outlines anew", () => {
		const collapsed = outlineEdit([{ first: 1, last: 2, bits: L2 }], { op: "collapse", at: 1, level: 2 }, true, 100) ?? []

		expect(clearOutline(collapsed, true, 100)).toEqual([])
		expect(autoOutline(collapsed, [[{ start: 5, end: 9 }], [{ start: 6, end: 7 }]], true, 100)).toEqual([
			{ first: 5, last: 5, bits: L1 },
			{ first: 6, last: 7, bits: L2 },
			{ first: 8, last: 9, bits: L1 }
		])
	})
})

describe("outline ranges and runs", () => {
	it("splits a column range where its bits change and gives a gap a range", () => {
		expect(colsWithBits([{ first: 1, last: 3, width: 12, style: -1, flags: ColFlag.CUSTOM_WIDTH }], 0, 2, L1, 9)).toEqual([
			{ first: 0, last: 0, width: 9, style: -1, flags: L1 },
			{ first: 1, last: 2, width: 12, style: -1, flags: ColFlag.CUSTOM_WIDTH | L1 },
			{ first: 3, last: 3, width: 12, style: -1, flags: ColFlag.CUSTOM_WIDTH }
		])
	})

	it("splits a run of rows and drops a part left with nothing", () => {
		expect(runsWithBits([{ first: 10, last: 1_000_000, flags: L1 | H, heightPt: Number.NaN }], 0, 20, 0)).toEqual([
			{ first: 21, last: 1_000_000, flags: L1 | H, heightPt: Number.NaN }
		])
	})
})

function rowFlags(layout: SheetAxisLayout | undefined, index: number): number {
	const k = layout === undefined ? -1 : axisEntryAt(layout, index)

	return k < 0 ? 0 : (layout?.flags[k] ?? 0)
}

const AXIS_L1 = 1 << AxisFlag.OUTLINE_SHIFT

describe("sheet session: rows and columns grouped", () => {
	const BODY =
		'<sheetFormatPr defaultRowHeight="15"/><sheetData>' +
		'<row r="1"><c r="A1"><v>1</v></c></row><row r="2"><c r="A2"><v>2</v></c></row>' +
		'<row r="3"><c r="A3"><v>3</v></c></row><row r="4"><c r="A4"><f>SUBTOTAL(9,A1:A3)</f><v>6</v></c></row>' +
		"</sheetData>"

	it("groups rows, collapses and expands them, writes the outline and undoes to the source", async () => {
		const { session, info, bytes } = await openFixture({ sheets: [{ name: "One", body: BODY }] })
		const sheet = info.sheets[0]!.id
		const grouped = changeOf(
			await session.command({ type: "axis.outline", sheet, axis: "rows", edit: { op: "group", spans: [{ start: 1, end: 2 }] } })
		)

		expect(rowFlags(grouped.layouts[0]?.layout.rows, 1) & AxisFlag.OUTLINE_MASK).toBe(AXIS_L1)
		expect(rowFlags(grouped.layouts[0]?.layout.rows, 0) & AxisFlag.OUTLINE_MASK).toBe(0)

		const collapsed = changeOf(
			await session.command({ type: "axis.outline", sheet, axis: "rows", edit: { op: "collapse", at: 1, level: 1 } })
		)
		const rows = collapsed.layouts[0]?.layout.rows

		expect(rowFlags(rows, 1) & AxisFlag.HIDDEN).not.toBe(0)
		expect(rowFlags(rows, 2) & AxisFlag.HIDDEN).not.toBe(0)
		expect(rowFlags(rows, 3) & AxisFlag.COLLAPSED).not.toBe(0)

		const saved = parts(await savedBytes(session))["xl/worksheets/sheet1.xml"] ?? ""

		expect(saved).toMatch(/<sheetFormatPr [^>]*outlineLevelRow="1"/)
		expect(saved).toMatch(/<row r="2" hidden="1" outlineLevel="1"/)
		expect(saved).toMatch(/<row r="4" collapsed="1"/)

		const expanded = changeOf(
			await session.command({ type: "axis.outline", sheet, axis: "rows", edit: { op: "expand", at: 1, level: 1 } })
		)

		expect(rowFlags(expanded.layouts[0]?.layout.rows, 1) & AxisFlag.HIDDEN).toBe(0)
		expect(rowFlags(expanded.layouts[0]?.layout.rows, 3) & AxisFlag.COLLAPSED).toBe(0)

		changeOf(await session.undo())
		changeOf(await session.undo())
		changeOf(await session.undo())
		expect(parts(await savedBytes(session))["xl/worksheets/sheet1.xml"]).toBe(parts(bytes)["xl/worksheets/sheet1.xml"])
		session.close()
	})

	it("groups columns and shows the outline to a level", async () => {
		const { session, info } = await openFixture({ sheets: [{ name: "One", body: BODY }] })
		const sheet = info.sheets[0]!.id

		changeOf(await session.command({ type: "axis.outline", sheet, axis: "cols", edit: { op: "group", spans: [{ start: 1, end: 2 }] } }))

		const level = changeOf(await session.command({ type: "axis.outline", sheet, axis: "cols", edit: { op: "level", level: 1 } }))
		const cols = level.layouts[0]?.layout.cols

		expect(rowFlags(cols, 1) & AxisFlag.HIDDEN).not.toBe(0)
		expect(rowFlags(cols, 3) & AxisFlag.COLLAPSED).not.toBe(0)

		const saved = parts(await savedBytes(session))["xl/worksheets/sheet1.xml"] ?? ""

		expect(saved).toMatch(/<sheetFormatPr [^>]*outlineLevelCol="1"/)
		expect(saved).toMatch(/<col min="2" max="3" [^>]*hidden="1"[^>]*outlineLevel="1"/)
		session.close()
	})

	it("reads summaries above and left into the layout", async () => {
		const { session, info } = await openFixture({
			sheets: [{ name: "One", body: '<sheetPr><outlinePr summaryBelow="0" summaryRight="0"/></sheetPr>' + BODY }]
		})
		const sheet = info.sheets[0]!.id
		const layout = await session.layout(sheet)

		expect(layout.summaryAbove).toBe(true)
		expect(layout.summaryLeft).toBe(true)
		session.close()
	})

	it("refuses on a protected sheet that keeps rows from being formatted", async () => {
		const { session, info } = await openFixture({
			sheets: [{ name: "One", body: BODY.replace("</sheetData>", '</sheetData><sheetProtection sheet="1"/>') }]
		})
		const result = await session.command({
			type: "axis.outline",
			sheet: info.sheets[0]!.id,
			axis: "rows",
			edit: { op: "group", spans: [{ start: 0, end: 1 }] }
		})

		expect(refusalOf(result)).toBe("protectedSheet")
		session.close()
	})

	it("outlines the sheet from its summary formulas, clears it, and undoes each in one step", async () => {
		const { session, info, bytes } = await openFixture({
			sheets: [
				{
					name: "One",
					body: BODY.replace("</sheetData>", '<row r="5"><c r="F5"><f>SUM(C5:E5)</f><v>0</v></c></row></sheetData>')
				}
			]
		})
		const sheet = info.sheets[0]!.id
		const auto = changeOf(await session.command({ type: "outline.sheet", sheet, op: "auto" }))
		const layout = auto.layouts[auto.layouts.length - 1]?.layout

		expect(rowFlags(layout?.rows, 0) & AxisFlag.OUTLINE_MASK).toBe(AXIS_L1)
		expect(rowFlags(layout?.rows, 2) & AxisFlag.OUTLINE_MASK).toBe(AXIS_L1)
		expect(rowFlags(layout?.rows, 3) & AxisFlag.OUTLINE_MASK).toBe(0)

		const saved = parts(await savedBytes(session))["xl/worksheets/sheet1.xml"] ?? ""

		expect(saved).toMatch(/<sheetFormatPr [^>]*outlineLevelRow="1"/)
		expect(saved).toMatch(/<sheetFormatPr [^>]*outlineLevelCol="1"/)
		expect(saved).toMatch(/<col min="3" max="5" [^>]*outlineLevel="1"/)

		changeOf(await session.command({ type: "axis.outline", sheet, axis: "rows", edit: { op: "hideDetail", at: 3 } }))

		const cleared = changeOf(await session.command({ type: "outline.sheet", sheet, op: "clear" }))
		const rows = cleared.layouts[cleared.layouts.length - 1]?.layout.rows

		expect(rowFlags(rows, 1) & (AxisFlag.OUTLINE_MASK | AxisFlag.HIDDEN)).toBe(0)
		expect(await session.command({ type: "outline.sheet", sheet, op: "clear" })).toMatchObject({ ok: true })

		changeOf(await session.undo())
		changeOf(await session.undo())
		changeOf(await session.undo())
		expect(parts(await savedBytes(session))["xl/worksheets/sheet1.xml"]).toBe(parts(bytes)["xl/worksheets/sheet1.xml"])
		session.close()
	})

	it("refuses Auto Outline on a sheet with no summary formula", async () => {
		const { session, info } = await openFixture({ sheets: [{ name: "One", body: BODY.replace("SUBTOTAL(9,A1:A3)", "A1*2") }] })

		expect(refusalOf(await session.command({ type: "outline.sheet", sheet: info.sheets[0]!.id, op: "auto" }))).toBe("noOutline")
		session.close()
	})
})
