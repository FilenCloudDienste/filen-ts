import { describe, expect, it } from "vitest"
import { SHEET_MAX_COLS, SHEET_MAX_ROWS, type SheetPasteSpecial, type SheetRange, type SheetSessionApi } from "../core/sheet/protocol"
import { equalBytes, parts, STYLES, type Fixture } from "./xlsxWriteFixtures"
import { budget, cpuMs } from "./timing"
import { cells, changeOf, firstTile, openFixture, refusalOf, savedBytes, tileEntry, tileTexts } from "./sheetSessionFixtures"

// Whole columns, rows and sheets copied, cut and dragged: only the cells there are count, and what refers to the whole
// column follows a cut one.

const LAST_ROW = SHEET_MAX_ROWS - 1
const LAST_COL = SHEET_MAX_COLS - 1
const columns = (from: number, to = from): SheetRange => ({ startRow: 0, startCol: from, endRow: LAST_ROW, endCol: to })
const rows = (from: number, to = from): SheetRange => ({ startRow: from, startCol: 0, endRow: to, endCol: LAST_COL })

// A1:A3 with a formula in A3, C1:C5 old, F1:F2 reading column A.
const FIXTURE: Fixture = {
	sheets: [
		{
			name: "One",
			body:
				'<sheetData><row r="1"><c r="A1"><v>1</v></c><c r="C1"><v>91</v></c><c r="F1"><f>SUM(A:A)</f><v>6</v></c></row>' +
				'<row r="2"><c r="A2"><v>2</v></c><c r="C2"><v>92</v></c><c r="F2"><f>SUM(A1:A100)</f><v>6</v></c></row>' +
				'<row r="3"><c r="A3"><f>A1+A2</f><v>3</v></c><c r="C3"><v>93</v></c></row>' +
				'<row r="4"><c r="C4"><v>94</v></c></row><row r="5"><c r="C5"><v>95</v></c></row></sheetData>' +
				'<dataValidations count="1"><dataValidation type="whole" sqref="A1:A1048576"><formula1>0</formula1></dataValidation></dataValidations>'
		}
	]
}

async function open() {
	const { session, info, bytes } = await openFixture(FIXTURE)
	const sheet = info.sheets[0]!.id
	const column = async (col: number, count = 6): Promise<string[]> => {
		const texts = tileTexts(await firstTile(session, sheet))

		return Array.from({ length: count }, (_, row) => texts.get(`${String(row)},${String(col)}`) ?? "")
	}
	const input = async (row: number, col: number) => tileEntry(await firstTile(session, sheet), row, col)?.input ?? null

	return { session, sheet, bytes, column, input }
}

async function paste(
	session: SheetSessionApi,
	sheet: number,
	source: SheetRange,
	at: { row: number; col: number },
	options: { cut?: boolean; values?: boolean; special?: SheetPasteSpecial["paste"]; target?: SheetRange } = {}
) {
	const copy = await session.query("copy", { sheet, range: source, cut: options.cut === true })

	if (!("clip" in copy)) throw new Error("copy refused")

	const command = { type: "clipboard.paste", sheet, at, text: copy.text, clip: copy.clip } as const
	const result = await session.command({
		...command,
		...(options.values === true && { values: true }),
		...(options.target !== undefined && { target: options.target }),
		...(options.special !== undefined && {
			special: { paste: options.special, operation: "none", skipBlanks: false, transpose: false }
		})
	})

	return { result, command }
}

