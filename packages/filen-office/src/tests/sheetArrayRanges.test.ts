import { describe, expect, it } from "vitest"
import type { SheetRange } from "../core/sheet/protocol"
import { arrayRangeOwners, arrayRangesOverlap, insideArrayRanges } from "../core/xlsx/edit/cells"

// The range holding each written cell, by a scan of every range per cell.
function scanOwners(ranges: readonly SheetRange[], rows: ArrayLike<number>, cols: ArrayLike<number>, skip?: Uint8Array): number[] {
	return Array.from({ length: rows.length }, (_, i) => {
		if (skip?.[i] === 1) return -1

		const row = rows[i] ?? 0
		const col = cols[i] ?? 0

		return ranges.findIndex(range => row >= range.startRow && row <= range.endRow && col >= range.startCol && col <= range.endCol)
	})
}

// A deterministic pseudo-random sequence, so a failure reproduces.
function random(seed: number): () => number {
	let state = seed

	return () => {
		state = (state * 1103515245 + 12345) % 2147483648

		return state / 2147483648
	}
}

describe("arrayRangeOwners", () => {
	it("matches a scan for tall, wide, square and single-cell ranges, duplicates, misses and skipped cells", () => {
		const next = random(7)
		// Separate ranges: a grid of 8 x 8 blocks, each holding one range of a random shape inside it.
		const ranges: SheetRange[] = []

		for (let blockRow = 0; blockRow < 12; blockRow++)
			for (let blockCol = 0; blockCol < 12; blockCol++) {
				if (next() < 0.2) continue

				const startRow = blockRow * 8 + Math.floor(next() * 4)
				const startCol = blockCol * 8 + Math.floor(next() * 4)

				ranges.push({
					startRow,
					startCol,
					endRow: startRow + Math.floor(next() * 4),
					endCol: startCol + Math.floor(next() * 4)
				})
			}

		// Ranges handed over in no particular order.
		ranges.reverse()

		const count = 5000
		const rows = Uint32Array.from({ length: count }, () => Math.floor(next() * 100))
		const cols = Uint16Array.from({ length: count }, () => Math.floor(next() * 100))
		const skip = Uint8Array.from({ length: count }, () => (next() < 0.1 ? 1 : 0))

		expect([...arrayRangeOwners(ranges, rows, cols)]).toEqual(scanOwners(ranges, rows, cols))
		expect([...arrayRangeOwners(ranges, rows, cols, skip)]).toEqual(scanOwners(ranges, rows, cols, skip))
	})

	it("finds nothing for a write beside the ranges' columns and rows", () => {
		const ranges: SheetRange[] = [
			{ startRow: 0, startCol: 1, endRow: 999, endCol: 1 },
			{ startRow: 5, startCol: 3, endRow: 5, endCol: 900 }
		]
		const rows = Uint32Array.from({ length: 1000 }, (_, i) => i)
		const cols = new Uint16Array(1000)

		expect(arrayRangeOwners(ranges, rows, cols).every(owner => owner === -1)).toBe(true)
		expect([...arrayRangeOwners(ranges, [5, 5, 5, 4], [2, 3, 900, 3])]).toEqual([-1, 1, 1, -1])
	})

	it("indexes tall one-column arrays against a long write down another column by the cells, not the rows", () => {
		// Each written row once per range would be 1,000 x 200,000 steps; by the cells it is one pass.
		const ranges: SheetRange[] = Array.from({ length: 1000 }, (_, i) => ({
			startRow: 0,
			startCol: i + 1,
			endRow: 199_999,
			endCol: i + 1
		}))
		const rows = Uint32Array.from({ length: 200_000 }, (_, i) => i)
		const cols = new Uint16Array(200_000)

		cols[7] = 500

		const owners = arrayRangeOwners(ranges, rows, cols)

		expect(owners[7]).toBe(499)
		expect(owners.filter(owner => owner !== -1).length).toBe(1)
	})
})

// Whether two ranges share a cell.
function meet(a: SheetRange, b: SheetRange): boolean {
	return a.startRow <= b.endRow && b.startRow <= a.endRow && a.startCol <= b.endCol && b.startCol <= a.endCol
}

describe("overlapping array ranges", () => {
	it("finds a nested range and a tall range crossing a wide one", () => {
		const nested: SheetRange[] = [
			{ startRow: 0, startCol: 1, endRow: 30, endCol: 1 },
			{ startRow: 5, startCol: 1, endRow: 10, endCol: 1 }
		]
		const tall: SheetRange = { startRow: 0, startCol: 4, endRow: 20, endCol: 4 }
		const crossing: SheetRange[] = [tall, { startRow: 8, startCol: 0, endRow: 8, endCol: 9 }]

		expect(arrayRangesOverlap(nested)).toBe(true)
		expect(arrayRangesOverlap([...nested].reverse())).toBe(true)
		expect(arrayRangesOverlap(crossing)).toBe(true)
		expect(arrayRangesOverlap([tall, { startRow: 21, startCol: 4, endRow: 22, endCol: 4 }])).toBe(false)
		// A write into the outer range below the inner one lies inside a range all the same.
		expect([...insideArrayRanges(nested, [20, 7, 40], [1, 1, 1])]).toEqual([1, 1, 0])
	})

	it("covers ranges up to the sheet's last column and cells past the ranges' columns", () => {
		const edge: SheetRange = { startRow: 0, startCol: 16_383, endRow: 4, endCol: 16_383 }
		const last: SheetRange[] = [edge, { startRow: 3, startCol: 16_380, endRow: 3, endCol: 16_383 }]

		expect(arrayRangesOverlap(last)).toBe(true)
		expect(arrayRangesOverlap([edge, { startRow: 5, startCol: 16_383, endRow: 6, endCol: 16_383 }])).toBe(false)
		expect([...insideArrayRanges(last, [2, 3, 3, 9], [16_383, 16_380, 16_379, 16_383])]).toEqual([1, 1, 0, 0])

		const narrow: SheetRange[] = [
			{ startRow: 0, startCol: 0, endRow: 9, endCol: 2 },
			{ startRow: 5, startCol: 2, endRow: 6, endCol: 2 }
		]

		expect([...insideArrayRanges(narrow, [5, 5, 0], [2, 3, 16_383])]).toEqual([1, 0, 0])
	})

	it("matches a pairwise check and a scan for random ranges that may overlap", () => {
		const next = random(11)

		for (let round = 0; round < 40; round++) {
			const ranges: SheetRange[] = Array.from({ length: 1 + Math.floor(next() * 12) }, () => {
				const startRow = Math.floor(next() * 60)
				const startCol = Math.floor(next() * 60)

				return {
					startRow,
					startCol,
					endRow: startRow + Math.floor(next() * 10),
					endCol: startCol + Math.floor(next() * 10)
				}
			})
			const pairwise = ranges.some((a, i) => ranges.some((b, j) => i < j && meet(a, b)))
			const rows = Uint32Array.from({ length: 500 }, () => Math.floor(next() * 80))
			const cols = Uint16Array.from({ length: 500 }, () => Math.floor(next() * 80))

			expect(arrayRangesOverlap(ranges)).toBe(pairwise)
			expect([...insideArrayRanges(ranges, rows, cols)]).toEqual(
				Array.from(rows, (row, i) => (scanOwners(ranges, [row], [cols[i] ?? 0])[0] === -1 ? 0 : 1))
			)

			// Without overlaps, the index agrees with a scan.
			if (!pairwise) expect([...arrayRangeOwners(ranges, rows, cols)]).toEqual(scanOwners(ranges, rows, cols))
		}
	})
})
