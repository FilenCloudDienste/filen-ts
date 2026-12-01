import type { CachePageState } from "@filen/sdk-rs"

// The SDK's search cache runs in a worker, which hears none of the page's lifecycle events; the tab holding an
// account's shared cache hands it over to a visible tab by them (Client.setCachePageState). Every report is the
// page's state now, so the last one sent is always current and the worker can hand it to a client made later: the
// visibility at install, each visibilitychange, a pagehide (unloading, or going into the back/forward cache), and a
// pageshow. The SDK reads "pageshow" as visible, so a page shown hidden (a load in a background tab) reports "hidden".
export function installCachePageState(send: (state: CachePageState) => void): void {
	const visibility = (): CachePageState => (document.visibilityState === "hidden" ? "hidden" : "visible")

	document.addEventListener("visibilitychange", () => {
		send(visibility())
	})
	window.addEventListener("pagehide", event => {
		send(event.persisted ? "pagehidePersisted" : "pagehide")
	})
	window.addEventListener("pageshow", () => {
		send(visibility() === "hidden" ? "hidden" : "pageshow")
	})

	send(visibility())
}
