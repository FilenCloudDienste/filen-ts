/// <reference lib="webworker" />
import { UnauthClient, type AnyFile, type Client, type JsClientConfig, type StringifiedClient } from "@filen/sdk-rs"
import { asByteStream, imageSniffStream } from "@/lib/media/imageSniff"
import { toErrorDTO } from "@/lib/sdk/errors"
import { EarlyCancels } from "@/workers/earlyCancels"
import { isOfflineReadable, offlineFilesApi, suspendOfflineFile } from "@/workers/offlineFiles"
import { openLocalStream } from "@/workers/localRead"
import { log } from "@/lib/log"
import { THUMB_PDF_READ_MAX } from "@/features/drive/lib/thumbnails.logic"
import { createMemorySink, toRawPreviewResult, type RawPreviewResult } from "@/features/preview/lib/rawPreview.logic"
import {
	asThumbnailResult,
	clientFromStringified,
	exposeWithErrorDTOs,
	initSdk,
	setSdkNetworkOnline,
	startThreadPool,
	type SdkThumbnailResult
} from "@/workers/sdkRuntime"

// The SDK instance every thumbnail decode runs in (lib/sdk/thumbnailSdk.ts starts and ends it): its own wasm memory,
// which decodes grow and never give back, returned to the OS when the page terminates this worker after it has sat
// idle. The session is the page's, rebuilt from its StringifiedClient (adoptSession); a public link's files need none.
// Persisting is never done here: the page hands the bytes to the SDK worker's stores.

// The SDK's `File` type shadows the DOM's by name only in the type namespace; this is the DOM one.
type BrowserFile = InstanceType<typeof File>

let config: JsClientConfig = {}
let client: Client | null = null
// A public link's reads without a session: one client for this worker's life, so its decodes share one gate.
let anon: UnauthClient | null = null

// Art decodes in flight by the page's token, and the tokens cancelled before their decode registered.
const aborts = new Map<string, AbortController>()
const earlyCancels = new EarlyCancels()
// The page is offline (its onlineManager), as the page last posted it.
const offline = { mode: false }

function requireClient(): Client {
	if (client === null) {
		throw new Error("no authenticated client")
	}

	return client
}

// The signed-in session's unauthed view when there is one (freed after the call), else this worker's anon client.
async function withLinkedUnauth<T>(fn: (unauth: UnauthClient) => Promise<T>): Promise<T> {
	if (client === null) {
		anon ??= UnauthClient.from_config(config)

		return await fn(anon)
	}

	const unauth = client.getUnauthed()

	try {
		return await fn(unauth)
	} finally {
		unauth.free()
	}
}

// Bytes in hand (a picker's file, a container's embedded preview, an audio cover) through `c`'s decoder.
async function fromBlob(
	c: Client | UnauthClient,
	blob: Blob,
	maxWidth: number,
	maxHeight: number,
	lossyQuality: number
): Promise<SdkThumbnailResult> {
	return asThumbnailResult(
		await c.makeThumbnailFromStream({ reader: blob.stream(), maxWidth, maxHeight, knownSize: blob.size, lossyQuality })
	)
}

// A stored file's thumbnail or art reads its local copy only while offline and within the SDK's 64 MiB
// `max_source_bytes`: the from-stream decode buffers the whole source, where online the SDK reads a chunk or two.
function readsStoredCopy(file: AnyFile): boolean {
	return offline.mode && Number(file.size) <= THUMB_PDF_READ_MAX && isOfflineReadable(file.uuid)
}

// The route's body, with whether reading it failed: told apart from a decoder that rejected bytes the route served.
function trackedBody(body: ReadableStream<Uint8Array>): { stream: ReadableStream<Uint8Array>; failed: () => boolean } {
	const reader = body.getReader()
	let failed = false
	const stream = new ReadableStream<Uint8Array>({
		async pull(controller) {
			try {
				const chunk = await reader.read()

				if (chunk.done) {
					controller.close()
				} else {
					controller.enqueue(chunk.value)
				}
			} catch (error) {
				failed = true

				throw error
			}
		},
		cancel(reason) {
			return reader.cancel(reason)
		}
	})

	return { stream, failed: () => failed }
}

// `consume` over the stored copy ([start, end) when given), as `{ value }`. Null when the route failed (not served,
// refused twice, or its body broke) short of an abort: the uuid is suspended (offlineFiles.ts) and the caller runs its SDK
// call once. A decoder that rejects bytes the route served throws: the copy is the file, so the network would not help.
async function fromStoredCopy<T>(
	uuid: string,
	range: { start: number; end: number } | null,
	signal: AbortSignal,
	consume: (body: ReadableStream<Uint8Array>) => Promise<T>
): Promise<{ value: T } | null> {
	// A route that failed before any byte reached the decoder is tried once more: a transient error must not cost a
	// download. One that broke mid-body is not (the decoder already took part of it).
	for (let attempt = 0; attempt < 2; attempt++) {
		let body: ReturnType<typeof trackedBody> | null = null

		try {
			const opened = await openLocalStream(fetch, uuid, range, signal)

			if (opened === null) {
				break
			}

			body = trackedBody(opened)

			return { value: await consume(body.stream) }
		} catch (error) {
			if (signal.aborted || (body !== null && !body.failed())) {
				throw error
			}

			log.warn("thumbnail.worker", "stored copy unreadable", error)

			if (body !== null) {
				break
			}
		}
	}

	suspendOfflineFile(uuid)

	return null
}

