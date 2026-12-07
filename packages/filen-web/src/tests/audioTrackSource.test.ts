import { afterEach, describe, expect, it, vi } from "vitest"
import type { AnyFile } from "@filen/sdk-rs"

const { releasePreviewStream, previewStreamUrl, previewStreamStatus, openDecodedAudioStream, audioMediaSource, streaming, alive, gone } =
	vi.hoisted(() => ({
		// Stream-gone listeners by id.
		gone: new Map<string, () => void>(),
		previewStreamStatus: vi.fn((_id: string) => Promise.resolve("present")),
		alive: { held: 0 },
		releasePreviewStream: vi.fn<(id: string) => void>(),
		previewStreamUrl: vi.fn((_file: unknown, _name: string, _type: string, id: string) => Promise.resolve(`/sw/download/${id}`)),
		openDecodedAudioStream: vi.fn(),
		audioMediaSource: vi.fn(),
		streaming: { value: true }
	}))

vi.mock("@/features/preview/lib/previewStream", () => ({
	isMediaStreamAvailable: () => streaming.value,
	previewStreamUrl,
	previewStreamStatus,
	isOfflineStreamUrl: (url: string) => url.startsWith("/__offline/"),
	previewStreamIdOf: (url: string) => url.slice(url.lastIndexOf("/") + 1),
	onPreviewStreamGone: (id: string, listener: () => void) => {
		gone.set(id, listener)

		return () => {
			gone.delete(id)
		}
	},
	releasePreviewStream,
	holdPreviewStreamAlive: () => {
		alive.held++

		return () => {
			alive.held--
		}
	}
}))
vi.mock("@/lib/media/playback/audioStream", () => ({ openDecodedAudioStream, audioMediaSource }))

import { resolveTrackSource } from "@/features/audio/lib/bytes"
import type { QueueTrack } from "@/features/audio/store/audioQueue"
import { audioDemotions } from "@/lib/media/audioRoute.logic"
import { AUDIO_UNSUPPORTED_ERROR } from "@/lib/media/remuxTypes"
import { asErrorDTO } from "@/lib/sdk/errors"
import { MEDIA_FORMAT_UNSUPPORTED } from "@/lib/media/mediaFailure"

function track(name: string, contentType: string | null = "audio/mpeg"): QueueTrack {
	return { uuid: name, name, mime: contentType ?? "", contentType, file: { size: 1024n } as unknown as AnyFile }
}

function decoded(url: string) {
	return {
		url,
		info: { size: 44, contentType: "audio/wav", codec: "ac3", duration: 1, sampleRate: 48_000, channels: 2 },
		release: vi.fn()
	}
}

afterEach(() => {
	alive.held = 0
	vi.clearAllMocks()
	audioDemotions.clear()
	streaming.value = true
})

