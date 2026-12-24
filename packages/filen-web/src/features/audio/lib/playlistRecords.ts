import { type } from "arktype"
import { parsePlaylist, type Playlist } from "@filen/shared"
import { kvDelete, kvEntriesJson } from "@/lib/storage/adapter"
import { kvLoadOnce, kvSetJsonQuiet } from "@/lib/storage/kvBestEffort"
import { signOutWritesHeld } from "@/lib/signOutPending"
import { log } from "@/lib/log"

// What a page load leaves for the next one, so it neither downloads an unchanged playlist file again nor asks about
// every track again. Best-effort: without a row the work is simply done again.
//
// The playlist files as stored (before any prune), one row per file by its drive uuid, which rotates on every content
// change.
const FILE_KV_PREFIX = "audio.v1.playlists.file."
const CHECKS_KV_KEY = "audio.v1.playlists.checks"

// How long a playlist's tracks go without another check, whatever changes in the drive or the playlist meanwhile.
const CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000

// A deleted file's data is removed some time after the file, so data found once is no proof of another account's file.
// Data found again this long after is.
const PURGE_WAIT_MS = 24 * 60 * 60 * 1000

const checksSchema = type({
	// By playlist uuid (its drive file's changes on every save): when its tracks were last checked in full.
	checked: { "[string]": "number" },
	// Tracks the drive does not list although their data is there: when it was found, and whether it was found again after
	// PURGE_WAIT_MS.
	foreign: { "[string]": { at: "number", confirmed: "boolean" } }
})

const storedFiles = new Set<string>()
const checked = new Map<string, number>()
const foreign = new Map<string, { at: number; confirmed: boolean }>()
let checksChanged = false

const loadChecks = kvLoadOnce(
	CHECKS_KV_KEY,
	checksSchema,
	stored => {
		for (const [playlistUuid, at] of Object.entries(stored.checked)) {
			checked.set(playlistUuid, at)
		}

		for (const [uuid, found] of Object.entries(stored.foreign)) {
			foreign.set(uuid, found)
		}
	},
	"audio",
	"playlist track checks"
)

async function loadFiles(): Promise<Map<string, Playlist>> {
	const files = new Map<string, Playlist>()

	try {
		for (const [key, value] of await kvEntriesJson(FILE_KV_PREFIX, type("unknown"))) {
			const parsed = parsePlaylist(value)

			if (parsed !== null) {
				const fileUuid = key.slice(FILE_KV_PREFIX.length)

				storedFiles.add(fileUuid)
				files.set(fileUuid, parsed)
			}
		}
	} catch (error) {
		log.warn("audio", "failed to load persisted playlists", error)
	}

	return files
}

// Reads the rows an earlier page load left; resolves the playlist files among them by drive file uuid.
export async function loadPlaylistRecords(): Promise<Map<string, Playlist>> {
	const [files] = await Promise.all([loadFiles(), loadChecks()])

	return files
}

// Brings the file rows to what a listing holds, `null` being a file that is not a playlist (no row).
export function storePlaylistFiles(listed: ReadonlyMap<string, Playlist | null>): void {
	if (signOutWritesHeld()) {
		return
	}

	for (const fileUuid of storedFiles) {
		if (!listed.has(fileUuid)) {
			storedFiles.delete(fileUuid)
			void kvDelete(`${FILE_KV_PREFIX}${fileUuid}`).catch(() => undefined)
		}
	}

	for (const [fileUuid, playlist] of listed) {
		if (playlist !== null && !storedFiles.has(fileUuid)) {
			storedFiles.add(fileUuid)
			void kvSetJsonQuiet(`${FILE_KV_PREFIX}${fileUuid}`, playlist, "audio", "playlist")
		}
	}
}

// False too for a time ahead of the clock, which was set back since.
function isWithin(at: number, maxAgeMs: number): boolean {
	const age = Date.now() - at

	return age >= 0 && age < maxAgeMs
}

export function arePlaylistTracksChecked(playlistUuid: string): boolean {
	const at = checked.get(playlistUuid)

	return at !== undefined && isWithin(at, CHECK_INTERVAL_MS)
}

export function notePlaylistTracksChecked(playlistUuid: string): void {
	checked.set(playlistUuid, Date.now())
	checksChanged = true
}

// Whether a track the drive does not list counts as another account's without another read of its data.
export function isForeignTrack(uuid: string): boolean {
	const found = foreign.get(uuid)

	return found !== undefined && (found.confirmed || isWithin(found.at, PURGE_WAIT_MS))
}

export function noteForeignTrack(uuid: string): void {
	const now = Date.now()
	const found = foreign.get(uuid)

	foreign.set(uuid, { at: now, confirmed: found !== undefined && now - found.at >= PURGE_WAIT_MS })
	checksChanged = true
}

// Writes the checks back as they complete, without what no listed playlist refers to any more.
export function storePlaylistChecks(listed: ReadonlyMap<string, Playlist | null>): void {
	if (!checksChanged || signOutWritesHeld()) {
		return
	}

	const playlists = [...listed.values()].filter(playlist => playlist !== null)
	const playlistUuids = new Set(playlists.map(playlist => playlist.uuid))
	const tracks = new Set(playlists.flatMap(playlist => playlist.files.map(file => file.uuid)))

	checksChanged = false
	void kvSetJsonQuiet(
		CHECKS_KV_KEY,
		{
			checked: Object.fromEntries([...checked].filter(([uuid]) => playlistUuids.has(uuid))),
			foreign: Object.fromEntries([...foreign].filter(([uuid]) => tracks.has(uuid)))
		},
		"audio",
		"playlist track checks"
	)
}
