import { afterEach, beforeEach, describe, expect, test, vi } from "vitest"
import {
	OFFLINE_DEBOUNCE_MAX_MS,
	OFFLINE_DEBOUNCE_MS,
	OFFLINE_SAFETY_MS,
	OFFLINE_SHARED_MS,
	createOfflineScheduler,
	jobKey,
	type OfflineJob,
	type OfflineScheduler
} from "../native/offline/schedule.ts"

type Outcome = "done" | "offline"

interface Run {
	job: OfflineJob
	signal: AbortSignal
	at: number
	resolve(outcome: Outcome): void
}

// Own covers every own tree (roots not starting with "S") and parent; an unmark covers the tree, parent and mark jobs
// of its uuids.
function covers(by: OfflineJob, job: OfflineJob): boolean {
	if (by.t === "own") {
		return (job.t === "tree" && !job.root.startsWith("S")) || job.t === "parent"
	}

	if (by.t === "unmark") {
		return (
			(job.t === "tree" && by.uuids.includes(job.root)) ||
			(job.t === "parent" && by.uuids.includes(job.parent)) ||
			(job.t === "mark" && by.uuids.includes(job.rowId))
		)
	}

	return false
}

let scheduler: OfflineScheduler
let runs: Run[]
let busy: boolean[]
let auto: Outcome | null
let coverChecks: number

function setup(): void {
	runs = []
	busy = []
	auto = null
	coverChecks = 0
	scheduler = createOfflineScheduler({
		run: (job, signal) =>
			new Promise<Outcome>(resolve => {
				runs.push({ job, signal, at: Date.now(), resolve })

				if (auto !== null) {
					resolve(auto)
				}
			}),
		covers: (by, job) => {
			coverChecks += 1

			return covers(by, job)
		},
		onBusy: value => busy.push(value),
		now: () => Date.now()
	})
}

const keys = (): string[] => runs.map(run => jobKey(run.job))

async function settle(index: number, outcome: Outcome = "done"): Promise<void> {
	const run = runs[index]

	if (run === undefined) {
		throw new Error(`no run ${index}`)
	}

	run.resolve(outcome)
	await vi.advanceTimersByTimeAsync(0)
}

beforeEach(() => {
	vi.useFakeTimers()
	vi.setSystemTime(0)
	setup()
})

afterEach(async () => {
	auto = "done"

	for (const run of runs) {
		run.resolve("done")
	}

	await scheduler.stop()
	vi.useRealTimers()
})

