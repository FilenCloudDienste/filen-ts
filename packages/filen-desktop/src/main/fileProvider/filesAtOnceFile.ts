import path from "node:path"
import { type AtomicFile, errorCode } from "../atomicFile.ts"

// The app group the Finder extension shares with the app (build/entitlements.mac.plist). The extension resolves it with
// containerURL(forSecurityApplicationGroupIdentifier:), which on macOS is ~/Library/Group Containers/<group>.
export const MAC_APP_GROUP = "7YTW5D2K7P.io.filen.desktop"

// Read by the extension (FilesAtOnce.swift) at its start and on each change to the container root.
export const FILES_AT_ONCE_FILE_NAME = "transfers.json"

export function macAppGroupDir(home: string): string {
	return path.join(home, "Library", "Group Containers", MAC_APP_GROUP)
}

export interface FilesAtOnceFileDeps {
	// transfers.json in the app group container.
	file: AtomicFile
	// Creates the container when the extension never ran, so its first start reads the cap.
	ensureDir(): Promise<void>
	log: { warn(message: string): void }
}

export interface FilesAtOnceFile {
	// The Transfers card's files-at-once cap (0 = no cap), at every apply. Written only when the file holds something
	// else; the latest value wins over one still being written. Never rejects.
	set(max: number): void
}

// The Finder extension's files-at-once cap, as `{"maxConcurrentFiles": n}`. The file is read for the first value, then
// trusted to hold what this run wrote; after a failure it is read again at the next set, which writes the value unless
// the file holds it, the same value included. Logs carry no path.
export function createFilesAtOnceFile(deps: FilesAtOnceFileDeps): FilesAtOnceFile {
	// What the file holds as far as this run knows; null before it was read.
	let known: string | null = null
	let wanted: string | null = null
	let writing = false

	async function flush(): Promise<void> {
		try {
			while (wanted !== null && wanted !== known) {
				if (known === null) {
					known = (await deps.file.read())?.toString("utf8") ?? ""

					continue
				}

				await deps.ensureDir()

				// The latest value set by now.
				const text = wanted

				await deps.file.write(Buffer.from(text))
				known = text
			}
		} catch (error) {
			// Unknown again: the next set reads the file and writes the value unless the file holds it.
			known = null
			deps.log.warn(`files at once: ${FILES_AT_ONCE_FILE_NAME} not written: ${errorCode(error)}`)
		} finally {
			writing = false
		}
	}

	return {
		set: max => {
			wanted = JSON.stringify({ maxConcurrentFiles: max })

			if (!writing) {
				writing = true
				void flush()
			}
		}
	}
}
