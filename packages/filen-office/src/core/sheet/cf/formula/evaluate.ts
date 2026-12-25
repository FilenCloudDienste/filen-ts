import { SHEET_MAX_CELL_TEXT, SHEET_MAX_COLS, SHEET_MAX_ROWS, TILE_COLS, TILE_ROWS, type SheetId } from "../../protocol"
import { sheetFunction } from "../../functions/catalogue"
import type { DateBase } from "../../numfmt/date"
import type { NumFmtLocale } from "../../numfmt/locale"
import { isOpenDocumentCall } from "../../refs/formulaRefs"
import type { EntryCell } from "../engine"
import { FUNCTIONS, power, readsTable, refKey, type FunctionContext, type SheetFunction } from "./functions"
import { parseFormula, type AreaRef, type FormulaNode, type ParsedFormula } from "./syntax"
import {
	DerivedArray,
	FormulaError,
	MAX_ARRAY_CELLS,
	TooMuchWork,
	Unsupported,
	arrayAt,
	compareNumbers,
	compareValues,
	equalValues,
	isArray,
	isRef,
	refCols,
	refRows,
	storedCols,
	storedRows,
	textNumber,
	toNumber,
	toText,
	type ArrayShape,
	type FormulaArray,
	type FormulaRef,
	type FormulaValue,
	type Scalar
} from "./values"

// Evaluates a rule's formula for one cell: references move with the cell from the formula's anchor (the top-left
// cell of the rectangle around the rule's ranges), as Excel applies conditional formats and validations. Calculated as an array
// formula; the result is the top-left value of an array or of a reference.

export interface FormulaHost {
	value(sheet: SheetId, row: number, col: number): Scalar
	// The cells of `ref` that hold something, row by row (a whole column costs what it holds).
	forEach(ref: FormulaRef, visit: (row: number, col: number, value: Scalar) => void): void
	// Rows and columns up to the last one holding something.
	extent(sheet: SheetId): { readonly rows: number; readonly cols: number }
	// The rows and columns the dynamic-array formula in the cell spills over now (from the cell); null when the cell
	// holds none (A1#, stored as _xlfn.ANCHORARRAY(A1), reads them).
	spill(sheet: SheetId, row: number, col: number): { readonly rows: number; readonly cols: number } | null
	sheetByName(name: string): SheetId | null
	// A defined name as written, local to `sheet` first (localSheetId), then workbook-wide; null when none.
	definedName(name: string, sheet: SheetId): string | null
	// The serial of today and of now in the workbook's date system.
	today(): number
	now(): number
	readonly date1904: DateBase
	// Text as the number arithmetic takes it for in the workbook's locale (grouped numbers, dates and times, as the
	// engine reads them), null for text that is none; without it only plain numbers read (values.ts textNumber).
	readonly numberOfText?: ((text: string) => number | null) | undefined
	// What "&", TEXT and the text functions write numbers and dates in, so that numberOfText reads them back; en-US's
	// without it.
	readonly numFmtLocale?: NumFmtLocale | undefined
	// What `calculate` gave up on as too much work (walked), not tried again while it is in it: a formula on one tile. What
	// it walks differs from tile to tile, by the cells its rule covers there and by the branches it takes.
	readonly refused?: Set<string> | undefined
	// Whether the workbook is an OpenDocument spreadsheet, whose own calls (isOpenDocumentCall) its engine calculates.
	readonly openDocument?: boolean
	// The formula (as written for the position's anchor) calculated by the workbook's own engine, where this evaluator
	// cannot calculate it; undefined where that engine cannot either (cf/engine.ts). `entry`: a cell read as holding a
	// value it does not hold yet (data validation's entry under check).
	calculate?(formula: string, position: FormulaPosition, entry?: EntryCell): FormulaValue | undefined
}

export interface FormulaPosition {
	readonly sheet: SheetId
	// Where the formula is written as for (relative parts are read from here).
	readonly anchorRow: number
	readonly anchorCol: number
	// The cell evaluated.
	readonly row: number
	readonly col: number
}

