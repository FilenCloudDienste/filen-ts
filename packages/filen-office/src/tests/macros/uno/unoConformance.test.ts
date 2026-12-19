import { describe, expect, it } from "vitest"
import { calcFixture, main, unoHarness, writerFixture } from "./harness"
import { comparable, loadUnoSuite, type UnoProgram, type UnoResult } from "./suite"

// The UNO subset against LibreOffice: every program of uno.json run in Filen gives what LibreOffice gave
// when it was recorded (record.ts), or the deviation uno.json pins for it.

const suite = loadUnoSuite()

function filenResult(program: UnoProgram): UnoResult {
	const page = program.host === "calc" ? calcFixture() : writerFixture()
	const { result, lines } = unoHarness(main(program.source.join("\n")), page).run()

	if (result.outcome === "terminated") {
		throw new Error(`${program.id}: terminated (${result.termination})`)
	}

	return comparable(result.outcome === "error" ? { output: lines, error: result.error?.number ?? 0 } : { output: lines })
}

describe("uno.json", () => {
	const deviations = new Map(suite.deviations.map(deviation => [deviation.id, deviation]))

	it("names each program once, and each deviation after a program", () => {
		const ids = suite.programs.map(program => program.id)

		expect(new Set(ids).size).toBe(ids.length)
		expect(deviations.size).toBe(suite.deviations.length)

		for (const id of deviations.keys()) {
			expect(ids).toContain(id)
		}
	})

	for (const program of suite.programs) {
		const deviation = deviations.get(program.id)

		it(`${program.id}${deviation === undefined ? "" : " (deviation)"}`, () => {
			const recorded = comparable(program)

			if (deviation === undefined) {
				expect(filenResult(program)).toEqual(recorded)

				return
			}

			// A deviation that no longer differs from LibreOffice is stale: remove it.
			expect(comparable(deviation.filen)).not.toEqual(recorded)
			expect(filenResult(program)).toEqual(comparable(deviation.filen))
		})
	}
})
