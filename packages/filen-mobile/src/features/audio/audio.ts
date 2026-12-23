import { createAudioPlayer, setAudioModeAsync, type AudioStatus } from "expo-audio"
import { AppState, Platform } from "react-native"
import { Asset } from "expo-asset"
import audioCache, { type Metadata, type AudioLoadResult, type AudioLoadStats } from "@/features/audio/audioCache"
import { cachedAudioMetadataQueryGet, cachedAudioMetadataQuerySet } from "@/features/audio/queries/useCachedAudioMetadata.query"
import { beginTrackCheck, goneTracks, isTrackFound, resetCheckedTracks } from "@/features/audio/checkedTracks"
import { isUndecodable } from "@/features/audio/playerFormats"
import { extnameOf } from "@/lib/previewType"
import fileCache from "@/lib/fileCache"
import i18n from "@/lib/i18n"
import reachability from "@/lib/reachability"
import { TRANSFER_PERFORMANCE_PRESET_SECURE_STORE_KEY, normalizeTransferChoice } from "@/features/settings/transferConfig"
import type { DriveItem, DriveItemFileExtracted } from "@/types"
import { useEffect, useState, useSyncExternalStore } from "react"
import events from "@/lib/events"
import {
	DOT_FILEN_SUBDIRS,
	run,
	KeyedSemaphores,
	driveItemName,
	parsePlaylist,
	type Playlist,
	type PlaylistFile,
	buildLapShuffleOrder,
	sdkNetworkOnline,
	addTracksToPlaylist as addTracksToPlaylistShared,
	pruneDeadTracks as pruneDeadTracksShared,
	removeTracksFromPlaylist as removeTracksFromPlaylistShared,
	renamePlaylist as renamePlaylistShared,
	reorderPlaylistTrack as reorderPlaylistTrackShared
} from "@filen/shared"
import auth from "@/lib/auth"
import { ensureDotFilenSubdirectory } from "@/lib/dotFilenDirectory"
import { AnyNormalDir, AnyFile, FileMeta_Tags, FileMeta, ParentUuid, type Dir, type File } from "@filen/sdk-rs"
import { Buffer } from "react-native-quick-crypto"
import { wrapAbortSignalForSdk, disposeSdkAbortSignal, toSignalOpts } from "@/lib/signals"
import { playlistsQueryUpdate, playlistsQueryGet, playlistPatchedSinceNow } from "@/features/audio/queries/usePlaylists.query"
import { markDirectorySizesStale } from "@/features/drive/queries/useDirectorySize.query"
import secureStore, { useSecureStore } from "@/lib/secureStore"
import { convertBigInts } from "@/lib/utils"
import logger from "@/lib/logger"
import { shuffle } from "es-toolkit/array"
import { isFileItem } from "@/features/drive/driveSelectors"

export type LoopMode = "none" | "track" | "queue"

export type QueueItem = {
	playlistUuid: string
	item: DriveItemFileExtracted
}

export type PlaylistWithItems = Omit<Playlist, "files"> & {
	files: (PlaylistFile & {
		item: DriveItemFileExtracted
	})[]
}

type State = {
	queue: QueueItem[]
	position: number
	loading: boolean
}

// What started a load; logged with every load record.
export type LoadTrigger = "tap" | "next" | "prev" | "auto" | "remote" | "loop" | "restore"

// pausedBeforePlaying: replaced, then paused before its first playing status. stopped: stop() or clearQueue().
type LoadOutcome = "played" | "superseded" | "pausedBail" | "pausedBeforePlaying" | "stopped" | "error"

type PendingLoadLog = {
	generation: number
	uuid: string
	ext: string
	sizeBytes: number
	trigger: LoadTrigger
	startedAt: number
	inflightAudioDownloads: number
	stats: AudioLoadStats | null
	replacedAt: number | null
}

// Statuses this soon after our own play/pause are treated as theirs, never as a remote command.
const OWN_COMMAND_SETTLE_MS = 1000

// A load (start to first playing status) slower than this logs at warn, which production persists.
export const SLOW_LOAD_WARN_MS = 10_000

// Warn once when a single load keeps `loading` true for this long.
export const LOADING_STUCK_WARN_MS = 30_000


// When the native didJustFinish end-of-track signal is missed (observed on short
// 1-5s tracks where iOS can drop AVPlayerItemDidPlayToEndTime), this watchdog
// advances the queue anyway. It arms from the duration reported once a track is
// loaded and fires `buffer` ms after the expected end; a normal didJustFinish
// clears it first, so it only ever acts as a fallback.
const TRACK_END_WATCHDOG_BUFFER_MS = 2000

// How close to the reported duration counts as "ended" when the watchdog fires —
// guards against skipping a track that merely stalled mid-buffer.
const TRACK_END_WATCHDOG_EPSILON_S = 0.5

// Background-safe end detection: a native status update reporting a loaded track that has
// STOPPED at (or past) its reported end is treated as a track-end even when the one-shot
// `didJustFinish` flag was dropped (observed on iOS short tracks). This rides the native
// status stream — which keeps firing in the background — instead of the JS-timer watchdog,
// which iOS/Android freeze while backgrounded. The window is a touch wider than the watchdog
// epsilon since this only fires once the player has actually stopped.
const TRACK_END_STATUS_EPSILON_S = 0.75

// Foreground watchdog recovery: how many consecutive fires with no playback progress — while
// we still intend to play AND the player has stopped — count as "ended". Recovers from a track
// whose reported duration over-estimates the real end, so currentTime plateaus short of it and
// the watchdog would otherwise re-arm forever. A track the player still reports as `playing`
// (buffering) is never stall-skipped.
const TRACK_END_WATCHDOG_MAX_STALLS = 3

// Hermes' native encoder; the quick-crypto Buffer UTF-8-encodes in interpreted JS, twice per call.
const playlistEncoder = new TextEncoder()

export class Audio {
	private readonly player = createAudioPlayer(undefined, {
		updateInterval: 1000,
		crossOrigin: "anonymous"
	})

	// Runtime-only shuffle state. The queue itself isn't persisted, so
	// persisting the shuffle order would be meaningless across restarts.
	private shuffleOrder: number[] = []
	private shufflePosition: number = 0

	// Generation counter for loadAndPlay; bumped on each call so older in-flight loads can detect they've been superseded.
	private loadGeneration: number = 0

	// Fallback timer for the missed-didJustFinish watchdog (see TRACK_END_WATCHDOG_* above).
	private trackEndWatchdog: ReturnType<typeof setTimeout> | null = null

	// loadGeneration whose track-end has already been handled, so the watchdog and a
	// late didJustFinish can't both advance the same track.
	private trackEndHandledGeneration: number = -1

	// Where the player stood when that track ended by itself; null when a playback error or a superseded load
	// consumed its end, whose recovery is a reload (see rearmTrackEnd).
	private endedAt: number | null = null

	// Tracks in a row that failed to load, failed in the player or were passed over, since the last one that played or
	// the user's last start.
	private unplayedInRow: number = 0

	// Tracks the player reported an error for, or that failed to load from the device, and that haven't played since: the
	// prefetch and the offline lookup look past them.
	private readonly failedUuids = new Set<string>()

	// Tracks that can't be played, passed over since the last one that played, and those already reported since the
	// user's last start (a repeating queue passes over them on every pass).
	private readonly passedOver = new Map<string, string>()
	private readonly reportedPassedOver = new Set<string>()

	// Whether we currently intend to be playing; gates the watchdog so it doesn't poll while paused/stopped.
	// Emitted so controls can show the intended state while a track loads.
	private intendPlayingValue: boolean = false

	private get intendPlaying(): boolean {
		return this.intendPlayingValue
	}

	private set intendPlaying(value: boolean) {
		if (value === this.intendPlayingValue) {
			return
		}

		this.intendPlayingValue = value

		events.emit("audioIntendPlaying", value)
	}

	// Aborts the in-flight load's download and parse once a newer load supersedes it.
	private loadAbort: AbortController | null = null

	// The uuid the in-flight load fetches, so replaceQueue onto that same track keeps its download.
	private loadUuid: string | null = null

	// The queue entry the player currently holds (set on replace).
	private playerItem: QueueItem | null = null

	// The outgoing track is muted and looping while a load runs (see silenceOutgoing).
	private silenced: boolean = false

	// Set when we command play/pause and the native state will change; cleared by the status that confirms it.
	private expectedNativePlaying: boolean | null = null
	private lastNativeCommandAt: number = 0
	private lastStatusPlaying: boolean = false

	// Replaced but no playing status yet: controls keep showing the intent instead of the old state.
	private pendingStart: boolean = false

	// Last emitted holdsCurrent().
	private holdsCurrentValue: boolean = false

	// Last read transfer preset, logged with each load record.
	private transferPreset: string | null = null

	// The current load's log record, written once it plays or ends otherwise.
	private pendingLoadLog: PendingLoadLog | null = null

	private loadingStuckTimer: ReturnType<typeof setTimeout> | null = null
	// True while the player is registered for lock-screen/notification controls. Gates
	// updateLockScreen into metadata-only updates after the first activation (see there).
	private lockScreenActive: boolean = false

	// Bumped per updateLockScreen call so a slower, older update can't overwrite a newer one.
	private lockScreenSequence: number = 0

	// Consecutive watchdog fires with no playback progress while stopped — see TRACK_END_WATCHDOG_MAX_STALLS.
	// Reset to 0 on every real status update (which means playback is progressing).
	private watchdogStalls: number = 0

	// Aborts the previous next-track prefetch when a newer track starts, so only the most
	// recent upcoming track is downloaded ahead of time.
	private prefetchAbort: AbortController | null = null
	private prefetchUuid: string | null = null

	// Last status emitted by the player. A PAUSED player emits no further playbackStatusUpdate
	// events, so freshly-mounted consumers (playlist toolbar slider, floating-bar progress) would
	// otherwise hydrate from null and show no position until playback resumes. getStatus() lets
	// them seed from the value the player reported at pause time.
	private lastStatus: AudioStatus | null = null

	// Lazily-resolved file:// URI for the lock-screen artwork placeholder shown when a track has no embedded cover art.
	private placeholderArtworkUri: string | null = null

	// What each playlist file holds, tracks gone from the drive included, by the file's own uuid. That uuid changes
	// with every content change, so a parse stays right for as long as its file is listed. null: not a playlist.
	private parsedPlaylistFiles = new Map<string, Playlist | null>()

	// Tracks playlist UUIDs whose missing-file cleanup has already been initiated this session, to avoid rewriting on every read.
	private playlistCleanupDone: Set<string> = new Set()

