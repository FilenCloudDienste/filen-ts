import initLibheifBundle from "libheif-js/libheif-wasm/libheif-bundle.mjs"
import { log } from "@/lib/log"
import { heifExif, heifIcc } from "@/features/preview/imageEdit/lib/heifMeta"
import { buildJpeg } from "@/features/preview/imageEdit/lib/jpegMeta"
import {
	anyTranslucent,
	isRasterBudgetError,
	isTranslucentImageError,
	RasterBudgetError,
	TranslucentImageError
} from "@/features/preview/lib/rasterCodecs/raster"

// Pure decode (HEIC/HEIF bytes -> RGBA) + encode (RGBA -> JPEG Blob) logic, dependency-injected so
// runHeicTransform below runs in node against a fake decoder (see heicCodec.test.ts) with no WASM and
// no OffscreenCanvas involved. rasterDecode.worker.ts is the only real caller: browsers can't decode HEIC/HEIF
// natively (preview.logic.ts's needsImageTransform), and libheif's decode is a synchronous embind call
// — running it in place would freeze the tab for as long as a multi-megapixel photo takes to decode.
// Nothing on the page imports this file directly; rasterDecode.ts is its entry point and owns getting
// bytes to that worker and a result back.

// Matches the old web app's HEIC->JPEG quality. That app reaches JPEG output via a WebP-first path
// (browser-native encode) with JPEG only as its Safari fallback; this app always emits JPEG, so 0.85 is
// the one value worth carrying over.
const JPEG_QUALITY = 0.85

// `data`'s generic is pinned to ArrayBuffer (not the wider, default ArrayBufferLike) — decodeHeic below
// only ever allocates it fresh via `new Uint8ClampedArray(length)`, never backed by a
// SharedArrayBuffer, and `new ImageData(...)` in encodeJpegReal requires exactly this narrower shape.
export interface DecodedHeicImage {
	width: number
	height: number
	data: Uint8ClampedArray<ArrayBuffer>
}

interface HeicImage {
	get_width: () => number
	get_height: () => number
	// Absent from some libheif builds; then the image is taken as opaque.
	has_alpha_channel?: () => boolean
	display: (target: DecodedHeicImage, callback: (result: unknown) => void) => void
	free: () => void
}

interface HeicDecoderInstance {
	decode: (bytes: Uint8Array) => HeicImage[]
	decoder: unknown
}

// Narrowed to exactly what decodeHeic/initLibheifDecoder use below — the library's actual embind-
// exported surface is much wider, and (being embind, not a plain object literal) keeps its real names
// through minification regardless of how narrow this declares it.
export interface HeicDecoderModule {
	HeifDecoder: new () => HeicDecoderInstance
	heif_context_free: (context: unknown) => void
	// Not every libheif build exposes this. Where it's present, this ESM bundle has already resolved it
	// by the time the factory call returns, in practice — so awaiting it is a defensive no-op here, not
	// a real dependency.
	ready?: Promise<void>
}

export interface HeicTransformDeps {
	// Production resolves the real WASM module (initLibheifDecoder below); tests supply a fake so
	// getSharedDecoder/runHeicTransform's memoization + error-mapping run with no WASM involved — actual
	// decode correctness is only provable in a real browser (see the HEIC leg of the preview e2e suite).
	getDecoder: () => Promise<HeicDecoderModule>
	// Production encodes via OffscreenCanvas (encodeJpegReal below); tests supply a fake.
	encodeJpeg: (pixels: DecodedHeicImage, quality: number) => Promise<Blob>
}

let sharedDecoderPromise: Promise<HeicDecoderModule> | null = null

// One decoder init shared across concurrent/sequential calls — arrow-paging across several HEIC
// siblings in one preview session reuses the same in-flight/resolved module rather than re-fetching the
// WASM bundle per file. A rejected init is evicted, not cached, so the next call gets a real retry
// instead of staying broken for the rest of the worker's lifetime.
async function getSharedDecoder(getDecoder: HeicTransformDeps["getDecoder"]): Promise<HeicDecoderModule> {
	sharedDecoderPromise ??= getDecoder()

	try {
		return await sharedDecoderPromise
	} catch (e) {
		sharedDecoderPromise = null

		throw e
	}
}

