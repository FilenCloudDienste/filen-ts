import {
	SHEET_MAX_COLS,
	SHEET_MAX_ROWS,
	type SheetCommand,
	type SheetCommandOf,
	type SheetId,
	type SheetRange,
	type SheetRefusal
} from "../../sheet/protocol"
import type { XlsxDocument } from "../../xlsx/edit/document"
import type { SheetStore } from "../../xlsx/model/store"
import { filteredOutRows, grownFilterRange, holdFromRow } from "../../xlsx/edit/filter"
import { fillSources } from "../../sheet/fill/fill"
import { decodeUtf8 } from "../../xml/index"
import { odsChartsRefusal } from "../charts/write"
import { odsDrawingsRefusal } from "../drawings/write"
import { openFormula } from "../formula/toOf"
import { odsSource, type OdsSource } from "../source"
import { cellPrint, deletedWithSheet, movedText, namedBoxes, shifterOf, type OdsUnheld, type Shifter, type UnheldItem } from "../unheld"
import { conditionsRefusal } from "./conditions"
import { CellRefused, lineEnds, STRICT_ERRORS, storeValue, Value, type CellValue } from "./cells"
import { OdsStyleWriter, StyleRefused } from "./styles"
import { printRanges, PROTECTION_ALLOWS } from "./content"
import { sheetValidations, ValidationRefused } from "./validations"
import { currentSection } from "./features"
import { filterRange, FilterRefused } from "./filters"
import { NameRefused, namesPlan, scopeSheetName } from "./names"
import { OdfNs } from "../../odf/namespaces"
import { partMark, sheetMark, workbookMark } from "../../xlsx/model/changes"
import {
	RowFlag,
	rowRunAt,
	type XlsxDefinedName,
	type XlsxProtectionHash,
	type XlsxSheetModel,
	type XlsxSheetProtection
} from "../../xlsx/model/types"
import { rowState } from "../../xlsx/edit/history"
import type { XlsxClip } from "../../xlsx/edit/clipboard"
import { clipRowOf } from "../../xlsx/edit/pasteSpecial"
import { parseTsv } from "../../sheet/clipboard/tsv"
import { cellKey } from "../../sheet/model/model"

// Whether the OpenDocument writer can hold what an edit just did, asked once the edit ran (and undone at once when
// it cannot): what it changed is among what the writer writes, and each cell it touched has a formula OpenFormula
// can say, a format a style can say and text a paragraph can hold. A refusal names the first thing that cannot.

// Sheet sections the writer writes from the model.
const SECTIONS: ReadonlySet<string> = new Set([
	"cols",
	"mergeCells",
	"hyperlinks",
	"sheetPr",
	"dimension",
	"legacyDrawing",
	"sheetViews",
	"sheetProtection",
	"dataValidations",
	"autoFilter",
	// Only its outline depth changes, which the row and column groups written imply.
	"sheetFormatPr",
	// A drawing added to a sheet: written as its table:shapes (drawings/write.ts).
	"drawing",
	// Written as the source's calcext:conditional-formats moved with the cells (conditions.ts).
	"conditionalFormatting",
	// The Excel 2010 halves of data bars, written as their calcext:data-bar attributes; anything else it holds is
	// refused (conditions.ts).
	"extLst"
])
// Workbook sections (defined names: print areas, checked below; calcPr: the calculation mode, written to settings.xml's
// AutoCalculate, and precision as shown, to content.xml's table:calculation-settings).
const WORKBOOK_SECTIONS: ReadonlySet<string> = new Set(["sheets", "bookViews", "workbookProtection", "definedNames", "calcPr"])
const PRINT_AREA = "_XLNM.PRINT_AREA"
// Names the writer keeps with what they name: a sheet's print area on its table, its filter's range with its database
// range.
const OWN_NAMES: ReadonlySet<string> = new Set([PRINT_AREA, "_XLNM._FILTERDATABASE"])
// Parts written through what they hold (a sheet's notes), and sheets' own parts added or taken away with them.
const PARTS = /^xl\/(?:comments\d*\.xml|drawings\/vmlDrawing\d*\.vml|worksheets\/(?:_rels\/)?sheet\d+\.xml(?:\.rels)?)$/
// Drawings, their pictures and charts: written as table:shapes, pictures and chart objects (charts/write.ts,
// drawings/write.ts), which refuse what they cannot write.
const DRAWING_PARTS = /^xl\/(?:drawings\/(?:_rels\/)?drawing\d+\.xml(?:\.rels)?|media\/[^/]+|charts\/(?:_rels\/)?chart\d+\.xml(?:\.rels)?)$/

// What each document's checks found already, by what they checked: whether each formula text OpenFormula can say,
// and each format's verdict. The style writer only plans (its markup is never written) and is replaced once it holds
// STYLE_WRITER_BOUND styles; a format's verdict depends on the format alone, so the verdicts stay.
interface Known {
	readonly formulas: Map<string, boolean>
	readonly styles: Map<number, string | null>
	writer: OdsStyleWriter
}

