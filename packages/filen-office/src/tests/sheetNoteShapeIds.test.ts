import { describe, expect, it } from "vitest"
import { addNoteShapes, idBlocks, newVml, readVml, vmlBlockCount } from "../core/xlsx/comments/vml"
import { decodeUtf8, encodeUtf8, parseXml } from "../core/xml/index"
import { savedBytes } from "./sheetSessionFixtures"
import { NOTES, VML_HEAD, changeOf, commentsPart, entries, noteShape, openAnnotated, settle } from "./sheetNotesFixtures"
import { TYPES, relationship } from "./xlsxRefsFixtures"

// Excel's markup for note shapes in workbooks with threaded comments: the id in o:spid, id itself "_x005f_x0000_s-1".
function excelShape(n: number, spid: number, row: number, col: number): string {
	return noteShape(spid, row, col).replace(
		`id="_x0000_s${String(spid)}"`,
		`id="_x005f_x0000_s${String(n)}" o:spid="_x0000_s${String(spid)}"`
	)
}

const VML = NOTES.parts?.["xl/drawings/vmlDrawing1.vml"]

if (VML === undefined) throw new Error("fixture without a drawing")

const EXCEL_IDS = {
	...NOTES,
	parts: {
		...NOTES.parts,
		"xl/drawings/vmlDrawing1.vml": { ...VML, text: `${VML_HEAD}${excelShape(-1, 1025, 1, 1)}${excelShape(0, 1026, 4, 3)}</xml>` }
	}
}

function shapeIds(vml: string): string[] {
	return [...vml.matchAll(/(?:\sid|o:spid)="(_x0000_s\d+)"/g)].map(match => match[1] ?? "")
}

// More notes than one id block holds (1024 ids), on column A of the first sheet; the other two sheets have none.
const MANY = 1100
const MANY_NOTES = {
	sheets: [
		{
			name: "One",
			body: '<sheetData><row r="1"><c r="A1"><v>1</v></c></row></sheetData><legacyDrawing r:id="rId2"/>',
			rels: relationship("rId1", "comments", "../comments1.xml") + relationship("rId2", "vmlDrawing", "../drawings/vmlDrawing1.vml")
		},
		{ name: "Two", body: '<sheetData><row r="1"><c r="A1"><v>5</v></c></row></sheetData>' },
		{ name: "Three", body: '<sheetData><row r="1"><c r="A1"><v>6</v></c></row></sheetData>' }
	],
	parts: {
		"xl/comments1.xml": {
			text: commentsPart(
				["Ann"],
				Array.from({ length: MANY }, (_, k) => ({ ref: `A${String(k + 1)}`, author: 0, text: `note ${String(k)}` }))
			),
			type: TYPES.comments
		},
		"xl/drawings/vmlDrawing1.vml": {
			text: `${VML_HEAD.replace('data="1"', 'data="1,2"')}${Array.from({ length: MANY }, (_, k) => noteShape(1025 + k, k, 0)).join("")}</xml>`,
			type: TYPES.vml
		}
	}
}

// A drawing (as a malformed file may hold) whose second shape's id lies far past the one block its idmap names.
const STRAY = 99999999999999
const STRAY_ID = {
	...NOTES,
	parts: {
		...NOTES.parts,
		"xl/drawings/vmlDrawing1.vml": { ...VML, text: `${VML_HEAD}${noteShape(1025, 1, 1)}${noteShape(STRAY, 4, 3, true)}</xml>` }
	}
}

// Every legacy drawing's shape ids, checked against the id blocks its idmap names.
function drawingIds(files: Record<string, string>): { all: number[]; outside: number[] } {
	const all: number[] = []
	const outside: number[] = []

	for (const [name, text] of Object.entries(files)) {
		if (!name.endsWith(".vml")) continue

		const blocks = new Set(idBlocks(/<o:idmap\b[^>]*\sdata="([^"]*)"/.exec(text)?.[1] ?? ""))

		for (const id of shapeIds(text).map(id => Number(id.slice("_x0000_s".length)))) {
			all.push(id)

			if (!blocks.has(Math.floor(id / 1024))) outside.push(id)
		}
	}

	return { all, outside }
}

