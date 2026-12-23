import cache from "@/lib/cache"
import type { DrivePath } from "@/hooks/useDrivePath"

// Persisted drive preference that is either one global value or a value per directory.
export type ScopedPreferences<T> = {
	mode: "global" | "perDirectory"
	global: T
	perDirectory: Record<string, T>
}

// The drive root is opened with its uuid (start screen, pickers) or with none (native tab): one key for both.
// A null uuid of any other type is that view's own root.
export function getPerDirectoryKey(drivePath: DrivePath): string {
	const uuid = drivePath.uuid ?? (drivePath.type === "drive" ? cache.rootUuid : null)

	return `${drivePath.type ?? ""}:${uuid ?? ""}`
}

// Where older versions stored the drive root's entry when it was opened without its uuid.
const LEGACY_DRIVE_ROOT_KEY = "drive:"

// The directory's own entry; undefined when it has none.
export function getScopedPreference<T>(prefs: ScopedPreferences<T>, drivePath: DrivePath): T | undefined {
	const own = prefs.perDirectory[getPerDirectoryKey(drivePath)]

	if (own !== undefined) {
		return own
	}

	return drivePath.type === "drive" && (drivePath.uuid === null || drivePath.uuid === cache.rootUuid)
		? prefs.perDirectory[LEGACY_DRIVE_ROOT_KEY]
		: undefined
}

export function applyScopedPreference<T>(prev: ScopedPreferences<T>, key: string, next: T): ScopedPreferences<T> {
	if (prev.mode === "perDirectory") {
		return {
			...prev,
			perDirectory: {
				...prev.perDirectory,
				[key]: next
			}
		}
	}

	return {
		...prev,
		global: next
	}
}
