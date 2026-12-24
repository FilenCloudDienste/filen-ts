import { type } from "arktype"
import {
	MACRO_LISTING_LIMITS,
	type MacroBridgeStats,
	type MacroPageMessage,
	type MacroProcedureInfo,
	type MacroProjectHost,
	type MacroReply,
	type MacroReplyTermination,
	type MacroRunInit,
	macroFitRunInit,
	macroHostRunFits,
	macroMessageBytes,
	macroReplyBytes
} from "@filen/office/core/macros/bridge/protocol"
import { MACRO_MAX_REFUSAL_NAME, MACRO_MAX_REFUSALS, MACRO_REFUSAL_KINDS } from "@filen/office/core/macros/lang/bytecode"
import { MACRO_TERMINATION_REASONS, type MacroTerminationReason, terminationRemovesFrame } from "@filen/office/core/macros/lang/errors"
import type { MacroRunResult } from "@filen/office/core/macros/lang/vm"
import { MACRO_BRIDGE_LIMITS, MACRO_HEAP_LIMITS, MACRO_RUN_LIMITS, MACRO_UTF16_UNIT_BYTES } from "@filen/office/core/macros/limits"
import type { MacroLanguage } from "@filen/office/core/macros/types"
import type { MacroModuleInput } from "@filen/office/core/macros/lang/resolve"
import { MacroSandboxProjectSchema } from "@/features/office/macros/bridgeSchemas"
import { recoverIfNewerBuild } from "@/lib/appUpdate"
import { log } from "@/lib/log"
import { registerPreviewDisposer } from "@/lib/workers/previewDisposers"
import { MACRO_FRAME_CONNECT, createMacroFrame } from "@/macroFrame/frame"

// The page side of the macro sandbox: one host per open
// document. It owns the document's sandbox frame and its channel, and watches every run:
//
// - Lifetime. The frame is created at the first run (or procedure listing) and kept between runs, so module-level
//   variables persist as in Office; the project is loaded into it once. It is removed on document close
//   (dispose), on [Disable] or a consent revocation (remove), at sign-out (the preview disposers), when it navigates
//   itself (a second `load` of the frame element), when its script does not start or its project does not load in
//   time, and after any run that ends by Stop, watchdog, out of memory or protocol violation. Removing it drops all
//   project state; the next run starts a fresh frame.
// - Channel. The page waits for one READY from the frame's own window, answers with CONNECT and one MessagePort, and
//   from then on listens on that port only. Every message from the sandbox is validated (undeclared keys rejected);
//   anything unexpected is a protocol violation and removes the frame.
// - Watchdog. While the sandbox has the ball (between the page's run or reply and the sandbox's next call or result),
//   its time counts as busy time; a missing heartbeat for 3 s, or busy time over 30 s, removes the frame. While the
//   page serves a call, the time counts as host time (dialogs excepted): over 10 s per run, the call is answered with
//   an untrappable `hostTime` termination instead. One call may be outstanding; a second one is a protocol violation.
//   Once the page has answered a call with a termination other than Stop's, the run is over for the sandbox: any
//   further call is a protocol violation, so a sandbox that ignores the termination cannot go on moving its work onto
//   the page.
// - Stop. The page tells the sandbox to stop, answers a pending call with a `stop` termination (a `sheet.write` being
//   served is finished instead), and removes the frame once the sandbox reports the run's end, or after a short grace
//   if it does not. The changes so far stay, so until then the page still serves the cell writes the sandbox held back,
//   within the run's host time and the bridge's budgets, and answers every other call with the `stop` termination. A
//   run whose changes are rolled back gets none of its writes served.
//
// The bridge calls themselves are served by the caller's `serve` (the run controller binds it to the page-side bridge,
// which validates and budgets each call); this host passes the raw call through untouched and never reads it beyond
// telling dialogs and cell writes from other calls.

// The frame's script must say READY within this, and the project must load within the busy limit.
export const MACRO_FRAME_READY_TIMEOUT_MS = 10_000
export const MACRO_LOAD_TIMEOUT_MS = MACRO_RUN_LIMITS.busyMs
// After Stop, the sandbox has this long to report the run's end before its frame is removed anyway.
export const MACRO_STOP_GRACE_MS = 1000
// Procedures a loaded project may list.
export const MACRO_MAX_PROCEDURES = MACRO_LISTING_LIMITS.procedures

