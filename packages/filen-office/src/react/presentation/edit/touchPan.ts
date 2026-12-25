import { DRAG_START_PX } from "./handles"

// Fingers that scroll a zoomed slide: the selection layer and the open text box take every touch (touch-action none, or
// the browser would scroll under their drags), so the view is scrolled here. One finger pans from where the layer finds
// nothing to press (`take`), two from anywhere on either, unless the first already drags something. It listens on the
// view, ahead of both, and measures client px: slide px move with the scroll.

// How far (client px) a finger that pans on its own goes before it does: a tap rolls further than a mouse click moves.
const PAN_START_PX = 10

export interface TouchPanHost {
	// Whether a press or drag runs on the layer or its guides: the fingers beside it scroll nothing.
	busy(): boolean
	// The press of this pointer became a pan: whatever it started is dropped.
	drop(pointer: number): void
}

interface Finger {
	x: number
	y: number
}

// Scrolls the view to `at`; where it is then: at an edge the pan goes on from there, a fraction of a px the browser left
// out is kept.
function scrollTo(view: HTMLElement, side: "scrollLeft" | "scrollTop", at: number): number {
	if (view[side] !== at) view[side] = at

	const now = view[side]

	return Math.abs(now - at) < 1 ? at : now
}

export class TouchPan {
	private readonly view: HTMLElement
	private readonly host: TouchPanHost
	private readonly fingers = new Map<number, Finger>()
	// The finger that pans on its own once it moves.
	private taken: number | undefined
	// Whether the first finger moved past a click, so whatever it pressed is being dragged.
	private dragging = false
	private panning = false
	private left = 0
	private top = 0
	private frame = 0

	// `view`: the slide's view (SlideView's [data-fo-slide-view]).
	constructor(view: HTMLElement, host: TouchPanHost) {
		this.view = view
		this.host = host
		view.addEventListener("pointerdown", this.onDown, true)
	}

	dispose(): void {
		this.end()
		this.view.removeEventListener("pointerdown", this.onDown, true)
	}

	// The layer found nothing under this finger's press: it pans once it moves. False when the slide does not scroll.
	take(pointer: number): boolean {
		if (!this.fingers.has(pointer) || !this.scrolls()) return false

		this.taken = pointer

		return true
	}

	// Another layer took the press (a drawing guide): its finger is not followed.
	forget(): void {
		this.end()
	}

	private scrolls(): boolean {
		const view = this.view

		return "foZoomed" in view.dataset && (view.scrollWidth > view.clientWidth || view.scrollHeight > view.clientHeight)
	}

	private readonly onDown = (event: PointerEvent): void => {
		if (event.pointerType !== "touch") return
		// The first finger down: any other's end was missed.
		if (event.isPrimary) this.end()

		if (this.fingers.size === 0) {
			const pressed = (event.target as Element).closest("[data-fo-shape-edit], .fo-text-edit-box")

			if (pressed === null || this.host.busy()) return

			this.fingers.set(event.pointerId, { x: event.clientX, y: event.clientY })
			this.view.addEventListener("pointermove", this.onMove, true)
			this.view.addEventListener("pointerup", this.onUp, true)
			this.view.addEventListener("pointercancel", this.onUp, true)

			return
		}

		if (!this.panning && (this.dragging || !this.scrolls())) return

		event.preventDefault()
		event.stopPropagation()
		this.fingers.set(event.pointerId, { x: event.clientX, y: event.clientY })

		if (this.panning) this.view.setPointerCapture(event.pointerId)
		else this.start()
	}

	private readonly onMove = (event: PointerEvent): void => {
		const finger = this.fingers.get(event.pointerId)

		if (finger === undefined) return

		const dx = event.clientX - finger.x
		const dy = event.clientY - finger.y

		if (!this.panning) {
			const taken = this.taken === event.pointerId

			if (this.dragging || Math.hypot(dx, dy) < (taken ? PAN_START_PX : DRAG_START_PX)) return

			if (!taken) {
				this.dragging = true

				return
			}

			this.start()
		}

		event.stopPropagation()
		finger.x = event.clientX
		finger.y = event.clientY
		this.left -= dx / this.fingers.size
		this.top -= dy / this.fingers.size

		if (this.frame === 0) this.frame = requestAnimationFrame(this.draw)
	}

	private readonly onUp = (event: PointerEvent): void => {
		if (!this.fingers.delete(event.pointerId)) return
		// The end of a pan is no click: the format painter paints on a release that reaches the document.
		if (this.panning) event.stopPropagation()
		if (this.fingers.size === 0) this.end()
	}

	private readonly draw = (): void => {
		this.frame = 0
		this.left = scrollTo(this.view, "scrollLeft", this.left)
		this.top = scrollTo(this.view, "scrollTop", this.top)
	}

	private start(): void {
		this.panning = true
		this.left = this.view.scrollLeft
		this.top = this.view.scrollTop

		for (const pointer of this.fingers.keys()) {
			this.host.drop(pointer)
			this.view.setPointerCapture(pointer)
		}
	}

	private end(): void {
		if (this.frame !== 0) {
			cancelAnimationFrame(this.frame)
			this.draw()
		}

		this.fingers.clear()
		this.taken = undefined
		this.dragging = false
		this.panning = false
		this.view.removeEventListener("pointermove", this.onMove, true)
		this.view.removeEventListener("pointerup", this.onUp, true)
		this.view.removeEventListener("pointercancel", this.onUp, true)
	}
}
