import { startTransition, useEffect, useRef, useState, useSyncExternalStore, type KeyboardEvent, type ReactNode } from "react"
import { usePresentationSpelling } from "@/features/presentation/hooks/usePresentationSpelling"
import { officeViewSettings } from "@/features/office/lib/officeViewSettings"
import { useTranslation } from "react-i18next"
import type { TFunction } from "i18next"
import { toast } from "sonner"
import { EyeIcon, PresentationIcon } from "lucide-react"
import { addSlideOp, type ShapeRef, type SlideRef } from "@filen/office/core/presentation"
import {
	createShapeSelection,
	createTextEditing,
	disposeFormatPainter,
	firstPlaceholder,
	paintEditorSlide,
	paintSlide,
	PresentationTextEditor,
	selectedShapes,
	selectionKinds,
	SlideView,
	useShapeSelection,
	type PresentationDocument,
	type PresentationStore,
	type ShapeSelection,
	type TextEditing,
	type TextNavigation
} from "@filen/office/react/presentation"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { Spinner } from "@/components/ui/spinner"
import { InputDialog } from "@/components/dialogs/inputDialog"
import type { DriveItem } from "@/features/drive/lib/item"
import type { DriveVariant } from "@/features/drive/lib/preferences"
import { readOnlyOrigin } from "@/features/drive/lib/previewSave.logic"
import { OfficeRibbon, type RibbonGroup, type RibbonTab } from "@/features/office/components/ribbon/officeRibbon"
import { usePhoneWidth } from "@/features/office/components/ribbon/phoneMedia"
import { onRibbonEscape, pressedIn, ribbonLanding } from "@/features/office/components/ribbon/ribbonFocus"
import { keepFocus } from "@/features/office/lib/officeControls"
import { usePreviewDownloadable } from "@/features/preview/lib/accessMode"
import { SlideCanvasContextMenu, SlideListContextMenu } from "@/features/presentation/components/contextMenu"
import { DeckNotes } from "@/features/presentation/components/deckChrome"
import {
	actionLabel,
	DEFAULT_SLIDE_SIZE,
	isTextField,
	onPageKey,
	presentationViewOnlyReasons,
	viewOnlyKey,
	type PresentationViewOnlyReason
} from "@/features/presentation/components/deckChrome.logic"
import { LegacyPresentationBar, type LegacySaveCopy } from "@/features/presentation/components/legacyView"
import { PresentationNotesPane } from "@/features/presentation/components/notesPane"
import { SmartArtPrompts, SmartArtTextPane } from "@/features/presentation/components/smartartTextPane"
import { AnimationPane, AnimationPreview } from "@/features/presentation/components/animationPane"
import { PresentationCommentsPane } from "@/features/presentation/components/commentsPane"
import { resetSlideReview } from "@/features/presentation/components/commentsPane.logic"
import { SelectionPane } from "@/features/presentation/components/selectionPane"
import { createSelectionPane, type SelectionPaneStore } from "@/features/presentation/lib/selectionPane"
import { createAccessibilityPane } from "@/features/presentation/lib/accessibilityPane"
import { AccessibilityPane } from "@/features/presentation/components/accessibilityPane"
import { PresentationFileMenu } from "@/features/presentation/components/presentationFileMenu"
import { usePresentationFind } from "@/features/presentation/components/presentationFind"
import { PresentationMediaFrames } from "@/features/presentation/components/mediaFrame"
import { RULER_PX, SlideRulers } from "@/features/presentation/components/slideRulers"
import { useShownViewAids } from "@/features/presentation/components/viewAids"
import { GridGuidesHost, GuidedShapeLayer, PresentationViewAidsLayer } from "@/features/presentation/components/viewAidsHost"
import { lengthUnit } from "@/features/preview/components/docxEditor.logic"
import { ribbonSlide } from "@/features/presentation/lib/ribbonSlide"
import { usePresentationPictureDrop, usePresentationPictures } from "@/features/presentation/components/ribbon/insertObjects"
import { usePresentationClipboard } from "@/features/presentation/hooks/usePresentationClipboard"
import { fileSource } from "@/features/preview/lib/docxImages"
import { PresentationTableRange, tableCellAt } from "@/features/presentation/components/ribbon/table"
import { presentationTextLabels } from "@/features/presentation/components/ribbon/homeText.logic"
import { TextLinkHost } from "@/features/presentation/components/ribbon/homeTextControls"
import { RibbonDialogsHost } from "@/features/presentation/components/ribbon/ribbonDialogs"
import { SlideFailure } from "@/features/presentation/components/slideFailure"
import { PresentationSlideRail } from "@/features/presentation/components/slideRail"
import { PresentationSlideSorter } from "@/features/presentation/components/slideSorter"
import { documentFocusTarget, macroRunFocusTarget } from "@/features/presentation/lib/documentFocus"
import { sorterThumbWidth } from "@/features/presentation/lib/slideSorter"
import { PresentationOutline } from "@/features/presentation/components/outlineView"
import { MasterViewBar, PresentationMasterRail } from "@/features/presentation/components/masterView"
import { useMasterView } from "@/features/presentation/hooks/useMasterView"
import { levelLabel, levelName } from "@/features/presentation/lib/masterView"
import {
	presentationTabGroups,
	presentationTabs,
	type PresentationContextualTabId,
	type PresentationRibbonContext,
	type PresentationRibbonEditor,
	type PresentationSelectionKind,
	type PresentationTabId
} from "@/features/presentation/components/ribbon/tabs"
import {
	PresentationEditorContext,
	refusalKey,
	usePresentationSession,
	type PresentationEditing,
	type PresentationEditor as Editor,
	type PresentationEditorScope,
	type PresentationMasterView,
	type PresentationViewMode
} from "@/features/presentation/hooks/usePresentationSession"
import { useDeckPresentation, type DeckKeyEvent } from "@/features/presentation/hooks/useDeckPresentation"
import { presentationEditorKey } from "@/features/presentation/lib/keymap/editor"
import { onFormatKey } from "@/features/presentation/lib/formatKeys"
import { presentationZoom, type PresentationZoom, type PresentationZoomChange } from "@/features/presentation/lib/zoom"
import { usePresentationZoom } from "@/features/presentation/hooks/usePresentationZoom"
import { PresentationStatusZoom } from "@/features/presentation/components/ribbon/view"
import { usePresentationTextBindings } from "@/features/presentation/lib/keymap/text"
import { usePresentationPrintSlide } from "@/features/presentation/print/usePresentationPrint"
import { DocxFindField } from "@/features/preview/components/docxToolbar"
import { keyForEditor } from "@/lib/keymap/dialogGuard"
import { useEditorLayerKeys } from "@/lib/keymap/editorLayerKeys"
import { useBindings, useComboFor } from "@/lib/keymap/registry"
import { chordText } from "@/lib/keymap/keyText"
import { useKeyboardLayout } from "@/lib/keymap/layout"
import { parseCombo } from "@filen/shared/keymap"
import { IN_EDITORS, useAction } from "@/lib/keymap/useAction"
import type { PreviewKey } from "@/lib/i18n"
import { PresentationMotionPaths } from "@/features/presentation/components/ribbon/motionPaths"
import { PresentationShapeDrawing } from "@/features/presentation/components/ribbon/shapeDrawing"
import { PresentationShapePoints } from "@/features/presentation/components/ribbon/shapePoints"
import { usePresentationActiveDocument } from "@/features/presentation/hooks/usePresentationActiveDocument"
import { slideTransform } from "@/features/presentation/lib/slideTransformHost"
import { SelectionTransformRoot } from "@/features/assistant/transform/selectionTransform"
import { usePreviewAccessMode } from "@/features/preview/lib/accessMode"
import { useDeckMacros } from "@/features/presentation/hooks/useDeckMacros"

