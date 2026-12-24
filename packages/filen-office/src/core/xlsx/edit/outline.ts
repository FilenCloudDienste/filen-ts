import { OUTLINE_MAX_LEVEL, groupsFrom, outlineGroups, summaryOf, type OutlineGroup } from "../../sheet/outlineGroups"
import { SHEET_MAX_COLS, SHEET_MAX_ROWS, type SheetAxis, type SheetId, type SheetOutlineEdit } from "../../sheet/protocol"
import { defineSheetFeature, type SheetChangeSink, type SheetHandled } from "../../sheet/registry"
import { defaultColWidth } from "../../sheet/sizes/sizes"
import { formulaInputs, sameSheet } from "../../sheet/refs/formulaRefs"
import type { SheetStore } from "../model/store"
import { ColFlag, RowFlag, rowRunAt, type XlsxColRange, type XlsxRowRun, type XlsxSheetFormat, type XlsxSheetModel } from "../model/types"
import type { XlsxDocument } from "./document"
import { MAX_HIDDEN_ROWS } from "./hide"
import { CellLog, NO_ROW, rowState, type RowState } from "./history"

// Row and column groups: outline levels raised and lowered, and their detail hidden and shown (§18.3.1.73 row
// outlineLevel, hidden and collapsed; §18.3.1.13 col; §18.3.1.81 sheetFormatPr outlineLevelRow and outlineLevelCol).
// The edit works on the axis's outline bits as a sparse list of runs, then writes what differs: a row's own record
// (or the OpenDocument run holding it), a column's range split where its bits change.

declare module "../../sheet/protocol" {
	interface SheetCommandMap {
		"axis.outline": { readonly sheet: SheetId; readonly axis: SheetAxis; readonly edit: SheetOutlineEdit }
		// The sheet's outline on both axes made anew from its summary formulas (Excel's Auto Outline), or taken off
		// (Clear Outline), in one step.
		"outline.sheet": { readonly sheet: SheetId; readonly op: "auto" | "clear" }
	}

	interface SheetRefusalReasons {
		// Auto Outline found no summary formula to group by.
		noOutline: true
	}
}

// The bits an outline edit reads and writes; RowFlag and ColFlag share them.
const BITS = RowFlag.HIDDEN | RowFlag.COLLAPSED | RowFlag.OUTLINE_MASK

// Indices `first`..`last` alike: their outline bits (never 0 in a list; an index no run covers has none).
export interface OutlinePiece {
	readonly first: number
	readonly last: number
	readonly bits: number
}

export function levelOf(bits: number): number {
	return (bits & RowFlag.OUTLINE_MASK) >> RowFlag.OUTLINE_SHIFT
}

function withLevel(bits: number, level: number): number {
	return (bits & ~RowFlag.OUTLINE_MASK) | (level << RowFlag.OUTLINE_SHIFT)
}

// Pieces pushed in order, an adjacent alike one joined to the last and one with no bits left out.
class Pieces {
	readonly list: { first: number; last: number; bits: number }[] = []

	push(first: number, last: number, bits: number): void {
		if (bits === 0 || last < first) return

		const previous = this.list[this.list.length - 1]

		if (previous !== undefined && previous.last + 1 === first && previous.bits === bits) previous.last = last
		else this.list.push({ first, last, bits })
	}
}

// What the indices of first..last become.
export interface OutlineTarget {
	readonly first: number
	readonly last: number
	readonly bits: (bits: number) => number
}

// `list` with each target's indices given what its function makes of their bits. Targets ascending and apart.
export function assignPieces(list: readonly OutlinePiece[], targets: readonly OutlineTarget[]): OutlinePiece[] {
	const out = new Pieces()
	let p = 0
	let current = list[0]
	let from = current?.first ?? 0
	const next = (): void => {
		p++
		current = list[p]
		from = current?.first ?? 0
	}

	for (const target of targets) {
		while (current !== undefined && current.last < target.first) {
			out.push(from, current.last, current.bits)
			next()
		}

		if (current !== undefined && from < target.first) {
			out.push(from, target.first - 1, current.bits)
			from = target.first
		}

		let at = target.first

		while (at <= target.last) {
			if (current === undefined || from > target.last) {
				out.push(at, target.last, target.bits(0))

				break
			}

			if (from > at) {
				out.push(at, from - 1, target.bits(0))
				at = from
			}

			const end = Math.min(current.last, target.last)

			out.push(at, end, target.bits(current.bits))
			at = end + 1

			if (current.last <= target.last) next()
			else from = target.last + 1
		}
	}

	while (current !== undefined) {
		out.push(from, current.last, current.bits)
		next()
	}

	return out.list
}

