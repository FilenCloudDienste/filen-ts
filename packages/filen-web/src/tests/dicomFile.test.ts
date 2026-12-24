import { readFileSync } from "node:fs"
import { join } from "node:path"
import { describe, expect, it, vi } from "vitest"
import {
	DICOM_HEADER_HEAP_PER_BYTE,
	DicomOpenError,
	fileHeld,
	headerCap,
	memorySource,
	rangeSource,
	readHeader,
	type DicomSource
} from "@/features/preview/lib/dicom/dicomFile"
import { imageVerdict, readPixelModule } from "@/features/preview/lib/dicom/pixelModule"
import {
	DICOM_J2K_HEAD_BYTES,
	DicomFrameFailure,
	encapsulatedFrame,
	fragmentIndex,
	nativeFrame,
	samplesView,
	type FrameContext
} from "@/features/preview/lib/dicom/frameDecode"
import { DICOM_MIN_CODE_BLOCK, structureBytes } from "@/features/preview/lib/dicom/budget.logic"
import { jpeg2000Header } from "@/features/preview/lib/dicom/codestream.logic"
import { TAG_VALUE_CHARS, tagLevel, tagValue, textOf } from "@/features/preview/lib/dicom/tagTree"
import { DICOM_WHOLE_MAX_BYTES, type DicomDecoder } from "@/features/preview/lib/dicom/transferSyntax"
import {
	DEFLATED,
	EXPLICIT_BE,
	EXPLICIT_LE,
	IMPLICIT_LE,
	HTJ2K,
	JPEG_2000,
	JPEG_BASELINE,
	JPEG_LS,
	RLE,
	binary,
	dicomFile,
	encapsulated,
	frameOffsets,
	grayModule,
	rleFrame,
	sequence,
	siz,
	text,
	us
} from "@/tests/support/dicomBytes"

// A DICOM file's header read from a growing prefix, its Image Pixel module, its frames under the pixel budget and its
// tags, on files written from scratch.

const MIB = 1024 * 1024
const DECODE = 1024 * MIB
const DECODERS: ReadonlySet<DicomDecoder> = new Set(["native", "rle", "jpegLs", "jpeg2000", "htj2k"])

// A 3×2 CT frame stored 12 bits in 16, signed, with a rescale to Hounsfield units.
function ctFile(syntax: string, extra: ReturnType<typeof text>[] = []): Uint8Array {
	const littleEndian = syntax !== EXPLICIT_BE
	const values = [-5, 0, 2047, -2048, 100, 7]
	const pixels = new Uint8Array(values.length * 2)
	const view = new DataView(pixels.buffer)

	values.forEach((value, i) => {
		view.setUint16(i * 2, value & 0xffff, littleEndian)
	})

	return dicomFile({
		transferSyntax: syntax,
		elements: [
			text(0x00080060, "CS", "CT"),
			text(0x00100010, "PN", "Doe^Jane"),
			...grayModule({ rows: 2, columns: 3, bitsAllocated: 16, bitsStored: 12, highBit: 11, signed: true }),
			text(0x00281050, "DS", "40\\300"),
			text(0x00281051, "DS", "400\\1500"),
			text(0x00281055, "LO", "SOFT\\BONE"),
			text(0x00281052, "DS", "-1024"),
			text(0x00281053, "DS", "1"),
			...extra
		],
		pixelData: pixels
	})
}

// Counts how far into the file reads reach, and how many bytes they read.
function counting(bytes: Uint8Array, size = bytes.length): DicomSource & { reach: () => number; total: () => number } {
	let furthest = 0
	let read = 0

	return {
		size,
		inMemory: false,
		read: (offset, length) => {
			furthest = Math.max(furthest, offset + length)
			read += length

			if (offset + length > bytes.length) throw new DicomOpenError("unreadable", "past the test bytes")

			return bytes.slice(offset, offset + length)
		},
		reach: () => furthest,
		total: () => read
	}
}

function context(file: Uint8Array, decodeBytes = DECODE): { context: FrameContext; source: ReturnType<typeof counting> } {
	const source = counting(file)
	const header = readHeader(source, { decodeBytes })
	const module = readPixelModule(header.dataSet, header.syntax?.littleEndian ?? true)
	const verdict = imageVerdict(module, header.syntax, DECODERS)

	if (verdict.status !== "ok" || header.syntax === null) throw new Error(`not drawable: ${verdict.status}`)

	return {
		source,
		context: {
			module,
			syntax: header.syntax,
			color: verdict.color,
			source: header.pixels,
			budget: { decodeBytes, held: () => fileHeld(header, 0), heap: () => 0, settle: () => undefined, release: () => undefined },
			compressed: null
		}
	}
}