// Why a frame was removed.
export type MacroFrameRemoval =
	// The document was closed, macros were disabled or consent revoked, or the user signed out.
	| "close"
	| "disable"
	| "signOut"
	// The frame navigated itself.
	| "navigation"
	// The frame's script did not start (no READY in time) or the channel could not be set up.
	| "unavailable"
	// The user's Stop.
	| "stop"
	// No heartbeat for heartbeatTimeoutMs, or the project did not load in time.
	| "watchdog"
	// Busy time over the run's limit.
	| "busy"
	// The sandbox broke the protocol, or the page could not serve a call.
	| "protocol"
	// The run ended with a termination that loses the frame (out of memory, a protocol violation the sandbox found …).
	| "terminated"

// What the page answers a call with. `signal` aborts when the page no longer wants the answer (host time ran out, Stop,
// the frame went); a reply that arrives after that is dropped.
export type MacroCallServer = (call: unknown, signal: AbortSignal) => MacroReply | Promise<MacroReply>

export interface MacroSandboxProject {
	// The object model the sandbox loads the project with; it must fit the language, and every run's init.host must
	// fit it.
	readonly host: MacroProjectHost
	readonly language: MacroLanguage
	readonly modules: readonly MacroModuleInput[]
	readonly projectConstants?: string
}

export interface MacroSandboxRunRequest {
	// A procedure's index from procedures().
	readonly procedure: number
	readonly init: MacroRunInit
	readonly serve: MacroCallServer
}

export interface MacroSandboxRunResult {
	readonly result: MacroRunResult
	// As the sandbox reported them; zeros when the run ended without a report.
	readonly bridge: MacroBridgeStats
	// Time the page spent serving calls, dialogs excepted.
	readonly hostMs: number
	// The frame was removed at the end of this run (its project state is gone).
	readonly removed: MacroFrameRemoval | undefined
}

export interface MacroMessageChannel {
	readonly port1: MessagePort
	readonly port2: MessagePort
}

// The sandbox's two scripts by path from the app's origin: MACRO_FRAME_SCRIPT and MACRO_ENGINE_SCRIPT of
// `virtual:macro-frame` (vite/macro-frame-plugin.ts). The host resolves them against the page's location.
export interface MacroSandboxAssets {
	readonly frame: string
	readonly engine: string
}

export interface MacroSandboxHostOptions {
	readonly project: MacroSandboxProject
	readonly assets: MacroSandboxAssets
	// Called once per removed frame.
	readonly onRemoved?: (reason: MacroFrameRemoval) => void
	readonly owner?: Document
	// Milliseconds; performance.now by default.
	readonly now?: () => number
	readonly createChannel?: () => MacroMessageChannel
}

// ---------------------------------------------------------------------------------------------------------------
// Sandbox messages

// Caps on what the sandbox may send: names as long as any decoded module name could be, an error description or Debug
// output as long as the VM lets one be.
const NAME_CHARS = MACRO_LISTING_LIMITS.nameChars
const TEXT_CHARS = MACRO_HEAP_LIMITS.stringChars
const OUTPUT_CHARS = Math.floor(MACRO_RUN_LIMITS.debugPrintBytes / MACRO_UTF16_UNIT_BYTES)
const COUNT = "0 <= number.integer <= 1000000000000000"
const NAME = type.string.atMostLength(NAME_CHARS)
const TEXT = type.string.atMostLength(TEXT_CHARS)
const AMOUNT = "0 <= number <= 1000000000000000"

const ProcedureInfo = type({
	"+": "reject",
	index: "0 <= number.integer < 1000000000",
	module: NAME,
	name: NAME,
	"notRunnable?": NAME.or("undefined"),
	"library?": NAME
})

const RunError = type({
	"+": "reject",
	number: "number.integer",
	description: TEXT,
	source: TEXT,
	module: NAME,
	procedure: NAME,
	line: COUNT
})

const RefusalCount = type({
	"+": "reject",
	kind: type.enumerated(...MACRO_REFUSAL_KINDS),
	name: type.string.atMostLength(MACRO_MAX_REFUSAL_NAME),
	count: COUNT
})

