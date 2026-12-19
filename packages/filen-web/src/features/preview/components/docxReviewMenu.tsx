import { useSyncExternalStore, type ReactNode } from "react"
import { useTranslation } from "react-i18next"
import { CircleCheckIcon, CircleXIcon, EyeIcon, FileDiffIcon, MessageSquarePlusIcon } from "lucide-react"
import { isWriteCommand, type DocxEditorCommandType } from "@filen/office/core/docx/edit"
import {
	DOCX_MARKUP_FILTER_ALL,
	DOCX_MARKUP_MODES,
	markupFilterAll,
	type DocxMarkupFilter,
	type DocxMarkupMode
} from "@filen/office/dom/docx"
import type { DocxToolbarSlotProps } from "@/features/preview/components/docxEditor.logic"
import { useCommandMenuFocus } from "@/features/preview/components/docxInsert.logic"
import { DocxCommandMenu } from "@/features/preview/components/docxRibbonControls"
import type { DocxMenuEntry } from "@/features/preview/components/docxRibbon.logic"
import { MARKUP_LABELS } from "@/features/preview/components/docxViewer.logic"
import { RibbonButton, RibbonMenuTrigger } from "@/features/office/components/ribbon/ribbonControls"
import {
	DropdownMenu,
	DropdownMenuCheckboxItem,
	DropdownMenuContent,
	DropdownMenuGroup,
	DropdownMenuLabel,
	DropdownMenuRadioGroup,
	DropdownMenuRadioItem,
	DropdownMenuSeparator,
	DropdownMenuSub,
	DropdownMenuSubContent,
	DropdownMenuSubTrigger
} from "@/components/ui/dropdown-menu"
import {
	markupReviewers,
	toggledMarkupKind,
	toggledReviewer,
	type MarkupKind,
	type ReviewView
} from "@/features/preview/components/docxReview.logic"
import type { PreviewKey } from "@/lib/i18n"

// The Word ribbon's Review tab controls (docxRibbonGroups.tsx places them): comments (a new one, stepping through
// them), tracking (the track changes switch, the markup shown) and changes (stepping through them, accepting or
// rejecting the one at the caret or all).

// Off: no session, not labelled, or a write the document cannot take now.
function reviewOff(props: DocxToolbarSlotProps, type: DocxEditorCommandType): boolean {
	const { snapshot } = props

	return (
		snapshot === undefined ||
		!props.commands.some(command => command.info.type === type) ||
		!snapshot.enabled[type] ||
		((props.readOnly || snapshot.readOnly) && isWriteCommand(type))
	)
}

function labelOf(props: DocxToolbarSlotProps, type: DocxEditorCommandType) {
	return props.commands.find(command => command.info.type === type)?.label
}

export function StepButton({
	type,
	icon,
	...props
}: DocxToolbarSlotProps & { type: "comment.prev" | "comment.next" | "review.prev" | "review.next"; icon: ReactNode }) {
	const { t } = useTranslation("preview")
	const label = labelOf(props, type)

	return label === undefined ? null : (
		<RibbonButton
			label={t(label)}
			icon={icon}
			disabled={reviewOff(props, type)}
			onClick={() => {
				props.execute({ type })
			}}
		/>
	)
}

const noSubscribe = (): (() => void) => () => undefined
const allShown = (): DocxMarkupFilter => DOCX_MARKUP_FILTER_ALL

const MARKUP_KINDS: readonly { readonly kind: MarkupKind; readonly label: PreviewKey }[] = [
	{ kind: "comments", label: "previewDocxShowComments" },
	{ kind: "insertionsDeletions", label: "previewDocxShowInsertionsDeletions" },
	{ kind: "formatting", label: "previewDocxShowFormatting" }
]

// Word's Show Markup: the kinds of markup shown, and whose (Specific People: `reviewers`, "" for none named).
export function ShowMarkupItems({
	filter,
	reviewers,
	onFilterChange
}: {
	filter: DocxMarkupFilter
	reviewers: readonly string[]
	onFilterChange: (filter: DocxMarkupFilter) => void
}) {
	const { t } = useTranslation("preview")

	return (
		<>
			<DropdownMenuSeparator />
			<DropdownMenuGroup>
				<DropdownMenuLabel>{t("previewDocxShowMarkup")}</DropdownMenuLabel>
				{MARKUP_KINDS.map(({ kind, label }) => (
					<DropdownMenuCheckboxItem
						key={kind}
						checked={filter[kind]}
						onCheckedChange={() => {
							onFilterChange(toggledMarkupKind(filter, kind))
						}}
					>
						{t(label)}
					</DropdownMenuCheckboxItem>
				))}
				{reviewers.length === 0 ? null : (
					<DropdownMenuSub>
						<DropdownMenuSubTrigger>{t("previewDocxShowPeople")}</DropdownMenuSubTrigger>
						<DropdownMenuSubContent className="w-auto min-w-48">
							<DropdownMenuCheckboxItem
								checked={filter.hiddenAuthors.size === 0}
								onCheckedChange={() => {
									onFilterChange(toggledReviewer(filter, reviewers))
								}}
							>
								{t("previewDocxShowAllReviewers")}
							</DropdownMenuCheckboxItem>
							<DropdownMenuSeparator />
							{reviewers.map(name => (
								<DropdownMenuCheckboxItem
									key={name}
									checked={!filter.hiddenAuthors.has(name)}
									onCheckedChange={() => {
										onFilterChange(toggledReviewer(filter, reviewers, name))
									}}
								>
									<bdi>{name === "" ? t("previewDocxUnknownAuthor") : name}</bdi>
								</DropdownMenuCheckboxItem>
							))}
						</DropdownMenuSubContent>
					</DropdownMenuSub>
				)}
			</DropdownMenuGroup>
		</>
	)
}

