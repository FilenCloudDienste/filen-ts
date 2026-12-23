import { EMOJI_DATA } from "./emojiData.gen"
import { applySkinTone, SKIN_TONES, type SkinTone } from "./skinTone"

// The full Unicode emoji set (emojiData.gen.ts) and the skin tones. Kept behind the "@filen/shared/emojis/standard"
// subpath, off the barrel, so the ~130 KB string is only loaded where a chat surface imports it.
export { EMOJI_DATA, EMOJI_GROUPS } from "./emojiData.gen"
export { applySkinTone, SKIN_TONES, type SkinTone } from "./skinTone"

// A message's `:name:` or `:name::skin-tone-N:` token (the old web app's emoji-mart form, N 2 to 6 for the five tones,
// 1 for the default) as its shortcode and skin tone.
export function parseShortcodeToken(raw: string): { shortcode: string; tone: SkinTone } {
	const match = /^:([^:]+):(?::skin-tone-(\d+):)?$/.exec(raw)
	const shortcode = match?.[1] ?? raw.replaceAll(":", "")
	const tone = SKIN_TONES.find(entry => entry === Number(match?.[2] ?? "1") - 1) ?? 0

	return { shortcode, tone }
}

type ShortcodeGlyph = readonly [char: string, toneParts: string]

let glyphs: Map<string, ShortcodeGlyph> | null = null

function parseGlyphs(): Map<string, ShortcodeGlyph> {
	const parsed = new Map<string, ShortcodeGlyph>()

	for (const line of EMOJI_DATA.split("\n")) {
		const [char = "", , , codes = "", toneParts = ""] = line.split("\t")

		if (codes.length === 0) {
			continue
		}

		const glyph: ShortcodeGlyph = [char, toneParts]

		for (const code of codes.split(" ")) {
			parsed.set(code, glyph)
		}
	}

	return parsed
}

// The glyph a standard shortcode stands for, in skin tone `tone`, or undefined for an unknown one. For a client that only
// renders shortcodes: the data is split on the first call into nothing but this lookup, without names or keywords. The
// custom pack owns the shortcodes both sets have, so ask it first.
export function glyphForShortcode(shortcode: string, tone: SkinTone): string | undefined {
	glyphs ??= parseGlyphs()

	const glyph = glyphs.get(shortcode)

	return glyph !== undefined ? applySkinTone(glyph[0], glyph[1], tone) : undefined
}
