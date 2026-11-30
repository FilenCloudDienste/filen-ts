/// <reference lib="webworker" />
import { UnauthClient, type AnyFile, type Client, type JsClientConfig, type StringifiedClient } from "@filen/sdk-rs"
import { asByteStream, imageSniffStream } from "@/lib/media/imageSniff"
import { toErrorDTO } from "@/lib/sdk/errors"
import { EarlyCancels } from "@/workers/earlyCancels"
import { offlineFilesApi } from "@/workers/offlineFiles"
import {
	asThumbnailResult,
	clientFromStringified,
	exposeWithErrorDTOs,
	initSdk,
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

const api = {
	// The desktop offline store's stored file uuids (workers/offlineFiles.ts), and whether the page is offline.
	...offlineFilesApi,
	setOfflineMode(mode: boolean): void {
		offline.mode = mode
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
	async makeThumbnail(file: AnyFile, maxWidth: number, maxHeight: number, lossyQuality: number): Promise<SdkThumbnailResult> {
		return asThumbnailResult(await requireClient().makeThumbnailInMemory({ file, maxWidth, maxHeight, lossyQuality }))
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
		const controller = new AbortController()
		const sniff = imageSniffStream()
		const managedFuture = { abortSignal: controller.signal }
		const failure: { download: unknown } = { download: null }

		aborts.set(token, controller)

		if (earlyCancels.take(token)) {
			controller.abort()
		}

		// A failed download stops the decoder, which would otherwise wait on bytes that never come.
		const download = c
			.downloadFileToWriter({
				file,
				writer: sniff.stream.writable,
				start: BigInt(range.offset),
				end: BigInt(range.offset + range.size),
				managedFuture
			})
			.catch((error: unknown) => {
				failure.download = error
				controller.abort()
			})

		try {
			return asThumbnailResult(
				await c.makeThumbnailFromStream({
					reader: asByteStream(sniff.stream.readable),
					maxWidth: size.maxWidth,
					maxHeight: size.maxHeight,
					knownSize: range.size,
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
			controller.abort()
			await download

			if (aborts.get(token) === controller) {
				aborts.delete(token)
			}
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
