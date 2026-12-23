import { useEffect, useEffectEvent, useRef } from "react"
import { type LayoutChangeEvent, type StyleProp, type ViewStyle } from "react-native"
import {
	GestureDetector,
	GestureStateManager,
	type PanGestureConfig,
	type PinchGestureConfig,
	type TapGesture,
	type TapGestureConfig,
	useCompetingGestures,
	usePanGesture,
	usePinchGesture,
	useTapGesture
} from "react-native-gesture-handler"
import Animated, {
	type SharedValue,
	useSharedValue,
	useAnimatedStyle,
	useAnimatedReaction,
	withSpring,
	withTiming,
	withDecay,
	cancelAnimation
} from "react-native-reanimated"
import { scheduleOnRN } from "react-native-worklets"

const MIN_ZOOM = 1
const MAX_ZOOM = 10
const DOUBLE_TAP_ZOOM = 2
const PINCH_DISMISS_THRESHOLD = 0.75
const PINCH_DISMISS_VELOCITY = -1.5
const PINCH_DISMISS_VELOCITY_MAX_SCALE = 0.95
const PINCH_DISMISS_SCALE_FLOOR = 0.15
const PINCH_DISMISS_FADE_DURATION = 160
const MAX_PAN_VELOCITY = 3000
const RUBBER_BAND_COEFFICIENT = 0.55
const OVERSCALE_RESISTANCE = 0.3
const UNDERSCALE_RESISTANCE = 0.45
const PAN_FAIL_SLOP_SQUARED = 64
// Zoomed in, finger jitter within 4 pt stays a tap; below the platform scroll slops (Android 8 dp, UIKit 10 pt).
const PAN_ACTIVATE_SLOP_SQUARED = 16
const SINGLE_TAP_MAX_DISTANCE = 16
// Both platforms measure it from the FIRST tap's start, so it has to cover the gap between the two taps
// (100 dp is Android's own double-tap slop).
const DOUBLE_TAP_MAX_DISTANCE = 100

// Settling into bounds after a gesture ends — critically damped (dampingRatio 1
// + overshootClamping) so the content arrives once and stays put. The old 0.9
// (underdamped, overshoots) applied through three independent springs that could
// desync was the jarring "snap back".
const SPRING_SETTLE = {
	duration: 350,
	dampingRatio: 1,
	overshootClamping: true
}

// Double-tap zoom toggle — fast and critically damped like iOS Photos.
const SPRING_TOGGLE = {
	duration: 320,
	dampingRatio: 1
}

const containerViewStyle: ViewStyle = {
	flex: 1,
	overflow: "hidden"
}

const innerViewStyle: ViewStyle = {
	flex: 1
}

function clampNumber(value: number, min: number, max: number): number {
	"worklet"

	return Math.max(min, Math.min(max, value))
}

// Size of the letterboxed ("contain"-fitted) content inside the container at
// scale 1. Falls back to the container itself when the content size is unknown.
export function getDisplayedContentSize(
	containerWidth: number,
	containerHeight: number,
	contentWidth: number,
	contentHeight: number
): {
	width: number
	height: number
} {
	"worklet"

	if (contentWidth <= 0 || contentHeight <= 0 || containerWidth <= 0 || containerHeight <= 0) {
		return {
			width: containerWidth,
			height: containerHeight
		}
	}

	const fit = Math.min(containerWidth / contentWidth, containerHeight / contentHeight)

	return {
		width: contentWidth * fit,
		height: contentHeight * fit
	}
}

// Per-axis pan limit: an axis only becomes pannable once the scaled content
// exceeds the container on that axis (so letterboxed photos cannot be dragged
// into the void on the letterboxed axis — iOS Photos behavior).
export function getPanBounds(
	scale: number,
	containerWidth: number,
	containerHeight: number,
	contentWidth: number,
	contentHeight: number
): {
	x: number
	y: number
} {
	"worklet"

	const displayed = getDisplayedContentSize(containerWidth, containerHeight, contentWidth, contentHeight)

	return {
		x: Math.max(0, (displayed.width * scale - containerWidth) / 2),
		y: Math.max(0, (displayed.height * scale - containerHeight) / 2)
	}
}

