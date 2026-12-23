import {
	holdPreviewStreamAlive,
	isMediaStreamAvailable,
	isOfflineStreamUrl,
	onPreviewStreamGone,
	previewStreamIdOf,
	previewStreamStatus,
	previewStreamUrl,
	releasePreviewStream
} from "@/features/preview/lib/previewStream"
import { fileTypeExtension } from "@/features/drive/lib/preview.logic"
import { ErrorWithDTO, type ErrorDTO } from "@/lib/sdk/errors"
import {
	classifyMediaError,
	MEDIA_ERR_NETWORK,
	MEDIA_ERR_SRC_NOT_SUPPORTED,
	mediaFailureDTO,
	type MediaFailureKind
} from "@/lib/media/mediaFailure"
import { audioPieceBytes } from "@/sw/range"
import { getTrackTags } from "@/features/audio/store/useTrackTagsStore"
import { audioSynthKind } from "@filen/shared"
import { BlockSource } from "@filen/shared/videos"
import { urlReadRange } from "@/lib/media/urlReadRange"
import { cancelHeldPause, pauseMedia } from "@filen/shared/heldPause"
import { audioDemotions, audioRoute } from "@/lib/media/audioRoute.logic"
import { audioMediaSource, openDecodedAudioStream } from "@/lib/media/playback/audioStream"
import { isAudioUnsupported } from "@/lib/media/remuxTypes"
import type { QueueTrack } from "@/features/audio/store/audioQueue"
import {
	isPlayRefused,
	type AudioElementAdapter,
	type AudioElementEvents,
	type StallListener,
	type TrackSource
} from "@/features/audio/lib/engine"
import type { ElementSample } from "@/features/audio/store/audioQueue"

// The browser-only half of the audio engine: the concrete media-element adapter and the track→source
// resolver. Kept out of engine.ts (which stays node-testable) so the singleton can inject these while
// the engine's own logic imports nothing that constructs a Worker/DOM element.

// A 404 of the stream this long before its element failed counts as its loss.
const GONE_RECENT_MS = 30_000

// Whether a service worker stream was lost (not the file's own failure): the worker answered a request for it 404
// lately, or holds no working registration of it when its element fails (it was stopped and started again). `check`
// asks once per failure (one message, no network) and records it for `lost`.
function watchLoss(id: string): { check: () => Promise<boolean>; lost: () => boolean; stop: () => void } {
	let goneAt = Number.NEGATIVE_INFINITY
	let lost = false
	const stop = onPreviewStreamGone(id, () => {
		goneAt = Date.now()
	})

	return {
		check: async () => {
			lost = Date.now() - goneAt < GONE_RECENT_MS

			if (!lost) {
				const status = await previewStreamStatus(id)

				lost = status === "missing" || status === "lost"
			}

			return lost
		},
		lost: () => lost,
		stop
	}
}

function aborted(signal: AbortSignal): never {
	throw signal.reason instanceof Error ? signal.reason : new DOMException("aborted", "AbortError")
}

