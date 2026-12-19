import { CellFlag, SHEET_MAX_COLS, SHEET_MAX_ROWS, TILE_COLS, TILE_ROWS, type SheetId, type SheetRange } from "../protocol"
import { defineSheetFeature, type SheetReadContext, type SheetTileBuilder } from "../registry"
import { RowFlag, rowRunAt, type XlsxColor, type XlsxSheetModel } from "../../xlsx/model/types"
import type { SheetStore } from "../../xlsx/model/store"
import type { XlsxDocument } from "../../xlsx/edit/document"
import { clearSparklines, insertSparklines, setSparklineGroups, type SparklineGroupPatch } from "../../xlsx/edit/sparklines"
import { hiddenColumns } from "../../xlsx/charts/cells"
import { slotValue } from "../cf/host"
import { SectionCache } from "../cf/sections"
import { readSparklineGroups, type SparklineData, type SparklineGroup, type SparklineKind } from "./read"
import { SPARKLINE_COLORS, SparklineColor, SparklineFlag, SparklineKindCode } from "./layers"
import "./layers"

// Sparklines on an xlsx session's tiles: each group's sparklines read from the worksheet's extLst, their points read
// from the cells they plot when a tile holding their location cell is built, and drawn by the grid from the tile's
// "sparklines" layer. A change to the cells a sparkline plots (or to which rows and columns are hidden, for a group that
// leaves hidden cells out) builds its location's tile again. Sparklines are inserted, cleared and restyled by group.

declare module "../protocol" {
	interface SheetCommandMap {
		// Sparklines at the cells of `location` (one row or column) plotting `data` on `dataSheet` (the sheet itself when
		// absent), one row or column each; sparklines already there are replaced.
		"sparkline.insert": {
			readonly sheet: SheetId
			readonly kind: SparklineKind
			readonly data: SheetRange
			readonly dataSheet?: SheetId
			readonly location: SheetRange
		}
		// The sparklines located in `ranges` removed.
		"sparkline.clear": { readonly sheet: SheetId; readonly ranges: readonly SheetRange[] }
		// The groups of the sparklines located in `ranges` changed as `patch` says.
		"sparkline.group": { readonly sheet: SheetId; readonly ranges: readonly SheetRange[]; readonly patch: SparklineGroupPatch }
	}
	interface SheetLayoutExtensionMap {
		readonly sparklines?: readonly SheetSparklineGroup[]
	}
}

// A group as the sheet's layout lists it, for a menu acting on the selection's sparklines.
export interface SheetSparklineGroup {
	readonly kind: SparklineKind
	readonly markers: boolean
	readonly high: boolean
	readonly low: boolean
	readonly first: boolean
	readonly last: boolean
	readonly negative: boolean
	// The location cells, as runs down columns.
	readonly ranges: readonly SheetRange[]
}

// A sparkline plotting more cells than this is drawn empty (a whole column, say): far more points than a cell shows.
export const MAX_SPARKLINE_POINTS = SHEET_MAX_COLS

// The cells one tile's sparklines may read, a shared axis counting every cell of its group: sparklines past it are drawn
// empty, so a file placing large sparklines in every cell (or one large shared-axis group) bounds a tile's work and size.
export const MAX_TILE_SPARKLINE_CELLS = 1 << 19

const KIND_CODES: Readonly<Record<SparklineKind, number>> = {
	line: SparklineKindCode.LINE,
	column: SparklineKindCode.COLUMN,
	stacked: SparklineKindCode.STACKED
}

// A sparkline's location cell: its group and its place in the group.
interface Located {
	readonly row: number
	readonly col: number
	readonly group: number
	readonly line: number
}

// What reading a group's ranges takes: the sheet names they give, upper-cased (null: the group's own sheet), and the
// cells each sparkline reads (its data and the group's dates) and its sparklines' data reads together.
interface GroupReads {
	readonly sheets: readonly (string | null)[]
	readonly datesSheet: string | null
	readonly costs: readonly number[]
	readonly cost: number
}

