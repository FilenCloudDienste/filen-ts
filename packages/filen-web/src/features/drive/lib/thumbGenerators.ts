import { runTimeout, driveItemName, Semaphore, SNIFF_VERDICTS, type DeferFn, type FileVerdict, type Result } from "@filen/shared"
import * as Comlink from "comlink"
import { onlineManager } from "@tanstack/react-query"
import type { AnyFile, File as SdkFile } from "@filen/sdk-rs"
import { sdkApi } from "@/lib/sdk/client"
import { thumbnailSdk } from "@/lib/sdk/thumbnailSdk"
import { runOp } from "@/lib/actions/outcome"
import { log } from "@/lib/log"
import { narrowToAnyFile } from "@/features/drive/lib/download"
import {
	registerThumbGenerator,
	seedThumbnail,
	withGenerationSlot,
	type ThumbGenerationResult,
	type ThumbGenerator,
	type ThumbGeneratorCategory,
	type ThumbSeedResult
} from "@/features/drive/lib/thumbnails"
import {
	THUMB_MAX_DIM,
	THUMB_SDK_MAX_HEIGHT,
	THUMB_SDK_LOSSY_QUALITY,
	THUMB_WARM_SIZE_GATE,
	THUMB_RASTER_READ_MAX,
	THUMB_SVG_SIZE_GATE,
	pdfThumbReadBudget,
	thumbnailCategory
} from "@/features/drive/lib/thumbnails.logic"
import {
	driveVideoElementType,
	driveVideoThumbSeeks,
	fitWithin,
	encodeCanvasThumb,
	isFormatMediaError
} from "@/features/drive/lib/thumbGenerators.logic"
import { prepareSvgThumb } from "@filen/shared/svgThumb"
import {
	previewStreamIdOf,
	previewStreamStatus,
	previewStreamUrl,
	releasePreviewStream,
	waitForMediaStream
} from "@/features/preview/lib/previewStream"
import type { PreviewStreamStatus } from "@/lib/sw/protocol"
import { onAbort } from "@/lib/abort"
import { SAMPLE_HEIGHT, SAMPLE_WIDTH, isDark, meanLuma } from "@/lib/media/framePick.logic"
import { allowedMediaContentType } from "@/features/preview/lib/mediaType"
import { asDirectoryOrFile, driveItemMime, narrowItem, type BaseFileItem, type DriveItem } from "@/features/drive/lib/item"
import type { SdkThumbnailResult } from "@/workers/sdkRuntime"
import { getDocument, GlobalWorkerOptions, PDFDataRangeTransport, PDFWorker } from "pdfjs-dist"
import { openPdf, PdfReadError, type PdfDocument, type PdfJs, type PdfSource } from "@filen/office/dom/pdf"
import { BLOCK_BYTES, ReadBudgetError, TS_SNIFF_BYTES, transportStreamOfHead, type ProbeTier, type VideoProbe } from "@filen/shared/videos"
import { PDF_WORKER_SRC, pdfViewerSetup } from "@/features/preview/lib/pdfViewerSetup"
import { openOriginRangeSource, type OriginRangeSource } from "@/features/preview/lib/origin/rangeSource"
import { MAX_RUN_BLOCKS } from "@/lib/media/blockCache"
import { idleResource, type IdleResource } from "@/lib/idleResource"
import { recoverIfNewerBuild } from "@/lib/appUpdate"
import { getPreviewBytes } from "@/features/preview/lib/previewCache"
import type { MediaFailureKind } from "@/lib/media/mediaFailure"
import { previewCacheScope } from "@/features/preview/lib/accessMode"
import type { PreviewAccess } from "@/features/preview/lib/previewStream"
import { PROBE_RANK } from "@/features/videos/lib/probeService.logic"
import { frameEligible } from "@/features/videos/lib/frames.logic"
import { isStoredFile } from "@/features/offline/lib/offlineStore"
import { ProbeService } from "@/features/videos/lib/probeService"
import { FrameGenerator } from "@/features/videos/lib/frames"
import { decodesFrames } from "@/features/videos/lib/frameDecoder"
import { frameHints, probeRecords } from "@/features/videos/lib/records"
import type { RecordStore } from "@/features/videos/lib/recordStore.logic"
import type { ProbeRecord } from "@/features/videos/lib/probeService.logic"
import type { FrameHint } from "@/features/videos/lib/frames.logic"
import type { ByteOrigin, OriginAccess } from "@/lib/sdk/byteOrigin"
import FrameWorker from "@/features/videos/workers/frame.worker.ts?worker"
import type { FrameCaptureParams, FrameCaptureResult, FrameWorkerApi } from "@/features/videos/workers/frame.worker"
import { rangeReads } from "@/lib/media/rangeReads"
import { recordContentVerdict, recordProbeVerdict } from "@/features/drive/lib/contentVerdicts"
import { runContentSniff } from "@/features/preview/lib/contentSniff"
import { thumbnailRaster } from "@/features/drive/lib/thumbRaster"
import { gunzipSvg } from "@/features/preview/lib/svgz"
import { itemTypeExtension, needsContentSniff } from "@/features/drive/lib/preview.logic"
import { sniffJxlUpright } from "@/features/preview/lib/imageSniff/jxl"
import { sniffPsd } from "@/features/preview/lib/imageSniff/psd"
import { epsPreview } from "@/features/preview/lib/epsPreview"
import { headedRange } from "@/features/preview/lib/origin/headedRange"
import { PDF_HEADER_HEAD_BYTES, hasPdfHeader } from "@/features/preview/lib/contentSniff.logic"
import { displayRaster } from "@/features/preview/lib/rasterDecode"
import { isRasterBudgetError } from "@/features/preview/lib/rasterCodecs/raster"
import { supportsNativeImage } from "@/lib/nativeImageSupport"
import { thumbnail } from "@/lib/pixelBudget"

// Past this share of its bytes, a download whose thumbnail nobody wants any more finishes anyway: the
// rest costs less than starting over the next time the cell scrolls into view.
const DOWNLOAD_COMMIT_FRACTION = 0.5

// Every read a generator makes of a file, through the client that may read it: the session's for the drive
// (DRIVE_THUMB_READERS), the public-link client's for a public directory link's files. One set of generators runs
// over either (thumbGeneratorsWith); a cancel goes by token, which both clients' reads register under.
export interface ThumbByteReaders {
	// The client the origin reads (a content sniff, a pdf's range source, a video's stream) go through. Also whether
	// what a read says about a file is kept past the tab: never for a public link's.
	readonly access: OriginAccess
	// The preview cache scope (previewCacheScope) whose bytes a generation reuses instead of reading; null for none.
	readonly heldScope: string | null
	readonly downloadFileBytes: (file: AnyFile, token: string) => Promise<Uint8Array>
	readonly readFileBytesRange: (file: AnyFile, start: number, end: number, token: string) => Promise<Uint8Array>
	readonly readVideoProbe: (file: AnyFile, uuid: string, tier: ProbeTier, token: string) => Promise<VideoProbe | null>
	readonly openRangePort: (port: MessagePort, file: AnyFile, token: string) => Promise<void>
	readonly makeSdkThumbnail: (file: AnyFile, maxWidth: number, maxHeight: number, lossyQuality: number) => Promise<SdkThumbnailResult>
	readonly makeSdkThumbnailFromFile: (
		file: File,
		maxWidth: number,
		maxHeight: number,
		lossyQuality: number
	) => Promise<SdkThumbnailResult>
	// The keyframe read's probe records and frame hints: kv-backed for the drive, the tab's memory for a link.
	readonly keyframeRecords: () => { probes: RecordStore<ProbeRecord>; hints: RecordStore<FrameHint> }
}

export const DRIVE_THUMB_READERS: ThumbByteReaders = {
	access: "authed",
	heldScope: previewCacheScope("authed", undefined),
	downloadFileBytes: (file, token) => sdkApi.downloadFileBytes(file, token, true),
	readFileBytesRange: (file, start, end, token) => sdkApi.readFileBytesRange(file, start, end, token),
	readVideoProbe: (file, uuid, tier, token) => sdkApi.readVideoProbe(file, uuid, tier, token),
	openRangePort: (port, file, token) => sdkApi.openRangePort(port, file, token),
	makeSdkThumbnail: (file, maxWidth, maxHeight, lossyQuality) => thumbnailSdk.makeThumbnail(file, maxWidth, maxHeight, lossyQuality),
	makeSdkThumbnailFromFile: (file, maxWidth, maxHeight, lossyQuality) =>
		thumbnailSdk.makeThumbnailFromFile(file, maxWidth, maxHeight, lossyQuality),
	keyframeRecords: () => ({ probes: probeRecords, hints: frameHints })
}

