// The value cells of one engine sheet (numbers, text, logical values and errors, no formula), held as the sheet store
// holds its cells (RowBlock): runs of rows, each a few typed arrays, instead of a vertex object, a boxed number and
// graph slots per cell. A cell's value is its parsed one (what a formula reads) and, where it differs, the content it
// was given (the engine's raw value).

// Rows and cells a chunk holds at most (as the sheet store's blocks).
const CHUNK_ROWS = 1024
const CHUNK_CELLS = 32_768

// What a cell holds: gone (taken or removed), a number held in `numbers`, a logical value, text whose content was the
// text after an apostrophe or the text itself (`others` at the index in `numbers`), or another value and its content
// (`others` at the index and the one after).
const GONE = 0
const NUMBER = 1
const TRUE = 2
const FALSE = 3
const QUOTED_TEXT = 4
const TEXT = 5
const OTHER = 6

class Chunk {
	// Absolute row of offset 0.
	first: number
	// Row offsets, ascending; cells of row i are at starts[i] up to starts[i + 1].
	rows: Int32Array
	starts: Int32Array
	cols: Uint16Array
	kinds: Uint8Array
	numbers: Float64Array
	// Cells not gone.
	live: number

	constructor(first: number, rows: Int32Array, starts: Int32Array, cols: Uint16Array, kinds: Uint8Array, numbers: Float64Array) {
		this.first = first
		this.rows = rows
		this.starts = starts
		this.cols = cols
		this.kinds = kinds
		this.numbers = numbers

		let live = 0

		for (const kind of kinds) if (kind !== GONE) live++

		this.live = live
	}

	get firstRow(): number {
		return this.first + (this.rows[0] ?? 0)
	}

	get lastRow(): number {
		return this.first + (this.rows[this.rows.length - 1] ?? 0)
	}

	// Index of `row` (absolute), or -1.
	rowIndex(row: number): number {
		const relative = row - this.first
		let low = 0
		let high = this.rows.length - 1

		while (low <= high) {
			const mid = (low + high) >>> 1
			const at = this.rows[mid] as number

			if (at === relative) return mid
			if (at < relative) low = mid + 1
			else high = mid - 1
		}

		return -1
	}

	// Index of `col` among the cells of row index `index`, or -1.
	cellIndex(index: number, col: number): number {
		let low = this.starts[index] as number
		let high = (this.starts[index + 1] as number) - 1

		while (low <= high) {
			const mid = (low + high) >>> 1
			const at = this.cols[mid] as number

			if (at === col) return mid
			if (at < col) low = mid + 1
			else high = mid - 1
		}

		return -1
	}

	// The first cell index of row index `index` at or past `col`.
	lowerBound(index: number, col: number): number {
		let low = this.starts[index] as number
		let high = this.starts[index + 1] as number

		while (low < high) {
			const mid = (low + high) >>> 1

			if ((this.cols[mid] as number) < col) low = mid + 1
			else high = mid
		}

		return low
	}
}

// A chunk being filled (ProvidedSheet.add).
class Filling {
	first = -1
	rows: number[] = []
	starts: number[] = []
	cols = new Uint16Array(1024)
	kinds = new Uint8Array(1024)
	numbers = new Float64Array(1024)
	count = 0

	// Room for twice the cells (a chunk ends at a row's end, past CHUNK_CELLS by up to a row).
	grow(): void {
		const cols = new Uint16Array(this.cols.length * 2)
		const kinds = new Uint8Array(this.kinds.length * 2)
		const numbers = new Float64Array(this.numbers.length * 2)

		cols.set(this.cols)
		kinds.set(this.kinds)
		numbers.set(this.numbers)
		this.cols = cols
		this.kinds = kinds
		this.numbers = numbers
	}

	chunk(): Chunk {
		const starts = Int32Array.from(this.starts)
		const out = new Int32Array(starts.length + 1)

		out.set(starts)
		out[starts.length] = this.count

		return new Chunk(
			this.first,
			Int32Array.from(this.rows),
			out,
			this.cols.slice(0, this.count),
			this.kinds.slice(0, this.count),
			this.numbers.slice(0, this.count)
		)
	}
}

