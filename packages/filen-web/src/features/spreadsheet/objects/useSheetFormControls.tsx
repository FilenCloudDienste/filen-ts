import { useEffect, useEffectEvent, useState, type RefObject } from "react"
import { useTranslation } from "react-i18next"
import { toast } from "sonner"
import type {
	SheetCommand,
	SheetFormControl,
	SheetFormControlFormat,
	SheetFormControlKind,
	SheetFormControlValues
} from "@filen/office/core/sheet"
import type { SheetCellPointer, SheetGridExtension, SheetGridHandle, SheetGridState, SheetKeyBindings } from "@filen/office/react/sheet"
import { SheetFormControls } from "@filen/office/react/sheet/drawings"
import { ContextMenuItem } from "@/components/ui/context-menu"
import type { SheetBodyExtension } from "@/features/spreadsheet/components/sheetExtension"
import type { SheetHandle } from "@/features/spreadsheet/hooks/useSheetSession"
import { FormControlDialog } from "@/features/spreadsheet/objects/formControlDialog"
import { pressControl, useShownValues } from "@/features/spreadsheet/objects/formControlPresses"
import { registerFormControlInsert } from "@/features/spreadsheet/objects/formControlRequests"
import { FORM_CONTROL_KEYS, FORM_CONTROL_NAME_KEYS, opensFormatOnInsert } from "@/features/spreadsheet/objects/formControls.logic"
import { objectsEditable } from "@/features/spreadsheet/objects/objects.logic"
import { selectControl, useControlSelection } from "@/features/spreadsheet/objects/objectSelection"

// Form controls over the grid (check boxes, option buttons, drop-downs, list boxes, spin buttons, scroll bars, buttons,
// group boxes, labels): drawn and operated (a linked cell takes the state), their state read again whenever the
// session changes (a press shows at once); selected by a secondary press or Ctrl/Cmd with a press, then moved, resized,
// formatted (Format Control) and deleted from the grid's menu; inserted at the active cell from the Insert ribbon.
// Buttons run nothing.

export interface SheetFormControlsOptions {
	grid: SheetGridState
	gridRef: RefObject<SheetGridHandle | null>
	handle: SheetHandle
	canEdit: boolean
	// A text file: it holds no controls.
	text: boolean
	// An OpenDocument spreadsheet: controls are not added to it.
	ods: boolean
	// The grid's shortcut keys: undo and redo act on them with a control focused too.
	bindings?: SheetKeyBindings | undefined
	// While the workbook's macros may run: a button carrying a macro was activated.
	onMacroPress?: ((control: SheetFormControl, element: HTMLElement) => void) | undefined
}

interface Shown {
	readonly sheet: number
	readonly version: number
	readonly values: SheetFormControlValues | null
}