	// Per-playlist write mutex: serializes whole-file overwrites to a given playlist so
	// concurrent edits (rename / add / remove / reorder / dead-file cleanup) build on each other's result
	// instead of racing the read-modify-upload and clobbering each other. A delete waits for
	// them too, or an upload still out would bring the playlist back. Keyed by uuid.
	private readonly playlistWriteMutexes = new KeyedSemaphores()

	private state = new Proxy<State>(
		{
			queue: [],
			position: 0,
			loading: false
		},
		{
			set: (target, prop, value): boolean => {
				const result = Reflect.set(target, prop, value)

				switch (prop) {
					case "queue": {
						events.emit("audioQueue", value as QueueItem[])

						break
					}

					case "position": {
						events.emit("audioQueuePosition", value as number)

						break
					}

					case "loading": {
						events.emit("audioLoading", value as boolean)

						break
					}
				}

				this.syncHoldsCurrent()

				return result
			}
		}
	)

	public readonly loopModeKey = "audioLoopMode"
	public readonly shuffleEnabledKey = "audioShuffleEnabled"

	public constructor() {
		this.setAudioMode()

		this.player.addListener("playbackStatusUpdate", status => {
			this.lastStatus = status

			events.emit("audioStatus", status)

			// An errored player also reads as paused: mirrored, that would clear the intent the skip below needs.
			if (!status.error) {
				this.mirrorNativePlayback(status)
			}

			// A muted status still describes the outgoing track (or the new one before it is unmuted). A failed
			// item's status can itself say playing.
			if (status.playing && !status.error && !this.silenced && status.mute !== true) {
				const pendingLoad = this.pendingLoadLog

				if (pendingLoad && pendingLoad.replacedAt !== null && pendingLoad.generation === this.loadGeneration) {
					this.finishLoadLog("played")
				}

				this.setPendingStart(false)
			}

			// While a load is in flight the player still holds the muted outgoing track: its end or error
			// must not advance the queue past the track being loaded.
			if (this.state.loading || this.silenced) {
				return
			}

			// A track whose bytes loaded but won't actually play (corrupt/unsupported codec, DRM,
			// mediaServicesReset) surfaces status.error and never fires didJustFinish — the queue would
			// wedge silently (no sound, no skip), permanently in the background. Treat a playback error on
			// the track we intend to be playing as terminal and skip-advance (forceAdvance), so even
			// loop-track moves off the broken track instead of re-playing it. handleTrackEnd dedupes per
			// loadGeneration, so repeated error statuses for the same track advance at most once. Gated on
			// intendPlaying so an error while paused doesn't resurrect playback.
			if (status.error && this.intendPlaying) {
				if (this.playerItem && this.trackEndHandledGeneration !== this.loadGeneration) {
					this.unplayedInRow++
					this.failedUuids.add(this.playerItem.item.data.uuid)
					this.notePassedOver(this.playerItem)
				}

				this.finishLoadLog("error")
				this.setPendingStart(false)

				logger.error("audio", "player reported a playback error; skip-advancing", {
					generation: this.loadGeneration,
					error: status.error
				})

				this.clearTrackEndWatchdog()
				this.handleTrackEnd(true).catch(e =>
					logger.error("audio", "handleTrackEnd failed from playback-error branch", {
						generation: this.loadGeneration,
						error: e
					})
				)

				return
			}

			// Past the start, not merely playing: Android says so while it still buffers a track it then fails on.
			if (status.playing && !status.error && status.isLoaded && status.mute !== true && status.currentTime > 0) {
				this.noteTrackPlayed()
			}

			if (status.didJustFinish || this.statusIndicatesTrackEnded(status)) {
				this.clearTrackEndWatchdog()
				this.fireTrackEnd()

				return
			}

			this.maybeArmTrackEndWatchdog(status)
		})

		this.player.addListener("remoteNextTrack", () => {
			this.next("remote").catch(e =>
				logger.error("audio", "next() failed from remote control", {
					position: this.state.position,
					error: e
				})
			)
		})

		this.player.addListener("remotePreviousTrack", () => {
			this.previous("remote").catch(e =>
				logger.error("audio", "previous() failed from remote control", {
					position: this.state.position,
					error: e
				})
			)
		})

		// Recover advances missed while backgrounded. The watchdog (a setTimeout) is frozen in
		// the background and a dropped native didJustFinish leaves the queue stuck, so the moment
		// we're foregrounded again, reconcile the player against our intent.
		AppState.addEventListener("change", nextAppState => {
			if (nextAppState === "active") {
				this.reconcileOnForeground()
			}
		})

		events.subscribe("logout", () => {
			this.parsedPlaylistFiles = new Map()

			resetCheckedTracks()
		})
	}

	public setAudioMode(): void {
		run(async () => {
			await setAudioModeAsync({
				interruptionMode: "doNotMix",
				playsInSilentMode: true,
				allowsRecording: false,
				shouldPlayInBackground: true,
				shouldRouteThroughEarpiece: false,
				allowsBackgroundRecording: false
			})
		})
	}

	private async isShuffleEnabled(): Promise<boolean> {
		return (await secureStore.get<boolean>(this.shuffleEnabledKey)) ?? false
	}

	private async getLoopMode(): Promise<LoopMode> {
		return (await secureStore.get<LoopMode>(this.loopModeKey)) ?? "none"
	}

	/**
	 * Rebuilds the shuffle order from the start of a new pass with `firstIdx` placed first, so the current
	 * track keeps playing.
	 */
	private reshuffleFrom(firstIdx: number, length: number = this.state.queue.length): void {
		const indices = Array.from(
			{
				length
			},
			(_, i) => i
		)

		this.shuffleOrder = [firstIdx, ...shuffle(indices.filter(i => i !== firstIdx))]
		this.shufflePosition = 0
	}

	private clearShuffle(): void {
		this.shuffleOrder = []
		this.shufflePosition = 0
	}

	private async advance(delta: 1 | -1): Promise<boolean> {
		if (await this.isShuffleEnabled()) {
			// Stale order (queue changed without shuffle being aware) — rebuild from current position.
			if (this.shuffleOrder.length !== this.state.queue.length) {
				this.reshuffleFrom(this.state.position)
			}

			const target = this.shufflePosition + delta
			const position = this.shuffleOrder[target]

			if (position === undefined) {
				return false
			}

			this.shufflePosition = target
			this.state.position = position

			return true
		}

		const target = this.state.position + delta

		if (target < 0 || target >= this.state.queue.length) {
			return false
		}

		this.state.position = target

		return true
	}

	private async wrapToStart(): Promise<void> {
		const shuffle = await this.isShuffleEnabled()

		if (shuffle && this.state.queue.length > 0) {
			// Reshuffle on loop so the second pass isn't the same order; it never starts with the track that just ended.
			this.shuffleOrder = buildLapShuffleOrder(this.state.queue.length, this.state.position)
			this.shufflePosition = 0
			this.state.position = this.shuffleOrder[0] ?? 0

			return
		}

		this.state.position = 0
	}

	private async wrapToEnd(): Promise<void> {
		const shuffle = await this.isShuffleEnabled()

		if (shuffle && this.state.queue.length > 0) {
			if (this.shuffleOrder.length !== this.state.queue.length) {
				this.reshuffleFrom(this.state.position)
			}

			this.shufflePosition = this.shuffleOrder.length - 1
			this.state.position = this.shuffleOrder[this.shufflePosition] ?? 0

			return
		}

		this.state.position = this.state.queue.length - 1
	}

	// Whether the queue starts over at its end. Not after a pass over it in which nothing played: a track the player fails
	// on loads fine and then errors, so it would go round without end.
	private startsOver(loopMode: LoopMode): boolean {
		return loopMode === "queue" && this.state.queue.length > 0 && this.unplayedInRow < this.state.queue.length
	}

	// The queue indices after the current one in this pass, in play order.
	private restOfPass(shuffleEnabled: boolean): number[] {
		if (shuffleEnabled) {
			return this.shuffleOrder.slice(this.shufflePosition + 1)
		}

		return Array.from({ length: Math.max(0, this.state.queue.length - this.state.position - 1) }, (_, i) => this.state.position + 1 + i)
	}

	// Offline, a load that needs the network waits for it as long as it takes, so the queue moves to the next track in
	// play order that is on the device and hasn't failed before. "none" leaves the queue as it was: the next track
	// then waits, and plays once the network is back. "stop": the user paused or went elsewhere meanwhile.
	private async moveToLocalTrack(loopMode: LoopMode, generation: number): Promise<"moved" | "none" | "stop"> {
		const shuffleEnabled = await this.isShuffleEnabled()

		if (generation !== this.loadGeneration) {
			return "stop"
		}

		if (shuffleEnabled && this.shuffleOrder.length !== this.state.queue.length) {
			this.reshuffleFrom(this.state.position)
		}

		const { queue, position } = this.state
		const shuffleOrder = this.shuffleOrder
		const rest = this.restOfPass(shuffleEnabled)
		const nextPass = !this.startsOver(loopMode)
			? []
			: shuffleEnabled
				? buildLapShuffleOrder(queue.length, position)
				: Array.from({ length: position + 1 }, (_, i) => i)
		const candidates = [...new Set([...rest, ...nextPass])].filter(index => {
			const entry = queue[index]

			return entry !== undefined && !this.failedUuids.has(entry.item.data.uuid) && !isUndecodable(entry.item)
		})

		if (candidates.length === 0) {
			return "none"
		}

		// As in a load, the ended track keeps running muted meanwhile: a locked phone suspends an app gone silent.
		this.intendPlaying = true
		this.silenceOutgoing()
		this.state.loading = true

		for (const index of candidates) {
			const entry = queue[index]
			const local = entry !== undefined && (await this.isOnDevice(entry))

			if (generation !== this.loadGeneration) {
				return "stop"
			}

			if (!this.intendPlaying) {
				this.state.loading = false

				return "stop"
			}

			// A jump on its way to its own load; a queue edit moves the position too, but not away from the track.
			if (this.state.queue === queue && this.state.position !== position) {
				return "stop"
			}

			// Edited or reshuffled meanwhile: these indices no longer hold.
			if (this.state.queue !== queue || this.shuffleOrder !== shuffleOrder) {
				return await this.moveToLocalTrack(loopMode, generation)
			}

			if (!local) {
				continue
			}

			if (shuffleEnabled) {
				if (!rest.includes(index)) {
					this.shuffleOrder = nextPass
				}

				this.shufflePosition = this.shuffleOrder.indexOf(index)
			}

			this.state.position = index

			return "moved"
		}

		return "none"
	}

