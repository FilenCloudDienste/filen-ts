import { useDeferredValue, useEffect, useId, useRef, useState, useSyncExternalStore, type ReactNode, type RefObject } from "react"
import { useTranslation } from "react-i18next"
import { toast } from "sonner"
import { bytesSource } from "@filen/office/core/opc"
import {
	STORY_FIND_LIMIT,
	docxFontList,
	documentProtectionOf,
	formattingRestricted,
	findInStories,
	isWriteCommand,
	loadedSources,
	protectionAvailable,
	protectionOf,
	setDocumentProtection,
	replaceAll,
	replaceMatches,
	selectMatch,
	DEFAULT_CELL_BORDER,
	type DocxCellBorder,
	type DocxEditStrings,
	type DocxEditorCommand,
	type DocxEditorCommandType,
	type DocxFontChoice,
	type DocxWriteProtection,
	type DocumentMatch,
	type DocxFindSyntax,
	type ReplaceAllResult,
	type StoryFindOptions,
	type StorySearch,
	writeProtectionOf
} from "@filen/office/core/docx/edit"
import {
	commandHeldOf,
	docxKeyFor,
	docxLinkAt,
	pageSetupSupportOf,
	paragraphBorderSidesOf,
	sectionBreaksOf,
	tableCellEdgeOf,
	type DocxLinkAt,
	type PagedEditor
} from "@filen/office/core/docx/paged"
import type { SpellingIssue, SpellingMark } from "@filen/office/core/docx/spelling"
import { DocxSpelling } from "@filen/office/core/docx/spelling"
import { DocxSaveError } from "@filen/office/core/docx/write"
import {
	canZoomIn,
	canZoomOut,
	clampZoom,
	fitWidthZoom,
	markupInfo,
	stepZoom,
	type DocxMarkupMode,
	type DocxUnlockedDocument
} from "@filen/office/dom/docx"
import type { DocxEditingHost, DocxSealer } from "@filen/office/dom/docx/editing"
import type { DocxSaveNotice } from "@filen/office/dom/docx/save"
import { isImeKeydown, parseCombo } from "@filen/shared/keymap"
import { useDocxDocument, type DocxSource } from "@filen/office/react/docx"
import {
	DocxEditor,
	plainText,
	useDocxEditor,
	type DocxEditorHandle,
	type DocxEditorInteractions,
	type DocxMarkLabels,
	type DocxObjectPress,
	type DocxPageOverlay,
	type DocxReadingLabels
} from "@filen/office/react/docx/editor"
import "@filen/office/css/docx.css"
import "@filen/office/css/docx-objects.css"
import "@filen/office/css/docx-reflow.css"
import { DOCX_FONT_URLS } from "@/features/preview/lib/docxEngine"
import { readEditorClipboard, writeEditorClipboard } from "@/features/preview/lib/docxClipboard"
import { useDocxKeyBindings } from "@/features/preview/lib/docxKeymap"
import { FormatSaveError } from "@/features/preview/lib/rtfEditing"
import {
	docxEditingHost,
	takeProtectedDocument,
	writeDocx,
	type DocxEditingBackend,
	type DocxSaveSnapshot,
	type DocxTakenSession
} from "@/features/preview/lib/docxEditing"
import {
	editorMarkupView,
	featureEditable,
	editorMarks,
	featureLanded,
	editorViewOnlyReasons,
	firstStoryMatchFrom,
	hostKeyAction,
	markupRelayout,
	objectInteractions,
	replaceAllStoriesToast,
	shownMarkup,
	sameToolbarSnapshot,
	stepMatch,
	storyMatchRange,
	docxEditStrings,
	themeSwatches,
	type DocxInputRequest,
	type DocxPainterState,
	type DocxSurface,
	type DocxSwatch
} from "@/features/preview/components/docxEditor.logic"
import {
	FIND_CLOSED,
	closedFind,
	findQueryInvalid,
	findSeed,
	openedFind,
	wheelZoom,
	type FindState
} from "@/features/preview/components/docxEditorFind.logic"
import { useDocxLinkFollow } from "@/features/preview/components/docxEditorLinks"
import { commandNeedsAuthor } from "@/features/preview/components/docxAuthorGate.logic"
import { createDocxPageStore } from "@/features/preview/components/docxGoTo.logic"
import { useDocxAuthorGate } from "@/features/preview/components/docxAuthorGate"
import { DocxCommentPopover } from "@/features/preview/components/docxCommentPopover"
import { DocxContextCommands } from "@/features/preview/components/docxContextMenu"
import { DocxEditToolbar, type DocxRibbonClipboard } from "@/features/preview/components/docxEditToolbar"
import { DocxFileMenu, type DocxTemplateControl } from "@/features/preview/components/docxFileMenu"
import { coarsePointer } from "@/features/office/components/ribbon/phoneMedia"
import { onRibbonEscape, pressedIn, ribbonLanding } from "@/features/office/components/ribbon/ribbonFocus"
import { useDocxPdfExport } from "@/features/preview/hooks/useDocxPdfExport"
import { editedFile } from "@/features/preview/lib/docxLiveFile"
import type { LiveFile } from "@/features/drive/lib/downloadAs"
import type { PasswordIntegrity } from "@/features/preview/components/docxToolbar"
import { DocxEquationPopover } from "@/features/preview/components/docxEquationPopover"
import { DocxFieldChip } from "@/features/preview/components/docxFieldChip"
import { DocxFormControls } from "@/features/preview/components/docxFormControls"
import { DocxParagraphDialog } from "@/features/preview/components/docxFormatControls"
import { DocxNumberingValueDialog } from "@/features/preview/components/docxListMenus"
import { DocxListDefineDialog } from "@/features/preview/components/docxListDefine"
import { DocxTabsDialog } from "@/features/preview/components/docxTabsDialog"
import { DocxRulers } from "@/features/preview/components/docxRuler"
import { DocxLanguageDialog } from "@/features/preview/components/docxLanguageDialog"
import { DocxFontDialog } from "@/features/preview/components/docxFontDialog"
import { DocxHeaderChip } from "@/features/preview/components/docxHeaderChip"
import { DocxLayoutBusy } from "@/features/preview/components/docxLayoutBusy"
import { DocxPageSetupDialog } from "@/features/preview/components/docxPageSetupDialog"
import { DocxWatermarkDialog } from "@/features/preview/components/docxWatermarkDialog"
import { DocxTableBorderDrag } from "@/features/preview/components/docxTableBorderDrag"
import { DocxTableConvertDialog, DocxTableFormulaDialog, DocxTableSortDialog } from "@/features/preview/components/docxTableDialogs"
import { DocxTablePropertiesDialog, DocxTableSplitDialog, type DocxTableBorderTools } from "@/features/preview/components/docxTableMenu"
import { useDocxImageInsert } from "@/features/preview/components/docxImageInsert"
import { useReflowMode } from "@/features/preview/components/docxReflow.logic"
import { reviewView } from "@/features/preview/components/docxReview.logic"
import { setDocxFormattingMarks, useDocxFormattingMarks } from "@/features/preview/lib/docxFormattingMarks"
import { DocxWriteProtectionBar } from "@/features/preview/components/docxWriteProtection"
import type { DocxProtectionControls } from "@/features/preview/components/docxRestrictEditing"
import { DocxNavigationPane } from "@/features/preview/components/docxNavigationPane"
import { DocxStylesPane } from "@/features/preview/components/docxStyles"
import { useDocxStyleList } from "@/features/preview/components/docxStyles.logic"
import { DocxMiniToolbar, type DocxMiniToolbarRequest } from "@/features/preview/components/docxMiniToolbar"
import { mouseContextMenu } from "@/features/preview/components/docxMiniToolbar.logic"
import {
	NAVIGATION_CLOSED,
	openedNavigation,
	seededFind,
	type DocxNavigationState
} from "@/features/preview/components/docxNavigation.logic"
import { DocxWordCountDialog } from "@/features/preview/components/docxWordCount"
import { createDocxWordCountStore, editorCountSource, type DocxWordCountStore } from "@/features/preview/components/docxWordCount.logic"
import { browserSpeechEngine, createDocxReadAloud, readAloudParagraphs } from "@/features/preview/components/docxReadAloud.logic"
import { DocxReflowSurface } from "@/features/preview/components/docxReflowSurface"
import { DocxDrawingPress, DocxObjectHandles } from "@/features/preview/components/docxObjectHandles"
import { onCommentEscape } from "@/features/preview/components/docxReviewDrafts.logic"
import { DocxReviewLayer, DocxReviewPageOverlay } from "@/features/preview/components/docxReviewLayer"
import { BALLOON_COLUMN_WIDTH, balloonsFit, type DocxFindControls } from "@/features/preview/components/docxViewer.logic"
import { DocxTouchSelection } from "@/features/preview/components/docxTouchSelection"
import { SaveRefusedError } from "@/features/drive/lib/previewSave.logic"
import { defaultSpellingLanguage, documentSpellingChecker } from "@/features/spellcheck/lib/spellcheck"
import { loadOfficeSettings, saveOfficeAutosave, useOfficeSettings } from "@/features/office/lib/officeSettings"
import { officeViewSettings, setOfficeViewSettings, useOfficeViewSettings } from "@/features/office/lib/officeViewSettings"
import { officeChartText } from "@/features/office/lib/chartText"
import { createListenerSet } from "@/lib/listenerSet"
import { E2E_AUTOSAVE_OFF } from "@/features/office/lib/officeAutosave"
import { assertSealedUpload, type SealedUpload } from "@/features/office/lib/sealedUpload"
import { useMacroDocument } from "@/features/office/macros/useMacroDocument"
import {
	DocxMacroHost,
	DocxMacroSource,
	docxMacroButtonPress,
	docxMacroDrawingPress,
	macroButtonReference,
	type DocxMacroProject
} from "@/features/preview/lib/docxMacroHost"
import { LoadingState } from "@/components/loadingState"
import { ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuSeparator, ContextMenuTrigger } from "@/components/ui/context-menu"
import { MenuShortcut } from "@/components/ui/menuShortcut"
import { desktopBridge } from "@/lib/desktop"
import { keyForEditor } from "@/lib/keymap/dialogGuard"
import { useEditorLayerKeys } from "@/lib/keymap/editorLayerKeys"
import { isMacPlatform } from "@/lib/keymap/kbd.logic"
import { IN_EDITORS, IN_EDITORS_AND_FIELDS, useAction } from "@/lib/keymap/useAction"
import { docxTransform } from "@/features/preview/lib/docxTransformHost"
import { DocxEditDocument } from "@/features/preview/components/docxEditDocument"
import type { TransformSelection } from "@/features/assistant/transform/host"
import { useTransformOffered } from "@/features/assistant/store/useAssistantOnDevice"
import { TransformMenu, TransformSubmenu } from "@/features/assistant/transform/transformMenu"
import { CONTEXT_MENU_PARTS, type TransformPick } from "@/features/assistant/transform/transformMenuParts"
import { TransformPopover, type TransformRequest } from "@/features/assistant/transform/transformPopover"
import { log } from "@/lib/log"
import { useElementSize } from "@/lib/useElementSize"
import { useIsOnline } from "@/lib/useIsOnline"
import { useLatestRef } from "@/lib/useLatestRef"
import { chordText } from "@/lib/keymap/keyText"
import { useKeyboardLayout } from "@/lib/keymap/layout"
import { useComboFor } from "@/lib/keymap/registry"

// A Word document edited in place: the paged editor (@filen/office) on the page's own thread, its toolbar,
// find and replace, spelling (marks, and suggestions in the context menu), clipboard commands, touch
// selection, and the overlay's save path (`saveRef`, idle autosave). Opened only for a file the user may
// edit in their drive; everything else is shown by the viewer in its worker.

// The overlay's handle on the edited document: writes it (still editable meanwhile: the writer reads it as it
// starts) and returns the file with the call that marks what it holds saved once stored.
// `auto`: an idle autosave (a refusal holds autosave and is not shown as a failure; only an explicit save
// looks for the blocks to write as last saved).
export type DocxSaveSource = (options?: { auto?: boolean }) => Promise<DocxSaveSnapshot>

const PAGE_GAP = 16
const APPLE = isMacPlatform()
// The desktop app owns the keys a browser keeps for itself (Ctrl/Cmd+digit): the editor takes Word's there.
const DESKTOP = desktopBridge() !== undefined
const NO_MATCHES: readonly DocumentMatch[] = []
const NO_STORIES: readonly StorySearch[] = []

function noStories(): readonly StorySearch[] {
	return NO_STORIES
}

// Find's options, one object per combination: the find controls' replace closures hold them, so a new object
// per render would re-render the toolbar on every keystroke.
const FIND_SYNTAXES: readonly DocxFindSyntax[] = ["literal", "wildcards", "regex"]
const FIND_OPTIONS: readonly StoryFindOptions[] = FIND_SYNTAXES.flatMap(syntax =>
	[false, true].flatMap(caseSensitive => [false, true].map(wholeWord => ({ caseSensitive, wholeWord, syntax })))
)

function findOptionsOf(caseSensitive: boolean, wholeWord: boolean, syntax: DocxFindSyntax): StoryFindOptions {
	return (
		FIND_OPTIONS[FIND_SYNTAXES.indexOf(syntax) * 4 + (caseSensitive ? 2 : 0) + (wholeWord ? 1 : 0)] ?? {
			caseSensitive,
			wholeWord,
			syntax
		}
	)
}