// Reads of the file an upload still holds, for a generator that reads only through its readers' byte calls (raster, psd
// and eps; the illustrator, pdf and video ones open an origin).
function localThumbReaders(file: File): ThumbByteReaders {
	return {
		...DRIVE_THUMB_READERS,
		heldScope: null,
		downloadFileBytes: async () => new Uint8Array(await file.arrayBuffer()),
		readFileBytesRange: async (_file, start, end) => new Uint8Array(await file.slice(start, end).arrayBuffer())
	}
}

// svg and a small pdf are the generations that pull a whole file into JS memory, through the same buffered
// download the preview overlay uses (usePreviewBytes) — or straight from the bytes a preview already
// holds. The returned buffer is the caller's own, so a consumer may transfer it.
async function downloadWholeFile(readers: ThumbByteReaders, item: BaseFileItem, signal: AbortSignal): Promise<Uint8Array> {
	const held = getPreviewBytes(readers.heldScope, item.data.uuid)

	if (held !== undefined) {
		return held.slice()
	}

	signal.throwIfAborted()

	const token = crypto.randomUUID()
	const stop = (): void => {
		void sdkApi.cancelPreviewDownloadIfEarly(token, DOWNLOAD_COMMIT_FRACTION)
	}

	signal.addEventListener("abort", stop, { once: true })

	try {
		return await runOp(readers.downloadFileBytes(narrowToAnyFile(item), token))
	} finally {
		signal.removeEventListener("abort", stop)
	}
}

// Persisting the generated bytes (storeThumbnail) is NOT a generator's job — features/drive/lib/thumbnails.ts's
// own generate() already does that once, uniformly, for whatever any registered generator returns. A
// second persist call here would double-write the same uuid to OPFS on every generated thumbnail.

// Maps the worker DTO onto the service's own three-way result. The three byte-less arms are SETTLED
// verdicts about the file's content, so they become "unavailable" (remembered for the session, no
// blacklist strike) rather than the plain failure a dropped call is. An empty buffer is treated as a
// failure, not a verdict — bytes that claim to be a thumbnail but aren't are a bug somewhere, and the
// blacklist is the right place for it.
function asGenerationResult(result: SdkThumbnailResult): ThumbGenerationResult {
	if (result.type === "thumbnail") {
		return result.bytes.length === 0 ? { type: "failed" } : { type: "bytes", bytes: result.bytes }
	}

	return { type: "unavailable", reason: result.type }
}

// EVERY still image on the drive — plain raster, HEIC and camera RAW alike — decoded by the Rust SDK.
// Nothing is downloaded into JS: the SDK reads the ranges it needs itself (the cheap embedded-preview
// probe first, at worst a whole-file range read inside wasm), and only the small webp result crosses
// back. That is the whole point of routing RAW here — a 90 MB NEF usually costs a couple of range
// reads because the camera already embedded a full-size JPEG in it.
//
// The request is 384x768 rather than square, and lossy; THUMB_SDK_MAX_HEIGHT and
// THUMB_SDK_LOSSY_QUALITY carry the reasoning for the shape and the encode respectively.
//
// A thrown call (the worker died, the client is gone, the read never landed) is a transient failure
// and counts toward the blacklist; the SDK's own unsupported/overBudget/corrupt answers do not.
//
// Never stopped once started: the SDK's in-memory thumbnail call takes no ManagedFuture, and it is
// usually a couple of range reads anyway.
async function sdkThumb(readers: ThumbByteReaders, item: BaseFileItem): Promise<ThumbGenerationResult> {
	try {
		const result = await readers.makeSdkThumbnail(narrowToAnyFile(item), THUMB_MAX_DIM, THUMB_SDK_MAX_HEIGHT, THUMB_SDK_LOSSY_QUALITY)

		return asGenerationResult(result)
	} catch (e) {
		log.warn("thumb-generators", "generateSdkThumb: sdk call failed", item.data.uuid, e)

		return { type: "failed" }
	}
}

export const generateSdkThumb: ThumbGenerator = item => sdkThumb(DRIVE_THUMB_READERS, item)

// Thumbnails a file the client STILL HOLDS, straight after its upload lands, so the freshly-patched
// listing row never triggers a download of bytes that are already on this machine. Seeded into the
// thumbnail service (seedThumbnail) rather than merely written to OPFS: the row's tile asks for its
// thumbnail in the very next commit, and only a pending-map entry makes that tile JOIN this
// production instead of racing it with a server-side one.
//
// Gated on thumbnailCategory of the uploaded file, not on a local extension guess — that keeps the
// SDK's own canMakeThumbnail as the single source of truth here too. Every other category but
// a transport stream is made here too, by the very code the drive-side arm runs, from the local file
// instead of a download.
//
// Sequenced AFTER the upload resolves, never overlapped with it: both legs read the same browser File,
// and an overlap would be correct but would read the same local file twice at once for no gain.
// Synchronous and fire-and-forget by design: the transfer is already settled and the row is already
// in the listing, so blocking either on a cache warm would only delay the upload summary toast.
export function warmUploadThumbnail(uploaded: SdkFile, file: File): void {
	const item = narrowItem(uploaded)
	const category = thumbnailCategory(item)

	// The local head settles a `.ts` without a read of the uploaded one. A transport stream is left to the drive-side
	// arm, which then skips its own head read.
	if (category === "transportStream") {
		seedThumbnail(item, async (): Promise<ThumbSeedResult> => {
			const head = new Uint8Array(await file.slice(0, TS_SNIFF_BYTES).arrayBuffer())

			return recordTransportStreamHead(item, head, "authed") ? { type: "unanswered" } : { type: "none" }
		})

		return
	}

	// Its size gate is already in the category. The rasteriser's verdicts are about the markup itself,
	// which the drive-side arm would read identically; only a failure leaves the uuid to it.
	if (category === "svg") {
		seedThumbnail(item, async () => {
			return asSeedResult(await svgThumbOf(new Uint8Array(await file.arrayBuffer()), itemTypeExtension(item) === "svgz"))
		})

		return
	}

	// The drive-side generators themselves, over the local file; a failure (a local read, the SDK's worker) says nothing
	// about the file.
	if (category === "raster" || category === "psd" || category === "eps") {
		const base = asDirectoryOrFile(item)

		if (base.type !== "file") {
			return
		}

		const generate = category === "raster" ? rasterThumb : category === "psd" ? psdThumb : epsThumb

		seedThumbnail(item, () =>
			withGenerationSlot(category, async () => asSeedResult(await generate(localThumbReaders(file), base, UNSTOPPED)))
		)

		return
	}

	// The local head settles whether a PDF is inside, as the drive-side arm's read of it would.
	if (category === "illustrator") {
		seedLocalThumb(item, "illustrator", async () => {
			const head = new Uint8Array(await file.slice(0, PDF_HEADER_HEAD_BYTES).arrayBuffer())
			const verdict = SNIFF_VERDICTS.pdfCompatible[hasPdfHeader(head) ? 0 : 1]

			recordItemVerdict(item, verdict, "authed")

			return verdict === "pdfCompatible" ? await localPdfThumb(file, uploaded.uuid) : { type: "unavailable", reason: "unsupported" }
		})

		return
	}

	if (category === "video") {
		// Typed as the drive-side arm's stream is; a same-type slice is a view of the File, not a copy. An
		// item that arm would never stream gets no seat: it fails there without a request.
		const contentType = allowedMediaContentType(item)

		if (contentType !== null) {
			// A file the element cannot decode is left unanswered: the drive-side arm still has its keyframe read.
			seedLocalThumb(item, "video", async () => {
				const result = await videoThumb(
					uploaded.uuid,
					defer => {
						const url = URL.createObjectURL(file.slice(0, file.size, contentType))

						defer(() => {
							URL.revokeObjectURL(url)
						})

						return url
					},
					localVideoError
				)

				return result.type === "undecodable" ? null : result
			})
		}

		return
	}

	if (category === "pdf") {
		seedLocalThumb(item, "pdf", () => localPdfThumb(file, uploaded.uuid))

		return
	}

	if (category !== "sdk") {
		return
	}

	// Size-gated where the drive-side arm deliberately is not, because the two arms do not decode under
	// the same budget: makeThumbnailFromStream buffers the source WHOLE and takes its length off the
	// SDK's decode budget, where the drive arm pays a constant three chunk slots for a source it reads by
	// range. Past THUMB_WARM_SIZE_GATE what is left cannot afford the THUMB_MAX_DIM x THUMB_SDK_MAX_HEIGHT (384x768) this asks for, and the
	// result is not a refusal but a SMALLER thumbnail — which the seat then persists as the uuid's
	// durable cache entry, displacing the full-size one the drive arm would have produced. A browser
	// File knows its own size, so nothing is read to decide this.
	if (BigInt(file.size) > THUMB_WARM_SIZE_GATE) {
		return
	}

	// In an image generation slot: it takes the SDK's decoder exactly as the drive-side arm would.
	seedThumbnail(item, () =>
		withGenerationSlot("sdk", async (): Promise<ThumbSeedResult> => {
			const result = await thumbnailSdk.makeThumbnailFromFile(file, THUMB_MAX_DIM, THUMB_SDK_MAX_HEIGHT, THUMB_SDK_LOSSY_QUALITY)

			if (result.type === "thumbnail") {
				return { type: "bytes", bytes: result.bytes }
			}

			log.info("thumb-generators", "warmUploadThumbnail: no thumbnail", uploaded.uuid, result.type)

			// `unsupported` and `corrupt` are answers about the bytes themselves, which the drive-side arm
			// sniffs the same way and would answer the same. `overBudget` is not: the budget this arm decodes
			// under shrank by the whole source, so a decoder peak that does not fit HERE can still fit the
			// drive arm's near-full budget — a verdict about this arm's own buffering, not about the file.
			return result.type === "overBudget" ? { type: "unanswered" } : { type: "none" }
		})
	)
}

