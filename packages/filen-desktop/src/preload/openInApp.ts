import type { DesktopOpenEvent } from "@filen/shared/desktop"
import { createListenerSet } from "./listenerSet.ts"

// The page's open-in-app listeners: main answers each subscribe with the whole Needs attention list, so every
// `attention` event is a fresh start; a listener that joins later asks again and sees nothing before its list.
export function createOpenInAppListeners(subscribe: (on: boolean) => void): ReturnType<typeof createListenerSet<DesktopOpenEvent>> {
	return createListenerSet<DesktopOpenEvent>(subscribe, {
		request: () => {
			subscribe(true)
		},
		is: event => event.t === "attention"
	})
}