// The most cells of arrays one pass keeps (FormulaEvaluator.pass).
const MAX_KEPT_CELLS = 1_000_000
// The most cells a formula's functions calculated for each cell of an array (FormulaEvaluator.lift) may walk for the cells
// of one tile.
const MAX_WALKED_CELLS = 10_000_000
// The most texts whose reading as a number a pass keeps (FormulaEvaluator.numberOf).
const MAX_KEPT_TEXTS = 200_000
// What calculating a function for one cell of an array costs in cells walked, beside those it walks: reading its arguments
// takes about as long, so that giving up takes a like time whatever the work is.
const LIFTED_CELL = 10
// What kept holds for a use asked for once, by one that named no criteria.
const ASKED = Symbol("asked")
// And for one whose value was past what a pass keeps.
const REFUSED = Symbol("refused")

// What kept holds for a use asked for by one set of criteria alone.
class AskedBy {
	readonly key: string

	constructor(key: string) {
		this.key = key
	}
}
export const MAX_NAME_DEPTH = 8

function wrap(value: number, size: number): number {
	const moved = value % size

	return moved < 0 ? moved + size : moved
}

export class FormulaEvaluator implements FunctionContext {
	readonly host: FormulaHost
	position: FormulaPosition = { sheet: 0, anchorRow: 0, anchorCol: 0, row: 0, col: 0 }
	private names = 0
	// Within a pass: what was made of each reference (refKey) and of each array, by what it was made for (kept); null
	// outside one. Arrays weakly: one read for a single cell (a relative range, one past MAX_KEPT_CELLS) is let go with
	// its cell, not held to the pass's end.
	private made: Map<string, Map<string, unknown>> | null = null
	private madeOf: WeakMap<object, Map<string, unknown>> | null = null
	// The cells of the arrays (and what else counts them: kept's `cells`) a pass keeps, bounded by MAX_KEPT_CELLS.
	private keptCells = 0
	// Within a pass: the texts read as numbers (numberOf).
	private texts: Map<string, number | null> | null = null
	lifting = false
	// What the lifted functions of the formula under way walked for the tile's cells (walked), and of the others so far.
	private walkedCells = 0
	private walkedBefore = new Map<string, number>()
	// The tile of the cell calculated last (calculate).
	private tileRow = -1
	private tileCol = -1

	constructor(host: FormulaHost) {
		this.host = host
	}

	// Runs `work` with what the formulas read kept for it: a range the rule reads for every cell of a tile is read once.
	// One synchronous pass over cells whose host holds still (a tile's build), so nothing kept can go stale; not for a
	// host that substitutes a cell (data validation's entry), which a kept read would not see.
	pass<T>(work: () => T): T {
		if (this.made !== null) return work()

		this.made = new Map()
		this.madeOf = new WeakMap()
		this.texts = new Map()
		this.keptCells = 0
		this.walkedCells = 0
		this.walkedBefore = new Map()

		try {
			return work()
		} finally {
			this.made = null
			this.madeOf = null
			this.texts = null
		}
	}

	// What `build` makes of `owner` (refKey of a reference, an array) for `use`, kept for the rest of a pass once a second
	// cell asks for it (a range only one cell reads, a relative one, is never kept); undefined until then, and outside
	// a pass. `cells`: how many cells the value holds, for one that grows with the range: past what a pass keeps it serves
	// the cell that built it, and undefined is given from then on. `by`: who asks; asked by the same alone, it is not
	// built (the criteria functions keep the result of a set of criteria itself).
	kept<T>(owner: object | string, use: string, build: () => T, cells?: (value: T) => number, by?: string): T | undefined {
		const made = this.made
		const madeOf = this.madeOf

		if (made === null || madeOf === null) return undefined

		let uses = typeof owner === "string" ? made.get(owner) : madeOf.get(owner)

		if (uses === undefined) {
			uses = new Map()

			if (typeof owner === "string") made.set(owner, uses)
			else madeOf.set(owner, uses)
		}

		const known = uses.get(use)

		if (known === undefined) {
			uses.set(use, by === undefined ? ASKED : new AskedBy(by))

			return undefined
		}

		if (known === REFUSED || (known instanceof AskedBy && known.key === by)) return undefined
		if (known !== ASKED && !(known instanceof AskedBy)) return known as T

		const value = build()
		const held = cells?.(value) ?? 0

		if (this.keptCells + held > MAX_KEPT_CELLS) uses.set(use, REFUSED)
		else {
			this.keptCells += held
			uses.set(use, value)
		}

		return value
	}

