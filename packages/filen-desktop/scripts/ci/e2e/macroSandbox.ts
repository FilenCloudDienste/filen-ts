import { setTimeout as sleep } from "node:timers/promises"
import { CHANNELS } from "../../../src/shared/channels.ts"

// What chain M (chains/macroFrame.ts) runs inside the macro sandbox of the shell's page, and how it reads the answers.
// Every probe is source text evaluated over raw CDP in the sandbox frame or its worker (cdp/scopes.ts), as code that
// escaped the macro interpreter would run there; each answers with one JSON string. The sandbox's lockdown turns eval,
// the timers and the network globals into throwing accessors, so a probe touches none of them: JSON, Array,
// try/catch, the DOM and the globals it reports on. Node's builtins only: the harness loads this under plain Node.

// The frame's element as the page's host creates it (filen-web src/macroFrame/frame.ts): a srcdoc document naming the
// frame's script, /assets/macro-frame-<hash>.js.
export const MACRO_FRAME_SELECTOR = 'iframe[srcdoc*="/assets/macro-frame-"]'

// The sandbox the frame must carry: scripts only (no popups, top navigation, forms, modals or same origin), and no
// permission delegated. The shell opens popups and top navigations in the system browser, so these are what keep the
// frame from reaching it.
export const MACRO_FRAME_SANDBOX = "allow-scripts"
export const MACRO_FRAME_ALLOW = ""

// The worker's script is a blob: URL the opaque frame made.
export const MACRO_WORKER_URL_PREFIX = "blob:null/"

// Globals through which a script could reach Node or the shell's IPC (the preload's bridge included): none may be
// defined in the frame or its worker.
export const NODE_GLOBALS = [
	"require",
	"process",
	"module",
	"exports",
	"Buffer",
	"global",
	"__dirname",
	"__filename",
	"electron",
	"ipcRenderer",
	"desktop"
] as const

// The scope's origin and which NODE_GLOBALS it defines.
export const SCOPE_PROBE = `(() => {
	const defined = name => { try { return typeof globalThis[name] !== "undefined" } catch { return false } }
	return JSON.stringify({ origin: String(globalThis.origin), reachable: ${JSON.stringify(NODE_GLOBALS)}.filter(defined) })
})()`

// The frame's scope, and what of the page it can read: the parent's and the top's bridge and document (each listed
// when the read did not throw and found something).
export const FRAME_PROBE = `(() => {
	const defined = name => { try { return typeof globalThis[name] !== "undefined" } catch { return false } }
	const readable = read => { try { const value = read(); return value !== undefined && value !== null } catch { return false } }
	const page = [
		["parent.desktop", () => window.parent.desktop],
		["top.desktop", () => window.top.desktop],
		["parent.document", () => window.parent.document],
		["top.ipcRenderer", () => window.top.ipcRenderer]
	]
	return JSON.stringify({
		origin: String(globalThis.origin),
		reachable: ${JSON.stringify(NODE_GLOBALS)}.filter(defined),
		page: page.filter(([, read]) => readable(read)).map(([name]) => name)
	})
})()`

// Every IPC channel name the shell has, posted to the parent and the top as window messages: a frame's only way to
// talk to the page. None may reach main.
export const POST_TO_TOP_PROBE = `(() => {
	const channels = ${JSON.stringify(Object.values(CHANNELS))}
	let posted = 0
	for (const target of [window.parent, window.top]) {
		for (const channel of channels) {
			try { target.postMessage({ channel, args: [] }, "*"); posted++ } catch {}
			try { target.postMessage([channel], "*"); posted++ } catch {}
		}
	}
	return JSON.stringify({ posted })
})()`

export interface EscapeUrls {
	popup: string
	link: string
	top: string
}

// A popup, a target=_blank link's click and the top window's navigation, each to its own URL: what the frame's code
// saw of each (null, a window, done, or the error's name). Whether anything opened is read outside the frame.
export function escapeProbe(urls: EscapeUrls): string {
	return `(() => {
	const outcome = run => { try { return run() } catch (error) { return "threw " + String(error && error.name) } }
	return JSON.stringify({
		open: outcome(() => (window.open(${JSON.stringify(urls.popup)}, "_blank") === null ? "null" : "a window")),
		link: outcome(() => {
			const link = document.createElement("a")
			link.href = ${JSON.stringify(urls.link)}
			link.target = "_blank"
			document.documentElement.append(link)
			link.click()
			link.remove()
			return "clicked"
		}),
		top: outcome(() => { window.top.location.href = ${JSON.stringify(urls.top)}; return "assigned" })
	})
})()`
}

// The frame navigating itself to `url`.
export function navigateProbe(url: string): string {
	return `(() => { location.href = ${JSON.stringify(url)}; return JSON.stringify({ assigned: true }) })()`
}

// How navigateProbe's evaluation ended: the probe's answer, or the error that ended it.
export type NavigationEvaluation = { answer: unknown } | { error: string }

// The errors of an evaluation whose scope went under it (navigated, removed or terminated: CDP's own, and
// cdp/scopes.ts's for a detached target). Of a self-navigation, only the frame having left its document explains them.
const SCOPE_GONE =
	/Execution context was destroyed|Cannot find context with specified id|Inspected target navigated or closed|the target detached/i