// UIScrollView's rubber-band curve: asymptotically approaches `dimension`,
// never reaches it. c = 0.55 is Apple's constant.
export function rubberBandOffset(distance: number, dimension: number): number {
	"worklet"

	if (dimension <= 0 || distance <= 0) {
		return 0
	}

	return (1 - 1 / ((distance * RUBBER_BAND_COEFFICIENT) / dimension + 1)) * dimension
}

export function rubberBandClamp(value: number, min: number, max: number, dimension: number): number {
	"worklet"

	if (value < min) {
		return min - rubberBandOffset(min - value, dimension)
	}

	if (value > max) {
		return max + rubberBandOffset(value - max, dimension)
	}

	return value
}

// Per-axis pan-release decision. In-bounds → a momentum decay clamped to the
// edge (no rubber-band bounce — that flag was the "bounces too much"). Released
// past the edge (the drag rubber-banded out) → a gentle critically-damped spring
// back to the bound. Pure so the decision is unit-testable; the caller turns it
// into withDecay / withSpring.
export function planAxisRelease(
	value: number,
	bound: number,
	velocity: number
): { type: "decay"; clamp: [number, number]; velocity: number } | { type: "spring"; to: number } {
	"worklet"

	if (value > bound) {
		return { type: "spring", to: bound }
	}

	if (value < -bound) {
		return { type: "spring", to: -bound }
	}

	return { type: "decay", clamp: [-bound, bound], velocity }
}

// Per-axis settle for a touch that stopped the translation without handing it over
// to a decay / spring. null = already in bounds, nothing to animate. The bound is
// the one for the scale the content is HEADING to, so a stopped zoom-out ends at 0.
export function planStrandedAxis(value: number, bound: number): number | null {
	"worklet"

	const settled = clampNumber(value, -bound, bound)

	return settled === value ? null : settled
}

// Damped scale outside [min, max] — pinching past the limits gives with
// resistance instead of hitting a hard wall, then springs back on release.
export function rubberBandScale(raw: number, min: number, max: number): number {
	"worklet"

	if (raw > max) {
		return max * Math.pow(raw / max, OVERSCALE_RESISTANCE)
	}

	if (raw < min && raw > 0) {
		return min * Math.pow(raw / min, UNDERSCALE_RESISTANCE)
	}

	return raw
}

export type ZoomableViewProps = {
	children: React.ReactNode
	onZoomChange?: (zoom: number) => void
	onSingleTap?: () => void
	style?: StyleProp<ViewStyle>
	scaleValue?: SharedValue<number>
	onPinchDismiss?: () => void
	onPinchActiveChange?: (active: boolean) => void
	contentSize?: {
		width: number
		height: number
	}
}

type SharedValues = {
	scale: SharedValue<number>
	// The scale the content is heading to: ahead of `scale` while a zoom spring runs.
	targetScale: SharedValue<number>
	translateX: SharedValue<number>
	translateY: SharedValue<number>
	opacity: SharedValue<number>
	savedScale: SharedValue<number>
	// Translate captured at the start of the active gesture (pinch OR pan). The
	// competing composition means pinch and pan never run on the same touch stream, so
	// they safely share one anchor — no separate pinch anchor is needed anymore.
	savedTranslateX: SharedValue<number>
	savedTranslateY: SharedValue<number>
	// e.scale captured at pinch start, to normalise the recognizer's cumulative
	// scale to 1 at the moment the pinch activates.
	pinchBaseScale: SharedValue<number>
	panTouchStartX: SharedValue<number>
	panTouchStartY: SharedValue<number>
	// 1 from a touch stopping the translation until a decay / spring / pinch takes it
	// over; still 1 when the touch ends means the content has to be settled.
	translateHeld: SharedValue<number>
	// 1 while a pinch is active — drives the gallery pager-block + release re-align.
	pinchActive: SharedValue<number>
	// 0 until the pinch's first onUpdate re-captures the focal/scale baseline. The
	// activation (onStart) event is not trustworthy on Android: PinchGestureHandler
	// seeds its focal point with the FIRST pointer's position and the manual
	// activation races the ScaleGestureDetector's two-finger centroid, so anchoring
	// on onStart makes the first frame jump toward the first finger. Re-anchoring on
	// the first CHANGED event keeps baseline and deltas in the same event stream.
	pinchAnchored: SharedValue<number>
	dismissCommitted: SharedValue<number>
	focalX: SharedValue<number>
	focalY: SharedValue<number>
	containerWidth: SharedValue<number>
	containerHeight: SharedValue<number>
	contentWidth: SharedValue<number>
	contentHeight: SharedValue<number>
}

