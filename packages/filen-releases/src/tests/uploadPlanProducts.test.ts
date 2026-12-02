import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { afterEach, beforeEach, describe, expect, it } from "vitest"

const script = fileURLToPath(new URL("../../scripts/uploadPlan.ts", import.meta.url))
const SUM = "ab".repeat(32)
const CERT = "0123456789abcdef".repeat(4)

let root: string
let dir: string

function run(...args: string[]): { status: number | null; stdout: string; stderr: string } {
	const result = spawnSync(process.execPath, [script, ...args], { encoding: "utf8" })

	return { status: result.status, stdout: result.stdout, stderr: result.stderr }
}

function write(name: string, text: string, inside = dir): string {
	const file = path.join(inside, name)

	writeFileSync(file, text)

	return file
}

beforeEach(() => {
	root = mkdtempSync(path.join(tmpdir(), "upload-plan-products-"))
	dir = path.join(root, "release")
	mkdirSync(dir)
})

afterEach(() => {
	rmSync(root, { recursive: true, force: true })
})

describe("product-files", () => {
	it("plans SHA256SUMS then the artifact for each product", () => {
		for (const [product, artifact, key] of [
			["android", "Filen.apk", "android/releases/4.0.20/"],
			["ios-archive", "Filen.ipa", "archive/ios/4.0.20/"],
			["web-archive", "filen-web.tar.gz", "archive/web/4.0.20/"]
		] as const) {
			rmSync(dir, { recursive: true, force: true })
			mkdirSync(dir)
			write(artifact, "bytes")
			write("SHA256SUMS", `${SUM}  ${artifact}\n`)

			const result = run("product-files", product, dir, "4.0.20")

			expect(result.status, result.stderr).toBe(0)
			expect(result.stdout.split("\n")[0]).toBe(`SHA256SUMS\t${key}SHA256SUMS\ttext/plain; charset=utf-8`)
			expect(result.stdout.split("\n")[1]?.startsWith(`${artifact}\t${key}${artifact}\t`)).toBe(true)
		}
	})

	it("refuses anything but SHA256SUMS and the artifact", () => {
		write("Filen.apk", "apk")
		write("SHA256SUMS", `${SUM}  Filen.apk\n`)
		write("android.json", "{}")

		expect(run("product-files", "android", dir, "4.0.20").status).toBe(1)
	})

	it("refuses sums that do not list exactly the artifact", () => {
		write("Filen.apk", "apk")

		for (const sums of ["", `${SUM}  Other.apk\n`, `${SUM}  Filen.apk\n${SUM}  Extra\n`, `${SUM.slice(1)}  Filen.apk\n`]) {
			write("SHA256SUMS", sums)
			expect(run("product-files", "android", dir, "4.0.20").status, JSON.stringify(sums)).toBe(1)
		}
	})

	it("refuses an unknown product or a prerelease version", () => {
		write("Filen.apk", "apk")
		write("SHA256SUMS", `${SUM}  Filen.apk\n`)

		expect(run("product-files", "desktop", dir, "4.0.20").status).toBe(1)
		expect(run("product-files", "android", dir, "4.0.20-rc.1").status).toBe(1)
	})
})

describe("android-pointer", () => {
	function pointer(liveText: string, meta = `{"versionCode":420,"certificateSha256":"${CERT}"}`): ReturnType<typeof run> {
		return run("android-pointer", "4.0.20", "--meta", write("android.json", meta, root), "--live", write("live.json", liveText, root))
	}

	it("prints the pointer to write when none is live", () => {
		const result = pointer("")

		expect(result.status, result.stderr).toBe(0)
		expect(result.stdout).toBe(`{"version":"4.0.20","versionCode":420,"certificateSha256":"${CERT}"}\n`)
	})

	it("points at the version when an older one is live", () => {
		expect(pointer(`{"version":"4.0.19","versionCode":419,"certificateSha256":"${CERT}"}`).status).toBe(0)
	})

	it("leaves the pointer when a newer version is live", () => {
		const result = pointer(`{"version":"4.0.21","versionCode":421,"certificateSha256":"${CERT}"}`)

		expect(result.status).toBe(11)
		expect(result.stdout).toBe("")
	})

	it("keeps the pointer when the version is already live", () => {
		expect(pointer(`{"version":"4.0.20","versionCode":420,"certificateSha256":"${CERT}"}`).status).toBe(10)
	})

	it("refuses bad metadata", () => {
		expect(pointer("", `{"versionCode":420,"certificateSha256":"${CERT}","extra":1}`).status).toBe(1)
		expect(pointer("", `{"versionCode":420,"certificateSha256":"${CERT.toUpperCase()}"}`).status).toBe(1)
		expect(pointer("", `{"versionCode":0,"certificateSha256":"${CERT}"}`).status).toBe(1)
		expect(pointer("", "{").status).toBe(1)
	})
})
