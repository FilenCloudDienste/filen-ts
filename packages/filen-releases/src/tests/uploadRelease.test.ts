import { spawnSync } from "node:child_process"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { createHash } from "node:crypto"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { afterEach, beforeEach, describe, expect, it } from "vitest"

const script = fileURLToPath(new URL("../../scripts/uploadRelease.sh", import.meta.url))
const CERT = "0123456789abcdef".repeat(4)

// A stand-in for the AWS CLI calls the seam makes, storing objects under $BUCKET_DIR and logging each call.
const STUB = `#!/usr/bin/env bash
set -euo pipefail
echo "$*" | sed -E 's/--endpoint-url [^ ]+ //' >> "$BUCKET_DIR.log"
store() { printf '%s' "$BUCKET_DIR/$1"; }
if [ "$1 $2" = "s3api head-object" ] || [ "$1 $2" = "s3api get-object" ]; then
	key="" out=""
	shift 2
	while [ "$#" -gt 0 ]; do
		case "$1" in --key) key="$2"; shift 2 ;; --endpoint-url|--bucket) shift 2 ;; *) out="$1"; shift ;; esac
	done
	[ -f "$(store "$key")" ] || { echo "An error occurred (404) when calling: Not Found" >&2; exit 254; }
	[ -z "$out" ] || cp "$(store "$key")" "$out"
	exit 0
fi
if [ "$1 $2" = "s3 cp" ]; then
	n=$#
	src="\${@:$((n - 1)):1}" dst="\${@:$n:1}"
	if [[ "$src" == s3://* ]]; then cp "$(store "\${src#s3://*/}")" "$dst"; else mkdir -p "$(dirname "$(store "\${dst#s3://*/}")")"; cp "$src" "$(store "\${dst#s3://*/}")"; fi
	exit 0
fi
echo "unexpected aws $*" >&2
exit 2
`

let root: string
let bucket: string
let bin: string

function sha(text: string): string {
	return createHash("sha256").update(text).digest("hex")
}

function release(name: string, artifact: string, bytes: string): string {
	const dir = path.join(root, name)

	mkdirSync(dir, { recursive: true })
	writeFileSync(path.join(dir, artifact), bytes)
	writeFileSync(path.join(dir, "SHA256SUMS"), `${sha(bytes)}  ${artifact}\n`)

	return dir
}

function run(args: string[], env: Record<string, string> = {}): { status: number | null; stderr: string; stdout: string } {
	const result = spawnSync("bash", [script, ...args], {
		encoding: "utf8",
		env: {
			...process.env,
			PATH: `${bin}:${process.env["PATH"] ?? ""}`,
			BUCKET_DIR: bucket,
			R2_ACCESS_KEY_ID: "id",
			R2_SECRET_ACCESS_KEY: "secret",
			CLOUDFLARE_ACCOUNT_ID: "account",
			RELEASES_BUCKET: "filen-releases",
			...env
		}
	})

	return { status: result.status, stderr: result.stderr, stdout: result.stdout }
}

function meta(): string {
	const file = path.join(root, "android.json")

	writeFileSync(file, `{"versionCode":420,"certificateSha256":"${CERT}"}`)

	return file
}

function stored(key: string): string | null {
	const file = path.join(bucket, key)

	return existsSync(file) ? readFileSync(file, "utf8") : null
}

function calls(): string[] {
	return existsSync(`${bucket}.log`) ? readFileSync(`${bucket}.log`, "utf8").trim().split("\n") : []
}

beforeEach(() => {
	root = mkdtempSync(path.join(tmpdir(), "upload-release-"))
	bucket = path.join(root, "bucket")
	bin = path.join(root, "bin")
	mkdirSync(bucket)
	mkdirSync(bin)
	writeFileSync(path.join(bin, "aws"), STUB)
	chmodSync(path.join(bin, "aws"), 0o755)
})

afterEach(() => {
	rmSync(root, { recursive: true, force: true })
})

