import { existsSync, readdirSync, readFileSync, statSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"

// The e2e harness runs under plain Node (`node scripts/ci/e2e.ts`), whose loader resolves a relative specifier only as
// written: an extensionless one (as filen-shared and the bundled app use) fails when the module loads, which vitest
// and the bundles never show. This walks what the harness's entry points reach, dynamic imports included, through
// @filen/shared's exports, without running any of it; type-only imports are skipped, as Node strips them.
const DESKTOP = fileURLToPath(new URL("../..", import.meta.url))
const SHARED = path.join(DESKTOP, "..", "filen-shared")
const SHARED_EXPORTS = (JSON.parse(readFileSync(path.join(SHARED, "package.json"), "utf8")) as { exports: Record<string, string> }).exports

const STATIC = /^[ \t]*(?:import|export)(\s+type\b)?[^;"'`]*?\sfrom\s*"([^"]+)"/gm
const BARE = /^[ \t]*import\s*"([^"]+)"/gm
const DYNAMIC = /\bimport\(\s*"([^"]+)"\s*\)/g

function specifiers(source: string): string[] {
	const found: string[] = []

	for (const match of source.matchAll(STATIC)) {
		if (match[1] === undefined && match[2] !== undefined) {
			found.push(match[2])
		}
	}

	for (const pattern of [BARE, DYNAMIC]) {
		for (const match of source.matchAll(pattern)) {
			if (match[1] !== undefined) {
				found.push(match[1])
			}
		}
	}

	return found
}

function isFile(file: string): boolean {
	return existsSync(file) && statSync(file).isFile()
}

// The file `spec` loads from `from`; null for a package Node finds in node_modules (built, nothing to follow); a
// problem as a string.
function resolve(from: string, spec: string): string | null {
	if (spec.startsWith(".")) {
		const file = path.resolve(path.dirname(from), spec)

		return isFile(file) ? file : `${path.relative(DESKTOP, from)}: "${spec}" is not a file`
	}

	if (spec === "@filen/shared" || spec.startsWith("@filen/shared/")) {
		const target = SHARED_EXPORTS[`.${spec.slice("@filen/shared".length)}`]

		return target === undefined ? `${path.relative(DESKTOP, from)}: "${spec}" is not exported` : path.join(SHARED, target)
	}

	return null
}

function walk(entries: string[]): { reached: Set<string>; problems: string[] } {
	const reached = new Set<string>()
	const problems: string[] = []
	const queue = [...entries]

	for (let file = queue.pop(); file !== undefined; file = queue.pop()) {
		if (reached.has(file) || !file.endsWith(".ts")) {
			continue
		}

		reached.add(file)

		for (const spec of specifiers(readFileSync(file, "utf8"))) {
			const next = resolve(file, spec)

			if (next !== null && !isFile(next)) {
				problems.push(next)
			} else if (next !== null) {
				queue.push(next)
			}
		}
	}

	return { reached, problems }
}

describe("e2e harness under plain Node", () => {
	const ci = path.join(DESKTOP, "scripts", "ci")
	const entries = readdirSync(ci)
		.filter(name => name.endsWith(".ts"))
		.map(name => path.join(ci, name))

	it("reaches every chain, and only relative specifiers Node resolves as written", () => {
		const { reached, problems } = walk(entries)

		expect(problems).toEqual([])
		expect(reached).toContain(path.join(ci, "e2e", "chains", "openInApp.ts"))
		expect(reached).toContain(path.join(DESKTOP, "src", "shared", "tempLayout.ts"))
	})

	it("flags an extensionless relative import, and skips a type-only one", () => {
		expect(specifiers('import { a } from "./x"\nimport type { B } from "./y"\nexport { c } from "./z.ts"')).toEqual(["./x", "./z.ts"])
		expect(specifiers('import {\n\ta,\n\ttype B\n} from "./x.ts"\nconst m = await import("./d.ts")\nimport "./side.ts"')).toEqual([
			"./x.ts",
			"./side.ts",
			"./d.ts"
		])
		expect(resolve(path.join(SHARED, "src", "executables.ts"), "./fileExtensions")).toMatch(/is not a file$/)
		expect(resolve(path.join(SHARED, "src", "executables.ts"), "./fileExtensions.ts")).toBe(
			path.join(SHARED, "src", "fileExtensions.ts")
		)
	})
})
