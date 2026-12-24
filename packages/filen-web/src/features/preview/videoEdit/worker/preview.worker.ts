/// <reference lib="webworker" />
import * as Comlink from "comlink"
import { EncodedPacketSink, IsobmffInputFormat, type EncodedPacket, type InputVideoTrack } from "mediabunny"
import { BlockSource, indexedKeyframeTimes, type VideoProbe } from "@filen/shared/videos"
import { openBlockInput, type BlockInput } from "@/lib/media/blockInput"
import { createFramePipeline, type FramePipeline } from "@/features/preview/videoEdit/gl/pipeline"
import { fitWidth } from "@/features/preview/videoEdit/gl/pipeline.logic"
import { outputGeometry, sourceFrame, sourceToOutputTime } from "@/features/preview/videoEdit/lib/plan"
import { keyframeAtOrBefore } from "@/features/preview/videoEdit/lib/timeline.logic"
import { FrameDecodeError, GopDecoder, SupersededError } from "@/features/preview/videoEdit/worker/gopDecoder"
import { WaveformTap } from "@/features/preview/videoEdit/worker/waveform"
import {
	PriorityLock,
	filmstripSize,
	planFilmstrip,
	sourceInfo,
	type DemuxedFacts
} from "@/features/preview/videoEdit/worker/preview.logic"
import type {
	FilterThumbnail,
	TimeRange,
	VideoEditRecipe,
	VideoSourceAudioTrack,
	VideoSourceInfo
} from "@/features/preview/videoEdit/types"

// The video editor's preview worker: one open source at a time, read through a block cache over the range port the
// page opened. It answers exact frames for the trim handles and the stage (decoded by ONE VideoDecoder kept positioned
// in its GOP, drawn by the same GPU pass the export uses), the filmstrip (keyframes through that same decoder, so
// there is never a second one, which iOS cannot afford, and its reads feed the waveform), and the waveform (peaks from
// blocks already fetched, never a read of its own). client.ts owns its lifecycle.

export interface PreviewOpenParams {
	port: MessagePort
	size: number
	probe: VideoProbe | null
}

export interface FilmstripFrame {
	time: number
	bitmap: ImageBitmap
}

// The page's callback as the worker holds it: a Comlink proxy, which can be released.
type WaveformCallback = ((peaks: Float32Array) => void | Promise<void>) & Partial<Comlink.ProxyMethods>

// Index reads the keyframe list may make (Cues or an mfra) beyond what the demuxer already read.
const KEYFRAME_INDEX_READS = 16
// An index and the demuxer time one keyframe at most this far apart.
const SAME_KEYFRAME_SECONDS = 0.001

// Keyframes one filmstrip call decodes at most: a call stays short enough to yield promptly and its bitmaps few
// enough to hold.
const FRAME_BATCH_MAX_FRAMES = 24
// Keyframes in a row that may fail to decode before a filmstrip call gives up: each one costs a new decoder.
const MAX_FAILED_KEYFRAMES = 4

interface Session {
	block: BlockInput
	info: VideoSourceInfo
	track: InputVideoTrack | null
	decoder: GopDecoder<EncodedPacket> | null
	pipeline: FramePipeline | null
	canvas: OffscreenCanvas | null
	tap: WaveformTap | null
	lock: PriorityLock
	// Bumped by every frame request; a request whose number is no longer current stops.
	frameRequest: number
	// The same for filter thumbnails, apart: a thumbnail never stops a stage frame, nor a stage frame a thumbnail.
	thumbnailRequest: number
	// The same for saved stills, apart from both: a still never stops a stage frame, nor a stage frame a still.
	stillRequest: number
	filmstrips: Set<number>
	// Waveform subscriptions by id, each with what ends it.
	waveforms: Map<number, () => void>
}

let session: Session | null = null
// Bumped by every open() and close(): an open() whose number is no longer current never becomes the session.
let generation = 0
// The block input of an open() still reading the source's header.
let opening: BlockInput | null = null

// Another decoder holds the hardware (an export on iOS): nothing decodes until resumeDecoding(). The worker's, not a
// session's, so a source opened meanwhile starts suspended.
let decodingSuspended = false

function current(): Session {
	if (session === null) {
		throw new Error("no video open")
	}

	return session
}

