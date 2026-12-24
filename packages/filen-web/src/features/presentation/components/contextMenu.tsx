import { useRef, useState, type ReactNode } from "react"
import { useTranslation } from "react-i18next"
import { toast } from "sonner"
import {
	BringToFrontIcon,
	ClipboardPasteIcon,
	CopyIcon,
	CopyPlusIcon,
	EyeOffIcon,
	GroupIcon,
	MousePointerClickIcon,
	PaintBucketIcon,
	PlusIcon,
	RotateCcwIcon,
	ScissorsIcon,
	SendToBackIcon,
	SparklesIcon,
	TextCursorInputIcon,
	TextQuoteIcon,
	Trash2Icon,
	UngroupIcon
} from "lucide-react"
import {
	canGroup,
	canUngroup,
	canZOrder,
	resetSlideOps,
	setLayoutOps,
	zOrderOp,
	type ShapeRef,
	type SlideRef,
	type ZOrder
} from "@filen/office/core/presentation"
import type { PresentationLayoutInfo } from "@filen/office/dom/presentation"
import { boundsOf, selectedShapes } from "@filen/office/react/presentation"
import {
	ContextMenu,
	ContextMenuCheckboxItem,
	ContextMenuContent,
	ContextMenuGroup,
	ContextMenuItem,
	ContextMenuLabel,
	ContextMenuSeparator,
	ContextMenuSub,
	ContextMenuSubContent,
	ContextMenuSubTrigger,
	ContextMenuTrigger
} from "@/components/ui/context-menu"
import { contextMenuPoint, isContextMenuKey } from "@/features/presentation/components/contextMenu.logic"
import { isTextField, layoutLabel, layoutsByMaster } from "@/features/presentation/components/deckChrome.logic"
import { BackgroundDialog } from "@/features/presentation/components/design/backgroundDialog"
import { actionDialog, altTextDialog, runGrouping, useArrange } from "@/features/presentation/components/ribbon/arrange"
import { useRibbonDialog } from "@/features/presentation/components/ribbon/ribbonDialogs"
import type { PresentationRibbonEditor } from "@/features/presentation/components/ribbon/tabs"
import { usePresentationEditor } from "@/features/presentation/hooks/usePresentationSession"
import { presentationShortcutKeys } from "@/features/presentation/lib/keymap/editor"
import type { ClipboardScope } from "@/features/presentation/lib/presentationClipboard"
import { isMacPlatform } from "@/lib/keymap/kbd.logic"
import { MenuShortcut } from "@/components/ui/menuShortcut"
import { useKeyboardLayout } from "@/lib/keymap/layout"
import { useBindings } from "@/lib/keymap/registry"
import { useTransformOffered } from "@/features/assistant/store/useAssistantOnDevice"
import { usePreviewAccessMode } from "@/features/preview/lib/accessMode"
import { TransformMenuEntries } from "@/features/assistant/transform/transformMenu"
import { CONTEXT_MENU_PARTS, type TransformPick } from "@/features/assistant/transform/transformMenuParts"
import { ShapeTransformPopover, type ShapeTransformRequest } from "@/features/presentation/components/shapeTransformPopover"
import { readShapeTexts, SHAPE_TRANSFORM_MAX_BODIES, shapeTransformTargets } from "@/features/presentation/lib/shapeTextTransform"
import { TextSpellingMenuItems } from "@/features/presentation/components/textSpellingMenu"
import { textSpellingMenu, type TextSpellingMenu } from "@filen/office/react/presentation"

// The slide list's context menu (right click, or a long press on touch): the slide commands on the selection, as in
// PowerPoint's slide pane: Cut, Copy, Paste, New, Duplicate, Delete, Layout, Reset, Hide, Move (the way touch moves slides) and the
// sections. A right click on a slide outside the selection selects it first. A deck that can only be viewed has no
// menu here.

const MAC = isMacPlatform()

// Plain text at the item's end, as shadcn's menu shortcut: a key chip on the glass menu over a slide is too faint.
function Shortcut({ keys }: { keys: readonly string[] }) {
	return <MenuShortcut className="text-xs tracking-widest text-muted-foreground">{keys.join(MAC ? "" : "+")}</MenuShortcut>
}

