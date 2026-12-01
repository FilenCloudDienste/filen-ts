import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { afterEach, beforeEach, describe, expect, it } from "vitest"

const script = fileURLToPath(new URL("../../scripts/uploadPlan.ts", import.meta.url))

let dir: string
let live: string

function manifest(version: string, staging?: number): string {
	const head = staging === undefined ? "" : `stagingPercentage: ${staging}\n`

	return `${head}version: ${version}\nfiles:\n  - url: Filen_win.exe\n    sha512: abc\n    size: 1\npath: Filen_win.exe\nsha512: abc\n`
}

function release(versions: { win?: string; mac?: string } = {}, staging: { win?: number; mac?: number } = {}): void {
	writeFileSync(path.join(dir, "Filen_win.exe"), "exe")
	writeFileSync(path.join(dir, "Filen_mac_arm64.zip"), "zip")
	writeFileSync(path.join(dir, "latest.yml"), manifest(versions.win ?? "4.0.1", staging.win))
	writeFileSync(path.join(dir, "latest-mac.yml"), manifest(versions.mac ?? "4.0.1", staging.mac))
}

function run(...args: string[]): { status: number | null; stdout: string; stderr: string } {
	const result = spawnSync(process.execPath, [script, ...args], { encoding: "utf8" })

	return { status: result.status, stdout: result.stdout, stderr: result.stderr }
}

function pointer(liveText: string, ...flags: string[]): { status: number | null; stdout: string; stderr: string } {
	writeFileSync(live, liveText)

	return run("pointer", dir, "4.0.1", "--live", live, ...flags)
}

beforeEach(() => {
	const root = mkdtempSync(path.join(tmpdir(), "upload-plan-"))

	dir = path.join(root, "release")
	live = path.join(root, "current.json")
	mkdirSync(dir)
})

afterEach(() => {
	rmSync(path.dirname(dir), { recursive: true, force: true })
})

describe("uploadPlan files", () => {
	it("prints every object in upload order", () => {
		release()

		const result = run("files", dir, "4.0.1")

		expect(result.status).toBe(0)
		expect(result.stdout).toBe(
			[
				"Filen_mac_arm64.zip\tdesktop/releases/4.0.1/Filen_mac_arm64.zip\tapplication/zip",
				"Filen_win.exe\tdesktop/releases/4.0.1/Filen_win.exe\tapplication/vnd.microsoft.portable-executable",
				"latest-mac.yml\tdesktop/releases/4.0.1/latest-mac.yml\ttext/yaml; charset=utf-8",
				"latest.yml\tdesktop/releases/4.0.1/latest.yml\ttext/yaml; charset=utf-8",
				""
			].join("\n")
		)
	})

	it("refuses a subdirectory", () => {
		release()
		mkdirSync(path.join(dir, "nested"))

		const result = run("files", dir, "4.0.1")

		expect(result.status).toBe(1)
		expect(result.stdout).toBe("")
		expect(result.stderr).toContain("::error::")
	})

	it("refuses a version that is not stable", () => {
		release()

		const result = run("files", dir, "4.0")

		expect(result.status).toBe(1)
		expect(result.stdout).toBe("")
		expect(result.stderr).toContain("::error::")
	})
})

