import type { MacroProcedureInfo, MacroRunInit } from "@filen/office/core/macros/bridge/protocol"
import type { MacroRefusalKind } from "@filen/office/core/macros/lang/bytecode"
import type { MacroRunResult } from "@filen/office/core/macros/lang/vm"
import type { MacroSignatureState } from "@filen/office/core/macros/types"
import type { PreviewKey } from "@/lib/i18n"
import { log } from "@/lib/log"
import { MENU_ESCAPE_MS } from "@/lib/media/menuEscape"
import {
	MacroBridge,
	type MacroDeckBridgeHost,
	type MacroDocxBridgeHost,
	type MacroSheetBridgeHost,
	type MacroUiBridgeHost
} from "@/features/office/macros/bridge"
import type { MacroDialogAnswer, MacroDialogRequest } from "@/features/office/macros/macroRunOverlay"
import type { MacroPrinted } from "@/features/office/macros/macroRunPrompt"
import { macroEscapeAnswer, msgBoxButtons, msgBoxEscapeResult } from "@/features/office/macros/macroUi.logic"
import type { MacroSandboxRunRequest, MacroSandboxRunResult } from "@/features/office/macros/sandboxHost"

// Run orchestration: one controller per open
// document, host-neutral. The host gives it the document's sandbox (sandboxHost.ts) and an adapter for its
// document (sheet, docx or deck), and renders the state this publishes (the trigger confirm, the run overlay, the
// post-run prompt). The controller owns the order of a run:
//
// 1. Only on an explicit start: a choice in the Run list, or a click trigger (a shape's click action, a button's
//    activation) with macros enabled. Nothing here is bound to any other event. A trigger on a hidden or transparent
//    shape is refused (macroTriggerHidden, checked at click time on the rendered properties); a target that is not a
//    procedure of this project is refused. The first trigger in each open document asks "Run Module.Proc?" first;
//    the confirm resets on close and on disable.
// 2. The run starts: the host's autosave is paused (before the first bridge call can be served), the ribbon and every
//    capture-phase shortcut layer (KeyTips) are made inert for the whole run, and the host's history group opens.
// 3. The run ends (done, error, Stop, a budget, a removed frame): the chrome is restored and the group closes as one
//    undo step, partial runs included, unless the run's step outgrew the host's history budget, which rolls it
//    back ("too large to undo").
// 4. A run that changed the document ends with the post-run prompt. Until [Keep changes] (which saves through the
//    host's normal save path) or [Undo run] (which undoes the run's step) is answered, autosave stays paused and no
//    other run can start. A run that changed nothing resumes autosave at once and ends with a notice only.
//
// One log line per run: the host kind, a hash of the entry procedure (never its name or source), the outcome,
// the counters and the signature state.

// ---------------------------------------------------------------------------------------------------------------
// Hidden and transparent triggers

// Alpha below this is transparent.
export const MACRO_TRIGGER_MIN_ALPHA = 0.1

// A trigger's shape as rendered, after inheritance, read at click time (a macro may have changed it). All geometry is
// in one unit and one coordinate space, the host's choice.
export interface MacroTriggerShape {
	// The shape is hidden itself (`hidden`, `Visible = False`) or sits inside a hidden group.
	readonly hidden: boolean
	// The shape's bounding box as drawn (after rotation and flips).
	readonly x: number
	readonly y: number
	readonly width: number
	readonly height: number
	// The visible sheet, page or slide area.
	readonly area: { readonly x: number; readonly y: number; readonly width: number; readonly height: number }
	// Fill alpha in [0, 1]; undefined for no fill.
	readonly fillAlpha: number | undefined
	// Line alpha in [0, 1]; undefined for no line (or a zero-width one).
	readonly lineAlpha: number | undefined
	// The shape shows text that is not transparent (non-whitespace, alpha at least MACRO_TRIGGER_MIN_ALPHA).
	readonly visibleText: boolean
	// The shape shows a picture (a picture shape or a picture fill).
	readonly picture: boolean
}

function finite(...values: number[]): boolean {
	return values.every(Number.isFinite)
}

function seen(alpha: number | undefined): boolean {
	return alpha !== undefined && Number.isFinite(alpha) && alpha >= MACRO_TRIGGER_MIN_ALPHA
}

