import { strFromU8, unzipSync } from "fflate"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { odsProof } from "../core/ods/write/save"
import type { SheetCommand, SheetCommandResult, SheetEvent } from "../core/sheet/protocol"
import { inThreadSheetHost } from "../dom/sheet/host"
import { UnheldCollector, unheldDifference, type OdsUnheld, type UnheldItem } from "../core/ods/unheld"
import { SourceAxis } from "../core/ods/write/axis"
import { ChangeLog } from "../core/xlsx/model/changes"
import { odsBytes, table, type OdsParts } from "./odsFixtures"
import { IMMEDIATE, tileTexts } from "./sheetSessionFixtures"
import { budget, cpuMs } from "./timing"

// What an OpenDocument spreadsheet names cells by but the model does not carry (formulas outside the engine's
// grammar, shapes anchored to a range, refused names, database, label and DataPilot ranges): moved with the rows
// and columns as LibreOffice moves them, the edit refused where that cannot be sure, and read back by the proof.

async function open(parts: OdsParts) {
	const host = inThreadSheetHost()
	const result = await host.open(odsBytes(parts), { kind: "ods", slicing: IMMEDIATE, settings: { author: "Test" } }, () => undefined)

	if (result.kind !== "opened") throw new Error(result.kind === "failed" ? result.message : result.kind)

	expect(await result.session.intent()).toEqual({ state: "writable" })

	return { session: result.session, sheets: result.info.sheets.map(sheet => sheet.id) }
}

type Session = Awaited<ReturnType<typeof open>>["session"]

async function run(session: Session, command: SheetCommand): Promise<SheetCommandResult> {
	return session.command(command)
}

async function ok(session: Session, command: SheetCommand): Promise<void> {
	const result = await run(session, command)

	if (!result.ok) throw new Error(`${command.type}: ${JSON.stringify(result.refusal)}`)
}

async function saved(session: Session): Promise<string> {
	const result = await session.save()

	if (!result.ok) throw new Error(`${result.reason}: ${result.message}`)

	return strFromU8(unzipSync(result.bytes)["content.xml"] ?? new Uint8Array(0))
}

const cell = (value: string): string =>
	/^\d+$/.test(value)
		? `<table:table-cell office:value-type="float" office:value="${value}"><text:p>${value}</text:p></table:table-cell>`
		: `<table:table-cell office:value-type="string"><text:p>${value}</text:p></table:table-cell>`

// FORMULA() gives a formula's OpenFormula text, which the engine does not calculate: only its cached result is shown.
const kept = (formula: string): string =>
	`<table:table-cell table:formula="${formula}" office:value-type="float" office:value="0.15625"><text:p>0.15625</text:p></table:table-cell>`

const COLUMNS = '<table:table-column table:number-columns-repeated="4"/>'
const DATA = ["1", "2", "3", "5", "4"]
	.map(v => `<table:table-row><table:table-cell table:number-columns-repeated="2"/>${cell(v)}</table:table-row>`)
	.join("")

function sheet(rows: string, name = "S"): string {
	return table(name, rows, COLUMNS)
}

const formulas = (xml: string): string[] =>
	[...xml.matchAll(/table:formula="([^"]*)"/g)].map(match => (match[1] ?? "").replaceAll("&apos;", "'").replaceAll("&quot;", '"'))

beforeAll(() => {
	odsProof.whole = true
})
afterAll(() => {
	odsProof.whole = false
})

describe("ODS formulas the model does not carry", () => {
	const parts = { body: sheet(`<table:table-row>${kept("of:=FORMULA([.C5])")}<table:table-cell/>${cell("9")}</table:table-row>${DATA}`) }

	for (const [label, command, formula] of [
		["a column inserted before", { type: "axis.insert", axis: "cols", at: 0, count: 1 }, "of:=FORMULA([.D5])"],
		["rows inserted above", { type: "axis.insert", axis: "rows", at: 1, count: 2 }, "of:=FORMULA([.C7])"],
		["a row deleted above", { type: "axis.delete", axis: "rows", at: 1, count: 1 }, "of:=FORMULA([.C4])"],
		["a column deleted before", { type: "axis.delete", axis: "cols", at: 1, count: 1 }, "of:=FORMULA([.B5])"]
	] as const)
		it(`moves the cell it reads with ${label}`, async () => {
			const { session, sheets } = await open(parts)

			await ok(session, { ...command, sheet: sheets[0] ?? 0 } as SheetCommand)

			expect(formulas(await saved(session))).toEqual([formula])
			session.close()
		})

	it("refuses deleting the cell it reads, which no address names any more", async () => {
		const { session, sheets } = await open(parts)
		const result = await run(session, { type: "axis.delete", sheet: sheets[0] ?? 0, axis: "cols", at: 2, count: 1 })

		expect(result.ok ? "ok" : result.refusal).toEqual({ reason: "unsupported", detail: "keptReferences" })
		session.close()
	})

	it("refuses deleting the sheet it reads, results the file lacks shown all the same", async () => {
		const events: SheetEvent[] = []
		const missing = '<table:table-cell table:formula="of:=[.C1]*4"/>'
		const body = sheet(DATA) + sheet(`<table:table-row>${kept("of:=FORMULA([$S.C5])")}${missing}${cell("9")}</table:table-row>`, "T")
		const opened = await inThreadSheetHost().open(
			odsBytes({ body }),
			{ kind: "ods", slicing: IMMEDIATE, settings: { author: "Test" } },
			event => events.push(event)
		)

		if (opened.kind !== "opened") throw new Error(opened.kind)

		const { session, info } = opened
		const [s = 0, t = 0] = info.sheets.map(entry => entry.id)
		const texts = async (): Promise<string | undefined> => {
			const [tile] = (await session.tiles(t, Uint32Array.of(0, 0))).tiles

			return tile === undefined ? undefined : tileTexts(tile).get("0,1")
		}

		expect((await texts()) ?? "").toBe("")

		const result = await run(session, { type: "sheet.delete", sheet: s })
		const patches = events.flatMap(event => (event.type === "change" ? event.change.patches : []))

		expect(result.ok ? "ok" : result.refusal).toEqual({ reason: "unsupported", detail: "keptReferences" })
		expect(patches.map(patch => tileTexts(patch).get("0,1"))).toContain("36")
		session.close()
	})

	it("shrinks a range it reads that loses some of its rows, as LibreOffice does", async () => {
		const { session, sheets } = await open({
			body: sheet(`<table:table-row>${kept("of:=FORMULA([.C2:.C6])")}</table:table-row>${DATA}`)
		})

		await ok(session, { type: "axis.delete", sheet: sheets[0] ?? 0, axis: "rows", at: 1, count: 2 })

		expect(formulas(await saved(session))).toEqual(["of:=FORMULA([.C2:.C4])"])
		session.close()
	})

	it("moves references to another sheet and follows its rename", async () => {
		const { session, sheets } = await open({
			body: sheet(DATA) + sheet(`<table:table-row>${kept("of:=FORMULA([$S.C5])+FORMULA([$S.$C$1:.$C$2])")}</table:table-row>`, "T")
		})
		const s = sheets[0] ?? 0

		await ok(session, { type: "axis.insert", sheet: s, axis: "rows", at: 0, count: 1 })
		await ok(session, { type: "sheet.rename", sheet: s, name: "Data sheet" })

		expect(formulas(await saved(session))).toEqual(["of:=FORMULA([$'Data sheet'.C6])+FORMULA([$'Data sheet'.$C$2:.$C$3])"])
		session.close()
	})

	it("refuses deleting a sheet one of them reads", async () => {
		const { session, sheets } = await open({
			body: sheet(DATA) + sheet(`<table:table-row>${kept("of:=FORMULA([$S.C5])")}</table:table-row>`, "T")
		})
		const result = await run(session, { type: "sheet.delete", sheet: sheets[0] ?? 0 })

		expect(result.ok ? "ok" : result.refusal).toEqual({ reason: "unsupported", detail: "keptReferences" })
		session.close()
	})

	it("refuses a sort or a cut moving one, which would land as its result alone", async () => {
		const { session, sheets } = await open({
			body: sheet(`<table:table-row>${kept("of:=FORMULA([.C5])")}<table:table-cell/>${cell("1")}</table:table-row>${DATA}`)
		})
		const result = await run(session, {
			type: "sort.apply",
			sheet: sheets[0] ?? 0,
			range: { startRow: 0, startCol: 0, endRow: 5, endCol: 2 },
			orientation: "rows",
			header: false,
			caseSensitive: false,
			keys: [{ index: 2, descending: true }]
		})

		expect(result.ok ? "ok" : result.refusal).toEqual({ reason: "formula", detail: "keptFormula" })
		session.close()
	})

	it("sorts a filter's own rows alone where one lies below them", async () => {
		const row = (first: string, second = ""): string => `<table:table-row>${cell(first)}${second}</table:table-row>`
		const ranges =
			'<table:database-ranges><table:database-range table:name="__Anonymous_Sheet_DB__0" table:target-range-address="S.A1:S.B3" table:display-filter-buttons="true"/></table:database-ranges>'
		const { session, sheets } = await open({
			body: sheet(row("N") + row("3") + row("1") + row("2", kept("of:=FORMULA([.D9])"))) + ranges
		})
		const s = sheets[0] ?? 0
		const result = await run(session, {
			type: "sort.apply",
			sheet: s,
			range: { startRow: 0, startCol: 0, endRow: 2, endCol: 1 },
			orientation: "rows",
			header: true,
			caseSensitive: false,
			keys: [{ index: 0, descending: false }],
			filtered: true
		})

		expect(result.ok ? "ok" : result.refusal).toBe("ok")

		const { tiles } = await session.tiles(s, Uint32Array.of(0, 0))
		const shown = tileTexts(tiles[0]!)

		expect([1, 2, 3].map(at => shown.get(`${at},0`))).toEqual(["1", "3", "2"])
		session.close()
	})

	it("still takes a plain edit after a refused one", async () => {
		const conditional =
			'<calcext:conditional-formats><calcext:conditional-format calcext:target-range-address="S.C1:S.C6"><calcext:condition calcext:apply-style-name="Default" calcext:value="&gt;3" calcext:base-cell-address="S.C1"/></calcext:conditional-format></calcext:conditional-formats>'
		const { session, sheets } = await open({ body: table("S", DATA + conditional, COLUMNS) })
		const s = sheets[0] ?? 0
		const listed = await session.query("conditionalFormat.rules", { sheet: s })
		// Stop If True on the format's rule: LibreOffice has no form for it.
		const refused = await run(session, {
			type: "conditionalFormat.manage",
			sheet: s,
			rules: (listed?.rules ?? []).map(rule => ({ id: rule.id, ranges: rule.ranges, stopIfTrue: true, rule: null }))
		})

		expect(refused.ok ? "ok" : refused.refusal).toEqual({ reason: "unsupported", detail: "conditionalFormatting" })

		await ok(session, { type: "cells.set", sheet: s, cells: { rows: Uint32Array.of(0), cols: Uint16Array.of(0), inputs: ["hello"] } })
		await ok(session, {
			type: "format.apply",
			sheet: s,
			ranges: [{ startRow: 1, startCol: 2, endRow: 1, endCol: 2 }],
			patch: { bold: true }
		})

		expect(await saved(session)).toContain("<text:p>hello</text:p>")
		session.close()
	})
})

