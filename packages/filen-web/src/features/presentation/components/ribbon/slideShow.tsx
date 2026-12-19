import { useTranslation } from "react-i18next"
import {
	ListVideoIcon,
	MicIcon,
	MonitorPlayIcon,
	PlayIcon,
	PresentationIcon,
	Settings2Icon,
	StepForwardIcon,
	TimerIcon
} from "lucide-react"
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuGroup,
	DropdownMenuItem,
	DropdownMenuLabel,
	DropdownMenuSeparator
} from "@/components/ui/dropdown-menu"
import { RibbonButton, RibbonMenuTrigger } from "@/features/office/components/ribbon/ribbonControls"
import type { PresentationGroups } from "@/features/presentation/components/ribbon/tabs"
import { setCustomShowsOpen, setSetUpOpen } from "@/features/presentation/components/slideshow/showSettings"
import { usePresentationEditor } from "@/features/presentation/hooks/usePresentationSession"

// The presentation ribbon's Slide Show tab: start the show from the beginning, from the slide in view, as one of the
// deck's custom shows or with the presenter view; Set Up Slide Show. Offered in a deck that can only be viewed too; in an
// editable one the custom shows are edited from the custom show menu, Rehearse Timings keeps each slide's time, and
// Record (a PresentationML deck) keeps each slide's narration with it.

// Widths with their gaps, as the browsers lay the labelled buttons out (ribbonFit's estimates).
const FROM_BEGINNING = 124
const FROM_CURRENT = 150
const CUSTOM = 166
const PRESENTER = 132
const SET_UP = 150
const REHEARSE = 150
const RECORD = 96

function StartButtons() {
	const { t } = useTranslation("preview")
	const scope = usePresentationEditor()

	if (scope === undefined) return null

	const { view, editor } = scope
	const empty = editor.document.slides.length === 0
	const customShows = editor.document.info?.customShows ?? []
	const { store } = editor

	return (
		<>
			<RibbonButton
				label={t("previewPptxShowFromBeginning")}
				text={t("previewPptxShowFromBeginning")}
				icon={<PlayIcon />}
				disabled={empty}
				onClick={() => {
					view.startShowFrom()
				}}
			/>
			<RibbonButton
				label={t("previewPptxShowFromCurrent")}
				text={t("previewPptxShowFromCurrent")}
				icon={<StepForwardIcon />}
				disabled={empty}
				onClick={() => {
					view.startShowFrom({ index: editor.current })
				}}
			/>
			<DropdownMenu>
				<RibbonMenuTrigger
					label={t("previewPptxShowCustom")}
					text={t("previewPptxShowCustom")}
					icon={<ListVideoIcon />}
					disabled={empty}
				/>
				<DropdownMenuContent data-preview-surface>
					{customShows.length === 0 ? (
						<DropdownMenuGroup>
							<DropdownMenuLabel className="font-normal text-muted-foreground">
								{t("previewPptxShowCustomNone")}
							</DropdownMenuLabel>
						</DropdownMenuGroup>
					) : (
						customShows.map(show => (
							<DropdownMenuItem
								key={show.id}
								onClick={() => {
									view.startShowFrom({ customShow: show.id })
								}}
							>
								{show.name}
							</DropdownMenuItem>
						))
					)}
					{editor.editable ? (
						<>
							<DropdownMenuSeparator />
							<DropdownMenuItem
								onClick={() => {
									setCustomShowsOpen(store, true)
								}}
							>
								{t("previewPptxShowCustomShowsEdit")}
							</DropdownMenuItem>
						</>
					) : null}
				</DropdownMenuContent>
			</DropdownMenu>
			{view.startPresenter === undefined ? null : (
				<RibbonButton
					label={t("previewPptxShowPresenterView")}
					text={t("previewPptxShowPresenterView")}
					icon={<PresentationIcon />}
					disabled={empty}
					onClick={() => {
						view.startPresenter?.({ index: editor.current })
					}}
				/>
			)}
		</>
	)
}

function SetUpButtons() {
	const { t } = useTranslation("preview")
	const scope = usePresentationEditor()

	if (scope === undefined) return null

	const { view, editor } = scope
	const { store } = editor
	const rehearse = view.startRehearsal
	const record = view.startRecording

	return (
		<>
			<RibbonButton
				label={t("previewPptxShowSetUp")}
				text={t("previewPptxShowSetUp")}
				icon={<Settings2Icon />}
				onClick={() => {
					setSetUpOpen(store, true)
				}}
			/>
			{rehearse === undefined || !editor.editable ? null : (
				<RibbonButton
					label={t("previewPptxShowRehearse")}
					text={t("previewPptxShowRehearse")}
					icon={<TimerIcon />}
					disabled={editor.document.slides.length === 0}
					onClick={rehearse}
				/>
			)}
			{record === undefined || !editor.editable ? null : (
				<RibbonButton
					label={t("previewPptxShowRecord")}
					text={t("previewPptxShowRecord")}
					icon={<MicIcon />}
					disabled={editor.document.slides.length === 0}
					onClick={record}
				/>
			)}
		</>
	)
}

export const slideShowGroups: PresentationGroups = context => [
	{
		id: "start",
		label: context.t("previewPptxShowStartGroup", { ns: "preview" }),
		icon: MonitorPlayIcon,
		width: FROM_BEGINNING + FROM_CURRENT + CUSTOM + PRESENTER,
		priority: 8,
		content: <StartButtons />
	},
	{
		id: "setUp",
		label: context.t("previewPptxShowSetUpGroup", { ns: "preview" }),
		icon: Settings2Icon,
		width: SET_UP + (context.editable ? REHEARSE + (context.editor?.info.format === "pptx" ? RECORD : 0) : 0),
		priority: 4,
		single: !context.editable,
		content: <SetUpButtons />
	}
]
