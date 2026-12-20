import { outlinePath, outlineText, type PdfOutlineItem } from "@filen/office/dom/pdf"

// The outline pane's tree over the flattened outline (loadPdfOutline: reading order, each item's depth): which rows
// show under the collapsed ones, how the arrow keys move, which rows' destinations to resolve (the rows on screen and a
// margin, never the rest), and the section the current page is in.

// Rows past the ones on screen whose destinations are resolved too, each way.
export const OUTLINE_RESOLVE_MARGIN = 20

export function hasChildren(items: readonly PdfOutlineItem[], index: number): boolean {
	const item = items[index]
	const next = items[index + 1]

	return item !== undefined && next !== undefined && next.depth > item.depth
}

// The items shown (their indexes into `items`): every item but the descendants of a collapsed one.
export function visibleRows(items: readonly PdfOutlineItem[], collapsed: ReadonlySet<number>): number[] {
	const rows: number[] = []
	let hiddenBelow = Number.POSITIVE_INFINITY

	items.forEach((item, index) => {
		if (item.depth > hiddenBelow) return

		hiddenBelow = Number.POSITIVE_INFINITY
		rows.push(index)

		if (collapsed.has(index) && hasChildren(items, index)) hiddenBelow = item.depth
	})

	return rows
}

// The item a row's parent is (the nearest earlier item one level up), or null at the top level.
export function parentOf(items: readonly PdfOutlineItem[], index: number): number | null {
	const depth = items[index]?.depth ?? 0

	for (let at = index - 1; at >= 0; at--) {
		if ((items[at]?.depth ?? 0) < depth) return at
	}

	return null
}

// The rows whose destinations want resolving: those from `first` to `last` (positions in `rows`) and the margin, not
// resolved yet.
export function rowsToResolve(
	rows: readonly number[],
	first: number,
	last: number,
	resolved: ReadonlyMap<number, number | null>
): number[] {
	const from = Math.max(0, first - OUTLINE_RESOLVE_MARGIN)
	const to = Math.min(rows.length - 1, last + OUTLINE_RESOLVE_MARGIN)
	const wanted: number[] = []

	for (let at = from; at <= to; at++) {
		const index = rows[at]

		if (index !== undefined && !resolved.has(index)) wanted.push(index)
	}

	return wanted
}

// The section `page` (1-based) is in: of the items resolved, the last in reading order whose page is at or before it.
export function currentSection(resolved: ReadonlyMap<number, number | null>, page: number): number | null {
	let best: number | null = null
	let bestPage = 0

	for (const [index, target] of resolved) {
		if (target === null || target > page) continue

		if (best === null || target > bestPage || (target === bestPage && index > best)) {
			best = index
			bestPage = target
		}
	}

	return best
}

export type OutlineKey = "ArrowDown" | "ArrowUp" | "ArrowLeft" | "ArrowRight" | "Home" | "End"

// Where a tree key moves the focus (an item index), or a collapse/expand of the focused one; null when it does nothing.
export function outlineKeyMove(
	items: readonly PdfOutlineItem[],
	rows: readonly number[],
	collapsed: ReadonlySet<number>,
	focused: number,
	key: OutlineKey
): { readonly kind: "focus"; readonly index: number } | { readonly kind: "collapse" | "expand"; readonly index: number } | null {
	const at = rows.indexOf(focused)

	switch (key) {
		case "ArrowDown": {
			const next = rows[at + 1]

			return next === undefined ? null : { kind: "focus", index: next }
		}
		case "ArrowUp": {
			const previous = at > 0 ? rows[at - 1] : undefined

			return previous === undefined ? null : { kind: "focus", index: previous }
		}
		case "Home": {
			const first = rows[0]

			return first === undefined || first === focused ? null : { kind: "focus", index: first }
		}
		case "End": {
			const last = rows.at(-1)

			return last === undefined || last === focused ? null : { kind: "focus", index: last }
		}
		case "ArrowRight":
			if (!hasChildren(items, focused)) return null

			return collapsed.has(focused) ? { kind: "expand", index: focused } : { kind: "focus", index: focused + 1 }
		case "ArrowLeft": {
			if (hasChildren(items, focused) && !collapsed.has(focused)) return { kind: "collapse", index: focused }

			const parent = parentOf(items, focused)

			return parent === null ? null : { kind: "focus", index: parent }
		}
	}
}

