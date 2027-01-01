import type { Slicing } from "../slicing"
import type {
	SheetAbortSignal,
	SheetAxis,
	SheetCell,
	SheetCellDetailMap,
	SheetCellDetailName,
	SheetCommandOf,
	SheetCommandType,
	SheetId,
	SheetLayoutExtensionMap,
	SheetLayoutExtensionName,
	SheetProtectedAction,
	SheetQueryName,
	SheetQueryRequest,
	SheetQueryResult,
	SheetRange,
	SheetRefusal,
	SheetRenderStyle,
	SheetSelectionState,
	SheetSessionSettings,
	SheetStateExtensionMap,
	SheetStateExtensionName,
	SheetTileLayerMap,
	SheetTileLayerName
} from "./protocol"

// Where commands, queries and per-tile, per-layout and per-cell data come from. Each feature is one module
// exporting a SheetFeature: its handlers for the names it declared (protocol.ts, by declaration merging). A session
// is built from a list of features (sheetRegistry); nothing dispatches on a command's type by a switch, and two
// features never share a file. A name registered twice is an error when the registry is built.
//
// D is the document a session's features work on (the xlsx session's own document, or a text file's): a feature
// is written for one kind of document.

// What an edit tells the session it changed, so the session can recalculate, patch the client's tiles and
// layouts, and say where the selection goes. Undo and redo report the same way. Over-reporting costs only work.
export interface SheetChangeSink {
	// Values or formulas changed: their dependents are recalculated and their tiles patched.
	content(sheet: SheetId, range: SheetRange): void
	// Only how the cells look changed.
	look(sheet: SheetId, range: SheetRange): void
	// Rows or columns at and after `at` moved by `count` (negative when deleted): every tile past `at` is invalid.
	moved(sheet: SheetId, axis: SheetAxis, at: number, count: number): void
	// The sheet's layout changed (sizes, merges, pane, protection, a layout extension).
	layout(sheet: SheetId): void
	// The sheet list changed (added, deleted, moved, renamed, hidden, tab colour).
	sheets(): void
	// What a state extension carries changed alone (a workbook-wide setting): the change goes out as one.
	state?(): void
	select(sheet: SheetId, selection: SheetSelectionState): void
}

export interface SheetReadContext<D> {
	readonly doc: D
	readonly settings: SheetSessionSettings
	// The in-thread host's slices: long work yields at each one. In a worker host only a ready hook has them (the
	// host's turns).
	readonly slicing: Slicing | undefined
	readonly signal: SheetAbortSignal | undefined
	// The session's version (SheetDocState.version) when the call runs: what a query's answer reflects.
	readonly version: number
	// The state the cells are in (SheetSession's history): equal ids, equal cells; another after an edit, undo or redo.
	readonly edited: number
	// Work a feature does after a call, in turns of its own (statistics read again after a large edit, while its tiles
	// show what it last knew): what it resolves with patches those tiles, as a ready hook's result does. Absent where
	// the session runs nothing later; the feature then does the work at once. The work reads with the context it is
	// given, not the call's.
	readonly later?: (sheet: SheetId, work: (context: SheetReadContext<D>) => Promise<SheetReadyResult>) => void
	// Builds the workbook's engine where it has none, for a feature that calculates with it (a rule's formula only it
	// calculates), what the build shows going out as a change; resolves once that is done (built, or nothing to build).
	// Absent where the session builds none.
	readonly engine?: () => Promise<void>
	// For long work that may end early, its caller asking again: the slices it yields at (the host's, or a worker
	// host's macrotask turns, between which requests arrive) and whether another call now waits behind it in the
	// session's queue. Absent outside the queue or where the host gives no turns.
	readonly yielding?: { readonly slicing: Slicing; readonly waiting: () => boolean }
}

export interface SheetCommandContext<D> extends SheetReadContext<D> {
	readonly changes: SheetChangeSink
}

// One undoable edit, kept in the session's history (budgeted by `bytes`). Undo and redo report their changes
// as the edit did.
export interface SheetEditStep {
	// What the step retains, estimated.
	readonly bytes: number
	// The cells a replace changed (SheetCommandResult.replaced).
	readonly replaced?: number
	// Settling after the edit (SheetSessionDocument.settle) left results uncalculated that the step therefore lacks:
	// settling after its undo or redo stores what it calculates.
	readonly unsettled?: boolean
	undo(changes: SheetChangeSink): void | Promise<void>
	redo(changes: SheetChangeSink): void | Promise<void>
}

