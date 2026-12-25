import { strFromU8, unzipSync } from "fflate"
import { odsProof } from "../core/ods/write/save"
import { afterAll, beforeEach, describe, expect, it } from "vitest"
import { bytesSource } from "../core/opc/index"
import { openOds } from "../core/ods/open"
import { Shifter } from "../core/ods/unheld"
import { SourceAxis } from "../core/ods/write/axis"
import { movedRange } from "../core/ods/write/ranges"
import type { SheetCommand, SheetProtectedAction } from "../core/sheet/protocol"
import type { SheetStore } from "../core/xlsx/model/store"
import { inThreadSheetHost } from "../dom/sheet/host"
import { odsBytes, odsContent, odsDocument, shownRows, table, type OdsParts } from "./odsFixtures"
import { IMMEDIATE } from "./sheetSessionFixtures"

// Structure and format edits on an OpenDocument spreadsheet, saved and read back: rows and columns inserted and
// deleted (repeated rows and cells split around them), sheets added, renamed, moved, duplicated and deleted, formats
// and sizes written as automatic styles.

const open = (parts: OdsParts) => openBytes(odsBytes(parts))

async function openBytes(bytes: Uint8Array) {
	const host = inThreadSheetHost()
	const result = await host.open(bytes, { kind: "ods", slicing: IMMEDIATE, settings: { author: "Test" } }, () => undefined)

	if (result.kind !== "opened") throw new Error(result.kind === "failed" ? result.message : result.kind)

	expect(await result.session.intent()).toEqual({ state: "writable" })

	return { session: result.session, sheets: result.info.sheets.map(sheet => sheet.id) }
}

type Session = Awaited<ReturnType<typeof open>>["session"]

async function run(session: Session, command: SheetCommand): Promise<void> {
	const result = await session.command(command)

	if (!result.ok) throw new Error(`${command.type}: ${JSON.stringify(result.refusal)}`)
}

async function saved(session: Session): Promise<Uint8Array> {
	const result = await session.save()

	if (!result.ok) throw new Error(`${result.reason}: ${result.message}`)

	return result.bytes
}

async function readBack(bytes: Uint8Array) {
	const opened = await openOds(bytesSource(bytes))

	if (!opened.ok) throw new Error(opened.message)

	const document = odsDocument(opened)

	await document.readyAllSheets()

	return { document, names: opened.workbook.sheets.map(sheet => sheet.name), rows: (sheet: number) => shownRows(document, sheet) }
}

const set = (sheet: number, row: number, col: number, input: string): SheetCommand => ({
	type: "cells.set",
	sheet,
	cells: { rows: Uint32Array.of(row), cols: Uint16Array.of(col), inputs: [input] }
})

const cell = (value: string): string =>
	/^\d+$/.test(value)
		? `<table:table-cell office:value-type="float" office:value="${value}"><text:p>${value}</text:p></table:table-cell>`
		: `<table:table-cell office:value-type="string"><text:p>${value}</text:p></table:table-cell>`

const GRID =
	'<table:table-column table:number-columns-repeated="4"/>' +
	`<table:table-row>${cell("a")}${cell("b")}${cell("c")}<table:table-cell/></table:table-row>` +
	`<table:table-row table:number-rows-repeated="3">${cell("1")}${cell("2")}<table:table-cell table:number-columns-repeated="2"/></table:table-row>` +
	`<table:table-row>${cell("x")}<table:table-cell table:formula="of:=SUM([.A2:.A4])" office:value-type="float" office:value="3"><text:p>3</text:p></table:table-cell><table:table-cell table:number-columns-repeated="2"/></table:table-row>`

// Every save proved by the whole file too where the rows it wrote proved it: the two never disagree.
beforeEach(() => {
	odsProof.whole = true
})
afterAll(() => {
	odsProof.whole = false
})

