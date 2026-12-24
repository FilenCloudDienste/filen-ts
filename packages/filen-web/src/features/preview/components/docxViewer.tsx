import { useEffect, useRef, useState, type ReactNode, type RefObject } from "react"
import { useTranslation } from "react-i18next"
import { toast } from "sonner"
import { isCompoundFile } from "@filen/office/core/cfb"
import { bytesSource, type ByteSource } from "@filen/office/core/opc"
import {
	DOCX_MARKUP_FILTER_ALL,
	markupFilterAll,
	markupInfo,
	type DocxEncryptionRefusal,
	type DocxHost,
	type DocxLegacyRefusal,
	type DocxLockedDocument,
	type DocxMarkupFilter,
	type DocxMarkupMode,
	type DocxProtectedOpen
} from "@filen/office/dom/docx"
import {
	DocxPages,
	indexAnnotations,
	linkActivator,
	useDocxAnnotations,
	useDocxDocument,
	useDocxViewer,
	type DocxDocument,
	type DocxSource
} from "@filen/office/react/docx"
import "@filen/office/css/docx.css"
import { recordContentVerdict } from "@/features/drive/lib/contentVerdicts"
import { uploadConvertedCopy } from "@/features/drive/lib/convertedCopy"
import { driveItemMime, isLinkedEmbedItem, type DriveItem } from "@/features/drive/lib/item"
import { TextViewer } from "@/features/preview/components/textViewer"
import type { DriveVariant } from "@/features/drive/lib/preferences"
import { readOnlyOrigin } from "@/features/drive/lib/previewSave.logic"
import { usePageField } from "@/features/preview/hooks/usePageField"
import { usePreviewBytes } from "@/features/preview/hooks/usePreviewBytes"
import { usePreviewAccessMode, useProvidedPreviewOrigin } from "@/features/preview/lib/accessMode"
import { DOCX_FONT_URLS, docxHost, docxLegacy, docxProtection, prewarmDocxWorker } from "@/features/preview/lib/docxEngine"
import {
	BALLOON_COLUMN_WIDTH,
	annotationsUnnamed,
	balloonsFit,
	filterRelays,
	hasBalloons,
	docxConversionKey,
	docxErrorKey,
	docxFailure,
	docxFormatOf,
	docxRefusalKey,
	docxSessionKey,
	isTextTemplate,
	legacyNeedsPassword,
	legacyRefusalKey,
	viewOnlyReasons,
	type DocxConversionKey,
	type DocxGateReason,
	type DocxOpenContext,
	type DocxSessionKey,
	type HeldDocument
} from "@/features/preview/components/docxViewer.logic"
import { DocxAnnotationLayer, type DocxBalloonKey } from "@/features/preview/components/docxAnnotations"
import { markupReviewers } from "@/features/preview/components/docxReview.logic"
import { DocxPreviewFallback } from "@/features/preview/components/docxPreviewFallback"
import { DocxPasswordGate, type PasswordVerdict } from "@/features/preview/components/docxPasswordPrompt"
import { DocxEditView, DocxProtectedEditView, type DocxSaveSource } from "@/features/preview/components/docxEditor"
import { DocxFileMenu, type DocxTemplateControl } from "@/features/preview/components/docxFileMenu"
import { docxTemplateAction, runDocxTemplateAction } from "@/features/preview/lib/docxTemplate"
import { usePreviewReplace } from "@/features/preview/lib/previewReplace"
import { useLeaveViewerFullScreen } from "@/features/preview/components/commandBar.logic"
import { onCommandBarF6, onRibbonEscape } from "@/features/office/components/ribbon/ribbonFocus"
import { useDocxPdfExport, type DocxPdfExportTarget } from "@/features/preview/hooks/useDocxPdfExport"
import { usePublishPreviewDocument } from "@/features/preview/lib/activeDocumentScope"
import { elementSelection } from "@/lib/activeDocument"
import { docxDocumentReader } from "@/features/preview/lib/documentReaders"
import { DownloadAsItemProvider } from "@/features/drive/components/editorDownloadAs"
import { DocxToolbar, type DocxLegacyInfo, type PasswordIntegrity } from "@/features/preview/components/docxToolbar"
import { RtfDocument } from "@/features/preview/components/rtfDocument"
import { useTrustedLinkGate } from "@/lib/trustedLinks/useTrustedLinkGate"
import { LoadingState } from "@/components/loadingState"
import { ConfirmDialog } from "@/components/dialogs/confirmDialog"
import { PreviewErrorState, PreviewGate, PreviewLoading, PreviewUnsupportedState } from "@/features/preview/components/previewErrorState"
import { errorLabel } from "@/lib/i18n/errorLabel"
import { keyForEditor } from "@/lib/keymap/dialogGuard"
import { useEditorLayerKeys } from "@/lib/keymap/editorLayerKeys"
import { IN_EDITORS, producesTextInput, useAction } from "@/lib/keymap/useAction"
import { isSafeAbsoluteHref } from "@/lib/safeUrl"
import { log } from "@/lib/log"
import { refuseOffline } from "@/lib/refuseOffline"
import { officeViewSettings } from "@/features/office/lib/officeViewSettings"
import { officeChartText } from "@/features/office/lib/chartText"
import { useElementSize } from "@/lib/useElementSize"
import { useLatestRef } from "@/lib/useLatestRef"
import { useMacroDocument } from "@/features/office/macros/useMacroDocument"
import { DocxMacroSource, type DocxMacroBytes, type DocxMacroProject } from "@/features/preview/lib/docxMacroHost"

export interface DocxViewerProps {
	item: DriveItem
	alt: string
	// The drive listing the file was opened from (a view-only reason outside the user's own drive).
	variant?: DriveVariant
	// The overlay's editing side for a file the user may edit (only with editing built in): the document
	// opens in the editor when the file can be saved as it mounts.
	editing?: DocxEditingProps
	// A converted copy may be written beside this file (a Word 97–2003 document offers Save as .docx).
	canSaveCopy?: boolean
	// Shows another file in this preview's place: the .docx a Word 97–2003 document was just saved as.
	onOpenFile?: (item: DriveItem) => void
}

