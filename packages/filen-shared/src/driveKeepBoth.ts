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

export type HeldKind = "file" | "directory"

// What holds a name in a directory. `item`: absent for a name an upload still under way claims.
export interface HeldName<Item extends { data: { uuid: string } } = { data: { uuid: string } }> {
	readonly kind: HeldKind
	readonly item?: Item
}

// Name conflicts of items written into a directory (uploads, moves): which of them clash with the names it holds (by
// collision key, nameCollisionKey) or with each other, and the names the user's choices give them.

export interface ConflictCandidate {
	name: string
	isDirectory: boolean
	// A moved item's own: the directory holding it already is no conflict.
	uuid?: string
}

export interface NameConflict {
	// Into the candidates.
	index: number
	name: string
	isDirectory: boolean
	existing: HeldKind
}

// The candidates whose names `held` holds, or an earlier candidate of the same batch takes.
export function findNameConflicts(candidates: readonly ConflictCandidate[], held: ReadonlyMap<string, HeldName>): NameConflict[] {
	const conflicts: NameConflict[] = []
	const batch = new Map<string, HeldKind>()

	for (const [index, candidate] of candidates.entries()) {
		const key = nameCollisionKey(candidate.name)
		const holder = held.get(key)
		const existing =
			holder !== undefined && (candidate.uuid === undefined || holder.item?.data.uuid !== candidate.uuid)
				? holder.kind
				: batch.get(key)

		if (existing !== undefined) {
			conflicts.push({ index, name: candidate.name, isDirectory: candidate.isDirectory, existing })
		} else {
			batch.set(key, candidate.isDirectory ? "directory" : "file")
		}
	}

	return conflicts
}

export type ConflictOperation = "upload" | "move"

// Replace: a file onto a file becomes its new version (an upload's finalize, and the server's move, both version it).
// Merge: an uploaded directory onto a directory (createDir returns the existing one). Neither exists for a directory
// moved onto anything (the SDK has no overwriting move) or a file onto a directory and back.
export type ConflictChoice = "replace" | "merge" | "keepBoth" | "skip"

// What a merge does with a file the directory it merges into already holds.
export type NestedPolicy = "replace" | "skip" | "keepBoth"

export interface ConflictAnswer {
	// One per conflict, in order.
	choices: ConflictChoice[]
	// For every merge, or one per conflict, in order.
	nested: NestedPolicy | readonly NestedPolicy[]
}

// The policy of the merge that answers the conflict at `position`.
export function nestedPolicyOf(answer: ConflictAnswer, position: number): NestedPolicy {
	return typeof answer.nested === "string" ? answer.nested : (answer.nested[position] ?? "skip")
}

export function primaryChoice(
	conflict: Pick<NameConflict, "isDirectory" | "existing">,
	operation: ConflictOperation
): "replace" | "merge" | undefined {
	if (!conflict.isDirectory && conflict.existing === "file") {
		return "replace"
	}

	return operation === "upload" && conflict.isDirectory && conflict.existing === "directory" ? "merge" : undefined
}

// `choice` made for one conflict applied to another: Replace and Merge stand for the conflict's own primary choice, and
// one it has none of keeps both.
export function choiceFor(
	conflict: Pick<NameConflict, "isDirectory" | "existing">,
	operation: ConflictOperation,
	choice: ConflictChoice
): ConflictChoice {
	if (choice !== "replace" && choice !== "merge") {
		return choice
	}

	return primaryChoice(conflict, operation) ?? "keepBoth"
}

export type ResolvedName =
	| { action: "keep"; name: string }
	| { action: "merge"; name: string }
	| { action: "rename"; name: string }
	| { action: "skip" }

// What each candidate becomes: its name kept (no conflict, or Replace), merged, renamed (Keep both, the SDK's naming
// free of every held name and every other candidate's) or skipped. Without an answer (a cancel) every conflict skips.
export function resolveNames({
	candidates,
	held,
	conflicts,
	answer
}: {
	candidates: readonly ConflictCandidate[]
	held: ReadonlyMap<string, HeldName>
	conflicts: readonly NameConflict[]
	answer: ConflictAnswer | null
}): ResolvedName[] {
	const choices = new Map<number, ConflictChoice>()

	for (const [position, conflict] of conflicts.entries()) {
		choices.set(conflict.index, answer?.choices[position] ?? "skip")
	}

	const taken = new Set(held.keys())

	for (const candidate of candidates) {
		taken.add(nameCollisionKey(candidate.name))
	}

	return candidates.map((candidate, index): ResolvedName => {
		switch (choices.get(index)) {
			case undefined:
			case "replace":
				return { action: "keep", name: candidate.name }
			case "merge":
				return { action: "merge", name: candidate.name }
			case "skip":
				return { action: "skip" }
			case "keepBoth": {
				const name = driveKeepBothName({ name: candidate.name, isDirectory: candidate.isDirectory, taken })

				taken.add(nameCollisionKey(name))

				return { action: "rename", name }
			}
		}
	})
}