// Each item's place among its siblings (the items under the same parent): aria-posinset (1-based) and aria-setsize, which
// a virtualized tree has to state as only some rows are in the DOM.
export function outlinePositions(items: readonly PdfOutlineItem[]): { readonly posInSet: number; readonly setSize: number }[] {
	// Each parent's sibling count so far; an item's position is the count once it is added, so one pass is linear.
	const sizes = new Map<number, number>()
	const groupOf: number[] = []
	const posInSet: number[] = []
	const parents: number[] = []

	items.forEach((item, index) => {
		parents.length = item.depth
		const parent = item.depth > 0 ? (parents[item.depth - 1] ?? -1) : -1
		const size = (sizes.get(parent) ?? 0) + 1

		sizes.set(parent, size)
		groupOf.push(parent)
		posInSet.push(size)
		parents[item.depth] = index
	})

	return items.map((_, index) => ({ posInSet: posInSet[index] ?? 1, setSize: sizes.get(groupOf[index] ?? -1) ?? 1 }))
}

// What the Outline key does: toggle the viewer's pane, show the editor's rail on its Outline tab, or nothing where
// that would not show (the pane is hidden below sm, the rail below md) and must not be saved as open either.
export function outlineKeyTarget({
	hasOutline,
	editing,
	paneShows,
	railShows
}: {
	readonly hasOutline: boolean
	readonly editing: boolean
	readonly paneShows: boolean
	readonly railShows: boolean
}): "pane" | "rail" | "none" {
	if (!hasOutline) return "none"
	if (editing) return railShows ? "rail" : "none"

	return paneShows ? "pane" : "none"
}

// --- Editing (the editor's outline tab) ---

// An index past any item's: the end of a list of items.
export const OUTLINE_END = Number.MAX_SAFE_INTEGER

// The item before `index` under the same parent, or null.
export function previousSibling(items: readonly PdfOutlineItem[], index: number): number | null {
	const depth = items[index]?.depth ?? 0

	for (let at = index - 1; at >= 0; at--) {
		const item = items[at]

		if (item === undefined || item.depth < depth) return null
		if (item.depth === depth) return at
	}

	return null
}

// The item after `index` under the same parent, or null.
export function nextSibling(items: readonly PdfOutlineItem[], index: number): number | null {
	const depth = items[index]?.depth ?? 0

	for (let at = index + 1; at < items.length; at++) {
		const item = items[at]

		if (item === undefined || item.depth < depth) return null
		if (item.depth === depth) return at
	}

	return null
}

export type OutlineDirection = "up" | "down" | "in" | "out"

// The outline.move arguments that move item `index` one step (above the item before it, below the one after it,
// under the one before it as its last, or out after its parent); null where it cannot go. Places are the items' own
// indexes (hidden items counted), the move's index counted without the item moved.
export function outlineMove(
	items: readonly PdfOutlineItem[],
	index: number,
	direction: OutlineDirection
): { readonly path: number[]; readonly was: string; readonly parent: number[]; readonly index: number } | null {
	const item = items[index]

	if (item === undefined) return null

	const path = outlinePath(items, index)
	const parent = path.slice(0, -1)
	const move = (to: number[], at: number) => ({ path, was: item.title, parent: to, index: at })

	switch (direction) {
		case "up": {
			const previous = items[previousSibling(items, index) ?? -1]

			return previous === undefined ? null : move(parent, previous.index)
		}
		case "down": {
			const next = items[nextSibling(items, index) ?? -1]

			return next === undefined ? null : move(parent, next.index)
		}
		case "in": {
			const previous = previousSibling(items, index)

			return previous === null ? null : move(outlinePath(items, previous), OUTLINE_END)
		}
		case "out": {
			const up = parentOf(items, index)
			const above = up === null ? undefined : items[up]

			return above === undefined ? null : move(parent.slice(0, -1), above.index + 1)
		}
	}
}