// Orientation is already applied: libheif bakes the container's own EXIF/orientation transform into the
// decoded pixels, so nothing downstream ever re-rotates. Only the first top-level image is read — a
// burst/Live Photo container decodes multiple, but this is a single still preview, not a burst viewer.
// `maxPixels` refuses a larger image once its size is known, before its pixels are decoded or any frame allocated:
// decode() only parses the container, the frame is decoded by display().
async function decodeHeic(bytes: Uint8Array, lib: HeicDecoderModule, maxPixels: number): Promise<DecodedHeicImage & { hasAlpha: boolean }> {
	const decoder = new lib.HeifDecoder()
	// decode() can allocate its heif_context before it throws, so both the call and the empty-result
	// check right after need to stay inside this try — otherwise an undecodable file's context never
	// reaches the free() below.
	let images: HeicImage[] = []

	try {
		images = decoder.decode(bytes)

		const image = images[0]

		if (image === undefined) {
			throw new Error("no image in HEIC/HEIF container")
		}

		const width = image.get_width()
		const height = image.get_height()

		if (width <= 0 || height <= 0) {
			throw new Error("invalid HEIC/HEIF image dimensions")
		}

		if (width * height > maxPixels) {
			throw new RasterBudgetError(`${String(width)}×${String(height)} is above the pixel budget`)
		}

		const target = { width, height, data: new Uint8ClampedArray(width * height * 4) }
		const hasAlpha = image.has_alpha_channel?.() === true

		await new Promise<void>((resolve, reject) => {
			image.display(target, result => {
				if (result === null || result === undefined) {
					reject(new Error("HEIC/HEIF decode failed"))

					return
				}

				resolve()
			})
		})

		return { ...target, hasAlpha }
	} finally {
		for (const image of images) {
			image.free()
		}

		// A decoder's heif_context only frees itself on that SAME decoder's next decode() call — every
		// call here gets a fresh decoder, so that auto-free never happens on its own, and skipping this
		// explicit free just grows the WASM heap call after call.
		if (decoder.decoder) {
			lib.heif_context_free(decoder.decoder)
		}
	}
}

// The wasm is instantiated here, on the first decode, not at import: this worker only exists to decode,
// so the module itself evaluating at spin-up costs nothing a decode would not.
async function initLibheifDecoder(): Promise<HeicDecoderModule> {
	// Return shape isn't typed anywhere upstream (see the ambient shim) — cast against our own
	// hand-written interface, scoped to exactly the surface decodeHeic uses; not a null-strip.
	const lib = initLibheifBundle() as HeicDecoderModule

	if (lib.ready) {
		await lib.ready
	}

	return lib
}

// Runs worker-side — this module's only real caller is rasterDecode.worker.ts — where OffscreenCanvas is fully
// spec'd to work with no main-thread handoff, and is available in every browser this app targets
// (Chromium, Firefox, Safari 16.4+). Encoding here rather than on the main thread means the only thing
// crossing back over Comlink is the final JPEG Blob, not the much larger raw RGBA buffer
// (width*height*4 bytes — easily 10x+ a compressed JPEG for a real photo).
async function encodeJpegReal(pixels: DecodedHeicImage, quality: number): Promise<Blob> {
	const canvas = new OffscreenCanvas(pixels.width, pixels.height)
	const ctx = canvas.getContext("2d")

	if (ctx === null) {
		throw new Error("could not create an OffscreenCanvas 2D context")
	}

	ctx.putImageData(new ImageData(pixels.data, pixels.width, pixels.height), 0, 0)

	return await canvas.convertToBlob({ type: "image/jpeg", quality })
}

// rasterDecode.worker.ts's only wiring: the real decoder + real encoder, handed to runHeicTransform below.
export const productionDeps: HeicTransformDeps = {
	getDecoder: initLibheifDecoder,
	encodeJpeg: encodeJpegReal
}

// The decoded frame encoded, with the frame's size. The frame is referenced from this call alone, so it can be
// collected once the encoder has its copy rather than live on through the metadata step after it.
async function decodeToJpeg(
	bytes: Uint8Array,
	lib: HeicDecoderModule,
	encodeJpeg: HeicTransformDeps["encodeJpeg"]
): Promise<{ jpeg: Blob; width: number; height: number }> {
	const decoded = await decodeHeic(bytes, lib, Number.POSITIVE_INFINITY)

	// Only an image that names an alpha channel has its pixels read, and one that is opaque throughout still converts.
	if (decoded.hasAlpha && anyTranslucent(decoded.data)) {
		throw new TranslucentImageError("a JPEG holds no transparency")
	}

	return { jpeg: await encodeJpeg(decoded, JPEG_QUALITY), width: decoded.width, height: decoded.height }
}

