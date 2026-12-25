import {
	CellFlag,
	SHEET_GROUP_COMMANDS,
	SHEET_MAX_COLS,
	SHEET_MAX_ROWS,
	cellTileKey,
	tileColOf,
	tileKey,
	tileKeyCol,
	tileKeyRow,
	tileKeySheet,
	tileRowOf,
	type SheetAxis,
	type SheetCell,
	type SheetChange,
	type SheetCommand,
	type SheetCommandOf,
	type SheetCommandResult,
	type SheetDocState,
	type SheetEvent,
	type SheetFileKind,
	type SheetId,
	type SheetLayout,
	type SheetRange,
	type SheetRefusal,
	type SheetRenderStyle,
	type SheetEditApi,
	type SheetGroupAction,
	type SheetGroupResult,
	type SheetReadSource,
	type SheetStyleAppend,
	type SheetSummary,
	type SheetTile,
	type SheetWorkbookInfo,
	type SheetWritability
} from "../../core/sheet/protocol"
import { tableExpansion } from "../../core/sheet/tables"
import { createGridAxis, type GridAxis } from "./axis"
import { blankLocked } from "./blankLock"
import { checkEntry, type SheetEntryHook } from "./layers"
import { mergeStart } from "./navigation"
import { RowFitter, type TextMeasure } from "./rowFit"
import { axisMove, cellSelection, fromSelectionState, mergeRanges, singleCell, type GridPoint, type GridSelection } from "./selection"
import { TileCache, entryInput, entryOf, entryText, regionHoldsTile, type GridEntry } from "./tiles"
import { clampZoom } from "./zoom"

// What a grid knows of an open session, outside React: the sheet list, layouts, render styles and the tiles in
// view (an LRU cache the frame's needs bound), kept current by command answers and session events in the order
// they arrive. React reads a small snapshot (sheet, selection, editing, document state); the canvas reads the
// rest on every frame it draws, so a tile arriving or a scroll step renders no component.

// Blank rows and columns shown past the used area (and past the active cell), as a spreadsheet shows.
export const EXTRA_ROWS = 100
export const EXTRA_COLS = 20
const MIN_COLS = 26
// Tiles kept beyond what a frame needs: room for scrolling back without fetching again.
const MIN_CAPACITY = 24

export interface GridEditing {
	readonly sheet: SheetId
	readonly row: number
	readonly col: number
	readonly text: string
	// The cell's input when editing started (null: not known yet, the cell query brings it): committing it unchanged
	// sends nothing.
	readonly initial: string | null
	// Started from the cell's input (F2, the formula bar), not from what was typed.
	readonly fromInput: boolean
	// "enter": started by typing, arrows commit and move (Excel's Enter mode); "edit": F2, arrows move the caret.
	readonly mode: "enter" | "edit"
	// A commit was refused (a formula that does not read as one): kept open, marked.
	readonly invalid: boolean
}

// Whether committing the entry changes the cell. One started from the cell's input before it was known, still
// empty, is unchanged; any other entry whose start was not known is a change (typing replaces, Backspace clears).
export function editingChanged(editing: GridEditing): boolean {
	return editing.initial === null ? !(editing.fromInput && editing.text === "") : editing.text !== editing.initial
}

export interface GridActiveCell {
	readonly text: string
	readonly input: string
	readonly flags: number
	// Its tile is held: text and flags are the cell's, not a placeholder.
	readonly known: boolean
}

export type GridEngineState = "none" | "building" | "ready" | "failed"

export interface SheetGridSnapshot {
	readonly sheet: SheetId
	readonly sheets: readonly SheetSummary[]
	readonly layout: SheetLayout | null
	readonly state: SheetDocState
	readonly writability: SheetWritability
	readonly engine: GridEngineState
	// The first cell on a circular reference of each sheet that has one ("circularReferences" events): what the status
	// bar names.
	readonly circular: readonly SheetCell[]
	readonly selection: GridSelection
	readonly editing: GridEditing | null
	readonly active: GridActiveCell
	// The session failed (its worker died): nothing answers any more.
	readonly failed: string | null
	// A sheet the session could not read (its layout or a tile was refused, as for a part that does not parse) while
	// the session lives on: nothing more is asked for it until reloadSheet.
	readonly sheetError: SheetGridSheetError | null
	// The app's own view-only (a shared link, a preview): no editing starts.
	readonly readOnly: boolean
	// Formulas are shown in their cells instead of their results (Ctrl+`).
	readonly showFormulas: boolean
	// The sheets grouped with the one shown (Shift- or Ctrl-click on the tabs), the shown one among them, in sheet
	// order: the cell edits made on it are made on every one of them. Empty when no sheets are grouped.
	readonly group: readonly SheetId[]
	// Counts the edits, undos and redos made (recalculated results arriving are none): what is drawn over the cells
	// for the workbook as it stood (tracer arrows) is stale once it moves.
	readonly edits: number
	// Edits not answered yet (an entry committed, a command, undo or redo) while state.dirty says nothing is unsaved: what
	// they change is unsaved too.
	readonly unsettled: boolean
	// The app's zoom in percent over the sheet's own (null: the sheet's), set by the app or a zoom gesture.
	readonly zoom: number | null
}

export interface SheetGridSheetError {
	readonly sheet: SheetId
	readonly message: string
}

// The session's latest copy or cut (the "copy" query's clip id) and the range it was taken from.
export interface SheetGridClip {
	readonly id: number
	readonly sheet: SheetId
	readonly range: SheetRange
	readonly cut: boolean
}

export interface GridAxes {
	readonly rows: GridAxis
	readonly cols: GridAxis
	readonly scale: number
}

// A resize being dragged: sizes at 100 % (NaN: back to the default) shown until the session's answer lands.
export interface GridResizeDraft {
	readonly sheet: SheetId
	readonly axis: "rows" | "cols"
	readonly sizes: ReadonlyMap<number, number>
}

// A sheet's kept sizes: pixels at 100 % by index, over the file's.
export interface SheetGridKeptSizes {
	readonly cols: ReadonlyMap<number, number>
	readonly rows: ReadonlyMap<number, number>
}

// A shift of rows or columns, as a size layer follows it: `revert` undoes an earlier shift (an undone delete gets
// back the sizes it took out).
export interface SheetGridShift {
	readonly type: "insert" | "delete"
	readonly axis: SheetAxis
	readonly at: number
	readonly count: number
	readonly revert: boolean
}

// Sizes the app keeps beside the file (its key-value layer) for a session that cannot hold them: a text file, or a
// workbook that is view-only (by its writability or the app's). The grid draws them over the file's, and resizes,
// autofits and row or column shifts go to them instead of the session.
export interface SheetGridSizes {
	// The sheet's kept sizes, the same object until they change; undefined for none.
	sizes(sheet: SheetId): SheetGridKeptSizes | undefined
	// Indices resized (null: back to the file's size).
	update(sheet: SheetId, axis: SheetAxis, entries: readonly (readonly [index: number, px: number | null])[]): void
	follow(sheet: SheetId, shift: SheetGridShift): void
}

// The shifts of one step, each with its sheet, in the order the session made them (an undo follows them back last
// first).
interface SheetShiftStep {
	readonly shifts: readonly (Omit<SheetGridShift, "revert"> & { readonly sheet: SheetId })[]
}

// The size layer's shifts of an axis.insert or axis.delete: its spans the last first, as the session moves them.
function shiftStep(command: SheetCommandOf<"axis.insert"> | SheetCommandOf<"axis.delete">): SheetShiftStep {
	const type = command.type === "axis.insert" ? "insert" : "delete"
	const spans = "spans" in command ? [...command.spans].sort((a, b) => b.at - a.at) : [command]

	return { shifts: spans.map(span => ({ sheet: command.sheet, type, axis: command.axis, at: span.at, count: span.count })) }
}

// The shifts of a history group's steps as one step: null when none shifted.
function merged(steps: readonly (SheetShiftStep | null)[]): SheetShiftStep | null {
	const shifts = steps.flatMap(step => step?.shifts ?? [])

	return shifts.length === 0 ? null : { shifts }
}

// The kinds a file of plain text is saved as: no formats, sizes or anything else but the cells' text.
export const TEXT_KINDS: ReadonlySet<SheetFileKind> = new Set(["csv", "tsv", "tab"])

// A refused command and what it was, for the app's message (or, for a refusal that asks the user, its question).
export type SheetGridRefusalHandler = (refusal: SheetRefusal, command: SheetCommand | "undo" | "redo") => void

// A cell read from loaded tiles: its entry in its tile, null for an empty cell.
export type SheetCellReader = (row: number, col: number) => { readonly tile: SheetTile; readonly entry: number } | null

export interface SheetGridModelOptions {
	readonly source: SheetReadSource
	// What edits go through; without it the grid only reads (commands, undo and redo are refused as read-only).
	readonly edit?: SheetEditApi
	readonly info: SheetWorkbookInfo
}

// What a command goes out with, as it stood when the user asked for it: the sheets it is made on (the one shown and its
// group) and the selection moves counted.
interface CommandOrigin {
	readonly sheet: SheetId
	readonly group: readonly SheetId[]
	readonly moves: number
}

interface InFlight {
	// A change touched the tile after it was built: it is fetched again.
	stale: boolean
	// A whole-tile patch that arrived before the tile did.
	replacement: SheetTile | null
}