	// Runs `work`, a function calculated for each cell of an array, as one pass: the ranges it reads for every cell are read
	// once (a host that substitutes a cell holds still for it too).
	private lift<T>(work: () => T): T {
		if (this.lifting) return work()

		this.lifting = true

		try {
			return this.pass(work)
		} finally {
			this.lifting = false
		}
	}

	// Counts cells a function read one by one for its result: many times over, for each cell of an array, only to a bound
	// for all the cells of a tile (built in one turn).
	walked(cells: number): void {
		if (!this.lifting) return

		this.walkedCells += cells

		if (this.walkedCells > MAX_WALKED_CELLS) throw new TooMuchWork()
	}

	// The formula's value for one cell. Throws Unsupported when it cannot be calculated here.
	evaluate(formula: ParsedFormula | string, position: FormulaPosition): FormulaValue {
		const parsed = typeof formula === "string" ? parseFormula(formula) : formula
		const previous = this.position

		this.position = position

		try {
			return this.node(parsed.root)
		} finally {
			this.position = previous
		}
	}

	// A formula as written evaluated here, or by the host's engine where this evaluator cannot calculate it (a function it
	// lacks, syntax it does not read); throws Unsupported when neither can.
	calculate(formula: string, position: FormulaPosition): FormulaValue {
		const tileRow = Math.floor(position.row / TILE_ROWS)
		const tileCol = Math.floor(position.col / TILE_COLS)
		const refused = this.host.refused
		const onTile = (): string =>
			[position.sheet, tileRow, tileCol, position.anchorRow, position.anchorCol].map(String).join(":") + ` ${formula}`

		if (refused !== undefined && refused.size > 0 && refused.has(onTile())) throw new TooMuchWork()

		// A pass over many tiles' cells (a filter's, down its column) gives up on what a tile's gives up on alone.
		if (tileRow !== this.tileRow || tileCol !== this.tileCol) {
			this.tileRow = tileRow
			this.tileCol = tileCol
			this.walkedBefore.clear()
		}

		const walkedBefore = this.walkedBefore
		const outer = this.walkedCells

		this.walkedCells = walkedBefore.get(formula) ?? 0

		try {
			const value = this.evaluate(formula, position)

			// The cell the caller reads, calculated where giving up is told.
			if (isArray(value)) this.scalar(value)

			return value
		} catch (error) {
			if (error instanceof TooMuchWork) refused?.add(onTile())
			if (!(error instanceof Unsupported) || error instanceof TooMuchWork) throw error

			const value = this.host.calculate?.(formula, position)

			if (value === undefined) throw error

			return value
		} finally {
			if (this.walkedCells > 0) walkedBefore.set(formula, this.walkedCells)

			this.walkedCells = outer
		}
	}

	// The top-left scalar of a value (a reference is read).
	scalar(value: FormulaValue): Scalar {
		if (isRef(value)) return this.host.value(value.sheet, value.startRow, value.startCol)
		if (isArray(value)) return value instanceof DerivedArray ? value.first : arrayAt(value, 0, 0)

		return value
	}

	// A value as the number arithmetic takes it for, text read in the host's locale.
	number(value: Scalar): number | FormulaError {
		if (typeof value !== "string") return toNumber(value)

		return (this.host.numberOfText === undefined ? textNumber(value) : this.host.numberOfText(value)) ?? FormulaError.VALUE
	}

	numberOf(text: string): number | null {
		const known = this.texts?.get(text)

		if (known !== undefined) return known

		const number = textNumber(text) ?? this.host.numberOfText?.(text) ?? null

		if (this.texts !== null && this.texts.size < MAX_KEPT_TEXTS) this.texts.set(text, number)

		return number
	}

	// A value as text, a number with the host's decimal point.
	text(value: Scalar): string | FormulaError {
		return toText(value, this.host.numFmtLocale?.decimal)
	}

