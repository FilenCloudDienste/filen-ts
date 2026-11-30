import { useSyncExternalStore } from "react"

// How far popups keep from the viewport edges. On the desktop shell's Windows/Linux window the window buttons sit
// over the page's top strip, so the top keeps the strip's height clear too and a popup near the top flips below
// them. Read from the Window Controls Overlay alone (no desktop bridge), so it holds in any environment.

export const POPUP_EDGE_PADDING = 5

export interface PopupPadding {
	top: number
	right: number
	bottom: number
	left: number
}

const overlay = typeof navigator === "undefined" ? undefined : navigator.windowControlsOverlay
const listeners = new Set<() => void>()

function stripHeight(): number {
	return overlay?.visible === true ? Math.round(overlay.getTitlebarAreaRect().height) : 0
}

function paddingFor(top: number): PopupPadding {
	return { top, right: POPUP_EDGE_PADDING, bottom: POPUP_EDGE_PADDING, left: POPUP_EDGE_PADDING }
}

let padding = paddingFor(stripHeight() + POPUP_EDGE_PADDING)

overlay?.addEventListener("geometrychange", () => {
	const top = stripHeight() + POPUP_EDGE_PADDING

	if (top === padding.top) {
		return
	}

	padding = paddingFor(top)

	for (const listener of listeners) {
		listener()
	}
})

// The same object until it changes.
export function popupCollisionPadding(): PopupPadding {
	return padding
}

export function subscribePopupCollisionPadding(callback: () => void): () => void {
	listeners.add(callback)

	return () => {
		listeners.delete(callback)
	}
}

// Called by a popup's positioner while it is open, so it follows a fullscreen change.
export function usePopupCollisionPadding(): PopupPadding {
	return useSyncExternalStore(subscribePopupCollisionPadding, popupCollisionPadding, popupCollisionPadding)
}

// An item-aligned select ignores the collision padding vertically and keeps only a margin from the viewport. Near the
// top (its trigger within the strip height + collision padding) that margin keeps the strip clear; elsewhere it is 0,
// so a select mid-screen never shifts.
export function selectTopMargin(triggerTop: number, padding: PopupPadding): number {
	if (padding.top <= POPUP_EDGE_PADDING) {
		return 0
	}

	return triggerTop < padding.top - POPUP_EDGE_PADDING + padding.top ? padding.top : 0
}
