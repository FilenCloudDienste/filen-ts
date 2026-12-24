import { unzipSync } from "fflate"
import { describe, expect, it } from "vitest"
import { bytesSource } from "../core/opc/index"
import type { SheetSessionApi } from "../core/sheet/index"
import { openXlsx } from "../core/xlsx/read/index"
import type { SheetStore } from "../core/xlsx/model/store"
import { CF_NO_FORMAT } from "../core/sheet/cf/edit"
import { decodeUtf8 } from "../core/xml/index"
import { changeOf, openFixture, refusalOf, savedBytes } from "./sheetSessionFixtures"

// Named cell styles: the gallery's list, a style applied (a built-in one added on first use), a style made and
// redefined from a cell's format, and the styles part written with them.

const range = (startRow: number, startCol: number, endRow = startRow, endCol = startCol) => ({ startRow, startCol, endRow, endCol })

// A1 a date (cell format 1, number format 14), B1 a number, A2 bold with a red fill; a custom style "Mine" (bold) on
// cell format 3 at C1.
const BOOK = {
	sheets: [
		{
			name: "Data",
			body:
				'<sheetData><row r="1"><c r="A1" s="1"><v>45000</v></c><c r="B1"><v>2</v></c><c r="C1" s="3"><v>3</v></c></row>' +
				'<row r="2"><c r="A2" s="2"><v>4</v></c><c r="B2" s="4"><v>5</v></c></row></sheetData>'
		}
	],
	styles:
		'<fonts count="3"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><name val="Calibri"/></font><font><i/><sz val="11"/><name val="Calibri"/></font></fonts>' +
		'<fills count="3"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill><fill><patternFill patternType="solid"><fgColor rgb="FFFF0000"/><bgColor indexed="64"/></patternFill></fill></fills>' +
		'<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>' +
		'<cellStyleXfs count="2"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/><xf numFmtId="0" fontId="1" fillId="0" borderId="0" applyNumberFormat="0" applyFill="0" applyBorder="0" applyAlignment="0" applyProtection="0"/></cellStyleXfs>' +
		'<cellXfs count="5"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>' +
		'<xf numFmtId="14" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>' +
		'<xf numFmtId="0" fontId="2" fillId="2" borderId="0" xfId="0" applyFont="1" applyFill="1"/>' +
		'<xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="1"/>' +
		'<xf numFmtId="0" fontId="1" fillId="2" borderId="0" xfId="1" applyFill="1"/></cellXfs>' +
		'<cellStyles count="2"><cellStyle name="Normal" xfId="0" builtinId="0"/><cellStyle name="Mine" xfId="1"/></cellStyles>'
}

async function list(session: SheetSessionApi, row = 0, col = 0) {
	return session.query("cellStyle.list", { sheet: 0, row, col })
}

async function reopened(bytes: Uint8Array) {
	const opened = await openXlsx(bytesSource(bytes))

	if (!opened.ok) throw new Error(opened.reason)

	const model = await opened.workbook.load(0)

	return { styles: opened.workbook.styles, store: model.store as SheetStore }
}

function stylesXml(bytes: Uint8Array): string {
	return decodeUtf8(unzipSync(bytes)["xl/styles.xml"] ?? new Uint8Array())
}

