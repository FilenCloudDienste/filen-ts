import { describe, expect, it } from "vitest"
import type { SheetId, SheetLayout } from "../core/sheet/protocol"
import { autofitSizes } from "../react/sheet/autofit"
import { SheetGridModel } from "../react/sheet/model"
import { BorderPainter } from "../react/sheet/paint/borders"
import { paintCells, roundedGeneral } from "../react/sheet/paint/cells"
import { PatternCache } from "../react/sheet/paint/patterns"
import { TextMeasurer } from "../react/sheet/paint/text"
import { measureRows } from "../react/sheet/rowFit"
import { DEFAULT_THEME } from "../react/sheet/theme"
import { gridView } from "../react/sheet/view"
import { RecordingCanvas, fontPx, type DrawCall } from "./sheetGridCanvas"
import { buildFixture, openFixture } from "./sheetSessionFixtures"

// Numbers wider than their cell: never cut or broken over lines, drawn whole, rounded (General), smaller (shrink to
// fit) or as "#", the same at every zoom; and the heights of rows holding wrapped ones.

const xf = (numFmt: number, alignment: string): string =>
	`<xf numFmtId="${String(numFmt)}" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1" applyAlignment="1">${alignment}</xf>`
const WRAP = '<alignment wrapText="1"/>'
const SHRINK = '<alignment shrinkToFit="1"/>'
const MONEY = 164
const LINES = 165

const STYLES =
	`<numFmts count="2"><numFmt numFmtId="${String(MONEY)}" formatCode="&quot;$&quot;#,##0"/>` +
	`<numFmt numFmtId="${String(LINES)}" formatCode="#,##0&quot;&#10;per unit&quot;"/></numFmts>` +
	'<fonts count="1"><font><sz val="11"/><name val="Calibri"/></font></fonts>' +
	'<fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills>' +
	'<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>' +
	'<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs><cellXfs count="13">' +
	[
		xf(0, ""),
		xf(2, ""),
		xf(0, WRAP),
		xf(MONEY, WRAP),
		xf(LINES, WRAP),
		xf(22, WRAP),
		xf(MONEY, '<alignment horizontal="justify"/>'),
		xf(MONEY, SHRINK),
		xf(0, SHRINK),
		xf(14, SHRINK),
		xf(MONEY, '<alignment horizontal="fill" shrinkToFit="1"/>'),
		xf(LINES, ""),
		xf(MONEY, '<alignment wrapText="1" shrinkToFit="1"/>')
	].join("") +
	'</cellXfs><cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>'
const DECIMAL = 1
const WRAPPED = 2
const WRAPPED_MONEY = 3
const WRAPPED_LINES = 4
const WRAPPED_TIME = 5
const JUSTIFIED_MONEY = 6
const SHRUNK_MONEY = 7
const SHRUNK = 8
const SHRUNK_DATE = 9
const FILLED_MONEY = 10
const UNWRAPPED_LINES = 11
const WRAPPED_SHRUNK_MONEY = 12

// Column B is 42 px wide (35 px for text, four characters of 8.07 px), C 100 px, the rest 64 px (57 px, seven).
const COLS = '<cols><col min="2" max="2" width="6" customWidth="1"/><col min="3" max="3" width="14.285" customWidth="1"/></cols>'

interface Opened {
	readonly model: SheetGridModel
	readonly sheet: SheetId
}

async function settle(): Promise<void> {
	for (let k = 0; k < 8; k++) await new Promise(resolve => setTimeout(resolve, 0))
}

// One cell a row, by its reference's column, style and value (a string: a formula).
async function opened(cells: readonly (readonly [string, number, number | string])[], cols = COLS, after = ""): Promise<Opened> {
	const rows = cells
		.map(([col, style, value], k) => {
			const ref = `${col}${String(k + 1)}`
			const content = typeof value === "string" ? `<f>${value}</f><v>1</v>` : `<v>${String(value)}</v>`

			return `<row r="${String(k + 1)}"><c r="${ref}" s="${String(style)}">${content}</c></row>`
		})
		.join("")
	const { session, info } = await openFixture(
		buildFixture({
			sheets: [{ name: "S", body: `<sheetFormatPr defaultRowHeight="15"/>${cols}<sheetData>${rows}</sheetData>${after}` }],
			styles: STYLES
		})
	)
	const model = new SheetGridModel({ source: session, edit: session, info })

	model.need(info.activeSheet, [0, 0])
	await settle()

	return { model, sheet: info.activeSheet }
}

