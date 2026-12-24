import { Unzlib } from "fflate"
import { PdfWriteError } from "./errors"

// Image XObjects (ISO 32000-1 §8.9.5). JPEG goes in as is (/DCTDecode, §7.4.8); PNG without alpha and not
// interlaced goes in as its own zlib data (/FlateDecode with the PNG predictors, §7.4.4.4); everything else is
// decoded by the platform to straight RGBA and written as RGB plus a /SMask (§11.6.5.3). Passthrough data is
// written from Blob slices or views, never copied.

// The part of Blob this module uses (the core has no DOM typings).
export interface PdfBlobLike {
	readonly size: number
	slice(start?: number, end?: number): PdfBlobLike
	arrayBuffer(): Promise<ArrayBuffer>
}

export type PdfImageData = Uint8Array | PdfBlobLike

export type PdfImageFormat = "png" | "jpeg" | "gif" | "bmp" | "tiff" | "webp"

export interface PdfDecodedImage {
	readonly width: number
	readonly height: number
	// width × height × 4 bytes, not premultiplied.
	readonly rgba: Uint8Array
	// The pixels are upright (the decoder applied the EXIF orientation), so the writer does not apply it again.
	readonly oriented?: boolean
	// Fewer pixels than the source has (scaled down to a target).
	readonly reduced?: boolean
}

// The pixels an upright picture needs where it is drawn (its placed size at the writer's resolution).
export interface PdfImageTarget {
	readonly width: number
	readonly height: number
}

// The pixel size a picture's header declares, passed to a decoder only when its pixels are stored upright (no
// orientation to apply), so it can decode straight to a reduced size.
export interface PdfImageSize {
	readonly width: number
	readonly height: number
}

// A picture re-encoded as baseline JPEG at fewer pixels, upright.
export interface PdfReencodedJpeg {
	readonly width: number
	readonly height: number
	readonly bytes: Uint8Array
}

// Decodes what PDF cannot take as is. Refusals throw PdfWriteError ("imageUnsupported", "imageTooLarge"). The pixels
// returned belong to the writer, which changes them in place.
export interface PdfImageDecoder {
	// With a target, the decoder may scale the picture down to it (reducedSize), never below it, and says so.
	decode(
		data: PdfImageData,
		format: PdfImageFormat,
		maxPixels: number,
		target?: PdfImageTarget,
		upright?: PdfImageSize
	): Promise<PdfDecodedImage>
	// A JPEG scaled down to `target` (reducedSize) and encoded again at `quality` (0-1); undefined when it cannot.
	reencodeJpeg?(
		data: PdfImageData,
		target: PdfImageTarget,
		quality: number,
		maxPixels: number,
		upright?: PdfImageSize
	): Promise<PdfReencodedJpeg | undefined>
}

export const DEFAULT_MAX_IMAGE_PIXELS = 50_000_000

// Pixels per inch kept for a picture drawn at a known size (LibreOffice's "Reduce image resolution" default).
export const DEFAULT_IMAGE_RESOLUTION = 300

// A picture is scaled down only when that drops at least this share of its width and of its height: a smaller
// step costs a resampling blur for little gain.
const REDUCE_BELOW = 0.75

// The size an upright picture of width × height is scaled down to for `target`, keeping its aspect ratio and at
// least the target on both axes; undefined when it stays as it is.
export function reducedSize(
	width: number,
	height: number,
	target: PdfImageTarget
): { readonly width: number; readonly height: number } | undefined {
	if (!(width > 0 && height > 0 && target.width > 0 && target.height > 0)) return undefined

	const scale = Math.max(target.width / width, target.height / height)

	if (!(scale <= REDUCE_BELOW)) return undefined

	return { width: Math.max(1, Math.ceil(width * scale)), height: Math.max(1, Math.ceil(height * scale)) }
}

// A source read in windows, so walking a PNG's chunks or a JPEG's segments reads headers, not pixel data.
export class ByteSource {
	private window = new Uint8Array(0)
	private windowStart = 0

	readonly data: PdfImageData

	constructor(data: PdfImageData) {
		this.data = data
	}

	get size(): number {
		return this.data instanceof Uint8Array ? this.data.length : this.data.size
	}

	async read(offset: number, length: number): Promise<Uint8Array> {
		const end = Math.min(this.size, offset + length)

		if (this.data instanceof Uint8Array) return this.data.subarray(offset, end)
		if (offset >= this.windowStart && end <= this.windowStart + this.window.length) {
			return this.window.subarray(offset - this.windowStart, end - this.windowStart)
		}

		const windowEnd = Math.min(this.size, Math.max(end, offset + 65536))

		this.window = new Uint8Array(await this.data.slice(offset, windowEnd).arrayBuffer())
		this.windowStart = offset

		return this.window.subarray(0, end - offset)
	}

