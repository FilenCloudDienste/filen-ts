import { AudioSampleSink, EncodedPacket, registerDecoder, type AudioSample, type InputAudioTrack } from "mediabunny"
import { BlockAbortError } from "@/lib/media/blockCache"
import type { RemuxStats } from "@/lib/media/remuxTypes"
import {
	audioSpecificConfig,
	FirstChunkConfig,
	LinearResampler,
	nextBlockTimestamp,
	TRANSCODE_BITRATE,
	TRANSCODE_CHANNELS,
	TRANSCODE_SAMPLE_RATE,
	type EncoderTarget
} from "@/workers/remux/audioMix.logic"
import { downmixToStereo, type Speaker } from "@/workers/remux/channelLayout.logic"
import { decodedChannelMask, FfmpegAudioDecoder } from "@/workers/remux/ffmpegDecoder"
import type { FragmentedTrackOutput } from "@/workers/remux/output"
import type { PumpItem, PumpReader, PumpWriter } from "@/workers/remux/pump"

function normalizedConfig(config: AudioDecoderConfig): AudioDecoderConfig {
	const { description } = config

	if (description === undefined || !config.codec.startsWith("mp4a.")) {
		return config
	}

	const bytes = ArrayBuffer.isView(description)
		? new Uint8Array(description.buffer, description.byteOffset, description.byteLength)
		: new Uint8Array(description)

	return { ...config, description: audioSpecificConfig(bytes) }
}

// Blocks the encoder may hold before the writer waits for it to catch up. Generous: WebKit's AAC
// encoder keeps a few inputs queued until more audio arrives, so a small cap would wait on it forever.
const MAX_ENCODE_QUEUE = 32

// The wait is also cut short by time, never resting on a dequeue event alone.
const ENCODE_WAIT_MS = 50

// The silence a gap is filled with, encoded in blocks of about a decoded block's size.
const SILENT_FRAMES = 2048
const SILENCE = new Float32Array(SILENT_FRAMES * TRANSCODE_CHANNELS)

// How much audio is read from a jump ahead on before the gap is filled. One damaged timestamp in an MPEG-TS file moves
// all frames of its packet (up to some 360 ms at low bitrates); the source goes back after them.
const CONFIRM_GAP_US = 1_000_000

// The longest gap filled for what little audio is left when the track ends before that: a longer one is more likely a
// damaged timestamp, and its silence would play on long after the video.
const MAX_FINAL_GAP_US = 10_000_000

// Mediabunny picks a registered decoder over the browser's own for the codecs it supports.
registerDecoder(FfmpegAudioDecoder)

export interface SampleItem extends PumpItem {
	sample: AudioSample
}

export interface SampleReader extends PumpReader<SampleItem> {
	close(): Promise<void>
}

// Decoded audio from `time` on, in order, as pump items. The wait counts towards the transcode's cost:
// the decoder works in a nested worker while this one waits. A read aborted by a seek that this pump
// survived (the demuxer can serve a new read through an old, aborted one) restarts decoding once where
// it left off.
export function sampleReader(track: InputAudioTrack, stats: RemuxStats, isCancelled: () => boolean): SampleReader {
	const sink = new AudioSampleSink(track)
	let samples: AsyncGenerator<AudioSample, void, unknown> | null = null
	// End of the last sample handed out; a decode just (re)started skips what lies before it.
	let resumeAt = 0
	let resuming = false

	const pull = async (retried: boolean): Promise<SampleItem | null> => {
		const begun = performance.now()

		try {
			for (;;) {
				const next = await samples?.next()

				if (next === undefined || next.done === true) {
					return null
				}

				const sample = next.value

				if (resuming && sample.timestamp + sample.duration <= resumeAt) {
					sample.close()

					continue
				}

				resuming = false
				resumeAt = sample.timestamp + sample.duration

				return { timestamp: sample.timestamp, duration: sample.duration, type: "key", sample }
			}
		} catch (error) {
			if (retried || !(error instanceof BlockAbortError) || isCancelled()) {
				throw error
			}

			resuming = true
			samples = sink.samples(resumeAt)

			return await pull(true)
		} finally {
			stats.decodeWaitSeconds += (performance.now() - begun) / 1000
		}
	}

	return {
		first: time => {
			resumeAt = time
			resuming = true
			samples = sink.samples(time)

			return pull(false)
		},
		next: () => pull(false),
		close: async () => {
			await samples?.return(undefined)
		}
	}
}

