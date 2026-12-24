import { useEffect, useRef, useState, useSyncExternalStore, type ReactNode, type RefObject } from "react"
import { useTranslation } from "react-i18next"
import { toast } from "sonner"
import { driveItemName, formatBytes } from "@filen/shared"
import type { AnyFile } from "@filen/sdk-rs"
import { usePdfEditSession, type PdfEditSessionModel, type PdfEditSnapshot } from "@filen/office/react/pdfedit"
import { currentRootUuid } from "@/features/drive/lib/actions"
import { narrowToAnyFile } from "@/features/drive/lib/download"
import { asDirectoryOrFile, type DriveItem } from "@/features/drive/lib/item"
import { SaveRefusedError, type PresentationSaveEdits, type PresentationSaveSource } from "@/features/drive/lib/previewSave.logic"
import { normalizeParentUuid } from "@/features/drive/queries/drive"
import { takenNamesInDirectory } from "@/features/drive/lib/nameTaken"
import { failureReason } from "@/features/pdf/redact/redaction.logic"
import { EarlierVersionsWarning } from "@/features/pdf/save/earlierVersionsWarning"
import { PdfRedactionRefusedError } from "@/features/pdf/save/pdfSave"
import { useProtectNotices } from "@/features/pdf/security/protectNotices"
import { SignatureInvalidationDialog } from "@/features/pdf/signing/signatureInvalidationDialog"
import { PROTECT_DOCUMENT_TOOL_ID } from "@/features/pdf/tools/protect.tool"
import { pdfMemoryConstrained } from "@/features/preview/lib/pdfLimits"
import type { PreviewAccessMode } from "@/features/preview/lib/accessMode"
import { changesSettled } from "@/features/pdf/session/changesSettled"
import { PdfEditSwap, type PdfEditPhase } from "@/features/pdf/session/swap"
import {
	engineNeedsRespawn,
	openPdfEditEngineOnChannel,
	openPdfEngine,
	openPdfEngineOnChannel,
	pdfEngineMemory
} from "@/features/pdf/session/engineWorker"
import { pdfEditActions, type PdfSaveActionDeps, type PdfSaveRequest } from "@/features/pdf/session/pdfEditActions"
import { withPdfSession, type PdfPolicyState, type PdfToolContext, type PdfToolSaveOutcome } from "@/features/pdf/tools/registry"
import { PDF_TOOLS } from "@/features/pdf/tools"
import { flattenedFirst, historyStep, pdfToolSurfaceKey } from "@/features/pdf/session/toolSession"
import { useBindings } from "@/lib/keymap/registry"
import { pdfSignatureFields, type PdfSignatureFieldHint, type PdfSignatureSource } from "@filen/office/dom/pdf"
import { signWithCertificate, type PdfSignedSaveJob } from "@/features/pdf/signing/signDocument"
import { PdfNoticeLine } from "@/features/pdf/tools/noticeLine"
import type { PdfRibbonHistory } from "@/features/pdf/ribbon/pdfRibbon"
import { PdfRemoteChangeDialog } from "@/features/pdf/save/pdfRemoteChangeDialog"
import { pdfFormSaveGate, type PdfFormSaveChoice } from "@/features/pdf/forms/formSave"
import { PdfXfaSaveDialog } from "@/features/pdf/forms/formNotices"
import { formOverlaySession } from "@/features/pdf/session/fieldOverlay.logic"
import { accountKeepsVersions } from "@/features/pdf/save/accountVersions"
import { changeFailedKey } from "@/features/pdf/session/changeFailed.logic"
import { useIsOnline } from "@/lib/useIsOnline"
import { errorLabel } from "@/lib/i18n/errorLabel"
import { singleOrCountKey } from "@/lib/i18n"
import { Button } from "@/components/ui/button"
import { Spinner } from "@/components/ui/spinner"
import { useAnnouncement } from "@/features/pdf/tools/liveRegion"
import { PdfPagesController, type PdfDraft } from "@/features/pdf/pages/pagesController"
import { writeEditedCopy } from "@/features/preview/lib/editedCopy"
import { recordOwnSave } from "@/features/preview/lib/ownSaves"
import { usePreviewReplace } from "@/features/preview/lib/previewReplace"
import { log } from "@/lib/log"

