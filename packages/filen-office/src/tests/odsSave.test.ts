import { describe, expect, it } from "vitest"
import { bytesSource } from "../core/opc/index"
import { openOds } from "../core/ods/open"
import { odsProof } from "../core/ods/write/save"
import { sameRects, validationRects } from "../core/ods/write/validations"
import type { SheetValidationRule } from "../core/sheet/dv/xlsx"
import type { SheetCommand } from "../core/sheet/protocol"
import { inThreadSheetHost } from "../dom/sheet/host"
import { ODS_NS, odsBytes, odsContent, odsDocument, shownRows, table, type OdsParts } from "./odsFixtures"
import { IMMEDIATE } from "./sheetSessionFixtures"
import { budget, cpuMs } from "./timing"
import { unzipSync, strFromU8 } from "fflate"
import { openingTag, printRanges, replaceAttribute, topElements } from "../core/ods/write/content"
import { paragraphs, whiteSpaceEdges } from "../core/ods/write/cells"

// Saving an OpenDocument spreadsheet: an untouched save is the source, an edit rewrites only what it changed, and
// every save reads back as the session shows it.

async function open(parts: OdsParts | Uint8Array) {
	const host = inThreadSheetHost()
	const bytes = parts instanceof Uint8Array ? parts : odsBytes(parts)
	const result = await host.open(
		bytes,
		{ kind: "ods", slicing: IMMEDIATE, settings: { clock: () => Date.UTC(2023, 2, 15, 12), author: "Test" } },
		() => undefined
	)

	if (result.kind !== "opened") throw new Error(result.kind === "failed" ? result.message : result.kind)

	const session = result.session
	const verdict = await session.intent()

	return { session, bytes, verdict, sheet: result.info.sheets[0]?.id ?? 0 }
}

function set(sheet: number, row: number, col: number, input: string): SheetCommand {
	return { type: "cells.set", sheet, cells: { rows: Uint32Array.of(row), cols: Uint16Array.of(col), inputs: [input] } }
}

async function saved(session: Awaited<ReturnType<typeof open>>["session"]): Promise<Uint8Array> {
	const result = await session.save()

	if (!result.ok) throw new Error(`${result.reason}: ${result.message}`)

	return result.bytes
}

async function rows(bytes: Uint8Array, sheet = 0): Promise<string[][]> {
	const opened = await openOds(bytesSource(bytes))

	if (!opened.ok) throw new Error(opened.message)

	const document = odsDocument(opened)

	await document.readyAllSheets()

	return shownRows(document, sheet)
}

const ROWS =
	'<table:table-column table:number-columns-repeated="3"/><table:table-row><table:table-cell office:value-type="float" office:value="1"><text:p>1</text:p></table:table-cell><table:table-cell office:value-type="string"><text:p>a</text:p></table:table-cell><table:table-cell table:formula="of:=[.A1]*2" office:value-type="float" office:value="2"><text:p>2</text:p></table:table-cell></table:table-row><table:table-row table:number-rows-repeated="3"><table:table-cell office:value-type="float" office:value="7"><text:p>7</text:p></table:table-cell><table:table-cell table:number-columns-repeated="2"/></table:table-row>'

