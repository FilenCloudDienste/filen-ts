import { onlineManager } from "@tanstack/react-query"
import { InFlight } from "@filen/shared"
import * as Comlink from "comlink"
import { sdkApi } from "@/lib/sdk/client"
import { asErrorDTO } from "@/lib/sdk/errors"
import { thumbnailSdk } from "@/lib/sdk/thumbnailSdk"
import { THUMB_MAX_DIM, THUMB_SDK_LOSSY_QUALITY } from "@/features/drive/lib/thumbnails.logic"
import { rangeReads } from "@/lib/media/rangeReads"
import { log } from "@/lib/log"
import { defaultObjectUrlFns, type ObjectUrlFns } from "@/lib/objectUrl"
import { readThumbnailBlob } from "@/features/drive/lib/thumbCache"
import { capacityForVisibleSlots, createThumbnailUrlCache, type ThumbnailUrlCache } from "@/features/drive/lib/thumbnailUrlCache"
import { JobQueue, type QueuedJob } from "@/features/audio/lib/trackMetadata.logic"
import { COVER_THUMBNAIL_TYPE, isOggTrack, type TrackTagRecord } from "@/features/audio/lib/trackTags.logic"
import {
	adoptPersistedTrackTags,
	getTrackTags,
	hydrateTrackTags,
	putTrackTags,
	resetTrackTags
} from "@/features/audio/store/useTrackTagsStore"
import type { QueueTrack } from "@/features/audio/store/audioQueue"
import type { AudioMetadataResult } from "@/workers/audioMetadata"
import { OGG_VIDEO_SELECTION, oggVideoProbe, oggVideoVerdict, type OggVideoFacts } from "@filen/shared/videos"
import { playbackCapabilities } from "@/lib/media/playback/capabilities"
import { recordContentVerdict } from "@/features/drive/lib/contentVerdicts"
import { anyFileTypeFacts } from "@/features/drive/lib/item"

// Reads a track's tags and cover thumbnail on demand, for whichever surface is showing that track right
// now: a playlist row on screen, or the player's current/next track. Every answer is persisted (tags in
// kv, the thumbnail in the OPFS thumbnail cache), so each track is read once, ever, per content version.
// The SDK owns network concurrency and retries; the queue here only bounds how many parses this page has
// in flight, which is what bounds their memory.

const CONCURRENT_READS = 4

// A track whose bytes would not arrive this many times is left alone for the rest of the session, until
// the connection comes back.
const FAILURE_LIMIT = 3

// Rows on screen plus the playlist sidebar's artwork.
const COVER_URL_SLOTS = 48

export type TrackMetadataOutcome = { type: "ready"; record: TrackTagRecord; thumbnail: Blob | null } | { type: "unavailable" }

export interface TrackMetadataRequest {
	promise: Promise<TrackMetadataOutcome>
	// Drops the caller's interest; the read itself is dropped only if nobody else wants it and it has not
	// started.
	cancel: () => void
}

export interface TrackMetadataRequestOptions {
	// The player's track: goes to the front of the queue.
	priority?: boolean
	// Parse again although a record exists: its cover thumbnail left the cache.
	refresh?: boolean
	// Parse again, without the cover, when the record predates ReplayGain (it has no `gain`); its cover flag is kept.
	refreshGain?: boolean
}

export interface TrackMetadataDeps extends ObjectUrlFns {
	readRemote: (track: QueueTrack, token: string, options: { skipCover: boolean }) => Promise<AudioMetadataResult>
	cancelRead: (token: string) => void
	readThumbnail: (uuid: string) => Promise<Blob | null>
	isOnline: () => boolean
	now: () => number
	// An Ogg track whose record holds a real picture stream: decides whether this browser plays it as a video.
	onOggVideo?: (track: QueueTrack, facts: OggVideoFacts) => void
	onReset?: () => void
}

