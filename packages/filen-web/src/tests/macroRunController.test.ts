import { createHash } from "node:crypto"
import { describe, expect, it, vi } from "vitest"
import type { MacroProcedureInfo, MacroReply, MacroRunInit } from "@filen/office/core/macros/bridge/protocol"
import type { MacroRunResult } from "@filen/office/core/macros/lang/vm"
import { MacroBridgeRefusal, type MacroSheetBridgeHost } from "@/features/office/macros/bridge"
import {
	MACRO_TRIGGER_MESSAGES,
	type MacroGroupEnd,
	type MacroHostAdapter,
	MacroRunController,
	type MacroRunNotice,
	type MacroRunSandbox,
	type MacroTriggerReference,
	type MacroTriggerShape,
	followMacroConsent,
	macroTriggerHidden,
	resolveMacroTarget
} from "@/features/office/macros/runController"
import type { MacroSandboxRunRequest, MacroSandboxRunResult } from "@/features/office/macros/sandboxHost"
import { log } from "@/lib/log"

// Run orchestration, against a fake sandbox and a fake host
// adapter: the autosave pause from the start of a run until [Keep changes] or [Undo run]; the prompt blocking the next
// run; the first-trigger confirm once per open document; hidden and transparent triggers refused; the ribbon and
// capture-phase shortcut layers inert for the whole run.

const FILL: MacroProcedureInfo = Object.freeze({ index: 0, module: "Module1", name: "Fill", notRunnable: undefined })

const PROCEDURES: readonly MacroProcedureInfo[] = Object.freeze([
	FILL,
	{ index: 1, module: "Module1", name: "Broken", notRunnable: "compile error" },
	{ index: 2, module: "Module2", name: "Twice", notRunnable: undefined },
	{ index: 3, module: "Module3", name: "Twice", notRunnable: undefined }
])

// LibreOffice Basic: every library's first module is Module1 by default.
const BASIC_PROCEDURES: readonly MacroProcedureInfo[] = Object.freeze([
	{ index: 0, module: "Module1", name: "Fill", notRunnable: undefined, library: "Standard" },
	{ index: 1, module: "Module1", name: "Fill", notRunnable: undefined, library: "Lib2" },
	{ index: 2, module: "Module1", name: "Only2", notRunnable: undefined, library: "Lib2" }
])

function runResult(result: Partial<MacroRunResult> = {}): MacroRunResult {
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
		...result
	}
}

// A sandbox whose runs the test ends. `calls` are served through the run's bridge before the run ends.
class FakeSandbox implements MacroRunSandbox {
	readonly events: string[]
	readonly runs: MacroSandboxRunRequest[] = []
	readonly stops: ("keep" | "discard")[] = []
	procedureList: readonly MacroProcedureInfo[] | null = PROCEDURES
	listed = 0
	throwOnRun = false
	throwOnProcedures = false
	private finish: ((result: MacroSandboxRunResult) => void) | null = null
	private controller: AbortController | null = null

	constructor(events: string[]) {
		this.events = events
	}

	procedures(): Promise<readonly MacroProcedureInfo[] | null> {
		this.listed++

		if (this.throwOnProcedures) {
			return Promise.reject(new Error("frame"))
		}

		return Promise.resolve(this.procedureList)
	}

	run(request: MacroSandboxRunRequest): Promise<MacroSandboxRunResult> {
		this.events.push("sandbox.run")
		this.runs.push(request)

		if (this.throwOnRun) {
			return Promise.reject(new Error("boom"))
		}

		return new Promise(resolve => {
			this.finish = resolve
		})
	}

	// Serves one call of the current run, as the sandbox host would.
	serve(call: unknown): Promise<MacroReply> {
		const request = this.runs.at(-1)

		if (request === undefined) {
			throw new Error("no run")
		}

		this.controller = new AbortController()

		return Promise.resolve(request.serve(call, this.controller.signal))
	}

	end(result: Partial<MacroRunResult> = {}): void {
		const finish = this.finish

		this.finish = null
		finish?.({
			result: runResult(result),
			bridge: { calls: 1, cellsWritten: 0, cellsRead: 0, dialogs: 0 },
			hostMs: 2,
			removed: undefined
		})
	}

	stop(changes: "keep" | "discard" = "keep"): void {
		this.events.push("sandbox.stop")
		this.stops.push(changes)
		this.controller?.abort()
	}

	remove(reason: "close" | "disable" | "signOut"): void {
		this.events.push(`sandbox.remove:${reason}`)
	}

	dispose(): void {
		this.events.push("sandbox.dispose")
	}
}

const refused = new MacroBridgeRefusal("not in this test")

const SHEET: MacroSheetBridgeHost = {
	sheets: () => [],
	extent: () => undefined,
	definedNames: () => [],
	list: () => refused,
	read: () => refused,
	write: () => refused,
	command: () => refused,
	query: () => refused,
	select: () => refused
}

interface FakeAdapter {
	readonly adapter: MacroHostAdapter
	readonly events: string[]
	readonly inert: boolean[]
	// How often the document was asked to take focus.
	focused: number
	onFocus: (() => void) | null
	groupEnd: MacroGroupEnd
	overflow: (() => void) | null
	saveFails: boolean
	// Hooks that throw when called: "pauseAutosave", "resumeAutosave", "chrome.inert:true", "chrome.inert:false",
	// "beginGroup", "focusDocument".
	readonly throws: Set<string>
	// Runs inside endGroup before it returns, as an adapter's commit would.
	onEndGroup: ((action: "commit" | "rollback") => MacroGroupEnd | undefined) | null
}

