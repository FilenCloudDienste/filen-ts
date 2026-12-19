// An animated GIF written frame by frame (GIF89a: a looping NETSCAPE2.0 application extension, then per frame a
// graphic control extension with its delay, an image descriptor with a local colour table and LZW-coded indices).
// Each frame gets its own palette of at most 256 colours by median cut over a 15-bit colour histogram, so a frame is
// two passes over its pixels and the histogram, never a per-pixel palette search. Pixels are RGBA; alpha is ignored
// (slides are opaque).

// A GIF frame's delay is a 16-bit count of 1/100 s.
export const GIF_MAX_DELAY_CS = 0xffff

const BINS = 1 << 15
const MAX_COLORS = 256
// LZW (GIF89a appendix F): 12-bit codes at most, a 5003-slot open hash table of the codes made so far.
const MAX_BITS = 12
const MAX_MAX_CODE = 1 << MAX_BITS
const HSIZE = 5003

function binOf(r: number, g: number, b: number): number {
	return ((r >> 3) << 10) | ((g >> 3) << 5) | (b >> 3)
}

interface Box {
	// Indices into `bins` (the occupied bins), [start, end).
	readonly start: number
	readonly end: number
	readonly count: number
	// Its widest channel and that channel's range (5-bit units).
	readonly widest: 0 | 1 | 2
	readonly range: number
}

export interface GifPalette {
	// RGB triples, its entry count a power of two (at least 2).
	readonly colors: Uint8Array
	readonly bits: number
	// Palette index of each 15-bit bin (only the frame's occupied bins are meaningful).
	readonly index: Uint8Array
}

const channelShift = [10, 5, 0] as const

function channel(bin: number, which: 0 | 1 | 2): number {
	return (bin >> channelShift[which]) & 31
}

// The palette of `rgba` (width × height pixels): the occupied bins split by median cut (the box with the most pixels
// and a range to split goes first, along its widest channel, at its pixel-weighted median), each box's colour the
// average of the pixels in it.
export function gifPalette(rgba: Uint8Array | Uint8ClampedArray, pixels: number): GifPalette {
	const counts = new Uint32Array(BINS)
	const sums = new Float64Array(BINS * 3)

	for (let p = 0, k = 0; p < pixels; p++, k += 4) {
		const r = rgba[k] ?? 0
		const g = rgba[k + 1] ?? 0
		const b = rgba[k + 2] ?? 0
		const bin = binOf(r, g, b)

		counts[bin] = (counts[bin] ?? 0) + 1
		sums[bin * 3] = (sums[bin * 3] ?? 0) + r
		sums[bin * 3 + 1] = (sums[bin * 3 + 1] ?? 0) + g
		sums[bin * 3 + 2] = (sums[bin * 3 + 2] ?? 0) + b
	}

	let occupied = 0

	for (let bin = 0; bin < BINS; bin++) if ((counts[bin] ?? 0) > 0) occupied++

	const bins = new Uint16Array(Math.max(1, occupied))
	let at = 0

	for (let bin = 0; bin < BINS; bin++) if ((counts[bin] ?? 0) > 0) bins[at++] = bin

	const boxOf = (start: number, end: number, count: number): Box => {
		let widest: 0 | 1 | 2 = 0
		let range = 0

		for (const which of [0, 1, 2] as const) {
			let lo = 31
			let hi = 0

			for (let j = start; j < end; j++) {
				const value = channel(bins[j] ?? 0, which)

				if (value < lo) lo = value
				if (value > hi) hi = value
			}

			if (hi - lo > range) {
				range = hi - lo
				widest = which
			}
		}

		return { start, end, count, widest, range }
	}
	const boxes: Box[] = [boxOf(0, occupied, pixels)]

	while (boxes.length < MAX_COLORS) {
		let pick = -1
		let pickCount = 0

		for (let k = 0; k < boxes.length; k++) {
			const box = boxes[k] as Box

			if (box.range === 0 || box.count <= pickCount) continue

			pick = k
			pickCount = box.count
		}

		if (pick < 0) break

		const box = boxes[pick] as Box
		const which = box.widest
		const slice = Array.from(bins.subarray(box.start, box.end)).sort((a, b) => channel(a, which) - channel(b, which))

		bins.set(slice, box.start)

		// The pixel-weighted median, leaving at least one bin on each side.
		let seen = 0
		let split = box.start + 1

		for (let j = box.start; j < box.end - 1; j++) {
			seen += counts[bins[j] ?? 0] ?? 0
			split = j + 1

			if (seen * 2 >= box.count) break
		}

		let leftCount = 0

		for (let j = box.start; j < split; j++) leftCount += counts[bins[j] ?? 0] ?? 0

		boxes[pick] = boxOf(box.start, split, leftCount)
		boxes.push(boxOf(split, box.end, box.count - leftCount))
	}

	let bits = 1

	while (1 << bits < boxes.length) bits++

	const colors = new Uint8Array((1 << bits) * 3)
	const index = new Uint8Array(BINS)

	for (let k = 0; k < boxes.length; k++) {
		const box = boxes[k] as Box
		let r = 0
		let g = 0
		let b = 0
		let n = 0

		for (let j = box.start; j < box.end; j++) {
			const bin = bins[j] ?? 0

			index[bin] = k
			r += sums[bin * 3] ?? 0
			g += sums[bin * 3 + 1] ?? 0
			b += sums[bin * 3 + 2] ?? 0
			n += counts[bin] ?? 0
		}

		if (n > 0) {
			colors[k * 3] = Math.round(r / n)
			colors[k * 3 + 1] = Math.round(g / n)
			colors[k * 3 + 2] = Math.round(b / n)
		}
	}

	return { colors, bits, index }
}

