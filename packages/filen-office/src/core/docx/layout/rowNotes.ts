import type { FootnoteSink } from "./flow"

// A note a row's cells refer to, as it was added.
interface RowNote {
	readonly story: number
	readonly lineBottom: number
	readonly limit: number
	readonly force: boolean
	// The sink's mark before it.
	readonly mark: number
}

// How closely the least room of a note that starts on the page is found, in px.
const PRECISION = 0.05

// The notes one table row refers to. A note too long for the room under its reference's line starts on the page and
// goes on on the next, taking all that room (FootnoteSink.add); in a row it starts under the whole row, so the row's
// cells only leave it the room for its first line, and once the row's height is known it is placed under the row
// (settle). Notes of a cell without a bottom (`limit` Infinity: exact heights and sideways text) count whole until
// then.
export class RowNotes implements FootnoteSink {
	// The rows with notes around the row, of the tables its table is nested in.
	readonly depth: number
	private readonly sink: FootnoteSink
	private readonly start: number
	// The end of merged cells' text already placed beside the row: its notes start under it.
	private readonly floor: number
	private readonly added: RowNote[] = []
	// The room the notes need at the least, once one of the row goes on on the next page.
	private least: number | undefined = undefined

	constructor(sink: FootnoteSink, floor = -Infinity) {
		this.depth = sink instanceof RowNotes ? sink.depth + 1 : 0
		this.sink = sink
		this.start = sink.mark()
		this.floor = floor
	}

	get reserved(): number {
		return this.least ?? this.sink.reserved
	}

	get split(): boolean {
		return this.sink.split
	}

	// A note of the row goes on on the next page.
	get goesOn(): boolean {
		return this.least !== undefined
	}

	// The room the notes take depends on where the row ends.
	get unsettled(): boolean {
		return this.least !== undefined || this.added.some(note => note.limit === Infinity)
	}

	mark(): number {
		return this.sink.mark()
	}

	rollback(mark: number): void {
		this.sink.rollback(mark)

		while (this.added.length > 0 && (this.added[this.added.length - 1]?.mark ?? 0) >= mark) this.added.pop()

		if (!this.sink.split) this.least = undefined
	}

	add(story: number, lineBottom: number, limit: number, force: boolean): boolean {
		const note = { story, lineBottom, limit, force, mark: this.sink.mark() }

		if (!this.take(note, lineBottom, limit)) return false

		this.added.push(note)

		return true
	}

	// Places the row's notes under the row's `bottom`, on a page whose text area ends at `limit`. False when they do
	// not even start there: they stay as they were added.
	settle(bottom: number, limit: number): boolean {
		return this.place(() => this.added.every(note => this.take(note, bottom, limit)))
	}

	// The same for a row that splits, wherever that is under `top`: a note whose reference's line is placed stays under
	// that line, only those counted whole until now may start under `top`.
	settleSplit(top: number, limit: number): boolean {
		return this.place(() =>
			this.added.every(note => (note.limit === Infinity ? this.take(note, top, limit) : this.take(note, note.lineBottom, note.limit)))
		)
	}

	private place(notes: () => boolean): boolean {
		this.restart()

		if (notes()) return true

		this.restart()

		for (const note of this.added) this.take(note, note.lineBottom, note.limit)

		return false
	}

	private restart(): void {
		this.sink.rollback(this.start)

		if (!this.sink.split) this.least = undefined
	}

	private take(note: RowNote, bottom: number, limit: number): boolean {
		const sink = this.sink
		const lineBottom = Math.max(bottom, this.floor)

		// The line stays wherever it is, and its note with it.
		if (limit === Infinity) return sink.add(note.story, lineBottom, limit, true)

		const mark = sink.mark()
		const before = sink.reserved
		const full = sink.split

		if (!sink.add(note.story, lineBottom, limit, false)) {
			if (!note.force) return false

			sink.rollback(mark)

			return sink.add(note.story, lineBottom, limit, true)
		}

		if (!full && sink.split)
			this.least = Math.max(before, sink instanceof RowNotes ? sink.reserved : this.leastRoom(note.story, mark, lineBottom, limit))

		return true
	}

	// The room above `limit` a note that goes on on the next page needs to start: how far down the page a line
	// referring to it may end.
	private leastRoom(story: number, mark: number, lineBottom: number, limit: number): number {
		const sink = this.sink
		let low = lineBottom
		let high = limit

		while (high - low > PRECISION) {
			const middle = (low + high) / 2

			sink.rollback(mark)

			if (sink.add(story, middle, limit, false)) low = middle
			else high = middle
		}

		sink.rollback(mark)
		sink.add(story, lineBottom, limit, false)

		return limit - low
	}
}
