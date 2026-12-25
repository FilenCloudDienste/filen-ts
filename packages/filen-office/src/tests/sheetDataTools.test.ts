import { describe, expect, it } from "vitest"
import { splitText } from "../core/sheet/data/tools"
import type { SheetCommand, SheetCommandResult, SheetOpened, SheetTile } from "../core/sheet/protocol"
import { inThreadTextHost } from "../dom/sheet/text"
import { IMMEDIATE, openFixture, savedBytes, tileTexts } from "./sheetSessionFixtures"
import { VML_HEAD, commentsPart, entries, noteShape, openAnnotated, withWorkbookParts } from "./sheetNotesFixtures"
import { TYPES, relationship } from "./xlsxRefsFixtures"
import { buildFixture, parts, type Fixture } from "./xlsxWriteFixtures"

// Remove Duplicates, Text to Columns, and Format as Table with Convert to Range: over a workbook (moves, refusals,
// what the saved package holds, undo) and over a text file.

function ok(result: SheetCommandResult): void {
	if (!result.ok) throw new Error(`refused: ${result.refusal.reason} (${result.refusal.detail ?? ""})`)
}

async function texts(opened: SheetOpened, sheet = opened.info.sheets[0]?.id ?? 0): Promise<Map<string, string>> {
	const { tiles } = await opened.session.tiles(sheet, Uint32Array.of(0, 0))

	return tileTexts(tiles[0] as SheetTile)
}

function column(cells: Map<string, string>, col: number, from: number, to: number): string[] {
	const out: string[] = []

	for (let row = from; row <= to; row++) out.push(cells.get(`${row},${col}`) ?? "")

	return out
}

const STRINGS = (values: readonly string[]): string =>
	`<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="${values.length}" uniqueCount="${values.length}">${values.map(value => `<si><t>${value}</t></si>`).join("")}</sst>`

const s = (ref: string, index: number): string => `<c r="${ref}" t="s"><v>${index}</v></c>`
const n = (ref: string, value: number): string => `<c r="${ref}"><v>${value}</v></c>`

describe("splitText", () => {
	const comma = { kind: "delimited", delimiters: ",", consecutive: false, qualifier: '"' } as const

	it("splits at delimiters, keeping qualified text whole", () => {
		expect(splitText("a,b,,c", comma)).toEqual(["a", "b", "", "c"])
		expect(splitText('"x, y",z', comma)).toEqual(["x, y", "z"])
		expect(splitText('"say ""hi""",2', comma)).toEqual(['say "hi"', "2"])
		expect(splitText("plain", comma)).toEqual(["plain"])
	})

	it("treats runs of delimiters as one when asked, and takes several delimiters", () => {
		expect(splitText("a  b\tc", { kind: "delimited", delimiters: " \t", consecutive: true, qualifier: "" })).toEqual(["a", "b", "c"])
		expect(splitText("a;b,c", { kind: "delimited", delimiters: ";,", consecutive: false, qualifier: "" })).toEqual(["a", "b", "c"])
	})

	it("splits at fixed widths, ignoring breaks past the text", () => {
		expect(splitText("2024-05-17", { kind: "fixed", breaks: [4, 5, 7, 8, 40] })).toEqual(["2024", "-", "05", "-", "17"])
		expect(splitText("ab", { kind: "fixed", breaks: [4] })).toEqual(["ab"])
	})
})

// Name | Score, with a duplicate pair differing only in case and a formula column.
const PEOPLE: Fixture = {
	sheets: [
		{
			name: "Data",
			body:
				"<sheetData>" +
				`<row r="1">${s("A1", 0)}${s("B1", 1)}${s("C1", 2)}</row>` +
				`<row r="2">${s("A2", 3)}${n("B2", 1)}<c r="C2"><f>B2*2</f><v>2</v></c></row>` +
				`<row r="3">${s("A3", 4)}${n("B3", 2)}<c r="C3"><f>B3*2</f><v>4</v></c></row>` +
				`<row r="4">${s("A4", 5)}${n("B4", 1)}<c r="C4"><f>B4*2</f><v>2</v></c></row>` +
				`<row r="5">${s("A5", 6)}${n("B5", 3)}<c r="C5"><f>B5*2</f><v>6</v></c></row>` +
				`<row r="6">${s("A6", 4)}${n("B6", 2)}<c r="C6"><f>B6*2</f><v>4</v></c></row>` +
				`<row r="7">${n("A7", 99)}</row>` +
				"</sheetData>"
		}
	],
	sharedStrings: STRINGS(["Name", "Score", "Double", "ann", "bob", "ANN", "cy"])
}