	// The bytes from `start` to `end` as a passthrough part: a view or a Blob slice.
	part(start: number, end: number): Uint8Array | PdfBlobLike {
		return this.data instanceof Uint8Array ? this.data.subarray(start, end) : this.data.slice(start, end)
	}
}

// A cheap fingerprint for dedupe: the size plus two FNV-1a hashes over the whole source when small, else over
// the head, the tail and 32 evenly spaced samples. A match is only a candidate: sameBytes confirms it.
export async function sampledHash(source: ByteSource): Promise<string> {
	const size = source.size
	let h1 = 0x811c9dc5
	let h2 = 0x050c5d1f
	const feed = (bytes: Uint8Array): void => {
		for (const byte of bytes) {
			h1 = Math.imul(h1 ^ byte, 0x01000193) >>> 0
			h2 = Math.imul(h2 ^ byte, 0x01000193) >>> 0
		}

		h2 = Math.imul(h2 ^ bytes.length, 0x01000193) >>> 0
	}

	if (size <= SMALL_SOURCE) {
		feed(await source.read(0, size))
	} else {
		feed(await source.read(0, 4096))

		for (let sample = 1; sample <= 32; sample++) feed(await source.read(Math.floor((size * sample) / 33), 64))

		feed(await source.read(size - 1024, 1024))
	}

	return `${size}:${h1.toString(36)}:${h2.toString(36)}`
}

const SMALL_SOURCE = 64 * 1024
const COMPARE_CHUNK = 1024 * 1024

// Byte-exact equality of two sources, read in chunks.
export async function sameBytes(a: ByteSource, b: ByteSource): Promise<boolean> {
	if (a.size !== b.size) return false

	for (let offset = 0; offset < a.size; offset += COMPARE_CHUNK) {
		const x = await a.read(offset, COMPARE_CHUNK)
		const y = await b.read(offset, COMPARE_CHUNK)

		if (x.length !== y.length) return false

		for (let index = 0; index < x.length; index++) if (x[index] !== y[index]) return false
	}

	return true
}

function u16(b: Uint8Array, at: number): number {
	return ((b[at] ?? 0) << 8) | (b[at + 1] ?? 0)
}

function u32(b: Uint8Array, at: number): number {
	return (((b[at] ?? 0) << 24) | ((b[at + 1] ?? 0) << 16) | ((b[at + 2] ?? 0) << 8) | (b[at + 3] ?? 0)) >>> 0
}