// The pieces of `b` whose bits differ from `a`'s (bits 0 where `b` has none), and whether any index's HIDDEN changed.
export function diffPieces(a: readonly OutlinePiece[], b: readonly OutlinePiece[]): { writes: OutlinePiece[]; hidden: boolean } {
	const points: number[] = []

	for (const piece of a) points.push(piece.first, piece.last + 1)
	for (const piece of b) points.push(piece.first, piece.last + 1)

	points.sort((x, y) => x - y)

	const writes: { first: number; last: number; bits: number }[] = []
	let hidden = false
	let i = 0
	let j = 0

	for (let k = 0; k + 1 < points.length; k++) {
		const low = points[k] ?? 0
		const high = (points[k + 1] ?? 0) - 1

		if (high < low) continue

		while ((a[i]?.last ?? Number.POSITIVE_INFINITY) < low) i++
		while ((b[j]?.last ?? Number.POSITIVE_INFINITY) < low) j++

		const before = (a[i]?.first ?? Number.POSITIVE_INFINITY) <= low ? (a[i]?.bits ?? 0) : 0
		const after = (b[j]?.first ?? Number.POSITIVE_INFINITY) <= low ? (b[j]?.bits ?? 0) : 0

		if (before === after) continue

		hidden ||= ((before ^ after) & RowFlag.HIDDEN) !== 0

		const previous = writes[writes.length - 1]

		if (previous !== undefined && previous.last + 1 === low && previous.bits === after) previous.last = high
		else writes.push({ first: low, last: high, bits: after })
	}

	return { writes, hidden }
}

function bitsAt(list: readonly OutlinePiece[], index: number): number {
	let low = 0
	let high = list.length

	while (low < high) {
		const middle = (low + high) >>> 1

		if ((list[middle]?.last ?? 0) < index) low = middle + 1
		else high = middle
	}

	const piece = list[low]

	return piece !== undefined && piece.first <= index ? piece.bits : 0
}

export function groupsOf(list: readonly OutlinePiece[]): OutlineGroup[][] {
	return outlineGroups({
		length: list.length,
		first: k => list[k]?.first ?? 0,
		last: k => list[k]?.last ?? 0,
		level: k => levelOf(list[k]?.bits ?? 0)
	})
}

function groupHolding(byLevel: readonly (readonly OutlineGroup[])[], level: number, at: number): OutlineGroup | undefined {
	const groups = byLevel[level - 1] ?? []
	const group = groups[groupsFrom(groups, at)]

	return group !== undefined && group.start <= at ? group : undefined
}

// Whether every index of first..last is hidden.
function allHidden(list: readonly OutlinePiece[], first: number, last: number): boolean {
	let low = 0
	let high = list.length

	while (low < high) {
		const middle = (low + high) >>> 1

		if ((list[middle]?.last ?? 0) < first) low = middle + 1
		else high = middle
	}

	let at = first

	for (let k = low; k < list.length && at <= last; k++) {
		const piece = list[k] as OutlinePiece

		if (piece.first > at || (piece.bits & RowFlag.HIDDEN) === 0) return false

		at = piece.last + 1
	}

	return at > last
}

// The group of `level` whose summary is `at`.
function summarizedBy(byLevel: readonly (readonly OutlineGroup[])[], level: number, at: number, after: boolean): OutlineGroup | undefined {
	const groups = byLevel[level - 1] ?? []
	const group = groups[groupsFrom(groups, after ? at - 1 : at + 1)]

	return group !== undefined && summaryOf(group, after) === at ? group : undefined
}

// Hide Detail: the deepest shown group `at` summarizes, else the deepest shown group holding `at`.
function hideTarget(
	list: readonly OutlinePiece[],
	byLevel: readonly (readonly OutlineGroup[])[],
	at: number,
	after: boolean
): OutlineGroup | undefined {
	for (let level = OUTLINE_MAX_LEVEL; level >= 1; level--) {
		const group = summarizedBy(byLevel, level, at, after)

		if (group !== undefined && !allHidden(list, group.start, group.end)) return group
	}

	for (let level = OUTLINE_MAX_LEVEL; level >= 1; level--) {
		const group = groupHolding(byLevel, level, at)

		if (group !== undefined && !allHidden(list, group.start, group.end)) return group
	}

	return undefined
}

