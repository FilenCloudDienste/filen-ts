import type { SheetFormControl, SheetFormControlValue, SheetId } from "@filen/office/core/sheet"
import type { SheetGridModel } from "@filen/office/react/sheet"
import { createModelStore } from "@/features/spreadsheet/lib/modelStore"

// Form controls operated faster than the file answers: every press is sent at once, in the order of the user's other
// edits, and the value last asked for is held per control and shown over the file's until it was read back, so the next
// press steps from it. The session runs those it has not come to as one.

interface Press {
	readonly sheet: SheetId
	// As listed when pressed.
	readonly control: SheetFormControl
	readonly value: number
	// The session's version once the file held the value; null until then.
	readonly answered: number | null
}

// In the order they were made, one per control at most.
const store = createModelStore<readonly Press[]>([])

// Choosing an option button clears the others of its group.
const clears = (press: Press, control: SheetFormControl): boolean =>
	press.value === 1 && press.control.kind === "optionButton" && control.kind === "optionButton" && control.group === press.control.group

// `press` decides the value of the control `other` names.
const replaces = (press: Press, other: Press): boolean =>
	other.sheet === press.sheet && (other.control.key === press.control.key || clears(press, other.control))

// Whether the control pressed is still among `controls`: added and deleted ones move the keys, never the stamps.
const listed = (press: Press, controls: readonly SheetFormControl[]): boolean =>
	controls.some(control => control.key === press.control.key && control.stamp === press.control.stamp)

export async function pressControl(model: SheetGridModel, sheet: SheetId, control: SheetFormControl, value: number): Promise<void> {
	const press: Press = { sheet, control, value, answered: null }

	store.set(model, [...store.get(model).filter(other => !replaces(press, other)), press])
	void model.intent()

	const command = { type: "formControl.set", sheet, key: control.key, stamp: control.stamp, value } as const
	const result = await model.command(command, false).catch(() => null)
	const presses = store.get(model)

	// Pressed again meanwhile: that press's answer decides.
	if (!presses.includes(press)) return

	if (result?.ok === true) {
		const answered = result.change.state.version

		store.set(
			model,
			presses.map(other => (other === press ? { ...press, answered } : other))
		)

		return
	}

	store.set(
		model,
		presses.filter(other => other !== press)
	)

	// A control gone meanwhile has nothing to say.
	if (result !== null && listed(press, model.layout(sheet)?.extensions?.formControls?.controls ?? []))
		model.refuse(result.refusal, command)
}

// The values the controls of `sheet` show: those read at `version`, under what was pressed and not read since.
export function useShownValues(
	model: SheetGridModel,
	sheet: SheetId,
	controls: readonly SheetFormControl[],
	read: { readonly version: number; readonly values: readonly SheetFormControlValue[] } | null
): ReadonlyMap<number, SheetFormControlValue> {
	const presses = store.useValue(model)
	const shown = new Map((read?.values ?? []).map(value => [value.key, value]))
	const show = (key: number, value: number): void => {
		const held = shown.get(key)

		if (held !== undefined) shown.set(key, { ...held, value })
	}

	for (const press of presses) {
		if (press.sheet !== sheet || read === null || (press.answered !== null && press.answered <= read.version)) continue
		if (!listed(press, controls)) continue

		for (const control of controls) if (clears(press, control)) show(control.key, 0)

		show(press.control.key, press.value)
	}

	return shown
}
