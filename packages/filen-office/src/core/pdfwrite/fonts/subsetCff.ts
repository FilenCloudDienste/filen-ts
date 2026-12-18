import type { SfntFont } from "../../fonts/sfnt"
import { assembleSfnt, EMPTY_CMAP, post3 } from "./subset"

// CFF subsetting for PDF embedding (ISO 32000-1 §9.9; CFF: Adobe TN 5176, Type 2 charstrings: TN 5177). Glyph
// ids stay as they are, since the content stream's codes are glyph ids (a CIDFontType0 without CIDToGIDMap): the
// CharStrings INDEX keeps one entry per glyph, an unused glyph's charstring becoming a bare endchar. The local and
// global subroutines the used glyphs call keep their place in their INDEX; the others become a bare return. The
// program goes back into an OpenType wrapper (FontFile3 /OpenType) with only the tables a viewer reads: no layout
// tables, a cmap without mappings and post without glyph names.
//
// Name-keyed CFF only (CID-keyed faces draw with their substitute). Anything outside what is understood here (a
// CFF2 table, several fonts in one CFF, seac accents, the deprecated arithmetic and storage operators, a malformed
// structure) gives undefined: the face is then embedded whole, as before.

const KEEP = ["head", "hhea", "hmtx", "maxp", "name", "OS/2"]
const SFNT_CFF = 0x4f54544f

// Top DICT operators.
const OP_CHARSET = 15
const OP_ENCODING = 16
const OP_CHARSTRINGS = 17
const OP_PRIVATE = 18
const OP_CHARSTRING_TYPE = 1206
const OP_ROS = 1230
const OP_FDARRAY = 1236
const OP_FDSELECT = 1237
// Private DICT.
const OP_SUBRS = 19

// Type 2 charstring operators.
const CS_HSTEM = 1
const CS_VSTEM = 3
const CS_CALLSUBR = 10
const CS_RETURN = 11
const CS_ESCAPE = 12
const CS_ENDCHAR = 14
const CS_HSTEMHM = 18
const CS_HINTMASK = 19
const CS_CNTRMASK = 20
const CS_VSTEMHM = 23
const CS_SHORTINT = 28
const CS_CALLGSUBR = 29
// Escaped: dotsection (deprecated, a no-op) and the four flex operators.
const CS_DOTSECTION = 0
const CS_FLEX_FIRST = 34
const CS_FLEX_LAST = 37
// Path operators (rmoveto, hmoveto, vmoveto, the line and curve operators): they only clear the stack here.
const PATH_OPERATORS = new Set([4, 5, 6, 7, 8, 21, 22, 24, 25, 26, 27, 30, 31])
// TN 5177 Appendix B.
const MAX_STACK = 48
const MAX_SUBR_DEPTH = 10
// Charstring bytes interpreted for the whole font, a bound on hostile subroutine fan-out: a floor plus a multiple of the
// table's size, which an unsubroutinized copy of every glyph stays well within.
const MIN_STEPS = 1 << 20
const STEPS_PER_BYTE = 8

const ENDCHAR = Uint8Array.of(CS_ENDCHAR)
const RETURN = Uint8Array.of(CS_RETURN)

class Unsupported extends Error {}

interface Index {
	// Absolute [start, end) of each item: item k is offsets[k] to offsets[k + 1].
	readonly offsets: Uint32Array
	readonly start: number
	readonly end: number
}

interface DictEntry {
	readonly op: number
	readonly operands: readonly number[]
	readonly start: number
	readonly end: number
}

// `used` has one byte per glyph id (1: used); glyph 0 is always kept. Undefined when the face is not subset here.
export function subsetCff(font: SfntFont, used: Uint8Array): Uint8Array | undefined {
	const range = font.table("CFF ")

	if (range === undefined || font.table("CFF2") !== undefined) return undefined

	try {
		const cff = subsetCffTable(font.bytes.subarray(range.offset, range.offset + range.length), used)
		const tables = [
			{ tag: "CFF ", data: cff },
			{ tag: "cmap", data: EMPTY_CMAP },
			{ tag: "post", data: post3(tableBytes(font, "post")) }
		]

		for (const tag of KEEP) {
			const data = tableBytes(font, tag)

			if (data === undefined) continue

			if (tag === "head") {
				const head = data.slice()

				// checkSumAdjustment, recomputed when the font is assembled.
				new DataView(head.buffer).setUint32(8, 0)
				tables.push({ tag, data: head })
			} else {
				tables.push({ tag, data })
			}
		}

		return assembleSfnt(tables, SFNT_CFF)
	} catch (error) {
		if (error instanceof Unsupported) return undefined

		throw error
	}
}

