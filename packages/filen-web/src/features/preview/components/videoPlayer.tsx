import {
	use,
	useEffect,
	useEffectEvent,
	useLayoutEffect,
	useRef,
	useState,
	type FocusEvent,
	type MouseEvent,
	type PointerEvent
} from "react"
import { useTranslation } from "react-i18next"
import { MaximizeIcon, MinimizeIcon, PauseIcon, PictureInPicture2Icon, PlayIcon, XIcon } from "lucide-react"
import { cn, formatSecondsToMediaClock } from "@filen/shared"
import { MediaScrubber } from "@/components/media/mediaScrubber"
import { MediaCurrentTime, MediaDuration } from "@/components/media/mediaTime"
import { VolumeControl } from "@/components/media/volumeControl"
import { Button } from "@/components/ui/button"
import { MediaTooltip } from "@/components/media/video/stageButton"
import type { StageChapter } from "@/components/media/video/stage.logic"
import { Spinner } from "@/components/ui/spinner"
import { MEDIA_GLASS_SURFACE_CLASS } from "@/components/ui/surface"
import { PlaybackRateMenu } from "@/features/preview/components/playbackRateMenu"
import { CONTROLS_IDLE_MS, controlsVisible, IdleTimer } from "@/lib/media/autoHide.logic"
import { exitFullscreenOf, fullscreenSupported, toggleFullscreen, useIsFullscreen } from "@/lib/media/fullscreen"
import { handlePlayerKeyDown, measureFrameInterval, seekPlayerTo } from "@/lib/media/playerKeyboard"
import { SeekCoalescer } from "@/lib/media/seekCoalescer.logic"
import { useVideoRepeat } from "@/lib/media/videoRepeat"
import { useBindings } from "@/lib/keymap/registry"
import {
	mediaDuration,
	mediaValue,
	playMedia,
	seekMedia,
	setPlaybackRate,
	toggleMediaPlayback,
	useMediaBuffered,
	useMediaCurrentTime,
	useMediaDuration,
	useMediaPaused,
	useMediaPictureInPicture,
	useMediaPlaybackRate,
	useMediaValue,
	useMediaWaiting,
	useSyncedMediaVolume
} from "@/lib/media/useMediaState"
import type { DriveItem } from "@/features/drive/lib/item"
import { mediaControlsList } from "@/features/preview/lib/accessMode"
import { setVideoPosition } from "@/features/preview/lib/videoContinuity"
import { CODECS, type CodecId } from "@/features/preview/lib/containerTracks"
import { cannotStream, unplayableCodecs, unplayableContainer } from "@/features/preview/lib/previewPlayback.logic"
import { usePreviewVideo } from "@/features/preview/hooks/usePreviewVideo"
import { usePreviewSubtitles } from "@/features/preview/hooks/usePreviewSubtitles"
import { ChaptersMenu, TracksMenu } from "@/features/preview/components/videoTrackMenus"
import { endedBroken } from "@/lib/media/playback/breakPause"
import { useHoldReadsWhilePlaying } from "@/lib/media/useHoldReadsWhilePlaying"
import { useHoldPageWhilePlaying } from "@/lib/media/useHoldPageWhilePlaying"
import { usePreviewMediaSession } from "@/features/preview/hooks/usePreviewMediaSession"
import { SubtitleOverlay } from "@/components/media/video/subtitleOverlay"
import {
	MediaCannotStream,
	MediaContainerFailure,
	MediaFormatFailure,
	MediaPlaybackFailure
} from "@/features/preview/components/mediaFailureState"
import { PreviewDownloadButton } from "@/features/preview/components/previewErrorState"
import { RepeatButton } from "@/features/preview/components/repeatButton"
import { ImageShownContext } from "@/features/preview/lib/imageDisplay"
import { SlideSignalsContext } from "@/features/preview/lib/slideSignals"

const HAS_METADATA = mediaValue(
	["loadedmetadata", "emptied"],
	(media: HTMLMediaElement) => media.readyState >= HTMLMediaElement.HAVE_METADATA
)

