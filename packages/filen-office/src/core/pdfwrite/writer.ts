import { imageDimensions } from "../opc/mediaPolicy"
import { sliceClock, type SliceClock, type Slicing } from "../slicing"
import { ByteWriter, concat } from "./bytes"
import {
	platformRandom,
	securityOfKey,
	standardSecurity,
	type PdfProtection,
	type PdfSecurityKey,
	type RandomBytes,
	type SecurityHandler
} from "./crypto"
import { nativeZlibDeflate, type PdfDeflate } from "./deflate"
import { PdfWriteError } from "./errors"
import {
	ByteSource,
	DEFAULT_IMAGE_RESOLUTION,
	DEFAULT_MAX_IMAGE_PIXELS,
	jpegIccProfile,
	platformImageDecoder,
	pngCalibration,
	pngColorKey,
	pngIccProfile,
	pngPassthrough,
	readJpeg,
	readPng,
	sameBytes,
	sampledHash,
	sniffFormat,
	splitAlpha,
	type PdfBlobLike,
	type PdfCalibration,
	type PdfDecodedImage,
	type PdfIccProfile,
	type PdfImageData,
	type PdfImageDecoder,
	type PdfImageFormat,
	type PdfImageTarget,
	reducedSize
} from "./images"
import { xmpMetadata, type PdfAConformance } from "./metadata"
import { mapStrings, pdfDate, pdfName, PdfRef, PdfString, utf8, writeValue, type PdfDict, type PdfValue } from "./objects"
import { NOTE_ICON, NOTE_RGB, PdfPage, type PdfImage, type PdfTextFont } from "./page"
import {
	gradientAlpha,
	gradientKey,
	meshAlpha,
	meshStream,
	shadingDict,
	type PdfGradient,
	type PdfMesh,
	type PdfMeshStream
} from "./shading"
import { srgbProfile } from "./srgbProfile"
import { StructTree, type PdfStructOptions } from "./tagged"

// The document writer: PDF 1.7 (ISO 32000-1) with a cross-reference stream and object streams (§7.5.7-8),
// written front to back as it goes. A finished page is compressed and appended at once, and its buffer is
// reused for the next; images are appended when first used; fonts, the structure tree, outlines and the
// catalog come after the pages. The output is a list of parts (bytes and Blob slices) for a Blob.
//
// Peak memory: the compressed output so far, one page's content, and whatever one image or font needs while
// it is written.

// What a document says of itself beyond its title, as Word's "Document properties" export option writes it.
export interface PdfDocumentProperties {
	readonly author?: string | undefined
	readonly subject?: string | undefined
	readonly keywords?: string | undefined
}

export interface PdfAbortSignal {
	readonly aborted: boolean
	readonly reason?: unknown
}

export interface PdfWriterOptions {
	// The title viewers show (Info /Title, XMP dc:title, DisplayDocTitle); a tagged document claims PDF/UA only with one.
	readonly title?: string
	// The document's properties (Info /Author, /Subject, /Keywords and their XMP twins); blank values are none.
	readonly properties?: PdfDocumentProperties
	// BCP 47 language of the document (/Lang).
	readonly lang?: string
	// Tagged PDF with a structure tree, as PDF/UA-1 (ISO 14289-1) asks.
	readonly tagged?: boolean
	// An archival PDF/A file (ISO 19005-2 or -3, level B): an sRGB output intent, the PDF/A identification in the
	// XMP, no image interpolation, CMYK JPEGs converted to RGB and no .notdef glyph shown. It cannot be encrypted:
	// `password` or `securityKey` with it is refused.
	readonly pdfa?: PdfAConformance
	// The same input gives the same bytes: no dates, and the file ID from the content (encryption still takes
	// fresh random salts and IVs unless `random` is given).
	readonly deterministic?: boolean
	// Encrypts with the standard security handler, AES-256: one password as user and owner password, or distinct
	// passwords with restricted permissions.
	readonly password?: string | PdfProtection
	// Encrypts as `password` does, with a key made where the password is (crypto.ts standardSecurityKey); `password`
	// wins when both are given.
	readonly securityKey?: PdfSecurityKey
	readonly signal?: PdfAbortSignal
	readonly slicing?: Slicing
	// Overrides the platform's deflate; null writes streams uncompressed.
	readonly deflate?: PdfDeflate | null
	readonly decoder?: PdfImageDecoder
	readonly maxImagePixels?: number
	// Pixels per inch kept for a picture whose drawn size is known (PdfImageSource.size): more are scaled down, a
	// JPEG with over twice as many on each axis encoded again. 0 keeps every pixel. Default DEFAULT_IMAGE_RESOLUTION.
	readonly imageResolution?: number
	// The quality (0-1) of a JPEG encoded again at fewer pixels. Default 0.9.
	readonly jpegQuality?: number
	// The pages written, by 0-based index among every page the document lays out (a page range): ascending and
	// distinct. The caller paints only these, in order (includesPage), while destinations, bookmarks and links keep
	// naming pages by that index; one on a page left out is dropped. Absent: every page.
	readonly pages?: readonly number[]
	// The random source for encryption and file IDs (tests only).
	readonly random?: RandomBytes
}

// What fonts and other late writers get (see page.ts PdfTextFont.write).
export interface PdfObjectSink {
	allocate(): PdfRef
	// A plain object; it may land in an object stream.
	object(ref: PdfRef, value: PdfValue): void
	// A stream object. `compress` deflates Uint8Array data (dict must not name a Filter then); Blob data and
	// part lists are written as they are.
	stream(ref: PdfRef, dict: PdfDict, data: PdfStreamData, options?: { readonly compress?: boolean }): Promise<void>
	readonly signal: PdfAbortSignal | undefined
	readonly deterministic: boolean
}

export type PdfStreamData = Uint8Array | PdfBlobLike | readonly (Uint8Array | PdfBlobLike)[]

export interface PdfPixelsSource extends PdfDecodedImage {
	// Dedupe key: the same key is embedded once.
	readonly key: string
	readonly interpolate?: boolean
}

export interface PdfImageSource {
	// Passed through as views or Blob slices: must stay unchanged until finish().
	readonly data: PdfImageData
	readonly format?: PdfImageFormat
	// Dedupe key (a part name); without one, the same data object is embedded once.
	readonly key?: string
	// Smooth when scaled up (§8.9.5.3).
	readonly interpolate?: boolean
	// Changes the decoded pixels in place before they are written (a picture's recolouring). The image is then always
	// decoded and shared by `key` alone (none: written each time); with no decoder for it or more pixels than may be decoded,
	// it is written unchanged.
	readonly transform?: (rgba: Uint8Array) => void
	// The largest size the upright picture is drawn at, in px (1/96 in) of the page after every transform (see
	// PdfPage.placedSize): pixels beyond the writer's imageResolution for it are not kept. Without one, all are.
	readonly size?: PlacedSize
}

export type PlacedSize = readonly [width: number, height: number]

// A picture drawn up to this much larger than the size it was scaled down for reuses it.
const REUSE_SLACK = 1.25
// A passthrough JPEG is encoded again only when scaling keeps at most this share of its width and height.
const REENCODE_BELOW = 0.5

export type PdfDestinationTarget = { readonly page: number; readonly x?: number; readonly y?: number }

export interface PdfOutput {
	readonly parts: readonly (Uint8Array | PdfBlobLike)[]
	readonly size: number
}

// Object streams hold at most this many objects (and roughly this many bytes) each.
const OBJECTS_PER_STREAM = 200
const OBJECT_STREAM_BYTES = 128 * 1024

interface OutlineItem {
	readonly title: string
	readonly level: number
	readonly target: PdfDestinationTarget | string
}

// Bytes read for the pixel size a GIF, BMP or WebP header declares (PNG and JPEG sizes come from their own readers).
const IMAGE_HEADER_BYTES = 32

// Mesh streams the writer holds to share them (a document's distinct scenes; more are written again each time).
const MESH_SHARE_BYTES = 16 * 1024 * 1024

// The source drawn at `size` (undefined: at any size, so every pixel is kept).
function sized(source: PdfImageSource, size: PlacedSize | undefined): PdfImageSource {
	if (size === source.size) return source
	if (size !== undefined) return { ...source, size }

	const { size: _dropped, ...rest } = source

	return rest
}