// Whether a trigger's shape is hidden or transparent, so its macro must not run: hidden, zero (or negative) width or
// height, wholly outside the visible area, or showing nothing (no fill, line, text or picture at 10% alpha or more).
// Fails closed: a value that is not a finite number counts as hidden.
export function macroTriggerHidden(shape: MacroTriggerShape): boolean {
	const { area } = shape

	if (shape.hidden || !finite(shape.x, shape.y, shape.width, shape.height, area.x, area.y, area.width, area.height)) {
		return true
	}

	if (!(shape.width > 0 && shape.height > 0 && area.width > 0 && area.height > 0)) {
		return true
	}

	// Wholly outside: no overlap of positive size with the area.
	if (
		shape.x + shape.width <= area.x ||
		shape.y + shape.height <= area.y ||
		shape.x >= area.x + area.width ||
		shape.y >= area.y + area.height
	) {
		return true
	}

	return !(seen(shape.fillAlpha) || seen(shape.lineAlpha) || shape.visibleText || shape.picture)
}

// ---------------------------------------------------------------------------------------------------------------
// The host's side

// What the controller needs of the document's sandbox; MacroSandboxHost (sandboxHost.ts) is one.
export interface MacroRunSandbox {
	procedures(): Promise<readonly MacroProcedureInfo[] | null>
	run(request: MacroSandboxRunRequest): Promise<MacroSandboxRunResult>
	// "discard": the run's changes are rolled back, so the writes the sandbox still holds are not served.
	stop(changes?: "keep" | "discard"): void
	remove(reason: "close" | "disable" | "signOut"): void
	dispose(): void
}

// How the host's history group closed.
// - "changed": committed as one undo step that changed the document;
// - "unchanged": nothing changed (or nothing was left after a rollback the controller asked for);
// - "tooLarge": the step outgrew the history budget, and the adapter rolled it back;
// - "refused": the document took none of the run's changes at the commit, and is as it was before the run.
export type MacroGroupEnd = "changed" | "unchanged" | "tooLarge" | "refused"

interface MacroHostAdapterBase {
	// The run's init: the selection and active sheet at run start, the file name. `caller` is the clicked shape's name.
	init(caller: string | undefined): MacroRunInit
	// Pauses the host's autosave and cancels (not defers) a pending autosave timer, so no save of a half-run state is
	// in flight. Called at a run's start, before the first bridge call is served.
	pauseAutosave(): void
	// Resumes autosave. Called only after [Keep changes] saved, after [Undo run] undid, or after a run that changed
	// nothing.
	resumeAutosave(): void
	// Makes the ribbon and every capture-phase shortcut layer (KeyTips on window, …) inert or disabled, or restores
	// them: true at a run's start, false at its end, whatever the end. The run overlay covers only the bubble
	// phase and the document area.
	setChromeInert(inert: boolean): void
	// Moves keyboard focus to the document (the cells, the text, the slide or its show), without scrolling. A
	// host leaves focus where it is when that would open the on-screen keyboard.
	focusDocument?(): void
	// Opens the run's history group. `overflow` is for the host to call the moment the group outgrows its history
	// budget while the run goes on: the run is then stopped and the group rolled back. Once endGroup is called the
	// callback does nothing: an overflow found while committing is the adapter's own rollback, reported as "tooLarge".
	beginGroup(overflow: () => void): void
	// Closes the run's group: "commit" keeps it as one undo step, "rollback" undoes all of it.
	endGroup(action: "commit" | "rollback"): Promise<MacroGroupEnd>
	// [Keep changes]: saves the document through the normal save path (which also carries consent over).
	save(): Promise<void>
	// [Undo run]: undoes the run's step.
	undoRun(): Promise<void>
}

export type MacroHostAdapter =
	| (MacroHostAdapterBase & { readonly kind: "sheet"; readonly sheet: MacroSheetBridgeHost })
	| (MacroHostAdapterBase & { readonly kind: "docx"; readonly docx: MacroDocxBridgeHost })
	| (MacroHostAdapterBase & { readonly kind: "deck"; readonly deck: MacroDeckBridgeHost })

// ---------------------------------------------------------------------------------------------------------------
// State and notices

export interface MacroRunTarget {
	readonly procedure: MacroProcedureInfo
	// Application.Caller: the clicked shape's name, for a trigger.
	readonly caller: string | undefined
}

export type MacroRunState =
	| { readonly phase: "idle" }
	// The first trigger's "Run Module.Proc?".
	| { readonly phase: "confirm"; readonly target: MacroRunTarget }
	| {
			readonly phase: "running"
			readonly target: MacroRunTarget
			readonly dialog: { readonly id: number; readonly request: MacroDialogRequest } | null
			readonly stopping: boolean
	  }
	| {
			readonly phase: "prompt"
			readonly target: MacroRunTarget
			readonly result: MacroRunResult
			// [Keep changes] is saving or [Undo run] is undoing.
			readonly pending: boolean
			// The last [Keep changes] or [Undo run] failed; the prompt stays.
			readonly failed: boolean
	  }

