import { readFileSync } from "node:fs"
import { expect } from "vitest"

export function readWorkflow(name: string): string {
	return readFileSync(new URL(`../../../../.github/workflows/${name}`, import.meta.url), "utf8")
}

// Each step from its "- name:" line up to the next step's.
export function steps(text: string): { name: string; body: string; at: number }[] {
	const pattern = /^ {6}- name: (.+)$/gm
	const starts = [...text.matchAll(pattern)]

	return starts.map((match, index) => ({
		name: match[1] ?? "",
		body: text.slice(match.index, starts[index + 1]?.index ?? text.length),
		at: match.index
	}))
}

export function step(text: string, name: string): { body: string; at: number } {
	const found = steps(text).filter(candidate => candidate.name === name)

	expect(found, name).toHaveLength(1)

	return found[0] ?? { body: "", at: -1 }
}

// A job's text: from its "  <name>:" line up to the next job's.
export function job(text: string, name: string): string {
	const jobs = text.slice(text.indexOf("\njobs:\n"))
	const start = jobs.search(new RegExp(`^ {2}${name}:$`, "m"))

	expect(start, name).toBeGreaterThan(-1)

	const rest = jobs.slice(start + 1)
	const next = rest.search(/^ {2}[\w-]+:$/m)

	return next === -1 ? jobs.slice(start) : jobs.slice(start, start + 1 + next)
}