// An index's keyframe times with, for a fragmented MP4, those of the samples its moov holds: they are in no mfra, and the
// demuxer lists them from its sample tables without reading packet data.
async function withKeysBefore(listed: Float64Array | null, { input }: BlockInput, track: InputVideoTrack): Promise<Float64Array | null> {
	const first = listed?.[0]

	if (listed === null || first === undefined || !((await input.getFormat()) instanceof IsobmffInputFormat)) {
		return listed
	}

	const sink = new EncodedPacketSink(track)
	const last = await sink.getKeyPacket(first - SAME_KEYFRAME_SECONDS, { metadataOnly: true })

	if (last === null) {
		return listed
	}

	const times: number[] = []

	// Stops at the last one: the key packet after it may be many fragments on.
	for (
		let packet = await sink.getFirstKeyPacket({ metadataOnly: true });
		packet !== null && packet.timestamp < last.timestamp;
		packet = await sink.getNextKeyPacket(packet, { metadataOnly: true })
	) {
		times.push(packet.timestamp)
	}

	return Float64Array.from([...times, last.timestamp, ...listed])
}

async function keyframeTimes(block: BlockInput, track: InputVideoTrack, probe: VideoProbe | null): Promise<Float64Array> {
	// A fragmented MP4 (mfra) or Matroska (Cues) lists its keyframes in an index; reading them through the demuxer
	// would walk every fragment or cluster of the file.
	if (probe?.index !== "moov") {
		const source = new BlockSource(block.cache.size, (start, end) => Promise.resolve(block.cache.read(start, end)), {
			maxBlockReads: KEYFRAME_INDEX_READS
		})
		const listed = await indexedKeyframeTimes(source)
			.then(times => withKeysBefore(times, block, track))
			.catch(() => null)

		if (listed !== null) {
			return listed
		}

		if (probe !== null) {
			return new Float64Array(0)
		}
	}

	// MP4 sample tables: the demuxer holds them; no packet data is read.
	const sink = new EncodedPacketSink(track)
	const times: number[] = []

	for (
		let packet = await sink.getFirstKeyPacket({ metadataOnly: true });
		packet !== null;
		packet = await sink.getNextKeyPacket(packet, { metadataOnly: true })
	) {
		times.push(packet.timestamp)
	}

	return Float64Array.from(times).sort()
}

async function demuxedFacts(block: BlockInput, probe: VideoProbe | null): Promise<{ facts: DemuxedFacts; track: InputVideoTrack | null }> {
	const { input } = block
	const [track, audioTracks, tracks, format, tags] = await Promise.all([
		input.getPrimaryVideoTrack(),
		input.getAudioTracks(),
		input.getTracks(),
		input.getFormat(),
		input.getMetadataTags().catch(() => undefined)
	])
	const audio: VideoSourceAudioTrack[] = await Promise.all(
		audioTracks.map(async audioTrack => {
			const language = await audioTrack.getLanguageCode()

			return {
				number: audioTrack.number,
				codec: await audioTrack.getCodec(),
				channels: await audioTrack.getNumberOfChannels(),
				language: language === "und" ? null : language
			}
		})
	)
	const hasSubtitleTracks = tracks.some(candidate => candidate.type === "subtitle")

	if (track === null) {
		return {
			track,
			facts: {
				duration: await input.computeDuration().catch(() => 0),
				displayWidth: 0,
				displayHeight: 0,
				codedWidth: 0,
				codedHeight: 0,
				rotation: 0,
				frameRate: 0,
				videoCodec: null,
				colorTransfer: null,
				keyframes: new Float64Array(0),
				audio,
				formatName: format.name,
				hasSubtitleTracks,
				metadataRaw: tags?.raw,
				previewable: false
			}
		}
	}

	const [displayWidth, displayHeight, codedWidth, codedHeight, rotation, codec, colorSpace, previewable] = await Promise.all([
		track.getDisplayWidth(),
		track.getDisplayHeight(),
		track.getCodedWidth(),
		track.getCodedHeight(),
		track.getRotation(),
		track.getCodecParameterString(),
		track.getColorSpace().catch(() => null),
		track.canDecode().catch(() => false)
	])
	const duration = probe?.durationSec ?? (await input.computeDuration().catch(() => 0))
	const frameRate = await track
		.computeFrameRateMetrics()
		.then(metrics => metrics.averageFrameRate)
		.catch(() => 0)

	return {
		track,
		facts: {
			duration,
			displayWidth,
			displayHeight,
			codedWidth,
			codedHeight,
			rotation,
			frameRate,
			videoCodec: codec,
			colorTransfer: colorSpace?.transfer ?? null,
			keyframes: await keyframeTimes(block, track, probe),
			audio,
			formatName: format.name,
			hasSubtitleTracks,
			metadataRaw: tags?.raw,
			previewable
		}
	}
}