	area(ref: AreaRef): FormulaRef {
		const position = this.position
		const sheet = ref.sheet === null ? position.sheet : this.host.sheetByName(ref.sheet)

		if (sheet === null) throw new Unsupported(`the sheet ${ref.sheet ?? ""}`)

		const dRow = position.row - position.anchorRow
		const dCol = position.col - position.anchorCol
		const r1 = ref.startRowAbs ? ref.startRow : wrap(ref.startRow + dRow, SHEET_MAX_ROWS)
		const r2 = ref.endRowAbs ? ref.endRow : wrap(ref.endRow + dRow, SHEET_MAX_ROWS)
		const c1 = ref.startColAbs ? ref.startCol : wrap(ref.startCol + dCol, SHEET_MAX_COLS)
		const c2 = ref.endColAbs ? ref.endCol : wrap(ref.endCol + dCol, SHEET_MAX_COLS)

		return {
			kind: "ref",
			sheet,
			startRow: Math.min(r1, r2),
			startCol: Math.min(c1, c2),
			endRow: Math.max(r1, r2),
			endCol: Math.max(c1, c2)
		}
	}

	// A reference or array as an array of the reference's shape: what lies past the sheet's used area is held as
	// its blank rest (FormulaArray.stored).
	array(value: FormulaValue): FormulaArray {
		if (isArray(value)) return value
		if (!isRef(value)) return { kind: "array", rows: 1, cols: 1, values: [value] }

		const key = refKey(value)
		// Asked for again in the pass (null): read and kept, within bounds.
		const known = this.kept<FormulaArray | null>(key, "array", () => null)

		if (known !== undefined && known !== null) return known

		const array = this.read(value)

		if (known === null && this.keptCells + array.values.length <= MAX_KEPT_CELLS) {
			this.keptCells += array.values.length
			this.made?.get(key)?.set("array", array)
		}

		return array
	}

	// The shape of a value's array (array), nothing of a reference read.
	private shape(value: FormulaValue): ArrayShape {
		if (isArray(value)) return value
		if (!isRef(value)) return { rows: 1, cols: 1 }

		const extent = this.host.extent(value.sheet)
		const rows = refRows(value)
		const cols = refCols(value)
		const stored = {
			rows: Math.max(0, Math.min(rows, extent.rows - value.startRow)),
			cols: Math.max(0, Math.min(cols, extent.cols - value.startCol))
		}

		return stored.rows === rows && stored.cols === cols ? { rows, cols } : { rows, cols, stored }
	}

	private read(value: FormulaRef): FormulaArray {
		const shape = this.shape(value)
		const rows = storedRows(shape)
		const cols = storedCols(shape)

		if (rows * cols > MAX_ARRAY_CELLS) throw new Unsupported("a range too large to read as an array")

		const values: Scalar[] = new Array<Scalar>(rows * cols).fill(null)

		if (rows > 0 && cols > 0)
			this.host.forEach({ ...value, endRow: value.startRow + rows - 1, endCol: value.startCol + cols - 1 }, (row, col, cell) => {
				values[(row - value.startRow) * cols + (col - value.startCol)] = cell
			})

		return shape.stored === undefined ? { kind: "array", ...shape, values } : { kind: "array", ...shape, values, fill: null }
	}

	node(node: FormulaNode): FormulaValue {
		switch (node.kind) {
			case "value":
				return node.value
			case "missing":
				return null
			case "given":
				return node.value
			case "array":
				return { kind: "array", rows: node.rows, cols: node.cols, values: node.values }
			case "area":
				return this.area(node.ref)
			case "name":
				return this.name(node.sheet, node.name)
			case "call": {
				const fn = FUNCTIONS.get(node.name)

				if (fn !== undefined) return this.call(node, fn)

				// A name that is no worksheet function is #NAME? in Excel; a real one this evaluator lacks is not guessed.
				if (sheetFunction(node.name) === undefined && !(this.host.openDocument === true && isOpenDocumentCall(node.name)))
					return FormulaError.NAME

				throw new Unsupported(`the function ${node.name}`)
			}
			case "unary": {
				const operand = this.node(node.operand)

				return node.op === "+"
					? operand
					: this.map1(operand, value => {
							const number = this.number(value)

							return number instanceof FormulaError ? number : -number
						})
			}
			case "percent":
				return this.map1(this.node(node.operand), value => {
					const number = this.number(value)

					return number instanceof FormulaError ? number : number / 100
				})
			case "binary":
				return this.binary(node.op, node.left, node.right)
		}
	}

