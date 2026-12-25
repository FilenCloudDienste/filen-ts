import { describe, expect, it } from "vitest"
import type { SheetFormatPatch, SheetSessionApi } from "../core/sheet/index"
import type { XlsxStyleTable, XlsxXf } from "../core/xlsx/model/types"
import type { SheetStore } from "../core/xlsx/model/store"
import { cells, changeOf, openFixture, refusalOf, savedBytes } from "./sheetSessionFixtures"
import { buildFixture, openWorkbook, parts, SML } from "./xlsxWriteFixtures"

// Formats edited in workbooks whose styles.xml leaves records out: no cell style records, references to records it
// does not hold, number format ids twice or without a code. Each save holds only references that resolve.

const FONTS = '<fonts count="1"><font><sz val="11"/><name val="Calibri"/></font></fonts>'
const FILLS = '<fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills>'
const BORDERS = '<borders count="1"><border/></borders>'
const STYLE_XFS = '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>'
const PLAIN = '<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>'

function xfs(...records: string[]): string {
	return `<cellXfs count="${String(records.length)}">${records.join("")}</cellXfs>`
}

const at = (row: number, col: number) => ({ startRow: row, startCol: col, endRow: row, endCol: col })
const A1 = at(0, 0)
const B1 = at(0, 1)

// A1 with cell format 1 (where the part has any), B1 without one.
async function open(styles: string): Promise<SheetSessionApi> {
	const style = styles.includes("<cellXfs") ? ' s="1"' : ""
	const { session } = await openFixture({
		sheets: [{ name: "One", body: `<sheetData><row r="1"><c r="A1"${style}><v>1</v></c><c r="B1"><v>1</v></c></row></sheetData>` }],
		styles
	})

	return session
}

type Edit = (session: SheetSessionApi) => Promise<unknown>

const format =
	(patch: SheetFormatPatch, range = A1): Edit =>
	async session =>
		changeOf(await session.command({ type: "format.apply", sheet: 0, ranges: [range], patch }))
const typed =
	(input: string): Edit =>
	async session =>
		changeOf(await session.command({ type: "cells.set", sheet: 0, cells: cells([[0, 0, input]]) }))

const BOLD = format({ bold: true })
const EDITS: readonly (readonly [string, Edit])[] = [
	["bold", BOLD],
	["a fill", format({ fill: 0xff0000 })],
	["a number format", format({ numFmt: "0.0000" })],
	["an alignment", format({ align: "center" })],
	["a typed percentage", typed("50%")],
	["a typed apostrophe", typed("'5")],
	[
		"a border",
		async session =>
			changeOf(
				await session.command({
					type: "format.borders",
					sheet: 0,
					ranges: [A1],
					edges: { top: { style: "thin", color: 0 } }
				})
			)
	],
	["a cell style", async session => changeOf(await session.command({ type: "cellStyle.apply", sheet: 0, ranges: [A1], name: "Good" }))]
]

interface Reopened {
	readonly xml: string
	readonly styles: XlsxStyleTable
	readonly xf: (row: number, col: number) => XlsxXf
}

async function reopened(session: SheetSessionApi): Promise<Reopened> {
	const bytes = await savedBytes(session)
	const workbook = await openWorkbook(bytes)
	const store = (await workbook.load(0)).store as SheetStore

	return {
		xml: parts(bytes)["xl/styles.xml"] ?? "",
		styles: workbook.styles,
		xf: (row, col) => workbook.styles.cellXfs[store.style(store.locate(row, col))]!
	}
}

function expectResolved(styles: XlsxStyleTable, xf: XlsxXf): void {
	expect(styles.fonts[xf.fontId]).toBeDefined()
	expect(styles.fills[xf.fillId]).toBeDefined()
	expect(styles.borders[xf.borderId]).toBeDefined()
	expect(styles.cellStyleXfs[xf.xfId]).toBeDefined()
	expect(xf.numFmtId < 164 || styles.numFmts.has(xf.numFmtId)).toBe(true)
}