function fakeAdapter(events: string[]): FakeAdapter {
	const fake: FakeAdapter = {
		events,
		inert: [],
		focused: 0,
		onFocus: null,
		groupEnd: "changed",
		overflow: null,
		saveFails: false,
		throws: new Set(),
		onEndGroup: null,
		adapter: {
			kind: "sheet",
			sheet: SHEET,
			init: (caller): MacroRunInit => (caller === undefined ? { host: "sheet" } : { host: "sheet", caller }),
			pauseAutosave: () => {
				if (fake.throws.has("pauseAutosave")) {
					throw new Error("pause")
				}

				events.push("autosave.pause")
			},
			resumeAutosave: () => {
				if (fake.throws.has("resumeAutosave")) {
					throw new Error("resume")
				}

				events.push("autosave.resume")
			},
			setChromeInert: inert => {
				fake.inert.push(inert)

				if (fake.throws.has(`chrome.inert:${String(inert)}`)) {
					throw new Error("chrome")
				}

				events.push(`chrome.inert:${String(inert)}`)
			},
			beginGroup: overflow => {
				if (fake.throws.has("beginGroup")) {
					throw new Error("group")
				}

				fake.overflow = overflow
				events.push("group.begin")
			},
			endGroup: action => {
				events.push(`group.end:${action}`)

				const override = fake.onEndGroup?.(action)

				return Promise.resolve(override ?? (action === "rollback" ? "unchanged" : fake.groupEnd))
			},
			save: () => {
				events.push("save")

				return fake.saveFails ? Promise.reject(new Error("offline")) : Promise.resolve()
			},
			undoRun: () => {
				events.push("undo")

				return Promise.resolve()
			},
			focusDocument: () => {
				fake.focused++
				fake.onFocus?.()

				if (fake.throws.has("focusDocument")) {
					throw new Error("focus")
				}
			}
		}
	}

	return fake
}

function setup(options: { enabled?: boolean; listed?: (reference: MacroTriggerReference) => boolean } = {}) {
	const events: string[] = []
	const sandbox = new FakeSandbox(events)
	const fake = fakeAdapter(events)
	const notices: MacroRunNotice[] = []
	const controller = new MacroRunController({
		sandbox,
		adapter: fake.adapter,
		signature: "unsigned",
		enabled: options.enabled ?? true,
		onNotice: notice => {
			notices.push(notice)
		},
		...(options.listed === undefined ? {} : { listed: options.listed })
	})

	return { events, sandbox, fake, notices, controller }
}

// Lets pending promise chains settle.
async function flush(): Promise<void> {
	for (let i = 0; i < 10; i++) {
		await Promise.resolve()
	}

	await new Promise(resolve => setTimeout(resolve, 0))
}

const VISIBLE: MacroTriggerShape = Object.freeze({
	hidden: false,
	x: 10,
	y: 10,
	width: 100,
	height: 30,
	area: { x: 0, y: 0, width: 1000, height: 800 },
	fillAlpha: 1,
	lineAlpha: undefined,
	visibleText: false,
	picture: false
})

describe("macroTriggerHidden", () => {
	it("lets a visible, filled shape inside the area run", () => {
		expect(macroTriggerHidden(VISIBLE)).toBe(false)
	})

	it("refuses hidden shapes and shapes inside hidden groups", () => {
		expect(macroTriggerHidden({ ...VISIBLE, hidden: true })).toBe(true)
	})

	it("refuses zero and negative sizes", () => {
		expect(macroTriggerHidden({ ...VISIBLE, width: 0 })).toBe(true)
		expect(macroTriggerHidden({ ...VISIBLE, height: 0 })).toBe(true)
		expect(macroTriggerHidden({ ...VISIBLE, width: -5 })).toBe(true)
	})

	it("refuses shapes wholly outside the visible area, and allows partly inside ones", () => {
		expect(macroTriggerHidden({ ...VISIBLE, x: 1000 })).toBe(true)
		expect(macroTriggerHidden({ ...VISIBLE, x: -100, width: 100 })).toBe(true)
		expect(macroTriggerHidden({ ...VISIBLE, y: 800 })).toBe(true)
		expect(macroTriggerHidden({ ...VISIBLE, y: -1000 })).toBe(true)
		expect(macroTriggerHidden({ ...VISIBLE, x: 990, y: 790 })).toBe(false)
		expect(macroTriggerHidden({ ...VISIBLE, x: -50, width: 60 })).toBe(false)
	})

	it("refuses a transparent shape: no fill or line at 10% alpha or more, no text, no picture", () => {
		const transparent = { ...VISIBLE, fillAlpha: undefined, lineAlpha: undefined }

		expect(macroTriggerHidden(transparent)).toBe(true)
		expect(macroTriggerHidden({ ...transparent, fillAlpha: 0.09 })).toBe(true)
		expect(macroTriggerHidden({ ...transparent, fillAlpha: 0, lineAlpha: 0.05 })).toBe(true)
		expect(macroTriggerHidden({ ...transparent, fillAlpha: 0.1 })).toBe(false)
		expect(macroTriggerHidden({ ...transparent, lineAlpha: 0.5 })).toBe(false)
		expect(macroTriggerHidden({ ...transparent, visibleText: true })).toBe(false)
		expect(macroTriggerHidden({ ...transparent, picture: true })).toBe(false)
	})

	it("refuses a full-slide transparent shape", () => {
		expect(macroTriggerHidden({ ...VISIBLE, x: 0, y: 0, width: 1000, height: 800, fillAlpha: 0, lineAlpha: undefined })).toBe(true)
	})

	it("fails closed on values that are not finite numbers", () => {
		expect(macroTriggerHidden({ ...VISIBLE, x: Number.NaN })).toBe(true)
		expect(macroTriggerHidden({ ...VISIBLE, width: Number.POSITIVE_INFINITY })).toBe(true)
		expect(macroTriggerHidden({ ...VISIBLE, area: { ...VISIBLE.area, width: Number.NaN } })).toBe(true)
		expect(macroTriggerHidden({ ...VISIBLE, fillAlpha: Number.NaN })).toBe(true)
	})
})

