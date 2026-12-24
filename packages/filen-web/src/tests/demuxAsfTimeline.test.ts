import { readFileSync } from "node:fs"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import { CustomSource, EncodedPacketSink, Input, type EncodedPacket } from "mediabunny"
import { parseAsfHeader, parseAvcSps } from "@filen/shared/videos"
import { ASF } from "@/lib/media/demux/asfDemuxer"
import { avcNalUnits } from "@/lib/media/demux/avcTimeline"
import { fmp4Samples } from "@/tests/support/fmp4"
import { remux } from "@/tests/support/remux"

// H.264 in ASF, laid out by hand behind a real file's header: each picture a parameter set and slice header, one or more
// data packets to it, timed as `pictures` says. 64 packets are one read of the demuxer.
const FIXTURE = Uint8Array.from(readFileSync(join(__dirname, "fixtures", "demux", "h264-mp3.asf")))
const HEADER = parseAsfHeader(FIXTURE)
const DATA_START = HEADER.headerSize + 50
const FRAME = 0.04

function defined<T>(value: T | null | undefined): T {
	if (value === null || value === undefined) {
		throw new Error("missing")
	}

	return value
}

const VIDEO = defined(HEADER.streams.find(stream => "video" in stream))
// The fixture's parameter sets, after its BITMAPINFOHEADER: 25 fps, B pictures allowed.
const NALS = [...avcNalUnits(VIDEO.specific.subarray(51), null)].map(nal => [...nal])
const SPS = defined(NALS.find(nal => ((nal[0] ?? 0) & 0x1f) === 7))
const PPS = defined(NALS.find(nal => ((nal[0] ?? 0) & 0x1f) === 8))
// The end of its reorder depth and buffer size.
const REORDERS = Buffer.from([0x22, 0x59, 0x60])
const { poc } = defined(parseAvcSps(Uint8Array.from(SPS)))

// Fields as a slice header codes them (null marks an Exp-Golomb value), the stop bit after them.
function coded(header: number, ...fields: [value: number, bits: number | null][]): number[] {
	const bits = fields.map(([value, width]) => {
		const code = (width === null ? value + 1 : value).toString(2)

		return width === null ? "0".repeat(code.length - 1) + code : code.padStart(width, "0")
	})
	const text = `${bits.join("")}1`

	return [
		header,
		...Array.from({ length: Math.ceil(text.length / 8) }, (_, i) => parseInt(text.slice(i * 8, i * 8 + 8).padEnd(8, "0"), 2))
	]
}

interface Picture {
	// Its place among the pictures shown since the last key picture, 0 for that one.
	rank: number
	// The object's time, milliseconds.
	time: number
	// No key picture though its object says so, as where groups are open.
	open?: boolean
	// Shown before one decoded ahead of it.
	between: boolean
}

// A B slice where `between`.
function pictureBytes(rank: number, between: boolean): number[] {
	const lsb = (rank * 2) % 2 ** poc.log2MaxPocLsb
	const slice =
		rank === 0
			? coded(0x65, [0, null], [7, null], [0, null], [0, poc.log2MaxFrameNum], [0, null], [0, poc.log2MaxPocLsb])
			: coded(0x41, [0, null], [between ? 1 : 0, null], [0, null], [1, poc.log2MaxFrameNum], [lsb, poc.log2MaxPocLsb])

	return (rank === 0 ? [SPS, PPS, slice] : [slice]).flatMap(nal => [0, 0, 0, 1, ...nal])
}

