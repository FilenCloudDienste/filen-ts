import {
	createContext,
	use,
	useLayoutEffect,
	useRef,
	useState,
	useSyncExternalStore,
	type Ref,
	type RefCallback,
	type RefObject
} from "react"
import { desktopBridge } from "@/lib/desktop"

// How far popups keep from the viewport edges. On the desktop shell's Windows/Linux window the window buttons sit
// over the top band of the page (the shell's strip, or a layer's taller header row), drawn above it. The top keeps the
// band's height clear, so a popup near the top flips below it. A popup whose anchor sits in the band opens partly
// inside it, so it also keeps the width the buttons take at each side clear and shifts in from under them. Read from
// the Window Controls Overlay, in the desktop app only (a browser tab has none). On macOS the traffic lights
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
const bridge = desktopBridge()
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
	if (bridge === undefined) {
		return undefined
	}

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

	if (!document.documentElement.matches(LIGHTS_SELECTOR)) {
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

let listening = false

// Follows the band from the first popup that opens or reads the padding, in the desktop app only: a browser tab has
// no band (its overlay never shows, and it has no traffic lights), so it listens to nothing.
function listen(): void {
	if (listening || bridge === undefined) {
		return
	}

	listening = true
	overlay?.addEventListener("geometrychange", sync)
	// A page zoom keeps the band's size in device pixels, so its CSS size changes without a geometry change.
	window.addEventListener("resize", sync)
	// macOS: a zoom or fullscreen change resizes the page before the shell's window state reaches lib/desktop.ts, which
	// applies it to the root (--window-zoom, data-window-fullscreen) from a listener registered before this one.
	if (typeof bridge.onWindowState === "function") {
		bridge.onWindowState(() => {
			sync()
		})
	}
}

// Whether the event has a pointer's position. Enter or Space on a button fires a click at 0,0 with no click count (and,
// where clicks are pointer events, no pointer type); a pointer event's own count is 0 by spec.
function isPointerAt(event: MouseEvent): boolean {
	return (
		event.detail > 0 ||
		event.type === "contextmenu" ||
		(typeof PointerEvent !== "undefined" && event instanceof PointerEvent && event.pointerType !== "")
	)
}

function inBand({ trigger, event }: PopupAnchorDetails): boolean {
	if (band === undefined) {
		return false
	}

	if (event instanceof MouseEvent && isPointerAt(event)) {
		return event.clientY < band.anchorHeight
	}

	return trigger !== undefined && trigger.getBoundingClientRect().top < band.anchorHeight
}

// Whether a popup anchored there opens in the band: the pointer that opened it, else its trigger's top edge. Called by
// a popup root as it opens, which first re-reads the band: macOS has no geometry event for a zoom or fullscreen change.
export function anchorInWindowBand(details: PopupAnchorDetails): boolean {
	listen()
	sync()

	return inBand(details)
}

function isMeasurable(anchor: unknown): anchor is Measurable {
	return typeof anchor === "object" && anchor !== null && "getBoundingClientRect" in anchor
}

// What a popup root knows of its anchor: whether it opened in the band, how many times it has opened (a positioner
// measures its own anchor once per open), and the trigger its wrapper registered.
export interface PopupAnchor {
	inBand: boolean
	opened: number
	trigger: RefObject<Element | null>
}

export const PopupAnchorInBand = createContext<PopupAnchor>({ inBand: false, opened: 0, trigger: { current: null } })

// A popup root's side of PopupAnchorInBand. `opened` is called from the root's onOpenChange as it opens; a popup the
// consumer opens through `open` alone (no onOpenChange for it) is measured by its registered trigger as it opens.
export function usePopupRootAnchor(open: boolean | undefined): { anchor: PopupAnchor; opened: (details: PopupAnchorDetails) => void } {
	const trigger = useRef<Element | null>(null)
	// Set by an onOpenChange opening a controlled popup, consumed by the `open` change that follows it.
	const openedByEvent = useRef(false)
	const [state, setState] = useState({ inBand: false, opened: 0 })

	useLayoutEffect(() => {
		if (open !== true) {
			openedByEvent.current = false

			return
		}

		if (openedByEvent.current) {
			openedByEvent.current = false

			return
		}

		const next = anchorInWindowBand({ trigger: trigger.current ?? undefined })

		setState(previous => ({ inBand: next, opened: previous.opened + 1 }))
	}, [open])

	return {
		anchor: { inBand: state.inBand, opened: state.opened, trigger },
		opened: details => {
			openedByEvent.current = open !== undefined

			const next = anchorInWindowBand(details)

			setState(previous => ({ inBand: next, opened: previous.opened + 1 }))
		}
	}
}

// A popup trigger's ref: registers the element with its root, then hands it to the consumer's ref.
export function usePopupTriggerRef<T extends Element>(ref: Ref<T> | undefined): RefCallback<T> {
	const { trigger } = use(PopupAnchorInBand)

	return element => {
		trigger.current = element

		const cleanup = typeof ref === "function" ? ref(element) : undefined

		if (ref !== null && ref !== undefined && typeof ref !== "function") {
			ref.current = element
		}

		return () => {
			if (trigger.current === element) {
				trigger.current = null
			}

			if (typeof cleanup === "function") {
				cleanup()
			} else if (typeof ref === "function") {
				ref(null)
			} else if (ref !== null && ref !== undefined) {
				ref.current = null
			}
		}
	}
}

// A positioner's anchor, measured once per open (not on each render): its own anchor's, else its root's word.
export function usePositionerAnchorInBand(anchor: unknown): boolean {
	const root = use(PopupAnchorInBand)
	const [own, setOwn] = useState<boolean | undefined>(undefined)
	// The anchor in effect, read by the measurement below without making each new anchor object a reason to measure.
	const latest = useRef<unknown>(undefined)

	useLayoutEffect(() => {
		latest.current = anchor
	})

	useLayoutEffect(() => {
		const current = latest.current

		setOwn(isMeasurable(current) ? anchorInWindowBand({ trigger: current }) : undefined)
	}, [root.opened])

	return own ?? root.inBand
}

// The same object until it changes.
export function popupCollisionPadding(): PopupPadding {
	return padding
}

export function popupBandCollisionPadding(): PopupPadding {
	return bandPadding
}

export function subscribePopupCollisionPadding(callback: () => void): () => void {
	listen()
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
