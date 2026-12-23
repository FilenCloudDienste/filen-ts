import { createContext, useContext, useRef, type RefObject } from "react"

// A press held at least this long (ms) is treated as a long-press that engaged (or was meant to
// engage) the native context menu — its tap handler is dropped so a long-press does not also fire
// a row's navigate/open onPress. ~500ms ≈ the iOS long-press threshold. Android's is a user setting
// (400ms by default), so the menu's own open event also drops the press. This limit still applies on
// both platforms: with a longer Android delay, a press held past it is dropped even if no menu opened.
// Known gap: Android delivers the open event with the next frame but the release at once, so a press
// under this limit that is released just as the menu opens can still fire.
export const LONG_PRESS_GUARD_MS = 500

// Provided by <Menu type="context"> (src/components/ui/menu.tsx) around its children: a ref the menu sets
// to true when it opens and the next press resets. The shared pressables read it and apply the long-press
// guard ONLY while inside a long-press context menu — elsewhere (null) they pass their handlers through
// untouched.
export const InsideContextMenuContext = createContext<RefObject<boolean> | null>(null)

type PressHandler<T> = (options: T) => void

type PressHandlers<T> = {
	onPress: PressHandler<T> | undefined
	onPressIn: PressHandler<T> | undefined
	onPressOut: PressHandler<T> | undefined
}

function nowMs(): number {
	return performance.now()
}

// Pure: should a press whose down-event was at `pressStartMs` and whose up-event is at `releaseMs`
// fire its onPress? No if it was held at least `thresholdMs` — that long a hold engaged (or was meant
// to engage) the native long-press context menu, so the row's navigate/open onPress must be dropped.
export function shouldFireGuardedPress(pressStartMs: number, releaseMs: number, thresholdMs: number = LONG_PRESS_GUARD_MS): boolean {
	return releaseMs - pressStartMs < thresholdMs
}

// Hook for the shared pressables: while inside a long-press context <Menu> it drops onPress for a press
// during which the menu opened or that was held for LONG_PRESS_GUARD_MS; outside one it is a transparent
// passthrough. The refs are only ever touched inside the returned handlers (never during render).
export function useLongPressGuard<T>({ onPress, onPressIn, onPressOut }: PressHandlers<T>): PressHandlers<T> {
	const menuOpenedRef = useContext(InsideContextMenuContext)
	const pressStartMsRef = useRef<number | null>(null)

	if (!menuOpenedRef) {
		return {
			onPress,
			onPressIn,
			onPressOut
		}
	}

	return {
		onPressIn: options => {
			// pressto reports a press-in when the touch begins and again when the gesture activates, which
			// on Android can be after the menu opened. Only the first one starts the press.
			if (pressStartMsRef.current === null) {
				pressStartMsRef.current = nowMs()
				menuOpenedRef.current = false
			}

			onPressIn?.(options)
		},
		// Runs after onPress, and also when a press is cancelled (e.g. by scrolling).
		onPressOut: options => {
			pressStartMsRef.current = null

			onPressOut?.(options)
		},
		onPress: onPress
			? options => {
					const pressStartMs = pressStartMsRef.current

					// Only a real held press (one that recorded a press-in) is guarded. A press with no
					// preceding onPressIn — e.g. an assistive/programmatic activation — always fires, so the
					// guard can never swallow an accessibility tap.
					if (pressStartMs !== null && (menuOpenedRef.current || !shouldFireGuardedPress(pressStartMs, nowMs()))) {
						return
					}

					onPress(options)
				}
			: undefined
	}
}