describe("offline scheduler", () => {
	test("job keys", () => {
		expect(jobKey({ t: "tree", root: "A", full: false })).toBe("tree:A")
		expect(jobKey({ t: "tree", root: "A", full: true })).toBe("tree:A")
		expect(jobKey({ t: "parent", parent: "p" })).toBe("parent:p")
		expect(jobKey({ t: "mark", rowId: "r" })).toBe("mark:r")
		expect(jobKey({ t: "shared", manual: true })).toBe("shared")
		expect(jobKey({ t: "own" })).toBe("own")
		expect(jobKey({ t: "verify" })).toBe("verify")

		const unmark: OfflineJob = { t: "unmark", uuids: ["a"] }

		expect(jobKey(unmark)).toBe(jobKey(unmark))
		expect(jobKey(unmark)).not.toBe(jobKey({ t: "unmark", uuids: ["a"] }))
	})

	test("touches within 2 s run the job once", async () => {
		auto = "done"

		scheduler.touch({ t: "tree", root: "A", full: false })
		await vi.advanceTimersByTimeAsync(500)
		scheduler.touch({ t: "tree", root: "A", full: false })
		await vi.advanceTimersByTimeAsync(1_000)
		scheduler.touch({ t: "tree", root: "A", full: false })
		await vi.advanceTimersByTimeAsync(OFFLINE_DEBOUNCE_MS - 1)

		expect(runs).toHaveLength(0)

		await vi.advanceTimersByTimeAsync(1)

		expect(runs).toHaveLength(1)
		expect(runs[0]?.at).toBe(3_500)

		await vi.advanceTimersByTimeAsync(10_000)

		expect(runs).toHaveLength(1)
	})

	test("a busy key runs at most 30 s after its first touch", async () => {
		auto = "done"

		for (let second = 0; second < 40; second++) {
			scheduler.touch({ t: "tree", root: "A", full: false })
			await vi.advanceTimersByTimeAsync(1_000)
		}

		expect(runs[0]?.at).toBe(OFFLINE_DEBOUNCE_MAX_MS)
		expect(runs).toHaveLength(1)
	})

	test("merged touches keep the widest job", async () => {
		auto = "done"

		scheduler.touch({ t: "tree", root: "A", full: true })
		scheduler.touch({ t: "tree", root: "A", full: false })
		await vi.advanceTimersByTimeAsync(OFFLINE_DEBOUNCE_MS)

		expect(runs.map(run => run.job)).toEqual([{ t: "tree", root: "A", full: true }])
	})

	test("due jobs queue in deadline order", async () => {
		auto = "done"

		scheduler.touch({ t: "tree", root: "A", full: false })
		await vi.advanceTimersByTimeAsync(100)
		scheduler.touch({ t: "tree", root: "B", full: false })
		await vi.advanceTimersByTimeAsync(100)
		scheduler.touch({ t: "tree", root: "A", full: false })
		await vi.advanceTimersByTimeAsync(OFFLINE_DEBOUNCE_MS)

		expect(keys()).toEqual(["tree:B", "tree:A"])
	})

	test("jobs run one at a time in order", async () => {
		scheduler.now({ t: "tree", root: "A", full: false })
		scheduler.now({ t: "parent", parent: "p" })
		scheduler.now({ t: "verify" })

		expect(keys()).toEqual(["tree:A"])

		await settle(0)

		expect(keys()).toEqual(["tree:A", "parent:p"])

		await settle(1)
		await settle(2)

		expect(keys()).toEqual(["tree:A", "parent:p", "verify"])
	})

	test("a key already queued is not added twice; a manual shared pass stays manual", async () => {
		scheduler.now({ t: "verify" })
		scheduler.now({ t: "shared", manual: false })
		scheduler.now({ t: "shared", manual: true })
		scheduler.now({ t: "shared", manual: false })
		await settle(0)
		await settle(1)

		expect(runs.map(run => run.job)).toEqual([{ t: "verify" }, { t: "shared", manual: true }])
	})

	test("a job touched while it runs runs again after it", async () => {
		scheduler.now({ t: "tree", root: "A", full: false })
		await vi.advanceTimersByTimeAsync(500)
		scheduler.touch({ t: "tree", root: "A", full: false })
		await vi.advanceTimersByTimeAsync(OFFLINE_DEBOUNCE_MS)

		expect(runs).toHaveLength(1)

		await settle(0)

		expect(keys()).toEqual(["tree:A", "tree:A"])
	})

	test("a touch of a queued key joins it", async () => {
		scheduler.now({ t: "verify" })
		scheduler.now({ t: "tree", root: "A", full: false })
		scheduler.touch({ t: "tree", root: "A", full: true })

		expect(vi.getTimerCount()).toBe(0)

		await settle(0)
		await settle(1)
		await vi.advanceTimersByTimeAsync(OFFLINE_DEBOUNCE_MAX_MS)

		expect(runs.map(run => run.job)).toEqual([{ t: "verify" }, { t: "tree", root: "A", full: true }])
	})

	test("a queued job drops the queued jobs it covers", async () => {
		scheduler.now({ t: "verify" })
		scheduler.now({ t: "tree", root: "A", full: false })
		scheduler.now({ t: "tree", root: "S", full: false })
		scheduler.now({ t: "own" })
		await settle(0)
		await settle(1)
		await settle(2)

		expect(keys()).toEqual(["verify", "tree:S", "own"])
	})

	test("a job a queued job covers is not queued", async () => {
		scheduler.now({ t: "verify" })
		scheduler.now({ t: "own" })
		scheduler.touch({ t: "tree", root: "A", full: false })
		await vi.advanceTimersByTimeAsync(OFFLINE_DEBOUNCE_MS)
		await settle(0)
		await settle(1)

		expect(keys()).toEqual(["verify", "own"])
	})

	test("queueing marks does not compare each with the whole queue", async () => {
		const count = 2_000

		scheduler.now({ t: "verify" })
		scheduler.now({ t: "own" })

		for (let i = 0; i < count; i++) {
			scheduler.now({ t: "mark", rowId: `m${i}` })
		}

		expect(coverChecks).toBeLessThan(count)

		auto = "done"
		await settle(0)

		expect(keys()).toEqual(["verify", "own", ...Array.from({ length: count }, (_, i) => `mark:m${i}`)])
	})

	test("a mark a waiting unmark covers is not queued", async () => {
		scheduler.now({ t: "mark", rowId: "a" })
		scheduler.first({ t: "unmark", uuids: ["b"] })
		scheduler.now({ t: "mark", rowId: "b" })
		scheduler.now({ t: "mark", rowId: "c" })
		await settle(0)
		// Once that unmark ran, it covers nothing.
		scheduler.now({ t: "mark", rowId: "b" })
		auto = "done"
		await settle(1)

		expect(keys()).toEqual(["mark:a", expect.stringMatching(/^unmark:/), "mark:c", "mark:b"])
	})

	test("a dropped mark can be queued again", async () => {
		scheduler.now({ t: "verify" })

		for (const rowId of ["1", "2", "3", "4"]) {
			scheduler.now({ t: "mark", rowId })
		}

		expect(scheduler.drop(job => job.t === "mark" && (job.rowId === "1" || job.rowId === "3"))).toEqual([
			{ t: "mark", rowId: "1" },
			{ t: "mark", rowId: "3" }
		])

		scheduler.now({ t: "mark", rowId: "1" })
		scheduler.now({ t: "mark", rowId: "2" })
		auto = "done"
		await settle(0)

		expect(keys()).toEqual(["verify", "mark:2", "mark:4", "mark:1"])
	})

	test("first runs before queued jobs and aborts the running pass", async () => {
		scheduler.now({ t: "tree", root: "X", full: false })
		scheduler.now({ t: "tree", root: "Y", full: false })
		scheduler.now({ t: "tree", root: "a", full: false })
		scheduler.first({ t: "unmark", uuids: ["a"] })

		expect(runs[0]?.signal.aborted).toBe(true)

		await settle(0)
		await settle(1)
		await settle(2)
		await settle(3)

		// The interrupted pass of another item runs again right after; the unmarked item's queued job is gone.
		expect(keys().slice(1)).toEqual([expect.stringMatching(/^unmark:/), "tree:X", "tree:Y"])
		expect(runs).toHaveLength(4)
	})

	test("first does not abort a running mark of another item, but aborts its own", async () => {
		scheduler.now({ t: "mark", rowId: "m" })
		scheduler.first({ t: "unmark", uuids: ["a"] })

		expect(runs[0]?.signal.aborted).toBe(false)

		scheduler.first({ t: "unmark", uuids: ["m"] })

		expect(runs[0]?.signal.aborted).toBe(true)

		await settle(0)
		await settle(1)
		await settle(2)

		expect(keys().map(key => key.split(":")[0])).toEqual(["mark", "unmark", "unmark"])
	})

	test("drop removes queued jobs and returns them", async () => {
		scheduler.now({ t: "verify" })
		scheduler.now({ t: "mark", rowId: "1" })
		scheduler.now({ t: "mark", rowId: "2" })
		scheduler.touch({ t: "tree", root: "A", full: false })

		expect(scheduler.drop(job => (job.t === "mark" && job.rowId === "1") || job.t === "tree")).toEqual([
			{ t: "mark", rowId: "1" },
			{ t: "tree", root: "A", full: false }
		])

		await settle(0)
		await settle(1)
		await vi.advanceTimersByTimeAsync(OFFLINE_DEBOUNCE_MAX_MS)

		expect(keys()).toEqual(["verify", "mark:2"])
		expect(vi.getTimerCount()).toBe(0)
	})

	test("an offline job parks the queue until resume", async () => {
		scheduler.now({ t: "tree", root: "A", full: false })
		scheduler.now({ t: "tree", root: "B", full: false })
		await settle(0, "offline")
		await vi.advanceTimersByTimeAsync(60 * 60_000)

		expect(keys()).toEqual(["tree:A"])
		expect(scheduler.busy()).toBe(false)

		scheduler.resume()
		await settle(1)
		await settle(2)

		expect(keys()).toEqual(["tree:A", "tree:A", "tree:B"])
	})

	test("a resume while a job runs that then goes offline runs it once more; without another one it parks", async () => {
		scheduler.now({ t: "tree", root: "A", full: false })
		scheduler.resume()
		scheduler.resume()
		await settle(0, "offline")

		expect(keys()).toEqual(["tree:A", "tree:A"])

		await settle(1, "offline")
		await vi.advanceTimersByTimeAsync(60 * 60_000)

		expect(runs).toHaveLength(2)
		expect(scheduler.busy()).toBe(false)

		// This one starts the parked job: it is no signal during that run.
		scheduler.resume()
		await settle(2, "offline")
		await vi.advanceTimersByTimeAsync(60 * 60_000)

		expect(runs).toHaveLength(3)
	})

	test("a resume during a run counts for that run alone", async () => {
		scheduler.now({ t: "tree", root: "A", full: false })
		scheduler.now({ t: "tree", root: "B", full: false })
		scheduler.resume()
		await settle(0)
		await settle(1, "offline")
		await vi.advanceTimersByTimeAsync(60 * 60_000)

		expect(keys()).toEqual(["tree:A", "tree:B"])
	})

	test("park holds the queue; an unmark still runs while parked", async () => {
		scheduler.park()
		scheduler.now({ t: "tree", root: "A", full: false })

		expect(runs).toHaveLength(0)

		scheduler.first({ t: "unmark", uuids: ["x"] })

		expect(keys()).toEqual([expect.stringMatching(/^unmark:/)])

		await settle(0, "offline")

		expect(runs).toHaveLength(1)

		scheduler.resume()
		await settle(1)
		await settle(2)

		expect(keys().slice(1)).toEqual([expect.stringMatching(/^unmark:/), "tree:A"])
	})

	test("an unmark queued behind a running mark of another item runs when that mark goes offline", async () => {
		scheduler.now({ t: "mark", rowId: "m" })
		scheduler.first({ t: "unmark", uuids: ["a"] })
		scheduler.now({ t: "tree", root: "A", full: false })

		expect(runs[0]?.signal.aborted).toBe(false)

		await settle(0, "offline")

		expect(keys()).toEqual(["mark:m", expect.stringMatching(/^unmark:/)])

		await settle(1)
		await vi.advanceTimersByTimeAsync(60 * 60_000)

		expect(runs).toHaveLength(2)

		scheduler.resume()
		await settle(2)
		await settle(3)

		expect(keys().slice(2)).toEqual(["mark:m", "tree:A"])
	})

	test("dropping a job brings back the jobs it covered", async () => {
		scheduler.now({ t: "verify" })
		scheduler.now({ t: "tree", root: "A", full: false })
		scheduler.now({ t: "own" })
		scheduler.touch({ t: "parent", parent: "p" })
		scheduler.touch({ t: "tree", root: "B", full: true })

		expect(vi.getTimerCount()).toBe(0)
		expect(scheduler.drop(job => job.t === "own" || (job.t === "tree" && job.root === "B"))).toEqual([
			{ t: "own" },
			{ t: "tree", root: "B", full: true }
		])

		await settle(0)
		await settle(1)
		await settle(2)

		expect(keys()).toEqual(["verify", "tree:A", "parent:p"])
	})

	test("a job that goes offline keeps the jobs it covered", async () => {
		scheduler.now({ t: "verify" })
		scheduler.now({ t: "own" })
		scheduler.touch({ t: "tree", root: "A", full: false })
		await settle(0)

		expect(keys()).toEqual(["verify", "own"])

		await settle(1, "offline")

		expect(scheduler.drop(job => job.t === "own")).toEqual([{ t: "own" }])

		scheduler.resume()
		await settle(2)

		expect(keys()).toEqual(["verify", "own", "tree:A"])
	})

	test("a covered job queued on its own leaves the job that covered it, so it never runs twice", async () => {
		scheduler.now({ t: "verify" })
		scheduler.now({ t: "own" })
		scheduler.touch({ t: "parent", parent: "p" })
		scheduler.first({ t: "parent", parent: "p" })
		await settle(0)
		await settle(1)

		expect(keys()).toEqual(["verify", "parent:p", "verify"])
		expect(scheduler.drop(job => job.t === "own")).toEqual([{ t: "own" }])

		await settle(2)
		await vi.advanceTimersByTimeAsync(OFFLINE_DEBOUNCE_MAX_MS)

		expect(keys()).toEqual(["verify", "parent:p", "verify"])
	})

	test("drop returns one job per key, merged", async () => {
		scheduler.now({ t: "verify" })
		scheduler.touch({ t: "tree", root: "A", full: false })
		scheduler.now({ t: "own" })
		scheduler.touch({ t: "tree", root: "A", full: true })

		expect(scheduler.drop(job => job.t === "own" || job.t === "tree")).toEqual([{ t: "own" }, { t: "tree", root: "A", full: true }])
	})

	test("a change to a job the running pass covered is not left with that pass", async () => {
		scheduler.now({ t: "verify" })
		scheduler.now({ t: "own" })
		scheduler.touch({ t: "parent", parent: "p" })
		await settle(0)

		expect(keys()).toEqual(["verify", "own"])

		// The running own pass may have listed p already: the new change goes with the queued unmark, and comes back
		// when that is dropped.
		scheduler.now({ t: "unmark", uuids: ["p"] })
		scheduler.touch({ t: "parent", parent: "p" })

		expect(scheduler.drop(job => job.t === "unmark")).toEqual([{ t: "unmark", uuids: ["p"] }])

		await settle(1)

		expect(keys()).toEqual(["verify", "own", "parent:p"])
	})

	test("a last check in the future arms no later than one interval", async () => {
		auto = "done"

		scheduler.armOwn(Date.now() + 10 * OFFLINE_SAFETY_MS)
		scheduler.armShared(Date.now() + 10 * OFFLINE_SAFETY_MS)
		await vi.advanceTimersByTimeAsync(OFFLINE_SHARED_MS)

		expect(keys()).toEqual(["shared"])

		await vi.advanceTimersByTimeAsync(OFFLINE_SAFETY_MS - OFFLINE_SHARED_MS)

		expect(keys()).toEqual(["shared", "own"])
	})

	test("armOwn fires 6 h after the last check; armShared 60 min", async () => {
		auto = "done"
		vi.setSystemTime(10 * 60 * 60_000)

		const start = Date.now()

		scheduler.armOwn(start - 60 * 60_000)
		scheduler.armShared(start)
		await vi.advanceTimersByTimeAsync(OFFLINE_SHARED_MS - 1)

		expect(runs).toHaveLength(0)

		await vi.advanceTimersByTimeAsync(1)

		expect(runs.map(run => run.job)).toEqual([{ t: "shared", manual: false }])

		await vi.advanceTimersByTimeAsync(OFFLINE_SAFETY_MS - 2 * 60 * 60_000 - 1)

		expect(runs).toHaveLength(1)

		await vi.advanceTimersByTimeAsync(1)

		expect(keys()).toEqual(["shared", "own"])
		expect(runs[1]?.at).toBe(start - 60 * 60_000 + OFFLINE_SAFETY_MS)
		expect(vi.getTimerCount()).toBe(0)
	})

	test("an arm with no last check or one long past queues at once; re-arming replaces the timer", async () => {
		auto = "done"
		vi.setSystemTime(OFFLINE_SAFETY_MS * 2)

		scheduler.armOwn(null)
		scheduler.armShared(0)
		await vi.advanceTimersByTimeAsync(0)

		expect(keys()).toEqual(["own", "shared"])

		scheduler.armOwn(Date.now())
		scheduler.armOwn(Date.now())

		expect(vi.getTimerCount()).toBe(1)
	})

	test("nothing is timed while no job and no arm exists", async () => {
		expect(vi.getTimerCount()).toBe(0)

		auto = "done"
		scheduler.touch({ t: "tree", root: "A", full: false })
		scheduler.touch({ t: "parent", parent: "p" })

		expect(vi.getTimerCount()).toBe(1)

		await vi.advanceTimersByTimeAsync(OFFLINE_DEBOUNCE_MS)

		expect(runs).toHaveLength(2)
		expect(vi.getTimerCount()).toBe(0)
	})

	test("busy follows the running job without flickering between jobs", async () => {
		scheduler.now({ t: "tree", root: "A", full: false })
		scheduler.now({ t: "tree", root: "B", full: false })

		expect(scheduler.busy()).toBe(true)

		await settle(0)
		await settle(1)

		expect(scheduler.busy()).toBe(false)
		expect(busy).toEqual([true, false])
	})

	test("a rejected run counts as done", async () => {
		scheduler.now({ t: "tree", root: "A", full: false })
		scheduler.now({ t: "tree", root: "B", full: false })

		const run = runs[0]

		if (run === undefined) {
			throw new Error("no run")
		}

		run.resolve(Promise.reject(new Error("x")) as unknown as Outcome)
		await vi.advanceTimersByTimeAsync(0)

		expect(keys()).toEqual(["tree:A", "tree:B"])
	})

	test("stop aborts the running job, clears every timer and waits for it", async () => {
		scheduler.now({ t: "tree", root: "A", full: false })
		scheduler.now({ t: "tree", root: "B", full: false })
		scheduler.touch({ t: "tree", root: "C", full: false })
		scheduler.armOwn(Date.now())
		scheduler.armShared(Date.now())

		let stopped = false
		const stopping = scheduler.stop().then(() => {
			stopped = true
		})

		expect(runs[0]?.signal.aborted).toBe(true)
		expect(vi.getTimerCount()).toBe(0)

		await vi.advanceTimersByTimeAsync(0)

		expect(stopped).toBe(false)

		await settle(0, "offline")
		await stopping

		expect(stopped).toBe(true)

		scheduler.now({ t: "verify" })
		scheduler.touch({ t: "own" })
		await vi.advanceTimersByTimeAsync(OFFLINE_SAFETY_MS)

		expect(keys()).toEqual(["tree:A"])
		expect(vi.getTimerCount()).toBe(0)
	})
})
