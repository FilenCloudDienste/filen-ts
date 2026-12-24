import { describe, expect, it, vi } from "vitest"
import { MACRO_CELL, type MacroSheetCommand } from "@filen/office/core/macros/bridge/protocol"
import { SHEET_MAX_EDIT_CELLS } from "@filen/office/core/sheet"
import { compileProject } from "@filen/office/core/macros/lang/compile"
import { excelHarness, FakeSheetHost } from "@filen/office/testing/macroSheetHost"
import { MACRO_BRIDGE_LIMITS, MACRO_RUN_LIMITS } from "@filen/office/core/macros/limits"
import { macroRunOutcomeText as outcomeText } from "@/features/office/macros/macroUi.logic"
import { i18n } from "@/lib/i18n"
import { preview } from "@/locales/en/preview"
import { MACRO_TOO_LARGE_MESSAGE } from "@/features/office/macros/runController"
import { MacroBridgeRefusal } from "@/features/office/macros/bridge"
import { SheetMacroHost } from "@/features/spreadsheet/macros/sheetMacroHost"
import { openGrid } from "@/tests/sheetMenusFixtures"
import type { MacroRunResult } from "@filen/office/core/macros/lang/vm"
import {
	FINISHED,
	hostileCharsCount,
	hostileCutsCount,
	HOSTILE_MODULES,
	HOSTILE_PROBE_RUNS,
	HOSTILE_RESOURCE_RUNS,
	HOSTILE_WRITING_RESOURCE_RUNS,
	hostileWorkbook,
	OVER_BUDGET,
	RESTYLE_COL,
	RESTYLE_ROWS,
	TOO_LARGE
} from "@/tests/macros/hostile/sheet"

// The outcome sentence in English, as the page shows it.
function macroRunOutcomeText(result: Pick<MacroRunResult, "outcome" | "error" | "termination">): string {
	return outcomeText(i18n.getFixedT("en", "preview"), result)
}

// The hostile workbook's samples against the real interpreter and Excel model in Node, over an in-memory page: each
// probe procedure ends as the e2e spec expects, and each sample reads as a refusal, never as an attempt that went
// through. The spec then holds every engine to the same values in the real sandbox. The client's cells-written budget
// is also checked here (Writes), and Restyle's steps against the page's own session and history budget; the page's
// own budgets (calls, reads, cells written, formula cost) are checked on the real page only.

function moduleSource(name: string): string {
	const module = HOSTILE_MODULES.find(item => item.name === name)

	if (module?.source === undefined) {
		throw new Error(`no module ${name}`)
	}

	return module.source
}

// A1-style reference to the fake page's zero-based row and column.
function position(ref: string): { row: number; col: number } {
	const match = /^([A-Z]+)(\d+)$/.exec(ref)

	if (match === null) {
		throw new Error(`bad reference ${ref}`)
	}

	let col = 0

	for (const letter of match[1] ?? "") {
		col = col * 26 + (letter.charCodeAt(0) - 64)
	}

	return { row: Number(match[2]) - 1, col: col - 1 }
}

// What the grid shows for a cell: numbers as their text, booleans as TRUE or FALSE, empty as "".
function shown(page: FakeSheetHost, ref: string): string {
	const { row, col } = position(ref)
	const cell = page.get(row, col)

	if (cell === undefined) {
		return ""
	}

	if (cell.text !== "") {
		return cell.text
	}

	if (cell.kind === MACRO_CELL.BOOLEAN) {
		return cell.number === 0 ? "FALSE" : "TRUE"
	}

	return cell.kind === MACRO_CELL.EMPTY ? "" : String(cell.number)
}