function LayoutSubItems({
	layouts,
	checked,
	onChoose
}: {
	layouts: readonly PresentationLayoutInfo[]
	checked: SlideRef | undefined
	onChoose: (layout: SlideRef) => void
}) {
	const { t } = useTranslation("preview")
	const groups = layoutsByMaster(layouts)

	return groups.map((group, index) => (
		<ContextMenuGroup key={group.master}>
			{index > 0 ? <ContextMenuSeparator /> : null}
			{groups.length > 1 ? <ContextMenuLabel>{t("previewPptxRibbonMasterNumber", { number: index + 1 })}</ContextMenuLabel> : null}
			{group.layouts.map(layout => (
				<ContextMenuCheckboxItem
					key={layout.ref}
					closeOnClick
					checked={layout.ref === checked}
					onCheckedChange={() => {
						onChoose(layout.ref)
					}}
				>
					{layoutLabel(t, layout)}
				</ContextMenuCheckboxItem>
			))}
		</ContextMenuGroup>
	))
}

// Cut, Copy and Paste, first in both menus as in PowerPoint's; `cuts`: there is a selection to cut or copy.
// `separated`: a separator after them (none where they end the menu).
function ClipboardItems({ at, cuts, separated = true }: { at: ClipboardScope; cuts: boolean; separated?: boolean }) {
	const { t } = useTranslation("preview")
	const clipboard = usePresentationEditor()?.clipboard

	if (clipboard === undefined) return null

	return (
		<>
			<ContextMenuItem
				disabled={!cuts}
				onClick={() => {
					clipboard.copy(true, at)
				}}
			>
				<ScissorsIcon />
				{t("previewPptxClipboardCut")}
				<Shortcut keys={[MAC ? "⌘" : "Ctrl", "X"]} />
			</ContextMenuItem>
			<ContextMenuItem
				disabled={!cuts}
				onClick={() => {
					clipboard.copy(false, at)
				}}
			>
				<CopyIcon />
				{t("previewPptxClipboardCopy")}
				<Shortcut keys={[MAC ? "⌘" : "Ctrl", "C"]} />
			</ContextMenuItem>
			<ContextMenuItem
				onClick={() => {
					clipboard.paste()
				}}
			>
				<ClipboardPasteIcon />
				{t("previewPptxClipboardPaste")}
				<Shortcut keys={[MAC ? "⌘" : "Ctrl", "V"]} />
			</ContextMenuItem>
			{separated ? <ContextMenuSeparator /> : null}
		</>
	)
}

// The slide (its place in the deck) under an event; null beside the slides.
function slideIndexAt(target: EventTarget): number | null {
	const item = target instanceof Element ? target.closest<HTMLElement>("[data-fo-index]") : null
	const at = Number(item?.dataset["foIndex"] ?? Number.NaN)

	return Number.isInteger(at) ? at : null
}