// Decoded samples → stereo 48 kHz → the browser's own AudioEncoder → fragmented MP4.
export class TranscodeWriter implements PumpWriter<SampleItem> {
	private readonly encoder: AudioEncoder
	private readonly output: FragmentedTrackOutput
	private readonly stats: RemuxStats
	private resampler: LinearResampler | null = null
	// Where the next encoded frame lies; null before the first block, which starts at its own timestamp.
	private nextTimestampUs: number | null = null
	// Samples not encoded yet: those from a jump ahead on, until the source confirms it or goes back. `heldUs` is their
	// length.
	private held: AudioSample[] = []
	private heldUs = 0
	// Closed, or cancelled during a fill: nothing more is encoded.
	private stopped = false
	private pending: Promise<void> = Promise.resolve()
	private failure: unknown = null
	private readonly layout: (channels: number, mask: number | null) => Speaker[]
	private readonly firstConfig = new FirstChunkConfig<AudioDecoderConfig>()

	// `layout` names the decoded planes' speakers for a channel count and the decoder's channel mask, if any.
	public constructor(params: {
		target: EncoderTarget
		output: FragmentedTrackOutput
		stats: RemuxStats
		layout: (channels: number, mask: number | null) => Speaker[]
	}) {
		const { target, output, stats } = params

		this.output = output
		this.stats = stats
		this.layout = params.layout
		this.encoder = new AudioEncoder({
			output: (chunk, meta) => {
				// Priming output before the stream's start has nowhere to go on the source timeline; the
				// decoder config it may carry goes with the first chunk written instead.
				const dropped = chunk.timestamp < 0
				const decoderConfig = this.firstConfig.take(meta?.decoderConfig, dropped)

				if (dropped) {
					return
				}

				const packet = EncodedPacket.fromEncodedChunk(chunk)
				const config = decoderConfig === undefined ? undefined : { decoderConfig: normalizedConfig(decoderConfig) }

				this.pending = this.pending.then(() => this.output.write(packet, config))
				this.pending.catch((error: unknown) => {
					this.failure ??= error
				})
			},
			error: error => {
				this.failure ??= error
			}
		})
		this.encoder.configure({
			codec: target.codec,
			sampleRate: TRANSCODE_SAMPLE_RATE,
			numberOfChannels: TRANSCODE_CHANNELS,
			bitrate: TRANSCODE_BITRATE
		})
	}

	public async write({ sample }: SampleItem): Promise<void> {
		this.held.push(sample)
		this.heldUs += sample.microsecondDuration
		await this.release(false)
	}

	private place(sample: AudioSample): { timestampUs: number; reanchored: boolean } {
		return nextBlockTimestamp({
			expectedUs: this.nextTimestampUs,
			sourceUs: sample.microsecondTimestamp,
			blockUs: sample.microsecondDuration
		})
	}

	// How far ahead of the encoder's input `sample` is to start.
	private gapUs(sample: AudioSample): number {
		return this.nextTimestampUs === null ? 0 : this.place(sample).timestampUs - this.nextTimestampUs
	}

	// Encodes the held samples up to a jump ahead still to be confirmed, or all of them once the track has `ended`. One
	// whose jump the source went back from is damaged and lies right after what was encoded before; any other lies at its
	// own timestamp.
	private async release(ended: boolean): Promise<void> {
		for (let sample = this.held[0]; sample !== undefined; sample = this.held[0]) {
			const { microsecondTimestamp } = sample
			const gapUs = this.gapUs(sample)
			const confirmed = this.heldUs >= CONFIRM_GAP_US
			const damaged =
				gapUs > 0 &&
				((ended && !confirmed && gapUs > MAX_FINAL_GAP_US) ||
					this.held.some(later => later.microsecondTimestamp < microsecondTimestamp))

			if (gapUs > 0 && !damaged && !confirmed && !ended) {
				return
			}

			this.held.shift()
			this.heldUs -= sample.microsecondDuration

			try {
				// Inside: the sample is closed however the write ends.
				this.throwIfFailed()

				if (!this.stopped && (damaged || (await this.reach(sample)))) {
					this.transcode(sample)
				}
			} finally {
				sample.close()
			}

			await this.settled()
		}
	}

