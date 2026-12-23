import { spawnSync } from "node:child_process"
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"

const SCRIPT = path.resolve(import.meta.dirname, "../../scripts/previousRelease.sh")

let root = ""

beforeEach(() => {
	root = mkdtempSync(path.join(tmpdir(), "previous-release-"))
})

afterEach(() => {
	rmSync(root, { recursive: true, force: true })
})

// Runs the script against a gh that lists these tags, newest first, or fails after listing them.
function previous(tag: string, tags: string[], status = 0) {
	const gh = path.join(root, "gh")

	writeFileSync(path.join(root, "tags"), tags.map(name => `${name}\n`).join(""))
	writeFileSync(gh, `#!/usr/bin/env bash\necho "$*" > "${root}/args"\ncat "${root}/tags"\nexit ${status}\n`)
	chmodSync(gh, 0o755)

	const result = spawnSync("bash", [SCRIPT, tag], {
		encoding: "utf8",
		env: { ...process.env, PATH: `${root}:${process.env["PATH"] ?? ""}` }
	})

	return { status: result.status, tag: result.stdout.trim() }
}

describe("previousRelease.sh", () => {
	it("names the same product's release, never another product's or a rolling build", () => {
		const tags = ["desktop-test-latest", "filen-mobile@4.0.2", "filen-desktop@4.0.1", "filen-web@4.0.2", "android-test-latest"]

		expect(previous("filen-desktop@4.0.3", tags)).toEqual({ status: 0, tag: "filen-desktop@4.0.1" })
		expect(previous("filen-mobile@4.0.3", tags)).toEqual({ status: 0, tag: "filen-mobile@4.0.2" })
	})

	it("compares versions as numbers", () => {
		expect(previous("filen-mobile@4.0.11", ["filen-mobile@4.0.9", "filen-mobile@4.0.10"]).tag).toBe("filen-mobile@4.0.10")
		expect(previous("filen-mobile@4.10.0", ["filen-mobile@4.9.12", "filen-mobile@4.2.30"]).tag).toBe("filen-mobile@4.9.12")
	})

	it("takes the highest version below an older version released later", () => {
		expect(previous("filen-desktop@4.0.2", ["filen-desktop@4.0.3", "filen-desktop@4.0.1", "filen-desktop@4.0.0"]).tag).toBe(
			"filen-desktop@4.0.1"
		)
	})

	it("ignores the tag itself and tags that are no x.y.z version", () => {
		expect(previous("filen-desktop@4.0.3", ["filen-desktop@4.0.3", "filen-desktop@4.0.2-beta.1", "filen-desktop@4.0.1"]).tag).toBe(
			"filen-desktop@4.0.1"
		)
	})

	it("prints nothing for a product's first release", () => {
		expect(previous("filen-desktop@4.0.0", ["filen-mobile@3.0.0"])).toEqual({ status: 0, tag: "" })
		expect(previous("filen-desktop@4.0.0", [])).toEqual({ status: 0, tag: "" })
	})

	it("leaves out drafts, but not prereleases", () => {
		previous("filen-desktop@4.0.3", [])

		const args = readFileSync(path.join(root, "args"), "utf8")

		expect(args).toMatch(/^release list /)
		expect(args).toContain("--exclude-drafts")
		expect(args).not.toContain("--exclude-pre-releases")
	})

	it("fails when the releases cannot be listed", () => {
		expect(previous("filen-desktop@4.0.3", ["filen-desktop@4.0.1"], 1).status).not.toBe(0)
	})
})