describe("ODS cells holding a formula the model does not carry, edited otherwise", () => {
	const parts = { body: sheet(`<table:table-row>${kept("of:=FORMULA([.C5])")}<table:table-cell/>${cell("9")}</table:table-row>${DATA}`) }
	const A1 = { startRow: 0, startCol: 0, endRow: 0, endCol: 0 }

	for (const [label, commands, formula] of [
		["made bold", [{ type: "format.apply", ranges: [A1], patch: { bold: true } }], "of:=FORMULA([.C5])"],
		["given a number format", [{ type: "format.apply", ranges: [A1], patch: { numFmt: "0.00" } }], "of:=FORMULA([.C5])"],
		["given a note", [{ type: "note.set", row: 0, col: 0, text: "hi" }], "of:=FORMULA([.C5])"],
		["given a link", [{ type: "link.set", ranges: [A1], target: { url: "https://example.com" } }], "of:=FORMULA([.C5])"],
		["merged with the cell beside it", [{ type: "merge.cells", ranges: [{ ...A1, endCol: 1 }] }], "of:=FORMULA([.C5])"],
		[
			"made bold, then a column inserted before",
			[
				{ type: "format.apply", ranges: [A1], patch: { bold: true } },
				{ type: "axis.insert", axis: "cols", at: 0, count: 1 }
			],
			"of:=FORMULA([.D5])"
		]
	] as const)
		it(`keeps the formula of a cell ${label}`, async () => {
			const { session, sheets } = await open(parts)

			for (const command of commands) await ok(session, { ...command, sheet: sheets[0] ?? 0 } as SheetCommand)

			expect(formulas(await saved(session))).toEqual([formula])
			session.close()
		})

	const clipboard = async (session: Session, sheet: number, range: typeof A1, cut: boolean, at: { row: number; col: number }) => {
		const copied = await session.query("copy", { sheet, range, cut })

		if ("refused" in copied) throw new Error("copy refused")

		return run(session, { type: "clipboard.paste", sheet, at, text: copied.text, clip: copied.clip })
	}

	for (const [label, range, at] of [
		["the cell one reads", { startRow: 4, startCol: 2, endRow: 4, endCol: 2 }, { row: 4, col: 4 }],
		["a range holding the cell one reads", { startRow: 1, startCol: 2, endRow: 4, endCol: 2 }, { row: 1, col: 4 }]
	] as const)
		it(`refuses cutting ${label} elsewhere, which would leave its address behind`, async () => {
			const { session, sheets } = await open(parts)
			const result = await clipboard(session, sheets[0] ?? 0, range, true, at)

			expect(result.ok ? "ok" : result.refusal).toEqual({ reason: "unsupported", detail: "keptReferences" })
			session.close()
		})

	it("cuts a cell none of them reads", async () => {
		const { session, sheets } = await open(parts)
		const result = await clipboard(session, sheets[0] ?? 0, { startRow: 2, startCol: 2, endRow: 2, endCol: 2 }, true, {
			row: 2,
			col: 5
		})

		expect(result.ok).toBe(true)
		expect(formulas(await saved(session))).toEqual(["of:=FORMULA([.C5])"])
		session.close()
	})

	it("refuses copying one, which would paste its result alone", async () => {
		const { session, sheets } = await open(parts)
		const result = await clipboard(session, sheets[0] ?? 0, A1, false, { row: 9, col: 0 })

		expect(result.ok ? "ok" : result.refusal).toEqual({ reason: "formula", detail: "keptFormula" })
		session.close()
	})
})