export interface DocxEditingProps {
	// Saving is possible now (false after a rename to another format, or a save that failed for good).
	writable: boolean
	renamed: boolean
	onDirtyChange: (dirty: boolean) => void
	saveRef: RefObject<DocxSaveSource | null>
	onAutosave: () => boolean
	// A save the user asks for (a macro run's [Keep changes]), resolved with whether it stored the file.
	requestSave?: () => Promise<boolean>
}

// Space around and between pages (px); fit-to-width leaves it on both sides.
const PAGE_GAP = 16
const WHEEL_SENSITIVITY = 0.0015

// What the viewer opens: the file as downloaded (the engine reads ranges of the cached buffer and gets a copy of
// each range it asked for, never of the whole file: the buffer stays shared with the preview cache and the
// Download action), or a password-protected file's decrypted package, held in the docx worker by its unlocked
// document (never on the page). `file`: the buffer, for docx-preview's fallback; none for a decrypted package.
export interface DocxContent {
	readonly host: DocxHost
	readonly bytes: ByteSource
	readonly file: Uint8Array | null
}

function fileContent(bytes: Uint8Array): DocxContent {
	return { host: docxHost, bytes: bytesSource(bytes), file: bytes }
}

// Tracked changes are laid out as the markup mode shows them (a new layout per view), in the Markup view marked as
// Show Markup's `filter` has them.
function sourceFor(content: DocxContent, mode: DocxMarkupMode, format: "docx" | "odt", filter: DocxMarkupFilter): DocxSource {
	const view = markupInfo(mode).view

	return {
		host: content.host,
		bytes: content.bytes,
		options: {
			fontUrls: DOCX_FONT_URLS,
			view,
			format,
			chartText: officeChartText(),
			...(view === "markup" && !markupFilterAll(filter) ? { markupFilter: filter } : {})
		}
	}
}

// The document's File menus offer Download as for this file (editorDownloadAs.tsx).
export function DocxViewer(props: DocxViewerProps) {
	useLeaveViewerFullScreen()

	return (
		<DownloadAsItemProvider item={props.item}>
			<DocxViewerBody {...props} />
		</DownloadAsItemProvider>
	)
}

function DocxViewerBody({ item, alt, variant, editing, canSaveCopy, onOpenFile }: DocxViewerProps) {
	// Editing or viewing is decided as the file mounts. The editor keeps the document it opened across the
	// user's own saves (each makes the file a new version under a new uuid): its bytes stay the ones it read.
	// So is the format it is read as: renamed to another one it stays open as it was, read-only.
	const [format] = useState(() => docxFormatOf(alt))
	// Every format edits: an RTF or OpenDocument text document as the package it reads as, saved in its own format
	// (rtfDocument.tsx).
	const [edit] = useState(() => editing?.writable === true)
	const [openedItem] = useState(item)
	const result = usePreviewBytes(edit ? openedItem : item)
	const downloading = result.status === "pending"
	const anon = usePreviewAccessMode() === "anon"
	const archive = useProvidedPreviewOrigin() !== null
	const origin = variant === undefined ? null : readOnlyOrigin(item, variant)
	const template = useDocxTemplate(item, alt, canSaveCopy === true && !anon && !archive, onOpenFile)

	// The worker starts while the file downloads; a buffer already cached, or a failed download, starts none.
	// The editor lays out on this thread and needs no worker.
	useEffect(() => {
		if (downloading && !edit) {
			prewarmDocxWorker()
		}
	}, [downloading, edit])

	return (
		<PreviewGate result={result}>
			{ready => {
				// RTF never comes here: it always opens through its held document.
				const shown = format === "odt" ? "odt" : "docx"
				const standard = (): ReactNode =>
					isTextTemplate(item, ready.bytes) ? (
						<DocxTemplateAsText
							item={item}
							alt={alt}
							anon={anon}
						/>
					) : (
						<DocxPasswordBoundary
							item={item}
							bytes={ready.bytes}
							name={alt}
						>
							{(content, key, conversion) => {
								const context = { anon, archive, linked: isLinkedEmbedItem(item), origin }

								// A Word 97–2003 document is shown from its conversion, read-only.
								if (conversion !== null) {
									return (
										<DocxLegacyView
											item={item}
											conversion={conversion}
											canSaveCopy={canSaveCopy === true}
											onOpenFile={onOpenFile}
										>
											{legacy => (
												<DocxDocumentView
													content={content}
													alt={alt}
													format="docx"
													encrypted={undefined}
													legacy={legacy}
													context={context}
													macroBytes={ready.bytes}
												/>
											)}
										</DocxLegacyView>
									)
								}

								// Download as ▸ PDF: the file laid out again in the PDF worker; a protected one's password is asked and
								// checked against the file as stored, then protects the PDF.
								const pdf: DocxPdfExportTarget = {
									fileName: alt,
									source: () =>
										content.file === null
											? { kind: "file", bytes: ready.bytes }
											: { kind: "file", bytes: content.file, format: shown },
									encryptedFile: key === null ? undefined : ready.bytes
								}
								const viewer = (
									<DocxDocumentView
										content={content}
										alt={alt}
										format={shown}
										encrypted={key?.document.integrity}
										context={context}
										pdf={pdf}
										// A password-protected Word file is a compound file: no package to retype.
										template={key === null ? template : undefined}
										// Its decrypted package is held off the page: a copy is taken only to read a project it holds. An
										// ODT's project is in the file itself, which its translation leaves out.
										{...(key !== null && content.file === null
											? { macroBytes: () => key.document.take().then(taken => taken.bytes) }
											: shown === "odt"
												? { macroBytes: ready.bytes }
												: {})}
									/>
								)

								// An OpenDocument file edits through its held document (above); here it is only shown.
								if (!edit || editing === undefined || format === "odt") {
									return viewer
								}

								const editProps = {
									alt,
									template: key === null ? template : undefined,
									encryptedFile: key === null ? undefined : ready.bytes,
									writable: editing.writable,
									renamed: editing.renamed,
									onDirtyChange: editing.onDirtyChange,
									saveRef: editing.saveRef,
									onAutosave: editing.onAutosave,
									requestSave: editing.requestSave,
									fileUuid: item.data.uuid,
									viewer: () => viewer
								}

								// A password-protected document's editor takes its own copy and seals its saves with its key.
								return key === null || content.file !== null ? (
									<DocxEditView
										bytes={content.file ?? ready.bytes}
										{...editProps}
									/>
								) : (
									<DocxProtectedEditView
										document={key.document}
										{...editProps}
									/>
								)
							}}
						</DocxPasswordBoundary>
					)

				// An OpenDocument file is probed for a password where it is shown only: one without opens as any other.
				return format === "rtf" || format === "odt" ? (
					<RtfDocument
						item={item}
						name={alt}
						bytes={ready.bytes}
						edit={edit && editing !== undefined}
						format={format === "odt" ? "odt" : "rtf"}
						{...(format === "odt" ? { unopened: standard } : {})}
					>
						{rtf => {
							// An ODT's Basic project is in the file itself (a password-encrypted one's plain package is held where it
							// was opened, and copied out only to be read); an RTF document has none.
							const macroProject: DocxMacroProject = {
								host: "basic",
								present: rtf.macros,
								bytes: rtf.integrity === undefined ? ready.bytes : rtf.macroPackage
							}
							// Download as ▸ PDF: the package the viewer shows, laid out again in the PDF worker; a
							// password-encrypted file's password is asked and checked first, then protects the PDF.
							const pdf: DocxPdfExportTarget = {
								fileName: alt,
								source: () => ({ kind: "held", take: rtf.take, untranslated: rtf.untranslated }),
								...(rtf.integrity === undefined || rtf.checkPassword === undefined
									? {}
									: { encryptedFile: ready.bytes, checkPassword: rtf.checkPassword })
							}
							const viewer = (
								<DocxDocumentView
									content={rtf.content}
									alt={alt}
									format="docx"
									encrypted={rtf.integrity}
									context={{ anon, archive, linked: isLinkedEmbedItem(item), origin }}
									pdf={pdf}
									template={format === "odt" ? template : undefined}
									macroProject={macroProject}
								/>
							)

							return rtf.editing === undefined || editing === undefined ? (
								viewer
							) : (
								<DocxEditView
									bytes={rtf.editing.docx}
									macroProject={macroProject}
									// A consent to an ODT's macros is remembered under the file's uuid.
									fileUuid={item.data.uuid}
									backend={rtf.editing.backend}
									encryptionIntegrity={rtf.integrity}
									// A PDF asks for and checks the password and is protected with it; no unprotected copy.
									{...(rtf.integrity === undefined || rtf.checkPassword === undefined
										? {}
										: { encryptedFile: ready.bytes, checkPassword: rtf.checkPassword })}
									alt={alt}
									writable={editing.writable}
									renamed={editing.renamed}
									onDirtyChange={editing.onDirtyChange}
									saveRef={editing.saveRef}
									onAutosave={editing.onAutosave}
									// [Keep changes] after a macro run stores the file through it.
									requestSave={editing.requestSave}
									viewer={() => viewer}
									template={format === "odt" ? template : undefined}
								/>
							)
						}}
					</RtfDocument>
				) : (
					standard()
				)
			}}
		</PreviewGate>
	)
}

