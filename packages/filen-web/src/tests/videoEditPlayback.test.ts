import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { EditorPlayback } from "@/features/preview/videoEdit/components/editorPlayback"
import {
	announcedPercent,
	dropNotices,
	etaMinutes,
	saveBlock,
	savesSilently,
	targetNote,
	unavailableFeatures
} from "@/features/preview/videoEdit/lib/availability"
import type { ExportPlan } from "@/features/preview/videoEdit/types"
import { FAKE_PLAN } from "@/tests/support/fakeVideoEditClient"

// The editor's playback over a stand-in element: it jumps over removed sections and loops a selection on the frame it
// reaches them, plays at the recipe's speed with the pitch kept, doubles on L, previews the gain as the element's
// volume, and tells its listeners every frame. Then the Save popover's pure readings of a plan.

class FakeVideo extends EventTarget {
	paused = true
	seeking = false
	ended = false
	currentTime = 0
	duration = 100
	playbackRate = 1
	preservesPitch = false
	muted = false
	volume = 1

	play(): Promise<void> {
		this.paused = false
		this.ended = false
		this.dispatchEvent(new Event("play"))

		return Promise.resolve()
	}

	pause(): void {
		this.paused = true
		this.dispatchEvent(new Event("pause"))
	}
}

// Chromium keeps currentTime in whole microseconds. Returns the times assigned to the element.
function truncateTimes(video: FakeVideo): number[] {
	const assigned: number[] = []
	let time = video.currentTime

	Object.defineProperty(video, "currentTime", {
		get: () => time,
		set: (value: number) => {
			assigned.push(value)
			time = Math.trunc(value * 1e6) / 1e6
		}
	})

	return assigned
}

// The element runs out while playing: it pauses itself, then ends.
function runOut(video: FakeVideo): void {
	video.currentTime = video.duration
	video.paused = true
	video.ended = true
	video.dispatchEvent(new Event("pause"))
	video.dispatchEvent(new Event("ended"))
}

let frames: FrameRequestCallback[] = []

function runFrame(): void {
	const pending = frames

	frames = []

	for (const callback of pending) {
		callback(0)
	}
}

beforeEach(() => {
	frames = []
	vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
		frames.push(callback)

		return frames.length
	})
	vi.stubGlobal("cancelAnimationFrame", () => {
		frames = []
	})
})

afterEach(() => {
	vi.unstubAllGlobals()
})

function setUp(): { playback: EditorPlayback; video: FakeVideo; ticks: number[] } {
	const playback = new EditorPlayback()
	const video = new FakeVideo()
	const ticks: number[] = []

	playback.attach(video as unknown as HTMLVideoElement)
	playback.subscribe(time => {
		ticks.push(time)
	})
	playback.setKeep([
		{ start: 0, end: 10 },
		{ start: 20, end: 30 }
	])

	return { playback, video, ticks }
}

