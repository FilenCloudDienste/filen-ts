import path from "node:path"

// The offline store under one user's offline directory: the index database, the stored copies as files/<uuid>
// (written to files/<uuid>.part first), the staging directories of first downloads, and main's status file.
export const OFFLINE_DB = "offline.db"
export const OFFLINE_PART_EXT = ".part"
export const OFFLINE_STATUS = "status.json"

const FILES = "files"
const STAGING = "staging"

export function offlineDbPath(dir: string): string {
	return path.join(dir, OFFLINE_DB)
}

export function offlineFilesDir(dir: string): string {
	return path.join(dir, FILES)
}

export function offlineFilePath(dir: string, uuid: string): string {
	return path.join(dir, FILES, uuid)
}

export function offlinePartPath(dir: string, uuid: string): string {
	return path.join(dir, FILES, uuid + OFFLINE_PART_EXT)
}

export function offlineStagingDir(dir: string): string {
	return path.join(dir, STAGING)
}

export function offlineStatusPath(dir: string): string {
	return path.join(dir, OFFLINE_STATUS)
}
