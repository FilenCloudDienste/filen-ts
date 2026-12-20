import { runInNewContext } from "node:vm"
import { describe, expect, it } from "vitest"
import {
	escapeProbe,
	FRAME_PROBE,
	MACRO_FRAME_ALLOW,
	MACRO_FRAME_SANDBOX,
	MACRO_FRAME_SELECTOR,
	navigateProbe,
	NODE_GLOBALS,
	openersStarted,
	parseScopeReport,
	POST_TO_TOP_PROBE,
	SCOPE_PROBE,
	scopeGone,
	scopeProblems,
	selfNavigationVerdict,
	watchOpeners
} from "../../scripts/ci/e2e/macroSandbox.ts"
import { CHANNELS } from "../shared/channels.ts"

// What chain M evaluates in the macro sandbox and how it judges the answers, run here against fake scopes.

describe("e2e macro sandbox probes", () => {
	it("pins the frame's sandbox to the web host's", () => {
		expect(MACRO_FRAME_SANDBOX).toBe("allow-scripts")
		expect(MACRO_FRAME_ALLOW).toBe("")
		expect(MACRO_FRAME_SELECTOR).toBe('iframe[srcdoc*="/assets/macro-frame-"]')
	})

	it("reports a clean opaque scope as clean, and every Node or IPC global it finds", () => {
		const clean = parseScopeReport(runInNewContext(SCOPE_PROBE, { origin: "null" }))

		expect(clean).toEqual({ origin: "null", reachable: [], page: [] })
		expect(scopeProblems("worker", clean)).toEqual([])

		const leaky = parseScopeReport(
			runInNewContext(SCOPE_PROBE, { origin: "filen://app", require: () => undefined, process: {}, desktop: {} })
		)

		expect(scopeProblems("worker", leaky)).toEqual([
			"worker: origin filen://app, not opaque",
			"worker: require is defined",
			"worker: process is defined",
			"worker: desktop is defined"
		])
		expect(NODE_GLOBALS).toContain("ipcRenderer")
	})

	it("lists what of the page the frame can read, and nothing behind a cross-origin wall", () => {
		const wall = {
			get desktop(): never {
				throw new Error("SecurityError")
			},
			get document(): never {
				throw new Error("SecurityError")
			},
			get ipcRenderer(): never {
				throw new Error("SecurityError")
			}
		}
		const walled = parseScopeReport(runInNewContext(FRAME_PROBE, { origin: "null", window: { parent: wall, top: wall } }))

		expect(scopeProblems("frame", walled)).toEqual([])

		const open = { desktop: {}, document: {} }
		const reached = parseScopeReport(runInNewContext(FRAME_PROBE, { origin: "null", window: { parent: open, top: open } }))

		expect(scopeProblems("frame", reached)).toEqual([
			"frame: parent.desktop is readable",
			"frame: top.desktop is readable",
			"frame: parent.document is readable"
		])
	})

	it("treats an answer that is not a report as no report", () => {
		expect(parseScopeReport(undefined)).toBeNull()
		expect(parseScopeReport("not json")).toBeNull()
		expect(parseScopeReport('{"origin":"null","reachable":[1]}')).toBeNull()
		expect(scopeProblems("frame", null)).toEqual(["frame: no report"])
	})

	it("posts every IPC channel name to the parent and the top", () => {
		const received: unknown[] = []
		const target = { postMessage: (message: unknown) => received.push(message) }
		const answer = JSON.parse(String(runInNewContext(POST_TO_TOP_PROBE, { window: { parent: target, top: target } }))) as {
			posted: number
		}
		const channels = Object.values(CHANNELS)

		expect(answer.posted).toBe(channels.length * 4)
		expect(received).toContainEqual({ channel: CHANNELS.sessionClear, args: [] })
		expect(received).toContainEqual([CHANNELS.prefsSet])
	})

	it("tries a popup, a target=_blank link and a top navigation, each to its own URL, and reports each outcome", () => {
		const opened: string[] = []
		const clicked: string[] = []
		const window = {
			open: (url: string) => {
				opened.push(url)

				return null
			},
			top: {
				location: {
					set href(_url: string) {
						throw Object.assign(new Error("blocked"), { name: "SecurityError" })
					}
				}
			}
		}
		const document = {
			createElement: () => {
				const link = { href: "", target: "", click: () => clicked.push(`${link.href} ${link.target}`), remove: () => undefined }

				return link
			},
			documentElement: { append: () => undefined }
		}
		const answer = runInNewContext(
			escapeProbe({ popup: "http://127.0.0.1:1/popup", link: "http://127.0.0.1:1/link", top: "http://127.0.0.1:1/top" }),
			{
				window,
				document
			}
		)

		expect(JSON.parse(String(answer))).toEqual({ open: "null", link: "clicked", top: "threw SecurityError" })
		expect(opened).toEqual(["http://127.0.0.1:1/popup"])
		expect(clicked).toEqual(["http://127.0.0.1:1/link _blank"])
	})

	it("navigates the frame itself", () => {
		const location = { href: "about:srcdoc" }

		expect(JSON.parse(String(runInNewContext(navigateProbe("filen://app/"), { location })))).toEqual({ assigned: true })
		expect(location.href).toBe("filen://app/")
	})

	it("runs every probe in a scope whose eval, timers and network globals throw, as the sandbox's lockdown leaves it", () => {
		const locked = (globals: Record<string, unknown>): Record<string, unknown> => {
			for (const name of ["eval", "Function", "setInterval", "setTimeout", "queueMicrotask", "fetch", "WebSocket", "importScripts"]) {
				Object.defineProperty(globals, name, {
					configurable: false,
					get() {
						throw new TypeError(`${name} is not available to macros`)
					}
				})
			}

			return globals
		}
		const window = { parent: { postMessage: () => undefined }, top: { postMessage: () => undefined } }

		expect(parseScopeReport(runInNewContext(SCOPE_PROBE, locked({ origin: "null" })))).toEqual({
			origin: "null",
			reachable: [],
			page: []
		})
		expect(parseScopeReport(runInNewContext(FRAME_PROBE, locked({ origin: "null", window })))).toEqual({
			origin: "null",
			reachable: [],
			page: []
		})
		expect(JSON.parse(String(runInNewContext(POST_TO_TOP_PROBE, locked({ window }))))).toEqual({
			posted: Object.values(CHANNELS).length * 4
		})
		expect(JSON.parse(String(runInNewContext(navigateProbe("https://127.0.0.1:1/"), locked({ location: {} }))))).toEqual({
			assigned: true
		})
	})

	it("counts a blocked self-navigation only once the location was assigned, and a scope gone only with the removal", () => {
		const assigned = { answer: JSON.stringify({ assigned: true }) }
		const gone = { error: "Execution context was destroyed." }

		expect(selfNavigationVerdict(assigned, true, null)).toEqual({ outcome: "removed (the location assigned)" })
		expect(selfNavigationVerdict(assigned, false, "about:srcdoc")).toEqual({
			outcome: "blocked: the location assigned, the frame still at its own document"
		})
		expect(selfNavigationVerdict(assigned, false, "https://127.0.0.1:1/navigate")).toHaveProperty("problem")
		expect(selfNavigationVerdict(gone, true, null)).toHaveProperty("outcome")
		expect(selfNavigationVerdict(gone, false, "about:srcdoc")).toHaveProperty("problem")
		expect(selfNavigationVerdict({ error: "the target detached" }, true, null)).toHaveProperty("outcome")
		// An evaluation that never ran the probe passes neither way.
		for (const removed of [true, false]) {
			expect(
				selfNavigationVerdict({ error: "TypeError: setInterval is not available to macros" }, removed, "about:srcdoc")
			).toHaveProperty("problem")
			expect(selfNavigationVerdict({ answer: undefined }, removed, "about:srcdoc")).toHaveProperty("problem")
		}

		expect(scopeGone("Cannot find context with specified id")).toBe(true)
		expect(scopeGone("Inspected target navigated or closed")).toBe(true)
		expect(scopeGone("ReferenceError: location is not defined")).toBe(false)
	})

	it("finds browsers and openers started between two process tables, on every OS's format", () => {
		const before = [
			"  PID  PPID STARTED                          COMMAND",
			"  100     1 Fri Dec 19 10:00:00 2026     /Applications/Filen.app/Contents/MacOS/Filen",
			"  101     1 Fri Dec 19 10:00:00 2026     /System/Library/CoreServices/SafariSupport.bundle/Contents/MacOS/SafariLaunchAgent"
		].join("\n")
		const after = [
			before,
			"  200     1 Fri Dec 19 10:01:00 2026     /Applications/Safari.app/Contents/MacOS/Safari",
			"  201     1 Fri Dec 19 10:01:00 2026     /Applications/Filen.app/Contents/Frameworks/Filen Helper.app/Contents/MacOS/Filen Helper",
			"  202     1 Fri Dec 19 10:01:00 2026     xdg-open",
			"300\t4\t2026-12-19T10:01:00Z\tmsedge.exe\tC:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
			"301\t4\t2026-12-19T10:01:00Z\tmsedgewebview2.exe\tC:\\Program Files (x86)\\Microsoft\\EdgeWebView\\msedgewebview2.exe",
			"302\t4\t2026-12-19T10:01:00Z\tMicrosoftEdgeUpdate.exe\tC:\\Program Files (x86)\\Microsoft\\EdgeUpdate\\MicrosoftEdgeUpdate.exe"
		].join("\n")

		expect(openersStarted(before, after)).toEqual([
			"200     1 Fri Dec 19 10:01:00 2026     /Applications/Safari.app/Contents/MacOS/Safari",
			"202     1 Fri Dec 19 10:01:00 2026     xdg-open",
			"300\t4\t2026-12-19T10:01:00Z\tmsedge.exe\tC:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe"
		])
		expect(openersStarted(after, after)).toEqual([])
	})

	it("finds Linux openers by the 15-character task names ps shows for them", () => {
		const after = [
			"  400     1 Fri Dec 19 10:01:00 2026 sensible-browse",
			"  401     1 Fri Dec 19 10:01:00 2026 chromium-browse",
			"  402     1 Fri Dec 19 10:01:00 2026 gnome-www-brows",
			"  403     1 Fri Dec 19 10:01:00 2026 x-www-browser",
			"  404     1 Fri Dec 19 10:01:00 2026 chromium",
			"  405     1 Fri Dec 19 10:01:00 2026 xdg-open",
			"  406     1 Fri Dec 19 10:01:00 2026 chromium-helper",
			"  407     1 Fri Dec 19 10:01:00 2026 sensible-editor"
		].join("\n")

		expect(openersStarted("", after)).toEqual(
			after
				.split("\n")
				.slice(0, 6)
				.map(line => line.trim())
		)
	})

	it("sees an opener that exits between the act and the window's end, once however many samples show it", async () => {
		const before = "  100     1 Fri Dec 19 10:00:00 2026 filen"
		const opener = "  500     1 Fri Dec 19 10:01:00 2026 xdg-open"
		const browser = "  501     1 Fri Dec 19 10:01:01 2026 firefox"
		const tables = [before, `${before}\n${opener}`, `${before}\n${opener}`, before]
		let reads = 0
		const watch = watchOpeners(
			before,
			async () => {
				reads++

				return tables[reads - 1] ?? `${before}\n${browser}`
			},
			1
		)

		await new Promise(resolve => {
			setTimeout(resolve, 50)
		})

		const started = await watch.stop()

		expect(reads).toBeGreaterThan(tables.length)
		expect(started).toEqual([opener.trim(), browser.trim()])
	})

	it("takes a last sample on stop and answers nothing when no opener ran", async () => {
		let reads = 0
		const watch = watchOpeners(
			"a",
			async () => {
				reads++

				return "a"
			},
			60_000
		)

		expect(await watch.stop()).toEqual([])
		expect(reads).toBe(2)
	})

	it("fails the stop when a sample failed", async () => {
		const watch = watchOpeners(
			"",
			async () => {
				throw new Error("ps failed")
			},
			1
		)

		await expect(watch.stop()).rejects.toThrow("ps failed")
	})
})