export type MacroTriggerRefusal =
	// Macros are not enabled for this document: the click is an ordinary click.
	| "disabled"
	| "hidden"
	| "notInFile"
	| "notRunnable"
	// A run, a confirm or the post-run prompt is open.
	| "busy"
	| "prompt"
	| "unavailable"
	// The host could not pause its autosave, so the run did not start.
	| "notStarted"

// The keys of the messages (preview namespace); the UI translates them.
export const MACRO_TRIGGER_MESSAGES: Readonly<Record<Exclude<MacroTriggerRefusal, "disabled">, PreviewKey>> = Object.freeze({
	hidden: "previewOfficeMacroTriggerHidden",
	notInFile: "previewOfficeMacroTriggerNotInFile",
	notRunnable: "previewOfficeMacroTriggerNotRunnable",
	busy: "previewOfficeMacroTriggerBusy",
	prompt: "previewOfficeMacroTriggerPrompt",
	unavailable: "previewOfficeMacroTriggerUnavailable",
	notStarted: "previewOfficeMacroTriggerNotStarted"
})

export const MACRO_TOO_LARGE_MESSAGE: PreviewKey = "previewOfficeMacroOutcomeTooLarge"

export const MACRO_REFUSED_MESSAGE: PreviewKey = "previewOfficeMacroOutcomeRefused"

export type MacroRunNotice =
	// A trigger that started nothing.
	| { readonly kind: "refused"; readonly reason: Exclude<MacroTriggerRefusal, "disabled">; readonly message: PreviewKey }
	// A run that left nothing to keep: it changed nothing, or its changes were too large to undo and were rolled back
	// (`tooLarge`), or the document refused them (`refused`).
	| { readonly kind: "finished"; readonly result: MacroRunResult; readonly tooLarge: boolean; readonly refused: boolean }

export type MacroStartOutcome = "started" | "confirm" | MacroTriggerRefusal

export interface MacroRunControllerOptions {
	readonly sandbox: MacroRunSandbox
	readonly adapter: MacroHostAdapter
	// The project's signature state, for the log line.
	readonly signature: MacroSignatureState
	// Whether macros are enabled for this document at creation (consent granted).
	readonly enabled?: boolean
	// Refusals and runs that end without a prompt: the host shows a toast.
	readonly onNotice?: (notice: MacroRunNotice) => void
	// Whether the document lists a trigger's target as one (a LibreOffice Basic project's click and button bindings);
	// absent where every reference may resolve (a VBA project). A trigger it refuses is not in the file.
	readonly listed?: (reference: MacroTriggerReference) => boolean
}

// A trigger's target, as the host read it: `module` when the reference names one, `library` for a LibreOffice Basic
// binding (Lib.Module.Proc).
export interface MacroTriggerReference {
	readonly library?: string
	readonly module?: string
	readonly procedure: string
}

// The procedure a reference names: by library (a LibreOffice Basic binding's, matched only within that library), module
// and name, or by a name only one procedure has. Names compare without case. undefined when none, or more than one,
// matches.
export function resolveMacroTarget(
	procedures: readonly MacroProcedureInfo[],
	reference: MacroTriggerReference
): MacroProcedureInfo | undefined {
	const name = reference.procedure.toLowerCase()
	const module = reference.module?.toLowerCase()
	const library = reference.library?.toLowerCase()
	let found: MacroProcedureInfo | undefined

	if (name === "") {
		return undefined
	}

	for (const procedure of procedures) {
		if (
			procedure.name.toLowerCase() !== name ||
			(module !== undefined && procedure.module.toLowerCase() !== module) ||
			(library !== undefined && procedure.library?.toLowerCase() !== library)
		) {
			continue
		}

		if (found !== undefined) {
			return undefined
		}

		found = procedure
	}

	return found
}

// ---------------------------------------------------------------------------------------------------------------
// The log line

type MacroLogOutcome = "done" | `error ${string}` | "stopped" | `budget:${string}` | "oom" | "protocol" | "internal"

function logOutcome(result: MacroRunResult): MacroLogOutcome {
	switch (result.outcome) {
		case "done":
		case "end":
			return "done"
		case "error":
			return `error ${String(result.error?.number ?? 0)}`
		case "terminated":
			switch (result.termination) {
				case "stop":
				case "stopStatement":
					return "stopped"
				case "memory":
					return "oom"
				case "protocol":
					return "protocol"
				case "compileError":
					return "error compile"
				case "internal":
				case undefined:
					return "internal"
				default:
					return `budget:${result.termination}`
			}
	}
}

const HASH_HEX = 16