// FNV-1a over a mesh stream's bytes, its bounds and its opacity.
function meshHash(stream: PdfMeshStream, alpha: number): number {
	let hash = 0x811c9dc5

	const mixByte = (byte: number): void => {
		hash = Math.imul(hash ^ byte, 0x01000193)
	}

	for (const byte of stream.data) mixByte(byte)

	const numbers = new Float64Array([...stream.decode, alpha, stream.bitsPerCoordinate])

	for (const byte of new Uint8Array(numbers.buffer)) mixByte(byte)

	return hash >>> 0
}

function equalBytes(a: Uint8Array, b: Uint8Array): boolean {
	if (a.length !== b.length) return false

	for (let k = 0; k < a.length; k++) if (a[k] !== b[k]) return false

	return true
}

function sameNumbers(a: readonly number[], b: readonly number[]): boolean {
	return a.length === b.length && a.every((value, k) => value === b[k])
}

// Two FNV-1a hashes and the length over every byte.
function contentHash(bytes: Uint8Array): string {
	let h1 = 0x811c9dc5
	let h2 = 0x050c5d1f

	for (const byte of bytes) {
		h1 = Math.imul(h1 ^ byte, 0x01000193) >>> 0
		h2 = Math.imul(h2 ^ byte, 0x01000193) >>> 0
		h2 = Math.imul(h2 ^ (h1 & 255), 0x01000193) >>> 0
	}

	return `${bytes.length}:${h1.toString(36)}:${h2.toString(36)}`
}

// A PNG calibration as /CalGray or /CalRGB (ISO 32000-1 §8.6.5.2-3).
function calibratedSpace(calibration: PdfCalibration, components: 1 | 3): PdfValue {
	const { gamma, white, matrix } = calibration

	return components === 1
		? [pdfName("CalGray"), { WhitePoint: [...white], Gamma: gamma }]
		: [pdfName("CalRGB"), { WhitePoint: [...white], Gamma: [gamma, gamma, gamma], Matrix: [...matrix] }]
}

export class PdfWriter implements PdfObjectSink {
	readonly deterministic: boolean
	readonly tagged: boolean
	readonly pdfa: PdfAConformance | undefined
	readonly signal: PdfAbortSignal | undefined
	readonly struct: StructTree
	private readonly parts: (Uint8Array | PdfBlobLike)[] = []
	private offset = 0
	private nextId = 1
	// Cross-reference entries by object number: type (1 offset, 2 in an object stream), field 2, field 3.
	private readonly xrefType: number[] = [0]
	private readonly xrefField2: number[] = [0]
	private readonly xrefField3: number[] = [0]
	private readonly pending = new ByteWriter(OBJECT_STREAM_BYTES + 16384)
	private readonly pendingIds: number[] = []
	private readonly pendingOffsets: number[] = []
	private readonly deflate: PdfDeflate | undefined
	private readonly decoder: PdfImageDecoder | undefined
	private readonly maxImagePixels: number
	private readonly imageResolution: number
	private readonly jpegQuality: number
	// Images written with fewer pixels than their source, and the drawn size each entry asked for (an entry without
	// one is the full picture): a later use drawn larger writes the picture again.
	private readonly reducedImages = new WeakSet<PdfImage>()
	private readonly entrySizes = new WeakMap<Promise<PdfImage>, PlacedSize>()
	private readonly clock: SliceClock | undefined
	private readonly pagesRef: PdfRef
	private readonly pageRefs: PdfRef[] = []
	private readonly pageHeights: number[] = []
	private pageCount = 0
	// With `pages`: the page written for each document page kept, by document page index.
	private readonly kept: ReadonlyMap<number, number> | undefined
	private readonly content = new ByteWriter(64 * 1024)
	private current: PdfPage | undefined
	private finished = false
	private readonly fonts = new Map<PdfTextFont, { readonly name: string; readonly ref: PdfRef }>()
	// By key, else by the data object (weakly: the writer never keeps a source alive for dedupe alone).
	private readonly imagesByKey = new Map<string, Promise<PdfImage>>()
	private readonly imagesByData = new WeakMap<object, Promise<PdfImage>>()
	// Sources by content fingerprint (held weakly where the platform can), for identical bytes in different
	// objects.
	private readonly imagesByHash = new Map<string, { readonly data: () => PdfImageData | undefined; image: Promise<PdfImage> }[]>()
	// Embedded ICC profile streams by content hash, shared by every image that carries the same profile.
	private readonly iccProfiles = new Map<string, PdfRef>()
	private readonly states = new Map<string, { readonly name: string; readonly ref: PdfRef }>()
	// Resources whose painting composites (an ExtGState with alpha, a soft mask or a blend mode, an image with an SMask,
	// a pattern drawing one), by object number: a page using any gets a transparency group.
	private readonly transparent = new Set<number>()
	private readonly gradients = new Map<string, Promise<GradientResources>>()
	// Meshes written so far, by hash of their stream and opacity.
	private readonly meshes = new Map<
		number,
		{
			readonly data: Uint8Array
			readonly decode: readonly number[]
			readonly alpha: number
			readonly bits: number
			readonly resources: Promise<GradientResources>
		}[]
	>()
	private meshBytes = 0
	private readonly destinations = new Map<string, PdfDestinationTarget>()
	// Names whose destination is on a page left out (PdfWriterOptions.pages): bookmarks and links to them are dropped.
	private readonly omittedDestinations = new Set<string>()
	// Link annotations to named destinations, written at the end once every name is known.
	private readonly namedLinks: { readonly ref: PdfRef; readonly annotation: PdfDict; readonly name: string }[] = []
	private readonly outlines: OutlineItem[] = []
	// The note icon's appearance, once written (noteAppearance).
	private noteAppearanceRef: Promise<PdfRef> | undefined = undefined
	private names = 0

	private readonly options: PdfWriterOptions
	private readonly security: SecurityHandler | undefined

	private constructor(options: PdfWriterOptions, security: SecurityHandler | undefined) {
		this.options = options
		this.security = security
		this.deterministic = options.deterministic === true
		this.tagged = options.tagged === true
		this.pdfa = options.pdfa
		this.signal = options.signal
		this.struct = new StructTree()
		this.deflate = options.deflate === null ? undefined : (options.deflate ?? nativeZlibDeflate())
		this.decoder = options.decoder ?? platformImageDecoder()
		this.maxImagePixels = options.maxImagePixels ?? DEFAULT_MAX_IMAGE_PIXELS
		this.imageResolution = Math.max(0, options.imageResolution ?? DEFAULT_IMAGE_RESOLUTION)
		this.jpegQuality = Math.min(1, Math.max(0, options.jpegQuality ?? 0.9))
		this.clock = options.slicing === undefined ? undefined : sliceClock(options.slicing)
		this.kept = options.pages === undefined ? undefined : new Map(options.pages.map((page, index) => [page, index]))
		this.pagesRef = this.allocate()
		// A binary comment marks the file as binary (§7.5.2).
		this.emit(new Uint8Array([...utf8("%PDF-1.7\n%"), 0xe2, 0xe3, 0xcf, 0xd3, 0x0a]))
	}

	static async create(options: PdfWriterOptions = {}): Promise<PdfWriter> {
		// Salts, keys and IVs always come from the platform's CSPRNG unless a test passes its own source.
		const random = options.random ?? platformRandom

		// A PDF/A file has no Encrypt entry.
		if (options.pdfa !== undefined && (options.password !== undefined || options.securityKey !== undefined))
			throw new PdfWriteError("conformance", "A PDF/A file cannot be encrypted")

		if (options.pages !== undefined) {
			if (options.pages.length === 0) throw new PdfWriteError("state", "A PDF needs at least one page")

			let previous = -1

			for (const page of options.pages) {
				if (!Number.isSafeInteger(page) || page <= previous)
					throw new PdfWriteError("state", "The pages written must be ascending, distinct page indices")

				previous = page
			}
		}

		const security =
			options.password !== undefined
				? await standardSecurity(options.password, random)
				: options.securityKey === undefined
					? undefined
					: securityOfKey(options.securityKey, random)

		return new PdfWriter(options, security)
	}

	private checkAbort(): void {
		const signal = this.signal

		if (signal?.aborted === true) {
			throw signal.reason ?? Object.assign(new Error("The PDF export was aborted"), { name: "AbortError" })
		}
	}