const RunResult = type({
	"+": "reject",
	outcome: "'done' | 'end' | 'error' | 'terminated'",
	"error?": RunError.or("undefined"),
	"termination?": type.enumerated(...MACRO_TERMINATION_REASONS).or("undefined"),
	"terminationMessage?": TEXT.or("undefined"),
	removeFrame: "boolean",
	output: type.string.atMostLength(OUTPUT_CHARS),
	outputTruncated: "boolean",
	refusals: RefusalCount.array().atMostLength(MACRO_MAX_REFUSALS),
	instructions: COUNT,
	busyMs: AMOUNT,
	ledgerPeak: AMOUNT
})

const BridgeStats = type({ "+": "reject", calls: COUNT, cellsWritten: COUNT, cellsRead: COUNT, dialogs: COUNT })

const RUN_ID = "1 <= number.integer < 9007199254740991"

const SandboxMessage = type({ "+": "reject", type: "'loaded'", procedures: ProcedureInfo.array().atMostLength(MACRO_MAX_PROCEDURES) })
	.or({ "+": "reject", type: "'call'", seq: "0 <= number.integer < 9007199254740991", call: "object" })
	.or({ "+": "reject", type: "'heartbeat'", run: RUN_ID })
	.or({ "+": "reject", type: "'done'", run: RUN_ID, result: RunResult, bridge: BridgeStats })

type ValidRunResult = typeof RunResult.infer
type ValidProcedure = typeof ProcedureInfo.infer

// ---------------------------------------------------------------------------------------------------------------
// Results the page builds itself

const NO_BRIDGE: MacroBridgeStats = Object.freeze({ calls: 0, cellsWritten: 0, cellsRead: 0, dialogs: 0 })

const RAN_TOO_LONG = "This macro was stopped: it ran too long"

// The termination a run ends with when its frame is removed under it.
const REMOVAL_ENDS: Readonly<Record<MacroFrameRemoval, { readonly reason: MacroTerminationReason; readonly message: string }>> =
	Object.freeze({
		close: { reason: "stop", message: "This macro was stopped" },
		disable: { reason: "stop", message: "This macro was stopped" },
		signOut: { reason: "stop", message: "This macro was stopped" },
		stop: { reason: "stop", message: "This macro was stopped" },
		navigation: { reason: "protocol", message: "This macro was stopped: its sandbox broke the rules" },
		protocol: { reason: "protocol", message: "This macro was stopped: its sandbox broke the rules" },
		watchdog: { reason: "watchdog", message: RAN_TOO_LONG },
		busy: { reason: "busy", message: RAN_TOO_LONG },
		unavailable: { reason: "internal", message: "The macro sandbox could not start" },
		terminated: { reason: "internal", message: "The macro sandbox ended" }
	})

function removedResult(removal: MacroFrameRemoval): MacroRunResult {
	const end = REMOVAL_ENDS[removal]

	return Object.freeze({
		outcome: "terminated",
		error: undefined,
		termination: end.reason,
		terminationMessage: end.message,
		removeFrame: true,
		output: "",
		outputTruncated: false,
		refusals: Object.freeze([]),
		instructions: 0,
		busyMs: 0,
		ledgerPeak: 0
	})
}

// Fresh objects of the page's own, field by field: nothing of the message object itself is kept.
function copyResult(result: ValidRunResult): MacroRunResult {
	const error = result.error

	return Object.freeze({
		outcome: result.outcome,
		error:
			error === undefined
				? undefined
				: Object.freeze({
						number: error.number,
						description: error.description,
						source: error.source,
						module: error.module,
						procedure: error.procedure,
						line: error.line
					}),
		termination: result.termination,
		terminationMessage: result.terminationMessage,
		removeFrame: result.removeFrame,
		output: result.output,
		outputTruncated: result.outputTruncated,
		refusals: Object.freeze(
			result.refusals.map(refusal => Object.freeze({ kind: refusal.kind, name: refusal.name, count: refusal.count }))
		),
		instructions: result.instructions,
		busyMs: result.busyMs,
		ledgerPeak: result.ledgerPeak
	})
}

function copyProcedures(procedures: readonly ValidProcedure[]): readonly MacroProcedureInfo[] {
	return Object.freeze(
		procedures.map(procedure =>
			Object.freeze({
				index: procedure.index,
				module: procedure.module,
				name: procedure.name,
				notRunnable: procedure.notRunnable,
				...(procedure.library === undefined ? {} : { library: procedure.library })
			})
		)
	)
}

function libraryModuleKey(library: string, module: string): string {
	return `${library.toLowerCase()}\u0000${module.toLowerCase()}`
}

