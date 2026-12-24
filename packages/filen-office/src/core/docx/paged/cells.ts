import { GRAPHIC_FLOATS, GRAPHIC_INTS, PageGraphic, type PageDisplayList } from "../layout/index"
import { GraphicInt } from "../layout/output"
import { TurnInt, turnMatrixAt, turnRect, turnsOf } from "../layout/turns"

// The table cells of a page as an editing layout records them: one box per cell and row it runs on
// (PageGraphic.CELL), and the cells one story's lines make of them.

// How far apart boxes that share an edge may be laid out (px).
const TOUCH = 0.5

// What PageCells is told of a box's own text (that of nested tables left out), a merged cell's by its number (> 0).
export const NO_TEXT = 0
export const UNMERGED = -1

export class CellBoxes {
	readonly count: number
	// Per box: x, y, width, height on the page.
	readonly floats: Float64Array
	// Per box: its cell's LaidTables.cellKey.
	readonly keys: Int32Array

	constructor(page: PageDisplayList) {
		const ints = page.graphicInts
		let count = 0

		for (let k = 0; k < page.graphicCount; k++) if (ints[k * GRAPHIC_INTS + GraphicInt.KIND] === PageGraphic.CELL) count++

		this.count = count
		this.floats = new Float64Array(count * 4)
		this.keys = new Int32Array(count)

		if (count === 0) return

		const turns = turnsOf(page.turnCount, page.turnInts, page.graphicCount, TurnInt.GRAPHIC_FROM)
		const rect = { x: 0, y: 0, width: 0, height: 0 }
		let box = 0

		for (let k = 0; k < page.graphicCount; k++) {
			if (ints[k * GRAPHIC_INTS + GraphicInt.KIND] !== PageGraphic.CELL) continue

			const turn = turns?.[k] ?? -1

			rect.x = page.graphicFloats[k * GRAPHIC_FLOATS] ?? 0
			rect.y = page.graphicFloats[k * GRAPHIC_FLOATS + 1] ?? 0
			rect.width = page.graphicFloats[k * GRAPHIC_FLOATS + 2] ?? 0
			rect.height = page.graphicFloats[k * GRAPHIC_FLOATS + 3] ?? 0

			if (turn >= 0) turnRect(turnMatrixAt(page.turnFloats, page.turnInts, turn), rect.x, rect.y, rect.width, rect.height, rect)

			this.floats[box * 4] = rect.x
			this.floats[box * 4 + 1] = rect.y
			this.floats[box * 4 + 2] = rect.width
			this.floats[box * 4 + 3] = rect.height
			this.keys[box] = ints[k * GRAPHIC_INTS + GraphicInt.KEY] ?? 0
			box++
		}
	}

	left(box: number): number {
		return this.floats[box * 4] ?? 0
	}

	top(box: number): number {
		return this.floats[box * 4 + 1] ?? 0
	}

	width(box: number): number {
		return this.floats[box * 4 + 2] ?? 0
	}

	height(box: number): number {
		return this.floats[box * 4 + 3] ?? 0
	}

	right(box: number): number {
		return this.left(box) + this.width(box)
	}

	bottom(box: number): number {
		return this.top(box) + this.height(box)
	}

	// The smallest box point (x, y) is in, or else the nearest within `reach`; -1 for none.
	nearest(x: number, y: number, reach: number): number {
		let found = -1
		let distance = Infinity
		let area = Infinity

		for (let box = 0; box < this.count; box++) {
			const away = Math.max(this.top(box) - y, y - this.bottom(box), this.left(box) - x, x - this.right(box), 0)

			if (away > reach || away > distance) continue

			const size = this.width(box) * this.height(box)

			if (away === distance && size >= area) continue

			found = box
			distance = away
			area = size
		}

		return found
	}