describe("note shape ids", () => {
	it("gives a new note an id no shape's o:spid holds", async () => {
		const { session, sheets } = await openAnnotated(EXCEL_IDS)

		await settle()

		const sheet = sheets[0] ?? 0

		changeOf(await session.command({ type: "note.set", sheet, row: 0, col: 0, text: "new" }))

		const ids = shapeIds(entries(await savedBytes(session))["xl/drawings/vmlDrawing1.vml"] ?? "")

		expect(ids).toHaveLength(3)
		expect(new Set(ids).size).toBe(3)
		session.close()
	})

	it("gives a duplicated sheet's shapes ids of their own", async () => {
		const { session, sheets } = await openAnnotated(EXCEL_IDS)

		await settle()
		changeOf(await session.command({ type: "sheet.duplicate", sheet: sheets[0] ?? 0 }))

		const ids = Object.entries(entries(await savedBytes(session)))
			.filter(([name]) => name.endsWith(".vml"))
			.flatMap(([, text]) => shapeIds(text))

		expect(ids).toHaveLength(4)
		expect(new Set(ids).size).toBe(4)
		session.close()
	})

	it("gives a new drawing for more notes than one id block holds every block its ids use, and a later drawing others", async () => {
		const { session, sheets } = await openAnnotated(MANY_NOTES)

		await settle()

		const range = { startRow: 0, startCol: 0, endRow: MANY - 1, endCol: 0 }
		const copy = await session.query("copy", { sheet: sheets[0] ?? 0, range, cut: false })

		if (!("clip" in copy)) throw new Error("copy refused")

		changeOf(
			await session.command({
				type: "clipboard.paste",
				sheet: sheets[1] ?? 0,
				at: { row: 0, col: 1 },
				text: copy.text,
				clip: copy.clip,
				special: { paste: "comments", operation: "none", skipBlanks: false, transpose: false }
			})
		)
		changeOf(await session.command({ type: "note.set", sheet: sheets[2] ?? 0, row: 0, col: 0, text: "later" }))

		const { all, outside } = drawingIds(entries(await savedBytes(session)))

		expect(all).toHaveLength(MANY * 2 + 1)
		expect(new Set(all).size).toBe(all.length)
		expect(outside).toEqual([])
		session.close()
	})

	it.each([
		["many notes", MANY_NOTES, 0, MANY - 1, 0, 2 * MANY],
		["one note over many cells", NOTES, 1, 1, 1, MANY * 2 + 100]
	] as const)("adds as many id blocks to a sheet's drawing as pasted notes need: %s", async (_, fixture, from, to, col, rows) => {
		const { session, sheets } = await openAnnotated(fixture)
		const sheet = sheets[0] ?? 0

		await settle()

		const before = drawingIds(entries(await savedBytes(session))).all.length
		const copy = await session.query("copy", {
			sheet,
			range: { startRow: from, startCol: col, endRow: to, endCol: col },
			cut: false
		})

		if (!("clip" in copy)) throw new Error("copy refused")

		changeOf(
			await session.command({
				type: "clipboard.paste",
				sheet,
				at: { row: 0, col: 6 },
				target: { startRow: 0, startCol: 6, endRow: rows - 1, endCol: 6 },
				text: copy.text,
				clip: copy.clip,
				special: { paste: "comments", operation: "none", skipBlanks: false, transpose: false }
			})
		)
		changeOf(await session.command({ type: "note.set", sheet: sheets[1] ?? 0, row: 0, col: 0, text: "later" }))

		const { all, outside } = drawingIds(entries(await savedBytes(session)))

		expect(all).toHaveLength(before + rows + 1)
		expect(new Set(all).size).toBe(all.length)
		expect(outside).toEqual([])
		session.close()
	})

	it("adds a further id block when a stray shape id already takes one of a spare block's", () => {
		const text = `${VML_HEAD}${noteShape(1025, 1, 1)}${noteShape(2 * 1024 + 5, 4, 3)}</xml>`
		const cells = Array.from({ length: 1022 + 1023 }, (_, k) => ({ row: k, col: 9 }))
		const part = readVml(parseXml(encodeUtf8(text)))

		expect(addNoteShapes(part, cells, null)).toBeNull()

		const added = addNoteShapes(part, cells, 2)

		if (added === null) throw new Error("refused")

		const { all, outside } = drawingIds({ "a.vml": decodeUtf8(added) })

		expect(decodeUtf8(added)).toContain('data="1,2,3"')
		expect(all).toHaveLength(cells.length + 2)
		expect(new Set(all).size).toBe(all.length)
		expect(outside).toEqual([])
	})

	it.each(["99999999999999999999", "9007199254740992", "1125899906842624", "1,99999999999999999999"])(
		"numbers new notes from usable id blocks when an idmap names one past every shape id: %s",
		async data => {
			const text = VML.text.replace('data="1"', `data="${data}"`)

			expect(text).not.toBe(VML.text)

			const { session, sheets } = await openAnnotated({
				...NOTES,
				parts: { ...NOTES.parts, "xl/drawings/vmlDrawing1.vml": { ...VML, text } }
			})

			await settle()

			const before = drawingIds(entries(await savedBytes(session))).all.length

			for (const sheet of [sheets[0] ?? 0, sheets[1] ?? 0])
				for (const col of [7, 8]) changeOf(await session.command({ type: "note.set", sheet, row: 0, col, text: "new" }))

			const { all, outside } = drawingIds(entries(await savedBytes(session)))

			expect(all).toHaveLength(before + 4)
			expect(new Set(all).size).toBe(all.length)
			expect(outside).toEqual([])
			session.close()
		}
	)

	it("gives a duplicated sheet's shapes usable ids when an idmap also names a block past every shape id", async () => {
		const text = VML.text.replace('data="1"', 'data="1,99999999999999999999"')
		const { session, sheets } = await openAnnotated({
			...NOTES,
			parts: { ...NOTES.parts, "xl/drawings/vmlDrawing1.vml": { ...VML, text } }
		})

		await settle()

		const before = drawingIds(entries(await savedBytes(session))).all.length

		changeOf(await session.command({ type: "sheet.duplicate", sheet: sheets[0] ?? 0 }))

		const { all, outside } = drawingIds(entries(await savedBytes(session)))

		expect(all).toHaveLength(before * 2)
		expect(new Set(all).size).toBe(all.length)
		expect(outside).toEqual([])
		session.close()
	})

	it("gives each copy of a drawing spanning several id blocks blocks of its own, and a later drawing others", async () => {
		const { session, sheets } = await openAnnotated(MANY_NOTES)

		await settle()
		changeOf(await session.command({ type: "sheet.duplicate", sheet: sheets[0] ?? 0 }))
		changeOf(await session.command({ type: "sheet.duplicate", sheet: sheets[0] ?? 0 }))
		changeOf(await session.command({ type: "note.set", sheet: sheets[2] ?? 0, row: 0, col: 0, text: "later" }))

		const { all, outside } = drawingIds(entries(await savedBytes(session)))

		expect(all).toHaveLength(MANY * 3 + 1)
		expect(new Set(all).size).toBe(all.length)
		expect(outside).toEqual([])
		session.close()
	})

	it("gives a copy of a drawing with a stray huge shape id one block for it, not the span up to it", async () => {
		const { session, sheets } = await openAnnotated(STRAY_ID)

		await settle()
		changeOf(await session.command({ type: "sheet.duplicate", sheet: sheets[0] ?? 0 }))
		changeOf(await session.command({ type: "note.set", sheet: sheets[1] ?? 0, row: 0, col: 0, text: "later" }))

		const files = entries(await savedBytes(session))
		const drawings = Object.entries(files).filter(([name]) => name.endsWith(".vml"))
		const idmaps = drawings.map(([, text]) => idBlocks(/<o:idmap\b[^>]*\sdata="([^"]*)"/.exec(text)?.[1] ?? ""))
		const ids = drawings.flatMap(([, text]) => shapeIds(text))

		expect(drawings).toHaveLength(3)
		expect(Math.max(...idmaps.flat())).toBeLessThan(10)
		expect(idmaps.filter(blocks => blocks.length === 2)).toHaveLength(1)
		expect(new Set(ids).size).toBe(ids.length)
		session.close()
	})

	it("numbers a new drawing's shapes from id 1 of each of its blocks, never a block's id 0", () => {
		const count = 1023 * 2 + 1
		const text = decodeUtf8(
			newVml(
				3,
				Array.from({ length: count }, (_, k) => ({ row: k, col: 0 }))
			)
		)
		const ids = shapeIds(text).map(id => Number(id.slice("_x0000_s".length)))

		expect(vmlBlockCount(count)).toBe(3)
		expect(/data="([^"]*)"/.exec(text)?.[1]).toBe("3,4,5")
		expect(ids.filter(id => id % 1024 === 0)).toEqual([])
		expect(ids[1022]).toBe(3 * 1024 + 1023)
		expect(ids[1023]).toBe(4 * 1024 + 1)
		expect(ids.at(-1)).toBe(5 * 1024 + 1)
		expect(vmlBlockCount(0)).toBe(1)
		expect(vmlBlockCount(1023)).toBe(1)
		expect(vmlBlockCount(1024)).toBe(2)
	})
})
