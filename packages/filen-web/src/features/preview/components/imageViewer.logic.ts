// Pure zoom/pan math for imageViewer.tsx's ZoomableImage — framework-free (no DOM) so it is testable
// in node, mirroring every other viewer's own *.logic.ts sibling (e.g. pdfViewer.logic.ts).

export const IMAGE_MIN_SCALE = 0.25
export const IMAGE_MAX_SCALE = 8
export const IMAGE_DOUBLE_CLICK_SCALE = 2.5
// Wheel delta -> scale factor; a typical mouse-wheel notch (~100 deltaY) nudges zoom by ~15%.
export const IMAGE_WHEEL_SENSITIVITY = 0.0015

export interface ZoomTransform {
	scale: number
	x: number
	y: number
}

export interface Size {
	width: number
	height: number
}

export function clampImageScale(scale: number, maximum = IMAGE_MAX_SCALE): number {
	return Math.min(maximum, Math.max(IMAGE_MIN_SCALE, scale))
}

function hasArea({ width, height }: Size): boolean {
	return width > 0 && height > 0
}

// The rendered (unscaled, i.e. at ZoomTransform.scale === 1) box of `natural` inside `container`:
// the <img> is only bounded by max-width/max-height, so it shrinks to fit but never grows, and an image
// smaller than the container keeps its natural size. Falls back to the container's own size when either
// input is degenerate (a pre-layout 0×0 rect, or an image whose naturalWidth/Height hasn't resolved
// yet) rather than dividing by zero.
export function containSize(container: Size, natural: Size): Size {
	if (!hasArea(container) || !hasArea(natural)) {
		return container
	}

	const fit = Math.min(1, container.width / natural.width, container.height / natural.height)

	return { width: natural.width * fit, height: natural.height * fit }
}

// How far `natural` zooms in `container`: IMAGE_MAX_SCALE, or its actual size (one image pixel per CSS pixel) where
// that is further, as for a long screenshot shrunk to fit.
export function maxImageScale(container: Size, natural: Size | null): number {
	if (natural === null || !hasArea(container) || !hasArea(natural)) {
		return IMAGE_MAX_SCALE
	}

	return Math.max(IMAGE_MAX_SCALE, natural.width / containSize(container, natural).width)
}

// Clamps a pan offset so the scaled content can never be dragged far enough to leave a gap between
// its own edge and the container's edge — i.e. the content can slide until ITS edge reaches the
// container's edge, never further. When the scaled content is smaller than the container on an axis
// there is nothing to pan on that axis at all (maxX/Y floors at 0), so the content stays centered.
export function clampPan(container: Size, content: Size, scale: number, offset: { x: number; y: number }): { x: number; y: number } {
	const maxX = Math.max(0, (content.width * scale - container.width) / 2)
	const maxY = Math.max(0, (content.height * scale - container.height) / 2)

	return {
		x: Math.min(maxX, Math.max(-maxX, offset.x)),
		y: Math.min(maxY, Math.max(-maxY, offset.y))
	}
}

// A pointer-drag step: adds `delta` (the drag distance since pointerdown, in unscaled screen pixels —
// CSS translate() composes AFTER scale() in `translate(x,y) scale(s)`, so a drag delta needs no
// division by scale) to `origin` (the transform's own x/y at pointerdown) and clamps the result.
// `natural` is null before the image's own dimensions are known (can't clamp yet — returns the
// unclamped sum, which the caller re-clamps once a real size resolves via the same helper).
export function dragPan(
	origin: { x: number; y: number },
	delta: { x: number; y: number },
	scale: number,
	container: Size,
	natural: Size | null
): { x: number; y: number } {
	const raw = { x: origin.x + delta.x, y: origin.y + delta.y }

	if (natural === null) {
		return raw
	}

	return clampPan(container, containSize(container, natural), scale, raw)
}

// Wheel-zoom step: rescales by `deltaY` (a native WheelEvent's own field — see imageViewer.tsx's
// comment on why the listener must be a real, non-passive one) and re-anchors the pan offset so the
// point under the cursor (`pointerOffset`, the cursor's own position relative to the CONTAINER's
// center) stays visually fixed — the standard "zoom toward point" formula: for a point p in
// (unscaled, origin-at-container-center) content space, translate + scale * p must equal the same
// on-screen offset before and after, which solves to translate' = pointerOffset + (translate -
// pointerOffset) * (nextScale / prevScale). Snaps pan back to (0, 0) once zoomed back out to 1x or
// below — mirrors doubleClickZoom's own reset, so a wheel-zoomed-out image never leaves a stray,
// now-invisible-at-1x pan offset for the NEXT zoom-in to inherit.
export function wheelZoom(
	current: ZoomTransform,
	deltaY: number,
	pointerOffset: { x: number; y: number },
	container: Size,
	natural: Size | null
): ZoomTransform {
	const nextScale = clampImageScale(current.scale - deltaY * IMAGE_WHEEL_SENSITIVITY, maxImageScale(container, natural))

	if (nextScale <= 1) {
		return { scale: nextScale, x: 0, y: 0 }
	}

	const ratio = nextScale / current.scale
	const raw = {
		x: pointerOffset.x + (current.x - pointerOffset.x) * ratio,
		y: pointerOffset.y + (current.y - pointerOffset.y) * ratio
	}

	if (natural === null) {
		return { scale: nextScale, ...raw }
	}

	return { scale: nextScale, ...clampPan(container, containSize(container, natural), nextScale, raw) }
}

// A two-finger pinch step, from the transform and the fingers at the pinch's start (`startDistance` apart around
// `startMid`) to where they are now (`distance` apart around `mid`); midpoints relative to the container's center.
// Scales by the fingers' spread and keeps the content point that was under the start midpoint under the current
// one (so moving both fingers pans too), clamped like wheelZoom, with pan reset at 1x or below.
export function pinchZoom(
	start: ZoomTransform,
	startDistance: number,
	startMid: { x: number; y: number },
	distance: number,
	mid: { x: number; y: number },
	container: Size,
	natural: Size | null
): ZoomTransform {
	if (startDistance <= 0 || start.scale <= 0) {
		return start
	}

	const nextScale = clampImageScale((start.scale * distance) / startDistance, maxImageScale(container, natural))

	if (nextScale <= 1) {
		return { scale: nextScale, x: 0, y: 0 }
	}

	const ratio = nextScale / start.scale
	const raw = {
		x: mid.x - (startMid.x - start.x) * ratio,
		y: mid.y - (startMid.y - start.y) * ratio
	}

	if (natural === null) {
		return { scale: nextScale, ...raw }
	}

	return { scale: nextScale, ...clampPan(container, containSize(container, natural), nextScale, raw) }
}

// Double-click toggle: zoomed in (scale > 1) snaps back to 1x with pan reset (nothing left to clamp
// against at 1x — the whole content already fits); at rest, jumps to IMAGE_DOUBLE_CLICK_SCALE centered
// (no pan offset — a centered zoom-in is the sensible default, unlike wheel-zoom's
// toward-cursor behavior, which double-click doesn't attempt).
export function doubleClickZoom(current: ZoomTransform): ZoomTransform {
	return current.scale > 1 ? { scale: 1, x: 0, y: 0 } : { scale: IMAGE_DOUBLE_CLICK_SCALE, x: 0, y: 0 }
}