describe("the header", () => {
	it.each([EXPLICIT_LE, IMPLICIT_LE, EXPLICIT_BE])("reads the pixel module in %s", syntax => {
		const header = readHeader(memorySource(ctFile(syntax)), { decodeBytes: DECODE })
		const module = readPixelModule(header.dataSet, header.syntax?.littleEndian ?? true)

		expect(module).toMatchObject({
			rows: 2,
			columns: 3,
			bitsAllocated: 16,
			bitsStored: 12,
			highBit: 11,
			signed: true,
			intercept: -1024,
			modality: "CT",
			frames: 1,
			windows: [
				{ center: 40, width: 400, explanation: "SOFT" },
				{ center: 300, width: 1500, explanation: "BONE" }
			]
		})
		expect(imageVerdict(module, header.syntax, DECODERS)).toEqual({ status: "ok", color: "gray" })
	})

	it("reads a data set with no preamble or meta group", () => {
		const raw = dicomFile({
			transferSyntax: IMPLICIT_LE,
			raw: true,
			elements: [
				text(0x00080060, "CS", "MR"),
				...grayModule({ rows: 1, columns: 1, bitsAllocated: 8, bitsStored: 8, highBit: 7, signed: false })
			],
			pixelData: Uint8Array.from([1, 2])
		})
		const header = readHeader(memorySource(raw), { decodeBytes: DECODE })

		expect(header.transferSyntaxUid).toBe(IMPLICIT_LE)
		expect(readPixelModule(header.dataSet, true).modality).toBe("MR")
	})

	const pixelModule = (elements: ReturnType<typeof text>[], transferSyntax = EXPLICIT_LE) =>
		readPixelModule(readHeader(memorySource(dicomFile({ transferSyntax, elements })), { decodeBytes: DECODE }).dataSet, true)

	it.each([
		["UTF-8", "ISO_IR 192", new TextEncoder().encode("Weichteile\\Schädel"), ["Weichteile", "Schädel"]],
		["Cyrillic", "ISO_IR 144", Uint8Array.from([0x41, 0x5c, 0xba, 0xde, 0xe1, 0xe2, 0xec]), ["A", "Кость"]],
		// Trail bytes of 0x5C, which separate nothing.
		["GB18030", "GB18030", Uint8Array.from([0x81, 0x5c, 0x5c, 0x41]), ["乗", "A"]],
		["ISO 2022 Japanese", "\\ISO 2022 IR 87", Uint8Array.from([0x41, 0x5c, 0x1b, 0x24, 0x42, 0x46, 0x7c, 0x4b, 0x5c]), ["A", "日本"]],
		["NUL-padded", "ISO_IR 100", Uint8Array.from([0x41, 0, 0x5c, 0x42, 0, 0]), ["A", "B"]],
		["blank", "ISO_IR 100", Uint8Array.from([0x20, 0x5c, 0x42, 0x20]), [null, "B"]]
	] as const)("reads the names of a file's windows by its character set: %s", (_name, charset, value, names) => {
		for (const syntax of [EXPLICIT_LE, IMPLICIT_LE]) {
			const { windows } = pixelModule(
				[
					text(0x00080005, "CS", charset),
					text(0x00281050, "DS", "40\\300"),
					text(0x00281051, "DS", "400\\1500"),
					binary(0x00281055, "LO", value)
				],
				syntax
			)

			expect(windows.map(window => window.explanation)).toEqual(names)
		}
	})

	it("keeps each window's name with it when another is unusable, and gives none without the element", () => {
		const windows = (widths: string, extra: ReturnType<typeof text>[] = []) =>
			pixelModule([text(0x00281050, "DS", "10\\20\\30"), text(0x00281051, "DS", widths), ...extra]).windows

		expect(windows("0\\\\5", [text(0x00281055, "LO", "A\\B\\C")])).toEqual([{ center: 30, width: 5, explanation: "C" }])
		expect(windows("1\\2").map(window => window.explanation)).toEqual([null, null])
		expect(windows("1\\2", [text(0x00281055, "LO", "")]).map(window => window.explanation)).toEqual([null, null])
	})

	it("keeps a window narrower than 1 for the functions that take any width", () => {
		const windows = (voi: string, width: string) =>
			pixelModule([text(0x00281050, "DS", "0.25"), text(0x00281051, "DS", width), text(0x00281056, "CS", voi)]).windows

		expect(windows("LINEAR_EXACT", "0.5")).toEqual([{ center: 0.25, width: 0.5, explanation: null }])
		expect(windows("SIGMOID", "0.5")).toHaveLength(1)
		expect(windows("LINEAR", "0.5")).toEqual([])
		expect(windows("LINEAR_EXACT", "0")).toEqual([])
	})

	describe("an enhanced object's functional groups", () => {
		const SHARED = 0x52009229
		const PER_FRAME = 0x52009230
		const ct = text(0x00080060, "CS", "CT")
		const rescale = (intercept: string, slope: string, ...extra: ReturnType<typeof text>[]) =>
			sequence(0x00289145, [[text(0x00281052, "DS", intercept), text(0x00281053, "DS", slope), ...extra]])
		const voi = (center: string, width: string, ...extra: ReturnType<typeof text>[]) =>
			sequence(0x00289132, [[text(0x00281050, "DS", center), text(0x00281051, "DS", width), ...extra]])
		const spacing = sequence(0x00289110, [[text(0x00280030, "DS", "2\\1")]])

		it.each([EXPLICIT_LE, IMPLICIT_LE])("gives the rescale, windows and spacing, in %s", syntax => {
			const shared = pixelModule(
				[
					ct,
					sequence(SHARED, [
						[
							rescale("-1024", "2", text(0x00281054, "LO", "HU")),
							voi("0.4", "0.8", text(0x00281055, "LO", "LUNG"), text(0x00281056, "CS", "LINEAR_EXACT")),
							spacing
						]
					])
				],
				syntax
			)

			expect(shared).toMatchObject({
				slope: 2,
				intercept: -1024,
				hounsfield: true,
				voiFunction: "LINEAR_EXACT",
				windows: [{ center: 0.4, width: 0.8, explanation: "LUNG" }],
				pixelAspect: 2
			})
		})

		it("takes each macro from one place: the root, the shared item, then the first frame's", () => {
			const frames = sequence(PER_FRAME, [
				[rescale("-1000", "3"), voi("1", "10", text(0x00281055, "LO", "FRAME"))],
				[rescale("-2000", "4"), voi("2", "20")]
			])

			expect(pixelModule([ct, sequence(SHARED, [[rescale("-1024", "1")]]), frames])).toMatchObject({
				slope: 1,
				intercept: -1024,
				windows: [{ center: 1, width: 10, explanation: "FRAME" }]
			})
			expect(
				pixelModule([ct, text(0x00281052, "DS", "-5"), text(0x00281050, "DS", "7"), text(0x00281051, "DS", "70"), frames])
			).toMatchObject({
				slope: 1,
				intercept: -5,
				windows: [{ center: 7, width: 70, explanation: null }]
			})
			expect(pixelModule([ct, sequence(SHARED, []), sequence(PER_FRAME, [])])).toMatchObject({ slope: 1, intercept: 0, windows: [] })
		})

		it("calls CT values Hounsfield units unless groups give no rescale or its type says otherwise", () => {
			expect(pixelModule([ct]).hounsfield).toBe(true)
			expect(pixelModule([text(0x00080060, "CS", "MR")]).hounsfield).toBe(false)
			expect(pixelModule([ct, sequence(SHARED, [[spacing]])]).hounsfield).toBe(false)
			expect(pixelModule([ct, text(0x00281052, "DS", "0"), sequence(SHARED, [[spacing]])]).hounsfield).toBe(true)
			expect(pixelModule([ct, sequence(SHARED, [[rescale("0", "1", text(0x00281054, "LO", "MGML"))]])]).hounsfield).toBe(false)
			expect(pixelModule([ct, text(0x00281052, "DS", "0"), text(0x00281054, "LO", "HU")]).hounsfield).toBe(true)
			expect(pixelModule([ct, text(0x00281052, "DS", "0"), text(0x00281054, "LO", "US")]).hounsfield).toBe(false)
		})
	})

	it("refuses what is not DICOM", () => {
		expect(() => readHeader(memorySource(new TextEncoder().encode("hello, world ".repeat(20))), { decodeBytes: DECODE })).toThrow(
			expect.objectContaining({ reason: "notDicom" })
		)
	})

	it("grows its prefix until Pixel Data's header, reading none of the pixels", () => {
		// 1.5 MiB of private data before the pixels: the first 1 MiB prefix ends inside it.
		const file = ctFile(EXPLICIT_LE, [binary(0x00091010, "OB", new Uint8Array(1.5 * MIB))])
		const big = new Uint8Array(file.length + 8 * MIB)

		big.set(file)

		const source = counting(big, big.length)
		const header = readHeader(source, { decodeBytes: DECODE })

		expect(header.dataSet.elements["x7fe00010"]).toBeDefined()
		expect(source.reach()).toBe(2 * MIB)
	})

	it("charges the parsed header's heap, and a prefix copied to parse it, against the frames' budget", () => {
		const file = ctFile(EXPLICIT_LE)
		const inMemory = readHeader(memorySource(file), { decodeBytes: DECODE })
		const pixelOffset = inMemory.dataSet.elements["x7fe00010"]?.dataOffset ?? 0
		const ranged = readHeader(counting(file), { decodeBytes: DECODE })

		expect(inMemory.headerBytes).toBe(pixelOffset * DICOM_HEADER_HEAP_PER_BYTE)
		expect(ranged.headerBytes).toBe(pixelOffset * DICOM_HEADER_HEAP_PER_BYTE + file.length)
		expect(fileHeld(inMemory, file.length)).toBe(file.length + inMemory.headerBytes)

		// The 3×2 frame: its 12 bytes, 12 more swapped out of them and 48 drawn.
		const { context: frame } = context(file)
		const fits = ranged.headerBytes + 72

		expect(nativeFrame({ ...frame, budget: { ...frame.budget, decodeBytes: fits } }, 0).rows).toBe(2)
		expect(() => nativeFrame({ ...frame, budget: { ...frame.budget, decodeBytes: fits - 1 } }, 0)).toThrow(
			expect.objectContaining({ reason: "tooLarge" })
		)
	})

	it("stops at the header cap, a share of the budget", () => {
		expect(headerCap(DECODE)).toBe(32 * MIB)
		expect(headerCap(384 * MIB)).toBe(12 * MIB)

		const file = ctFile(EXPLICIT_LE, [binary(0x00091010, "OB", new Uint8Array(3 * MIB))])

		expect(() => readHeader(memorySource(file), { decodeBytes: 2 * 32 * MIB })).toThrow(expect.objectContaining({ reason: "tooLarge" }))
	})

	it("inflates a deflated data set once, under what is left of the budget", () => {
		const file = ctFile(DEFLATED)
		const header = readHeader(memorySource(file), { decodeBytes: DECODE })

		expect(header.syntax?.deflated).toBe(true)
		expect(header.heldBytes).toBeGreaterThan(file.length / 2)
		expect(readPixelModule(header.dataSet, true).rows).toBe(2)
		// The inflated data set is past what is left once the file is held.
		expect(() => readHeader(memorySource(file), { decodeBytes: file.length + 16 })).toThrow(
			expect.objectContaining({ reason: "tooLarge" })
		)
	})

	it("reads a deflated data set's elements from after its header, whatever its preamble holds", () => {
		const tags = (file: Uint8Array) => {
			const header = readHeader(memorySource(file), { decodeBytes: DECODE })

			return tagLevel(header.dataSet, [], textOf(header.dataSet, null)).rows.map(row => [row.tag, row.value])
		}
		const plain = tags(ctFile(EXPLICIT_LE))
		const file = ctFile(DEFLATED)
		const deflated = plain.map(([tag, value]) => [tag, tag === "(0002,0010)" ? DEFLATED : value])

		// The meta group's own length follows its transfer syntax's.
		const comparable = (rows: (string | null | undefined)[][]) => rows.filter(([tag]) => tag !== "(0002,0000)")

		expect(comparable(tags(file))).toEqual(comparable(deflated))

		// A TIFF header in the preamble (a dual-personality file).
		file.set([0x49, 0x49, 0x2a, 0, 0x08, 0, 0, 0, 0xff, 0xff, 0xff, 0xff], 0)
		expect(comparable(tags(file))).toEqual(comparable(deflated))
	})

	it("grows a deflated data set's prefix until Pixel Data's header", () => {
		const file = ctFile(DEFLATED, [binary(0x00091010, "OB", new Uint8Array(1.5 * MIB))])
		const header = readHeader(memorySource(file), { decodeBytes: DECODE })
		const pixels = readPixelModule(header.dataSet, true).pixelData

		expect(pixels?.length).toBe(12)
		expect([...header.pixels.read(pixels?.offset ?? 0, 4)]).toEqual([0xfb, 0xff, 0, 0])
	})

	it("calls a header damaged at once when no longer prefix could mend it, rather than reading up to the cap", () => {
		// A ranged file of 64 MiB whose first prefix holds the meta group, then `body`.
		const ranged = (body: number[]) => {
			const head = dicomFile({ transferSyntax: EXPLICIT_LE, elements: [text(0x00080060, "CS", "CT")] })
			const big = new Uint8Array(64 * MIB)

			big.set(head)
			big.set(body, head.length)

			return counting(big)
		}
		const le16 = (value: number) => [value & 0xff, value >> 8]
		const le32 = (value: number) => [...le16(value & 0xffff), ...le16(value >>> 16)]

		// An OB value of 4 GiB, past the end of the file.
		const huge = ranged([...le16(0x0009), ...le16(0x1010), 0x4f, 0x42, 0, 0, ...le32(0xfffffff0)])

		expect(() => readHeader(huge, { decodeBytes: DECODE })).toThrow(expect.objectContaining({ reason: "damaged" }))
		expect(huge.reach()).toBe(MIB)

		// Sequences nested deeper than the parser's stack.
		const nested: number[] = []

		for (let depth = 0; depth < 40_000; depth++) {
			nested.push(...le16(0x0040), ...le16(0xa730), 0x53, 0x51, 0, 0, ...le32(0xffffffff))
			nested.push(...le16(0xfffe), ...le16(0xe000), ...le32(0xffffffff))
		}

		const deep = ranged(nested)

		expect(() => readHeader(deep, { decodeBytes: DECODE })).toThrow(expect.objectContaining({ reason: "damaged" }))
		expect(deep.reach()).toBe(MIB)
	})

	it("refuses a deflated data set over 256 MiB on a ranged origin before reading it", () => {
		const head = ctFile(DEFLATED).subarray(0, 512)
		const read = vi.fn((offset: number, length: number) => {
			if (offset !== 0) throw new Error("read past the head")

			const out = new Uint8Array(length)

			out.set(head.subarray(0, Math.min(length, head.length)))

			return out
		})

		expect(() => readHeader({ size: DICOM_WHOLE_MAX_BYTES + 1, inMemory: false, read }, { decodeBytes: DECODE })).toThrow(
			expect.objectContaining({ reason: "tooLarge" })
		)
		expect(read).toHaveBeenCalledTimes(1)
	})
})