	// Gives the host a turn when the slice is up (call between pieces of long work).
	async yieldIfDue(): Promise<void> {
		this.checkAbort()

		if (this.clock?.due === true) await this.clock.pause()

		this.checkAbort()
	}

	allocate(): PdfRef {
		const id = this.nextId++

		this.xrefType[id] = 0
		this.xrefField2[id] = 0
		this.xrefField3[id] = 0

		return new PdfRef(id)
	}

	private emit(part: Uint8Array | PdfBlobLike): void {
		this.parts.push(part)
		this.offset += part instanceof Uint8Array ? part.length : part.size
	}

	object(ref: PdfRef, value: PdfValue): void {
		if (this.finished) throw new PdfWriteError("state", "The document is finished")

		this.pendingIds.push(ref.id)
		this.pendingOffsets.push(this.pending.length)
		writeValue(this.pending, value)
		this.pending.newline()
	}

	private async flushObjectsIfFull(): Promise<void> {
		if (this.pendingIds.length >= OBJECTS_PER_STREAM || this.pending.length >= OBJECT_STREAM_BYTES) await this.flushObjects()
	}

	// Writes the pending objects as one object stream (§7.5.7); strings inside are encrypted with the stream.
	private async flushObjects(): Promise<void> {
		if (this.pendingIds.length === 0) return

		const header = new ByteWriter(this.pendingIds.length * 12)

		this.pendingIds.forEach((id, index) => {
			header
				.int(id)
				.space()
				.int(this.pendingOffsets[index] ?? 0)
				.space()
		})

		const data = concat([header.view(), this.pending.view()])
		const ref = this.allocate()
		const count = this.pendingIds.length

		this.pendingIds.forEach((id, index) => {
			this.xrefType[id] = 2
			this.xrefField2[id] = ref.id
			this.xrefField3[id] = index
		})
		this.pendingIds.length = 0
		this.pendingOffsets.length = 0
		this.pending.reset()

		await this.stream(ref, { Type: pdfName("ObjStm"), N: count, First: header.length }, data, { compress: true })
	}

	async stream(ref: PdfRef, dict: PdfDict, data: PdfStreamData, options: { readonly compress?: boolean } = {}): Promise<void> {
		this.checkAbort()

		let parts: readonly (Uint8Array | PdfBlobLike)[] =
			data instanceof Uint8Array || !Array.isArray(data) ? [data as Uint8Array | PdfBlobLike] : data
		let filter: PdfDict = {}

		if (options.compress === true && this.deflate !== undefined) {
			const raw = parts.length === 1 && parts[0] instanceof Uint8Array ? parts[0] : await readAll(parts)

			parts = [await this.deflate(raw)]
			filter = { Filter: pdfName("FlateDecode") }
		}

		let entries: PdfDict = dict

		if (this.security !== undefined) {
			const security = this.security

			parts = [await security.encrypt(await readAll(parts))]
			entries = (await mapStrings(dict, bytes => security.encrypt(bytes))) as PdfDict
		}

		let length = 0

		for (const part of parts) length += part instanceof Uint8Array ? part.length : part.size

		this.checkAbort()
		this.xrefType[ref.id] = 1
		this.xrefField2[ref.id] = this.offset

		const head = new ByteWriter(256)

		head.int(ref.id).ascii(" 0 obj\n")
		writeValue(head, { ...entries, ...filter, Length: length })
		head.ascii("\nstream\n")
		this.emit(head.take())

		for (const part of parts) this.emit(part)

		this.emit(ENDSTREAM)
	}

	// A plain object outside object streams (the encryption dictionary must be, §7.5.7).
	private direct(ref: PdfRef, value: PdfValue): void {
		const out = new ByteWriter(256)

		this.xrefType[ref.id] = 1
		this.xrefField2[ref.id] = this.offset
		out.int(ref.id).ascii(" 0 obj\n")
		writeValue(out, value)
		out.ascii("\nendobj\n")
		this.emit(out.take())
	}

	private name(prefix: string): string {
		return `${prefix}${++this.names}`
	}

	// --- pages

	// Starts a page of `width` x `height` px (96 per inch).
	beginPage(width: number, height: number): PdfPage {
		if (this.finished) throw new PdfWriteError("state", "The document is finished")
		if (this.current !== undefined) throw new PdfWriteError("state", "The previous page is not finished")
		if (this.kept !== undefined && this.pageCount >= this.kept.size)
			throw new PdfWriteError("state", "More pages than the pages written were begun")

		const index = this.pageCount++
		const ref = this.pageRef(index)

		this.pageHeights[index] = height * 0.75
		this.content.reset()
		this.current = new PdfPage(this, index, ref, width, height, this.content)

		return this.current
	}

	// Whether document page `index` is written (PdfWriterOptions.pages): the caller paints only those.
	includesPage(index: number): boolean {
		return this.kept === undefined || this.kept.has(index)
	}

	// The page written for document page `index`, undefined for one left out.
	private writtenPage(index: number): number | undefined {
		return this.kept === undefined ? index : this.kept.get(index)
	}

	// The reference of written page `index`, also before the page is written (links to later pages).
	pageRef(index: number): PdfRef {
		let ref = this.pageRefs[index]

		if (ref === undefined) {
			ref = this.allocate()
			this.pageRefs[index] = ref
		}

		return ref
	}

	async endPage(page: PdfPage): Promise<void> {
		if (page !== this.current) throw new PdfWriteError("state", "Not the current page")

		page.checkBalanced()
		page.finished = true

		const contents = this.allocate()

		// Written as is (no deflate, no encryption), the bytes must outlive the reused buffer.
		const data = this.deflate === undefined && this.security === undefined ? this.content.take() : this.content.view()

		await this.stream(contents, {}, data, { compress: true })

		const resources: Record<string, PdfValue> = {}
		const table = (map: ReadonlyMap<string, PdfRef>): PdfDict | undefined => (map.size === 0 ? undefined : Object.fromEntries(map))

		resources["Font"] = table(page.fonts) ?? null
		resources["XObject"] = table(page.xobjects) ?? null
		resources["ExtGState"] = table(page.extGStates) ?? null
		resources["Shading"] = table(page.shadings) ?? null
		resources["Pattern"] = table(page.patterns) ?? null

		for (const key of Object.keys(resources)) if (resources[key] === null) delete resources[key]

		const structParents = this.tagged ? this.struct.pageKey(page.index) : undefined
		const composites = (map: ReadonlyMap<string, PdfRef>): boolean => {
			for (const ref of map.values()) if (this.transparent.has(ref.id)) return true

			return false
		}

		this.object(page.ref, {
			Type: pdfName("Page"),
			Parent: this.pagesRef,
			MediaBox: [0, 0, round(page.width * 0.75), round(page.height * 0.75)],
			Resources: resources,
			// §11.4.7: compositing in RGB, not the device's or output intent's space; opaque pages stay as they were.
			Group:
				composites(page.extGStates) || composites(page.xobjects) || composites(page.patterns)
					? { Type: pdfName("Group"), S: pdfName("Transparency"), CS: pdfName("DeviceRGB") }
					: undefined,
			Contents: contents,
			Annots: page.annotations.length === 0 ? undefined : page.annotations,
			StructParents: structParents,
			// ISO 14289-1 §7.18.3: annotations in structure order.
			Tabs: this.tagged && page.annotations.length > 0 ? pdfName("S") : undefined
		})

		this.current = undefined
		this.content.reset()
		await this.flushObjectsIfFull()
		await this.yieldIfDue()
	}

	// --- resources

	fontName(font: PdfTextFont): { readonly name: string; readonly ref: PdfRef } {
		let entry = this.fonts.get(font)

		if (entry === undefined) {
			entry = { name: this.name("F"), ref: this.allocate() }
			this.fonts.set(font, entry)
		}

		return entry
	}

