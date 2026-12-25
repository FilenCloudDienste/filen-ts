import { strFromU8, unzipSync } from "fflate"
import { describe, expect, it, vi } from "vitest"
import { convertSheet } from "../core/ods/convert/index"
import { ODS_CHECK_BOUNDS } from "../core/ods/write/check"
import type { SheetCommand, SheetRenderStyle, SheetStyleAppend, SheetTile } from "../core/sheet/protocol"
import { ChangeLog } from "../core/xlsx/model/changes"
import type { XlsxPartWrite } from "../core/xlsx/model/types"
import { inThreadSheetHost } from "../dom/sheet/host"
import { encryptedEntry, odsBytes, table, type OdsParts } from "./odsFixtures"
import { IMMEDIATE, tileEntry } from "./sheetSessionFixtures"
import { settle } from "./sheetNotesFixtures"

// What the edit check (write/check.ts) runs, counted: rules said as validations, formulas said in OpenFormula, style
// writers made and the formats they planned.
const counted = vi.hoisted(() => ({
	validations: 0,
	formulas: [] as string[],
	writers: [] as { readonly written: number }[],
	planned: 0
}))

vi.mock("../core/ods/write/validations", async importOriginal => {
	const original = await importOriginal<typeof import("../core/ods/write/validations")>()

	return {
		...original,
		sheetValidations: (...args: Parameters<typeof original.sheetValidations>) => {
			counted.validations++

			return original.sheetValidations(...args)
		}
	}
})

vi.mock("../core/ods/formula/toOf", async importOriginal => {
	const original = await importOriginal<typeof import("../core/ods/formula/toOf")>()

	return {
		...original,
		openFormula: (...args: Parameters<typeof original.openFormula>) => {
			counted.formulas.push(args[0])

			return original.openFormula(...args)
		}
	}
})

vi.mock("../core/ods/write/styles", async importOriginal => {
	const original = await importOriginal<typeof import("../core/ods/write/styles")>()

	class CountedWriter extends original.OdsStyleWriter {
		constructor(...args: ConstructorParameters<typeof original.OdsStyleWriter>) {
			super(...args)
			counted.writers.push(this)
		}

		override cell(xf: number): string | undefined {
			counted.planned++

			return super.cell(xf)
		}
	}

	return { ...original, OdsStyleWriter: CountedWriter }
})

// An OpenDocument spreadsheet in a session of the sheet host: opened view-only, and each sheet feature reading its
// ODF source (annotations, links, validations, filters, conditional formats, print ranges, protection) as it reads a
// worksheet's.

// `author`: the name notes are written under (an edit of a note needs one).
async function open(parts: OdsParts, author?: string) {
	const host = inThreadSheetHost()
	const result = await host.open(
		odsBytes(parts),
		{ kind: "ods", slicing: IMMEDIATE, settings: { clock: () => Date.UTC(2023, 2, 15, 12), ...(author !== undefined && { author }) } },
		() => undefined
	)

	if (result.kind !== "opened") throw new Error(result.kind === "failed" ? result.message : result.kind)

	const styles: SheetRenderStyle[] = []
	const add = (append: SheetStyleAppend | undefined): void => append?.styles.forEach((style, i) => (styles[append.from + i] = style))

	add(result.info.styles)

	const sheet = result.info.sheets[0]?.id ?? 0
	const tile = async (): Promise<SheetTile> => {
		const { tiles, styles: appended } = await result.session.tiles(sheet, Uint32Array.of(0, 0))

		add(appended)

		return tiles[0] as SheetTile
	}
	const look = (from: SheetTile, row: number, col: number): SheetRenderStyle => styles[tileEntry(from, row, col)?.style ?? 0] ?? {}

	await result.session.layout(sheet)
	await settle()

	return { session: result.session, info: result.info, sheet, tile, look }
}

const NUMBERS = (values: readonly number[]): string =>
	values
		.map(
			value =>
				`<table:table-row><table:table-cell office:value-type="float" office:value="${value}"><text:p>${value}</text:p></table:table-cell></table:table-row>`
		)
		.join("")

