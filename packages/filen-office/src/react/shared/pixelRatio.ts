import { useSyncExternalStore } from "react"

export function pixelRatio(view: Window | undefined = typeof window === "undefined" ? undefined : window): number {
	return view?.devicePixelRatio || 1
}

// Calls `changed` when the device pixel ratio of `view` (the page's window, or a popup's own) may have changed (a
// zoom, another screen). Returns the unsubscribe.
export function followPixelRatio(changed: () => void, view: Window = window): () => void {
	let query: MediaQueryList | null = null
	// A query for the ratio there is now, asked again at each change; a resize (the browser's zoom resizes the view
	// in CSS pixels) is looked at too, where a platform tells only that.
	const ask = (): void => {
		if (typeof view.matchMedia !== "function") return

		query?.removeEventListener("change", follow)
		query = view.matchMedia(`(resolution: ${String(pixelRatio(view))}dppx)`)
		query.addEventListener("change", follow)
	}
	const follow = (): void => {
		ask()
		changed()
	}

	ask()
	view.addEventListener("resize", changed)

	return () => {
		query?.removeEventListener("change", follow)
		view.removeEventListener("resize", changed)
	}
}

// Device pixels per CSS pixel, followed as it changes.
export function usePixelRatio(): number {
	return useSyncExternalStore(followPixelRatio, pixelRatio, pixelRatio)
}