	// A call's value; in a pass, one that reads nothing of the cell's own is kept.
	private call(node: FormulaNode & { readonly kind: "call" }, fn: SheetFunction): FormulaValue {
		if (this.made !== null && node.args.length > 0 && sameEverywhere(node)) {
			const known = this.kept(
				node,
				`sheet ${String(this.position.sheet)}`,
				() => fn(this, node.args),
				value => (isArray(value) ? storedRows(value) * storedCols(value) : 0)
			)

			if (known !== undefined) return known
		}

		return fn(this, node.args)
	}

	private name(sheetName: string | null, name: string): FormulaValue {
		const sheet = sheetName === null ? this.position.sheet : this.host.sheetByName(sheetName)

		if (sheet === null) throw new Unsupported(`the sheet ${sheetName ?? ""}`)

		const formula = this.host.definedName(name, sheet)

		if (formula === null) return FormulaError.NAME
		if (this.names >= MAX_NAME_DEPTH) throw new Unsupported("names nested too deep")

		this.names++

		try {
			// A name's references are as written for the cell the formula is in, absolute in practice; relative parts
			// are read from A1 (Excel's names are defined relative to the active cell when created).
			const previous = this.position

			this.position = { sheet, anchorRow: 0, anchorCol: 0, row: previous.row, col: previous.col }

			try {
				return this.node(parseFormula(formula).root)
			} finally {
				this.position = previous
			}
		} finally {
			this.names--
		}
	}

	private binary(op: string, leftNode: FormulaNode, rightNode: FormulaNode): FormulaValue {
		if (op === ":") {
			const left = this.node(leftNode)
			const right = this.node(rightNode)

			if (!isRef(left) || !isRef(right)) return FormulaError.VALUE
			if (left.sheet !== right.sheet) return FormulaError.REF

			return {
				kind: "ref",
				sheet: left.sheet,
				startRow: Math.min(left.startRow, right.startRow),
				startCol: Math.min(left.startCol, right.startCol),
				endRow: Math.max(left.endRow, right.endRow),
				endCol: Math.max(left.endCol, right.endCol)
			}
		}

		const left = this.node(leftNode)
		const right = this.node(rightNode)

		return this.map2(left, right, (a, b) => operate(this, op, a, b))
	}

	map1(value: FormulaValue, apply: (value: Scalar) => Scalar): FormulaValue {
		if (!isRef(value) && !isArray(value)) return apply(value)
		if (isRef(value) && refRows(value) === 1 && refCols(value) === 1) return apply(this.scalar(value))

		return new DerivedArray(
			this.shape(value),
			() => apply(this.scalar(value)),
			() => {
				const array = this.array(value)
				const values = array.values.map(item => apply(item))

				return array.stored === undefined ? { values } : { values, fill: apply(array.fill ?? null) }
			}
		)
	}

	// Two values combined cell by cell, a single row or column repeated against the other side (array formulas).
	map2(left: FormulaValue, right: FormulaValue, apply: (a: Scalar, b: Scalar) => Scalar): FormulaValue {
		const leftScalar = !isArray(left) && (!isRef(left) || (refRows(left) === 1 && refCols(left) === 1))
		const rightScalar = !isArray(right) && (!isRef(right) || (refRows(right) === 1 && refCols(right) === 1))

		if (leftScalar && rightScalar) return apply(this.scalar(left), this.scalar(right))

		const shape = spread([this.shape(left), this.shape(right)])
		const { rows, cols, stored } = shape

		return new DerivedArray(
			shape,
			() => apply(this.scalar(left), this.scalar(right)),
			() => {
				assertSize(shape)

				const a = this.array(left)
				const b = this.array(right)
				const at = (row: number, col: number): Scalar =>
					apply(
						arrayAt(a, a.rows === 1 ? 0 : row, a.cols === 1 ? 0 : col),
						arrayAt(b, b.rows === 1 ? 0 : row, b.cols === 1 ? 0 : col)
					)

				return cellsOf(rows, cols, stored, at)
			}
		)
	}

