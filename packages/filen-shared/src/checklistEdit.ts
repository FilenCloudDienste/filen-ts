import { blankChecklistItem, type Checklist, type ChecklistItem } from "./checklistParser"

// Pure checklist row mutation transforms for a custom checklist editor. They compute the next list
// (and which row to focus) without touching any UI state, so a caller applies the result, moves
// focus, and serializes/syncs as needed. Keeping them pure makes the edit behaviour unit-testable
// without rendering anything.

// Set a row's checked state and/or content, returning a new list (never mutating the input).
export function patchChecklistItem(rows: Checklist, itemId: string, patch: Partial<Pick<ChecklistItem, "checked" | "content">>): Checklist {
	return rows.map(i =>
		i.id === itemId
			? {
					...i,
					...patch
				}
			: i
	)
}

export interface ChecklistEditResult {
	// Whether the list content actually changed. When false the caller must NOT serialize/enqueue (no
	// edit happened) and only needs to move focus.
	changed: boolean
	// The next list when `changed` is true; the unchanged input list otherwise.
	next: Checklist
	// The id of the row to focus after applying, or null when focus should not move.
	focusId: string | null
}

// Backspace on an empty row:
//   - a single remaining item resets to one fresh empty row (`newId`), with no focus move
//   - the first row (index 0) and unknown ids are no-ops
//   - any other row is removed and focus moves to the previous row
export function removeChecklistItem(rows: Checklist, itemId: string, newId: string): ChecklistEditResult {
	if (rows.length === 1) {
		return {
			changed: true,
			next: [blankChecklistItem(newId)],
			focusId: null
		}
	}

	const index = rows.findIndex(i => i.id === itemId)

	if (index === -1 || index === 0) {
		return {
			changed: false,
			next: rows,
			focusId: null
		}
	}

	const prevItem = rows[index - 1]

	return {
		changed: true,
		next: rows.filter(i => i.id !== itemId),
		focusId: prevItem ? prevItem.id : null
	}
}

// The row to focus after removeChecklistItem took a row out: its `focusId` (the previous row), unless
// "hide completed" hides that one. Then the nearest visible row before the removed one, else after it,
// else null (nothing left visible). `removedIndex` is the row's index before the removal.
export function backspaceFocusTarget(next: Checklist, removedIndex: number, focusId: string, hideCompleted: boolean): string | null {
	if (!hideCompleted) {
		return focusId
	}

	for (let i = removedIndex - 1; i >= 0; i--) {
		const row = next[i]

		if (row !== undefined && !row.checked) {
			return row.id
		}
	}

	return next.slice(removedIndex).find(row => !row.checked)?.id ?? null
}

// Enter on a non-empty row:
//   - if the next row already exists and is empty, reuse it (focus it) instead of inserting another
//   - otherwise insert a fresh empty row (`newId`) right after `afterId` and focus it
export function addChecklistLine(rows: Checklist, afterId: string, newId: string): ChecklistEditResult {
	const afterIndex = rows.findIndex(i => i.id === afterId)
	const nextIndex = afterIndex + 1
	const nextItem = afterIndex >= 0 ? rows[nextIndex] : undefined

	if (nextItem?.content.trim().length === 0) {
		return {
			changed: false,
			next: rows,
			focusId: nextItem.id
		}
	}

	const newList = [...rows]

	newList.splice(nextIndex, 0, blankChecklistItem(newId))

	return {
		changed: true,
		next: newList,
		focusId: newId
	}
}
