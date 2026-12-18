import { unzipSync } from "fflate"
import { describe, expect, it } from "vitest"
import { CellFlag, type SheetRenderStyle } from "../core/sheet/protocol"
import { decodeUtf8 } from "../core/xml/index"
import { inThreadSheetHost } from "../dom/sheet/host"
import { IMMEDIATE, buildFixture, savedBytes, tileEntry } from "./sheetSessionFixtures"
import { STYLES } from "./xlsxWriteFixtures"

// The Format Cells dialog's Protection and Fill settings: a cell's protection format reads whether or not the sheet
// is protected (so input cells can be unlocked before protecting), and a patterned fill saves as one (§18.8.32).

const A1 = { startRow: 0, startCol: 0, endRow: 0, endCol: 0 }

const FIXTURE = buildFixture({
	sheets: [
		{
			name: "One",
			body: '<sheetData><row r="1"><c r="A1"><f>1+1</f><v>2</v></c><c r="B1"><v>5</v></c></row></sheetData>'
		}
	],
	styles: STYLES
})

async function open(bytes: Uint8Array) {
	const result = await inThreadSheetHost().open(bytes, { kind: "xlsx", slicing: IMMEDIATE }, () => undefined)

	if (result.kind !== "opened") throw new Error(result.kind)

	return { session: result.session, sheet: result.info.activeSheet, styles: result.info.styles }
}

type Opened = Awaited<ReturnType<typeof open>>

// The render style the grid draws a cell with.
async function renderStyleAt({ session, sheet, styles: initial }: Opened, row: number, col: number): Promise<SheetRenderStyle | undefined> {
	const styles: SheetRenderStyle[] = []
	const add = (append: { from: number; styles: readonly SheetRenderStyle[] } | undefined): void => {
		append?.styles.forEach((style, k) => {
			styles[append.from + k] = style
		})
	}

	add(initial)

	const fetched = await session.tiles(sheet, Uint32Array.of(0, 0))

	add(fetched.styles)

	const entry = fetched.tiles[0] === undefined ? null : tileEntry(fetched.tiles[0], row, col)

	return entry === null ? undefined : styles[entry.style]
}

describe("Format Cells protection", () => {
	it("reads a cell as locked with its formula shown by default, on an unprotected sheet", async () => {
		const { session, sheet } = await open(FIXTURE.slice())
		const detail = await session.query("cell", { sheet, row: 0, col: 0 })

		expect(detail.locked).toBe(true)
		expect(detail.formulaHidden).toBe(false)
		session.close()
	})

	it("unlocks a cell and hides a formula, keeps both on save, and protection then honours them", async () => {
		const first = await open(FIXTURE.slice())
		const applied = await first.session.command({
			type: "format.apply",
			sheet: first.sheet,
			ranges: [A1],
			patch: { locked: false, formulaHidden: true }
		})

		expect(applied.ok).toBe(true)

		const detail = await first.session.query("cell", { sheet: first.sheet, row: 0, col: 0 })

		expect([detail.locked, detail.formulaHidden]).toEqual([false, true])
		// B1 keeps its own.
		expect((await first.session.query("cell", { sheet: first.sheet, row: 0, col: 1 })).locked).toBe(true)

		const saved = await savedBytes(first.session)

		first.session.close()

		const styles = decodeUtf8(unzipSync(saved)["xl/styles.xml"] ?? new Uint8Array())

		expect(styles).toMatch(/<protection locked="0" hidden="1"\/>/)

		const second = await open(saved)
		const reopened = await second.session.query("cell", { sheet: second.sheet, row: 0, col: 0 })

		expect([reopened.locked, reopened.formulaHidden]).toEqual([false, true])
		expect(reopened.flags & CellFlag.LOCKED).toBe(0)
		second.session.close()
	})
})

describe("Format Cells patterned fill", () => {
	it("saves the pattern with its colour over its background, the pattern taking the place of a solid fill", async () => {
		const { session, sheet } = await open(FIXTURE.slice())
		const applied = await session.command({
			type: "format.apply",
			sheet,
			ranges: [A1],
			patch: { fill: 0x0000ff, pattern: { type: "darkGrid", color: 0xff0000, background: 0x00ff00 } }
		})

		expect(applied.ok).toBe(true)

		const styles = decodeUtf8(unzipSync(await savedBytes(session))["xl/styles.xml"] ?? new Uint8Array())

		expect(styles).toMatch(/<patternFill patternType="darkGrid"><fgColor rgb="FFFF0000"\/><bgColor rgb="FF00FF00"\/><\/patternFill>/)
		expect(styles).not.toContain("FF0000FF")
		session.close()
	})

	it("writes an automatic pattern colour and the system background as indexed 64, and reads both back as automatic", async () => {
		const first = await open(FIXTURE.slice())
		const applied = await first.session.command({
			type: "format.apply",
			sheet: first.sheet,
			ranges: [A1],
			patch: { pattern: { type: "lightUp", color: null, background: null } }
		})

		expect(applied.ok).toBe(true)

		const saved = await savedBytes(first.session)

		first.session.close()

		const styles = decodeUtf8(unzipSync(saved)["xl/styles.xml"] ?? new Uint8Array())

		expect(styles).toMatch(/<patternFill patternType="lightUp"><fgColor indexed="64"\/><bgColor indexed="64"\/><\/patternFill>/)

		const second = await open(saved)

		expect((await second.session.query("cell", { sheet: second.sheet, row: 0, col: 0 })).fill).toEqual({
			pattern: "lightUp",
			color: null,
			background: null
		})
		expect((await second.session.query("cell", { sheet: second.sheet, row: 0, col: 1 })).fill?.pattern).toBe("none")
		// Indexed 64 as a pattern's background is the system background, so the pattern does not draw over black.
		expect((await renderStyleAt(second, 0, 0))?.pattern).toEqual({ type: "lightUp", color: 0, background: 0xffffff })
		second.session.close()
	})

	it("reads a theme colour as a reference, its tint kept", async () => {
		const { session, sheet } = await open(FIXTURE.slice())

		await session.command({
			type: "format.apply",
			sheet,
			ranges: [A1],
			patch: { pattern: { type: "darkGrid", color: 0xff0000, background: { theme: 4, tint: 0.4 } } }
		})

		expect((await session.query("cell", { sheet, row: 0, col: 0 })).fill).toEqual({
			pattern: "darkGrid",
			color: 0xff0000,
			background: { theme: 4, tint: 0.4 }
		})

		await session.command({ type: "format.apply", sheet, ranges: [A1], patch: { fill: { theme: 5 } } })

		expect((await session.query("cell", { sheet, row: 0, col: 0 })).fill).toEqual({
			pattern: "solid",
			color: { theme: 5 },
			background: null
		})
		session.close()
	})
})
