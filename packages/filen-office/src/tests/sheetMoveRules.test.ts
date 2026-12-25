import { describe, expect, it } from "vitest"
import type { SheetRange } from "../core/sheet/protocol"
import { parts, type Fixture } from "./xlsxWriteFixtures"
import { changeOf, openFixture, savedBytes } from "./sheetSessionFixtures"

// The formulas of conditional formats and validations after cells are cut and pasted (cells.move): relative
// references keep their distance from the rule's first cell, those to cells that all moved follow them.

function range(startRow: number, startCol: number, endRow = startRow, endCol = startCol): SheetRange {
	return { startRow, startCol, endRow, endCol }
}

const rule = (sqref: string, formula: string): string =>
	`<conditionalFormatting sqref="${sqref}"><cfRule type="expression" priority="1"><formula>${formula}</formula></cfRule></conditionalFormatting>`

const validation = (sqref: string, formula: string): string =>
	`<dataValidations count="1"><dataValidation type="custom" sqref="${sqref}"><formula1>${formula}</formula1></dataValidation></dataValidations>`

// The sheet's markup after `from` is dragged to `to`.
async function dragged(section: string, from: SheetRange, to: { row: number; col: number }, data = "<sheetData/>"): Promise<string> {
	const fixture: Fixture = { sheets: [{ name: "One", body: `${data}${section}` }] }
	const { session, info } = await openFixture(fixture)
	const sheet = info.sheets[0]!.id

	changeOf(await session.command({ type: "cells.move", sheet, range: from, to, copy: false }))

	const xml = parts(await savedBytes(session))["xl/worksheets/sheet1.xml"] ?? ""

	session.close()

	return xml
}

describe("rules' formulas after cells are moved", () => {
	it("read the same cells from the rule's new place", async () => {
		expect(await dragged(rule("A1:A10", "A1&gt;5"), range(0, 0, 9, 0), { row: 0, col: 3 })).toContain(rule("D1:D10", "D1&gt;5"))
		expect(await dragged(validation("A1:A10", "A1&gt;5"), range(0, 0, 9, 0), { row: 0, col: 3 })).toContain(
			validation("D1:D10", "D1&gt;5")
		)
		// Another cell of the row, one column fixed, a cell moved along, and one that stayed.
		expect(await dragged(rule("A1:A10", "B1+$A1+$A$1&gt;$G$1"), range(0, 0, 9, 0), { row: 2, col: 3 })).toContain(
			rule("D3:D12", "E3+$D3+$D$3&gt;$G$1")
		)
		// A reference onto the paste keeps its distance.
		expect(await dragged(rule("A1:A10", "B1&gt;5"), range(0, 0, 9, 0), { row: 0, col: 1 })).toContain(rule("B1:B10", "C1&gt;5"))
	})

	it("keep reading the row above, round the sheet's edge too", async () => {
		expect(await dragged(rule("A1:A10", "A1&lt;&gt;A1048576"), range(0, 0, 9, 0), { row: 4, col: 0 })).toContain(
			rule("A5:A14", "A5&lt;&gt;A4")
		)
		expect(await dragged(rule("A5:A14", "A5&lt;&gt;A4"), range(4, 0, 13, 0), { row: 0, col: 0 })).toContain(
			rule("A1:A10", "A1&lt;&gt;A1048576")
		)
	})

	it("keep the rest of a rule reading its own cells when one is moved", async () => {
		expect(await dragged(rule("A1:A10", "A1&lt;&gt;A1048576"), range(0, 0), { row: 20, col: 3 })).toContain(
			rule("A2:A10 D21", "A2&lt;&gt;A1")
		)
		expect(await dragged(rule("A1:A10", "$A1&gt;5"), range(0, 0), { row: 20, col: 3 })).toContain(rule("A2:A10 D21", "$A2&gt;5"))
	})

	it("read their own cells when half of a rule's are moved along its first row", async () => {
		expect(await dragged(rule("A1:A10", "A1&gt;5"), range(0, 0, 4, 0), { row: 0, col: 3 })).toContain(rule("A6:A10 D1:D5", "A1&gt;5"))
	})

	it("keep a fixed column with the cells that are most of a rule's", async () => {
		expect(await dragged(rule("A1:A10", "$A1&gt;5"), range(1, 0, 9, 0), { row: 1, col: 3 })).toContain(rule("A1 D2:D10", "$D1&gt;5"))
		expect(await dragged(rule("A1:A10", "$A1&gt;5"), range(7, 0, 9, 0), { row: 7, col: 3 })).toContain(rule("A1:A7 D8:D10", "$A1&gt;5"))
	})

	it("keep comparing the rows of a table moved with the rule", async () => {
		const table = range(0, 0, 19, 3)

		expect(await dragged(rule("A2:D20", "$A2&lt;&gt;$A3"), table, { row: 0, col: 6 })).toContain(rule("G2:J20", "$G2&lt;&gt;$G3"))
		expect(await dragged(rule("A2:D20", "OR($A2=$A1,$A2=$A3)"), table, { row: 0, col: 6 })).toContain(
			rule("G2:J20", "OR($G2=$G1,$G2=$G3)")
		)

		const columns = range(0, 0, 1048575, 3)

		expect(await dragged(rule("A1:D1048576", "$A2&lt;&gt;$A1"), columns, { row: 0, col: 6 })).toContain(
			rule("G1:J1048576", "$G2&lt;&gt;$G1")
		)
		expect(await dragged(rule("A1:D1048576", "$B1&lt;&gt;$B1048576"), columns, { row: 0, col: 6 })).toContain(
			rule("G1:J1048576", "$H1&lt;&gt;$H1048576")
		)
	})

	it("follow the cells they read when the rule stays", async () => {
		const stays = rule("C1:C10", "A1&gt;$A$1")

		expect(await dragged(stays, range(0, 0, 9, 0), { row: 0, col: 4 })).toContain(rule("C1:C10", "E1&gt;$E$1"))
		// One of the cells read moves: the others are read as before.
		expect(await dragged(stays, range(0, 0), { row: 20, col: 4 })).toContain(rule("C1:C10", "A1&gt;$E$21"))
		// Most of them move: a reference past the cut at the rule's last cells goes with the others.
		expect(await dragged(rule("C2:C20", "B2&lt;&gt;B3"), range(1, 1, 19, 1), { row: 1, col: 5 })).toContain(
			rule("C2:C20", "F2&lt;&gt;F3")
		)
		expect(await dragged(rule("C1:C10", "SUM(B1:B3)&gt;1"), range(0, 1, 9, 1), { row: 0, col: 5 })).toContain(
			rule("C1:C10", "SUM(F1:F3)&gt;1")
		)
		expect(await dragged(rule("C1:C1048576", "B2&gt;B1"), range(0, 1, 1048575, 1), { row: 0, col: 5 })).toContain(
			rule("C1:C1048576", "F2&gt;F1")
		)
		// The rows past the sheet's last filled cell do not count.
		expect(
			await dragged(
				rule("C1:C1000", "A1&gt;5"),
				range(0, 0, 9, 0),
				{ row: 0, col: 4 },
				'<sheetData><row r="10"><c r="A10"><v>1</v></c></row></sheetData>'
			)
		).toContain(rule("C1:C1000", "E1&gt;5"))
		// All are pasted over.
		expect(await dragged(stays, range(0, 6, 9, 6), { row: 0, col: 0 })).toContain(rule("C1:C10", "#REF!&gt;#REF!"))
	})
})
