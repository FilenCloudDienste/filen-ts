import type { MacroInspection } from "@filen/office/dom/macros/inspect"
import type { MacroProcedureInfo } from "@filen/office/core/macros/bridge/protocol"
import type { MacroRefusalKind } from "@filen/office/core/macros/lang/bytecode"
import type { MacroTerminationReason } from "@filen/office/core/macros/lang/errors"
import type { MacroRefusalCount, MacroRunResult } from "@filen/office/core/macros/lang/vm"
import type { MacroEventBinding, MacroLanguage, MacroModuleKind, MacroSignatureState } from "@filen/office/core/macros/types"

// The macro UI's pure parts: the banner model, the fixed labels, the run outcome
// and refusal summaries, the MsgBox button sets and the event-procedure classifier. Kept out of the component files so
// those export components only. Nothing here reads attacker text into a sentence: names are rendered separately, through
// MacroText (macroBanner.tsx).

// ---------------------------------------------------------------------------------------------------------------
// Banner

export type MacroBannerState = "disabled" | "enabledSession" | "enabledRemembered" | "unreadable" | "xlmOnly" | "scriptsOnly"

// The document's consent: off, on for this open of the document, or remembered for the file (consent.ts).
export type MacroBannerConsent = "off" | "session" | "remembered"

export const MACRO_LANGUAGE_LABELS: Readonly<Record<MacroLanguage, string>> = Object.freeze({
	vba: "VBA",
	basic: "LibreOffice Basic"
})

// None of these ever names a publisher.
export const MACRO_SIGNATURE_LABELS: Readonly<Record<MacroSignatureState, string>> = Object.freeze({
	unsigned: "unsigned",
	valid: "signed",
	weak: "signed (weak)",
	certificateProblem: "signed (certificate expired or not for code signing)",
	invalid: "signature broken",
	unverifiable: "signed (cannot check)",
	notVerified: "signed (not verified)"
})

export const MACRO_STOMPING_WARNING = "The code shown may not be what Microsoft Office would run."

export interface MacroBannerModel {
	readonly state: MacroBannerState
	// The fixed sentence the banner reads. Built from states only: no document string ever reaches it.
	readonly message: string
	// Shown with the signature state, never instead of it.
	readonly stomped: boolean
	// Whether there is something View code can list.
	readonly viewable: boolean
	// Whether the signature reads as a problem (a broken signature).
	readonly warning: boolean
}

// "VBA, signed", "LibreOffice Basic, signed (not verified)".
export function macroProjectDescriptor(language: MacroLanguage, signature: MacroSignatureState): string {
	return `${MACRO_LANGUAGE_LABELS[language]}, ${MACRO_SIGNATURE_LABELS[signature]}`
}

const XLM_ALSO = " It also has Excel 4.0 macros, which can't be run."

// The banner for a document's inspection and consent, or null when the file has no macros at all.
export function macroBannerModel(inspection: MacroInspection, consent: MacroBannerConsent): MacroBannerModel | null {
	const xlm = inspection.xlm

	if (inspection.kind === "none") {
		if (xlm.kind === "found") {
			return {
				state: "xlmOnly",
				message: "This file contains Excel 4.0 macros, which can't be run.",
				stomped: false,
				viewable: true,
				warning: false
			}
		}

		if (xlm.kind === "unreadable") {
			return {
				state: "unreadable",
				message: "This file contains macros (unreadable).",
				stomped: false,
				viewable: false,
				warning: true
			}
		}

		return null
	}

	if (inspection.kind === "unreadable") {
		return {
			state: "unreadable",
			message: "This file contains macros (unreadable).",
			stomped: false,
			viewable: xlm.kind === "found",
			warning: true
		}
	}

	const { project, signature, stomped } = inspection
	const warning = signature.state === "invalid"

	if (!project.readable) {
		return {
			state: "unreadable",
			message: "This file contains macros (unreadable).",
			stomped,
			viewable: xlm.kind === "found",
			warning: true
		}
	}

	const descriptor = macroProjectDescriptor(project.language, signature.state)
	const also = xlm.kind === "found" ? XLM_ALSO : ""
	const runnable = project.modules.some(module => module.source !== undefined)

	if (!runnable) {
		if (project.scripts.length > 0) {
			return {
				state: "scriptsOnly",
				message: `This file contains scripts (Python, JavaScript or BeanShell), which can't be run.${also}`,
				stomped,
				viewable: true,
				warning
			}
		}

		if (xlm.kind === "found") {
			return {
				state: "xlmOnly",
				message: "This file contains Excel 4.0 macros, which can't be run.",
				stomped,
				viewable: true,
				warning
			}
		}

		// Only protected or linked libraries, or dialogs: there is nothing to show or run.
		return {
			state: "unreadable",
			message: `This file contains macros (${descriptor}, unreadable).`,
			stomped,
			viewable: true,
			warning: true
		}
	}

	if (consent === "off") {
		return {
			state: "disabled",
			message: `This file contains macros (${descriptor}). Disabled.${also}`,
			stomped,
			viewable: true,
			warning
		}
	}

	return {
		state: consent === "remembered" ? "enabledRemembered" : "enabledSession",
		message:
			consent === "remembered"
				? `Macros enabled for this file (${descriptor}).${also}`
				: `Macros enabled for this file until it is closed (${descriptor}).${also}`,
		stomped,
		viewable: true,
		warning
	}
}