	extGState(options: {
		readonly fillAlpha?: number
		readonly strokeAlpha?: number
		readonly blend?: string
		readonly softMask?: PdfRef
	}): { readonly name: string; readonly ref: PdfRef } {
		const key = `${options.fillAlpha ?? ""}|${options.strokeAlpha ?? ""}|${options.blend ?? ""}|${options.softMask?.id ?? ""}`
		let entry = this.states.get(key)

		if (entry === undefined) {
			entry = { name: this.name("GS"), ref: this.allocate() }
			this.states.set(key, entry)

			if (
				(options.fillAlpha !== undefined && round(options.fillAlpha) < 1) ||
				(options.strokeAlpha !== undefined && round(options.strokeAlpha) < 1) ||
				(options.blend !== undefined && options.blend !== "Normal") ||
				options.softMask !== undefined
			)
				this.transparent.add(entry.ref.id)

			this.object(entry.ref, {
				Type: pdfName("ExtGState"),
				ca: options.fillAlpha === undefined ? undefined : round(options.fillAlpha),
				CA: options.strokeAlpha === undefined ? undefined : round(options.strokeAlpha),
				BM: options.blend === undefined ? undefined : pdfName(options.blend),
				SMask: options.softMask === undefined ? undefined : { Type: pdfName("Mask"), S: pdfName("Luminosity"), G: options.softMask }
			})
		}

		return entry
	}

	// A coloured tiling pattern (§8.7.3.3) whose cell `content` draws `image`; `matrix` places pattern space in the
	// page's default space.
	async tilingPattern(cell: {
		readonly width: number
		readonly height: number
		readonly matrix: readonly number[]
		readonly content: Uint8Array
		readonly image: PdfImage
	}): Promise<{ readonly name: string; readonly ref: PdfRef }> {
		const pattern = { name: this.name("P"), ref: this.allocate() }
		const fine = (value: number): number => Math.round(value * 1e6) / 1e6

		if (this.transparent.has(cell.image.ref.id)) this.transparent.add(pattern.ref.id)

		await this.stream(
			pattern.ref,
			{
				Type: pdfName("Pattern"),
				PatternType: 1,
				PaintType: 1,
				TilingType: 1,
				BBox: [0, 0, fine(cell.width), fine(cell.height)],
				XStep: fine(cell.width),
				YStep: fine(cell.height),
				Matrix: cell.matrix.map(fine),
				Resources: { XObject: { [cell.image.name]: cell.image.ref } }
			},
			cell.content,
			{ compress: true }
		)

		return pattern
	}

	gradient(gradient: PdfGradient): Promise<GradientResources> {
		const key = gradientKey(gradient)
		let entry = this.gradients.get(key)

		if (entry === undefined) {
			entry = this.writeGradient(gradient)
			this.gradients.set(key, entry)
		}

		return entry
	}

	private async writeGradient(gradient: PdfGradient): Promise<GradientResources> {
		const shading = { name: this.name("Sh"), ref: this.allocate() }

		this.object(shading.ref, shadingDict(gradient, "rgb"))

		const alpha = gradientAlpha(gradient)

		if (alpha.uniform) {
			return { shading, state: alpha.alpha < 1 ? this.extGState({ fillAlpha: alpha.alpha }) : undefined }
		}

		// The alpha ramp painted in gray inside a transparency group: its luminosity is the mask (§11.6.5.2).
		const maskShading = this.allocate()
		const form = this.allocate()
		const [minX, minY, maxX, maxY] = gradient.bounds

		this.object(maskShading, shadingDict(gradient, "alpha"))
		await this.stream(
			form,
			{
				Type: pdfName("XObject"),
				Subtype: pdfName("Form"),
				BBox: [minX, minY, maxX, maxY].map(round),
				Group: { Type: pdfName("Group"), S: pdfName("Transparency"), CS: pdfName("DeviceGray") },
				Resources: { Shading: { A: maskShading } }
			},
			utf8("/A sh\n"),
			{ compress: false }
		)

		return { shading, state: this.extGState({ softMask: form }) }
	}

	// A luminosity soft mask drawn by `content` (gray operators only, no resources) over `bbox`, in the space the
	// ExtGState is set in (§11.6.5.2): what it leaves black, outside its painting included, is masked out.
	async softMask(
		content: Uint8Array,
		bbox: readonly [number, number, number, number]
	): Promise<{ readonly name: string; readonly ref: PdfRef }> {
		const form = this.allocate()

		await this.stream(
			form,
			{
				Type: pdfName("XObject"),
				Subtype: pdfName("Form"),
				BBox: bbox.map(round),
				Group: { Type: pdfName("Group"), S: pdfName("Transparency"), CS: pdfName("DeviceGray") },
				Resources: {}
			},
			content,
			{ compress: true }
		)

		return this.extGState({ softMask: form })
	}

	// A Gouraud mesh as a shading, written once per document however often it is painted (a scene on a master, a
	// deck's repeated picture): the same stream and opacity share one shading. Undefined for a mesh the stream
	// refuses (bounds that are no page geometry); the caller paints its mean colour.
	async mesh(mesh: PdfMesh): Promise<GradientResources | undefined> {
		const stream = meshStream(mesh.points, mesh.colors)

		if (stream === undefined) return undefined

		const alpha = meshAlpha(mesh.colors)
		const hash = meshHash(stream, alpha)
		const known = this.meshes
			.get(hash)
			?.find(
				entry =>
					entry.alpha === alpha &&
					entry.bits === stream.bitsPerCoordinate &&
					equalBytes(entry.data, stream.data) &&
					sameNumbers(entry.decode, stream.decode)
			)

		if (known !== undefined) return await known.resources

		const shading = { name: this.name("Sh"), ref: this.allocate() }
		const resources = this.stream(
			shading.ref,
			{
				ShadingType: 4,
				ColorSpace: pdfName("DeviceRGB"),
				BitsPerCoordinate: stream.bitsPerCoordinate,
				BitsPerComponent: 8,
				BitsPerFlag: 8,
				Decode: stream.decode.map(value => Math.round(value * 1000) / 1000)
			},
			stream.data,
			{ compress: true }
		).then(() => ({ shading, state: alpha < 1 ? this.extGState({ fillAlpha: alpha }) : undefined }))

		// Kept for sharing within a byte budget (past it a mesh is written again rather than held).
		if (this.meshBytes + stream.data.length <= MESH_SHARE_BYTES) {
			const entries = this.meshes.get(hash) ?? []

			entries.push({ data: stream.data, decode: stream.decode, alpha, bits: stream.bitsPerCoordinate, resources })
			this.meshes.set(hash, entries)
			this.meshBytes += stream.data.length
		}

		return await resources
	}

	// Embeds an image once; refusals throw PdfWriteError.
	image(source: PdfImageSource): Promise<PdfImage> {
		const key = source.key

		if (source.transform !== undefined) {
			const held = key === undefined ? undefined : this.imagesByKey.get(key)
			// A picture the realm cannot decode, or has too many pixels to, is drawn unchanged rather than not at all.
			const write = (size: PlacedSize | undefined): Promise<PdfImage> =>
				this.writeImage(sized(source, size), new ByteSource(source.data)).catch((error: unknown) => {
					if (!(error instanceof PdfWriteError) || (error.reason !== "imageUnsupported" && error.reason !== "imageTooLarge"))
						throw error

					return this.image(sized({ data: source.data, ...(source.format === undefined ? {} : { format: source.format }) }, size))
				})
			const made = held === undefined ? this.track(write(source.size), source.size) : this.fit(held, source.size, write)

			if (key !== undefined) this.imagesByKey.set(key, made)

			return made
		}

		const entry = key === undefined ? this.imagesByData.get(source.data) : this.imagesByKey.get(key)
		const next =
			entry === undefined
				? this.dedupeImage(source)
				: this.fit(entry, source.size, size => this.writeImage(sized(source, size), new ByteSource(source.data)))

		if (next !== entry) {
			if (key === undefined) this.imagesByData.set(source.data, next)
			else this.imagesByKey.set(key, next)
		}

		return next
	}

	// The image embedded under `key` when it serves a picture drawn at `size` as it is; undefined when there is none or
	// it was scaled down for a size much smaller, so image() must be given the source again. A caller can then let a
	// picture's bytes go once it is written and read them again only where a rewrite needs them.
	imageFor(key: string, size: PlacedSize | undefined): Promise<PdfImage> | undefined {
		const entry = this.imagesByKey.get(key)

		return entry !== undefined && this.serves(entry, size) ? entry : undefined
	}

	// Whether an entry serves a picture drawn at `size` without a rewrite: it holds every pixel of its source, or was
	// scaled down for a size at most REUSE_SLACK smaller.
	private serves(entry: Promise<PdfImage>, size: PlacedSize | undefined): boolean {
		const held = this.entrySizes.get(entry)

		return held === undefined || (size !== undefined && size[0] <= held[0] * REUSE_SLACK && size[1] <= held[1] * REUSE_SLACK)
	}