describe("resolveMacroTarget", () => {
	it("matches module and name without case", () => {
		expect(resolveMacroTarget(PROCEDURES, { module: "module1", procedure: "FILL" })).toBe(FILL)
		expect(resolveMacroTarget(PROCEDURES, { procedure: "fill" })).toBe(FILL)
	})

	it("refuses unknown, empty and ambiguous names", () => {
		expect(resolveMacroTarget(PROCEDURES, { procedure: "Nope" })).toBeUndefined()
		expect(resolveMacroTarget(PROCEDURES, { procedure: "" })).toBeUndefined()
		expect(resolveMacroTarget(PROCEDURES, { procedure: "Twice" })).toBeUndefined()
		expect(resolveMacroTarget(PROCEDURES, { module: "Module3", procedure: "Twice" })?.index).toBe(3)
		expect(resolveMacroTarget(PROCEDURES, { module: "Other", procedure: "Fill" })).toBeUndefined()
	})

	it("matches a LibreOffice Basic reference only within its library", () => {
		expect(resolveMacroTarget(BASIC_PROCEDURES, { library: "standard", module: "MODULE1", procedure: "fill" })?.index).toBe(0)
		expect(resolveMacroTarget(BASIC_PROCEDURES, { library: "Lib2", module: "Module1", procedure: "Fill" })?.index).toBe(1)
		// A procedure another library has is not this library's.
		expect(resolveMacroTarget(BASIC_PROCEDURES, { library: "Standard", module: "Module1", procedure: "Only2" })).toBeUndefined()
		expect(resolveMacroTarget(BASIC_PROCEDURES, { library: "Lib3", module: "Module1", procedure: "Fill" })).toBeUndefined()
		// Without a library, two libraries' Module1.Fill are ambiguous; a VBA procedure has no library to match.
		expect(resolveMacroTarget(BASIC_PROCEDURES, { module: "Module1", procedure: "Fill" })).toBeUndefined()
		expect(resolveMacroTarget(PROCEDURES, { library: "Standard", module: "Module1", procedure: "Fill" })).toBeUndefined()
	})

	it("never matches through prototype names", () => {
		expect(resolveMacroTarget(PROCEDURES, { procedure: "constructor" })).toBeUndefined()
		expect(resolveMacroTarget(PROCEDURES, { module: "__proto__", procedure: "Fill" })).toBeUndefined()
	})
})

describe("MacroRunController: autosave and the post-run prompt", () => {
	it("pauses autosave before the run starts and keeps it paused until [Keep changes] saved", async () => {
		const { events, sandbox, controller } = setup()

		expect(controller.runFromList(FILL)).toBe("started")
		expect(controller.getSnapshot().phase).toBe("running")
		expect(events.indexOf("autosave.pause")).toBeLessThan(events.indexOf("sandbox.run"))
		expect(events.indexOf("autosave.pause")).toBe(0)

		sandbox.end()
		await flush()

		expect(controller.getSnapshot().phase).toBe("prompt")
		expect(controller.awaitingAnswer).toBe(true)
		expect(events).not.toContain("autosave.resume")
		expect(events).toContain("group.end:commit")

		await controller.keep()

		expect(events.slice(-2)).toEqual(["save", "autosave.resume"])
		expect(controller.getSnapshot().phase).toBe("idle")
	})

	it("resumes autosave after [Undo run] undid the run's step, without saving", async () => {
		const { events, sandbox, controller } = setup()

		controller.runFromList(FILL)
		sandbox.end({
			outcome: "error",
			error: { number: 13, description: "Type mismatch", source: "", module: "Module1", procedure: "Fill", line: 3 }
		})
		await flush()

		expect(controller.getSnapshot().phase).toBe("prompt")
		expect(events).not.toContain("autosave.resume")

		await controller.undo()

		expect(events.slice(-2)).toEqual(["undo", "autosave.resume"])
		expect(events).not.toContain("save")
		expect(controller.getSnapshot().phase).toBe("idle")
	})

	it("keeps the prompt and the pause when [Keep changes] fails to save", async () => {
		const { events, sandbox, fake, controller } = setup()

		fake.saveFails = true
		controller.runFromList(FILL)
		sandbox.end()
		await flush()
		await controller.keep()

		const state = controller.getSnapshot()

		expect(state.phase).toBe("prompt")
		expect(state.phase === "prompt" && state.failed).toBe(true)
		expect(events).not.toContain("autosave.resume")

		fake.saveFails = false
		await controller.keep()

		expect(events.at(-1)).toBe("autosave.resume")
	})

	it("ends a run that changed nothing with a notice and resumes autosave at once", async () => {
		const { events, sandbox, fake, notices, controller } = setup()

		fake.groupEnd = "unchanged"
		controller.runFromList(FILL)
		sandbox.end()
		await flush()

		expect(controller.getSnapshot().phase).toBe("idle")
		expect(events.at(-1)).toBe("autosave.resume")
		expect(notices).toEqual([expect.objectContaining({ kind: "finished", tooLarge: false })])
	})

	it("reports a run whose changes the document refused, with no prompt, and resumes autosave", async () => {
		const { events, sandbox, fake, notices, controller } = setup()

		fake.groupEnd = "refused"
		controller.runFromList(FILL)
		sandbox.end()
		await flush()

		expect(controller.getSnapshot().phase).toBe("idle")
		expect(controller.awaitingAnswer).toBe(false)
		expect(events.at(-1)).toBe("autosave.resume")
		expect(notices).toEqual([expect.objectContaining({ kind: "finished", tooLarge: false, refused: true })])
	})

	it("commits a stopped run's partial changes as one step and shows the prompt", async () => {
		const { events, sandbox, controller } = setup()

		controller.runFromList(FILL)
		controller.stop()

		expect(events).toContain("sandbox.stop")
		expect(sandbox.stops).toEqual(["keep"])

		const state = controller.getSnapshot()

		expect(state.phase === "running" && state.stopping).toBe(true)

		sandbox.end({ outcome: "terminated", termination: "stop" })
		await flush()

		expect(events.filter(event => event.startsWith("group.end"))).toEqual(["group.end:commit"])
		expect(controller.getSnapshot().phase).toBe("prompt")
	})

	it("stops and rolls back a run whose step outgrew the history budget", async () => {
		const { events, sandbox, fake, notices, controller } = setup()

		controller.runFromList(FILL)
		fake.overflow?.()

		expect(events).toContain("sandbox.stop")
		expect(sandbox.stops).toEqual(["discard"])

		sandbox.end({ outcome: "terminated", termination: "stop" })
		await flush()

		expect(events).toContain("group.end:rollback")
		expect(events).not.toContain("group.end:commit")
		expect(controller.getSnapshot().phase).toBe("idle")
		expect(events.at(-1)).toBe("autosave.resume")
		expect(notices).toEqual([expect.objectContaining({ kind: "finished", tooLarge: true })])
	})

	it("blocks the next run while the prompt is unanswered", async () => {
		const { sandbox, notices, controller } = setup()

		controller.runFromList(FILL)
		sandbox.end()
		await flush()

		expect(controller.blockedReason()).toBe(MACRO_TRIGGER_MESSAGES.prompt)
		expect(controller.runFromList(FILL)).toBe("prompt")
		expect(await controller.trigger({ procedure: "Fill" }, VISIBLE)).toBe("prompt")
		expect(sandbox.runs).toHaveLength(1)
		expect(notices.map(notice => notice.kind === "refused" && notice.reason)).toEqual(["prompt", "prompt"])

		await controller.keep()

		expect(controller.blockedReason()).toBeUndefined()
		expect(controller.runFromList(FILL)).toBe("started")
		expect(sandbox.runs).toHaveLength(2)
	})

	it("refuses a second run while one is running", () => {
		const { sandbox, controller } = setup()

		controller.runFromList(FILL)

		expect(controller.runFromList(FILL)).toBe("busy")
		expect(sandbox.runs).toHaveLength(1)
	})
})

