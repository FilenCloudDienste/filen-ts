import { InputFormat, type AudioCodec, type Input, type VideoCodec } from "mediabunny"
import {
	ASF_DATA_HEADER_BYTES,
	ASF_HEADER,
	ASF_SIMPLE_INDEX,
	avcConfigCodecString,
	BLOCK_BYTES,
	freshPocState,
	isGuid,
	mpegAudioHeader,
	parseAsfHeader,
	uint16le,
	uint32le,
	uint64le,
	waveFormatExtra,
	waveFormatTag,
	type AsfHeader,
	type AsfStream,
	type AvcPocState,
	type MediaCodec
} from "@filen/shared/videos"
import {
	awaitsEarlier,
	clockPicture,
	cloneClock,
	decodeTimes,
	freshClock,
	joinedClock,
	pictureOrder,
	pictureSpacing,
	presentationVotes,
	showsInOrder,
	type PictureClock,
	type PictureStream
} from "@/lib/media/demux/asfPictureClock"
import { latestPictures, presentationTimes, type PictureOrder } from "@/lib/media/demux/asfPresentationTimes"
import { avcParameters, withParameterSets, type AvcParameters } from "@/lib/media/demux/avcTimeline"
import { pcmCodec } from "@/lib/media/demux/waveFormat"
import { MAX_PARTS, PacketDemuxer, readAt, type ContainerReader, type DemuxPacket, type DemuxTrack } from "@/lib/media/demux/packetDemuxer"

// ASF (Windows Media): fixed-size data packets, each carrying payloads: fragments of media objects (a picture, a
// stretch of audio) with the object's presentation time in its replicated data. Objects are reassembled per stream
// and object number. Seeks go through the Simple Index when the file has one, else interpolate over the packets,
// whose fixed size makes any position a packet boundary.

// Packets read at once.
const WINDOW_PACKETS = 64
// Packets read past a window to finish the objects that started in it.
const FINISH_PACKETS = 256
// An object bigger than this is no picture or stretch of sound this plays: dropped.
const MAX_OBJECT_BYTES = 16 * 1024 * 1024
// The objects one read reassembles at once hold no more than this; one starting past it is dropped.
const MAX_PENDING_BYTES = 32 * 1024 * 1024
// Larger data packets than this are no file this reads (writers use a few KiB).
const MAX_PACKET_BYTES = 64 * 1024
// The Simple Index read no further than this.
const MAX_SIMPLE_INDEX_BYTES = BLOCK_BYTES
// Parts an MPEG audio object takes in its unit: one per frame it holds, its frames past them in its last packet.
const MPEG_OBJECT_PARTS = 64
// The head of the data read for a stream's first key object, for H.264's parameter sets.
const PARAMETER_SEARCH_PACKETS = 512
// The first H.264 pictures whose object times say how long one lasts.
const TIMING_PICTURES = 32
// A read runs on past its window while its H.264 pictures cannot be timed yet, by one window at least, then to this many
// pictures or bytes.
const MAX_JOIN_PICTURES = 48
const MAX_JOIN_BYTES = 4 * 1024 * 1024
// Pictures that have to agree on what their object times are.
const DECIDED_VOTES = 3
// The states of the H.264 clocks where the latest reads stopped, kept for reads from there.
const MAX_CHECKPOINTS = 256

const VIDEO_CODECS: Partial<Record<MediaCodec, VideoCodec>> = { h264: "avc", hevc: "hevc", vp8: "vp8", vp9: "vp9", av1: "av1" }

// A field whose 2-bit length type is 0 (absent), 1 (BYTE), 2 (WORD) or 3 (DWORD).
function sized(bytes: Uint8Array, at: number, type: number): [value: number, length: number] {
	switch (type & 0x03) {
		case 1:
			return [bytes[at] ?? 0, 1]
		case 2:
			return [uint16le(bytes, at), 2]
		case 3:
			return [uint32le(bytes, at), 4]
		default:
			return [0, 0]
	}
}