describe("ODS structure edits", () => {
	it("inserts rows inside a repeated row, moving the formula reading it", async () => {
		const { session, sheets } = await open({ body: table("S", "", GRID) })
		const sheet = sheets[0] ?? 0

		await run(session, { type: "axis.insert", sheet, axis: "rows", at: 2, count: 2 })
		await run(session, set(sheet, 2, 0, "9"))

		const back = await readBack(await saved(session))

		expect(back.rows(0)).toEqual([["a", "b", "c"], ["1", "2"], ["9"], [], ["1", "2"], ["1", "2"], ["x", "12"]])
		session.close()
	})

	it("deletes rows from a repeated row and the source's last", async () => {
		const { session, sheets } = await open({ body: table("S", "", GRID) })
		const sheet = sheets[0] ?? 0

		await run(session, { type: "axis.delete", sheet, axis: "rows", at: 1, count: 2 })

		const back = await readBack(await saved(session))

		expect(back.rows(0)).toEqual([
			["a", "b", "c"],
			["1", "2"],
			["x", "1"]
		])
		session.close()
	})

	it("inserts and deletes columns, splitting repeated cells", async () => {
		const { session, sheets } = await open({ body: table("S", "", GRID) })
		const sheet = sheets[0] ?? 0

		await run(session, { type: "axis.insert", sheet, axis: "cols", at: 1, count: 1 })

		let back = await readBack(await saved(session))

		expect(back.rows(0)).toEqual([
			["a", "", "b", "c"],
			["1", "", "2"],
			["1", "", "2"],
			["1", "", "2"],
			["x", "", "3"]
		])

		await run(session, { type: "axis.delete", sheet, axis: "cols", at: 0, count: 2 })
		back = await readBack(await saved(session))

		expect(back.rows(0)).toEqual([["b", "c"], ["2"], ["2"], ["2"], ["#REF!"]])
		session.close()
	})

	it("inserts rows among blank ones of a height no style of the source gives", async () => {
		const columns = '<table:table-column table:number-columns-repeated="4"/>'
		const automatic =
			'<style:style style:name="ro2" style:family="table-row"><style:table-row-properties style:row-height="30pt" style:use-optimal-row-height="false"/></style:style>'
		const blank = (attributes: string): string =>
			`<table:table-row${attributes}><table:table-cell table:number-columns-repeated="4"/></table:table-row>`
		const rows =
			blank("") +
			blank(' table:number-rows-repeated="2"') +
			blank(' table:style-name="ro2" table:number-rows-repeated="4"') +
			`<table:table-row table:style-name="ro2">${cell("x")}</table:table-row>`

		for (const edits of [
			[
				["delete", 2, 2],
				["insert", 1, 1]
			],
			[["insert", 1, 1]],
			[
				["insert", 1, 2],
				["delete", 1, 1],
				["insert", 5, 1]
			]
		] as const) {
			const { session, sheets } = await open({ automatic, body: table("S", columns + rows) })
			const sheet = sheets[0] ?? 0

			for (const [edit, at, count] of edits)
				await run(session, { type: `axis.${edit}`, sheet, axis: "rows", at, count } as SheetCommand)

			const back = await readBack(await saved(session))

			expect(back.rows(0).flat()).toEqual(["x"])
			session.close()
		}
	})

	it("deletes rows of the sheet's commonest height when only a style that starts a page gives it", async () => {
		const automatic =
			'<style:style style:name="brk" style:family="table-row"><style:table-row-properties style:row-height="30pt" style:use-optimal-row-height="false" fo:break-before="page"/></style:style>'
		const row = (style: string, value: string): string => `<table:table-row${style}>${cell(value)}</table:table-row>`
		const rows =
			["a", "b", "c"].map(value => row("", value)).join("") +
			["d", "e", "f", "g"].map(value => row(' table:style-name="brk"', value)).join("")
		const { session, sheets } = await open({
			automatic,
			body: table("S", '<table:table-column table:number-columns-repeated="4"/>' + rows)
		})

		await run(session, { type: "axis.delete", sheet: sheets[0] ?? 0, axis: "rows", at: 3, count: 2 })

		expect((await readBack(await saved(session))).rows(0).flat()).toEqual(["a", "b", "c", "f", "g"])
		session.close()
	})

	it("moves the ranges names name with the rows inserted, keeping the names no edit touched as they were", async () => {
		const names =
			'<table:named-expressions><table:named-range table:name="Block" table:base-cell-address="$S.$A$1" table:cell-range-address="$S.$A$2:.$B$4"/><table:named-range table:name="Far" table:base-cell-address="$S.$A$1" table:cell-range-address="$S.$A$1"/></table:named-expressions>'
		const local =
			'<table:named-expressions><table:named-expression table:name="Twice" table:base-cell-address="$S.$A$1" table:expression="of:=2*[.$A$5]"/></table:named-expressions>'
		const { session, sheets } = await open({ body: table("S", local, GRID) + names })
		const sheet = sheets[0] ?? 0

		await run(session, { type: "axis.insert", sheet, axis: "rows", at: 1, count: 2 })

		const bytes = await saved(session)
		const back = await readBack(bytes)
		const xml = odsContent(bytes)

		expect(back.document.workbook.definedNames.map(name => [name.name, name.sheet === null, name.formula])).toEqual([
			["Block", true, "'S'!$A$4:$B$6"],
			["Far", true, "'S'!$A$1"],
			["Twice", false, "2*$A$7"]
		])
		expect(xml).toContain('<table:named-range table:name="Far" table:base-cell-address="$S.$A$1" table:cell-range-address="$S.$A$1"/>')
		session.close()
	})

	it("adds, renames, moves, duplicates and deletes sheets", async () => {
		const { session, sheets } = await open({
			body: table("One", "", GRID) + table("Two", "", `<table:table-row>${cell("t")}</table:table-row>`)
		})
		const [one = 0, two = 1] = sheets

		await run(session, { type: "sheet.add", name: "New" })
		await run(session, { type: "sheet.rename", sheet: two, name: "Second" })
		await run(session, { type: "sheet.move", sheet: two, to: 0 })

		let back = await readBack(await saved(session))

		expect(back.names).toEqual(["Second", "One", "New"])
		expect(back.rows(0)).toEqual([["t"]])
		expect(back.rows(1)).toEqual([
			["a", "b", "c"],
			["1", "2"],
			["1", "2"],
			["1", "2"],
			["x", "3"]
		])

		await run(session, { type: "sheet.duplicate", sheet: one })
		await run(session, { type: "sheet.delete", sheet: two })
		back = await readBack(await saved(session))

		expect(back.names).toEqual(["One", "One (2)", "New"])
		expect(back.rows(1)).toEqual(back.rows(0))
		session.close()
	})

	it("writes formats, number formats and sizes as automatic styles", async () => {
		const { session, sheets } = await open({ body: table("S", "", GRID) })
		const sheet = sheets[0] ?? 0

		await run(session, {
			type: "format.apply",
			sheet,
			ranges: [{ startRow: 1, startCol: 0, endRow: 1, endCol: 1 }],
			patch: { bold: true, numFmt: "0.00", fill: 0xffff00 }
		})
		await run(session, { type: "axis.resize", sheet, axis: "cols", indices: Uint32Array.of(2), sizes: Float32Array.of(150) })
		await run(session, { type: "axis.resize", sheet, axis: "rows", indices: Uint32Array.of(0), sizes: Float32Array.of(40) })

		const written = await saved(session)
		const back = await readBack(written)

		expect(back.rows(0)[1]).toEqual(["1.00", "2.00"])
		expect(odsContent(written)).toMatch(
			/<number:number-style style:name="NF1"><number:number number:decimal-places="2" number:min-integer-digits="1"\/><\/number:number-style>/
		)
		session.close()
	})

	// A two-row merge read from the file, anchored on the first row in column `col`, with a third row below.
	const merged = (col: number): string => {
		const lead = col > 0 ? `<table:table-cell table:number-columns-repeated="${col}"/>` : ""

		return (
			'<table:table-column table:number-columns-repeated="3"/>' +
			`<table:table-row>${lead}<table:table-cell table:style-name="ceB" office:value-type="string" table:number-rows-spanned="2"><text:p>m</text:p></table:table-cell>${cell("z")}</table:table-row>` +
			`<table:table-row>${lead}<table:covered-table-cell/>${cell("y")}</table:table-row>` +
			`<table:table-row>${lead}${cell("w")}</table:table-row>`
		)
	}
	const mergesOf = (back: Awaited<ReturnType<typeof readBack>>): number[] => [...(back.document.workbook.sheets[0]?.model?.merges ?? [])]
	const bold = '<style:style style:name="ceB" style:family="table-cell"><style:text-properties fo:font-weight="bold"/></style:style>'
	const boldAnchor = (back: Awaited<ReturnType<typeof readBack>>, col: number): boolean | undefined => {
		const model = back.document.workbook.sheets[0]?.model

		if (model === null || model === undefined) return undefined

		const store = model.store as SheetStore
		const styles = back.document.workbook.styles

		return styles.fonts[styles.cellXfs[store.style(store.locate(0, col))]?.fontId ?? 0]?.bold
	}

	for (const col of [0, 1]) {
		it(`grows a merge read from the file when rows go in inside it (column ${col})`, async () => {
			const { session, sheets } = await open({ automatic: bold, body: table("S", merged(col)) })

			await run(session, { type: "axis.insert", sheet: sheets[0] ?? 0, axis: "rows", at: 1, count: 1 })

			const bytes = await saved(session)
			const back = await readBack(bytes)

			expect(mergesOf(back)).toEqual([0, col, 2, col])
			expect(odsContent(bytes)).toContain('table:number-rows-spanned="3"')
			expect(boldAnchor(back, col)).toBe(true)
			session.close()
		})

		it(`drops a merge read from the file when rows deleted leave it one cell (column ${col})`, async () => {
			const { session, sheets } = await open({ automatic: bold, body: table("S", merged(col)) })

			await run(session, { type: "axis.delete", sheet: sheets[0] ?? 0, axis: "rows", at: 1, count: 1 })

			const bytes = await saved(session)
			const back = await readBack(bytes)
			const lead = col > 0 ? Array<string>(col).fill("") : []

			expect(mergesOf(back)).toEqual([])
			expect(back.rows(0)).toEqual([
				[...lead, "m", "z"],
				[...lead, "w"]
			])
			expect(boldAnchor(back, col)).toBe(true)
			session.close()
		})

		it(`keeps the rows below whole when a merge read from the file loses its anchor row (column ${col})`, async () => {
			const { session, sheets } = await open({ automatic: bold, body: table("S", merged(col)) })

			await run(session, { type: "axis.delete", sheet: sheets[0] ?? 0, axis: "rows", at: 0, count: 1 })

			const back = await readBack(await saved(session))

			expect(mergesOf(back)).toEqual([])
			expect(back.rows(0)).toEqual([
				[...Array<string>(col + 1).fill(""), "y"],
				[...Array<string>(col).fill(""), "w"]
			])
			session.close()
		})
	}

	it("hides and shows rows and columns", async () => {
		const { session, sheets } = await open({ body: table("S", "", GRID) })
		const sheet = sheets[0] ?? 0

		await run(session, { type: "axis.hide", sheet, axis: "rows", spans: [{ start: 2, end: 2 }], hidden: true })
		await run(session, { type: "axis.hide", sheet, axis: "cols", spans: [{ start: 1, end: 1 }], hidden: true })

		const written = await saved(session)

		expect(odsContent(written)).toContain('table:visibility="collapse"')
		session.close()
	})
})