export function useSheetFormControls({
	grid,
	gridRef,
	handle,
	canEdit,
	text,
	ods,
	bindings,
	onMacroPress
}: SheetFormControlsOptions): SheetBodyExtension {
	const { t } = useTranslation(["preview", "common"])
	const model = grid.model
	const session = handle.session
	const sheet = grid.sheet
	const version = grid.state.version
	const controls = text ? undefined : grid.layout?.extensions?.formControls
	const [shown, setShown] = useState<Shown | null>(null)
	const selection = useControlSelection(model)
	// The control whose Format Control dialog is open (its key and stamp as listed then).
	const [formatFor, setFormatFor] = useState<{ readonly sheet: number; readonly key: number } | null>(null)
	const editable = canEdit && !text && objectsEditable(grid.layout)
	// Another sheet's selection, or a control gone, selects nothing.
	const selectedControl = selection?.sheet === sheet ? controls?.controls.find(control => control.key === selection.key) : undefined
	const selected = selectedControl?.key ?? null

	// The states the controls show, read again at each version of the session.
	useEffect(() => {
		if (controls === undefined) return undefined

		let cancelled = false

		void session
			.query("formControl.values", { sheet })
			.then(values => {
				if (!cancelled) setShown({ sheet, version, values })
			})
			.catch(() => undefined)

		return () => {
			cancelled = true
		}
	}, [session, sheet, version, controls])

	const values = useShownValues(
		model,
		sheet,
		controls?.controls ?? [],
		shown?.sheet === sheet ? { version: shown.version, values: shown.values?.values ?? [] } : null
	)

	const run = async (command: SheetCommand): Promise<boolean> => {
		void model.intent()

		const result = await model.command(command)

		return result.ok
	}

	const insert = async (kind: SheetFormControlKind): Promise<void> => {
		const { sheet: at, selection: cells } = model.getSnapshot()
		const before = model.layout(at)?.extensions?.formControls?.controls ?? []
		const nameKey = FORM_CONTROL_NAME_KEYS[kind]
		const name = nameKey === undefined ? "" : t(nameKey, { n: before.filter(control => control.kind === kind).length + 1 })
		const inserted = await run({
			type: "formControl.insert",
			sheet: at,
			kind,
			from: { row: cells.active.row, col: cells.active.col, rowOff: 0, colOff: 0 },
			text: name
		})
		const added = inserted ? model.layout(at)?.extensions?.formControls?.controls.at(-1) : undefined

		if (added === undefined) return

		selectControl(model, { sheet: at, key: added.key })

		if (opensFormatOnInsert(kind)) setFormatFor({ sheet: at, key: added.key })
	}

	const onInsertRequest = useEffectEvent((kind: SheetFormControlKind) => {
		if (ods) toast.info(t("previewSheetFormControlOds"))
		else if (editable) void insert(kind)
	})

	useEffect(
		() =>
			registerFormControlInsert(model, kind => {
				onInsertRequest(kind)
			}),
		[model]
	)

	const remove = (control: SheetFormControl): void => {
		void run({ type: "formControl.delete", sheet, key: control.key, stamp: control.stamp }).then(done => {
			if (done) {
				selectControl(model, null)
				gridRef.current?.focus()
			}
		})
	}

	const formatted = formatFor?.sheet !== sheet ? undefined : controls?.controls.find(control => control.key === formatFor.key)

	const applyFormat = async (control: SheetFormControl, format: SheetFormControlFormat, value: number | null): Promise<void> => {
		let current = control

		if (Object.keys(format).length > 0) {
			if (!(await run({ type: "formControl.format", sheet, key: control.key, stamp: control.stamp, format }))) return

			current = model.layout(sheet)?.extensions?.formControls?.controls.find(entry => entry.key === control.key) ?? control
		}

		// A value goes through the control, as a click would: a linked cell takes it.
		if (value !== null) await pressControl(model, sheet, current, value)
	}

	const gridExtension: SheetGridExtension = {
		id: "formControls",
		pointer: (event: SheetCellPointer) => {
			// A press on a cell gives the selection back to the cells.
			if (event.kind === "down" && selected !== null) selectControl(model, null)

			return undefined
		}
	}

	return {
		id: "formControls",
		grid: gridExtension,
		overlay:
			controls === undefined ? undefined : (
				<SheetFormControls
					grid={model}
					handle={gridRef}
					sheet={sheet}
					controls={controls}
					values={values}
					usable={canEdit && !text}
					editable={editable}
					selected={selected}
					{...(bindings === undefined ? {} : { bindings })}
					{...(onMacroPress === undefined ? {} : { onMacroPress })}
					onChange={(control, value) => {
						void pressControl(model, sheet, control, value)
					}}
					onSelect={control => {
						selectControl(model, control === null ? null : { sheet, key: control.key })
					}}
					onMove={(control, anchor) => run({ type: "formControl.move", sheet, key: control.key, stamp: control.stamp, anchor })}
					onDelete={remove}
					onActivate={control => {
						setFormatFor({ sheet, key: control.key })
					}}
					label={control => t(FORM_CONTROL_KEYS[control.kind])}
				/>
			),
		menuItems:
			selectedControl === undefined ? undefined : (
				<>
					<ContextMenuItem
						disabled={!editable}
						onClick={() => {
							setFormatFor({ sheet, key: selectedControl.key })
						}}
					>
						{t("previewSheetFormControlFormat")}
					</ContextMenuItem>
					<ContextMenuItem
						disabled={!editable}
						onClick={() => {
							remove(selectedControl)
						}}
					>
						{t("previewSheetFormControlDelete")}
					</ContextMenuItem>
				</>
			),
		dialogs:
			formatted === undefined ? undefined : (
				<FormControlDialog
					key={formatted.stamp}
					control={formatted}
					value={values.get(formatted.key)?.value ?? 0}
					onClose={() => {
						setFormatFor(null)
					}}
					onApply={(format, value) => {
						setFormatFor(null)
						void applyFormat(formatted, format, value)
					}}
				/>
			)
	}
}