export function sniffFormat(head: Uint8Array): PdfImageFormat | undefined {
	if (head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return "jpeg"
	if (u32(head, 0) === 0x89504e47 && u32(head, 4) === 0x0d0a1a0a) return "png"
	if (head[0] === 0x47 && head[1] === 0x49 && head[2] === 0x46 && head[3] === 0x38) return "gif"
	if (head[0] === 0x42 && head[1] === 0x4d) return "bmp"
	if (
		(head[0] === 0x49 && head[1] === 0x49 && head[2] === 0x2a && head[3] === 0) ||
		(head[0] === 0x4d && head[1] === 0x4d && head[2] === 0 && head[3] === 0x2a)
	) {
		return "tiff"
	}
	if (u32(head, 0) === 0x52494646 && u32(head, 8) === 0x57454250) return "webp"

	return undefined
}

export interface JpegInfo {
	readonly width: number
	readonly height: number
	readonly components: number
	// An Adobe APP14 marker: four-component data is then stored inverted (as Photoshop writes CMYK).
	readonly adobe: boolean
	// EXIF orientation 1-8.
	readonly orientation: number
	// DCTDecode takes it (8-bit baseline, extended or progressive Huffman).
	readonly passthrough: boolean
	// The APP2 ICC_PROFILE segments' data (ICC.1 Annex B.4): [start, end, sequence number, count].
	readonly icc: readonly (readonly [number, number, number, number])[]
}

// A header walk that asks for byte ranges ([offset, length]) and is resumed with each, so one walk reads a windowed
// source as well as bytes in memory.
type HeaderWalk<T> = Generator<readonly [number, number], T | undefined, Uint8Array>

async function walkSource<T>(source: ByteSource, walk: HeaderWalk<T>): Promise<T | undefined> {
	let step = walk.next()

	while (step.done !== true) step = walk.next(await source.read(step.value[0], step.value[1]))

	return step.value
}

function walkBytes<T>(bytes: Uint8Array, walk: HeaderWalk<T>): T | undefined {
	let step = walk.next()

	while (step.done !== true) step = walk.next(bytes.subarray(step.value[0], step.value[0] + step.value[1]))

	return step.value
}

export function readJpeg(source: ByteSource): Promise<JpegInfo | undefined> {
	return walkSource(source, walkJpeg(source.size))
}

// The orientation (1-8) a JPEG's EXIF or a PNG's eXIf chunk gives the picture; 1 for every other file.
export function imageOrientation(bytes: Uint8Array): number {
	const format = sniffFormat(bytes)

	if (format === "jpeg") return walkBytes(bytes, walkJpeg(bytes.length))?.orientation ?? 1
	if (format === "png") return walkBytes(bytes, walkPng(bytes.length))?.orientation ?? 1

	return 1
}

// Walks the segments up to the frame header (ITU T.81 §B.1.1.3).
function* walkJpeg(size: number): HeaderWalk<JpegInfo> {
	let at = 2
	let adobe = false
	let orientation = 1
	const icc: [number, number, number, number][] = []

	while (at + 4 <= size) {
		const head = yield [at, 4]

		if (head[0] !== 0xff) return undefined

		const marker = head[1] ?? 0

		if (marker === 0xff) {
			at++
			continue
		}
		if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
			at += 2
			continue
		}
		if (marker === 0xd9 || marker === 0xda) return undefined

		const length = u16(head, 2)

		if (length < 2) return undefined

		const isFrame = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc

		if (isFrame) {
			const frame = yield [at + 4, 6]
			const precision = frame[0] ?? 0
			const height = u16(frame, 1)
			const width = u16(frame, 3)
			const components = frame[5] ?? 0

			if (width === 0 || (components !== 1 && components !== 3 && components !== 4)) return undefined

			return {
				width,
				height,
				components,
				adobe,
				orientation,
				icc,
				passthrough: precision === 8 && height > 0 && (marker === 0xc0 || marker === 0xc1 || marker === 0xc2)
			}
		}

		if (marker === 0xee && length >= 14) {
			const segment = yield [at + 4, 5]

			adobe = segment[0] === 0x41 && segment[1] === 0x64 && segment[2] === 0x6f && segment[3] === 0x62 && segment[4] === 0x65
		} else if (marker === 0xe1 && length >= 16) {
			const segment = yield [at + 4, Math.min(length - 2, 4096)]

			if (u32(segment, 0) === 0x45786966 && u16(segment, 4) === 0) orientation = exifOrientation(segment, 6)
		} else if (marker === 0xe2 && length > 16) {
			const segment = yield [at + 4, 14]

			if (ICC_SEGMENT.every((byte, index) => segment[index] === byte)) {
				icc.push([at + 18, at + 2 + length, segment[12] ?? 0, segment[13] ?? 0])
			}
		}

		at += 2 + length
	}

	return undefined
}

// "ICC_PROFILE\0", the identifier of a JPEG APP2 segment carrying a slice of an ICC profile.
const ICC_SEGMENT = [0x49, 0x43, 0x43, 0x5f, 0x50, 0x52, 0x4f, 0x46, 0x49, 0x4c, 0x45, 0]

// The orientation tag (0x0112) of a TIFF header at `at`, or 1.
function exifOrientation(b: Uint8Array, at: number): number {
	const little = b[at] === 0x49
	const r16 = (offset: number): number => (little ? (b[at + offset] ?? 0) | ((b[at + offset + 1] ?? 0) << 8) : u16(b, at + offset))
	const r32 = (offset: number): number => (little ? (r16(offset) | (r16(offset + 2) << 16)) >>> 0 : u32(b, at + offset))
	const ifd = r32(4)

	if (at + ifd + 2 > b.length) return 1

	for (let index = 0, count = r16(ifd); index < count; index++) {
		const entry = ifd + 2 + index * 12

		if (at + entry + 12 > b.length) return 1
		if (r16(entry) === 0x0112) {
			const value = r16(entry + 8)

			return value >= 1 && value <= 8 ? value : 1
		}
	}

	return 1
}

export interface PngInfo {
	readonly width: number
	readonly height: number
	readonly bitDepth: number
	readonly colorType: number
	readonly interlaced: boolean
	readonly palette: Uint8Array | undefined
	readonly transparency: Uint8Array | undefined
	// The eXIf chunk's orientation 1-8 (1 without one), which some platform decoders apply.
	readonly orientation: number
	// The IDAT payloads in order (the zlib stream split across chunks).
	readonly data: readonly (readonly [number, number])[]
	// The iCCP chunk's zlib-compressed profile.
	readonly iccp: readonly [number, number] | undefined
	// An sRGB chunk: the samples are sRGB, which gAMA and cHRM then only approximate.
	readonly srgb: boolean
	// gAMA: the encoding gamma × 100000.
	readonly gamma: number | undefined
	// cHRM: white point, red, green and blue x, y (each × 100000).
	readonly chromaticities: readonly number[] | undefined
}

