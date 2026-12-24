import { useEffect, useEffectEvent, useRef, type FocusEvent, type KeyboardEvent, type MouseEvent } from "react"
import { driveItemName } from "@filen/shared"
import {
	clampListboxIndex,
	isPlainClickDeselect,
	isToggleModifier,
	listboxKeyTarget,
	listboxKeyTargetIsInteractive,
	listboxPageStep,
	listboxRangeItems,
	touchTapIntent
} from "@/features/drive/lib/listbox"
import { type DriveItem } from "@/features/drive/lib/item"
import { driveRowKey } from "@/features/drive/lib/rowKey"
import { type DriveVariant, type DriveViewMode } from "@/features/drive/lib/preferences"
import { useDriveStore } from "@/features/drive/store/useDriveStore"
import { hasClosest } from "@/lib/domTarget"
import { hasCommandModifier, isActivationKey } from "@/lib/rowKeys"
import { isAnyOverlayOpen } from "@/lib/keymap/dialogGuard"
import { type DriveListboxCursor } from "@/features/drive/hooks/useDriveListboxCursor"
import { type DriveVirtualizer } from "@/features/drive/hooks/useDriveVirtualizer"
import { ROW_HEIGHT, TILE_ROW_HEIGHT } from "@/features/drive/lib/gridLayout"
import { useListboxTypeAhead } from "@/features/drive/hooks/useListboxTypeAhead"

// Where focus keeps belonging to the row it was on: a row, and the layers that give it back as they close.
const ROW_FOCUS_SELECTOR = '[role="option"], [role="menu"], [role="dialog"], [role="alertdialog"]'

function keepsRowFocus(target: EventTarget | null): boolean {
	return hasClosest(target) && target.closest(ROW_FOCUS_SELECTOR) !== null
}

interface UseDriveListboxNavParams {
	items: DriveItem[]
	cursor: DriveListboxCursor
	viewMode: DriveViewMode
	columns: number
	// The height a page of rows fills: the scroller's, as the listbox inside it is as tall as all its rows.
	viewportHeight: () => number
	virtualizer: DriveVirtualizer["active"]["handle"]
	itemRefs: DriveVirtualizer["itemRefs"]
	// A fresh directory/variant must never inherit the previous one's selection — keyed on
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
	// Both on the listbox: which row holds DOM focus.
	handleFocus: (event: FocusEvent<HTMLDivElement>) => void
	handleBlur: (event: FocusEvent<HTMLDivElement>) => void
	// Moves the roving cursor + range anchor to `index` without scrolling/focusing — mirrors what a
	// plain click does (setActive + setAnchor), used by the marquee to land the cursor at drag end.
	setCursor: (index: number) => void
	// Scrolls to and focuses the cursor item, keyboard focus coming back to the listbox.
	focusCursor: () => void
}