// A taken cell's value and content.
export interface ProvidedCell {
	readonly parsed: unknown
	readonly raw: unknown
}

// Visits a cell: its row and column.
export type ProvidedVisit = (row: number, col: number) => void

export class ProvidedSheet {
	private chunks: Chunk[] = []
	private readonly others: unknown[] = []
	private filling: Filling | null = null
	// The last chunk a lookup found (reads go row by row).
	private last = 0
	// Cells not gone.
	private count = 0
	// As the engine's cell storage counts them: one past the furthest row and column ever held, moved with inserted
	// and removed rows and columns.
	height = 0
	width = 0

	get size(): number {
		return this.count
	}

	// Adds a cell, in row-major order, before finish(). `parsed`: its value; `raw`: the content it was given.
	add(row: number, col: number, parsed: unknown, raw: unknown): void {
		let filling = this.filling

		if (filling === null) {
			filling = new Filling()
			this.filling = filling
		}

		const lastRow = filling.rows.length === 0 ? -1 : filling.first + (filling.rows[filling.rows.length - 1] as number)

		if (row !== lastRow) {
			if (filling.rows.length >= CHUNK_ROWS || filling.count >= CHUNK_CELLS) {
				this.chunks.push(filling.chunk())
				filling = new Filling()
				this.filling = filling
			}

			if (filling.first < 0) filling.first = row

			filling.rows.push(row - filling.first)
			filling.starts.push(filling.count)
		}

		if (filling.count === filling.cols.length) filling.grow()

		const at = filling.count++

		filling.cols[at] = col
		this.put(filling.kinds, filling.numbers, at, parsed, raw)
		this.count++
		this.height = Math.max(this.height, row + 1)
		this.width = Math.max(this.width, col + 1)
	}

	// Ends the adding.
	finish(): void {
		const filling = this.filling

		if (filling !== null && filling.count > 0) this.chunks.push(filling.chunk())

		this.filling = null
		this.chunks = this.chunks.filter(chunk => chunk.rows.length > 0)
	}

	private put(kinds: Uint8Array, numbers: Float64Array, at: number, parsed: unknown, raw: unknown): void {
		if (typeof parsed === "number" && Object.is(parsed, raw)) {
			kinds[at] = NUMBER
			numbers[at] = parsed
		} else if (typeof parsed === "boolean" && parsed === raw) {
			kinds[at] = parsed ? TRUE : FALSE
		} else if (typeof parsed === "string" && typeof raw === "string" && (raw === parsed || raw === `'${parsed}`)) {
			kinds[at] = raw === parsed ? TEXT : QUOTED_TEXT
			numbers[at] = this.others.length
			this.others.push(parsed)
		} else {
			kinds[at] = OTHER
			numbers[at] = this.others.length
			this.others.push(parsed, raw)
		}
	}

	private parsedAt(chunk: Chunk, index: number): unknown {
		switch (chunk.kinds[index]) {
			case NUMBER:
				return chunk.numbers[index]
			case TRUE:
				return true
			case FALSE:
				return false
			case QUOTED_TEXT:
			case TEXT:
			case OTHER:
				return this.others[chunk.numbers[index] as number]
			default:
				return undefined
		}
	}

	private rawAt(chunk: Chunk, index: number): unknown {
		switch (chunk.kinds[index]) {
			case QUOTED_TEXT:
				return `'${String(this.others[chunk.numbers[index] as number])}`
			case OTHER:
				return this.others[(chunk.numbers[index] as number) + 1]
			default:
				return this.parsedAt(chunk, index)
		}
	}

	// The chunk holding `row`, or -1.
	private chunkOf(row: number): number {
		const chunks = this.chunks
		const last = chunks[this.last]

		if (last !== undefined && row >= last.firstRow && row <= last.lastRow) return this.last

		let low = 0
		let high = chunks.length - 1

		while (low <= high) {
			const mid = (low + high) >>> 1
			const chunk = chunks[mid] as Chunk

			if (row < chunk.firstRow) high = mid - 1
			else if (row > chunk.lastRow) low = mid + 1
			else {
				this.last = mid

				return mid
			}
		}

		return -1
	}