// Show Detail: the outermost collapsed group `at` summarizes.
function showTarget(
	list: readonly OutlinePiece[],
	byLevel: readonly (readonly OutlineGroup[])[],
	at: number,
	after: boolean
): OutlineGroup | undefined {
	for (let level = 1; level <= OUTLINE_MAX_LEVEL; level++) {
		const group = summarizedBy(byLevel, level, at, after)

		if (group !== undefined && allHidden(list, group.start, group.end)) return group
	}

	return undefined
}

// Spans sorted and joined where they overlap or touch.
function joined(spans: readonly { readonly start: number; readonly end: number }[]): { start: number; end: number }[] {
	const sorted = [...spans].sort((a, b) => a.start - b.start)
	const out: { start: number; end: number }[] = []

	for (const span of sorted) {
		const last = out[out.length - 1]

		if (last !== undefined && span.start <= last.end + 1) last.end = Math.max(last.end, span.end)
		else out.push({ start: span.start, end: span.end })
	}

	return out
}

// Where two lists of ascending, apart spans overlap.
function overlaps(a: readonly OutlineSpan[], b: readonly OutlineSpan[]): OutlineSpan[] {
	const out: OutlineSpan[] = []
	let i = 0
	let j = 0

	while (i < a.length && j < b.length) {
		const x = a[i] as OutlineSpan
		const y = b[j] as OutlineSpan
		const start = Math.max(x.start, y.start)
		const end = Math.min(x.end, y.end)

		if (start <= end) out.push({ start, end })

		if (x.end < y.end) i++
		else j++
	}

	return out
}

const show = (bits: number): number => bits & ~RowFlag.HIDDEN
const hide = (bits: number): number => bits | RowFlag.HIDDEN