const known = new WeakMap<XlsxDocument, Known>()
// Formula texts remembered before the cache starts over (a fill down a column gives each row its own text).
const FORMULA_CACHE_BOUND = 4096
const STYLE_WRITER_BOUND = 256

// The cache bounds, for tests.
export const ODS_CHECK_BOUNDS = { formulas: FORMULA_CACHE_BOUND, styles: STYLE_WRITER_BOUND } as const

function unsupported(detail: string): SheetRefusal {
	return { reason: "unsupported", detail }
}

// A table's header rows (its print titles, which an edit keeps where they are) in row groups written again: the rows
// of one outline level, as table:table-header-rows holds rows alone (ODF 1.3 schema) and so sits inside one level's
// groups.
function headerRowsRefusal(document: XlsxDocument, source: OdsSource): SheetRefusal | null {
	for (const table of source.tables) {
		const model = document.model(table.id)

		if (model === null || model.rowGroupsEdited !== true) continue

		const titles = document.workbook.definedNames.find(
			name => name.sheet === table.id && name.name.toUpperCase() === "_XLNM.PRINT_TITLES"
		)
		const rows = titles === undefined ? null : /!\$(\d+):\$(\d+)(?:,|$)/.exec(titles.formula)

		if (rows === null) continue

		const store = model.store as SheetStore
		const level = (row: number): number =>
			((rowRunAt(model.rowRuns, row)?.flags ?? rowState(store, row).flags) & RowFlag.OUTLINE_MASK) >> RowFlag.OUTLINE_SHIFT
		const first = Number(rows[1]) - 1
		const last = Number(rows[2]) - 1
		const expected = level(first)

		for (let row = first + 1; row <= last; row++) if (level(row) !== expected) return unsupported("headerRowsOutline")
	}

	return null
}

