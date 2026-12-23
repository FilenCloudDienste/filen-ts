import { readdirSync, readFileSync } from "node:fs"
import { describe, expect, it } from "vitest"
import { DESKTOP_FEED_URL, RELEASES_BUCKET } from "../layout.ts"
import { job, step, steps } from "./workflowText.ts"

// Text checks on the desktop release and rollout workflows and the upload seam they share: R2 is the feed's only
// upload target, and every read-back targets the R2 feed.

function read(path: string): string {
	return readFileSync(new URL(path, import.meta.url), "utf8")
}

const workflows = {
	release: read("../../../../.github/workflows/release-desktop.yml"),
	rollout: read("../../../../.github/workflows/rollout-desktop.yml")
}
const seam = read("../../../filen-desktop/scripts/uploadFeed.sh")
const r2Secrets = ["R2_ACCESS_KEY_ID", "R2_SECRET_ACCESS_KEY", "CLOUDFLARE_ACCOUNT_ID"]

function seamStep(text: string): { body: string; at: number } {
	const found = steps(text).filter(candidate => candidate.body.includes("bash packages/filen-desktop/scripts/uploadFeed.sh "))

	expect(found).toHaveLength(1)

	return found[0] ?? { body: "", at: -1 }
}

function verifySteps(text: string): { body: string; at: number }[] {
	return steps(text).filter(candidate => candidate.body.includes("node packages/filen-desktop/scripts/verifyFeed.ts "))
}

describe.each(Object.entries(workflows))("%s-desktop.yml", (_, text) => {
	it("names the layout bucket", () => {
		expect(/^ {2}RELEASES_BUCKET: (\S+)$/m.exec(text)?.[1]).toBe(RELEASES_BUCKET)
	})

	it("names the layout feed once, as DESKTOP_FEED_URL", () => {
		expect([...text.matchAll(/^ {2}DESKTOP_FEED_URL: (\S+)$/gm)].map(match => match[1])).toEqual([DESKTOP_FEED_URL])
		expect(text).not.toContain("DESKTOP_R2_FEED_URL")
	})

	it("checks out the seam, the release rules and the upload plan", () => {
		const checkout = /sparse-checkout: \|\n((?: {12}\S+\n)+)/.exec(text)?.[1] ?? ""

		expect(checkout.split("\n").map(line => line.trim())).toEqual(
			expect.arrayContaining(["packages/filen-desktop/scripts", "packages/filen-releases"])
		)
		expect(checkout).not.toContain("packages/filen-shared")
	})

	it("passes the R2 secrets to the seam", () => {
		const { body } = seamStep(text)

		for (const secret of r2Secrets) {
			expect(body).toContain(`${secret}: \${{ secrets.${secret} }}`)
		}
	})

	it("reads the R2 feed back once, after the upload", () => {
		const verify = verifySteps(text)

		expect(verify).toHaveLength(1)
		expect(verify[0]?.body).toContain('"${DESKTOP_FEED_URL}"')
		expect(verify[0]?.at).toBeGreaterThan(seamStep(text).at)
	})

	it("never names the CDN", () => {
		expect(text).not.toContain("DESKTOP_FEED_UPLOAD_URL")
		expect(text).not.toContain("DESKTOP_FEED_UPLOAD_TOKEN")
		expect(text).not.toContain("cdn.filen.io")
	})
})

