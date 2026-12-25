import { describe, expect, it, vi } from "vitest"
import { MAX_COL_WIDTH } from "../core/sheet/sizes/sizes"
import {
	CellFlag,
	cellTileKey,
	TILE_ROWS,
	tileKey,
	tilePosition,
	type SheetAxis,
	type SheetRange,
	type SheetRenderStyle
} from "../core/sheet/protocol"
import { FormulaEvaluator } from "../core/sheet/cf/formula/evaluate"
import type { Slicing } from "../core/slicing"
import { inThreadSheetHost } from "../dom/sheet/host"
import { autofitSizes, MAX_FIT_INDICES } from "../react/sheet/autofit"
import { decoratorInset } from "../react/sheet/layers"
import { SheetGridModel } from "../react/sheet/model"
import { CF_ICON_DECORATOR } from "../react/sheet/overlays/cf"
import { BorderPainter } from "../react/sheet/paint/borders"
import { paintCells, TEXT_PADDING } from "../react/sheet/paint/cells"
import { PatternCache } from "../react/sheet/paint/patterns"
import { TextMeasurer } from "../react/sheet/paint/text"
import { DEFAULT_THEME } from "../react/sheet/theme"
import { entryOf, entryText, type GridTile } from "../react/sheet/tiles"
import { gridView } from "../react/sheet/view"
import { RecordingCanvas } from "./sheetGridCanvas"
import { buildFixture, IMMEDIATE } from "./sheetSessionFixtures"
import { STYLES as FILE_STYLES } from "./xlsxWriteFixtures"

// The explicit autofit's numbers: NaN where an index goes back to the default, a column's widest line plus its
// padding, a row's lines plus its padding, clamped, and at most MAX_FIT_INDICES indices. The recording canvas
// measures 0.55 of the font's pixel size per character; the default font is 11 pt (14.67 px, lines 18 px tall).

const SHEET = 0
const PLAIN = 0
const WRAP = 1
const JUSTIFY = 2
const UP = 3
const DOWN = 4
const SLANTED = 5
const STACKED = 6
const WRAP_UP = 7
const INDENTED = 8
const WRAP_INDENTED = 9
const STYLES: SheetRenderStyle[] = [
	{},
	{ wrap: true },
	{ align: "justify" },
	{ rotation: 90 },
	{ rotation: -90 },
	{ rotation: 45 },
	{ rotation: 255 },
	{ wrap: true, rotation: 90 },
	{ align: "right", indent: 2 },
	{ wrap: true, indent: 1 }
]
const DEFAULT_ROW = 20

interface Sample {
	readonly texts: readonly string[]
	readonly wraps?: readonly number[]
	// Each text's style; without, PLAIN or WRAP as `wraps` says.
	readonly styles?: readonly number[]
	readonly indices?: readonly number[]
}

// The width the recording canvas gives `chars` characters in the default font.
function measured(chars: number): number {
	return chars * 14.67 * 0.55
}

// A tile holding one cell, `text` in the wrapping style unless named.
function heldTile(row: number, col: number, text: string, style = WRAP, flags = 0): GridTile {
	return {
		key: tileKey(SHEET, 0, 0),
		sheet: SHEET,
		tileRow: 0,
		tileCol: 0,
		version: 0,
		count: 1,
		positions: Uint16Array.of(tilePosition(row, col)),
		texts: Int32Array.of(0),
		inputs: Int32Array.of(-1),
		styles: Uint32Array.of(style),
		flags: Uint32Array.of(flags),
		strings: [text]
	}
}