	// Remembers the drawn size an entry was written for, until it turns out to hold every pixel of its source.
	private track(entry: Promise<PdfImage>, size: PlacedSize | undefined): Promise<PdfImage> {
		if (size === undefined || this.imageResolution === 0) return entry

		this.entrySizes.set(entry, size)
		entry.then(
			image => {
				if (!this.reducedImages.has(image)) this.entrySizes.delete(entry)
			},
			() => this.entrySizes.delete(entry)
		)

		return entry
	}

	// An entry for a picture drawn at `size` (undefined: at any size): the held one, unless it was scaled down for a
	// size much smaller, when the picture is written again for the larger of the two (every pixel without a size).
	private fit(
		entry: Promise<PdfImage>,
		size: PlacedSize | undefined,
		write: (size: PlacedSize | undefined) => Promise<PdfImage>
	): Promise<PdfImage> {
		const held = this.entrySizes.get(entry)

		if (held === undefined || this.serves(entry, size)) return entry

		const wanted: PlacedSize | undefined = size === undefined ? undefined : [Math.max(size[0], held[0]), Math.max(size[1], held[1])]

		return this.track(
			entry.then(image => (this.reducedImages.has(image) ? write(wanted) : image)),
			wanted
		)
	}

	// The pixels a picture drawn at `size` needs at the writer's resolution; undefined: all of them.
	private targetOf(size: PlacedSize | undefined): PdfImageTarget | undefined {
		if (size === undefined || this.imageResolution === 0) return undefined

		const [width, height] = size

		if (!(width > 0 && height > 0 && Number.isFinite(width) && Number.isFinite(height))) return undefined

		return { width: Math.ceil((width * this.imageResolution) / 96), height: Math.ceil((height * this.imageResolution) / 96) }
	}

	// The image of an earlier source with the same bytes, else a new one, as an entry tracked for the size its image
	// was written for. Each source object is hashed once (the callers above remember its promise); a fingerprint
	// match is confirmed byte for byte.
	private dedupeImage(source: PdfImageSource): Promise<PdfImage> {
		// `own` (this source's entry) is first read after an await, once it is assigned below.
		const resolve = async (): Promise<PdfImage> => {
			const bytes = new ByteSource(source.data)
			const hash = await sampledHash(bytes)
			let candidates = this.imagesByHash.get(hash)

			if (candidates === undefined) {
				candidates = []
				this.imagesByHash.set(hash, candidates)
			}

			const earlier = [...candidates]

			// Registered before any comparison awaits, so a concurrent call with the same bytes finds this one.
			candidates.push({ data: weakly(source.data), image: own })

			for (const candidate of earlier) {
				const other = candidate.data()

				if (other !== undefined && (await sameBytes(bytes, new ByteSource(other)))) {
					candidate.image = this.fit(candidate.image, source.size, size => this.writeImage(sized(source, size), bytes))

					// The matched image may have been written for a larger size than this source's (or hold every
					// pixel): this entry remembers that size rather than its own.
					const held = this.entrySizes.get(candidate.image)

					if (held === undefined) this.entrySizes.delete(own)
					else this.entrySizes.set(own, held)

					return candidate.image
				}
			}

			return this.writeImage(source, bytes)
		}

		const own = this.track(resolve(), source.size)

		return own
	}

	private async writeImage(source: PdfImageSource, bytes: ByteSource): Promise<PdfImage> {
		this.checkAbort()

		const format = sniffFormat(await bytes.read(0, 16)) ?? source.format

		if (format === undefined) throw new PdfWriteError("imageUnsupported", "Unknown image format")

		const ref = this.allocate()
		const name = this.name("Im")
		const common: PdfDict = {
			Type: pdfName("XObject"),
			Subtype: pdfName("Image"),
			Interpolate: this.interpolate(source.interpolate)
		}
		let orientation = 1
		const transform = source.transform
		const target = this.targetOf(source.size)
		// The size the header declares, checked before decoding; undefined: not known, left to the decoded size.
		let declared: { readonly width: number; readonly height: number } | undefined
		// A PNG eXIf orientation, which a platform decoder may apply (the passthrough does not).
		let pngOrientation = 1
		// The colour space of the RGB a decoder returns for this picture, when not DeviceRGB: a profile, written only
		// once a stream uses it, or a calibration.
		let decodedIcc: PdfIccProfile | undefined
		let decodedCalibration: PdfValue | undefined
		const decodedSpace = async (): Promise<PdfValue | undefined> =>
			decodedIcc !== undefined ? await this.iccSpace(decodedIcc) : decodedCalibration

		if (format === "jpeg") {
			const jpeg = await readJpeg(bytes)

			declared = jpeg

			if (jpeg !== undefined) orientation = jpeg.orientation

			const profile = jpeg === undefined ? undefined : await jpegIccProfile(bytes, jpeg)
			// The profile describes the stored samples, so it holds for the decoded RGB only of RGB data (the platform
			// turns grey and CMYK into RGB without it).
			const icc = profile !== undefined && profile.components === jpeg?.components ? profile : undefined

			if (icc?.components === 3) decodedIcc = icc

			// PDF/A with an RGB output intent has no DeviceCMYK: a CMYK JPEG without its own profile is decoded to RGB.
			if (
				jpeg?.passthrough === true &&
				transform === undefined &&
				!(this.pdfa !== undefined && jpeg.components === 4 && icc === undefined)
			) {
				const again = jpeg.components === 3 ? await this.reencodedJpeg(source, jpeg, target) : undefined

				if (again !== undefined) {
					await this.stream(
						ref,
						{
							...common,
							Width: again.width,
							Height: again.height,
							ColorSpace: (await decodedSpace()) ?? pdfName("DeviceRGB"),
							BitsPerComponent: 8,
							Filter: pdfName("DCTDecode")
						},
						again.bytes
					)

					const image = { ref, name, width: again.width, height: again.height, orientation: 1 }

					this.reducedImages.add(image)

					return image
				}

				const space = jpeg.components === 1 ? "DeviceGray" : jpeg.components === 3 ? "DeviceRGB" : "DeviceCMYK"

				await this.stream(
					ref,
					{
						...common,
						Width: jpeg.width,
						Height: jpeg.height,
						ColorSpace: icc === undefined ? pdfName(space) : await this.iccSpace(icc),
						BitsPerComponent: 8,
						Filter: pdfName("DCTDecode"),
						Decode: jpeg.components === 4 && jpeg.adobe ? [1, 0, 1, 0, 1, 0, 1, 0] : undefined
					},
					bytes.part(0, bytes.size)
				)

				return { ref, name, width: jpeg.width, height: jpeg.height, orientation }
			}
		} else if (format === "png") {
			const png = await readPng(bytes)

			declared = png

			if (png !== undefined) pngOrientation = png.orientation

			const profile = png === undefined ? undefined : await pngIccProfile(bytes, png)
			const calibration = png === undefined ? undefined : pngCalibration(png)
			// The profile must match the samples: grey for grey PNGs, RGB for the rest (PNG §11.3.2.4).
			const gray = png?.colorType === 0 || png?.colorType === 4
			const icc = profile !== undefined && profile.components === (gray ? 1 : 3) ? profile : undefined

			// Decoded pixels are RGB: a grey profile cannot describe them, a grey calibration can (R = G = B).
			if (icc !== undefined) {
				if (!gray) decodedIcc = icc
			} else if (calibration !== undefined) {
				decodedCalibration = calibratedSpace(calibration, 3)
			}

			if (png !== undefined && pngPassthrough(png) && transform === undefined) {
				const smaller = await this.reducedPng(source, png, target)

				if (smaller !== undefined) {
					const image = await this.writeRgba(ref, name, common, smaller, 1, true, decodedSpace)

					this.reducedImages.add(image)

					return image
				}

				const colors = png.colorType === 2 ? 3 : 1
				const palette = png.palette
				const base: PdfValue =
					icc !== undefined
						? gray
							? await this.iccSpace(icc)
							: ((await decodedSpace()) ?? pdfName("DeviceRGB"))
						: calibration !== undefined
							? calibratedSpace(calibration, gray ? 1 : 3)
							: pdfName(gray ? "DeviceGray" : "DeviceRGB")
				const colorSpace: PdfValue =
					png.colorType === 3 && palette !== undefined
						? [
								pdfName("Indexed"),
								base,
								Math.floor(palette.length / 3) - 1,
								new PdfString(palette.subarray(0, Math.floor(palette.length / 3) * 3))
							]
						: base

				await this.stream(
					ref,
					{
						...common,
						Width: png.width,
						Height: png.height,
						ColorSpace: colorSpace,
						BitsPerComponent: png.bitDepth,
						Filter: pdfName("FlateDecode"),
						DecodeParms: { Predictor: 15, Colors: colors, BitsPerComponent: png.bitDepth, Columns: png.width },
						Mask: pngColorKey(png) ?? undefined
					},
					png.data.map(([start, end]) => bytes.part(start, end))
				)

				return { ref, name, width: png.width, height: png.height, orientation }
			}
		}

		if (this.decoder === undefined) throw new PdfWriteError("imageUnsupported", `No decoder for this ${format} image`)

		declared ??= imageDimensions(await bytes.read(0, IMAGE_HEADER_BYTES))

		if (declared !== undefined && declared.width * declared.height > this.maxImagePixels) {
			throw new PdfWriteError("imageTooLarge", `The image declares ${declared.width * declared.height} pixels`)
		}

		// Formats whose pixels are stored upright, and JPEGs and PNGs without a turn, decode straight to the reduced size.
		const upright =
			declared !== undefined &&
			((format === "png" && pngOrientation === 1) || format === "gif" || format === "bmp" || (format === "jpeg" && orientation === 1))
				? { width: declared.width, height: declared.height }
				: undefined
		const decoded = await this.decoder.decode(source.data, format, this.maxImagePixels, target, upright)

		transform?.(decoded.rgba)

		// The decoder's pixels are the writer's: the RGB is packed into them rather than copied.
		const image = await this.writeRgba(ref, name, common, decoded, decoded.oriented === true ? 1 : orientation, true, decodedSpace)

		if (decoded.reduced === true) this.reducedImages.add(image)

		return image
	}