export function odsEditRefusal(
	document: XlsxDocument,
	touched: ReadonlyMap<SheetId, readonly SheetRange[]>,
	command?: SheetCommand
): SheetRefusal | null {
	const source = odsSource(document.workbook)

	if (source === undefined) return null

	const changes = document.workbook.changes
	// What this edit marked (an edit refused before and undone leaves its marks in the cumulative log: they are not
	// this edit's); every mark since open where no journal was begun.
	const journal = changes.endJournal?.() ?? null
	const part = (name: string): SheetRefusal | null => (PARTS.test(name) || DRAWING_PARTS.test(name) ? null : unsupported(name))

	if (journal === null) {
		for (const [, sheet] of changes.sheets) for (const name of sheet.sections.keys()) if (!SECTIONS.has(name)) return unsupported(name)
		for (const name of changes.workbookSections.keys()) if (!WORKBOOK_SECTIONS.has(name)) return unsupported(name)
		for (const name of changes.parts.keys()) if (part(name) !== null) return unsupported(name)
	} else {
		for (const mark of journal) {
			const [kind = "", first = "", second = ""] = mark.split("\u0000")

			if (kind === "s" && !SECTIONS.has(second)) return unsupported(second)
			if (kind === "w" && !WORKBOOK_SECTIONS.has(first)) return unsupported(first)
			if (kind === "p" && part(first) !== null) return unsupported(first)
		}
	}

	// A copy is written from the model and its drawing: an object the drawing leaves out would not be in it.
	if (command?.type === "sheet.duplicate") {
		const table = source.tables.find(candidate => candidate.id === command.sheet)

		if (table !== undefined && source.drawings.undrawn.has(table.index)) return unsupported("undrawnObjects")
	}

	// Built once for both checks, which only read it.
	const shifter = shifterOf(document.workbook, source.tables)
	const kept = unheldRefusal(document, source, shifter, touched, command)

	if (kept !== null) return kept

	const conditions = conditionsVerdict(document, source, shifter, journal)

	if (conditions !== null) return conditions

	if (command === undefined || (command.type === "axis.outline" && command.axis === "rows")) {
		const headerRows = headerRowsRefusal(document, source)

		if (headerRows !== null) return headerRows
	}

	const chart = odsChartsRefusal(document)

	if (chart !== null) return { reason: "chartUnsupported", detail: chart }

	const drawing = odsDrawingsRefusal(document)

	if (drawing !== null) return unsupported(drawing)

	// The checks below run for what this edit marked (each mark since open where no journal was begun). Validations,
	// filters and print areas also read sheet names: a sheet renamed, moved, added or deleted runs them all again.
	const sheetsMarked = journal === null || journal.has(workbookMark("sheets"))
	const sectionMarked = (id: SheetId, section: string): boolean => sheetsMarked || journal?.has(sheetMark(id, section)) === true

	// Validations: each rule as a table:content-validation can say it.
	for (const [id, sheet] of changes.sheets) {
		if (!sheet.sections.has("dataValidations") || !sectionMarked(id, "dataValidations")) continue

		const entry = document.workbook.sheets.find(candidate => candidate.id === id)
		const model = entry?.model

		if (entry === undefined || model === null || model === undefined) continue

		try {
			sheetValidations(model, entry.name, null, currentSection(document.workbook, model, "dataValidations"), new Set())
		} catch (error) {
			if (error instanceof ValidationRefused) return { reason: "unsupported", detail: "validation" }

			throw error
		}
	}

	// Filters: criteria a table:filter can say.
	for (const [id, sheet] of changes.sheets) {
		if (!sheet.sections.has("autoFilter") || !sectionMarked(id, "autoFilter")) continue

		const entry = document.workbook.sheets.find(candidate => candidate.id === id)
		const model = entry?.model

		if (entry === undefined || model === null || model === undefined) continue

		try {
			filterRange(currentSection(document.workbook, model, "autoFilter") ?? "", entry.name, "check")
		} catch (error) {
			if (error instanceof FilterRefused) return { reason: "filterCriteria", detail: "openDocument" }

			throw error
		}
	}

	// A password hash ODF holds (its key and the key's digest): not one salted and spun as Excel's are.
	const hashRefusal = (hash: XlsxProtectionHash): SheetRefusal | null =>
		(hash.saltValue ?? "") !== "" || (hash.spinCount ?? 0) > 0 || (hash.legacy ?? "") !== "" ? unsupported("passwordHash") : null

	for (const entry of document.workbook.sheets) {
		const protection = entry.model?.protection

		if (protection !== null && protection !== undefined) {
			const refusal = hashRefusal(protection.hash)

			if (refusal !== null) return refusal

			// What stays allowed is LibreOffice's own attributes, which only some actions have: without them, selecting
			// cells and nothing else. As the source has it, its key included, it stays as written.
			const allowed = (sheet: XlsxSheetProtection): string => [...sheet.allows].sort().join()
			const held = source.tables.find(table => table.id === entry.id)?.protection ?? null
			const asWritten =
				held !== null &&
				allowed(protection) === allowed(held) &&
				(protection.hash.hashValue ?? "") === (held.hash.hashValue ?? "") &&
				(protection.hash.algorithmName ?? "") === (held.hash.algorithmName ?? "")

			if (
				!asWritten &&
				([...source.prefixes.values()].includes(OdfNs.loext)
					? [...protection.allows].some(action => !PROTECTION_ALLOWS.has(action))
					: allowed(protection) !== "selectLockedCells,selectUnlockedCells")
			)
				return unsupported("protectionAllows")
		}
	}

	if (document.workbook.protection !== null) {
		if (document.workbook.protection.windows) return unsupported("windowsProtection")

		const refusal = hashRefusal(document.workbook.protection.hash)

		if (refusal !== null) return refusal
	}

	// Defined names: print areas the writer puts on their tables; any other name as it was.
	if (changes.workbookSections.has("definedNames") && (sheetsMarked || journal?.has(workbookMark("definedNames")) === true)) {
		const others = (names: readonly XlsxDefinedName[]): string =>
			JSON.stringify(
				names
					.filter(name => !OWN_NAMES.has(name.name.toUpperCase()))
					.map(name => [name.name, name.sheet, name.formula, name.hidden])
					.sort()
			)

		const builtIn = (names: readonly XlsxDefinedName[]): readonly XlsxDefinedName[] => names.filter(name => /^_xlnm\./i.test(name.name))

		if (others(builtIn(document.workbook.definedNames)) !== others(builtIn(source.definedNames))) return unsupported("definedNames")

		if (others(document.workbook.definedNames) !== others(source.definedNames)) {
			try {
				namesPlan(document.workbook.definedNames, source.definedNames, scopeSheetName(document))
			} catch (error) {
				if (error instanceof NameRefused) return unsupported("definedNames")

				throw error
			}
		}

		for (const name of document.workbook.definedNames) {
			const sheet = document.workbook.sheets.find(entry => entry.id === name.sheet)

			if (name.name.toUpperCase() === PRINT_AREA && sheet !== undefined && printRanges(name.formula, sheet.name) === undefined)
				return unsupported("printArea")
		}
	}

	// A note shown all the time: an office:annotation's office:display, which the reader does not take back.
	for (const [name, write] of changes.parts) {
		if (write === null || !name.endsWith(".vml") || journal?.has(partMark(name)) === false) continue

		const bytes = write.write(document.workbook)

		if (bytes instanceof Uint8Array && /<x:Visible\s*\/?>/.test(decodeUtf8(bytes))) return unsupported("shownNote")
	}

	let state = known.get(document)

	if (state === undefined) {
		state = {
			formulas: new Map(),
			styles: new Map(),
			writer: new OdsStyleWriter(source.styles, document.styles)
		}
		known.set(document, state)
	}

	for (const [sheet, ranges] of touched) {
		const model = document.model(sheet)

		if (model === null) continue

		const store = model.store as SheetStore
		// An error there may be a formula's kept result, and this edit entered none.
		const keepsErrors =
			command !== undefined &&
			source.unheld.unfollowed !== undefined &&
			source.tables.some(table => table.id === sheet && source.unheld.unfollowed?.has(table.name) === true) &&
			!entersContents(command)

		for (const range of ranges) {
			let refusal: SheetRefusal | null = null

			store.forEachCell(range, (row, col, slot) => {
				if (refusal !== null) return

				refusal = cellRefusal(document, source, store, slot, state)

				if (refusal === ERROR_VALUE && (keepsErrors || holdsKeptResult(document, source, shifter, sheet, row, col))) refusal = null
			})

			if (refusal !== null) return refusal
		}

		const columnsSet =
			journal === null ? changes.sheets.get(sheet)?.sections.has("cols") === true : journal.has(sheetMark(sheet, "cols"))
		const axes = axisRefusal(document, source, model, ranges, columnsSet, state)

		if (axes !== null) return axes
	}

	return null
}