// `pictures` one after the other, `size` bytes each or as few as it takes, each from a data packet of its own, over as many
// as it needs. `end`: the play duration the file states, milliseconds.
function asf(pictures: Picture[], packetSize = 200, size = 0, end = Math.max(...pictures.map(picture => picture.time))): Uint8Array {
	const packets: Uint8Array[] = []

	for (const [i, { rank, time, open, between }] of pictures.entries()) {
		const slice = pictureBytes(rank, between)
		const data = [...slice, ...Array<number>(Math.max(0, size - slice.length)).fill(0xff)]
		const room = packetSize - 26

		for (let offset = 0; offset < data.length; offset += room) {
			const packet = new Uint8Array(packetSize)
			const view = new DataView(packet.buffer)
			const part = data.slice(offset, offset + room)

			// Multiple payloads: one, its object's number in a byte, its offset in a dword, 8 bytes of replicated data and
			// its length in a word.
			packet.set([0x01, 0x5d], 0)
			packet.set([0x80 | 1, (rank === 0 || open === true ? 0x80 : 0) | VIDEO.number, i & 0xff], 8)
			view.setUint32(11, offset, true)
			packet[15] = 8
			view.setUint32(16, data.length, true)
			view.setUint32(20, time + HEADER.preroll * 1000, true)
			view.setUint16(24, part.length, true)
			packet.set(part, 26)
			packets.push(packet)
		}
	}

	const bytes = new Uint8Array(DATA_START + packets.length * packetSize)
	const view = new DataView(bytes.buffer)
	// The File Properties object, by its GUID: its packet count, play duration and packet sizes.
	const properties = Buffer.from(FIXTURE).indexOf(Buffer.from([0xa1, 0xdc, 0xab, 0x8c, 0x47, 0xa9, 0xcf, 0x11])) + 24

	bytes.set(FIXTURE.subarray(0, DATA_START))
	view.setUint32(properties + 32, packets.length, true)
	view.setBigUint64(properties + 40, BigInt(Math.round((end + HEADER.preroll * 1000) * 10_000)), true)
	view.setUint32(properties + 68, packetSize, true)
	view.setUint32(properties + 72, packetSize, true)
	view.setUint32(HEADER.headerSize + 40, packets.length, true)
	packets.forEach((packet, i) => {
		bytes.set(packet, DATA_START + i * packetSize)
	})

	return bytes
}

// The ranks of a group of `length` pictures in decode order: a key picture, then P pictures with `ahead` - 1 B pictures
// shown before each, the middle one decoded first (or none, without `reordered`).
function ranks(length: number, reordered = true, ahead = 4): number[] {
	const out = [0]

	for (let rank = 1; rank < length;) {
		if (reordered && rank + ahead - 1 < length) {
			const middle = rank + ahead / 2 - 1

			out.push(rank + ahead - 1, middle, ...Array.from({ length: ahead - 1 }, (_, i) => rank + i).filter(other => other !== middle))
			rank += ahead
		} else {
			out.push(rank++)
		}
	}

	return out
}

// `groups` groups of `length` pictures, the nth picture shown at `shown(n)` ms: objects carry their decode times (the nth
// one's is that of the nth picture shown), or their presentation times with `presentation`.
function stream(
	groups: number,
	length: number,
	shown: (n: number) => number,
	{
		presentation = false,
		reordered = true,
		ahead = 4
	}: { presentation?: boolean; reordered?: boolean | ((group: number) => boolean); ahead?: number } = {}
): { pictures: Picture[]; times: number[] } {
	const pictures: Picture[] = []
	const times: number[] = []

	for (let group = 0; group < groups; group++) {
		const order = ranks(length, typeof reordered === "boolean" ? reordered : reordered(group), ahead)

		for (const [i, rank] of order.entries()) {
			const own = shown(group * length + rank)

			pictures.push({
				rank,
				time: Math.round(presentation ? own : shown(group * length + i)),
				between: order.slice(0, i).some(other => other > rank)
			})
			times.push(own / 1000)
		}
	}

	return { pictures, times }
}

function inputOf(bytes: Uint8Array, reads: [number, number][] = []): Input {
	return new Input({
		formats: [ASF],
		source: new CustomSource({
			getSize: () => bytes.length,
			read: (start, end) => {
				reads.push([start, end])

				return bytes.slice(start, end)
			},
			maxCacheSize: 0,
			prefetchProfile: "none"
		})
	})
}