interface SheetSparklines {
	readonly groups: readonly SparklineGroup[]
	readonly reads: readonly GroupReads[]
	readonly listed: readonly SheetSparklineGroup[]
	// The location cells by tile (tileKey), in the order the groups list them.
	readonly byTile: ReadonlyMap<number, readonly Located[]>
}

interface Points {
	readonly values: Float64Array
	readonly positions: Float32Array | null
	readonly min: number
	readonly max: number
}

// What one session version read: a group's extent by sheet and group.
interface VersionCache {
	readonly version: number
	readonly extents: Map<SheetId, (readonly [number, number] | undefined)[]>
}

interface DocumentState {
	readonly sparklines: SectionCache<SheetSparklines | null>
	read: VersionCache
}

const states = new WeakMap<XlsxDocument, DocumentState>()

function cellKey(row: number, col: number): number {
	return row * SHEET_MAX_COLS + col
}

const TILES_ACROSS = Math.ceil(SHEET_MAX_COLS / TILE_COLS)

function tileKey(row: number, col: number): number {
	return Math.floor(row / TILE_ROWS) * TILES_ACROSS + Math.floor(col / TILE_COLS)
}

function tilesOf(groups: readonly SparklineGroup[]): Map<number, Located[]> {
	const byTile = new Map<number, Located[]>()

	groups.forEach((group, g) => {
		group.sparklines.forEach((line, k) => {
			const key = tileKey(line.row, line.col)
			const located = { row: line.row, col: line.col, group: g, line: k }
			const list = byTile.get(key)

			if (list === undefined) byTile.set(key, [located])
			else list.push(located)
		})
	})

	return byTile
}

// Location cells as ranges down each column (a group's locations are a row or column of cells).
function runsOf(cells: readonly { readonly row: number; readonly col: number }[]): SheetRange[] {
	const sorted = [...cells].sort((a, b) => a.col - b.col || a.row - b.row)
	const runs: { startRow: number; startCol: number; endRow: number; endCol: number }[] = []

	for (const cell of sorted) {
		const last = runs[runs.length - 1]

		if (last !== undefined && last.startCol === cell.col && last.endRow + 1 === cell.row) last.endRow = cell.row
		else runs.push({ startRow: cell.row, startCol: cell.col, endRow: cell.row, endCol: cell.col })
	}

	return runs
}

function stateOf(document: XlsxDocument): DocumentState {
	let state = states.get(document)

	if (state === undefined) {
		state = {
			sparklines: new SectionCache(["extLst"], ([ext = []]) => {
				const groups = readSparklineGroups(ext.join(""))

				if (groups.length === 0) return null

				return {
					groups,
					reads: groups.map(readsOf),
					listed: groups.map(group => ({
						kind: group.kind,
						markers: group.markers,
						high: group.high,
						low: group.low,
						first: group.first,
						last: group.last,
						negative: group.negative,
						ranges: runsOf(group.sparklines)
					})),
					byTile: tilesOf(groups)
				}
			}),
			read: { version: -1, extents: new Map() }
		}
		states.set(document, state)
	}

	return state
}

function sheetSparklines(context: SheetReadContext<XlsxDocument>, sheet: SheetId): SheetSparklines | null {
	const model = context.doc.model(sheet)

	return model === null ? null : stateOf(context.doc).sparklines.get(context.doc.workbook, model, context.version)
}

// A range's cells, a whole row or column taking the sheet's width or height.
function cellsOf(data: SparklineData): SheetRange {
	const area = data.area

	return {
		startRow: area.kind === "cols" ? 0 : Math.min(area.startRow, area.endRow),
		endRow: area.kind === "cols" ? SHEET_MAX_ROWS - 1 : Math.max(area.startRow, area.endRow),
		startCol: area.kind === "rows" ? 0 : Math.min(area.startCol, area.endCol),
		endCol: area.kind === "rows" ? SHEET_MAX_COLS - 1 : Math.max(area.startCol, area.endCol)
	}
}

