/**
 * Fails a release build whose R8 scores come near Google Play's floor. Play reads the shrinking, optimization and
 * obfuscation percentages from the bundle and restricts an app below 25% in any of them; a dependency's keep rules can
 * lower them without any change here.
 *
 * Run from the package root after a Gradle release build: node scripts/checkR8Scores.ts
 */
import { readFileSync } from "node:fs"
import path from "node:path"
import { pathToFileURL } from "node:url"

// Written by every minified release build; the bundle's r8.json is this file.
const METADATA = "android/app/build/intermediates/r8_metadata/release/minifyReleaseWithR8/r8-metadata.dat"

// Play's floor is 25.
export const MINIMUM_SCORE = 30

export type R8Scores = { shrinking: number; optimization: number; obfuscation: number }

// R8 records the share it had to leave alone.
export function r8Scores(metadata: string): R8Scores {
	const { stats } = JSON.parse(metadata) as { stats?: Record<string, unknown> }
	const score = (key: string): number => {
		const left = stats?.[key]

		if (typeof left !== "number") {
			throw new Error(`No ${key} in the R8 metadata`)
		}

		return 100 - left
	}

	return {
		shrinking: score("noShrinkingPercentage"),
		optimization: score("noOptimizationPercentage"),
		obfuscation: score("noObfuscationPercentage")
	}
}

export function scoresBelow(scores: R8Scores, minimum: number): string[] {
	return Object.entries(scores)
		.filter(([, score]) => score < minimum)
		.map(([name, score]) => `${name} ${score.toFixed(1)}%`)
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
	const scores = r8Scores(readFileSync(METADATA, "utf8"))
	const low = scoresBelow(scores, MINIMUM_SCORE)

	console.log(
		Object.entries(scores)
			.map(([name, score]) => `${name} ${score.toFixed(1)}%`)
			.join(", ")
	)

	if (low.length > 0) {
		console.error(`::error::R8 scores below ${String(MINIMUM_SCORE)}% (Google Play restricts below 25%): ${low.join(", ")}`)
		process.exit(1)
	}
}