// One art decode: `fill` writes the range into the decoder through a sniff of its first bytes. `signal` is the token's;
// the attempt's own abort ends a fill the decoder stopped reading.
async function decodeArt(
	c: Client,
	knownSize: number,
	size: { maxWidth: number; maxHeight: number; lossyQuality: number },
	signal: AbortSignal,
	fill: (writer: WritableStream<Uint8Array>, managedFuture: { abortSignal: AbortSignal }) => Promise<void>
): Promise<SdkThumbnailResult | { type: "notImage" }> {
	const attempt = new AbortController()
	const follow = () => {
		attempt.abort(signal.reason)
	}
	const sniff = imageSniffStream()
	const managedFuture = { abortSignal: attempt.signal }
	const failure: { download: unknown } = { download: null }

	signal.addEventListener("abort", follow, { once: true })

	if (signal.aborted) {
		follow()
	}

	// A failed download stops the decoder, which would otherwise wait on bytes that never come.
	const download = fill(sniff.stream.writable, managedFuture).catch((error: unknown) => {
		failure.download = error
		attempt.abort()
	})

	try {
		return asThumbnailResult(
			await c.makeThumbnailFromStream({
				reader: asByteStream(sniff.stream.readable),
				maxWidth: size.maxWidth,
				maxHeight: size.maxHeight,
				knownSize,
				lossyQuality: size.lossyQuality,
				managedFuture
			})
		)
	} catch (error) {
		if (sniff.notImage()) {
			return { type: "notImage" }
		}

		throw failure.download ?? error
	} finally {
		// A decoder that stopped reading early must not leave the download blocked on its writes.
		attempt.abort()
		signal.removeEventListener("abort", follow)
		await download
	}
}

// The page's token's controller, registered for cancel(token) and taking a cancel that arrived first.
function registerAbort(token: string): AbortController {
	const controller = new AbortController()

	aborts.set(token, controller)

	if (earlyCancels.take(token)) {
		controller.abort()
	}

	return controller
}

function unregisterAbort(token: string, controller: AbortController): void {
	if (aborts.get(token) === controller) {
		aborts.delete(token)
	}
}

