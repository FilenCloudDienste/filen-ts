import { useState, type Dispatch, type SetStateAction } from "react"
import { clampListboxIndex, resolveCursorIndex } from "@/features/drive/lib/listbox"
import { type DriveItem } from "@/features/drive/lib/item"
import { driveRowKey } from "@/features/drive/lib/rowKey"
import { type DriveVariant } from "@/features/drive/lib/preferences"

interface UseDriveListboxCursorParams {
	items: DriveItem[]
	variant: DriveVariant
	splat: string
}

export interface DriveListboxCursor {
	// Every item's row key, by index.
	keys: readonly string[]
	activeIndex: number
	anchorIndex: number
	setActiveKey: (key: string | null) => void
	setAnchorKey: Dispatch<SetStateAction<string | null>>
}

// The drive listbox's roving cursor and range anchor, resolved to positions in `items`. Apart from the navigation that
// moves them (useDriveListboxNav), because the virtualizer in between keeps the cursor's row mounted.
export function useDriveListboxCursor({ items, variant, splat }: UseDriveListboxCursorParams): DriveListboxCursor {
	// Tracked by row identity (driveRowKey), not position — a positional index alone drifts under a
	// background reorder (sort-by-size backfilling sizes, a live socket/optimistic patch) with no
	// navigation, silently retargeting Enter/Shift+Arrow onto the wrong item. Not the bare uuid either:
	// the Shared by me root lists one item once per receiver, and a uuid would resolve to the first of
	// them. `null` means "no move has happened yet in this directory/variant", which resolveCursorIndex
	// falls back to the fallback index below (0 initially), same as the plain positional default this
	// replaces.
	const [activeKey, setActiveKey] = useState<string | null>(null)
	const [anchorKey, setAnchorKey] = useState<string | null>(null)
	// The last position each cursor actually resolved to — what resolveCursorIndex falls back to once
	// its row is no longer present in `items` (deleted/filtered/moved out from under the cursor), so
	// a vanished target lands on its nearest surviving neighbor instead of snapping back to index 0.
	// Kept as state (not a ref) and adjusted synchronously during render — React's documented pattern
	// for deriving state from a changed input without an extra effect round trip (see "Adjusting state
	// when a prop changes" in the React docs); a ref cannot be read during render under React Compiler.
	const [activeFallback, setActiveFallback] = useState(0)
	const [anchorFallback, setAnchorFallback] = useState(0)
	const listing = `${variant}/${splat}`
	const [cursorListing, setCursorListing] = useState(listing)

	const keys = items.map(driveRowKey)
	const activeIndex = clampListboxIndex(resolveCursorIndex(activeKey, keys, activeFallback), items.length)
	const anchorIndex = clampListboxIndex(resolveCursorIndex(anchorKey, keys, anchorFallback), items.length)

	if (cursorListing !== listing) {
		// Another directory or variant never inherits the previous one's cursor: deeper navigation within drive.$.tsx only
		// changes `splat`, re-rendering the listing in place.
		setCursorListing(listing)
		setActiveKey(null)
		setAnchorKey(null)
		setActiveFallback(0)
		setAnchorFallback(0)
	} else {
		if (activeFallback !== activeIndex) {
			setActiveFallback(activeIndex)
		}

		if (anchorFallback !== anchorIndex) {
			setAnchorFallback(anchorIndex)
		}
	}

	return { keys, activeIndex, anchorIndex, setActiveKey, setAnchorKey }
}