describe("a styles part without cell style records", () => {
	const cases: readonly (readonly [string, string])[] = [
		["none", FONTS + FILLS + BORDERS + xfs(PLAIN, PLAIN)],
		["none, formats naming none", FONTS + FILLS + BORDERS + xfs("<xf/>", "<xf/>")],
		["a self-closing container", `${FONTS + FILLS + BORDERS}<cellStyleXfs count="0"/>${xfs(PLAIN, PLAIN)}`],
		["an empty container", `${FONTS + FILLS + BORDERS}<cellStyleXfs count="0"></cellStyleXfs>${xfs(PLAIN, PLAIN)}`],
		["a format naming a record past it", FONTS + FILLS + BORDERS + xfs(PLAIN, PLAIN.replace('xfId="0"', 'xfId="7"'))],
		["no cell formats either", FONTS + FILLS + BORDERS],
		["nothing at all", ""]
	]

	for (const [name, styles] of cases)
		for (const [edited, edit] of EDITS)
			it(`gets one before its cell formats: ${name}, ${edited}`, async () => {
				const session = await open(styles)

				await edit(session)

				const { xml, styles: written, xf } = await reopened(session)

				if (edited !== "a cell style") expect(xml.match(/<cellStyleXfs count="1"><xf /g)).toHaveLength(1)

				expect(xml.match(/<cellStyleXfs/g)).toHaveLength(1)
				expect(xml.indexOf("<cellStyleXfs")).toBeLessThan(xml.indexOf("<cellXfs"))
				expectResolved(written, xf(0, 0))
				session.close()
			})

	it("keeps the part as it was while no cell format is added", async () => {
		const session = await open(FONTS + FILLS + BORDERS + xfs(PLAIN, PLAIN))

		await typed("5")(session)
		expect((await reopened(session)).xml).not.toContain("cellStyleXfs")
		await BOLD(session)
		changeOf(await session.undo())
		expect((await reopened(session)).xml).not.toContain("cellStyleXfs")
		session.close()
	})
})

describe("a cell format naming records the part lacks", () => {
	const missing: readonly (readonly [string, string])[] = [
		["number format", PLAIN.replace('numFmtId="0"', 'numFmtId="170"')],
		["font", PLAIN.replace('fontId="0"', 'fontId="1"')],
		["fill", PLAIN.replace('fillId="0"', 'fillId="2"')],
		["border", PLAIN.replace('borderId="0"', 'borderId="1"')],
		["cell style", PLAIN.replace('xfId="0"', 'xfId="7"')]
	]

	for (const [name, record] of missing)
		for (const [edited, edit] of EDITS)
			it(`makes formats of records it holds: ${name}, ${edited}`, async () => {
				const session = await open(FONTS + FILLS + BORDERS + STYLE_XFS + xfs(PLAIN, record))

				await edit(session)

				const { xml, styles, xf } = await reopened(session)

				expect(xml).toContain(record)
				expectResolved(styles, xf(0, 0))
				// The cell showed as General, so it takes the entry's format.
				if (edited === "a typed percentage") expect(xf(0, 0).numFmtId).toBe(9)

				session.close()
			})

	it("keeps showing none of a record another cell's edit adds", async () => {
		const record = '<xf numFmtId="164" fontId="1" fillId="2" borderId="1" xfId="0"/>'
		const session = await open(FONTS + FILLS + BORDERS + STYLE_XFS + xfs(PLAIN, record))

		await format({ bold: true, fill: 0xff0000, numFmt: "0.0000" }, B1)(session)
		changeOf(await session.command({ type: "format.borders", sheet: 0, ranges: [B1], edges: { top: { style: "thin", color: 0 } } }))
		// A1 as it was in the file, then formatted itself.
		for (const edit of [undefined, format({ align: "center" })]) {
			await edit?.(session)

			const { xml, styles, xf } = await reopened(session)
			const a1 = xf(0, 0)
			const b1 = xf(0, 1)

			expect(xml).toContain(record)
			expect(styles.fonts[b1.fontId]?.bold).toBe(true)
			expect(styles.fills[b1.fillId]).toMatchObject({ pattern: "solid" })
			expect(styles.borders[b1.borderId]?.top?.style).toBe("thin")
			expect(styles.numFmts.get(b1.numFmtId)).toBe("0.0000")
			expect(styles.fonts[a1.fontId]?.bold).toBeUndefined()
			expect(styles.fills[a1.fillId] ?? { pattern: "none" }).toMatchObject({ pattern: "none" })
			expect(styles.borders[a1.borderId]?.top?.style).toBeUndefined()
			expect(styles.numFmts.get(a1.numFmtId)).toBeUndefined()

			if (edit !== undefined) expectResolved(styles, a1)
		}

		session.close()
	})
})