	private async isOnDevice(entry: QueueItem): Promise<boolean> {
		try {
			return await fileCache.has({
				type: "drive",
				data: entry.item
			})
		} catch (e) {
			logger.warn("audio", "offline lookup failed for queued track", {
				uuid: entry.item.data.uuid,
				error: e
			})

			return false
		}
	}

	private notePassedOver(entry: QueueItem): void {
		this.passedOver.set(entry.item.data.uuid, driveItemName(entry.item))
	}

	// Whether the current track is one the player can't decode, so it is passed over without its download.
	private passOverUndecodable(): boolean {
		const entry = this.state.queue[this.state.position]

		if (!entry || !isUndecodable(entry.item)) {
			return false
		}

		this.unplayedInRow++
		this.notePassedOver(entry)

		return true
	}

	private noteTrackPlayed(): void {
		this.unplayedInRow = 0

		if (this.playerItem) {
			this.failedUuids.delete(this.playerItem.item.data.uuid)
		}

		this.reportPassedOver(false)
	}

	// One event per run of tracks passed over, once a track plays again or playback stopped for lack of one.
	private reportPassedOver(stopped: boolean): void {
		if (this.passedOver.size === 0) {
			return
		}

		const tracks = [...this.passedOver]
			.filter(([uuid]) => stopped || !this.reportedPassedOver.has(uuid))
			.map(([uuid, name]) => ({ uuid, name }))

		this.passedOver.clear()

		if (tracks.length === 0) {
			return
		}

		for (const { uuid } of tracks) {
			this.reportedPassedOver.add(uuid)
		}

		events.emit("audioTracksPassedOver", { tracks, stopped })
	}

	private fireTrackEnd(): void {
		this.handleTrackEnd().catch(e =>
			logger.error("audio", "handleTrackEnd failed from status listener", {
				generation: this.loadGeneration,
				error: e
			})
		)
	}

	// Loads the current position, resolving null once it plays, or on failure the generation the
	// caller must re-sync `gen` to. That generation is OUR loadAndPlay's, captured synchronously — it
	// does `++loadGeneration` before any await — NOT a re-read of loadGeneration, so an external
	// next()/skipTo() that bumped the counter during our failed load is still detected as a supersede
	// on the caller's next iteration.
	private async loadOwnGeneration(failureMessage: string, trigger: LoadTrigger): Promise<number | null> {
		const loadPromise = this.loadAndPlay(this.state.position, trigger, true)
		const ownGeneration = this.loadGeneration

		try {
			await loadPromise

			return null
		} catch (e) {
			this.unplayedInRow++

			logger.warn("audio", failureMessage, {
				position: this.state.position,
				uuid: this.state.queue[this.state.position]?.item.data.uuid,
				error: e
			})

			return ownGeneration
		}
	}

	private async handleTrackEnd(forceAdvance: boolean = false): Promise<void> {
		// Both the native didJustFinish event and the watchdog funnel through here, plus the playback-
		// error branch (forceAdvance=true). Dedupe per loaded track so a late didJustFinish can't
		// double-advance after the watchdog already recovered (or vice-versa).
		if (this.trackEndHandledGeneration === this.loadGeneration) {
			return
		}

		this.trackEndHandledGeneration = this.loadGeneration
		this.endedAt = forceAdvance ? null : this.player.currentTime

		if (!forceAdvance) {
			this.noteTrackPlayed()
		}

		// Capture the generation we are acting on. Any user-initiated next()/previous()/
		// skipTo() that arrives while we are suspended at an await will call loadAndPlay(),
		// which increments loadGeneration. Re-checking gen after each await lets us bail
		// out before double-advancing the queue on top of the user navigation. We also
		// re-sync `gen` after our OWN loadAndPlay (which bumps the generation) when skipping
		// a failed track, so the supersede check keeps detecting only EXTERNAL navigation.
		let gen = this.loadGeneration

		this.clearTrackEndWatchdog()

		const loopMode = await this.getLoopMode()

		if (gen !== this.loadGeneration) {
			return
		}

		// On a normal end, loop-track re-plays the same track. On a FORCED advance (a playback error on
		// the current track), skip it instead: re-playing a corrupt/unplayable track would
		// busy-loop (error → re-play → error → ...).
		if (loopMode === "track" && !forceAdvance) {
			try {
				await this.loadAndPlay(this.state.position, "loop")
			} catch (e) {
				logger.error("audio", "loadAndPlay failed in track-loop", {
					uuid: this.state.queue[this.state.position]?.item.data.uuid,
					error: e
				})
			}

			return
		}

		// Advance to the next playable track, skipping any that fail to load so one bad/slow
		// track can't stall the whole queue. Bounded by the queue length so a queue where every
		// remaining track fails can't loop forever.
		for (let attempt = 0; attempt < this.state.queue.length; attempt++) {
			const step = sdkNetworkOnline(reachability.getInterfaceConnected()) ? "none" : await this.moveToLocalTrack(loopMode, gen)

			if (step === "stop") {
				return
			}

			if (step === "none") {
				const advanced = await this.advance(1)

				if (gen !== this.loadGeneration) {
					return
				}

				if (!advanced) {
					break
				}

				if (this.passOverUndecodable()) {
					continue
				}
			}

			const uuid = this.state.queue[this.state.position]?.item.data.uuid
			const failedGeneration = await this.loadOwnGeneration("track skipped during auto-advance due to load failure", "auto")

			if (failedGeneration === null) {
				return
			}

			// On the device, so the network is not what it failed for: the lookup would pick it again.
			if (step === "moved" && uuid !== undefined) {
				this.failedUuids.add(uuid)
			}

			gen = failedGeneration
		}

		// Reached the end with nothing playing. Loop back to the start if asked, again skipping
		// any tracks that fail to load (bounded to a single pass over the queue).
		if (this.startsOver(loopMode)) {
			await this.wrapToStart()

			if (gen !== this.loadGeneration) {
				return
			}

			for (let attempt = 0; attempt < this.state.queue.length; attempt++) {
				if (!this.passOverUndecodable()) {
					const failedGeneration = await this.loadOwnGeneration(
						"track skipped during queue loop-wrap due to load failure",
						"loop"
					)

					if (failedGeneration === null) {
						return
					}

					gen = failedGeneration
				}

				const advanced = await this.advance(1)

				if (gen !== this.loadGeneration) {
					return
				}

				if (!advanced) {
					break
				}
			}
		}

		if (gen !== this.loadGeneration) {
			return
		}

		// Set by a lookup for a local track that no load followed.
		this.state.loading = false
		this.intendPlaying = false

		this.nativePause()
		this.reportPassedOver(true)
	}

	// Moved off the end the queue finished at (a seek here or on the lock screen, or a native play there), the last track
	// plays on from there and ends again. `endedAt` rather than the duration: a track can end short of the one it reports.
	private rearmTrackEnd(time?: number): void {
		if (
			this.endedAt === null ||
			this.trackEndHandledGeneration !== this.loadGeneration ||
			(time !== undefined && !(time < this.endedAt - TRACK_END_STATUS_EPSILON_S))
		) {
			return
		}

		this.trackEndHandledGeneration = -1
		this.endedAt = null
	}

	// A start the user asked for. A track the player can't decode is passed over as one it failed on, without its download.
	private async startAt(queueIndex: number, trigger: LoadTrigger): Promise<void> {
		this.unplayedInRow = 0
		this.reportPassedOver(false)
		this.reportedPassedOver.clear()

		if (!this.passOverUndecodable()) {
			await this.loadAndPlay(queueIndex, trigger)

			return
		}

		// The prefetch may be of the track this moves on to.
		this.supersedeLoad("superseded", this.prefetchUuid ?? undefined)
		this.trackEndHandledGeneration = -1

		await this.handleTrackEnd(true)
	}

	// `keepSilentOnFailure`: handleTrackEnd's skip-on-error retry pauses only once it gives up, so a failed
	// track doesn't release audio focus (Android) or the session (iOS) between attempts.
	private async loadAndPlay(queueIndex: number, trigger: LoadTrigger, keepSilentOnFailure: boolean = false): Promise<void> {
		const generation = ++this.loadGeneration

		// A replaced track that never reached playing was superseded by this load.
		this.finishLoadLog("superseded")
		this.setPendingStart(false)

		await run(
			async defer => {
				this.state.loading = true

				defer(() => {
					if (generation === this.loadGeneration) {
						this.state.loading = false

						if (!this.pendingStart) {
							this.clearLoadingStuckTimer()
						}
					}
				})

				const entry = this.state.queue[queueIndex]

				if (!entry) {
					return
				}

				const uuid = entry.item.data.uuid
				const controller = new AbortController()
				const previousLoad = this.loadAbort

				this.loadAbort = controller
				this.loadUuid = uuid

				// Join the shared load BEFORE aborting the older load and the prefetch: when either is the
				// same track, its download keeps running for us instead of restarting.
				const loadPromise = audioCache.get({
					item: {
						type: "drive",
						data: entry.item
					},
					signal: controller.signal
				})

				previousLoad?.abort()

				// Reloading the held track (loop, restore, re-tap) leaves the next track unchanged: keep its prefetch.
				if (this.playerItem?.item.data.uuid !== uuid) {
					this.abortPrefetch()
				}

				defer(() => {
					if (this.loadAbort === controller) {
						this.loadAbort = null
						this.loadUuid = null
					}
				})

				// Establish intent-to-play BEFORE the (possibly long) download so a pause() that
				// lands during it flips this to false and is honored by the guard below.
				this.intendPlaying = true

				this.clearTrackEndWatchdog()
				this.silenceOutgoing()

				// The lock screen shows the target (cached tags if any) while it loads.
				if (this.lockScreenActive) {
					this.updateLockScreen({
						item: entry,
						metadata: cachedAudioMetadataQueryGet(uuid) ?? null,
						generation
					}).catch(e =>
						logger.error("audio", "lock screen update failed", {
							uuid,
							error: e
						})
					)
				}

				this.refreshTransferPreset()

				this.pendingLoadLog = {
					generation,
					uuid,
					ext: extnameOf(entry.item.data.decryptedMeta?.name ?? "")
						.slice(1)
						.toLowerCase(),
					sizeBytes: Number(entry.item.data.size),
					trigger,
					startedAt: Date.now(),
					inflightAudioDownloads: audioCache.inflightLoads,
					stats: null,
					replacedAt: null
				}

				this.armLoadingStuckTimer(generation)

				let result: AudioLoadResult

				try {
					result = await loadPromise
				} catch (e) {
					if (generation !== this.loadGeneration || controller.signal.aborted) {
						this.finishLoadLog("superseded", generation)

						return
					}

					this.finishLoadLog("error", generation)

					// Nothing to play: stop the muted outgoing track and show paused.
					if (!keepSilentOnFailure) {
						this.intendPlaying = false
						this.nativePause()
					}

					throw e
				}

				const { audio, metadata, stats } = result

				if (this.pendingLoadLog?.generation === generation) {
					this.pendingLoadLog.stats = stats
				}

				// The sidecar now exists: list rows and the now-playing display pick it up without a disk read.
				cachedAudioMetadataQuerySet({
					uuid,
					metadata
				})

				if (generation !== this.loadGeneration) {
					this.finishLoadLog("superseded", generation)

					return
				}

				// Clear any pending watchdog from the outgoing track before swapping sources;
				// the incoming track re-arms it from its own status updates.
				this.clearTrackEndWatchdog()

				const source = {
					uri: audio.uri,
					name: metadata?.title ?? driveItemName(entry.item)
				}

				// The user paused during the download: a pause issued mid-load is honored. The target
				// is still loaded, paused, so the lock screen, a remote play and the in-app resume all act on it.
				if (!this.intendPlaying) {
					this.finishLoadLog("pausedBail", generation)
					this.nativePause()
					this.replaceSource(source, entry)
					this.updateLockScreen({
						item: entry,
						metadata,
						generation
					}).catch(e =>
						logger.error("audio", "lock screen update failed", {
							uuid,
							error: e
						})
					)

					return
				}

				this.replaceSource(source, entry)

				// No seekTo(0) here on purpose: a freshly-replaced AVPlayerItem is already at
				// time 0, and the previous `await seekTo(0)` opened a gap between replace() and
				// play() that could lose the end-of-track observer on very short tracks. Keeping
				// replace()/play() in one synchronous tick avoids that race. intendPlaying was set
				// before the download and re-checked after it, so it is still true here.
				this.nativePlay()

				// Until its first playing status the old player state says nothing about this track.
				this.setPendingStart(true)

				if (this.pendingLoadLog?.generation === generation) {
					this.pendingLoadLog.replacedAt = Date.now()
				}

				this.updateLockScreen({
					item: entry,
					metadata,
					generation
				}).catch(e =>
					logger.error("audio", "lock screen update failed", {
						uuid,
						error: e
					})
				)

				// Pre-stage the next track so that when this one ends, loadAndPlay resolves from
				// disk in a single tick instead of awaiting a download mid-gap. A long inter-track
				// gap lets iOS deactivate the audio session and suspend the app in the background,
				// which is the main reason auto-advance stalls there. Best-effort.
				this.prefetchNextTrack(generation).catch(() => {})
			},
			{
				throw: true
			}
		)
	}