describe("an ODS save", () => {
	it("is writable and saves untouched as the source's bytes", async () => {
		const { session, bytes, verdict } = await open({ body: table("One", "", ROWS) })

		expect(verdict.state).toBe("writable")
		expect(await saved(session)).toEqual(bytes)
		session.close()
	})

	it("writes a volatile formula's stored result as its text when the session shows another, recalculated", async () => {
		const { session, sheet } = await open({
			body: table(
				"One",
				'<table:table-row><table:table-cell table:formula="of:=INDIRECT(&quot;FOO&quot;)" office:value-type="float" office:value="0"/></table:table-row>'
			)
		})
		const noted = await session.command({ type: "note.set", sheet, row: 0, col: 0, text: "A note" })

		expect(noted.ok).toBe(true)

		const written = await saved(session)
		const cell = /<table:table-cell table:formula="of:=INDIRECT[^>]*>.*?<\/table:table-cell>/su.exec(odsContent(written))?.[0] ?? ""

		expect(cell).toContain('office:value-type="float" office:value="0"')
		expect(cell).toContain("<text:p>0</text:p>")
		expect(cell).not.toContain("#REF!")
		session.close()
	})

	it("writes an edited cell, copying the rows it left alone", async () => {
		const { session, sheet } = await open({ body: table("One", "", ROWS) })
		const result = await session.command(set(sheet, 0, 1, "hello"))

		expect(result.ok).toBe(true)

		const written = await saved(session)

		expect(await rows(written)).toEqual([["1", "hello", "2"], ["7"], ["7"], ["7"]])
		expect(odsContent(written)).toContain(
			'<table:table-row table:number-rows-repeated="3"><table:table-cell office:value-type="float" office:value="7"><text:p>7</text:p></table:table-cell><table:table-cell table:number-columns-repeated="2"/></table:table-row>'
		)
		session.close()
	})

	it("splits a repeated row an edit cut into", async () => {
		const { session, sheet } = await open({ body: table("One", "", ROWS) })

		await session.command(set(sheet, 2, 0, "8"))

		const written = await saved(session)

		expect(await rows(written)).toEqual([["1", "a", "2"], ["7"], ["8"], ["7"]])
		session.close()
	})

	it("recalculates and writes a formula's result and keeps its OpenFormula", async () => {
		const { session, sheet } = await open({ body: table("One", "", ROWS) })

		await session.command(set(sheet, 0, 0, "5"))

		const written = await saved(session)

		expect(await rows(written)).toEqual([["5", "a", "10"], ["7"], ["7"], ["7"]])
		expect(odsContent(written)).toContain('table:formula="of:=[.A1]*2"')
		session.close()
	})

	it("marks an error result with LibreOffice's calcext only where the document already declares it", async () => {
		const strict = ODS_NS.split(" ")
			.filter(declaration => !declaration.startsWith("xmlns:calcext="))
			.join(" ")

		for (const [namespaces, marked] of [
			[ODS_NS, true],
			[strict, false]
		] as const) {
			const { session, sheet } = await open({ namespaces, body: table("One", "", ROWS) })

			await session.command(set(sheet, 1, 1, "=1/0"))

			const written = await saved(session)

			expect(odsContent(written).includes('calcext:value-type="error"')).toBe(marked)
			expect((await rows(written))[1]).toEqual(["7", "#DIV/0!"])
			session.close()
		}
	})

	it("writes an error typed in a document without calcext as a formula of that error alone, reading back as it", async () => {
		const strict = ODS_NS.split(" ")
			.filter(declaration => !declaration.startsWith("xmlns:calcext="))
			.join(" ")
		const { session, sheet } = await open({ namespaces: strict, body: table("One", "", ROWS) })

		for (const [row, error] of ["#N/A", "#DIV/0!", "#NAME?", "#NUM!", "#REF!", "#VALUE!"].entries()) {
			expect((await session.command(set(sheet, 4 + row, 0, error))).ok).toBe(true)
		}

		const written = await saved(session)
		const xml = odsContent(written)

		expect(xml).toContain('table:formula="of:=#N/A" office:value-type="float" office:value="0"><text:p>#N/A</text:p>')
		expect(xml).not.toContain("calcext:value-type")
		expect((await rows(written)).slice(4)).toEqual([["#N/A"], ["#DIV/0!"], ["#NAME?"], ["#NUM!"], ["#REF!"], ["#VALUE!"]])
		session.close()
	})

	it("refuses there #NULL!, which LibreOffice does not read back from its OpenFormula constant as the same error", async () => {
		const strict = ODS_NS.split(" ")
			.filter(declaration => !declaration.startsWith("xmlns:calcext="))
			.join(" ")
		const { session, sheet } = await open({ namespaces: strict, body: table("One", "", ROWS) })

		for (const error of ["#NULL!"]) {
			const result = await session.command(set(sheet, 1, 1, error))

			expect([error, result.ok ? null : result.refusal]).toEqual([error, { reason: "unsupported", detail: "errorValue" }])
		}

		expect(await saved(session)).toEqual(odsBytes({ namespaces: strict, body: table("One", "", ROWS) }))
		session.close()
	})

	it("refuses #NULL! where the document declares calcext too, typed or pasted, and takes text other errors are", async () => {
		const { session, sheet } = await open({ body: table("One", "", ROWS) })

		for (const command of [
			set(sheet, 1, 1, "#NULL!"),
			{ type: "clipboard.paste", sheet, at: { row: 1, col: 1 }, text: "#NULL!" }
		] as SheetCommand[]) {
			const result = await session.command(command)

			expect(result.ok ? null : result.refusal).toEqual({ reason: "unsupported", detail: "errorValue" })
		}

		expect((await session.command(set(sheet, 1, 1, "#SPILL!"))).ok).toBe(true)
		expect((await session.command(set(sheet, 1, 2, "#CALC!"))).ok).toBe(true)
		expect((await rows(await saved(session)))[1]).toEqual(["7", "#SPILL!", "#CALC!"])
		session.close()
	})

	for (const [label, text] of [
		["a vertical tab", "Title\u000bSub"],
		["a bell", "a\u0007b"],
		["U+FFFE", "a\ufffeb"],
		["an unpaired surrogate", "a\ud83db"]
	] as const)
		it(`refuses text with ${label} inside a word, and saves without it`, async () => {
			const { session, sheet } = await open({ body: table("One", "", ROWS) })

			for (const command of [
				set(sheet, 1, 1, text),
				{ type: "clipboard.paste", sheet, at: { row: 1, col: 1 }, text }
			] as SheetCommand[]) {
				const result = await session.command(command)

				expect(result.ok ? null : result.refusal?.reason).toBe("encoding")
			}

			await session.command(set(sheet, 1, 1, "a\u{1f600}b"))

			expect((await rows(await saved(session)))[1]).toEqual(["7", "a\u{1f600}b"])
			session.close()
		})

	it("writes a carriage return in a cell's text as a line end, and a formula's as it is", async () => {
		const { session, sheet } = await open({ body: table("One", "", ROWS) })

		expect((await session.command(set(sheet, 1, 1, "a\r\nb\rc"))).ok).toBe(true)
		expect((await session.command(set(sheet, 2, 1, '="a"&CHAR(13)&"b"'))).ok).toBe(true)

		const xml = odsContent(await saved(session))

		expect(xml).toContain("<text:p>a</text:p><text:p>b</text:p><text:p>c</text:p>")
		expect(xml).toContain('office:string-value="a&#13;b"')
		session.close()
	})

	it("keeps a frame anchored to a cell written again once, its image inside it", async () => {
		const frame =
			'<draw:frame draw:name="Image 1" svg:width="1cm" svg:height="1cm" svg:x="0cm" svg:y="0cm"><draw:image xlink:href="Pictures/a.png" xlink:type="simple"><text:p/></draw:image></draw:frame>'
		const { session, sheet } = await open({
			body: table(
				"One",
				`<table:table-row><table:table-cell office:value-type="float" office:value="1"><text:p>1</text:p>${frame}</table:table-cell></table:table-row>`
			)
		})

		await session.command(set(sheet, 0, 0, "2"))

		const xml = odsContent(await saved(session))

		expect(xml).toContain(`<text:p>2</text:p>${frame}</table:table-cell>`)
		expect(xml.split("<draw:image").length - 1).toBe(1)
		session.close()
	})

	it("keeps a date cell's calendar date under any null date (ODF 1.3 Part 3 §19.379, §19.639)", async () => {
		const body =
			'<table:calculation-settings><table:null-date table:date-value="1900-01-01"/></table:calculation-settings>' +
			table(
				"One",
				'<table:table-row><table:table-cell office:value-type="date" office:date-value="2024-01-01"><text:p>2024-01-01</text:p></table:table-cell><table:table-cell office:value-type="float" office:value="1"><text:p>1</text:p></table:table-cell></table:table-row>'
			)
		const { session, sheet } = await open({ body })

		// The date (45292 on the engine's 1899-12-30 base) shows in the standard date format: it has no data style.
		expect((await rows(odsBytes({ body })))[0]?.[0]).toBe("1/1/2024")

		await session.command(set(sheet, 0, 1, "2"))

		const unrelated = odsContent(await saved(session))

		expect(unrelated).toContain('office:date-value="2024-01-01"')
		expect(unrelated).toContain('<table:null-date table:date-value="1900-01-01"/>')

		await session.command(set(sheet, 0, 0, "2024-02-01"))

		const typed = odsContent(await saved(session))

		expect(typed).toContain('office:date-value="2024-02-01"')
		expect(typed).not.toContain('office:date-value="2024-01-01"')
		session.close()
	})
})