describe("uploadPlan pointer", () => {
	it("points at an unstaged release with no live pointer", () => {
		release()

		const result = pointer("")

		expect(result.status).toBe(0)
		expect(result.stdout).toBe('{"version":"4.0.1"}\n')
	})

	it("carries the manifests' staging", () => {
		release({}, { win: 10, mac: 10 })

		const result = pointer("")

		expect(result.status).toBe(0)
		expect(result.stdout).toBe('{"version":"4.0.1","stagingPercentage":10}\n')
	})

	it("writes a staging of 100 as no key", () => {
		release({}, { win: 100, mac: 100 })

		const result = pointer("")

		expect(result.status).toBe(0)
		expect(result.stdout).toBe('{"version":"4.0.1"}\n')
	})

	it("takes a staging of 100 and no key as the same full rollout", () => {
		release({}, { win: 100 })

		const result = pointer("")

		expect(result.status).toBe(0)
		expect(result.stdout).toBe('{"version":"4.0.1"}\n')
	})

	it("refuses a CRLF manifest as the feed scripts do", () => {
		release()
		writeFileSync(path.join(dir, "latest.yml"), manifest("4.0.1").replaceAll("\n", "\r\n"))

		const result = pointer("")

		expect(result.status).toBe(1)
		expect(result.stdout).toBe("")
		expect(result.stderr).toContain("::error::latest.yml: unexpected line ending")
	})

	it("refuses manifests that disagree on staging", () => {
		release({}, { win: 10, mac: 50 })

		const result = pointer("")

		expect(result.status).toBe(1)
		expect(result.stdout).toBe("")
		expect(result.stderr).toContain("::error::")
	})

	it("refuses an invalid staging", () => {
		release({}, { win: 101, mac: 101 })

		expect(pointer("").status).toBe(1)
	})

	it("invalid manifests stop before any upload", () => {
		release({ mac: "4.0.0" })

		const result = pointer("")

		expect(result.status).toBe(1)
		expect(result.stdout).toBe("")
		expect(result.stderr).toContain("::error::")
	})

	it("full mode with the version already live asks to skip R2", () => {
		release()

		const result = pointer('{"version":"4.0.1"}\n')

		expect(result.status).toBe(10)
		expect(result.stdout).toBe("")
	})

	it("full mode with a newer version live asks to upload without the pointer", () => {
		release()

		const result = pointer('{"version":"4.0.10"}\n')

		expect(result.status).toBe(11)
		expect(result.stdout).toBe("")
	})

	it("full mode compares versions numerically, not as text", () => {
		release()

		const result = pointer('{"version":"4.0.0"}\n')

		expect(result.status).toBe(0)
		expect(result.stdout).toBe('{"version":"4.0.1"}\n')
		expect(pointer('{"version":"3.99.99"}\n').status).toBe(0)
		expect(pointer('{"version":"10.0.0"}\n').status).toBe(11)
	})

	it("invalid manifests are refused before the live version is compared", () => {
		release({ mac: "4.0.0" })

		const result = pointer('{"version":"4.0.2"}\n')

		expect(result.status).toBe(1)
		expect(result.stdout).toBe("")
		expect(result.stderr).toContain("::error::")
	})

	it("full mode with the version stored and live is the already-live re-run", () => {
		release()

		const result = pointer('{"version":"4.0.1","stagingPercentage":10}\n', "--stored")

		expect(result.status).toBe(10)
		expect(result.stdout).toBe("")
	})

	it("full mode with the version stored behind a newer live one leaves the pointer, resumed or not", () => {
		release()

		for (const flags of [["--stored"], ["--stored", "--resume"]]) {
			const result = pointer('{"version":"4.0.2"}\n', ...flags)

			expect(result.status).toBe(12)
			expect(result.stdout).toBe("")
		}
	})

	it("full mode with the version stored over an older live one after a publish leaves the pointer", () => {
		release()

		const result = pointer('{"version":"4.0.0"}\n', "--stored")

		expect(result.status).toBe(13)
		expect(result.stdout).toBe("")
	})

	it("full mode resumes a stored version over an older live one when the release was never published", () => {
		release({}, { win: 40, mac: 40 })

		const result = pointer('{"version":"4.0.0"}\n', "--stored", "--resume")

		expect(result.status).toBe(0)
		expect(result.stdout).toBe('{"version":"4.0.1","stagingPercentage":40}\n')
	})

	it("--resume leaves an already-live version alone and has no effect before the upload", () => {
		release()

		expect(pointer('{"version":"4.0.1","stagingPercentage":10}\n', "--stored", "--resume").status).toBe(10)
		expect(pointer('{"version":"4.0.0"}\n', "--resume").status).toBe(0)
		expect(pointer('{"version":"4.0.2"}\n', "--resume").status).toBe(11)
	})

	it("refuses --resume with a rollout mode", () => {
		release()

		expect(pointer('{"version":"4.0.0"}\n', "--promote", "--resume").status).toBe(1)
		expect(pointer('{"version":"4.0.2"}\n', "--rollback", "--resume").status).toBe(1)
	})

	it("full mode with the version stored and no live pointer writes the pointer", () => {
		release()

		const result = pointer("", "--stored")

		expect(result.status).toBe(0)
		expect(result.stdout).toBe('{"version":"4.0.1"}\n')
	})

	it("refuses --stored outside full mode", () => {
		release()

		expect(pointer('{"version":"4.0.2"}\n', "--rollback", "--stored").status).toBe(1)
		expect(pointer('{"version":"4.0.1"}\n', "--manifests-only", "--stored").status).toBe(1)
	})

	it("full mode replaces another live version", () => {
		release()

		const result = pointer('{"version":"4.0.0","stagingPercentage":50}\n')

		expect(result.status).toBe(0)
		expect(result.stdout).toBe('{"version":"4.0.1"}\n')
	})

	it("full mode treats an unparsable live pointer as none", () => {
		release()

		const result = pointer("not json")

		expect(result.status).toBe(0)
		expect(result.stdout).toBe('{"version":"4.0.1"}\n')
	})

	it("manifests-only rewrites the live version's pointer", () => {
		release({}, { win: 20, mac: 20 })

		const result = pointer('{"version":"4.0.1","stagingPercentage":10}\n', "--manifests-only")

		expect(result.status).toBe(0)
		expect(result.stdout).toBe('{"version":"4.0.1","stagingPercentage":20}\n')
	})

	it("manifests-only refuses a version that is not live", () => {
		release()

		const result = pointer('{"version":"4.0.2"}\n', "--manifests-only")

		expect(result.status).toBe(1)
		expect(result.stdout).toBe("")
		expect(result.stderr).toContain("::error::")
	})

	it("manifests-only refuses an unparsable or missing live pointer", () => {
		release()

		expect(pointer("not json", "--manifests-only").status).toBe(1)
		expect(pointer("", "--manifests-only").status).toBe(1)
	})

	it("rollback points at an older version", () => {
		release()

		const result = pointer('{"version":"4.0.2"}\n', "--rollback")

		expect(result.status).toBe(0)
		expect(result.stdout).toBe('{"version":"4.0.1"}\n')
	})

	it("rollback refuses the live version", () => {
		release()

		const result = pointer('{"version":"4.0.1"}\n', "--rollback")

		expect(result.status).toBe(1)
		expect(result.stdout).toBe("")
	})

	it("rollback refuses a live version older than the target", () => {
		release()

		const result = pointer('{"version":"4.0.0"}\n', "--rollback")

		expect(result.status).toBe(1)
		expect(result.stdout).toBe("")
		expect(result.stderr).toContain("::error::rollback needs a live version newer than 4.0.1")
	})

	it("rollback refuses without a live pointer", () => {
		release()

		expect(pointer("", "--rollback").status).toBe(1)
	})

	it("promote points at a version newer than the live one", () => {
		release({}, { win: 30, mac: 30 })

		const result = pointer('{"version":"4.0.0"}\n', "--promote")

		expect(result.status).toBe(0)
		expect(result.stdout).toBe('{"version":"4.0.1","stagingPercentage":30}\n')
	})

	it("promote points the feed when no pointer exists", () => {
		release()

		const result = pointer("", "--promote")

		expect(result.status).toBe(0)
		expect(result.stdout).toBe('{"version":"4.0.1"}\n')
	})

	it("promote refuses the live version and an older one", () => {
		release()

		for (const live of ['{"version":"4.0.1"}\n', '{"version":"4.0.10"}\n']) {
			const result = pointer(live, "--promote")

			expect(result.status).toBe(1)
			expect(result.stdout).toBe("")
			expect(result.stderr).toContain("::error::")
		}
	})

	it("refuses promote with another mode", () => {
		release()

		expect(pointer('{"version":"4.0.0"}\n', "--promote", "--rollback").status).toBe(1)
		expect(pointer('{"version":"4.0.0"}\n', "--promote", "--stored").status).toBe(1)
	})

	it("refuses both modes at once", () => {
		release()

		expect(pointer('{"version":"4.0.2"}\n', "--rollback", "--manifests-only").status).toBe(1)
	})

	it("refuses a directory without manifests", () => {
		writeFileSync(path.join(dir, "Filen_win.exe"), "exe")

		expect(pointer("").status).toBe(1)
	})
})