function tableBytes(font: SfntFont, tag: string): Uint8Array | undefined {
	const range = font.table(tag)

	return range === undefined ? undefined : font.bytes.subarray(range.offset, range.offset + range.length)
}

// The CFF table with the unused charstrings and subroutines emptied.
export function subsetCffTable(data: Uint8Array, used: Uint8Array): Uint8Array {
	if (data.length < 4 || data[0] !== 1) throw new Unsupported("Not a CFF version 1 table")

	const headerSize = data[2] ?? 0

	if (headerSize < 4) throw new Unsupported("Bad CFF header")

	const names = readIndex(data, headerSize)
	const topDicts = readIndex(data, names.end)

	if (topDicts.offsets.length !== 2) throw new Unsupported("Not one font in the CFF")

	const strings = readIndex(data, topDicts.end)
	const globalSubrs = readIndex(data, strings.end)
	const top = readDict(data, topDicts.offsets[0] ?? 0, topDicts.offsets[1] ?? 0)
	const operand = (op: number, index: number = 0): number | undefined => top.find(entry => entry.op === op)?.operands[index]

	if (top.some(entry => entry.op === OP_ROS || entry.op === OP_FDARRAY || entry.op === OP_FDSELECT))
		throw new Unsupported("CID-keyed CFF")

	if ((operand(OP_CHARSTRING_TYPE) ?? 2) !== 2) throw new Unsupported("Not Type 2 charstrings")

	const charStringsOffset = operand(OP_CHARSTRINGS)

	if (charStringsOffset === undefined) throw new Unsupported("No CharStrings")

	const charStrings = readIndex(data, charStringsOffset)
	const glyphCount = charStrings.offsets.length - 1

	if (glyphCount === 0) throw new Unsupported("No glyphs")

	const privateSize = operand(OP_PRIVATE, 0)
	const privateOffset = operand(OP_PRIVATE, 1)
	let privateDict: DictEntry[] = []
	let localSubrs: Index | undefined

	if (privateSize !== undefined && privateOffset !== undefined) {
		checkRange(data, privateOffset, privateSize)
		privateDict = readDict(data, privateOffset, privateOffset + privateSize)

		const subrs = privateDict.find(entry => entry.op === OP_SUBRS)?.operands[0]

		if (subrs !== undefined) localSubrs = readIndex(data, privateOffset + subrs)
	}

	// The glyphs kept, and the subroutines they call.
	const keep = new Uint8Array(glyphCount)
	const localUsed = new Uint8Array(localSubrs === undefined ? 0 : localSubrs.offsets.length - 1)
	const globalUsed = new Uint8Array(globalSubrs.offsets.length - 1)
	const walker = new CharStringWalker(data, localSubrs, localUsed, globalSubrs, globalUsed, MIN_STEPS + data.length * STEPS_PER_BYTE)

	keep.set(used.subarray(0, glyphCount))
	keep[0] = 1

	for (let glyph = 0; glyph < glyphCount; glyph++) {
		if (keep[glyph] === 1) walker.walk(charStrings.offsets[glyph] ?? 0, charStrings.offsets[glyph + 1] ?? 0)
	}

	const items = (index: Index, kept: Uint8Array, empty: Uint8Array): Uint8Array[] =>
		Array.from(kept, (flag, k) => (flag === 1 ? data.subarray(index.offsets[k] ?? 0, index.offsets[k + 1] ?? 0) : empty))

	const newCharStrings = writeIndex(items(charStrings, keep, ENDCHAR))
	const newGlobalSubrs = writeIndex(items(globalSubrs, globalUsed, RETURN))
	const newLocalSubrs = localSubrs === undefined ? undefined : writeIndex(items(localSubrs, localUsed, RETURN))

	// Layout: header, Name INDEX, Top DICT INDEX, String INDEX, Global Subr INDEX, charset, Encoding, CharStrings,
	// Private DICT, local Subrs. DICT offsets are written as 5-byte integers, so a DICT's size does not depend on them.
	const charsetOffset = operand(OP_CHARSET) ?? 0
	const charset =
		charsetOffset > 2 ? data.subarray(charsetOffset, charsetOffset + charsetLength(data, charsetOffset, glyphCount)) : undefined
	const encodingOffset = operand(OP_ENCODING) ?? 0
	const encoding = encodingOffset > 1 ? data.subarray(encodingOffset, encodingOffset + encodingLength(data, encodingOffset)) : undefined
	const hasPrivate = privateSize !== undefined && privateOffset !== undefined
	const offsets = new Map<number, readonly number[]>()
	const privateReplace = new Map<number, readonly number[]>()

	if (newLocalSubrs !== undefined) privateReplace.set(OP_SUBRS, [0])

	const newPrivateLength = hasPrivate ? writeDict(data, privateDict, privateReplace).length : 0

	if (charset !== undefined) offsets.set(OP_CHARSET, [0])
	if (encoding !== undefined) offsets.set(OP_ENCODING, [0])

	offsets.set(OP_CHARSTRINGS, [0])

	if (hasPrivate) offsets.set(OP_PRIVATE, [0, 0])

	const topLength = writeDict(data, top, offsets).length
	const nameBytes = data.subarray(headerSize, names.end)
	const stringBytes = data.subarray(strings.start, strings.end)
	let at = headerSize + nameBytes.length + indexLength([topLength]) + stringBytes.length + newGlobalSubrs.length
	const newCharsetOffset = at

	at += charset?.length ?? 0

	const newEncodingOffset = at

	at += encoding?.length ?? 0

	const newCharStringsOffset = at

	at += newCharStrings.length

	const newPrivateOffset = at

	if (charset !== undefined) offsets.set(OP_CHARSET, [newCharsetOffset])
	if (encoding !== undefined) offsets.set(OP_ENCODING, [newEncodingOffset])

	offsets.set(OP_CHARSTRINGS, [newCharStringsOffset])

	if (hasPrivate) offsets.set(OP_PRIVATE, [newPrivateLength, newPrivateOffset])
	if (newLocalSubrs !== undefined) privateReplace.set(OP_SUBRS, [newPrivateLength])

	const parts: Uint8Array[] = [
		data.subarray(0, headerSize),
		nameBytes,
		writeIndex([writeDict(data, top, offsets)]),
		stringBytes,
		newGlobalSubrs
	]

	if (charset !== undefined) parts.push(charset)
	if (encoding !== undefined) parts.push(encoding)

	parts.push(newCharStrings)

	if (hasPrivate) parts.push(writeDict(data, privateDict, privateReplace))
	if (newLocalSubrs !== undefined) parts.push(newLocalSubrs)

	let size = 0

	for (const part of parts) size += part.length

	const out = new Uint8Array(size)
	let offset = 0

	for (const part of parts) {
		out.set(part, offset)
		offset += part.length
	}

	return out
}