describe("resolveTrackSource", () => {
	it("falls back from a stored copy only once the route no longer serves it", async () => {
		const local = (_file: unknown, _name: string, _type: string, id: string) => Promise.resolve(`/__offline/a#${id}`)

		previewStreamUrl.mockImplementationOnce(local).mockImplementationOnce(local)

		const served = await resolveTrackSource(track("a.mp3"), new AbortController().signal)

		// Still served: the failure is classified as before (a 404 of the first block is the stream's).
		vi.stubGlobal(
			"fetch",
			vi.fn(() => Promise.resolve(new Response(new Uint8Array(1024), { status: 206 })))
		)
		expect(await served.classify(4)).toBe("format")
		expect(served.fallback?.()).toBe(false)

		const unserved = await resolveTrackSource(track("a.mp3"), new AbortController().signal)
		const id = (previewStreamUrl.mock.calls[1] as unknown[])[3]

		previewStreamStatus.mockResolvedValueOnce("missing")
		expect(await unserved.classify(4)).toBe("other")
		expect(previewStreamStatus).toHaveBeenLastCalledWith(id)
		expect(unserved.fallback?.()).toBe(true)

		// A stream from the service worker has none.
		expect((await resolveTrackSource(track("b.mp3"), new AbortController().signal)).fallback).toBeUndefined()
		vi.unstubAllGlobals()
	})

	it("streams a file the browser plays as it is, and demotes it to its decoded stream on a format failure", async () => {
		const source = await resolveTrackSource(track("a.mp3"), new AbortController().signal)

		expect(source.media).toEqual({ kind: "url", url: expect.stringMatching(/^\/sw\/download\//) as unknown })
		expect(openDecodedAudioStream).not.toHaveBeenCalled()

		// The service worker is kept awake for as long as the stream is held.
		expect(alive.held).toBe(1)

		source.demote?.()
		source.release()
		expect(releasePreviewStream).toHaveBeenCalledOnce()
		expect(alive.held).toBe(0)

		openDecodedAudioStream.mockResolvedValue(decoded("/sw/download/wav"))

		const again = await resolveTrackSource(track("a.mp3"), new AbortController().signal)

		expect(again.media).toEqual({ kind: "url", url: "/sw/download/wav" })
		expect(again.demote).toBeUndefined()
		expect(await again.classify(4)).toBe("other")
	})

	it("decodes what no browser plays as it is, and a file without a type to serve it as", async () => {
		const stream = decoded("/sw/download/wav")

		openDecodedAudioStream.mockResolvedValue(stream)

		for (const name of ["film.mka", "dialog.ac3", "score.dts"]) {
			expect((await resolveTrackSource(track(name), new AbortController().signal)).media.kind).toBe("url")
		}

		await resolveTrackSource(track("untyped.mp3", null), new AbortController().signal)

		expect(openDecodedAudioStream).toHaveBeenCalledTimes(4)
		expect(previewStreamUrl).not.toHaveBeenCalled()

		const source = await resolveTrackSource(track("x.mka"), new AbortController().signal)

		source.release()
		expect(stream.release).toHaveBeenCalledOnce()
		// Four still held, the released one let go.
		expect(alive.held).toBe(4)
	})

	it("fails with the format when nothing in the file decodes", async () => {
		openDecodedAudioStream.mockRejectedValue(Object.assign(new Error("no decoder"), { name: AUDIO_UNSUPPORTED_ERROR }))

		const error = await resolveTrackSource(track("x.mka"), new AbortController().signal).then(
			() => null,
			(rejection: unknown) => asErrorDTO(rejection)
		)

		expect(error?.kind).toBe(MEDIA_FORMAT_UNSUPPORTED)
	})

	it("plays through MediaSource where the service worker cannot take the stream, or there is none", async () => {
		const media = { attach: vi.fn(() => Promise.resolve()), dispose: vi.fn() }

		audioMediaSource.mockReturnValue(media)
		openDecodedAudioStream.mockRejectedValue(new Error("the service worker cannot serve this preview"))

		const fallback = await resolveTrackSource(track("x.mka"), new AbortController().signal)

		expect(fallback.media.kind).toBe("session")

		streaming.value = false

		const source = await resolveTrackSource(track("a.mp3"), new AbortController().signal)

		expect(source.media.kind).toBe("session")
		expect(previewStreamUrl).not.toHaveBeenCalled()

		source.release()
		expect(media.dispose).toHaveBeenCalledOnce()
	})

	it("plays a synthesized song through its decoded stream alone, with the synthesizer named, never MediaSource", async () => {
		openDecodedAudioStream.mockResolvedValue(decoded("/sw/download/wav"))

		await resolveTrackSource(track("song.mid", "audio/midi"), new AbortController().signal)
		expect(openDecodedAudioStream).toHaveBeenLastCalledWith(expect.objectContaining({ synth: "midi" }))
		await resolveTrackSource(track("tune.xm", null), new AbortController().signal)
		expect(openDecodedAudioStream).toHaveBeenLastCalledWith(expect.objectContaining({ synth: "module" }))

		openDecodedAudioStream.mockRejectedValue(new Error("the service worker cannot serve this preview"))
		await expect(resolveTrackSource(track("tune.it", null), new AbortController().signal)).rejects.toThrow()

		streaming.value = false
		await expect(resolveTrackSource(track("tune.s3m", null), new AbortController().signal)).rejects.toThrow()
		expect(audioMediaSource).not.toHaveBeenCalled()
	})

	it("hands back a stream that resolved after its load was abandoned", async () => {
		const abort = new AbortController()
		const stream = decoded("/sw/download/wav")

		openDecodedAudioStream.mockImplementation(() => {
			abort.abort()

			return Promise.resolve(stream)
		})

		await expect(resolveTrackSource(track("x.mka"), abort.signal)).rejects.toThrow()
		expect(stream.release).toHaveBeenCalledOnce()

		const second = new AbortController()

		previewStreamUrl.mockImplementationOnce((_file, _name, _type, id) => {
			second.abort()

			return Promise.resolve(`/sw/download/${id}`)
		})

		await expect(resolveTrackSource(track("a.mp3"), second.signal)).rejects.toThrow()
		expect(releasePreviewStream).toHaveBeenCalledOnce()
	})
})

describe("a service worker stream that went away", () => {
	it("classifies a failure of a stream the worker reported gone as the stream's, even once its first block is served again", async () => {
		const source = await resolveTrackSource(track("a.mp3"), new AbortController().signal)
		const id = (previewStreamUrl.mock.calls[0] as unknown[])[3] as string

		vi.stubGlobal(
			"fetch",
			vi.fn(() => Promise.resolve(new Response(new Uint8Array(1024), { status: 206 })))
		)
		expect(await source.classify(4)).toBe("format")

		gone.get(id)?.()
		expect(await source.classify(4)).toBe("other")
		expect(await source.classify(2)).toBe("other")
		expect(source.lost?.()).toBe(true)
		// A decode failure is the file's, whatever happened to the stream.
		expect(await source.classify(3)).toBe("format")

		source.release()
		expect(gone.has(id)).toBe(false)
		vi.unstubAllGlobals()
	})
})

describe("a service worker stream's loss", () => {
	it("counts a registration the worker no longer holds as the stream's loss, and one it serves as the file's failure", async () => {
		const source = await resolveTrackSource(track("a.mp3"), new AbortController().signal)

		previewStreamStatus.mockResolvedValueOnce("present")
		expect(await source.classify(2)).toBe("other")
		expect(source.lost?.()).toBe(false)

		previewStreamStatus.mockResolvedValueOnce("missing")
		expect(await source.classify(2)).toBe("other")
		expect(source.lost?.()).toBe(true)
		source.release()
	})

	it("declares a piece of about two minutes at the track's bitrate", async () => {
		await resolveTrackSource(track("a.mp3"), new AbortController().signal)

		// No duration known yet, a lossy file: one chunk.
		expect((previewStreamUrl.mock.calls[0] as unknown[])[4]).toEqual({ pieceBytes: 1_048_576 })

		await resolveTrackSource(track("b.flac", "audio/flac"), new AbortController().signal)

		// FLAC: the largest piece.
		expect((previewStreamUrl.mock.calls[1] as unknown[])[4]).toEqual({ pieceBytes: 4 * 1_048_576 })

		await resolveTrackSource(track("c.wav", "audio/wav"), new AbortController().signal)

		// WAV can be telephone audio: two chunks.
		expect((previewStreamUrl.mock.calls[2] as unknown[])[4]).toEqual({ pieceBytes: 2 * 1_048_576 })
	})

	it("counts nothing as loss once the worker serves the registration again (a restart it healed)", async () => {
		const source = await resolveTrackSource(track("a.mp3"), new AbortController().signal)

		// Lost once: the restarted worker held nothing.
		previewStreamStatus.mockResolvedValueOnce("missing")
		await source.classify(2)
		expect(source.lost?.()).toBe(true)

		// The page registered it again; a later failure is the file's own.
		previewStreamStatus.mockResolvedValueOnce("present")
		await source.classify(2)
		expect(source.lost?.()).toBe(false)
		source.release()
	})
})
