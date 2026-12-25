import { describe, expect, it } from "vitest"
import { importSlidesOp } from "../core/presentation/edit/clip"
import { chartEditOp, chartTitleEdit, insertChartOp, sampleChartCells } from "../core/presentation/edit/commands/chart"
import { actionOp } from "../core/presentation/edit/commands/shape"
import type { DeckOp } from "../core/presentation/edit/ops"
import type { Action, FillProps, ShapeNode, ShapeRef, SlideNode, TableCell, TableModel, TextBody } from "../core/presentation/model"
import { encodeUtf8 } from "../core/xml/index"
import { clipSlides } from "../dom/presentation/engine/clip"
import { odpParts } from "../dom/presentation/engine/open/odp"
import { odpBytes } from "./odpFixtures"
import { driveSession } from "./odpWriteDrive"
import { entriesOf, openOdpDeck, shapeNamed, slideAt, text } from "./odpWriteFixtures"
import { buildZip } from "./zipBuilder"

// The style an ODP table's cells are written over: a table edit writes every cell again, each over the cell style its
// source takes (its own, its row's default, its column's), so a fill the model holds only nearly, and the text
// defaults of the style, stay as the file has them; a cell an insert makes is written over the style of the cell it
// copies. And a frame whose content and click action both changed is written with both.

const SIZES =
	'<style:style style:name="co1" style:family="table-column"><style:table-column-properties style:column-width="4cm"/></style:style>' +
	'<style:style style:name="ro1" style:family="table-row"><style:table-row-properties style:row-height="1cm"/></style:style>'
const RESOURCES =
	'<draw:gradient draw:name="G" draw:style="linear" draw:start-color="#ff0000" draw:end-color="#0000ff" draw:start-intensity="100%" draw:end-intensity="100%" draw:angle="0deg" draw:border="0%"/>' +
	'<draw:hatch draw:name="H" draw:style="single" draw:color="#112233" draw:distance="0.1cm" draw:rotation="450"/>'
const COLUMN = '<table:table-column table:style-name="co1"/>'
const BLUE: FillProps = { kind: "solid", color: { kind: "srgb", rgb: "0000FF" } }

function cellStyle(name: string, properties: string, parent = ""): string {
	return `<style:style style:name="${name}" style:family="table-cell"${parent}>${properties}</style:style>`
}

function cell(content: string, attributes = ""): string {
	return `<table:table-cell${attributes}><text:p>${content}</text:p></table:table-cell>`
}

function row(cells: string, attributes = ""): string {
	return `<table:table-row table:style-name="ro1"${attributes}>${cells}</table:table-row>`
}

function deck(automatic: string, table: string, listeners = "", styles = "", attributes = ""): Uint8Array {
	return odpBytes({
		automatic: SIZES + automatic,
		styles: RESOURCES + styles,
		body: `<draw:page draw:name="One" draw:master-page-name="M"><draw:frame draw:name="Table" svg:x="2cm" svg:y="4cm" svg:width="8cm" svg:height="2cm"><table:table${attributes}>${table}</table:table>${listeners}</draw:frame></draw:page>`
	})
}

function tableIn(shape: ShapeNode): TableModel {
	if (shape.frame?.kind !== "table") throw new Error("not a table")

	return shape.frame.table
}

async function drive(bytes: Uint8Array) {
	const d = await driveSession(bytes, "odp")
	const deckOf = d.session.deck
	const slide = await odpParts(deckOf)?.slide(deckOf.slides[0] ?? (0 as never))

	if (slide === undefined) throw new Error("no slide")

	const node = (): SlideNode => deckOf.nodes.get(slide.ref) ?? slide
	const shape = (): ShapeNode => {
		const found = node().shapes.find(each => each.frame !== undefined)

		if (found === undefined) throw new Error("no frame")

		return found
	}
	const target = (): ShapeRef => ({ slide: slide.ref, id: shape().id })

	return {
		...d,
		slide: slide.ref,
		shape,
		target,
		run: async (op: DeckOp | undefined): Promise<void> => {
			if (op === undefined) throw new Error("no op")

			expect(await d.command(op)).toMatchObject({ ok: true })
		},
		written: async (): Promise<{ readonly bytes: Uint8Array; readonly content: string; readonly table: TableModel }> => {
			const saved = await d.save()

			expect(saved.result).toMatchObject({ kind: "written" })

			const bytes = saved.bytes as Uint8Array
			const reopened = shapeNamed(slideAt(await openOdpDeck(bytes), 0), "Table")

			return { bytes, content: text((await entriesOf(bytes)).get("content.xml")), table: tableIn(reopened) }
		}
	}
}

function typed(like: TextBody, words: string): TextBody {
	return { ...like, paragraphs: [{ pPr: {}, runs: [{ kind: "r", text: words, rPr: {} }] }] }
}

function defaultsOf(entry: TableCell | undefined): unknown {
	const level = entry?.text.lstStyle?.levels[0]

	return { algn: level?.algn, sz: level?.defRPr?.sz, b: level?.defRPr?.b }
}

function setFill(target: ShapeRef, r: number, c: number, fill: FillProps | "none"): DeckOp {
	return { family: "table", kind: "setCellProps", target, range: { row: r, col: c, rows: 1, cols: 1 }, props: { fill } }
}

