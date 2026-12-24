import { strFromU8, unzipSync } from "fflate"
import { describe, expect, it } from "vitest"
import { convertSheet } from "../core/ods/convert/index"
import { filterRange, FilterRefused } from "../core/ods/write/filters"
import type { SheetFilterCondition, SheetFilterCriteria } from "../core/sheet/filter/criteria"
import { inThreadSheetHost } from "../dom/sheet/host"
import { odsBytes, table } from "./odsFixtures"
import { IMMEDIATE } from "./sheetSessionFixtures"
import { buildWorkbook } from "./xlsxReadFixtures"

// Custom filter conditions in an OpenDocument spreadsheet: each is written in a form that is read back as the same
// condition, whose rows are the same once the file is opened again and the filter applied again.

const text = (value: string): string =>
	value === "" ? "<table:table-cell/>" : `<table:table-cell office:value-type="string"><text:p>${value}</text:p></table:table-cell>`
const number = (value: number, style = "", shown = String(value)): string =>
	`<table:table-cell${style} office:value-type="float" office:value="${String(value)}"><text:p>${shown}</text:p></table:table-cell>`
const row = (...cells: readonly string[]): string => `<table:table-row>${cells.join("")}</table:table-row>`

const FIXED =
	'<number:number-style style:name="N2"><number:number number:decimal-places="2" number:min-decimal-places="2" number:min-integer-digits="1"/></number:number-style><style:style style:name="two" style:family="table-cell" style:parent-style-name="Default" style:data-style-name="N2"/>'
const TWO = ' table:style-name="two"'
const WORDS = ["xa", "ya", "xylo", "z", "a*b", ""]
const BODY = table(
	"A",
	row(text("words"), text("numbers")) + WORDS.map((word, k) => row(text(word), number(k + 1, TWO, `${String(k + 1)}.00`))).join("")
)

async function open(bytes: Uint8Array) {
	const result = await inThreadSheetHost().open(bytes, { kind: "ods", slicing: IMMEDIATE }, () => undefined)

	if (result.kind !== "opened") throw new Error(result.kind)

	return { session: result.session, sheet: result.info.sheets[0]?.id ?? 0 }
}

const contentOf = (bytes: Uint8Array): string => strFromU8(unzipSync(bytes)["content.xml"] ?? new Uint8Array(0))
// The words of the rows a saved file shows.
const shown = (bytes: Uint8Array): string[] =>
	[...contentOf(bytes).matchAll(/<table:table-row([^>]*)>/g)]
		.slice(1, 7)
		.flatMap((match, k) => (/filter/.test(match[1] ?? "") ? [] : [WORDS[k] ?? ""]))
const conditionsOf = (bytes: Uint8Array): string => /<table:filter>.*?<\/table:filter>/s.exec(contentOf(bytes))?.[0] ?? ""

const custom = (conditions: readonly SheetFilterCondition[], and = false): SheetFilterCriteria => ({ kind: "custom", and, conditions })
const equal = (value: string): SheetFilterCondition => ({ operator: "equal", value })
const not = (value: string): SheetFilterCondition => ({ operator: "notEqual", value })
const least = (value: string): SheetFilterCondition => ({ operator: "greaterThanOrEqual", value })
const most = (value: string): SheetFilterCondition => ({ operator: "lessThanOrEqual", value })

async function filtered(criteria: SheetFilterCriteria, col = 0) {
	const { session, sheet } = await open(odsBytes({ automatic: FIXED, body: BODY }))

	await session.command({
		type: "filter.toggle",
		sheet,
		range: { startRow: 0, startCol: 0, endRow: 6, endCol: 1 },
		active: { row: 0, col: 0 }
	})

	const applied = await session.command({ type: "filter.column", sheet, row: 0, col, criteria })

	return { session, applied }
}

async function reapplied(bytes: Uint8Array): Promise<Uint8Array> {
	const { session, sheet } = await open(bytes)

	expect((await session.command({ type: "filter.reapply", sheet, row: 0, col: 0 })).ok).toBe(true)

	const saved = await session.save()

	session.close()

	if (!saved.ok) throw new Error(`${saved.reason}: ${saved.message}`)

	return saved.bytes ?? bytes
}

const listOf = (blank: boolean, ...values: readonly string[]): SheetFilterCriteria => ({ kind: "values", values, blank, dates: [] })

