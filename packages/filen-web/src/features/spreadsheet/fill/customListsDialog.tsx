import { useEffect, useId, useState } from "react"
import { useTranslation } from "react-i18next"
import { cn } from "@filen/shared"
import { FormDialog } from "@/components/dialogs/formDialog"
import { Button } from "@/components/ui/button"
import { Field, FieldDescription, FieldError, FieldLabel } from "@/components/ui/field"
import { FIELD_CONTROL_CLASS, INVALID_RING_CLASS } from "@/components/ui/surface"
import type { PreviewKey } from "@/lib/i18n"
import { MAX_LISTS, listProblem, listText, parseListEntries, type CustomLists } from "@/features/spreadsheet/fill/customLists.logic"
import { loadCustomLists, saveCustomLists, useCustomLists } from "@/features/spreadsheet/fill/customLists"

const PROBLEMS: Readonly<Record<"tooFew" | "tooLong" | "tooMany", PreviewKey>> = {
	tooFew: "previewSheetCustomListsTooFew",
	tooLong: "previewSheetCustomListsTooLong",
	tooMany: "previewSheetCustomListsTooMany"
}

interface Draft {
	// The lists the draft began with.
	readonly start: CustomLists
	readonly lists: CustomLists
	// The list being edited, null for a new one.
	readonly selected: number | null
	readonly text: string
	// The entries box was changed since a list was picked or added.
	readonly dirty: boolean
}

// The draft with its typed entries kept: added as a new list, or in place of the one picked. Null when they cannot be.
function withEntries(draft: Draft): CustomLists | null {
	const entries = parseListEntries(draft.text)

	if (listProblem(entries) !== null) return null
	if (draft.selected === null) return draft.lists.length >= MAX_LISTS ? null : [...draft.lists, entries]

	return draft.lists.map((list, index) => (index === draft.selected ? entries : list))
}

// Excel's Edit Custom Lists (Calc's Sort Lists): the lists the fill handle steps through beside the day and month
// names. Pick New list or a list on the left, type its entries on the right; OK keeps the lists, with what is typed.
export function SheetCustomListsDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
	const { t } = useTranslation(["preview", "common"])
	const id = useId()
	const stored = useCustomLists(state => state.lists)
	const [edited, setEdited] = useState<Draft | null>(null)
	const draft = edited ?? { start: stored, lists: stored, selected: null, text: "", dirty: false }

	// Another tab may have changed the stored lists. A started draft keeps the ones it began with.
	useEffect(() => {
		if (open) void loadCustomLists()
	}, [open])

	const entries = parseListEntries(draft.text)
	const problem = draft.text.trim() === "" ? null : listProblem(entries)
	const kept = withEntries(draft)
	const close = (): void => {
		setEdited(null)
		onClose()
	}
	const pick = (selected: number | null): void => {
		setEdited({ ...draft, selected, text: selected === null ? "" : listText(draft.lists[selected] ?? []), dirty: false })
	}

	return (
		<FormDialog
			open={open}
			pending={false}
			wide
			title={t("previewSheetCustomListsTitle")}
			description={t("previewSheetCustomListsDescription")}
			submitLabel={t("previewSheetCustomListsSave")}
			cancelLabel={t("common:cancel")}
			canSubmit={problem === null}
			onOpenChange={next => {
				if (!next) {
					close()
				}
			}}
			onSubmit={event => {
				event.preventDefault()
				saveCustomLists(draft.start, draft.dirty && kept !== null ? kept : draft.lists)
				close()
			}}
		>
			<div className="grid gap-4 sm:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]">
				<Field>
					<FieldLabel id={`${id}-lists`}>{t("previewSheetCustomListsLists")}</FieldLabel>
					<div
						role="listbox"
						aria-labelledby={`${id}-lists`}
						className={cn("h-48 overflow-y-auto py-1", FIELD_CONTROL_CLASS)}
					>
						{[null, ...draft.lists.map((_, index) => index)].map(index => {
							const selected = index === draft.selected

							return (
								<div
									key={index ?? "new"}
									role="option"
									tabIndex={0}
									aria-selected={selected}
									className={cn(
										"cursor-default truncate px-2.5 py-1 text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
										selected ? "bg-accent text-accent-foreground" : "hover:bg-muted"
									)}
									onClick={() => {
										pick(index)
									}}
									onKeyDown={event => {
										if (event.key !== "Enter" && event.key !== " ") return

										event.preventDefault()
										pick(index)
									}}
								>
									{index === null ? t("previewSheetCustomListsNew") : (draft.lists[index] ?? []).join(", ")}
								</div>
							)
						})}
					</div>
				</Field>
				<Field data-invalid={problem !== null}>
					<FieldLabel htmlFor={`${id}-entries`}>{t("previewSheetCustomListsEntries")}</FieldLabel>
					<textarea
						id={`${id}-entries`}
						value={draft.text}
						rows={8}
						spellCheck={false}
						aria-invalid={problem !== null}
						className={cn(
							"h-48 w-full resize-none px-2.5 py-1.5 text-base leading-5 md:text-sm",
							FIELD_CONTROL_CLASS,
							INVALID_RING_CLASS
						)}
						onChange={event => {
							setEdited({ ...draft, text: event.target.value, dirty: true })
						}}
					/>
					{problem !== null ? (
						<FieldError>{t(PROBLEMS[problem])}</FieldError>
					) : (
						<FieldDescription>{t("previewSheetCustomListsEntriesHint")}</FieldDescription>
					)}
				</Field>
			</div>
			<div className="flex justify-end gap-2">
				<Button
					type="button"
					variant="outline"
					disabled={draft.selected === null}
					onClick={() => {
						setEdited({
							start: draft.start,
							lists: draft.lists.filter((_, index) => index !== draft.selected),
							selected: null,
							text: "",
							dirty: false
						})
					}}
				>
					{t("previewSheetCustomListsDelete")}
				</Button>
				<Button
					type="button"
					variant="outline"
					disabled={kept === null || !draft.dirty}
					onClick={() => {
						if (kept !== null) {
							setEdited({ ...draft, lists: kept, selected: draft.selected ?? kept.length - 1, dirty: false })
						}
					}}
				>
					{t(draft.selected === null ? "previewSheetCustomListsAdd" : "previewSheetCustomListsReplace")}
				</Button>
			</div>
		</FormDialog>
	)
}
