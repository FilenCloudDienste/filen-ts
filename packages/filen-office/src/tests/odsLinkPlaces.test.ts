import { strFromU8, unzipSync } from "fflate"
import { describe, expect, it } from "vitest"
import { convertSheet } from "../core/ods/convert/index"
import type { SheetCommand } from "../core/sheet/protocol"
import { inThreadSheetHost } from "../dom/sheet/host"
import { odsBytes, table } from "./odsFixtures"
import { IMMEDIATE } from "./sheetSessionFixtures"
import { buildWorkbook } from "./xlsxReadFixtures"

// Links into an OpenDocument spreadsheet: the forms LibreOffice follows and the ones this writer has written, where each
// goes, and what a save and a conversion make of them.

const row = (content: string): string => `<table:table-row>${content}</table:table-row>`
const NUMBERS = [1, 2, 3, 4]
	.map(value =>
		row(
			`<table:table-cell office:value-type="float" office:value="${String(value)}"><text:p>${String(value)}</text:p></table:table-cell>`
		)
	)
	.join("")
const link = (href: string): string =>
	row(
		`<table:table-cell office:value-type="string"><text:p><text:a xlink:type="simple" xlink:href="${href}">go</text:a></text:p></table:table-cell>`
	)

const SHEETS = ["Links", "Two", "My Sheet", "It's", "Q1", "Rates"] as const

function source(hrefs: readonly string[]): Uint8Array {
	return odsBytes({
		body:
			table("Links", hrefs.map(link).join("")) +
			SHEETS.slice(1)
				.map(name => table(name.replace("'", "&apos;"), NUMBERS))
				.join("") +
			'<table:named-expressions><table:named-range table:name="Rates" table:base-cell-address="$Two.$A$1" table:cell-range-address="$Two.$C$3"/></table:named-expressions>'
	})
}

async function open(bytes: Uint8Array, kind: "ods" | "xlsx" = "ods") {
	const result = await inThreadSheetHost().open(bytes, { kind, slicing: IMMEDIATE }, () => undefined)

	if (result.kind !== "opened") throw new Error(result.kind)

	const { session, info } = result
	const ids = info.sheets.map(sheet => sheet.id)
	const place = async (at: number): Promise<string | null> => {
		const found = (await session.query("link.get", { sheet: ids[0] ?? 0, row: at, col: 0 }))?.place

		if (found === null || found === undefined) return null

		const { startRow, startCol, endRow, endCol } = found.range

		return `${SHEETS[ids.indexOf(found.sheet)] ?? "?"} ${[startRow, startCol, endRow, endCol].join(",")}`
	}

	return { session, ids, place }
}

const hrefsOf = (bytes: Uint8Array): string[] =>
	[...strFromU8(unzipSync(bytes)["content.xml"] ?? new Uint8Array(0)).matchAll(/xlink:href="(#[^"]*)"/g)].map(match =>
		(match[1] ?? "").replaceAll("&apos;", "'")
	)

const PLACES: readonly (readonly [string, string, string])[] = [
	["#Two", "Two 0,0,0,0", "'Two'!A1"],
	["#two", "Two 0,0,0,0", "'Two'!A1"],
	["#$Two", "Two 0,0,0,0", "'Two'!A1"],
	["#My%20Sheet", "My Sheet 0,0,0,0", "'My Sheet'!A1"],
	["#'My Sheet'", "My Sheet 0,0,0,0", "'My Sheet'!A1"],
	["#$'It''s'", "It's 0,0,0,0", "'It''s'!A1"],
	["#Two.A1", "Two 0,0,0,0", "'Two'!A1"],
	["#Two.A1:B3", "Two 0,0,2,1", "'Two'!A1:B3"],
	["#Two.A1:Two.B3", "Two 0,0,2,1", "'Two'!A1:B3"],
	["#$Two.$A$1:$Two.$B$3", "Two 0,0,2,1", "'Two'!$A$1:$B$3"],
	["#'It''s'.A1", "It's 0,0,0,0", "'It''s'!A1"],
	["#'It''s'.A1:'It''s'.B2", "It's 0,0,1,1", "'It''s'!A1:B2"],
	["#'My Sheet'.B2", "My Sheet 1,1,1,1", "'My Sheet'!B2"],
	["#My Sheet.A1", "My Sheet 0,0,0,0", "'My Sheet'!A1"],
	["#My%20Sheet.A1:My%20Sheet.B2", "My Sheet 0,0,1,1", "'My Sheet'!A1:B2"],
	["#It's.A1", "It's 0,0,0,0", "'It''s'!A1"],
	["#It's.A1:It's.B2", "It's 0,0,1,1", "'It''s'!A1:B2"],
	["#Two!A2", "Two 1,0,1,0", "Two!A2"],
	// A defined name and a cell go before a sheet of the same name.
	["#Rates", "Two 2,2,2,2", "Rates"],
	["#Q1", "Links 0,16,0,16", "Q1"]
]

