import { useEffect, useEffectEvent, useId, useState } from "react"
import { useTranslation } from "react-i18next"
import { toast } from "sonner"
import { referenceText, type SheetRange, type SparklineGroupPatch, type SparklineKind } from "@filen/office/core/sheet"
import { SPARKLINE_DECORATOR, type SheetGridState } from "@filen/office/react/sheet"
import { FormDialog } from "@/components/dialogs/formDialog"
import {
	ContextMenuCheckboxItem,
	ContextMenuItem,
	ContextMenuSeparator,
	ContextMenuSub,
	ContextMenuSubContent,
	ContextMenuSubTrigger
} from "@/components/ui/context-menu"
import { Field, FieldError, FieldLabel } from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import type { SheetBodyExtension } from "@/features/spreadsheet/components/sheetExtension"
import { parseRange } from "@/features/spreadsheet/pivot/pivot.logic"
import { registerSparklineInsert } from "@/features/spreadsheet/sparklines/sparklineRequests"
import {
	SPARKLINE_KINDS,
	SPARKLINE_POINTS,
	defaultLocation,
	pointPatch,
	sparklineGroupIn
} from "@/features/spreadsheet/sparklines/sparklines.logic"

// Sparklines in the sheet view: the grid draws them in their cells (the session reads their points), the Insert
// ribbon's Sparklines menu opens the Create Sparklines dialog (data range, location range) for the selection, and the
// grid's menu changes the type and marked points of the selection's group or clears its sparklines, as Excel's
// Sparkline tab does.

export interface SheetSparklinesOptions {
	grid: SheetGridState
	canEdit: boolean
	// A text file (csv, tsv): it holds no sparklines.
	text: boolean
	// An OpenDocument spreadsheet keeps none.
	ods: boolean
}

interface DialogState {
	readonly kind: SparklineKind
	readonly data: string
	readonly location: string
}

function rangeText(range: SheetRange, sheet: string | null): string {
	return referenceText(
		{
			kind: "cell",
			range: range.startRow !== range.endRow || range.startCol !== range.endCol,
			...range,
			startRowAbs: true,
			startColAbs: true,
			endRowAbs: true,
			endColAbs: true
		},
		sheet
	)
}

