import type { SubmitEvent } from "react"
import { useTranslation } from "react-i18next"
import {
	DOCX_TAB_ALIGNMENTS,
	DOCX_TAB_LEADERS,
	type DocxEditorCommand,
	type DocxTabAlignment,
	type DocxTabLeader,
	type DocxValuesSnapshot
} from "@filen/office/core/docx/edit"
import { cn } from "@filen/shared"
import { fromTwips, lengthUnit, single, useInputForm, type DocxInputChannelProps } from "@/features/preview/components/docxEditor.logic"
import { DocxChoiceField } from "@/features/preview/components/docxFields"
import {
	clearAllTabs,
	clearTab,
	pickTab,
	setTab,
	tabsCommand,
	tabsForm,
	typedTabPosition,
	type DocxTabsForm
} from "@/features/preview/components/docxTabs.logic"
import { FormDialog } from "@/components/dialogs/formDialog"
import { Button } from "@/components/ui/button"
import { Field, FieldError, FieldGroup, FieldLabel } from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import type { PreviewKey } from "@/lib/i18n"

const ALIGNMENT_KEYS: Readonly<Record<DocxTabAlignment, PreviewKey>> = {
	left: "previewDocxTabLeft",
	center: "previewDocxTabCenter",
	right: "previewDocxTabRight",
	decimal: "previewDocxTabDecimal",
	bar: "previewDocxTabBar"
}

const LEADER_KEYS: Readonly<Record<DocxTabLeader, PreviewKey>> = {
	none: "previewDocxTabLeaderNone",
	dot: "previewDocxTabLeaderDot",
	hyphen: "previewDocxTabLeaderHyphen",
	underscore: "previewDocxTabLeaderUnderscore",
	heavy: "previewDocxTabLeaderHeavy",
	middleDot: "previewDocxTabLeaderMiddleDot"
}

export interface DocxTabsDialogProps extends DocxInputChannelProps {
	values: DocxValuesSnapshot | undefined
	execute: (command: DocxEditorCommand) => void
}

// Word's Tabs dialog for the selected paragraphs (paragraph.tabs' input, opened from the Paragraph dialog): their
// stops listed, a stop picked fills the fields; Set, Clear and Clear All change the list, OK applies it.
export function DocxTabsDialog({ values, execute, inputRequest, onInputDone }: DocxTabsDialogProps) {
	const { t } = useTranslation(["preview", "common"])
	const unit = lengthUnit(navigator.language)
	const {
		request,
		form: opened,
		setForm
	} = useInputForm(
		inputRequest,
		asked => asked.type === "paragraph.tabs",
		() => (values === undefined ? null : { initial: single(values.tabs) ?? [], form: tabsForm(values), invalid: false })
	)
	const close = (): void => {
		if (request !== null) {
			onInputDone(request.nonce)
		}
	}
	const update = (next: (form: DocxTabsForm) => DocxTabsForm | null): void => {
		setForm(previous => {
			const changed = next(previous.form)

			return changed === null ? { ...previous, invalid: true } : { ...previous, form: changed, invalid: false }
		})
	}
	const form = opened?.form
	const command = opened === null ? null : tabsCommand(opened.initial, opened.form, unit)
	const typed = form === undefined ? undefined : typedTabPosition(form, unit)
	const length = (twips: number): string => String(fromTwips(twips, unit))

	return (
		<FormDialog
			open={opened !== null}
			pending={false}
			title={t("previewDocxTabsTitle")}
			description={t("previewDocxTabsBody")}
			submitLabel={t("previewDocxApplyAction")}
			cancelLabel={t("common:cancel")}
			canSubmit={command !== null}
			onOpenChange={open => {
				if (!open) {
					close()
				}
			}}
			onSubmit={(event: SubmitEvent) => {
				event.preventDefault()

				if (command !== null) {
					execute(command)
				}

				close()
			}}
		>
			{form === undefined ? null : (
				<FieldGroup className="grid grid-cols-2 gap-4">
					<Field className="col-span-2">
						<FieldLabel htmlFor="docx-tabs-position">{t("previewDocxTabPosition", { unit })}</FieldLabel>
						<Input
							id="docx-tabs-position"
							inputMode="decimal"
							value={form.position}
							onChange={event => {
								const position = event.target.value

								update(previous => ({ ...previous, position }))
							}}
						/>
						<ul
							aria-label={t("previewDocxTabList")}
							className="flex max-h-40 flex-col overflow-y-auto rounded-md border"
						>
							{form.stops.length === 0 ? (
								<li className="px-3 py-2 text-sm text-muted-foreground">{t("previewDocxTabNone")}</li>
							) : (
								form.stops.map(stop => (
									<li key={stop.position}>
										<button
											type="button"
											aria-pressed={typed === stop.position}
											className={cn(
												"w-full px-3 py-1.5 text-left text-sm hover:bg-accent",
												typed === stop.position && "bg-accent"
											)}
											onClick={() => {
												update(previous => pickTab(previous, stop, length(stop.position)))
											}}
										>
											{t("previewDocxTabStopEntry", {
												position: length(stop.position),
												unit,
												alignment: t(ALIGNMENT_KEYS[stop.alignment]),
												leader: t(LEADER_KEYS[stop.leader])
											})}
										</button>
									</li>
								))
							)}
						</ul>
					</Field>
					<DocxChoiceField
						label={t("previewDocxTabAlignment")}
						value={form.alignment}
						items={DOCX_TAB_ALIGNMENTS.map(alignment => ({ value: alignment, label: t(ALIGNMENT_KEYS[alignment]) }))}
						onChange={alignment => {
							update(previous => ({ ...previous, alignment }))
						}}
					/>
					<DocxChoiceField
						label={t("previewDocxTabLeader")}
						value={form.leader}
						items={DOCX_TAB_LEADERS.map(leader => ({ value: leader, label: t(LEADER_KEYS[leader]) }))}
						onChange={leader => {
							update(previous => ({ ...previous, leader }))
						}}
					/>
					<div className="col-span-2 flex flex-wrap gap-2">
						<Button
							type="button"
							variant="outline"
							disabled={typed === undefined}
							onClick={() => {
								update(previous => {
									const next = setTab(previous, unit)

									return next === null ? null : { ...next, position: "", picked: undefined }
								})
							}}
						>
							{t("previewDocxTabSet")}
						</Button>
						<Button
							type="button"
							variant="outline"
							disabled={typed === undefined}
							onClick={() => {
								update(previous => clearTab(previous, unit))
							}}
						>
							{t("previewDocxTabClear")}
						</Button>
						<Button
							type="button"
							variant="outline"
							onClick={() => {
								update(clearAllTabs)
							}}
						>
							{t("previewDocxTabClearAll")}
						</Button>
					</div>
					{opened?.invalid === true || (form.position.trim() !== "" && typed === undefined) ? (
						<FieldError className="col-span-2">{t("previewDocxTabInvalid")}</FieldError>
					) : null}
				</FieldGroup>
			)}
		</FormDialog>
	)
}