// The first 64 bits of SHA-256 over the procedure's lower-cased qualified name: enough to tell runs apart in a log,
// never the name itself.
async function procedureHash(procedure: MacroProcedureInfo): Promise<string> {
	try {
		const bytes = new TextEncoder().encode(`${procedure.module.toLowerCase()}\u0000${procedure.name.toLowerCase()}`)
		const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))
		let hex = ""

		for (const byte of digest.subarray(0, HASH_HEX / 2)) {
			hex += byte.toString(16).padStart(2, "0")
		}

		return hex
	} catch {
		return "unavailable"
	}
}

function refusalCounts(result: MacroRunResult): Partial<Record<MacroRefusalKind, number>> {
	const counts: Partial<Record<MacroRefusalKind, number>> = {}

	for (const refusal of result.refusals) {
		counts[refusal.kind] = (counts[refusal.kind] ?? 0) + refusal.count
	}

	return counts
}

// ---------------------------------------------------------------------------------------------------------------
// The controller

const IDLE: MacroRunState = Object.freeze({ phase: "idle" })

const VB_CANCEL = 2

function cancelAnswer(request: MacroDialogRequest): MacroDialogAnswer {
	return macroEscapeAnswer(request) ?? { button: VB_CANCEL }
}

// A run the sandbox never reported (it threw before it started).
const INTERNAL_RESULT: MacroRunResult = Object.freeze({
	outcome: "terminated",
	error: undefined,
	termination: "internal",
	terminationMessage: "This macro was stopped by an internal error.",
	removeFrame: false,
	output: "",
	outputTruncated: false,
	refusals: Object.freeze([]),
	instructions: 0,
	busyMs: 0,
	ledgerPeak: 0
})

const STATUS_FALLBACK_MS = 16

// Runs `callback` at the next frame (a timer where there are no frames), so a loop of StatusBar assignments draws once
// per frame. Returns the cancel.
function nextFrame(callback: () => void): () => void {
	if (typeof requestAnimationFrame === "function") {
		const frame = requestAnimationFrame(callback)

		return () => {
			cancelAnimationFrame(frame)
		}
	}

	const timer = setTimeout(callback, STATUS_FALLBACK_MS)

	return () => {
		clearTimeout(timer)
	}
}

interface OpenDialog {
	readonly id: number
	readonly request: MacroDialogRequest
	readonly settle: (answer: MacroDialogAnswer) => void
}

export class MacroRunController {
	private readonly sandbox: MacroRunSandbox
	private readonly adapter: MacroHostAdapter
	private readonly signature: MacroSignatureState
	private readonly onNotice: ((notice: MacroRunNotice) => void) | undefined
	private readonly listed: ((reference: MacroTriggerReference) => boolean) | undefined
	private readonly listeners = new Set<() => void>()
	private state: MacroRunState = IDLE
	private enabled: boolean
	// The first trigger in this open document was confirmed.
	private confirmed = false
	// A trigger is being resolved (the project loading): nothing else may start meanwhile.
	private resolving = false
	private disposed = false
	// Bumped by every disable and the dispose, so a resolution that finishes after one starts nothing.
	private generation = 0
	private dialog: OpenDialog | null = null
	private lastDialog = 0
	// When Escape was last pressed over a run or its confirm.
	private escapedAt = -Infinity
	// What the last run printed, when it left no prompt to show it.
	private printed: MacroPrinted | null = null
	// Application.StatusBar (sanitized by the bridge; "" for none), its own store: only the run overlay reads it, and a
	// status call never renders the editor (nor anything at all before it returns, as the call's time counts against
	// the run). `pendingStatus` waits for the next frame.
	private readonly statusListeners = new Set<() => void>()
	private status = ""
	private pendingStatus: string | null = null
	private cancelStatusFrame: (() => void) | null = null

	public constructor(options: MacroRunControllerOptions) {
		this.sandbox = options.sandbox
		this.adapter = options.adapter
		this.signature = options.signature
		this.enabled = options.enabled === true
		this.onNotice = options.onNotice
		this.listed = options.listed
	}

	// -----------------------------------------------------------------------------------------------------------
	// State, for useSyncExternalStore

	public readonly subscribe = (listener: () => void): (() => void) => {
		this.listeners.add(listener)

		return () => {
			this.listeners.delete(listener)
		}
	}

	public readonly getSnapshot = (): MacroRunState => this.state

	// The running macro's StatusBar text, for useSyncExternalStore: published at most once per frame.
	public readonly subscribeStatus = (listener: () => void): (() => void) => {
		this.statusListeners.add(listener)

		return () => {
			this.statusListeners.delete(listener)
		}
	}