// The axis's outline bits after `edit`, `limit` indices long, summaries after their groups when `after`. Null: the
// edit names no group.
export function outlineEdit(
	list: readonly OutlinePiece[],
	edit: SheetOutlineEdit,
	after: boolean,
	limit: number
): readonly OutlinePiece[] | null {
	const byLevel = groupsOf(list)
	const inside = (index: number): boolean => index >= 0 && index < limit

	switch (edit.op) {
		case "group":
			return clearStale(
				assignPieces(
					list,
					joined(edit.spans).map(span => ({
						first: span.start,
						last: span.end,
						bits: bits => withLevel(bits, Math.min(OUTLINE_MAX_LEVEL, levelOf(bits) + 1))
					}))
				),
				after
			)
		case "ungroup": {
			const spans = joined(edit.spans)
			// Collapsed groups the edit reaches.
			const reached: OutlineSpan[] = []

			for (let level = 1; level <= OUTLINE_MAX_LEVEL; level++) {
				for (const group of byLevel[level - 1] ?? []) {
					const summary = summaryOf(group, after)

					if (!inside(summary) || (bitsAt(list, summary) & RowFlag.COLLAPSED) === 0) continue
					if (spans.some(span => span.start <= group.end && group.start <= span.end)) reached.push(group)
				}
			}

			let next: readonly OutlinePiece[] = assignPieces(
				list,
				spans.map(span => ({ first: span.start, last: span.end, bits: bits => withLevel(bits, Math.max(0, levelOf(bits) - 1)) }))
			)

			if (reached.length > 0) {
				// Their detail is shown, but for what still lies in a group whose summary is collapsed once the levels
				// are lowered.
				const regions = joined(reached)
				const kept: OutlineSpan[] = []

				for (const groups of groupsOf(next))
					for (const group of groups) {
						const at = summaryOf(group, after)

						if (inside(at) && (bitsAt(next, at) & RowFlag.COLLAPSED) !== 0) kept.push(group)
					}

				next = assignPieces(
					next,
					regions.map(region => ({ first: region.start, last: region.end, bits: show }))
				)

				const hidden = overlaps(regions, joined(kept))

				if (hidden.length > 0)
					next = assignPieces(
						next,
						hidden.map(span => ({ first: span.start, last: span.end, bits: hide }))
					)
			}

			return clearStale(next, after)
		}
		case "collapse":
		case "expand": {
			const group = groupHolding(byLevel, edit.level, edit.at)

			if (group === undefined) return null

			const summary = summaryOf(group, after)

			if (edit.op === "collapse") {
				const hidden = assignPieces(list, [{ first: group.start, last: group.end, bits: hide }])

				return inside(summary)
					? assignPieces(hidden, [{ first: summary, last: summary, bits: bits => bits | RowFlag.COLLAPSED }])
					: hidden
			}

			// Groups inside it that were collapsed stay so.
			const kept: OutlineGroup[] = []

			for (let level = edit.level + 1; level <= OUTLINE_MAX_LEVEL; level++) {
				const groups = byLevel[level - 1] ?? []

				for (let k = groupsFrom(groups, group.start); k < groups.length; k++) {
					const inner = groups[k] as OutlineGroup

					if (inner.start > group.end) break

					const at = summaryOf(inner, after)

					if (inside(at) && (bitsAt(list, at) & RowFlag.COLLAPSED) !== 0) kept.push(inner)
				}
			}

			// Hiding is idempotent, so the kept groups (nested or overlapping, from every level) are hidden in one pass.
			const shown = assignPieces(list, [{ first: group.start, last: group.end, bits: show }])
			const next =
				kept.length === 0
					? shown
					: assignPieces(
							shown,
							joined(kept).map(inner => ({ first: inner.start, last: inner.end, bits: hide }))
						)

			if (!inside(summary)) return next

			const collapsed = kept.some(inner => summaryOf(inner, after) === summary)

			return assignPieces(next, [
				{ first: summary, last: summary, bits: bits => (collapsed ? bits | RowFlag.COLLAPSED : bits & ~RowFlag.COLLAPSED) }
			])
		}
		case "hideDetail":
		case "showDetail": {
			const target = edit.op === "hideDetail" ? hideTarget(list, byLevel, edit.at, after) : showTarget(list, byLevel, edit.at, after)

			return target === undefined
				? null
				: outlineEdit(
						list,
						{ op: edit.op === "hideDetail" ? "collapse" : "expand", at: target.start, level: target.level },
						after,
						limit
					)
		}
		case "level": {
			const shownTo = edit.level
			const detail = assignPieces(
				list,
				(byLevel[0] ?? []).map(group => ({
					first: group.start,
					last: group.end,
					bits: bits => (levelOf(bits) >= shownTo ? hide(bits) : show(bits))
				}))
			)
			// A summary shared by nested groups is marked by the deepest one ending there.
			const deepest = new Map<number, number>()

			for (let level = 1; level <= OUTLINE_MAX_LEVEL; level++)
				for (const group of byLevel[level - 1] ?? []) {
					const summary = summaryOf(group, after)

					if (inside(summary)) deepest.set(summary, level)
				}

			const summaries = [...deepest].sort((a, b) => a[0] - b[0])

			return assignPieces(
				detail,
				summaries.map(([summary, level]) => ({
					first: summary,
					last: summary,
					bits: bits => (level >= shownTo ? bits | RowFlag.COLLAPSED : bits & ~RowFlag.COLLAPSED)
				}))
			)
		}
	}
}

// COLLAPSED taken off an index no group now has as its summary: one whose detail side is not a level deeper.
function clearStale(list: readonly OutlinePiece[], after: boolean): readonly OutlinePiece[] {
	const stale: OutlineTarget[] = []
	const clear = (bits: number): number => bits & ~RowFlag.COLLAPSED

	for (const piece of list) {
		if ((piece.bits & RowFlag.COLLAPSED) === 0) continue

		// Inside a piece the detail side is the piece itself, of the same level.
		const edge = after ? piece.first : piece.last
		const detail = after ? edge - 1 : edge + 1
		const kept = detail >= 0 && levelOf(bitsAt(list, detail)) > levelOf(piece.bits)

		if (after) {
			if (!kept) stale.push({ first: piece.first, last: piece.last, bits: clear })
			else if (piece.last > piece.first) stale.push({ first: piece.first + 1, last: piece.last, bits: clear })
		} else if (!kept) stale.push({ first: piece.first, last: piece.last, bits: clear })
		else if (piece.last > piece.first) stale.push({ first: piece.first, last: piece.last - 1, bits: clear })
	}

	return stale.length === 0 ? list : assignPieces(list, stale)
}

// --- The model's bits ---

export function rowPieces(model: XlsxSheetModel): OutlinePiece[] {
	const store = model.store as SheetStore
	const runs = model.rowRuns ?? []
	const out = new Pieces()
	let r = 0

	for (const block of store.blocks) {
		for (let i = 0; i < block.rowCount; i++) {
			const row = block.firstRow + (block.rows[i] ?? 0)

			for (let run = runs[r]; run !== undefined && run.first < row; run = runs[++r]) out.push(run.first, run.last, run.flags & BITS)

			out.push(row, row, (block.rowFlags[i] ?? 0) & BITS)
		}
	}

	for (let run = runs[r]; run !== undefined; run = runs[++r]) out.push(run.first, run.last, run.flags & BITS)

	return out.list
}

