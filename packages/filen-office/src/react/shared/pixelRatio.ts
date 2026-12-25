import { useSyncExternalStore } from "react"

export function pixelRatio(): number {
	return typeof window === "undefined" ? 1 : window.devicePixelRatio || 1
}

// Calls `changed` when the device pixel ratio may have changed (a zoom, another screen). Returns the unsubscribe.
export function followPixelRatio(changed: () => void): () => void {
	let query: MediaQueryList | null = null
	// A query for the ratio there is now, asked again at each change; a resize (the browser's zoom resizes the view
	// in CSS pixels) is looked at too, where a platform tells only that.
	const ask = (): void => {
		if (typeof matchMedia !== "function") return

		query?.removeEventListener("change", follow)
		query = matchMedia(`(resolution: ${String(pixelRatio())}dppx)`)
		query.addEventListener("change", follow)
	}
	const follow = (): void => {
		ask()
		changed()
	}

	ask()
	window.addEventListener("resize", changed)

	return () => {
		query?.removeEventListener("change", follow)
		window.removeEventListener("resize", changed)
	}
}

// Device pixels per CSS pixel, followed as it changes.
export function usePixelRatio(): number {
	return useSyncExternalStore(followPixelRatio, pixelRatio, pixelRatio)
}
