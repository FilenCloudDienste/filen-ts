import { describe, expect, it } from "vitest"
import { strFromU8, unzipSync } from "fflate"
import { bytesSource } from "@filen/office/core/opc"
import { convertSheet } from "../core/ods/convert/index"
import { openOds } from "../core/ods/open"
import { RenderStyleTable } from "../core/sheet/session"
import type { SheetCommand, SheetRenderStyle } from "../core/sheet/protocol"
import type { SheetStore } from "../core/xlsx/model/store"
import { XlsxDocument } from "../core/xlsx/edit/document"
import { openXlsx } from "../core/xlsx/package/open"
import type { XlsxWorkbook } from "../core/xlsx/model/workbook"
import { inThreadSheetHost } from "../dom/sheet/host"
import { layoutText, runStyle, TextMeasurer } from "../react/sheet/paint/text"
import { odsBytes, odsContent, table } from "./odsFixtures"
import { RecordingCanvas } from "./sheetGridCanvas"
import { IMMEDIATE } from "./sheetSessionFixtures"
import { buildWorkbook, SML } from "./xlsxReadFixtures"

// How an OpenDocument cell looks, and what a save writes of it: a span over its cell's text properties, indents that
// are no whole level, repeated content.

const HEADING =
	'<style:style style:name="heading" style:family="table-cell" style:parent-style-name="Default"><style:text-properties style:font-name="Georgia" fo:font-family="Georgia" fo:font-size="24pt" fo:font-weight="bold" style:text-underline-style="solid" style:text-position="super 58%" fo:color="#ff0000"/></style:style>'
const SPANS =
	'<style:style style:name="T1" style:family="text"><style:text-properties fo:font-style="italic"/></style:style>' +
	'<style:style style:name="T2" style:family="text"><style:text-properties fo:font-weight="normal" fo:font-style="normal" style:text-underline-style="none" style:text-line-through-style="none" style:text-position="0% 100%"/></style:style>'

// What LibreOffice writes of plain words in a cell with every effect: a strikethrough turned off by its type alone, the
// automatic colour as an attribute of its own.
const LIBRE_PLAIN =
	'<style:text-properties style:use-window-font-color="true" style:text-outline="false" style:text-line-through-type="none" fo:font-style="normal" fo:text-shadow="none" style:text-underline-style="none" fo:font-weight="normal"/>'
const LOUD =
	'<style:text-properties fo:font-size="11pt" fo:color="#ff0000" fo:font-weight="bold" fo:font-style="italic" style:text-underline-style="solid" style:text-line-through-style="solid" style:text-line-through-type="single" style:text-outline="true" fo:text-shadow="1pt 1pt"/>'

const RICH = odsBytes({
	automatic: HEADING + SPANS,
	body: table(
		"S",
		'<table:table-row><table:table-cell table:style-name="heading" office:value-type="string"><text:p>whole <text:span text:style-name="T1">slanted</text:span> <text:span text:style-name="T2">plain</text:span></text:p></table:table-cell></table:table-row>'
	)
})

// The look each piece of A1's text is drawn in, by the text.
function drawn(workbook: XlsxWorkbook, kind: "ods" | "xlsx"): Map<string, { style: SheetRenderStyle; css: string }> {
	const looks = new RenderStyleTable()
	const document = new XlsxDocument(workbook, looks, { kind })
	const store = workbook.sheets[0]?.model?.store as SheetStore
	const slot = store.locate(0, 0)
	const xf = store.style(slot)
	const runs = document.richRuns(store.value(slot), xf, -1)
	const cell = document.styles.renderStyle(xf)
	const text = workbook.sharedStrings.text(store.value(slot))
	const lines = layoutText(
		new TextMeasurer(new RecordingCanvas()),
		text,
		(runs?.starts ?? []).map((start, k) => ({ start, style: looks.styles[runs?.styles[k] ?? 0] ?? {} })),
		cell,
		{ wrap: false, width: 1000, base: document.styles.renderStyle(0), fallback: "sans-serif", scale: 1 }
	)

	return new Map(
		(lines[0]?.fragments ?? []).map(fragment => [fragment.text.trim(), { style: fragment.style, css: fragment.font.css }] as const)
	)
}