// Takes the editor, not its state: a callback reading the state would change with every keystroke.
function matchSelected(editor: PagedEditor, match: DocumentMatch): boolean {
	const { from, to } = editor.state.selection

	return editor.activeStory === match.story && from === match.from && to === match.to
}

// In place of the last search's key: the search under way is an earlier one, listed again without showing its match.
const KEPT_SEARCH = "kept"
const NO_SPELLING: readonly SpellingMark[] = []
// The toast shown while a save looks for the blocks the writer refuses.
const SEARCH_TOAST = "docx-save-search"

// A save notice's toast: one per kind, which the next save's notice of that kind replaces.
function saveNoticeToastId(kind: DocxSaveNotice["kind"]): string {
	return `docx-save-notice-${kind}`
}
// Suggestions a context menu offers.
const MAX_SUGGESTIONS = 6

// The document open for editing, laid out first as a markup mode's view shows revisions (another view is laid
// out in place once it is open).
interface Opened {
	editing: DocxEditingHost
	source: DocxSource
}

// `writeUnlocked`: the document's password to modify was given (docxWriteProtection.tsx). `encryption`: it was
// opened with its password, and saves are sealed with its key.
// `backend`: the proof and writer of a document saved in another format (an RTF document).
// `strings`: the text the editor writes into the document, in the user's language (docxEditStrings).
// `protectionUnlocked`: the user stopped the protection that kept it view-only (docxRestrictEditing.tsx).
function openEditing(
	bytes: Uint8Array,
	mode: DocxMarkupMode,
	strings: DocxEditStrings,
	writeUnlocked = false,
	encryption?: DocxSealer,
	backend?: DocxEditingBackend,
	protectionUnlocked = false
): Opened {
	const editing = docxEditingHost(writeUnlocked, encryption, backend, protectionUnlocked, strings)

	return {
		editing,
		source: {
			host: editing.host,
			bytes: bytesSource(bytes),
			options: { fontUrls: DOCX_FONT_URLS, view: markupInfo(mode).view, chartText: officeChartText() }
		}
	}
}

interface Ready {
	opened: Opened
	editor: PagedEditor
	// The colour pickers' theme colours.
	theme: readonly (readonly DocxSwatch[])[]
	// Password to modify or read-only recommended (w:writeProtection).
	writeProtection: DocxWriteProtection | undefined
}

// What a context menu was opened on: a position, and the spelling issue there with its suggestions.
interface MenuTarget {
	pos: number
	issue: SpellingIssue | undefined
	suggestions: readonly string[] | undefined
	// The hyperlink there (Open link).
	link: DocxLinkAt | undefined
}

// What features draw over each page once offered.
const REVIEW_OVERLAY = featureLanded("comments") || featureLanded("review")
const OBJECT_OVERLAY = featureLanded("drawings")

// `keepFocus`: the focus stays where it is (a ruler slider the keyboard moves) instead of going back to the document.
interface ExecuteOptions {
	readonly keepFocus?: boolean
}

// What `execute` runs before the view's first commit.
function executeNothing(): void {
	return undefined
}

// Every input request gets its own (DocxInputRequest.nonce).
let inputNonce = 0
// Every showing of the Mini toolbar gets its own.
let miniNonce = 0

function subscribeNothing(): () => void {
	return () => undefined
}

// Whether an event comes from the review layer (balloons, comment fields), which handles its own input.
function inReview(target: EventTarget | null): boolean {
	return target instanceof Element && target.closest("[data-docx-review]") !== null
}

function noProtection(): DocxProtectionControls["mode"] {
	return "none"
}

function noFormattingLimit(): boolean {
	return false
}

function noSpelling(): readonly SpellingMark[] {
	return NO_SPELLING
}

// The spellings made for the open editor, by story: the body's, and a header's, footer's or note's as it is first
// entered. Held outside React state, so the effect that makes them sets none.
interface Spellings {
	readonly editor: PagedEditor
	readonly stories: ReadonlyMap<number, DocxSpelling>
}

function createSpellingsStore() {
	let held: Spellings | null = null
	const listeners = createListenerSet("docx")

	return {
		get: (): Spellings | null => held,
		set: (next: Spellings | null): void => {
			held = next
			listeners.emit()
		},
		subscribe: (listener: () => void): (() => void) => listeners.subscribe(listener)
	}
}

const NO_FONTS: readonly DocxFontChoice[] = []

interface OverlayElement {
	readonly page: DocxPageOverlay
	readonly editor: PagedEditor
	readonly markup: DocxMarkupMode
	readonly press: DocxObjectPress | null
	readonly readOnly: boolean
	readonly element: ReactNode
}

interface SaveSourceOptions {
	host: DocxEditingHost
	editor: PagedEditor
	// Opened with its password: what is handed to the upload must be sealed, as a compound file (an Office document)
	// or as an OpenDocument package whose streams are all encrypted.
	sealed: SealedUpload | undefined
	// The file was written (these bytes, before the upload takes their buffer): returns what runs once it was stored.
	onWritten: (bytes: Uint8Array) => () => void
	// Autosave is held for a macro run's prompt: an autosave (the editor's idle one, or the overlay's save again) is
	// refused quietly, a save the user asks for goes through.
	autosavePaused: () => boolean
	// The writer refused (an autosave, or an explicit save nothing resolved): autosave holds until a save.
	onRefused: () => void
	// Edited blocks went back to how they were last saved so the rest could be stored (told once stored).
	onLocked: (locked: { count: number; text: string; reverted: number }) => void
	// The search for the blocks the writer refuses runs (it runs the writer several times): shown meanwhile.
	onSearch: (searching: boolean) => void
	// The file's own writer stored something otherwise than the editor has it (told once stored).
	onNotices: (notices: readonly DocxSaveNotice[]) => void
}

// The document's text as edited, for keeping edits a save could not write: the body (list numbers
// included), then each other story with unsaved edits (headers, footers, notes), in the order they opened.
function documentText(editor: PagedEditor): string {
	const body = editor.body.session
	const parts: string[] = []

	for (const session of editor.sessions) {
		if (session !== body && !session.snapshot().dirty) {
			continue
		}

		const doc = session.state.doc

		parts.push(plainText(doc, 0, doc.content.size, pos => (session === body ? editor.geometry.markerText(pos) : "")))
	}

	return parts.join("\n\n")
}

// Writes the document for the overlay's save. The writer reads the documents once, as it starts, so the editor
// stays editable: what is typed meanwhile is not in this file, stays unsaved, and goes with the next save. Blocks
// the writer refuses on an explicit save are written as last saved and taken back once the file is stored (the
// user is told then); a refusal nothing resolves keeps the document open and unsaved, with its text to copy. An
// autosave never searches: a refusal holds autosave, quietly.
function docxSaveSource({
	host,
	editor,
	sealed,
	onWritten,
	autosavePaused,
	onRefused,
	onLocked,
	onSearch,
	onNotices
}: SaveSourceOptions): DocxSaveSource {
	return async (options = {}) => {
		const auto = options.auto === true

		if (auto && autosavePaused()) {
			throw new SaveRefusedError("previewDocxSaveRefused", { silent: true })
		}

		// Set from writeDocx's callback.
		const search = { started: false }

		try {
			const written = await writeDocx(host, {
				auto,
				onSearch: () => {
					search.started = true
					onSearch(true)
				}
			})

			// Never the decrypted package to the upload (the host seals; checked again here, at the hand-off).
			await assertSealedUpload(written.bytes, sealed)
			log.info("docx", "document written", {
				bytes: written.bytes.byteLength,
				ms: Math.round(written.elapsedMs),
				encrypted: sealed !== undefined
			})

			const saved = onWritten(written.bytes)

			return {
				...written,
				commit: () => {
					written.commit()
					saved()

					if (written.locked !== undefined) {
						onLocked(written.locked)
					}

					if (written.notices !== undefined && written.notices.length > 0) {
						onNotices(written.notices)
					}
				}
			}
		} catch (error) {
			if (error instanceof DocxSaveError) {
				log.error("docx", "save refused", { reason: error.reason, message: error.message, auto })
				onRefused()

				if (auto) {
					throw new SaveRefusedError("previewDocxSaveRefused", { silent: true })
				}

				const text = documentText(editor)

				throw new SaveRefusedError(error instanceof FormatSaveError ? error.messageKey : "previewDocxSaveRefused", {
					action: {
						labelKey: "previewDocxSaveRefusedCopy",
						run: () => {
							void writeEditorClipboard({ text })
						}
					}
				})
			}

			throw error
		} finally {
			if (search.started) {
				onSearch(false)
			}
		}
	}
}

export interface DocxEditViewProps {
	bytes: Uint8Array
	alt: string
	// Saving is possible (a rename to another format, or a save failing for good, turns it off).
	writable: boolean
	renamed: boolean
	onDirtyChange: (dirty: boolean) => void
	saveRef: RefObject<DocxSaveSource | null>
	// Idle autosave: asks the overlay to save through its own save path; true when a save started.
	onAutosave: () => boolean
	// The viewer, for a document the editor cannot open (it shows its own error or fallback).
	viewer: () => ReactNode
	// Opened with its password (docxViewer.tsx): every save is sealed with its key, never stored decrypted.
	encryption?: DocxSealer | undefined
	// Whether the encrypted package's integrity was verified (the badge warns when it could not be). Given alone, the
	// backend seals the saves (an encrypted ODT).
	encryptionIntegrity?: PasswordIntegrity | undefined
	// The editor opened on `bytes` (each time it opens).
	onEditorOpened?: (() => void) | undefined
	// A password-protected file as stored: a PDF of it asks for, checks and keeps its password; Download as converts
	// from it, never to an unprotected copy.
	encryptedFile?: Uint8Array | undefined
	// `encryptedFile` is a password-encrypted OpenDocument text file: its password is checked against the document
	// held where it was opened.
	checkPassword?: ((password: string, signal: AbortSignal) => Promise<"accepted" | "wrong" | "aborted" | "failed">) | undefined
	// The document is saved in another format (an RTF document: rtfEditing.ts): its proof and writer.
	backend?: DocxEditingBackend | undefined
	// New document from template or Save as template in the File menu (docxViewer.tsx), held while edits are unsaved.
	template?: DocxTemplateControl | undefined
	// The file's uuid now (a save gives it a new one): a consent to its macros is remembered under it.
	fileUuid?: string | null | undefined
	// A save the user asks for through the overlay's save path (a macro run's [Keep changes]), after any in flight:
	// resolved with whether it stored the file.
	requestSave?: (() => Promise<boolean>) | undefined
	// Where the document's macros are when they are not in `bytes` (an ODT's Basic project); Word's VBA in `bytes`
	// otherwise.
	macroProject?: DocxMacroProject | undefined
}

export type DocxProtectedEditViewProps = Omit<DocxEditViewProps, "bytes" | "encryption" | "encryptionIntegrity"> & {
	// Unlocked where the viewer's engine holds it: the editor takes its own copy and the key to seal saves.
	document: DocxUnlockedDocument
}

// The editor on a password-protected document: its decrypted package and key taken to this thread (the viewer
// never has them), every save sealed with that key, the key released once the editor closes and no seal runs.
// A copy that cannot be taken leaves the document to the viewer.
export function DocxProtectedEditView({ document, ...props }: DocxProtectedEditViewProps) {
	const [taken, setTaken] = useState<{ document: DocxUnlockedDocument; session: DocxTakenSession | null } | null>(null)
	const current = taken?.document === document ? taken.session : undefined

	useEffect(() => {
		const controller = new AbortController()
		let session: DocxTakenSession | null = null

		takeProtectedDocument(document, controller.signal).then(
			opened => {
				if (controller.signal.aborted) {
					opened.close()

					return
				}

				session = opened
				setTaken({ document, session: opened })
			},
			(error: unknown) => {
				if (!controller.signal.aborted) {
					log.error("docx", "the protected document could not be taken for editing", error)
					setTaken({ document, session: null })
				}
			}
		)

		return () => {
			controller.abort()
			session?.close()
		}
	}, [document])

	if (current === undefined) {
		return (
			<LoadingState
				size="lg"
				className="size-full text-inherit"
			/>
		)
	}

	if (current === null) {
		return props.viewer()
	}

	return (
		<DocxEditView
			{...props}
			bytes={current.bytes}
			encryption={current.sealer}
			encryptionIntegrity={document.integrity}
			// The editor has its own copy now: the one the viewer's engine held goes (a fallback viewer after that
			// shows the error state).
			onEditorOpened={() => {
				document.dropPackage()
			}}
		/>
	)
}

// Autosave held for a save by the user: it names the Save action's key as the user bound it (none when unbound).
function DocxAutosaveHeldNotice() {
	const { t } = useTranslation("preview")
	const chord = parseCombo(useComboFor("preview.save"))[0]
	const layout = useKeyboardLayout()

	return (
		<p
			role="status"
			className="shrink-0 border-b bg-muted px-3 py-1.5 text-xs text-muted-foreground"
		>
			{chord === undefined ? t("previewDocxAutosaveHeldNoKey") : t("previewDocxAutosaveHeld", { shortcut: chordText(chord, layout) })}
		</p>
	)
}