// Show Markup of an editor's review state.
function ReviewMarkupItems({ review }: { review: ReviewView }) {
	const filter = useSyncExternalStore(review.subscribe, review.filter)
	const authors = useSyncExternalStore(review.subscribe, review.authors)
	const unnamed = useSyncExternalStore(review.subscribe, review.unnamed)

	return (
		<ShowMarkupItems
			filter={filter}
			reviewers={markupReviewers(authors, unnamed)}
			onFilterChange={next => {
				review.setFilter(next)
			}}
		/>
	)
}

export function MarkupMenu({
	markup,
	onMarkupChange,
	review
}: {
	markup: DocxMarkupMode
	onMarkupChange: (mode: DocxMarkupMode) => void
	review?: ReviewView | undefined
}) {
	const { t } = useTranslation("preview")
	const focus = useCommandMenuFocus()

	return (
		<DropdownMenu onOpenChange={focus.opened}>
			<RibbonMenuTrigger
				label={t("previewDocxMarkup")}
				icon={<EyeIcon />}
			/>
			<DropdownMenuContent
				finalFocus={focus.finalFocus}
				data-preview-surface
			>
				<DropdownMenuRadioGroup
					value={markup}
					onValueChange={(mode: DocxMarkupMode) => {
						onMarkupChange(mode)
						focus.ran()
					}}
				>
					{DOCX_MARKUP_MODES.map(info => (
						<DropdownMenuRadioItem
							key={info.mode}
							value={info.mode}
							closeOnClick
						>
							{t(MARKUP_LABELS[info.mode])}
						</DropdownMenuRadioItem>
					))}
				</DropdownMenuRadioGroup>
				{review === undefined ? null : <ReviewMarkupItems review={review} />}
			</DropdownMenuContent>
		</DropdownMenu>
	)
}

// Accept ▾ or Reject ▾: the change at the caret (then moving to the next, or staying), or every change (those Show
// Markup shows, while it hides any: Word's Accept All Changes Shown).
export function DecideMenu({ accept, review, ...props }: DocxToolbarSlotProps & { accept: boolean; review?: ReviewView | undefined }) {
	const { t } = useTranslation("preview")
	const filter = useSyncExternalStore(review?.subscribe ?? noSubscribe, review?.filter ?? allShown)
	const filtered = !markupFilterAll(filter)
	const one = accept ? ("review.accept" as const) : ("review.reject" as const)
	const all = accept ? ("review.acceptAll" as const) : ("review.rejectAll" as const)
	const entries: DocxMenuEntry[] = []
	const oneLabel = labelOf(props, one)
	const allLabel = labelOf(props, all)

	if (oneLabel !== undefined) {
		// Both need a change at the caret; Word's default first.
		const disabled = reviewOff(props, one) || props.snapshot?.review.current == null

		entries.push(
			{
				label: t(accept ? "previewDocxAcceptAndNext" : "previewDocxRejectAndNext"),
				disabled,
				command: { type: one, next: true }
			},
			{ label: t(oneLabel), disabled, command: { type: one } }
		)
	}

	if (allLabel !== undefined) {
		entries.push({
			label: filtered ? t(accept ? "previewDocxAcceptAllShown" : "previewDocxRejectAllShown") : t(allLabel),
			disabled: reviewOff(props, all),
			command: { type: all }
		})
	}

	return entries.length === 0 ? null : (
		<DocxCommandMenu
			label={t(accept ? "previewDocxRibbonAccept" : "previewDocxRibbonReject")}
			icon={accept ? <CircleCheckIcon /> : <CircleXIcon />}
			text={t(accept ? "previewDocxRibbonAccept" : "previewDocxRibbonReject")}
			entries={entries}
			execute={props.execute}
			requestInput={props.requestInput}
		/>
	)
}

// New comment, at the selection.
export function NewCommentButton(props: DocxToolbarSlotProps) {
	const { t } = useTranslation("preview")
	const label = labelOf(props, "comment.add")

	return label === undefined ? null : (
		<RibbonButton
			label={t(label)}
			icon={<MessageSquarePlusIcon />}
			text={t(label)}
			disabled={reviewOff(props, "comment.add")}
			onClick={() => {
				props.requestInput("comment.add")
			}}
		/>
	)
}

// The track changes switch.
export function TrackChangesButton(props: DocxToolbarSlotProps) {
	const { t } = useTranslation("preview")
	const label = labelOf(props, "review.track")
	const tracking = props.snapshot?.review.tracking === true

	return label === undefined ? null : (
		<RibbonButton
			label={t(label)}
			icon={<FileDiffIcon />}
			text={t(label)}
			pressed={tracking}
			disabled={reviewOff(props, "review.track")}
			onClick={() => {
				props.execute({ type: "review.track", on: !tracking })
			}}
		/>
	)
}