const api = {
	// The desktop offline store's stored file uuids (workers/offlineFiles.ts), and whether the page is offline.
	...offlineFilesApi,
	setOfflineMode(mode: boolean): void {
		offline.mode = mode
	},
	// Whether the page has a network interface (lib/sdk/sdkNetwork.ts).
	setNetworkOnline(online: boolean): void {
		setSdkNetworkOnline(online)
	},
	// Instantiates the SDK, from the SDK worker's compiled module when the page has it, with a small rayon pool: it
	// only decrypts and hashes the chunks the decodes read, and the SDK spawns its decode workers itself.
	async start(module: WebAssembly.Module | null, threads: number, clientConfig: JsClientConfig): Promise<void> {
		config = clientConfig
		await initSdk(module)

		const pool = await startThreadPool(threads)

		if (!pool.success) {
			throw new Error(`thumbnail SDK thread pool did not start: ${toErrorDTO(pool.error).label}`)
		}
	},
	// The page's session, once per worker: a new session (another sign-in, a password change) gets a new worker.
	adoptSession(blob: StringifiedClient, sessionConfig: JsClientConfig): void {
		if (client !== null) {
			throw new Error("the thumbnail SDK already holds a session")
		}

		client = clientFromStringified(blob, sessionConfig)
	},
	// Every STILL image on the drive, for one already-fetched file: the SDK reads the ranges it needs itself and only
	// the small webp crosses back. `lossyQuality` and the dimensions come from the caller, which persists the result.
	// Offline, a stored file's copy is decoded instead.
	async makeThumbnail(file: AnyFile, maxWidth: number, maxHeight: number, lossyQuality: number): Promise<SdkThumbnailResult> {
		const c = requireClient()

		if (readsStoredCopy(file)) {
			// Ends the local read if the decoder stops early.
			const controller = new AbortController()

			try {
				const local = await fromStoredCopy(file.uuid, null, controller.signal, async reader =>
					asThumbnailResult(
						await c.makeThumbnailFromStream({ reader, maxWidth, maxHeight, knownSize: Number(file.size), lossyQuality })
					)
				)

				if (local !== null) {
					return local.value
				}
			} finally {
				controller.abort()
			}
		}

		return asThumbnailResult(await c.makeThumbnailInMemory({ file, maxWidth, maxHeight, lossyQuality }))
	},
	// The same decode for bytes not on the drive (yet): an upload that just landed, an embedded preview. The File is a
	// handle onto the page's storage, and `.stream()` is called here, in the realm that reads it.
	makeThumbnailFromFile(file: BrowserFile, maxWidth: number, maxHeight: number, lossyQuality: number): Promise<SdkThumbnailResult> {
		return fromBlob(requireClient(), file, maxWidth, maxHeight, lossyQuality)
	},
	// The public-link mirrors of the two above.
	makeLinkedThumbnail(file: AnyFile, maxWidth: number, maxHeight: number, lossyQuality: number): Promise<SdkThumbnailResult> {
		return withLinkedUnauth(async unauth =>
			asThumbnailResult(await unauth.makeThumbnailInMemory({ file, maxWidth, maxHeight, lossyQuality }))
		)
	},
	makeLinkedThumbnailFromFile(file: BrowserFile, maxWidth: number, maxHeight: number, lossyQuality: number): Promise<SdkThumbnailResult> {
		return withLinkedUnauth(unauth => fromBlob(unauth, file, maxWidth, maxHeight, lossyQuality))
	},
	// An audio file's embedded cover (sdk.worker.ts's readAudioMetadata reads it), transferred in.
	makeCoverThumbnail(cover: Uint8Array, maxWidth: number, maxHeight: number, lossyQuality: number): Promise<SdkThumbnailResult> {
		return fromBlob(requireClient(), new Blob([cover as Uint8Array<ArrayBuffer>]), maxWidth, maxHeight, lossyQuality)
	},
	// An image inside or as a file — an embedded cover's byte range (a probe's `cover`) or a whole sidecar
	// image — made into a thumbnail-sized one: only the range is downloaded, streamed into the SDK's
	// decoder through a sniff of its first bytes, so the full-size image never reaches JS. "notImage" when
	// those bytes are no image. Cancelled through cancel(token), even before it starts.
	async makeArtFromRange(
		file: AnyFile,
		range: { offset: number; size: number },
		size: { maxWidth: number; maxHeight: number; lossyQuality: number },
		token: string
	): Promise<SdkThumbnailResult | { type: "notImage" }> {
		const c = requireClient()
		const controller = registerAbort(token)

		try {
			// Offline, a stored file's range is piped from its copy.
			if (readsStoredCopy(file)) {
				const local = await fromStoredCopy(
					file.uuid,
					{ start: range.offset, end: range.offset + range.size },
					controller.signal,
					body =>
						decodeArt(c, range.size, size, controller.signal, (writer, managedFuture) =>
							body.pipeTo(writer, { signal: managedFuture.abortSignal })
						)
				)

				if (local !== null) {
					return local.value
				}
			}

			return await decodeArt(c, range.size, size, controller.signal, (writer, managedFuture) =>
				c.downloadFileToWriter({
					file,
					writer,
					start: BigInt(range.offset),
					end: BigInt(range.offset + range.size),
					// A thumbnail's read: no file place, never paced.
					managedFuture: { ...managedFuture, interactive: true }
				})
			)
		} finally {
			unregisterAbort(token, controller)
		}
	},
	// A stored RAW's embedded preview, from its whole local copy, for an offline preview (the SDK worker's
	// fetchRawPreview reads ranges over the network). Here, not in the SDK worker: the from-stream call buffers the whole
	// container in wasm memory, which this idle-terminated worker gives back. The unauthed handle only runs the local
	// transform. Null when the copy is not served or the read failed short of an abort; cancelled through cancel(token).
	async makeLocalRawPreview(uuid: string, size: number, token: string): Promise<RawPreviewResult | null> {
		// Past the SDK's `max_source_bytes` the from-stream call fails anyway: the ranged SDK read is the one to take.
		if (size > THUMB_PDF_READ_MAX) {
			return null
		}

		const controller = registerAbort(token)

		try {
			const local = await fromStoredCopy(uuid, null, controller.signal, reader =>
				withLinkedUnauth(async unauth => {
					const { writer, chunks } = createMemorySink()

					return toRawPreviewResult(
						await unauth.writeEmbeddedPreviewFromStream({
							reader,
							writer,
							knownSize: size,
							managedFuture: { abortSignal: controller.signal }
						}),
						chunks
					)
				})
			)

			return local === null ? null : local.value
		} finally {
			// Ends the local read if the SDK stopped early.
			controller.abort()
			unregisterAbort(token, controller)
		}
	},
	cancel(token: string): void {
		const controller = aborts.get(token)

		if (controller === undefined) {
			earlyCancels.add(token)
		} else {
			controller.abort()
		}
	}
}

export type ThumbnailWorkerApi = typeof api

exposeWithErrorDTOs(api, "thumbnail.worker")