describe("MacroRunController: chrome inert for the whole run", () => {
	it("makes the ribbon and shortcut layers inert from start to end, around dialogs too", async () => {
		const { sandbox, fake, controller } = setup()

		controller.runFromList(FILL)

		expect(fake.inert).toEqual([true])

		const reply = sandbox.serve({ op: "dialog.msgbox", prompt: "Continue?", buttons: 4 })

		await flush()

		const state = controller.getSnapshot()

		expect(state.phase === "running" && state.dialog?.request.op).toBe("dialog.msgbox")
		expect(fake.inert).toEqual([true])

		controller.answerDialog({ button: 6 })

		expect(await reply).toEqual({ outcome: "ok", result: { button: 6 } })
		expect(fake.inert).toEqual([true])

		sandbox.end()
		await flush()

		expect(fake.inert).toEqual([true, false])
	})

	it("restores the chrome when the run fails to start", async () => {
		const { events, sandbox, fake, controller } = setup()

		sandbox.throwOnRun = true
		fake.groupEnd = "unchanged"
		controller.runFromList(FILL)
		await flush()

		expect(fake.inert).toEqual([true, false])
		expect(events.at(-1)).toBe("autosave.resume")
		expect(controller.getSnapshot().phase).toBe("idle")
	})

	it("opens the group after the pause and the inert chrome", () => {
		const { events, controller } = setup()

		controller.runFromList(FILL)

		expect(events.slice(0, 4)).toEqual(["autosave.pause", "chrome.inert:true", "group.begin", "sandbox.run"])
	})
})

describe("MacroRunController: the document's focus", () => {
	it("focuses the document as the post-run prompt is answered, once per answer", async () => {
		const { sandbox, fake, controller } = setup()

		controller.runFromList(FILL)
		sandbox.end()
		await flush()
		expect(fake.focused).toBe(0)

		const kept = controller.keep()

		// At the press, which disables the prompt's buttons; not once the save ends, when focus may be elsewhere.
		expect(fake.focused).toBe(1)
		await kept
		expect(fake.focused).toBe(1)

		controller.runFromList(FILL)
		sandbox.end()
		await flush()
		await controller.undo()
		expect(fake.focused).toBe(2)
	})

	it("focuses the document after the undo began, so a scroll its edit asked for can be dropped", async () => {
		const { events, sandbox, fake, controller } = setup()

		controller.runFromList(FILL)
		sandbox.end()
		await flush()

		let before: readonly string[] = []

		fake.onFocus = () => {
			before = [...events]
		}

		const undone = controller.undo()

		expect(before.at(-1)).toBe("undo")
		await undone
	})

	it("never focuses the document while a macro runs or once the document closed", async () => {
		const { sandbox, fake, controller } = setup()

		controller.runFromList(FILL)
		controller.focusDocument()
		expect(fake.focused).toBe(0)

		sandbox.end()
		await flush()
		controller.focusDocument()
		expect(fake.focused).toBe(1)

		controller.dispose()
		controller.focusDocument()
		expect(fake.focused).toBe(1)
	})

	it("answers the prompt though the document cannot take focus", async () => {
		const { events, sandbox, fake, controller } = setup()

		fake.throws.add("focusDocument")
		controller.runFromList(FILL)
		sandbox.end()
		await flush()
		await controller.keep()
		expect(events.slice(-2)).toEqual(["save", "autosave.resume"])
		expect(controller.getSnapshot().phase).toBe("idle")
	})
})