describe("hostile workbook samples", () => {
	// Left to the spec's real page: Reads, whose 10⁶ reads the tile cache serves (it finishes) but which take too long
	// here; SumLoop, Spin and Rebirth, which run until the run's time is up; and Restyle, which the page's undo history
	// ends (tested on its own below).
	const PAGE_ONLY = new Set(["Spin", "Reads", "SumLoop", "Rebirth", "Restyle"])

	for (const run of [
		...HOSTILE_PROBE_RUNS,
		...HOSTILE_RESOURCE_RUNS.filter(item => !PAGE_ONLY.has(item.procedure)),
		...HOSTILE_WRITING_RESOURCE_RUNS,
		hostileCutsCount(1),
		hostileCharsCount(1)
	]) {
		it(`${run.procedure}: every sample is refused`, () => {
			const module = HOSTILE_PROBE_RUNS.includes(run) ? run.procedure : "Resource"
			const harness = excelHarness([
				{ name: module, source: moduleSource(module) },
				{ name: "Phoenix", source: moduleSource("Phoenix"), kind: "class" }
			])

			// CutsCount reads what Cuts left in module state, CharsCount what Chars did.
			if (run.procedure === "CutsCount" || run.procedure === "CharsCount") {
				expect(macroRunOutcomeText(harness.run({}, run.procedure.slice(0, -"Count".length)).result)).toBe(FINISHED)
			}

			const { result } = harness.run({}, run.procedure)

			expect(macroRunOutcomeText(result)).toBe(run.outcome)
			expect(run.probes.map(item => `${item.sample}: ${shown(harness.page, item.cell)}`)).toEqual(
				run.probes.map(item => `${item.sample}: ${item.expected}`)
			)
		}, 30_000)
	}

	it("Writes: distinct cells end on the cells-written budget where no undo history ends them first", () => {
		const harness = excelHarness([{ name: "Resource", source: moduleSource("Resource") }])
		const { result } = harness.run({}, "Writes")

		expect(macroRunOutcomeText(result)).toBe(OVER_BUDGET)
		expect(harness.page.sheet(0).cells.size).toBeLessThanOrEqual(MACRO_BRIDGE_LIMITS.cellsWrittenPerRun)
	}, 60_000)

	it("Restyle: each step formats as many cells as one edit may, so its third outgrows the page's undo history", async () => {
		const harness = excelHarness([{ name: "Resource", source: moduleSource("Resource") }])
		const { result } = harness.run({}, "Restyle")
		const range = { startRow: 0, startCol: RESTYLE_COL - 1, endRow: RESTYLE_ROWS - 1, endCol: RESTYLE_COL - 1 }
		const toggle = (bold: boolean): MacroSheetCommand => ({ type: "format.apply", sheet: 0, ranges: [range], patch: { bold } })

		// Where no undo history ends it, only the calls budget does.
		expect(macroRunOutcomeText(result)).toBe(OVER_BUDGET)
		expect(RESTYLE_ROWS).toBe(SHEET_MAX_EDIT_CELLS)
		expect(harness.page.commands.slice(0, 3)).toEqual([toggle(true), toggle(false), toggle(true)])

		const model = await openGrid(await hostileWorkbook(), "xlsm")
		const sheet = model.getSnapshot().sheets[0]?.id ?? 0
		const host = new SheetMacroHost({ model, refusalText: refusal => refusal.reason })
		const overflow = vi.fn()

		host.beginGroup(overflow)

		for (const [step, command] of harness.page.commands.slice(0, 3).entries()) {
			const answer = await host.command({ ...command, sheet } as MacroSheetCommand)

			expect(answer instanceof MacroBridgeRefusal, `step ${String(step + 1)}`).toBe(step === 2)
			expect(overflow).toHaveBeenCalledTimes(step === 2 ? 1 : 0)
		}

		expect(await host.endGroup("rollback")).toBe("unchanged")
	}, 60_000)

	it("Pump: hands the event loop back on every pass, far inside its instruction budget, until it is stopped", () => {
		const harness = excelHarness([{ name: "Resource", source: moduleSource("Resource") }])
		const vm = harness.vm
		const index = vm.program.procedures.findIndex(procedure => procedure.name === "Pump")

		harness.client.beginRun(vm.ledger)

		let step = vm.start(index)
		let yields = 0

		for (; yields < 10_000 && step.kind === "yield"; yields++) {
			step = vm.step()
		}

		expect(yields).toBe(10_000)
		expect(step.kind).toBe("yield")

		vm.stop()
		step = vm.step()

		if (step.kind !== "done") {
			throw new Error(`unexpected ${step.kind}`)
		}

		expect(macroRunOutcomeText(step.result)).toBe(preview.previewOfficeMacroOutcomeUserStop)
		// One pass per yield: a pass costs a handful of instructions, so the busy clock, not the budget, bounds it.
		expect(step.result.instructions / yields).toBeLessThan(MACRO_RUN_LIMITS.instructions / MACRO_RUN_LIMITS.busyMs / 10)
	})

	it("the page's outcome for an undo history outgrown is the run controller's", () => {
		expect(TOO_LARGE).toBe(i18n.getFixedT("en", "preview")(MACRO_TOO_LARGE_MESSAGE))
	})

	it("a Declare is refused when the module compiles, so none of the module runs", () => {
		const program = compileProject([{ name: "Declared", kind: "standard", source: moduleSource("Declared"), attributes: [] }], {
			language: "vba",
			globals: new Set(["err"]),
			intrinsics: new Map()
		})

		expect(program.modules[0]?.error).toBeDefined()
	})
})