// The file with parameter sets that allow no picture out of order: reorder depth 0 for 2, of a buffer of 7 for 4.
function neverReordered(bytes: Uint8Array): Uint8Array {
	const out = Buffer.from(bytes)

	for (let at = out.indexOf(REORDERS); at !== -1; at = out.indexOf(REORDERS)) {
		out.set([0x22, 0x62, 0x20], at)
	}

	return Uint8Array.from(out)
}

async function sinkOf(input: Input): Promise<EncodedPacketSink> {
	return new EncodedPacketSink(defined(await input.getPrimaryVideoTrack()))
}

async function all(bytes: Uint8Array): Promise<EncodedPacket[]> {
	const packets: EncodedPacket[] = []

	for await (const packet of (await sinkOf(inputOf(bytes))).packets()) {
		packets.push(packet)
	}

	return packets
}

function worst(packets: EncodedPacket[], times: number[]): number {
	return packets.reduce((most, packet, i) => Math.max(most, Math.abs(packet.timestamp - defined(times[i]))), 0)
}

describe("ASF demuxer over H.264 timed by decode times", () => {
	it("times the pictures of a group that spans several reads from its key picture", async () => {
		const { pictures, times } = stream(3, 150, n => n * 40)
		const packets = await all(asf(pictures))

		expect(packets).toHaveLength(450)
		expect(worst(packets, times)).toBeLessThan(1e-6)
		expect(packets.filter(packet => packet.type === "key").map(packet => Math.round(packet.timestamp / FRAME))).toEqual([0, 150, 300])
	})

	it("gives a picture the same time wherever reading starts", async () => {
		// 8 MB, without an index: a seek jumps into the middle of a group.
		const { pictures, times } = stream(17, 150, n => n * 40)
		const bytes = asf(pictures, 3200)
		const sink = await sinkOf(inputOf(bytes))
		const far = defined(await sink.getPacket(90.52))

		expect(far.timestamp).toBeCloseTo(90.52, 6)

		// Back a little, then on through what the first seek read.
		let packet: EncodedPacket | null = defined(await sink.getKeyPacket(80))

		expect([packet.type, packet.timestamp]).toEqual(["key", expect.closeTo(78, 6)])

		for (let i = 13 * 150; i < pictures.length; i++) {
			expect(defined(packet).timestamp, String(i)).toBeCloseTo(defined(times[i]), 6)
			packet = await sink.getNextPacket(defined(packet))
		}
	})

	it("times pictures from any place in a group that reading starts at", async () => {
		// A packet to each picture, or a few pictures to a read, or reads to a picture. A group ends with pictures shown
		// before the one decoded ahead of them.
		for (const [groups, length, size, before, ahead] of [
			[17, 149, 0, 40, 4],
			[9, 29, 60_000, 3, 4],
			[4, 13, 380_000, 1, 4],
			[5, 25, 65_000, 3, 8]
		] as const) {
			const { pictures, times } = stream(groups, length, n => n * 40, { ahead })
			const bytes = asf(pictures, 3200, size)
			const first = (groups - 2) * length
			const places = new Map((await all(bytes)).map((packet, i) => [packet.sequenceNumber, i]))

			expect(places.size).toBe(times.length)

			// The seeks land `before` pictures ahead of each picture of one group.
			for (let n = first; n < first + length; n++) {
				const sink = await sinkOf(inputOf(bytes))

				await sink.getPacket(n * FRAME + 0.001)

				for (let back = before; back >= 0; back--) {
					let packet: EncodedPacket | null = await sink.getPacket((n - back) * FRAME + 0.001)

					const place = defined(places.get(defined(packet).sequenceNumber))

					for (let i = place; i < place + 4; i++) {
						const name = `${String(n)} ${String(back)} ${String(i)}`

						expect(places.get(defined(packet).sequenceNumber), name).toBe(i)
						expect(defined(packet).timestamp, name).toBeCloseTo(defined(times[i]), 6)
						packet = await sink.getNextPacket(defined(packet))
					}
				}
			}
		}
	}, 30_000)

	it("reads no further for a seek than to the key picture before it and past the target", async () => {
		// 10 s and 5 MB to a group, without an index.
		const { pictures, times } = stream(5, 250, n => n * 40)
		const single = stream(1, 1250, n => n * 40)

		// The same as open groups: no key picture after the first, only objects that say so.
		for (const picture of single.pictures) {
			picture.open = picture.rank % 250 === 0
		}

		for (const [name, bytes, own] of [
			["closed", asf(pictures, 3200, 20_000), times],
			["open", asf(single.pictures, 3200, 20_000), single.times]
		] as const) {
			for (const target of [17, 28, 45]) {
				const reads: [number, number][] = []
				const sink = await sinkOf(inputOf(bytes, reads))
				const key = Math.floor(target / 10) * 10

				await sink.getFirstPacket()
				reads.length = 0

				const packet = defined(await sink.getKeyPacket(target))

				expect(packet.type, name).toBe("key")
				expect(own.some(time => Math.abs(time - packet.timestamp) < 1e-6)).toBe(true)
				expect(packet.timestamp, `${name} ${String(target)}`).toBeCloseTo(key, 6)
				// The group up to the target, and as much again for the jumps on the way to it.
				expect(
					reads.reduce((sum, [start, end]) => sum + end - start, 0),
					`${name} ${String(target)}`
				).toBeLessThan(12_000_000)
			}
		}
	})

	it("gives a picture read again after it was dropped the time it had", async () => {
		const { pictures, times } = stream(2, 3000, n => n * 40)
		const sink = await sinkOf(inputOf(asf(pictures)))
		const kept: EncodedPacket[] = []

		for await (const packet of sink.packets()) {
			kept.push(packet)
		}

		expect(kept).toHaveLength(6000)

		for (const start of [100, 1000, 2901, 3500]) {
			let packet: EncodedPacket | null = defined(kept[start])

			for (let i = start; i < start + 150; i++) {
				expect(defined(packet).timestamp, `${String(start)} ${String(i)}`).toBeCloseTo(defined(times[i]), 6)
				packet = await sink.getNextPacket(defined(packet))
			}
		}
	})

	it("times pictures after a seek without the key picture far before them", async () => {
		const { pictures, times } = stream(1, 2600, n => n * 40)
		const bytes = asf(pictures, 3200)
		const reads: [number, number][] = []
		const sink = await sinkOf(inputOf(bytes, reads))
		let packet: EncodedPacket | null = defined(await sink.getPacket(80))

		expect(packet.timestamp).toBeCloseTo(80, 6)

		for (; packet !== null; packet = await sink.getNextPacket(packet)) {
			expect(times.some(time => Math.abs(time - defined(packet).timestamp) < 1e-6)).toBe(true)
		}

		expect(reads.reduce((sum, [start, end]) => sum + end - start, 0)).toBeLessThan(bytes.length)
	})

	it("follows the object times where pictures come at an uneven rate", async () => {
		// Every seventh picture stands for 14 more: seconds of drift within one group if only its key picture counted.
		const { pictures, times } = stream(2, 400, n => n * 40 + Math.floor(n / 7) * 560)
		const packets = await all(asf(pictures))
		const shown = [...packets.keys()].sort((a, b) => defined(times[a]) - defined(times[b]))

		// A P picture comes before the times that say how far off it shows: no more than the pictures ahead of it.
		expect(worst(packets, times)).toBeLessThan(1.2)

		for (const [n, i] of shown.entries()) {
			expect(defined(packets[i]).timestamp, String(n)).toBeGreaterThan(
				n === 0 ? -1 : defined(packets[defined(shown[n - 1])]).timestamp
			)
		}

		// Without B pictures each has its object's own.
		const plain = stream(2, 400, n => n * 40 + Math.floor(n / 7) * 560, { reordered: false })

		expect(worst(await all(asf(plain.pictures)), plain.times)).toBeLessThan(1e-6)
	})

	it("stays with the object times where a lost picture leaves the order counts a gap", async () => {
		const { pictures, times } = stream(1, 400, n => n * 40 + Math.floor(n / 7) * 560)

		pictures.splice(19, 1)
		times.splice(19, 1)

		// 32 s of drift by the end otherwise.
		expect(worst(await all(asf(pictures)), times)).toBeLessThan(3)
	})

	it("keeps the object times of pictures shown as decoded where some are lost", async () => {
		// The parameter sets allow another order. Among the first pictures, within a read, about its end, up to a key
		// picture, the key picture itself, and one of a short group.
		for (const [at, length] of [
			[20, 100],
			[120, 100],
			[124, 100],
			[126, 100],
			[128, 100],
			[195, 100],
			[200, 100],
			[120, 12]
		] as const) {
			for (const lost of [1, 2, 3, 5, 20]) {
				for (const step of [40, 1000 / 30]) {
					const { pictures, times } = stream(500 / length, length, n => n * step, { reordered: false })

					pictures.splice(at, lost)
					times.splice(at, lost)

					expect(worst(await all(asf(pictures)), times), `${String(at)} ${String(length)} ${String(lost)}`).toBeLessThan(0.0015)
				}
			}
		}
	})

	it("times pictures decoded ahead of others after ones that were not and a loss among those", async () => {
		const { pictures, times } = stream(4, 100, n => n * 40, { reordered: group => group > 1 })

		pictures.splice(120, 3)
		times.splice(120, 3)

		expect(worst(await all(asf(pictures)), times)).toBeLessThan(1e-6)
	})

	it("remuxes past a loss to the next key picture", async () => {
		for (const lost of [1, 2, 3, 5]) {
			const { pictures, times } = stream(4, 100, n => n * 40, { reordered: false })

			pictures.splice(120, lost)
			times.splice(120, lost)

			const { timescale, editMediaTime, samples } = fmp4Samples((await remux(asf(pictures), 0)).bytes, Number.POSITIVE_INFINITY)

			expect(samples).toHaveLength(times.length)

			for (const [i, sample] of samples.entries()) {
				expect(Math.abs(sample.pts - (editMediaTime ?? 0) - defined(times[i])), `${String(lost)} ${String(i)}`).toBeLessThanOrEqual(
					1 / defined(timescale)
				)
			}
		}
	})

	it("takes the pictures' spacing from the object times where the stream states another", async () => {
		// 12 and 60 pictures a second under an SPS that says 25.
		for (const step of [1000 / 12, 1000 / 60]) {
			const { pictures, times } = stream(2, 300, n => n * step)
			const packets = await all(asf(pictures))

			expect(worst(packets, times), String(step)).toBeLessThan(0.002)
			expect(packets[1]?.duration, String(step)).toBeCloseTo(step / 1000, 3)
		}
	})

	it("measures no gap where object times stand still or go back", async () => {
		// Among the first pictures too, at one shown before the picture decoded ahead of it and at one shown after it.
		for (const [back, ...still] of [[200, 70, 71], [10], [12]] as const) {
			const { pictures, times } = stream(2, 150, n => n * 40)

			for (const at of [...still, back]) {
				defined(pictures[at]).time = defined(pictures[at - 1]).time - (at === back ? 80 : 0)
			}

			expect(worst(await all(asf(pictures)), times), String(back)).toBeLessThan(1e-6)
		}

		// Without B pictures too, at a key picture as well.
		const plain = stream(2, 150, n => n * 40, { reordered: false })

		for (const at of [70, 150, 200]) {
			defined(plain.pictures[at]).time = defined(plain.pictures[at - 1]).time - (at === 200 ? 80 : 0)
		}

		expect(worst(await all(asf(plain.pictures)), plain.times)).toBeLessThan(1e-6)
	})

	it("spreads pictures stamped at once up to the next time that rises, and never goes back", async () => {
		// As from a camera stamped on arrival after a stall: up to a key picture, inside a group, about the end of a read
		// (64 pictures), whose last ones do not know the next time yet, and at the file's end.
		for (const [first, last, stamp, off] of [
			[96, 99, 3990, 1e-6],
			[70, 75, 3000, 1e-6],
			[60, 63, 2559, FRAME],
			[60, 66, 2640, FRAME],
			[120, 130, 5200, FRAME],
			[196, 199, 7990, 1e-6]
		] as const) {
			const { pictures, times } = stream(4, 50, n => n * 40, { reordered: false })

			for (let at = first; at <= last; at++) {
				defined(pictures[at]).time = stamp
			}

			for (const reorders of [true, false]) {
				const bytes = reorders ? asf(pictures) : neverReordered(asf(pictures))
				const packets = await all(bytes)
				const label = `${String(first)} ${String(reorders)}`

				expect(packets, label).toHaveLength(times.length)

				for (const [i, packet] of packets.entries()) {
					expect(packet.timestamp, `${label} ${String(i)}`).toBeGreaterThan(packets[i - 1]?.timestamp ?? -1)

					if (i <= first || i > last) {
						const own = i === first ? stamp / 1000 : defined(times[i])

						expect(Math.abs(packet.timestamp - own), `${label} ${String(i)}`).toBeLessThan(off)
					}
				}

				expect(fmp4Samples((await remux(bytes, 0)).bytes, Number.POSITIVE_INFINITY).samples, label).toHaveLength(times.length)
			}
		}
	})

	it("goes on past object times far ahead of those around them", async () => {
		// The file's first picture and last one, inside a group, about the end of a read (64 pictures) and at a key picture.
		for (const at of [0, 20, 63, 70, 75, 100, 127, 130, 199]) {
			for (const [damaged, ahead] of at === 0 || at === 199
				? ([[1, 3000]] as const)
				: ([
						[1, 3000],
						[1, 3_600_000],
						[2, 3000]
					] as const)) {
				for (const kind of ["as decoded", "never reordered", "reordered"]) {
					const { pictures, times } = stream(4, 50, n => n * 40, { reordered: kind === "reordered" })

					for (const picture of pictures.slice(at, at + damaged)) {
						picture.time += ahead
					}

					const file = asf(pictures, 200, 0, 200 * 40)
					const bytes = kind === "never reordered" ? neverReordered(file) : file
					const label = `${String(at)} ${String(damaged)} ${String(ahead)} ${kind}`

					expect(worst(await all(bytes), times), label).toBeLessThan(1e-6)
					expect(fmp4Samples((await remux(bytes, 0)).bytes, Number.POSITIVE_INFINITY).samples, label).toHaveLength(times.length)
				}
			}
		}
	}, 30_000)

	it("follows object times that jump ahead and stay there", async () => {
		for (const at of [20, 61, 63, 64, 70, 100, 127]) {
			const { pictures, times } = stream(4, 50, n => n * 40 + (n < at ? 0 : 20_000), { reordered: false })

			for (const bytes of [asf(pictures), neverReordered(asf(pictures))]) {
				expect(worst(await all(bytes), times), String(at)).toBeLessThan(1e-6)
			}
		}
	})

	it("keeps a picture's own time after a pause where a read of large pictures is cut short", async () => {
		// 14 pictures are the most one read takes.
		const { pictures, times } = stream(2, 50, n => n * 40 + Math.floor(n / 2) * 5000, { reordered: false })

		for (const bytes of [asf(pictures, 3200, 300_000), neverReordered(asf(pictures, 3200, 300_000))]) {
			expect(worst(await all(bytes), times)).toBeLessThan(1e-6)
		}
	}, 30_000)

	it("keeps the time of a last picture after a pause that the file's duration covers", async () => {
		const { pictures, times } = stream(3, 100, n => n * 40 + (n === 299 ? 4500 : 0), { reordered: false })

		for (const bytes of [asf(pictures), neverReordered(asf(pictures))]) {
			expect(worst(await all(bytes), times)).toBeLessThan(1e-6)
		}
	})

	it("goes on from object times that start over", async () => {
		const { pictures } = stream(2, 100, n => n * 40, { reordered: false })

		for (const picture of pictures.slice(120)) {
			picture.time -= 4800
		}

		const packets = await all(asf(pictures))

		expect(packets.at(-1)?.timestamp).toBeCloseTo(3.16, 6)
	})
})