export function DocxEditView({
	bytes,
	alt,
	writable,
	renamed,
	onDirtyChange,
	saveRef,
	onAutosave,
	viewer,
	encryption,
	encryptionIntegrity,
	onEditorOpened,
	encryptedFile,
	checkPassword,
	backend,
	template,
	fileUuid,
	requestSave,
	macroProject
}: DocxEditViewProps) {
	const { t } = useTranslation("preview")
	// The device's choice of markup and view (Settings, Office) as the document opens; the menus change them after.
	const [openedWith] = useState(officeViewSettings)
	const [markupMode, setMarkupMode] = useState<DocxMarkupMode>(openedWith.markup)
	const [opened, setOpened] = useState(() => openEditing(bytes, openedWith.markup, docxEditStrings(t), false, encryption, backend))
	const document = useDocxDocument(opened.source)
	const [ready, setReady] = useState<Ready | null>(null)
	// The open whose editor could not be built while the viewer engine laid the document out: shown read-only. Keyed
	// by the open, so a reopen (unlock, markup, protection) starts clean.
	const [failed, setFailed] = useState<{ readonly opened: Opened; readonly error: unknown } | null>(null)
	const failure = failed?.opened === opened ? failed : null
	const loggedFailure = useRef<unknown>(null)
	const current = ready?.opened === opened ? ready : null
	const openedRef = useLatestRef(onEditorOpened)
	const editor = current?.editor
	// Word's formatting marks (Show/Hide ¶): the device's choice goes to each editor, and a toggle in the editor (its
	// key, the ribbon's button) is kept as the choice.
	const formattingMarks = useDocxFormattingMarks()
	const markLabels: DocxMarkLabels = {
		pageBreak: t("previewDocxMarkPageBreak"),
		columnBreak: t("previewDocxMarkColumnBreak"),
		sectionNextPage: t("previewDocxMarkSectionNextPage"),
		sectionContinuous: t("previewDocxMarkSectionContinuous"),
		sectionEvenPage: t("previewDocxMarkSectionEvenPage"),
		sectionOddPage: t("previewDocxMarkSectionOddPage"),
		sectionNextColumn: t("previewDocxMarkSectionNextColumn")
	}
	const readingLabels: DocxReadingLabels = {
		footnote: t("previewDocxReadFootnote"),
		endnote: t("previewDocxReadEndnote"),
		comment: t("previewDocxReadComment")
	}

	useEffect(() => {
		editor?.setFormattingMarks(formattingMarks)
	}, [editor, formattingMarks])

	useEffect(
		() =>
			editor?.subscribe(event => {
				if (event.type === "document") setDocxFormattingMarks(editor.formattingMarks)
			}),
		[editor]
	)

	// The font picker's fonts, read once the editor is open.
	const [fonts, setFonts] = useState<{ editor: PagedEditor; fonts: readonly DocxFontChoice[] } | null>(null)
	const controls = useDocxEditor(editor)
	const snapshot = controls.state?.snapshot
	// What the toolbar shows: the snapshot it was last given while nothing it shows changed (a keystroke
	// changes the selection and the version only), so typing re-renders no toolbar.
	const [toolbarSnapshot, setToolbarSnapshot] = useState(snapshot)

	if (toolbarSnapshot !== snapshot && !sameToolbarSnapshot(toolbarSnapshot, snapshot)) {
		setToolbarSnapshot(snapshot)
	}

	const handleRef = useRef<DocxEditorHandle | null>(null)
	// Describes the editing area to screen readers while it can be edited: Tab stays in it, Escape leaves.
	const keysId = useId()
	const describedBy = writable ? keysId : undefined
	const [wrapper, setWrapper] = useState<HTMLDivElement | null>(null)
	const rootRef = useRef<HTMLDivElement | null>(null)
	const { width } = useElementSize(wrapper)
	// The writer refused the document: autosave waits for an explicit save (which can resolve it).
	const [autosaveHeld, setAutosaveHeld] = useState(false)
	const [zoomMode, setZoomMode] = useState<"fit" | number>("fit")
	const [find, setFind] = useState<FindState>(FIND_CLOSED)
	// The search answered last: its first match shown, or none found. KEPT_SEARCH: the one under way counts as it. A
	// number: nothing found yet in a document still being laid out, at this edit version.
	const revealedRef = useRef<string | number | null>(null)
	const [menu, setMenu] = useState<MenuTarget | null>(null)
	// The last press on the pages was a touch: selections get handles and the touch menu.
	const [touch, setTouch] = useState(false)
	// The reflowed view (Mobile view) in place of the pages.
	const { reflow, setReflow } = useReflowMode(width, openedWith.docxView)
	const surface: DocxSurface = reflow ? "reflow" : "pages"
	// A command's input asked of the component that takes it (a comment's text, an equation), until it is done.
	const [inputRequest, setInputRequest] = useState<DocxInputRequest | null>(null)
	// A new comment's apart: it is composed beside the document, which stays in use (its dialogs too) meanwhile.
	const [commentRequest, setCommentRequest] = useState<DocxInputRequest | null>(null)
	const [requestInput] = useState(() => (type: DocxEditorCommandType, detail?: string): void => {
		const set = type === "comment.add" ? setCommentRequest : setInputRequest

		inputNonce += 1
		set({ type, nonce: inputNonce, ...(detail === undefined ? {} : { detail }) })
	})
	const [onInputDone] = useState(() => (nonce: number): void => {
		const done = (previous: DocxInputRequest | null): DocxInputRequest | null => (previous?.nonce === nonce ? null : previous)

		setInputRequest(done)
		setCommentRequest(done)
	})
	const inputChannel = { inputRequest, requestInput, onInputDone }
	// The page in view for the status bar's Page X of Y, and Go To (Ctrl+G): read by the indicator alone.
	const [pages] = useState(createDocxPageStore)
	// Word's Navigation pane (left of the pages) and Word Count dialog. The editor's word count store does nothing
	// until the status bar subscribes to it, and counts only while something does.
	const [navigation, setNavigation] = useState<DocxNavigationState>(NAVIGATION_CLOSED)
	const [wordCountOpen, setWordCountOpen] = useState(false)
	// Word's Styles pane (right of the pages) and the document's styles the gallery and pane list.
	const [stylesOpen, setStylesOpen] = useState(false)
	const styleEntries = useDocxStyleList(editor)
	const [words, setWords] = useState<{ editor: PagedEditor; store: DocxWordCountStore } | null>(null)
	// Review > Read Aloud by the browser's speech engine (undefined where it has none); stopped when the editor closes.
	const [readAloud] = useState(() => {
		const engine = browserSpeechEngine()

		return engine === undefined
			? undefined
			: createDocxReadAloud(engine, () => {
					toast.error(t("previewDocxReadAloudNoVoice"))
				})
	})

	useEffect(() => () => readAloud?.stop(), [readAloud])
	// Word's Mini toolbar, shown after a selection made with the mouse or with a context menu opened by it (nothing is
	// mounted otherwise); `key` makes each showing a new one. The row it is placed in, its element, the context menu's.
	const [mini, setMini] = useState<(DocxMiniToolbarRequest & { key: number }) | null>(null)
	const [paneRow, setPaneRow] = useState<HTMLDivElement | null>(null)
	const miniRef = useRef<HTMLDivElement | null>(null)
	const contextMenuRef = useRef<HTMLDivElement | null>(null)
	// The story being edited as the mouse's primary button pressed on the pages (null for any other press): its
	// release may show the Mini toolbar.
	const mousePressRef = useRef<number | null>(null)
	// The mouse's last press was Control+click on a Mac, the secondary click: its release neither paints nor shows the
	// Mini toolbar.
	const secondaryPressRef = useRef(false)
	// The context menu closed for a press on the Mini toolbar, which keeps it (and the focus it took).
	const keepMiniRef = useRef(false)
	// The assistant's selection transform: ✨ in the Mini toolbar, "Rewrite with assistant ▸" in the context menu, its
	// key; the menu it opens and the result's popover. The host reads the editor of the latest render.
	const { t: tAssistant } = useTranslation("assistant")
	const { t: tSettings } = useTranslation("settings")
	const transformOnDevice = useTransformOffered()
	const [transform] = useState(docxTransform)
	const transformHost = transform.host

	useEffect(() => {
		transform.attach(editor, handleRef.current)
	})
	const [transformMenu, setTransformMenu] = useState<{ anchor: DOMRect; selection: TransformSelection } | null>(null)
	const [transformRequest, setTransformRequest] = useState<TransformRequest | null>(null)
	// The selection as the menu opens (or as a pick in the context menu runs); one that is not plain text is refused.
	const takeTransformSelection = (): TransformSelection | null => {
		const selection = transformHost.selection()

		if (selection === "unsupported") {
			toast(tAssistant("assistantTransformUnsupported"))
		}

		return selection === "unsupported" ? null : selection
	}
	const openTransformMenu = (anchor: DOMRect): void => {
		const selection = takeTransformSelection()

		if (selection !== null) {
			setMini(null)
			setTransformMenu({ anchor, selection })
		}
	}
	const pickTransform = (selection: TransformSelection, { kind, language }: TransformPick): void => {
		setTransformMenu(null)
		setTransformRequest({ selection, kind, language })
	}

	if (editor !== undefined && words?.editor !== editor) {
		setWords({ editor, store: createDocxWordCountStore(editorCountSource(editor)) })
	}

	const wordStore = words !== null && words.editor === editor ? words.store : undefined
	const openWordCount = (): void => {
		setWordCountOpen(true)
	}
	const toggleReadAloud = (): void => {
		if (readAloud === undefined || editor === undefined) return

		if (readAloud.get()) readAloud.stop()
		else readAloud.start(readAloudParagraphs(editor))
	}
	const setNavigationOpen = (open: boolean): void => {
		// Opened for no search: the last one's results are listed from the caret, which stays.
		if (open) {
			revealedRef.current = KEPT_SEARCH

			if (!find.open && !navigation.open) {
				setFind(previous => ({ ...previous, active: -1 }))
			}
		}

		setNavigation(previous => (open ? openedNavigation(previous, false) : { ...previous, open: false }))
	}
	const setNavigationTab = (tab: DocxNavigationState["tab"]): void => {
		setNavigation(previous => (previous.tab === tab ? previous : { ...previous, tab }))
	}
	const openGoTo = (): void => {
		pages.setGoTo(true)
	}
	// One function for the editor's lifetime: the toolbar's buttons take no new props on a keystroke. It runs
	// the latest executeCommand (set after commit, below), which the author gate it is given to precedes.
	const executeRef = useRef<(command: DocxEditorCommand, options?: ExecuteOptions) => void>(executeNothing)
	const [execute] = useState(() => (command: DocxEditorCommand, options?: ExecuteOptions): void => {
		executeRef.current(command, options)
	})
	const settings = useOfficeSettings()
	// View ▸ Ruler, kept on the device.
	const rulerShown = useOfficeViewSettings().ruler ?? true
	// The Word keys in effect, as the user bound them (Settings → Keyboard).
	const keyBindings = useDocxKeyBindings()
	const { withAuthor, dialog: authorDialog } = useDocxAuthorGate({ authorName: settings.authorName, editor, execute })
	// Each mounted page's overlay element and what it was made from (overlays, below), for one editor: a reopen (a new
	// editor) starts an empty cache, so no entry of a page the new one never mounts keeps the previous editor alive.
	const [overlayCache, setOverlayCache] = useState<{
		readonly editor: PagedEditor | undefined
		readonly elements: Map<number, OverlayElement>
	}>(() => ({ editor: undefined, elements: new Map() }))
	// The object a press on the pages hit, for the feature that acts on it (handles, pickers, popovers).
	const [press, setPress] = useState<DocxObjectPress | null>(null)
	// The Table tab's pen (the Borders menu and the Border Painter draw with it), and whether the Border Painter is on.
	const [tablePen, setTablePen] = useState<DocxCellBorder>(DEFAULT_CELL_BORDER)
	const [borderPainter, setBorderPainter] = useState(false)
	const online = useIsOnline()
	const onAutosaveRef = useLatestRef(onAutosave)
	// Macros (VBA in a .docm or .dotm): the banner, View code, consent, the Run list and MACROBUTTON triggers. From a
	// run's start until its prompt is answered, autosave is held (macroPaused; the ref is read where a timer or a save
	// fires, before the state reaches the effects).
	const [macroPaused, setMacroPaused] = useState(false)
	const macroPausedRef = useRef(false)
	const requestSaveRef = useLatestRef(requestSave)
	const altRef = useLatestRef(alt)
	const [macroSource] = useState(() => new DocxMacroSource(macroProject === undefined ? bytes : macroProject.bytes))
	const [macroHost] = useState(() => new DocxMacroHost())
	const macroPresent = macroProject?.present
	const macros = useMacroDocument({
		projectHost: macroProject?.host ?? "word",
		fileName: alt,
		fileUuid: fileUuid ?? null,
		read: macroSource.read,
		adapter: macroHost.adapter
	})

	useEffect(() => {
		macroHost.connect({
			fileName: () => altRef.current,
			setAutosavePaused: paused => {
				macroPausedRef.current = paused
				setMacroPaused(paused)
			},
			setChromeInert: inert => {
				rootRef.current?.querySelector("[data-office-ribbon]")?.toggleAttribute("inert", inert)
			},
			focusDocument: () => {
				// Focusing the text would open the on-screen keyboard over what the user is reading.
				if (coarsePointer()) {
					return
				}

				// The run's edit (or its undo) scrolls to the caret once the text has focus: the user stays where they were.
				handleRef.current?.focus({ keepScroll: true })
			},
			save: () => requestSaveRef.current?.() ?? Promise.resolve(false)
		})
	}, [macroHost, altRef, requestSaveRef])

	useEffect(() => {
		macroHost.attach(editor)

		if (editor !== undefined) {
			macroSource.facts(macroPresent ?? editor.edits.model.package.facts.project)
		}
	}, [macroHost, macroSource, editor, macroPresent])
	// The user gave the password to modify, or chose to edit a document recommended read-only, this session.
	const [writeUnlocked, setWriteUnlocked] = useState(false)
	// The user stopped the protection that kept the document view-only, this session.
	const [protectionUnlocked, setProtectionUnlocked] = useState(false)
	// Write protection keeps the document view-only until then (a password gates the editor itself too).
	const writeProtection = writable && !writeUnlocked ? current?.writeProtection : undefined
	const readOnly = !writable || writeProtection !== undefined
	const pageWidth = document.pages[0]?.width ?? document.info?.pageWidth ?? 816
	const sessions = editor?.sessions
	const dirty = sessions?.some(session => session.snapshot().dirty) === true

	// A hold on autosave ends once nothing is unsaved (saved, or undone back to the saved state).
	if (autosaveHeld && !dirty) {
		setAutosaveHeld(false)
	}
	const editVersion = editor?.editVersion
	// The editor's layout is what the pages show; the menu's mode follows it.
	const pagesView = editor === undefined ? markupInfo(markupMode).view : editorMarkupView(editor.view)
	const shownMode = shownMarkup(markupMode, pagesView)
	// Comments and tracked changes in the document: the markup menu is offered.
	const annotated = (document.info?.comments ?? 0) + (document.info?.revisions ?? 0)
	const review = toolbarSnapshot?.review
	// Comments and changes there are or can be now (tracking turned on, a comment added): the markup modes.
	const reviewing = annotated > 0 || review?.tracking === true || (review?.revisionCount ?? 0) + (review?.commentCount ?? 0) > 0
	// Download as ▸ PDF: the document with its unsaved edits in the Final view, or with markup as the pages show it.
	const pdf = useDocxPdfExport({
		fileName: alt,
		source: () => ({
			kind: "editor",
			live: (signal, markup) => opened.editing.pdfSource(signal, markup),
			...(backend?.untranslated === undefined ? {} : { untranslated: backend.untranslated })
		}),
		encryptedFile,
		checkPassword,
		markup: reviewing ? () => shownMode : undefined
	})
	// Download as ▸ another format: the document as the editor holds it, unsaved edits included. A password-protected
	// one converts from its saved file, which the conversion refuses with why (an OpenDocument copy is never protected).
	const liveFile: LiveFile | undefined =
		encryptedFile === undefined ? (target, signal) => editedFile(opened.editing, target, signal, backend?.convertEdited) : undefined
	const activeStory = editor?.activeStory
	// Spelling as the user's proofing settings (Settings, Office) have it, once they were read: with it off, no
	// dictionary loads.
	const spellingOn = settings.settled && settings.spellCheck
	const proofingLanguage = settings.proofingLanguage ?? defaultSpellingLanguage()
	const { ignoreUppercase, ignoreWordsWithNumbers, ignoreAddresses, flagRepeatedWords } = settings
	const [spellings] = useState(createSpellingsStore)
	const made = useSyncExternalStore(spellings.subscribe, spellings.get, spellings.get)
	// The spelling of the story being edited.
	const spelling = made !== null && made.editor === editor && activeStory !== undefined ? made.stories.get(activeStory) : undefined

	// The body's spelling once the editor is open, each other story's as it is first entered, kept (proofed once)
	// until the editor closes or the proofing settings change.
	useEffect(() => {
		if (editor === undefined || !spellingOn) {
			return
		}

		const options = {
			defaultLanguage: proofingLanguage,
			ignoreUppercase,
			ignoreWordsWithNumbers,
			ignoreAddresses,
			flagRepeated: flagRepeatedWords
		}
		const stories = new Map<number, DocxSpelling>([
			[editor.body.session.story.story.index, new DocxSpelling(editor.body.session, documentSpellingChecker, options)]
		])

		spellings.set({ editor, stories })

		const unsubscribe = editor.subscribe(event => {
			if (event.type !== "story" || stories.has(event.story)) {
				return
			}

			const session = editor.storySession(event.story)

			if (session !== undefined) {
				stories.set(event.story, new DocxSpelling(session, documentSpellingChecker, options))
				spellings.set({ editor, stories: new Map(stories) })
			}
		})

		return () => {
			unsubscribe()
			spellings.set(null)

			for (const story of stories.values()) {
				story.dispose()
			}
		}
	}, [editor, spellingOn, proofingLanguage, ignoreUppercase, ignoreWordsWithNumbers, ignoreAddresses, flagRepeatedWords, spellings])

	const spellingMarks = useSyncExternalStore(
		spelling === undefined ? subscribeNothing : listener => spelling.subscribe(listener),
		spelling === undefined ? noSpelling : () => spelling.marks(),
		noSpelling
	)
	// Find runs on the document as it stands once typing pauses, never inside a keystroke (and nothing is
	// deferred while it is closed: a keystroke renders once). One match past the limit tells that there are more.
	// Word's Search: All: the main text (the body), then the headers, footers, notes and text boxes, whichever story
	// the caret is in (the editor's list of them changes only when a story's document or the pages do).
	// The Navigation pane's search is the same find: its matches are marked and listed while the pane is open.
	const finding = find.open || navigation.open
	const searching = finding && find.query.length > 0 && editor !== undefined
	const findOptions = findOptionsOf(find.caseSensitive, find.wholeWord, find.syntax)
	const liveStories = useSyncExternalStore(
		searching
			? listener =>
					editor.subscribe(() => {
						listener()
					})
			: subscribeNothing,
		searching ? () => editor.searchStories() : noStories,
		noStories
	)
	const searchedStories = useDeferredValue(liveStories)
	const found =
		searching && searchedStories.length > 0 ? findInStories(searchedStories, find.query, findOptions, STORY_FIND_LIMIT + 1) : NO_MATCHES
	const capped = found.length > STORY_FIND_LIMIT
	const matches = capped ? found.slice(0, STORY_FIND_LIMIT) : found
	const active =
		matches.length === 0
			? -1
			: find.active >= 0
				? Math.min(find.active, matches.length - 1)
				: firstStoryMatchFrom(matches, searchedStories, activeStory ?? -1, editor?.state.selection.from ?? 0)
	// Marks are drawn in the story being edited: its matches only.
	const shownRange = storyMatchRange(matches, searchedStories, activeStory ?? -1)
	const marks = editorMarks(spellingMarks, matches.slice(shownRange.start, shownRange.end), active - shownRange.start)

	// What a search built for stories not entered is dropped once nothing searches.
	useEffect(() => {
		if (!searching) {
			editor?.releaseSearch()
		}
	}, [searching, editor])
	const selection = controls.state?.selection
	const viewOnly = editorViewOnlyReasons(toolbarSnapshot?.readOnlyReasons ?? [], writable, renamed)
	// Margin balloons get a column right of the pages where the window has room for one; "fit" leaves it.
	const balloonsWanted =
		!reflow &&
		featureLanded("comments") &&
		(markupInfo(shownMode).comments || markupInfo(shownMode).formatting) &&
		(annotated > 0 || (review?.commentCount ?? 0) > 0)
	const aside = balloonsWanted && balloonsFit(width) ? BALLOON_COLUMN_WIDTH : 0
	const fitZoom = fitWidthZoom(width - aside, pageWidth, PAGE_GAP)
	const zoom = zoomMode === "fit" ? fitZoom : zoomMode
	// Read by the first wheel step from "fit" only: later steps build on the previous step's zoom.
	const fitZoomRef = useLatestRef(fitZoom)

	// The editor once the document is open for editing (proved block by block meanwhile).
	useEffect(() => {
		let live = true

		opened.editing.editor.then(
			openedEditor => {
				if (!live) {
					return
				}

				const context = openedEditor.body.session.context

				openedRef.current?.()
				setReady({
					opened,
					editor: openedEditor,
					theme: themeSwatches(theme => context.resolver.theme?.themeColor(theme)),
					writeProtection: writeProtectionOf(context)
				})
				docxFontList(context).then(
					list => {
						if (live) {
							setFonts({ editor: openedEditor, fonts: list })
						}
					},
					(error: unknown) => {
						log.warn("docx", "font list not read", { error })
					}
				)

				const locked = opened.editing.proofLocked()

				if (locked > 0) {
					toast.info(t("previewDocxLockedBlocks", { count: locked }))
				}
			},
			// Closed (or superseded by a reopen): nothing to say. An engine error is shown by the document's own error state
			// (document.status); anything else the editor's build threw leaves the document to the read-only viewer.
			(error: unknown) => {
				if (live) {
					setFailed({ opened, error })
				}
			}
		)

		return () => {
			live = false
		}
	}, [opened, t, openedRef])

	// Logged once per failure, unless the engine's own error (the document's error state, which says why) rejected it.
	useEffect(() => {
		if (failure === null || loggedFailure.current === failure) {
			return
		}

		loggedFailure.current = failure

		if (document.status !== "error") {
			log.error("docx", "editor could not open", failure.error)
		}
	}, [failure, document.status])

	useEffect(() => {
		void loadOfficeSettings()
	}, [])

	// Paged layout rests while the reflowed view shows the document; it catches up from the first changed page.
	useEffect(() => {
		if (!reflow || editor === undefined) {
			return
		}

		editor.suspend()

		return () => {
			editor.resume()
		}
	}, [reflow, editor])

	// Comments and tracked changes carry the user's own author name (none until given), comments its initials (the
	// user's own, none when empty, else the name's).
	const authorInitials = settings.authorInitials ?? undefined

	useEffect(() => {
		opened.editing.setAuthor(settings.authorName ?? undefined, authorInitials)
	}, [opened, settings.authorName, authorInitials])

	// FILENAME fields show the file's name as it is now (a rename keeps the document open).
	useEffect(() => {
		opened.editing.setFileName(alt)
	}, [opened, alt])

	useEffect(() => {
		onDirtyChange(dirty)
	}, [dirty, onDirtyChange])

	// The save notices' toasts shown for this open, dismissed once it goes (closed, or opened again); not on a language
	// change, which only installs the save source again.
	const noticeToastsRef = useRef(new Set<string>())

	useEffect(() => {
		const shown = noticeToastsRef.current

		return () => {
			for (const id of shown) {
				toast.dismiss(id)
			}

			shown.clear()
		}
	}, [opened])

	// The overlay saves through this while the document can be saved.
	useEffect(() => {
		if (editor === undefined || !writable) {
			return
		}

		// An encrypted ODT has no sealer here: its backend seals in the worker.
		const sealed = encryption !== undefined ? "office" : encryptionIntegrity !== undefined ? "odf" : undefined

		saveRef.current = docxSaveSource({
			host: opened.editing,
			editor,
			sealed,
			onWritten: written => {
				// A sealed file's macros stay read from the plain package opened: the editor never changes its project.
				const keep = sealed === undefined ? macroSource.saving(written) : undefined

				return () => {
					setAutosaveHeld(false)
					keep?.()
				}
			},
			autosavePaused: () => macroPausedRef.current,
			onRefused: () => {
				setAutosaveHeld(true)
			},
			onSearch: searching => {
				if (searching) {
					toast.loading(t("previewDocxSaveSearching"), { id: SEARCH_TOAST })
				} else {
					toast.dismiss(SEARCH_TOAST)
				}
			},
			onNotices: notices => {
				// One kind so far: comments an ODF 1.0 or 1.1 file keeps at the start of their text. Each kind has one
				// toast, which the next save's notice of that kind replaces.
				for (const { kind, count } of notices) {
					const id = saveNoticeToastId(kind)

					noticeToastsRef.current.add(id)
					toast.warning(t("previewDocxSaveCommentPoint", { count }), { id, duration: Infinity })
				}
			},
			onLocked: ({ count, text, reverted }) => {
				// Taken back here as saved; or not all of them (edited while the file was stored, or refused).
				const message = reverted === count ? t("previewDocxSaveLocked", { count }) : t("previewDocxSaveLockedKept", { count })

				toast.warning(message, {
					duration: Infinity,
					action: {
						label: t("previewDocxSaveLockedCopy"),
						onClick: () => {
							void writeEditorClipboard({ text })
						}
					}
				})
			}
		})

		return () => {
			saveRef.current = null
		}
	}, [editor, writable, opened, saveRef, t, encryption, encryptionIntegrity, macroSource])

	// Idle autosave: a pause this long after the last edit of any story saves once (selection moves are not edits), once
	// the user's setting is known (never on the default before the file was read). A document a save started
	// for is not tried again (a refused or failed save waits for the next edit); one that could not start (a
	// save in flight, a dialog open) is tried after the next pause. A refused document holds autosave until a
	// save by the user stores it.
	const autosavedRef = useRef<{ readonly editor: PagedEditor; readonly version: number } | null>(null)
	const [autosaveRetry, setAutosaveRetry] = useState(0)

	useEffect(() => {
		if (
			!settings.loaded ||
			!settings.autosave ||
			E2E_AUTOSAVE_OFF ||
			autosaveHeld ||
			macroPaused ||
			!dirty ||
			readOnly ||
			!online ||
			editor === undefined ||
			(autosavedRef.current?.editor === editor && autosavedRef.current.version === editVersion)
		) {
			return
		}

		const timer = setTimeout(() => {
			// A macro run started since this render: its pause holds before the effect's cleanup could clear this.
			if (macroPausedRef.current) {
				return
			}

			const version = editor.editVersion

			if (onAutosaveRef.current()) {
				autosavedRef.current = { editor, version }
			} else {
				setAutosaveRetry(retry => retry + 1)
			}
		}, settings.autosaveDelayMs)

		return () => {
			clearTimeout(timer)
		}
	}, [
		settings.loaded,
		settings.autosave,
		settings.autosaveDelayMs,
		autosaveHeld,
		macroPaused,
		dirty,
		readOnly,
		online,
		editor,
		editVersion,
		autosaveRetry,
		onAutosaveRef
	])

	// Ctrl/Cmd+wheel zooms (a native non-passive listener, as in the viewer); a plain wheel scrolls. Mobile view fits its
	// width: nothing zooms there, the browser's page neither.
	useEffect(() => {
		if (wrapper === null) {
			return
		}

		const onWheel = (event: WheelEvent): void => {
			if (!event.ctrlKey && !event.metaKey) {
				return
			}

			event.preventDefault()

			if (reflow) {
				return
			}

			const { deltaY } = event

			setZoomMode(previous => wheelZoom(previous, fitZoomRef.current, deltaY))
		}

		wrapper.addEventListener("wheel", onWheel, { passive: false })

		return () => {
			wrapper.removeEventListener("wheel", onWheel)
		}
	}, [wrapper, fitZoomRef, reflow])

	// Shows the match `index` of `list`: selected, scrolled to.
	// A match in another story (the body, a header, a footer, a note, a text box) enters that story first.
	const showMatch = (match: DocumentMatch | undefined): void => {
		if (editor === undefined || match === undefined) {
			return
		}

		const session = editor.storySession(match.story)
		const tr = session === undefined ? null : selectMatch(session.state, match)

		if (session === undefined || tr === null) {
			return
		}

		if (editor.activeStory !== match.story && !editor.enterStory(match.story, -1)) {
			return
		}

		session.dispatch(tr)
		handleRef.current?.scrollToCaret()
	}

	const reveal = (list: readonly DocumentMatch[], index: number): void => {
		showMatch(list[index])
	}

	// Whether the current match is only the first from the caret, not selected yet: a step forward or Replace shows it
	// first.
	const matchUnseen = (): boolean => {
		const match = matches[active]

		return editor !== undefined && match !== undefined && find.active < 0 && !matchSelected(editor, match)
	}

	// A new search shows its first match from the caret once the results are in (the stories come deferred). One that
	// found nothing is answered too, once every page's stories were searched or the document was edited: a match typed
	// later is not selected under the caret.
	useEffect(() => {
		if (!searching || searchedStories.length === 0) {
			return
		}

		const key = `${find.query}\u0000${String(find.caseSensitive)}\u0000${String(find.wholeWord)}\u0000${find.syntax}`
		const answered = revealedRef.current

		if (answered === key) {
			return
		}

		const version = editor.editVersion
		const passed = answered === KEPT_SEARCH || (typeof answered === "number" && answered !== version)

		if (active < 0 && !passed && (!editor.settled || editor.searchStories() !== searchedStories)) {
			revealedRef.current = version

			return
		}

		revealedRef.current = key

		if (active >= 0 && !passed) {
			showMatch(matches[active])
		}
	})

	// The find bar (Advanced find, Find and replace) opens with the selection's text when it is short and in one
	// paragraph, else with the last search (Word's), whose match shows again unless it is still under way.
	const openFindBar = (replace: boolean): void => {
		const seed = editor === undefined ? undefined : findSeed(editor, find.syntax)

		if (seed !== undefined || !finding) {
			revealedRef.current = null
		}

		setFind(previous => openedFind(previous, replace, seed))
	}

	// Find (Ctrl+F, Home ▸ Find) is the Navigation pane's search box, seeded the same way; a seed lists its results.
	const openNavigationSearch = (): void => {
		const seed = editor === undefined ? undefined : findSeed(editor, find.syntax)

		if (seed !== undefined || !finding) {
			revealedRef.current = null
		}

		setFind(previous => seededFind(previous, seed))
		setNavigation(previous => ({ ...openedNavigation(previous, true), ...(seed === undefined ? {} : { tab: "results" as const }) }))
	}

	const openFind = (replace: boolean): void => {
		if (replace) {
			openFindBar(true)
		} else {
			openNavigationSearch()
		}
	}

	// A result picked in the Navigation pane: the current match, shown.
	const showResult = (index: number): void => {
		setFind(previous => ({ ...previous, active: index }))
		reveal(matches, index)
	}

	const closeNavigation = (): void => {
		setNavigationOpen(false)
		focusEditor()
	}

	const focusEditor = (): void => {
		handleRef.current?.focus()
	}

	const links = useDocxLinkFollow(editor, handleRef, focusEditor)

	// Word's keys the host runs (Track Changes, New Comment, the commands asking for input first), never pressed in a
	// field (the find box, a comment's) nor in a dialog over the editor (portalled: its keys bubble here through React).
	const onHostKey = (event: KeyboardEvent, root: Element): boolean => {
		const target = event.target

		if (
			event.defaultPrevented ||
			isImeKeydown(event) ||
			!keyForEditor(root, target) ||
			inReview(target) ||
			(target instanceof Element && target.matches("input, textarea, select"))
		) {
			return false
		}

		const run = docxKeyFor(event, keyBindings, APPLE)

		if (run?.kind !== "host") {
			return false
		}

		event.preventDefault()

		const action = hostKeyAction(run.type, editor?.snapshot(), readOnly)

		if (action?.kind === "execute") {
			execute(action.command)
		} else if (action?.kind === "input") {
			requestInput(action.type)
		}

		return true
	}

	// F6 and Shift+F6 move between the ribbon and the document, as Word's panes.
	const onPaneKey = (event: KeyboardEvent, root: Element): void => {
		if (event.key !== "F6" || event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey) {
			return
		}

		const ribbon = root.querySelector("[data-office-ribbon]")

		if (ribbon === null) {
			return
		}

		event.preventDefault()

		if (event.target instanceof Node && ribbon.contains(event.target)) {
			focusEditor()
		} else {
			ribbonLanding(ribbon)?.focus()
		}
	}

	// The same keys pressed elsewhere in the editor's layer (focus left on the preview overlay itself after a click, as
	// Safari and macOS Firefox do).
	useEditorLayerKeys(rootRef, (event, root) => {
		if (!onHostKey(event, root)) {
			onPaneKey(event, root)
		}
	})

	// An Escape pressed there closes the preview before it reaches the document, so a comment being written takes it
	// ahead of that.
	useEffect(() => {
		if (commentRequest === null) {
			return
		}

		const key = (event: KeyboardEvent): void => {
			const root = rootRef.current

			if (root !== null && !(event.target instanceof Node && root.contains(event.target))) {
				onCommentEscape(event, root)
			}
		}

		window.addEventListener("keydown", key, true)

		return () => {
			window.removeEventListener("keydown", key, true)
		}
	}, [commentRequest])

	const runRef = useLatestRef((command: DocxEditorCommand, author?: string, options?: ExecuteOptions): void => {
		if (author !== undefined) {
			opened.editing.setAuthor(author, authorInitials)
		}

		// Commands that change nothing (find the next change, field codes) run while read-only too.
		if (!readOnly || !isWriteCommand(command.type)) {
			const done = controls.execute(command)

			// An async command (a field update, a picture) settles later: a failure is told, and a bibliography
			// inserted where the sources name another style is told it is formatted in APA.
			if (typeof done !== "boolean") {
				const context = editor?.body.session.context

				done.then(
					inserted => {
						if (
							inserted &&
							command.type === "bibliography.insert" &&
							context !== undefined &&
							loadedSources(context)?.apa === false
						) {
							toast.info(t("previewDocxBibliographyOtherStyle"))
						}
					},
					(error: unknown) => {
						log.error("docx", "command failed", { type: command.type, error })
						toast.error(t("previewDocxCommandFailed"))
					}
				)
			}
		}

		if (options?.keepFocus !== true) {
			focusEditor()
		}
	})
	// A command the session refuses now asks for nothing; one that records the author asks for the name first.
	// The editor's own snapshot: a component may act right after moving the selection (a control pressed).
	const executeCommand = (command: DocxEditorCommand, options?: ExecuteOptions): void => {
		const now = editor?.snapshot()

		if (now === undefined || (readOnly && isWriteCommand(command.type)) || !now.enabled[command.type]) {
			if (options?.keepFocus !== true) {
				focusEditor()
			}

			return
		}

		if (commandNeedsAuthor(command, now.review)) {
			withAuthor(author => {
				runRef.current(command, author, options)
			})
		} else {
			runRef.current(command, undefined, options)
		}
	}

	useEffect(() => {
		executeRef.current = executeCommand
	})

	// Commands run as one undo step, each only if the session takes it by then.
	const runStepRef = useLatestRef((commands: readonly DocxEditorCommand[], author?: string): void => {
		if (author !== undefined) {
			opened.editing.setAuthor(author, authorInitials)
		}

		editor?.groupHistory(() => {
			for (const command of commands) {
				if (!(readOnly && isWriteCommand(command.type)) && editor.canExecute(command.type)) {
					void editor.execute(command)
				}
			}

			return true
		})
		focusEditor()
	})
	const executeStepRef = useLatestRef((commands: readonly DocxEditorCommand[]): void => {
		const now = editor?.snapshot()

		// The name is asked for once, before the step: its answer comes later, when no step is open any more.
		if (
			!readOnly &&
			now !== undefined &&
			commands.some(command => now.enabled[command.type] && commandNeedsAuthor(command, now.review))
		) {
			withAuthor(author => {
				runStepRef.current(commands, author)
			})
		} else {
			runStepRef.current(commands)
		}
	})
	// For the dialogs that run a command for each thing changed and then close: one Apply, one undo step.
	const [stepChannel] = useState(() => {
		const held: DocxEditorCommand[] = []

		return {
			execute: (command: DocxEditorCommand): void => {
				held.push(command)
			},
			onInputDone: (nonce: number): void => {
				const commands = held.splice(0)

				if (commands.length > 0) {
					executeStepRef.current(commands)
				}

				onInputDone(nonce)
			}
		}
	})

	// Another markup mode: the open document is laid out again in place (its edits kept); one still opening
	// (nothing edited yet) opens again laid out for it.
	const changeMarkup = (mode: DocxMarkupMode): void => {
		if (editor === undefined) {
			if (markupInfo(mode).view !== markupInfo(markupMode).view) {
				setOpened(openEditing(bytes, mode, docxEditStrings(t), writeUnlocked, encryption, backend, protectionUnlocked))
				setPress(null)
			}
		} else {
			const view = markupRelayout(pagesView, mode)

			if (view !== null) {
				opened.editing.setView(view)
			}
		}

		setMarkupMode(mode)
		focusEditor()
	}

	// A password lifts what the editor opened with: the document opens again unlocked (nothing was edited).
	const unlockWrite = (): void => {
		setWriteUnlocked(true)

		if (writeProtection?.password !== undefined) {
			setOpened(openEditing(bytes, markupMode, docxEditStrings(t), true, encryption, backend, protectionUnlocked))
			setPress(null)
		}
	}

	// Review > Protect. Protection that allows edits starts and stops in place (the change is an edit, saved as one);
	// one keeping the document view-only stops by opening it again unlocked (nothing was edited). Lock Tracking
	// records edits under the author's name, asked first. A document saved back as an OpenDocument text or
	// RTF has no protection to start (protectionAvailable).
	const editContext = editor?.body.session.context
	// Changed in place on the context: read as an outside value, so the controls follow.
	const protectionMode = useSyncExternalStore(
		editor === undefined ? subscribeNothing : listener => editor.subscribeSession(listener),
		editContext === undefined
			? noProtection
			: () => (editContext.gate.includes("protected") ? "readOnly" : protectionOf(editContext).mode),
		noProtection
	)
	const formattingLimited = useSyncExternalStore(
		editor === undefined ? subscribeNothing : listener => editor.subscribeSession(listener),
		editContext === undefined ? noFormattingLimit : () => formattingRestricted(editContext),
		noFormattingLimit
	)
	const protectionControls: DocxProtectionControls | undefined =
		editor === undefined || editContext === undefined || !writable || writeProtection !== undefined || !protectionAvailable(editContext)
			? undefined
			: {
					mode: protectionMode,
					formatting: formattingLimited,
					canStart: !readOnly && toolbarSnapshot?.readOnly !== true,
					read: () => documentProtectionOf(editContext),
					set: setting => {
						if (setting === undefined && editContext.gate.includes("protected")) {
							setProtectionUnlocked(true)
							setOpened(openEditing(bytes, markupMode, docxEditStrings(t), writeUnlocked, encryption, backend, true))
							setPress(null)

							return
						}

						const apply = (): void => {
							if (!setDocumentProtection(editContext, editor.sessions, setting)) {
								toast.error(t("previewDocxProtectFailed"))
								focusEditor()

								return
							}

							// The style lists follow (docxStyleList: what the protection locks) with the snapshot it changed.
							focusEditor()
						}

						if (setting?.edit === "trackedChanges") {
							withAuthor(author => {
								opened.editing.setAuthor(author, authorInitials)
								apply()
							})
						} else {
							apply()
						}
					}
				}

	const canReplace = !readOnly && snapshot !== undefined && !snapshot.readOnly
	const findControls: DocxFindControls = {
		query: find.query,
		caseSensitive: find.caseSensitive,
		wholeWord: find.wholeWord,
		syntax: find.syntax,
		invalid: findQueryInvalid(find),
		count: matches.length,
		capped,
		active,
		search: (query, caseSensitive, wholeWord, syntax) => {
			revealedRef.current = null
			setFind(previous => ({
				...previous,
				query,
				caseSensitive,
				wholeWord: wholeWord ?? previous.wholeWord,
				syntax: syntax ?? previous.syntax,
				active: -1
			}))
		},
		step: direction => {
			const next = direction > 0 && matchUnseen() ? active : stepMatch(active, matches.length, direction)

			setFind(previous => ({ ...previous, active: next }))
			reveal(matches, next)
		},
		close: () => {
			setFind(closedFind)
		},
		replace: {
			disabled: !canReplace,
			one: replacement => {
				const match = matches[active]

				if (editor === undefined || match === undefined) {
					return
				}

				if (matchUnseen()) {
					showResult(active)

					return
				}

				const session = editor.storySession(match.story)
				const tr = session === undefined ? null : replaceMatches(session.state, [match], find.query, replacement, findOptions)

				if (session === undefined || tr === null || !session.dispatch(tr)) {
					return
				}

				// The next match takes the replaced one's place.
				const stories = editor.searchStories()
				const after = findInStories(stories, find.query, findOptions, STORY_FIND_LIMIT)
				const next = firstStoryMatchFrom(after, stories, match.story, tr.mapping.map(match.to))

				setFind(previous => ({ ...previous, active: next }))
				reveal(after, next)
			},
			// Every match in every story, however many the find shows; a story without one gets no session.
			all: replacement => {
				if (editor === undefined || matches.length === 0) {
					return
				}

				const outcomes: { result: ReplaceAllResult | null; changed: boolean }[] = []

				for (const { story, doc } of editor.searchStories()) {
					if (findInStories([{ story, doc }], find.query, findOptions, 1).length === 0) {
						continue
					}

					const session = editor.storySession(story)

					if (session === undefined) {
						continue
					}

					const before = session.state.doc
					const result = replaceAll(session.state, find.query, replacement, findOptions)

					if (result !== null && "tr" in result && !session.dispatch(result.tr)) {
						continue
					}

					outcomes.push({ result, changed: session.state.doc !== before })
				}

				const notice = replaceAllStoriesToast(outcomes)

				if (notice?.key === "previewOfficeReplacedCount") {
					toast.success(t(notice.key, { count: notice.count }))
				} else if (notice !== undefined) {
					toast.error(t(notice.key))
				}
			}
		}
	}

	// The editor's own keys pressed in the layer the document is shown in, outside its input (the ribbon, the status
	// bar), and the keys only the host runs; never for one over it. The editor's input takes its keys itself (onFind
	// below) and stops them; preventDefault only once the key is taken.
	const layerKey = (keyboardEvent: KeyboardEvent): boolean => {
		const root = rootRef.current

		if (root === null || keyboardEvent.defaultPrevented || !keyForEditor(root, keyboardEvent.target)) {
			return false
		}

		keyboardEvent.preventDefault()

		return true
	}

	useAction(
		"editor.find",
		keyboardEvent => {
			if (layerKey(keyboardEvent)) {
				openFind(false)
			}
		},
		IN_EDITORS,
		[]
	)
	useAction(
		"docx.replace",
		keyboardEvent => {
			if (layerKey(keyboardEvent)) {
				openFind(true)
			}
		},
		IN_EDITORS,
		[]
	)
	// Mobile view has no pages: Go To finds there, as its input does.
	useAction(
		"docx.goTo",
		keyboardEvent => {
			if (layerKey(keyboardEvent)) {
				if (reflow) {
					openFind(false)
				} else {
					openGoTo()
				}
			}
		},
		IN_EDITORS,
		[reflow]
	)
	// Zoom, as the toolbar's, on the pages only (Mobile view fits its width).
	useAction(
		"docx.zoomIn",
		keyboardEvent => {
			if (!reflow && canZoomIn(zoom) && layerKey(keyboardEvent)) {
				setZoomMode(stepZoom(zoom, 1))
			}
		},
		IN_EDITORS,
		[reflow, zoom]
	)
	useAction(
		"docx.zoomOut",
		keyboardEvent => {
			if (!reflow && canZoomOut(zoom) && layerKey(keyboardEvent)) {
				setZoomMode(stepZoom(zoom, -1))
			}
		},
		IN_EDITORS,
		[reflow, zoom]
	)
	useAction(
		"docx.zoomReset",
		keyboardEvent => {
			if (!reflow && layerKey(keyboardEvent)) {
				setZoomMode(clampZoom(1))
			}
		},
		IN_EDITORS,
		[reflow]
	)
	useAction(
		"docx.wordCount",
		keyboardEvent => {
			if (wordStore !== undefined && layerKey(keyboardEvent)) {
				openWordCount()
			}
		},
		IN_EDITORS,
		[wordStore]
	)
	useAction(
		"docx.navigationPane",
		keyboardEvent => {
			if (layerKey(keyboardEvent)) {
				setNavigationOpen(!navigation.open)
			}
		},
		IN_EDITORS,
		[navigation.open]
	)
	useAction(
		"docx.mobileView",
		keyboardEvent => {
			if (layerKey(keyboardEvent)) {
				setReflow(!reflow)
			}
		},
		IN_EDITORS,
		[reflow, setReflow]
	)
	// Mod+P: the document as a PDF, the editor's print (the browser's would print the app).
	useAction(
		"docx.downloadPdf",
		keyboardEvent => {
			if (pdf.onDownloadPdf !== undefined && layerKey(keyboardEvent)) {
				pdf.onDownloadPdf()
			}
		},
		IN_EDITORS,
		[pdf.onDownloadPdf]
	)

	// Pictures pasted, dropped or picked (Insert menu) go in through this.
	const image = useDocxImageInsert({
		host: opened.editing,
		editor,
		handleRef,
		snapshot: toolbarSnapshot,
		readOnly,
		execute,
		surface,
		...inputChannel
	})

	// A paste or drop into the review layer (a comment's field) stays there.
	const pasteAndDrop: typeof image.handlers = {
		onPasteCapture: event => {
			if (!inReview(event.target)) {
				image.handlers.onPasteCapture?.(event)
			}
		},
		onDragOverCapture: event => {
			if (!inReview(event.target)) {
				image.handlers.onDragOverCapture?.(event)
			}
		},
		onDropCapture: event => {
			if (!inReview(event.target)) {
				image.handlers.onDropCapture?.(event)
			}
		}
	}

	const shortcut = (key: string): string => (APPLE ? `⌘${key}` : `Ctrl+${key}`)

	const blocked = (key: string): void => {
		toast.error(t("previewDocxClipboardBlocked", { shortcut: shortcut(key) }))
	}

	const copy = async (): Promise<void> => {
		const content = handleRef.current?.clipboardContent()

		if (content !== undefined && !(await writeEditorClipboard(content))) {
			blocked("C")
		}

		focusEditor()
	}

	const cut = async (): Promise<void> => {
		const content = handleRef.current?.clipboardContent()

		if (content !== undefined) {
			if (await writeEditorClipboard(content)) {
				handleRef.current?.deleteSelection()
			} else {
				blocked("X")
			}
		}

		focusEditor()
	}

	// Text only: the clipboard's text, without its formatting or pictures (the ribbon's Keep text only).
	const paste = async (textOnly: boolean): Promise<void> => {
		const content = await readEditorClipboard()

		focusEditor()

		if (content === null) {
			blocked("V")
		} else if (textOnly) {
			if (content.text !== undefined && content.text !== "") {
				handleRef.current?.paste({ text: content.text, textOnly: true })
			}
		} else if (!image.paste(content)) {
			handleRef.current?.paste(content)
		}
	}

	// The ribbon's Clipboard group: one object for the editor's life, so a keystroke re-renders no part of the ribbon.
	const clipboardRef = useLatestRef({ cut, copy, paste })
	const [ribbonClipboard] = useState<DocxRibbonClipboard>(() => ({
		cut: () => {
			void clipboardRef.current.cut()
		},
		copy: () => {
			void clipboardRef.current.copy()
		},
		paste: textOnly => {
			void clipboardRef.current.paste(textOnly)
		}
	}))

	const selectAll = (): void => {
		handleRef.current?.selectAll()
		focusEditor()
	}

	// Presses on objects go to their feature while it can change the document (the toolbar's snapshot: it
	// changes only with what that depends on).
	const objectPresses = objectInteractions(setPress, feature => featureEditable(toolbarSnapshot, readOnly, feature))
	// A double click on a MACROBUTTON field runs its macro once macros are enabled for this file (Word's trigger); with
	// them off it is an ordinary press. Never on a single click, hover or focus. In an OpenDocument text, a click on a
	// shape or push button bound to a Basic procedure does (LibreOffice's trigger); only those drawings are found
	// (macroDrawing), and their double click's second press is taken too, so it never edits the label.
	const fieldPress = objectPresses?.field
	const macroPresses: DocxEditorInteractions | undefined =
		editor === undefined || !macros.enabled
			? objectPresses
			: {
					...objectPresses,
					...(macroProject?.host === "basic"
						? {
								macroDrawing: target => {
									if (target.clicks !== 1) {
										return true
									}

									const drawing = docxMacroDrawingPress(editor, target, document.pages[target.page])

									if (drawing === undefined) {
										macros.notInFile()
									} else {
										void macros.trigger(drawing.reference, drawing.shape, drawing.name)
									}

									return true
								}
							}
						: {}),
					field: target => {
						const button = docxMacroButtonPress(editor, target, document.pages[target.page])

						if (button === undefined) {
							return fieldPress?.(target) ?? false
						}

						const reference = macroButtonReference(button.name, macros.projectName)

						if (reference === undefined) {
							macros.notInFile()
						} else {
							void macros.trigger(reference, button.shape)
						}

						return true
					}
				}
	// The Border Painter is on while the caret is in a table the pages show and the document can be changed; a press
	// outside every table (the caret then leaves them) turns it off.
	const painterShown = editor !== undefined && !reflow && !readOnly && toolbarSnapshot?.context.table != null

	if (borderPainter && toolbarSnapshot !== undefined && !painterShown) {
		setBorderPainter(false)
	}

	const painting = borderPainter && painterShown
	// While it is on, a press on the pages draws the pen on the cell edge nearest it, and nothing else takes a press.
	const interactions: DocxEditorInteractions | undefined = painting
		? {
				tableCell: target => {
					const edge = tableCellEdgeOf(editor, target.hit, target.page)

					if (edge === undefined) {
						return false
					}

					editor.select(edge.caret)
					execute({ type: "table.cell.border", edge: edge.edge, border: tablePen })

					return true
				}
			}
		: macroPresses
	const tableBorders: DocxTableBorderTools = {
		pen: tablePen,
		onPen: setTablePen,
		painter: painterShown ? { on: painting, onChange: setBorderPainter } : undefined
	}

	// Escape turns the Border Painter off. Captured on the window so the host's own Escape (closing the preview) does
	// not take it first. An Escape that has an open layer to close is left to it: focus in a menu, popover or dialog,
	// on a control whose popup is expanded (a combobox list keeps focus in its input), or with a ribbon popup open
	// that took no focus (the collapsed ribbon's peek opened by pointer).
	useEffect(() => {
		if (!painting) {
			return
		}

		const key = (event: KeyboardEvent): void => {
			if (event.key !== "Escape" || isImeKeydown(event)) {
				return
			}

			const target = event.target instanceof Element ? event.target : null

			if (
				target?.getAttribute("aria-expanded") === "true" ||
				window.document.querySelector("[data-ribbon-popup][data-open]") !== null
			) {
				return
			}

			const layer = target?.closest('[role="menu"], [role="listbox"], [role="dialog"], [role="alertdialog"]') ?? null
			const root = rootRef.current

			if (layer === null || (root !== null && layer.contains(root))) {
				event.preventDefault()
				event.stopPropagation()
				setBorderPainter(false)
			}
		}

		window.addEventListener("keydown", key, true)

		return () => {
			window.removeEventListener("keydown", key, true)
		}
	}, [painting])
	const onPressDone = (): void => {
		setPress(null)
	}
	// A picker opened from the keyboard gives focus back to the document it was opened from once done.
	const keyboardPressRef = useRef(false)

	useEffect(() => {
		if (press?.pointerType === "keyboard") {
			keyboardPressRef.current = true
		} else if (press === null && keyboardPressRef.current) {
			keyboardPressRef.current = false
			handleRef.current?.focus()
		}
	}, [press])

	// Alt+Down in a dropdown or date control opens its picker at the caret, as Word does.
	const openControlPicker = (): boolean => {
		const control = toolbarSnapshot?.context.control ?? null
		const part =
			control === null
				? null
				: control.type === "dropDownList" || control.type === "comboBox"
					? "list"
					: control.type === "date"
						? "date"
						: null
		const at = handleRef.current?.selectionPoints().end
		const current = editor?.selection()

		if (part === null || at === undefined || editor === undefined || current === undefined) {
			return false
		}

		setPress({
			hit: { kind: "control", story: editor.activeStory, pos: current.from, part },
			page: -1,
			x: 0,
			y: 0,
			clientX: at.x,
			clientY: at.y,
			pointerType: "keyboard",
			pointerId: -1,
			clicks: 1,
			shiftKey: false
		})

		return true
	}
	if (overlayCache.editor !== editor) {
		setOverlayCache({ editor, elements: new Map() })
	}

	const overlayElements = overlayCache.elements
	// The pages lay out again on a keystroke and ask each mounted page for its overlay: a page whose frame and
	// inputs are as they were gets the element it got, so React draws nothing of it again.
	const overlays =
		editor === undefined || !(REVIEW_OVERLAY || OBJECT_OVERLAY)
			? undefined
			: (page: DocxPageOverlay): ReactNode => {
					// The last page asking: entries past it are of pages the document no longer has.
					if (page.index === editor.pageCount - 1) {
						for (const index of overlayElements.keys()) {
							if (index > page.index) {
								overlayElements.delete(index)
							}
						}
					}

					const known = overlayElements.get(page.index)

					if (
						known?.page.width === page.width &&
						known.page.height === page.height &&
						known.page.zoom === page.zoom &&
						known.editor === editor &&
						known.markup === shownMode &&
						known.press === press &&
						known.readOnly === readOnly
					) {
						return known.element
					}

					const element = (
						<>
							{REVIEW_OVERLAY ? (
								<DocxReviewPageOverlay
									page={page}
									editor={editor}
									markup={shownMode}
								/>
							) : null}
							{OBJECT_OVERLAY ? (
								<DocxObjectHandles
									page={page}
									editor={editor}
									press={press}
									readOnly={readOnly}
									execute={execute}
								/>
							) : null}
						</>
					)

					overlayElements.set(page.index, { page, editor, markup: shownMode, press, readOnly, element })

					return element
				}

	// Its own element (not one with the pages'): the pages' props change as they lay out, the layer's do not.
	const reviewLayer =
		editor === undefined ? null : (
			<DocxReviewLayer
				editor={editor}
				markup={shownMode}
				zoom={zoom}
				readOnly={readOnly}
				execute={execute}
				withAuthor={withAuthor}
				press={press?.hit.kind === "commentMarker" ? press : null}
				onPressDone={onPressDone}
				{...inputChannel}
				inputRequest={commentRequest}
			/>
		)

	// What every component acting on objects in the document gets, on either surface (once it opened).
	const objectProps =
		editor === undefined
			? null
			: {
					editor,
					snapshot: toolbarSnapshot,
					surface,
					container: wrapper,
					zoom,
					readOnly,
					execute,
					onPressDone,
					...inputChannel
				}
	const painter: DocxPainterState = editor?.painter === undefined ? "off" : editor.painter.sticky ? "sticky" : "once"
	const cancelPainter = (): void => {
		editor?.setPainter(undefined)
		focusEditor()
	}
	const header = reflow ? null : (toolbarSnapshot?.context.story.header ?? null)
	const hasSelection = selection !== undefined && !selection.empty
	const editable = !readOnly && snapshot !== undefined && !snapshot.readOnly
	const transformAvailable = editable && transformOnDevice
	const menuIssue = menu?.issue

	useAction(
		"app.assistantTransform",
		keyboardEvent => {
			if (!transformAvailable || !hasSelection || !wrapper?.contains(globalThis.document.activeElement)) {
				return
			}

			// Alt+J types a character on a Mac.
			keyboardEvent.preventDefault()
			openTransformMenu(transformHost.selectionRect() ?? wrapper.getBoundingClientRect())
		},
		IN_EDITORS_AND_FIELDS
	)

	// Nothing to format: the Mini toolbar goes (and does not come back when the document can change again).
	if (mini !== null && (!editable || editor === undefined)) {
		setMini(null)
	}

	// After a mouse selection, read in the next frame (Mobile view's selection follows the browser's own): above the
	// line its moving end is on, at the pointer. Not after a double click that moved to another story (a header
	// opened, the body gone back to): Word shows none for it, and it would cover the header's chip.
	const showMiniForSelection = (x: number, y: number, story: number): void => {
		requestAnimationFrame(() => {
			const handle = handleRef.current
			const current = editor?.selection()

			if (handle === null || current === undefined || current.empty || current.node || editor?.activeStory !== story) {
				return
			}

			const points = handle.selectionPoints()
			const end = current.head === current.from ? points.start : points.end

			miniNonce += 1
			setMini({
				kind: "selection",
				at: end === undefined ? { x, y, below: 0 } : { x, y: end.y - end.height, below: end.height },
				pointer: { x, y },
				key: miniNonce
			})
		})
	}
	const closeMini = (focusDocument: boolean): void => {
		setMini(null)

		if (focusDocument) {
			focusEditor()
		}
	}

	if (document.status === "error" || failure !== null) {
		return viewer()
	}

	return (
		<div
			ref={rootRef}
			className="flex size-full flex-col"
			// F6 and Shift+F6 move between the ribbon and the document, as Word's panes.
			onKeyDownCapture={event => {
				onRibbonEscape(event, event.currentTarget, focusEditor, "capture")
			}}
			onKeyDown={event => {
				if (
					!onRibbonEscape(event, event.currentTarget, focusEditor, "bubble") &&
					!onCommentEscape(event.nativeEvent, event.currentTarget) &&
					!onHostKey(event.nativeEvent, event.currentTarget) &&
					pressedIn(event.currentTarget, event.target)
				) {
					onPaneKey(event.nativeEvent, event.currentTarget)
				}
			}}
		>
			<DocxEditToolbar
				fileMenu={
					<DocxFileMenu
						onDownloadPdf={pdf.onDownloadPdf}
						pdfProtected={pdf.pdfProtected}
						liveFile={liveFile}
						template={template === undefined ? undefined : { ...template, blocked: dirty }}
						autosave={{
							checked: settings.autosave,
							disabled: !settings.loaded || !online,
							onChange: next => {
								saveOfficeAutosave(next).catch((error: unknown) => {
									log.warn("office", "autosave setting not saved", { error })
									toast.error(tSettings("settingsDocumentsSaveFailed"))
								})
							}
						}}
					/>
				}
				snapshot={toolbarSnapshot}
				readOnly={readOnly}
				apple={APPLE}
				execute={execute}
				clipboard={ribbonClipboard}
				viewOnly={viewOnly}
				encrypted={
					encryption === undefined && encryptionIntegrity === undefined
						? undefined
						: {
								integrity: encryptionIntegrity ?? "unchecked",
								// Saves keep the password only while the session can save (not read-only, nor write-protected).
								saving: writable && writeProtection === undefined && toolbarSnapshot?.readOnly !== true
							}
				}
				find={{ open: find.open, replace: find.replace, focus: find.focus, controls: findControls }}
				onFindOpen={openFindBar}
				onFindClosed={focusEditor}
				markup={reviewing ? shownMode : null}
				onMarkupChange={changeMarkup}
				review={editor === undefined ? undefined : reviewView(editor)}
				protection={protectionControls}
				paragraphBorderSides={editor === undefined ? undefined : paragraphBorderSidesOf(editor)}
				sectionBreaks={editor === undefined ? undefined : sectionBreaksOf(editor)}
				commandHeld={editor === undefined ? undefined : command => commandHeldOf(editor, command)}
				zoom={zoom}
				zoomFit={zoomMode === "fit"}
				onZoom={change => {
					setZoomMode(
						change === "fit" ? "fit" : typeof change === "number" ? clampZoom(change) : stepZoom(zoom, change === "in" ? 1 : -1)
					)
				}}
				pages={pages}
				onGoTo={page => {
					handleRef.current?.goToPage(page)
				}}
				onGoToClosed={focusEditor}
				reflow={reflow}
				onReflowChange={setReflow}
				surface={surface}
				styleEntries={styleEntries}
				stylesPane={{ open: stylesOpen, onChange: setStylesOpen }}
				fonts={fonts !== null && fonts.editor === editor ? fonts.fonts : NO_FONTS}
				theme={current?.theme ?? []}
				pageColor={document.pageColor}
				painter={painter}
				onPainterCancel={cancelPainter}
				tableBorders={tableBorders}
				fieldCodes={editor?.fieldCodes === true}
				formattingMarks={formattingMarks}
				navigation={{ open: navigation.open, onChange: setNavigationOpen, onSearch: openNavigationSearch }}
				ruler={
					reflow
						? undefined
						: {
								shown: rulerShown,
								onChange: shown => {
									setOfficeViewSettings({ ruler: shown })
								}
							}
				}
				words={wordStore === undefined ? undefined : { store: wordStore, onOpen: openWordCount }}
				readAloud={readAloud === undefined ? undefined : { store: readAloud, onToggle: toggleReadAloud }}
				{...inputChannel}
			/>
			{writeProtection === undefined ? null : (
				<DocxWriteProtectionBar
					protection={writeProtection}
					name={alt}
					onUnlock={unlockWrite}
				/>
			)}
			{autosaveHeld && settings.autosave ? <DocxAutosaveHeldNotice /> : null}
			{macros.banner}
			{macros.dialogs}
			{/* The Navigation pane docks left of the pages, which fit the width left to them. */}
			<div
				ref={setPaneRow}
				className="relative flex min-h-0 flex-1"
			>
				{macros.layer({ prompt: "absolute right-4 bottom-4 z-40 max-w-sm" })}
				{editor === undefined || !navigation.open ? null : (
					<DocxNavigationPane
						editor={editor}
						handleRef={handleRef}
						state={navigation}
						onTab={setNavigationTab}
						onClose={closeNavigation}
						find={findControls}
						results={{ stories: searchedStories, matches }}
						onResult={showResult}
						pages={pages}
						surface={surface}
						readOnly={readOnly}
						focusEditor={focusEditor}
					/>
				)}
				<DocxRulers
					editor={editor}
					handleRef={handleRef}
					shown={rulerShown && !reflow}
					values={toolbarSnapshot?.values}
					enabled={{
						indent: !readOnly && toolbarSnapshot?.enabled["paragraph.indent"] === true,
						tabs: !readOnly && toolbarSnapshot?.enabled["paragraph.tabs"] === true,
						margins:
							!readOnly &&
							editor !== undefined &&
							toolbarSnapshot?.enabled["page.setup"] === true &&
							pageSetupSupportOf(editor, review?.tracking === true).page
					}}
					zoom={zoom}
					execute={execute}
				>
					<ContextMenu
						onOpenChange={(open, details) => {
							if (open) {
								return
							}

							// A press on the Mini toolbar closes the menu and keeps the toolbar, as Word's; else both go.
							const target = details.event.target
							const onMini = target instanceof Node && miniRef.current?.contains(target) === true

							keepMiniRef.current = onMini
							setMini(previous => (previous === null || !onMini ? null : { ...previous, kind: "selection" }))

							if (!onMini) {
								focusEditor()
							}
						}}
					>
						<ContextMenuTrigger
							ref={setWrapper}
							data-preview-surface
							className="relative min-h-0 min-w-0 flex-1 select-auto"
							onKeyDownCapture={event => {
								if (
									event.key === "ArrowDown" &&
									event.altKey &&
									!event.ctrlKey &&
									!event.metaKey &&
									!event.shiftKey &&
									!inReview(event.target) &&
									openControlPicker()
								) {
									event.preventDefault()
									event.stopPropagation()
								}
							}}
							onPointerDownCapture={event => {
								setTouch(event.pointerType === "touch" || event.pointerType === "pen")
								secondaryPressRef.current = APPLE && event.pointerType === "mouse" && event.ctrlKey
								// A press in a popup portaled from here (a balloon's menu) is not one on the pages.
								mousePressRef.current =
									event.pointerType === "mouse" &&
									event.button === 0 &&
									!secondaryPressRef.current &&
									event.target instanceof Node &&
									event.currentTarget.contains(event.target) &&
									!inReview(event.target)
										? (editor?.activeStory ?? null)
										: null

								// Ctrl+Click (Cmd+Click on a Mac) follows a link, placing no caret; a plain click edits it (Word's).
								if (
									event.button !== 0 ||
									!(APPLE ? event.metaKey : event.ctrlKey) ||
									editor === undefined ||
									inReview(event.target)
								) {
									return
								}

								const hit = handleRef.current?.hitTest(event.clientX, event.clientY)
								const link = hit === undefined ? undefined : docxLinkAt(editor, hit.pos)

								if (link !== undefined) {
									event.preventDefault()
									event.stopPropagation()
									links.follow(link)
								}
							}}
							// The format painter paints the selection a press in the document made (Word's).
							onPointerUp={event => {
								// The primary button's release only: a right click opens the context menu, it paints nothing.
								if (
									painter !== "off" &&
									event.isPrimary &&
									event.button === 0 &&
									!secondaryPressRef.current &&
									press === null &&
									event.target instanceof Node &&
									wrapper?.contains(event.target) === true
								) {
									execute({ type: "format.paste" })
								}

								// A selection made with the mouse (dragged, a word or paragraph clicked, Shift+click) shows the Mini
								// toolbar; one the keyboard makes never does.
								if (
									mousePressRef.current !== null &&
									event.pointerType === "mouse" &&
									event.button === 0 &&
									painter === "off" &&
									press === null &&
									editable
								) {
									showMiniForSelection(event.clientX, event.clientY, mousePressRef.current)
								}

								mousePressRef.current = null
							}}
							// Touch gets the touch menu (below), not this menu's long press.
							onTouchStartCapture={event => {
								event.stopPropagation()
							}}
							{...pasteAndDrop}
							onContextMenuCapture={event => {
								// The review layer's balloons and fields keep the browser's own menu (spelling in a comment).
								if (inReview(event.target)) {
									event.stopPropagation()

									return
								}

								const handle = handleRef.current

								if (touch || handle === null || editor === undefined) {
									event.preventDefault()
									event.stopPropagation()

									return
								}

								const hit = handle.hitTest(event.clientX, event.clientY)
								const current = editor.selection()

								// A press outside the selection moves the caret there first, as in Word.
								if (hit !== undefined && (hit.pos < current.from || hit.pos > current.to)) {
									editor.select(hit)
								}

								const pos = hit?.pos ?? current.head
								const issue = spelling?.spellingAt(pos)

								setMenu({
									pos,
									issue,
									suggestions: issue?.kind === "spelling" ? undefined : [],
									link: docxLinkAt(editor, pos)
								})

								// A right click shows the Mini toolbar above the menu (not the keyboard's menu key).
								const native = event.nativeEvent

								if (
									editable &&
									mouseContextMenu({
										button: event.button,
										pointerType: native instanceof PointerEvent ? native.pointerType : undefined
									})
								) {
									miniNonce += 1
									setMini({
										kind: "menu",
										at: { x: event.clientX, y: event.clientY, below: 0 },
										pointer: { x: event.clientX, y: event.clientY },
										key: miniNonce
									})
								} else {
									setMini(null)
								}

								if (issue?.kind === "spelling" && spelling !== undefined) {
									spelling
										.suggestions(pos)
										.then(found => {
											setMenu(previous =>
												previous?.pos === pos
													? { ...previous, suggestions: found.slice(0, MAX_SUGGESTIONS) }
													: previous
											)
										})
										.catch(() => {
											setMenu(previous => (previous?.pos === pos ? { ...previous, suggestions: [] } : previous))
										})
								}
							}}
						>
							{describedBy === undefined ? null : (
								<span
									id={describedBy}
									className="sr-only"
								>
									{t("previewDocxEditorKeys")}
								</span>
							)}
							{editor === undefined ? null : reflow ? (
								<DocxReflowSurface
									editor={editor}
									document={document}
									handleRef={handleRef}
									label={alt}
									{...(describedBy === undefined ? {} : { describedBy })}
									readOnly={readOnly}
									apple={APPLE}
									desktop={DESKTOP}
									keyBindings={keyBindings}
									marks={marks}
									markLabels={markLabels}
									readingLabels={readingLabels}
									onFind={openFind}
									{...(interactions === undefined ? {} : { interactions })}
								/>
							) : (
								<>
									<DocxEditor
										ref={handleRef}
										editor={editor}
										document={document}
										zoom={zoom}
										gap={PAGE_GAP}
										className={painting ? "size-full [&_.fo-docx-page-content]:cursor-cell" : "size-full"}
										label={alt}
										{...(describedBy === undefined ? {} : { describedBy })}
										readOnly={readOnly}
										apple={APPLE}
										desktop={DESKTOP}
										keyBindings={keyBindings}
										onFind={openFind}
										onGoTo={openGoTo}
										onPage={pages.setPage}
										marks={marks}
										markLabels={markLabels}
										readingLabels={readingLabels}
										aside={aside}
										{...(interactions === undefined ? {} : { interactions })}
										{...(overlays === undefined ? {} : { overlays })}
									/>
									{reviewLayer}
									<DocxLayoutBusy busy={document.status === "streaming"} />
								</>
							)}
							{editor === undefined || reflow ? null : (
								<DocxTableBorderDrag
									editor={editor}
									press={press?.hit.kind === "tableBorder" ? press : null}
									onPressDone={onPressDone}
									container={wrapper}
									zoom={zoom}
									readOnly={readOnly}
									execute={execute}
								/>
							)}
							{header === null || toolbarSnapshot === undefined ? null : (
								<DocxHeaderChip
									header={header}
									enabled={toolbarSnapshot.enabled}
									readOnly={readOnly}
									execute={execute}
									onClose={() => {
										editor?.exitStory()
										focusEditor()
									}}
								/>
							)}
							{objectProps === null ? null : (
								<>
									<DocxFormControls
										{...objectProps}
										press={press?.hit.kind === "control" ? press : null}
									/>
									<DocxEquationPopover
										{...objectProps}
										press={press?.hit.kind === "equation" ? press : null}
									/>
									<DocxFieldChip
										{...objectProps}
										press={press?.hit.kind === "field" || press?.hit.kind === "noteRef" ? press : null}
									/>
									<DocxDrawingPress
										{...objectProps}
										press={press?.hit.kind === "drawing" ? press : null}
									/>
									<DocxCommentPopover
										{...objectProps}
										withAuthor={withAuthor}
										press={press?.hit.kind === "commentMarker" ? press : null}
										inputRequest={commentRequest}
									/>
								</>
							)}
							<DocxTouchSelection
								handleRef={handleRef}
								container={wrapper}
								shown={touch && hasSelection && !reflow}
								inBody={editor === undefined || activeStory === editor.body.session.story.story.index}
								selectionKey={
									selection === undefined || !touch
										? ""
										: `${String(selection.anchor)}:${String(selection.head)}:${String(zoom)}`
								}
								actions={{
									cut: editable
										? () => {
												void cut()
											}
										: null,
									copy: () => {
										void copy()
									},
									paste: editable
										? () => {
												void paste(false)
											}
										: null,
									selectAll
								}}
							/>
							{/* The pages' layout rests while Mobile view shows the document: it waits for the editor only. */}
							{editor === undefined || (!reflow && document.status === "loading") ? (
								<LoadingState
									size="lg"
									className="absolute inset-0 text-inherit"
								/>
							) : null}
						</ContextMenuTrigger>
						<ContextMenuContent
							ref={contextMenuRef}
							data-preview-surface
							// Focus stays where a press on the Mini toolbar put it.
							finalFocus={() => {
								const keep = keepMiniRef.current

								keepMiniRef.current = false

								return !keep
							}}
						>
							{transformAvailable && hasSelection ? (
								<>
									<TransformSubmenu
										parts={CONTEXT_MENU_PARTS}
										onPick={choice => {
											const selection = takeTransformSelection()

											if (selection !== null) {
												pickTransform(selection, choice)
											}
										}}
									/>
									<ContextMenuSeparator />
								</>
							) : null}
							{menuIssue?.kind === "spelling" && spelling !== undefined && menu !== null ? (
								<>
									{menu.suggestions === undefined ? (
										<ContextMenuItem disabled>{t("previewDocxSpellingLoading")}</ContextMenuItem>
									) : menu.suggestions.length === 0 ? (
										<ContextMenuItem disabled>{t("previewDocxSpellingNone")}</ContextMenuItem>
									) : (
										menu.suggestions.map(suggestion => (
											<ContextMenuItem
												key={suggestion}
												className="font-medium"
												disabled={!editable}
												onClick={() => {
													spelling.replaceWord(menu.pos, suggestion)
												}}
											>
												{suggestion}
											</ContextMenuItem>
										))
									)}
									<ContextMenuItem
										onClick={() => {
											spelling.ignoreAll(menu.pos)
										}}
									>
										{t("previewDocxSpellingIgnoreAll")}
									</ContextMenuItem>
									<ContextMenuItem
										onClick={() => {
											void spelling.addToDictionary(menu.pos)
										}}
									>
										{t("previewDocxSpellingAdd")}
									</ContextMenuItem>
									<ContextMenuSeparator />
								</>
							) : null}
							{menuIssue?.kind === "repeated" && spelling !== undefined && menu !== null ? (
								<>
									<ContextMenuItem
										disabled={!editable}
										onClick={() => {
											spelling.replaceWord(menu.pos, "")
										}}
									>
										{t("previewDocxSpellingDeleteRepeated")}
									</ContextMenuItem>
									<ContextMenuItem
										onClick={() => {
											spelling.ignoreAll(menu.pos)
										}}
									>
										{t("previewDocxSpellingIgnoreRepeated")}
									</ContextMenuItem>
									<ContextMenuSeparator />
								</>
							) : null}
							{menu?.link === undefined ? null : (
								<>
									<ContextMenuItem
										onClick={() => {
											if (menu.link !== undefined) {
												links.follow(menu.link)
											}
										}}
									>
										{t("previewDocxOpenLink")}
										<MenuShortcut className="text-xs text-muted-foreground">
											{t("previewDocxOpenLinkClick", { modifier: APPLE ? "⌘" : "Ctrl" })}
										</MenuShortcut>
									</ContextMenuItem>
									<ContextMenuSeparator />
								</>
							)}
							<ContextMenuItem
								disabled={!hasSelection || !editable}
								onClick={() => {
									void cut()
								}}
							>
								{t("previewDocxCut")}
							</ContextMenuItem>
							<ContextMenuItem
								disabled={!hasSelection}
								onClick={() => {
									void copy()
								}}
							>
								{t("previewDocxCopy")}
							</ContextMenuItem>
							<ContextMenuItem
								disabled={!editable}
								onClick={() => {
									void paste(false)
								}}
							>
								{t("previewDocxPaste")}
							</ContextMenuItem>
							<ContextMenuSeparator />
							<ContextMenuItem onClick={selectAll}>{t("previewDocxSelectAll")}</ContextMenuItem>
							<DocxContextCommands
								snapshot={toolbarSnapshot}
								readOnly={readOnly}
								execute={execute}
								requestInput={requestInput}
								surface={surface}
							/>
						</ContextMenuContent>
					</ContextMenu>
				</DocxRulers>
				{editor === undefined || !stylesOpen ? null : (
					<DocxStylesPane
						editor={editor}
						snapshot={toolbarSnapshot}
						readOnly={readOnly}
						fonts={fonts !== null && fonts.editor === editor ? fonts.fonts : NO_FONTS}
						theme={current?.theme ?? []}
						execute={execute}
						onClose={() => {
							setStylesOpen(false)
							focusEditor()
						}}
						focusEditor={focusEditor}
					/>
				)}
				{/* Outside the menu's trigger: its presses are not the document's. */}
				{mini === null || paneRow === null ? null : (
					<DocxMiniToolbar
						key={mini.key}
						request={mini}
						container={paneRow}
						bounds={rootRef}
						elementRef={miniRef}
						menu={() => contextMenuRef.current}
						scroller={() => handleRef.current?.scrollElement() ?? null}
						snapshot={toolbarSnapshot}
						readOnly={readOnly}
						execute={execute}
						fonts={fonts !== null && fonts.editor === editor ? fonts.fonts : NO_FONTS}
						styleEntries={styleEntries}
						theme={current?.theme ?? []}
						onClose={closeMini}
						transform={transformAvailable ? openTransformMenu : undefined}
					/>
				)}
				{transformMenu === null || !transformOnDevice ? null : (
					<TransformMenu
						anchor={{ getBoundingClientRect: () => transformMenu.anchor }}
						onPick={choice => {
							pickTransform(transformMenu.selection, choice)
						}}
						onClose={() => {
							setTransformMenu(null)
						}}
					/>
				)}
				{transformRequest === null || !transformOnDevice ? null : (
					<TransformPopover
						request={transformRequest}
						anchor={() => wrapper?.getBoundingClientRect() ?? null}
						onClose={applied => {
							setTransformRequest(null)

							if (!applied) {
								focusEditor()
							}
						}}
					/>
				)}
			</div>
			<DocxEditDocument
				editor={editor}
				pages={pages}
				selection={transformHost}
				editable={!readOnly}
				reflow={reflow}
			/>
			<DocxWordCountDialog
				editor={editor}
				store={wordStore}
				open={wordCountOpen}
				onOpenChange={setWordCountOpen}
			/>
			{authorDialog}
			{links.gate}
			{pdf.prompt}
			{image.dialogs}
			{editor === undefined ? null : (
				<>
					<DocxPageSetupDialog
						editor={editor}
						readOnly={readOnly}
						enabled={toolbarSnapshot?.enabled["page.setup"] === true}
						{...inputChannel}
					/>
					<DocxWatermarkDialog
						editor={editor}
						readOnly={readOnly}
						enabled={toolbarSnapshot?.enabled["page.watermark"] === true}
						media={opened.editing}
						pictures={backend === undefined}
						{...inputChannel}
					/>
				</>
			)}
			<DocxParagraphDialog
				values={toolbarSnapshot?.values}
				tabs={!readOnly && toolbarSnapshot?.enabled["paragraph.tabs"] === true}
				{...inputChannel}
				{...stepChannel}
			/>
			<DocxTabsDialog
				values={toolbarSnapshot?.values}
				execute={execute}
				{...inputChannel}
			/>
			<DocxTablePropertiesDialog
				table={toolbarSnapshot?.context.table ?? null}
				{...inputChannel}
				{...stepChannel}
			/>
			<DocxLanguageDialog
				values={toolbarSnapshot?.values}
				execute={execute}
				{...inputChannel}
			/>
			<DocxFontDialog
				values={toolbarSnapshot?.values}
				strike={toolbarSnapshot?.formats.strike}
				theme={current?.theme ?? []}
				execute={execute}
				{...inputChannel}
			/>
			<DocxNumberingValueDialog
				editor={editor}
				execute={execute}
				{...inputChannel}
			/>
			<DocxListDefineDialog
				execute={execute}
				media={opened.editing}
				editor={editor}
				pictures={backend === undefined}
				{...inputChannel}
			/>
			{editor === undefined ? null : (
				<>
					<DocxTableSplitDialog
						editor={editor}
						readOnly={readOnly}
						{...inputChannel}
					/>
					<DocxTableSortDialog
						editor={editor}
						table={toolbarSnapshot?.context.table ?? null}
						readOnly={readOnly}
						{...inputChannel}
					/>
					<DocxTableConvertDialog
						editor={editor}
						table={toolbarSnapshot?.context.table ?? null}
						readOnly={readOnly}
						{...inputChannel}
					/>
					<DocxTableFormulaDialog
						editor={editor}
						table={toolbarSnapshot?.context.table ?? null}
						readOnly={readOnly}
						{...inputChannel}
					/>
				</>
			)}
		</div>
	)
}
