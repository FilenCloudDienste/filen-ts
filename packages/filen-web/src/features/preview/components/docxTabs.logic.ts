import {
	MAX_TAB_POSITION,
	MAX_TAB_STOPS,
	parseDocxEditorCommand,
	type DocxEditorCommand,
	type DocxTabAlignment,
	type DocxTabLeader,
	type DocxTabStop,
	type DocxValuesSnapshot
} from "@filen/office/core/docx/edit"
import { single, toTwips, type DocxLengthUnit } from "@/features/preview/components/docxEditor.logic"

// The Tabs dialog (Word's Format ▸ Tabs, Writer's Paragraph ▸ Tabs): the selected paragraphs' stops, a position
// typed with an alignment and a leader, Set, Clear (the typed position) and Clear All. One paragraph.tabs command
// applies what changed against the stops the dialog opened with.

export interface DocxTabsForm {
	// The stops shown, by position (twips).
	readonly stops: readonly DocxTabStop[]
	// Positions cleared since the dialog opened (stops the paragraphs had there go).
	readonly cleared: readonly number[]
	// Clear All was chosen: every stop the paragraphs had goes.
	readonly clearAll: boolean
	// The position as typed, in the dialog's unit.
	readonly position: string
	// The stop picked in the list: its exact position (twips) stands for the text shown while that is unchanged,
	// as the text is rounded to the unit's hundredths.
	readonly picked: { readonly text: string; readonly position: number } | undefined
	readonly alignment: DocxTabAlignment
	readonly leader: DocxTabLeader
}

// Opened on the paragraphs' stops (none where they differ: then only what is set or cleared changes).
export function tabsForm(values: DocxValuesSnapshot): DocxTabsForm {
	return {
		stops: single(values.tabs) ?? [],
		cleared: [],
		clearAll: false,
		position: "",
		picked: undefined,
		alignment: "left",
		leader: "none"
	}
}

// The typed position in twips (the picked stop's while its text is unchanged), undefined when it is no position
// Word takes.
export function typedTabPosition(form: DocxTabsForm, unit: DocxLengthUnit): number | undefined {
	if (form.picked !== undefined && form.picked.text === form.position) return form.picked.position

	const twips = toTwips(form.position, unit)

	return Number.isNaN(twips) || Math.abs(twips) > MAX_TAB_POSITION ? undefined : twips
}

// Set: a stop at the typed position with the chosen alignment and leader (the one there replaced); null when the
// position is no valid one or the paragraphs would hold more stops than Word keeps.
export function setTab(form: DocxTabsForm, unit: DocxLengthUnit): DocxTabsForm | null {
	const position = typedTabPosition(form, unit)

	if (position === undefined) return null

	const stops = form.stops.filter(stop => stop.position !== position)

	if (stops.length >= MAX_TAB_STOPS) return null

	stops.push({ position, alignment: form.alignment, leader: form.leader })
	stops.sort((a, b) => a.position - b.position)

	return { ...form, stops, cleared: form.cleared.filter(at => at !== position) }
}

// Clear: the stop at the typed position goes (also one the paragraphs have where the dialog shows none: their
// stops differ); null for no valid position.
export function clearTab(form: DocxTabsForm, unit: DocxLengthUnit): DocxTabsForm | null {
	const position = typedTabPosition(form, unit)

	if (position === undefined) return null

	return {
		...form,
		stops: form.stops.filter(stop => stop.position !== position),
		cleared: form.cleared.includes(position) ? form.cleared : [...form.cleared, position],
		position: "",
		picked: undefined
	}
}

export function clearAllTabs(form: DocxTabsForm): DocxTabsForm {
	return { ...form, stops: [], cleared: [], clearAll: true, position: "", picked: undefined }
}

// A stop chosen in the list fills the fields with it (`text`: its position as shown).
export function pickTab(form: DocxTabsForm, stop: DocxTabStop, text: string): DocxTabsForm {
	return { ...form, position: text, picked: { text, position: stop.position }, alignment: stop.alignment, leader: stop.leader }
}

function sameStop(a: DocxTabStop, b: DocxTabStop): boolean {
	return a.position === b.position && a.alignment === b.alignment && a.leader === b.leader
}

// What OK applies: the stops set since the dialog opened (all shown after Clear All), the positions cleared, and a
// position typed but not set yet (OK sets it, as Word's does); null when nothing changes, or when what is typed is
// not valid.
export function tabsCommand(initial: readonly DocxTabStop[], form: DocxTabsForm, unit: DocxLengthUnit): DocxEditorCommand | null {
	let final = form

	if (form.position.trim() !== "") {
		const typed = setTab(form, unit)

		if (typed === null) return null

		final = typed
	}

	const set = final.clearAll ? final.stops : final.stops.filter(stop => !initial.some(before => sameStop(before, stop)))
	const clear = final.clearAll ? [] : final.cleared.filter(position => !final.stops.some(stop => stop.position === position))

	if (set.length === 0 && clear.length === 0 && !final.clearAll) return null

	return (
		parseDocxEditorCommand({
			type: "paragraph.tabs",
			...(set.length === 0 ? {} : { set }),
			...(clear.length === 0 ? {} : { clear }),
			...(final.clearAll ? { clearAll: true } : {})
		}) ?? null
	)
}
