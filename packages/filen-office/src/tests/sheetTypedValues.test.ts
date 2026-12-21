import { describe, expect, it } from "vitest"
import { VBA_MACRO_FACTS } from "../core/macros/types"
import { bytesSource } from "../core/opc/io"
import { openXlsxSession } from "../core/sheet/commands"
import { SESSION_HISTORY_BYTES } from "../core/sheet/session"
import {
	SHEET_MAX_BLOCK_CELLS,
	SHEET_MAX_CELL_TEXT,
	SheetValueKind,
	type SheetBlockWhat,
	type SheetFormatBlock,
	type SheetLocale,
	type SheetSessionApi,
	type SheetTypedCells,
	type SheetValueBlock
} from "../core/sheet/protocol"
import { MACRO_BRIDGE_LIMITS } from "../core/macros/limits"
import { odsBytes, table } from "./odsFixtures"
import {
	BASIC,
	IMMEDIATE,
	SML,
	buildFixture,
	changeOf,
	firstTile,
	openFixture,
	refusalOf,
	tileEntry,
	workerPair
} from "./sheetSessionFixtures"

// Values written as they are ("cells.values": no locale, en-US entries) and a range read at once ("cells.block").

// A day-month-year locale with a decimal comma: "1.5" or "1/2/2020" typed in it would read differently.
const DMY: SheetLocale = { decimal: ",", group: ".", argument: ";", dateOrder: "dmy" }

const STYLES =
	'<fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="14"/><color rgb="FFFF0000"/><name val="Arial"/></font></fonts>' +
	'<fills count="3"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill>' +
	'<fill><patternFill patternType="solid"><fgColor rgb="FFFFFF00"/></patternFill></fill></fills>' +
	'<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>' +
	'<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>' +
	'<cellXfs count="4"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>' +
	'<xf numFmtId="14" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>' +
	'<xf numFmtId="0" fontId="1" fillId="2" borderId="0" xfId="0" applyFont="1" applyFill="1" applyAlignment="1"><alignment horizontal="center" wrapText="1"/></xf>' +
	'<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0" applyProtection="1"><protection hidden="1"/></xf></cellXfs>' +
	'<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>'

function typed(entries: readonly (readonly [row: number, col: number, kind: number, value: number | string])[]): SheetTypedCells {
	const strings: string[] = []

	return {
		rows: Uint32Array.from(entries, entry => entry[0]),
		cols: Uint16Array.from(entries, entry => entry[1]),
		kinds: Uint8Array.from(entries, entry => entry[2]),
		numbers: Float64Array.from(entries, entry => (typeof entry[3] === "string" ? strings.push(entry[3]) - 1 : entry[3])),
		strings
	}
}

async function block(session: SheetSessionApi, sheet: number, what: SheetBlockWhat, endRow: number, endCol: number) {
	const result = await session.query("cells.block", { sheet, range: { startRow: 0, startCol: 0, endRow, endCol }, what })

	if ("refused" in result) throw new Error(`refused: ${result.refused}`)

	return result
}

// Cell i of a values block as [kind, number or text].
function cell(result: SheetValueBlock | SheetFormatBlock, i: number): [number, number | string] {
	if (!("kinds" in result)) throw new Error("expected values")

	const kind = result.kinds[i] ?? 0
	const number = result.numbers[i] ?? 0

	return kind === SheetValueKind.STRING ? [kind, result.strings[number] ?? "?"] : [kind, number]
}