describe("data.removeDuplicates over a workbook", () => {
	it("counts and removes rows repeating an earlier one, case aside, the rows after moving up inside the range", async () => {
		const opened = await openFixture(PEOPLE)
		const sheet = opened.info.sheets[0]!.id
		const range = { startRow: 0, startCol: 0, endRow: 5, endCol: 2 }
		const request = { sheet, range, header: true, columns: [0, 1] }

		await opened.session.intent()
		expect(await opened.session.query("data.duplicates", request)).toEqual({ duplicates: 2, unique: 3 })

		ok(await opened.session.command({ type: "data.removeDuplicates", ...request }))

		let cells = await texts(opened)

		expect(column(cells, 0, 0, 6)).toEqual(["Name", "ann", "bob", "cy", "", "", "99"])
		expect(column(cells, 2, 1, 5)).toEqual(["2", "4", "6", "", ""])

		const sheetXml = parts(await savedBytes(opened.session))["xl/worksheets/sheet1.xml"] ?? ""

		// The kept row's formula moved as a copy would.
		expect(sheetXml).toContain('<c r="C4"><f>B4*2</f>')
		expect(sheetXml).not.toContain("B5*2")

		ok(await opened.session.undo())
		cells = await texts(opened)
		expect(column(cells, 0, 0, 6)).toEqual(["Name", "ann", "bob", "ANN", "cy", "bob", "99"])
		expect(parts(await savedBytes(opened.session))["xl/worksheets/sheet1.xml"]).toBe(parts(opened.bytes)["xl/worksheets/sheet1.xml"])

		ok(await opened.session.redo())
		expect(column(await texts(opened), 0, 1, 5)).toEqual(["ann", "bob", "cy", "", ""])
		opened.session.close()
	})

	it("compares only the chosen columns, and refuses columns outside the range", async () => {
		const opened = await openFixture(PEOPLE)
		const sheet = opened.info.sheets[0]!.id
		const range = { startRow: 0, startCol: 0, endRow: 5, endCol: 1 }

		await opened.session.intent()
		expect(await opened.session.query("data.duplicates", { sheet, range, header: true, columns: [1] })).toEqual({
			duplicates: 2,
			unique: 3
		})

		const refused = await opened.session.command({ type: "data.removeDuplicates", sheet, range, header: true, columns: [4] })

		expect(refused.ok ? null : refused.refusal.reason).toBe("unsupported")
		opened.session.close()
	})
})