// A command F4 can do again elsewhere: one that acts on the selection's ranges, or inserts or deletes rows or
// columns at it.
function repeatable(command: SheetCommand): boolean {
	if (command.type === "axis.insert" || command.type === "axis.delete") return true

	const fields = command as { readonly sheet?: unknown; readonly ranges?: unknown }

	return typeof fields.sheet === "number" && Array.isArray(fields.ranges)
}

// Fields holding the user's answer to a question about the cells a command was first sent for: a repeat elsewhere
// goes without them, so it is refused again and the app asks about those cells.
const CONSENTS: readonly string[] = ["discard"]

function withoutConsent(command: SheetCommand): SheetCommand {
	if (!CONSENTS.some(field => field in command)) return command

	const repeated: Record<string, unknown> = { ...command }

	for (const field of CONSENTS) delete repeated[field]

	return repeated as unknown as SheetCommand
}

// A sheet with no cells: a chartsheet (its chart is all it shows) or a dialog sheet (ECMA-376 §18.3.1.34: no
// sheetData). Nothing on it is selected, entered or moved to by keys.
export function celllessSheet(snapshot: Pick<SheetGridSnapshot, "sheets" | "sheet">, sheet: SheetId = snapshot.sheet): boolean {
	const kind = snapshot.sheets.find(entry => entry.id === sheet)?.kind

	return kind === "chartsheet" || kind === "dialogsheet"
}

// Whether the sheet's cells, rows and columns can be changed: a worksheet's only (the session refuses the others; a
// macro sheet's cells are shown, not edited). A sheet not listed yet counts as a worksheet.
export function cellsEditable(snapshot: Pick<SheetGridSnapshot, "sheets" | "sheet">, sheet: SheetId = snapshot.sheet): boolean {
	const kind = snapshot.sheets.find(entry => entry.id === sheet)?.kind

	return kind === undefined || kind === "worksheet"
}

// Whether the sheet's structure takes an edit (an outline button's press): not view-only, the session alive, a
// worksheet. Its protection is the session's to refuse.
export function structureEditable(snapshot: SheetGridSnapshot): boolean {
	return !snapshot.readOnly && snapshot.failed === null && snapshot.writability.state !== "viewOnly" && cellsEditable(snapshot)
}

// Whether an entry can start in the active cell: not view-only, the session alive, a worksheet, the cell not locked.
export function canEditSnapshot(snapshot: SheetGridSnapshot): boolean {
	const { writability, failed, active, readOnly } = snapshot

	return (
		!readOnly &&
		failed === null &&
		writability.state !== "viewOnly" &&
		cellsEditable(snapshot) &&
		(active.flags & CellFlag.LOCKED) === 0
	)
}

// The view commands: a text file's session holds no step to undo for them, a workbook's does.
const VIEW_COMMANDS: ReadonlySet<string> = new Set(["view.freeze", "view.split", "view.show"])

// Refusals of what an entry holds or where it goes: its text is given back to mend or copy, with the reason told.
function refusesEntry(refusal: SheetRefusal): boolean {
	switch (refusal.reason) {
		case "encoding":
		case "tableHeader":
		case "arrayFormula":
			return true
		// Of an entry too long, not of too many cells.
		case "tooLarge":
			return refusal.detail === "text" || refusal.detail === "formula"
		default:
			return false
	}
}

const NO_ACTIVE: GridActiveCell = { text: "", input: "", flags: 0, known: false }

function pendingKey(sheet: SheetId, row: number, col: number): string {
	return `${String(sheet)}:${String(row)}:${String(col)}`
}

function sameActive(a: GridActiveCell, b: GridActiveCell): boolean {
	return a.text === b.text && a.input === b.input && a.flags === b.flags && a.known === b.known
}

// The visible sheet shown once `sheet`, one of `sheets`, is hidden or gone: the next one, else the one before. `after`:
// the sheets as they are then, when `sheets` are those before it.
export function nextShown(sheets: readonly SheetSummary[], sheet: SheetId, after: readonly SheetSummary[] = sheets): SheetId | null {
	const index = sheets.findIndex(entry => entry.id === sheet)
	const visible = new Set(after.filter(entry => entry.state === "visible").map(entry => entry.id))
	const next =
		sheets.slice(index + 1).find(entry => visible.has(entry.id)) ??
		sheets.slice(0, Math.max(0, index)).findLast(entry => visible.has(entry.id))

	return next?.id ?? null
}

// A sheet group: the visible worksheets of `ids`, in sheet order; empty under two. A group edits cells, which chart,
// dialog and macro sheets do not hold.
export function groupOf(sheets: readonly SheetSummary[], ids: readonly SheetId[]): readonly SheetId[] {
	const wanted = new Set(ids)
	const group = sheets
		.filter(entry => entry.state === "visible" && entry.kind === "worksheet" && wanted.has(entry.id))
		.map(entry => entry.id)

	return group.length > 1 ? group : []
}

function sameIds(a: readonly SheetId[], b: readonly SheetId[]): boolean {
	return a.length === b.length && a.every((id, index) => id === b[index])
}

export class SheetGridModel {
	// What the grid reads from.
	readonly session: SheetReadSource
	private readonly edit: SheetEditApi | null
	readonly tiles = new TileCache()
	readonly date1904: boolean
	readonly kind: SheetFileKind
	private snapshot: SheetGridSnapshot
	private readonly listeners = new Set<() => void>()
	private readonly painters = new Set<() => void>()
	private cellsGeneration = 0
	private readonly inFlight = new Map<number, InFlight>()
	// What the last frame needed: never evicted.
	private needed: ReadonlySet<number> = new Set()
	private readonly styles: SheetRenderStyle[] = []
	private readonly layouts = new Map<SheetId, SheetLayout>()
	private readonly layoutRequests = new Set<SheetId>()
	private readonly selections = new Map<SheetId, GridSelection>()
	// Counts the user's selection moves (select, setSheet): a command's answer takes the selection it carries only
	// when no move came after the command was sent, so a paste landing late never undoes where the user went.
	private moves = 0
	// A run of Tab moves on one row: the cell it began in and the cell the last Tab left. Enter at the end of the run
	// goes to the next row in the column it began in, as Excel does; any other selection move ends the run.
	private tabRun: { readonly sheet: SheetId; readonly origin: GridPoint; readonly at: GridPoint } | null = null
	private readonly reach = new Map<SheetId, GridPoint>()
	private readonly pending = new Map<string, string>()
	// The commit each pending text is from: a later commit of the same cell owns it, and an earlier one's answer
	// leaves it alone.
	private readonly pendingOwners = new Map<string, number>()
	private commits = 0
	// The undos asked for: an entry followed by one grows no table any more.
	private undos = 0
	// The table AutoExpansions in flight, run in turn.
	private expansion: Promise<void> = Promise.resolve()
	private readonly mergeMemo = new WeakMap<Uint32Array, SheetRange[]>()
	private axesMemo: {
		layout: SheetLayout
		rows: number
		cols: number
		scale: number
		draft: GridResizeDraft | null
		kept: SheetGridKeptSizes | undefined
		axes: GridAxes
	} | null = null
	private draft: GridResizeDraft | null = null
	private sizeLayer: SheetGridSizes | null = null
	private readonly shiftListeners = new Set<(sheet: SheetId, shift: SheetGridShift) => void>()
	// Row and column shifts of the steps the session can undo and redo, for what follows them (the size layer, onShift).
	private readonly shifts: { undo: (SheetShiftStep | null)[]; redo: (SheetShiftStep | null)[] } = { undo: [], redo: [] }
	// The open history group: where its steps start in shifts.undo, and the redo shifts its first step set aside.
	private historyGroup: { readonly from: number; readonly redo: (SheetShiftStep | null)[] } | null = null
	// The last committed group's step, while nothing was done since but undos, redos and, with it undone, the grid's own
	// row fits: its id, and the steps undone and not redone since (0: it is on top).
	private lastGroup: { readonly id: number; undone: number } | null = null
	private groups = 0
	// The ended entries, edits, undos, redos and group calls not answered yet, and who waits until there are none.
	private open = 0
	private readonly idle: (() => void)[] = []
	// The ended entries still being checked (null: none): resolves once each was sent or dropped, false when one was
	// dropped. What the user does after an entry is sent after it.
	private checking: Promise<boolean> | null = null
	private intention: Promise<SheetWritability> | null = null
	private disposed = false
	// The cell query of the open entry whose start was not known (identity: a later entry asks again).
	private entryQuery: object | null = null
	// A clipped active cell's whole input, from the cell query, for the tile it was asked for (a new tile asks again).
	private clipped: { sheet: SheetId; row: number; col: number; tile: GridEntry["tile"]; input: string | null } | null = null
	// Refused commands, for the app's message.
	private onRefusal: SheetGridRefusalHandler | null = null
	private entryHooks: readonly SheetEntryHook[] = []
	// The last command that changed the file and can be done again on another selection (F4).
	private lastRepeatable: SheetCommand | null = null
	// The latest copy or cut, and whether its moving border shows (until Esc, an edit, or a cut's paste).
	private clip: SheetGridClip | null = null
	private clipShown = false
	private readonly clipListeners = new Set<() => void>()
	// Rows without a height of their own fitted to the wrapped text an edit changes (rowFit.ts).
	private readonly fitter = new RowFitter(this)

