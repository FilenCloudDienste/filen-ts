import { describe, expect, it } from "vitest"
import { AxisFlag, CellFlag, type SheetAxisLayout, type SheetLayout } from "../core/sheet/protocol"
import type { SheetSession } from "../core/sheet/session"
import type { XlsxDocument } from "../core/xlsx/edit/document"
import { blankLocked } from "../react/sheet/blankLock"
import { VML_HEAD, commentsPart, noteShape, openAnnotated, settle } from "./sheetNotesFixtures"
import { SML, changeOf, firstTile, openFixture, tileEntry } from "./sheetSessionFixtures"
import { TYPES, relationship } from "./xlsxRefsFixtures"

type Entry = readonly [index: number, flags: number, count?: number]

const axis = (entries: readonly Entry[] = []): SheetAxisLayout => ({
	defaultSize: 20,
	indices: Uint32Array.from(entries, entry => entry[0]),
	sizes: Float32Array.from(entries, () => 20),
	styles: Uint32Array.from(entries, () => 0),
	flags: Uint16Array.from(entries, entry => entry[1]),
	counts: Uint32Array.from(entries, entry => entry[2] ?? 1)
})
const layout = (
	rows: readonly Entry[],
	cols: readonly Entry[],
	protection: SheetLayout["protection"] = { hasPassword: false, allows: new Set() }
): Pick<SheetLayout, "rows" | "cols" | "protection"> => ({ rows: axis(rows), cols: axis(cols), protection })

const LOCKED = AxisFlag.STYLED
const UNLOCKED = AxisFlag.STYLED | AxisFlag.UNLOCKED
const DEFAULT_UNLOCKED: SheetLayout["protection"] = { hasPassword: false, allows: new Set(), defaultUnlocked: true }

describe("the lock of a cell without a tile entry", () => {
	it("locks nothing on a sheet that is not protected", () => {
		expect(blankLocked(layout([], [], null), 0, 0)).toBe(false)
	})

	it("is the default format's where neither the row nor the column has a format", () => {
		expect(blankLocked(layout([[0, AxisFlag.CUSTOM]], [[0, AxisFlag.HIDDEN]]), 0, 0)).toBe(true)
		expect(blankLocked(layout([[0, AxisFlag.CUSTOM]], [[0, AxisFlag.HIDDEN]], DEFAULT_UNLOCKED), 0, 0)).toBe(false)
	})

	it("is the column's, all along a run of them", () => {
		const one = layout([], [[1, UNLOCKED, 3]])

		expect([0, 1, 2, 3, 4].map(col => blankLocked(one, 9, col))).toEqual([true, false, false, false, true])
		expect(blankLocked(layout([], [[1, LOCKED]], DEFAULT_UNLOCKED), 9, 1)).toBe(true)
	})

	it("is the row's before the column's, whichever of them locks", () => {
		expect(blankLocked(layout([[4, UNLOCKED]], [[1, LOCKED]]), 4, 1)).toBe(false)
		expect(blankLocked(layout([[4, LOCKED]], [[1, UNLOCKED]], DEFAULT_UNLOCKED), 4, 1)).toBe(true)
		expect(blankLocked(layout([[4, AxisFlag.CUSTOM]], [[1, UNLOCKED]]), 4, 1)).toBe(false)
	})

	it("is the session's for every blank cell", async () => {
		let seed = 11
		const random = (below: number): number => {
			seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0

			return (seed >>> 8) % below
		}
		const xf = (unlocked: boolean): string =>
			`<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"${unlocked ? ' applyProtection="1"><protection locked="0"/></xf>' : "/>"}`
		const seen = { locked: 0, unlocked: 0 }

		for (let round = 0; round < 24; round++) {
			// Format 0 is locked or not; 1 is locked, 2 unlocked.
			const styles =
				'<fonts count="1"><font><sz val="11"/><name val="Calibri"/></font></fonts>' +
				'<fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills>' +
				'<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>' +
				'<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>' +
				`<cellXfs count="3">${xf(round % 2 === 1)}${xf(false).replace('numFmtId="0"', 'numFmtId="14"')}${xf(true)}</cellXfs>`
			const style = (): string => String(random(3))
			const rows = Array.from({ length: 6 }, (_, r) =>
				random(3) === 0 ? "" : `<row r="${String(r + 1)}"${random(2) === 0 ? ` s="${style()}" customFormat="1"` : ""}/>`
			)
			const split = 1 + random(3)
			const cols =
				`<cols><col min="1" max="${String(split)}" width="9" style="${style()}"/>` +
				`<col min="${String(split + 1)}" max="4" width="9" style="${style()}"/></cols>`
			const { session, info } = await openFixture({
				sheets: [{ name: "One", body: `${cols}<sheetData>${rows.join("")}</sheetData><sheetProtection sheet="1"/>` }],
				styles
			})
			const sheet = info.sheets[0]!.id
			const sent = await session.layout(sheet)
			const document = (session as unknown as SheetSession<XlsxDocument>).document

			for (let row = 0; row < 7; row++) {
				for (let col = 0; col < 5; col++) {
					const locked = document.locked(sheet, row, col)

					expect(blankLocked(sent, row, col), JSON.stringify({ round, row, col })).toBe(locked)
					seen[locked ? "locked" : "unlocked"]++
				}
			}

			session.close()
		}

		expect(seen.locked).toBeGreaterThan(200)
		expect(seen.unlocked).toBeGreaterThan(200)
	})
})

