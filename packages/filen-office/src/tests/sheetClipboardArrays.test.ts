import { describe, expect, it } from "vitest"
import type { SheetPasteSpecial, SheetRange, SheetSessionApi } from "../core/sheet/protocol"
import { equalBytes, parts, STYLES, type Fixture } from "./xlsxWriteFixtures"
import { cells, changeOf, firstTile, openFixture, refusalOf, savedBytes, tileTexts } from "./sheetSessionFixtures"

// Array formulas copied, cut and dragged: the formula fills its cells again where it lands, their old results not
// pasted in its way (#SPILL!); what other pastes take of them stays their values.

const range = (startRow: number, startCol: number, endRow = startRow, endCol = startCol): SheetRange => ({
	startRow,
	startCol,
	endRow,
	endCol
})

// A1:A3 numbers, B1:B3 {=A1:A3*2}, C1 {=SUM(A1:A3*A1:A3)}; D1 is typed =SEQUENCE(3)*10 and E1 =IF(A1:A3>1,"x","007").
const FIXTURE: Fixture = {
	sheets: [
		{
			name: "One",
			body:
				'<sheetData><row r="1"><c r="A1"><v>1</v></c><c r="B1"><f t="array" ref="B1:B3">A1:A3*2</f><v>2</v></c>' +
				'<c r="C1"><f t="array" ref="C1">SUM(A1:A3*A1:A3)</f><v>14</v></c></row>' +
				'<row r="2"><c r="A2"><v>2</v></c><c r="B2"><v>4</v></c></row>' +
				'<row r="3"><c r="A3"><v>3</v></c><c r="B3"><v>6</v></c></row></sheetData>'
		},
		{ name: "Two", body: "<sheetData/>" }
	]
}

async function open(): Promise<{ session: SheetSessionApi; one: number; two: number }> {
	const { session, info } = await openFixture(FIXTURE)
	const one = info.sheets[0]!.id

	changeOf(
		await session.command({
			type: "cells.set",
			sheet: one,
			cells: cells([
				[0, 3, "=SEQUENCE(3)*10"],
				[0, 4, '=IF(A1:A3>1,"x","007")']
			])
		})
	)

	return { session, one, two: info.sheets[1]!.id }
}

async function block(session: SheetSessionApi, sheet: number, at: SheetRange): Promise<string[]> {
	const texts = tileTexts(await firstTile(session, sheet))
	const out: string[] = []

	for (let col = at.startCol; col <= at.endCol; col++)
		for (let row = at.startRow; row <= at.endRow; row++) out.push(texts.get(`${String(row)},${String(col)}`) ?? "")

	return out
}

async function paste(
	session: SheetSessionApi,
	sheet: number,
	source: SheetRange,
	at: { row: number; col: number },
	options: { cut?: boolean; values?: boolean; special?: Partial<SheetPasteSpecial>; target?: SheetRange } = {}
) {
	const copy = await session.query("copy", { sheet, range: source, cut: options.cut === true })

	if (!("clip" in copy)) throw new Error("copy refused")

	const command = { type: "clipboard.paste", sheet, at, text: copy.text, clip: copy.clip } as const
	const result = await session.command({
		...command,
		...(options.values === true && { values: true }),
		...(options.target !== undefined && { target: options.target }),
		...(options.special !== undefined && {
			special: { paste: "all", operation: "none", skipBlanks: false, transpose: false, ...options.special }
		})
	})

	return { result, command }
}

