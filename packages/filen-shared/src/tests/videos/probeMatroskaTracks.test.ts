import { describe, expect, it } from "vitest"
import { BlockSource, bytesReadRange, probeVideo, type VideoProbe } from "@filen/shared/videos"
import { element, mkvOf, stringElement, uintElement } from "./matroskaBytes"

async function probe(bytes: Uint8Array): Promise<VideoProbe | null> {
	return probeVideo(new BlockSource(bytes.length, bytesReadRange(bytes), { maxBlockReads: 4 }), "card")
}

function picture(codecId: string, videoFields: Uint8Array[] = [], entryFields: Uint8Array[] = []): Uint8Array[] {
	return [
		uintElement(0xd7, 1),
		uintElement(0x83, 1),
		stringElement(0x86, codecId),
		...entryFields,
		element(0xe0, uintElement(0xb0, 720), uintElement(0xba, 480), ...videoFields)
	]
}

function sound(codecId: string, bitDepth: number | null): Uint8Array[] {
	return [
		uintElement(0xd7, 2),
		uintElement(0x83, 2),
		stringElement(0x86, codecId),
		element(0xe1, uintElement(0x9f, 2), ...(bitDepth === null ? [] : [uintElement(0x6264, bitDepth)]))
	]
}

describe("Matroska PCM audio", () => {
	const audioOf = async (codecId: string, bitDepth: number | null) =>
		(await probe(mkvOf(picture("V_VP8"), sound(codecId, bitDepth))))?.audio[0]

	it.each([
		["A_PCM/INT/LIT", [8, 16, 24, 32]],
		["A_PCM/INT/BIG", [8, 16, 24, 32]],
		["A_PCM/FLOAT/IEEE", [32, 64]]
	])("names %s at the depths a demuxer reads, without a codec string", async (codecId, depths) => {
		for (const depth of depths) {
			expect(await audioOf(codecId, depth)).toMatchObject({ id: 2, codec: "pcm", codecString: null, ch: 2 })
		}
	})

	it.each([
		["A_PCM/INT/LIT", 20],
		["A_PCM/INT/LIT", 64],
		["A_PCM/INT/LIT", null],
		["A_PCM/INT/BIG", 12],
		["A_PCM/FLOAT/IEEE", 16],
		["A_PCM/FLOAT/IEEE", null],
		["A_PCM/INT/LIT/OTHER", 16],
		["A_PCM", 16]
	])("leaves %s at %s bits unnamed", async (codecId, depth) => {
		expect((await audioOf(codecId, depth))?.codec).toBeNull()
	})

	it("keeps the audio bit depth apart from the picture's", async () => {
		const record = await probe(mkvOf(picture("V_MPEG2"), sound("A_PCM/INT/LIT", 24)))

		expect(record?.video?.bitDepth).toBeNull()
	})
})

describe("Matroska pictures no browser decodes", () => {
	it.each([
		["V_MPEG1", "mpeg1"],
		["V_MPEG2", "mpeg2"]
	])("names %s, without a codec string", async (codecId, codec) => {
		expect((await probe(mkvOf(picture(codecId))))?.video).toMatchObject({ codec, fourcc: codecId, codecString: null })
	})

	// A BITMAPINFOHEADER whose biCompression is `fourcc`, and 4 bytes of codec data after it.
	const bitmapInfo = (fourcc: string): Uint8Array => {
		const bytes = new Uint8Array(44)

		bytes[0] = 40
		bytes.set(new TextEncoder().encode(fourcc), 16)

		return element(0x63a2, bytes)
	}

	it.each([
		["WVC1", "vc1"],
		["WMV3", "wmv"],
		["XVID", "mpeg4"],
		["MJPG", "mjpeg"]
	])("names Video for Windows' %s by its FourCC, still without a codec string", async (fourcc, codec) => {
		expect((await probe(mkvOf(picture("V_MS/VFW/FOURCC", [], [bitmapInfo(fourcc)]))))?.video).toMatchObject({
			codec,
			fourcc: "V_MS/VFW/FOURCC",
			codecString: null,
			bitDepth: null,
			w: 720,
			h: 480
		})
	})

	it.each(["H264", "HEVC", "VP80", "VP90", "AV01"])(
		"leaves Video for Windows' %s unnamed: the mapping is the problem, not the codec",
		async fourcc => {
			expect((await probe(mkvOf(picture("V_MS/VFW/FOURCC", [], [bitmapInfo(fourcc)]))))?.video).toMatchObject({
				codec: null,
				fourcc: "V_MS/VFW/FOURCC",
				codecString: null
			})
		}
	)

	it("leaves a Video for Windows picture unnamed without a FourCC it knows", async () => {
		for (const fields of [[], [element(0x63a2, [40, 0, 0, 0])], [bitmapInfo("ZZZZ")]]) {
			expect((await probe(mkvOf(picture("V_MS/VFW/FOURCC", [], fields))))?.video).toMatchObject({ codec: null, codecString: null })
		}
	})
})

describe("Matroska display aspect", () => {
	const parOf = async (width: number, height: number, unit: number | null) =>
		(
			await probe(
				mkvOf(
					picture("V_VP8", [
						uintElement(0x54b0, width),
						uintElement(0x54ba, height),
						...(unit === null ? [] : [uintElement(0x54b2, unit)])
					])
				)
			)
		)?.video?.par

	it("reads pixels, physical sizes and a display aspect ratio alike", async () => {
		expect(await parOf(853, 480, null)).toBe(1.1847)

		for (const unit of [1, 2, 3]) {
			expect(await parOf(16, 9, unit)).toBe(1.1852)
		}
	})

	it("is square for an unknown unit, and for a size of zero", async () => {
		expect(await parOf(16, 9, 4)).toBe(1)
		expect(await parOf(0, 9, 3)).toBe(1)
		expect(await parOf(16, 0, 3)).toBe(1)
	})
})
