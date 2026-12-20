import type { CSSProperties, ReactNode, RefObject } from "react"
import { useTranslation } from "react-i18next"
import { usePreviewDownloadOfflineBlocked } from "@/features/preview/lib/accessMode"
import {
	BookOpenIcon,
	Columns2Icon,
	LayersIcon,
	ListTreeIcon,
	PresentationIcon,
	RotateCcwIcon,
	RotateCwIcon,
	SearchIcon,
	ZoomInIcon
} from "lucide-react"
import {
	isPdfCommandEnabled,
	pdfPercentScale,
	resolveDestination,
	PDF_SPREAD_MODES,
	PDF_ZOOM_PRESETS,
	type PdfLayer,
	type PdfOutlineItem,
	type PdfSpreadMode,
	type PdfViewerCommand,
	type PdfViewerState
} from "@filen/office/dom/pdf"
import type { PdfDomDocument } from "@filen/office/react/pdf"
import type { RibbonGroup } from "@/features/office/components/ribbon/officeRibbon"
import { RibbonButton, RibbonMenuTrigger } from "@/features/office/components/ribbon/ribbonControls"
import { usePhoneWidth } from "@/features/office/components/ribbon/phoneMedia"
import {
	CommandFileMenu,
	FullScreenButton,
	PageControls,
	ZoomControls,
	type FitShortcuts
} from "@/features/preview/components/commandBarControls"
import { BAR_BUTTON, BAR_MENU, pageControlsWidth, ZOOM_CONTROLS_WIDTH } from "@/features/preview/components/commandBar.logic"
import { pdfPageCommandEnabled, type PdfScrollRoom } from "@/features/preview/lib/pdfScrollRoom.logic"
import { DocxFindField } from "@/features/preview/components/docxToolbar"
import type { DocxFindControls } from "@/features/preview/components/docxViewer.logic"
import {
	DropdownMenu,
	DropdownMenuCheckboxItem,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuRadioGroup,
	DropdownMenuRadioItem
} from "@/components/ui/dropdown-menu"
import { fullscreenSupported } from "@/lib/media/fullscreen"
import { Kbd } from "@/lib/keymap/kbd"
import { MenuShortcut } from "@/components/ui/menuShortcut"

// The PDF viewer's commands, shown by its command bar (PdfCommandBar) and by the PDF ribbon's Home tab: File
// (Download, Print, Document properties), then Pages (first, previous, the page number field, next, last), Zoom (out,
// the zoom menu with its steps and fits, in), Rotate, Outline (the document's bookmarks, when it has any), Full screen
// and Find; the page and the zoom as the status. The find field takes the groups' place while finding. Everything it
// shows is the viewer's state, everything it does a viewer command.

// The find field's view of the viewer: the query searched at all times (the field keeps what is typed while a search
// runs), its count shown once its search finished or found its first matches (counted as "more than" until it finishes).
export function pdfFindControls(state: PdfViewerState, dispatch: (command: PdfViewerCommand) => void): DocxFindControls {
	return {
		query: state.find.query,
		caseSensitive: state.find.caseSensitive,
		count: state.find.count,
		capped: state.find.capped || !state.find.done,
		pending: !state.find.done,
		active: state.find.active,
		search: (query, caseSensitive) => {
			dispatch({ type: "find.query", query, caseSensitive })
		},
		step: direction => {
			dispatch({ type: direction > 0 ? "find.next" : "find.previous" })
		},
		close: () => {
			dispatch({ type: "find.close" })
		}
	}
}

// The most bookmarks the menu lists (the outline pane, a virtualized tree, shows them all).
const OUTLINE_MENU_LIMIT = 1000