describe("a spilled formula pasted with its results", () => {
	it("spills again where it is copied, cut or dragged to, and undo gives the source back", async () => {
		const { session, one } = await open()

		changeOf((await paste(session, one, range(0, 3, 2, 3), { row: 5, col: 6 })).result)
		expect(await block(session, one, range(5, 6, 7, 6))).toEqual(["10", "20", "30"])

		const cut = await paste(session, one, range(0, 3, 2, 3), { row: 10, col: 6 }, { cut: true })

		changeOf(cut.result)
		expect(await block(session, one, range(10, 6, 12, 6))).toEqual(["10", "20", "30"])
		expect(await block(session, one, range(0, 3, 2, 3))).toEqual(["", "", ""])
		// The cut pasted again copies it from where it went.
		changeOf(await session.command({ ...cut.command, at: { row: 10, col: 7 } }))
		expect(await block(session, one, range(10, 7, 12, 7))).toEqual(["10", "20", "30"])
		await session.undo()
		await session.undo()
		expect(await block(session, one, range(0, 3, 2, 3))).toEqual(["10", "20", "30"])

		// Onto part of its own place.
		changeOf(await session.command({ type: "cells.move", sheet: one, range: range(0, 3, 2, 3), to: { row: 1, col: 3 }, copy: false }))
		expect(await block(session, one, range(0, 3, 3, 3))).toEqual(["", "10", "20", "30"])
		await session.undo()
		expect(await block(session, one, range(0, 3, 3, 3))).toEqual(["10", "20", "30", ""])
		await session.redo()
		expect(await block(session, one, range(0, 3, 3, 3))).toEqual(["", "10", "20", "30"])
		session.close()
	})

	it("fills each repeat of a paste area", async () => {
		const { session, one } = await open()

		changeOf((await paste(session, one, range(0, 3, 2, 3), { row: 5, col: 6 }, { target: range(5, 6, 10, 7) })).result)
		expect(await block(session, one, range(5, 6, 10, 7))).toEqual([
			"10",
			"20",
			"30",
			"10",
			"20",
			"30",
			"10",
			"20",
			"30",
			"10",
			"20",
			"30"
		])
		session.close()
	})

	it("pastes the results as they are as values, or without the formula", async () => {
		const { session, one } = await open()

		changeOf((await paste(session, one, range(0, 3, 2, 4), { row: 5, col: 6 }, { values: true })).result)
		expect(await block(session, one, range(5, 6, 7, 7))).toEqual(["10", "20", "30", "007", "x", "x"])
		changeOf((await paste(session, one, range(1, 3, 2, 4), { row: 10, col: 6 })).result)
		expect(await block(session, one, range(10, 6, 11, 7))).toEqual(["20", "30", "x", "x"])
		session.close()
	})

	it("keeps a value standing where the array cannot spill", async () => {
		const { session, one } = await open()

		changeOf(await session.command({ type: "cells.set", sheet: one, cells: cells([[1, 3, "own"]]) }))
		expect(await block(session, one, range(0, 3, 2, 3))).toEqual(["#SPILL!", "own", ""])
		changeOf((await paste(session, one, range(0, 3, 2, 3), { row: 5, col: 6 })).result)
		expect(await block(session, one, range(5, 6, 7, 6))).toEqual(["#SPILL!", "own", ""])
		session.close()
	})

	it("spills again through Paste Special, and combines by its values", async () => {
		const { session, one } = await open()

		changeOf((await paste(session, one, range(0, 3, 2, 3), { row: 5, col: 6 }, { special: { paste: "formulas" } })).result)
		expect(await block(session, one, range(5, 6, 7, 6))).toEqual(["10", "20", "30"])
		changeOf(await session.command({ type: "cells.set", sheet: one, cells: cells([[11, 6, "old"]]) }))
		changeOf((await paste(session, one, range(0, 3, 2, 3), { row: 10, col: 6 }, { special: { skipBlanks: true } })).result)
		expect(await block(session, one, range(10, 6, 12, 6))).toEqual(["10", "20", "30"])
		changeOf((await paste(session, one, range(0, 3, 2, 3), { row: 20, col: 6 }, { special: { operation: "add" } })).result)
		expect(await block(session, one, range(20, 6, 22, 6))).toEqual(["10", "20", "30"])
		session.close()
	})
})

describe("an array pasted transposed", () => {
	it("is its values", async () => {
		const { session, one } = await open()

		// B1:B3 the block, C1 a one-cell array, D1:D3 and E1:E3 spilled.
		changeOf((await paste(session, one, range(0, 0, 2, 4), { row: 9, col: 6 }, { special: { transpose: true } })).result)
		expect(await block(session, one, range(9, 6, 13, 6))).toEqual(["1", "2", "14", "10", "007"])
		expect(await block(session, one, range(9, 7, 13, 7))).toEqual(["2", "4", "", "20", "x"])
		expect(await block(session, one, range(9, 8, 14, 8))).toEqual(["3", "6", "", "30", "x", ""])
		session.close()
	})
})