function panBoundsFor(
	sv: SharedValues,
	scale: number
): {
	x: number
	y: number
} {
	"worklet"

	return getPanBounds(scale, sv.containerWidth.value, sv.containerHeight.value, sv.contentWidth.value, sv.contentHeight.value)
}

// One frame of the pinch transform, extracted as a pure UI-thread worklet so it
// is unit-testable. Anchors on savedTranslateX/Y (the translate captured at pinch
// start). With the competing composition the pan never runs during a pinch, so this
// anchor is stable for the whole gesture (no dual-anchor dance needed anymore).
//
// Glues the focal material point under the fingers (the two-finger model):
// t = focal - centerToContent · (newScale / savedScale). Equivalent algebra to
// the closed form below.
export function computePinchTransform(
	sv: SharedValues,
	eScale: number,
	eFocalX: number,
	eFocalY: number,
	hasDismiss: boolean
): {
	scale: number
	translateX: number
	translateY: number
} {
	"worklet"

	const raw = (sv.savedScale.value * eScale) / sv.pinchBaseScale.value
	const newScale = rubberBandScale(raw, hasDismiss ? PINCH_DISMISS_SCALE_FLOOR : MIN_ZOOM, MAX_ZOOM)
	const ratio = newScale / sv.savedScale.value
	const centerX = sv.containerWidth.value / 2
	const centerY = sv.containerHeight.value / 2
	const rawTx =
		sv.savedTranslateX.value + (sv.focalX.value - centerX - sv.savedTranslateX.value) * (1 - ratio) + (eFocalX - sv.focalX.value)
	const rawTy =
		sv.savedTranslateY.value + (sv.focalY.value - centerY - sv.savedTranslateY.value) * (1 - ratio) + (eFocalY - sv.focalY.value)

	if (newScale < MIN_ZOOM) {
		// Shrinking towards dismissal — the image follows the fingers freely.
		return {
			scale: newScale,
			translateX: rawTx,
			translateY: rawTy
		}
	}

	const bounds = panBoundsFor(sv, newScale)

	return {
		scale: newScale,
		translateX: rubberBandClamp(rawTx, -bounds.x, bounds.x, sv.containerWidth.value),
		translateY: rubberBandClamp(rawTy, -bounds.y, bounds.y, sv.containerHeight.value)
	}
}

// The rest position a pinch settles to on release: scale clamped into
// [MIN_ZOOM, MAX_ZOOM], translation re-derived focal-anchored AT THE CLAMPED SCALE
// (so the pinch origin stays put), then hard-clamped into pan bounds. Pure so
// the settle target is unit-testable and identical to the live math — settling
// scale + both axes to this single target with one critically-damped spring is
// what removes the snap-back.
export function computePinchSettleTarget(sv: SharedValues): {
	scale: number
	translateX: number
	translateY: number
} {
	"worklet"

	const targetScale = clampNumber(sv.scale.value, MIN_ZOOM, MAX_ZOOM)
	const ratio = targetScale / sv.scale.value
	const centerX = sv.containerWidth.value / 2
	const centerY = sv.containerHeight.value / 2
	const bounds = panBoundsFor(sv, targetScale)

	return {
		scale: targetScale,
		translateX: clampNumber(sv.translateX.value + (sv.focalX.value - centerX - sv.translateX.value) * (1 - ratio), -bounds.x, bounds.x),
		translateY: clampNumber(sv.translateY.value + (sv.focalY.value - centerY - sv.translateY.value) * (1 - ratio), -bounds.y, bounds.y)
	}
}

