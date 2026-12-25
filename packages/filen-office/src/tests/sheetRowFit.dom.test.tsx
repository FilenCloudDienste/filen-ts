// @vitest-environment happy-dom
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { axisEntryAt } from "../core/sheet/axisRuns"
import {
	SHEET_MAX_ROWS,
	TILE_COLS,
	TILE_ROWS,
	tileKey,
	tileKeyCol,
	tileKeyRow,
	type SheetCommand,
	type SheetSessionApi
} from "../core/sheet/protocol"
import { columnName } from "../core/sheet/refs/cellRef"
import { SheetSessionClosedError } from "../dom/sheet/client"
import { inThreadSheetHost } from "../dom/sheet/host"
import { autofitSizes } from "../react/sheet/autofit"
import { SheetGrid, SheetGridModel } from "../react/sheet/index"
import { TextMeasurer } from "../react/sheet/paint/text"
import { measureRows } from "../react/sheet/rowFit"
import { RecordingCanvas } from "./sheetGridCanvas"
import { IMMEDIATE, buildFixture, savedBytes } from "./sheetSessionFixtures"
import { STYLES, parts } from "./xlsxWriteFixtures"
import { budget } from "./timing"

// Rows without a height of their own fit the wrapped text an edit changes, measured by the grid as it draws it:
// wrap turned on grows the row, a wider column or wrap turned off shrinks it, a height set by hand stays, and a
// file's saved heights show as they are at open.

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true)

beforeEach(() => {
	vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(function () {
		return new RecordingCanvas() as unknown as CanvasRenderingContext2D
	} as unknown as typeof HTMLCanvasElement.prototype.getContext)
	vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockImplementation(function (this: HTMLElement) {
		return this.classList.contains("fo-sheet-scroller") ? 800 : 0
	})
	vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockImplementation(function (this: HTMLElement) {
		return this.classList.contains("fo-sheet-scroller") ? 400 : 0
	})
})

const roots: Root[] = []

afterEach(() => {
	for (const root of roots.splice(0)) act(() => root.unmount())

	document.body.innerHTML = ""
	vi.restoreAllMocks()
})

async function settle(): Promise<void> {
	for (let k = 0; k < 10; k++) await act(() => new Promise(resolve => setTimeout(resolve, 0)))
}

// A1 a text of 20 characters (8.07 px each in the test canvas) in a 64 px column; row 3 set by hand; row 5 saved
// taller than its content.
const BODY =
	'<sheetFormatPr defaultRowHeight="15"/><sheetData>' +
	'<row r="1"><c r="A1" t="inlineStr"><is><t>wrapped words of text</t></is></c></row>' +
	'<row r="3" ht="30" customHeight="1"><c r="A3" t="inlineStr"><is><t>wrapped words of text</t></is></c></row>' +
	'<row r="5" ht="45"><c r="A5" t="inlineStr"><is><t>short</t></is></c></row></sheetData>'
const WRAP_STYLES = STYLES.replace('<cellXfs count="2">', '<cellXfs count="3">').replace(
	"</cellXfs>",
	'<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0" applyAlignment="1"><alignment wrapText="1"/></xf></cellXfs>'
)
// Style 2 wraps; style 3 wraps with an indent of 1. A1 holds a 20 pt run inside 11 pt text (a shared rich string),
// A2 indented text, A5001 (a tile not held) three lines of its own.
const RICH_BODY =
	'<sheetFormatPr defaultRowHeight="15"/><sheetData>' +
	'<row r="1"><c r="A1" t="s" s="2"><v>0</v></c></row>' +
	'<row r="2"><c r="A2" t="inlineStr" s="3"><is><t>wrapped words of text</t></is></c></row>' +
	'<row r="5001"><c r="A5001" t="inlineStr" s="2"><is><t xml:space="preserve">one&#10;two&#10;three</t></is></c></row></sheetData>'