	// The chunk the last lookup found a cell in, and the row index it read there.
	private at: Chunk | null = null
	private atRow = -1

	// Index of the cell at (row, col) in the chunk it leaves in `at`, or -1. Reads go row by row and down columns: the
	// row read last and the one after it are tried first.
	private find(row: number, col: number): number {
		let chunk = this.at
		let rowIndex = -1

		if (chunk !== null) {
			const relative = row - chunk.first
			const last = this.atRow

			if (last >= 0 && chunk.rows[last] === relative) rowIndex = last
			else if (last + 1 < chunk.rows.length && chunk.rows[last + 1] === relative) rowIndex = last + 1
		}

		if (rowIndex < 0) {
			const found = this.chunkOf(row)

			if (found < 0) return -1

			chunk = this.chunks[found] as Chunk
			rowIndex = chunk.rowIndex(row)

			if (rowIndex < 0) return -1

			this.at = chunk
		}

		this.atRow = rowIndex

		const index = (chunk as Chunk).cellIndex(rowIndex, col)

		return index < 0 || (chunk as Chunk).kinds[index] === GONE ? -1 : index
	}

	has(row: number, col: number): boolean {
		return this.count > 0 && this.find(row, col) >= 0
	}

	// The value at (row, col), undefined where none is held.
	value(row: number, col: number): unknown {
		if (this.count === 0) return undefined

		const index = this.find(row, col)

		return index < 0 ? undefined : this.parsedAt(this.at as Chunk, index)
	}

	// The content given at (row, col), undefined where none is held.
	raw(row: number, col: number): unknown {
		if (this.count === 0) return undefined

		const index = this.find(row, col)

		return index < 0 ? undefined : this.rawAt(this.at as Chunk, index)
	}

	// Takes the cell at (row, col) out, returning its value and content.
	take(row: number, col: number): ProvidedCell | null {
		const index = this.count === 0 ? -1 : this.find(row, col)

		if (index < 0) return null

		const chunk = this.at as Chunk
		const cell = { parsed: this.parsedAt(chunk, index), raw: this.rawAt(chunk, index) }

		this.release(chunk, index)
		chunk.kinds[index] = GONE
		chunk.live--
		this.count--

		if (chunk.live === 0) {
			this.chunks.splice(this.chunks.indexOf(chunk), 1)
			this.forget()
		}

		return cell
	}

	// Lookups start over (the chunks changed).
	private forget(): void {
		this.last = 0
		this.at = null
		this.atRow = -1
	}

	// Visits the values in rows first..last and columns from..to (inclusive), row by row, each row's by column.
	forEachValueIn(first: number, last: number, from: number, to: number, visit: (row: number, col: number, value: unknown) => void): void {
		if (this.count === 0 || last < first || to < from) return

		for (const chunk of this.chunks) {
			if (chunk.lastRow < first) continue
			if (chunk.firstRow > last) break

			for (let i = 0; i < chunk.rows.length; i++) {
				const row = chunk.first + (chunk.rows[i] as number)

				if (row < first) continue
				if (row > last) break

				const end = chunk.starts[i + 1] as number

				for (let k = chunk.lowerBound(i, from); k < end; k++) {
					const col = chunk.cols[k] as number

					if (col > to) break
					if (chunk.kinds[k] !== GONE) visit(row, col, this.parsedAt(chunk, k))
				}
			}
		}
	}

	private release(chunk: Chunk, index: number): void {
		const kind = chunk.kinds[index]

		if (kind === QUOTED_TEXT || kind === TEXT) this.others[chunk.numbers[index] as number] = undefined
		else if (kind === OTHER) {
			this.others[chunk.numbers[index] as number] = undefined
			this.others[(chunk.numbers[index] as number) + 1] = undefined
		}
	}

