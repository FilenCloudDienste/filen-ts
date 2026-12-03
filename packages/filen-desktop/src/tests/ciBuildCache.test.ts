import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"

// The Cloud Files helper and the File Provider extension are built once per pin and build inputs and reused by every
// workflow that packages them: cached from main only, taken only through their stamps, never holding a secret.
const read = (file: string) => readFileSync(fileURLToPath(new URL(`../../../../${file}`, import.meta.url)), "utf8")
const workflows = {
	release: read(".github/workflows/release-desktop.yml"),
	e2e: read(".github/workflows/desktop-e2e.yml"),
	build: read(".github/workflows/build-desktop.yml")
}
const helper = read(".github/actions/cloud-files-helper/action.yml")
const provider = read(".github/actions/file-provider/action.yml")
const job = (source: string, name: string) => {
	const jobs = source.slice(source.indexOf("\njobs:\n"))
	const start = jobs.search(new RegExp(`^ {2}${name}:$`, "m"))
	const rest = jobs.slice(start + 1)
	const next = rest.search(/^ {2}[\w-]+:$/m)

	return start === -1 ? "" : next === -1 ? jobs.slice(start) : jobs.slice(start, start + 1 + next)
}
const actionStep = (source: string, name: string) => {
	const start = source.indexOf(`    - name: ${name}\n`)

	return start === -1
		? ""
		: source.slice(start, source.indexOf("\n    - name:", start + 1) === -1 ? undefined : source.indexOf("\n    - name:", start + 1))
}

describe.each([
	["cloud-files-helper", helper],
	["file-provider", provider]
])("the %s action", (_, text) => {
	it("saves its caches from main only, and only what a miss built", () => {
		const saves = text.split("\n    - name: ").filter(body => body.includes("uses: actions/cache/save@"))

		expect(saves.length).toBeGreaterThan(1)

		for (const body of saves) {
			expect(body).toMatch(/\n {6}if: steps\.\w+\.outputs\.cache-hit != 'true' && .*github\.ref == 'refs\/heads\/main'\n/)
		}

		expect(text).not.toMatch(/uses: actions\/cache@/)
	})

	it("holds no secret and pins every action to a commit", () => {
		expect(text).not.toContain("secrets.")
		expect(text).not.toMatch(/CSC_|AZURE_|APPLE_/)

		for (const [, ref] of text.matchAll(/uses: [\w./-]+@(\S+)/g)) {
			expect(ref).toMatch(/^[0-9a-f]{40}$/)
		}
	})
})

