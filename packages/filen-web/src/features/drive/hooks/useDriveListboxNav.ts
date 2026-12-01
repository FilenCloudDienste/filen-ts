import { useEffect, useEffectEvent, useState, type KeyboardEvent, type MouseEvent } from "react"
import { driveItemName } from "@filen/shared"
import {
	clampListboxIndex,
	isPlainClickDeselect,
	isToggleModifier,
	listboxKeyTarget,
	listboxKeyTargetIsInteractive,
	listboxPageStep,
	listboxRangeItems,
	resolveCursorIndex,
	touchTapIntent
} from "@/features/drive/lib/listbox"
import { type DriveItem } from "@/features/drive/lib/item"
import { driveRowKey } from "@/features/drive/lib/rowKey"
import { type DriveVariant, type DriveViewMode } from "@/features/drive/lib/preferences"
import { useDriveStore } from "@/features/drive/store/useDriveStore"
import { hasCommandModifier, isActivationKey } from "@/lib/rowKeys"
import { type DriveVirtualizer } from "@/features/drive/hooks/useDriveVirtualizer"
import { ROW_HEIGHT, TILE_ROW_HEIGHT } from "@/features/drive/lib/gridLayout"
import { useListboxTypeAhead } from "@/features/drive/hooks/useListboxTypeAhead"

interface UseDriveListboxNavParams {
	items: DriveItem[]
	viewMode: DriveViewMode
	columns: number
	virtualizer: DriveVirtualizer["activeVirtualizer"]
	itemRefs: DriveVirtualizer["itemRefs"]
	// A fresh directory/variant must never inherit the previous one's selection or cursor — keyed on
	// [variant, splat] so both a remount and an in-place param change (deeper nav within drive.$.tsx)
	// reset here.
	variant: DriveVariant
	splat: string
	onOpen: (index: number) => void
}

export interface DriveListboxNav {
	safeActiveIndex: number
	handleKeyDown: (event: KeyboardEvent<HTMLDivElement>) => void
	handlePointerSelect: (index: number, event: MouseEvent<HTMLDivElement>, pointerType: string) => void
	// Moves the roving cursor + range anchor to `index` without scrolling/focusing — mirrors what a
	// plain click does (setActive + setAnchor), used by the marquee to land the cursor at drag end.
	setCursor: (index: number) => void
	// Scrolls to and focuses the cursor item, keyboard focus coming back to the listbox.
	focusCursor: () => void
}

