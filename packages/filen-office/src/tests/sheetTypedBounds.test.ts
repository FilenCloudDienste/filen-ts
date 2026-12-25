import { describe, expect, it } from "vitest"
import type { SheetValidationRule } from "../core/sheet/dv/xlsx"
import type { SheetCommand, SheetLocale } from "../core/sheet/protocol"
import { inThreadSheetHost } from "../dom/sheet/host"
import { IMMEDIATE, savedBytes } from "./sheetSessionFixtures"
import { buildFixture, parts, type Fixture } from "./xlsxWriteFixtures"

// A validation's bounds and a series' stop value as typed into their dialogs, read as an entry in a cell is.

const US: SheetLocale = { decimal: ".", group: ",", argument: ",", dateOrder: "mdy" }
const DATES: Fixture = {
	sheets: [{ name: "One", body: '<sheetData><row r="1"><c r="A1"><v>44998</v></c></row></sheetData>' }]
}
const NONE: SheetValidationRule = {
	type: "none",
	operator: "between",
	value1: "",
	value2: "",
	allowBlank: true,
	inCellDropdown: true,
	showInputMessage: false,
	promptTitle: "",
	prompt: "",
	showErrorMessage: true,
	errorStyle: "stop",
	errorTitle: "",
	error: ""
}

// The first sheet as saved after `command`, run on 15 June 2023.
async function after(command: (sheet: number) => SheetCommand): Promise<string> {
	const result = await inThreadSheetHost().open(
		buildFixture(DATES),
		{ kind: "xlsx", slicing: IMMEDIATE, settings: { locale: US, clock: () => Date.UTC(2023, 5, 15, 12) } },
		() => undefined
	)

	if (result.kind !== "opened") throw new Error(result.kind)

	const done = await result.session.command(command(result.info.sheets[0]?.id ?? 0))

	if (!done.ok) throw new Error(`refused: ${done.refusal.reason} ${done.refusal.detail ?? ""}`)

	const xml = parts(await savedBytes(result.session))["xl/worksheets/sheet1.xml"] ?? ""

	result.session.close()

	return xml
}

describe("bounds typed into a dialog", () => {
	it("take the clock's year for a validation's date without one", async () => {
		const xml = await after(sheet => ({
			type: "validation.set",
			sheet,
			ranges: [{ startRow: 0, startCol: 1, endRow: 4, endCol: 1 }],
			rule: { ...NONE, type: "date", value1: "3/15", value2: "20-Mar" }
		}))

		expect(xml).toContain("<formula1>45000</formula1><formula2>45005</formula2>")
	})

	it("take the clock's year for a series' stop date without one", async () => {
		const xml = await after(sheet => ({
			type: "fill.series",
			sheet,
			range: { startRow: 0, startCol: 0, endRow: 5, endCol: 0 },
			orientation: "cols",
			options: { type: "date", dateUnit: "day", step: 1, stop: "3/15", trend: false }
		}))

		expect(xml.match(/<v>\d+<\/v>/gu)).toEqual(["<v>44998</v>", "<v>44999</v>", "<v>45000</v>"])
	})

	it("keep a validation formula's reference to the row above when the ranges start in the first row", async () => {
		const xml = await after(sheet => ({
			type: "validation.set",
			sheet,
			ranges: [{ startRow: 0, startCol: 1, endRow: 9, endCol: 1 }],
			at: { row: 4, col: 1 },
			rule: { ...NONE, type: "custom", value1: "=B5<>B4" }
		}))

		expect(xml).toContain("<formula1>B1&lt;&gt;B1048576</formula1>")
	})
})