	public readonly getStatus = (): string => this.status

	// The output of the last run that left no prompt, until it is dismissed, another run starts, or macros are disabled;
	// null for none. For useSyncExternalStore, with `subscribe`.
	public readonly getPrinted = (): MacroPrinted | null => this.printed

	private setPrinted(printed: MacroPrinted | null): void {
		if (this.printed === printed) {
			return
		}

		this.printed = printed
		this.emit()
	}

	public dismissPrinted(): void {
		this.setPrinted(null)
	}

	// Why nothing can start now (for the Run list), or undefined.
	public blockedReason(): PreviewKey | undefined {
		if (this.disposed || !this.enabled) {
			return "previewOfficeMacroTriggerDisabled"
		}

		switch (this.state.phase) {
			case "prompt":
				return MACRO_TRIGGER_MESSAGES.prompt
			case "running":
			case "confirm":
				return MACRO_TRIGGER_MESSAGES.busy
			case "idle":
				return this.resolving ? MACRO_TRIGGER_MESSAGES.busy : undefined
		}
	}

	// Whether the post-run prompt is unanswered: closing the document then asks whether to keep the macro's changes.
	public get awaitingAnswer(): boolean {
		return this.state.phase === "prompt"
	}

	// Read through a call: the flags may have changed while a call was awaited.
	private isDisposed(): boolean {
		return this.disposed
	}

	// Whether nothing disabled or closed the document since `generation` was read.
	private live(generation: number): boolean {
		return generation === this.generation && !this.disposed && this.enabled
	}

	private set(state: MacroRunState): void {
		this.state = state

		// The status line is the running macro's only.
		if (state.phase !== "running") {
			this.publishStatus("")
		}

		this.emit()
	}

	private emit(): void {
		for (const listener of this.listeners) {
			listener()
		}
	}

	// A StatusBar assignment: kept, and published at the next frame (one frame for any number of assignments).
	private queueStatus(text: string): void {
		this.pendingStatus = text

		if (this.cancelStatusFrame !== null) {
			return
		}

		this.cancelStatusFrame = nextFrame(() => {
			this.cancelStatusFrame = null

			const pending = this.pendingStatus

			if (pending !== null && this.state.phase === "running") {
				this.publishStatus(pending)
			}
		})
	}

	// Publishes `text` now, dropping any text waiting for a frame.
	private publishStatus(text: string): void {
		this.pendingStatus = null
		this.cancelStatusFrame?.()
		this.cancelStatusFrame = null

		if (this.status === text) {
			return
		}

		this.status = text

		for (const listener of this.statusListeners) {
			listener()
		}
	}

	private notice(notice: MacroRunNotice): void {
		try {
			this.onNotice?.(notice)
		} catch (e) {
			log.error("macroRun", "a macro notice could not be shown", e)
		}
	}

	// Keyboard focus back to the document, once what held it for a run is gone. Never while a macro runs (the overlay
	// keeps focus then).
	public readonly focusDocument = (): void => {
		if (this.disposed || this.state.phase === "running") {
			return
		}

		try {
			this.adapter.focusDocument?.()
		} catch (e) {
			log.error("macroRun", "the document could not be focused after a macro run", e)
		}
	}

	private refuse(reason: Exclude<MacroTriggerRefusal, "disabled">): MacroTriggerRefusal {
		this.notice({ kind: "refused", reason, message: MACRO_TRIGGER_MESSAGES[reason] })

		return reason
	}

	// -----------------------------------------------------------------------------------------------------------
	// Consent

	// Consent granted or revoked. Disabling removes the frame (and stops a run), and resets the first-trigger confirm.
	public setEnabled(enabled: boolean): void {
		if (this.disposed || enabled === this.enabled) {
			return
		}

		this.enabled = enabled

		if (enabled) {
			return
		}

		this.generation++
		this.confirmed = false
		this.setPrinted(null)

		if (this.state.phase === "confirm") {
			this.set(IDLE)
		}

		this.sandbox.remove("disable")
	}

	// The document closes. The host asks about an unanswered prompt first (awaitingAnswer).
	public dispose(): void {
		if (this.disposed) {
			return
		}

		this.disposed = true
		this.generation++
		this.confirmed = false
		this.sandbox.dispose()
		this.printed = null
		this.publishStatus("")
		this.listeners.clear()
		this.statusListeners.clear()
	}

	// -----------------------------------------------------------------------------------------------------------
	// Starting

	private blocked(): Exclude<MacroTriggerRefusal, "disabled"> | undefined {
		if (this.resolving || this.state.phase === "running" || this.state.phase === "confirm") {
			return "busy"
		}

		return this.state.phase === "prompt" ? "prompt" : undefined
	}