const GRAPHIC: readonly (readonly [string, string])[] = [
	["loext:graphic-properties", '<loext:graphic-properties draw:fill="solid" draw:fill-color="#ff0000"/>'],
	["style:graphic-properties", '<style:graphic-properties draw:fill="solid" draw:fill-color="#ff0000"/>'],
	["a half transparent fill", '<loext:graphic-properties draw:fill="solid" draw:fill-color="#ff0000" draw:opacity="50%"/>'],
	["a transparency", '<loext:graphic-properties draw:fill="solid" draw:fill-color="#ff0000" draw:transparency="50%"/>'],
	["no fill", '<loext:graphic-properties draw:fill="none"/>'],
	["a gradient", '<loext:graphic-properties draw:fill="gradient" draw:fill-gradient-name="G"/>']
]

describe("a new fill on an ODP table cell", () => {
	for (const [what, properties] of GRAPHIC)
		for (const from of ["its own style", "a parent style", "its row's default"] as const)
			for (const fill of [BLUE, "none"] as const) {
				if (what === "no fill" && fill === "none") continue

				it(`replaces ${what} of ${from} by ${fill === "none" ? "none" : "a colour"}`, async () => {
					const automatic =
						from === "a parent style"
							? cellStyle("ce1", "", ' style:parent-style-name="Base"')
							: cellStyle("ce1", `${properties}<style:text-properties fo:font-size="30pt"/>`)
					const cells =
						from === "its row's default"
							? row(cell("A1") + cell("B1"), ' table:default-cell-style-name="ce1"')
							: row(cell("A1", ' table:style-name="ce1"') + cell("B1"))
					const d = await drive(
						deck(automatic, COLUMN + COLUMN + cells, "", from === "a parent style" ? cellStyle("Base", properties) : "")
					)

					await d.run(setFill(d.target(), 0, 0, fill))

					expect((await d.written()).table.rows[0]?.cells[0]?.props?.fill).toEqual(fill)
				})
			}

	it("writes a half transparent colour, and keeps the other cell's unsaved text", async () => {
		const d = await drive(deck("", COLUMN + COLUMN + row(cell("A1") + cell("B1"))))
		const half: FillProps = { kind: "solid", color: { kind: "srgb", rgb: "0000FF", mods: [{ name: "alpha", value: 40_000 }] } }

		await d.run(setFill(d.target(), 0, 0, half))
		await d.run({
			family: "table",
			kind: "setCellText",
			target: d.target(),
			row: 0,
			col: 1,
			body: typed({ bodyPr: {}, paragraphs: [] }, "Typed")
		})

		const { table } = await d.written()

		expect(table.rows[0]?.cells[0]?.props?.fill).toEqual(half)
		expect(table.rows[0]?.cells[1]?.text.paragraphs[0]?.runs).toMatchObject([{ text: "Typed" }])
	})

	it("refuses a gradient, which no save could write exactly, and leaves the deck as it was", async () => {
		const d = await drive(deck("", COLUMN + COLUMN + row(cell("A1") + cell("B1"))))
		const gradient: FillProps = {
			kind: "gradient",
			stops: [
				{ pos: 0, color: { kind: "srgb", rgb: "FF0000" } },
				{ pos: 100_000, color: { kind: "srgb", rgb: "0000FF" } }
			],
			linear: { angle: 0, scaled: false }
		}

		expect(await d.command(setFill(d.target(), 0, 0, gradient))).toMatchObject({ ok: false })
		expect(tableIn(d.shape()).rows[0]?.cells[0]?.props).toBeUndefined()
	})
})

const KEPT: readonly (readonly [string, string, string])[] = [
	["a gradient", 'draw:fill="gradient" draw:fill-gradient-name="G"', 'draw:fill-gradient-name="G"'],
	["a hatch", 'draw:fill="hatch" draw:fill-hatch-name="H"', 'draw:fill-hatch-name="H"'],
	["a half transparent colour", 'draw:fill="solid" draw:fill-color="#ff0000" draw:opacity="50%"', 'draw:opacity="50%"']
]