	// Brings the encoder's input to where `sample` starts. False when the sample is not encoded: an overlap has it
	// covered already, or the pump was stopped on the way.
	private async reach(sample: AudioSample): Promise<boolean> {
		const expectedUs = this.nextTimestampUs
		const { timestampUs, reanchored } = this.place(sample)

		if (!reanchored) {
			return true
		}

		// A jump in the source (a gap or overlap): the resampler's carried state belongs to before it.
		this.resampler = null

		if (expectedUs === null) {
			this.nextTimestampUs = timestampUs

			return true
		}

		// More than a block back, so all of this one was encoded before.
		if (timestampUs < expectedUs) {
			return false
		}

		await this.silence(Math.round(((timestampUs - expectedUs) * TRANSCODE_SAMPLE_RATE) / 1_000_000))

		return !this.stopped
	}

	// Fills a gap in the source, no faster than the player asks for media. The encoder's input has to stay continuous:
	// Chromium's and Firefox's encoders count frames from the first timestamp and ignore a later jump, and Chromium's
	// MediaSource plays straight across a hole between packets.
	private async silence(frames: number): Promise<void> {
		for (let left = frames; left > 0; left -= SILENT_FRAMES) {
			const count = Math.min(left, SILENT_FRAMES)

			this.encode(SILENCE.subarray(0, count * TRANSCODE_CHANNELS), count)
			await this.settled()

			if (!(await this.output.waitForRoom()) || this.encoder.state !== "configured") {
				this.stopped = true

				return
			}
		}
	}

	private transcode(sample: AudioSample): void {
		const begun = performance.now()

		try {
			const frames = sample.numberOfFrames
			const planes: Float32Array[] = []

			for (let channel = 0; channel < sample.numberOfChannels; channel++) {
				const plane = new Float32Array(frames)

				sample.copyTo(plane, { planeIndex: channel, format: "f32-planar" })
				planes.push(plane)
			}

			const stereo = downmixToStereo(planes, this.layout(planes.length, decodedChannelMask(sample)))
			const [left, right] = sample.sampleRate === TRANSCODE_SAMPLE_RATE ? stereo : this.resample(sample.sampleRate, stereo)
			const count = left.length

			if (count === 0) {
				return
			}

			const data = new Float32Array(count * TRANSCODE_CHANNELS)

			data.set(left, 0)
			data.set(right, count)
			this.encode(data, count)
			this.stats.transcodedMediaSeconds += sample.duration
		} finally {
			this.stats.transcodeSeconds += (performance.now() - begun) / 1000
		}
	}

	// Encodes `count` frames right after those before them.
	private encode(data: Float32Array<ArrayBuffer>, count: number): void {
		const timestamp = this.nextTimestampUs ?? 0
		const audioData = new AudioData({
			format: "f32-planar",
			sampleRate: TRANSCODE_SAMPLE_RATE,
			numberOfFrames: count,
			numberOfChannels: TRANSCODE_CHANNELS,
			timestamp,
			data
		})

		this.nextTimestampUs = timestamp + (count * 1_000_000) / TRANSCODE_SAMPLE_RATE
		this.encoder.encode(audioData)
		audioData.close()
	}

	// The encoder has caught up and its output so far is written.
	private async settled(): Promise<void> {
		while (this.encoder.encodeQueueSize > MAX_ENCODE_QUEUE && this.encoder.state === "configured") {
			await new Promise(resolve => {
				this.encoder.addEventListener("dequeue", resolve, { once: true })
				setTimeout(resolve, ENCODE_WAIT_MS)
			})
		}

		await this.pending
	}

	private resample(fromRate: number, stereo: [Float32Array, Float32Array]): [Float32Array, Float32Array] {
		this.resampler ??= new LinearResampler(fromRate, TRANSCODE_SAMPLE_RATE)

		const [left, right] = this.resampler.process(stereo)

		return [left ?? new Float32Array(), right ?? new Float32Array()]
	}

	public async end(): Promise<void> {
		await this.release(true)
		this.throwIfFailed()
		await this.encoder.flush()
		await this.pending
		this.throwIfFailed()
		this.close()
		await this.output.end()
	}

	public close(): void {
		this.stopped = true

		for (const sample of this.held.splice(0)) {
			sample.close()
		}

		if (this.encoder.state !== "closed") {
			this.encoder.close()
		}
	}

	private throwIfFailed(): void {
		if (this.failure !== null) {
			throw this.failure instanceof Error ? this.failure : new Error("audio encoding failed", { cause: this.failure })
		}
	}
}
