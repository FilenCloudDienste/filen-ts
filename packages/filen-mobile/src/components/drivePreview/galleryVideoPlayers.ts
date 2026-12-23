import { createVideoPlayer, type VideoPlayer } from "expo-video"
import { AppState, Platform } from "react-native"
import usePipStore from "@/stores/usePip.store"
import events from "@/lib/events"
import { isHttpProviderUrl, isHttpProviderUrlLive } from "@/lib/httpProviderUrl"
import { recordPlayerVerdict } from "@/lib/playerVerdict"
import { type VerdictFile } from "@/lib/previewType"

// Silence + free a session player. `release()` alone is NOT enough on iOS: `VideoView.player` is a
// WEAK ref, so the AVPlayer's audio only stops in the VideoPlayer's deinit (replaceCurrentItem nil).
// release() merely drops the JS handle — if any native holder lingers (NowPlayingManager, or the
// AVPictureInPictureController that allowsPictureInPicture=true now creates), dealloc is deferred and
// the AVPlayer keeps playing (audible for minutes after the gallery is dismissed — reliably after a
// swipe-away-and-back leaves an extra playerViewController retaining it). Pausing first stops the
// audio immediately regardless of when the object finally deallocs. Android already tears the
// ExoPlayer down synchronously in release(), so pause() there is a harmless no-op.
function stopAndRelease(player: VideoPlayer): void {
	try {
		player.pause()
	} catch {
		// released natively already — nothing to pause
	}

	try {
		player.release()
	} catch {
		// already released
	}
}

// Native players hold their buffers while paused (on Android up to 50 seconds or
// 144 MB each) — cap how many stay alive. No byte cap per player: a paused one
// that stops reading its stream half-way holds transfer memory in the SDK. The
// cap preserves resume-position for the realistic back-and-forth pattern while
// bounding memory in video-heavy directories; only videos this many pages back
// lose their position and start over.
export const MAX_GALLERY_VIDEO_PLAYERS = 3

type SessionPlayer = {
	player: VideoPlayer
	// What the player was last told to play.
	url: string
	// The URL the newest refreshSource() asked for: an older one still probing gives way to it.
	requestedUrl: string
	// Position of the last source swap. A swapped or failed source reports 0 until it has loaded.
	resumeAt: number
	// The hold in charge of resuming the player, if any (see holdWhile).
	hold: symbol | null
}

/**
 * Video players owned by the gallery SESSION instead of the video cells.
 *
 * The carousel remounts on rotation (see gallery.tsx — keyed by width), so a
 * cell-owned player (useVideoPlayer) would be torn down and playback would
 * restart from zero. Re-attaching the surviving player to the remounted
 * VideoView continues playback seamlessly instead — and paging back to a
 * video resumes it from where it was left, scoped to the gallery session.
 *
 * acquire() runs during render and never touches the source of an existing
 * player. A provider URL dies with its provider (every start issues new tokens),
 * so refreshSource() moves the player to the URL that replaced it.
 *
 * `file` (a drive file) gets the verdict the player's load leaves (playerVerdict.ts): the next open of an
 * `.mp4` holding audio alone uses the audio player, while this session keeps the page it opened with.
 */
export class GalleryVideoPlayers {
	private players = new Map<string, SessionPlayer>()

	public acquire({ key, fileUrl, file }: { key: string; fileUrl: string; file?: VerdictFile }): VideoPlayer {
		const existing = this.players.get(key)

		if (existing) {
			// Map insertion order doubles as the LRU order — re-insert on access
			// so the active item's player is always the most recent.
			this.players.delete(key)
			this.players.set(key, existing)

			return existing.player
		}

		if (this.players.size >= MAX_GALLERY_VIDEO_PLAYERS) {
			// Never evict the player presented in the system PiP window — releasing it kills the
			// floating window mid-playback.
			const pipActiveKey = usePipStore.getState().activeKey
			let oldestKey: string | undefined = undefined

			for (const candidateKey of this.players.keys()) {
				if (candidateKey !== pipActiveKey) {
					oldestKey = candidateKey

					break
				}
			}

			if (oldestKey !== undefined) {
				const oldest = this.players.get(oldestKey)

				this.players.delete(oldestKey)

				if (oldest) {
					stopAndRelease(oldest.player)
				}
			}
		}

		// Android: never retune the display to the video's frame rate; on adaptive-refresh panels a
		// 30 fps video otherwise caps the whole UI (pager, pinch-dismiss) at 30 Hz while it plays.
		const player = createVideoPlayer(fileUrl, {
			videoChangeFrameRateStrategy: "off"
		})

		player.loop = false
		player.staysActiveInBackground = false

		if (file) {
			// Lives as long as the player; released with it.
			player.addListener("sourceLoad", loaded => {
				recordPlayerVerdict(file, loaded, player.status === "error")
			})
		}

		player.play()

		this.players.set(key, {
			player,
			url: fileUrl,
			requestedUrl: fileUrl,
			resumeAt: 0,
			hold: null
		})

		return player
	}