// ODF 1.3 Part 2 §3.8: the preview shows the document as it opens; a save that rewrites it cannot redraw it.
describe("an ODS save's preview image", () => {
	const THUMBNAIL = "Thumbnails/thumbnail.png"
	const PNG = Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)
	const withPreview = (parts: Partial<OdsParts> = {}): Uint8Array =>
		odsBytes({ body: table("One", "", ROWS), extra: [{ name: THUMBNAIL, data: PNG }], ...parts })
	const manifest = (bytes: Uint8Array): string => strFromU8(unzipSync(bytes)["META-INF/manifest.xml"] ?? new Uint8Array(0))

	it("is dropped with its manifest entry once a cell is edited", async () => {
		const { session, sheet } = await open(withPreview())

		await session.command(set(sheet, 0, 1, "hello"))

		const written = await saved(session)

		expect(Object.keys(unzipSync(written))).not.toContain(THUMBNAIL)
		expect(manifest(written)).not.toContain(THUMBNAIL)
		expect(manifest(written)).toContain('manifest:full-path="content.xml"')
		expect(await rows(written)).toEqual([["1", "hello", "2"], ["7"], ["7"], ["7"]])
		session.close()
	})

	it("is kept by a save that writes nothing new", async () => {
		const { session, sheet, bytes } = await open(withPreview())

		expect(await saved(session)).toEqual(bytes)

		await session.command(set(sheet, 0, 1, "hello"))
		await session.undo()

		const written = await saved(session)

		expect(unzipSync(written)[THUMBNAIL]).toEqual(PNG)
		expect(manifest(written)).toContain(THUMBNAIL)
		session.close()
	})

	it("is dropped while a new settings.xml is listed in the same manifest", async () => {
		const { session, sheet } = await open(withPreview())

		await session.command({ type: "view.freeze", sheet, rows: 2, cols: 0 })

		const written = await saved(session)
		const files = unzipSync(written)

		expect(Object.keys(files)).toContain("settings.xml")
		expect(Object.keys(files)).not.toContain(THUMBNAIL)
		expect(manifest(written)).toContain('manifest:full-path="settings.xml"')
		expect(manifest(written)).not.toContain(THUMBNAIL)
		session.close()
	})
})

describe("an ODS save of whole-column validations", () => {
	const RULE = (name: string, col: string): string =>
		`<table:content-validation table:name="${name}" table:condition="of:cell-content-is-in-list(&quot;Yes&quot;;&quot;No&quot;)" table:allow-empty-cell="true" table:base-cell-address="One.${col}1">` +
		'<table:help-message table:title="Pick" table:display="true"><text:p>yes or no</text:p></table:help-message></table:content-validation>'
	const NAMES = ["val1", "val2", "val3", "val4"]
	const RULES = `<table:content-validations>${NAMES.map((name, k) => RULE(name, String.fromCharCode(65 + k))).join("")}</table:content-validations>`
	const COLUMNS = `<table:table-row table:number-rows-repeated="1048576">${NAMES.map(name => `<table:table-cell table:content-validation-name="${name}"/>`).join("")}</table:table-row>`

	it("maps the rules through an inserted row by runs of rows, not one rectangle per row", async () => {
		const { session, sheet } = await open({ body: RULES + table("One", COLUMNS) })
		const started = cpuMs()

		expect((await session.command({ type: "axis.insert", sheet, axis: "rows", at: 2, count: 1 })).ok).toBe(true)

		const written = await saved(session)
		// One rectangle per row of each column was seconds of work and hundreds of MB.
		const spent = cpuMs() - started

		session.close()

		const back = await open(written)
		const layout = await back.session.layout(back.sheet)

		const quads = [...(layout.extensions?.validations?.ranges ?? [])]
		// Each column's rows covered, as [first, last] runs (quads are [startRow, startCol, endRow, endCol]).
		const covered = NAMES.map((_, col) => {
			const runs: [number, number][] = []

			for (let k = 0; k + 3 < quads.length; k += 4)
				if ((quads[k + 1] ?? 0) <= col && col <= (quads[k + 3] ?? 0)) runs.push([quads[k] ?? 0, quads[k + 2] ?? 0])

			return runs
				.sort((a, b) => a[0] - b[0])
				.reduce<[number, number][]>((out, run) => {
					const last = out[out.length - 1]

					if (last !== undefined && last[1] + 1 === run[0]) last[1] = run[1]
					else out.push(run)

					return out
				}, [])
		})

		// Every rule still covers its whole column, the inserted row with it.
		expect(covered).toEqual(NAMES.map(() => [[0, 1048575]]))
		expect(spent).toBeLessThan(budget(1000))
		back.session.close()
	})
})