describe("the cell styles list", () => {
	it("offers Normal, Excel's built-in styles in the gallery's groups, then the workbook's own", async () => {
		const { session } = await openFixture(BOOK)
		const { styles, current } = await list(session, 0, 2)

		expect(styles[0]).toMatchObject({ name: "Normal", builtinId: 0, defined: true })
		expect(styles.find(style => style.name === "Good")).toMatchObject({
			builtinId: 26,
			group: "goodBadNeutral",
			defined: false,
			look: { fill: 0xc6efce, color: 0x006100 }
		})
		expect(styles.find(style => style.name === "Heading 1")?.look).toMatchObject({ bold: true, size: 15, bottom: { style: "thick" } })
		expect(styles.find(style => style.name === "Comma")).toMatchObject({
			group: "number",
			numFmt: '_(* #,##0.00_);_(* \\(#,##0.00\\);_(* "-"??_);_(@_)'
		})
		expect(styles.filter(style => style.group === "themed")).toHaveLength(24)
		expect(styles.at(-1)).toMatchObject({ name: "Mine", group: "custom", defined: true, look: { bold: true } })
		expect(current).toBe("Mine")
		expect((await list(session, 0, 1)).current).toBe("Normal")
		session.close()
	})

	it("leaves the styles out for a caller holding their revision, and sends them once they change", async () => {
		const { session } = await openFixture(BOOK)
		const held = await list(session)
		const ask = (revision: number, col = 0) => session.query("cellStyle.list", { sheet: 0, row: 0, col, revision })

		expect(await ask(held.revision, 2)).toEqual({ styles: [], unlisted: [], current: "Mine", revision: held.revision })

		changeOf(await session.command({ type: "cellStyle.define", sheet: 0, row: 1, col: 0, name: "Mine" }))

		const redefined = await ask(held.revision)

		expect(redefined.revision).not.toBe(held.revision)
		expect(redefined.styles.find(style => style.name === "Mine")?.look.fill).toBe(0xff0000)

		changeOf(await session.undo())

		const undone = await ask(redefined.revision)

		expect(undone.styles).toEqual(held.styles)
		expect((await ask(undone.revision)).styles).toEqual([])
		session.close()
	})

	it("names the workbook's styles it does not offer, and built-in ones the file calls otherwise", async () => {
		const { session } = await openFixture({
			...BOOK,
			styles: BOOK.styles.replace(
				/<cellStyles.*<\/cellStyles>/u,
				'<cellStyles count="5"><cellStyle name="Standard" xfId="0" builtinId="0"/><cellStyle name="Link" xfId="1" builtinId="8"/>' +
					'<cellStyle name="Secret" xfId="1" hidden="1"/><cellStyle name="Gut" xfId="1" builtinId="26"/>' +
					'<cellStyle name="percent" xfId="1" builtinId="5"/></cellStyles>'
			)
		})
		const { styles, unlisted } = await list(session)
		const names = styles.map(style => style.name)

		expect(names).toEqual(expect.arrayContaining(["Standard", "Gut", "percent"]))
		expect(names).not.toEqual(expect.arrayContaining(["Link"]))
		expect(names).not.toEqual(expect.arrayContaining(["Secret"]))
		expect([...unlisted].sort()).toEqual(["Good", "Link", "Normal", "Secret"])
		session.close()
	})
})

