import { CalibrationRun, calibrationScenario, warmUp } from "@/macroFrame/calibrate/scenarios"

// The calibration page's worker (development only): one scenario per worker. "prepare" warms the scenario
// up, compiles it and runs Prepare; "fill" runs Fill. Each answers with the ledger's reachable bytes once the run is
// over and nothing else is allocating, so the page can measure the worker's heap in between.

export type CalibrationRequest = { readonly step: "prepare"; readonly scenario: string } | { readonly step: "fill" }

export type CalibrationReply = { readonly ok: true; readonly ledger: number } | { readonly ok: false; readonly error: string }

// Held here so the scenario's module state stays alive while the page measures.
let current: CalibrationRun | undefined

function answer(request: CalibrationRequest): CalibrationReply {
	if (request.step === "prepare") {
		const scenario = calibrationScenario(request.scenario)

		warmUp(scenario)
		current = new CalibrationRun(scenario)

		return { ok: true, ledger: current.run("Prepare") }
	}

	if (current === undefined) {
		return { ok: false, error: "fill before prepare" }
	}

	return { ok: true, ledger: current.run("Fill") }
}

self.addEventListener("message", (event: MessageEvent<CalibrationRequest>) => {
	let reply: CalibrationReply

	try {
		reply = answer(event.data)
	} catch (error) {
		reply = { ok: false, error: error instanceof Error ? error.message : String(error) }
	}

	self.postMessage(reply)
})