export function readPng(source: ByteSource): Promise<PngInfo | undefined> {
	return walkSource(source, walkPng(source.size))
}

// Walks the chunks (PNG §5.3): only headers are read, plus PLTE, tRNS, eXIf and the colour chunks (§11.3.2).
function* walkPng(size: number): HeaderWalk<PngInfo> {
	let at = 8
	let header: Uint8Array | undefined
	let palette: Uint8Array | undefined
	let transparency: Uint8Array | undefined
	let orientation = 1
	let iccp: [number, number] | undefined
	let srgb = false
	let gamma: number | undefined
	let chromaticities: number[] | undefined
	const data: [number, number][] = []

	while (at + 8 <= size) {
		const head = yield [at, 8]
		const length = u32(head, 0)
		const type = u32(head, 4)
		const start = at + 8
		const end = start + length

		if (end + 4 > size) return undefined

		if (type === 0x49484452) header = (yield [start, 13]).slice()
		else if (type === 0x504c5445) palette = (yield [start, Math.min(length, 768)]).slice()
		else if (type === 0x74524e53) transparency = (yield [start, Math.min(length, 256)]).slice()
		else if (type === 0x49444154) data.push([start, end])
		else if (type === 0x65584966 && length >= 8) {
			// A TIFF header straight away (PNG 3rd edition §11.3.4.1).
			const exif = yield [start, Math.min(length, 4096)]
			const marker = u32(exif, 0)

			if (marker === 0x49492a00 || marker === 0x4d4d002a) orientation = exifOrientation(exif, 0)
		} else if (type === 0x69434350 && length > 3) {
			// Profile name (1-79 bytes), a null, compression method 0, the zlib stream.
			const head = yield [start, Math.min(length, 81)]
			const nul = head.indexOf(0)

			if (nul >= 1 && head[nul + 1] === 0 && nul + 2 < length) iccp = [start + nul + 2, end]
		} else if (type === 0x73524742) srgb = true
		else if (type === 0x67414d41 && length === 4) gamma = u32(yield [start, 4], 0)
		else if (type === 0x6348524d && length === 32) {
			const values = yield [start, 32]

			chromaticities = Array.from({ length: 8 }, (_, index) => u32(values, index * 4))
		} else if (type === 0x49454e44) break

		at = end + 4
	}

	if (header === undefined || data.length === 0) return undefined

	const width = u32(header, 0)
	const height = u32(header, 4)

	if (width === 0 || height === 0) return undefined

	return {
		width,
		height,
		bitDepth: header[8] ?? 0,
		colorType: header[9] ?? 0,
		interlaced: header[12] === 1,
		palette,
		transparency,
		orientation,
		data,
		iccp,
		srgb,
		gamma,
		chromaticities
	}
}

// Profiles larger than this are ignored (the image keeps its device colour space).
const MAX_ICC_PROFILE = 8 * 1024 * 1024

// An embedded ICC profile PDF can use as an /ICCBased colour space (ISO 32000-1 §8.6.5.5): an input, display,
// output or colour space profile of version 2 to 4 whose data colour space is grey, RGB or CMYK.
export interface PdfIccProfile {
	readonly bytes: Uint8Array
	readonly components: 1 | 3 | 4
}

// A checked profile, cut to the size its header declares; undefined when PDF cannot use it.
export function iccProfile(bytes: Uint8Array): PdfIccProfile | undefined {
	const size = u32(bytes, 0)

	if (bytes.length < 132 || size < 132 || size > bytes.length || u32(bytes, 36) !== 0x61637370) return undefined

	const version = bytes[8] ?? 0
	const profileClass = u32(bytes, 12)

	if (version < 2 || version > 4) return undefined
	// scnr, mntr, prtr, spac.
	if (profileClass !== 0x73636e72 && profileClass !== 0x6d6e7472 && profileClass !== 0x70727472 && profileClass !== 0x73706163) {
		return undefined
	}

	const space = u32(bytes, 16)
	const components = space === 0x47524159 ? 1 : space === 0x52474220 ? 3 : space === 0x434d594b ? 4 : undefined

	return components === undefined ? undefined : { bytes: bytes.subarray(0, size), components }
}

