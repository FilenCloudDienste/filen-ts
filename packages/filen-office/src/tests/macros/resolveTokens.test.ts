import { describe, expect, it, vi } from "vitest"
import { MACRO_PARSE_LIMITS } from "../../core/macros/limits"
import { compileModules } from "./vmHarness"

// A project-wide token cap low enough to reach with a few small modules.
vi.mock("../../core/macros/limits", async importOriginal => {
	const limits = await importOriginal<typeof import("../../core/macros/limits")>()

	return { ...limits, MACRO_PARSE_LIMITS: Object.freeze({ ...limits.MACRO_PARSE_LIMITS, tokensPerProject: 1000 }) }
})

function errors(sources: readonly string[]): (string | undefined)[] {
	return compileModules(sources.map((source, i) => ({ name: `Module${i + 1}`, source }))).modules.map(m => m.error?.message)
}

// 4 tokens a line.
const body = (statements: number): string => `Sub A()\n${"x = 1\n".repeat(statements)}End Sub`
// Does not parse with its directives, so only its active lines are read.
const partial = "#If 0 Then\n)\n#End If\n"

describe("the token budget of a project", () => {
	it("counts the modules together", () => {
		expect(errors([body(200)])).toEqual([undefined])
		expect(errors([body(100), body(100), body(100)])).toEqual([undefined, undefined, "Module too large"])
	})

	it("counts a module read by its active lines", () => {
		const module = partial + body(100)

		expect(errors([module, module])).toEqual([undefined, undefined])
		expect(errors([module, module, module, "Sub B()\nEnd Sub"])).toEqual([undefined, undefined, "Module too large", "Module too large"])
	})

	it("counts the Declares of skipped lines and refuses a module whose skipped lines were not all read", () => {
		const skipped = (count: number): string => `#If 0 Then\n)\n${"x: Declare\n".repeat(count)}Declare Sub B Lib "c"\n#End If\n`

		expect(errors([skipped(100)])).toEqual(["Declare statements are not supported in Filen (B)"])
		expect(errors([skipped(MACRO_PARSE_LIMITS.tokensPerProject)])).toEqual(["Module too large"])
	})
})