describe("ODS formulas held as their results beside what no edit moves", () => {
	const row = (value: string, formula: string): string => `<table:table-row>${cell(value)}${kept(formula)}</table:table-row>`
	const FORMULAS = ["of:=FORMULA([.D1])", "of:=FORMULA([.D2])", "of:=FORMULA([.D3])"]
	const rows = [row("3", FORMULAS[0] ?? ""), row("1", FORMULAS[1] ?? ""), row("2", FORMULAS[2] ?? "")].join("")
	const FORM =
		'<office:forms form:automatic-focus="false"><form:form form:name="F"><form:checkbox form:id="c" form:linked-cell="S.F1"/></form:form></office:forms>'
	const RULE =
		'<table:content-validations><table:content-validation table:name="v" table:condition="of:is-true-formula(FORMULA([.A1])=1)" table:base-cell-address="S.A1"/></table:content-validations>'
	const VALIDATED = '<table:table-row><table:table-cell table:content-validation-name="v"/></table:table-row>'
	const range = { startRow: 0, startCol: 0, endRow: 2, endCol: 1 }
	const sort = (sheet: number, of = range): SheetCommand => ({
		type: "sort.apply",
		sheet,
		range: of,
		orientation: "rows",
		header: false,
		caseSensitive: false,
		keys: [{ index: 0, descending: false }]
	})

	for (const [label, body] of [
		["tracked changes", '<table:tracked-changes table:track-changes="false"/>' + sheet(rows)],
		["a control bound to a cell", table("S", `${COLUMNS}${rows}`, FORM)],
		["a validation it cannot show", RULE + sheet(rows + VALIDATED)]
	] as const) {
		it(`refuses moving or copying one beside ${label}`, async () => {
			const { session, sheets } = await open({ body })
			const s = sheets[0] ?? 0
			const copied = await session.query("copy", { sheet: s, range: { ...range, startCol: 1 }, cut: false })

			if ("refused" in copied) throw new Error("copy refused")

			for (const command of [
				sort(s),
				{ type: "fill.copy", sheet: s, ranges: [{ startRow: 2, startCol: 1, endRow: 5, endCol: 1 }], direction: "down" },
				{ type: "data.removeDuplicates", sheet: s, range, columns: [1], header: false },
				{ type: "clipboard.paste", sheet: s, at: { row: 9, col: 0 }, text: copied.text, clip: copied.clip }
			] as SheetCommand[]) {
				const result = await run(session, command)

				expect([command.type, result.ok ? "ok" : result.refusal]).toEqual([
					command.type,
					{ reason: "formula", detail: "keptFormula" }
				])
			}

			await ok(session, { type: "cells.set", sheet: s, cells: { rows: Uint32Array.of(0), cols: Uint16Array.of(0), inputs: ["9"] } })

			const xml = await saved(session)

			for (const formula of FORMULAS) expect(formulas(xml)).toContain(formula)
			session.close()
		})
	}

	it("sorts, fills and pastes the cells of such a document that hold none", async () => {
		const { session, sheets } = await open({ body: '<table:tracked-changes table:track-changes="false"/>' + sheet(rows) })
		const s = sheets[0] ?? 0

		await ok(session, sort(s, { ...range, endCol: 0 }))
		await ok(session, { type: "fill.copy", sheet: s, ranges: [{ startRow: 0, startCol: 0, endRow: 2, endCol: 0 }], direction: "down" })
		await ok(session, { type: "clipboard.paste", sheet: s, at: { row: 9, col: 0 }, text: "7" })

		expect(formulas(await saved(session))).toEqual(FORMULAS)
		session.close()
	})

	for (const [label, body] of [
		["beside tracked changes", '<table:tracked-changes table:track-changes="false"/>' + sheet(rows)],
		["in a document whose cells may move", sheet(rows)]
	] as const)
		it(`replaces one by what is pasted or filled over it ${label}`, async () => {
			const { session, sheets } = await open({ body })
			const s = sheets[0] ?? 0
			const at = (row: number) => ({ row, col: 1 })
			const special = { paste: "values", operation: "none", skipBlanks: false, transpose: false } as const
			const added = await run(session, {
				type: "clipboard.paste",
				sheet: s,
				at: at(0),
				text: "7",
				special: { ...special, operation: "add" }
			})

			// Added to, its result would be what is kept of it.
			expect(added.ok ? "ok" : added.refusal).toEqual({ reason: "formula", detail: "keptFormula" })

			await ok(session, { type: "clipboard.paste", sheet: s, at: at(0), text: "7" })
			await ok(session, { type: "clipboard.paste", sheet: s, at: at(0), text: "8" })
			await ok(session, { type: "clipboard.paste", sheet: s, at: at(1), text: "9", special })

			expect(formulas(await saved(session))).toEqual([FORMULAS[2]])

			await ok(session, { type: "fill.copy", sheet: s, ranges: [{ ...range, startCol: 1 }], direction: "down" })

			const xml = await saved(session)

			expect(formulas(xml)).toEqual([])
			expect(xml.match(/<text:p>8<\/text:p>/g)).toHaveLength(3)
			session.close()
		})

	for (const [label, body] of [
		["beside tracked changes", '<table:tracked-changes table:track-changes="false"/>' + sheet(rows)],
		["in a document whose cells may move", sheet(rows)]
	] as const) {
		it(`copies, sorts and adds to their cells once values are typed over them ${label}`, async () => {
			const { session, sheets } = await open({ body })
			const s = sheets[0] ?? 0
			const type = (...inputs: string[]): Promise<void> =>
				ok(session, {
					type: "cells.set",
					sheet: s,
					cells: { rows: Uint32Array.from(inputs, (_, k) => k), cols: Uint16Array.from(inputs, () => 1), inputs }
				})
			const added = { paste: "values", operation: "add", skipBlanks: false, transpose: false } as const
			const first = { startRow: 0, startCol: 1, endRow: 0, endCol: 1 }
			const paste = async (of: typeof range, row: number): Promise<void> => {
				const copied = await session.query("copy", { sheet: s, range: of, cut: false })

				if ("refused" in copied) throw new Error("copy refused")

				await ok(session, { type: "clipboard.paste", sheet: s, at: { row, col: 0 }, text: copied.text, clip: copied.clip })
			}

			await type("44")
			await paste(first, 9)
			await ok(session, { type: "clipboard.paste", sheet: s, at: { row: 0, col: 1 }, text: "7", special: added })

			// The cells below it hold theirs still.
			const mixed = await run(session, sort(s))

			expect(mixed.ok ? "ok" : mixed.refusal).toEqual({ reason: "formula", detail: "keptFormula" })
			await ok(session, sort(s, { ...range, endRow: 0 }))

			await type("9", "8", "8")
			await paste(range, 10)
			await ok(session, sort(s))
			await ok(session, { type: "data.removeDuplicates", sheet: s, range, columns: [1], header: false })

			const xml = await saved(session)

			expect(formulas(xml)).toEqual([])
			expect(xml).toContain("<text:p>44</text:p>")
			session.close()
		})

		// A copy holds what its cells did when it was made, whatever was done or undone since.
		it(`refuses pasting a copy of one after its cell was typed over ${label}`, async () => {
			const { session, sheets } = await open({ body })
			const s = sheets[0] ?? 0
			const entry: SheetCommand = {
				type: "cells.set",
				sheet: s,
				cells: { rows: Uint32Array.of(0), cols: Uint16Array.of(1), inputs: ["5"] }
			}
			const copy = async (): Promise<SheetCommand> => {
				const copied = await session.query("copy", { sheet: s, range: { ...range, startCol: 1, endRow: 0 }, cut: false })

				if ("refused" in copied) throw new Error("copy refused")

				return { type: "clipboard.paste", sheet: s, at: { row: 9, col: 0 }, text: copied.text, clip: copied.clip }
			}
			const refused = async (command: SheetCommand): Promise<void> => {
				const result = await run(session, command)

				expect(result.ok ? "ok" : result.refusal).toEqual({ reason: "formula", detail: "keptFormula" })
			}
			const typedAfter = await copy()

			await ok(session, entry)
			await refused(typedAfter)

			const typedBefore = await copy()

			await session.undo()
			await ok(session, typedBefore)
			await session.undo()

			await ok(session, entry)
			await session.undo()

			const redoneAfter = await copy()

			await session.redo()
			await refused(redoneAfter)
			session.close()
		})
	}

	it("refuses pasting a copy of one after an undo or a redo moved its cell", async () => {
		const { session, sheets } = await open({ body: sheet(row("1", FORMULAS[0] ?? "")) })
		const s = sheets[0] ?? 0
		const insertion: SheetCommand = { type: "axis.insert", sheet: s, axis: "rows", at: 0, count: 1 }
		const copy = async (at: number): Promise<SheetCommand> => {
			const copied = await session.query("copy", {
				sheet: s,
				range: { startRow: at, startCol: 1, endRow: at, endCol: 1 },
				cut: false
			})

			if ("refused" in copied) throw new Error("copy refused")

			return { type: "clipboard.paste", sheet: s, at: { row: 9, col: 0 }, text: copied.text, clip: copied.clip }
		}
		const refused = async (command: SheetCommand): Promise<void> => {
			const result = await run(session, command)

			expect(result.ok ? "ok" : result.refusal).toEqual({ reason: "formula", detail: "keptFormula" })
		}

		await ok(session, insertion)

		const undone = await copy(1)

		await session.undo()
		await refused(undone)

		const redone = await copy(0)

		await session.redo()
		await refused(redone)

		// Its cell once the copied one is elsewhere.
		const beside = await copy(0)

		await session.undo()
		await ok(session, beside)
		session.close()
	})

	it("refuses a sort bringing the result of one back to its cell once that was typed over", async () => {
		const { session, sheets } = await open({
			body: sheet(
				row("1", FORMULAS[0] ?? "") + `<table:table-row>${cell("2")}${kept("").replace(' table:formula=""', "")}</table:table-row>`
			)
		})
		const s = sheets[0] ?? 0
		const type = (value: string): SheetCommand => ({
			type: "cells.set",
			sheet: s,
			cells: { rows: Uint32Array.of(0), cols: Uint16Array.of(1), inputs: [value] }
		})
		const descending: SheetCommand = {
			...sort(s),
			range: { ...range, endRow: 1 },
			keys: [{ index: 0, descending: true }]
		} as SheetCommand

		await ok(session, type("7"))

		const result = await run(session, descending)

		expect(result.ok ? "ok" : result.refusal).toEqual({ reason: "formula", detail: "keptFormula" })
		expect(formulas(await saved(session))).toEqual([])

		await ok(session, { type: "cells.set", sheet: s, cells: { rows: Uint32Array.of(1), cols: Uint16Array.of(1), inputs: ["6"] } })
		await ok(session, descending)
		expect(formulas(await saved(session))).toEqual([])
		session.close()
	})

	// Past 256 ranges a change is told as one box over them all.
	describe("among formulas recalculated on both sides of them", () => {
		const COUNT = 300
		const calculated = (formula: string): string =>
			`<table:table-cell table:formula="of:=${formula}" office:value-type="float" office:value="0"><text:p>0</text:p></table:table-cell>`
		const line = (n: number, held: string): string =>
			`<table:table-row>${cell(String(COUNT - n))}${cell(String(n))}${calculated(`[.A${n}]*3`)}${held}${calculated(`[.A${n}]*2`)}</table:table-row>`
		const body = sheet(
			Array.from({ length: COUNT }, (_, k) => line(k + 1, k === 100 ? kept("of:=FORMULA([.A1])") : "<table:table-cell/>")).join("")
		)
		const list = { startRow: 0, startCol: 0, endRow: COUNT - 1, endCol: 1 }

		it("sorts and adds to the cells beside one", async () => {
			const { session, sheets } = await open({ body })
			const s = sheets[0] ?? 0
			const add = (row: number, col: number, text: string): Promise<SheetCommandResult> =>
				run(session, {
					type: "clipboard.paste",
					sheet: s,
					at: { row, col },
					text,
					special: { paste: "values", operation: "add", skipBlanks: false, transpose: false }
				})

			await ok(session, sort(s, list))
			await ok(session, { type: "data.removeDuplicates", sheet: s, range: list, columns: [1], header: false })

			const beside = await add(0, 0, Array.from({ length: COUNT }, () => "5").join("\n"))

			expect(beside.ok ? "ok" : beside.refusal).toBe("ok")

			const onto = await add(100, 3, "5")

			expect(onto.ok ? "ok" : onto.refusal).toEqual({ reason: "formula", detail: "keptFormula" })
			expect(formulas(await saved(session))).toContain("of:=FORMULA([.A1])")
			session.close()
		})

		it("sorts below one in the header, and refuses a sort that would move it", async () => {
			const outside = (n: number): string => calculated(`[.A${n === 1 ? 3 : n}]*7`) + "<table:table-cell/>" + calculated(`[.A${n}]*9`)
			const { session, sheets } = await open({
				body: sheet(
					Array.from({ length: COUNT }, (_, k) =>
						line(k + 1, k === 0 ? kept("of:=FORMULA([.A9])") : "<table:table-cell/>").replace(
							"</table:table-row>",
							`${outside(k + 1)}</table:table-row>`
						)
					).join("")
				)
			})
			const s = sheets[0] ?? 0
			const whole = { ...list, endCol: 4 }

			await ok(session, { ...sort(s, whole), header: true } as SheetCommand)

			const moving = await run(session, sort(s, whole))

			expect(moving.ok ? "ok" : moving.refusal).toEqual({ reason: "formula", detail: "keptFormula" })
			expect(formulas(await saved(session))).toContain("of:=FORMULA([.A9])")
			session.close()
		})
	})

	it("tells a copy of their results from one of what was typed over them, whatever they hold", async () => {
		const results: readonly (readonly [string, string, string])[] = [
			["number", 'office:value-type="percentage" office:value="0.5"><text:p>50%</text:p>', "0.25"],
			["text", 'office:value-type="string"><text:p>a "b"</text:p><text:p>007</text:p>', "a"],
			["text like a number", 'office:value-type="string"><text:p>007</text:p>', "7"],
			["boolean", 'office:value-type="boolean" office:boolean-value="true"><text:p>TRUE</text:p>', "'TRUE"],
			["error", 'office:value-type="string" office:string-value="" calcext:value-type="error"><text:p>#N/A</text:p>', "'#N/A"],
			["empty text", 'office:value-type="string"><text:p></text:p>', "x"]
		]

		for (const [label, attributes, typed] of results) {
			const held = `<table:table-cell table:formula="of:=FORMULA([.D1])" ${attributes}</table:table-cell>`
			const { session, sheets } = await open({ body: sheet(`<table:table-row>${held}${cell("1")}</table:table-row>`) })
			const s = sheets[0] ?? 0
			const paste = async (): Promise<unknown> => {
				const copied = await session.query("copy", {
					sheet: s,
					range: { startRow: 0, startCol: 0, endRow: 0, endCol: 1 },
					cut: false
				})

				if ("refused" in copied) throw new Error("copy refused")

				const result = await run(session, {
					type: "clipboard.paste",
					sheet: s,
					at: { row: 4, col: 0 },
					text: copied.text,
					clip: copied.clip
				})

				return result.ok ? "ok" : result.refusal
			}

			expect([label, await paste()]).toEqual([label, { reason: "formula", detail: "keptFormula" }])
			await ok(session, {
				type: "cells.set",
				sheet: s,
				cells: { rows: Uint32Array.of(0), cols: Uint16Array.of(0), inputs: [typed] }
			})
			expect([label, await paste()]).toEqual([label, "ok"])
			session.close()
		}
	})

	it("removes duplicates below one, whose row stays where it is", async () => {
		const { session, sheets } = await open({
			body: sheet(
				row("1", FORMULAS[0] ?? "") +
					`<table:table-row>${cell("2")}</table:table-row><table:table-row>${cell("2")}</table:table-row>`
			)
		})

		await ok(session, { type: "data.removeDuplicates", sheet: sheets[0] ?? 0, range, columns: [0], header: false })
		expect(formulas(await saved(session))).toEqual([FORMULAS[0]])
		session.close()
	})

	// Past the bound which cells hold one is not known, so nothing may move or copy cells there.
	it("tells only the sheets that held more than it follows, and none for a bound other addresses reached", () => {
		const many = (kind: "formula" | "shapeEnd"): UnheldCollector => {
			const collector = new UnheldCollector()

			collector.cell("formula", "T", 0, 1, 0, 1, "of:=FORMULA([.A1])")

			for (let k = 0; k < 20_000; k++) collector.cell(kind, "S", k, 1, 0, 1, "S.A1")

			return collector
		}
		const formulasPast = many("formula").result()

		expect([...(formulasPast.unfollowed ?? [])].sort()).toEqual(["S", "T"])
		expect([formulasPast.items.length, formulasPast.formulas.size, formulasPast.opaque]).toEqual([0, 0, "references"])

		const shapesPast = many("shapeEnd").result()

		expect(shapesPast.unfollowed).toBeUndefined()
		expect(shapesPast.items.map(item => item.sheet)).toEqual(["T"])
		// No edit there moves a row's addresses, so a save has none to follow or compare.
		expect(shapesPast.rows.size).toBe(0)
		expect(shapesPast.opaque).toBe("references")
	})

	it("refuses sorting and filling where it follows no more of them, and still pastes from elsewhere", { timeout: 30_000 }, async () => {
		const { session, sheets } = await open({
			body:
				sheet(rows + row("4", "of:=FORMULA([.D1])").repeat(20_000)) + sheet(`<table:table-row>${cell("1")}</table:table-row>`, "T")
		})
		const [s = 0, t = 1] = sheets

		for (const command of [
			sort(s),
			{ type: "fill.copy", sheet: s, ranges: [{ startRow: 0, startCol: 1, endRow: 3, endCol: 1 }], direction: "down" }
		] as SheetCommand[]) {
			const result = await run(session, command)

			expect(result.ok ? "ok" : result.refusal).toEqual({ reason: "formula", detail: "keptFormula" })
		}

		await ok(session, { type: "clipboard.paste", sheet: s, at: { row: 0, col: 5 }, text: "7" })
		await ok(session, { type: "fill.copy", sheet: t, ranges: [{ startRow: 0, startCol: 0, endRow: 3, endCol: 0 }], direction: "down" })
		session.close()
	})
})

