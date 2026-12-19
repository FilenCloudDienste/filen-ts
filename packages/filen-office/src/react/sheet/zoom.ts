// Zoom by gesture: Ctrl+wheel (a mouse wheel's steps, or a trackpad's pinch, which browsers send as Ctrl+wheel), a
// trackpad pinch where it arrives as gesture events (Safari), and a two-finger pinch on a touch screen.

// The app's zoom range, in percent (Excel's).
export const ZOOM_MIN = 10
export const ZOOM_MAX = 400
// One wheel step, in percent (Excel's Ctrl+wheel).
export const WHEEL_ZOOM_STEP = 15
// A pixel delta this large or larger in one event is a mouse wheel's step, not a trackpad pinch's increment.
const WHEEL_STEP_PX = 50

export function clampZoom(percent: number): number {
	return Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, percent))
}

// The zoom after a Ctrl+wheel event from `percent` (unrounded, clamped): a wheel's step (lines, pages, or a whole
// step in pixels) moves by WHEEL_ZOOM_STEP; a pinch's small pixel increments scale it continuously.
export function wheelZoom(percent: number, event: { readonly deltaY: number; readonly deltaMode: number }): number {
	const delta = event.deltaY

	if (delta === 0) return clampZoom(percent)

	if (event.deltaMode !== 0 || Math.abs(delta) >= WHEEL_STEP_PX) {
		return clampZoom(percent + (delta < 0 ? WHEEL_ZOOM_STEP : -WHEEL_ZOOM_STEP))
	}

	return clampZoom(percent * Math.exp(-delta / 100))
}

// The zoom a pinch has reached: its start's times how far the fingers (or the gesture's scale) have spread.
export function pinchZoom(start: number, scale: number): number {
	return Number.isFinite(scale) && scale > 0 ? clampZoom(start * scale) : clampZoom(start)
}

// Two touch points' distance and midpoint.
export function fingers(
	touches: ArrayLike<{ readonly clientX: number; readonly clientY: number }>
): { distance: number; x: number; y: number } | null {
	const a = touches[0]
	const b = touches[1]

	if (touches.length !== 2 || a === undefined || b === undefined) return null

	return {
		distance: Math.hypot(b.clientX - a.clientX, b.clientY - a.clientY),
		x: (a.clientX + b.clientX) / 2,
		y: (a.clientY + b.clientY) / 2
	}
}

// A gesture event's scale (since it started) and where it is (Safari's GestureEvent, absent from the DOM's types).
export function gestureOf(event: object): { scale: number; x: number; y: number } | null {
	if (!("scale" in event) || !("clientX" in event) || !("clientY" in event)) return null

	const { scale, clientX, clientY } = event

	return typeof scale === "number" && typeof clientX === "number" && typeof clientY === "number"
		? { scale, x: clientX, y: clientY }
		: null
}
