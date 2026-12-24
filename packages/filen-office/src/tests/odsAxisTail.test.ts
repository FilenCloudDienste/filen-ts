import { afterEach, describe, expect, it } from "vitest"
import { odsProof } from "../core/ods/write/save"
import { bytesSource } from "../core/opc/index"
import { openOds } from "../core/ods/open"
import type { SheetCommand } from "../core/sheet/protocol"
import { inThreadSheetHost } from "../dom/sheet/host"
import { odsBytes, odsContent, odsDocument, shownRows, table } from "./odsFixtures"
import { IMMEDIATE } from "./sheetSessionFixtures"

// Rows and columns deleted through a sheet's last one: the axis is one run from the sheet's start as an untouched one
// is, and the save still leaves out what was deleted.

const LAST_COLS = { axis: "cols", at: 1, count: 16_383 } as const
const LAST_ROWS = { axis: "rows", at: 2, count: 1_048_574 } as const

const row = (...values: string[]): string =>
	`<table:table-row>${values.map(value => `<table:table-cell office:value-type="float" office:value="${value}"><text:p>${value}</text:p></table:table-cell>`).join("")}</table:table-row>`

const ROWS = row("1", "2", "3") + row("4", "5", "6") + row("7", "8", "9") + row("10", "11", "12")

const AUTOMATIC =
	'<style:style style:name="Bad" style:family="table-cell"><style:table-cell-properties fo:background-color="#ff0000"/></style:style>'
const CONDITIONAL =
	'<calcext:conditional-formats><calcext:conditional-format calcext:target-range-address="S.A1:S.C4"><calcext:condition calcext:apply-style-name="Bad" calcext:value="&gt;5" calcext:base-cell-address="S.A1"/></calcext:conditional-format></calcext:conditional-formats>'
const VALIDATION =
	'<table:content-validations><table:content-validation table:name="v1" table:condition="of:cell-content-is-whole-number() and cell-content()&gt;0" table:allow-empty-cell="true" table:base-cell-address="S.A1"/></table:content-validations>'
const NAMED =
	'<table:named-expressions><table:named-range table:name="Block" table:base-cell-address="$S.$A$1" table:cell-range-address="$S.$A$1:.$C$4"/></table:named-expressions>'
const DATABASE =
	'<table:database-ranges><table:database-range table:name="Kept" table:target-range-address="S.A1:S.C4"/></table:database-ranges>'

async function edited(body: string, commands: readonly Record<string, unknown>[]): Promise<{ rows: string[][]; content: string }> {
	const host = inThreadSheetHost()
	const result = await host.open(
		odsBytes({ body, automatic: AUTOMATIC, styles: AUTOMATIC }),
		{ kind: "ods", slicing: IMMEDIATE, settings: { author: "Test" } },
		() => undefined
	)

	if (result.kind !== "opened") throw new Error(result.kind)

	const { session, info } = result

	await session.intent()

	for (const command of commands) {
		const done = await session.command({ ...command, sheet: info.sheets[0]?.id ?? 0 } as SheetCommand)

		if (!done.ok) throw new Error(JSON.stringify(done.refusal))
	}

	const saved = await session.save()

	session.close()

	if (!saved.ok) throw new Error(`${saved.reason}: ${saved.message}`)

	const opened = await openOds(bytesSource(saved.bytes))

	if (!opened.ok) throw new Error(opened.message)

	const document = odsDocument(opened)

	await document.readyAllSheets()

	return { rows: shownRows(document, 0), content: odsContent(saved.bytes) }
}

const remove = (span: typeof LAST_COLS | typeof LAST_ROWS): Record<string, unknown> => ({ type: "axis.delete", ...span })
const first = { type: "cells.set", cells: { rows: Uint32Array.of(0), cols: Uint16Array.of(0), inputs: ["99"] } }

afterEach(() => {
	odsProof.whole = false
})

for (const whole of [false, true])
	describe(`ODS rows and columns deleted through the last one${whole ? ", proved by the whole file" : ""}`, () => {
		it("leaves the deleted columns out of the file", async () => {
			odsProof.whole = whole

			expect((await edited(table("S", ROWS), [remove(LAST_COLS)])).rows).toEqual([["1"], ["4"], ["7"], ["10"]])
		})

		it("leaves them out of every row when one is edited too", async () => {
			odsProof.whole = whole

			expect((await edited(table("S", ROWS), [remove(LAST_COLS), first])).rows).toEqual([["99"], ["4"], ["7"], ["10"]])
		})

		for (const [label, body, kept] of [
			["a conditional format", table("S", ROWS + CONDITIONAL), 'calcext:target-range-address="S.A1:S.A4"'],
			[
				"a validation",
				VALIDATION + table("S", ROWS.replaceAll("<table:table-cell ", '<table:table-cell table:content-validation-name="v1" ')),
				'table:content-validation-name="v1"'
			],
			["a print range", table("S", ROWS, "", ' table:print-ranges="S.A1:S.C4"'), 'table:print-ranges="$S.$A$1:$S.$A$4"'],
			["a named range", table("S", ROWS) + NAMED, 'table:cell-range-address="$S.$A$1:.$A$4"'],
			["a database range", table("S", ROWS) + DATABASE, 'table:target-range-address="S.A1:S.A4"']
		] as const)
			it(`saves the deleted columns with ${label} over them`, async () => {
				odsProof.whole = whole

				const { rows, content } = await edited(body, [remove(LAST_COLS)])

				expect(rows).toEqual([["1"], ["4"], ["7"], ["10"]])
				expect(content).toContain(kept)
			})

		it("cuts a database range at the deleted rows", async () => {
			odsProof.whole = whole

			const { rows, content } = await edited(table("S", ROWS) + DATABASE, [remove(LAST_ROWS)])

			expect(rows).toEqual([
				["1", "2", "3"],
				["4", "5", "6"]
			])
			expect(content).toContain('table:target-range-address="S.A1:S.C2"')
		})

		it("still leaves them out after columns are inserted at the end again", async () => {
			odsProof.whole = whole

			const { rows } = await edited(table("S", ROWS), [remove(LAST_COLS), { type: "axis.insert", axis: "cols", at: 1, count: 2 }])

			expect(rows).toEqual([["1"], ["4"], ["7"], ["10"]])
		})
	})