	// Moves the player to `fileUrl` when the provider URL it holds is dead. A player on a dead URL stalls
	// without an error (range requests get 404), so its status says nothing. Local files, external links and
	// URLs that still work keep their source.
	public async refreshSource({ key, fileUrl }: { key: string; fileUrl: string }): Promise<void> {
		const entry = this.players.get(key)

		if (!entry) {
			return
		}

		entry.requestedUrl = fileUrl

		if (entry.url === fileUrl || !isHttpProviderUrl(entry.url) || (await isHttpProviderUrlLive(entry.url))) {
			return
		}

		// Released, asked for another URL or already swapped while the probe ran.
		if (this.players.get(key) !== entry || entry.requestedUrl !== fileUrl || entry.url === fileUrl) {
			return
		}

		await this.load(key, entry, fileUrl)
	}

	// Loads the current source again once `ready` settles and plays it from where it failed. play() comes
	// first: the pause of a pager that leaves meanwhile then holds.
	public async reload(key: string, ready: Promise<unknown>): Promise<void> {
		const entry = this.players.get(key)

		if (!entry) {
			return
		}

		entry.player.play()

		await ready

		if (this.players.get(key) === entry) {
			await this.load(key, entry, entry.url)
		}
	}

	// Whether the player plays or is paused carries over to the new source natively (AVPlayer keeps its rate,
	// ExoPlayer its playWhenReady), also for a stalled player, whose `playing` is false. The position does not.
	private async load(key: string, entry: SessionPlayer, url: string): Promise<void> {
		const { currentTime, status } = entry.player
		// At 0 a loaded player was rewound, any other has not reached its position yet.
		const resumeAt = currentTime > 0 || status === "readyToPlay" ? currentTime : entry.resumeAt

		entry.url = url
		entry.resumeAt = resumeAt

		await entry.player.replaceAsync(url)

		if (resumeAt > 0 && entry.url === url && this.players.get(key) === entry) {
			entry.player.currentTime = resumeAt
		}
	}

	// Pauses the player until `work` settles, then plays it on, unless the pager left it, it was released or
	// the app went to the background meanwhile.
	public async holdWhile(key: string, work: Promise<unknown>): Promise<void> {
		const entry = this.players.get(key)

		if (!entry) {
			await work

			return
		}

		const hold = Symbol()

		entry.hold = hold
		entry.player.pause()

		try {
			await work
		} finally {
			if (this.players.get(key) === entry && entry.hold === hold) {
				entry.hold = null

				if (AppState.currentState === "active" || usePipStore.getState().activeKey === key) {
					entry.player.play()
				}
			}
		}
	}

	// The pager settled on a different item — stop everything that is no longer
	// front and center. Players stay alive (and resume from their position if
	// the user pages back); they are only destroyed in releaseAll(). The PiP
	// player is exempt: during iOS in-app PiP the pager stays scrollable, and
	// settling elsewhere must not pause the floating window.
	public pauseAllExcept(key: string | null): void {
		const pipActiveKey = usePipStore.getState().activeKey

		for (const [playerKey, entry] of this.players) {
			if (playerKey === key || playerKey === pipActiveKey) {
				continue
			}

			entry.hold = null

			try {
				entry.player.pause()
			} catch {
				// released natively already — nothing to pause
			}
		}
	}

	public releaseAll(): void {
		for (const { player } of this.players.values()) {
			stopAndRelease(player)
		}

		this.players.clear()

		// Releasing the players closes any system PiP window with them — end the session signal
		// so the provider teardown and the biometric lock re-arm (defensive clear).
		usePipStore.getState().setActiveKey(null)
	}
}

const galleryVideoPlayers = new GalleryVideoPlayers()

// Logout wipes decrypted state and destroys the SDK client mid-stream — release the players (which
// also closes any PiP window on both platforms; Android has no stopPictureInPicture API) instead of
// leaving the floating window over a dead stream. Subscribed here (not called from lib/auth) so the
// auth module never has to import expo-video-backed component modules.
events.subscribe("logout", () => {
	galleryVideoPlayers.releaseAll()
})

// Android PiP runs with the activity paused, so a resume means the session is over. expo-video reports
// PiP-stop only to VideoViews still mounted; a presenting view unmounted mid-session would otherwise
// leave the key set for good (gallery pinned, lock and provider teardown suppressed).
if (Platform.OS === "android") {
	AppState.addEventListener("change", nextAppState => {
		if (nextAppState === "active" && usePipStore.getState().activeKey !== null) {
			usePipStore.getState().setActiveKey(null)
		}
	})
}

export default galleryVideoPlayers
