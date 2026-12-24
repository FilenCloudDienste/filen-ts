import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { type, type Type } from "arktype"

const { stored, writes, storage } = vi.hoisted(() => ({
	stored: new Map<string, unknown>(),
	writes: [] as unknown[],
	storage: { readFails: false, writeFails: false, beforeRead: (): Promise<void> => Promise.resolve() }
}))

vi.mock("@/lib/storage/adapter", () => ({
	kvGetJson: async (key: string, schema: Type) => {
		const value = structuredClone(stored.get(key))

		await storage.beforeRead()

		if (storage.readFails) {
			throw new Error("unreadable")
		}

		return value === undefined || schema(value) instanceof type.errors ? null : value
	},
	kvSetJson: (key: string, value: unknown) => {
		if (storage.writeFails) {
			return Promise.reject(new Error("full"))
		}

		stored.set(key, structuredClone(value))
		writes.push(value)

		return Promise.resolve()
	}
}))

const KEY = "media.videoResume.v1"
const FILE = { stableUuid: "s1", uuid: "u1", size: 1_000 }
const HOUR = 3_600

type VideoResume = typeof import("@/lib/media/videoResume")
type VideoContinuity = typeof import("@/features/preview/lib/videoContinuity")

// A fresh module per test: the store and its one-shot load are module state, as they are per page.
async function load(): Promise<{ resume: VideoResume; continuity: VideoContinuity }> {
	vi.resetModules()

	const resume = await import("@/lib/media/videoResume")
	const continuity = await import("@/features/preview/lib/videoContinuity")

	await resume.loadVideoResume()

	return { resume, continuity }
}

// Lets every queued save finish: with the storage mocked and no Web Locks, they run on microtasks alone.
async function settle(): Promise<void> {
	await new Promise(resolve => setTimeout(resolve, 0))
}

// Exclusive locks by name, in request order.
function lockManager(): { request: (name: string, task: () => Promise<unknown>) => Promise<unknown> } {
	const tails = new Map<string, Promise<unknown>>()

	return {
		request: (name, task) => {
			const run = (tails.get(name) ?? Promise.resolve()).then(task)

			tails.set(
				name,
				run.catch(() => undefined)
			)

			return run
		}
	}
}

beforeEach(() => {
	stored.clear()
	writes.length = 0
	storage.readFails = false
	storage.writeFails = false
	storage.beforeRead = () => Promise.resolve()
	vi.stubGlobal("navigator", {})
})

afterEach(() => {
	vi.unstubAllGlobals()
})

describe("video resume across sessions", () => {
	it("remembers a long video left partway and gives the position back in a later session", async () => {
		const first = await load()

		first.resume.recordVideoResume(FILE, 754, HOUR, false)
		await settle()

		const second = await load()

		expect(second.resume.videoResumeAt(FILE)).toBe(754)
	})

	it("keeps nothing for a short video, one barely started or one near its end", async () => {
		const { resume } = await load()

		resume.recordVideoResume(FILE, 100, 200, false)
		resume.recordVideoResume({ ...FILE, stableUuid: "s2" }, 30, HOUR, false)
		resume.recordVideoResume({ ...FILE, stableUuid: "s3" }, HOUR - 60, HOUR, false)
		await settle()

		expect(resume.videoResumeAt(FILE)).toBeUndefined()
		expect(resume.videoResumeAt({ ...FILE, stableUuid: "s2" })).toBeUndefined()
		expect(resume.videoResumeAt({ ...FILE, stableUuid: "s3" })).toBeUndefined()
		expect(writes).toEqual([])
	})

	it("forgets a video once it was watched to the end", async () => {
		const { resume } = await load()

		resume.recordVideoResume(FILE, 600, HOUR, false)
		resume.recordVideoResume(FILE, HOUR, HOUR, true)
		await settle()

		expect(resume.videoResumeAt(FILE)).toBeUndefined()
		expect(stored.get(KEY)).toEqual([])
	})

	it("starts a replaced file of another size from the top, keeping a new version of the same size", async () => {
		const { resume } = await load()

		resume.recordVideoResume(FILE, 900, HOUR, false)

		expect(resume.videoResumeAt({ ...FILE, uuid: "u2" })).toBe(900)
		expect(resume.videoResumeAt({ ...FILE, uuid: "u2", size: 2_000 })).toBeUndefined()
	})

	it("keeps the most recent entries up to the cap", async () => {
		const { resume } = await load()

		for (let index = 0; index <= resume.VIDEO_RESUME_CAP; index++) {
			resume.recordVideoResume({ stableUuid: `s${String(index)}`, uuid: `u${String(index)}`, size: 1 }, 600, HOUR, false)
		}

		// The first one written went; touching the second kept it past the next write.
		expect(resume.videoResumeAt({ stableUuid: "s0", uuid: "u0", size: 1 })).toBeUndefined()

		resume.recordVideoResume({ stableUuid: "s1", uuid: "u1", size: 1 }, 700, HOUR, false)
		resume.recordVideoResume({ stableUuid: "late", uuid: "late", size: 1 }, 600, HOUR, false)

		expect(resume.videoResumeAt({ stableUuid: "s1", uuid: "u1", size: 1 })).toBe(700)
		expect(resume.videoResumeAt({ stableUuid: "s2", uuid: "u2", size: 1 })).toBeUndefined()
		await settle()
		expect((stored.get(KEY) as unknown[]).length).toBe(resume.VIDEO_RESUME_CAP)
	})

	it("drops a stored value of the wrong shape", async () => {
		stored.set(KEY, [["s1", "u1"]])

		const { resume } = await load()

		expect(resume.videoResumeAt(FILE)).toBeUndefined()
	})
})