async function odsWorkbook(bytes: Uint8Array): Promise<XlsxWorkbook> {
	const opened = await openOds(bytesSource(bytes))

	if (!opened.ok) throw new Error(opened.message)

	return opened.workbook
}

// The file with `commands` applied to its first sheet, the last `undone` undone, saved (and read back by the save's check).
async function saved(
	bytes: Uint8Array,
	commands: (sheet: number) => readonly SheetCommand[],
	kind: "ods" | "xlsx" = "ods",
	undone = 0
): Promise<Uint8Array> {
	const result = await inThreadSheetHost().open(bytes.slice(), { kind, slicing: IMMEDIATE }, () => undefined)

	if (result.kind !== "opened") throw new Error(result.kind)

	await result.session.intent()

	for (const command of commands(result.info.sheets[0]?.id ?? 0)) {
		const applied = await result.session.command(command)

		if (!applied.ok) throw new Error(`${command.type} refused`)
	}

	for (let k = 0; k < undone; k++) await result.session.undo()

	const out = await result.session.save()

	result.session.close()

	if (!out.ok) throw new Error(`${out.reason}: ${out.message}`)

	return out.bytes
}

function restyle(patch: Extract<SheetCommand, { type: "format.apply" }>["patch"], endRow = 0): (sheet: number) => readonly SheetCommand[] {
	return sheet => [{ type: "format.apply", sheet, ranges: [{ startRow: 0, startCol: 0, endRow, endCol: 0 }], patch }]
}

