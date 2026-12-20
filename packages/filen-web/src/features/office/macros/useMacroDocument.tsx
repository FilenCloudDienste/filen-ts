import { useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react"
import { useTranslation } from "react-i18next"
import { toast } from "sonner"
import { MACRO_ENGINE_SCRIPT, MACRO_FRAME_SCRIPT } from "virtual:macro-frame"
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
import { MacroRunPrompt } from "@/features/office/macros/macroRunPrompt"
import { macroBannerModel, macroRunOutcomeText, type MacroBannerConsent } from "@/features/office/macros/macroUi.logic"
import {
	followMacroConsent,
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
	readonly banner: ReactNode
	// The dialogs (they portal to the page).
	readonly dialogs: ReactNode
	// The run overlay while a macro runs (it covers its siblings) and the post-run prompt.
	layer(classes?: { readonly overlay?: string; readonly prompt?: string }): ReactNode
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
const NO_PROCEDURES: readonly MacroProcedureInfo[] = Object.freeze([])
const NO_MODULES: readonly MacroModule[] = Object.freeze([])
const NO_EVENTS: readonly MacroEventBinding[] = Object.freeze([])

const noSubscribe = (): (() => void) => () => undefined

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

	toast(notice.tooLarge ? t(MACRO_TOO_LARGE_MESSAGE) : macroRunOutcomeText(t, notice.result))
}

async function inspect(read: () => Promise<MacroDocumentRead | null>, signal: AbortSignal): Promise<MacroInspection | null> {
	const document = await read()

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
	const [findings, setFindings] = useState<readonly MacroFinding[] | null | undefined>(undefined)
	const [listing, setListing] = useState(false)
	const [procedures, setProcedures] = useState<readonly MacroProcedureInfo[]>(NO_PROCEDURES)
	// The file's uuid the consent is bound to, and whether a save moved the file since its project was last read.
	const boundUuid = useRef(options.fileUuid)
	const stale = useRef(false)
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
				setOpened(open(result, latest.current))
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
	// project; otherwise the project is read again before macros are next enabled.
	useEffect(() => {
		const uuid = options.fileUuid

		if (boundUuid.current === uuid || opened === undefined) {
			return undefined
		}

		boundUuid.current = uuid

		if (!opened.consent.enabled) {
			stale.current = true

			return undefined
		}

		const abort = new AbortController()
		// Read after each await: the effect may have been cleaned up meanwhile.
		const stopped = (): boolean => abort.signal.aborted

		inspect(() => latest.current.read(), abort.signal).then(
			async fresh => {
				if (stopped()) {
					return
				}

				const before = opened.consent.projectDigest

				await opened.consent.saved(uuid, digestOf(fresh))

				// Another project (or none) in the saved file: it is shown and asked about anew.
				if (!stopped() && fresh !== null && digestOf(fresh) !== before) {
					setInspection(fresh)
					setOpened(open(fresh, latest.current))
				}
			},
			(e: unknown) => {
				if (!abort.signal.aborted) {
					log.warn("macros", "the saved file's macros could not be inspected", e)
					void opened.consent.saved(uuid, null)
				}
			}
		)

		return () => {
			abort.abort()
		}
	}, [options.fileUuid, opened, latest])

	const consentState = useSyncExternalStore(opened?.consent.subscribe ?? noSubscribe, (): MacroBannerConsent =>
		opened?.consent.enabled !== true ? "off" : opened.consent.remembered ? "remembered" : "session"
	)
	const controller = opened?.controller
	const state = useSyncExternalStore(controller?.subscribe ?? noSubscribe, controller?.getSnapshot ?? (() => IDLE))
	const enabled = consentState !== "off" && controller !== undefined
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
			const fresh = await inspect(() => latest.current.read(), life.signal).catch((e: unknown) => {
				if (!stopped()) {
					log.warn("macros", "the saved file's macros could not be inspected", e)
				}

				return null
			})

			if (stopped()) {
				return
			}

			if (fresh === null) {
				// Still stale: the next Enable reads the project again.
				toast.error(t(MACRO_REREAD_FAILED_MESSAGE))

				return
			}

			stale.current = false

			if (digestOf(fresh) !== current.consent.projectDigest) {
				// Another project (or none): it is shown and asked about anew.
				setInspection(fresh)
				setOpened(open(fresh, latest.current))

				return
			}

			await current.consent.saved(latest.current.fileUuid, digestOf(fresh))

			if (stopped()) {
				return
			}
		}

		setFindings(undefined)
		setConsenting(true)

		const found = await findMacroRefusals({ language: current.language, modules: macroModuleInputs(current.modules) }).catch(() => null)

		setFindings(found)
	}

	const openRunList = async (): Promise<void> => {
		const sandbox = opened?.sandbox

		if (controller === undefined || sandbox === undefined) {
			return
		}

		setProcedures(NO_PROCEDURES)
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
					{...(findings === undefined || findings === null ? {} : { findings })}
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
						onCancel={() => {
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
		banner,
		dialogs,
		layer: classes => {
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
						output=""
						dialog={state.dialog}
						onDialogAnswer={answer => {
							controller.answerDialog(answer)
						}}
						onStop={() => {
							controller.stop()
						}}
						stopping={state.stopping}
						{...(classes?.overlay === undefined ? {} : { className: classes.overlay })}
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
						{...(classes?.prompt === undefined ? {} : { className: classes.prompt })}
					/>
				)
			}

			return null
		}
	}
}
