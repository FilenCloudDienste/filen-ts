import { useEffect, useRef, type RefObject } from "react"

// What is on screen as of the last commit, for an async outcome that lands later: null once unmounted.
export function useShownRef(shown: string | null): RefObject<string | null> {
	const ref = useRef<string | null>(null)

	useEffect(() => {
		ref.current = shown

		return () => {
			ref.current = null
		}
	}, [shown])

	return ref
}