const CASES: readonly (readonly [string, SheetFilterCriteria, number, readonly string[]])[] = [
	["begins with", custom([equal("x*")]), 0, ["xa", "xylo"]],
	["ends with", custom([equal("*a")]), 0, ["xa", "ya"]],
	["contains", custom([equal("*y*")]), 0, ["ya", "xylo"]],
	["does not begin with", custom([not("x*")]), 0, ["ya", "z", "a*b", ""]],
	["does not end with", custom([not("*a")]), 0, ["xylo", "z", "a*b", ""]],
	["does not contain", custom([not("*y*")]), 0, ["xa", "z", "a*b", ""]],
	["contains a literal star", custom([equal("*~**")]), 0, ["a*b"]],
	["equals a text with a star", custom([equal("a~*b")]), 0, ["a*b"]],
	["blanks", custom([equal("")]), 0, [""]],
	["no blanks", custom([not(" ")]), 0, ["xa", "ya", "xylo", "z", "a*b"]],
	["equals a number shown otherwise", custom([equal("2")]), 1, ["ya"]],
	["either of two numbers", custom([equal("2"), equal("3")]), 1, ["ya", "xylo"]],
	["a number or a text", custom([equal("2"), equal("3.00")]), 1, ["ya", "xylo"]],
	["a number or more", custom([equal("2"), { operator: "greaterThan", value: "4" }]), 1, ["ya", "a*b", ""]],
	["a number twice over", custom([equal("2"), { operator: "greaterThan", value: "1" }], true), 1, ["ya"]],
	["either of two texts", custom([equal("xa"), equal("z")]), 0, ["xa", "z"]],
	["either of two texts, one with a star", custom([equal("a~*b"), equal("z")]), 0, ["z", "a*b"]],
	["either of two starts", custom([equal("x*"), equal("z*")]), 0, ["xa", "xylo", "z"]],
	["a start or a text", custom([equal("x*"), equal("a~*b")]), 0, ["xa", "xylo", "a*b"]],
	["a text or blanks", custom([equal("z"), equal("")]), 0, ["z", ""]],
	["a start and an end", custom([equal("x*"), equal("*o")], true), 0, ["xylo"]],
	["at least and at most a number", custom([least("2"), most("2")], true), 1, ["ya"]],
	["at most and at least a number", custom([most("2"), least("2")], true), 1, ["ya"]],
	["a list's blanks alone", listOf(true), 0, [""]],
	["a list's texts and blanks", listOf(true, "z", "xa"), 0, ["xa", "z", ""]],
	["a list's text without the blanks", listOf(false, "z"), 0, ["z"]],
	["neither of two texts", custom([not("a~*b"), not("z")], true), 0, ["xa", "ya", "xylo", ""]]
]