describe("a span in a formatted cell", () => {
	it("shows the cell's look with what the span sets over it", async () => {
		const looks = drawn(await odsWorkbook(RICH), "ods")

		expect(looks.get("slanted")?.style).toEqual({ ...looks.get("whole")?.style, italic: true })
		expect(looks.get("slanted")?.css).toMatch(/^italic bold .*"Georgia"/)
		expect(looks.get("slanted")?.style).toMatchObject({ size: 24, color: 0xff0000, underline: "single", script: "superscript" })
	})

	it("shows none of the cell's effects the span turns off", async () => {
		expect(drawn(await odsWorkbook(RICH), "ods").get("plain")?.style).toEqual({ font: "Georgia", size: 24, color: 0xff0000 })
	})

	it("takes an off value from the span's own styles, not from the family's default style", async () => {
		const workbook = await odsWorkbook(
			odsBytes({
				styles:
					'<style:default-style style:family="text"><style:text-properties fo:font-weight="normal"/></style:default-style>' +
					'<style:style style:name="Default" style:family="table-cell"/>' +
					'<style:style style:name="Upright" style:family="text"><style:text-properties fo:font-style="normal"/></style:style>',
				automatic:
					'<style:style style:name="both" style:family="table-cell" style:parent-style-name="Default"><style:text-properties fo:font-weight="bold" fo:font-style="italic"/></style:style>' +
					'<style:style style:name="T1" style:family="text" style:parent-style-name="Upright"><style:text-properties fo:color="#0000ff"/></style:style>',
				body: table(
					"S",
					'<table:table-row><table:table-cell table:style-name="both" office:value-type="string"><text:p>a <text:span text:style-name="T1">blue</text:span></text:p></table:table-cell></table:table-row>'
				)
			})
		)
		const blue = drawn(workbook, "ods").get("blue")?.style

		expect([blue?.bold, blue?.italic, blue?.color]).toEqual([true, undefined, 0x0000ff])
	})

	it("turns off what LibreOffice writes as off, the cell's colour too", async () => {
		const bytes = odsBytes({
			automatic:
				`<style:style style:name="loud" style:family="table-cell" style:parent-style-name="Default">${LOUD}</style:style>` +
				`<style:style style:name="T1" style:family="text">${LIBRE_PLAIN}</style:style>` +
				'<style:style style:name="T2" style:family="text"><style:text-properties style:use-window-font-color="true" fo:font-style="normal"/></style:style>',
			body: table(
				"S",
				'<table:table-row><table:table-cell table:style-name="loud" office:value-type="string"><text:p>loud <text:span text:style-name="T1">plain</text:span> <text:span text:style-name="T2">black</text:span></text:p></table:table-cell></table:table-row>'
			)
		})
		const looks = (of: Uint8Array) => odsWorkbook(of).then(workbook => drawn(workbook, "ods"))

		expect((await looks(bytes)).get("loud")?.style).toMatchObject({ strike: true, color: 0xff0000 })
		expect((await looks(bytes)).get("plain")?.style).toEqual({ font: "Liberation Sans", size: 11 })
		expect((await looks(bytes)).get("black")?.style).toMatchObject({ bold: true, strike: true, underline: "single" })
		expect((await looks(bytes)).get("black")?.style.color).toBeUndefined()

		// Written again.
		const again = await saved(bytes, sheet => [
			{ type: "spelling.change", sheet, row: 0, col: 0, from: 0, to: 4, word: "loud", replacement: "LOUD" }
		])

		expect((await looks(again)).get("plain")?.style).toEqual({ font: "Liberation Sans", size: 11 })
		expect((await looks(again)).get("black")?.style.color).toBeUndefined()
	})

	it("is struck by its own style over a parent that is not", async () => {
		const workbook = await odsWorkbook(
			odsBytes({
				styles: '<style:style style:name="Default" style:family="table-cell"><style:text-properties style:text-line-through-style="none" style:text-line-through-type="none"/></style:style>',
				automatic:
					'<style:style style:name="struck" style:family="table-cell" style:parent-style-name="Default"><style:text-properties style:text-line-through-style="solid"/></style:style>',
				body: table(
					"S",
					'<table:table-row><table:table-cell table:style-name="struck" office:value-type="string"><text:p>x</text:p></table:table-cell></table:table-row>'
				)
			})
		)
		const store = workbook.sheets[0]?.model?.store as SheetStore

		expect(
			new XlsxDocument(workbook, new RenderStyleTable(), { kind: "ods" }).styles.renderStyle(store.style(store.locate(0, 0))).strike
		).toBe(true)
	})

	it("takes an effect given to the whole cell in place of its own", async () => {
		const looks = async (patch: Parameters<typeof restyle>[0], undone = 0) =>
			drawn(await odsWorkbook(await saved(RICH, restyle(patch), "ods", undone)), "ods")
		const bold = await looks({ bold: true })

		expect([bold.get("plain")?.style.bold, bold.get("plain")?.style.underline]).toEqual([true, undefined])
		expect(bold.get("slanted")?.style).toMatchObject({ bold: true, italic: true })

		const upright = await looks({ italic: false })

		// Now in the cell's look, so one with the text before it.
		expect(upright.get("whole slanted")?.style).toMatchObject({ font: "Georgia", bold: true, underline: "single" })
		expect(upright.get("whole slanted")?.style.italic).toBeUndefined()
		expect((await looks({ italic: false }, 1)).get("slanted")?.style.italic).toBe(true)
	})

	it("follows the cell's format as it changes, and keeps what it turns off when the cell is written again", async () => {
		const bytes = await saved(RICH, sheet => [
			...restyle({ color: 0x00ff00, size: 12 })(sheet),
			{ type: "spelling.change", sheet, row: 0, col: 0, from: 0, to: 5, word: "whole", replacement: "all" }
		])
		const looks = drawn(await odsWorkbook(bytes), "ods")

		expect(looks.get("all")?.style).toMatchObject({ bold: true, size: 12, color: 0x00ff00 })
		expect(looks.get("slanted")?.style).toEqual({ ...looks.get("all")?.style, italic: true })
		expect(looks.get("plain")?.style).toEqual({ font: "Georgia", size: 12, color: 0x00ff00 })
	})
})