// The formats of whole columns this edit set, and of the rows whose whole width it did: their cells without one of
// their own have none in the store.
function axisRefusal(
	document: XlsxDocument,
	source: OdsSource,
	model: XlsxSheetModel,
	ranges: readonly SheetRange[],
	columnsSet: boolean,
	state: Known
): SheetRefusal | null {
	if (columnsSet)
		for (const range of model.cols) {
			const refused = range.style > 0 ? styleRefusal(document, source, range.style, state) : null

			if (refused !== null) return unsupported(refused)
		}

	const store = model.store as SheetStore

	for (const range of ranges) {
		if (range.endCol < SHEET_MAX_COLS - 1) continue

		for (let b = Math.max(0, store.blockOf(range.startRow)); b < store.blocks.length; b++) {
			const block = store.blocks[b]

			if (block === undefined || block.firstRow > range.endRow) break

			for (let i = 0; i < block.rowCount; i++) {
				const row = block.firstRow + (block.rows[i] ?? 0)

				if (row < range.startRow || row > range.endRow || ((block.rowFlags[i] ?? 0) & RowFlag.CUSTOM_FORMAT) === 0) continue

				const refused = styleRefusal(document, source, Math.max(0, block.rowStyles[i] ?? 0), state)

				if (refused !== null) return unsupported(refused)
			}
		}
	}

	return null
}

// Whether an edit may enter something into cells; any other leaves what they hold.
function entersContents(command: SheetCommand): boolean {
	switch (command.type) {
		case "clipboard.paste":
			return command.special === undefined || !["formats", "comments", "validation", "columnWidths"].includes(command.special.paste)
		case "cells.clear":
			return false
		case "link.set":
			return command.text !== undefined
		default:
			return !/^(?:axis|cellStyle|conditionalFormat|format|link|merge|note|thread|validation)\./.test(command.type)
	}
}

// What only the cells before the edit under way tell.
interface Begun {
	// The session's latest copy (a paste moves a cut's to where it went), and whether it holds a formula's result alone.
	readonly clip: {
		readonly id: number
		readonly sheet: SheetId
		readonly range: SheetRange
		readonly cut: boolean
		readonly tsv: string
		readonly kept: boolean
	} | null
	// Whether a fill reads a cell holding a formula's result alone (a trend writes over the cells it reads).
	readonly fillsKept: boolean
	// The cells holding one among those the edit may move, or combine with what is pasted.
	readonly results: readonly SheetRange[]
	// The cells a sort or a removal of duplicates may move; null for any other edit.
	readonly moves: SheetRange | null
}

const begun = new WeakMap<XlsxDocument, Begun>()
// Whether a copy holds a formula's result alone, told when it is made: edits, undo and redo may move its cells after.
const clipsKept = new WeakMap<XlsxClip, boolean>()

// Whether the source has formulas of which the model holds only the results.
function keepsFormulas(source: OdsSource): boolean {
	return source.unheld.formulas.size > 0 || source.unheld.unfollowed !== undefined
}

function clipKept(source: OdsSource, shifter: Shifter, clip: XlsxClip): boolean {
	return keptResults(source, shifter, clip.sheet, [clip.grid.range], clipHolds(clip)).length > 0
}

export function odsCopied(document: XlsxDocument, clip: XlsxClip): void {
	const source = odsSource(document.workbook)

	if (source !== undefined && keepsFormulas(source))
		clipsKept.set(clip, clipKept(source, shifterOf(document.workbook, source.tables), clip))
}

// The cells in the ranges of a sheet holding the result of such a formula now (`known`: only those told to).
function heldNow(
	document: XlsxDocument,
	source: OdsSource,
	shifter: Shifter,
	sheet: SheetId,
	ranges: readonly SheetRange[],
	known = false
): SheetRange[] {
	const model = document.model(sheet)

	return keptResults(
		source,
		shifter,
		sheet,
		ranges,
		(row, col, cached) => cellPrint(model, document.workbook.sharedStrings, row, col) === cached,
		known
	)
}

function cellCount(ranges: readonly SheetRange[]): number {
	return ranges.reduce((count, range) => count + (range.endRow - range.startRow + 1) * (range.endCol - range.startCol + 1), 0)
}

function reorders(command: SheetCommand): command is SheetCommandOf<"sort.apply"> | SheetCommandOf<"data.removeDuplicates"> {
	return command.type === "sort.apply" || command.type === "data.removeDuplicates"
}