describe("frames", () => {
	it("reads a native frame and its stored values in either byte order", () => {
		for (const syntax of [EXPLICIT_LE, EXPLICIT_BE]) {
			const { context: frame } = context(ctFile(syntax))
			const samples = nativeFrame(frame, 0)

			expect(samples.shift).toBe(0)
			expect([...samples.data].map(raw => ((raw & 0x800) !== 0 ? (raw & 0xfff) - 0x1000 : raw & 0xfff))).toEqual([
				-5, 0, 2047, -2048, 100, 7
			])
		}
	})

	it("refuses a frame over the pixel budget before reading it", () => {
		const { context: frame, source } = context(ctFile(EXPLICIT_LE))
		const header = source.reach()
		const tight: FrameContext = { ...frame, budget: { ...frame.budget, decodeBytes: 50 } }

		expect(() => nativeFrame(tight, 0)).toThrow(DicomFrameFailure)
		expect(source.reach()).toBe(header)
	})

	it("decodes RLE frames from their own fragments", async () => {
		const planes = (n: number) => [Uint8Array.from([n, n + 1]), Uint8Array.from([n + 2, n + 3])]
		const frames = [rleFrame(planes(1)), rleFrame(planes(5))]
		const file = dicomFile({
			transferSyntax: RLE,
			elements: grayModule({ rows: 1, columns: 2, bitsAllocated: 16, bitsStored: 16, highBit: 15, signed: false, frames: 2 }),
			pixelData: encapsulated(frames, frameOffsets(frames))
		})
		const { context: frame } = context(file)
		const index = fragmentIndex(frame)

		if (index === null) throw new Error("no fragments")

		const second = await encapsulatedFrame(frame, index, 1)

		expect([...second.data]).toEqual([0x0507, 0x0608])
	})

	it("bounds an offset table's fragments by the file, before reading them", async () => {
		const last = rleFrame([Uint8Array.from([3, 4])])
		const frames = [rleFrame([Uint8Array.from([1, 2])]), last]
		const file = dicomFile({
			transferSyntax: RLE,
			elements: grayModule({ rows: 1, columns: 2, bitsAllocated: 8, bitsStored: 8, highBit: 7, signed: false, frames: 2 }),
			pixelData: encapsulated(frames, frameOffsets(frames))
		})
		// The second fragment's item claims 4 GiB.
		const second = file.length - 8 - (8 + last.length) + 4

		new DataView(file.buffer).setUint32(second, 0xfffffff0, true)

		const { context: frame, source } = context(file)
		const index = fragmentIndex(frame)

		if (index === null) throw new Error("no fragments")

		await expect(encapsulatedFrame(frame, index, 1)).rejects.toMatchObject({ reason: "damaged" })
		expect(source.reach()).toBeLessThanOrEqual(file.length)
	})

	it("refuses a JPEG 2000 frame no resolution of which fits, from its first bytes, before reading it", async () => {
		const side = 16_384
		const codestream = new Uint8Array(4 * DICOM_J2K_HEAD_BYTES)

		codestream.set(siz(side, side, 1, 16, 2))

		const file = dicomFile({
			transferSyntax: JPEG_2000,
			elements: grayModule({ rows: side, columns: side, bitsAllocated: 16, bitsStored: 16, highBit: 15, signed: false }),
			pixelData: encapsulated([codestream])
		})
		const { context: frame, source } = context(file)
		const decode = vi.fn()
		const index = fragmentIndex(frame)

		if (index === null) throw new Error("no fragments")

		const header = source.total()
		// Two reductions leave 4096² pixels, at 20 bytes each and the encoded frame twice: short of that refuses the frame.
		const tight: FrameContext = { ...frame, compressed: decode, budget: { ...frame.budget, decodeBytes: 4096 * 4096 * 20 } }

		await expect(encapsulatedFrame(tight, index, 0)).rejects.toMatchObject({ reason: "tooLarge" })
		// The item headers and the head of the fragment, not the fragment.
		expect(source.total() - header).toBeLessThan(DICOM_J2K_HEAD_BYTES + 64)

		// Nothing left at all once the frame's bytes are held: refused before even its head is read.
		const before = source.total()
		const spent: FrameContext = { ...frame, compressed: decode, budget: { ...frame.budget, decodeBytes: 1000, held: () => 1000 } }

		await expect(encapsulatedFrame(spent, index, 0)).rejects.toMatchObject({ reason: "tooLarge" })
		expect(source.total()).toBe(before)
		expect(decode).not.toHaveBeenCalled()
	})

	it("tells the worker a codec's need once its frame has decoded, so a grown heap can be let go", async () => {
		const codestream = siz(4, 2, 1, 16, 0)
		const file = dicomFile({
			transferSyntax: JPEG_2000,
			elements: grayModule({ rows: 2, columns: 4, bitsAllocated: 16, bitsStored: 16, highBit: 15, signed: false }),
			pixelData: encapsulated([codestream])
		})
		const { context: frame } = context(file)
		const settle = vi.fn()
		const decoded = {
			data: new Uint16Array(8),
			rows: 2,
			columns: 4,
			samplesPerPixel: 1,
			color: "gray" as const,
			planar: false,
			shift: 0
		}
		const index = fragmentIndex(frame)

		if (index === null) throw new Error("no fragments")

		await encapsulatedFrame({ ...frame, compressed: () => Promise.resolve(decoded), budget: { ...frame.budget, settle } }, index, 0)
		// OpenJPEG: 10 bytes a 16-bit pixel, the encoded frame, and its one tile and code block, in its heap.
		const structure = structureBytes("jpeg2000", { rows: 2, columns: 4, components: 1, tiles: 1, codeBlock: 64 })

		expect(settle).toHaveBeenCalledWith("jpeg2000", 8 * 10 + codestream.length + (codestream.length % 2) + structure)
	})

	// Hostile codestreams of a few hundred bytes that pass every header check and grow a decoder's heap far past a
	// phone's budget, written by the codecs' own encoders (cornerstone codec-openjph 2.4.11 and codec-openjpeg 1.3.6,
	// flat 8-bit content): ht-cb4.j2c, 16 × 16 in 4 × 4 code blocks (OpenJPH's heap: 430 MiB); oj-siz-tiles-1.j2k and
	// -3.j2k, 255 × 256 with SIZ patched to one-pixel tiles, 65,280 of them (OpenJPEG's: 604 and 796 MiB);
	// ht-tile1-head.j2c, the first 4 KiB of a 255 × 256 HTJ2K stream encoded in one-pixel tiles (OpenJPH's: 1.30 GiB).
	const hostile = (name: string) => new Uint8Array(readFileSync(join(__dirname, "fixtures", "dicom", name)))
	const MOBILE = 384 * MIB

	it.each([
		["oj-siz-tiles-1.j2k", JPEG_2000, 1, 604 * MIB],
		["oj-siz-tiles-3.j2k", JPEG_2000, 3, 796 * MIB],
		["ht-tile1-head.j2c", HTJ2K, 1, 1.3 * 1024 * MIB]
	] as const)(
		"counts %s's tiles in its codec's heap, refusing it on a phone before it is decoded",
		async (name, syntax, components, measured) => {
			const codestream = hostile(name)
			const header = jpeg2000Header(codestream)

			expect(header).toMatchObject({ rows: 256, columns: 255, components, tiles: 65_280 })

			if (header === null) throw new Error("no header")

			// What it is charged covers what it was measured to take.
			expect(structureBytes(syntax === HTJ2K ? "htj2k" : "jpeg2000", header)).toBeGreaterThanOrEqual(measured)

			const pixelModule =
				components === 1
					? grayModule({ rows: 256, columns: 255, bitsAllocated: 8, bitsStored: 8, highBit: 7, signed: false })
					: [
							us(0x00280002, 3),
							text(0x00280004, "CS", "RGB"),
							us(0x00280006, 0),
							us(0x00280010, 256),
							us(0x00280011, 255),
							us(0x00280100, 8),
							us(0x00280101, 8),
							us(0x00280102, 7),
							us(0x00280103, 0)
						]
			const file = dicomFile({ transferSyntax: syntax, elements: pixelModule, pixelData: encapsulated([codestream]) })
			const { context: frame } = context(file, MOBILE)
			const decode = vi.fn()
			const index = fragmentIndex(frame)

			if (index === null) throw new Error("no fragments")

			await expect(encapsulatedFrame({ ...frame, compressed: decode }, index, 0)).rejects.toMatchObject({ reason: "tooLarge" })
			expect(decode).not.toHaveBeenCalled()
		}
	)

	it("refuses code blocks under 16 pixels a side before they reach a decoder", async () => {
		const codestream = hostile("ht-cb4.j2c")
		const header = jpeg2000Header(codestream)

		expect(header).toMatchObject({ rows: 16, columns: 16, codeBlock: 4 })
		expect(DICOM_MIN_CODE_BLOCK).toBe(16)
		// Were it decoded, its code blocks would be charged what OpenJPH was measured to take.
		if (header !== null) expect(structureBytes("htj2k", header)).toBeGreaterThanOrEqual(430 * MIB)

		const file = dicomFile({
			transferSyntax: HTJ2K,
			elements: grayModule({ rows: 16, columns: 16, bitsAllocated: 8, bitsStored: 8, highBit: 7, signed: false }),
			pixelData: encapsulated([codestream])
		})
		const { context: frame } = context(file, MOBILE)
		const decode = vi.fn()
		const index = fragmentIndex(frame)

		if (index === null) throw new Error("no fragments")

		await expect(encapsulatedFrame({ ...frame, compressed: decode }, index, 0)).rejects.toMatchObject({ reason: "unsupported" })
		expect(decode).not.toHaveBeenCalled()

		// A component's own COC setting 8-pixel-wide blocks under COD's 64 × 64: its xcb, 6 bytes from the end.
		const main = siz(64, 48, 1, 8, 2, { componentLevels: [{ component: 0, levels: 2 }] })

		main[main.length - 6] = 1
		expect(jpeg2000Header(main)?.codeBlock).toBe(8)
	})

	it("lets a grown codec heap go before refusing the next frame, rather than refusing every frame after it", async () => {
		const side = 2048
		const file = dicomFile({
			transferSyntax: JPEG_LS,
			elements: grayModule({ rows: side, columns: side, bitsAllocated: 16, bitsStored: 16, highBit: 15, signed: false }),
			pixelData: encapsulated([new Uint8Array(64)])
		})
		const { context: frame } = context(file)
		const index = fragmentIndex(frame)

		if (index === null) throw new Error("no fragments")

		// A heap a hostile frame grew to 300 MiB leaves a 320 MiB budget no room for a 2048² frame; a fresh one does.
		let heap = 300 * MIB
		const release = vi.fn(() => {
			heap = 50 * MIB
		})
		const decoded = {
			data: new Uint16Array(4),
			rows: side,
			columns: side,
			samplesPerPixel: 1,
			color: "gray" as const,
			planar: false,
			shift: 0
		}
		const decode = vi.fn(() => Promise.resolve(decoded))
		const budget = { ...frame.budget, decodeBytes: 320 * MIB, heap: () => heap, release }

		await expect(encapsulatedFrame({ ...frame, compressed: decode, budget }, index, 0)).resolves.toBe(decoded)
		expect(release).toHaveBeenCalledWith("jpegLs")
		expect(decode).toHaveBeenCalledTimes(1)

		// A frame no fresh heap would fit is still refused, the heap let go once.
		heap = 300 * MIB
		release.mockClear()
		await expect(
			encapsulatedFrame({ ...frame, compressed: decode, budget: { ...budget, decodeBytes: 60 * MIB } }, index, 0)
		).rejects.toMatchObject({
			reason: "tooLarge"
		})
		expect(release).toHaveBeenCalledTimes(1)
	})

	it("reads a range only within the file, allocating nothing for a read past its end", () => {
		const readInto = vi.fn((out: Uint8Array) => out.length)
		const source = rangeSource(100, readInto)

		expect(source.read(90, 10)).toHaveLength(10)
		expect(() => source.read(90, 0xfffffff0)).toThrow(expect.objectContaining({ reason: "damaged" }))
		expect(() => source.read(-1, 1)).toThrow(DicomOpenError)
		expect(readInto).toHaveBeenCalledTimes(1)
	})

	it("calls a frame's pixel data damaged when the value is shorter than its frames", () => {
		const file = dicomFile({
			transferSyntax: EXPLICIT_LE,
			elements: grayModule({ rows: 4, columns: 4, bitsAllocated: 16, bitsStored: 16, highBit: 15, signed: false }),
			pixelData: new Uint8Array(8)
		})

		expect(() => nativeFrame(context(file).context, 0)).toThrow(expect.objectContaining({ reason: "damaged" }))
	})
})

