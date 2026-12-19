import type { Bytes } from "./bytes"
import { corrupt } from "./errors"
import { bte6Pages, translateGrpprl } from "./word6"

// [MS-DOC] §2.8.5 PlcBteChpx / §2.8.6 PlcBtePapx → §2.9.33 ChpxFkp / §2.9.174 PapxFkp (512-byte pages in the
// WordDocument stream), flattened into one sorted list of fc ranges per kind.

const PAGE = 512

// fc ranges [fcStart, fcEnd) in WordDocument bytes, each with the location of its grpprl (Chpx) or GrpPrlAndIstd
// (PapxInFkp) in `data`; length 0 means no properties (Chpx offset 0).
export interface FkpRuns {
	// The WordDocument stream, or for Word 6/95 the FKPs' grpprls translated to Word 97 sprms.
	readonly data: Uint8Array
	readonly fcStart: Uint32Array
	readonly fcEnd: Uint32Array
	readonly at: Uint32Array
	readonly length: Uint16Array
	readonly count: number
}

interface Bte {
	readonly pns: number[]
}

// Word 6/95 FKPs: 16-bit page numbers in the PlcfBte (cpnBte pages in all), 7-byte BxPaps, and PapxInFkp sizes of
// 2 * cw bytes; their grpprls are translated.
export interface Fkp6 {
	readonly pnFirst: number
	readonly cpnBte: number
}

function readBte(table: Bytes, fc: number, lcb: number, word: Bytes, word6: Fkp6 | undefined): Bte {
	if (lcb === 0 && word6 === undefined) return { pns: [] }

	const pages = Math.floor(word.length / PAGE)
	const stored = word6 === undefined ? undefined : bte6Pages(table, fc, lcb, word6.pnFirst, word6.cpnBte)

	if (stored === undefined && (lcb < 4 || (lcb - 4) % 8 !== 0 || !table.has(fc, lcb))) throw corrupt("PlcBte size is invalid")

	const count = stored?.length ?? (lcb - 4) / 8
	const pnAt = fc + 4 * (count + 1)
	const seen = new Set<number>()
	const pns: number[] = []

	for (let k = 0; k < count; k++) {
		const pn = stored === undefined ? table.u32(pnAt + 4 * k) & 0x3fffff : (stored[k] ?? 0)

		// A page used twice adds nothing; a page past the stream is skipped (its text keeps default properties).
		if (pn >= pages || seen.has(pn)) continue

		seen.add(pn)
		pns.push(pn)
	}

	return { pns }
}

class RunBuilder {
	fcStart: number[] = []
	fcEnd: number[] = []
	at: number[] = []
	length: number[] = []
	private readonly word: Uint8Array
	// Word 6/95: translated grpprls, each once (runs share them), with a 2-byte prefix (the istd) kept as is.
	private readonly translated: Map<number, readonly [number, number]> | undefined
	private readonly arena: number[] = []

	constructor(word: Uint8Array, word6: boolean) {
		this.word = word
		this.translated = word6 ? new Map() : undefined
	}

	push(start: number, end: number, at: number, length: number, prefix = 0): void {
		if (end <= start) return

		let where = at
		let size = length

		if (this.translated !== undefined && length > 0) {
			const known = this.translated.get(at)

			if (known === undefined) {
				const grpprl = translateGrpprl(this.word, at + prefix, at + length)

				where = this.arena.length
				size = prefix + grpprl.length

				for (let k = 0; k < prefix; k++) this.arena.push(this.word[at + k] ?? 0)
				for (const byte of grpprl) this.arena.push(byte)

				this.translated.set(at, [where, size])
			} else {
				where = known[0]
				size = known[1]
			}
		}

		this.fcStart.push(start)
		this.fcEnd.push(end)
		this.at.push(where)
		this.length.push(size)
	}