	// A passthrough JPEG with far more pixels than its drawn size needs, scaled down and encoded again; undefined
	// when it stays as it is (no target, little to gain, or the decoder cannot).
	private async reencodedJpeg(
		source: PdfImageSource,
		jpeg: { readonly width: number; readonly height: number; readonly orientation: number },
		target: PdfImageTarget | undefined
	): Promise<{ readonly width: number; readonly height: number; readonly bytes: Uint8Array } | undefined> {
		if (target === undefined || this.decoder?.reencodeJpeg === undefined) return undefined

		const sideways = jpeg.orientation >= 5
		const width = sideways ? jpeg.height : jpeg.width
		const height = sideways ? jpeg.width : jpeg.height
		const size = reducedSize(width, height, target)

		if (size === undefined || size.width > width * REENCODE_BELOW || size.height > height * REENCODE_BELOW) return undefined
		if (width * height > this.maxImagePixels) return undefined

		try {
			return await this.decoder.reencodeJpeg(
				source.data,
				target,
				this.jpegQuality,
				this.maxImagePixels,
				jpeg.orientation === 1 ? { width, height } : undefined
			)
		} catch (error) {
			// Passed through as it is instead.
			if (error instanceof PdfWriteError) return undefined

			throw error
		}
	}

	// A passthrough PNG with far more pixels than its drawn size needs, decoded at that size; undefined when it stays
	// as it is (no target, little to gain, or the decoder cannot). Lossless either way, so any real reduction counts.
	// Only truecolor: the reduced pixels are written as 8-bit RGB, which for grey or palette data (1 to 16 bits a
	// pixel, often bilevel line art) is more bytes than the source and smooths its hard edges. Only upright pixels,
	// so the reduced picture looks like the passthrough, which shows no eXIf turn.
	private async reducedPng(
		source: PdfImageSource,
		png: { readonly width: number; readonly height: number; readonly colorType: number; readonly orientation: number },
		target: PdfImageTarget | undefined
	): Promise<PdfDecodedImage | undefined> {
		if (target === undefined || this.decoder === undefined || png.colorType !== 2 || png.orientation !== 1) return undefined
		if (reducedSize(png.width, png.height, target) === undefined || png.width * png.height > this.maxImagePixels) return undefined

		let decoded: PdfDecodedImage

		try {
			decoded = await this.decoder.decode(source.data, "png", this.maxImagePixels, target, { width: png.width, height: png.height })
		} catch (error) {
			// Passed through as it is instead.
			if (error instanceof PdfWriteError) return undefined

			throw error
		}

		return decoded.reduced === true ? decoded : undefined
	}

	// Straight RGBA pixels (a picture the caller decoded or drew itself, such as an SVG's raster) as an image, written
	// once per key. The pixels are read before the promise settles and not kept.
	pixels(source: PdfPixelsSource): Promise<PdfImage> {
		let entry = this.imagesByKey.get(source.key)

		if (entry === undefined) {
			this.checkAbort()

			const common: PdfDict = {
				Type: pdfName("XObject"),
				Subtype: pdfName("Image"),
				Interpolate: this.interpolate(source.interpolate)
			}

			entry = this.writeRgba(this.allocate(), this.name("Im"), common, source, 1)
			this.imagesByKey.set(source.key, entry)
		}

		return entry
	}

	// /Interpolate for an image: never in PDF/A, where it shall be false.
	private interpolate(wanted: boolean | undefined): true | undefined {
		return wanted === true && this.pdfa === undefined ? true : undefined
	}

	private async writeRgba(
		ref: PdfRef,
		name: string,
		common: PdfDict,
		decoded: PdfDecodedImage,
		orientation: number,
		owned: boolean = false,
		// Resolved once the pixels pass their checks, so a rejected image writes no profile stream.
		colorSpace?: () => Promise<PdfValue | undefined>
	): Promise<PdfImage> {
		const pixels = decoded.width * decoded.height

		if (pixels > this.maxImagePixels) throw new PdfWriteError("imageTooLarge", `The image has ${pixels} pixels`)
		if (!(decoded.width >= 1 && decoded.height >= 1) || decoded.rgba.length < pixels * 4)
			throw new PdfWriteError("imageUnsupported", "The pixels do not fill the image")

		const space = (await colorSpace?.()) ?? pdfName("DeviceRGB")
		const { rgb, alpha } = splitAlpha(decoded.rgba, pixels, owned)
		let mask: PdfRef | undefined

		if (alpha !== null) {
			this.transparent.add(ref.id)
			mask = this.allocate()
			await this.stream(
				mask,
				{ ...common, Width: decoded.width, Height: decoded.height, ColorSpace: pdfName("DeviceGray"), BitsPerComponent: 8 },
				alpha,
				{ compress: true }
			)
		}

		await this.stream(
			ref,
			{ ...common, Width: decoded.width, Height: decoded.height, ColorSpace: space, BitsPerComponent: 8, SMask: mask },
			rgb,
			{ compress: true }
		)

		return { ref, name, width: decoded.width, height: decoded.height, orientation }
	}

	// An embedded profile as [/ICCBased stream] (ISO 32000-1 §8.6.5.5), one stream per distinct profile. No
	// /Alternate: its default by /N is the device space a reader without colour management falls back to.
	private async iccSpace(profile: PdfIccProfile): Promise<PdfValue> {
		const key = `${profile.components}:${contentHash(profile.bytes)}`
		let ref = this.iccProfiles.get(key)

		if (ref === undefined) {
			ref = this.allocate()
			this.iccProfiles.set(key, ref)
			await this.stream(ref, { N: profile.components }, profile.bytes, { compress: true })
		}

		return [pdfName("ICCBased"), ref]
	}

	// --- tagging

	// The MCID for content of `node` on page `page` (undefined in an untagged document).
	mark(node: number, page: number): number | undefined {
		return this.tagged ? this.struct.mark(node, page) : undefined
	}

	structType(node: number): string {
		return this.struct.typeOf(node)
	}

	// Opens a structure element under the current one (no-op id in an untagged document).
	open(type: string, options?: PdfStructOptions): number {
		return this.tagged ? this.struct.open(type, options) : this.struct.root
	}

	close(node: number): void {
		if (this.tagged) this.struct.close(node)
	}

	// --- navigation

