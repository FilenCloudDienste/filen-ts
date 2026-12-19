import { MACRO_ARRAY_BUILTINS } from "../../core/macros/lang/builtins/arrays"
import { MACRO_CONVERT_BUILTINS } from "../../core/macros/lang/builtins/convert"
import { createMacroDateBuiltins, type MacroClockOptions } from "../../core/macros/lang/builtins/dates"
import { createMacroMathBuiltins } from "../../core/macros/lang/builtins/math"
import { MACRO_STRING_BUILTINS } from "../../core/macros/lang/builtins/strings"
import type { MacroNative, MacroRunResult, MacroVmOptions } from "../../core/macros/lang/vm"
import { makeVm, output, runProc, type VmModule } from "./vmHarness"

// Test helpers for the built-in functions: every built-in file in one map, over a fixed clock.

// 2020-03-15 13:45:30.123 UTC, a Sunday.
export const FIXED_MS = Date.UTC(2020, 2, 15, 13, 45, 30, 123)

export const FIXED_CLOCK: MacroClockOptions = { clock: () => FIXED_MS, utcOffsetMinutes: () => 0 }

export function allBuiltins(clock: MacroClockOptions = FIXED_CLOCK): Map<string, MacroNative> {
	return new Map<string, MacroNative>([
		...MACRO_CONVERT_BUILTINS,
		...MACRO_STRING_BUILTINS,
		...MACRO_ARRAY_BUILTINS,
		...createMacroDateBuiltins(clock),
		...createMacroMathBuiltins(clock)
	])
}

export const main = (body: string): string => `Sub Main()\n${body}\nEnd Sub`

// The Debug.Print lines of Main with body.
export function printed(body: string, options: MacroVmOptions = {}, modules: readonly VmModule[] = []): string[] {
	const source = modules.length === 0 ? main(body) : [{ name: "Module1", source: main(body) }, ...modules]
	const text = output(source, { natives: allBuiltins(), ...options })

	return text.split("\n").slice(0, -1)
}

// The first Debug.Print line.
export function first(expression: string, options: MacroVmOptions = {}): string {
	return printed(`Debug.Print ${expression}`, options)[0] ?? ""
}

// Err.Number after the statement, under On Error Resume Next (0 when it succeeded).
export function errorOf(statement: string, options: MacroVmOptions = {}): number {
	return Number(printed(`On Error Resume Next\n${statement}\nDebug.Print Err.Number`, options)[0])
}

export function run(body: string, options: MacroVmOptions = {}): MacroRunResult {
	return runProc(makeVm(main(body), { natives: allBuiltins(), ...options }))
}