describe("a Ctrl+Shift+Enter block pasted whole", () => {
	it("stays such a formula over the cells it lands on, repeated, cut and dragged", async () => {
		const { session, one } = await open()

		changeOf((await paste(session, one, range(0, 1, 2, 2), { row: 5, col: 6 }, { target: range(5, 6, 7, 9) })).result)
		expect(await block(session, one, range(5, 6, 7, 6))).toEqual(["0", "0", "0"])

		let xml = parts(await savedBytes(session))["xl/worksheets/sheet1.xml"] ?? ""

		expect(xml).toContain('<f t="array" ref="G6:G8">F6:F8*2</f>')
		expect(xml).toContain('<f t="array" ref="I6:I8">H6:H8*2</f>')
		expect(xml).toContain('<f t="array" ref="H6">SUM(F6:F8*F6:F8)</f>')
		await session.undo()

		changeOf((await paste(session, one, range(0, 1, 2, 1), { row: 5, col: 6 }, { cut: true })).result)
		expect(await block(session, one, range(5, 6, 7, 6))).toEqual(["2", "4", "6"])
		xml = parts(await savedBytes(session))["xl/worksheets/sheet1.xml"] ?? ""
		expect(xml).toContain('<f t="array" ref="G6:G8">A1:A3*2</f>')
		expect(xml).not.toContain('ref="B1:B3"')
		await session.undo()
		expect(await block(session, one, range(0, 1, 2, 1))).toEqual(["2", "4", "6"])

		changeOf(await session.command({ type: "cells.move", sheet: one, range: range(0, 1, 2, 1), to: { row: 1, col: 1 }, copy: false }))
		expect(await block(session, one, range(0, 1, 3, 1))).toEqual(["", "2", "4", "6"])
		await session.undo()

		const saved = parts(await savedBytes(session))["xl/worksheets/sheet1.xml"] ?? ""

		expect(saved).toContain('<f t="array" ref="B1:B3">A1:A3*2</f>')
		session.close()
	})

	it.each([false, true])("fills its cells over part of a dynamic array's spill (cut: %s)", async cut => {
		const { session, one } = await open()

		changeOf(await session.command({ type: "cells.array", sheet: one, range: range(10, 0, 11, 1), entry: "=$A$2:$A$3*3" }))
		changeOf(await session.command({ type: "cells.set", sheet: one, cells: cells([[0, 7, "=SEQUENCE(4)"]]) }))
		changeOf((await paste(session, one, range(10, 0, 11, 1), { row: 1, col: 6 }, { cut })).result)

		const check = async (): Promise<void> => {
			// G2:H3 the block, H1 the array it stops.
			expect(await block(session, one, range(0, 6, 4, 7))).toEqual(["", "6", "9", "", "", "#SPILL!", "6", "9", "", ""])

			const xml = parts(await savedBytes(session))["xl/worksheets/sheet1.xml"] ?? ""

			expect(xml).toMatch(/<c r="G2"[^>]*><f t="array" ref="G2:H3">\$A\$2:\$A\$3\*3<\/f><v>6<\/v>/)
			expect(xml).toMatch(/<c r="H2"[^>]*><v>6<\/v>/)
			expect(xml).toMatch(/<c r="H3"[^>]*><v>9<\/v>/)
		}

		await check()
		await session.undo()
		expect(await block(session, one, range(0, 6, 4, 7))).toEqual(["", "", "", "", "", "1", "2", "3", "4", ""])
		expect(await block(session, one, range(10, 0, 11, 1))).toEqual(["6", "9", "6", "9"])
		await session.redo()
		await check()
		session.close()
	})

	it("is refused over a merged cell, as entering one is", async () => {
		const { session, one } = await open()

		changeOf(await session.command({ type: "merge.cells", sheet: one, ranges: [range(6, 6, 6, 7)], mode: "merge" }))
		expect(refusalOf((await paste(session, one, range(0, 1, 2, 1), { row: 5, col: 6 })).result)).toBe("merged")
		session.close()
	})
})