// Keys a, b, a, c, b in A2:A6 under a header; the duplicate row 4 holds a note (A4), a hyperlink (B4) and a thread
// (C4, with its placeholder note), the duplicate row 6 a thread with a reply (C6, with its placeholder note), the kept
// row 2 a note (A2). `keys` reorders the rows; `broken` replaces a part with one that does not read.
function annotatedDuplicates(
	keys: readonly string[] = ["a", "b", "a", "c", "b"],
	broken?: "xl/threadedComments/threadedComment1.xml" | "xl/comments1.xml"
): Uint8Array {
	const tc = "http://schemas.microsoft.com/office/spreadsheetml/2018/threadedcomments"
	const sml = "http://schemas.openxmlformats.org/spreadsheetml/2006/main"
	const root = "{FB8EA27E-C1B6-4481-B034-193455CC7425}"
	const second = "{0C3E9B52-7A61-4F0B-9D2E-5B8A41C7E6D3}"
	const reply = "{6D1F0A87-2B49-4C3E-A5F6-91E2C0B7D845}"
	const person = "{4A73A60B-EAFA-41CF-BAF3-B061059D7A5C}"
	const rows = keys
		.map((key, index) => {
			const r = String(index + 2)

			return `<row r="${r}"><c r="A${r}" t="inlineStr"><is><t>${key}</t></is></c><c r="B${r}"><v>${String(index)}</v></c></row>`
		})
		.join("")
	const fixture: Fixture = {
		sheets: [
			{
				name: "One",
				body:
					`<sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>Key</t></is></c></row>${rows}</sheetData>` +
					'<hyperlinks><hyperlink ref="B4" r:id="rId4"/></hyperlinks><legacyDrawing r:id="rId1"/>',
				rels:
					relationship("rId1", "vmlDrawing", "../drawings/vmlDrawing1.vml") +
					relationship("rId2", "comments", "../comments1.xml") +
					'<Relationship Id="rId3" Type="http://schemas.microsoft.com/office/2017/10/relationships/threadedComment" Target="../threadedComments/threadedComment1.xml"/>' +
					'<Relationship Id="rId4" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" Target="https://filen.io/" TargetMode="External"/>'
			}
		],
		parts: {
			"xl/threadedComments/threadedComment1.xml": {
				text:
					`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<ThreadedComments xmlns="${tc}" xmlns:x="${sml}">` +
					`<threadedComment ref="C4" dT="2026-03-24T09:25:49.80" personId="${person}" id="${root}"><text>on the duplicate</text></threadedComment>` +
					`<threadedComment ref="C6" dT="2026-03-24T09:26:00.00" personId="${person}" id="${second}"><text>second thread</text></threadedComment>` +
					`<threadedComment ref="C6" dT="2026-03-24T09:27:00.00" personId="${person}" id="${reply}" parentId="${second}"><text>a reply</text></threadedComment>` +
					"</ThreadedComments>",
				type: TYPES.threaded
			},
			"xl/comments1.xml": {
				text: commentsPart(
					["Ann", `tc=${root}`, `tc=${second}`],
					[
						{ ref: "A2", author: 0, text: "kept note" },
						{ ref: "A4", author: 0, text: "duplicate note" },
						{ ref: "C4", author: 1, text: "placeholder" },
						{ ref: "C6", author: 2, text: "second placeholder" }
					]
				),
				type: TYPES.comments
			},
			"xl/drawings/vmlDrawing1.vml": {
				text: `${VML_HEAD}${noteShape(1025, 1, 0)}${noteShape(1026, 3, 0)}${noteShape(1027, 3, 2)}${noteShape(1028, 5, 2)}</xml>`,
				type: TYPES.vml
			}
		}
	}

	const part = broken === undefined ? undefined : fixture.parts?.[broken]
	const built =
		part === undefined || broken === undefined
			? fixture
			: { ...fixture, parts: { ...fixture.parts, [broken]: { ...part, text: part.text.slice(0, -40) } } }

	return withWorkbookParts(
		buildFixture(built),
		'<Relationship Id="rIdPersons" Type="http://schemas.microsoft.com/office/2017/10/relationships/person" Target="persons/person.xml"/>',
		{
			"xl/persons/person.xml": {
				text: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<personList xmlns="${tc}" xmlns:x="${sml}"><person displayName="Ann" id="${person}" userId="Ann" providerId="None"/></personList>`,
				type: "application/vnd.ms-excel.person+xml"
			}
		}
	)
}

describe("data.removeDuplicates with notes, threaded comments and hyperlinks", () => {
	it("removes those of the duplicate rows with them, keeps the others, and undoes byte for byte", async () => {
		const bytes = annotatedDuplicates()
		const { session, sheets } = await openAnnotated(bytes)
		const sheet = sheets[0]!

		ok(
			await session.command({
				type: "data.removeDuplicates",
				sheet,
				range: { startRow: 0, startCol: 0, endRow: 5, endCol: 2 },
				header: true,
				columns: [0]
			})
		)

		// The duplicates went to rows 5 and 6 and were emptied there.
		for (const row of [4, 5])
			for (let col = 0; col <= 2; col++) {
				expect(await session.query("note.get", { sheet, row, col })).toBeNull()
				expect(await session.query("link.get", { sheet, row, col })).toBeNull()
				expect(await session.query("thread.get", { sheet, row, col })).toBeNull()
			}

		expect((await session.query("note.get", { sheet, row: 1, col: 0 }))?.text).toContain("kept note")

		const saved = await session.save()

		if (!saved.ok) throw new Error(saved.reason)

		const files = entries(saved.bytes)

		expect(files["xl/comments1.xml"]).not.toContain("duplicate note")
		expect(files["xl/comments1.xml"]).toContain('<comment ref="A2"')
		expect(files["xl/worksheets/sheet1.xml"]).not.toContain("<hyperlink ")
		expect(files["xl/comments1.xml"]).not.toContain("placeholder")
		expect(files["xl/threadedComments/threadedComment1.xml"] ?? "").not.toContain("on the duplicate")
		expect(files["xl/threadedComments/threadedComment1.xml"] ?? "").not.toContain("second thread")
		expect(files["xl/threadedComments/threadedComment1.xml"] ?? "").not.toContain("a reply")
		expect(files["xl/drawings/vmlDrawing1.vml"]?.match(/ObjectType="Note"/g)?.length).toBe(1)

		ok(await session.undo())

		const undone = await session.save()

		if (!undone.ok) throw new Error(undone.reason)

		for (const part of [
			"xl/worksheets/sheet1.xml",
			"xl/comments1.xml",
			"xl/drawings/vmlDrawing1.vml",
			"xl/threadedComments/threadedComment1.xml"
		])
			expect(entries(undone.bytes)[part]).toBe(entries(bytes)[part])

		ok(await session.redo())
		expect(await session.query("note.get", { sheet, row: 4, col: 0 })).toBeNull()
		session.close()
	})

	// The duplicates are already last, so no row moves and only the emptying reaches their annotations: rows 5 and 6
	// with the thread on C6, or rows 4 to 6 over A:B with the note on A4 (and no thread).
	it.each([
		{ broken: "xl/threadedComments/threadedComment1.xml", keys: ["a", "b", "c", "a", "b"], endCol: 2 },
		{ broken: "xl/comments1.xml", keys: ["a", "b", "a", "a", "a"], endCol: 1 }
	] as const)(
		"refuses when $broken does not read, though no row moves, and leaves the sheet as it was",
		async ({ broken, keys, endCol }) => {
			const bytes = annotatedDuplicates(keys, broken)
			const { session, sheets } = await openAnnotated(bytes)
			const sheet = sheets[0]!
			const refused = await session.command({
				type: "data.removeDuplicates",
				sheet,
				range: { startRow: 0, startCol: 0, endRow: 5, endCol },
				header: true,
				columns: [0]
			})

			expect(refused.ok ? null : refused.refusal.reason).toBe("notesUnavailable")

			const saved = await session.save()

			if (!saved.ok) throw new Error(saved.reason)

			for (const part of ["xl/worksheets/sheet1.xml", "xl/comments1.xml", "xl/drawings/vmlDrawing1.vml", broken])
				expect(entries(saved.bytes)[part]).toBe(entries(bytes)[part])

			session.close()
		}
	)
})

const SPLIT: Fixture = {
	sheets: [
		{
			name: "Data",
			body:
				"<sheetData>" +
				`<row r="1">${s("A1", 0)}</row>` +
				`<row r="2">${s("A2", 1)}</row>` +
				`<row r="3">${s("A3", 2)}${s("C3", 3)}</row>` +
				"</sheetData>"
		}
	],
	sharedStrings: STRINGS(["Smith,John,42", "Doe,=1+1,007", "Roe", "keep"])
}

describe("data.textToColumns over a workbook", () => {
	const split = { kind: "delimited", delimiters: ",", consecutive: false, qualifier: '"' } as const

	it("splits a column, reading general fields as typed and never as formulas, and asks before replacing data", async () => {
		const opened = await openFixture(SPLIT)
		const sheet = opened.info.sheets[0]!.id
		const command = {
			type: "data.textToColumns",
			sheet,
			range: { startRow: 0, startCol: 0, endRow: 2, endCol: 0 },
			to: { row: 0, col: 0 },
			split,
			formats: ["general", "general", "text"]
		} as const

		await opened.session.intent()

		const asked = await opened.session.command(command)

		// Row 1's split reaches no data, row 3 holds one field: nothing in the way.
		ok(asked)

		const cells = await texts(opened)

		expect([cells.get("0,0"), cells.get("0,1"), cells.get("0,2")]).toEqual(["Smith", "John", "42"])
		expect([cells.get("1,0"), cells.get("1,1"), cells.get("1,2")]).toEqual(["Doe", "=1+1", "007"])
		expect(cells.get("2,2")).toBe("keep")

		const sheetXml = parts(await savedBytes(opened.session))["xl/worksheets/sheet1.xml"] ?? ""

		expect(sheetXml).not.toContain("<f>")
		opened.session.close()
	})

	it("refuses to write over data until told to replace it, and leaves out skipped columns", async () => {
		const opened = await openFixture(SPLIT)
		const sheet = opened.info.sheets[0]!.id
		const command = {
			type: "data.textToColumns",
			sheet,
			range: { startRow: 0, startCol: 0, endRow: 2, endCol: 0 },
			to: { row: 0, col: 2 },
			split
		} as const

		await opened.session.intent()

		// Row 3's field would land on C3.
		const refused = await opened.session.command(command)

		expect(refused.ok ? null : refused.refusal.reason).toBe("occupied")
		ok(await opened.session.command({ ...command, replace: true, formats: ["skip"] }))

		const cells = await texts(opened)

		expect([cells.get("0,0"), cells.get("0,1"), cells.get("0,2"), cells.get("0,3")]).toEqual(["Smith,John,42", undefined, "John", "42"])
		// Its only field skipped, row 3 wrote nothing.
		expect(cells.get("2,2")).toBe("keep")
		opened.session.close()
	})
})

const SCORES: Fixture = {
	sheets: [
		{
			name: "Data",
			body:
				"<sheetData>" +
				`<row r="1">${s("A1", 0)}${s("B1", 1)}<c r="C1"/>${s("D1", 1)}</row>` +
				`<row r="2">${s("A2", 2)}${n("B2", 3)}${n("C2", 1)}${n("D2", 9)}</row>` +
				`<row r="3">${s("A3", 3)}${n("B3", 4)}${n("C3", 2)}${n("D3", 8)}</row>` +
				'<row r="5"><c r="A5"><f>SUM(Table1[Score])</f><v>0</v></c></row>' +
				"</sheetData>"
		}
	],
	sharedStrings: STRINGS(["Name", "Score", "a", "b"])
}

describe("table.create and table.toRange", () => {
	it("makes a table with unique column names, which the saved package holds and undo takes back", async () => {
		const opened = await openFixture(SCORES)
		const sheet = opened.info.sheets[0]!.id

		await opened.session.intent()
		ok(
			await opened.session.command({
				type: "table.create",
				sheet,
				range: { startRow: 0, startCol: 0, endRow: 2, endCol: 3 },
				header: true
			})
		)

		expect((await opened.session.layout(sheet)).extensions?.tables?.tables).toEqual([
			{
				name: "Table1",
				range: { startRow: 0, startCol: 0, endRow: 2, endCol: 3 },
				headerRows: 1,
				totalsRows: 0,
				style: "TableStyleMedium2",
				firstColumn: false,
				lastColumn: false,
				rowStripes: true,
				columnStripes: false,
				filter: true
			}
		])

		const cells = await texts(opened)

		expect([cells.get("0,2"), cells.get("0,3")]).toEqual(["Column3", "Score2"])
		// The formula naming the table now reads it.
		expect(cells.get("4,0")).toBe("7")

		const saved = parts(await savedBytes(opened.session))
		const table = saved["xl/tables/table1.xml"] ?? ""

		expect(table).toContain('name="Table1" displayName="Table1" ref="A1:D3"')
		expect(table).toContain('<tableColumn id="3" name="Column3"/><tableColumn id="4" name="Score2"/>')
		expect(table).toContain('<autoFilter ref="A1:D3"/>')
		expect(saved["[Content_Types].xml"]).toContain('PartName="/xl/tables/table1.xml"')
		expect(saved["xl/worksheets/_rels/sheet1.xml.rels"]).toContain('Target="../tables/table1.xml"')
		expect(saved["xl/worksheets/sheet1.xml"]).toMatch(/<tableParts count="1"><tablePart [^>]*r:id="rId\d+"\/><\/tableParts>/)

		// Reopened, the table is there.
		const again = await openFixture(await savedBytes(opened.session))

		await again.session.intent()
		expect((await again.session.layout(again.info.sheets[0]!.id)).extensions?.tables?.tables[0]?.name).toBe("Table1")
		again.session.close()

		ok(await opened.session.undo())
		expect((await opened.session.layout(sheet)).extensions?.tables).toBeUndefined()

		const undone = parts(await savedBytes(opened.session))

		expect(undone["xl/tables/table1.xml"]).toBeUndefined()
		expect(undone["xl/worksheets/sheet1.xml"]).toBe(parts(opened.bytes)["xl/worksheets/sheet1.xml"])
		opened.session.close()
	})

	it("inserts a header row of ColumnN names above data without one", async () => {
		const opened = await openFixture(SCORES)
		const sheet = opened.info.sheets[0]!.id

		await opened.session.intent()
		ok(
			await opened.session.command({
				type: "table.create",
				sheet,
				range: { startRow: 1, startCol: 0, endRow: 2, endCol: 1 },
				header: false
			})
		)

		const cells = await texts(opened)

		expect(column(cells, 0, 0, 3)).toEqual(["Name", "Column1", "a", "b"])
		expect(column(cells, 1, 1, 3)).toEqual(["Column2", "3", "4"])
		// Columns outside the table did not move.
		expect(cells.get("1,2")).toBe("1")
		expect((await opened.session.layout(sheet)).extensions?.tables?.tables[0]?.range).toEqual({
			startRow: 1,
			startCol: 0,
			endRow: 3,
			endCol: 1
		})
		opened.session.close()
	})

	it("refuses a table over another table or merged cells", async () => {
		const opened = await openFixture({
			...SCORES,
			sheets: [{ name: "Data", body: `${SCORES.sheets[0]!.body ?? ""}<mergeCells count="1"><mergeCell ref="F1:G1"/></mergeCells>` }]
		})
		const sheet = opened.info.sheets[0]!.id

		await opened.session.intent()
		ok(
			await opened.session.command({
				type: "table.create",
				sheet,
				range: { startRow: 0, startCol: 0, endRow: 2, endCol: 1 },
				header: true
			})
		)

		const overlapping = await opened.session.command({
			type: "table.create",
			sheet,
			range: { startRow: 0, startCol: 1, endRow: 2, endCol: 2 },
			header: true
		})

		expect(overlapping.ok ? null : overlapping.refusal).toEqual({ reason: "structureLocked", detail: "tableOverlap" })

		const merged = await opened.session.command({
			type: "table.create",
			sheet,
			range: { startRow: 0, startCol: 5, endRow: 2, endCol: 6 },
			header: true
		})

		expect(merged.ok ? null : merged.refusal.reason).toBe("merged")
		opened.session.close()
	})

	it("refuses a table over a multi-cell array formula", async () => {
		const opened = await openFixture({
			sheets: [
				{
					name: "Data",
					body:
						"<sheetData>" +
						'<row r="1"><c r="A1" t="inlineStr"><is><t>Name</t></is></c><c r="B1" t="inlineStr"><is><t>Total</t></is></c></row>' +
						'<row r="2"><c r="A2"><v>1</v></c><c r="B2"><f t="array" ref="B2:B3">A2:A3*2</f><v>2</v></c></row>' +
						'<row r="3"><c r="A3"><v>2</v></c><c r="B3"><v>4</v></c></row>' +
						"</sheetData>"
				}
			]
		})
		const sheet = opened.info.sheets[0]!.id

		await opened.session.intent()

		const refused = await opened.session.command({
			type: "table.create",
			sheet,
			range: { startRow: 0, startCol: 0, endRow: 2, endCol: 1 },
			header: true
		})

		expect(refused.ok ? null : refused.refusal).toEqual({ reason: "arrayFormula", detail: "table" })
		opened.session.close()
	})

	it("converts a table back to a range, its structured references becoming cell references", async () => {
		const opened = await openFixture(SCORES)
		const sheet = opened.info.sheets[0]!.id

		await opened.session.intent()
		ok(
			await opened.session.command({
				type: "table.create",
				sheet,
				range: { startRow: 0, startCol: 0, endRow: 2, endCol: 1 },
				header: true
			})
		)
		expect((await texts(opened)).get("4,0")).toBe("7")

		ok(await opened.session.command({ type: "table.toRange", sheet, row: 1, col: 1 }))
		expect((await opened.session.layout(sheet)).extensions?.tables).toBeUndefined()
		expect((await texts(opened)).get("4,0")).toBe("7")

		const saved = parts(await savedBytes(opened.session))

		expect(saved["xl/tables/table1.xml"]).toBeUndefined()
		expect(saved["xl/worksheets/sheet1.xml"]).toContain("<f>SUM($B$2:$B$3)</f>")
		expect(saved["xl/worksheets/sheet1.xml"]).not.toContain("tablePart")

		ok(await opened.session.undo())
		expect((await opened.session.layout(sheet)).extensions?.tables?.tables[0]?.name).toBe("Table1")
		expect(parts(await savedBytes(opened.session))["xl/worksheets/sheet1.xml"]).toContain("<f>SUM(Table1[Score])</f>")

		const notTable = await opened.session.command({ type: "table.toRange", sheet, row: 8, col: 8 })

		expect(notTable.ok ? null : notTable.refusal.reason).toBe("unsupported")
		opened.session.close()
	})

	it("rewrites the formulas other tables keep for their columns and totals, leaving tables that do not name it", async () => {
		const MAIN = "http://schemas.openxmlformats.org/spreadsheetml/2006/main"
		const t = (ref: string, text: string): string => `<c r="${ref}" t="inlineStr"><is><t>${text}</t></is></c>`
		const f = (ref: string, formula: string): string => `<c r="${ref}"><f>${formula}</f><v>0</v></c>`
		const part = (id: number, name: string, ref: string, columns: string) => ({
			type: TYPES.table,
			text:
				`<table xmlns="${MAIN}" id="${String(id)}" name="${name}" displayName="${name}" ref="${ref}">` +
				`<tableColumns count="${String(columns.split("<tableColumn ").length - 1)}">${columns}</tableColumns></table>`
		})
		const share = "SUM(Prices[Price])*Orders[[#This Row],[Id]]"
		const opened = await openFixture({
			sheets: [
				{
					name: "Data",
					body:
						`<sheetData><row r="1">${t("A1", "Price")}${t("C1", "Id")}${t("D1", "Share")}${t("E1", "Same")}</row>` +
						`<row r="2">${n("A2", 10)}${n("C2", 1)}${f("D2", share)}${f("E2", "Prices[[#This Row],[Price]]")}</row>` +
						`<row r="3">${n("A3", 20)}${n("C3", 2)}${f("D3", share)}${f("E3", "Prices[[#This Row],[Price]]")}</row></sheetData>` +
						'<tableParts count="2"><tablePart r:id="rId1"/><tablePart r:id="rId2"/></tableParts>',
					rels: relationship("rId1", "table", "../tables/table1.xml") + relationship("rId2", "table", "../tables/table2.xml")
				},
				{
					name: "Other",
					body:
						`<sheetData><row r="1">${t("A1", "Kg")}${t("C1", "Kg")}</row><row r="2">${n("A2", 3)}${n("C2", 3)}</row></sheetData>` +
						'<tableParts count="2"><tablePart r:id="rId1"/><tablePart r:id="rId2"/></tableParts>',
					rels: relationship("rId1", "table", "../tables/table3.xml") + relationship("rId2", "table", "../tables/table4.xml")
				}
			],
			parts: {
				"xl/tables/table1.xml": part(1, "Prices", "A1:A3", '<tableColumn id="1" name="Price"/>'),
				"xl/tables/table2.xml": part(
					2,
					"Orders",
					"C1:E3",
					'<tableColumn id="1" name="Id"/>' +
						`<tableColumn id="2" name="Share"><calculatedColumnFormula>${share}</calculatedColumnFormula></tableColumn>` +
						'<tableColumn id="3" name="Same" totalsRowFunction="custom"><calculatedColumnFormula>Prices[[#This Row],[Price]]</calculatedColumnFormula><totalsRowFormula>Prices[[#Totals],[Price]]</totalsRowFormula></tableColumn>'
				),
				"xl/tables/table3.xml": part(
					3,
					"Weights",
					"A1:A2",
					'<tableColumn id="1" name="Kg" totalsRowFunction="custom"><totalsRowFormula>MAX(Prices[Price])</totalsRowFormula></tableColumn>'
				),
				"xl/tables/table4.xml": part(
					4,
					"MyPrices",
					"C1:C2",
					'<tableColumn id="1" name="Kg"><calculatedColumnFormula>MyPrices[[#This Row],[Kg]]&amp;"Prices[Price]"</calculatedColumnFormula></tableColumn>'
				)
			}
		})
		const [sheet, other] = opened.info.sheets.map(entry => entry.id) as [number, number]
		const before = parts(opened.bytes)

		await opened.session.intent()
		ok(await opened.session.command({ type: "table.toRange", sheet, row: 1, col: 0 }))

		const saved = parts(await savedBytes(opened.session))

		expect(saved["xl/tables/table1.xml"]).toBeUndefined()
		expect(saved["xl/tables/table2.xml"]).toContain(
			"<calculatedColumnFormula>SUM($A$2:$A$3)*Orders[[#This Row],[Id]]</calculatedColumnFormula>"
		)
		// A row of the range cannot be said for a whole column, nor the totals row it does not have.
		expect(saved["xl/tables/table2.xml"]).toMatch(/<tableColumn id="3" name="Same"\s*(?:\/>|><\/tableColumn>)/)
		expect(saved["xl/tables/table3.xml"]).toContain("<totalsRowFormula>MAX(Data!$A$2:$A$3)</totalsRowFormula>")
		expect(saved["xl/tables/table4.xml"]).toBe(before["xl/tables/table4.xml"])

		ok(
			await opened.session.command({
				type: "table.resize",
				sheet,
				row: 1,
				col: 2,
				range: { startRow: 0, startCol: 2, endRow: 3, endCol: 4 }
			})
		)
		ok(await opened.session.command({ type: "table.totals", sheet: other, row: 1, col: 0, show: true }))
		expect((await texts(opened)).get("3,3")).toBe("0")
		expect((await texts(opened)).get("3,4") ?? "").toBe("")
		expect((await texts(opened, other)).get("2,0")).toBe("20")

		for (let step = 0; step < 3; step++) ok(await opened.session.undo())

		const undone = parts(await savedBytes(opened.session))

		for (const name of ["table1", "table2", "table3", "table4"])
			expect(undone[`xl/tables/${name}.xml`]).toBe(before[`xl/tables/${name}.xml`])

		ok(await opened.session.redo())
		expect(parts(await savedBytes(opened.session))["xl/tables/table2.xml"]).toBe(saved["xl/tables/table2.xml"])
		opened.session.close()
	})
})

describe("data tools over a text file", () => {
	const encoder = new TextEncoder()
	const decoder = new TextDecoder()

	async function open(text: string): Promise<SheetOpened> {
		const result = await inThreadTextHost().open(encoder.encode(text), { kind: "csv", slicing: IMMEDIATE }, () => undefined)

		if (result.kind !== "opened") throw new Error(`expected an open, got ${result.kind}`)

		return result
	}

	async function saved(opened: SheetOpened): Promise<string> {
		const result = await opened.session.save()

		if (!result.ok) throw new Error(result.reason)

		return decoder.decode(result.bytes)
	}

	it("removes duplicate rows inside the range, the header kept, and undoes byte for byte", async () => {
		const source = "k,v,x\r\na,1,p\r\nA,1,q\r\nb,2,r\r\na,1,s\r\n"
		const opened = await open(source)
		const request = { sheet: 0, range: { startRow: 0, startCol: 0, endRow: 4, endCol: 1 }, header: true, columns: [0, 1] }

		expect(await opened.session.query("data.duplicates", request)).toEqual({ duplicates: 2, unique: 2 })
		ok(await opened.session.command({ type: "data.removeDuplicates", ...request }))
		// Column x lies outside the range: it stays where it is.
		expect(await saved(opened)).toBe("k,v,x\r\na,1,p\r\nb,2,q\r\n,,r\r\n,,s\r\n")

		ok(await opened.session.undo())
		expect(await saved(opened)).toBe(source)
		opened.session.close()
	})

	const removeAll = (endRow: number, columns: readonly number[], header: boolean) =>
		({
			type: "data.removeDuplicates",
			sheet: 0,
			range: { startRow: 0, startCol: 0, endRow, endCol: columns.length - 1 },
			header,
			columns
		}) as const

	it("drops the records left empty at the end of a text file, and restores them on undo", async () => {
		const source = "k,v\r\na,1\r\na,1\r\nb,2\r\na,1\r\n"
		const opened = await open(source)
		const rowCount = async (): Promise<number> => (await opened.session.layout(0)).rowCount

		ok(await opened.session.command(removeAll(4, [0, 1], true)))
		expect(await saved(opened)).toBe("k,v\r\na,1\r\nb,2\r\n")
		expect(await rowCount()).toBe(3)

		ok(await opened.session.undo())
		expect(await saved(opened)).toBe(source)
		expect(await rowCount()).toBe(5)

		ok(await opened.session.redo())
		expect(await saved(opened)).toBe("k,v\r\na,1\r\nb,2\r\n")
		expect(await rowCount()).toBe(3)
		opened.session.close()
	})

	it("drops no more records than it removed, and none before the end of a text file", async () => {
		// The blank record is one of the unique ones.
		const blank = await open("a\r\na\r\n\r\n")

		ok(await blank.session.command(removeAll(2, [0], false)))
		expect(await saved(blank)).toBe("a\r\n\r\n")
		blank.session.close()

		const inner = await open("a,1\r\na,1\r\nb,2")

		ok(await inner.session.command(removeAll(1, [0, 1], false)))
		expect(await saved(inner)).toBe("a,1\r\n\r\nb,2")
		inner.session.close()
	})

	it("splits a column of a text file", async () => {
		const opened = await open("a b\r\nc\r\n")

		ok(
			await opened.session.command({
				type: "data.textToColumns",
				sheet: 0,
				range: { startRow: 0, startCol: 0, endRow: 1, endCol: 0 },
				to: { row: 0, col: 0 },
				split: { kind: "delimited", delimiters: " ", consecutive: false, qualifier: "" }
			})
		)
		expect(await saved(opened)).toBe("a,b\r\nc\r\n")
		opened.session.close()
	})

	it.each<[string, string, string, SheetCommand]>([
		[
			"removes duplicates",
			"1,a,x\n1,a,x\n2,b,y\n",
			"1,a,x\n2,b,y\n",
			{
				type: "data.removeDuplicates",
				sheet: 0,
				range: { startRow: 0, startCol: 0, endRow: 2, endCol: 2 },
				header: false,
				columns: [0, 1, 2]
			}
		],
		[
			"splits a column",
			"p q,,y\nr t,,w\n",
			"p,q,y\nr,t,w\n",
			{
				type: "data.textToColumns",
				sheet: 0,
				range: { startRow: 0, startCol: 0, endRow: 1, endCol: 0 },
				to: { row: 0, col: 0 },
				split: { kind: "delimited", delimiters: " ", consecutive: false, qualifier: "" }
			}
		]
	])("%s again as it did after a later column delete was undone", async (_, source, changed, command) => {
		const opened = await open(source)
		const { session } = opened

		ok(await session.command(command))
		expect(await saved(opened)).toBe(changed)
		ok(await session.command({ type: "axis.delete", sheet: 0, axis: "cols", at: 1, count: 1 }))

		const deleted = await saved(opened)

		ok(await session.undo())
		ok(await session.undo())
		expect(await saved(opened)).toBe(source)
		ok(await session.redo())
		expect(await saved(opened)).toBe(changed)
		ok(await session.redo())
		expect(await saved(opened)).toBe(deleted)
		session.close()
	})

	it("refuses a destination whose rows run past the end of the file, saying so", async () => {
		const opened = await open("a b\r\nc d\r\n")
		const refused = await opened.session.command({
			type: "data.textToColumns",
			sheet: 0,
			range: { startRow: 0, startCol: 0, endRow: 1, endCol: 0 },
			to: { row: 1, col: 2 },
			split: { kind: "delimited", delimiters: " ", consecutive: false, qualifier: "" }
		})

		expect(refused.ok ? null : refused.refusal).toEqual({ reason: "tooLarge", detail: "pastEnd" })
		opened.session.close()
	})
})