// The PDF viewer's editing: the swap to the editor, the session's state for the view (history, policy, banners), and
// the saves the preview overlay drives (its port save, through `saveRef`) or the ribbon asks for (Save as copy).

export interface PdfEditHost {
	// The slot may save a new version (canEditPdf, and not made read-only).
	readonly writable: boolean
	readonly onDirtyChange: (dirty: boolean) => void
	readonly saveRef: RefObject<PresentationSaveSource | null>
	// The overlay's Save, with its guards; true when one started.
	readonly onSave: () => boolean
}

export interface PdfEditView {
	readonly swap: PdfEditSwap
	readonly phase: PdfEditPhase
	readonly snapshot: PdfEditSnapshot | null
	readonly policy: PdfPolicyState
	readonly toolContext: PdfToolContext
	readonly history: PdfRibbonHistory | null
	readonly saveSource: PresentationSaveSource | null
	readonly activeTool: string | null
	// The chosen variant of each tool with variants.
	readonly toolVariants: Readonly<Record<string, string>>
	readonly setActiveTool: (tool: string | null, variant?: string) => void
	// A key on the page surface `surface` (0-based `page` in view): a tool's letter, or a key for the tool in effect.
	// True when a tool took it.
	readonly onSurfaceKey: (event: KeyboardEvent, surface: Element, page: number) => boolean
	// The pages rail's state and the page operations.
	readonly pages: PdfPagesController
	// Banners under the ribbon (editor unavailable, poisoned, protection, a tool's notice).
	readonly banner: ReactNode
	readonly dialogs: ReactNode
	// What the signature status reads the signatures from once the editor reads a file a save here wrote (the engine's
	// own reading of it); null: the viewer's document.
	readonly signatureSource: PdfSignatureSource | null
	// Extracted pages open as a new document over this one (shown in its own view), null when none is.
	readonly draft: PdfDraft | null
}

// The editor of a new document of extracted pages (pagesController PdfDraft), not saved anywhere yet: it opens at once,
// counts as unsaved until saved, and saves only as a copy beside the PDF it came from (named with the draft's suffix).
export interface PdfEditDraft {
	readonly draft: PdfDraft
	// The draft ends: saved, or dropped.
	readonly onEnd: (saved: boolean) => void
}

// The signatures of the file `file` as a pdf.js document reports them, from `read`.
function editorSignatureSource(
	file: string,
	read: () => Promise<readonly PdfSignatureFieldHint[] | null>
): { readonly file: string; readonly source: PdfSignatureSource } {
	return {
		file,
		source: {
			getSignatures: () =>
				read().then(hints =>
					hints === null ? null : hints.map(hint => ({ fieldName: hint.name, byteRange: [...hint.byteRange] }))
				)
		}
	}
}

const LINE = "flex shrink-0 items-center gap-2 border-b bg-muted px-3 py-1.5 text-xs text-muted-foreground"

export interface PdfEditOptions {
	// The editor of a new document of extracted pages instead of the file `item` (which names and places its copy).
	readonly draft?: PdfEditDraft
	// Opens a file this editor wrote (a saved copy), where the viewer can.
	readonly onOpenFile?: (item: DriveItem) => void
}