// Width over height; 0 until the element knows its frame size.
const ASPECT_RATIO = mediaValue(["loadedmetadata", "resize", "emptied"], (media: HTMLMediaElement) =>
	media instanceof HTMLVideoElement && media.videoWidth > 0 && media.videoHeight > 0 ? media.videoWidth / media.videoHeight : 0
)

// The picture box before the frame size is known.
const DEFAULT_ASPECT_RATIO = 16 / 9

function pictureInPictureSupported(): boolean {
	return typeof document !== "undefined" && "pictureInPictureEnabled" in document && document.pictureInPictureEnabled
}

// Remembers where this item was left within the overlay session (videoContinuity.ts); playback starts
// there again (usePreviewVideo). A layout effect: its cleanup runs before every effect's, so also before the closing
// overlay drops the session's positions and before the controller empties the element.
function useVideoContinuity(video: HTMLVideoElement | null, positionKey: string): void {
	useLayoutEffect(() => {
		if (video === null) {
			return
		}

		const element = video

		// A video that ran to its end starts over next time; at a broken stream's false end, where it broke still stands.
		function record(): void {
			if (!endedBroken(element)) {
				setVideoPosition(positionKey, element.ended ? 0 : element.currentTime, element.duration, element.ended)
			}
		}

		// Recorded as the stream breaks: the recovery empties the element, and may never fill it again.
		function handleError(): void {
			if (element.currentTime > 0) {
				record()
			}
		}

		element.addEventListener("pause", record)
		element.addEventListener("error", handleError)

		return () => {
			element.removeEventListener("pause", record)
			element.removeEventListener("error", handleError)

			// Stepping away mid-playback fires no pause.
			if (element.readyState >= HTMLMediaElement.HAVE_METADATA) {
				record()
			}
		}
	}, [video, positionKey])
}

// Coalesces a held seek key's relative seeks on the element (seekCoalescer.logic.ts), made per element on first use
// (event handlers only). A seek still pending when the element is emptied (a new source, a restart) or goes is
// dropped rather than landing on what plays next. `pending` is where a held seek is headed until it lands, for the
// playhead readouts; `seekTo` is a pointer's absolute seek, which supersedes it; `flush` applies it now.
function useSeekCoalescer(video: HTMLVideoElement | null): {
	seeksFor: (element: HTMLVideoElement) => SeekCoalescer
	pending: number | null
	seekTo: (seconds: number) => void
	flush: () => void
} {
	const coalescerRef = useRef<{ element: HTMLVideoElement; seeks: SeekCoalescer } | null>(null)
	const [pending, setPending] = useState<number | null>(null)

	useEffect(() => {
		if (video === null) {
			return
		}

		function cancel(): void {
			coalescerRef.current?.seeks.cancel()
		}

		video.addEventListener("emptied", cancel)
		video.addEventListener("loadstart", cancel)

		return () => {
			video.removeEventListener("emptied", cancel)
			video.removeEventListener("loadstart", cancel)
			cancel()
			coalescerRef.current = null
		}
	}, [video])

	function seeksFor(element: HTMLVideoElement): SeekCoalescer {
		const existing = coalescerRef.current

		if (existing?.element === element) {
			return existing.seeks
		}

		existing?.seeks.cancel()

		const seeks = new SeekCoalescer({
			current: () => element.currentTime,
			duration: () => mediaDuration(element),
			seek: seconds => {
				seekMedia(element, seconds)
			},
			onPending: setPending,
			now: () => performance.now(),
			setTimer: (callback, ms) => setTimeout(callback, ms),
			clearTimer: timer => {
				clearTimeout(timer)
			}
		})

		coalescerRef.current = { element, seeks }

		return seeks
	}

	return {
		seeksFor,
		pending,
		seekTo: seconds => {
			if (video !== null) {
				seekPlayerTo(video, seeksFor(video), seconds)
			}
		},
		flush: () => {
			coalescerRef.current?.seeks.flush()
		}
	}
}