// What a generation over the local bytes answers its seat: only its verdict is about the file.
function asSeedResult(result: ThumbGenerationResult): ThumbSeedResult {
	return result.type === "bytes" ? result : { type: result.type === "unavailable" ? "none" : "unanswered" }
}

// A local video or pdf production (an Illustrator file's pdf too): a browser decode, so it takes a generation
// slot like the drive-side one it replaces (see withGenerationSlot). Its failure is settled as "none": the
// drive-side arm would run this same code over these same bytes, only after downloading them. Null says
// nothing about the file: a local file that could not be read, or a video the drive-side arm reads another way.
function seedLocalThumb(
	item: DriveItem,
	category: "video" | "pdf" | "illustrator",
	produce: () => Promise<ThumbGenerationResult | null>
): void {
	seedThumbnail(item, () =>
		withGenerationSlot(category, async (): Promise<ThumbSeedResult> => {
			const result = await produce()

			if (result === null) {
				return { type: "unanswered" }
			}

			return result.type === "bytes" ? result : { type: "none" }
		})
	)
}

// The element answered that it cannot decode these bytes, as opposed to a read that failed or stopped.
// `settled` unless the answer may also have been a read that failed in passing.
class VideoUndecodableError extends Error {
	public readonly settled: boolean

	public constructor(message: string, settled: boolean) {
		super(message)

		this.name = "VideoUndecodableError"
		this.settled = settled
	}
}

// The element gave up on its source, with MediaError `code`.
class VideoElementError extends Error {
	public readonly code: number | undefined

	public constructor(message: string, code: number | undefined) {
		super(message)

		this.name = "VideoElementError"
		this.code = code
	}
}

// Whether an element's MediaError `code` on `url` is a verdict about the bytes; `signal` ends the check.
// "unsettled": most likely the format, but possibly a read that failed in passing.
type VideoErrorVerdict = MediaFailureKind | "unsettled"
type VideoErrorClassifier = (code: number, url: string, signal: AbortSignal) => Promise<VideoErrorVerdict>

// A local file's bytes are always readable, so either format code is the file.
function localVideoError(code: number): Promise<VideoErrorVerdict> {
	return Promise.resolve(isFormatMediaError(code) ? "format" : "other")
}

// Resolves once `event` fires, or rejects if the element errors first — a corrupt/unplayable stream
// must fail promptly rather than sit until the deadline — or once `signal` aborts.
function waitForVideoEvent(video: HTMLVideoElement, event: "loadedmetadata" | "loadeddata" | "seeked", signal: AbortSignal): Promise<void> {
	return new Promise((resolve, reject) => {
		const cleanup = () => {
			video.removeEventListener(event, onEvent)
			video.removeEventListener("error", onError)
			signal.removeEventListener("abort", onAbort)
		}
		const onEvent = () => {
			cleanup()
			resolve()
		}
		const onError = () => {
			cleanup()
			const message = `video element errored before ${event}`

			reject(new VideoElementError(message, video.error?.code))
		}
		const onAbort = () => {
			cleanup()
			reject(new Error(`stopped waiting for ${event}`, { cause: signal.reason }))
		}

		if (signal.aborted) {
			onAbort()

			return
		}

		video.addEventListener(event, onEvent, { once: true })
		video.addEventListener("error", onError, { once: true })
		signal.addEventListener("abort", onAbort, { once: true })
	})
}

const VIDEO_GENERATE_TIMEOUT_MS = 15_000

// Whether the element's current frame is black, from a tiny draw of it; a missing context counts as bright, which keeps
// the first frame. Throws when the draw leaves nothing at all: for some frames (seen on 4K HEVC) Chromium reports
// `seeked` and a full readyState yet draws no picture, now or later, and a blank thumbnail would be kept as the file's.
// The frame's own keyframe read still finds it.
function currentFrameIsDark(video: HTMLVideoElement): boolean {
	const ctx = new OffscreenCanvas(SAMPLE_WIDTH, SAMPLE_HEIGHT).getContext("2d", { willReadFrequently: true })

	if (ctx === null) {
		return false
	}

	ctx.drawImage(video, 0, 0, SAMPLE_WIDTH, SAMPLE_HEIGHT)

	const { data } = ctx.getImageData(0, 0, SAMPLE_WIDTH, SAMPLE_HEIGHT)

	if (data.every((value, index) => index % 4 !== 3 || value === 0)) {
		throw new VideoUndecodableError("the element draws no picture", false)
	}

	return isDark(meanLuma(data))
}