describe("ODS fills reading a formula held as its result", () => {
	const FORMULA = "of:=FORMULA([.F9])"
	const repeated = (attribute: string): string => kept(FORMULA).replace("<table:table-cell ", `<table:table-cell ${attribute} `)
	const single = `<table:table-row>${kept(FORMULA)}<table:table-cell/></table:table-row>`
	const wide = `<table:table-row>${repeated('table:number-columns-repeated="2"')}</table:table-row>`
	const tall = `<table:table-row table:number-rows-repeated="2">${kept(FORMULA)}<table:table-cell/></table:table-row>`
	const box = (startRow: number, startCol: number, endRow: number, endCol: number) => ({ startRow, startCol, endRow, endCol })
	const copy = (range: ReturnType<typeof box>, direction: "down" | "right" | "up" | "left") => ({
		type: "fill.copy",
		ranges: [range],
		direction
	})
	const auto = (source: ReturnType<typeof box>, target: ReturnType<typeof box>) => ({ type: "fill.auto", source, target, mode: "auto" })

	for (const [label, body, command] of [
		["down from the second row it repeats over", tall, copy(box(1, 0, 3, 0), "down")],
		["right from the second row it repeats over", tall, copy(box(1, 0, 1, 2), "right")],
		["down from the second column it repeats over", wide, copy(box(0, 1, 2, 1), "down")],
		["down into the one row under it", single, copy(box(1, 0, 1, 0), "down")],
		["right into the one column beside it", single, copy(box(0, 1, 0, 1), "right")],
		["up into the one row over it", `<table:table-row><table:table-cell/></table:table-row>${single}`, copy(box(0, 0, 0, 0), "up")],
		["with the handle", single, auto(box(0, 0, 0, 0), box(0, 0, 2, 0))],
		["with the handle from the second row it repeats over", tall, auto(box(1, 0, 1, 0), box(1, 0, 1, 2))],
		[
			"with the Series dialog",
			single,
			{
				type: "fill.series",
				range: box(0, 0, 2, 0),
				orientation: "cols",
				options: { type: "autoFill", dateUnit: "day", trend: false, step: 1, stop: null }
			}
		]
	] as const)
		it(`refuses a fill ${label}`, async () => {
			const { session, sheets } = await open({ body: sheet(body) })
			const result = await run(session, { ...command, sheet: sheets[0] ?? 0 } as SheetCommand)

			expect(result.ok ? "ok" : result.refusal).toEqual({ reason: "formula", detail: "keptFormula" })
			session.close()
		})

	const result = (formula: string, value: number): string =>
		`<table:table-cell table:formula="${formula}" office:value-type="float" office:value="${value}"><text:p>${value}</text:p></table:table-cell>`
	const line = (type: "linear" | "growth", trend: boolean, stop: string | null = null) =>
		({ type: "fill.series", orientation: "cols", options: { type, dateUnit: "day", trend, step: 1, stop } }) as const

	// A trend writes over the cells it reads, so those are judged by what they held before.
	for (const type of ["linear", "growth"] as const)
		it(`refuses a ${type} trend through their results`, async () => {
			const texts = ["of:=FORMULA([.F1])", "of:=FORMULA([.F2])", "of:=FORMULA([.F3])"]
			const { session, sheets } = await open({
				body: sheet([1, 2, 6].map((value, i) => `<table:table-row>${result(texts[i] ?? "", value)}</table:table-row>`).join(""))
			})
			const trend = await run(session, { ...line(type, true), sheet: sheets[0] ?? 0, range: box(0, 0, 4, 0) } as SheetCommand)

			expect(trend.ok ? "ok" : trend.refusal).toEqual({ reason: "formula", detail: "keptFormula" })
			expect(formulas(await saved(session))).toEqual(texts)
			session.close()
		})

	it("judges a series without a trend by the first cell of each line", async () => {
		const start = `<table:table-row>${cell("1")}</table:table-row>`
		const gap = '<table:table-row table:number-rows-repeated="5"><table:table-cell/></table:table-row>'
		const { session, sheets } = await open({ body: sheet(start + gap + single) })
		const sheetId = sheets[0] ?? 0

		await ok(session, { ...line("linear", false, "3"), sheet: sheetId, range: box(0, 0, 6, 0) } as SheetCommand)

		const xml = await saved(session)

		expect(formulas(xml)).toEqual([FORMULA])
		expect(xml).toContain("<text:p>3</text:p>")

		for (const [orientation, range] of [
			["cols", box(6, 0, 8, 1)],
			["rows", box(5, 0, 7, 2)]
		] as const) {
			const refused = await run(session, { ...line("linear", false), orientation, sheet: sheetId, range } as SheetCommand)

			expect(refused.ok ? "ok" : refused.refusal).toEqual({ reason: "formula", detail: "keptFormula" })
		}

		session.close()
	})

	it("fills from other cells, and from its cell once that holds a value", async () => {
		const { session, sheets } = await open({ body: sheet(single + DATA) })
		const s = sheets[0] ?? 0

		await ok(session, { ...copy(box(2, 2, 2, 2), "down"), sheet: s } as SheetCommand)
		await ok(session, { ...auto(box(1, 2, 1, 2), box(1, 2, 1, 4)), sheet: s } as SheetCommand)
		await ok(session, { type: "cells.set", sheet: s, cells: { rows: Uint32Array.of(0), cols: Uint16Array.of(0), inputs: ["8"] } })
		await ok(session, { ...auto(box(0, 0, 0, 0), box(0, 0, 2, 0)), sheet: s } as SheetCommand)

		expect(formulas(await saved(session))).toEqual([])
		session.close()
	})
})