describe("an ODP table with a cell fill the model holds only nearly", () => {
	for (const [what, attributes, markup] of KEPT) {
		const source = deck(
			cellStyle("ce1", `<loext:graphic-properties ${attributes}/>`),
			COLUMN + COLUMN + row(cell("A1", ' table:style-name="ce1"') + cell("B1"))
		)

		it(`saves another cell's text and keeps ${what}`, async () => {
			const d = await drive(source)
			const before = tableIn(d.shape()).rows[0]?.cells[0]?.props?.fill
			const body = tableIn(d.shape()).rows[0]?.cells[1]?.text as TextBody

			expect(before).toBeDefined()
			await d.run({ family: "table", kind: "setCellText", target: d.target(), row: 0, col: 1, body: typed(body, "Typed") })

			const { content, table } = await d.written()

			expect(content).toContain(markup)
			expect(table.rows[0]?.cells[0]?.props?.fill).toEqual(before)
			expect(table.rows[0]?.cells[1]?.props).toBeUndefined()
		})

		it(`gives ${what} to the cells an insert or a split makes from it`, async () => {
			const d = await drive(source)
			const before = tableIn(d.shape()).rows[0]?.cells[0]?.props?.fill

			await d.run({ family: "table", kind: "insertRows", target: d.target(), at: 1, count: 2 })
			await d.run({ family: "table", kind: "insertColumns", target: d.target(), at: 0, count: 1, like: 0 })
			await d.run({ family: "table", kind: "split", target: d.target(), row: 0, col: 0 })

			const { table } = await d.written()
			const fills = table.rows.map(line => line.cells.map(entry => entry.props?.fill !== undefined))

			expect(fills).toEqual([
				[true, true, true, false],
				[true, true, true, false],
				[true, true, true, false]
			])
			expect(table.rows[2]?.cells[0]?.props?.fill).toEqual(before)
		})
	}

	it("keeps a hatch and the text defaults of a made cell whose original is deleted", async () => {
		const d = await drive(
			deck(
				cellStyle(
					"ce1",
					'<loext:graphic-properties draw:fill="hatch" draw:fill-hatch-name="H"/><style:text-properties fo:font-size="30pt"/>'
				),
				COLUMN + COLUMN + row(cell("A1") + cell("B1"), ' table:default-cell-style-name="ce1"')
			)
		)
		const before = tableIn(d.shape()).rows[0]?.cells[0]

		await d.run({ family: "table", kind: "insertRows", target: d.target(), at: 1, count: 1 })
		await d.run({ family: "table", kind: "deleteRows", target: d.target(), at: 0, count: 1 })

		const { table } = await d.written()

		expect(table.rows).toHaveLength(1)
		expect(table.rows[0]?.cells[1]?.props?.fill).toEqual(before?.props?.fill)
		expect(defaultsOf(table.rows[0]?.cells[1])).toMatchObject({ sz: 3000 })
	})

	it("writes the gradient of a cell an undo put back after its style left the file", async () => {
		const d = await drive(
			deck(
				cellStyle("ce1", '<loext:graphic-properties draw:fill="gradient" draw:fill-gradient-name="G"/>'),
				COLUMN + COLUMN + row(cell("A1", ' table:style-name="ce1"') + cell("B1"))
			)
		)
		const before = tableIn(d.shape()).rows[0]?.cells[0]?.props?.fill

		await d.run(setFill(d.target(), 0, 0, BLUE))
		expect((await d.written()).table.rows[0]?.cells[0]?.props?.fill).toEqual(BLUE)
		expect(await d.undo()).toMatchObject({ ok: true })
		expect((await d.written()).table.rows[0]?.cells[0]?.props?.fill).toEqual(before)
	})

	it("writes a cell an undo leaves without the fill its saved style gives", async () => {
		const d = await drive(deck("", COLUMN + COLUMN + row(cell("A1") + cell("B1"))))

		await d.run(setFill(d.target(), 0, 0, "none"))
		expect((await d.written()).table.rows[0]?.cells[0]?.props?.fill).toBe("none")
		expect(await d.undo()).toMatchObject({ ok: true })
		expect((await d.written()).table.rows[0]?.cells[0]?.props).toBeUndefined()
	})

	it("writes the gradient of a table the deck's file does not hold", async () => {
		const d = await drive(deck("", COLUMN + row(cell("A1"))))
		const fill: FillProps = {
			kind: "gradient",
			stops: [
				{ pos: 0, color: { kind: "srgb", rgb: "FF0000" } },
				{ pos: 100_000, color: { kind: "srgb", rgb: "0000FF" } }
			],
			linear: { angle: 5_400_000, scaled: false },
			rotWithShape: true
		}
		const flags = { firstRow: false, lastRow: false, firstCol: false, lastCol: false, bandRow: false, bandCol: false }

		await d.run({
			family: "shape",
			kind: "insert",
			slide: d.slide,
			index: 0,
			shape: {
				id: 0,
				name: "Pasted",
				hidden: false,
				kind: "frame",
				xfrm: { x: 0, y: 0, cx: 720_000, cy: 360_000, rot: 0, flipH: false, flipV: false },
				frame: {
					kind: "table",
					table: {
						grid: [720_000],
						rows: [{ h: 360_000, cells: [{ text: { bodyPr: {}, paragraphs: [{ pPr: {}, runs: [] }] }, props: { fill } }] }],
						flags
					}
				}
			}
		})

		const { bytes } = await d.written()

		expect(tableIn(shapeNamed(slideAt(await openOdpDeck(bytes), 0), "Pasted")).rows[0]?.cells[0]?.props?.fill).toEqual(fill)
	})
})

describe("an ODP cell a merge covers", () => {
	const HATCHED = cellStyle("ce1", '<loext:graphic-properties draw:fill="hatch" draw:fill-hatch-name="H"/>')
	const source = deck(HATCHED, COLUMN + COLUMN + row(cell("A1") + cell("B1", ' table:style-name="ce1"')))
	const merge = (target: ShapeRef): DeckOp => ({ family: "table", kind: "merge", target, range: { row: 0, col: 0, rows: 1, cols: 2 } })

	it("is saved with the fill and borders it was given before the merge", async () => {
		const grey: FillProps = { kind: "solid", color: { kind: "srgb", rgb: "CCCCCC" } }
		const d = await drive(source)

		await d.run(setFill(d.target(), 0, 1, grey))
		await d.run({
			family: "table",
			kind: "setCellProps",
			target: d.target(),
			range: { row: 0, col: 1, rows: 1, cols: 1 },
			props: { borders: { t: { w: 12_700, fill: BLUE } } }
		})
		await d.run(merge(d.target()))

		const reopened = await drive((await d.written()).bytes)

		await reopened.run({ family: "table", kind: "split", target: reopened.target(), row: 0, col: 0 })
		expect(tableIn(reopened.shape()).rows[0]?.cells[1]?.props).toEqual({ fill: grey, borders: { t: { w: 12_700, fill: BLUE } } })
	})

	it("never keeps the table from being saved for a fill no style of the file draws any more", async () => {
		const d = await drive(source)

		await d.run(setFill(d.target(), 0, 1, BLUE))
		await d.written()
		expect(await d.undo()).toMatchObject({ ok: true })
		await d.run(merge(d.target()))
		expect((await d.written()).table.rows[0]?.cells[1]?.hMerge).toBe(true)
	})
})