// The cells such a command may move: a header stays, rows typed below a filter go with a sort sent from it.
function movable(document: XlsxDocument, command: SheetCommandOf<"sort.apply"> | SheetCommandOf<"data.removeDuplicates">): SheetRange {
	const { header } = command
	const model = command.type === "sort.apply" && command.filtered === true ? document.model(command.sheet) : null
	const range = model === null ? command.range : grownFilterRange(document, model, command.range)

	if (!header) return range

	return command.type === "sort.apply" && command.orientation === "cols"
		? { ...range, startCol: range.startCol + 1 }
		: { ...range, startRow: range.startRow + 1 }
}

// Tells a sort sent from a filter which row below it holds a formula the model does not carry: the list ends above it.
function holdBelowFilter(
	document: XlsxDocument,
	source: OdsSource,
	shifter: Shifter,
	command: SheetCommandOf<"sort.apply"> | SheetCommandOf<"data.removeDuplicates">
): void {
	holdFromRow(document, null)

	if (command.type !== "sort.apply" || command.filtered !== true) return

	const { sheet, range } = command
	const model = document.model(sheet)
	const below = range.endRow + 1

	// Not read yet: no row below is known to be free of one.
	if (model === null) {
		holdFromRow(document, { sheet, row: below })

		return
	}

	const { endRow } = grownFilterRange(document, model, range)

	if (endRow < below) return

	// Those typed over too: a save writes one again where a value equal to its result comes to lie.
	const kept = keptResults(source, shifter, sheet, [{ ...range, startRow: below, endRow }], () => true)

	if (kept.length > 0) holdFromRow(document, { sheet, row: kept.reduce((row, cells) => Math.min(row, cells.startRow), endRow) })
}

export function odsEditBegins(document: XlsxDocument, command: SheetCommand): void {
	const { clip } = document
	const source = odsSource(document.workbook)
	let kept = false
	let fillsKept = false
	let results: readonly SheetRange[] = []
	let moves: SheetRange | null = null

	if (source !== undefined && keepsFormulas(source)) {
		let known: Shifter | undefined
		const shifter = (): Shifter => (known ??= shifterOf(document.workbook, source.tables))
		const heldIn = (sheet: SheetId, ranges: readonly SheetRange[]): SheetRange[] => heldNow(document, source, shifter(), sheet, ranges)

		if (clip !== null) {
			// Not told yet: one a cut left where it was pasted.
			kept = clipsKept.get(clip) ?? clipKept(source, shifter(), clip)
			clipsKept.set(clip, kept)
		}

		const reads = fillReads(document, command)

		fillsKept = reads !== null && heldIn(reads.sheet, reads.ranges).length > 0

		if (reorders(command)) {
			holdBelowFilter(document, source, shifter(), command)
			moves = movable(document, command)
			results = heldIn(command.sheet, [moves])
		} else if (command.type === "clipboard.paste" && combines(command))
			results = heldIn(command.sheet, [{ startRow: 0, startCol: 0, endRow: SHEET_MAX_ROWS - 1, endCol: SHEET_MAX_COLS - 1 }])
	}

	begun.set(document, {
		clip:
			clip === null ? null : { id: clip.id, sheet: clip.sheet, range: clip.grid.range, cut: clip.grid.cut, tsv: clip.grid.tsv, kept },
		fillsKept,
		results,
		moves
	})
}

// Whether a paste combines the cells it lands on with what it pastes: one pasted over is replaced, as an entry does.
function combines({ special }: SheetCommandOf<"clipboard.paste">): boolean {
	return (
		special !== undefined &&
		special.operation !== "none" &&
		(special.paste === "all" || special.paste === "formulas" || special.paste === "values")
	)
}

const KEPT_FORMULA: SheetRefusal = { reason: "formula", detail: "keptFormula" }

function intersects(a: SheetRange, b: SheetRange): boolean {
	return a.startRow <= b.endRow && b.startRow <= a.endRow && a.startCol <= b.endCol && b.startCol <= a.endCol
}

// A kept formula's cells as they are now, null once none is left.
function keptBox(item: UnheldItem, shifter: Shifter): SheetRange | null {
	const move = shifter.moves.get(item.sheet)

	if (move === null || move === undefined) return null

	const ends = (axis: typeof move.rows, first: number, count: number): readonly [number, number] => {
		const from = axis.nextKept(first)
		const to = axis.previousKept(first + count - 1)

		return from < 0 || to < from ? [0, -1] : [axis.target(from), axis.target(to)]
	}
	const [startRow, endRow] = ends(move.rows, item.row, item.rows)
	const [startCol, endCol] = ends(move.cols, item.col, item.cols)

	return endRow < startRow || endCol < startCol ? null : { startRow, startCol, endRow, endCol }
}