// The presentation editor: the ribbon (File, then the tabs whose groups the deck offers: in a deck that can only be
// viewed that is the View tab and the read-only groups of others), the slide list with its edit commands (selection,
// drag, keys, context menu, section headers), the slide and its notes. Commands are ops the presentation worker
// applies; the overlay saves (Mod+S, File ▸ Save, autosave by the deck's size, lib/autosavePolicy.ts) and the worker
// streams the package to the upload, so no deck is ever whole on this page.

export interface PresentationEditorProps {
	store: PresentationStore
	document: PresentationDocument
	alt: string
	item: DriveItem
	variant: DriveVariant | undefined
	editing: PresentationEditing
	// Save as .pptx of a PowerPoint 97–2003 deck, where a copy may be saved beside the file.
	saveCopy?: LegacySaveCopy | undefined
}

function ViewOnlyBadge({ reasons }: { reasons: readonly PresentationViewOnlyReason[] }) {
	const { t } = useTranslation("preview")

	return (
		<Popover>
			<Badge
				variant="outline"
				className="cursor-pointer text-muted-foreground hover:bg-muted"
				render={<PopoverTrigger aria-label={t("previewPptxEditorViewOnly")} />}
			>
				<EyeIcon data-icon="inline-start" />
				<span className="max-sm:hidden">{t("previewPptxEditorViewOnly")}</span>
			</Badge>
			<PopoverContent
				align="end"
				className="gap-2"
			>
				<p className="font-medium">{t("previewPptxEditorViewOnlyTitle")}</p>
				<ul className="flex list-disc flex-col gap-1 pl-4 text-muted-foreground">
					{reasons.map(reason => (
						<li key={reason}>{t(viewOnlyKey(reason))}</li>
					))}
				</ul>
			</PopoverContent>
		</Popover>
	)
}

// Unsaved changes, or the save under way: always shown while either holds (PowerPoint's save state).
function SaveState({ saving, dirty }: { saving: boolean; dirty: boolean }) {
	const { t } = useTranslation("preview")

	if (saving) {
		return (
			<span
				role="status"
				className="flex shrink-0 items-center gap-1 text-xs text-muted-foreground"
			>
				<Spinner className="size-3" />
				<span className="max-sm:hidden">{t("previewPptxEditorSaving")}</span>
			</span>
		)
	}

	if (!dirty) return null

	return (
		<span
			role="status"
			className="flex shrink-0 items-center gap-1.5 text-xs text-muted-foreground"
			title={t("previewPptxEditorUnsaved")}
		>
			<span
				aria-hidden="true"
				className="size-2 rounded-full bg-primary"
			/>
			<span className="max-sm:sr-only">{t("previewPptxEditorUnsaved")}</span>
		</span>
	)
}

const TAB_LABELS: Record<PresentationTabId | PresentationContextualTabId, PreviewKey> = {
	slideMaster: "previewPptxRibbonTabSlideMaster",
	home: "previewOfficeRibbonTabHome",
	insert: "previewOfficeRibbonTabInsert",
	design: "previewPptxRibbonTabDesign",
	transitions: "previewPptxRibbonTabTransitions",
	animations: "previewPptxRibbonTabAnimations",
	slideShow: "previewPptxRibbonTabSlideShow",
	review: "previewOfficeRibbonTabReview",
	view: "previewOfficeRibbonTabView",
	arrange: "previewPptxRibbonTabArrange",
	shapeFormat: "previewPptxRibbonTabShapeFormat",
	picture: "previewPptxRibbonTabPicture",
	table: "previewPptxRibbonTabTable",
	chart: "previewPptxRibbonTabChart",
	video: "previewPptxRibbonTabVideo",
	audio: "previewPptxRibbonTabAudio",
	smartartDesign: "previewPptxRibbonTabSmartArtDesign",
	smartartFormat: "previewPptxRibbonTabSmartArtFormat"
}

const NO_KINDS: ReadonlySet<PresentationSelectionKind> = new Set()
const NO_GROUPS: readonly RibbonGroup[] = []

// The ribbon, its own component with props that hold still while the user pages slides: the slide in view reaches it
// only while shapes on it are selected (`render`, what its commands act on), so a slide switch with nothing selected
// gives its groups the same context and the whole command row is skipped. `commands` false: the command row's groups
// are not mounted yet (the first mount paints the slide and the rail first).
function PresentationRibbon({
	editable,
	info,
	session,
	render,
	kinds,
	shapes,
	command,
	text,
	tab,
	onTab,
	commands,
	file,
	status,
	replacement,
	masterView,
	masterLevel
}: {
	editable: boolean
	info: PresentationDocument["info"]
	session: PresentationDocument["session"]
	render: PresentationRibbonEditor["render"]
	// What the selection holds (the constant empty set while nothing is selected).
	kinds: ReadonlySet<PresentationSelectionKind>
	shapes: ShapeSelection
	command: PresentationRibbonEditor["command"]
	text: TextEditing
	tab: string
	onTab: (tab: string) => void
	commands: boolean
	file: ReactNode
	status: ReactNode
	replacement: ReactNode
	// The Slide Master view is open.
	masterView: boolean
	// What it shows.
	masterLevel: "master" | "layout" | undefined
}) {
	const { t } = useTranslation("preview")
	// The context's: the default namespace's, as the group files are given it (they pass ns: "preview").
	const { t: groupT } = useTranslation()
	const phone = usePhoneWidth()
	// A text ribbon editor too (TextLinkHost): its text store is always there.
	const editor = info === undefined || session === undefined ? undefined : { info, render, selection: shapes, command, session, text }
	const context: PresentationRibbonContext = {
		editable,
		phone,
		selection: kinds,
		t: groupT,
		masterView,
		...(masterLevel === undefined ? {} : { masterLevel }),
		...(editor === undefined ? {} : { editor })
	}
	// A tab with nothing to offer here (its slice has no commands yet, or none for a deck that can only be viewed) is
	// not shown.
	const shownTabs = presentationTabs(context).filter(shown => presentationTabGroups(shown, context).length > 0)
	const tabs: RibbonTab[] = shownTabs.map(shown => ({
		id: shown.id,
		label: t(TAB_LABELS[shown.id]),
		...("selection" in shown ? { contextual: true } : {})
	}))
	const active = shownTabs.find(shown => shown.id === tab) ?? shownTabs[0]
	const groups = active === undefined || !commands ? NO_GROUPS : presentationTabGroups(active, context)

	return (
		<>
			<OfficeRibbon
				label={t("previewOfficeRibbon")}
				commandsLabel={t("previewOfficeRibbonCommands")}
				tabs={tabs}
				tab={active?.id ?? ""}
				onTab={onTab}
				file={file}
				status={status}
				groups={groups}
				replacement={replacement}
			/>
			{/* The body's link key (Mod+K) opens the link dialog, as the ribbon's Link does. */}
			{editor === undefined || !editable ? null : (
				<TextLinkHost
					editor={editor}
					editable={editable}
				/>
			)}
			{/* The dialogs the ribbon's commands open, outliving the overflow menu they may run from. */}
			{editor === undefined ? null : <RibbonDialogsHost editor={editor} />}
		</>
	)
}