function checkRange(data: Uint8Array, start: number, length: number): void {
	if (!Number.isInteger(start) || !Number.isInteger(length) || start < 0 || length < 0 || start + length > data.length)
		throw new Unsupported("Out of range")
}

function readIndex(data: Uint8Array, at: number): Index {
	checkRange(data, at, 2)

	const count = ((data[at] ?? 0) << 8) | (data[at + 1] ?? 0)

	if (count === 0) return { offsets: new Uint32Array(1).fill(at + 2), start: at, end: at + 2 }

	checkRange(data, at + 2, 1)

	const offSize = data[at + 2] ?? 0

	if (offSize < 1 || offSize > 4) throw new Unsupported("Bad INDEX offset size")

	checkRange(data, at + 3, (count + 1) * offSize)

	const base = at + 3 + (count + 1) * offSize - 1
	const offsets = new Uint32Array(count + 1)

	for (let k = 0; k <= count; k++) {
		let value = 0

		for (let b = 0; b < offSize; b++) value = value * 256 + (data[at + 3 + k * offSize + b] ?? 0)

		const absolute = base + value

		if (value < 1 || absolute > data.length || (k > 0 && absolute < (offsets[k - 1] ?? 0))) throw new Unsupported("Bad INDEX offsets")

		offsets[k] = absolute
	}

	return { offsets, start: at, end: offsets[count] ?? 0 }
}

function indexLength(itemLengths: readonly number[]): number {
	let total = 0

	for (const length of itemLengths) total += length

	return itemLengths.length === 0 ? 2 : 3 + (itemLengths.length + 1) * offSizeFor(total + 1) + total
}

function offSizeFor(last: number): number {
	return last < 0x100 ? 1 : last < 0x10000 ? 2 : last < 0x1000000 ? 3 : 4
}

function writeIndex(items: readonly Uint8Array[]): Uint8Array {
	let total = 0

	for (const item of items) total += item.length

	const out = new Uint8Array(indexLength(items.map(item => item.length)))

	out[0] = items.length >>> 8
	out[1] = items.length & 0xff

	if (items.length === 0) return out

	const offSize = offSizeFor(total + 1)
	let data = 3 + (items.length + 1) * offSize
	let relative = 1

	out[2] = offSize

	for (let k = 0; k <= items.length; k++) {
		for (let b = 0; b < offSize; b++) out[3 + k * offSize + b] = (relative >>> (8 * (offSize - 1 - b))) & 0xff

		const item = items[k]

		if (item === undefined) break

		out.set(item, data)
		data += item.length
		relative += item.length
	}

	return out
}

