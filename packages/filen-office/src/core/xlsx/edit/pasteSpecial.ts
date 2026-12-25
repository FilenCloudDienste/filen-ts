import {
	SHEET_MAX_COLS,
	SHEET_MAX_EDIT_CELLS,
	SHEET_MAX_ROWS,
	type SheetId,
	type SheetPasteSpecial,
	type SheetRange
} from "../../sheet/protocol"
import type { SheetChangeSink, SheetHandled } from "../../sheet/registry"
import { combinedEntry, transposedFormula, type PasteOperand } from "../../sheet/clipboard/special"
import { clipRowAt, clipRows, parseTsv, pasteRepeats } from "../../sheet/clipboard/tsv"
import { delocalizeFormula } from "../../sheet/input/locale"
import { cellKey } from "../../sheet/model/model"
import { formulaTranslator, referenceText, rewriteFormula, sameSheet } from "../../sheet/refs/formulaRefs"
import type { CellPosition } from "../../sheet/refs/cellRef"
import { rowHidden, visibleRanges } from "../../sheet/visibleRows"
import type { Slicing } from "../../slicing"
import type { SheetStore } from "../model/store"
import { CellKind } from "../model/types"
import { entryYear, readEntry, setCells } from "./cells"
import {
	arrayRange,
	axisFormats,
	axisGiven,
	clipStyle,
	formattedFirst,
	NO_ARRAYS,
	NO_ROWS,
	ownClip,
	pastedArrays,
	repeatSkips,
	sourceRowOf,
	writtenPart,
	type XlsxClip
} from "./clipboard"
import type { XlsxDocument } from "./document"
import { formatPlan, type FormatPlanEntry } from "./format"
import { wholeAxis, type PositionedPatch, type WholeAxis } from "./formatAxes"
import { copyColumnWidths } from "./resize"
import { annotatedCells, pasteAnnotations, type AnnotationPaste } from "../comments/paste"
import { RefRefused } from "../refs/catalogue"
import { intersects } from "../refs/moveRefs"
import { overlapRange } from "../refs/sqref"
import { refState } from "../refs/state"
import {
	anchorOf,
	elementPrefix,
	MAX_RANGES,
	moved as movedFormula,
	pasteValidations,
	sheetValidations,
	validationCopyMarkup,
	type SheetValidationCopy
} from "./dv"

// clipboard.paste with `special` (Paste Special): the session's own copy when `clip` names it and the text is still
// its text, else the text read as tab-separated values (which carries entries alone). What is pasted, the arithmetic,
// blanks and transposing as SheetPasteSpecial says; repeated over the paste area `area` as pasteRepeats says. A cut
// pastes as a copy: nothing moves.

// A copied cell as Paste Special reads it. Formulas in the file's syntax, without "="; `canonical`: the input is in
// the file's syntax rather than typed in the session's locale.
type Source =
	| { readonly kind: "blank" }
	| { readonly kind: "formula"; readonly text: string }
	| { readonly kind: "number"; readonly value: number }
	| { readonly kind: "other"; readonly input: string; readonly canonical: boolean }

const BLANK: Source = { kind: "blank" }

// How far the copied cells moved since the copy.
interface Moved {
	readonly rows: number
	readonly cols: number
}

const UNMOVED: Moved = { rows: 0, cols: 0 }

// What the cell at clip row `row`, column `col` pastes as: its values (a values paste) or its entry.
function sourceOf(
	document: XlsxDocument,
	held: XlsxClip | null,
	fields: readonly (readonly string[])[],
	values: boolean,
	row: number,
	col: number
): Source {
	const field = fields[row]?.[col] ?? ""

	if (held === null) return field === "" ? BLANK : { kind: "other", input: field, canonical: false }

	const offset = cellKey(row, col)
	const input = held.grid.inputs.get(offset)
	const formula = input !== undefined && input.startsWith("=") && input.length > 1

	if (!values && formula) return { kind: "formula", text: delocalizeFormula(input.slice(1), document.settings.locale) }

	const value = held.values.get(offset)

	if (typeof value === "number") return { kind: "number", value }
	if (typeof value === "string") return { kind: "other", input: `'${value}`, canonical: true }
	if (typeof value === "boolean") return { kind: "other", input: value ? "TRUE" : "FALSE", canonical: true }

	// A values paste of a formula without a value (an error) takes what it shows.
	const entry = input === undefined || formula ? field : input

	return entry === "" ? BLANK : { kind: "other", input: entry, canonical: false }
}