// The project's Basic modules by library and name, for checking the library a listing names.
function libraryModules(modules: readonly MacroModuleInput[]): ReadonlySet<string> {
	const keys = new Set<string>()

	for (const module of modules) {
		if (module.library !== undefined) {
			keys.add(libraryModuleKey(module.library, module.name))
		}
	}

	return keys
}

function terminated(reason: MacroReplyTermination, message: string): Extract<MacroReply, { readonly outcome: "terminated" }> {
	return Object.freeze({ outcome: "terminated", reason, message })
}

const HOST_TIME_REPLY = terminated("hostTime", RAN_TOO_LONG)
const STOP_REPLY = terminated("stop", "This macro was stopped")
const TOO_LARGE_REPLY = terminated("hostBudget", "This macro was stopped: it asked the document for too much")

// A raw call's op, read only to classify the call; the bridge validates it.
function callOp(call: object): unknown {
	return (call as { readonly op?: unknown }).op
}

// Dialog calls: the user's time in them counts toward no budget.
function isDialog(call: object): boolean {
	const op = callOp(call)

	return op === "dialog.msgbox" || op === "dialog.inputbox"
}

// Cell writes: the only calls still served after Stop.
function isWrite(call: object): boolean {
	return callOp(call) === "sheet.write"
}

// ---------------------------------------------------------------------------------------------------------------
// The host

interface Frame {
	readonly element: HTMLIFrameElement
	port: MessagePort | null
	// Resolves true when the channel is up, false when the frame is removed first.
	readonly connected: Promise<boolean>
	procedures: Promise<ReadonlyMap<number, MacroProcedureInfo> | null> | null
	// Resolves the pending load; set while the project loads.
	settleLoad: ((procedures: ReadonlyMap<number, MacroProcedureInfo> | null) => void) | null
	loadTimer: ReturnType<typeof setTimeout> | null
	removed: MacroFrameRemoval | undefined
	readonly dispose: () => void
}

interface PendingCall {
	readonly seq: number
	readonly dialog: boolean
	readonly write: boolean
	readonly started: number
	readonly controller: AbortController
}

interface ActiveRun {
	readonly id: number
	readonly frame: Frame
	readonly serve: MacroCallServer
	readonly settle: (result: MacroSandboxRunResult) => void
	readonly watchdog: ReturnType<typeof setInterval>
	// The sandbox has had the ball since then; null while the page serves a call.
	ballSince: number | null
	lastSeen: number
	busy: number
	hostMs: number
	pending: PendingCall | null
	// Settles once the latest call is served, also one answered before that (Stop, host time).
	served: Promise<void> | null
	stopping: boolean
	stopTimer: ReturnType<typeof setTimeout> | null
	// The run's changes are rolled back: no write is served after Stop.
	discard: boolean
	// The page answered a call with a termination: the sandbox's result is overridden by it when it says otherwise.
	terminatedByPage: { readonly reason: MacroTerminationReason; readonly message: string } | null
	// The page answered with a termination other than Stop's: the sandbox may call no more in this run.
	over: boolean
	// The page ended the run with a termination that loses the frame.
	removeAfter: MacroFrameRemoval | undefined
}

export class MacroSandboxHost {
	private readonly project: MacroSandboxProject
	private readonly assets: MacroSandboxAssets
	private readonly onRemoved: ((reason: MacroFrameRemoval) => void) | undefined
	private readonly owner: Document
	private readonly now: () => number
	private readonly createChannel: () => MacroMessageChannel
	private frame: Frame | null = null
	private active: ActiveRun | null = null
	private starting = false
	private disposed = false
	private lastRun = 0

	public constructor(options: MacroSandboxHostOptions) {
		if (MacroSandboxProjectSchema(options.project) instanceof type.errors) {
			throw new Error("macro sandbox: the project does not fit its host")
		}

		this.project = options.project
		this.assets = options.assets
		this.onRemoved = options.onRemoved
		this.owner = options.owner ?? document
		this.now = options.now ?? (() => performance.now())
		this.createChannel = options.createChannel ?? (() => new MessageChannel())
	}

	// Whether a frame (and with it project state) exists.
	public get hasFrame(): boolean {
		return this.frame !== null
	}

	public get running(): boolean {
		return this.starting || this.active !== null
	}