describe("an ODP table whose template's roles draw a hatch", () => {
	const roles =
		cellStyle("tplbody", '<style:text-properties fo:font-size="18pt"/>') +
		cellStyle(
			"tplband",
			'<loext:graphic-properties draw:fill="hatch" draw:fill-hatch-name="H"/><style:text-properties fo:font-size="18pt"/>'
		) +
		'<table:table-template table:name="TT"><table:body table:style-name="tplbody"/><table:odd-rows table:style-name="tplband"/><table:even-rows table:style-name="tplbody"/></table:table-template>'
	const banded = ' table:template-name="TT" table:use-banding-rows-styles="true"'

	for (const own of ["", ' table:style-name="ce1"'])
		it(`keeps it on the cells an insert moves to another role${own === "" ? "" : ", over their own style"}`, async () => {
			const d = await drive(
				deck(
					cellStyle("ce1", '<style:text-properties fo:font-size="30pt"/>'),
					COLUMN + row(cell("A1", own)) + row(cell("A2", ' table:style-name="filled"')) + row(cell("A3", own)),
					"",
					cellStyle("filled", '<loext:graphic-properties draw:fill="solid" draw:fill-color="#eeeeee"/>') + roles,
					banded
				)
			)
			const before = tableIn(d.shape()).rows[2]?.cells[0]

			expect(before?.props?.fill).toMatchObject({ kind: "pattern" })
			await d.run({ family: "table", kind: "insertRows", target: d.target(), at: 1, count: 1, like: 1 })

			for (let save = 0; save < 2; save++) {
				const { table } = await d.written()

				expect(table.rows[3]?.cells[0]?.props?.fill).toEqual(before?.props?.fill)
				expect(defaultsOf(table.rows[3]?.cells[0])).toEqual(defaultsOf(before))
				await d.run({
					family: "table",
					kind: "setCellText",
					target: d.target(),
					row: 0,
					col: 0,
					body: typed(tableIn(d.shape()).rows[0]?.cells[0]?.text as TextBody, "Typed")
				})
			}
		})
})

describe("an ODP table whose template's roles draw what its cells lack", () => {
	const roles =
		cellStyle("tplbody", '<style:text-properties fo:font-size="18pt"/>') +
		cellStyle(
			"tplhead",
			'<loext:graphic-properties draw:fill="solid" draw:fill-color="#333333" draw:textarea-vertical-align="middle" fo:padding-left="1cm" fo:padding-top="1cm"/><style:paragraph-properties fo:border-bottom="1pt solid #000000"/><style:text-properties fo:font-size="18pt"/>'
		) +
		cellStyle("tplband", '<loext:graphic-properties draw:fill="gradient" draw:fill-gradient-name="G"/>') +
		'<table:table-template table:name="TT"><table:first-row table:style-name="tplhead"/><table:body table:style-name="tplbody"/><table:odd-rows table:style-name="tplband"/><table:even-rows table:style-name="tplbody"/></table:table-template>'
	const source = deck(
		cellStyle("ce1", '<style:text-properties fo:font-size="30pt"/>'),
		COLUMN +
			["Head", "One", "Two", "Three"].map(each => row(cell(each))).join("") +
			row(cell("Four"), ' table:default-cell-style-name="ce1"'),
		"",
		roles,
		' table:template-name="TT" table:use-first-row-styles="true" table:use-banding-rows-styles="true"'
	)
	const lines = (kind: "insertRows" | "deleteRows", target: ShapeRef, at: number): DeckOp => ({
		family: "table",
		kind,
		target,
		at,
		count: 1
	})

	for (const [what, kind, at] of [
		["a row is inserted", "insertRows", 1],
		["the first rows are deleted", "deleteRows", 0]
	] as const)
		it(`saves them without it when ${what}, again and after an undo`, async () => {
			const d = await drive(source)
			const looks = (table: TableModel): unknown =>
				table.rows.map(line => {
					const { fill, borders, anchor, marL, marT } = line.cells[0]?.props ?? {}

					return [
						fill === "none" ? undefined : fill,
						borders?.b === "none" ? undefined : borders?.b,
						anchor === "t" ? undefined : anchor,
						marL ?? 91_440,
						marT ?? 45_720
					]
				})
			const saved = async (): Promise<void> => {
				const want = looks(tableIn(d.shape()))

				expect(looks((await d.written()).table)).toEqual(want)
			}

			if (kind === "deleteRows") await d.run(lines(kind, d.target(), at))

			await d.run(lines(kind, d.target(), at))
			await saved()
			await d.run(lines("insertRows", d.target(), 1))
			await saved()
			expect(await d.undo()).toMatchObject({ ok: true })
			await saved()
		})
})

