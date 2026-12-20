// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const { recoverIfNewerBuild } = vi.hoisted(() => ({ recoverIfNewerBuild: vi.fn() }))

vi.mock("@/lib/appUpdate", () => ({ recoverIfNewerBuild }))
import {
	MACRO_LOAD_LIMITS,
	MACRO_RUN_INIT_LIMITS,
	macroMessageBytes,
	macroReplyBytes,
	type MacroReply,
	type MacroRunInit
} from "@filen/office/core/macros/bridge/protocol"
import type { MacroRunResult } from "@filen/office/core/macros/lang/vm"
import { MACRO_BRIDGE_LIMITS, MACRO_LEDGER_COSTS, MACRO_RUN_LIMITS, MACRO_UTF16_UNIT_BYTES } from "@filen/office/core/macros/limits"
import {
	MACRO_FRAME_READY_TIMEOUT_MS,
	MACRO_LOAD_TIMEOUT_MS,
	MACRO_STOP_GRACE_MS,
	type MacroCallServer,
	type MacroFrameRemoval,
	MacroSandboxHost,
	type MacroSandboxRunResult
} from "@/features/office/macros/sandboxHost"
import { runPreviewDisposers } from "@/lib/workers/previewDisposers"

const ASSETS = { frame: "/assets/macro-frame-0123abcd.js", engine: "/assets/macro-frame-engine-89abcdef.js" }

// The page side of the macro sandbox: one frame per document,
// kept between runs and dropped with its state on removal; the handshake answered only for the frame's own READY;
// the heartbeat, busy and host-time watchdogs; Stop; navigation; protocol violations.

// A MessagePort pair delivering on microtasks.
class FakePort extends EventTarget {
	other: FakePort | null = null
	closed = false

	postMessage(data: unknown): void {
		const other = this.other

		if (this.closed || other === null) {
			return
		}

		queueMicrotask(() => {
			if (!other.closed) {
				other.dispatchEvent(new MessageEvent("message", { data }))
			}
		})
	}

	start(): void {
		// Delivery starts at once.
	}

	close(): void {
		this.closed = true
	}
}

// What the sandbox's worker would do: it sees what the page sends, and answers through the test.
class Sandbox {
	readonly received: Record<string, unknown>[] = []
	readonly port: FakePort

	constructor(port: FakePort) {
		this.port = port
		port.addEventListener("message", event => {
			this.received.push((event as MessageEvent).data as Record<string, unknown>)
		})
	}

	send(data: unknown): void {
		this.port.postMessage(data)
	}

	of(type: string): Record<string, unknown>[] {
		return this.received.filter(message => message["type"] === type)
	}

	lastRun(): number {
		const run = this.of("run").at(-1)?.["run"]

		if (typeof run !== "number") {
			throw new Error("no run was sent")
		}

		return run
	}

	done(result: Partial<MacroRunResult> = {}, run = this.lastRun()): void {
		this.send({ type: "done", run, result: runResult(result), bridge: { calls: 1, cellsWritten: 2, cellsRead: 3, dialogs: 0 } })
	}
}

function runResult(overrides: Partial<MacroRunResult> = {}): MacroRunResult {
	return {
		outcome: "done",
		error: undefined,
		termination: undefined,
		terminationMessage: undefined,
		removeFrame: false,
		output: "",
		outputTruncated: false,
		refusals: [],
		instructions: 10,
		busyMs: 1,
		ledgerPeak: 100,
		...overrides
	}
}

const PROCEDURES = [
	{ index: 0, module: "Module1", name: "Main", notRunnable: undefined },
	{ index: 1, module: "Broken", name: "Run", notRunnable: "compile error" }
]

const OK: MacroReply = { outcome: "ok", result: {} }

interface Harness {
	readonly host: MacroSandboxHost
	readonly removed: MacroFrameRemoval[]
	readonly sandboxes: Sandbox[]
}

function harness(): Harness {
	const removed: MacroFrameRemoval[] = []
	const sandboxes: Sandbox[] = []
	const host = new MacroSandboxHost({
		assets: ASSETS,
		project: {
			host: "excel",
			language: "vba",
			modules: [{ name: "Module1", kind: "standard", source: "Sub Main()\nEnd Sub", attributes: [] }]
		},
		onRemoved: reason => {
			removed.push(reason)
		},
		now: () => Date.now(),
		createChannel: () => {
			const port1 = new FakePort()
			const port2 = new FakePort()

			port1.other = port2
			port2.other = port1
			sandboxes.push(new Sandbox(port2))

			return { port1: port1 as unknown as MessagePort, port2: port2 as unknown as MessagePort }
		}
	})

	return { host, removed, sandboxes }
}

function frames(): HTMLIFrameElement[] {
	return [...document.querySelectorAll("iframe")]
}

function onlyFrame(): HTMLIFrameElement {
	const [frame, ...rest] = frames()

	if (frame === undefined || rest.length > 0) {
		throw new Error(`expected one frame, found ${String(frames().length)}`)
	}

	return frame
}

function fromFrame(frame: HTMLIFrameElement, data: unknown, source: unknown = frame.contentWindow): void {
	window.dispatchEvent(new MessageEvent("message", { data, source: source as Window }))
}

function spyPost(frame: HTMLIFrameElement): ReturnType<typeof vi.fn> {
	const post = vi.fn()

	Object.defineProperty(frame.contentWindow, "postMessage", { value: post, configurable: true })

	return post
}

async function settle(ms = 0): Promise<void> {
	await vi.advanceTimersByTimeAsync(ms)
}