	// Swaps the player to `entry`, unmuting first so the new track is never silent.
	private replaceSource(source: { uri: string; name: string }, entry: QueueItem): void {
		this.player.replace(source)

		// After replace: on iOS the loop setter emits a status, which must describe the new item (still
		// muted, so the played check skips it), not the old one. Unmuting last makes every unmuted status
		// the new item's.
		if (this.silenced) {
			this.player.loop = false
			this.player.muted = false
			this.silenced = false
		}

		this.setPlayerItem(entry)
	}

	// While a load runs, the outgoing track keeps playing muted and looping instead of pausing: a pause
	// deactivates the iOS audio session (a locked phone may then suspend before the new track starts) and
	// releases Android audio focus (the app we interrupted resumes). Looping keeps it from ending mid-load.
	private silenceOutgoing(): void {
		if (this.playerItem === null) {
			return
		}

		// Each load starts the command bookkeeping afresh, so a lost confirmation can't block mirroring.
		this.expectedNativePlaying = null

		this.muteOutgoing()

		if (!this.player.playing) {
			const status = this.lastStatus

			// An ended track only restarts from the top (Android stays ENDED on play).
			if (status && this.statusAtEnd(status)) {
				this.player.seekTo(0).catch(() => {})
			}

			this.nativePlay()
		}
	}

	private muteOutgoing(): void {
		if (this.playerItem === null || this.silenced) {
			return
		}

		this.player.muted = true
		this.player.loop = true
		this.silenced = true
	}

	// Our own play/pause, so the status mirror can tell them from remote (lock screen, headset, car) commands.
	private nativePlay(): void {
		this.expectedNativePlaying = this.player.playing ? null : true
		this.lastNativeCommandAt = Date.now()
		this.player.play()
	}

	private nativePause(): void {
		this.expectedNativePlaying = this.player.playing ? false : null
		this.lastNativeCommandAt = Date.now()
		this.player.pause()
	}

	// Remote play/pause (lock screen, notification, headset, car) and system pauses (calls, unplugged
	// headphones) act natively on the player and reach JS only as status changes: mirror them into the intent.
	private mirrorNativePlayback(status: AudioStatus): void {
		if (typeof status.playing !== "boolean") {
			return
		}

		// Ticks of an already-playing player are not commands; only a start is.
		const started = status.playing && !this.lastStatusPlaying

		this.lastStatusPlaying = status.playing

		if (this.expectedNativePlaying !== null) {
			// Our own command, or a status emitted before it landed.
			if (status.playing === this.expectedNativePlaying) {
				this.expectedNativePlaying = null
			}

			return
		}

		// Only a definite pause counts: iOS reports playing false while waiting or buffering (also at a loop wrap).
		const definitePause = !status.playing && status.timeControlStatus === "paused" && !status.isBuffering

		if (this.silenced) {
			if (this.state.loading) {
				// A remote pause bails the load to paused; a remote play restores the intent. Muted either way.
				if (status.playing) {
					this.intendPlaying = true
				} else if (definitePause) {
					this.intendPlaying = false
				}

				return
			}

			// A remote play on the stale muted item (after a failed load or stop): load the current track,
			// still muted until it is swapped in. Our own commands' late statuses are not remote.
			if (started && Date.now() - this.lastNativeCommandAt > OWN_COMMAND_SETTLE_MS) {
				this.resume("remote")
			}

			return
		}

		// The current track, unmuted: a native pause or resume. Natural ends stay with end detection.
		if (!this.holdsCurrent() || status.mute === true || status.didJustFinish || this.statusAtEnd(status)) {
			return
		}

		if (status.playing && !this.intendPlaying) {
			this.intendPlaying = true

			this.rearmTrackEnd()
		} else if (definitePause && this.intendPlaying) {
			this.intendPlaying = false

			this.clearTrackEndWatchdog()
		} else if (!this.intendPlaying && Number.isFinite(status.duration) && status.duration > 0) {
			// Sought natively while stopped.
			this.rearmTrackEnd(status.currentTime)
		}
	}

	private statusAtEnd(status: AudioStatus): boolean {
		return Number.isFinite(status.duration) && status.duration > 0 && status.currentTime >= status.duration - TRACK_END_STATUS_EPSILON_S
	}

	// Cancels the in-flight load and prefetch without starting another. `keepUuid` keeps a load or prefetch
	// of that track running for the play() that follows (replaceQueue onto the loading track).
	private supersedeLoad(outcome: LoadOutcome, keepUuid?: string): void {
		this.loadGeneration++
		this.trackEndHandledGeneration = this.loadGeneration
		this.endedAt = null

		if (keepUuid === undefined || this.loadUuid !== keepUuid) {
			this.loadAbort?.abort()
			this.loadAbort = null
			this.loadUuid = null
		}

		if (keepUuid === undefined || this.prefetchUuid !== keepUuid) {
			this.abortPrefetch()
		}

		this.finishLoadLog(outcome)
		this.setPendingStart(false)
		this.clearLoadingStuckTimer()

		if (this.state.loading) {
			this.state.loading = false
		}
	}

	private abortPrefetch(): void {
		this.prefetchAbort?.abort()
		this.prefetchAbort = null
		this.prefetchUuid = null
	}

	private setPlayerItem(item: QueueItem | null): void {
		this.playerItem = item

		this.syncHoldsCurrent()
	}

	private setPendingStart(value: boolean): void {
		if (this.pendingStart === value) {
			return
		}

		this.pendingStart = value

		if (!value && !this.state.loading) {
			this.clearLoadingStuckTimer()
		}

		this.syncHoldsCurrent()
	}

	// Whether the player holds the current queue item and has started it: only then do its position,
	// duration and playing state describe what the UI shows.
	public holdsCurrent(): boolean {
		return !this.state.loading && !this.pendingStart && this.playerItem !== null && this.playerItem === this.state.queue[this.state.position]
	}

	private syncHoldsCurrent(): void {
		const next = this.holdsCurrent()

		if (next !== this.holdsCurrentValue) {
			this.holdsCurrentValue = next

			events.emit("audioHoldsCurrent", next)
		}
	}

	private refreshTransferPreset(): void {
		secureStore
			.get<unknown>(TRANSFER_PERFORMANCE_PRESET_SECURE_STORE_KEY)
			.then(value => {
				this.transferPreset = normalizeTransferChoice(value)
			})
			.catch(() => {})
	}

	// Bounds both the load and the wait for the new track's first playing status.
	private armLoadingStuckTimer(generation: number): void {
		this.clearLoadingStuckTimer()

		this.loadingStuckTimer = setTimeout(() => {
			this.loadingStuckTimer = null

			const pending = this.pendingLoadLog

			if (generation !== this.loadGeneration || !(this.state.loading || this.pendingStart) || pending?.generation !== generation) {
				return
			}

			logger.warn("audio", "track load still pending", {
				gen: generation,
				uuid: pending.uuid,
				ext: pending.ext,
				sizeBytes: pending.sizeBytes,
				trigger: pending.trigger,
				replaced: pending.replacedAt !== null,
				elapsedMs: Date.now() - pending.startedAt,
				inflightAudioDownloads: audioCache.inflightLoads
			})

			this.setPendingStart(false)
		}, LOADING_STUCK_WARN_MS)
	}

	private clearLoadingStuckTimer(): void {
		if (this.loadingStuckTimer !== null) {
			clearTimeout(this.loadingStuckTimer)

			this.loadingStuckTimer = null
		}
	}

