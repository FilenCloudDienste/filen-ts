import { describe, expect, it } from "vitest"
import { canonicalStagingPercentage, parseStagingPercentage, withStagingPercentage } from "@filen/shared/stagingPercentage"

const manifest = [
	"version: 4.0.0",
	"files:",
	"  - url: Filen_win.exe",
	"    sha512: winExe==",
	"    size: 500",
	"path: Filen_win.exe",
	"sha512: winExe==",
	"releaseDate: '2026-11-18T10:00:00.000Z'",
	""
].join("\n")

describe("parseStagingPercentage", () => {
	it("parses absent, valid and invalid values", () => {
		expect(parseStagingPercentage(undefined, "latest.yml")).toBeNull()
		expect(parseStagingPercentage("0", "latest.yml")).toBe(0)
		expect(parseStagingPercentage("100", "latest.yml")).toBe(100)

		for (const raw of ["10.5", "-1", "101", "abc", "", "010"]) {
			expect(() => parseStagingPercentage(raw, "latest.yml")).toThrow(
				`latest.yml: stagingPercentage must be an integer from 0 to 100, got "${raw}"`
			)
		}
	})
})

describe("withStagingPercentage", () => {
	it("sets, replaces and removes stagingPercentage without touching the rest", () => {
		const ten = withStagingPercentage(manifest, 10)

		expect(ten.startsWith("stagingPercentage: 10\n")).toBe(true)
		expect(ten.slice("stagingPercentage: 10\n".length)).toBe(manifest)

		const fifty = withStagingPercentage(ten, 50)

		expect(fifty.split("\n").filter(line => line.startsWith("stagingPercentage:"))).toEqual(["stagingPercentage: 50"])
		expect(withStagingPercentage(fifty, null)).toBe(manifest)
		expect(withStagingPercentage(manifest, null)).toBe(manifest)
		expect(() => withStagingPercentage(manifest, 101)).toThrow(
			'stagingPercentage: stagingPercentage must be an integer from 0 to 100, got "101"'
		)
		expect(() => withStagingPercentage(manifest, 1.5)).toThrow(/got "1\.5"/)
	})

	it("writes a full rollout as no key", () => {
		expect(canonicalStagingPercentage(100)).toBeNull()
		expect(canonicalStagingPercentage(null)).toBeNull()
		expect(canonicalStagingPercentage(0)).toBe(0)
		expect(canonicalStagingPercentage(99)).toBe(99)
		expect(withStagingPercentage(`stagingPercentage: 10\n${manifest}`, 100)).toBe(manifest)
		expect(withStagingPercentage(manifest, 100)).toBe(manifest)
	})

	it("drops a key written anywhere at the top level, never a nested one", () => {
		const nested = manifest.replace("    size: 500\n", "    size: 500\n    stagingPercentage: 5\n")

		expect(withStagingPercentage(`${manifest}stagingPercentage: 20\n`, 30)).toBe(`stagingPercentage: 30\n${manifest}`)
		expect(withStagingPercentage(nested, null)).toBe(nested)
	})
})
