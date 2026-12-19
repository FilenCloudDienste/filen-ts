import { readdirSync, readFileSync } from "node:fs"
import path from "node:path"
import { describe, expect, it } from "vitest"

// Every wait on the cloud or on a sync pass goes through awaitCloud (scripts/ci/e2e/awaitCloud.ts), which times it
// from N's drive-write and names contention apart from a product failure. This fails on a waitFor, waitPair,
// sampler.watch, sleep or setTimeout in the chains whose probe reads the cloud or a pair's pass state, and on any bare
// sleep or setTimeout there, unless listed below with its reason.

const E2E = path.join(import.meta.dirname, "..", "..", "scripts", "ci", "e2e")
const FILES = [
	...readdirSync(path.join(E2E, "chains"))
		.filter(file => file.endsWith(".ts"))
		.map(file => `chains/${file}`),
	"extraPair.ts"
]
const CALL = /\b(waitFor|waitPair|\.watch|sleep|setTimeout)\(/g
// A probe that reads the cloud or what a pass does.
const CLOUD_OR_PASS =
	/cloud\.(list|cat|sha256Of)\(|cloudSnapshot\(|\.phase\b|lastSyncedAt|\.issues\b|syncNow\(|phases\(\)|\b(converged|allIdle|startedClean|firstPassesDone)\b/

interface Allowed {
	file: string
	// Text the call's own source holds.
	call: string
	reason: string
}

const ALLOWED: readonly Allowed[] = [
	{
		file: "chains/common.ts",
		call: "sleep(timing.pollMs)",
		reason: "writesSettled's own poll; quiet() runs it only after the passes' evidence"
	},
	{ file: "chains/common.ts", call: "setTimeout(() => {", reason: "the chain's budget watchdog" },
	{ file: "chains/common.ts", call: "window.desktop.app.quit()", reason: "page-side script text" },
	{ file: "chains/common.ts", call: "sleep(seconds * 1000)", reason: "the sign-in stagger the plan sets" },
	{ file: "chains/diskFullCheck.ts", call: "sleep(ms: number)", reason: "the temp scan's injectable clock" },
	{
		file: "chains/diskFullCheck.ts",
		call: "sleep(QUIET_POLL_MS)",
		reason: "the temp scan is timed against pass ends read from the activity"
	},
	{ file: "chains/diskFullCheck.ts", call: "sleep(ms)", reason: "the temp scan's clock" },
	{
		file: "chains/dragOut.ts",
		call: "sleep(NOTHING_MS)",
		reason: "negative window: a drop over the app starts a page upload at once, its row recorded before any lock wait"
	},
	{ file: "chains/dragOut.ts", call: "sleep(CLOUD_POLL_MS)", reason: "the same negative window, polled on the cloud alongside it" },
	{
		file: "chains/fileLockCheck.ts",
		call: "sleep(PUSH_TENURE_MS)",
		reason: "N's upload stands its confirm tenure before the cloud gets a newer version, an engine clock no log line shows"
	},
	{ file: "chains/keyring.ts", call: "setTimeout(resolve, SECOND_INSTANCE_MS)", reason: "the second instance's exit, or its bound" },
	{
		file: "chains/macroFrame.ts",
		call: "sleep(OPEN_WINDOW_MS)",
		reason: "negative window: an external open would reach the probe port or start a browser within it"
	},
	{
		file: "chains/legacy.ts",
		call: "the old app's pairs to converge",
		reason: "3.x logs no lock lines; its timeout records a harness probe of who holds drive-write"
	},
	{ file: "chains/offlineListing.ts", call: "lease.lapsesAt", reason: "the orphaned lease's own lapse, read from N's log" },
	{ file: "chains/offlineListing.ts", call: "sleep(POLL_MS)", reason: "the dwell samples while the harness holds drive-write itself" },
	{ file: "chains/openInApp.ts", call: "setTimeout(resolve, 100)", reason: "page-side script text" },
	{
		file: "chains/openInApp.ts",
		call: "sleep(NOTHING_MS)",
		reason: "negative window after the journal's decision (ask, fileGone) the host logged for the save"
	},
	{ file: "chains/proxyCheck.ts", call: "outageAt + OUTAGE_MS", reason: "the fault's own minute" },
	{
		file: "chains/proxyCheck.ts",
		call: ".watch(START_MS, allIdle)",
		reason: "information only: the env-only launch is recorded, never a check"
	},
	{ file: "extraPair.ts", call: "sleep(POLL_MS)", reason: "the background watch of offline, error and attention" }
]

// The source of the call that starts at `start` (its name up to the closing parenthesis), strings and template
// literals skipped for the parentheses they hold.
export function callSource(text: string, start: number): string {
	const open = text.indexOf("(", start)
	// What encloses the current position: a parenthesis, or a template literal's quote or ${.
	const stack: string[] = []
	let quote: string | null = null

	for (let index = open; index < text.length; index++) {
		const char = text[index]

		if (quote !== null) {
			if (char === "\\") {
				index++
			} else if (char === quote) {
				quote = null
			}

			continue
		}

		const top = stack.at(-1)

		if (top === "`") {
			if (char === "\\") {
				index++
			} else if (char === "`") {
				stack.pop()
			} else if (char === "$" && text[index + 1] === "{") {
				stack.push("${")
				index++
			}

			continue
		}

		if (char === '"' || char === "'") {
			quote = char
		} else if (char === "`") {
			stack.push("`")
		} else if (char === "(") {
			stack.push("(")
		} else if (char === "{" && top === "${") {
			stack.push("{")
		} else if (char === "}" && (top === "${" || top === "{")) {
			stack.pop()
		} else if (char === ")") {
			stack.pop()

			if (stack.length === 0) {
				return text.slice(start, index + 1)
			}
		}
	}

	return text.slice(start)
}

interface Hit {
	file: string
	line: number
	source: string
}

export function unguardedWaits(file: string, text: string): Hit[] {
	return [...text.matchAll(CALL)].flatMap(match => {
		const name = match[1] ?? ""

		// A locator's own waitFor (playwright) waits on the page.
		if (name === "waitFor" && text[match.index - 1] === ".") {
			return []
		}

		const source = callSource(text, match.index)
		const flagged = name === "sleep" || name === "setTimeout" || CLOUD_OR_PASS.test(source)

		return flagged ? [{ file, line: text.slice(0, match.index).split("\n").length, source }] : []
	})
}

describe("e2e waits on the cloud and sync passes", () => {
	const hits = FILES.flatMap(file => unguardedWaits(file, readFileSync(path.join(E2E, file), "utf8")))
	const allowedFor = (hit: Hit) => ALLOWED.find(entry => entry.file === hit.file && hit.source.includes(entry.call))

	it("go through awaitCloud, but for the listed negative windows and clocks", () => {
		expect(
			hits
				.filter(hit => allowedFor(hit) === undefined)
				.map(hit => `${hit.file}:${String(hit.line)} ${hit.source.split("\n")[0] ?? ""}`)
		).toEqual([])
	})

	it("lists only exemptions that still match a call, each with its reason", () => {
		expect(ALLOWED.filter(entry => !hits.some(hit => allowedFor(hit) === entry)).map(entry => `${entry.file} ${entry.call}`)).toEqual(
			[]
		)
		expect(ALLOWED.filter(entry => entry.reason.trim() === "")).toEqual([])
	})

	it("flags a raw wait that lists the cloud or reads a pair's phase, and not one on the page", () => {
		const text = [
			'await waitFor("x in the cloud", 1000, async () => ((await cloud.list(dir)) === null ? null : true))',
			'await waitFor("idle", 1000, async () => ((await read()).phase === "idle" ? true : null))',
			'await page.getByText("x").waitFor({ state: "visible" })',
			"await waitFor(`a ${name} (with a paren)`, 1000, () => existsSync(file) ? true : null)"
		].join("\n")

		expect(unguardedWaits("x.ts", text).map(hit => hit.line)).toEqual([1, 2])
	})

	it("reads a call's source past parentheses inside strings and template literals", () => {
		const text = 'waitFor(`a (${f("(")}`, 1, () => ")")\nnext()'

		expect(callSource(text, 0)).toBe('waitFor(`a (${f("(")}`, 1, () => ")")')
	})
})