describe("ODS notes and links", () => {
	it("writes a note set, edited and deleted as office:annotation", async () => {
		const { session, sheets } = await open({ body: table("S", "", GRID) })
		const sheet = sheets[0] ?? 0

		await run(session, { type: "note.set", sheet, row: 1, col: 1, text: "first line\nsecond" })
		await run(session, { type: "note.set", sheet, row: 4, col: 3, text: "on an empty cell" })

		const written = await saved(session)

		expect(odsContent(written)).toContain(
			"<office:annotation><dc:creator>Test</dc:creator><text:p>first line</text:p><text:p>second</text:p></office:annotation>"
		)

		await run(session, { type: "note.delete", sheet, ranges: [{ startRow: 1, startCol: 1, endRow: 1, endCol: 1 }] })

		expect(odsContent(await saved(session))).not.toContain("first line")
		session.close()
	})

	it.each([false, true])("keeps a note past the declared columns once its row is cleared (the whole file proved: %s)", async whole => {
		odsProof.whole = whole

		const noted =
			'<table:table-cell office:value-type="string"><office:annotation><text:p>kept</text:p></office:annotation><text:p>x</text:p></table:table-cell>'
		const plain = '<table:table-cell office:value-type="float" office:value="1"><text:p>1</text:p></table:table-cell>'

		for (const what of ["contents", "all"] as const) {
			const { session, sheets } = await open({
				body: table("S", `<table:table-row>${plain.repeat(4)}${noted}</table:table-row>`, "<table:table-column/>")
			})
			const sheet = sheets[0] ?? 0

			await run(session, { type: "cells.clear", sheet, ranges: [{ startRow: 0, startCol: 0, endRow: 1048575, endCol: 16383 }], what })

			const written = await saved(session)

			expect(odsContent(written)).toContain("<text:p>kept</text:p>")
			expect(odsContent(written)).not.toContain("<text:p>x</text:p>")
			session.close()
		}
	})

	it("writes a link on a cell's text and keeps it when the text changes", async () => {
		const { session, sheets } = await open({ body: table("S", "", GRID) })
		const sheet = sheets[0] ?? 0

		await run(session, {
			type: "link.set",
			sheet,
			ranges: [{ startRow: 0, startCol: 0, endRow: 0, endCol: 0 }],
			target: { url: "https://example.com/a" }
		})
		await run(session, set(sheet, 0, 0, "renamed"))

		const written = await saved(session)

		expect(odsContent(written)).toContain('<text:a xlink:href="https://example.com/a" xlink:type="simple">renamed</text:a>')
		session.close()
	})

	const linkedCell = (url: string, text: string): string =>
		`<table:table-cell office:value-type="string"><text:p><text:a xlink:href="${url}">${text}</text:a></text:p></table:table-cell>`
	const emptyLinked = (url: string): string =>
		`<table:table-cell><text:p><text:a xlink:href="${url}" xlink:type="simple"/></text:p></table:table-cell>`
	const tableRow = (cells: string): string => `<table:table-row>${cells}</table:table-row>`
	const at = (row: number, col: number) => ({ startRow: row, startCol: col, endRow: row, endCol: col })
	const clear = (sheet: number, row: number, col: number, what: "contents" | "all" = "contents"): SheetCommand => ({
		type: "cells.clear",
		sheet,
		ranges: [at(row, col)],
		what
	})
	const link = (sheet: number, row: number, col: number, url: string, text?: string): SheetCommand => ({
		type: "link.set",
		sheet,
		ranges: [at(row, col)],
		target: { url },
		...(text !== undefined && { text })
	})

	// The links of the sheet's first cells, by "row,col".
	async function linksOf(session: Session, sheet: number): Promise<Record<string, string>> {
		const out: Record<string, string> = {}

		for (let row = 0; row < 6; row++)
			for (let col = 0; col < 6; col++) {
				const found = await session.query("link.get", { sheet, row, col })

				if (found !== null) out[`${row},${col}`] = found.url ?? ""
			}

		return out
	}

	// What a save has of the links, which is what the session shows.
	async function savedLinks(session: Session, sheet: number): Promise<Record<string, string>> {
		const back = await openBytes(await saved(session))
		const links = await linksOf(back.session, back.sheets[0] ?? 0)

		back.session.close()
		expect(links).toEqual(await linksOf(session, sheet))

		return links
	}

	it.each([false, true])("keeps the link of a cell whose text is cleared (the whole file proved: %s)", async whole => {
		odsProof.whole = whole

		const there = linkedCell("https://example.com/a", "there")

		for (const columns of ["", "<table:table-column/>"])
			for (const [what, inserted] of [
				["contents", 0],
				["contents", 1],
				["all", 0],
				["typed", 1]
			] as const) {
				const { session, sheets } = await open({
					body: table("S", tableRow(there) + tableRow(`<table:table-cell/>${there}`), columns)
				})
				const sheet = sheets[0] ?? 0
				const row = 1 + inserted
				const first = `${inserted},0`

				if (inserted > 0) await run(session, { type: "axis.insert", sheet, axis: "rows", at: 0, count: 1 })
				await run(session, what === "typed" ? set(sheet, row, 1, "") : clear(sheet, row, 1, what))
				expect(await savedLinks(session, sheet)).toEqual({
					[first]: "https://example.com/a",
					[`${row},1`]: "https://example.com/a"
				})
				// Moved since.
				await run(session, { type: "cells.shift", edit: "insert", axis: "rows", sheet, range: at(row, 1) })
				expect(await savedLinks(session, sheet)).toEqual({
					[first]: "https://example.com/a",
					[`${row + 1},1`]: "https://example.com/a"
				})
				session.close()
			}
	})

	it.each([false, true])("saves the links set on cells without text (the whole file proved: %s)", async whole => {
		odsProof.whole = whole

		const url = "https://example.com/new"
		const source = { "1,1": "https://example.com/a" }

		for (const [edits, expected] of [
			[(sheet: number) => [link(sheet, 0, 3, url)], { ...source, "0,3": url }],
			[(sheet: number) => [link(sheet, 0, 3, url, "text"), clear(sheet, 0, 3)], { ...source, "0,3": url }],
			[(sheet: number) => [link(sheet, 0, 0, url), clear(sheet, 0, 0)], { ...source, "0,0": url }],
			[(sheet: number) => [link(sheet, 0, 0, url), clear(sheet, 0, 0, "all")], { ...source, "0,0": url }],
			// On the source's linked cell, before and after its text is cleared.
			[(sheet: number) => [clear(sheet, 1, 1), link(sheet, 1, 1, url)], { "1,1": url }],
			[(sheet: number) => [link(sheet, 1, 1, url), clear(sheet, 1, 1)], { "1,1": url }],
			[(sheet: number) => [clear(sheet, 1, 1), link(sheet, 0, 3, "https://example.com/a")], { ...source, "0,3": source["1,1"] }],
			// Covered by a merge.
			[
				(sheet: number): SheetCommand[] => [
					link(sheet, 0, 1, url, "text"),
					{
						type: "merge.cells",
						sheet,
						ranges: [{ startRow: 0, startCol: 0, endRow: 0, endCol: 2 }],
						mode: "merge",
						discard: true
					}
				],
				{ ...source, "0,1": url }
			]
		] as const) {
			const { session, sheets } = await open({
				body: table("S", tableRow(cell("1") + cell("2")) + tableRow(cell("3") + linkedCell("https://example.com/a", "there")))
			})
			const sheet = sheets[0] ?? 0

			for (const command of edits(sheet)) {
				await run(session, command)
				await saved(session)
			}

			expect(await savedLinks(session, sheet)).toEqual(expected)
			session.close()
		}
	})

	it.each([false, true])("edits a cell the file links without a text (the whole file proved: %s)", async whole => {
		odsProof.whole = whole

		const url = "https://example.com/a"

		for (const [edit, expected] of [
			[(sheet: number): SheetCommand => ({ type: "format.apply", sheet, ranges: [at(1, 1)], patch: { bold: true } }), { "1,1": url }],
			[(sheet: number) => set(sheet, 1, 1, "typed"), { "1,1": url }],
			[(sheet: number) => link(sheet, 1, 1, "https://example.com/b"), { "1,1": "https://example.com/b" }],
			[(sheet: number): SheetCommand => ({ type: "link.remove", sheet, ranges: [at(1, 1)] }), {}],
			[
				(sheet: number): SheetCommand => ({ type: "cells.shift", edit: "insert", axis: "rows", sheet, range: at(1, 1) }),
				{ "2,1": url }
			]
		] as const) {
			const { session, sheets } = await open({
				body: table("S", tableRow(cell("1")) + tableRow(cell("3") + emptyLinked(url) + cell("4")))
			})
			const sheet = sheets[0] ?? 0

			await run(session, edit(sheet))
			expect(await savedLinks(session, sheet)).toEqual(expected)
			session.close()
		}
	})

	it("keeps a repeated linked cell without text whole where its row is written again", async () => {
		const repeated = emptyLinked("https://example.com/a").replace(
			"<table:table-cell>",
			'<table:table-cell table:number-columns-repeated="3">'
		)
		const { session, sheets } = await open({ body: table("S", tableRow(cell("3") + repeated)) })
		const sheet = sheets[0] ?? 0

		await run(session, set(sheet, 0, 0, "4"))
		expect(odsContent(await saved(session))).toContain(repeated)
		session.close()
	})

	const LINKED = "https://example.com/a"
	const COLUMNS = '<table:table-column table:number-columns-repeated="16384"/>'
	const area = (startRow: number, startCol: number, endRow: number, endCol: number) => ({ startRow, startCol, endRow, endCol })
	const repeat = (markup: string, count: number): string =>
		markup.replace(
			/^<table:table-(cell|row)/,
			`<table:table-$1 table:number-${markup.startsWith("<table:table-row") ? "rows" : "columns"}-repeated="${count}"`
		)
	const cells = (...at: (readonly [number, number])[]): Record<string, string> =>
		Object.fromEntries(at.map(([row, col]) => [`${row},${col}`, LINKED]))
	const remove = (sheet: number, row: number, col: number): SheetCommand => ({ type: "link.remove", sheet, ranges: [at(row, col)] })
	const shift = (sheet: number, edit: "insert" | "delete", axis: "rows" | "cols", row: number, col: number): SheetCommand => ({
		type: "cells.shift",
		edit,
		axis,
		sheet,
		range: at(row, col)
	})
	const oneLink = tableRow(cell("1") + emptyLinked(LINKED))

	// Each: the columns, the rows, the edits, and the links then, saved after every edit.
	it.each<[string, string, string, (sheet: number) => SheetCommand[], Record<string, string>]>([
		["the last of two below each other removed", "", oneLink.repeat(2), sheet => [remove(sheet, 1, 1)], cells([0, 1])],
		["the last of three below each other removed", "", oneLink.repeat(3), sheet => [remove(sheet, 2, 1)], cells([0, 1], [1, 1])],
		["the middle one of a repeated row removed", "", repeat(oneLink, 3), sheet => [remove(sheet, 1, 1)], cells([0, 1], [2, 1])],
		[
			"one removed and the rows repeating them merged over",
			"",
			repeat(tableRow(cell("1") + repeat(emptyLinked(LINKED), 3)), 4),
			sheet => [remove(sheet, 3, 2), { type: "merge.cells", sheet, ranges: [area(0, 1, 2, 4)], mode: "merge", discard: true }],
			cells([0, 1], [0, 2], [0, 3], [1, 1], [1, 2], [1, 3], [2, 1], [2, 2], [2, 3], [3, 1], [3, 3])
		],
		["cells put in above two of them", "", oneLink.repeat(2), sheet => [shift(sheet, "insert", "rows", 0, 1)], cells([1, 1], [2, 1])],
		[
			"a repeated one crossed by a column formatted from below the first row",
			"",
			tableRow(cell("1") + repeat(emptyLinked(LINKED), 3) + cell("2")),
			sheet => [{ type: "format.apply", sheet, ranges: [area(2, 2, 1048575, 2)], patch: { bold: true } }],
			cells([0, 1], [0, 2], [0, 3])
		],
		[
			"a repeated text without a style cleared with its columns' formats",
			'<table:table-column table:default-cell-style-name="red" table:number-columns-repeated="2"/><table:table-column table:default-cell-style-name="green" table:number-columns-repeated="16382"/>',
			tableRow(cell("1") + repeat(linkedCell(LINKED, "there"), 2) + cell("2")),
			sheet => [{ type: "cells.clear", sheet, ranges: [area(0, 0, 1048575, 16383)], what: "all" }],
			cells([0, 1], [0, 2])
		],
		[
			"repeated texts cleared after columns are put in before them",
			COLUMNS,
			tableRow(cell("1")) + tableRow(repeat(linkedCell(LINKED, "there"), 3) + cell("2")).repeat(3),
			sheet => [
				{ type: "axis.insert", sheet, axis: "cols", at: 0, count: 2 },
				{ type: "cells.clear", sheet, ranges: [area(1, 4, 2, 4)], what: "contents" }
			],
			cells([1, 2], [1, 3], [1, 4], [2, 2], [2, 3], [2, 4], [3, 2], [3, 3], [3, 4])
		],
		[
			"a repeated text moved left over a deleted one",
			"",
			tableRow(cell("1") + repeat(linkedCell(LINKED, "there"), 4)),
			sheet => [shift(sheet, "delete", "cols", 0, 2), set(sheet, 0, 0, "2")],
			cells([0, 1], [0, 2], [0, 3])
		],
		[
			"a repeated row's text moved up over a deleted one",
			"",
			repeat(tableRow(cell("1") + linkedCell(LINKED, "there")), 4),
			sheet => [shift(sheet, "delete", "rows", 2, 1)],
			cells([0, 1], [1, 1], [2, 1])
		],
		[
			"one of a repeated text cleared and removed",
			"",
			tableRow(cell("1") + repeat(linkedCell(LINKED, "there"), 3)),
			sheet => [clear(sheet, 0, 2), remove(sheet, 0, 2)],
			cells([0, 1], [0, 3])
		]
	])("saves the links it shows: %s", async (_name, columns, rows, edits, expected) => {
		for (const whole of [false, true]) {
			odsProof.whole = whole

			const { session, sheets } = await open({
				automatic: ["red", "green"]
					.map(
						name =>
							`<style:style style:name="${name}" style:family="table-cell" style:parent-style-name="Default"><style:table-cell-properties fo:background-color="#${name === "red" ? "ff0000" : "00ff00"}"/></style:style>`
					)
					.join(""),
				body: table("S", rows, columns)
			})
			const sheet = sheets[0] ?? 0

			for (const command of edits(sheet)) {
				await run(session, command)
				await savedLinks(session, sheet)
			}

			expect(await savedLinks(session, sheet)).toEqual(expected)
			session.close()
		}
	})

	it("leaves a link removed from a cell whose text was cleared and saved before", async () => {
		const first = await open({ body: table("S", tableRow(cell("1") + linkedCell(LINKED, "there")).repeat(3)) })
		const sheet = first.sheets[0] ?? 0

		await run(first.session, { type: "cells.clear", sheet, ranges: [area(0, 1, 2, 1)], what: "contents" })

		const again = await openBytes(await saved(first.session))

		first.session.close()
		await run(again.session, remove(again.sheets[0] ?? 0, 2, 1))
		expect(await savedLinks(again.session, again.sheets[0] ?? 0)).toEqual(cells([0, 1], [1, 1]))
		again.session.close()
	})

	it("moves every link of cut cells without text", async () => {
		const { session, sheets } = await open({ body: table("S", oneLink.repeat(2) + tableRow(cell("2")).repeat(2)) })
		const sheet = sheets[0] ?? 0
		const copy = await session.query("copy", { sheet, range: area(0, 1, 1, 1), cut: true })

		if (copy === null || "refused" in copy) throw new Error("not copied")

		await run(session, { type: "clipboard.paste", sheet, at: { row: 2, col: 3 }, text: copy.text, clip: copy.clip })
		expect(await savedLinks(session, sheet)).toEqual(cells([2, 3], [3, 3]))
		session.close()
	})

	it.each([
		["a note", (sheet: number): SheetCommand => ({ type: "note.set", sheet, row: 0, col: 1, text: "note" })],
		["a link", (sheet: number): SheetCommand => link(sheet, 0, 1, LINKED)]
	])("writes a formatted row's empty cells as one where the sheet's cells hold %s", async (_name, edit) => {
		const { session, sheets } = await open({ body: table("S", tableRow(cell("1") + cell("2")).repeat(3)) })
		const sheet = sheets[0] ?? 0

		await run(session, edit(sheet))
		await run(session, { type: "format.apply", sheet, ranges: [area(0, 0, 1048575, 16383)], patch: { bold: true } })

		for (const [row] of odsContent(await saved(session)).matchAll(/<table:table-row.*?<\/table:table-row>/gsu))
			expect(row.match(/<table:table-cell/g)?.length).toBeLessThanOrEqual(3)

		session.close()
	})

	it("moves a link over cells without text whole where the sheet holds more links than an edit may leave", async () => {
		// 66,000 links, past the 65,530 an edit may leave.
		const held = [LINKED, "https://example.com/b"].map(href => tableRow(linkedCell(href, "x").repeat(200))).join("")
		const { session, sheets } = await open({
			body: table("S", held.repeat(165) + tableRow(cell("1") + repeat(emptyLinked("https://example.com/new"), 3)))
		})
		const sheet = sheets[0] ?? 0
		const copy = await session.query("copy", { sheet, range: area(330, 1, 330, 3), cut: true })

		if (copy === null || "refused" in copy) throw new Error("not copied")

		await run(session, { type: "clipboard.paste", sheet, at: { row: 331, col: 5 }, text: copy.text, clip: copy.clip })

		const back = await openBytes(await saved(session))

		for (const col of [5, 6, 7])
			expect(await back.session.query("link.get", { sheet: back.sheets[0] ?? 0, row: 331, col })).toMatchObject({
				url: "https://example.com/new"
			})

		back.session.close()
		session.close()
	})

	it("links the first of a new link's cells without text where one for each would pass a sheet's limit", async () => {
		const held = 64_900
		const rows = Array.from({ length: held }, (_, k) => tableRow(linkedCell(`https://example.com/${String(k)}`, "x")))
		const { session, sheets } = await open({ body: table("S", rows.join("")) })
		const sheet = sheets[0] ?? 0
		const url = "https://example.com/new"

		// 64,900 and 996 are more than the 65,530 a sheet holds.
		await run(session, { type: "link.set", sheet, ranges: [area(0, 3, 0, 998)], target: { url } })
		expect(odsContent(await saved(session)).split(`"${url}"`)).toHaveLength(2)
		session.close()
	})

	it("duplicates a sheet whose linked cell was cleared", async () => {
		const { session, sheets } = await open({ body: table("S", tableRow(cell("1") + linkedCell("https://example.com/a", "there"))) })
		const sheet = sheets[0] ?? 0

		await run(session, clear(sheet, 0, 1))
		await run(session, { type: "sheet.duplicate", sheet })
		expect(odsContent(await saved(session)).split("https://example.com/a")).toHaveLength(3)
		session.close()
	})
})