// A key the editor takes: React's from its root, or the page's for one pressed elsewhere in its layer.
type EditorKeyEvent = DeckKeyEvent & { readonly target: EventTarget | null; readonly defaultPrevented: boolean }

// F6 and Shift+F6 move between the ribbon and the slide, as PowerPoint's panes.
function onPaneKey(event: EditorKeyEvent, root: Element, focusSlide: () => void): boolean {
	if (event.key !== "F6" || event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey) return false

	const ribbon = root.querySelector("[data-office-ribbon]")

	if (ribbon === null) return false

	event.preventDefault()

	if (event.target instanceof Node && ribbon.contains(event.target)) focusSlide()
	else ribbonLanding(ribbon)?.focus()

	return true
}

// The keys the editor takes wherever it has focus (outside a text being typed in, bar New Slide from a slide's text or
// the notes, as PowerPoint); the rail's own take the selection.
function onEditorKey(
	event: EditorKeyEvent,
	editor: Editor,
	overrides: Readonly<Record<string, string>>,
	zoom: (change: PresentationZoomChange) => void,
	selectionPane: SelectionPaneStore,
	focusSlide: () => void,
	master: PresentationMasterView
): void {
	if (event.defaultPrevented) return

	// In the Slide Master view, New Slide and Duplicate act on layouts (PowerPoint's Insert Layout, Duplicate Layout).
	const inMaster = master.ref !== undefined
	const add = inMaster
		? master.insertLayout
		: () => {
				editor.slides.add()
			}
	const duplicate = inMaster ? master.duplicateLayout : editor.slides.duplicate

	const action = presentationEditorKey(event, overrides)

	// Alt+F10 opens the Selection Pane (into it) and closes it, wherever the editor has focus, as PowerPoint does.
	if (action === "presentation.selectionPane") {
		event.preventDefault()
		selectionPane.toggle(true)

		// Closed from inside it: focus goes back to the slide rather than to nowhere.
		if (!selectionPane.getSnapshot().open && event.target instanceof Element && event.target.closest("[data-selection-pane]") !== null)
			focusSlide()

		return
	}

	if (isTextField(event.target)) {
		if (
			action === "presentation.newSlide" &&
			editor.editable &&
			event.target instanceof Element &&
			event.target.closest("[data-fo-text-editor]") !== null
		) {
			event.preventDefault()
			add()
		}

		return
	}

	switch (action) {
		case "presentation.undo":
			event.preventDefault()
			editor.undo()
			return
		case "presentation.redo":
			event.preventDefault()
			editor.redo()
			return
		case "presentation.newSlide":
			event.preventDefault()
			add()
			return
		case "presentation.duplicateSlide":
			event.preventDefault()
			duplicate()
			return
		// Kept from the browser, whose own Ctrl+Plus would scale the ribbon with the slide.
		case "presentation.zoomIn":
			event.preventDefault()
			zoom("in")
			return
		case "presentation.zoomOut":
			event.preventDefault()
			zoom("out")
			return
		case "presentation.zoomFit":
			event.preventDefault()
			zoom("fit")
			return
		default:
			return
	}
}

// The Slide Master view's rail keys: Delete removes the layout shown.
function onMasterRailKey(
	event: KeyboardEvent<HTMLDivElement>,
	editor: Editor,
	master: PresentationMasterView,
	overrides: Readonly<Record<string, string>>
): boolean {
	if (!editor.editable || presentationEditorKey(event, overrides) !== "presentation.deleteSlide") return false

	event.preventDefault()
	event.stopPropagation()
	master.deleteLayout()

	return true
}

// The rail's keys: Delete, the moves and Select all act on the slides selected there.
function onRailKey(event: KeyboardEvent<HTMLDivElement>, editor: Editor, overrides: Readonly<Record<string, string>>): boolean {
	const action = presentationEditorKey(event, overrides)
	const run = (command: () => void): boolean => {
		event.preventDefault()
		// The editor's root would page slides or run the key again.
		event.stopPropagation()
		command()

		return true
	}

	if (!editor.editable) return false

	switch (action) {
		case "presentation.deleteSlide":
			return run(editor.slides.remove)
		case "presentation.moveSlideUp":
			return run(() => {
				editor.slides.nudge(-1)
			})
		case "presentation.moveSlideDown":
			return run(() => {
				editor.slides.nudge(1)
			})
		case "presentation.moveSlideFirst":
			return run(() => {
				editor.slides.nudge("first")
			})
		case "presentation.moveSlideLast":
			return run(() => {
				editor.slides.nudge("last")
			})
		case "presentation.selectAllSlides":
			return run(editor.selectAll)
		default:
			return false
	}
}

function noticesToasts(deck: PresentationDocument, store: PresentationStore, t: TFunction<"preview">): void {
	for (const notice of deck.notices) {
		if (notice.kind === "saveReverted") {
			toast.warning(t("previewPptxEditorSaveReverted", { count: notice.ops }))
			store.dismissNotice(notice)
		} else if (notice.kind === "jumpsRewritten") {
			toast.info(t("previewPptxEditorJumpsRewritten", { count: notice.count }))
			store.dismissNotice(notice)
		}
	}
}

