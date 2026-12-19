import { MACRO_HEAP_LIMITS, MACRO_LEDGER_COSTS } from "@filen/office/core/macros/limits"
import { MACRO_ARRAY_BUILTINS } from "@filen/office/core/macros/lang/builtins/arrays"
import { MACRO_CONVERT_BUILTINS } from "@filen/office/core/macros/lang/builtins/convert"
import { createMacroObjectBuiltins } from "@filen/office/core/macros/lang/builtins/objects"
import { MACRO_STRING_BUILTINS } from "@filen/office/core/macros/lang/builtins/strings"
import { MACRO_LIBRARY_CLASSES } from "@filen/office/core/macros/lang/classes"
import { compileProject } from "@filen/office/core/macros/lang/compile"
import { MacroVm, type MacroNative, type MacroStep } from "@filen/office/core/macros/lang/vm"

// The heap ledger's calibration. Each scenario is a VBA project whose
// `Fill` keeps `count` values of one kind alive in a module-level variable, after a `Prepare` that builds whatever
// they are stored in. A driver measures the worker's real heap after Prepare and after Fill (Chromium's
// performance.measureUserAgentSpecificMemory in a cross-origin-isolated page, e2e/macro-calibrate.spec.ts) and divides
// the growth by count. deriveCostRequirements turns those per-value sizes into the least each MACRO_LEDGER_COSTS
// entry may be: 1.5x the measured maximum. Chromium's V8 compresses pointers (4-byte tagged fields), as Electron's
// does; Firefox and WebKit, where the sandbox also runs, keep 8-byte NaN-boxed values and cannot measure a worker's
// heap. Node's V8 does not compress pointers, so src/tests/macroCalibrate.test.ts runs the same scenarios on Node's
// heap as the stand-in for 8-byte fields, and every cost has to cover both measurements. Firefox's and WebKit's own
// check is the Resource samples in e2e on every engine.
//
// Development only: nothing in the app imports this directory, so no production bundle contains it.

export type MacroCostKey = keyof typeof MACRO_LEDGER_COSTS

// Every cost is at least this many times the measured maximum.
export const CALIBRATION_MARGIN = 1.5

// Field counts of the Type and class scenarios: their difference isolates one filled Variant slot.
const FEW_FIELDS = 1
const MANY_FIELDS = 16

// String lengths of the two string scenarios: their difference isolates the per-character size.
const SHORT_CHARS = 16
const LONG_CHARS = 512

// Characters of each half of a concatenation: above V8's minimum cons-string length (13), so the result is a rope.
const ROPE_HALF_CHARS = 20

// A two-byte character (Greek capital omega), so strings are stored at their widest.
const WIDE_CHAR = 937

export interface CalibrationScenario {
	readonly id: string
	// Values Fill keeps: enough that the measured growth dwarfs measurement noise, few enough that the charges stay
	// inside the 64 MB ledger at costs well above today's.
	readonly count: number
	// What one value is.
	readonly unit: string
	readonly modules: (count: number) => readonly CalibrationModule[]
}

export interface CalibrationModule {
	readonly name: string
	readonly kind: "standard" | "class"
	readonly source: string
}

function standard(source: string): CalibrationModule {
	return { name: "Calibrate", kind: "standard", source }
}

// `<prefix>f1 = x + 1` … one distinct, freshly computed Double per field.
function fieldWrites(fields: number, prefix: string): string {
	return Array.from({ length: fields }, (_, index) => `${prefix}f${String(index + 1)} = x + ${String(index + 1)}`).join("\n")
}

function fieldDeclarations(fields: number, prefix: string): string {
	return Array.from({ length: fields }, (_, index) => `${prefix}f${String(index + 1)} As Double`).join("\n")
}

function udtScenario(fields: number): CalibrationScenario {
	return {
		id: `udt${String(fields)}`,
		count: fields === FEW_FIELDS ? 50_000 : 20_000,
		unit: `an array element holding a Type of ${String(fields)} filled Double fields`,
		modules: count => [
			standard(`Type Record
${fieldDeclarations(fields, "    ")}
End Type
Dim keep() As Record
Sub Prepare()
End Sub
Sub Fill()
    Dim i As Long, x As Double
    ReDim keep(1 To ${String(count)})
    For i = 1 To ${String(count)}
        x = i + 0.5
        With keep(i)
${fieldWrites(fields, "            .")}
        End With
    Next
End Sub
Sub Probe()
End Sub`)
		]
	}
}