describe("the Cloud Files helper", () => {
	it("is keyed by the filen-rs pin and the blobs of what builds it", () => {
		const key = actionStep(helper, "Key the Cloud Files helper by the filen-rs pin and what builds it")

		expect(key).toContain('pin="$(git rev-parse HEAD:packages/filen-desktop/filen-rs)"')

		for (const file of [
			".github/actions/cloud-files-helper/action.yml",
			"packages/filen-desktop/scripts/buildCloudFiles.ts",
			"packages/filen-desktop/scripts/buildDragAddon.ts",
			"packages/filen-desktop/scripts/nativeArch.ts"
		]) {
			expect(key).toContain(`HEAD:${file}`)
		}

		expect(key).toContain('echo "FILEN_DESKTOP_CLOUD_FILES_COMMIT=${pin}" >> "${GITHUB_ENV}"')
		expect(key).toContain('echo "key=cloud-files-helper-v1-${ARCH}-${pin}-${inputs}" >> "${GITHUB_OUTPUT}"')
	})

	it("builds only on a miss, and hands either on only after it starts and its stamp names the pin", () => {
		for (const name of [
			"Check out filen-rs for Filen in File Explorer",
			"Set up Rust for Filen in File Explorer",
			"Install build tools for heif-decoder's vendored dav1d",
			"Restore the Cloud Files helper's Cargo",
			"Build the Cloud Files helper",
			"Stage the Cloud Files helper with its stamp"
		]) {
			expect(actionStep(helper, name), name).toContain("      if: steps.helper.outputs.cache-hit != 'true'")
		}

		const handOff = actionStep(helper, "Hand the Cloud Files helper to the packaging steps")

		expect(handOff).not.toContain("      if:")
		expect(handOff.indexOf('node scripts/buildCloudFiles.ts "--check=${exe}"')).toBeGreaterThan(-1)
		expect(handOff.indexOf('node scripts/buildCloudFiles.ts "--check=${exe}"')).toBeLessThan(
			handOff.indexOf('node scripts/buildCloudFiles.ts "--arch=${ARCH}"')
		)
		expect(handOff.indexOf('node scripts/buildCloudFiles.ts "--arch=${ARCH}"')).toBeLessThan(
			handOff.indexOf('echo "${variable}=${exe}" >> "${GITHUB_ENV}"')
		)
		expect(helper.indexOf("name: Restore the Cloud Files helper\n")).toBeLessThan(
			helper.indexOf("name: Build the Cloud Files helper\n")
		)
	})

	it("is built or restored through the action wherever a workflow packages or checks it", () => {
		const uses = (body: string, arch: string) =>
			body.includes(`uses: ./.github/actions/cloud-files-helper\n        with:\n          arch: ${arch}\n`)

		expect(uses(job(workflows.release, "cloud-files-arm64"), "arm64")).toBe(true)
		expect(uses(job(workflows.release, "windows"), "x64")).toBe(true)
		expect(uses(job(workflows.e2e, "cloud-files-arm64"), "arm64")).toBe(true)
		expect(uses(job(workflows.e2e, "build"), "x64")).toBe(true)
		expect(job(workflows.build, "cloud-files-helper")).toContain(
			"uses: ./.github/actions/cloud-files-helper\n        with:\n          arch: ${{ matrix.arch }}\n"
		)

		for (const [name, text] of Object.entries(workflows)) {
			expect(text, name).not.toMatch(/node \S*buildCloudFiles\.ts/)
			expect(text, name).not.toContain("heif-decoder/deps")
		}
	})

	it("packages the release's x64 helper after the arm64 one is handed over, before anything signs", () => {
		const windows = job(workflows.release, "windows")

		expect(windows.indexOf("name: Hand the arm64 Cloud Files helper to the packaging steps")).toBeLessThan(
			windows.indexOf("uses: ./.github/actions/cloud-files-helper")
		)
		expect(windows.indexOf("uses: ./.github/actions/cloud-files-helper")).toBeLessThan(windows.indexOf("name: Build and sign\n"))
	})

	it("hands the arm64 helper on from the action's directory, with its stamp", () => {
		for (const text of [workflows.release, workflows.e2e]) {
			const arm64 = job(text, "cloud-files-arm64")

			expect(arm64).toContain("        id: helper\n        uses: ./.github/actions/cloud-files-helper\n")
			expect(arm64).toMatch(/name: cloud-files-arm64\n {10}path: \$\{\{ steps\.helper\.outputs\.dir \}\}\n/)
		}
	})
})

describe("the File Provider extension", () => {
	it("is keyed by both submodule pins, the script, the action and Xcode", () => {
		const key = actionStep(provider, "Check out the File Provider submodules")

		expect(key).toContain("HEAD:packages/filen-desktop/filen-ios-file-provider HEAD:packages/filen-desktop/filen-rs")
		expect(key).toContain("HEAD:.github/actions/file-provider/action.yml HEAD:packages/filen-desktop/scripts/buildFileProvider.ts")
		expect(key).toContain("xcodebuild -version")
	})

	it("caches the unsigned appex and the stamp the script checks, and always runs the script", () => {
		expect(actionStep(provider, "Restore the File Provider extension")).toContain(
			"          packages/filen-desktop/build/fileProvider/Products/Release/FilenFileProvider.appex\n          packages/filen-desktop/build/fileProvider/stamp\n"
		)
		expect(actionStep(provider, "Build the File Provider extension")).not.toContain("      if:")
		expect(actionStep(provider, "Set up Rust")).toContain("      if: steps.appex.outputs.cache-hit != 'true'")
	})

	it("is built or restored through the action by every macOS packaging job, before anything signs", () => {
		const mac = job(workflows.release, "mac")

		expect(mac).toContain("uses: ./.github/actions/file-provider\n")
		expect(mac.indexOf("uses: ./.github/actions/file-provider\n")).toBeLessThan(mac.indexOf("name: Build, sign and notarize"))
		expect(job(workflows.e2e, "build")).toContain("        if: matrix.os == 'mac'\n        uses: ./.github/actions/file-provider\n")

		for (const [name, text] of Object.entries(workflows)) {
			expect(text, name).not.toMatch(/node \S*buildFileProvider\.ts/)
		}
	})
})
