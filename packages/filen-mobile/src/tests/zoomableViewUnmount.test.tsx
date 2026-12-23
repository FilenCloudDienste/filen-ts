// @vitest-environment happy-dom
import { vi, describe, it, expect, beforeEach, afterEach } from "vitest"
import { cleanup, render } from "@testing-library/react"
import { StrictMode, type ReactNode } from "react"
import type { SharedValue } from "react-native-reanimated"

type TapConfig = { numberOfTaps?: number; onDeactivate?: (e: { x: number; y: number }) => void }
type PinchEvent = { scale: number; focalX: number; focalY: number; numberOfPointers: number; velocity: number; canceled: boolean }
type PinchConfig = Record<"onActivate" | "onUpdate" | "onDeactivate" | "onFinalize", (e: PinchEvent) => void>

const h = vi.hoisted(() => ({
	taps: [] as TapConfig[],
	pinches: [] as PinchConfig[],
	mirrors: [] as (() => void)[],
	// Where a started spring stands when the test looks at it; settled at once by default.
	springAt: null as number | null
}))

vi.mock("react-native", () => ({}))
vi.mock("react-native-gesture-handler", () => ({
	GestureDetector: ({ children }: { children: ReactNode }) => children,
	GestureStateManager: {},
	usePinchGesture: (config: PinchConfig) => {
		h.pinches.push(config)

		return config
	},
	usePanGesture: (config: unknown) => config,
	useTapGesture: (config: TapConfig) => {
		h.taps.push(config)

		return config
	},
	useCompetingGestures: () => null
}))
vi.mock("react-native-reanimated", async () => {
	const { useState } = await import("react")

	return {
		default: { View: ({ children }: { children: ReactNode }) => <div>{children}</div> },
		useSharedValue: (value: unknown) => useState(() => ({ value }))[0],
		useAnimatedStyle: () => ({}),
		useAnimatedReaction: (prepare: () => number, react: (current: number) => void) => {
			h.mirrors.push(() => react(prepare()))
		},
		withSpring: (value: number) => h.springAt ?? value,
		withTiming: (value: unknown) => value,
		withDecay: () => 0,
		cancelAnimation: () => undefined
	}
})
vi.mock("react-native-worklets", () => ({
	scheduleOnRN: (fn: (...args: unknown[]) => void, ...args: unknown[]) => {
		fn(...args)
	}
}))

import ZoomableView from "@/components/ui/zoomableView"

function view(onZoomChange: (zoom: number) => void, scaleValue: SharedValue<number>) {
	return (
		<ZoomableView
			onZoomChange={onZoomChange}
			scaleValue={scaleValue}
		>
			{null}
		</ZoomableView>
	)
}

function dismissableView(onZoomChange: (zoom: number) => void, scaleValue: SharedValue<number>) {
	return (
		<ZoomableView
			onZoomChange={onZoomChange}
			scaleValue={scaleValue}
			onPinchDismiss={() => undefined}
		>
			{null}
		</ZoomableView>
	)
}

function shared(value: number): SharedValue<number> {
	return { value } as SharedValue<number>
}

function doubleTapNewest(): void {
	h.taps.findLast(config => config.numberOfTaps === 2)?.onDeactivate?.({ x: 0, y: 0 })
	h.mirrors.at(-1)?.()
}

function pinchEvent(scale: number, canceled = false): PinchEvent {
	return { scale, focalX: 0, focalY: 0, numberOfPointers: 2, velocity: 0, canceled }
}

// Leaves the pinch active; the first update only anchors it.
function pinchNewest(scale: number): PinchConfig | undefined {
	const pinch = h.pinches.at(-1)

	pinch?.onActivate(pinchEvent(1))
	pinch?.onUpdate(pinchEvent(1))
	pinch?.onUpdate(pinchEvent(scale))
	h.mirrors.at(-1)?.()

	return pinch
}

beforeEach(() => {
	h.taps = []
	h.pinches = []
	h.mirrors = []
	h.springAt = null
})

afterEach(() => {
	cleanup()
})