	build(): FkpRuns {
		const count = this.fcStart.length
		const order = Array.from({ length: count }, (_, k) => k)
		let sorted = true

		for (let k = 1; k < count && sorted; k++) sorted = (this.fcStart[k] ?? 0) >= (this.fcStart[k - 1] ?? 0)

		if (!sorted) order.sort((a, b) => (this.fcStart[a] ?? 0) - (this.fcStart[b] ?? 0))

		const fcStart = new Uint32Array(count)
		const fcEnd = new Uint32Array(count)
		const at = new Uint32Array(count)
		const length = new Uint16Array(count)
		let kept = 0
		let reached = 0

		// Overlapping ranges (only in damaged files) are clipped so the runs stay disjoint and every lookup linear.
		for (const source of order) {
			const start = Math.max(this.fcStart[source] ?? 0, reached)
			const end = this.fcEnd[source] ?? 0

			if (end <= start) continue

			fcStart[kept] = start
			fcEnd[kept] = end
			at[kept] = this.at[source] ?? 0
			length[kept] = this.length[source] ?? 0
			reached = end
			kept++
		}

		return { data: this.translated === undefined ? this.word : Uint8Array.from(this.arena), fcStart, fcEnd, at, length, count: kept }
	}
}

export function readChpxRuns(word: Bytes, table: Bytes, fc: number, lcb: number, word6?: Fkp6): FkpRuns {
	const builder = new RunBuilder(word.data, word6 !== undefined)

	for (const pn of readBte(table, fc, lcb, word, word6).pns) {
		const page = pn * PAGE
		const crun = word.u8(page + PAGE - 1)

		// crun is 1..0x65 (§2.9.33); rgfc and rgb must fit before the count byte.
		if (crun === 0 || 4 * (crun + 1) + crun > PAGE - 1) continue

		for (let k = 0; k < crun; k++) {
			const start = word.u32(page + 4 * k)
			const end = word.u32(page + 4 * (k + 1))
			const offset = word.u8(page + 4 * (crun + 1) + k) * 2

			if (offset === 0) {
				builder.push(start, end, 0, 0)
				continue
			}

			const cb = word.u8(page + offset)

			builder.push(start, end, page + offset + 1, offset + 1 + cb <= PAGE - 1 ? cb : 0)
		}
	}

	return builder.build()
}

export function readPapxRuns(word: Bytes, table: Bytes, fc: number, lcb: number, word6?: Fkp6): FkpRuns {
	const builder = new RunBuilder(word.data, word6 !== undefined)
	const bx = word6 === undefined ? 13 : 7

	for (const pn of readBte(table, fc, lcb, word, word6).pns) {
		const page = pn * PAGE
		const cpara = word.u8(page + PAGE - 1)

		// cpara is 1..0x1D; each BxPap is 13 bytes (§2.9.174).
		if (cpara === 0 || 4 * (cpara + 1) + bx * cpara > PAGE - 1) continue

		for (let k = 0; k < cpara; k++) {
			const start = word.u32(page + 4 * k)
			const end = word.u32(page + 4 * (k + 1))
			const offset = word.u8(page + 4 * (cpara + 1) + bx * k) * 2

			if (offset === 0) {
				builder.push(start, end, 0, 0)
				continue
			}

			// PapxInFkp (§2.9.175): cb, or 0 then cb'; the GrpPrlAndIstd is 2*cb-1 or 2*cb' bytes (Word 6: 2*cb).
			const cb = word.u8(page + offset)
			let at = page + offset + 1
			let size = word6 === undefined ? 2 * cb - 1 : 2 * cb

			if (cb === 0 && word6 === undefined) {
				size = 2 * word.u8(at)
				at++
			}

			builder.push(start, end, at, size >= 2 && at + size <= page + PAGE - 1 ? size : 0, 2)
		}
	}

	return builder.build()
}

// Index of the last run with fcStart <= fc, or -1.
export function runAtOrBefore(runs: FkpRuns, fc: number): number {
	let low = 0
	let high = runs.count - 1

	if (high < 0 || (runs.fcStart[0] ?? 0) > fc) return -1

	while (low < high) {
		const middle = (low + high + 1) >> 1

		if ((runs.fcStart[middle] ?? 0) <= fc) low = middle
		else high = middle - 1
	}

	return low
}

// The run covering fc, or -1.
export function runCovering(runs: FkpRuns, fc: number): number {
	const k = runAtOrBefore(runs, fc)

	return k >= 0 && fc < (runs.fcEnd[k] ?? 0) ? k : -1
}
