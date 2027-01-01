import * as FileSystem from "expo-file-system"
import { Platform } from "react-native"
import { IOS_APP_GROUP_IDENTIFIER } from "@/constants"

// Single source of truth for on-disk storage roots used by offline/fileCache/
// audioCache/thumbnails/sqlite and consumed by fsUtils. Lives in its own file
// so that fsUtils can read the Directory objects without dragging the heavy
// modules (and their native deps — expo-image, expo-video, etc.) into the
// early bundle-init chain.
//
// Each VERSION constant invalidates that storage area on disk format changes —
// bump it when changing the on-disk layout, index format, or anything else that
// makes old data incompatible with new code.

export const SHARED_BASE_DIRECTORY_URI = Platform.select({
	ios: FileSystem.Paths.appleSharedContainers?.[IOS_APP_GROUP_IDENTIFIER] ?? FileSystem.Paths.document,
	default: FileSystem.Paths.document
})

// iOS ships user-visible file sharing (UIFileSharingEnabled + open-in-place): the Documents
// directory is browsable in the Files app / Finder, so databases holding decrypted names must
// not sit there either. expo-file-system exposes no Library root — derive <container>/Library
// from the Documents URI (the container layout is fixed on iOS: <container>/Documents,
// <container>/Library). Falls back to the input for non-iOS-shaped URIs (tests) — still a
// private container, just not the Library flavor. Exported for tests.
export function deriveIosLibraryDirectoryUri(documentDirectoryUri: string): string {
	return documentDirectoryUri.replace(/\/Documents\/?$/, "/Library")
}

// Private (non-shared, non-user-visible) base for LOCK-HOLDING storage — the SQLite databases.
// Two constraints pick this spot: (1) iOS kills a process that is suspended while holding a
// file/SQLite lock inside the shared app-group container (RUNNINGBOARD 0xdead10cc), and a
// WAL-mode connection holds a shared lock continuously even while idle — so not
// SHARED_BASE_DIRECTORY_URI; (2) Documents is exposed to the user via file sharing — so
// <container>/Library instead (backed up like the old location; never OS-purged, unlike
// Caches). Plain-file areas (offline/fileCache/audioCache/thumbnails/logs) take no locks and
// stay on the shared base. Nothing cross-process reads these DBs — the File/Documents Provider
// extensions consume auth.json + their own database, never these files.
const PRIVATE_BASE_DIRECTORY_URI = Platform.select({
	ios: deriveIosLibraryDirectoryUri(FileSystem.Paths.document.uri),
	default: FileSystem.Paths.document.uri
})

export const OFFLINE_VERSION = 2
export const OFFLINE_PARENT_DIRECTORY = new FileSystem.Directory(FileSystem.Paths.join(SHARED_BASE_DIRECTORY_URI, "offline"))
export const OFFLINE_DIRECTORY = new FileSystem.Directory(FileSystem.Paths.join(OFFLINE_PARENT_DIRECTORY.uri, `v${OFFLINE_VERSION}`))
export const OFFLINE_FILES_DIRECTORY = new FileSystem.Directory(FileSystem.Paths.join(OFFLINE_DIRECTORY.uri, "files"))
export const OFFLINE_DIRECTORIES_DIRECTORY = new FileSystem.Directory(FileSystem.Paths.join(OFFLINE_DIRECTORY.uri, "directories"))
export const OFFLINE_INDEX_FILE = new FileSystem.File(FileSystem.Paths.join(OFFLINE_DIRECTORY.uri, "index"))

export const FILE_CACHE_VERSION = 1
export const FILE_CACHE_PARENT_DIRECTORY = new FileSystem.Directory(
	FileSystem.Paths.join(SHARED_BASE_DIRECTORY_URI, "fileCache", `v${FILE_CACHE_VERSION}`)
)

export const AUDIO_CACHE_VERSION = 2
export const AUDIO_CACHE_PARENT_DIRECTORY = new FileSystem.Directory(
	FileSystem.Paths.join(SHARED_BASE_DIRECTORY_URI, "audioCache", `v${AUDIO_CACHE_VERSION}`)
)

