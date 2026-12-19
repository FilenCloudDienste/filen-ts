import { useId, useState, type ReactNode } from "react"
import { useTranslation } from "react-i18next"
import { ArrowDownIcon, ArrowUpIcon, ChevronLeftIcon, ChevronRightIcon } from "lucide-react"
import type { CustomShow, SlideRef } from "@filen/office/core/presentation"
import { FormDialog } from "@/components/dialogs/formDialog"
import { Button } from "@/components/ui/button"
import { Field, FieldError, FieldLabel } from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import {
	addShow,
	addSlides,
	draftOf,
	draftProblem,
	draftShows,
	freeName,
	moveSlides,
	removeShow,
	removeSlides,
	selectedShow,
	updateShow,
	type CustomShowsDraft,
	type DraftProblem
} from "@/features/presentation/components/slideshow/customShows.logic"
import type { PreviewKey } from "@/lib/i18n"

// PowerPoint's Custom Shows with its Define Custom Show folded in: the deck's custom shows (new, copied, removed), and
// the one selected named and given slides from the presentation, in its own order. Kept as one change.

const PROBLEMS: Record<DraftProblem, PreviewKey> = {
	name: "previewPptxShowCustomShowsNameRequired",
	duplicate: "previewPptxShowCustomShowsNameDuplicate",
	empty: "previewPptxShowCustomShowsEmpty"
}

const LIST =
	"w-full min-h-40 rounded-md border border-input bg-transparent p-1 text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring"

// The selected options of a <select multiple>, by their values (positions).
function selectedPositions(select: HTMLSelectElement): Set<number> {
	return new Set([...select.selectedOptions].map(option => Number(option.value)))
}