export function useSheetSparklines({ grid, canEdit, text, ods }: SheetSparklinesOptions): SheetBodyExtension {
	const { t } = useTranslation(["preview", "common"])
	const id = useId()
	const model = grid.model
	const sheet = grid.sheet
	const groups = text ? undefined : grid.layout?.extensions?.sparklines
	const selected = sparklineGroupIn(groups, grid.selection.ranges)
	const [dialog, setDialog] = useState<DialogState | null>(null)
	const [error, setError] = useState<"range" | "refused" | "sheet" | null>(null)
	const insertable = canEdit && !text && !ods

	const openDialog = (kind: SparklineKind): void => {
		const { sheet: current, selection } = model.getSnapshot()
		const range = selection.ranges[selection.ranges.length - 1]
		const name = grid.sheets.find(entry => entry.id === current)?.name ?? null
		const location = range === undefined ? null : defaultLocation(range)

		setError(null)
		setDialog({
			kind,
			data: range === undefined ? "" : rangeText(range, name),
			location: location === null ? "" : rangeText(location, null)
		})
	}

	const onRequest = useEffectEvent((kind: SparklineKind) => {
		if (insertable) openDialog(kind)
		else if (ods && canEdit) toast.info(t("previewSheetSparklineOds"))
	})

	useEffect(
		() =>
			registerSparklineInsert(model, kind => {
				onRequest(kind)
			}),
		[model]
	)

	const submit = async (state: DialogState): Promise<void> => {
		const sheets = grid.sheets.map(entry => ({ id: entry.id, name: entry.name }))
		const data = parseRange(state.data, sheets, sheet)
		const location = parseRange(state.location, sheets, sheet)

		if (data === null || location === null) {
			setError("range")

			return
		}

		void model.intent()

		const command = {
			type: "sparkline.insert",
			sheet: location.sheet,
			kind: state.kind,
			data: data.range,
			dataSheet: data.sheet,
			location: location.range
		} as const
		const result = await model.command(command, false)

		if (result.ok) {
			setDialog(null)

			return
		}

		// Ranges that do not fit each other, or data off a worksheet, are said here; any other refusal as the grid says it.
		if (result.refusal.detail === "sparklineData" || result.refusal.detail === "sparklineLocation") {
			setError("refused")

			return
		}

		if (result.refusal.detail === "sparklineDataSheet") {
			setError("sheet")

			return
		}

		setDialog(null)
		model.refuse(result.refusal, command)
	}

	const run = (patch: SparklineGroupPatch | null): void => {
		void model.intent()
		void model.command(
			patch === null
				? { type: "sparkline.clear", sheet, ranges: grid.selection.ranges }
				: { type: "sparkline.group", sheet, ranges: grid.selection.ranges, patch }
		)
	}

	const editable = canEdit && !ods

	return {
		id: "sparklines",
		grid: { id: "sparklines", decorators: [SPARKLINE_DECORATOR] },
		menuItems:
			selected === undefined ? null : (
				<ContextMenuSub>
					<ContextMenuSubTrigger>{t("previewSheetSparklineMenu")}</ContextMenuSubTrigger>
					<ContextMenuSubContent>
						{SPARKLINE_KINDS.map(entry => (
							<ContextMenuCheckboxItem
								key={entry.kind}
								checked={selected.kind === entry.kind}
								disabled={!editable}
								onCheckedChange={() => {
									run({ kind: entry.kind })
								}}
							>
								{t(entry.key)}
							</ContextMenuCheckboxItem>
						))}
						<ContextMenuSeparator />
						{SPARKLINE_POINTS.map(entry => (
							<ContextMenuCheckboxItem
								key={entry.point}
								checked={selected[entry.point]}
								disabled={!editable}
								onCheckedChange={checked => {
									run(pointPatch(entry.point, checked))
								}}
							>
								{t(entry.key)}
							</ContextMenuCheckboxItem>
						))}
						<ContextMenuSeparator />
						<ContextMenuItem
							disabled={!editable}
							onClick={() => {
								run(null)
							}}
						>
							{t("previewSheetSparklineClear")}
						</ContextMenuItem>
					</ContextMenuSubContent>
				</ContextMenuSub>
			),
		dialogs: text ? undefined : (
			<FormDialog
				open={dialog !== null}
				pending={false}
				title={t("previewSheetSparklineDialogTitle")}
				description={t("previewSheetSparklineDialogBody")}
				submitLabel={t("previewSheetSparklineDialogCreate")}
				cancelLabel={t("common:cancel")}
				canSubmit={dialog !== null && dialog.data.trim() !== "" && dialog.location.trim() !== ""}
				onOpenChange={open => {
					if (!open) setDialog(null)
				}}
				onSubmit={event => {
					event.preventDefault()

					if (dialog !== null) void submit(dialog)
				}}
			>
				<Field data-invalid={error !== null || undefined}>
					<FieldLabel htmlFor={`${id}-data`}>{t("previewSheetSparklineDialogData")}</FieldLabel>
					<Input
						id={`${id}-data`}
						className="font-mono leading-5"
						value={dialog?.data ?? ""}
						aria-invalid={error !== null || undefined}
						onChange={event => {
							const value = event.target.value

							setError(null)
							setDialog(current => (current === null ? current : { ...current, data: value }))
						}}
					/>
				</Field>
				<Field data-invalid={error !== null || undefined}>
					<FieldLabel htmlFor={`${id}-location`}>{t("previewSheetSparklineDialogLocation")}</FieldLabel>
					<Input
						id={`${id}-location`}
						className="font-mono leading-5"
						value={dialog?.location ?? ""}
						aria-invalid={error !== null || undefined}
						onChange={event => {
							const value = event.target.value

							setError(null)
							setDialog(current => (current === null ? current : { ...current, location: value }))
						}}
					/>
				</Field>
				{error === null ? null : (
					<FieldError>
						{t(
							error === "range"
								? "previewSheetSparklineDialogInvalid"
								: error === "sheet"
									? "previewSheetSparklineDialogSheet"
									: "previewSheetSparklineDialogMismatch"
						)}
					</FieldError>
				)}
			</FormDialog>
		)
	}
}