// DI'd core: rasterDecode.worker.ts wires productionDeps for the real path; tests inject fakes so the
// memoization + error-mapping below run with no WASM/OffscreenCanvas involved. This is also the
// boundary every failure mode gets normalized at, before a thrown value has any chance to cross the
// worker's postMessage hop back to its caller (see rasterDecode.worker.test.ts for why that ordering matters).
// Convert-on-upload's encode (heicUpload.ts's defaultHeicUploadConvertDeps): JPEG_QUALITY and the always-JPEG
// rule decide the bytes an upload STORES on the user's drive. The preview never comes here; it draws the
// decoded frame as a bitmap (the pool's display path).
//
// A canvas encode carries no metadata, so the original's Exif (date taken, GPS, camera) and ICC profile are
// written back into the JPEG: Exif with Orientation 1 (libheif has already turned the pixels), its IFD1
// thumbnail dropped and PixelX/YDimension set to the frame's size; the ICC because libheif hands back the
// samples in the file's own colour space (Display P3 on an iPhone), which no profile would read as sRGB. A
// file with neither gets the encoder's JPEG as it is.
//
// An image with visible transparency is not converted, as the JPEG would show it on black: it rejects with a
// TranslucentImageError, which crosses the worker boundary as itself.
export async function runHeicTransform(bytes: Uint8Array, deps: HeicTransformDeps): Promise<Blob> {
	try {
		const lib = await getSharedDecoder(deps.getDecoder)
		const meta = metadataOf(bytes)
		const converted = await decodeToJpeg(bytes, lib, deps.encodeJpeg)

		return meta === null ? converted.jpeg : await withMetadata(converted, meta)
	} catch (e) {
		if (isTranslucentImageError(e)) {
			throw e
		}

		// Never a throw-through: a WASM abort/trap can reject with a bare string or some other non-Error
		// shape. Logged here — the only place the raw detail is available — before normalizing to a real
		// Error; the caller (imageViewer.tsx) maps any rejection to the same one labeled error state
		// regardless of content.
		log.error("heic-decode", e)

		throw new Error("heic transform failed", { cause: e })
	}
}

interface HeicMetadata {
	exif: Uint8Array | null
	icc: Uint8Array | null
}

// The container's Exif and ICC; null when it has neither, or they cannot be read (the JPEG then goes without them).
function metadataOf(bytes: Uint8Array): HeicMetadata | null {
	try {
		const exif = heifExif(bytes)
		const icc = heifIcc(bytes)

		return exif === null && icc === null ? null : { exif, icc }
	} catch (e) {
		log.warn("heic-metadata", e)

		return null
	}
}

// The converted JPEG with the metadata written in. A failure here costs the metadata, never the conversion: the plain
// JPEG goes up rather than the original HEIC.
async function withMetadata(converted: { jpeg: Blob; width: number; height: number }, meta: HeicMetadata): Promise<Blob> {
	try {
		const file = buildJpeg(new Uint8Array(await converted.jpeg.arrayBuffer()), {
			...meta,
			width: converted.width,
			height: converted.height
		})

		return new Blob([file], { type: "image/jpeg" })
	} catch (e) {
		log.warn("heic-metadata", e)

		return converted.jpeg
	}
}

// The editor's source: the full-resolution RGBA (orientation applied, as above) and whether the image carries an
// alpha channel, which decides the copy's format. Never the preview's JPEG, which is lossy and drops alpha.
// `maxPixels` refuses a larger image before its frame is decoded, with a RasterBudgetError that crosses the worker
// boundary as itself (the pool keeps a worker that only refused).
export async function runHeicDecodeRgba(
	bytes: Uint8Array,
	deps: Pick<HeicTransformDeps, "getDecoder">,
	maxPixels = Number.POSITIVE_INFINITY
): Promise<DecodedHeicImage & { hasAlpha: boolean }> {
	try {
		return await decodeHeic(bytes, await getSharedDecoder(deps.getDecoder), maxPixels)
	} catch (e) {
		if (isRasterBudgetError(e)) {
			throw e
		}

		log.error("heic-decode", e)

		throw new Error("heic decode failed", { cause: e })
	}
}