export function PresentationEditor({ store, document: deck, alt, item, variant, editing, saveCopy }: PresentationEditorProps) {
	const { writable, renamed, onDirtyChange, saveRef, onSave, requestSave, onAutosave } = editing

	const { t } = useTranslation("preview")
	const phone = usePhoneWidth()
	// The body's keys, with the user's overrides.
	const textBindings = usePresentationTextBindings()
	const textSpelling = usePresentationSpelling()
	const downloads = usePreviewDownloadable()
	const overrides = useBindings()
	// Save's key as the user bound it (none when unbound), for the notice of a deck that never saves by itself.
	const saveChord = parseCombo(useComboFor("preview.save"))[0]
	const keyboardLayout = useKeyboardLayout()
	// The device's choice (Settings, Office) as the deck opens; the View tab changes them after.
	const [railOpen, setRailOpen] = useState(() => officeViewSettings().slideRail)
	// The media play controls' layer, above the selection layer.
	const [mediaControls, setMediaControls] = useState<HTMLDivElement | null>(null)
	const [notesOpen, setNotesOpen] = useState(() => officeViewSettings().notesPane)
	const [selectedTab, setSelectedTab] = useState<string>("home")
	const [editingText, setEditingText] = useState<ShapeRef | undefined>(undefined)
	// The body Find opened to show a match in: only that open leaves focus where it is (another open names a ref of its own).
	const [foundText, setFoundText] = useState<ShapeRef | undefined>(undefined)
	const [sectionDialog, setSectionDialog] = useState<"add" | "rename" | null>(null)
	// The shapes selected on the slide in view (the canvas, the ribbon and the keys share it), one per open deck.
	const [shapes] = useState(createShapeSelection)
	const shapeState = useShapeSelection(shapes)
	// The body open in the text editor (one store per deck: the ribbon's text groups read it), and its shape.
	const [text] = useState(createTextEditing)
	// The Selection Pane's state, this editor's own (closed when the deck opens).
	const [selectionPane] = useState(createSelectionPane)
	// The Accessibility pane's state, this editor's own (closed when the deck opens).
	const [accessibilityPane] = useState(createAccessibilityPane)
	// Where a double-click entered the body (slide px): the first caret goes there; "all": Enter, its text selected.
	const [textAt, setTextAt] = useState<{ readonly x: number; readonly y: number } | "all" | undefined>(undefined)
	// The find field in place of the command row (Mod+F; with its replace field, the editors' replace key).
	const [find, setFind] = useState({ open: false, replace: false, focus: 0 })
	// The ribbon's command row mounts in a transition after the first paint: its controls are most of the editor's
	// mount, which a transition renders in slices instead of one long task.
	const [commands, setCommands] = useState(false)
	const canvasRef = useRef<HTMLDivElement | null>(null)
	// The slide view's zoom, and Ctrl/Cmd+wheel (a trackpad pinch) on the slide, as the document editor's page.
	const { scale, setScale, zoomMode, zoomBy } = usePresentationZoom(canvasRef)
	// View ▸ Presentation Views, and the Slide Sorter's own zoom (its thumbnails' size; fit: 100%).
	const [viewMode, setViewMode] = useState<PresentationViewMode>("normal")
	const [sorterZoom, setSorterZoom] = useState<PresentationZoom>("fit")
	const sorterScale = sorterZoom === "fit" ? 1 : sorterZoom
	const sorterZoomBy = (change: PresentationZoomChange): void => {
		setSorterZoom(previous => presentationZoom(previous, previous === "fit" ? 1 : previous, change))
	}
	const rootRef = useRef<HTMLDivElement | null>(null)
	const info = deck.info
	const reasons = presentationViewOnlyReasons(
		info?.gate ?? [],
		info?.format,
		variant === undefined ? null : readOnlyOrigin(item, variant),
		{ writable, renamed }
	)
	const editor = usePresentationSession({
		store,
		document: deck,
		text,
		writable: writable && reasons.length === 0,
		onAutosave: reasons.length === 0 ? onAutosave : undefined
	})
	const count = deck.slides.length
	const index = editor.current

	// The assistant's edits (✨, the slide's Assistant menu, the notes draft): the signed-in user's, never on a public link's
	// page.
	const assisted = usePreviewAccessMode() === "authed"
	const editable = editor.editable && assisted
	// The body being edited as the selection transform's host (✨, Alt+J), also what is selected in it for the open
	// document.
	const transformHost = slideTransform(text, () => editable)

	usePresentationActiveDocument(deck, index, editor.editable, transformHost, text)
	usePresentationPrintSlide(deck.session, editor.currentRef)

	// The Slide Master view's rename dialog.
	const [renaming, setRenaming] = useState(false)
	const slideRender = editor.currentRef === undefined ? undefined : deck.renders.get(editor.currentRef)
	const masterView = useMasterView({
		store,
		document: deck,
		editor,
		slideLayout: slideRender?.layout,
		onRename: () => {
			setRenaming(true)
		}
	})
	const master: PresentationMasterView = {
		...masterView,
		open: () => {
			setEditingText(undefined)
			setViewMode("normal")
			masterView.open()
			setSelectedTab("slideMaster")
		},
		close: () => {
			setEditingText(undefined)
			masterView.close()
			setSelectedTab("view")
		}
	}
	const inMaster = masterView.ref !== undefined
	// The Outline view and the Slide Sorter show a deck with slides, outside the Slide Master view.
	const sorter = viewMode === "sorter" && !inMaster && count > 0
	const outline = viewMode === "outline" && !inMaster && count > 0
	const viewZoomBy = sorter ? sorterZoomBy : zoomBy
	const setMode = (next: PresentationViewMode): void => {
		setEditingText(undefined)

		if (inMaster) master.close()
		// The slide's objects are not shown in the Slide Sorter: none stays selected for the ribbon.
		if (next === "sorter") shapes.clear()

		setViewMode(next)
	}

	// The view is offered only at desktop width: a window narrowed to phone width while it is open closes it.
	if (phone && inMaster) master.close()

	// What the canvas shows and edits: the layout or master in the Slide Master view, else the slide in view.
	const ref: SlideRef | undefined = masterView.ref ?? editor.currentRef
	const render = ref === undefined ? undefined : deck.renders.get(ref)
	// A slide whose newer state could not be rendered keeps showing the render it has.
	const failure = ref === undefined || render !== undefined ? undefined : deck.failedRenders.get(ref)
	// The slide in view and the selection as last seen. A change of either ends the body open in the text editor (its
	// text sent as it unmounts): another slide in view than the body's, or other shapes selected on the same slide than
	// the body's own. Only a change does: a body may open before its slide shows or its shape is selected.
	const [seen, setSeen] = useState({ ref, slide: shapeState.slide, ids: shapeState.ids })
	// The body a selection ended.
	const [endedText, setEndedText] = useState<ShapeRef | undefined>(undefined)

	if (seen.ref !== ref || seen.slide !== shapeState.slide || seen.ids !== shapeState.ids) {
		setSeen({ ref, slide: shapeState.slide, ids: shapeState.ids })

		if (editingText !== undefined) {
			const ids = shapeState.ids
			const selected =
				seen.slide === shapeState.slide && (ids.length !== seen.ids.length || ids.some((id, index) => id !== seen.ids[index]))

			if (seen.ref !== ref && editingText.slide !== ref) {
				setEditingText(undefined)
			} else if (selected && (ids.length !== 1 || ids[0] !== editingText.id)) {
				setEditingText(undefined)
				setEndedText(editingText)
			}
		}
	}

	// Focus that was in that body (a command selected what it added) goes to the slide's shapes; anywhere else it stays.
	useEffect(() => {
		const active = document.activeElement

		if (endedText !== undefined && (active === null || active === document.body))
			canvasRef.current?.querySelector<HTMLElement>("[data-fo-shape-edit]")?.focus({ preventScroll: true })
	}, [endedText])

	// Speaker notes being drafted for the slide in view (its notes pane shows the draft); another slide ends it.
	const [notesDraft, setNotesDraft] = useState<SlideRef | null>(null)

	if (notesDraft !== null && notesDraft !== ref) setNotesDraft(null)

	// A draft is offered for a slide (never a layout or master) of an editable deck with text of its own and no notes.
	const notesDraftOffered =
		editable &&
		!inMaster &&
		render?.notesText === "" &&
		render.layers.some(layer => layer.box !== undefined && layer.text !== undefined)
	const startNotesDraft = (): void => {
		if (ref === undefined) return

		setEditingText(undefined)
		setNotesOpen(true)
		setNotesDraft(ref)
	}
	const size = info?.size ?? DEFAULT_SLIDE_SIZE
	const viewAids = useShownViewAids(store, info)

	useEffect(() => {
		store.setWindow(index)
	}, [store, index])

	// A new slide's wait for its first render (navigateText), released once it opens, by the next wait, once the slide
	// is gone or out of view, and on unmount: the store closes its deck only when its last listener leaves.
	const slideWait = useRef<{ readonly slide: SlideRef; readonly off: () => void } | undefined>(undefined)
	const releaseSlideWait = (): void => {
		slideWait.current?.off()
		slideWait.current = undefined
	}

	useEffect(() => {
		if (slideWait.current !== undefined && slideWait.current.slide !== ref) releaseSlideWait()
	}, [ref])

	useEffect(
		() => () => {
			slideWait.current?.off()
			slideWait.current = undefined
		},
		[]
	)

	// The Comments pane's state and the review the panes last showed are this deck's: closed with it.
	useEffect(() => resetSlideReview, [])

	// The Format Painter is this deck's: left on, it goes with the deck (its document listeners and its hold on the
	// session). Not the ribbon's: a sticky painter stays on while the user switches ribbon tabs.
	useEffect(
		() => () => {
			disposeFormatPainter(text)
		},
		[text]
	)

	// The body a cell or placeholder key went to (the one it left is closed, its text sent): another cell or
	// placeholder, a cell of a row added at the table's bottom, or the first placeholder of a new slide on this layout.
	const navigateText = (to: TextNavigation): void => {
		setTextAt(undefined)

		if (to.kind === "open") {
			shapes.set([to.shape.id])
			setEditingText(to.shape)

			return
		}

		setEditingText(undefined)

		if (to.kind === "addRow") {
			void editor.command({ family: "table", kind: "insertRows", target: to.table, at: to.at, count: 1 }).then(result => {
				if (result.ok) setEditingText(to.shape)
			})

			return
		}

		const layout = render?.layout

		// A layout or master has no slide after it to add: nothing opens for the keys held since.
		if (layout === undefined || inMaster) {
			text.drop()

			return
		}

		const at = index + 1

		void editor.run(addSlideOp(at, layout), at).then(ok => {
			const added = ok ? store.getSnapshot().slides[at]?.ref : undefined

			if (added === undefined) return

			// Its first placeholder opens once the new slide has rendered.
			const open = (): boolean => {
				const shown = store.getSnapshot().renders.get(added)

				if (shown === undefined) return false

				const first = firstPlaceholder(shown)

				if (first === undefined) {
					// No placeholder to type into.
					text.drop()
				} else {
					// The selection's slide first: a set on the slide before would go with it.
					shapes.show(added)
					shapes.set([first.id])
					setEditingText(first)
				}

				return true
			}

			releaseSlideWait()

			if (open()) return

			const off = store.subscribe(() => {
				if (!store.getSnapshot().slides.some(slide => slide.ref === added) || open()) releaseSlideWait()
			})

			slideWait.current = { slide: added, off }
		})
	}

	// The slide takes focus as the deck opens (unless something else already has it), so keys page slides from the
	// start instead of reaching the preview's own file paging.
	useEffect(() => {
		const active = document.activeElement

		if (active === null || active === document.body || active.contains(canvasRef.current))
			canvasRef.current?.focus({ preventScroll: true })
	}, [])

	useEffect(() => {
		startTransition(() => {
			setCommands(true)
		})
	}, [])

	useEffect(() => {
		noticesToasts(deck, store, t)
	}, [deck, store, t])

	// Typing the worker has not answered yet is unsaved too: closing or leaving in that window asks.
	const typing = useSyncExternalStore(
		listener => text.subscribe(listener),
		() => text.pending
	)
	const dirty = deck.dirty || typing || editor.drafted

	// Told again on each edit: the overlay may have let go of the earlier ones (a discard for a new presentation).
	useEffect(() => {
		onDirtyChange(dirty)
	}, [dirty, typing, deck.revision, onDirtyChange])

	// The overlay saves through this while the deck can be saved here.
	const saveSource = editor.editable ? editor.saveSource : undefined

	useEffect(() => {
		if (saveSource === undefined) {
			return undefined
		}

		saveRef.current = saveSource

		return () => {
			if (saveRef.current === saveSource) {
				saveRef.current = null
			}
		}
	}, [saveRef, saveSource])

	const go = (next: number): void => {
		if (next >= 0) editor.go(next)
	}

	// The document's focus (Find closing, Escape on the ribbon).
	const focusDocument = (): void => {
		documentFocusTarget(rootRef.current, text.active !== undefined, canvasRef.current)?.focus({ preventScroll: true })
	}

	// The deck's macros: its banner, and the click actions that name one (in the show, and Ctrl+click on the slide).
	const anon = usePreviewAccessMode() === "anon"
	const { macros, onMacroAction } = useDeckMacros({
		deck,
		editor,
		text,
		item,
		fileName: alt,
		anon,
		rootRef,
		focusDocument: () => {
			macroRunFocusTarget(rootRef.current, text.active !== undefined, canvasRef.current)?.focus({ preventScroll: true })
		},
		requestSave
	})
	const show = useDeckPresentation({
		store,
		deck,
		index,
		go,
		focusSlide: canvasRef,
		editable: editor.editable,
		macro: onMacroAction,
		macroEscape: macros.escape,
		macroLayer: macros.layer({ overlay: "z-[2147483647]", prompt: "fixed right-4 bottom-4 z-[2147483647] max-w-md", keepFocus: true })
	})
	// View > Ruler, over the slide in view (not the Slide Sorter's or the Outline view's thumbnails).
	const rulers = viewAids.ruler && !show.showing && (count > 0 || inMaster) && !sorter && !(outline && phone)
	const findControls = usePresentationFind({
		session: deck.session,
		info,
		current: index,
		revision: deck.revision,
		latest: () => store.getSnapshot(),
		editor: {
			text,
			selection: shapes,
			// A match is on a slide, which the Slide Master view does not show.
			show: at => {
				if (inMaster) master.close()

				go(at)
			},
			openText: shape => {
				setTextAt(undefined)
				setEditingText(shape)
				setFoundText(shape)
			},
			command: editor.command
		},
		onReplaced: count => {
			toast.success(t("previewPptxFindReplaced", { count }))
		}
	})
	const openFind = (replace: boolean): void => {
		setFind(previous =>
			previous.open
				? { ...previous, replace: previous.replace || replace, focus: previous.focus + 1 }
				: { open: true, replace, focus: 0 }
		)
	}

	// Find opens for keys pressed in the editor's layer, never in a dialog over it.
	const onFindKey = (
		keyboardEvent: { readonly target: EventTarget | null; readonly defaultPrevented: boolean; preventDefault: () => void },
		replace: boolean
	): void => {
		const root = rootRef.current
		// The editor's own layer (keyForEditor): the preview overlay is itself a dialog, and a dialog over the editor portals
		// out of it.
		if (root === null || keyboardEvent.defaultPrevented || !keyForEditor(root, keyboardEvent.target)) {
			return
		}

		keyboardEvent.preventDefault()
		openFind(replace)
	}

	useAction(
		"editor.find",
		keyboardEvent => {
			onFindKey(keyboardEvent, false)
		},
		IN_EDITORS
	)
	useAction(
		"editor.replace",
		keyboardEvent => {
			onFindKey(keyboardEvent, true)
		},
		IN_EDITORS
	)
	const focusCanvas = (): void => {
		canvasRef.current?.focus()
	}

	// The same keys pressed elsewhere in the editor's layer (focus left on the preview overlay itself after a click, as
	// Safari and macOS Firefox do): the show's, the panes' and the editor's shortcuts. Paging stays the slide's own.
	useEditorLayerKeys(rootRef, (event, root) => {
		if (show.onKey(event) || onPaneKey(event, root, focusCanvas)) return

		onEditorKey(event, editor, overrides, viewZoomBy, selectionPane, focusCanvas, master)
	})

	const scope: PresentationEditorScope = {
		editor,
		view: {
			railOpen,
			notesOpen,
			toggleRail: () => {
				setRailOpen(open => !open)
			},
			toggleNotes: () => {
				setNotesOpen(open => !open)
			},
			startShow: show.startShow,
			startShowFrom: show.startShowFrom,
			startPresenter: show.startPresenter,
			startRehearsal: show.startRehearsal,
			startRecording: show.startRecording,
			save: () => {
				onSave()
			},
			askSection: setSectionDialog,
			openFind,
			zoom: sorter
				? { scale: sorterScale, fit: sorterZoom === "fit", set: sorterZoomBy }
				: { scale, fit: zoomMode === "fit", set: zoomBy },
			master,
			mode: viewMode,
			setMode
		}
	}
	const session = deck.session
	// The slide's editor (its selection layer); the ribbon builds its own (PresentationRibbon).
	const slideEditor: PresentationRibbonEditor | undefined =
		info === undefined || session === undefined
			? undefined
			: { info, render, selection: shapes, command: editor.command, session, text }
	// Pictures pasted or dropped on the slide go in as inserted pictures.
	const pictureDrop = usePresentationPictureDrop(slideEditor)
	const pictures = usePresentationPictures(slideEditor)
	const clipboard = usePresentationClipboard({
		editor,
		canvas: ref,
		masterView: inMaster,
		selection: shapes,
		slideEditor,
		rootRef,
		takePictures: files => {
			void pictures.take(files.map(fileSource))
		},
		t
	})
	const scoped: PresentationEditorScope = { ...scope, clipboard, selectionPane, accessibilityPane }
	const ribbonRender = shapeState.slide === ref && shapeState.ids.length > 0 ? render : undefined
	const kinds = ribbonRender === undefined ? NO_KINDS : selectionKinds(selectedShapes(ribbonRender, shapeState))
	const fileMenu = (
		<PresentationFileMenu
			context={{
				editable: editor.editable,
				downloads,
				item,
				...(info === undefined ? {} : { format: info.format }),
				...(session === undefined ? {} : { session }),
				...(saveCopy === undefined ? {} : { saveCopy }),
				text
			}}
		/>
	)
	const status = (
		<>
			<SaveState
				saving={editor.saving}
				dirty={deck.dirty || editor.drafted}
			/>
			{reasons.length > 0 ? <ViewOnlyBadge reasons={reasons} /> : null}
			{count === 0 ? null : <PresentationStatusZoom />}
			<Button
				variant="ghost"
				size="sm"
				className="shrink-0 gap-1 px-2"
				disabled={count === 0}
				onMouseDown={keepFocus}
				onClick={show.startShow}
			>
				<PresentationIcon />
				<span className="text-xs max-sm:sr-only">{t("previewPptxRibbonPresent")}</span>
			</Button>
		</>
	)
	const replacement = find.open ? (
		<div className="flex min-w-0 flex-1 justify-center">
			<DocxFindField
				key={find.replace ? "replace" : "find"}
				find={findControls}
				focus={find.focus}
				onClosed={() => {
					setFind({ open: false, replace: false, focus: 0 })
					focusDocument()
				}}
				replaceOpen={find.replace}
			/>
		</div>
	) : undefined
	const tier = editor.autosave.tier
	const autosaveNotice =
		editor.editable && tier.kind === "off"
			? [
					saveChord === undefined
						? t(
								tier.reason === "encrypted"
									? "previewPptxEditorAutosaveOffEncryptedNoticeNoKey"
									: "previewPptxEditorAutosaveOffLargeNoticeNoKey"
							)
						: t(
								tier.reason === "encrypted"
									? "previewPptxEditorAutosaveOffEncryptedNotice"
									: "previewPptxEditorAutosaveOffLargeNotice",
								{
									shortcut: chordText(saveChord, keyboardLayout)
								}
							)
				]
			: []

	return (
		<PresentationEditorContext value={scoped}>
			<div
				ref={rootRef}
				role="region"
				aria-label={alt}
				className="relative flex size-full flex-col"
				onKeyDownCapture={event => {
					onRibbonEscape(event, event.currentTarget, focusDocument, "capture")
				}}
				onKeyDown={event => {
					// The show's keys first: while it runs the editor takes none (no edit reaches the deck under it).
					if (show.onKey(event)) return

					if (
						onRibbonEscape(event, event.currentTarget, focusDocument, "bubble") ||
						(pressedIn(event.currentTarget, event.target) && onPaneKey(event, event.currentTarget, focusCanvas)) ||
						onFormatKey(event, slideEditor, editor.editable, overrides)
					)
						return

					onEditorKey(event, editor, overrides, viewZoomBy, selectionPane, focusCanvas, master)
					onPageKey(event, show.showing, step => {
						if (!inMaster) {
							go(step === "first" ? 0 : step === "last" ? count - 1 : index + step)

							return
						}

						// The Slide Master view pages through its masters and layouts.
						const levels = masterView.levels
						const at = levels.findIndex(level => level.ref === masterView.ref)
						const next =
							levels[
								step === "first"
									? 0
									: step === "last"
										? levels.length - 1
										: Math.max(0, Math.min(levels.length - 1, at + step))
							]

						if (next !== undefined) master.show(next.ref)
					})
				}}
			>
				<PresentationRibbon
					editable={editor.editable}
					info={info}
					session={session}
					render={ribbonSlide(render, ref, shapeState)}
					kinds={kinds}
					shapes={shapes}
					command={editor.command}
					text={text}
					tab={selectedTab}
					onTab={setSelectedTab}
					commands={commands}
					file={fileMenu}
					status={status}
					replacement={replacement}
					masterView={inMaster}
					masterLevel={masterView.level?.kind}
				/>
				{inMaster ? <MasterViewBar /> : null}
				<LegacyPresentationBar
					format={info?.format}
					copyExtension={info?.pptxCopyExtension}
					saveCopy={saveCopy}
				/>
				{macros.banner}
				<DeckNotes
					deck={deck}
					extra={autosaveNotice}
					macroBanner={macros.present}
				/>
				<div className={phone ? "flex min-h-0 flex-1 flex-col-reverse" : "flex min-h-0 flex-1"}>
					{inMaster ? (
						<PresentationMasterRail
							document={deck}
							store={store}
							levels={masterView.levels}
							master={master}
							onCommandKey={event => onMasterRailKey(event, editor, master, overrides)}
						/>
					) : sorter ? (
						<SlideListContextMenu>
							<PresentationSlideSorter
								document={deck}
								store={store}
								current={index}
								thumbWidth={sorterThumbWidth(sorterScale, phone)}
								onSelect={editor.go}
								onOpen={at => {
									editor.go(at)
									setViewMode("normal")
									// Once the slide is shown again.
									requestAnimationFrame(focusCanvas)
								}}
								{...(editor.editable
									? {
											edit: {
												selected: editor.selectedIndices,
												onExtend: editor.extend,
												onMove: editor.slides.moveTo,
												onCommandKey: event => onRailKey(event, editor, overrides)
											}
										}
									: {})}
							/>
						</SlideListContextMenu>
					) : outline ? (
						<PresentationOutline
							deck={deck}
							editor={editor}
							current={index}
							phone={phone}
						/>
					) : railOpen && count > 0 ? (
						<SlideListContextMenu>
							<PresentationSlideRail
								document={deck}
								store={store}
								current={index}
								onSelect={editor.go}
								{...(editor.editable
									? {
											edit: {
												selected: editor.selectedIndices,
												onExtend: editor.extend,
												onMove: editor.slides.moveTo,
												onCommandKey: event => onRailKey(event, editor, overrides)
											}
										}
									: {})}
							/>
						</SlideListContextMenu>
					) : null}
					{show.showing || sorter ? null : (
						<SmartArtTextPane
							editor={slideEditor}
							editable={editor.editable}
							phone={phone}
						/>
					)}
					{/* Kept mounted under the Slide Sorter (and the Outline view at phone widths), so the slide comes back as it was. */}
					<SelectionTransformRoot
						host={transformHost}
						readOnly={!editable}
						className={sorter || (outline && phone) ? "hidden" : "flex min-h-0 min-w-0 flex-1 flex-col"}
					>
						<SlideCanvasContextMenu
							editor={slideEditor}
							disabled={show.showing}
							// Not while the draft is shown: nothing would start, and the closing menu gives no focus back.
							onDraftNotes={notesDraftOffered && !(notesOpen && notesDraft !== null) ? startNotesDraft : undefined}
							onEditText={shape => {
								setTextAt(undefined)
								setEditingText(shape)
							}}
						>
							<div
								ref={canvasRef}
								data-preview-surface
								data-fo-slide-canvas
								tabIndex={0}
								{...(slideEditor === undefined ? {} : pictureDrop)}
								// The ring shows for the selection layer too while it has focus and nothing selected to show it (an
								// outline in forced colours, which drop the ring).
								className="relative min-h-0 flex-1 bg-muted/40 p-3 ring-ring/30 outline-none focus-visible:ring-[3px] has-[[data-fo-shape-edit][data-fo-empty]:focus-visible]:ring-[3px] forced-colors:has-[[data-fo-shape-edit][data-fo-empty]:focus-visible]:outline-2 forced-colors:has-[[data-fo-shape-edit][data-fo-empty]:focus-visible]:outline-solid"
								// The rulers take the canvas's top and left edges.
								style={rulers ? { paddingTop: RULER_PX + 12, paddingLeft: RULER_PX + 12 } : undefined}
							>
								{rulers ? (
									<SlideRulers
										canvasRef={canvasRef}
										size={size}
										scale={scale}
										unit={lengthUnit(navigator.language)}
									/>
								) : null}
								{count === 0 && !inMaster ? (
									<p className="flex size-full items-center justify-center p-4 text-center text-sm text-muted-foreground">
										{t("previewPptxEmptyDeck")}
									</p>
								) : show.showing ? null : (
									<SlideView
										render={render}
										size={size}
										painter={editor.editable ? paintEditorSlide : paintSlide}
										{...(session === undefined ? {} : { session })}
										label={
											masterView.level === undefined
												? t("previewPptxSlideLabel", { current: index + 1, total: count })
												: levelLabel(t, masterView.level)
										}
										actionLabel={(action, layer) => actionLabel(t, action, layer)}
										mode={editor.editable ? "edit" : "view"}
										actions={show.actions}
										className="size-full"
										{...(zoomMode === "fit" ? {} : { zoom: zoomMode })}
										onScale={setScale}
										overlay={
											slideEditor === undefined ? (
												<>
													<PresentationMediaFrames
														render={render}
														session={session}
														scale={scale}
														notices={deck.notices}
														actions={show.actions}
													/>
													{info === undefined ? null : (
														<PresentationViewAidsLayer
															editor={editor}
															info={info}
															shown={viewAids}
															scale={scale}
														/>
													)}
												</>
											) : (
												<>
													{/* The media under the selection layer; their play controls in the layer above it (below). */}
													<PresentationMediaFrames
														render={render}
														session={slideEditor.session}
														scale={scale}
														notices={deck.notices}
														actions={show.actions}
														controlsHost={mediaControls}
													/>
													<GuidedShapeLayer
														editor={editor}
														slideEditor={slideEditor}
														info={info}
														shown={viewAids}
														scale={scale}
														onEnterText={(shape, at, options) => {
															setTextAt(at ?? (options?.selectAll === true ? "all" : undefined))
															// A table opens the cell under the press.
															setEditingText(tableCellAt(render, shape, at))
														}}
													/>
													<PresentationTableRange
														editor={slideEditor}
														scale={scale}
													/>
													<PresentationMotionPaths
														editor={slideEditor}
														scale={scale}
													/>
													<PresentationShapeDrawing
														editor={slideEditor}
														scale={scale}
													/>
													<PresentationShapePoints
														editor={slideEditor}
														scale={scale}
													/>
													<div
														ref={setMediaControls}
														className="pointer-events-none absolute inset-0"
													/>
													<SmartArtPrompts
														editor={slideEditor}
														scale={scale}
													/>
													{editingText === undefined || editingText.slide !== ref ? null : (
														<PresentationTextEditor
															key={`${String(editingText.slide)}:${String(editingText.id)}:${editingText.cell === undefined ? "" : `${String(editingText.cell.row)}:${String(editingText.cell.col)}`}`}
															session={slideEditor.session}
															shape={editingText}
															scale={scale}
															editing={text}
															bindings={textBindings}
															{...(textSpelling === undefined ? {} : { spelling: textSpelling })}
															labels={presentationTextLabels(t)}
															{...(render === undefined ? {} : { render })}
															{...(textAt === undefined
																? {}
																: textAt === "all"
																	? { selectAll: true }
																	: { at: textAt })}
															leaveFocus={editingText === foundText}
															readOnly={!editor.editable}
															onNavigate={navigateText}
															onExit={() => {
																setEditingText(undefined)
															}}
															onRefused={reason => {
																toast.error(t(refusalKey(reason)))
															}}
														/>
													)}
												</>
											)
										}
									/>
								)}
								{ref === undefined || failure === undefined || show.showing ? null : (
									<SlideFailure
										key={ref}
										reason={failure}
										onRetry={() => {
											store.retryRender(ref)
										}}
									/>
								)}
								{show.showing ? null : show.refusedNote("canvas")}
								{show.showing || slideEditor === undefined ? null : <AnimationPreview editor={slideEditor} />}
							</div>
						</SlideCanvasContextMenu>
						{count > 0 && !inMaster ? (
							<PresentationNotesPane
								text={render?.notesText ?? ""}
								spelling={textSpelling}
								phone={phone}
								collapsed={!notesOpen}
								onCollapsedChange={collapsed => {
									setNotesOpen(!collapsed)
								}}
								{...(editor.editable && slideEditor !== undefined
									? {
											editor: slideEditor,
											otherEditing: editingText !== undefined,
											onEditStart: () => {
												setEditingText(undefined)
												setNotesDraft(null)
											},
											draft: {
												active: notesDraft !== null && notesDraft === ref,
												onStart: notesDraftOffered ? startNotesDraft : undefined,
												onClose: () => {
													setNotesDraft(null)
												}
											}
										}
									: {})}
							/>
						) : null}
					</SelectionTransformRoot>
					{show.showing || inMaster || sorter ? null : (
						<AnimationPane
							editor={slideEditor}
							editable={editor.editable}
							phone={phone}
						/>
					)}
					{show.showing || inMaster || sorter ? null : (
						<PresentationCommentsPane
							editor={slideEditor}
							editable={editor.editable}
							phone={phone}
						/>
					)}
					{/* Docked right of the slide, as PowerPoint's. */}
					{show.showing || sorter ? null : (
						<SelectionPane
							editor={slideEditor}
							store={selectionPane}
							editable={editor.editable}
							phone={phone}
							onLeave={focusCanvas}
						/>
					)}
					{show.showing || inMaster || sorter ? null : (
						<AccessibilityPane
							editor={slideEditor}
							store={accessibilityPane}
							deck={store}
							revision={deck.revision}
							phone={phone}
							onShow={go}
							onLeave={focusCanvas}
						/>
					)}
				</div>
				{show.layer}
				{show.showing ? null : macros.layer({ prompt: "absolute right-4 bottom-4 z-40 max-w-md" })}
				{macros.dialogs}
				<GridGuidesHost editor={editor} />
				<InputDialog
					open={renaming && masterView.level !== undefined}
					pending={false}
					title={t("previewPptxMasterRenameTitle")}
					body={t("previewPptxMasterRenameBody")}
					label={t("previewPptxMasterRenameLabel")}
					initialValue={masterView.level === undefined ? "" : levelName(t, masterView.level)}
					submitLabel={t("previewPptxMasterRenameSubmit")}
					validate={value => value.trim() !== ""}
					onOpenChange={open => {
						if (!open) setRenaming(false)
					}}
					onSubmit={value => {
						const node = masterView.ref

						setRenaming(false)

						if (node !== undefined) void editor.command({ family: "slide", kind: "renameLayout", node, name: value.trim() })
					}}
				/>
				<InputDialog
					open={sectionDialog !== null}
					pending={false}
					title={t(sectionDialog === "rename" ? "previewPptxEditorRenameSectionTitle" : "previewPptxEditorAddSectionTitle")}
					body={
						sectionDialog === "rename"
							? t("previewPptxEditorRenameSectionBody", { name: editor.slides.section?.name ?? "" })
							: t("previewPptxEditorAddSectionBody")
					}
					label={t("previewPptxEditorSectionName")}
					initialValue={sectionDialog === "rename" ? (editor.slides.section?.name ?? "") : t("previewPptxEditorUntitledSection")}
					submitLabel={t(sectionDialog === "rename" ? "previewPptxEditorSectionRename" : "previewPptxEditorSectionAdd")}
					validate={value => value.trim() !== ""}
					onOpenChange={open => {
						if (!open) setSectionDialog(null)
					}}
					onSubmit={value => {
						if (sectionDialog === "rename") editor.slides.renameSection(value)
						else editor.slides.addSection(value)

						setSectionDialog(null)
					}}
				/>
			</div>
		</PresentationEditorContext>
	)
}
