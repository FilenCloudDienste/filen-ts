import { describe, expect, it } from "vitest"
import { CellFlag, SHEET_MAX_ROWS, type SheetRange } from "../core/sheet/protocol"
import { hyperlinkArguments, stringLiteral } from "../core/xlsx/hyperlinks/location"
import { subtract } from "../core/xlsx/hyperlinks/links"
import { SML, buildFixture, firstTile, savedBytes, tileEntry } from "./sheetSessionFixtures"
import { changeOf, entries, openAnnotated, range, refusalOf, settle } from "./sheetNotesFixtures"
import { TYPES, relationship } from "./xlsxRefsFixtures"

// Hyperlinks: their flag, where they go (external targets, places in the workbook, HYPERLINK formulas), and their
// edits through the hyperlinks section and external relationships, saved through the gate.

const R = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"

const LINKS = buildFixture({
	sheets: [
		{
			name: "One",
			body:
				'<sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>site</t></is></c><c r="B1" t="inlineStr"><is><t>jump</t></is></c>' +
				'<c r="C1" t="str"><f>HYPERLINK("https://example.com/x","go")</f><v>go</v></c>' +
				'<c r="D1" t="str"><f>HYPERLINK("#\'Sheet Two\'!B3")</f><v>#\'Sheet Two\'!B3</v></c>' +
				'<c r="E1" t="str"><f>HYPERLINK(F1,"via")</f><v>via</v></c><c r="F1" t="inlineStr"><is><t>mailto:a@b.c</t></is></c></row></sheetData>' +
				'<hyperlinks><hyperlink ref="A1:A3" r:id="rId1" tooltip="Example" display="site"/><hyperlink ref="B1" location="\'Sheet Two\'!A2"/></hyperlinks>',
			rels: `<Relationship Id="rId1" Type="${R}/hyperlink" Target="https://example.com/" TargetMode="External"/>`
		},
		{ name: "Sheet Two", body: "<sheetData/>" }
	],
	workbookTail: "<definedNames><definedName name=\"Target\">'Sheet Two'!$C$4:$D$5</definedName></definedNames>"
})