describe("ODS views, protection and print areas", () => {
	const SETTINGS =
		'<config:config-item-set config:name="ooo:view-settings"><config:config-item-map-indexed config:name="Views"><config:config-item-map-entry><config:config-item config:name="ViewId" config:type="string">view1</config:config-item><config:config-item-map-named config:name="Tables"><config:config-item-map-entry config:name="S"><config:config-item config:name="CursorPositionX" config:type="int">0</config:config-item><config:config-item config:name="CursorPositionY" config:type="int">0</config:config-item></config:config-item-map-entry></config:config-item-map-named><config:config-item config:name="ActiveTable" config:type="string">S</config:config-item></config:config-item-map-entry></config:config-item-map-indexed></config:config-item-set>'

	it("writes frozen panes and the active sheet into settings.xml, keeping its other bytes", async () => {
		const { session, sheets } = await open({ body: table("S", "", GRID) + table("T", "", GRID), settings: SETTINGS })
		const [one = 0] = sheets

		await run(session, { type: "view.freeze", sheet: one, rows: 1, cols: 1 })

		const written = await saved(session)
		const settings = strFromU8(unzipSync(written)["settings.xml"] ?? new Uint8Array(0))

		expect(settings).toContain('<config:config-item config:name="HorizontalSplitMode" config:type="short">2</config:config-item>')
		expect(settings).toContain('<config:config-item config:name="ViewId" config:type="string">view1</config:config-item>')

		const back = await readBack(written)

		expect(back.document.model(0)?.view.frozen).toEqual({ rows: 1, cols: 1, topLeftRow: 1, topLeftCol: 1 })
		session.close()
	})

	it("writes a settings.xml for a package without one once a view is kept", async () => {
		const { session, sheets } = await open({ body: table("S", "", GRID) })

		await run(session, { type: "view.freeze", sheet: sheets[0] ?? 0, rows: 2, cols: 0 })

		const written = await saved(session)
		const files = unzipSync(written)

		expect(Object.keys(files)).toContain("settings.xml")
		// config:name="ooo:view-settings" is a QName LibreOffice resolves: without the prefix it ignores the views.
		expect(strFromU8(files["settings.xml"] ?? new Uint8Array(0))).toContain('xmlns:ooo="http://openoffice.org/2004/office"')
		expect(strFromU8(files["META-INF/manifest.xml"] ?? new Uint8Array(0))).toContain('manifest:full-path="settings.xml"')
		expect((await readBack(written)).document.model(0)?.view.frozen?.rows).toBe(2)
		session.close()
	})

	for (const [label, settings] of [
		["an empty office:settings", ""],
		[
			"only ooo:configuration-settings",
			'<config:config-item-set config:name="ooo:configuration-settings"><config:config-item config:name="ShowGrid" config:type="boolean">true</config:config-item></config:config-item-set>'
		]
	] as const) {
		it(`adds the view to a settings.xml with ${label} once a view is kept`, async () => {
			const { session, sheets } = await open({ body: table("S", "", GRID), settings })

			await run(session, { type: "view.freeze", sheet: sheets[0] ?? 0, rows: 1, cols: 0 })

			const written = await saved(session)
			const text = strFromU8(unzipSync(written)["settings.xml"] ?? new Uint8Array(0))

			expect(text).toContain('xmlns:ooo="http://openoffice.org/2004/office"')
			expect(text).toContain('<config:config-item-set config:name="ooo:view-settings">')

			if (settings !== "") expect(text).toContain(settings)

			expect((await readBack(written)).document.model(0)?.view.frozen?.rows).toBe(1)
			session.close()
		})

		it(`keeps a freeze with a sheet renamed in the same save, in a settings.xml with ${label}`, async () => {
			const { session, sheets } = await open({ body: table("S", "", GRID), settings })
			const sheet = sheets[0] ?? 0

			await run(session, { type: "view.freeze", sheet, rows: 1, cols: 1 })
			await run(session, { type: "sheet.rename", sheet, name: "Renamed" })

			const back = await readBack(await saved(session))

			expect(back.names).toEqual(["Renamed"])
			expect(back.document.model(0)?.view.frozen).toEqual({ rows: 1, cols: 1, topLeftRow: 1, topLeftCol: 1 })
			session.close()
		})

		it(`leaves a settings.xml with ${label} as it was when no view changes`, async () => {
			const bytes = odsBytes({ body: table("S", "", GRID), settings })
			const { session, sheets } = await open({ body: table("S", "", GRID), settings })

			await run(session, set(sheets[0] ?? 0, 0, 0, "changed"))

			const written = await saved(session)

			expect(unzipSync(written)["settings.xml"]).toEqual(unzipSync(bytes)["settings.xml"])
			session.close()
		})
	}

	it("protects a sheet and the workbook without a password, and refuses Excel's salted hash", async () => {
		const { session, sheets } = await open({ body: table("S", "", GRID) })
		const sheet = sheets[0] ?? 0

		await run(session, { type: "sheet.protect", sheet, allows: ["selectLockedCells", "selectUnlockedCells"] })
		await run(session, { type: "workbook.protect", structure: true, windows: false })

		const written = await saved(session)

		expect(odsContent(written)).toContain('table:protected="true"')
		expect(odsContent(written)).toContain('table:structure-protected="true"')

		await run(session, { type: "sheet.unprotect", sheet })

		const salted = await session.command({
			type: "sheet.protect",
			sheet,
			allows: [],
			hash: { algorithmName: "SHA-512", hashValue: "AAAA", saltValue: "BBBB", spinCount: 100000 }
		})

		expect(salted.ok ? null : salted.refusal).toEqual({ reason: "unsupported", detail: "passwordHash" })
		session.close()
	})

	const ACTIONS: readonly (readonly [SheetProtectedAction, boolean])[] = [
		["selectLockedCells", true],
		["selectUnlockedCells", true],
		["formatCells", false],
		["formatColumns", false],
		["formatRows", false],
		["insertColumns", true],
		["insertRows", true],
		["insertHyperlinks", false],
		["deleteColumns", true],
		["deleteRows", true],
		["sort", false],
		["autoFilter", false],
		["pivotTables", false],
		["objects", false],
		["scenarios", false]
	]

	for (const [action, held] of ACTIONS)
		it(`${held ? "saves" : "refuses"} a protected sheet that allows ${action}`, async () => {
			const { session, sheets } = await open({ body: table("S", "", GRID) })
			const sheet = sheets[0] ?? 0
			const result = await session.command({ type: "sheet.protect", sheet, allows: ["selectLockedCells", action] })

			expect(result.ok ? null : result.refusal).toEqual(held ? null : { reason: "unsupported", detail: "protectionAllows" })
			await run(session, { type: "sheet.rename", sheet, name: "T" })
			expect((await session.save()).ok).toBe(true)
			session.close()
		})
})

