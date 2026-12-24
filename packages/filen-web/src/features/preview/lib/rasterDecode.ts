import * as Comlink from "comlink"
import RasterDecodeWorker from "@/features/preview/workers/rasterDecode.worker.ts?worker"
import type { RasterDecodeWorkerApi } from "@/features/preview/workers/rasterDecode.worker"
import type { DisplayedRaster } from "@/features/preview/lib/rasterCodecs/display"
import {
	isRasterBudgetError,
	isTranslucentImageError,
	type DecodedRaster,
	type RasterFormat
} from "@/features/preview/lib/rasterCodecs/raster"
import { heifSize } from "@/features/preview/imageEdit/lib/heifMeta"
import { statelessWorker, type WorkerHandle } from "@/lib/workers/ownedWorker"
import type { IdleResource } from "@/lib/idleResource"

// A decoder's wasm memory grows to fit the largest image it has decoded and can never shrink, so each worker is torn
// down once it has sat idle; a later decode spins up a fresh one. Sign-out terminates both at once, busy or idle.
const RASTER_DECODE_IDLE_MS = 30_000

// Two decodes at once: a batch of uploads or a preview stepped through quickly keeps two cores busy,
// while each worker's heap stays bounded by the one image it decodes at a time.
const RASTER_DECODE_WORKERS = 2

type PooledWorker = IdleResource<WorkerHandle<RasterDecodeWorkerApi>>

// Each spun up on demand, not at module load: most sessions never open an image our code decodes, and a lone decode
// only ever wakes the first. A failed spin-up isn't cached, so the next attempt gets a fresh worker.
const decodeWorkers: readonly PooledWorker[] = Array.from({ length: RASTER_DECODE_WORKERS }, (_, i) =>
	statelessWorker<RasterDecodeWorkerApi>(() => new RasterDecodeWorker(), RASTER_DECODE_IDLE_MS, `raster-decode-${String(i + 1)}`)
)
// Workers with no decode posted, the first last so it is the one taken next: a lone decode keeps
// reusing the same worker and the other idles out.
const freeWorkers = decodeWorkers.toReversed()
const waiting: ((worker: PooledWorker) => void)[] = []

// One decode posted per worker. A worker decodes its jobs one by one anyway, and every job queued
// there holds its own copy of the file; waiting here instead lets a caller that went away (a preview
// stepped past) drop out before anything is copied or posted.
function takeWorker(): Promise<PooledWorker> {
	const free = freeWorkers.pop()

	if (free !== undefined) {
		return Promise.resolve(free)
	}

	return new Promise(resolve => {
		waiting.push(resolve)
	})
}

function giveBack(worker: PooledWorker): void {
	const next = waiting.shift()

	if (next !== undefined) {
		next(worker)

		return
	}

	freeWorkers.push(worker)
}

// What a decode leaves behind in its worker's wasm heap a pixel, which never shrinks: libheif 5.8 bytes (measured with
// libheif-js 1.23.5 in Node on 8-bit 4:2:0 grid HEICs of 5.5 and 7.9 MP: 5.80 and 5.78 B/px of linear memory), libjxl
// 61 (below). QOI and EPSI decode in JS and leave nothing.
const HEAP_BYTES_PER_PIXEL: Readonly<Record<RasterFormat, number>> = { heic: 6, jxl: 61, qoi: 0, epsi: 0 }

// A worker whose heap a decode grew past this is retired once that decode is done, so stepping through pictures does
// not keep the largest heap alive until the idle timeout: a 12 MP iPhone HEIC (about 70 MiB) keeps its worker warm, a
// 48 MP one (about 280 MiB) does not. A JPEG XL above about 2.2 MP (61 B/px) retires its worker every time, by
// design: RAM comes first, and the next one pays a fresh libjxl instantiation.
const RETIRE_HEAP_BYTES = 128 * 1024 * 1024

function heapOf(format: RasterFormat, width: number, height: number): number {
	return HEAP_BYTES_PER_PIXEL[format] * width * height
}

// A failure other than a budget refusal ends the worker, so the next decode gets a fresh one: a wasm decoder that ran
// out of memory aborts its module for good, and every later decode in that worker would fail too. A success whose
// `heap` (what it left in the worker's wasm heap) passed RETIRE_HEAP_BYTES ends it too.
async function onWorker<T>(
	take: () => Uint8Array,
	signal: AbortSignal | undefined,
	run: (remote: Comlink.Remote<RasterDecodeWorkerApi>, bytes: Uint8Array) => Promise<T>,
	heap: (result: T) => number
): Promise<T> {
	const worker = await takeWorker()
	// Ended once the call has settled, so the caller gets the decoder's own error rather than the worker's end.
	const retired: { handle: WorkerHandle<RasterDecodeWorkerApi> | null } = { handle: null }

	try {
		signal?.throwIfAborted()

		const bytes = take()

		return await worker.use(handle =>
			run(handle.remote, Comlink.transfer(bytes, [bytes.buffer])).then(
				result => {
					if (heap(result) > RETIRE_HEAP_BYTES) {
						retired.handle = handle
					}

					return result
				},
				(error: unknown) => {
					if (!isRasterBudgetError(error)) {
						retired.handle = handle
					}

					throw error
				}
			)
		)
	} finally {
		if (retired.handle !== null) {
			worker.invalidate(retired.handle)
		}

		giveBack(worker)
	}
}