function readDict(data: Uint8Array, start: number, end: number): DictEntry[] {
	checkRange(data, start, end - start)

	const entries: DictEntry[] = []
	let operands: number[] = []
	let entryStart = start
	let at = start

	while (at < end) {
		const b = data[at] ?? 0

		if (b <= 21) {
			let op = b

			at++

			if (b === 12) {
				if (at >= end) throw new Unsupported("Truncated DICT")

				op = 1200 + (data[at] ?? 0)
				at++
			}

			entries.push({ op, operands, start: entryStart, end: at })
			operands = []
			entryStart = at
		} else if (b === 28) {
			if (at + 3 > end) throw new Unsupported("Truncated DICT")

			operands.push((((data[at + 1] ?? 0) << 24) | ((data[at + 2] ?? 0) << 16)) >> 16)
			at += 3
		} else if (b === 29) {
			if (at + 5 > end) throw new Unsupported("Truncated DICT")

			operands.push(((data[at + 1] ?? 0) << 24) | ((data[at + 2] ?? 0) << 16) | ((data[at + 3] ?? 0) << 8) | (data[at + 4] ?? 0))
			at += 5
		} else if (b === 30) {
			// A real number: nibbles up to the 0xf end nibble. Only integer operands are read here.
			at++

			while (at < end && (data[at] ?? 0) >>> 4 !== 15 && ((data[at] ?? 0) & 15) !== 15) at++

			at++
			operands.push(Number.NaN)
		} else if (b >= 32 && b <= 246) {
			operands.push(b - 139)
			at++
		} else if (b >= 247 && b <= 250) {
			operands.push((b - 247) * 256 + (data[at + 1] ?? 0) + 108)
			at += 2
		} else if (b >= 251 && b <= 254) {
			operands.push(-(b - 251) * 256 - (data[at + 1] ?? 0) - 108)
			at += 2
		} else {
			throw new Unsupported("Reserved DICT byte")
		}
	}

	if (at !== end || operands.length > 0) throw new Unsupported("Malformed DICT")

	return entries
}

// The DICT with the operands of the operators in `replace` written as 5-byte integers; the rest copied as it was.
function writeDict(data: Uint8Array, entries: readonly DictEntry[], replace: ReadonlyMap<number, readonly number[]>): Uint8Array {
	const parts: Uint8Array[] = []
	let size = 0

	for (const entry of entries) {
		const values = replace.get(entry.op)
		let part: Uint8Array

		if (values === undefined) {
			part = data.subarray(entry.start, entry.end)
		} else {
			const opLength = entry.op >= 1200 ? 2 : 1

			part = new Uint8Array(values.length * 5 + opLength)
			values.forEach((value, k) => {
				part[k * 5] = 29
				part[k * 5 + 1] = (value >>> 24) & 0xff
				part[k * 5 + 2] = (value >>> 16) & 0xff
				part[k * 5 + 3] = (value >>> 8) & 0xff
				part[k * 5 + 4] = value & 0xff
			})
			part.set(data.subarray(entry.end - opLength, entry.end), values.length * 5)
		}

		parts.push(part)
		size += part.length
	}

	const out = new Uint8Array(size)
	let offset = 0

	for (const part of parts) {
		out.set(part, offset)
		offset += part.length
	}

	return out
}

function charsetLength(data: Uint8Array, at: number, glyphCount: number): number {
	checkRange(data, at, 1)

	const format = data[at] ?? 0

	if (format === 0) {
		checkRange(data, at, 1 + 2 * (glyphCount - 1))

		return 1 + 2 * (glyphCount - 1)
	}

	if (format !== 1 && format !== 2) throw new Unsupported("Bad charset format")

	const rangeSize = format === 1 ? 3 : 4
	let covered = 1
	let length = 1

	while (covered < glyphCount) {
		checkRange(data, at + length, rangeSize)

		const left = format === 1 ? (data[at + length + 2] ?? 0) : ((data[at + length + 2] ?? 0) << 8) | (data[at + length + 3] ?? 0)

		covered += left + 1
		length += rangeSize
	}

	return length
}

function encodingLength(data: Uint8Array, at: number): number {
	checkRange(data, at, 2)

	const format = data[at] ?? 0
	const count = data[at + 1] ?? 0
	let length: number

	if ((format & 0x7f) === 0) length = 2 + count
	else if ((format & 0x7f) === 1) length = 2 + count * 2
	else throw new Unsupported("Bad Encoding format")

	if ((format & 0x80) !== 0) {
		checkRange(data, at + length, 1)
		length += 1 + (data[at + length] ?? 0) * 3
	}

	checkRange(data, at, length)

	return length
}