describe("a custom filter of an ODS", () => {
	it.each(CASES)("shows the same rows once saved, opened and applied again: %s", async (_, criteria, col, rows) => {
		const { session, applied } = await filtered(criteria, col)

		expect(applied.ok).toBe(true)

		const saved = await session.save()

		session.close()

		if (!saved.ok || saved.bytes === undefined) throw new Error(saved.ok ? "no bytes" : saved.message)

		expect(shown(saved.bytes)).toEqual(rows)
		expect(shown(await reapplied(saved.bytes))).toEqual(rows)
	})

	describe("a list where a number shows nothing", () => {
		const NOTHING =
			'<number:number-style style:name="N9"><number:number number:decimal-places="0" number:min-integer-digits="0"/></number:number-style><style:style style:name="none" style:family="table-cell" style:parent-style-name="Default" style:data-style-name="N9"/>'
		const rows = async (last: string, criteria: SheetFilterCriteria) => {
			const cells = [text("numbers"), number(0, ' table:style-name="none"', ""), number(5), number(7), last]
			const { session, sheet } = await open(
				odsBytes({ automatic: NOTHING, body: table("A", cells.map(cell => row(cell, text("x"))).join("")) })
			)

			await session.command({
				type: "filter.toggle",
				sheet,
				range: { startRow: 0, startCol: 0, endRow: 4, endCol: 1 },
				active: { row: 0, col: 0 }
			})

			const values = await session.query("filter.values", { sheet, row: 0, col: 0, limit: 9 })
			const applied = await session.command({ type: "filter.column", sheet, row: 0, col: 0, criteria })
			const saved = await session.save()

			session.close()

			expect(applied.ok).toBe(true)

			if (!saved.ok || saved.bytes === undefined) throw new Error(saved.ok ? "no bytes" : saved.message)

			return { bytes: saved.bytes, items: values?.items.map(item => item.text) }
		}
		const hidden = (bytes: Uint8Array): boolean[] =>
			[...contentOf(bytes).matchAll(/<table:table-row([^>]*)>/g)].slice(1, 5).map(match => /filter/.test(match[1] ?? ""))

		it("keeps its blanks", async () => {
			const { bytes, items } = await rows(text(""), listOf(true, "", "7"))

			expect(items).toEqual(["", "5", "7"])
			expect(hidden(bytes)).toEqual([false, true, false, false])
			expect(hidden(await reapplied(bytes))).toEqual([false, true, false, false])
		})

		// Applied again the value shows a blank too: the file tells the two apart no more.
		it.each([
			["beside a blank", text(""), false],
			["without a blank", number(8), true]
		])("is saved with that number alone: %s", async (_, last, hiddenAgain) => {
			const { bytes } = await rows(last, listOf(false, ""))

			expect(hidden(bytes)).toEqual([false, true, true, true])
			expect(hidden(await reapplied(bytes))).toEqual([false, true, true, hiddenAgain])
		})
	})

	it.each(["", ' blank="1"'])("is made of an XLSX list naming no characters alone: <filters%s>", async blank => {
		const converted = await convertSheet(
			buildWorkbook({
				sheets: [
					{
						name: "D",
						body: `<sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>n</t></is></c></row><row r="2"><c r="A2" t="str"><f>""</f><v></v></c></row><row r="3" hidden="1"><c r="A3"><v>5</v></c></row></sheetData><autoFilter ref="A1:A3"><filterColumn colId="0"><filters${blank}><filter val=""/></filters></filterColumn></autoFilter>`
					}
				]
			}),
			"xlsx",
			"ods"
		)

		if (!converted.ok) throw new Error(converted.message)

		expect(conditionsOf(converted.bytes)).toContain('table:value="" table:operator="="')
	})

	it("is written with the operators LibreOffice reads", () => {
		const written = (criteria: string, and = ""): string =>
			(
				filterRange(
					`<autoFilter ref="A1:B7"><filterColumn colId="0"><customFilters${and}>${criteria}</customFilters></filterColumn></autoFilter>`,
					"A",
					"n"
				) ?? ""
			).replace(/^.*?<table:filter>|<\/table:filter>.*$/g, "")
		const said = (operator: string, value: string, type = ""): string =>
			`<table:filter-condition table:field-number="0"${type === "" ? "" : ` table:data-type="${type}"`} table:value="${value}" table:operator="${operator}"/>`

		expect(written('<customFilter val="x*"/>')).toBe(said("begins-with", "x"))
		expect(written('<customFilter val="*x"/>')).toBe(said("ends-with", "x"))
		expect(written('<customFilter val="*a~*b*"/>')).toBe(said("contains", "a*b"))
		expect(written('<customFilter operator="notEqual" val="x*"/>')).toBe(said("does-not-begin-with", "x"))
		expect(written('<customFilter operator="notEqual" val="*x"/>')).toBe(said("does-not-end-with", "x"))
		expect(written('<customFilter operator="notEqual" val="*x*"/>')).toBe(said("does-not-contain", "x"))
		expect(written('<customFilter val=""/>')).toBe(said("empty", "66", "number"))
		expect(written('<customFilter operator="notEqual" val=" "/>')).toBe(said("!empty", "67", "number"))
		// A lone "=" with a number is what LibreOffice writes for a value picked from its list.
		const two = `<table:filter-and>${said(">=", "2", "number")}${said("&lt;=", "2", "number")}</table:filter-and>`

		expect(written('<customFilter val="2"/>')).toBe(two)
		expect(written('<customFilter val="2"/><customFilter val="x"/>')).toBe(
			`<table:filter-or>${two}<table:filter-and>${said("=", "x")}</table:filter-and></table:filter-or>`
		)
		expect(written('<customFilter val="2"/><customFilter operator="greaterThan" val="3"/>')).toBe(
			`<table:filter-or>${said("=", "2", "number")}${said(">", "3", "number")}</table:filter-or>`
		)
		expect(written('<customFilter val="x"/>')).toBe(said("=", "x"))
		expect(written('<customFilter val="x"/><customFilter val="z"/>')).toBe(
			'<table:filter-condition table:field-number="0" table:value="x" table:operator="="><table:filter-set-item table:value="x"/><table:filter-set-item table:value="z"/></table:filter-condition>'
		)
		// The word booleans of xsd:boolean.
		expect(written('<customFilter val="x*"/><customFilter val="*z"/>', ' and="true"')).toContain("<table:filter-and>")
	})

	it("joins two texts by or beside another column's criteria", () => {
		const range = filterRange(
			'<autoFilter ref="A1:B7"><filterColumn colId="0"><customFilters><customFilter val="x"/><customFilter val="z"/></customFilters></filterColumn><filterColumn colId="1"><customFilters><customFilter operator="greaterThan" val="1"/></customFilters></filterColumn></autoFilter>',
			"A",
			"n"
		)

		expect(range).toContain("<table:filter-and>")
		expect(range?.match(/<table:filter-condition /g)).toHaveLength(2)
	})

	it("refuses, where asked to, every pattern no operator says", () => {
		for (const [criteria, refused] of [
			['<customFilter operator="notEqual" val="x*o"/>', true],
			['<customFilter val="x?o"/><customFilter operator="greaterThan" val="1"/>', true],
			['<customFilter operator="notEqual" val="x~*o"/>', false],
			['<customFilter operator="notEqual" val="*x*"/>', false],
			['<customFilter operator="greaterThan" val="x*o"/>', false]
		] as const) {
			const markup = `<autoFilter ref="A1:B7"><filterColumn colId="0"><customFilters>${criteria}</customFilters></filterColumn></autoFilter>`

			expect(filterRange(markup, "A", "n")).toContain("<table:filter-condition ")

			if (refused) expect(() => filterRange(markup, "A", "n", true)).toThrow(FilterRefused)
			else expect(filterRange(markup, "A", "n", true)).toBe(filterRange(markup, "A", "n"))
		}
	})

	it("refuses what is read back otherwise when it is applied, and still saves", async () => {
		for (const criteria of [custom([equal("x*o")]), custom([equal("x?lo")]), custom([equal("x*o"), equal("z")])]) {
			const { session, applied } = await filtered(criteria)

			expect(applied).toMatchObject({ ok: false, refusal: { reason: "filterCriteria" } })
			expect((await session.save()).ok).toBe(true)
			session.close()
		}

		expect(() =>
			filterRange(
				'<autoFilter ref="A1:B7"><filterColumn colId="0"><filters><filter val="x"/><dateGroupItem year="2024" dateTimeGrouping="year"/></filters></filterColumn></autoFilter>',
				"A",
				"n"
			)
		).toThrow(FilterRefused)
	})
})

