import { describe, expect, it } from "vitest"
import { createMacroObjectBuiltins } from "../../../core/macros/lang/builtins/objects"
import { MACRO_LIBRARY_CLASSES } from "../../../core/macros/lang/classes"
import { compileProject } from "../../../core/macros/lang/compile"
import { type MacroNative, MacroVm, type MacroVmOptions } from "../../../core/macros/lang/vm"
import { MACRO_EXCEL_INTRINSICS } from "../../../core/macros/model/constants"
import { splitAttributes } from "../../../core/macros/ovba/modules"
import type { MacroModuleKind } from "../../../core/macros/types"
import { allBuiltins } from "../builtinsHarness"
import { runProc } from "../vmHarness"
import {
	expressionProgram,
	expressionResult,
	loadAreas,
	loadDeviations,
	officeResult,
	type Program,
	type ProgramResult,
	programLines
} from "./suite"

// The VBA conformance suite: runs every snippet of the area files in Filen and
// compares the result with Office's, or with the pinned deviation. suite.ts describes the files and the harness; the
// expected values are authored from documented VBA behaviour, not yet recorded in Office (record.ts records them).

// 2020-03-15 13:45:30.123 UTC (a Sunday), in a UTC zone, for the snippets that read the clock.
const CLOCK = { clock: () => Date.UTC(2020, 2, 15, 13, 45, 30, 123), utcOffsetMinutes: () => 0 }

const AREAS = loadAreas()
const AREA_NAMES = [...AREAS.keys()]
const DEVIATIONS = loadDeviations()

const deviationKey = (area: string, snippet: string): string => `${area}\u0000${snippet}`

const DEVIATION_BY_KEY = new Map(DEVIATIONS.map(d => [deviationKey(d.area, d.snippet), d]))

// Running snippets.

// The built-ins, made per VM: Rnd's seed lives in them.
function natives(): Map<string, MacroNative> {
	return new Map<string, MacroNative>([...allBuiltins(CLOCK), ...createMacroObjectBuiltins(MACRO_LIBRARY_CLASSES)])
}

const GLOBALS: ReadonlySet<string> = new Set(["err", "doevents", ...natives().keys()])

interface SourceModule {
	readonly name: string
	readonly kind: MacroModuleKind
	readonly source: string
}

// A fresh VM over the modules (so Rnd's seed and module state start anew), or undefined when one does not compile.
function vmOf(modules: readonly SourceModule[]): MacroVm | undefined {
	const program = compileProject(
		// Attribute lines are split off as the project reader does for real modules.
		modules.map(m => ({ name: m.name, kind: m.kind, ...splitAttributes(m.source) })),
		{ language: "vba", globals: GLOBALS, intrinsics: MACRO_EXCEL_INTRINSICS }
	)

	if (program.modules.some(m => m.error !== undefined)) {
		return undefined
	}

	const options: MacroVmOptions = { natives: natives(), classes: MACRO_LIBRARY_CLASSES, clock: CLOCK.clock }

	return new MacroVm(program, options)
}

function evaluate(expression: string): string {
	const vm = vmOf([{ name: "Module1", kind: "standard", source: expressionProgram(expression) }])

	if (vm === undefined) {
		return "!compile"
	}

	const result = runProc(vm)

	if (result.outcome !== "done") {
		return `!${result.outcome} ${result.error?.number ?? result.termination ?? ""}`
	}

	return expressionResult(result.output)
}

function execute(program: Program): ProgramResult {
	const main = program.module === undefined ? ["Sub Main()", ...(program.source ?? []), "End Sub"] : program.module
	const vm = vmOf([
		{ name: "Module1", kind: "standard", source: main.join("\n") },
		...(program.modules ?? []).map(m => ({ name: m.name, kind: m.kind, source: m.source.join("\n") }))
	])

	if (vm === undefined) {
		return { output: ["!compile"] }
	}

	const result = runProc(vm, "Main")
	const output = programLines(result.output)

	if (result.outcome === "done" || result.outcome === "end") {
		return { output }
	}

	if (result.outcome === "error" && result.error !== undefined) {
		return { output, error: result.error.number }
	}

	return { output: [...output, `!${result.outcome} ${result.termination ?? ""}`] }
}

// What Filen should give for a snippet: Office's result, or the deviation's.
function wanted(area: string, snippet: string, office: string | ProgramResult): string | ProgramResult {
	return DEVIATION_BY_KEY.get(deviationKey(area, snippet))?.filen ?? office
}

describe("macro conformance: suite files", () => {
	it("has at least 10 areas and 1500 snippets", () => {
		let total = 0

		for (const area of AREAS.values()) {
			total += area.expressions.length + area.programs.length
		}

		expect(AREA_NAMES.length).toBeGreaterThanOrEqual(10)
		expect(total).toBeGreaterThanOrEqual(1500)
	})

	it("names every snippet once per area", () => {
		for (const [name, area] of AREAS) {
			const keys = [...area.expressions.map(([expression]) => expression), ...area.programs.map(p => p.id)]

			expect(new Set(keys).size, name).toBe(keys.length)
		}
	})

	it("lists each deviation once, for a snippet that exists, with a result that differs from Office's", () => {
		expect(DEVIATION_BY_KEY.size).toBe(DEVIATIONS.length)

		for (const deviation of DEVIATIONS) {
			const area = AREAS.get(deviation.area)
			const expression = area?.expressions.find(([e]) => e === deviation.snippet)
			const program = area?.programs.find(p => p.id === deviation.snippet)
			const office = expression?.[1] ?? (program === undefined ? undefined : officeResult(program))

			expect(office, `${deviation.area}: ${deviation.snippet}`).toBeDefined()
			expect(deviation.filen, `${deviation.area}: ${deviation.snippet}`).not.toEqual(office)
		}
	})

	it("notes uncertain values only for snippets that exist", () => {
		for (const [name, area] of AREAS) {
			const keys = new Set([...area.expressions.map(([expression]) => expression), ...area.programs.map(p => p.id)])

			for (const note of area.verifyFirst) {
				expect(keys.has(note.snippet), `${name}: ${note.snippet}`).toBe(true)
			}
		}
	})

	it("documents the known deviations", () => {
		const reasons = DEVIATIONS.map(d => d.reason.toLowerCase()).join("\n")

		for (const topic of ["longlong", "decimal", "format", "regexp", "security refusal"]) {
			expect(reasons, topic).toContain(topic)
		}
	})
})

describe.each(AREA_NAMES)("macro conformance: %s", name => {
	const area = AREAS.get(name)

	if (area === undefined) {
		throw new Error(name)
	}

	it.runIf(area.expressions.length > 0)("evaluates every expression as Office does", () => {
		const mismatches: string[] = []

		for (const [expression, office] of area.expressions) {
			const actual = evaluate(expression)
			const expected = wanted(name, expression, office)

			if (actual !== expected) {
				mismatches.push(`${expression}  =>  ${actual}  (expected ${JSON.stringify(expected)})`)
			}
		}

		expect(mismatches).toEqual([])
	})

	it.runIf(area.programs.length > 0)("runs every program as Office does", () => {
		const mismatches: string[] = []

		for (const program of area.programs) {
			const actual = execute(program)
			const expected = wanted(name, program.id, officeResult(program))

			if (JSON.stringify(actual) !== JSON.stringify(expected)) {
				mismatches.push(`${program.id}  =>  ${JSON.stringify(actual)}  (expected ${JSON.stringify(expected)})`)
			}
		}

		expect(mismatches).toEqual([])
	})
})