describe("ODS validations", () => {
	const RULE = {
		type: "whole",
		operator: "between",
		value1: "1",
		value2: "10",
		allowBlank: true,
		inCellDropdown: true,
		showInputMessage: true,
		promptTitle: "Count",
		prompt: "One to ten",
		showErrorMessage: true,
		errorStyle: "warning",
		errorTitle: "",
		error: "Out of range"
	} as const

	it("writes a new validation as a table:content-validation its cells name", async () => {
		const { session, sheets } = await open({ body: table("S", "", GRID) })
		const sheet = sheets[0] ?? 0

		await run(session, { type: "validation.set", sheet, ranges: [{ startRow: 1, startCol: 1, endRow: 3, endCol: 1 }], rule: RULE })

		const written = await saved(session)
		const text = odsContent(written)

		expect(text).toContain('table:condition="of:cell-content-is-whole-number() and cell-content-is-between(1;10)"')
		expect(text.match(/table:content-validation-name="valF1"/g)?.length).toBe(3)
		session.close()
	})

	it("refuses a rule a table:content-validation cannot hold", async () => {
		const { session, sheets } = await open({ body: table("S", "", GRID) })
		const result = await session.command({
			type: "validation.set",
			sheet: sheets[0] ?? 0,
			ranges: [{ startRow: 0, startCol: 0, endRow: 0, endCol: 0 }],
			rule: { ...RULE, type: "list", operator: "between", value1: "=@A1:A3", value2: "" }
		})

		expect(result.ok).toBe(false)
		session.close()
	})
})