describe("a Ctrl+Shift+Enter block cut beside merged cells", () => {
	const merged = (session: SheetSessionApi, sheet: number, at: SheetRange) =>
		session.command({ type: "merge.cells", sheet, ranges: [at], mode: "merge" })
	const move = (sheet: number, from: SheetRange, to: { row: number; col: number }) =>
		({ type: "cells.move", sheet, range: from, to, copy: false, replace: true }) as const

	it("lands where a merge moved away with it, or was written over", async () => {
		const { session, one } = await open()
		const saved = async () => parts(await savedBytes(session))["xl/worksheets/sheet1.xml"] ?? ""

		// B1:B3 the block, B5:C5 merged: both go four rows down, the block over where the merge was.
		changeOf(await merged(session, one, range(4, 1, 4, 2)))
		changeOf(await session.command(move(one, range(0, 1, 4, 2), { row: 4, col: 1 })))
		expect(await block(session, one, range(4, 1, 6, 1))).toEqual(["2", "4", "6"])
		expect(await saved()).toContain('<f t="array" ref="B5:B7">A1:A3*2</f>')
		expect(await saved()).toContain('<mergeCell ref="B9:C9"/>')
		await session.undo()
		expect(await saved()).toContain('<mergeCell ref="B5:C5"/>')

		// Onto the whole merged cell.
		changeOf(await session.command(move(one, range(0, 1, 2, 2), { row: 4, col: 1 })))
		expect(await block(session, one, range(4, 1, 6, 1))).toEqual(["2", "4", "6"])
		expect(await saved()).not.toContain("<mergeCell ")
		session.close()
	})

	it("is refused where a merge stays under it", async () => {
		const { session, one } = await open()

		changeOf(await merged(session, one, range(4, 1, 4, 2)))
		expect(refusalOf(await session.command(move(one, range(0, 1, 2, 1), { row: 4, col: 1 })))).toBe("merged")
		session.close()
	})
})

describe("an array whose formula a protected sheet hides", () => {
	// B1:B3 {=A1:A3*2} and C1 =A1:A3*3 spilled, hidden; unlocked in the format 2.
	const hidden = (style: number): Fixture => ({
		styles: STYLES.replace(
			/<cellXfs.*<\/cellXfs>/u,
			'<cellXfs count="3"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>' +
				'<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0" applyProtection="1"><protection hidden="1"/></xf>' +
				'<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0" applyProtection="1"><protection locked="0" hidden="1"/></xf></cellXfs>'
		),
		sheets: [
			{
				name: "One",
				body:
					`<sheetData><row r="1"><c r="A1"><v>1</v></c><c r="B1" s="${String(style)}"><f t="array" ref="B1:B3">A1:A3*2</f><v>2</v></c></row>` +
					`<row r="2"><c r="A2"><v>2</v></c><c r="B2" s="${String(style)}"><v>4</v></c></row>` +
					`<row r="3"><c r="A3"><v>3</v></c><c r="B3" s="${String(style)}"><v>6</v></c></row></sheetData><sheetProtection sheet="1"/>`
			},
			{ name: "Two", body: "<sheetData/>" }
		]
	})

	it("is pasted as its values", async () => {
		for (const special of [undefined, { paste: "all" }, { paste: "formulas" }] as const) {
			const { session, info } = await openFixture(hidden(1))
			const [one, two] = info.sheets.map(sheet => sheet.id) as [number, number]
			const copy = await session.query("copy", { sheet: one, range: range(0, 1, 2, 1), cut: false })

			if (!("clip" in copy)) throw new Error("copy refused")

			changeOf(
				await session.command({
					type: "clipboard.paste",
					sheet: two,
					at: { row: 0, col: 0 },
					text: copy.text,
					clip: copy.clip,
					...(special !== undefined && { special: { operation: "none", skipBlanks: false, transpose: false, ...special } })
				})
			)
			expect(await block(session, two, range(0, 0, 2, 0))).toEqual(["2", "4", "6"])
			session.close()
		}
	})

	it("keeps its values cut, where its cells may be edited", async () => {
		const { session, info } = await openFixture(hidden(2))
		const [one, two] = info.sheets.map(sheet => sheet.id) as [number, number]
		const copy = await session.query("copy", { sheet: one, range: range(0, 1, 2, 1), cut: true })

		if (!("clip" in copy)) throw new Error("copy refused")

		changeOf(await session.command({ type: "clipboard.paste", sheet: two, at: { row: 0, col: 0 }, text: copy.text, clip: copy.clip }))
		expect(await block(session, two, range(0, 0, 2, 0))).toEqual(["2", "4", "6"])
		expect(await block(session, one, range(0, 1, 2, 1))).toEqual(["", "", ""])
		session.close()
	})
})

