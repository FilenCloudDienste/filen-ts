import type { ArchiveFormat } from "@filen/sdk-rs"
import { listsFromIndex } from "@/features/archive/lib/archiveGate.logic"
import type { ErrorDTO } from "@/lib/sdk/errors"
import { ENTRY_FLAG, ENTRY_KIND, type SkipReason } from "@/lib/sdk/archiveListing"
import type { PreviewKey } from "@/lib/i18n"
import { isMacPlatform, matchesCombo, type ChordEvent } from "@filen/shared/keymap"
import { ARCHIVE_ACTIONS, type ArchiveAction } from "@/features/archive/lib/keymap"
import { PREVIEW_ACTIONS } from "@/features/preview/lib/keymap"
import { DRIVE_ACTIONS } from "@/features/drive/lib/keymap"
import { bindingOf } from "@/lib/keymap/bindingOf"
import type { ActionDef } from "@/lib/keymap/registry"
import type { ArchiveSource } from "@/features/archive/lib/archiveSource"
import type { ExtractTarget } from "@/features/archive/lib/extractSelection"
import type { RowMenu } from "@/features/archive/lib/entryMenu"
import { listboxKeyTarget } from "@/features/drive/lib/listbox"
import type { EntryStore } from "@/features/archive/lib/entryStore"
import type { ListingPhase, ListingSnapshot, ListSummary } from "@/features/archive/lib/listingSession"
import {
	EMPTY_SELECTION,
	isSelectable,
	ownEntries,
	rowCheck,
	selectAll,
	selectedEntries,
	selectionTotals,
	setMany,
	toggle,
	type RowCheck,
	type Selection,
	type SelectionTotals
} from "@/features/archive/lib/selection"
import { childRows, dirOfRef, dirRef, isDirRef, type ChildSort, type RowRef, type RowView } from "@/features/archive/lib/sortedChildren"

// The archive browser's pure parts: its key table, the rows it shows and the labels it picks. Helpers
// taking a ListingSnapshot read its store through it on purpose: the store is mutated in place, so the
// snapshot (a new object per notification) is what tells the React Compiler their answer changed.

export const ARCHIVE_ROW_HEIGHT = 36
export const ARCHIVE_LIST_OVERSCAN = 10
// A quick name lookup or zip index read shows no spinner at all.
export const ARCHIVE_SPINNER_DELAY_MS = 300
export const ARCHIVE_PROGRESS_DELAY_MS = 400
export const ARCHIVE_SEARCH_DEBOUNCE_MS = 150
// Breadcrumb levels shown below the root; any above them fold into "…".
export const ARCHIVE_VISIBLE_CRUMBS = 3

const IS_MAC = isMacPlatform()

export type CursorMove = "up" | "down" | "home" | "end" | "pageUp" | "pageDown"

export type BrowserKeyAction =
	| { type: "move"; move: CursorMove; extend: boolean }
	// A directory opens, a file toggles.
	| { type: "open" }
	| { type: "parent" }
	// Out of an archive held in another, into the one holding it.
	| { type: "leave" }
	| { type: "toggle" }
	| { type: "selectAll" }
	| { type: "clear" }
	| { type: "focusSearch" }
	// The cursor's file.
	| { type: "download" }
	// The cursor row's context menu.
	| { type: "openMenu" }
	| { type: "extractSelected" }
	| { type: "extractAll" }

// What the list hands the browser: it opens the cursor row's context menu itself.
export type BrowserListKeyAction = Exclude<BrowserKeyAction, { type: "openMenu" }>

export type KeyInput = ChordEvent