describe("ODS autoFilters", () => {
	it("writes an autoFilter and its criteria as a database range, its hidden rows as filtered", async () => {
		const { session, sheets } = await open({ body: table("S", "", GRID) })
		const sheet = sheets[0] ?? 0

		await run(session, {
			type: "filter.toggle",
			sheet,
			range: { startRow: 0, startCol: 0, endRow: 4, endCol: 1 },
			active: { row: 0, col: 0 }
		})
		await run(session, {
			type: "filter.column",
			sheet,
			row: 0,
			col: 0,
			criteria: { kind: "values", values: ["x"], blank: false, dates: [] }
		})

		const written = await saved(session)
		const text = odsContent(written)

		expect(text).toContain(
			'<table:database-range table:name="__Anonymous_Sheet_DB__0" table:target-range-address="S.A1:S.B5" table:display-filter-buttons="true">'
		)
		expect(text).toContain('table:visibility="filter"')

		await run(session, {
			type: "filter.toggle",
			sheet,
			range: { startRow: 0, startCol: 0, endRow: 4, endCol: 1 },
			active: { row: 0, col: 0 }
		})

		expect(odsContent(await saved(session))).not.toContain("table:database-range ")
		session.close()
	})

	const range = (name: string, address: string, inner = "", attributes = ""): string =>
		`<table:database-range table:name="${name}" table:target-range-address="${address}"${attributes} table:display-filter-buttons="true">${inner}</table:database-range>`
	const ranges = (...list: string[]): string => `<table:database-ranges>${list.join("")}</table:database-ranges>`
	const condition = (field: number, operator: string, value: string): string =>
		`<table:filter-condition table:field-number="${field}" table:value="${value}" table:operator="${operator}"/>`
	const and = (...conditions: string[]): string =>
		`<table:filter><table:filter-and>${conditions.join("")}</table:filter-and></table:filter>`
	const written = async (session: Session): Promise<string> =>
		/<table:database-ranges>.*<\/table:database-ranges>/.exec(odsContent(await saved(session)))?.[0] ?? ""
	const toggle = (sheet: number, endCol: number, row = 0): SheetCommand => ({
		type: "filter.toggle",
		sheet,
		range: { startRow: row, startCol: 0, endRow: row + 4, endCol },
		active: { row, col: 0 }
	})
	const values = (sheet: number, col: number, value: string): SheetCommand => ({
		type: "filter.column",
		sheet,
		row: 0,
		col,
		criteria: { kind: "values", values: [value], blank: false, dates: [] }
	})
	const insert = (sheet: number, axis: "rows" | "cols", at: number): SheetCommand => ({ type: "axis.insert", sheet, axis, at, count: 1 })
	const remove = (sheet: number, axis: "rows" | "cols", at: number, count = 1): SheetCommand => ({
		type: "axis.delete",
		sheet,
		axis,
		at,
		count
	})

	describe("of a deleted sheet", () => {
		const TWO = {
			body:
				table("A", "", GRID) +
				table("B", "", GRID) +
				ranges(range("__Anonymous_Sheet_DB__0", "A.A1:A.B5"), range("__Anonymous_Sheet_DB__1", "B.A1:B.B5"))
		}
		const ONLY_B = ranges(range("__Anonymous_Sheet_DB__1", "B.A1:B.B5"))

		it("goes with it, the others staying", async () => {
			const { session, sheets } = await open(TWO)

			await run(session, { type: "sheet.delete", sheet: sheets[0] ?? 0 })

			expect(await written(session)).toBe(ONLY_B)
			session.close()
		})

		it("goes with it where a new, a renamed or a copied sheet takes its place", async () => {
			const added = await open(TWO)

			await run(added.session, { type: "sheet.delete", sheet: added.sheets[0] ?? 0 })
			await run(added.session, { type: "sheet.add", index: 0, name: "A" })

			expect(await written(added.session)).toBe(ONLY_B)
			added.session.close()

			const renamed = await open(TWO)

			await run(renamed.session, { type: "sheet.delete", sheet: renamed.sheets[0] ?? 0 })
			await run(renamed.session, { type: "sheet.rename", sheet: renamed.sheets[1] ?? 0, name: "A" })

			expect(await written(renamed.session)).toBe(ranges(range("__Anonymous_Sheet_DB__1", "A.A1:A.B5")))
			renamed.session.close()

			const copied = await open(TWO)

			await run(copied.session, { type: "sheet.duplicate", sheet: copied.sheets[0] ?? 0, name: "C" })
			await run(copied.session, { type: "sheet.delete", sheet: copied.sheets[0] ?? 0 })

			const text = await written(copied.session)

			expect(text).toContain('table:target-range-address="C.A1:C.B5"')
			expect(text).toContain('table:target-range-address="B.A1:B.B5"')
			expect(text).not.toContain("A.A1:A.B5")
			copied.session.close()
		})

		it("goes with it, or follows its edits, whatever its name", async () => {
			for (const name of ["My sheet", "It's x", "It'.x", "a:b"]) {
				const quoted = `&apos;${name.replaceAll("'", "&apos;&apos;")}&apos;`
				const body =
					table(name.replaceAll("'", "&apos;"), "", GRID) +
					table("B", "", GRID) +
					ranges(range("Sales", `${quoted}.A1:${quoted}.B5`), range("__Anonymous_Sheet_DB__1", "B.A1:B.B5"))
				const now = (address: string, inner = ""): string =>
					ranges(range("Sales", address, inner), range("__Anonymous_Sheet_DB__1", "B.A1:B.B5"))
				const edits: readonly (readonly [(sheet: number) => SheetCommand, string])[] = [
					[sheet => ({ type: "sheet.delete", sheet }), ONLY_B],
					[sheet => ({ type: "sheet.rename", sheet, name: "New" }), now("&apos;New&apos;.A1:&apos;New&apos;.B5")],
					[sheet => insert(sheet, "rows", 0), now(`${quoted}.A2:${quoted}.B6`)],
					[
						sheet => values(sheet, 0, "x"),
						now(`${quoted}.A1:${quoted}.B5`, `<table:filter>${condition(0, "=", "x")}</table:filter>`)
					],
					[
						sheet => toggle(sheet, 1),
						ranges(
							`<table:database-range table:name="Sales" table:target-range-address="${quoted}.A1:${quoted}.B5"></table:database-range>`,
							range("__Anonymous_Sheet_DB__1", "B.A1:B.B5")
						)
					]
				]

				for (const [command, expected] of edits) {
					const { session, sheets } = await open({ body })

					await run(session, command(sheets[0] ?? 0))
					expect((await written(session)).replaceAll("'", "&apos;"), name).toBe(expected)
					session.close()
				}
			}
		})

		it("goes with it, or follows its edits, where an unquoted name takes more than LibreOffice leaves unquoted", async () => {
			for (const name of ["a#b", "a.b"]) {
				const body = table(name, "", GRID) + table("B", "", GRID) + ranges(range("Sales", `${name}.A1:${name}.B5`))
				const now = (address: string): RegExp => new RegExp(`table:target-range-address="${address.replaceAll(".", "\\.")}"`)
				const quoted = (first: string, last: string): string =>
					`(?:'|&apos;)${name}(?:'|&apos;).${first}:(?:'|&apos;)${name}(?:'|&apos;).${last}`

				for (const [command, expected] of [
					[sheet => ({ type: "sheet.delete", sheet }), /^$/],
					[
						sheet => ({ type: "sheet.rename", sheet, name: "New" }),
						now("(?:'|&apos;)?New(?:'|&apos;)?.A1:(?:'|&apos;)?New(?:'|&apos;)?.B5")
					],
					[sheet => insert(sheet, "rows", 0), now(quoted("A2", "B6"))]
				] as readonly (readonly [(sheet: number) => SheetCommand, RegExp])[]) {
					const { session, sheets } = await open({ body })

					await run(session, command(sheets[0] ?? 0))
					expect(await written(session), name).toMatch(expected)
					session.close()
				}
			}
		})

		it("comes back with it on undo", async () => {
			const { session, sheets } = await open(TWO)

			await run(session, { type: "sheet.delete", sheet: sheets[0] ?? 0 })
			await session.undo()

			expect(await written(session)).toBe(TWO.body.slice(TWO.body.indexOf("<table:database-ranges>")))
			session.close()
		})
	})

	describe("on a range the source gives more than the model holds", () => {
		const SORT = (field: number): string =>
			`<table:sort><table:sort-by table:field-number="${field}" table:order="descending"/></table:sort>`
		const SUBTOTALS = (group: number, field: number): string =>
			`<table:subtotal-rules><table:subtotal-rule table:group-by-field-number="${group}"><table:subtotal-field table:field-number="${field}" table:function="sum"/></table:subtotal-rule></table:subtotal-rules>`
		const HEADER = ' table:contains-header="false"'
		const sales = (address: string, inner: string): string => range("Sales", address, inner, HEADER)
		const SALES = { body: table("S", "", GRID) + ranges(sales("S.A1:S.B5", `${SORT(1)}${SUBTOTALS(0, 1)}`)) }
		const edited = async (parts: OdsParts, ...commands: ((sheet: number) => SheetCommand)[]): Promise<string> => {
			const { session, sheets } = await open(parts)

			for (const command of commands) await run(session, command(sheets[0] ?? 0))

			const text = await written(session)

			session.close()

			return text
		}

		it("keeps its name, sort and subtotals with rows moved, a rename or other criteria", async () => {
			const kept = `${SORT(1)}${SUBTOTALS(0, 1)}`

			expect(await edited(SALES, sheet => insert(sheet, "rows", 20))).toBe(ranges(sales("S.A1:S.B5", kept)))
			expect(await edited(SALES, sheet => insert(sheet, "rows", 0))).toBe(ranges(sales("S.A2:S.B6", kept)))
			expect(await edited(SALES, sheet => ({ type: "sheet.rename", sheet, name: "My T" }))).toBe(
				ranges(sales("&apos;My T&apos;.A1:&apos;My T&apos;.B5", kept))
			)
			expect(await edited(SALES, sheet => values(sheet, 0, "x"))).toBe(
				ranges(sales("S.A1:S.B5", `<table:filter>${condition(0, "=", "x")}</table:filter>${kept}`))
			)
		})

		it("moves the columns it names by position, one deleted leaving with what names it", async () => {
			expect(await edited(SALES, sheet => insert(sheet, "cols", 1))).toBe(ranges(sales("S.A1:S.C5", `${SORT(2)}${SUBTOTALS(0, 2)}`)))
			expect(await edited(SALES, sheet => remove(sheet, "cols", 1))).toBe(ranges(sales("S.A1:S.A5", "")))
			expect(await edited(SALES, sheet => remove(sheet, "cols", 0))).toBe(ranges(sales("S.A1:S.A5", SORT(0))))
		})

		it("moves the rows a range of records in columns sorts by", async () => {
			const byRow = (address: string, field: number): string => range("Sales", address, SORT(field), ' table:orientation="column"')

			expect(await edited({ body: table("S", "", GRID) + ranges(byRow("S.A1:S.B5", 2)) }, sheet => insert(sheet, "rows", 1))).toBe(
				ranges(byRow("S.A1:S.B6", 3))
			)
		})

		it("keeps a named range without buttons or criteria once its filter is off, an anonymous one going", async () => {
			const filter = `<table:filter>${condition(0, "top values", "1")}</table:filter>`
			const body = table("S", "", GRID) + ranges(sales("S.A1:S.B5", `${filter}${SORT(1)}`))
			const off = `<table:database-range table:name="Sales" table:target-range-address="S.A2:S.B6"${HEADER}>${SORT(1)}</table:database-range>`

			expect(
				await edited(
					{ body },
					sheet => insert(sheet, "rows", 0),
					sheet => toggle(sheet, 1, 1)
				)
			).toBe(ranges(off))
			expect(await edited({ body: body.replace("Sales", "__Anonymous_Sheet_DB__3") }, sheet => toggle(sheet, 1))).toBe("")
		})

		it("leaves a named range on its cells when the filter is put on others", async () => {
			expect(
				await edited(
					SALES,
					sheet => toggle(sheet, 1),
					sheet => toggle(sheet, 2)
				)
			).toBe(
				ranges(
					`<table:database-range table:name="Sales" table:target-range-address="S.A1:S.B5"${HEADER}>${SORT(1)}${SUBTOTALS(0, 1)}</table:database-range>`,
					range("__Anonymous_Sheet_DB__0", "S.A1:S.C5")
				)
			)
		})

		it("puts a filter on other cells before the sheet's later ranges with buttons", async () => {
			const body = (first: string): string => table("S", "", GRID) + ranges(first, range("Two", "S.C1:S.D5"))
			const off = '<table:database-range table:name="Sales" table:target-range-address="S.A1:S.A5"></table:database-range>'
			const on = (sheet: number): SheetCommand => toggle(sheet, 0)

			for (const [endCol, address] of [
				[1, "S.A1:S.B5"],
				[2, "S.A1:S.C5"]
			] as const) {
				const now = range("__Anonymous_Sheet_DB__0", address)

				expect(await edited({ body: body(range("Sales", "S.A1:S.A5")) }, on, sheet => toggle(sheet, endCol))).toBe(
					ranges(off, now, range("Two", "S.C1:S.D5"))
				)
				expect(
					await edited({ body: body(range("__Anonymous_Sheet_DB__0", "S.A1:S.A5")) }, on, sheet => toggle(sheet, endCol))
				).toBe(ranges(now, range("Two", "S.C1:S.D5")))
			}
		})

		it("takes nothing of an anonymous range for a filter turned on since", async () => {
			const filter = `<table:filter>${condition(1, "top values", "2")}</table:filter>`
			const anonymous = (address: string, inner: string, attributes = ""): string =>
				ranges(range("__Anonymous_Sheet_DB__0", address, inner, attributes))
			const source = { body: table("S", "", GRID) + anonymous("S.A1:S.B5", `${filter}${SORT(1)}`, HEADER) }

			expect(
				await edited(
					source,
					sheet => toggle(sheet, 1),
					sheet => toggle(sheet, 1, 10)
				)
			).toBe(anonymous("S.A11:S.B15", ""))
			expect(
				await edited(
					source,
					sheet => toggle(sheet, 1),
					sheet => toggle(sheet, 1),
					sheet => values(sheet, 0, "x"),
					sheet => insert(sheet, "rows", 0)
				)
			).toBe(anonymous("S.A2:S.B6", `<table:filter>${condition(0, "=", "x")}</table:filter>`))
		})

		it("gives a named range its buttons back, not its criteria", async () => {
			const filter = `<table:filter>${condition(1, "top values", "2")}</table:filter>`

			expect(
				await edited(
					{ body: table("S", "", GRID) + ranges(sales("S.A1:S.B5", `${filter}${SORT(1)}`)) },
					sheet => toggle(sheet, 1),
					sheet => toggle(sheet, 1)
				)
			).toBe(ranges(sales("S.A1:S.B5", SORT(1))))
		})

		it("lets a named range go whose cells were shifted within rows, its filter off", async () => {
			const at = (body: string): OdsParts => ({ body: table("S", "", GRID) + ranges(body) })
			const off =
				(startCol: number) =>
				(sheet: number): SheetCommand => ({
					type: "filter.toggle",
					sheet,
					range: { startRow: 0, startCol, endRow: 4, endCol: startCol + 1 },
					active: { row: 0, col: startCol }
				})
			const shift =
				(startRow: number) =>
				(sheet: number): SheetCommand => ({
					type: "cells.shift",
					sheet,
					range: { startRow, startCol: 0, endRow: startRow + 9, endCol: 0 },
					edit: "delete",
					axis: "cols"
				})
			const parts = at(sales("S.B1:S.C5", SORT(1)))
			const named = (inner: string): string =>
				`<table:database-range table:name="Sales" table:target-range-address="S.B1:S.C5"${HEADER}>${inner}</table:database-range>`

			expect(await edited(parts, shift(0))).toBe(ranges(sales("S.A1:S.B5", SORT(1))))
			expect(await edited(parts, shift(0), off(0))).toBe("")
			expect(await edited(parts, off(1), shift(0))).toBe("")
			expect(await edited(parts, off(1), shift(0), off(1))).toBe(ranges(range("__Anonymous_Sheet_DB__0", "S.B1:S.C5")))
			expect(await edited(parts, off(1), shift(5))).toBe(ranges(named(SORT(1))))
		})

		it("lets the rows and columns of a named range move once its filter was off when saved", async () => {
			const { session, sheets } = await open(SALES)

			await run(session, toggle(sheets[0] ?? 0, 1))

			const first = await saved(session)

			session.close()

			const plain = (address: string, inner: string): string =>
				ranges(
					`<table:database-range table:name="Sales" table:target-range-address="${address}"${HEADER}>${inner}</table:database-range>`
				)

			for (const [command, expected] of [
				[(sheet: number) => insert(sheet, "rows", 2), plain("S.A1:S.B6", `${SORT(1)}${SUBTOTALS(0, 1)}`)],
				[(sheet: number) => remove(sheet, "rows", 2), plain("S.A1:S.B4", `${SORT(1)}${SUBTOTALS(0, 1)}`)],
				[(sheet: number) => insert(sheet, "cols", 1), plain("S.A1:S.C5", `${SORT(2)}${SUBTOTALS(0, 2)}`)],
				[(sheet: number) => remove(sheet, "cols", 0), plain("S.A1:S.A5", SORT(0))]
			] as const) {
				const again = await openBytes(first)

				await run(again.session, command(again.sheets[0] ?? 0))
				expect(await written(again.session)).toBe(expected)
				again.session.close()
			}
		})

		it("moves what a range without buttons names by position", () => {
			const plain = (address: string, inner: string, attributes = ""): string =>
				`<table:database-range table:name="Sales" table:target-range-address="${address}"${attributes}>${inner}</table:database-range>`
			const at = (axis: "rows" | "cols", type: "insert" | "delete", index: number): Shifter => {
				const same = SourceAxis.identity(1000)

				return new Shifter(
					new Map([
						["S", { name: "S", rows: same, cols: same, [axis]: same.shifted({ axis, type, at: index, count: 1 }, axis, 1000) }]
					])
				)
			}
			const both = plain("S.A1:S.B5", `${SORT(1)}${SUBTOTALS(0, 1)}`)
			const records = ' table:orientation="column"'

			expect(movedRange(both, at("cols", "insert", 1))).toBe(plain("S.A1:S.C5", `${SORT(2)}${SUBTOTALS(0, 2)}`))
			expect(movedRange(both, at("cols", "delete", 0))).toBe(plain("S.A1:S.A5", SORT(0)))
			expect(movedRange(both, at("rows", "insert", 1))).toBe(plain("S.A1:S.B6", `${SORT(1)}${SUBTOTALS(0, 1)}`))
			expect(movedRange(plain("S.A1:S.B5", SORT(2), records), at("rows", "insert", 1))).toBe(plain("S.A1:S.B6", SORT(3), records))
			expect(movedRange(both, at("cols", "insert", 9))).toBe(both)
			expect(
				movedRange('<table:database-range table:name="Sales" table:target-range-address="S.A1:S.B5"/>', at("rows", "insert", 0))
			).toBe('<table:database-range table:name="Sales" table:target-range-address="S.A2:S.B6"/>')
		})

		it("lets a named range deleted whole go", async () => {
			expect(await edited(SALES, sheet => remove(sheet, "rows", 0, 5))).toBe("")
		})

		it("gives a new filter a name no range has", async () => {
			const { session, sheets } = await open({
				body: table("A", "", GRID) + table("B", "", GRID) + ranges(range("__Anonymous_Sheet_DB__1", "A.A1:A.B5"))
			})

			await run(session, toggle(sheets[1] ?? 0, 1))

			expect(await written(session)).toBe(
				ranges(range("__Anonymous_Sheet_DB__1", "A.A1:A.B5"), range("__Anonymous_Sheet_DB__0", "B.A1:B.B5"))
			)
			session.close()
		})
	})

	describe("with conditions the model does not hold", () => {
		const UNREAD = condition(1, "top values", "2")
		const body = (filter: string, grid: string): OdsParts => ({
			body: table("S", "", grid) + ranges(range("__Anonymous_Sheet_DB__0", "S.A1:S.C5", filter))
		})
		const after = (filter: string, ...commands: ((sheet: number) => SheetCommand)[]): Promise<string> =>
			afterOn(GRID, filter, ...commands)
		const afterOn = async (grid: string, filter: string, ...commands: ((sheet: number) => SheetCommand)[]): Promise<string> => {
			const { session, sheets } = await open(body(filter, grid))

			for (const command of commands) await run(session, command(sheets[0] ?? 0))

			const text = await written(session)

			session.close()

			return /<table:filter[ >].*<\/table:filter>/.exec(text)?.[0] ?? ""
		}

		it("keeps them with rows and columns moved", async () => {
			const filter = `<table:filter>${UNREAD}</table:filter>`

			expect(await after(filter, sheet => insert(sheet, "rows", 2))).toBe(filter)
			expect(await after(filter, sheet => insert(sheet, "cols", 1))).toBe(
				`<table:filter>${condition(2, "top values", "2")}</table:filter>`
			)
			expect(await after(filter, sheet => remove(sheet, "cols", 1))).toBe("")
		})

		it("drops them once the filter is cleared, with no criteria or none of its rows hidden left", async () => {
			const clear = (sheet: number): SheetCommand => ({ type: "filter.clear", sheet, row: 0, col: 0 })
			const only = `<table:filter>${UNREAD}</table:filter>`
			const hidden = GRID.replace(
				"<table:table-row table:number-rows-repeated",
				'<table:table-row table:visibility="filter" table:number-rows-repeated'
			)

			expect(await after(and(condition(0, "=", "1"), UNREAD), clear)).toBe("")
			expect(await afterOn(hidden, only, sheet => insert(sheet, "rows", 2))).toBe(only)
			expect(await afterOn(hidden, only, clear)).toBe("")

			const hide =
				(row: number) =>
				(sheet: number): SheetCommand => ({
					type: "axis.hide",
					sheet,
					axis: "rows",
					spans: [{ start: row, end: row }],
					hidden: true
				})

			// Rows hidden by hand since, one of the filter's own among them.
			expect(await afterOn(hidden, only, hide(4))).toBe(only)
			expect(await afterOn(hidden, only, clear, hide(4))).toBe("")
			expect(await afterOn(hidden, only, clear, hide(2))).toBe("")
			expect(
				await afterOn(
					hidden,
					only,
					sheet => insert(sheet, "rows", 2),
					sheet => remove(sheet, "rows", 1),
					hide(4)
				)
			).toBe(only)
			expect(
				await afterOn(
					hidden,
					only,
					sheet => values(sheet, 0, "1"),
					sheet => ({ type: "filter.column", sheet, row: 0, col: 0, criteria: null })
				)
			).toBe("")
		})

		it("moves the cells of another sheet their values are read from", async () => {
			const from = (source: string): string =>
				range("Sales", "S.A1:S.C5", `<table:filter table:condition-source="cell-range"${source}>${UNREAD}</table:filter>`)
			const address = (row: number): string => ` table:condition-source-range-address="T.A${row}:T.B${row + 1}"`
			const parts = { body: table("S", "", GRID) + table("T", "", GRID) + ranges(from(address(1))) }
			const moved = await open(parts)

			await run(moved.session, insert(moved.sheets[1] ?? 0, "rows", 0))
			expect(await written(moved.session)).toBe(ranges(from(address(2))))
			moved.session.close()

			const deleted = await open(parts)

			await run(deleted.session, { type: "sheet.delete", sheet: deleted.sheets[1] ?? 0 })
			expect(await written(deleted.session)).toBe(ranges(from("")))
			deleted.session.close()
		})

		it("moves the cells their values are read from", async () => {
			const from = (row: number): string =>
				`<table:filter table:condition-source="cell-range" table:condition-source-range-address="S.D${row}:S.D${row + 1}">${UNREAD}</table:filter>`

			expect(await after(from(1), sheet => insert(sheet, "rows", 0))).toBe(from(2))
			expect(await after(from(1), sheet => remove(sheet, "rows", 0, 2))).toBe(
				`<table:filter table:condition-source="cell-range">${UNREAD}</table:filter>`
			)
		})

		it("keeps those joined by and on other columns when one column's change", async () => {
			const read = condition(0, "=", "1")

			expect(await after(and(read, UNREAD), sheet => values(sheet, 0, "x"))).toBe(and(condition(0, "=", "x"), UNREAD))
			expect(await after(and(read, UNREAD), sheet => values(sheet, 1, "2"))).toBe(and(read, condition(1, "=", "2")))
			expect(
				await after(
					and(read, UNREAD),
					sheet => values(sheet, 2, "c"),
					sheet => insert(sheet, "cols", 0)
				)
			).toBe(and(read, condition(2, "=", "c"), UNREAD))
		})

		it("keeps nested ones while none is deleted", async () => {
			const either = (a: number, b: number): string =>
				`<table:filter-or>${condition(a, "=", "a")}${condition(b, "=", "b")}</table:filter-or>`

			expect(await after(and(condition(0, "=", "1"), either(1, 2)), sheet => insert(sheet, "cols", 1))).toBe(
				and(condition(0, "=", "1"), either(2, 3))
			)
			expect(await after(and(condition(0, "=", "1"), either(1, 2)), sheet => remove(sheet, "cols", 2))).toBe("")
			expect(await after(and(condition(0, "=", "1"), either(1, 2)), sheet => values(sheet, 0, "x"))).toBe(
				`<table:filter>${condition(0, "=", "x")}</table:filter>`
			)

			// A group of and inside one of and, which the reader takes for nested too.
			const inner = `<table:filter-and>${condition(1, "=", "1")}${UNREAD}</table:filter-and>`

			expect(await after(and(condition(0, "=", "1"), inner), sheet => values(sheet, 2, "c"))).toBe(
				`<table:filter>${condition(2, "=", "c")}</table:filter>`
			)
		})
	})
})

