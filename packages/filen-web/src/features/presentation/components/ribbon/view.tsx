import type { ReactNode } from "react"
import { useTranslation } from "react-i18next"
import {
	Grid3x3Icon,
	LayoutGridIcon,
	LayoutTemplateIcon,
	ListTreeIcon,
	MaximizeIcon,
	PanelLeftIcon,
	RectangleHorizontalIcon,
	RulerIcon,
	SeparatorVerticalIcon,
	ZoomInIcon,
	ZoomOutIcon
} from "lucide-react"
import { canZoomIn, canZoomOut } from "@filen/office/dom/docx"
import { centredGuide } from "@filen/office/react/presentation"
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuGroup,
	DropdownMenuItem,
	DropdownMenuSeparator
} from "@/components/ui/dropdown-menu"
import { RibbonButton, RibbonMenuTrigger } from "@/features/office/components/ribbon/ribbonControls"
import { setGridDialogOpen, setViewAidsShown, useViewAidsShown } from "@/features/presentation/components/viewAids"
import { viewAidsOf, viewAidsOp } from "@/features/presentation/components/viewAids.logic"
import type { PresentationGroups } from "@/features/presentation/components/ribbon/tabs"
import { PaneToggles } from "@/features/presentation/components/slideControls"
import { SlideMasterViewButton } from "@/features/presentation/components/ribbon/slideMaster"
import {
	usePresentationEditor,
	type PresentationEditor,
	type PresentationViewMode,
	type PresentationZoomView
} from "@/features/presentation/hooks/usePresentationSession"
import { StatusZoomMenu, ZoomControls, type FitShortcuts } from "@/features/preview/components/commandBarControls"
import { ZOOM_CONTROLS_WIDTH, type ZoomFit } from "@/features/preview/components/commandBar.logic"
import { useCommandMenuFocus } from "@/features/preview/components/docxInsert.logic"
import { DOCX_ZOOM_PRESETS } from "@/features/preview/components/docxViewer.logic"
import { Kbd } from "@/lib/keymap/kbd"

// The presentation ribbon's View groups: the presentation views (Normal, Outline View, Slide Sorter), the slide list,
// the notes pane, the rulers, gridlines and drawing guides shown or hidden (with Grid and Guides), and the zoom (Zoom
// and Fit to Window, as PowerPoint's: the slide's, the Slide Sorter's thumbnails there). Offered in a deck that can
// only be viewed too.

const BUTTON = 30
// The zoom menu's fit: the whole slide in the window, on the editor's key.
const FITS: readonly ZoomFit[] = ["fitPage"]
const FIT_SHORTCUTS: FitShortcuts = { fitPage: "presentation.zoomFit" }

export const viewGroups: PresentationGroups = context => [
	{
		id: "presentationViews",
		label: context.t("previewPptxRibbonPresentationViews", { ns: "preview" }),
		icon: RectangleHorizontalIcon,
		width: 3 * BUTTON,
		priority: 1,
		content: <PresentationViewButtons />
	},
	// The Slide Master view: a PowerPoint deck's masters and layouts, edited where the deck can be (not at phone widths,
	// where the slide takes the screen).
	...(context.editor?.info.format === "pptx" && context.editable && !context.phone
		? [
				{
					id: "masterViews",
					label: context.t("previewPptxRibbonMasterViews", { ns: "preview" }),
					icon: LayoutTemplateIcon,
					width: 116,
					priority: 1,
					single: true,
					content: <SlideMasterViewButton />
				}
			]
		: []),
	// Show: the panes, and the rulers, gridlines and drawing guides with Grid and Guides (not at phone widths, where
	// the slide takes the screen).
	{
		id: "panes",
		label: context.t("previewPptxRibbonPanes", { ns: "preview" }),
		icon: PanelLeftIcon,
		width: (context.phone ? 2 : 6) * BUTTON,
		priority: 3,
		content: context.phone ? (
			<PaneToggles />
		) : (
			<>
				<PaneToggles />
				<ShowButtons />
			</>
		)
	},
	{
		id: "zoom",
		label: context.t("previewOfficeRibbonZoom", { ns: "preview" }),
		icon: ZoomInIcon,
		width: ZOOM_CONTROLS_WIDTH + BUTTON,
		priority: 2,
		content: <ZoomGroup />
	}
]

