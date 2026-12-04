import { useEffect, type RefObject } from "react"

// While an opaque full-window overlay covers the app, index.css pauses the app's endless loops behind it.
let holds = 0

export function holdCoveredBackground(): () => void {
	holds += 1
	document.documentElement.dataset["backgroundCovered"] = ""

	let released = false

	return () => {
		if (released) {
			return
		}

		released = true
		holds -= 1

		if (holds === 0) {
			delete document.documentElement.dataset["backgroundCovered"]
		}
	}
}

// Holds the background covered once `overlay` has finished appearing, until the component unmounts. The overlay is
// looked for each frame: a portal mounts it after its owner's effects run.
export function useCoverBackgroundOnceShown(overlay: RefObject<HTMLElement | null>): void {
	useEffect(() => {
		let release: (() => void) | null = null
		let gone = false
		let frame = requestAnimationFrame(function whenMounted() {
			const element = overlay.current

			if (element === null) {
				frame = requestAnimationFrame(whenMounted)

				return
			}

			// Without Web Animations (a test DOM), nothing animates in: it holds at once.
			const animations = typeof element.getAnimations === "function" ? element.getAnimations() : []

			void Promise.allSettled(animations.map(animation => animation.finished)).then(() => {
				if (!gone) {
					release = holdCoveredBackground()
				}
			})
		})

		return () => {
			gone = true
			cancelAnimationFrame(frame)
			release?.()
		}
	}, [overlay])
}

import.meta.hot?.dispose(() => {
	holds = 0
	delete document.documentElement.dataset["backgroundCovered"]
})
