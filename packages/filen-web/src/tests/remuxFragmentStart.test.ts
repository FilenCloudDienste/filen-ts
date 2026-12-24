import { describe, expect, it } from "vitest"
import { EncodedPacket } from "mediabunny"
import type { FragmentStart } from "@/lib/media/remuxTypes"
import { FragmentedTrackOutput } from "@/workers/remux/output"
import { PumpGate } from "@/workers/remux/pump"
import { AVC_PRIVATE } from "@/tests/support/fragmentedMp4"

// Each segment names where its fragment starts, which is where the page may cut the buffer.

const FRAME = 1 / 25
const PACKET_BYTES = 64

function rounded(start: FragmentStart | null): FragmentStart | null {
	return start === null ? null : { ...start, key: Number(start.key.toFixed(4)) }
}

// `gops`: each GOP's presentation times in frames, in decode order, the key picture first.
async function segments(gops: number[][]): Promise<{ gop: number; start: FragmentStart | null }[]> {
	const out: { gop: number; start: FragmentStart | null }[] = []
	const output = new FragmentedTrackOutput({
		track: {
			kind: "video",
			codec: "avc",
			decoderConfig: { codec: "avc1.64001f", codedWidth: 1280, codedHeight: 720, description: AVC_PRIVATE },
			rotation: 0,
			reorderFrames: 2
		},
		gate: new PumpGate(Number.POSITIVE_INFINITY),
		maxFragmentBytes: 8_000_000,
		onSegment: (bytes, start) => {
			// The first GOP whose key packet's bytes the segment holds.
			const held = Buffer.from(bytes)

			out.push({
				gop: gops.findIndex((_gop, index) => held.includes(Buffer.alloc(PACKET_BYTES, 200 + index))),
				start: rounded(start)
			})
		}
	})

	for (const [index, times] of gops.entries()) {
		for (const [at, frame] of times.entries()) {
			const data = new Uint8Array(PACKET_BYTES).fill(at === 0 ? 200 + index : 1)

			await output.write(new EncodedPacket(data, at === 0 ? "key" : "delta", frame * FRAME, FRAME))
		}
	}

	await output.end()
	await new Promise(resolve => setTimeout(resolve, 0))

	return out
}

function frames(from: number, count: number): number[] {
	return Array.from({ length: count }, (_, index) => from + index)
}

describe("where a remuxed video fragment starts", () => {
	it("is its key packet, several short GOPs sharing one fragment", async () => {
		const found = await segments([frames(0, 30), frames(30, 10), frames(40, 40), frames(80, 30)])

		expect(found).toEqual([
			// The file type box, ahead of everything.
			{ gop: -1, start: null },
			{ gop: 0, start: { key: 0, openGop: false } },
			{ gop: 1, start: { key: 1.2, openGop: false } },
			{ gop: 3, start: { key: 3.2, openGop: false } }
		])
	})

	it("tells an open GOP, whose leading pictures come before its key picture", async () => {
		const open = (from: number) => [from + 2, from, from + 1, ...frames(from + 3, 30)]
		const found = await segments([frames(0, 33), open(33), open(66)])

		expect(found).toEqual([
			// The file type box, ahead of everything.
			{ gop: -1, start: null },
			{ gop: 0, start: { key: 0, openGop: false } },
			{ gop: 1, start: { key: 1.4, openGop: true } },
			{ gop: 2, start: { key: 2.72, openGop: true } }
		])
	})
})
