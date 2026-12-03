import { readdirSync, readFileSync } from "node:fs"
import path from "node:path"
import { describe, expect, it } from "vitest"

// pnpm reaches a job only through .github/actions/setup-pnpm, which installs package.json's packageManager version from
// a checksum-pinned release: an installer that bootstraps another version makes pnpm switch versions at runtime, which
// verifies the target's registry signature and fails the job when the registry is slow.

const ROOT = path.resolve(import.meta.dirname, "../../../..")
const ACTION = ".github/actions/setup-pnpm"
const USES = `uses: ./${ACTION}`
// Where runner labels are named: workflow runs-on and matrix runner lines, and the desktop e2e plan's entries.
const E2E_PLAN = "packages/filen-desktop/scripts/ci/e2ePlan.ts"

function read(file: string): string {
	return readFileSync(path.join(ROOT, file), "utf8")
}

const workflows = readdirSync(path.join(ROOT, ".github/workflows"))
	.filter(name => name.endsWith(".yml"))
	.map(name => ({ name, text: read(`.github/workflows/${name}`) }))
const actions = readdirSync(path.join(ROOT, ".github/actions"))
	.filter(name => `.github/actions/${name}` !== ACTION)
	.map(name => ({ name, text: read(`.github/actions/${name}/action.yml`) }))
const action = read(`${ACTION}/action.yml`)
const packageManager = (JSON.parse(read("package.json")) as { packageManager: string }).packageManager

// A GitHub-hosted runner label as the RUNNER_OS-RUNNER_ARCH the action keys its table by.
function platform(label: string): string {
	const rules: [RegExp, string][] = [
		[/^ubuntu-(?:latest|\d+\.\d+)$/, "Linux-X64"],
		[/^ubuntu-\d+\.\d+-arm$/, "Linux-ARM64"],
		[/^windows-(?:latest|\d+)$/, "Windows-X64"],
		[/^windows-11-arm$/, "Windows-ARM64"],
		[/^macos-(?:latest|1[4-9]|[2-9]\d)$/, "macOS-ARM64"],
		[/^macos-\d+-intel$/, "macOS-X64"]
	]
	const found = rules.find(([pattern]) => pattern.test(label))?.[1]

	if (found === undefined) {
		throw new Error(`Unknown runner label ${label}: add its platform here and its digest to ${ACTION}/action.yml`)
	}

	return found
}

const LABEL = /\b(?:ubuntu|windows|macos)-[\w.-]*\w/g
const labels = new Set([
	...workflows.flatMap(({ text }) =>
		[...text.matchAll(/^\s*(?:- )?(?:runs-on|runner): (.+)$/gm)].flatMap(line => line[1]?.match(LABEL) ?? [])
	),
	...[...read(E2E_PLAN).matchAll(/["']((?:ubuntu|windows|macos)-[\w.-]*\w)["']/g)].map(match => match[1] ?? "")
])
const runners = [...new Set([...labels].map(platform))].sort()

// Each job with steps, split into its steps (from one "- " at step indentation to the next).
const jobs = workflows.flatMap(({ name, text }) => {
	const body = text.slice(text.indexOf("\njobs:\n"))
	const starts = [...body.matchAll(/^ {2}([\w-]+):$/gm)]

	return starts.map((start, index) => {
		const job = body.slice(start.index, starts[index + 1]?.index ?? body.length)

		return { id: `${name} ${start[1] ?? ""}`, steps: job.split(/^ {6}- /m).slice(1) }
	})
})

// A step that runs pnpm: a shell command or setup-node's pnpm cache, which runs `pnpm store path`.
function runsPnpm(step: string): boolean {
	const code = step
		.split("\n")
		.filter(line => !/^\s*(?:#|name: )/.test(line))
		.join("\n")

	return /(?:^|[\s(|&;])pnpm\s/.test(code) || /^ {10}cache: pnpm$/m.test(step)
}

describe("pnpm setup", () => {
	it("is the shared action in every workflow and composite action", () => {
		for (const { name, text } of [...workflows, ...actions]) {
			expect(text, name).not.toMatch(/pnpm\/action-setup|corepack|get\.pnpm\.io|npm (?:i|install) (?:-g|--global) pnpm|npx pnpm/)
		}

		expect(jobs.filter(job => job.steps.some(step => step.includes(USES))).length).toBeGreaterThan(30)
	})

	it.each(jobs.filter(job => job.steps.some(runsPnpm)).map(job => [job.id, job.steps] as const))(
		"%s sets pnpm up after checkout and before using it",
		(_, steps) => {
			const setup = steps.findIndex(step => step.includes(USES))

			expect(steps.filter(step => step.includes(USES))).toHaveLength(1)
			expect(steps[setup]).not.toMatch(/^ {8}with:$/m)
			expect(setup).toBeGreaterThan(steps.findIndex(step => step.includes("uses: actions/checkout@")))
			expect(steps.findIndex(runsPnpm)).toBeGreaterThan(setup)

			// A sparse checkout must hold the action (the root's package.json is in every cone-mode checkout).
			const sparse = /^ {10}sparse-checkout: \|\n((?: {12}\S.*\n)+)/m.exec(
				steps.find(step => step.includes("uses: actions/checkout@")) ?? ""
			)

			if (sparse) {
				expect(sparse[1]?.split("\n").map(line => line.trim())).toContain(ACTION)
			}
		}
	)

	it("pins packageManager's version, and only it, for every runner the workflows use", () => {
		const version = /^pnpm@(\d+\.\d+\.\d+)$/.exec(packageManager)?.[1]
		const pinned = [...action.matchAll(/^ {10}"(\S+) (\S+)"\) asset=(\S+) sha256=([0-9a-f]{64}) ;;$/gm)]

		expect(version).toBeDefined()
		expect(labels).toContain("macos-26-intel")
		expect(labels).toContain("windows-11-arm")
		expect(labels).toContain("ubuntu-24.04-arm")
		expect(pinned.map(match => `${match[1] ?? ""} ${match[2] ?? ""}`).sort()).toEqual(
			runners.map(runner => `${version ?? ""} ${runner}`)
		)
		expect(new Set(pinned.map(match => match[4])).size).toBe(runners.length)
	})

	it("reads the version from package.json's packageManager", () => {
		const pattern = /version=\$\(sed -nE '(s\/.+\/)\\1\/p' package\.json\)/.exec(action)?.[1]

		expect(pattern).toBeDefined()

		// The sed expression, as a JS regex over the root package.json's lines.
		const regex = new RegExp((pattern ?? "").slice(2, -1).replaceAll("[[:space:]]", "\\s"))
		const versions = read("package.json")
			.split("\n")
			.map(line => regex.exec(line)?.[1])
			.filter(found => found !== undefined)

		expect(versions).toEqual([packageManager.slice("pnpm@".length)])
	})
})