describe("MacroRunController: dialogs and status", () => {
	it("ignores an answer that is not one of the MsgBox's buttons", async () => {
		const { sandbox, controller } = setup()

		controller.runFromList(FILL)

		const reply = sandbox.serve({ op: "dialog.msgbox", prompt: "OK?", buttons: 0 })

		await flush()
		controller.answerDialog({ button: 6 })
		controller.answerDialog({ value: "x" })

		const state = controller.getSnapshot()

		expect(state.phase === "running" && state.dialog !== null).toBe(true)

		controller.answerDialog({ button: 1 })

		expect(await reply).toEqual({ outcome: "ok", result: { button: 1 } })
	})

	it("closes an open dialog on Stop with its cancel answer", async () => {
		const { sandbox, controller } = setup()

		controller.runFromList(FILL)

		const reply = sandbox.serve({ op: "dialog.inputbox", prompt: "Name?" })

		await flush()
		controller.stop()

		expect(await reply).toEqual({ outcome: "ok", result: { value: undefined } })

		const state = controller.getSnapshot()

		expect(state.phase === "running" && state.dialog).toBe(null)
	})

	it("shows sanitized StatusBar text in its own store, once per frame, and never through the run state", async () => {
		const { sandbox, controller } = setup()

		controller.runFromList(FILL)
		await flush()

		const runListener = vi.fn()
		const statusListener = vi.fn()

		controller.subscribe(runListener)
		controller.subscribeStatus(statusListener)

		// A progress loop: no listener is told while the calls are served (their time counts against the run).
		for (let i = 1; i <= 500; i++) {
			await sandbox.serve({ op: "status", text: `Row ${String(i)}` })
		}

		await sandbox.serve({ op: "status", text: "Working ‮evil" })
		expect(runListener).not.toHaveBeenCalled()
		expect(statusListener).not.toHaveBeenCalled()
		expect(controller.getStatus()).toBe("")

		// The next frame publishes the last text alone.
		await new Promise(resolve => setTimeout(resolve, 40))
		expect(statusListener).toHaveBeenCalledTimes(1)
		expect(controller.getStatus()).toBe("Working evil")
		expect(runListener).not.toHaveBeenCalled()

		// The run's end clears it.
		sandbox.end()
		await flush()
		expect(controller.getStatus()).toBe("")
	})
})

describe("MacroRunController: triggers", () => {
	it("asks before the first trigger in a document, and not after", async () => {
		const { sandbox, controller } = setup()

		expect(await controller.trigger({ module: "Module1", procedure: "Fill" }, VISIBLE, "Button 1")).toBe("confirm")

		const state = controller.getSnapshot()

		expect(state.phase === "confirm" && state.target.procedure).toBe(FILL)
		expect(sandbox.runs).toHaveLength(0)

		controller.confirmRun()

		expect(sandbox.runs).toHaveLength(1)
		expect(sandbox.runs[0]?.init).toEqual({ host: "sheet", caller: "Button 1" })

		sandbox.end()
		await flush()
		await controller.keep()

		expect(await controller.trigger({ procedure: "Fill" }, VISIBLE)).toBe("started")
		expect(sandbox.runs).toHaveLength(2)
	})

	it("asks again after a cancelled confirm", async () => {
		const { sandbox, controller } = setup()

		await controller.trigger({ procedure: "Fill" }, VISIBLE)
		controller.cancelConfirm()

		expect(controller.getSnapshot().phase).toBe("idle")
		expect(await controller.trigger({ procedure: "Fill" }, VISIBLE)).toBe("confirm")
		expect(sandbox.runs).toHaveLength(0)
	})

	it("resets the confirm when macros are disabled, and removes the frame", async () => {
		const { events, sandbox, controller } = setup()

		await controller.trigger({ procedure: "Fill" }, VISIBLE)
		controller.confirmRun()
		sandbox.end()
		await flush()
		await controller.keep()

		controller.setEnabled(false)

		expect(events).toContain("sandbox.remove:disable")
		expect(await controller.trigger({ procedure: "Fill" }, VISIBLE)).toBe("disabled")

		controller.setEnabled(true)

		expect(await controller.trigger({ procedure: "Fill" }, VISIBLE)).toBe("confirm")
	})

	it("follows the document's consent: a revocation removes the frame", async () => {
		const { events, controller } = setup({ enabled: false })
		const listeners = new Set<() => void>()
		const consent = {
			enabled: true,
			subscribe: (listener: () => void) => {
				listeners.add(listener)

				return () => {
					listeners.delete(listener)
				}
			}
		}
		const unfollow = followMacroConsent(controller, consent)

		expect(await controller.trigger({ procedure: "Fill" }, VISIBLE)).toBe("confirm")
		controller.cancelConfirm()

		consent.enabled = false
		for (const listener of listeners) listener()

		expect(events).toContain("sandbox.remove:disable")
		expect(await controller.trigger({ procedure: "Fill" }, VISIBLE)).toBe("disabled")

		unfollow()
		expect(listeners.size).toBe(0)
	})

	it("runs nothing while macros are disabled, and reads nothing", async () => {
		const { events, sandbox, notices, controller } = setup({ enabled: false })

		expect(await controller.trigger({ procedure: "Fill" }, VISIBLE)).toBe("disabled")
		expect(controller.runFromList(FILL)).toBe("disabled")
		expect(sandbox.listed).toBe(0)
		expect(events).toEqual([])
		expect(notices).toEqual([])
	})

	it("refuses a hidden or transparent trigger before loading anything", async () => {
		const { sandbox, notices, controller } = setup()

		expect(await controller.trigger({ procedure: "Fill" }, { ...VISIBLE, fillAlpha: 0 })).toBe("hidden")
		expect(await controller.trigger({ procedure: "Fill" }, { ...VISIBLE, hidden: true })).toBe("hidden")
		expect(sandbox.listed).toBe(0)
		expect(sandbox.runs).toHaveLength(0)
		expect(notices[0]).toEqual({ kind: "refused", reason: "hidden", message: MACRO_TRIGGER_MESSAGES.hidden })
	})

	it("refuses a target that is not in this file or cannot run", async () => {
		const { sandbox, notices, controller } = setup()

		expect(await controller.trigger({ procedure: "Book.xlsm!Fill" }, VISIBLE)).toBe("notInFile")
		expect(await controller.trigger({ procedure: "Twice" }, VISIBLE)).toBe("notInFile")
		expect(await controller.trigger({ procedure: "Broken" }, VISIBLE)).toBe("notRunnable")
		expect(notices[0]).toEqual({ kind: "refused", reason: "notInFile", message: MACRO_TRIGGER_MESSAGES.notInFile })
		expect(sandbox.runs).toHaveLength(0)
	})

	it("refuses a target the document does not list as a trigger before loading the project", async () => {
		const { sandbox, notices, controller } = setup({ listed: reference => reference.library === "Standard" })

		sandbox.procedureList = BASIC_PROCEDURES

		expect(await controller.trigger({ library: "Other", module: "Module1", procedure: "Fill" }, VISIBLE)).toBe("notInFile")
		expect(await controller.trigger({ procedure: "Fill" }, VISIBLE)).toBe("notInFile")
		expect(sandbox.listed).toBe(0)
		expect(notices[0]).toEqual({ kind: "refused", reason: "notInFile", message: MACRO_TRIGGER_MESSAGES.notInFile })
		// A hidden trigger is refused as hidden whatever it names.
		expect(await controller.trigger({ library: "Other", procedure: "Fill" }, { ...VISIBLE, hidden: true })).toBe("hidden")
		expect(await controller.trigger({ library: "Standard", procedure: "Fill" }, VISIBLE)).toBe("confirm")
		expect(sandbox.runs).toHaveLength(0)
	})

	it("starts a listed Basic trigger in its own library, never another library's procedure of the same name", async () => {
		const { sandbox, controller } = setup({ listed: reference => reference.library === "Standard" })

		sandbox.procedureList = BASIC_PROCEDURES

		// Both libraries have Module1.Fill: the binding's library decides, so it is not ambiguous.
		expect(await controller.trigger({ library: "Standard", module: "Module1", procedure: "Fill" }, VISIBLE)).toBe("confirm")
		expect(controller.getSnapshot()).toMatchObject({ phase: "confirm", target: { procedure: { index: 0, library: "Standard" } } })
		controller.cancelConfirm()
		// Standard.Module1 exists, Only2 is Lib2's alone.
		expect(await controller.trigger({ library: "Standard", module: "Module1", procedure: "Only2" }, VISIBLE)).toBe("notInFile")
		expect(sandbox.runs).toHaveLength(0)
	})

	it("refuses when the sandbox cannot start", async () => {
		const { sandbox, controller } = setup()

		sandbox.procedureList = null

		expect(await controller.trigger({ procedure: "Fill" }, VISIBLE)).toBe("unavailable")
	})

	it("starts nothing when macros are disabled while the project loads", async () => {
		const { sandbox, controller } = setup()
		const pending = controller.trigger({ procedure: "Fill" }, VISIBLE)

		controller.setEnabled(false)

		expect(await pending).toBe("disabled")
		expect(controller.getSnapshot().phase).toBe("idle")
		expect(sandbox.runs).toHaveLength(0)
	})

	it("refuses a second trigger while the first resolves", async () => {
		const { controller } = setup()
		const first = controller.trigger({ procedure: "Fill" }, VISIBLE)

		expect(await controller.trigger({ procedure: "Fill" }, VISIBLE)).toBe("busy")
		expect(await first).toBe("confirm")
	})
})