	// The loaded project's procedures, loading it into a frame first when there is none; null when the sandbox could
	// not start.
	public async procedures(): Promise<readonly MacroProcedureInfo[] | null> {
		if (this.disposed) {
			return null
		}

		const procedures = await this.load(this.ensureFrame())

		return procedures === null ? null : [...procedures.values()]
	}

	// Runs one procedure. One run at a time: a second call while one is running throws.
	public async run(request: MacroSandboxRunRequest): Promise<MacroSandboxRunResult> {
		if (this.disposed) {
			throw new Error("macro sandbox: the host was disposed")
		}

		if (this.running) {
			throw new Error("macro sandbox: a macro is already running")
		}

		if (!macroHostRunFits(this.project.host, request.init.host)) {
			throw new Error("macro sandbox: the run's document is not the project's")
		}

		this.starting = true

		try {
			const frame = this.ensureFrame()
			const procedures = await this.load(frame)

			if (procedures === null || frame !== this.frame) {
				return this.unstarted(frame.removed ?? "unavailable")
			}

			const procedure = procedures.get(request.procedure)

			if (procedure === undefined || procedure.notRunnable !== undefined) {
				throw new Error("macro sandbox: that procedure cannot be run")
			}

			return await this.start(frame, request)
		} finally {
			this.starting = false
		}
	}

	// The user's Stop, which keeps the changes so far, or the stop of a run whose changes are rolled back ("discard";
	// also after a Stop). Before the run has started, the frame is removed at once.
	public stop(changes: "keep" | "discard" = "keep"): void {
		const run = this.active

		if (run === null) {
			if (this.starting) {
				this.removeFrame("stop")
			}

			return
		}

		run.discard ||= changes === "discard"

		if (!run.stopping) {
			run.stopping = true
			this.post(run.frame, { type: "stop" })
		}

		const pending = run.pending

		if (pending !== null && (run.discard || !pending.write)) {
			this.chargeHostTime(run, pending)
			pending.controller.abort()
			this.reply(run, pending.seq, STOP_REPLY)
		}

		if (this.active === run && run.stopTimer === null) {
			run.stopTimer = setTimeout(() => {
				if (this.active === run) {
					this.kill("stop", "the sandbox did not stop in time")
				}
			}, MACRO_STOP_GRACE_MS)
		}
	}

	// Removes the frame and with it the project state ([Disable], consent revoked). The host stays usable.
	public remove(reason: "close" | "disable" | "signOut"): void {
		this.removeFrame(reason)
	}

	// The document closed: removes the frame; the host runs nothing more.
	public dispose(): void {
		this.disposed = true
		this.removeFrame("close")
	}

	// -----------------------------------------------------------------------------------------------------------
	// Frame

	private ensureFrame(): Frame {
		if (this.frame !== null) {
			return this.frame
		}

		const view = this.owner.defaultView ?? window
		const element = createMacroFrame(
			new URL(this.assets.frame, view.location.href).href,
			new URL(this.assets.engine, view.location.href).href,
			this.owner
		)
		let loads = 0
		let markConnected: (connected: boolean) => void = () => undefined
		const connected = new Promise<boolean>(resolve => {
			markConnected = resolve
		})
		const readyTimer = setTimeout(() => {
			if (this.frame === frame) {
				log.warn("macroSandbox", "the sandbox frame's script did not start; its frame is removed")
				this.removeFrame("unavailable")
			}
		}, MACRO_FRAME_READY_TIMEOUT_MS)

		// The one READY, from the frame's own window, exactly as the frame posts it. Then the window is never listened
		// to again.
		const onWindowMessage = (event: MessageEvent): void => {
			const data: unknown = event.data

			if (
				event.source === null ||
				event.source !== element.contentWindow ||
				typeof data !== "object" ||
				data === null ||
				Object.keys(data).length !== 1 ||
				(data as { readonly ready?: unknown }).ready !== true
			) {
				return
			}

			view.removeEventListener("message", onWindowMessage)
			clearTimeout(readyTimer)
			this.connect(frame, markConnected)
		}
		// The frame's document loads once; a second load is the frame navigating itself.
		const onLoad = (): void => {
			loads++

			if (loads > 1 && this.frame === frame) {
				log.warn("macroSandbox", "the sandbox frame navigated; it is removed")
				this.removeFrame("navigation")
			}
		}
		const unregister = registerPreviewDisposer("macroSandbox", () => {
			if (this.frame === frame) {
				this.removeFrame("signOut")
			}
		})
		const frame: Frame = {
			element,
			port: null,
			connected,
			procedures: null,
			settleLoad: null,
			loadTimer: null,
			removed: undefined,
			dispose: () => {
				clearTimeout(readyTimer)

				if (frame.loadTimer !== null) {
					clearTimeout(frame.loadTimer)
				}

				markConnected(false)
				frame.settleLoad?.(null)
				frame.settleLoad = null
				view.removeEventListener("message", onWindowMessage)
				element.removeEventListener("load", onLoad)
				frame.port?.close()
				frame.port = null
				element.remove()
				unregister()
			}
		}

		element.addEventListener("load", onLoad)
		view.addEventListener("message", onWindowMessage)
		this.owner.body.append(element)
		this.frame = frame

		return frame
	}

