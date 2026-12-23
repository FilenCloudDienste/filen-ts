import { parseName, encodeName } from "@filen/sdk-rs"
import {
	canonicalUploadName,
	driveKeepBothName,
	nameCollisionKey,
	resolveUploadName,
	type SdkNameRules,
	type UploadName
} from "@filen/shared"

function nameOrNull(check: (name: string) => string, name: string): string | null {
	try {
		return check(name)
	} catch {
		return null
	}
}

const SDK_NAME_RULES: SdkNameRules = {
	parse: name => nameOrNull(parseName, name),
	encode: name => nameOrNull(encodeName, name)
}

// Canonical remote name for everything an upload sends to or compares against the SDK (@filen/shared
// canonicalUploadName): parseName's NFC form for an accepted name, encodeName's stand-in for a refused one, null when
// none fits (empty, or the encoding passes 255 bytes).
//
// Camera upload keys its dedup tree on it: the upload name, the local dedup key and the remote listing key (the name
// exactly as stored) must all derive from the same string, or an asset re-uploads on every pass. parseName keeps every
// accepted name byte-identical for ASCII, and never re-encodes a valid fullwidth "：" (routine in CJK album titles).
//
// Both are pure, synchronous Rust calls; the memo keeps the FFI hop off the hot path (it grows with the distinct names
// seen and lives for the process).
const canonicalRemoteNameCache = new Map<string, string | null>()

export function canonicalRemoteName(name: string): string | null {
	const cached = canonicalRemoteNameCache.get(name)

	if (cached !== undefined) {
		return cached
	}

	const canonical = canonicalUploadName(name, SDK_NAME_RULES)

	canonicalRemoteNameCache.set(name, canonical)

	return canonical
}

// The name a picked or shared file uploads under: its canonical name, skipped for the OS's junk, invalid when none fits
// (it then uploads under its own name, for the SDK to refuse).
export function uploadName(name: string): UploadName {
	return resolveUploadName(name, canonicalRemoteName)
}

// The upload name, or the name as given when none fits; null for the OS's junk.
export function uploadNameOrOwn(name: string): string | null {
	const resolved = uploadName(name)

	return resolved.kind === "skip" ? null : resolved.kind === "name" ? resolved.name : name
}

// The final names of one upload batch, as the server keeps one file per name: a name the directory (`held`, by collision
// key, asked anew for every file) or an earlier file of the batch has is numbered as the SDK numbers it, unless the user
// chose to replace the file holding it (`replace`), which one file of the batch does. `names`: those the batch is
// expected to upload under, which a number never takes. The returned function is synchronous, so a file whose name
// settles only after a conversion never keeps the others waiting: call it once per file, right before its upload.
export function uploadNameSettler({
	names,
	held,
	replace
}: {
	names: readonly string[]
	held: { has: (key: string) => boolean }
	replace: ReadonlySet<string>
}): (name: string) => string {
	const expected = new Set(names.map(nameCollisionKey))
	const given = new Set<string>()
	const taken = { has: (key: string) => expected.has(key) || given.has(key) || held.has(key) }

	return name => {
		const key = nameCollisionKey(name)
		let settled = name

		if (given.has(key) || (held.has(key) && !replace.has(key))) {
			settled = driveKeepBothName({ name, isDirectory: false, taken })
		}

		given.add(nameCollisionKey(settled))

		return settled
	}
}
