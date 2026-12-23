import { isOverlayOpenBesides } from "@/lib/keymap/dialogGuard"
import { ignoredUnderOverlays, shouldIgnoreEvent } from "@/lib/keymap/useAction"

// The queue popover's body, which its popup is recognised by.
export const NOW_PLAYING_PANEL_ID = "now-playing-panel"

// The bar's transport keys stand down under a dialog or menu, and while a video player holds the page's Media
// Session: the engine is paused under it, and a resumed track would play under the video.
export function transportKeyIgnored(event: Parameters<typeof ignoredUnderOverlays>[0], session: { readonly active: boolean }): boolean {
	return ignoredUnderOverlays(event) || !session.active
}

// The queue popover is a dialog itself: its own key closes it, but not from under another dialog or menu.
export function queueKeyIgnored(event: Parameters<typeof shouldIgnoreEvent>[0], session: { readonly active: boolean }): boolean {
	return shouldIgnoreEvent(event) || !session.active || isOverlayOpenBesides(document.getElementById(NOW_PLAYING_PANEL_ID))
}
