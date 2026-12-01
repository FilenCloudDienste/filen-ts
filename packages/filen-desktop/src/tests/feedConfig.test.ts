import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"

const dirs: string[] = []

afterEach(() => {
	vi.unstubAllEnvs()

	for (const dir of dirs.splice(0)) {
		rmSync(dir, { recursive: true, force: true })
	}
})

describe("builder feed config", () => {
	it("polls the R2 release feed with single-range requests and no channel", async () => {
		const web = mkdtempSync(path.join(tmpdir(), "filen-feed-config-"))

		dirs.push(web)
		writeFileSync(path.join(web, "index.html"), "")
		vi.stubEnv("FILEN_DESKTOP_WEB_DIST", web)

		const { default: config } = await import("../../electron-builder.ts")

		expect(config.publish).toEqual([
			{ provider: "generic", url: "https://releases.filen.io/desktop/latest/", useMultipleRangeRequest: false }
		])
		expect(config.detectUpdateChannel).toBe(false)
	})
})