// One payload of a data packet: a fragment of a media object.
export interface AsfPayload {
	stream: number
	key: boolean
	object: number
	offset: number
	// The whole object's size and presentation time (ms), from the replicated data; null where it carries none.
	objectSize: number | null
	time: number | null
	// Where the fragment's bytes are in the packet.
	start: number
	length: number
	// Compressed payloads: several whole objects, each its own time.
	parts?: { start: number; length: number; time: number }[]
}

// The payloads of the data packet `packet` (exactly one packet's bytes); [] for one that does not parse.
export function asfPayloads(packet: Uint8Array): AsfPayload[] {
	let at = 0
	const first = packet[0] ?? 0

	// Error correction data.
	if ((first & 0x80) !== 0) {
		at += 1 + (first & 0x0f)
	}

	const lengthFlags = packet[at] ?? 0
	const propertyFlags = packet[at + 1] ?? 0

	at += 2

	const multiple = (lengthFlags & 0x01) !== 0
	const [, sequenceBytes] = sized(packet, at, lengthFlags >> 1)
	const [packetLength, packetLengthBytes] = sized(packet, at, lengthFlags >> 5)

	at += packetLengthBytes
	at += sequenceBytes

	const [padding, paddingBytes] = sized(packet, at, lengthFlags >> 3)

	at += paddingBytes
	// Send time and duration.
	at += 6

	const end = Math.min(packet.length, (packetLength > 0 ? packetLength : packet.length) - padding)
	const payloads: AsfPayload[] = []
	let count = 1
	let lengthType = 0

	if (multiple) {
		const flags = packet[at] ?? 0

		count = flags & 0x3f
		lengthType = flags >> 6
		at += 1
	}

	for (let i = 0; i < count && at < end; i++) {
		const streamByte = packet[at] ?? 0

		at += 1

		const [object, objectBytes] = sized(packet, at, propertyFlags >> 4)

		at += objectBytes

		const [offset, offsetBytes] = sized(packet, at, propertyFlags >> 2)

		at += offsetBytes

		const [replicated, replicatedBytes] = sized(packet, at, propertyFlags)

		at += replicatedBytes

		const replicatedAt = at

		at += replicated

		const [declared, declaredBytes] = multiple ? sized(packet, at, lengthType) : [end - at, 0]

		at += declaredBytes

		const length = Math.min(declared, end - at)

		if (length < 0 || at > end) {
			break
		}

		const payload: AsfPayload = {
			stream: streamByte & 0x7f,
			key: (streamByte & 0x80) !== 0,
			object,
			offset,
			objectSize: replicated >= 8 ? uint32le(packet, replicatedAt) : null,
			time: replicated >= 8 ? uint32le(packet, replicatedAt + 4) : null,
			start: at,
			length
		}

		// Compressed payloads: replicated data is one byte (the time delta), the offset field the presentation time, and
		// the data whole objects, each behind its length byte.
		if (replicated === 1) {
			const delta = packet[replicatedAt] ?? 0
			const parts: { start: number; length: number; time: number }[] = []

			for (let sub = at, k = 0; sub < at + length; k++) {
				const size = packet[sub] ?? 0

				parts.push({ start: sub + 1, length: Math.min(size, at + length - sub - 1), time: offset + k * delta })
				sub += 1 + size
			}

			payload.parts = parts
		}

		payloads.push(payload)
		at += length
	}

	return payloads
}

interface Pending {
	unit: number
	part: number
	key: boolean
	time: number
	size: number
	received: number
	// The single fragment's place (and bytes, in the read window) when the object came whole, else its assembled bytes.
	whole: { pos: number; data: Uint8Array } | null
	bytes: Uint8Array | null
}

interface Track {
	number: number
	stream: AsfStream
	demux: DemuxTrack
	frame: number
	mpegAudio: boolean
	// H.264: its parameter sets, for presentation times from picture order counts, and those kept in the format
	// header (put in front of key pictures that carry none).
	avc: AvcParameters | null
	parameterSets: Uint8Array | null
	// H.264: whether its objects carry presentation times (above 0) or decode times, and by how many pictures' account.
	votes: number
	// H.264: the times of the first objects, while the pictures' spacing is not known.
	seen: number[] | null
}