describe("MacroRunController: lifecycle", () => {
	it("disposes the sandbox on close and starts nothing after", async () => {
		const { events, controller } = setup()

		controller.dispose()

		expect(events).toEqual(["sandbox.dispose"])
		expect(controller.runFromList(FILL)).toBe("disabled")
		expect(await controller.trigger({ procedure: "Fill" }, VISIBLE)).toBe("disabled")
	})

	it("notifies subscribers of state changes", async () => {
		const { sandbox, controller } = setup()
		const listener = vi.fn()
		const unsubscribe = controller.subscribe(listener)

		controller.runFromList(FILL)
		sandbox.end()
		await flush()

		expect(listener).toHaveBeenCalled()

		listener.mockClear()
		unsubscribe()
		await controller.keep()

		expect(listener).not.toHaveBeenCalled()
	})
})

describe("MacroRunController: overflow and the commit", () => {
	it("shows the prompt when an overflow is reported while the run's step commits", async () => {
		const { events, sandbox, fake, notices, controller } = setup()

		fake.onEndGroup = () => {
			fake.overflow?.()

			return undefined
		}
		controller.runFromList(FILL)
		sandbox.end()
		await flush()

		expect(events).toContain("group.end:commit")
		expect(events).not.toContain("group.end:rollback")
		expect(events).not.toContain("sandbox.stop")
		expect(events).not.toContain("autosave.resume")
		expect(controller.getSnapshot().phase).toBe("prompt")
		expect(notices).toEqual([])
	})

	it("reports too large without a prompt only when the adapter rolled the commit back", async () => {
		const { events, sandbox, fake, notices, controller } = setup()

		fake.groupEnd = "tooLarge"
		controller.runFromList(FILL)
		sandbox.end()
		await flush()

		expect(controller.getSnapshot().phase).toBe("idle")
		expect(events.at(-1)).toBe("autosave.resume")
		expect(notices).toEqual([expect.objectContaining({ kind: "finished", tooLarge: true })])
	})

	it("shows the prompt when a rollback still reports a change", async () => {
		const { events, sandbox, fake, controller } = setup()

		fake.onEndGroup = () => "changed"
		controller.runFromList(FILL)
		fake.overflow?.()
		sandbox.end({ outcome: "terminated", termination: "stop" })
		await flush()

		expect(events).toContain("group.end:rollback")
		expect(events).not.toContain("autosave.resume")
		expect(controller.getSnapshot().phase).toBe("prompt")
	})
})

