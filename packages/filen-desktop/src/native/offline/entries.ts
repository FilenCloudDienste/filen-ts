import type * as Napi from "@filen/sdk-rs"
import type { DesktopOfflineEntry, DesktopOfflineItem, DesktopOfflineMarkItem } from "@filen/shared/desktop"
import { nameCollisionKey, shareIdentityFromRole } from "@filen/shared/offlineRules"
import { SdkShapeError, ubrnOf } from "@filen/shared/sdkShapes"
import { parseEnvelope, stringifyEnvelope } from "@filen/shared/session"
import { TEXT_MAX } from "../../shared/nativeProtocol.ts"
import type { OfflineEntryRow, OfflineItemRow, OfflineKind, OfflineScope } from "./db.ts"
import { decodedDirMeta, decodedFileMeta, napiSize, napiTime, parentUuidOf, wasmColor } from "./events.ts"

// SDK values as the store's rows: plain metadata only, never a key. Sizes and times become numbers here.

// A marked item as the napi value it names and the rows it starts with.
export interface MarkTarget {
	uuid: string
	kind: OfflineKind
	scope: OfflineScope
	parentUuid: string | null
	// Shared items only: stringifyEnvelope of the AnyDirWithContext a pass lists for it, or (a file at the shared root)
	// its sharerContext.
	context: string | null
	// The root entry: the file itself, or the directory with path "".
	entry: OfflineEntryRow
	file: Napi.AnyFile | null
	dir: Napi.AnyDirWithContext | null
}

function dirUuidOf(dir: Napi.AnyDirWithContext): string {
	switch (dir.tag) {
		case "Normal":
			return dir.inner[0].inner[0].uuid
		case "Shared": {
			const shared = dir.inner[0].dir

			return shared.tag === "Dir" ? shared.inner[0].inner.uuid : shared.inner[0].inner.uuid
		}
		case "Linked": {
			const linked = dir.inner[0].dir

			return linked.tag === "Dir" ? linked.inner[0].inner.uuid : linked.inner[0].inner.uuid
		}
	}
}

function fileEntry(
	root: string,
	uuid: string,
	parent: string | null,
	path: string,
	meta: Napi.FileMeta,
	size: bigint,
	timestamp: bigint,
	stableUuid: string | null,
	fallbackName: string | null
): OfflineEntryRow | null {
	const decoded = decodedFileMeta(meta)
	const name = decoded?.name ?? fallbackName

	if (name === null) {
		return null
	}

	return {
		uuid,
		root,
		parent,
		kind: "file",
		name,
		nameKey: nameCollisionKey(name),
		path,
		size: napiSize(size),
		mime: decoded?.mime ?? null,
		lastModified: decoded === null ? null : napiTime(decoded.modified),
		created: decoded?.created === undefined ? null : napiTime(decoded.created),
		timestamp: napiTime(timestamp) ?? 0,
		color: null,
		stableUuid,
		present: false
	}
}

function dirEntry(
	root: string,
	dir: { uuid: string; color: Napi.DirColor; timestamp: bigint; meta: Napi.DirMeta },
	parent: string | null,
	path: string,
	fallbackName: string | null
): OfflineEntryRow | null {
	const decoded = decodedDirMeta(dir.meta)
	const name = decoded?.name ?? fallbackName

	if (name === null) {
		return null
	}

	return {
		uuid: dir.uuid,
		root,
		parent,
		kind: "directory",
		name,
		nameKey: nameCollisionKey(name),
		path,
		size: 0,
		mime: null,
		lastModified: null,
		created: decoded?.created === undefined ? null : napiTime(decoded.created),
		timestamp: napiTime(dir.timestamp) ?? 0,
		color: wasmColor(dir.color),
		stableUuid: null,
		present: false
	}
}

function sharedDirUuid(parent: Napi.AnyDirWithContext): string {
	if (parent.tag !== "Shared") {
		throw new SdkShapeError("parent: expected a shared directory")
	}

	return dirUuidOf(parent)
}