describe("applying a cell style", () => {
	it("adds a built-in style on first use, sets the parts it has and keeps the cell's others, and undoes whole", async () => {
		const { session } = await openFixture(BOOK)

		changeOf(await session.command({ type: "cellStyle.apply", sheet: 0, ranges: [range(0, 0)], name: "Good" }))

		const detail = await session.query("cell", { sheet: 0, row: 0, col: 0 })

		// The date format stays: Good sets the font and fill alone.
		expect(detail.numFmt).toBe("m/d/yyyy")
		expect(detail.fill).toMatchObject({ pattern: "solid", color: 0xc6efce })
		expect((await list(session)).current).toBe("Good")
		expect((await list(session)).styles.find(style => style.name === "Good")?.defined).toBe(true)

		const saved = await savedBytes(session)
		const xml = stylesXml(saved)

		expect(xml).toContain('<cellStyle name="Good" xfId="2" builtinId="26"/>')
		expect(xml).toContain('<cellStyles count="3">')
		expect(xml).toMatch(
			/<cellStyleXfs count="3">.*<xf numFmtId="0" fontId="3" fillId="3" borderId="0" applyNumberFormat="0" applyBorder="0" applyAlignment="0" applyProtection="0"\/><\/cellStyleXfs>/
		)

		const back = await reopened(saved)
		const xf = back.styles.cellXfs[back.store.style(back.store.locate(0, 0))]

		expect(xf).toMatchObject({ xfId: 2, numFmtId: 14, fontId: 3, fillId: 3 })
		expect(back.styles.cellStyles.map(style => style.name)).toEqual(["Normal", "Mine", "Good"])

		changeOf(await session.undo())
		expect((await list(session)).current).toBe("Normal")
		expect((await list(session)).styles.find(style => style.name === "Good")?.defined).toBe(false)
		expect(stylesXml(await savedBytes(session))).not.toContain('name="Good"')
		session.close()
	})

	it("resets every part with Normal, and refuses a name neither the workbook nor Excel has", async () => {
		const { session } = await openFixture(BOOK)

		changeOf(await session.command({ type: "cellStyle.apply", sheet: 0, ranges: [range(1, 0)], name: "Normal" }))

		const detail = await session.query("cell", { sheet: 0, row: 1, col: 0 })

		expect(detail.fill?.pattern).toBe("none")
		expect(refusalOf(await session.command({ type: "cellStyle.apply", sheet: 0, ranges: [range(0, 0)], name: "Nope" }))).toBe(
			"unsupported"
		)
		session.close()
	})

	it("writes a styles part for a workbook without one", async () => {
		const { session } = await openFixture({
			sheets: BOOK.sheets.map(sheet => ({ ...sheet, body: '<sheetData><row r="1"><c r="A1"><v>1</v></c></row></sheetData>' })),
			styles: null
		})

		changeOf(await session.command({ type: "cellStyle.apply", sheet: 0, ranges: [range(0, 0)], name: "Percent" }))

		const saved = await savedBytes(session)
		const back = await reopened(saved)

		expect(back.styles.cellStyles.map(style => [style.name, style.builtinId])).toEqual([
			["Normal", 0],
			["Percent", 5]
		])
		expect(back.styles.numberFormat(back.styles.cellXfs[back.store.style(back.store.locate(0, 0))]?.numFmtId ?? 0)).toBe("0%")
		session.close()
	})
})

describe("defining a cell style", () => {
	it("makes a new style from a cell's format", async () => {
		const { session } = await openFixture(BOOK)

		changeOf(await session.command({ type: "cellStyle.define", sheet: 0, row: 1, col: 0, name: "Alert" }))

		const alert = (await list(session)).styles.find(style => style.name === "Alert")

		expect(alert).toMatchObject({ group: "custom", look: { italic: true, fill: 0xff0000 } })

		changeOf(await session.command({ type: "cellStyle.apply", sheet: 0, ranges: [range(0, 1)], name: "Alert" }))
		expect((await session.query("cell", { sheet: 0, row: 0, col: 1 })).fill).toMatchObject({ color: 0xff0000 })
		expect(stylesXml(await savedBytes(session))).toContain('<cellStyle name="Alert" xfId="2"/>')
		session.close()
	})

	it("redefines a style by example: its cells follow, a part of their own stays, and the source record is rewritten in place", async () => {
		const { session } = await openFixture(BOOK)

		// A2 is italic with a red fill: Mine (bold) becomes that.
		changeOf(await session.command({ type: "cellStyle.define", sheet: 0, row: 1, col: 0, name: "Mine" }))

		const saved = await savedBytes(session)
		const back = await reopened(saved)
		const c1 = back.styles.cellXfs[back.store.style(back.store.locate(0, 2))]
		const b2 = back.styles.cellXfs[back.store.style(back.store.locate(1, 1))]

		// C1 follows Mine whole; B2 had a fill of its own (the same red) and keeps it.
		expect(c1).toMatchObject({ xfId: 2, fontId: 2, fillId: 2 })
		expect(b2).toMatchObject({ xfId: 2, fontId: 2, fillId: 2 })
		expect(stylesXml(saved)).toContain('<cellStyle name="Mine" xfId="2"/>')
		expect(stylesXml(saved)).toContain('<cellStyles count="2">')

		changeOf(await session.undo())

		const undone = await reopened(await savedBytes(session))

		expect(undone.styles.cellXfs[undone.store.style(undone.store.locate(0, 2))]).toMatchObject({ xfId: 1, fontId: 1 })
		expect(undone.styles.cellStyles.find(style => style.name === "Mine")?.xfId).toBe(1)
		session.close()
	})

	it("refuses Normal and names a styles part cannot hold", async () => {
		const { session } = await openFixture(BOOK)

		expect(refusalOf(await session.command({ type: "cellStyle.define", sheet: 0, row: 0, col: 0, name: "Normal" }))).toBe("unsupported")
		expect(refusalOf(await session.command({ type: "cellStyle.define", sheet: 0, row: 0, col: 0, name: "  " }))).toBe("unsupported")
		session.close()
	})
})

