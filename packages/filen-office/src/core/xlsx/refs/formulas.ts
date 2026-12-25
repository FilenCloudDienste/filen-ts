import {
	holdsRelativeReference,
	pointsInto,
	heldEnd,
	heldOffsets,
	relativeAxis,
	relativeEnds,
	renameNameInFormula,
	renameSheetInFormula,
	rewriteFormula,
	ruleFormulaAt,
	sameSheet,
	shiftFormula,
	shiftHeldEnd,
	type RefArea
} from "../../sheet/refs/formulaRefs"
import { distance, movedSpan, movesArea, spanWithin } from "./areas"
import { axisLimit, shiftCell, type AxisShift } from "./axis"
import { bandRule, type BandRule } from "./bandRules"
import { isWordChar } from "../../sheet/refs/scan"
import { moveReference, type CellMove } from "./moveRefs"
import { quickShift } from "./quick"
import { rewriteStructured, type TableEdit } from "./structured"

// Formula text moved for one structure edit, as Excel moves it (ECMA-376 Part 1 §18.17; support.microsoft.com
// "Create a 3-D reference to the same cell range on multiple worksheets" for 3-D spans):
// - rows or columns of a sheet: references into it move; one whose area was deleted becomes #REF!. 3-D spans and
//   references into other workbooks stay as written. Cells shifted in a band move a reference that lies across the
//   band alone (LibreOffice's rule; whole rows and whole columns stay), and leave any other as written.
// - a sheet deleted: references to it become #REF! (Sheet2!A1 -> #REF!A1); a 3-D span losing an end narrows to
//   the next sheet inside, and one losing every sheet becomes #REF!.
// - a sheet renamed: references name it anew (quoted when the name needs it).
// - a sheet moved: a 3-D span whose ends swapped order is written in sheet order.
// - a defined name renamed: references to it name it anew, where they resolve to it (a local name hides a workbook
//   name of the same name on its sheet).
// - a defined name's relative references (shiftName) read from each formula's cell: rows or columns inserted,
//   deleted or shifted leave their relative coordinates as written (the cell they read moves with the formula)
//   while absolute ones move; cells moved leave any reference with a relative coordinate as written.
// - a formula written for an anchor cell (shiftAnchored): a relative reference read round the sheet's edge keeps its
//   distance from the anchor.
// Structured references (Table1[Col]) name tables and columns, not cells: they become #REF! only when their
// table or a column they name is deleted.

export type FormulaOp =
	| { readonly kind: "axis"; readonly target: string; readonly shift: AxisShift }
	| { readonly kind: "deleteSheet"; readonly target: string; readonly order: readonly string[] }
	| { readonly kind: "renameSheet"; readonly target: string; readonly name: string }
	| { readonly kind: "moveSheet"; readonly order: readonly string[] }
	// Cells cut and pasted: `target` is the cut range's sheet.
	| { readonly kind: "moveCells"; readonly target: string; readonly move: CellMove }
	// `target`: the name's present name; `scope`: the sheet a local name belongs to; `hiding`: for a workbook name,
	// the sheets holding a local name of the same name.
	| {
			readonly kind: "renameName"
			readonly target: string
			readonly name: string
			readonly scope: string | null
			readonly hiding: readonly string[]
	  }

interface Cell {
	readonly row: number
	readonly col: number
}

// No sheet name holds U+0000 (XML 1.0 cannot carry it), so a reference given it as its sheet is one whose sheet
// was deleted; the rendered `'\0'!` becomes `#REF!`.
const DELETED = "\u0000"
const DELETED_PREFIX = `'${DELETED}'!`
// A sheet name no reference matches: the own sheet of a formula with none.
const NO_SHEET = "\u0000"

function includesName(upper: string, name: string): boolean {
	const target = name.toUpperCase()

	return upper.includes(target) || (target.includes("'") && upper.includes(target.replaceAll("'", "''")))
}