// The registered keys in the order they are tried, with what each does: the browser's own (lib/keymap.ts), and the
// app's find and select all, which act on the archive here.
const KEY_IDS: readonly (readonly [id: ArchiveAction | "editor.find" | "drive.selectAll", action: BrowserKeyAction])[] = [
	["archive.open", { type: "open" }],
	["archive.parent", { type: "parent" }],
	["archive.toggle", { type: "toggle" }],
	["archive.clearSelection", { type: "clear" }],
	["archive.search", { type: "focusSearch" }],
	["editor.find", { type: "focusSearch" }],
	["drive.selectAll", { type: "selectAll" }],
	["archive.download", { type: "download" }],
	["archive.openMenu", { type: "openMenu" }],
	["archive.extractSelected", { type: "extractSelected" }],
	["archive.extractAll", { type: "extractAll" }]
]

const DEFS: ReadonlyMap<string, ActionDef> = new Map([...ARCHIVE_ACTIONS, ...PREVIEW_ACTIONS, ...DRIVE_ACTIONS].map(def => [def.id, def]))

const KEY_ACTIONS: readonly (readonly [def: ActionDef, action: BrowserKeyAction])[] = KEY_IDS.flatMap(([id, action]) => {
	const def = DEFS.get(id)

	return def === undefined ? [] : [[def, action] as const]
})

const MOVES: Readonly<Record<string, CursorMove>> = {
	ArrowUp: "up",
	ArrowDown: "down",
	Home: "home",
	End: "end",
	PageUp: "pageUp",
	PageDown: "pageDown"
}

// Where an extract lands without asking: next to an own archive, in a new directory of `folderName` (null for a single
// compressed file, which lands beside it). Null for an archive the user does not own, where they pick a destination.
export function defaultExtractTarget(source: Pick<ArchiveSource, "ownParent">, folderName: string | null): ExtractTarget | null {
	if (source.ownParent === undefined) {
		return null
	}

	return folderName === null ? { type: "beside" } : { type: "besideNewFolder" }
}

// What a key pressed on the list does under `combos` (the combos in effect by id, useBindings); null leaves it to the
// overlay. Escape without a selection is never taken (it closes the overlay), but in an archive held in another
// (`leaves`), where it goes back out to the one holding it. The registered keys match as every
// shortcut does (@filen/shared/keymap); the cursor's moves are the list's own, unmodified but for Shift, which extends
// the selection. ArrowLeft/ArrowRight are not among them: they page the overlay.
export function browserKeyAction(
	event: KeyInput,
	hasSelection: boolean,
	combos: Readonly<Record<string, string>>,
	mac = IS_MAC,
	leaves = false
): BrowserKeyAction | null {
	for (const [def, action] of KEY_ACTIONS) {
		if ((action.type !== "clear" || hasSelection) && matchesCombo(event, bindingOf(combos, def, mac), mac)) {
			return action
		}
	}

	if (leaves && event.key === "Escape" && !event.shiftKey && !event.ctrlKey && !event.metaKey && !event.altKey) {
		return { type: "leave" }
	}

	const move = MOVES[event.key]

	return move === undefined || event.ctrlKey || event.metaKey || event.altKey ? null : { type: "move", move, extend: event.shiftKey }
}

const LIST_KEYS = { up: "ArrowUp", down: "ArrowDown", home: "Home", end: "End" } as const satisfies Record<
	Exclude<CursorMove, "pageUp" | "pageDown">,
	string
>

// Where a move puts the cursor, clamped; null for an empty list. Without a cursor yet (-1), any move but End
// lands on the first row, so the first key press shows where the cursor starts.
export function cursorTarget(move: CursorMove, cursor: number, count: number, pageSize: number): number | null {
	if (count === 0) {
		return null
	}

	if (cursor < 0) {
		return move === "end" ? count - 1 : 0
	}

	const page = Math.max(pageSize, 1)
	const target =
		move === "pageUp"
			? cursor - page
			: move === "pageDown"
				? cursor + page
				: (listboxKeyTarget(LIST_KEYS[move], cursor, count, 1, false) ?? cursor)

	return Math.min(Math.max(target, 0), count - 1)
}

