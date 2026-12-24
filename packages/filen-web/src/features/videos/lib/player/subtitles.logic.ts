import {
	languagesMatch,
	languageTag,
	normalizeLanguage,
	selectSubtitleTrack,
	subtitleLanguageTag,
	variantAgreement,
	type RememberedSubtitle,
	type SidecarSubtitleFormat,
	type SmiTrack,
	type SubtitleTrackInfo,
	type VideoProbe
} from "@filen/shared/videos"
import { embeddedSubtitleSupport } from "@/lib/media/playback/embeddedCues"
import type { VideoFileRef, VideoPartView } from "@/workers/videoIndex/view.logic"

// The parser for a sidecar's format, from the one shared table.
export { parseFormatOf } from "@filen/shared/videos"

// The subtitles a part offers: sidecars beside it (read when chosen, one read each) and the tracks inside the
// file. Text tracks inside a Matroska or MP4 file come from the remux engine's taps over what playback reads; image
// formats (PGS, VobSub) and other text formats (TTML, closed captions, a fragmented MP4's text) can't be shown.

// "playback": a text track this browser can only show through a remux that doesn't play the file whole.
export type SubtitleUnavailable = "image" | "embedded" | "playback"

export interface PlayerSubtitleTrack {
	// "s:<stable uuid>" for a sidecar, "e:<track id>" for a track in the file.
	id: string
	// The language with the script or region stated for it ("zh-hant").
	lang: string | null
	// Set when the item has another written variant of this language too, so its label names the variant.
	namesVariant?: true
	// Title from the name or the track ("Commentary"); may be empty.
	title: string
	forced: boolean
	hi: boolean
	isDefault: boolean
	external: boolean
	file: VideoFileRef | null
	format: SidecarSubtitleFormat | null
	// A SAMI file's class this track shows; absent for its first (or only) class and for every other format.
	smiClass?: string
	unavailable: SubtitleUnavailable | null
}

// A SAMI file's language classes, as its content names them (the sidecar reader reads them).
export type SmiClasses = readonly Pick<SmiTrack, "className" | "lang">[]

// What the subtitle menu's choice is: Smart (resolved per item), off, or one track.
export type SubtitleChoice = { kind: "auto" } | { kind: "off" } | { kind: "track"; id: string }

// The languages `tracks` hold in several written variants (Simplified and Traditional Chinese): only their labels name
// the variant, so a lone "en-US" stays "English".
export function variantLanguages(tracks: readonly { lang: string | null }[]): ReadonlySet<string> {
	const tags = new Map<string, string>()
	const several = new Set<string>()

	for (const track of tracks) {
		const language = normalizeLanguage(track.lang)
		const tag = languageTag(track.lang)

		if (language === null || tag === null) {
			continue
		}

		const known = tags.get(language)

		if (known === undefined) {
			tags.set(language, tag)
		} else if (known !== tag) {
			several.add(language)
		}
	}

	return several
}

// `smiClasses` (by file uuid): a SAMI file with several classes is one track per class. The first keeps the file's
// own id, so a choice made before its classes were read still holds. `embeddedTextBlocked`: the player found that no
// remux plays this file whole here (PlayerSnapshot.embeddedTextBlocked).
export function subtitleTracksOf(
	part: VideoPartView,
	probe: VideoProbe | null,
	smiClasses?: ReadonlyMap<string, SmiClasses>,
	embeddedTextBlocked = false
): PlayerSubtitleTrack[] {
	const tracks: PlayerSubtitleTrack[] = []

	for (const subtitle of part.subtitles) {
		const track: PlayerSubtitleTrack = {
			id: `s:${subtitle.file.stableUuid}`,
			lang: subtitleLanguageTag(subtitle.file.name, subtitle.language),
			title: subtitle.title,
			forced: subtitle.forced,
			hi: subtitle.sdh,
			isDefault: subtitle.isDefault,
			external: true,
			file: subtitle.file,
			format: subtitle.format,
			unavailable: subtitle.format === "pgs" || subtitle.format === "vobsub" ? "image" : null
		}
		const classes = subtitle.format === "smi" ? smiClasses?.get(subtitle.file.uuid) : undefined

		if (classes === undefined || classes.length < 2) {
			tracks.push(track)

			continue
		}

		classes.forEach((smi, index) => {
			tracks.push({
				...track,
				id: index === 0 ? track.id : `${track.id}:${smi.className}`,
				// The class in the file name's own language keeps the variant the name states.
				lang: smi.lang === null || languagesMatch(smi.lang, track.lang) ? track.lang : smi.lang,
				// Told apart by the class's name when its style names no language, by its place when it has no name either.
				title:
					smi.lang !== null || track.title.length > 0
						? track.title
						: smi.className.length > 0
							? smi.className
							: `#${String(index + 1)}`,
				isDefault: track.isDefault && index === 0,
				...(index === 0 ? {} : { smiClass: smi.className })
			})
		})
	}

	for (const sub of probe?.subs ?? []) {
		const support = probe === null ? "unsupported" : embeddedSubtitleSupport(probe, sub)

		tracks.push({
			id: `e:${String(sub.id)}`,
			lang: sub.lang,
			title: sub.name ?? "",
			forced: sub.forced,
			hi: sub.hi,
			isDefault: sub.def,
			external: false,
			file: null,
			format: null,
			unavailable: support === "text" ? (embeddedTextBlocked ? "playback" : null) : support === "image" ? "image" : "embedded"
		})
	}

	const several = variantLanguages(tracks)

	if (several.size > 0) {
		for (const track of tracks) {
			if (several.has(normalizeLanguage(track.lang) ?? "")) {
				track.namesVariant = true
			}
		}
	}

	return tracks
}