	constructor(options: SheetGridModelOptions) {
		const { source, info } = options

		this.session = source
		this.edit = options.edit ?? null
		this.date1904 = info.date1904
		this.kind = info.kind
		this.appendStyles(info.styles)
		this.layouts.set(info.activeSheet, info.activeLayout)

		const merges = this.merges(info.activeLayout)
		const selection = fromSelectionState(info.activeLayout.selection, merges)

		this.selections.set(info.activeSheet, selection)
		this.snapshot = {
			sheet: info.activeSheet,
			sheets: info.sheets,
			layout: info.activeLayout,
			state: info.state,
			writability: info.writability,
			engine: "none",
			circular: [],
			selection,
			editing: null,
			active: NO_ACTIVE,
			failed: null,
			sheetError: null,
			readOnly: false,
			showFormulas: false,
			group: [],
			edits: 0,
			unsettled: false,
			zoom: null
		}
	}

	// --- Subscriptions ---

	subscribe = (listener: () => void): (() => void) => {
		this.listeners.add(listener)

		return () => {
			this.listeners.delete(listener)
		}
	}

	getSnapshot = (): SheetGridSnapshot => this.snapshot

	// Where refused commands go (null: nowhere), for the app's message.
	setRefusalHandler(handler: SheetGridRefusalHandler | null): void {
		this.onRefusal = handler
	}

	// The grid's text measure, for fitting rows to wrapped text while it draws; returns the detach.
	measureWith(measure: TextMeasure): () => void {
		return this.fitter.attach(measure)
	}

	// Anything a frame draws changed (tiles, layout, styles, selection, a pending entry).
	onPaint(listener: () => void): () => void {
		this.painters.add(listener)

		return () => {
			this.painters.delete(listener)
		}
	}

	// Rows or columns shifted by an edit, an undo or a redo made through the grid, called right after its change: what
	// the app keeps at a cell moves with it. Returns the detach.
	onShift(listener: (sheet: SheetId, shift: SheetGridShift) => void): () => void {
		this.shiftListeners.add(listener)

		return () => {
			this.shiftListeners.delete(listener)
		}
	}

	// What the cells layer draws from (tiles, styles, layouts, pending entries, show formulas) may have changed since
	// this last moved: a frame draws the cells again only then (or when its own inputs moved). Every repaint() moves
	// it; only a change the caller knows touches none of it (a selection move, the entry's text) leaves it.
	cellsVersion(): number {
		return this.cellsGeneration
	}

	// A new snapshot when anything in it changed (the active cell read again from the tiles held), and a frame.
	// `chromeOnly`: nothing the cells layer reads changed (the selection, the open entry).
	private update(patch: Partial<SheetGridSnapshot>, chromeOnly = false): void {
		const previous = this.snapshot
		const next = { ...previous, ...patch }

		// A sheet deleted or hidden leaves the group; showing one outside it ungroups.
		if (next.group.length > 0 && (patch.sheets !== undefined || patch.sheet !== undefined)) {
			const group = next.group.includes(next.sheet) ? groupOf(next.sheets, next.group) : []

			if (!sameIds(group, next.group)) next.group = group
		}

		next.unsettled = this.open > 0 && !next.state.dirty

		if (patch.active === undefined) {
			const active = this.activeCell(next.sheet, this.cellOf(next.sheet, next.selection.active))

			next.active = sameActive(active, previous.active) ? previous.active : active
		}

		if ((Object.keys(next) as (keyof SheetGridSnapshot)[]).some(key => next[key] !== previous[key])) {
			this.snapshot = next

			for (const listener of this.listeners) listener()
		}

		if (!chromeOnly) this.cellsGeneration++

		for (const painter of this.painters) painter()
	}

	repaint(): void {
		this.cellsGeneration++

		for (const painter of this.painters) painter()
	}

	dispose(): void {
		this.disposed = true
		this.listeners.clear()
		this.painters.clear()
		this.shiftListeners.clear()
	}

	// --- Reads for painting ---

	style(index: number): SheetRenderStyle {
		return this.styles[index] ?? this.styles[0] ?? {}
	}

	// Whether a look the session named (a query's answer carries none) is known here; the default always is.
	hasStyle(index: number): boolean {
		return index === 0 || this.styles[index] !== undefined
	}

	layout(sheet: SheetId): SheetLayout | null {
		return this.layouts.get(sheet) ?? null
	}

	merges(layout: SheetLayout): readonly SheetRange[] {
		let ranges = this.mergeMemo.get(layout.merges)

		if (ranges === undefined) {
			ranges = mergeRanges(layout.merges)
			this.mergeMemo.set(layout.merges, ranges)
		}

		return ranges
	}

	// A sheet's merges, none while its layout is not held.
	private mergesOf(sheet: SheetId): readonly SheetRange[] {
		const layout = this.layouts.get(sheet)

		return layout === undefined ? [] : this.merges(layout)
	}

	// The cell a cell stands for: the first of its merge, which holds what the merge shows. The active cell may be another
	// of its cells (cells selected backwards, then merged).
	private cellOf(sheet: SheetId, point: GridPoint): GridPoint {
		return mergeStart(point, this.mergesOf(sheet))
	}

	// The app's zoom in percent over the sheet's own (null: the sheet's).
	setZoom(percent: number | null): void {
		const zoom = percent === null ? null : clampZoom(percent)

		if (zoom === this.snapshot.zoom) return

		this.axesMemo = null
		this.update({ zoom })
	}

	// Groups `sheets` with the one shown (which joins them), as Excel's Shift- and Ctrl-click on the tabs do; fewer
	// than two visible sheets ungroup.
	setGroup(sheets: readonly SheetId[]): void {
		const joined = groupOf(this.snapshot.sheets, [...sheets, this.snapshot.sheet])
		// The sheet shown is always one of its group.
		const group = joined.includes(this.snapshot.sheet) ? joined : []

		if (!sameIds(group, this.snapshot.group)) this.update({ group }, true)
	}

	setShowFormulas(showFormulas: boolean): void {
		if (showFormulas !== this.snapshot.showFormulas) this.update({ showFormulas })
	}

	scale(layout: SheetLayout): number {
		return (this.snapshot.zoom ?? (layout.zoom > 0 ? layout.zoom : 100)) / 100
	}

	// Rows and columns shown: the used area, the active cell and how far the user went, plus blank ones past them.
	extent(sheet: SheetId, layout: SheetLayout): { rows: number; cols: number } {
		const reach = this.reach.get(sheet)
		const selection = this.selections.get(sheet)
		const lastRow = Math.max(layout.rowCount, (reach?.row ?? 0) + 1, (selection?.active.row ?? 0) + 1)
		const lastCol = Math.max(layout.colCount, (reach?.col ?? 0) + 1, (selection?.active.col ?? 0) + 1)

		return {
			rows: Math.min(SHEET_MAX_ROWS, lastRow + EXTRA_ROWS),
			cols: Math.min(SHEET_MAX_COLS, Math.max(MIN_COLS, lastCol + EXTRA_COLS))
		}
	}

	// The extent grows to hold this cell (a jump, or scrolling to the end).
	grow(sheet: SheetId, row: number, col: number): void {
		const reach = this.reach.get(sheet)
		const toRow = Math.min(SHEET_MAX_ROWS - 1, Math.max(row, reach?.row ?? 0))
		const toCol = Math.min(SHEET_MAX_COLS - 1, Math.max(col, reach?.col ?? 0))

		if (reach !== undefined && reach.row === toRow && reach.col === toCol) return

		this.reach.set(sheet, { row: toRow, col: toCol })
		this.axesMemo = null
		this.repaint()
	}

	// The extent gives back how far the user went, down to `row` and `col` (the renderer's choice: what its view
	// still needs). The used area and the active cell stay in extent() anyway; the selection's far corner is kept.
	shrink(sheet: SheetId, row: number, col: number): void {
		const reach = this.reach.get(sheet)

		if (reach === undefined) return

		const focus = this.selections.get(sheet)?.focus
		const toRow = Math.max(0, Math.min(reach.row, Math.max(row, focus?.row ?? 0)))
		const toCol = Math.max(0, Math.min(reach.col, Math.max(col, focus?.col ?? 0)))

		if (toRow === reach.row && toCol === reach.col) return

		this.reach.set(sheet, { row: toRow, col: toCol })
		this.axesMemo = null
		this.repaint()
	}

	axes(sheet: SheetId): GridAxes | null {
		const layout = this.layouts.get(sheet)

		if (layout === undefined) return null

		const { rows, cols } = this.extent(sheet, layout)
		const scale = this.scale(layout)
		const draft = this.draft?.sheet === sheet ? this.draft : null
		const kept = this.keepsSizes() ? this.sizeLayer?.sizes(sheet) : undefined
		const memo = this.axesMemo

		if (
			memo?.layout === layout &&
			memo.rows === rows &&
			memo.cols === cols &&
			memo.scale === scale &&
			memo.draft === draft &&
			memo.kept === kept
		)
			return memo.axes

		const overrides = (axis: SheetAxis): ReadonlyMap<number, number> | undefined => {
			const own = axis === "rows" ? kept?.rows : kept?.cols
			const dragged = draft?.axis === axis ? draft.sizes : undefined

			if (own === undefined || own.size === 0) return dragged
			if (dragged === undefined) return own

			return new Map([...own, ...dragged])
		}

		const axes: GridAxes = {
			rows: createGridAxis(layout.rows, rows, scale, overrides("rows")),
			cols: createGridAxis(layout.cols, cols, scale, overrides("cols")),
			scale
		}

		this.axesMemo = { layout, rows, cols, scale, draft, kept, axes }

		return axes
	}