const VIEW_MODES = [
	{ mode: "normal", label: "previewPptxRibbonNormalView", icon: <RectangleHorizontalIcon /> },
	{ mode: "outline", label: "previewPptxRibbonOutlineView", icon: <ListTreeIcon /> },
	{ mode: "sorter", label: "previewPptxRibbonSlideSorter", icon: <LayoutGridIcon /> }
] as const satisfies readonly { readonly mode: PresentationViewMode; readonly label: string; readonly icon: ReactNode }[]

// Normal, Outline View and Slide Sorter: one pressed (none in the Slide Master view, which Normal closes).
export function PresentationViewButtons() {
	const { t } = useTranslation("preview")
	const scope = usePresentationEditor()

	if (scope === undefined) return null

	const { view, editor } = scope
	const inMaster = view.master.ref !== undefined

	return (
		<>
			{VIEW_MODES.map(each => (
				<RibbonButton
					key={each.mode}
					label={t(each.label)}
					icon={each.icon}
					disabled={each.mode !== "normal" && editor.document.slides.length === 0}
					pressed={!inMaster && view.mode === each.mode}
					onClick={() => {
						view.setMode(each.mode)
					}}
				/>
			))}
		</>
	)
}

// Ruler, Gridlines and Guides shown or hidden; Grid and Guides ▾: a guide added through the slide's centre (a
// PowerPoint deck that can be edited, which saves its guides) and the Grid and Guides dialog.
function ShowButtons() {
	const scope = usePresentationEditor()

	return scope === undefined ? null : <ShowButtonsOf editor={scope.editor} />
}

function ShowButtonsOf({ editor }: { editor: PresentationEditor }) {
	const { t } = useTranslation("preview")
	const store = editor.store
	const focus = useCommandMenuFocus()
	const shown = useViewAidsShown(store)
	const info = editor.document.info
	const guidesShown = shown.guides ?? info?.showGuides ?? false
	const savesGuides = editor.editable && info?.format === "pptx"
	const addGuide = (axis: "x" | "y"): void => {
		focus.kept()

		if (info === undefined) return

		const aids = viewAidsOf(info)

		setViewAidsShown(store, { guides: true })
		void editor.run(viewAidsOp({ ...aids, guides: [...aids.guides, centredGuide(info.size, axis)] }))
	}

	return (
		<>
			<RibbonButton
				label={t("previewPptxRibbonRuler")}
				icon={<RulerIcon />}
				pressed={shown.ruler}
				onClick={() => {
					setViewAidsShown(store, { ruler: !shown.ruler })
				}}
			/>
			<RibbonButton
				label={t("previewPptxRibbonGridlines")}
				icon={<Grid3x3Icon />}
				pressed={shown.gridlines}
				onClick={() => {
					setViewAidsShown(store, { gridlines: !shown.gridlines })
				}}
			/>
			<RibbonButton
				label={t("previewPptxRibbonGuides")}
				icon={<SeparatorVerticalIcon />}
				pressed={guidesShown}
				onClick={() => {
					setViewAidsShown(store, { guides: !guidesShown })
				}}
			/>
			<DropdownMenu onOpenChange={focus.opened}>
				<RibbonMenuTrigger
					label={t("previewPptxRibbonGridGuides")}
					icon={<LayoutGridIcon />}
				/>
				<DropdownMenuContent
					finalFocus={focus.finalFocus}
					data-preview-surface
				>
					{savesGuides ? (
						<>
							<DropdownMenuGroup>
								<DropdownMenuItem
									onClick={() => {
										addGuide("x")
									}}
								>
									{t("previewPptxGuideAddVertical")}
								</DropdownMenuItem>
								<DropdownMenuItem
									onClick={() => {
										addGuide("y")
									}}
								>
									{t("previewPptxGuideAddHorizontal")}
								</DropdownMenuItem>
							</DropdownMenuGroup>
							<DropdownMenuSeparator />
						</>
					) : null}
					<DropdownMenuItem
						onClick={() => {
							setGridDialogOpen(store, true)
						}}
					>
						{t("previewPptxGridGuidesOpen")}
					</DropdownMenuItem>
				</DropdownMenuContent>
			</DropdownMenu>
		</>
	)
}