describe("hyperlinks", () => {
	it("flags linked cells and HYPERLINK formulas, and says where each goes", async () => {
		const { session, sheets } = await openAnnotated(LINKS)
		const sheet = sheets[0] ?? 0
		const tile = await firstTile(session, sheet)

		for (const col of [0, 1, 2, 3, 4]) expect((tileEntry(tile, 0, col)?.flags ?? 0) & CellFlag.HYPERLINK).toBe(CellFlag.HYPERLINK)

		expect((tileEntry(tile, 0, 5)?.flags ?? 0) & CellFlag.HYPERLINK).toBe(0)
		expect(await session.query("link.get", { sheet, row: 1, col: 0 })).toEqual({
			url: "https://example.com/",
			location: null,
			place: null,
			tooltip: "Example",
			display: "site",
			range: range(0, 0, 2, 0),
			formula: false
		})
		expect((await session.query("link.get", { sheet, row: 0, col: 1 }))?.place).toEqual({ sheet: sheets[1], range: range(1, 0) })
		expect(await session.query("link.get", { sheet, row: 0, col: 2 })).toMatchObject({ url: "https://example.com/x", formula: true })
		expect(await session.query("link.get", { sheet, row: 0, col: 3 })).toMatchObject({
			url: null,
			location: "'Sheet Two'!B3",
			place: { sheet: sheets[1], range: range(2, 1) }
		})
		expect(await session.query("link.get", { sheet, row: 0, col: 4 })).toMatchObject({ url: "mailto:a@b.c", formula: true })
		expect(await session.query("link.get", { sheet, row: 0, col: 5 })).toBeNull()
		session.close()
	})

	it("inserts an external link with its relationship, the text and the hyperlink look, and undoes to the source", async () => {
		const { session, sheets } = await openAnnotated(LINKS)
		const sheet = sheets[1] ?? 0

		changeOf(
			await session.command({
				type: "link.set",
				sheet,
				ranges: [range(1, 1)],
				target: { url: "https://filen.io/a?b=1&c" },
				text: "Filen",
				tooltip: "Go"
			})
		)

		const files = entries(await savedBytes(session))
		const id = /Id="(rId\d+)" Type="[^"]*\/hyperlink" Target="https:\/\/filen\.io\/a\?b=1&amp;c" TargetMode="External"/.exec(
			files["xl/worksheets/_rels/sheet2.xml.rels"] ?? ""
		)?.[1]

		expect(id).toBeDefined()
		expect(files["xl/worksheets/sheet2.xml"]).toContain(
			`<hyperlinks><hyperlink ref="B2" xmlns:r="${R}" r:id="${id ?? ""}" tooltip="Go" display="Filen"/></hyperlinks>`
		)
		expect(files["xl/worksheets/sheet2.xml"]).toMatch(/<c r="B2" s="(\d+)" t="s"><v>\d+<\/v><\/c>/)
		expect(files["xl/styles.xml"]).toContain('<font><u/><sz val="11"/><color theme="10"/><name val="Calibri"/></font>')

		const tile = await firstTile(session, sheet)

		expect(tileEntry(tile, 1, 1)?.text).toBe("Filen")
		expect((tileEntry(tile, 1, 1)?.flags ?? 0) & CellFlag.HYPERLINK).toBe(CellFlag.HYPERLINK)

		changeOf(await session.undo())
		expect(await savedBytes(session)).toEqual(LINKS)
		session.close()
	})

	it("links to a place in the workbook by reference or defined name, and refuses one that names nothing", async () => {
		const { session, sheets } = await openAnnotated(LINKS)
		const sheet = sheets[1] ?? 0

		changeOf(await session.command({ type: "link.set", sheet, ranges: [range(0, 0)], target: { location: "Target" } }))
		expect((await session.query("link.get", { sheet, row: 0, col: 0 }))?.place).toEqual({ sheet, range: range(3, 2, 4, 3) })
		expect(
			refusalOf(await session.command({ type: "link.set", sheet, ranges: [range(0, 1)], target: { location: "Nowhere!A1" } }))
		).toBe("linkTarget")
		session.close()
	})

	it("reads a name's relative references from the link's cell", async () => {
		// Total and Site as typed at D5 for A1:A10 and A1: a file keeps them as read from A1.
		const { session, sheets } = await openAnnotated(
			buildFixture({
				sheets: [
					{
						name: "Data",
						body:
							'<sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>https://example.com/one</t></is></c></row>' +
							'<row r="2"><c r="B2" t="inlineStr"><is><t>https://example.com/two</t></is></c></row>' +
							'<row r="5"><c r="D5" t="str"><f>HYPERLINK("#Total","go")</f><v>go</v></c><c r="E5" t="str"><f>HYPERLINK("#Fixed","go")</f><v>go</v></c></row>' +
							'<row r="6"><c r="E6" t="str"><f>HYPERLINK(Site,"go")</f><v>go</v></c></row></sheetData>' +
							'<hyperlinks><hyperlink ref="D6:E7" location="Again"/></hyperlinks>'
					}
				],
				workbookTail:
					'<definedNames><definedName name="Again">Total</definedName><definedName name="Fixed">Data!$A$1:$A$10</definedName>' +
					'<definedName name="Site">Data!XFB1048573</definedName><definedName name="Total">Data!XFB1048573:XFB6</definedName></definedNames>'
			})
		)
		const sheet = sheets[0] ?? 0
		const place = async (row: number, col: number) => (await session.query("link.get", { sheet, row, col }))?.place

		expect(await place(4, 3)).toEqual({ sheet, range: range(0, 0, 9, 0) })
		expect(await place(4, 4)).toEqual({ sheet, range: range(0, 0, 9, 0) })
		// Through a name that names another, from the cell of the link's range asked about.
		expect(await place(5, 3)).toEqual({ sheet, range: range(1, 0, 10, 0) })
		expect(await place(6, 4)).toEqual({ sheet, range: range(2, 1, 11, 1) })

		changeOf(await session.command({ type: "link.remove", sheet, ranges: [range(5, 4)] }))
		expect(await session.query("link.get", { sheet, row: 5, col: 4 })).toMatchObject({ url: "https://example.com/two", formula: true })

		changeOf(await session.command({ type: "link.set", sheet, ranges: [range(5, 5)], target: { location: "Total" } }))
		expect(await place(5, 5)).toEqual({ sheet, range: range(1, 2, 10, 2) })
		session.close()
	})

	it("reads a built-in name's references where they say, whatever the link's cell", async () => {
		const { session, sheets } = await openAnnotated(
			buildFixture({
				sheets: [
					{
						name: "Data",
						body:
							'<sheetData><row r="5"><c r="E5" t="str"><f>HYPERLINK("#_xlnm.Print_Area","go")</f><v>go</v></c></row></sheetData>' +
							'<hyperlinks><hyperlink ref="D5" location="_xlnm.Print_Area"/></hyperlinks>'
					}
				],
				workbookTail: '<definedNames><definedName name="_xlnm.Print_Area" localSheetId="0">Data!A1:C10</definedName></definedNames>'
			})
		)
		const sheet = sheets[0] ?? 0

		for (const col of [3, 4])
			expect((await session.query("link.get", { sheet, row: 4, col }))?.place).toEqual({ sheet, range: range(0, 0, 9, 2) })

		session.close()
	})

	it("refuses targets the shared link policy blocks", async () => {
		const { session, sheets } = await openAnnotated(LINKS)
		const sheet = sheets[1] ?? 0

		for (const url of ["javascript:alert(1)", "java\tscript:x", "https:/nohost", "file:///etc/passwd", " "])
			expect(refusalOf(await session.command({ type: "link.set", sheet, ranges: [range(0, 0)], target: { url } }))).toBe("linkTarget")

		session.close()
	})

	it("replaces part of a link: the rest keeps its target, the cut piece gets the new one", async () => {
		const { session, sheets } = await openAnnotated(LINKS)
		const sheet = sheets[0] ?? 0

		changeOf(await session.command({ type: "link.set", sheet, ranges: [range(1, 0)], target: { location: "B1" } }))

		const xml = entries(await savedBytes(session))["xl/worksheets/sheet1.xml"] ?? ""

		expect(xml).toContain(
			'<hyperlink ref="A1" r:id="rId1" tooltip="Example" display="site"/><hyperlink ref="A3" r:id="rId1" tooltip="Example" display="site"/>'
		)
		expect(xml).toContain('<hyperlink ref="A2" location="B1"/>')
		session.close()
	})

	it("removes links with their relationship and look; a link partly removed keeps the rest", async () => {
		const { session, sheets } = await openAnnotated(LINKS)
		const sheet = sheets[0] ?? 0

		changeOf(await session.command({ type: "link.remove", sheet, ranges: [range(0, 0, 0, 1)] }))

		let files = entries(await savedBytes(session))

		expect(files["xl/worksheets/sheet1.xml"]).toContain(
			'<hyperlinks><hyperlink ref="A2:A3" r:id="rId1" tooltip="Example" display="site"/></hyperlinks>'
		)
		expect((tileEntry(await firstTile(session, sheet), 0, 1)?.flags ?? 0) & CellFlag.HYPERLINK).toBe(0)

		changeOf(await session.command({ type: "link.remove", sheet, ranges: [range(0, 0, 9, 0)] }))
		files = entries(await savedBytes(session))
		expect(files["xl/worksheets/sheet1.xml"]).not.toContain("<hyperlinks")
		expect(files["xl/worksheets/_rels/sheet1.xml.rels"] ?? "").not.toContain("example.com")
		// HYPERLINK formulas are their formulas' to change.
		expect((tileEntry(await firstTile(session, sheet), 0, 2)?.flags ?? 0) & CellFlag.HYPERLINK).toBe(CellFlag.HYPERLINK)

		changeOf(await session.undo())
		changeOf(await session.undo())
		expect(await savedBytes(session)).toEqual(LINKS)
		session.close()
	})

	it("flags a wide link's cells in a far tile, and a HYPERLINK formula typed after the first tiles", async () => {
		const { session, sheets } = await openAnnotated(LINKS)
		const sheet = sheets[1] ?? 0

		await firstTile(session, sheet)
		changeOf(await session.command({ type: "link.set", sheet, ranges: [range(0, 0, 9999, 3)], target: { url: "https://filen.io/" } }))
		changeOf(
			await session.command({
				type: "cells.set",
				sheet,
				cells: { rows: Uint32Array.of(5000), cols: Uint16Array.of(2), inputs: ["x"] }
			})
		)

		const far = (await session.tiles(sheet, Uint32Array.of(78, 0))).tiles[0]

		expect(far === undefined ? 0 : (tileEntry(far, 5000, 2)?.flags ?? 0) & CellFlag.HYPERLINK).toBe(CellFlag.HYPERLINK)

		changeOf(
			await session.command({
				type: "cells.set",
				sheet,
				cells: { rows: Uint32Array.of(0), cols: Uint16Array.of(9), inputs: ['=HYPERLINK("https://filen.io/b")'] }
			})
		)
		expect((tileEntry(await firstTile(session, sheet), 0, 9)?.flags ?? 0) & CellFlag.HYPERLINK).toBe(CellFlag.HYPERLINK)
		expect(await session.query("link.get", { sheet, row: 0, col: 9 })).toMatchObject({ url: "https://filen.io/b", formula: true })
		session.close()
	})

	it("puts back a link it added and removed, with its relationship's id, on undo and redo", async () => {
		const { session, sheets } = await openAnnotated(LINKS)
		const sheet = sheets[1] ?? 0

		changeOf(await session.command({ type: "link.set", sheet, ranges: [range(0, 0)], target: { url: "https://filen.io/a" } }))

		const added = entries(await savedBytes(session))

		changeOf(await session.command({ type: "link.remove", sheet, ranges: [range(0, 0)] }))
		expect(entries(await savedBytes(session))["xl/worksheets/_rels/sheet2.xml.rels"] ?? "").not.toContain("filen.io")
		changeOf(await session.undo())
		expect(entries(await savedBytes(session))["xl/worksheets/_rels/sheet2.xml.rels"]).toBe(added["xl/worksheets/_rels/sheet2.xml.rels"])
		expect(entries(await savedBytes(session))["xl/worksheets/sheet2.xml"]).toBe(added["xl/worksheets/sheet2.xml"])
		changeOf(await session.redo())
		changeOf(await session.undo())
		changeOf(await session.undo())
		expect(await savedBytes(session)).toEqual(LINKS)
		session.close()
	})

	it("gives two links to one URL their own relationships back through undo and redo", async () => {
		const { session, sheets } = await openAnnotated(LINKS)
		const sheet = sheets[1] ?? 0

		for (const col of [0, 1])
			changeOf(await session.command({ type: "link.set", sheet, ranges: [range(0, col)], target: { url: "https://filen.io/same" } }))

		changeOf(await session.undo())
		changeOf(await session.undo())
		changeOf(await session.redo())
		changeOf(await session.redo())

		const files = entries(await savedBytes(session))
		const ids = [...(files["xl/worksheets/sheet2.xml"] ?? "").matchAll(/<hyperlink [^>]*r:id="([^"]+)"/g)].map(match => match[1])
		const related = [
			...(files["xl/worksheets/_rels/sheet2.xml.rels"] ?? "").matchAll(/<Relationship [^>]*Id="([^"]+)"[^>]*\/hyperlink"/g)
		].map(match => match[1])

		expect(ids).toHaveLength(2)
		expect([...ids].sort()).toEqual([...related].sort())
		expect(await session.query("link.get", { sheet, row: 0, col: 1 })).toMatchObject({ url: "https://filen.io/same" })
		session.close()
	})

	it("declares the relationships prefix for every link it adds to a sheet whose root does not", async () => {
		const bare = buildFixture({
			sheets: [
				{
					name: "One",
					xml: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<worksheet xmlns="${SML}"><sheetData/></worksheet>`
				}
			]
		})
		const { session, sheets } = await openAnnotated(bare)
		const sheet = sheets[0] ?? 0

		for (const row of [0, 2, 4])
			changeOf(
				await session.command({
					type: "link.set",
					sheet,
					ranges: [range(row, 2)],
					target: { url: `https://filen.io/${String(row)}` }
				})
			)

		const sheetXml = entries(await savedBytes(session))["xl/worksheets/sheet1.xml"] ?? ""
		const links = [...sheetXml.matchAll(/<hyperlink [^>]*\/>/g)].map(match => match[0])

		expect(links).toHaveLength(3)

		for (const link of links) expect(link).toContain(`xmlns:r="${R}" r:id="`)

		changeOf(await session.command({ type: "link.remove", sheet, ranges: [range(0, 2)] }))
		changeOf(await session.command({ type: "sheet.duplicate", sheet }))

		const files = entries(await savedBytes(session))
		const copyIds = new Set([...(files["xl/worksheets/_rels/sheet2.xml.rels"] ?? "").matchAll(/Id="(rId\d+)"/g)].map(match => match[1]))
		const copyLinks = [...(files["xl/worksheets/sheet2.xml"] ?? "").matchAll(/<hyperlink [^>]*r:id="(rId\d+)"/g)].map(match => match[1])

		expect(copyLinks).toHaveLength(2)

		for (const id of copyLinks) expect(copyIds.has(id)).toBe(true)

		session.close()
	})

	it("reads HYPERLINK's arguments and string literals as written", () => {
		expect(hyperlinkArguments('HYPERLINK("a,b", IF(A1,"x","y"))')).toEqual(['"a,b"', 'IF(A1,"x","y")'])
		expect(hyperlinkArguments("_xlfn.HYPERLINK({1,2})")).toEqual(["{1,2}"])
		expect(hyperlinkArguments('HYPERLINK("a")&"b"')).toBeNull()
		expect(hyperlinkArguments("SUM(A1)")).toBeNull()
		expect(hyperlinkArguments("HYPERLINK(Table1[[#This Row],[URL]])")).toEqual(["Table1[[#This Row],[URL]]"])
		expect(hyperlinkArguments("HYPERLINK( 'My, Data'!A1 , \"Open\" )")).toEqual(["'My, Data'!A1", '"Open"'])
		expect(hyperlinkArguments("=HYPERLINK('Plan (old'!A1,\"Open\") ")).toEqual(["'Plan (old'!A1", '"Open"'])
		expect(hyperlinkArguments("HYPERLINK('It''s, x'!A1)&\"b\"")).toBeNull()
		expect(stringLiteral('"say ""hi"""')).toBe('say "hi"')
		expect(stringLiteral("A1")).toBeNull()
		expect(subtract(range(0, 0, 4, 4), range(1, 1, 2, 2))).toEqual([
			range(0, 0, 0, 4),
			range(3, 0, 4, 4),
			range(1, 0, 2, 0),
			range(1, 3, 2, 4)
		])
	})
})

