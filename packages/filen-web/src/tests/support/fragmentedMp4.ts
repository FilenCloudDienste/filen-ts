import { BufferTarget, EncodedAudioPacketSource, EncodedPacket, EncodedVideoPacketSource, Mp4OutputFormat, Output } from "mediabunny"
import { FTYP, box, concat, fullBox, hdlr, mdhd, mvhd, stsd, tkhd, u32, u64, videoEntry, zeros } from "@/tests/support/containerBytes"

// Fragmented MP4 as the export path writes it (mediabunny, fastStart "fragmented"): H.264 with a keyframe
// every GOP_FRAMES, optionally AAC, packets whose bytes name their frame.

// x264 High@L3.1, 1280x720.
export const AVC_PRIVATE = Uint8Array.from(
	Buffer.from("0164001fffe1001a6764001facd9405005bb011000000300100000030300f183196001000468ef89cbfdf8f800", "hex")
)
// AAC-LC, 48 kHz, stereo.
const AAC_CONFIG = Uint8Array.from([0x11, 0x90])

export const FPS = 25
export const GOP_FRAMES = 50

// One length-prefixed NAL unit (IDR or not) whose payload names the frame, so a located keyframe can be
// checked byte for byte.
export function videoPacket(frame: number, padding = 0): Uint8Array {
	const size = 200 + (frame % 7) * 13 + padding
	const bytes = new Uint8Array(4 + size)

	new DataView(bytes.buffer).setUint32(0, size)
	bytes[4] = frame % GOP_FRAMES === 0 ? 0x65 : 0x41
	bytes.fill(frame & 0xff, 5)
	new DataView(bytes.buffer).setUint32(5, frame)

	return bytes
}

// `padding` grows every video packet, for files that span several download blocks. `fastStart: "in-memory"` writes
// an ordinary MP4 (moov first, sample tables) instead. `audioFill(n)` is the byte audio packet n is filled with.
export async function fragmentedMp4(params: {
	seconds: number
	audio: boolean
	expectedDuration?: number
	padding?: number
	fastStart?: "fragmented" | "in-memory"
	audioFill?: (packet: number) => number
}): Promise<Uint8Array> {
	const output = new Output({
		format: new Mp4OutputFormat({
			fastStart: params.fastStart ?? "fragmented",
			...(params.expectedDuration === undefined ? {} : { expectedDuration: params.expectedDuration })
		}),
		target: new BufferTarget()
	})
	const video = new EncodedVideoPacketSource("avc")
	const audio = params.audio ? new EncodedAudioPacketSource("aac") : null

	output.addVideoTrack(video, { frameRate: FPS })

	if (audio !== null) {
		output.addAudioTrack(audio)
	}

	await output.start()

	const frames = params.seconds * FPS
	const audioPacketSeconds = 1024 / 48_000
	let audioTime = 0
	let audioPacket = 0

	for (let frame = 0; frame < frames; frame++) {
		const time = frame / FPS

		await video.add(
			new EncodedPacket(videoPacket(frame, params.padding), frame % GOP_FRAMES === 0 ? "key" : "delta", time, 1 / FPS),
			frame === 0
				? { decoderConfig: { codec: "avc1.64001f", codedWidth: 1280, codedHeight: 720, description: AVC_PRIVATE } }
				: undefined
		)

		while (audio !== null && audioTime < time + 1 / FPS) {
			await audio.add(
				new EncodedPacket(new Uint8Array(64).fill(params.audioFill?.(audioPacket) ?? 7), "key", audioTime, audioPacketSeconds),
				audioTime === 0
					? { decoderConfig: { codec: "mp4a.40.2", numberOfChannels: 2, sampleRate: 48_000, description: AAC_CONFIG } }
					: undefined
			)
			audioTime += audioPacketSeconds
			audioPacket++
		}
	}

	await output.finalize()

	const buffer = output.target.buffer

	if (buffer === null) {
		throw new Error("no output")
	}

	return new Uint8Array(buffer)
}

