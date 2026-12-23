import { type SyntheticEvent } from "react"

// Menus and ⋯ triggers are React descendants of clickable rows, and a portaled popup's synthetic events
// still bubble through the React tree, so their clicks must not reach the row's select/open handlers.
export function stopRowPropagation(event: SyntheticEvent): void {
	event.stopPropagation()
}

// What keeps the browser's own context menu inside a menu popup.
const NATIVE_CONTEXT_MENU_TARGETS = "a[href], input, textarea, [contenteditable]:not([contenteditable='false'])"

// A right-click in a menu popup, which would otherwise open the context menu of the row that mounts it.
export function stopMenuContextMenu(event: SyntheticEvent): void {
	event.stopPropagation()

	if (!(event.target instanceof Element) || event.target.closest(NATIVE_CONTEXT_MENU_TARGETS) === null) {
		event.preventDefault()
	}
}