// One frame of the video `openSource` resolves to, drawn into a thumbnail. Both arms share it: the
// drive-side one plays the SW's Range stream, the upload warm the local file.
//
// Only the metadata is preloaded, and each seek then fetches just the data for the frame it lands on:
// buffering ahead ("auto") downloaded and decrypted megabytes that the teardown below then cancelled. A
// black first frame (an opening fade) gets one more, bounded seek (driveVideoThumbSeeks). The waits end
// at the deadline themselves, so a stream that never fires its event or error settles this callback and
// its deferred cleanup empties the element, ending the stream; runTimeout alone could only stop waiting
// for it. `signal` stops the generation only until the frame has loaded: past that, all that is left is
// one draw.
//
// "undecodable" is the element's verdict that it cannot decode the bytes (an error `classify` names a
// format one while the source is still open, or metadata without a picture), `settled` unless that error
// may also have been a passing read failure; a failed or stopped read stays "failed".
async function videoThumb(
	uuid: string,
	openSource: (defer: DeferFn) => Promise<string> | string,
	classify: VideoErrorClassifier,
	signal?: AbortSignal
): Promise<ThumbGenerationResult | { type: "undecodable"; settled: boolean }> {
	const deadline = AbortSignal.timeout(VIDEO_GENERATE_TIMEOUT_MS)
	const beforeFirstFrame = signal === undefined ? deadline : AbortSignal.any([signal, deadline])

	const result: Result<Uint8Array> = await runTimeout(async defer => {
		beforeFirstFrame.throwIfAborted()

		const url = await openSource(defer)

		const video = document.createElement("video")

		video.muted = true
		video.playsInline = true
		video.preload = "metadata"
		video.src = url

		// Removing the attribute empties the element. `src = ""` instead resolves against the page, so
		// Firefox loads the site root as media (and the service worker reports the failed load).
		defer(() => {
			video.removeAttribute("src")
			video.load()
		})

		const waitFor = async (event: "loadedmetadata" | "loadeddata" | "seeked"): Promise<void> => {
			try {
				await waitForVideoEvent(video, event, beforeFirstFrame)
			} catch (e) {
				if (e instanceof VideoElementError && e.code !== undefined) {
					const verdict = await classify(e.code, url, beforeFirstFrame)

					if (verdict !== "other") {
						throw new VideoUndecodableError(e.message, verdict === "format")
					}
				}

				throw e
			}
		}

		await waitFor("loadedmetadata")

		if (video.videoWidth === 0) {
			throw new VideoUndecodableError("no picture in the metadata", true)
		}

		// `seeked` fires once the frame at the new position is decoded. An indeterminate duration (NaN —
		// e.g. a stream with no known Content-Length) falls back to frame 0, where seeking to the position
		// the video is already at would never fire `seeked`: that one loads the first frame instead, which
		// a metadata-only preload need not do on its own.
		const duration = video.duration

		if (Number.isFinite(duration) && duration > 0) {
			const { first, retry } = driveVideoThumbSeeks(duration)

			video.currentTime = first

			await waitFor("seeked")

			if (currentFrameIsDark(video) && retry !== null) {
				video.currentTime = retry

				await waitFor("seeked")
				currentFrameIsDark(video)
			}
		} else {
			if (video.readyState < video.HAVE_CURRENT_DATA) {
				video.preload = "auto"

				await waitFor("loadeddata")
			}

			currentFrameIsDark(video)
		}

		const { width, height } = fitWithin(video.videoWidth, video.videoHeight, THUMB_MAX_DIM)
		const canvas = new OffscreenCanvas(width, height)
		const ctx = canvas.getContext("2d")

		if (ctx === null) {
			throw new Error("could not create an OffscreenCanvas 2D context")
		}

		ctx.drawImage(video, 0, 0, width, height)

		const blob = await encodeCanvasThumb(canvas)

		return new Uint8Array(await blob.arrayBuffer())
	}, VIDEO_GENERATE_TIMEOUT_MS)

	if (!result.success) {
		if (result.error instanceof VideoUndecodableError) {
			return { type: "undecodable", settled: result.error.settled }
		}

		if (signal?.aborted !== true) {
			log.warn("thumb-generators", "videoThumb failed", uuid, result.error)
		}

		return { type: "failed" }
	}

	return { type: "bytes", bytes: result.data }
}

// canPlayType per content type, asked once: the answer is the browser's and does not change.
const canPlayAnswers = new Map<string, boolean>()

function elementCanPlay(query: string): boolean {
	let answer = canPlayAnswers.get(query)

	if (answer === undefined) {
		answer = document.createElement("video").canPlayType(query) !== ""
		canPlayAnswers.set(query, answer)
	}

	return answer
}

// Files whose element settled that it cannot decode them this session, so a retry reads only the keyframe.
const elementUndecodable = new Set<string>()

// Queued like a visible card's probe: it counts toward drive's probe soft cap, which an explicit rank
// would skip.
function keyframeRank(): number {
	return PROBE_RANK.visible
}

const KEYFRAME_BOX = { width: THUMB_MAX_DIM, height: THUMB_MAX_DIM }

const KEYFRAME_WORKER_IDLE_MS = 30_000

// A capture that has not answered by now has a stuck decoder or a dead worker; the worker is replaced.
const KEYFRAME_CAPTURE_TIMEOUT_MS = 20_000

interface KeyframeWorker {
	worker: Worker
	remote: Comlink.Remote<FrameWorkerApi>
}

// Drive's own probe scheduler, frame generator and frame worker. The Videos probe records and frame hints
// are shared, so a file either feature has looked at costs the other no read; the session caps, gates and
// failure counts are drive's, so a scrolled directory neither spends Videos' budgets nor queues behind them.
interface KeyframeServices {
	probes: ProbeService
	frames: FrameGenerator
	worker: IdleResource<KeyframeWorker>
}

// One set per client: every reader set of an access reads through that client's same calls.
const keyframeServices = new Map<OriginAccess, KeyframeServices>()

function keyframeWorker(FrameWorker: new () => Worker): IdleResource<KeyframeWorker> {
	const resource = idleResource<KeyframeWorker>(
		() => {
			const worker = new FrameWorker()
			const held: KeyframeWorker = { worker, remote: Comlink.wrap<FrameWorkerApi>(worker) }

			worker.addEventListener("error", () => {
				// A deploy that changed this worker removes its old file (appUpdate.ts).
				recoverIfNewerBuild()
				resource.invalidate(held)
			})

			return held
		},
		({ worker, remote }) => {
			remote[Comlink.releaseProxy]()
			worker.terminate()
		},
		KEYFRAME_WORKER_IDLE_MS
	)

	return resource
}

function captureKeyframe(resource: IdleResource<KeyframeWorker>, params: FrameCaptureParams): Promise<FrameCaptureResult> {
	return resource.use(async held => {
		let timer: ReturnType<typeof setTimeout> | undefined
		const deadline = new Promise<never>((_resolve, reject) => {
			timer = setTimeout(() => {
				resource.invalidate(held)
				reject(new Error("keyframe capture timed out"))
			}, KEYFRAME_CAPTURE_TIMEOUT_MS)
		})

		try {
			return await Promise.race([held.remote.capture(Comlink.transfer(params, [params.port])), deadline])
		} finally {
			clearTimeout(timer)
		}
	})
}

// Made on first use; the frame worker starts only once a capture needs it.
function keyframeServicesNow(readers: ThumbByteReaders): KeyframeServices {
	let services = keyframeServices.get(readers.access)

	if (services === undefined) {
		services = createKeyframeServices(readers)
		keyframeServices.set(readers.access, services)
	}

	return services
}

function createKeyframeServices(readers: ThumbByteReaders): KeyframeServices {
	const worker = keyframeWorker(FrameWorker)
	const records = readers.keyframeRecords()
	const probes = new ProbeService({
		readProbe: (file, uuid, tier, token) => readers.readVideoProbe(file, uuid, tier, token),
		cancel: (token, finishWithin) => {
			void (finishWithin === undefined
				? sdkApi.cancelPreviewDownload(token)
				: sdkApi.cancelPreviewDownloadUnlessFinishing(token, finishWithin))
		},
		records: records.probes,
		reads: rangeReads,
		isOnline: () => onlineManager.isOnline(),
		now: () => Date.now()
	})
	// No dwell and no wait for playback to end: the thumbnail service has already decided the cell is
	// wanted, and both waits would hold its generation slot. Playback still narrows the range-read
	// budget each read takes a permit from, and the element arm never waited for it either.
	const frames = new FrameGenerator({
		openPort: async (file, token) => {
			const { port1, port2 } = new MessageChannel()

			await readers.openRangePort(Comlink.transfer(port1, [port1]), file, token)

			return port2
		},
		cancel: token => {
			void sdkApi.cancelPreviewDownload(token)
		},
		capture: params => captureKeyframe(worker, params),
		hints: records.hints,
		reads: {
			acquire: rank => rangeReads.acquire(rank),
			release: () => {
				rangeReads.release()
			},
			whenPlaybackIdle: () => Promise.resolve()
		},
		sleep: () => Promise.resolve(),
		now: () => Date.now(),
		supported: () => typeof VideoDecoder !== "undefined",
		decodes: decodesFrames,
		isOnline: () => onlineManager.isOnline(),
		// The public-link client never reads the stored copies.
		isStored: uuid => readers.access === "authed" && isStoredFile(uuid)
	})

	onlineManager.subscribe(online => {
		if (online) {
			probes.onReconnect()
			frames.onReconnect()
		}
	})

	return { probes, frames, worker }
}

// Logout: drive's probes and frames abort (a public link's too), their session spending and verdicts go, and the
// frame workers' heaps go once idle. Makes nothing never used.
export function resetDriveKeyframes(): void {
	for (const services of keyframeServices.values()) {
		services.probes.reset()
		services.frames.reset()
		services.worker.disposeIfIdle()
	}
}

