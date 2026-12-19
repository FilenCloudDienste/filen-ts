import { readdirSync, readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import type { MacroModuleKind } from "../../../core/macros/types"

// The conformance suite's files and harness, shared by the test that runs the
// snippets in Filen (conformance.test.ts) and the tool that records them in Office (record.ts).
//
// Each `<area>.json` next to this file holds snippets and the result Office gives for them:
//
// - `expressions`: `[expression, expected]` pairs. `expressionProgram` assigns the expression to a Variant and prints
//   its TypeName and its value; `expressionResult` turns that output into `TypeName|value`, where value is the printed
//   text exactly for a String and without the number sign spaces otherwise. A runtime error gives `#number`, a compile
//   error `!compile`.
// - `programs`: `{ id, source | module, modules?, output, error? }`. `source` is the body of `Sub Main`, `module` a
//   whole module that declares Main; `output` is every Debug.Print line, exactly (a last line printed without a line
//   end included); `error` the number of an unhandled error that ends the run (absent: the run ends normally).
// - `verifyFirst`: `{ snippet, why }` notes on the expected values that are least certain, to check first.
//
// The expected values are authored from documented VBA behaviour (the RegExp ones computed with an independent regex
// engine), not yet recorded in Office. Recording them is the manual step outside CI: `record.ts` writes the modules
// that run every snippet in Excel (Windows, en-US locale, 64-bit) through this same harness and compares the recording
// with these files. `deviations.json` lists every snippet where Filen knowingly gives another result, with that
// result and the reason, so a deviation is explicit and pinned: a fix shows up there as a stale entry.

export const CONFORMANCE_DIR = dirname(fileURLToPath(import.meta.url))

export interface ModuleSpec {
	readonly name: string
	readonly kind: MacroModuleKind
	readonly source: readonly string[]
}

export interface Program {
	readonly id: string
	readonly source?: readonly string[]
	readonly module?: readonly string[]
	readonly modules?: readonly ModuleSpec[]
	readonly output: readonly string[]
	readonly error?: number
}

export interface VerifyNote {
	readonly snippet: string
	readonly why: string
}

export interface Area {
	readonly expressions: readonly (readonly [string, string])[]
	readonly programs: readonly Program[]
	readonly verifyFirst: readonly VerifyNote[]
}

export interface ProgramResult {
	readonly output: readonly string[]
	readonly error?: number
}

export interface Deviation {
	readonly area: string
	readonly snippet: string
	readonly filen: string | ProgramResult
	readonly reason: string
}

// JSON shape checks (the files are test data, but a typo should fail loudly, not skip a snippet).

export function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value)
}

function isStrings(value: unknown): value is readonly string[] {
	return Array.isArray(value) && value.every(item => typeof item === "string")
}

function hasOnly(value: Record<string, unknown>, keys: readonly string[]): boolean {
	return Object.keys(value).every(key => keys.includes(key))
}

const MODULE_KINDS: readonly string[] = ["standard", "class", "document"]

function isModuleKind(value: unknown): value is MacroModuleKind {
	return typeof value === "string" && MODULE_KINDS.includes(value)
}

function moduleOf(value: unknown): ModuleSpec {
	if (!isRecord(value) || !hasOnly(value, ["name", "kind", "source"])) {
		throw new Error(`bad module ${JSON.stringify(value)}`)
	}

	const { name, kind, source } = value

	if (typeof name !== "string" || !isModuleKind(kind) || !isStrings(source)) {
		throw new Error(`bad module ${JSON.stringify(value)}`)
	}

	return { name, kind, source }
}

function programOf(value: unknown): Program {
	if (!isRecord(value) || !hasOnly(value, ["id", "source", "module", "modules", "output", "error"])) {
		throw new Error(`bad program ${JSON.stringify(value)}`)
	}

	const { id, source, module, modules, output, error } = value

	if (typeof id !== "string" || !isStrings(output) || (error !== undefined && typeof error !== "number")) {
		throw new Error(`bad program ${JSON.stringify(value)}`)
	}

	if ((source === undefined) === (module === undefined)) {
		throw new Error(`program ${id}: exactly one of source and module`)
	}

	if ((source !== undefined && !isStrings(source)) || (module !== undefined && !isStrings(module))) {
		throw new Error(`program ${id}: source lines`)
	}

	if (modules !== undefined && !Array.isArray(modules)) {
		throw new Error(`program ${id}: modules`)
	}

	return {
		id,
		...(source === undefined ? {} : { source }),
		...(module === undefined ? {} : { module }),
		...(modules === undefined ? {} : { modules: modules.map(moduleOf) }),
		output,
		...(error === undefined ? {} : { error })
	}
}

function pairOf(value: unknown): readonly [string, string] {
	if (!Array.isArray(value) || value.length !== 2 || typeof value[0] !== "string" || typeof value[1] !== "string") {
		throw new Error(`bad expression ${JSON.stringify(value)}`)
	}

	return [value[0], value[1]]
}

