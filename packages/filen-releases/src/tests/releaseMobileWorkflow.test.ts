import { existsSync } from "node:fs"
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

	it("refuses a tag that does not match app.config.ts before anything builds", () => {
		expect(job(text, "preflight")).toContain("- name: Verify tag matches app version")
		expect(job(text, "android")).not.toContain("Verify tag matches app version")
	})

	it("replaces the two old publishing workflows", () => {
		expect(existsSync(new URL("../../../../.github/workflows/build-mobile-android.yml", import.meta.url))).toBe(false)
		expect(existsSync(new URL("../../../../.github/workflows/build-mobile-ios.yml", import.meta.url))).toBe(false)
	})
})
