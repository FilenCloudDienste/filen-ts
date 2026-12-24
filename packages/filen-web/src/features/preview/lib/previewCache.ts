import { PREVIEW_MAX_BYTES } from "@/features/drive/lib/preview.logic"
import { type RawPreviewResult } from "@/features/preview/lib/rawPreview.logic"
import { deviceProfile } from "@/lib/deviceProfile"
import { displayLongSide } from "@/lib/pixelBudget"

// What a preview already loaded this session, so stepping back to a pager slot (or saving a public file
// that is showing inline) does not fetch it again. Memory only, never persisted. Keys carry the access
// scope and the item uuid: a content change rotates the uuid, so a stale entry is never read again. The
// overlay's own saves drop the replaced version's bytes (forgetPreviewBytes); any other stale entry ages
// out. Nothing here owns an object URL — viewers mint and revoke their own — so evicting an entry only
// drops the reference.

// The current slot plus a neighbour either side for back-and-forth stepping.
const MAX_ENTRIES = 4
// The largest buffer a preview may load, so any single previewable file fits but two max-size files
// are never held at once.
const MAX_BYTES = Number(PREVIEW_MAX_BYTES)
// Ids name registrations the service worker already bounds on its own, and cost nothing here.
const MAX_STREAM_IDS = 16

interface Entry<T> {
	value: T
	size: number
}

// Least recently used first: Map iteration is insertion order and every read re-inserts.
class BoundedLru<T> {
	private readonly entries = new Map<string, Entry<T>>()
	private readonly maxEntries: number
	private readonly maxBytes: number
	// Releases a value this cache drops (evicted, replaced, deleted, cleared or refused), never one handed over by take.
	private readonly dispose: ((value: T) => void) | undefined
	private total = 0

	public constructor(maxEntries: number, maxBytes: number, dispose?: (value: T) => void) {
		this.maxEntries = maxEntries
		this.maxBytes = maxBytes
		this.dispose = dispose
	}

	public get(key: string): Entry<T> | undefined {
		const entry = this.entries.get(key)

		if (entry !== undefined) {
			this.entries.delete(key)
			this.entries.set(key, entry)
		}

		return entry
	}

	public set(key: string, value: T, size: number): void {
		this.delete(key)

		if (size > this.maxBytes) {
			this.dispose?.(value)

			return
		}

		this.entries.set(key, { value, size })
		this.total += size
		this.evictUntil(0)
	}

	// Frees room for a load about to land, so what is held here plus the one buffer in flight stays
	// within the budget instead of briefly doubling it.
	public reserve(size: number): void {
		this.evictUntil(size)
	}

	// Removes the entry and hands it over: what it held no longer counts here.
	public take(key: string): Entry<T> | undefined {
		const entry = this.entries.get(key)

		if (entry !== undefined) {
			this.entries.delete(key)
			this.total -= entry.size
		}

		return entry
	}

	public delete(key: string): void {
		const entry = this.take(key)

		if (entry !== undefined) {
			this.dispose?.(entry.value)
		}
	}

	public clear(): void {
		if (this.dispose !== undefined) {
			for (const entry of this.entries.values()) {
				this.dispose(entry.value)
			}
		}

		this.entries.clear()
		this.total = 0
	}

	private evictUntil(incoming: number): void {
		for (const key of this.entries.keys()) {
			if (this.entries.size <= this.maxEntries && this.total + incoming <= this.maxBytes) {
				return
			}

			this.delete(key)
		}
	}
}

// One budget for both kinds: a RAW's embedded JPEG is small, but it is still memory.
const loaded = new BoundedLru<Uint8Array | RawPreviewResult>(MAX_ENTRIES, MAX_BYTES)
const streamIds = new BoundedLru<string>(MAX_STREAM_IDS, 0)
// Display-size bitmaps of the pictures our own decoders draw (HEIC, QOI, JPEG XL, an EPS preview), so stepping back to
// one shows it at once instead of decoding it again: at most three, and no more pixels than two 4:3 frames at this
// device's display long side (about 96 MB on a desktop, 24 MB on a phone). A bitmap dropped from here is closed. Made on
// first use, once the device profile is known.
const BITMAP_ENTRIES = 3
let bitmaps: BoundedLru<ImageBitmap> | null = null