export function SlideListContextMenu({ children }: { children: ReactNode }) {
	const { t } = useTranslation("preview")
	const scope = usePresentationEditor()
	const overrides = useBindings()
	const keyLayout = useKeyboardLayout()
	// The slide the last touch started on: a long press opens the menu for it.
	const pressedRef = useRef<number | null>(null)

	if (scope?.editor.editable !== true) return children

	const { editor, view } = scope
	const slides = editor.slides
	const any = editor.selection.length > 0
	const index = editor.current
	const count = editor.document.slides.length
	const hidden = editor.document.slides.some(slide => slide.hidden && editor.selection.includes(slide.ref))
	const pptx = editor.document.info?.format === "pptx"
	const firstSelected = editor.document.slides.findIndex(slide => editor.selection.includes(slide.ref))
	const lastSelected = count - 1 - [...editor.document.slides].reverse().findIndex(slide => editor.selection.includes(slide.ref))
	// A slide outside the selection takes its place, as a click would select it.
	const select = (at: number | null): void => {
		if (at !== null && !editor.selectedIndices.has(at)) editor.go(at)
	}

	return (
		<ContextMenu
			onOpenChange={open => {
				const pressed = pressedRef.current

				pressedRef.current = null

				if (open) select(pressed)
			}}
		>
			<ContextMenuTrigger
				render={<div className="contents" />}
				onContextMenu={event => {
					pressedRef.current = null
					select(slideIndexAt(event.target))
				}}
				onTouchStart={event => {
					// A long press opens the menu without a contextmenu event (iOS Safari sends none); a touch that scrolls
					// selects nothing.
					pressedRef.current = slideIndexAt(event.target)
				}}
			>
				{children}
			</ContextMenuTrigger>
			<ContextMenuContent data-preview-surface>
				<ClipboardItems
					at="slides"
					cuts={any}
				/>
				<ContextMenuItem
					disabled={editor.layouts.length === 0}
					onClick={() => {
						slides.add()
					}}
				>
					<PlusIcon />
					{t("previewPptxEditorMenuNewSlide")}
					<Shortcut keys={presentationShortcutKeys("presentation.newSlide", overrides, keyLayout)} />
				</ContextMenuItem>
				<ContextMenuItem
					disabled={!any}
					onClick={slides.duplicate}
				>
					<CopyPlusIcon />
					{t("previewPptxEditorMenuDuplicate")}
					<Shortcut keys={presentationShortcutKeys("presentation.duplicateSlide", overrides, keyLayout)} />
				</ContextMenuItem>
				<ContextMenuItem
					disabled={!any}
					onClick={slides.remove}
				>
					<Trash2Icon />
					{t("previewPptxEditorMenuDelete")}
					<Shortcut keys={presentationShortcutKeys("presentation.deleteSlide", overrides, keyLayout)} />
				</ContextMenuItem>
				<ContextMenuSeparator />
				<ContextMenuSub>
					<ContextMenuSubTrigger disabled={!any || editor.layouts.length === 0}>
						{t("previewPptxEditorMenuLayout")}
					</ContextMenuSubTrigger>
					<ContextMenuSubContent
						data-preview-surface
						className="max-h-[min(28rem,var(--available-height))] overflow-y-auto"
					>
						<LayoutSubItems
							layouts={editor.layouts}
							checked={editor.currentLayout}
							onChoose={slides.setLayout}
						/>
					</ContextMenuSubContent>
				</ContextMenuSub>
				<ContextMenuItem
					disabled={!any}
					onClick={slides.reset}
				>
					<RotateCcwIcon />
					{t("previewPptxEditorMenuReset")}
				</ContextMenuItem>
				<ContextMenuCheckboxItem
					closeOnClick
					disabled={!any}
					checked={hidden}
					onCheckedChange={slides.toggleHidden}
				>
					<EyeOffIcon />
					{t("previewPptxEditorMenuHide")}
				</ContextMenuCheckboxItem>
				<ContextMenuSub>
					<ContextMenuSubTrigger disabled={!any || count < 2}>{t("previewPptxEditorMenuMove")}</ContextMenuSubTrigger>
					<ContextMenuSubContent data-preview-surface>
						<ContextMenuItem
							disabled={firstSelected <= 0}
							onClick={() => {
								slides.nudge("first")
							}}
						>
							{t("previewPptxEditorMenuMoveFirst")}
							<Shortcut keys={presentationShortcutKeys("presentation.moveSlideFirst", overrides, keyLayout)} />
						</ContextMenuItem>
						<ContextMenuItem
							disabled={firstSelected <= 0}
							onClick={() => {
								slides.nudge(-1)
							}}
						>
							{t("previewPptxEditorMenuMoveUp")}
							<Shortcut keys={presentationShortcutKeys("presentation.moveSlideUp", overrides, keyLayout)} />
						</ContextMenuItem>
						<ContextMenuItem
							disabled={lastSelected >= count - 1}
							onClick={() => {
								slides.nudge(1)
							}}
						>
							{t("previewPptxEditorMenuMoveDown")}
							<Shortcut keys={presentationShortcutKeys("presentation.moveSlideDown", overrides, keyLayout)} />
						</ContextMenuItem>
						<ContextMenuItem
							disabled={lastSelected >= count - 1}
							onClick={() => {
								slides.nudge("last")
							}}
						>
							{t("previewPptxEditorMenuMoveLast")}
							<Shortcut keys={presentationShortcutKeys("presentation.moveSlideLast", overrides, keyLayout)} />
						</ContextMenuItem>
					</ContextMenuSubContent>
				</ContextMenuSub>
				{pptx ? (
					<>
						<ContextMenuSeparator />
						<ContextMenuItem
							disabled={index < 0 || count === 0}
							onClick={() => {
								view.askSection("add")
							}}
						>
							{t("previewPptxEditorAddSection")}
						</ContextMenuItem>
						<ContextMenuItem
							disabled={slides.section === undefined}
							onClick={() => {
								view.askSection("rename")
							}}
						>
							{t("previewPptxEditorRenameSection")}
						</ContextMenuItem>
						<ContextMenuItem
							disabled={slides.section === undefined}
							onClick={slides.removeSection}
						>
							{t("previewPptxEditorRemoveSection")}
						</ContextMenuItem>
					</>
				) : null}
			</ContextMenuContent>
		</ContextMenu>
	)
}