// Characters of a sheet name written without quotes (anything else is quoted): letters, digits, "_", "." and
// characters past ASCII; ":" joins the ends of a 3-D span.
const UNQUOTED = /[\p{L}\p{N}_.:\u0080-\uffff]/u

// The sheet prefix of each reference in text, before each "!": a sheet, or the two ends of a 3-D span. Prefixes of
// other workbooks ([1]Sheet!) are left out: no edit here moves them.
function sheetPrefixes(text: string): { sheet: string; last: string | null }[] {
	const out: { sheet: string; last: string | null }[] = []

	for (let bang = text.indexOf("!"); bang > 0; bang = text.indexOf("!", bang + 1)) {
		let start = bang - 1
		let prefix: string

		if (text[start] === "'") {
			// Back to the opening quote, past doubled ones.
			for (start--; start >= 0; start--) {
				if (text[start] !== "'") continue
				if (start > 0 && text[start - 1] === "'") start--
				else break
			}

			if (start < 0) continue

			prefix = text.slice(start + 1, bang - 1).replaceAll("''", "'")
		} else {
			while (start >= 0 && UNQUOTED.test(text[start] ?? "")) start--

			prefix = text.slice(start + 1, bang)
		}

		if (prefix === "" || prefix.startsWith("[")) continue

		const colon = prefix.indexOf(":")

		out.push(colon < 0 ? { sheet: prefix, last: null } : { sheet: prefix.slice(0, colon), last: prefix.slice(colon + 1) })
	}

	return out
}

