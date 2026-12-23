// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, render, renderHook } from "@testing-library/react"
import "@/lib/i18n"

// The shell's bridge is read once, as lib/desktop.ts loads.
const setAudioPlaying = vi.hoisted(() => {
	const setAudioPlaying = vi.fn<(playing: boolean) => void>()

	Object.defineProperty(window, "desktop", {
		configurable: true,
		value: { platform: "linux", app: { setAudioPlaying }, onWindowState: () => () => undefined }
	})

	return setAudioPlaying
})

vi.mock("@/features/shell/hooks/useIsNarrowViewport", () => ({ useIsNarrowViewport: () => false }))
vi.mock("@/lib/useWindowLayer", () => ({ useWindowLayer: vi.fn() }))
// The preview player without its source pipeline: the test drives the element.
vi.mock("@/features/preview/hooks/usePreviewVideo", () => ({ usePreviewVideo: () => ({ controller: null, snapshot: null }) }))
vi.mock("@/features/preview/hooks/usePreviewSubtitles", () => ({
	usePreviewSubtitles: () => ({ options: [], selected: "off", select: () => undefined, cues: null, failed: false })
}))

import { VideoStage } from "@/components/media/video/videoStage"
import { PreviewAudioElement } from "@/features/preview/components/mediaViewer"
import { VideoPlayer } from "@/features/preview/components/videoPlayer"
import { useHoldPageWhilePlaying } from "@/lib/media/useHoldPageWhilePlaying"
import { linkedFileItem } from "@/tests/fixtures/sdk"

function set(element: HTMLMediaElement, state: { paused?: boolean; ended?: boolean; error?: object | null }, event: string): void {
	for (const [name, value] of Object.entries(state)) {
		Object.defineProperty(element, name, { configurable: true, get: () => value as unknown })
	}

	act(() => {
		element.dispatchEvent(new Event(event))
	})
}

function setPictureInPicture(element: HTMLVideoElement | null): void {
	Object.defineProperty(document, "pictureInPictureElement", { configurable: true, value: element })
}

function reports(): boolean[] {
	return setAudioPlaying.mock.calls.map(call => call[0])
}

function hold(element: HTMLMediaElement) {
	const initialProps: { media: HTMLMediaElement | null } = { media: element }

	return renderHook(
		({ media }: typeof initialProps) => {
			useHoldPageWhilePlaying(media)
		},
		{ initialProps }
	)
}

beforeEach(() => {
	// jsdom has no `error` on a media element, which a browser's holds as null.
	Object.defineProperty(HTMLMediaElement.prototype, "error", { configurable: true, get: () => null })
	setAudioPlaying.mockClear()
})

afterEach(() => {
	cleanup()
	Reflect.deleteProperty(HTMLMediaElement.prototype, "error")
	Reflect.deleteProperty(document, "pictureInPictureElement")
})

describe("useHoldPageWhilePlaying", () => {
	it("reports a playing element until it pauses, once each", () => {
		const element = document.createElement("video")

		hold(element)
		expect(reports()).toEqual([])

		set(element, { paused: false }, "play")
		set(element, {}, "playing")
		expect(reports()).toEqual([true])
		set(element, { paused: true }, "pause")
		expect(reports()).toEqual([true, false])
	})

	it.each([
		["ended", { ended: true }],
		["error", { error: { code: 4 } }],
		// A new source resets the element without a pause event.
		["emptied", { paused: true }]
	])("lets go on %s", (event, state) => {
		const element = document.createElement("video")

		hold(element)
		set(element, { paused: false }, "play")
		set(element, state, event)
		expect(reports()).toEqual([true, false])
	})

	it("holds a paused video while it floats in picture-in-picture", () => {
		const element = document.createElement("video")

		hold(element)
		set(element, { paused: false }, "play")
		setPictureInPicture(element)
		set(element, {}, "enterpictureinpicture")
		set(element, { paused: true }, "pause")
		expect(reports()).toEqual([true])

		setPictureInPicture(null)
		set(element, {}, "leavepictureinpicture")
		expect(reports()).toEqual([true, false])
	})

	it("lets go when the element changes or its player unmounts, and picks up one already playing", () => {
		const first = document.createElement("video")
		const second = document.createElement("video")
		const view = hold(first)

		set(first, { paused: false }, "play")
		view.rerender({ media: null })
		expect(reports()).toEqual([true, false])

		set(second, { paused: false }, "play")
		view.rerender({ media: second })
		expect(reports()).toEqual([true, false, true])
		view.unmount()
		expect(reports()).toEqual([true, false, true, false])
	})

	it("reports one playback for two players at once", () => {
		const first = document.createElement("video")
		const second = document.createElement("audio")

		hold(first)
		hold(second)
		set(first, { paused: false }, "play")
		set(second, { paused: false }, "play")
		set(first, { paused: true }, "pause")
		expect(reports()).toEqual([true])
		set(second, { paused: true }, "pause")
		expect(reports()).toEqual([true, false])
	})

	it.each([
		[
			"the video stage",
			() => (
				<VideoStage
					title="Movie"
					backLabel="Back"
					onBack={() => undefined}
					videoLabel="Movie"
					onVideo={() => undefined}
					chapters={[]}
					cues={null}
					cueOffset={0}
					loading={false}
					hasNext={false}
					hasPrevious={false}
					trailing={() => null}
					holdControls={false}
					onAction={() => false}
				/>
			)
		],
		[
			"the preview's video",
			() => (
				<VideoPlayer
					item={linkedFileItem("clip.mp4")}
					alt="clip"
					downloadable
					positionKey="k"
				/>
			)
		],
		["the preview's audio", () => <PreviewAudioElement alt="song" />]
	])("covers %s, and lets go as it closes", (_name, element) => {
		const view = render(element())
		const media = document.querySelector<HTMLMediaElement>("video, audio")

		if (media === null) {
			throw new Error("no player")
		}

		set(media, { paused: false }, "play")
		expect(reports()).toEqual([true])
		view.unmount()
		expect(reports()).toEqual([true, false])
	})
})
