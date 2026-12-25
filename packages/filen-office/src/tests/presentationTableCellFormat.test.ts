import { describe, expect, it } from "vitest"
import { emitPptx } from "../core/pptx/write/emit"
import { viewCapability } from "../dom/presentation/engine/view"
import { CELL_MARGIN_PRESETS, cellBordersOps, cellPropsOp, tableShapeOf, type TableShape } from "../core/presentation/edit/commands/table"
import type { CellRange, DeckOp } from "../core/presentation/edit/ops"
import type { LineProps, ShapeNode, ShapeRef, TableModel } from "../core/presentation/model"
import { cellTextCode, cellTextOf } from "../core/presentation/output"
import { tableDeck } from "./presentationObjectsFixtures"
import { editHarness, shapeById } from "./presentationEditFixtures"
import { partsOf, saveEdits, text } from "./pptxWriteFixtures"
import { odpBytes } from "./odpFixtures"
import { changes, entriesOf, odpApplier, openOdpDeck, saveDeck, shapeNamed, slideAt } from "./odpWriteFixtures"
import { oneStep } from "../core/presentation/edit/commands/batch"

// Cell borders, vertical alignment, text direction and margins: the Borders presets' ops (shared edges set on both
// cells), and each property written to and read back from PPTX (a:tcPr) and ODP (table-cell properties), and carried
// on the table layer the Table tab reads.

const TARGET: ShapeRef = { slide: { part: "s" } as never, id: 3 }
const PEN: LineProps = { w: 12_700, fill: { kind: "solid", color: { kind: "srgb", rgb: "FF0000" } } }

function grid(rows: number, cols: number, merged: readonly { r: number; c: number; rows: number; cols: number }[] = []): TableShape {
	const areas: { r: number; c: number; rows: number; cols: number }[] = [...merged]
	const covered = (r: number, c: number): boolean =>
		merged.some(area => r >= area.r && r < area.r + area.rows && c >= area.c && c < area.c + area.cols)

	for (let r = 0; r < rows; r++) for (let c = 0; c < cols; c++) if (!covered(r, c)) areas.push({ r, c, rows: 1, cols: 1 })

	return { grid: Array.from({ length: cols }, () => 1000), heights: Array.from({ length: rows }, () => 400), areas }
}

// Each op as "row,col,rows,cols: sides".
function summary(ops: readonly DeckOp[]): string[] {
	return ops.map(op => {
		if (op.family !== "table" || op.kind !== "setCellProps") throw new Error("not setCellProps")

		const range: CellRange = op.range

		return `${String(range.row)},${String(range.col)},${String(range.rows)},${String(range.cols)}: ${Object.keys(op.props.borders ?? {}).join(" ")}`
	})
}

describe("table borders presets", () => {
	it("sets a selected cell's outside borders and its neighbours' facing sides", () => {
		const ops = cellBordersOps(TARGET, grid(3, 3), { row: 1, col: 1, rows: 1, cols: 1 }, "outside", PEN)

		expect(summary(ops).sort()).toEqual(["0,1,1,1: b", "1,0,1,1: r", "1,1,1,1: t b l r", "1,2,1,1: l", "2,1,1,1: t"].sort())

		const first = ops[0]

		expect(first?.family === "table" && first.kind === "setCellProps" ? first.props.borders?.t : undefined).toEqual(PEN)
	})

	it("draws only the lines between the selected cells for inside borders, one op per cell", () => {
		const ops = cellBordersOps(TARGET, grid(2, 2), { row: 0, col: 0, rows: 2, cols: 2 }, "inside", PEN)

		expect(summary(ops).sort()).toEqual(["0,0,1,1: b r", "0,1,1,1: b l", "1,0,1,1: t r", "1,1,1,1: t l"].sort())
	})

	it("sets all borders of a range in one op, plus the facing sides around it", () => {
		const ops = cellBordersOps(TARGET, grid(3, 3), { row: 0, col: 0, rows: 2, cols: 2 }, "all", PEN)

		expect(summary(ops).sort()).toEqual(["0,0,2,2: t b l r", "0,2,1,1: l", "1,2,1,1: l", "2,0,1,1: t", "2,1,1,1: t"].sort())
	})

	it("removes every line and both diagonals for No Border", () => {
		const ops = cellBordersOps(TARGET, grid(1, 1), { row: 0, col: 0, rows: 1, cols: 1 }, "none", PEN)

		expect(ops).toEqual([
			{
				family: "table",
				kind: "setCellProps",
				target: TARGET,
				range: { row: 0, col: 0, rows: 1, cols: 1 },
				props: { borders: { t: "none", b: "none", l: "none", r: "none", tl2br: "none", bl2tr: "none" } }
			}
		])
	})

	it("mirrors left and right in a right-to-left table", () => {
		expect(summary(cellBordersOps(TARGET, grid(1, 2), { row: 0, col: 0, rows: 1, cols: 1 }, "left", PEN, true))).toEqual([
			"0,0,1,1: r",
			"0,1,1,1: l"
		])
		expect(summary(cellBordersOps(TARGET, grid(1, 2), { row: 0, col: 1, rows: 1, cols: 1 }, "left", PEN))).toEqual([
			"0,1,1,1: l",
			"0,0,1,1: r"
		])
	})

	it("finds a merged neighbour across the shared edge and keeps diagonals on the selection", () => {
		const shape = grid(2, 2, [{ r: 0, c: 0, rows: 1, cols: 2 }])

		expect(summary(cellBordersOps(TARGET, shape, { row: 1, col: 1, rows: 1, cols: 1 }, "top", PEN))).toEqual([
			"1,1,1,1: t",
			"0,0,1,2: b"
		])
		expect(summary(cellBordersOps(TARGET, shape, { row: 1, col: 0, rows: 1, cols: 2 }, "tl2br", PEN))).toEqual(["1,0,1,2: tl2br"])
	})
})