// The cells a range reads: none when it is too large to plot.
function cellCount(data: SparklineData | null): number {
	if (data === null) return 0

	const range = cellsOf(data)
	const count = (range.endRow - range.startRow + 1) * (range.endCol - range.startCol + 1)

	return count > MAX_SPARKLINE_POINTS ? 0 : count
}

function readsOf(group: SparklineGroup): GroupReads {
	const dates = cellCount(group.dates)
	const costs = group.sparklines.map(line => cellCount(line.data) + dates)

	return {
		sheets: group.sparklines.map(line => line.data?.sheet?.toUpperCase() ?? null),
		datesSheet: group.dates?.sheet?.toUpperCase() ?? null,
		costs,
		cost: costs.reduce((sum, cost) => sum + cost - dates, 0)
	}
}

// The workbook's worksheets by upper-cased name.
function worksheetsByName(document: XlsxDocument): Map<string, SheetId> {
	const byName = new Map<string, SheetId>()

	for (const entry of document.workbook.sheets) if (entry.kind === "worksheet") byName.set(entry.name.toUpperCase(), entry.id)

	return byName
}

// The sheet a range names: the group's own when it names none.
function sheetOf(byName: ReadonlyMap<string, SheetId>, own: SheetId, name: string | null): SheetId | null {
	return name === null ? own : (byName.get(name) ?? null)
}

function rowHidden(model: XlsxSheetModel, row: number): boolean {
	const store = model.store as SheetStore
	const block = store.blocks[store.blockOf(row)]
	const index = block?.rowIndex(row) ?? -1
	const flags = block !== undefined && index >= 0 ? (block.rowFlags[index] ?? 0) : (rowRunAt(model.rowRuns, row)?.flags ?? 0)

	return (flags & RowFlag.HIDDEN) !== 0
}

// The numbers of a range in reading order (null: a cell holding no number), the hidden rows' and columns' left out
// unless `hidden`; null when the range is too large or its sheet is not read yet.
function numbersOf(document: XlsxDocument, sheet: SheetId | null, data: SparklineData, hidden: boolean): (number | null)[] | null {
	const model = sheet === null ? null : document.model(sheet)

	if (model === null) return null

	const range = cellsOf(data)

	if ((range.endRow - range.startRow + 1) * (range.endCol - range.startCol + 1) > MAX_SPARKLINE_POINTS) return null

	const store = model.store as SheetStore
	const hiddenCols = hidden ? null : hiddenColumns(model.cols)
	const out: (number | null)[] = []

	for (let row = range.startRow; row <= range.endRow; row++) {
		if (!hidden && rowHidden(model, row)) continue

		for (let col = range.startCol; col <= range.endCol; col++) {
			if (hiddenCols?.has(col) === true) continue

			const slot = store.locate(row, col)
			const value = slot < 0 ? null : slotValue(document, model, row, col, slot)

			out.push(typeof value === "number" && Number.isFinite(value) ? value : null)
		}
	}

	return out
}

const EMPTY: Points = { values: new Float64Array(0), positions: null, min: Number.NaN, max: Number.NaN }

// Where a group's sparklines read: the worksheets by name and the group's own sheet.
interface ReadPlace {
	readonly document: XlsxDocument
	readonly byName: ReadonlyMap<string, SheetId>
	readonly own: SheetId
}

// A sparkline's numbers (null: too large or not read), blank cells as the group shows them.
function lineNumbers(place: ReadPlace, group: SparklineGroup, reads: GroupReads, k: number): (number | null)[] | null {
	const data = group.sparklines[k]?.data ?? null

	return data === null
		? null
		: numbersOf(place.document, sheetOf(place.byName, place.own, reads.sheets[k] ?? null), data, group.displayHidden)
}

function blankAs(group: SparklineGroup): number {
	return group.blanks === "zero" ? 0 : Number.NaN
}

