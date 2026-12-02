import { existsSync, readdirSync, readFileSync } from "node:fs"
import path from "node:path"
import { describe, expect, it } from "vitest"

// Every workflow job with a sparse checkout runs its scripts under plain Node, without node_modules: each file those
// scripts reach by relative import (static, side-effect or dynamic) and each script a shell script it runs starts must
// be in the checkout. Type-only imports are erased and are not followed.

const ROOT = path.resolve(import.meta.dirname, "../../../..")
const WORKFLOWS = path.join(ROOT, ".github/workflows")

interface Job {
	workflow: string
	name: string
	sparse: string[]
	// The job's text, for checks on how its checkout is chosen.
	text: string
	// The scripts its steps start, each with the directory its step runs in.
	entries: { file: string; cwd: string }[]
}

// The sparse list: a block (`sparse-checkout: |`), one path, or the expression form whose sparse branch is a
// fromJSON('"a\nb"') string.
function sparseList(body: string): string[] | null {
	const block = /^( +)sparse-checkout: \|\n((?:\1 {2}\S.*\n)+)/m.exec(body)

	if (block) {
		return (block[2] ?? "")
			.split("\n")
			.map(line => line.trim())
			.filter(Boolean)
	}

	const line = /^ +sparse-checkout: (.+)$/m.exec(body)?.[1]?.trim()

	if (line === undefined) {
		return null
	}

	const expression = /fromJSON\('("(?:[^"\\]|\\.)*")'\)/.exec(line)?.[1]

	return expression === undefined ? [line] : (JSON.parse(expression) as string).split("\n")
}

// Each step's run text with the directory it runs in, relative to the repository.
function stepRuns(job: string): { cwd: string; run: string }[] {
	const defaults = /^ {4}defaults:\n {6}run:\n {8}working-directory: (\S+)$/m.exec(job)?.[1] ?? ""

	return job
		.split(/^ {6}- /m)
		.slice(1)
		.map(step => ({ cwd: /^ {8}working-directory: (\S+)$/m.exec(step)?.[1] ?? defaults, run: step }))
}