// Where a new bookmark goes: after the focused item, under its parent; at the end without one.
export function outlineAddPlace(
	items: readonly PdfOutlineItem[],
	focused: number | null
): { readonly parent: number[]; readonly index: number } {
	const item = focused === null ? undefined : items[focused]

	if (focused === null || item === undefined) return { parent: [], index: OUTLINE_END }

	return { parent: outlinePath(items, focused).slice(0, -1), index: item.index + 1 }
}

// --- Keeping the tree's state across an edit ---

// An edit the pane sent, to carry the focus and the collapsed items over to the outline it makes. Addresses are those
// read before the edit, as the command took them; `title` is the item moved or added, to tell that the outline read
// next is the edit's (an edit refused leaves the outline as it was).
export type OutlineEdit =
	| {
			readonly kind: "move"
			readonly path: readonly number[]
			readonly title: string
			readonly parent: readonly number[]
			readonly index: number
	  }
	| { readonly kind: "add"; readonly title: string; readonly parent: readonly number[]; readonly index: number }
	| { readonly kind: "delete"; readonly path: readonly number[] }

function startsWith(path: readonly number[], prefix: readonly number[]): boolean {
	return path.length >= prefix.length && prefix.every((step, at) => path[at] === step)
}

// `path` with the item at `removed` gone (its later siblings one place up); null for the item or one under it.
function withoutItem(path: readonly number[], removed: readonly number[]): number[] | null {
	if (startsWith(path, removed)) return null

	const level = removed.length - 1
	const step = path[level]
	const at = removed[level]
	const out = [...path]

	if (step !== undefined && at !== undefined && startsWith(path, removed.slice(0, level)) && step > at) out[level] = step - 1

	return out
}

// `path` with an item put among the items of `parent` before its item `index` (its later siblings one place down).
function withItem(path: readonly number[], parent: readonly number[], index: number): number[] {
	const step = path[parent.length]
	const out = [...path]

	if (index !== OUTLINE_END && step !== undefined && startsWith(path, parent) && step >= index) out[parent.length] = step + 1

	return out
}

// Where the item at `path` (an address before `edit`) is after it: null for one deleted. A step of OUTLINE_END is the
// last of its parent's items (an item moved or added to the end).
export function outlineEditedPath(path: readonly number[], edit: OutlineEdit): readonly number[] | null {
	switch (edit.kind) {
		case "delete":
			return withoutItem(path, edit.path)
		case "add":
			return withItem(path, edit.parent, edit.index)
		case "move": {
			const parent = withoutItem(edit.parent, edit.path) ?? edit.parent

			if (startsWith(path, edit.path)) return [...parent, edit.index, ...path.slice(edit.path.length)]

			const rest = withoutItem(path, edit.path)

			return rest === null ? null : withItem(rest, parent, edit.index)
		}
	}
}

// The addresses (outlinePath) of the items `wanted` names, in one pass.
export function outlinePaths(items: readonly PdfOutlineItem[], wanted: ReadonlySet<number>): Map<number, number[]> {
	const paths = new Map<number, number[]>()
	const stack: number[] = []

	if (wanted.size === 0) return paths

	items.forEach((item, index) => {
		stack.length = item.depth
		stack.push(item.index)

		if (wanted.has(index)) paths.set(index, [...stack])
	})

	return paths
}

