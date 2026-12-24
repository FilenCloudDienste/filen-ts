import { type DriveItem } from "@/features/drive/lib/item"
import { type DriveVariant } from "@/features/drive/lib/preferences"
import { cachedListing, flushListingCreates } from "@/features/drive/queries/drive"

// Those of `items`, picked in `variant`'s listing, a confirmed permanent delete may take. It runs by uuid wherever an
// item is by then, so in the trash one restored elsewhere while the confirm was open is left out.
export function stillInTrash(items: DriveItem[], variant: DriveVariant): DriveItem[] {
	if (variant !== "trash") {
		return items
	}

	// A restore received during a burst of events still waits for its window.
	flushListingCreates()

	const trash = cachedListing("trash", null)

	if (trash === undefined) {
		return items
	}

	const held = new Set(trash.map(item => item.data.uuid))

	return items.filter(item => held.has(item.data.uuid))
}