describe("EditorPlayback", () => {
	it("starts a press of play at the next kept moment and jumps removed sections", () => {
		const { playback, video, ticks } = setUp()

		video.currentTime = 12
		playback.play()

		expect(video.currentTime).toBe(20)

		video.currentTime = 30.01
		runFrame()

		// Past the last kept part: back to the first.
		expect(video.currentTime).toBe(0)
		expect(ticks.at(-1)).toBe(0)

		video.currentTime = 10.5
		runFrame()
		expect(video.currentTime).toBe(20)
	})

	it("loops a selection", () => {
		const { playback, video } = setUp()

		playback.setLoop({ start: 2, end: 4 })
		video.currentTime = 3
		playback.play()
		video.currentTime = 4.2
		runFrame()

		expect(video.currentTime).toBe(2)
	})

	it("stops ticking once paused", () => {
		const { playback, video } = setUp()

		playback.play()
		playback.pause()
		runFrame()

		expect(video.paused).toBe(true)
		expect(frames).toEqual([])
	})

	it("plays at the recipe's speed with the pitch kept, doubling on L up to four times", () => {
		const { playback, video } = setUp()

		playback.setSpeed(1.5)
		expect(video.playbackRate).toBe(1.5)
		expect(video.preservesPitch).toBe(true)

		playback.shuttleForward()
		expect(video.paused).toBe(false)
		expect(video.playbackRate).toBe(1.5)

		playback.shuttleForward()
		playback.shuttleForward()
		playback.shuttleForward()
		expect(video.playbackRate).toBe(6)

		playback.pause()
		expect(video.playbackRate).toBe(1.5)
	})

	it("keeps a paused playhead to itself, moving the element once the steps rest or on play", () => {
		vi.useFakeTimers()

		try {
			const { playback, video, ticks } = setUp()
			const settled: number[] = []

			playback.onSettle(time => {
				settled.push(time)
			})

			playback.seek(1)
			playback.seek(1.04)
			playback.seek(1.08)

			expect(playback.time).toBe(1.08)
			expect(ticks.at(-1)).toBe(1.08)
			expect(settled).toEqual([1, 1.04, 1.08])
			// The element has not decoded any of them.
			expect(video.currentTime).toBe(0)

			vi.advanceTimersByTime(1000)
			expect(video.currentTime).toBe(1.08)

			// A drag seeks without settling; settle() tells where it ended.
			playback.seek(5, false)
			expect(settled.at(-1)).toBe(1.08)
			playback.settle()
			expect(settled.at(-1)).toBe(5)
			expect(video.currentTime).toBe(1.08)

			playback.play()
			expect(video.currentTime).toBe(5)

			vi.advanceTimersByTime(1000)
			expect(video.currentTime).toBe(5)
		} finally {
			vi.useRealTimers()
		}
	})

	it("settles where a pause leaves the playhead", () => {
		const { playback, video } = setUp()
		const settled: number[] = []

		playback.onSettle(time => {
			settled.push(time)
		})
		playback.play()
		video.currentTime = 7
		playback.pause()

		expect(settled).toEqual([7])
	})

	it("seeks once to a kept start the element cannot hold exactly", () => {
		const { playback, video } = setUp()
		const assigned = truncateTimes(video)
		const start = 5 + 1 / 30

		playback.setKeep([
			{ start, end: 10 },
			{ start: 20 + 1 / 30, end: 30 }
		])
		playback.play()
		runFrame()
		runFrame()

		expect(assigned).toEqual([start])
		expect(playback.time).toBe(start)

		video.currentTime = 10.01
		assigned.length = 0
		runFrame()
		runFrame()

		expect(assigned).toEqual([20 + 1 / 30])

		// The clock running on is read as it is.
		video.currentTime = 20.05
		expect(playback.time).toBe(20.05)
	})

	it("settles a paused step on the time asked for, not on the element's rounding of it", () => {
		vi.useFakeTimers()

		try {
			const { playback, video } = setUp()
			const assigned = truncateTimes(video)
			const settled: number[] = []

			playback.onSettle(time => {
				settled.push(time)
			})
			playback.seek(1 / 30)
			vi.advanceTimersByTime(1000)
			video.dispatchEvent(new Event("seeked"))

			expect(new Set(settled)).toEqual(new Set([1 / 30]))
			expect(playback.time).toBe(1 / 30)

			// Already there: no second seek.
			playback.seek(1 / 30)
			vi.advanceTimersByTime(1000)
			expect(assigned).toEqual([1 / 30])
		} finally {
			vi.useRealTimers()
		}
	})

	it("reads a new element's own time", () => {
		const { playback, video } = setUp()
		const next = new FakeVideo()

		void video.play()
		playback.seek(5)
		next.currentTime = 5.0004
		playback.attach(next as unknown as HTMLVideoElement)

		expect(playback.time).toBe(5.0004)
	})

	it("loops a selection that reaches the end of the video, keeping the pace", () => {
		const { playback, video } = setUp()
		const settled: number[] = []

		playback.setKeep([{ start: 0, end: 100 }])
		playback.setLoop({ start: 18, end: 100 })
		playback.onSettle(time => {
			settled.push(time)
		})
		video.currentTime = 50
		playback.play()
		playback.shuttleForward()

		for (let lap = 0; lap < 2; lap++) {
			runOut(video)

			expect(video.paused).toBe(false)
			expect(video.currentTime).toBe(18)
			expect(video.playbackRate).toBe(2)

			// Still ticking.
			video.currentTime = 30
			runFrame()
			expect(playback.time).toBe(30)
			expect(frames).toHaveLength(1)
		}

		expect(settled).toEqual([])
	})

	it("starts the next lap at the first kept part when nothing in the selection is kept", () => {
		const { playback, video } = setUp()

		playback.setKeep([
			{ start: 0, end: 30 },
			{ start: 90, end: 100 }
		])
		playback.setLoop({ start: 40, end: 50 })
		video.currentTime = 95
		playback.play()
		runOut(video)

		expect(video.paused).toBe(false)
		expect(video.currentTime).toBe(0)
	})

	it("stays at the end when a paused playhead is moved there or a pause was asked for", () => {
		vi.useFakeTimers()

		try {
			const { playback, video } = setUp()
			const settled: number[] = []

			playback.setKeep([{ start: 0, end: 100 }])
			playback.setLoop({ start: 18, end: 100 })
			playback.onSettle(time => {
				settled.push(time)
			})

			// A paused seek to the end fires `ended` too.
			playback.seek(100)
			vi.advanceTimersByTime(1000)
			video.ended = true
			video.dispatchEvent(new Event("ended"))
			expect(video.paused).toBe(true)
			expect(video.currentTime).toBe(100)

			// A pause held for a seek in flight.
			playback.play()
			video.seeking = true
			playback.pause()
			runOut(video)
			expect(video.paused).toBe(true)
			expect(settled.at(-1)).toBe(100)

			// A pause made on the very last frame.
			video.seeking = false
			video.dispatchEvent(new Event("seeked"))
			playback.play()
			video.currentTime = 100
			video.ended = true
			playback.pause()
			video.dispatchEvent(new Event("ended"))
			expect(video.paused).toBe(true)
			expect(video.currentTime).toBe(100)
		} finally {
			vi.useRealTimers()
		}
	})

	it("stops at the end without a loop and plays again at the recipe's speed", () => {
		const { playback, video } = setUp()
		const settled: number[] = []

		playback.setKeep([{ start: 0, end: 100 }])
		playback.setSpeed(1.5)
		playback.onSettle(time => {
			settled.push(time)
		})
		playback.play()
		playback.shuttleForward()
		playback.shuttleForward()
		expect(video.playbackRate).toBe(6)

		runOut(video)
		expect(video.paused).toBe(true)
		expect(settled.at(-1)).toBe(100)

		playback.toggle()
		expect(video.currentTime).toBe(0)
		expect(video.playbackRate).toBe(1.5)
	})

	it("goes on when the end is told after a frame already went back", () => {
		const { playback, video } = setUp()

		playback.play()
		playback.shuttleForward()
		video.dispatchEvent(new Event("ended"))
		video.currentTime = 10.5
		runFrame()

		expect(video.currentTime).toBe(20)
		expect(video.playbackRate).toBe(2)
	})

	it("applies the speed again once the element loaded a source", () => {
		const { playback, video } = setUp()

		playback.setSpeed(2)
		video.playbackRate = 1
		video.dispatchEvent(new Event("loadedmetadata"))

		expect(video.playbackRate).toBe(2)
	})

	it("previews mute and gain on the element", () => {
		const { playback, video } = setUp()

		playback.setSound(false, -20)
		expect(video.volume).toBeCloseTo(0.1)

		playback.setSound(true, 6)
		expect(video.muted).toBe(true)
		expect(video.volume).toBe(1)
	})
})