export function colPieces(cols: readonly XlsxColRange[]): OutlinePiece[] {
	const out = new Pieces()

	for (const range of cols) out.push(range.first, Math.min(range.last, SHEET_MAX_COLS - 1), range.flags & BITS)

	return out.list
}

// The columns first..last given `bits`, ranges split where that changes; a gap with bits gets a range of `width`.
// A column of no width shown again takes the default width, as withHidden shows it.
export function colsWithBits(cols: readonly XlsxColRange[], first: number, last: number, bits: number, width: number): XlsxColRange[] {
	const next: XlsxColRange[] = []
	const gap = (from: number, to: number): void => {
		if (bits !== 0 && from <= to) next.push({ first: from, last: to, width, style: -1, flags: bits })
	}
	let at = first

	for (const range of cols) {
		if (range.last < first || range.first > last) {
			if (range.first > last && at <= last) {
				gap(at, last)
				at = last + 1
			}

			next.push(range)

			continue
		}

		gap(at, range.first - 1)

		if (range.first < first) next.push({ ...range, last: first - 1 })

		const flat = (range.flags & ColFlag.HIDDEN) !== 0 && (bits & ColFlag.HIDDEN) === 0 && range.width === 0
		const inside = {
			...range,
			first: Math.max(range.first, first),
			last: Math.min(range.last, last),
			width: flat ? Number.NaN : range.width,
			flags: ((range.flags & ~BITS) | bits) & ~(flat ? ColFlag.CUSTOM_WIDTH : 0)
		}

		if (!(Number.isNaN(inside.width) && inside.style < 0 && inside.flags === 0)) next.push(inside)
		if (range.last > last) next.push({ ...range, first: last + 1 })

		at = Math.min(range.last, last) + 1
	}

	gap(at, last)

	return next
}

// Runs of rows given `bits` over first..last, split where that changes; a run left with nothing of its own is no run.
export function runsWithBits(runs: readonly XlsxRowRun[], first: number, last: number, bits: number): readonly XlsxRowRun[] {
	if (!runs.some(run => run.first <= last && run.last >= first)) return runs

	const out: XlsxRowRun[] = []
	const keep = (run: XlsxRowRun): void => {
		if ((run.flags & ~RowFlag.CUSTOM_HEIGHT) !== 0 || !Number.isNaN(run.heightPt)) out.push(run)
	}

	for (const run of runs) {
		if (run.last < first || run.first > last) {
			out.push(run)

			continue
		}

		if (run.first < first) out.push({ ...run, last: first - 1 })

		const flat = (run.flags & RowFlag.HIDDEN) !== 0 && (bits & RowFlag.HIDDEN) === 0 && run.heightPt === 0

		keep({
			first: Math.max(run.first, first),
			last: Math.min(run.last, last),
			heightPt: flat ? Number.NaN : run.heightPt,
			flags: ((run.flags & ~BITS) | bits) & ~(flat ? RowFlag.CUSTOM_HEIGHT : 0)
		})

		if (run.last > last) out.push({ ...run, first: last + 1 })
	}

	return out
}

function deepest(list: readonly OutlinePiece[]): number {
	let level = 0

	for (const piece of list) level = Math.max(level, levelOf(piece.bits))

	return level
}

function validEdit(edit: SheetOutlineEdit, limit: number): boolean {
	const index = (value: number): boolean => Number.isInteger(value) && value >= 0 && value < limit

	switch (edit.op) {
		case "group":
		case "ungroup":
			return edit.spans.length > 0 && edit.spans.every(span => index(span.start) && index(span.end) && span.start <= span.end)
		case "collapse":
		case "expand":
			return index(edit.at) && Number.isInteger(edit.level) && edit.level >= 1 && edit.level <= OUTLINE_MAX_LEVEL
		case "level":
			return Number.isInteger(edit.level) && edit.level >= 1 && edit.level <= OUTLINE_MAX_LEVEL + 1
		case "showDetail":
		case "hideDetail":
			return index(edit.at)
	}
}

