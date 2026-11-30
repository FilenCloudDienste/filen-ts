import { BLOCK_BYTES } from "@filen/shared/videos"
import { type ByteRange, parseRange } from "@filen/shared/byteRange"

export { parseRange, type ByteRange }

// How much of an open-ended range a media preview gets per request. A media element reading `bytes=N-`
// asks again from where a short 206 stopped, so a seek or a closed preview cancels at most one piece of
// download and decrypt instead of the rest of the file (which Firefox also logs as a failed interception),
// and each piece is a fresh fetch event, which keeps Firefox from terminating the worker mid-playback.
export const PREVIEW_PIECE_BYTES = 4 * BLOCK_BYTES

// The inclusive last byte of the piece starting at `start`. Pieces end on an SDK chunk boundary, so the
// next one starts on one and never downloads a chunk the previous piece already decrypted.
export function previewPieceEnd(start: number, end: number): number {
	return Math.min(end, Math.floor(start / BLOCK_BYTES) * BLOCK_BYTES + PREVIEW_PIECE_BYTES - 1)
}

// Closed ranges longer than this are pieced too.
export const LARGE_CLOSED_RANGE_BYTES = 2 * PREVIEW_PIECE_BYTES

// The inclusive last byte a media preview answers `range` with. Pieced: an open-ended range, a closed one
// that runs to the last byte (WebKit asks `bytes=N-(size-1)` and abandons the stream a few MB in, so every
// abandoned stream would otherwise download and decrypt on to the end), and any other large closed range.
// Small closed reads (a probe, an index) and suffix ranges (the file's tail) are answered exactly.
export function previewServedEnd(range: ByteRange, total: number): number {
	const pieced = !range.suffix && (range.openEnded || range.end === total - 1 || range.end - range.start + 1 > LARGE_CLOSED_RANGE_BYTES)

	return pieced ? previewPieceEnd(range.start, range.end) : range.end
}