describe("plan readings", () => {
	const plan = (patch: Partial<ExportPlan>): ExportPlan => ({ ...FAKE_PLAN, ...patch })

	it("reads the plan's unavailable features as a set", () => {
		expect([...unavailableFeatures(plan({ unavailable: ["adjust", "gain"] }))]).toEqual(["adjust", "gain"])
		expect(unavailableFeatures(null).size).toBe(0)
	})

	it("joins subtitles and chapters into one notice", () => {
		expect(dropNotices(["chapters", "subtitles", "location"])).toEqual(["subtitlesAndChapters", "location"])
		expect(dropNotices(["subtitles", "extraAudio"])).toEqual(["subtitles", "extraAudio"])
	})

	it("starts a copy from the keys only when the popover would say nothing", () => {
		expect(savesSilently(plan({}))).toBe(true)
		expect(savesSilently(plan({ hdr: "toSdr" }))).toBe(false)
		expect(savesSilently(plan({ dropped: ["chapters"] }))).toBe(false)
		expect(savesSilently(plan({ blockers: ["crop"] }))).toBe(false)
	})

	it("announces progress in steps", () => {
		expect([0, 19, 20, 54, 99, 100].map(announcedPercent)).toEqual([0, 0, 20, 40, 80, 100])
	})

	it("reads what happens to the original from the targets", () => {
		expect(targetNote(plan({ targets: ["inPlace", "copy"] }))).toBe("versionKept")
		expect(targetNote(plan({ targets: ["copy", "inPlace"] }))).toBe("versioningOff")
		expect(targetNote(plan({ targets: ["copy"] }))).toBe("copyOnly")
	})

	it("tells a save blocked by its sound alone from one blocked by its picture", () => {
		expect(saveBlock(null)).toBeNull()
		expect(saveBlock(plan({}))).toBeNull()
		expect(saveBlock(plan({ blockers: ["audioCodec"], mutingUnblocks: true }))).toBe("audio")
		expect(saveBlock(plan({ blockers: ["crop", "gain"], mutingUnblocks: false }))).toBe("video")
	})

	it("rounds the time to whole minutes", () => {
		expect(etaMinutes(null)).toBe(0)
		expect(etaMinutes(59)).toBe(0)
		expect(etaMinutes(185)).toBe(3)
	})
})
