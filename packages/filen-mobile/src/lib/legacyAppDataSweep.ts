import * as FileSystem from "expo-file-system"
import { deleteAsync } from "expo-file-system/legacy"
import auth from "@/lib/auth"
import logger from "@/lib/logger"
import { whenUnlockedForeground } from "@/lib/unlockedForeground"

// What the 3.x app left in Documents; no 4.x version reads any of it. The MMKV store holds the account keys in
// plaintext. Exact file names, because Android's 4.x key store is mmkv/v1 in the same directory.
const LEGACY_KEY_FILE_NAMES = ["iofilenapp_mmkv_v1", "iofilenapp_mmkv_v1.crc"]
const LEGACY_PREFIX = "filenv3_"

// Every Expo module shares one native queue for its async functions, and a directory delete holds it. Keeps the first
// one clear of the launch.
const FIRST_DIRECTORY_DELAY_MS = 1000

let swept = false

function warnNotDeleted(name: string, error: unknown): void {
	logger.warn("legacyAppData", "failed to delete a 3.x entry", { error, name })
}

/**
 * Delete the data an update from 3.x stranded in Documents. Runs once per process and never throws.
 *
 * Only for a signed-in user: until then the old data is the last way to recover something for a user who lost the
 * password. The session is checked again before each delete, as the wait for the foreground can outlast it.
 *
 * An offline or thumbnail tree can hold tens of thousands of files and Directory.delete() blocks the JS thread for all
 * of them, so the directories go through the legacy deleteAsync, which runs on a native queue. No stored flag: a kill
 * midway leaves the rest to the next start.
 */
export async function sweepLegacyAppData(): Promise<void> {
	if (swept) {
		return
	}

	swept = true

	try {
		// An iOS background launch runs the root layout's setup() too, so the caller's check is not enough.
		await whenUnlockedForeground()

		if (!auth.isSessionActive()) {
			return
		}

		for (const name of LEGACY_KEY_FILE_NAMES) {
			try {
				const file = new FileSystem.File(FileSystem.Paths.document, "mmkv", name)

				if (file.exists) {
					file.delete()
				}
			} catch (error) {
				warnNotDeleted(name, error)
			}
		}

		const entries = FileSystem.Paths.document.list().filter(entry => entry.name.startsWith(LEGACY_PREFIX))

		if (entries.length === 0) {
			return
		}

		await new Promise<void>(resolve => setTimeout(resolve, FIRST_DIRECTORY_DELAY_MS))

		for (const entry of entries) {
			await whenUnlockedForeground()

			if (!auth.isSessionActive()) {
				return
			}

			try {
				await deleteAsync(entry.uri, { idempotent: true })
			} catch (error) {
				warnNotDeleted(entry.name, error)
			}
		}
	} catch (error) {
		logger.warn("legacyAppData", "3.x data sweep failed", { error })
	}
}