// What the read found about a `.dot`, recorded (the drive preview then shows it in the text viewer, editable as any
// text file there); meanwhile, and where nothing swaps the viewer (a public link, an archive), the text read-only.
function DocxTemplateAsText({ item, alt, anon }: { item: DriveItem; alt: string; anon: boolean }) {
	const uuid = item.data.uuid
	const name = alt
	const mime = driveItemMime(item)
	const size = item.data.size

	useEffect(() => {
		recordContentVerdict({ uuid, name, mime, size }, "notWordBinary", { memoryOnly: anon })
	}, [uuid, name, mime, size, anon])

	return (
		<TextViewer
			item={item}
			alt={alt}
		/>
	)
}

// What the file is before anything is shown: a zip opens at once; a compound file is probed for a password
// ([MS-OFFCRYPTO] §2.3.4) in the docx worker: refused (rights management, an unsupported scheme, damage), locked,
// or not an encrypted package at all: a Word 97–2003 document, converted in the docx worker (or refused with the
// reader's reason) and shown from the package it became. A Word 97–2003 document with a password to open asks for it
// (legacyLocked) and is converted again with it.
type Protection =
	| { readonly kind: "probing" }
	| { readonly kind: "converting" }
	| {
			readonly kind: "open"
			readonly content: DocxContent
			readonly key: DocxSessionKey | null
			readonly conversion: DocxConversionKey | null
	  }
	| { readonly kind: "refused"; readonly reason: DocxEncryptionRefusal }
	| { readonly kind: "legacyRefused"; readonly refusal: DocxLegacyRefusal }
	| { readonly kind: "legacyLocked" }
	| { readonly kind: "locked"; readonly locked: DocxLockedDocument }

function initial(bytes: Uint8Array): Protection {
	return isCompoundFile(bytes) ? { kind: "probing" } : { kind: "open", content: fileContent(bytes), key: null, conversion: null }
}

function protectionOf(opened: Exclude<DocxProtectedOpen, { kind: "aborted" }>): Protection {
	switch (opened.kind) {
		case "plain":
			return { kind: "converting" }
		case "refused":
			return { kind: "refused", reason: opened.reason }
		case "needsPassword":
			return { kind: "locked", locked: opened.locked }
	}
}