// Bytes undo steps keep beside the sheets: the sheet data that left a sheet while a step held it, what of it came back,
// and the copies steps made.
export interface SheetHeldBytes {
	readonly left: number
	// Of `left`, data made since it was last asked: no step older than that can hold it.
	readonly made: number
	readonly back: number
	readonly copied: number
}

export const NOTHING_HELD: SheetHeldBytes = { left: 0, made: 0, back: 0, copied: 0 }

// A step, a refusal, or null when the command ran and changed nothing.
export type SheetHandled = SheetEditStep | { readonly refused: SheetRefusal } | null

// What the session checks before any handler runs, so no feature repeats it.
export interface SheetCommandInfo {
	// Changes the file: refused while the session is view-only, and waits for the proof.
	readonly write: boolean
	// The sheet protection attribute that allows it (§18.3.1.85); without one, a write to a protected sheet is
	// allowed only on unlocked cells, as the handler's check decides.
	readonly protection?: SheetProtectedAction
	// Changes the workbook's structure: refused under workbookProtection lockStructure.
	readonly structure?: boolean
	// Runs on a sheet that is not a worksheet (a chartsheet's chart). Without it, and without `structure`, a command
	// naming such a sheet is refused, as it has no cells to change.
	readonly anySheet?: boolean
}

// Where a menu or toolbar would apply a command.
export interface SheetTarget {
	readonly sheet: SheetId
	readonly ranges: readonly SheetRange[]
}

export interface SheetCommandHandler<D, T extends SheetCommandType> {
	readonly info: SheetCommandInfo
	// Whether it could run on `target` (commandState): cheap, as menus ask often. Null when it could.
	check?(context: SheetReadContext<D>, target: SheetTarget): SheetRefusal | null
	run(context: SheetCommandContext<D>, command: SheetCommandOf<T>): SheetHandled | Promise<SheetHandled>
	// Whether `next` alone comes to the same as `queued` and then `next`: `queued` has not started and nothing was sent
	// between them, so `next` runs in its place, as one step (a held key, faster than its results are calculated).
	replaces?(document: D, queued: SheetCommandOf<T>, next: SheetCommandOf<T>): boolean
}

export interface SheetQueryHandler<D, Q extends SheetQueryName> {
	run(context: SheetReadContext<D>, request: SheetQueryRequest<Q>): SheetQueryResult<Q> | Promise<SheetQueryResult<Q>>
}

// A tile while the session builds it: the base entries are in, each feature's producer then adds its flags,
// styles and layers. Rows and columns are the sheet's.
export interface SheetTileBuilder {
	readonly sheet: SheetId
	readonly firstRow: number
	readonly firstCol: number
	readonly count: number
	// The entry of a cell, or -1.
	find(row: number, col: number): number
	// The entry of a cell, added empty when it has none (a note on a blank cell), with the lock the cell has.
	entry(row: number, col: number): number
	style(entry: number): number
	text(entry: number): string | null
	flags(entry: number): number
	addFlags(entry: number, flags: number): void
	setStyle(entry: number, style: number): void
	// A render style by its index (an entry's, as earlier features left it).
	styleOf(index: number): SheetRenderStyle
	// What the entry shows, and what editing it starts from (null: its text): a format a feature applies over the
	// cell's own (a conditional format's number format, a value hidden behind a data bar).
	setText(entry: number, text: string, input: string | null): void
	// The session's index of a look (interned; new ones reach the client with the tile).
	intern(style: SheetRenderStyle): number
	// Built entries are final: a layer refers to entries by the indices find and entry return.
	layer<L extends SheetTileLayerName>(name: L, value: SheetTileLayerMap[L]): void
	// A layer an earlier feature set on this tile (its entry indices as built).
	layerOf<L extends SheetTileLayerName>(name: L): SheetTileLayerMap[L] | undefined
}

export type SheetTileProducer<D> = (context: SheetReadContext<D>, tile: SheetTileBuilder) => void

// The cells whose look follows other cells' content (a conditional format over its range's values, a rule's formula
// reading cells elsewhere): told that `range` of `sheet` changed (its content, or cells moved there by a structure
// edit), a feature adds the ranges whose tiles must be built again, on any sheet. Called before the change's tiles
// are patched, also for undo, redo and recalculated results; a feature drops what it cached for those cells here.
export type SheetDependentsHook<D> = (
	context: SheetReadContext<D>,
	sheet: SheetId,
	range: SheetRange,
	add: (sheet: SheetId, range: SheetRange) => void
) => void

