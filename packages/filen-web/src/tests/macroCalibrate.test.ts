import { setFlagsFromString } from "node:v8"
import { runInNewContext } from "node:vm"
import { describe, expect, it } from "vitest"
import { MACRO_HEAP_LIMITS, MACRO_LEDGER_COSTS } from "@filen/office/core/macros/limits"
import {
	CALIBRATION_MARGIN,
	CALIBRATION_SCENARIOS,
	CalibrationRun,
	deriveCostRequirements,
	type CalibrationSample,
	type MacroCostKey,
	warmUp
} from "@/macroFrame/calibrate/scenarios"

// The heap ledger's calibration scenarios. Every scenario runs on the real
// VM, and the ledger has to charge each kept value exactly the costs the derivation isolates from it, so a charge path
// that drops a cost (a dimension, a field) fails here before it skews a calibration.
//
// The costs are also gated here on Node's V8, which does not compress pointers: 8-byte tagged fields, the stand-in
// for Firefox's and WebKit's NaN-boxed values, whose workers cannot measure their heap. Chromium's compressed V8 is
// gated by e2e/macro-calibrate.spec.ts; the Resource samples run in e2e on every engine.

const C = MACRO_LEDGER_COSTS
const FURTHER_DIMS = MACRO_HEAP_LIMITS.arrayDims - 1
const ROPE_CHARS = 40

// The ledger's charge per kept value, by scenario: what the recount finds reachable after Fill, less what it found
// after Prepare. Arrays filled by Fill itself also pay their base once (amortized below a byte per value).
const LEDGER_PER_VALUE: Record<string, number> = {
	emptyArray: C.arrayPerElement,
	doubleArray: C.arrayPerElement,
	smallArrays: C.arrayBase,
	arraysMaxDims: C.arrayBase + FURTHER_DIMS * C.arrayPerDim + C.arrayPerElement,
	udt1: C.arrayPerElement + C.objectEntry + C.variantSlot,
	udt16: C.arrayPerElement + C.objectEntry + 16 * C.variantSlot,
	instance1: C.objectEntry + C.variantSlot,
	instance16: C.objectEntry + 16 * C.variantSlot,
	collection: C.objectEntry,
	dictionary: C.objectEntry,
	string16: C.stringBase + 16 * C.stringPerChar,
	string512: C.stringBase + 512 * C.stringPerChar,
	// A stored concatenation is recounted as the flat string it may become.
	rope: C.stringBase + ROPE_CHARS * C.stringPerChar
}

// Samples of each scenario on the 8-byte heap; the largest counts.
const NODE_REPETITIONS = 2

// Node's heap after full collections: gc is exposed at run time, as the test process starts without the flag.
function collectedHeap(gc: () => void): number {
	for (let pass = 0; pass < 4; pass++) {
		gc()
	}

	return process.memoryUsage().heapUsed
}

describe("macro heap ledger calibration scenarios", { timeout: 120_000 }, () => {
	it("charges every kept value exactly the costs the derivation isolates", () => {
		expect(new Set(CALIBRATION_SCENARIOS.map(scenario => scenario.id))).toEqual(new Set(Object.keys(LEDGER_PER_VALUE)))

		for (const scenario of CALIBRATION_SCENARIOS) {
			const run = new CalibrationRun(scenario)
			const before = run.run("Prepare")
			const after = run.run("Fill")

			expect((after - before) / scenario.count, scenario.id).toBeCloseTo(LEDGER_PER_VALUE[scenario.id] ?? NaN, 0)
		}
	})

	it("covers 8-byte tagged fields: each cost is at least 1.5x the growth measured on Node's uncompressed V8", () => {
		setFlagsFromString("--expose-gc")

		const gc = runInNewContext("gc") as () => void
		const samples: CalibrationSample[] = []

		for (const scenario of CALIBRATION_SCENARIOS) {
			warmUp(scenario)

			for (let repetition = 0; repetition < NODE_REPETITIONS; repetition++) {
				const run = new CalibrationRun(scenario)
				const ledgerBefore = run.run("Prepare")
				const before = collectedHeap(gc)
				const ledgerAfter = run.run("Fill")
				const after = collectedHeap(gc)

				samples.push({
					scenario: scenario.id,
					bytesPerValue: (after - before) / scenario.count,
					ledgerPerValue: (ledgerAfter - ledgerBefore) / scenario.count
				})
			}
		}

		for (const sample of samples) {
			expect(sample.ledgerPerValue, JSON.stringify(sample)).toBeGreaterThanOrEqual(sample.bytesPerValue)
		}

		for (const requirement of deriveCostRequirements(samples)) {
			expect(requirement.current, JSON.stringify(requirement)).toBeGreaterThanOrEqual(requirement.required)
		}
	})

	it("derives each cost's requirement from the per-value sizes measured", () => {
		// Synthetic sizes, as if measured: each key's isolated size is known.
		const size: Record<MacroCostKey, number> = {
			variantSlot: 40,
			stringBase: 30,
			stringPerChar: 2,
			ropeNode: 40,
			arrayBase: 110,
			arrayPerDim: 46,
			arrayPerElement: 36,
			objectEntry: 120
		}
		const bytes: Record<string, number> = {
			emptyArray: 4,
			doubleArray: size.arrayPerElement,
			smallArrays: size.arrayBase,
			arraysMaxDims: size.arrayBase + FURTHER_DIMS * size.arrayPerDim + 4,
			udt1: size.objectEntry + size.variantSlot,
			udt16: size.objectEntry + 16 * size.variantSlot,
			instance1: size.objectEntry + size.variantSlot,
			instance16: size.objectEntry + 16 * size.variantSlot,
			collection: 60,
			dictionary: 100,
			string16: size.stringBase + 16 * size.stringPerChar,
			string512: size.stringBase + 512 * size.stringPerChar,
			rope: size.ropeNode
		}
		const samples: CalibrationSample[] = Object.entries(bytes).map(([scenario, bytesPerValue]) => ({
			scenario,
			bytesPerValue,
			ledgerPerValue: 0
		}))
		// A smaller second sample of a scenario changes nothing: the maximum counts.
		samples.push({ scenario: "udt16", bytesPerValue: 1, ledgerPerValue: 0 })

		const requirements = deriveCostRequirements(samples)

		expect(requirements.map(requirement => requirement.key)).toEqual(Object.keys(MACRO_LEDGER_COSTS))

		for (const requirement of requirements) {
			expect(requirement.measured, requirement.key).toBeCloseTo(size[requirement.key], 6)
			expect(requirement.required, requirement.key).toBe(Math.ceil(CALIBRATION_MARGIN * size[requirement.key]))
			expect(requirement.current, requirement.key).toBe(MACRO_LEDGER_COSTS[requirement.key])
		}
	})
})