// What the page's mark item names; throws SdkShapeError when the value does not fit its variant.
export function markTarget(item: Omit<DesktopOfflineMarkItem, "uuid">): MarkTarget {
	const value = ubrnOf(item.ref.variant, parseEnvelope(item.ref.value))
	const parent = item.parent === null ? null : (ubrnOf(item.parent.variant, parseEnvelope(item.parent.value)) as Napi.AnyDirWithContext)

	if (item.kind === "file") {
		const file = value as Napi.AnyFile
		const scope: OfflineScope = parent !== null || file.tag !== "File" ? "shared" : "own"
		let entry: OfflineEntryRow | null
		let context = parent === null ? null : stringifyEnvelope(parent)

		if (file.tag === "File") {
			const inner = file.inner[0]
			const parentUuid = parent === null ? parentUuidOf(inner.parent) : sharedDirUuid(parent)

			entry = fileEntry(
				inner.uuid,
				inner.uuid,
				parentUuid,
				"",
				inner.meta,
				inner.size,
				inner.timestamp,
				scope === "own" ? (inner.stableUuid ?? null) : null,
				item.name
			)
		} else if (file.tag === "Shared") {
			const inner = file.inner[0]
			const sharer = shareIdentityFromRole(inner.sharingRole)

			if (parent === null && sharer !== null) {
				context = sharerContext(sharer.userId)
			}

			entry = fileEntry(
				inner.uuid,
				inner.uuid,
				parent === null ? null : sharedDirUuid(parent),
				"",
				inner.meta,
				inner.size,
				inner.timestamp,
				null,
				item.name
			)
		} else {
			throw new SdkShapeError("file: a linked file cannot be marked")
		}

		if (entry === null) {
			throw new SdkShapeError("file: no name")
		}

		return {
			uuid: entry.uuid,
			kind: "file",
			scope,
			parentUuid: entry.parent,
			context,
			entry,
			file,
			dir: null
		}
	}

	const dir = value as Napi.AnyDirWithContext
	let entry: OfflineEntryRow | null = null

	if (dir.tag === "Normal" && dir.inner[0].tag === "Dir") {
		const inner = dir.inner[0].inner[0]

		entry = dirEntry(inner.uuid, inner, parentUuidOf(inner.parent), "", item.name)
	} else if (dir.tag === "Shared") {
		const shared = dir.inner[0].dir

		if (shared.tag === "Dir") {
			const inner = shared.inner[0].inner

			entry = dirEntry(inner.uuid, inner, parentUuidOf(inner.parent), "", item.name)
		} else {
			const inner = shared.inner[0].inner

			entry = dirEntry(inner.uuid, inner, null, "", item.name)
		}
	}

	if (entry === null) {
		throw new SdkShapeError("directory: expected an own or shared directory")
	}

	return {
		uuid: entry.uuid,
		kind: "directory",
		scope: dir.tag === "Shared" ? "shared" : "own",
		parentUuid: entry.parent,
		context: dir.tag === "Shared" ? stringifyEnvelope(dir) : null,
		entry,
		file: null,
		dir
	}
}

export function itemRowOf(target: MarkTarget, markedAt: number): OfflineItemRow {
	return {
		uuid: target.uuid,
		kind: target.kind,
		scope: target.scope,
		parentUuid: target.parentUuid,
		context: target.context,
		name: target.entry.name,
		markedAt,
		state: "downloading",
		error: null,
		size: 0,
		files: target.kind === "file" ? 1 : 0,
		storedFiles: 0,
		stableUuid: target.entry.stableUuid
	}
}

export function listedDir(dir: Napi.NonRootDir): Napi.Dir {
	return dir.tag === "Normal" ? dir.inner[0] : dir.inner[0].inner
}

// A listed file and the row it becomes (null when its metadata did not decode).
export interface ListedFile {
	file: Napi.File
	row: OfflineEntryRow | null
}

// A recursive listing of `root` as rows; entries whose metadata did not decode have no row (they are never stored,
// and never delete anything). The root itself, listed with path "", is left out. `uuids`: every entry listed, decoded
// or not.
export function listingRows(
	root: string,
	listing: Napi.DirsAndFilesWithPaths
): { dirs: OfflineEntryRow[]; files: ListedFile[]; uuids: Set<string> } {
	const dirs: OfflineEntryRow[] = []
	const files: ListedFile[] = []
	const uuids = new Set<string>()

	for (const listed of listing.dirs) {
		const dir = listedDir(listed.dir)

		uuids.add(dir.uuid)

		if (listed.path === "" || dir.uuid === root) {
			continue
		}

		const row = dirEntry(root, dir, parentUuidOf(dir.parent), listed.path, null)

		if (row !== null) {
			dirs.push(row)
		}
	}

	for (const listed of listing.files) {
		const file = listed.file

		uuids.add(file.uuid)
		files.push({
			file,
			row: fileEntry(
				root,
				file.uuid,
				parentUuidOf(file.parent),
				listed.path,
				file.meta,
				file.size,
				file.timestamp,
				file.stableUuid ?? null,
				null
			)
		})
	}

	return { dirs, files, uuids }
}