interface Pending {
	promise: Promise<TrackMetadataOutcome>
	resolve: (outcome: TrackMetadataOutcome) => void
	job: QueuedJob | null
	holders: number
	started: boolean
	// A gain-only re-read: it yields no cover, so a cover refresh waits for it instead of joining it.
	gainOnly: boolean
}

const UNAVAILABLE: TrackMetadataOutcome = { type: "unavailable" }

export class TrackMetadataService {
	private readonly deps: TrackMetadataDeps
	private readonly queue = new JobQueue(CONCURRENT_READS)
	private readonly pending = new Map<string, Pending>()
	private readonly failures = new Map<string, number>()
	// Tracks already re-read this session for an evicted cover, so a thumbnail cache that keeps losing
	// the write can never turn every remount into another download.
	private readonly refreshed = new Set<string>()
	// Tracks already re-read this session for a missing gain; separate from the cover guard, so neither
	// refresh uses up the other.
	private readonly gainRefreshed = new Set<string>()
	// Ogg tracks re-read this session because their record predates the picture-stream check.
	private readonly oggRescanned = new Set<string>()
	private readonly readTokens = new Set<string>()
	private readonly coverUrls: ThumbnailUrlCache
	private readonly coverReads = new InFlight<string, string | null>()
	// Bumped by reset, so a read that settles after logout writes nothing back.
	private epoch = 0

	public constructor(deps: TrackMetadataDeps) {
		this.deps = deps
		this.coverUrls = createThumbnailUrlCache(capacityForVisibleSlots(COVER_URL_SLOTS), (_uuid, url) => {
			deps.revokeObjectUrl(url)
		})
	}

	// Coming back online gives every track that failed to read a fresh budget.
	public onReconnect(): void {
		this.failures.clear()
	}

	public request(track: QueueTrack, options: TrackMetadataRequestOptions = {}): TrackMetadataRequest {
		const existing = this.pending.get(track.uuid)

		if (existing !== undefined && options.refresh === true && existing.gainOnly) {
			return this.after(existing, track, options)
		}

		if (existing !== undefined) {
			existing.holders++

			if (options.priority === true) {
				existing.job?.prioritize()
			}

			return this.handle(track.uuid, existing)
		}

		if (
			(this.failures.get(track.uuid) ?? 0) >= FAILURE_LIMIT ||
			!this.deps.isOnline() ||
			(options.refresh === true && this.refreshed.has(track.uuid)) ||
			(options.refreshGain === true && this.gainRefreshed.has(track.uuid))
		) {
			return { promise: Promise.resolve(UNAVAILABLE), cancel: () => undefined }
		}

		const { promise, resolve } = Promise.withResolvers<TrackMetadataOutcome>()
		const gainOnly = options.refreshGain === true && options.refresh !== true
		const entry: Pending = { promise, resolve, job: null, holders: 1, started: false, gainOnly }
		const epoch = this.epoch

		this.pending.set(track.uuid, entry)
		entry.job = this.queue.enqueue(async () => {
			entry.started = true

			// Counted once it runs: a refresh dropped before starting (its row scrolled away) used nothing.
			if (options.refresh === true) {
				this.refreshed.add(track.uuid)
			}

			if (options.refreshGain === true) {
				this.gainRefreshed.add(track.uuid)
			}

			resolve(await this.read(track, options, epoch).catch(() => UNAVAILABLE))
		}, options.priority === true)

		void promise.finally(() => {
			if (this.pending.get(track.uuid) === entry) {
				this.pending.delete(track.uuid)
			}
		})

		return this.handle(track.uuid, entry)
	}

	// A cover refresh behind a gain-only re-read of the same track: it starts once that one settles.
	private after(existing: Pending, track: QueueTrack, options: TrackMetadataRequestOptions): TrackMetadataRequest {
		let cancelled = false
		let inner: TrackMetadataRequest | null = null

		return {
			promise: existing.promise.then(() => {
				if (cancelled) {
					return UNAVAILABLE
				}

				inner = this.request(track, options)

				return inner.promise
			}),
			cancel: () => {
				cancelled = true
				inner?.cancel()
			}
		}
	}