// A cell names one validation, however many of the rule's ranges hold it, and a validation's relative references are
// written for its base cell (ODF 1.3 Part 3 §19.584), so an element is shared only by rules written for the same cell.
describe("an ODS save of validations an edit set", () => {
	const RULE: SheetValidationRule = {
		type: "custom",
		operator: "between",
		value1: "=TRUE",
		value2: "",
		allowBlank: true,
		inCellDropdown: true,
		showInputMessage: false,
		promptTitle: "",
		prompt: "",
		showErrorMessage: false,
		errorStyle: "stop",
		errorTitle: "",
		error: ""
	}
	// D1:F9 hold 1, 2, 3 and on along each row; column A's rows from `from` name "v" and B2 "w".
	const grid = (from: number): string =>
		Array.from({ length: 9 }, (_, row) => {
			const cells = [3, 4, 5].map(col => {
				const value = String(row * 3 + col - 2)

				return `<table:table-cell office:value-type="float" office:value="${value}"><text:p>${value}</text:p></table:table-cell>`
			})
			const named = row + 1 >= from && row + 1 < from + 3 ? ' table:content-validation-name="v"' : ""

			return `<table:table-row><table:table-cell${named}/><table:table-cell${row === 1 ? ' table:content-validation-name="w"' : ""}/><table:table-cell/>${cells.join("")}</table:table-row>`
		}).join("")
	const element = (name: string, condition: string, base: string): string =>
		`<table:content-validation table:name="${name}" table:condition="of:${condition}" table:allow-empty-cell="true" table:base-cell-address="S.${base}"/>`
	const source = (condition: string, from = 2, more = "") =>
		open({
			body: `<table:content-validations>${element("v", condition, `A${String(from)}`)}${more}</table:content-validations>${table("S", grid(from))}`
		})
	const at = (row: number, col: number, endRow = row, endCol = col) => ({ startRow: row, startCol: col, endRow, endCol })
	type Session = Awaited<ReturnType<typeof open>>["session"]
	const items = async (session: Session, sheet: number, row: number, col: number): Promise<string[] | undefined> =>
		(await session.query("validation.list", { sheet, row, col }))?.items.map(item => item.text)
	const typed = async (session: Session, sheet: number, row: number, col: number): Promise<string | undefined> =>
		(await session.query("validation.rule", { sheet, row, col }))?.value1
	const elements = (bytes: Uint8Array): number => odsContent(bytes).split("<table:content-validation ").length - 1

	it("saves a rule set over ranges that overlap", async () => {
		for (const ranges of [
			[at(0, 0, 3, 1), at(2, 1, 5, 2)],
			[at(1, 1), at(1, 1)]
		]) {
			const { session, sheet } = await open({ body: table("S", grid(20)) })

			expect((await session.command({ type: "validation.set", sheet, ranges, rule: RULE })).ok).toBe(true)

			const back = await open(await saved(session))

			for (const range of ranges)
				for (let row = range.startRow; row <= range.endRow; row++)
					for (let col = range.startCol; col <= range.endCol; col++)
						expect(await typed(back.session, back.sheet, row, col)).toBe("=TRUE")

			session.close()
			back.session.close()
		}
	})

	it("compares the rules on each cell, not how many rectangles put them there", () => {
		const rect = (startRow: number, endRow: number, name: string) => ({ range: at(startRow, 0, endRow, 0), name })

		expect(sameRects([rect(0, 2, "R"), rect(1, 2, "R")], [rect(0, 2, "R")])).toBe(true)
		expect(sameRects([rect(0, 2, "R"), rect(1, 2, "Q")], [rect(0, 2, "R")])).toBe(false)
		expect(sameRects([rect(0, 2, "R"), rect(1, 3, "R")], [rect(0, 2, "R")])).toBe(false)
	})

	it("compares what each cell's rule reads, however its ranges are grouped", () => {
		const rects = (...rules: readonly (readonly [string, string])[]) =>
			validationRects(
				`<dataValidations>${rules.map(([sqref, list]) => `<dataValidation type="list" sqref="${sqref}"><formula1>${list}</formula1></dataValidation>`).join("")}</dataValidations>`
			)

		expect(sameRects(rects(["A2:A4", "D2:D4"], ["B2:B4", "D2:D4"]), rects(["A2:B4", "D2:D4"]))).toBe(false)
		expect(sameRects(rects(["A2:A4", "D2:D4"], ["B2:B4", "E2:E4"]), rects(["A2:B4", "D2:D4"]))).toBe(true)
		expect(sameRects(rects(["A2", "$D$2:$D$4"], ["A3:A4", "$D$2:$D$4"]), rects(["A2:A4", "$D$2:$D$4"]))).toBe(true)
	})

	it("writes a formula the source holds for another cell as a rule of its own", async () => {
		for (const col of [0, 2]) {
			const { session, sheet } = await source("is-true-formula([.B2]&gt;0)")

			expect(
				(await session.command({ type: "validation.set", sheet, ranges: [at(0, col)], rule: { ...RULE, value1: "=B2>0" } })).ok
			).toBe(true)

			const back = await open(await saved(session))

			expect(await typed(back.session, back.sheet, 0, col)).toBe("=B2>0")
			expect(await typed(back.session, back.sheet, 1, 0)).toBe("=B2>0")
			session.close()
			back.session.close()
		}
	})

	it("keeps the cells a list beside one of the same text reads", async () => {
		for (const [row, col] of [
			[1, 1],
			[4, 0]
		] as const) {
			const { session, sheet } = await source("cell-content-is-in-list([.D2:.D4])")

			expect(
				(
					await session.command({
						type: "validation.set",
						sheet,
						ranges: [at(row, col)],
						rule: { ...RULE, type: "list", value1: "=D2:D4" }
					})
				).ok
			).toBe(true)
			expect(await items(session, sheet, row, col)).toEqual(["4", "7", "10"])

			const back = await open(await saved(session))

			expect(await items(back.session, back.sheet, row, col)).toEqual(["4", "7", "10"])
			expect(await items(back.session, back.sheet, 2, 0)).toEqual(["7", "10", "13"])
			session.close()
			back.session.close()
		}
	})

	it("keeps two source rules of the same text and other base cells apart", async () => {
		const { session, sheet } = await source(
			"cell-content-is-in-list([.D2:.D4])",
			2,
			element("w", "cell-content-is-in-list([.D2:.D4])", "B2")
		)

		expect((await session.command({ type: "validation.set", sheet, ranges: [at(1, 2)], rule: RULE })).ok).toBe(true)

		const written = await saved(session)
		const back = await open(written)

		expect(await items(back.session, back.sheet, 1, 0)).toEqual(["4", "7", "10"])
		expect(await items(back.session, back.sheet, 1, 1)).toEqual(["4", "7", "10"])
		// Both source elements named still, one added.
		expect(elements(written)).toBe(3)
		session.close()
		back.session.close()
	})

	it("saves rows put in and taken out between a relative list and its cells", async () => {
		for (const insert of [true, false]) {
			const { session, sheet } = await source("cell-content-is-in-list([.D1:.D3])", 6)
			const edit = { sheet, axis: "rows", at: 4, count: 1 } as const

			expect((await session.command(insert ? { type: "axis.insert", ...edit } : { type: "axis.delete", ...edit })).ok).toBe(true)

			const row = insert ? 6 : 4
			const back = await open(await saved(session))

			expect(await items(back.session, back.sheet, row, 0)).toEqual(["1", "4", "7"])
			expect(await items(back.session, back.sheet, row + 1, 0)).toEqual(await items(session, sheet, row + 1, 0))
			session.close()
			back.session.close()
		}
	})

	it("shares a source rule of absolute references, whatever cell it is set on", async () => {
		const { session, sheet } = await source("cell-content-is-in-list([.$D$2:.$D$4])")

		expect(
			(
				await session.command({
					type: "validation.set",
					sheet,
					ranges: [at(0, 2)],
					rule: { ...RULE, type: "list", value1: "=$D$2:$D$4" }
				})
			).ok
		).toBe(true)

		const written = await saved(session)

		expect(elements(written)).toBe(1)
		session.close()
	})

	it("keeps a rule whose base cell is not its first cell under its name", async () => {
		const { session, sheet } = await open({
			body: `<table:content-validations>${element("v", "is-true-formula([.B9]&gt;0)", "A9")}</table:content-validations>${table("S", grid(2))}`
		})

		expect((await session.command({ type: "validation.set", sheet, ranges: [at(1, 2)], rule: RULE })).ok).toBe(true)

		const written = await saved(session)

		expect(elements(written)).toBe(2)
		expect(odsContent(written).match(/table:content-validation-name="v"/g)).toHaveLength(3)
		session.close()
	})

	it('writes a message changed after another that holds a ">"', async () => {
		const said =
			'<table:help-message table:title="" table:display="true"><text:p>before</text:p></table:help-message><table:error-message table:title="" table:display="true"><text:p>&gt; 5</text:p></table:error-message>'
		const { session, sheet } = await open({
			body: `<table:content-validations><table:content-validation table:name="v" table:allow-empty-cell="true" table:base-cell-address="S.A2">${said}</table:content-validation></table:content-validations>${table("S", grid(2))}`
		})
		const held = await session.query("validation.rule", { sheet, row: 1, col: 0 })

		if (held === null) throw new Error("no rule")

		expect(
			(
				await session.command({
					type: "validation.set",
					sheet,
					ranges: [at(1, 0)],
					rule: { ...held, prompt: "after" }
				})
			).ok
		).toBe(true)

		const back = await open(await saved(session))
		const prompt = async (row: number) => (await back.session.query("validation.rule", { sheet: back.sheet, row, col: 0 }))?.prompt

		expect([await prompt(1), await prompt(2)]).toEqual(["after", "before"])
		session.close()
		back.session.close()
	})

	it("keeps a message's lines, and text that looks like an escape as it is", async () => {
		const said =
			'<table:help-message table:title="_x0041_" table:display="true"><text:p>_x0042_</text:p><text:p>b</text:p></table:help-message>'
		const { session, sheet } = await open({
			body: `<table:content-validations><table:content-validation table:name="v" table:allow-empty-cell="true" table:base-cell-address="S.A2">${said}</table:content-validation></table:content-validations>${table("S", grid(2))}`
		})
		const shown = async (from: Session, on: number, row: number) => {
			const rule = await from.query("validation.rule", { sheet: on, row, col: 0 })

			return [rule?.promptTitle, rule?.prompt]
		}

		expect(await shown(session, sheet, 1)).toEqual(["_x0041_", "_x0042_\nb"])
		expect(
			(
				await session.command({
					type: "validation.set",
					sheet,
					ranges: [at(7, 0)],
					rule: { ...RULE, type: "none", showInputMessage: true, promptTitle: "_x0043_", prompt: "c\n_x0044_" }
				})
			).ok
		).toBe(true)

		const written = await saved(session)
		const back = await open(written)

		expect(odsContent(written)).toContain("<text:p>c</text:p><text:p>_x0044_</text:p>")
		expect(await shown(back.session, back.sheet, 1)).toEqual(["_x0041_", "_x0042_\nb"])
		expect(await shown(back.session, back.sheet, 7)).toEqual(["_x0043_", "c\n_x0044_"])
		session.close()
		back.session.close()
	})

	it("writes a message's character XML cannot hold as its escape", async () => {
		const { session, sheet } = await open({ body: table("S", grid(2)) })
		const rule = { ...RULE, type: "none" as const, showInputMessage: true, prompt: "a\u0007b" }

		expect((await session.command({ type: "validation.set", sheet, ranges: [at(0, 0)], rule })).ok).toBe(true)

		const back = await open(await saved(session))

		expect((await back.session.query("validation.rule", { sheet: back.sheet, row: 0, col: 0 }))?.prompt).toBe("a_x0007_b")
		session.close()
		back.session.close()
	})
})

