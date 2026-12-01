import { readFileSync } from "node:fs"
import { describe, expect, it } from "vitest"
import { RELEASES_BUCKET } from "../layout.ts"

describe("wrangler.jsonc", () => {
	it("names the layout bucket", () => {
		const config = readFileSync(new URL("../../wrangler.jsonc", import.meta.url), "utf8")

		expect(/"bucket_name":\s*"([^"]+)"/.exec(config)?.[1]).toBe(RELEASES_BUCKET)
		expect(config).toMatch(/"binding":\s*"RELEASES"/)
		expect(config).toMatch(/"name":\s*"filen-releases"/)
	})
})