function bitmapCache(): BoundedLru<ImageBitmap> {
	if (bitmaps === null) {
		const longSide = displayLongSide(deviceProfile())

		bitmaps = new BoundedLru<ImageBitmap>(BITMAP_ENTRIES, 2 * longSide * Math.round((longSide * 3) / 4), bitmap => {
			bitmap.close()
		})
	}

	return bitmaps
}
// Bumped by every clear, so a load that started before it cannot repopulate the cache after it.
let epoch = 0

export function previewCacheEpoch(): number {
	return epoch
}

function bytesKey(scope: string, uuid: string): string {
	return `bytes:${scope}:${uuid}`
}

function rawKey(scope: string, uuid: string): string {
	return `raw:${scope}:${uuid}`
}

function streamKey(scope: string, uuid: string, contentType: string): string {
	return `${scope}:${uuid}:${contentType}`
}

// `scope` is previewCacheScope's (accessMode.tsx); null caches nothing.
export function getPreviewBytes(scope: string | null, uuid: string): Uint8Array | undefined {
	if (scope === null) {
		return undefined
	}

	const key = bytesKey(scope, uuid)
	const entry = loaded.get(key)

	// A consumer that transferred the buffer to a worker would leave an empty view behind.
	if (entry === undefined || !(entry.value instanceof Uint8Array) || entry.value.byteLength !== entry.size) {
		loaded.delete(key)

		return undefined
	}

	return entry.value
}

// Takes the bytes of `uuid` out of the cache, crediting the room they held: for a caller about to transfer them to a
// worker, which would leave a detached view behind. Undefined when they are not cached (or were transferred already).
export function takePreviewBytes(scope: string | null, uuid: string): Uint8Array | undefined {
	if (scope === null) {
		return undefined
	}

	const entry = loaded.take(bytesKey(scope, uuid))

	return entry !== undefined && entry.value instanceof Uint8Array && entry.value.byteLength === entry.size ? entry.value : undefined
}

// Drops the bytes of a version a save replaced: every save of a document that stays open would otherwise leave another
// whole copy of the file here. A viewer still holding the buffer keeps it.
export function forgetPreviewBytes(scope: string | null, uuid: string): void {
	if (scope !== null) {
		loaded.delete(bytesKey(scope, uuid))
	}
}

// One whole-buffer load per key at a time, started by a preview or a buffered public Download and joined
// by whichever comes next. Removed when it settles, so a failure never outlives the attempt that made it.
const pendingBytes = new Map<string, Promise<Uint8Array>>()

// The bytes of `uuid` if they are cached or already loading, else undefined. A shared load that fails
// or is cancelled (its owner, the preview, went away) also answers undefined, leaving the caller to
// fetch on its own: a preview's cancellation never fails a Download that joined it.
export async function joinPreviewBytes(scope: string | null, uuid: string): Promise<Uint8Array | undefined> {
	const cached = getPreviewBytes(scope, uuid)

	if (cached !== undefined || scope === null) {
		return cached
	}

	return await pendingBytes.get(bytesKey(scope, uuid))?.catch(() => undefined)
}

// What a caller that went away gets instead of a load of its own: asErrorDTO reads the name as the
// Cancelled kind.
function cancelledError(): Error {
	const error = new Error("Cancelled")

	error.name = "Cancelled"

	return error
}

// The cached or in-flight bytes of `uuid`, else `load`'s, shared with any caller that joins while it
// runs and stored once it succeeds. Everything up to registering the load runs synchronously, so two
// callers in the same tick still share one fetch. `size` makes room before the buffer lands. Once
// `signal` aborts, the caller starts no load: its cancel token only reaches a download it started, so
// one begun after it went away could never be cancelled. `store: false` shares a load without keeping
// it (a public Download's own fetch): nothing reads a Download's bytes back, and the cache would hold
// them for the rest of the visit. Such a load makes no room either (a viewer that transfers its bytes to a worker
// leaves the cache alone), unless `reserve` asks for it: a public Download's buffer is still memory, so cached
// previews make way for it and the cache plus the buffer stay within the budget.
export function loadPreviewBytes(
	scope: string | null,
	uuid: string,
	size: number,
	load: () => Promise<Uint8Array>,
	options?: { signal?: AbortSignal; store?: boolean; reserve?: boolean }
): Promise<Uint8Array> {
	const signal = options?.signal

	if (signal?.aborted === true) {
		return Promise.reject(cancelledError())
	}

	const cached = getPreviewBytes(scope, uuid)

	if (cached !== undefined) {
		return Promise.resolve(cached)
	}

	if (scope === null) {
		return load()
	}

	const key = bytesKey(scope, uuid)
	const pending = pendingBytes.get(key)

	if (pending !== undefined) {
		// The owner's failure (or cancellation) is not this caller's: retry with its own fetch, which the
		// next joiner shares in turn. The retry checks `signal` again, since the caller may have gone
		// away while it waited.
		return pending.catch(() => {
			if (pendingBytes.get(key) === pending) {
				pendingBytes.delete(key)
			}

			return loadPreviewBytes(scope, uuid, size, load, options)
		})
	}

	const loadEpoch = epoch
	const store = options?.store ?? true

	if (options?.reserve ?? store) {
		loaded.reserve(size)
	}

	const own = load().then(bytes => {
		if (store && loadEpoch === epoch) {
			loaded.set(key, bytes, bytes.byteLength)
		}

		return bytes
	})
	const settle = (): void => {
		if (pendingBytes.get(key) === own) {
			pendingBytes.delete(key)
		}
	}

	pendingBytes.set(key, own)
	own.then(settle, settle)

	return own
}