function jobs(): Job[] {
	const found: Job[] = []

	for (const file of readdirSync(WORKFLOWS).filter(name => name.endsWith(".yml"))) {
		const text = readFileSync(path.join(WORKFLOWS, file), "utf8")
		const body = text.slice(text.indexOf("\njobs:\n"))
		const starts = [...body.matchAll(/^ {2}([\w-]+):$/gm)]

		starts.forEach((start, index) => {
			const job = body.slice(start.index, starts[index + 1]?.index ?? body.length)
			const sparse = sparseList(job)

			if (sparse === null) {
				return
			}

			const entries: Job["entries"] = []

			for (const { cwd, run } of stepRuns(job)) {
				for (const match of run.matchAll(/(?:^|[\s'"(])(?:\S*\/)?(?:node|bash)\s+(?:-\S+\s+)*["']?([\w./-]+\.(?:ts|sh))\b/g)) {
					entries.push({ file: path.join(cwd, match[1] ?? ""), cwd })
				}

				for (const match of run.matchAll(/import\(\s*["'](\.\/[^"']+)["']\s*\)/g)) {
					entries.push({ file: path.join(cwd, match[1] ?? ""), cwd })
				}
			}

			found.push({ workflow: file, name: start[1] ?? "", text: job, sparse, entries })
		})
	}

	return found
}

// A clause holds no quote, `=` or parenthesis, so a match never runs from one statement into the next.
function relativeImports(text: string): { specifier: string; dynamic: boolean }[] {
	const found: { specifier: string; dynamic: boolean }[] = []

	for (const match of text.matchAll(/^\s*(import|export)\s+(type\s+)?(?:[^"';=()]*?\s+from\s+)?["'](\.{1,2}\/[^"']+)["']/gm)) {
		if (match[2] === undefined) {
			found.push({ specifier: match[3] ?? "", dynamic: false })
		}
	}

	for (const match of text.matchAll(/\bimport\(\s*["'](\.{1,2}\/[^"']+)["']\s*\)/g)) {
		found.push({ specifier: match[1] ?? "", dynamic: true })
	}

	return found
}

// Directories a job imports dynamically only on its entries that check out in full. desktop-e2e.yml's test job
// checks out sparsely only when !matrix.spike && !matrix.deep: scripts/ci/e2e.ts loads the deep chains and the spikes
// (keyring, drag-out and open-in-app entries are deep) on the other entries alone.
const FULL_CHECKOUT_ONLY: Record<string, { guard: string; dirs: string[] }> = {
	"desktop-e2e.yml test": {
		guard: "sparse-checkout: ${{ !matrix.spike && !matrix.deep && fromJSON(",
		dirs: ["packages/filen-desktop/scripts/ci/e2e/chains/", "packages/filen-desktop/scripts/ci/e2e/spikes/"]
	}
}

// What a shell script starts: `node <path>` relative to the step's directory, or `node "${var}/<file>"` where var is
// `$(dirname "$0")` or `$(dirname "$0")/<dir>`.
function shellStarts(file: string, cwd: string, text: string): string[] {
	const dirs = new Map<string, string>()

	for (const match of text.matchAll(/(\w+)="\$\(dirname "\$0"\)(?:\/([^"]+))?"/g)) {
		dirs.set(match[1] ?? "", path.join(path.dirname(file), match[2] ?? ""))
	}

	const started: string[] = []

	for (const match of text.matchAll(/^[^#\n]*\bnode\s+"?(?:\$\{(\w+)\}\/)?([\w./-]+\.ts)/gm)) {
		const base = match[1] === undefined ? cwd : dirs.get(match[1])

		if (base === undefined) {
			throw new Error(`${file}: node starts a script under an unknown directory \${${match[1] ?? ""}}`)
		}

		started.push(path.join(base, match[2] ?? ""))
	}

	return started
}

// Every repository file a job loads, from its entry scripts.
function reached(entries: Job["entries"], fullCheckoutOnly: readonly string[]): Set<string> {
	const seen = new Set<string>()
	const queue = [...entries]

	for (let next = queue.shift(); next !== undefined; next = queue.shift()) {
		const { file, cwd } = next

		if (seen.has(file)) {
			continue
		}

		seen.add(file)

		const text = readFileSync(path.join(ROOT, file), "utf8")

		if (file.endsWith(".sh")) {
			queue.push(...shellStarts(file, cwd, text).map(started => ({ file: started, cwd })))

			continue
		}

		for (const { specifier, dynamic } of relativeImports(text)) {
			const target = path.join(path.dirname(file), specifier)

			if (!dynamic || !fullCheckoutOnly.some(dir => target.startsWith(dir))) {
				queue.push({ file: target, cwd })
			}
		}
	}

	return seen
}

const found = jobs()

describe("sparse checkouts", () => {
	it("finds the jobs that run scripts from a sparse checkout", () => {
		expect(found.filter(job => job.entries.length > 0).map(job => `${job.workflow} ${job.name}`)).toEqual(
			expect.arrayContaining([
				"desktop-e2e.yml plan",
				"desktop-e2e.yml test",
				"i18n-web.yml plan",
				"release-desktop.yml publish",
				"rollout-desktop.yml rollout"
			])
		)
	})

	it("follows static and dynamic imports and the scripts a shell script starts", () => {
		const reachedBy = (name: string) => {
			const job = found.find(candidate => `${candidate.workflow} ${candidate.name}` === name)

			return reached(job?.entries ?? [], FULL_CHECKOUT_ONLY[name]?.dirs ?? [])
		}

		expect([...reachedBy("release-desktop.yml publish")]).toEqual(
			expect.arrayContaining([
				"packages/filen-desktop/scripts/uploadFeed.sh",
				"packages/filen-releases/scripts/uploadPlan.ts",
				"packages/filen-releases/src/layout.ts",
				"packages/filen-releases/src/releaseFiles.ts"
			])
		)
		expect([...reachedBy("desktop-e2e.yml test")]).toEqual(
			expect.arrayContaining([
				"packages/filen-desktop/scripts/ci/e2e/updateFlow.ts",
				"packages/filen-desktop/scripts/ci/e2e/r2Feed.ts",
				"packages/filen-releases/src/layout.ts"
			])
		)
		expect([...reachedBy("desktop-e2e.yml test")].some(file => file.includes("/e2e/chains/"))).toBe(false)
	})

	// The release rules live in filen-releases, so release work never needs filen-shared (whose changes build mobile).
	it.each(["release-desktop.yml publish", "rollout-desktop.yml rollout", "desktop-e2e.yml plan", "desktop-e2e.yml test"])(
		"%s neither checks out nor loads filen-shared",
		name => {
			const job = found.find(candidate => `${candidate.workflow} ${candidate.name}` === name)

			expect(job).toBeDefined()
			expect(job?.sparse.filter(entry => entry.startsWith("packages/filen-shared"))).toEqual([])
			expect(
				[...reached(job?.entries ?? [], FULL_CHECKOUT_ONLY[name]?.dirs ?? [])].filter(file =>
					file.startsWith("packages/filen-shared/")
				)
			).toEqual([])
		}
	)

	it.each(found.map(job => [`${job.workflow} ${job.name}`, job] as const))("%s holds every file its scripts load", (_, job) => {
		const exempt = FULL_CHECKOUT_ONLY[`${job.workflow} ${job.name}`]

		if (exempt !== undefined) {
			// The sparse checkout is limited to the entries that never load the exempt directories.
			expect(job.text).toContain(exempt.guard)
		}

		for (const file of reached(job.entries, exempt?.dirs ?? [])) {
			expect(existsSync(path.join(ROOT, file)), `${file} exists`).toBe(true)
			expect(
				job.sparse.some(entry => file === entry || file.startsWith(`${entry}/`)),
				`${job.workflow} ${job.name}: ${file} is not in the sparse checkout ${job.sparse.join(", ")}`
			).toBe(true)
		}
	})
})