	// The app's size layer (null: none). Handed in again whenever its sizes change.
	setSizes(sizes: SheetGridSizes | null): void {
		if (this.sizeLayer === sizes) return

		this.sizeLayer = sizes
		this.repaint()
	}

	// Sizes go to the app's layer: the session cannot hold them, or the file is not to be written.
	keepsSizes(): boolean {
		const { writability, readOnly } = this.snapshot

		return this.sizeLayer !== null && (TEXT_KINDS.has(this.kind) || writability.state === "viewOnly" || readOnly)
	}

	// Columns or rows can be resized: into the file, or into the app's layer (a text file holds no sizes).
	canResize(): boolean {
		return this.snapshot.failed === null && (this.keepsSizes() || (this.canChange() && !TEXT_KINDS.has(this.kind)))
	}

	// Pixel sizes at 100 % (NaN: back to the file's size), to the app's layer or the session. Resolves once the
	// new sizes are the ones drawn (a draft can go then).
	async resize(sheet: SheetId, axis: SheetAxis, indices: Uint32Array, sizes: Float32Array): Promise<void> {
		const layer = this.sizeLayer

		if (layer !== null && this.keepsSizes()) {
			layer.update(
				sheet,
				axis,
				Array.from(indices, (index, k) => {
					const px = sizes[k] ?? Number.NaN

					return [index, Number.isNaN(px) ? null : px] as const
				})
			)

			// The app hands its new sizes in when it renders, which a discrete event's update does before a macrotask.
			await new Promise(resolve => setTimeout(resolve, 0))

			return
		}

		await this.command({ type: "axis.resize", sheet, axis, indices, sizes })
	}

	setDraft(draft: GridResizeDraft | null): void {
		if (this.draft === draft) return

		this.draft = draft
		this.repaint()
	}

	getDraft(): GridResizeDraft | null {
		return this.draft
	}

	// A held cell's tile entry (no fetch).
	entry(sheet: SheetId, row: number, col: number): GridEntry | null {
		const tile = this.tiles.peek(cellTileKey(sheet, row, col))

		if (tile === undefined) return null

		const entry = entryOf(tile, row, col)

		return entry < 0 ? null : { tile, entry }
	}

	// A held cell's tile, entry or not.
	tileHeld(sheet: SheetId, row: number, col: number): boolean {
		return this.tiles.has(cellTileKey(sheet, row, col))
	}

	// What an entry being committed shows until the session's answer lands.
	pendingText(sheet: SheetId, row: number, col: number): string | undefined {
		return this.pending.size === 0 ? undefined : this.pending.get(pendingKey(sheet, row, col))
	}

	// --- Tiles ---

	// The tiles a frame draws (tile row and column pairs of one sheet): missing ones are fetched in one call, the
	// rest kept as recently used, and the cache trimmed to a multiple of the need.
	need(sheet: SheetId, coordinates: readonly number[]): void {
		// A sheet that could not be read is not asked again frame after frame: reloadSheet asks.
		if (this.disposed || this.snapshot.failed !== null || this.snapshot.sheetError?.sheet === sheet) return

		const needed = new Set<number>()
		const missing: number[] = []

		for (let i = 0; i + 1 < coordinates.length; i += 2) {
			const tileRow = coordinates[i] ?? 0
			const tileCol = coordinates[i + 1] ?? 0
			const key = tileKey(sheet, tileRow, tileCol)

			if (needed.has(key)) continue

			needed.add(key)

			if (this.tiles.touch(key) !== undefined || this.inFlight.has(key)) continue

			missing.push(tileRow, tileCol)
		}

		// The active cell's tile is kept and fetched whatever is in view: the formula bar and the editor read it.
		if (sheet === this.snapshot.sheet) {
			const { row, col } = this.cellOf(sheet, this.snapshot.selection.active)
			const key = cellTileKey(sheet, row, col)

			if (!needed.has(key)) {
				needed.add(key)

				if (this.tiles.touch(key) === undefined && !this.inFlight.has(key)) missing.push(tileRowOf(row), tileColOf(col))
			}
		}

		this.needed = needed
		this.tiles.evict(this.capacity(), needed)
		this.tiles.keep(needed)
		this.flushReleases()

		if (missing.length > 0) this.fetch(sheet, missing)
	}

	private capacity(): number {
		return Math.max(MIN_CAPACITY, this.needed.size * 3)
	}

	private flushReleases(): void {
		const released = this.tiles.takeReleased()

		if (released !== null) this.session.release(released)
	}

	private fetch(sheet: SheetId, coordinates: number[]): void {
		const keys: number[] = []

		for (let i = 0; i + 1 < coordinates.length; i += 2) {
			const key = tileKey(sheet, coordinates[i] ?? 0, coordinates[i + 1] ?? 0)

			keys.push(key)
			this.inFlight.set(key, { stale: false, replacement: null })
		}

		this.session.tiles(sheet, Uint32Array.from(coordinates)).then(
			answer => {
				if (answer.styles !== undefined) this.appendStyles(answer.styles)

				const dropped: number[] = []

				for (const tile of answer.tiles) {
					const key = tileKey(tile.sheet, tile.tileRow, tile.tileCol)
					const flight = this.inFlight.get(key)

					this.inFlight.delete(key)

					if (flight !== undefined && flight.replacement !== null && flight.replacement.version >= tile.version)
						this.tiles.put(flight.replacement)
					else if (flight?.stale === true) dropped.push(key)
					else this.tiles.put(tile)
				}

				for (const key of keys) this.inFlight.delete(key)

				this.fitter.arrived(keys)

				// A dropped tile is fetched again by the next frame that needs it; until then the session need not
				// patch it.
				if (dropped.length > 0) this.session.release(Float64Array.from(dropped))

				this.tiles.evict(this.capacity(), this.needed)
				this.flushReleases()

				// The active cell may have arrived.
				this.update({})
			},
			(error: unknown) => {
				for (const key of keys) this.inFlight.delete(key)

				this.sheetFailed(sheet, error)
			}
		)
	}

	// Tiles read outside a frame (a page printed, a list's header row): those held as they are, the others asked of the
	// session and cached as if the grid had fetched them. The session holds every tile it answered until its client
	// releases it, and the cache's eviction releases them like any other (a release of the caller's own could race a
	// fetch of the grid's for the same tile). A tile the grid is fetching itself is left to that fetch to cache, which
	// follows the changes made meanwhile.
	async load(sheet: SheetId, coordinates: readonly number[]): Promise<SheetTile[]> {
		const missing: number[] = []
		const out: SheetTile[] = []

		for (let i = 0; i + 1 < coordinates.length; i += 2) {
			const tileRow = coordinates[i] ?? 0
			const tileCol = coordinates[i + 1] ?? 0
			const held = this.tiles.peek(tileKey(sheet, tileRow, tileCol))

			if (held === undefined) missing.push(tileRow, tileCol)
			else out.push(held)
		}

		if (missing.length === 0) return out

		const answer = await this.session.tiles(sheet, Uint32Array.from(missing))
		const cached: number[] = []

		if (answer.styles !== undefined) this.appendStyles(answer.styles)

		for (const tile of answer.tiles) {
			const key = tileKey(tile.sheet, tile.tileRow, tile.tileCol)
			const held = this.tiles.peek(key)

			out.push(held ?? tile)

			if (held !== undefined || this.inFlight.has(key)) continue

			this.tiles.put(tile)
			cached.push(key)
		}

		this.fitter.arrived(cached)

		return out
	}

	// A range's cells whether or not they are held: a lookup over their tiles, loaded where they are not (null: an empty
	// cell). It answers from the tiles as they were read, whatever the cache drops later. Rejects when the session has
	// no such tiles, so a cell that could not be read never passes for an empty one.
	async loadRange(sheet: SheetId, range: SheetRange): Promise<SheetCellReader> {
		const coordinates: number[] = []

		for (let tileRow = tileRowOf(range.startRow); tileRow <= tileRowOf(range.endRow); tileRow++)
			for (let tileCol = tileColOf(range.startCol); tileCol <= tileColOf(range.endCol); tileCol++) coordinates.push(tileRow, tileCol)

		const loaded = await this.load(sheet, coordinates)

		if (loaded.length * 2 < coordinates.length) throw new Error("The sheet's cells could not be read")

		const tiles = new Map(loaded.map(tile => [tileKey(tile.sheet, tile.tileRow, tile.tileCol), tile]))

		return (row, col) => {
			const tile = tiles.get(cellTileKey(sheet, row, col))
			const entry = tile === undefined ? -1 : entryOf(tile, row, col)

			return tile === undefined || entry < 0 ? null : { tile, entry }
		}
	}

	private appendStyles(append: SheetStyleAppend): void {
		append.styles.forEach((style, k) => {
			this.styles[append.from + k] = style
		})
	}

	// --- Sheets ---

	// `keepEntry`: an open entry stays open on its own sheet while another is shown (pointing at that sheet's cells);
	// without it an open entry is dropped, not committed (the caller commits it first when it should be kept).
	setSheet(sheet: SheetId, keepEntry = false): void {
		if (sheet === this.snapshot.sheet || !this.snapshot.sheets.some(entry => entry.id === sheet)) return

		this.moves++
		this.tabRun = null

		const layout = this.layouts.get(sheet) ?? null

		if (layout === null) this.loadLayout(sheet)

		this.update({
			sheet,
			layout,
			selection: this.selections.get(sheet) ?? fromSelectionState(layout?.selection, layout === null ? [] : this.merges(layout)),
			...(!keepEntry && { editing: null })
		})
	}