// The H.264 clocks before a data packet, by track.
type Clocks = Map<number, PictureClock>

// The H.264 objects of one track in a read, in decode order.
interface PictureRun {
	track: Track
	clock: PictureClock | null
	objects: Pending[]
	// Their pictures, unless the object times are known to be decode times and so is the clock, and the order count's state
	// before the first and after the last.
	orders: PictureOrder[] | null
	start: AvcPocState
	poc: AvcPocState
	// Nothing shows yet that the stream's pictures are not shown as decoded.
	inOrder: boolean
}

class AsfReader implements ContainerReader {
	public readonly duration: number | null
	public readonly dataStart: number
	private readonly input: Input
	private readonly size: number
	private readonly packetSize: number
	private readonly preroll: number
	private readonly dataEnd: number
	private readonly streams: Map<number, Track>
	private readonly checkpoints = new Map<number, Clocks>()
	private simpleIndex: { interval: number; packets: Uint32Array } | null | undefined

	public constructor(input: Input, size: number, header: AsfHeader, packetSize: number, streams: Map<number, Track>) {
		this.input = input
		this.size = size
		this.packetSize = packetSize
		this.preroll = header.preroll
		this.duration = header.duration
		this.dataStart = header.headerSize + ASF_DATA_HEADER_BYTES
		this.dataEnd = header.packets > 0 ? Math.min(size, this.dataStart + header.packets * packetSize) : size
		this.streams = streams
	}

	public get tracks(): DemuxTrack[] {
		return [...this.streams.values()].map(track => track.demux)
	}

	public readPackets(pos: number): Promise<{ packets: DemuxPacket[]; next: number } | null> {
		return this.read(pos, [...this.streams.keys()])
	}

	private async read(pos: number, tracks: readonly number[]): Promise<{ packets: DemuxPacket[]; next: number } | null> {
		if (pos + this.packetSize > this.dataEnd) {
			return null
		}

		const packets: DemuxPacket[] = []
		const runs = this.pictureRuns(pos)
		const next = await this.readObjects(pos, tracks, packets, runs)
		const clocks: Clocks = new Map()

		for (const run of runs.values()) {
			const { clock, times } = this.timePictures(run, pos, next)

			if (next >= this.dataEnd) {
				times.push(Infinity)
			}

			for (const [index, object] of run.objects.entries()) {
				this.emit(run, packets, clock, object, times, index)
			}

			if (clock !== null) {
				clocks.set(run.track.number, clock)
			}
		}

		packets.sort((a, b) => a.unit - b.unit || a.part - b.part)

		if (clocks.size > 0 && !this.checkpoints.has(next)) {
			this.checkpoints.set(next, clocks)

			for (const oldest of this.checkpoints.keys()) {
				if (this.checkpoints.size <= MAX_CHECKPOINTS) {
					break
				}

				this.checkpoints.delete(oldest)
			}
		}

		return { packets, next }
	}

	private pictureRuns(pos: number): Map<number, PictureRun> {
		const runs = new Map<number, PictureRun>()
		const kept = this.checkpoints.get(pos)

		for (const track of this.streams.values()) {
			if (track.avc !== null) {
				const clock = kept?.get(track.number)
				const known = clock === undefined ? this.clockAt(track, pos) : cloneClock(clock)
				const open = !showsInOrder(track.avc) && (known === null || track.votes > -DECIDED_VOTES)
				const start = known === null ? freshPocState() : { ...known.timeline.poc }

				runs.set(track.number, {
					track,
					clock: known,
					objects: [],
					orders: open ? [] : null,
					start,
					poc: { ...start },
					inOrder: false
				})
			}
		}

		return runs
	}