	private handle(uuid: string, entry: Pending): TrackMetadataRequest {
		let cancelled = false

		return {
			promise: entry.promise,
			cancel: () => {
				if (cancelled) {
					return
				}

				cancelled = true
				entry.holders--

				if (entry.holders > 0 || entry.started) {
					return
				}

				entry.job?.cancel()

				if (this.pending.get(uuid) === entry) {
					this.pending.delete(uuid)
				}

				entry.resolve(UNAVAILABLE)
			}
		}
	}

	private async read(track: QueueTrack, options: TrackMetadataRequestOptions, epoch: number): Promise<TrackMetadataOutcome> {
		const outcome = await this.readRecord(track, options, epoch)
		const facts = outcome.type === "ready" ? outcome.record.oggVideo : undefined

		if (facts !== undefined && facts !== null && epoch === this.epoch) {
			this.deps.onOggVideo?.(track, facts)
		}

		return outcome
	}

	private async readRecord(track: QueueTrack, options: TrackMetadataRequestOptions, epoch: number): Promise<TrackMetadataOutcome> {
		await hydrateTrackTags()

		// A record without gain, or an Ogg record from before the picture-stream check, is re-read without the cover;
		// any other record is the answer as it is.
		let stale: TrackTagRecord | null = null

		if (options.refresh !== true) {
			const known = getTrackTags(track.uuid) ?? (await adoptPersistedTrackTags(track.uuid))
			const needsGain = known !== null && options.refreshGain === true && known.parsed && known.gain === undefined
			const needsOggScan = known !== null && known.oggVideo === undefined && isOggTrack(track) && !this.oggRescanned.has(track.uuid)

			if (needsGain || needsOggScan) {
				stale = known

				if (needsOggScan) {
					this.oggRescanned.add(track.uuid)
				}
			} else if (known !== null) {
				return { type: "ready", record: known, thumbnail: null }
			}
		}

		if (epoch !== this.epoch) {
			return UNAVAILABLE
		}

		const token = crypto.randomUUID()
		let result: AudioMetadataResult

		this.readTokens.add(token)

		try {
			result = await this.deps.readRemote(track, token, { skipCover: stale !== null })
		} catch (error) {
			if (epoch === this.epoch) {
				log.warn("audio", "track metadata read failed", error)
				this.countFailure(track.uuid)
			}

			return UNAVAILABLE
		} finally {
			this.readTokens.delete(token)
		}

		if (epoch !== this.epoch) {
			return UNAVAILABLE
		}

		if (result.type === "readFailed") {
			this.countFailure(track.uuid)

			return UNAVAILABLE
		}

		if (stale !== null) {
			// Merged into the record as it is now (a duration may have been backfilled meanwhile); the cover flag
			// stays, since a gain-only read never touches the thumbnail cache.
			const current = getTrackTags(track.uuid) ?? stale

			if (result.type !== "parsed" && !isOggTrack(track)) {
				return { type: "ready", record: current, thumbnail: null }
			}

			const record: TrackTagRecord = {
				...current,
				...(result.type === "parsed" ? { gain: result.gain } : {}),
				...oggVideoOf(track, result),
				at: this.deps.now()
			}

			putTrackTags(track.uuid, record)

			return { type: "ready", record, thumbnail: null }
		}

		if (result.type === "unparseable") {
			const record: TrackTagRecord = {
				title: null,
				artist: null,
				album: null,
				durationSec: null,
				cover: false,
				parsed: false,
				...oggVideoOf(track, result),
				at: this.deps.now()
			}

			putTrackTags(track.uuid, record)

			return { type: "ready", record, thumbnail: null }
		}

		const thumbnail =
			result.thumbnail !== null ? new Blob([result.thumbnail as Uint8Array<ArrayBuffer>], { type: COVER_THUMBNAIL_TYPE }) : null
		const record: TrackTagRecord = {
			...result.tags,
			// A cover that failed is still the file's: read again as one that left the cache is.
			cover: thumbnail !== null || result.coverFailed === true,
			parsed: true,
			gain: result.gain,
			...oggVideoOf(track, result),
			at: this.deps.now()
		}

		putTrackTags(track.uuid, record)

		if (thumbnail !== null) {
			this.setCoverUrl(track.uuid, thumbnail)
		}

		return { type: "ready", record, thumbnail }
	}

