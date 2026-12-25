import { describe, expect, it } from "vitest"
import type { SlideRef } from "../core/presentation/model"
import {
	NarrationRecorder,
	narrationExtension,
	narrationShape,
	narrationType,
	type TakeRecorder
} from "../react/presentation/show/narration"

// Record Slide Show's capture: one recorder per slide, its time counted while it records, paused with the rehearsal,
// a repeated or revisited slide keeping its last take, the microphone let go of when recording ends.

class FakeRecorder implements TakeRecorder {
	state: "inactive" | "recording" | "paused" = "inactive"
	private readonly data: ((event: { readonly data: Blob }) => void)[] = []
	private readonly stops: (() => void)[] = []
	readonly bytes: number

	constructor(bytes: number) {
		this.bytes = bytes
	}

	start(): void {
		this.state = "recording"
	}

	pause(): void {
		this.state = "paused"
	}

	resume(): void {
		this.state = "recording"
	}

	stop(): void {
		this.state = "inactive"

		const data = new Blob([new Uint8Array(this.bytes)], { type: "audio/mp4" })

		// As MediaRecorder: the last data, then stop, after the call.
		queueMicrotask(() => {
			for (const listener of this.data) listener({ data })
			for (const listener of this.stops) listener()
		})
	}

	addEventListener(type: "dataavailable" | "stop" | "error", listener: never): void {
		if (type === "dataavailable") this.data.push(listener)
		else if (type === "stop") this.stops.push(listener)
	}
}

function harness() {
	const made: FakeRecorder[] = []
	const stopped: boolean[] = []
	const stream = { getTracks: () => [{ stop: () => stopped.push(true) }] }
	const recorder = new NarrationRecorder(stream, "audio/mp4;codecs=mp4a.40.2", () => {
		const next = new FakeRecorder(100 + made.length)

		made.push(next)

		return next
	})

	return { made, stopped, recorder }
}

const A = 1 as SlideRef
const B = 2 as SlideRef
const C = 3 as SlideRef

// A recorder whose microphone goes: from lose() on none starts, as MediaRecorder on an ended track (with "make", none
// is made after the first); at() sets its clock.
function losable(failing: "start" | "make" = "start") {
	const made: FakeRecorder[] = []
	let lost = false
	let now = 0
	const recorder = new NarrationRecorder(
		{ getTracks: () => [{ stop: () => undefined }] },
		"audio/mp4",
		() => {
			if (failing === "make" && made.length > 0) throw new DOMException("no recorder", "NotSupportedError")

			const next = new FakeRecorder(100 + made.length)

			if (lost)
				next.start = () => {
					throw new DOMException("inactive stream", "NotSupportedError")
				}

			made.push(next)

			return next
		},
		() => now
	)

	return {
		made,
		recorder,
		lose: () => {
			lost = true
		},
		at: (time: number) => {
			now = time
		}
	}
}

const settled = (): Promise<void> => new Promise(resolve => setTimeout(resolve, 0))