	// The clock of a track where no read stopped, when it needs no picture before or after to start; else null.
	private clockAt(track: Track, pos: number): PictureClock | null {
		return pos === this.dataStart || track.votes > 0 || (track.avc !== null && showsInOrder(track.avc)) ? freshClock() : null
	}

	// Whether the pictures of `run` say too little yet of their times: whether one far off is of the stream, which of
	// their group came before them, or, for one shown after others still to come, whether its time is already its own.
	private timesOpen({ track, clock, objects, orders, start }: PictureRun): boolean {
		if (track.avc === null || objects.length === 0) {
			return false
		}

		const votes = track.votes + (presentationVotes(orders ?? []) ?? 0)

		const read = this.timesOf(objects)
		const { open } =
			votes > 0
				? presentationTimes(read, orders ?? [], clock?.latest ?? [], track.avc, track.frame)
				: decodeTimes(read, clock?.last ?? null, track.frame)

		if (open) {
			return true
		}

		if (orders === null) {
			return false
		}

		return clock === null
			? !joinedClock(orders, track.avc, start, false).settled
			: votes === 0 && awaitsEarlier(clock, orders, track.avc)
	}

	// The times of the objects of `run`, and the clock before its first picture, null when it holds none and no clock is
	// known.
	private timePictures(run: PictureRun, pos: number, next: number): { clock: PictureClock | null; times: number[] } {
		const { track, orders, start, objects } = run
		const read = this.timesOf(objects)
		const ended = next >= this.dataEnd
		const end = ended ? this.duration : undefined
		const known = track.votes > 0
		const votes = presentationVotes(orders ?? [])
		let { clock } = run

		if (track.avc !== null && orders !== null) {
			run.inOrder = track.votes === 0 && votes === null
			track.votes += votes ?? 0
		}

		if (track.votes > 0 !== known) {
			this.checkpoints.clear()
			clock = this.clockAt(track, pos)
		}

		if (track.votes > 0 && track.avc !== null && orders !== null && clock !== null) {
			const { times } = presentationTimes(read, orders, clock.latest, track.avc, track.frame, end)

			clock.latest = latestPictures(clock.latest, orders, times)

			return { clock, times }
		}

		const { times } = decodeTimes(read, clock?.last ?? null, track.frame, end)
		const [first, ...others] = orders ?? []

		if (track.avc !== null && clock === null && first !== undefined) {
			const time = times[first.object] ?? first.time

			clock = joinedClock([{ ...first, time }, ...others], track.avc, start, ended).clock
		}

		return { clock, times }
	}

	// Tells how long a picture of each H.264 stream lasts from its first ones. No clock run without knowing that is kept.
	public async settleSpacing(): Promise<void> {
		const open = [...this.streams.values()].filter(track => track.avc !== null && !showsInOrder(track.avc))

		for (const track of open) {
			track.seen = []
		}

		const end = Math.min(this.dataEnd, this.dataStart + PARAMETER_SEARCH_PACKETS * this.packetSize)

		for (let pos = this.dataStart; pos < end && open.some(track => (track.seen?.length ?? 0) < TIMING_PICTURES);) {
			const read = await this.read(
				pos,
				open.map(track => track.number)
			)

			if (read === null) {
				break
			}

			pos = read.next
		}

		for (const track of open) {
			track.frame = pictureSpacing(track.seen ?? [], track.frame)
			track.seen = null
		}

		this.checkpoints.clear()
	}