describe("an ODS session", () => {
	it("opens unproven, proves writable and saves an edit", async () => {
		const { session, info } = await open({ body: table("One", NUMBERS([1])) })

		expect(info.kind).toBe("ods")
		expect(info.writability).toEqual({ state: "unproven" })
		expect(await session.intent()).toEqual({ state: "writable" })
		expect(
			(
				await session.command({
					type: "cells.set",
					sheet: 0,
					cells: { rows: Uint32Array.of(0), cols: Uint16Array.of(0), inputs: ["2"] }
				})
			).ok
		).toBe(true)
		expect((await session.save()).ok).toBe(true)
		session.close()
	})

	it("asks for a password-encrypted package's password, and refuses an encryption it does not implement", async () => {
		const host = inThreadSheetHost()
		const locked = await host.open(
			odsBytes({ body: table("One", NUMBERS([1])), manifestEntries: encryptedEntry("settings.xml") }),
			{ kind: "ods", slicing: IMMEDIATE },
			() => undefined
		)

		expect(locked).toMatchObject({ kind: "needsPassword", locked: { scheme: "odf" } })

		if (locked.kind === "needsPassword") locked.locked.dispose()

		const result = await host.open(
			odsBytes({
				body: table("One", NUMBERS([1])),
				manifestEntries: encryptedEntry("settings.xml").replace("aes256-cbc", "aes256-ctr")
			}),
			{ kind: "ods", slicing: IMMEDIATE },
			() => undefined
		)

		expect(result).toEqual({ kind: "refused", reason: "unsupported" })
	})

	it("shows annotations as notes with their author", async () => {
		const { session, sheet } = await open({
			body: table(
				"One",
				'<table:table-row><table:table-cell office:value-type="float" office:value="1"><office:annotation><dc:creator>Ann</dc:creator><dc:date>2023-01-01T00:00:00</dc:date><text:p>first<text:s/>note</text:p><text:p>second line</text:p></office:annotation><text:p>1</text:p></table:table-cell></table:table-row>'
			)
		})

		expect(await session.query("note.get", { sheet, row: 0, col: 0 })).toMatchObject({ text: "first note\nsecond line", author: "Ann" })
		session.close()
	})

	it("shows text:a links, to the web and into the workbook", async () => {
		const { session, sheet, info } = await open({
			body:
				table(
					"One",
					'<table:table-row><table:table-cell office:value-type="string"><text:p><text:a xlink:href="https://filen.io/">Filen</text:a></text:p></table:table-cell>' +
						'<table:table-cell office:value-type="string"><text:p><text:a xlink:href="#Two.B3">there</text:a></text:p></table:table-cell></table:table-row>'
				) + table("Two", NUMBERS([1]))
		})

		expect(await session.query("link.get", { sheet, row: 0, col: 0 })).toMatchObject({ url: "https://filen.io/" })
		expect((await session.query("link.get", { sheet, row: 0, col: 1 }))?.place).toEqual({
			sheet: info.sheets[1]?.id,
			range: { startRow: 2, startCol: 1, endRow: 2, endCol: 1 }
		})
		session.close()
	})

	it("offers a content validation's list and shows its help message", async () => {
		const { session, sheet } = await open({
			body:
				'<table:content-validations><table:content-validation table:name="val1" table:condition="of:cell-content-is-in-list(&quot;Yes&quot;;&quot;No&quot;)" table:allow-empty-cell="true" table:base-cell-address="One.A1">' +
				'<table:help-message table:title="Pick" table:display="true"><text:p>yes or no</text:p></table:help-message><table:error-message table:message-type="warning" table:display="true"/></table:content-validation>' +
				'<table:content-validation table:name="val2" table:condition="of:cell-content-is-whole-number() and cell-content-is-between(1;10)" table:base-cell-address="One.B1"/></table:content-validations>' +
				table(
					"One",
					'<table:table-row table:number-rows-repeated="3"><table:table-cell table:content-validation-name="val1"/><table:table-cell table:content-validation-name="val2"/></table:table-row>'
				)
		})
		const layout = await session.layout(sheet)

		expect(layout.extensions?.validations?.entries).toEqual([{ dropdown: true, promptTitle: "Pick", prompt: "yes or no" }])
		// One range (a quad) for the one entry laid out: the whole-number rule offers no list and shows no message.
		expect([...(layout.extensions?.validations?.ranges ?? [])]).toEqual([0, 0, 2, 0])
		expect((await session.query("validation.list", { sheet, row: 2, col: 0 }))?.items.map(item => item.text)).toEqual(["Yes", "No"])
		session.close()
	})

	it("shows a database range's filter buttons as the sheet's autofilter", async () => {
		const { session, sheet } = await open({
			body:
				table(
					"One",
					'<table:table-row><table:table-cell office:value-type="string"><text:p>h</text:p></table:table-cell><table:table-cell office:value-type="string"><text:p>i</text:p></table:table-cell></table:table-row>' +
						NUMBERS([1, 2])
				) +
				'<table:database-ranges><table:database-range table:name="__Anonymous_Sheet_DB__0" table:target-range-address="One.A1:One.B3" table:display-filter-buttons="true"/></table:database-ranges>'
		})
		const layout = await session.layout(sheet)

		// A button on each column of the header row, neither filtering.
		expect([...(layout.extensions?.filters?.ranges[0]?.buttons ?? [])]).toEqual([1, 1])
		session.close()
	})

	it("paints calcext conditional formats with their style's look", async () => {
		const { session, tile, look } = await open({
			styles: '<style:style style:name="Default" style:family="table-cell"/><style:style style:name="Bad" style:family="table-cell" style:parent-style-name="Default"><style:table-cell-properties fo:background-color="#ffc7ce"/><style:text-properties fo:color="#9c0006" fo:font-weight="bold"/></style:style>',
			body: table("One", NUMBERS([1, 7, 3]), "", "").replace(
				"</table:table>",
				'<calcext:conditional-formats><calcext:conditional-format calcext:target-range-address="One.A1:One.A3"><calcext:condition calcext:apply-style-name="Bad" calcext:value="&gt;5" calcext:base-cell-address="One.A1"/></calcext:conditional-format></calcext:conditional-formats></table:table>'
			)
		})
		const first = await tile()

		expect(look(first, 1, 0)).toMatchObject({ bold: true, color: 0x9c0006, fill: 0xffc7ce })
		expect(look(first, 0, 0).fill).toBeUndefined()
		session.close()
	})

	it("gives the print range and the header rows as the print area and titles", async () => {
		const { session, sheet } = await open({
			body: table(
				"One",
				`<table:table-header-rows>${NUMBERS([0])}</table:table-header-rows>${NUMBERS([1, 2, 3])}`,
				"",
				' table:print-ranges="One.A1:One.B3"'
			)
		})
		const answer = await session.query("print.settings", { sheet })

		expect(answer?.setup).toMatchObject({
			titleRows: { first: 0, last: 0 },
			printArea: [{ startRow: 0, startCol: 0, endRow: 2, endCol: 1 }]
		})
		session.close()
	})

	it("prints the bordered blanks it holds as runs, not the formats of whole rows, whole columns and backgrounds", async () => {
		const automatic =
			'<style:style style:name="line" style:family="table-cell"><style:table-cell-properties fo:border="0.5pt solid #000000"/></style:style>' +
			'<style:style style:name="under" style:family="table-cell"><style:table-cell-properties fo:border-bottom="0.5pt solid #000000"/></style:style>' +
			'<style:style style:name="fill" style:family="table-cell"><style:table-cell-properties fo:background-color="#ffcc00"/></style:style>'
		const text = '<table:table-cell office:value-type="string"><text:p>x</text:p></table:table-cell>'
		const blank = (style: string, count: number): string =>
			`<table:table-cell table:style-name="${style}" table:number-columns-repeated="${count}"/>`
		const gap = (count: number): string => `<table:table-cell table:number-columns-repeated="${count}"/>`
		const row = (cells: string, repeat = 1): string =>
			`<table:table-row table:number-rows-repeated="${repeat}">${cells}</table:table-row>`
		const used = async (rows: string) => {
			const { session, sheet } = await open({ automatic, body: table("S", rows) })

			return { session, sheet, used: (await session.query("print.settings", { sheet }))?.used }
		}
		const range = (endRow: number, endCol: number) => ({ startRow: 0, startCol: 0, endRow, endCol })
		const head = row(text)

		expect((await used(head + row(blank("line", 4), 10))).used).toEqual(range(10, 3))
		// A span too long for store cells.
		expect((await used(row(text + blank("line", 20)))).used).toEqual(range(0, 20))
		// Nothing but blanks.
		expect((await used(row(gap(1)) + row(gap(1) + blank("line", 2), 3))).used).toEqual(range(3, 2))
		// To the end of this grid or of an older application's, on either axis.
		expect((await used(row(text + blank("line", 16_383)))).used).toEqual(range(0, 0))
		expect((await used(row(text + blank("line", 1023)))).used).toEqual(range(0, 0))
		expect((await used(head + row(blank("line", 1024), 5))).used).toEqual(range(0, 0))
		expect((await used(head + row(blank("line", 2), 1_048_575))).used).toEqual(range(0, 0))
		expect((await used(head + row(blank("line", 2), 65_535))).used).toEqual(range(0, 0))
		// The same in two formats side by side; a table's edge in a format of its own.
		expect((await used(head + row(blank("under", 20) + blank("line", 16_364), 2))).used).toEqual(range(0, 0))
		expect((await used(head + row(blank("under", 20) + blank("line", 1), 2))).used).toEqual(range(2, 20))
		// Longer than any form.
		expect((await used(head + row(blank("line", 2), 1_048_000) + row(gap(1)))).used).toEqual(range(0, 0))
		expect((await used(row(text + blank("line", 400)))).used).toEqual(range(0, 0))
		// The same where other columns' formats cut them into pieces.
		expect((await used(head + row(blank("line", 4) + blank("fill", 1), 499) + row(blank("line", 4), 1_048_076))).used).toEqual(
			range(0, 0)
		)
		expect(
			(
				await used(
					head +
						row(blank("line", 4) + blank("fill", 1), 900) +
						row(blank("line", 4) + blank("fill", 2), 900) +
						row(blank("line", 4), 10) +
						row(gap(1))
				)
			).used
		).toEqual(range(0, 0))
		// Of a table on whole bordered columns, the columns that end; a form cut the same way prints whole.
		expect((await used(head + row(blank("line", 5), 20) + row(blank("line", 4), 1_048_555))).used).toEqual(range(20, 4))
		expect(
			(await used(head + row(blank("line", 4) + blank("fill", 1), 5) + row(blank("line", 2), 5) + row(blank("line", 6), 5))).used
		).toEqual(range(15, 5))
		// A whole bordered row between the rows of a form.
		expect((await used(head + row(blank("line", 4), 5) + row(blank("line", 16_384), 2) + row(blank("line", 4), 5))).used).toEqual(
			range(12, 3)
		)
		// A background.
		expect((await used(head + row(blank("fill", 4), 10))).used).toEqual(range(0, 0))

		// Cells whose lines were cleared hide the run below them.
		const cleared = await used(head + row(blank("line", 2), 3))

		expect(cleared.used).toEqual(range(3, 1))

		const answer = await cleared.session.command({
			type: "cells.clear",
			sheet: cleared.sheet,
			ranges: [{ startRow: 2, startCol: 0, endRow: 3, endCol: 1 }],
			what: "formats"
		})

		expect(answer.ok).toBe(true)
		expect((await cleared.session.query("print.settings", { sheet: cleared.sheet }))?.used).toEqual(range(1, 1))
	})

	it("lays out a protected sheet with what it allows", async () => {
		const { session, sheet } = await open({
			body: table(
				"One",
				NUMBERS([1]),
				"",
				' table:protected="true" table:protection-key="abc" table:protection-key-digest-algorithm="http://www.w3.org/2000/09/xmldsig#sha256"'
			).replace(
				"<table:table-row>",
				'<loext:table-protection loext:select-unprotected-cells="true" loext:select-protected-cells="false"/><table:table-row>'
			)
		})
		const layout = await session.layout(sheet)

		expect(layout.protection?.hasPassword).toBe(true)
		expect([...(layout.protection?.allows ?? [])]).toEqual(["selectUnlockedCells"])
		session.close()
	})

	it("does not offer named cell styles, which the file would not keep", async () => {
		const { session } = await open({ body: table("One", NUMBERS([1])) })
		const range = { startRow: 0, startCol: 0, endRow: 0, endCol: 0 }

		expect(await session.intent()).toEqual({ state: "writable" })
		expect((await session.command({ type: "cellStyle.apply", sheet: 0, ranges: [range], name: "Good" })).ok).toBe(false)
		expect((await session.command({ type: "cellStyle.define", sheet: 0, row: 0, col: 0, name: "Mine" })).ok).toBe(false)
		session.close()
	})
})

