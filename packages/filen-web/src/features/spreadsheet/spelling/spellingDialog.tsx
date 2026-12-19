import { useEffect, useId, useState } from "react"
import { useTranslation } from "react-i18next"
import type { SheetSpellingCheck, SheetSpellingIssue } from "@filen/office/core/sheet"
import { cn } from "@filen/shared"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Field, FieldLabel } from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import { FIELD_CONTROL_CLASS } from "@/components/ui/surface"
import { spellingExcerpt } from "@/features/spreadsheet/spelling/spelling.logic"

export type SpellingAction = "ignore" | "ignoreAll" | "add" | "change" | "changeAll"

// Excel's Spelling dialog: the marked word in its cell's text, Change to with the suggestions, and Ignore once, Ignore
// all, Add to dictionary, Change and Change all (a repeated word: Ignore once, Ignore all and Delete). `issue` is null
// while the next word is looked for.
export function SheetSpellingDialog({
	open,
	check,
	issue,
	onAction,
	onClose
}: {
	open: boolean
	check: SheetSpellingCheck | null
	issue: SheetSpellingIssue | null
	onAction: (action: SpellingAction, replacement: string) => void
	onClose: () => void
}) {
	const { t } = useTranslation("preview")
	const id = useId()
	// The suggestions of the issue they were found for.
	const [found, setFound] = useState<{ readonly issue: SheetSpellingIssue; readonly suggestions: readonly string[] } | null>(null)
	// What was typed or picked into Change to, for the issue it was typed for.
	const [typed, setTyped] = useState<{ readonly issue: SheetSpellingIssue; readonly value: string } | null>(null)
	const repeated = issue?.kind === "repeated"
	const suggestions = found?.issue === issue ? found.suggestions : null
	const value = typed?.issue === issue ? typed.value : (suggestions?.[0] ?? issue?.word ?? "")
	const excerpt = issue === null ? null : spellingExcerpt(issue.text, issue.from, issue.to)
	const busy = issue === null

	useEffect(() => {
		if (check === null || issue?.kind !== "spelling") return

		let cancelled = false

		check.suggest(issue).then(
			list => {
				if (!cancelled) setFound({ issue, suggestions: list })
			},
			() => {
				if (!cancelled) setFound({ issue, suggestions: [] })
			}
		)

		return () => {
			cancelled = true
		}
	}, [check, issue])

	const act = (action: SpellingAction, replacement = value): void => {
		if (!busy) onAction(action, replacement)
	}

	return (
		<Dialog
			open={open}
			onOpenChange={next => {
				if (!next) onClose()
			}}
		>
			<DialogContent
				data-preview-surface
				className="max-h-[calc(100dvh-2rem)] overflow-y-auto sm:max-w-lg"
			>
				<DialogHeader>
					<DialogTitle>{t("previewSheetSpelling")}</DialogTitle>
					<DialogDescription>{t("previewSheetSpellingDescription")}</DialogDescription>
				</DialogHeader>
				<Field>
					<FieldLabel id={`${id}-text`}>
						{t(repeated ? "previewSheetSpellingRepeated" : "previewSheetSpellingNotInDictionary")}
					</FieldLabel>
					<div
						aria-labelledby={`${id}-text`}
						aria-live="polite"
						className={cn("min-h-16 px-2.5 py-1.5 text-sm break-words whitespace-pre-wrap", FIELD_CONTROL_CLASS)}
					>
						{excerpt === null ? (
							<span className="text-muted-foreground">{t("previewSheetSpellingChecking")}</span>
						) : (
							<>
								{excerpt.before}
								<mark className="rounded-sm bg-destructive/15 font-semibold text-destructive">{excerpt.word}</mark>
								{excerpt.after}
							</>
						)}
					</div>
				</Field>
				{repeated ? null : (
					<>
						<Field>
							<FieldLabel htmlFor={`${id}-change`}>{t("previewSheetSpellingChangeTo")}</FieldLabel>
							<Input
								id={`${id}-change`}
								value={value}
								disabled={busy}
								spellCheck={false}
								autoComplete="off"
								onChange={event => {
									if (issue !== null) setTyped({ issue, value: event.target.value })
								}}
								onKeyDown={event => {
									if (event.key !== "Enter") return

									event.preventDefault()

									// As the Change button: an empty field deletes nothing.
									if (value !== "") act("change")
								}}
							/>
						</Field>
						<Field>
							<FieldLabel id={`${id}-suggestions`}>{t("previewSheetSpellingSuggestions")}</FieldLabel>
							<div
								role="listbox"
								aria-labelledby={`${id}-suggestions`}
								className={cn("h-32 overflow-y-auto py-1", FIELD_CONTROL_CLASS)}
							>
								{busy ? null : suggestions === null ? (
									<p className="px-2.5 py-1 text-sm text-muted-foreground">
										{t("previewSheetSpellingSuggestionsLoading")}
									</p>
								) : suggestions.length === 0 ? (
									<p className="px-2.5 py-1 text-sm text-muted-foreground">{t("previewSheetSpellingNoSuggestions")}</p>
								) : (
									suggestions.map(suggestion => {
										const selected = suggestion === value

										return (
											<div
												key={suggestion}
												role="option"
												tabIndex={0}
												aria-selected={selected}
												className={cn(
													"cursor-default truncate px-2.5 py-1 text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
													selected ? "bg-accent text-accent-foreground" : "hover:bg-muted"
												)}
												onClick={() => {
													setTyped({ issue, value: suggestion })
												}}
												onDoubleClick={() => {
													act("change", suggestion)
												}}
												onKeyDown={event => {
													if (event.key === "Enter") {
														event.preventDefault()
														act("change", suggestion)
													} else if (event.key === " ") {
														event.preventDefault()
														setTyped({ issue, value: suggestion })
													}
												}}
											>
												{suggestion}
											</div>
										)
									})
								)}
							</div>
						</Field>
					</>
				)}
				<DialogFooter className="flex-wrap gap-2">
					<Button
						variant="outline"
						disabled={busy}
						onClick={() => {
							act("ignore")
						}}
					>
						{t("previewSheetSpellingIgnoreOnce")}
					</Button>
					<Button
						variant="outline"
						disabled={busy}
						onClick={() => {
							act("ignoreAll")
						}}
					>
						{t("previewSheetSpellingIgnoreAll")}
					</Button>
					{repeated ? (
						<Button
							disabled={busy}
							onClick={() => {
								act("change", "")
							}}
						>
							{t("previewSheetSpellingDelete")}
						</Button>
					) : (
						<>
							<Button
								variant="outline"
								disabled={busy}
								onClick={() => {
									act("add")
								}}
							>
								{t("previewSheetSpellingAdd")}
							</Button>
							<Button
								variant="outline"
								disabled={busy || value === ""}
								onClick={() => {
									act("changeAll")
								}}
							>
								{t("previewSheetSpellingChangeAll")}
							</Button>
							<Button
								disabled={busy || value === ""}
								onClick={() => {
									act("change")
								}}
							>
								{t("previewSheetSpellingChange")}
							</Button>
						</>
					)}
					<Button
						variant="outline"
						onClick={onClose}
					>
						{t("previewSheetSpellingClose")}
					</Button>
				</DialogFooter>
			</DialogContent>
		</Dialog>
	)
}