describe("typed cell writes", () => {
	it("writes values without the session's locale, as one undo step", async () => {
		const { session, info } = await openFixture({ sheets: [{ name: "One", body: "<sheetData/>" }] }, { settings: { locale: DMY } })
		const sheet = info.sheets[0]?.id ?? 0

		changeOf(
			await session.command({
				type: "cells.values",
				sheet,
				cells: typed([
					[0, 0, SheetValueKind.ENTRY, "1.5"],
					[0, 1, SheetValueKind.ENTRY, "1/2/2020"],
					[0, 2, SheetValueKind.STRING, "123"],
					[0, 3, SheetValueKind.NUMBER, 3],
					[0, 4, SheetValueKind.BOOLEAN, 1],
					[0, 5, SheetValueKind.ERROR, 2007],
					[0, 6, SheetValueKind.DATE, 45000],
					[0, 7, SheetValueKind.ENTRY, "=A1*2"],
					[0, 8, SheetValueKind.DATE, 0.5],
					[0, 9, SheetValueKind.STRING, "plain"]
				])
			})
		)

		const values = await block(session, sheet, "values", 0, 9)

		expect(Array.from({ length: 10 }, (_, i) => cell(values, i))).toEqual([
			[SheetValueKind.NUMBER, 1.5],
			// 2 January 2020, read month first.
			[SheetValueKind.DATE, 43832],
			[SheetValueKind.STRING, "123"],
			[SheetValueKind.NUMBER, 3],
			[SheetValueKind.BOOLEAN, 1],
			[SheetValueKind.ERROR, 2007],
			[SheetValueKind.DATE, 45000],
			[SheetValueKind.NUMBER, 3],
			[SheetValueKind.DATE, 0.5],
			[SheetValueKind.STRING, "plain"]
		])

		const formulas = await block(session, sheet, "formulas", 0, 9)

		expect(cell(formulas, 7)).toEqual([SheetValueKind.STRING, "=A1*2"])
		expect(cell(formulas, 2)).toEqual([SheetValueKind.STRING, "123"])

		const tile = await firstTile(session, sheet)

		// Text that reads as a number keeps a quote prefix; text that is text needs none.
		expect(tileEntry(tile, 0, 2)?.input).toBe("'123")
		expect(tileEntry(tile, 0, 9)?.input).toBeNull()
		expect(tileEntry(tile, 0, 6)?.text).toBe("3/15/2023")

		const undone = changeOf(await session.undo())

		expect(undone.state.canUndo).toBe(false)
		expect(cell(await block(session, sheet, "values", 0, 9), 0)).toEqual([SheetValueKind.EMPTY, 0])
	})

	it("keeps text that reads as a date or number where it is edited as text", async () => {
		const quotedInputs = async (locale: SheetLocale | undefined, texts: readonly string[]): Promise<(string | null)[]> => {
			const { session, info } = await openFixture(
				{ sheets: [{ name: "One", body: "<sheetData/>" }] },
				locale === undefined ? {} : { settings: { locale } }
			)
			const sheet = info.sheets[0]?.id ?? 0

			changeOf(
				await session.command({
					type: "cells.values",
					sheet,
					cells: typed(texts.map((text, col) => [0, col, SheetValueKind.STRING, text] as const))
				})
			)

			const tile = await firstTile(session, sheet)

			return texts.map((_, col) => tileEntry(tile, 0, col)?.input ?? null)
		}

		// Without a locale, edits read month-first dates and currency as en-US does.
		expect(await quotedInputs(undefined, ["1/2/2020", "$5", "(5)", "words"])).toEqual(["'1/2/2020", "'$5", "'(5)", null])
		// In a day-month-year locale with a decimal comma.
		expect(await quotedInputs(DMY, ["1,5", "1/2/2020", "words"])).toEqual(["'1,5", "'1/2/2020", null])
	})

	it("keeps a leading apostrophe of text in a Text-format cell through an edit", async () => {
		const styles =
			'<cellXfs count="2"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>' +
			'<xf numFmtId="49" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/></cellXfs>'
		const { session, info } = await openFixture({
			sheets: [{ name: "One", body: '<sheetData><row r="1"><c r="A1" s="1"/><c r="B1" s="1"/></row></sheetData>' }],
			styles
		})
		const sheet = info.sheets[0]?.id ?? 0

		changeOf(
			await session.command({
				type: "cells.values",
				sheet,
				cells: typed([
					[0, 0, SheetValueKind.STRING, "'abc"],
					[0, 1, SheetValueKind.STRING, "1/2/2020"]
				])
			})
		)

		const tile = await firstTile(session, sheet)
		const input = tileEntry(tile, 0, 0)?.input ?? null

		expect(input).toBe("''abc")
		// Text-format input stays text: no quote prefix is needed for what reads as a date.
		expect(tileEntry(tile, 0, 1)?.input ?? null).toBeNull()

		changeOf(
			await session.command({
				type: "cells.set",
				sheet,
				cells: { rows: Uint32Array.of(0), cols: Uint16Array.of(0), inputs: [input ?? ""] }
			})
		)

		expect(cell(await block(session, sheet, "values", 0, 1), 0)).toEqual([SheetValueKind.STRING, "'abc"])
	})

	it("clears content with EMPTY and refuses what no cell holds", async () => {
		const { session, info } = await openFixture(BASIC)
		const sheet = info.sheets[0]?.id ?? 0

		changeOf(await session.command({ type: "cells.values", sheet, cells: typed([[0, 0, SheetValueKind.EMPTY, 0]]) }))
		expect(cell(await block(session, sheet, "values", 0, 0), 0)).toEqual([SheetValueKind.EMPTY, 0])

		const refused = async (cells: SheetTypedCells): Promise<string> => {
			const result = await session.command({ type: "cells.values", sheet, cells })

			return result.ok ? "made" : `${result.refusal.reason}:${result.refusal.detail ?? ""}`
		}

		// #SPILL! is a result, never a constant.
		expect(await refused(typed([[1, 0, SheetValueKind.ERROR, 2045]]))).toBe("unsupported:values")
		expect(await refused(typed([[1, 0, SheetValueKind.STRING, 0]]))).toBe("unsupported:values")
		expect(await refused({ ...typed([[1, 0, SheetValueKind.NUMBER, 1]]), cols: new Uint16Array(2) })).toBe("unsupported:values")
		expect(await refused(typed([[1, 0, 9, 1]]))).toBe("unsupported:values")
		expect(await refused(typed([[1, 0, SheetValueKind.NUMBER, Infinity]]))).toBe("tooLarge:number")
		expect(await refused(typed([[1, 0, SheetValueKind.ENTRY, "=(("]]))).toBe("formula:")
		expect(cell(await block(session, sheet, "values", 1, 0), 1)).toEqual([SheetValueKind.DATE, 45000])
	})

	it("tells apart the cells a write refuses, so the others can be written alone", async () => {
		const unlocked =
			'<cellXfs count="2"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>' +
			'<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0" applyProtection="1"><protection locked="0"/></xf></cellXfs>'
		// A1, C1, E1 and E3 unlocked; E1:E3 one array formula.
		const { session, info } = await openFixture({
			sheets: [
				{
					name: "One",
					body:
						'<sheetData><row r="1"><c r="A1" s="1"/><c r="C1" s="1"/><c r="E1" s="1"><f t="array" ref="E1:E3">1</f><v>1</v></c></row>' +
						'<row r="2"><c r="E2"><v>1</v></c></row><row r="3"><c r="E3" s="1"><v>1</v></c></row></sheetData>' +
						'<sheetProtection sheet="1"/>'
				}
			],
			styles: STYLES.replace(/<cellXfs[\s\S]*<\/cellXfs>/, unlocked)
		})
		const sheet = info.sheets[0]?.id ?? 0
		const cells = typed([
			[0, 0, SheetValueKind.NUMBER, 1],
			[0, 1, SheetValueKind.NUMBER, 2],
			// A backreference: no pattern the app runs.
			[0, 2, SheetValueKind.ENTRY, '=REGEXTEST("x","(a)\\1")'],
			[0, 4, SheetValueKind.NUMBER, 3],
			[1, 4, SheetValueKind.NUMBER, 4],
			[2, 4, SheetValueKind.NUMBER, 5]
		])
		const whole = await session.command({ type: "cells.values", sheet, cells })

		expect(whole.ok ? "made" : whole.refusal.reason).toBe("protectedSheet")

		const check = await session.query("cells.refusals", { sheet, cells })

		// B1 and E2 locked, C1's formula refused, E1 and E3 left out with E2 (the array changes only as a whole).
		expect([...check.refused]).toEqual([1, 2, 3, 4, 5])
		expect(check.refusal).toEqual({ reason: "protectedSheet" })

		const formula = await session.query("cells.refusals", {
			sheet,
			cells: typed([[0, 2, SheetValueKind.ENTRY, '=REGEXTEST("x","(a)\\1")']])
		})

		expect([...formula.refused]).toEqual([0])
		expect(formula.refusal).toEqual({ reason: "formula", detail: "regex" })

		const none = await session.query("cells.refusals", { sheet, cells: typed([[0, 0, SheetValueKind.NUMBER, 1]]) })

		expect([...none.refused]).toEqual([])
		expect(none.refusal).toBeNull()

		const unread = await session.query("cells.refusals", {
			sheet,
			cells: { ...typed([[0, 0, SheetValueKind.NUMBER, 1]]), cols: new Uint16Array(2) }
		})

		expect([...unread.refused]).toEqual([0])
		expect(unread.refusal).toEqual({ reason: "unsupported", detail: "values" })

		changeOf(await session.command({ type: "cells.values", sheet, cells: typed([[0, 0, SheetValueKind.NUMBER, 1]]) }))
		expect(cell(await block(session, sheet, "values", 0, 0), 0)).toEqual([SheetValueKind.NUMBER, 1])
	})

	it("finds the array formulas a large write splits among many, single-cell legacy arrays never split", async () => {
		// Two-row arrays down A, single-cell arrays down C and D, B plain: 1,000 ranges against a 1,600-cell write.
		const rows: string[] = []

		for (let r = 1; r <= 400; r++) {
			const a =
				r % 2 === 1
					? `<c r="A${String(r)}"><f t="array" ref="A${String(r)}:A${String(r + 1)}">1</f><v>1</v></c>`
					: `<c r="A${String(r)}"><v>1</v></c>`
			const single = (col: string): string => `<c r="${col}${String(r)}"><f t="array" ref="${col}${String(r)}">1</f><v>1</v></c>`

			rows.push(`<row r="${String(r)}">${a}${single("C")}${single("D")}</row>`)
		}

		const { session, info } = await openFixture({ sheets: [{ name: "One", body: `<sheetData>${rows.join("")}</sheetData>` }] })
		const sheet = info.sheets[0]?.id ?? 0
		const entries: [number, number, number, number][] = []

		// Column by column, so the write is not in row order; A400 is left out, splitting A399:A400.
		for (let col = 0; col < 4; col++)
			for (let row = 0; row < 400; row++) if (col !== 0 || row !== 399) entries.push([row, col, SheetValueKind.NUMBER, 7])

		const cells = typed(entries)
		const check = await session.query("cells.refusals", { sheet, cells })

		expect([...check.refused]).toEqual([398])
		expect(check.refusal).toEqual({ reason: "arrayFormula" })
		expect(refusalOf(await session.command({ type: "cells.values", sheet, cells }))).toBe("arrayFormula")

		const whole = typed([...entries, [399, 0, SheetValueKind.NUMBER, 7]])

		expect([...(await session.query("cells.refusals", { sheet, cells: whole })).refused]).toEqual([])
		changeOf(await session.command({ type: "cells.values", sheet, cells: whole }))
		session.close()
	})

	it("refuses a write into nested array ranges the same way at any size", async () => {
		// B1:B31 holds B6:B11, which a file may claim although Excel never writes it.
		const rows: string[] = []

		for (let r = 1; r <= 31; r++) {
			const f = r === 1 ? '<f t="array" ref="B1:B31">1</f>' : r === 6 ? '<f t="array" ref="B6:B11">2</f>' : ""

			rows.push(`<row r="${String(r)}"><c r="B${String(r)}">${f}<v>1</v></c></row>`)
		}

		const { session, info } = await openFixture({ sheets: [{ name: "One", body: `<sheetData>${rows.join("")}</sheetData>` }] })
		const sheet = info.sheets[0]?.id ?? 0
		// B21, then enough cells down D that the check indexes the ranges rather than scanning them.
		const small = typed([[20, 1, SheetValueKind.NUMBER, 7]])
		const large = typed([
			[20, 1, SheetValueKind.NUMBER, 7],
			...Array.from({ length: 40_000 }, (_, row): [number, number, number, number] => [row, 3, SheetValueKind.NUMBER, 7])
		])

		for (const cells of [small, large]) {
			const check = await session.query("cells.refusals", { sheet, cells })

			expect([...check.refused]).toEqual([0])
			expect(check.refusal).toEqual({ reason: "arrayFormula" })
			expect(refusalOf(await session.command({ type: "cells.values", sheet, cells }))).toBe("arrayFormula")
		}

		// Writes beside the ranges (D1, then B32 below both) go through, cell by cell as a loop would write them.
		for (const [row, col] of [
			[0, 3],
			[31, 1]
		] as const) {
			const cells = typed([[row, col, SheetValueKind.NUMBER, 9]])

			expect([...(await session.query("cells.refusals", { sheet, cells })).refused]).toEqual([])
			changeOf(await session.command({ type: "cells.values", sheet, cells }))
		}

		expect(cell(await block(session, sheet, "values", 31, 3), 31 * 4 + 1)).toEqual([SheetValueKind.NUMBER, 9])
		session.close()
	})

	it("joins a history group and goes through a worker", async () => {
		const pair = workerPair()

		try {
			const result = await pair.host.open(buildFixture(BASIC), { kind: "xlsx" }, () => undefined)

			if (result.kind !== "opened") throw new Error(result.kind)

			const { session, info } = result
			const sheet = info.sheets[0]?.id ?? 0

			await session.group("begin")
			changeOf(await session.command({ type: "cells.values", sheet, cells: typed([[0, 0, SheetValueKind.NUMBER, 10]]) }))
			changeOf(await session.command({ type: "cells.values", sheet, cells: typed([[0, 1, SheetValueKind.STRING, "x"]]) }))

			const values = await block(session, sheet, "values", 0, 2)

			// C1 = A1*3 follows the write.
			expect([cell(values, 0), cell(values, 1), cell(values, 2)]).toEqual([
				[SheetValueKind.NUMBER, 10],
				[SheetValueKind.STRING, "x"],
				[SheetValueKind.NUMBER, 30]
			])

			const committed = await session.group("commit")

			expect(committed.ok && committed.steps).toBe(2)
			changeOf(await session.undo())
			expect(cell(await block(session, sheet, "values", 0, 0), 0)).toEqual([SheetValueKind.NUMBER, 2])
			session.close()
		} finally {
			pair.close()
		}
	})

	it("counts the text a write adds to the shared strings in its step, so the history budget bounds it", async () => {
		const { session, info } = await openFixture(BASIC)
		const sheet = info.sheets[0]?.id ?? 0
		// Distinct texts of the longest a cell holds: about 20 MB of shared strings a write, which no undo gives back.
		const write = (call: number) =>
			session.command({
				type: "cells.values",
				sheet,
				cells: typed(
					Array.from(
						{ length: 300 },
						(_, i) =>
							[call * 300 + i, 5, SheetValueKind.STRING, String(call * 300 + i).padStart(SHEET_MAX_CELL_TEXT, "x")] as const
					)
				)
			})
		const steps = Math.ceil(SESSION_HISTORY_BYTES / (300 * SHEET_MAX_CELL_TEXT * 2))

		await session.group("begin")

		for (let call = 0; call < steps - 1; call++) changeOf(await write(call))

		const last = await write(steps - 1)

		expect(last.ok ? null : last.refusal).toEqual({ reason: "tooLarge", detail: "history" })
		expect((await session.group("rollback")).ok).toBe(true)
		session.close()
	}, 60_000)
})