// The document behind its password, if it has one: the prompt in its place until it is given, then the viewer
// on the decrypted package where the worker holds it (or the editor on its own copy), released once the preview
// closes, whatever closes it (the overlay, a route change, a new version of the file, an error above). Reopening
// asks again.
function DocxPasswordBoundary({
	item,
	bytes,
	name,
	children
}: {
	item: DriveItem
	bytes: Uint8Array
	name: string
	children: (content: DocxContent, key: DocxSessionKey | null, conversion: DocxConversionKey | null) => ReactNode
}) {
	const { t } = useTranslation("preview")
	const [state, setState] = useState(() => ({ bytes, protection: initial(bytes) }))
	// Every document this preview unlocked and still holds: released when it unmounts, also one whose state
	// never committed.
	const [keys] = useState(() => new Set<DocxSessionKey>())
	// Every converted Word 97–2003 document this preview holds, likewise.
	const [conversions] = useState(() => new Set<DocxConversionKey>())
	let current = state

	if (state.bytes !== bytes) {
		current = { bytes, protection: initial(bytes) }
		setState(current)
	}

	const { protection } = current
	const probing = protection.kind === "probing"
	const converting = protection.kind === "converting"
	const key = protection.kind === "open" ? protection.key : null
	const conversion = protection.kind === "open" ? protection.conversion : null
	const locked = protection.kind === "locked" ? protection.locked : null

	useEffect(() => {
		if (!probing) {
			return
		}

		const controller = new AbortController()

		docxProtection.open(bytesSource(bytes), { signal: controller.signal }).then(
			opened => {
				if (opened.kind === "aborted" || controller.signal.aborted) {
					if (opened.kind === "needsPassword") {
						opened.locked.dispose()
					}

					return
				}

				const next = protectionOf(opened)

				setState(previous => (previous.bytes === bytes ? { bytes, protection: next } : previous))
			},
			(error: unknown) => {
				// Not one of the file's own verdicts (those resolve): the engine reads the file and says what it is.
				log.error("docx", "encryption probe failed", error)

				if (!controller.signal.aborted) {
					setState(previous =>
						previous.bytes === bytes
							? { bytes, protection: { kind: "open", content: fileContent(bytes), key: null, conversion: null } }
							: previous
					)
				}
			}
		)

		return () => {
			controller.abort()
		}
	}, [bytes, probing])

	// A compound file that is not an encrypted package: converted where the engine runs; the file's bytes are read
	// once and the package it becomes is held there.
	useEffect(() => {
		if (!converting) {
			return
		}

		const controller = new AbortController()

		docxLegacy.open(bytesSource(bytes), { signal: controller.signal }).then(
			opened => {
				if (opened.kind === "aborted" || controller.signal.aborted) {
					if (opened.kind === "converted") {
						opened.document.release()
					}

					return
				}

				if (opened.kind === "refused") {
					const next: Protection = legacyNeedsPassword(opened.refusal)
						? { kind: "legacyLocked" }
						: { kind: "legacyRefused", refusal: opened.refusal }

					setState(previous => (previous.bytes === bytes ? { bytes, protection: next } : previous))

					return
				}

				const held = docxConversionKey(opened.document)
				const content: DocxContent = { host: opened.document.host, bytes: opened.document.bytes, file: null }

				conversions.add(held)
				setState(previous =>
					previous.bytes === bytes ? { bytes, protection: { kind: "open", content, key: null, conversion: held } } : previous
				)
			},
			(error: unknown) => {
				log.error("docx", "converting a Word 97–2003 document failed", error)

				if (!controller.signal.aborted) {
					setState(previous =>
						previous.bytes === bytes
							? { bytes, protection: { kind: "legacyRefused", refusal: { reason: "corrupt" } } }
							: previous
					)
				}
			}
		)

		return () => {
			controller.abort()
		}
	}, [bytes, converting, conversions])

	useHeldDocument(conversion, conversions)

	// A locked file the prompt left without unlocking is dropped where the worker holds it, a turn later (a
	// remount in the same turn, React's Strict Mode check, keeps it).
	useEffect(() => {
		if (locked === null) {
			return
		}

		clearTimeout(disposals.get(locked))

		return () => {
			disposals.set(
				locked,
				setTimeout(() => {
					if (!unlockedLocks.has(locked)) {
						locked.dispose()
					}
				}, 0)
			)
		}
	}, [locked])

	useHeldDocument(key, keys)

	// The prompt for either kind of password; only how a password is tried differs.
	const passwordGate = (verify: (password: string, signal: AbortSignal) => Promise<PasswordVerdict>): ReactNode => (
		<DocxPasswordGate
			title={t("previewDocxPasswordTitle")}
			body={t("previewDocxPasswordBody", { name })}
			wrongMessage={t("previewDocxPasswordWrong")}
			label={t("previewDocxPasswordLabel")}
			submitLabel={t("previewDocxPasswordSubmit")}
			progressLabel={t("previewDocxPasswordUnlocking")}
			message={t("previewDocxNeedsPassword")}
			enterLabel={t("previewDocxEnterPassword")}
			verify={verify}
		/>
	)

	switch (protection.kind) {
		case "probing":
		case "converting":
			return <PreviewLoading />
		case "legacyRefused":
			return (
				<PreviewUnsupportedState
					item={item}
					message={t(legacyRefusalKey(protection.refusal))}
				/>
			)
		case "refused":
			return (
				<PreviewUnsupportedState
					item={item}
					message={t(docxRefusalKey(protection.reason))}
				/>
			)
		case "legacyLocked": {
			// Each try converts the file again with the password in the worker; nothing is kept between tries.
			const verify = async (password: string, signal: AbortSignal): Promise<PasswordVerdict> => {
				const opened = await docxLegacy.open(bytesSource(bytes), { signal, password }).catch((error: unknown) => {
					log.error("docx", "opening an encrypted Word 97–2003 document failed", error)

					return { kind: "refused", refusal: { reason: "corrupt" } } as const
				})

				if (opened.kind === "aborted") {
					return "aborted"
				}

				if (opened.kind === "refused") {
					if (opened.refusal.reason === "wrongPassword") {
						return "wrong"
					}

					// The password verified, then the file could not be read: no prompt helps.
					setState(previous =>
						previous.bytes === bytes ? { bytes, protection: { kind: "legacyRefused", refusal: opened.refusal } } : previous
					)

					return "aborted"
				}

				if (signal.aborted) {
					opened.document.release()

					return "aborted"
				}

				const held = docxConversionKey(opened.document)
				const content: DocxContent = { host: opened.document.host, bytes: opened.document.bytes, file: null }

				conversions.add(held)
				setState(previous =>
					previous.bytes === bytes ? { bytes, protection: { kind: "open", content, key: null, conversion: held } } : previous
				)

				return "accepted"
			}

			return passwordGate(verify)
		}
		case "locked": {
			const lockedDocument = protection.locked
			const verify = async (password: string, signal: AbortSignal): Promise<PasswordVerdict> => {
				const result = await lockedDocument.unlock(password, { signal })

				if (!result.ok) {
					const { reason } = result

					if (reason === "wrongPassword") {
						return "wrong"
					}

					// The password verified, then the package failed its integrity check: no prompt helps.
					if (reason !== "aborted") {
						setState(previous => (previous.bytes === bytes ? { bytes, protection: { kind: "refused", reason } } : previous))
					}

					return "aborted"
				}

				unlockedLocks.add(lockedDocument)

				// The prompt went (closed, a new version, the preview unmounted): nothing holds the document.
				if (signal.aborted) {
					result.document.release()

					return "aborted"
				}

				const unlocked = docxSessionKey(result.document)
				const content: DocxContent = { host: result.document.host, bytes: result.document.bytes, file: null }

				keys.add(unlocked)
				setState(previous =>
					previous.bytes === bytes ? { bytes, protection: { kind: "open", content, key: unlocked, conversion: null } } : previous
				)

				return "accepted"
			}

			return passwordGate(verify)
		}
		case "open":
			return children(protection.content, key, conversion)
	}
}