	// The objects of `tracks` starting in the window at `pos`: those of `runs` go to theirs, the others' packets to
	// `packets`. Returns where the next read starts: the window's end, which moves on while the times of a run are open.
	private async readObjects(
		pos: number,
		tracks: readonly number[],
		packets: DemuxPacket[],
		runs: Map<number, PictureRun>
	): Promise<number> {
		const window = WINDOW_PACKETS * this.packetSize
		const pending = new Map<string, Pending>()
		let windowEnd = Math.min(this.dataEnd, pos + window)
		let finishEnd = Math.min(this.dataEnd, windowEnd + FINISH_PACKETS * this.packetSize)
		let bytes: Uint8Array = new Uint8Array()
		let bytesStart = pos
		let pendingBytes = 0

		const finish = (track: Track, object: Pending): void => {
			const run = runs.get(track.number)

			if (run === undefined || track.avc === null) {
				this.emit({ track, inOrder: false }, packets, null, object, [], 0)

				return
			}

			const data = object.bytes ?? object.whole?.data ?? null
			const order =
				run.orders === null || data === null
					? null
					: pictureOrder(data, track.avc, run.poc, { object: run.objects.length, time: this.timeOf(object) })

			run.objects.push(object)

			if (order !== null) {
				run.orders?.push(order)
			}
		}

		for (let at = pos; at + this.packetSize <= finishEnd; at += this.packetSize) {
			// Past the window only objects already started are finished; once none is, the read ends, or takes up those of
			// another window.
			if (at >= windowEnd && pending.size === 0) {
				const most = windowEnd - pos > window ? MAX_JOIN_PICTURES : Infinity
				const last = windowEnd >= this.dataEnd || windowEnd - pos >= MAX_JOIN_BYTES

				if (last || ![...runs.values()].some(run => run.objects.length < most && this.timesOpen(run))) {
					break
				}

				at = windowEnd
				windowEnd = Math.min(this.dataEnd, windowEnd + window)
				finishEnd = Math.min(this.dataEnd, windowEnd + FINISH_PACKETS * this.packetSize)
			}

			if (at < bytesStart || at + this.packetSize > bytesStart + bytes.length) {
				bytesStart = at
				bytes = (await readAt(this.input, at, Math.min(WINDOW_PACKETS * this.packetSize, finishEnd - at))) ?? new Uint8Array()

				if (bytes.length < this.packetSize) {
					break
				}
			}

			const packet = bytes.subarray(at - bytesStart, at - bytesStart + this.packetSize)
			let part = 0

			for (const payload of asfPayloads(packet)) {
				const track = this.streams.get(payload.stream)

				if (track === undefined || !tracks.includes(track.number)) {
					continue
				}

				// An object's parts in this unit: one, or a run for the frames of MPEG audio, so the frames of one object
				// never take another's sequence numbers.
				const reserve = track.mpegAudio ? MPEG_OBJECT_PARTS : 1

				if (payload.parts !== undefined) {
					for (const sub of payload.parts) {
						if (at < windowEnd && part + reserve <= MAX_PARTS) {
							finish(track, {
								unit: at,
								part,
								key: payload.key,
								time: sub.time,
								size: sub.length,
								received: sub.length,
								whole: { pos: at + sub.start, data: packet.subarray(sub.start, sub.start + sub.length) },
								bytes: null
							})
							part += reserve
						}
					}

					continue
				}

				const id = `${String(payload.stream)}:${String(payload.object)}`
				let object = pending.get(id)

				if (object === undefined) {
					// An object is taken up only at its first fragment, and only inside the window.
					if (payload.offset !== 0 || at >= windowEnd || part + reserve > MAX_PARTS || payload.time === null) {
						continue
					}

					const size = payload.objectSize ?? payload.length

					if (size > MAX_OBJECT_BYTES || pendingBytes + size > MAX_PENDING_BYTES) {
						continue
					}

					object = {
						unit: at,
						part,
						key: payload.key,
						time: payload.time,
						size,
						received: 0,
						whole: null,
						bytes: null
					}
					part += reserve
					pending.set(id, object)
					pendingBytes += size
				}

				if (payload.offset !== object.received) {
					// A fragment lost or out of order: the object cannot be rebuilt.
					pending.delete(id)
					pendingBytes -= object.size

					continue
				}

				if (object.received === 0 && payload.length >= object.size) {
					object.whole = { pos: at + payload.start, data: packet.subarray(payload.start, payload.start + object.size) }
				} else {
					object.bytes ??= new Uint8Array(object.size)
					object.bytes.set(
						packet.subarray(payload.start, payload.start + Math.min(payload.length, object.size - object.received)),
						object.received
					)
				}

				object.received += payload.length

				if (object.received >= object.size) {
					pending.delete(id)
					pendingBytes -= object.size
					finish(track, object)
				}
			}
		}

		return windowEnd
	}