	// Visits the cells in rows first..last and columns from..to (inclusive), row by row, each row's by column.
	forEachIn(first: number, last: number, from: number, to: number, visit: ProvidedVisit): void {
		if (this.count === 0 || last < first || to < from) return

		for (const chunk of this.chunks) {
			if (chunk.lastRow < first) continue
			if (chunk.firstRow > last) break

			for (let i = 0; i < chunk.rows.length; i++) {
				const row = chunk.first + (chunk.rows[i] as number)

				if (row < first) continue
				if (row > last) break

				const end = chunk.starts[i + 1] as number

				for (let k = chunk.lowerBound(i, from); k < end; k++) {
					const col = chunk.cols[k] as number

					if (col > to) break
					if (chunk.kinds[k] !== GONE) visit(row, col)
				}
			}
		}
	}

	// Every cell, row by row.
	forEach(visit: ProvidedVisit): void {
		this.forEachIn(0, Number.POSITIVE_INFINITY, 0, Number.POSITIVE_INFINITY, visit)
	}

	// Whether any cell is in rows first..last and columns from..to.
	any(first: number, last: number, from: number, to: number): boolean {
		if (this.count === 0 || last < first || to < from) return false

		for (const chunk of this.chunks) {
			if (chunk.lastRow < first) continue
			if (chunk.firstRow > last) break

			for (let i = 0; i < chunk.rows.length; i++) {
				const row = chunk.first + (chunk.rows[i] as number)

				if (row < first) continue
				if (row > last) break

				const end = chunk.starts[i + 1] as number

				for (let k = chunk.lowerBound(i, from); k < end && (chunk.cols[k] as number) <= to; k++)
					if (chunk.kinds[k] !== GONE) return true
			}
		}

		return false
	}

	// One past the last row holding a cell in the columns of `spans` (inclusive pairs).
	lastRowIn(spans: readonly (readonly [number, number])[]): number {
		for (let at = this.chunks.length - 1; at >= 0; at--) {
			const chunk = this.chunks[at] as Chunk

			for (let i = chunk.rows.length - 1; i >= 0; i--) {
				const end = chunk.starts[i + 1] as number

				for (const [from, to] of spans) {
					for (let k = chunk.lowerBound(i, from); k < end && (chunk.cols[k] as number) <= to; k++)
						if (chunk.kinds[k] !== GONE) return chunk.first + (chunk.rows[i] as number) + 1
				}
			}
		}

		return 0
	}

	// One past the last column holding a cell in the rows of `spans` (inclusive pairs).
	lastColumnIn(spans: readonly (readonly [number, number])[]): number {
		let last = -1

		for (const [first, end] of spans) {
			this.forEachRow(first, end, (chunk, i) => {
				for (let k = (chunk.starts[i + 1] as number) - 1; k >= (chunk.starts[i] as number); k--) {
					if (chunk.kinds[k] === GONE) continue

					last = Math.max(last, chunk.cols[k] as number)

					break
				}
			})
		}

		return last + 1
	}

	// One past the last row and column holding a cell.
	filledExtent(): { height: number; width: number } {
		let height = 0
		let width = 0

		this.forEachRow(0, Number.POSITIVE_INFINITY, (chunk, i, row) => {
			for (let k = (chunk.starts[i + 1] as number) - 1; k >= (chunk.starts[i] as number); k--) {
				if (chunk.kinds[k] === GONE) continue

				height = row + 1
				width = Math.max(width, (chunk.cols[k] as number) + 1)

				break
			}
		})

		return { height, width }
	}

	private forEachRow(first: number, last: number, visit: (chunk: Chunk, index: number, row: number) => void): void {
		for (const chunk of this.chunks) {
			if (chunk.lastRow < first) continue
			if (chunk.firstRow > last) break

			for (let i = 0; i < chunk.rows.length; i++) {
				const row = chunk.first + (chunk.rows[i] as number)

				if (row >= first && row <= last) visit(chunk, i, row)
			}
		}
	}