// ---- the slide canvas ---------------------------------------------------------------------------------------------

// The slide's context menu (right click, a long press on touch, Shift+F10 or the Menu key), as PowerPoint's: on
// shapes (the selection layer selects what a right click lands on first) Edit Text, Group, the stacking order, Alt
// Text and Action; on the slide itself New Slide, Layout, Reset Slide and Format Background, on the slide in view. A
// marked word in the body being edited gets its spelling menu; elsewhere in that body and in the fields the browser's
// own menu shows. No menu in a deck that can only be viewed, nor while the show runs.

const Z_FRONT: readonly { readonly to: ZOrder; readonly label: "previewPptxBringToFront" | "previewPptxBringForward" }[] = [
	{ to: "front", label: "previewPptxBringToFront" },
	{ to: "forward", label: "previewPptxBringForward" }
]
const Z_BACK: readonly { readonly to: ZOrder; readonly label: "previewPptxSendToBack" | "previewPptxSendBackward" }[] = [
	{ to: "back", label: "previewPptxSendToBack" },
	{ to: "backward", label: "previewPptxSendBackward" }
]

// A press in a body being edited or in a field: the browser's menu there.
function inText(target: EventTarget | null): boolean {
	return isTextField(target) || (target instanceof Element && target.closest("[data-fo-text-editor]") !== null)
}

// How long after a key opened the menu the browser's own menu event for that key is still taken as its echo.
const KEY_ECHO_MS = 1000

// "✨ Assistant ▸": the rewrite menu's entries on the selected shapes' text, or on every text box of the slide; only
// where the model can run.
function AssistantSubmenu({
	onTransform,
	onDraftNotes
}: {
	onTransform: (pick: TransformPick) => void
	onDraftNotes?: (() => void) | undefined
}) {
	const { t } = useTranslation("assistant")
	// Never on a public link's page: the assistant is the signed-in user's.
	const signedIn = usePreviewAccessMode() === "authed"
	const offered = useTransformOffered() && signedIn
	// The draft takes focus: this closing submenu, which returns it on its own, gives none back.
	const [drafting, setDrafting] = useState(false)

	if (!offered) return null

	return (
		<>
			<ContextMenuSeparator />
			<ContextMenuSub>
				<ContextMenuSubTrigger>
					<SparklesIcon aria-hidden="true" />
					{t("assistantMenuAssistant")}
				</ContextMenuSubTrigger>
				<ContextMenuSubContent
					data-preview-surface
					finalFocus={drafting ? false : undefined}
				>
					<TransformMenuEntries
						parts={CONTEXT_MENU_PARTS}
						onPick={onTransform}
					/>
					{onDraftNotes === undefined ? null : (
						<>
							<ContextMenuSeparator />
							<ContextMenuItem
								onClick={() => {
									setDrafting(true)
									onDraftNotes()
								}}
							>
								{t("assistantMenuDraftNotes")}
							</ContextMenuItem>
						</>
					)}
				</ContextMenuSubContent>
			</ContextMenuSub>
		</>
	)
}