describe("a whole column", () => {
	it("is copied onto another, whose cells below it go, and undone", async () => {
		const { session, sheet, bytes, column, input } = await open()
		const { result } = await paste(session, sheet, columns(0), { row: 0, col: 2 }, { target: columns(2) })

		expect(changeOf(result).selection?.ranges).toEqual([columns(2)])
		expect(await column(2)).toEqual(["1", "2", "3", "", "", ""])
		expect(await input(2, 2)).toBe("=C1+C2")
		changeOf(await session.undo())
		expect(equalBytes(await savedBytes(session), bytes)).toBe(true)
		session.close()
	})

	it("is repeated over several, and pasted as values, through Paste Special too", async () => {
		const { session, sheet, column, input } = await open()

		changeOf((await paste(session, sheet, columns(0), { row: 0, col: 7 }, { target: columns(7, 9) })).result)

		for (const col of [7, 8, 9]) expect(await column(col, 4)).toEqual(["1", "2", "3", ""])

		expect(await input(2, 9)).toBe("=J1+J2")
		changeOf((await paste(session, sheet, columns(0), { row: 0, col: 2 }, { values: true })).result)
		expect(await column(2)).toEqual(["1", "2", "3", "", "", ""])
		expect(await input(2, 2)).toBeNull()
		changeOf(await session.undo())

		for (const special of ["all", "values", "formulas"] as const) {
			changeOf((await paste(session, sheet, columns(0), { row: 0, col: 2 }, { special })).result)
			expect(await column(2)).toEqual(["1", "2", "3", "", "", ""])
			expect(await input(2, 2)).toBe(special === "values" ? null : "=C1+C2")
			changeOf(await session.undo())
		}

		changeOf(
			await session.command({
				type: "format.apply",
				sheet,
				ranges: [{ startRow: 0, startCol: 0, endRow: 1, endCol: 0 }],
				patch: { numFmt: "0.0" }
			})
		)
		changeOf((await paste(session, sheet, columns(0), { row: 0, col: 2 }, { special: "formats" })).result)
		expect(await column(2)).toEqual(["91.0", "92.0", "93", "94", "95", ""])
		session.close()
	})

	it.each(["cut", "move"] as const)("takes what refers to it along (%s)", async way => {
		const { session, sheet, bytes, column, input } = await open()

		if (way === "cut") {
			const { result, command } = await paste(session, sheet, columns(0), { row: 0, col: 2 }, { cut: true })

			expect(changeOf(result).selection?.ranges).toEqual([columns(2)])
			// Pasted again, a copy of where it went.
			changeOf(await session.command({ ...command, at: { row: 0, col: 7 } }))
			expect(await column(7, 4)).toEqual(["1", "2", "3", ""])
			changeOf(await session.undo())
		} else
			changeOf(
				await session.command({ type: "cells.move", sheet, range: columns(0), to: { row: 0, col: 2 }, copy: false, replace: true })
			)

		expect(await column(0)).toEqual(["", "", "", "", "", ""])
		expect(await column(2)).toEqual(["1", "2", "3", "", "", ""])
		expect([await input(0, 5), await input(1, 5), await input(2, 2)]).toEqual(["=SUM(C:C)", "=SUM(C1:C100)", "=C1+C2"])
		expect(await column(5, 2)).toEqual(["6", "6"])
		expect(parts(await savedBytes(session))["xl/worksheets/sheet1.xml"]).toContain('sqref="C1:C1048576"')
		changeOf(await session.undo())
		expect(equalBytes(await savedBytes(session), bytes)).toBe(true)
		session.close()
	})

	it("is refused where it would pass the sheet's end, or holds more than an edit writes", async () => {
		const { session, sheet } = await open()

		expect(refusalOf((await paste(session, sheet, columns(0), { row: 4, col: 2 })).result)).toBe("tooLarge")
		changeOf(await session.command({ type: "cells.set", sheet, cells: cells([[300_000, 0, "far"]]) }))
		expect(refusalOf((await paste(session, sheet, columns(0), { row: 0, col: 2 })).result)).toBe("tooLarge")
		session.close()
	})

	it("is copied without the rows a filter hides", async () => {
		const { session, sheet, column } = await open()

		changeOf(await session.command({ type: "cells.set", sheet, cells: cells([[0, 0, "head"]]) }))
		changeOf(
			await session.command({
				type: "filter.toggle",
				sheet,
				range: { startRow: 0, startCol: 0, endRow: 4, endCol: 0 },
				active: { row: 0, col: 0 }
			})
		)
		changeOf(
			await session.command({
				type: "filter.column",
				sheet,
				row: 0,
				col: 0,
				criteria: { kind: "values", values: ["2"], blank: false, dates: [] }
			})
		)
		changeOf((await paste(session, sheet, columns(0), { row: 0, col: 7 })).result)
		expect(await column(7, 3)).toEqual(["head", "2", ""])
		session.close()
	})
})