// The cell a pasted cell holds now, as an operand; null for one an operation leaves as it is (text, a boolean, an
// error).
function heldOperand(document: XlsxDocument, sheet: SheetId, row: number, col: number): PasteOperand | null {
	const model = document.model(sheet)
	const state = document.state(sheet, row, col)

	if (model === null) return null
	if (state.formula >= 0) return { formula: document.shownFormulaText(model, state.formula, row, col) }
	if (!state.present || state.kind === CellKind.EMPTY) return { value: 0 }

	return state.kind === CellKind.NUMBER ? { value: state.value } : null
}

// The clip row copied from sheet row `row` (a filtered copy holds its visible rows only); -1 when the copy left it out.
export function clipRowOf(held: XlsxClip, row: number): number {
	return clipRowAt(held.grid, row)
}

// A whole-axis paste area cut to the sheet's used rows (columns), in whole blocks, at least one.
function usedArea(store: SheetStore, area: SheetRange, whole: WholeAxis, blockRows: number, blockCols: number): SheetRange {
	const fit = (start: number, end: number, used: number, block: number): number =>
		Math.min(end, start + Math.ceil(Math.max(used - start, block) / block) * block - 1)

	return {
		...area,
		endRow: whole === "rows" ? area.endRow : fit(area.startRow, area.endRow, store.rowExtent, blockRows),
		endCol: whole === "cols" ? area.endCol : fit(area.startCol, area.endCol, store.colExtent, blockCols)
	}
}