// The rows of a directory, its directories first.
export function directoryRows(snapshot: ListingSnapshot, dir: number, sort: ChildSort): RowView {
	return childRows(snapshot.store, dir, sort)
}

// The directory at `path`, the root while it hasn't arrived (or a new listing lacks it).
export function dirOfPath(snapshot: ListingSnapshot, path: string): number {
	return Math.max(snapshot.store.findDir(path), 0)
}

// Whether the directory holds anything an extract would create.
export function dirSelectable(snapshot: ListingSnapshot, dir: number): boolean {
	return snapshot.store.aggEntries(dir) > 0
}

export function refsView(refs: Int32Array): RowView {
	return { count: refs.length, at: i => refs[i] ?? 0 }
}

// Where `ref` sits now: at `hint` while nothing moved it, else found again (a listing merged rows in
// above it); null once it is gone.
export function findRow(rows: RowView, ref: RowRef, hint: number): number | null {
	if (hint >= 0 && hint < rows.count && rows.at(hint) === ref) {
		return hint
	}

	for (let i = 0; i < rows.count; i++) {
		if (rows.at(i) === ref) {
			return i
		}
	}

	return null
}

// A row the cursor (or a range's anchor) sits on, by identity: a listing still streaming merges rows in
// above it. `index` is where it was last seen.
export interface RowPosition {
	ref: RowRef
	index: number
}

// The cursor's index now; -1 before the user placed one (nothing shows as current on open) and in an empty
// list.
export function positionIndex(rows: RowView, position: RowPosition | null): number {
	if (rows.count === 0 || position === null) {
		return -1
	}

	return findRow(rows, position.ref, position.index) ?? Math.min(Math.max(position.index, 0), rows.count - 1)
}

// Rows `from` to `to` inclusive, either way round.
export function rowRange(rows: RowView, from: number, to: number): RowRef[] {
	const start = Math.max(Math.min(from, to), 0)
	const end = Math.min(Math.max(from, to), rows.count - 1)
	const refs: RowRef[] = []

	for (let i = start; i <= end; i++) {
		refs.push(rows.at(i))
	}

	return refs
}

// Rows `from` to `to`, and only those, selected. `dir` is the directory the rows list (null for search
// matches): covering all of it, the selection is the one rule for the directory.
export function rangeSelection(store: EntryStore, rows: RowView, dir: number | null, from: number, to: number): Selection {
	if (dir !== null && Math.min(from, to) === 0 && Math.max(from, to) === rows.count - 1) {
		return selectAll(store, dir)
	}

	return setMany(store, EMPTY_SELECTION, rowRange(rows, from, to), true)
}

// What a marquee covering rows `indices` (ascending and contiguous: the list is one column) selects: that
// range alone, or added to `preset`, the selection the drag started from.
export function marqueeSelection(
	store: EntryStore,
	rows: RowView,
	dir: number | null,
	indices: readonly number[],
	preset: Selection | null
): Selection {
	const first = indices[0]
	const last = indices.at(-1)

	if (first === undefined || last === undefined) {
		return preset ?? EMPTY_SELECTION
	}

	return preset === null ? rangeSelection(store, rows, dir, first, last) : setMany(store, preset, rowRange(rows, first, last), true)
}

export function selectionTotalsOf(snapshot: ListingSnapshot, selection: Selection): SelectionTotals {
	return selectionTotals(snapshot.store, selection)
}