// Bytes gathered into sub-blocks of at most 255 (a count byte before each).
class Blocks {
	private readonly parts: Uint8Array[] = []
	private block = new Uint8Array(256)
	private fill = 0

	put(byte: number): void {
		this.block[++this.fill] = byte

		if (this.fill === 255) this.flush()
	}

	flush(): void {
		if (this.fill === 0) return

		this.block[0] = this.fill
		this.parts.push(this.block.slice(0, this.fill + 1))
		this.fill = 0
	}

	finish(): Uint8Array[] {
		this.flush()
		this.parts.push(Uint8Array.of(0))

		return this.parts
	}
}

// The GIF variant of LZW (variable code width from minCodeSize + 1 to 12 bits, a clear code when the table fills).
export function gifLzw(indices: Uint8Array, minCodeSize: number): Uint8Array[] {
	const out = new Blocks()
	const htab = new Int32Array(HSIZE).fill(-1)
	const codetab = new Int32Array(HSIZE)
	const initBits = minCodeSize + 1
	const clearCode = 1 << minCodeSize
	const eofCode = clearCode + 1
	let nBits = initBits
	let maxCode = (1 << nBits) - 1
	let freeEnt = clearCode + 2
	let clearFlag = false
	let accum = 0
	let accumBits = 0
	let hshift = 0

	for (let fcode = HSIZE; fcode < 65536; fcode *= 2) hshift++

	hshift = 8 - hshift

	const output = (code: number): void => {
		accum &= (1 << accumBits) - 1
		accum = accumBits > 0 ? accum | (code << accumBits) : code
		accumBits += nBits

		while (accumBits >= 8) {
			out.put(accum & 0xff)
			accum >>>= 8
			accumBits -= 8
		}

		if (freeEnt > maxCode || clearFlag) {
			if (clearFlag) {
				nBits = initBits
				maxCode = (1 << nBits) - 1
				clearFlag = false
			} else {
				nBits++
				maxCode = nBits === MAX_BITS ? MAX_MAX_CODE : (1 << nBits) - 1
			}
		}

		if (code === eofCode) {
			while (accumBits > 0) {
				out.put(accum & 0xff)
				accum >>>= 8
				accumBits -= 8
			}
		}
	}

	output(clearCode)

	let ent = indices[0] ?? 0

	outer: for (let p = 1; p < indices.length; p++) {
		const c = indices[p] ?? 0
		const fcode = (c << MAX_BITS) + ent
		let i = (c << hshift) ^ ent

		if (htab[i] === fcode) {
			ent = codetab[i] ?? 0
			continue
		}

		if ((htab[i] ?? -1) >= 0) {
			const disp = i === 0 ? 1 : HSIZE - i

			do {
				i -= disp

				if (i < 0) i += HSIZE

				if (htab[i] === fcode) {
					ent = codetab[i] ?? 0
					continue outer
				}
			} while ((htab[i] ?? -1) >= 0)
		}

		output(ent)
		ent = c

		if (freeEnt < MAX_MAX_CODE) {
			codetab[i] = freeEnt++
			htab[i] = fcode
		} else {
			htab.fill(-1)
			freeEnt = clearCode + 2
			clearFlag = true
			output(clearCode)
		}
	}

	output(ent)
	output(eofCode)

	// The minimum code size byte stands before the sub-blocks.
	return [Uint8Array.of(minCodeSize), ...out.finish()]
}

function u16(value: number): readonly [number, number] {
	return [value & 0xff, (value >> 8) & 0xff]
}

// The file's start: the header, a logical screen of `width` × `height` with no global colour table, and the
// NETSCAPE2.0 extension looping forever.
export function gifHeader(width: number, height: number): Uint8Array {
	return Uint8Array.of(
		// "GIF89a"
		0x47,
		0x49,
		0x46,
		0x38,
		0x39,
		0x61,
		...u16(width),
		...u16(height),
		// No global colour table, 8-bit colour resolution.
		0x70,
		0,
		0,
		0x21,
		0xff,
		11,
		// "NETSCAPE2.0"
		0x4e,
		0x45,
		0x54,
		0x53,
		0x43,
		0x41,
		0x50,
		0x45,
		0x32,
		0x2e,
		0x30,
		3,
		1,
		0,
		0,
		0
	)
}

// One full-size frame shown for `delayCs` hundredths of a second (held to the field's range), as chunks.
export function gifFrame(rgba: Uint8Array | Uint8ClampedArray, width: number, height: number, delayCs: number): Uint8Array[] {
	const pixels = width * height
	const palette = gifPalette(rgba, pixels)
	const indices = new Uint8Array(pixels)

	for (let p = 0, k = 0; p < pixels; p++, k += 4) indices[p] = palette.index[binOf(rgba[k] ?? 0, rgba[k + 1] ?? 0, rgba[k + 2] ?? 0)] ?? 0

	const delay = Math.min(GIF_MAX_DELAY_CS, Math.max(0, Math.round(delayCs)))
	const head = Uint8Array.of(
		// Graphic control extension: the frame left in place, no transparency.
		0x21,
		0xf9,
		4,
		0x04,
		...u16(delay),
		0,
		0,
		// Image descriptor: the whole screen, a local colour table of 2^bits entries.
		0x2c,
		0,
		0,
		0,
		0,
		...u16(width),
		...u16(height),
		0x80 | (palette.bits - 1)
	)

	return [head, palette.colors, ...gifLzw(indices, Math.max(2, palette.bits))]
}

export const GIF_TRAILER = Uint8Array.of(0x3b)