function subrBias(count: number): number {
	return count < 1240 ? 107 : count < 33900 ? 1131 : 32768
}

// Follows a glyph's charstring through the subroutines it calls, marking each one, as far as the stack and the
// hint count need to be tracked to find them (a hintmask's length depends on the stems declared before it).
class CharStringWalker {
	private readonly stack: number[] = []
	private stems = 0
	// Steps left for every glyph walked, never reset between them.
	private steps: number
	private readonly data: Uint8Array
	private readonly localSubrs: Index | undefined
	private readonly localUsed: Uint8Array
	private readonly globalSubrs: Index
	private readonly globalUsed: Uint8Array
	private readonly localBias: number
	private readonly globalBias: number

	constructor(
		data: Uint8Array,
		localSubrs: Index | undefined,
		localUsed: Uint8Array,
		globalSubrs: Index,
		globalUsed: Uint8Array,
		steps: number
	) {
		this.data = data
		this.steps = steps
		this.localSubrs = localSubrs
		this.localUsed = localUsed
		this.globalSubrs = globalSubrs
		this.globalUsed = globalUsed
		this.localBias = subrBias(localUsed.length)
		this.globalBias = subrBias(globalUsed.length)
	}

	walk(start: number, end: number): void {
		this.stack.length = 0
		this.stems = 0
		this.run(start, end, 0)
	}

	// True when the charstring ended (endchar), false on return or at the end of a subroutine.
	private run(start: number, end: number, depth: number): boolean {
		const data = this.data
		const stack = this.stack
		let at = start

		while (at < end) {
			if (--this.steps < 0) throw new Unsupported("Charstrings too long")

			const b = data[at] ?? 0

			if (b >= 32 || b === CS_SHORTINT) {
				if (b === CS_SHORTINT) {
					stack.push((((data[at + 1] ?? 0) << 24) | ((data[at + 2] ?? 0) << 16)) >> 16)
					at += 3
				} else if (b <= 246) {
					stack.push(b - 139)
					at++
				} else if (b <= 250) {
					stack.push((b - 247) * 256 + (data[at + 1] ?? 0) + 108)
					at += 2
				} else if (b <= 254) {
					stack.push(-(b - 251) * 256 - (data[at + 1] ?? 0) - 108)
					at += 2
				} else {
					// 16.16 fixed: never a subroutine number that matters here, only its place on the stack.
					stack.push(Number.NaN)
					at += 5
				}

				if (stack.length > MAX_STACK) throw new Unsupported("Charstring stack overflow")

				continue
			}

			at++

			switch (b) {
				case CS_HSTEM:
				case CS_VSTEM:
				case CS_HSTEMHM:
				case CS_VSTEMHM:
					this.stems += stack.length >> 1
					stack.length = 0
					break
				case CS_HINTMASK:
				case CS_CNTRMASK:
					// Pending arguments are an implied vstem.
					this.stems += stack.length >> 1
					stack.length = 0
					at += (this.stems + 7) >> 3
					break
				case CS_CALLSUBR:
				case CS_CALLGSUBR: {
					const local = b === CS_CALLSUBR
					const index = (stack.pop() ?? Number.NaN) + (local ? this.localBias : this.globalBias)
					const subrs = local ? this.localSubrs : this.globalSubrs
					const marks = local ? this.localUsed : this.globalUsed

					if (subrs === undefined || !Number.isInteger(index) || index < 0 || index >= marks.length || depth >= MAX_SUBR_DEPTH)
						throw new Unsupported("Bad subroutine call")

					marks[index] = 1

					if (this.run(subrs.offsets[index] ?? 0, subrs.offsets[index + 1] ?? 0, depth + 1)) return true

					break
				}
				case CS_RETURN:
					return false
				case CS_ENDCHAR:
					// Four arguments (five with the width) are the deprecated seac accent: it draws two other glyphs
					// by their standard encoding codes, which this subsetter does not follow.
					if (stack.length >= 4) throw new Unsupported("seac")

					return true
				case CS_ESCAPE: {
					const op = data[at] ?? 0

					at++

					if (op !== CS_DOTSECTION && (op < CS_FLEX_FIRST || op > CS_FLEX_LAST)) throw new Unsupported("Charstring operator")

					stack.length = 0
					break
				}
				default:
					if (!PATH_OPERATORS.has(b)) throw new Unsupported("Charstring operator")

					stack.length = 0
			}
		}

		return false
	}
}