	// The box a line of text laid out over [left, right] stands in at `y`: the narrowest (of a nested table's as wide as
	// the cell around it the nested one, drawn first), else, for text running on past its rows (a vertical merge's whose
	// other rows are on the next page), the one it runs out of. -1 for none.
	holding(left: number, right: number, y: number): number {
		let found = -1
		let distance = Infinity
		let width = Infinity

		for (let box = 0; box < this.count; box++) {
			if (this.left(box) > left + TOUCH || this.right(box) < right - TOUCH || this.top(box) > y) continue

			const away = Math.max(y - this.bottom(box), 0)

			if (away > distance || (away === distance && this.width(box) >= width - TOUCH)) continue

			found = box
			distance = away
			width = this.width(box)
		}

		return found
	}
}

// The cells the boxes of a page are of. A cell is named by its first box: a vertical merge has one per row it runs on.
export class PageCells {
	readonly boxes: CellBoxes
	// Per box: its cell.
	readonly cells: Int32Array
	// Per box: the cell around it (a nested table's), -1 for none; and its table on the page (a table going on in
	// another column or on another page is another).
	readonly parents: Int32Array
	readonly tables: Int32Array
	// Per table: left, top, right, bottom.
	readonly extents: number[] = []
	private readonly foreign: Uint8Array
	private readonly levels: Uint8Array

	// `foreign`: the boxes of other stories' tables, in no cell of this one's. `texts`: per box its own text (NO_TEXT,
	// UNMERGED, or the merged cell's number); `levels`: of the cell of a box with text or a known cell, how many of the
	// document's cells it is in, itself included; `continues`: whether a box goes on with the vertical merge of the one
	// right over it (undefined: its cell is not known).
	constructor(
		boxes: CellBoxes,
		foreign: Uint8Array,
		texts: Float64Array,
		levels: Uint8Array,
		continues: (above: number, box: number) => boolean | undefined
	) {
		this.boxes = boxes
		this.levels = levels
		this.foreign = foreign
		this.cells = new Int32Array(boxes.count)
		this.parents = new Int32Array(boxes.count).fill(-1)
		this.tables = new Int32Array(boxes.count).fill(-1)

		this.join(texts, continues)

		for (let box = boxes.count - 1; box >= 0; box--) this.parents[box] = this.around(box)

		this.group()
	}

	// The innermost cell point (x, y) is in, -1 for none.
	at(x: number, y: number): number {
		const box = this.boxAt(x, y, 0)

		return box < 0 ? -1 : (this.cells[box] ?? -1)
	}

	// The innermost box point (x, y) is in, of those from `from` on: a row is drawn after what its cells hold.
	boxAt(x: number, y: number, from = 0): number {
		const boxes = this.boxes

		for (let box = from; box < boxes.count; box++)
			if (this.foreign[box] !== 1 && x >= boxes.left(box) && x <= boxes.right(box) && y >= boxes.top(box) && y <= boxes.bottom(box))
				return box

		return -1
	}

	// Whether `cell` is `outer` or lies in it.
	within(cell: number, outer: number): boolean {
		let at = cell

		while (at >= 0 && at !== outer) at = this.parents[at] ?? -1

		return at >= 0
	}

	// The cell directly in `parent` (-1: the page) that `cell` is or lies in, -1 for none.
	level(cell: number, parent: number): number {
		let at = cell

		while (at >= 0 && this.parents[at] !== parent) at = this.parents[at] ?? -1

		return at
	}

	// The boxes of a vertical merge stand one right under the other. Of those whose cells are not known, the ones without
	// text go with the one over them that has some.
	private join(texts: Float64Array, continues: (above: number, box: number) => boolean | undefined): void {
		const boxes = this.boxes

		for (let box = 0; box < boxes.count; box++) {
			this.cells[box] = box

			let above = box - 1

			while (
				above >= 0 &&
				(Math.abs(boxes.bottom(above) - boxes.top(box)) > TOUCH ||
					Math.abs(boxes.left(above) - boxes.left(box)) > TOUCH ||
					Math.abs(boxes.width(above) - boxes.width(box)) > TOUCH)
			)
				above--

			if (above < 0) continue

			const cell = this.cells[above] ?? above
			const over = texts[cell] ?? NO_TEXT
			const own = texts[box] ?? NO_TEXT
			const apart = over === UNMERGED || own === UNMERGED || (over !== NO_TEXT && own !== NO_TEXT && over !== own)

			if (!(continues(above, box) ?? !apart)) continue

			this.cells[box] = cell

			if (over === NO_TEXT) {
				texts[cell] = own
				this.levels[cell] = this.levels[box] ?? 0
			}
		}
	}