	// Writes the pending load record once. `generation` scopes it to a specific load; omitted = whatever is pending.
	private finishLoadLog(outcome: LoadOutcome, generation?: number): void {
		const pending = this.pendingLoadLog

		if (!pending || (generation !== undefined && pending.generation !== generation)) {
			return
		}

		this.pendingLoadLog = null

		const now = Date.now()
		const totalMs = now - pending.startedAt
		const record = {
			gen: pending.generation,
			uuid: pending.uuid,
			ext: pending.ext,
			sizeBytes: pending.sizeBytes,
			trigger: pending.trigger,
			cacheHit: pending.stats?.cacheHit ?? null,
			mutexWaitMs: pending.stats?.mutexWaitMs ?? null,
			downloadMs: pending.stats?.downloadMs ?? null,
			parseWaitMs: pending.stats?.parseWaitMs ?? null,
			parseMs: pending.stats?.parseMs ?? null,
			coverMs: pending.stats?.coverMs ?? null,
			replaceToPlayingMs: outcome === "played" && pending.replacedAt !== null ? now - pending.replacedAt : null,
			totalMs,
			outcome,
			inflightAudioDownloads: pending.inflightAudioDownloads,
			transferPreset: this.transferPreset
		}

		if (totalMs > SLOW_LOAD_WARN_MS) {
			logger.warn("audio", "slow track load", record)
		} else {
			logger.info("audio", "track load", record)
		}
	}

	private async updateLockScreen({
		item,
		metadata,
		generation
	}: {
		item: QueueItem
		metadata: Metadata
		generation: number
	}): Promise<void> {
		// iOS: fall back to a bundled placeholder when the track has no embedded cover art,
		// otherwise it keeps showing the previous track's artwork (it never clears a
		// now-playing key that isn't overwritten). Android clears the artwork on a missing URL,
		// and in release builds the asset resolves to a bare drawable name that expo-audio's
		// URL field rejects, which failed the whole metadata update.
		const sequence = ++this.lockScreenSequence
		const artworkUrl = metadata?.pictureUri ?? (Platform.OS === "ios" ? await this.getPlaceholderArtworkUri() : undefined)

		// Resolving the placeholder is async on first use; bail if a newer load or a newer update (the
		// loaded track's, after its loading placeholder) has since run, so we don't overwrite it.
		if (generation !== this.loadGeneration || sequence !== this.lockScreenSequence) {
			return
		}

		const lockScreenMetadata = {
			title: metadata?.title ?? driveItemName(item.item),
			artist: metadata?.artist ?? undefined,
			albumTitle: metadata?.album ?? undefined,
			artworkUrl: artworkUrl ?? undefined
		}

		// Metadata-only updates once active — NEVER a repeat setActiveForLockScreen per track.
		// On Android that call releases and rebuilds the MediaSession; System UI strips a
		// released session's notification controls asynchronously, and losing that race leaves
		// the media notification without its seekbar and play/pause button until the next
		// player-state-driven repost. The metadata path updates the live session in place.
		if (this.lockScreenActive) {
			this.player.updateLockScreenMetadata(lockScreenMetadata)

			return
		}

		this.player.setActiveForLockScreen(true, lockScreenMetadata, {
			// iOS gives the two Now Playing side-button slots to the 10s skip-interval
			// commands when they're enabled, hiding previous/next track. Disable them on
			// iOS so prev/next show; keep them on Android where they coexist in the
			// notification with prev/next.
			showSeekBackward: false,
			showSeekForward: false
		})

		this.lockScreenActive = true
	}

	private clearTrackEndWatchdog(): void {
		if (this.trackEndWatchdog !== null) {
			clearTimeout(this.trackEndWatchdog)

			this.trackEndWatchdog = null
		}
	}

	private scheduleTrackEndWatchdog(generation: number, delayMs: number): void {
		this.clearTrackEndWatchdog()

		this.trackEndWatchdog = setTimeout(() => {
			this.onTrackEndWatchdogFired(generation)
		}, delayMs)
	}

	private maybeArmTrackEndWatchdog(status: AudioStatus): void {
		if (!this.intendPlaying || !status.isLoaded || !Number.isFinite(status.duration) || status.duration <= 0) {
			return
		}

		// A real status update means playback is progressing — reset the stall recovery counter.
		this.watchdogStalls = 0

		const remainingMs = Math.max(0, (status.duration - status.currentTime) * 1000)

		this.scheduleTrackEndWatchdog(this.loadGeneration, remainingMs + TRACK_END_WATCHDOG_BUFFER_MS)
	}

	private onTrackEndWatchdogFired(generation: number): void {
		this.trackEndWatchdog = null

		if (generation !== this.loadGeneration) {
			return
		}

		const duration = this.player.duration
		const currentTime = this.player.currentTime

		// Duration not known yet (still loading/buffering). Keep polling while we intend to play
		// rather than dead-ending — giving up here would strand the track with no advance.
		if (!Number.isFinite(duration) || duration <= 0) {
			if (!this.intendPlaying) {
				return
			}

			this.scheduleTrackEndWatchdog(generation, TRACK_END_WATCHDOG_BUFFER_MS)

			return
		}

		// Short of the reported end. Either the track is still playing/buffering (wait it out), or
		// playback has STOPPED below the reported duration because that duration over-estimates the
		// real end — in which case currentTime plateaus and we'd otherwise re-arm forever. Advance
		// after a few stalled fires once the player has stopped; a still-playing track is never skipped.
		if (currentTime < duration - TRACK_END_WATCHDOG_EPSILON_S) {
			if (!this.intendPlaying) {
				return
			}

			if (!this.player.playing) {
				this.watchdogStalls++

				if (this.watchdogStalls >= TRACK_END_WATCHDOG_MAX_STALLS) {
					this.fireTrackEnd()

					return
				}
			}

			const remainingMs = Math.max(0, (duration - currentTime) * 1000)

			this.scheduleTrackEndWatchdog(generation, remainingMs + TRACK_END_WATCHDOG_BUFFER_MS)

			return
		}

		// Reached the end but didJustFinish never arrived — advance the queue.
		this.fireTrackEnd()
	}

	private statusIndicatesTrackEnded(status: AudioStatus): boolean {
		// Background-safe fallback for a dropped didJustFinish: a loaded track that has stopped
		// playing at/after its reported end has finished. Rides the native status stream (which
		// fires in the background) rather than the JS-timer watchdog (which does not). The
		// per-generation dedupe in handleTrackEnd keeps this from double-advancing alongside a
		// real didJustFinish. `currentTime > 0` rules out a freshly-replaced (time 0) track.
		return (
			this.intendPlaying &&
			status.isLoaded &&
			!status.playing &&
			Number.isFinite(status.duration) &&
			status.duration > 0 &&
			status.currentTime > 0 &&
			status.currentTime >= status.duration - TRACK_END_STATUS_EPSILON_S
		)
	}

	private reconcileOnForeground(): void {
		// A track that finished while the app was backgrounded may not have advanced (frozen
		// watchdog + dropped didJustFinish). The instant we're foregrounded, recover by advancing
		// if the current track has ended while we still intend to play. Skip while a load is in
		// flight — a suspended loadAndPlay await may be resuming and would otherwise double-advance.
		if (!this.intendPlaying || this.state.loading || this.state.queue.length === 0) {
			return
		}

		const duration = this.player.duration
		const currentTime = this.player.currentTime

		if (!Number.isFinite(duration) || duration <= 0) {
			return
		}

		// Still playing, or paused mid-track — nothing to recover.
		if (this.player.playing || currentTime < duration - TRACK_END_STATUS_EPSILON_S) {
			return
		}

		this.fireTrackEnd()
	}

	private peekNextPlayIndex(shuffle: boolean, loopMode: LoopMode): number | null {
		// The queue index that WILL play after the current track ends, past those bound to be passed over,
		// computed without mutating any playback state. Returns null when there is nothing worth
		// prefetching: an empty queue, track-loop (same track, already cached), the end of a non-looping
		// queue, or a shuffle wrap (loop reshuffles unpredictably, so the next track can't be known here).
		if (this.state.queue.length === 0 || loopMode === "track") {
			return null
		}

		if (shuffle && this.shuffleOrder.length !== this.state.queue.length) {
			return null
		}

		const upcoming = this.restOfPass(shuffle)

		if (!shuffle && loopMode === "queue") {
			for (let index = 0; index <= this.state.position; index++) {
				upcoming.push(index)
			}
		}

		return (
			upcoming.find(index => {
				const entry = this.state.queue[index]

				return entry !== undefined && !this.failedUuids.has(entry.item.data.uuid) && !isUndecodable(entry.item)
			}) ?? null
		)
	}

	private async prefetchNextTrack(generation: number): Promise<void> {
		try {
			const shuffle = await this.isShuffleEnabled()
			const loopMode = await this.getLoopMode()

			// A newer load started meanwhile; it prefetches its own next track.
			if (generation !== this.loadGeneration) {
				return
			}

			const index = this.peekNextPlayIndex(shuffle, loopMode)

			if (index === null) {
				return
			}

			const entry = this.state.queue[index]

			if (!entry || entry.item.data.undecryptable) {
				return
			}

			// Already fetching this track (the current one was only reloaded): keep it.
			if (this.prefetchAbort !== null && this.prefetchUuid === entry.item.data.uuid) {
				return
			}

			// Only the most recent upcoming track matters — abort any in-flight prefetch.
			this.abortPrefetch()

			const abort = new AbortController()

			this.prefetchAbort = abort
			this.prefetchUuid = entry.item.data.uuid

			try {
				const { metadata } = await audioCache.get({
					item: {
						type: "drive",
						data: entry.item
					},
					signal: abort.signal
				})

				cachedAudioMetadataQuerySet({
					uuid: entry.item.data.uuid,
					metadata
				})
			} finally {
				if (this.prefetchAbort === abort) {
					this.prefetchAbort = null
					this.prefetchUuid = null
				}
			}
		} catch {
			// Best-effort: a failed or aborted prefetch must never disrupt current playback.
		}
	}

	private async getPlaceholderArtworkUri(): Promise<string | undefined> {
		if (this.placeholderArtworkUri !== null) {
			return this.placeholderArtworkUri
		}

		const result = await run(async () => {
			const asset = Asset.fromModule(require("@/assets/images/icon-light.png"))

			if (!asset.localUri) {
				await asset.downloadAsync()
			}

			return asset.localUri
		})

		if (!result.success) {
			logger.error("audio", "failed to resolve placeholder artwork asset", {
				error: result.error
			})

			return undefined
		}

		this.placeholderArtworkUri = result.data ?? null

		return this.placeholderArtworkUri ?? undefined
	}

	public async addToQueue({ item, position = "end" }: { item: QueueItem; position?: "start" | "end" }): Promise<boolean> {
		if (item.item.data.undecryptable) {
			return false
		}

		if (position === "end") {
			return (await this.appendToQueue([item]))[0] ?? false
		}

		const shuffle = await this.isShuffleEnabled()

		this.state.queue = [item, ...this.state.queue]

		if (this.state.queue.length > 1) {
			this.state.position++
		}

		if (shuffle) {
			// Existing entries pointed to old indices — bump each by 1, then add new index 0 at the end.
			if (this.shuffleOrder.length + 1 === this.state.queue.length) {
				this.shuffleOrder = [...this.shuffleOrder.map(i => i + 1), 0]
			} else {
				this.reshuffleFrom(this.state.position)
			}
		}

		return true
	}