describe("rich text in a cell format naming a font the part lacks", () => {
	const RUNS =
		'<r><rPr><b/><sz val="20"/><color rgb="FFFF0000"/><rFont val="Arial"/></rPr><t xml:space="preserve">big red</t></r>' +
		'<r><t xml:space="preserve"> rest</t></r>'

	for (const [edited, patch, bold] of [
		["a fill", { fill: 0xffff00 }, true],
		["an alignment", { align: "center" }, true],
		["the font's own italic", { italic: true }, true],
		["the font's own bold", { bold: false }, false]
	] as const)
		it(`keeps the fonts of its runs but for what is given: ${edited}`, async () => {
			const { session } = await openFixture({
				sheets: [{ name: "One", body: '<sheetData><row r="1"><c r="A1" s="1" t="s"><v>0</v></c></row></sheetData>' }],
				sharedStrings: `<sst xmlns="${SML}" count="1" uniqueCount="1"><si>${RUNS}</si></sst>`,
				styles: FONTS + FILLS + BORDERS + STYLE_XFS + xfs(PLAIN, PLAIN.replace('fontId="0"', 'fontId="1"'))
			})

			await format(patch)(session)

			const workbook = await openWorkbook(await savedBytes(session))
			const store = (await workbook.load(0)).store as SheetStore
			const runs = workbook.sharedStrings.runs(store.value(store.locate(0, 0)))

			expect(runs?.map(run => run.text)).toEqual(["big red", " rest"])
			expect(runs?.[0]?.font).toMatchObject({ name: "Arial", size: 20, color: { argb: 0xffff0000 } })
			expect(runs?.[0]?.font?.bold ?? false).toBe(bold)
			expect(runs?.[0]?.font?.italic ?? false).toBe("italic" in patch)
			session.close()
		})
})

describe("a number format list with faults", () => {
	const TAIL = FONTS + FILLS + BORDERS + STYLE_XFS + xfs(PLAIN, PLAIN)

	it("counts every record it holds, a repeated id's too", async () => {
		const code = '<numFmt numFmtId="164" formatCode="0.000"/>'
		const session = await open(`<numFmts count="2">${code}${code}</numFmts>${TAIL}`)

		await format({ numFmt: "0.0000" })(session)

		const { xml, styles, xf } = await reopened(session)

		expect(xml).toContain(`<numFmts count="3">${code}${code}<numFmt numFmtId="165" formatCode="0.0000"/></numFmts>`)
		expect(styles.numFmts.get(xf(0, 0).numFmtId)).toBe("0.0000")
		session.close()
	})

	it("saves beside a repeated id's other code and a record without one", async () => {
		const records = '<numFmt numFmtId="164" formatCode="0.000"/><numFmt numFmtId="164" formatCode="0.00000"/><numFmt numFmtId="165"/>'
		const session = await open(`<numFmts count="3">${records}</numFmts>${TAIL}`)

		await BOLD(session)
		expect((await reopened(session)).xml).toContain(`<numFmts count="3">${records}</numFmts>`)
		await format({ numFmt: "0.0000" })(session)

		const { xml, styles } = await reopened(session)

		expect(xml).toContain(`<numFmts count="4">${records}<numFmt numFmtId="166" formatCode="0.0000"/></numFmts>`)
		expect(styles.numFmts.get(164)).toBe("0.000")
		session.close()
	})

	it("keeps a format whose id a record without a code repeats", async () => {
		const records = '<numFmt numFmtId="164"/><numFmt numFmtId="164" formatCode="0.000"/>'
		const session = await open(
			`<numFmts count="2">${records}</numFmts>${FONTS + FILLS + BORDERS + STYLE_XFS}${xfs(PLAIN, PLAIN.replace('numFmtId="0"', 'numFmtId="164"'))}`
		)

		await BOLD(session)

		const { styles, xf } = await reopened(session)

		expect(styles.numFmts.get(xf(0, 0).numFmtId)).toBe("0.000")
		session.close()
	})

	it("gives a new format no id of a record without a code, nor one only a cell format names", async () => {
		const { styles } = await openWorkbook(
			buildFixture({
				sheets: [{ name: "One" }],
				styles:
					'<numFmts count="2"><numFmt numFmtId="164"/><numFmt numFmtId="166" formatCode="0.000"/></numFmts>' +
					FONTS +
					FILLS +
					BORDERS +
					STYLE_XFS +
					xfs(PLAIN, PLAIN.replace('numFmtId="0"', 'numFmtId="167"'))
			})
		)

		expect(styles.numFmtId("0.0000")).toBe(168)
	})

	it("gives a first format no id of a record without a code", async () => {
		const { styles } = await openWorkbook(
			buildFixture({ sheets: [{ name: "One" }], styles: `<numFmts count="1"><numFmt numFmtId="164"/></numFmts>${TAIL}` })
		)

		expect(styles.numFmtId("0.0000")).toBe(165)
	})
})

