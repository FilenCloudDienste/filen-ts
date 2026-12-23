import { languagePreferenceRank, languagesMatch, languageTag, normalizeLanguage, SCRIPT_WEIGHT, variantAgreement } from "./languages"

export interface AudioTrackInfo {
	lang: string | null
	default: boolean
	commentary?: boolean | undefined
}

export interface SelectAudioOptions {
	// Normalised or raw codes, most preferred first (e.g. `navigator.languages`).
	userLanguages: readonly string[]
	// Language remembered for this series (never an index).
	rememberedLang?: string | null
	// A track the user picked in this session; wins over everything.
	explicitIndex?: number | null
	// Whether the browser can play a track without transcoding.
	playable?: (track: AudioTrackInfo, index: number) => boolean
	// Whether a track that isn't playable can be transcoded; without it none is known to be.
	decodable?: (track: AudioTrackInfo, index: number) => boolean
}

function normalizedPreferences(list: readonly string[]): string[] {
	const out: string[] = []

	for (const entry of list) {
		const normalized = normalizeLanguage(entry)

		if (normalized !== null && !out.includes(normalized)) {
			out.push(normalized)
		}
	}

	return out
}

// Index into `tracks`, -1 when there are none.
// Order: explicit pick, remembered series language, then preferred language / default. With no explicit choice, among the
// tracks that qualify: natively playable, then transcodable, then a commentary that can be heard, then the best match unheard.
// The best match is a commentary only when there is nothing else.
export function selectAudioTrack(tracks: readonly AudioTrackInfo[], options: SelectAudioOptions): number {
	const count = tracks.length

	if (count === 0) {
		return -1
	}

	const { explicitIndex, rememberedLang, playable, decodable } = options

	if (explicitIndex !== undefined && explicitIndex !== null && explicitIndex >= 0 && explicitIndex < count) {
		return explicitIndex
	}

	const get = (i: number): AudioTrackInfo => tracks[i] as AudioTrackInfo
	const isCommentary = (i: number): boolean => get(i).commentary === true
	const isPlayable = (i: number): boolean => playable === undefined || playable(get(i), i)
	const isAudible = (i: number): boolean => isPlayable(i) || decodable?.(get(i), i) === true
	const order: number[] = []

	for (let i = 0; i < count; i++) {
		order.push(i)
	}

	if (rememberedLang !== undefined && rememberedLang !== null) {
		const matching = order.filter(i => languagesMatch(get(i).lang, rememberedLang))
		const found =
			matching.find(i => !isCommentary(i) && isPlayable(i)) ??
			matching.find(i => !isCommentary(i) && isAudible(i)) ??
			matching.find(isPlayable) ??
			matching.find(isAudible) ??
			matching.find(i => !isCommentary(i)) ??
			matching[0]

		if (found !== undefined) {
			return found
		}
	}

	const preferences = normalizedPreferences(options.userLanguages)
	const rank = (i: number): number => {
		const r = languagePreferenceRank(get(i).lang, preferences)

		return r === -1 ? preferences.length : r
	}

	order.sort(
		(a, b) =>
			rank(a) - rank(b) ||
			Number(isCommentary(a)) - Number(isCommentary(b)) ||
			Number(get(b).default) - Number(get(a).default) ||
			a - b
	)

	const best = order.find(i => !isCommentary(i)) ?? (order[0] as number)
	const bestLang = normalizeLanguage(get(best).lang)
	const qualifies = (i: number): boolean => i === best || rank(i) < preferences.length || get(i).default

	return (
		order.find(i => qualifies(i) && !isCommentary(i) && isPlayable(i)) ??
		// The best match's own language counts too: a copy that can be heard beats a track with no decoder.
		order.find(i => (qualifies(i) || normalizeLanguage(get(i).lang) === bestLang) && !isCommentary(i) && isAudible(i)) ??
		order.find(i => qualifies(i) && isPlayable(i)) ??
		order.find(i => qualifies(i) && isAudible(i)) ??
		best
	)
}

export interface SubtitleTrackInfo {
	lang: string | null
	forced: boolean
	default: boolean
	// Hearing impaired / SDH / CC.
	hi: boolean
	external: boolean
	// Image formats (PGS, VobSub) and anything else that cannot be rendered.
	unsupported?: boolean
}

export type SubtitleMode = "smart" | "default" | "onlyForced" | "none"

// A remembered choice, language-based so it survives different track layouts.
export interface RememberedSubtitle {
	// A language tag, its script or region included when the picked track stated one ("zh-hant").
	lang: string | null
	forced: boolean
	hi: boolean
	// The user took the track that states no variant though others beside it did. Without it a bare `lang` means any
	// variant, the user's first.
	bare?: true
}

export interface SelectSubtitleOptions {
	mode: SubtitleMode
	// Language of the selected audio track.
	audioLang: string | null
	userLanguages: readonly string[]
	// Remembered per-series choice; "none" = the user turned subtitles off.
	remembered?: RememberedSubtitle | "none" | null
	// A track the user picked in this session, or -1 for off; wins over everything.
	explicitIndex?: number | null
}

export function rememberSubtitle(track: SubtitleTrackInfo): RememberedSubtitle {
	return {
		lang: languageTag(track.lang),
		forced: track.forced,
		hi: track.hi
	}
}