// The cells in the ranges of a sheet that hold the result alone of a formula still (`holds` it at a cell), not a value
// entered since; those of which that is not known too, unless only `known` ones are asked for.
function keptResults(
	source: OdsSource,
	shifter: Shifter,
	sheet: SheetId,
	ranges: readonly SheetRange[],
	holds: (row: number, col: number, cached: string) => boolean,
	known = false
): SheetRange[] {
	const table = source.tables.find(candidate => candidate.id === sheet)
	const found: SheetRange[] = []

	if (table === undefined) return found
	if (source.unheld.unfollowed?.has(table.name) === true) return known ? [] : [...ranges]

	for (const item of source.unheld.items) {
		if (item.kind !== "formula" || item.sheet !== table.name || (known && item.cached === undefined)) continue

		const box = keptBox(item, shifter)

		if (box === null) continue

		for (const range of ranges) {
			if (!intersects(box, range)) continue

			const startCol = Math.max(box.startCol, range.startCol)
			const endCol = Math.min(box.endCol, range.endCol)

			for (let row = Math.max(box.startRow, range.startRow); row <= Math.min(box.endRow, range.endRow); row++)
				for (let col = startCol; col <= endCol; col++) {
					if (item.cached !== undefined && !holds(row, col, item.cached)) continue

					const from = col

					while (col < endCol && (item.cached === undefined || holds(row, col + 1, item.cached))) col++

					const last = found.at(-1)

					if (last !== undefined && last.endRow === row - 1 && last.startCol === from && last.endCol === col)
						found[found.length - 1] = { ...last, endRow: row }
					else found.push({ startRow: row, startCol: from, endRow: row, endCol: col })
				}
		}
	}

	return found
}

// Whether a copy's cell (at its place in the sheet) holds a cellPrint, as clipOf keeps each kind of value: the cells
// themselves may have been edited, undone or redone since.
function clipHolds(clip: XlsxClip): (row: number, col: number, cached: string) => boolean {
	let fields: string[][] | undefined

	return (row, col, cached) => {
		const [value, number, text] = JSON.parse(cached) as [CellValue["value"], number, string]
		const clipRow = clipRowOf(clip, row)

		if (clipRow < 0) return false

		const clipCol = col - clip.grid.range.startCol
		const key = cellKey(clipRow, clipCol)
		const entry = clip.grid.inputs.get(key)

		if (value === Value.NUMBER) return clip.values.get(key) === number && entry?.startsWith("=") !== true
		if (clip.values.has(key)) return false

		// Text is quoted where it would read as something else: as a boolean or an error, say.
		const quoted = value !== Value.BOOLEAN && value !== Value.ERROR && entry?.startsWith("'") === true
		const shown = quoted ? entry.slice(1) : (entry ?? (fields ??= parseTsv(clip.grid.tsv))[clipRow]?.[clipCol] ?? "")

		return lineEnds(shown) === (value === Value.BOOLEAN ? (number === 0 ? "FALSE" : "TRUE") : text)
	}
}

// The cells a fill copies or continues; null for any other command.
function fillReads(
	document: XlsxDocument,
	command: SheetCommand
): { readonly sheet: SheetId; readonly ranges: readonly SheetRange[] } | null {
	switch (command.type) {
		case "fill.copy": {
			const model = document.model(command.sheet)

			return {
				sheet: command.sheet,
				ranges: model === null ? [] : fillSources(command.ranges, command.direction, filteredOutRows(document, model))
			}
		}
		case "fill.auto":
			return { sheet: command.sheet, ranges: [command.source] }
		case "fill.series": {
			const { sheet, range, options } = command

			// Without a trend a series starts from each line's first cell and reads no other (seriesLine).
			if (options.type !== "autoFill" && (!options.trend || options.type === "date"))
				return {
					sheet,
					ranges: [command.orientation === "cols" ? { ...range, endRow: range.startRow } : { ...range, endCol: range.startCol }]
				}

			return { sheet, ranges: [range] }
		}
		default:
			return null
	}
}

// Each source's kept formulas by their cell, and those repeated over several by their table.
const keptCells = new WeakMap<
	OdsUnheld,
	{ readonly cells: ReadonlyMap<string, UnheldItem>; readonly repeated: ReadonlyMap<string, readonly UnheldItem[]> }
>()

// Whether a cell holds the result of a formula the model does not carry: written with that formula (cellMarkup).
function holdsKeptResult(document: XlsxDocument, source: OdsSource, shifter: Shifter, sheet: SheetId, row: number, col: number): boolean {
	const unheld = source.unheld
	const table = source.tables.find(candidate => candidate.id === sheet)
	const move = table === undefined ? undefined : shifter.moves.get(table.name)

	if (table === undefined || move === null || move === undefined || unheld.formulas.size === 0) return false

	let known = keptCells.get(unheld)

	if (known === undefined) {
		const cells = new Map<string, UnheldItem>()
		const repeated = new Map<string, UnheldItem[]>()

		for (const item of unheld.items) {
			if (item.kind !== "formula") continue

			if (item.rows === 1 && item.cols === 1) {
				cells.set(`${item.sheet}\u0000${item.row}\u0000${item.col}`, item)

				continue
			}

			const list = repeated.get(item.sheet)

			if (list === undefined) repeated.set(item.sheet, [item])
			else list.push(item)
		}

		known = { cells, repeated }
		keptCells.set(unheld, known)
	}

	const fromRow = move.rows.source(row)
	const fromCol = move.cols.source(col)

	if (fromRow < 0 || fromCol < 0) return false

	const item =
		known.cells.get(`${table.name}\u0000${fromRow}\u0000${fromCol}`) ??
		known.repeated
			.get(table.name)
			?.find(
				candidate =>
					fromRow >= candidate.row &&
					fromRow < candidate.row + candidate.rows &&
					fromCol >= candidate.col &&
					fromCol < candidate.col + candidate.cols
			)

	return item?.cached !== undefined && cellPrint(document.model(sheet), document.workbook.sharedStrings, row, col) === item.cached
}

