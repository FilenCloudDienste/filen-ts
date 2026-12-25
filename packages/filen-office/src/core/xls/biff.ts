// BIFF8 records ([MS-XLS] §2.1.4): a 2-byte type, a 2-byte size and that many bytes of data. A record longer than
// 8224 bytes goes on in Continue records (§2.4.58), which are joined to it here for the records read past their
// first piece; `breaks` keeps where each began, because a string whose characters cross one restarts with a new flag
// byte (§2.5.293, §2.5.294). Any other record (drawing data above all, which is not read) keeps its first piece alone.

export const CONTINUE = 0x003c

// The records whose Continue records are joined: those read whole that can outgrow one record.
const JOINED = new Set([
	// FORMULA, NAME, HEADER, FOOTER, EXTERNSHEET, EXTERNNAME, FONT, MERGEDCELLS
	0x0006, 0x0018, 0x0014, 0x0015, 0x0017, 0x0023, 0x0031, 0x00e5,
	// BOUNDSHEET, SST, LABEL, RSTRING, STRING, ARRAY, FORMAT, SHRFMLA
	0x0085, 0x00fc, 0x0204, 0x00d6, 0x0207, 0x0221, 0x041e, 0x04bc,
	// TXO, HLINK, NOTE, HORIZONTALPAGEBREAKS, VERTICALPAGEBREAKS
	0x01b6, 0x01b8, 0x001c, 0x001b, 0x001a
])

export interface BiffRecord {
	readonly id: number
	readonly data: Uint8Array
	// Offsets into `data` where a Continue record's data begins.
	readonly breaks: readonly number[]
	// Where the record starts in its stream, and where it and its Continue records end by their sizes (past the end of a
	// stream that was cut off).
	readonly offset: number
	readonly end: number
}

const NO_BREAKS: readonly number[] = []

// The records of `stream` from `start` on, Continue records joined to the record they continue where it is read whole
// and skipped otherwise.
export function* biffRecords(stream: Uint8Array, start: number): Generator<BiffRecord> {
	let at = start

	while (at + 4 <= stream.length) {
		const offset = at
		const id = u16(stream, at)
		let size = u16(stream, at + 2)
		let end = Math.min(at + 4 + size, stream.length)
		let data = stream.subarray(at + 4, end)

		at = at + 4 + size

		if (!JOINED.has(id)) {
			while (at + 4 <= stream.length && u16(stream, at) === CONTINUE) at += 4 + u16(stream, at + 2)

			yield { id, data, breaks: NO_BREAKS, offset, end: at }
		} else if (at + 4 <= stream.length && u16(stream, at) === CONTINUE) {
			const pieces: Uint8Array[] = [data]
			const breaks: number[] = []
			let length = data.length

			while (at + 4 <= stream.length && u16(stream, at) === CONTINUE) {
				size = u16(stream, at + 2)
				end = Math.min(at + 4 + size, stream.length)
				breaks.push(length)
				pieces.push(stream.subarray(at + 4, end))
				length += end - (at + 4)
				at += 4 + size
			}

			data = new Uint8Array(length)

			let put = 0

			for (const piece of pieces) {
				data.set(piece, put)
				put += piece.length
			}

			yield { id, data, breaks, offset, end: at }
		} else {
			yield { id, data, breaks: NO_BREAKS, offset, end: at }
		}
	}
}

export function u8(bytes: Uint8Array, at: number): number {
	return bytes[at] ?? 0
}

export function u16(bytes: Uint8Array, at: number): number {
	return (bytes[at] ?? 0) | ((bytes[at + 1] ?? 0) << 8)
}

export function i16(bytes: Uint8Array, at: number): number {
	const value = u16(bytes, at)

	return value >= 0x8000 ? value - 0x10000 : value
}

export function u32(bytes: Uint8Array, at: number): number {
	return (u16(bytes, at) | (u16(bytes, at + 2) << 16)) >>> 0
}

export function i32(bytes: Uint8Array, at: number): number {
	return u32(bytes, at) | 0
}

export function f64(bytes: Uint8Array, at: number): number {
	if (at + 8 > bytes.length) return 0

	return new DataView(bytes.buffer, bytes.byteOffset + at, 8).getFloat64(0, true)
}

// An RkNumber (§2.5.217): a 30-bit integer or the high 30 bits of a double, divided by 100 when fX100 is set.
export function rkNumber(rk: number): number {
	let value: number

	if ((rk & 2) !== 0) {
		value = rk >> 2
	} else {
		const bytes = new Uint8Array(8)
		const view = new DataView(bytes.buffer)

		view.setUint32(4, (rk & 0xfffffffc) >>> 0, true)
		value = view.getFloat64(0, true)
	}

	return (rk & 1) !== 0 ? value / 100 : value
}