describe("whole rows and columns with more than their cells", () => {
	it("blank cells copied show the format they showed", async () => {
		const { session, sheet, bytes, xml } = await more()
		const block = (col: number): SheetRange => ({ startRow: 0, startCol: col, endRow: 2, endCol: col })

		// Plain ones on the yellow column stay plain.
		changeOf((await paste(session, sheet, block(0), { row: 0, col: 6 })).result)
		expect(await xml()).toMatch(/<c r="G1"><v>1<\/v><\/c>/u)
		expect(await xml()).toMatch(/<c r="G2" s="3"\/>/u)
		expect(await xml()).toMatch(/<c r="G3" s="3"\/>/u)
		changeOf(await session.undo())
		// Yellow ones are yellow on a plain column, and need no cell of their own on a yellow one.
		changeOf((await paste(session, sheet, block(6), { row: 0, col: 2 })).result)
		expect(await xml()).toMatch(/<c r="C2" s="1"\/>/u)
		changeOf(await session.undo())
		changeOf((await paste(session, sheet, block(6), { row: 8, col: 6 })).result)
		expect(await xml()).not.toContain('r="G9"')
		changeOf(await session.undo())
		expect(equalBytes(await savedBytes(session), bytes)).toBe(true)
		session.close()
	})

	const YELLOW = STYLES.replace(
		'<fill><patternFill patternType="gray125"/></fill></fills>',
		'<fill><patternFill patternType="gray125"/></fill><fill><patternFill patternType="solid"><fgColor rgb="FFFFFF00"/></patternFill></fill></fills>'
	)
		.replace('<fills count="2">', '<fills count="3">')
		.replace(
			/<cellXfs.*<\/cellXfs>/u,
			'<cellXfs count="3"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>' +
				'<xf numFmtId="0" fontId="0" fillId="2" borderId="0" xfId="0" applyFill="1"/>' +
				'<xf numFmtId="2" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/></cellXfs>'
		)
	// Row 1 plain with A1 and B1 (as 0.00) used, row 5 and column G yellow; F1 and H5 validated.
	const MORE: Fixture = {
		styles: YELLOW,
		sheets: [
			{
				name: "One",
				body:
					'<cols><col min="7" max="7" width="9" style="1" customWidth="1"/></cols>' +
					'<sheetData><row r="1"><c r="A1"><v>1</v></c><c r="B1" s="2"><v>2</v></c></row><row r="5" s="1" customFormat="1"/></sheetData>' +
					'<dataValidations count="2"><dataValidation type="whole" sqref="F1"><formula1>0</formula1></dataValidation>' +
					'<dataValidation type="whole" sqref="H5"><formula1>7</formula1></dataValidation></dataValidations>'
			}
		]
	}

	async function more() {
		const { session, info, bytes } = await openFixture(MORE, { settings: { author: "Ann" } })
		const sheet = info.sheets[0]!.id
		const xml = async (): Promise<string> => parts(await savedBytes(session))["xl/worksheets/sheet1.xml"] ?? ""

		return { session, sheet, bytes, xml }
	}

	it("gives a row the formats of a whole one, past its cells too", async () => {
		const { session, sheet, bytes, xml } = await more()

		changeOf((await paste(session, sheet, rows(0), { row: 4, col: 0 }, { special: "formats" })).result)
		expect(await xml()).toMatch(/<row r="5"(?![^>]*customFormat)[^>]*>/u)
		expect(await xml()).toMatch(/<c r="B5" s="2"\/>/u)
		// Past them the row shows the yellow column, as the copied one does.
		expect(await xml()).not.toContain('r="G5"')
		changeOf(await session.undo())
		expect(equalBytes(await savedBytes(session), bytes)).toBe(true)

		// The yellow row's own format, on a plain one.
		changeOf((await paste(session, sheet, rows(4), { row: 7, col: 0 }, { special: "formats", target: rows(7, 8) })).result)
		expect(await xml()).toMatch(/<row r="8"[^>]* s="1" customFormat="1"/u)
		expect(await xml()).toMatch(/<row r="9"[^>]* s="1" customFormat="1"/u)
		session.close()
	})

	it("gives a column the format of another", async () => {
		const { session, sheet, xml } = await more()

		changeOf((await paste(session, sheet, columns(6), { row: 0, col: 2 }, { special: "formats", target: columns(2) })).result)
		expect(await xml()).toMatch(/<col min="3" max="3"[^>]* style="1"/u)
		changeOf((await paste(session, sheet, columns(1), { row: 0, col: 6 }, { special: "formats", target: columns(6) })).result)
		expect(await xml()).not.toMatch(/<col min="7"[^>]* style=/u)
		expect(await xml()).toMatch(/<c r="G1" s="2"\/>/u)
		session.close()
	})

	it.each(["paste", "all", "copy"] as const)("brings its own format along with its cells (%s)", async way => {
		const { session, sheet, bytes, xml } = await more()

		changeOf(await session.command({ type: "cells.set", sheet, cells: cells([[1, 6, "7"]]) }))

		if (way === "copy")
			changeOf(
				await session.command({ type: "cells.move", sheet, range: columns(6), to: { row: 0, col: 2 }, copy: true, replace: true })
			)
		else {
			const { result } = await paste(session, sheet, columns(6), { row: 0, col: 2 }, way === "all" ? { special: "all" } : {})

			expect(changeOf(result).selection?.ranges).toEqual([columns(2)])
		}

		const after = await xml()

		expect(after).toMatch(/<col min="3" max="3"[^>]* style="1"/u)
		expect(after).toMatch(/<c r="C2" s="1"><v>7<\/v><\/c>/u)
		expect(after).not.toContain('r="C1"')
		changeOf(await session.undo())
		changeOf(await session.undo())
		expect(equalBytes(await savedBytes(session), bytes)).toBe(true)
		session.close()
	})

	it("brings the format of an empty one", async () => {
		const { session, sheet, xml } = await more()

		changeOf((await paste(session, sheet, columns(6), { row: 0, col: 2 })).result)
		expect(await xml()).toMatch(/<col min="3" max="3"[^>]* style="1"/u)
		changeOf(await session.undo())
		changeOf((await paste(session, sheet, columns(6), { row: 0, col: 2 }, { values: true })).result)
		expect(await xml()).not.toMatch(/<col min="3"/u)
		session.close()
	})

	it.each(["paste", "all", "formats", "cut", "move", "copy"] as const)(
		"leaves a row what its columns show past the cells (%s)",
		async way => {
			// A plain row, and one that was yellow.
			for (const row of [8, 4]) {
				const { session, sheet, bytes, xml } = await more()

				if (way === "move" || way === "copy")
					changeOf(
						await session.command({
							type: "cells.move",
							sheet,
							range: rows(0),
							to: { row, col: 0 },
							copy: way === "copy",
							replace: true
						})
					)
				else {
					const options = way === "paste" ? {} : way === "cut" ? { cut: true } : { special: way }

					changeOf((await paste(session, sheet, rows(0), { row, col: 0 }, options)).result)
				}

				const after = await xml()

				expect(after).toContain(`<c r="B${String(row + 1)}" s="2"`)
				expect(after).not.toMatch(/ r="G\d+"/u)
				expect(after).not.toMatch(new RegExp(`<row r="${String(row + 1)}"[^>]*customFormat`, "u"))
				changeOf(await session.undo())
				expect(equalBytes(await savedBytes(session), bytes)).toBe(true)
				session.close()
			}
		}
	)

	it.each(["paste", "all", "formats"] as const)("brings a row what its own sheet's columns showed to another sheet (%s)", async way => {
		// Two's column D is yellow, One's columns as `cols` says.
		const sheets = (cols: string): Fixture => ({
			styles: YELLOW,
			sheets: [
				{ name: "One", body: `<cols>${cols}</cols><sheetData><row r="1"><c r="A1"><v>1</v></c></row></sheetData>` },
				{ name: "Two", body: '<cols><col min="4" max="4" width="9" style="1" customWidth="1"/></cols><sheetData/>' }
			]
		})

		for (const [cols, has, lacks] of [
			[
				'<col min="7" max="7" width="9" style="1"/>',
				/<row r="3"(?![^>]*customFormat).*<c r="D3" s="3"\/><c r="G3" s="1"\/><\/row>/u,
				/r="[EFH]3"/u
			],
			// Most of the row yellow: one row format, and the plain cells before it.
			[
				'<col min="3" max="16384" width="9" style="1"/>',
				/<row r="3"[^>]* s="1" customFormat="1".*<c r="B3" s="3"\/><\/row>/u,
				/r="[C-Z]3"/u
			]
		] as const) {
			const { session, info, bytes } = await openFixture(sheets(cols))
			const copy = await session.query("copy", { sheet: info.sheets[0]!.id, range: rows(0), cut: false })

			if (!("clip" in copy)) throw new Error("copy refused")

			changeOf(
				await session.command({
					type: "clipboard.paste",
					sheet: info.sheets[1]!.id,
					at: { row: 2, col: 0 },
					text: copy.text,
					clip: copy.clip,
					...(way !== "paste" && { special: { paste: way, operation: "none", skipBlanks: false, transpose: false } })
				})
			)

			const after = parts(await savedBytes(session))["xl/worksheets/sheet2.xml"] ?? ""

			expect(after).toMatch(has)
			expect(after).not.toMatch(lacks)
			changeOf(await session.undo())
			expect(equalBytes(await savedBytes(session), bytes)).toBe(true)
			session.close()
		}
	})

	it.each(["paste", "all", "formats"] as const)("is pasted without the formats past its cells that take too many (%s)", async way => {
		const { session, info } = await openFixture({
			styles: YELLOW,
			sheets: [
				{
					name: "One",
					body: '<cols><col min="8" max="256" width="9" style="1"/></cols><sheetData><row r="1"><c r="A1" s="2"><v>1</v></c></row></sheetData>'
				},
				{ name: "Two", body: "<sheetData/>" }
			]
		})
		const copy = await session.query("copy", { sheet: info.sheets[0]!.id, range: rows(0, 999), cut: false })

		if (!("clip" in copy)) throw new Error("copy refused")

		const result = await session.command({
			type: "clipboard.paste",
			sheet: info.sheets[1]!.id,
			at: { row: 0, col: 0 },
			text: copy.text,
			clip: copy.clip,
			...(way !== "paste" && { special: { paste: way, operation: "none", skipBlanks: false, transpose: false } })
		})

		expect(changeOf(result).selection?.ranges).toEqual([rows(0, 999)])

		const after = parts(await savedBytes(session))["xl/worksheets/sheet2.xml"] ?? ""

		expect(after).toContain('<c r="A1" s="2"')
		expect(after).not.toContain('r="H1"')
		session.close()
	})

	it("keeps the format a formatted row gave the copied column's blank cell", async () => {
		for (const special of [undefined, "all", "formats"] as const) {
			const { session, info } = await openFixture({
				styles: YELLOW,
				sheets: [
					{
						name: "One",
						body: '<sheetData><row r="1" s="1" customFormat="1"><c r="C1" s="1"><v>5</v></c></row><row r="2"><c r="A2"><v>1</v></c></row></sheetData>'
					}
				]
			})
			const sheet = info.sheets[0]!.id

			changeOf((await paste(session, sheet, columns(0), { row: 0, col: 2 }, special === undefined ? {} : { special })).result)

			const after = parts(await savedBytes(session))["xl/worksheets/sheet1.xml"] ?? ""

			if (special === "formats") expect(after).toContain('<c r="C1" s="1"><v>5</v></c>')
			else expect(after).not.toMatch(/<c r="C1" s="(?!1")/u)

			session.close()
		}
	})

	it("brings a row used to the sheet's last column its formats", async () => {
		const { session, info } = await openFixture({
			styles: YELLOW,
			sheets: [
				{
					name: "One",
					body: '<sheetData><row r="1"><c r="D1" s="2"><v>1</v></c><c r="XFD1"><v>1</v></c></row></sheetData>'
				}
			]
		})

		changeOf((await paste(session, info.sheets[0]!.id, rows(0), { row: 2, col: 0 }, { special: "formats" })).result)
		expect(parts(await savedBytes(session))["xl/worksheets/sheet1.xml"]).toMatch(/<row r="3"[^>]*><c r="D3" s="2"\/><\/row>/u)
		session.close()
	})

	it.each(["paste", "all", "formats"] as const)("brings the format of a column to a sheet without any rows (%s)", async way => {
		const { session, info, bytes } = await openFixture({
			styles: YELLOW,
			sheets: [{ name: "One", body: '<cols><col min="1" max="1" width="9" style="1"/></cols><sheetData/>' }]
		})
		const { result } = await paste(session, info.sheets[0]!.id, columns(0), { row: 0, col: 2 }, way === "paste" ? {} : { special: way })

		expect(changeOf(result).selection?.ranges).toEqual([columns(2)])
		expect(parts(await savedBytes(session))["xl/worksheets/sheet1.xml"]).toMatch(/<col min="3" max="3"[^>]* style="1"/u)
		changeOf(await session.undo())
		expect(equalBytes(await savedBytes(session), bytes)).toBe(true)
		session.close()
	})

	it("is copied without the rows a filter hides, a whole sheet too", async () => {
		const { session, info } = await openFixture({
			styles: YELLOW,
			sheets: [
				{
					name: "One",
					body: '<sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>head</t></is></c></row><row r="2"><c r="A2"><v>1</v></c></row><row r="3"><c r="A3" s="1"><v>2</v></c></row></sheetData>'
				},
				{ name: "Two", body: "<sheetData/>" }
			]
		})
		const sheet = info.sheets[0]!.id

		changeOf(
			await session.command({
				type: "filter.toggle",
				sheet,
				range: { startRow: 0, startCol: 0, endRow: 2, endCol: 0 },
				active: { row: 0, col: 0 }
			})
		)
		changeOf(
			await session.command({
				type: "filter.column",
				sheet,
				row: 0,
				col: 0,
				criteria: { kind: "values", values: ["2"], blank: false, dates: [] }
			})
		)

		const all: SheetRange = { startRow: 0, startCol: 0, endRow: LAST_ROW, endCol: LAST_COL }
		const copy = await session.query("copy", { sheet, range: all, cut: false })

		if (!("clip" in copy)) throw new Error("copy refused")

		changeOf(
			await session.command({
				type: "clipboard.paste",
				sheet: info.sheets[1]!.id,
				at: { row: 0, col: 0 },
				text: copy.text,
				clip: copy.clip
			})
		)
		expect(parts(await savedBytes(session))["xl/worksheets/sheet2.xml"]).toContain('<c r="A2" s="1"><v>2</v></c>')
		session.close()
	})

	it("gives its format to the rows a filter shows", async () => {
		const { session, info } = await openFixture({
			styles: YELLOW,
			sheets: [
				{
					name: "One",
					body: `<sheetData>${["x", 1, 2, 1, 2, 1]
						.map((value, row) =>
							value === "x"
								? '<row r="1"><c r="A1" t="str"><v>x</v></c></row>'
								: `<row r="${String(row + 1)}"><c r="A${String(row + 1)}"><v>${String(value)}</v></c></row>`
						)
						.join("")}<row r="9" s="1" customFormat="1"/></sheetData>`
				}
			]
		})
		const sheet = info.sheets[0]!.id

		changeOf(
			await session.command({
				type: "filter.toggle",
				sheet,
				range: { startRow: 0, startCol: 0, endRow: 5, endCol: 0 },
				active: { row: 0, col: 0 }
			})
		)
		changeOf(
			await session.command({
				type: "filter.column",
				sheet,
				row: 0,
				col: 0,
				criteria: { kind: "values", values: ["1"], blank: false, dates: [] }
			})
		)
		changeOf((await paste(session, sheet, rows(8), { row: 1, col: 0 }, { special: "formats", target: rows(1, 5) })).result)

		const after = parts(await savedBytes(session))["xl/worksheets/sheet1.xml"] ?? ""

		expect([...after.matchAll(/<row r="(\d+)"[^>]* s="1" customFormat="1"/gu)].map(match => match[1])).toEqual(["2", "4", "6", "9"])
		session.close()
	})

	it("gives a sheet the formats of a whole one, its rows' and columns' too", async () => {
		const { session, info } = await openFixture({
			...MORE,
			sheets: [
				...MORE.sheets,
				{ name: "Two", body: '<sheetData><row r="2" s="1" customFormat="1"/><row r="5"><c r="C5"><v>1</v></c></row></sheetData>' }
			]
		})
		const all: SheetRange = { startRow: 0, startCol: 0, endRow: LAST_ROW, endCol: LAST_COL }
		const copy = await session.query("copy", { sheet: info.sheets[0]!.id, range: all, cut: false })

		if (!("clip" in copy)) throw new Error("copy refused")

		changeOf(
			await session.command({
				type: "clipboard.paste",
				sheet: info.sheets[1]!.id,
				at: { row: 0, col: 0 },
				text: copy.text,
				clip: copy.clip,
				target: all,
				special: { paste: "formats", operation: "none", skipBlanks: false, transpose: false }
			})
		)

		const xml = parts(await savedBytes(session))["xl/worksheets/sheet2.xml"] ?? ""

		expect(xml).toMatch(/<col min="7" max="7"[^>]* style="1"/u)
		expect(xml).toMatch(/<row r="5"[^>]* s="1" customFormat="1"/u)
		expect(xml).toMatch(/<c r="C5" s="1"><v>1<\/v>/u)
		expect(xml).toMatch(/<c r="B1" s="2"\/>/u)
		expect(xml).not.toMatch(/<row r="2"[^>]*customFormat/u)
		session.close()
	})

	it("keeps a cell's format its column has too when a sheet's formats are pasted", async () => {
		const { session, info } = await openFixture({
			styles: YELLOW,
			sheets: [
				{
					name: "One",
					body: '<cols><col min="4" max="4" width="9" style="1"/></cols><sheetData><row r="1"><c r="D1" s="1"/></row></sheetData>'
				}
			]
		})
		const all: SheetRange = { startRow: 0, startCol: 0, endRow: LAST_ROW, endCol: LAST_COL }

		changeOf((await paste(session, info.sheets[0]!.id, all, { row: 0, col: 0 }, { special: "formats" })).result)
		expect(parts(await savedBytes(session))["xl/worksheets/sheet1.xml"]).not.toMatch(/<c r="D1"(?! s="1")/u)
		session.close()
	})

	it("takes notes and validations lying past the cells along", async () => {
		const { session, sheet, xml } = await more()
		const special = { special: "comments" } as const
		const noteAt = async (row: number, col: number) => (await session.query("note.get", { sheet, row, col }))?.text ?? null

		changeOf(await session.command({ type: "note.set", sheet, row: 0, col: 5, text: "far" }))
		changeOf((await paste(session, sheet, rows(0), { row: 4, col: 0 }, special)).result)
		expect(await noteAt(4, 5)).toBe("far")
		changeOf((await paste(session, sheet, columns(5), { row: 0, col: 9 }, special)).result)
		expect(await noteAt(0, 9)).toBe("far")

		changeOf((await paste(session, sheet, rows(0), { row: 4, col: 0 }, { special: "validation", target: rows(4, 6) })).result)

		const after = await xml()

		expect(after).toContain('sqref="F5:F7"')
		expect(after).not.toContain("H5")
		session.close()
	})

	it("copies a whole column's validation", async () => {
		const { session, sheet } = await open()

		changeOf((await paste(session, sheet, columns(0), { row: 0, col: 2 }, { special: "validation", target: columns(2, 3) })).result)
		expect(parts(await savedBytes(session))["xl/worksheets/sheet1.xml"]).toContain('sqref="C1:D1048576"')
		session.close()
	})

	it("takes the notes and validation of a column from where it is by the time it is pasted", async () => {
		const { session, info } = await openFixture(FIXTURE, { settings: { author: "Ann" } })
		const sheet = info.sheets[0]!.id

		changeOf(await session.command({ type: "note.set", sheet, row: 9, col: 0, text: "far" }))

		const copy = await session.query("copy", { sheet, range: columns(0), cut: false })

		if (!("clip" in copy)) throw new Error("copy refused")

		changeOf(await session.command({ type: "axis.insert", sheet, axis: "cols", at: 0, count: 2 }))

		for (const special of ["comments", "validation"] as const)
			changeOf(
				await session.command({
					type: "clipboard.paste",
					sheet,
					at: { row: 0, col: 9 },
					text: copy.text,
					clip: copy.clip,
					target: columns(9),
					special: { paste: special, operation: "none", skipBlanks: false, transpose: false }
				})
			)

		expect((await session.query("note.get", { sheet, row: 9, col: 9 }))?.text).toBe("far")
		expect(parts(await savedBytes(session))["xl/worksheets/sheet1.xml"]).toMatch(/sqref="(?:C1:C1048576 J1:J1048576|J1:J1048576)"/u)
		session.close()
	})
})