// The cells whose look follows which rows and columns are shown (a table's row stripes, banded over its visible rows):
// told that `sheet`'s layout changed, a feature adds the ranges whose tiles must be built again. Called before the
// change's tiles are patched, also for undo and redo.
export type SheetLayoutDependentsHook<D> = (
	context: SheetReadContext<D>,
	sheet: SheetId,
	add: (sheet: SheetId, range: SheetRange) => void
) => void

export type SheetLayoutProducers<D> = {
	readonly [K in SheetLayoutExtensionName]?: (context: SheetReadContext<D>, sheet: SheetId) => SheetLayoutExtensionMap[K] | undefined
}

export type SheetStateProducers<D> = {
	readonly [K in SheetStateExtensionName]?: (context: SheetReadContext<D>) => SheetStateExtensionMap[K] | undefined
}

// What a feature's ready hook found on a sheet: the cells whose tiles show it, and whether the sheet's layout does.
export interface SheetReadyResult {
	readonly ranges: readonly SheetRange[]
	readonly layout?: boolean
}

// Loads what a feature reads beside a sheet's own part (another part of the package): tile and layout producers are
// synchronous, so they show it once it has landed. Tiles and layouts never wait for it; the session patches those
// built before it landed. Rejects (with an Error saying why) when the feature cannot read what it needs: the feature
// then shows nothing on the sheet and refuses its commands there, and the session reports it (featureUnavailable).
export type SheetReadyHook<D> = (context: SheetReadContext<D>, sheet: SheetId) => Promise<SheetReadyResult>

// Told, after the dependents hooks, everything a change touched: every range whose content or look changed, and every
// sheet whose layout changed (sizes, hidden rows and columns, merges). For what follows how cells look or which are
// shown rather than their content (a chart's cached text, which reads the cells' number formats; a chart that plots
// visible cells only). It adds nothing to the change; also called for undo, redo and recalculated results.
export type SheetObserveHook<D> = (
	context: SheetReadContext<D>,
	change: { readonly ranges: ReadonlyMap<SheetId, readonly SheetRange[]>; readonly layouts: ReadonlySet<SheetId> }
) => void

// Brings what the file keeps beside the cells up to date before a save writes it (a chart's cached values read again
// from the cells it shows). Runs in the session's queue, before the document saves; it records no history. What it
// returns puts back what it wrote, called once the document has saved (or failed to): its writes are that save's only.
export type SheetSaveHook<D> = (context: SheetReadContext<D>) => SheetSaveUndo | Promise<SheetSaveUndo>

export type SheetSaveUndo = (() => void) | void

export type SheetCellDetailProducers<D> = {
	readonly [K in SheetCellDetailName]?: (context: SheetReadContext<D>, cell: SheetCell) => SheetCellDetailMap[K] | undefined
}

export type SheetCommandHandlers<D> = { readonly [T in SheetCommandType]?: SheetCommandHandler<D, T> }

export type SheetQueryHandlers<D> = { readonly [Q in SheetQueryName]?: SheetQueryHandler<D, Q> }

export interface SheetFeature<D> {
	// Unique in a registry; names the feature in errors and logs.
	readonly id: string
	readonly commands?: SheetCommandHandlers<D>
	readonly queries?: SheetQueryHandlers<D>
	// Run on every tile built, in feature order.
	readonly tiles?: SheetTileProducer<D>
	// Started once per sheet, when the sheet is first opened or asked for.
	readonly ready?: SheetReadyHook<D>
	readonly dependents?: SheetDependentsHook<D>
	readonly layoutDependents?: SheetLayoutDependentsHook<D>
	readonly layout?: SheetLayoutProducers<D>
	// Carried by the session's state (SheetDocState), sent with every change: what is the workbook's, not a sheet's.
	readonly state?: SheetStateProducers<D>
	readonly cell?: SheetCellDetailProducers<D>
	readonly save?: SheetSaveHook<D>
	readonly observe?: SheetObserveHook<D>
}

// Infers a feature's document from its handlers.
export function defineSheetFeature<D>(feature: SheetFeature<D>): SheetFeature<D> {
	return feature
}

