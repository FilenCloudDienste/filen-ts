import { CALIBRATION_GLOBAL, type CalibrationReport } from "@/macroFrame/calibrate/report"
import { CALIBRATION_SCENARIOS, deriveCostRequirements, type CalibrationSample } from "@/macroFrame/calibrate/scenarios"
import type { CalibrationReply, CalibrationRequest } from "@/macroFrame/calibrate/worker"

// The calibration page's script (development only), built and served by e2e/macro-calibrate.spec.ts into a
// cross-origin-isolated page, the only kind where performance.measureUserAgentSpecificMemory exists (the sandbox frame
// itself is deliberately not isolated). For every scenario it starts a worker, has it
// run Prepare, measures the worker's heap, has it run Fill, measures again, and divides the growth by the number of
// values Fill keeps. The result, with what each ledger cost must be, is left on the page's global.

// The worker's script (worker.ts, built on its own), set by the build.
declare const __MACRO_CALIBRATE_WORKER__: string

interface MemoryAttribution {
	readonly url?: string
	readonly scope?: string
}

interface MemoryBreakdownEntry {
	readonly bytes: number
	readonly attribution: readonly MemoryAttribution[]
	readonly types: readonly string[]
}

interface MemoryMeasurement {
	readonly bytes: number
	readonly breakdown: readonly MemoryBreakdownEntry[]
}

type MeasureMemory = () => Promise<MemoryMeasurement>

const REPETITIONS = 2

function measureMemory(): MeasureMemory {
	const measure = (performance as unknown as { measureUserAgentSpecificMemory?: MeasureMemory }).measureUserAgentSpecificMemory

	if (!crossOriginIsolated || typeof measure !== "function") {
		throw new Error("measureUserAgentSpecificMemory needs a cross-origin-isolated Chromium page")
	}

	return () => measure.call(performance)
}

// The bytes the page's one dedicated worker holds.
async function workerBytes(measure: MeasureMemory): Promise<number> {
	const result = await measure()
	let bytes = 0
	let found = false

	for (const entry of result.breakdown) {
		if (entry.attribution.some(attribution => attribution.scope === "DedicatedWorkerGlobalScope")) {
			bytes += entry.bytes
			found = true
		}
	}

	if (!found) {
		throw new Error("the memory measurement attributes nothing to the worker")
	}

	return bytes
}

function ask(worker: Worker, request: CalibrationRequest): Promise<number> {
	return new Promise((resolve, reject) => {
		worker.addEventListener(
			"message",
			(event: MessageEvent<CalibrationReply>) => {
				if (event.data.ok) {
					resolve(event.data.ledger)
				} else {
					reject(new Error(event.data.error))
				}
			},
			{ once: true }
		)
		worker.addEventListener(
			"error",
			event => {
				reject(new Error(event.message))
			},
			{ once: true }
		)
		worker.postMessage(request)
	})
}

async function calibrate(spawn: () => Worker): Promise<CalibrationReport> {
	const measure = measureMemory()
	const samples: CalibrationSample[] = []

	for (const scenario of CALIBRATION_SCENARIOS) {
		for (let repetition = 0; repetition < REPETITIONS; repetition++) {
			const worker = spawn()

			try {
				const ledgerBefore = await ask(worker, { step: "prepare", scenario: scenario.id })
				const before = await workerBytes(measure)
				const ledgerAfter = await ask(worker, { step: "fill" })
				const after = await workerBytes(measure)

				samples.push({
					scenario: scenario.id,
					bytesPerValue: (after - before) / scenario.count,
					ledgerPerValue: (ledgerAfter - ledgerBefore) / scenario.count
				})
			} finally {
				worker.terminate()
			}
		}
	}

	return { samples, requirements: deriveCostRequirements(samples) }
}

// Every worker from one blob: URL, revoked once the calibration is over.
async function run(): Promise<CalibrationReport> {
	const url = URL.createObjectURL(new Blob([__MACRO_CALIBRATE_WORKER__], { type: "text/javascript" }))

	try {
		return await calibrate(() => new Worker(url))
	} finally {
		URL.revokeObjectURL(url)
	}
}

Reflect.set(globalThis, CALIBRATION_GLOBAL, run())