describe("block reads", () => {
	const SHEET = {
		name: "One",
		body:
			"<sheetData>" +
			'<row r="1"><c r="A1"><v>2</v></c><c r="B1" t="s"><v>0</v></c><c r="C1" s="2"><f>A1*3</f><v>6</v></c><c r="D1" s="3"><f>A1+1</f><v>3</v></c></row>' +
			'<row r="2"><c r="A2" s="1"><v>45000</v></c><c r="B2" t="b"><v>1</v></c><c r="C2" t="e"><v>#N/A</v></c></row>' +
			"</sheetData>" +
			'<sheetProtection sheet="1"/>'
	}
	const SHARED = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<sst xmlns="${SML}" count="1" uniqueCount="1"><si><t>hello</t></si></sst>`

	it("reads values, formulas, texts and formats row by row", async () => {
		const { session, info } = await openFixture({ sheets: [SHEET], sharedStrings: SHARED, styles: STYLES })
		const sheet = info.sheets[0]?.id ?? 0
		const values = await block(session, sheet, "values", 1, 3)

		expect(values.rows).toBe(2)
		expect(values.cols).toBe(4)
		expect(Array.from({ length: 8 }, (_, i) => cell(values, i))).toEqual([
			[SheetValueKind.NUMBER, 2],
			[SheetValueKind.STRING, "hello"],
			[SheetValueKind.NUMBER, 6],
			[SheetValueKind.NUMBER, 3],
			[SheetValueKind.DATE, 45000],
			[SheetValueKind.BOOLEAN, 1],
			[SheetValueKind.ERROR, 2042],
			[SheetValueKind.EMPTY, 0]
		])

		const formulas = await block(session, sheet, "formulas", 1, 3)

		expect(Array.from({ length: 8 }, (_, i) => cell(formulas, i))).toEqual([
			[SheetValueKind.STRING, "2"],
			[SheetValueKind.STRING, "hello"],
			[SheetValueKind.STRING, "=A1*3"],
			// A protected sheet's hidden formula reads as its value.
			[SheetValueKind.STRING, "3"],
			[SheetValueKind.STRING, "2023-03-15"],
			[SheetValueKind.STRING, "TRUE"],
			[SheetValueKind.STRING, "#N/A"],
			[SheetValueKind.EMPTY, 0]
		])

		const texts = await block(session, sheet, "text", 1, 3)

		expect(cell(texts, 4)).toEqual([SheetValueKind.STRING, "3/15/2023"])
		expect(cell(texts, 5)).toEqual([SheetValueKind.STRING, "TRUE"])

		const formats = await block(session, sheet, "formats", 0, 2)

		if (!("styles" in formats)) throw new Error("expected formats")

		const styleOf = (i: number) => formats.styles[formats.styleIndex[i] ?? 0]

		expect(styleOf(0)).toEqual({
			numFmt: "General",
			bold: false,
			italic: false,
			underline: null,
			size: 11,
			font: "Calibri",
			color: 0,
			fill: null,
			align: null,
			valign: null,
			wrap: false
		})
		expect(styleOf(2)).toMatchObject({
			bold: true,
			size: 14,
			font: "Arial",
			color: 0xff0000,
			fill: 0xffff00,
			align: "center",
			wrap: true
		})
		// Equal formats share one entry.
		expect(formats.styles.length).toBe(2)
	})

	it("reads a cell whose content is hidden on a protected sheet as empty (ODF 1.3 Part 3 §20.189)", async () => {
		const cellOf = (attributes: string, paragraph: string): string =>
			`<table:table-cell ${attributes}><text:p>${paragraph}</text:p></table:table-cell>`
		const { session, info } = await openFixture(
			odsBytes({
				automatic:
					'<style:style style:name="hide" style:family="table-cell" style:parent-style-name="Default"><style:table-cell-properties style:cell-protect="hidden-and-protected"/></style:style>',
				body: table(
					"S",
					`<table:table-row>${cellOf('office:value-type="string" table:style-name="hide"', "secret")}${cellOf('office:value-type="string"', "shown")}</table:table-row>`,
					"",
					' table:protected="true"'
				)
			}),
			{ kind: "ods" }
		)
		const sheet = info.sheets[0]?.id ?? 0

		for (const what of ["values", "formulas", "text"] as const) {
			const read = await block(session, sheet, what, 0, 1)

			expect([cell(read, 0), cell(read, 1)]).toEqual([
				[SheetValueKind.EMPTY, 0],
				[SheetValueKind.STRING, "shown"]
			])
		}
	})

	it("refuses a block past the cap, outside the grid, or of a sheet without cells", async () => {
		const { session, info } = await openFixture(BASIC)
		const sheet = info.sheets[0]?.id ?? 0
		const read = (range: { startRow: number; startCol: number; endRow: number; endCol: number }, on = sheet) =>
			session.query("cells.block", { sheet: on, range, what: "values" })

		expect(MACRO_BRIDGE_LIMITS.cellsPerRead).toBe(SHEET_MAX_BLOCK_CELLS)
		expect(await read({ startRow: 0, startCol: 0, endRow: SHEET_MAX_BLOCK_CELLS, endCol: 0 })).toEqual({ refused: "tooLarge" })
		expect(await read({ startRow: 2, startCol: 0, endRow: 1, endCol: 0 })).toEqual({ refused: "tooLarge" })
		expect(await read({ startRow: 0, startCol: 0, endRow: 0, endCol: 16_384 })).toEqual({ refused: "tooLarge" })
		expect(await read({ startRow: 0, startCol: 0, endRow: 0, endCol: 0 }, 999)).toEqual({ refused: "sheet" })

		const full = await read({ startRow: 0, startCol: 0, endRow: SHEET_MAX_BLOCK_CELLS - 1, endCol: 0 })

		expect("kinds" in full && full.kinds.length).toBe(SHEET_MAX_BLOCK_CELLS)
	})
})

describe("workbook macro facts", () => {
	it("says nothing of a workbook without macros", async () => {
		const { info } = await openFixture(BASIC)

		expect(info.macros).toBeUndefined()
	})

	it("carries a converted workbook's macro facts", async () => {
		const opened = await openXlsxSession(
			bytesSource(buildFixture(BASIC)),
			{ kind: "xls", slicing: IMMEDIATE, legacyMacroFacts: VBA_MACRO_FACTS },
			() => undefined
		)

		if (opened.kind !== "opened") throw new Error(opened.kind)

		expect(opened.info.macros).toEqual(VBA_MACRO_FACTS)
		opened.session.close()
	})
})