// A start tag's attributes in either quote and with space around "=", and ">" inside a value (XML 1.0 §3.1).
describe("an ODS save's markup helpers", () => {
	it("replaces and removes an attribute in either quote, never one a value holds", () => {
		const tag = "<table:table table:name='Sheet 1' table:style-name = \"ta1\">"

		expect(replaceAttribute(tag, "table:name", "Two")).toBe('<table:table table:style-name = "ta1" table:name="Two">')
		expect(replaceAttribute(tag, "table:style-name", undefined)).toBe("<table:table table:name='Sheet 1'>")
		expect(replaceAttribute('<a x:t=\' table:name="q"\' table:name="n"/>', "table:name", "m")).toBe(
			'<a x:t=\' table:name="q"\' table:name="m"/>'
		)
		expect(replaceAttribute('<a b="1>2">', "c", "3")).toBe('<a b="1>2" c="3">')
	})

	it("splits markup into its elements past a > inside a value", () => {
		expect(topElements("<a x=\"1>2\"/><b y='>'><c/></b><!-- > --><d/>")).toEqual(['<a x="1>2"/>', "<b y='>'><c/></b>", "<d/>"])
		expect(openingTag("<b y='>'><c/></b>")).toBe("<b y='>'>")
	})

	it("writes print areas whose sheet names hold a comma, an apostrophe or a bang", () => {
		expect(printRanges("'Q1, Q2'!$A$1:$D$20", "Q1, Q2")).toBe("$'Q1, Q2'.$A$1:$'Q1, Q2'.$D$20")
		expect(printRanges("'It''s'!$A$1:$B$2,'It''s'!$C$3", "It's")).toBe("$'It''s'.$A$1:$'It''s'.$B$2 $'It''s'.$C$3")
		expect(printRanges("'a!b'!$A$1", "a!b")).toBe("$'a!b'.$A$1")
		expect(printRanges("$B$2:$C$3", "S")).toBe("$S.$B$2:$S.$C$3")
		expect(printRanges("S!$1:$5", "S")).toBeUndefined()
	})

	it("keeps a link's leading, trailing and only white space outside it, as the expression it replaced split it", () => {
		const old = (body: string): [string, string, string] => {
			const edges = /^((?:<text:(?:tab|s)\b[^>]*\/>)*)([\s\S]*?)((?:<text:(?:tab|s)\b[^>]*\/>)*)$/.exec(body)

			return [edges?.[1] ?? "", edges?.[2] ?? body, edges?.[3] ?? ""]
		}

		for (const body of [
			"x",
			"<text:tab/>x",
			'x<text:s text:c="2"/>',
			'<text:s/><text:tab/>a<text:tab/>b <text:s text:c="3"/>c<text:tab/><text:s/>',
			'<text:tab/><text:s text:c="4"/><text:tab/>',
			"<text:span>x</text:span><text:tab/>",
			"<text:soft-page-break/>x"
		])
			expect(whiteSpaceEdges(body)).toEqual(old(body))

		expect(paragraphs("\t\t", null, "https://example.com/")).toBe("<text:p><text:tab/><text:tab/></text:p>")
	})

	it("writes a linked cell of tens of thousands of tabs in linear time", () => {
		const text = `x${"\t".repeat(30_000)}y`
		let least = Infinity

		for (let round = 0; round < 3; round++) {
			const started = cpuMs()

			paragraphs(text, null, "https://example.com/")
			least = Math.min(least, cpuMs() - started)
		}

		expect(least).toBeLessThan(budget(50))
	})
})

describe("an ODS save of names and sheets as other producers write them", () => {
	it("renames a sheet whose table:name is single-quoted", async () => {
		const { session, sheet } = await open({ body: `<table:table table:name='Sheet 1'>${ROWS}</table:table>` })

		expect((await session.command({ type: "sheet.rename", sheet, name: "Renamed" })).ok).toBe(true)

		const written = await saved(session)
		const opened = await openOds(bytesSource(written))

		if (!opened.ok) throw new Error(opened.message)

		expect(opened.workbook.sheets.map(entry => entry.name)).toEqual(["Renamed"])
		expect(await rows(written)).toEqual([["1", "a", "2"], ["7"], ["7"], ["7"]])
		session.close()
	})

	it("keeps every name after a rename when the first one's expression holds a raw >", async () => {
		const names =
			'<table:named-expressions><table:named-expression table:name="Big" table:base-cell-address="$S.$A$1" table:expression="of:=[$S.$A$1]>5"/>' +
			'<table:named-range table:name="Far" table:base-cell-address="$S.$A$1" table:cell-range-address="$S.$A$2"/></table:named-expressions>'
		const { session, sheet } = await open({ body: table("S", ROWS) + names })

		expect((await session.command({ type: "sheet.rename", sheet, name: "Data" })).ok).toBe(true)

		const written = await saved(session)
		const opened = await openOds(bytesSource(written))

		if (!opened.ok) throw new Error(opened.message)

		expect(opened.workbook.definedNames.map(name => [name.name, name.formula])).toEqual([
			["Big", "Data!$A$1>5"],
			["Far", "Data!$A$2"]
		])
		session.close()
	})

	it("accepts a name edit on a workbook whose print area is on a sheet named with a comma", async () => {
		const result = await inThreadSheetHost().open(
			odsBytes({ body: table("Q1, Q2", ROWS, "", " table:print-ranges=\"$'Q1, Q2'.$A$1:$'Q1, Q2'.$C$4\"") + table("Other", ROWS) }),
			{ kind: "ods", slicing: IMMEDIATE, settings: { author: "Test" } },
			() => undefined
		)

		if (result.kind !== "opened") throw new Error(result.kind)

		const session = result.session
		const other = result.info.sheets[1]?.id ?? 1

		expect((await session.intent()).state).toBe("writable")
		expect((await session.command({ type: "sheet.rename", sheet: other, name: "Next" })).ok).toBe(true)

		const written = await saved(session)

		expect(odsContent(written)).toContain("table:print-ranges=\"$'Q1, Q2'.$A$1:$'Q1, Q2'.$C$4\"")
		session.close()
	})
})

