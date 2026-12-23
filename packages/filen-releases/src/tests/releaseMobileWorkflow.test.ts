import { spawnSync } from "node:child_process"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { describe, expect, it } from "vitest"
import { job, readWorkflow, step, steps } from "./workflowText.ts"

const text = readWorkflow("release-mobile.yml")
const r2Secrets = ["R2_ACCESS_KEY_ID", "R2_SECRET_ACCESS_KEY", "CLOUDFLARE_ACCOUNT_ID"]

describe("release-mobile.yml", () => {
	it("runs only for a filen-mobile tag", () => {
		expect(text.slice(text.indexOf("\non:\n"), text.indexOf("\npermissions:"))).toBe(
			"\non:\n  push:\n    tags:\n      - 'filen-mobile@*'\n"
		)
		expect(text).not.toContain("workflow_dispatch")
	})

	it("publishes only after both builds passed, one run at a time, never cancelled", () => {
		const publish = job(text, "publish")

		expect(publish).toContain("    needs: [preflight, android, ios]\n")
		expect(publish).toMatch(/concurrency:\n\s+group: release-mobile\n\s+cancel-in-progress: false\n/)
		expect(publish).not.toContain("if: always()")
		expect(job(text, "android")).toContain("    needs: preflight\n")
		expect(job(text, "ios")).toContain("    needs: preflight\n")
	})

	it("uploads to the stores only from the publish job, each behind a check for the same build", () => {
		for (const name of ["android", "ios", "preflight"]) {
			expect(job(text, name)).not.toContain("upload-google-play")
			expect(job(text, name)).not.toContain("upload-testflight-build")
		}

		expect(step(text, "Upload to Google Play").body).toContain("if: steps.play.outputs.uploaded == 'false'")
		expect(step(text, "Upload to TestFlight").body).toContain("if: steps.testflight.outputs.uploaded == 'false'")
		expect(step(text, "Check whether Google Play already holds this build").body).toContain("storeHasBuild.ts play io.filen.app")
		expect(step(text, "Check whether TestFlight already holds this build").body).toContain("storeHasBuild.ts testflight io.filen.app")
	})

	it("gives the R2 secrets only to the R2 steps and the preflight check", () => {
		for (const { name, body } of steps(text)) {
			const allowed = ["Upload the APK to R2", "Archive the IPA on R2", "Verify publish secrets are set"].includes(name)

			for (const secret of r2Secrets) {
				expect(body.includes(`secrets.${secret}`), `${name}: ${secret}`).toBe(allowed)
			}
		}
	})

	it("stores on R2 after the GitHub read-back and publishes the release last", () => {
		const order = [
			"Upload to Google Play",
			"Upload to TestFlight",
			"Attach the APK to a draft GitHub release",
			"Check the GitHub release's APK against SHA256SUMS",
			"Upload the APK to R2",
			"Archive the IPA on R2",
			"Publish the GitHub release"
		].map(name => step(text, name).at)

		expect(order).toEqual([...order].sort((a, b) => a - b))
		expect(step(text, "Upload the APK to R2").body).toContain("uploadRelease.sh android ")
		expect(step(text, "Upload the APK to R2").body).toContain("--meta ")
		expect(step(text, "Archive the IPA on R2").body).toContain("uploadRelease.sh ios-archive ")
		expect(step(text, "Publish the GitHub release").body).toContain("--draft=false --latest=false")
		expect(step(text, "Attach the APK to a draft GitHub release").body).toContain("--draft --latest=false --verify-tag")
	})

	it.each([
		[
			"the previous mobile release",
			"echo filen-mobile@4.0.19; echo filen-desktop@4.0.20",
			"--generate-notes --notes-start-tag filen-mobile@4.0.19"
		],
		["GitHub's own choice when the lookup fails", "exit 1", "--generate-notes"]
	])("creates the draft with notes since %s", (_, list, expected) => {
		const root = mkdtempSync(path.join(tmpdir(), "attach-apk-"))

		try {
			const bin = path.join(root, "bin")
			const log = path.join(root, "gh.log")

			for (const directory of [bin, path.join(root, "release", "release-android"), path.join(root, "release", "android-store")]) {
				mkdirSync(directory, { recursive: true })
			}

			writeFileSync(path.join(root, "release", "release-android", "Filen.apk"), "apk")
			writeFileSync(path.join(root, "release", "android-store", "mapping.txt.gz"), "mapping")
			writeFileSync(
				path.join(bin, "gh"),
				`#!/usr/bin/env bash\necho "$*" >> "${log}"\ncase "$2 $*" in\nlist*) ${list} ;;\nview*--json*) echo true ;;\nview*) exit 1 ;;\nesac\n`
			)
			chmodSync(path.join(bin, "gh"), 0o755)

			const result = spawnSync("bash", ["-e", "-c", script("Attach the APK to a draft GitHub release")], {
				cwd: path.resolve(import.meta.dirname, "../../../.."),
				encoding: "utf8",
				env: {
					...process.env,
					PATH: `${bin}:${process.env["PATH"] ?? ""}`,
					RUNNER_TEMP: root,
					GITHUB_REF_NAME: "filen-mobile@4.0.21"
				}
			})

			expect(result.status, result.stderr).toBe(0)

			const calls = readFileSync(log, "utf8").split("\n")

			expect(calls.find(call => call.startsWith("release create "))?.endsWith(` ${expected}`)).toBe(true)
			expect(calls.some(call => call.startsWith("release upload "))).toBe(true)
		} finally {
			rmSync(root, { recursive: true, force: true })
		}
	})

	it("refuses a tag that does not match app.config.ts before anything builds", () => {
		expect(job(text, "preflight")).toContain("- name: Verify tag matches app version")
		expect(job(text, "android")).not.toContain("Verify tag matches app version")
	})

	it("replaces the two old publishing workflows", () => {
		expect(existsSync(new URL("../../../../.github/workflows/build-mobile-android.yml", import.meta.url))).toBe(false)
		expect(existsSync(new URL("../../../../.github/workflows/build-mobile-ios.yml", import.meta.url))).toBe(false)
	})

	// A step's run script: the "run: |" block, dedented.
	function script(name: string): string {
		const { body } = step(text, name)
		const block = body.slice(body.indexOf("run: |\n") + "run: |\n".length)

		return block
			.split("\n")
			.filter(line => line.startsWith("          ") || line === "")
			.map(line => line.slice(10))
			.join("\n")
	}

	it.each([
		["Check whether Google Play already holds this build", "android-store/android.json", '{"versionCode":420,"certificateSha256":"x"}'],
		["Check whether TestFlight already holds this build", "ios-store/ios.json", '{"buildNumber":"88"}']
	])("%s fails the job when the store check fails, never skipping the upload", (name, file, json) => {
		const root = mkdtempSync(path.join(tmpdir(), "store-check-"))

		try {
			const bin = path.join(root, "bin")
			const output = path.join(root, "output")

			spawnSync("mkdir", ["-p", bin, path.join(root, "release", "android-store"), path.join(root, "release", "ios-store")])
			writeFileSync(path.join(root, "release", file), json)
			writeFileSync(path.join(root, "release", "android-store", "app-release.aab"), "aab")
			// node: the real one for -p, a failing store check for storeHasBuild.ts.
			writeFileSync(
				path.join(bin, "node"),
				`#!/usr/bin/env bash\ncase "$*" in *storeHasBuild.ts*) echo "::error::store said 401" >&2; exit 1 ;; esac\nexec "${process.execPath}" "$@"\n`
			)
			chmodSync(path.join(bin, "node"), 0o755)
			writeFileSync(output, "")

			const result = spawnSync("bash", ["-e", "-c", script(name)], {
				encoding: "utf8",
				env: {
					...process.env,
					PATH: `${bin}:${process.env["PATH"] ?? ""}`,
					RUNNER_TEMP: root,
					GITHUB_OUTPUT: output,
					GITHUB_REF_NAME: "filen-mobile@4.0.20"
				}
			})

			expect(result.status).not.toBe(0)
			expect(readFileSync(output, "utf8")).not.toMatch(/uploaded=(?:false)?\n?$/)
		} finally {
			rmSync(root, { recursive: true, force: true })
		}
	})

	it("passes Play the AAB's sha256 so only this exact build counts as uploaded", () => {
		expect(script("Check whether Google Play already holds this build")).toContain("app-release.aab")
		expect(script("Check whether Google Play already holds this build")).toMatch(
			/storeHasBuild\.ts play io\.filen\.app "\$\{code\}" "\$\{aab\}"/
		)
	})

	it("reads aapt2's badging without a pipe that can fail on SIGPIPE, and refuses an unparsed versionCode", () => {
		const { body } = step(text, "Describe the APK")

		expect(body).not.toContain("| head")
		expect(body).toContain('[ -n "${code}" ]')
	})

	it("downloads only the artifacts publish needs", () => {
		const { body } = step(text, "Download the builds")

		expect(body).toContain("pattern: '{release-android,android-store,release-ios,ios-store}'")
		expect(body).toContain("merge-multiple: false")
	})

	it("keeps the build-time key out of the publish job and the GitHub token out of third-party actions", () => {
		expect(text.slice(0, text.indexOf("\njobs:\n"))).not.toContain("EXPO_PUBLIC_SECURE_STORE_UNSECURE_FALLBACK_ENCRYPTION_KEY")
		expect(job(text, "android")).toContain(
			"EXPO_PUBLIC_SECURE_STORE_UNSECURE_FALLBACK_ENCRYPTION_KEY: ${{ secrets.SECURE_STORE_UNSECURE_FALLBACK_ENCRYPTION_KEY }}"
		)
		expect(job(text, "ios")).toContain(
			"EXPO_PUBLIC_SECURE_STORE_UNSECURE_FALLBACK_ENCRYPTION_KEY: ${{ secrets.SECURE_STORE_UNSECURE_FALLBACK_ENCRYPTION_KEY }}"
		)
		expect(job(text, "publish")).not.toContain("EXPO_PUBLIC_SECURE_STORE_UNSECURE_FALLBACK_ENCRYPTION_KEY")

		for (const { name, body } of steps(job(text, "publish"))) {
			expect(body.includes("GH_TOKEN"), name).toBe(/\bgh release\b/.test(body))
		}
	})
})