const condition = (operator: string, value: string, attributes = "", items = ""): string =>
	`<table:filter-condition table:field-number="0" table:value="${value}" table:operator="${operator}"${attributes}>${items}</table:filter-condition>`
const NUMBER = ' table:data-type="number"'
const only = (value: string, last = value): string =>
	`<table:filter-and>${condition("&gt;=", value, NUMBER)}${condition("&lt;=", last, NUMBER)}</table:filter-and>`

function withFilter(filter: string): Uint8Array {
	return odsBytes({
		automatic: FIXED,
		body: `${BODY}<table:database-ranges><table:database-range table:name="__Anonymous_Sheet_DB__0" table:target-range-address="A.A1:A.B7" table:display-filter-buttons="true"><table:filter>${filter}</table:filter></table:database-range></table:database-ranges>`
	})
}

// The criteria a filter is read as, and the rows it shows.
async function read(filter: string) {
	const bytes = withFilter(filter)
	const converted = await convertSheet(bytes, "ods", "xlsx")

	if (!converted.ok) throw new Error(converted.message)

	const sheet = strFromU8(unzipSync(converted.bytes)["xl/worksheets/sheet1.xml"] ?? new Uint8Array(0))

	return /<filterColumn[^>]*>(.*?)<\/filterColumn>/s.exec(sheet)?.[1] ?? ""
}