// Brings the newest frame up: READY, then the project's listing. Returns its sandbox.
async function bringUp(h: Harness): Promise<Sandbox> {
	await settle()

	const frame = frames().at(-1)

	if (frame === undefined) {
		throw new Error("no frame")
	}

	spyPost(frame)
	fromFrame(frame, { ready: true })
	await settle()

	const sandbox = h.sandboxes.at(-1)

	if (sandbox === undefined) {
		throw new Error("no channel")
	}

	expect(sandbox.of("load")).toHaveLength(1)
	sandbox.send({ type: "loaded", procedures: PROCEDURES })
	await settle()

	return sandbox
}

function capture(promise: Promise<MacroSandboxRunResult>): { value: MacroSandboxRunResult | undefined } {
	const box: { value: MacroSandboxRunResult | undefined } = { value: undefined }

	void promise.then(value => {
		box.value = value
	})

	return box
}

const serveOk: MacroCallServer = () => OK

beforeEach(() => {
	vi.useFakeTimers()
	recoverIfNewerBuild.mockClear()
})

afterEach(() => {
	runPreviewDisposers()
	document.body.replaceChildren()
	vi.useRealTimers()
})

describe("the sandbox frame and its handshake", () => {
	it("creates one sandboxed frame at the first run, connects only on the frame's own READY, and loads the project once", async () => {
		const h = harness()

		expect(h.host.hasFrame).toBe(false)

		const outcome = capture(h.host.run({ procedure: 0, init: { host: "sheet" }, serve: serveOk }))

		await settle()

		const frame = onlyFrame()
		const post = spyPost(frame)

		expect(frame.getAttribute("sandbox")).toBe("allow-scripts")
		expect(frame.getAttribute("allow")).toBe("")
		expect(frame.srcdoc).toContain("http://localhost:3000/assets/macro-frame-0123abcd.js")
		expect(frame.srcdoc).toContain("http://localhost:3000/assets/macro-frame-engine-89abcdef.js")

		// Not the frame's window, not exactly READY: ignored.
		fromFrame(frame, { ready: true }, window)
		fromFrame(frame, { ready: true, port: 1 })
		fromFrame(frame, { ready: "true" })
		await settle()
		expect(post).not.toHaveBeenCalled()

		fromFrame(frame, { ready: true })
		fromFrame(frame, { ready: true })
		await settle()
		expect(post).toHaveBeenCalledTimes(1)
		expect(post.mock.calls[0]?.[0]).toEqual({ connect: true })
		expect(post.mock.calls[0]?.[1]).toBe("*")
		expect(post.mock.calls[0]?.[2]).toHaveLength(1)

		const sandbox = h.sandboxes[0]

		expect(h.sandboxes).toHaveLength(1)
		expect(sandbox?.of("load")).toEqual([
			{
				type: "load",
				host: "excel",
				language: "vba",
				modules: [{ name: "Module1", kind: "standard", source: "Sub Main()\nEnd Sub", attributes: [] }]
			}
		])

		sandbox?.send({ type: "loaded", procedures: PROCEDURES })
		await settle()
		expect(sandbox?.of("run")).toEqual([{ type: "run", run: 1, procedure: 0, init: { host: "sheet" } }])

		sandbox?.done()
		await settle()
		expect(outcome.value?.result.outcome).toBe("done")
		expect(outcome.value?.bridge).toEqual({ calls: 1, cellsWritten: 2, cellsRead: 3, dialogs: 0 })
		expect(outcome.value?.removed).toBeUndefined()
		expect(h.host.hasFrame).toBe(true)
		expect(h.host.running).toBe(false)
	})

	it("removes a frame whose script never says READY", async () => {
		const h = harness()
		const outcome = capture(h.host.run({ procedure: 0, init: { host: "sheet" }, serve: serveOk }))

		await settle(MACRO_FRAME_READY_TIMEOUT_MS + 1)

		expect(frames()).toHaveLength(0)
		expect(h.removed).toEqual(["unavailable"])
		expect(outcome.value?.removed).toBe("unavailable")
		expect(outcome.value?.result.outcome).toBe("terminated")
		// A frame whose content-hashed scripts are gone after a deploy never starts: the page checks for a newer build.
		expect(recoverIfNewerBuild).toHaveBeenCalledTimes(1)
	})

	it("removes a frame whose project does not load in time", async () => {
		const h = harness()
		const outcome = capture(h.host.run({ procedure: 0, init: { host: "sheet" }, serve: serveOk }))

		await settle()
		spyPost(onlyFrame())
		fromFrame(onlyFrame(), { ready: true })
		await settle(MACRO_LOAD_TIMEOUT_MS + 1)

		expect(frames()).toHaveLength(0)
		expect(h.removed).toEqual(["watchdog"])
		expect(outcome.value?.removed).toBe("watchdog")
	})

	it("refuses a procedure that is not runnable or unknown, and a second run at once", async () => {
		const h = harness()
		const first = capture(h.host.run({ procedure: 0, init: { host: "sheet" }, serve: serveOk }))

		await expect(h.host.run({ procedure: 0, init: { host: "sheet" }, serve: serveOk })).rejects.toThrow(/already running/)

		const sandbox = await bringUp(h)

		sandbox.done()
		await settle()
		expect(first.value?.result.outcome).toBe("done")

		await expect(h.host.run({ procedure: 1, init: { host: "sheet" }, serve: serveOk })).rejects.toThrow(/cannot be run/)
		await expect(h.host.run({ procedure: 7, init: { host: "sheet" }, serve: serveOk })).rejects.toThrow(/cannot be run/)
		expect(sandbox.of("run")).toHaveLength(1)
	})

	it("refuses a project whose model does not fit its language, and a run on another kind of document", async () => {
		const modules = [{ name: "Module1", kind: "standard" as const, source: "Sub Main()\nEnd Sub", attributes: [] }]

		expect(() => new MacroSandboxHost({ assets: ASSETS, project: { host: "basic", language: "vba", modules } })).toThrow(/fit/)
		expect(() => new MacroSandboxHost({ assets: ASSETS, project: { host: "word", language: "basic", modules } })).toThrow(/fit/)

		const h = harness()

		await expect(h.host.run({ procedure: 0, init: { host: "deck" }, serve: serveOk })).rejects.toThrow(/not the project's/)
		expect(h.host.hasFrame).toBe(false)
	})

	it("lists the project's procedures as fresh objects", async () => {
		const h = harness()
		const listing = h.host.procedures()
		const sandbox = await bringUp(h)
		const procedures = await listing

		expect(procedures).toEqual(PROCEDURES)
		expect(Object.isFrozen(procedures?.[0])).toBe(true)
		expect(sandbox.of("load")).toHaveLength(1)
	})

	it("sends an init within the sandbox's caps: the selection's first ranges and the names' leading characters", async () => {
		const h = harness()
		const cap = MACRO_RUN_INIT_LIMITS.nameChars
		const range = { startRow: 0, startCol: 0, endRow: 0, endCol: 0 }
		const init: MacroRunInit = {
			host: "sheet",
			caller: "c".repeat(cap + 1),
			workbookName: "w".repeat(cap + 5),
			workbookCodeName: "ThisWorkbook",
			sheet: {
				active: 0,
				selection: Array.from({ length: MACRO_RUN_INIT_LIMITS.selectionRanges + 3 }, (_, row) => ({
					...range,
					startRow: row,
					endRow: row
				})),
				activeCell: { row: 0, col: 0 }
			}
		}
		const outcome = capture(h.host.run({ procedure: 0, init, serve: serveOk }))
		const sandbox = await bringUp(h)
		const sent = sandbox.of("run")[0]?.["init"] as MacroRunInit

		expect(sent.caller).toBe("c".repeat(cap))
		expect(sent.workbookName).toBe("w".repeat(cap))
		expect(sent.workbookCodeName).toBe("ThisWorkbook")
		expect(sent.sheet?.selection).toHaveLength(MACRO_RUN_INIT_LIMITS.selectionRanges)
		expect(sent.sheet?.selection.at(-1)?.startRow).toBe(MACRO_RUN_INIT_LIMITS.selectionRanges - 1)
		expect(sent.sheet?.activeCell).toEqual({ row: 0, col: 0 })
		expect(init.sheet?.selection).toHaveLength(MACRO_RUN_INIT_LIMITS.selectionRanges + 3)

		sandbox.done()
		await settle()
		expect(outcome.value?.result.outcome).toBe("done")
		expect(h.host.hasFrame).toBe(true)
	})

	it("refuses a project with a module past the sandbox's attribute cap", () => {
		const attribute = { name: "VB_Name", value: "Module1", member: undefined }
		const modules = [
			{
				name: "Module1",
				kind: "standard" as const,
				source: "Sub Main()\nEnd Sub",
				attributes: Array.from({ length: MACRO_LOAD_LIMITS.attributesPerModule + 1 }, () => attribute)
			}
		]

		expect(() => new MacroSandboxHost({ assets: ASSETS, project: { host: "excel", language: "vba", modules } })).toThrow(/fit/)
	})
})

describe("frame lifetime", () => {
	it("keeps the frame and its state across two runs, and starts fresh after a removal", async () => {
		const h = harness()
		const first = capture(h.host.run({ procedure: 0, init: { host: "sheet" }, serve: serveOk }))
		const sandbox = await bringUp(h)

		sandbox.done()
		await settle()

		const frame = onlyFrame()
		const second = capture(h.host.run({ procedure: 0, init: { host: "sheet" }, serve: serveOk }))

		await settle()
		expect(onlyFrame()).toBe(frame)
		expect(sandbox.of("load")).toHaveLength(1)
		expect(sandbox.of("run").map(message => message["run"])).toEqual([1, 2])

		sandbox.done()
		await settle()
		expect(first.value?.removed).toBeUndefined()
		expect(second.value?.removed).toBeUndefined()
		expect(h.sandboxes).toHaveLength(1)

		// [Disable]: the frame, and the project state in its worker, are gone.
		h.host.remove("disable")
		expect(frames()).toHaveLength(0)
		expect(h.host.hasFrame).toBe(false)
		expect(h.removed).toEqual(["disable"])
		expect(sandbox.port.other?.closed).toBe(true)

		const third = capture(h.host.run({ procedure: 0, init: { host: "sheet" }, serve: serveOk }))
		const fresh = await bringUp(h)

		expect(onlyFrame()).not.toBe(frame)
		expect(fresh).not.toBe(sandbox)
		expect(fresh.of("load")).toHaveLength(1)
		fresh.done()
		await settle()
		expect(third.value?.result.outcome).toBe("done")
	})

	it("removes the frame at sign-out and on dispose, and runs nothing after dispose", async () => {
		const h = harness()

		void h.host.procedures()
		await bringUp(h)
		runPreviewDisposers()
		expect(frames()).toHaveLength(0)
		expect(h.removed).toEqual(["signOut"])

		void h.host.procedures()
		await bringUp(h)
		h.host.dispose()
		expect(frames()).toHaveLength(0)
		expect(h.removed).toEqual(["signOut", "close"])
		expect(recoverIfNewerBuild).not.toHaveBeenCalled()
		await expect(h.host.run({ procedure: 0, init: { host: "sheet" }, serve: serveOk })).rejects.toThrow(/disposed/)
		expect(await h.host.procedures()).toBeNull()
	})

	it("removes a frame that loads a second time (it navigated), ending its run", async () => {
		const h = harness()
		const outcome = capture(h.host.run({ procedure: 0, init: { host: "sheet" }, serve: serveOk }))

		await bringUp(h)

		// The frame's own document load (jsdom fires it for the srcdoc) is not a navigation.
		const frame = onlyFrame()

		frame.dispatchEvent(new Event("load"))
		frame.dispatchEvent(new Event("load"))
		await settle()

		expect(frames()).toHaveLength(0)
		expect(h.removed).toEqual(["navigation"])
		expect(outcome.value?.removed).toBe("navigation")
		expect(outcome.value?.result.termination).toBe("protocol")
	})

	it("removes the frame after a run the sandbox says loses it, and keeps it after an ordinary error", async () => {
		const h = harness()
		const first = capture(h.host.run({ procedure: 0, init: { host: "sheet" }, serve: serveOk }))
		const sandbox = await bringUp(h)

		sandbox.done({
			outcome: "error",
			error: { number: 9, description: "Subscript out of range", source: "VBAProject", module: "Module1", procedure: "Main", line: 3 }
		})
		await settle()
		expect(first.value?.result.error?.number).toBe(9)
		expect(first.value?.removed).toBeUndefined()
		expect(frames()).toHaveLength(1)

		const second = capture(h.host.run({ procedure: 0, init: { host: "sheet" }, serve: serveOk }))

		await settle()
		// A memory termination whose removeFrame flag lies: the page decides from the reason too.
		sandbox.done({ outcome: "terminated", termination: "memory", terminationMessage: "out of memory", removeFrame: false })
		await settle()
		expect(second.value?.removed).toBe("terminated")
		expect(frames()).toHaveLength(0)
		expect(h.removed).toEqual(["terminated"])
	})

	it("hands back the run's result as a fresh copy", async () => {
		const h = harness()
		const outcome = capture(h.host.run({ procedure: 0, init: { host: "sheet" }, serve: serveOk }))
		const sandbox = await bringUp(h)

		sandbox.done({ output: "hello\r\n", refusals: [{ kind: "files", name: "Scripting.FileSystemObject", count: 2 }] })
		await settle()
		expect(outcome.value?.result.output).toBe("hello\r\n")
		expect(outcome.value?.result.refusals).toEqual([{ kind: "files", name: "Scripting.FileSystemObject", count: 2 }])
		expect(Object.isFrozen(outcome.value?.result)).toBe(true)
		expect(Object.isFrozen(outcome.value?.result.refusals[0])).toBe(true)
	})
})

describe("the watchdog", () => {
	it("removes the frame when heartbeats stop", async () => {
		const h = harness()
		const outcome = capture(h.host.run({ procedure: 0, init: { host: "sheet" }, serve: serveOk }))
		const sandbox = await bringUp(h)

		for (let i = 0; i < 8; i++) {
			await settle(MACRO_RUN_LIMITS.heartbeatIntervalMs)
			sandbox.send({ type: "heartbeat", run: sandbox.lastRun() })
		}

		await settle()
		expect(frames()).toHaveLength(1)

		await settle(MACRO_RUN_LIMITS.heartbeatTimeoutMs + MACRO_RUN_LIMITS.heartbeatIntervalMs)
		expect(frames()).toHaveLength(0)
		expect(outcome.value?.removed).toBe("watchdog")
		expect(outcome.value?.result.termination).toBe("watchdog")
		expect(h.removed).toEqual(["watchdog"])
	})

	it("removes the frame when busy time passes the limit, heartbeats or not", async () => {
		const h = harness()
		const outcome = capture(h.host.run({ procedure: 0, init: { host: "sheet" }, serve: serveOk }))
		const sandbox = await bringUp(h)
		const steps = (MACRO_RUN_LIMITS.busyMs + 2 * MACRO_RUN_LIMITS.heartbeatIntervalMs) / MACRO_RUN_LIMITS.heartbeatIntervalMs

		for (let i = 0; i < steps && outcome.value === undefined; i++) {
			sandbox.send({ type: "heartbeat", run: sandbox.lastRun() })
			await settle(MACRO_RUN_LIMITS.heartbeatIntervalMs)
		}

		expect(outcome.value?.removed).toBe("busy")
		expect(outcome.value?.result.termination).toBe("busy")
		expect(frames()).toHaveLength(0)
	})

	it("does not count the page's time serving calls as busy time or as heartbeat silence", async () => {
		const h = harness()
		let release: (reply: MacroReply) => void = () => undefined
		const serve: MacroCallServer = () =>
			new Promise<MacroReply>(resolve => {
				release = resolve
			})
		const outcome = capture(h.host.run({ procedure: 0, init: { host: "sheet" }, serve }))
		const sandbox = await bringUp(h)

		sandbox.send({ type: "call", seq: 1, call: { op: "dialog.msgbox", prompt: "Hi", buttons: 0 } })
		// A dialog open for a minute: no budget counts it.
		await settle(60_000)
		expect(frames()).toHaveLength(1)

		release({ outcome: "ok", result: { button: 1 } })
		await settle()

		const reply = sandbox.of("reply")[0]

		expect(reply?.["seq"]).toBe(1)
		expect(reply?.["reply"]).toEqual({ outcome: "ok", result: { button: 1 } })
		sandbox.done()
		await settle()
		expect(outcome.value?.removed).toBeUndefined()
		expect(outcome.value?.hostMs).toBe(0)
	})

	it("ends the run with hostTime when serving calls takes too long, and keeps the frame", async () => {
		const h = harness()
		const signals: AbortSignal[] = []
		const serve: MacroCallServer = (_call, signal) => {
			signals.push(signal)

			return new Promise<MacroReply>(() => undefined)
		}
		const outcome = capture(h.host.run({ procedure: 0, init: { host: "sheet" }, serve }))
		const sandbox = await bringUp(h)

		sandbox.send({ type: "call", seq: 4, call: { op: "sheet.list" } })
		await settle(MACRO_RUN_LIMITS.hostMs - MACRO_RUN_LIMITS.heartbeatIntervalMs)
		expect(sandbox.of("reply")).toHaveLength(0)

		await settle(2 * MACRO_RUN_LIMITS.heartbeatIntervalMs)

		const reply = sandbox.of("reply")[0]

		expect(signals[0]?.aborted).toBe(true)
		expect(reply?.["seq"]).toBe(4)
		expect(reply?.["reply"]).toMatchObject({ outcome: "terminated", reason: "hostTime" })
		expect(reply?.["bytes"]).toBe(macroReplyBytes(reply?.["reply"]))

		sandbox.done({ outcome: "terminated", termination: "hostTime", terminationMessage: "ran too long" })
		await settle()
		expect(outcome.value?.result.termination).toBe("hostTime")
		expect(outcome.value?.removed).toBeUndefined()
		expect(outcome.value?.hostMs).toBeGreaterThan(MACRO_RUN_LIMITS.hostMs)
		expect(frames()).toHaveLength(1)
	})

	it("adds host time up over the run's calls", async () => {
		const h = harness()
		const serve: MacroCallServer = () =>
			new Promise<MacroReply>(resolve => {
				setTimeout(() => {
					resolve(OK)
				}, 4000)
			})
		const outcome = capture(h.host.run({ procedure: 0, init: { host: "sheet" }, serve }))
		const sandbox = await bringUp(h)

		for (let seq = 1; seq <= 3; seq++) {
			sandbox.send({ type: "call", seq, call: { op: "sheet.list" } })
			await settle(4000)
		}

		const replies = sandbox.of("reply").map(message => message["reply"])

		expect(replies[0]).toEqual(OK)
		expect(replies[1]).toEqual(OK)
		expect(replies[2]).toMatchObject({ outcome: "terminated", reason: "hostTime" })

		sandbox.done({ outcome: "terminated", termination: "hostTime" })
		await settle()
		expect(outcome.value?.hostMs).toBeGreaterThanOrEqual(MACRO_RUN_LIMITS.hostMs)
	})

	it("sends each reply with its declared size", async () => {
		const h = harness()
		const replies: MacroReply[] = [
			{ outcome: "ok", result: { kinds: new Uint8Array(0), strings: [""] } },
			{ outcome: "ok", result: { kinds: new Uint8Array(1000), strings: ["x".repeat(10)] } }
		]
		let next = 0
		const outcome = capture(
			h.host.run({
				procedure: 0,
				init: { host: "sheet" },
				serve: () => {
					const reply = replies[next++]

					if (reply === undefined) {
						throw new Error("no more replies")
					}

					return reply
				}
			})
		)
		const sandbox = await bringUp(h)

		for (let seq = 0; seq < replies.length; seq++) {
			sandbox.send({ type: "call", seq, call: { op: "sheet.read" } })
			await settle()
		}

		const sent = sandbox.of("reply")
		const small = sent[0]?.["bytes"]
		const large = sent[1]?.["bytes"]

		expect(sent.map(message => message["seq"])).toEqual([0, 1])
		expect(small).toBe(macroReplyBytes(replies[0]))
		expect(large).toBe(macroReplyBytes(replies[1]))
		// Every byte of the payload is declared: the typed array's bytes and the string's characters.
		expect(typeof small === "number" && typeof large === "number" ? large - small : NaN).toBe(
			1000 + 10 * MACRO_LEDGER_COSTS.stringPerChar
		)
		expect(small).toBeGreaterThan(0)
		sandbox.done()
		await settle()
		expect(outcome.value?.result.outcome).toBe("done")
	})

	it("declares a reply within the message cap in ledger units, even past the cap", async () => {
		const h = harness()
		// Many short strings: small as a message, larger at the ledger's costs.
		const strings = Array.from({ length: 64_000 }, () => "Customer name 1234567890 abcde")
		const outcome = capture(
			h.host.run({ procedure: 0, init: { host: "sheet" }, serve: () => ({ outcome: "ok", result: { strings } }) })
		)
		const sandbox = await bringUp(h)

		sandbox.send({ type: "call", seq: 0, call: { op: "sheet.read" } })
		await settle()

		const reply = sandbox.of("reply")[0]

		expect(reply?.["reply"]).toMatchObject({ outcome: "ok" })
		expect(macroMessageBytes(reply?.["reply"])).toBeLessThanOrEqual(MACRO_BRIDGE_LIMITS.messageBytes)
		expect(reply?.["bytes"]).toBe(macroReplyBytes(reply?.["reply"]))
		sandbox.done()
		await settle()
		expect(outcome.value?.result.outcome).toBe("done")
	})

	it("answers a reply over the message cap with hostBudget instead", async () => {
		const h = harness()
		const huge = "x".repeat(Math.ceil(MACRO_BRIDGE_LIMITS.messageBytes / MACRO_UTF16_UNIT_BYTES) + 1)
		const outcome = capture(
			h.host.run({ procedure: 0, init: { host: "sheet" }, serve: () => ({ outcome: "ok", result: { strings: [huge] } }) })
		)
		const sandbox = await bringUp(h)

		sandbox.send({ type: "call", seq: 3, call: { op: "sheet.read" } })
		await settle()

		const reply = sandbox.of("reply")[0]

		expect(reply?.["seq"]).toBe(3)
		expect(reply?.["reply"]).toMatchObject({ outcome: "terminated", reason: "hostBudget" })
		expect(reply?.["bytes"]).toBe(macroReplyBytes(reply?.["reply"]))
		expect(macroMessageBytes(reply?.["reply"])).toBeLessThanOrEqual(MACRO_BRIDGE_LIMITS.messageBytes)

		// The sandbox reports the same reason with its own message and an error: the page's termination replaces both.
		sandbox.done({
			outcome: "terminated",
			termination: "hostBudget",
			terminationMessage: "spoofed",
			error: { number: 1, description: "spoofed", source: "", module: "", procedure: "", line: 0 }
		})
		await settle()
		expect(outcome.value?.result.termination).toBe("hostBudget")
		expect(outcome.value?.result.terminationMessage).toBe((reply?.["reply"] as { message: string }).message)
		expect(outcome.value?.result.error).toBeUndefined()
		expect(outcome.value?.removed).toBeUndefined()
		expect(frames()).toHaveLength(1)
	})

	it("removes the frame at the run's end when the page answered a call with a protocol termination", async () => {
		const h = harness()
		const outcome = capture(
			h.host.run({
				procedure: 0,
				init: { host: "sheet" },
				serve: () => ({ outcome: "terminated", reason: "protocol", message: "This macro was stopped: its sandbox broke the rules" })
			})
		)
		const sandbox = await bringUp(h)

		sandbox.send({ type: "call", seq: 1, call: { op: "sheet.list" } })
		await settle()
		expect(sandbox.of("reply")[0]?.["reply"]).toMatchObject({ outcome: "terminated", reason: "protocol" })
		expect(frames()).toHaveLength(1)

		// The sandbox's own result claims nothing was lost: the page removes the frame anyway.
		sandbox.done({ outcome: "terminated", termination: "protocol", removeFrame: false })
		await settle()
		expect(outcome.value?.removed).toBe("protocol")
		expect(frames()).toHaveLength(0)
		expect(h.removed).toEqual(["protocol"])
	})

	it("serves no call after a hostTime answer: a sandbox that ignores it loses its frame", async () => {
		const h = harness()
		let served = 0
		const serve: MacroCallServer = () => {
			served++

			return new Promise<MacroReply>(() => undefined)
		}
		const outcome = capture(h.host.run({ procedure: 0, init: { host: "sheet" }, serve }))
		const sandbox = await bringUp(h)

		sandbox.send({ type: "call", seq: 1, call: { op: "sheet.list" } })
		await settle(MACRO_RUN_LIMITS.hostMs + 2 * MACRO_RUN_LIMITS.heartbeatIntervalMs)
		expect(sandbox.of("reply")[0]?.["reply"]).toMatchObject({ outcome: "terminated", reason: "hostTime" })
		expect(frames()).toHaveLength(1)

		for (let seq = 2; seq <= 11; seq++) {
			sandbox.send({ type: "call", seq, call: { op: "sheet.list" } })
		}

		await settle()
		expect(served).toBe(1)
		expect(sandbox.of("reply")).toHaveLength(1)
		expect(frames()).toHaveLength(0)
		expect(h.removed).toEqual(["protocol"])
		expect(outcome.value?.removed).toBe("protocol")
	})

	it("serves no call after a costly synchronous call used up the host time", async () => {
		const h = harness()
		let served = 0
		const serve: MacroCallServer = () => {
			served++
			// The page's thread is busy past the whole limit; no timer runs meanwhile.
			vi.setSystemTime(Date.now() + MACRO_RUN_LIMITS.hostMs + 1000)

			return OK
		}
		const outcome = capture(h.host.run({ procedure: 0, init: { host: "sheet" }, serve }))
		const sandbox = await bringUp(h)

		sandbox.send({ type: "call", seq: 1, call: { op: "sheet.read" } })
		await settle()
		expect(sandbox.of("reply")[0]?.["reply"]).toMatchObject({ outcome: "terminated", reason: "hostTime" })

		for (let seq = 2; seq <= 5; seq++) {
			sandbox.send({ type: "call", seq, call: { op: "sheet.read" } })
		}

		await settle()
		expect(served).toBe(1)
		expect(frames()).toHaveLength(0)
		expect(outcome.value?.removed).toBe("protocol")
	})

	it("answers a call with hostTime, unserved, once host time is used up exactly", async () => {
		const h = harness()
		let served = 0
		const serve: MacroCallServer = () => {
			served++
			vi.setSystemTime(Date.now() + MACRO_RUN_LIMITS.hostMs)

			return OK
		}
		const outcome = capture(h.host.run({ procedure: 0, init: { host: "sheet" }, serve }))
		const sandbox = await bringUp(h)

		sandbox.send({ type: "call", seq: 1, call: { op: "sheet.read" } })
		await settle()
		expect(sandbox.of("reply")[0]?.["reply"]).toEqual(OK)

		sandbox.send({ type: "call", seq: 2, call: { op: "sheet.read" } })
		await settle()
		expect(served).toBe(1)
		expect(sandbox.of("reply")[1]?.["reply"]).toMatchObject({ outcome: "terminated", reason: "hostTime" })
		expect(frames()).toHaveLength(1)

		sandbox.done({ outcome: "terminated", termination: "hostTime" })
		await settle()
		expect(outcome.value?.result.termination).toBe("hostTime")
		expect(outcome.value?.removed).toBeUndefined()
	})
	it("ends the run with the page's termination when the sandbox's result contradicts it", async () => {
		const h = harness()
		const serve: MacroCallServer = () => {
			vi.setSystemTime(Date.now() + MACRO_RUN_LIMITS.hostMs + 11_000)

			return OK
		}
		const outcome = capture(h.host.run({ procedure: 0, init: { host: "sheet" }, serve }))
		const sandbox = await bringUp(h)

		sandbox.send({ type: "call", seq: 1, call: { op: "sheet.read" } })
		await settle()
		expect(sandbox.of("reply")[0]?.["reply"]).toMatchObject({ outcome: "terminated", reason: "hostTime" })

		sandbox.done({ outcome: "done", output: "kept" })
		await settle()
		expect(outcome.value?.result).toMatchObject({
			outcome: "terminated",
			error: undefined,
			termination: "hostTime",
			terminationMessage: "This macro was stopped: it ran too long",
			output: "kept"
		})
		expect(Object.isFrozen(outcome.value?.result)).toBe(true)
		expect(outcome.value?.removed).toBeUndefined()
		expect(frames()).toHaveLength(1)
	})

	it("ends the run with hostBudget when the sandbox reports a different termination after an over-cap reply", async () => {
		const h = harness()
		const huge = "x".repeat(Math.ceil(MACRO_BRIDGE_LIMITS.messageBytes / MACRO_UTF16_UNIT_BYTES) + 1)
		const serve: MacroCallServer = () => ({ outcome: "ok", result: huge })
		const outcome = capture(h.host.run({ procedure: 0, init: { host: "sheet" }, serve }))
		const sandbox = await bringUp(h)

		sandbox.send({ type: "call", seq: 1, call: { op: "sheet.read" } })
		await settle()
		expect(sandbox.of("reply")[0]?.["reply"]).toMatchObject({ outcome: "terminated", reason: "hostBudget" })
		sandbox.done({ outcome: "terminated", termination: "memory", removeFrame: false })
		await settle()
		expect(outcome.value?.result.termination).toBe("hostBudget")
	})
})

describe("Stop", () => {
	it("tells the sandbox, answers its pending call with stop, and removes the frame at the run's end", async () => {
		const h = harness()
		const signals: AbortSignal[] = []
		const serve: MacroCallServer = (_call, signal) => {
			signals.push(signal)

			return new Promise<MacroReply>(() => undefined)
		}
		const outcome = capture(h.host.run({ procedure: 0, init: { host: "sheet" }, serve }))
		const sandbox = await bringUp(h)

		sandbox.send({ type: "call", seq: 2, call: { op: "dialog.inputbox", prompt: "Name?" } })
		await settle()
		h.host.stop()
		await settle()

		expect(sandbox.of("stop")).toHaveLength(1)
		expect(signals[0]?.aborted).toBe(true)
		expect(sandbox.of("reply")[0]?.["reply"]).toMatchObject({ outcome: "terminated", reason: "stop" })

		sandbox.done({ outcome: "terminated", termination: "stop", removeFrame: true, output: "partial" })
		await settle()
		expect(outcome.value?.removed).toBe("stop")
		expect(outcome.value?.result.output).toBe("partial")
		expect(frames()).toHaveLength(0)
		expect(h.removed).toEqual(["stop"])
	})

	it("counts the time spent serving a call that Stop cut short as host time", async () => {
		const h = harness()
		const serve: MacroCallServer = () => new Promise<MacroReply>(() => undefined)
		const outcome = capture(h.host.run({ procedure: 0, init: { host: "sheet" }, serve }))
		const sandbox = await bringUp(h)

		sandbox.send({ type: "call", seq: 1, call: { op: "sheet.read" } })
		await settle(2000)
		h.host.stop()
		await settle()
		sandbox.done({ outcome: "terminated", termination: "stop", removeFrame: true })
		await settle()
		expect(outcome.value?.hostMs).toBe(2000)
		expect(outcome.value?.removed).toBe("stop")
	})

	it("counts no host time for a dialog that Stop cut short", async () => {
		const h = harness()
		const serve: MacroCallServer = () => new Promise<MacroReply>(() => undefined)
		const outcome = capture(h.host.run({ procedure: 0, init: { host: "sheet" }, serve }))
		const sandbox = await bringUp(h)

		sandbox.send({ type: "call", seq: 1, call: { op: "dialog.msgbox", prompt: "Hi" } })
		await settle(2000)
		h.host.stop()
		await settle()
		sandbox.done({ outcome: "terminated", termination: "stop", removeFrame: true })
		await settle()
		expect(outcome.value?.hostMs).toBe(0)
	})

	it("removes the frame after a grace when the sandbox does not stop", async () => {
		const h = harness()
		const outcome = capture(h.host.run({ procedure: 0, init: { host: "sheet" }, serve: serveOk }))

		await bringUp(h)
		h.host.stop()
		await settle(MACRO_STOP_GRACE_MS + 1)

		expect(outcome.value?.removed).toBe("stop")
		expect(outcome.value?.result.termination).toBe("stop")
		expect(frames()).toHaveLength(0)
	})

	it("removes the frame at once when the run has not started yet", async () => {
		const h = harness()
		const outcome = capture(h.host.run({ procedure: 0, init: { host: "sheet" }, serve: serveOk }))

		await settle()
		h.host.stop()
		await settle()

		expect(frames()).toHaveLength(0)
		expect(outcome.value?.removed).toBe("stop")
	})
})

describe("protocol violations remove the frame", () => {
	const violations: [string, (sandbox: Sandbox) => void][] = [
		[
			"a second outstanding call",
			sandbox => {
				sandbox.send({ type: "call", seq: 1, call: { op: "sheet.list" } })
				sandbox.send({ type: "call", seq: 2, call: { op: "sheet.list" } })
			}
		],
		[
			"an undeclared key",
			sandbox => {
				sandbox.send({ type: "heartbeat", run: sandbox.lastRun(), extra: 1 })
			}
		],
		[
			"an unknown message",
			sandbox => {
				sandbox.send({ type: "eval", code: "1" })
			}
		],
		[
			"not an object",
			sandbox => {
				sandbox.send("done")
			}
		],
		[
			"a result of another run",
			sandbox => {
				sandbox.done({}, sandbox.lastRun() + 1)
			}
		],
		[
			"a heartbeat of a future run",
			sandbox => {
				sandbox.send({ type: "heartbeat", run: sandbox.lastRun() + 1 })
			}
		],
		[
			"a second project listing",
			sandbox => {
				sandbox.send({ type: "loaded", procedures: [] })
			}
		],
		[
			"an own __proto__ key in a nested result",
			sandbox => {
				sandbox.send({
					type: "done",
					run: sandbox.lastRun(),
					result: { ...runResult(), ...(JSON.parse('{"__proto__":{"removeFrame":false}}') as object) },
					bridge: { calls: 0, cellsWritten: 0, cellsRead: 0, dialogs: 0 }
				})
			}
		],
		[
			"an undeclared key in a nested result",
			sandbox => {
				sandbox.done({ ...runResult(), ...({ extra: true } as object) })
			}
		],
		[
			"an oversized refusal list",
			sandbox => {
				sandbox.done({ refusals: Array.from({ length: 101 }, (_, i) => ({ kind: "os" as const, name: String(i), count: 1 })) })
			}
		]
	]

	for (const [name, act] of violations) {
		it(name, async () => {
			const h = harness()
			const serve: MacroCallServer = () => new Promise<MacroReply>(() => undefined)
			const outcome = capture(h.host.run({ procedure: 0, init: { host: "sheet" }, serve }))
			const sandbox = await bringUp(h)

			act(sandbox)
			await settle()

			expect(frames()).toHaveLength(0)
			expect(h.removed).toEqual(["protocol"])
			expect(outcome.value?.removed).toBe("protocol")
			expect(outcome.value?.result.termination).toBe("protocol")
		})
	}

	it("a call while no run is active", async () => {
		const h = harness()

		void h.host.procedures()

		const sandbox = await bringUp(h)

		sandbox.send({ type: "call", seq: 1, call: { op: "sheet.list" } })
		await settle()
		expect(frames()).toHaveLength(0)
		expect(h.removed).toEqual(["protocol"])
	})

	it("a call the page fails to serve", async () => {
		const h = harness()
		const outcome = capture(
			h.host.run({
				procedure: 0,
				init: { host: "sheet" },
				serve: () => {
					throw new Error("bug")
				}
			})
		)
		const sandbox = await bringUp(h)

		sandbox.send({ type: "call", seq: 1, call: { op: "sheet.list" } })
		await settle()
		expect(outcome.value?.removed).toBe("protocol")
	})

	it("counts the time spent on a call the page fails to serve as host time", async () => {
		const h = harness()
		const outcome = capture(
			h.host.run({
				procedure: 0,
				init: { host: "sheet" },
				serve: async () => {
					await new Promise(resolve => setTimeout(resolve, 1500))

					throw new Error("bug")
				}
			})
		)
		const sandbox = await bringUp(h)

		sandbox.send({ type: "call", seq: 1, call: { op: "sheet.list" } })
		await settle(1500)
		expect(outcome.value?.removed).toBe("protocol")
		expect(outcome.value?.hostMs).toBe(1500)
	})

	it.each([
		["a second outstanding call", "protocol"],
		["disable", "disable"],
		["dispose", "close"]
	] as const)("counts a pending call's time as host time when the frame is removed by %s", async (cause, removed) => {
		const h = harness()
		const serve: MacroCallServer = () => new Promise<MacroReply>(() => undefined)
		const outcome = capture(h.host.run({ procedure: 0, init: { host: "sheet" }, serve }))
		const sandbox = await bringUp(h)

		sandbox.send({ type: "call", seq: 1, call: { op: "sheet.read" } })
		await settle(4000)

		if (cause === "disable") {
			h.host.remove("disable")
		} else if (cause === "dispose") {
			h.host.dispose()
		} else {
			sandbox.send({ type: "call", seq: 2, call: { op: "sheet.read" } })
		}

		await settle()
		expect(outcome.value?.removed).toBe(removed)
		expect(outcome.value?.hostMs).toBe(4000)
	})

	it("counts no host time for a pending dialog when the frame is removed", async () => {
		const h = harness()
		const serve: MacroCallServer = () => new Promise<MacroReply>(() => undefined)
		const outcome = capture(h.host.run({ procedure: 0, init: { host: "sheet" }, serve }))
		const sandbox = await bringUp(h)

		sandbox.send({ type: "call", seq: 1, call: { op: "dialog.msgbox", prompt: "Hi" } })
		await settle(4000)
		h.host.remove("disable")
		await settle()
		expect(outcome.value?.removed).toBe("disable")
		expect(outcome.value?.hostMs).toBe(0)
	})

	it("drops a heartbeat that raced its run's end", async () => {
		const h = harness()
		const outcome = capture(h.host.run({ procedure: 0, init: { host: "sheet" }, serve: serveOk }))
		const sandbox = await bringUp(h)

		sandbox.done()
		sandbox.send({ type: "heartbeat", run: 1 })
		await settle()
		expect(outcome.value?.result.outcome).toBe("done")
		expect(frames()).toHaveLength(1)
		expect(h.removed).toEqual([])
	})
})