// The bookmarks menu (a plain render function: this module exports a hook, not components).
function outlineMenu(
	label: string,
	more: (count: number) => string,
	document: PdfDomDocument,
	outline: readonly PdfOutlineItem[],
	dispatch: (command: PdfViewerCommand) => void
): ReactNode {
	return (
		<DropdownMenu>
			<RibbonMenuTrigger
				label={label}
				icon={<ListTreeIcon />}
			/>
			<DropdownMenuContent
				align="start"
				data-preview-surface
				className="max-h-[min(28rem,var(--available-height))] max-w-80 overflow-y-auto"
			>
				{outline.slice(0, OUTLINE_MENU_LIMIT).map((item, index) => {
					const dest = item.dest
					const style: CSSProperties = { paddingInlineStart: `${String(0.5 + item.depth * 0.75)}rem` }

					return (
						<DropdownMenuItem
							key={index}
							disabled={dest === null}
							style={style}
							className="whitespace-normal"
							onClick={() => {
								if (dest !== null) {
									void resolveDestination(document, dest).then(to => {
										if (to !== null) {
											dispatch({ type: "page.goto", page: to.page, left: to.left, top: to.top })
										}
									})
								}
							}}
						>
							{item.title}
						</DropdownMenuItem>
					)
				})}
				{outline.length > OUTLINE_MENU_LIMIT ? (
					<DropdownMenuItem disabled>{more(outline.length - OUTLINE_MENU_LIMIT)}</DropdownMenuItem>
				) : null}
			</DropdownMenuContent>
		</DropdownMenu>
	)
}

const SPREAD_LABELS = {
	none: "previewPdfPageDisplaySingle",
	odd: "previewPdfPageDisplayTwo",
	even: "previewPdfPageDisplayCover"
} as const satisfies Record<PdfSpreadMode, string>

// Single page, two pages, or two with a cover page (plain render functions: this module exports a hook).
function spreadMenu(
	label: string,
	spreadLabel: (mode: PdfSpreadMode) => string,
	spread: PdfSpreadMode,
	dispatch: (command: PdfViewerCommand) => void
): ReactNode {
	return (
		<DropdownMenu>
			<RibbonMenuTrigger
				label={label}
				icon={<Columns2Icon />}
			/>
			<DropdownMenuContent
				align="start"
				data-preview-surface
			>
				<DropdownMenuRadioGroup
					value={spread}
					onValueChange={value => {
						const mode = PDF_SPREAD_MODES.find(entry => entry === value)

						if (mode !== undefined) dispatch({ type: "view.spread", mode })
					}}
				>
					{PDF_SPREAD_MODES.map(mode => (
						<DropdownMenuRadioItem
							key={mode}
							value={mode}
						>
							{spreadLabel(mode)}
						</DropdownMenuRadioItem>
					))}
				</DropdownMenuRadioGroup>
			</DropdownMenuContent>
		</DropdownMenu>
	)
}

// The document's layers in its own order, each shown or hidden by its check box; a label row (a group of layers) is
// a heading.
function layersMenu(label: string, layers: readonly PdfLayer[], dispatch: (command: PdfViewerCommand) => void): ReactNode {
	return (
		<DropdownMenu>
			<RibbonMenuTrigger
				label={label}
				icon={<LayersIcon />}
			/>
			<DropdownMenuContent
				align="start"
				data-preview-surface
				className="max-h-[min(28rem,var(--available-height))] max-w-80 overflow-y-auto"
			>
				{layers.map((layer, index) => {
					const style: CSSProperties = { paddingInlineStart: `${String(0.5 + layer.depth * 0.75)}rem` }
					const id = layer.id

					return id === null ? (
						<DropdownMenuItem
							key={index}
							disabled
							style={style}
							className="text-xs whitespace-normal text-muted-foreground"
						>
							{layer.name}
						</DropdownMenuItem>
					) : (
						<DropdownMenuCheckboxItem
							key={index}
							checked={layer.visible}
							style={style}
							className="whitespace-normal"
							onCheckedChange={() => {
								dispatch({ type: "layer.toggle", id })
							}}
						>
							{layer.name}
						</DropdownMenuCheckboxItem>
					)
				})}
			</DropdownMenuContent>
		</DropdownMenu>
	)
}

