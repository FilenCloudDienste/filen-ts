import { CanvasSource, getFirstEncodableVideoCodec, Mp4OutputFormat, Output, Quality, type VideoCodec } from "mediabunny"
import type { VideoHost } from "@filen/office/dom/presentation"
import { appendOnlyTarget } from "@/features/preview/videoEdit/worker/sink"

// A presentation jobs worker's video encoder: the frames of one OffscreenCanvas encoded with WebCodecs into a
// fragmented MP4 (moov first, then moof/mdat pairs), written append-only into the job's output. H.264 where the
// browser encodes it (what every player plays), else the first codec an MP4 holds that it does encode.

const PREFERRED: readonly VideoCodec[] = ["avc", "hevc", "vp9", "av1"]
const QUALITY = new Quality("high")

export const slideVideoHost: VideoHost = {
	async open({ canvas, width, height, frameRate, sink }) {
		if (typeof OffscreenCanvas === "undefined" || !(canvas instanceof OffscreenCanvas)) return undefined

		const format = new Mp4OutputFormat({ fastStart: "fragmented", minimumFragmentDuration: 2 })
		const held = new Set(format.getSupportedVideoCodecs())
		const codec = await getFirstEncodableVideoCodec(
			PREFERRED.filter(name => held.has(name)),
			{ width, height, quality: QUALITY }
		)

		if (codec === null) return undefined

		const source = new CanvasSource(canvas, { codec, quality: QUALITY, latencyMode: "quality" })
		const output = new Output({ format, target: appendOnlyTarget(sink).target })

		output.addVideoTrack(source, { frameRate })
		await output.start()

		return {
			contentType: "video/mp4",
			extension: "mp4",
			writer: {
				add: (timestamp, duration, key) => source.add(timestamp, duration, { keyFrame: key }),
				finish: () => output.finalize(),
				cancel: () => output.cancel()
			}
		}
	}
}