	private connect(frame: Frame, markConnected: (connected: boolean) => void): void {
		const target = frame.element.contentWindow

		if (target === null || this.frame !== frame) {
			return
		}

		let channel: MacroMessageChannel

		try {
			channel = this.createChannel()
		} catch {
			this.removeFrame("unavailable")

			return
		}

		const port = channel.port1

		frame.port = port
		port.addEventListener("message", event => {
			this.onPortMessage(frame, event.data)
		})
		port.addEventListener("messageerror", () => {
			this.violation(frame, "a message that could not be read")
		})
		port.start()

		try {
			target.postMessage(MACRO_FRAME_CONNECT, "*", [channel.port2])
		} catch {
			this.removeFrame("unavailable")

			return
		}

		markConnected(true)
	}

	private load(frame: Frame): Promise<ReadonlyMap<number, MacroProcedureInfo> | null> {
		frame.procedures ??= (async () => {
			if (!(await frame.connected) || this.frame !== frame) {
				return null
			}

			const loaded = new Promise<ReadonlyMap<number, MacroProcedureInfo> | null>(resolve => {
				frame.settleLoad = resolve
			})

			frame.loadTimer = setTimeout(() => {
				if (this.frame === frame && frame.settleLoad !== null) {
					log.warn("macroSandbox", "the macro project did not load in time; its frame is removed")
					this.removeFrame("watchdog")
				}
			}, MACRO_LOAD_TIMEOUT_MS)
			this.post(
				frame,
				this.project.projectConstants === undefined
					? { type: "load", host: this.project.host, language: this.project.language, modules: this.project.modules }
					: {
							type: "load",
							host: this.project.host,
							language: this.project.language,
							modules: this.project.modules,
							projectConstants: this.project.projectConstants
						}
			)

			return loaded
		})()

		return frame.procedures
	}

	private post(frame: Frame, message: MacroPageMessage): void {
		if (this.frame !== frame || frame.port === null) {
			return
		}

		try {
			frame.port.postMessage(message)
		} catch (e) {
			log.error("macroSandbox", "a message to the sandbox could not be sent", e)
			this.removeFrame("protocol")
		}
	}

	private removeFrame(reason: MacroFrameRemoval): void {
		const frame = this.frame

		if (frame === null) {
			return
		}

		this.frame = null
		frame.removed = reason
		frame.dispose()

		if (reason === "unavailable") {
			// The frame's scripts are content-hashed assets, and a deploy removes the previous build's files
			// (appUpdate.ts): a frame that never starts may be one whose build is gone.
			recoverIfNewerBuild()
		}

		const run = this.active

		if (run?.frame === frame) {
			this.endRun(run)
			run.settle({ result: removedResult(reason), bridge: NO_BRIDGE, hostMs: run.hostMs, removed: reason })
		}

		this.onRemoved?.(reason)
	}

	private unstarted(reason: MacroFrameRemoval): MacroSandboxRunResult {
		return { result: removedResult(reason), bridge: NO_BRIDGE, hostMs: 0, removed: reason }
	}

	// -----------------------------------------------------------------------------------------------------------
	// Runs