	/**
	 * Appends items to the end of the queue with a single queue emit. Per-item results match
	 * addToQueue: false for an undecryptable item, which is skipped.
	 */
	public async appendToQueue(items: QueueItem[]): Promise<boolean[]> {
		const results = items.map(i => !i.item.data.undecryptable)

		// Nothing to append: no shuffle read and no emit, as with individual undecryptable adds.
		if (!results.includes(true)) {
			return results
		}

		const shuffleEnabled = await this.isShuffleEnabled()
		const queue = this.state.queue.slice()

		if (shuffleEnabled) {
			// Spliced in place below.
			this.shuffleOrder = this.shuffleOrder.slice()
		}

		for (const item of items) {
			if (item.item.data.undecryptable) {
				continue
			}

			const newIdx = queue.length

			queue.push(item)

			if (!shuffleEnabled) {
				continue
			}

			if (this.shuffleOrder.length === newIdx) {
				// Insert at a uniformly random slot strictly after the current shufflePosition so the
				// new track is reachable within the remaining shuffle pass.
				const insertAt = this.shufflePosition + 1 + Math.floor(Math.random() * (this.shuffleOrder.length - this.shufflePosition))

				this.shuffleOrder.splice(insertAt, 0, newIdx)
			} else {
				this.reshuffleFrom(this.state.position, queue.length)
			}
		}

		this.state.queue = queue

		return results
	}

	public async replaceQueue({
		items,
		startingPosition = 0
	}: {
		items: QueueItem[]
		startingPosition?: number
	}): Promise<{ droppedUndecryptable: boolean }> {
		// Synchronously supersede the outgoing track's end-handling BEFORE any await. replaceQueue
		// swaps the queue/position but does NOT load — the caller's subsequent play() does. Without this,
		// the outgoing track's didJustFinish (firing during the await below) would run handleTrackEnd
		// against the NEW queue and over-advance past the position just set. Bumping the generation AND
		// marking it handled makes any in-flight or about-to-fire handleTrackEnd bail; intendPlaying=false
		// + clearing the watchdog avoid a stray resume/fire in the gap before the caller's play().
		const droppedBeforePosition = items.slice(0, startingPosition).filter(i => i.item.data.undecryptable).length
		const filteredItems = items.filter(i => !i.item.data.undecryptable)
		const adjustedPosition =
			filteredItems.length === 0 ? 0 : Math.max(0, Math.min(filteredItems.length - 1, startingPosition - droppedBeforePosition))
		const droppedUndecryptable = items.length > filteredItems.length

		// An in-flight load or prefetch of the new current track keeps running for the caller's play(),
		// which joins it; anything else is aborted and `loading` cleared, even if no play() follows.
		this.supersedeLoad("superseded", filteredItems[adjustedPosition]?.item.data.uuid)
		this.intendPlaying = false
		this.clearTrackEndWatchdog()

		// The outgoing track goes silent now; an empty queue stops it.
		if (filteredItems.length === 0) {
			this.nativePause()
		} else {
			this.muteOutgoing()
		}

		this.state.queue = filteredItems
		this.state.position = adjustedPosition

		let shuffle: boolean

		try {
			shuffle = await this.isShuffleEnabled()
		} catch (e) {
			// No play() follows: don't leave the muted track running.
			this.nativePause()

			throw e
		}

		if (shuffle && filteredItems.length > 0) {
			this.reshuffleFrom(adjustedPosition)
		} else {
			this.clearShuffle()
		}

		return {
			droppedUndecryptable
		}
	}

	public async clearQueue(): Promise<void> {
		await this.stop()

		this.state.queue = []
		this.state.position = 0
		this.clearShuffle()
		// Nothing is loaded anymore — don't let consumers hydrate from the cleared track's status.
		this.lastStatus = null
	}

	public async play(trigger: LoadTrigger = "tap"): Promise<void> {
		if (this.state.queue.length > 0) {
			await this.startAt(this.state.position, trigger)
		}
	}

	public pause(): void {
		this.intendPlaying = false

		this.clearTrackEndWatchdog()

		if (this.pendingLoadLog && this.pendingLoadLog.replacedAt !== null) {
			this.finishLoadLog("pausedBeforePlaying")
		}

		this.setPendingStart(false)
		this.nativePause()
	}

	public resume(trigger: LoadTrigger = "restore"): void {
		if (this.state.queue.length === 0) {
			return
		}

		this.unplayedInRow = 0

		// Paused during a load: the in-flight load plays once it is ready; the muted outgoing track runs
		// again meanwhile, keeping the session and focus.
		if (this.state.loading) {
			this.intendPlaying = true

			if (this.silenced && !this.player.playing) {
				this.nativePlay()
			}

			return
		}

		// A finished queue parks at the end of its last track with that load's end already
		// consumed: plain play() would stay parked at currentTime≈duration, and any re-fired
		// end event is deduped per generation. Reload the current track from the start instead
		// (loadAndPlay bumps the generation, so end-detection re-arms). Same when the player still
		// holds another track (a load that bailed on pause, or a replaced queue).
		if (
			this.trackEndHandledGeneration === this.loadGeneration ||
			this.silenced ||
			this.playerItem !== this.state.queue[this.state.position]
		) {
			this.startAt(this.state.position, trigger).catch(e =>
				logger.error("audio", "loadAndPlay failed from resume", {
					position: this.state.position,
					uuid: this.state.queue[this.state.position]?.item.data.uuid,
					error: e
				})
			)

			return
		}

		this.intendPlaying = true

		this.nativePlay()
	}

	public async next(trigger: LoadTrigger = "next"): Promise<void> {
		if (await this.advance(1)) {
			await this.startAt(this.state.position, trigger)

			return
		}

		const loopMode = await this.getLoopMode()

		if (loopMode === "queue" && this.state.queue.length > 0) {
			await this.wrapToStart()
			await this.startAt(this.state.position, trigger)
		}
	}

	public async previous(trigger: LoadTrigger = "prev"): Promise<void> {
		// Unless the player holds the current item, its position says nothing about it: always step back.
		const holdsCurrent = this.holdsCurrent()

		// If more than 3 seconds in, restart the current track instead of going back.
		// Guard against NaN/undefined currentTime (e.g. before playback has started).
		if (holdsCurrent && Number.isFinite(this.player.currentTime) && this.player.currentTime > 3) {
			await this.player.seekTo(0)

			return
		}

		if (await this.advance(-1)) {
			await this.startAt(this.state.position, trigger)

			return
		}

		const loopMode = await this.getLoopMode()

		if (loopMode === "queue" && this.state.queue.length > 0) {
			await this.wrapToEnd()
			await this.startAt(this.state.position, trigger)

			return
		}

		if (holdsCurrent) {
			await this.player.seekTo(0)
		}
	}

	public async seek(seconds: number): Promise<void> {
		// A seek would hit the outgoing track.
		if (!this.holdsCurrent()) {
			return
		}

		if (!this.intendPlaying) {
			this.rearmTrackEnd(seconds)
		}

		await this.player.seekTo(seconds)
	}

	public async stop(): Promise<void> {
		this.supersedeLoad("stopped")
		this.passedOver.clear()

		this.intendPlaying = false

		this.clearTrackEndWatchdog()

		this.nativePause()

		await this.player.seekTo(0)

		this.player.clearLockScreenControls()
		this.lockScreenActive = false
	}

	public async skipTo(index: number): Promise<void> {
		if (index < 0 || index >= this.state.queue.length) {
			return
		}

		this.state.position = index

		const shuffle = await this.isShuffleEnabled()

		if (shuffle) {
			const shufIdx = this.shuffleOrder.indexOf(index)

			if (shufIdx !== -1) {
				this.shufflePosition = shufIdx
			} else {
				// Stale order — regenerate with this index first so playback continues from here.
				this.reshuffleFrom(index)
			}
		}

		await this.startAt(index, "tap")
	}

	public async setLoopMode(mode: LoopMode): Promise<void> {
		await secureStore.set(this.loopModeKey, mode)
	}

	public async setShuffleEnabled(enabled: boolean): Promise<void> {
		await secureStore.set(this.shuffleEnabledKey, enabled)

		if (enabled) {
			this.reshuffleFrom(this.state.position)
		} else {
			this.clearShuffle()
		}
	}

	public getQueue() {
		return this.state.queue
	}

	public getPosition() {
		return this.state.position
	}

	public getLoading() {
		return this.state.loading
	}

	public getIntendPlaying(): boolean {
		return this.intendPlaying
	}

	public getStatus(): AudioStatus | null {
		return this.lastStatus
	}

	public async getPlaylistsDirectory(signal?: AbortSignal): Promise<Dir> {
		return await ensureDotFilenSubdirectory(DOT_FILEN_SUBDIRS.playlists, signal)
	}

	private playlistFileToDriveItem(file: PlaylistFile, now: number): DriveItemFileExtracted {
		const meta = {
			name: file.name,
			mime: file.mime,
			created: undefined,
			modified: BigInt(now),
			hash: undefined,
			size: BigInt(file.size),
			key: file.key,
			version: file.version
		}

		const item: DriveItemFileExtracted = {
			type: "file",
			data: {
				uuid: file.uuid,
				// PlaylistFile is the on-drive playlist format and stores no whole-life id, so a
				// track rebuilt from it cannot be the target of a drive operation (the SDK rejects that
				// with ErrorKind.MissingStableUuid). The track's own menu only plays it or moves it
				// between playlists, and usePlaylists.query seeds this into the shared uuid cache ONLY
				// where nothing is cached yet — so it can never displace a real, mutable listing item.
				stableUuid: undefined,
				meta: new FileMeta.Decoded(meta),
				parent: new ParentUuid.Uuid(file.uuid),
				size: BigInt(file.size),
				favorited: false,
				region: file.region,
				bucket: file.bucket,
				timestamp: BigInt(now),
				chunks: BigInt(file.chunks),
				// PlaylistFile (the on-drive playlist JSON) carries no SDK flag, and the SDK never
				// thumbnails audio, so the veto is the correct value — not a placeholder.
				canMakeThumbnail: false,
				decryptedMeta: meta,
				undecryptable: false
			}
		}

		return item
	}

	private playlistFileWithItem(file: PlaylistFile, now: number): PlaylistFile & { item: DriveItemFileExtracted } {
		return {
			...file,
			item: this.playlistFileToDriveItem(file, now)
		}
	}

