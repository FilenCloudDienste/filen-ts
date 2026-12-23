import { useState, useEffect, useRef, useId } from "react"
import { Platform, AppState, type ViewStyle } from "react-native"
import { VideoView } from "expo-video"
import { useEvent } from "expo"
import { setIsAudioActiveAsync } from "expo-audio"
import { activateKeepAwakeAsync, deactivateKeepAwake } from "expo-keep-awake"
import useDrivePreviewStore from "@/stores/useDrivePreview.store"
import { useShallow } from "zustand/shallow"
import { useSafeAreaInsets } from "react-native-safe-area-context"
import View from "@/components/ui/view"
import PreviewLoadingOverlay from "@/components/drivePreview/previewLoadingOverlay"
import PreviewLoadFailedNotice from "@/components/drivePreview/previewLoadFailedNotice"
import galleryVideoPlayers from "@/components/drivePreview/galleryVideoPlayers"
import useGalleryDimensions from "@/components/drivePreview/useGalleryDimensions"
import usePipStore from "@/stores/usePip.store"
import useHttpStore from "@/stores/useHttp.store"
import audio from "@/features/audio/audio"
import { useSecureStore } from "@/lib/secureStore"
import { PIP_ENABLED_SECURE_STORE_KEY, DEFAULT_PIP_ENABLED } from "@/constants"
import { ensureHttpProviderHealthy } from "@/components/http"
import logger from "@/lib/logger"
import { type VerdictFile } from "@/lib/previewType"

// Just past the 100 ms after which expo-audio's pause() deactivates the audio session (iOS).
const SESSION_DEACTIVATION_DELAY_MS = 150

// iOS: pauses the queue and resolves once the audio session both players share is active again. expo-audio
// deactivates it after a pause without knowing of expo-video, which would stop a running video. Its
// activation waits on the same serial queue, so it always lands after that deactivation.
async function pauseQueueAndReclaimSession(): Promise<void> {
	audio.pause()

	await new Promise<void>(resolve => setTimeout(resolve, SESSION_DEACTIVATION_DELAY_MS))
	await setIsAudioActiveAsync(true)
}

