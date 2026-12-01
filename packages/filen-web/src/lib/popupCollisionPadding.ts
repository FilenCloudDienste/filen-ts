import { createContext, useSyncExternalStore } from "react"

// How far popups keep from the viewport edges. On the desktop shell's Windows/Linux window the window buttons sit
// over the top band of the page (the shell's strip, or a layer's taller header row), drawn above it. The top keeps the
// band's height clear, so a popup near the top flips below it. A popup whose anchor sits in the band opens partly
// inside it, so it also keeps the width the buttons take at each side clear and shifts in from under them. Read from
// the Window Controls Overlay alone (no desktop bridge), so it holds in any environment.

export const POPUP_EDGE_PADDING = 5

export interface PopupPadding {
	top: number
	right: number
	bottom: number
	left: number
}

// The band the window buttons sit in, in CSS px: its height and the width the buttons take at each side.
export interface WindowBand {
	height: number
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

function readBand(): WindowBand | undefined {
	if (overlay?.visible !== true) {
		return undefined
	}

	const rect = overlay.getTitlebarAreaRect()

	return {
		height: Math.round(rect.height),
		left: Math.max(0, Math.round(rect.x)),
		right: Math.max(0, Math.round(window.innerWidth - rect.x - rect.width))
	}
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

	if (next?.height === band?.height && next?.left === band?.left && next?.right === band?.right) {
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
}

// Whether a popup anchored there opens in the band: the pointer that opened it, else its trigger's top edge.
export function anchorInWindowBand({ trigger, event }: PopupAnchorDetails): boolean {
	if (band === undefined) {
		return false
	}

	if (event instanceof MouseEvent) {
		return event.clientY < band.height
	}

	return trigger !== undefined && trigger.getBoundingClientRect().top < band.height
}

// Set by a popup root from the event that opened it, read by its positioner.
export const PopupAnchorInBand = createContext(false)

// A positioner given its own anchor (an element, or a point's virtual element) measures that; otherwise its root's word.
export function positionerAnchorInBand(anchor: unknown, fromRoot: boolean): boolean {
	if (typeof anchor === "object" && anchor !== null && "getBoundingClientRect" in anchor) {
		return anchorInWindowBand({ trigger: anchor as Measurable })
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