export async function pasteSpecial(
	document: XlsxDocument,
	sheet: SheetId,
	at: { readonly row: number; readonly col: number },
	text: string,
	clipId: number | undefined,
	special: SheetPasteSpecial,
	changes: SheetChangeSink,
	slicing?: Slicing,
	area?: SheetRange
): Promise<SheetHandled> {
	const target = document.workbook.sheet(sheet)

	if (target === undefined) return { refused: { reason: "tooLarge" } }

	const held = ownClip(document, clipId, text)
	const { paste, transpose, skipBlanks } = special

	// What only the session's own copy holds: other text, or a copy the clipboard no longer holds, has none of it.
	if (held === null && paste !== "all" && paste !== "formulas" && paste !== "values")
		return { refused: { reason: "unsupported", detail: "pasteSpecialCopy" } }

	// What is read where the copied cells are now, not from the copy: refused once an edit cut through them.
	const live =
		paste === "link" || paste === "comments" || paste === "validation" || paste === "columnWidths"
			? document.copyMoved(paste === "columnWidths")
			: UNMOVED

	if (live === null) return { refused: { reason: "unsupported", detail: "pasteSpecialCopy" } }

	const fields = parseTsv(text)
	const sourceRows = held === null ? fields.length : clipRows(held.grid)
	const sourceCols =
		held === null ? fields.reduce((most, row) => Math.max(most, row.length), 0) : held.grid.range.endCol - held.grid.range.startCol + 1

	if (sourceRows === 0 || sourceCols === 0) return null

	if (paste === "columnWidths" && held !== null) return pasteWidths(document, sheet, at, held, live.cols, sourceCols, changes, area)

	const model = await document.ready(sheet)
	const blockRows = transpose ? sourceCols : sourceRows
	const blockCols = transpose ? sourceRows : sourceCols
	// The clip cell a pasted cell comes from.
	const clipCell = (row: number, col: number): CellPosition => {
		const blockRow = (row - at.row) % blockRows
		const blockCol = (col - at.col) % blockCols

		return transpose ? { row: blockCol, col: blockRow } : { row: blockRow, col: blockCol }
	}
	const values = paste === "values"
	// Combined with what is there, or transposed (its formula would fill the cells it does now), an array is its values:
	// each cell takes its own.
	const spread =
		held === null || (special.operation === "none" && !transpose)
			? null
			: new Set(held.arrays.filter(array => array.results.length > 0).map(array => array.offset))
	const sources = new Map<number, Source>()
	const source = (cell: CellPosition): Source => {
		const offset = cellKey(cell.row, cell.col)
		let found = sources.get(offset)

		if (found === undefined) {
			found = sourceOf(document, held, fields, values || spread?.has(offset) === true, cell.row, cell.col)
			sources.set(offset, found)
		}

		return found
	}
	// Formats, comments and validation over whole columns or rows: what is pasted there is not limited by the cells
	// a paste may write.
	const whole = (paste === "formats" || paste === "comments" || paste === "validation") && area !== undefined ? wholeAxis(area) : null
	let pasteArea = area

	if (whole !== null && area !== undefined && held !== null) {
		const repeats = pasteRepeats(blockRows, blockCols, at, area, model.merges)
		// Formats of a block one cell deep along the whole axis go on the columns' or rows' own formats, as Format
		// Painter on a column or row header does; a deeper block, or a protected sheet (whose locked cells are looked
		// at one by one), takes the used area only.
		const axes =
			paste === "formats" &&
			(whole === "rows" || blockRows === 1) &&
			(whole === "cols" || blockCols === 1) &&
			model.protection === null &&
			blockRows * repeats.down === area.endRow - area.startRow + 1 &&
			blockCols * repeats.across === area.endCol - area.startCol + 1

		if (axes) {
			const patch: PositionedPatch = (xf, row, col) => {
				const cell = clipCell(row, col)

				return skipBlanks && source(cell).kind === "blank" ? xf : clipStyle(held, cellKey(cell.row, cell.col))
			}
			// One row repeated down a filtered area lands on its visible rows only, as a paste does.
			const hidden = repeats.down > 1 ? repeatSkips(document, model, () => blockRows) : NO_ROWS
			const entries: FormatPlanEntry[] = []

			// A patch may differ only at a range's edges: a block wider than one cell gives each of its columns a range of
			// its own, a taller one names its rows.
			if (whole === "cols" && blockCols > 1) {
				for (let col = area.startCol; col <= area.endCol; col++)
					for (const range of visibleRanges([{ ...area, startCol: col, endCol: col }], hidden)) entries.push({ range, patch })
			} else if (whole === "rows" && blockRows > 1) {
				const rows = Array.from({ length: area.endRow - area.startRow + 1 }, (_, i) => area.startRow + i)

				entries.push({ range: area, patch, lines: { rows } })
			} else for (const range of visibleRanges([area], hidden)) entries.push({ range, patch })

			if (entries.length === 0) return null

			const handled = await formatPlan(document, sheet, entries, changes, slicing, true)

			if (handled !== null && !("refused" in handled)) changes.select(sheet, { activeRow: at.row, activeCol: at.col, ranges: [area] })

			return handled
		}

		pasteArea = usedArea(model.store as SheetStore, area, whole, blockRows, blockCols)
	}

	const { down, across } = pasteRepeats(blockRows, blockCols, at, pasteArea, pasteArea === undefined ? undefined : model.merges)
	const height = blockRows * down
	const width = blockCols * across
	const store = model.store as SheetStore
	const block = { rows: blockRows, cols: blockCols }

	if (at.row + height > SHEET_MAX_ROWS || at.col + width > SHEET_MAX_COLS) return { refused: { reason: "tooLarge" } }

	// Whole columns or rows are pasted as far as anything is in them; their notes and validations may lie further.
	let written = held === null || transpose ? block : writtenPart(held, store, at)
	const range = { startRow: at.row, startCol: at.col, endRow: at.row + height - 1, endCol: at.col + width - 1 }
	// One row repeated down a filtered area lands on its visible rows only, as a paste does.
	const skipped = down > 1 ? repeatSkips(document, model, () => blockRows) : NO_ROWS
	let partial = written.rows < blockRows || written.cols < blockCols

	if (partial && held !== null && paste === "comments") {
		for (const cell of await annotatedCells(document, held.sheet)) {
			const row = clipRowOf(held, cell.row - live.rows)
			const col = cell.col - live.cols - held.grid.range.startCol

			if (row >= 0 && col >= 0 && col < blockCols)
				written = { rows: Math.max(written.rows, row + 1), cols: Math.max(written.cols, col + 1) }
		}
	} else if (partial && held !== null && !skipBlanks && paste === "validation") {
		if (skipped.length === 0 && held.grid.sourceRows === undefined) {
			const handled = await pasteValidationCopies(document, sheet, held, live, [], clipCell, null, changes, { range, ...block })

			if (handled !== null && !("refused" in handled))
				changes.select(sheet, { activeRow: at.row, activeCol: at.col, ranges: [range] })

			return handled
		}

		written = block
	} else if (partial && paste === "formats" && model.protection !== null) {
		written = block
		partial = false
	}

	if (written.rows * down * written.cols * across > SHEET_MAX_EDIT_CELLS) return { refused: { reason: "tooLarge" } }

	const pasted: CellPosition[] = []

	for (let i = 0; i < written.rows * down; i++) {
		const row = at.row + Math.floor(i / written.rows) * blockRows + (i % written.rows)

		if (skipped.length > 0 && rowHidden(skipped, row)) continue

		for (let k = 0; k < written.cols * across; k++) {
			const col = at.col + Math.floor(k / written.cols) * blockCols + (k % written.cols)

			if (skipBlanks && source(clipCell(row, col)).kind === "blank") continue

			pasted.push({ row, col })
		}
	}

	// Whole rows or columns bring their own formats, on a protected sheet those of the cells written alone.
	const axes =
		held !== null &&
		partial &&
		!skipBlanks &&
		model.protection === null &&
		(paste === "formats" || (paste === "all" && special.operation === "none"))
			? axisFormats(held, range, clipCell, skipped)
			: []

	if (pasted.length === 0 && axes.length === 0) return null

	// A note is no cell content: a locked cell takes one as it takes a note added to it, where the sheet's protection
	// allows editing objects, as every note and thread command needs.
	if (paste === "comments" && held !== null) {
		const refusal = document.protects(sheet, "objects")

		if (refusal !== null) return { refused: refusal }

		const cells = pasted.map(({ row, col }): AnnotationPaste => {
			const cell = clipCell(row, col)

			return { row, col, fromRow: sourceRowOf(held, cell.row) + live.rows, fromCol: held.grid.range.startCol + live.cols + cell.col }
		})
		const handled = await pasteAnnotations(document, sheet, held.sheet, cells, changes)

		if (handled !== null && !("refused" in handled)) changes.select(sheet, { activeRow: at.row, activeCol: at.col, ranges: [range] })

		return handled
	}

	for (const cell of pasted) if (document.locked(sheet, cell.row, cell.col)) return { refused: { reason: "protectedSheet" } }

	if (paste === "formats") {
		if (held === null) return null

		// Formatting a protected sheet's unlocked cells needs its Format cells permission, as Format Cells does.
		const refusal = document.protects(sheet, "formatCells")

		if (refusal !== null) return { refused: refusal }

		const patch: PositionedPatch = (xf, row, col) => {
			const cell = clipCell(row, col)

			return skipBlanks && source(cell).kind === "blank" ? xf : clipStyle(held, cellKey(cell.row, cell.col))
		}
		// The patch differs from cell to cell: a range over whole rows would take it for its axes, so it goes in two.
		const entries = (cells: readonly CellPosition[]): FormatPlanEntry[] =>
			cellRanges(cells)
				.flatMap(cut =>
					cut.startCol === 0 && cut.endCol === SHEET_MAX_COLS - 1
						? [
								{ ...cut, endCol: cut.endCol - 1 },
								{ ...cut, startCol: cut.endCol }
							]
						: [cut]
				)
				.map(cut => ({ range: cut, patch }))
		let handled: SheetHandled = null

		if (axes.length > 0) {
			// The rows' or columns' formats, then those of the cells that showed another.
			const others = pasted.filter(({ row, col }) => {
				const cell = clipCell(row, col)

				return clipStyle(held, cellKey(cell.row, cell.col)) !== axisGiven(held, cell)
			})

			handled = await formatPlan(document, sheet, [...axes, ...entries(others)], changes, slicing, true)
		}

		// Where the formats past the cells would write more cells than an edit may, the cells take theirs alone.
		if (axes.length === 0 || (pasted.length > 0 && handled !== null && "refused" in handled && handled.refused.reason === "tooLarge"))
			handled = await formatPlan(document, sheet, entries(pasted), changes, slicing, true)

		if (handled !== null && !("refused" in handled)) changes.select(sheet, { activeRow: at.row, activeCol: at.col, ranges: [range] })

		return handled
	}

	const copied = held === null ? "" : (document.workbook.sheet(held.sheet)?.name ?? held.grid.sheet)
	// Where a copied cell lands, for the tile the pasted cell is in (transposed references follow their cells there).
	const landingFor = (row: number, col: number) => {
		const tileRow = at.row + Math.floor((row - at.row) / blockRows) * blockRows
		const tileCol = at.col + Math.floor((col - at.col) / blockCols) * blockCols

		return (sourceRow: number, sourceCol: number): CellPosition | null => {
			if (held === null) return null

			const clipRow = clipRowOf(held, sourceRow - live.rows)
			const clipCol = sourceCol - live.cols - held.grid.range.startCol

			return clipRow < 0 || clipCol < 0 || clipCol >= sourceCols ? null : { row: tileRow + clipCol, col: tileCol + clipRow }
		}
	}
	const translators = new Map<number, (rows: number, cols: number) => string>()
	// A copied formula where the cell at `row`, `col` takes it.
	const moved = (formula: string, cell: CellPosition, row: number, col: number): string => {
		if (held === null) return formula

		const rows = row - (sourceRowOf(held, cell.row) + live.rows)
		const cols = col - (held.grid.range.startCol + live.cols + cell.col)

		if (transpose) return transposedFormula(formula, copied, landingFor(row, col), rows, cols)

		const offset = cellKey(cell.row, cell.col)
		let translate = translators.get(offset)

		if (translate === undefined) {
			translate = formulaTranslator(formula)
			translators.set(offset, translate)
		}

		return translate(rows, cols)
	}
	if (paste === "validation" && held !== null) {
		const handled = await pasteValidationCopies(document, sheet, held, live, pasted, clipCell, transpose ? moved : null, changes)

		if (handled !== null && !("refused" in handled)) changes.select(sheet, { activeRow: at.row, activeCol: at.col, ranges: [range] })

		return handled
	}

	// A link names the copied sheet when it is pasted on another; one copied cell is linked absolutely, as Excel links it.
	const linkSheet = held !== null && held.sheet !== sheet && !sameSheet(copied, target.name) ? copied : null
	const single = sourceRows === 1 && sourceCols === 1
	const operation = special.operation === "none" ? null : special.operation
	const rows: number[] = []
	const cols: number[] = []
	const inputs: string[] = []
	const canonical: number[] = []
	const cellStyles: number[] = []
	const origins: number[] = []
	const styled = paste === "all" && held !== null
	const carried = styled && operation === null && held.sources.size > 0
	const literal: number[] = []
	const arrays = new Map<number, SheetRange>()
	const { filled, blocks } =
		held === null || values || transpose || paste === "link" || operation !== null
			? NO_ARRAYS
			: await pastedArrays(document, held, changes)
	const year = entryYear(document)

	for (const { row, col } of pasted) {
		const cell = clipCell(row, col)
		const offset = cellKey(cell.row, cell.col)
		let input: string
		let exact = true
		let combined = false

		if (paste === "link" && held !== null) {
			const sourceRow = sourceRowOf(held, cell.row) + live.rows
			const sourceCol = held.grid.range.startCol + live.cols + cell.col

			input = `=${referenceText(
				{
					kind: "cell",
					range: false,
					startRow: sourceRow,
					startCol: sourceCol,
					endRow: sourceRow,
					endCol: sourceCol,
					startRowAbs: single,
					startColAbs: single,
					endRowAbs: single,
					endColAbs: single
				},
				linkSheet
			)}`
		} else {
			const from = source(cell)
			const operand: PasteOperand | null =
				operation === null
					? null
					: from.kind === "formula"
						? { formula: moved(from.text, cell, row, col) }
						: from.kind === "number"
							? { value: from.value }
							: from.kind === "blank"
								? { value: 0 }
								: otherOperand(document, from, year)

			if (operation !== null && operand !== null) {
				// Adding or subtracting a blank changes nothing.
				if (from.kind === "blank" && (operation === "add" || operation === "subtract")) continue

				const heldNow = heldOperand(document, sheet, row, col)

				if (heldNow === null) continue

				input = combinedEntry(heldNow, operand, operation)
				combined = true
			} else if (filled.has(offset)) input = ""
			else if (from.kind === "formula") input = `=${moved(from.text, cell, row, col)}`
			else if (from.kind === "number") input = String(from.value)
			else if (from.kind === "blank") input = ""
			else {
				input = from.input
				exact = from.canonical
			}
		}

		const array = blocks.get(offset)

		if (array !== undefined) arrays.set(inputs.length, arrayRange(row, col, array))

		rows.push(row)
		cols.push(col)
		inputs.push(input)
		canonical.push(exact ? 1 : 0)
		// Pasted with its format; without one, the cell it lands on says how it is read.
		literal.push(styled && (combined || held.literal.has(offset)) ? 1 : 0)

		if (styled) cellStyles.push(clipStyle(held, offset))

		if (carried) {
			const markup = filled.has(offset) ? undefined : held.sources.get(offset)

			origins.push(markup === undefined ? -1 : store.carry(markup))
		}
	}

	if (inputs.length === 0 && axes.length === 0) return null

	const handled = await formattedFirst(document, sheet, axes, changes, slicing, () =>
		setCells(
			document,
			sheet,
			{
				rows,
				cols,
				inputs,
				canonical,
				literal,
				...(arrays.size > 0 && { arrays }),
				...(styled && { styles: cellStyles }),
				...(carried && { origins })
			},
			changes,
			undefined,
			slicing
		)
	)

	if (handled !== null && !("refused" in handled)) changes.select(sheet, { activeRow: at.row, activeCol: at.col, ranges: [range] })

	return handled
}