const RICH_STRINGS =
	'<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="1" uniqueCount="1"><si>' +
	'<r><t xml:space="preserve">wrapped </t></r><r><rPr><sz val="20"/></rPr><t>BIG</t></r>' +
	'<r><t xml:space="preserve"> words of text</t></r></si></sst>'
const INDENT_STYLES = WRAP_STYLES.replace('<cellXfs count="3">', '<cellXfs count="4">').replace(
	"</cellXfs>",
	'<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0" applyAlignment="1"><alignment wrapText="1" indent="1"/></xf></cellXfs>'
)

// Styles 2 and 3 turn text by 90 and 45 degrees. A1 is turned, with a 20 pt run after 11 pt text; AZ1 and CZ1 (tiles not
// held) are turned in looks no cell on screen has.
const TURNED_BODY = '<sheetFormatPr defaultRowHeight="15"/><sheetData><row r="1"><c r="A1" t="s" s="2"><v>0</v></c></row></sheetData>'
const FAR_BODY =
	'<sheetFormatPr defaultRowHeight="15"/><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>flat</t></is></c>' +
	'<c r="AZ1" t="inlineStr" s="2"><is><t>Quarterly revenue total</t></is></c>' +
	'<c r="CZ1" t="inlineStr" s="3"><is><t>Quarterly revenue total</t></is></c></row></sheetData>'
const TURNED_STRINGS =
	'<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="1" uniqueCount="1"><si>' +
	'<r><t xml:space="preserve">Big </t></r><r><rPr><sz val="20"/></rPr><t>heading text</t></r></si></sst>'
const TURNED_STYLES = STYLES.replace('<cellXfs count="2">', '<cellXfs count="4">').replace(
	"</cellXfs>",
	[90, 45]
		.map(
			degrees =>
				`<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0" applyAlignment="1"><alignment textRotation="${String(degrees)}"/></xf>`
		)
		.join("") + "</cellXfs>"
)

// Each mounted model's session, which edits and saves go through.
const sessions = new WeakMap<SheetGridModel, SheetSessionApi>()

function sessionOf(model: SheetGridModel): SheetSessionApi {
	const session = sessions.get(model)

	if (session === undefined) throw new Error("no session")

	return session
}

async function mount(body = BODY, styles = WRAP_STYLES, sharedStrings?: string): Promise<SheetGridModel> {
	const opened = await inThreadSheetHost().open(
		buildFixture({ sheets: [{ name: "One", body }], styles, ...(sharedStrings !== undefined && { sharedStrings }) }),
		{ kind: "xlsx", slicing: IMMEDIATE },
		() => undefined
	)

	if (opened.kind !== "opened") throw new Error(opened.kind)

	const model = new SheetGridModel({ source: opened.session, edit: opened.session, info: opened.info })

	sessions.set(model, opened.session)

	const container = document.createElement("div")
	const root = createRoot(container)

	roots.push(root)
	document.body.appendChild(container)
	model.measureWith({ measurer: () => new TextMeasurer(new RecordingCanvas()), font: () => "sans-serif" })
	await act(async () => {
		root.render(
			<SheetGrid
				grid={model}
				label="Sheet"
				editorLabel="Cell entry"
			/>
		)
	})
	await settle()

	return model
}

function height(model: SheetGridModel, row: number): number {
	const layout = model.layout(model.getSnapshot().sheet)

	if (layout === null) return -1

	const at = axisEntryAt(layout.rows, row)

	return at < 0 ? layout.rows.defaultSize : (layout.rows.sizes[at] ?? -1)
}

const cell = (row: number) => [{ startRow: row, startCol: 0, endRow: row, endCol: 0 }]