// ARIA listbox roving-cursor navigation on top of the virtualizer: moves the cursor and range anchor
// (useDriveListboxCursor) by plain-Arrow/Home/End/PageUp/PageDown, type-ahead, Space toggle, Shift+Arrow
// range extension and pointer selection, and keeps DOM focus on a row when the focused one leaves. Open,
// select-all and clear-selection are NOT handled here — they're registered keymap commands (see the
// drive.* action defs in features/drive/lib/keymap.ts).
export function useDriveListboxNav({
	items,
	cursor,
	viewMode,
	columns,
	viewportHeight,
	virtualizer,
	itemRefs,
	variant,
	splat,
	onOpen
}: UseDriveListboxNavParams): DriveListboxNav {
	const { keys, activeIndex: safeActiveIndex, anchorIndex: safeAnchorIndex, setActiveKey, setAnchorKey } = cursor
	const pendingReveal = useDriveStore(state => state.pendingReveal)
	const typeAhead = useListboxTypeAhead(driveItemName)

	// The row holding DOM focus, itself or through its ⋯ trigger, by key. Kept while a menu or dialog has the focus, which
	// comes back to the row as it closes.
	const focusedKeyRef = useRef<string | null>(null)

	// A fresh directory/variant must never inherit the previous one's selection. Routes that only change
	// `splat` (deeper nav within the same drive.$.tsx route) re-render this component in place rather than
	// remounting it, so a plain mount effect would miss that case — keying on [variant, splat] instead
	// covers both a remount and an in-place param change. The cursor resets with it (useDriveListboxCursor).
	useEffect(() => {
		useDriveStore.getState().clearSelectedItems()
		focusedKeyRef.current = null

		// A reveal armed for a DIFFERENT listing means the user navigated somewhere else instead — drop
		// it rather than let it hijack this listing's cursor. One armed for THIS listing is left alone;
		// the effect below is still waiting to consume it.
		const reveal = useDriveStore.getState().pendingReveal

		if (reveal !== null && (reveal.variant !== variant || reveal.splat !== splat)) {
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
		// By variant too: the flat listings share the drive root's empty splat.
		if (pendingReveal === null || pendingReveal.variant !== variant || pendingReveal.splat !== splat) {
			return
		}

		const index = items.findIndex(item => item.data.uuid === pendingReveal.uuid)

		if (index === -1) {
			return
		}

		revealAt(index)
	}, [pendingReveal, items, variant, splat])

	const focusCursorRow = useEffectEvent(() => {
		const item = items[safeActiveIndex]

		if (item) {
			// An anchor that left with the row would drift: only its position is held.
			setAnchorKey(anchor => (anchor !== null && keys.includes(anchor) ? anchor : driveRowKey(item)))
			// Held from now: this row may leave too before the next frame focuses it.
			focusedKeyRef.current = driveRowKey(item)
			itemRefs.focusItem(safeActiveIndex, { onlyFromPage: true })
		}
	})

	// The focused row unmounted: it left the listing (trashed, restored, moved, here or elsewhere), or a grid tile was
	// mounted again in another row as an item before it left. Its focus fell to the page, where the listbox hears no key,
	// so the cursor's row takes it, unscrolled. Any other row still listed only scrolled out of the window.
	useEffect(() => {
		const focusedKey = focusedKeyRef.current

		if (focusedKey === null) {
			return
		}

		if (document.activeElement !== document.body) {
			if (!keepsRowFocus(document.activeElement)) {
				focusedKeyRef.current = null
			}

			return
		}

		// An open dialog drops its focus to the page too, as its focused button is disabled or removed.
		if (isAnyOverlayOpen()) {
			return
		}

		focusedKeyRef.current = null

		const index = keys.indexOf(focusedKey)

		if (pendingReveal === null && (index === -1 || index === safeActiveIndex)) {
			focusCursorRow()
		}
	})

	// The cursor follows the focus: held by its position alone after its row left, it would drift off the focused one.
	function handleFocus(event: FocusEvent<HTMLDivElement>) {
		// A row's menus are portaled out of the listbox but stay its React descendants.
		if (!event.currentTarget.contains(event.target)) {
			return
		}

		const option = event.target.closest('[role="option"]')
		const position = option?.getAttribute("aria-posinset")
		const item = position == null ? undefined : items[Number(position) - 1]

		if (item === undefined) {
			focusedKeyRef.current = null

			return
		}

		const key = driveRowKey(item)

		focusedKeyRef.current = key
		setActiveKey(key)

		// Another row's ⋯ trigger takes the range anchor along, unless the selection still holds the anchor's row: a range
		// goes on from there. A press on the row itself leaves it to the click, which may extend the range from it.
		if (event.target !== option && key !== keys[safeActiveIndex]) {
			const anchor = keys[safeAnchorIndex]

			if (!useDriveStore.getState().selectedItems.some(selected => driveRowKey(selected) === anchor)) {
				setAnchorKey(key)
			}
		}
	}

	// Never raised for a row that unmounts. A window losing focus keeps its active element.
	function handleBlur(event: FocusEvent<HTMLDivElement>) {
		if (event.currentTarget.contains(event.target) && document.activeElement !== event.target && !keepsRowFocus(event.relatedTarget)) {
			focusedKeyRef.current = null
		}
	}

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
		// rows the scroller shows, read when the key lands.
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
					listboxPageStep(viewportHeight(), grid ? TILE_ROW_HEIGHT : ROW_HEIGHT, perRow)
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

	return { safeActiveIndex, handleKeyDown, handlePointerSelect, handleFocus, handleBlur, setCursor, focusCursor }
}