// The rectangles covering `cells` (in row, then column order): runs of each row, a run going on down while the rows
// below repeat it.
function cellRanges(cells: readonly CellPosition[]): SheetRange[] {
	const out: SheetRange[] = []
	let open = new Map<number, { startRow: number; startCol: number; endRow: number; endCol: number }>()
	let i = 0

	while (i < cells.length) {
		const row = cells[i]?.row ?? 0
		const next = new Map<number, { startRow: number; startCol: number; endRow: number; endCol: number }>()

		while (i < cells.length && cells[i]?.row === row) {
			const start = cells[i]?.col ?? 0
			let end = start

			i++

			while (i < cells.length && cells[i]?.row === row && cells[i]?.col === end + 1) {
				end++
				i++
			}

			const key = start * SHEET_MAX_COLS + end
			const above = open.get(key)

			if (above !== undefined && above.endRow === row - 1) {
				above.endRow = row
				open.delete(key)
				next.set(key, above)
			} else {
				next.set(key, { startRow: row, startCol: start, endRow: row, endCol: end })
			}
		}

		for (const left of open.values()) out.push(left)

		open = next
	}

	for (const left of open.values()) out.push(left)

	return out
}

// What tells apart formulas written for `at` from the same ones written for another cell: their references, relative
// parts as offsets from `at`.
function relativeKey(formulas: readonly string[], at: CellPosition): string {
	const parts: string[] = []

	for (const formula of formulas) {
		parts.push("|")
		rewriteFormula(formula, ref => {
			const area = ref.area

			if (area !== null) {
				parts.push(
					`${area.kind}:${String(area.startRowAbs ? area.startRow : area.startRow - at.row)}${area.startRowAbs ? "$" : ""},` +
						`${String(area.startColAbs ? area.startCol : area.startCol - at.col)}${area.startColAbs ? "$" : ""},` +
						`${String(area.endRowAbs ? area.endRow : area.endRow - at.row)}${area.endRowAbs ? "$" : ""},` +
						`${String(area.endColAbs ? area.endCol : area.endCol - at.col)}${area.endColAbs ? "$" : ""}`
				)
			}

			return undefined
		})
	}

	return parts.join(";")
}