describe("the lock of a blank cell a feature gives a tile entry", () => {
	const xf = '<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"'
	// Column B unlocked, the default format locked. Over blank cells of columns A and B: a conditional format (rows 3
	// and 4), links (row 6), notes (row 8) and a banded table (rows 11 to 13, its header in row 10).
	const decorated = {
		sheets: [
			{
				name: "One",
				body:
					'<cols><col min="2" max="2" width="9" style="1"/></cols>' +
					'<sheetData><row r="10"><c r="A10" t="inlineStr"><is><t>a</t></is></c><c r="B10" t="inlineStr"><is><t>b</t></is></c></row></sheetData>' +
					'<sheetProtection sheet="1"/>' +
					'<conditionalFormatting sqref="A3:B4"><cfRule type="containsBlanks" dxfId="0" priority="1"><formula>LEN(TRIM(A3))=0</formula></cfRule></conditionalFormatting>' +
					'<hyperlinks><hyperlink ref="A6" location="A1"/><hyperlink ref="B6" location="A1"/></hyperlinks>' +
					'<legacyDrawing r:id="rId2"/><tableParts count="1"><tablePart r:id="rId3"/></tableParts>',
				rels:
					relationship("rId1", "comments", "../comments1.xml") +
					relationship("rId2", "vmlDrawing", "../drawings/vmlDrawing1.vml") +
					relationship("rId3", "table", "../tables/table1.xml")
			}
		],
		styles:
			'<fonts count="1"><font><sz val="11"/><name val="Calibri"/></font></fonts>' +
			'<fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills>' +
			'<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>' +
			'<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>' +
			`<cellXfs count="2">${xf}/>${xf} applyProtection="1"><protection locked="0"/></xf></cellXfs>` +
			'<dxfs count="1"><dxf><fill><patternFill><bgColor rgb="FFFFFF00"/></patternFill></fill></dxf></dxfs>',
		parts: {
			"xl/comments1.xml": {
				text: commentsPart(
					["Ann"],
					[
						{ ref: "A8", author: 0, text: "one" },
						{ ref: "B8", author: 0, text: "two" }
					]
				),
				type: TYPES.comments
			},
			"xl/drawings/vmlDrawing1.vml": { text: `${VML_HEAD}${noteShape(1025, 7, 0)}${noteShape(1026, 7, 1)}</xml>`, type: TYPES.vml },
			"xl/tables/table1.xml": {
				text:
					`<table xmlns="${SML}" id="1" name="T" displayName="T" ref="A10:B13"><autoFilter ref="A10:B13"/>` +
					'<tableColumns count="2"><tableColumn id="1" name="a"/><tableColumn id="2" name="b"/></tableColumns>' +
					'<tableStyleInfo name="TableStyleMedium2" showFirstColumn="0" showLastColumn="0" showRowStripes="1" showColumnStripes="0"/></table>',
				type: TYPES.table
			}
		}
	}

	it("is in the entry while the sheet is protected", async () => {
		const { session, sheets } = await openAnnotated(decorated)
		const sheet = sheets[0]!

		await settle()

		const locks = async (): Promise<Record<string, readonly (boolean | null)[]>> => {
			const tile = await firstTile(session, sheet)
			const lock = (row: number, col: number): boolean | null => {
				const entry = tileEntry(tile, row, col)

				return entry === null ? null : (entry.flags & CellFlag.LOCKED) !== 0
			}

			return Object.fromEntries(
				Object.entries({ conditional: 2, link: 5, note: 7, table: 10 }).map(([name, row]) => [name, [lock(row, 0), lock(row, 1)]])
			)
		}
		const all = (lock: readonly boolean[]): Record<string, readonly boolean[]> => ({
			conditional: lock,
			link: lock,
			note: lock,
			table: lock
		})

		expect(await locks()).toEqual(all([true, false]))
		changeOf(await session.command({ type: "sheet.unprotect", sheet }))
		expect(await locks()).toEqual(all([false, false]))
		session.close()
	})
})