// Holds the document `current` while it is shown and drops it once it is not; every document in `all` (also one
// whose state never committed) is dropped when the preview unmounts.
function useHeldDocument<T>(current: HeldDocument<T> | null, all: Set<HeldDocument<T>>): void {
	useEffect(() => {
		if (current === null) {
			return
		}

		all.add(current)
		current.hold()

		return () => {
			all.delete(current)
			current.drop()
		}
	}, [current, all])

	useEffect(
		() => () => {
			for (const held of all) {
				held.drop()
			}
		},
		[all]
	)
}

// Locked files whose unlock succeeded: their dispose would release the unlocked document (the same hold).
const unlockedLocks = new WeakSet<DocxLockedDocument>()
// Locked files about to be dropped (their preview let go of them).
const disposals = new WeakMap<DocxLockedDocument, ReturnType<typeof setTimeout>>()

interface Opened {
	content: DocxContent
	mode: DocxMarkupMode
	// Show Markup's (kept while a markup mode opens the document again).
	filter: DocxMarkupFilter
	source: DocxSource
}

// A Word 97–2003 document shown from its conversion, with Save as .docx (Save as .docm when the conversion kept its VBA
// project): a copy of the converted package uploaded beside the file (the existing copy-name rule), then shown in this
// preview's place.
function DocxLegacyView({
	item,
	conversion,
	canSaveCopy,
	onOpenFile,
	children
}: {
	item: DriveItem
	conversion: DocxConversionKey
	canSaveCopy: boolean
	onOpenFile: ((item: DriveItem) => void) | undefined
	children: (legacy: DocxLegacyInfo) => ReactNode
}) {
	const { t } = useTranslation(["preview", "common"])
	const [asked, setAsked] = useState(false)
	const [saving, setSaving] = useState(false)
	const macros = conversion.document.macros
	const failedKey = macros ? "previewDocxSaveAsDocmFailed" : "previewDocxSaveAsDocxFailed"
	const save = async (): Promise<void> => {
		const bytes = await conversion.document.take().catch((e: unknown) => {
			log.error("docx", "taking the converted package failed", e)

			return null
		})

		if (bytes === null) {
			toast.error(t(failedKey))

			return
		}

		const outcome = await uploadConvertedCopy(item, bytes, macros ? "docm" : "docx").catch((e: unknown) => {
			log.error("docx", "uploading the converted copy failed", e)

			return { status: "error", dto: null } as const
		})

		if (outcome.status === "error") {
			toast.error(outcome.dto === null ? t(failedKey) : errorLabel(outcome.dto))

			return
		}

		toast.success(t("previewDocxSavedAsDocx", { name: outcome.name }))
		onOpenFile?.(outcome.item)
	}

	return (
		<>
			{children({
				notConverted: conversion.document.notConverted,
				macros,
				onSaveAs: canSaveCopy
					? () => {
							if (!refuseOffline()) {
								setAsked(true)
							}
						}
					: undefined
			})}
			{canSaveCopy ? (
				<ConfirmDialog
					open={asked}
					pending={saving}
					title={t(macros ? "previewDocxSaveAsDocmTitle" : "previewDocxSaveAsDocxTitle")}
					body={[
						t(macros ? "previewDocxSaveAsDocmBody" : "previewDocxSaveAsDocxBody"),
						...(conversion.document.decrypted ? [t("previewDocxSaveAsDocxUnencrypted")] : []),
						...(conversion.document.notConverted.some(item => item.kind === "passwordProtection")
							? [t("previewDocxSaveAsDocxNoPassword")]
							: []),
						...(conversion.document.notConverted.some(item => item.kind === "macros")
							? [t("previewDocxSaveAsDocxNoMacros")]
							: []),
						...(conversion.document.notConverted.some(item => item.kind === "macroSignature")
							? [t("previewDocxSaveAsDocmUnsigned")]
							: []),
						...(conversion.document.notConverted.some(item => item.kind === "macroSignaturePartial")
							? [t("previewDocxSaveAsDocmPartlySigned")]
							: []),
						...(conversion.document.notConverted.some(item => item.kind === "autoText")
							? [t("previewDocxSaveAsDocxNoAutoText")]
							: [])
					].join(" ")}
					confirmLabel={t(macros ? "previewDocxSaveAsDocm" : "previewDocxSaveAsDocx")}
					cancelLabel={t("common:cancel")}
					onOpenChange={setAsked}
					onConfirm={() => {
						if (refuseOffline()) {
							setAsked(false)

							return
						}

						setSaving(true)
						void save().finally(() => {
							setSaving(false)
							setAsked(false)
						})
					}}
				/>
			) : null}
		</>
	)
}

