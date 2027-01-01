import sqlite from "@/lib/sqlite"
import logger from "@/lib/logger"
import { getKnownDotFilenDirs, noteKnownDotFilenDirs, onDotFilenDirLearned } from "@/lib/dotFilenKnown"

// The known `.filen` directories' kv row, so the flat lists hide what is inside them from the first paint after a
// start, not only once a feature has resolved its directory again. Wiped with the rest of the kv on logout.
const KNOWN_DOT_FILEN_DIRS_KV_KEY = "dotFilenKnownDirs:v1"

interface StoredDirs {
	dotFilen: string
	subdirectories: string[]
}

async function saveKnownDotFilenDirs(): Promise<void> {
	const known = getKnownDotFilenDirs()

	if (known === null) {
		return
	}

	try {
		await sqlite.kvAsync.set<StoredDirs>(KNOWN_DOT_FILEN_DIRS_KV_KEY, known)
	} catch (error) {
		logger.warn("dotFilen", "could not save the known .filen directories", { error })
	}
}

// Boot, before the first list paints. What this session already resolved stays, and what it learns later is saved.
export async function restoreKnownDotFilenDirs(): Promise<void> {
	try {
		const stored = await sqlite.kvAsync.get<StoredDirs>(KNOWN_DOT_FILEN_DIRS_KV_KEY)

		if (stored !== null && getKnownDotFilenDirs() === null) {
			for (const subdirectory of stored.subdirectories) {
				noteKnownDotFilenDirs(stored.dotFilen, subdirectory)
			}
		}
	} catch (error) {
		logger.warn("dotFilen", "could not restore the known .filen directories", { error })
	}

	onDotFilenDirLearned(() => {
		void saveKnownDotFilenDirs()
	})
}