const PreviewVideo = ({ cacheKey, fileUrl, file }: { cacheKey: string; fileUrl: string; file?: VerdictFile }) => {
	const dimensions = useGalleryDimensions()
	const headerHeight = useDrivePreviewStore(useShallow(state => state.headerHeight))
	const insets = useSafeAreaInsets()
	const getFileUrl = useHttpStore(state => state.getFileUrl)
	const [pipEnabled] = useSecureStore<boolean>(PIP_ENABLED_SECURE_STORE_KEY, DEFAULT_PIP_ENABLED)
	// Set when the Android PiP-permission-denied guard paused the player, so a late PiP-start can
	// undo exactly that pause (and only that pause — never a user-initiated one).
	const guardPausedRef = useRef<boolean>(false)
	// iOS: handle for the native stopPictureInPicture() call — the only way to CLOSE a floating PiP
	// window (it lives on this view's playerViewController).
	const videoViewRef = useRef<VideoView>(null)

	// Session-owned player (get-or-create, render-idempotent): survives the
	// rotation remount of the carousel so playback continues uninterrupted.
	const player = galleryVideoPlayers.acquire({
		key: cacheKey,
		fileUrl,
		file
	})

	const { status } = useEvent(player, "statusChange", {
		status: player.status
	})

	const { isPlaying } = useEvent(player, "playingChange", {
		isPlaying: player.playing
	})

	// Window-level keep-awake while THIS video plays. expo-video's own view-level
	// keepScreenOnWhilePlaying is lost whenever the carousel remounts the VideoView
	// mid-playback (rotation pager): the flag is only re-applied on play/pause transitions,
	// so a rotation during playback let the screen time out over a running video. The window
	// flag is remount-immune. Tagged per instance so adjacent gallery videos compose;
	// released on pause/unmount so paused videos and non-video previews keep the normal
	// screen timeout.
	const keepAwakeTag = `drivePreviewVideo:${useId()}`

	// Latch so activate/deactivate dispatches stay strictly alternating even if the effect
	// re-runs in quick succession (buffer-stall isPlaying flapping, StrictMode double-invoke):
	// at most one in-flight activation per activation period, one release per deactivation.
	// The native side is a per-tag set (same-tag repeats are idempotent there), so the pair
	// can never pin the flag on through unbalanced calls.
	const keepAwakeActiveRef = useRef<boolean>(false)

	useEffect(() => {
		if (!isPlaying) {
			return
		}

		if (!keepAwakeActiveRef.current) {
			keepAwakeActiveRef.current = true

			activateKeepAwakeAsync(keepAwakeTag).catch(e => {
				logger.warn("drivePreview", "activateKeepAwake failed", { error: e })
			})
		}

		return () => {
			if (keepAwakeActiveRef.current) {
				keepAwakeActiveRef.current = false

				deactivateKeepAwake(keepAwakeTag).catch(e => {
					logger.warn("drivePreview", "deactivateKeepAwake failed", { error: e })
				})
			}
		}
	}, [isPlaying, keepAwakeTag])

	// iOS "dismiss ends PiP": the PiP window is OWNED by this view's native playerViewController, and
	// once the view unmounts iOS keeps the window floating with NO controllable handle — reopening a
	// video then plays a second instance over it (the double-play bug). So on unmount, if this video
	// owns the active PiP session, CLOSE the window via stopPictureInPicture() before it tears down,
	// then clear the session signal (or the lock/provider/cover suppressions stay armed forever). The gallery's width-key freeze prevents a rotation remount from reaching
	// here mid-session; the remaining unmount triggers (dismiss, paging past the item) should both
	// end PiP under this model. Android is exempt: stopPictureInPicture throws there, and releasing
	// the ExoPlayer already tears the window down synchronously.
	useEffect(() => {
		if (Platform.OS !== "ios") {
			return
		}

		// Capture the view instance now (refs commit before effects run and stay stable for this
		// cacheKey) so cleanup still has it after React detaches the ref during unmount.
		const view = videoViewRef.current

		return () => {
			if (usePipStore.getState().activeKey === cacheKey) {
				view?.stopPictureInPicture().catch(() => {
					// View already detaching — nothing to stop.
				})
			}

			usePipStore.getState().setActiveKey(prev => (prev === cacheKey ? null : prev))
		}
	}, [cacheKey])

	// A restarted provider issues new URLs and answers 404 for the old ones. Runs per URL and per provider
	// (getFileUrl changes with every start), and on mount for a retained player paged back to.
	useEffect(() => {
		if (getFileUrl === null) {
			return
		}

		galleryVideoPlayers
			.refreshSource({
				key: cacheKey,
				fileUrl
			})
			.catch(e => logger.warn("drivePreview", "video source refresh failed", { cacheKey, error: e }))
	}, [cacheKey, fileUrl, getFileUrl])

	// Backgrounded-PiP resume recovery: iOS can suspend the
	// process while the video is PAUSED in PiP, killing the localhost provider's socket. When the
	// user taps play in the PiP window, probe the provider and restart it if dead: the restart
	// re-resolves fileUrl, and the effect above moves the player to it.
	useEffect(() => {
		if (!isPlaying || AppState.currentState === "active" || usePipStore.getState().activeKey !== cacheKey) {
			return
		}

		ensureHttpProviderHealthy().catch(e => logger.warn("drivePreview", "PiP provider recovery failed", { cacheKey, error: e }))
	}, [isPlaying, cacheKey])

	// A playing video silences the music queue, as an audio preview does: iOS mixes two players of one app.
	// Android pauses the queue through audio focus; pausing it here also stops a track still loading.
	useEffect(() => {
		if (!isPlaying || !audio.getIntendPlaying()) {
			return
		}

		if (Platform.OS !== "ios") {
			audio.pause()

			return
		}

		galleryVideoPlayers
			.holdWhile(cacheKey, pauseQueueAndReclaimSession())
			.catch(e => logger.warn("drivePreview", "taking over the audio session failed", { cacheKey, error: e }))
	}, [isPlaying, cacheKey])

	// Android PiP-permission-denied guard: with auto-enter flagged, expo-video elects
	// this player as the PiP candidate and never auto-pauses it — if the OS then refuses the PiP
	// window (special app access revoked), the video keeps playing audio-only in the background.
	// Android delivers the PiP mode-change (→ our PiP-start event) BEFORE the activity pause when
	// the window actually appears, so at "background" time the store is already set for a real PiP
	// entry. setImmediate is processed by the JS loop even while the activity is paused (unlike
	// timers, which freeze on Android) — double-deferred so any in-flight PiP-start event settles
	// first. iOS needs no guard: non-PiP players are paused natively on background.
	useEffect(() => {
		if (Platform.OS !== "android" || !pipEnabled) {
			return
		}

		const subscription = AppState.addEventListener("change", nextAppState => {
			if (nextAppState === "active") {
				// A guard pause is only undone by the PiP-start that explains it — anything else
				// (user returned to the app) makes the flag stale: a much later PiP start must not
				// force-play a video whose paused state the user now owns.
				guardPausedRef.current = false

				return
			}

			if (nextAppState !== "background" || !player.playing || usePipStore.getState().activeKey === cacheKey) {
				return
			}

			setImmediate(() => {
				setImmediate(() => {
					if (AppState.currentState === "active" || usePipStore.getState().activeKey === cacheKey || !player.playing) {
						return
					}

					guardPausedRef.current = true

					try {
						player.pause()
					} catch {
						// released natively already — nothing to pause
					}
				})
			})
		})

		return () => {
			subscription.remove()
		}
	}, [pipEnabled, cacheKey, player])

	// The loader is for the INITIAL load only. The player leaves "readyToPlay"
	// again when playback runs to the end (and on later rebuffers) — latching
	// keeps the overlay from reappearing over a finished video.
	const [hasLoadedOnce, setHasLoadedOnce] = useState<boolean>(player.status === "readyToPlay")

	if (status === "readyToPlay" && !hasLoadedOnce) {
		setHasLoadedOnce(true)
	}

	const retry = () => {
		setHasLoadedOnce(false)

		galleryVideoPlayers
			.reload(cacheKey, ensureHttpProviderHealthy())
			.catch(e => logger.warn("drivePreview", "video retry failed", { cacheKey, error: e }))
	}

	// In-place immersive landscape: the gallery hides its header + the system bars when a
	// video is viewed in landscape, and this drops the header/safe-area paddings so the VideoView
	// fills the physical screen (contentFit "contain" letterboxes past any cutout). Portrait keeps
	// the paddings so the video clears the gallery header and the home indicator.
	const isLandscape = dimensions.width > dimensions.height

	const videoViewStyle: ViewStyle = {
		width: dimensions.width,
		height: dimensions.height,
		paddingTop: !isLandscape ? headerHeight : 0,
		paddingBottom: isLandscape ? 0 : insets.bottom,
		paddingLeft: isLandscape ? 0 : insets.left,
		paddingRight: isLandscape ? 0 : insets.right
	}

	return (
		<View
			className="bg-transparent"
			style={videoViewStyle}
		>
			<VideoView
				ref={videoViewRef}
				style={{
					width: "100%",
					height: "100%"
				}}
				player={player}
				contentFit="contain"
				nativeControls={true}
				allowsPictureInPicture={pipEnabled}
				// Android's native auto-enter only requires the view to be attached, NOT playing —
				// backgrounding over a PAUSED preview would pop a PiP window (and legitimately
				// suppress the biometric lock). iOS requires active playback natively. Gate Android
				// on isPlaying so both platforms mean "keep the video PLAYING in a window", matching
				// the settings copy.
				startsPictureInPictureAutomatically={pipEnabled && (Platform.OS === "ios" || isPlaying)}
				// The Android fullscreen button launches a SEPARATE activity, which pauses
				// MainActivity → AppState "background" while the user is still watching — tearing
				// down the HTTP provider mid-playback and arming the biometric lock.
				// The preview is already full-screen; the button is redundant on Android.
				fullscreenOptions={{
					enable: Platform.OS === "ios"
				}}
				onPictureInPictureStart={() => {
					usePipStore.getState().setActiveKey(cacheKey)

					// A late PiP-start after the Android guard paused (start delivered after the
					// double-deferred check) — the window IS up, resume the guard's pause.
					if (guardPausedRef.current) {
						guardPausedRef.current = false

						try {
							player.play()
						} catch {
							// released natively already
						}
					}
				}}
				onPictureInPictureStop={() => {
					guardPausedRef.current = false

					usePipStore.getState().setActiveKey(prev => (prev === cacheKey ? null : prev))
				}}
			/>
			{status === "error" ? (
				<PreviewLoadFailedNotice
					className="absolute inset-0 bg-transparent"
					onRetry={retry}
				/>
			) : !hasLoadedOnce ? (
				<PreviewLoadingOverlay status="loading" />
			) : null}
		</View>
	)
}

export default PreviewVideo