export function getRawPreview(scope: string | null, uuid: string): RawPreviewResult | undefined {
	if (scope === null) {
		return undefined
	}

	const value = loaded.get(rawKey(scope, uuid))?.value

	return value === undefined || value instanceof Uint8Array ? undefined : value
}

export function setRawPreview(scope: string | null, uuid: string, preview: RawPreviewResult, loadEpoch: number): void {
	if (scope !== null && loadEpoch === epoch) {
		loaded.set(rawKey(scope, uuid), preview, preview.type === "preview" ? preview.blob.size : 0)
	}
}

export function getPreviewStreamId(scope: string | null, uuid: string, contentType: string): string | undefined {
	return scope === null ? undefined : streamIds.get(streamKey(scope, uuid, contentType))?.value
}

export function setPreviewStreamId(scope: string | null, uuid: string, contentType: string, id: string, loadEpoch: number): void {
	if (scope !== null && loadEpoch === epoch) {
		streamIds.set(streamKey(scope, uuid, contentType), id, 0)
	}
}

export function forgetPreviewStreamId(scope: string | null, uuid: string, contentType: string): void {
	if (scope !== null) {
		streamIds.delete(streamKey(scope, uuid, contentType))
	}
}

function bitmapKey(scope: string, uuid: string, variant: string): string {
	return `${scope}:${uuid}:${variant}`
}

// A display bitmap kept for `variant` (the format and the size it was drawn at), handed over: the caller draws or
// closes it.
export function takeDisplayBitmap(scope: string | null, uuid: string, variant: string): ImageBitmap | undefined {
	return scope === null ? undefined : bitmapCache().take(bitmapKey(scope, uuid, variant))?.value
}

// Keeps `bitmap` (its ownership passes here) for a later visit; closed at once when it cannot be kept (no scope, a
// clear since `loadEpoch`, or larger than the whole cache).
export function keepDisplayBitmap(scope: string | null, uuid: string, variant: string, bitmap: ImageBitmap, loadEpoch: number): void {
	if (scope === null || loadEpoch !== epoch) {
		bitmap.close()

		return
	}

	bitmapCache().set(bitmapKey(scope, uuid, variant), bitmap, bitmap.width * bitmap.height)
}

// Keeps a copy of what a canvas shows, as keepDisplayBitmap does, for a viewer that drew its bitmap into the canvas
// (which consumed it) and is going away. The copy is taken when this is called; nothing is kept where the engine cannot
// make one.
export function keepDisplayCanvas(scope: string | null, uuid: string, variant: string, canvas: HTMLCanvasElement, loadEpoch: number): void {
	if (scope === null || loadEpoch !== epoch || canvas.width === 0 || canvas.height === 0) {
		return
	}

	let copy: Promise<ImageBitmap>

	try {
		copy = createImageBitmap(canvas)
	} catch {
		return
	}

	copy.then(
		bitmap => {
			keepDisplayBitmap(scope, uuid, variant, bitmap, loadEpoch)
		},
		() => undefined
	)
}

// On overlay close, on leaving a public link and on logout.
export function clearPreviewCache(): void {
	epoch++
	loaded.clear()
	bitmaps?.clear()
	pendingBytes.clear()
	streamIds.clear()
}