describe("rows fitted to wrapped text", () => {
	it("measures a wrapped cell's lines as the grid draws them, at 100 %", async () => {
		const model = await mount()
		const sheet = model.getSnapshot().sheet

		await model.command({ type: "format.apply", sheet, ranges: cell(0), patch: { wrap: true } })

		const measured = measureRows(model, sheet, new Set([0, 1]), new TextMeasurer(new RecordingCanvas()), "sans-serif", new Set())

		// "wrapped words of text" in 64 - 7 px: "wrapped " | "words of " | "text", three 18 px lines and 2 px.
		expect(measured === null ? null : [Array.from(measured.rows), Array.from(measured.heights)]).toEqual([[0], [56]])
	})

	it("grows a row when wrap goes on, shrinks it when the column widens or wrap goes off, and keeps hand-set heights", async () => {
		const model = await mount()
		const sheet = model.getSnapshot().sheet

		// At open nothing is fitted: a saved height shows as saved.
		expect([height(model, 0), height(model, 4)]).toEqual([20, 60])

		await model.command({
			type: "format.apply",
			sheet,
			ranges: [{ startRow: 0, startCol: 0, endRow: 2, endCol: 0 }],
			patch: { wrap: true }
		})
		await settle()
		expect([height(model, 0), height(model, 2)]).toEqual([56, 40])
		expect(parts(await savedBytes(sessionOf(model)))["xl/worksheets/sheet1.xml"]).toContain('<row r="1" ht="42">')

		await model.command({ type: "axis.resize", sheet, axis: "cols", indices: Uint32Array.of(0), sizes: Float32Array.of(120) })
		await settle()
		expect(height(model, 0)).toBe(38)

		await model.command({ type: "format.apply", sheet, ranges: cell(0), patch: { wrap: false } })
		await settle()
		expect(height(model, 0)).toBe(20)
		// A row whose text never wrapped keeps its saved height.
		expect(height(model, 4)).toBe(60)
	})

	it("fits wrap toggled on a whole column without a long task, the rows on screen only", async () => {
		const model = await mount()
		const sheet = model.getSnapshot().sheet
		const command = vi.spyOn(sessionOf(model), "command")
		const started = performance.now()

		await model.command({
			type: "format.apply",
			sheet,
			ranges: [{ startRow: 0, startCol: 0, endRow: SHEET_MAX_ROWS - 1, endCol: 0 }],
			patch: { wrap: true }
		})
		await settle()

		const fits = command.mock.calls.filter(([sent]) => sent.type === "axis.fit")

		expect(fits.length).toBe(1)
		expect(fits[0]?.[0].type === "axis.fit" ? fits[0][0].rows.length : -1).toBeLessThanOrEqual(64)
		expect(height(model, 0)).toBe(56)
		expect(performance.now() - started).toBeLessThan(budget(1000))
	})

	it("fits a rich or indented wrapped cell to the same height after an edit and on an explicit autofit", async () => {
		const model = await mount(RICH_BODY, INDENT_STYLES, RICH_STRINGS)
		const sheet = model.getSnapshot().sheet
		const measurer = new TextMeasurer(new RecordingCanvas())
		const measured = measureRows(model, sheet, new Set([0, 1]), measurer, "sans-serif", new Set())
		const fitted = await autofitSizes(model, sheet, "rows", [0, 1, 5000], measurer, "sans-serif")

		expect(model.tiles.has(tileKey(sheet, Math.floor(5000 / TILE_ROWS), Math.floor(0 / TILE_COLS)))).toBe(false)
		expect(measured === null ? null : Array.from(measured.rows)).toEqual([0, 1])
		expect(Array.from(fitted.sizes.subarray(0, 2))).toEqual(Array.from(measured?.heights ?? []))
		// The tile of A5001 is not held: its own three lines, 18 px each, and 2 px.
		expect(fitted.sizes[2]).toBe(56)
	})

	it("fits a justified cell to the same height after an edit and on an explicit autofit", async () => {
		const model = await mount()
		const sheet = model.getSnapshot().sheet

		await model.command({ type: "format.apply", sheet, ranges: cell(0), patch: { align: "justify" } })
		await settle()
		expect(height(model, 0)).toBe(56)

		const fitted = await autofitSizes(model, sheet, "rows", [0], new TextMeasurer(new RecordingCanvas()), "sans-serif")

		expect(Array.from(fitted.sizes)).toEqual([56])
	})

	it("fits a row and a column to turned text on screen with its rich runs, as the grid draws them", async () => {
		const model = await mount(TURNED_BODY, TURNED_STYLES, TURNED_STRINGS)
		const sheet = model.getSnapshot().sheet
		const measurer = new TextMeasurer(new RecordingCanvas())
		const rows = await autofitSizes(model, sheet, "rows", [0], measurer, "sans-serif")
		const cols = await autofitSizes(model, sheet, "cols", [0], measurer, "sans-serif")

		// 4 characters at 11 pt and 12 at 20 pt, 0.55 of the font's pixels each; a text padding of 3 px on both sides.
		expect(Array.from(rows.sizes)).toEqual([Math.ceil(0.55 * (4 * 14.67 + 12 * 26.67)) + 6])
		// The 20 pt run's line: 32 px, its paddings and the gridline (rounded up).
		expect(cols.sizes[0]).toBeGreaterThanOrEqual(40)
		expect(cols.sizes[0]).toBeLessThanOrEqual(41)
	})

	it("asks once for the looks of turned text never shown, and for none it holds", async () => {
		const model = await mount(FAR_BODY, TURNED_STYLES)
		const sheet = model.getSnapshot().sheet
		const tiles = vi.spyOn(sessionOf(model), "tiles")
		const measurer = new TextMeasurer(new RecordingCanvas())

		expect([51, 103].map(col => model.tiles.has(tileKey(sheet, 0, Math.floor(col / TILE_COLS))))).toEqual([false, false])

		await autofitSizes(model, sheet, "cols", [0], measurer, "sans-serif")
		expect(tiles).not.toHaveBeenCalled()

		const fitted = await autofitSizes(model, sheet, "cols", [0, 51, 103], measurer, "sans-serif")
		const slanted = (23 * 0.55 * 14.67 + 18) * Math.SQRT1_2

		// One 18 px line upright, 194 px were it flat.
		expect(fitted.sizes[1]).toBeGreaterThanOrEqual(26)
		expect(fitted.sizes[1]).toBeLessThanOrEqual(27)
		expect(fitted.sizes[2]).toBe(Math.ceil(slanted) + 8)
		expect(tiles).toHaveBeenCalledTimes(1)

		await autofitSizes(model, sheet, "cols", [51, 103], measurer, "sans-serif")
		expect(tiles).toHaveBeenCalledTimes(1)
	})

	it("leaves no rejection unhandled when the session closes before the fit answers", async () => {
		const model = await mount()
		const sheet = model.getSnapshot().sheet
		const session = sessionOf(model)
		const original = session.command.bind(session)
		const command = vi
			.spyOn(session, "command")
			.mockImplementation(sent => (sent.type === "axis.fit" ? Promise.reject(new SheetSessionClosedError()) : original(sent)))

		// A rejection nobody handles fails the run (vitest reports unhandled errors).
		await model.command({ type: "format.apply", sheet, ranges: cell(0), patch: { wrap: true } })
		await settle()

		expect(command.mock.calls.some(([sent]) => sent.type === "axis.fit")).toBe(true)
	})
})