// The frame generator's keyframe read, for a video the element cannot decode or stream: the card probe
// (kv-cached per uuid) locates the keyframe index, then only the keyframe's bytes are read through the
// SDK worker's range port and decoded with VideoDecoder, within drive's own session budget. A file with
// no frame to find (no video track, no keyframe index, a codec without a decoder) is a settled verdict;
// everything else (offline, budgets spent, a failed read) is a failure.
async function keyframeThumb(readers: ThumbByteReaders, item: BaseFileItem, signal: AbortSignal): Promise<ThumbGenerationResult> {
	// No WebCodecs video decoding (no frame could be decoded): no card probe is spent, and the verdict is the
	// session's only, so a browser update is picked up.
	if (typeof VideoDecoder === "undefined") {
		return { type: "unavailable", reason: "unsupported" }
	}

	// A function, so each check reads the signal anew across the awaits.
	const stopped = (): boolean => signal.aborted
	const { probes, frames } = keyframeServicesNow(readers)
	const uuid = item.data.uuid
	const file = narrowToAnyFile(item)
	const record = await probes.request({ uuid, file }, "card", { signal, rank: keyframeRank })

	if (record === null || stopped()) {
		return { type: "failed" }
	}

	const probe = record.probe

	// A read that ran anyway: what it says about the file's kind is kept (an audio-only .webm loses its
	// video glyph and its thumbnail attempts).
	recordProbeVerdict({ uuid, name: driveItemName(item), mime: driveItemMime(item), size: item.data.size }, probe, {
		memoryOnly: readers.access !== "authed"
	})

	if (probe === null || !frameEligible(probe)) {
		return { type: "unavailable", reason: "unsupported" }
	}

	const frame = await frames.generate({
		target: { uuid, file, size: Number(item.data.size) },
		probe,
		box: KEYFRAME_BOX,
		signal,
		rank: keyframeRank
	})

	if (frame !== null) {
		return { type: "bytes", bytes: frame.bytes }
	}

	if (stopped()) {
		return { type: "failed" }
	}

	return (await frames.settledMiss(uuid)) ? { type: "unavailable", reason: "unsupported" } : { type: "failed" }
}

// MEDIA_ERR_SRC_NOT_SUPPORTED on the worker's stream is also what a fetch that failed before the metadata
// raises: offline, a registration the worker lost, or an SDK read that failed while the registration held
// (a server error, a rate limit, a timeout). The worker's registry tells a lost registration apart without
// a range read (a read of even one byte downloads a whole SDK chunk again); the check ends with `signal`.
// A held registration, or a worker too old to be asked, cannot rule out a failed read, so that answer
// takes the keyframe read this once without settling the element out for the session.
const MEDIA_ERR_SRC_NOT_SUPPORTED = 4

async function streamedVideoError(code: number, url: string, signal: AbortSignal): Promise<VideoErrorVerdict> {
	if (code !== MEDIA_ERR_SRC_NOT_SUPPORTED) {
		return isFormatMediaError(code) ? "format" : "other"
	}

	if (!onlineManager.isOnline() || signal.aborted) {
		return "other"
	}

	const status = await new Promise<PreviewStreamStatus | null>(resolve => {
		const unsubscribe = onAbort(signal, () => {
			resolve(null)
		})

		void previewStreamStatus(previewStreamIdOf(url)).then(
			answer => {
				unsubscribe()
				resolve(answer)
			},
			() => {
				unsubscribe()
				resolve(null)
			}
		)
	})

	return status === "present" || status === "unknown" ? "unsettled" : "other"
}

// The hidden <video> on the SW's Range stream first, where it can play the file; the keyframe read
// where it cannot, or once it has failed to decode it. A failed or timed-out stream is not retried
// through the keyframe read, which would only double the reads.
async function videoThumbOf(readers: ThumbByteReaders, item: BaseFileItem, signal: AbortSignal): Promise<ThumbGenerationResult> {
	const stopped = (): boolean => signal.aborted

	if (stopped()) {
		return { type: "failed" }
	}

	const uuid = item.data.uuid
	const contentType = driveVideoElementType(allowedMediaContentType(item), elementCanPlay, elementUndecodable.has(uuid))

	// Awaited rather than sampled: a page is uncontrolled for a moment after every worker install or
	// update, the ordinary state of a first load. Where no worker is registered at all it returns at once.
	if (contentType !== null && (await waitForMediaStream())) {
		// Released once the element is emptied (the deferred cleanups run last-registered first), so the
		// worker's registry does not keep this one-frame registration until newer ones crowd it out.
		const result = await videoThumb(
			uuid,
			defer => {
				const id = crypto.randomUUID()

				defer(() => {
					releasePreviewStream(id)
				})

				return previewStreamUrl(narrowToAnyFile(item), driveItemName(item), contentType, id, streamOptions(readers.access))
			},
			streamedVideoError,
			signal
		)

		if (result.type !== "undecodable") {
			return result
		}

		if (result.settled) {
			elementUndecodable.add(uuid)
		}

		if (stopped()) {
			return { type: "failed" }
		}
	}

	return await keyframeThumb(readers, item, signal)
}

// A one-frame registration, in the worker's transient bucket so it can never evict a player's; a public link's file
// is served through the public-link client.
function streamOptions(access: PreviewAccess): { transient: true; access?: PreviewAccess } {
	return access === "authed" ? { transient: true } : { transient: true, access }
}

export const generateVideoThumb: ThumbGenerator = (item, signal) => videoThumbOf(DRIVE_THUMB_READERS, item, signal)

const SVG_RENDER_TIMEOUT_MS = 10_000

// Two renders at a time: an svg's layout and paint run on the main thread, where nothing can interrupt
// them, so a costly document never has more than one other beside it.
const svgRenderGate = new Semaphore(2)

async function inSvgRenderSlot<T>(render: () => Promise<T>): Promise<T> {
	await svgRenderGate.acquire()

	try {
		return await render()
	} finally {
		svgRenderGate.release()
	}
}

// Rasterises an svg document into a thumbnail. Only ever through an <img>: the SVG spec's secure mode
// for images runs no script, fires no event handler and fetches no external resource, so the markup
// never has to be sanitised to be safe (prepareSvgThumb refuses the entity bombs that mode does not
// cover). The blob URL is same-origin, so the canvas stays readable, except where an engine taints it
// for an svg anyway (Safari, for a <foreignObject>): that is a settled "unsupported", not a failure.
// Drawn at the thumbnail's own size, so the vector is rasterised once, crisply, at the size shown.
export async function rasterizeSvgThumb(text: string): Promise<ThumbGenerationResult> {
	const prepared = prepareSvgThumb(text, THUMB_MAX_DIM)

	if (prepared.type === "rejected") {
		return { type: "unavailable", reason: prepared.reason }
	}

	const result = await inSvgRenderSlot(() =>
		runTimeout<ThumbGenerationResult>(async defer => {
			const url = URL.createObjectURL(new Blob([prepared.markup], { type: "image/svg+xml" }))

			defer(() => {
				URL.revokeObjectURL(url)
			})

			const image = new Image(prepared.width, prepared.height)

			image.src = url

			try {
				await image.decode()
			} catch {
				return { type: "unavailable", reason: "corrupt" }
			}

			const canvas = new OffscreenCanvas(prepared.width, prepared.height)
			const ctx = canvas.getContext("2d")

			if (ctx === null) {
				throw new Error("could not create an OffscreenCanvas 2D context")
			}

			ctx.drawImage(image, 0, 0, prepared.width, prepared.height)

			let blob: Blob

			try {
				blob = await encodeCanvasThumb(canvas, { alpha: true })
			} catch (e) {
				if (e instanceof DOMException && e.name === "SecurityError") {
					return { type: "unavailable", reason: "unsupported" }
				}

				throw e
			}

			return { type: "bytes", bytes: new Uint8Array(await blob.arrayBuffer()) }
		}, SVG_RENDER_TIMEOUT_MS)
	)

	if (!result.success) {
		log.warn("thumb-generators", "rasterizeSvgThumb failed", result.error)

		return { type: "failed" }
	}

	return result.data
}

