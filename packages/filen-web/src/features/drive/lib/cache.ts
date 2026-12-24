// Whole-statement `import type` (not the usual inline `type` keyword — see queries/drive.ts): the
// inline form doesn't reliably elide under vitest for this package, and a non-elided import drags
// in the wasm-bindgen worker glue (references `self`, undefined under Node).
import type { Dir, DirMeta, AnySharedDir, SharingRole } from "@filen/sdk-rs"

// In-memory only — persistence is deferred. Imported into sdk.worker.ts (the only place that calls
// listDir/createDir/getDirOptional), so population and cache-first reads live right next to the SDK
// calls they save: every listing and every directory create populates it; listDirectory, every
// create/upload/copy/move parent and resolveDirectoryName consult it before any getDirOptional round trip
// (cache-first — getDirOptional only on a cold miss, e.g. a deep-linked uuid this tab has never
// listed). Cleared on every new client adoption (see sdk.worker.ts's adoptClient) so a fresh session
// never sees a prior account's directories.
const dirsByUuid = new Map<string, Dir>()
const namesByUuid = new Map<string, string>()
// Directories found by name hash (findDirUuid), of which only the uuid and parent are known: enough for
// classifyUnderRoot, and for a uuid-only parent (workers/parentDir.ts). A cached Dir supersedes its entry.
const foundParentsByUuid = new Map<string, string>()
// The directories cached since renames were last missed; undefined while none were (every cached name then counts).
let cachedSinceMissedRenames: Set<string> | undefined

// The raw shared-dir handle plus the role under which it was reached — the two arguments
// listSharedDir needs. A nested shared listing (browsing into a shared directory by uuid) resolves
// its target through this, the same cache-first way listDirectory's uuid case resolves a normal dir:
// every shared listing populates it with the dirs it returned, so descending into one costs no extra
// round trip. A SharedDir carries no own role, so the parent's role is stored alongside it.
// Exported: lib/sharedPath.ts re-walks an ancestor chain to reseed this map after a cold start.
export interface SharedDirContext {
	dir: AnySharedDir
	role: SharingRole
}
const sharedDirContextByUuid = new Map<string, SharedDirContext>()

function extractName(dir: Dir): string | undefined {
	return dir.meta.type === "decoded" ? dir.meta.data.name : undefined
}

export function getCachedDir(uuid: string): Dir | undefined {
	return dirsByUuid.get(uuid)
}

export function getCachedName(uuid: string): string | undefined {
	return namesByUuid.get(uuid)
}

// Events were lost (a socket gap, one that could not be read), any of which may have been a rename: a cached name is a
// fallback until its directory is read again. The directories stay cached, as they answer for parents too.
export function markNamesUnverified(): void {
	cachedSinceMissedRenames = new Set()
}

export function isNameUnverified(uuid: string): boolean {
	return cachedSinceMissedRenames !== undefined && !cachedSinceMissedRenames.has(uuid)
}

// The server was asked for the directory and had none to cache: its last name stands.
export function markNameVerified(uuid: string): void {
	cachedSinceMissedRenames?.add(uuid)
}

export function cacheFoundDir(uuid: string, parent: string): void {
	if (!dirsByUuid.has(uuid)) {
		foundParentsByUuid.set(uuid, parent)
	}
}

export function isFoundDir(uuid: string): boolean {
	return foundParentsByUuid.has(uuid)
}

// After a socket gap a found directory may have been trashed or moved unseen.
export function forgetFoundDirs(): void {
	foundParentsByUuid.clear()
}

export type RootMembership = "member" | "nonMember" | "unknown"