describe("a link's place in an ODS", () => {
	it("is where LibreOffice goes, in the session and in an .xlsx made of the file", async () => {
		const bytes = source(PLACES.map(([href]) => href))
		const { session, place } = await open(bytes)

		for (const [k, [href, expected]] of PLACES.entries()) expect([href, await place(k)]).toEqual([href, expected])

		session.close()

		const converted = await convertSheet(bytes, "ods", "xlsx")

		if (!converted.ok) throw new Error(converted.message)

		const sheet = strFromU8(unzipSync(converted.bytes)["xl/worksheets/sheet1.xml"] ?? new Uint8Array(0)).replaceAll("&apos;", "'")

		expect([...sheet.matchAll(/ location="([^"]*)"/g)].map(match => match[1])).toEqual(PLACES.map(([, , location]) => location))
	})

	it("is a sheet whose name ends as one of a sheet's cells does, where no sheet has the rest of it", async () => {
		const bytes = odsBytes({
			body:
				table("Links", ["#Plan.B2", "#$plan.b2", "#Two.B2", "#Plan.B2.C3"].map(link).join("")) +
				table("Plan.B2", NUMBERS) +
				table("Two", NUMBERS) +
				table("Two.B2", NUMBERS)
		})
		const converted = await convertSheet(bytes, "ods", "xlsx")

		if (!converted.ok) throw new Error(converted.message)

		expect(
			[
				...strFromU8(unzipSync(converted.bytes)["xl/worksheets/sheet1.xml"] ?? new Uint8Array(0))
					.replaceAll("&apos;", "'")
					.matchAll(/ location="([^"]*)"/g)
			].map(match => match[1])
		).toEqual(["Plan.B2!A1", "Plan.B2!A1", "'Two'!B2", "Plan.B2!C3"])

		// Its own cells, those of the links and its name change, and it goes.
		for (const [commands, expected] of [
			[[], ["#Plan.B2", "#$plan.b2", "#Two.B2", "#Plan.B2.C3"]],
			[[{ type: "axis.insert", at: 1, axis: "rows", count: 1 }], ["#Plan.B2", "#$plan.b2", "#Two.B2", "#Plan.B2.C4"]],
			[[{ type: "sheet.rename", name: "New" }], ["#New", "#New", "#Two.B2", "#New.C3"]],
			[[{ type: "sheet.delete" }], ["#Plan.B2", "#$plan.b2", "#Two.B2"]]
		] as const) {
			const { session, ids } = await open(bytes)
			const [links = 0, plan = 1, two = 2] = ids
			const places = async (): Promise<unknown[]> => {
				const out: unknown[] = []

				for (let row = 0; row < 3; row++) {
					const found = (await session.query("link.get", { sheet: links, row, col: 0 }))?.place

					out.push(found === null || found === undefined ? null : [found.sheet, found.range.startRow, found.range.startCol])
				}

				return out
			}

			for (const command of commands) expect((await session.command({ ...command, sheet: plan })).ok).toBe(true)

			const gone = commands.some(command => command.type === "sheet.delete")

			expect(await places()).toEqual([gone ? null : [plan, 0, 0], gone ? null : [plan, 0, 0], [two, 1, 1]])
			// A cell away from the links.
			expect(
				(
					await session.command({
						type: "cells.set",
						sheet: links,
						cells: { rows: Uint32Array.of(9), cols: Uint16Array.of(3), inputs: ["1"] }
					})
				).ok
			).toBe(true)

			const saved = await session.save()

			expect(saved.ok && saved.bytes !== undefined ? hrefsOf(saved.bytes).slice(0, expected.length) : saved).toEqual(expected)
			session.close()
		}
	})

	it("names nothing where no sheet, name or cell has it", async () => {
		const { session, place } = await open(source(["#Nope", "#Nope.A1", "#Two."]))

		expect([await place(0), await place(1), await place(2)]).toEqual([null, null, null])
		session.close()
	})

	it("is saved as written while its rows are, and a sheet named alone stays so whatever its cells do", async () => {
		const hrefs = PLACES.map(([href]) => href)
		const { session, ids } = await open(source(hrefs))
		const run = async (command: SheetCommand): Promise<void> => expect((await session.command(command)).ok).toBe(true)
		const save = async (): Promise<string[]> => {
			const saved = await session.save()

			if (!saved.ok || saved.bytes === undefined) throw new Error(saved.ok ? "no bytes" : saved.message)

			return hrefsOf(saved.bytes)
		}
		const two = ids[1] ?? 1

		await run({ type: "cells.set", sheet: two, cells: { rows: Uint32Array.of(0), cols: Uint16Array.of(0), inputs: ["9"] } })
		expect(await save()).toEqual(hrefs)

		// A row inserted above A1 moves the links to cells alone.
		await run({ type: "axis.insert", sheet: two, axis: "rows", at: 0, count: 1 })

		const inserted = await save()

		expect(inserted.slice(0, 3)).toEqual(["#Two", "#two", "#$Two"])
		expect(inserted.slice(6, 10)).toEqual(["#Two.A2", "#Two.A2:B4", "#Two.A2:B4", "#Two.A2:B4"])

		// The rows they name deleted.
		await run({ type: "axis.delete", sheet: two, axis: "rows", at: 1, count: 1 })
		await run({ type: "axis.delete", sheet: two, axis: "cols", at: 0, count: 1 })

		expect((await save()).slice(0, 3)).toEqual(["#Two", "#two", "#$Two"])
		session.close()
	})

	it("saves a moved link to a sheet whose name starts as an absolute one does", async () => {
		const { session, ids } = await open(odsBytes({ body: table("Links", link("#'$x'.A1")) + table("$x", NUMBERS) }))

		expect((await session.command({ type: "axis.insert", sheet: ids[1] ?? 1, axis: "rows", at: 0, count: 1 })).ok).toBe(true)

		const saved = await session.save()

		expect(saved.ok && saved.bytes !== undefined ? hrefsOf(saved.bytes) : saved).toEqual(["#'$x'.A2"])
		session.close()
	})

	it("reads no cell in a sheet's name, nor when the cells of its own sheet move", async () => {
		const { session, ids } = await open(
			odsBytes({ body: table("Plan A2", link("#Plan%20A2") + link("#It's") + NUMBERS) + table("It&apos;s", NUMBERS) })
		)

		expect((await session.command({ type: "axis.insert", sheet: ids[0] ?? 0, axis: "rows", at: 0, count: 1 })).ok).toBe(true)

		const saved = await session.save()

		expect(saved.ok && saved.bytes !== undefined ? hrefsOf(saved.bytes) : saved).toEqual(["#Plan%20A2", "#It's"])
		session.close()
	})

	it("follows its sheet's new name, and back when that is undone", async () => {
		const { session, ids, place } = await open(source(["#Two", "#My%20Sheet", "#Two.A1:Two.B3", "#Rates"]))
		const save = async (): Promise<string[]> => {
			const saved = await session.save()

			if (!saved.ok || saved.bytes === undefined) throw new Error(saved.ok ? "no bytes" : saved.message)

			return hrefsOf(saved.bytes)
		}

		expect((await session.command({ type: "sheet.rename", sheet: ids[1] ?? 1, name: "New one" })).ok).toBe(true)
		expect(await place(0)).toBe("Two 0,0,0,0")
		expect(await save()).toEqual(["#New%20one", "#My%20Sheet", "#New%20one.A1:B3", "#Rates"])

		await session.undo()
		expect(await place(0)).toBe("Two 0,0,0,0")

		// A name that reads as a cell is written as one of its cells.
		expect((await session.command({ type: "sheet.rename", sheet: ids[1] ?? 1, name: "R2" })).ok).toBe(true)
		expect(await place(0)).toBe("Two 0,0,0,0")
		expect((await save())[0]).toBe("#R2.A1")

		// The defined name's sheet renamed leaves the link to the name.
		expect((await session.command({ type: "sheet.rename", sheet: ids[5] ?? 5, name: "Other" })).ok).toBe(true)
		expect((await save())[3]).toBe("#Rates")
		session.close()
	})

	it("follows its sheet to a name holding what ends a sheet's name", async () => {
		const { session, ids, place } = await open(source(["#Two", "#Two.B2", "#Two.B2:Two.C3", "#Two.#REF!"]))

		expect((await session.command({ type: "sheet.rename", sheet: ids[1] ?? 1, name: "Read me!" })).ok).toBe(true)

		expect(await place(0)).toBe("Two 0,0,0,0")

		const saved = await session.save()

		session.close()

		if (!saved.ok || saved.bytes === undefined) throw new Error(saved.ok ? "no bytes" : saved.message)

		expect(hrefsOf(saved.bytes).slice(0, 3)).toEqual(["#'Read%20me!'.A1", "#'Read%20me!'.B2", "#'Read%20me!'.B2:C3"])

		const again = await open(saved.bytes)

		expect([await again.place(0), await again.place(1), await again.place(2)]).toEqual(["Two 0,0,0,0", "Two 1,1,1,1", "Two 1,1,2,2"])
		again.session.close()
	})

	it("reads a quoted sheet name holding a !, and leaves a bare one as it is when its row is written again", async () => {
		const hrefs = ["#'Hey!'.B2", "#$'Hey!'.B2:$'Hey!'.C3", "#'Hey!'", "#Hey!", "#Two!A2", "#'My Sheet'!A2", "#'Hey!'.Name", "#Two.A1"]
		const { session, ids } = await open(
			odsBytes({
				body: table("Links", hrefs.map(link).join("")) + table("Two", NUMBERS) + table("My Sheet", NUMBERS) + table("Hey!", NUMBERS)
			})
		)
		const [links = 0, two = 1, mine = 2, hey = 3] = ids

		for (const [row, expected] of [
			[0, [hey, 1, 1]],
			[1, [hey, 1, 1]],
			[2, [hey, 0, 0]],
			[3, [hey, 0, 0]],
			[4, [two, 1, 0]],
			[5, [mine, 1, 0]]
		] as const) {
			const found = (await session.query("link.get", { sheet: links, row, col: 0 }))?.place

			expect([found?.sheet, found?.range.startRow, found?.range.startCol]).toEqual(expected)
		}

		// A link changed on the sheet and the text of the others.
		expect((await session.command({ type: "sheet.rename", sheet: two, name: "New" })).ok).toBe(true)
		expect(
			(
				await session.command({
					type: "cells.set",
					sheet: links,
					cells: { rows: Uint32Array.of(2, 3, 6), cols: Uint16Array.of(0, 0, 0), inputs: ["a", "b", "c"] }
				})
			).ok
		).toBe(true)

		const saved = await session.save()

		session.close()

		if (!saved.ok || saved.bytes === undefined) throw new Error(saved.ok ? "no bytes" : saved.message)

		const written = hrefsOf(saved.bytes)

		expect([written[2], written[3], written[6], written[7]]).toEqual(["#'Hey!'", "#Hey!", "#'Hey!'.Name", "#New.A1"])
	})

	it("names its cells in any case", async () => {
		for (const [location, expected] of [
			["Two!b2", "#Two.B2"],
			["Two!$b$2", "#Two.B2"],
			["two!b2", "#two.B2"],
			["Two!b2:c3", "#Two.B2:C3"],
			["'My Sheet'!b2", "#My%20Sheet.B2"]
		] as const) {
			const { session, ids } = await open(source([]))
			const set = await session.command({
				type: "link.set",
				sheet: ids[1] ?? 1,
				ranges: [{ startRow: 0, startCol: 0, endRow: 0, endCol: 0 }],
				target: { location }
			})

			expect(set.ok).toBe(true)

			const saved = await session.save()

			expect(saved.ok && saved.bytes !== undefined ? hrefsOf(saved.bytes) : saved).toEqual([expected])
			session.close()
		}

		// Its sheet renamed to a name of another form, and deleted.
		for (const command of [{ type: "sheet.rename", name: "New" }, { type: "sheet.delete" }] as const) {
			const { session, ids } = await open(source(["#My%20Sheet.b2"]))

			expect((await session.command({ ...command, sheet: ids[2] ?? 2 })).ok).toBe(true)
			expect(await session.save()).toMatchObject({ ok: true })
			session.close()
		}

		for (const location of ["Two!b2", "Two!$b$2"]) {
			const converted = await convertSheet(
				buildWorkbook({
					sheets: [
						{
							name: "Links",
							body: `<sheetData><row r="1"><c r="A1"><v>1</v></c></row></sheetData><hyperlinks><hyperlink ref="A1" location="${location}"/></hyperlinks>`
						},
						{ name: "Two", body: "<sheetData/>" }
					]
				}),
				"xlsx",
				"ods"
			)

			expect(converted.ok ? hrefsOf(converted.bytes) : converted).toEqual(["#Two.B2"])
		}
	})

	it("saves once the sheet it names is deleted", async () => {
		const { session, ids, place } = await open(source(["#Two", "#Two.A1:Two.B3", "#'It''s'.A1:'It''s'.B2"]))

		expect((await session.command({ type: "sheet.delete", sheet: ids[1] ?? 1 })).ok).toBe(true)
		expect(await place(0)).toBeNull()
		expect((await session.command({ type: "sheet.delete", sheet: ids[3] ?? 3 })).ok).toBe(true)
		expect((await session.save()).ok).toBe(true)
		session.close()
	})

	it("is a reference in a HYPERLINK formula's argument, not a sheet", async () => {
		const formula = (of: string): string =>
			row(
				`<table:table-cell table:formula="of:=${of}" office:value-type="string" office:string-value="x"><text:p>x</text:p></table:table-cell>`
			)
		const { session, ids, place } = await open(
			odsBytes({
				body:
					table("Links", formula("HYPERLINK(&quot;#Two&quot;;&quot;x&quot;)") + formula("HYPERLINK(Two;&quot;x&quot;)")) +
					table("Two", NUMBERS)
			})
		)

		expect(await place(0)).toBe("Two 0,0,0,0")
		expect(await session.query("link.get", { sheet: ids[0] ?? 0, row: 1, col: 0 })).toBeNull()
		session.close()
	})
})

describe("a link's place in an .xlsx", () => {
	it("is no sheet's name alone", async () => {
		const { session, place } = await open(
			buildWorkbook({
				sheets: [
					{
						name: "Links",
						body: '<sheetData><row r="1"><c r="A1"><v>1</v></c></row></sheetData><hyperlinks><hyperlink ref="A1" location="Two"/></hyperlinks>'
					},
					{ name: "Two", body: "<sheetData/>" }
				]
			}),
			"xlsx"
		)

		expect(await place(0)).toBeNull()
		session.close()
	})
})