describe("narration recorder", () => {
	it("records each slide as its own take, its length the time it recorded, the pauses left out", async () => {
		const { made, stopped, recorder } = harness()

		recorder.slide(A, 0)
		recorder.pause(1000)
		expect(made[0]?.state).toBe("paused")
		recorder.resume(5000)
		expect(made[0]?.state).toBe("recording")
		recorder.slide(B, 7000)
		recorder.leave(8000)

		const takes = await recorder.stop(9000)

		expect(made).toHaveLength(2)
		expect(takes.get(A)?.durationMs).toBe(3000)
		expect(takes.get(B)?.durationMs).toBe(1000)
		expect(takes.get(A)?.blob.type).toBe("audio/mp4")
		expect(takes.get(A)?.blob.size).toBe(100)
		expect(stopped).toEqual([true])
	})

	it("keeps a slide's last take: a repeat drops the one before, a revisit replaces it, a slide passed through keeps none", async () => {
		const { recorder } = harness()

		recorder.slide(A, 0)
		recorder.repeat(2000)
		recorder.slide(B, 3000)
		recorder.slide(A, 3100)
		recorder.slide(B, 5100)

		const takes = await recorder.stop(5200)

		// A: the take from 3100 (the second visit, made as the fourth recorder); B passed through twice too briefly.
		expect(takes.get(A)).toMatchObject({ durationMs: 2000, blob: { size: 103 } })
		expect(takes.has(B)).toBe(false)
	})

	it("drops a slide's earlier take when it is recorded again too briefly or repeated and left at once", async () => {
		const revisited = harness()

		revisited.recorder.slide(A, 0)
		revisited.recorder.slide(B, 20_000)
		revisited.recorder.slide(A, 22_000)
		revisited.recorder.slide(B, 22_100)

		const afterRevisit = await revisited.recorder.stop(25_000)

		// A's last visit lasted 100 ms: no take, as its rehearsed time is that visit's.
		expect(afterRevisit.has(A)).toBe(false)
		expect(afterRevisit.get(B)?.durationMs).toBe(2900)

		const repeated = harness()

		repeated.recorder.slide(A, 0)
		repeated.recorder.slide(B, 20_000)
		repeated.recorder.slide(A, 22_000)
		repeated.recorder.repeat(27_000)
		repeated.recorder.slide(B, 27_050)

		expect((await repeated.recorder.stop(30_000)).has(A)).toBe(false)
	})

	it("keeps a slide's take when a return to it from the end screen is only passed through", async () => {
		const passed = harness()

		passed.recorder.slide(A, 0)
		passed.recorder.slide(B, 10_000)
		passed.recorder.leave(30_000)
		passed.recorder.slide(B, 40_000, true)
		passed.recorder.slide(A, 40_600)

		const kept = await passed.recorder.stop(45_600)

		expect(kept.get(A)?.durationMs).toBe(5_000)
		expect(kept.get(B)).toMatchObject({ durationMs: 20_000, blob: { size: 101 } })

		const stayed = harness()

		stayed.recorder.slide(B, 0)
		stayed.recorder.leave(20_000)
		stayed.recorder.slide(B, 30_000, true)

		expect((await stayed.recorder.stop(35_000)).get(B)).toMatchObject({ durationMs: 5_000, blob: { size: 101 } })

		// Repeated: the take before is given up, however short the new one.
		const repeated = harness()

		repeated.recorder.slide(B, 0)
		repeated.recorder.leave(20_000)
		repeated.recorder.slide(B, 30_000, true)
		repeated.recorder.repeat(34_000)

		expect((await repeated.recorder.stop(34_100)).has(B)).toBe(false)
	})

	it("keeps a later visit's decision whatever order the recorders stop in", async () => {
		const { made, recorder } = harness()

		recorder.slide(A, 0)

		// The first visit's recorder reports its stop only after the second visit's (too short) take has ended.
		const first = made[0]
		let report = (): void => undefined

		if (first !== undefined) {
			const stop = first.stop.bind(first)

			first.stop = () => {
				first.state = "inactive"
				report = stop
			}
		}

		recorder.slide(B, 10_000)
		recorder.slide(A, 12_000)
		recorder.slide(B, 12_100)

		const takes = recorder.stop(15_000)

		await new Promise(resolve => setTimeout(resolve, 0))
		report()

		const kept = await takes

		expect(kept.has(A)).toBe(false)
		expect(kept.get(B)?.durationMs).toBe(2900)
	})

	it("keeps nothing once discarded", async () => {
		const { stopped, recorder } = harness()

		recorder.slide(A, 0)
		recorder.discard()

		expect((await recorder.stop(5000)).size).toBe(0)
		expect(stopped.length).toBeGreaterThan(0)
	})

	it("keeps every take so far once the microphone is gone and a recorder cannot start", async () => {
		const { lose, recorder } = losable()

		recorder.slide(A, 0)
		recorder.slide(B, 4000)
		lose()
		recorder.slide(C, 7000)
		recorder.pause(8000)
		recorder.resume(8500)
		recorder.repeat(9000)

		const takes = await recorder.stop(10_000)

		expect([...takes].map(([slide, take]) => [slide, take.durationMs])).toEqual([
			[A, 4000],
			[B, 3000]
		])
	})

	it("keeps every take so far when no recorder can be made any more", async () => {
		const { recorder } = losable("make")

		recorder.slide(A, 0)
		recorder.slide(B, 4000)

		const takes = await recorder.stop(5000)

		expect(takes.get(A)?.durationMs).toBe(4000)
		expect(takes.has(B)).toBe(false)
	})

	it("keeps a take the browser ended itself, as long as it recorded", async () => {
		const { made, lose, at, recorder } = losable()

		recorder.slide(A, 0)
		recorder.slide(B, 4000)
		lose()
		at(9000)
		made[1]?.stop()
		await settled()

		const takes = await recorder.stop(60_000)

		expect(takes.get(B)).toMatchObject({ durationMs: 5000, blob: { size: 101 } })

		// Paused: the pause is left out of it.
		const paused = losable()

		paused.recorder.slide(A, 0)
		paused.recorder.pause(3000)
		paused.at(9000)
		paused.made[0]?.stop()
		await settled()

		expect((await paused.recorder.stop(10_000)).get(A)?.durationMs).toBe(3000)

		// Back from the end screen, and gone too soon to count as a visit.
		const returned = losable()

		returned.recorder.slide(A, 0)
		returned.recorder.leave(20_000)
		returned.recorder.slide(A, 30_000, true)
		returned.at(30_600)
		returned.made[1]?.stop()
		await settled()

		expect((await returned.recorder.stop(50_000)).get(A)).toMatchObject({ durationMs: 20_000, blob: { size: 100 } })
	})

	it("keeps a slide's take when it is visited or repeated again without a microphone", async () => {
		const revisited = losable()

		revisited.recorder.slide(A, 0)
		revisited.recorder.slide(B, 4000)
		revisited.lose()
		revisited.recorder.slide(A, 7000)
		revisited.recorder.slide(B, 9000)

		const takes = await revisited.recorder.stop(12_000)

		expect(takes.get(A)).toMatchObject({ durationMs: 4000, blob: { size: 100 } })
		expect(takes.get(B)).toMatchObject({ durationMs: 3000, blob: { size: 101 } })

		// The take the browser ended, its stop not reported yet.
		const ended = losable()

		ended.recorder.slide(A, 0)
		ended.lose()
		ended.at(5000)
		ended.made[0]?.stop()
		ended.recorder.repeat(5000)
		await settled()

		expect((await ended.recorder.stop(9000)).get(A)?.durationMs).toBe(5000)

		// The browser left the recorder running on the ended microphone.
		const running = losable()

		running.recorder.slide(A, 0)
		running.lose()
		running.recorder.repeat(5000)

		expect((await running.recorder.stop(6000)).get(A)?.blob.size).toBe(100)
	})

	it("records m4a where the browser can, else WebM, and boxes the icon in the slide's corner", () => {
		expect(narrationType(() => true)).toBe("audio/mp4;codecs=mp4a.40.2")
		expect(narrationType(type => type.startsWith("audio/webm"))).toBe("audio/webm;codecs=opus")
		expect(narrationType(() => false)).toBeUndefined()
		expect(narrationExtension("audio/webm;codecs=opus")).toBe("webm")
		expect(narrationExtension("audio/mp4")).toBe("m4a")
		expect(narrationShape({ cx: 12_192_000, cy: 6_858_000 }, "Narration").xfrm).toMatchObject({
			x: 12_192_000 - 457_200,
			y: 6_858_000 - 457_200,
			cx: 457_200,
			cy: 457_200
		})
	})
})
