import { describe, expect, it } from "vitest"
import type { FeedRequest } from "../../scripts/ci/support.ts"
import { artifactBytes, manifestOnly, nextRelease, singleRangeOnly, unexplainedPids } from "../../scripts/ci/e2e/updateFlow.ts"

const FILE = "Filen_win_x64.exe"
const at = (name: string) => `/desktop/releases/4.0.0/${name}`

describe("update-flow helpers", () => {
	it("manifestOnly is false when one artifact request served bytes", () => {
		const checks: FeedRequest[] = [
			{ path: "latest.yml", status: 200, bytes: 900 },
			{ path: "latest.yml", status: 200, bytes: 900 }
		]

		expect(manifestOnly(checks)).toBe(true)
		expect(manifestOnly([])).toBe(true)
		expect(manifestOnly([...checks, { path: at(FILE), status: 206, bytes: 10, range: "bytes=0-9" }])).toBe(false)
	})

	it("singleRangeOnly is false for a bytes=0-9,20-29 request", () => {
		expect(singleRangeOnly([{ path: at(FILE), status: 206, bytes: 20, range: "bytes=0-9,20-29" }], FILE)).toBe(false)
		expect(
			singleRangeOnly(
				[
					{ path: at(FILE), status: 206, bytes: 10, range: "bytes=0-9" },
					{ path: at(FILE), status: 206, bytes: 10, range: "bytes=20-29" },
					// Another file's multi-range request is not this file's.
					{ path: at(`${FILE}.blockmap`), status: 206, bytes: 20, range: "bytes=0-9,20-29" }
				],
				FILE
			)
		).toBe(true)
		// One full GET.
		expect(singleRangeOnly([{ path: at(FILE), status: 200, bytes: 100 }], FILE)).toBe(true)
	})

	it("artifactBytes sums only that file", () => {
		const requests: FeedRequest[] = [
			{ path: "latest.yml", status: 200, bytes: 900 },
			{ path: at(FILE), status: 206, bytes: 10, range: "bytes=0-9" },
			{ path: at(`${FILE}.blockmap`), status: 200, bytes: 300 },
			{ path: at("Filen_win.exe"), status: 200, bytes: 5000 },
			{ path: at(FILE), status: 200, bytes: 100 }
		]

		expect(artifactBytes(requests, FILE)).toBe(110)
		expect(artifactBytes(requests, "Filen_win_arm64.exe")).toBe(0)
	})

	it("names the release after N, above its prerelease too", () => {
		expect(nextRelease("4.0.0")).toBe("4.0.1")
		expect(nextRelease("4.0.0-alpha.3")).toBe("4.0.1")
		expect(() => nextRelease("four")).toThrow()
	})

	it("counts a main process as unexplained unless a harness launch started it or it lived only within a second launch", () => {
		const seen = new Map([
			[10, { first: 1_000, last: 30_000 }],
			[11, { first: 5_000, last: 5_500 }],
			[12, { first: 9_000, last: 30_000 }],
			[13, { first: 20_000, last: 30_000 }]
		])

		expect(unexplainedPids(seen, new Set([10, 13]), [{ from: 4_000, to: 6_000 }])).toEqual([12])
		// Seen first during a second launch but still running after it: the app's own.
		expect(unexplainedPids(seen, new Set([10, 13]), [{ from: 4_000, to: 10_000 }])).toEqual([12])
		expect(unexplainedPids(seen, new Set([10, 12, 13]), [])).toEqual([11])
	})
})