// The header checkbox: on when everything in the directory shown (or every selectable search match) is in,
// mixed when some is. A match is in by its own rule or one above it.
export function headerCheck(snapshot: ListingSnapshot, selection: Selection, dir: number, searchRefs: Int32Array | null): RowCheck {
	if (selection.rules.size === 0) {
		return "off"
	}

	if (searchRefs === null) {
		const { store } = snapshot
		const whole = selection.rules.get(dirRef(dir)) === true

		if (whole && !selection.inner.has(dir)) {
			return "on"
		}

		// Compared by entries, never row by row. The directory's own entry is no row: only its own rule takes it in.
		const own = ownEntries(store, dir)
		const picked = selectedEntries(store, selection, dir) - (whole ? own : 0)

		return picked === 0 ? "off" : picked === store.aggEntries(dir) - own ? "on" : "mixed"
	}

	let on = 0
	let selectable = 0

	for (const ref of searchRefs) {
		const check = rowCheck(snapshot.store, selection, ref)

		if (check === "mixed") {
			return "mixed"
		}

		if (isSelectable(snapshot.store, ref)) {
			selectable++

			if (check === "on") {
				on++
			}
		}
	}

	return on === 0 ? "off" : on === selectable ? "on" : "mixed"
}

// The directory chain from the root's first child down to `dir`.
export function crumbTrail(store: EntryStore, dir: number): number[] {
	const trail: number[] = []

	for (let node = dir; node > 0; node = store.dirParent(node)) {
		trail.push(node)
	}

	return trail.reverse()
}

// The levels a breadcrumb bar shows after the root, and those folded into its "…" menu.
export function splitCrumbs(trail: readonly number[], visible: number): { hidden: number[]; shown: number[] } {
	const cut = Math.max(trail.length - visible, 0)

	return { hidden: trail.slice(0, cut), shown: trail.slice(cut) }
}

export type EntryRowKind = "dir" | "file" | "link" | "other"

export function entryRowKind(store: EntryStore, ref: RowRef): EntryRowKind {
	return isDirRef(ref) ? "dir" : rowKindOfCode(store.kind(ref))
}

export function rowKindOfCode(code: number): EntryRowKind {
	switch (code) {
		case ENTRY_KIND.file:
		case ENTRY_KIND.hardlink:
			return "file"
		case ENTRY_KIND.symlink:
			return "link"
		case ENTRY_KIND.dir:
			// A pathless directory entry has no node of its own.
			return "dir"
		default:
			return "other"
	}
}

// The member a listing is reading, as the row after the listed ones shows it.
export interface ReadingRow {
	name: string
	kind: EntryRowKind
	// Its directory, when not the one shown (any in search, where rows name theirs).
	parentPath: string | null
}

export function readingRowOf(store: EntryStore, phase: ListingPhase, dir: number, searchMode: boolean): ReadingRow | null {
	const member = phase.type === "reading" ? phase.member : null

	if (member === null) {
		return null
	}

	const here = searchMode ? member.parentPath === "" : store.findDir(member.parentPath) === dir

	return {
		name: member.name,
		kind: rowKindOfCode(member.kind),
		parentPath: here ? null : member.parentPath === "" ? "/" : member.parentPath
	}
}

// What a row's context menu offers under `selection`, the one it opens with (see RowMenu); null for a row
// with no menu: an entry that can't be selected and isn't a directory to open. `dir` is the directory shown, null in
// search, where any directory selected can be a row.
export function rowMenuOf(store: EntryStore, selection: Selection, ref: RowRef, dir: number | null): RowMenu | null {
	// The directory shown selected whole brings its own entry, which is no row.
	const own = dir !== null && selection.rules.get(dirRef(dir)) === true && !selection.inner.has(dir) ? ownEntries(store, dir) : 0
	const entries = isDirRef(ref) ? store.aggEntries(dirOfRef(ref)) : 1

	// Selected along with more than the row holds, by whichever rules.
	if (rowCheck(store, selection, ref) === "on" && selectionTotals(store, selection).entries - own !== entries) {
		return { type: "selection" }
	}

	const selectable = isSelectable(store, ref)

	if (isDirRef(ref)) {
		return { type: "dir", dir: dirOfRef(ref), extract: selectable }
	}

	if (!selectable) {
		return null
	}

	return entryRowKind(store, ref) === "file" ? { type: "entry", slot: ref } : { type: "selection" }
}