// Whether directory `uuid` is `rootUuid` or sits under it, by walking cached parent pointers up to the
// drive root. Only reaching the drive root proves "nonMember": a cache miss, a pseudo parent (a trashed
// dir's "trash") or a cycle left by stale pointers is "unknown".
export function classifyUnderRoot(uuid: string, rootUuid: string, driveRootUuid: string): RootMembership {
	const seen = new Set<string>()
	let current = uuid

	while (!seen.has(current)) {
		if (current === rootUuid) {
			return "member"
		}

		if (current === driveRootUuid) {
			return "nonMember"
		}

		const parent = dirsByUuid.get(current)?.parent ?? foundParentsByUuid.get(current)

		if (parent === undefined) {
			return "unknown"
		}

		seen.add(current)
		current = parent
	}

	return "unknown"
}

// True only when every one of `dirUuids` is provably outside `rootUuid`, and the root provably not under
// `trashedUuid`, a directory whose trash took everything below it.
export function isOutsideRoot(dirUuids: readonly string[], rootUuid: string, driveRootUuid: string, trashedUuid?: string): boolean {
	return (
		dirUuids.every(uuid => classifyUnderRoot(uuid, rootUuid, driveRootUuid) === "nonMember") &&
		(trashedUuid === undefined || classifyUnderRoot(rootUuid, trashedUuid, driveRootUuid) === "nonMember")
	)
}

// Upserts every dir into both maps — the population point for every Dir the worker sees: listings,
// creates, renames/moves/trashes/restores, item paths and resolveOwnedDir's cold getDirOptional
// fallback. A found directory's uuid-only entry gives way to the Dir. A dir whose meta isn't decodable updates the Dir map only; any name
// cached for it earlier is left in place rather than clobbered with nothing: a stale-but-real name is a better
// fallback than reverting the UI to a raw uuid.
export function cacheDirs(dirs: readonly Dir[]): void {
	for (const dir of dirs) {
		dirsByUuid.set(dir.uuid, dir)
		foundParentsByUuid.delete(dir.uuid)
		cachedSinceMissedRenames?.add(dir.uuid)

		const name = extractName(dir)
		if (name !== undefined) {
			namesByUuid.set(dir.uuid, name)
		}
	}
}

// A rename made elsewhere, for a directory already held. Metadata that can't be read leaves it as it is.
export function cacheRenamedDir(uuid: string, meta: DirMeta): void {
	const held = dirsByUuid.get(uuid)

	if (held !== undefined && meta.type === "decoded") {
		cacheDirs([{ ...held, meta }])
	}
}

// Records the handle+role a shared dir was reached under so a later listing keyed by its uuid can
// resolve it. `uuid` is the underlying dir's own uuid (SharedRootDir.inner.uuid / SharedDir.inner.uuid),
// the same value a nested-listing target carries.
export function cacheSharedDirContext(uuid: string, context: SharedDirContext): void {
	sharedDirContextByUuid.set(uuid, context)
}

export function getSharedDirContext(uuid: string): SharedDirContext | undefined {
	return sharedDirContextByUuid.get(uuid)
}

// A shared dir's name lives on its underlying dir (SharedRootDir.inner / SharedDir.inner), decrypted by
// the SDK under the share's key — the only place a directory the account does not own carries one.
export function sharedDirName(dir: AnySharedDir): string | undefined {
	const meta = dir.inner.meta

	return meta.type === "decoded" ? meta.data.name : undefined
}

export function clearDirectoryCache(): void {
	dirsByUuid.clear()
	namesByUuid.clear()
	foundParentsByUuid.clear()
	sharedDirContextByUuid.clear()
	cachedSinceMissedRenames = undefined
}

// Removes a batch of uuids from both maps — the delete-side counterpart to cacheDirs. Exported for
// whichever action call site needs to invalidate a directory this session already cached (e.g. a
// permanent delete), so a later cache-first read (createDirectory's parent resolve, a breadcrumb
// name lookup) can't return a directory the backend no longer has.
export function evictDirs(uuids: readonly string[]): void {
	for (const uuid of uuids) {
		dirsByUuid.delete(uuid)
		namesByUuid.delete(uuid)
		foundParentsByUuid.delete(uuid)
		cachedSinceMissedRenames?.delete(uuid)
	}
}