// A model whose session answers fitSample from `samples` by index (nothing sampled for the rest), drawn at `scale`
// with every column `colWidth` px wide at 100 %.
function fakeModel(
	samples: ReadonlyMap<number, Sample>,
	options: { tiles?: GridTile[]; merges?: SheetRange[]; colWidth?: number; scale?: number } = {}
) {
	const held = new Map((options.tiles ?? []).map(tile => [tile.key, tile]))
	const scale = options.scale ?? 1
	const query = vi.fn((_type: "fitSample", request: { readonly index: number }) => {
		const sample = samples.get(request.index)
		const texts = sample?.texts ?? []

		return Promise.resolve({
			texts,
			styles: Uint32Array.from(texts, (_, i) => sample?.styles?.[i] ?? ((sample?.wraps?.[i] ?? 0) !== 0 ? WRAP : PLAIN)),
			wraps: Uint8Array.from(texts, (_, i) => sample?.wraps?.[i] ?? 0),
			indices: Uint32Array.from(texts, (_, i) => sample?.indices?.[i] ?? 0)
		})
	})
	const model = {
		session: { query },
		tiles: { peek: (key: number) => held.get(key) },
		style: (index: number) => STYLES[index] ?? STYLES[0],
		hasStyle: (index: number) => index < STYLES.length,
		layout: () => ({ rows: { defaultSize: DEFAULT_ROW }, merges: [] }),
		merges: () => options.merges ?? [],
		axes: () => ({ cols: { size: () => (options.colWidth ?? 64) * scale }, scale })
	} as unknown as SheetGridModel

	return { model, query }
}

async function fit(model: SheetGridModel, axis: SheetAxis, indices: readonly number[]): Promise<number[]> {
	const fitted = await autofitSizes(model, SHEET, axis, indices, new TextMeasurer(new RecordingCanvas()), "sans-serif")

	return Array.from(fitted.sizes)
}

// A sheet opened in a real session, the tiles at `coordinates` held.
async function openSheet(body: string, styles: string, coordinates: readonly number[], slicing: Slicing = IMMEDIATE) {
	let model: SheetGridModel | null = null
	const opened = await inThreadSheetHost().open(
		buildFixture({ sheets: [{ name: "One", body }], styles }),
		{ kind: "xlsx", slicing },
		event => model?.handleEvent(event)
	)

	if (opened.kind !== "opened") throw new Error(opened.kind)

	const grid = new SheetGridModel({ source: opened.session, edit: opened.session, info: opened.info })
	const sheet = opened.info.activeSheet

	model = grid
	await vi.waitFor(() => expect(grid.layout(sheet)).not.toBeNull())
	await grid.load(sheet, coordinates)

	return { model: grid, sheet, close: () => opened.session.close() }
}

// Fits the columns and paints the sheet as they then are.
async function fitAndPaint(model: SheetGridModel, sheet: number, cols: readonly number[]): Promise<RecordingCanvas> {
	const fitted = await autofitSizes(model, sheet, "cols", cols, new TextMeasurer(new RecordingCanvas()), "sans-serif")

	await model.resize(sheet, "cols", fitted.indices, fitted.sizes)

	const layout = model.layout(sheet)
	const axes = model.axes(sheet)

	if (layout === null || axes === null) throw new Error("no layout")

	const canvas = new RecordingCanvas()

	paintCells(
		{ canvas, measurer: new TextMeasurer(canvas), borders: new BorderPainter(canvas), patterns: new PatternCache(() => null) },
		{
			model,
			sheet,
			layout,
			view: gridView(axes, layout, { top: 0, left: 0 }, 1000, 1000),
			theme: DEFAULT_THEME,
			scale: axes.scale,
			pixelRatio: 1,
			inset: decoratorInset([CF_ICON_DECORATOR])
		}
	)

	return canvas
}