// The preview's video player: our own controls on a glass bar floating over the picture, hidden while
// playback runs untouched. Loops unless its repeat is turned off; a chat's inline embed keeps the browser's
// controls. Under a slideshow it plays once, its repeat set aside but not changed, and reports its end or failure.
export function VideoPlayer({
	item,
	alt,
	downloadable,
	positionKey
}: {
	item: DriveItem
	alt: string
	downloadable: boolean
	positionKey: string
}) {
	const { t } = useTranslation(["preview", "audio"])
	const [container, setContainer] = useState<HTMLDivElement | null>(null)
	const [video, setVideo] = useState<HTMLVideoElement | null>(null)
	const paused = useMediaPaused(video)
	const waiting = useMediaWaiting(video)
	const hasMetadata = useMediaValue(video, HAS_METADATA, false)
	const aspectRatio = useMediaValue(video, ASPECT_RATIO, 0) || DEFAULT_ASPECT_RATIO
	useVideoContinuity(video, positionKey)
	const { controller, snapshot } = usePreviewVideo(item, video, positionKey)
	const repeat = useVideoRepeat("preview")
	const signals = use(SlideSignalsContext)
	const shown = use(ImageShownContext)
	const subtitles = usePreviewSubtitles(item, controller, snapshot)
	const status = snapshot?.status ?? "active"
	const failedContainer = unplayableContainer(snapshot?.probe ?? null, snapshot?.decision ?? null)
	const failed = status !== "active"
	const [gapDismissed, setGapDismissed] = useState(false)
	const [pointerActive, setPointerActive] = useState(false)
	const [keyboardFocus, setKeyboardFocus] = useState(false)
	const [menuOpen, setMenuOpen] = useState(false)
	const [scrubbing, setScrubbing] = useState(false)
	const [idleTimer] = useState(() => new IdleTimer(setPointerActive, CONTROLS_IDLE_MS))
	const combos = useBindings()
	// A tap on the picture while the controls are hidden only brings them back; it does not also pause.
	const tapRevealsControls = useRef(false)
	const fullscreen = useIsFullscreen(container)
	const loading = !failed && (!hasMetadata || waiting)
	const visible = controlsVisible({ paused, waiting: loading, pointerActive, keyboardFocus, menuOpen, scrubbing })
	const silentCodec = snapshot?.silentCodec ?? null
	const chapters: StageChapter[] = (snapshot?.probe?.chapters ?? []).map(chapter => ({ start: chapter.t, title: chapter.title }))
	const chapterStarts = chapters.length >= 2 ? chapters.map(chapter => chapter.start) : []

	const { seeksFor, pending: pendingSeek, seekTo, flush: flushSeek } = useSeekCoalescer(video)

	useSyncedMediaVolume(video)
	useHoldReadsWhilePlaying(video)
	useHoldPageWhilePlaying(video)
	usePreviewMediaSession(video, alt)

	// The controller loops in the element's place (previewVideo.ts), so the element never gets `loop`.
	useEffect(() => {
		controller?.setLoop(repeat && signals === null)
	}, [controller, repeat, signals])

	useEffect(() => {
		if (controller === null || signals === null) {
			return
		}

		return controller.onEnded(signals.mediaEnded)
	}, [controller, signals])

	// A video that cannot play ends its slide rather than holding the slideshow.
	useEffect(() => {
		if (failed && signals !== null) {
			signals.mediaEnded()
		}
	}, [failed, signals])

	// The failure's buttons are outside the container and take no input while it is in fullscreen. A hidden <video> keeps
	// the focus in Chromium, and with it the arrow keys that page: the player gives it up, the overlay's popup takes it.
	// Only once fullscreen has ended, as nothing outside its element can take the focus before.
	useEffect(() => {
		if (!failed || container === null) {
			return
		}

		if (fullscreen) {
			exitFullscreenOf(container)

			return
		}

		const focused = document.activeElement

		if (focused instanceof HTMLElement && container.contains(focused)) {
			focused.blur()
		}
	}, [failed, fullscreen, container])

	// Shown on its first picture in motion, with its frame size.
	useEffect(() => {
		if (video === null || shown === null) {
			return
		}

		const element = video
		const report = shown

		function handlePlaying(): void {
			element.removeEventListener("playing", handlePlaying)
			report({ width: element.videoWidth, height: element.videoHeight })
		}

		element.addEventListener("playing", handlePlaying)

		return () => {
			element.removeEventListener("playing", handlePlaying)
		}
	}, [video, shown])

	// Playback starting shows the controls for one idle period before they fade.
	useEffect(() => {
		if (video === null) {
			return
		}

		function handlePlay(): void {
			idleTimer.poke()
		}

		video.addEventListener("play", handlePlay)

		return () => {
			video.removeEventListener("play", handlePlay)
			idleTimer.stop()
		}
	}, [video, idleTimer])

	// From mount, so a frame step right after a pause already has the interval measured while it played.
	useEffect(() => {
		if (video === null) {
			return
		}

		return measureFrameInterval(video)
	}, [video])

	function handlePointerDown(event: PointerEvent<HTMLDivElement>): void {
		// Read before the poke below shows the controls.
		tapRevealsControls.current = event.pointerType === "touch" && !visible
		// The seek bar focuses its slider within its own pointerdown, which matches :focus-visible after a key press.
		setKeyboardFocus(false)
		idleTimer.poke()
	}

	function handleSurfaceClick(event: MouseEvent<HTMLVideoElement>): void {
		if (tapRevealsControls.current) {
			tapRevealsControls.current = false

			return
		}

		toggleMediaPlayback(event.currentTarget)
	}

	// The picture is no control: focused, it does not hold the controls on screen.
	function handleFocus(event: FocusEvent<HTMLDivElement>): void {
		const target: Element = event.target

		setKeyboardFocus(target !== video && target.matches(":focus-visible"))
	}

	function handleBlur(event: FocusEvent<HTMLDivElement>): void {
		if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget)) {
			setKeyboardFocus(false)
		}
	}

	return (
		<div className="relative size-full p-4">
			{status === "unsupported" ? (
				<div className="absolute inset-0">
					{cannotStream(snapshot?.decision ?? null) ? (
						<MediaCannotStream item={item} />
					) : failedContainer !== null ? (
						<MediaContainerFailure
							item={item}
							container={failedContainer}
						/>
					) : (
						<MediaFormatFailure
							item={item}
							codecs={unplayableCodecs(snapshot?.probe ?? null, snapshot?.decision ?? null)}
						/>
					)}
				</div>
			) : status === "failed" ? (
				<div className="absolute inset-0">
					<MediaPlaybackFailure
						onRetry={() => {
							controller?.retry()
						}}
					/>
				</div>
			) : null}
			{/* A size container, so the picture box below can fit itself to both of its dimensions. Hidden, not
			unmounted, once playback failed: a fresh element would only load and fail again. */}
			<div className={cn("[container-type:size] flex size-full items-center justify-center", failed && "invisible")}>
				<div
					ref={setContainer}
					// Takes its own clicks and arrow keys, so the preview overlay neither toggles its chrome nor pages.
					data-preview-surface=""
					className={cn(
						"relative flex items-center justify-center overflow-hidden [&:-webkit-full-screen]:bg-black [&:fullscreen]:bg-black",
						!visible && "cursor-none"
					)}
					// Exactly the rendered picture, so the controls never float over letterboxing. Fullscreen's own
					// rules override the size and fill the screen.
					style={{ aspectRatio, width: `min(100cqw, calc(100cqh * ${String(aspectRatio)}))` }}
					onPointerMove={() => {
						idleTimer.poke()
					}}
					onPointerDown={handlePointerDown}
					onPointerLeave={event => {
						if (event.pointerType === "mouse") {
							idleTimer.idle()
						}
					}}
					onKeyDown={event => {
						if (video !== null && handlePlayerKeyDown(event, video, container, combos, chapterStarts, seeksFor(video))) {
							idleTimer.poke()
						}
					}}
					onFocus={handleFocus}
					onBlur={handleBlur}
				>
					<video
						ref={setVideo}
						aria-label={alt}
						// Also drops the native context menu's own download entry.
						controlsList={mediaControlsList(downloadable)}
						playsInline
						preload="metadata"
						// Focusable, so a click on the picture hands the player the keyboard.
						tabIndex={-1}
						className="size-full touch-pan-y object-contain outline-none"
						onClick={handleSurfaceClick}
						onContextMenu={
							downloadable
								? undefined
								: event => {
										event.preventDefault()
									}
						}
					/>
					<SubtitleOverlay
						video={video}
						cues={subtitles.cues}
						offset={0}
						raised={visible}
					/>
					<p
						role="status"
						className="sr-only"
					>
						{subtitles.failed ? t("previewMediaSubtitleUnreadableNotice") : null}
					</p>
					{silentCodec !== null && !gapDismissed ? (
						<PlaybackGapNotice
							codec={silentCodec}
							container={container}
							onDismiss={() => {
								// The focused button goes with the notice.
								video?.focus({ preventScroll: true })
								setGapDismissed(true)
							}}
						/>
					) : null}
					{failed ? null : loading ? (
						<div
							className={cn(
								"pointer-events-none absolute flex size-14 items-center justify-center rounded-full",
								MEDIA_GLASS_SURFACE_CLASS
							)}
						>
							<Spinner className="size-6" />
						</div>
					) : paused ? (
						<CentrePlayButton
							container={container}
							onPlay={() => {
								if (video !== null) {
									// Safari leaves a clicked button without focus.
									video.focus({ preventScroll: true })
									playMedia(video)
								}
							}}
							onFocusLost={() => {
								video?.focus({ preventScroll: true })
								// React hears no focus event during its own commit.
								setKeyboardFocus(false)
							}}
						/>
					) : null}
					<div
						role="group"
						aria-label={t("previewMediaControls")}
						// The tracks and chapters a menu here lists are read on the first reach for the bar, not at open.
						onPointerEnter={() => {
							controller?.ensureProbe()
						}}
						onFocus={() => {
							controller?.ensureProbe()
						}}
						className={cn(
							"@container absolute inset-x-3 bottom-3 mx-auto flex max-w-4xl items-center gap-1 rounded-2xl px-2 py-1.5 transition-opacity duration-200 motion-reduce:transition-none",
							MEDIA_GLASS_SURFACE_CLASS,
							// Hidden, yet still in the tab order: a Tab onto a control brings the bar back.
							visible ? "opacity-100" : "pointer-events-none opacity-0"
						)}
					>
						<MediaTooltip
							label={paused ? t("audio:play") : t("audio:pause")}
							action="media.playPause"
							container={container}
						>
							<Button
								variant="ghost"
								size="icon-sm"
								aria-label={paused ? t("audio:play") : t("audio:pause")}
								onClick={() => {
									if (video !== null) {
										toggleMediaPlayback(video)
									}
								}}
							>
								{paused ? <PlayIcon className="fill-current" /> : <PauseIcon className="fill-current" />}
							</Button>
						</MediaTooltip>
						{pendingSeek === null ? (
							<MediaCurrentTime
								media={video}
								className="min-w-9 text-right"
							/>
						) : (
							<span className="min-w-9 shrink-0 text-right text-xs text-muted-foreground tabular-nums">
								{formatSecondsToMediaClock(pendingSeek)}
							</span>
						)}
						<PreviewScrubber
							media={video}
							pending={pendingSeek}
							label={t("audio:seek")}
							markers={chapters.length >= 2 ? chapters : undefined}
							onScrub={seconds => {
								setScrubbing(seconds !== null)
							}}
							// The slider takes its keys before the player sees them, and a drag's end may come after the idle period.
							onSeek={seconds => {
								seekTo(seconds)
								idleTimer.poke()
							}}
							onSeekBy={delta => {
								if (video !== null) {
									seeksFor(video).seekBy(delta)
								}

								idleTimer.poke()
							}}
							className="mx-2 flex-1"
						/>
						<MediaDuration
							media={video}
							className="min-w-9"
						/>
						<VolumeControl
							muteAction="media.mute"
							tooltipContainer={container}
							sliderClassName="@max-md:hidden"
							onAdjust={() => {
								idleTimer.poke()
							}}
						/>
						{chapters.length >= 2 ? (
							<ChaptersMenu
								chapters={chapters}
								media={video}
								container={fullscreen ? container : null}
								tooltipContainer={container}
								onOpenChange={open => {
									// A held seek lands before the menu can seek, never after the chapter picked.
									if (open) {
										flushSeek()
									}

									setMenuOpen(open)
								}}
							/>
						) : null}
						<TracksMenu
							subtitles={subtitles}
							probe={snapshot?.probe ?? null}
							nativeAudio={snapshot?.nativeAudio ?? null}
							decision={snapshot?.decision ?? null}
							audioIndex={snapshot?.audioIndex ?? -1}
							onAudio={index => {
								controller?.selectAudio(index)
							}}
							size={Number(item.data.size)}
							container={fullscreen ? container : null}
							tooltipContainer={container}
							onOpenChange={setMenuOpen}
						/>
						{signals === null ? <RepeatButton tooltipContainer={container} /> : null}
						<PlaybackSpeedMenu
							media={video}
							// Only a fullscreen player needs the menu inside it; elsewhere it portals as usual.
							container={fullscreen ? container : null}
							onOpenChange={setMenuOpen}
						/>
						{pictureInPictureSupported() ? (
							<PictureInPictureButton
								video={video}
								container={container}
							/>
						) : null}
						{fullscreenSupported() ? (
							<FullscreenButton
								container={container}
								fullscreen={fullscreen}
							/>
						) : null}
					</div>
				</div>
			</div>
		</div>
	)
}