// Fragmented MP4 whose moov already holds the first GOP's samples, as a recorder that fragments at every keyframe
// writes it: mvhd states the first GOP's end only (or `movieSeconds`), and mfra lists only the later GOPs. `mehd` states a
// duration there; `emptyMoov` leaves the sample tables empty (the first GOP is then in no index). `shownLate` shows every
// frame that many frames after its decode time, as a picture with B-frames is.
export function firstFragmentInMoovMp4(params: {
	gops: number
	mfra?: boolean
	mehdSeconds?: number
	movieSeconds?: number
	emptyMoov?: boolean
	shownLate?: number
}): Uint8Array {
	const timescale = 1000
	const frameTicks = timescale / FPS
	const gopTicks = GOP_FRAMES * frameTicks
	const lateTicks = (params.shownLate ?? 0) * frameTicks
	const packets = (gop: number): Uint8Array[] => Array.from({ length: GOP_FRAMES }, (_, frame) => videoPacket(gop * GOP_FRAMES + frame))
	const first = packets(0)
	const table = (type: string, ...values: number[]): Uint8Array => fullBox(type, 0, 0, ...values.map(value => u32(value)))
	const moovFor = (chunkOffset: number): Uint8Array =>
		box(
			"moov",
			mvhd({ timescale, duration: params.movieSeconds === undefined ? gopTicks : params.movieSeconds * timescale, nextTrackId: 2 }),
			box(
				"trak",
				tkhd({ id: 1 }),
				box(
					"mdia",
					mdhd({ timescale, duration: gopTicks }),
					hdlr("vide"),
					box(
						"minf",
						box(
							"stbl",
							stsd(videoEntry("avc1", {}, box("avcC", AVC_PRIVATE))),
							...(params.emptyMoov === true
								? [table("stts", 0), table("stsc", 0), table("stsz", 0, 0), table("stco", 0)]
								: [
										table("stts", 1, GOP_FRAMES, frameTicks),
										table("stss", 1, 1),
										table("ctts", 1, GOP_FRAMES, lateTicks),
										table("stsc", 1, 1, GOP_FRAMES, 1),
										table("stsz", 0, GOP_FRAMES, ...first.map(packet => packet.length)),
										table("stco", 1, chunkOffset)
									])
						)
					)
				)
			),
			box(
				"mvex",
				...(params.mehdSeconds === undefined ? [] : [table("mehd", params.mehdSeconds * timescale)]),
				table("trex", 1, 1, 0, 0, 0)
			)
		)
	const moov = moovFor(FTYP.length + moovFor(0).length + 8)
	const parts = [FTYP, moov, box("mdat", ...first)]
	const access: number[][] = []
	let at = parts.reduce((total, part) => total + part.length, 0)

	for (let gop = 1; gop < params.gops; gop++) {
		const samples = packets(gop)
		const moofFor = (dataOffset: number): Uint8Array =>
			box(
				"moof",
				table("mfhd", gop),
				box(
					"traf",
					// default-base-is-moof
					fullBox("tfhd", 0, 0x20000, u32(1)),
					fullBox("tfdt", 1, 0, u64(gop * gopTicks)),
					// data_offset, then each sample's duration, size, flags and composition offset
					fullBox(
						"trun",
						0,
						0xf01,
						u32(GOP_FRAMES),
						u32(dataOffset),
						...samples.map((packet, index) =>
							concat(u32(frameTicks), u32(packet.length), u32(index === 0 ? 0x2000000 : 0x1010000), u32(lateTicks))
						)
					)
				)
			)
		const moof = moofFor(moofFor(0).length + 8)
		const mdat = box("mdat", ...samples)

		access.push([...u64(gop * gopTicks + lateTicks), ...u64(at), 1, 1, 1])
		parts.push(moof, mdat)
		at += moof.length + mdat.length
	}

	if (params.mfra !== false) {
		// No tfra for a file without fragments.
		const tfra = access.length === 0 ? [] : fullBox("tfra", 1, 0, u32(1), zeros(4), u32(access.length), ...access)

		parts.push(box("mfra", tfra, fullBox("mfro", 0, 0, u32(8 + tfra.length + 16))))
	}

	return concat(...parts)
}