// A sparkline's points as drawn left to right: empty cells as zero or NaN, by dates when the group spreads them so.
function readPoints(place: ReadPlace, group: SparklineGroup, reads: GroupReads, k: number): Points {
	const numbers = lineNumbers(place, group, reads, k)

	if (numbers === null || numbers.length === 0) return EMPTY

	const blank = blankAs(group)
	const values = Float64Array.from(numbers, value => value ?? blank)
	const dates =
		group.dates === null
			? null
			: numbersOf(place.document, sheetOf(place.byName, place.own, reads.datesSheet), group.dates, group.displayHidden)
	let positions: Float32Array | null = null

	// Points by their dates: where the dates are one number per point, spread from the earliest to the latest.
	if (dates !== null && dates.length === values.length) {
		let first = Infinity
		let last = -Infinity

		for (const date of dates) {
			if (date === null) continue

			first = Math.min(first, date)
			last = Math.max(last, date)
		}

		if (last > first) positions = Float32Array.from(dates, date => (date === null ? Number.NaN : (date - first) / (last - first)))
	}

	if (group.rightToLeft) {
		values.reverse()

		if (positions !== null) positions = positions.reverse().map(position => 1 - position)
	}

	let min = Infinity
	let max = -Infinity

	for (const value of values) {
		if (Number.isNaN(value)) continue

		min = Math.min(min, value)
		max = Math.max(max, value)
	}

	return { values, positions, min: min === Infinity ? Number.NaN : min, max: max === -Infinity ? Number.NaN : max }
}

function versionCache(context: SheetReadContext<XlsxDocument>): VersionCache {
	const state = stateOf(context.doc)

	if (state.read.version !== context.version) state.read = { version: context.version, extents: new Map() }

	return state.read
}

// The lowest and highest point of a group's sparklines, read once per session version (the points are not kept).
function extentOf(
	context: SheetReadContext<XlsxDocument>,
	place: ReadPlace,
	sparklines: SheetSparklines,
	g: number
): readonly [number, number] {
	const cache = versionCache(context)
	const sheet = place.own
	let bySheet = cache.extents.get(sheet)

	if (bySheet === undefined) {
		bySheet = []
		cache.extents.set(sheet, bySheet)
	}

	const known = bySheet[g]

	if (known !== undefined) return known

	let min = Infinity
	let max = -Infinity
	const group = sparklines.groups[g]
	const reads = sparklines.reads[g]

	if (group !== undefined && reads !== undefined) {
		const blank = blankAs(group)

		for (let k = 0; k < group.sparklines.length; k++) {
			for (const number of lineNumbers(place, group, reads, k) ?? []) {
				const value = number ?? blank

				if (Number.isNaN(value)) continue

				min = Math.min(min, value)
				max = Math.max(max, value)
			}
		}
	}

	const extent = [min === Infinity ? Number.NaN : min, max === -Infinity ? Number.NaN : max] as const

	bySheet[g] = extent

	return extent
}

// Whether a group's axis takes in every sparkline of the group.
function sharedAxis(group: SparklineGroup): boolean {
	return group.minAxis === "group" || group.maxAxis === "group"
}

// A group's axis ends for one of its sparklines: its own, the group's, or the ones the file sets.
function axisOf(
	context: SheetReadContext<XlsxDocument>,
	place: ReadPlace,
	sparklines: SheetSparklines,
	g: number,
	own: Points
): [number, number] {
	const group = sparklines.groups[g]

	if (group === undefined) return [own.min, own.max]

	const [groupMin, groupMax] = sharedAxis(group) ? extentOf(context, place, sparklines, g) : [Number.NaN, Number.NaN]

	const min = group.minAxis === "custom" && group.manualMin !== null ? group.manualMin : group.minAxis === "group" ? groupMin : own.min
	const max = group.maxAxis === "custom" && group.manualMax !== null ? group.manualMax : group.maxAxis === "group" ? groupMax : own.max

	return [min, max]
}

function colorsOf(document: XlsxDocument, group: SparklineGroup): number[] {
	const rgb = (color: XlsxColor | null): number => (color === null ? -1 : document.styles.color(color))
	const colors = new Array<number>(SPARKLINE_COLORS).fill(-1)

	colors[SparklineColor.SERIES] = rgb(group.colors.series)
	colors[SparklineColor.NEGATIVE] = rgb(group.colors.negative)
	colors[SparklineColor.AXIS] = rgb(group.colors.axis)
	colors[SparklineColor.MARKERS] = rgb(group.colors.markers)
	colors[SparklineColor.FIRST] = rgb(group.colors.first)
	colors[SparklineColor.LAST] = rgb(group.colors.last)
	colors[SparklineColor.HIGH] = rgb(group.colors.high)
	colors[SparklineColor.LOW] = rgb(group.colors.low)

	return colors
}