describe("ZoomableView unmount", () => {
	it("takes its zoom back when it unmounts zoomed", () => {
		const onZoomChange = vi.fn()
		const scaleValue = shared(2)
		const { unmount } = render(view(onZoomChange, scaleValue))

		doubleTapNewest()

		expect(onZoomChange.mock.calls).toEqual([[2]])

		unmount()

		expect(onZoomChange.mock.calls).toEqual([[2], [1]])
		expect(scaleValue.value).toBe(1)
	})

	it("reports only on the unmount, through the callback of the last render", () => {
		const first = vi.fn()
		const last = vi.fn()
		const scaleValue = shared(2)
		const { rerender, unmount } = render(view(first, scaleValue))

		doubleTapNewest()
		rerender(view(last, scaleValue))

		expect(first.mock.calls).toEqual([[2]])
		expect(last).not.toHaveBeenCalled()

		unmount()

		expect(first.mock.calls).toEqual([[2]])
		expect(last.mock.calls).toEqual([[1]])
	})

	it("leaves the shared scale to the zoomed neighbour when it is at rest", () => {
		const onZoomChange = vi.fn()
		const scaleValue = shared(2)
		const { unmount } = render(view(onZoomChange, scaleValue))

		unmount()

		expect(onZoomChange).not.toHaveBeenCalled()
		expect(scaleValue.value).toBe(2)
	})

	it("keeps the scale of a pinch dismiss, so the backdrop does not fade back in", () => {
		const scaleValue = shared(1)
		const { unmount } = render(dismissableView(vi.fn(), scaleValue))

		pinchNewest(0.3)?.onDeactivate(pinchEvent(0.3))
		h.mirrors.at(-1)?.()

		const dismissedScale = scaleValue.value

		expect(dismissedScale).toBeLessThan(0.5)

		unmount()

		expect(scaleValue.value).toBe(dismissedScale)
	})

	it.each([1.6, 0.8])("resets the shared scale of a pinch to %d that is still active", pinchedTo => {
		const onZoomChange = vi.fn()
		const scaleValue = shared(1)
		const { unmount } = render(dismissableView(onZoomChange, scaleValue))

		pinchNewest(pinchedTo)

		expect(scaleValue.value).not.toBe(1)

		unmount()

		expect(onZoomChange).not.toHaveBeenCalled()
		expect(scaleValue.value).toBe(1)
	})

	it("resets the shared scale while a reported zoom-out still runs", () => {
		const onZoomChange = vi.fn()
		const scaleValue = shared(1)
		const { unmount } = render(view(onZoomChange, scaleValue))

		doubleTapNewest()

		h.springAt = 1.6

		doubleTapNewest()

		expect(scaleValue.value).toBe(1.6)

		unmount()

		expect(onZoomChange.mock.calls).toEqual([[2], [1]])
		expect(scaleValue.value).toBe(1)
	})

	it("drops the reports of a pinch that is canceled by the unmount", () => {
		const onZoomChange = vi.fn()
		const onPinchActiveChange = vi.fn()
		const { unmount } = render(
			<ZoomableView
				onZoomChange={onZoomChange}
				onPinchActiveChange={onPinchActiveChange}
				scaleValue={shared(1)}
			>
				{null}
			</ZoomableView>
		)
		const pinch = pinchNewest(1.6)

		expect(onPinchActiveChange.mock.calls).toEqual([[true]])

		unmount()
		pinch?.onDeactivate(pinchEvent(1.6, true))
		pinch?.onFinalize(pinchEvent(1.6, true))

		expect(onZoomChange).not.toHaveBeenCalled()
		expect(onPinchActiveChange.mock.calls).toEqual([[true]])
	})

	it("reports the end of a pinch while it is mounted", () => {
		const onPinchActiveChange = vi.fn()

		render(<ZoomableView onPinchActiveChange={onPinchActiveChange}>{null}</ZoomableView>)

		const pinch = pinchNewest(1.6)

		pinch?.onDeactivate(pinchEvent(1.6))
		pinch?.onFinalize(pinchEvent(1.6))

		expect(onPinchActiveChange.mock.calls).toEqual([[true], [false]])
	})

	it("still reports after the effects of a mounted view ran twice", () => {
		const onZoomChange = vi.fn()

		render(<StrictMode>{view(onZoomChange, shared(1))}</StrictMode>)
		doubleTapNewest()

		expect(onZoomChange.mock.calls).toEqual([[2]])
	})
})
