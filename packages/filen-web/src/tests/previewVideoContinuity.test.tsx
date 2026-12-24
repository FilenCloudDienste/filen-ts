// @vitest-environment jsdom

import { beforeEach, describe, expect, it, vi } from "vitest"
import { render } from "@testing-library/react"
import { createElement, useEffect } from "react"
import "@/lib/i18n"

// The preview player without its source pipeline: the test sets the element's state.
vi.mock("@/features/preview/hooks/usePreviewVideo", () => ({ usePreviewVideo: () => ({ controller: null, snapshot: null }) }))
vi.mock("@/features/preview/hooks/usePreviewSubtitles", () => ({
	usePreviewSubtitles: () => ({ options: [], selected: "off", select: () => undefined, cues: null, failed: false })
}))
vi.mock(import("@/lib/storage/adapter"), async importOriginal => ({ ...(await importOriginal()), kvSetJson: () => Promise.resolve() }))

import { VideoPlayer } from "@/features/preview/components/videoPlayer"
import { bindVideoResume, clearVideoPlaybackStates, videoStartTime } from "@/features/preview/lib/videoContinuity"
import { linkedFileItem } from "@/tests/fixtures/sdk"

const HOUR = 3_600

// As the preview overlay: it drops the session's positions when it closes, and shows one player at a time.
function Overlay({ positionKey }: { positionKey: string }) {
	useEffect(() => {
		return () => {
			clearVideoPlaybackStates()
		}
	}, [])

	return createElement(VideoPlayer, {
		key: positionKey,
		item: linkedFileItem("clip.mp4"),
		alt: "clip",
		downloadable: true,
		positionKey
	})
}

function playTo(seconds: number, duration: number): void {
	const video = document.querySelector("video")

	expect(video).not.toBeNull()
	Object.defineProperties(video, {
		readyState: { configurable: true, get: () => 4 },
		currentTime: { configurable: true, get: () => seconds },
		duration: { configurable: true, get: () => duration }
	})
}

beforeEach(() => {
	clearVideoPlaybackStates()
})

describe("where a video starts once its preview was closed", () => {
	it.each([
		["a short clip", 110, 120],
		["a long video near its end", HOUR * 0.97, HOUR]
	])("starts %s from the top", (_name, seconds, duration) => {
		bindVideoResume("v", { stableUuid: "s", uuid: "v", size: 1_000 })

		const view = render(createElement(Overlay, { positionKey: "v" }))

		playTo(seconds, duration)
		view.unmount()

		expect(videoStartTime("v")).toEqual({ seconds: 0, resumed: false })
	})

	it("starts where a broken stream stopped, not at the end Firefox jumps to", () => {
		bindVideoResume("broken", { stableUuid: "b", uuid: "broken", size: 1_000 })

		const view = render(createElement(Overlay, { positionKey: "broken" }))
		const video = document.querySelector("video")

		playTo(900, HOUR)
		Object.defineProperty(video, "error", { configurable: true, get: () => ({ code: 2 }) })
		video?.dispatchEvent(new Event("error"))
		// What was buffered ran out.
		playTo(HOUR, HOUR)
		Object.defineProperty(video, "ended", { configurable: true, get: () => true })
		video?.dispatchEvent(new Event("pause"))
		view.unmount()

		expect(videoStartTime("broken")).toEqual({ seconds: 900, resumed: true })
	})

	it("resumes a long video of the user's own, and says so", () => {
		bindVideoResume("long", { stableUuid: "long", uuid: "long", size: 1_000 })

		const view = render(createElement(Overlay, { positionKey: "long" }))

		playTo(754, HOUR)
		view.unmount()

		expect(videoStartTime("long")).toEqual({ seconds: 754, resumed: true })
	})

	it("goes on where a video was left while the overlay stays open", () => {
		const view = render(createElement(Overlay, { positionKey: "first" }))

		playTo(110, 120)
		view.rerender(createElement(Overlay, { positionKey: "second" }))

		expect(videoStartTime("first")).toEqual({ seconds: 110, resumed: false })
	})
})