describe("ODS #NULL! results of formulas the model does not carry", () => {
	const nulled = (formula: string, text: string): string =>
		`<table:table-cell table:formula="${formula}" office:value-type="float" office:value="0" calcext:value-type="error"><text:p>${text}</text:p></table:table-cell>`
	const body = sheet(
		`<table:table-row>${nulled("of:=FORMULA([.C5])", "#NULL!")}<table:table-cell/>${kept("of:=FORMULA([.C6])")}</table:table-row>${DATA}`
	)
	const A1 = { startRow: 0, startCol: 0, endRow: 0, endCol: 0 }

	it("formats the cell of one, wherever it moved, and keeps its formula", async () => {
		const { session, sheets } = await open({ body })
		const s = sheets[0] ?? 0

		await ok(session, { type: "format.apply", sheet: s, ranges: [A1], patch: { bold: true } })
		await ok(session, { type: "axis.insert", sheet: s, axis: "rows", at: 0, count: 1 })
		await ok(session, { type: "format.apply", sheet: s, ranges: [{ ...A1, startRow: 1, endRow: 1 }], patch: { italic: true } })

		expect(formulas(await saved(session))).toEqual(["of:=FORMULA([.C6])", "of:=FORMULA([.C7])"])
		session.close()
	})

	it("formats cells of more of them than it follows, and still refuses the error entered", { timeout: 30_000 }, async () => {
		const formula = "of:=FORMULA([.C5])"
		const block = { ...A1, endRow: 20_099 }
		const { session, sheets } = await open({
			body: sheet(`<table:table-row>${nulled(formula, "Err:523")}<table:table-cell/></table:table-row>`.repeat(20_100))
		})
		const s = sheets[0] ?? 0
		const copied = await session.query("copy", { sheet: s, range: { ...A1, startCol: 1, endCol: 1 }, cut: false })

		if ("refused" in copied) throw new Error("copy refused")

		await ok(session, { type: "format.apply", sheet: s, ranges: [block], patch: { bold: true } })
		await ok(session, { type: "note.set", sheet: s, row: 0, col: 0, text: "hi" })
		await ok(session, {
			type: "clipboard.paste",
			sheet: s,
			at: { row: 1, col: 0 },
			text: copied.text,
			clip: copied.clip,
			special: { paste: "formats", operation: "none", skipBlanks: false, transpose: false }
		})

		const entered = await run(session, {
			type: "cells.set",
			sheet: s,
			cells: { rows: Uint32Array.of(0), cols: Uint16Array.of(1), inputs: ["#NULL!"] }
		})

		expect(entered.ok ? "ok" : entered.refusal).toEqual({ reason: "unsupported", detail: "errorValue" })
		expect(formulas(await saved(session))).toHaveLength(20_100)
		session.close()
	})

	it("refuses #NULL! typed over one with another result, and where there is none", async () => {
		const { session, sheets } = await open({ body })

		for (const [row, col] of [
			[0, 2],
			[0, 1]
		] as const) {
			const result = await run(session, {
				type: "cells.set",
				sheet: sheets[0] ?? 0,
				cells: { rows: Uint32Array.of(row), cols: Uint16Array.of(col), inputs: ["#NULL!"] }
			})

			expect(result.ok ? "ok" : result.refusal).toEqual({ reason: "unsupported", detail: "errorValue" })
		}

		expect(formulas(await saved(session))).toEqual(["of:=FORMULA([.C5])", "of:=FORMULA([.C6])"])
		session.close()
	})
})