function painted({ model, sheet }: Opened): readonly DrawCall[] {
	const layout = model.layout(sheet) as SheetLayout
	const axes = model.axes(sheet)

	if (axes === null) throw new Error("no axes")

	const canvas = new RecordingCanvas()

	paintCells(
		{ canvas, measurer: new TextMeasurer(canvas), borders: new BorderPainter(canvas), patterns: new PatternCache(() => null) },
		{
			model,
			sheet,
			layout,
			view: gridView(axes, layout, { top: 0, left: 0 }, 2000, 1000),
			theme: DEFAULT_THEME,
			scale: axes.scale,
			pixelRatio: 1
		}
	)

	return canvas.calls
}

function texts(sheet: Opened): readonly DrawCall[] {
	return painted(sheet).filter(call => call.op === "fillText")
}

function drawn(sheet: Opened): string[] {
	return texts(sheet).map(call => call.args[0] as string)
}

function measurer(): TextMeasurer {
	return new TextMeasurer(new RecordingCanvas())
}

describe("a number that fits its column at 100 %", () => {
	it("is drawn whole at every zoom", async () => {
		const values = [1, 12.5, 999.99, 1234.5, 45678.25, 1234567.89, 98765432.1, -4321.75]
		const sheet = await opened(values.map(value => ["A", DECIMAL, value] as const))
		const general = await opened([["A", 0, 66.66667]])

		for (const { model, sheet: id } of [sheet, general]) {
			const fitted = await autofitSizes(model, id, "cols", [0], measurer(), "sans-serif")

			await model.resize(id, "cols", fitted.indices, fitted.sizes)
			await settle()
		}

		for (const zoom of [25, 33, 50, 60, 75, 100, 200]) {
			sheet.model.setZoom(zoom)
			general.model.setZoom(zoom)

			const whole = drawn(sheet)

			expect([zoom, whole.length]).toEqual([zoom, values.length])
			expect(whole.filter(text => text.includes("#"))).toEqual([])
			expect(drawn(general)).toEqual(["66.66667"])
			expect(roundedGeneral(general.model, general.sheet, 0, 0)).toBeUndefined()
		}
	})

	it("shows as # at every zoom when it is too wide", async () => {
		const sheet = await opened([["A", DECIMAL, 1234567.89]])

		for (const zoom of [25, 50, 75, 100, 200]) {
			sheet.model.setZoom(zoom)
			expect(drawn(sheet)).toEqual([expect.stringMatching(/^#+$/u)])
		}

		sheet.model.setZoom(100)
		expect(drawn(sheet)).toEqual(["#######"])
	})

	it("is drawn whole at every zoom in a merge, whose columns are each rounded", async () => {
		// Eight shown columns of 14 px and a hidden one: 105 px for text, thirteen characters of 8.07 px.
		const cols =
			'<cols><col min="1" max="8" width="2" customWidth="1"/><col min="9" max="9" width="2" hidden="1" customWidth="1"/></cols>'
		const merges = '<mergeCells count="2"><mergeCell ref="A1:I1"/><mergeCell ref="A2:I2"/></mergeCells>'
		const whole = await opened([["A", DECIMAL, 1234567890.12]], cols, merges)
		const wide = await opened([["A", DECIMAL, 1.5e18]], cols, merges)

		for (const zoom of [25, 33, 45, 60, 67, 80, 100, 110, 200]) {
			whole.model.setZoom(zoom)
			wide.model.setZoom(zoom)

			const calls = painted(whole)
			const at = calls.findIndex(call => call.op === "fillText")
			const text = calls[at]

			expect([zoom, text?.args[0]]).toEqual([zoom, "1234567890.12"])
			expect(drawn(wide)).toEqual([expect.stringMatching(/^#+$/u)])

			// Text past its padding is clipped to the cell: none of it is cut.
			const clip = calls.slice(0, at).findLast(call => call.op === "rect")
			const [left = 0, , width = 0] = (clip?.args ?? []) as number[]
			const x = text?.args[1] as number

			expect(x).toBeGreaterThanOrEqual(left - 1e-6)
			expect(x + 13 * fontPx(text?.font ?? "") * 0.55).toBeLessThanOrEqual(left + width + 1e-6)
		}
	})
})

describe("a number in a cell that wraps", () => {
	it("is rounded or shows as #, never broken over lines", async () => {
		expect(drawn(await opened([["A", WRAPPED, 66.6666666666667]]))).toEqual(["66.6667"])
		expect(drawn(await opened([["B", WRAPPED_MONEY, 1234567]]))).toEqual(["####"])
		expect(drawn(await opened([["B", JUSTIFIED_MONEY, 1234567]]))).toEqual(["####"])
		// 3/15/2010 12:00: not broken at its space either.
		expect(drawn(await opened([["A", WRAPPED_TIME, 40252.5]]))).toEqual(["#######"])
		expect(drawn(await opened([["B", WRAPPED_SHRUNK_MONEY, 1234567]]))).toEqual(["####"])
	})

	it("keeps the line breaks its format holds, all of it # when a line does not fit", async () => {
		expect(drawn(await opened([["C", WRAPPED_LINES, 1234]]))).toEqual(["1,234", "per unit"])
		expect(drawn(await opened([["A", WRAPPED_LINES, 1234]]))).toEqual(["#######"])
		expect(drawn(await opened([["C", UNWRAPPED_LINES, 1]]))).toEqual(["1per unit"])
	})

	it("still wraps the formula shown in its place", async () => {
		const sheet = await opened([["A", WRAPPED, "SUM(1, 2, 3) + SUM(4, 5, 6)"]])

		sheet.model.setShowFormulas(true)
		expect(drawn(sheet).length).toBeGreaterThan(1)
	})

	it("fits its row to its own lines, after an edit and by autofit", async () => {
		const { model, sheet } = await opened([
			["B", WRAPPED_MONEY, 1234567],
			["A", WRAPPED, 66.6666666666667],
			["A", WRAPPED_TIME, 40252.5],
			["B", JUSTIFIED_MONEY, 1234567],
			["C", WRAPPED_LINES, 1234]
		])
		const rows = [0, 1, 2, 3, 4]
		const fitted = measureRows(model, sheet, new Set(rows), measurer(), "sans-serif", new Set())
		const { sizes } = await autofitSizes(model, sheet, "rows", rows, measurer(), "sans-serif")

		// A line is 18 px tall, the row's padding 2 px; autofit answers NaN for the default height, 20 px.
		expect(Array.from(fitted?.heights ?? [])).toEqual([20, 20, 20, 20, 38])
		expect(Array.from(sizes)).toEqual([Number.NaN, Number.NaN, Number.NaN, Number.NaN, 38])
	})
})

describe("a number too wide for a cell that shrinks to fit", () => {
	it("is drawn whole in a smaller font", async () => {
		for (const [style, value, text] of [
			[SHRUNK_MONEY, 1234567, "$1,234,567"],
			[SHRUNK_DATE, 40252, "3/15/2010"]
		] as const) {
			const [call, ...rest] = texts(await opened([["B", style, value]]))

			expect(rest).toEqual([])
			expect(call?.args[0]).toBe(text)
			expect(text.length * fontPx(call?.font ?? "") * 0.55).toBeCloseTo(35, 5)
		}
	})

	it("shows as # where a quarter of the size is still too wide, and where it is repeated", async () => {
		const [call] = texts(await opened([["B", SHRUNK_MONEY, 12345678901234]]))

		expect(call?.args[0]).toBe("####")
		expect(fontPx(call?.font ?? "")).toBe(14.67)
		expect(drawn(await opened([["B", FILLED_MONEY, 1234567]]))).toEqual(["####"])
	})

	it("is drawn whole or as # alike at every zoom", async () => {
		// Column B is 20 px wide: at 100 % 13 px for text, a little over a quarter of "$1,234".
		const whole = await opened([["B", SHRUNK_MONEY, 1234]], '<cols><col min="2" max="2" width="2.857" customWidth="1"/></cols>')
		const wide = await opened([["B", SHRUNK_MONEY, 1.5e18]])

		for (const zoom of [25, 33, 50, 60, 75, 100, 200]) {
			whole.model.setZoom(zoom)
			wide.model.setZoom(zoom)
			expect([zoom, drawn(whole)]).toEqual([zoom, ["$1,234"]])
			expect([zoom, drawn(wide)]).toEqual([zoom, [expect.stringMatching(/^#+$/u)]])
		}
	})

	it("in General is rounded first, and shrunk when no rounding fits", async () => {
		const rounded = await opened([["B", SHRUNK, 3.14159265]])
		const shrunk = await opened([["B", SHRUNK, 123456789]])

		expect(texts(rounded).map(call => [call.args[0], fontPx(call.font)])).toEqual([["3.14", 14.67]])
		expect(roundedGeneral(rounded.model, rounded.sheet, 0, 1)).toBe("3.14")

		const [call] = texts(shrunk)

		expect(call?.args[0]).toBe("123456789")
		expect(fontPx(call?.font ?? "")).toBeLessThan(8)
		expect(roundedGeneral(shrunk.model, shrunk.sheet, 0, 1)).toBeUndefined()
	})
})