describe("table cell text layout codes", () => {
	it("packs each anchor and direction and reads them back", () => {
		for (const anchor of ["t", "ctr", "b"] as const)
			for (const [vert, direction] of [
				[undefined, "horz"],
				["horz", "horz"],
				["vert", "vert"],
				["vert270", "vert270"],
				["eaVert", "other"]
			] as const)
				expect(cellTextOf(cellTextCode(anchor, vert))).toEqual({ anchor, direction })
	})
})

const EDIT = { emit: emitPptx } as never

function tableOf(shape: ShapeNode | undefined): TableModel {
	if (shape?.frame?.kind !== "table") throw new Error("not a table")

	return shape.frame.table
}

describe("table cell format in a pptx deck", () => {
	it("writes borders, alignment, direction and margins to a:tcPr, shows them on the layer and reads them back", async () => {
		const h = await editHarness(tableDeck(), EDIT)
		const target = { slide: h.session.deck.slides[0] as never, id: 3 }
		const table = tableShapeOf(tableOf(shapeById((await h.slide(0)).shapes, 3)))

		if (table === undefined) throw new Error("no table shape")

		const first = { row: 0, col: 0, rows: 1, cols: 1 }
		const [borders] = oneStep(cellBordersOps(target, table, first, "outside", PEN))
		const wide = CELL_MARGIN_PRESETS.find(preset => preset.id === "wide")

		if (borders === undefined || wide === undefined) throw new Error("no ops")

		expect((await h.command(borders)).ok).toBe(true)
		expect((await h.command(cellPropsOp(target, table, first, { anchor: "b", vert: "vert270" }))).ok).toBe(true)

		const { id: _id, ...margins } = wide
		const last = await h.command(cellPropsOp(target, table, first, margins))

		expect(last.ok).toBe(true)

		const [render] = await viewCapability.render(h.context, [h.session.deck.slides[0] as never])
		const layer = render?.layers.find(each => each.role === "table" && each.table !== undefined)?.table

		expect(cellTextOf(layer?.cellText[0] ?? 0)).toEqual({ anchor: "b", direction: "vert270" })
		expect(cellTextOf(layer?.cellText[1] ?? 0)).toEqual({ anchor: "t", direction: "horz" })
		expect([...(layer?.margins.subarray(0, 4) ?? [])].map(px => Math.round(px * 9525))).toEqual([137160, 137160, 137160, 137160])

		const saved = await saveEdits(h, (last as { revision: number }).revision)
		const slide = text((await partsOf(saved)).get("ppt/slides/slide1.xml"))

		expect(slide).toContain(
			'<a:tcPr marL="137160" marR="137160" marT="137160" marB="137160" vert="vert270" anchor="b"><a:lnL w="12700"><a:solidFill><a:srgbClr val="FF0000"/></a:solidFill></a:lnL>'
		)

		const reopened = tableOf(shapeById((await (await editHarness(saved, EDIT)).slide(0)).shapes, 3))

		expect(reopened.rows[0]?.cells[0]?.props).toMatchObject({ anchor: "b", vert: "vert270", marL: 137160, borders: { t: PEN, r: PEN } })
		// The neighbours' facing sides.
		expect(reopened.rows[0]?.cells[1]?.props?.borders?.l).toEqual(PEN)
		expect(reopened.rows[1]?.cells[0]?.props?.borders?.t).toEqual(PEN)
	})
})