// The menu's items; their dialogs show in the ribbon's dialog host, which outlives the menu.
function CanvasMenuItems({
	ribbon,
	onEditText,
	onTransform,
	onDraftNotes
}: {
	ribbon: PresentationRibbonEditor
	onEditText: () => void
	onTransform: (pick: TransformPick) => void
	onDraftNotes: (() => void) | undefined
}) {
	const { t } = useTranslation("preview")
	const scope = usePresentationEditor()
	const openDialog = useRibbonDialog(ribbon).open
	const { slide, selected, ids, order, run } = useArrange(ribbon)

	if (scope === undefined) return null

	const { editor } = scope
	const current = editor.currentRef

	if (slide !== undefined && selected.length > 0) {
		const only = selected.length === 1 ? selected[0] : undefined
		const chosen = new Set(ids)
		const zItems = (items: typeof Z_FRONT | typeof Z_BACK) =>
			items.map(item => (
				<ContextMenuItem
					key={item.to}
					disabled={!canZOrder(order, chosen, item.to)}
					onClick={() => {
						run(zOrderOp(slide, ids, item.to))
					}}
				>
					{t(item.label)}
				</ContextMenuItem>
			))

		return (
			<>
				<ClipboardItems
					at="shapes"
					cuts
				/>
				{only !== undefined && (only.role === "shape" || only.role === "placeholder") ? (
					<>
						<ContextMenuItem
							onClick={() => {
								onEditText()
							}}
						>
							<TextCursorInputIcon />
							{t("previewPptxEditorMenuEditText")}
						</ContextMenuItem>
						<ContextMenuSeparator />
					</>
				) : null}
				<ContextMenuSub>
					<ContextMenuSubTrigger disabled={!canGroup(selected) && !canUngroup(selected)}>
						<GroupIcon />
						{t("previewPptxGroup")}
					</ContextMenuSubTrigger>
					<ContextMenuSubContent data-preview-surface>
						<ContextMenuItem
							disabled={!canGroup(selected)}
							onClick={() => {
								runGrouping(ribbon, slide, selected, "group")
							}}
						>
							<GroupIcon />
							{t("previewPptxGroup")}
						</ContextMenuItem>
						<ContextMenuItem
							disabled={!canUngroup(selected)}
							onClick={() => {
								runGrouping(ribbon, slide, selected, "ungroup")
							}}
						>
							<UngroupIcon />
							{t("previewPptxUngroup")}
						</ContextMenuItem>
					</ContextMenuSubContent>
				</ContextMenuSub>
				<ContextMenuSub>
					<ContextMenuSubTrigger disabled={Z_FRONT.every(item => !canZOrder(order, chosen, item.to))}>
						<BringToFrontIcon />
						{t("previewPptxBringToFront")}
					</ContextMenuSubTrigger>
					<ContextMenuSubContent data-preview-surface>{zItems(Z_FRONT)}</ContextMenuSubContent>
				</ContextMenuSub>
				<ContextMenuSub>
					<ContextMenuSubTrigger disabled={Z_BACK.every(item => !canZOrder(order, chosen, item.to))}>
						<SendToBackIcon />
						{t("previewPptxSendToBack")}
					</ContextMenuSubTrigger>
					<ContextMenuSubContent data-preview-surface>{zItems(Z_BACK)}</ContextMenuSubContent>
				</ContextMenuSub>
				<ContextMenuSeparator />
				<ContextMenuItem
					disabled={only === undefined}
					onClick={() => {
						if (only !== undefined) openDialog(altTextDialog(only, slide))
					}}
				>
					<TextQuoteIcon />
					{t("previewPptxAltText")}
				</ContextMenuItem>
				<ContextMenuItem
					disabled={only === undefined}
					onClick={() => {
						if (only !== undefined) openDialog(actionDialog(only, slide))
					}}
				>
					<MousePointerClickIcon />
					{t("previewPptxAction")}
				</ContextMenuItem>
				<AssistantSubmenu onTransform={onTransform} />
			</>
		)
	}

	// The Slide Master view's layout or master: its objects' commands only, the slide commands act on slides.
	if (scope.view.master.ref !== undefined) {
		return (
			<>
				<ClipboardItems
					at="shapes"
					cuts={false}
					separated={false}
				/>
				<AssistantSubmenu onTransform={onTransform} />
			</>
		)
	}

	const deckOrder = editor.document.slides.map(entry => entry.ref)
	const onSlide = current === undefined ? [] : [current]

	return (
		<>
			<ClipboardItems
				at="shapes"
				cuts={false}
			/>
			<ContextMenuItem
				disabled={editor.layouts.length === 0}
				onClick={() => {
					editor.slides.add()
				}}
			>
				<PlusIcon />
				{t("previewPptxEditorMenuNewSlide")}
			</ContextMenuItem>
			<ContextMenuSub>
				<ContextMenuSubTrigger disabled={current === undefined || editor.layouts.length === 0}>
					{t("previewPptxEditorMenuLayout")}
				</ContextMenuSubTrigger>
				<ContextMenuSubContent
					data-preview-surface
					className="max-h-[min(28rem,var(--available-height))] overflow-y-auto"
				>
					<LayoutSubItems
						layouts={editor.layouts}
						checked={editor.currentLayout}
						onChoose={layout => {
							void editor.run(setLayoutOps(deckOrder, onSlide, layout))
						}}
					/>
				</ContextMenuSubContent>
			</ContextMenuSub>
			<ContextMenuItem
				disabled={current === undefined}
				onClick={() => {
					void editor.run(resetSlideOps(deckOrder, onSlide))
				}}
			>
				<RotateCcwIcon />
				{t("previewPptxEditorMenuReset")}
			</ContextMenuItem>
			<ContextMenuSeparator />
			<ContextMenuItem
				disabled={current === undefined}
				onClick={() => {
					openDialog((_live, close) => (
						<BackgroundDialog
							open
							onOpenChange={next => {
								if (!next) close()
							}}
						/>
					))
				}}
			>
				<PaintBucketIcon />
				{t("previewPptxDesignFormatBackground")}
			</ContextMenuItem>
			{current === undefined ? null : (
				<AssistantSubmenu
					onTransform={onTransform}
					onDraftNotes={onDraftNotes}
				/>
			)}
		</>
	)
}

