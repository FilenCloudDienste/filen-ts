import type { CalibrationSample, CostRequirement } from "@/macroFrame/calibrate/scenarios"

// What the calibration page (page.ts) leaves on its global, as a promise, for e2e/macro-calibrate.spec.ts. Side-effect
// free, so the spec can import it in Node.

export const CALIBRATION_GLOBAL = "__filenMacroCalibration"

export interface CalibrationReport {
	readonly samples: readonly CalibrationSample[]
	readonly requirements: readonly CostRequirement[]
}