// The profile a JPEG's APP2 segments carry, joined in sequence order; undefined without a complete one.
export async function jpegIccProfile(source: ByteSource, jpeg: JpegInfo): Promise<PdfIccProfile | undefined> {
	const count = jpeg.icc[0]?.[3] ?? 0

	if (count === 0 || jpeg.icc.length !== count) return undefined

	const ordered: (readonly [number, number, number, number])[] = []
	let size = 0

	for (const segment of jpeg.icc) {
		const [start, end, sequence, total] = segment

		if (total !== count || sequence < 1 || sequence > count || ordered[sequence - 1] !== undefined) return undefined

		ordered[sequence - 1] = segment
		size += end - start
	}

	if (size > MAX_ICC_PROFILE) return undefined

	const bytes = new Uint8Array(size)
	let at = 0

	for (const [start, end] of ordered) {
		bytes.set(await source.read(start, end - start), at)
		at += end - start
	}

	return iccProfile(bytes)
}

// The profile a PNG's iCCP chunk carries, inflated; undefined when it is missing, damaged or too large.
export async function pngIccProfile(source: ByteSource, png: PngInfo): Promise<PdfIccProfile | undefined> {
	if (png.iccp === undefined) return undefined

	const [start, end] = png.iccp
	const parts: Uint8Array[] = []
	let size = 0
	let done = false
	const inflate = new Unzlib((chunk, final) => {
		size += chunk.length

		if (size > MAX_ICC_PROFILE) throw new RangeError("ICC profile too large")

		parts.push(chunk)
		done = final
	})

	try {
		for (let offset = start; offset < end; offset += 65536) {
			const next = Math.min(end, offset + 65536)
			const block = await source.read(offset, next - offset)

			// Each push inflates all it is given before the size check runs; deflate expands at most about 1032:1, so
			// 4 KiB of input keeps one burst near 4 MiB.
			for (let at = 0; at < block.length; at += 4096) {
				const until = Math.min(block.length, at + 4096)

				inflate.push(block.subarray(at, until), next === end && until === block.length)
			}
		}
	} catch {
		return undefined
	}

	if (!done) return undefined

	const bytes = new Uint8Array(size)
	let at = 0

	for (const part of parts) {
		bytes.set(part, at)
		at += part.length
	}

	return iccProfile(bytes)
}

// A PNG's gAMA and cHRM as a CIE-based colour space (ISO 32000-1 §8.6.5.2-3): the decoding gamma, the white point
// (XYZ, Y = 1) and the RGB to XYZ matrix [XA YA ZA XB YB ZB XC YC ZC].
export interface PdfCalibration {
	readonly gamma: number
	readonly white: readonly [number, number, number]
	readonly matrix: readonly number[]
}

// sRGB's (ITU-R BT.709) white point and primaries as cHRM lists them.
const SRGB_CHROMATICITIES = [31270, 32900, 64000, 33000, 30000, 60000, 15000, 6000]

// The calibration a PNG's gAMA and cHRM describe; undefined when it has an iCCP or sRGB chunk (which take
// precedence, PNG §11.3.2), none of either, or values that only approximate sRGB, which the device space already is.
export function pngCalibration(png: PngInfo): PdfCalibration | undefined {
	if (png.iccp !== undefined || png.srgb || (png.gamma === undefined && png.chromaticities === undefined)) return undefined

	// Without gAMA the transfer is taken as sRGB's (2.2), as browsers do.
	const gamma = png.gamma !== undefined && png.gamma > 0 ? 100000 / png.gamma : 2.2
	const chromaticities = png.chromaticities ?? SRGB_CHROMATICITIES
	const nearSrgb = chromaticities.every((value, index) => Math.abs(value - (SRGB_CHROMATICITIES[index] ?? 0)) <= 150)

	if (!(gamma >= 0.2 && gamma <= 5)) return undefined
	if (nearSrgb && Math.abs(gamma - 2.2) <= 0.025) return undefined

	return calibration(gamma, chromaticities) ?? (nearSrgb ? undefined : calibration(gamma, SRGB_CHROMATICITIES))
}