// The selection a right-click on a row opens its menu with: the row alone where the selection doesn't hold
// it (one it can't select, nothing), else the selection as it is.
export function rowMenuSelection(store: EntryStore, selection: Selection, ref: RowRef): Selection {
	return rowCheck(store, selection, ref) === "on" ? selection : toggle(store, EMPTY_SELECTION, ref)
}

export function rowName(store: EntryStore, ref: RowRef): string {
	return isDirRef(ref) ? store.dirName(dirOfRef(ref)) : store.name(ref)
}

export function rowSkip(store: EntryStore, ref: RowRef): number {
	return isDirRef(ref) ? store.dirSkip(dirOfRef(ref)) : store.skip(ref)
}

export function rowFlags(store: EntryStore, ref: RowRef): number {
	return isDirRef(ref) ? store.dirFlags(dirOfRef(ref)) : store.flags(ref)
}

export function hasFlag(flags: number, flag: (typeof ENTRY_FLAG)[keyof typeof ENTRY_FLAG]): boolean {
	return (flags & flag) !== 0
}

export const SKIP_LABEL_KEYS = {
	symlink: "previewArchiveSkip_symlink",
	hardlink: "previewArchiveSkip_hardlink",
	device: "previewArchiveSkip_device",
	sparse: "previewArchiveSkip_sparse",
	unsupportedType: "previewArchiveSkip_unsupportedType",
	pathTooLong: "previewArchiveSkip_pathTooLong",
	pathTooDeep: "previewArchiveSkip_pathTooDeep",
	unsafePath: "previewArchiveSkip_unsafePath",
	overlappingData: "previewArchiveSkip_overlappingData",
	unsupportedMethod: "previewArchiveSkip_unsupportedMethod",
	antiItem: "previewArchiveSkip_antiItem",
	macMetadata: "previewArchiveSkip_macMetadata"
} as const satisfies Record<SkipReason, PreviewKey>

// The heading for a failed listing; null where the error's own label says it best (a dropped
// connection, a worker that died).
export function failureLabelKey(error: ErrorDTO): PreviewKey | null {
	switch (error.kind) {
		case "ArchiveUnsupported":
			return "previewArchiveFailedUnsupported"
		case "ArchiveCorrupt":
			return "previewArchiveFailedCorrupt"
		case "ArchiveTooLarge":
			return "previewArchiveFailedTooLarge"
		default:
			return null
	}
}

// A listing or entry read refused for its password: none was given, or the one given is wrong.
export function isArchivePasswordError(error: ErrorDTO): boolean {
	return error.kind === "ArchivePasswordRequired" || error.kind === "ArchiveWrongPassword"
}

// What a finished, stopped or failed listing read; null while one runs or waits.
export function summaryOf(phase: ListingPhase): ListSummary | null {
	switch (phase.type) {
		case "done":
		case "stopped":
		case "failed":
			return phase.summary
		default:
			return null
	}
}

// A listing still holding the page's archive slot (or about to), which "Extract all" stops first.
export function holdsSlot(phase: ListingPhase): boolean {
	return phase.type === "starting" || phase.type === "waiting" || phase.type === "reading"
}

// Rows there are to pick from: a finished listing, or the entries a stopped or failed one left.
export function canExtractSelection(phase: ListingPhase, entryCount: number): boolean {
	switch (phase.type) {
		case "done":
			return true
		case "stopped":
		case "failed":
			return entryCount > 0
		default:
			return false
	}
}

// A zip's or 7z's listing reads only its index, so its progress says nothing worth a bar (listsFromIndex).
export function readsWholeArchive(format: ArchiveFormat | null): boolean {
	return !listsFromIndex(format?.type ?? null)
}

// The listbox's per-row element id, for aria-activedescendant.
export function rowElementId(listId: string, ref: RowRef): string {
	return isDirRef(ref) ? `${listId}-d${String(dirOfRef(ref))}` : `${listId}-e${String(ref)}`
}