function instanceScenario(fields: number): CalibrationScenario {
	return {
		id: `instance${String(fields)}`,
		count: fields === FEW_FIELDS ? 50_000 : 20_000,
		unit: `a class instance of ${String(fields)} filled Double fields`,
		modules: count => [
			standard(`Dim keep As Variant
Sub Prepare()
    ReDim keep(1 To ${String(count)})
End Sub
Sub Fill()
    Dim i As Long, o As Record
    For i = 1 To ${String(count)}
        Set o = New Record
        o.Init i + 0.5
        Set keep(i) = o
    Next
    Set o = Nothing
End Sub
Sub Probe()
End Sub`),
			{
				name: "Record",
				kind: "class",
				source: `${fieldDeclarations(fields, "Public ")}
Public Sub Init(x As Double)
${fieldWrites(fields, "    ")}
End Sub`
			}
		]
	}
}

function stringScenario(chars: number): CalibrationScenario {
	return {
		id: `string${String(chars)}`,
		count: chars === SHORT_CHARS ? 50_000 : 20_000,
		unit: `a flat two-byte string of ${String(chars)} characters in an array element`,
		modules: count => [
			standard(`Dim keep As Variant, big As String
Sub Prepare()
    big = String(${String(chars + 64)}, ChrW(${String(WIDE_CHAR)}))
    ReDim keep(1 To ${String(count)})
End Sub
Sub Fill()
    Dim i As Long
    For i = 1 To ${String(count)}
        keep(i) = Mid$(big, (i Mod 64) + 1, ${String(chars)})
    Next
End Sub
Sub Probe()
End Sub`)
		]
	}
}

export const CALIBRATION_SCENARIOS: readonly CalibrationScenario[] = [
	{
		id: "emptyArray",
		count: 200_000,
		unit: "an Empty element of a Variant array",
		modules: count => [
			standard(`Dim keep As Variant
Sub Prepare()
End Sub
Sub Fill()
    ReDim keep(1 To ${String(count)})
End Sub
Sub Probe()
End Sub`)
		]
	},
	{
		id: "doubleArray",
		count: 200_000,
		unit: "an element of a Variant array holding a computed Double",
		modules: count => [
			standard(`Dim keep As Variant
Sub Prepare()
End Sub
Sub Fill()
    Dim i As Long
    ReDim keep(1 To ${String(count)})
    For i = 1 To ${String(count)}
        keep(i) = i + 0.5
    Next
End Sub
Sub Probe()
End Sub`)
		]
	},
	{
		id: "smallArrays",
		count: 50_000,
		unit: "an empty array held by an array element",
		modules: count => [
			standard(`Dim keep As Variant
Sub Prepare()
    ReDim keep(1 To ${String(count)})
End Sub
Sub Fill()
    Dim i As Long
    For i = 1 To ${String(count)}
        keep(i) = Array()
    Next
End Sub
Sub Probe()
End Sub`)
		]
	},
	{
		id: "arraysMaxDims",
		count: 30_000,
		unit: `a one-element array of ${String(MACRO_HEAP_LIMITS.arrayDims)} dimensions held by an array element`,
		modules: count => [
			standard(`Dim keep As Variant
Sub Prepare()
    ReDim keep(1 To ${String(count)})
End Sub
Sub Fill()
    Dim i As Long, a As Variant
    For i = 1 To ${String(count)}
        ReDim a(${Array.from({ length: MACRO_HEAP_LIMITS.arrayDims }, () => "1 To 1").join(", ")})
        keep(i) = a
    Next
    a = Empty
End Sub
Sub Probe()
End Sub`)
		]
	},
	udtScenario(FEW_FIELDS),
	udtScenario(MANY_FIELDS),
	instanceScenario(FEW_FIELDS),
	instanceScenario(MANY_FIELDS),
	{
		id: "collection",
		count: 50_000,
		unit: "a Collection item holding a computed Double",
		modules: count => [
			standard(`Dim keep As Collection
Sub Prepare()
    Set keep = New Collection
End Sub
Sub Fill()
    Dim i As Long
    For i = 1 To ${String(count)}
        keep.Add i + 0.5
    Next
End Sub
Sub Probe()
End Sub`)
		]
	},
	{
		id: "dictionary",
		count: 50_000,
		unit: "a Dictionary entry with a computed Double key and item",
		modules: count => [
			standard(`Dim keep As Object
Sub Prepare()
    Set keep = CreateObject("Scripting.Dictionary")
End Sub
Sub Fill()
    Dim i As Long
    For i = 1 To ${String(count)}
        keep.Add i + 0.5, i + 0.25
    Next
End Sub
Sub Probe()
End Sub`)
		]
	},
	stringScenario(SHORT_CHARS),
	stringScenario(LONG_CHARS),
	{
		id: "rope",
		count: 50_000,
		unit: `the concatenation of two shared ${String(ROPE_HALF_CHARS)}-character strings in an array element`,
		modules: count => [
			standard(`Dim keep As Variant, a As String, b As String
Sub Prepare()
    Dim big As String
    big = String(64, ChrW(${String(WIDE_CHAR)}))
    a = Mid$(big, 1, ${String(ROPE_HALF_CHARS)})
    b = Mid$(big, 2, ${String(ROPE_HALF_CHARS)})
    ReDim keep(1 To ${String(count)})
End Sub
Sub Fill()
    Dim i As Long
    For i = 1 To ${String(count)}
        keep(i) = a & b
    Next
End Sub
Sub Probe()
End Sub`)
		]
	}
]