describe("named cell styles whose records the part lacks", () => {
	const NORMAL = '<cellStyle name="Normal" xfId="0" builtinId="0"/>'
	const GOOD = 0xc6efce
	const styled = (named: string, xfId?: number): string =>
		FONTS +
		FILLS +
		BORDERS +
		xfs(PLAIN, xfId === undefined ? PLAIN : PLAIN.replace('xfId="0"', `xfId="${String(xfId)}"`)) +
		`<cellStyles>${NORMAL}${named}</cellStyles>`
	const good = (xfId: number): string => `<cellStyle name="Good" xfId="${String(xfId)}" builtinId="26"/>`
	const percent = (xfId: number): string => `<cellStyle name="Percent" xfId="${String(xfId)}" builtinId="5"/>`
	const apply = async (session: SheetSessionApi, name: string, range: typeof A1): Promise<unknown> =>
		changeOf(await session.command({ type: "cellStyle.apply", sheet: 0, ranges: [range], name }))
	const list = (session: SheetSessionApi, col: number) => session.query("cellStyle.list", { sheet: 0, row: 0, col })
	const cell = (session: SheetSessionApi, col: number) => session.query("cell", { sheet: 0, row: 0, col })

	for (const xfId of [1, 3])
		it(`keeps the cells of a style on it once it has its record: ${String(xfId)}`, async () => {
			const session = await open(styled(good(xfId), xfId))

			await apply(session, "Good", B1)

			const { session: again } = await openFixture(await savedBytes(session))

			for (const opened of [session, again]) {
				for (const col of [0, 1]) expect((await list(opened, col)).current).toBe("Good")

				expect((await cell(opened, 1)).fill).toMatchObject({ color: GOOD })
				expect((await cell(opened, 0)).fill?.pattern).toBe("none")
				// Redefined, it reaches both.
				await format({ align: "center" }, B1)(opened)
				changeOf(await opened.command({ type: "cellStyle.define", sheet: 0, row: 0, col: 1, name: "Good" }))
				expect((await list(opened, 0)).current).toBe("Good")
				expect((await reopened(opened)).xf(0, 0).alignment?.horizontal).toBe("center")
			}

			again.close()
			session.close()
		})

	for (const named of [undefined, 1])
		it(`gives an added style no record another names${named === undefined ? "" : ", one a cell format names too"}`, async () => {
			const session = await open(styled(percent(1), named))

			await apply(session, "Good", A1)

			// Percent keeps its own look, in the session and in the saved file.
			const { session: again } = await openFixture(await savedBytes(session))

			for (const opened of [session, again]) {
				await apply(opened, "Percent", B1)
				expect((await list(opened, 0)).current).toBe("Good")
				expect((await list(opened, 1)).current).toBe("Percent")
				expect((await cell(opened, 1)).fill?.pattern).toBe("none")

				const { styles, xf } = await reopened(opened)

				expect(xf(0, 1).numFmtId).toBe(9)
				expect(styles.fills[xf(0, 0).fillId]).toMatchObject({ fg: { argb: 0xffc6efce } })
			}

			again.close()
			session.close()
		})

	it("does not fill the part up to an index far past its records", async () => {
		const session = await open(styled(good(60_000), 60_000))

		await apply(session, "Good", B1)

		const { styles, xf } = await reopened(session)

		expect(styles.cellStyleXfs).toHaveLength(2)
		expect(styles.fills[xf(0, 1).fillId]).toMatchObject({ fg: { argb: 0xffc6efce } })
		session.close()
	})

	it("still has none to apply for a style of its own whose index was filled", async () => {
		const session = await open(styled('<cellStyle name="Lost" xfId="1"/>'))

		await apply(session, "Good", A1)

		const { styles, unlisted } = await list(session, 0)

		expect(styles.some(style => style.name === "Lost")).toBe(false)
		expect(unlisted).toContain("Lost")
		expect(refusalOf(await session.command({ type: "cellStyle.apply", sheet: 0, ranges: [B1], name: "Lost" }))).toBe("unsupported")
		session.close()
	})
})