describe("ODS tables without rows", () => {
	const FORMS: readonly (readonly [string, string])[] = [
		["closed in its own tag", '<table:table table:name="Empty"/>'],
		["empty", '<table:table table:name="Empty"></table:table>'],
		["of columns only", '<table:table table:name="Empty"><table:table-column table:number-columns-repeated="3"/></table:table>']
	]
	const EDITS: readonly (readonly [string, (data: number, empty: number) => SheetCommand])[] = [
		["a cell of the other sheet", data => set(data, 0, 0, "9")],
		["a cell of its own", (_, empty) => set(empty, 1, 1, "9")],
		["a rename", (_, empty) => ({ type: "sheet.rename", sheet: empty, name: "T" })],
		["a rename of the other sheet", data => ({ type: "sheet.rename", sheet: data, name: "T" })],
		["a tab colour", (_, empty) => ({ type: "sheet.tabColor", sheet: empty, color: 0xff0000 })],
		["a move", (_, empty) => ({ type: "sheet.move", sheet: empty, to: 0 })],
		["hiding", (_, empty) => ({ type: "sheet.state", sheet: empty, state: "hidden" })],
		["protection", (_, empty) => ({ type: "sheet.protect", sheet: empty, allows: ["selectLockedCells", "insertRows"] })],
		["a new sheet", () => ({ type: "sheet.add", index: 2, name: "New" })],
		["the other sheet deleted", data => ({ type: "sheet.delete", sheet: data })],
		["its own deletion", (_, empty) => ({ type: "sheet.delete", sheet: empty })]
	]

	for (const [form, markup] of FORMS)
		it.each(EDITS)(`saves %s with one ${form}`, async (_, command) => {
			const { session, sheets } = await open({ body: table("S", "", GRID) + markup })

			await run(session, command(sheets[0] ?? 0, sheets[1] ?? 0))

			// The save's own proof compares every sheet read back with the model.
			await saved(session)
			session.close()
		})
})
