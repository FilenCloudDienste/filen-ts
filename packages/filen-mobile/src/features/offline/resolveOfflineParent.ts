import { AnyDirWithContext } from "@filen/sdk-rs"
import { type OfflineParent, type OfflineUuidParent } from "@/features/offline/offlineHelpers"
import { findOwnDirectory } from "@/features/drive/ownDirectory"
import { t } from "@/lib/i18n"

// By directory: the items of a bulk action under one uncached directory share its lookup.
const lookups = new Map<string, ReturnType<typeof findOwnDirectory>>()

// The SDK context of a parent known by uuid only (see offlineParentOf). Rejects when the directory is gone.
export async function resolveOfflineParent(parent: OfflineParent | OfflineUuidParent): Promise<OfflineParent> {
	if (typeof parent === "string" || !("kind" in parent)) {
		return parent
	}

	const { uuid } = parent
	const lookup = lookups.get(uuid) ?? findOwnDirectory(uuid).finally(() => lookups.delete(uuid))

	lookups.set(uuid, lookup)

	const dir = await lookup

	if (!dir) {
		throw new Error(t("directory_not_found"))
	}

	return new AnyDirWithContext.Normal(dir)
}