	// Shows another sheet as the user asks (a tab, Ctrl+Page Down): an open formula entry stays open so its cells can
	// be pointed at (Excel's point mode); any other entry is committed first, and the sheet shown once it is kept.
	async showSheet(sheet: SheetId): Promise<void> {
		if (this.formulaOpen()) {
			this.setSheet(sheet, true)

			return
		}

		if (await this.commitEditing(null)) this.setSheet(sheet)
	}

	// Whether the open entry is a formula, which stays open across sheets to point at their cells.
	formulaOpen(): boolean {
		return this.snapshot.editing?.text.startsWith("=") === true
	}

	// An entry ended while another sheet is shown: its own sheet is shown again.
	private returnTo(editing: GridEditing): void {
		if (editing.sheet !== this.snapshot.sheet) this.setSheet(editing.sheet)
	}

	private loadLayout(sheet: SheetId): void {
		if (this.layoutRequests.has(sheet)) return

		this.layoutRequests.add(sheet)
		this.session.layout(sheet).then(
			layout => {
				this.layoutRequests.delete(sheet)
				this.storeLayout(sheet, layout)
			},
			(error: unknown) => {
				this.layoutRequests.delete(sheet)
				this.sheetFailed(sheet, error)
			}
		)
	}

	// A request for a sheet refused while the session lives on: the sheet is named, not drawn blank, until reloaded.
	// No repaint: a frame would ask again and be refused again.
	private sheetFailed(sheet: SheetId, error: unknown): void {
		if (this.disposed || this.snapshot.failed !== null || this.snapshot.sheetError?.sheet === sheet) return

		// The active cell as it is: reading it again would ask for its tile again.
		this.update(
			{ sheetError: { sheet, message: error instanceof Error ? error.message : String(error) }, active: this.snapshot.active },
			true
		)
	}

	// Asks again for a sheet that could not be read (the host's retry): its layout when none is held, its tiles with
	// the next frame.
	reloadSheet(sheet: SheetId): void {
		if (this.disposed || this.snapshot.sheetError?.sheet !== sheet) return

		this.update({ sheetError: null })

		if (!this.layouts.has(sheet)) this.loadLayout(sheet)
	}

	private storeLayout(sheet: SheetId, layout: SheetLayout): void {
		const held = this.layouts.get(sheet)

		if (held !== undefined && held.version > layout.version) return

		this.layouts.set(sheet, layout)

		if (this.snapshot.sheetError?.sheet === sheet) this.update({ sheetError: null }, true)

		if (!this.selections.has(sheet)) this.selections.set(sheet, fromSelectionState(layout.selection, this.merges(layout)))

		if (sheet === this.snapshot.sheet) {
			this.update({ layout, selection: this.selections.get(sheet) ?? this.snapshot.selection })
		} else {
			this.repaint()
		}
	}

	// --- Selection ---

	// Counts the user's selection moves: one a command's answer brings (a paste's block) is none.
	selectionMoves(): number {
		return this.moves
	}

	// Whether sheet protection lets a cell be selected (ECMA-376 Part 1 §18.3.1.85 sheetProtection): no cell when
	// unlocked cells may not be selected, and no locked one when locked cells may not. A cell without a tile entry takes
	// its lock from its row, its column or the default format; one whose tile is not held counts as locked.
	selectable(sheet: SheetId, point: GridPoint): boolean {
		const layout = this.layouts.get(sheet)
		const allows = layout?.protection?.allows

		if (layout === undefined || allows === undefined) return true
		if (!allows.has("selectUnlockedCells")) return false
		if (allows.has("selectLockedCells")) return true
		if (!this.tileHeld(sheet, point.row, point.col)) return false

		const found = this.entry(sheet, point.row, point.col)

		return found === null ? !blankLocked(layout, point.row, point.col) : ((found.tile.flags[found.entry] ?? 0) & CellFlag.LOCKED) === 0
	}

	// A selection the user made (a key, a click, the name box): its active cell must be selectable, else nothing
	// changes. Answers whether it was taken.
	// `tabFrom`: the move is a Tab (or Shift+Tab) from that cell.
	choose(selection: GridSelection, tabFrom?: GridPoint): boolean {
		if (!this.selectable(this.snapshot.sheet, selection.active)) return false

		this.select(selection, tabFrom)

		return true
	}

	// `tabFrom`: the move is a Tab (or Shift+Tab) from that cell, which begins a run of them or goes on with one on
	// the same row; any other move ends the run.
	select(selection: GridSelection, tabFrom?: GridPoint): void {
		const sheet = this.snapshot.sheet
		const prior = this.selections.get(sheet)
		const merges = this.mergesOf(sheet)

		if (tabFrom !== undefined && singleCell(selection, merges) && (prior === undefined || singleCell(prior, merges))) {
			const run = this.tabRun
			const goesOn =
				run !== null &&
				run.sheet === sheet &&
				run.origin.row === tabFrom.row &&
				run.at.row === tabFrom.row &&
				run.at.col === tabFrom.col

			this.tabRun = { sheet, origin: goesOn ? run.origin : tabFrom, at: selection.active }
		} else this.tabRun = null

		this.moves++
		this.selections.set(sheet, selection)

		const reach = this.reach.get(sheet)
		const focus =
			selection.focus.row < SHEET_MAX_ROWS - 1 && selection.focus.col < SHEET_MAX_COLS - 1 ? selection.focus : selection.active

		// The extent may grow with the reach: axes() keys its memo on the extent, so the axes (and the cells drawn) change
		// only when the extent does.
		if (reach === undefined || reach.row < focus.row || reach.col < focus.col)
			this.reach.set(sheet, { row: Math.max(focus.row, reach?.row ?? 0), col: Math.max(focus.col, reach?.col ?? 0) })

		this.update({ selection }, true)
	}

	// Where the run of Tab moves that left the active cell began (the column Enter goes back to), or null when the
	// active cell was not reached by one.
	tabOrigin(): GridPoint | null {
		const run = this.tabRun
		const { sheet, selection } = this.snapshot

		if (run === null || run.sheet !== sheet || !singleCell(selection, this.mergesOf(sheet))) return null

		return run.at.row === selection.active.row && run.at.col === selection.active.col ? run.origin : null
	}

	private activeCell(sheet: SheetId, point: GridPoint): GridActiveCell {
		if (!this.tileHeld(sheet, point.row, point.col)) {
			// Asked for now, whether or not a frame draws it (the cell answers once it arrives).
			const key = cellTileKey(sheet, point.row, point.col)

			if (
				!this.disposed &&
				this.snapshot.failed === null &&
				this.snapshot.sheetError?.sheet !== sheet &&
				!this.inFlight.has(key) &&
				this.layouts.has(sheet)
			)
				this.fetch(sheet, [tileRowOf(point.row), tileColOf(point.col)])

			return NO_ACTIVE
		}

		const found = this.entry(sheet, point.row, point.col)

		if (found === null) {
			const layout = this.layouts.get(sheet)
			const locked = layout !== undefined && blankLocked(layout, point.row, point.col)

			return { text: "", input: "", flags: locked ? CellFlag.LOCKED : 0, known: true }
		}

		const flags = found.tile.flags[found.entry] ?? 0
		const text = entryText(found.tile, found.entry)

		if ((flags & CellFlag.CLIPPED) === 0) return { text, input: entryInput(found.tile, found.entry), flags, known: true }

		// The tile holds only the start of the cell's text: its whole input comes from the cell query, and until it
		// does the entry is not known (an edit starts from the query too).
		const held = this.clipped

		if (held?.sheet === sheet && held.row === point.row && held.col === point.col && held.tile === found.tile) {
			return held.input === null
				? { text, input: entryInput(found.tile, found.entry), flags, known: false }
				: { text, input: held.input, flags, known: true }
		}

		const asked = { sheet, row: point.row, col: point.col, tile: found.tile, input: null as string | null }

		this.clipped = asked
		this.session.query("cell", { sheet, row: point.row, col: point.col }).then(
			detail => {
				if (this.clipped !== asked || this.disposed) return

				asked.input = detail.input
				this.update({})
			},
			() => undefined
		)

		return { text, input: entryInput(found.tile, found.entry), flags, known: false }
	}

	// --- Editing ---

	// An entry open as the grid turns read-only is committed, not dropped (the app's discard prompt then sees it); a
	// refusal, a malformed formula's too, goes to the refusal handler, as the entry can no longer be mended.
	setReadOnly(readOnly: boolean): void {
		if (readOnly === this.snapshot.readOnly) return

		this.update({ readOnly })

		if (readOnly) void this.commitEditing(null)
	}

	canEdit(): boolean {
		return canEditSnapshot(this.snapshot)
	}

	// An edit of the active cell kept back only by its lock on a protected sheet goes to onRefusal as the session's
	// refusal would (Excel says the cell is on a protected sheet); a view-only grid or a failed session says nothing.
	refuseLocked(command: () => SheetCommand): void {
		const snapshot = this.snapshot

		if ((snapshot.active.flags & CellFlag.LOCKED) !== 0 && canEditSnapshot({ ...snapshot, active: NO_ACTIVE }))
			this.onRefusal?.({ reason: "protectedSheet" }, command())
	}