// ARIA listbox roving-cursor navigation on top of the virtualizer: owns the cursor (activeIndex) and
// range anchor, plain-Arrow/Home/End/PageUp/PageDown movement, type-ahead, Space toggle, Shift+Arrow range extension,
// and pointer selection. Open, select-all and clear-selection are NOT handled here — they're registered keymap
// commands (see the drive.* action defs in features/drive/lib/keymap.ts).
export function useDriveListboxNav({
	items,
	viewMode,
	columns,
	virtualizer,
	itemRefs,
	variant,
	splat,
	onOpen
}: UseDriveListboxNavParams): DriveListboxNav {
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
	const pendingReveal = useDriveStore(state => state.pendingReveal)
	const typeAhead = useListboxTypeAhead(driveItemName)

	const keys = items.map(driveRowKey)
	const safeActiveIndex = clampListboxIndex(resolveCursorIndex(activeKey, keys, activeFallback), items.length)
	const safeAnchorIndex = clampListboxIndex(resolveCursorIndex(anchorKey, keys, anchorFallback), items.length)

	if (activeFallback !== safeActiveIndex) {
		setActiveFallback(safeActiveIndex)
	}

	if (anchorFallback !== safeAnchorIndex) {
		setAnchorFallback(safeAnchorIndex)
	}

	// A fresh directory/variant must never inherit the previous one's selection or cursor. Routes
	// that only change `splat` (deeper nav within the same drive.$.tsx route) re-render this
	// component in place rather than remounting it, so a plain mount effect would miss that case —
	// keying on [variant, splat] instead covers both a remount and an in-place param change. The
	// cursor reset is a deliberate navigation-driven reset (fires once per navigation, not a cascade);
	// keeping it a post-commit effect preserves the exact pre-split behavior (clear selection + reset
	// cursor together, after the new listing commits).
	useEffect(() => {
		useDriveStore.getState().clearSelectedItems()
		// eslint-disable-next-line react-hooks-js/set-state-in-effect -- deliberate navigation reset, see above
		setActiveKey(null)
		setAnchorKey(null)
		setActiveFallback(0)
		setAnchorFallback(0)

		// A reveal armed for a DIFFERENT listing means the user navigated somewhere else instead — drop
		// it rather than let it hijack this listing's cursor. One armed for THIS listing is left alone;
		// the effect below is still waiting to consume it.
		const reveal = useDriveStore.getState().pendingReveal

		if (reveal !== null && reveal.splat !== splat) {
			useDriveStore.getState().clearPendingReveal()
		}
	}, [variant, splat])

	function moveActive(nextIndexRaw: number): number {
		const next = clampListboxIndex(nextIndexRaw, items.length)
		const rowIndex = viewMode === "grid" ? Math.floor(next / columns) : next
		const nextItem = items[next]

		setActiveKey(nextItem ? driveRowKey(nextItem) : null)
		virtualizer.scrollToIndex(rowIndex, { align: "auto" })
		itemRefs.focusItem(next)

		return next
	}

	// Declared AFTER the navigation reset above so a same-commit reset can't clear the selection this
	// one just made. One-shot: the request is consumed before the cursor moves, so it can never
	// re-fire and steal a click the user made afterwards. A request whose row hasn't landed yet stays
	// pending — this re-runs when `items` arrives, which is the virtualized/late-fetch case the
	// destination listing actually hits.
	const revealAt = useEffectEvent((index: number) => {
		const item = items[index]

		if (item) {
			useDriveStore.getState().setSelectedItems([item])
		}

		useDriveStore.getState().clearPendingReveal()
		moveActive(index)
	})

	useEffect(() => {
		if (pendingReveal?.splat !== splat) {
			return
		}

		const index = items.findIndex(item => item.data.uuid === pendingReveal.uuid)

		if (index === -1) {
			return
		}

		// eslint-disable-next-line react-hooks-js/set-state-in-effect -- one-shot navigation-driven cursor move that clears its own trigger, see above
		revealAt(index)
	}, [pendingReveal, items, splat])

	function selectRange(anchor: number, active: number) {
		useDriveStore.getState().setSelectedItems(listboxRangeItems(items, anchor, active))
	}

	// A touch tap opens the item, or toggles it while a selection exists (touchTapIntent); everything
	// else is the file-manager model.
	function handlePointerSelect(index: number, event: MouseEvent<HTMLDivElement>, pointerType: string) {
		const item = items[index]

		if (!item) {
			return
		}

		const key = driveRowKey(item)
		const store = useDriveStore.getState()
		const touch = touchTapIntent(pointerType, event, store.selectedItems.length)

		if (touch === "open") {
			setActiveKey(key)
			setAnchorKey(key)
			onOpen(index)

			return
		}

		if (event.shiftKey) {
			selectRange(safeAnchorIndex, index)
			setActiveKey(key)

			return
		}

		if (touch === "toggle" || isToggleModifier(event)) {
			store.toggleSelectedItem(item)
			setActiveKey(key)
			setAnchorKey(key)

			return
		}

		const soleSelected = store.selectedItems.length === 1 ? store.selectedItems[0] : undefined

		// The sole selection must be this very row: another receiver's row of the same item selects instead.
		if (
			soleSelected !== undefined &&
			driveRowKey(soleSelected) === key &&
			isPlainClickDeselect(store.selectedItems, item.data.uuid, event.detail)
		) {
			store.clearSelectedItems()
		} else {
			store.setSelectedItems([item])
		}

		setActiveKey(key)
		setAnchorKey(key)
	}

	// ARIA listbox cursor semantics (roving tabindex): plain Arrow/Home/End move the cursor only —
	// they never change the selection — Space toggles the active item, Shift+Arrow extends a range
	// from the last non-shift cursor position. Select-all (Cmd/Ctrl+A) and clear-selection (Escape)
	// are NOT handled here — they're registered drive.selectAll/drive.clearSelection commands (see
	// the drive.* action defs in features/drive/lib/keymap.ts) so they stay user-remappable with
	// one firing owner; keeping a second hand-rolled check here would double-fire on every keypress.
	function handleKeyDown(event: KeyboardEvent<HTMLDivElement>) {
		// A row's ⋯ menu is portaled out of the listbox but stays its React descendant, so its key
		// presses bubble here too — Space or an arrow on a menu item would also act on the listbox. The
		// ⋯ trigger itself owns its Space (see listboxKeyTargetIsInteractive).
		if (!(event.target instanceof Node) || !event.currentTarget.contains(event.target) || listboxKeyTargetIsInteractive(event.target)) {
			return
		}

		if (items.length === 0) {
			return
		}

		// A printable key jumps to the next name starting with what was typed, the cursor and anchor moving as with a
		// plain arrow. Ahead of Space, which continues a prefix being typed.
		const typed = typeAhead(event, items, safeActiveIndex)

		if (typed !== null) {
			if (typed !== -1) {
				const nextItem = items[moveActive(typed)]

				setAnchorKey(nextItem ? driveRowKey(nextItem) : null)
			}

			return
		}

		// Space toggles only unmodified: a chord with it is some shortcut's, and Shift+Space would otherwise toggle as a
		// range is being extended. Enter is drive.open's, a registered action.
		if (event.key === " " && isActivationKey(event)) {
			event.preventDefault()

			const item = items[safeActiveIndex]

			if (item) {
				useDriveStore.getState().toggleSelectedItem(item)
				setAnchorKey(driveRowKey(item))
			}

			return
		}

		// Shift extends a range; with Ctrl, Cmd or Alt the arrow is some shortcut's, not the cursor's. A page is the
		// rows the listbox shows, read when the key lands.
		const grid = viewMode === "grid"
		const perRow = grid ? columns : 1
		const target = hasCommandModifier(event)
			? null
			: listboxKeyTarget(
					event.key,
					safeActiveIndex,
					items.length,
					perRow,
					grid,
					listboxPageStep(event.currentTarget.clientHeight, grid ? TILE_ROW_HEIGHT : ROW_HEIGHT, perRow)
				)

		if (target === null) {
			return
		}

		event.preventDefault()

		const next = moveActive(target)

		if (event.shiftKey) {
			selectRange(safeAnchorIndex, next)
		} else {
			const nextItem = items[next]

			setAnchorKey(nextItem ? driveRowKey(nextItem) : null)
		}
	}

	function setCursor(index: number) {
		const clamped = clampListboxIndex(index, items.length)
		const item = items[clamped]
		const key = item ? driveRowKey(item) : null

		setActiveKey(key)
		setAnchorKey(key)
	}

	function focusCursor() {
		if (items.length > 0) {
			moveActive(safeActiveIndex)
		}
	}

	return { safeActiveIndex, handleKeyDown, handlePointerSelect, setCursor, focusCursor }
}