function ensurePipeline(s: Session): FramePipeline {
	if (s.pipeline === null) {
		s.canvas = new OffscreenCanvas(1, 1)
		const frame = sourceFrame(s.info)

		s.pipeline = createFramePipeline(s.canvas, {
			sourceRotation: s.info.rotation,
			naturalSize: { width: frame.squareWidth, height: frame.squareHeight },
			...(s.info.transfer === "sdr" ? {} : { sourceTransfer: s.info.transfer })
		})
	}

	return s.pipeline
}

async function ensureDecoder(s: Session): Promise<GopDecoder<EncodedPacket>> {
	if (decodingSuspended) {
		throw new SupersededError()
	}

	if (s.decoder !== null) {
		return s.decoder
	}

	const track = s.track
	const config = track === null || !s.info.previewable ? null : await track.getDecoderConfig()

	if (track === null || config === null) {
		throw new Error("this video cannot be decoded here")
	}

	const sink = new EncodedPacketSink(track)

	s.decoder = new GopDecoder({ ...config, optimizeForLatency: true, hardwareAcceleration: "no-preference" }, sink)

	return s.decoder
}

// An HDR source's preview is tone-mapped to SDR (from the RGB upload: pipeline.ts renderBitmap).
function previewHdr(s: Session): "toSdr" | null {
	return s.info.transfer === "sdr" ? null : "toSdr"
}

// `frame` drawn once per filter through the stage's pass, `height` px high at most (never above the output's own).
function renderThumbnails(
	s: Session,
	frame: VideoFrame,
	recipe: VideoEditRecipe,
	filters: readonly (string | null)[],
	height: number
): FilterThumbnail[] {
	const pipeline = ensurePipeline(s)
	const geometry = outputGeometry(recipe, s.info)
	const size = filmstripSize(geometry, Math.min(height, geometry.height))
	const out: FilterThumbnail[] = []

	try {
		for (const filter of filters) {
			// No text boxes: they would be rasterised at the thumbnail's size, and a filter shows without them.
			const variant: VideoEditRecipe = { ...recipe, filter, text: [] }

			out.push({ filter, bitmap: pipeline.renderBitmap(frame, variant, size.width, size.height, 0, previewHdr(s)) })
		}
	} catch (error) {
		for (const thumbnail of out) {
			thumbnail.bitmap.close()
		}

		throw error
	}

	return out
}

// A filmstrip still in display orientation: the frame drawn turned by the source's rotation onto a small canvas.
let stillCanvas: OffscreenCanvas | null = null

function still(frame: VideoFrame, s: Session, height: number): ImageBitmap {
	const size = filmstripSize(s.info, height)

	stillCanvas ??= new OffscreenCanvas(size.width, size.height)
	stillCanvas.width = size.width
	stillCanvas.height = size.height

	const context = stillCanvas.getContext("2d")

	if (context === null) {
		throw new Error("no 2D context")
	}

	const turned = s.info.rotation % 180 !== 0
	const drawWidth = turned ? size.height : size.width
	const drawHeight = turned ? size.width : size.height

	context.translate(size.width / 2, size.height / 2)
	context.rotate((s.info.rotation * Math.PI) / 180)
	context.drawImage(frame, -drawWidth / 2, -drawHeight / 2, drawWidth, drawHeight)

	return stillCanvas.transferToImageBitmap()
}

function closeSession(s: Session): void {
	s.filmstrips.clear()

	for (const stop of s.waveforms.values()) {
		stop()
	}

	s.waveforms.clear()
	s.tap?.close()
	s.decoder?.close()
	s.pipeline?.dispose()
	s.block.close()
}

// Ends the open source, and an open() still in progress.
function closeCurrent(): void {
	generation++
	opening?.close()
	opening = null

	if (session !== null) {
		closeSession(session)
		session = null
	}
}

