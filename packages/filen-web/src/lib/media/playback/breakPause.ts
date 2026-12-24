// Whether the element stopped at the end of what it had buffered of a broken stream. Firefox plays on to there after the
// `error` event, then jumps to the duration and fires `pause` and `ended` itself: neither the user's pause nor the
// file's end, and not where playback was.
export function endedBroken(video: HTMLVideoElement): boolean {
	return video.error !== null && video.ended
}

// Tells the pause a browser makes on its own as a stream breaks from the user's. Chromium pauses a playing element then:
// it is already paused when its `error` event fires, and its `pause` event follows. Firefox and Safari play on what they
// have buffered, so a pause after an error is the user's there, but for the one at that buffer's end (endedBroken).
// Returns whether the `pause` event being handled is the browser's own; asked once per event.
export function watchBreakPause(video: HTMLVideoElement, listen: (type: string, listener: () => void) => void): () => boolean {
	let expected = false

	listen("error", () => {
		expected = video.paused
	})
	listen("play", () => {
		expected = false
	})

	return () => {
		const own = expected || endedBroken(video)

		expected = false

		return own
	}
}
