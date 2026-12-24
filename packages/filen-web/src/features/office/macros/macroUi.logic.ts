import type { TFunction } from "i18next"
import type { MacroInspection } from "@filen/office/dom/macros/inspect"
import type { MacroProcedureInfo } from "@filen/office/core/macros/bridge/protocol"
import type { MacroRefusalKind } from "@filen/office/core/macros/lang/bytecode"
import type { MacroTerminationReason } from "@filen/office/core/macros/lang/errors"
import type { MacroRefusalCount, MacroRunResult } from "@filen/office/core/macros/lang/vm"
import type { MacroEventBinding, MacroLanguage, MacroModuleKind, MacroSignatureState } from "@filen/office/core/macros/types"
import type { MacroDialogAnswer, MacroDialogRequest } from "@/features/office/macros/macroRunOverlay"
import type { PreviewKey } from "@/lib/i18n"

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
export const MACRO_SIGNATURE_LABELS: Readonly<Record<MacroSignatureState, PreviewKey>> = Object.freeze({
	unsigned: "previewOfficeMacroSignatureUnsigned",
	valid: "previewOfficeMacroSignatureValid",
	weak: "previewOfficeMacroSignatureWeak",
	certificateProblem: "previewOfficeMacroSignatureCertificateProblem",
	invalid: "previewOfficeMacroSignatureInvalid",
	unverifiable: "previewOfficeMacroSignatureUnverifiable",
	notVerified: "previewOfficeMacroSignatureNotVerified"
})

export const MACRO_STOMPING_WARNING: PreviewKey = "previewOfficeMacroStompingWarning"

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
export function macroProjectDescriptor(t: TFunction<"preview">, language: MacroLanguage, signature: MacroSignatureState): string {
	return t("previewOfficeMacroDescriptor", { language: MACRO_LANGUAGE_LABELS[language], signature: t(MACRO_SIGNATURE_LABELS[signature]) })
}

// The banner for a document's inspection and consent, or null when the file has no macros at all.
export function macroBannerModel(
	t: TFunction<"preview">,
	inspection: MacroInspection,
	consent: MacroBannerConsent
): MacroBannerModel | null {
	const xlm = inspection.xlm

	if (inspection.kind === "none") {
		if (xlm.kind === "found") {
			return {
				state: "xlmOnly",
				message: t("previewOfficeMacroBannerXlmOnly"),
				stomped: false,
				viewable: true,
				warning: false
			}
		}

		if (xlm.kind === "unreadable") {
			return {
				state: "unreadable",
				message: t("previewOfficeMacroBannerUnreadable"),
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
			message: t("previewOfficeMacroBannerUnreadable"),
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
			message: t("previewOfficeMacroBannerUnreadable"),
			stomped,
			viewable: xlm.kind === "found",
			warning: true
		}
	}

	const descriptor = macroProjectDescriptor(t, project.language, signature.state)
	// The Excel 4.0 sentence, added after the banner's own.
	const also = (sentence: string): string => (xlm.kind === "found" ? `${sentence} ${t("previewOfficeMacroBannerXlmAlso")}` : sentence)
	const runnable = project.modules.some(module => module.source !== undefined)

	if (!runnable) {
		if (project.scripts.length > 0) {
			return {
				state: "scriptsOnly",
				message: also(t("previewOfficeMacroBannerScriptsOnly")),
				stomped,
				viewable: true,
				warning
			}
		}

		if (xlm.kind === "found") {
			return {
				state: "xlmOnly",
				message: t("previewOfficeMacroBannerXlmOnly"),
				stomped,
				viewable: true,
				warning
			}
		}

		// Only protected or linked libraries, or dialogs: there is nothing to show or run.
		return {
			state: "unreadable",
			message: t("previewOfficeMacroBannerUnreadableProject", { descriptor }),
			stomped,
			viewable: true,
			warning: true
		}
	}

	if (consent === "off") {
		return {
			state: "disabled",
			message: also(t("previewOfficeMacroBannerDisabled", { descriptor })),
			stomped,
			viewable: true,
			warning
		}
	}

	return {
		state: consent === "remembered" ? "enabledRemembered" : "enabledSession",
		message: also(
			consent === "remembered"
				? t("previewOfficeMacroBannerEnabledRemembered", { descriptor })
				: t("previewOfficeMacroBannerEnabledSession", { descriptor })
		),
		stomped,
		viewable: true,
		warning
	}
}

// ---------------------------------------------------------------------------------------------------------------
// Run outcome

// What a refused kind is, counted, for "Blocked: 3 attempts to use files, 1 outside object" (plural keys).
const REFUSAL_PHRASES = Object.freeze({
	declare: "previewOfficeMacroBlockedDeclare",
	os: "previewOfficeMacroBlockedOs",
	files: "previewOfficeMacroBlockedFiles",
	registry: "previewOfficeMacroBlockedRegistry",
	com: "previewOfficeMacroBlockedCom",
	documents: "previewOfficeMacroBlockedDocuments",
	links: "previewOfficeMacroBlockedLinks",
	lifecycle: "previewOfficeMacroBlockedLifecycle",
	selfModification: "previewOfficeMacroBlockedSelfModification",
	forms: "previewOfficeMacroBlockedForms"
} as const satisfies Record<MacroRefusalKind, string>)

// What a refused kind is, as a heading for the consent dialog's list of what the code tries to do.
export const MACRO_REFUSAL_LABELS: Readonly<Record<MacroRefusalKind, PreviewKey>> = Object.freeze({
	declare: "previewOfficeMacroRefusalDeclare",
	os: "previewOfficeMacroRefusalOs",
	files: "previewOfficeMacroRefusalFiles",
	registry: "previewOfficeMacroRefusalRegistry",
	com: "previewOfficeMacroRefusalCom",
	documents: "previewOfficeMacroRefusalDocuments",
	links: "previewOfficeMacroRefusalLinks",
	lifecycle: "previewOfficeMacroRefusalLifecycle",
	selfModification: "previewOfficeMacroRefusalSelfModification",
	forms: "previewOfficeMacroRefusalForms"
})

// "Blocked: 3 attempts to use files, 1 outside object", or null when nothing was refused. Counts are summed per kind,
// in the order kinds are first refused; no name (attacker text) is part of it.
export function macroRefusalSummary(t: TFunction<"preview">, refusals: readonly MacroRefusalCount[]): string | null {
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
		parts.push(t(REFUSAL_PHRASES[kind], { count }))
	}

	return t("previewOfficeMacroBlocked", { list: parts.join(", ") })
}

