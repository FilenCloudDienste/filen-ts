import type * as Napi from "@filen/sdk-rs"

// The socket event types the offline listener registers: every drive event (so the driveMessageId counter it follows
// has no holes from filtered types), plus the connection cues. Same list as filen-rs's mobile cache.
export const OFFLINE_EVENT_TYPES: readonly string[] = [
	"fileArchiveRestored",
	"fileNew",
	"fileRestore",
	"fileMove",
	"fileTrash",
	"fileArchived",
	"folderTrash",
	"folderMove",
	"folderSubCreated",
	"folderRestore",
	"folderColorChanged",
	"trashEmpty",
	"itemFavorite",
	"fileDeletedPermanent",
	"folderMetadataChanged",
	"folderDeletedPermanent",
	"fileMetadataChanged",
	"deleteAll",
	"deleteVersioned",
	"driveMalformed",
	"authSuccess",
	"reconnecting"
]

export type DriveMetaPatch = { name?: string; mime?: string; lastModified?: number | null; created?: number | null; color?: string }

const TIME_MAX = BigInt(Number.MAX_SAFE_INTEGER)

// A napi time as a number. Napi times are signed and 64-bit: one before 1970 or past what a number holds exactly is
// unknown (null), never a value main's protocol refuses.
export function napiTime(value: bigint): number | null {
	return value >= 0n && value <= TIME_MAX ? Number(value) : null
}

// A napi size as a number: an unsigned 64-bit value past what a number holds exactly (only crafted metadata) is 0,
// so it never reaches main as a count its protocol refuses. No copy of that size can be stored.
export function napiSize(value: bigint): number {
	return value >= 0n && value <= TIME_MAX ? Number(value) : 0
}

// What a drive event asks of the offline store.
// items: directories whose children changed (`parents`, a move's destination; meant to be handled before `uuids`) and
// items that changed themselves (`uuids`; a move's source directory is reached through the item's stored parent).
// `newName`: the decoded name of a file the event puts into `parents`.
// meta: a decoded metadata change applied in place, no request.
export type DriveTouch =
	| { kind: "none" }
	| { kind: "all" }
	| { kind: "items"; parents: string[]; uuids: string[]; newName: string | null }
	| { kind: "meta"; uuid: string; patch: DriveMetaPatch }

export type DriveIdVerdict = "first" | "next" | "duplicate" | "gap"

export function decodedFileMeta(meta: Napi.FileMeta): Napi.DecryptedFileMeta | null {
	return meta.tag === "Decoded" ? meta.inner[0] : null
}

export function decodedDirMeta(meta: Napi.DirMeta): Napi.DecryptedDirMeta | null {
	return meta.tag === "Decoded" ? meta.inner[0] : null
}

// Only a directory parent counts: trash and the virtual listings hold nothing the store keeps.
export function parentUuidOf(parent: Napi.ParentUuid): string | null {
	return parent.tag === "Uuid" ? parent.inner[0] : null
}

// The wasm DirColor string: a named colour's lowercase tag, a custom colour's value as is.
export function wasmColor(color: Napi.DirColor): string {
	return color.tag === "Custom" ? color.inner[0] : color.tag.toLowerCase()
}

function items(parent: string | null, uuids: string[], newName: string | null): DriveTouch {
	return { kind: "items", parents: parent === null ? [] : [parent], uuids, newName }
}

function fileTouch(file: Napi.File, uuids: string[]): DriveTouch {
	return items(parentUuidOf(file.parent), uuids, decodedFileMeta(file.meta)?.name ?? null)
}

function dirTouch(dir: Napi.Dir): DriveTouch {
	return items(parentUuidOf(dir.parent), [dir.uuid], null)
}

export function touchOf(event: Napi.DriveEvent): DriveTouch {
	switch (event.tag) {
		case "FileNew":
		case "FileRestore":
		case "FileMove": {
			const { file } = event.inner[0]

			return fileTouch(file, [file.uuid])
		}

		case "FileArchiveRestored": {
			const { currentUuid, file } = event.inner[0]

			return fileTouch(file, [currentUuid, file.uuid])
		}

		case "FileTrash":
		case "FileArchived": {
			const { uuid, newUuid } = event.inner[0]

			return items(null, newUuid === undefined ? [uuid] : [uuid, newUuid], null)
		}

		case "FileDeletedPermanent":
		case "FolderDeletedPermanent":
			return items(null, [event.inner[0].uuid], null)

		case "FileMetadataChanged": {
			const { uuid, metadata } = event.inner[0]
			const meta = decodedFileMeta(metadata)

			if (meta === null) {
				return items(null, [uuid], null)
			}

			const patch: DriveMetaPatch = { name: meta.name, mime: meta.mime, lastModified: napiTime(meta.modified) }

			if (meta.created !== undefined) {
				patch.created = napiTime(meta.created)
			}

			return { kind: "meta", uuid, patch }
		}

		case "FolderSubCreated":
		case "FolderMove":
		case "FolderRestore":
			return dirTouch(event.inner[0].dir)

		case "FolderTrash": {
			const { parent, uuid } = event.inner[0]

			return items(parent, [uuid], null)
		}

		case "FolderMetadataChanged": {
			const { uuid, meta } = event.inner[0]
			const decoded = decodedDirMeta(meta)

			if (decoded === null) {
				return items(null, [uuid], null)
			}

			const patch: DriveMetaPatch = { name: decoded.name }

			if (decoded.created !== undefined) {
				patch.created = napiTime(decoded.created)
			}

			return { kind: "meta", uuid, patch }
		}

		case "FolderColorChanged": {
			const { uuid, color } = event.inner[0]

			return { kind: "meta", uuid, patch: { color: wasmColor(color) } }
		}

		case "ItemFavorite":
		case "TrashEmpty":
		case "DeleteVersioned":
			return { kind: "none" }

		case "DeleteAll":
			return { kind: "all" }
	}
}

// The drive's message ids count up by one per event. A redelivered id changes nothing; any skip or reset means events
// were missed.
export function driveIdVerdict(stored: bigint | null, received: bigint): DriveIdVerdict {
	if (stored === null) {
		return "first"
	}

	if (received === stored + 1n) {
		return "next"
	}

	return received === stored ? "duplicate" : "gap"
}