// A standalone file's root entry from a listed or looked-up file; null when its metadata did not decode.
export function standaloneRow(
	file: Pick<Napi.File, "uuid" | "meta" | "size" | "timestamp">,
	parent: string | null,
	stableUuid: string | null
): OfflineEntryRow | null {
	return fileEntry(file.uuid, file.uuid, parent, "", file.meta, file.size, file.timestamp, stableUuid, null)
}

// A marked directory's root entry from its looked-up value; null when its metadata did not decode.
export function rootDirRow(dir: Napi.Dir): OfflineEntryRow | null {
	return dirEntry(dir.uuid, dir, parentUuidOf(dir.parent), "", null)
}

// An own directory as a listing target, from what the store holds of it: a listing reads only its uuid.
export function storedOwnDir(entry: OfflineEntryRow): Napi.AnyDirWithContext {
	const meta: Napi.DecryptedDirMeta = { name: entry.name }

	if (entry.created !== null) {
		meta.created = BigInt(entry.created)
	}

	return {
		tag: "Normal",
		inner: [
			{
				tag: "Dir",
				inner: [
					{
						uuid: entry.uuid,
						parent: { tag: "Uuid", inner: [entry.parent ?? entry.uuid] },
						color: { tag: "Default" },
						timestamp: BigInt(entry.timestamp),
						favorited: false,
						meta: { tag: "Decoded", inner: [meta] }
					}
				]
			}
		]
	}
}

export function contextDir(context: string): Napi.AnyDirWithContext {
	return parseEnvelope(context) as Napi.AnyDirWithContext
}

// What the item of a file at the shared-with-me root keeps as its context: who shared it, never an envelope contextDir
// reads.
const SHARER_CONTEXT = "sharer:"

export function sharerContext(userId: bigint): string {
	return `${SHARER_CONTEXT}${userId.toString()}`
}

// The sharer's user id; null when the context names none.
export function contextSharer(context: string | null): bigint | null {
	const id = context?.startsWith(SHARER_CONTEXT) === true ? context.slice(SHARER_CONTEXT.length) : ""

	return /^\d+$/.test(id) ? BigInt(id) : null
}

// The longest path an entry carries to main.
const PATH_MAX = 32767

function clipped(text: string, max: number): string {
	return text.length > max ? text.slice(0, max) : text
}

function clippedOrNull(text: string | null): string | null {
	return text === null ? null : clipped(text, TEXT_MAX)
}

// A stored time main's protocol carries: a whole number from 0 up to the largest exact one, else unknown.
function protocolTime(value: number | null): number | null {
	return value !== null && value >= 0 && Number.isSafeInteger(value) ? value : null
}

// A stored count main's protocol carries, else 0.
function protocolCount(value: number): number {
	return value >= 0 && Number.isSafeInteger(value) ? value : 0
}

// Rows as main's protocol carries them: text clipped to its limits (the store keeps it whole, for the name key).
export function offlineItemOf(row: OfflineItemRow): DesktopOfflineItem {
	return {
		uuid: row.uuid,
		kind: row.kind,
		scope: row.scope,
		name: clipped(row.name, TEXT_MAX),
		parentUuid: row.parentUuid,
		markedAt: row.markedAt,
		state: row.state,
		error: row.error,
		size: protocolCount(row.size),
		files: protocolCount(row.files),
		storedFiles: protocolCount(row.storedFiles),
		stableUuid: row.stableUuid
	}
}

export function offlineEntryOf(row: OfflineEntryRow): DesktopOfflineEntry {
	return {
		uuid: row.uuid,
		root: row.root,
		parentUuid: row.parent,
		kind: row.kind,
		name: clipped(row.name, TEXT_MAX),
		path: clipped(row.path, PATH_MAX),
		size: protocolCount(row.size),
		mime: clippedOrNull(row.mime),
		lastModified: protocolTime(row.lastModified),
		created: protocolTime(row.created),
		timestamp: protocolTime(row.timestamp) ?? 0,
		color: clippedOrNull(row.color),
		stableUuid: row.stableUuid,
		stored: row.kind === "directory" || row.present
	}
}