const TERMINATION_TEXT: Readonly<Record<MacroTerminationReason, PreviewKey>> = Object.freeze({
	instructions: "previewOfficeMacroOutcomeTooLong",
	busy: "previewOfficeMacroOutcomeTooLong",
	hostTime: "previewOfficeMacroOutcomeTooLong",
	watchdog: "previewOfficeMacroOutcomeNotResponding",
	memory: "previewOfficeMacroOutcomeMemory",
	hostBudget: "previewOfficeMacroOutcomeHostBudget",
	dialogs: "previewOfficeMacroOutcomeDialogs",
	protocol: "previewOfficeMacroOutcomeProtocol",
	stop: "previewOfficeMacroOutcomeUserStop",
	stopStatement: "previewOfficeMacroOutcomeStopStatement",
	compileError: "previewOfficeMacroOutcomeCompileError",
	internal: "previewOfficeMacroOutcomeInternal"
})

// The fixed sentence of a run's outcome. An error's own text (attacker text) is rendered separately (MacroRunOutcome).
export function macroRunOutcomeText(t: TFunction<"preview">, result: Pick<MacroRunResult, "outcome" | "error" | "termination">): string {
	switch (result.outcome) {
		case "done":
		case "end":
			return t("previewOfficeMacroOutcomeFinished")
		case "error":
			return result.error === undefined
				? t("previewOfficeMacroOutcomeError")
				: t("previewOfficeMacroOutcomeErrorNumber", { number: result.error.number })
		case "terminated":
			return t(result.termination === undefined ? "previewOfficeMacroOutcomeStopped" : TERMINATION_TEXT[result.termination])
	}
}

// ---------------------------------------------------------------------------------------------------------------
// MsgBox

export const MACRO_DIALOG_CAPTION: PreviewKey = "previewOfficeMacroDialogCaption"

// VBA's MsgBox results.
const VB_OK = 1
const VB_CANCEL = 2
const VB_ABORT = 3
const VB_RETRY = 4
const VB_IGNORE = 5
const VB_YES = 6
const VB_NO = 7

export const MSGBOX_BUTTON_LABELS: Readonly<Record<number, PreviewKey>> = Object.freeze({
	[VB_OK]: "previewOfficeMacroButtonOk",
	[VB_CANCEL]: "previewOfficeMacroButtonCancel",
	[VB_ABORT]: "previewOfficeMacroButtonAbort",
	[VB_RETRY]: "previewOfficeMacroButtonRetry",
	[VB_IGNORE]: "previewOfficeMacroButtonIgnore",
	[VB_YES]: "previewOfficeMacroButtonYes",
	[VB_NO]: "previewOfficeMacroButtonNo"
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

// What Escape answers a macro's dialog: an InputBox is cancelled; undefined for a MsgBox that Escape does not close.
export function macroEscapeAnswer(request: MacroDialogRequest): MacroDialogAnswer | undefined {
	if (request.op === "dialog.inputbox") {
		return { value: undefined }
	}

	const button = msgBoxEscapeResult(request.buttons)

	return button === undefined ? undefined : { button }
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
// every procedure is one lookup each instead of a scan of every binding. A trigger binding (a shape's click, a
// button's action) runs only when the user presses it, so it does not make its procedure an event procedure; any
// other binding of the same procedure still does.
export function macroEventKeys(events: readonly MacroEventBinding[]): ReadonlySet<string> {
	const keys = new Set<string>()

	for (const binding of events) {
		if (binding.trigger) {
			continue
		}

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