	// A command the grid refuses before the session sees it (one a selection cannot express), told as the session's
	// refusal would be.
	refuse(refusal: SheetRefusal, command: SheetCommand): void {
		this.onRefusal?.(refusal, command)
	}

	// Commands that change the file but not a cell's content (resizing) are allowed.
	canChange(): boolean {
		const { writability, failed, readOnly } = this.snapshot

		return !readOnly && failed === null && writability.state !== "viewOnly" && cellsEditable(this.snapshot)
	}

	// The user set out to edit: the session proves the file (once) and builds its formula engine.
	// Never rejects: a session that cannot answer leaves the writability as it was.
	intent(): Promise<SheetWritability> {
		this.intention ??= (this.edit === null ? Promise.resolve(this.snapshot.writability) : this.edit.intent()).then(
			writability => {
				if (writability !== this.snapshot.writability) this.update({ writability })

				return writability
			},
			() => this.snapshot.writability
		)

		return this.intention
	}

	cellless(sheet: SheetId = this.snapshot.sheet): boolean {
		return celllessSheet(this.snapshot, sheet)
	}

	// A dialog that adds to the open entry (Insert Function) holds it open: its editor losing focus to the dialog
	// leaves it uncommitted, for the dialog to add to or Cancel to leave as it was.
	private entryHeld = false

	holdEntry(held: boolean): void {
		this.entryHeld = held
	}

	// Whether an entry that ended is still being checked: it is not in the session yet.
	entryChecking(): boolean {
		return this.checking !== null
	}

	// Resolves once the entries that ended were sent, so a read or a save asked for now holds them; false when one was
	// dropped by its check.
	entriesSent(): Promise<boolean> {
		return this.checking ?? Promise.resolve(true)
	}

	// The place of an entry that ends now: `ready` resolves once those before it were sent or dropped, and what is asked
	// for from now on waits for `leave` (called once it was sent or dropped itself).
	private takeTurn(): { readonly ready: Promise<boolean> | null; readonly leave: (sent: boolean) => void } {
		const ready = this.checking
		let leave: (sent: boolean) => void = () => undefined
		const turn = new Promise<boolean>(resolve => {
			leave = resolve
		})
		const checking = turn.then(async sent => (ready === null || (await ready)) && sent)

		this.checking = checking
		void checking.then(() => {
			if (this.checking === checking) this.checking = null
		})

		return { ready, leave }
	}

	// Whether an entry editor's blur leaves the entry open.
	holdsEntry(): boolean {
		return this.entryHeld
	}

	// Starts an entry in the active cell (a merge's first) from `text`, or from what the cell holds (its input) when
	// null. False when the cell cannot be edited.
	startEditing(text: string | null, mode: GridEditing["mode"]): boolean {
		if (!this.canEdit()) {
			const { sheet, selection } = this.snapshot
			const { row, col } = this.cellOf(sheet, selection.active)

			this.refuseLocked(() => ({
				type: "cells.set",
				sheet,
				cells: { rows: Uint32Array.of(row), cols: Uint16Array.of(col), inputs: [text ?? ""] }
			}))

			return false
		}

		const { sheet, selection, active } = this.snapshot
		const { row, col } = this.cellOf(sheet, selection.active)
		const initial = active.known ? active.input : null

		void this.intent()
		this.update(
			{
				editing: { sheet, row, col, text: text ?? initial ?? "", initial, fromInput: text === null, mode, invalid: false }
			},
			true
		)

		if (active.known) {
			this.entryQuery = null

			return true
		}

		// What the cell holds is not known (its tile is not held, or holds only the start of its text): it comes from
		// the session, once per entry. An entry started from it and still empty takes it.
		const query = {}

		this.entryQuery = query
		this.session.query("cell", { sheet, row, col }).then(
			detail => {
				const editing = this.snapshot.editing

				if (this.entryQuery !== query || editing?.sheet !== sheet || editing.row !== row || editing.col !== col) return

				this.entryQuery = null
				this.update(
					{
						editing: {
							...editing,
							text: editing.fromInput && editing.text === "" ? detail.input : editing.text,
							initial: detail.input
						}
					},
					true
				)
			},
			() => undefined
		)

		return true
	}

	setEditText(text: string): void {
		const editing = this.snapshot.editing

		if (editing !== null && editing.text !== text) this.update({ editing: { ...editing, text, invalid: false } }, true)
	}

	setEditMode(mode: GridEditing["mode"]): void {
		const editing = this.snapshot.editing

		if (editing !== null && editing.mode !== mode) this.update({ editing: { ...editing, mode } }, true)
	}

	cancelEditing(): void {
		const editing = this.snapshot.editing

		if (editing === null) return

		this.update({ editing: null }, true)
		this.returnTo(editing)
	}

	// The extensions' entry hooks (layers.ts), asked before an entry is written.
	setEntryHooks(hooks: readonly SheetEntryHook[]): void {
		this.entryHooks = hooks
	}

	// Opens an ended entry again on its cell, as it was typed and with `selection` as it was. False when another entry or
	// sheet is shown, or nothing may be edited: it stays ended.
	private reopen(editing: GridEditing, selection: GridSelection, invalid: boolean): boolean {
		const { sheet, editing: open, readOnly } = this.snapshot

		if (editing.sheet !== sheet || open !== null || readOnly) return false

		this.select(selection)
		this.update({ editing: { ...editing, mode: "edit", invalid } })

		return true
	}

	// A refused entry: a malformed formula is open again, marked; one refused for what it holds or where it goes is open
	// again and told, and any other is told only.
	private entryRefused(refusal: SheetRefusal, command: SheetCommand, editing: GridEditing, selection: GridSelection): void {
		if (refusal.reason === "formula" && this.reopen(editing, selection, true)) return
		if (refusesEntry(refusal)) this.reopen(editing, selection, false)

		this.onRefusal?.(refusal, command)
	}

	private entryCell(editing: GridEditing): GridSelection {
		return cellSelection({ row: editing.row, col: editing.col }, this.mergesOf(editing.sheet))
	}

	// An entry the extensions let through (with the text they leave), or what they said instead; the entry is reopened
	// for "edit", with `selection` (its cell). Resolves at once without hooks.
	async checkEntry(
		editing: GridEditing,
		selection?: GridSelection
	): Promise<{ readonly verdict: "commit"; readonly text: string } | { readonly verdict: "edit" | "discard" }> {
		if (this.entryHooks.length === 0) return { verdict: "commit", text: editing.text }

		const answer = await checkEntry(this.entryHooks, { sheet: editing.sheet, row: editing.row, col: editing.col, text: editing.text })

		if (answer.verdict === "edit") this.reopen(editing, selection ?? this.entryCell(editing), editing.invalid)

		return answer
	}

	// Commits the entry and moves the selection to `next` (null: stays; `tabFrom`: by Tab from that cell). The cell
	// shows what was typed until the session answers. Resolves false when the session refused it, or an extension stopped
	// it (layers.ts entry hooks); a malformed formula reopens the entry, marked, and one refused for what it holds
	// (refusesEntry) unmarked. `array`: entered as one array formula over that range (Ctrl+Shift+Enter), written even
	// unchanged, as an ordinary formula becomes an array one.
	async commitEditing(next: GridSelection | null, tabFrom?: GridPoint, array?: SheetRange): Promise<boolean> {
		const editing = this.snapshot.editing

		if (editing === null) return true

		this.entryQuery = null

		if (array !== undefined || editingChanged(editing)) return this.track(() => this.commitEntry(editing, next, tabFrom, array))

		this.endEntry(editing, next, tabFrom)

		return true
	}

	private endEntry(editing: GridEditing, next: GridSelection | null, tabFrom?: GridPoint): void {
		this.update({ editing: null })
		this.returnTo(editing)

		if (next !== null && editing.sheet === this.snapshot.sheet) this.select(next, tabFrom)
	}

	private async commitEntry(
		editing: GridEditing,
		next: GridSelection | null,
		tabFrom: GridPoint | undefined,
		array: SheetRange | undefined
	): Promise<boolean> {
		const key = pendingKey(editing.sheet, editing.row, editing.col)
		const commit = ++this.commits
		const owns = (): boolean => this.pendingOwners.get(key) === commit
		const release = (): void => {
			if (!owns()) return

			this.pending.delete(key)
			this.pendingOwners.delete(key)
		}

		this.pending.set(key, editing.text)
		this.pendingOwners.set(key, commit)

		const { ready, leave } = this.takeTurn()
		let sent: Promise<SheetCommandResult> | null = null
		let command: SheetCommand
		let text: string

		this.endEntry(editing, next, tabFrom)

		const origin = this.origin()
		const undos = this.undos

		try {
			const checked = await this.checkEntry(editing)

			if (ready !== null) await ready

			if (checked.verdict !== "commit") return false

			text = checked.text

			if (text !== editing.text && owns()) this.pending.set(key, text)

			command =
				array === undefined
					? {
							type: "cells.set",
							sheet: editing.sheet,
							cells: { rows: Uint32Array.of(editing.row), cols: Uint16Array.of(editing.col), inputs: [text] }
						}
					: { type: "cells.array", sheet: editing.sheet, range: array, entry: text }
			sent = this.command(command, false, true, origin)
		} finally {
			leave(sent !== null)

			if (sent === null) {
				release()
				this.repaint()
			}
		}

		let result: SheetCommandResult

		try {
			result = await sent
		} catch {
			// The session failed (a "failed" event says so): the entry was not kept.
			release()
			this.repaint()

			return false
		}

		release()

		if (!result.ok) {
			// An array entry keeps its range selected, so entering it again fills the same block.
			this.entryRefused(
				result.refusal,
				command,
				editing,
				array === undefined
					? this.entryCell(editing)
					: {
							active: { row: editing.row, col: editing.col },
							anchor: { row: array.startRow, col: array.startCol },
							focus: { row: array.endRow, col: array.endCol },
							ranges: [array]
						}
			)
			this.repaint()

			return false
		}

		this.repaint()

		if (text !== "" && array === undefined) {
			// One after another: each reads the tables as the one before left them (its answer carries the layout). After
			// an undo asked for meanwhile, a step more would end its redo, and grow the table over the entry undone.
			const expansion = this.expansion.then(() =>
				undos === this.undos ? this.expandTable(editing.sheet, editing.row, editing.col) : undefined
			)

			this.expansion = expansion
			await expansion
		}

		return true
	}