describe("a word corrected across the runs of rich text", () => {
	const span = (style: string, text: string): string => `<text:span text:style-name="${style}">${text}</text:span>`
	// A1's text runs as the saved file reads back, `paragraphs` its markup.
	const corrected = async (paragraphs: string, from: number, to: number, word: string, replacement: string) => {
		const workbook = await correct(paragraphs, from, to, word, replacement)
		const store = workbook.sheets[0]?.model?.store as SheetStore

		return (workbook.sharedStrings.runs(store.value(store.locate(0, 0))) ?? []).map(run => [run.text, run.font])
	}
	const correct = async (paragraphs: string, from: number, to: number, word: string, replacement: string) =>
		odsWorkbook(
			await saved(
				odsBytes({
					automatic:
						'<style:style style:name="I" style:family="text"><style:text-properties fo:font-style="italic"/></style:style>' +
						'<style:style style:name="B" style:family="text"><style:text-properties fo:font-weight="bold"/></style:style>',
					body: table(
						"S",
						`<table:table-row><table:table-cell office:value-type="string">${paragraphs}</table:table-cell></table:table-row>`
					)
				}),
				sheet => [{ type: "spelling.change", sheet, row: 0, col: 0, from, to, word, replacement }]
			)
		)

	it("is saved where the run between two of one look is gone", async () => {
		const italic = drawn(
			await correct(`<text:p>${span("I", "say t")}${span("B", "e")}${span("I", "h word")}</text:p>`, 4, 7, "teh", "the"),
			"ods"
		)

		expect([...italic.keys()]).toEqual(["say the word"])
		expect(italic.get("say the word")?.style.italic).toBe(true)

		const plain = drawn(
			await correct(`<text:p>say t${span("B", "e")}h word ${span("I", "slanted")}</text:p>`, 4, 7, "teh", "the"),
			"ods"
		)

		expect([...plain.keys()]).toEqual(["say the word", "slanted"])
		expect(plain.get("say the word")?.style.bold).toBeUndefined()
	})

	it("is saved where the run its last letters start goes on into the next line", async () => {
		const italic = expect.objectContaining({ italic: true })
		const bold = expect.objectContaining({ bold: true })

		expect(await corrected(`<text:p>${span("I", "say te")}h</text:p><text:p>next</text:p>`, 4, 7, "teh", "the")).toEqual([
			["say the\n", italic],
			["next", null]
		])
		expect(await corrected(`<text:p>te${span("B", "h")}</text:p><text:p>${span("B", "next")}</text:p>`, 0, 3, "teh", "the")).toEqual([
			["the\n", null],
			["next", bold]
		])
		expect(await corrected(`<text:p>${span("I", "te")}h</text:p><text:p/>`, 0, 3, "teh", "the")).toEqual([["the\n", italic]])
		// The line end brings the runs around it together.
		expect(await corrected(`<text:p>${span("I", "te")}h</text:p><text:p>${span("I", "next")}</text:p>`, 0, 3, "teh", "the")).toEqual([
			["the\nnext", italic]
		])
	})
})

