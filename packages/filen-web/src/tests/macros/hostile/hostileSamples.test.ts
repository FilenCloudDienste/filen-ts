import { describe, expect, it } from "vitest"
import { MACRO_CELL } from "@filen/office/core/macros/bridge/protocol"
import { compileProject } from "@filen/office/core/macros/lang/compile"
import { excelHarness, FakeSheetHost } from "@filen/office/testing/macroSheetHost"
import { MACRO_BRIDGE_LIMITS } from "@filen/office/core/macros/limits"
import { macroRunOutcomeText as outcomeText } from "@/features/office/macros/macroUi.logic"
import { i18n } from "@/lib/i18n"
import { MACRO_TOO_LARGE_MESSAGE } from "@/features/office/macros/runController"
import type { MacroRunResult } from "@filen/office/core/macros/lang/vm"
import {
	FINISHED,
	hostileCutsCount,
	HOSTILE_MODULES,
	HOSTILE_PROBE_RUNS,
	HOSTILE_RESOURCE_RUNS,
	HOSTILE_WRITING_RESOURCE_RUNS,
	OVER_BUDGET,
	TOO_LARGE
} from "@/tests/macros/hostile/sheet"

// The outcome sentence in English, as the page shows it.
function macroRunOutcomeText(result: Pick<MacroRunResult, "outcome" | "error" | "termination">): string {
	return outcomeText(i18n.getFixedT("en", "preview"), result)
}

// The hostile workbook's samples against the real interpreter and Excel model in Node, over an in-memory page: each
// probe procedure ends as the e2e spec expects, and each sample reads as a refusal, never as an attempt that went
// through. The spec then holds every engine to the same values in the real sandbox. The client's cells-written budget
// is also checked here (Writes), since on the real page the undo history's budget ends that run first; the page's own
// budgets (calls, reads, cells written, formula cost) are checked on the real page only.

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
	// here; SumLoop, Spin and Rebirth, which run until the run's time is up; and Writes, which the page's undo history
	// ends (tested on its own below).
	const PAGE_ONLY = new Set(["Spin", "Reads", "SumLoop", "Rebirth", "Writes"])

	for (const run of [
		...HOSTILE_PROBE_RUNS,
		...HOSTILE_RESOURCE_RUNS.filter(item => !PAGE_ONLY.has(item.procedure)),
		...HOSTILE_WRITING_RESOURCE_RUNS,
		hostileCutsCount(1)
	]) {
		it(`${run.procedure}: every sample is refused`, () => {
			const module = HOSTILE_PROBE_RUNS.includes(run) ? run.procedure : "Resource"
			const harness = excelHarness([
				{ name: module, source: moduleSource(module) },
				{ name: "Phoenix", source: moduleSource("Phoenix"), kind: "class" }
			])

			// CutsCount reads what Cuts left in module state.
			if (run.procedure === "CutsCount") {
				expect(macroRunOutcomeText(harness.run({}, "Cuts").result)).toBe(FINISHED)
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
