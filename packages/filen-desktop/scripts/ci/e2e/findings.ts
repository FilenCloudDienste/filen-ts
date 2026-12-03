import { appendFileSync, mkdirSync, writeFileSync } from "node:fs"
import path from "node:path"
import { errorMessage, fail } from "../support.ts"
import type { Target } from "../targets.ts"

export interface SpikeOptions {
	target: Target
	nextDir: string
	nextVersion: string
	signed: boolean
	work: string
	artifacts: string
}

// A run's evidence (a spike's, or a chain's assertion table): every check runs (one failing does not hide the next),
// each is logged as it ends (a failure also as an error annotation and a job summary line), and the whole list goes to
// <artifacts>/<name>-findings.json and the job summary. finish() fails the run if any check failed. must() is a check
// the rest of the run depends on: it throws when it fails. known() is a check of a bug already filed: its failure is the
// expected result (recorded, never a failure), and a pass fails the run so that the entry is dropped once the fix lands.

export interface Finding {
	check: string
	ok: boolean
	// Information only: recorded, never a failure.
	info: boolean
	// A known bug that still reproduces (known()): recorded, never a failure.
	known: boolean
	detail: string
}

export interface Findings {
	check(name: string, probe: () => string | Promise<string>): Promise<boolean>
	must(name: string, probe: () => string | Promise<string>): Promise<void>
	// `issue` names the filed bug (a tracker reference). Returns whether the bug still reproduces.
	known(name: string, issue: string, probe: () => string | Promise<string>): Promise<boolean>
	info(name: string, detail: string): void
	attach(name: string, text: string): void
	finish(): void
}

// Workflow command escaping: the message's %, CR and LF; a property's also : and ,.
function commandData(text: string): string {
	return text.replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A")
}

function commandProperty(text: string): string {
	return commandData(text).replace(/:/g, "%3A").replace(/,/g, "%2C")
}

// A failed check the moment it fails: an error annotation on the run and a line in the job summary, so a failure is
// seen while the job still runs (the table follows at finish()). The detail is already redacted.
function surface(title: string, entry: Finding): void {
	console.log(`::error title=${commandProperty(title)}::${commandData(`${entry.check}: ${entry.detail}`)}`)

	const summary = process.env["GITHUB_STEP_SUMMARY"]

	if (summary) {
		appendFileSync(summary, `- **FAIL** ${title}: ${`${entry.check}: ${entry.detail}`.replace(/\r?\n/g, " ")}\n`)
	}
}

export function createFindings(title: string, artifacts: string, redact: (text: string) => string = text => text): Findings {
	const list: Finding[] = []

	mkdirSync(artifacts, { recursive: true })

	const record = (finding: Finding) => {
		const entry = { ...finding, detail: redact(finding.detail) }

		list.push(entry)
		console.log(`${entry.info ? "INFO" : entry.known ? "KNOWN" : entry.ok ? "PASS" : "FAIL"}  ${entry.check}: ${entry.detail}`)

		if (!entry.ok) {
			surface(title, entry)
		}
	}

	const check = async (name: string, probe: () => string | Promise<string>): Promise<boolean> => {
		try {
			record({ check: name, ok: true, info: false, known: false, detail: await probe() })

			return true
		} catch (error) {
			record({ check: name, ok: false, info: false, known: false, detail: errorMessage(error) })

			return false
		}
	}

	return {
		check,
		async must(name, probe) {
			if (!(await check(name, probe))) {
				fail(`${name} failed; the run cannot go on`)
			}
		},
		async known(name, issue, probe) {
			let passed: string

			try {
				passed = await probe()
			} catch (error) {
				record({ check: name, ok: true, info: false, known: true, detail: `${issue}: ${errorMessage(error)}` })

				return true
			}

			record({
				check: name,
				ok: false,
				info: false,
				known: false,
				detail: `known bug no longer reproduces, drop the entry (${issue}): ${passed}`
			})

			return false
		},
		info(name, detail) {
			record({ check: name, ok: true, info: true, known: false, detail })
		},
		attach(name, text) {
			writeFileSync(path.join(artifacts, name), redact(text))
		},
		finish() {
			writeFileSync(path.join(artifacts, `${title}-findings.json`), `${JSON.stringify(list, null, "\t")}\n`)

			const summary = process.env["GITHUB_STEP_SUMMARY"]

			if (summary) {
				const cell = (text: string) => text.replace(/\|/g, "\\|").replace(/\r?\n/g, " ")

				appendFileSync(
					summary,
					[
						`### ${title}`,
						"",
						"| result | check | detail |",
						"|---|---|---|",
						...list.map(
							entry =>
								`| ${entry.info ? "info" : entry.known ? "known" : entry.ok ? "pass" : "**fail**"} | ${cell(entry.check)} | ${cell(entry.detail)} |`
						),
						"",
						""
					].join("\n")
				)
			}

			const failed = list.filter(entry => !entry.ok)

			if (failed.length > 0) {
				fail(`${title}: ${String(failed.length)} check(s) failed: ${failed.map(entry => entry.check).join("; ")}`)
			}

			console.log(`\n${title}: every check passed`)
		}
	}
}