describe("an ODP cell whose fill only its style holds", () => {
	for (const [what, head] of [
		["a border", '<style:paragraph-properties fo:border-bottom="1pt solid #000000"/>'],
		["an anchor", '<loext:graphic-properties draw:textarea-vertical-align="middle"/>']
	] as const)
		it(`keeps it through every save once its new role gives it ${what}`, async () => {
			const template =
				cellStyle("tplhead", head) +
				cellStyle("tplbody", "") +
				'<table:table-template table:name="TT"><table:first-row table:style-name="tplhead"/><table:body table:style-name="tplbody"/></table:table-template>'
			const d = await drive(
				deck(
					cellStyle("ce1", '<loext:graphic-properties draw:fill="hatch" draw:fill-hatch-name="H"/>'),
					COLUMN + COLUMN + row(cell("A1") + cell("B1")) + row(cell("A2", ' table:style-name="ce1"') + cell("B2")),
					"",
					template,
					' table:template-name="TT" table:use-first-row-styles="true"'
				)
			)
			const fill = tableIn(d.shape()).rows[1]?.cells[0]?.props?.fill

			expect(fill).toMatchObject({ kind: "pattern" })
			await d.run({ family: "table", kind: "deleteRows", target: d.target(), at: 0, count: 1 })

			for (const said of ["One", "Two", "Three"]) {
				expect((await d.written()).table.rows[0]?.cells[0]?.props?.fill).toEqual(fill)
				await d.run({
					family: "table",
					kind: "setCellText",
					target: d.target(),
					row: 0,
					col: 1,
					body: typed(tableIn(d.shape()).rows[0]?.cells[1]?.text as TextBody, said)
				})
			}
		})
})

describe("a page or table with a cell fill another ODP deck cannot be given", () => {
	const png = Uint8Array.from(
		atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg=="),
		c => c.charCodeAt(0)
	)
	const filled = (graphic: string): Uint8Array =>
		odpBytes({
			automatic: SIZES + cellStyle("ce1", `<loext:graphic-properties ${graphic}/>`),
			styles: `${RESOURCES}<draw:fill-image draw:name="P" xlink:href="Pictures/p.png" xlink:type="simple"/>`,
			body: `<draw:page draw:name="One" draw:master-page-name="M"><draw:frame draw:name="Table" svg:x="2cm" svg:y="4cm" svg:width="4cm" svg:height="1cm"><table:table>${COLUMN}${row(cell("A1", ' table:style-name="ce1"'))}</table:table></draw:frame></draw:page>`,
			extra: [{ name: "Pictures/p.png", data: png, mediaType: "image/png" }]
		})

	for (const [what, graphic] of [
		["hatch", 'draw:fill="hatch" draw:fill-hatch-name="H"'],
		["picture", 'draw:fill="bitmap" draw:fill-image-name="P" style:repeat="stretch"']
	] as const) {
		it(`is not copied with a ${what}`, async () => {
			const from = await drive(filled(graphic))

			expect(await clipSlides(from.context, [from.slide])).toMatchObject({ ok: false, refusal: "unsupported" })
		})

		it(`is not pasted with a ${what}`, async () => {
			const from = await drive(filled(graphic))
			const to = await drive(deck("", COLUMN + row(cell("A1"))))
			const { sourceId: _sourceId, src: _src, frame: _frame, ...shape } = from.shape()
			const { src: _table, ...table } = tableIn(from.shape())
			const op: DeckOp = {
				family: "shape",
				kind: "insert",
				slide: to.slide,
				index: 0,
				shape: { ...shape, frame: { kind: "table", table } }
			}

			expect(await to.command(op)).toMatchObject({ ok: false })
			await to.run({ family: "table", kind: "insertRows", target: to.target(), at: 1, count: 1 })
			await to.written()
		})
	}

	it("goes with a gradient or a half transparent colour", async () => {
		for (const [, graphic] of KEPT.filter(([what]) => what !== "a hatch")) {
			const from = await drive(filled(graphic))
			const to = await drive(deck("", COLUMN + row(cell("A1"))))
			const copied = await clipSlides(from.context, [from.slide])

			if (!copied.ok) throw new Error(copied.refusal)

			const op = importSlidesOp(copied.slides, to.session.deck.slides, 0)

			if (typeof op === "string") throw new Error(op)

			await to.run(op)

			const saved = await to.save()

			expect(saved.result).toMatchObject({ kind: "written" })
			expect(
				tableIn(shapeNamed(slideAt(await openOdpDeck(saved.bytes as Uint8Array), 1), "Table")).rows[0]?.cells[0]?.props?.fill
			).toEqual(tableIn(from.shape()).rows[0]?.cells[0]?.props?.fill)
		}
	})
})