describe("release-desktop.yml", () => {
	const text = workflows.release

	it("checks the R2 secrets in preflight", () => {
		const { body } = step(text, "Verify signing and upload secrets are set")
		const loop = /for name in (.+); do/.exec(body)?.[1]?.split(" ") ?? []

		for (const secret of r2Secrets) {
			expect(body).toContain(`${secret}: \${{ secrets.${secret} }}`)
			expect(loop).toContain(secret)
		}
	})

	it("hashes, attaches, uploads and reads back before the release goes public", () => {
		const order = [
			step(text, "Write SHA256SUMS").at,
			step(text, "Refuse a rebuild of a stored or published version").at,
			step(text, "Attach artifacts to a draft GitHub release").at,
			seamStep(text).at,
			verifySteps(text)[0]?.at ?? -1,
			step(text, "Verify SHA256SUMS on R2").at,
			step(text, "Publish the GitHub release").at
		]

		expect(order.every(at => at >= 0)).toBe(true)
		expect(order).toEqual([...order].sort((a, b) => a - b))
	})

	it("reads the served manifests back only when this run wrote the pointer", () => {
		expect(verifySteps(text)[0]?.body).toContain("if: steps.feed.outputs.pointer == 'written'")
		expect(verifySteps(text)[0]?.body).toContain('"${DESKTOP_FEED_URL}" --manifests-only')
	})

	it("never marks the release Latest", () => {
		const { body } = step(text, "Publish the GitHub release")

		expect(body).toContain("--draft=false --latest=false")
	})

	it("records whether the release was published before touching it, and resumes only a draft", () => {
		const check = step(text, "Check whether the GitHub release is already published")

		expect(check.at).toBeLessThan(step(text, "Attach artifacts to a draft GitHub release").at)
		expect(check.body).toContain("id: release")
		expect(check.body).toContain("true) published=false ;;")
		expect(check.body).toContain("false) published=true ;;")

		const { body } = seamStep(text)

		expect(body).toContain("PUBLISHED: ${{ steps.release.outputs.published }}")
		expect(body).toContain('if [ "${PUBLISHED}" = "false" ]; then\n            args+=(--resume)')
	})

	it("reads every stored file back from the version's own directory on R2, whatever the pointer", () => {
		const { body } = step(text, "Verify SHA256SUMS on R2")

		expect(body).not.toContain("if:")
		expect(body).toContain('base="${DESKTOP_FEED_URL%latest/}releases/${GITHUB_REF_NAME#filen-desktop@}/"')
		expect(body).toContain('"${fetch[@]}" "${base}SHA256SUMS" | cmp - release/SHA256SUMS')
		expect(body).toContain("done < <(sed -E 's/^[0-9a-f]{64} [ *]//' release/SHA256SUMS)")
		expect(body).toContain("sha256sum --strict -c ../release/SHA256SUMS")
		expect(text).not.toContain("${DESKTOP_FEED_URL}SHA256SUMS")
	})

	it("refuses a rebuild against the stored and the published SHA256SUMS before attaching anything", () => {
		const { body } = step(text, "Refuse a rebuild of a stored or published version")

		expect(body).toContain("PUBLISHED: ${{ steps.release.outputs.published }}")
		expect(body).toContain('url="${DESKTOP_FEED_URL%latest/}releases/${GITHUB_REF_NAME#filen-desktop@}/SHA256SUMS"')
		expect(body).toContain('if ! cmp -s "${stored}" release/SHA256SUMS; then')
		expect(body).toContain("404) ;;")
		expect(body).toContain('if [ "${PUBLISHED}" = "true" ]; then')
		expect(body).toContain('if ! cmp -s "${RUNNER_TEMP}/published-SHA256SUMS" release/SHA256SUMS; then')
		expect(body.match(/exit 1/g)).toHaveLength(3)
	})

	// Each build uploads its files split per e2e entry (packages/filen-desktop/scripts/releaseArtifacts.ts), every file in
	// exactly one artifact: merged, they are the build's whole output.
	it("publishes the three signed builds only, never the e2e's artifacts of the same run", () => {
		const { body } = step(text, "Download artifacts")

		expect(body).toContain("pattern: desktop-{mac,windows,linux}*\n")
		expect(body).toContain("merge-multiple: true\n")
		expect(body).not.toMatch(/pattern: desktop-\*/)

		for (const os of ["mac", "windows", "linux"]) {
			const build = job(text, os)

			expect(build, os).toContain(
				`uses: ./.github/actions/release-artifacts\n        with:\n          kind: desktop\n          os: ${os}\n          dir: packages/filen-desktop/release\n          retention-days: 7\n`
			)
			expect(build, os).not.toContain("uses: actions/upload-artifact@")
		}
	})

	// The invariant: publish only after a green e2e of exactly the artifacts being published.
	it("publishes after its own e2e passed, or a green candidate run of exactly these artifacts", () => {
		const publish = job(text, "publish")
		const gate = step(text, "Require a green e2e of these artifacts")

		expect(publish).toContain(
			"if: ${{ !cancelled() && needs.mac.result == 'success' && needs.windows.result == 'success' && needs.linux.result == 'success' && (needs.e2e.result == 'success' || needs.e2e.result == 'failure') }}"
		)
		expect(publish).toMatch(/ {4}permissions:\n {6}contents: write\n {6}actions: read\n/)
		expect(gate.at).toBeLessThan(step(text, "Download artifacts").at)
		expect(gate.at).toBeLessThan(step(text, "Attach artifacts to a draft GitHub release").at)
		expect(gate.body).toContain("E2E_RESULT: ${{ needs.e2e.result }}")
		expect(gate.body).toContain('if [ "${E2E_RESULT}" = success ]; then')
		expect(gate.body).toContain('bash packages/filen-desktop/scripts/candidateArtifacts.sh "${GITHUB_RUN_ID}"')
		expect(gate.body).toContain('name="desktop-e2e-candidate-${GITHUB_RUN_ID}"')
		// Only a green dispatch of desktop-e2e.yml on this repository's main, whose record equals this run's.
		expect(gate.body).toContain("[.path, .event, .head_branch, .head_repository.full_name, .conclusion] | @tsv")
		expect(gate.body).toContain(
			'"$(printf \'%s\\t%s\\t%s\\t%s\\t%s\' .github/workflows/desktop-e2e.yml workflow_dispatch main "${GITHUB_REPOSITORY}" success)"'
		)
		expect(gate.body).toContain('if cmp -s "${RUNNER_TEMP}/tested.json" "${RUNNER_TEMP}/held.json"; then')
		expect(gate.body.match(/exit 0/g)).toHaveLength(2)
		// Fails closed: the last command.
		expect(gate.body).toMatch(/\n {10}exit 1\n(?: {6}#.*\n)*$/)
	})

	it("grants its e2e reading Actions only", () => {
		expect(job(text, "e2e")).toMatch(/ {4}permissions:\n {6}contents: read\n {6}actions: read\n {4}uses: /)
		expect(text).not.toContain("actions: write")
	})

	// "Re-run failed jobs" days later still finds what a re-run job downloads, and a candidate run the signed builds.
	it("keeps every artifact for the re-run window", () => {
		const retention = [...text.matchAll(/retention-days: (\S+)/g)].map(match => match[1])

		expect(retention.length).toBeGreaterThan(4)
		expect(retention.every(days => days === "7")).toBe(true)
	})

	it("never replaces a published release's assets", () => {
		const { body } = step(text, "Attach artifacts to a draft GitHub release")

		expect(body).toContain("if: steps.release.outputs.published != 'true'")
		expect(text.match(/gh release upload /g)).toHaveLength(1)
	})
})

describe("rollout-desktop.yml", () => {
	const text = workflows.rollout

	it("checks the R2 secrets", () => {
		const { body } = step(text, "Verify the R2 secrets are set")
		const loop = /for name in (.+); do/.exec(body)?.[1]?.split(" ") ?? []

		expect(loop).toEqual(r2Secrets)
	})

	it("reads the live feed from R2 in rollout.ts", () => {
		const rollout = steps(text).filter(candidate => candidate.body.includes("node packages/filen-desktop/scripts/rollout.ts "))

		expect(rollout).toHaveLength(1)
		expect(rollout[0]?.body).toContain('"${DESKTOP_FEED_URL}"')
	})

	it("offers every rollout mode and maps rollback and promote to their seam flags", () => {
		const options = /options:\n((?: {10}- \S+\n)+)/.exec(text)?.[1] ?? ""

		expect(
			options
				.split("\n")
				.map(line => line.replace("- ", "").trim())
				.filter(Boolean)
		).toEqual(["percentage", "pause", "rollback", "promote"])

		const { body } = seamStep(text)

		expect(body).toContain('if [ "${MODE}" = "rollback" ] || [ "${MODE}" = "promote" ]; then')
		expect(body).toContain('flag="--${MODE}"')
	})

	it("takes every mode's manifests from their stored copies on R2, never from the GitHub release", () => {
		const { body } = step(text, "Download the version's manifests")

		expect(body).toContain('run: node packages/filen-desktop/scripts/storedManifests.ts manifests "${DESKTOP_FEED_URL}" "${VERSION}"')
		expect(text).not.toMatch(/\bgh release\b/)
		expect(text).not.toContain("GH_TOKEN")
	})

	it("checks only the manifests after rewriting the pointer", () => {
		expect(verifySteps(text)[0]?.body).toContain('"${DESKTOP_FEED_URL}" --manifests-only')
	})
})

describe("uploadFeed.sh", () => {
	it("plans the pointer, then the files, and writes the pointer last", () => {
		const pointer = seam.indexOf('uploadPlan.ts" pointer')
		const files = seam.indexOf('uploadPlan.ts" files')
		const write = seam.indexOf('"s3://${RELEASES_BUCKET}/desktop/current.json"')

		expect(pointer).toBeGreaterThan(-1)
		expect(files).toBeGreaterThan(pointer)
		expect(write).toBeGreaterThan(files)
		expect(seam.lastIndexOf("s3://")).toBe(write + 1)
	})

	it("accepts the rollout flags", () => {
		expect(seam).toContain('usage="usage: uploadFeed.sh <dir> <version> [--resume | --manifests-only | --rollback | --promote]"')
		expect(seam).toContain('--promote) mode="promote" ;;')
	})

	it("requires the R2 environment", () => {
		expect(seam).toContain("for name in R2_ACCESS_KEY_ID R2_SECRET_ACCESS_KEY CLOUDFLARE_ACCOUNT_ID RELEASES_BUCKET; do")
	})

	it("has no CDN upload", () => {
		expect(seam).not.toContain("DESKTOP_FEED_UPLOAD_URL")
		expect(seam).not.toContain("DESKTOP_FEED_UPLOAD_TOKEN")
		expect(seam).not.toContain("cdn.filen.io")
	})
})

// No release this repository makes takes GitHub's Latest or Pre-release badge.
describe("every workflow's GitHub releases", () => {
	const dir = new URL("../../../../.github/workflows/", import.meta.url)
	const files = readdirSync(dir).filter(name => name.endsWith(".yml"))

	it("creates and edits releases with --latest=false and never as a prerelease", () => {
		for (const name of files) {
			const text = readFileSync(new URL(name, dir), "utf8")

			// A command continued over lines with a trailing backslash is one command.
			for (const [command] of text.replace(/\\\n\s*/g, " ").matchAll(/\bgh release (?:create|edit) [^\n]*/g)) {
				expect(command, `${name}: ${command}`).toContain("--latest=false")
				expect(command, `${name}: ${command}`).not.toMatch(/--prerelease(?!=false)/)
			}
		}
	})

	// Without a start tag GitHub compares with the repository's previous release, which is usually another product's.
	it("generates notes only since the same product's previous release", () => {
		const generating: string[] = []

		for (const name of files) {
			const text = readFileSync(new URL(name, dir), "utf8").replace(/\\\n\s*/g, " ")

			for (const { name: stepName, body } of steps(text)) {
				if (!body.includes("--generate-notes")) {
					continue
				}

				generating.push(name)

				const lookup = body.indexOf(
					'\n            prev="$(bash packages/filen-releases/scripts/previousRelease.sh "${GITHUB_REF_NAME}")" || prev=""\n'
				)
				const missing = body.indexOf('\n          if ! gh release view "${GITHUB_REF_NAME}" ')

				expect(missing, `${name}: ${stepName}`).toBeGreaterThan(-1)
				expect(lookup, `${name}: ${stepName}`).toBeGreaterThan(missing)
				expect(body.indexOf("gh release create ")).toBeGreaterThan(lookup)

				for (const [command] of body.matchAll(/\bgh release create [^\n]*/g)) {
					expect(command, `${name}: ${command}`).toContain('--generate-notes ${prev:+--notes-start-tag "${prev}"}')
				}
			}
		}

		expect(generating.sort()).toEqual(["release-desktop.yml", "release-mobile.yml"])
	})
})