// What the last structure verdict was given for: each table's sheet name and axes now.
const verdicts = new WeakMap<XlsxDocument, { readonly state: readonly unknown[]; readonly refusal: SheetRefusal | null }>()

// Whether the addresses of what the model does not carry (unheld.ts) can follow the edit: moved as LibreOffice
// moves them where that is certain, the edit refused where it is not.
function unheldRefusal(
	document: XlsxDocument,
	source: OdsSource,
	shifter: Shifter,
	touched: ReadonlyMap<SheetId, readonly SheetRange[]>,
	command: SheetCommand | undefined
): SheetRefusal | null {
	const unheld = source.unheld

	if (unheld.items.length === 0 && unheld.pinned.size === 0 && unheld.opaque === null) return null

	const keptReferences: SheetRefusal = { reason: "unsupported", detail: "keptReferences" }
	const type = command?.type

	// Cells shifted within a band of rows or columns, or dragged (a cut or copy whose clip is the drag's own, an
	// insert): nothing outside the model is moved so.
	if (type === "cells.shift" || type === "cells.move") return keptReferences

	if (type === "sheet.duplicate") {
		const table = source.tables.find(candidate => candidate.id === command?.sheet)

		// The copy is written from the model: what it does not carry would not be in it. Past the collector's bounds
		// which table holds what is not known.
		if (unheld.opaque !== null) return { reason: "unsupported", detail: unheld.opaque }
		if (table !== undefined && (unheld.rows.has(table.name) || unheld.pinned.has(table.name))) return keptReferences
	}

	// A paste of the session's own copy: from where it was copied (the paste handler takes it so, ownClip). A values
	// paste writes results and moves nothing; Paste Special moves nothing either, its entries pasted from the copy.
	const { clip, fillsKept, results, moves } = begun.get(document) ?? { clip: null, fillsKept: false, results: [], moves: null }
	const special = command?.type === "clipboard.paste" ? command.special : undefined
	const pasted =
		((command?.type === "clipboard.paste" &&
			command.values !== true &&
			(special === undefined || special.paste === "all" || special.paste === "formulas")) ||
			command?.type === "clipboard.pasteHtml") &&
		clip !== null &&
		command.clip === clip.id &&
		document.workbook.sheet(clip.sheet) !== undefined &&
		lineEnds(command.text ?? clip.tsv) === lineEnds(clip.tsv)
			? clip
			: null

	if (pasted !== null) {
		const sheetName = document.workbook.sheets.find(entry => entry.id === pasted.sheet)?.name

		// A formula the model holds only the result of would be pasted as that result.
		if (pasted.kept) return KEPT_FORMULA

		// A cut moves its cells: what names them outside the model would name where they were.
		if (pasted.cut && special === undefined) {
			if (unheld.opaque !== null) return { reason: "unsupported", detail: unheld.opaque }

			for (const item of unheld.items) {
				if (deletedWithSheet(item, source.tables, shifter)) continue

				const boxes = namedBoxes(item, shifter)

				if (boxes === null) return keptReferences

				for (const box of boxes)
					if ((box.sheet === "" || box.sheet === sheetName) && intersects(box, pasted.range)) return keptReferences
			}

			for (const [name, move] of shifter.moves) {
				const reason = unheld.pinned.get(name)

				if (reason !== undefined && move !== null && move.name === sheetName) return { reason: "unsupported", detail: reason }
			}
		}
	}

	// A fill copies or continues what it reads: a formula there would be taken as its result.
	if (fillsKept) return KEPT_FORMULA

	// Cells moved within a sheet, or combined with what is pasted: a formula there would become its result. The ranges
	// touched may take in more than the edit changed (past 256 one box over them all): a cell beside those a paste
	// combined with holds its result still.
	if (command !== undefined && "sheet" in command) {
		const ranges = touched.get(command.sheet) ?? []
		const within = (cells: SheetRange): boolean => ranges.some(range => intersects(cells, range))
		const met = results.filter(within)

		if (
			met.length > 0 &&
			(reorders(command) || cellCount(heldNow(document, source, shifter, command.sheet, met, true)) < cellCount(met))
		)
			return KEPT_FORMULA

		// A value equal to a formula's result, moved to the cell where that was typed over: a save would write the formula
		// again.
		if (reorders(command) && moves !== null && heldNow(document, source, shifter, command.sheet, [moves]).some(within))
			return KEPT_FORMULA
	}

	if (!shifter.changed) return null

	const state = [...shifter.moves.values()].flatMap(move => (move === null ? [null] : [move.name, move.rows, move.cols]))
	const last = verdicts.get(document)

	if (last !== undefined && last.state.length === state.length && last.state.every((value, index) => value === state[index]))
		return last.refusal

	const refusal = structureRefusal(unheld, source.tables, shifter)

	verdicts.set(document, { state, refusal })

	return refusal
}

