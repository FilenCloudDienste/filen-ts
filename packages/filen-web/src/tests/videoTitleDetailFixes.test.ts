import { afterEach, describe, expect, it, vi } from "vitest"
import { NO_FILE, type VideoLibrary, type VideoProbe } from "@filen/shared/videos"
import type { TFunction } from "i18next"

const { sdkApi, library } = vi.hoisted(() => ({
	sdkApi: { downloadFileBytes: vi.fn() },
	library: { playableFiles: vi.fn() }
}))

vi.mock("@/lib/sdk/client", () => ({ sdkApi }))
vi.mock("@/features/videos/lib/index", () => ({ videoLibrary: library }))
vi.mock("@/lib/storage/adapter", () => ({
	kvGetJson: () => Promise.resolve(null),
	kvSetJson: () => Promise.resolve(),
	kvKeys: () => Promise.resolve([]),
	kvEntriesJson: () => Promise.resolve([]),
	kvEntriesJsonInSlices: () => Promise.resolve([]),
	kvDelete: () => Promise.resolve()
}))

import { defaultAudioIndex } from "@/features/videos/lib/player/audioChoice.logic"
import { resolveSubtitleChoice, type PlayerSubtitleTrack } from "@/features/videos/lib/player/subtitles.logic"
import { NFO_MAX_BYTES, readNfo } from "@/features/videos/lib/nfoReader"
import { countedSeasons, detailHeaderMode, detailSlots, seasonLayout, timeLeftText } from "@/features/videos/lib/titleDetail.logic"
import { artCandidates, probeLandscapeCover } from "@/features/videos/lib/artwork.logic"
import type { VideoSeasonView } from "@/workers/videoIndex/view.logic"
import { title } from "@/tests/support/videoHome"

function audio(codec: string, lang: string, def: boolean): VideoProbe["audio"][number] {
	return { id: 1, codec: codec as never, codecString: null, ch: 6, rate: 48000, lang, name: null, def, forced: false, commentary: false }
}

function track(id: string, lang: string): PlayerSubtitleTrack {
	return { id, lang, title: "", forced: false, hi: false, isDefault: false, external: true, file: null, format: "srt", unavailable: null }
}

afterEach(() => {
	vi.unstubAllGlobals()
})