describe("video resume with several tabs open", () => {
	const OTHER = { stableUuid: "s2", uuid: "u2", size: 2_000 }

	// Where a page opened now would resume each file.
	async function reopened(): Promise<{ file: number | undefined; other: number | undefined }> {
		const { resume } = await load()

		return { file: resume.videoResumeAt(FILE), other: resume.videoResumeAt(OTHER) }
	}

	it("keeps what another tab stored since this one opened, and learns it with a save", async () => {
		const a = await load()
		const b = await load()

		a.resume.recordVideoResume(FILE, 754, HOUR, false)
		await settle()
		b.resume.recordVideoResume(OTHER, 600, HOUR, false)
		await settle()

		expect(b.resume.videoResumeAt(FILE)).toBe(754)
		await expect(reopened()).resolves.toEqual({ file: 754, other: 600 })
	})

	it("doesn't bring back a video another tab finished", async () => {
		const a = await load()

		a.resume.recordVideoResume(FILE, 754, HOUR, false)
		await settle()

		const b = await load()

		a.resume.recordVideoResume(FILE, HOUR, HOUR, true)
		await settle()
		b.resume.recordVideoResume(OTHER, 600, HOUR, false)
		await settle()

		await expect(reopened()).resolves.toEqual({ file: undefined, other: 600 })
	})

	it("doesn't put its own older position of another video back", async () => {
		const a = await load()
		const b = await load()

		a.resume.recordVideoResume(FILE, 600, HOUR, false)
		await settle()
		b.resume.recordVideoResume(FILE, 2_400, HOUR, false)
		await settle()
		a.resume.recordVideoResume(OTHER, 600, HOUR, false)
		await settle()

		await expect(reopened()).resolves.toEqual({ file: 2_400, other: 600 })
	})

	it("forgets a finished video only another tab stored", async () => {
		const a = await load()
		const b = await load()

		a.resume.recordVideoResume(FILE, 754, HOUR, false)
		a.resume.recordVideoResume(OTHER, 754, HOUR, false)
		await settle()
		b.resume.recordVideoResume(FILE, HOUR, HOUR, true)
		b.resume.recordVideoResume(OTHER, HOUR - 60, HOUR, false)
		await settle()

		expect(stored.get(KEY)).toEqual([])
	})

	it("keeps another tab's position of a video only opened here", async () => {
		const a = await load()
		const b = await load()

		a.resume.recordVideoResume(FILE, 754, HOUR, false)
		await settle()
		b.continuity.bindVideoResume("u1", FILE)
		b.continuity.setVideoPosition("u1", 0, HOUR)
		b.continuity.setVideoPosition("u1", 5, HOUR)
		await settle()

		await expect(reopened()).resolves.toEqual({ file: 754, other: undefined })
	})

	it("keeps both of two saves at once", async () => {
		vi.stubGlobal("navigator", { locks: lockManager() })

		const a = await load()
		const b = await load()

		// Each read answers after the other tab's could have started.
		storage.beforeRead = () => new Promise(resolve => setTimeout(resolve, 1))
		a.resume.recordVideoResume(FILE, 754, HOUR, false)
		b.resume.recordVideoResume(OTHER, 600, HOUR, false)
		await vi.waitFor(() => {
			expect(writes).toHaveLength(2)
		})

		await expect(reopened()).resolves.toEqual({ file: 754, other: 600 })
	})
})