// A cell of a formula with its result as written: `value` is office:value's, `shown` the text its format gives.
const formulaCell = (formula: string, value: string, shown: string, style = ""): string =>
	`<table:table-row><table:table-cell${style} table:formula="${formula}"${value === "" ? "" : ` office:value-type="float" office:value="${value}"`}><text:p>${shown}</text:p></table:table-cell></table:table-row>`
const contentOf = (bytes: Uint8Array | undefined): string =>
	strFromU8(unzipSync(bytes ?? new Uint8Array(0))["content.xml"] ?? new Uint8Array(0))

describe("a formula of an ODS shown with a #", () => {
	const automatic =
		'<number:number-style style:name="N1"><number:text>#</number:text><number:number number:decimal-places="0" number:min-integer-digits="1"/></number:number-style><style:style style:name="hash" style:family="table-cell" style:parent-style-name="Default" style:data-style-name="N1"/>'
	const HASH = ' table:style-name="hash"'

	it("is the number it holds, an error only where its value is 0 and its text names one", async () => {
		const shown: readonly (readonly [value: string, text: string, exported: string])[] = [
			["5", "#5", "<v>5</v>"],
			["0", "#0", "<v>0</v>"],
			["0", "#0kg", "<v>0</v>"],
			["0", "#-1", "<v>0</v>"],
			["7", "#VALUE!", "<v>7</v>"],
			["0", "#VALUE!", "<v>#VALUE!</v>"],
			["0", "#WERT!", "<v>#N/A</v>"],
			["0", "Err:502", "<v>#VALUE!</v>"]
		]
		const result = await convertSheet(
			odsBytes({ body: table("One", shown.map(([value, text]) => formulaCell("of:=[.C1]", value, text)).join("")) }),
			"ods",
			"xlsx"
		)

		if (!result.ok) throw new Error(result.message)

		const sheet = strFromU8(unzipSync(result.bytes)["xl/worksheets/sheet1.xml"] ?? new Uint8Array(0))

		expect([...sheet.matchAll(/<v>[^<]*<\/v>/g)].map(match => match[0])).toEqual(shown.map(([, , exported]) => exported))
	})

	it("saves once what it reads changes", async () => {
		const { session, sheet } = await open({
			automatic,
			body: table("One", NUMBERS([4]) + formulaCell("of:=[.A1]+1", "5", "#5", HASH) + formulaCell("of:=[.A1]-4", "0", "#0", HASH))
		})
		const set = async (input: string): Promise<string> => {
			await session.command({
				type: "cells.set",
				sheet,
				cells: { rows: Uint32Array.of(0), cols: Uint16Array.of(0), inputs: [input] }
			})

			const saved = await session.save()

			return saved.ok ? contentOf(saved.bytes) : saved.message
		}

		const nine = await set("9")

		expect(nine).toMatch(/office:value="10"[^>]*><text:p>#10</)
		expect(nine).toMatch(/office:value="5"[^>]*><text:p>#5</)
		expect(await set("4")).toMatch(/office:value="0"[^>]*><text:p>#0</)
		session.close()
	})
})

describe("an ODS of OpenOffice.org's formula grammar", () => {
	it("calculates and rewrites the functions it names otherwise as they are", async () => {
		const { session, sheet } = await open({
			body: table(
				"One",
				NUMBERS([1]) +
					formulaCell("oooc:=FDIST([.A1];4;5)", "0.5", "0.5") +
					formulaCell("oooc:=DURATION(0.05;1000;[.A1])", "0.5", "0.5") +
					formulaCell("oooc:=EFFECTIVE(0.1;[.A1])", "0.5", "0.5")
			)
		})

		await session.command({
			type: "cells.set",
			sheet,
			cells: { rows: Uint32Array.of(0), cols: Uint16Array.of(0), inputs: ["2"] }
		})

		const saved = await session.save()
		const values = [...(saved.ok ? contentOf(saved.bytes) : saved.message).matchAll(/office:value="([^"]*)"/g)].map(match =>
			Number(match[1])
		)

		expect(values[1]).toBeCloseTo(0.232882694665674, 10)
		expect(values[3]).toBeCloseTo(0.1025, 10)

		await session.command({ type: "axis.insert", sheet, axis: "rows", at: 0, count: 1 })

		const moved = await session.save()

		expect(moved.ok ? contentOf(moved.bytes) : moved.message).toContain('table:formula="of:=LEGACY.FDIST([.A2];4;5)"')
		session.close()
	})

	it("reads its named expressions and conditions by the same names", async () => {
		const result = await convertSheet(
			odsBytes({
				body:
					'<table:content-validations><table:content-validation table:name="v" table:condition="oooc:is-true-formula(FDIST([.A1];4;5)&gt;0)" table:base-cell-address="One.A1"/></table:content-validations>' +
					table(
						"One",
						'<table:table-row><table:table-cell table:content-validation-name="v" office:value-type="float" office:value="1"><text:p>1</text:p></table:table-cell></table:table-row>'
					) +
					'<table:named-expressions><table:named-expression table:name="Tail" table:base-cell-address="$One.$A$1" table:expression="oooc:=FDIST(2;4;5)"/></table:named-expressions>'
			}),
			"ods",
			"xlsx"
		)

		if (!result.ok) throw new Error(result.message)

		const parts = unzipSync(result.bytes)

		expect(strFromU8(parts["xl/worksheets/sheet1.xml"] ?? new Uint8Array(0))).toContain("<formula1>FDIST(A1,4,5)&gt;0</formula1>")
		expect(strFromU8(parts["xl/workbook.xml"] ?? new Uint8Array(0))).toMatch(/<definedName name="Tail"[^>]*>FDIST\(2,4,5\)</)
	})
})

describe("an ODS save under way", () => {
	it("stops at its next slice once the session is closed", { timeout: 60_000 }, async () => {
		let rows = ""

		for (let k = 0; k < 4000; k++)
			rows += `<table:table-row><table:table-cell office:value-type="float" office:value="${k}"><text:p>${k}</text:p></table:table-cell></table:table-row>`

		let pauses = 0
		let close: (() => void) | null = null
		let pausesAfterClose = -1
		const slicing = {
			sliceMs: 0,
			now: () => performance.now(),
			pause: (): Promise<void> => {
				pauses++

				if (pausesAfterClose >= 0) pausesAfterClose++

				// Closed in the save's third slice.
				if (close !== null && pauses === 3) {
					close()
					pausesAfterClose = 0
				}

				return new Promise(resolve => setTimeout(resolve, 0))
			}
		}
		const host = inThreadSheetHost()
		const result = await host.open(
			odsBytes({ body: table("S", rows) }),
			{ kind: "ods", slicing, settings: { author: "Test" } },
			() => undefined
		)

		if (result.kind !== "opened") throw new Error(result.kind)

		const session = result.session

		await session.intent()
		await session.command({ type: "axis.insert", sheet: result.info.sheets[0]?.id ?? 0, axis: "cols", at: 0, count: 1 })

		pauses = 0
		close = () => session.close()

		const saved = await session.save()

		expect(saved.ok ? "ok" : saved.reason).toBe("closed")
		// The slice under way when it closed ends it: no further slice of the save runs.
		expect(pausesAfterClose).toBeLessThanOrEqual(1)
	})
})

describe("the check of an ODS edit", () => {
	const RULE = {
		type: "whole",
		operator: "between",
		value1: "1",
		value2: "10",
		allowBlank: true,
		inCellDropdown: true,
		showInputMessage: false,
		promptTitle: "",
		prompt: "",
		showErrorMessage: false,
		errorStyle: "stop",
		errorTitle: "",
		error: ""
	} as const

	const set = (sheet: number, row: number, col: number, input: string): SheetCommand => ({
		type: "cells.set",
		sheet,
		cells: { rows: Uint32Array.of(row), cols: Uint16Array.of(col), inputs: [input] }
	})

	async function writable(parts: OdsParts) {
		const opened = await open(parts, "Test")

		expect(await opened.session.intent()).toEqual({ state: "writable" })

		const run = async (command: SheetCommand): Promise<boolean> => (await opened.session.command(command)).ok

		return { ...opened, run }
	}

	it("does not write a note's drawing again for a later edit that left the notes alone", async () => {
		const original = ChangeLog.prototype.writePart
		let drawn = 0
		const spy = vi.spyOn(ChangeLog.prototype, "writePart").mockImplementation(function (
			this: ChangeLog,
			name: string,
			write: XlsxPartWrite
		) {
			original.call(
				this,
				name,
				name.endsWith(".vml")
					? {
							contentType: write.contentType,
							write: (...args: Parameters<XlsxPartWrite["write"]>) => {
								drawn++

								return write.write(...args)
							}
						}
					: write
			)
		})

		try {
			const { session, sheet, run } = await writable({ body: table("One", NUMBERS([1, 2, 3])) })

			expect(await run({ type: "note.set", sheet, row: 0, col: 0, text: "a note" })).toBe(true)
			expect(drawn).toBeGreaterThan(0)

			const before = drawn

			expect(await run(set(sheet, 1, 0, "5"))).toBe(true)
			expect(await run(set(sheet, 2, 0, "6"))).toBe(true)
			expect(drawn).toBe(before)

			// A note shown all the time is still refused: the edit that shows it marks the drawing.
			expect(await run({ type: "note.show", sheet, row: 0, col: 0, shown: true })).toBe(false)
			session.close()
		} finally {
			spy.mockRestore()
		}
	})

	it("says a sheet's validations again only for an edit that changed them or renamed a sheet", async () => {
		const { session, sheet, run } = await writable({ body: table("One", NUMBERS([1, 2, 3])) })

		expect(await run({ type: "validation.set", sheet, ranges: [{ startRow: 0, startCol: 1, endRow: 2, endCol: 1 }], rule: RULE })).toBe(
			true
		)

		const afterRule = counted.validations

		expect(await run(set(sheet, 1, 0, "5"))).toBe(true)
		expect(counted.validations).toBe(afterRule)

		// A rename changes the sheet name the rules are said under: they are said again.
		expect(await run({ type: "sheet.rename", sheet, name: "Renamed" })).toBe(true)
		expect(counted.validations).toBeGreaterThan(afterRule)

		// A rule ODF cannot say is refused as before.
		expect(
			await run({
				type: "validation.set",
				sheet,
				ranges: [{ startRow: 0, startCol: 2, endRow: 0, endCol: 2 }],
				rule: { ...RULE, type: "list", value1: "=@A1:A3", value2: "" }
			})
		).toBe(false)

		// Undone and done again, the session saves what the checks accepted.
		await session.undo()
		await session.redo()
		expect((await session.save()).ok).toBe(true)
		session.close()
	})

	it("keeps a bounded number of formula texts and gives the same verdicts once it starts over", async () => {
		const { session, sheet } = await writable({ body: table("One", NUMBERS([1])) })
		const count = ODS_CHECK_BOUNDS.formulas + 8
		const inputs = Array.from({ length: count }, (_, i) => `=A1+${String(i)}`)
		const filled = await session.command({
			type: "cells.set",
			sheet,
			cells: { rows: Uint32Array.from({ length: count }, (_, i) => i + 1), cols: new Uint16Array(count).fill(1), inputs }
		})

		expect(filled.ok).toBe(true)

		// The first text was forgotten when the cache started over: said again, with the same verdict.
		const said = counted.formulas.length
		const again = await session.command(set(sheet, 0, 2, "=A1+0"))

		expect(again.ok).toBe(true)
		expect(counted.formulas.length).toBe(said + 1)

		// The last ones are still known.
		const known = await session.command(set(sheet, 0, 3, `=A1+${String(count - 1)}`))

		expect(known.ok).toBe(true)
		expect(counted.formulas.length).toBe(said + 1)
		session.close()
	})

	it("starts its style writer over past its bound and keeps each format's verdict", async () => {
		const { session, sheet } = await writable({ body: table("One", NUMBERS([1])) })
		const firstWriter = counted.writers.length

		for (let i = 0; i <= ODS_CHECK_BOUNDS.styles + 4; i++) {
			const result = await session.command({
				type: "format.apply",
				sheet,
				ranges: [{ startRow: i, startCol: 0, endRow: i, endCol: 0 }],
				patch: { fill: 0x100000 + i }
			})

			expect(result.ok).toBe(true)
		}

		const writers = counted.writers.slice(firstWriter)

		expect(writers.length).toBeGreaterThan(1)

		for (const writer of writers) expect(writer.written).toBeLessThanOrEqual(ODS_CHECK_BOUNDS.styles + 4)

		// A format checked before, given to another cell: its verdict is reused, nothing is planned.
		const planned = counted.planned
		const reused = await session.command({
			type: "format.apply",
			sheet,
			ranges: [{ startRow: 0, startCol: 3, endRow: 0, endCol: 3 }],
			patch: { fill: 0x100000 }
		})

		expect(reused.ok).toBe(true)
		expect(counted.planned).toBe(planned)
		session.close()
	})
})

describe("a time cell of an ODS session", () => {
	const TIME = (value: string, shown: string): string =>
		`<table:table-row><table:table-cell office:value-type="time" office:time-value="${value}"><text:p>${shown}</text:p></table:table-cell></table:table-row>`

	it("is edited as its time, which keeps its value", async () => {
		const { session, tile } = await open({ body: table("One", TIME("PT12H30M00S", "12:30:00") + TIME("PT00H00M00S", "00:00:00")) })
		const before = await tile()

		expect([tileEntry(before, 0, 0)?.text, tileEntry(before, 0, 0)?.input]).toEqual(["12:30:00", "12:30"])
		expect([tileEntry(before, 1, 0)?.text, tileEntry(before, 1, 0)?.input]).toEqual(["0:00:00", "00:00"])

		await session.command({
			type: "cells.set",
			sheet: 0,
			cells: { rows: Uint32Array.of(0), cols: Uint16Array.of(0), inputs: ["12:30"] }
		})

		expect(tileEntry(await tile(), 0, 0)?.text).toBe("12:30:00")

		// Replace All works on what a cell is edited as.
		await session.command({
			type: "find.replace",
			scope: { sheet: 0 },
			text: "30",
			replacement: "45",
			matchCase: false,
			wholeCell: false
		})

		const after = await tile()

		expect([tileEntry(after, 0, 0)?.text, tileEntry(after, 1, 0)?.text]).toEqual(["12:45:00", "0:00:00"])
		session.close()
	})
})