// Convert-on-upload's HEIC → JPEG (with the original's Exif and ICC), decoded and encoded off the main thread in the
// workers above, so a multi-megapixel photo never blocks the tab. heicUpload.ts wires it as
// defaultHeicUploadConvertDeps.transform: the result is the File an upload STORES once the user's preference is on.
// null: the picture has transparency, which a JPEG cannot hold, so it is not converted. Any failure surfaces as a plain
// rejected Error.
//
// The caller's buffer is freshly read and never used again: it is transferred as is (and detached), sparing a second
// full copy of the file.
export async function transformHeicBytesOwned(bytes: Uint8Array): Promise<Blob | null> {
	// Read before the buffer is handed over (and detached).
	const size = heifSize(bytes)

	return await onWorker(
		() => bytes,
		undefined,
		async (remote, sent) => {
			try {
				return await remote.transform(sent)
			} catch (e) {
				// Settled here, not a failure of the decode: the worker is kept unless its heap grew too large.
				if (isTranslucentImageError(e)) {
					return null
				}

				throw e
			}
		},
		() => (size === null ? 0 : heapOf("heic", size.width, size.height))
	)
}

// The image editor's HEIC source: full-resolution RGBA (transferred back) and whether it has alpha. A private copy of
// `bytes` crosses: the preview's cache keeps its own.
export async function decodeHeicRgba(bytes: Uint8Array, signal?: AbortSignal): Promise<DecodedRaster> {
	return await decodeRasterRgba("heic", bytes, Number.POSITIVE_INFINITY, signal)
}

// What one pixel of each format costs the worker while it is shown: the decoder's frame plus every copy made of it.
// The viewers refuse a picture whose header names more pixels than the budget at this rate, before anything is decoded.
// HEIC: libheif's wasm heap grows by 5.8 bytes a pixel decoding (HEAP_BYTES_PER_PIXEL above: its 4:2:0 frame and the
// RGBA converted from it), then the RGBA copied out of it and the bitmap (as large as the picture when drawn whole).
// QOI: its RGBA, then the bitmap. JPEG XL: libjxl's wasm heap grows by 61 bytes a pixel decoding (measured with
// @jsquash/jxl 1.3.0 in Node on lossy 3 MP and 12 MP images: 60.9 and 61.2 B/px of linear memory), then the RGBA copied
// out of it and the bitmap.
export const RASTER_BYTES_PER_PIXEL: Readonly<Record<RasterFormat, number>> = {
	heic: 14,
	qoi: 8,
	jxl: 70,
	// Its grey RGBA, then the bitmap.
	epsi: 8
}

// The whole image as RGBA, decoded off the main thread from a private copy of `bytes`; `maxPixels` refuses a larger
// one before its frame is decoded.
export async function decodeRasterRgba(
	format: RasterFormat,
	bytes: Uint8Array,
	maxPixels: number,
	signal?: AbortSignal
): Promise<DecodedRaster> {
	return await onWorker(
		() => bytes.slice(),
		signal,
		(remote, copy) => remote.decodeRgba(format, copy, maxPixels),
		decoded => heapOf(format, decoded.width, decoded.height)
	)
}

// The image as a bitmap to draw, its long side at most `maxLongSide` (null: its own size) and of at most `maxPixels`
// pixels, decoded off the main thread from a private copy of `bytes`; a picture larger than `maxPixels` is refused
// before its frame is decoded. The caller closes the bitmap (or hands it to a canvas).
export async function displayRaster(
	format: RasterFormat,
	bytes: Uint8Array,
	options: { readonly maxPixels: number; readonly maxLongSide: number | null; readonly signal?: AbortSignal }
): Promise<DisplayedRaster> {
	const shown = await onWorker(
		() => bytes.slice(),
		options.signal,
		(remote, copy) => remote.display(format, copy, options.maxPixels, options.maxLongSide),
		shown => heapOf(format, shown.width, shown.height)
	)

	if (options.signal?.aborted === true) {
		shown.bitmap.close()
		options.signal.throwIfAborted()
	}

	return shown
}