function verifyNoteOf(value: unknown): VerifyNote {
	if (!isRecord(value) || !hasOnly(value, ["snippet", "why"])) {
		throw new Error(`bad verifyFirst note ${JSON.stringify(value)}`)
	}

	const { snippet, why } = value

	if (typeof snippet !== "string" || typeof why !== "string" || why.length === 0) {
		throw new Error(`bad verifyFirst note ${JSON.stringify(value)}`)
	}

	return { snippet, why }
}

function areaOf(value: unknown): Area {
	if (!isRecord(value) || !hasOnly(value, ["description", "expressions", "programs", "verifyFirst"])) {
		throw new Error("bad area file")
	}

	const { expressions = [], programs = [], verifyFirst = [] } = value

	if (!Array.isArray(expressions) || !Array.isArray(programs) || !Array.isArray(verifyFirst)) {
		throw new Error("bad area file")
	}

	return {
		expressions: expressions.map(pairOf),
		programs: programs.map(programOf),
		verifyFirst: verifyFirst.map(verifyNoteOf)
	}
}

function resultOf(value: unknown): string | ProgramResult {
	if (typeof value === "string") {
		return value
	}

	if (!isRecord(value) || !hasOnly(value, ["output", "error"])) {
		throw new Error(`bad deviation result ${JSON.stringify(value)}`)
	}

	const { output, error } = value

	if (!isStrings(output) || (error !== undefined && typeof error !== "number")) {
		throw new Error(`bad deviation result ${JSON.stringify(value)}`)
	}

	return error === undefined ? { output } : { output, error }
}

function deviationOf(value: unknown): Deviation {
	if (!isRecord(value) || !hasOnly(value, ["area", "snippet", "filen", "reason"])) {
		throw new Error(`bad deviation ${JSON.stringify(value)}`)
	}

	const { area, snippet, filen, reason } = value

	if (typeof area !== "string" || typeof snippet !== "string" || typeof reason !== "string" || reason.length === 0) {
		throw new Error(`bad deviation ${JSON.stringify(value)}`)
	}

	return { area, snippet, filen: resultOf(filen), reason }
}

function readJson(name: string): unknown {
	return JSON.parse(readFileSync(join(CONFORMANCE_DIR, name), "utf8"))
}

// Every area file, by name, in name order.
export function loadAreas(): ReadonlyMap<string, Area> {
	const names = readdirSync(CONFORMANCE_DIR)
		.filter(name => name.endsWith(".json") && name !== "deviations.json")
		.map(name => name.slice(0, -".json".length))
		.sort()

	return new Map(names.map(name => [name, areaOf(readJson(`${name}.json`))]))
}

export function loadDeviations(): readonly Deviation[] {
	const file = readJson("deviations.json")

	if (!isRecord(file) || !hasOnly(file, ["description", "deviations"])) {
		throw new Error("bad deviations.json")
	}

	const { deviations } = file

	if (!Array.isArray(deviations)) {
		throw new Error("bad deviations.json")
	}

	return deviations.map(deviationOf)
}

// Office's result for a program, in the shape `programResult` gives.
export function officeResult(program: Program): ProgramResult {
	return program.error === undefined ? { output: program.output } : { output: program.output, error: program.error }
}

// The harness.

// The procedure that evaluates an expression. Filen runs it as `Main` printing with `Debug.Print`; the Office recorder
// names it per snippet and prints to its output file with `Print #`, which formats exactly as Debug.Print does.
export function expressionProgram(expression: string, name = "Main", print = "Debug.Print"): string {
	return [
		`Sub ${name}()`,
		"Dim conformanceValue",
		"On Error GoTo ConformanceFailed",
		`conformanceValue = ${expression}`,
		"On Error GoTo 0",
		`${print} TypeName(conformanceValue)`,
		`${print} conformanceValue`,
		"Exit Sub",
		"ConformanceFailed:",
		`${print} "#" & Err.Number`,
		"End Sub"
	].join("\n")
}

// `TypeName|value` from what expressionProgram printed (line ends as "\n"). A String is kept exactly, line ends and
// spaces included; other types lose the sign and trailing spaces Debug.Print puts around numbers.
export function expressionResult(printed: string): string {
	const lineEnd = printed.indexOf("\n")
	const type = lineEnd < 0 ? printed : printed.slice(0, lineEnd)

	if (type.startsWith("#")) {
		return type
	}

	const rest = lineEnd < 0 ? "" : printed.slice(lineEnd + 1)
	const value = rest.endsWith("\n") ? rest.slice(0, -1) : rest

	return `${type}|${type === "String" ? value : value.trim()}`
}

// The output lines of a program (line ends as "\n"); a last line printed without a line end is kept.
export function programLines(printed: string): readonly string[] {
	if (printed.length === 0) {
		return []
	}

	const lines = printed.split("\n")

	return lines.at(-1) === "" ? lines.slice(0, -1) : lines
}
