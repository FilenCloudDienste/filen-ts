import { describe, expect, it } from "vitest"
import { drawingTheme } from "../core/drawingml/color"
import { DrawingList, ItemFloat, ItemInt, rgbaHex } from "../core/drawingml/displayList"
import { D, drawingReader } from "../core/drawingml/reader"
import type { LineProps, TableCell, TableCellProps, TableModel } from "../core/presentation/model"
import { renderTable } from "../core/presentation/render/table"
import { NS, THEME, THEME_PART, body, renderServices } from "./fixtures/presentation/renderDeck"

// Edges two cells share (a:tcPr lines §21.1.3.17, a:tcBdr §20.1.4.2.20): one line is drawn, a cell's own before the
// style's, a later style region's before an earlier one's, else the wider. And a table style's background (a:tblBg).

const EMU = 9525
const SLIDE_PART = "/ppt/slides/slide1.xml"
const STYLES_PART = "/ppt/tableStyles.xml"
const THEMED_STYLE_1 = "{3C2FFA5D-87B4-456A-9821-1D502468CF0F}"
const NO_FLAGS = { firstRow: false, lastRow: false, firstCol: false, lastCol: false, bandRow: false, bandCol: false }
const SCHEME: Readonly<Record<string, string>> = { lt1: "FFFFFF", dk1: "000000", accent1: "4472C4" }

const line = (rgb: string, px: number): LineProps => ({ w: px * EMU, fill: { kind: "solid", color: { kind: "srgb", rgb } } })
const styleLine = (side: string, rgb: string, px: number, attributes = ""): string =>
	`<a:${side}><a:ln w="${String(px * EMU)}"${attributes}><a:solidFill><a:srgbClr val="${rgb}"/></a:solidFill></a:ln></a:${side}>`
const region = (name: string, borders: string): string => `<a:${name}><a:tcStyle><a:tcBdr>${borders}</a:tcBdr></a:tcStyle></a:${name}>`
const styles = (content: string): string =>
	`<a:tblStyleLst ${NS} def="{S}"><a:tblStyle styleId="{S}" styleName="T">${content}</a:tblStyle></a:tblStyleLst>`

function tableOf(rows: TableCell[][], grid: number[], flags: Partial<TableModel["flags"]> = {}, styleId = "{S}"): TableModel {
	return { grid: grid.map(px => px * EMU), rows: rows.map(cells => ({ h: 10 * EMU, cells })), flags: { ...NO_FLAGS, ...flags }, styleId }
}

const plain = (): TableCell => ({ text: body("") })
const typed = (borders: NonNullable<TableCellProps["borders"]>): TableCell => ({ ...plain(), props: { borders } })

function render(table: TableModel, parts: Record<string, string> = {}, part?: string): DrawingList {
	const { services } = renderServices({ parts: { [THEME_PART]: THEME, ...parts } }, { textHeight: 0 })
	const document = services.xml(STYLES_PART)

	return renderTable({
		table,
		context: {
			list: new DrawingList(),
			theme: drawingTheme(services.xml(THEME_PART), name => SCHEME[name]),
			images: () => undefined,
			effects: false
		},
		services,
		part,
		tableStyles: document === undefined ? undefined : { document, part: STYLES_PART },
		textHeight: () => 0
	}).list
}

// The stroked lines in drawing order: "x1,y1 x2,y2 colour width".
function lines(list: DrawingList): string[] {
	const out: string[] = []

	for (let item = 0; item < list.itemCount; item++) {
		const stroke = list.strokes[list.itemInts[item * 10 + ItemInt.STROKE] ?? -1]
		const paint = stroke === undefined ? undefined : list.paints[stroke.paint]
		const at = list.itemInts[item * 10 + ItemInt.FIRST_COORD] ?? 0
		const [x1, y1, x2, y2] = [0, 1, 2, 3].map(offset => String(Math.round(list.coords[at + offset] ?? Number.NaN)))

		if (stroke !== undefined && paint?.kind === "solid")
			out.push(`${x1 ?? ""},${y1 ?? ""} ${x2 ?? ""},${y2 ?? ""} ${rgbaHex(paint.color)} ${stroke.width.toFixed(2)}`)
	}

	return out
}

const on = (all: readonly string[], segment: string): string[] => all.filter(text => text.startsWith(`${segment} `))