describe("the text defaults of an ODP table's cell styles", () => {
	const BIG = cellStyle(
		"ce1",
		'<style:paragraph-properties fo:text-align="center"/><style:text-properties fo:font-size="30pt" fo:font-weight="bold"/>'
	)
	const SMALL = cellStyle("ce2", '<style:text-properties fo:font-size="8pt"/>')
	const big = { algn: "ctr", sz: 3000, b: true }
	const small = { algn: undefined, sz: 800, b: undefined }
	const byColumn = (name: string, attributes = ""): string =>
		`<table:table-column table:style-name="co1" table:default-cell-style-name="${name}"${attributes}/>`
	const sources: readonly (readonly [string, string])[] = [
		["the row", COLUMN + COLUMN + row(cell("A1") + cell("B1"), ' table:default-cell-style-name="ce1"')],
		["the column", byColumn("ce1") + byColumn("ce1") + row(cell("A1") + cell("B1"))],
		["the cell", COLUMN + COLUMN + row(cell("A1", ' table:style-name="ce1"') + cell("B1", ' table:style-name="ce1"'))]
	]

	for (const [from, table] of sources)
		it(`stay when a row is inserted or another cell typed into, given by ${from}, and go to the new cells`, async () => {
			const d = await drive(deck(BIG, table))
			const body = tableIn(d.shape()).rows[0]?.cells[0]?.text as TextBody

			await d.run({ family: "table", kind: "insertRows", target: d.target(), at: 1, count: 1 })
			await d.run({ family: "table", kind: "setCellText", target: d.target(), row: 0, col: 0, body: typed(body, "Typed") })

			expect(tableIn(d.shape()).rows[1]?.cells.map(defaultsOf)).toEqual([big, big])
			expect((await d.written()).table.rows.map(line => line.cells.map(defaultsOf))).toEqual([
				[big, big],
				[big, big]
			])
		})

	it("come from the column a cell stands in in the file, repeats and covered cells counted, whatever columns were put in or taken out", async () => {
		const d = await drive(
			deck(
				BIG + SMALL,
				`<table:table-header-columns>${byColumn("ce1", ' table:number-columns-repeated="2"')}</table:table-header-columns>${byColumn("ce2")}${byColumn("ce1")}` +
					row(
						`${cell("A1", ' table:number-columns-spanned="2"')}<table:covered-table-cell/>${cell("", ' table:number-columns-repeated="2"')}`
					)
			)
		)

		await d.run({ family: "table", kind: "insertColumns", target: d.target(), at: 2, count: 1, like: 2 })
		expect((await d.written()).table.rows[0]?.cells.map(defaultsOf)).toEqual([big, big, small, small, big])

		const e = await drive(deckOfRepeats())

		await e.run({ family: "table", kind: "deleteColumns", target: e.target(), at: 1, count: 1 })
		expect((await e.written()).table.rows[0]?.cells.map(defaultsOf)).toEqual([small, big, small])
	})

	// Three columns of one repeated cell, each column's default another.
	function deckOfRepeats(): Uint8Array {
		return deck(
			BIG + SMALL,
			byColumn("ce2") + byColumn("ce2") + byColumn("ce1") + byColumn("ce2") + row(cell("", ' table:number-columns-repeated="4"'))
		)
	}

	const words = (d: Awaited<ReturnType<typeof drive>>, r: number, c: number, said: string): DeckOp => ({
		family: "table",
		kind: "setCellText",
		target: d.target(),
		row: r,
		col: c,
		body: typed(tableIn(d.shape()).rows[r]?.cells[c]?.text as TextBody, said)
	})

	// The styles of a template's roles give text defaults of their own under a cell's.
	const TEMPLATE = `${cellStyle("tplbody", '<style:text-properties fo:font-style="italic"/>')}<table:table-template table:name="TT"><table:body table:style-name="tplbody"/></table:table-template>`

	for (const [what, graphic] of [
		["plain", ""],
		["hatched", '<loext:graphic-properties draw:fill="hatch" draw:fill-hatch-name="H"/>']
	] as const)
		it(`stay for ${what} cells when two edits were saved, one undone, and the table saved again`, async () => {
			const bordered = cellStyle(
				"ce1",
				`${graphic}<style:paragraph-properties fo:border-left="0.5pt solid #00ff00" fo:text-align="center" fo:margin-left="0.5cm"><style:tab-stops><style:tab-stop style:position="2cm" style:type="center"/></style:tab-stops></style:paragraph-properties><style:text-properties style:font-name="F" fo:font-size="30pt" fo:font-weight="bold"/>`
			)
			const own = ' table:style-name="ce1"'
			const d = await drive(
				deck(
					bordered + SMALL,
					COLUMN + COLUMN + row(cell("A1", own) + cell("B1", own)) + row(cell("A2") + cell("B2", own)),
					"",
					TEMPLATE,
					' table:template-name="TT"'
				)
			)
			const levels = (table: TableModel): unknown => table.rows.map(line => line.cells.map(entry => entry.text.lstStyle?.levels[0]))
			const before = tableIn(d.shape())

			expect(before.rows[1]?.cells[1]?.text.lstStyle?.levels[0]).toMatchObject({ algn: "ctr", defRPr: { sz: 3000, i: true } })
			await d.run(setFill(d.target(), 0, 1, BLUE))
			await d.run(setFill(d.target(), 0, 1, { kind: "solid", color: { kind: "srgb", rgb: "CCCCCC" } }))
			await d.written()
			expect(await d.undo()).toMatchObject({ ok: true })

			const { table } = await d.written()

			expect(table.rows[0]?.cells[1]?.props?.fill).toEqual(BLUE)
			expect(table.rows[1]?.cells[1]?.props?.fill).toEqual(before.rows[1]?.cells[1]?.props?.fill)
			expect(levels(table)).toEqual(levels(before))
		})

	it("leave out what only the template role of the cell's new place gives", async () => {
		const template =
			cellStyle(
				"tplhead",
				'<style:paragraph-properties fo:text-align="center" fo:margin-left="1cm"/><style:text-properties fo:font-size="30pt" fo:font-weight="bold" fo:color="#ffffff" fo:background-color="#00ff00"/>'
			) +
			cellStyle("tplbody", "") +
			'<table:table-template table:name="TT"><table:first-row table:style-name="tplhead"/><table:body table:style-name="tplbody"/></table:table-template>'
		const d = await drive(
			deck(
				"",
				COLUMN + row(cell("Head")) + row(cell("One")),
				"",
				template,
				' table:template-name="TT" table:use-first-row-styles="true"'
			)
		)

		await d.run({ family: "table", kind: "deleteRows", target: d.target(), at: 0, count: 1 })

		const { content, table } = await d.written()

		expect(table.rows[0]?.cells[0]?.text.lstStyle?.levels[0]).toMatchObject({ algn: "l", marL: 0, defRPr: { sz: 1800, b: false } })
		expect(table.rows[0]?.cells[0]?.text.lstStyle?.levels[0]?.defRPr).not.toHaveProperty("fill")
		expect(table.rows[0]?.cells[0]?.text.lstStyle?.levels[0]?.defRPr).not.toHaveProperty("highlight")
		expect(content).toContain('style:use-window-font-color="true"')
	})

	it("are the deck's own where only the template role of the cell's new place gives others", async () => {
		const styles =
			'<style:default-style style:family="graphic"><style:paragraph-properties fo:text-align="center"/><style:text-properties fo:font-size="24pt" fo:color="#336699"/></style:default-style>' +
			cellStyle(
				"tplhead",
				'<style:paragraph-properties fo:text-align="end"/><style:text-properties fo:font-size="32pt" fo:font-weight="bold" fo:color="#ffffff"/>'
			) +
			cellStyle("tplbody", "") +
			'<table:table-template table:name="TT"><table:first-row table:style-name="tplhead"/><table:body table:style-name="tplbody"/></table:table-template>'
		const d = await drive(
			deck(
				"",
				COLUMN + row(cell("Head")) + row(cell("One")),
				"",
				styles,
				' table:template-name="TT" table:use-first-row-styles="true"'
			)
		)

		await d.run({ family: "table", kind: "deleteRows", target: d.target(), at: 0, count: 1 })
		expect((await d.written()).table.rows[0]?.cells[0]?.text.lstStyle?.levels[0]).toMatchObject({
			algn: "ctr",
			defRPr: { sz: 2400, b: false, fill: { kind: "solid", color: { kind: "srgb", rgb: "336699" } } }
		})
	})

	it("are those of a cell without text too", async () => {
		const d = await drive(deck(BIG, COLUMN + COLUMN + row(cell("A1") + "<table:table-cell/>", ' table:default-cell-style-name="ce1"')))

		expect(defaultsOf(tableIn(d.shape()).rows[0]?.cells[1])).toEqual(big)
	})

	it("go with the text a merge takes from another cell", async () => {
		const d = await drive(
			deck(BIG + SMALL, byColumn("ce1") + byColumn("ce2") + byColumn("ce1") + row("<table:table-cell/>" + cell("B1") + cell("C1")))
		)

		await d.run({ family: "table", kind: "merge", target: d.target(), range: { row: 0, col: 0, rows: 1, cols: 2 } })
		expect(defaultsOf(tableIn(d.shape()).rows[0]?.cells[0])).toEqual(small)

		const { table } = await d.written()

		expect(table.rows[0]?.cells[0]?.text.paragraphs[0]?.runs).toMatchObject([{ text: "B1" }])
		expect(defaultsOf(table.rows[0]?.cells[0])).toEqual(small)
		expect(defaultsOf(table.rows[0]?.cells[2])).toEqual(big)
	})

	for (const saved of [false, true])
		it(`are in the deck as in the file for a cell a split uncovers${saved ? " after a save" : ""}`, async () => {
			const hatched = cellStyle(
				"ce1",
				'<loext:graphic-properties draw:fill="hatch" draw:fill-hatch-name="H"/><style:text-properties fo:font-size="30pt" fo:font-weight="bold"/>'
			)
			const d = await drive(
				deck(
					hatched,
					COLUMN +
						COLUMN +
						row(
							`${cell("A1", ' table:number-columns-spanned="2"')}<table:covered-table-cell/>`,
							' table:default-cell-style-name="ce1"'
						) +
						row(cell("A2") + cell("B2"))
				)
			)
			const fill = tableIn(d.shape()).rows[0]?.cells[1]?.props?.fill

			expect(fill).toBeDefined()

			if (saved) {
				await d.run(words(d, 1, 0, "First"))
				await d.written()
			}

			await d.run({ family: "table", kind: "split", target: d.target(), row: 0, col: 0 })
			await d.run(words(d, 0, 1, "Typed"))
			expect(defaultsOf(tableIn(d.shape()).rows[0]?.cells[1])).toEqual({ algn: undefined, sz: 3000, b: true })

			const { table } = await d.written()

			expect(defaultsOf(table.rows[0]?.cells[1])).toEqual({ algn: undefined, sz: 3000, b: true })
			expect(table.rows[0]?.cells[1]?.props?.fill).toEqual(fill)
		})

	it("go with the text of a merged cell whose first row is deleted", async () => {
		const d = await drive(
			deck(
				BIG + SMALL,
				COLUMN +
					COLUMN +
					row(cell("A1", ' table:number-rows-spanned="2"') + cell("B1"), ' table:default-cell-style-name="ce1"') +
					row(`<table:covered-table-cell/>${cell("B2")}`, ' table:default-cell-style-name="ce2"')
			)
		)

		await d.run({ family: "table", kind: "deleteRows", target: d.target(), at: 0, count: 1 })
		expect((await d.written()).table.rows[0]?.cells.map(defaultsOf)).toEqual([big, small])
	})
})