// A bump deletes every thumbnail on the device (thumbnailsVersionSweep.ts), and each one is then made again by
// downloading from its original, which on a slow connection leaves the photos grid empty for a long time. So bump it ONLY when
// the files already there must not be shown: wrong pictures, or a name or format the app no longer reads. A better size
// or quality is no reason: what is there stays (readExistingThumbnail serves any non-zero file), new files get the new
// output, and clearing the thumbnail cache in the settings renews the rest. Until v5 every change of the output bumped
// it (v3: 256 wide, v4: made by the SDK, v5: 384×768 lossy).
// The parent holds one directory per version and is swept, so a bump reclaims the superseded tree: nothing else reads
// it, and every user-facing reclaim path (clear, cache size, stray-file cleanup) roots at the CURRENT version only.
export const THUMBNAILS_VERSION = 5
export const THUMBNAILS_PARENT_DIRECTORY = new FileSystem.Directory(FileSystem.Paths.join(SHARED_BASE_DIRECTORY_URI, "thumbnails"))
export const THUMBNAILS_DIRECTORY = new FileSystem.Directory(
	FileSystem.Paths.join(THUMBNAILS_PARENT_DIRECTORY.uri, `v${THUMBNAILS_VERSION}`)
)

// SDK-extracted RAW previews (rawPreviewCache.ts): `<uuid>.jpg`, the JPEG the camera embedded in a
// RAW container, written verbatim by writeEmbeddedPreviewToPath. The uuid is the whole identity (it
// rotates on every content change), so there is no sidecar; the file's lastModified is its cachedAt.
// Bump on any layout change.
export const RAW_PREVIEW_CACHE_VERSION = 1
export const RAW_PREVIEW_CACHE_DIRECTORY = new FileSystem.Directory(
	FileSystem.Paths.join(SHARED_BASE_DIRECTORY_URI, "rawPreviews", `v${RAW_PREVIEW_CACHE_VERSION}`)
)

export const SQLITE_VERSION = 1
export const SQLITE_DB_FILE_NAME = "sqlite.db"
export const SQLITE_DB_FILE_DIRECTORY = new FileSystem.Directory(
	FileSystem.Paths.join(PRIVATE_BASE_DIRECTORY_URI, "sqlite", `v${SQLITE_VERSION}`)
)
// SDK cache (filen-sdk-rs `cache` feature) — backs the live, cache-backed drive
// search (`Client.configureCache` + `createSearch`). A separate SQLite DB the
// Rust worker opens directly; distinct from the app's own sqlite.db and from the
// File/Documents Provider extensions' native_cache.db (no collision). Holds
// decrypted dir/file names at rest (same posture as offline/fileCache) — wiped on
// logout. The parent dir is swept on init so a version bump invalidates old data.
export const SDK_CACHE_VERSION = 1
export const SDK_CACHE_PARENT_DIRECTORY = new FileSystem.Directory(FileSystem.Paths.join(PRIVATE_BASE_DIRECTORY_URI, "sdkCache"))
export const SDK_CACHE_DIRECTORY = new FileSystem.Directory(FileSystem.Paths.join(SDK_CACHE_PARENT_DIRECTORY.uri, `v${SDK_CACHE_VERSION}`))
export const SDK_CACHE_DB_FILE = new FileSystem.File(FileSystem.Paths.join(SDK_CACHE_DIRECTORY.uri, "cache.db"))

// Diagnostic logger sink (src/lib/logger.ts). Rotating NDJSON files of app diagnostics the user
// can export and send to support. Holds decrypted-at-rest data (file/dir names, paths) by design
// — never secrets/keys (stripped by logRedaction) — so it shares the same posture as offline/
// fileCache and is wiped on logout. Excluded from user-facing cache-size accounting/clear.
export const LOGS_VERSION = 1
export const LOGS_PARENT_DIRECTORY = new FileSystem.Directory(FileSystem.Paths.join(SHARED_BASE_DIRECTORY_URI, "logs"))
export const LOGS_DIRECTORY = new FileSystem.Directory(FileSystem.Paths.join(LOGS_PARENT_DIRECTORY.uri, `v${LOGS_VERSION}`))

// Camera and scan files until they are uploaded, saved to the device or discarded (captures.ts): often the only copy, so
// kept outside the OS-purged cache and filen-tmp, which the user's cleanups wipe. Wiped on logout. Bump on any layout change.
export const CAPTURES_VERSION = 1
export const CAPTURES_DIRECTORY = new FileSystem.Directory(
	FileSystem.Paths.join(SHARED_BASE_DIRECTORY_URI, "captures", `v${CAPTURES_VERSION}`)
)

// secureStore.ts: the encrypted file store and the MMKV fallback. Bump on any layout change.
export const SECURE_STORE_VERSION = 1
export const SECURE_STORE_DIRECTORY = new FileSystem.Directory(
	FileSystem.Paths.join(SHARED_BASE_DIRECTORY_URI, "secureStore", `v${SECURE_STORE_VERSION}`)
)
export const MMKV_DIRECTORY = new FileSystem.Directory(FileSystem.Paths.join(SHARED_BASE_DIRECTORY_URI, "mmkv", `v${SECURE_STORE_VERSION}`))