	private timeOf(object: Pending): number {
		return object.time / 1000 - this.preroll
	}

	private timesOf(objects: readonly Pending[]): number[] {
		return objects.map(object => this.timeOf(object))
	}

	// One whole object, at `index` of those timed `times`, if any are: its packets go to `out`.
	private emit(
		{ track, inOrder }: Pick<PictureRun, "track" | "inOrder">,
		out: DemuxPacket[],
		clock: PictureClock | null,
		object: Pending,
		times: readonly number[],
		index: number
	): void {
		const time = times[index] ?? this.timeOf(object)
		let pts = time
		let key = object.key || track.demux.type === "audio"

		if (track.avc !== null && clock !== null) {
			const data = object.bytes ?? object.whole?.data ?? null
			const stream: PictureStream = {
				parameters: track.avc,
				frame: track.frame,
				presentation: track.votes > 0,
				inOrder: inOrder || showsInOrder(track.avc),
				times,
				index
			}
			const picture = data === null ? null : clockPicture(stream, clock, data, time, object.key)

			pts = picture?.pts ?? time
			key ||= picture?.key === true
			track.seen?.push(time)

			if (key && data !== null && picture?.parameterSets === false && track.parameterSets !== null) {
				object.bytes = withParameterSets(track.parameterSets, data)
				object.size = object.bytes.length
			}
		}

		const base = { track: track.number, pts, unit: object.unit, part: object.part, key }

		if (track.mpegAudio) {
			this.mpegFrames(out, object, base)

			return
		}

		if (object.whole !== null && object.bytes === null) {
			out.push({ ...base, duration: track.frame, pos: object.whole.pos, size: object.size })
		} else if (object.bytes !== null) {
			out.push({ ...base, duration: track.frame, pos: object.unit, size: object.size, payload: object.bytes })
		}
	}

	// MPEG audio objects hold several frames: one packet each, at the object's time onward, numbered within the parts
	// the object took in its unit; frames past those go whole into its last packet.
	private mpegFrames(out: DemuxPacket[], object: Pending, base: Omit<DemuxPacket, "duration" | "pos" | "size">): void {
		const data = object.bytes ?? object.whole?.data ?? null
		const frames: { offset: number; bytes: number; duration: number }[] = []

		for (let offset = 0; data !== null && offset + 4 <= data.length;) {
			const header = mpegAudioHeader(data, offset)
			const frameBytes = header === null ? null : header.frameBytes

			if (header === null || frameBytes === null || offset + frameBytes > data.length) {
				break
			}

			frames.push({ offset, bytes: frameBytes, duration: header.samples / header.rate })
			offset += frameBytes
		}

		let pts = base.pts

		for (let i = 0; data !== null && i < Math.min(frames.length, MPEG_OBJECT_PARTS); i++) {
			const taken = i === MPEG_OBJECT_PARTS - 1 ? frames.slice(i) : frames.slice(i, i + 1)
			const first = taken[0]
			const last = taken.at(-1)

			if (first === undefined || last === undefined) {
				break
			}

			const duration = taken.reduce((sum, frame) => sum + frame.duration, 0)

			out.push({
				...base,
				part: base.part + i,
				pts,
				duration,
				pos: object.unit,
				size: last.offset + last.bytes - first.offset,
				// A copy: the object's bytes may be a view of the read window.
				payload: data.slice(first.offset, last.offset + last.bytes)
			})
			pts += duration
		}
	}

	public resync(pos: number): Promise<number | null> {
		const packets = Math.ceil((pos - this.dataStart) / this.packetSize)
		const at = this.dataStart + Math.max(0, packets) * this.packetSize

		return Promise.resolve(at + this.packetSize <= this.dataEnd ? at : null)
	}