// What the last conditional formatting verdict was given for: each table's sheet name and axes now.
const conditionVerdicts = new WeakMap<XlsxDocument, readonly unknown[]>()

// The conditional formatting check (conditions.ts), where this edit marked it or moved or renamed a sheet.
function conditionsVerdict(
	document: XlsxDocument,
	source: OdsSource,
	shifter: Shifter,
	journal: ReadonlySet<string> | null
): SheetRefusal | null {
	const marked =
		journal === null
			? [...document.workbook.changes.sheets.values()].some(
					sheet => sheet.sections.has("conditionalFormatting") || sheet.sections.has("extLst")
				)
			: [...journal].some(
					mark => mark.startsWith("s\u0000") && (mark.endsWith("\u0000conditionalFormatting") || mark.endsWith("\u0000extLst"))
				)
	const state = [...shifter.moves.values()].flatMap(move => (move === null ? [null] : [move.name, move.rows, move.cols]))
	const last = conditionVerdicts.get(document)

	if (!marked && last !== undefined && last.length === state.length && last.every((value, index) => value === state[index])) return null
	if (!marked && last === undefined && !shifter.changed) return null

	conditionVerdicts.set(document, state)

	return conditionsRefusal(document, source, shifter)
}

function structureRefusal(unheld: OdsUnheld, tables: OdsSource["tables"], shifter: Shifter): SheetRefusal | null {
	const refused = (detail: string): SheetRefusal => ({ reason: "unsupported", detail })

	if (unheld.opaque !== null) return refused(unheld.opaque)

	for (const [sheet, reason] of unheld.pinned) {
		const move = shifter.moves.get(sheet)

		// What is kept as written names its cells by the sheet's name too.
		if (move !== null && move !== undefined && (!move.rows.identity || !move.cols.identity || move.name !== sheet))
			return refused(reason)
	}

	for (const item of unheld.items) {
		// Its sheet deleted, or its cell: it goes with it.
		if (deletedWithSheet(item, tables, shifter)) continue

		if (item.row >= 0) {
			const move = shifter.moves.get(item.sheet)

			if (move === null || move === undefined || move.rows.nextKept(item.row) < 0) continue
			if (move.rows.previousKept(item.row + item.rows - 1) < item.row) continue
			if (move.cols.nextKept(item.col) < 0 || move.cols.previousKept(item.col + item.cols - 1) < item.col) continue
		}

		if (movedText(item, shifter) === null) return refused("keptReferences")
	}

	return null
}

// A character a paragraph cannot hold (escapeText would put another in its place), and a carriage return where
// paragraphText refuses one: starting a word, in a formula's result (storeValue makes any other a line end).
const UNWRITABLE_TEXT = /[^\t\n\r -\ud7ff\ue000-\ufffd\u{10000}-\u{10ffff}]|(?:^|[\t\n ])\r/u

// An error constant is written as a formula of that error alone, which only STRICT_ERRORS have.
const ERROR_VALUE = unsupported("errorValue")

// What of a format no style can say, null for one that can be written.
function styleRefusal(document: XlsxDocument, source: OdsSource, xf: number, state: Known): string | null {
	let style = state.styles.get(xf)

	if (style === undefined) {
		style = null

		if (state.writer.written >= STYLE_WRITER_BOUND) state.writer = new OdsStyleWriter(source.styles, document.styles)

		try {
			state.writer.cell(xf)
		} catch (error) {
			if (!(error instanceof StyleRefused)) throw error

			style = error.property
		}

		state.styles.set(xf, style)
	}

	return style
}

function cellRefusal(document: XlsxDocument, source: OdsSource, store: SheetStore, slot: number, state: Known): SheetRefusal | null {
	let cell

	try {
		cell = storeValue(store, document.workbook.sharedStrings, slot, store.style(slot), undefined)
	} catch (error) {
		if (error instanceof CellRefused) return unsupported(error.detail)

		throw error
	}

	if (cell.formula !== null) {
		let writable = state.formulas.get(cell.formula)

		if (writable === undefined) {
			writable = "text" in openFormula(cell.formula)

			if (state.formulas.size >= FORMULA_CACHE_BOUND) state.formulas.clear()

			state.formulas.set(cell.formula, writable)
		}

		if (!writable) return { reason: "formula", detail: "openFormula" }
	}

	const style = styleRefusal(document, source, cell.xf, state)

	if (style !== null) return unsupported(style)

	if (UNWRITABLE_TEXT.test(cell.text)) return { reason: "encoding", detail: "a control character" }

	// Last: the caller lets it pass where the cell keeps the source's formula.
	return cell.value === Value.ERROR && (cell.formula === null || cell.formula === "") && !STRICT_ERRORS.has(cell.text)
		? ERROR_VALUE
		: null
}