// New document from template on a .dotx, .dotm or .ott, Save as template on a .docx, .docm or .odt: a copy of the saved
// file beside it (the copy-name rule). A new document opens in this preview's place, asking first about edits made while
// it was uploaded (previewReplace.ts); a template saved is only named.
// Offered where a copy can be saved beside the file (`canSave`).
function useDocxTemplate(
	item: DriveItem,
	name: string,
	canSave: boolean,
	onOpenFile: ((item: DriveItem) => void) | undefined
): DocxTemplateControl | undefined {
	const { t } = useTranslation("preview")
	const replace = usePreviewReplace()
	const [pending, setPending] = useState(false)
	const action = canSave ? docxTemplateAction(name) : undefined

	if (action === undefined) {
		return undefined
	}

	const failed = action === "fromTemplate" ? "previewDocxNewFromTemplateFailed" : "previewDocxSaveAsTemplateFailed"

	const run = (open: ((made: DriveItem) => void) | undefined, settled?: () => void): void => {
		// Again: the question about unsaved edits may have come between.
		if (refuseOffline()) {
			settled?.()

			return
		}

		setPending(true)
		void runDocxTemplateAction(item, action)
			.catch((e: unknown) => {
				log.error("docx", action === "fromTemplate" ? "new document from template failed" : "save as template failed", e)

				return { status: "error", dto: null } as const
			})
			.then(outcome => {
				if (outcome.status === "error") {
					toast.error(outcome.dto === null ? t(failed) : errorLabel(outcome.dto))

					return
				}

				if (action === "fromTemplate") {
					toast.success(t("previewDocxCreatedFromTemplate", { name: outcome.name }))
					open?.(outcome.item)
				} else {
					toast.success(t("previewDocxSavedAsTemplate", { name: outcome.name }))
				}
			})
			.finally(() => {
				setPending(false)
				settled?.()
			})
	}

	return {
		action,
		pending,
		onSelect: () => {
			if (refuseOffline()) {
				return
			}

			if (action === "fromTemplate" && replace !== undefined) {
				replace(run)
			} else {
				run(onOpenFile)
			}
		}
	}
}

function DocxDocumentView({
	content,
	alt,
	format,
	encrypted,
	legacy,
	context,
	pdf,
	template,
	macroBytes,
	macroProject
}: {
	content: DocxContent
	alt: string
	format: "docx" | "odt"
	// Opened with its password, and whether its integrity was verified (the badge says so).
	encrypted: PasswordIntegrity | undefined
	// Shown from a Word 97–2003 document's conversion.
	legacy?: DocxLegacyInfo
	context: DocxOpenContext
	// Download as ▸ PDF (absent: not offered).
	pdf?: DocxPdfExportTarget
	// New document from template or Save as template (absent: not offered).
	template?: DocxTemplateControl | undefined
	// The file its macros are read from, when not the content's own (a Word 97–2003 document shown from its conversion,
	// a password-protected file's decrypted package).
	macroBytes?: DocxMacroBytes
	// Where its macros are when the content is a translation that leaves them out (an ODT held where it was opened).
	macroProject?: DocxMacroProject
}) {
	const { t } = useTranslation("preview")
	// A retry, or a markup mode laid out differently, opens the same content again under a fresh source (a new
	// document on the shared worker).
	// Opened in the device's markup (Settings, Office).
	const [openedWith] = useState(() => officeViewSettings().markup)
	const [opened, setOpened] = useState<Opened>(() => ({
		content,
		mode: openedWith,
		filter: DOCX_MARKUP_FILTER_ALL,
		source: sourceFor(content, openedWith, format, DOCX_MARKUP_FILTER_ALL)
	}))
	let current = opened

	if (opened.content !== content) {
		current = {
			content,
			mode: openedWith,
			filter: DOCX_MARKUP_FILTER_ALL,
			source: sourceFor(content, openedWith, format, DOCX_MARKUP_FILTER_ALL)
		}
		setOpened(current)
	}

	const document = useDocxDocument(current.source)
	// The content has comments or tracked changes (kept while a markup mode opens it again, whose counts come anew).
	const [reviewed, setReviewed] = useState<{ readonly content: DocxContent; readonly reviewed: boolean } | null>(null)
	const info = document.info

	if (info !== undefined && reviewed?.content !== content) {
		setReviewed({ content, reviewed: (info.comments ?? 0) + (info.revisions ?? 0) > 0 })
	}

	const mode = current.mode
	const filter = current.filter
	// Download as ▸ PDF: the file in the Final view, or with markup as the mode and Show Markup lay it out.
	const pdfExport = useDocxPdfExport(
		pdf === undefined
			? null
			: reviewed?.content === content && reviewed.reviewed
				? { ...pdf, markup: () => mode, markupFilter: () => (markupFilterAll(filter) ? undefined : filter) }
				: pdf
	)
	const failure = docxFailure(document, content.bytes.size)
	// A decrypted package is not on the page: docx-preview has nothing to read.
	const file = failure?.fallback === true && format === "docx" ? content.file : null
	const detail = failure?.detail

	useEffect(() => {
		if (detail !== undefined) {
			log.warn(
				"docx",
				file !== null
					? "Engine failed, showing docx-preview instead:"
					: content.file === null
						? "Engine failed on a decrypted package:"
						: "Engine failed, too large for docx-preview:",
				detail
			)
		}
	}, [detail, file, content.file])

	if (file !== null) {
		return (
			<DocxPreviewFallback
				bytes={file}
				alt={alt}
			/>
		)
	}

	if (document.status === "error") {
		return (
			<PreviewErrorState
				message={t(docxErrorKey(document.error?.reason))}
				onRetry={() => {
					setOpened({
						content,
						mode: current.mode,
						filter: current.filter,
						source: sourceFor(content, current.mode, format, current.filter)
					})
				}}
			/>
		)
	}

	return (
		<DocxPageList
			document={document}
			alt={alt}
			mode={current.mode}
			onModeChange={mode => {
				if (mode === current.mode) {
					return
				}

				// Modes that lay out the same view keep the open document.
				setOpened(
					markupInfo(mode).view === markupInfo(current.mode).view
						? { ...current, mode }
						: { content, mode, filter: current.filter, source: sourceFor(content, mode, format, current.filter) }
				)
			}}
			filter={current.filter}
			onFilterChange={next => {
				// Marks the Markup view lays out differently: the document opened again.
				setOpened(
					filterRelays(markupInfo(current.mode), current.filter, next)
						? { content, mode: current.mode, filter: next, source: sourceFor(content, current.mode, format, next) }
						: { ...current, filter: next }
				)
			}}
			encrypted={encrypted}
			legacy={legacy}
			context={context}
			macroProject={
				macroProject ?? {
					host: format === "odt" ? "basic" : "word",
					present: false,
					bytes: macroBytes ?? content.file
				}
			}
			macroFromInfo={macroProject === undefined}
			fileMenu={
				pdfExport.onDownloadPdf === undefined && template === undefined ? undefined : (
					<DocxFileMenu
						onDownloadPdf={pdfExport.onDownloadPdf}
						pdfProtected={pdfExport.pdfProtected}
						template={template === undefined ? undefined : { ...template, blocked: false }}
					/>
				)
			}
			prompt={pdfExport.prompt}
		/>
	)
}