// BOOK's styles with the named styles section replaced.
function withCellStyles(cellStyles: string): string {
	return BOOK.styles.replace(/<cellStyles .*<\/cellStyles>/, cellStyles)
}

describe("cell styles and the styles part", () => {
	it("writes a new cellStyles section before a new dxfs section", async () => {
		const { session } = await openFixture({ ...BOOK, styles: withCellStyles("") })

		changeOf(await session.command({ type: "cellStyle.apply", sheet: 0, ranges: [range(0, 0)], name: "Good" }))
		changeOf(
			await session.command({
				type: "conditionalFormat.add",
				sheet: 0,
				ranges: [range(0, 1)],
				rule: { kind: "cellIs", operator: "greaterThan", value1: "1", value2: "", format: { ...CF_NO_FORMAT, fill: 0xffc7ce } }
			})
		)

		const xml = stylesXml(await savedBytes(session))

		expect(xml).toMatch(/<\/cellXfs><cellStyles count="2">.*<\/cellStyles><dxfs count="1">.*<\/dxfs><\/styleSheet>$/)
		session.close()
	})

	it("rewrites a section whose records are wrapped or split, and keeps a style without a name", async () => {
		const MC = "http://schemas.openxmlformats.org/markup-compatibility/2006"
		const wrapped = withCellStyles(
			'<cellStyles count="3"><cellStyle name="Normal" xfId="0" builtinId="0"/>' +
				`<mc:AlternateContent xmlns:mc="${MC}"><mc:Fallback><cellStyle name="Wrapped" xfId="0"/></mc:Fallback></mc:AlternateContent>` +
				'<cellStyle xfId="0"/></cellStyles><cellStyles count="1"><cellStyle name="Mine" xfId="1"/></cellStyles>'
		)
		const { session } = await openFixture({ ...BOOK, styles: wrapped })

		changeOf(await session.command({ type: "cellStyle.define", sheet: 0, row: 1, col: 0, name: "Mine" }))

		const saved = await savedBytes(session)
		const xml = stylesXml(saved)

		expect(xml.match(/<cellStyles /g)).toHaveLength(1)
		expect(xml).toContain(
			'<cellStyles count="4"><cellStyle name="Normal" xfId="0" builtinId="0"/><cellStyle name="Wrapped" xfId="0"/><cellStyle name="" xfId="0"/><cellStyle name="Mine" xfId="2"/></cellStyles>'
		)

		const back = await reopened(saved)

		expect(back.styles.cellStyles.map(style => [style.name, style.xfId])).toEqual([
			["Normal", 0],
			["Wrapped", 0],
			["", 0],
			["Mine", 2]
		])
		session.close()
	})
})

