import { readdirSync, readFileSync } from "node:fs"
import { describe, expect, it } from "vitest"

// A bound on elapsed time written as a bare number holds on a developer's machine only: the runners that set
// FILEN_PERF_BUDGET_SCALE are that many times slower, so every bound on time in the spreadsheet tests goes through
// budget() from ./timing.
const RAW_TIME_BOUND = /expect\([^\n]*?(?:performance\.now|cpuMs|Date\.now)\(\)[^\n]*?\)\.toBeLessThan(?:OrEqual)?\(\s*[0-9]/g

function rawTimeBounds(source: string): number[] {
	const lines: number[] = []

	for (const match of source.matchAll(RAW_TIME_BOUND)) lines.push(source.slice(0, match.index).split("\n").length)

	return lines
}

describe("spreadsheet test time bounds", () => {
	it("finds a bare-number bound on elapsed time and passes a budgeted one", () => {
		expect(rawTimeBounds("expect(performance.now() - started).toBeLessThan(500)")).toEqual([1])
		expect(rawTimeBounds("\nexpect(cpuMs() - start).toBeLessThanOrEqual(1_000)")).toEqual([2])
		expect(rawTimeBounds("expect(Date.now() - t0).toBeLessThan(\n\t2000\n)")).toEqual([1])
		expect(rawTimeBounds("expect(cpuMs() - start).toBeLessThan(budget(500))")).toEqual([])
		expect(rawTimeBounds("const started = cpuMs()\nexpect(written).toBeLessThan(16_384)")).toEqual([])
	})

	it("scales every bound on time through budget()", () => {
		const offenders: string[] = []

		for (const name of readdirSync(import.meta.dirname).sort()) {
			// This file spells raw bounds as samples for the matcher.
			if (!/^sheet.*\.test\.tsx?$/.test(name) || name === "sheetTimeBounds.test.ts") continue

			for (const line of rawTimeBounds(readFileSync(`${import.meta.dirname}/${name}`, "utf8")))
				offenders.push(`${name}:${String(line)}`)
		}

		expect(offenders).toEqual([])
	})
})
