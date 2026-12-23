import { AnyNormalDir } from "@filen/sdk-rs"
import auth from "@/lib/auth"
import cache from "@/lib/cache"
import { unwrapDirMeta, unwrappedDirIntoDriveItem } from "@/lib/sdkUnwrap"

// An own directory by uuid: the cached one, else the SDK's by-uuid lookup, null when it is gone. A lookup hit is
// mirrored into the uuid caches, since arriving there means no parent listing seeded them: without it a screen opened
// on it keeps the generic header for the whole visit (resolveDriveHeaderTitle reads cache.uuidToAnyDriveItem) and every
// revisit repeats the lookup.
export async function findOwnDirectory(uuid: string, signal?: { signal: AbortSignal }): Promise<AnyNormalDir | null> {
	const cachedDir = cache.directoryUuidToAnyNormalDir.get(uuid)

	if (cachedDir) {
		return cachedDir
	}

	const { authedSdkClient } = await auth.getSdkClients()
	const dir = await authedSdkClient.getDirOptional(uuid, signal)

	if (!dir) {
		return null
	}

	cache.cacheNewNormalDir(dir, unwrappedDirIntoDriveItem(unwrapDirMeta(dir)))

	return new AnyNormalDir.Dir(dir)
}