// The white point and matrix of chromaticities (x, y × 100000: white, red, green, blue); undefined when they do not
// span a colour space.
function calibration(gamma: number, chromaticities: readonly number[]): PdfCalibration | undefined {
	const xyz = (index: number): [number, number, number] | undefined => {
		const x = (chromaticities[index * 2] ?? 0) / 100000
		const y = (chromaticities[index * 2 + 1] ?? 0) / 100000

		return y > 0 && x >= 0 && x + y <= 1 ? [x / y, 1, (1 - x - y) / y] : undefined
	}
	const white = xyz(0)
	const r = xyz(1)
	const g = xyz(2)
	const b = xyz(3)

	if (white === undefined || r === undefined || g === undefined || b === undefined) return undefined

	// The primaries scaled so that full red, green and blue add up to the white point.
	const det = r[0] * (g[1] * b[2] - g[2] * b[1]) - g[0] * (r[1] * b[2] - r[2] * b[1]) + b[0] * (r[1] * g[2] - r[2] * g[1])

	if (Math.abs(det) < 1e-6) return undefined

	const solve = (column: number): number => {
		const m = [r, g, b].map((primary, index) => (index === column ? white : primary))
		const [a, c, d] = m as [[number, number, number], [number, number, number], [number, number, number]]

		return (a[0] * (c[1] * d[2] - c[2] * d[1]) - c[0] * (a[1] * d[2] - a[2] * d[1]) + d[0] * (a[1] * c[2] - a[2] * c[1])) / det
	}
	const scales = [solve(0), solve(1), solve(2)]

	if (!scales.every(scale => scale > 0)) return undefined

	return {
		gamma,
		white,
		matrix: [r, g, b].flatMap((primary, index) => primary.map(value => value * (scales[index] ?? 0)))
	}
}

// The colour key (/Mask, §8.9.6.4) of a passthrough PNG's tRNS, null when it needs none, undefined when only a
// soft mask can show it (partial alpha, or several transparent palette entries).
export function pngColorKey(png: PngInfo): number[] | null | undefined {
	const t = png.transparency

	if (t === undefined) return null
	if (png.colorType === 0 && t.length >= 2) {
		const gray = u16(t, 0)

		return [gray, gray]
	}
	if (png.colorType === 2 && t.length >= 6) {
		const r = u16(t, 0)
		const g = u16(t, 2)
		const b = u16(t, 4)

		return [r, r, g, g, b, b]
	}
	if (png.colorType === 3) {
		let index = -1

		for (let entry = 0; entry < t.length; entry++) {
			const alpha = t[entry] ?? 255

			if (alpha === 255) continue
			if (alpha !== 0 || index !== -1) return undefined

			index = entry
		}

		return index === -1 ? null : [index, index]
	}

	return undefined
}

// Whether the PNG's own zlib data can be the stream (§7.4.4.4 Predictor 15 is the PNG filters): no alpha
// channel, no interlacing, and a transparency PDF can show as a colour key.
export function pngPassthrough(png: PngInfo): boolean {
	if (png.interlaced) return false

	const depthOk =
		png.colorType === 0
			? [1, 2, 4, 8, 16].includes(png.bitDepth)
			: png.colorType === 2
				? png.bitDepth === 8 || png.bitDepth === 16
				: png.colorType === 3
					? [1, 2, 4, 8].includes(png.bitDepth) && png.palette !== undefined && png.palette.length >= 3
					: false

	return depthOk && pngColorKey(png) !== undefined
}

interface DecoderGlobals {
	readonly createImageBitmap: (
		blob: unknown,
		options: {
			readonly premultiplyAlpha: "none"
			readonly colorSpaceConversion: "none"
			readonly resizeWidth?: number
			readonly resizeHeight?: number
			readonly resizeQuality?: "high"
		}
	) => Promise<{ readonly width: number; readonly height: number; close(): void }>
	readonly OffscreenCanvas: new (
		width: number,
		height: number
	) => {
		width: number
		height: number
		getContext(type: "2d"): {
			imageSmoothingEnabled: boolean
			imageSmoothingQuality: "low" | "medium" | "high"
			drawImage(image: unknown, x: number, y: number, width: number, height: number): void
			getImageData(x: number, y: number, width: number, height: number): { readonly data: Uint8ClampedArray }
		} | null
		convertToBlob?(options: { readonly type: string; readonly quality: number }): Promise<PdfBlobLike & { readonly type: string }>
	}
	readonly Blob: new (parts: readonly unknown[], options: { readonly type: string }) => PdfBlobLike
}

const MIME: Record<PdfImageFormat, string> = {
	png: "image/png",
	jpeg: "image/jpeg",
	gif: "image/gif",
	bmp: "image/bmp",
	tiff: "image/tiff",
	webp: "image/webp"
}

// WebCodecs' ImageDecoder, as the PNG decoders below use it.
export interface PngFrameDecoder {
	new (init: {
		readonly type: string
		readonly data: Uint8Array
		readonly premultiplyAlpha?: "none"
		readonly colorSpaceConversion?: "none"
	}): {
		decode(): Promise<{ readonly image: { readonly displayWidth?: number; readonly displayHeight?: number; close(): void } }>
		close(): void
	}
}