// Text cells of one row in the wrapping style, or the default one.
function textRow(row: number, attributes: string, cells: readonly (readonly [col: string, text: string, wraps: boolean])[]): string {
	const inner = cells.map(
		([col, text, wraps]) =>
			`<c r="${col}${String(row)}" t="inlineStr"${wraps ? ' s="2"' : ""}><is><t xml:space="preserve">${text}</t></is></c>`
	)

	return `<row r="${String(row)}"${attributes}>${inner.join("")}</row>`
}

function sheetBody(rows: readonly string[], cols = ""): string {
	return `<sheetFormatPr defaultRowHeight="15"/>${cols}<sheetData>${rows.join("")}</sheetData>`
}

describe("rows fitted beside a hidden column", () => {
	const NOTE = "wrapped words of text"
	// 145 px.
	const WIDE_C = '<cols><col min="3" max="3" width="20" customWidth="1"/></cols>'
	const HIDDEN_C = WIDE_C.replace("/>", ' hidden="1"/>')
	const setHidden = (sheet: number, hidden: boolean) =>
		({ type: "axis.hide", sheet, axis: "cols", spans: [{ start: 2, end: 2 }], hidden }) as const

	it("keep their height when a column with wrapped text is hidden, and fit it once shown again", async () => {
		// The default width, and a width of its own (the same width in the layout, hidden or not).
		for (const [cols, shown] of [
			["", 56],
			[WIDE_C, 38]
		] as const) {
			const model = await mount(
				sheetBody(
					[
						textRow(1, ' ht="45"', [["C", NOTE, true]]),
						textRow(2, ' ht="45"', [
							["B", "short", true],
							["C", NOTE, true]
						])
					],
					cols
				)
			)
			const sheet = model.getSnapshot().sheet
			const command = vi.spyOn(sessionOf(model), "command")

			expect((await model.command(setHidden(sheet, true))).ok).toBe(true)
			await settle()
			expect([height(model, 0), height(model, 1)]).toEqual([60, 60])
			// Hiding is one step.
			expect(command).toHaveBeenCalledTimes(1)

			expect((await model.command(setHidden(sheet, false))).ok).toBe(true)
			await settle()
			expect([height(model, 0), height(model, 1)]).toEqual([shown, shown])
		}
	})

	it("fit an edited row to the text of its shown columns, and to the hidden one's once shown", async () => {
		const model = await mount(
			sheetBody(
				[
					textRow(1, "", [
						["A", "plain", false],
						["C", NOTE, true]
					]),
					textRow(2, "", [
						["A", "short", true],
						["C", `${NOTE} ${NOTE} ${NOTE}`, true]
					])
				],
				HIDDEN_C
			)
		)
		const sheet = model.getSnapshot().sheet

		await model.command({ ...typed(0, 0, "edited"), sheet })
		await model.command({ ...typed(1, 0, NOTE), sheet })
		await settle()
		expect([height(model, 0), height(model, 1)]).toEqual([20, 56])
		expect(parts(await savedBytes(sessionOf(model)))["xl/worksheets/sheet1.xml"]).toContain('<row r="1">')

		await model.command(setHidden(sheet, false))
		await settle()
		expect(height(model, 0)).toBe(38)
		expect(height(model, 1)).toBeGreaterThan(56)
	})

	it("fit on an explicit autofit to the text of the shown columns, the hidden one's tile held or not", async () => {
		const model = await mount(
			sheetBody(
				[
					textRow(1, "", [
						["A", "x", true],
						["C", "one&#10;two&#10;three", true],
						["AZ", "one&#10;two&#10;three&#10;four", true]
					]),
					textRow(2, "", [["A", "one&#10;two", true]])
				],
				'<cols><col min="3" max="3" width="20" customWidth="1" hidden="1"/><col min="52" max="52" width="20" customWidth="1" hidden="1"/></cols>'
			)
		)
		const sheet = model.getSnapshot().sheet
		const fitted = await autofitSizes(model, sheet, "rows", [0, 1], new TextMeasurer(new RecordingCanvas()), "sans-serif")

		expect(model.tiles.has(tileKey(sheet, 0, 1))).toBe(false)
		expect(Array.from(fitted.sizes)).toEqual([Number.NaN, 38])
	})

	it("fit on an explicit autofit to a shown text that longer ones of hidden columns keep out of the sample", async () => {
		const texts = (first: number, text: string) => Array.from({ length: 40 }, (_, i) => [columnName(first + i), text, true] as const)
		const model = await mount(
			sheetBody(
				[
					textRow(1, "", [["A", "one&#10;two&#10;three", true], ...texts(2, NOTE)]),
					// As many texts, all of them shown.
					textRow(2, "", texts(42, "one&#10;two"))
				],
				'<cols><col min="3" max="42" width="20" customWidth="1" hidden="1"/></cols>'
			)
		)
		const sheet = model.getSnapshot().sheet
		const query = vi.spyOn(sessionOf(model), "query")
		const fitted = await autofitSizes(model, sheet, "rows", [0, 1], new TextMeasurer(new RecordingCanvas()), "sans-serif")

		expect(Array.from(fitted.sizes)).toEqual([56, 38])
		// Only the row with hidden texts in its sample is asked about again.
		expect(query.mock.calls.flatMap(([type, request]) => (type === "fitSample" && "index" in request ? [request.index] : []))).toEqual([
			0, 1, 0
		])
	})
})