describe("ODS sheets deleted with names of their own the model does not carry", () => {
	const names = (...entries: readonly (readonly [string, string])[]): string =>
		`<table:named-expressions>${entries
			.map(([name, text]) =>
				text.startsWith("of:")
					? `<table:named-expression table:name="${name}" table:base-cell-address="$S.$A$1" table:expression="${text}"/>`
					: `<table:named-range table:name="${name}" table:base-cell-address="$S.$A$1" table:cell-range-address="${text}"/>`
			)
			.join("")}</table:named-expressions>`
	const named = (sheetName: string, ...entries: readonly (readonly [string, string])[]): string =>
		table(sheetName, DATA + names(...entries), COLUMNS)
	const FAR = "of:=[&apos;file:///x/y.ods&apos;#$Sheet1.$A$1]"

	for (const [label, text] of [
		["another file", FAR],
		["a dead range", "$T.$A$#REF!:.$B$#REF!"],
		["the sheet itself", "of:=FORMULA([$T.$A$1])"]
	] as const)
		it(`saves once a sheet whose own name reads ${label} is deleted`, async () => {
			const { session, sheets } = await open({
				body: sheet(DATA) + named("T", ["Own", text]) + named("U", ["Own", FAR]) + names(["Far", FAR])
			})
			const [s = 0, t = 1] = sheets

			await ok(session, { type: "sheet.delete", sheet: t })

			const xml = await saved(session)

			expect(xml.match(/table:name="Own"/g)).toHaveLength(1)
			expect(xml.match(/table:name="Far"/g)).toHaveLength(1)

			// What went with the sheet names no cell a cut may leave behind.
			const cut = await session.query("copy", { sheet: s, range: { startRow: 0, startCol: 2, endRow: 0, endCol: 2 }, cut: true })

			if ("refused" in cut) throw new Error("copy refused")

			await ok(session, { type: "clipboard.paste", sheet: s, at: { row: 0, col: 4 }, text: cut.text, clip: cut.clip })
			await saved(session)
			session.close()
		})

	it("keeps comparing the workbook's names once the first sheet is deleted", () => {
		const unheld = (items: UnheldItem[]): OdsUnheld => ({
			items,
			formulas: new Set(),
			rows: new Map(),
			opaque: null,
			pinned: new Map()
		})
		const name = (scope: string): UnheldItem => ({
			kind: "name",
			sheet: "",
			row: -1,
			rows: 0,
			col: -1,
			cols: 0,
			key: `name\u0000${scope}\u0000FAR\u0000expression`,
			text: "of:=['file:///x/y.ods'#$Sheet1.$A$1]"
		})
		const tables = [
			{ id: 0, name: "S" },
			{ id: 1, name: "T" }
		]
		const now = {
			sheets: [{ id: 1, name: "T", model: { rowAxis: SourceAxis.identity(1_048_576), colAxis: SourceAxis.identity(16_384) } }]
		}
		const after = { tables: [{ id: 0, name: "T" }], unheld: unheld([]) }

		expect(unheldDifference(now, { tables, unheld: unheld([name("0")]) }, after)).toBeNull()
		expect(unheldDifference(now, { tables, unheld: unheld([name("")]) }, after)).toMatch(/reads nothing/)
		expect(unheldDifference(now, { tables, unheld: unheld([name("1")]) }, after)).toMatch(/reads nothing/)
	})
})