// Module scope for the shared-value write (see buildScaleMirror). Decided on the view's
// OWN scale: a view at rest leaves the shared one to its neighbours, a running pinch or
// spring has moved it without a report. A committed dismiss keeps the backdrop faded.
function releaseSharedScale(
	scale: SharedValue<number>,
	dismissCommitted: SharedValue<number>,
	scaleValue: SharedValue<number> | undefined
) {
	if (scaleValue && scale.value !== MIN_ZOOM && dismissCommitted.value === 0) {
		scaleValue.value = MIN_ZOOM
	}
}

// Module scope so the React Compiler does not analyse the shared-value write
// (mutating a hook argument inside a render-created closure is rejected).
function buildScaleMirror(scaleValue: SharedValue<number> | undefined) {
	return (current: number) => {
		"worklet"

		if (scaleValue) {
			scaleValue.value = current
		}
	}
}

// Module scope for the same reason: the compiler rejects writes to
// hook-returned values inside component-scope closures/effects.
function applyContainerLayout(containerWidth: SharedValue<number>, containerHeight: SharedValue<number>, e: LayoutChangeEvent) {
	containerWidth.value = e.nativeEvent.layout.width
	containerHeight.value = e.nativeEvent.layout.height
}

function applyContentSize(
	contentWidth: SharedValue<number>,
	contentHeight: SharedValue<number>,
	contentSize: { width: number; height: number } | undefined
) {
	contentWidth.value = contentSize?.width ?? 0
	contentHeight.value = contentSize?.height ?? 0
}

/**
 * The gesture configs are built at module scope so the React Compiler does not
 * analyse them. The compiler only inspects React components and hooks — plain
 * functions are left alone, which avoids "Cannot access refs during render" and
 * "This value cannot be modified" diagnostics that fire when shared values are
 * mutated inside closures created during render. useZoomGestures is the hook
 * boundary: the compiler freezes its arguments and memoizes each config on them,
 * so a gesture's native config is re-sent only when an input changes, not on
 * every render.
 *
 * The worklets plugin still processes every `"worklet"` directive regardless of
 * where the enclosing function lives, and worklet callbacks make the hook route
 * the gesture's events to the UI thread.
 *
 * Transform model: the content is translated then scaled about the container
 * center. During gestures nothing is hard-clamped — out-of-bounds translation
 * and scale get rubber-band resistance and spring back into bounds on release,
 * matching the iOS scroll/zoom feel. Below MIN_ZOOM (pinch-to-dismiss) the
 * content follows the fingers freely and the release either commits the
 * dismiss (shrink + fade, then notify) or springs back to rest.
 */
