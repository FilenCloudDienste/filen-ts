import { useEffect, useEffectEvent, useId, useState } from "react"
import { useTranslation } from "react-i18next"
import { shownDefinedName, type SheetCommand, type SheetDefinedName } from "@filen/office/core/sheet"
import type { SheetGridState } from "@filen/office/react/sheet"
import { ConfirmDialog } from "@/components/dialogs/confirmDialog"
import { FormDialog } from "@/components/dialogs/formDialog"
import { Button } from "@/components/ui/button"
import { ContextMenuItem } from "@/components/ui/context-menu"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Field, FieldLabel } from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import { Select, SelectContent, SelectGroup, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { Switch } from "@/components/ui/switch"
import { useRegionalLanguage } from "@/features/office/lib/regionalFormat"
import type { SheetBodyExtension } from "@/features/spreadsheet/components/sheetExtension"
import { sheetLocaleOf } from "@/features/spreadsheet/formulaBar/sheetLocale"
import { NameList } from "@/features/spreadsheet/names/nameList"
import { registerNameDialogs, type NameDialogRequest } from "@/features/spreadsheet/names/nameRequests"
import {
	nameRows,
	selectionReference,
	shownRefersTo,
	submittedFormula,
	submittedName,
	type NameBase,
	type NameRow
} from "@/features/spreadsheet/names/names.logic"

// Defined names in the sheet view, as Excel's Formulas ▸ Defined Names group has them: the Name Manager (the names
// with what they refer to and their scope; New, Edit and Delete), the New and Edit Name dialog, and Create Names from
// Selection. The Formulas ribbon asks for them (nameRequests.ts); the grid's menu offers Define Name.

export interface SheetNamesOptions {
	grid: SheetGridState
	canEdit: boolean
	// A text file: it holds no names.
	text: boolean
}

// The New or Edit Name dialog: `editing` is the name edited, null for a new one; `scope` "workbook" or a sheet's id.
interface NameForm {
	readonly editing: SheetDefinedName | null
	readonly name: string
	readonly scope: string
	readonly refersTo: string
	// What refersTo is read from: the cell it was first shown for.
	readonly base: NameBase
}

interface LabelForm {
	readonly top: boolean
	readonly left: boolean
	readonly bottom: boolean
	readonly right: boolean
}

const WORKBOOK = "workbook"
const NO_BASE: NameBase = { sheet: "", row: 0, col: 0 }

const LABELS: readonly {
	readonly side: keyof LabelForm
	readonly key: "previewSheetNamesTopRow" | "previewSheetNamesLeftColumn" | "previewSheetNamesBottomRow" | "previewSheetNamesRightColumn"
}[] = [
	{ side: "top", key: "previewSheetNamesTopRow" },
	{ side: "left", key: "previewSheetNamesLeftColumn" },
	{ side: "bottom", key: "previewSheetNamesBottomRow" },
	{ side: "right", key: "previewSheetNamesRightColumn" }
]

export function useSheetNames({ grid, canEdit, text }: SheetNamesOptions): SheetBodyExtension {
	const { t } = useTranslation(["preview", "common"])
	const id = useId()
	const locale = sheetLocaleOf(useRegionalLanguage())
	const model = grid.model
	// Each dialog opens by a flag of its own: what it shows stays through its exit animation.
	const [managerOpen, setManagerOpen] = useState(false)
	// The Name Manager's names (null: being read) and what their references are shown from.
	const [listed, setListed] = useState<readonly NameRow[] | null>(null)
	const [listBase, setListBase] = useState(NO_BASE)
	const [selectedKey, setSelectedKey] = useState<string | null>(null)
	const [formOpen, setFormOpen] = useState(false)
	const [form, setForm] = useState<NameForm | null>(null)
	const [deleting, setDeleting] = useState<NameRow | null>(null)
	const [labelsOpen, setLabelsOpen] = useState(false)
	const [labels, setLabels] = useState<LabelForm | null>(null)
	const [pending, setPending] = useState(false)
	// Counts this view's own edits of the names: one that changes no cell may leave the session's version as it was.
	const [edits, setEdits] = useState(0)
	const version = grid.state.version
	const offered = !text
	const selected = listed?.find(row => row.key === selectedKey)
	const worksheets = grid.sheets.filter(entry => entry.kind === "worksheet")
	const scopeItems = [
		{ value: WORKBOOK, label: t("previewSheetNamesScopeWorkbook") },
		...worksheets.map(entry => ({ value: String(entry.id), label: entry.name }))
	]

	// The manager reads the names again after every change the session reports (an edit here, an undo).
	useEffect(() => {
		if (!managerOpen) return

		let cancelled = false

		model.session.query("names.list", {}).then(
			names => {
				if (!cancelled) setListed(nameRows(names, model.getSnapshot().sheets))
			},
			() => {
				if (!cancelled) setListed([])
			}
		)

		return () => {
			cancelled = true
		}
	}, [model, managerOpen, version, edits])

	function currentBase(): NameBase {
		const { sheet, sheets, selection } = model.getSnapshot()

		return {
			sheet: sheets.find(entry => entry.id === sheet)?.name ?? "",
			row: selection.active.row,
			col: selection.active.col
		}
	}

	function openForm(next: NameForm): void {
		setForm(next)
		setFormOpen(true)
	}

	function openNewForm(): void {
		const base = currentBase()
		const refersTo = `=${selectionReference(base.sheet, model.getSnapshot().selection.ranges)}`

		openForm({ editing: null, name: "", scope: WORKBOOK, refersTo, base })
	}

	function open(request: NameDialogRequest): void {
		if (!offered) return

		if (request === "manager") {
			setListed(null)
			setListBase(currentBase())
			setSelectedKey(null)
			setManagerOpen(true)
		} else if (request === "define") {
			if (canEdit) openNewForm()
		} else if (canEdit) {
			const range = model.getSnapshot().selection.ranges.at(-1)

			if (range === undefined) return

			const rows = range.endRow > range.startRow
			const cols = range.endCol > range.startCol

			setLabels({ top: rows, left: cols && !rows, bottom: false, right: false })
			setLabelsOpen(true)
		}
	}

	const onRequest = useEffectEvent((request: NameDialogRequest) => {
		open(request)
	})

	useEffect(
		() =>
			registerNameDialogs(model, request => {
				onRequest(request)
			}),
		[model]
	)

	async function run(command: SheetCommand): Promise<boolean> {
		setPending(true)

		// A session closed meanwhile answers with a rejection: nothing was done.
		const done = await model
			.intent()
			.then(() => model.command(command))
			.then(
				result => result.ok,
				() => false
			)

		setPending(false)

		if (done) setEdits(count => count + 1)

		return done
	}

	async function submitForm(state: NameForm): Promise<void> {
		const scope = state.scope === WORKBOOK ? null : Number(state.scope)
		const editing = state.editing
		const name = submittedName(state.name, editing)
		const scopeName = model.getSnapshot().sheets.find(entry => entry.id === scope)?.name ?? null
		const done = await run({
			type: "names.define",
			name,
			scope,
			formula: submittedFormula(name, state.refersTo, editing, locale, state.base, scopeName),
			...(editing !== null && { replaces: { name: editing.name, scope: editing.sheet } })
		})

		if (done) setFormOpen(false)
	}

	async function submitLabels(state: LabelForm): Promise<void> {
		const { sheet, selection } = model.getSnapshot()
		const range = selection.ranges.at(-1)

		if (range === undefined) return

		if (await run({ type: "names.fromSelection", sheet, range, ...state })) setLabelsOpen(false)
	}

	const editRow = (row: NameRow): void => {
		openForm({
			editing: row.entry,
			name: row.name,
			scope: row.entry.sheet === null ? WORKBOOK : String(row.entry.sheet),
			refersTo: shownRefersTo(row.entry, locale, listBase),
			base: listBase
		})
	}

	const manager = (
		<Dialog
			open={managerOpen}
			onOpenChange={setManagerOpen}
			onOpenChangeComplete={next => {
				if (!next) setListed(null)
			}}
		>
			<DialogContent className="max-h-[calc(100dvh-2rem)] overflow-y-auto sm:max-w-2xl">
				<DialogHeader>
					<DialogTitle>{t("previewSheetNamesManagerTitle")}</DialogTitle>
					<DialogDescription>{t("previewSheetNamesManagerBody")}</DialogDescription>
				</DialogHeader>
				<div className="flex gap-2">
					<Button
						variant="outline"
						size="sm"
						disabled={!canEdit}
						onClick={openNewForm}
					>
						{t("previewSheetNamesNew")}
					</Button>
					<Button
						variant="outline"
						size="sm"
						disabled={!canEdit || selected === undefined}
						onClick={() => {
							if (selected !== undefined) editRow(selected)
						}}
					>
						{t("previewSheetNamesEdit")}
					</Button>
					<Button
						variant="outline"
						size="sm"
						disabled={!canEdit || selected === undefined}
						onClick={() => {
							if (selected !== undefined) setDeleting(selected)
						}}
					>
						{t("previewSheetNamesDelete")}
					</Button>
				</div>
				<div className="overflow-hidden rounded-md border">
					<div className="grid grid-cols-[minmax(0,1fr)_minmax(0,2fr)_minmax(0,1fr)] gap-2 border-b bg-muted px-3 py-1.5 text-xs font-medium text-muted-foreground">
						<span>{t("previewSheetNamesColumnName")}</span>
						<span>{t("previewSheetNamesColumnRefersTo")}</span>
						<span>{t("previewSheetNamesColumnScope")}</span>
					</div>
					<NameList
						rows={listed}
						selectedKey={selectedKey}
						locale={locale}
						base={listBase}
						canEdit={canEdit}
						onSelect={row => {
							setSelectedKey(row.key)
						}}
						onEdit={editRow}
						onDelete={row => {
							setDeleting(row)
						}}
					/>
				</div>
				<DialogFooter>
					<Button
						variant="outline"
						onClick={() => {
							setManagerOpen(false)
						}}
					>
						{t("previewSheetNamesClose")}
					</Button>
				</DialogFooter>
			</DialogContent>
		</Dialog>
	)

	const nameDialog = (
		<FormDialog
			open={formOpen}
			pending={pending}
			title={t(form?.editing === null ? "previewSheetNamesNewTitle" : "previewSheetNamesEditTitle")}
			submitLabel={t("previewSheetNamesSave")}
			cancelLabel={t("common:cancel")}
			canSubmit={formOpen && form !== null && form.name.trim() !== "" && form.refersTo.trim() !== ""}
			onOpenChange={setFormOpen}
			onSubmit={event => {
				event.preventDefault()

				if (formOpen && form !== null) void submitForm(form)
			}}
		>
			<Field>
				<FieldLabel htmlFor={`${id}-name`}>{t("previewSheetNamesFieldName")}</FieldLabel>
				<Input
					id={`${id}-name`}
					className="leading-5"
					value={form?.name ?? ""}
					autoComplete="off"
					spellCheck={false}
					autoFocus
					onChange={event => {
						const value = event.target.value

						setForm(current => (current === null ? current : { ...current, name: value }))
					}}
				/>
			</Field>
			<Field>
				<FieldLabel htmlFor={`${id}-scope`}>{t("previewSheetNamesFieldScope")}</FieldLabel>
				<Select
					items={scopeItems}
					value={form?.scope ?? WORKBOOK}
					disabled={form?.editing !== null}
					onValueChange={(next: string | null) => {
						if (next !== null) setForm(current => (current === null ? current : { ...current, scope: next }))
					}}
				>
					<SelectTrigger id={`${id}-scope`}>
						<SelectValue />
					</SelectTrigger>
					<SelectContent data-preview-surface>
						<SelectGroup>
							{scopeItems.map(item => (
								<SelectItem
									key={item.value}
									value={item.value}
								>
									{item.label}
								</SelectItem>
							))}
						</SelectGroup>
					</SelectContent>
				</Select>
			</Field>
			<Field>
				<FieldLabel htmlFor={`${id}-refers`}>{t("previewSheetNamesFieldRefersTo")}</FieldLabel>
				<Input
					id={`${id}-refers`}
					className="font-mono leading-5"
					value={form?.refersTo ?? ""}
					autoComplete="off"
					spellCheck={false}
					onChange={event => {
						const value = event.target.value

						setForm(current => (current === null ? current : { ...current, refersTo: value }))
					}}
				/>
			</Field>
		</FormDialog>
	)

	const labelsDialog = (
		<FormDialog
			open={labelsOpen}
			pending={pending}
			title={t("previewSheetNamesFromSelectionTitle")}
			description={t("previewSheetNamesFromSelectionBody")}
			submitLabel={t("previewSheetNamesCreate")}
			cancelLabel={t("common:cancel")}
			canSubmit={labelsOpen && labels !== null && (labels.top || labels.left || labels.bottom || labels.right)}
			onOpenChange={setLabelsOpen}
			onSubmit={event => {
				event.preventDefault()

				if (labelsOpen && labels !== null) void submitLabels(labels)
			}}
		>
			<div className="grid gap-3 sm:grid-cols-2">
				{LABELS.map(item => (
					<Field
						key={item.side}
						orientation="horizontal"
					>
						<Switch
							id={`${id}-${item.side}`}
							checked={labels?.[item.side] ?? false}
							onCheckedChange={checked => {
								setLabels(current => (current === null ? current : { ...current, [item.side]: checked }))
							}}
						/>
						<FieldLabel htmlFor={`${id}-${item.side}`}>{t(item.key)}</FieldLabel>
					</Field>
				))}
			</div>
		</FormDialog>
	)

	const deleteDialog = (
		<ConfirmDialog
			open={deleting !== null}
			pending={pending}
			title={t("previewSheetNamesDeleteTitle")}
			body={t("previewSheetNamesDeleteBody", { name: deleting === null ? "" : shownDefinedName(deleting.entry.name) })}
			confirmLabel={t("previewSheetNamesDelete")}
			cancelLabel={t("common:cancel")}
			destructive
			onOpenChange={next => {
				if (!next) setDeleting(null)
			}}
			onConfirm={() => {
				const row = deleting

				if (row === null) return

				void run({ type: "names.delete", names: [{ name: row.entry.name, scope: row.entry.sheet }] }).then(done => {
					if (done) {
						setDeleting(null)
						setSelectedKey(null)
					}
				})
			}}
		/>
	)

	return {
		id: "names",
		menuItems:
			offered && canEdit ? <ContextMenuItem onClick={openNewForm}>{t("previewSheetNamesDefineMenu")}</ContextMenuItem> : undefined,
		dialogs: (
			<>
				{manager}
				{nameDialog}
				{labelsDialog}
				{deleteDialog}
			</>
		)
	}
}