// Characters of a BIFF string: 1 byte each (the low byte of UTF-16) or 2 bytes each.
export function decodeChars(bytes: Uint8Array, from: number, count: number, wide: boolean): string {
	let out = ""
	const step = 0x2000

	for (let k = 0; k < count; k += step) {
		const n = Math.min(step, count - k)
		const codes = new Array<number>(n)

		for (let j = 0; j < n; j++) codes[j] = wide ? u16(bytes, from + (k + j) * 2) : u8(bytes, from + k + j)

		out += String.fromCharCode(...codes)
	}

	return out
}

// A cursor over one record's data that knows where Continue records began.
export class BiffCursor {
	readonly data: Uint8Array
	private readonly breaks: readonly number[]
	// The first break at or past `at` when chars() last ran: a cursor that only moves forward resumes the scan there,
	// so reading a whole shared string table stays linear in its breaks.
	private nextBreak = 0
	at: number

	constructor(record: { readonly data: Uint8Array; readonly breaks: readonly number[] }, at: number = 0) {
		this.data = record.data
		this.breaks = record.breaks
		this.at = at
	}

	get left(): number {
		return this.data.length - this.at
	}

	u8(): number {
		return u8(this.data, this.at++)
	}

	u16(): number {
		const value = u16(this.data, this.at)

		this.at += 2

		return value
	}

	u32(): number {
		const value = u32(this.data, this.at)

		this.at += 4

		return value
	}

	f64(): number {
		const value = f64(this.data, this.at)

		this.at += 8

		return value
	}

	skip(count: number): void {
		this.at += count
	}

	// `count` characters, `wide` as the string's flag byte says; where they cross into a Continue record, that record
	// starts with a flag byte of its own.
	chars(count: number, wide: boolean): string {
		let out = ""
		let left = count
		let k = this.breakIndex()

		while (left > 0 && this.at < this.data.length) {
			if (this.breaks[k] === this.at) {
				wide = (this.u8() & 1) !== 0
				k++
			}

			const end = this.breaks[k] ?? this.data.length
			const fit = Math.max(0, Math.min(left, Math.floor((end - this.at) / (wide ? 2 : 1))))

			if (fit === 0) {
				// Half a character before a break: not a string Excel writes.
				this.at = end

				continue
			}

			out += decodeChars(this.data, this.at, fit, wide)
			this.at += fit * (wide ? 2 : 1)
			left -= fit
		}

		this.nextBreak = k

		return out
	}

	// The index of the first break at or past `at`: forward from the last one, or a binary search once `at` has
	// been moved back before it.
	private breakIndex(): number {
		const breaks = this.breaks
		let k = this.nextBreak

		if (k > 0 && (breaks[k - 1] ?? 0) >= this.at) {
			let low = 0
			let high = k - 1

			while (low < high) {
				const mid = (low + high) >>> 1

				if ((breaks[mid] ?? 0) < this.at) low = mid + 1
				else high = mid
			}

			return low
		}

		while (k < breaks.length && (breaks[k] ?? 0) < this.at) k++

		return k
	}

	// XLUnicodeString (§2.5.294): a 2-byte count, a flag byte, the characters.
	string16(): string {
		const count = this.u16()

		return this.chars(count, (this.u8() & 1) !== 0)
	}

	// ShortXLUnicodeString (§2.5.240): a 1-byte count, a flag byte, the characters.
	string8(): string {
		const count = this.u8()

		return this.chars(count, (this.u8() & 1) !== 0)
	}
}

// One formatted run of a rich string: from character `from` on, font `font` (an index into the FONT records).
export interface BiffRun {
	readonly from: number
	readonly font: number
}

export interface BiffRichString {
	readonly text: string
	readonly runs: readonly BiffRun[] | null
}

// XLUnicodeRichExtendedString (§2.5.293): count, flags, [run count], [phonetic size], characters, runs, phonetic data.
export function richString(cursor: BiffCursor): BiffRichString {
	const count = cursor.u16()
	const flags = cursor.u8()
	const runCount = (flags & 0x08) !== 0 ? cursor.u16() : 0
	const extSize = (flags & 0x04) !== 0 ? cursor.u32() : 0
	const text = cursor.chars(count, (flags & 1) !== 0)
	let runs: BiffRun[] | null = null

	if (runCount > 0) {
		runs = []

		for (let k = 0; k < runCount && cursor.left >= 4; k++) runs.push({ from: cursor.u16(), font: cursor.u16() })
	}

	cursor.skip(extSize)

	return { text, runs }
}
