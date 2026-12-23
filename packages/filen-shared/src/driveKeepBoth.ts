import { nameCollisionKey } from "./driveItem"
import { utf8Length, utf8Prefix } from "./utf8"

// The drive's name length limit in UTF-8 bytes (sdk-rs MAX_BYTES).
const MAX_NAME_BYTES = 255
// A counter ` (n)` continues only while n + 1 fits the SDK's u64.
const MAX_COUNTER = 18446744073709551615n
// The most UTF-8 bytes of a random suffix kept, so the suffix always leaves room for the name.
const MAX_RANDOM_BYTES = 32
// A trailing " (edited copy)", " (edited copy n)" or " (edited copy <random>)", any case.
const EDITED_COPY_SUFFIX = / \(edited copy(?: ([^()\s]+))?\)$/i

// `name` as the SDK's keep-both naming (sdk-rs fs/name/keep_both) gives it in a directory holding `taken` (collision
// keys, nameCollisionKey): the name itself when free, else `stem (n).ext` with the smallest free n. A file keeps its
// last extension apart ("a.tar.gz" → "a.tar (1).gz"; a leading dot is no extension); a directory is numbered whole. A
// name already ending in ` (n)` continues from n + 1. The base is cut at a character boundary to stay within 255 bytes,
// the extension folded into it when it leaves no room for the base's first character. NFC, as the SDK stores names.
// The caller adds the result's key to `taken` when it allocates several names in one directory. `random`: for a
// directory whose names cannot all be read (undecryptable), where collisions are unknowable: never the name itself but
// `stem (<random>).ext`, then `stem (<random> 2).ext`… past the known names.
export function driveKeepBothName({
	name,
	isDirectory,
	taken,
	random
}: {
	name: string
	isDirectory: boolean
	taken: { has: (key: string) => boolean }
	random?: string
}): string {
	const normalized = name.normalize("NFC")
	const { stem, extension } = splitExtension(normalized, isDirectory)

	if (random !== undefined) {
		const tag = utf8Prefix(random, MAX_RANDOM_BYTES)

		return firstFreeName(stem, extension, taken, 1, n => (n === 1 ? ` (${tag})` : ` (${tag} ${n})`))
	}

	if (!taken.has(nameCollisionKey(normalized))) {
		return normalized
	}

	const counter = stripCounter(stem)
	let base = counter?.base ?? stem
	let n = counter?.next ?? 1n

	for (;;) {
		const candidate = numberedCandidate(base, n, extension)

		if (!taken.has(nameCollisionKey(candidate))) {
			return candidate
		}

		if (n === MAX_COUNTER) {
			base = stem
			n = 1n
		} else {
			n++
		}
	}
}

// `name` split at its last extension's dot; a leading dot is no extension, a directory has none.
function splitExtension(name: string, isDirectory: boolean): { stem: string; extension: string } {
	const dot = isDirectory ? -1 : name.lastIndexOf(".")

	return dot > 0 ? { stem: name.slice(0, dot), extension: name.slice(dot) } : { stem: name, extension: "" }
}

// The first `base + suffix(n) + extension` (fitted), n = from, from + 1…, that `taken` does not hold. Ends: every n
// gives a distinct suffix, never cut, and `taken` is finite.
function firstFreeName(
	base: string,
	extension: string,
	taken: { has(key: string): boolean },
	from: number,
	suffix: (n: number) => string
): string {
	for (let n = from; ; n++) {
		const candidate = suffixedName(base, suffix(n), extension)

		if (!taken.has(nameCollisionKey(candidate))) {
			return candidate
		}
	}
}

// A trailing ` (n)` split off `stem` when a non-empty base precedes it and n + 1 still fits: the base and n + 1.
function stripCounter(stem: string): { base: string; next: bigint } | undefined {
	if (!stem.endsWith(")")) {
		return undefined
	}

	const open = stem.lastIndexOf(" (")

	if (open <= 0) {
		return undefined
	}

	const digits = stem.slice(open + 2, -1)

	if (digits.length === 0 || !/^[0-9]+$/.test(digits)) {
		return undefined
	}

	const n = BigInt(digits)

	return n >= MAX_COUNTER ? undefined : { base: stem.slice(0, open), next: n + 1n }
}

// `base (n)ext` within MAX_NAME_BYTES.
function numberedCandidate(base: string, n: bigint, extension: string): string {
	return suffixedName(base, ` (${n.toString()})`, extension)
}

// `base + suffix + extension` within MAX_NAME_BYTES (fittedName).
function suffixedName(base: string, suffix: string, extension: string): string {
	return fittedName(base, extension, (fitted, ext) => `${fitted}${suffix}${ext}`)
}

// `label(base, extension)` within MAX_NAME_BYTES of its NFC form, as the SDK stores and measures names: the base cut
// first; an extension that leaves no room for the base's first character is folded into the base and cut with it. What
// `label` adds is never cut. `base` and `extension` are NFC, and `label` holds each once.
export function fittedName(base: string, extension: string, label: (base: string, extension: string) => string): string {
	const whole = label(base, extension).normalize("NFC")
	const overflow = utf8Length(whole) - MAX_NAME_BYTES

	if (overflow <= 0) {
		return whole
	}

	const cut = utf8Prefix(base, utf8Length(base) - overflow)

	return cut.length === 0 && extension.length > 0 ? fittedName(base + extension, "", label) : label(cut, extension).normalize("NFC")
}

// `text` within `maxBytes` UTF-8 bytes, a cut one ending in an ellipsis (3 bytes).
export function ellipsizedUtf8(text: string, maxBytes: number): string {
	return utf8Length(text) <= maxBytes ? text : `${utf8Prefix(text, maxBytes - 3)}…`
}

// The name an edited copy goes up under next to the file it was opened from, in a directory holding `taken` (collision
// keys, nameCollisionKey): "a.txt" → "a (edited copy).txt", then "a (edited copy 2).txt"… The last extension stays
// apart as in driveKeepBothName (no extension or a leading dot: the suffix goes at the end), the base cut to stay within
// 255 bytes. A name that already is an edited copy continues its suffix ("a (edited copy 2).txt" → "a (edited copy
// 3).txt") instead of stacking a second one. `random`: for a directory whose names cannot all be read
// (undecryptable), where collisions are unknowable: "a (edited copy <random>).txt", then "a (edited copy <random>
// 2).txt"… past the known names. NFC, as the SDK stores names.
export function editedCopyName(name: string, taken: { has(key: string): boolean }, random?: string): string {
	const { stem, extension } = splitExtension(name.normalize("NFC"), false)
	const existing = EDITED_COPY_SUFFIX.exec(stem)
	const base = existing !== null && existing.index > 0 ? stem.slice(0, existing.index) : stem

	if (random !== undefined) {
		const tag = utf8Prefix(random, MAX_RANDOM_BYTES)

		return firstFreeName(base, extension, taken, 1, n => (n === 1 ? ` (edited copy ${tag})` : ` (edited copy ${tag} ${n})`))
	}

	const token = base === stem ? undefined : existing?.[1]
	const from = base === stem ? 1 : token === undefined ? 2 : /^[0-9]{1,15}$/.test(token) ? Number(token) + 1 : 1

	return firstFreeName(base, extension, taken, from, n => (n === 1 ? " (edited copy)" : ` (edited copy ${n})`))
}