// Firefox decodes the Blob a worker's createImageBitmap is given on the page's main thread (hundreds of milliseconds
// for a large PNG; its JPEGs and other engines' decodes stay off the page). There a PNG is decoded through
// ImageDecoder instead, whose frame is drawn without decoding again; elsewhere undefined.
export function geckoPngDecoder(scope: object): PngFrameDecoder | undefined {
	const decoder: unknown = Reflect.get(scope, "ImageDecoder")
	const navigator: unknown = Reflect.get(scope, "navigator")
	const agent: unknown = typeof navigator === "object" && navigator !== null ? Reflect.get(navigator, "userAgent") : undefined

	return typeof decoder === "function" && typeof agent === "string" && /\bFirefox\//u.test(agent)
		? (decoder as PngFrameDecoder)
		: undefined
}

// The platform decoder of browsers and workers: createImageBitmap without premultiplying or colour
// conversion, read back through an OffscreenCanvas. Undefined where either is missing.
export function platformImageDecoder(): PdfImageDecoder | undefined {
	const globals: { readonly [K in keyof DecoderGlobals]: unknown } = {
		createImageBitmap: Reflect.get(globalThis, "createImageBitmap"),
		OffscreenCanvas: Reflect.get(globalThis, "OffscreenCanvas"),
		Blob: Reflect.get(globalThis, "Blob")
	}

	if (
		typeof globals.createImageBitmap !== "function" ||
		typeof globals.OffscreenCanvas !== "function" ||
		typeof globals.Blob !== "function"
	) {
		return undefined
	}

	// createImageBitmap is a method of the global scope: called through another object it throws.
	const platform: DecoderGlobals = {
		...(globals as DecoderGlobals),
		createImageBitmap: (globals.createImageBitmap as DecoderGlobals["createImageBitmap"]).bind(globalThis)
	}

	const frames = geckoPngDecoder(globalThis)

	// The picture drawn on a canvas of its own size, or of its reduced size for `target` (so neither the canvas nor
	// the pixels read back are ever full size then); `use` reads the canvas before it is released. With the
	// `upright` size the header declares, the bitmap itself is decoded at the reduced size, so no full-size copy of
	// the pixels exists at all.
	const drawn = async <T>(
		data: PdfImageData,
		format: PdfImageFormat,
		maxPixels: number,
		target: PdfImageTarget | undefined,
		upright: PdfImageSize | undefined,
		use: (
			canvas: InstanceType<DecoderGlobals["OffscreenCanvas"]>,
			context: NonNullable<ReturnType<InstanceType<DecoderGlobals["OffscreenCanvas"]>["getContext"]>>,
			width: number,
			height: number,
			reduced: boolean
		) => Promise<T>
	): Promise<T> => {
		if (upright !== undefined && upright.width * upright.height > maxPixels)
			throw new PdfWriteError("imageTooLarge", `The image declares ${upright.width * upright.height} pixels`)

		const frame = format === "png" && frames !== undefined ? await decodedFrame(frames, data) : undefined
		const resize =
			frame === undefined && target !== undefined && upright !== undefined
				? reducedSize(upright.width, upright.height, target)
				: undefined
		let bitmap: { readonly width: number; readonly height: number; close(): void }

		try {
			bitmap =
				frame ??
				(await platform.createImageBitmap(
					data instanceof Uint8Array ? new platform.Blob([data], { type: MIME[format] }) : data,
					resize === undefined
						? { premultiplyAlpha: "none", colorSpaceConversion: "none" }
						: {
								premultiplyAlpha: "none",
								colorSpaceConversion: "none",
								resizeWidth: resize.width,
								resizeHeight: resize.height,
								resizeQuality: "high"
							}
				))
		} catch {
			throw new PdfWriteError("imageUnsupported", `The platform cannot decode this ${format} image`)
		}

		let canvas: InstanceType<DecoderGlobals["OffscreenCanvas"]> | undefined

		try {
			if (bitmap.width * bitmap.height > maxPixels)
				throw new PdfWriteError("imageTooLarge", `The image has ${bitmap.width * bitmap.height} pixels`)

			// The bitmap is upright: createImageBitmap always applies EXIF orientation ("none" is gone from the
			// standard and treated as "from-image"); ImageDecoder frames only serve PNG, which carries none here. A
			// bitmap already decoded at the reduced size is drawn as it is (`upright` comes only for pixels stored
			// upright, so the resize never applies across a turn); a platform that ignored the resize gets the
			// reduction from the canvas draw instead.
			const resized = resize !== undefined && bitmap.width === resize.width && bitmap.height === resize.height
			const size = resized || target === undefined ? undefined : reducedSize(bitmap.width, bitmap.height, target)
			const width = size?.width ?? bitmap.width
			const height = size?.height ?? bitmap.height

			canvas = new platform.OffscreenCanvas(width, height)

			const context = canvas.getContext("2d")

			if (context === null) throw new PdfWriteError("imageUnsupported", "No 2D canvas")

			context.imageSmoothingEnabled = true
			context.imageSmoothingQuality = "high"
			context.drawImage(bitmap, 0, 0, width, height)
			bitmap.close()

			return await use(canvas, context, width, height, resized || size !== undefined)
		} finally {
			bitmap.close()

			if (canvas !== undefined) {
				canvas.width = 0
				canvas.height = 0
			}
		}
	}

	return {
		decode(data, format, maxPixels, target, upright) {
			return drawn(data, format, maxPixels, target, upright, async (_canvas, context, width, height, reduced) => {
				const pixels = context.getImageData(0, 0, width, height).data

				return { width, height, rgba: new Uint8Array(pixels.buffer, pixels.byteOffset, pixels.length), oriented: true, reduced }
			})
		},
		reencodeJpeg(data, target, quality, maxPixels, upright) {
			return drawn(data, "jpeg", maxPixels, target, upright, async (canvas, _context, width, height, reduced) => {
				if (!reduced || canvas.convertToBlob === undefined) return undefined

				const blob = await canvas.convertToBlob({ type: "image/jpeg", quality })

				if (blob.type !== "image/jpeg") return undefined

				return { width, height, bytes: new Uint8Array(await blob.arrayBuffer()) }
			})
		}
	}
}