// Validation: each pasted cell takes the validation of the cell it is pasted from (none when that has none), a
// validation's formulas following its cells as a copied formula does: moved by the cells' displacement, or
// transposed with them (`transposed`, which writes a copied formula for the cell at `row`, `col`). Pasted cells
// taking one validation alike are one validation. Whole rows or columns take the validations by their ranges (`blocks`),
// `pasted` left empty.
async function pasteValidationCopies(
	document: XlsxDocument,
	sheet: SheetId,
	held: XlsxClip,
	live: Moved,
	pasted: readonly CellPosition[],
	clipCell: (row: number, col: number) => CellPosition,
	transposed: ((formula: string, cell: CellPosition, row: number, col: number) => string) | null,
	changes: SheetChangeSink,
	blocks?: ValidationBlocks
): Promise<SheetHandled> {
	const from = await document.ready(held.sheet)
	let rules: SheetValidationCopy[]

	try {
		const state = refState(document.workbook)

		rules = sheetValidations(state.sectionMarkup(from, "dataValidations").join(""), state.sectionMarkup(from, "extLst").join(""))
	} catch (error) {
		if (error instanceof RefRefused) return { refused: error.refusal }

		throw error
	}

	// Only the rules over the copied cells.
	const { range } = held.grid
	const copied = {
		startRow: range.startRow + live.rows,
		startCol: range.startCol + live.cols,
		endRow: range.endRow + live.rows,
		endCol: range.endCol + live.cols
	}
	const over = rules.filter(rule =>
		rule.ranges.some(
			r => r.startRow <= copied.endRow && r.endRow >= copied.startRow && r.startCol <= copied.endCol && r.endCol >= copied.startCol
		)
	)
	const groups = new Map<
		string,
		{ readonly rule: SheetValidationCopy; readonly cells: CellPosition[]; readonly formulas: readonly string[] }
	>()

	for (const { row, col } of pasted) {
		const cell = clipCell(row, col)
		const sourceRow = sourceRowOf(held, cell.row) + live.rows
		const sourceCol = copied.startCol + cell.col
		const index = over.findIndex(rule =>
			rule.ranges.some(r => sourceRow >= r.startRow && sourceRow <= r.endRow && sourceCol >= r.startCol && sourceCol <= r.endCol)
		)
		const rule = over[index]

		if (rule === undefined) continue

		let key = String(index)
		let formulas: readonly string[] = []

		if (transposed !== null && rule.formulas.length > 0) {
			const anchor = anchorOf(rule.ranges)
			const source = { row: sourceRow, col: sourceCol }

			formulas = rule.formulas.map(formula => transposed(movedFormula(formula.text, anchor, source), cell, row, col))
			key += `|${relativeKey(formulas, { row, col })}`
		}

		let group = groups.get(key)

		if (group === undefined) {
			group = { rule, cells: [], formulas }
			groups.set(key, group)
		}

		group.cells.push({ row, col })
	}

	const main: string[] = []
	const ext: string[] = []
	const prefix = await elementPrefix(document.workbook, await document.ready(sheet))

	const written =
		blocks === undefined
			? [...groups.values()].map(group => ({ ...group, ranges: cellRanges(group.cells) }))
			: over.map(rule => ({ rule, cells: [], formulas: [], ranges: repeatedRanges(rule.ranges, copied, blocks) }))

	for (const { rule, cells: taking, formulas, ranges } of written) {
		if (ranges.length > MAX_RANGES) return { refused: { reason: "tooLarge" } }

		const anchor = anchorOf(ranges)
		const first = taking[0] ?? anchor
		// Formulas are written for the top-left cell around their ranges.
		const texts =
			transposed === null
				? rule.formulas.map(formula => movedFormula(formula.text, anchorOf(rule.ranges), anchor))
				: formulas.map(formula => movedFormula(formula, first, anchor))

		const markup = validationCopyMarkup(rule, ranges, texts, prefix)

		if (rule.ext) ext.push(markup)
		else main.push(markup)
	}

	return pasteValidations(document, sheet, blocks === undefined ? cellRanges(pasted) : [blocks.range], main, ext, changes)
}