export interface PdfCommandBarProps {
	state: PdfViewerState
	dispatch: (command: PdfViewerCommand) => void
	document: PdfDomDocument
	// The document's bookmarks (loadPdfOutline), empty without any.
	outline: readonly PdfOutlineItem[]
	findFocus: number
	onFindClosed: () => void
	// The host's download, null where the file may not be saved.
	onDownload: (() => void) | null
	// Opens the print dialog; undefined where printing is not offered.
	onPrint: (() => void) | undefined
	onProperties: () => void
	// The page field, for the Go to Page key.
	pageInputRef: RefObject<HTMLInputElement | null>
	// The outline pane beside the pages, where the host shows one: its toggle replaces the bookmarks menu from sm up.
	outlinePane?: { readonly open: boolean; readonly toggle: () => void }
	// A host's own groups, before Find (the e-book reader's text size).
	extraGroups?: readonly RibbonGroup[]
	// False for a document without text (an image's pages): no Find.
	searchable?: boolean
	// The page column's room to scroll: a page step with none that way is off.
	scrollRoom: PdfScrollRoom
}

// The fit keys the zoom menu's fit entries show.
const PDF_FIT_SHORTCUTS: FitShortcuts = { fitWidth: "preview.pdfFitWidth", fitPage: "preview.pdfFitPage" }

// The viewer's commands as parts of a bar: the File menu, the groups, the status (page and zoom) and the find field
// that takes the groups' place while finding. The read-only bar (PdfCommandBar) and the editor's ribbon both show them.
export interface PdfCommandParts {
	readonly file: ReactNode
	readonly groups: RibbonGroup[]
	readonly status: ReactNode
	readonly replacement: ReactNode | undefined
}