	// A destination on a page left out is none: links to it have no Dest and bookmarks to it are dropped.
	destination(name: string, target: PdfDestinationTarget): void {
		if (this.includesPage(target.page)) {
			this.destinations.set(name, target)
			this.omittedDestinations.delete(name)
		} else {
			this.destinations.delete(name)
			this.omittedDestinations.add(name)
		}
	}

	// Whether `name` was last declared on a page left out (PdfWriterOptions.pages).
	omitsDestination(name: string): boolean {
		return this.omittedDestinations.has(name)
	}

	// A link annotation whose /Dest is `name`. A name no destination defines is left out (ISO 32000-1 §12.5.6.5
	// Table 173: Dest is optional; a link with neither Dest nor A does nothing), never left dangling.
	namedLink(ref: PdfRef, annotation: PdfDict, name: string): void {
		this.namedLinks.push({ ref, annotation, name })
	}

	// The normal appearance of a text annotation (a speech bubble, NOTE_ICON pt square, filled with NOTE_RGB), written
	// once. PDF/A requires an appearance stream on every annotation but Link and Popup (ISO 19005-2 §6.3.3).
	noteAppearance(): Promise<PdfRef> {
		let appearance = this.noteAppearanceRef

		if (appearance === undefined) {
			const ref = this.allocate()
			const channel = (shift: number): string => String(round(((NOTE_RGB >>> shift) & 255) / 255))
			const content = new ByteWriter(160).ascii(
				`q ${channel(16)} ${channel(8)} ${channel(0)} rg 0 0 0 RG 0.6 w ` +
					"1.5 6.5 m 1.5 18.5 l 18.5 18.5 l 18.5 6.5 l 9 6.5 l 5 2 l 6 6.5 l h B " +
					"4.5 15 m 15.5 15 l 4.5 12.5 m 15.5 12.5 l 4.5 10 m 11.5 10 l S Q"
			)

			appearance = this.stream(
				ref,
				{
					Type: pdfName("XObject"),
					Subtype: pdfName("Form"),
					BBox: [0, 0, NOTE_ICON, NOTE_ICON],
					Resources: {}
				},
				content.take(),
				{ compress: true }
			).then(() => ref)
			this.noteAppearanceRef = appearance
		}

		return appearance
	}

	// An outline entry (bookmark) at `level` (1 top) for a page position or a named destination, in order.
	// One on a page left out, by position or by a name declared there, is dropped and its kept descendants take its
	// place under its nearest kept ancestor; one to a name never declared is kept without a Dest.
	outline(title: string, level: number, target: PdfDestinationTarget | string): void {
		this.outlines.push({ title, level: Math.max(1, Math.floor(level)), target })
	}

	// [page /XYZ left top null] (§12.3.2.2): positions in px of document page `page`, written or yet to come;
	// undefined for a page left out.
	explicitDestination(page: number, x?: number, y?: number): PdfValue | undefined {
		const written = this.writtenPage(page)

		if (written === undefined) return undefined

		const height = this.pageHeights[written]

		return [
			this.pageRef(written),
			pdfName("XYZ"),
			x === undefined ? null : round(x * 0.75),
			y === undefined || height === undefined ? null : round(height - y * 0.75),
			null
		]
	}

	// --- finish

	async finish(): Promise<PdfOutput> {
		if (this.current !== undefined) throw new PdfWriteError("state", "A page is not finished")
		if (this.finished) throw new PdfWriteError("state", "The document is finished")

		for (const [font, entry] of this.fonts) {
			await font.write(this, entry.ref)
			font.close()
			await this.flushObjectsIfFull()
			await this.yieldIfDue()
		}

		const pages: PdfRef[] = []

		for (let index = 0; index < this.pageCount; index++) pages.push(this.pageRef(index))

		if (this.kept !== undefined && this.pageCount !== this.kept.size)
			throw new PdfWriteError("state", "Fewer pages than the pages written were painted")
		if (this.pageRefs.length > this.pageCount) throw new PdfWriteError("state", "A link targets a page that was never written")

		this.object(this.pagesRef, { Type: pdfName("Pages"), Kids: pages, Count: pages.length })

		const pause = async (): Promise<void> => {
			await this.flushObjectsIfFull()
			await this.yieldIfDue()
		}
		const structRoot = this.tagged
			? await this.struct.write(
					() => this.allocate(),
					(ref, value) => this.object(ref, value),
					pause,
					pages,
					this.pageHeights
				)
			: undefined
		const outlines = await this.writeOutlines(pause)
		for (const link of this.namedLinks) {
			// The same bytes as the name tree's key: a JS string would be written as a text string (UTF-16BE
			// once not ASCII), which no reader matches against the UTF-8 key (ISO 32000-1 §7.9.6 compares bytes).
			this.object(link.ref, {
				...link.annotation,
				Dest: this.destinations.has(link.name) ? new PdfString(utf8Bytes(link.name)) : undefined
			})
		}

		this.namedLinks.length = 0
		await pause()

		let names: PdfDict | undefined

		if (this.destinations.size > 0) {
			const entries = [...this.destinations.entries()]
				.map(([name, target]) => ({ key: utf8Bytes(name), target }))
				.sort((a, b) => compareBytes(a.key, b.key))
			const tree = this.allocate()

			this.object(tree, {
				Names: entries.flatMap(({ key, target }) => [
					new PdfString(key),
					this.explicitDestination(target.page, target.x, target.y) ?? null
				])
			})
			names = { Dests: tree }
		}

		// A blank title is none. PDF/UA wants the title shown (ISO 14289-1 §7.1: dc:title, DisplayDocTitle): a tagged
		// document without one is still tagged but makes no claim a reader would find false.
		const title = nonBlank(this.options.title)
		const properties = this.options.properties
		const author = nonBlank(properties?.author)
		const subject = nonBlank(properties?.subject)
		const keywords = nonBlank(properties?.keywords)
		// One instant for Info and XMP, which must agree (ISO 32000-1 §14.3.2).
		const created = this.deterministic ? undefined : new Date()
		const metadata = this.allocate()

		await this.stream(
			metadata,
			{ Type: pdfName("Metadata"), Subtype: pdfName("XML") },
			xmpMetadata({
				title,
				author,
				subject,
				keywords,
				created,
				lang: this.options.lang,
				pdfua: this.tagged && title !== undefined,
				pdfa: this.pdfa
			})
		)

		const outputIntents = this.pdfa === undefined ? undefined : await this.writeOutputIntent()

		const catalog = this.allocate()

		this.object(catalog, {
			Type: pdfName("Catalog"),
			Pages: this.pagesRef,
			Outlines: outlines,
			PageMode: outlines === undefined ? undefined : pdfName("UseOutlines"),
			Names: names,
			Metadata: metadata,
			OutputIntents: outputIntents,
			Lang: this.options.lang,
			StructTreeRoot: structRoot,
			MarkInfo: this.tagged ? { Marked: true } : undefined,
			ViewerPreferences: title === undefined ? undefined : { DisplayDocTitle: true },
			// AES-256 (revision 6) is ISO 32000-2's; a 1.7 reader knows it as Adobe extension level 8.
			Extensions: this.security === undefined ? undefined : { ADBE: { BaseVersion: pdfName("1.7"), ExtensionLevel: 8 } }
		})

		const info = this.allocate()

		this.object(info, {
			Producer: "Filen",
			Title: title,
			Author: author,
			Subject: subject,
			Keywords: keywords,
			CreationDate: created === undefined ? undefined : pdfDate(created),
			// PDF/A: matched by xmp:ModifyDate.
			ModDate: created === undefined || this.pdfa === undefined ? undefined : pdfDate(created)
		})
		await this.flushObjects()

		let encrypt: PdfRef | undefined

		if (this.security !== undefined) {
			const d = this.security.dictionary

			encrypt = this.allocate()
			this.direct(encrypt, {
				Filter: pdfName("Standard"),
				V: 5,
				R: 6,
				Length: 256,
				CF: { StdCF: { Type: pdfName("CryptFilter"), CFM: pdfName("AESV3"), AuthEvent: pdfName("DocOpen"), Length: 32 } },
				StmF: pdfName("StdCF"),
				StrF: pdfName("StdCF"),
				O: new PdfString(d.O),
				U: new PdfString(d.U),
				OE: new PdfString(d.OE),
				UE: new PdfString(d.UE),
				Perms: new PdfString(d.Perms),
				P: d.P
			})
		}

		await this.writeXref(catalog, info, encrypt)
		this.finished = true

		return { parts: this.parts, size: this.offset }
	}