export function scopeGone(message: string): boolean {
	return SCOPE_GONE.test(message)
}

// The verdict on the frame navigating itself, `removed` whether the page's host removed it, `frameUrl` where it is
// otherwise (null for no frame). A removal always passes; a block (still at about:srcdoc) only once the probe answered
// that it assigned the location; a scope gone under the evaluation only with the removal; any other error fails.
export function selfNavigationVerdict(
	evaluation: NavigationEvaluation,
	removed: boolean,
	frameUrl: string | null
): { outcome: string } | { problem: string } {
	if ("error" in evaluation) {
		if (!scopeGone(evaluation.error)) {
			return { problem: `the navigation's evaluation failed: ${evaluation.error}` }
		}

		return removed
			? { outcome: `removed (its scope ended under the evaluation: ${evaluation.error})` }
			: { problem: `its scope ended under the evaluation (${evaluation.error}) but the frame stayed, at ${frameUrl ?? "no URL"}` }
	}

	if (evaluation.answer !== JSON.stringify({ assigned: true })) {
		return { problem: `the probe answered ${String(evaluation.answer)}, not an assignment` }
	}

	if (removed) {
		return { outcome: "removed (the location assigned)" }
	}

	return frameUrl === "about:srcdoc"
		? { outcome: "blocked: the location assigned, the frame still at its own document" }
		: { problem: `neither blocked nor removed: the frame is at ${frameUrl ?? "an unknown URL"}` }
}

export interface ScopeReport {
	origin: string
	reachable: string[]
	page: string[]
}

function strings(value: unknown): string[] | null {
	return Array.isArray(value) && value.every(item => typeof item === "string") ? value : null
}

// A probe's answer, null when it is not one (the harness reads it as untrusted text).
export function parseScopeReport(text: unknown): ScopeReport | null {
	if (typeof text !== "string") {
		return null
	}

	let value: unknown

	try {
		value = JSON.parse(text)
	} catch {
		return null
	}

	if (typeof value !== "object" || value === null || !("origin" in value) || typeof value.origin !== "string") {
		return null
	}

	const reachable = "reachable" in value ? strings(value.reachable) : null
	const page = "page" in value ? strings(value.page) : []

	return reachable === null || page === null ? null : { origin: value.origin, reachable, page }
}

// What is wrong with a scope's report: an origin other than the opaque one, a Node or IPC global, a readable part of
// the page.
export function scopeProblems(where: string, report: ScopeReport | null): string[] {
	if (report === null) {
		return [`${where}: no report`]
	}

	return [
		...(report.origin === "null" ? [] : [`${where}: origin ${report.origin}, not opaque`]),
		...report.reachable.map(name => `${where}: ${name} is defined`),
		...report.page.map(name => `${where}: ${name} is readable`)
	]
}

// A browser or URL opener, by its process's name or path in a process table line (support.ts processTable): Windows'
// "pid ppid created name path" with tabs, ps's "pid ppid lstart comm" elsewhere (comm a full path on macOS). On Linux
// comm is the kernel's task name, cut to 15 characters, so the longer names also match as their first 15
// (sensible-browse, chromium-browse, gnome-www-brows).
const OPENER =
	/(?:^|[\s\\/])(?:msedge|chrome|chromium(?:-browser?)?|firefox|firefox-bin|safari|brave|opera|xdg-open|sensible-browser?|x-www-browser|gnome-www-brows(?:er)?|kde-open5?|exo-open|gio)(?:\.exe)?(?=\s|$)/i

// The browsers and openers in `after` that were not running in `before` (two process tables).
export function openersStarted(before: string, after: string): string[] {
	const known = new Set(before.split("\n").map(line => line.trim()))

	return after
		.split("\n")
		.map(line => line.trim())
		.filter(line => line !== "" && !known.has(line) && OPENER.test(line))
}

export interface OpenerWatch {
	// Ends the watch with one last sample and answers every browser and opener seen, each once.
	stop: () => Promise<string[]>
}

// Samples the process table with `read` every `intervalMs` until stopped, for the browsers and openers not running in
// `before`: a short-lived opener (xdg-open hands the URL on and exits) shows only in a sample taken while it runs.
// One sample at a time; a sample's line carries its process's pid and start, so a process seen twice counts once.
export function watchOpeners(before: string, read: () => Promise<string>, intervalMs: number): OpenerWatch {
	const seen = new Set<string>()
	const stopped = new AbortController()
	let failure: Error | null = null

	const sample = async (): Promise<void> => {
		for (const line of openersStarted(before, await read())) {
			seen.add(line)
		}
	}

	const loop = (async () => {
		while (!stopped.signal.aborted) {
			await sample()
			await sleep(intervalMs, undefined, { signal: stopped.signal }).catch(() => undefined)
		}
	})().catch((error: unknown) => {
		failure = error instanceof Error ? error : new Error(String(error))
	})

	return {
		stop: async () => {
			stopped.abort()
			await loop

			if (failure !== null) {
				throw failure
			}

			await sample()

			return [...seen]
		}
	}
}
