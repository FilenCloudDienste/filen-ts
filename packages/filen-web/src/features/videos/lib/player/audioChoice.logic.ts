import { isAudioDecodable, selectAudioTrack, type VideoProbe } from "@filen/shared/videos"

// The audio track an item starts on, the same for the player and the detail page's select and Direct/Remux badge:
// the series' remembered language, then the user's languages and the file's default, preferring a track this browser
// plays without converting, then one the player can convert or copy, and a commentary only over silence.

const NATIVE_AUDIO: ReadonlySet<string> = new Set(["aac", "mp3", "opus", "vorbis", "flac"])

interface AudioPlatform {
	AudioEncoder?: unknown
	MediaSource?: { isTypeSupported(type: string): boolean }
	ManagedMediaSource?: { isTypeSupported(type: string): boolean }
}

function platform(): AudioPlatform {
	return globalThis
}

// Whether the player's remux gives a track that isn't native a sound here: converted, which takes the browser's own
// encoder, or copied as it is (AC-3 in a Safari without one, ALAC, which has no decoder).
function canRemuxAudio({ codec, codecString }: Pick<VideoProbe["audio"][number], "codec" | "codecString">): boolean {
	const { AudioEncoder, MediaSource, ManagedMediaSource } = platform()

	if (AudioEncoder !== undefined && codec !== null && isAudioDecodable(codec)) {
		return true
	}

	const source = MediaSource ?? ManagedMediaSource

	return source !== undefined && codecString !== null && source.isTypeSupported(`audio/mp4; codecs="${codecString}"`)
}

export function defaultAudioIndex({
	probe,
	rememberedLang,
	userLanguages
}: {
	probe: Pick<VideoProbe, "audio">
	rememberedLang: string | null
	userLanguages: readonly string[]
}): number {
	return selectAudioTrack(
		probe.audio.map(track => ({ lang: track.lang, default: track.def, commentary: track.commentary })),
		{
			userLanguages,
			rememberedLang,
			playable: (_track, index) => {
				const codec = probe.audio[index]?.codec ?? null

				return codec !== null && NATIVE_AUDIO.has(codec)
			},
			decodable: (_track, index) => {
				const track = probe.audio[index]

				return track !== undefined && canRemuxAudio(track)
			}
		}
	)
}
