import { describe, expect, it } from "vitest"
import { changeOf, openFixture } from "./sheetSessionFixtures"
import { edited, relationship, rows } from "./xlsxRefsFixtures"

// A hyperlink's location is a place in this workbook, which structure edits move, unless its relationship leaves the
// workbook: it is then the target's own fragment, left as written.

const external = (id: string, target: string): string => `${relationship(id, "hyperlink", target).slice(0, -2)} TargetMode="External"/>`

describe("structure edits and hyperlink locations", () => {
	const body =
		'<sheetData><row r="5"><c r="A5"><v>1</v></c></row></sheetData>' +
		'<hyperlinks><hyperlink ref="A5" r:id="rId1" location="L42"/><hyperlink ref="A6" r:id="rId1" location="Data!A5"/>' +
		'<hyperlink ref="A7" location="Data!L42"/><hyperlink ref="A8" location="L42"/></hyperlinks>'
	const fixture = { sheets: [{ name: "Data", body, rels: external("rId1", "https://example.com/file") }] }

	it("moves the link and keeps a web address's fragment when rows are inserted", async () => {
		const { sheet } = await edited(fixture, rows("insert", 0), ["hyperlinks"])

		expect(sheet).toContain('<hyperlink ref="A6" r:id="rId1" location="L42"/>')
		expect(sheet).toContain('<hyperlink ref="A7" r:id="rId1" location="Data!A5"/>')
		expect(sheet).toContain('<hyperlink ref="A8" location="Data!L43"/>')
		expect(sheet).toContain('<hyperlink ref="A9" location="L43"/>')
	})

	it("keeps a fragment reading as a reference to the sheet when the sheet is renamed", async () => {
		const { sheet } = await edited(fixture, workbook => ({ kind: "renameSheet", sheet: workbook.sheets[0]?.id ?? 0, name: "New" }), [
			"hyperlinks"
		])

		expect(sheet).toContain('<hyperlink ref="A6" r:id="rId1" location="Data!A5"/>')
		expect(sheet).toContain('<hyperlink ref="A7" location="&apos;New&apos;!L42"/>')
	})
})

describe("structure edits and links inside the workbook that have a relationship", () => {
	// By the relationship's target: a "#" of its own, the location's text, that text from before an edit, a sheet name
	// in quotes, none. The last is an address that ends as a reference does.
	const TARGETS = ["#Data!A5", "Data!A5", "Data!A3", "&apos;Data&apos;!$A$5:$B$6", null, "https://example.com/x!A5"]
	const body = `<sheetData><row r="5"><c r="A5"><v>1</v></c></row></sheetData><hyperlinks>${TARGETS.map(
		(_, k) => `<hyperlink ref="C${String(k + 1)}" r:id="rId${String(k + 1)}" location="Data!A5"/>`
	).join("")}</hyperlinks>`
	const fixture = {
		sheets: [
			{
				name: "Data",
				body,
				rels: TARGETS.map((target, k) => (target === null ? "" : external(`rId${String(k + 1)}`, target))).join("")
			}
		]
	}
	const locations = (sheet: string): (string | undefined)[] => Array.from(sheet.matchAll(/ location="([^"]*)"/g), match => match[1])

	it("moves their locations when rows are inserted", async () => {
		const { sheet } = await edited(fixture, rows("insert", 0), ["hyperlinks"])

		expect(locations(sheet)).toEqual(["Data!A6", "Data!A6", "Data!A6", "Data!A6", "Data!A6", "Data!A5"])
	})

	it("renames the sheet in their locations", async () => {
		const { sheet } = await edited(fixture, workbook => ({ kind: "renameSheet", sheet: workbook.sheets[0]?.id ?? 0, name: "New" }), [
			"hyperlinks"
		])
		const renamed = "&apos;New&apos;!A5"

		expect(locations(sheet)).toEqual([renamed, renamed, renamed, renamed, renamed, "Data!A5"])
	})

	it("renames the defined name in a location the relationship repeats, which then goes", async () => {
		const names = '<definedNames><definedName name="Rates">Data!$A$5</definedName></definedNames>'
		const links = '<hyperlinks><hyperlink ref="A1" r:id="rId1" location="Rates"/><hyperlink ref="A2" location="Rates"/></hyperlinks>'
		const { sheet } = await edited(
			{
				sheets: [{ name: "Data", body: `<sheetData/>${links}`, rels: external("rId1", "Rates") }],
				workbookTail: names
			},
			workbook => ({ kind: "renameName", sheet: workbook.sheets[0]?.id ?? 0, scope: null, from: "Rates", to: "Costs" }),
			["hyperlinks"]
		)

		expect(sheet).toContain('<hyperlink ref="A1" location="Costs"/><hyperlink ref="A2" location="Costs"/>')
	})

	it("gives a link its place where its relationship alone holds one that moves", async () => {
		const links =
			'<hyperlinks><hyperlink ref="C1" r:id="rId1"/><hyperlink ref="C2" r:id="rId2"/><hyperlink ref="C3" r:id="rId3"/></hyperlinks>'
		const { sheet } = await edited(
			{
				sheets: [
					{
						name: "Data",
						body: `<sheetData/>${links}`,
						rels: external("rId1", "#Data!B5") + external("rId2", "#Data!B2") + external("rId3", "https://example.com/#B5")
					}
				]
			},
			rows("insert", 3),
			["hyperlinks"]
		)

		expect(sheet).toContain(
			'<hyperlinks><hyperlink ref="C1" location="Data!B6"/><hyperlink ref="C2" r:id="rId2"/><hyperlink ref="C3" r:id="rId3"/></hyperlinks>'
		)
	})

	it("go to the cell where it now is after a row insert and a cut", async () => {
		const link = '<hyperlinks><hyperlink ref="A1" r:id="rId1" location="Two!B4"/></hyperlinks>'
		const rels = external("rId1", "Two!B4")
		const { session, info } = await openFixture({
			sheets: [
				{ name: "One", body: `<sheetData/>${link}`, rels },
				{ name: "Two", body: `<sheetData><row r="4"><c r="B4"><v>9</v></c></row></sheetData>${link}`, rels }
			]
		})
		const sheets = info.sheets.map(({ id }) => id)
		const two = sheets[1] ?? 0
		const cell = (row: number, col: number) => ({ startRow: row, startCol: col, endRow: row, endCol: col })
		// Where the two links go, the one on Two in row `row`.
		const places = (row: number) =>
			Promise.all(sheets.map(async (sheet, k) => (await session.query("link.get", { sheet, row: k * row, col: 0 }))?.place))
		const both = (row: number, col: number) => sheets.map(() => ({ sheet: two, range: cell(row, col) }))

		expect(await places(0)).toEqual(both(3, 1))

		changeOf(await session.command({ type: "axis.insert", sheet: two, axis: "rows", at: 0, count: 1 }))
		expect(await places(1)).toEqual(both(4, 1))

		const copy = await session.query("copy", { sheet: two, range: cell(4, 1), cut: true })

		if (!("clip" in copy)) throw new Error("copy refused")

		changeOf(await session.command({ type: "clipboard.paste", sheet: two, at: { row: 4, col: 3 }, text: copy.text, clip: copy.clip }))
		expect(await places(1)).toEqual(both(4, 3))
		session.close()
	})
})