export async function outlineAxis(
	document: XlsxDocument,
	sheet: SheetId,
	axis: SheetAxis,
	edit: SheetOutlineEdit,
	changes: SheetChangeSink
): Promise<SheetHandled> {
	const limit = axis === "rows" ? SHEET_MAX_ROWS : SHEET_MAX_COLS

	if (!validEdit(edit, limit)) return { refused: { reason: "tooLarge" } }

	const protection = document.protects(sheet, axis === "rows" ? "formatRows" : "formatColumns")

	if (protection !== null) return { refused: protection }

	const model = await document.ready(sheet)
	const before = axisPieces(model, axis)
	const next = outlineEdit(before, edit, summariesAfter(model, axis), limit)

	return next === null ? null : writePieces(document, model, sheet, axis, before, next, changes)
}

function axisPieces(model: XlsxSheetModel, axis: SheetAxis): OutlinePiece[] {
	return axis === "rows" ? rowPieces(model) : colPieces(model.cols)
}

function summariesAfter(model: XlsxSheetModel, axis: SheetAxis): boolean {
	return axis === "rows" ? model.summaryAbove !== true : model.summaryLeft !== true
}

// The axis's bits made `next`, as one undoable step; null when nothing differs.
async function writePieces(
	document: XlsxDocument,
	model: XlsxSheetModel,
	sheet: SheetId,
	axis: SheetAxis,
	before: readonly OutlinePiece[],
	next: readonly OutlinePiece[],
	changes: SheetChangeSink
): Promise<SheetHandled> {
	const { writes, hidden } = diffPieces(before, next)

	if (writes.length === 0) return null

	const formatBefore = model.format
	const depth = deepest(next)
	const formatAfter: XlsxSheetFormat =
		axis === "rows"
			? formatBefore.outlineLevelRow === depth
				? formatBefore
				: { ...formatBefore, outlineLevelRow: depth }
			: formatBefore.outlineLevelCol === depth
				? formatBefore
				: { ...formatBefore, outlineLevelCol: depth }
	const setFormat = (format: XlsxSheetFormat): void => {
		if (formatAfter === formatBefore) return

		model.format = format
		document.workbook.changes.sheetSection(sheet, "sheetFormatPr")
	}

	if (axis === "cols") {
		const colsBefore = model.cols
		const width = defaultColWidth(formatBefore, document.digitPx)
		let colsAfter: readonly XlsxColRange[] = colsBefore

		for (const write of writes) colsAfter = colsWithBits(colsAfter, write.first, write.last, write.bits, width)

		const set = (cols: readonly XlsxColRange[], format: XlsxSheetFormat, sink: SheetChangeSink): void => {
			model.cols = cols
			setFormat(format)
			document.workbook.changes.sheetSection(sheet, "cols")
			sink.layout(sheet)
		}

		set(colsAfter, formatAfter, changes)

		return {
			bytes: (colsBefore.length + colsAfter.length) * 64,
			undo: sink => set(colsBefore, formatBefore, sink),
			redo: sink => set(colsAfter, formatAfter, sink)
		}
	}

	const store = model.store as SheetStore
	const runsBefore = model.rowRuns
	let runsAfter = runsBefore
	const rows: number[] = []
	const befores: RowState[] = []
	const afters: RowState[] = []
	const visit = (row: number, state: RowState, bits: number): void => {
		const flat = (state.flags & RowFlag.HIDDEN) !== 0 && (bits & RowFlag.HIDDEN) === 0 && state.height === 0
		const flags = ((state.flags & ~BITS) | bits) & ~(flat ? RowFlag.CUSTOM_HEIGHT : 0)

		if (flags === state.flags && !flat) return

		rows.push(row)
		befores.push(state)
		afters.push({ ...state, flags, height: flat ? Number.NaN : state.height })
	}
	let created = 0

	for (const write of writes) {
		if (runsAfter !== undefined) runsAfter = runsWithBits(runsAfter, write.first, write.last, write.bits)

		if (write.bits === 0) {
			// Only rows with a record of their own have bits to take off.
			for (let b = Math.max(0, store.blockOf(write.first)); b < store.blocks.length; b++) {
				const block = store.blocks[b]

				if (block === undefined || block.firstRow > write.last) break

				for (let i = 0; i < block.rowCount; i++) {
					const row = block.firstRow + (block.rows[i] ?? 0)

					if (row > write.last) break
					if (row >= write.first) visit(row, rowState(store, row), 0)
				}
			}

			continue
		}

		for (let row = write.first; row <= write.last; row++) {
			const run = rowRunAt(runsBefore, row)

			if (run !== undefined) {
				row = run.last

				continue
			}

			const block = store.blocks[store.blockOf(row)]
			const own = block !== undefined && block.rowIndex(row) >= 0

			// Each row a record of its own, as a hide makes them.
			if (!own && ++created > MAX_HIDDEN_ROWS) return { refused: { reason: "tooLarge", detail: "rows" } }

			visit(row, own ? rowState(store, row) : NO_ROW, write.bits)
		}
	}

	if (hidden) await document.engineBeforeRows(changes)

	const set = (states: readonly RowState[], runs: typeof runsBefore, format: XlsxSheetFormat, sink: SheetChangeSink): void => {
		store.setRows(
			rows.map((row, index) => {
				const state = states[index] ?? NO_ROW

				return { row, height: state.height, style: state.style, flags: state.flags }
			})
		)

		if (runsAfter !== runsBefore) model.rowRuns = runs ?? []

		model.rowGroupsEdited = true
		setFormat(format)
		document.workbook.changes.sheetRows(sheet)
		sink.layout(sheet)
	}

	set(afters, runsAfter, formatAfter, changes)

	if (!hidden) {
		return {
			bytes: rows.length * 48,
			undo: sink => set(befores, runsBefore, formatBefore, sink),
			redo: sink => set(afters, runsAfter, formatAfter, sink)
		}
	}

	// SUBTOTAL and AGGREGATE leave hidden rows out.
	const results = new CellLog()

	document.rowsChanged(results, changes)
	results.seal((s, r, c) => document.state(s, r, c))

	return {
		bytes: rows.length * 48 + results.bytes,
		undo: sink => {
			set(befores, runsBefore, formatBefore, sink)
			document.rowsRestored(results, "before", sink)
		},
		redo: sink => {
			set(afters, runsAfter, formatAfter, sink)
			document.rowsRestored(results, "after", sink)
		}
	}
}