	// Commits the entry to every cell selected on its sheet (Ctrl+Enter), the selection left as it is; checked and
	// refused as commitEditing's is, reopened with the same cells selected.
	async fillEditing(): Promise<boolean> {
		const editing = this.snapshot.editing

		if (editing === null) return true

		this.entryQuery = null

		return this.track(() => this.fillEntry(editing))
	}

	private async fillEntry(editing: GridEditing): Promise<boolean> {
		const { ready, leave } = this.takeTurn()
		let sent: Promise<SheetCommandResult> | null = null
		let command: SheetCommand

		this.endEntry(editing, null)

		const origin = this.origin()
		const selection = this.snapshot.selection

		try {
			const checked = await this.checkEntry(editing, selection)

			if (ready !== null) await ready

			if (checked.verdict !== "commit") return false

			void this.intent()
			command = {
				type: "fill.entry",
				sheet: editing.sheet,
				ranges: selection.ranges,
				entry: checked.text,
				from: { row: editing.row, col: editing.col }
			}
			sent = this.command(command, false, true, origin)
		} finally {
			leave(sent !== null)
		}

		let result: SheetCommandResult

		try {
			result = await sent
		} catch {
			// The session failed (a "failed" event says so): the entry was not kept.
			return false
		}

		if (!result.ok) this.entryRefused(result.refusal, command, editing, selection)

		return result.ok
	}

	// An entry typed just below or right of a table grows it (Excel's AutoExpansion), as an undo step of its own; one
	// the session refuses (the table cannot grow there) leaves the entry as it was.
	private async expandTable(sheet: SheetId, row: number, col: number): Promise<void> {
		if (this.disposed) return

		const tables = this.layouts.get(sheet)?.extensions?.tables?.tables

		if (tables === undefined) return

		const grow = tableExpansion(tables, row, col)

		if (grow === null) return

		try {
			await this.command({ type: "table.resize", sheet, row: grow.row, col: grow.col, range: grow.range }, false, true, this.origin())
		} catch {
			// The session failed: a "failed" event says so.
		}
	}

	// --- Clipboard ---

	// A copy or cut the session answered: a paste names its id, and its range shows a moving border.
	setClip(clip: SheetGridClip): void {
		this.clip = clip
		this.clipShown = true
		this.repaint()
		this.clipChanged()
	}

	// The moving border showing another copy or none (setClip, cancelClip, an edit, undo, redo); returns the detach.
	onClip(listener: () => void): () => void {
		this.clipListeners.add(listener)

		return () => {
			this.clipListeners.delete(listener)
		}
	}

	private clipChanged(): void {
		for (const listener of this.clipListeners) listener()
	}

	// The id a paste of the latest copy names; none once a cut was cancelled.
	clipId(): number | undefined {
		return this.clip?.id
	}

	// The copy or cut the moving border goes round, null when none shows.
	clipMark(): SheetGridClip | null {
		return this.clipShown ? this.clip : null
	}

	// Esc or an edit, as in Excel: the moving border goes, and a cut no longer moves its cells (a copy still pastes
	// with its formulas and formats). False when no border showed.
	cancelClip(): boolean {
		if (!this.clipShown) return false

		this.clipShown = false

		if (this.clip?.cut === true) this.clip = null

		this.repaint()
		this.clipChanged()

		return true
	}

	// After a command that changed the file: a paste of the copy keeps its border, a paste of the cut ends it (its
	// cells now live where they were pasted, which a paste again copies from), anything else cancels it. The row fit an
	// edit calls for is the grid's own, and the edit already told.
	private clipAfter(command: SheetCommand): void {
		const clip = this.clip

		if (command.type === "axis.fit") return

		if (clip === null || !this.clipShown) return

		if ((command.type === "clipboard.paste" || command.type === "clipboard.pasteHtml") && command.clip === clip.id) {
			// Paste Values and Paste Special paste a cut as a copy: the cut still waits.
			if (!clip.cut || (command.type === "clipboard.paste" && (command.values === true || command.special !== undefined))) return

			this.clip = { ...clip, cut: false }
			this.clipShown = false
			this.repaint()
			this.clipChanged()

			return
		}

		this.cancelClip()
	}

	// --- Commands ---

	// A grid without an edit API refuses every change as read-only.
	private refused(): Promise<Extract<SheetCommandResult, { ok: false }>> {
		return Promise.resolve({ ok: false, refusal: { reason: "readOnly" }, state: this.snapshot.state })
	}

	// Opens, commits or rolls back the session's history group (SheetEditApi.group), and applies its change. The steps
	// made through the grid meanwhile become the group's one step; a rollback brings back what could be redone before.
	group(action: SheetGroupAction): Promise<SheetGroupResult> {
		return this.track(() => this.runGroup(action))
	}

	private async runGroup(action: SheetGroupAction): Promise<SheetGroupResult> {
		const moves = this.moves

		if (this.checking !== null) await this.checking
		if (action === "rollback") this.fitter.hold()

		let result: SheetGroupResult | null = null

		try {
			result = await (this.edit?.group(action) ?? this.refused())
			this.settle(result, null, moves)
		} finally {
			if (action === "rollback") this.fitter.release(result?.ok === true)
		}

		this.lastGroup = result.ok && action === "commit" && result.steps > 0 ? { id: ++this.groups, undone: 0 } : null

		if (!result.ok) return result

		if (action === "begin") {
			this.historyGroup = { from: this.shifts.undo.length, redo: this.shifts.redo }

			return result
		}

		const group = this.historyGroup
		const made = this.shifts.undo.splice(group?.from ?? this.shifts.undo.length)

		this.historyGroup = null

		if (action === "commit") {
			// Edits sent to the session directly leave no grid command to clear what could be redone.
			if (result.steps > 0) {
				this.shifts.undo.push(merged(made))
				this.shifts.redo = []
				this.cancelClip()
			}
		} else {
			this.cancelClip()

			for (let k = made.length - 1; k >= 0; k--) this.follow(made[k] ?? null, true)

			if (group !== null) this.shifts.redo = group.redo
		}

		return result
	}

	// The last committed group's step while nothing was done since but undos and redos, and it is on top (applied) or was
	// the last step undone; null otherwise. Another group's step has another id.
	groupStep(): { readonly id: number; readonly applied: boolean } | null {
		const last = this.lastGroup

		return last === null || last.undone < 0 || last.undone > 1 ? null : { id: last.id, applied: last.undone === 0 }
	}

	// An undo (1) or redo (-1) answered, before its change is applied; `possible`: there was a step to take.
	private stepped(result: SheetCommandResult, by: 1 | -1, possible: boolean): void {
		if (!result.ok || this.lastGroup === null) return

		// A later change came before the answer: whether there was a step to take is no longer known.
		if (result.change.state.version < this.snapshot.state.version) this.lastGroup = null
		else if (possible) this.lastGroup.undone += by
	}

	// Runs what sends an edit (or ends an entry) as one not answered yet until it is through.
	private async track<T>(run: () => Promise<T>): Promise<T> {
		this.open++

		try {
			const answer = run()

			this.tellUnsettled()

			return await answer
		} finally {
			this.open--
			this.tellUnsettled()

			if (this.open === 0) for (const resolve of this.idle.splice(0)) resolve()
		}
	}

	private tellUnsettled(): void {
		const { unsettled, state, active } = this.snapshot

		if (unsettled !== (this.open > 0 && !state.dirty)) this.update({ active }, true)
	}

	// Resolves once every entry ended and every edit, undo, redo and group call sent, those sent meanwhile included, is
	// answered and applied.
	async answered(): Promise<void> {
		while (this.open > 0) await new Promise<void>(resolve => this.idle.push(resolve))
	}

	// Runs a command and applies its change, after the entries that ended before it. `report`: a refusal goes to
	// onRefusal. `follow`: what it selects (a paste its cells) is selected and shown; without it the selections and the
	// sheet shown stay the user's. `entry`: what an ended entry itself is written with, as it stood when it ended; it
	// waits for no other. Nor does a row fit: it belongs to an edit already made, and goes ahead of the entries and undos
	// that came after.
	command(command: SheetCommand, report = true, follow = true, entry?: CommandOrigin): Promise<SheetCommandResult> {
		const entries = entry === undefined && command.type !== "axis.fit" ? this.checking : null

		return this.track(() => this.runCommand(command, report, entry ?? this.origin(follow), entries))
	}