describe("rows fitted beside wrapped text whose tile the grid does not hold", () => {
	const LONG = "a long remark that wraps over many lines in its narrow column"
	const held = (model: SheetGridModel): string[] =>
		[...model.tiles.keys()].map(key => `${String(tileKeyRow(key))}:${String(tileKeyCol(key))}`).sort()

	it("stay as tall as it made them where the tile lies between the held ones", async () => {
		// CW1 is in tile column 3, GS1 in 6.
		const model = await mount(
			sheetBody([
				textRow(1, ' ht="180"', [
					["A", "short", true],
					["CW", LONG, true],
					["GS", "old", true]
				])
			])
		)
		const sheet = model.getSnapshot().sheet

		await model.load(sheet, [0, 5, 0, 6])
		expect(held(model)).toEqual(["0:0", "0:5", "0:6"])

		await model.command({ ...typed(0, 200, "new"), sheet })
		await settle()
		expect(height(model, 0)).toBe(240)
		expect(parts(await savedBytes(sessionOf(model)))["xl/worksheets/sheet1.xml"]).toContain('<row r="1" ht="180">')

		// Taller text still grows it.
		await model.command({ ...typed(0, 200, `${LONG} ${LONG} ${LONG}`), sheet })
		await settle()
		expect(height(model, 0)).toBeGreaterThan(240)
	})

	it("stay as tall as it made them where only other rows' tiles of its columns are held", async () => {
		const model = await mount(
			sheetBody([
				textRow(701, ' ht="180"', [
					["A", "old", true],
					["AO", LONG, true]
				])
			])
		)
		const sheet = model.getSnapshot().sheet

		await model.load(sheet, [0, 1, 10, 0])
		expect(held(model)).toEqual(["0:0", "0:1", "10:0"])

		await model.command({ ...typed(700, 0, "new"), sheet })
		await settle()
		expect(height(model, 700)).toBe(240)
	})

	it("shrink where every wrapped text is in a held tile, however far apart those are", async () => {
		// As frozen columns stay on screen beside scrolled ones.
		const model = await mount(
			sheetBody([
				textRow(1, ' ht="180"', [
					["A", "short", true],
					["GS", LONG, true]
				])
			])
		)
		const sheet = model.getSnapshot().sheet

		await model.load(sheet, [0, 6])
		await model.command({ ...typed(0, 200, "new"), sheet })
		await settle()
		expect(height(model, 0)).toBe(20)
	})

	it("fit in one step where an edit spans several bands of tiles", async () => {
		const model = await mount(
			sheetBody([textRow(1, "", [["A", "wrapped words of text", false]]), textRow(66, "", [["A", "wrapped words of text", false]])])
		)
		const sheet = model.getSnapshot().sheet

		await model.load(sheet, [1, 0])

		const command = vi.spyOn(sessionOf(model), "command")

		await model.command({
			type: "format.apply",
			sheet,
			ranges: [{ startRow: 0, startCol: 0, endRow: 69, endCol: 0 }],
			patch: { wrap: true }
		})
		await settle()
		expect([height(model, 0), height(model, 65)]).toEqual([56, 56])
		expect(command.mock.calls.map(([sent]) => sent.type)).toEqual(["format.apply", "axis.fit"])

		await model.undo()
		await settle()
		expect([height(model, 0), height(model, 65)]).toEqual([20, 20])
	})
})