describe("MacroRunController: adapter hooks that throw", () => {
	it("runs nothing when autosave cannot be paused, and keeps the first-trigger confirm", async () => {
		const { events, sandbox, fake, notices, controller } = setup()

		fake.throws.add("pauseAutosave")

		expect(await controller.trigger({ procedure: "Fill" }, VISIBLE)).toBe("confirm")

		controller.confirmRun()
		await flush()

		expect(sandbox.runs).toHaveLength(0)
		expect(fake.inert).toEqual([])
		expect(events).toEqual([])
		expect(controller.getSnapshot().phase).toBe("idle")
		expect(notices).toEqual([{ kind: "refused", reason: "notStarted", message: MACRO_TRIGGER_MESSAGES.notStarted }])

		fake.throws.delete("pauseAutosave")

		expect(await controller.trigger({ procedure: "Fill" }, VISIBLE)).toBe("confirm")
	})

	it("runs nothing, restores the chrome and resumes autosave when the chrome cannot be made inert", async () => {
		const { events, sandbox, fake, controller } = setup()

		fake.throws.add("chrome.inert:true")
		controller.runFromList(FILL)
		await flush()

		expect(sandbox.runs).toHaveLength(0)
		expect(fake.inert).toEqual([true, false])
		expect(events.some(event => event.startsWith("group."))).toBe(false)
		expect(events.at(-1)).toBe("autosave.resume")
		expect(controller.getSnapshot().phase).toBe("idle")

		fake.throws.clear()

		expect(controller.runFromList(FILL)).toBe("started")
	})

	it("runs nothing and closes no group when the group cannot open", async () => {
		const { events, sandbox, fake, controller } = setup()

		fake.throws.add("beginGroup")
		controller.runFromList(FILL)
		await flush()

		expect(sandbox.runs).toHaveLength(0)
		expect(events.some(event => event.startsWith("group.end"))).toBe(false)
		expect(fake.inert).toEqual([true, false])
		expect(events.at(-1)).toBe("autosave.resume")
		expect(controller.getSnapshot().phase).toBe("idle")
	})

	it("still closes the group and shows the prompt when the chrome cannot be restored", async () => {
		const { events, sandbox, fake, controller } = setup()

		fake.throws.add("chrome.inert:false")
		controller.runFromList(FILL)
		sandbox.end()
		await flush()

		expect(events).toContain("group.end:commit")
		expect(controller.getSnapshot().phase).toBe("prompt")
		expect(events).not.toContain("autosave.resume")
	})

	it("reaches idle when autosave cannot be resumed", async () => {
		const { sandbox, fake, notices, controller } = setup()

		fake.throws.add("resumeAutosave")
		fake.groupEnd = "unchanged"
		controller.runFromList(FILL)
		sandbox.end()
		await flush()

		expect(controller.getSnapshot().phase).toBe("idle")
		expect(notices).toEqual([expect.objectContaining({ kind: "finished" })])

		fake.groupEnd = "changed"
		controller.runFromList(FILL)
		sandbox.end()
		await flush()
		await controller.keep()

		expect(controller.getSnapshot().phase).toBe("idle")
	})

	it("refuses as unavailable when the project cannot be read, and is not left busy", async () => {
		const { sandbox, notices, controller } = setup()

		sandbox.throwOnProcedures = true

		expect(await controller.trigger({ procedure: "Fill" }, VISIBLE)).toBe("unavailable")
		expect(notices).toEqual([{ kind: "refused", reason: "unavailable", message: MACRO_TRIGGER_MESSAGES.unavailable }])
		expect(controller.blockedReason()).toBeUndefined()
	})
})

describe("MacroRunController: dispose during a run", () => {
	it("disposes the sandbox, closes the group, and neither resumes autosave nor publishes after", async () => {
		const info = vi.spyOn(log, "info")

		try {
			const { events, sandbox, notices, controller } = setup()
			const listener = vi.fn()

			controller.subscribe(listener)
			controller.runFromList(FILL)
			listener.mockClear()
			controller.dispose()

			expect(events).toContain("sandbox.dispose")

			sandbox.end({ outcome: "terminated", termination: "watchdog" })
			await flush()

			expect(events).toContain("group.end:commit")
			expect(events).not.toContain("autosave.resume")
			expect(listener).not.toHaveBeenCalled()
			expect(notices).toEqual([])
			expect(controller.runFromList(FILL)).toBe("disabled")

			// A run cut short by dispose still leaves its log line; waiting for it keeps it out of later tests' spies.
			await vi.waitFor(() => {
				expect(info).toHaveBeenCalledWith("macroRun", expect.objectContaining({ outcome: "budget:watchdog" }))
			})
		} finally {
			info.mockRestore()
		}
	})
})

describe("MacroRunController: the log line", () => {
	// Used by no other test, so a line still pending from an earlier test's run never matches.
	const LOGGED: MacroProcedureInfo = Object.freeze({ index: 4, module: "Module4", name: "Logged", notRunnable: undefined })
	// The first 16 hex of SHA-256 over the lowercased "module\0name".
	const LOGGED_ENTRY = createHash("sha256").update("module4\u0000logged").digest("hex").slice(0, 16)

	function lines(spy: { mock: { calls: unknown[][] } }): unknown[][] {
		return spy.mock.calls.filter(
			call =>
				call[0] === "macroRun" &&
				typeof call[1] === "object" &&
				call[1] !== null &&
				"entry" in call[1] &&
				call[1].entry === LOGGED_ENTRY
		)
	}

	it("logs one line per run with a 16-hex hash, never the procedure's name or module", async () => {
		const info = vi.spyOn(log, "info")
		const warn = vi.spyOn(log, "warn")

		try {
			const { sandbox, controller } = setup()

			controller.runFromList(LOGGED)
			sandbox.end()
			// The line waits for its hash (WebCrypto's digest settles off the event loop's order).
			await vi.waitFor(() => {
				expect(lines(info)).toHaveLength(1)
			})

			const logged = lines(info)

			expect(logged).toHaveLength(1)
			expect(lines(warn)).toHaveLength(0)
			const line = logged[0]?.[1]

			expect(line).toEqual(expect.objectContaining({ host: "sheet", outcome: "done", signature: "unsigned" }))

			const entry = typeof line === "object" && line !== null && "entry" in line ? line.entry : undefined

			expect(typeof entry === "string" && /^[0-9a-f]{16}$/.test(entry)).toBe(true)

			const text = JSON.stringify(logged).toLowerCase()

			expect(text).not.toContain("logged")
			expect(text).not.toContain("module4")
		} finally {
			info.mockRestore()
			warn.mockRestore()
		}
	})

	it("logs a protocol violation at warn", async () => {
		const info = vi.spyOn(log, "info")
		const warn = vi.spyOn(log, "warn")

		try {
			const { sandbox, controller } = setup()

			controller.runFromList(LOGGED)
			sandbox.end({ outcome: "terminated", termination: "protocol" })
			await vi.waitFor(() => {
				expect(lines(warn)).toHaveLength(1)
			})

			expect(lines(info)).toHaveLength(0)
			expect(lines(warn)).toEqual([["macroRun", expect.objectContaining({ outcome: "protocol" })]])
		} finally {
			info.mockRestore()
			warn.mockRestore()
		}
	})
})