	// A click on a shape or a button's activation. `shape` is the trigger's shape as rendered now.
	public async trigger(reference: MacroTriggerReference, shape: MacroTriggerShape, caller?: string): Promise<MacroStartOutcome> {
		if (this.disposed || !this.enabled) {
			return "disabled"
		}

		const blocked = this.blocked()

		if (blocked !== undefined) {
			return this.refuse(blocked)
		}

		if (macroTriggerHidden(shape)) {
			return this.refuse("hidden")
		}

		if (this.listed !== undefined && !this.listed(reference)) {
			return this.refuse("notInFile")
		}

		const generation = this.generation

		this.resolving = true

		let procedures: readonly MacroProcedureInfo[] | null

		try {
			procedures = await this.sandbox.procedures()
		} catch (e) {
			log.error("macroRun", "the macro project could not be read", e)
			procedures = null
		} finally {
			this.resolving = false
		}

		if (!this.live(generation)) {
			return "disabled"
		}

		if (procedures === null) {
			return this.refuse("unavailable")
		}

		const procedure = resolveMacroTarget(procedures, reference)

		if (procedure === undefined) {
			return this.refuse("notInFile")
		}

		if (procedure.notRunnable !== undefined) {
			return this.refuse("notRunnable")
		}

		const target: MacroRunTarget = Object.freeze({ procedure, caller })

		if (!this.confirmed) {
			this.set(Object.freeze({ phase: "confirm", target }))

			return "confirm"
		}

		void this.start(target)

		return "started"
	}

	// The first trigger's confirm: [Run]. Later triggers in this open document run without asking.
	public confirmRun(): void {
		const state = this.state

		if (state.phase !== "confirm" || this.disposed || !this.enabled) {
			return
		}

		this.confirmed = true
		this.set(IDLE)
		void this.start(state.target, true)
	}

	// The first trigger's confirm: [Cancel]. The next trigger asks again.
	public cancelConfirm(): void {
		if (this.state.phase === "confirm") {
			this.set(IDLE)
		}
	}

	// A choice in the Run list (the list confirms event procedures itself).
	public runFromList(procedure: MacroProcedureInfo): MacroStartOutcome {
		if (this.disposed || !this.enabled) {
			return "disabled"
		}

		const blocked = this.blocked()

		if (blocked !== undefined) {
			return this.refuse(blocked)
		}

		if (procedure.notRunnable !== undefined) {
			return this.refuse("notRunnable")
		}

		void this.start(Object.freeze({ procedure, caller: undefined }))

		return "started"
	}

	// -----------------------------------------------------------------------------------------------------------
	// A run

	// Never rejects: every adapter hook is guarded, the chrome is always restored, an opened group is always closed, and
	// the run always reaches a final state (the prompt, or idle with a notice).
	private async start(target: MacroRunTarget, firstConfirm = false): Promise<void> {
		const adapter = this.adapter
		// `overflowed` is set by the adapter's overflow callback while the run goes on; `closed` once the group's end
		// is chosen, after which the callback does nothing.
		const group = { overflowed: false, closed: false }
		let run: MacroSandboxRunResult | null = null
		let bridge: MacroBridge | null = null
		let opened = false

		this.setPrinted(null)
		this.set(Object.freeze({ phase: "running", target, dialog: null, stopping: false }))

		// Autosave first: nothing of the run may be saved before the prompt is answered. Without the pause, no run.
		try {
			adapter.pauseAutosave()
		} catch (e) {
			log.error("macroRun", "autosave could not be paused; the macro is not run", e)

			// Nothing ran, so the first trigger's confirm is not used up.
			if (firstConfirm) {
				this.confirmed = false
			}

			this.set(IDLE)
			this.refuse("notStarted")

			return
		}

		// The chrome inert and the group open, or no run.
		try {
			adapter.setChromeInert(true)
			adapter.beginGroup(() => {
				if (!group.overflowed && !group.closed) {
					group.overflowed = true
					log.warn("macroRun", "a macro's changes outgrew the undo history; the run is stopped and rolled back")
					this.sandbox.stop("discard")
				}
			})
			opened = true
			bridge = new MacroBridge(this.bridgeHost())
			run = await this.sandbox.run({ procedure: target.procedure.index, init: adapter.init(target.caller), serve: bridge.serve })
		} catch (e) {
			log.error("macroRun", "a macro run could not be carried out", e)
		}

		this.closeDialog()

		try {
			adapter.setChromeInert(false)
		} catch (e) {
			log.error("macroRun", "the editor's chrome could not be restored after a macro run", e)
		}

		// Decided once, before the commit: an overflow reported during endGroup cannot turn a commit into a rollback.
		const rollback = group.overflowed
		let end: MacroGroupEnd = "unchanged"

		group.closed = true

		if (opened) {
			try {
				end = await adapter.endGroup(rollback ? "rollback" : "commit")
			} catch (e) {
				// The group's state is unknown: treat it as a change, so autosave stays paused until the user answers.
				log.error("macroRun", "a macro run's undo step could not be closed", e)
				end = "changed"
			}
		}

		const result = run?.result ?? INTERNAL_RESULT

		// Logged before the dispose check: a run cut short by closing the editor still ran untrusted code.
		void this.logRun(target.procedure, result, run, bridge)

		if (this.isDisposed()) {
			return
		}

		// Whatever the adapter reports as changed is shown, even after a rollback was asked for: only a step that is
		// actually gone lets autosave resume.
		if (end === "changed") {
			this.set(Object.freeze({ phase: "prompt", target, result, pending: false, failed: false }))

			return
		}

		if (result.output !== "" && this.enabled) {
			this.setPrinted(Object.freeze({ output: result.output, outputTruncated: result.outputTruncated }))
		}

		this.resumeAutosave()
		this.set(IDLE)
		this.notice({ kind: "finished", result, tooLarge: rollback || end === "tooLarge", refused: end === "refused" })
	}