	// Without `follow` no count of moves is the one a command went out at.
	private origin(follow = true): CommandOrigin {
		const { sheet, group } = this.snapshot

		return { sheet, group, moves: follow ? this.moves : -1 }
	}

	private async runCommand(
		command: SheetCommand,
		report: boolean,
		{ sheet, group, moves }: CommandOrigin,
		entries: Promise<boolean> | null
	): Promise<SheetCommandResult> {
		// A cell edit of the sheet shown goes to every sheet grouped with it, as one step.
		const sent: SheetCommand =
			group.length > 1 && SHEET_GROUP_COMMANDS.has(command.type) && "sheet" in command && command.sheet === sheet
				? { type: "sheets.group", sheets: [sheet, ...group.filter(id => id !== sheet)], command }
				: command

		if (entries !== null) await entries

		const result = await (this.edit?.command(sent) ?? this.refused())
		// Changes before this answer arrived before it: a newer version is this command's step.
		const before = this.snapshot.state.version

		// An older one: a later change came first, and the command may have made a step. A row fit is the grid's own, and
		// leaves an undone group's step undone.
		if (result.ok && result.change.state.version !== before && !(command.type === "axis.fit" && this.lastGroup?.undone === 1))
			this.lastGroup = null

		this.settle(result, report ? command : null, moves)

		if (result.ok && result.change.state.version > before) {
			// A step the session can undo: the size layer's shift is kept beside it.
			if (!TEXT_KINDS.has(this.kind) || !VIEW_COMMANDS.has(command.type)) {
				const step: SheetShiftStep | null =
					command.type === "axis.insert" || command.type === "axis.delete" ? shiftStep(command) : null

				this.shifts.undo.push(step)
				this.shifts.redo = []
				this.follow(step, false)
			}

			if (repeatable(command)) this.lastRepeatable = withoutConsent(command)

			this.clipAfter(command)
		}

		return result
	}

	// The last command again, on `selection` of the sheet shown (F4): null when there is none to repeat.
	repeat(selection: { readonly ranges: readonly SheetRange[] }): Promise<SheetCommandResult> | null {
		const last = this.lastRepeatable
		const range = selection.ranges[selection.ranges.length - 1]

		if (last === null || range === undefined) return null

		const sheet = this.snapshot.sheet
		let next: SheetCommand

		// Several spans: the selection's own, as many as it has.
		if (last.type === "axis.insert" || last.type === "axis.delete")
			next =
				"spans" in last
					? axisMove(last.type, sheet, last.axis, selection.ranges)
					: { ...last, sheet, at: last.axis === "rows" ? range.startRow : range.startCol }
		else next = { ...last, sheet, ranges: selection.ranges } as SheetCommand

		return this.command(next)
	}

	undo(): Promise<SheetCommandResult> {
		this.undos++

		return this.track(() => this.runStep("undo"))
	}

	redo(): Promise<SheetCommandResult> {
		return this.track(() => this.runStep("redo"))
	}

	private async runStep(which: "undo" | "redo"): Promise<SheetCommandResult> {
		const moves = this.moves
		const undoing = which === "undo"

		if (this.checking !== null) await this.checking

		this.fitter.hold()

		try {
			const result = await (this.edit?.[which]() ?? this.refused())
			const { version, canUndo, canRedo } = this.snapshot.state

			this.stepped(result, undoing ? 1 : -1, undoing ? canUndo : canRedo)
			this.settle(result, which, moves)

			if (!result.ok) return result

			this.cancelClip()

			// With nothing to undo or redo the session answers with the version it had: no step moves.
			if (result.change.state.version > version) {
				const step = (undoing ? this.shifts.undo : this.shifts.redo).pop() ?? null

				;(undoing ? this.shifts.redo : this.shifts.undo).push(step)
				this.follow(step, undoing)
			}

			return result
		} finally {
			this.fitter.release()
		}
	}

	private follow(step: SheetShiftStep | null, revert: boolean): void {
		if (step === null) return

		const layer = this.keepsSizes() ? this.sizeLayer : null
		const shifts = revert ? [...step.shifts].reverse() : step.shifts

		for (const { sheet, ...rest } of shifts) {
			const shift: SheetGridShift = { ...rest, revert }

			layer?.follow(sheet, shift)

			for (const listener of this.shiftListeners) listener(sheet, shift)
		}
	}

	// `moves`: the selection moves counted when the command was sent.
	private settle(result: SheetCommandResult, reported: SheetCommand | "undo" | "redo" | null, moves: number): void {
		if (result.ok) {
			this.apply(result.change, moves, true)

			return
		}

		if (result.state.version >= this.snapshot.state.version && result.state !== this.snapshot.state)
			this.update({ state: result.state })
		if (reported !== null) this.onRefusal?.(result.refusal, reported)
	}

	// --- Changes and events ---

	handleEvent(event: SheetEvent): void {
		switch (event.type) {
			case "change":
				this.apply(event.change)
				break
			case "sheetReady":
				this.update({ sheets: this.snapshot.sheets.map(sheet => (sheet.id === event.sheet.id ? event.sheet : sheet)) })
				this.storeLayout(event.sheet.id, event.layout)
				break
			case "writability":
				this.update({ writability: event.writability })
				break
			case "engine":
				this.update({ engine: event.state })
				break
			case "circularReferences":
				this.update({ circular: event.cells })
				break
			case "failed":
				this.inFlight.clear()
				this.update({ failed: event.message, editing: null })
				break
			case "progress":
				break
		}
	}

	// A change, as a command answer or an event carries it: patches folded into held tiles (or kept for tiles still
	// on their way), invalidated tiles dropped, layouts, the sheet list, styles and the selection taken. `moves`: for
	// a command's answer, the selection moves counted when it was sent; its selection is dropped once the user moved.
	// `edited`: the answer to a command, an undo or a redo that went through, counted in the same snapshot.
	apply(change: SheetChange, moves = this.moves, edited = false): void {
		if (this.disposed) return

		this.fitter.changed(change)

		const patched = new Set<number>()

		for (const patch of change.patches) {
			const key = tileKey(patch.sheet, patch.tileRow, patch.tileCol)
			const flight = this.inFlight.get(key)

			patched.add(key)

			if (flight !== undefined) {
				if (patch.mode === "replace" && (flight.replacement === null || flight.replacement.version <= patch.version))
					flight.replacement = patch
				else flight.stale = true

				continue
			}

			this.tiles.patch(patch)
		}

		for (const region of change.invalidated) {
			this.tiles.invalidate(region, patched)

			for (const [key, flight] of this.inFlight) {
				if (!patched.has(key) && regionHoldsTile(region, tileKeySheet(key), tileKeyRow(key), tileKeyCol(key))) {
					flight.stale = true
					flight.replacement = null
				}
			}
		}

		this.flushReleases()

		for (const patch of change.layouts) {
			const held = this.layouts.get(patch.sheet)

			if (held === undefined || held.version > change.state.version) continue

			this.layouts.set(patch.sheet, { ...held, ...patch.layout, version: change.state.version })
		}

		if (change.styles !== undefined) this.appendStyles(change.styles)

		const update: { -readonly [K in keyof SheetGridSnapshot]?: SheetGridSnapshot[K] } = {}

		if (edited) update.edits = this.snapshot.edits + 1

		if (change.sheets !== undefined) {
			const ids = new Set(change.sheets.map(sheet => sheet.id))

			for (const sheet of this.layouts.keys()) {
				if (ids.has(sheet)) continue

				this.layouts.delete(sheet)
				this.selections.delete(sheet)
				this.reach.delete(sheet)
				this.tiles.dropSheet(sheet)
			}

			this.flushReleases()
			update.sheets = change.sheets

			const { sheet: shown, sheets } = this.snapshot
			const wasVisible = sheets.find(sheet => sheet.id === shown)?.state === "visible"
			const state = change.sheets.find(sheet => sheet.id === shown)?.state

			// The sheet shown is gone, or was hidden by this change; one hidden before was opened on purpose and stays.
			if (state === undefined || (wasVisible && state !== "visible")) {
				const next =
					nextShown(sheets, shown, change.sheets) ??
					(change.sheets.find(sheet => sheet.state === "visible") ?? change.sheets[0])?.id

				if (next !== undefined) {
					update.sheet = next
					update.editing = null

					if (!this.layouts.has(next)) this.loadLayout(next)
				}
			}
		}

		if (change.state.version >= this.snapshot.state.version) update.state = change.state

		const selection = moves === this.moves ? change.selection : undefined

		if (selection !== undefined) {
			const layout = this.layouts.get(selection.sheet)
			const next = fromSelectionState(selection, layout === undefined ? [] : this.merges(layout))

			this.selections.set(selection.sheet, next)

			if (selection.sheet !== (update.sheet ?? this.snapshot.sheet)) {
				update.sheet = selection.sheet
				update.editing = null
			}
		}

		const sheet = update.sheet ?? this.snapshot.sheet
		const layout = this.layouts.get(sheet) ?? null

		update.layout = layout
		update.selection = this.selections.get(sheet) ?? fromSelectionState(layout?.selection, layout === null ? [] : this.merges(layout))
		this.axesMemo = null
		this.update(update)
	}
}
