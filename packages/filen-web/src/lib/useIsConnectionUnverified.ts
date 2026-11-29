import { useSyncExternalStore } from "react"
import { connectionTrust } from "@/lib/connectionTrust"

// Reactive view of the page's connection trust: true while Filen's certificate failed verification
// (an intercepting proxy or captive portal) and no verified round trip has cleared it since.
export function useIsConnectionUnverified(): boolean {
	return useSyncExternalStore(
		listener => connectionTrust.subscribe(listener),
		() => connectionTrust.isUnverified(),
		() => false
	)
}