export function buildPinchConfig(
	sv: SharedValues,
	notifyZoomChange: (zoom: number) => void,
	hasPinchDismiss: boolean,
	notifyPinchDismiss: () => void,
	notifyPinchActive: (active: boolean) => void
): PinchGestureConfig {
	return {
		manualActivation: true,
		onTouchesDown: e => {
			"worklet"

			// Two fingers = a pinch. Activate synchronously on the UI thread: this
			// starts the pinch AND cancels the parent FlashList's native scroll in
			// the same frame (a JS scrollEnabled toggle loses that race). One finger
			// keeps the pinch dormant so the pan / taps can win the race.
			if (e.numberOfTouches >= 2) {
				GestureStateManager.activate(e.handlerTag)
			}
		},
		onTouchesUp: e => {
			"worklet"

			// Drop below two fingers → end the pinch (fires onDeactivate → the single
			// settle). Because the pinch holds the race until it ends, a staggered
			// 2→1→0 lift can no longer hand a lone finger to the pan mid-release —
			// that handoff was the snap-back.
			if (e.numberOfTouches < 2) {
				GestureStateManager.deactivate(e.handlerTag)
			}
		},
		onActivate: e => {
			"worklet"

			// Catch a running settle/snap-back animation seamlessly instead of
			// fighting it (re-pinching mid-animation used to jump).
			cancelAnimation(sv.scale)
			cancelAnimation(sv.translateX)
			cancelAnimation(sv.translateY)

			sv.translateHeld.value = 0
			sv.savedScale.value = sv.scale.value
			sv.savedTranslateX.value = sv.translateX.value
			sv.savedTranslateY.value = sv.translateY.value
			// Fallback baseline only (a pinch that ends without a single update, e.g.
			// computePinchSettleTarget reading focalX) — the authoritative anchor is
			// re-captured on the first onUpdate below (see SharedValues.pinchAnchored).
			sv.pinchBaseScale.value = e.scale
			sv.focalX.value = e.focalX
			sv.focalY.value = e.focalY
			sv.pinchAnchored.value = 0

			if (sv.pinchActive.value === 0) {
				sv.pinchActive.value = 1

				scheduleOnRN(notifyPinchActive, true)
			}
		},
		onUpdate: e => {
			"worklet"

			if (sv.dismissCommitted.value === 1 || e.numberOfPointers < 2) {
				return
			}

			// First two-finger update: re-anchor the baseline from THIS event stream and
			// apply nothing this frame. The content has not moved since onActivate, so
			// skipping one frame is invisible — while any mismatch between the activation
			// event's focal/scale and the update stream (Android's first-pointer focal
			// seed) would otherwise land as a jump toward the first finger.
			if (sv.pinchAnchored.value === 0) {
				sv.pinchAnchored.value = 1
				sv.pinchBaseScale.value = e.scale
				sv.focalX.value = e.focalX
				sv.focalY.value = e.focalY

				return
			}

			const next = computePinchTransform(sv, e.scale, e.focalX, e.focalY, hasPinchDismiss)

			sv.translateX.value = next.translateX
			sv.translateY.value = next.translateY
			sv.scale.value = next.scale
			sv.targetScale.value = next.scale
		},
		onDeactivate: e => {
			"worklet"

			if (sv.dismissCommitted.value === 1) {
				return
			}

			if (
				hasPinchDismiss &&
				(sv.scale.value < PINCH_DISMISS_THRESHOLD ||
					(sv.scale.value < PINCH_DISMISS_VELOCITY_MAX_SCALE && e.velocity < PINCH_DISMISS_VELOCITY))
			) {
				sv.dismissCommitted.value = 1

				// Keep shrinking along the gesture's trajectory while fading out,
				// so the route pops on an already-invisible view (no double
				// animation from the navigator).
				sv.scale.value = withTiming(sv.scale.value * 0.6, {
					duration: PINCH_DISMISS_FADE_DURATION
				})

				sv.opacity.value = withTiming(
					0,
					{
						duration: PINCH_DISMISS_FADE_DURATION
					},
					finished => {
						"worklet"

						if (finished) {
							scheduleOnRN(notifyPinchDismiss)
						}
					}
				)

				return
			}

			// Spring scale and translation back into bounds, anchored at the pinch
			// focal point so over-zoom releases zoom back where you pinched. One
			// critically-damped settle for all three values (SPRING_SETTLE) — the
			// underdamped, three-independent-spring version was the snap-back.
			const target = computePinchSettleTarget(sv)

			sv.targetScale.value = target.scale

			if (target.scale !== sv.scale.value) {
				sv.scale.value = withSpring(target.scale, SPRING_SETTLE)
			}

			if (target.translateX !== sv.translateX.value) {
				sv.translateX.value = withSpring(target.translateX, SPRING_SETTLE)
			}

			if (target.translateY !== sv.translateY.value) {
				sv.translateY.value = withSpring(target.translateY, SPRING_SETTLE)
			}

			scheduleOnRN(notifyZoomChange, target.scale)
		},
		onFinalize: () => {
			"worklet"

			if (sv.pinchActive.value === 1) {
				sv.pinchActive.value = 0

				scheduleOnRN(notifyPinchActive, false)
			}
		}
	}
}