	private start(frame: Frame, request: MacroSandboxRunRequest): Promise<MacroSandboxRunResult> {
		return new Promise<MacroSandboxRunResult>(settle => {
			const id = ++this.lastRun
			const now = this.now()
			const run: ActiveRun = {
				id,
				frame,
				serve: request.serve,
				settle,
				watchdog: setInterval(() => {
					this.tick(run)
				}, MACRO_RUN_LIMITS.heartbeatIntervalMs),
				ballSince: now,
				lastSeen: now,
				busy: 0,
				hostMs: 0,
				pending: null,
				served: null,
				stopping: false,
				stopTimer: null,
				discard: false,
				terminatedByPage: null,
				over: false,
				removeAfter: undefined
			}

			this.active = run
			// The sandbox refuses an init past its caps as a protocol violation.
			this.post(frame, { type: "run", run: id, procedure: request.procedure, init: macroFitRunInit(request.init) })
		})
	}

	private endRun(run: ActiveRun): void {
		clearInterval(run.watchdog)

		if (run.stopTimer !== null) {
			clearTimeout(run.stopTimer)
		}

		const pending = run.pending

		// A call still being served when the run ends (frame removed, run killed) counts its time so far.
		if (pending !== null) {
			this.chargeHostTime(run, pending)
			pending.controller.abort()
			run.pending = null
		}

		if (this.active === run) {
			this.active = null
		}
	}

	private tick(run: ActiveRun): void {
		if (this.active !== run) {
			return
		}

		const now = this.now()
		const pending = run.pending

		if (pending !== null) {
			if (!pending.dialog && run.hostMs + (now - pending.started) > MACRO_RUN_LIMITS.hostMs) {
				log.warn("macroSandbox", "serving a macro's calls took too long; the run is ended")
				this.chargeHostTime(run, pending)
				pending.controller.abort()
				this.reply(run, pending.seq, HOST_TIME_REPLY)
			}

			return
		}

		if (run.ballSince === null) {
			return
		}

		if (now - run.lastSeen > MACRO_RUN_LIMITS.heartbeatTimeoutMs) {
			this.kill("watchdog", "the sandbox stopped answering")
		} else if (run.busy + (now - run.ballSince) > MACRO_RUN_LIMITS.busyMs) {
			this.kill("busy", "a macro ran past its busy time")
		}
	}

	private kill(reason: MacroFrameRemoval, why: string): void {
		log.warn("macroSandbox", `${why}; its frame is removed`)
		this.removeFrame(reason)
	}

	private violation(frame: Frame, why: string): void {
		if (this.frame === frame) {
			this.kill("protocol", `protocol violation: ${why}`)
		}
	}

	private onPortMessage(frame: Frame, data: unknown): void {
		if (this.frame !== frame) {
			return
		}

		const message = SandboxMessage(data)

		if (message instanceof type.errors) {
			this.violation(frame, "an invalid message")

			return
		}

		const run = this.active

		switch (message.type) {
			case "loaded": {
				const settle = frame.settleLoad

				if (settle === null) {
					this.violation(frame, "an unexpected project listing")

					return
				}

				const procedures = copyProcedures(message.procedures)
				const byIndex = new Map<number, MacroProcedureInfo>()
				const libraries = libraryModules(this.project.modules)

				for (const procedure of procedures) {
					if (byIndex.has(procedure.index)) {
						this.violation(frame, "a procedure listed twice")

						return
					}

					if (procedure.library !== undefined && !libraries.has(libraryModuleKey(procedure.library, procedure.module))) {
						this.violation(frame, "a procedure of a library module the project does not have")

						return
					}

					byIndex.set(procedure.index, procedure)
				}

				frame.settleLoad = null

				if (frame.loadTimer !== null) {
					clearTimeout(frame.loadTimer)
					frame.loadTimer = null
				}

				settle(byIndex)

				return
			}
			case "heartbeat":
				if (run?.frame === frame && message.run === run.id) {
					run.lastSeen = this.now()
				} else if (message.run > this.lastRun) {
					this.violation(frame, "a heartbeat of no run")
				}

				// A heartbeat of a run that already ended raced its end: dropped.
				return
			case "call":
				if (run === null || run.frame !== frame) {
					this.violation(frame, "a call outside a run")
				} else if (run.pending !== null) {
					this.violation(frame, "a second outstanding call")
				} else if (run.over) {
					this.violation(frame, "a call after the run was ended")
				} else if (run.stopping && (run.discard || !isWrite(message.call) || run.hostMs >= MACRO_RUN_LIMITS.hostMs)) {
					// The sandbox has been told to stop: only the writes it held back are still served.
					this.takeBall(run)
					this.reply(run, message.seq, STOP_REPLY)
				} else if (run.hostMs >= MACRO_RUN_LIMITS.hostMs) {
					// Host time is used up: the call is not served.
					this.takeBall(run)
					this.reply(run, message.seq, HOST_TIME_REPLY)
				} else {
					run.served = this.serveCall(run, message.seq, message.call)
				}

				return
			case "done":
				if (run === null || run.frame !== frame || message.run !== run.id || run.pending !== null) {
					this.violation(frame, "a result of no run")

					return
				}

				this.finish(run, copyResult(message.result), {
					calls: message.bridge.calls,
					cellsWritten: message.bridge.cellsWritten,
					cellsRead: message.bridge.cellsRead,
					dialogs: message.bridge.dialogs
				})
		}
	}

