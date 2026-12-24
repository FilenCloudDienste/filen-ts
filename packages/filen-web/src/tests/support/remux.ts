import { exposeRangePort } from "@/lib/media/rangePort"
import type { RemuxEvent } from "@/lib/media/remuxTypes"
import { RemuxEngine } from "@/workers/remux/engine"

// The track of `kind` a start at `time` is remuxed to, every fragment of it (audio: the first track, copied).
export async function remux(
	bytes: Uint8Array,
	time: number,
	kind: "video" | "audio" = "video"
): Promise<{ keyTime: number; bytes: Uint8Array }> {
	const { port1, port2 } = new MessageChannel()
	const params = {
		port: port2,
		size: bytes.length,
		transcodeTargets: ["aac" as const],
		maxFragmentBytes: { video: 8_000_000, audio: 8_000_000 }
	}
	const segments: Uint8Array[] = []
	const ended = Promise.withResolvers<undefined>()

	exposeRangePort(port1, (start, end) => Promise.resolve(new Uint8Array(bytes.subarray(start, end))), new AbortController())

	const engine = new RemuxEngine(params, (event: RemuxEvent) => {
		if (event.type === "segment" && event.kind === kind) {
			segments.push(event.bytes)
		} else if (event.type === "ended" && event.kind === kind) {
			ended.resolve(undefined)
		} else if (event.type === "error") {
			ended.reject(new Error(event.message))
		}
	})

	try {
		await engine.open(params)

		const { video } = await engine.seek({
			generation: 1,
			time,
			horizon: Number.POSITIVE_INFINITY,
			video: true,
			audio: kind === "audio" ? { trackId: 1, mode: "copy", copyCodec: null } : null
		})

		await ended.promise

		return { keyTime: video?.keyTime ?? Number.NaN, bytes: Buffer.concat(segments) }
	} finally {
		await engine.close()
		port1.close()
	}
}
