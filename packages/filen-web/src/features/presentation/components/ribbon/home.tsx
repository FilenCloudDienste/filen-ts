import { useEffect } from "react"
import { useTranslation } from "react-i18next"
import { ChevronDownIcon, ClipboardPasteIcon, CopyIcon, PanelTopIcon, ScissorsIcon, SearchIcon, Undo2Icon } from "lucide-react"
import type { ShapeRef } from "@filen/office/core/presentation"
import {
	formatPainterOf,
	selectedShapes,
	useFormatPainter,
	useShapeSelection,
	useTextEditing,
	type FormatPainterHost
} from "@filen/office/react/presentation"
import { Button } from "@/components/ui/button"
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { TooltipIconButton } from "@/components/ui/tooltipIconButton"
import { FormatPainterButton } from "@/features/office/components/formatPainterButton"
import { keepFocus } from "@/features/office/lib/officeControls"
import { usePresentationEditor } from "@/features/presentation/hooks/usePresentationSession"
import { useCommandMenuFocus } from "@/features/preview/components/docxInsert.logic"
import { isMacPlatform } from "@/lib/keymap/kbd.logic"
import { KbdKeys } from "@/lib/keymap/kbd"
import { TEXT_ROLES, editorOf, type TextRibbonEditor } from "@/features/presentation/components/ribbon/homeText.logic"
import type { PresentationGroups } from "@/features/presentation/components/ribbon/tabs"
import { PasteSpecialDialog } from "@/features/presentation/components/ribbon/pasteSpecial"
import { useRibbonDialog } from "@/features/presentation/components/ribbon/ribbonDialogs"
import {
	FindMenu,
	LayoutMenu,
	NewSlideControl,
	SectionMenu,
	SlideButtons,
	UndoControls
} from "@/features/presentation/components/slideControls"

// The presentation ribbon's Home groups that are the editor's own: Undo and Redo, Clipboard (Paste, Cut, Copy and the
// Format Painter for text), and the Slides group (New slide
// with its layout menu, Layout, Section, Reset, Duplicate, Delete, Hide), PowerPoint's Home ▸ Slides. A deck that can
// only be viewed offers none of them (it finds with Mod+F). Editing (Find ▾) comes last, after the text groups.

// A button's width with its gap, a dropdown trigger's, as the browsers lay them out (ribbonFit's estimates).
const BUTTON = 30
const MENU = 44
const CHEVRON = 20
const NEW_SLIDE = 124

// The painter's targets: the selected shapes that hold text, and whether a click on the one selected opens its body.
export function painterTargets(editor: Pick<TextRibbonEditor, "render" | "selection">): FormatPainterHost["targets"] {
	return () => {
		const state = editor.selection.getSnapshot()
		const slide = state.slide
		const selected = selectedShapes(editor.render, state)
		const only = selected.length === 1 ? selected[0] : undefined
		const shapes: ShapeRef[] =
			slide === undefined ? [] : selected.filter(shape => TEXT_ROLES.has(shape.role)).map(shape => ({ slide, id: shape.id }))

		return {
			shapes,
			entersText: only?.body !== undefined && only.body !== "shape" && only.line !== true && only.media === undefined
		}
	}
}

function FormatPainterControl({ editor }: { editor: TextRibbonEditor }) {
	const painter = formatPainterOf(editor.text)
	const mode = useFormatPainter(painter)
	const controller = useTextEditing(editor.text)
	const state = useShapeSelection(editor.selection)
	const targets = painterTargets(editor)
	const host: FormatPainterHost = {
		session: editor.session,
		text: editor.text,
		targets,
		command: op => editor.command(op)
	}
	const copyable =
		controller !== undefined || (state.ids.length > 0 && selectedShapes(editor.render, state).some(shape => TEXT_ROLES.has(shape.role)))

	// The slide's newer render while the painter is on.
	useEffect(() => {
		painter.rebind(host)
	})

	return (
		<FormatPainterButton
			state={mode}
			disabled={mode === "off" && !copyable}
			onCopy={sticky => {
				void painter.copy(host, sticky)
			}}
			onCancel={() => {
				painter.cancel()
			}}
		/>
	)
}