const LINK: Action = { kind: "url", href: "https://example.org/" }
const listeners = (listener: string): string => `<office:event-listeners>${listener}</office:event-listeners>`
const SCRIPT =
	'<script:event-listener script:language="ooo:script" script:event-name="dom:click" xlink:href="vnd.sun.star.script:Standard.M.Go?language=Basic&amp;location=document" xlink:type="simple"/>'
const NEXT = '<presentation:event-listener script:event-name="dom:click" presentation:action="next-page"/>'

describe("a click action and a content edit of one ODP frame", () => {
	const PLAIN = COLUMN + COLUMN + row(cell("A1") + cell("B1"))
	const insert = (target: ShapeRef): DeckOp => ({ family: "table", kind: "insertRows", target, at: 1, count: 1 })

	for (const order of ["action first", "row first"] as const)
		it(`saves a table's (${order})`, async () => {
			const d = await drive(deck("", PLAIN))
			const ops = [actionOp(d.target(), "click", LINK), insert(d.target())]

			for (const op of order === "action first" ? ops : ops.toReversed()) await d.run(op)

			const { bytes, table } = await d.written()

			expect(table.rows).toHaveLength(2)
			expect(shapeNamed(slideAt(await openOdpDeck(bytes), 0), "Table").actions?.click).toEqual(LINK)
		})

	it("saves an action set after the row's save", async () => {
		const d = await drive(deck("", PLAIN))

		await d.run(insert(d.target()))
		await d.written()
		await d.run(actionOp(d.target(), "click", LINK))
		await d.run(insert(d.target()))
		expect((await d.written()).content).toContain('xlink:href="https://example.org/"')
	})

	it("takes a removed action's listener out", async () => {
		const d = await drive(deck("", PLAIN, listeners(NEXT)))

		await d.run(actionOp(d.target(), "click", undefined))
		await d.run(insert(d.target()))
		expect((await d.written()).content).not.toContain("event-listener")
	})

	for (const [what, markup] of [
		["a script's", SCRIPT],
		["a jump's", NEXT]
	] as const)
		it(`keeps ${what} listener as the file has it when only the content changes`, async () => {
			const d = await drive(deck("", PLAIN, listeners(markup)))

			await d.run(insert(d.target()))
			expect((await d.written()).content).toContain(listeners(markup))
		})

	it("keeps the link around a frame, and writes another in its place", async () => {
		const linked = odpBytes({
			automatic: SIZES,
			body: `<draw:page draw:name="One" draw:master-page-name="M"><draw:a xlink:type="simple" xlink:href="https://filen.io/"><draw:frame draw:name="Table" svg:x="2cm" svg:y="4cm" svg:width="8cm" svg:height="2cm"><table:table>${PLAIN}</table:table></draw:frame></draw:a></draw:page>`
		})
		const d = await drive(linked)

		await d.run(insert(d.target()))
		expect((await d.written()).content).toContain('<draw:a xlink:type="simple" xlink:href="https://filen.io/">')
		await d.run(insert(d.target()))
		await d.run(actionOp(d.target(), "click", LINK))

		const { content } = await d.written()

		expect(content).not.toContain("https://filen.io/")
		expect(content).toContain('xlink:href="https://example.org/"')
	})

	it("saves a chart's, and keeps a script's listener when only the chart changes", async () => {
		const made = await driveSession(odpBytes({ body: '<draw:page draw:name="One" draw:master-page-name="M"/>' }), "odp")
		const first = made.session.deck.slides[0] ?? (0 as never)

		await odpParts(made.session.deck)?.slide(first)
		expect(
			await made.command(
				insertChartOp(made.session.deck, first, 0, "column", sampleChartCells({ categories: ["A", "B"], series: ["S"] }))
			)
		).toMatchObject({ ok: true })

		const source = (await made.save()).bytes as Uint8Array
		const contentOf = async (bytes: Uint8Array | undefined): Promise<string> =>
			text((await entriesOf(bytes as Uint8Array)).get("content.xml"))
		const d = await drive(source)

		await d.run(actionOp(d.target(), "click", LINK))
		await d.run(chartEditOp(d.target(), chartTitleEdit("Sales")))

		const saved = await d.save()

		expect(saved.result).toMatchObject({ kind: "written" })
		expect(await contentOf(saved.bytes)).toContain('xlink:href="https://example.org/"')

		// The same chart in a frame with a script's listener.
		const entries = await entriesOf(source)
		const content = text(entries.get("content.xml")).replace(/<\/draw:frame>/u, `${listeners(SCRIPT)}</draw:frame>`)
		const scripted = await drive(
			buildZip(
				[...entries].map(([name, data]) => ({
					name,
					data: name === "content.xml" ? encodeUtf8(content) : data,
					...(name === "mimetype" ? { method: 0 } : {})
				}))
			)
		)

		await scripted.run(chartEditOp(scripted.target(), chartTitleEdit("Sales")))

		const kept = await scripted.save()

		expect(kept.result).toMatchObject({ kind: "written" })
		expect(await contentOf(kept.bytes)).toContain(listeners(SCRIPT))
	})
})