describe("arrays through clipboard HTML", () => {
	it("fill their cells again in another session, which other apps read as values", async () => {
		const { session, one } = await open()
		const { html } = await session.query("copyHtml", { sheet: one, range: range(0, 0, 2, 4) })

		expect(html).toContain(">20<")

		const target = await openFixture({ sheets: [{ name: "T", body: "<sheetData/>" }] })
		const sheet = target.info.sheets[0]!.id

		changeOf(await target.session.command({ type: "clipboard.pasteHtml", sheet, at: { row: 4, col: 1 }, html: html ?? "", text: "" }))
		expect(await block(target.session, sheet, range(4, 1, 6, 5))).toEqual([
			...["1", "2", "3"],
			...["2", "4", "6"],
			...["14", "", ""],
			...["10", "20", "30"],
			...["007", "x", "x"]
		])
		expect(parts(await savedBytes(target.session))["xl/worksheets/sheet1.xml"]).toContain('<f t="array" ref="C5:C7">B5:B7*2</f>')

		// Without their formula the results are values.
		const results = await session.query("copyHtml", { sheet: one, range: range(1, 3, 2, 3) })

		changeOf(
			await target.session.command({
				type: "clipboard.pasteHtml",
				sheet,
				at: { row: 10, col: 1 },
				html: results.html ?? "",
				text: ""
			})
		)
		expect(await block(target.session, sheet, range(10, 1, 11, 1))).toEqual(["20", "30"])
		target.session.close()
		session.close()
	})
})

describe("arrays through clipboard HTML in another workbook", () => {
	// Data!A1:A4 a table of 4, 6 and 8 (openSource), List a name of its values.
	const source: Fixture = {
		sheets: [
			{ name: "One", body: "<sheetData/>" },
			{
				name: "Data",
				body:
					'<sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>Amount</t></is></c></row>' +
					[4, 6, 8].map((v, i) => `<row r="${String(i + 2)}"><c r="A${String(i + 2)}"><v>${String(v)}</v></c></row>`).join("") +
					"</sheetData>"
			}
		],
		workbookTail: '<definedNames><definedName name="List">Data!$A$2:$A$4</definedName></definedNames>'
	}

	async function openSource() {
		const { session, info } = await openFixture(source)

		changeOf(await session.command({ type: "table.create", sheet: info.sheets[1]!.id, range: range(0, 0, 3, 0), header: true }))

		return { session, sheet: info.sheets[0]!.id }
	}

	it.each([
		["a sheet", "=UNIQUE(Data!$A$2:$A$4)", "#REF!"],
		["a sheet, trapping the error", '=IFERROR(Data!$A$2:$A$4*1,"gone")', "#REF!"],
		["a defined name", "=List*1", "#NAME?"],
		["a table", "=SORT(Table1[Amount])", null]
	])("keep their results where %s is missing, and fill their cells where it is not", async (_, formula, missing) => {
		const { session, sheet } = await openSource()

		changeOf(await session.command({ type: "cells.set", sheet, cells: cells([[4, 0, formula]]) }))
		expect(await block(session, sheet, range(4, 0, 6, 0))).toEqual(["4", "6", "8"])

		const { html } = await session.query("copyHtml", { sheet, range: range(4, 0, 6, 0) })
		const pasted = async (target: SheetSessionApi, on: number): Promise<string[]> => {
			const at = { row: 4, col: 4 }

			changeOf(await target.command({ type: "clipboard.pasteHtml", sheet: on, at, html: html ?? "", text: "" }))

			return block(target, on, range(4, 4, 6, 4))
		}
		const other = await openFixture({ sheets: [{ name: "T", body: "<sheetData/>" }] })
		const [first, ...rest] = await pasted(other.session, other.info.sheets[0]!.id)

		expect(rest).toEqual(["6", "8"])

		if (missing !== null) expect(first).toBe(missing)

		other.session.close()

		const same = await openSource()

		expect(await pasted(same.session, same.sheet)).toEqual(["4", "6", "8"])
		same.session.close()
		session.close()
	})

	it("keep the results of a Ctrl+Shift+Enter block, no block without what it reads", async () => {
		const { session, info } = await openFixture({
			...source,
			sheets: [
				{
					name: "One",
					body:
						'<sheetData><row r="1"><c r="A1"><f t="array" ref="A1:A3">Data!A2:A4*1</f><v>4</v></c></row>' +
						'<row r="2"><c r="A2"><v>6</v></c></row><row r="3"><c r="A3"><v>8</v></c></row></sheetData>'
				},
				source.sheets[1]!
			]
		})
		const { html } = await session.query("copyHtml", { sheet: info.sheets[0]!.id, range: range(0, 0, 2, 0) })
		const other = await openFixture({ sheets: [{ name: "T", body: "<sheetData/>" }] })
		const sheet = other.info.sheets[0]!.id

		changeOf(await other.session.command({ type: "clipboard.pasteHtml", sheet, at: { row: 0, col: 0 }, html: html ?? "", text: "" }))
		expect(await block(other.session, sheet, range(0, 0, 2, 0))).toEqual(["#REF!", "6", "8"])
		other.session.close()
		session.close()
	})
})