describe("ODS rows formatted to the grid's last column", () => {
	for (const declared of ["4", "1024"])
		for (const [label, range] of [
			["a whole row", { startRow: 0, startCol: 0, endRow: 0, endCol: 16_383 }],
			["three whole rows", { startRow: 0, startCol: 0, endRow: 2, endCol: 16_383 }],
			["an empty row past the last", { startRow: 4, startCol: 0, endRow: 4, endCol: 16_383 }]
		] as const)
			it(`saves ${label} made bold where the table declares ${declared} columns`, async () => {
				const { session, sheets } = await open({
					body: table(
						"S",
						`<table:table-row>${cell("a")}${cell("b")}${cell("c")}</table:table-row>`,
						`<table:table-column table:number-columns-repeated="${declared}"/>`
					)
				})

				await ok(session, { type: "format.apply", sheet: sheets[0] ?? 0, ranges: [range], patch: { bold: true } })

				const xml = await saved(session)

				// Each cell names the style, to the last column (LibreOffice 7.5 reads no row's default cell style).
				if (label === "a whole row")
					expect(xml).toMatch(/<table:table-cell table:style-name="[^"]+" table:number-columns-repeated="16381"\/>/)
				session.close()
			})
})

describe("The change log of an edit refused and undone", () => {
	it("keeps no mark the edit made first, and every mark made before it", () => {
		const changes = new ChangeLog(() => undefined)

		changes.sheetSection(0, "cols")
		changes.beginJournal()
		changes.sheetSection(0, "cols")
		changes.sheetSection(0, "conditionalFormatting")
		changes.workbookSection("definedNames")

		expect([...(changes.endJournal() ?? [])].map(mark => mark.split("\u0000").join(" "))).toEqual([
			"s 0 cols",
			"s 0 conditionalFormatting",
			"w definedNames"
		])

		// The undo marks them again; then what the edit marked first is taken back.
		changes.sheetSection(0, "conditionalFormatting")
		changes.forgetJournal()

		expect([...(changes.sheets.get(0)?.sections.keys() ?? [])]).toEqual(["cols"])
		expect(changes.workbookSections.size).toBe(0)
	})
})

describe("ODS ranges outside the cells", () => {
	const ranges = (after: string) => ({ body: sheet(`<table:table-row>${cell("x")}</table:table-row>${DATA}`) + after })

	it("moves a database range, a label range and a DataPilot table with a column inserted", async () => {
		const { session, sheets } = await open(
			ranges(
				'<table:database-ranges><table:database-range table:name="Data1" table:target-range-address="S.C1:S.C6"/></table:database-ranges>' +
					'<table:data-pilot-tables><table:data-pilot-table table:name="P" table:target-range-address="S.E1:S.F3"><table:source-cell-range table:cell-range-address="S.C1:S.C6"/><table:data-pilot-field table:source-field-name="x" table:orientation="row"/></table:data-pilot-table></table:data-pilot-tables>' +
					'<table:label-ranges><table:label-range table:label-cell-range-address="S.C1:S.C1" table:data-cell-range-address="S.C2:S.C6" table:orientation="column"/></table:label-ranges>'
			)
		)

		await ok(session, { type: "axis.insert", sheet: sheets[0] ?? 0, axis: "cols", at: 0, count: 1 })

		const xml = await saved(session)

		expect(xml).toContain('table:target-range-address="S.D1:S.D6"')
		expect(xml).toContain('table:target-range-address="S.F1:S.G3"')
		expect(xml).toContain('table:cell-range-address="S.D1:S.D6"')
		expect(xml).toContain('table:label-cell-range-address="S.D1:S.D1" table:data-cell-range-address="S.D2:S.D6"')
		session.close()
	})

	it("moves a database range and the columns its sort names, one with a filter only whole", async () => {
		const sorted =
			'<table:database-ranges><table:database-range table:name="Sorted" table:target-range-address="S.A1:S.C6"><table:sort><table:sort-by table:field-number="2"/></table:sort></table:database-range></table:database-ranges>'
		const { session, sheets } = await open(ranges(sorted))
		const s = sheets[0] ?? 0

		await ok(session, { type: "axis.insert", sheet: s, axis: "cols", at: 1, count: 1 })
		await ok(session, { type: "axis.insert", sheet: s, axis: "rows", at: 0, count: 1 })

		const xml = await saved(session)

		expect(xml).toContain('table:target-range-address="S.A2:S.D7"')
		expect(xml).toContain('<table:sort-by table:field-number="3"/>')
		session.close()

		const filter =
			'<table:filter><table:filter-condition table:field-number="2" table:operator="=" table:value="x"/></table:filter><table:sort>'
		const filtered = await open(ranges(sorted.replace("<table:sort>", filter)))
		const on = filtered.sheets[0] ?? 0
		const inside = await run(filtered.session, { type: "axis.insert", sheet: on, axis: "cols", at: 1, count: 1 })

		expect(inside.ok ? "ok" : inside.refusal).toEqual({ reason: "unsupported", detail: "keptReferences" })
		await ok(filtered.session, { type: "axis.insert", sheet: on, axis: "rows", at: 0, count: 1 })
		expect(await saved(filtered.session)).toContain('table:target-range-address="S.A2:S.C7"')
		filtered.session.close()
	})

	it("moves a named expression the engine does not take, refusing one relative to where it is used", async () => {
		const names = (expression: string): string =>
			`<table:named-expressions><table:named-expression table:name="Odd" table:expression="${expression}" table:base-cell-address="$S.$A$1"/></table:named-expressions>`
		const absolute = await open(ranges(names("of:=FORMULA([$S.$C$5])")))

		await ok(absolute.session, { type: "axis.insert", sheet: absolute.sheets[0] ?? 0, axis: "rows", at: 0, count: 1 })

		expect(await saved(absolute.session)).toContain('table:expression="of:=FORMULA([$S.$C$6])"')
		absolute.session.close()

		const relative = await open(ranges(names("of:=FORMULA([.C5])")))
		const result = await run(relative.session, { type: "axis.insert", sheet: relative.sheets[0] ?? 0, axis: "rows", at: 0, count: 1 })

		expect(result.ok ? "ok" : result.refusal).toEqual({ reason: "unsupported", detail: "keptReferences" })
		relative.session.close()
	})
})

describe("ODS addresses kept as written", () => {
	it("refuses moving rows, renaming or copying a sheet where tracked changes name cells by position", async () => {
		const { session, sheets } = await open({ body: '<table:tracked-changes table:track-changes="false"/>' + sheet(DATA) })
		const s = sheets[0] ?? 0

		for (const command of [
			{ type: "axis.insert", sheet: s, axis: "rows", at: 0, count: 1 },
			{ type: "sheet.rename", sheet: s, name: "Other" },
			// Which table what is not followed sits in is not known: a copy written from the model would drop it.
			{ type: "sheet.duplicate", sheet: s }
		] as const) {
			const result = await run(session, command)

			expect(result.ok ? "ok" : result.refusal).toEqual({ reason: "unsupported", detail: "trackedChanges" })
		}

		await ok(session, { type: "cells.set", sheet: s, cells: { rows: Uint32Array.of(0), cols: Uint16Array.of(0), inputs: ["x"] } })
		session.close()
	})

	it("refuses moving the columns of a sheet with detective marks, and only its", async () => {
		const marked =
			'<table:table-row><table:table-cell office:value-type="float" office:value="1"><text:p>1</text:p><table:detective><table:highlighted-range table:cell-range-address="S.C1:S.C5" table:direction="from-another-table"/></table:detective></table:table-cell></table:table-row>'
		const { session, sheets } = await open({ body: sheet(marked + DATA) + sheet(DATA, "T") })
		const result = await run(session, { type: "axis.insert", sheet: sheets[0] ?? 0, axis: "cols", at: 0, count: 1 })

		expect(result.ok ? "ok" : result.refusal).toEqual({ reason: "unsupported", detail: "detective" })

		await ok(session, { type: "axis.insert", sheet: sheets[1] ?? 1, axis: "cols", at: 0, count: 1 })
		session.close()
	})
})