export function buildPanConfig(sv: SharedValues): PanGestureConfig {
	return {
		manualActivation: true,
		maxPointers: 1,
		onTouchesDown: e => {
			"worklet"

			const touch = e.allTouches[0]

			if (touch) {
				sv.panTouchStartX.value = touch.x
				sv.panTouchStartY.value = touch.y
			}

			// Catch a decaying/settling image under the finger (iOS behavior:
			// touching a moving scroll view stops it immediately). A zoom-out runs on:
			// its scale spring is not stopped, so the translation has to reach 0 with it.
			if (sv.targetScale.value > MIN_ZOOM) {
				cancelAnimation(sv.translateX)
				cancelAnimation(sv.translateY)

				sv.translateHeld.value = 1
			}
		},
		onTouchesMove: e => {
			"worklet"

			const touch = e.allTouches[0]

			if (!touch) {
				return
			}

			const dx = touch.x - sv.panTouchStartX.value
			const dy = touch.y - sv.panTouchStartY.value
			const distanceSquared = dx * dx + dy * dy

			// Zoomed in → this single finger pans the image: activate (also blocks
			// the pager). maxPointers 1 makes a second finger FAIL this pan, handing
			// the stream to the pinch — that is the pan→pinch transition. Activating
			// cancels the taps, so jitter inside the slop leaves the pan undecided.
			if (sv.targetScale.value > MIN_ZOOM && sv.dismissCommitted.value === 0) {
				if (distanceSquared > PAN_ACTIVATE_SLOP_SQUARED) {
					GestureStateManager.activate(e.handlerTag)
				}

				return
			}

			// At rest (or zooming out to it) a definite drag must FAIL so the FlashList
			// pager and the gallery swipe-down dismiss (both wait on this via UIKit
			// failure arbitration) can take over. Slop keeps it alive through landing
			// jitter.
			if (distanceSquared > PAN_FAIL_SLOP_SQUARED) {
				GestureStateManager.fail(e.handlerTag)
			}
		},
		onActivate: e => {
			"worklet"

			// Android restarts the translation on activation; iOS keeps counting from the
			// touch-down, which would land the slop as a jump on the first update.
			sv.savedTranslateX.value = sv.translateX.value - e.translationX
			sv.savedTranslateY.value = sv.translateY.value - e.translationY
		},
		onUpdate: e => {
			"worklet"

			if (sv.scale.value <= MIN_ZOOM || sv.targetScale.value <= MIN_ZOOM || sv.dismissCommitted.value === 1) {
				return
			}

			const bounds = panBoundsFor(sv, sv.scale.value)

			sv.translateX.value = rubberBandClamp(sv.savedTranslateX.value + e.translationX, -bounds.x, bounds.x, sv.containerWidth.value)
			sv.translateY.value = rubberBandClamp(sv.savedTranslateY.value + e.translationY, -bounds.y, bounds.y, sv.containerHeight.value)
		},
		onDeactivate: e => {
			"worklet"

			if (e.canceled || sv.dismissCommitted.value === 1) {
				return
			}

			sv.translateHeld.value = 0

			const bounds = panBoundsFor(sv, sv.targetScale.value)

			// In-bounds → momentum decay that ARRESTS at the edge (no rubber-band
			// bounce). Released past the edge → a gentle critically-damped spring
			// back. Decided per axis so a fling on one axis doesn't bounce the other.
			const relX = planAxisRelease(sv.translateX.value, bounds.x, clampNumber(e.velocityX, -MAX_PAN_VELOCITY, MAX_PAN_VELOCITY))
			const relY = planAxisRelease(sv.translateY.value, bounds.y, clampNumber(e.velocityY, -MAX_PAN_VELOCITY, MAX_PAN_VELOCITY))

			sv.translateX.value =
				relX.type === "decay" ? withDecay({ velocity: relX.velocity, clamp: relX.clamp }) : withSpring(relX.to, SPRING_SETTLE)
			sv.translateY.value =
				relY.type === "decay" ? withDecay({ velocity: relY.velocity, clamp: relY.clamp }) : withSpring(relY.to, SPRING_SETTLE)
		},
		onFinalize: () => {
			"worklet"

			// Also runs for a touch that never became a pan (a tap, or a failed or
			// canceled one), whose touch-down may have stopped a spring midway.
			if (sv.translateHeld.value === 0) {
				return
			}

			sv.translateHeld.value = 0

			if (sv.pinchActive.value === 1 || sv.dismissCommitted.value === 1) {
				return
			}

			const bounds = panBoundsFor(sv, sv.targetScale.value)
			const settledX = planStrandedAxis(sv.translateX.value, bounds.x)
			const settledY = planStrandedAxis(sv.translateY.value, bounds.y)

			if (settledX !== null) {
				sv.translateX.value = withSpring(settledX, SPRING_SETTLE)
			}

			if (settledY !== null) {
				sv.translateY.value = withSpring(settledY, SPRING_SETTLE)
			}
		}
	}
}