describe("the image verdict", () => {
	function verdict(elements: ReturnType<typeof text>[], syntax = EXPLICIT_LE, pixelData: Uint8Array | null = new Uint8Array(4)) {
		const file = dicomFile({ transferSyntax: syntax, elements, ...(pixelData === null ? {} : { pixelData }) })
		const header = readHeader(memorySource(file), { decodeBytes: DECODE })

		return imageVerdict(readPixelModule(header.dataSet, true), header.syntax, DECODERS).status
	}

	const small = grayModule({ rows: 1, columns: 2, bitsAllocated: 16, bitsStored: 12, highBit: 11, signed: false })

	it("tells no image, an encoding without its decoder, damage and size apart", () => {
		expect(verdict(small, EXPLICIT_LE, null)).toBe("noImage")
		expect(verdict(small, JPEG_BASELINE, encapsulated([Uint8Array.from([0xff, 0xd8])]))).toBe("unsupported")
		expect(verdict(grayModule({ rows: 1, columns: 2, bitsAllocated: 16, bitsStored: 17, highBit: 16, signed: false }))).toBe("damaged")
		expect(verdict(grayModule({ rows: 16_385, columns: 1, bitsAllocated: 8, bitsStored: 8, highBit: 7, signed: false }))).toBe(
			"tooLarge"
		)
		expect(
			verdict(grayModule({ rows: 1, columns: 2, bitsAllocated: 16, bitsStored: 12, highBit: 11, signed: false, frames: 2_000_000 }))
		).toBe("tooLarge")
		expect(verdict([...small.filter(element => element.tag !== 0x00280004), text(0x00280004, "CS", "YBR_PARTIAL_420")])).toBe(
			"unsupported"
		)
		expect(verdict(grayModule({ rows: 1, columns: 2, bitsAllocated: 1, bitsStored: 1, highBit: 0, signed: false }))).toBe("unsupported")
	})

	it("needs the palette for PALETTE COLOR", () => {
		const palette = [...small.filter(element => element.tag !== 0x00280004), text(0x00280004, "CS", "PALETTE COLOR")]
		const table = new Uint8Array(4)
		const tables = [0x00281201, 0x00281202, 0x00281203].map(tag => binary(tag, "OW", table))
		const descriptors = [0x00281101, 0x00281102, 0x00281103].map(tag => us(tag, 2, 0, 16))

		expect(verdict(palette)).toBe("unsupported")
		expect(verdict([...palette, ...tables, ...descriptors])).toBe("ok")
	})
})