// The writer matches elements by their conventional prefixes: a document binding the table namespace otherwise opens
// but is not saved, at the root or in an element's own scope; one that lacks LibreOffice's own namespaces is.
describe("an ODS save under other prefixes", () => {
	const TABLE = "urn:oasis:names:tc:opendocument:xmlns:table:1.0"

	it("is refused at open for a table namespace bound to another prefix, at the root or below it", async () => {
		const root = await open({
			namespaces: `${ODS_NS} xmlns:t="${TABLE}"`,
			body: '<t:table t:name="S"><t:table-row><t:table-cell office:value-type="float" office:value="1"><text:p>1</text:p></t:table-cell></t:table-row></t:table>'
		})

		expect(root.verdict).toEqual({ state: "viewOnly", reason: "lossy" })
		root.session.close()

		const below = await open({
			body: table(
				"S",
				`<table:table-row><x:table-cell xmlns:x="${TABLE}" office:value-type="float" office:value="1"><text:p>1</text:p></x:table-cell></table:table-row>`
			)
		})

		expect(below.verdict).toEqual({ state: "viewOnly", reason: "lossy" })
		below.session.close()
	})

	it("stays editable and saves without calcext, loext and of declared", async () => {
		const namespaces = ODS_NS.split(" ")
			.filter(declaration => !/^xmlns:(?:calcext|loext|of)=/.test(declaration))
			.join(" ")
		const { session, sheet, verdict } = await open({ namespaces, body: table("One", ROWS) })

		expect(verdict.state).toBe("writable")
		expect((await session.command(set(sheet, 0, 1, "hello"))).ok).toBe(true)
		expect(await rows(await saved(session))).toEqual([["1", "hello", "2"], ["7"], ["7"], ["7"]])
		session.close()
	})
})

describe("an ODS save of changed rows over a tall sheet", () => {
	// Each source row element looked at the rows a merge changed: tens of thousands of each were seconds of work.
	it("writes a tall new merge over tens of thousands of distinct rows quickly", async () => {
		const distinct = Array.from(
			{ length: 20_000 },
			(_, row) =>
				`<table:table-row><table:table-cell office:value-type="float" office:value="${row}"><text:p>${row}</text:p></table:table-cell></table:table-row>`
		).join("")
		const { session, sheet } = await open({ body: table("One", distinct) })
		const started = cpuMs()

		expect(
			(
				await session.command({
					type: "merge.cells",
					sheet,
					ranges: [{ startRow: 0, startCol: 1, endRow: 59_999, endCol: 1 }],
					mode: "merge"
				})
			).ok
		).toBe(true)

		const written = await saved(session)
		const spent = cpuMs() - started
		const back = await open(written)

		expect((await rows(written)).slice(19_998)).toEqual([["19998"], ["19999"]])
		expect([...(await back.session.layout(back.sheet)).merges]).toEqual([0, 1, 59_999, 1])
		expect(spent).toBeLessThan(budget(2500))
		back.session.close()
		session.close()
	}, 60_000)
})

describe("an ODS save of a block of linked cells", () => {
	it("keeps the links of a repeated linked cell after a row insert", async () => {
		const { session, sheet } = await open({
			body: table(
				"S",
				'<table:table-row table:number-rows-repeated="3"><table:table-cell table:number-columns-repeated="2" office:value-type="string"><text:p><text:a xlink:href="https://example.com/">x</text:a></text:p></table:table-cell></table:table-row>'
			)
		})

		expect((await session.command({ type: "axis.insert", sheet, axis: "rows", at: 1, count: 1 })).ok).toBe(true)

		const back = await open(await saved(session))
		const links: (string | null)[] = []

		for (let row = 0; row < 4; row++)
			for (let col = 0; col < 2; col++)
				links.push((await back.session.query("link.get", { sheet: back.sheet, row, col }))?.url ?? null)

		const url = "https://example.com/"

		expect(links).toEqual([url, url, null, null, url, url, url, url])
		back.session.close()
		session.close()
	})
})

describe("an ODS save of a link on a cell showing no text", () => {
	const url = "https://example.com/"
	const LINKED = `<table:table-row><table:table-cell office:value-type="float" office:value="5"><text:p><text:a xlink:href="${url}" xlink:type="simple">5</text:a></text:p></table:table-cell></table:table-row>`

	it("keeps the value, the format and the link of a number its date format shows nothing for", async () => {
		for (const numFmt of ["yyyy-mm-dd", "[$-407]mmm-yy"])
			for (const input of ["-9999999", "99999999"]) {
				const { session, sheet } = await open({ body: table("One", LINKED) })
				const ranges = [{ startRow: 0, startCol: 0, endRow: 0, endCol: 0 }]

				expect((await session.command(set(sheet, 0, 0, input))).ok).toBe(true)
				expect((await session.command({ type: "format.apply", sheet, ranges, patch: { numFmt } })).ok).toBe(true)

				const back = await open(await saved(session))
				const cell = { sheet: back.sheet, row: 0, col: 0 }

				expect((await back.session.query("cell", cell))?.input).toBe((await session.query("cell", { ...cell, sheet }))?.input)
				expect((await back.session.query("cell", cell))?.numFmt).toBe(numFmt)
				expect((await back.session.query("link.get", cell))?.url).toBe(url)
				// General again: the number itself.
				expect(
					(await back.session.command({ type: "format.apply", sheet: back.sheet, ranges, patch: { numFmt: "General" } })).ok
				).toBe(true)
				expect(await rows(await saved(back.session))).toEqual([[input]])
				back.session.close()
				session.close()
			}
	})

	it("keeps the link of text of white space alone and of a formula's empty text", async () => {
		for (const [input, shown] of [
			["'  ", "  "],
			['=""', ""]
		] as const) {
			const { session, sheet } = await open({ body: table("One", LINKED) })

			expect((await session.command(set(sheet, 0, 0, input))).ok).toBe(true)

			const written = await saved(session)
			const back = await open(written)

			expect((await back.session.query("link.get", { sheet: back.sheet, row: 0, col: 0 }))?.url).toBe(url)
			expect((await rows(written))[0]?.[0] ?? "").toBe(shown)
			back.session.close()
			session.close()
		}
	})
})