	private resumeAutosave(): void {
		try {
			this.adapter.resumeAutosave()
		} catch (e) {
			log.error("macroRun", "autosave could not be resumed after a macro run", e)
		}
	}

	private async logRun(
		procedure: MacroProcedureInfo,
		result: MacroRunResult,
		run: MacroSandboxRunResult | null,
		bridge: MacroBridge | null
	): Promise<void> {
		const outcome = logOutcome(result)
		const usage = bridge?.usage()
		const line = {
			host: this.adapter.kind,
			entry: await procedureHash(procedure),
			outcome,
			instructions: result.instructions,
			busyMs: Math.round(result.busyMs),
			hostMs: Math.round(run?.hostMs ?? 0),
			bridgeCalls: usage?.calls ?? run?.bridge.calls ?? 0,
			ledgerPeak: result.ledgerPeak,
			refusals: refusalCounts(result),
			signature: this.signature
		}

		if (outcome === "protocol") {
			log.warn("macroRun", line)
		} else {
			log.info("macroRun", line)
		}
	}

	// The user's Stop.
	public stop(): void {
		const state = this.state

		if (state.phase !== "running" || state.stopping) {
			return
		}

		this.set(Object.freeze({ ...state, stopping: true }))
		this.sandbox.stop()
	}

	// -----------------------------------------------------------------------------------------------------------
	// The post-run prompt

	// [Keep changes]: saves; autosave resumes once the save went through. A failed save keeps the prompt (and the
	// pause), so the user can try again or undo.
	public async keep(): Promise<void> {
		await this.answerPrompt(() => this.adapter.save())
	}

	// [Undo run]: undoes the run's step; autosave resumes with nothing of the run to save.
	public async undo(): Promise<void> {
		await this.answerPrompt(() => this.adapter.undoRun())
	}

	private async answerPrompt(action: () => Promise<void>): Promise<void> {
		const state = this.state

		if (state.phase !== "prompt" || state.pending || this.disposed) {
			return
		}

		this.set(Object.freeze({ ...state, pending: true, failed: false }))

		try {
			const done = action()

			// At the press: the button pressed is disabled from here on and gone once answered. After the action began: a
			// scroll its edit asked for is already waiting then, and the host drops it.
			this.focusDocument()
			await done
		} catch (e) {
			log.error("macroRun", "the answer to a macro's post-run prompt failed", e)

			if (!this.isDisposed()) {
				this.set(Object.freeze({ ...state, pending: false, failed: true }))
			}

			return
		}

		if (this.isDisposed()) {
			return
		}

		this.resumeAutosave()
		this.set(IDLE)
	}

	// -----------------------------------------------------------------------------------------------------------
	// MsgBox, InputBox and StatusBar

	// The overlay's answer to the open dialog.
	public answerDialog(answer: MacroDialogAnswer): void {
		const dialog = this.dialog

		if (dialog === null) {
			return
		}

		if (dialog.request.op === "dialog.msgbox") {
			if (!("button" in answer) || !msgBoxButtons(dialog.request.buttons).includes(answer.button)) {
				return
			}

			this.settleDialog(dialog, { button: answer.button })

			return
		}

		if (!("value" in answer) || (answer.value !== undefined && typeof answer.value !== "string")) {
			return
		}

		this.settleDialog(dialog, { value: answer.value })
	}

