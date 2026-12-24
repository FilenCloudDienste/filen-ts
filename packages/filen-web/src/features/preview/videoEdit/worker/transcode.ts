import { VideoSample, type VideoSampleSource } from "mediabunny"
import { needsPixelPass, type OutputGeometry } from "@/features/preview/videoEdit/lib/plan"
import type { HdrHandling, TimeRange, VideoEditRecipe } from "@/features/preview/videoEdit/types"
import { throwIfCancelled } from "@/features/preview/videoEdit/worker/errors"
import type { InterleaveGate } from "@/features/preview/videoEdit/worker/gate"

// The transcode path's video: every kept frame decoded, changed as little as the recipe needs, and encoded.
// - A recipe with colour, text, a flip, a resize or a tone map goes through the one WebGL pass (gl/pipeline.ts). The
//   plan never sends HDR it keeps ("keep", "hevc10") this way: the pass is 8-bit SDR.
// - A crop alone is a view onto the decoded frame (VideoFrame visibleRect, coded pixels): no pixel is copied.
// - Otherwise the decoded frame is encoded as it is.
// Rotation never touches pixels outside the GPU pass: the output track carries it as metadata.

// The frame pipeline (gl/pipeline.ts): see exportApi.ts for the orientation contract.
export interface FramePipelineLike {
	// A 10-bit HDR frame being tone-mapped is read from its own planes, hence async; the frame stays open until it settles.
	renderAsync(
		frame: VideoFrame,
		recipe: VideoEditRecipe,
		outWidth: number,
		outHeight: number,
		outputTimeSec: number,
		hdr: HdrHandling | null
	): Promise<VideoFrame>
	dispose(): void
}

// Turns one decoded frame into the frame to encode; takes ownership of `frame` (closes it, or returns it).
export type FrameStage = (frame: VideoFrame, outputTime: number) => Promise<VideoFrame>

export type FrameStageKind = "gpu" | "crop" | "pass"

// Which stage a recipe needs.
export function frameStageKind(params: { recipe: VideoEditRecipe; geometry: OutputGeometry; hdr: HdrHandling | null }): FrameStageKind {
	const { recipe, geometry, hdr } = params

	if (needsPixelPass(recipe, geometry) || hdr === "toSdr") {
		return "gpu"
	}

	return geometry.codedCrop === null ? "pass" : "crop"
}

// The recipe the pipeline renders: the crop in the unrotated frame's square pixels (a decoded frame's display units)
// and the source's rotation folded into the user's, since decoded frames arrive unrotated (exportApi.ts).
export function pipelineRecipe(recipe: VideoEditRecipe, geometry: OutputGeometry): VideoEditRecipe {
	return { ...recipe, crop: geometry.squareCrop, rotate: geometry.rotation }
}

export function createFrameStage(params: {
	kind: FrameStageKind
	recipe: VideoEditRecipe
	geometry: OutputGeometry
	hdr: HdrHandling | null
	pipeline: FramePipelineLike | null
}): FrameStage {
	const { kind, geometry, hdr, pipeline } = params

	if (kind === "gpu") {
		if (pipeline === null) {
			throw new Error("the GPU pass is needed but no pipeline was made")
		}

		if (hdr === "keep" || hdr === "hevc10") {
			throw new Error(`the GPU pass cannot keep HDR ("${hdr}")`)
		}

		const recipe = pipelineRecipe(params.recipe, geometry)

		return async (frame, outputTime) => {
			try {
				return await pipeline.renderAsync(frame, recipe, geometry.width, geometry.height, outputTime, hdr)
			} finally {
				frame.close()
			}
		}
	}

	const crop = geometry.codedCrop
	const square = geometry.squareCrop

	if (kind === "crop" && crop !== null && square !== null) {
		// Square-pixel display size: an anamorphic source keeps its pixel aspect ratio in the output.
		const displayWidth = Math.max(1, Math.round(square.width))
		const displayHeight = Math.max(1, Math.round(square.height))

		return frame => {
			try {
				// The coded crop is relative to the picture; a decoder may pad the coded frame around it.
				const visible = frame.visibleRect

				return Promise.resolve(
					new VideoFrame(frame, {
						visibleRect: {
							x: (visible?.x ?? 0) + crop.x,
							y: (visible?.y ?? 0) + crop.y,
							width: crop.width,
							height: crop.height
						},
						displayWidth,
						displayHeight
					})
				)
			} finally {
				frame.close()
			}
		}
	}

	// The square-pixel size the frame shows at: an anamorphic source keeps its pixel aspect ratio (WebKit's decoder
	// reports the coded size as the display size).
	const { squareWidth, squareHeight } = geometry

	return frame => {
		if (frame.displayWidth === squareWidth && frame.displayHeight === squareHeight) {
			return Promise.resolve(frame)
		}

		try {
			return Promise.resolve(new VideoFrame(frame, { displayWidth: squareWidth, displayHeight: squareHeight }))
		} finally {
			frame.close()
		}
	}
}