// A sheet of one linked cell a row, and the sheets and names the links are to.
const linked = (locations: readonly string[]): Uint8Array =>
	buildFixture({
		sheets: [
			{
				name: "One",
				body: `<sheetData/><hyperlinks>${locations.map((location, k) => `<hyperlink ref="A${String(k + 1)}" location="${location}"/>`).join("")}</hyperlinks>`
			},
			{ name: "Two", body: "<sheetData/>" },
			{ name: "My Sheet", body: "<sheetData/>" }
		],
		workbookTail:
			"<definedNames>" +
			'<definedName name="_xlnm.Print_Area" localSheetId="1">Two!$A$1:$C$3</definedName>' +
			'<definedName name="Local" localSheetId="0">One!$C$5</definedName>' +
			'<definedName name="Total">Two!$D$4</definedName>' +
			'<definedName name="Whole">Two!$B:$B</definedName>' +
			'<definedName name="YTD2024">Two!$C$7</definedName>' +
			"</definedNames>"
	})

describe("a place in the workbook", () => {
	const ROWS = 1_048_575
	const COLS = 16_383

	it("is whole columns and rows, a sheet's own name, and a built-in name as Excel shows it", async () => {
		const places: readonly (readonly [string, number, ReturnType<typeof range> | null])[] = [
			["Two!B:B", 1, range(0, 1, ROWS, 1)],
			["Two!$C:$B", 1, range(0, 1, ROWS, 2)],
			["3:3", 0, range(2, 0, 2, COLS)],
			["Whole", 1, range(0, 1, ROWS, 1)],
			["One!Local", 0, range(4, 2)],
			["one!LOCAL", 0, range(4, 2)],
			["Two!Print_Area", 1, range(0, 0, 2, 2)],
			["Two!_xlnm.Print_Area", 1, range(0, 0, 2, 2)],
			// The name is not that sheet's own.
			["Two!Local", 1, null],
			["Two!Total", 1, null],
			["Two!0:3", 1, null],
			["Two!B:3", 1, null],
			// As written by other programs.
			["My Sheet!A2", 2, range(1, 0)],
			["#Two!A2", 1, range(1, 0)]
		]
		const { session, sheets } = await openAnnotated(linked(places.map(([location]) => location)))

		for (const [row, [location, sheet, expected]] of places.entries())
			expect((await session.query("link.get", { sheet: sheets[0] ?? 0, row, col: 0 }))?.place, location).toEqual(
				expected === null ? null : { sheet: sheets[sheet], range: expected }
			)

		session.close()
	})

	it("ends at the sheet's last cell: text past it is a name or nothing", async () => {
		const { session, sheets } = await openAnnotated(linked(["YTD2024", "Two!ZZZ1", "Two!A2000000", "Two!XFE:XFE", "Two!XFD1048576"]))
		const sheet = sheets[0] ?? 0
		const place = async (row: number) => (await session.query("link.get", { sheet, row, col: 0 }))?.place

		expect(await place(0)).toEqual({ sheet: sheets[1], range: range(6, 2) })
		expect(await place(1)).toBeNull()
		expect(await place(2)).toBeNull()
		expect(await place(3)).toBeNull()
		expect(await place(4)).toEqual({ sheet: sheets[1], range: range(ROWS, COLS) })

		for (const location of ["Two!ZZZ1", "Two!A2000000", "ZZZ1"])
			expect(
				refusalOf(await session.command({ type: "link.set", sheet, ranges: [range(9, 0)], target: { location } })),
				location
			).toBe("linkTarget")

		for (const location of ["Two!B:B", "One!Local"])
			changeOf(await session.command({ type: "link.set", sheet, ranges: [range(9, 0)], target: { location } }))

		session.close()
	})
})

