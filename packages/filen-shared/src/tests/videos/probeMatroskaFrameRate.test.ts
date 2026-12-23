import { describe, expect, it } from "vitest"
import { BlockSource, bytesReadRange, parseEdl, parseSubtitle, probeVideo, type VideoProbe } from "@filen/shared/videos"
import { element, mkvOf, stringElement, uintElement } from "./matroskaBytes"

// The picture track's frame rate, read from Matroska's DefaultDuration, times frame-based subtitles and .edl entries.

function mkv(...videoFields: Uint8Array[]): Uint8Array {
	return mkvOf([
		uintElement(0xd7, 1),
		uintElement(0x83, 1),
		stringElement(0x86, "V_VP8"),
		...videoFields,
		element(0xe0, uintElement(0xb0, 640), uintElement(0xba, 360))
	])
}

async function probe(bytes: Uint8Array): Promise<VideoProbe | null> {
	return probeVideo(new BlockSource(bytes.length, bytesReadRange(bytes), { maxBlockReads: 4 }), "card")
}

describe("Matroska frame rate", () => {
	it("reads the picture track's DefaultDuration as frames per second", async () => {
		expect((await probe(mkv(uintElement(0x23e383, 40_000_000))))?.video?.fps).toBe(25)
		expect((await probe(mkv(uintElement(0x23e383, 41_708_333))))?.video?.fps).toBeCloseTo(23.976, 3)
	})

	it("leaves the rate out when the track states none, or a broken one", async () => {
		expect((await probe(mkv()))?.video).not.toHaveProperty("fps")
		expect((await probe(mkv(uintElement(0x23e383, 0))))?.video).not.toHaveProperty("fps")
		expect((await probe(mkv(uintElement(0x23e383, 10))))?.video).not.toHaveProperty("fps")
	})

	it("times a header-less MicroDVD file and a frame-based .edl by the probed rate", async () => {
		const fps = (await probe(mkv(uintElement(0x23e383, 40_000_000))))?.video?.fps

		if (fps === undefined) {
			throw new Error("no frame rate probed")
		}

		expect(parseSubtitle("{90000}{90050}Late\n", "sub", { fps })?.starts[0]).toBe(3600)
		expect(parseEdl("#1500 #3000 0\n", fps)).toEqual([{ kind: "commercial", start: 60, end: 120, source: "edl", mustSkip: true }])
	})
})