describe("the tags", () => {
	it("names elements from the dictionary, decodes text by its character set and lists sequences' items", () => {
		const file = dicomFile({
			transferSyntax: EXPLICIT_LE,
			elements: [
				text(0x00080005, "CS", "ISO_IR 192"),
				text(0x00100010, "PN", "Ölçer^Zoë"),
				text(0x00091001, "LO", "vendor"),
				us(0x00280010, 512),
				sequence(0x00081115, [[text(0x0020000e, "UI", "1.2.3")], [text(0x0020000e, "UI", "1.2.4")]])
			]
		})
		const header = readHeader(memorySource(file), { decodeBytes: DECODE })
		const decoder = textOf(header.dataSet, null)
		const root = tagLevel(header.dataSet, [], decoder)
		const byTag = new Map(root.rows.map((row, index) => [row.tag, { row, index }]))

		expect(byTag.get("(0010,0010)")?.row).toMatchObject({ name: "Patient's Name", vr: "PN", value: "Ölçer^Zoë" })
		expect(byTag.get("(0028,0010)")?.row).toMatchObject({ name: "Rows", value: "512" })
		expect(byTag.get("(0009,1001)")?.row).toMatchObject({ name: null, isPrivate: true })

		const series = byTag.get("(0008,1115)")

		expect(series?.row).toMatchObject({ name: "Referenced Series Sequence", children: 2, value: null })

		const items = tagLevel(header.dataSet, [series?.index ?? -1], decoder)

		expect(items.rows.map(row => row.item)).toEqual([1, 2])
		expect(tagLevel(header.dataSet, [series?.index ?? -1, 1], decoder).rows[0]).toMatchObject({ tag: "(0020,000E)", value: "1.2.4" })
	})

	it("decodes a deflated file's text from a buffer TextDecoder takes: browsers refuse a resizable one", () => {
		const decode = Reflect.get(TextDecoder.prototype, "decode")

		vi.spyOn(TextDecoder.prototype, "decode").mockImplementation(function (this: TextDecoder, input, options) {
			const buffer = ArrayBuffer.isView(input) ? input.buffer : input

			if (buffer instanceof ArrayBuffer && buffer.resizable)
				throw new TypeError("The provided ArrayBuffer value must not be resizable")

			return decode.call(this, input, options)
		})

		const header = readHeader(memorySource(ctFile(DEFLATED)), { decodeBytes: DECODE })
		const rootText = textOf(header.dataSet, null)
		const rows = tagLevel(header.dataSet, [], rootText).rows
		const name = rows.findIndex(row => row.tag === "(0010,0010)")

		expect(rows[name]?.value).toBe("Doe^Jane")
		expect(tagValue(header.dataSet, [name], rootText)).toBe("Doe^Jane")
		expect(readPixelModule(header.dataSet, true).windows.map(window => window.explanation)).toEqual(["SOFT", "BONE"])
	})

	it("reads an implicit VR value whose dictionary entry allows US or SS by Pixel Representation", () => {
		const int16 = (value: number) => new Uint8Array(Int16Array.of(value).buffer)
		const rows = (signed: boolean) => {
			const file = dicomFile({
				transferSyntax: IMPLICIT_LE,
				elements: [
					us(0x00280103, signed ? 1 : 0),
					binary(0x00280106, "SS", int16(-5)),
					us(0x00281101, 256, 0, 16),
					binary(0x00281201, "OW", new Uint8Array(4))
				]
			})
			const header = readHeader(memorySource(file), { decodeBytes: DECODE })

			return new Map(tagLevel(header.dataSet, [], textOf(header.dataSet, null)).rows.map(row => [row.tag, row]))
		}

		expect(rows(true).get("(0028,0106)")).toMatchObject({ vr: "SS", value: "-5" })
		expect(rows(false).get("(0028,0106)")).toMatchObject({ vr: "US", value: "65531" })
		expect(rows(false).get("(0028,1101)")).toMatchObject({ vr: "US", value: "256\\0\\16" })
		expect(rows(false).get("(0028,1201)")).toMatchObject({ vr: "OW", value: null })
	})

	it("cuts a long value for its row, and gives the whole of it for a copy", () => {
		const long = "x".repeat(TAG_VALUE_CHARS * 2)
		const many = Array.from({ length: 100 }, (_, i) => i)
		const file = dicomFile({
			transferSyntax: EXPLICIT_LE,
			elements: [text(0x00081030, "LO", long), us(0x00283002, ...many)]
		})
		const header = readHeader(memorySource(file), { decodeBytes: DECODE })
		const rootText = textOf(header.dataSet, null)
		const rows = tagLevel(header.dataSet, [], rootText).rows
		const at = (tag: string) => rows.findIndex(row => row.tag === tag)
		const description = rows[at("(0008,1030)")]
		const lut = rows[at("(0028,3002)")]

		expect(description).toMatchObject({ truncated: true, value: `${"x".repeat(TAG_VALUE_CHARS)}…` })
		expect(tagValue(header.dataSet, [at("(0008,1030)")], rootText)).toBe(long)
		expect(lut?.truncated).toBe(true)
		expect(lut?.value?.endsWith("\\63\\…")).toBe(true)
		expect(tagValue(header.dataSet, [at("(0028,3002)")], rootText)).toBe(many.join("\\"))
		expect(rows.find(row => row.tag === "(0002,0010)")?.truncated).toBe(false)
	})

	it("trims a copied value's padding in linear time, however long its run of spaces", () => {
		// 1 MiB of spaces with a letter after them: a trailing-run regex tries every space as a start.
		const spaced = `${" ".repeat(MIB)}x`
		const file = dicomFile({
			transferSyntax: EXPLICIT_LE,
			elements: [text(0x00081030, "UT", spaced), text(0x00081032, "UT", `x${" ".repeat(MIB - 1)}`)]
		})
		const header = readHeader(memorySource(file), { decodeBytes: DECODE })
		const rootText = textOf(header.dataSet, null)
		const rows = tagLevel(header.dataSet, [], rootText).rows
		const started = performance.now()

		expect(tagValue(header.dataSet, [rows.findIndex(row => row.tag === "(0008,1030)")], rootText)).toBe(spaced)
		expect(tagValue(header.dataSet, [rows.findIndex(row => row.tag === "(0008,1032)")], rootText)).toBe("x")
		expect(performance.now() - started).toBeLessThan(500)
	})

	it("reads an item's text by its own character set, else its parent's", () => {
		const latin = Uint8Array.from([0x4d, 0xfc, 0x6c, 0x6c, 0x65, 0x72])
		const file = dicomFile({
			transferSyntax: EXPLICIT_LE,
			elements: [
				text(0x00080005, "CS", "ISO_IR 100"),
				binary(0x00100010, "PN", latin),
				sequence(0x00081115, [
					[binary(0x00100010, "PN", latin)],
					[text(0x00080005, "CS", "ISO_IR 192"), text(0x00100010, "PN", "Zoë")]
				])
			]
		})
		const header = readHeader(memorySource(file), { decodeBytes: DECODE })
		const rootText = textOf(header.dataSet, null)
		const root = tagLevel(header.dataSet, [], rootText)
		const series = root.rows.findIndex(row => row.tag === "(0008,1115)")
		const name = (item: number) => tagLevel(header.dataSet, [series, item], rootText).rows.find(row => row.tag === "(0010,0010)")?.value

		expect(root.rows.find(row => row.tag === "(0010,0010)")?.value).toBe("Müller")
		expect(name(0)).toBe("Müller")
		expect(name(1)).toBe("Zoë")
	})

	it("swaps big-endian samples on a copy, the source bytes untouched", () => {
		const source = new Uint8Array([0x00, 0x12, 0x34, 0x56, 0x78, 0x9a, 0xbc, 0xde, 0xf0])
		const before = source.slice()
		// An odd offset: the big-endian path copies whatever the alignment.
		const bytes = source.subarray(1)
		// Swapped by index, no view made per sample.
		const subarray = vi.spyOn(Uint8Array.prototype, "subarray")
		const shorts = Array.from(samplesView(bytes, 16, false))
		const longs = Array.from(samplesView(bytes, 32, false))

		expect(subarray).not.toHaveBeenCalled()
		subarray.mockRestore()
		expect(shorts).toEqual([0x1234, 0x5678, 0x9abc, 0xdef0])
		expect(longs).toEqual([0x12345678, 0x9abcdef0])
		expect(source).toEqual(before)
		expect(Array.from(samplesView(bytes.subarray(0, 2), 16, true))).toEqual([0x3412])
	})
})