	// The sandbox's turn ends: its time since it got the ball is busy time. Returns the time.
	private takeBall(run: ActiveRun): number {
		const now = this.now()

		if (run.ballSince !== null) {
			run.busy += now - run.ballSince
			run.ballSince = null
		}

		return now
	}

	private async serveCall(run: ActiveRun, seq: number, call: object): Promise<void> {
		const now = this.takeBall(run)
		const pending: PendingCall = {
			seq,
			dialog: isDialog(call),
			write: isWrite(call),
			started: now,
			controller: new AbortController()
		}
		let reply: MacroReply

		run.pending = pending

		if (run.stopping) {
			// The bridge serves one call at a time: the one Stop cut short may not be over yet.
			await run.served

			if (run.pending !== pending || this.active !== run) {
				return
			}
		}

		try {
			reply = await run.serve(call, pending.controller.signal)
		} catch (e) {
			if (run.pending === pending && this.active === run) {
				log.error("macroSandbox", "a macro's call could not be served", e)
				this.kill(run.stopping ? "stop" : "protocol", "a call could not be served")
			}

			return
		}

		// Answered already (host time, Stop) or the run is over.
		if (run.pending !== pending || this.active !== run) {
			return
		}

		if (!pending.dialog) {
			this.chargeHostTime(run, pending)

			if (run.hostMs > MACRO_RUN_LIMITS.hostMs) {
				reply = HOST_TIME_REPLY
			}
		}

		this.reply(run, seq, reply)
	}

	// Adds the time spent serving a call to the run's host time; a dialog's time counts toward no budget.
	private chargeHostTime(run: ActiveRun, pending: PendingCall): void {
		if (!pending.dialog) {
			run.hostMs += this.now() - pending.started
		}
	}

	// Sends a reply with its declared size and hands the ball back to the sandbox.
	private reply(run: ActiveRun, seq: number, reply: MacroReply): void {
		const answer = macroMessageBytes(reply) <= MACRO_BRIDGE_LIMITS.messageBytes ? reply : TOO_LARGE_REPLY
		const bytes = macroReplyBytes(answer)

		if (answer.outcome === "terminated") {
			// A stopped run ends as stopped, also when its last writes use up a budget.
			const ended = run.stopping && answer.reason !== "protocol" ? STOP_REPLY : answer

			run.terminatedByPage = { reason: ended.reason, message: ended.message }
			run.over = !run.stopping || answer.reason !== "stop"

			if (answer.reason === "stop" || answer.reason === "protocol") {
				run.removeAfter = answer.reason
			}
		}

		const now = this.now()

		run.pending = null
		run.ballSince = now
		run.lastSeen = now
		this.post(run.frame, { type: "reply", seq, bytes, reply: answer })
	}

	private finish(run: ActiveRun, reported: MacroRunResult, bridge: MacroBridgeStats): void {
		this.endRun(run)

		// A terminated sandbox is untrusted: the page's own termination stands over what it reports.
		const ended = run.terminatedByPage
		const result =
			ended !== null
				? Object.freeze({
						...reported,
						outcome: "terminated" as const,
						error: undefined,
						termination: ended.reason,
						terminationMessage: ended.message,
						removeFrame: reported.removeFrame || terminationRemovesFrame(ended.reason)
					})
				: reported

		let removed: MacroFrameRemoval | undefined

		if (run.stopping) {
			removed = "stop"
		} else if (run.removeAfter !== undefined) {
			removed = run.removeAfter
		} else if (result.removeFrame || (result.termination !== undefined && terminationRemovesFrame(result.termination))) {
			removed = "terminated"
		}

		if (removed !== undefined) {
			this.removeFrame(removed)
		}

		run.settle({ result, bridge, hostMs: run.hostMs, removed })
	}
}