	private parsePlaylistBytes(bytes: ArrayBuffer): Playlist | null {
		let parsed: unknown

		try {
			parsed = JSON.parse(Buffer.from(bytes).toString("utf-8"))
		} catch {
			return null
		}

		return parsePlaylist(parsed)
	}

	// null: the file's bytes are no playlist.
	private async downloadPlaylistFile(file: File, signal?: AbortSignal): Promise<Playlist | null> {
		const { authedSdkClient } = await auth.getSdkClients()
		// The wrapped abort handle (uniffi, no GC) is freed in finally.
		const wrappedAbortSignal = signal ? wrapAbortSignalForSdk(signal) : undefined

		try {
			// The user waits on it: ahead of bulk transfers, outside the files-at-once cap.
			const bytes = await authedSdkClient.downloadFileToBytes(
				new AnyFile.File(file),
				{
					abortSignal: wrappedAbortSignal,
					pauseSignal: undefined,
					interactive: true
				},
				toSignalOpts(signal)
			)

			const parsed = this.parsePlaylistBytes(bytes)

			if (!parsed) {
				logger.warn("audio", "playlist file failed to parse", { uuid: file.uuid })
			}

			return parsed
		} finally {
			disposeSdkAbortSignal(wrappedAbortSignal)
		}
	}

	private async findPlaylistFile(uuid: string, signal?: AbortSignal): Promise<File | undefined> {
		const { authedSdkClient } = await auth.getSdkClients()
		const playlistsDir = await this.getPlaylistsDirectory(signal)
		// Built once instead of per candidate file: the template concat + toLowerCase + trim are pure.
		const playlistFileName = `${uuid}.json`.toLowerCase().trim()
		const { files } = await authedSdkClient.listDir(new AnyNormalDir.Dir(playlistsDir), toSignalOpts(signal))

		return files.find(f => f.meta.tag === FileMeta_Tags.Decoded && f.meta.inner[0].name.toLowerCase().trim() === playlistFileName)
	}

	// In place of the playlist's earlier file, which the new one replaced.
	private rememberPlaylistFile(fileUuid: string, playlist: Playlist): void {
		for (const [knownUuid, known] of this.parsedPlaylistFiles) {
			if (known?.uuid === playlist.uuid) {
				this.parsedPlaylistFiles.delete(knownUuid)
			}
		}

		this.parsedPlaylistFiles.set(fileUuid, playlist)
	}

	private showPlaylist(playlist: Playlist): void {
		const now = Date.now()
		const playlistWithItems = {
			...playlist,
			files: playlist.files.map(file => this.playlistFileWithItem(file, now))
		}

		playlistsQueryUpdate({
			updater: prev => [...prev.filter(p => p.uuid !== playlist.uuid), playlistWithItems]
		})
	}

	private async trackExists(uuid: string, signal?: AbortSignal): Promise<boolean> {
		if (isTrackFound(uuid)) {
			return true
		}

		const { authedSdkClient } = await auth.getSdkClients()
		const settle = beginTrackCheck(uuid)

		try {
			const exists = Boolean(await authedSdkClient.getFileOptional(uuid, toSignalOpts(signal)))

			settle(exists)

			return exists
		} catch (e) {
			// A transient getFileOptional error is NOT a definitive not-found. Keep the track
			// (present-unknown) rather than dropping it or feeding the cleanup deletion path — only an
			// explicit not-found (undefined) removes it.
			logger.warn("audio", "getFileOptional failed for playlist track; keeping it", {
				uuid,
				error: e
			})

			return true
		}
	}

	public async getPlaylists(signal?: AbortSignal): Promise<PlaylistWithItems[]> {
		const patchedSinceRead = playlistPatchedSinceNow()
		const { authedSdkClient } = await auth.getSdkClients()
		const playlistsDir = await this.getPlaylistsDirectory(signal)
		const playlists = await authedSdkClient.listDir(
			new AnyNormalDir.Dir(playlistsDir),
			toSignalOpts(signal)
		)

		// One existence check per track uuid per read: a track shared by several playlists costs one request.
		const existence = new Map<string, Promise<boolean>>()
		const parsedPlaylistFiles = new Map<string, Playlist | null>()

		const parsedPlaylists = await Promise.all(
			playlists.files.map(async file => {
				// Isolate each playlist. A transient SDK error (network/decrypt/rate-limit) on one
				// playlist's download must NOT reject Promise.all and collapse the WHOLE playlists screen —
				// skip just this one and keep the rest.
				try {
					const known = this.parsedPlaylistFiles.get(file.uuid)
					const result = known === undefined ? await this.downloadPlaylistFile(file, signal) : known

					parsedPlaylistFiles.set(file.uuid, result)

					if (!result) {
						return null
					}

					const now = Date.now()
					const nonExistentFileUuids = new Set<string>()

					const filesWithItems = (
						await Promise.all(
							result.files.map(async file => {
								let check = existence.get(file.uuid)

								if (!check) {
									check = this.trackExists(file.uuid, signal)

									existence.set(file.uuid, check)
								}

								if (!(await check)) {
									nonExistentFileUuids.add(file.uuid)

									return null
								}

								return this.playlistFileWithItem(file, now)
							})
						)
					).filter(file => file !== null)

					if (nonExistentFileUuids.size > 0 && !this.playlistCleanupDone.has(result.uuid)) {
						this.playlistCleanupDone.add(result.uuid)

						// Fire-and-forget: don't block the read on cleanup persistence. UI already sees the
						// filtered list via filesWithItems, so a delayed persist is harmless. Under the playlist's
						// write lock like its other writes — the playlistCleanupDone guard already caps this to
						// once per playlist per session, so cleanup uploads stay rare.
						this.rewritePlaylist({
							uuid: result.uuid,
							// The copy this read got, not the cached one: that may be a restored row missing
							// tracks added elsewhere since. Unless the playlist was saved here after the read began,
							// so the cached copy is newer (one with no dead files left skips the upload), or
							// deleted, so it stays deleted.
							next: () => {
								if (!patchedSinceRead(result.uuid)) {
									return pruneDeadTracksShared(result, nonExistentFileUuids)
								}

								const saved = playlistsQueryGet()?.find(p => p.uuid === result.uuid)

								return saved ? pruneDeadTracksShared(saved, nonExistentFileUuids) : null
							},
							signal
						}).catch(e => {
							// Aborted with its read: the next read prunes instead.
							if (signal?.aborted) {
								this.playlistCleanupDone.delete(result.uuid)

								return
							}

							logger.error("audio", "playlist cleanup persist failed", {
								playlistUuid: result.uuid,
								removedCount: nonExistentFileUuids.size,
								error: e
							})
						})
					}

					return {
						...result,
						files: filesWithItems
					}
				} catch (e) {
					// Skip just this playlist on a transient read error; keep the rest.
					logger.warn("audio", "playlist read failed; skipping it", { uuid: file.uuid, error: e })

					return null
				}
			})
		)

		// Only what the listing holds, so replaced files drop out, plus what was saved here since it was made.
		if (!signal?.aborted) {
			for (const [fileUuid, playlist] of this.parsedPlaylistFiles) {
				if (playlist && patchedSinceRead(playlist.uuid)) {
					parsedPlaylistFiles.set(fileUuid, playlist)
				}
			}

			this.parsedPlaylistFiles = parsedPlaylistFiles
		}

		return parsedPlaylists.filter(p => p !== null)
	}

	/**
	 * Serializes every whole-file write to a given playlist, so concurrent edits (rename / add / remove /
	 * reorder / dead-file cleanup) compose instead of clobbering each other's full-file overwrite. `next`
	 * runs under the lock and returns the state to save, or `null` to skip the save entirely (a no-op) so
	 * we never pay an upload for nothing.
	 */
	private async rewritePlaylist({
		uuid,
		next,
		signal
	}: {
		uuid: string
		next: () => Playlist | null | Promise<Playlist | null>
		signal?: AbortSignal
	}): Promise<void> {
		const release = await this.playlistWriteMutexes.acquire(uuid)

		try {
			const playlist = await next()

			if (!playlist) {
				return
			}

			await this.savePlaylist({
				playlist,
				signal
			})
		} finally {
			release()
		}
	}

	/**
	 * Applies a user edit to what the playlist's file holds NOW. The cached list can be hours old (nothing
	 * refreshes it while a playlist is open), and saving an edit of that copy would drop the tracks another
	 * device added since. The file's uuid tells whether it changed, so an edit costs one listing, and a
	 * download only then. A lookup, download or parse that fails is the edit's failure.
	 */
	private async mutatePlaylist({
		playlist,
		mutate,
		signal
	}: {
		playlist: Playlist
		mutate: (current: Playlist) => Playlist | null
		signal?: AbortSignal
	}): Promise<void> {
		await this.rewritePlaylist({
			uuid: playlist.uuid,
			next: async () => {
				const file = await this.findPlaylistFile(playlist.uuid, signal)

				if (!file) {
					// Deleted elsewhere: a save would bring it back.
					playlistsQueryUpdate({
						updater: prev => prev.filter(p => p.uuid !== playlist.uuid)
					})

					throw new Error(i18n.t("playlist_not_found"))
				}

				const known = this.parsedPlaylistFiles.get(file.uuid)
				const stored = known === undefined ? await this.downloadPlaylistFile(file, signal) : known

				if (!stored) {
					throw new Error(i18n.t("error_generic"))
				}

				// The list leaves out tracks gone from the drive, which the file may still hold.
				const current = pruneDeadTracksShared(stored, goneTracks()) ?? stored
				const next = mutate(current)

				if (known === undefined) {
					this.rememberPlaylistFile(file.uuid, stored)

					// Nothing to save, but the list still shows the older copy.
					if (!next) {
						this.showPlaylist(current)
					}
				}

				return next
			},
			signal
		})
	}

