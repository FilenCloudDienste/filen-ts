import { existsSync, readdirSync, readFileSync } from "node:fs"
import { describe, expect, it } from "vitest"
import { job, readWorkflow, steps } from "./workflowText.ts"

const ROOT = new URL("../../../../", import.meta.url)
const workflows = readdirSync(new URL(".github/workflows/", ROOT))
	.filter(name => name.endsWith(".yml"))
	.map(name => ({ name, text: readWorkflow(name) }))
const packages = readdirSync(new URL("packages/", ROOT))
	.filter(name => existsSync(new URL(`packages/${name}/package.json`, ROOT)))
	.map(name => ({
		name,
		scripts: (JSON.parse(readFileSync(new URL(`packages/${name}/package.json`, ROOT), "utf8")) as { scripts?: Record<string, string> })
			.scripts
	}))
const tests = readWorkflow("tests.yml")
const typecheck = readWorkflow("typecheck.yml")

// A top-level key's text, up to the next one.
function block(text: string, key: string): string {
	return new RegExp(`^${key}:.*\\n(?:(?: .*|#.*)?\\n)*`, "m").exec(text)?.[0] ?? ""
}

function jobs(text: string): { name: string; body: string }[] {
	return [...block(text, "jobs").matchAll(/^ {2}([\w-]+):$/gm)].map(match => ({ name: match[1] ?? "", body: job(text, match[1] ?? "") }))
}

function globs(list: string | undefined): string[] {
	return [...(list ?? "").matchAll(/- '([^']+)'/g)].map(match => match[1] ?? "")
}

function triggerPaths(text: string, event: "push" | "pull_request"): string[] {
	return globs(
		new RegExp(`^ {2}${event}:\\n(?: {4}branches:\\n(?: {6}- .+\\n)+)? {4}paths:\\n((?: {6}[-#] .+\\n)+)`, "m").exec(text)?.[1]
	)
}

// A paths-filter entry's globs.
function filter(text: string, name: string): string[] {
	return globs(new RegExp(`^ {12}${name}:\\n((?: {14}[-#] .+\\n)+)`, "m").exec(text)?.[1])
}

describe("workflows whose jobs a paths filter picks", () => {
	const filtered = workflows.filter(({ text }) => text.includes("uses: dorny/paths-filter@"))

	it("finds them", () => {
		expect(filtered.map(({ name }) => name)).toEqual(
			expect.arrayContaining(["build-desktop.yml", "lint.yml", "tests.yml", "typecheck.yml"])
		)
	})

	// On main the filter sees one push only: a run cancelled by the next push leaves its packages unchecked.
	it.each(filtered.map(({ name, text }) => [name, text] as const))("%s never cancels a run on main", (_, text) => {
		const concurrency = block(text, "concurrency")

		if (concurrency !== "") {
			expect(concurrency).toMatch(
				/^ {2}group: [\w-]+-\$\{\{ github\.ref == 'refs\/heads\/main' && github\.run_id \|\| github\.ref \}\}$/m
			)
		}
	})

	it.each(filtered.map(({ name, text }) => [name, text] as const))("%s lets the filter list a pull request's files", (_, text) => {
		for (const { name, body } of jobs(text).filter(({ body }) => body.includes("uses: dorny/paths-filter@"))) {
			expect(body, name).toContain("    permissions:\n      contents: read\n      pull-requests: read\n")
		}
	})
})

describe("package checks", () => {
	it.each(["lint", "typecheck", "test"])("run every package's %s script", script => {
		const command = new RegExp(`\\bpnpm (?:run )?${script}(?![\\w:-])`)
		const run = workflows.flatMap(({ text }) => steps(text)).filter(({ body }) => command.test(body))

		for (const { name } of packages.filter(({ scripts }) => scripts?.[script] !== undefined)) {
			expect(
				run.some(({ body }) => body.includes(`        working-directory: packages/${name}\n`)),
				name
			).toBe(true)
		}
	})

	it.each(["push", "pull_request"] as const)("start on a %s to any package, workflow or composite action", event => {
		expect(triggerPaths(tests, event)).toEqual(
			expect.arrayContaining([
				...packages.map(({ name }) => `packages/${name}/**`),
				".github/workflows/**",
				".github/actions/**",
				".oxfmtrc.json"
			])
		)

		for (const name of ["typecheck.yml", "build-desktop.yml"]) {
			expect(triggerPaths(readWorkflow(name), event), name).toContain("packages/filen-assistant-node/**")
		}

		expect(triggerPaths(typecheck, event)).toContain("packages/filen-assistant-eval/**")
	})

	it("cover what each package's checks read outside it", () => {
		expect(filter(tests, "filen-releases")).toEqual(
			expect.arrayContaining([".github/workflows/**", ".github/actions/**", "packages/filen-desktop/scripts/**"])
		)
		expect(filter(tests, "filen-desktop")).toEqual(
			expect.arrayContaining([
				".github/workflows/release-desktop.yml",
				".github/workflows/desktop-e2e.yml",
				".github/workflows/build-desktop.yml",
				".github/actions/**",
				"packages/filen-web/src/features/settings/thirdPartyNotices.gen.ts"
			])
		)
		expect(filter(tests, "filen-office")).toEqual(
			expect.arrayContaining([
				"packages/filen-desktop/scripts/ci/e2e/assets/macroFrame.xlsm",
				"packages/filen-web/src/tests/macroBridgeFuzz.test.ts"
			])
		)
		expect(filter(tests, "filen-web")).toContain("packages/filen-mobile/src/locales/*.json")
		expect(filter(tests, "filen-encoding-detect")).toContain("packages/filen-spellcheck/rust-toolchain.toml")
		expect(filter(typecheck, "filen-desktop")).toEqual(
			expect.arrayContaining(["packages/filen-assistant-eval/**", "packages/filen-office/**"])
		)
		expect(filter(tests, "filen-assistant-eval")).toEqual(
			expect.arrayContaining(["packages/filen-assistant-node/**", "packages/filen-office/**", ".oxfmtrc.json"])
		)

		for (const text of [tests, typecheck]) {
			expect(filter(text, "filen-desktop")).toEqual(
				expect.arrayContaining(["packages/filen-assistant-node/**", "packages/filen-web/src/locales/en/**"])
			)
		}
	})
})

describe("the repository token", () => {
	// A workflow only others call runs with its caller's grant.
	const own = workflows.filter(({ text }) => [...block(text, "on").matchAll(/^ {2}(\w+):/gm)].some(match => match[1] !== "workflow_call"))

	it.each(own.map(({ name, text }) => [name, text] as const))("%s declares its permissions", (_, text) => {
		if (block(text, "permissions") === "") {
			for (const { name, body } of jobs(text)) {
				expect(body, name).toMatch(/^ {4}permissions:/m)
			}
		}
	})

	it("cannot write where the Android build runs third-party code", () => {
		const text = readWorkflow("build-mobile-android-without-publish.yml")

		expect(block(text, "permissions")).toBe("permissions:\n  contents: read\n\n")
		expect(
			jobs(text).map(({ name, body }) => [name, body.includes("contents: write"), /pnpm|gradlew|actions\/checkout/.test(body)])
		).toEqual([
			["build-android-without-publish", false, true],
			["publish", true, false]
		])
		expect(job(text, "publish")).toContain("    needs: build-android-without-publish\n")
	})
})