// An svg document's thumbnail from its bytes; a gzipped one is inflated first, no further than THUMB_SVG_SIZE_GATE
// (past it, or as no gzip stream, it has none).
async function svgThumbOf(bytes: Uint8Array, gzipped: boolean): Promise<ThumbGenerationResult> {
	if (!gzipped) {
		return await rasterizeSvgThumb(new TextDecoder().decode(bytes))
	}

	const inflated = await gunzipSvg(bytes, Number(THUMB_SVG_SIZE_GATE)).catch(() => undefined)

	if (inflated === undefined) {
		return { type: "unavailable", reason: "corrupt" }
	}

	return inflated === null ? { type: "unavailable", reason: "overBudget" } : await rasterizeSvgThumb(await inflated.text())
}

// Small by construction (THUMB_SVG_SIZE_GATE), so the whole document is read like a small pdf's: the
// rasteriser needs the markup, not a stream. Once the markup is in hand the render always runs.
async function svgThumb(readers: ThumbByteReaders, item: BaseFileItem, signal: AbortSignal): Promise<ThumbGenerationResult> {
	let bytes: Uint8Array

	try {
		bytes = await downloadWholeFile(readers, item, signal)
	} catch (e) {
		if (!signal.aborted) {
			log.warn("thumb-generators", "generateSvgThumb: download failed", item.data.uuid, e)
		}

		return { type: "failed" }
	}

	return await svgThumbOf(bytes, itemTypeExtension(item) === "svgz")
}

export const generateSvgThumb: ThumbGenerator = (item, signal) => svgThumb(DRIVE_THUMB_READERS, item, signal)

// What a raster or Photoshop thumbnail reads of a file first: one SDK block, which any shorter read fetches whole too.
const THUMB_HEAD_BYTES = BLOCK_BYTES

// The file's bytes `start` to `end` (or those a preview already holds), stopped when `signal` aborts.
async function readFileRange(
	readers: ThumbByteReaders,
	item: BaseFileItem,
	start: number,
	end: number,
	signal: AbortSignal
): Promise<Uint8Array> {
	const held = getPreviewBytes(readers.heldScope, item.data.uuid)

	if (held !== undefined) {
		return held.subarray(start, end)
	}

	signal.throwIfAborted()

	const token = crypto.randomUUID()
	const stop = (): void => {
		void sdkApi.cancelPreviewDownload(token)
	}

	signal.addEventListener("abort", stop, { once: true })

	try {
		return await runOp(readers.readFileBytesRange(narrowToAnyFile(item), start, end, token))
	} finally {
		signal.removeEventListener("abort", stop)
	}
}

// A decode error from the browser's own decoder (createImageBitmap): a verdict about the bytes.
function isUndecodable(e: unknown): boolean {
	return e instanceof Error && (e.name === "InvalidStateError" || e.name === "EncodingError")
}

// A JPEG XL, where this browser decodes it itself (the boot probe's answer; one decode of a few bytes, once per tab);
// elsewhere it has no thumbnail, as no decoder of ours is run for one. Its whole bytes, at most THUMB_RASTER_READ_MAX,
// its header checked against the thumbnail pixel budget before anything is decoded, then drawn in the raster
// thumbnail worker.
async function rasterThumb(readers: ThumbByteReaders, item: BaseFileItem, signal: AbortSignal): Promise<ThumbGenerationResult> {
	if (!(await supportsNativeImage("jxl"))) {
		return { type: "unavailable", reason: "unsupported" }
	}

	if (item.data.size > THUMB_RASTER_READ_MAX) {
		return { type: "unavailable", reason: "overBudget" }
	}

	const size = Number(item.data.size)
	let bytes: Uint8Array
	let header: { width: number; height: number } | null

	try {
		// Its header first, from a head read: one past the budget costs that, not the whole file. A small file's head is
		// the file. A larger one is then read whole, its first block again: only a whole read is checked against the
		// file's hash.
		const head = size <= THUMB_HEAD_BYTES ? null : await readFileRange(readers, item, 0, THUMB_HEAD_BYTES, signal)
		const headed = head === null ? null : sniffJxlUpright(head, size)

		if (headed !== null && headed.width * headed.height > thumbnail()) {
			return { type: "unavailable", reason: "overBudget" }
		}

		bytes = await downloadWholeFile(readers, item, signal)
		// Upright: the browser turns it by its orientation before scaling it to the tile.
		header = headed ?? sniffJxlUpright(bytes, bytes.length)
	} catch (e) {
		if (!signal.aborted) {
			log.warn("thumb-generators", "generateRasterThumb: read failed", item.data.uuid, e)
		}

		return { type: "failed" }
	}

	if (header === null) {
		return { type: "unavailable", reason: "corrupt" }
	}

	if (header.width * header.height > thumbnail()) {
		return { type: "unavailable", reason: "overBudget" }
	}

	try {
		return { type: "bytes", bytes: await thumbnailRaster(bytes, "image/jxl", header, THUMB_MAX_DIM, signal) }
	} catch (e) {
		if (isUndecodable(e)) {
			return { type: "unavailable", reason: "corrupt" }
		}

		log.warn("thumb-generators", "generateRasterThumb: draw failed", item.data.uuid, e)

		return { type: "failed" }
	}
}

// How far a Photoshop file's image resources may be read to find the embedded thumbnail.
const PSD_THUMB_RESOURCES_MAX = 16 * 1024 * 1024

// A Photoshop file (PSB too): the JPEG thumbnail Photoshop 5.0 and later embed (image resource 1036), found from range
// reads (the head, then on to the image resources section's end, at most 16 MiB in all) and decoded by the SDK.
// Nothing is decoded of the image itself; one without that resource has none. Photoshop 4.0's BGR thumbnail (1033) is
// not used.
async function psdThumb(readers: ThumbByteReaders, item: BaseFileItem, signal: AbortSignal): Promise<ThumbGenerationResult> {
	const size = Number(item.data.size)
	const read = (start: number, end: number): Promise<Uint8Array> => readFileRange(readers, item, start, end, signal)

	try {
		let head = await read(0, Math.min(size, THUMB_HEAD_BYTES))
		let psd = sniffPsd(head, size)

		if (psd !== null && psd.thumbnail?.id !== 1036 && psd.resources === "needsMore") {
			const reach = Math.min(size, PSD_THUMB_RESOURCES_MAX, psd.resourcesEnd ?? PSD_THUMB_RESOURCES_MAX)

			if (reach > head.length) {
				head = await headedRange(head, 0, reach, read)
				psd = sniffPsd(head, size)
			}
		}

		if (psd === null) {
			return { type: "unavailable", reason: "corrupt" }
		}

		const thumbnail = psd.thumbnail?.id === 1036 ? psd.thumbnail.jpeg : null

		if (thumbnail === null || BigInt(thumbnail.length) > THUMB_WARM_SIZE_GATE) {
			return { type: "unavailable", reason: "unsupported" }
		}

		const jpeg = await headedRange(head, thumbnail.offset, thumbnail.offset + thumbnail.length, read)
		const result = await readers.makeSdkThumbnailFromFile(
			new File([jpeg as Uint8Array<ArrayBuffer>], "thumbnail.jpg", { type: "image/jpeg" }),
			THUMB_MAX_DIM,
			THUMB_SDK_MAX_HEIGHT,
			THUMB_SDK_LOSSY_QUALITY
		)

		return asGenerationResult(result)
	} catch (e) {
		if (!signal.aborted) {
			log.warn("thumb-generators", "generatePsdThumb failed", item.data.uuid, e)
		}

		return { type: "failed" }
	}
}

// An Illustrator file no read has settled: its first kilobyte tells whether a PDF is inside (the verdict is kept, so
// the next ask goes to the pdf generator or to none), and only then is its first page drawn as a PDF's. PostScript
// alone has none.
async function illustratorThumb(readers: ThumbByteReaders, item: BaseFileItem, signal: AbortSignal): Promise<ThumbGenerationResult> {
	let verdict: FileVerdict

	try {
		verdict = await runContentSniff("pdfCompatible", fileOrigin(readers, item), crypto.randomUUID(), {
			access: readers.access,
			scope: readers.heldScope,
			signal
		})
	} catch (e) {
		if (!signal.aborted) {
			log.warn("thumb-generators", "generateIllustratorThumb: head read failed", item.data.uuid, e)
		}

		return { type: "failed" }
	}

	recordItemVerdict(item, verdict, readers.access)

	return verdict === "pdfCompatible" ? await pdfThumb(readers, item, signal) : { type: "unavailable", reason: "unsupported" }
}

