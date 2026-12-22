import { describe, expect, it } from "vitest"
import { MINIMUM_SCORE, r8Scores, scoresBelow } from "../../scripts/checkR8Scores"

const metadata = (stats: Record<string, unknown>): string => JSON.stringify({ options: {}, stats })

describe("checkR8Scores", () => {
	it("turns the shares R8 left alone into Play's scores", () => {
		expect(r8Scores(metadata({ noShrinkingPercentage: 40, noOptimizationPercentage: 60, noObfuscationPercentage: 99 }))).toEqual({
			shrinking: 60,
			optimization: 40,
			obfuscation: 1
		})
	})

	it("names each score under the minimum, and keeps the minimum above Play's 25%", () => {
		expect(MINIMUM_SCORE).toBeGreaterThan(25)
		expect(scoresBelow({ shrinking: 56, optimization: 30, obfuscation: 29.94 }, 30)).toEqual(["obfuscation 29.9%"])
	})

	it("fails on metadata without scores instead of passing it", () => {
		expect(() => r8Scores(metadata({ noShrinkingPercentage: 40 }))).toThrow("noOptimizationPercentage")
		expect(() => r8Scores("{}")).toThrow("noShrinkingPercentage")
	})
})