// Paste, Cut and Copy (PowerPoint's Clipboard group): the objects selected on the slide, else the slides selected in
// the list; Paste reads the clipboard inside the press (the keys work where the browser keeps it from buttons). Its
// menu holds Paste Special, which asks how to paste what the clipboard holds.
function ClipboardButtons({ ribbon }: { ribbon: TextRibbonEditor }) {
	const { t } = useTranslation("preview")
	const scope = usePresentationEditor()
	const dialog = useRibbonDialog(ribbon)
	const focus = useCommandMenuFocus()

	if (scope?.clipboard === undefined) return null

	const { editor, clipboard } = scope
	const none = !editor.editable || editor.document.slides.length === 0
	const mod = isMacPlatform() ? "⌘" : "Ctrl"

	return (
		<>
			<TooltipIconButton
				label={t("previewPptxClipboardPaste")}
				disabled={none}
				shortcut={<KbdKeys keys={[mod, "V"]} />}
				onMouseDown={keepFocus}
				onClick={() => {
					clipboard.paste()
				}}
			>
				<ClipboardPasteIcon />
			</TooltipIconButton>
			<DropdownMenu onOpenChange={focus.opened}>
				<Tooltip>
					<TooltipTrigger
						render={
							<DropdownMenuTrigger
								render={
									<Button
										variant="ghost"
										size="icon-sm"
										aria-label={t("previewPptxPasteOptions")}
										disabled={none}
										className="-ml-1 w-4 shrink-0"
										onMouseDown={keepFocus}
									>
										<ChevronDownIcon className="size-3" />
									</Button>
								}
							/>
						}
					/>
					<TooltipContent>{t("previewPptxPasteOptions")}</TooltipContent>
				</Tooltip>
				<DropdownMenuContent
					align="start"
					finalFocus={focus.finalFocus}
					data-preview-surface
				>
					<DropdownMenuItem
						onClick={() => {
							focus.kept()
							clipboard.paste()
						}}
					>
						{t("previewPptxClipboardPaste")}
					</DropdownMenuItem>
					<DropdownMenuItem
						onClick={() => {
							clipboard.pasteSpecial((choices, paste) => {
								dialog.open((_live, close) => (
									<PasteSpecialDialog
										choices={choices}
										onPaste={paste}
										onClose={close}
									/>
								))
							})
						}}
					>
						{t("previewPptxPasteSpecialMenu")}
					</DropdownMenuItem>
				</DropdownMenuContent>
			</DropdownMenu>
			{dialog.view}
			<TooltipIconButton
				label={t("previewPptxClipboardCut")}
				disabled={none}
				shortcut={<KbdKeys keys={[mod, "X"]} />}
				onMouseDown={keepFocus}
				onClick={() => {
					clipboard.copy(true)
				}}
			>
				<ScissorsIcon />
			</TooltipIconButton>
			<TooltipIconButton
				label={t("previewPptxClipboardCopy")}
				disabled={editor.document.slides.length === 0}
				shortcut={<KbdKeys keys={[mod, "C"]} />}
				onMouseDown={keepFocus}
				onClick={() => {
					clipboard.copy(false)
				}}
			>
				<CopyIcon />
			</TooltipIconButton>
		</>
	)
}

export const homeGroups: PresentationGroups = context => {
	if (!context.editable) return []

	const editor = editorOf(context)

	return [
		{
			id: "history",
			label: context.t("previewOfficeRibbonUndo", { ns: "preview" }),
			icon: Undo2Icon,
			width: 2 * BUTTON,
			priority: Infinity,
			content: <UndoControls />
		},
		...(editor === undefined
			? []
			: [
					{
						id: "clipboard",
						label: context.t("previewOfficeRibbonClipboard", { ns: "preview" }),
						icon: ClipboardPasteIcon,
						width: 4 * BUTTON + CHEVRON,
						priority: 4,
						content: (
							<>
								<ClipboardButtons ribbon={editor} />
								<FormatPainterControl editor={editor} />
							</>
						)
					}
				]),
		// The slide commands; the Slide Master view's layout commands are its own tab's.
		...(context.masterView === true
			? []
			: [
					{
						id: "slides",
						label: context.t("previewPptxRibbonSlides", { ns: "preview" }),
						icon: PanelTopIcon,
						width: NEW_SLIDE + 2 * MENU + 4 * BUTTON,
						priority: 6,
						content: (
							<>
								<NewSlideControl ribbon={editor} />
								<LayoutMenu />
								<SectionMenu />
								<SlideButtons />
							</>
						)
					}
				])
	]
}

// Home's last group, after the text groups: Editing (Find ▾), as in the document editor.
export const homeEditingGroups: PresentationGroups = context =>
	context.editable
		? [
				{
					id: "editing",
					label: context.t("previewOfficeRibbonEditing", { ns: "preview" }),
					icon: SearchIcon,
					width: MENU,
					priority: 2,
					single: true,
					content: <FindMenu />
				}
			]
		: []