	// Escape was pressed as a key over a run or closed its confirm.
	public readonly noteEscape = (): void => {
		this.escapedAt = performance.now()
	}

	// An Escape the browser took for itself (it left full screen) while the document is shown: whether it was the
	// macro's. It cancels the confirm or answers the open dialog as the key would; a run, or a message without a way to
	// cancel, goes on. Nothing more is answered where the page got the key too and it was taken there.
	public readonly escape = (): boolean => {
		if (performance.now() - this.escapedAt < MENU_ESCAPE_MS) {
			return true
		}

		const state = this.state

		if (state.phase === "confirm") {
			this.cancelConfirm()

			return true
		}

		if (state.phase !== "running") {
			return false
		}

		const answer = state.dialog === null ? undefined : macroEscapeAnswer(state.dialog.request)

		if (answer !== undefined) {
			this.answerDialog(answer)
		}

		return true
	}

	private settleDialog(dialog: OpenDialog, answer: MacroDialogAnswer): void {
		if (this.dialog !== dialog) {
			return
		}

		this.dialog = null
		dialog.settle(answer)

		const state = this.state

		if (state.phase === "running" && state.dialog?.id === dialog.id) {
			this.set(Object.freeze({ ...state, dialog: null }))
		}
	}

	// The run is over (or the call was abandoned): an open dialog closes with its cancel answer, which nobody reads.
	private closeDialog(): void {
		const dialog = this.dialog

		if (dialog !== null) {
			this.settleDialog(dialog, cancelAnswer(dialog.request))
		}
	}

	private openDialog(request: MacroDialogRequest, signal: AbortSignal): Promise<MacroDialogAnswer> {
		if (signal.aborted || this.state.phase !== "running") {
			return Promise.resolve(cancelAnswer(request))
		}

		// One call is outstanding at a time (the bridge enforces it), so at most one dialog is open.
		this.closeDialog()

		return new Promise<MacroDialogAnswer>(resolve => {
			const id = ++this.lastDialog
			const onAbort = (): void => {
				this.settleDialog(dialog, cancelAnswer(request))
			}
			const dialog: OpenDialog = {
				id,
				request,
				settle: answer => {
					signal.removeEventListener("abort", onAbort)
					resolve(answer)
				}
			}

			this.dialog = dialog
			signal.addEventListener("abort", onAbort, { once: true })

			const state = this.state

			if (state.phase === "running") {
				this.set(Object.freeze({ ...state, dialog: Object.freeze({ id, request }) }))
			}
		})
	}

	private bridgeHost(): ConstructorParameters<typeof MacroBridge>[0] {
		const ui: MacroUiBridgeHost = {
			msgbox: async (request, signal) => {
				const answer = await this.openDialog(
					Object.freeze({
						op: "dialog.msgbox",
						prompt: request.prompt,
						buttons: request.buttons,
						...(request.title === undefined ? {} : { title: request.title })
					}),
					signal
				)

				return { button: "button" in answer ? answer.button : (msgBoxEscapeResult(request.buttons) ?? VB_CANCEL) }
			},
			inputbox: async (request, signal) => {
				const answer = await this.openDialog(
					Object.freeze({
						op: "dialog.inputbox",
						prompt: request.prompt,
						...(request.title === undefined ? {} : { title: request.title }),
						...(request.default === undefined ? {} : { default: request.default }),
						...(request.type === undefined ? {} : { type: request.type })
					}),
					signal
				)

				return { value: "value" in answer ? answer.value : undefined }
			},
			status: text => {
				if (this.state.phase === "running") {
					this.queueStatus(text)
				}

				return {}
			}
		}
		const adapter = this.adapter

		switch (adapter.kind) {
			case "sheet":
				return { kind: "sheet", ui, sheet: adapter.sheet }
			case "docx":
				return { kind: "docx", ui, docx: adapter.docx }
			case "deck":
				return { kind: "deck", ui, deck: adapter.deck }
		}
	}
}

// A document's consent as the controller follows it (a MacroConsent).
export interface MacroConsentSource {
	readonly enabled: boolean
	subscribe(listener: () => void): () => void
}

// Keeps the controller enabled exactly while the consent is: every revocation (the banner's [Disable], Settings' Clear
// all, either from another tab) removes the document's frame. Returns the unsubscribe.
export function followMacroConsent(controller: Pick<MacroRunController, "setEnabled">, consent: MacroConsentSource): () => void {
	controller.setEnabled(consent.enabled)

	return consent.subscribe(() => {
		controller.setEnabled(consent.enabled)
	})
}
