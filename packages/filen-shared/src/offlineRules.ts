import { nameCollisionKey } from "./driveItem"

// What counts as "gone" or "changed" for an offline copy, shared by every app that keeps one. No SDK imports:
// parent tags and error kinds are compared as strings, as sdkRetryPolicy.ts and sharingRole.ts do. The parent
// tags are the napi and uniffi shape (`{ tag: "Trash" }`); a wasm `ParentUuid` is a plain string and does not apply.
// Rules the predicates below do not encode, which every caller keeps:
// - Identity is the uuid. A content change gives a file a new uuid under the same name key in the same parent (at the
//   shared-with-me root, which is no single parent, see sharedRootFilesByNameKey).
// - An adopted new version is stored before the old copy is dropped, so a failed download never loses the copy.
// - Undecryptable metadata never deletes: an item whose name cannot be read is neither matched nor removed by it.
// - A degraded listing never deletes by itself. A trashed or deleted item, or a revoked share, removes its copy.
// - Trash containment is one level: the item's parent directory's own parent tag.

// Callers outside the root index import subpaths only, so the name key, the share identity and the network error kinds
// are reachable here as well (same bindings).
export { nameCollisionKey } from "./driveItem"
export { shareIdentityFromRole } from "./sharingRole"
export { isNetworkClassErrorKind, isTlsVerificationErrorKind } from "./sdkRetryPolicy"

export interface ParentTagLike {
	tag: string
}

export function isTrashParent(parent: ParentTagLike): boolean {
	return parent.tag === "Trash"
}

// True when the copy goes; false narrows to the alive remote.
export function isGoneOrTrashed<T extends { parent: ParentTagLike }>(remote: T | undefined): remote is undefined {
	return remote === undefined || isTrashParent(remote.parent)
}

// A listing that failed with one of these kinds means the directory is gone or no longer readable by this
// account. The names are the same on napi, uniffi and wasm. Kinds arrive as names: napi and uniffi `ErrorKind` is
// numeric, so callers map it first (`errorKindName` on napi, `ErrorKind[kind]` on uniffi).
export function isGoneListingErrorKind(kind: string | undefined): boolean {
	return kind === "FolderNotFound" || kind === "WrongPassword"
}

export function isListingDegraded(counts: { scanErrors: number; unreadableListedFiles: number }): boolean {
	return counts.scanErrors > 0 || counts.unreadableListedFiles > 0
}

export function isSyncableContextTag(tag: string): boolean {
	return tag !== "Linked"
}

// A lookup that threw and a missing parent uuid stay with the caller.
export type ParentLookupVerdict = "alive" | "trashContained" | "unresolvable"

// The account root is never trashed, so it is alive whatever the lookup returned.
export function classifyParentLookup(parentDir: { parent: ParentTagLike } | undefined, isAccountRoot: boolean): ParentLookupVerdict {
	if (isAccountRoot) {
		return "alive"
	}

	if (parentDir === undefined) {
		return "unresolvable"
	}

	return isTrashParent(parentDir.parent) ? "trashContained" : "alive"
}

// Files with an unreadable name are left out. On a key collision the last file wins.
export function filesByNameKey<T>(files: Iterable<T>, nameOf: (file: T) => string | null): Map<string, T> {
	const byName = new Map<string, T>()

	for (const file of files) {
		const name = nameOf(file)

		if (name !== null) {
			byName.set(nameCollisionKey(name), file)
		}
	}

	return byName
}

// filesByNameKey for one file that vanished from the shared-with-me root, which lists every sharer's files from any of
// their directories, so names repeat there. Holds the file's name key only when a single listed file of the same sharer
// has it: any other could be an unrelated file. `sharer`: the sharer's user id; null (unknown) counts everyone's files.
export function sharedRootFilesByNameKey<T>(
	files: Iterable<T>,
	file: { name: string | null; sharer: bigint | null },
	nameOf: (file: T) => string | null,
	sharerOf: (file: T) => bigint | null
): Map<string, T> {
	const byName = new Map<string, T>()

	if (file.name === null) {
		return byName
	}

	const key = nameCollisionKey(file.name)

	for (const candidate of files) {
		const name = file.sharer === null || sharerOf(candidate) === file.sharer ? nameOf(candidate) : null

		if (name === null || nameCollisionKey(name) !== key) {
			continue
		}

		if (byName.has(key)) {
			byName.clear()

			break
		}

		byName.set(key, candidate)
	}

	return byName
}

export type VanishedFile<T> = { kind: "adopt"; match: T } | { kind: "followByUuid" } | { kind: "remove" } | { kind: "keep" }

// A stored file its parent's listing no longer holds. `followable`: the file can still be looked up by uuid
// (own drive). `lineageKnown`: its stableUuid is stored, so that lookup answers with the current version.
// `degraded`: the listing missed entries, so an unread file may be the new version, which only the lineage can tell.
export function vanishedFileVerdict<T>(
	file: { uuid: string; name: string | null },
	byName: ReadonlyMap<string, T>,
	uuidOf: (match: T) => string,
	options: { followable: boolean; lineageKnown?: boolean; degraded: boolean }
): VanishedFile<T> {
	if (file.name !== null) {
		const match = byName.get(nameCollisionKey(file.name))

		if (match !== undefined && uuidOf(match) !== file.uuid) {
			return { kind: "adopt", match }
		}
	}

	if (options.degraded && !(options.followable && options.lineageKnown === true)) {
		return { kind: "keep" }
	}

	return options.followable ? { kind: "followByUuid" } : { kind: "remove" }
}
