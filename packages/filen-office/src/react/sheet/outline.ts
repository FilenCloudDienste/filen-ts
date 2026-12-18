import { entryCount } from "../../core/sheet/axisRuns"
import { OUTLINE_MAX_LEVEL, groupsFrom, outlineDepth, outlineGroups, summaryOf, type OutlineGroup } from "../../core/sheet/outlineGroups"
import { AxisFlag, type SheetAxis, type SheetAxisLayout, type SheetOutlineEdit } from "../../core/sheet/protocol"
import { shownIndex, type GridAxis } from "./axis"

// The outline bar beside the row headers and above the column headers, as Excel draws it: a strip per level with a
// bracket along each group's detail and a + or − button on its summary row (column), and the level buttons 1 to the
// deepest level + 1 in the corner. Built once per layout from its entries.

export interface AxisOutline {
	// The deepest level (0: no groups, no strip).
	readonly depth: number
	// By level: [k] holds the groups of level k + 1, ascending.
	readonly groups: readonly (readonly OutlineGroup[])[]
	// Summaries after their groups (below, right), else before them.
	readonly after: boolean
}

// A level's strip.
export const OUTLINE_STEP = 16
// A button's side.
export const OUTLINE_BUTTON = 11

// No groups (a printed page draws no outline bar).
export const NO_OUTLINE: AxisOutline = { depth: 0, groups: [], after: true }
const NONE_BEFORE: AxisOutline = { depth: 0, groups: [], after: false }
const cache = new WeakMap<SheetAxisLayout, AxisOutline>()

export function axisOutline(layout: SheetAxisLayout, after: boolean): AxisOutline {
	const cached = cache.get(layout)

	if (cached !== undefined && cached.after === after) return cached

	let grouped = false

	for (const flags of layout.flags)
		if ((flags & AxisFlag.OUTLINE_MASK) !== 0) {
			grouped = true

			break
		}

	const groups = grouped
		? outlineGroups({
				length: layout.indices.length,
				first: k => layout.indices[k] ?? 0,
				last: k => (layout.indices[k] ?? 0) + entryCount(layout, k) - 1,
				level: k => ((layout.flags[k] ?? 0) & AxisFlag.OUTLINE_MASK) >> AxisFlag.OUTLINE_SHIFT
			})
		: []
	const depth = outlineDepth(groups)
	const outline = depth === 0 ? (after ? NO_OUTLINE : NONE_BEFORE) : { depth, groups, after }

	cache.set(layout, outline)

	return outline
}

// The strip's thickness: one step a level button.
export function outlineGutter(outline: AxisOutline): number {
	return outline.depth === 0 ? 0 : (Math.min(outline.depth, OUTLINE_MAX_LEVEL) + 1) * OUTLINE_STEP
}

// A group shows collapsed when none of its detail is shown.
export function groupCollapsed(axis: GridAxis, group: OutlineGroup): boolean {
	const shown = shownIndex(axis, group.start, 1)

	return shown < 0 || shown > group.end
}

// The middle of level `level`'s strip.
export function levelCenter(level: number): number {
	return (level - 1) * OUTLINE_STEP + OUTLINE_STEP / 2
}

// The groups of each level whose detail or summary lies in first..last, deepest last.
export function* groupsIn(outline: AxisOutline, first: number, last: number): Generator<OutlineGroup> {
	for (let level = 1; level <= outline.depth; level++) {
		const groups = outline.groups[level - 1] ?? []

		for (let k = groupsFrom(groups, first - 1); k < groups.length; k++) {
			const group = groups[k] as OutlineGroup

			if (group.start > last + 1) break

			yield group
		}
	}
}

// The group whose button sits on `index` in level `level`'s strip.
export function buttonGroup(outline: AxisOutline, level: number, index: number): OutlineGroup | undefined {
	const groups = outline.groups[level - 1] ?? []
	const near = groupsFrom(groups, index - 1)

	for (let k = Math.max(0, near - 1); k <= near + 1 && k < groups.length; k++) {
		const group = groups[k] as OutlineGroup

		if (summaryOf(group, outline.after) === index) return group
	}

	return undefined
}

// What a press on a group's button or bracket does: collapse it, or expand it when collapsed.
export function toggleEdit(axis: GridAxis, group: OutlineGroup): SheetOutlineEdit {
	return { op: groupCollapsed(axis, group) ? "expand" : "collapse", at: group.start, level: group.level }
}

export interface OutlineHit {
	readonly axis: SheetAxis
	readonly edit: SheetOutlineEdit
}