describe("a sheet's print titles", () => {
	const TITLED: Fixture = {
		sheets: [
			{ name: "One", body: '<sheetData><row r="1"><c r="A1"><v>1</v></c></row><row r="5"><c r="A5"><v>5</v></c></row></sheetData>' },
			{ name: "Two", body: "<sheetData/>" }
		],
		workbookTail:
			'<definedNames><definedName name="_xlnm.Print_Titles" localSheetId="0">One!$A:$A,One!$1:$1</definedName><definedName name="Whole">One!$1:$1</definedName></definedNames>'
	}

	it.each([
		["go down with their row", 0, 0, 9, "One!$A:$A,One!$10:$10", "One!$10:$10"],
		["stay when it goes to another sheet", 0, 1, 9, "One!$A:$A,One!$1:$1", "Two!$10:$10"],
		["stay where another row is written over them", 4, 0, 0, "One!$A:$A,One!$1:$1", "One!#REF!"]
	] as const)("%s", async (_, from, to, at, titles, whole) => {
		const { session, info, bytes } = await openFixture(TITLED)
		const copy = await session.query("copy", { sheet: info.sheets[0]!.id, range: rows(from), cut: true })

		if (!("clip" in copy)) throw new Error("copy refused")

		changeOf(
			await session.command({
				type: "clipboard.paste",
				sheet: info.sheets[to]!.id,
				at: { row: at, col: 0 },
				text: copy.text,
				clip: copy.clip
			})
		)

		const names = (parts(await savedBytes(session))["xl/workbook.xml"] ?? "").replaceAll("'", "")

		expect(names).toContain(`localSheetId="0">${titles}</definedName>`)
		expect(names).toContain(`<definedName name="Whole">${whole}</definedName>`)
		changeOf(await session.undo())
		expect(equalBytes(await savedBytes(session), bytes)).toBe(true)
		session.close()
	})
})