	public async indexedPosition(t: number): Promise<number | null> {
		const index = await this.loadSimpleIndex()

		if (index === null) {
			return null
		}

		const entry = Math.min(index.packets.length - 1, Math.max(0, Math.floor((t + this.preroll) / index.interval)))
		const packet = index.packets[entry]

		return packet === undefined ? null : this.dataStart + packet * this.packetSize
	}

	// The Simple Index after the data object: per time interval, the packet holding the key picture before it.
	private async loadSimpleIndex(): Promise<{ interval: number; packets: Uint32Array } | null> {
		if (this.simpleIndex !== undefined) {
			return this.simpleIndex
		}

		this.simpleIndex = null

		const head = this.dataEnd + 56 <= this.size ? await readAt(this.input, this.dataEnd, 56) : null

		if (head === null || !isGuid(head, 0, ASF_SIMPLE_INDEX)) {
			return null
		}

		const interval = uint64le(head, 40) / 1e7
		const count = Math.min(uint32le(head, 52), Math.floor((this.size - this.dataEnd - 56) / 6), Math.floor(MAX_SIMPLE_INDEX_BYTES / 6))
		const entries = count > 0 && interval > 0 ? await readAt(this.input, this.dataEnd + 56, count * 6) : null

		if (entries === null) {
			return null
		}

		const packets = new Uint32Array(Math.floor(entries.length / 6))

		for (let i = 0; i < packets.length; i++) {
			packets[i] = uint32le(entries, i * 6)
		}

		this.simpleIndex = { interval, packets }

		return this.simpleIndex
	}
}

function audioTrack(stream: Extract<AsfStream, { audio: unknown }>, isDefault: boolean): DemuxTrack {
	const { audio, specific } = stream
	const channels = audio.ch ?? 2
	const sampleRate = audio.rate ?? 44100
	const tag = waveFormatTag(specific, 0, specific.length)
	let codec: AudioCodec | null = null

	if (audio.codec === "mp3" || audio.codec === "aac" || audio.codec === "ac3") {
		codec = audio.codec
	} else if (audio.codec === "pcm") {
		codec = pcmCodec(tag, uint16le(specific, 14))
	}

	const extra = specific.length >= 18 ? waveFormatExtra(specific, 0, specific.length) : null

	return {
		type: "audio",
		number: stream.number,
		name: null,
		language: "und",
		isDefault,
		internalCodecId: tag,
		codec,
		channels,
		sampleRate,
		decoderConfig:
			codec === null
				? null
				: {
						codec: codec === "mp3" || codec.startsWith("pcm") ? codec : (audio.codecString ?? codec),
						numberOfChannels: channels,
						sampleRate,
						...(codec === "aac" && extra !== null && extra.length >= 2 ? { description: extra } : {})
					}
	}
}

async function openAsf(input: Input): Promise<ContainerReader> {
	const size = input._reader.fileSize ?? 0
	const prefix = (await readAt(input, 0, Math.min(size, 30))) ?? new Uint8Array()
	// The header read no further than the probe's walker reads it.
	const headerSize = Math.min(size, uint64le(prefix, 16), BLOCK_BYTES)
	const header = parseAsfHeader((await readAt(input, 0, headerSize)) ?? prefix)
	const packetSize = header.packetSize !== null && header.packetSize <= MAX_PACKET_BYTES ? header.packetSize : 0
	const streams = new Map<number, Track>()
	let firstAudio = true

	for (const stream of header.streams) {
		const frame = header.frameTime.get(stream.number) ?? 1 / 30

		if ("video" in stream) {
			const codec = stream.video.codec === null ? null : (VIDEO_CODECS[stream.video.codec] ?? null)

			streams.set(stream.number, {
				number: stream.number,
				stream,
				frame,
				mpegAudio: false,
				avc: null,
				parameterSets: null,
				votes: 0,
				seen: null,
				demux: {
					type: "video",
					number: stream.number,
					name: null,
					language: "und",
					isDefault: true,
					internalCodecId: stream.video.fourcc,
					codec,
					width: stream.video.w,
					height: stream.video.h,
					squarePixelWidth: stream.video.w,
					squarePixelHeight: stream.video.h,
					decoderConfig: null
				}
			})
		} else {
			streams.set(stream.number, {
				number: stream.number,
				stream,
				frame,
				mpegAudio: stream.audio.codec === "mp3" || stream.audio.codec === "mp2" || stream.audio.codec === "mp1",
				avc: null,
				parameterSets: null,
				votes: 0,
				seen: null,
				demux: audioTrack(stream, firstAudio)
			})
			firstAudio = false
		}
	}

	const reader = new AsfReader(input, size, header, packetSize, streams)

	if (packetSize > 0) {
		await nameAvc(input, reader, header, streams)
	}

	return reader
}