// Resolve a track to a streamed source; nothing is ever held whole. With a service worker controlling the
// tab, a file the browser plays as it is streams through its range route, and one it cannot (Matroska audio,
// bare AC-3/DTS, a codec the browser lacks, learned from a failure of the file as it is) is decoded in the
// remux worker into a WAV stream the same route serves, so the element still plays a URL; the service worker
// is kept from idling out (and losing the registration) for as long as the source lives, paused included.
// Without one, the remux worker feeds the element through MediaSource. The audio module owns only authed, drive-hosted audio
// (the anon public-link page keeps its own surface).
export async function resolveTrackSource(track: QueueTrack, signal: AbortSignal): Promise<TrackSource> {
	signal.throwIfAborted()

	const extension = fileTypeExtension(track.name, track.mime, track.uuid)
	// A synthesizer's audio is only ever the decoded stream: MediaSource has no route for it.
	const synth = audioSynthKind(extension)

	if (isMediaStreamAvailable()) {
		const route = audioRoute({
			extension,
			contentType: track.contentType,
			demoted: audioDemotions.has(track.uuid)
		})

		if (route === "direct" && track.contentType !== null) {
			const id = crypto.randomUUID()
			const size = Number(track.file.size)
			const url = await previewStreamUrl(track.file, track.name, track.contentType, id, {
				pieceBytes: audioPieceBytes(size, getTrackTags(track.uuid)?.durationSec ?? null, track.contentType)
			})

			if (signal.aborted) {
				releasePreviewStream(id)
				aborted(signal)
			}

			const bytes = new BlockSource(size, urlReadRange(url))
			const alive = holdPreviewStreamAlive()
			// The desktop offline store's copy: one its route no longer serves (asked only once the element failed, which
			// suspends it) has the track resolved again, through the service worker.
			const local = isOfflineStreamUrl(url)
			let unserved = false
			const loss = local ? null : watchLoss(id)

			return {
				media: { kind: "url", url },
				route: "direct",
				classify: async code => {
					if (local && (await previewStreamStatus(id)) !== "present") {
						unserved = true

						return "other"
					}

					// A lost stream's network failure, or its 404's "not supported", is the stream's, even when the first-byte
					// read that tells a format failure apart is served again (the page registered it again meanwhile). A decode
					// failure is the file's whatever happened to the stream.
					if (loss !== null && (await loss.check()) && (code === MEDIA_ERR_NETWORK || code === MEDIA_ERR_SRC_NOT_SUPPORTED)) {
						return "other"
					}

					return await classifyMediaError(code, bytes)
				},
				...(loss === null ? { fallback: () => unserved } : { lost: loss.lost }),
				release: () => {
					loss?.stop()
					releasePreviewStream(id)
					alive()
				},
				demote: () => {
					audioDemotions.add(track.uuid)
				}
			}
		}

		try {
			const stream = await openDecodedAudioStream({ file: track.file, access: "authed", synth })

			if (signal.aborted) {
				stream.release()
				aborted(signal)
			}

			const alive = holdPreviewStreamAlive()
			const loss = isOfflineStreamUrl(stream.url) ? null : watchLoss(previewStreamIdOf(stream.url))

			return {
				media: { kind: "url", url: stream.url },
				route: "transcode",
				...(loss === null ? {} : { lost: loss.lost }),
				// The stream is decodable by construction: a failure of it is the stream's, not the format's.
				classify: async () => {
					await loss?.check()

					return "other"
				},
				release: () => {
					loss?.stop()
					stream.release()
					alive()
				}
			}
		} catch (error) {
			if (isAudioUnsupported(error)) {
				throw new ErrorWithDTO(mediaFailureDTO("format"))
			}

			signal.throwIfAborted()

			if (synth !== undefined) {
				throw new ErrorWithDTO(mediaFailureDTO("other"))
			}

			// The service worker could not take the stream: MediaSource below.
		}
	}

	if (synth !== undefined) {
		throw new ErrorWithDTO(mediaFailureDTO("other"))
	}

	const media = audioMediaSource({ file: track.file, access: "authed" })

	return {
		media: {
			kind: "session",
			attach: (element, onFailure) => media.attach(element, { onFailure })
		},
		route: "session",
		classify: () => Promise.resolve("other"),
		release: () => {
			media.dispose()
		}
	}
}

function bufferedRanges(ranges: TimeRanges): string {
	const parts: string[] = []

	for (let index = 0; index < ranges.length; index++) {
		parts.push(`${ranges.start(index).toFixed(2)}-${ranges.end(index).toFixed(2)}`)
	}

	return parts.join(" ")
}