describe("an ODS save of an edit inside a repeated run of empty rows", () => {
	const style = (name: string, height: string): string =>
		`<style:style style:name="${name}" style:family="table-row"><style:table-row-properties style:row-height="${height}" style:use-optimal-row-height="true"/></style:style>`
	const end = (label: string): string =>
		`<table:table-row table:style-name="ro1"><table:table-cell office:value-type="string"><text:p>${label}</text:p></table:table-cell><table:table-cell/></table:table-row>`
	const empty = (attributes: string): string =>
		`<table:table-row ${attributes}><table:table-cell table:number-columns-repeated="2"/></table:table-row>`
	// Rows 2 to 11 are one element, of a height or a visibility the rest of the sheet does not have.
	const parts = (run: string): OdsParts => ({
		automatic: style("ro1", "0.2in") + style("ro2", "0.35in"),
		body: table(
			"One",
			end("first") +
				empty(`${run} table:number-rows-repeated="10"`) +
				end("last") +
				empty('table:style-name="ro1" table:number-rows-repeated="1000"')
		)
	})
	const rule = {
		type: "whole",
		operator: "between",
		value1: "1",
		value2: "5",
		allowBlank: true,
		inCellDropdown: true,
		showInputMessage: false,
		promptTitle: "",
		prompt: "",
		showErrorMessage: true,
		errorStyle: "stop",
		errorTitle: "",
		error: ""
	} as const
	const range = (row: number) => ({ startRow: row, startCol: 0, endRow: row, endCol: 1 })
	type Session = Awaited<ReturnType<typeof open>>["session"]
	// Each row's size and flags, however the runs holding them are cut.
	const heights = async (session: Session, sheet: number): Promise<(readonly [number, number])[]> => {
		const { rows: axis } = await session.layout(sheet)
		const out = Array.from({ length: 14 }, (): readonly [number, number] => [axis.defaultSize, 0])

		axis.indices.forEach((first, k) => {
			for (let row = first; row < Math.min(out.length, first + (axis.counts?.[k] ?? 1)); row++)
				out[row] = [axis.sizes[k] ?? 0, axis.flags[k] ?? 0]
		})

		return out
	}
	const edits: readonly (readonly [
		string,
		(sheet: number, row: number) => SheetCommand,
		(session: Session, sheet: number, row: number) => Promise<unknown>,
		(row: number) => unknown
	])[] = [
		[
			"note",
			(sheet, row) => ({ type: "note.set", sheet, row, col: 0, text: "A note" }),
			async (session, sheet, row) => (await session.query("note.get", { sheet, row, col: 0 }))?.text,
			() => "A note"
		],
		[
			"validation",
			(sheet, row) => ({ type: "validation.set", sheet, ranges: [range(row)], rule }),
			async (session, sheet, row) => (await session.query("validation.rule", { sheet, row, col: 1 }))?.value2,
			() => "5"
		],
		[
			"link",
			(sheet, row) => ({
				type: "link.set",
				sheet,
				ranges: [{ ...range(row), endCol: 0 }],
				target: { url: "https://example.com/" },
				text: "x"
			}),
			async (session, sheet, row) => (await session.query("link.get", { sheet, row, col: 0 }))?.url,
			() => "https://example.com/"
		],
		[
			"merge",
			(sheet, row) => ({ type: "merge.cells", sheet, ranges: [range(row)], mode: "merge" }),
			async (session, sheet) => [...(await session.layout(sheet)).merges],
			row => [row, 0, row, 1]
		]
	]

	for (const [kind, run] of [
		["taller", 'table:style-name="ro2"'],
		["hidden", 'table:style-name="ro1" table:visibility="collapse"']
	] as const)
		for (const [name, edit, read, expected] of edits)
			it(`keeps a ${name} on a middle and the last row of a ${kind} run`, async () => {
				for (const whole of [false, true])
					for (const row of [5, 10]) {
						const { session, sheet } = await open(parts(run))

						expect((await session.command(edit(sheet, row))).ok).toBe(true)

						odsProof.whole = whole

						const written = await saved(session).finally(() => {
							odsProof.whole = false
						})
						const back = await open(written)

						expect(await heights(back.session, back.sheet)).toEqual(await heights(session, sheet))
						expect(await read(back.session, back.sheet, row)).toEqual(expected(row))
						back.session.close()
						session.close()
					}
			})
})

describe("an ODS save of a link whose target is deleted", () => {
	const link = (href: string): string =>
		table(
			"A",
			`<table:table-row><table:table-cell office:value-type="string"><text:p><text:a xlink:href="${href}" xlink:type="simple">go</text:a></text:p></table:table-cell></table:table-row>`
		)
	const target = (name: string): string =>
		table(
			name,
			["1", "2", "3"]
				.map(
					value =>
						`<table:table-row><table:table-cell office:value-type="string"><text:p>${value}</text:p></table:table-cell><table:table-cell office:value-type="string"><text:p>q</text:p></table:table-cell></table:table-row>`
				)
				.join("")
		)
	const rowsDeleted =
		(count: number) =>
		(sheet: number): SheetCommand => ({ type: "axis.delete", sheet, axis: "rows", at: 0, count })
	const columnDeleted = (sheet: number): SheetCommand => ({ type: "axis.delete", sheet, axis: "cols", at: 0, count: 1 })
	const cellDeleted = (sheet: number): SheetCommand => ({
		type: "cells.shift",
		sheet,
		range: { startRow: 0, startCol: 0, endRow: 0, endCol: 0 },
		edit: "delete",
		axis: "rows"
	})

	async function savedLink(href: string, name: string, edits: (first: number, second: number) => readonly SheetCommand[]) {
		const { session, sheet } = await open({ body: link(href) + target(name) })

		for (const edit of edits(sheet, sheet + 1)) expect((await session.command(edit)).ok).toBe(true)

		const written = await saved(session)
		const back = await open(written)
		const read = await back.session.query("link.get", { sheet: back.sheet, row: 0, col: 0 })

		// What was read back takes a further edit and saves again.
		expect((await back.session.command(set(back.sheet, 0, 1, "more"))).ok).toBe(true)

		const again = odsContent(await saved(back.session))

		back.session.close()
		session.close()

		return { hrefs: [odsContent(written), again].map(xml => /xlink:href="([^"]*)"/.exec(xml)?.[1]), location: read?.location }
	}

	for (const [label, href, name, edit, written, location] of [
		["row", "#B.A1", "B", rowsDeleted(1), "#B.#REF!", "'B'!#REF!"],
		["column", "#B.A1", "B", columnDeleted, "#B.#REF!", "'B'!#REF!"],
		["cell", "#B.A1", "B", cellDeleted, "#B.#REF!", "'B'!#REF!"],
		["whole range", "#B.A1:B2", "B", rowsDeleted(2), "#B.#REF!", "'B'!#REF!"],
		["row on a sheet of a quoted name", "#'My B'.A1", "My B", rowsDeleted(1), "#My%20B.#REF!", "'My B'!#REF!"]
	] as const)
		it(`writes the dead place of a deleted ${label} and reads it back`, async () => {
			const found = await savedLink(href, name, (_first, second) => [edit(second)])

			expect(found.hrefs).toEqual([written, written])
			expect(found.location).toBe(location)
		})

	it("keeps a dead place the file already holds when its cell is written again", async () => {
		for (const href of ["#B.#REF!", "##REF!"]) {
			const found = await savedLink(href, "B", first => [
				{ type: "note.set", sheet: first, row: 0, col: 0, text: "A note" },
				{ type: "axis.insert", sheet: first, axis: "cols", at: 1, count: 1 }
			])

			expect(found.hrefs).toEqual([href, href])
		}
	})

	it("saves once the sheet of a dead place is deleted too", async () => {
		const found = await savedLink("#B.A1", "B", (_first, second) => [rowsDeleted(1)(second), { type: "sheet.delete", sheet: second }])

		expect(found.hrefs).toEqual(["##REF.#REF!", "##REF.#REF!"])
		expect(found.location).toBe("'#REF'!#REF!")
	})
})

