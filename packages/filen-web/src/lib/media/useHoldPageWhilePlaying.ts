import { useEffect } from "react"
import { desktopBridge, holdPageForPlayback } from "@/lib/desktop"

// Keeps a hidden desktop window's page alive while `media` plays or floats in picture-in-picture (holdPageForPlayback),
// until it unmounts. For the players a user starts, never for an element that only decodes (a thumbnail, an editor).
export function useHoldPageWhilePlaying(media: HTMLMediaElement | null): void {
	useEffect(() => {
		if (media === null || desktopBridge() === undefined) {
			return
		}

		const element = media
		let release: (() => void) | null = null

		function update(): void {
			const active = (!element.paused && !element.ended && element.error === null) || document.pictureInPictureElement === element

			if (active && release === null) {
				release = holdPageForPlayback()
			} else if (!active && release !== null) {
				release()
				release = null
			}
		}

		// "playing" as well: at a "play" after the end, `ended` may still hold until the seek back lands.
		const events = ["play", "playing", "pause", "ended", "emptied", "error", "enterpictureinpicture", "leavepictureinpicture"]

		update()

		for (const event of events) {
			element.addEventListener(event, update)
		}

		return () => {
			for (const event of events) {
				element.removeEventListener(event, update)
			}

			release?.()
		}
	}, [media])
}