// Always this one tree around the canvas (it stays mounted as the session arrives); disabled, the browser's menu.
export function SlideCanvasContextMenu({
	editor: ribbon,
	disabled,
	onEditText,
	onDraftNotes,
	children
}: {
	// The slide's editor (undefined until the deck has a session).
	editor: PresentationRibbonEditor | undefined
	// The show is running.
	disabled: boolean
	onEditText: (shape: ShapeRef) => void
	// Offered while the slide has text and no notes: drafts its speaker notes.
	onDraftNotes?: (() => void) | undefined
	children: ReactNode
}) {
	const { t } = useTranslation("assistant")
	const editable = usePresentationEditor()?.editor.editable === true
	// Where the menu last opened (client px): the assistant's result shows there.
	const pointRef = useRef({ x: 0, y: 0 })
	const [shapeTransform, setShapeTransform] = useState<{ readonly request: ShapeTransformRequest; readonly at: DOMRect } | null>(null)
	// Hiding the assistant closes an open result, which stops its generation.
	const transformOffered = useTransformOffered()
	// The menu event a key dispatched, and when the key was pressed (the browser may send its own event for it).
	const ownRef = useRef<Event | null>(null)
	const keyedRef = useRef<number | undefined>(undefined)
	// Edit Text gives focus to the body: the closing menu gives none back.
	const keepFocusRef = useRef(false)
	// Draft speaker notes, chosen in the closing menu: the draft starts once the menu is gone, so it can take focus.
	const draftNotesRef = useRef(false)
	// The marked word the menu was opened on in the body being edited: its spelling items instead of the slide's.
	const [spelling, setSpelling] = useState<TextSpellingMenu | null>(null)
	const inside = (event: { readonly currentTarget: Element; readonly target: EventTarget }): boolean =>
		event.target instanceof Node && event.currentTarget.contains(event.target)

	return (
		<ContextMenu
			disabled={disabled || !editable || ribbon === undefined}
			onOpenChange={open => {
				if (!open) return

				keepFocusRef.current = false
				draftNotesRef.current = false
			}}
			onOpenChangeComplete={open => {
				if (open || !draftNotesRef.current) return

				draftNotesRef.current = false
				onDraftNotes?.()
			}}
		>
			<ContextMenuTrigger
				render={<div className="contents" />}
				onKeyDown={event => {
					if (
						ribbon === undefined ||
						!editable ||
						disabled ||
						event.defaultPrevented ||
						!isContextMenuKey(event) ||
						!inside(event) ||
						inText(event.target)
					)
						return

					event.preventDefault()

					const trigger = event.currentTarget
					const frame = trigger.querySelector(".fo-slide-frame") ?? trigger.firstElementChild
					const render = ribbon.render
					const state = ribbon.selection.getSnapshot()
					// Members of a group included, at their boxes on the slide.
					const bounds = selectedShapes(render, state).map(shape => boundsOf(shape.xfrm))

					const at = contextMenuPoint(
						frame?.getBoundingClientRect() ?? { left: 0, top: 0, width: 0, height: 0 },
						ribbon.info.size,
						bounds
					)
					const menu = new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: at.x, clientY: at.y })

					keyedRef.current = event.timeStamp
					ownRef.current = menu
					trigger.dispatchEvent(menu)
					ownRef.current = null
				}}
				onContextMenuCapture={event => {
					const keyed = keyedRef.current

					// The browser's own event for the key that opened the menu: the menu is open where the key put it.
					if (event.nativeEvent !== ownRef.current && keyed !== undefined && event.timeStamp - keyed < KEY_ECHO_MS) {
						keyedRef.current = undefined
						event.preventDefault()
						event.stopPropagation()
					}
				}}
				onContextMenu={event => {
					if (ribbon === undefined || !editable || disabled || !inside(event)) return

					pointRef.current = { x: event.clientX, y: event.clientY }

					const marked = inText(event.target) ? textSpellingMenu(ribbon.text?.active, event.nativeEvent) : undefined

					setSpelling(marked ?? null)

					if (marked !== undefined) return

					if (inText(event.target)) {
						// Kept from the menu's handler and from its listener on the document.
						event.preventBaseUIHandler()
						event.stopPropagation()

						return
					}

					// Beside the slide (outside the selection layer): the slide's menu, as on empty slide.
					if (
						event.nativeEvent !== ownRef.current &&
						event.target instanceof Element &&
						event.target.closest("[data-fo-shape-edit]") === null
					)
						ribbon.selection.clear()
				}}
				onTouchStart={event => {
					// A long press opens the menu without a contextmenu event (iOS Safari sends none): not on a word.
					setSpelling(null)

					if (inText(event.target)) event.preventBaseUIHandler()
				}}
			>
				{children}
			</ContextMenuTrigger>
			<ContextMenuContent
				data-preview-surface
				finalFocus={() => !keepFocusRef.current}
			>
				{spelling !== null ? (
					<TextSpellingMenuItems menu={spelling} />
				) : ribbon === undefined ? null : (
					<CanvasMenuItems
						ribbon={ribbon}
						onEditText={() => {
							const state = ribbon.selection.getSnapshot()
							const id = state.ids.length === 1 ? state.ids[0] : undefined

							if (state.slide === undefined || id === undefined) return

							keepFocusRef.current = true
							onEditText({ slide: state.slide, id })
						}}
						onDraftNotes={
							onDraftNotes === undefined
								? undefined
								: () => {
										keepFocusRef.current = true
										draftNotesRef.current = true
									}
						}
						onTransform={pick => {
							const render = ribbon.render

							if (render === undefined) return

							const state = ribbon.selection.getSnapshot()
							const targets = shapeTransformTargets(render, state.slide === render.ref ? state.ids : [])
							const at = new DOMRect(pointRef.current.x, pointRef.current.y, 0, 0)

							// Text typed into an open body is sent first, so its seed holds it.
							void (ribbon.text?.flush() ?? Promise.resolve())
								.then(() => readShapeTexts(ribbon.session, targets, pick.kind))
								.then(read => {
									if (!read.ok) {
										toast(t("assistantShapeTransformTooMany", { count: read.count, max: SHAPE_TRANSFORM_MAX_BODIES }))
									} else if (read.items.length === 0) {
										toast(t("assistantShapeTransformNothing"))
									} else {
										setShapeTransform({ request: { targets, items: read.items, skipped: read.skipped, ...pick }, at })
									}
								})
						}}
					/>
				)}
			</ContextMenuContent>
			{shapeTransform === null || ribbon === undefined || !transformOffered ? null : (
				<ShapeTransformPopover
					request={shapeTransform.request}
					session={ribbon.session}
					command={op => ribbon.command(op)}
					flush={() => ribbon.text?.flush() ?? Promise.resolve()}
					anchor={() => shapeTransform.at}
					onReread={request => {
						setShapeTransform({ ...shapeTransform, request })
					}}
					onClose={() => {
						setShapeTransform(null)
					}}
				/>
			)}
		</ContextMenu>
	)
}