describe("whole rows and the whole sheet", () => {
	it("are copied as far as the sheet is used", async () => {
		const { session, sheet, column } = await open()

		changeOf((await paste(session, sheet, rows(0, 19), { row: 20, col: 0 })).result)
		expect((await column(0, 24)).slice(20)).toEqual(["1", "2", "3", ""])
		expect((await column(2, 26)).slice(20)).toEqual(["91", "92", "93", "94", "95", ""])
		changeOf(await session.undo())

		const all: SheetRange = { startRow: 0, startCol: 0, endRow: LAST_ROW, endCol: LAST_COL }

		changeOf((await paste(session, sheet, all, { row: 0, col: 0 })).result)
		expect(await column(2)).toEqual(["91", "92", "93", "94", "95", ""])
		session.close()
	})

	it("bring thousands of rows' own formats in one pass", async () => {
		const count = 20_000
		const striped = Array.from({ length: count }, (_, row) => {
			const at = String(row + 1)

			return row % 2 === 0
				? `<row r="${at}" s="1" customFormat="1"><c r="A${at}" s="1"><v>1</v></c></row>`
				: `<row r="${at}"><c r="A${at}"><v>1</v></c></row>`
		}).join("")
		const { session, info } = await openFixture({
			styles: STYLES,
			sheets: [
				{ name: "One", body: `<sheetData>${striped}</sheetData>` },
				{ name: "Two", body: "<sheetData/>" }
			]
		})
		const all: SheetRange = { startRow: 0, startCol: 0, endRow: LAST_ROW, endCol: LAST_COL }

		for (const [range, special] of [
			[rows(0, count - 1), undefined],
			[rows(0, count - 1), "formats"],
			[all, undefined]
		] as const) {
			const copy = await session.query("copy", { sheet: info.sheets[0]!.id, range, cut: false })

			if (!("clip" in copy)) throw new Error("copy refused")

			const started = cpuMs()

			changeOf(
				await session.command({
					type: "clipboard.paste",
					sheet: info.sheets[1]!.id,
					at: { row: 0, col: 0 },
					text: copy.text,
					clip: copy.clip,
					...(special !== undefined && { special: { paste: special, operation: "none", skipBlanks: false, transpose: false } })
				})
			)
			// A pass over the sheet for each row took ten seconds.
			expect(cpuMs() - started).toBeLessThan(budget(2_000))

			const after = parts(await savedBytes(session))["xl/worksheets/sheet2.xml"] ?? ""

			expect(after.match(/<row [^>]* s="1" customFormat="1"/gu)).toHaveLength(count / 2)
			expect(after).not.toMatch(/<row r="\d*[02468]"[^>]*customFormat/u)
			changeOf(await session.undo())
		}

		session.close()
	})
})