describe("a built-in style the file holds", () => {
	it("is written as customized once redefined, and read back so", async () => {
		const { session } = await openFixture({
			...BOOK,
			styles: withCellStyles(
				'<cellStyles count="2"><cellStyle name="Normal" xfId="0" builtinId="0"/><cellStyle name="Good" xfId="1" builtinId="26"/></cellStyles>'
			)
		})

		changeOf(await session.command({ type: "cellStyle.define", sheet: 0, row: 1, col: 0, name: "Good" }))

		const saved = await savedBytes(session)

		expect(stylesXml(saved)).toContain('<cellStyle name="Good" xfId="2" builtinId="26" customBuiltin="1"/>')
		expect((await reopened(saved)).styles.cellStyles[1]).toMatchObject({ name: "Good", xfId: 2, builtinId: 26, customBuiltin: true })
		session.close()
	})
})

describe("a source style naming a missing record", () => {
	const BROKEN = withCellStyles(
		'<cellStyles count="4"><cellStyle name="Normal" xfId="0" builtinId="0"/><cellStyle name="Mine" xfId="1"/>' +
			'<cellStyle name="Lost" xfId="99"/><cellStyle name="Good" xfId="-3" builtinId="26"/></cellStyles>'
	)

	it("stays as the file had it while other styles are made", async () => {
		const { session } = await openFixture({ ...BOOK, styles: BROKEN })

		changeOf(await session.command({ type: "cellStyle.define", sheet: 0, row: 1, col: 0, name: "Fresh" }))

		const xml = stylesXml(await savedBytes(session))

		expect(xml).toContain(
			'<cellStyle name="Lost" xfId="99"/><cellStyle name="Good" xfId="-3" builtinId="26"/><cellStyle name="Fresh" xfId="2"/>'
		)
		session.close()
	})

	it("takes its built-in look when applied, and is refused when it has none", async () => {
		const { session } = await openFixture({ ...BOOK, styles: BROKEN })

		expect((await list(session)).styles.find(style => style.name === "Good")).toMatchObject({
			defined: false,
			look: { fill: 0xc6efce }
		})
		changeOf(await session.command({ type: "cellStyle.apply", sheet: 0, ranges: [range(0, 1)], name: "Good" }))
		expect((await session.query("cell", { sheet: 0, row: 0, col: 1 })).fill).toMatchObject({ color: 0xc6efce })
		expect(refusalOf(await session.command({ type: "cellStyle.apply", sheet: 0, ranges: [range(0, 1)], name: "Lost" }))).toBe(
			"unsupported"
		)

		const back = await reopened(await savedBytes(session))
		const good = back.styles.cellStyles.find(style => style.name === "Good")

		expect(good).toMatchObject({ xfId: 2, builtinId: 26 })
		expect(back.styles.cellXfs[back.store.style(back.store.locate(0, 1))]?.xfId).toBe(2)
		expect(back.styles.cellStyles.find(style => style.name === "Lost")?.xfId).toBe(99)
		session.close()
	})
})