	private countFailure(uuid: string): void {
		this.failures.set(uuid, (this.failures.get(uuid) ?? 0) + 1)
	}

	private setCoverUrl(uuid: string, blob: Blob): string {
		const previous = this.coverUrls.delete(uuid)

		if (previous !== undefined) {
			this.deps.revokeObjectUrl(previous)
		}

		const url = this.deps.createObjectUrl(blob)

		this.coverUrls.set(uuid, url)

		return url
	}

	// A live cover URL for `uuid`, without any I/O.
	public peekCoverUrl(uuid: string): string | null {
		return this.coverUrls.get(uuid) ?? null
	}

	// A cover URL from the thumbnail cache: a local read, never a download. null when the cache holds none.
	public loadCoverUrl(uuid: string): Promise<string | null> {
		const cached = this.coverUrls.get(uuid)

		if (cached !== undefined) {
			return Promise.resolve(cached)
		}

		const epoch = this.epoch

		return this.coverReads.coalesce(uuid, async () => {
			const blob = await this.deps.readThumbnail(uuid).catch((error: unknown) => {
				log.warn("audio", "cover thumbnail read failed", error)

				return null
			})

			if (blob === null || epoch !== this.epoch) {
				return null
			}

			return this.setCoverUrl(uuid, blob)
		})
	}

	// For a wipe of the stored thumbnails: a url backed by a stored file no longer loads once the file is gone. Each
	// cover may be read from its track once more; tags and running reads stay.
	public clearCoverUrls(): void {
		this.coverUrls.clear()
		this.refreshed.clear()
	}

	// The thumbnail the player hands to its own cover cache: from the thumbnail cache when the track has
	// been read before (no network), otherwise from a priority read of the track itself. null when the track
	// or its cover could not be read this time.
	public async playbackCover(track: QueueTrack): Promise<{ cover: Blob | null } | null> {
		await hydrateTrackTags()

		const known = getTrackTags(track.uuid)

		// The verdict on a picture stream is kept for the session only, so a stored record's facts are handed on again.
		if (known?.oggVideo) {
			this.deps.onOggVideo?.(track, known.oggVideo)
		}

		if (known !== undefined && !known.cover) {
			return { cover: null }
		}

		if (known !== undefined) {
			// Copied into memory: the player keeps its few covers for as long as it runs, and a blob of the stored file
			// is dead once that file is deleted.
			const cached = await this.deps
				.readThumbnail(track.uuid)
				.then(async stored => (stored !== null ? new Blob([await stored.arrayBuffer()], { type: stored.type }) : null))
				.catch(() => null)

			if (cached !== null) {
				return { cover: cached }
			}
		}

		const outcome = await this.request(track, {
			priority: true,
			refresh: known !== undefined
		}).promise

		if (outcome.type !== "ready" || (outcome.thumbnail === null && outcome.record.cover)) {
			return null
		}

		return { cover: outcome.thumbnail }
	}

	// Logout: abort what is running, drop what is waiting, forget every URL and verdict.
	public reset(): void {
		this.epoch++
		this.queue.clear()

		for (const entry of this.pending.values()) {
			entry.resolve(UNAVAILABLE)
		}

		this.pending.clear()

		for (const token of this.readTokens) {
			this.deps.cancelRead(token)
		}

		this.readTokens.clear()
		this.failures.clear()
		this.refreshed.clear()
		this.gainRefreshed.clear()
		this.oggRescanned.clear()

		this.coverUrls.clear()
		resetTrackTags()
		this.deps.onReset?.()
	}
}