describe("a video resume save that fails or is overtaken", () => {
	const OTHER = { stableUuid: "s2", uuid: "u2", size: 2_000 }

	it.each([["readFails" as const], ["writeFails" as const]])("goes with the next one, the stored list untouched (%s)", async failure => {
		stored.set(KEY, [["kept", "kept", 1, 900, HOUR]])

		const { resume } = await load()

		storage[failure] = true
		resume.recordVideoResume(FILE, 754, HOUR, false)
		await settle()

		expect(resume.videoResumeAt(FILE)).toBe(754)
		expect(writes).toEqual([])

		storage[failure] = false
		resume.recordVideoResume(OTHER, 600, HOUR, false)
		await settle()

		expect(stored.get(KEY)).toEqual([
			["kept", "kept", 1, 900, HOUR],
			["s1", "u1", 1_000, 754, HOUR],
			["s2", "u2", 2_000, 600, HOUR]
		])
	})

	it("keeps a position recorded while an earlier one is being stored", async () => {
		const { resume } = await load()

		let answer = (): void => undefined

		storage.beforeRead = () =>
			new Promise(resolve => {
				answer = resolve
			})
		resume.recordVideoResume(FILE, 600, HOUR, false)
		await settle()
		resume.recordVideoResume(FILE, 754, HOUR, false)
		storage.beforeRead = () => Promise.resolve()
		answer()

		await vi.waitFor(() => {
			expect(writes).toHaveLength(2)
		})

		expect(writes[0]).toEqual([["s1", "u1", 1_000, 600, HOUR]])
		expect(resume.videoResumeAt(FILE)).toBe(754)
		expect(stored.get(KEY)).toEqual([["s1", "u1", 1_000, 754, HOUR]])
	})
})

describe("the preview's continuity over the resume store", () => {
	it("starts a bound video where an earlier session left it, and says it resumed", async () => {
		const first = await load()

		first.continuity.bindVideoResume("u1", FILE)
		// The player records where it stopped before the closing overlay's clear.
		first.continuity.setVideoPosition("u1", 754, HOUR)
		first.continuity.clearVideoPlaybackStates()
		await settle()

		const second = await load()

		expect(second.continuity.videoStartTime("u1")).toEqual({ seconds: 0, resumed: false })

		second.continuity.bindVideoResume("u1", FILE)

		expect(second.continuity.videoStartTime("u1")).toEqual({ seconds: 754, resumed: true })
	})

	it("prefers where this session left it", async () => {
		const { continuity } = await load()

		continuity.bindVideoResume("u1", FILE)
		continuity.setVideoPosition("u1", 754, HOUR)

		expect(continuity.videoStartTime("u1")).toEqual({ seconds: 754, resumed: false })
	})

	it("forgets a bound video that ran to its end", async () => {
		const { continuity, resume } = await load()

		continuity.bindVideoResume("u1", FILE)
		continuity.setVideoPosition("u1", 754, HOUR)
		continuity.setVideoPosition("u1", 0, HOUR)

		expect(resume.videoResumeAt(FILE)).toBeUndefined()
	})

	it("keeps an unbound video (another surface's player) to the session", async () => {
		const { continuity, resume } = await load()

		continuity.setVideoPosition("videoEdit:u1", 754, HOUR)

		expect(resume.videoResumeAt(FILE)).toBeUndefined()
		expect(writes).toEqual([])
	})
})