// A cell's input as the session holds it.
async function inputAt(model: SheetGridModel, row: number, col: number): Promise<string> {
	return (await sessionOf(model).query("cell", { sheet: model.getSnapshot().sheet, row, col })).input
}

function typed(row: number, col: number, input: string) {
	return { type: "cells.set", sheet: 0, cells: { rows: Uint32Array.of(row), cols: Uint16Array.of(col), inputs: [input] } } as const
}

describe("rows fitted to wrapped text through undo and redo", () => {
	it("keep every step to redo, and fit nothing on the way", async () => {
		const model = await mount()
		const sheet = model.getSnapshot().sheet

		await model.command({ type: "format.apply", sheet, ranges: cell(0), patch: { wrap: true } })
		await settle()
		expect(height(model, 0)).toBe(56)
		// Beside the wrapped text, and away from it.
		await model.command({ ...typed(0, 1, "99"), sheet })
		await settle()
		await model.command({ ...typed(6, 1, "last"), sheet })
		await settle()

		const command = vi.spyOn(sessionOf(model), "command")
		let steps = 0

		for (; model.getSnapshot().state.canUndo && steps < 20; steps++) {
			await model.undo()
			await settle()
		}

		expect([height(model, 0), await inputAt(model, 6, 1), model.getSnapshot().state.dirty]).toEqual([20, "", false])

		for (; model.getSnapshot().state.canRedo && steps > 0; steps--) {
			await model.redo()
			await settle()
		}

		expect(steps).toBe(0)
		expect([height(model, 0), await inputAt(model, 0, 1), await inputAt(model, 6, 1)]).toEqual([56, "99", "last"])
		expect(command).not.toHaveBeenCalled()
	})

	it("get a file's saved height back, with nothing left unsaved", async () => {
		const model = await mount(
			'<sheetFormatPr defaultRowHeight="15"/><sheetData><row r="1" ht="45"><c r="A1" t="inlineStr" s="2"><is>' +
				"<t>wrapped words of text</t></is></c></row></sheetData>"
		)
		const sheet = model.getSnapshot().sheet

		await model.command({ ...typed(0, 0, "wrapped words of texts"), sheet })
		await settle()
		// Fitted: no longer as the file saved it.
		expect(height(model, 0)).not.toBe(60)

		await model.undo()
		await settle()
		await model.undo()
		await settle()

		expect(height(model, 0)).toBe(60)
		expect(model.getSnapshot().state).toMatchObject({ dirty: false, canUndo: false, canRedo: true })
	})

	it("fit nothing after an undo sent before the edit's own fit, and fit once the edit is redone", async () => {
		const model = await mount()
		const sheet = model.getSnapshot().sheet
		const session = sessionOf(model)
		const undo = session.undo.bind(session)

		// An undo that takes its time, as a workbook that recalculates makes it: the edit's fit falls due meanwhile.
		vi.spyOn(session, "undo").mockImplementation(async () => {
			const result = await undo()

			await new Promise(resolve => setTimeout(resolve, 20))

			return result
		})

		const command = vi.spyOn(session, "command")
		const wrapped = model.command({ type: "format.apply", sheet, ranges: cell(0), patch: { wrap: true } })

		await act(() => Promise.all([wrapped, model.undo()]))
		await settle()

		expect(command).toHaveBeenCalledTimes(1)
		expect(model.getSnapshot().state).toMatchObject({ dirty: false, canRedo: true })

		await model.redo()
		await settle()
		expect(height(model, 0)).toBe(56)
	})

	it("fit an edit ahead of the entry checked meanwhile, whose undo keeps its redo", async () => {
		// Undone before the edit is answered, or once its fit fell due.
		for (const early of [true, false]) {
			const model = await mount()
			const sheet = model.getSnapshot().sheet
			const session = sessionOf(model)
			const command = session.command.bind(session)
			const undo = session.undo.bind(session)
			const sent: string[] = []
			let pass: () => void = () => undefined
			const checked = new Promise<"commit">(resolve => {
				pass = () => resolve("commit")
			})

			vi.spyOn(session, "command").mockImplementation(async asked => {
				sent.push(asked.type)

				// Answered after the user went on.
				if (asked.type === "format.apply") await new Promise(resolve => setTimeout(resolve, 5))

				return command(asked)
			})
			vi.spyOn(session, "undo").mockImplementation(() => {
				sent.push("undo")

				return undo()
			})
			// An alert open over the entry.
			model.setEntryHooks([() => checked])

			const wrapped = model.command({ type: "format.apply", sheet, ranges: cell(0), patch: { wrap: true } })

			act(() => {
				model.select({
					active: { row: 8, col: 1 },
					anchor: { row: 8, col: 1 },
					focus: { row: 8, col: 1 },
					ranges: [{ startRow: 8, startCol: 1, endRow: 8, endCol: 1 }]
				})
				model.startEditing("typo", "enter")
			})

			const entry = model.commitEditing(null)
			let undone = early ? model.undo() : null

			await act(() => wrapped)
			await settle()
			undone ??= model.undo()
			pass()
			await act(() => Promise.all([entry, undone]))
			await settle()

			expect(sent).toEqual(["format.apply", "axis.fit", "cells.set", "undo"])
			expect([height(model, 0), await inputAt(model, 8, 1), model.getSnapshot().state.canRedo]).toEqual([56, "", true])
		}
	})

	it("fit nothing after a group is rolled back", async () => {
		const model = await mount(
			'<sheetFormatPr defaultRowHeight="15"/><sheetData><row r="1" ht="45"><c r="A1" t="inlineStr" s="2"><is>' +
				"<t>wrapped words of text</t></is></c></row></sheetData>"
		)
		const sheet = model.getSnapshot().sheet

		await model.group("begin")
		await model.command({ ...typed(0, 0, "wrapped words of texts"), sheet })
		await model.group("rollback")
		await settle()

		expect(height(model, 0)).toBe(60)
		expect(model.getSnapshot().state).toMatchObject({ dirty: false, canUndo: false })
	})
})