function applyParameters(track: Track, parameters: AvcParameters, header: AsfHeader): void {
	const { sps } = parameters

	if (track.demux.type !== "video") {
		return
	}

	track.avc = parameters
	track.frame = header.frameTime.get(track.number) ?? sps.frameSeconds ?? track.frame
	track.demux = {
		...track.demux,
		width: sps.width,
		height: sps.height,
		squarePixelWidth: sps.par > 1 ? Math.round(sps.width * sps.par) : sps.width,
		squarePixelHeight: sps.par < 1 ? Math.round(sps.height / sps.par) : sps.height,
		decoderConfig: { codec: avcConfigCodecString("avc1", sps), codedWidth: sps.width, codedHeight: sps.height }
	}
}

// H.264 in ASF is Annex B. Its parameter sets follow the BITMAPINFOHEADER as extra data, or come in band: then the
// first key picture names the codec and the size.
async function nameAvc(input: Input, reader: AsfReader, header: AsfHeader, streams: Map<number, Track>): Promise<void> {
	const avc = [...streams.values()].filter(track => {
		if (track.demux.type !== "video" || track.demux.codec !== "avc") {
			return false
		}

		// The type-specific data: picture size (8), flags (1), format size (2), then the BITMAPINFOHEADER, whose size
		// counts the extra data after its 40 bytes.
		const { specific } = track.stream
		const biSize = uint32le(specific, 11)
		const extra = specific.subarray(11 + 40, biSize > 40 ? 11 + biSize : specific.length)
		const parameters = extra.length > 0 ? avcParameters(extra, null) : null

		if (parameters !== null) {
			applyParameters(track, parameters, header)
			track.parameterSets = extra
		}

		return parameters === null
	})
	let pos = reader.dataStart

	for (let read = 0; avc.length > 0 && read < PARAMETER_SEARCH_PACKETS; read += WINDOW_PACKETS) {
		const result = await reader.readPackets(pos)

		if (result === null) {
			break
		}

		for (const packet of result.packets) {
			const track = avc.find(candidate => candidate.number === packet.track)
			const data = packet.payload ?? (await readAt(input, packet.pos, Math.min(packet.size, 64 * 1024)))
			const parameters = data === null ? null : avcParameters(data, null)

			if (track !== undefined && parameters !== null) {
				applyParameters(track, parameters, header)
				avc.splice(avc.indexOf(track), 1)
			}
		}

		pos = result.next
	}

	await reader.settleSpacing()

	for (const track of streams.values()) {
		// A picture stream whose parameters were never found plays nothing.
		if (track.demux.type === "video" && track.demux.decoderConfig === null) {
			track.demux = { ...track.demux, codec: null }
		}
	}
}

class AsfInputFormat extends InputFormat {
	public readonly name = "ASF"
	public readonly mimeType = "video/x-ms-asf"
	public readonly supportsTimestampedMediaData = true

	public override async _getMatchPosition(input: Input): Promise<number | null> {
		const head = await readAt(input, 0, 16)

		return head !== null && isGuid(head, 0, ASF_HEADER) ? 0 : null
	}

	public override _createDemuxer(input: Input): PacketDemuxer {
		return new PacketDemuxer(input, "video/x-ms-asf", openAsf)
	}
}

export const ASF = new AsfInputFormat()