// Decoded frames of a range, in presentation order (mediabunny VideoSampleSink.samples).
export interface DecodedFrame {
	timestamp: number
	duration: number
	// Hands the frame over (the caller closes it); the sample's own hold is released.
	take(): VideoFrame
	// Drops it without taking it.
	close(): void
}

export interface TranscodeVideoParams {
	decode: (range: TimeRange) => AsyncIterable<DecodedFrame>
	ranges: readonly TimeRange[]
	speed: number
	// A speed-up drops the frames above this rate; at normal speed or slower every frame is kept.
	maxFrameRate: number
	stage: FrameStage
	output: VideoSampleSource
	gate: InterleaveGate
	lane: string
	signal: AbortSignal
}

const EPSILON = 0.000_5

// How much of a frame interval early a frame still counts as due: takes up timestamp rounding, and stays clear of the
// frames of a 2× to 4× speed-up capped at the source's own rate, which lie at least a quarter interval apart.
const EARLY_FRACTION = 1 / 8

// How far off its due time, in frame intervals, a frame still counts as on time.
const ON_TIME_FRACTION = 1 / 20

// Thins frames out to a rate: one is due each interval, counted on from the last due time, not from the last kept
// frame, so a source slightly above the rate loses only what exceeds it. A frame that is on time restarts the count:
// where every nth frame comes at almost the rate (29.97 fps at 2× capped at 30), the small difference would otherwise
// add up to an uneven step.
class FramePacer {
	private readonly interval: number
	private due = Number.NEGATIVE_INFINITY

	public constructor(maxFrameRate: number) {
		this.interval = 1 / maxFrameRate
	}

	public take(time: number): boolean {
		if (time < this.due - this.interval * EARLY_FRACTION) {
			return false
		}

		const late = time - this.due
		const onTime = Math.abs(late) < this.interval * ON_TIME_FRACTION

		// After a gap the count starts over as well: the intervals nothing came in are not made up for.
		this.due = (onTime || late >= this.interval ? time : this.due) + this.interval

		return true
	}
}

export async function transcodeVideo(params: TranscodeVideoParams): Promise<{ frames: number; dropped: number }> {
	const { ranges, speed, stage, output, gate, lane, signal } = params
	const pacer = speed > 1 ? new FramePacer(params.maxFrameRate) : null
	let offset = 0
	let frames = 0
	let dropped = 0

	for (const range of ranges) {
		const end = offset + (range.end - range.start) / speed
		let first = true

		for await (const decoded of params.decode(range)) {
			throwIfCancelled(signal)

			// The frame showing at the range's start begins there; frames at or past its end belong to what was cut. The
			// rate is judged on the unclamped times, so that first frame never crowds out the next; it is always kept, or
			// the previous range's picture would stay up.
			const unclamped = offset + (decoded.timestamp - range.start) / speed
			const time = Math.max(offset, unclamped)

			if (decoded.timestamp >= range.end - EPSILON || (pacer?.take(unclamped) === false && !first)) {
				decoded.close()
				dropped++

				continue
			}

			first = false

			const frame = await stage(decoded.take(), time)
			const duration = Math.max(EPSILON, Math.min(decoded.duration / speed, end - time))
			const sample = new VideoSample(frame, { timestamp: time, duration })

			try {
				await gate.advance(lane, time)
				throwIfCancelled(signal)
				await output.add(sample)
			} finally {
				sample.close()
				frame.close()
			}

			frames++
		}

		offset = end
	}

	gate.finish(lane)

	return { frames, dropped }
}