// A PNG's first frame through ImageDecoder, as a drawable of its size; undefined when it fails (the caller decodes
// the Blob).
async function decodedFrame(
	Decoder: PngFrameDecoder,
	data: PdfImageData
): Promise<{ readonly width: number; readonly height: number; close(): void } | undefined> {
	let decoder: InstanceType<PngFrameDecoder> | undefined

	try {
		const bytes = data instanceof Uint8Array ? data : new Uint8Array(await data.arrayBuffer())

		decoder = new Decoder({ type: "image/png", data: bytes, premultiplyAlpha: "none", colorSpaceConversion: "none" })

		const { image } = await decoder.decode()
		const width = image.displayWidth ?? 0
		const height = image.displayHeight ?? 0

		if (!(width > 0 && height > 0)) {
			image.close()

			return undefined
		}

		return Object.assign(image, { width, height })
	} catch {
		return undefined
	} finally {
		decoder?.close()
	}
}

// Splits straight RGBA into RGB and alpha; alpha is null when every pixel is opaque. `inPlace` packs the RGB into the
// front of `rgba` itself (each pixel is read before its bytes are overwritten) rather than into a new array.
export function splitAlpha(
	rgba: Uint8Array,
	pixels: number,
	inPlace: boolean = false
): { readonly rgb: Uint8Array; readonly alpha: Uint8Array | null } {
	const rgb = inPlace ? rgba.subarray(0, pixels * 3) : new Uint8Array(pixels * 3)
	let alpha: Uint8Array | null = null

	for (let pixel = 0, from = 0, to = 0; pixel < pixels; pixel++, from += 4, to += 3) {
		const r = rgba[from] ?? 0
		const g = rgba[from + 1] ?? 0
		const b = rgba[from + 2] ?? 0
		const a = rgba[from + 3] ?? 255

		rgb[to] = r
		rgb[to + 1] = g
		rgb[to + 2] = b

		if (a !== 255 && alpha === null) {
			alpha = new Uint8Array(pixels).fill(255)
		}
		if (alpha !== null) alpha[pixel] = a
	}

	return { rgb, alpha }
}

// The unit square's matrix that draws an image upright for its EXIF orientation, in the y-down space the
// page uses: [a b c d e f] mapping image (u, v) in 0..1 (v down) to the box (0..1 each).
export function orientationMatrix(orientation: number): readonly [number, number, number, number, number, number] {
	switch (orientation) {
		case 2:
			return [-1, 0, 0, 1, 1, 0]
		case 3:
			return [-1, 0, 0, -1, 1, 1]
		case 4:
			return [1, 0, 0, -1, 0, 1]
		case 5:
			return [0, 1, 1, 0, 0, 0]
		case 6:
			return [0, 1, -1, 0, 1, 0]
		case 7:
			return [0, -1, -1, 0, 1, 1]
		case 8:
			return [0, -1, 1, 0, 0, 1]
		default:
			return [1, 0, 0, 1, 0, 0]
	}
}