export function usePdfCommandParts({
	state,
	dispatch,
	document,
	outline,
	findFocus,
	onFindClosed,
	onDownload,
	onPrint,
	onProperties,
	pageInputRef,
	outlinePane,
	extraGroups,
	searchable,
	scrollRoom
}: PdfCommandBarProps): PdfCommandParts {
	const { t } = useTranslation(["preview", "common"])
	const downloadOffline = usePreviewDownloadOfflineBlocked()
	const phone = usePhoneWidth()
	const command = (next: PdfViewerCommand) => () => {
		dispatch(next)
	}
	const groups: RibbonGroup[] = [
		{
			id: "pages",
			label: t("previewCommandBarPages"),
			icon: BookOpenIcon,
			width: pageControlsWidth(!phone),
			priority: Infinity,
			content: (
				<PageControls
					page={state.page}
					total={state.pageCount}
					ends={!phone}
					canPrevious={pdfPageCommandEnabled(state, "page.previous", scrollRoom)}
					canNext={pdfPageCommandEnabled(state, "page.next", scrollRoom)}
					onGo={page => {
						dispatch({ type: "page.goto", page })
					}}
					onPrevious={command({ type: "page.previous" })}
					onNext={command({ type: "page.next" })}
					onFirst={command({ type: "page.first" })}
					onLast={command({ type: "page.last" })}
					inputRef={pageInputRef}
				/>
			)
		},
		{
			id: "zoom",
			label: t("previewOfficeRibbonZoom"),
			icon: ZoomInIcon,
			width: ZOOM_CONTROLS_WIDTH,
			priority: 5,
			content: (
				<ZoomControls
					percent={state.zoom}
					presets={PDF_ZOOM_PRESETS}
					fits={["fitWidth", "fitPage"]}
					mode={state.zoomMode}
					canIn={isPdfCommandEnabled(state, "zoom.in")}
					canOut={isPdfCommandEnabled(state, "zoom.out")}
					onIn={command({ type: "zoom.in" })}
					onOut={command({ type: "zoom.out" })}
					inShortcut={<Kbd action="preview.pdfZoomIn" />}
					outShortcut={<Kbd action="preview.pdfZoomOut" />}
					fitShortcuts={PDF_FIT_SHORTCUTS}
					onPercent={percent => {
						dispatch({ type: "zoom.set", scale: pdfPercentScale(percent) })
					}}
					onFit={fit => {
						dispatch({ type: fit === "fitWidth" ? "zoom.fitWidth" : "zoom.fitPage" })
					}}
				/>
			)
		},
		{
			id: "rotate",
			label: t("previewCommandBarRotate"),
			icon: RotateCwIcon,
			width: 2 * BAR_BUTTON,
			priority: 2,
			content: (
				<>
					<RibbonButton
						label={t("previewCommandBarRotateLeft")}
						icon={<RotateCcwIcon />}
						shortcut={<Kbd action="preview.pdfRotateCcw" />}
						onClick={command({ type: "rotate.counterClockwise" })}
					/>
					<RibbonButton
						label={t("previewCommandBarRotateRight")}
						icon={<RotateCwIcon />}
						shortcut={<Kbd action="preview.pdfRotateCw" />}
						onClick={command({ type: "rotate.clockwise" })}
					/>
				</>
			)
		}
	]

	if (outline.length > 0) {
		groups.push({
			id: "outline",
			label: t("previewCommandBarOutline"),
			icon: ListTreeIcon,
			width: BAR_MENU,
			priority: 3,
			single: true,
			content:
				outlinePane === undefined || phone ? (
					outlineMenu(
						t("previewCommandBarOutline"),
						count => t("previewPdfOutlineMenuMore", { count }),
						document,
						outline,
						dispatch
					)
				) : (
					<RibbonButton
						label={t("previewPdfOutlinePane")}
						icon={<ListTreeIcon />}
						pressed={outlinePane.open}
						shortcut={<Kbd action="preview.pdfOutline" />}
						onClick={outlinePane.toggle}
					/>
				)
		})
	}

	const fullscreen = fullscreenSupported()
	const hasLayers = state.layers.length > 0

	// Page display, the layers (a document with any), presentation and full screen.
	groups.push({
		id: "view",
		label: t("previewOfficeRibbonTabView"),
		icon: Columns2Icon,
		width: BAR_MENU * (hasLayers ? 2 : 1) + (fullscreen ? 2 * BAR_BUTTON : 0),
		priority: 1,
		content: (
			<>
				{spreadMenu(t("previewPdfPageDisplay"), mode => t(SPREAD_LABELS[mode]), state.spread, dispatch)}
				{hasLayers ? layersMenu(t("previewPdfLayers"), state.layers, dispatch) : null}
				{fullscreen ? (
					<>
						<RibbonButton
							label={t("previewPdfPresentation")}
							icon={<PresentationIcon />}
							onClick={command({ type: "view.presentation" })}
						/>
						<FullScreenButton />
					</>
				) : null}
			</>
		)
	})

	groups.push(...(extraGroups ?? []))

	if (searchable !== false) {
		groups.push({
			id: "find",
			label: t("previewEditorFind"),
			icon: SearchIcon,
			width: BAR_BUTTON,
			priority: Infinity,
			single: true,
			content: (
				<RibbonButton
					label={t("previewDocxFindAction")}
					icon={<SearchIcon />}
					shortcut={<Kbd action="editor.find" />}
					onClick={command({ type: "find.open" })}
				/>
			)
		})
	}

	return {
		file: (
			<CommandFileMenu>
				{onDownload === null ? null : (
					<DropdownMenuItem
						disabled={downloadOffline}
						title={downloadOffline ? t("common:offlineActionDisabled") : undefined}
						onClick={onDownload}
					>
						{t("previewDownloadAction")}
					</DropdownMenuItem>
				)}
				{onPrint === undefined ? null : (
					<DropdownMenuItem onClick={onPrint}>
						{t("previewPdfPrintMenu")}
						<MenuShortcut>
							<Kbd action="office.print" />
						</MenuShortcut>
					</DropdownMenuItem>
				)}
				<DropdownMenuItem onClick={onProperties}>{t("previewCommandBarProperties")}</DropdownMenuItem>
			</CommandFileMenu>
		),
		groups,
		replacement: state.find.open ? (
			<DocxFindField
				find={pdfFindControls(state, dispatch)}
				focus={findFocus}
				onClosed={onFindClosed}
			/>
		) : undefined,
		status: (
			<span className="flex items-center gap-3 text-xs whitespace-nowrap text-muted-foreground tabular-nums max-sm:hidden">
				<span>{t("previewPdfPageIndicator", { current: state.page, total: state.pageCount })}</span>
				<span>{t("previewPdfZoomIndicator", { percent: state.zoom })}</span>
			</span>
		)
	}
}