// --- Auto Outline and Clear Outline ---

export interface OutlineSpan {
	readonly start: number
	readonly end: number
}

// Every group taken off: the axis's levels lowered to 0, collapsed detail shown as Ungroup shows it.
export function clearOutline(list: readonly OutlinePiece[], after: boolean, limit: number): readonly OutlinePiece[] {
	const all = { op: "ungroup", spans: [{ start: 0, end: limit - 1 }] } as const
	let next = list

	for (let depth = deepest(list); depth > 0; depth--) next = outlineEdit(next, all, after, limit) ?? next

	return next
}

// The outline cleared, then grouped by `byDepth`: [d] holds the spans nested d deep, apart and ascending.
export function autoOutline(
	list: readonly OutlinePiece[],
	byDepth: readonly (readonly OutlineSpan[])[],
	after: boolean,
	limit: number
): readonly OutlinePiece[] {
	let next = clearOutline(list, after, limit)

	for (const spans of byDepth) if (spans.length > 0) next = outlineEdit(next, { op: "group", spans }, after, limit) ?? next

	return next
}

// What a formula at a cell summarizes, by the ranges of its own sheet it reads: on the rows axis a range in the
// formula's column ending on the row before it (starting on the row after it, summaries above), on the columns axis
// one in its row ending on the column before it (after it, summaries left). Each formula read once for both axes.
export function summarySpans(
	formulas: (visit: (row: number, col: number, text: string) => void) => void,
	own: string,
	after: { readonly rows: boolean; readonly cols: boolean }
): { rows: OutlineSpan[]; cols: OutlineSpan[] } {
	const rows = new Map<string, OutlineSpan>()
	const cols = new Map<string, OutlineSpan>()

	formulas((row, col, text) => {
		for (const ref of formulaInputs(text).refs) {
			const area = ref.area

			if (ref.lastSheet !== null || (ref.sheet !== null && !sameSheet(ref.sheet, own)) || area.kind !== "cell" || !area.range)
				continue

			if (area.startCol <= col && col <= area.endCol && (after.rows ? area.endRow === row - 1 : area.startRow === row + 1))
				rows.set(`${String(area.startRow)}:${String(area.endRow)}`, { start: area.startRow, end: area.endRow })

			if (area.startRow <= row && row <= area.endRow && (after.cols ? area.endCol === col - 1 : area.startCol === col + 1))
				cols.set(`${String(area.startCol)}:${String(area.endCol)}`, { start: area.startCol, end: area.endCol })
		}
	})

	return { rows: [...rows.values()], cols: [...cols.values()] }
}

