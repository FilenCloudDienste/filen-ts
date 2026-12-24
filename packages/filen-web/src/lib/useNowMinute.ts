import { useSyncExternalStore } from "react"
import { createMinuteTick } from "@filen/shared"

export { minuteStamp } from "@filen/shared"

const tick = createMinuteTick()

// The current time as REACTIVE STATE, quantized to the minute. A bare `Date.now()` in a render body is
// an impure read the React Compiler is free to hoist into a memo block, where it then freezes for as
// long as that block's other inputs hold — silently stale time-derived output (and, unquantized, a
// value that changes every render, which defeats memoization outright). Reading it through an external
// store keeps the render pure and re-renders subscribers exactly once per minute.
export function useNowMinute(): number {
	return useSyncExternalStore(tick.subscribe, tick.getSnapshot, tick.getSnapshot)
}
