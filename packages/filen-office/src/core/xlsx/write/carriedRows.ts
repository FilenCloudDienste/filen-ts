// The decoded source rows of the cells pastes, sorts and sheet copies carried, held while the rows those cells went to
// are written. Most are read for one written row only: past CARRIED_ROWS_CELLS cells, a row the last written one did
// not read is dropped. A transposed block reads all its source rows for each row written, so they stay; a dropped row
// that is read again after all is decoded once more, then kept.

export const CARRIED_ROWS_CELLS = 8192

interface HeldRow<T> {
	readonly row: T
	// The written row it was last read for.
	target: number
}

export class CarriedRows<T extends { readonly cells: readonly unknown[] }> {
	private readonly held = new Map<string, HeldRow<T>>()
	// Rows dropped before: null until read again.
	private readonly dropped = new Map<string, T | null>()
	private target = -1
	private cells = 0

	// The cells of the rows held.
	get heldCells(): number {
		return this.cells
	}

	// The source row `key` names, for a cell of written row `target` (all of a target's reads follow one another).
	read(key: string, target: number, decode: () => T): T {
		if (target !== this.target) {
			if (this.cells > CARRIED_ROWS_CELLS) this.drop()

			this.target = target
		}

		const held = this.held.get(key)

		if (held !== undefined) {
			held.target = target

			return held.row
		}

		const again = this.dropped.get(key)

		if (again !== undefined && again !== null) return again

		const row = decode()

		if (again === null) this.dropped.set(key, row)
		else this.held.set(key, { row, target })

		this.cells += row.cells.length

		return row
	}

	// Drops the rows the last target did not read.
	private drop(): void {
		for (const [key, { row, target }] of this.held) {
			if (target === this.target) continue

			this.held.delete(key)
			this.dropped.set(key, null)
			this.cells -= row.cells.length
		}
	}
}