const ENTITY = /&(?:#x([0-9a-fA-F]+)|#([0-9]+)|(amp|lt|gt|quot|apos));/g
const NAMED: Readonly<Record<string, string>> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" }

// Markup with its entities and character references read: a prefilter's view of the text a parser gives.
function unescaped(markup: string): string {
	if (!markup.includes("&")) return markup

	return markup.replace(ENTITY, (whole, hex: string | undefined, decimal: string | undefined, named: string | undefined) => {
		if (named !== undefined) return NAMED[named] ?? whole

		const code = hex !== undefined ? parseInt(hex, 16) : Number(decimal)

		return code <= 0x10ffff ? String.fromCodePoint(code) : whole
	})
}

// Whether text holds `word` (any case) as a whole word: not part of a longer name, element or attribute name.
function holdsWord(text: string, word: string): boolean {
	const upper = text.toUpperCase()
	const target = word.toUpperCase()

	for (let at = upper.indexOf(target); at >= 0; at = upper.indexOf(target, at + 1)) {
		if (!isWordChar(upper.charCodeAt(at - 1)) && !isWordChar(upper.charCodeAt(at + target.length))) return true
	}

	return false
}

function indexOfSheet(order: readonly string[], name: string): number {
	return order.findIndex(candidate => sameSheet(candidate, name))
}

export class FormulaShift {
	readonly op: FormulaOp
	private readonly tables: ReadonlyMap<string, TableEdit>
	private readonly broke: () => void

	// `tables`: tables deleted or losing columns, by upper-cased name; `broke` hears of each formula whose
	// structured references broke.
	constructor(op: FormulaOp, tables: ReadonlyMap<string, TableEdit> = new Map(), broke: () => void = () => undefined) {
		this.op = op
		this.tables = tables
		this.broke = broke
	}

	// Whether markup (sheet names in attributes or formulas, with entities) names the edited sheet.
	namesTarget(markup: string): boolean {
		const op = this.op

		if (op.kind === "moveSheet") return false

		const upper = unescaped(markup).toUpperCase()

		return includesName(upper, op.target) || (op.kind === "moveCells" && includesName(upper, op.move.to))
	}

	// Whether markup no edit rewrites (extensions of newer schemas) holds a reference this edit would change: a sheet
	// prefix naming the edited sheet (Name!, 'Name'!, either end of a 3-D span), a 3-D span when sheets are deleted
	// or reordered, or a structured reference to a table that loses columns. Sheet names written elsewhere (feature
	// names, GUIDs, attribute values) are no reference.
	markupReferencesEdit(markup: string): boolean {
		const text = unescaped(markup)
		const op = this.op

		if (op.kind === "renameName") return holdsWord(text, op.target)

		if (this.tables.size > 0 && text.includes("[")) {
			const upper = text.toUpperCase()

			for (const table of this.tables.keys()) if (upper.includes(`${table}[`)) return true
		}

		for (const prefix of sheetPrefixes(text)) {
			if (prefix.last !== null && (op.kind === "deleteSheet" || op.kind === "moveSheet")) return true
			if (op.kind === "moveSheet") continue
			if (sameSheet(prefix.sheet, op.target) || (prefix.last !== null && sameSheet(prefix.last, op.target))) return true
			if (
				op.kind === "moveCells" &&
				(sameSheet(prefix.sheet, op.move.to) || (prefix.last !== null && sameSheet(prefix.last, op.move.to)))
			)
				return true
		}

		return false
	}

	// mayChange for formulas held in markup, where a name or an operator may be written as an entity.
	markupMayChange(markup: string, own: string | null): boolean {
		return this.mayChange(unescaped(markup), own)
	}

	// Whether the edit can change a formula on `own` (null: a formula with no sheet of its own).
	mayChange(text: string, own: string | null): boolean {
		if (this.tables.size > 0 && text.includes("[")) return true

		const op = this.op

		if (op.kind === "axis" && own !== null && sameSheet(own, op.target)) return true
		if (op.kind === "moveCells" && own !== null && (sameSheet(own, op.target) || sameSheet(own, op.move.to))) return true
		if (op.kind === "renameName") return holdsWord(text, op.target)
		if (!text.includes("!")) return false
		if (op.kind === "moveSheet") return text.includes(":")

		const upper = text.toUpperCase()

		return (
			includesName(upper, op.target) ||
			(op.kind === "deleteSheet" && upper.includes(":")) ||
			(op.kind === "moveCells" && includesName(upper, op.move.to))
		)
	}

	// The formula after the edit; the same string when nothing changed. `table`: the table whose formula this is
	// (unqualified structured references name it).
	shift(text: string, own: string | null, table: string | null = null): string {
		return this.shifted(text, own, table, false)
	}

	// A defined name's formula after the edit: its relative coordinates read from the cell of each formula using the
	// name, and stay as written.
	shiftName(text: string, own: string | null): string {
		const op = this.op

		return this.shifted(text, own, null, (op.kind === "axis" || op.kind === "moveCells") && holdsRelativeReference(text))
	}

	private shifted(text: string, own: string | null, table: string | null, offsets: boolean): string {
		return this.shiftStructured(this.mayChange(text, own) ? this.shiftReferences(text, own, offsets) : text, table)
	}

	private shiftStructured(text: string, table: string | null): string {
		let out = text

		if (this.tables.size > 0 && out.includes("[")) {
			const rewritten = rewriteStructured(out, table, this.tables)

			if (rewritten !== out) this.broke()

			out = rewritten
		}

		return out
	}

	// A formula written relative to an anchor cell (conditional formats, validations): written again for the cell that
	// becomes the anchor (`rows`/`cols` away) first, then shifted. `from`: the anchor before the edit, by which
	// references that wrap are told (wrappedShift).
	shiftAnchored(text: string, own: string | null, rows: number, cols: number, from?: Cell): string {
		const op = this.op
		const whole = from === undefined ? text : withinSheet(text, from, rows, cols)
		const moved = ruleFormulaAt(whole, rows, cols)
		const wrapped =
			from !== undefined && op.kind === "axis" && this.mayChange(moved, own)
				? wrappedShift(moved, own, op.target, op.shift, from, { row: from.row + rows, col: from.col + cols })
				: null

		return wrapped === null ? this.shift(moved, own) : this.shiftStructured(wrapped, null)
	}

	// A formula of a rule after cells were shifted in a band (bandRule).
	shiftRule(text: string, own: string | null, rule: BandRule): string {
		if (!this.mayChange(text, own)) return text

		const target = this.op.kind === "axis" ? this.op.target : NO_SHEET

		return this.shiftStructured(bandRule(text, own !== null && sameSheet(own, target), target, rule), null)
	}

	// `offsets`: a defined name's formula holding relative references (shiftName).
	private shiftReferences(text: string, own: string | null, offsets: boolean): string {
		const op = this.op

		switch (op.kind) {
			case "axis":
				if (op.shift.band !== undefined) return bandShift(text, own, op.target, op.shift, offsets)

				// A formula on the edited sheet without sheet names: the quick scan, else the parser.
				return (
					(own !== null && !offsets && sameSheet(own, op.target) ? quickShift(text, op.shift) : null) ??
					shiftFormula(text, own ?? NO_SHEET, op.target, op.shift, offsets).formula
				)
			case "renameSheet":
				return renameSheetInFormula(text, op.target, op.name)
			case "renameName": {
				const hiding = op.hiding

				return renameNameInFormula(text, own, {
					from: op.target,
					to: op.name,
					scope: op.scope,
					hidden: sheet => hiding.some(name => sameSheet(name, sheet))
				})
			}
			case "deleteSheet": {
				const deleted = indexOfSheet(op.order, op.target)
				const out = rewriteFormula(text, ref => {
					if (ref.external || ref.sheet === null) return undefined

					if (ref.lastSheet === null) return sameSheet(ref.sheet, op.target) ? { ...ref, sheet: DELETED } : undefined

					const first = indexOfSheet(op.order, ref.sheet)
					const last = indexOfSheet(op.order, ref.lastSheet)

					if (first < 0 || last < 0 || (deleted !== Math.min(first, last) && deleted !== Math.max(first, last))) return undefined

					const low = Math.min(first, last)
					const high = Math.max(first, last)

					if (low === high) return { ...ref, sheet: DELETED, lastSheet: null }

					const from = deleted === low ? low + 1 : low
					const to = deleted === high ? high - 1 : high

					return {
						...ref,
						sheet: op.order[from] ?? ref.sheet,
						lastSheet: from === to ? null : (op.order[to] ?? ref.lastSheet)
					}
				})

				return out.includes(DELETED_PREFIX) ? out.replaceAll(DELETED_PREFIX, "#REF!") : out
			}
			case "moveCells":
				// Whether a cut takes a name's area cannot be told from offsets: such a reference stays as written.
				return rewriteFormula(text, ref =>
					offsets && ref.area !== null && (relativeAxis(ref.area, "rows") || relativeAxis(ref.area, "cols"))
						? undefined
						: moveReference(ref, own, op.move)
				)
			case "moveSheet":
				return rewriteFormula(text, ref => {
					if (ref.external || ref.sheet === null || ref.lastSheet === null) return undefined

					const first = indexOfSheet(op.order, ref.sheet)
					const last = indexOfSheet(op.order, ref.lastSheet)

					return first >= 0 && last >= 0 && first > last ? { ...ref, sheet: ref.lastSheet, lastSheet: ref.sheet } : undefined
				})
		}
	}
}

// A formula on `own` after cells of `target` were shifted in a band (shift.band set). `offsets`: as shiftFormula's.
function bandShift(text: string, own: string | null, target: string, shift: AxisShift, offsets: boolean): string {
	const onTarget = own !== null && sameSheet(own, target)

	if (!onTarget && !text.includes("!")) return text

	return rewriteFormula(text, ref => {
		const area = ref.area

		if (area === null || !pointsInto(ref, onTarget, target) || (offsets && relativeEnds(area, shift.axis)) || !movesArea(area, shift))
			return undefined

		if (offsets && heldEnd(area, shift.axis)) {
			const held = shiftHeldEnd(area, shift, axisLimit(shift.axis))

			return held === area ? undefined : { ...ref, area: held }
		}

		const next = movedSpan(area, shift)

		if (next === null) return null

		const held = offsets ? heldOffsets(area, next) : next

		return held === area ? undefined : { ...ref, area: held }
	})
}

// A formula written for `from` with its ranges across the whole sheet cut to stay on it `rows`/`cols` away.
function withinSheet(text: string, from: Cell, rows: number, cols: number): string {
	if (rows === 0 && cols === 0) return text

	return rewriteFormula(text, ref => {
		const area = ref.area

		if (area === null || !area.range) return undefined

		const [startRow, endRow] = relativeEnds(area, "rows")
			? spanWithin(area.startRow, area.endRow, from.row, rows, axisLimit("rows"))
			: [area.startRow, area.endRow]
		const [startCol, endCol] = relativeEnds(area, "cols")
			? spanWithin(area.startCol, area.endCol, from.col, cols, axisLimit("cols"))
			: [area.startCol, area.endCol]

		return startRow === area.startRow && endRow === area.endRow && startCol === area.startCol && endCol === area.endCol
			? undefined
			: { ...ref, area: { ...area, startRow, endRow, startCol, endCol } }
	})
}

// An index past half an axis holds this: six digits of a row, three letters of a column.
const FAR_ROW = /\d{6}/
const FAR_COL = /[a-z]{3}/i

// An anchored formula, written for `anchor` (the edit may have deleted `first`, the anchor before it), after rows or
// columns of `target` were inserted or deleted, where a relative reference wraps: it is nearer to the anchor round the
// sheet's edge than across the sheet (A1048576 read from A1 is the row above). What it names is that distance, so its
// relative ends keep it from the anchor's new cell; its absolute ends, and every other reference, move as the edit
// says. Null when no reference wraps.
function wrappedShift(text: string, own: string | null, target: string, shift: AxisShift, first: Cell, anchor: Cell): string | null {
	const rows = shift.axis === "rows"
	const limit = axisLimit(shift.axis)
	const from = rows ? first.row : first.col
	const was = rows ? anchor.row : anchor.col

	if (from === was && was < limit / 2 && !(rows ? FAR_ROW : FAR_COL).test(text)) return null

	const onTarget = own !== null && sameSheet(own, target)
	const moved = onTarget ? shiftCell(anchor.row, anchor.col, shift) : anchor
	const by = moved === null ? 0 : (rows ? moved.row : moved.col) - was
	const beyond = (by: number): boolean => Math.min(from, was) + by < 0 || Math.max(from, was) + by >= limit
	const wraps = (area: RefArea): boolean => {
		const start = distance(was, rows ? area.startRow : area.startCol, limit)
		const end = distance(was, rows ? area.endRow : area.endCol, limit)

		if (rows ? area.startRowAbs : area.startColAbs) return !(rows ? area.endRowAbs : area.endColAbs) && beyond(end)
		if (rows ? area.endRowAbs : area.endColAbs) return beyond(start)

		// Ends that cross read round the edge: a range across the whole sheet (A1:A1048576).
		return start <= end && (beyond(start) || beyond(end))
	}
	const held = (index: number, absolute: boolean): number => (absolute ? index : (index + by + limit) % limit)
	let wrapped = false

	const out = rewriteFormula(text, ref => {
		const area = ref.area

		if (area === null || !pointsInto(ref, onTarget, target) || !movesArea(area, shift)) return undefined

		if (wraps(area)) {
			wrapped = true

			const next = shiftHeldEnd(area, shift, limit)

			return {
				...ref,
				area: rows
					? { ...next, startRow: held(next.startRow, area.startRowAbs), endRow: held(next.endRow, area.endRowAbs) }
					: { ...next, startCol: held(next.startCol, area.startColAbs), endCol: held(next.endCol, area.endColAbs) }
			}
		}

		const next = movedSpan(area, shift)

		if (next === null) return null

		return next === area ? undefined : { ...ref, area: next }
	})

	return wrapped ? out : null
}

// Whether a defined name's formula has a reference without a sheet (relative to the sheet it is used on), which
// no structure edit can move unambiguously.
export function hasUnqualifiedArea(text: string): boolean {
	let found = false

	rewriteFormula(text, ref => {
		if (!ref.external && ref.sheet === null && ref.area !== null) found = true

		return undefined
	})

	return found
}