describe("MacroRunController: what a run printed", () => {
	const PRINTED = { output: "row 1\n", outputTruncated: true }

	async function runThatPrinted(groupEnd: MacroGroupEnd) {
		const made = setup()

		made.fake.groupEnd = groupEnd
		made.controller.runFromList(FILL)
		made.sandbox.end(PRINTED)
		await flush()

		return made
	}

	it.each(["unchanged", "tooLarge"] as const)("is held for a run that ended %s, with nothing else held up", async groupEnd => {
		const { events, controller } = await runThatPrinted(groupEnd)

		expect(controller.getPrinted()).toEqual(PRINTED)
		expect(controller.getSnapshot().phase).toBe("idle")
		expect(controller.awaitingAnswer).toBe(false)
		expect(controller.blockedReason()).toBeUndefined()
		expect(events.at(-1)).toBe("autosave.resume")
	})

	it("is not held where nothing was printed, nor for a run whose prompt shows it", async () => {
		const { fake, sandbox, controller } = setup()

		fake.groupEnd = "unchanged"
		controller.runFromList(FILL)
		sandbox.end()
		await flush()
		expect(controller.getPrinted()).toBeNull()

		const prompted = await runThatPrinted("changed")

		expect(prompted.controller.getPrinted()).toBeNull()
		expect(prompted.controller.getSnapshot()).toMatchObject({ phase: "prompt", result: PRINTED })
	})

	it("goes when it is dismissed, moving no focus itself", async () => {
		const { fake, controller } = await runThatPrinted("unchanged")
		const heard = vi.fn()

		controller.subscribe(heard)
		controller.dismissPrinted()
		expect(controller.getPrinted()).toBeNull()
		expect(heard).toHaveBeenCalledTimes(1)
		expect(fake.focused).toBe(0)
	})

	it("goes with the next run, with disabling macros and with the document", async () => {
		const next = await runThatPrinted("unchanged")

		next.controller.runFromList(FILL)
		expect(next.controller.getPrinted()).toBeNull()

		const disabled = await runThatPrinted("unchanged")

		disabled.controller.setEnabled(false)
		expect(disabled.controller.getPrinted()).toBeNull()

		const closed = await runThatPrinted("unchanged")

		closed.controller.dispose()
		expect(closed.controller.getPrinted()).toBeNull()
	})

	it("is not held for a run that disabling macros ended", async () => {
		const { fake, sandbox, controller } = setup()

		fake.groupEnd = "unchanged"
		controller.runFromList(FILL)
		controller.setEnabled(false)
		sandbox.end(PRINTED)
		await flush()
		expect(controller.getPrinted()).toBeNull()
	})
})

describe("MacroRunController: an Escape the browser took", () => {
	const msgbox = (buttons: number) => ({ op: "dialog.msgbox", prompt: "Go on?", buttons })

	async function running(call?: unknown) {
		const made = setup()

		made.controller.runFromList(FILL)

		const reply = call === undefined ? undefined : made.sandbox.serve(call)

		await flush()

		return { ...made, reply }
	}

	it("is nobody's while no macro runs, nor over the post-run prompt", async () => {
		const { sandbox, controller } = await running()

		sandbox.end()
		await flush()
		expect(controller.getSnapshot().phase).toBe("prompt")
		expect(controller.escape()).toBe(false)
		await controller.keep()
		expect(controller.escape()).toBe(false)
	})

	it("cancels the first trigger's confirm", async () => {
		const { controller } = setup()

		await controller.trigger({ procedure: "Fill" }, VISIBLE)
		expect(controller.getSnapshot().phase).toBe("confirm")
		expect(controller.escape()).toBe(true)
		expect(controller.getSnapshot().phase).toBe("idle")
	})

	it("cancels an InputBox and answers a MsgBox as the key does", async () => {
		const input = await running({ op: "dialog.inputbox", prompt: "Name?" })

		expect(input.controller.escape()).toBe(true)
		expect(await input.reply).toEqual({ outcome: "ok", result: { value: undefined } })

		const ok = await running(msgbox(0))

		expect(ok.controller.escape()).toBe(true)
		expect(await ok.reply).toEqual({ outcome: "ok", result: { button: 1 } })
	})

	it("leaves a Yes/No message open, and a run without a message going", async () => {
		const yesNo = await running(msgbox(4))

		expect(yesNo.controller.escape()).toBe(true)
		expect(yesNo.controller.getSnapshot()).toMatchObject({ phase: "running", stopping: false, dialog: { request: { buttons: 4 } } })

		const quiet = await running()

		expect(quiet.controller.escape()).toBe(true)
		expect(quiet.sandbox.stops).toEqual([])
	})

	it("is answered once where the page got the key too", async () => {
		const { sandbox, controller } = await running(msgbox(0))

		controller.noteEscape()
		controller.answerDialog({ button: 1 })
		await flush()
		void sandbox.serve(msgbox(0))
		await flush()
		expect(controller.escape()).toBe(true)
		expect(controller.getSnapshot()).toMatchObject({ phase: "running", dialog: { id: 2 } })
	})
})