const ODP_TABLE =
	'<draw:frame draw:name="Table" svg:x="2cm" svg:y="4cm" svg:width="8cm" svg:height="2cm">' +
	'<table:table table:template-name="default">' +
	'<table:table-column table:style-name="co1" table:number-columns-repeated="2"/>' +
	'<table:table-row table:style-name="ro1"><table:table-cell><text:p>A1</text:p></table:table-cell><table:table-cell table:style-name="ce1"><text:p>B1</text:p></table:table-cell></table:table-row>' +
	"</table:table></draw:frame>"

const ODP_AUTOMATIC =
	'<style:style style:name="co1" style:family="table-column"><style:table-column-properties style:column-width="4cm"/></style:style>' +
	'<style:style style:name="ro1" style:family="table-row"><style:table-row-properties style:row-height="1cm"/></style:style>' +
	'<style:style style:name="ce1" style:family="table-cell"><style:table-cell-properties style:rotation-angle="90" style:diagonal-bl-tr="0.035cm solid #0000ff"/></style:style>'

describe("table cell format in an odp deck", () => {
	it("reads a cell's rotation and diagonals, and writes direction, diagonals and margins back", async () => {
		const opened = await openOdpDeck(
			odpBytes({ automatic: ODP_AUTOMATIC, body: `<draw:page draw:name="One" draw:master-page-name="M">${ODP_TABLE}</draw:page>` })
		)
		const node = slideAt(opened, 0)
		const shape = shapeNamed(node, "Table")
		const source = tableOf(shape)

		expect(source.rows[0]?.cells[1]?.props).toMatchObject({ vert: "vert270", borders: { bl2tr: { fill: { kind: "solid" } } } })

		const apply = odpApplier(opened)

		expect(
			apply({
				family: "table",
				kind: "setCellProps",
				target: { slide: node.ref, id: shape.id },
				range: { row: 0, col: 0, rows: 1, cols: 1 },
				props: { vert: "vert", marL: 0, marT: 45720, borders: { tl2br: PEN } }
			})
		).toBeUndefined()

		const { outcome, bytes } = await saveDeck(opened, changes())

		expect(outcome).toMatchObject({ kind: "written" })

		const content = text((await entriesOf(bytes)).get("content.xml"))

		expect(content).toMatch(/style:rotation-angle="270"/u)
		expect(content).toMatch(/style:diagonal-tl-br="[^"]*solid #ff0000"/u)

		const reopened = tableOf(shapeNamed(slideAt(await openOdpDeck(bytes), 0), "Table"))
		const props = reopened.rows[0]?.cells[0]?.props

		expect(props).toMatchObject({
			vert: "vert",
			marL: 0,
			borders: { tl2br: { fill: { kind: "solid", color: { kind: "srgb", rgb: "FF0000" } } } }
		})
		expect(Math.abs((props?.marT ?? 0) - 45720)).toBeLessThan(500)
		expect(reopened.rows[0]?.cells[1]?.props).toMatchObject({ vert: "vert270" })
	})

	it("saves a cell turned back to horizontal, or given a direction ODF holds as a plain turn", async () => {
		// The second cell of the source is turned.
		for (const [col, vert, reads] of [
			[0, "horz", undefined],
			[1, "horz", undefined],
			[0, "eaVert", "vert"],
			[1, "mongolianVert", "vert"]
		] as const) {
			const opened = await openOdpDeck(
				odpBytes({
					automatic: ODP_AUTOMATIC,
					body: `<draw:page draw:name="One" draw:master-page-name="M">${ODP_TABLE}</draw:page>`
				})
			)
			const node = slideAt(opened, 0)
			const target = { slide: node.ref, id: shapeNamed(node, "Table").id }

			expect(
				odpApplier(opened)({
					family: "table",
					kind: "setCellProps",
					target,
					range: { row: 0, col, rows: 1, cols: 1 },
					props: { vert }
				})
			).toBeUndefined()

			const { outcome, bytes } = await saveDeck(opened, changes())

			expect(outcome, `${String(col)} ${vert}`).toMatchObject({ kind: "written" })

			const reopened = tableOf(shapeNamed(slideAt(await openOdpDeck(bytes), 0), "Table"))

			expect(reopened.rows[0]?.cells[col]?.props?.vert, `${String(col)} ${vert}`).toBe(reads)
		}
	})
})