describe("uploadRelease.sh", () => {
	it("uploads SHA256SUMS then the APK, reads them back, then writes the pointer", () => {
		const result = run(["android", release("r", "Filen.apk", "apk"), "4.0.20", "--meta", meta()])

		expect(result.status, result.stderr).toBe(0)
		expect(stored("android/releases/4.0.20/Filen.apk")).toBe("apk")
		expect(stored("android/current.json")).toBe(`{"version":"4.0.20","versionCode":420,"certificateSha256":"${CERT}"}\n`)

		const log = calls()
		const at = (pattern: string): number => log.findIndex(line => line.includes(pattern))

		expect(at("android/releases/4.0.20/SHA256SUMS")).toBeLessThan(at("Filen.apk s3://"))
		expect(at("s3://filen-releases/android/releases/4.0.20/Filen.apk ")).toBeGreaterThan(at("Filen.apk s3://"))
		expect(log.at(-1)).toContain("s3://filen-releases/android/current.json")
	})

	it("archives the IPA and the web build without any pointer", () => {
		expect(run(["ios-archive", release("i", "Filen.ipa", "ipa"), "4.0.20"]).status).toBe(0)
		expect(run(["web-archive", release("w", "filen-web.tar.gz", "tgz"), "1.2.3"]).status).toBe(0)
		expect(stored("archive/ios/4.0.20/Filen.ipa")).toBe("ipa")
		expect(stored("archive/web/1.2.3/filen-web.tar.gz")).toBe("tgz")
		expect(calls().some(line => line.includes("current.json"))).toBe(false)
	})

	it("uploads nothing on a re-run of the same build", () => {
		const dir = release("r", "Filen.apk", "apk")

		expect(run(["android", dir, "4.0.20", "--meta", meta()]).status).toBe(0)
		rmSync(`${bucket}.log`)

		const again = run(["android", dir, "4.0.20", "--meta", meta()])

		expect(again.status, again.stderr).toBe(0)
		expect(calls().some(line => line.startsWith("s3 cp") && line.includes(`${dir}/`))).toBe(false)
	})

	it("reads back a stored version on a re-run and never points at bytes that do not match", () => {
		const dir = release("r", "Filen.apk", "apk")

		expect(run(["android", dir, "4.0.20", "--meta", meta()]).status).toBe(0)
		rmSync(path.join(bucket, "android/current.json"))
		writeFileSync(path.join(bucket, "android/releases/4.0.20/Filen.apk"), "corrupted")

		const again = run(["android", dir, "4.0.20", "--meta", meta()])

		expect(again.status).toBe(1)
		expect(again.stderr).toContain("::error::")
		expect(stored("android/current.json")).toBeNull()
	})

	it("refuses a rebuild with different bytes and keeps the stored version", () => {
		expect(run(["ios-archive", release("a", "Filen.ipa", "ipa"), "4.0.20"]).status).toBe(0)

		const rebuild = run(["ios-archive", release("b", "Filen.ipa", "other ipa"), "4.0.20"])

		expect(rebuild.status).toBe(1)
		expect(rebuild.stderr).toContain("::error::")
		expect(stored("archive/ios/4.0.20/Filen.ipa")).toBe("ipa")
	})

	it("leaves the pointer when a newer version is live", () => {
		mkdirSync(path.join(bucket, "android"), { recursive: true })
		writeFileSync(path.join(bucket, "android/current.json"), `{"version":"4.0.21","versionCode":421,"certificateSha256":"${CERT}"}\n`)

		const result = run(["android", release("r", "Filen.apk", "apk"), "4.0.20", "--meta", meta()])

		expect(result.status, result.stderr).toBe(0)
		expect(stored("android/releases/4.0.20/Filen.apk")).toBe("apk")
		expect(stored("android/current.json")).toContain('"4.0.21"')
	})

	it("refuses before any request when R2 settings are missing or the arguments are wrong", () => {
		const dir = release("r", "Filen.apk", "apk")

		expect(run(["android", dir, "4.0.20", "--meta", meta()], { RELEASES_BUCKET: "" }).status).toBe(1)
		expect(run(["android", dir, "4.0.20"]).status).toBe(1)
		expect(run(["ios-archive", release("i", "Filen.ipa", "ipa"), "4.0.20", "--meta", meta()]).status).toBe(1)
		expect(run(["desktop", dir, "4.0.20"]).status).toBe(1)
		expect(calls()).toEqual([])
	})
})