// The record's `oggVideo` for an Ogg track: the facts the read found, null when it found none. Nothing for any other.
function oggVideoOf(track: QueueTrack, result: Exclude<AudioMetadataResult, { type: "readFailed" }>): Pick<TrackTagRecord, "oggVideo"> {
	return isOggTrack(track) ? { oggVideo: result.video ?? null } : {}
}

function firstInLine(): number {
	return 0
}

// Ogg tracks whose picture stream this session already asked the browser about.
const oggVideoAsked = new Set<string>()

// Whether this browser plays the stream as a video, asked once per track per session and never stored: another
// browser answers otherwise. Only "video" is recorded, in memory, so the file previews as a video from then on; else
// it stays the audio it was.
function considerOggVideo(track: QueueTrack, facts: OggVideoFacts): void {
	const file = anyFileTypeFacts(track.file)

	if (file === null || oggVideoAsked.has(track.uuid)) {
		return
	}

	oggVideoAsked.add(track.uuid)

	void playbackCapabilities
		.capabilities(oggVideoProbe(facts), OGG_VIDEO_SELECTION, {
			width: facts.width,
			height: facts.height,
			bitrate: OGG_VIDEO_BITRATE_HINT,
			framerate: 30,
			transfer: "sdr",
			channels: 2,
			sampleRate: 48_000
		})
		.then(caps => {
			if (oggVideoVerdict(facts, caps) === "video" && oggVideoAsked.has(track.uuid)) {
				recordContentVerdict({ uuid: track.uuid, ...file }, "video", { memoryOnly: true })
			}
		})
		.catch((error: unknown) => {
			log.warn("audio", "ogg video capability query failed", error)
		})
}

// decodingInfo's bitrate hint for a stream whose own the head does not state.
const OGG_VIDEO_BITRATE_HINT = 2_000_000

// An embedded cover, decoded by the thumbnail SDK for the SDK worker's metadata read (which stores the result); null
// when it cannot be thumbnailed. The cover arrives transferred and goes on the same way. Exported for the tests.
export async function coverThumbnail(cover: Uint8Array): Promise<Uint8Array | null> {
	const result = await thumbnailSdk
		.makeCoverThumbnail(Comlink.transfer(cover, [cover.buffer]), THUMB_MAX_DIM, THUMB_MAX_DIM, THUMB_SDK_LOSSY_QUALITY)
		.catch((error: unknown) => {
			// Past the SDK's source cap: the same for this cover every time.
			if (asErrorDTO(error).kind === "InsufficientMemory") {
				return { type: "overBudget" as const }
			}

			throw error
		})

	return result.type === "thumbnail" ? Comlink.transfer(result.bytes, [result.bytes.buffer]) : null
}

export const trackMetadata = new TrackMetadataService({
	onOggVideo: considerOggVideo,
	onReset: () => {
		oggVideoAsked.clear()
	},
	// Downloads share the media features' range-read cap.
	readRemote: (track, token, options) =>
		rangeReads.run<AudioMetadataResult>(firstInLine, () =>
			sdkApi.readAudioMetadata(track.file, track.uuid, track.mime, token, options, Comlink.proxy(coverThumbnail))
		),
	cancelRead: token => {
		void sdkApi.cancelPreviewDownload(token)
	},
	readThumbnail: readThumbnailBlob,
	...defaultObjectUrlFns,
	isOnline: () => onlineManager.isOnline(),
	now: () => Date.now()
})

// Module scope and without React, like the thumbnail service's own reconnect hook: the subscription
// lives as long as the tab does.
onlineManager.subscribe(online => {
	if (online) {
		trackMetadata.onReconnect()
	}
})
