import { useEffect, useRef, useState } from "react"
import { AppState, type NativeEventSubscription } from "react-native"

/** Remounts in a row before giving up: a document that kills the renderer does so every time. */
export const MAX_RENDERER_REMOUNTS = 3

/** A renderer that lived this long was reclaimed by the OS, not killed by the document. */
export const RENDERER_STABLE_MS = 60000

/**
 * Remounts an editor whose WebView renderer died. `generation` belongs in the `key` of the editor, or of
 * what opens its file. `remount` returns false once the renderer keeps dying; it waits until the app is
 * active, as a WebView made in the background would only be killed again. `retry` starts over, on the
 * user's request.
 */
export default function useRendererRemount(): { generation: number; remount: () => boolean; retry: () => void } {
	const [generation, setGeneration] = useState<number>(0)
	const attemptsRef = useRef<number>(0)
	const mountedAtRef = useRef<number>(0)
	const subscriptionRef = useRef<NativeEventSubscription | null>(null)

	useEffect(() => {
		mountedAtRef.current = Date.now()
	}, [generation])

	useEffect(() => {
		return () => {
			subscriptionRef.current?.remove()
			subscriptionRef.current = null
		}
	}, [])

	const remount = () => {
		if (Date.now() - mountedAtRef.current > RENDERER_STABLE_MS) {
			attemptsRef.current = 0
		}

		if (attemptsRef.current >= MAX_RENDERER_REMOUNTS) {
			return false
		}

		attemptsRef.current++

		if (AppState.currentState === "active") {
			setGeneration(current => current + 1)

			return true
		}

		subscriptionRef.current?.remove()
		subscriptionRef.current = AppState.addEventListener("change", state => {
			if (state !== "active") {
				return
			}

			subscriptionRef.current?.remove()
			subscriptionRef.current = null

			setGeneration(current => current + 1)
		})

		return true
	}

	const retry = () => {
		attemptsRef.current = 0

		setGeneration(current => current + 1)
	}

	return {
		generation,
		remount,
		retry
	}
}
