import { describe, expect, it } from "vitest"
import { setPlaybackRate } from "@/lib/media/useMediaState"

// The part of the media element load algorithm that touches the rate.
class LoadableMedia {
	playbackRate = 1
	defaultPlaybackRate = 1

	load(): void {
		this.playbackRate = this.defaultPlaybackRate
	}
}

describe("setPlaybackRate", () => {
	it("keeps the rate when the element loads its next source", () => {
		const media = new LoadableMedia()

		setPlaybackRate(media, 1.5)
		expect(media.playbackRate).toBe(1.5)

		media.load()
		expect(media.playbackRate).toBe(1.5)
	})

	it("goes back to normal speed for later sources as well", () => {
		const media = new LoadableMedia()

		setPlaybackRate(media, 1.5)
		setPlaybackRate(media, 1)
		media.load()

		expect(media.playbackRate).toBe(1)
	})
})