describe("a copy whose paste grows a row", () => {
	it("keeps its border, and a cut pasted as values still waits", async () => {
		const model = await mount()
		const sheet = model.getSnapshot().sheet

		await model.command({ type: "format.apply", sheet, ranges: cell(4), patch: { wrap: true } })
		await settle()

		for (const cut of [false, true]) {
			const copied = await sessionOf(model).query("copy", { sheet, range: { startRow: 4, startCol: 0, endRow: 4, endCol: 0 }, cut })

			if (!("clip" in copied)) throw new Error("not copied")

			const changed = vi.fn()

			model.setClip({ id: copied.clip, sheet, range: { startRow: 4, startCol: 0, endRow: 4, endCol: 0 }, cut })

			const detach = model.onClip(changed)
			const before = height(model, 0)

			await model.command({
				type: "clipboard.paste",
				sheet,
				at: { row: 0, col: 0 },
				clip: copied.clip,
				...(cut ? { values: true } : { special: { paste: "formats", operation: "none", skipBlanks: false, transpose: false } })
			} as SheetCommand)
			await settle()

			// The fit went through: the row changed its height.
			expect(height(model, 0)).not.toBe(before)
			expect([model.clipMark()?.id, model.clipId()]).toEqual([copied.clip, copied.clip])
			expect(changed).not.toHaveBeenCalled()
			detach()
		}
	})
})
