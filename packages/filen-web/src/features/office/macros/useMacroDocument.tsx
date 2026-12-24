import { useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react"
import { useTranslation } from "react-i18next"
import { toast } from "sonner"
import { MACRO_ENGINE_SCRIPT, MACRO_FRAME_SCRIPT } from "virtual:macro-frame"
import { isAbortError } from "@filen/shared"
import { basicTriggerListed } from "@filen/office/core/macros/basic/odf"
import { macroHostLanguageFits, type MacroProcedureInfo, type MacroProjectHost } from "@filen/office/core/macros/bridge/protocol"
import type { MacroFinding } from "@filen/office/core/macros/lang/bytecode"
import type { MacroEventBinding, MacroLanguage, MacroModule } from "@filen/office/core/macros/types"
import type { MacroInspection } from "@filen/office/dom/macros/inspect"
import { openMacroConsent, type MacroConsent } from "@/features/office/macros/consent"
import { findMacroRefusals, macroModuleInputs } from "@/features/office/macros/findings"
import { inspectMacrosInWorker, type MacroInspectInput } from "@/features/office/macros/inspect"
import { MacroBanner } from "@/features/office/macros/macroBanner"
import { MacroCodeViewer } from "@/features/office/macros/macroCodeViewer"
import { MacroConsentDialog } from "@/features/office/macros/macroConsentDialog"
import { MacroRunningOverlay } from "@/features/office/macros/macroRunOverlay"
import { MacroOutputPanel, MacroRunOutcome, MacroRunPrompt } from "@/features/office/macros/macroRunPrompt"
import { macroBannerModel, macroRefusalSummary, type MacroBannerConsent } from "@/features/office/macros/macroUi.logic"
import {
	followMacroConsent,
	MACRO_REFUSED_MESSAGE,
	MACRO_TOO_LARGE_MESSAGE,
	MACRO_TRIGGER_MESSAGES,
	MacroRunController,
	type MacroHostAdapter,
	type MacroRunNotice,
	type MacroRunState,
	type MacroStartOutcome,
	type MacroTriggerReference,
	type MacroTriggerShape
} from "@/features/office/macros/runController"
import { RunMacroDialog } from "@/features/office/macros/runMacroDialog"
import { MacroSandboxHost } from "@/features/office/macros/sandboxHost"
import { TriggerConfirmDialog } from "@/features/office/macros/triggerConfirmDialog"
import { i18n, type PreviewKey } from "@/lib/i18n"
import { log } from "@/lib/log"
import { RESULT_TOAST_WITH_PROBLEMS_MS } from "@/lib/toastDurations"
import { useLatestRef } from "@/lib/useLatestRef"

// A document's macros, for the editor hosting it: the inspection of its project (in the throwaway inspection worker),
// the consent to enable them, the sandbox and run controller once a run is possible, and the macro UI: the banner, View
// code, the consent dialog, the Run list, the first trigger's confirm, the run overlay and the post-run prompt. Nothing
// runs on open, on consent or on any event but an explicit start (the Run list, or a click trigger the host hands to
// `trigger`). The document's sandbox frame lives as long as the document is open and its macros enabled.

// How the host reads its document for an inspection: its bytes, or a range port over the file. `release` is called
// once the inspection is over (it ends what serves the port).
export interface MacroDocumentRead {
	readonly input: MacroInspectInput
	// The input's bytes are the host's own copy: their buffer is handed to the inspection instead of copied.
	readonly transfer?: boolean
	readonly release?: () => void
}

export interface MacroDocumentOptions {
	// The object model the project runs with (Excel's, Word's or PowerPoint's).
	readonly projectHost: MacroProjectHost
	readonly fileName: string
	// The file's uuid now: a save gives the file a new one, and consent moves to it only when the saved project's digest
	// matches.
	readonly fileUuid: string | null
	// Reads the document as it is stored now; null when it cannot be read.
	readonly read: () => Promise<MacroDocumentRead | null>
	// The host's side of a run, one object for the document's life; undefined where macros are shown but never run (a
	// read-only view).
	readonly adapter: MacroHostAdapter | undefined
}

export interface MacroDocument {
	// The document has macros (or a project that may be one).
	readonly present: boolean
	// The VBA project's name (PROJECT Name=), for a trigger that names "Project.Module.Proc"; undefined when there is
	// no readable project.
	readonly projectName: string | undefined
	// Macros are enabled for this document, and the host can run them.
	readonly enabled: boolean
	readonly state: MacroRunState
	// A click on a shape or a button's activation that names a macro. "disabled": macros are not enabled, so the click is
	// an ordinary one.
	trigger(reference: MacroTriggerReference, shape: MacroTriggerShape, caller?: string): Promise<MacroStartOutcome>
	// A trigger that names no procedure of this file (a macro of another file or project).
	notInFile(): void
	// An Escape that left full screen instead of reaching the page: true when it was a run's or its confirm's, and closed
	// what the key would have.
	readonly escape: () => boolean
	readonly banner: ReactNode
	// The dialogs (they portal to the page).
	readonly dialogs: ReactNode
	// The run overlay while a macro runs (it covers its siblings), the post-run prompt, and what a run without a prompt
	// printed. `keepFocus`: reading that never takes focus from the document (a slide show).
	layer(options?: { readonly overlay?: string; readonly prompt?: string; readonly keepFocus?: boolean }): ReactNode
}

interface Opened {
	readonly inspection: MacroInspection
	readonly consent: MacroConsent
	readonly controller: MacroRunController | undefined
	readonly sandbox: MacroSandboxHost | undefined
	readonly language: MacroLanguage
	readonly modules: readonly MacroModule[]
	// The project's document event bindings: the run list marks the procedures they name as event procedures.
	readonly events: readonly MacroEventBinding[]
}

const IDLE: MacroRunState = Object.freeze({ phase: "idle" })
const NO_MODULES: readonly MacroModule[] = Object.freeze([])
const NO_EVENTS: readonly MacroEventBinding[] = Object.freeze([])

const noSubscribe = (): (() => void) => () => undefined
const nothingPrinted = (): null => null

export const MACRO_REREAD_FAILED_MESSAGE: PreviewKey = "previewOfficeMacroRereadFailed"

function blockedProp(reason: PreviewKey | undefined): { readonly blockedReason?: PreviewKey } {
	return reason === undefined ? {} : { blockedReason: reason }
}

// In the language shown when the notice comes, not the one the document opened in.
function notice(notice: MacroRunNotice): void {
	const t = i18n.getFixedT(null, "preview")

	if (notice.kind === "refused") {
		toast.error(t(notice.message))

		return
	}

	// Whatever the run's own outcome: nothing it did is in the document.
	if (notice.refused) {
		toast.error(t(MACRO_REFUSED_MESSAGE))

		return
	}

	if (notice.tooLarge) {
		toast(t(MACRO_TOO_LARGE_MESSAGE))

		return
	}

	const blocked = macroRefusalSummary(t, notice.result.refusals)

	toast(<MacroRunOutcome result={notice.result} />, {
		...(blocked !== null && { description: blocked }),
		...((blocked !== null || notice.result.outcome === "error") && { duration: RESULT_TOAST_WITH_PROBLEMS_MS })
	})
}

// Null when the document cannot be read. Rejects with an AbortError only when `signal` aborts or the session signs out.
async function inspect(read: () => Promise<MacroDocumentRead | null>, signal: AbortSignal): Promise<MacroInspection | null> {
	const document = await read().catch((e: unknown) => {
		if (!signal.aborted) {
			log.warn("macros", "the document could not be read for its macros", e)
		}

		return null
	})

	if (document === null) {
		return null
	}

	try {
		return await inspectMacrosInWorker(document.input, { signal, ...(document.transfer === true && { transfer: true }) })
	} finally {
		document.release?.()
	}
}

// Which trigger references a project lets resolve. A LibreOffice Basic project's: only a Lib.Module.Proc its
// inspection listed as a trigger (a click on a shape or a button's action, bound to a readable library of the document);
// a VBA project's: any without a library.
export function listedTriggers(
	language: MacroLanguage,
	events: readonly MacroEventBinding[]
): (reference: MacroTriggerReference) => boolean {
	if (language !== "basic") {
		return reference => reference.library === undefined
	}

	return ({ library, module, procedure }) =>
		library !== undefined && module !== undefined && basicTriggerListed(events, { library, module, procedure })
}

function digestOf(inspection: MacroInspection | null | undefined): string | null {
	return inspection?.kind === "project" ? inspection.projectDigest : null
}

// Whether a file known to hold a project could not be read again (a failed or timed out read, a broken worker): that
// says nothing about the project it holds now.
function rereadFailed(fresh: MacroInspection | null): fresh is null | Extract<MacroInspection, { kind: "unreadable" }> {
	return fresh === null || fresh.kind === "unreadable"
}

// Reads the project of a saved file and moves the consent to its uuid, or turns it off: another project, none, or one
// that could not be read. Undefined when `signal` aborted (nothing moves then).
async function followSave(
	consent: MacroConsent,
	fileUuid: string | null,
	read: () => Promise<MacroDocumentRead | null>,
	signal: AbortSignal
): Promise<MacroInspection | null | undefined> {
	// Read after each await: a newer save or a closed editor may have ended this one meanwhile.
	const stopped = (): boolean => signal.aborted
	let fresh: MacroInspection | null = null

	consent.saving(fileUuid)

	try {
		fresh = await inspect(read, signal)
	} catch (e) {
		if (stopped()) {
			return undefined
		}

		if (isAbortError(e)) {
			// Signed out: no kv row is touched once the wipe ran.
			consent.abandonSave()
			consent.revokeInMemory()

			return null
		}

		log.warn("macros", "the saved file's macros could not be inspected", e)
	}

	if (stopped()) {
		return undefined
	}

	await consent.saved(fileUuid, digestOf(fresh))

	return stopped() ? undefined : fresh
}

// Runs `action` once the controller has no run and no prompt open: at once, or when it gets there. Returns what calls a
// waiting one off, as disposing the controller does.
function whenIdle(controller: MacroRunController | undefined, action: () => void): () => void {
	if (controller === undefined || controller.getSnapshot().phase === "idle") {
		action()

		return () => undefined
	}

	const unsubscribe = controller.subscribe(() => {
		if (controller.getSnapshot().phase === "idle") {
			unsubscribe()
			action()
		}
	})

	return unsubscribe
}

// The consent, sandbox and controller of an inspected project. The sandbox frame is made at the first run.
function open(inspection: MacroInspection, options: MacroDocumentOptions): Opened | undefined {
	if (inspection.kind !== "project") {
		return undefined
	}

	const project = inspection.project
	const consent = openMacroConsent(options.fileUuid, inspection.projectDigest)
	const adapter = options.adapter
	let controller: MacroRunController | undefined
	let sandbox: MacroSandboxHost | undefined

	if (project.readable && adapter !== undefined && macroHostLanguageFits(options.projectHost, project.language)) {
		try {
			sandbox = new MacroSandboxHost({
				project: { host: options.projectHost, language: project.language, modules: macroModuleInputs(project.modules) },
				assets: { frame: MACRO_FRAME_SCRIPT, engine: MACRO_ENGINE_SCRIPT }
			})

			controller = new MacroRunController({
				sandbox,
				adapter,
				signature: inspection.signature.state,
				onNotice: notice,
				listed: listedTriggers(project.language, project.events)
			})
		} catch (e) {
			log.warn("macros", "the macro sandbox could not be set up", e)
		}
	}

	return {
		inspection,
		consent,
		controller,
		sandbox,
		language: project.language,
		modules: project.readable ? project.modules : NO_MODULES,
		events: project.readable ? project.events : NO_EVENTS
	}
}

export function useMacroDocument(options: MacroDocumentOptions): MacroDocument {
	const { t } = useTranslation("preview")
	const latest = useLatestRef(options)
	const [inspection, setInspection] = useState<MacroInspection | undefined>(undefined)
	const [opened, setOpened] = useState<Opened | undefined>(undefined)
	const [viewing, setViewing] = useState(false)
	const [consenting, setConsenting] = useState(false)
	const [enabling, setEnabling] = useState(false)
	// An Enable is reading a saved file's project again: the banner's Enable waits for it.
	const [rereading, setRereading] = useState(false)
	const [findings, setFindings] = useState<readonly MacroFinding[] | null | undefined>(undefined)
	// The project the findings are of, and the one last asked about: a late result for another is dropped.
	const [checked, setChecked] = useState<Opened | undefined>(undefined)
	const checking = useRef<Opened | undefined>(undefined)
	const [listing, setListing] = useState(false)
	const [procedures, setProcedures] = useState<readonly MacroProcedureInfo[] | undefined>(undefined)
	// The file's uuid the consent is bound to, and whether a save moved the file since its project was last read.
	const boundUuid = useRef(options.fileUuid)
	const stale = useRef(false)
	// Ends the last save's own read of the project, once a newer read has answered.
	const savedRead = useRef<AbortController | null>(null)
	// Calls off another project's takeover that waits for the current one's run or prompt.
	const cancelTakeover = useRef<(() => void) | null>(null)
	// Aborted when the host unmounts: an Enable's inspection then stops, and nothing is opened for a gone editor.
	const mounted = useRef<AbortController | null>(null)

	useEffect(() => {
		const abort = new AbortController()

		mounted.current = abort

		return () => {
			abort.abort()
			mounted.current = null
		}
	}, [])

	// The inspection, once per open document (and again after a save changed the project, below).
	useEffect(() => {
		const abort = new AbortController()

		inspect(() => latest.current.read(), abort.signal).then(
			result => {
				if (abort.signal.aborted || result === null) {
					return
				}

				setInspection(result)
				// Bound to the file as it was opened: a save that landed meanwhile is followed below.
				setOpened(open(result, { ...latest.current, fileUuid: boundUuid.current }))
			},
			(e: unknown) => {
				if (!abort.signal.aborted) {
					log.warn("macros", "the document's macros could not be inspected", e)
				}
			}
		)

		return () => {
			abort.abort()
		}
	}, [latest])

	// The consent and controller live while their project is the document's.
	useEffect(() => {
		if (opened === undefined) {
			return undefined
		}

		const unfollow = opened.controller === undefined ? undefined : followMacroConsent(opened.controller, opened.consent)

		void opened.consent.load().catch((e: unknown) => {
			log.warn("macros", "a remembered macro consent could not be read", e)
		})

		return () => {
			unfollow?.()
			opened.controller?.dispose()
			opened.consent.dispose()
		}
	}, [opened])

	// A save gave the file a new uuid. Enabled macros stay enabled only when the saved file still carries the same
	// project; otherwise the project is read again before macros are next enabled. A consent that turns on only after the
	// save (its dialog was open, or its remembered row still loading) follows it then. When the host unmounts first, the
	// inspection goes on only to move a remembered consent to the saved file.
	useEffect(() => {
		const uuid = options.fileUuid
		const life = mounted.current

		if (boundUuid.current === uuid || opened === undefined || life === null) {
			return undefined
		}

		boundUuid.current = uuid
		stale.current = true

		const consent = opened.consent
		const abort = new AbortController()
		let following = false

		const follow = (): void => {
			following = true
			savedRead.current = abort

			followSave(consent, uuid, () => latest.current.read(), abort.signal).then(
				fresh => {
					if (fresh === undefined || life.signal.aborted || rereadFailed(fresh)) {
						return
					}

					if (digestOf(fresh) === digestOf(opened.inspection)) {
						stale.current = false

						return
					}

					// Another project (or none) in the saved file: it is shown and asked about anew.
					cancelTakeover.current?.()
					cancelTakeover.current = whenIdle(opened.controller, () => {
						stale.current = latest.current.fileUuid !== uuid
						setInspection(fresh)
						setOpened(open(fresh, latest.current))
					})
				},
				(e: unknown) => {
					log.warn("macros", "a macro consent could not follow the saved file", e)
				}
			)
		}

		let unsubscribe: (() => void) | undefined

		if (consent.enabled) {
			follow()
		} else {
			unsubscribe = consent.subscribe(() => {
				if (!consent.enabled) {
					return
				}

				unsubscribe?.()

				// An Enable that read the saved project itself has nothing left to follow.
				if (stale.current) {
					follow()
				}
			})
		}

		return () => {
			unsubscribe?.()

			if (!following || (life.signal.aborted && consent.awaitsSaved)) {
				return
			}

			abort.abort()
			consent.abandonSave()
		}
	}, [options.fileUuid, opened, latest])

	const consentState = useSyncExternalStore(opened?.consent.subscribe ?? noSubscribe, (): MacroBannerConsent =>
		opened?.consent.enabled !== true ? "off" : opened.consent.remembered ? "remembered" : "session"
	)
	const controller = opened?.controller
	const state = useSyncExternalStore(controller?.subscribe ?? noSubscribe, controller?.getSnapshot ?? (() => IDLE))
	const printed = useSyncExternalStore(controller?.subscribe ?? noSubscribe, controller?.getPrinted ?? nothingPrinted)
	const enabled = consentState !== "off" && controller !== undefined
	const confirming = state.phase === "confirm"

	// A cancelled confirm gives focus back to the document: its own Cancel had the focus before the dialog could note what
	// did. After the dialog's own return, and nothing once a run started (its overlay keeps focus).
	useEffect(() => {
		if (!confirming || controller === undefined) {
			return undefined
		}

		return () => {
			queueMicrotask(controller.focusDocument)
		}
	}, [confirming, controller])
	const fileName = options.fileName

	// The consent dialog, after the project is read again when a save moved the file; the refused code it names is
	// found meanwhile.
	const askConsent = async (): Promise<void> => {
		const current = opened

		if (current === undefined) {
			return
		}

		const life = mounted.current

		if (life === null) {
			return
		}

		// Read after each await: the host may have unmounted meanwhile.
		const stopped = (): boolean => life.signal.aborted

		if (stopped()) {
			return
		}

		if (stale.current) {
			setRereading(true)

			const uuid = latest.current.fileUuid
			const fresh = await inspect(() => latest.current.read(), life.signal).catch((e: unknown) => {
				if (!stopped()) {
					log.warn("macros", "the saved file's macros could not be inspected", e)
				}

				return null
			})

			setRereading(false)

			if (stopped()) {
				return
			}

			if (rereadFailed(fresh)) {
				// Still stale: the next Enable reads the project again.
				toast.error(t(MACRO_REREAD_FAILED_MESSAGE))

				return
			}

			// The save's own read, still running, must not undo what this newer one answers.
			savedRead.current?.abort()
			cancelTakeover.current?.()

			if (digestOf(fresh) !== digestOf(current.inspection)) {
				if (current.controller?.awaitingAnswer === true) {
					toast.error(t(MACRO_TRIGGER_MESSAGES.prompt))
				}

				// Another project (or none): it is shown and asked about anew.
				cancelTakeover.current = whenIdle(current.controller, () => {
					stale.current = latest.current.fileUuid !== uuid
					setInspection(fresh)
					setOpened(open(fresh, latest.current))
				})

				return
			}

			// A save during the read is followed once the consent is on.
			stale.current = latest.current.fileUuid !== uuid
			await current.consent.saved(uuid, digestOf(fresh))

			if (stopped()) {
				return
			}
		}

		checking.current = current
		setFindings(undefined)
		setConsenting(true)

		const found = await findMacroRefusals({ language: current.language, modules: macroModuleInputs(current.modules) }).catch(() => null)

		if (checking.current !== current) {
			return
		}

		setFindings(found)
		setChecked(current)
	}

	const openRunList = async (): Promise<void> => {
		const sandbox = opened?.sandbox

		if (controller === undefined || sandbox === undefined) {
			return
		}

		setProcedures(undefined)
		setListing(true)

		// The sandbox lists what the project offers once it is loaded into its frame (nothing runs).
		const listed = await sandbox.procedures().catch(() => null)

		if (listed === null) {
			toast.error(t(MACRO_TRIGGER_MESSAGES.unavailable))
			setListing(false)

			return
		}

		setProcedures(listed)
	}

	const banner =
		inspection === undefined ? null : (
			<MacroBanner
				inspection={inspection}
				consent={consentState}
				runnable={controller !== undefined}
				busy={state.phase !== "idle"}
				enablePending={rereading}
				onViewCode={() => {
					setViewing(true)
				}}
				onEnable={() => {
					void askConsent()
				}}
				onRunMacro={() => {
					void openRunList()
				}}
				onDisable={() => {
					void opened?.consent.disable()
				}}
			/>
		)

	const dialogs =
		inspection === undefined ? null : (
			<>
				<MacroCodeViewer
					open={viewing}
					onOpenChange={setViewing}
					fileName={fileName}
					inspection={inspection}
					{...(findings === undefined || findings === null || checked !== opened ? {} : { findings })}
				/>
				{opened === undefined ? null : (
					<MacroConsentDialog
						open={consenting}
						onOpenChange={setConsenting}
						fileName={fileName}
						canRemember={opened.consent.canRemember}
						findings={findings}
						pending={enabling}
						onEnable={remember => {
							setEnabling(true)
							void opened.consent
								.enable(remember)
								.catch((e: unknown) => {
									log.warn("macros", "macros could not be enabled", e)

									return false
								})
								.then(on => {
									setEnabling(false)

									if (on) {
										setConsenting(false)
									}
								})
						}}
					/>
				)}
				{controller === undefined ? null : (
					<RunMacroDialog
						open={listing}
						onOpenChange={setListing}
						procedures={procedures}
						modules={opened?.modules ?? NO_MODULES}
						events={opened?.events ?? NO_EVENTS}
						{...blockedProp(controller.blockedReason())}
						onRun={procedure => {
							setListing(false)
							controller.runFromList(procedure)
						}}
					/>
				)}
				{controller === undefined || state.phase !== "confirm" ? null : (
					<TriggerConfirmDialog
						open
						module={state.target.procedure.module}
						procedure={state.target.procedure.name}
						onRun={() => {
							controller.confirmRun()
						}}
						onCancel={escaped => {
							if (escaped) {
								controller.noteEscape()
							}

							controller.cancelConfirm()
						}}
					/>
				)}
			</>
		)

	return {
		// The banner shows nothing for an inspection that found no project (an encrypted file among them): the host's own
		// note says the document has macros then.
		present: inspection !== undefined && macroBannerModel(t, inspection, consentState) !== null,
		projectName: inspection?.kind === "project" && inspection.project.readable ? inspection.project.name : undefined,
		enabled,
		state,
		trigger: async (reference, shape, caller) =>
			controller === undefined || !enabled ? "disabled" : controller.trigger(reference, shape, caller),
		notInFile: () => {
			toast.error(t(MACRO_TRIGGER_MESSAGES.notInFile))
		},
		escape: () => controller?.escape() === true,
		banner,
		dialogs,
		layer: layerOptions => {
			if (controller === undefined) {
				return null
			}

			if (state.phase === "running") {
				return (
					<MacroRunningOverlay
						controller={controller}
						module={state.target.procedure.module}
						procedure={state.target.procedure.name}
						fileName={fileName}
						dialog={state.dialog}
						onDialogAnswer={answer => {
							controller.answerDialog(answer)
						}}
						onStop={() => {
							controller.stop()
						}}
						stopping={state.stopping}
						{...(layerOptions?.overlay === undefined ? {} : { className: layerOptions.overlay })}
					/>
				)
			}

			if (state.phase === "prompt") {
				return (
					<MacroRunPrompt
						result={state.result}
						pending={state.pending}
						onKeep={() => {
							void controller.keep().then(() => {
								const now = controller.getSnapshot()

								if (now.phase === "prompt" && now.failed) toast.error(t("previewOfficeMacroKeepFailed"))
							})
						}}
						onUndo={() => {
							void controller.undo().then(() => {
								const now = controller.getSnapshot()

								if (now.phase === "prompt" && now.failed) {
									toast.error(t("previewOfficeMacroUndoFailed"))
								}
							})
						}}
						{...(layerOptions?.prompt === undefined ? {} : { className: layerOptions.prompt })}
					/>
				)
			}

			return printed === null ? null : (
				<MacroOutputPanel
					printed={printed}
					keepsFocus={layerOptions?.keepFocus === true}
					onClose={({ escaped, losesFocus }) => {
						if (escaped) {
							controller.noteEscape()
						}

						controller.dismissPrinted()

						// Only then: the user may be typing elsewhere, and a cell's entry ends when it loses focus.
						if (losesFocus) {
							controller.focusDocument()
						}
					}}
					{...(layerOptions?.prompt === undefined ? {} : { className: layerOptions.prompt })}
				/>
			)
		}
	}
}
