import { compareNamesThenIds } from "./naturalSort"

// The on-disk playlist contract stored at `.filen/playlists/${playlistUuid}.json` — every app that
// reads or writes these files must produce and accept byte-identical JSON. Validation is deliberately
// hand-rolled (no schema library) so this stays a plain, dependency-free structural check: strict
// about every KNOWN field's presence/type, but silent about any extra property a newer app build
// might add — forward compatible by construction, since a structural check that only reads named
// keys never notices (or strips) ones it doesn't ask for.

export interface PlaylistFile {
	uuid: string
	name: string
	mime: string
	size: number
	bucket: string
	key: string
	version: number
	chunks: number
	region: string
	// The owning playlist's uuid, restamped on every write, so a track snapshot built for one
	// playlist can never silently carry into another's serialized file.
	playlist: string
	// Set on a track someone else shared: another account's file, which this one's drive never lists, so its absence
	// there does not mean it is gone. Left out for the user's own files and by older app builds.
	shared?: boolean
}

export interface Playlist {
	uuid: string
	name: string
	created: number
	updated: number
	files: PlaylistFile[]
}

// The playlists list order: most recently edited first, then natural name, then uuid. The files come from a
// directory listing whose order changes whenever a save rewrites one, so the list never follows it.
export function comparePlaylists(a: Pick<Playlist, "uuid" | "name" | "updated">, b: Pick<Playlist, "uuid" | "name" | "updated">): number {
	if (a.updated !== b.updated) {
		return b.updated - a.updated
	}

	return compareNamesThenIds(a.name, a.uuid, b.name, b.uuid)
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value)
}

function isPlaylistFile(value: unknown): value is PlaylistFile {
	if (!isPlainObject(value)) {
		return false
	}

	return (
		typeof value["uuid"] === "string" &&
		typeof value["name"] === "string" &&
		typeof value["mime"] === "string" &&
		typeof value["size"] === "number" &&
		typeof value["bucket"] === "string" &&
		typeof value["key"] === "string" &&
		typeof value["version"] === "number" &&
		typeof value["chunks"] === "number" &&
		typeof value["region"] === "string" &&
		typeof value["playlist"] === "string"
	)
}

// Structurally validates a parsed JSON value against the Playlist contract. A single malformed FILE
// entry fails the whole playlist (returns null) rather than being silently dropped — validation is
// deep and all-or-nothing; the required ISOLATION happens one level up, at the per-playlist-file read
// (a corrupt playlist is skipped, not repaired in place).
// Unknown top-level or per-file properties are preserved, never rejected or stripped — forward compat.
export function parsePlaylist(value: unknown): Playlist | null {
	if (!isPlainObject(value)) {
		return null
	}

	const uuid = value["uuid"]
	const name = value["name"]
	const created = value["created"]
	const updated = value["updated"]
	const files = value["files"]

	if (
		typeof uuid !== "string" ||
		typeof name !== "string" ||
		typeof created !== "number" ||
		typeof updated !== "number" ||
		!Array.isArray(files)
	) {
		return null
	}

	if (!files.every(isPlaylistFile)) {
		return null
	}

	return { ...value, uuid, name, created, updated, files }
}