export function CustomShowsDialog({
	open,
	shows,
	slides,
	onSave,
	onClose
}: {
	open: boolean
	shows: readonly CustomShow[]
	slides: readonly { readonly ref: SlideRef; readonly hidden: boolean }[]
	onSave: (shows: CustomShow[]) => void
	onClose: () => void
}) {
	const { t } = useTranslation(["preview", "common"])
	const id = useId()
	const [edited, setEdited] = useState<CustomShowsDraft | null>(null)
	// Selected positions in the presentation's list and in the show's.
	const [deckPicked, setDeckPicked] = useState<ReadonlySet<number>>(new Set())
	const [showPicked, setShowPicked] = useState<ReadonlySet<number>>(new Set())
	const draft = edited ?? draftOf(shows)
	const show = selectedShow(draft)
	const problem = draftProblem(draft)
	const numberOf = new Map(slides.map((slide, index) => [slide.ref, index + 1]))
	const slideLabel = (ref: SlideRef): string => {
		const number = numberOf.get(ref) ?? 0

		return t(slides[number - 1]?.hidden === true ? "previewPptxShowMenuSlideHidden" : "previewPptxShowMenuSlide", { number })
	}
	const change = (next: CustomShowsDraft): void => {
		setEdited(next)
	}
	const close = (): void => {
		setEdited(null)
		setDeckPicked(new Set())
		setShowPicked(new Set())
		onClose()
	}
	const select = (key: number | undefined): void => {
		change({ ...draft, selected: key })
		setShowPicked(new Set())
	}
	const side = (children: ReactNode): ReactNode => <div className="flex flex-col justify-center gap-2">{children}</div>

	return (
		<FormDialog
			open={open}
			pending={false}
			wide
			title={t("previewPptxShowCustomShowsTitle")}
			description={t("previewPptxShowCustomShowsDescription")}
			submitLabel={t("previewPptxShowCustomShowsSave")}
			cancelLabel={t("common:cancel")}
			canSubmit={problem === undefined}
			onOpenChange={next => {
				if (!next) close()
			}}
			onSubmit={event => {
				event.preventDefault()

				if (problem !== undefined) return

				onSave(draftShows(draft))
				close()
			}}
		>
			<div className="flex flex-col gap-5">
				<Field>
					<FieldLabel htmlFor={`${id}-shows`}>{t("previewPptxShowCustomShowsList")}</FieldLabel>
					<div className="flex gap-2">
						<select
							id={`${id}-shows`}
							size={4}
							className={`${LIST} min-h-24`}
							value={draft.selected === undefined ? "" : String(draft.selected)}
							onChange={event => {
								select(event.target.value === "" ? undefined : Number(event.target.value))
							}}
						>
							{draft.shows.map(each => (
								<option
									key={each.key}
									value={String(each.key)}
								>
									{each.name.trim() === "" ? "—" : each.name}
								</option>
							))}
						</select>
						{side(
							<>
								<Button
									type="button"
									variant="outline"
									size="sm"
									onClick={() => {
										change(
											addShow(
												draft,
												freeName(draft, number => t("previewPptxShowCustomShowsDefaultName", { number }))
											)
										)
										setShowPicked(new Set())
									}}
								>
									{t("previewPptxShowCustomShowsNew")}
								</Button>
								<Button
									type="button"
									variant="outline"
									size="sm"
									disabled={show === undefined}
									onClick={() => {
										if (show === undefined) return

										const copy = t("previewPptxShowCustomShowsCopyName", { name: show.name.trim() })

										change(
											addShow(
												draft,
												freeName(draft, number => (number === 1 ? copy : `${copy} ${String(number)}`)),
												show
											)
										)
										setShowPicked(new Set())
									}}
								>
									{t("previewPptxShowCustomShowsCopy")}
								</Button>
								<Button
									type="button"
									variant="outline"
									size="sm"
									disabled={show === undefined}
									onClick={() => {
										if (show !== undefined) change(removeShow(draft, show.key))

										setShowPicked(new Set())
									}}
								>
									{t("previewPptxShowCustomShowsRemove")}
								</Button>
							</>
						)}
					</div>
					{draft.shows.length === 0 ? (
						<p className="text-sm text-muted-foreground">{t("previewPptxShowCustomShowsNone")}</p>
					) : null}
				</Field>
				{show === undefined ? null : (
					<>
						<Field data-invalid={problem?.key === show.key && problem.problem !== "empty"}>
							<FieldLabel htmlFor={`${id}-name`}>{t("previewPptxShowCustomShowsName")}</FieldLabel>
							<Input
								id={`${id}-name`}
								className="leading-5"
								value={show.name}
								maxLength={255}
								onChange={event => {
									change(updateShow(draft, show.key, { name: event.target.value }))
								}}
							/>
						</Field>
						<div className="grid grid-cols-[1fr_auto_1fr_auto] gap-2">
							<Field>
								<FieldLabel htmlFor={`${id}-deck`}>{t("previewPptxShowCustomShowsDeckSlides")}</FieldLabel>
								<select
									id={`${id}-deck`}
									multiple
									className={LIST}
									value={[...deckPicked].map(String)}
									onChange={event => {
										setDeckPicked(selectedPositions(event.target))
									}}
								>
									{slides.map((slide, index) => (
										<option
											key={slide.ref}
											value={String(index)}
										>
											{slideLabel(slide.ref)}
										</option>
									))}
								</select>
							</Field>
							{side(
								<>
									<Button
										type="button"
										variant="outline"
										size="sm"
										disabled={deckPicked.size === 0}
										onClick={() => {
											const picked = [...deckPicked]
												.sort((a, b) => a - b)
												.flatMap(index => (slides[index] === undefined ? [] : [slides[index].ref]))

											change(updateShow(draft, show.key, { slides: addSlides(show, picked) }))
										}}
									>
										{t("previewPptxShowCustomShowsAdd")}
										<ChevronRightIcon data-icon="inline-end" />
									</Button>
									<Button
										type="button"
										variant="outline"
										size="sm"
										disabled={showPicked.size === 0}
										onClick={() => {
											change(updateShow(draft, show.key, { slides: removeSlides(show, showPicked) }))
											setShowPicked(new Set())
										}}
									>
										<ChevronLeftIcon data-icon="inline-start" />
										{t("previewPptxShowCustomShowsRemove")}
									</Button>
								</>
							)}
							<Field data-invalid={problem?.key === show.key && problem.problem === "empty"}>
								<FieldLabel htmlFor={`${id}-show`}>{t("previewPptxShowCustomShowsShowSlides")}</FieldLabel>
								<select
									id={`${id}-show`}
									multiple
									className={LIST}
									value={[...showPicked].map(String)}
									onChange={event => {
										setShowPicked(selectedPositions(event.target))
									}}
								>
									{show.slides.map((ref, index) => (
										<option
											// A slide may come more than once: its place is its key.
											key={index}
											value={String(index)}
										>
											{slideLabel(ref)}
										</option>
									))}
								</select>
							</Field>
							{side(
								(
									[
										[-1, "previewPptxShowCustomShowsUp", <ArrowUpIcon key="up" />],
										[1, "previewPptxShowCustomShowsDown", <ArrowDownIcon key="down" />]
									] as const
								).map(([by, label, icon]) => (
									<Button
										key={label}
										type="button"
										variant="outline"
										size="icon-sm"
										aria-label={t(label)}
										title={t(label)}
										disabled={showPicked.size === 0}
										onClick={() => {
											const moved = moveSlides(show, showPicked, by)

											change(updateShow(draft, show.key, { slides: moved.slides }))
											setShowPicked(moved.positions)
										}}
									>
										{icon}
									</Button>
								))
							)}
						</div>
					</>
				)}
				{problem === undefined ? null : <FieldError>{t(PROBLEMS[problem.problem], { name: problem.name })}</FieldError>}
			</div>
		</FormDialog>
	)
}