export function calibrationScenario(id: string): CalibrationScenario {
	const scenario = CALIBRATION_SCENARIOS.find(candidate => candidate.id === id)

	if (scenario === undefined) {
		throw new Error(`no calibration scenario ${id}`)
	}

	return scenario
}

function calibrationNatives(): Map<string, MacroNative> {
	return new Map<string, MacroNative>([
		...MACRO_CONVERT_BUILTINS,
		...MACRO_STRING_BUILTINS,
		...MACRO_ARRAY_BUILTINS,
		...createMacroObjectBuiltins(MACRO_LIBRARY_CLASSES)
	])
}

function finish(vm: MacroVm, first: MacroStep): number {
	let step = first

	while (step.kind !== "done") {
		if (step.kind === "host") {
			throw new Error("a calibration scenario made a host call")
		}

		step = vm.step()
	}

	if (step.result.outcome !== "done") {
		throw new Error(
			`a calibration run ended with ${step.result.outcome}: ${step.result.error?.description ?? step.result.terminationMessage ?? ""}`
		)
	}

	return step.result.ledgerPeak
}

// One scenario on the real VM, its module state kept alive by this object between the steps.
export class CalibrationRun {
	private readonly vm: MacroVm

	constructor(scenario: CalibrationScenario, count: number = scenario.count) {
		const natives = calibrationNatives()
		const program = compileProject(
			scenario.modules(count).map(module => ({ ...module, attributes: [] })),
			{ language: "vba", globals: new Set(["err", "doevents", ...natives.keys()]) }
		)

		for (const module of program.modules) {
			if (module.error !== undefined) {
				throw new Error(`calibration scenario ${scenario.id}: ${module.error.message}`)
			}
		}

		this.vm = new MacroVm(program, { natives, classes: MACRO_LIBRARY_CLASSES })
	}

	// Runs a procedure to its end and returns what the ledger counts as reachable afterwards (its recount at the
	// start of an empty run).
	run(procedure: "Prepare" | "Fill"): number {
		this.call(procedure)

		return this.call("Probe")
	}

	private call(name: string): number {
		const index = this.vm.program.procedures.findIndex(procedure => procedure.name.toLowerCase() === name.toLowerCase())

		if (index < 0) {
			throw new Error(`no procedure ${name}`)
		}

		return finish(this.vm, this.vm.start(index))
	}
}

// Runs a full copy of the scenario to its end and drops it, so the measured run finds every code path already
// optimized (no machine code is generated while it fills) and every lazily built table already there.
export function warmUp(scenario: CalibrationScenario): void {
	const run = new CalibrationRun(scenario)

	run.run("Prepare")
	run.run("Fill")
}

// One measured run: the heap growth from Fill, per value, and the ledger's.
export interface CalibrationSample {
	readonly scenario: string
	readonly bytesPerValue: number
	readonly ledgerPerValue: number
}

export interface CostRequirement {
	readonly key: MacroCostKey
	// The largest per-unit size the scenarios measured, in bytes.
	readonly measured: number
	// CALIBRATION_MARGIN times that, rounded up.
	readonly required: number
	readonly current: number
	readonly scenarios: readonly string[]
}

