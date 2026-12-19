import { decodeChars, i16, u16, u32, u8 } from "./biff"
import type { XlsGlobals } from "./workbook"

// The records of an .xlsb part ([MS-XLSB] §2.1.4): a record type and a size, each a 7-bit variable-length integer of at
// most 2 and 4 bytes, then that many bytes of data. The reader walks one part's bytes in place: a record's data is
// `start` to `end` of `bytes`, so no record is copied.

export class XlsbRecords {
	readonly bytes: Uint8Array
	private at = 0
	id = -1
	start = 0
	end = 0

	constructor(bytes: Uint8Array) {
		this.bytes = bytes
	}

	// Moves to the next record; false at the end of the part or at a record cut short.
	next(): boolean {
		const bytes = this.bytes
		let at = this.at
		let id = 0
		let size = 0

		for (let k = 0; ; k++) {
			if (k >= 2 || at >= bytes.length) return false

			const byte = bytes[at++] ?? 0

			id |= (byte & 0x7f) << (7 * k)

			if ((byte & 0x80) === 0) break
		}

		for (let k = 0; ; k++) {
			if (k >= 4 || at >= bytes.length) return false

			const byte = bytes[at++] ?? 0

			size += (byte & 0x7f) * 2 ** (7 * k)

			if ((byte & 0x80) === 0) break
		}

		if (at + size > bytes.length) return false

		this.id = id
		this.start = at
		this.end = at + size
		this.at = at + size

		return true
	}

	get size(): number {
		return this.end - this.start
	}

	u8(offset: number): number {
		return this.start + offset < this.end ? u8(this.bytes, this.start + offset) : 0
	}

	u16(offset: number): number {
		return this.start + offset + 2 <= this.end ? u16(this.bytes, this.start + offset) : 0
	}

	u32(offset: number): number {
		return this.start + offset + 4 <= this.end ? u32(this.bytes, this.start + offset) : 0
	}

	// This record's data, as a copy-free view.
	data(): Uint8Array {
		return this.bytes.subarray(this.start, this.end)
	}
}

// An XLWideString (§2.5.169) at `at` in `data`: a 4-byte count and that many UTF-16 characters. Null for an
// XLNullableWideString's null (count 0xFFFFFFFF); undefined when it does not fit before `end`.
export function wideString(
	data: Uint8Array,
	at: number,
	end: number = data.length
): { readonly text: string | null; readonly next: number } | undefined {
	if (at + 4 > end) return undefined

	const count = u32(data, at)

	if (count === 0xffffffff) return { text: null, next: at + 4 }
	if (count > (end - at - 4) / 2) return undefined

	return { text: decodeChars(data, at + 4, count, true), next: at + 4 + count * 2 }
}

// A run of a RichStr: from character `from` on, font `font`.
export interface XlsbRichString {
	readonly text: string
	readonly runs: readonly { readonly from: number; readonly font: number }[] | null
	readonly next: number
}

// A RichStr (§2.5.122) at `at`: flags, the string, its formatting runs (StrRun, §2.5.144); phonetic data is skipped.
export function richString(data: Uint8Array, at: number, end: number = data.length): XlsbRichString | undefined {
	if (at >= end) return undefined

	const flags = u8(data, at)
	const str = wideString(data, at + 1, end)

	if (str === undefined) return undefined

	let next = str.next
	let runs: { readonly from: number; readonly font: number }[] | null = null

	if ((flags & 0x01) !== 0 && next + 4 <= end) {
		const count = u32(data, next)

		next += 4

		if (count > 0 && count <= (end - next) / 4) {
			runs = []

			for (let k = 0; k < count; k++) runs.push({ from: u16(data, next + k * 4), font: u16(data, next + k * 4 + 2) })

			next += count * 4
		}
	}

	return { text: str.text ?? "", runs, next }
}

// The automatic color: no palette entry, so it writes as automatic (a border's) or nothing.
const AUTO_COLOR = 0x7fff

// A BrtColor (§2.4.337) at `at` as an icv XlsGlobals writes: a palette index, or an extended color for a theme
// color, an RGB or a tinted one.
export function brtColor(globals: XlsGlobals, data: Uint8Array, at: number): number {
	const type = u8(data, at) >> 1
	const index = u8(data, at + 1)
	const shade = i16(data, at + 2)
	// nTintAndShade: 32767 is all the way to white, -32767 all the way to black.
	const tint = shade === 0 ? "" : ` tint="${String(Math.max(-1, shade / 32767))}"`

	switch (type) {
		case 1:
			return tint === "" ? index : globals.extendedColor(`indexed="${String(index)}"${tint}`)
		case 2: {
			const rgb = ((u8(data, at + 4) << 16) | (u8(data, at + 5) << 8) | u8(data, at + 6)).toString(16).toUpperCase().padStart(6, "0")

			return globals.extendedColor(`rgb="FF${rgb}"${tint}`)
		}
		case 3:
			return globals.extendedColor(`theme="${String(index)}"${tint}`)
		default:
			return AUTO_COLOR
	}
}

// An UncheckedRfX (§2.5.154) at `at`: first row, last row, first column, last column.
export function rfx(data: Uint8Array, at: number): { firstRow: number; lastRow: number; firstCol: number; lastCol: number } {
	return { firstRow: u32(data, at), lastRow: u32(data, at + 4), firstCol: u32(data, at + 8), lastCol: u32(data, at + 12) }
}