// Keeps what a read said about the item's file; past the tab only for the session's own reads.
function recordItemVerdict(item: DriveItem, verdict: FileVerdict, access: OriginAccess): void {
	const base = asDirectoryOrFile(item)
	const meta = base.type === "file" ? base.data.decryptedMeta : null

	if (meta !== null) {
		recordContentVerdict({ uuid: base.data.uuid, name: meta.name, mime: meta.mime, size: base.data.size }, verdict, {
			memoryOnly: access !== "authed"
		})
	}
}

// Keeps what a `.ts`'s first TS_SNIFF_BYTES say, decided as the open-time probe decides it (transportStreamOfHead);
// true for a transport stream.
function recordTransportStreamHead(item: DriveItem, head: Uint8Array, access: OriginAccess): boolean {
	const size = Number(asDirectoryOrFile(item).data.size)
	const verdict = SNIFF_VERDICTS.transportStream[transportStreamOfHead(head, size) === null ? 1 : 0]

	recordItemVerdict(item, verdict, access)

	return verdict === "transportStream"
}

// A `.ts`/`.mts` no read has settled: its first TS_SNIFF_BYTES (one ranged read, never the whole file) tell whether
// it is a transport stream, and the verdict is kept, so its row's icon and type follow without opening it and the
// next ask goes to the video generator or to none. A transport stream then gets a video's thumbnail.
async function transportStreamThumb(readers: ThumbByteReaders, item: BaseFileItem, signal: AbortSignal): Promise<ThumbGenerationResult> {
	// A verdict kept since the category was read (an upload's local head, an open) spares the read.
	if (needsContentSniff(item) === "transportStream") {
		let head: Uint8Array

		try {
			head = await readFileRange(readers, item, 0, Math.min(Number(item.data.size), TS_SNIFF_BYTES), signal)
		} catch (e) {
			if (!signal.aborted) {
				log.warn("thumb-generators", "transportStreamThumb: head read failed", item.data.uuid, e)
			}

			return { type: "failed" }
		}

		recordTransportStreamHead(item, head, readers.access)
	}

	return thumbnailCategory(item) === "video" ? await videoThumbOf(readers, item, signal) : { type: "unavailable", reason: "unsupported" }
}

// An EPS file's preview picture, read by range: a DOS EPS's TIFF section (within the size the SDK's from-file path
// decodes whole) handed to the SDK, an EPSI preview decoded in the raster decode pool straight to the tile's size. One
// with neither has none: its PostScript is never run.
async function epsThumb(readers: ThumbByteReaders, item: BaseFileItem, signal: AbortSignal): Promise<ThumbGenerationResult> {
	const size = Number(item.data.size)

	try {
		const preview = await epsPreview(
			{ size, read: (offset, length, stop) => readFileRange(readers, item, offset, Math.min(size, offset + length), stop ?? signal) },
			signal,
			Number(THUMB_WARM_SIZE_GATE)
		)

		switch (preview.kind) {
			case "tiff":
				return asGenerationResult(
					await readers.makeSdkThumbnailFromFile(
						new File([preview.bytes as Uint8Array<ArrayBuffer>], "preview.tif", { type: "image/tiff" }),
						THUMB_MAX_DIM,
						THUMB_SDK_MAX_HEIGHT,
						THUMB_SDK_LOSSY_QUALITY
					)
				)
			case "epsi": {
				const { bitmap } = await displayRaster("epsi", preview.bytes, {
					maxPixels: thumbnail(),
					maxLongSide: THUMB_MAX_DIM,
					signal
				})
				const canvas = new OffscreenCanvas(bitmap.width, bitmap.height)

				canvas.getContext("2d")?.drawImage(bitmap, 0, 0)
				bitmap.close()

				return { type: "bytes", bytes: new Uint8Array(await (await encodeCanvasThumb(canvas)).arrayBuffer()) }
			}
			case "none":
				return { type: "unavailable", reason: "unsupported" }
			case "tooLarge":
				return { type: "unavailable", reason: "overBudget" }
			case "unreadable":
				return { type: "unavailable", reason: "corrupt" }
		}
	} catch (e) {
		if (isRasterBudgetError(e)) {
			return { type: "unavailable", reason: "overBudget" }
		}

		if (!signal.aborted) {
			log.warn("thumb-generators", "generateEpsThumb failed", item.data.uuid, e)
		}

		return { type: "failed" }
	}
}

// One pdf.js worker shared by every PDF thumbnail, instead of one spun up and torn down per file.
// Handed to pdf.js as the host's own (openPdf's "shared" worker), so a task's destroy() ends only its own document
// and never the worker (pdf.js destroys only a worker it created itself), while pdfViewer.tsx's previews keep
// their own. Torn down once no generation has used it for a while.
const PDF_THUMB_WORKER_IDLE_MS = 30_000

// A pdf at or below this size is read whole in one request: fewer round trips than reading it block by block.
const PDF_THUMB_WHOLE_READ_MAX = 4 * 1024 * 1024

const PDFJS_THUMB: PdfJs = { getDocument, GlobalWorkerOptions, PDFDataRangeTransport }

let pdfThumbWorker: IdleResource<PDFWorker> | null = null

const PDF_THUMB_OVER_BUDGET: ThumbGenerationResult = { type: "unavailable", reason: "overBudget" }

// Page 1 of a pdf, drawn into a thumbnail.
async function drawFirstPage(pdf: PdfDocument): Promise<ThumbGenerationResult> {
	const page = await pdf.getPage(1)
	const baseViewport = page.getViewport({ scale: 1 })
	const fitted = fitWithin(baseViewport.width, baseViewport.height, THUMB_MAX_DIM)
	const viewport = page.getViewport({ scale: fitted.width / baseViewport.width })
	const canvas = document.createElement("canvas")

	canvas.width = fitted.width
	canvas.height = fitted.height

	await page.render({ canvas, viewport }).promise

	const blob = await encodeCanvasThumb(canvas)

	return { type: "bytes", bytes: new Uint8Array(await blob.arrayBuffer()) }
}

// Page 1 of a pdf through the viewer's own open (its assets and decode limits, pdfViewerSetup.ts) on the shared worker.
// A ranged source may read at most pdfThumbReadBudget of the file. Settles on every path, and destroys the document:
// a read over the budget is a verdict (overBudget), a password-protected file too (unsupported); any other failed
// read, a failed render, or `signal` aborting is a failure. pdf.js never asks a failed range again, so a read failing
// after the document opened would leave its page pending for good without the onReadError answer.
async function renderPdfThumb(source: PdfSource, uuid: string, signal: AbortSignal): Promise<ThumbGenerationResult> {
	GlobalWorkerOptions.workerSrc = PDF_WORKER_SRC

	pdfThumbWorker ??= idleResource(
		() => new PDFWorker(),
		worker => {
			worker.destroy()
		},
		PDF_THUMB_WORKER_IDLE_MS
	)

	return await pdfThumbWorker.use<ThumbGenerationResult>(async worker => {
		let overBudget = false
		let budgeted = source

		if (source.kind === "ranges") {
			const budget = pdfThumbReadBudget(source.length)
			let read = 0

			budgeted = {
				...source,
				read: (offset, length) => {
					if (read + length > budget) {
						overBudget = true

						return Promise.reject(new ReadBudgetError())
					}

					read += length

					return source.read(offset, length)
				}
			}
		}

		const settled = Promise.withResolvers<ThumbGenerationResult>()
		const readFailed = (): ThumbGenerationResult => (overBudget ? PDF_THUMB_OVER_BUDGET : { type: "failed" })
		const opening = openPdf(PDFJS_THUMB, budgeted, {
			...pdfViewerSetup().shared,
			worker: { kind: "shared", worker },
			onPassword: () => {
				settled.resolve({ type: "unavailable", reason: "unsupported" })
			},
			onReadError: () => {
				settled.resolve(readFailed())
			}
		})
		const stop = onAbort(signal, () => {
			settled.resolve({ type: "failed" })
		})
		// Set once the generation settled: the document's teardown then fails the open or the render, which is no
		// failure of the file.
		let closing = false

		void opening.promise.then(drawFirstPage).then(settled.resolve, (e: unknown) => {
			if (closing || signal.aborted) {
				settled.resolve({ type: "failed" })

				return
			}

			if (e instanceof PdfReadError) {
				settled.resolve(readFailed())

				return
			}

			log.warn("thumb-generators", "renderPdfThumb: render failed", uuid, e)
			// pdf.worker is its own file: a deploy that changed it fails documents in older tabs.
			recoverIfNewerBuild()
			settled.resolve({ type: "failed" })
		})

		try {
			return await settled.promise
		} finally {
			closing = true
			stop()
			await opening.destroy()
		}
	})
}