describe("a web link whose fragment is its location", () => {
	const TARGETS: readonly (readonly [string, string, string])[] = [
		["https://example.com/page", "section", "https://example.com/page#section"],
		// One that reads as a cell or a name of the workbook.
		["https://example.com/page", "A1", "https://example.com/page#A1"],
		["https://example.com/page", "Target", "https://example.com/page#Target"],
		["https://example.com/page", "#top", "https://example.com/page#top"],
		["https://example.com/page", "my part", "https://example.com/page#my%20part"],
		["https://example.com/page", "", "https://example.com/page"],
		["https://example.com/page#a", "b", "https://example.com/page#a"]
	]
	// Relationships that repeat the link's own location.
	const REPEATED: readonly (readonly [string, SheetRange])[] = [
		["Target", range(3, 2)],
		["One!Target", range(3, 2)],
		["One!Own.Name", range(4, 2)],
		["B5", range(4, 1)],
		["B5:B5", range(4, 1)],
		["One!B:B", { startRow: 0, startCol: 1, endRow: SHEET_MAX_ROWS - 1, endCol: 1 }],
		["B:B", { startRow: 0, startCol: 1, endRow: SHEET_MAX_ROWS - 1, endCol: 1 }]
	]
	const fixture = buildFixture({
		sheets: [
			{
				name: "One",
				body: `<sheetData/><hyperlinks>${REPEATED.map(
					([target], k) => `<hyperlink ref="C${String(k + 1)}" r:id="rId${String(k + 50)}" location="${target}"/>`
				).join("")}${TARGETS.map(
					([, location], k) => `<hyperlink ref="A${String(k + 1)}" r:id="rId${String(k + 1)}" location="${location}"/>`
				).join(
					""
				)}<hyperlink ref="B1" r:id="rId99" location="B3"/><hyperlink ref="B2" r:id="rId98" location="B4"/><hyperlink ref="B3" r:id="rId97" location="One!B5"/></hyperlinks>`,
				rels:
					REPEATED.map(
						([target], k) =>
							`<Relationship Id="rId${String(k + 50)}" Type="${R}/hyperlink" Target="${target}" TargetMode="External"/>`
					).join("") +
					TARGETS.map(
						([target], k) =>
							`<Relationship Id="rId${String(k + 1)}" Type="${R}/hyperlink" Target="${target}" TargetMode="External"/>`
					).join("") +
					`<Relationship Id="rId98" Type="${R}/hyperlink" Target="#B4" TargetMode="External"/><Relationship Id="rId97" Type="${R}/hyperlink" Target="One!B5" TargetMode="External"/>`
			}
		],
		workbookTail:
			'<definedNames><definedName name="Own.Name" localSheetId="0">One!$C$5</definedName><definedName name="Target">One!$C$4</definedName>' +
			'<definedName name="Target" localSheetId="0">One!$C$4</definedName></definedNames>'
	})

	it("goes to the address with its fragment", async () => {
		const { session, sheets } = await openAnnotated(fixture)
		const sheet = sheets[0] ?? 0

		for (const [row, [, location, url]] of TARGETS.entries())
			expect(await session.query("link.get", { sheet, row, col: 0 }), location).toMatchObject({ url, location: null, place: null })

		session.close()
	})

	it("stays a place where its relationship is missing or names this workbook", async () => {
		const { session, sheets } = await openAnnotated(fixture)
		const sheet = sheets[0] ?? 0

		expect(await session.query("link.get", { sheet, row: 0, col: 1 })).toMatchObject({
			url: null,
			location: "B3",
			place: { sheet, range: range(2, 1) }
		})
		expect(await session.query("link.get", { sheet, row: 1, col: 1 })).toMatchObject({
			url: null,
			place: { sheet, range: range(3, 1) }
		})
		expect(await session.query("link.get", { sheet, row: 2, col: 1 })).toMatchObject({
			url: null,
			place: { sheet, range: range(4, 1) }
		})

		for (const [row, [location, at]] of REPEATED.entries())
			expect(await session.query("link.get", { sheet, row, col: 2 }), location).toMatchObject({
				url: null,
				location,
				place: { sheet, range: at }
			})

		session.close()
	})

	it("is an address where its relationship and location are the same one", async () => {
		const url = "https://example.com/page"
		const { session, sheets } = await openAnnotated({
			sheets: [
				{
					name: "One",
					body: `<sheetData/><hyperlinks><hyperlink ref="A1" r:id="rId1" location="${url}"/></hyperlinks>`,
					rels: `<Relationship Id="rId1" Type="${R}/hyperlink" Target="${url}" TargetMode="External"/>`
				}
			]
		})

		expect(await session.query("link.get", { sheet: sheets[0] ?? 0, row: 0, col: 0 })).toMatchObject({
			url,
			location: null,
			place: null
		})
		session.close()
	})

	it("is a place its relationship alone names", async () => {
		const { session, sheets } = await openAnnotated({
			sheets: [
				{
					name: "One",
					body: '<sheetData/><hyperlinks><hyperlink ref="A1" r:id="rId1"/></hyperlinks>',
					rels: `<Relationship Id="rId1" Type="${R}/hyperlink" Target="#Two!B5" TargetMode="External"/>`
				},
				{ name: "Two", body: "<sheetData/>" }
			]
		})

		expect(await session.query("link.get", { sheet: sheets[0] ?? 0, row: 0, col: 0 })).toMatchObject({
			url: null,
			location: "Two!B5",
			place: { sheet: sheets[1], range: range(4, 1) }
		})
		session.close()
	})
})