// What the document says about itself once opened, kept while a markup mode opens it again (the facts do
// not change with the view).
interface Facts {
	gate: readonly DocxGateReason[]
	comments: number
	revisions: number
	formatting: number
}

function DocxPageList({
	document,
	alt,
	mode,
	onModeChange,
	filter,
	onFilterChange,
	encrypted,
	legacy,
	context,
	macroProject,
	macroFromInfo,
	fileMenu,
	prompt
}: {
	document: DocxDocument
	alt: string
	mode: DocxMarkupMode
	onModeChange: (mode: DocxMarkupMode) => void
	filter: DocxMarkupFilter
	onFilterChange: (filter: DocxMarkupFilter) => void
	encrypted: PasswordIntegrity | undefined
	legacy: DocxLegacyInfo | undefined
	context: DocxOpenContext
	// Where its macros are read from (bytes null when there is none to read) and the model they load with.
	macroProject: DocxMacroProject
	// Whether the document's reader says if it has a project (else `macroProject.present` does).
	macroFromInfo: boolean
	// The File menu (Download as) and the password prompt a protected document's PDF asks first.
	fileMenu: ReactNode
	prompt: ReactNode
}) {
	const { t } = useTranslation("preview")
	const [wrapper, setWrapper] = useState<HTMLDivElement | null>(null)
	const rootRef = useRef<HTMLDivElement | null>(null)
	const { width } = useElementSize(wrapper)
	const [facts, setFacts] = useState<Facts | null>(null)
	const info = document.info

	if (info !== undefined && facts === null) {
		setFacts({ gate: info.gate, comments: info.comments ?? 0, revisions: info.revisions ?? 0, formatting: info.formatting ?? 0 })
	}

	// Macros are shown here (the banner and View code), never run: a view has no editing session to run them on. The
	// file is read for them only once the reader found a project (a Word 97–2003 document's conversion that kept one).
	const [macroSource] = useState(() => new DocxMacroSource(macroProject.bytes))
	const macroFact = macroFromInfo ? legacy?.macros === true || info?.project === true : macroProject.present
	const macros = useMacroDocument({
		projectHost: macroProject.host,
		fileName: alt,
		fileUuid: null,
		read: macroSource.read,
		adapter: undefined
	})

	useEffect(() => {
		if (!macroFromInfo || info !== undefined || legacy !== undefined) {
			macroSource.facts(macroFact)
		}
	}, [info, legacy, macroFact, macroSource, macroFromInfo])

	const reviewed = facts !== null && facts.comments + facts.revisions > 0
	const markup = markupInfo(mode)
	const annotations = useDocxAnnotations(document, reviewed)
	const shownFilter = markupFilterAll(filter) ? undefined : filter
	const index = annotations === undefined ? undefined : indexAnnotations(annotations, shownFilter)
	// The column is kept from the start by what the document counts, so the pages do not shrink once the
	// annotations arrive; then only where something will stand in it.
	const column =
		annotations === undefined
			? (markup.comments && (facts?.comments ?? 0) > 0) || (markup.formatting && (facts?.formatting ?? 0) > 0)
			: hasBalloons(annotations, markup, shownFilter)
	const aside = column && balloonsFit(width) ? BALLOON_COLUMN_WIDTH : 0
	const viewer = useDocxViewer(document, { gap: PAGE_GAP, aside })
	const { state, dispatch } = viewer
	// The text selected in the pages' text layer.
	const [selection] = useState(elementSelection)

	useEffect(() => {
		selection.attach(wrapper)
	}, [selection, wrapper])

	// The laid-out pages' text, as the viewer holds them (nothing is read again).
	usePublishPreviewDocument(
		document.pages.length === 0
			? null
			: {
					kind: "docx",
					position: { page: state.page + 1, pages: state.pageCount },
					selection: selection.reader,
					editable: false,
					reader: docxDocumentReader(document)
				}
	)

	const dispatchRef = useLatestRef(dispatch)
	const [active, setActive] = useState<DocxBalloonKey | null>(null)
	const [findFocus, setFindFocus] = useState(0)
	// The page in view when a markup mode opens the document again (a new session): shown again once the
	// new layout has it.
	const restoreRef = useRef<{ from: unknown; page: number } | null>(null)
	const session = document.session
	const linkGate = useTrustedLinkGate()

	// Links are judged when clicked (never when painted): http(s) and mailto open in a new tab with no opener
	// or referrer, inside the click's user activation so no popup blocker interferes, once a web link's
	// domain is trusted (asked once per domain); anything else is ignored.
	const openLink = linkActivator({
		allow: isSafeAbsoluteHref,
		open: href => {
			if (!linkGate.intercept(href)) {
				window.open(href, "_blank", "noopener,noreferrer")
			}
		}
	})

	useEffect(() => {
		const restore = restoreRef.current

		if (restore === null || session === undefined || restore.from === session) {
			return
		}

		if (document.status === "ready" || document.pages.length > restore.page) {
			restoreRef.current = null
			dispatch({ type: "page.goto", page: Math.min(restore.page, Math.max(0, document.pageCount - 1)) })
		}
	}, [session, document.status, document.pages.length, document.pageCount, dispatch])

	// Ctrl/Cmd+wheel zooms (a native non-passive listener: React registers wheel passively, so it could
	// not stop the browser's own page zoom); a plain wheel scrolls.
	useEffect(() => {
		if (wrapper === null) {
			return
		}

		const onWheel = (event: WheelEvent): void => {
			if (!event.ctrlKey && !event.metaKey) {
				return
			}

			event.preventDefault()
			// Relative, so events faster than renders add up.
			dispatchRef.current({ type: "zoom.by", delta: -event.deltaY * WHEEL_SENSITIVITY })
		}

		wrapper.addEventListener("wheel", onWheel, { passive: false })

		return () => {
			wrapper.removeEventListener("wheel", onWheel)
		}
	}, [wrapper, dispatchRef])

	// Find opens for keys pressed in the layer the document is shown in (the preview overlay, or the page of
	// a public link), never for one over it.
	useAction(
		"editor.find",
		keyboardEvent => {
			const root = rootRef.current

			if (root === null) {
				return
			}

			if (!keyForEditor(root, keyboardEvent.target)) {
				return
			}

			keyboardEvent.preventDefault()

			if (state.find.open) {
				setFindFocus(focus => focus + 1)
			} else {
				dispatch({ type: "find.open" })
			}
		},
		IN_EDITORS,
		[state.find.open, dispatch]
	)

	// The Word editor's zoom and Go To keys, in the same layer; preventDefault only once the key is taken.
	const pageField = usePageField()
	const layerKey = (keyboardEvent: KeyboardEvent): boolean => {
		const root = rootRef.current

		if (root === null || !keyForEditor(root, keyboardEvent.target)) {
			return false
		}

		keyboardEvent.preventDefault()

		return true
	}

	useAction(
		"docx.zoomIn",
		keyboardEvent => {
			if (layerKey(keyboardEvent)) {
				dispatch({ type: "zoom.in" })
			}
		},
		IN_EDITORS,
		[dispatch]
	)
	useAction(
		"docx.zoomOut",
		keyboardEvent => {
			if (layerKey(keyboardEvent)) {
				dispatch({ type: "zoom.out" })
			}
		},
		IN_EDITORS,
		[dispatch]
	)
	useAction(
		"docx.zoomReset",
		keyboardEvent => {
			if (layerKey(keyboardEvent)) {
				dispatch({ type: "zoom.set", zoom: 1 })
			}
		},
		IN_EDITORS,
		[dispatch]
	)
	// Go To: the page number field, where a number and Enter go to that page. A key the find bar took stays its own
	// (Ctrl+G is Find next too); a key that types text is always cancelled by useAction itself.
	useAction(
		"docx.goTo",
		keyboardEvent => {
			const taken = keyboardEvent.defaultPrevented && !producesTextInput(keyboardEvent)

			if (!taken && layerKey(keyboardEvent)) {
				// Find stands in the field's place.
				if (state.find.open) {
					dispatch({ type: "find.close" })
				}

				pageField.focus()
			}
		},
		IN_EDITORS
	)

	const focusPages = (): void => {
		wrapper?.querySelector<HTMLElement>(".fo-docx-pages")?.focus()
	}

	// F6 pressed elsewhere in the viewer's layer (focus left on the preview overlay itself after a click, as Safari and
	// macOS Firefox do).
	useEditorLayerKeys(rootRef, (event, root) => {
		onCommandBarF6(event, root, focusPages)
	})

	return (
		<div
			ref={rootRef}
			className="flex size-full flex-col"
			onKeyDownCapture={event => {
				onRibbonEscape(event, event.currentTarget, focusPages, "capture")
			}}
			onKeyDown={event => {
				if (!onRibbonEscape(event, event.currentTarget, focusPages, "bubble"))
					onCommandBarF6(event, event.currentTarget, focusPages)
			}}
		>
			<DocxToolbar
				state={state}
				dispatch={dispatch}
				markup={reviewed ? mode : null}
				markupFilter={
					reviewed && annotations !== undefined
						? {
								filter,
								reviewers: markupReviewers(annotations.authors, annotationsUnnamed(annotations)),
								onChange: next => {
									setActive(null)

									if (filterRelays(markup, filter, next)) {
										restoreRef.current = { from: session, page: state.page }
									}

									onFilterChange(next)
								}
							}
						: undefined
				}
				onMarkupChange={next => {
					setActive(null)

					if (markupInfo(next).view !== markup.view) {
						restoreRef.current = { from: session, page: state.page }
					}

					onModeChange(next)
				}}
				viewOnly={facts === null || legacy !== undefined ? [] : viewOnlyReasons(facts.gate, context)}
				encrypted={encrypted}
				fileMenu={fileMenu}
				legacy={legacy}
				findFocus={findFocus}
				onFindClosed={() => {
					wrapper?.querySelector<HTMLElement>(".fo-docx-pages")?.focus()
				}}
				pageInputRef={pageField.ref}
			/>
			{macros.banner}
			{macros.dialogs}
			<div
				ref={setWrapper}
				className="relative min-h-0 flex-1"
			>
				<DocxPages
					{...viewer.pages}
					className="size-full select-text"
					label={alt}
					pageLabel={(page, total) => t("previewDocxPageIndicator", { current: page + 1, total })}
					objectLabels={{ checkbox: t("previewDocxCheckBox") }}
					onLinkActivate={openLink}
					{...(annotations === undefined || index === undefined || !reviewed
						? {}
						: {
								overlay: frames => (
									<DocxAnnotationLayer
										annotations={annotations}
										index={index}
										markup={markup}
										frames={frames}
										pages={document.pages}
										zoom={state.zoom}
										asideWidth={aside}
										active={active}
										onActivate={setActive}
									/>
								)
							})}
				/>
				{document.status === "loading" ? (
					<LoadingState
						size="lg"
						className="absolute inset-0 text-inherit"
					/>
				) : null}
			</div>
			{linkGate.dialog}
			{prompt}
		</div>
	)
}