// Sort tiers: external, default, preferred non-forced, preferred forced, forced with undefined language, forced, rest.
function tierOf(track: SubtitleTrackInfo, preferences: readonly string[]): number {
	if (track.external) {
		return 0
	}

	if (track.default) {
		return 1
	}

	const preferred = languagePreferenceRank(track.lang, preferences) !== -1

	if (preferred && !track.forced) {
		return 2
	}

	if (preferred && track.forced) {
		return 3
	}

	if (track.forced && normalizeLanguage(track.lang) === null) {
		return 4
	}

	return track.forced ? 5 : 6
}

// The user's tag for a track's language: the first of `userLanguages` stating a script or region for it.
function preferredVariant(lang: string | null, userLanguages: readonly string[]): string | null {
	return userLanguages.find(entry => languagesMatch(entry, lang) && languageTag(entry) !== normalizeLanguage(entry)) ?? null
}

// The best track in the remembered language: by its flags, then the remembered variant, then the user's, then its place.
// The user's variant comes first when none was remembered.
function findRemembered(tracks: readonly SubtitleTrackInfo[], remembered: RememberedSubtitle, userLanguages: readonly string[]): number {
	const lang = normalizeLanguage(remembered.lang)
	const userVariant = preferredVariant(lang, userLanguages)
	const anyVariant = remembered.bare !== true && languageTag(remembered.lang) === lang
	const [first, second] = anyVariant ? [userVariant, remembered.lang] : [remembered.lang, userVariant]
	let best = -1
	let bestScore = 0

	for (let i = 0; i < tracks.length; i++) {
		const track = tracks[i] as SubtitleTrackInfo

		if (track.unsupported === true || normalizeLanguage(track.lang) !== lang) {
			continue
		}

		const flags = track.forced === remembered.forced ? (track.hi === remembered.hi ? 3 : 2) : track.forced ? 0 : 1

		if (flags === 0) {
			continue
		}

		// An agreement is below 16.
		const score = flags * 256 + variantAgreement(track.lang, first) * 16 + variantAgreement(track.lang, second)

		if (score > bestScore) {
			best = i
			bestScore = score
		}
	}

	return best
}

// Index into `tracks`, -1 for off.
export function selectSubtitleTrack(tracks: readonly SubtitleTrackInfo[], options: SelectSubtitleOptions): number {
	const { explicitIndex, remembered, mode, audioLang } = options

	if (explicitIndex !== undefined && explicitIndex !== null) {
		return explicitIndex >= 0 && explicitIndex < tracks.length && (tracks[explicitIndex] as SubtitleTrackInfo).unsupported !== true
			? explicitIndex
			: -1
	}

	if (remembered === "none") {
		return -1
	}

	if (remembered !== undefined && remembered !== null) {
		const found = findRemembered(tracks, remembered, options.userLanguages)

		if (found !== -1) {
			return found
		}
	}

	if (mode === "none") {
		return -1
	}

	const preferences = normalizedPreferences(options.userLanguages)
	const get = (i: number): SubtitleTrackInfo => tracks[i] as SubtitleTrackInfo
	const keys: { index: number; tier: number; rank: number; variant: number }[] = []

	for (let index = 0; index < tracks.length; index++) {
		const track = get(index)

		if (track.unsupported === true) {
			continue
		}

		const rank = languagePreferenceRank(track.lang, preferences)

		keys.push({
			index,
			tier: tierOf(track, preferences),
			rank: rank === -1 ? preferences.length : rank,
			variant: rank === -1 ? 0 : variantAgreement(track.lang, preferredVariant(track.lang, options.userLanguages))
		})
	}

	const sorted = keys
		.sort(
			(a, b) =>
				a.tier - b.tier ||
				a.rank - b.rank ||
				// The user's script decides whether a track can be read at all; a region is worth less than plain captions.
				Math.floor(b.variant / SCRIPT_WEIGHT) - Math.floor(a.variant / SCRIPT_WEIGHT) ||
				Number(get(a.index).hi) - Number(get(b.index).hi) ||
				b.variant - a.variant ||
				a.index - b.index
		)
		.map(key => key.index)

	if (mode === "onlyForced") {
		return sorted.find(i => get(i).forced) ?? -1
	}

	if (mode === "default") {
		return sorted.find(i => get(i).default || get(i).forced || get(i).external) ?? -1
	}

	// Smart: audio already in a preferred language needs only forced subtitles (foreign parts); otherwise the first preferred
	// track with the dialogue, a forced one only where there is no other.
	const audioNormalized = normalizeLanguage(audioLang)
	const audioPreferred = audioNormalized !== null && preferences.includes(audioNormalized)

	if (audioPreferred) {
		return (
			sorted.find(i => get(i).forced && languagesMatch(get(i).lang, audioLang)) ??
			sorted.find(i => get(i).forced && normalizeLanguage(get(i).lang) === null) ??
			-1
		)
	}

	const preferred = sorted.filter(i => languagePreferenceRank(get(i).lang, preferences) !== -1)

	return preferred.find(i => !get(i).forced) ?? preferred[0] ?? -1
}