describe("a HYPERLINK formula", () => {
	const text = (ref: string, value: string): string => `<c r="${ref}" t="inlineStr"><is><t>${value}</t></is></c>`
	const formula = (ref: string, content: string, value: string): string => `<c r="${ref}" t="str"><f>${content}</f><v>${value}</v></c>`

	it("goes to the address its row of a table holds, with a friendly name or without", async () => {
		const { session, sheets } = await openAnnotated({
			sheets: [
				{
					name: "One",
					body:
						`<sheetData><row r="1">${["URL, x", "Open", "Name"].map((name, k) => text(`${"ABC"[k] ?? ""}1`, name)).join("")}</row>` +
						[2, 3]
							.map(
								row =>
									`<row r="${String(row)}">${text(`A${String(row)}`, `https://example.com/${String(row)}`)}` +
									`${formula(`B${String(row)}`, "HYPERLINK(Links[[#This Row],[URL, x]])", `https://example.com/${String(row)}`)}` +
									`${formula(`C${String(row)}`, 'HYPERLINK(Links[[#This Row],[URL, x]],"Open")', "Open")}</row>`
							)
							.join("") +
						`<row r="5">${formula("A5", 'HYPERLINK(Links[[#This Row],[URL, x]],"Open")', "#VALUE!")}</row></sheetData>` +
						'<tableParts count="1"><tablePart r:id="rId1"/></tableParts>',
					rels: relationship("rId1", "table", "../tables/table1.xml")
				}
			],
			parts: {
				"xl/tables/table1.xml": {
					text:
						`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<table xmlns="${SML}" id="1" name="Links" displayName="Links" ref="A1:C3"><autoFilter ref="A1:C3"/>` +
						'<tableColumns count="3"><tableColumn id="1" name="URL, x"/><tableColumn id="2" name="Open"/><tableColumn id="3" name="Name"/></tableColumns></table>',
					type: TYPES.table
				}
			}
		})
		const sheet = sheets[0] ?? 0

		await settle()

		for (const row of [1, 2])
			for (const col of [1, 2])
				expect(await session.query("link.get", { sheet, row, col })).toMatchObject({
					url: `https://example.com/${String(row + 1)}`,
					formula: true
				})

		// Past the table's rows.
		expect(await session.query("link.get", { sheet, row: 4, col: 0 })).toBeNull()
		session.close()
	})

	it("goes to the address on a sheet whose name holds a comma, a parenthesis or a letter past ASCII", async () => {
		const target = (value: string): string => `<sheetData><row r="1">${text("A1", value)}</row></sheetData>`
		const { session, sheets } = await openAnnotated({
			sheets: [
				{
					name: "One",
					body:
						`<sheetData><row r="1">${formula("A1", "HYPERLINK('My, Data'!A1,\"Open\")", "Open")}` +
						`${formula("B1", "HYPERLINK('Plan (old'!A1,\"Open\")", "Open")}` +
						`${formula("C1", 'HYPERLINK(Übersicht!A1,"Open")', "Open")}</row></sheetData>`
				},
				{ name: "My, Data", body: target("https://example.com/a") },
				{ name: "Plan (old", body: target("https://example.com/b") },
				{ name: "Übersicht", body: target("https://example.com/c") }
			]
		})

		await settle()
		expect(await session.query("link.get", { sheet: sheets[0] ?? 0, row: 0, col: 0 })).toMatchObject({ url: "https://example.com/a" })
		expect(await session.query("link.get", { sheet: sheets[0] ?? 0, row: 0, col: 1 })).toMatchObject({ url: "https://example.com/b" })
		expect(await session.query("link.get", { sheet: sheets[0] ?? 0, row: 0, col: 2 })).toMatchObject({ url: "https://example.com/c" })
		session.close()
	})
})