// ---------------------------------------------------------------------------------------------------------------
// Run outcome

// What a refused kind is, singular and plural, for "Blocked: 3 attempts to use files, 1 outside object".
const REFUSAL_PHRASES: Readonly<Record<MacroRefusalKind, readonly [one: string, many: string]>> = Object.freeze({
	declare: ["Windows API call", "Windows API calls"],
	os: ["attempt to run a program or use the system", "attempts to run programs or use the system"],
	files: ["attempt to use files", "attempts to use files"],
	registry: ["attempt to use the registry", "attempts to use the registry"],
	com: ["outside object (such as a network or file object)", "outside objects (such as network or file objects)"],
	documents: ["attempt to open another document", "attempts to open other documents"],
	links: ["link or network attempt", "link or network attempts"],
	lifecycle: ["attempt to save, print or close", "attempts to save, print or close"],
	selfModification: ["attempt to change its own code", "attempts to change its own code"],
	forms: ["form or control", "forms or controls"]
})

// What a refused kind is, as a heading for the consent dialog's list of what the code tries to do.
export const MACRO_REFUSAL_LABELS: Readonly<Record<MacroRefusalKind, string>> = Object.freeze({
	declare: "Windows API calls (Declare)",
	os: "Running programs or using the system",
	files: "Files on your device",
	registry: "The Windows registry",
	com: "Outside objects (network, files, other programs)",
	documents: "Other documents",
	links: "Links and network addresses",
	lifecycle: "Saving, printing or closing",
	selfModification: "Changing its own code",
	forms: "Forms and controls"
})

// "Blocked: 3 attempts to use files, 1 outside object", or null when nothing was refused. Counts are summed per kind,
// in the order kinds are first refused; no name (attacker text) is part of it.
export function macroRefusalSummary(refusals: readonly MacroRefusalCount[]): string | null {
	const totals = new Map<MacroRefusalKind, number>()

	for (const refusal of refusals) {
		if (Number.isSafeInteger(refusal.count) && refusal.count > 0) {
			totals.set(refusal.kind, (totals.get(refusal.kind) ?? 0) + refusal.count)
		}
	}

	if (totals.size === 0) {
		return null
	}

	const parts: string[] = []

	for (const [kind, count] of totals) {
		const [one, many] = REFUSAL_PHRASES[kind]

		parts.push(`${String(count)} ${count === 1 ? one : many}`)
	}

	return `Blocked: ${parts.join(", ")}`
}

const TERMINATION_TEXT: Readonly<Record<MacroTerminationReason, string>> = Object.freeze({
	instructions: "This macro was stopped: it ran too long.",
	busy: "This macro was stopped: it ran too long.",
	hostTime: "This macro was stopped: it ran too long.",
	watchdog: "This macro was stopped: it stopped responding.",
	memory: "This macro was stopped: it used too much memory.",
	hostBudget: "This macro was stopped: it asked the document for too much.",
	dialogs: "This macro was stopped: it showed too many messages.",
	protocol: "This macro was stopped: it broke the sandbox's rules.",
	stop: "You stopped the macro.",
	stopStatement: "The macro stopped at a Stop statement.",
	compileError: "The macro could not run: its module has an error.",
	internal: "This macro was stopped by an internal error."
})

// The fixed sentence of a run's outcome. An error's own text (attacker text) is rendered separately (MacroRunOutcome).
export function macroRunOutcomeText(result: Pick<MacroRunResult, "outcome" | "error" | "termination">): string {
	switch (result.outcome) {
		case "done":
		case "end":
			return "The macro finished."
		case "error":
			return result.error === undefined
				? "The macro stopped with an error."
				: `The macro stopped with error ${String(result.error.number)}.`
		case "terminated":
			return result.termination === undefined ? "This macro was stopped." : TERMINATION_TEXT[result.termination]
	}
}

// ---------------------------------------------------------------------------------------------------------------
// MsgBox

export const MACRO_DIALOG_CAPTION = "Message from a macro in this file. Filen never asks for your password here."

// VBA's MsgBox results.
const VB_OK = 1
const VB_CANCEL = 2
const VB_ABORT = 3
const VB_RETRY = 4
const VB_IGNORE = 5
const VB_YES = 6
const VB_NO = 7