function flagsOf(group: SparklineGroup, dated: boolean): number {
	return (
		(group.markers ? SparklineFlag.MARKERS : 0) |
		(group.high ? SparklineFlag.HIGH : 0) |
		(group.low ? SparklineFlag.LOW : 0) |
		(group.first ? SparklineFlag.FIRST : 0) |
		(group.last ? SparklineFlag.LAST : 0) |
		(group.negative ? SparklineFlag.NEGATIVE : 0) |
		(group.displayXAxis ? SparklineFlag.AXIS : 0) |
		(group.blanks === "span" ? SparklineFlag.SPAN : 0) |
		(dated ? SparklineFlag.DATED : 0)
	)
}

// The tile's sparklines into its "sparklines" layer.
export function sparklineTile(context: SheetReadContext<XlsxDocument>, tile: SheetTileBuilder): void {
	const sparklines = sheetSparklines(context, tile.sheet)

	if (sparklines === null) return

	const found = sparklines.byTile.get(tileKey(tile.firstRow, tile.firstCol))

	if (found === undefined) return

	// A cell named by two groups shows the later one's, as it was written last.
	const shown = new Map<number, Located>()

	for (const item of found) shown.set(cellKey(item.row, item.col), item)

	const place: ReadPlace = { document: context.doc, byName: worksheetsByName(context.doc), own: tile.sheet }
	const entries: number[] = []
	const kinds: number[] = []
	const flags: number[] = []
	const colors: number[] = []
	const weights: number[] = []
	const mins: number[] = []
	const maxs: number[] = []
	const drawn: Points[] = []
	let total = 0
	let dated = false
	let spent = 0
	const charged = new Set<number>()
	const groupColors = new Map<number, number[]>()

	for (const item of shown.values()) {
		const group = sparklines.groups[item.group]
		const reads = sparklines.reads[item.group]

		if (group === undefined || reads === undefined) continue

		const shared = sharedAxis(group)
		const cost = (reads.costs[item.line] ?? 0) + (shared && !charged.has(item.group) ? reads.cost : 0)
		const within = spent + cost <= MAX_TILE_SPARKLINE_CELLS

		if (within) {
			spent += cost

			if (shared) charged.add(item.group)
		}

		const points = within ? readPoints(place, group, reads, item.line) : EMPTY
		const [min, max] = within ? axisOf(context, place, sparklines, item.group, points) : [Number.NaN, Number.NaN]
		const entry = tile.entry(item.row, item.col)
		let look = groupColors.get(item.group)

		if (look === undefined) {
			look = colorsOf(context.doc, group)
			groupColors.set(item.group, look)
		}

		tile.addFlags(entry, CellFlag.SPARKLINE)
		entries.push(entry)
		kinds.push(KIND_CODES[group.kind])
		flags.push(flagsOf(group, points.positions !== null))
		colors.push(...look)
		weights.push(group.lineWeight)
		mins.push(min)
		maxs.push(max)
		drawn.push(points)
		total += points.values.length

		if (points.positions !== null) dated = true
	}

	const starts = new Uint32Array(drawn.length + 1)
	const values = new Float64Array(total)
	// Positions for every point once any entry is dated (an even spread for the others).
	const positions = new Float32Array(dated ? total : 0)
	let offset = 0

	drawn.forEach((points, k) => {
		const count = points.values.length

		values.set(points.values, offset)

		if (dated) {
			if (points.positions !== null) positions.set(points.positions, offset)
			else for (let i = 0; i < count; i++) positions[offset + i] = count === 1 ? 0.5 : i / (count - 1)
		}

		offset += count
		starts[k + 1] = offset
	})

	tile.layer("sparklines", {
		entries: Uint16Array.from(entries),
		kinds: Uint8Array.from(kinds),
		flags: Uint16Array.from(flags),
		colors: Int32Array.from(colors),
		weights: Float32Array.from(weights),
		mins: Float64Array.from(mins),
		maxs: Float64Array.from(maxs),
		starts,
		values,
		positions
	})
}