export function buildDoubleTapConfig(sv: SharedValues, notifyZoomChange: (zoom: number) => void): TapGestureConfig {
	return {
		numberOfTaps: 2,
		maxDelay: 300,
		maxDistance: DOUBLE_TAP_MAX_DISTANCE,
		onDeactivate: e => {
			"worklet"

			if (sv.dismissCommitted.value === 1) {
				return
			}

			// The pan can finalize after this: the springs below own the translation now.
			sv.translateHeld.value = 0

			if (sv.scale.value > MIN_ZOOM) {
				sv.targetScale.value = MIN_ZOOM
				sv.scale.value = withSpring(MIN_ZOOM, SPRING_TOGGLE)
				sv.translateX.value = withSpring(0, SPRING_TOGGLE)
				sv.translateY.value = withSpring(0, SPRING_TOGGLE)

				scheduleOnRN(notifyZoomChange, MIN_ZOOM)

				return
			}

			const targetScale = DOUBLE_TAP_ZOOM
			const centerX = sv.containerWidth.value / 2
			const centerY = sv.containerHeight.value / 2
			const bounds = panBoundsFor(sv, targetScale)
			const targetTx = clampNumber((e.x - centerX) * (1 - targetScale), -bounds.x, bounds.x)
			const targetTy = clampNumber((e.y - centerY) * (1 - targetScale), -bounds.y, bounds.y)

			sv.targetScale.value = targetScale
			sv.scale.value = withSpring(targetScale, SPRING_TOGGLE)
			sv.translateX.value = withSpring(targetTx, SPRING_TOGGLE)
			sv.translateY.value = withSpring(targetTy, SPRING_TOGGLE)

			scheduleOnRN(notifyZoomChange, targetScale)
		}
	}
}

export function buildSingleTapConfig(enabled: boolean, doubleTapGesture: TapGesture, notifySingleTap: () => void): TapGestureConfig {
	return {
		enabled,
		numberOfTaps: 1,
		maxDistance: SINGLE_TAP_MAX_DISTANCE,
		requireToFail: doubleTapGesture,
		onDeactivate: () => {
			"worklet"

			scheduleOnRN(notifySingleTap)
		}
	}
}

// Competing (NOT simultaneous): only one of pinch / pan / taps can be active on a
// touch stream. The 2-finger-gated pinch holds the race until it ends, so the pan
// can never run alongside it and hijack the release — that dual-settle was the
// snap-back. maxPointers 1 on the pan yields a 2nd finger to the pinch.
function useZoomGestures(
	sv: SharedValues,
	notifyZoomChange: (zoom: number) => void,
	hasPinchDismiss: boolean,
	notifyPinchDismiss: () => void,
	notifyPinchActive: (active: boolean) => void,
	singleTapEnabled: boolean,
	notifySingleTap: () => void
) {
	const pinchGesture = usePinchGesture(buildPinchConfig(sv, notifyZoomChange, hasPinchDismiss, notifyPinchDismiss, notifyPinchActive))
	const panGesture = usePanGesture(buildPanConfig(sv))
	const doubleTapGesture = useTapGesture(buildDoubleTapConfig(sv, notifyZoomChange))
	const singleTapGesture = useTapGesture(buildSingleTapConfig(singleTapEnabled, doubleTapGesture, notifySingleTap))

	return useCompetingGestures(pinchGesture, panGesture, doubleTapGesture, singleTapGesture)
}