function ZoomGroup() {
	const { t } = useTranslation("preview")
	const scope = usePresentationEditor()

	if (scope === undefined) return null

	const { scale, fit, set } = scope.view.zoom
	const percent = Math.round(scale * 100)

	return (
		<>
			<ZoomControls
				percent={percent}
				presets={DOCX_ZOOM_PRESETS}
				fits={FITS}
				mode={fit ? "fitPage" : "custom"}
				canIn={canIn(scale)}
				canOut={canOut(scale)}
				onIn={() => {
					set("in")
				}}
				onOut={() => {
					set("out")
				}}
				onPercent={next => {
					set(next / 100)
				}}
				onFit={() => {
					set("fit")
				}}
				inShortcut={<Kbd action="presentation.zoomIn" />}
				outShortcut={<Kbd action="presentation.zoomOut" />}
				fitShortcuts={FIT_SHORTCUTS}
			/>
			<RibbonButton
				label={t("previewPptxRibbonFitToWindow")}
				icon={<MaximizeIcon />}
				pressed={fit}
				shortcut={<Kbd action="presentation.zoomFit" />}
				onClick={() => {
					set("fit")
				}}
			/>
		</>
	)
}

// Whether the slide shown at `scale` (0 while unmeasured) can zoom further in or out.
function canIn(scale: number): boolean {
	return scale > 0 && canZoomIn(scale)
}

function canOut(scale: number): boolean {
	return scale > 0 && canZoomOut(scale)
}

// The status bar's zoom percentage, opening the zoom menu.
export function PresentationStatusZoom() {
	const scope = usePresentationEditor()

	if (scope === undefined) return null

	return <ZoomPercent zoom={scope.view.zoom} />
}

function ZoomPercent({ zoom }: { zoom: PresentationZoomView }) {
	const { scale, fit, set } = zoom

	return (
		<StatusZoomMenu
			percent={Math.round(scale * 100)}
			presets={DOCX_ZOOM_PRESETS}
			fits={FITS}
			mode={fit ? "fitPage" : "custom"}
			fitShortcuts={FIT_SHORTCUTS}
			onPercent={next => {
				set(next / 100)
			}}
			onFit={() => {
				set("fit")
			}}
		/>
	)
}

// The viewer's compact zoom at its command bar's end, the editor's pieces: − / the status bar's percentage and its menu
// / + / Fit, each naming its key.
export function PresentationZoomStrip({ zoom }: { zoom: PresentationZoomView }) {
	const { t } = useTranslation("preview")
	const { scale, fit, set } = zoom

	return (
		<div
			role="group"
			aria-label={t("previewOfficeRibbonZoom")}
			className="flex shrink-0 items-center"
		>
			<RibbonButton
				label={t("previewPdfZoomOutAction")}
				icon={<ZoomOutIcon />}
				disabled={!canOut(scale)}
				shortcut={<Kbd action="presentation.zoomOut" />}
				onClick={() => {
					set("out")
				}}
			/>
			<ZoomPercent zoom={zoom} />
			<RibbonButton
				label={t("previewPdfZoomInAction")}
				icon={<ZoomInIcon />}
				disabled={!canIn(scale)}
				shortcut={<Kbd action="presentation.zoomIn" />}
				onClick={() => {
					set("in")
				}}
			/>
			<RibbonButton
				label={t("previewPptxRibbonFitToWindow")}
				icon={null}
				text={t("previewPptxZoomFitShort")}
				pressed={fit}
				shortcut={<Kbd action="presentation.zoomFit" />}
				onClick={() => {
					set("fit")
				}}
			/>
		</div>
	)
}