// Spans nested into levels: one crossing a span kept is left out, as is one that would go past the deepest level or
// touch a span of its own depth (the two would read as one group).
export function nestSpans(spans: readonly OutlineSpan[]): OutlineSpan[][] {
	const sorted = [...spans].sort((a, b) => a.start - b.start || b.end - a.end)
	const byDepth: OutlineSpan[][] = []
	const stack: OutlineSpan[] = []
	// The end of the last span closed at each depth inside the open parent.
	const lastEnd: number[] = []

	for (const span of sorted) {
		for (let top = stack[stack.length - 1]; top !== undefined && top.end < span.start; top = stack[stack.length - 1]) {
			lastEnd[stack.length - 1] = top.end
			stack.pop()
		}

		const top = stack[stack.length - 1]
		const depth = stack.length

		if ((top !== undefined && (span.end > top.end || (span.start === top.start && span.end === top.end))) || depth >= OUTLINE_MAX_LEVEL)
			continue
		if (lastEnd[depth] === span.start - 1) continue

		stack.push(span)
		;(byDepth[depth] ??= []).push(span)
		lastEnd[depth + 1] = -2
	}

	return byDepth
}

async function outlineSheet(document: XlsxDocument, sheet: SheetId, op: "auto" | "clear", changes: SheetChangeSink): Promise<SheetHandled> {
	const protection = document.protects(sheet, "formatRows") ?? document.protects(sheet, "formatColumns")

	if (protection !== null) return { refused: protection }

	const model = await document.ready(sheet)
	const after = { rows: summariesAfter(model, "rows"), cols: summariesAfter(model, "cols") }
	let rowNext: (list: readonly OutlinePiece[]) => readonly OutlinePiece[] = list => clearOutline(list, after.rows, SHEET_MAX_ROWS)
	let colNext: (list: readonly OutlinePiece[]) => readonly OutlinePiece[] = list => clearOutline(list, after.cols, SHEET_MAX_COLS)

	if (op === "auto") {
		const own = document.workbook.sheets.find(entry => entry.id === sheet)?.name ?? ""
		const store = model.store as SheetStore
		const spans = summarySpans(
			visit => {
				for (const block of store.blocks) {
					const formulas = block.formulas

					if (formulas === null) continue

					for (let i = 0; i < block.rowCount; i++) {
						const row = block.firstRow + (block.rows[i] ?? 0)

						for (let k = block.rowStarts[i] ?? 0, end = block.rowStarts[i + 1] ?? 0; k < end; k++) {
							const formula = formulas[k] ?? -1
							const col = block.cols[k] ?? 0

							if (formula >= 0) visit(row, col, document.formulaText(model, formula, row, col))
						}
					}
				}
			},
			own,
			after
		)

		if (spans.rows.length === 0 && spans.cols.length === 0) return { refused: { reason: "noOutline" } }

		const rowDepths = nestSpans(spans.rows)
		const colDepths = nestSpans(spans.cols)

		rowNext = list => autoOutline(list, rowDepths, after.rows, SHEET_MAX_ROWS)
		colNext = list => autoOutline(list, colDepths, after.cols, SHEET_MAX_COLS)
	}

	const rowsBefore = axisPieces(model, "rows")
	const rows = await writePieces(document, model, sheet, "rows", rowsBefore, rowNext(rowsBefore), changes)

	if (rows !== null && "refused" in rows) return rows

	const colsBefore = axisPieces(model, "cols")
	const cols = await writePieces(document, model, sheet, "cols", colsBefore, colNext(colsBefore), changes)

	// A column write never refuses: its ranges take any span.
	if (cols !== null && "refused" in cols) return cols
	if (rows === null || cols === null) return rows ?? cols

	return {
		bytes: rows.bytes + cols.bytes,
		undo: async sink => {
			await cols.undo(sink)
			await rows.undo(sink)
		},
		redo: async sink => {
			await rows.redo(sink)
			await cols.redo(sink)
		}
	}
}

export const outlineFeature = defineSheetFeature<XlsxDocument>({
	id: "outline",
	commands: {
		"axis.outline": {
			info: { write: true },
			run: (context, command) => outlineAxis(context.doc, command.sheet, command.axis, command.edit, context.changes)
		},
		"outline.sheet": {
			info: { write: true },
			run: (context, command) => outlineSheet(context.doc, command.sheet, command.op, context.changes)
		}
	}
})