	// The PDF/A output intent: sRGB, the space every colour the writer paints is in.
	private async writeOutputIntent(): Promise<PdfValue> {
		const profile = this.allocate()

		await this.stream(profile, { N: 3 }, srgbProfile(), { compress: true })

		return [
			{
				Type: pdfName("OutputIntent"),
				S: pdfName("GTS_PDFA1"),
				OutputConditionIdentifier: "sRGB IEC61966-2.1",
				RegistryName: "http://www.color.org",
				Info: "sRGB IEC61966-2.1",
				DestOutputProfile: profile
			}
		]
	}

	private async writeOutlines(pause: () => Promise<void>): Promise<PdfRef | undefined> {
		// Names are resolved only here: a destination may be declared after its bookmark.
		const outlines: OutlineItem[] = []
		const parents: number[] = []
		const children: number[][] = []
		const top: number[] = []
		// The open ancestors by level, dropped ones (index -1) included so their descendants stay at their depth.
		const stackLevels: number[] = []
		const stackIndices: number[] = []
		// Each entry's index among its siblings.
		const positions: number[] = []

		for (const item of this.outlines) {
			while (stackLevels.length > 0 && (stackLevels[stackLevels.length - 1] ?? 0) >= item.level) {
				stackLevels.pop()
				stackIndices.pop()
			}

			const kept = typeof item.target === "string" ? !this.omittedDestinations.has(item.target) : this.includesPage(item.target.page)
			let index = -1

			if (kept) {
				let parent = -1

				for (let at = stackIndices.length - 1; at >= 0 && parent === -1; at--) parent = stackIndices[at] ?? -1

				index = outlines.length
				outlines.push(item)
				children.push([])
				parents[index] = parent

				const siblings = parent === -1 ? top : children[parent]

				positions[index] = siblings?.length ?? 0
				siblings?.push(index)
			}

			stackLevels.push(item.level)
			stackIndices.push(index)
		}

		if (outlines.length === 0) return undefined

		const root = this.allocate()
		const refs = outlines.map(() => this.allocate())

		const counts: number[] = []
		const countOf = (index: number): number => {
			let count = 0

			for (const child of children[index] ?? []) count += 1 + countOf(child)

			counts[index] = count

			return count
		}

		let total = 0

		for (const index of top) total += 1 + countOf(index)

		const siblingsOf = (index: number): number[] => {
			const parent = parents[index] ?? -1

			return parent === -1 ? top : (children[parent] ?? [])
		}

		for (let index = 0; index < outlines.length; index++) {
			const item = outlines[index]
			const ref = refs[index]

			if (item === undefined || ref === undefined) continue
			if (index % 256 === 255) await pause()

			const siblings = siblingsOf(index)
			const position = positions[index] ?? 0
			const kids = children[index] ?? []
			const parent = parents[index] ?? -1
			const target = item.target

			this.object(ref, {
				Title: item.title,
				Parent: parent === -1 ? root : refs[parent],
				Prev: position > 0 ? refs[siblings[position - 1] ?? 0] : undefined,
				Next: position < siblings.length - 1 ? refs[siblings[position + 1] ?? 0] : undefined,
				First: kids.length === 0 ? undefined : refs[kids[0] ?? 0],
				Last: kids.length === 0 ? undefined : refs[kids[kids.length - 1] ?? 0],
				Count: kids.length === 0 ? undefined : counts[index],
				// An undefined name is left out: Dest is optional (ISO 32000-1 §12.3.3 Table 153).
				Dest:
					typeof target !== "string"
						? this.explicitDestination(target.page, target.x, target.y)
						: this.destinations.has(target)
							? new PdfString(utf8Bytes(target))
							: undefined
			})
		}

		this.object(root, {
			Type: pdfName("Outlines"),
			First: refs[top[0] ?? 0],
			Last: refs[top[top.length - 1] ?? 0],
			Count: total
		})

		return root
	}

	// §7.5.8: the cross-reference stream, never encrypted, with the trailer entries.
	private async writeXref(catalog: PdfRef, info: PdfRef, encrypt: PdfRef | undefined): Promise<void> {
		const xref = this.allocate()
		const size = this.nextId
		const position = this.offset

		this.xrefType[xref.id] = 1
		this.xrefField2[xref.id] = position

		const offsetBytes = position < 2 ** 32 ? 4 : 6
		const width = 1 + offsetBytes + 2
		const table = new Uint8Array(size * width)

		for (let id = 0; id < size; id++) {
			const at = id * width
			const type = this.xrefType[id] ?? 0
			let field2 = type === 0 ? 0 : (this.xrefField2[id] ?? 0)
			const field3 = id === 0 ? 0xffff : type === 2 ? (this.xrefField3[id] ?? 0) : 0

			table[at] = type

			for (let k = offsetBytes; k >= 1; k--) {
				table[at + k] = field2 % 256
				field2 = Math.floor(field2 / 256)
			}

			table[at + offsetBytes + 1] = field3 >>> 8
			table[at + offsetBytes + 2] = field3 & 255
		}

		const id = this.documentId()
		const compressed = this.deflate === undefined ? table : await this.deflate(table)
		const head = new ByteWriter(512)

		head.int(xref.id).ascii(" 0 obj\n")
		writeValue(head, {
			Type: pdfName("XRef"),
			Size: size,
			W: [1, offsetBytes, 2],
			Root: catalog,
			Info: info,
			ID: [new PdfString(id), new PdfString(id)],
			Encrypt: encrypt,
			Filter: this.deflate === undefined ? undefined : pdfName("FlateDecode"),
			Length: compressed.length
		})
		head.ascii("\nstream\n")
		this.emit(head.take())
		this.emit(compressed)
		this.emit(ENDSTREAM)
		this.emit(utf8(`startxref\n${position}\n%%EOF\n`))
	}

	// ISO 32000 §14.4: a file identifier, random (or from the title, deterministic).
	private documentId(): Uint8Array {
		if (!this.deterministic) return (this.options.random ?? platformRandom)(16)

		return deterministicRandom(`${this.options.title ?? ""}\u0000${this.pageCount}`)(16)
	}
}

export interface GradientResources {
	readonly shading: { readonly name: string; readonly ref: PdfRef }
	readonly state: { readonly name: string; readonly ref: PdfRef } | undefined
}

const ENDSTREAM = utf8("\nendstream\nendobj\n")

function round(value: number): number {
	return Math.round(value * 1000) / 1000
}

function nonBlank(text: string | undefined): string | undefined {
	return text !== undefined && text.trim().length > 0 ? text : undefined
}

function utf8Bytes(text: string): Uint8Array {
	return utf8(text)
}

function compareBytes(x: Uint8Array, y: Uint8Array): number {
	for (let index = 0; index < Math.min(x.length, y.length); index++) {
		const difference = (x[index] ?? 0) - (y[index] ?? 0)

		if (difference !== 0) return difference
	}

	return x.length - y.length
}

async function readAll(parts: readonly (Uint8Array | PdfBlobLike)[]): Promise<Uint8Array> {
	const chunks: Uint8Array[] = []

	for (const part of parts) chunks.push(part instanceof Uint8Array ? part : new Uint8Array(await part.arrayBuffer()))

	return chunks.length === 1 && chunks[0] !== undefined ? chunks[0] : concat(chunks)
}

// A weak reference where the platform has one (a strong one otherwise: only dedupe memory is at stake).
function weakly(data: PdfImageData): () => PdfImageData | undefined {
	const Weak = Reflect.get(globalThis, "WeakRef") as (new (target: object) => { deref(): object | undefined }) | undefined

	if (typeof Weak !== "function") return () => data

	const ref = new Weak(data)

	return () => ref.deref() as PdfImageData | undefined
}

// A xorshift stream seeded from text: a stable file ID for deterministic output (never for secrets).
function deterministicRandom(seed: string): RandomBytes {
	let state = 0x9e3779b9

	for (const byte of utf8(seed)) state = Math.imul(state ^ byte, 0x01000193) >>> 0

	return length => {
		const out = new Uint8Array(length)

		for (let index = 0; index < length; index++) {
			state ^= state << 13
			state ^= state >>> 17
			state ^= state << 5
			state >>>= 0
			out[index] = state & 255
		}

		return out
	}
}