export interface SheetRegistry<D> {
	readonly features: readonly SheetFeature<D>[]
	command<T extends SheetCommandType>(type: T): SheetCommandHandler<D, T> | undefined
	// The feature a command or query belongs to.
	owner(name: SheetCommandType | SheetQueryName): string | undefined
	query<Q extends SheetQueryName>(name: Q): SheetQueryHandler<D, Q> | undefined
	readonly tiles: readonly SheetTileProducer<D>[]
	// Each ready hook with its feature's id.
	readonly ready: readonly (readonly [string, SheetReadyHook<D>])[]
	// Each dependents hook with its feature's id.
	readonly dependents: readonly (readonly [string, SheetDependentsHook<D>])[]
	// Each layout dependents hook, in feature order.
	readonly layoutDependents: readonly SheetLayoutDependentsHook<D>[]
	readonly layout: readonly (readonly [SheetLayoutExtensionName, (context: SheetReadContext<D>, sheet: SheetId) => unknown])[]
	readonly state: readonly (readonly [SheetStateExtensionName, (context: SheetReadContext<D>) => unknown])[]
	readonly cell: readonly (readonly [SheetCellDetailName, (context: SheetReadContext<D>, cell: SheetCell) => unknown])[]
	// Each save hook, in feature order.
	readonly save: readonly SheetSaveHook<D>[]
	// Each observe hook, in feature order.
	readonly observe: readonly SheetObserveHook<D>[]
}

function claim(owners: Map<string, string>, kind: string, name: string, feature: string): void {
	const owner = owners.get(name)

	if (owner !== undefined) throw new Error(`Sheet ${kind} "${name}" is registered by both "${owner}" and "${feature}"`)

	owners.set(name, feature)
}

// A registry over `features`. Throws when two features register the same command, query, layout extension or
// cell detail, or share an id.
export function sheetRegistry<D>(features: readonly SheetFeature<D>[]): SheetRegistry<D> {
	const ids = new Set<string>()
	const owners = new Map<string, string>()
	const commands = new Map<string, unknown>()
	const queries = new Map<string, unknown>()
	const extensionOwners = new Map<string, string>()
	const tiles: SheetTileProducer<D>[] = []
	const ready: (readonly [string, SheetReadyHook<D>])[] = []
	const dependents: (readonly [string, SheetDependentsHook<D>])[] = []
	const layoutDependents: SheetLayoutDependentsHook<D>[] = []
	const layout: (readonly [SheetLayoutExtensionName, (context: SheetReadContext<D>, sheet: SheetId) => unknown])[] = []
	const state: (readonly [SheetStateExtensionName, (context: SheetReadContext<D>) => unknown])[] = []
	const cell: (readonly [SheetCellDetailName, (context: SheetReadContext<D>, cell: SheetCell) => unknown])[] = []
	const save: SheetSaveHook<D>[] = []
	const observe: SheetObserveHook<D>[] = []

	for (const feature of features) {
		if (ids.has(feature.id)) throw new Error(`Sheet feature "${feature.id}" is registered twice`)

		ids.add(feature.id)

		for (const [type, handler] of Object.entries(feature.commands ?? {})) {
			if (handler === undefined) continue

			claim(owners, "command", type, feature.id)
			commands.set(type, handler)
		}

		for (const [name, handler] of Object.entries(feature.queries ?? {})) {
			if (handler === undefined) continue

			claim(owners, "query", name, feature.id)
			queries.set(name, handler)
		}

		if (feature.tiles !== undefined) tiles.push(feature.tiles)
		if (feature.ready !== undefined) ready.push([feature.id, feature.ready])
		if (feature.dependents !== undefined) dependents.push([feature.id, feature.dependents])
		if (feature.layoutDependents !== undefined) layoutDependents.push(feature.layoutDependents)
		if (feature.save !== undefined) save.push(feature.save)
		if (feature.observe !== undefined) observe.push(feature.observe)

		for (const [name, produce] of Object.entries(feature.layout ?? {})) {
			if (produce === undefined) continue

			claim(extensionOwners, "layout extension", name, feature.id)
			layout.push([name as SheetLayoutExtensionName, produce as (context: SheetReadContext<D>, sheet: SheetId) => unknown])
		}

		for (const [name, produce] of Object.entries(feature.state ?? {})) {
			if (produce === undefined) continue

			claim(extensionOwners, "state extension", `state:${name}`, feature.id)
			state.push([name as SheetStateExtensionName, produce as (context: SheetReadContext<D>) => unknown])
		}

		for (const [name, produce] of Object.entries(feature.cell ?? {})) {
			if (produce === undefined) continue

			claim(extensionOwners, "cell detail", `cell:${name}`, feature.id)
			cell.push([name as SheetCellDetailName, produce as (context: SheetReadContext<D>, cell: SheetCell) => unknown])
		}
	}

	return {
		features,
		command: <T extends SheetCommandType>(type: T) => commands.get(type) as SheetCommandHandler<D, T> | undefined,
		owner: name => owners.get(name),
		query: <Q extends SheetQueryName>(name: Q) => queries.get(name) as SheetQueryHandler<D, Q> | undefined,
		tiles,
		ready,
		dependents,
		layoutDependents,
		layout,
		state,
		cell,
		save,
		observe
	}
}