// A1 (and B1, in the default format) of an .xlsx holding `runs`, A1 in the font `font`.
function xlsxRich(font: string, runs: string): Uint8Array {
	return buildWorkbook({
		sheets: [
			{
				name: "S",
				body: '<sheetData><row r="1"><c r="A1" s="1" t="s"><v>0</v></c><c r="B1" t="s"><v>0</v></c></row></sheetData>'
			}
		],
		sharedStrings: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<sst xmlns="${SML}" count="2" uniqueCount="1"><si>${runs}</si></sst>`,
		styles: `<fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font>${font}<sz val="11"/><name val="Calibri"/></font></fonts><fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills><borders count="1"><border/></borders><cellStyleXfs count="1"><xf/></cellStyleXfs><cellXfs count="2"><xf/><xf fontId="1" applyFont="1"/></cellXfs>`
	})
}

async function xlsxLooks(bytes: Uint8Array): Promise<Map<string, { style: SheetRenderStyle; css: string }>> {
	const opened = await openXlsx(bytesSource(bytes))

	if (!opened.ok) throw new Error(opened.message)

	await opened.workbook.load(opened.workbook.sheets[0]?.id ?? 0)

	return drawn(opened.workbook, "xlsx")
}

const CALIBRI = '<sz val="11"/><rFont val="Calibri"/>'
const TOTAL_NET = `<r><rPr>${CALIBRI}</rPr><t xml:space="preserve">Total </t></r><r><rPr><i/><color rgb="FF0000FF"/>${CALIBRI}</rPr><t>net</t></r>`

describe("a rich text run of an .xlsx", () => {
	it("is not bold in a bold cell when its own font is not", async () => {
		const looks = await xlsxLooks(
			xlsxRich("<b/><u/>", `<r><t xml:space="preserve">bold </t></r><r><rPr>${CALIBRI}</rPr><t>plain</t></r>`)
		)

		expect(looks.get("bold")?.style).toMatchObject({ bold: true, underline: "single" })
		expect(looks.get("plain")?.style).toEqual({ font: "Calibri", size: 11 })
	})

	it("has the automatic colour in a coloured cell when it names none", async () => {
		const looks = await xlsxLooks(
			xlsxRich(
				'<color rgb="FFFF0000"/>',
				`<r><t xml:space="preserve">red </t></r><r><rPr>${CALIBRI}</rPr><t xml:space="preserve">none </t></r><r><rPr><color auto="1"/>${CALIBRI}</rPr><t>auto</t></r>`
			)
		)

		expect(looks.get("red")?.style.color).toBe(0xff0000)
		expect(looks.get("none")?.style).toEqual({ font: "Calibri", size: 11 })
		expect(looks.get("auto")?.style).toEqual({ font: "Calibri", size: 11 })
	})

	it("keeps a look laid over the cell after its runs were made", () => {
		// A conditional format's bold and blue, on a red cell whose format and run have no bold.
		expect(
			runStyle(
				{ size: 11, bold: true, underline: "single", color: 0x0000ff },
				{ size: 11, italic: true, off: { underline: "single", color: 0xff0000 } }
			)
		).toEqual({ size: 11, bold: true, italic: true, color: 0x0000ff })
	})

	it("takes what is applied to its cell, on screen, in the file and back", async () => {
		const bytes = xlsxRich("", TOTAL_NET)
		const apply = restyle({ bold: true, underline: "single", color: 0x00ff00, size: 14 })
		const out = await saved(bytes, apply, "xlsx")
		const looks = await xlsxLooks(out)
		const look = { font: "Calibri", size: 14, bold: true, underline: "single", color: 0x00ff00 }

		expect(looks.get("Total")?.style).toEqual(look)
		expect(looks.get("net")?.style).toEqual({ ...look, italic: true })

		const strings = strFromU8(unzipSync(out)["xl/sharedStrings.xml"] ?? new Uint8Array(0))

		// B1 keeps the string both held; A1's runs are bold in the file too.
		expect(strings).toContain(`<si>${TOTAL_NET}</si><si>`)
		expect(strings.match(/<rPr><b\/>/g)?.length).toBe(2)

		const back = await xlsxLooks(await saved(bytes, apply, "xlsx", 1))

		expect(back.get("Total")?.style).toEqual({ font: "Calibri", size: 11 })
		expect(back.get("net")?.style).toEqual({ font: "Calibri", size: 11, italic: true, color: 0x0000ff })
	})

	it("may start with an escaped line end when an .xlsx becomes an .ods", async () => {
		const result = await convertSheet(xlsxRich("", `<r><rPr><b/>${CALIBRI}</rPr><t>one</t></r><r><t>_x000A_two</t></r>`), "xlsx", "ods")

		if (!result.ok) throw new Error(result.message)

		const workbook = await odsWorkbook(result.bytes)
		const store = workbook.sheets[0]?.model?.store as SheetStore

		expect(workbook.sharedStrings.runs(store.value(store.locate(0, 0)))?.map(run => run.text)).toEqual(["one\n", "two"])
	})

	it("keeps off, once an .xlsx is an .ods, what its cell has and it has not", async () => {
		const font = "<b/><i/><strike/><u/>"
		const cell = `${font}<color rgb="FFFF0000"/>`
		const plain = '<r><rPr><sz val="11"/><rFont val="Calibri"/></rPr><t>plain</t></r>'
		const result = await convertSheet(
			xlsxRich(cell, `<r><rPr>${cell}<sz val="11"/><rFont val="Calibri"/></rPr><t>loud </t></r>${plain}`),
			"xlsx",
			"ods"
		)

		if (!result.ok) throw new Error(result.message)

		const looks = drawn(await odsWorkbook(result.bytes), "ods")

		expect(looks.get("loud")?.style).toMatchObject({ bold: true, italic: true, strike: true, underline: "single", color: 0xff0000 })
		expect(looks.get("plain")?.style).toEqual({ font: "Calibri", size: 11 })
	})

	it("is one run with its neighbour where two styles give one look", async () => {
		const slanted = (name: string): string =>
			`<style:style style:name="${name}" style:family="text"><style:text-properties fo:font-style="italic"/></style:style>`
		const bytes = odsBytes({
			automatic: slanted("T1") + slanted("T3"),
			body: table(
				"S",
				'<table:table-row><table:table-cell office:value-type="string"><text:p><text:span text:style-name="T1">_x00</text:span><text:span text:style-name="T3">41_ b</text:span> c</text:p></table:table-cell></table:table-row>'
			)
		})
		const out = await odsWorkbook(await saved(bytes, restyle({ size: 9 })))
		const store = out.sheets[0]?.model?.store as SheetStore
		const index = store.value(store.locate(0, 0))

		expect(out.sharedStrings.text(index)).toBe("_x005F_x0041_ b c")
		expect(out.sharedStrings.runs(index)?.map(run => run.font?.italic ?? null)).toEqual([true, null])
	})

	it("loses what is taken off its cell, whether or not the cell has it", async () => {
		const looks = await xlsxLooks(await saved(xlsxRich("", TOTAL_NET), restyle({ italic: false }), "xlsx"))

		expect(looks.get("net")?.style).toEqual({ font: "Calibri", size: 11, color: 0x0000ff })
	})

	it("takes it from a whole column formatted, and only what changes from a cleared format", async () => {
		const column = await xlsxLooks(
			await saved(
				xlsxRich("", TOTAL_NET),
				sheet => [
					{
						type: "format.apply",
						sheet,
						ranges: [{ startRow: 0, startCol: 0, endRow: 1048575, endCol: 0 }],
						patch: { italic: false, strike: true }
					}
				],
				"xlsx"
			)
		)

		expect(column.get("net")?.style).toEqual({ font: "Calibri", size: 11, strike: true, color: 0x0000ff })

		const cleared = await xlsxLooks(
			await saved(
				xlsxRich("<b/>", TOTAL_NET.replaceAll("<rPr>", "<rPr><b/>")),
				sheet => [{ type: "format.clear", sheet, ranges: [{ startRow: 0, startCol: 0, endRow: 0, endCol: 0 }] }],
				"xlsx"
			)
		)

		expect(cleared.get("net")?.style).toEqual({ font: "Calibri", size: 11, italic: true, color: 0x0000ff })
	})
})

describe("a cell's indent", () => {
	const INDENTS = ["0.353cm", "0.706cm", "0.1043in", "15.75pt", "20pt", "30pt"]
	const indented = odsBytes({
		automatic: INDENTS.map(
			(margin, k) =>
				`<style:style style:name="ce${String(k)}" style:family="table-cell" style:parent-style-name="Default"><style:table-cell-properties style:text-align-source="fix"/><style:paragraph-properties fo:text-align="start" fo:margin-left="${margin}"/></style:style>`
		).join(""),
		body: table(
			"S",
			INDENTS.map(
				(_, k) =>
					`<table:table-row><table:table-cell table:style-name="ce${String(k)}" office:value-type="string"><text:p>x</text:p></table:table-cell></table:table-row>`
			).join("")
		)
	})
	const levels = (workbook: XlsxWorkbook): (number | undefined)[] => {
		const document = new XlsxDocument(workbook, new RenderStyleTable(), { kind: "ods" })
		const store = workbook.sheets[0]?.model?.store as SheetStore

		return INDENTS.map((_, row) => document.styles.renderStyle(store.style(store.locate(row, 0))).indent)
	}

	it("is its margin in LibreOffice's steps, a part of one kept", async () => {
		expect(levels(await odsWorkbook(indented))).toEqual([1.001, 2.001, 0.751, 1.575, 2, 3])
	})

	it("keeps its margin when the cell is formatted otherwise", async () => {
		const bytes = await saved(indented, restyle({ bold: true }, INDENTS.length - 1))

		expect(levels(await odsWorkbook(bytes))).toEqual([1.001, 2.001, 0.751, 1.575, 2, 3])
		expect([...odsContent(bytes).matchAll(/fo:font-weight="bold"/g)].length).toBe(INDENTS.length)
		expect(odsContent(bytes)).toContain('fo:margin-left="15.75pt"')
		expect(odsContent(bytes)).toContain('fo:margin-left="20pt"')
	})
})

describe("repeated content", () => {
	const filled = (cell: string, paragraph: string): Uint8Array =>
		odsBytes({
			automatic: `<style:style style:name="ce1" style:family="table-cell" style:parent-style-name="Default"><style:table-cell-properties ${cell}/>${paragraph}</style:style>`,
			body: table(
				"S",
				'<table:table-row><table:table-cell table:style-name="ce1" office:value-type="string"><text:p>-=</text:p></table:table-cell></table:table-row>'
			)
		})
	const align = async (bytes: Uint8Array): Promise<string | undefined> => {
		const workbook = await odsWorkbook(bytes)
		const store = workbook.sheets[0]?.model?.store as SheetStore

		return new XlsxDocument(workbook, new RenderStyleTable(), { kind: "ods" }).styles.renderStyle(store.style(store.locate(0, 0))).align
	}
	const START = '<style:paragraph-properties fo:text-align="start"/>'

	it("fills the cell whatever the text alignment beside it, as LibreOffice writes and reads it", async () => {
		const libre = filled('style:text-align-source="fix" style:repeat-content="true"', START)

		expect(await align(libre)).toBe("fill")
		expect(await align(filled('style:text-align-source="value-type" style:repeat-content="true"', ""))).toBe("fill")
		expect(await align(filled('style:text-align-source="fix" style:repeat-content="false"', START))).toBe("left")
		expect(await align(await saved(libre, restyle({ bold: true })))).toBe("fill")
	})
})

describe("the automatic text colour", () => {
	it("is no colour in a cell, over its parent's colour or beside one of its own", async () => {
		const style = (name: string, parent: string, properties: string): string =>
			`<style:style style:name="${name}" style:family="table-cell" style:parent-style-name="${parent}"><style:text-properties ${properties}/></style:style>`
		const workbook = await odsWorkbook(
			odsBytes({
				automatic:
					style("auto", "Good", 'style:use-window-font-color="true"') +
					style("own", "Default", 'fo:color="#006600" style:use-window-font-color="true"') +
					style("red", "Default", 'fo:color="#ff0000"'),
				styles: `<style:style style:name="Default" style:family="table-cell"/>${style("Good", "Default", 'fo:color="#006600"')}`,
				body: table(
					"S",
					["auto", "own", "red"]
						.map(
							name =>
								`<table:table-row><table:table-cell table:style-name="${name}" office:value-type="string"><text:p>x</text:p></table:table-cell></table:table-row>`
						)
						.join("")
				)
			})
		)
		const store = workbook.sheets[0]?.model?.store as SheetStore
		const { styles } = new XlsxDocument(workbook, new RenderStyleTable(), { kind: "ods" })

		expect([0, 1, 2].map(row => styles.renderStyle(store.style(store.locate(row, 0))).color)).toEqual([undefined, undefined, 0xff0000])
	})

	it("stays automatic when the cell is formatted otherwise, over a default style with a colour", async () => {
		const style = (name: string, parent: string, properties: string): string =>
			`<style:style style:name="${name}" style:family="table-cell"${parent}><style:text-properties ${properties}/></style:style>`
		const NAMES = ["auto", "autoGood", "plain"]
		const bytes = odsBytes({
			automatic:
				style("auto", ' style:parent-style-name="Default"', 'style:use-window-font-color="true"') +
				style("autoGood", ' style:parent-style-name="Good"', 'style:use-window-font-color="true"') +
				style("plain", ' style:parent-style-name="Default"', 'fo:font-style="italic"'),
			styles: style("Default", "", 'fo:color="#0000ff"') + style("Good", ' style:parent-style-name="Default"', 'fo:color="#006600"'),
			body: table(
				"S",
				NAMES.map(
					name =>
						`<table:table-row><table:table-cell table:style-name="${name}" office:value-type="string"><text:p>x</text:p></table:table-cell></table:table-row>`
				).join("")
			)
		})
		const colors = async (of: Uint8Array): Promise<(number | undefined)[]> => {
			const workbook = await odsWorkbook(of)
			const store = workbook.sheets[0]?.model?.store as SheetStore
			const { styles } = new XlsxDocument(workbook, new RenderStyleTable(), { kind: "ods" })

			return NAMES.map((_, row) => styles.renderStyle(store.style(store.locate(row, 0))).color)
		}
		const bold = await saved(bytes, restyle({ bold: true }, NAMES.length - 1))

		expect(await colors(bytes)).toEqual([undefined, undefined, 0x0000ff])
		expect(await colors(bold)).toEqual([undefined, undefined, 0x0000ff])
		expect([...odsContent(bold).matchAll(/fo:font-weight="bold"/g)]).toHaveLength(2)
		// A colour taken off a cell, over the default style's.
		expect(await colors(await saved(bytes, restyle({ color: null }, NAMES.length - 1)))).toEqual([undefined, undefined, undefined])
	})
})
