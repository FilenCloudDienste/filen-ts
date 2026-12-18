import { useEffect, useEffectEvent, useId, useState, type ReactNode } from "react"
import { useTranslation } from "react-i18next"
import { referenceText, type SheetPivotLayout, type SheetRange } from "@filen/office/core/sheet"
import type { SheetGridState } from "@filen/office/react/sheet"
import { FormDialog } from "@/components/dialogs/formDialog"
import { ContextMenuItem } from "@/components/ui/context-menu"
import { Field, FieldError, FieldLabel } from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group"
import type { SheetBodyExtension } from "@/features/spreadsheet/components/sheetExtension"
import type { SheetHandle } from "@/features/spreadsheet/hooks/useSheetSession"
import { parseRange, pivotAt } from "@/features/spreadsheet/pivot/pivot.logic"
import { PivotPanel, type PivotPanelState } from "@/features/spreadsheet/pivot/pivotPanel"
import { registerPivotInsert } from "@/features/spreadsheet/pivot/pivotRequests"

// Pivot tables in the sheet view: the Create PivotTable dialog (the Insert ribbon, the grid's menu), and the PivotTable
// Fields pane beside the grid while the active cell is in a pivot table, as Excel shows its field list. Closed, the
// pane stays closed for that table until Show Field List (the grid's menu) opens it again.

export interface SheetPivotsOptions {
	grid: SheetGridState
	handle: SheetHandle
	canEdit: boolean
	// A text file: it holds no pivot tables.
	text: boolean
}

export interface SheetPivots {
	readonly extension: SheetBodyExtension
	// The field list, shown beside the grid; null otherwise.
	readonly panel: ReactNode
}