interface ValidationBlocks {
	readonly range: SheetRange
	readonly rows: number
	readonly cols: number
}

// Where the parts of `ranges` inside `copied` land in each block; one over all of a block's rows (columns) is one range
// down (across) them.
function repeatedRanges(ranges: readonly SheetRange[], copied: SheetRange, blocks: ValidationBlocks): SheetRange[] {
	const { range, rows, cols } = blocks
	const spans = (start: number, end: number, size: number, from: number, to: number): { start: number; end: number }[] => {
		if (start === 0 && end === size - 1) return [{ start: from, end: to }]

		const out: { start: number; end: number }[] = []

		for (let at = from; at <= to; at += size) out.push({ start: at + start, end: at + end })

		return out
	}

	return ranges
		.filter(part => intersects(part, copied))
		.flatMap(part => {
			const inside = overlapRange(part, copied)
			const across = spans(inside.startCol - copied.startCol, inside.endCol - copied.startCol, cols, range.startCol, range.endCol)

			return spans(inside.startRow - copied.startRow, inside.endRow - copied.startRow, rows, range.startRow, range.endRow).flatMap(
				row => across.map(col => ({ startRow: row.start, startCol: col.start, endRow: row.end, endCol: col.end }))
			)
		})
}

// Text pasted with an operation: a number it reads as (in the session's locale) is an operand; other text replaces
// the cell.
function otherOperand(
	document: XlsxDocument,
	from: { readonly input: string; readonly canonical: boolean },
	year: number
): PasteOperand | null {
	const read = readEntry(from.input, false, document.dateBase, from.canonical ? undefined : document.settings.locale, year)

	return read.type === "number" ? { value: read.value } : null
}

// Column widths: each pasted column takes its copied column's width, repeated across a paste area whose width is a
// whole multiple of the copy's.
function pasteWidths(
	document: XlsxDocument,
	sheet: SheetId,
	at: { readonly row: number; readonly col: number },
	held: XlsxClip,
	movedCols: number,
	sourceCols: number,
	changes: SheetChangeSink,
	area: SheetRange | undefined
): Promise<SheetHandled> {
	const refusal = document.protects(sheet, "formatColumns")

	if (refusal !== null) return Promise.resolve({ refused: refusal })

	const from = document.model(held.sheet)

	if (from === null) return Promise.resolve(null)

	const areaCols = area === undefined || area.startCol !== at.col ? 0 : area.endCol - area.startCol + 1
	const across = areaCols > sourceCols && areaCols % sourceCols === 0 ? areaCols / sourceCols : 1
	const count = Math.min(sourceCols * across, SHEET_MAX_COLS - at.col)
	const sources = new Uint32Array(count)
	const targets = new Uint32Array(count)

	for (let i = 0; i < count; i++) {
		sources[i] = held.grid.range.startCol + movedCols + (i % sourceCols)
		targets[i] = at.col + i
	}

	return copyColumnWidths(document, sheet, from.cols, sources, targets, changes)
}