// The big Play over a paused picture. It goes when playback starts and while a seek loads; `onFocusLost` runs when it
// goes with the focus, which would otherwise fall outside the player and its keys.
function CentrePlayButton({
	container,
	onPlay,
	onFocusLost
}: {
	container: HTMLElement | null
	onPlay: () => void
	onFocusLost: () => void
}) {
	const { t } = useTranslation("audio")
	const [button, setButton] = useState<HTMLButtonElement | null>(null)
	const focusLost = useEffectEvent(onFocusLost)

	// A layout effect's cleanup runs before the button leaves the document, while it still has the focus.
	useLayoutEffect(() => {
		return () => {
			if (button !== null && document.activeElement === button) {
				focusLost()
			}
		}
	}, [button])

	return (
		<MediaTooltip
			label={t("play")}
			action="media.playPause"
			container={container}
		>
			<button
				ref={setButton}
				type="button"
				aria-label={t("play")}
				className={cn(
					"absolute flex size-16 items-center justify-center rounded-full transition-[background-color,scale] duration-150 outline-none hover:bg-black/80 focus-visible:ring-3 focus-visible:ring-ring/50 active:scale-97 motion-reduce:transition-none",
					MEDIA_GLASS_SURFACE_CLASS
				)}
				onClick={onPlay}
			>
				<PlayIcon className="size-7 translate-x-0.5 fill-current" />
			</button>
		</MediaTooltip>
	)
}