describe("ODS shapes anchored to a cell range", () => {
	const frame =
		'<draw:frame draw:name="Image 1" table:end-cell-address="S.D4" table:end-x="0.5cm" table:end-y="0.5cm" svg:width="5cm" svg:height="3cm" svg:x="0cm" svg:y="0cm"><draw:image xlink:href="Pictures/a.png" xlink:type="simple"><text:p/></draw:image></draw:frame>'
	const PNG = Uint8Array.from(
		atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=="),
		c => c.charCodeAt(0)
	)
	const parts = {
		body: sheet(
			`<table:table-row>${cell("a")}<table:table-cell office:value-type="string">${frame}<text:p>b</text:p></table:table-cell>${cell("c")}</table:table-row><table:table-row>${cell("1")}${cell("2")}</table:table-row>`
		),
		extra: [{ name: "Pictures/a.png", data: PNG }]
	}
	const end = (xml: string): string => /table:end-cell-address="([^"]*)"/.exec(xml)?.[1] ?? ""

	// LibreOffice 7.5 over UNO: its end cell moves with an insert before the shape or inside it (the shape
	// stretching), and a delete inside it; a delete of the end cell's own column or row resizes it otherwise.
	for (const [label, command, address] of [
		["a column inserted before it", { type: "axis.insert", axis: "cols", at: 0, count: 1 }, "S.E4"],
		["a column inserted inside it", { type: "axis.insert", axis: "cols", at: 2, count: 1 }, "S.E4"],
		["a column deleted inside it", { type: "axis.delete", axis: "cols", at: 2, count: 1 }, "S.C4"],
		["a row inserted inside it", { type: "axis.insert", axis: "rows", at: 1, count: 2 }, "S.D6"]
	] as const)
		it(`moves its end cell with ${label}`, async () => {
			const { session, sheets } = await open(parts)

			await ok(session, { ...command, sheet: sheets[0] ?? 0 } as SheetCommand)

			expect(end(await saved(session))).toBe(address)
			session.close()
		})

	it("refuses deleting its end cell's column", async () => {
		const { session, sheets } = await open(parts)
		const result = await run(session, { type: "axis.delete", sheet: sheets[0] ?? 0, axis: "cols", at: 3, count: 1 })

		expect(result.ok ? "ok" : result.refusal).toEqual({ reason: "unsupported", detail: "keptReferences" })
		session.close()
	})
})

describe("ODS structure edits over hostile and tall sheets", () => {
	it("saves a column insert past a cell repeated 10^15 times at once", { timeout: 20_000 }, async () => {
		const { session, sheets } = await open({
			body: sheet(
				`<table:table-row>${cell("1")}<table:table-cell table:number-columns-repeated="1000000000000000"/></table:table-row><table:table-row>${cell("2")}</table:table-row>`
			)
		})

		await ok(session, { type: "axis.insert", sheet: sheets[0] ?? 0, axis: "cols", at: 0, count: 1 })

		const started = cpuMs()
		const xml = await saved(session)

		expect(cpuMs() - started).toBeLessThan(budget(5_000))
		expect(xml).toContain('<table:table-cell table:number-columns-repeated="16382"/>')
		session.close()
	})

	it("saves a row and a column insert past a row repeated 10^15 times at once", { timeout: 20_000 }, async () => {
		const { session, sheets } = await open({
			body: sheet(
				`<table:table-row>${cell("1")}</table:table-row><table:table-row table:number-rows-repeated="1000000000000000"><table:table-cell table:number-columns-repeated="1000000000000000"/></table:table-row>`
			)
		})

		await ok(session, { type: "axis.insert", sheet: sheets[0] ?? 0, axis: "rows", at: 0, count: 1 })
		await ok(session, { type: "axis.insert", sheet: sheets[0] ?? 0, axis: "cols", at: 0, count: 1 })

		const started = cpuMs()
		const xml = await saved(session)

		expect(cpuMs() - started).toBeLessThan(budget(5_000))
		expect(xml).toContain('<table:table-cell office:value-type="float" office:value="1"><text:p>1</text:p></table:table-cell>')
		session.close()
	})

	it("saves a column insert beside a merge a million rows tall without walking it per row element", { timeout: 60_000 }, async () => {
		let rows = `<table:table-row>${cell("0")}<table:table-cell table:number-rows-spanned="1000000" office:value-type="string"><text:p>m</text:p></table:table-cell></table:table-row>`

		for (let k = 1; k < 3000; k++) rows += `<table:table-row>${cell(String(k))}<table:covered-table-cell/></table:table-row>`

		const { session, sheets } = await open({ body: sheet(rows) })

		await ok(session, { type: "axis.insert", sheet: sheets[0] ?? 0, axis: "cols", at: 0, count: 1 })

		const started = cpuMs()

		await saved(session)

		// Walking the merge's million rows for each of the 3,000 row elements took 13 s.
		expect(cpuMs() - started).toBeLessThan(budget(6_000))
		session.close()
	})
})

describe("The proof of what the model does not carry", () => {
	const item = (text: string, col = 0): UnheldItem => ({ kind: "formula", sheet: "S", row: 0, rows: 1, col, cols: 1, key: "", text })
	const unheld = (items: UnheldItem[]): OdsUnheld => ({
		items,
		formulas: new Set(items.map(entry => entry.text)),
		rows: new Map([["S", new Set([0])]]),
		opaque: null,
		pinned: new Map()
	})
	const moved = {
		sheets: [
			{
				id: 0,
				name: "S",
				model: {
					rowAxis: SourceAxis.identity(1_048_576),
					colAxis: SourceAxis.identity(16_384).shifted({ type: "insert", axis: "cols", at: 0, count: 1 }, "cols", 16_384)
				}
			}
		]
	}
	const tables = [{ id: 0, name: "S" }]

	it("refuses a formula lost from a cell still holding its result", () => {
		const before = { tables, unheld: unheld([{ ...item("of:=FORMULA([.C5])"), cached: '[1,0.15625,""]' }]) }
		const holding = (): string => '[1,0.15625,""]'

		expect(unheldDifference(moved, before, { tables, unheld: unheld([item("of:=FORMULA([.D5])", 1)]) }, holding)).toBeNull()
		expect(unheldDifference(moved, before, { tables, unheld: unheld([]) }, holding)).toBe(
			"S B1: its formula of:=FORMULA([.C5]) is not read back"
		)
		// Overwritten: the formula goes with its result.
		expect(unheldDifference(moved, before, { tables, unheld: unheld([]) }, () => '[1,5,""]')).toBeNull()
	})

	it("refuses a formula read back with the address it had before the column insert", () => {
		const before = { tables, unheld: unheld([item("of:=FORMULA([.C5])")]) }

		expect(unheldDifference(moved, before, { tables, unheld: unheld([item("of:=FORMULA([.D5])", 1)]) })).toBeNull()
		expect(unheldDifference(moved, before, { tables, unheld: unheld([item("of:=FORMULA([.C5])", 1)]) })).toBe(
			"S B1: formula reads of:=FORMULA([.C5])"
		)
	})
})