function selectionInfo(track: PlayerSubtitleTrack): SubtitleTrackInfo {
	return {
		lang: track.lang,
		forced: track.forced,
		default: track.isDefault,
		hi: track.hi,
		external: track.external,
		unsupported: track.unavailable !== null
	}
}

// The track a choice shows; null for none. Smart takes the series' remembered choice into account. `probed` false (the
// file's own tracks and its audio's language not known yet): only a sidecar picked or remembered shows, and Smart waits.
export function resolveSubtitleChoice(params: {
	choice: SubtitleChoice
	tracks: readonly PlayerSubtitleTrack[]
	audioLang: string | null
	userLanguages: readonly string[]
	remembered: RememberedSubtitle | "none" | null
	probed?: boolean
}): PlayerSubtitleTrack | null {
	const { choice, tracks, probed = true } = params

	if (choice.kind === "off") {
		return null
	}

	// A track the item doesn't have (a stale link) is no choice at all: Smart decides, with the series' memory.
	const picked = choice.kind === "track" ? tracks.find(entry => entry.id === choice.id) : undefined

	if (picked !== undefined) {
		return picked.unavailable === null ? picked : null
	}

	// It may be a track in the file.
	if (choice.kind === "track" && !probed) {
		return null
	}

	const index = selectSubtitleTrack(tracks.map(selectionInfo), {
		mode: probed ? "smart" : "none",
		audioLang: params.audioLang,
		userLanguages: params.userLanguages,
		remembered: params.remembered
	})

	return tracks[index] ?? null
}

// The series' remembered subtitle is stored as one register value: the language tag, plus "|f" for forced and "|h"
// for hearing impaired and "|b" for a track that states no variant, picked beside one that does; null = off. Older
// versions read the tag as its language and skip a flag they don't know.
export function encodeRememberedSubtitle(track: PlayerSubtitleTrack | null): string | null {
	if (track === null) {
		return null
	}

	const lang = languageTag(track.lang) ?? "und"
	const bare = track.namesVariant === true && lang === normalizeLanguage(track.lang)

	return `${lang}${track.forced ? "|f" : ""}${track.hi ? "|h" : ""}${bare ? "|b" : ""}`
}

export function decodeRememberedSubtitle(value: string | null | undefined): RememberedSubtitle | "none" | null {
	if (value === undefined) {
		return null
	}

	if (value === null) {
		return "none"
	}

	const [lang = "", ...flags] = value.split("|")

	return {
		lang: lang === "und" || lang.length === 0 ? null : languageTag(lang),
		forced: flags.includes("f"),
		hi: flags.includes("h"),
		...(flags.includes("b") ? { bare: true } : {})
	}
}

// The track C brings back after subtitles were turned off: the same track when the item still has it, else one
// in the same language with the same forced and hearing-impaired flags (the next episode's sidecar), the same variant
// of it first. Null when nothing matches.
export function restoreSubtitleTrack(tracks: readonly PlayerSubtitleTrack[], last: PlayerSubtitleTrack | null): PlayerSubtitleTrack | null {
	if (last === null) {
		return null
	}

	const usable = tracks.filter(track => track.unavailable === null)
	const same = usable.find(track => track.id === last.id)

	if (same !== undefined) {
		return same
	}

	const lang = normalizeLanguage(last.lang)
	// A stable sort: tracks that agree alike keep their order.
	const inLanguage = usable
		.filter(track => normalizeLanguage(track.lang) === lang)
		.sort((a, b) => variantAgreement(b.lang, last.lang) - variantAgreement(a.lang, last.lang))

	return inLanguage.find(track => track.forced === last.forced && track.hi === last.hi) ?? inLanguage.find(track => !track.forced) ?? null
}

// The track C turns on: the one it brings back, else what Smart shows under foreign audio (the first track in a user
// language, a forced one only where there is no other).
export function subtitleTrackToShow(
	tracks: readonly PlayerSubtitleTrack[],
	last: PlayerSubtitleTrack | null,
	userLanguages: readonly string[]
): PlayerSubtitleTrack | null {
	return (
		restoreSubtitleTrack(tracks, last) ??
		resolveSubtitleChoice({ choice: { kind: "auto" }, tracks, audioLang: null, userLanguages, remembered: null })
	)
}

// The embedded track number a choice shows, null for a sidecar or none.
export function embeddedTrackNumber(track: PlayerSubtitleTrack | null): number | null {
	if (track === null || track.external || !track.id.startsWith("e:")) {
		return null
	}

	const number = Number(track.id.slice(2))

	return Number.isSafeInteger(number) ? number : null
}

// A subtitle choice holds for the item it was made on; any other item starts from Smart.
export interface ItemSubtitleChoice {
	key: string | null
	choice: SubtitleChoice
}

export function subtitleChoiceFor(state: ItemSubtitleChoice, itemKey: string | null): SubtitleChoice {
	return state.key !== null && state.key === itemKey ? state.choice : { kind: "auto" }
}