describe("ASF demuxer over H.264 timed by presentation times", () => {
	it("keeps the object times, even or not", async () => {
		for (const shown of [(n: number) => n * 40, (n: number) => n * 40 + Math.floor(n / 7) * 560]) {
			const { pictures, times } = stream(3, 150, shown, { presentation: true })

			expect(worst(await all(asf(pictures)), times)).toBeLessThan(1e-6)
		}
	})

	it("keeps them where the first pictures shown out of order come late", async () => {
		// From the second group on, or from the middle of a read or the last picture of one on: the first 150 pictures are
		// read 64 at a time.
		for (const length of [150, 60, 62, 63, 64, 65, 126]) {
			for (const size of [0, 30_000]) {
				const { pictures, times } = stream(3, length, n => n * 40, { presentation: true, reordered: group => group > 0 })

				expect(
					worst(await all(asf(pictures, size === 0 ? 200 : 3200, size)), times),
					`${String(length)} ${String(size)}`
				).toBeLessThan(1e-6)
			}
		}
	})

	it("places a picture whose object time does not fit between those around it by its order count", async () => {
		// Among the first pictures, about the end of a read (64 pictures), before a key picture (48), at one (150) and shown
		// last (196).
		for (const at of [5, 20, 48, 63, 64, 65, 70, 127, 130, 150, 196, 199]) {
			for (const [damaged, off] of [
				[1, 3000],
				[1, 3_600_000],
				[1, 200],
				[1, -200],
				[1, -3000],
				[2, 3000]
			] as const) {
				// The last two shown, or ones a little ahead there, are the stream's end as far as anything tells.
				if (at >= 196 && (off === 200 || damaged === 2)) {
					continue
				}

				const { pictures, times } = stream(4, 50, n => n * 40, { presentation: true })

				for (const picture of pictures.slice(at, at + damaged)) {
					picture.time += off
				}

				const bytes = asf(pictures, 200, 0, 200 * 40)
				const label = `${String(at)} ${String(damaged)} ${String(off)}`

				expect(worst(await all(bytes), times), label).toBeLessThan(1e-6)
				expect(fmp4Samples((await remux(bytes, 0)).bytes, Number.POSITIVE_INFINITY).samples, label).toHaveLength(times.length)
			}
		}
	}, 30_000)

	it("keeps the time of a last picture after a pause that the file's duration covers", async () => {
		const { pictures, times } = stream(3, 100, n => n * 40 + (n === 299 ? 4500 : 0), { presentation: true })

		expect(worst(await all(asf(pictures)), times)).toBeLessThan(1e-6)
	})

	it("keeps them where a key picture and the one after it are lost", async () => {
		for (const shown of [(n: number) => n * 40, (n: number) => n * 40 + Math.floor(n / 7) * 560]) {
			for (const lost of [2, 3]) {
				const { pictures, times } = stream(6, 50, shown, { presentation: true })

				pictures.splice(100, lost)
				times.splice(100, lost)

				expect(worst(await all(asf(pictures)), times), String(lost)).toBeLessThan(1e-6)
			}
		}
	})

	it("follows them where they jump ahead and stay there, or start over", async () => {
		for (const at of [20, 61, 64, 100, 127]) {
			const { pictures, times } = stream(4, 50, n => n * 40 + (n < at ? 0 : 20_000), { presentation: true })

			expect(worst(await all(asf(pictures)), times), String(at)).toBeLessThan(1e-6)
		}

		const { pictures, times } = stream(4, 50, n => (n < 100 ? n : n - 100) * 40, { presentation: true })

		expect(worst(await all(asf(pictures)), times)).toBeLessThan(1e-6)
	})
})