describe("title page", () => {
	it.each([
		// A scope film named 1080p, a cropped 720p and a portrait clip.
		[1920, 800, 1080, ["1080p"]],
		[1280, 534, 0, ["720p"]],
		[1080, 1920, 0, ["1080p"]],
		[3840, 1608, 0, ["4K"]],
		// The probe found the track but not its size: what the name says.
		[0, 0, 1080, ["1080p"]]
	])("badges a %ix%i picture (name height %i) by its nominal height", (w, h, height, badges) => {
		const probe = { durationSec: null, video: { w, h, transfer: "sdr" }, audio: [], subs: [] } as unknown as VideoProbe

		expect(detailSlots({ probe, part: null, height, nfoRuntimeMinutes: null, resumeSec: 0, now: 0 }).badges).toEqual({
			state: "ready",
			value: badges
		})
	})

	it("starts on the audio track the player would: a natively playable track over a default one needing conversion", () => {
		const probe = { audio: [audio("ac3", "eng", true), audio("aac", "eng", false)] }

		expect(defaultAudioIndex({ probe, rememberedLang: null, userLanguages: ["en"] })).toBe(1)
		expect(
			defaultAudioIndex({
				probe: { audio: [audio("aac", "eng", true), audio("aac", "deu", false)] },
				rememberedLang: "deu",
				userLanguages: ["en"]
			})
		).toBe(1)
	})

	it.each([null, "en"])(
		"starts on the film's audio, not on a commentary this browser plays without converting (remembered %s)",
		rememberedLang => {
			const base = { rememberedLang, userLanguages: ["en"] }
			const commentary = { ...audio("aac", "eng", false), commentary: true }

			vi.stubGlobal("AudioEncoder", vi.fn())

			for (const codec of ["ac3", "eac3", "dts"]) {
				expect(defaultAudioIndex({ ...base, probe: { audio: [audio(codec, "eng", true), commentary] } })).toBe(0)
			}

			// TrueHD has no decoder here: its AC-3 copy, else the commentary, rather than silence.
			expect(
				defaultAudioIndex({ ...base, probe: { audio: [audio("truehd", "eng", true), audio("ac3", "eng", false), commentary] } })
			).toBe(1)
			expect(defaultAudioIndex({ ...base, probe: { audio: [audio("truehd", "eng", true), commentary] } })).toBe(1)
		}
	)

	it("starts on the commentary where the film's audio would be silent: a browser without audio encoders", () => {
		const base = { rememberedLang: null, userLanguages: ["en"] }
		const commentary = { ...audio("aac", "eng", false), commentary: true }
		const ac3 = { ...audio("ac3", "eng", true), codecString: "ac-3" }

		vi.stubGlobal("AudioEncoder", undefined)
		expect(defaultAudioIndex({ ...base, probe: { audio: [audio("dts", "eng", true), commentary] } })).toBe(1)
		expect(defaultAudioIndex({ ...base, probe: { audio: [ac3, commentary] } })).toBe(1)

		// Safari takes AC-3 without converting it.
		vi.stubGlobal("ManagedMediaSource", { isTypeSupported: (type: string) => type === 'audio/mp4; codecs="ac-3"' })
		expect(defaultAudioIndex({ ...base, probe: { audio: [ac3, commentary] } })).toBe(0)
		expect(defaultAudioIndex({ ...base, probe: { audio: [audio("dts", "eng", true), commentary] } })).toBe(1)
	})

	it("starts on a track the browser plays as it is though nothing here decodes it (ALAC in Safari)", () => {
		const base = { rememberedLang: null, userLanguages: ["en"] }
		const probe = {
			audio: [
				{ ...audio("alac", "eng", true), codecString: "alac" },
				{ ...audio("aac", "eng", false), commentary: true }
			]
		}

		vi.stubGlobal("AudioEncoder", vi.fn())
		expect(defaultAudioIndex({ ...base, probe })).toBe(1)

		vi.stubGlobal("MediaSource", { isTypeSupported: (type: string) => type === 'audio/mp4; codecs="alac"' })
		expect(defaultAudioIndex({ ...base, probe })).toBe(0)
	})

	it("falls back to Smart for a subtitle id the item doesn't have", () => {
		const tracks = [track("s:en", "eng"), track("s:de", "deu")]
		const base = { tracks, audioLang: "deu", userLanguages: ["en"], remembered: null }

		expect(resolveSubtitleChoice({ ...base, choice: { kind: "track", id: "s:gone" } })?.id).toBe(
			resolveSubtitleChoice({ ...base, choice: { kind: "auto" } })?.id
		)
		expect(resolveSubtitleChoice({ ...base, choice: { kind: "track", id: "s:de" } })?.id).toBe("s:de")
		expect(resolveSubtitleChoice({ ...base, choice: { kind: "off" } })).toBeNull()
	})

	it("refuses an NFO over 256 KiB by the index's size, without asking for the file", async () => {
		await expect(readNfo({ stableUuid: "big-s", uuid: "big-u", name: "movie.nfo", size: NFO_MAX_BYTES + 1 })).resolves.toBeNull()
		expect(library.playableFiles).not.toHaveBeenCalled()
		expect(sdkApi.downloadFileBytes).not.toHaveBeenCalled()
		expect(NFO_MAX_BYTES).toBe(256 * 1024)
	})

	it("counts and marks a specials-only series by its specials", () => {
		const specials: VideoSeasonView = { number: 0, dirUuid: "", poster: null, backdrop: null, nfo: null, episodes: [] }
		const withEpisodes = {
			...specials,
			episodes: [{ season: 0, episode: 1, episodeEnd: 1, date: 0, title: "", dateAdded: 0, versions: [] }]
		}
		const layout = seasonLayout([withEpisodes])

		expect(layout.regular).toHaveLength(0)
		expect(countedSeasons(layout)).toEqual([withEpisodes])
		expect(countedSeasons(seasonLayout([withEpisodes, { ...withEpisodes, number: 1 }])).map(season => season.number)).toEqual([1])
	})

	it("words time left the same on every title page", () => {
		const t = ((key: string, values: Record<string, unknown>) =>
			key === "detailTimeLeft"
				? `${String(values["time"])} left`
				: key === "videosHomeRuntimeHours"
					? `${String(values["hours"])}h ${String(values["minutes"])}m`
					: `${String(values["minutes"])}m`) as unknown as TFunction<"videos">

		expect(timeLeftText(21 * 60, t)).toBe("21m left")
		expect(timeLeftText(91 * 60, t)).toBe("1h 31m left")
	})

	it("lets a Matroska landscape cover drive the backdrop once the probe records it", () => {
		const library: VideoLibrary = {
			classifierVersion: 1,
			videos: [
				{ file: 0, container: "mkv", unsupported: false, height: 0, subtitles: [], nfo: NO_FILE, thumb: NO_FILE, edl: NO_FILE }
			],
			movies: [
				{
					id: "m",
					title: "M",
					sortName: "M",
					year: 0,
					mergeKey: "",
					roots: [0],
					nfo: NO_FILE,
					art: { poster: NO_FILE, backdrop: NO_FILE, logo: NO_FILE },
					versions: [{ label: "", parts: [0] }],
					extras: [],
					dateAdded: 0,
					disc: false
				}
			],
			series: [],
			others: []
		}
		const movie = library.movies[0]

		if (movie === undefined) {
			throw new Error("fixture")
		}

		expect(artCandidates(library, { kind: "movie", movie }, "b").map(candidate => candidate.source)).toEqual([
			"embedded",
			"frame",
			"gradient"
		])

		const probe = { cover: null } as unknown as VideoProbe

		expect(probeLandscapeCover(probe)).toBeNull()
		expect(probeLandscapeCover({ ...probe, coverLand: { offset: 10, size: 20, mime: "image/jpeg" } })).toEqual({
			offset: 10,
			size: 20,
			mime: "image/jpeg"
		})
		expect(detailHeaderMode(title("m"), true)).toBe("backdrop")
		expect(detailHeaderMode(title("m"), false)).toBe("band")
	})
})