export const MSGBOX_BUTTON_LABELS: Readonly<Record<number, string>> = Object.freeze({
	[VB_OK]: "OK",
	[VB_CANCEL]: "Cancel",
	[VB_ABORT]: "Abort",
	[VB_RETRY]: "Retry",
	[VB_IGNORE]: "Ignore",
	[VB_YES]: "Yes",
	[VB_NO]: "No"
})

// vbOKOnly … vbRetryCancel, by the low three bits of Buttons.
const BUTTON_SETS: readonly (readonly number[])[] = Object.freeze([
	[VB_OK],
	[VB_OK, VB_CANCEL],
	[VB_ABORT, VB_RETRY, VB_IGNORE],
	[VB_YES, VB_NO, VB_CANCEL],
	[VB_YES, VB_NO],
	[VB_RETRY, VB_CANCEL]
])

// The buttons of a MsgBox, in order. An unknown set (the sandbox already refuses one) falls back to OK.
export function msgBoxButtons(buttons: number): readonly number[] {
	return BUTTON_SETS[buttons & 0x7] ?? BUTTON_SETS[0] ?? [VB_OK]
}

// What Escape answers: Cancel where there is one, OK for vbOKOnly, nothing otherwise (as in Office).
export function msgBoxEscapeResult(buttons: number): number | undefined {
	const set = msgBoxButtons(buttons)

	if (set.includes(VB_CANCEL)) {
		return VB_CANCEL
	}

	return set.length === 1 ? VB_OK : undefined
}

// ---------------------------------------------------------------------------------------------------------------
// Debug.Print output

// The last `max` lines of `text` (CR, LF or CRLF breaks; one trailing break ends the last line), read from the end so a
// long buffer is not split whole on every update, and whether earlier lines exist.
export function macroOutputTail(text: string, max: number): { readonly lines: string[]; readonly more: boolean } {
	let end = text.length

	if (end > 0 && text.charCodeAt(end - 1) === 0x0a) {
		end--
	}

	if (end > 0 && text.charCodeAt(end - 1) === 0x0d) {
		end--
	}

	const lines: string[] = []
	let i = end

	while (lines.length < max) {
		let j = i - 1

		while (j >= 0 && text.charCodeAt(j) !== 0x0a && text.charCodeAt(j) !== 0x0d) {
			j--
		}

		lines.push(text.slice(j + 1, i))

		if (j < 0) {
			return { lines: lines.reverse(), more: false }
		}

		i = text.charCodeAt(j) === 0x0a && j > 0 && text.charCodeAt(j - 1) === 0x0d ? j - 1 : j
	}

	return { lines: lines.reverse(), more: true }
}

// ---------------------------------------------------------------------------------------------------------------
// Run Macro list

// Names Office runs on its own from a standard module (Excel's Auto_ macros, Word's auto macros).
const AUTO_NAMES: ReadonlySet<string> = new Set([
	"auto_open",
	"auto_close",
	"auto_activate",
	"auto_deactivate",
	"autoopen",
	"autoclose",
	"autoexec",
	"autonew",
	"autoexit"
])

// Word's auto macros by module name: the `Main` procedure of a module so named runs on its own.
const WORD_AUTO_MODULES: ReadonlySet<string> = new Set(["autoexec", "autoopen", "autonew", "autoclose", "autoexit"])

// Objects whose events Office binds by an `Object_Event` name in any module kind.
const EVENT_OBJECTS: ReadonlySet<string> = new Set(["workbook", "worksheet", "chart", "document", "presentation", "app", "application"])

function eventKey(module: string, procedure: string): string {
	return `${module.toLowerCase()}\u0000${procedure.toLowerCase()}`
}

// The procedures ODF event bindings name, as a set for isMacroEventProcedure: built once per list, so classifying
// every procedure is one lookup each instead of a scan of every binding.
export function macroEventKeys(events: readonly MacroEventBinding[]): ReadonlySet<string> {
	const keys = new Set<string>()

	for (const binding of events) {
		keys.add(eventKey(binding.module, binding.procedure))
	}

	return keys
}

// Whether a procedure is an event procedure: Office (or LibreOffice, through a document event binding) could run it
// on its own. Errs towards yes, which only adds a confirm.
export function isMacroEventProcedure(
	procedure: Pick<MacroProcedureInfo, "module" | "name">,
	kind: MacroModuleKind | undefined,
	eventKeys?: ReadonlySet<string>
): boolean {
	const name = procedure.name.toLowerCase()

	if (AUTO_NAMES.has(name)) {
		return true
	}

	if (name === "main" && WORD_AUTO_MODULES.has(procedure.module.toLowerCase())) {
		return true
	}

	const underscore = name.indexOf("_")

	if (underscore > 0 && underscore < name.length - 1) {
		// Document, class and form modules: `Object_Event` is how VBA names every event handler (CommandButton1_Click).
		if (kind !== "standard" || EVENT_OBJECTS.has(name.slice(0, underscore))) {
			return true
		}
	}

	return eventKeys?.has(eventKey(procedure.module, procedure.name)) === true
}