describe("autofitSizes", () => {
	it("gives NaN to an index with nothing sampled, on either axis", async () => {
		const { model } = fakeModel(new Map())

		expect(await fit(model, "cols", [0, 3])).toEqual([Number.NaN, Number.NaN])
		expect(await fit(model, "rows", [0, 3])).toEqual([Number.NaN, Number.NaN])
	})

	it("fits a column to its widest line and the cell padding, clamped to the widest column", async () => {
		const { model } = fakeModel(
			new Map([
				[0, { texts: ["ab", "abcd"] }],
				[1, { texts: ["ab\nabcdef"], wraps: [1] }],
				[2, { texts: ["x".repeat(400)] }]
			])
		)

		expect(await fit(model, "cols", [0, 1, 2])).toEqual([
			Math.ceil(measured(4)) + 2 * TEXT_PADDING + 2,
			Math.ceil(measured(6)) + 2 * TEXT_PADDING + 2,
			MAX_COL_WIDTH
		])
	})

	it("fits no row to the wrapped or turned text of a hidden column, its tile held or not", async () => {
		const samples = new Map([
			[0, { texts: ["one\ntwo\nthree"], wraps: [1] }],
			[1, { texts: ["a turned text"], styles: [UP] }],
			[2, { texts: ["stacked"], styles: [STACKED] }]
		])
		const tiles = [heldTile(0, 0, "one\ntwo\nthree")]
		const none = [Number.NaN, Number.NaN, Number.NaN]

		expect(await fit(fakeModel(samples, { tiles, colWidth: 0 }).model, "rows", [0, 1, 2])).toEqual(none)
		expect(await fit(fakeModel(samples, { colWidth: 0 }).model, "rows", [0, 1, 2])).toEqual(none)
	})

	it("ignores the line breaks of a text that does not wrap when fitting a column", async () => {
		const { model } = fakeModel(new Map([[0, { texts: ["ab\ncd"] }]]))

		expect(await fit(model, "cols", [0])).toEqual([Math.ceil(measured(4)) + 2 * TEXT_PADDING + 2])
	})

	it("adds each text's own indent to its column's width, on every line", async () => {
		const { model } = fakeModel(
			new Map([
				[0, { texts: ["abcd"], styles: [INDENTED] }],
				[1, { texts: ["ab\nabcdef"], styles: [WRAP_INDENTED] }],
				// The indent of a short text does not widen the column past a longer one's.
				[2, { texts: ["x".repeat(20), "abcd"], styles: [PLAIN, INDENTED] }]
			])
		)

		expect(await fit(model, "cols", [0, 1, 2])).toEqual([
			Math.ceil(measured(4 + 2 * 3)) + 2 * TEXT_PADDING + 2,
			Math.ceil(measured(6 + 3)) + 2 * TEXT_PADDING + 2,
			Math.ceil(measured(20)) + 2 * TEXT_PADDING + 2
		])
	})

	it("leaves a held cell's conditional format icon its room, in its column's width and its row's wrapping", async () => {
		const text = "aaaa bbbb"
		const samples = new Map([[0, { texts: [text], wraps: [1] }]])
		const plain = fakeModel(samples, { tiles: [heldTile(0, 0, text)], colWidth: 90 })
		const icon = fakeModel(samples, { tiles: [heldTile(0, 0, text, WRAP, CellFlag.CF_ICON)], colWidth: 90 })
		const inset = CF_ICON_DECORATOR.inset ?? 0

		expect(inset).toBeGreaterThan(0)
		expect(await fit(icon.model, "cols", [0])).toEqual([Math.ceil(measured(9) + inset) + 2 * TEXT_PADDING + 2])
		// 72.6 px of text in 83 px, or in 65 px beside the icon.
		expect(await fit(plain.model, "rows", [0])).toEqual([Number.NaN])
		expect(await fit(icon.model, "rows", [0])).toEqual([2 * 18 + 2])
	})

	it("fits a column to the icon alone where a conditional format hides the value", async () => {
		const sample = { texts: ["1234567.89"], styles: [INDENTED] }
		const tiles = [heldTile(0, 0, "", INDENTED, CellFlag.CF_ICON)]
		const { model } = fakeModel(new Map([[0, sample]]), { tiles })
		// Hidden with nothing drawn in its place: as an empty column.
		const bare = fakeModel(new Map([[0, sample]]), { tiles: [heldTile(0, 0, "", INDENTED)] })

		expect(await fit(model, "cols", [0])).toEqual([Math.ceil(CF_ICON_DECORATOR.inset ?? 0) + 2 * TEXT_PADDING + 2])
		expect(await fit(bare.model, "cols", [0])).toEqual([Number.NaN])
	})

	it("fits columns wide enough for their indented numbers and those beside an icon to be drawn", async () => {
		const styles = FILE_STYLES.replace('<cellXfs count="2">', '<cellXfs count="4">').replace(
			"</cellXfs>",
			'<xf numFmtId="2" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>' +
				'<xf numFmtId="2" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1" applyAlignment="1">' +
				'<alignment horizontal="right" indent="2"/></xf></cellXfs>'
		)
		const cells = [2, 3, 2].map((style, col) => `<c r="${"ABC"[col] ?? ""}1" s="${String(style)}"><v>1234567.89</v></c>`).join("")
		const body =
			`<sheetData><row r="1">${cells}</row></sheetData><conditionalFormatting sqref="C1"><cfRule type="iconSet" priority="1">` +
			'<iconSet iconSet="3Arrows"><cfvo type="percent" val="0"/><cfvo type="percent" val="33"/><cfvo type="percent" val="67"/></iconSet>' +
			"</cfRule></conditionalFormatting>"
		const { model, sheet, close } = await openSheet(body, styles, [0, 0])
		const canvas = await fitAndPaint(model, sheet, [0, 1, 2])
		const axes = model.axes(sheet)

		if (axes === null) throw new Error("no axes")

		expect(axes.cols.size(1)).toBeGreaterThan(axes.cols.size(0))
		expect(axes.cols.size(2)).toBeGreaterThan(axes.cols.size(0))
		expect(canvas.texts()).toEqual(["1234567.89", "1234567.89", "1234567.89"])
		close()
	})

	it("fits a column to the number format a conditional format shows", async () => {
		const styles = `${FILE_STYLES}<dxfs count="1"><dxf><numFmt numFmtId="170" formatCode="&quot;USD &quot;#,##0.00"/></dxf></dxfs>`
		const body =
			'<sheetData><row r="1"><c r="A1"><v>1234561.89</v></c></row></sheetData><conditionalFormatting sqref="A1">' +
			'<cfRule type="cellIs" dxfId="0" priority="1" operator="greaterThan"><formula>0</formula></cfRule></conditionalFormatting>'
		const { model, sheet, close } = await openSheet(body, styles, [0, 0])

		expect((await fitAndPaint(model, sheet, [0])).texts()).toEqual(["USD 1,234,561.89"])
		close()
	})

	it("fits it to a number format that shows on one row of many, on screen or not", async () => {
		// Equal lengths past the sample's 32: a row's place does not tell which one the rule holds on.
		const rows = 300
		const styles = `${FILE_STYLES}<dxfs count="1"><dxf><numFmt numFmtId="170" formatCode="&quot;USD &quot;#,##0.00"/></dxf></dxfs>`
		const cell = (row: number): string => {
			const value = (large: number): string => String(row === large ? 9234567 : 1234561)

			return `<row r="${String(row)}"><c r="A${String(row)}"><v>${value(46)}</v></c><c r="B${String(row)}"><v>${value(290)}</v></c></row>`
		}
		const body =
			`<sheetData>${Array.from({ length: rows }, (_, k) => cell(k + 1)).join("")}</sheetData>` +
			`<conditionalFormatting sqref="A1:B${String(rows)}"><cfRule type="cellIs" dxfId="0" priority="1" operator="greaterThan">` +
			"<formula>5000000</formula></cfRule></conditionalFormatting>"
		const { model, sheet, close } = await openSheet(body, styles, [0, 0])
		const canvas = await fitAndPaint(model, sheet, [0, 1])
		const axes = model.axes(sheet)

		expect(canvas.texts()).toContain("USD 9,234,567.00")
		expect(axes?.cols.size(0)).toBe(Math.ceil(measured("USD 9,234,567.00".length)) + 2 * TEXT_PADDING + 2)
		// Its row's tile was never held.
		expect(axes?.cols.size(1)).toBe(axes?.cols.size(0))
		close()
	})

	// Numbers down columns A, B, ... from row 1, under each column's conditional formatting rules.
	const DXFS =
		'<dxfs count="3"><dxf><font><color rgb="FFFF0000"/></font></dxf><dxf><numFmt numFmtId="170" formatCode="&quot;USD &quot;#,##0.00"/></dxf>' +
		'<dxf><numFmt numFmtId="171" formatCode="0.000"/></dxf></dxfs>'
	const numbers = (rows: number, rules: readonly string[]): string =>
		`<sheetData>${Array.from(
			{ length: rows },
			(_, k) =>
				`<row r="${String(k + 1)}">${rules.map((_rule, col) => `<c r="${"ABCDEFGHIJ"[col] ?? ""}${String(k + 1)}"><v>${String(k + 1)}</v></c>`).join("")}</row>`
		).join("")}</sheetData>${rules
			.map((rule, col) => {
				const name = "ABCDEFGHIJ"[col] ?? ""

				return `<conditionalFormatting sqref="${name}1:${name}${String(rows)}">${rule.replaceAll("@", name)}</conditionalFormatting>`
			})
			.join("")}`
	const above = (dxf: number, priority: number, limit: number, stop = false): string =>
		`<cfRule type="cellIs" dxfId="${String(dxf)}" priority="${String(priority)}"${stop ? ' stopIfTrue="1"' : ""} operator="greaterThan">` +
		`<formula>${String(limit)}</formula></cfRule>`
	const formula = (dxf: number, priority: number, text: string, stop = false): string =>
		`<cfRule type="expression" dxfId="${String(dxf)}" priority="${String(priority)}"${stop ? ' stopIfTrue="1"' : ""}><formula>${text}</formula></cfRule>`
	const bar = (priority: number, shown: boolean): string =>
		`<cfRule type="dataBar" priority="${String(priority)}"><dataBar${shown ? "" : ' showValue="0"'}><cfvo type="min"/><cfvo type="max"/>` +
		'<color rgb="FF638EC6"/></dataBar></cfRule>'
	const icons = (priority: number, shown: boolean): string =>
		`<cfRule type="iconSet" priority="${String(priority)}"><iconSet iconSet="3Arrows"${shown ? "" : ' showValue="0"'}>` +
		'<cfvo type="percent" val="0"/><cfvo type="percent" val="33"/><cfvo type="percent" val="67"/></iconSet></cfRule>'
	const sampled = async (model: SheetGridModel, sheet: number, index: number, fitted?: number) =>
		model.session.query("fitSample", { sheet, axis: "cols", index, limit: 1024, ...(fitted !== undefined && { fitted }) })

	it("samples the texts the tiles show, whatever rules decide them", async () => {
		const rules = [
			above(1, 1, 5),
			above(1, 1, 8) + above(2, 2, 4),
			above(0, 1, 5) + above(1, 2, 2),
			above(0, 1, 5, true) + above(1, 2, 2),
			above(1, 1, 2) + above(0, 2, 5, true),
			bar(1, false) + above(1, 2, 2),
			above(1, 1, 2) + icons(2, false),
			bar(1, true) + bar(2, false) + above(1, 3, 2),
			above(0, 1, 5, true) + icons(2, false) + above(1, 3, 2),
			formula(0, 1, "NOSUCHFUNCTION(@1)") + above(1, 2, 5)
		]
		const { model, sheet, close } = await openSheet(numbers(12, rules), `${FILE_STYLES}${DXFS}`, [0, 0])
		const tile = model.tiles.peek(cellTileKey(sheet, 0, 0))

		if (tile === undefined) throw new Error("no tile")

		const counts: number[] = []

		for (const col of rules.keys()) {
			const sample = await sampled(model, sheet, col)
			const texts = new Map(sample.texts.map((text, i) => [sample.indices[i], text]))
			const shown = Array.from({ length: 12 }, (_, row) => entryText(tile, entryOf(tile, row, col)))

			// The value a rule hides is sampled as the cell's own text.
			expect([...Array(12).keys()].map(row => texts.get(row))).toEqual(
				shown.map((text, row) => (text === "" ? String(row + 1) : text))
			)
			counts.push(shown.filter(text => text.startsWith("USD")).length)
		}

		expect(counts).toEqual([7, 4, 10, 3, 10, 0, 0, 10, 0, 7])
		close()
	})

	it("calculates only the rules that decide a text", async () => {
		const repeats = "COUNTIF(@$1:@1,@1)&gt;0"
		const rules = [formula(0, 1, repeats) + above(1, 2, 5), formula(0, 1, repeats, true) + above(1, 2, 5), formula(0, 1, repeats)]
		const { model, sheet, close } = await openSheet(numbers(40, rules), `${FILE_STYLES}${DXFS}`, [0, 0])
		const calculate = vi.spyOn(FormulaEvaluator.prototype, "calculate")
		const calculated = async (col: number): Promise<number> => {
			calculate.mockClear()
			await sampled(model, sheet, col)

			return calculate.mock.calls.filter(([text]) => text.startsWith("COUNTIF")).length
		}

		try {
			expect([await calculated(0), await calculated(1), await calculated(2)]).toEqual([0, 40, 0])
		} finally {
			calculate.mockRestore()
			close()
		}
	})

	it("measures the cells' own texts past the time it gives the rules, which an autofit's columns share", async () => {
		// Each look at the clock is a millisecond.
		let ms = 0
		const clock: Slicing = { sliceMs: Number.POSITIVE_INFINITY, now: () => ms++, pause: () => Promise.resolve() }
		const { model, sheet, close } = await openSheet(
			numbers(600, [above(1, 1, 0), above(1, 2, 0), above(0, 3, 0)]),
			`${FILE_STYLES}${DXFS}`,
			[0, 0],
			clock
		)
		const formatted = async (fitted?: number): Promise<number> => {
			const { texts } = await sampled(model, sheet, 0, fitted)

			expect(texts.length).toBe(600)

			return texts.filter(text => text.startsWith("USD")).length
		}

		// Two columns have number formats: the others an autofit measures take none of the time.
		expect([await formatted(), await formatted(2), await formatted(1024)]).toEqual([499, 249, 249])
		close()
	})

	it("fits a few used columns to their conditional number formats when the whole sheet is fitted", async () => {
		const rows = 3000
		const cols = ["A", "B", "C", "D", "E"]
		const row = (r: number): string =>
			`<row r="${String(r)}">${cols.map(col => `<c r="${col}${String(r)}"><v>${r === rows ? "9234567" : "1234561"}</v></c>`).join("")}</row>`
		const body =
			`<sheetData>${Array.from({ length: rows }, (_, k) => row(k + 1)).join("")}</sheetData>` +
			`<conditionalFormatting sqref="A1:E${String(rows)}">${above(1, 1, 5000000)}</conditionalFormatting>`
		// The time is the test's own: it moves with each look at the clock, not with the machine.
		let ms = 0
		const clock: Slicing = { sliceMs: Number.POSITIVE_INFINITY, now: () => (ms += 0.01), pause: () => Promise.resolve() }
		const { model, sheet, close } = await openSheet(body, `${FILE_STYLES}${DXFS}`, [0, 0], clock)
		const all = Array.from({ length: MAX_FIT_INDICES }, (_, index) => index)
		const { sizes } = await autofitSizes(model, sheet, "cols", all, new TextMeasurer(new RecordingCanvas()), "sans-serif")
		const width = Math.ceil(measured("USD 9,234,567.00".length)) + 2 * TEXT_PADDING + 2

		expect([...sizes.slice(0, 6)]).toEqual([width, width, width, width, width, Number.NaN])
		close()
	})

	// Rows of hidden numbers longer than every shown text, more than one sample holds: a header above and a number below.
	async function hiddenRows(rows: number) {
		const styles = FILE_STYLES.replace('<cellXfs count="2">', '<cellXfs count="3">').replace(
			"</cellXfs>",
			'<xf numFmtId="2" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/></cellXfs>'
		)
		const last = rows + 2
		const row = (r: number, cells: string): string => `<row r="${String(r)}">${cells}</row>`
		const both = (r: number, value: string): string =>
			["A", "B"].map(col => `<c r="${col}${String(r)}" s="2"><v>${value}</v></c>`).join("")
		const header = ["Status", "Status", "Next"].map((text, col) => `<c r="${"ABC"[col] ?? ""}1" t="str"><v>${text}</v></c>`).join("")
		const body =
			`<sheetData>${row(1, header)}${Array.from({ length: rows }, (_, k) => row(k + 2, both(k + 2, "1234567.89"))).join("")}` +
			`${row(last, both(last, "98765.43"))}</sheetData>` +
			`<conditionalFormatting sqref="A2:A${String(rows + 1)}"><cfRule type="iconSet" priority="1"><iconSet iconSet="3Arrows" showValue="0">` +
			'<cfvo type="percent" val="0"/><cfvo type="percent" val="33"/><cfvo type="percent" val="67"/></iconSet></cfRule></conditionalFormatting>' +
			`<conditionalFormatting sqref="B2:B${String(rows + 1)}"><cfRule type="dataBar" priority="2"><dataBar showValue="0">` +
			'<cfvo type="min"/><cfvo type="max"/><color rgb="FF638EC6"/></dataBar></cfRule></conditionalFormatting>'
		const tiles = Array.from({ length: Math.ceil(last / TILE_ROWS) }, (_, tileRow) => [tileRow, 0]).flat()

		const opened = await openSheet(body, styles, tiles)
		const hidden = (r: number, col: number): boolean => {
			const tile = opened.model.tiles.peek(cellTileKey(opened.sheet, r, col))

			return tile !== undefined && entryText(tile, entryOf(tile, r, col)) === ""
		}

		// A long range's formats arrive after its tiles.
		await vi.waitFor(() => expect([1, rows].every(r => hidden(r, 0) && hidden(r, 1))).toBe(true))

		return opened
	}

	it("fits a column to the texts it shows when hidden values fill the sample", async () => {
		const { model, sheet, close } = await hiddenRows(40)
		const canvas = await fitAndPaint(model, sheet, [0, 1])
		const axes = model.axes(sheet)
		const shown = Math.ceil(measured(8)) + 2 * TEXT_PADDING + 2

		expect([axes?.cols.size(0), axes?.cols.size(1)]).toEqual([shown, shown])
		expect(canvas.texts()).toEqual(["Status", "Status", "Next", "98765.43", "98765.43"])
		close()
	})

	it("measures hidden values where they fill the largest sample, the shown texts being unknown", async () => {
		const { model, sheet, close } = await hiddenRows(1100)

		await fitAndPaint(model, sheet, [0, 1])

		const axes = model.axes(sheet)

		expect(axes?.cols.size(0)).toBeGreaterThanOrEqual(Math.ceil(measured(8)) + 2 * TEXT_PADDING + 2)
		expect(axes?.cols.size(1)).toBeGreaterThanOrEqual(Math.ceil(measured(8)) + 2 * TEXT_PADDING + 2)
		close()
	})

	it("gives NaN to a row whose fit is no taller than the default, and counts an unheld wrapped text's lines", async () => {
		const { model } = fakeModel(
			new Map([
				[0, { texts: ["one line"] }],
				// The tile of row 5000 is not held: its own three lines, 18 px each, and 2 px.
				[5000, { texts: ["a\nb\nc"], wraps: [1] }]
			])
		)

		expect(await fit(model, "rows", [0, 5000])).toEqual([Number.NaN, 56])
	})

	it("wraps a held cell at its column's width at 100 % under a zoom", async () => {
		// 100 px at 100 %, drawn 200 px wide at 200 %: two lines at 100 px, one at 200 px.
		const text = "aaaa bbbb cccc dddd"
		const samples = new Map([[0, { texts: [text], wraps: [1], indices: [0] }]])
		const { model } = fakeModel(samples, { tiles: [heldTile(0, 0, text)], colWidth: 100, scale: 2 })

		expect(await fit(model, "rows", [0])).toEqual([2 * 18 + 2])
	})

	it("fits no row to a merged cell's wrapped text", async () => {
		const samples = new Map([[0, { texts: ["a\nb\nc"], wraps: [1], indices: [1] }]])
		const { model } = fakeModel(samples, { merges: [{ startRow: 0, startCol: 1, endRow: 1, endCol: 2 }] })

		expect(await fit(model, "rows", [0])).toEqual([Number.NaN])
	})

	it("wraps justified text as the grid draws it, though the sample names no wrap", async () => {
		const text = "aaaa bbbb cccc dddd"
		const samples = new Map([[0, { texts: [text], styles: [JUSTIFY] }]])
		const { model } = fakeModel(samples, { tiles: [heldTile(0, 0, text, JUSTIFY)], colWidth: 100 })

		expect(await fit(model, "rows", [0])).toEqual([2 * 18 + 2])
	})

	it("fits a row to turned text's height and a column to its width, wrapped or not", async () => {
		const text = "Quarterly revenue"
		const samples = new Map([UP, DOWN, WRAP_UP, SLANTED].map((style, k) => [k, { texts: [text], styles: [style] }]))
		const { model } = fakeModel(samples, { tiles: [heldTile(2, 0, text, WRAP_UP)] })
		const rows = await fit(model, "rows", [0, 1, 2, 3])
		const cols = await fit(model, "cols", [0, 1, 2, 3])
		const upright = Math.ceil(measured(text.length)) + 2 * TEXT_PADDING
		const slanted = (measured(text.length) + 18) * Math.SQRT1_2

		expect(rows.slice(0, 3)).toEqual([upright, upright, upright])

		// About one line wide.
		for (const width of cols.slice(0, 3)) {
			expect(width).toBeGreaterThanOrEqual(18 + 2 * TEXT_PADDING)
			expect(width).toBeLessThanOrEqual(18 + 2 * TEXT_PADDING + 3)
		}

		expect(rows[3]).toBe(Math.ceil(slanted) + 2 * TEXT_PADDING)
		expect(cols[3]).toBe(Math.ceil(slanted) + 2 * TEXT_PADDING + 2)
	})

	it("draws turned text's line breaks as nothing, so they add no width to its row", async () => {
		const { model } = fakeModel(new Map([[0, { texts: ["abcdef\nghijkl"], wraps: [1], styles: [WRAP_UP] }]]))

		expect(await fit(model, "rows", [0])).toEqual([Math.ceil(measured(12)) + 2 * TEXT_PADDING])
	})

	it("fits stacked text to its characters, one per line", async () => {
		// A line break shows as nothing, and an astral character (two code units) is one. The widest is a column's width.
		const { model } = fakeModel(new Map([[0, { texts: ["ab\nc\u{1F600}"], styles: [STACKED] }]]))

		expect(await fit(model, "rows", [0])).toEqual([4 * 18 + 2])
		expect(await fit(model, "cols", [0])).toEqual([Math.ceil(measured(1)) + 2 * TEXT_PADDING + 2])
	})

	it("fits no row to a merged cell's turned text", async () => {
		const samples = new Map([[0, { texts: ["Quarterly revenue", "Stacked"], styles: [UP, STACKED], indices: [1, 1] }]])
		const { model } = fakeModel(samples, { merges: [{ startRow: 0, startCol: 1, endRow: 9, endCol: 1 }] })

		expect(await fit(model, "rows", [0])).toEqual([Number.NaN])
	})

	it("measures at most the first MAX_FIT_INDICES indices", async () => {
		const { model, query } = fakeModel(new Map())
		const indices = Array.from({ length: MAX_FIT_INDICES + 100 }, (_, index) => index)
		const fitted = await autofitSizes(model, SHEET, "cols", indices, new TextMeasurer(new RecordingCanvas()), "sans-serif")

		expect(MAX_FIT_INDICES).toBe(1024)
		expect(fitted.indices.length).toBe(MAX_FIT_INDICES)
		expect(fitted.sizes.length).toBe(MAX_FIT_INDICES)
		expect(fitted.indices[MAX_FIT_INDICES - 1]).toBe(MAX_FIT_INDICES - 1)
		expect(query).toHaveBeenCalledTimes(MAX_FIT_INDICES)
		// They share the time the session gives conditional formats.
		expect(query).toHaveBeenCalledWith("fitSample", expect.objectContaining({ index: 0, fitted: MAX_FIT_INDICES }))
	})
})