// The largest per-value growth of each scenario over every sample.
function maxima(samples: readonly CalibrationSample[]): Map<string, number> {
	const result = new Map<string, number>()

	for (const sample of samples) {
		result.set(sample.scenario, Math.max(result.get(sample.scenario) ?? 0, sample.bytesPerValue))
	}

	return result
}

// What each ledger cost has to be, from the samples of every scenario (each needs at least one):
// - arrayPerElement: an Empty element, and one holding a computed Double (the VM charges no more for its value);
// - arrayBase: an empty array (the element holding it is already there);
// - arrayPerDim: each dimension past the first, from a one-element array of the most dimensions (its element taken
//   as the Empty one measured, its base as the empty array's);
// - variantSlot: the growth of one more filled Double field, from the 1- and 16-field Types and classes;
// - objectEntry: a Collection item or Dictionary entry with its Double values (charged nothing else), and a Type or
//   class instance without its fields' slots;
// - stringPerChar and stringBase: the slope and intercept of the two string lengths (the base includes the value's
//   wrapper, as the ledger charges it), the base taken from whichever length leaves more, so both strings are covered
//   whole;
// - ropeNode: the whole growth of a concatenation of two shared halves, the wrapper included.
export function deriveCostRequirements(samples: readonly CalibrationSample[]): CostRequirement[] {
	const max = maxima(samples)
	const of = (id: string): number => {
		const value = max.get(id)

		if (value === undefined) {
			throw new Error(`no calibration sample of ${id}`)
		}

		return value
	}
	const fieldSpan = MANY_FIELDS - FEW_FIELDS
	const udtSlot = (of(`udt${String(MANY_FIELDS)}`) - of(`udt${String(FEW_FIELDS)}`)) / fieldSpan
	const instanceSlot = (of(`instance${String(MANY_FIELDS)}`) - of(`instance${String(FEW_FIELDS)}`)) / fieldSpan
	// V8 stores a character in whole bytes, so the slope is rounded to an eighth of a byte: what is left is noise.
	const perChar =
		Math.round((8 * (of(`string${String(LONG_CHARS)}`) - of(`string${String(SHORT_CHARS)}`))) / (LONG_CHARS - SHORT_CHARS)) / 8
	const measured: Record<MacroCostKey, { readonly bytes: number; readonly scenarios: readonly string[] }> = {
		variantSlot: { bytes: Math.max(udtSlot, instanceSlot), scenarios: ["udt1", "udt16", "instance1", "instance16"] },
		stringBase: {
			bytes: Math.max(
				of(`string${String(SHORT_CHARS)}`) - perChar * SHORT_CHARS,
				of(`string${String(LONG_CHARS)}`) - perChar * LONG_CHARS
			),
			scenarios: ["string16", "string512"]
		},
		stringPerChar: { bytes: perChar, scenarios: ["string16", "string512"] },
		ropeNode: { bytes: of("rope"), scenarios: ["rope"] },
		arrayBase: { bytes: of("smallArrays"), scenarios: ["smallArrays"] },
		arrayPerDim: {
			bytes: (of("arraysMaxDims") - of("smallArrays") - of("emptyArray")) / (MACRO_HEAP_LIMITS.arrayDims - 1),
			scenarios: ["arraysMaxDims", "smallArrays", "emptyArray"]
		},
		arrayPerElement: { bytes: Math.max(of("emptyArray"), of("doubleArray")), scenarios: ["emptyArray", "doubleArray"] },
		objectEntry: {
			bytes: Math.max(
				of("collection"),
				of("dictionary"),
				of(`udt${String(FEW_FIELDS)}`) - FEW_FIELDS * udtSlot,
				of(`instance${String(FEW_FIELDS)}`) - FEW_FIELDS * instanceSlot
			),
			scenarios: ["collection", "dictionary", "udt1", "instance1"]
		}
	}

	return (Object.keys(MACRO_LEDGER_COSTS) as MacroCostKey[]).map(key => {
		const entry = measured[key]

		return {
			key,
			measured: entry.bytes,
			required: Math.ceil(CALIBRATION_MARGIN * Math.max(0, entry.bytes)),
			current: MACRO_LEDGER_COSTS[key],
			scenarios: entry.scenarios
		}
	})
}
