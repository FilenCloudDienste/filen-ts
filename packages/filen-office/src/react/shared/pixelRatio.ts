import { useEffect, useState } from "react"

export function pixelRatio(): number {
	return typeof window === "undefined" ? 1 : window.devicePixelRatio || 1
}

// Device pixels per CSS pixel, followed as it changes (a zoom, another screen).
export function usePixelRatio(): number {
	const [ratio, setRatio] = useState(pixelRatio)

	useEffect(() => {
		let query: MediaQueryList | null = null
		// A query for the ratio there is now, asked again at each change; a resize (the browser's zoom resizes the view
		// in CSS pixels) is looked at too, where a platform tells only that.
		const follow = (): void => {
			const current = pixelRatio()

			if (typeof matchMedia === "function") {
				query?.removeEventListener("change", follow)
				query = matchMedia(`(resolution: ${String(current)}dppx)`)
				query.addEventListener("change", follow)
			}

			setRatio(current)
		}
		const resized = (): void => {
			setRatio(pixelRatio())
		}

		follow()
		window.addEventListener("resize", resized)

		return () => {
			query?.removeEventListener("change", follow)
			window.removeEventListener("resize", resized)
		}
	}, [])

	return ratio
}