describe("a filter condition of an ODS as written by others", () => {
	it("is read with LibreOffice's operator names and ODF's", async () => {
		for (const [operators, expected] of [
			[["begins-with", "begins"], '<customFilter operator="equal" val="a~*b*"/>'],
			[["ends-with", "ends"], '<customFilter operator="equal" val="*a~*b"/>'],
			[["contains"], '<customFilter operator="equal" val="*a~*b*"/>'],
			[["does-not-begin-with", "!begins"], '<customFilter operator="notEqual" val="a~*b*"/>'],
			[["does-not-end-with", "!ends"], '<customFilter operator="notEqual" val="*a~*b"/>'],
			[["does-not-contain", "!contains"], '<customFilter operator="notEqual" val="*a~*b*"/>']
		] as const)
			for (const operator of operators)
				expect(await read(condition(operator, "a*b"))).toBe(`<customFilters>${expected}</customFilters>`)

		expect(await read(condition("empty", "66", NUMBER))).toBe('<customFilters><customFilter operator="equal" val=""/></customFilters>')
		expect(await read(condition("!empty", "67", NUMBER))).toBe(
			'<customFilters><customFilter operator="notEqual" val=" "/></customFilters>'
		)
	})

	it("reads equalities as a list of values, and a number between itself as an equality", async () => {
		const items = (...values: readonly string[]): string =>
			values.map(value => `<table:filter-set-item table:value="${value}"/>`).join("")
		const list = (...values: readonly string[]): string =>
			`<filters>${values.map(value => `<filter val="${value}"/>`).join("")}</filters>`

		expect(await read(condition("=", "1"))).toBe(list("1"))
		expect(await read(condition("=", "x*"))).toBe(list("x*"))
		// A value of no characters is what empty cells show.
		expect(await read(condition("=", "x", "", items("x", "")))).toBe(list("x", "").replace("<filters>", '<filters blank="1">'))
		expect(await read(condition("=", "1", NUMBER, items("1", "2")))).toBe(list("1", "2"))
		expect(
			await read(`<table:filter-or>${["1", "2", "3"].map(value => condition("=", value, NUMBER)).join("")}</table:filter-or>`)
		).toBe(list("1", "2", "3"))
		expect(await read(condition("=", "1", NUMBER))).toBe(list("1"))
		expect(await read(`<table:filter-or>${condition("=", "1", NUMBER)}${condition("=", "2", NUMBER)}</table:filter-or>`)).toBe(
			list("1", "2")
		)

		const equals = (value: string): string => `<customFilter operator="equal" val="${value}"/>`

		expect(await read(only("1"))).toBe(`<customFilters>${equals("1")}</customFilters>`)
		expect(await read(`<table:filter-or>${only("1")}${only("2")}</table:filter-or>`)).toBe(
			`<customFilters>${equals("1")}${equals("2")}</customFilters>`
		)
		expect(await read(only("1", "2"))).toBe(
			'<customFilters and="1"><customFilter operator="greaterThanOrEqual" val="1"/><customFilter operator="lessThanOrEqual" val="2"/></customFilters>'
		)
		// Any other group within one is no filter of SpreadsheetML.
		expect(await read(`<table:filter-or>${only("1", "2")}${only("3")}</table:filter-or>`)).toBe("")
	})

	it("keeps the rows of a value LibreOffice picked from a list of numbers, as the cells show it", async () => {
		const VALUES = [
			[0.333333333333333, "0.33"],
			[0.5, "0.50"],
			[12.3456, "12.35"]
		] as const
		const bytes = odsBytes({
			automatic: FIXED,
			body: `${table(
				"A",
				row(text("numbers"), text("words")) + VALUES.map(([value, says]) => row(number(value, TWO, says), text("x"))).join("")
			)}<table:database-ranges><table:database-range table:name="__Anonymous_Sheet_DB__0" table:target-range-address="A.A1:A.B4" table:display-filter-buttons="true"><table:filter>${condition("=", "0.33", NUMBER)}</table:filter></table:database-range></table:database-ranges>`
		})
		const hidden = (saved: Uint8Array): boolean[] =>
			[...contentOf(saved).matchAll(/<table:table-row([^>]*)>/g)].slice(1, 4).map(match => /filter/.test(match[1] ?? ""))

		expect(hidden(await reapplied(bytes))).toEqual([false, true, true])

		const { session, sheet } = await open(bytes)

		expect(
			(
				await session.command({
					type: "filter.column",
					sheet,
					row: 0,
					col: 1,
					criteria: { kind: "values", values: ["x"], blank: false, dates: [] }
				})
			).ok
		).toBe(true)

		const saved = await session.save()

		session.close()

		if (!saved.ok || saved.bytes === undefined) throw new Error(saved.ok ? "no bytes" : saved.message)

		expect(hidden(saved.bytes)).toEqual([false, true, true])

		const converted = await convertSheet(bytes, "ods", "xlsx")

		expect(converted.ok ? strFromU8(unzipSync(converted.bytes)["xl/worksheets/sheet1.xml"] ?? new Uint8Array(0)) : "").toContain(
			'<filters><filter val="0.33"/></filters>'
		)
	})

	it("keeps numbers, and the wildcards earlier versions wrote with != and in a pair, through a save after an edit", async () => {
		for (const [filter, expected] of [
			[only("1"), '<customFilters><customFilter operator="equal" val="1"/></customFilters>'],
			[
				`<table:filter-or>${only("1")}${only("2")}</table:filter-or>`,
				'<customFilters><customFilter operator="equal" val="1"/><customFilter operator="equal" val="2"/></customFilters>'
			],
			[condition("!=", "*y*"), '<customFilters><customFilter operator="notEqual" val="*y*"/></customFilters>'],
			[condition("!=", "x*o"), '<customFilters><customFilter operator="notEqual" val="x*o"/></customFilters>'],
			[
				`<table:filter-and>${condition("=", "x*o")}${condition("=", "xy*")}</table:filter-and>`,
				'<customFilters and="1"><customFilter operator="equal" val="x*o"/><customFilter operator="equal" val="xy*"/></customFilters>'
			]
		] as const) {
			expect(await read(filter)).toBe(expected)

			const { session, sheet } = await open(withFilter(filter))

			expect((await session.command({ type: "axis.insert", sheet, axis: "rows", at: 0, count: 1 })).ok).toBe(true)

			const saved = await session.save()

			expect(saved.ok ? "saved" : saved.message).toBe("saved")

			if (saved.ok && saved.bytes !== undefined) {
				const converted = await convertSheet(saved.bytes, "ods", "xlsx")

				expect(
					converted.ok ? strFromU8(unzipSync(converted.bytes)["xl/worksheets/sheet1.xml"] ?? new Uint8Array(0)) : ""
				).toContain(expected)
			}

			session.close()
		}
	})
})

