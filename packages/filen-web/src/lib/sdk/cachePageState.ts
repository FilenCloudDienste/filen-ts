import type { CachePageState } from "@filen/sdk-rs"

// The SDK's search cache runs in a worker, which hears none of the page's lifecycle events; the tab holding an
// account's shared cache hands it over to a visible tab by them (Client.setCachePageState). Forwards each
// visibilitychange, pagehide and pageshow, and a page that starts hidden (opened in a background tab) at once:
// a page that never reports counts as visible.
export function installCachePageState(send: (state: CachePageState) => void): void {
	const visibility = (): CachePageState => (document.visibilityState === "hidden" ? "hidden" : "visible")

	document.addEventListener("visibilitychange", () => {
		send(visibility())
	})
	window.addEventListener("pagehide", event => {
		send(event.persisted ? "pagehidePersisted" : "pagehide")
	})
	window.addEventListener("pageshow", () => {
		send("pageshow")
	})

	if (visibility() === "hidden") {
		send("hidden")
	}
}