describe("an array the engine cannot calculate", () => {
	it("keeps its results beside it", async () => {
		const { session, info, bytes } = await openFixture({
			sheets: [
				{
					name: "One",
					body:
						'<sheetData><row r="1"><c r="A1"><f t="array" ref="A1:A2">NOSUCH(1)</f><v>5</v></c></row>' +
						'<row r="2"><c r="A2"><v>6</v></c></row></sheetData>'
				}
			]
		})
		const sheet = info.sheets[0]!.id

		changeOf((await paste(session, sheet, range(0, 0, 1, 0), { row: 4, col: 2 })).result)
		expect((await block(session, sheet, range(4, 2, 5, 2)))[1]).toBe("6")
		await session.undo()
		expect(equalBytes(await savedBytes(session), bytes)).toBe(true)

		// Copied, then cleared: the results are the clip's alone.
		const { command } = await paste(session, sheet, range(0, 0, 1, 0), { row: 4, col: 2 })

		await session.undo()
		changeOf(await session.command({ type: "cells.clear", sheet, ranges: [range(0, 0, 1, 0)], what: "contents" }))
		changeOf(await session.command(command))
		expect((await block(session, sheet, range(4, 2, 5, 2)))[1]).toBe("6")
		session.close()
	})
})

describe("a data table", () => {
	it("is pasted as its results", async () => {
		const { session, info } = await openFixture({
			sheets: [
				{
					name: "One",
					body:
						'<sheetData><row r="1"><c r="A1"><v>4</v></c><c r="C1"><f>A1*3</f><v>12</v></c></row><row r="2"><c r="B2"><v>5</v></c></row>' +
						'<row r="3"><c r="B3"><v>7</v></c></row></sheetData>'
				}
			]
		})
		const sheet = info.sheets[0]!.id
		const table = { type: "whatIf.dataTable", sheet, range: range(0, 1, 2, 2), rowInput: null, colInput: { row: 0, col: 0 } } as const

		changeOf(await session.command(table))
		expect(await block(session, sheet, range(1, 2, 2, 2))).toEqual(["15", "21"])
		changeOf((await paste(session, sheet, range(1, 2, 2, 2), { row: 5, col: 5 })).result)
		expect(await block(session, sheet, range(5, 5, 6, 5))).toEqual(["15", "21"])
		expect((await session.query("copyHtml", { sheet, range: range(1, 2, 2, 2) })).html).not.toContain("data-filen-formula")
		session.close()
	})
})
