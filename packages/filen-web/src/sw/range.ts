import { BLOCK_BYTES } from "@filen/shared/videos"
import { type ByteRange, parseRange } from "@filen/shared/byteRange"

export { parseRange, type ByteRange }

// How much of an open-ended range a media preview gets per request. A media element reading `bytes=N-`
// asks again from where a short 206 stopped, so a seek or a closed preview cancels at most one piece of
// download and decrypt instead of the rest of the file (which Firefox also logs as a failed interception),
// and each piece is a fresh fetch event, which keeps Firefox from terminating the worker mid-playback.
export const PREVIEW_PIECE_BYTES = 4 * BLOCK_BYTES
// An audio element reads its piece at the track's bitrate, and past the first minute of it only the page's keepalives
// hold the worker (sw.ts, holdForStream). A 4 MiB piece lasts over 5 minutes below about 112 kbps, one SDK chunk only
// below about 28 kbps. Video reads far faster than that.
export const AUDIO_PREVIEW_PIECE_BYTES = BLOCK_BYTES
// An audio piece lasts at most this long at the track's bitrate, so the next one's fetch event is never far off. Bigger
// pieces keep the SDK's concurrent chunk downloads (a one-chunk piece is one round trip after another, which a
// high-bitrate track on a slow link outruns).
const AUDIO_PIECE_SECONDS = 120
// Audio types whose bitrate has a floor, so a bigger piece is safe without knowing it: FLAC never plays below a few
// hundred kbps; WAV and AIFF can hold 32-64 kbps telephone audio (µ-law, ADPCM), for which 2 MiB still lasts under 5
// minutes.
const AUDIO_TYPE_PIECE_BYTES: Readonly<Record<string, number>> = {
	"audio/flac": PREVIEW_PIECE_BYTES,
	"audio/x-flac": PREVIEW_PIECE_BYTES,
	"audio/wav": 2 * BLOCK_BYTES,
	"audio/x-wav": 2 * BLOCK_BYTES,
	"audio/wave": 2 * BLOCK_BYTES,
	"audio/vnd.wave": 2 * BLOCK_BYTES,
	"audio/aiff": 2 * BLOCK_BYTES,
	"audio/x-aiff": 2 * BLOCK_BYTES
}

// The piece size of a media preview of `contentType`, or the size its page declared, clamped to whole SDK chunks
// between one and PREVIEW_PIECE_BYTES.
export function previewPieceBytes(contentType: string, declared?: unknown): number {
	if (typeof declared === "number" && Number.isFinite(declared)) {
		return Math.min(PREVIEW_PIECE_BYTES, Math.max(BLOCK_BYTES, Math.floor(declared / BLOCK_BYTES) * BLOCK_BYTES))
	}

	const type = contentType.split(";")[0]?.trim().toLowerCase() ?? ""

	if (!type.startsWith("audio/")) {
		return PREVIEW_PIECE_BYTES
	}

	return AUDIO_TYPE_PIECE_BYTES[type] ?? AUDIO_PREVIEW_PIECE_BYTES
}

// The piece size an audio player declares for a track of `size` bytes: AUDIO_PIECE_SECONDS of it at its bitrate, known
// from its duration; without one, what its type gets.
export function audioPieceBytes(size: number, durationSec: number | null, contentType: string): number {
	if (durationSec !== null && durationSec > 0 && size > 0) {
		return previewPieceBytes("", (size / durationSec) * AUDIO_PIECE_SECONDS)
	}

	return previewPieceBytes(contentType)
}

// The inclusive last byte of the piece of `pieceBytes` (whole SDK chunks) starting at `start`. Pieces end on an SDK
// chunk boundary, so the next one starts on one and never downloads a chunk the previous piece already decrypted.
export function previewPieceEnd(start: number, end: number, pieceBytes: number = PREVIEW_PIECE_BYTES): number {
	return Math.min(end, Math.floor(start / BLOCK_BYTES) * BLOCK_BYTES + pieceBytes - 1)
}

// Closed ranges longer than this many pieces are pieced too.
const LARGE_CLOSED_RANGE_PIECES = 2
export const LARGE_CLOSED_RANGE_BYTES = LARGE_CLOSED_RANGE_PIECES * PREVIEW_PIECE_BYTES

// The inclusive last byte a media preview answers `range` with. Pieced: an open-ended range, a closed one
// that runs to the last byte (WebKit asks `bytes=N-(size-1)` and abandons the stream a few MB in, so every
// abandoned stream would otherwise download and decrypt on to the end), and any other large closed range.
// Small closed reads (a probe, an index) and suffix ranges (the file's tail) are answered exactly.
export function previewServedEnd(range: ByteRange, total: number, pieceBytes: number = PREVIEW_PIECE_BYTES): number {
	const pieced =
		!range.suffix &&
		(range.openEnded || range.end === total - 1 || range.end - range.start + 1 > LARGE_CLOSED_RANGE_PIECES * pieceBytes)

	return pieced ? previewPieceEnd(range.start, range.end, pieceBytes) : range.end
}