// MediaElementScrubber with a held seek key's pending target as the playhead until it lands, its own arrow and page keys
// going through the player's coalescer, and its pointer seeks superseding a pending one.
function PreviewScrubber({
	media,
	pending,
	label,
	markers,
	onScrub,
	onSeek,
	onSeekBy,
	className
}: {
	media: HTMLMediaElement | null
	pending: number | null
	label: string
	markers: readonly StageChapter[] | undefined
	onScrub: (seconds: number | null) => void
	onSeek: (seconds: number) => void
	onSeekBy: (delta: number) => void
	className: string
}) {
	const currentTime = useMediaCurrentTime(media)
	const duration = useMediaDuration(media)
	const buffered = useMediaBuffered(media)

	return (
		<MediaScrubber
			value={pending ?? currentTime}
			duration={duration}
			buffered={buffered}
			label={label}
			onScrub={onScrub}
			markers={markers}
			className={className}
			onSeek={onSeek}
			onSeekBy={onSeekBy}
		/>
	)
}

function PlaybackSpeedMenu({
	media,
	container,
	onOpenChange
}: {
	media: HTMLMediaElement | null
	container: HTMLElement | null
	onOpenChange: (open: boolean) => void
}) {
	const rate = useMediaPlaybackRate(media)

	return (
		<PlaybackRateMenu
			rate={rate}
			onRate={next => {
				if (media !== null) {
					setPlaybackRate(media, next)
				}
			}}
			container={container}
			onOpenChange={onOpenChange}
		/>
	)
}