describe("a custom filter of an .xlsx converted to .ods", () => {
	const workbook = (conditions: string, and = ""): Uint8Array =>
		buildWorkbook({
			sheets: [
				{
					name: "A",
					body: `<sheetData><row r="1"><c r="A1" t="str"><v>h</v></c></row><row r="2"><c r="A2" t="str"><v>x</v></c></row></sheetData><autoFilter ref="A1:A2"><filterColumn colId="0"><customFilters${and}>${conditions}</customFilters></filterColumn></autoFilter>`
				}
			]
		})

	it("keeps an or of two texts and of two starts", async () => {
		for (const [conditions, expected] of [
			['<customFilter val="x"/><customFilter val="z"/>', '<table:filter-set-item table:value="z"/>'],
			['<customFilter val="x*"/><customFilter val="z*"/>', 'table:value="z" table:operator="begins-with"']
		] as const) {
			const result = await convertSheet(workbook(conditions), "xlsx", "ods")

			if (!result.ok) throw new Error(result.message)

			expect(conditionsOf(result.bytes)).toContain(expected)
			expect(result.lossy.filter(feature => feature.kind === "filter")).toEqual([])
		}
	})

	it("keeps a number between itself, whichever bound comes first", async () => {
		const least = '<customFilter operator="greaterThanOrEqual" val="2"/>'
		const most = '<customFilter operator="lessThanOrEqual" val="2"/>'

		for (const conditions of [least + most, most + least]) {
			const result = await convertSheet(workbook(conditions, ' and="1"'), "xlsx", "ods")

			if (!result.ok) throw new Error(result.message)

			expect(conditionsOf(result.bytes).match(/table:operator="[^"]*"/g)).toHaveLength(2)
			expect(result.lossy.filter(feature => feature.kind === "filter")).toEqual([])
		}
	})

	it("reports a pattern with a wildcard inside that stays a condition, and keeps it", async () => {
		const result = await convertSheet(workbook('<customFilter operator="notEqual" val="x*o"/>'), "xlsx", "ods")

		if (!result.ok) throw new Error(result.message)

		expect(result.lossy).toContainEqual({ kind: "filter", count: 1, sheets: ["A"] })
		expect(conditionsOf(result.bytes)).toContain('table:value="x*o" table:operator="!="')
	})

	it("reports a pattern with a wildcard inside, keeping the filter's range", async () => {
		const result = await convertSheet(workbook('<customFilter val="x*o"/>'), "xlsx", "ods")

		if (!result.ok) throw new Error(result.message)

		expect(result.lossy).toContainEqual({ kind: "filter", count: 1, sheets: ["A"] })
		expect(contentOf(result.bytes)).toContain('table:display-filter-buttons="true"')
		expect(conditionsOf(result.bytes)).toBe("")
	})
})