	private around(box: number): number {
		const boxes = this.boxes
		const level = this.levels[this.cells[box] ?? box] ?? 0

		if (this.foreign[box] === 1 || level === 1) return -1

		const x = boxes.left(box) + boxes.width(box) / 2
		const y = boxes.top(box) + TOUCH
		const outer = this.boxAt(x, y, box + 1)
		const cell = outer < 0 ? this.above(x, y, level - 1) : (this.cells[outer] ?? -1)

		// Never one inside it (sideways text of a merge is drawn with its last row, after its other boxes).
		return cell < 0 || this.within(cell, this.cells[box] ?? box) ? -1 : cell
	}

	// The cell at `level` whose text runs on past its last row to point (x, y): the nearest above it, -1 for none.
	private above(x: number, y: number, level: number): number {
		const boxes = this.boxes
		let found = -1

		if (level < 1) return -1

		for (let box = 0; box < boxes.count; box++) {
			const cell = this.cells[box] ?? box

			if (
				this.levels[cell] !== level ||
				this.foreign[box] === 1 ||
				x < boxes.left(box) ||
				x > boxes.right(box) ||
				y < boxes.bottom(box)
			)
				continue

			if (found < 0 || boxes.bottom(box) > boxes.bottom(found)) found = box
		}

		return found < 0 ? -1 : (this.cells[found] ?? -1)
	}

	// Rows are drawn in turn, each one's cells side by side: a cell beside the one drawn before it (in the same cell
	// around them) is of its row, one right under the table so far of its next row, any other of another table.
	private group(): void {
		const boxes = this.boxes
		const last = new Map<number, number>()
		const extents = this.extents

		for (let box = 0; box < boxes.count; box++) {
			if (this.foreign[box] === 1) continue

			const parent = this.parents[box] ?? -1
			const left = boxes.left(box)
			const top = boxes.top(box)
			const right = boxes.right(box)
			const bottom = boxes.bottom(box)
			const before = last.get(parent) ?? -1
			let table = before < 0 ? -1 : (this.tables[before] ?? -1)

			if (table >= 0) {
				const beside =
					Math.abs(top - boxes.top(before)) <= TOUCH &&
					(Math.abs(left - boxes.right(before)) <= TOUCH || Math.abs(right - boxes.left(before)) <= TOUCH)
				const under =
					Math.abs(top - (extents[table * 4 + 3] ?? 0)) <= TOUCH &&
					left < (extents[table * 4 + 2] ?? 0) &&
					right > (extents[table * 4] ?? 0)

				if (!beside && !under) table = -1
			}

			if (table < 0) {
				table = extents.length / 4
				extents.push(left, top, right, bottom)
			} else {
				extents[table * 4] = Math.min(extents[table * 4] ?? 0, left)
				extents[table * 4 + 1] = Math.min(extents[table * 4 + 1] ?? 0, top)
				extents[table * 4 + 2] = Math.max(extents[table * 4 + 2] ?? 0, right)
				extents[table * 4 + 3] = Math.max(extents[table * 4 + 3] ?? 0, bottom)
			}

			this.tables[box] = table
			last.set(parent, box)
		}
	}
}

const PAGE_BOXES = new WeakMap<PageDisplayList, CellBoxes>()

export function cellBoxes(page: PageDisplayList): CellBoxes {
	let boxes = PAGE_BOXES.get(page)

	if (boxes === undefined) {
		boxes = new CellBoxes(page)
		PAGE_BOXES.set(page, boxes)
	}

	return boxes
}