// The shared element builder. `events` is mutable (via `rebind`) rather than captured once in the
// listener closures: the prefetch element is created with inert events while it warms silently in the
// background, then rebound to the real playback events at the instant the engine promotes it — without
// tearing down and recreating the underlying element, which would lose whatever the browser already
// buffered/decoded.
function createDomAudioAdapterWithPreload(initialEvents: AudioElementEvents, preload: "metadata" | "auto"): AudioElementAdapter {
	const element = document.createElement("audio")
	let events = initialEvents
	let stallListener: StallListener | null = null
	let source: TrackSource | null = null
	// A MediaSource session still attaching: playing waits for it, there is nothing to play before.
	let attaching: Promise<void> | null = null
	// Bumped by whatever refuses a play() still waiting for that attach: the element is not playing yet, so pausing it
	// leaves no trace.
	let refusals = 0
	let failure: { error: MediaError; dto: Promise<ErrorDTO> } | null = null
	// The source handed over last has started loading (its loadstart), so an abort or emptied is its own.
	let sourceStarted = false

	// One classification per failure of the loaded source, shared by the error event and the play() the
	// failure rejects, so whichever reaches the engine first carries the kind and the other is superseded.
	function classifyFailure(): Promise<ErrorDTO> | null {
		const error = element.error

		if (error === null || source === null) {
			return null
		}

		if (failure?.error !== error) {
			failure = { error, dto: source.classify(error.code).then(mediaFailureDTO) }
		}

		return failure.dto
	}

	element.preload = preload
	element.addEventListener("timeupdate", () => {
		events.onTimeUpdate()
	})
	element.addEventListener("durationchange", () => {
		events.onDurationChange()
	})
	element.addEventListener("ended", () => {
		events.onEnded()
	})
	// A pause the browser or the OS made (an interruption, unplugged headphones); the engine tells its own apart. The
	// end of the track and a failure pause the element too, and have their own events.
	element.addEventListener("pause", () => {
		if (element.error === null && !element.ended) {
			events.onPause()
		}
	})
	element.addEventListener("waiting", () => {
		stallListener?.("waiting")
		events.onMediaEvent?.("waiting")
	})
	element.addEventListener("stalled", () => {
		stallListener?.("stalled")
		events.onMediaEvent?.("stalled")
	})
	element.addEventListener("suspend", () => {
		events.onMediaEvent?.("suspend")
	})
	element.addEventListener("playing", () => {
		events.onMediaEvent?.("playing")
	})
	// Handing the element a source aborts and empties the one before, ahead of the new one's loadstart.
	element.addEventListener("loadstart", () => {
		sourceStarted = true
	})
	element.addEventListener("abort", () => {
		if (sourceStarted) {
			events.onMediaEvent?.("abort")
		}
	})
	element.addEventListener("emptied", () => {
		if (sourceStarted) {
			events.onMediaEvent?.("emptied")
		}
	})
	element.addEventListener("error", () => {
		const error = element.error

		events.onError(async () => {
			const dto = await classifyFailure()

			// Null once the element has been handed another source: the failure is of bytes nothing plays.
			return element.error === error ? dto : null
		})
	})

	function sample(): ElementSample {
		return {
			currentTimeMs: element.currentTime * 1000,
			durationMs: Number.isFinite(element.duration) ? element.duration * 1000 : 0,
			paused: element.paused,
			ended: element.ended
		}
	}

	return {
		load: next => {
			refusals++
			source = next
			failure = null
			sourceStarted = false

			if (next.media.kind === "url") {
				attaching = null
				element.src = next.media.url
				element.load()

				return
			}

			element.removeAttribute("src")
			// A failure the session detects itself, while it is still the element's source.
			attaching = next.media.attach(element, (kind: MediaFailureKind) => {
				if (source === next) {
					events.onError(() => Promise.resolve(source === next ? mediaFailureDTO(kind) : null))
				}
			})
		},
		// A rejection carries the element's own classified failure where there is one, so a source the
		// browser cannot play reports its format, whichever of this and the error event comes first. A play the browser
		// refused (no user activation: a background tab, a locked phone) keeps its NotAllowedError: the track is fine.
		play: async () => {
			const waited = attaching
			const asked = refusals

			await waited

			// As a browser rejects a pending play() that a pause or a new source cuts off.
			if (waited !== null && refusals !== asked) {
				throw new DOMException("refused while the session attached", "AbortError")
			}

			// Playing is asked for after a pause still held for a seek (@filen/shared/heldPause): the pause is dropped.
			cancelHeldPause(element)

			await element.play().catch(async (error: unknown) => {
				const classified = await classifyFailure()

				if (classified === null && isPlayRefused(error)) {
					throw error
				}

				throw new ErrorWithDTO(classified ?? mediaFailureDTO("other"))
			})
		},
		pause: () => {
			refusals++
			pauseMedia(element)
		},
		seek: seconds => {
			element.currentTime = seconds
		},
		clear: () => {
			refusals++
			cancelHeldPause(element)
			sourceStarted = false
			element.removeAttribute("src")
			element.load()
		},
		setVolume: volume => {
			element.volume = volume
		},
		setMuted: muted => {
			element.muted = muted
		},
		sample,
		rebind: nextEvents => {
			events = nextEvents
		},
		route: output => output.connect(element),
		watchStalls: listener => {
			stallListener = listener
		},
		diagnostics: () => ({
			code: element.error?.code ?? null,
			message: element.error?.message ?? "",
			networkState: element.networkState,
			readyState: element.readyState,
			currentTimeMs: Math.round(element.currentTime * 1000),
			buffered: bufferedRanges(element.buffered)
		}),
		dispose: () => {
			refusals++
			cancelHeldPause(element)
			element.pause()
			element.removeAttribute("src")
		}
	}
}

// The main playback element — created lazily by the engine, never mounted in JSX, so it survives every
// route change. `preload="metadata"` avoids eagerly streaming the whole file; the SW route (Range/206) and a
// MediaSource session both seek past that point.
export function createDomAudioAdapter(events: AudioElementEvents): AudioElementAdapter {
	return createDomAudioAdapterWithPreload(events, "metadata")
}

// The one-track-ahead warm-up element. `preload="auto"` tells the browser to actively buffer/decode as
// soon as a src is set — the whole point of prefetching (engine.ts's promotePrefetch rebinds this same
// element into the main slot instead of recreating it, preserving that warm buffer).
export function createDomPrefetchAdapter(events: AudioElementEvents): AudioElementAdapter {
	return createDomAudioAdapterWithPreload(events, "auto")
}