	// `count` rows inserted at `row`.
	addRows(row: number, count: number): void {
		for (const chunk of this.chunks) {
			if (chunk.lastRow < row) continue

			if (chunk.firstRow >= row) {
				chunk.first += count

				continue
			}

			for (let i = 0; i < chunk.rows.length; i++)
				if (chunk.first + (chunk.rows[i] as number) >= row) chunk.rows[i] = (chunk.rows[i] as number) + count
		}

		this.height += count
	}

	// Rows first..last removed (the cells there with them).
	removeRows(first: number, last: number): void {
		const count = last - first + 1
		const kept: Chunk[] = []

		for (const chunk of this.chunks) {
			if (chunk.lastRow < first) kept.push(chunk)
			else if (chunk.firstRow > last) {
				chunk.first -= count
				kept.push(chunk)
			} else {
				const rebuilt = this.rebuild(
					chunk,
					row => (row < first ? row : row > last ? row - count : -1),
					col => col
				)

				if (rebuilt !== null) kept.push(rebuilt)
			}
		}

		this.chunks = kept
		this.forget()
		this.height = shrunk(this.height, first, last)
	}

	// `count` columns inserted at `col`.
	addColumns(col: number, count: number): void {
		for (const chunk of this.chunks) {
			for (let k = 0; k < chunk.cols.length; k++)
				if ((chunk.cols[k] as number) >= col) chunk.cols[k] = (chunk.cols[k] as number) + count
		}

		this.width += count
	}

	// Columns first..last removed (the cells there with them).
	removeColumns(first: number, last: number): void {
		const count = last - first + 1
		const kept: Chunk[] = []

		for (const chunk of this.chunks) {
			const rebuilt = this.rebuild(
				chunk,
				row => row,
				col => (col < first ? col : col > last ? col - count : -1)
			)

			if (rebuilt !== null) kept.push(rebuilt)
		}

		this.chunks = kept
		this.forget()
		this.width = shrunk(this.width, first, last)
	}

	// Every cell removed.
	clear(): void {
		this.chunks = []
		this.others.length = 0
		this.count = 0
		this.forget()
	}

	// A chunk with its cells moved (a row or column -1 drops the cell), or null when none is left.
	private rebuild(chunk: Chunk, rowOf: (row: number) => number, colOf: (col: number) => number): Chunk | null {
		let base = -1
		const kinds = new Uint8Array(chunk.cols.length)
		const numbers = new Float64Array(chunk.cols.length)
		const cols = new Uint16Array(chunk.cols.length)
		const rows: number[] = []
		const starts: number[] = []
		let count = 0

		for (let i = 0; i < chunk.rows.length; i++) {
			const row = rowOf(chunk.first + (chunk.rows[i] as number))
			const end = chunk.starts[i + 1] as number
			let opened = false

			for (let k = chunk.starts[i] as number; k < end; k++) {
				if (chunk.kinds[k] === GONE) continue

				const col = row < 0 ? -1 : colOf(chunk.cols[k] as number)

				if (col < 0) {
					this.release(chunk, k)
					this.count--

					continue
				}

				if (!opened) {
					if (base < 0) base = row

					rows.push(row - base)
					starts.push(count)
					opened = true
				}

				cols[count] = col
				kinds[count] = chunk.kinds[k] as number
				numbers[count] = chunk.numbers[k] as number
				count++
			}
		}

		if (count === 0) return null

		const offsets = new Int32Array(starts.length + 1)

		offsets.set(starts)
		offsets[starts.length] = count

		return new Chunk(base, Int32Array.from(rows), offsets, cols.slice(0, count), kinds.slice(0, count), numbers.slice(0, count))
	}

	// The bytes its arrays take (tests, benches).
	bytes(): number {
		let bytes = this.others.length * 8

		for (const chunk of this.chunks)
			bytes +=
				chunk.rows.byteLength +
				chunk.starts.byteLength +
				chunk.cols.byteLength +
				chunk.kinds.byteLength +
				chunk.numbers.byteLength +
				64

		return bytes
	}
}

// A count of rows or columns as the engine's dense storage moves it when first..last are removed.
function shrunk(size: number, first: number, last: number): number {
	const end = Math.min(size - 1, last)

	return Math.max(0, size - Math.max(0, end - first + 1))
}