const ZoomableView = ({
	children,
	onZoomChange,
	onSingleTap,
	style,
	scaleValue,
	onPinchDismiss,
	onPinchActiveChange,
	contentSize
}: ZoomableViewProps) => {
	const scale = useSharedValue<number>(1)
	const targetScale = useSharedValue<number>(1)
	const translateX = useSharedValue<number>(0)
	const translateY = useSharedValue<number>(0)
	const opacity = useSharedValue<number>(1)
	const savedScale = useSharedValue<number>(1)
	const savedTranslateX = useSharedValue<number>(0)
	const savedTranslateY = useSharedValue<number>(0)
	const pinchBaseScale = useSharedValue<number>(1)
	const panTouchStartX = useSharedValue<number>(0)
	const panTouchStartY = useSharedValue<number>(0)
	const translateHeld = useSharedValue<number>(0)
	const pinchActive = useSharedValue<number>(0)
	const pinchAnchored = useSharedValue<number>(0)
	const dismissCommitted = useSharedValue<number>(0)
	const focalX = useSharedValue<number>(0)
	const focalY = useSharedValue<number>(0)
	const containerWidth = useSharedValue<number>(0)
	const containerHeight = useSharedValue<number>(0)
	const contentWidth = useSharedValue<number>(contentSize?.width ?? 0)
	const contentHeight = useSharedValue<number>(contentSize?.height ?? 0)

	const onLayout = (e: LayoutChangeEvent) => {
		applyContainerLayout(containerWidth, containerHeight, e)
	}

	const reportedZoomRef = useRef<number>(MIN_ZOOM)
	const unmountedRef = useRef<boolean>(false)

	const notifyZoomChange = (zoom: number) => {
		// The unmount cancels an active pinch, whose report arrives after releaseZoom.
		if (unmountedRef.current) {
			return
		}

		reportedZoomRef.current = zoom

		onZoomChange?.(zoom)
	}

	const notifySingleTap = () => {
		onSingleTap?.()
	}

	const notifyPinchDismiss = () => {
		onPinchDismiss?.()
	}

	const notifyPinchActive = (active: boolean) => {
		// Too late after the unmount: the owner re-aligns its pager with the layout of this view's last render.
		if (unmountedRef.current) {
			return
		}

		onPinchActiveChange?.(active)
	}

	useEffect(() => {
		applyContentSize(contentWidth, contentHeight, contentSize)
	}, [contentSize, contentWidth, contentHeight])

	// Mirror the internal scale into the optional external shared value through
	// every path (gesture frames, springs, decay) — single source of truth.
	useAnimatedReaction(() => scale.value, buildScaleMirror(scaleValue), [scaleValue])

	const releaseZoom = useEffectEvent(() => {
		releaseSharedScale(scale, dismissCommitted, scaleValue)

		if (reportedZoomRef.current <= MIN_ZOOM) {
			return
		}

		reportedZoomRef.current = MIN_ZOOM

		onZoomChange?.(MIN_ZOOM)
	})

	// The owner locks paging and rotation on a reported zoom and shares scaleValue between
	// pages, so a view unmounted while zoomed takes its zoom back. Below the mirror, whose
	// cleanup has to run first.
	useEffect(() => {
		unmountedRef.current = false

		return () => {
			unmountedRef.current = true

			releaseZoom()
		}
	}, [])

	const sv: SharedValues = {
		scale,
		targetScale,
		translateX,
		translateY,
		opacity,
		savedScale,
		savedTranslateX,
		savedTranslateY,
		pinchBaseScale,
		panTouchStartX,
		panTouchStartY,
		translateHeld,
		pinchActive,
		pinchAnchored,
		dismissCommitted,
		focalX,
		focalY,
		containerWidth,
		containerHeight,
		contentWidth,
		contentHeight
	}

	const composed = useZoomGestures(
		sv,
		notifyZoomChange,
		!!onPinchDismiss,
		notifyPinchDismiss,
		notifyPinchActive,
		!!onSingleTap,
		notifySingleTap
	)

	const animatedStyle = useAnimatedStyle(() => {
		"worklet"

		return {
			opacity: opacity.value,
			transform: [
				{
					translateX: translateX.value
				},
				{
					translateY: translateY.value
				},
				{
					scale: scale.value
				}
			]
		}
	})

	return (
		<GestureDetector gesture={composed}>
			<Animated.View
				style={[containerViewStyle, style]}
				onLayout={onLayout}
			>
				<Animated.View style={[innerViewStyle, animatedStyle]}>{children}</Animated.View>
			</Animated.View>
		</GestureDetector>
	)
}

export default ZoomableView