	// Any number of values combined as map2 combines two; `cells` is one array, filled anew for each cell. `lifts`: `apply`
	// calculates a function.
	mapAll(given: readonly FormulaValue[], apply: (cells: readonly Scalar[]) => Scalar, lifts = false): FormulaArray {
		const shape = spread(given.map(value => this.shape(value)))
		const { rows, cols, stored } = shape
		const cells: Scalar[] = given.map(() => null)
		const all = (): { readonly values: readonly Scalar[]; readonly fill?: Scalar } => {
			const sides = given.map(value => this.array(value))

			return cellsOf(rows, cols, stored, (row, col) => {
				sides.forEach((side, k) => {
					cells[k] = arrayAt(side, side.rows === 1 ? 0 : row, side.cols === 1 ? 0 : col)
				})

				return apply(cells)
			})
		}

		return new DerivedArray(
			shape,
			() => {
				given.forEach((value, k) => {
					cells[k] = this.scalar(value)
				})

				return apply(cells)
			},
			() => {
				assertSize(shape)

				if (!lifts) return all()

				return this.lift(() => {
					this.walked(storedRows(shape) * storedCols(shape) * LIFTED_CELL)

					return all()
				})
			}
		)
	}
}

// An array past what one stores is not calculated, but for its top-left cell (DerivedArray).
function assertSize(shape: ArrayShape): void {
	if (storedRows(shape) * storedCols(shape) > MAX_ARRAY_CELLS) throw new Unsupported("an array too large")
}

// The stored cells of an array and its fill, each by `at`.
function cellsOf(
	rows: number,
	cols: number,
	stored: ArrayShape["stored"],
	at: (row: number, col: number) => Scalar
): { readonly values: readonly Scalar[]; readonly fill?: Scalar } {
	const keepRows = stored?.rows ?? rows
	const keepCols = stored?.cols ?? cols
	const values: Scalar[] = new Array<Scalar>(keepRows * keepCols)

	for (let r = 0; r < keepRows; r++) for (let c = 0; c < keepCols; c++) values[r * keepCols + c] = at(r, c)

	// Past the stored part every side is its fill (or its one value).
	return stored === undefined ? { values } : { values, fill: at(rows - 1, cols - 1) }
}

// Whether a node has one value for every cell of a sheet, told by its syntax: only absolute references, no position read.
// A name, whose formula may change, is taken for one that has not.
const everywhere = new WeakMap<FormulaNode, boolean>()

function sameEverywhere(node: FormulaNode): boolean {
	switch (node.kind) {
		case "value":
		case "missing":
		case "array":
			return true
		case "area":
			return node.ref.startRowAbs && node.ref.startColAbs && node.ref.endRowAbs && node.ref.endColAbs
		case "unary":
		case "percent":
			return sameEverywhere(node.operand)
		case "binary":
			return sameEverywhere(node.left) && sameEverywhere(node.right)
		case "call": {
			let same = everywhere.get(node)

			if (same === undefined) {
				same =
					!(node.args.length === 0 && (node.name === "ROW" || node.name === "COLUMN")) &&
					// Its text may name a formula of relative references.
					node.name !== "INDIRECT" &&
					node.args.every(sameEverywhere)
				everywhere.set(node, same)
			}

			return same
		}
		default:
			return false
	}
}

// The shape of arrays combined cell by cell, a single row or column repeated against the others, and the part of it
// where any of them holds something: past it all are their fills. A row or column repeated against a longer side differs
// along it, so that side is stored whole.
function spread(sides: readonly ArrayShape[]): ArrayShape {
	let rows = 1
	let cols = 1

	for (const side of sides) {
		if (side.rows !== 1) rows = rows === 1 ? side.rows : Math.min(rows, side.rows)
		if (side.cols !== 1) cols = cols === 1 ? side.cols : Math.min(cols, side.cols)
	}

	let keepRows = 0
	let keepCols = 0

	for (const side of sides) {
		if (side.rows === 1 && side.cols === 1) continue

		keepRows = Math.max(keepRows, side.rows === 1 ? (side.cols > 1 ? rows : 1) : storedRows(side))
		keepCols = Math.max(keepCols, side.cols === 1 ? (side.rows > 1 ? cols : 1) : storedCols(side))
	}

	keepRows = Math.min(rows, Math.max(1, keepRows))
	keepCols = Math.min(cols, Math.max(1, keepCols))

	return keepRows === rows && keepCols === cols ? { rows, cols } : { rows, cols, stored: { rows: keepRows, cols: keepCols } }
}