// A generation nothing stops: the upload warm's, whose result is cached for the row it was seeded for.
const UNSTOPPED = new AbortController().signal

// A local file's bytes for a pdf thumbnail: whole when small, else by range through File.slice (no network, and never
// the whole file in memory). `onUnreadable` hears of a read of the file that failed; null when the whole read did.
async function localPdfSource(file: File, onUnreadable: () => void): Promise<PdfSource | null> {
	if (file.size > PDF_THUMB_WHOLE_READ_MAX) {
		return {
			kind: "ranges",
			length: file.size,
			read: (offset, length) =>
				file
					.slice(offset, offset + length)
					.arrayBuffer()
					.then(
						buffer => new Uint8Array(buffer),
						(e: unknown) => {
							onUnreadable()

							throw e
						}
					),
			chunkSize: BLOCK_BYTES,
			maxRead: MAX_RUN_BLOCKS * BLOCK_BYTES
		}
	}

	try {
		return { kind: "bytes", bytes: new Uint8Array(await file.arrayBuffer()) }
	} catch (e) {
		log.warn("thumb-generators", "warmUploadThumbnail: local read failed", file.name, e)
		onUnreadable()

		return null
	}
}

// Page 1 of a local pdf; null when the file could not be read, which says nothing about it.
async function localPdfThumb(file: File, uuid: string): Promise<ThumbGenerationResult | null> {
	const read = { failed: false }
	const source = await localPdfSource(file, () => {
		read.failed = true
	})
	const result = source === null ? null : await renderPdfThumb(source, uuid, UNSTOPPED)

	return read.failed ? null : result
}

// The bytes a preview holds, read by range: only what pdf.js asks for is copied (it transfers what it is handed, and
// the preview's buffer must stay whole).
function heldPdfSource(held: Uint8Array): PdfSource {
	return {
		kind: "ranges",
		length: held.byteLength,
		read: (offset, length) => Promise.resolve(held.slice(offset, offset + length)),
		chunkSize: BLOCK_BYTES,
		maxRead: MAX_RUN_BLOCKS * BLOCK_BYTES
	}
}

// Page 1 of a drive pdf. A small file is read whole; a larger one by range, from the bytes a preview already holds or
// else through the SDK worker, aligned to its blocks and taking a background read permit per read, so page 1 of a
// large file costs a few blocks. The range source ends (and its downloads with it) once the generation settles.
async function pdfThumb(readers: ThumbByteReaders, item: BaseFileItem, signal: AbortSignal): Promise<ThumbGenerationResult> {
	const held = getPreviewBytes(readers.heldScope, item.data.uuid)

	if (held !== undefined && held.byteLength > PDF_THUMB_WHOLE_READ_MAX) {
		return signal.aborted ? { type: "failed" } : await renderPdfThumb(heldPdfSource(held), item.data.uuid, signal)
	}

	if (item.data.size <= PDF_THUMB_WHOLE_READ_MAX || held !== undefined) {
		let bytes: Uint8Array

		try {
			bytes = await downloadWholeFile(readers, item, signal)
		} catch (e) {
			if (!signal.aborted) {
				log.warn("thumb-generators", "generatePdfThumb: download failed", item.data.uuid, e)
			}

			return { type: "failed" }
		}

		return await renderPdfThumb({ kind: "bytes", bytes }, item.data.uuid, signal)
	}

	if (signal.aborted) {
		return { type: "failed" }
	}

	let range: OriginRangeSource

	try {
		range = await openOriginRangeSource(fileOrigin(readers, item), crypto.randomUUID(), {
			access: readers.access,
			budget: rangeReads
		})
	} catch (e) {
		log.warn("thumb-generators", "generatePdfThumb: range source failed", item.data.uuid, e)

		return { type: "failed" }
	}

	const reads = new AbortController()

	try {
		return await renderPdfThumb(
			{
				kind: "ranges",
				length: range.size,
				read: (offset, length) => range.reader.readRange(offset, offset + length, reads.signal),
				chunkSize: BLOCK_BYTES,
				maxRead: MAX_RUN_BLOCKS * BLOCK_BYTES
			},
			item.data.uuid,
			signal
		)
	} finally {
		reads.abort()
		range.close()
	}
}

export const generateRasterThumb: ThumbGenerator = (item, signal) => rasterThumb(DRIVE_THUMB_READERS, item, signal)
export const generatePsdThumb: ThumbGenerator = (item, signal) => psdThumb(DRIVE_THUMB_READERS, item, signal)
export const generateIllustratorThumb: ThumbGenerator = (item, signal) => illustratorThumb(DRIVE_THUMB_READERS, item, signal)
export const generateEpsThumb: ThumbGenerator = (item, signal) => epsThumb(DRIVE_THUMB_READERS, item, signal)
export const generatePdfThumb: ThumbGenerator = (item, signal) => pdfThumb(DRIVE_THUMB_READERS, item, signal)
export const generateTransportStreamThumb: ThumbGenerator = (item, signal) => transportStreamThumb(DRIVE_THUMB_READERS, item, signal)

// The file as the byte layer reads it through `readers`' client.
function fileOrigin(readers: ThumbByteReaders, item: BaseFileItem): ByteOrigin {
	const file = narrowToAnyFile(item)

	return readers.access === "authed" ? { kind: "file", file } : { kind: "linkedFile", file }
}

// Every category's generator over `readers`, for a surface that reads its files through another client (a public
// directory link's). The drive registers its own (DRIVE_THUMB_READERS) below.
export function thumbGeneratorsWith(readers: ThumbByteReaders): ReadonlyMap<ThumbGeneratorCategory, ThumbGenerator> {
	return new Map<ThumbGeneratorCategory, ThumbGenerator>([
		["sdk", item => sdkThumb(readers, item)],
		["video", (item, signal) => videoThumbOf(readers, item, signal)],
		["pdf", (item, signal) => pdfThumb(readers, item, signal)],
		["svg", (item, signal) => svgThumb(readers, item, signal)],
		["raster", (item, signal) => rasterThumb(readers, item, signal)],
		["psd", (item, signal) => psdThumb(readers, item, signal)],
		["illustrator", (item, signal) => illustratorThumb(readers, item, signal)],
		["eps", (item, signal) => epsThumb(readers, item, signal)],
		["transportStream", (item, signal) => transportStreamThumb(readers, item, signal)]
	])
}

// Module scope, not inside a function: runs exactly once per module evaluation. features/drive/lib/thumbnails.ts (the service)
// deliberately never imports this module itself — it already exposes registerThumbGenerator as a
// seam specifically so it doesn't need to know these generators exist, and importing back would cycle
// — so whichever consumer wants thumbnails (sdk/video/pdf/svg) must import this module at least once,
// even just for this side effect, before requesting one; until then getThumbnailUrl's own
// unregistered-category path (a clean null, never a throw) is all any item resolves to.
registerThumbGenerator("sdk", generateSdkThumb)
registerThumbGenerator("video", generateVideoThumb)
registerThumbGenerator("pdf", generatePdfThumb)
registerThumbGenerator("svg", generateSvgThumb)
registerThumbGenerator("raster", generateRasterThumb)
registerThumbGenerator("psd", generatePsdThumb)
registerThumbGenerator("illustrator", generateIllustratorThumb)
registerThumbGenerator("eps", generateEpsThumb)
registerThumbGenerator("transportStream", generateTransportStreamThumb)