describe("a cell style's parts", () => {
	it("writes a style made from a plain cell as including no part, and applies it the same after reopening", async () => {
		const { session } = await openFixture(BOOK)

		// B1 has Normal's format.
		changeOf(await session.command({ type: "cellStyle.define", sheet: 0, row: 0, col: 1, name: "Plain" }))

		const saved = await savedBytes(session)

		expect(stylesXml(saved)).toContain(
			'<xf numFmtId="0" fontId="0" fillId="0" borderId="0" applyNumberFormat="0" applyFont="0" applyFill="0" applyBorder="0" applyAlignment="0" applyProtection="0"/></cellStyleXfs>'
		)

		const back = await openFixture(saved)

		for (const opened of [session, back.session]) {
			changeOf(await opened.command({ type: "cellStyle.apply", sheet: 0, ranges: [range(1, 0)], name: "Plain" }))

			const detail = await opened.query("cell", { sheet: 0, row: 1, col: 0 })

			// A2 keeps its italic font and red fill.
			expect(detail.fill).toMatchObject({ pattern: "solid", color: 0xff0000 })
			expect((await list(opened, 1, 0)).current).toBe("Plain")
		}

		back.session.close()
		session.close()
	})

	it("applies every part of a style record without apply attributes, as Excel reads it", async () => {
		const styles = BOOK.styles
			.replace('<cellStyleXfs count="2">', '<cellStyleXfs count="3">')
			.replace("</cellStyleXfs>", '<xf numFmtId="0" fontId="1" fillId="0" borderId="0"/></cellStyleXfs>')
			.replace('<cellStyles count="2">', '<cellStyles count="3">')
			.replace("</cellStyles>", '<cellStyle name="Full" xfId="2"/></cellStyles>')
		const { session } = await openFixture({ ...BOOK, styles })

		changeOf(await session.command({ type: "cellStyle.apply", sheet: 0, ranges: [range(1, 0)], name: "Full" }))

		const detail = await session.query("cell", { sheet: 0, row: 1, col: 0 })

		// A2's red fill goes: Full includes its (empty) fill too.
		expect(detail.fill?.pattern).toBe("none")

		const back = await reopened(await savedBytes(session))

		expect(back.styles.cellXfs[back.store.style(back.store.locate(1, 0))]).toMatchObject({ xfId: 2, fontId: 1, fillId: 0 })
		session.close()
	})
})

describe("redefining a cell style", () => {
	it("updates whole columns and rows formatted with it", async () => {
		const { session } = await openFixture({
			...BOOK,
			sheets: [
				{
					name: "Data",
					body:
						'<cols><col min="4" max="4" width="9" style="3"/></cols>' +
						'<sheetData><row r="1"><c r="C1" s="3"><v>3</v></c></row><row r="2"><c r="A2" s="2"><v>4</v></c></row>' +
						'<row r="3" s="3" customFormat="1"><c r="A3" s="1"><v>1</v></c></row></sheetData>'
				}
			]
		})

		changeOf(await session.command({ type: "cellStyle.define", sheet: 0, row: 1, col: 0, name: "Mine" }))

		// An empty cell of the column and of the row show the new Mine; A3, of another style, stays.
		for (const [row, col] of [
			[9, 3],
			[2, 6]
		] as const) {
			expect((await list(session, row, col)).current).toBe("Mine")
			expect((await session.query("cell", { sheet: 0, row, col })).fill).toMatchObject({ color: 0xff0000 })
		}

		expect((await session.query("cell", { sheet: 0, row: 2, col: 0 })).numFmt).toBe("m/d/yyyy")
		expect((await list(session, 2, 0)).current).toBe("Normal")

		const back = await reopened(await savedBytes(session))

		expect(back.styles.cellStyles.find(style => style.name === "Mine")?.xfId).toBe(2)
		session.close()
	})

	it("is refused, with nothing changed, when a sheet holding cells of the style is protected", async () => {
		const { session } = await openFixture({
			...BOOK,
			sheets: [
				BOOK.sheets[0] ?? { name: "Data" },
				{ name: "Locked", body: '<sheetData><row r="1"><c r="A1" s="3"><v>1</v></c></row></sheetData><sheetProtection sheet="1"/>' }
			]
		})

		expect(refusalOf(await session.command({ type: "cellStyle.define", sheet: 0, row: 1, col: 0, name: "Mine" }))).toBe(
			"protectedSheet"
		)
		expect((await list(session, 0, 2)).current).toBe("Mine")

		const saved = await savedBytes(session)
		const back = await reopened(saved)
		const xml = stylesXml(saved)

		expect(back.styles.cellXfs[back.store.style(back.store.locate(0, 2))]).toMatchObject({ xfId: 1, fontId: 1 })

		expect(xml).toContain('<cellStyle name="Mine" xfId="1"/>')
		expect(xml).toContain('<cellStyleXfs count="2">')
		session.close()
	})
})
