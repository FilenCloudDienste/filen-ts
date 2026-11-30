import { lstat, unlink } from "node:fs/promises"
import type { DesktopUploadParent } from "@filen/shared/desktop"
import { codedError, errorCode } from "../atomicFile.ts"
import type { CopySnapshot, JournalEntry } from "./journal.ts"

// What a save of an open copy does, from the copy's state and where its file is in the cloud now. Runs at startup for
// each journal entry and before every upload. Never overwrites a cloud file that moved on, never drops an edit.

// same / newer: the head, its current name and parent; `size` and `modified` (ms) of the head when the host reported them. offline: the
// resolve could not reach the cloud. invalid: the resolve answered an item it cannot use (a head that did
// not decrypt, a parent that is not a directory): the edit is kept and the user asked, never treated as offline.
export type CloudState =
	| { verdict: "offline" }
	| { verdict: "same" | "newer"; uuid: string; name: string; size?: number; modified?: number; parent: DesktopUploadParent }
	| { verdict: "fileGone" | "parentGone" | "invalid" }

export type CopyAction = "drop" | "watch" | "wait" | "stale" | "upload" | "uploadEditedCopy" | "ask"

export type CopyState = "unchanged" | "changed" | "deleted"

// A copy is watched this long after it was opened; an edit is uploaded at any age.
export const WATCH_MS = 24 * 60 * 60 * 1000

// What is at `file`: a regular file, anything else (a directory an app saved as a package, a symlink), or nothing.
export async function nodeKind(file: string): Promise<"file" | "other" | null> {
	try {
		return (await lstat(file)).isFile() ? "file" : "other"
	} catch (error) {
		const code = errorCode(error)

		if (code === "ENOENT" || code === "ENOTDIR") {
			return null
		}

		throw error
	}
}

// Deletes `file` only when it is a regular file (never a directory's contents); nothing there is fine.
export async function unlinkFile(file: string): Promise<void> {
	const kind = await nodeKind(file)

	if (kind === "other") {
		throw codedError("EISDIR")
	}

	if (kind === "file") {
		await unlink(file).catch((error: unknown) => {
			if (errorCode(error) !== "ENOENT") {
				throw error
			}
		})
	}
}

// The copy as it is now: null when it is gone or no longer a regular file (a directory, a symlink).
export async function readSnapshot(file: string): Promise<CopySnapshot | null> {
	try {
		const stats = await lstat(file, { bigint: true })

		return stats.isFile() ? { size: Number(stats.size), mtimeNs: stats.mtimeNs.toString() } : null
	} catch (error) {
		const code = errorCode(error)

		if (code === "ENOENT" || code === "ENOTDIR") {
			return null
		}

		throw error
	}
}

// Against the last uploaded snapshot, or the one taken at open while nothing was uploaded.
export function copyState(entry: JournalEntry, now: CopySnapshot | null): CopyState {
	if (now === null) {
		return "deleted"
	}

	const base = entry.uploaded ?? entry.opened

	return base.size === now.size && base.mtimeNs === now.mtimeNs ? "unchanged" : "changed"
}

// `stale`: the copy was marked stale before (its cloud file moved on while it was unchanged); a change to it goes up
// as an edited copy even when the head is the one it follows now.
export function decideCopy(copy: CopyState, cloud: CloudState, ageMs: number, stale: boolean): CopyAction {
	if (copy === "deleted") {
		return "drop"
	}

	switch (cloud.verdict) {
		case "offline":
			return "wait"
		case "invalid":
			return "ask"
		case "fileGone":
		case "parentGone":
			return copy === "changed" ? "ask" : "drop"
		case "newer":
			return copy === "changed" ? "uploadEditedCopy" : "stale"
		case "same":
			if (copy === "changed") {
				return stale ? "uploadEditedCopy" : "upload"
			}

			return ageMs < WATCH_MS ? "watch" : "drop"
	}
}