function PictureInPictureButton({ video, container }: { video: HTMLVideoElement | null; container: HTMLElement | null }) {
	const { t } = useTranslation("preview")
	const active = useMediaPictureInPicture(video)

	return (
		<MediaTooltip
			label={active ? t("previewMediaExitPictureInPicture") : t("previewMediaPictureInPicture")}
			action="media.pictureInPicture"
			container={container}
		>
			<Button
				variant="ghost"
				size="icon-sm"
				aria-label={active ? t("previewMediaExitPictureInPicture") : t("previewMediaPictureInPicture")}
				aria-pressed={active}
				className="@max-sm:hidden"
				onClick={() => {
					if (video === null) {
						return
					}

					if (active) {
						void document.exitPictureInPicture().catch(() => undefined)
					} else {
						void video.requestPictureInPicture().catch(() => undefined)
					}
				}}
			>
				<PictureInPicture2Icon />
			</Button>
		</MediaTooltip>
	)
}

function FullscreenButton({ container, fullscreen }: { container: HTMLElement | null; fullscreen: boolean }) {
	const { t } = useTranslation("preview")

	return (
		<MediaTooltip
			label={fullscreen ? t("previewMediaExitFullscreen") : t("previewMediaFullscreen")}
			action="media.fullscreen"
			container={container}
		>
			<Button
				variant="ghost"
				size="icon-sm"
				aria-label={fullscreen ? t("previewMediaExitFullscreen") : t("previewMediaFullscreen")}
				onClick={() => {
					if (container !== null) {
						void toggleFullscreen(container).catch(() => undefined)
					}
				}}
			>
				{fullscreen ? <MinimizeIcon /> : <MaximizeIcon />}
			</Button>
		</MediaTooltip>
	)
}

// Over a video that plays without its sound or its picture: names the codec the browser cannot decode,
// offers the file instead, and leaves playback alone.
function PlaybackGapNotice({ codec, container, onDismiss }: { codec: CodecId; container: HTMLElement | null; onDismiss: () => void }) {
	const { t } = useTranslation("preview")
	const { kind, label } = CODECS[codec]

	return (
		<div
			role="status"
			className={cn(
				"absolute inset-x-3 top-3 mx-auto flex w-fit max-w-full items-center gap-1 rounded-2xl py-1 pr-1 pl-3 text-sm",
				MEDIA_GLASS_SURFACE_CLASS
			)}
		>
			<p className="min-w-0">
				{kind === "audio" ? t("previewMediaNoSound", { codec: label }) : t("previewMediaNoPicture", { codec: label })}
			</p>
			<PreviewDownloadButton
				variant="ghost"
				size="sm"
			/>
			<MediaTooltip
				label={t("previewMediaNoticeDismiss")}
				container={container}
			>
				<Button
					variant="ghost"
					size="icon-sm"
					aria-label={t("previewMediaNoticeDismiss")}
					onClick={onDismiss}
				>
					<XIcon />
				</Button>
			</MediaTooltip>
		</div>
	)
}