	public async savePlaylist({ playlist, signal }: { playlist: Playlist; signal?: AbortSignal }): Promise<void> {
		const { authedSdkClient } = await auth.getSdkClients()
		const playlistsDir = await this.getPlaylistsDirectory(signal)

		// Strip runtime-only `item` fields from playlist files and convert any residual
		// BigInt values to numbers so the stock JSON.stringify doesn't throw when
		// addFilesToPlaylist appends files that carry the DriveItemFileExtracted shape.
		// Plain JSON is deliberate here: playlist files are read back with plain
		// JSON.parse + parsePlaylist validation, never through the envelope serializer.
		const playlistToSerialize = convertBigInts({
			...playlist,
			files: playlist.files.map(({ item: _item, ...rest }: PlaylistFile & { item?: unknown }) => rest)
		})

		// Hoist the wrapped abort handle so its uniffi handles (controller + signal) are freed
		// after the upload settles — an inline wrap here leaked both on every playlist save.
		const wrappedAbortSignal = signal ? wrapAbortSignalForSdk(signal) : undefined

		try {
			const file = await authedSdkClient.uploadFileFromBytes(playlistEncoder.encode(JSON.stringify(playlistToSerialize)).buffer, {
				fileBuilderParams: {
					parent: new AnyNormalDir.Dir(playlistsDir),
					name: `${playlist.uuid}.json`,
					created: BigInt(Date.now()),
					modified: BigInt(Date.now()),
					mime: "application/json",
					noExif: false,
					noExifOverride: false
				},
				managedFuture: {
					abortSignal: wrappedAbortSignal,
					pauseSignal: undefined,
					interactive: undefined
				}
			})

			this.rememberPlaylistFile(file.uuid, playlistToSerialize)
		} finally {
			disposeSdkAbortSignal(wrappedAbortSignal)
		}

		markDirectorySizesStale()
		this.showPlaylist(playlist)
	}

	/**
	 * Appends drive-selected files to a playlist and persists it. Accepts the raw
	 * `selectedItems` payload returned by the drive picker; filters down to decryptable
	 * audio file items that aren't already in the playlist, maps them to playlist file
	 * objects and saves once. Returns the number of files that were actually added.
	 */
	public async addFilesToPlaylist({
		playlist,
		items,
		signal
	}: {
		playlist: Playlist
		items: (
			| {
					type: "driveItem"
					data: DriveItem
			  }
			| {
					type: "root"
					data: AnyNormalDir
			  }
		)[]
		signal?: AbortSignal
	}): Promise<number> {
		// Pre-filter the raw picker payload to decryptable audio file items. These checks are
		// base-independent (they don't depend on the playlist's current contents); the dedup against
		// existing tracks happens inside mutatePlaylist against the FRESHEST copy, so a stale
		// caller snapshot can't reintroduce a track that was concurrently removed.
		const candidates = items
			.filter(
				(
					item
				): item is {
					type: "driveItem"
					data: DriveItemFileExtracted
				} =>
					item.type === "driveItem" &&
					!item.data.data.undecryptable &&
					Boolean(item.data.data.decryptedMeta) &&
					isFileItem(item.data)
			)
			.map(item => item.data)

		// SDK-shaped projection done up front (base-independent — dedup against the FRESHEST copy
		// happens inside the shared addTracksToPlaylist below); `playlist` is a placeholder the shared
		// function always restamps to `current.uuid`.
		const projected = candidates.map(item => ({
			uuid: item.data.uuid,
			name: driveItemName(item),
			mime: item.data.decryptedMeta?.mime ?? "application/octet-stream",
			size: Number(item.data.size),
			bucket: item.data.bucket,
			key: item.data.decryptedMeta?.key ?? "",
			version: item.data.decryptedMeta?.version ? Number(item.data.decryptedMeta?.version) : 0,
			chunks: Number(item.data.chunks),
			region: item.data.region,
			playlist: playlist.uuid,
			item
		}))

		return this.addTracksToPlaylist({
			playlist,
			tracks: projected,
			signal
		})
	}

	/**
	 * Appends already-resolved playlist tracks (drive Track rows / a multi-select snapshot) to a
	 * playlist. Unlike addFilesToPlaylist (which takes the raw drive-picker payload), this takes
	 * playlist-file-shaped entries directly. Dedup runs against the FRESHEST copy and the `playlist`
	 * field is re-stamped to the target so a snapshot built for a different playlist can't leak through.
	 * Returns the number of tracks actually added.
	 */
	public async addTracksToPlaylist({
		playlist,
		tracks,
		signal
	}: {
		playlist: Playlist
		tracks: (PlaylistFile & { item?: DriveItemFileExtracted })[]
		signal?: AbortSignal
	}): Promise<number> {
		if (tracks.length === 0) {
			return 0
		}

		let addedCount = 0

		await this.mutatePlaylist({
			playlist,
			mutate: current => {
				const { next, added } = addTracksToPlaylistShared(current, tracks, Date.now())

				addedCount = added

				return next
			},
			signal
		})

		return addedCount
	}

	/**
	 * Removes the given file UUIDs from a playlist. Filters against the FRESHEST copy so a
	 * stale caller snapshot can't resurrect concurrently-added tracks, and skips the upload entirely
	 * when nothing actually matches.
	 */
	public async removeFilesFromPlaylist({
		playlist,
		uuids,
		signal
	}: {
		playlist: Playlist
		uuids: string[]
		signal?: AbortSignal
	}): Promise<void> {
		if (uuids.length === 0) {
			return
		}

		await this.mutatePlaylist({
			playlist,
			mutate: current => removeTracksFromPlaylistShared(current, uuids, Date.now()),
			signal
		})
	}

	/**
	 * Moves a track to another track's place within a playlist, applied against the FRESHEST order
	 * so rapid sequential reorders compose instead of overwriting the cloud copy with a stale
	 * order. By uuid: an index counts in the list on screen, which the fresh one can differ from. A track
	 * no longer in the playlist skips the save.
	 */
	public async reorderPlaylistFile({
		playlist,
		movedUuid,
		targetUuid,
		signal
	}: {
		playlist: Playlist
		movedUuid: string
		targetUuid: string
		signal?: AbortSignal
	}): Promise<void> {
		if (movedUuid === targetUuid) {
			return
		}

		await this.mutatePlaylist({
			playlist,
			mutate: current => reorderPlaylistTrackShared(current, movedUuid, targetUuid, Date.now()),
			signal
		})
	}

	/**
	 * Persists a playlist under a new name. The prompt and name validation (trim,
	 * empty-name guard) stay in the UI; this only stamps `updated` and saves.
	 */
	public async renamePlaylist({ playlist, name, signal }: { playlist: Playlist; name: string; signal?: AbortSignal }): Promise<void> {
		await this.mutatePlaylist({
			playlist,
			mutate: current => renamePlaylistShared(current, name, Date.now()),
			signal
		})
	}

	public async deletePlaylist({ playlist, signal }: { playlist: Playlist; signal?: AbortSignal }): Promise<void> {
		const release = await this.playlistWriteMutexes.acquire(playlist.uuid)

		try {
			const { authedSdkClient } = await auth.getSdkClients()
			const file = await this.findPlaylistFile(playlist.uuid, signal)

			if (file) {
				await authedSdkClient.deleteFilePermanently(
					file,
					toSignalOpts(signal)
				)

				markDirectorySizesStale()
			}

			playlistsQueryUpdate({
				updater: prev => prev.filter(p => p.uuid !== playlist.uuid)
			})
		} finally {
			release()
		}
	}
}

const audio = new Audio()

export function useAudio() {
	// Seed from the cached status: a paused player emits no events, so a null seed would leave
	// freshly-mounted consumers (toolbar slider position, durations) empty until resume.
	const [status, setStatus] = useState<AudioStatus | null>(audio.getStatus())
	const loading = useAudioLoading()
	const { queueItem } = useAudioQueue()
	const [shuffleEnabled] = useSecureStore<boolean>(audio.shuffleEnabledKey, false)
	const [loopMode] = useSecureStore<LoopMode>(audio.loopModeKey, "none")

	useEffect(() => {
		const subscription = events.subscribe("audioStatus", setStatus)

		return () => {
			subscription.remove()
		}
	}, [])

	return {
		status,
		loading,
		queueItem,
		shuffleEnabled,
		loopMode
	}
}

function subscribeAudioQueue(listener: () => void): () => void {
	const queueSubscription = events.subscribe("audioQueue", listener)
	const positionSubscription = events.subscribe("audioQueuePosition", listener)

	return () => {
		queueSubscription.remove()
		positionSubscription.remove()
	}
}

// Stable reference: queue[position] keeps its identity until the current item actually changes.
function getCurrentQueueItem(): QueueItem | null {
	return audio.getQueue()[audio.getPosition()] ?? null
}

// Consumers re-render only when their selected snapshot changes (Object.is); select must return a primitive or a stable reference.
export function useAudioQueueSelector<T>(select: (current: QueueItem | null) => T): T {
	return useSyncExternalStore(subscribeAudioQueue, () => select(getCurrentQueueItem()))
}

export function useAudioQueue() {
	return {
		queueItem: useAudioQueueSelector(current => current)
	}
}

export function useAudioLoading(): boolean {
	const [loading, setLoading] = useState<boolean>(audio.getLoading())

	useEffect(() => {
		const subscription = events.subscribe("audioLoading", setLoading)

		return () => {
			subscription.remove()
		}
	}, [])

	return loading
}

// What the play/pause control shows: the intent while a track loads (the player still holds the paused
// outgoing track), the player's state otherwise.
export function useAudioShownPlaying(): boolean {
	const playing = useAudioPlaying()
	const holdsCurrent = useAudioHoldsCurrent()
	const [intendPlaying, setIntendPlaying] = useState<boolean>(audio.getIntendPlaying())

	useEffect(() => {
		const subscription = events.subscribe("audioIntendPlaying", setIntendPlaying)

		return () => {
			subscription.remove()
		}
	}, [])

	return holdsCurrent ? playing : intendPlaying
}

// Whether the player holds and has started the current queue item: gates seek, position and duration.
export function useAudioHoldsCurrent(): boolean {
	const [holdsCurrent, setHoldsCurrent] = useState<boolean>(audio.holdsCurrent())

	useEffect(() => {
		const subscription = events.subscribe("audioHoldsCurrent", setHoldsCurrent)

		return () => {
			subscription.remove()
		}
	}, [])

	return holdsCurrent
}

// Boolean state so consumers skip the 1 Hz status ticks during playback (useState bails out on equal values).
export function useAudioPlaying(): boolean {
	const [playing, setPlaying] = useState<boolean>(() => audio.getStatus()?.playing ?? false)

	useEffect(() => {
		const subscription = events.subscribe("audioStatus", status => {
			setPlaying(status.playing)
		})

		return () => {
			subscription.remove()
		}
	}, [])

	return playing
}

// `playlistUuid` scopes the check to one playlist: the same file can live in several
// playlists, and only the row inside the playlist the queue was started from is "current"
// (mirrors PlaylistRow's own playlistUuid comparison). Omitted = match by file alone.
export function useIsCurrentTrack(trackUuid: string, playlistUuid?: string): boolean {
	return useAudioQueueSelector(
		current =>
			!!current && current.item.data.uuid === trackUuid && (playlistUuid === undefined || current.playlistUuid === playlistUuid)
	)
}

export default audio
