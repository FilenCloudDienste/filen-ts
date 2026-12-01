import { createContext, useSyncExternalStore } from "react"

// How far popups keep from the viewport edges. On the desktop shell's Windows/Linux window the window buttons sit
// over the top band of the page (the shell's strip, or a layer's taller header row), drawn above it. The top keeps the
// band's height clear, so a popup near the top flips below it. A popup whose anchor sits in the band opens partly
// inside it, so it also keeps the width the buttons take at each side clear and shifts in from under them. Read from
// the Window Controls Overlay alone (no desktop bridge), so it holds in any environment. On macOS the traffic lights
// sit over the top-left corner instead: nothing is kept clear at the top, but a popup anchored in the header row keeps
// the lights' inset clear at the left (index.css --window-inset-left), so nothing reaches them.

export const POPUP_EDGE_PADDING = 5

export interface PopupPadding {
	top: number
	right: number
	bottom: number
	left: number
}

// The band the window buttons sit in, in CSS px: the height kept clear at the top, the height an anchor counts as in
// the band below, and the width the buttons take at each side.
export interface WindowBand {
	height: number
	anchorHeight: number
	left: number
	right: number
}

interface Measurable {
	getBoundingClientRect(): { top: number }
}

export interface PopupAnchorDetails {
	trigger?: Measurable | undefined
	event?: Event | undefined
}

const overlay = typeof navigator === "undefined" ? undefined : navigator.windowControlsOverlay
const listeners = new Set<() => void>()

// macOS with the lights showing, as index.css matches it for --window-inset-left.
const LIGHTS_SELECTOR = ':root[data-desktop="darwin"]:not([data-window-fullscreen], :has(:fullscreen))'
// The lights' inset and the header row's height, in rem (index.css 5rem, a layer's h-14).
const LIGHTS_INSET_REM = 5
const HEADER_ROW_REM = 3.5

// macOS: the lights keep their size in DIP, so the inset never drops below 5rem at 100% (index.css).
export function trafficLightsBand(rootFontSize: number, zoom: number): WindowBand {
	const inset = LIGHTS_INSET_REM * rootFontSize

	return {
		height: 0,
		anchorHeight: Math.round(HEADER_ROW_REM * rootFontSize),
		left: Math.round(Math.max(inset, inset / zoom)),
		right: 0
	}
}

function readBand(): WindowBand | undefined {
	if (overlay?.visible === true) {
		const rect = overlay.getTitlebarAreaRect()
		const height = Math.round(rect.height)

		return {
			height,
			anchorHeight: height,
			left: Math.max(0, Math.round(rect.x)),
			right: Math.max(0, Math.round(window.innerWidth - rect.x - rect.width))
		}
	}

	if (typeof document === "undefined" || !document.documentElement.matches(LIGHTS_SELECTOR)) {
		return undefined
	}

	const root = document.documentElement
	const zoom = Number(root.style.getPropertyValue("--window-zoom"))

	return trafficLightsBand(Number.parseFloat(getComputedStyle(root).fontSize) || 16, zoom > 0 ? zoom : 1)
}

export function popupPaddingFor(band: WindowBand | undefined, anchorInBand: boolean): PopupPadding {
	const sides = anchorInBand && band !== undefined

	return {
		top: (band?.height ?? 0) + POPUP_EDGE_PADDING,
		right: (sides ? band.right : 0) + POPUP_EDGE_PADDING,
		bottom: POPUP_EDGE_PADDING,
		left: (sides ? band.left : 0) + POPUP_EDGE_PADDING
	}
}

let band = readBand()
let padding = popupPaddingFor(band, false)
let bandPadding = popupPaddingFor(band, true)

function sync(): void {
	const next = readBand()

	if (
		next?.height === band?.height &&
		next?.anchorHeight === band?.anchorHeight &&
		next?.left === band?.left &&
		next?.right === band?.right
	) {
		return
	}

	band = next
	padding = popupPaddingFor(band, false)
	bandPadding = popupPaddingFor(band, true)

	for (const listener of listeners) {
		listener()
	}
}

if (overlay !== undefined) {
	overlay.addEventListener("geometrychange", sync)
	// A page zoom keeps the band's size in device pixels, so its CSS size changes without a geometry change.
	window.addEventListener("resize", sync)
} else if (typeof document !== "undefined") {
	// macOS: lib/desktop.ts marks the platform as it loads, maybe after this module. A zoom or fullscreen change
	// resizes the page.
	queueMicrotask(() => {
		if (document.documentElement.dataset["desktop"] === "darwin") {
			sync()
			window.addEventListener("resize", sync)
		}
	})
}

function inBand({ trigger, event }: PopupAnchorDetails): boolean {
	if (band === undefined) {
		return false
	}

	if (event instanceof MouseEvent) {
		return event.clientY < band.anchorHeight
	}

	return trigger !== undefined && trigger.getBoundingClientRect().top < band.anchorHeight
}

// Whether a popup anchored there opens in the band: the pointer that opened it, else its trigger's top edge. Called by
// a popup root as it opens, which first re-reads the band: macOS has no geometry event for a zoom or fullscreen change.
export function anchorInWindowBand(details: PopupAnchorDetails): boolean {
	sync()

	return inBand(details)
}

// Set by a popup root from the event that opened it, read by its positioner.
export const PopupAnchorInBand = createContext(false)

// A positioner given its own anchor (an element, or a point's virtual element) measures that; otherwise its root's word.
export function positionerAnchorInBand(anchor: unknown, fromRoot: boolean): boolean {
	if (typeof anchor === "object" && anchor !== null && "getBoundingClientRect" in anchor) {
		return inBand({ trigger: anchor as Measurable })
	}

	return fromRoot
}

// The same object until it changes.
export function popupCollisionPadding(): PopupPadding {
	return padding
}

export function popupBandCollisionPadding(): PopupPadding {
	return bandPadding
}

export function subscribePopupCollisionPadding(callback: () => void): () => void {
	listeners.add(callback)

	return () => {
		listeners.delete(callback)
	}
}

// Called by a popup's positioner while it is open, so it follows a fullscreen or zoom change.
export function usePopupCollisionPadding(anchorInBand?: boolean): PopupPadding {
	const snapshot = anchorInBand === true ? popupBandCollisionPadding : popupCollisionPadding

	return useSyncExternalStore(subscribePopupCollisionPadding, snapshot, snapshot)
}