const api = {
	// A close() or a newer open() meanwhile supersedes this one (it rejects with an AbortError).
	async open(params: PreviewOpenParams): Promise<VideoSourceInfo> {
		closeCurrent()

		const opened = generation
		let tap: WaveformTap | null = null
		const block = openBlockInput(params.port, params.size, "edit", {
			onBlock: index => {
				tap?.onBlock(index)
			}
		})

		opening = block

		try {
			const { facts, track } = await demuxedFacts(block, params.probe)

			if (generation !== opened) {
				throw new SupersededError()
			}

			const info = sourceInfo(params.probe, facts, params.size)

			opening = null
			session = {
				block,
				info,
				track,
				decoder: null,
				pipeline: null,
				canvas: null,
				tap: null,
				lock: new PriorityLock(),
				frameRequest: 0,
				thumbnailRequest: 0,
				stillRequest: 0,
				filmstrips: new Set(),
				waveforms: new Map()
			}

			if (info.audio.length > 0 && info.duration > 0) {
				// Opened while the header blocks the demuxer just read are still resident.
				tap = new WaveformTap({ cache: block.cache, size: params.size, duration: info.duration })
				session.tap = tap
				tap.start()
			}

			return info
		} catch (error) {
			block.close()

			// Its reads were stopped: whatever they failed with is not the source's fault.
			if (generation !== opened) {
				throw new SupersededError()
			}

			opening = null

			throw error
		}
	},

	// The frame at `time` (source seconds) with the recipe applied, fitted to `maxWidth`. A newer request supersedes
	// this one (it rejects with an AbortError).
	async frameAt(time: number, recipe: VideoEditRecipe, maxWidth: number): Promise<ImageBitmap> {
		const s = current()
		const request = ++s.frameRequest
		const isCurrent = (): boolean => session === s && s.frameRequest === request && !decodingSuspended
		const release = await s.lock.acquire("interactive")

		try {
			if (!isCurrent()) {
				throw new SupersededError()
			}

			const decoder = await ensureDecoder(s)
			const frame = await decoder.frameAt(time, isCurrent)

			try {
				const out = fitWidth(outputGeometry(recipe, s.info), maxWidth)
				const pipeline = ensurePipeline(s)
				const bitmap = pipeline.renderBitmap(
					frame,
					recipe,
					out.width,
					out.height,
					// A time that was cut shows no text.
					sourceToOutputTime(recipe.keep, recipe.speed, time) ?? Number.NaN,
					previewHdr(s)
				)

				// The stage's recipe is the one whose text boxes stay rasterised.
				pipeline.pruneText(recipe.text)

				return Comlink.transfer(bitmap, [bitmap])
			} finally {
				frame.close()
			}
		} finally {
			release()
		}
	},

	// The frame at `time` with the recipe applied, fitted to `maxWidth`, for saving as a still: its own lane, so the stage
	// frame a pause posts right after never supersedes it, nor it a stage frame. A newer still, a session change and a
	// suspended decoder stop it (it rejects with an AbortError).
	async stillAt(time: number, recipe: VideoEditRecipe, maxWidth: number): Promise<ImageBitmap> {
		const s = current()
		const request = ++s.stillRequest
		const isCurrent = (): boolean => session === s && s.stillRequest === request && !decodingSuspended

		for (;;) {
			const release = await s.lock.acquire("interactive")

			try {
				if (!isCurrent()) {
					throw new SupersededError()
				}

				const decoder = await ensureDecoder(s)
				let frame: VideoFrame

				try {
					frame = await decoder.frameAt(time, isCurrent)
				} catch (error) {
					if (error instanceof SupersededError && isCurrent()) {
						continue
					}

					throw error
				}

				try {
					const out = fitWidth(outputGeometry(recipe, s.info), maxWidth)
					const bitmap = ensurePipeline(s).renderBitmap(
						frame,
						recipe,
						out.width,
						out.height,
						sourceToOutputTime(recipe.keep, recipe.speed, time) ?? Number.NaN,
						previewHdr(s)
					)

					return Comlink.transfer(bitmap, [bitmap])
				} finally {
					frame.close()
				}
			} finally {
				release()
			}
		}
	},

	// The frame at `time` drawn once per filter (the recipe with that filter, without its text boxes), `height` px high
	// at most: one decode (the stage's own when it shows the same time), N passes. A newer call supersedes this one (it
	// rejects with an AbortError); stage frames go first: a decode in progress steps aside for one and resumes after.
	async filterThumbnails(
		time: number,
		recipe: VideoEditRecipe,
		filters: readonly (string | null)[],
		height: number
	): Promise<FilterThumbnail[]> {
		const s = current()
		const request = ++s.thumbnailRequest
		const isCurrent = (): boolean => session === s && s.thumbnailRequest === request && !decodingSuspended

		for (;;) {
			const release = await s.lock.acquire("background")

			try {
				if (!isCurrent()) {
					throw new SupersededError()
				}

				const decoder = await ensureDecoder(s)
				let frame: VideoFrame

				try {
					frame = await decoder.frameAt(time, () => isCurrent() && s.lock.waiting.interactive === 0)
				} catch (error) {
					// Stepped aside for a stage frame: the decoder keeps its position, and this asks again after it.
					if (error instanceof SupersededError && isCurrent()) {
						continue
					}

					throw error
				}

				try {
					const thumbnails = renderThumbnails(s, frame, recipe, filters, height)

					return Comlink.transfer(
						thumbnails,
						thumbnails.map(thumbnail => thumbnail.bitmap)
					)
				} finally {
					frame.close()
				}
			} finally {
				release()
			}
		}
	},

	// Keyframe stills at the given source times, `height` px high, in display orientation, each answered under its
	// keyframe's time (keyframeAtOrBefore): at most FRAME_BATCH_MAX_FRAMES distinct keyframes per call, the rest left
	// out for the timeline to ask again. A keyframe that does not decode is left out too; the call fails only when none
	// did. Yields the decoder to frame requests between stills.
	async filmstrip(id: number, times: readonly number[], height: number): Promise<FilmstripFrame[]> {
		const s = current()
		const keys = s.info.keyframes
		const keyTimes = times.map(time => keyframeAtOrBefore(keys, time))
		const slots = planFilmstrip(keyTimes, FRAME_BATCH_MAX_FRAMES)
		const out: FilmstripFrame[] = []
		// Not cancelFilmstrip(): a cancelled call still finishes the still whose packet it has read.
		const isCurrent = (): boolean => session === s && !decodingSuspended
		let failure: FrameDecodeError | null = null
		let failedInARow = 0

		s.filmstrips.add(id)

		try {
			for (const slot of slots) {
				if (!s.filmstrips.has(id) || !isCurrent()) {
					break
				}

				const release = await s.lock.acquire("background")

				try {
					const decoder = await ensureDecoder(s)
					// A hair past the listed time, so float rounding never lands on the keyframe before.
					const frame = await decoder.keyFrameAt(slot.keyTime + 1e-6, isCurrent)

					failedInARow = 0

					if (frame === null) {
						continue
					}

					try {
						// One still per keyframe, under the keyframe's own time: the timeline draws every slot it stands for
						// from it.
						out.push({ time: slot.keyTime, bitmap: still(frame, s, height) })
					} finally {
						frame.close()
					}
				} catch (error) {
					if (error instanceof SupersededError) {
						break
					}

					if (!(error instanceof FrameDecodeError)) {
						throw error
					}

					failure = error
					failedInARow++

					if (failedInARow >= MAX_FAILED_KEYFRAMES) {
						break
					}
				} finally {
					release()
				}
			}

			if (out.length === 0 && failure !== null) {
				throw failure
			}
		} catch (error) {
			for (const frame of out) {
				frame.bitmap.close()
			}

			throw error
		} finally {
			s.filmstrips.delete(id)
		}

		return Comlink.transfer(
			out,
			out.map(frame => frame.bitmap)
		)
	},

	cancelFilmstrip(id: number): void {
		session?.filmstrips.delete(id)
	},

	// `onUpdate` is the page's callback (a Comlink proxy), released by unwatchWaveform.
	watchWaveform(id: number, range: TimeRange, columns: number, onUpdate: WaveformCallback): void {
		const s = current()
		const send = (peaks: Float32Array): void => {
			void Promise.resolve(onUpdate(Comlink.transfer(peaks, [peaks.buffer]))).catch(() => undefined)
		}

		s.waveforms.get(id)?.()
		s.waveforms.set(id, () => {
			s.tap?.unsubscribe(id)
			onUpdate[Comlink.releaseProxy]?.()
		})

		if (s.tap === null) {
			send(new Float32Array(Math.max(0, Math.floor(columns))).fill(Number.NaN))

			return
		}

		s.tap.subscribe(id, range, columns, send)
	},

	unwatchWaveform(id: number): void {
		const stop = session?.waveforms.get(id)

		session?.waveforms.delete(id)
		stop?.()
	},

	// Another decoder needs the hardware (an export on iOS): the preview's is closed and frame requests fail until
	// resumeDecoding(), a source opened meanwhile included.
	suspendDecoding(): void {
		decodingSuspended = true
		session?.decoder?.release()
	},

	resumeDecoding(): void {
		decodingSuspended = false
	},

	close(): void {
		closeCurrent()
	}
}

export type PreviewWorkerApi = typeof api

Comlink.expose(api)