export function usePdfEdit(
	item: DriveItem,
	access: PreviewAccessMode,
	host: PdfEditHost | undefined,
	options?: PdfEditOptions
): PdfEditView {
	const draft = options?.draft
	const onOpenFile = options?.onOpenFile
	const { t } = useTranslation("preview")
	const online = useIsOnline()
	const [pages] = useState(() => new PdfPagesController())
	const replace = usePreviewReplace()
	const mountedRef = useRef(false)

	useEffect(() => {
		mountedRef.current = true

		return () => {
			mountedRef.current = false
		}
	}, [])

	const [swap] = useState(
		() =>
			new PdfEditSwap({
				open: (file, password, onPoisoned) =>
					draft === undefined
						? openPdfEngine({ file, access, role: "edit", ...(password === undefined ? {} : { password }), onPoisoned })
						: draft.draft.open(onPoisoned),
				mobile: pdfMemoryConstrained(),
				onChangeFailed: error => {
					toast.error(t(changeFailedKey(error)))
				},
				onMissingGlyphs: () => {
					toast.warning(t("previewDocxPdfMissingGlyphs"), { id: "pdf-missing-glyphs" })
				},
				follow: change => pages.follow(change)
			})
	)

	// The file the editor opens: the slot's current version.
	useEffect(() => {
		swap.setFile(narrowToAnyFile(item))
	}, [swap, item])

	// A draft has no viewer before the editor: the editor opens it at once, with the password it was written with.
	const draftPassword = draft?.draft.password
	const isDraft = draft !== undefined

	useEffect(() => {
		if (!isDraft) return

		swap.setPassword(draftPassword)
		swap.warm()
	}, [swap, isDraft, draftPassword])
	const phase = useSyncExternalStore(swap.subscribe, swap.getSnapshot)
	const snapshot = usePdfEditSession(phase.kind === "editing" ? phase.session : null)
	const form = formOverlaySession(swap)
	// Text typed into a field and not committed yet is unsaved too (a save commits it first).
	const drafted = useSyncExternalStore(form.subscribe, form.drafted)
	const dirty = (snapshot?.state.dirty ?? false) || drafted
	// Changes the document does not hold yet (the editor is starting, a save holds them, one is running): lost with the
	// preview like any unsaved change, but nothing the ribbon could save or discard now.
	const waiting = useSyncExternalStore(swap.subscribe, swap.waiting)
	// A save holds the document (its changes wait for it).
	const saving = phase.kind === "editing" && phase.saving
	const [activeTool, setActiveToolState] = useState<string | null>(null)
	const [toolVariants, setToolVariants] = useState<Readonly<Record<string, string>>>({})
	// The Save menu's "Flatten annotations" (off until chosen; for this editing session).
	const [flatten, setFlatten] = useState(false)
	const combos = useBindings()
	const [remote, setRemote] = useState<{ readonly answer: (answer: "copy" | "version" | "cancel") => void } | null>(null)
	const [xfa, setXfa] = useState<{ readonly answer: (answer: PdfFormSaveChoice) => void } | null>(null)
	// A save about to invalidate signatures, asking first.
	const [invalidation, setInvalidation] = useState<{ readonly count: number; readonly answer: (confirmed: boolean) => void } | null>(null)
	// The version an in-place save that removed content just wrote (its earlier versions still hold that content).
	// `reader`: the session still reading one of them; `release` ends the hold taken for that.
	const [earlier, setEarlier] = useState<{
		readonly saved: DriveItem
		readonly reader: PdfEditSessionModel | null
		readonly release: () => void
	} | null>(null)
	// A Save asked for during that hold: it runs once the offer was answered.
	const saveOnceAnswered = useRef(false)
	// Extracted pages open as a new document over this one: unsaved until the draft is saved.
	const openDraft = useSyncExternalStore(pages.subscribe, () => pages.getSnapshot().draft)
	// The draft's Save as copy under way.
	const [draftSaving, setDraftSaving] = useState(false)
	const [notice, setNotice] = useState<ReactNode>(null)
	// The save a tool asked for, taken by the next Save the overlay runs.
	const saveRequest = useRef<PdfSaveRequest | null>(null)
	const onDirtyChange = host?.onDirtyChange
	const onSave = host?.onSave
	const answered = earlier === null && !saving

	useEffect(() => {
		if (!answered || !saveOnceAnswered.current) return

		saveOnceAnswered.current = false
		onSave?.()
	}, [answered, onSave])

	useEffect(() => {
		onDirtyChange?.(dirty || waiting || openDraft !== null)
	}, [dirty, waiting, openDraft, onDirtyChange])

	// The viewer going away closes the editor with it, drops a draft of its pages left open (its unsaved changes were
	// asked about by the overlay), and then releases the second PDFs the closed engine read for inserting.
	useEffect(() => {
		swap.attach()

		return () => {
			swap.dispose()
			pages.dispose()
		}
	}, [swap, pages])

	const session = phase.kind === "editing" ? phase.session : null

	// The second PDFs the engine held for inserting go with its session.
	useEffect(() => {
		pages.sessionChanged(session)
	}, [pages, session])

	useEffect(() => {
		pages.bind({
			t,
			edit: (change, dropped, kind) => {
				swap.editPages(change, dropped, kind)
			},
			access,
			password: () => swap.password(),
			memory: pdfEngineMemory,
			openVerifier: (channel, password) => openPdfEngineOnChannel(channel, password),
			openEditor: openPdfEditEngineOnChannel,
			write: (content, suffix) => writeEditedCopy(item, content, "pdf", suffix),
			writeFile: (blob, extension, suffix) => writeEditedCopy(item, { blob }, extension, suffix),
			fileSize: draft?.draft.size ?? Number(item.data.size),
			onCopied: (names, items) => {
				for (const made of items) recordOwnSave(made.data.uuid)

				toast.success(
					t(singleOrCountKey(names.length, "previewPdfExtractSavedSingle", "previewPdfExtractSaved"), {
						count: names.length,
						name: names[0] ?? ""
					})
				)
			},
			onReduced: (name, made, size, original) => {
				recordOwnSave(made.data.uuid)
				toast.success(t("previewPdfReduceSaved", { name, size: formatBytes(size), original: formatBytes(original) }))
			},
			onFailed: key => {
				toast.error(t(key))
			}
		})
	})

	// A redaction check that failed on a save no Apply redactions dialog shows (Save, Save as copy): said with its reason.
	const reportRedactionRefusal = (error: PdfRedactionRefusedError): void => {
		const reason = failureReason(error.failure)

		toast.error(t("previewPdfRedactVerifyFailed", { reason: t(reason.key, reason.params) }))
	}

	// The editor replaced by a fresh one on `file`, a version a save here wrote.
	const respawnOn = (file: AnyFile): Promise<boolean> =>
		swap.respawn((password, onPoisoned) =>
			openPdfEngine({ file, access, role: "edit", ...(password === undefined ? {} : { password }), onPoisoned })
		)

	// Read when a save runs, from the editor as it is then (a save asked for while it started runs once it has the
	// document).
	const saveDeps = (): PdfSaveActionDeps | null => {
		const current = swap.getSnapshot()

		return current.kind !== "editing"
			? null
			: {
					engine: current.engine,
					session: current.session,
					memory: pdfEngineMemory(),
					fileBytes: draft?.draft.size ?? Number(item.data.size),
					password: swap.password(),
					openVerifier: (channel, password) => openPdfEngineOnChannel(channel, password),
					versioning: accountKeepsVersions,
					hold: () => swap.hold(),
					settled: () =>
						changesSettled(swap, pages).then(settled => {
							const now = swap.getSnapshot()

							return settled && now.kind === "editing" && now.session === current.session
						}),
					commitDrafts: () =>
						form.commitDrafts((change, dropped) => {
							swap.edit(change, dropped)
						}),
					needsRespawn: engineNeedsRespawn,
					respawn: saved => respawnOn(narrowToAnyFile(saved)),
					onHistoryReset: () => {
						toast.info(t("previewPdfHistoryReset"))
					},
					confirmInvalidation: count =>
						new Promise(resolve => {
							setInvalidation({
								count,
								answer: confirmed => {
									setInvalidation(null)
									resolve(confirmed)
								}
							})
						}),
					onProtected: password => {
						swap.setPassword(password)
					},
					onEarlierVersions: (saved, readsReplaced) => {
						// Changes wait until the offer is answered: made on the replaced file, they would go with its session.
						setEarlier(
							readsReplaced
								? { saved, reader: current.session, release: swap.hold() }
								: { saved, reader: null, release: () => undefined }
						)
					},
					askRemote: () =>
						new Promise(resolve => {
							setRemote({
								answer: answer => {
									setRemote(null)
									resolve(answer)
								}
							})
						}),
					beforeSave: requested =>
						pdfFormSaveGate(current.session, requested, {
							askXfa: () =>
								new Promise(resolve => {
									setXfa({
										answer: answer => {
											setXfa(null)
											resolve(answer)
										}
									})
								}),
							warnRequired: count => {
								toast.warning(t("previewPdfFormRequiredEmpty", { count }), { id: "pdf-form-required" })
								form.warnRequired()
							}
						}),
					requestVersionSave: () => {
						host?.onSave()
					},
					copySuffix: number => (number <= 1 ? t("previewPdfSaveCopySuffix") : t("previewPdfSaveCopySuffixNumbered", { number })),
					onCopied: (name, copy) => {
						toast.success(
							t("previewPdfSavedAsCopy", { name }),
							copy === undefined || onOpenFile === undefined
								? undefined
								: {
										action: {
											label: t("previewPdfOpenCopy"),
											onClick: () => {
												// The slot on screen is another file's by now.
												if (!mountedRef.current) return

												if (replace === undefined) onOpenFile(copy)
												else
													replace((open, settled) => {
														open(copy)
														settled()
													})
											}
										}
									}
						)
					},
					onCopyFailed: error => {
						if (error instanceof PdfRedactionRefusedError) reportRedactionRefusal(error)
						else if (!(error instanceof SaveRefusedError && error.silent))
							toast.error(
								error instanceof SaveRefusedError
									? t(error.messageKey)
									: error === null
										? t("previewPdfSaveFailed")
										: errorLabel(error)
							)
					},
					onVersionFailed: error => {
						if (error instanceof PdfRedactionRefusedError) reportRedactionRefusal(error)
					},
					takeRequest: () => {
						const request = saveRequest.current

						saveRequest.current = null

						return request
					}
				}
	}

	const actions = pdfEditActions(saveDeps, item)

	// `save` with the annotations drawn in first when `on`: those still on their way to the document too. Changes a save
	// does not wait for refuse it here, before anything is drawn in.
	const flattening = <T,>(live: PdfEditSessionModel | null, on: boolean, save: () => Promise<T>): Promise<T> =>
		on
			? changesSettled(swap, pages).then(settled => {
					if (!settled) throw new SaveRefusedError("previewPdfSaveFailed")

					return flattenedFirst(live, on, save)
				})
			: save()

	// A Save refused before saveVersion took a tool's parked request: the request ends here (cancelled when another save
	// holds the document, failed otherwise), so the tool hears and the next plain Save is not run as its save.
	const refusedBeforeSave = (error: SaveRefusedError, cancelled: boolean): Promise<never> => {
		saveRequest.current?.settle(cancelled ? { status: "cancelled" } : { status: "failed", error })

		return Promise.reject(error)
	}

	// A Save while another one holds the document: refused quietly. One the user asked for while the earlier versions'
	// question holds it is not lost: it runs once that is answered.
	const refusedWhileHeld = (): Promise<never> => {
		if (earlier !== null && saveRequest.current === null) saveOnceAnswered.current = true

		return refusedBeforeSave(new SaveRefusedError("previewPdfSaveFailed", { silent: true }), true)
	}

	// The overlay's Save on `live`. With "Flatten annotations" chosen the annotations are drawn in first, except for a
	// signing save (signBegin needs the placed signature as the last step). A failed flatten ends a parked request.
	const versionSave = (live: PdfEditSessionModel | null): Promise<PresentationSaveEdits> => {
		const request = saveRequest.current

		return flattening(live, flatten && (request?.job ?? null) === null, () => actions.saveVersion()).then(
			edits => ({
				...edits,
				commit: saved => {
					// Before the save lets go of the document: what waited for it may open the file again (reopenSaved) ahead of
					// the render that brings the new `item`.
					swap.setFile(narrowToAnyFile(saved))

					return edits.commit(saved)
				}
			}),
			(error: unknown) => {
				// saveVersion takes the request first: still parked, the save never reached it.
				if (request !== null && saveRequest.current === request) request.settle({ status: "failed", error })

				throw error
			}
		)
	}

	// A Save the overlay runs now, for a tool (a save in place, or a signing save with `job`): how it ended. The overlay's
	// Save is retried while it has not seen the change yet (its dirty bit follows the editor's after a render), waited
	// for while another save holds the document (a Save as copy taken during the tool's step), and is cancelled when it
	// cannot start (a dialog open).
	const requestSave = async (job: PdfSignedSaveJob | null, adopt = false): Promise<PdfToolSaveOutcome> => {
		// A draft is no file to save in place.
		if (host?.writable !== true || draft !== undefined) return { status: "cancelled" }

		let settle: (outcome: PdfToolSaveOutcome) => void = () => undefined
		const ended = new Promise<PdfToolSaveOutcome>(resolve => {
			settle = resolve
		})
		const request: PdfSaveRequest = {
			job,
			adopt,
			settle: outcome => {
				if (saveRequest.current === request) saveRequest.current = null

				settle(outcome)
			}
		}

		saveRequest.current = request

		for (let attempt = 0; attempt < 20;) {
			// Ended meanwhile (a Save refused during a hold): the overlay is not asked again for it.
			if (saveRequest.current !== request) return ended

			const current = swap.getSnapshot()

			// A hold is no refusal: the save source would refuse it now, so the poll waits for the hold to end.
			if (current.kind !== "editing" || !current.saving) {
				if (host.onSave()) return ended

				attempt++
			}

			await new Promise(resolve => setTimeout(resolve, 50))
		}

		request.settle({ status: "cancelled" })

		return ended
	}

	// The editor opened again on the file as last saved, for a signature a document still on the file before it has no
	// memory for. False when it is not on it: changes were made meanwhile, or it did not open (the banner says so).
	const reopenSaved = (): Promise<boolean> => {
		const current = saveDeps()

		if (current === null) return Promise.resolve(false)

		const release = current.hold()

		return current
			.settled()
			.then(settled => {
				const file = swap.currentFile()

				return settled && file !== null && !current.session.getSnapshot().state.dirty && respawnOn(file)
			})
			.then(reopened => {
				if (reopened) current.onHistoryReset()

				return reopened
			})
			.finally(release)
	}

	// `reader` off the file the save of `saved` replaced, before that file is deleted. False when the saved one did not
	// open (nothing is deleted then); asked again, it is tried again.
	const leaveReplaced = async (saved: DriveItem, reader: PdfEditSessionModel): Promise<boolean> => {
		const before = swap.getSnapshot()

		// Any other opening is on the saved file: one under way is waited for, one that failed tried again.
		if (before.kind === "editing" && before.session === reader) await respawnOn(narrowToAnyFile(saved))
		else {
			if (before.kind === "reopenFailed") swap.retry()

			await swap.started()
		}

		const left = swap.getSnapshot()

		if (left.kind === "reopenFailed") {
			toast.error(t("previewPdfReopenFailed"))

			return false
		}

		if (left.kind === "editing" && left !== before) toast.info(t("previewPdfHistoryReset"))

		// Closed or stopped meanwhile, nothing reads the replaced file either.
		return true
	}

	// The signatures a verifier cross-checks its reading of the editor's file against: pdf.js's (read before the swap)
	// while the engine reads the file pdf.js read; once it reads one a save here wrote, the engine's own reading of it.
	const expectedSignatures = (): Promise<readonly PdfSignatureFieldHint[] | null> => {
		const current = swap.getSnapshot()

		if (current.kind !== "editing") return Promise.resolve(null)

		const { document, state } = current.session.getSnapshot()

		return current.respawned || state.ownFile
			? current.engine.client.call("signatureHints", {})
			: Promise.resolve(pdfSignatureFields(document.facts.signatures))
	}
	// The status line's source of those signatures once the editor reads a file it wrote (one per file); before, the
	// viewer's document answers for itself.
	const ownFile = phase.kind === "editing" && (phase.respawned || snapshot?.state.ownFile === true)
	// One source per file written (the status line reads each once).
	const [editorSignatures, setEditorSignatures] = useState<ReturnType<typeof editorSignatureSource> | null>(null)

	if (ownFile && editorSignatures?.file !== item.data.uuid) setEditorSignatures(editorSignatureSource(item.data.uuid, expectedSignatures))
	else if (!ownFile && editorSignatures !== null) setEditorSignatures(null)

	const signatureSource = ownFile && editorSignatures?.file === item.data.uuid ? editorSignatures.source : null

	// A draft's Save: a copy beside the PDF under the draft's name; once made, the draft ends saved.
	const saveDraft = (current: PdfEditDraft, live: NonNullable<typeof session>): void => {
		if (draftSaving || saving) return

		setDraftSaving(true)
		// What was typed into its fields is saved with it.
		void (saveDeps()?.commitDrafts() ?? Promise.resolve())
			.then(() => flattening(live, flatten, () => actions.saveCopyAs(current.draft.suffix)))
			.catch((error: unknown) => ({ status: "failed" as const, error }))
			.then(outcome => {
				setDraftSaving(false)

				if (outcome.status === "saved") {
					toast.success(t("previewPdfExtractSavedSingle", { name: outcome.name ?? "" }))
					current.onEnd(true)
				} else if (outcome.status === "failed") saveDeps()?.onCopyFailed(outcome.error)
			})
	}

	const history: PdfRibbonHistory | null =
		snapshot === null || session === null
			? null
			: {
					// A draft is unsaved until it is saved.
					dirty: dirty || draft !== undefined,
					canUndo: snapshot.state.canUndo && snapshot.pending === 0 && !saving,
					canRedo: snapshot.state.canRedo && snapshot.pending === 0 && !saving,
					// Held for the earlier versions' question, the save itself is over.
					saving: (saving && earlier === null) || draftSaving,
					canSave:
						draft === undefined ? dirty && online && host?.writable === true && !saving : online && !saving && !draftSaving,
					undo: () => {
						historyStep(() => session.undo(), "undo", t("previewPdfUndoFailed"))
					},
					redo: () => {
						historyStep(() => session.redo(), "redo", t("previewPdfRedoFailed"))
					},
					save: () => {
						if (draft !== undefined) saveDraft(draft, session)
						else if (!saving) host?.onSave()
					},
					saveAsCopy: () => {
						if (draft !== undefined) {
							saveDraft(draft, session)

							return
						}

						if (saving) return

						void flattening(session, flatten, () => actions.saveCopy()).catch((error: unknown) => {
							log.warn("pdf", "saving a copy failed", { error })
							saveDeps()?.onCopyFailed(error)
						})
					},
					security: () => {
						setActiveToolState(PROTECT_DOCUMENT_TOOL_ID)
					},
					discard: () => {
						if (draft === undefined) {
							// What was typed into the fields goes with the other changes.
							form.discard()
							swap.close()
						} else draft.onEnd(false)
					},
					...(draft === undefined ? {} : { draft: true }),
					flatten: {
						// Chosen before the document stopped allowing it (it was signed): not in effect.
						on: flatten && snapshot.state.tools.content === null,
						enabled: snapshot.state.tools.content === null,
						toggle: () => {
							setFlatten(!flatten)
						}
					}
				}

	const setActiveTool = (tool: string | null, variant?: string): void => {
		setActiveToolState(tool)

		if (tool !== null && variant !== undefined) setToolVariants({ ...toolVariants, [tool]: variant })
	}

	const poisoned = phase.kind === "poisoned"
	const editable = host?.writable === true && online && !poisoned
	const policy: PdfPolicyState = { editable: host?.writable === true, online, tools: snapshot?.state.tools ?? null, poisoned }
	const toolContext: PdfToolContext = {
		edit: (change, dropped, kind) => {
			swap.edit(change, dropped, kind)
		},
		finish: tool => {
			setActiveToolState(active => (tool === undefined || active === tool ? null : active))
		},
		activate: setActiveTool,
		activeTool,
		swap,
		snapshot,
		editable,
		pages,
		host: {
			fileName: driveItemName(item),
			takenNames: () => {
				const base = asDirectoryOrFile(item)

				return base.type === "file"
					? takenNamesInDirectory(normalizeParentUuid(base.data.parent, currentRootUuid()))
					: Promise.resolve(new Set<string>())
			},
			canSaveInPlace: host?.writable === true && draft === undefined,
			versioned: item.type === "file" && access === "authed" && draft === undefined ? item : null,
			save: target => (target.kind === "version" ? requestSave(null) : actions.saveCopyAs(target.suffix)),
			unlocked: password => {
				swap.setPassword(password)
			},
			close: () => {
				setActiveToolState(null)

				// A draft has no saved state to go back to: it closes (its pages stay in the PDF they came from).
				if (draft === undefined) swap.close()
				else draft.onEnd(false)
			}
		},
		notify: setNotice,
		sign: request =>
			signWithCertificate(
				{
					session: (run, kind) => withPdfSession(toolContext, run, kind),
					fileSize: () => Number(swap.currentFile()?.size ?? item.data.size),
					memory: pdfEngineMemory(),
					// The changes saved first are signed on next: the session goes on on that file.
					save: job => requestSave(job, job === null).then(outcome => outcome.status),
					job: (signer, digest) => ({
						signer,
						digest,
						hints: expectedSignatures
					}),
					reopen: reopenSaved,
					onSaveChangesFirst: () => {
						setNotice(
							<PdfNoticeLine
								onDismiss={() => {
									setNotice(null)
								}}
							>
								{t("previewPdfSignAfterChanges")}
							</PdfNoticeLine>
						)
					},
					onFailed: error => {
						toast.error(error instanceof SaveRefusedError ? t(error.messageKey) : t("previewPdfSigningFailed"))
					}
				},
				request
			)
	}

	const onSurfaceKey = (event: KeyboardEvent, surface: Element, page: number): boolean =>
		pdfToolSurfaceKey(event, surface, page, {
			tools: PDF_TOOLS,
			combos,
			activeTool,
			policy,
			context: toolContext,
			activate: setActiveTool
		})

	const protect = useProtectNotices({
		state: snapshot?.state ?? null,
		edit: (change, dropped) => {
			swap.edit(change, dropped)
		},
		onUnlocked: password => {
			swap.setPassword(password)
		}
	})

	// Said once the first change asks for the editor (its banner shows meanwhile).
	useAnnouncement(swap, phase.kind === "starting" ? t("previewPdfEditorStarting") : null)

	const failedBanner =
		phase.kind === "starting" ? (
			<div className={LINE}>
				<Spinner
					aria-hidden="true"
					className="size-3.5 shrink-0"
				/>
				<p className="min-w-0 flex-1">{t("previewPdfEditorStarting")}</p>
			</div>
		) : phase.kind === "failed" ? (
			<div
				role="status"
				className={LINE}
			>
				<p className="min-w-0 flex-1">{t("previewPdfEditorUnavailable")}</p>
				<Button
					variant="outline"
					size="xs"
					onClick={() => {
						swap.retry()
					}}
				>
					{t("previewPdfEditorRetry")}
				</Button>
			</div>
		) : phase.kind === "poisoned" ? (
			<div
				role="alert"
				className={LINE}
			>
				<p className="min-w-0 flex-1">{t("previewPdfPoisoned")}</p>
			</div>
		) : phase.kind === "reopenFailed" ? (
			<div
				role="status"
				className={LINE}
			>
				<p className="min-w-0 flex-1">{t("previewPdfReopenFailed")}</p>
				<Button
					variant="outline"
					size="xs"
					onClick={() => {
						swap.retry()
					}}
				>
					{t("previewPdfEditorRetry")}
				</Button>
			</div>
		) : (
			notice
		)

	return {
		swap,
		phase,
		snapshot,
		policy,
		toolContext,
		history,
		// The overlay's Save streams through this while the editor has the document (never an autosave: PDFs save only
		// when asked); with "Flatten annotations" chosen, they are drawn into the pages first (one undo step).
		// One save at a time (refusedWhileHeld).
		saveSource:
			draft !== undefined
				? null
				: phase.kind === "editing"
					? options => (options.auto ? Promise.resolve(null) : saving ? refusedWhileHeld() : versionSave(session))
					: // A Save while the editor starts (text typed into a field starts it) runs once it has the document.
						phase.kind === "starting"
						? options =>
								options.auto
									? Promise.resolve(null)
									: swap
											.started()
											.then(started =>
												started === null
													? refusedBeforeSave(new SaveRefusedError("previewPdfSaveFailed"), false)
													: versionSave(started)
											)
						: // The saved file did not open again: changes made since it was saved wait for the retry, and cannot be saved now.
							phase.kind === "reopenFailed"
							? options =>
									options.auto
										? Promise.resolve(null)
										: refusedBeforeSave(new SaveRefusedError("previewPdfEditorUnavailable"), false)
							: null,
		activeTool,
		toolVariants,
		setActiveTool,
		onSurfaceKey,
		pages,
		banner: (
			<>
				{failedBanner}
				{protect.banner}
			</>
		),
		dialogs: (
			<>
				<PdfRemoteChangeDialog
					open={remote !== null}
					onAnswer={answer => {
						remote?.answer(answer)
					}}
				/>
				<PdfXfaSaveDialog
					open={xfa !== null}
					onAnswer={answer => {
						xfa?.answer(answer)
					}}
				/>
				<SignatureInvalidationDialog
					open={invalidation !== null}
					count={invalidation?.count ?? 0}
					pending={false}
					onOpenChange={open => {
						if (!open) invalidation?.answer(false)
					}}
					onConfirm={() => {
						invalidation?.answer(true)
					}}
				/>
				{earlier === null ? null : (
					<EarlierVersionsWarning
						item={earlier.saved}
						open
						onOpenChange={open => {
							if (open) return

							setEarlier(null)
							earlier.release()
						}}
						beforeDelete={() =>
							earlier.reader === null ? Promise.resolve(true) : leaveReplaced(earlier.saved, earlier.reader)
						}
					/>
				)}
				{protect.dialog}
			</>
		),
		signatureSource,
		draft: openDraft
	}
}