function intersects(a: SheetRange, b: SheetRange): boolean {
	return a.startRow <= b.endRow && b.startRow <= a.endRow && a.startCol <= b.endCol && b.startCol <= a.endCol
}

// The location cells of every sparkline reading `sheet` (within `range` when given), on any sheet; every one of a
// group whose axis spans the group once one of them reads it.
function readers(
	context: SheetReadContext<XlsxDocument>,
	sheet: SheetId,
	range: SheetRange | null,
	only: (group: SparklineGroup) => boolean,
	add: (sheet: SheetId, range: SheetRange) => void
): void {
	const document = context.doc
	const target = document.workbook.sheets.find(entry => entry.id === sheet)
	const name = target?.kind === "worksheet" ? target.name.toUpperCase() : null

	stateOf(document).sparklines.forEach((sparklines, own) => {
		if (sparklines === null) return

		sparklines.groups.forEach((group, g) => {
			const names = sparklines.reads[g]

			if (names === undefined || !only(group)) return

			const reads = (data: SparklineData | null, named: string | null): boolean =>
				data !== null && (named === null ? own === sheet : named === name) && (range === null || intersects(cellsOf(data), range))
			const all =
				reads(group.dates, names.datesSheet) ||
				(sharedAxis(group) && group.sparklines.some((line, k) => reads(line.data, names.sheets[k] ?? null)))

			group.sparklines.forEach((line, k) => {
				if (all || reads(line.data, names.sheets[k] ?? null))
					add(own, { startRow: line.row, startCol: line.col, endRow: line.row, endCol: line.col })
			})
		})
	})
}

export const sparklinesFeature = defineSheetFeature<XlsxDocument>({
	id: "sparklines",
	commands: {
		"sparkline.insert": {
			info: { write: true },
			run: (context, command) =>
				insertSparklines(
					context.doc,
					command.sheet,
					command.kind,
					command.dataSheet ?? command.sheet,
					command.data,
					command.location,
					context.changes
				)
		},
		"sparkline.clear": {
			info: { write: true },
			run: (context, command) => clearSparklines(context.doc, command.sheet, command.ranges, context.changes)
		},
		"sparkline.group": {
			info: { write: true },
			run: (context, command) => setSparklineGroups(context.doc, command.sheet, command.ranges, command.patch, context.changes)
		}
	},
	tiles: sparklineTile,
	// Sparklines plotting other sheets wait for them: their tiles are sent again once those are read.
	ready: async (context, sheet) => {
		const document = context.doc

		await document.ready(sheet, context.slicing, context.signal)

		const sparklines = sheetSparklines(context, sheet)

		if (sparklines === null) return { ranges: [] }

		const names = new Set<string>()

		for (const reads of sparklines.reads) for (const name of [reads.datesSheet, ...reads.sheets]) if (name !== null) names.add(name)

		const waiting = document.workbook.sheets.filter(
			entry => entry.id !== sheet && entry.model === null && entry.kind === "worksheet" && names.has(entry.name.toUpperCase())
		)

		for (const entry of waiting) await document.ready(entry.id, context.slicing, context.signal)

		return { ranges: waiting.length === 0 ? [] : sparklines.listed.flatMap(group => group.ranges), layout: true }
	},
	dependents: (context, sheet, range, add) => {
		readers(context, sheet, range, () => true, add)
	},
	// Which rows and columns are hidden changes what a group leaving hidden cells out plots.
	layoutDependents: (context, sheet, add) => {
		readers(context, sheet, null, group => !group.displayHidden, add)
	},
	layout: {
		sparklines: (context, sheet) => {
			const listed = sheetSparklines(context, sheet)?.listed

			return listed === undefined || listed.length === 0 ? undefined : listed
		}
	}
})