function absolute(range: SheetRange, sheet: string): string {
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

interface DialogState {
	readonly source: string
	readonly location: string
	readonly existing: boolean
}

export function useSheetPivots({ grid, handle, canEdit, text }: SheetPivotsOptions): SheetPivots {
	const { t } = useTranslation(["preview", "common"])
	const id = useId()
	const model = grid.model
	const session = handle.session
	const pivots = text ? undefined : grid.layout?.extensions?.pivots
	const active = grid.selection.active
	const here = pivotAt(pivots, active.row, active.col)
	// The table whose pane the user closed (by part), until it is asked for again.
	const [closed, setClosed] = useState<string | null>(null)
	const [read, setRead] = useState<{ readonly part: string; readonly state: PivotPanelState } | null>(null)
	const [dialog, setDialog] = useState<DialogState | null>(null)
	const [invalid, setInvalid] = useState(false)
	// The pane to focus once shown: the one of `part` (Show Field List), or the next one other than `part` (a new table).
	const [focusRequest, setFocusRequest] = useState<{ readonly part: string | null; readonly same: boolean } | null>(null)
	const version = grid.state.version
	const sheet = grid.sheet
	const shown = here !== undefined && here.part !== closed ? here : undefined
	const focusPane =
		shown !== undefined &&
		focusRequest !== null &&
		(focusRequest.same ? shown.part === focusRequest.part : shown.part !== focusRequest.part)
	const part = shown?.part ?? null
	// What the pane shows: the table it last read, while that is the one shown.
	const panelState: PivotPanelState = (read?.part === part ? read.state : undefined) ?? { status: "loading" }
	const sheetName = (id: number): string => grid.sheets.find(entry => entry.id === id)?.name ?? ""

	// The pane reads the table again after every change the session reports (an edit here, undo, data).
	useEffect(() => {
		if (part === null) return

		let cancelled = false

		session.query("pivot.get", { sheet, part }).then(
			info => {
				if (!cancelled) setRead({ part, state: info === null ? { status: "gone" } : { status: "ready", info } })
			},
			() => {
				if (!cancelled) setRead({ part, state: { status: "gone" } })
			}
		)

		return () => {
			cancelled = true
		}
	}, [session, sheet, part, version])

	const openDialog = async (): Promise<void> => {
		const { sheet: current, selection } = model.getSnapshot()
		let range = selection.ranges[selection.ranges.length - 1]

		if (range === undefined) return

		// One cell: the data around it, as Excel takes the current region.
		if (range.startRow === range.endRow && range.startCol === range.endCol)
			range = await session.query("dataRegion", { sheet: current, row: range.startRow, col: range.startCol })

		const name = sheetName(current)

		setInvalid(false)
		setDialog({
			source: absolute(range, name),
			location: absolute(
				{ startRow: range.startRow, startCol: range.endCol + 2, endRow: range.startRow, endCol: range.endCol + 2 },
				name
			),
			existing: false
		})
	}

	const insertable = canEdit && !text

	const onRequest = useEffectEvent(() => {
		if (insertable) void openDialog()
	})

	useEffect(
		() =>
			registerPivotInsert(model, () => {
				onRequest()
			}),
		[model]
	)

	const submit = async (state: DialogState): Promise<void> => {
		const sheets = grid.sheets.map(entry => ({ id: entry.id, name: entry.name }))
		const source = parseRange(state.source, sheets, grid.sheet)
		const location = state.existing ? parseRange(state.location, sheets, grid.sheet) : null

		if (source === null || (state.existing && location === null)) {
			setInvalid(true)

			return
		}

		setDialog(null)
		void model.intent()
		// The new table's pane takes focus when it shows (the layout may arrive before the command's result).
		setFocusRequest({ part: here?.part ?? null, same: false })

		const result = await model.command({
			type: "pivot.create",
			sheet: source.sheet,
			range: source.range,
			target: location === null ? null : { sheet: location.sheet, row: location.range.startRow, col: location.range.startCol }
		})

		// The new table's pane opens where the selection landed.
		if (result.ok) setClosed(null)
		else setFocusRequest(null)
	}

	const update = (change: { readonly layout?: SheetPivotLayout; readonly source?: string } | null): void => {
		if (part === null || panelState.status !== "ready") return

		void model.intent()

		if (change === null) void model.command({ type: "pivot.refresh", sheet, part })
		else
			void model.command({
				type: "pivot.update",
				sheet,
				part,
				layout: change.layout ?? panelState.info.layout,
				...(change.source !== undefined && { source: change.source })
			})
	}

	const dialogs = (
		<FormDialog
			open={dialog !== null}
			pending={false}
			title={t("previewSheetPivotDialogTitle")}
			description={t("previewSheetPivotDialogBody")}
			submitLabel={t("previewSheetPivotDialogCreate")}
			cancelLabel={t("common:cancel")}
			canSubmit={dialog !== null && dialog.source.trim() !== ""}
			onOpenChange={open => {
				if (!open) setDialog(null)
			}}
			onSubmit={event => {
				event.preventDefault()

				if (dialog !== null) void submit(dialog)
			}}
		>
			<Field data-invalid={invalid || undefined}>
				<FieldLabel htmlFor={`${id}-source`}>{t("previewSheetPivotDialogSource")}</FieldLabel>
				<Input
					id={`${id}-source`}
					className="font-mono leading-5"
					value={dialog?.source ?? ""}
					aria-invalid={invalid || undefined}
					onChange={event => {
						const value = event.target.value

						setInvalid(false)
						setDialog(current => (current === null ? current : { ...current, source: value }))
					}}
				/>
			</Field>
			<RadioGroup
				aria-label={t("previewSheetPivotDialogPlace")}
				name={`${id}-place`}
				value={dialog?.existing === true ? "existing" : "new"}
				onValueChange={value => {
					setDialog(current => (current === null ? current : { ...current, existing: value === "existing" }))
				}}
			>
				<p className="text-sm font-medium">{t("previewSheetPivotDialogPlace")}</p>
				<div className="flex items-center gap-3">
					<RadioGroupItem
						id={`${id}-new`}
						value="new"
					/>
					<Label htmlFor={`${id}-new`}>{t("previewSheetPivotDialogNewSheet")}</Label>
				</div>
				<div className="flex items-center gap-3">
					<RadioGroupItem
						id={`${id}-existing`}
						value="existing"
					/>
					<Label htmlFor={`${id}-existing`}>{t("previewSheetPivotDialogExisting")}</Label>
				</div>
			</RadioGroup>
			{dialog?.existing === true ? (
				<Field data-invalid={invalid || undefined}>
					<FieldLabel htmlFor={`${id}-location`}>{t("previewSheetPivotDialogLocation")}</FieldLabel>
					<Input
						id={`${id}-location`}
						className="font-mono leading-5"
						value={dialog.location}
						aria-invalid={invalid || undefined}
						onChange={event => {
							const value = event.target.value

							setInvalid(false)
							setDialog(current => (current === null ? current : { ...current, location: value }))
						}}
					/>
				</Field>
			) : null}
			{invalid ? <FieldError>{t("previewSheetPivotDialogInvalid")}</FieldError> : null}
		</FormDialog>
	)

	return {
		extension: {
			id: "pivots",
			menuItems: text ? undefined : (
				<>
					{here === undefined ? null : (
						<>
							<ContextMenuItem
								disabled={!canEdit}
								onClick={() => {
									void model.intent()
									void model.command({ type: "pivot.refresh", sheet, part: here.part })
								}}
							>
								{t("previewSheetPivotRefresh")}
							</ContextMenuItem>
							<ContextMenuItem
								onClick={() => {
									setClosed(null)
									setFocusRequest({ part: here.part, same: true })
								}}
							>
								{t("previewSheetPivotShowFields")}
							</ContextMenuItem>
						</>
					)}
					{insertable && here === undefined ? (
						<ContextMenuItem
							onClick={() => {
								void openDialog()
							}}
						>
							{t("previewSheetPivotInsertMenu")}
						</ContextMenuItem>
					) : null}
				</>
			),
			dialogs
		},
		panel:
			shown === undefined ? null : (
				<PivotPanel
					key={shown.part}
					state={panelState}
					canEdit={canEdit}
					onLayout={layout => {
						update({ layout })
					}}
					onSource={source => {
						update({ source })
					}}
					onRefresh={() => {
						update(null)
					}}
					onClose={() => {
						setClosed(shown.part)
					}}
					focus={focusPane}
					onFocused={() => {
						setFocusRequest(null)
					}}
				/>
			)
	}
}