describe("an ODS edit formatting whole columns and rows", () => {
	const EMPTY = table("One", "<table:table-row><table:table-cell/></table:table-row>", "<table:table-column/>")
	const DATA = table("One", "", ROWS)
	const COLUMN = { startRow: 0, startCol: 4, endRow: 1_048_575, endCol: 4 }
	const TARGETS = [
		["a cell", DATA, { startRow: 5, startCol: 4, endRow: 5, endCol: 4 }],
		["an empty column", DATA, COLUMN],
		["an empty row", DATA, { startRow: 6, startCol: 0, endRow: 6, endCol: 16_383 }],
		["empty rows", DATA, { startRow: 6, startCol: 0, endRow: 8, endCol: 16_383 }],
		["an empty sheet", EMPTY, { startRow: 0, startCol: 0, endRow: 1_048_575, endCol: 16_383 }]
	] as const
	const PATCHES = [
		["centred across cells", { align: "centerContinuous" }],
		["distributed", { align: "distributed" }],
		["justified vertically", { valign: "justify" }],
		["underlined for accounting", { underline: "singleAccounting" }],
		["patterned", { pattern: { type: "darkGray", color: null, background: null } }],
		["given a number format no data style says", { numFmt: ";;;" }]
	] as const

	for (const [target, body, range] of TARGETS)
		for (const [look, patch] of PATCHES)
			it(`refuses ${target} ${look}, and saves without it`, async () => {
				const { session, sheet } = await open({ body })
				const result = await session.command({ type: "format.apply", sheet, ranges: [range], patch } as SheetCommand)

				expect(result.ok ? "ok" : result.refusal?.reason).toBe("unsupported")
				expect((await session.command(set(sheet, 1, 0, "3"))).ok).toBe(true)
				expect((await session.save()).ok).toBe(true)
				session.close()
			})

	it("refuses a hair border around a whole row", async () => {
		const { session, sheet } = await open({ body: DATA })
		const line = { style: "hair" }
		const result = await session.command({
			type: "format.borders",
			sheet,
			ranges: [{ startRow: 6, startCol: 0, endRow: 6, endCol: 16_383 }],
			edges: { top: line, bottom: line }
		} as SheetCommand)

		expect(result.ok ? "ok" : result.refusal?.reason).toBe("unsupported")
		expect((await session.save()).ok).toBe(true)
		session.close()
	})

	it("still takes formats a style says on them", async () => {
		for (const [target, body, range] of TARGETS) {
			const { session, sheet } = await open({ body })
			const result = await session.command({ type: "format.apply", sheet, ranges: [range], patch: { bold: true } })

			expect([target, result.ok, await session.save().then(save => (save.ok ? "saved" : save))]).toEqual([target, true, "saved"])
			session.close()
		}
	})
})

describe("an ODS edit protecting a sheet without loext", () => {
	const strict = ODS_NS.split(" ")
		.filter(declaration => !declaration.startsWith("xmlns:loext="))
		.join(" ")
	const protection = '<table:table-protection table:select-protected-cells="false" table:select-unprotected-cells="true"/>'

	it("refuses taking away what every protected sheet then allows", async () => {
		const { session, sheet } = await open({ namespaces: strict, body: table("One", "", ROWS) })

		for (const allows of [[], ["selectLockedCells"], ["selectUnlockedCells"]] as const) {
			const result = await session.command({ type: "sheet.protect", sheet, allows })

			expect(result.ok ? null : result.refusal).toEqual({ reason: "unsupported", detail: "protectionAllows" })
		}

		expect((await session.command({ type: "sheet.protect", sheet, allows: ["selectLockedCells", "selectUnlockedCells"] })).ok).toBe(
			true
		)
		expect((await session.save()).ok).toBe(true)
		session.close()
	})

	// Written anew for its key alone, its table:table-protection goes too and nothing takes its place.
	for (const [label, before, hash] of [
		["without the password it had", ' table:protection-key="AAAA"', undefined],
		["under a password it had not", "", { hashValue: "AAAA", algorithmName: "http://www.w3.org/2000/09/xmldsig#sha1" }]
	] as const)
		it(`refuses protecting a sheet as before ${label}`, async () => {
			const body = table("One", "", protection + ROWS).replace("<table:table ", `<table:table table:protected="true"${before} `)
			const { session, sheet } = await open({ namespaces: strict, body })

			expect((await session.command({ type: "sheet.unprotect", sheet })).ok).toBe(true)

			const result = await session.command({
				type: "sheet.protect",
				sheet,
				allows: ["selectUnlockedCells"],
				...(hash !== undefined && { hash })
			})

			expect(result.ok ? null : result.refusal).toEqual({ reason: "unsupported", detail: "protectionAllows" })
			expect((await session.save()).ok).toBe(true)
			session.close()
		})

	it("edits beside a sheet the file protects so already", async () => {
		const body =
			table("One", "", protection + ROWS).replace("<table:table ", '<table:table table:protected="true" ') + table("Two", "", ROWS)
		const { session } = await open({ namespaces: strict, body })
		const [one = 0, two = 1] = (await session.command({ type: "sheet.rename", sheet: 1, name: "Zwei" })).ok ? [0, 1] : []

		expect((await session.command(set(two, 0, 1, "hello"))).ok).toBe(true)

		const written = await saved(session)

		expect(odsContent(written)).toContain(protection)
		expect((await session.command({ type: "sheet.unprotect", sheet: one })).ok).toBe(true)
		expect((await session.save()).ok).toBe(true)
		session.close()
	})
})