function operate(context: FunctionContext, op: string, a: Scalar, b: Scalar): Scalar {
	if (a instanceof FormulaError) return a
	if (b instanceof FormulaError) return b

	switch (op) {
		case "&": {
			const x = context.text(a)
			const y = context.text(b)

			if (x instanceof FormulaError) return x
			if (y instanceof FormulaError) return y

			// Excel's text cap: longer text is #VALUE!.
			return x.length + y.length > SHEET_MAX_CELL_TEXT ? FormulaError.VALUE : x + y
		}
		case "=":
			return equalValues(a, b)
		case "<>":
			return !equalValues(a, b)
		case "<":
			return compareValues(a, b) < 0
		case ">":
			return compareValues(a, b) > 0
		case "<=":
			return compareValues(a, b) <= 0
		case ">=":
			return compareValues(a, b) >= 0
	}

	const x = context.number(a)
	const y = context.number(b)

	if (x instanceof FormulaError) return x
	if (y instanceof FormulaError) return y

	switch (op) {
		// A sum or difference zero to 15 significant digits is zero, as the session's engine has it (0.1+0.2-0.3).
		case "+":
			return compareNumbers(x, -y) === 0 ? 0 : finite(x + y)
		case "-":
			return compareNumbers(x, y) === 0 ? 0 : finite(x - y)
		case "*":
			return finite(x * y)
		case "/":
			return y === 0 ? FormulaError.DIV0 : finite(x / y)
		case "^":
			return power(x, y)
	}

	return FormulaError.VALUE
}

export function finite(value: number): number | FormulaError {
	return Number.isFinite(value) ? value : FormulaError.NUM
}

// The value a rule takes as its result: true only for TRUE or a non-zero number (text, blank and errors are not).
export function ruleTruth(value: Scalar): boolean {
	if (typeof value === "boolean") return value
	if (typeof value === "number") return value !== 0

	return false
}

// The sheets a formula reads, names followed (a list's source named "Items" standing for Lists!$A$1:$A$9); `all` when
// it reads a sheet only known when it runs (INDIRECT, OFFSET), `spills` when it reads a spill range (A1#, stored as
// _xlfn.ANCHORARRAY(A1)): which arrays are dynamic is read from the workbook's metadata first. `engine` when this
// evaluator cannot calculate it (a function it lacks, syntax it does not read, in the formula or a name it reads): the
// workbook's engine calculates it (FormulaHost.calculate), built first.
export function formulaSheets(
	formula: string,
	sheet: SheetId,
	host: Pick<FormulaHost, "definedName" | "openDocument">
): { all: boolean; spills: boolean; engine: boolean; names: Set<string> } {
	const names = new Set<string>()
	let all = false
	let spills = false
	let engine = false
	// The shallowest depth each name was followed at: one followed again only nearer the formula (where the depth limit
	// cuts less of it), so names layered on names are not walked by every path.
	const followed = new Map<string, number>()
	const walk = (node: FormulaNode, depth: number): void => {
		switch (node.kind) {
			case "area":
				if (node.ref.sheet !== null) names.add(node.ref.sheet)
				break
			case "name": {
				if (node.sheet !== null) names.add(node.sheet)

				if (depth >= MAX_NAME_DEPTH || (followed.get(node.name) ?? MAX_NAME_DEPTH) <= depth) break

				followed.set(node.name, depth)

				const text = host.definedName(node.name, sheet)

				if (text === null) break

				try {
					walk(parseFormula(text).root, depth + 1)
				} catch (error) {
					if (!(error instanceof Unsupported)) throw error

					engine = true
				}
				break
			}
			case "call":
				if (node.name === "INDIRECT" || node.name === "OFFSET") {
					all = true
					engine ||= node.name === "INDIRECT" && node.args[0] !== undefined && readsTable(node.args[0], sheet, host)
				} else if (node.name === "ANCHORARRAY") spills = true
				else if (
					!FUNCTIONS.has(node.name) &&
					(sheetFunction(node.name) !== undefined || (host.openDocument === true && isOpenDocumentCall(node.name)))
				)
					engine = true

				for (const arg of node.args) walk(arg, depth)
				break
			case "unary":
			case "percent":
				walk(node.operand, depth)
				break
			case "binary":
				walk(node.left, depth)
				walk(node.right, depth)
				break
			default:
				break
		}
	}

	try {
		walk(parseFormula(formula).root, 0)
	} catch (error) {
		if (!(error instanceof Unsupported)) throw error

		engine = true
	}

	return { all, spills, engine, names }
}