// The items (indexes into `items`) at `paths`, null where none is; in one pass.
export function outlineFind(items: readonly PdfOutlineItem[], paths: readonly (readonly number[])[]): (number | null)[] {
	if (paths.length === 0) return []

	const byPath = new Map<string, number>()
	// Each parent's last item read: OUTLINE_END's step.
	const lastOf = new Map<string, number>()
	const stack: number[] = []

	items.forEach((item, index) => {
		stack.length = item.depth

		const parentKey = stack.join(",")

		stack.push(item.index)
		byPath.set(stack.join(","), index)
		lastOf.set(parentKey, item.index)
	})

	return paths.map(path => {
		const steps: number[] = []

		for (const step of path) {
			const resolved = step === OUTLINE_END ? lastOf.get(steps.join(",")) : step

			if (resolved === undefined) return null

			steps.push(resolved)
		}

		return byPath.get(steps.join(",")) ?? null
	})
}

// Whether `after` is the outline a delete of the item at `path` in `before` makes: the item and its descendants gone
// and the item after them in its place. A delete refused leaves the outline as it was, and the next outline read (a
// rename, an undo) is not its.
function deleteApplied(before: readonly PdfOutlineItem[], after: readonly PdfOutlineItem[], path: readonly number[]): boolean {
	const at = outlineFind(before, [path])[0] ?? null
	const item = at === null ? undefined : before[at]

	if (at === null || item === undefined) return false

	let end = at + 1

	while ((before[end]?.depth ?? -1) > item.depth) end++

	return after.length === before.length - (end - at) && after[at]?.title === before[end]?.title
}

// The focused and the collapsed items of `before` carried over to `after`: each item followed to where the edit put
// it (by its address where the outline changed otherwise), the item moved or added focused and shown (the collapsed
// items it went under expanded), a focus whose item is gone kept at its row or the nearest shown one above.
export function carryOutlineState(
	before: readonly PdfOutlineItem[],
	after: readonly PdfOutlineItem[],
	focused: number,
	collapsed: ReadonlySet<number>,
	sent: OutlineEdit | null
): { readonly focused: number; readonly collapsed: ReadonlySet<number> } {
	const old = outlinePaths(before, new Set([focused, ...collapsed]))
	const keepRow = Math.max(0, Math.min(focused, after.length - 1))
	const edited = (path: readonly number[], edit: OutlineEdit | null): readonly number[] | null =>
		edit === null ? path : outlineEditedPath(path, edit)
	const target = (edit: OutlineEdit | null): readonly number[] | null => {
		if (edit?.kind === "add") return [...edit.parent, edit.index]

		const path = old.get(focused)

		return path === undefined ? null : edited(path, edit)
	}
	const find = (edit: OutlineEdit | null): number | null => {
		const path = target(edit)

		return path === null ? null : (outlineFind(after, [path])[0] ?? null)
	}
	const sentAt = sent === null ? null : find(sent)
	// Not the edit's outline (the item moved or added is not where the edit put it, the item deleted is still there):
	// the items keep their addresses.
	const applied =
		sent === null
			? false
			: sent.kind === "delete"
				? deleteApplied(before, after, sent.path)
				: sentAt !== null &&
					after.length === before.length + (sent.kind === "add" ? 1 : 0) &&
					after[sentAt]?.title === outlineText(sent.title)
	const edit = applied ? sent : null
	const next = applied ? sentAt : find(null)

	const folded = [...collapsed].flatMap(index => {
		const path = old.get(index)
		const moved = path === undefined ? null : edited(path, edit)

		return moved === null ? [] : [moved]
	})
	const kept = new Set<number>()

	for (const index of folded.length === 0 ? [] : outlineFind(after, folded)) {
		if (index !== null) kept.add(index)
	}

	if (next !== null) {
		// The item followed stays on screen: none of its ancestors is left collapsed.
		for (let up = parentOf(after, next); up !== null; up = parentOf(after, up)) kept.delete(up)

		return { focused: next, collapsed: kept }
	}

	// The item focused is gone: the row it was at, or the nearest row above it that shows.
	let row = keepRow

	for (let up = parentOf(after, row); up !== null; up = parentOf(after, up)) {
		if (kept.has(up)) row = up
	}

	return { focused: row, collapsed: kept }
}
