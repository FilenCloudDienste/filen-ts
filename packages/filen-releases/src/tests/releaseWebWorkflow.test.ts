import { describe, expect, it } from "vitest"
import { job, readWorkflow, step, steps } from "./workflowText.ts"

const text = readWorkflow("release-web.yml")
const r2Secrets = ["R2_ACCESS_KEY_ID", "R2_SECRET_ACCESS_KEY", "CLOUDFLARE_ACCOUNT_ID"]

describe("release-web.yml", () => {
	it("archives only after the deploy, in its own job so a failed archive re-runs alone", () => {
		expect(job(text, "archive")).toContain("    needs: release-web\n")
		expect(step(text, "Upload the deployed build").at).toBeLessThan(step(text, "Deploy").at)
		expect(step(text, "Bundle the server Worker").at).toBeLessThan(step(text, "Deploy").at)
	})

	it("packs a reproducible tarball of the static assets and the server Worker", () => {
		const { body } = step(text, "Pack the archive")

		expect(body).toContain("tar --sort=name --mtime='@0' --owner=0 --group=0 --numeric-owner -cf - dist worker | gzip -n > ")
		expect(step(text, "Bundle the server Worker").body).toContain(
			'wrangler deploy --dry-run --outdir "${RUNNER_TEMP}/web-release/bundle" --env=""'
		)
	})

	it("stores the archive through the upload seam with the R2 secrets in that step only", () => {
		expect(step(text, "Archive on R2").body).toContain("bash packages/filen-releases/scripts/uploadRelease.sh web-archive ")

		for (const { name, body } of steps(text)) {
			for (const secret of r2Secrets.filter(secret => secret !== "CLOUDFLARE_ACCOUNT_ID")) {
				expect(body.includes(`secrets.${secret}`), `${name}: ${secret}`).toBe(name === "Archive on R2")
			}
		}

		expect(step(text, "Deploy").body).toContain("secrets.CLOUDFLARE_WORKERS_DEPLOY_TOKEN")
		expect(job(text, "archive")).not.toContain("CLOUDFLARE_WORKERS_DEPLOY_TOKEN")
	})

	it("keeps the deployed build as long as the mobile builds, so a failed archive can be re-run later", () => {
		expect(step(text, "Upload the deployed build").body).toContain("retention-days: 90")
	})
})