describe("shared table borders", () => {
	it("keeps Themed Style 1's header rule clear of the next row's inside line", () => {
		const table = tableOf([[plain()], [plain()], [plain()]], [20], { firstRow: true }, THEMED_STYLE_1)
		const drawn = lines(render(table))

		expect(on(drawn, "0,10 20,10")).toEqual(["0,10 20,10 FFFFFF 1.33"])
		expect(on(drawn, "0,20 20,20")).toEqual(["0,20 20,20 4472C4 0.67"])
	})

	it("draws a cell's own a:lnB over the next row's style line", () => {
		const slide =
			`<p:sld ${NS}><a:tbl><a:tr><a:tc><a:tcPr><a:lnB w="${String(6 * EMU)}"><a:solidFill><a:srgbClr val="FF0000"/></a:solidFill></a:lnB>` +
			"</a:tcPr></a:tc></a:tr></a:tbl></p:sld>"
		const parts = { [SLIDE_PART]: slide, [STYLES_PART]: styles(region("wholeTbl", styleLine("insideH", "00FF00", 1))) }
		const document = renderServices({ parts }).services.xml(SLIDE_PART)

		if (document === undefined) throw new Error("no slide")

		const reader = drawingReader(document)
		const tc = reader.child(reader.child(reader.child(document.documentElement(), D.A, "tbl"), D.A, "tr"), D.A, "tc")
		const own: TableCell = { ...plain(), src: { format: "pptx", part: SLIDE_PART, node: tc, epoch: 0 } }

		expect(lines(render(tableOf([[own], [plain()]], [20]), parts, SLIDE_PART))).toEqual(["0,10 20,10 FF0000 6.00"])
	})

	it("draws a narrow own line alone, whichever cell sets it, not over the wide style line", () => {
		const parts = {
			[STYLES_PART]: styles(
				region("wholeTbl", styleLine("insideH", "00FF00", 1)) + region("firstRow", styleLine("bottom", "0000FF", 4))
			)
		}
		const flags = { firstRow: true }

		expect(lines(render(tableOf([[plain()], [typed({ t: line("FF0000", 1) })]], [20], flags), parts))).toEqual([
			"0,10 20,10 FF0000 1.00"
		])
		expect(lines(render(tableOf([[typed({ b: line("FF0000", 1) })], [plain()]], [20], flags), parts))).toEqual([
			"0,10 20,10 FF0000 1.00"
		])
	})

	it("resolves a shared vertical edge, mirrored in a right-to-left table", () => {
		const parts = { [STYLES_PART]: styles(region("wholeTbl", styleLine("insideV", "00FF00", 2))) }
		const rows = [[typed({ r: line("FF0000", 1) }), plain(), plain()]]

		expect(lines(render(tableOf(rows, [10, 30, 20]), parts))).toEqual(["40,0 40,10 00FF00 2.00", "10,0 10,10 FF0000 1.00"])
		expect(lines(render(tableOf(rows, [10, 30, 20], { rtl: true }), parts))).toEqual([
			"20,0 20,10 00FF00 2.00",
			"50,0 50,10 FF0000 1.00"
		])
	})

	it("ranks a line by the region that gave it: the header over a band, a band over the whole table", () => {
		const parts = {
			[STYLES_PART]: styles(
				region("wholeTbl", styleLine("insideH", "111111", 4)) +
					region("band1H", styleLine("top", "222222", 3) + styleLine("bottom", "222222", 3)) +
					region("firstRow", styleLine("bottom", "333333", 1))
			)
		}
		// A header without a bottom line of its own ranks no higher than the region its cells take one from.
		const bare = { [STYLES_PART]: parts[STYLES_PART].replace(styleLine("bottom", "333333", 1), "") }
		const table = tableOf([[plain()], [plain()], [plain()]], [20], { firstRow: true, bandRow: true })

		expect(lines(render(table, parts)).sort()).toEqual(["0,10 20,10 333333 1.00", "0,20 20,20 222222 3.00"])
		expect(lines(render(table, bare)).sort()).toEqual(["0,10 20,10 222222 3.00", "0,20 20,20 222222 3.00"])
	})

	it("takes the wider line of a tie, then the later one", () => {
		const pair = (first: LineProps, second: LineProps): string[] =>
			lines(render({ ...tableOf([[typed({ b: first })], [typed({ t: second })]], [20]), styleId: "" }))

		expect(pair(line("FF0000", 3), line("0000FF", 1))).toEqual(["0,10 20,10 FF0000 3.00"])
		expect(pair(line("FF0000", 1), line("0000FF", 3))).toEqual(["0,10 20,10 0000FF 3.00"])
		expect(pair(line("FF0000", 2), line("0000FF", 2))).toEqual(["0,10 20,10 0000FF 2.00"])
	})

	it("draws a merged cell's own line after the style lines it partly covers", () => {
		const parts = { [STYLES_PART]: styles(region("wholeTbl", styleLine("insideH", "00FF00", 1))) }
		const merged: TableCell = { ...typed({ b: line("FF0000", 6) }), gridSpan: 2 }
		const table = tableOf(
			[
				[merged, { ...plain(), hMerge: true }],
				[plain(), plain()]
			],
			[10, 10]
		)

		expect(lines(render(table, parts))).toEqual(["0,10 10,10 00FF00 1.00", "10,10 20,10 00FF00 1.00", "0,10 20,10 FF0000 6.00"])
	})

	it("keeps the neighbour's line at an own side set to none", () => {
		const parts = { [STYLES_PART]: styles(region("wholeTbl", styleLine("insideH", "00FF00", 1))) }

		expect(lines(render(tableOf([[typed({ b: "none" })], [plain()]], [20]), parts))).toEqual(["0,10 20,10 00FF00 1.00"])
	})
})

describe("table style background", () => {
	// Every filled rectangle: "x,y widthxheight colour".
	const boxes = (content: string): string[] => {
		const list = render(tableOf([[plain(), plain()]], [10, 10]), { [STYLES_PART]: styles(content) })
		const out: string[] = []

		for (let item = 0; item < list.itemCount; item++) {
			const paint = list.paints[list.itemInts[item * 10 + ItemInt.FILL] ?? -1]
			const box = [ItemFloat.X, ItemFloat.Y, ItemFloat.WIDTH, ItemFloat.HEIGHT].map(k => String(list.itemFloats[item * 10 + k]))

			if (paint?.kind === "solid") out.push(`${box.join(",")} ${rgbaHex(paint.color)}`)
		}

		return out
	}

	it("draws an a:tblBg's a:fill under the table", () => {
		expect(boxes('<a:tblBg><a:fill><a:solidFill><a:srgbClr val="112233"/></a:solidFill></a:fill></a:tblBg>')).toEqual([
			"0,0,20,10 112233"
		])
		expect(boxes("<a:tblBg><a:fill><a:noFill/></a:fill></a:tblBg>")).toEqual([])
	})

	it("draws an a:tblBg's a:fillRef in its colour", () => {
		expect(boxes('<a:tblBg><a:fillRef idx="1"><a:srgbClr val="112233"/></a:fillRef></a:tblBg>')).toEqual(["0,0,20,10 112233"])
	})
})
