import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { AnyFile } from "@filen/sdk-rs"
import { type } from "arktype"
import { PROBE_INDEXES, type ProbeTier, type VideoProbe } from "@filen/shared/videos"

vi.mock("@/lib/sdk/client", () => ({ sdkApi: {} }))
vi.mock("@/lib/storage/adapter", () => ({
	kvGetJson: vi.fn(),
	kvSetJson: vi.fn(),
	kvKeys: vi.fn(),
	kvEntriesJson: vi.fn(),
	kvDelete: vi.fn()
}))

import { ProbeService, type ProbeServiceDeps } from "@/features/videos/lib/probeService"
import {
	PROBE_FINISH_WITHIN_BLOCKS,
	PROBE_DROP_GRACE_MS,
	PROBE_FAILURE_LIMIT,
	PROBE_KV_PREFIX,
	PROBE_RANK,
	PROBE_REVISION,
	PROBE_SESSION_SOFT_CAP,
	mayStartProbe,
	mergeProbe,
	probeRecordSchema,
	recordSatisfies,
	type ProbeRecord
} from "@/features/videos/lib/probeService.logic"
import { RecordStore } from "@/features/videos/lib/recordStore.logic"
import { RangeReadBudget } from "@/lib/media/rangeReads"
import { memoryKv } from "@/tests/support/memoryKv"

function probe(overrides: Partial<VideoProbe> = {}): VideoProbe {
	return {
		v: 1,
		container: "mkv",
		durationSec: 60,
		index: "cues",
		video: PICTURE,
		audio: [],
		subs: [],
		chapters: [],
		cover: null,
		coverLand: null,
		partial: false,
		...overrides
	}
}

const PICTURE: NonNullable<VideoProbe["video"]> = {
	codec: "h264",
	fourcc: "avc1",
	codecString: "avc1.64001f",
	w: 1280,
	h: 720,
	par: 1,
	rotation: 0,
	bitDepth: 8,
	transfer: "sdr"
}

// A probe as one stored before landscape covers were read.
function withoutLandscapeCover(read: VideoProbe): VideoProbe {
	const stored = { ...read }

	delete stored.coverLand

	return stored
}

const COVER = { offset: 100, size: 2000, mime: "image/jpeg" }
const COVER_LAND = { offset: 3000, size: 4000, mime: "image/png" }

describe("probe records", () => {
	it("folds tiers together: a cover read answers the card too, a card keeps a found cover, a full read replaces all", () => {
		const cover = mergeProbe(null, "cover", probe({ cover: COVER }), 1)

		expect(cover.tiers).toEqual({ card: true, full: false, cover: true })
		expect(recordSatisfies(cover, "card")).toBe(true)
		expect(cover.probe?.video?.codec).toBe("h264")

		const card = mergeProbe(cover, "card", probe(), 2)

		expect(card.probe?.cover).toEqual(COVER)
		expect(card.tiers).toEqual({ card: true, full: false, cover: true })

		const full = mergeProbe(card, "full", probe({ chapters: [{ t: 0, title: "Intro" }] }), 3)

		expect(full.tiers).toEqual({ card: true, full: true, cover: true })
		expect(full.probe?.cover).toBeNull()
	})

	it("keeps a landscape cover across a card read, and validates it", () => {
		const cover = mergeProbe(null, "cover", probe({ cover: COVER, coverLand: COVER_LAND }), 1)
		const card = mergeProbe(cover, "card", probe(), 2)

		expect(card.probe?.coverLand).toEqual(COVER_LAND)
		expect(probeRecordSchema(JSON.parse(JSON.stringify(card)))).toEqual(card)
	})

	it("says which requests a record answers; a file that is no container answers every one", () => {
		const card = mergeProbe(null, "card", probe(), 1)

		expect(recordSatisfies(card, "card")).toBe(true)
		expect(recordSatisfies(card, "cover")).toBe(false)
		expect(recordSatisfies(card, "full")).toBe(false)
		expect(recordSatisfies(mergeProbe(card, "full", probe(), 2), "cover")).toBe(true)
		expect(recordSatisfies(mergeProbe(null, "card", null, 1), "full")).toBe(true)
	})

	it("validates every index a walker records", () => {
		for (const index of PROBE_INDEXES) {
			const record = mergeProbe(null, "card", probe({ index }), 1)

			expect(probeRecordSchema(JSON.parse(JSON.stringify(record)))).toEqual(record)
		}

		expect(probeRecordSchema({ ...mergeProbe(null, "card", probe(), 1), probe: { ...probe(), index: "bogus" } })).toBeInstanceOf(
			type.errors
		)
	})

	it("persists no playability and validates what it stored", () => {
		const record = mergeProbe(null, "full", probe({ cover: COVER, chapters: [{ t: 0, end: 5, title: null, skipType: 1 }] }), 1)

		expect(JSON.stringify(record)).not.toMatch(/play/i)
		expect(probeRecordSchema(JSON.parse(JSON.stringify(record)))).toEqual(record)
		expect(JSON.stringify(record).length).toBeLessThan(600)
	})

	it("keeps answering with a record from before PROBE_REVISION, unless the probe now reads it otherwise", () => {
		const oldMkv = {
			probe: withoutLandscapeCover(probe({ container: "mkv", cover: COVER })),
			tiers: { card: true, full: false, cover: true },
			at: 1
		}
		const oldMp4 = {
			probe: withoutLandscapeCover(probe({ container: "mp4", cover: COVER })),
			tiers: { card: true, full: false, cover: true },
			at: 1
		}
		const oldNone = { probe: null, tiers: { card: true, full: true, cover: true }, at: 1 }

		expect(probeRecordSchema(JSON.parse(JSON.stringify(oldMkv)))).toEqual(oldMkv)
		expect(recordSatisfies(oldMkv, "card")).toBe(true)
		// A Matroska cover read that never looked for the landscape cover.
		expect(recordSatisfies(oldMkv, "cover")).toBe(false)
		expect(recordSatisfies(oldMp4, "cover")).toBe(true)
		expect(recordSatisfies(oldNone, "card", () => "clip.MTS")).toBe(false)
		expect(recordSatisfies(oldNone, "card", () => "film.mp4")).toBe(true)
		expect(recordSatisfies(oldNone, "card")).toBe(true)
		expect(recordSatisfies(mergeProbe(null, "card", null, 2), "card", () => "clip.ts")).toBe(true)
	})

	it("probes again at revision 3 what the new walkers and 3GPP entries read, and nothing else", () => {
		const none = (rev?: number) => ({
			probe: null,
			tiers: { card: true, full: true, cover: true },
			at: 1,
			...(rev === undefined ? {} : { rev })
		})
		const withRev = (record: VideoProbe, rev: number) => ({ probe: record, tiers: { card: true, full: true, cover: true }, at: 1, rev })

		for (const name of ["film.avi", "film.divx", "film.flv", "film.wmv", "film.asf", "film.mpg", "film.vob", "film.ogv"]) {
			expect(recordSatisfies(none(2), "card", () => name)).toBe(false)
			expect(recordSatisfies(none(3), "card", () => name)).toBe(true)
		}

		expect(recordSatisfies(none(2), "card", () => "film.mp4")).toBe(true)
		expect(recordSatisfies(none(2), "card", () => "clip.ts")).toBe(true)

		const amr = probe({
			container: "mp4",
			audio: [
				{
					id: 2,
					codec: null,
					codecString: null,
					ch: 1,
					rate: 8000,
					lang: null,
					name: null,
					def: true,
					forced: false,
					commentary: false
				}
			]
		})

		expect(recordSatisfies(withRev(amr, 2), "card", () => "call.3gp")).toBe(false)
		expect(recordSatisfies(withRev(amr, 2), "card", () => "call.3G2")).toBe(false)
		// An unnamed picture: only a 3GPP name, since an MP4 or QuickTime file's ProRes stays unnamed at revision 3.
		const unnamedPicture = probe({ container: "mp4", video: { ...PICTURE, codec: null, codecString: null } })

		expect(recordSatisfies(withRev(unnamedPicture, 2), "card", () => "call.3gp")).toBe(false)
		expect(recordSatisfies(withRev(unnamedPicture, 3), "card", () => "call.3gp")).toBe(true)
		expect(recordSatisfies(withRev(unnamedPicture, 2), "card", () => "film.mp4")).toBe(true)
		expect(recordSatisfies(withRev({ ...unnamedPicture, container: "mov" }, 2), "card", () => "film.mov")).toBe(true)
		expect(recordSatisfies(withRev(probe({ container: "mp4" }), 2), "card", () => "call.3gp")).toBe(true)
	})

	it("probes again at revision 4 a transport stream's or Matroska file's unnamed audio, which MP1/MP2 now names, and nothing else", () => {
		const unnamed = {
			id: 2,
			codec: null,
			codecString: null,
			ch: 2,
			rate: 48_000,
			lang: null,
			name: null,
			def: true,
			forced: false,
			commentary: false
		}
		const ts = probe({ container: "ts", index: "none", audio: [unnamed] })
		const at = (record: VideoProbe | null, rev: number) => ({
			probe: record,
			tiers: { card: true, full: true, cover: true },
			at: 1,
			rev
		})

		expect(recordSatisfies(at(ts, 3), "card")).toBe(false)
		expect(recordSatisfies(at(ts, 4), "card")).toBe(true)
		expect(recordSatisfies(at(probe({ container: "ts", index: "none" }), 3), "card")).toBe(true)
		expect(recordSatisfies(at(probe({ container: "avi", index: "idx", audio: [unnamed] }), 3), "card")).toBe(true)
		expect(recordSatisfies(at(probe({ container: "mkv", index: "cues", audio: [unnamed] }), 2), "card")).toBe(false)
		expect(recordSatisfies(at(probe({ container: "webm", index: "cues", audio: [unnamed] }), 3), "card")).toBe(false)
		expect(recordSatisfies(at(null, 3), "card", () => "film.avi")).toBe(true)
	})

	it("probes again at revision 5 a full read of a picture without a frame rate, and only for a full request", () => {
		const at = (record: VideoProbe | null, rev: number) => ({
			probe: record,
			tiers: { card: true, full: true, cover: true },
			at: 1,
			rev
		})
		const picture = probe().video

		if (picture === null) {
			throw new Error("no picture")
		}

		const withFps = probe({ video: { ...picture, fps: 25 } })

		expect(recordSatisfies(at(probe(), 4), "full")).toBe(false)
		expect(recordSatisfies(at(probe(), 4), "card")).toBe(true)
		expect(recordSatisfies(at(probe(), 4), "cover")).toBe(true)
		expect(recordSatisfies(at(probe(), 5), "full")).toBe(true)
		expect(recordSatisfies(at(withFps, 4), "full")).toBe(true)
		expect(recordSatisfies(at(probe({ video: null }), 4), "full")).toBe(true)
		expect(probeRecordSchema(at(withFps, 5))).toEqual(at(withFps, 5))
	})

	it("probes again at revision 6 what the walkers now read otherwise, once, and nothing else", () => {
		const answers = (record: VideoProbe, tier: ProbeTier, rev = 5): boolean =>
			recordSatisfies({ probe: record, tiers: { card: true, full: true, cover: true }, at: 1, rev }, tier)
		// Outdated for `tier` at revision 5, and answered for good by the read that replaces it.
		const readAgain = (record: VideoProbe, tier: ProbeTier): boolean => !answers(record, tier) && answers(record, tier, 6)
		const sound = (codec: "aac" | "eac3" | null, ch = 2): VideoProbe["audio"][number] => ({
			id: 2,
			codec,
			codecString: codec === "aac" ? "mp4a.40.2" : null,
			ch,
			rate: 48_000,
			lang: null,
			name: null,
			def: true,
			forced: false,
			commentary: false
		})
		const picture = (overrides: Partial<NonNullable<VideoProbe["video"]>>): VideoProbe["video"] => ({ ...PICTURE, ...overrides })

		// Unnamed sound that PCM names now.
		for (const container of ["mp4", "mov", "mkv", "webm"] as const) {
			expect(readAgain(probe({ container, audio: [sound("aac"), sound(null)] }), "card")).toBe(true)
			expect(answers(probe({ container, audio: [sound("aac")] }), "full")).toBe(true)
		}

		for (const container of ["ts", "avi", "asf", "ogg"] as const) {
			expect(answers(probe({ container, audio: [sound(null)] }), "full")).toBe(true)
		}

		// Unnamed MPEG-1, MPEG-2, VC-1 and Video for Windows pictures, by the type they were stored under.
		for (const [container, fourcc] of [
			["ts", "mp1v"],
			["ts", "mp2v"],
			["ts", "vc-1"],
			["mkv", "V_MPEG1"],
			["mkv", "V_MPEG2"],
			["mkv", "V_MS/VFW/FOURCC"],
			["webm", "V_MPEG2"]
		] as const) {
			expect(readAgain(probe({ container, video: picture({ codec: null, codecString: null, fourcc }) }), "card")).toBe(true)
		}

		expect(answers(probe({ container: "mkv", video: picture({ codec: null, codecString: null, fourcc: "V_PRORES" }) }), "full")).toBe(
			true
		)
		expect(answers(probe({ container: "mov", video: picture({ codec: null, codecString: null, fourcc: "apch" }) }), "full")).toBe(true)

		// A fragmented MP4 indexed by its mfra, whose duration a full request asks for.
		expect(readAgain(probe({ container: "mp4", index: "mfra" }), "full")).toBe(true)
		expect(readAgain(probe({ container: "mov", index: "mfra" }), "full")).toBe(true)
		expect(answers(probe({ container: "mp4", index: "mfra" }), "card")).toBe(true)
		expect(answers(probe({ container: "mp4", index: "moov" }), "full")).toBe(true)

		// One without an mfra, whose duration only its header stated.
		expect(readAgain(probe({ container: "mp4", index: "none" }), "full")).toBe(true)
		expect(readAgain(probe({ container: "mov", index: "none" }), "full")).toBe(true)
		expect(answers(probe({ container: "mp4", index: "none" }), "card")).toBe(true)
		expect(answers(probe({ container: "mp4", index: "none", durationSec: null }), "full")).toBe(true)

		// Rates read from one of a whole-millisecond source's rounded frame durations.
		for (const fps of [16_000 / 672, 16_000 / 528, 16_000 / 272]) {
			expect(readAgain(probe({ container: "mp4", index: "moov", video: picture({ fps }) }), "full")).toBe(true)
			expect(answers(probe({ container: "mp4", index: "moov", video: picture({ fps }) }), "card")).toBe(true)
			expect(answers(probe({ container: "mkv", video: picture({ fps }) }), "full")).toBe(true)
		}

		for (const fps of [24_000 / 1001, 24, 25, 30_000 / 1001, 30, 50, 60_000 / 1001, 60]) {
			expect(answers(probe({ container: "mp4", index: "moov", video: picture({ fps }) }), "full")).toBe(true)
		}

		// H.264 in an AVI without its codec string.
		expect(readAgain(probe({ container: "avi", index: "idx", video: picture({ codecString: null }) }), "card")).toBe(true)
		expect(answers(probe({ container: "avi", index: "idx" }), "full")).toBe(true)
		expect(answers(probe({ container: "avi", index: "idx", video: picture({ codec: "mpeg4", codecString: null }) }), "full")).toBe(true)

		// An FLV timed by its last tag, or with a stream its header did not announce.
		expect(readAgain(probe({ container: "flv", index: "none", audio: [sound("aac")] }), "card")).toBe(true)
		expect(readAgain(probe({ container: "flv", index: "keyframes", video: null, audio: [sound("aac")] }), "card")).toBe(true)
		expect(readAgain(probe({ container: "flv", index: "keyframes" }), "card")).toBe(true)
		expect(answers(probe({ container: "flv", index: "keyframes", audio: [sound("aac")] }), "full")).toBe(true)
		expect(answers(probe({ container: "flv", index: "none", durationSec: null, audio: [sound("aac")] }), "full")).toBe(true)

		// A rate read from the time base of an AVI with empty chunks between its pictures.
		expect(readAgain(probe({ container: "avi", index: "idx", video: picture({ fps: 600 }) }), "full")).toBe(true)
		expect(answers(probe({ container: "avi", index: "idx", video: picture({ fps: 600 }) }), "card")).toBe(true)

		// A program stream whose sound starts inside a frame.
		expect(readAgain(probe({ container: "ps", index: "none", audio: [sound(null)] }), "card")).toBe(true)
		expect(readAgain(probe({ container: "ps", index: "none", audio: [{ ...sound("aac"), ch: null }] }), "card")).toBe(true)
		expect(answers(probe({ container: "ps", index: "none", audio: [sound("aac")] }), "full")).toBe(true)

		// E-AC-3 channel counts are not worth a read of their own.
		expect(answers(probe({ container: "mp4", index: "moov", audio: [sound("eac3", 7)] }), "full")).toBe(true)
		expect(answers(probe({ container: "ps", index: "none" }), "full")).toBe(true)
	})

	it("folds a new read into an older record without keeping what it read differently", () => {
		const oldMkv = {
			probe: withoutLandscapeCover(probe({ container: "mkv", cover: COVER })),
			tiers: { card: true, full: false, cover: true },
			at: 1
		}
		const card = mergeProbe(oldMkv, "card", probe({ container: "mkv" }), 2)

		expect(card.rev).toBe(PROBE_REVISION)
		expect(card.tiers).toEqual({ card: true, full: false, cover: false })
		expect(card.probe?.cover).toEqual(COVER)

		const fromNone = mergeProbe({ probe: null, tiers: { card: true, full: true, cover: true }, at: 1 }, "card", probe(), 2)

		expect(fromNone.tiers).toEqual({ card: true, full: false, cover: false })
	})

	it("asks for the full tier again once a shallower read replaced an outdated full one", () => {
		const read = probe({ chapters: [{ t: 0, title: "Intro" }] })
		const full = { probe: read, tiers: { card: true, full: true, cover: true }, at: 1, rev: 5 }

		// A card or cover read holds no chapters and no track names.
		for (const tier of ["card", "cover"] as const) {
			const merged = mergeProbe(full, tier, probe(), 2)

			expect(merged.tiers).toEqual({ card: true, full: false, cover: true })
			expect(recordSatisfies(merged, "full")).toBe(false)
			expect(recordSatisfies(merged, "cover")).toBe(true)
		}
	})

	it("persists a transport stream's record", () => {
		const record = mergeProbe(null, "card", probe({ container: "ts", index: "none" }), 1)

		expect(probeRecordSchema(JSON.parse(JSON.stringify(record)))).toEqual(record)
	})

	it("lets only explicit requests start probes past the session's soft cap", () => {
		expect(mayStartProbe(PROBE_RANK.visible, PROBE_SESSION_SOFT_CAP - 1)).toBe(true)
		expect(mayStartProbe(PROBE_RANK.visible, PROBE_SESSION_SOFT_CAP)).toBe(false)
		expect(mayStartProbe(PROBE_RANK.explicit, PROBE_SESSION_SOFT_CAP + 50)).toBe(true)
	})
})

interface Call {
	uuid: string
	tier: ProbeTier
	token: string
	resolve: (probe: VideoProbe | null) => void
	reject: (error: unknown) => void
}

function harness(online = true) {
	const calls: Call[] = []
	const cancels: [string, number | undefined][] = []
	const { kv, rows } = memoryKv()
	const records = new RecordStore<ProbeRecord>({
		prefix: PROBE_KV_PREFIX,
		schema: probeRecordSchema,
		maxRecords: 100,
		memoryRecords: 100,
		writesPerSweep: 1000,
		scope: "test",
		kv
	})
	const reads = new RangeReadBudget(6, 2, 0)
	const deps: ProbeServiceDeps = {
		readProbe: (_file, uuid, tier, token) =>
			new Promise((resolve, reject) => {
				calls.push({ uuid, tier, token, resolve, reject })
			}),
		cancel: (token, keepPast) => {
			cancels.push([token, keepPast])

			const call = calls.find(item => item.token === token)

			if (keepPast === undefined || keepPast > 0) {
				call?.reject(new DOMException("aborted", "AbortError"))
			}
		},
		records,
		reads,
		isOnline: () => online,
		now: () => 1
	}

	return { service: new ProbeService(deps), calls, cancels, rows, records, reads }
}

function target(uuid: string): { uuid: string; file: AnyFile } {
	return { uuid, file: { uuid } as unknown as AnyFile }
}

function named(uuid: string, name: string): { uuid: string; file: AnyFile } {
	return { uuid, file: { uuid, size: 0n, meta: { type: "decoded", data: { name, mime: "" } } } as unknown as AnyFile }
}

// Runs due timers and the microtasks between them.
async function flush(ms = 0): Promise<void> {
	await vi.advanceTimersByTimeAsync(ms)
}

beforeEach(() => {
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
})

afterEach(() => {
	vi.useRealTimers()
})

describe("ProbeService", () => {
	it("runs two probes at a time and the lowest rank next", async () => {
		const { service, calls } = harness()
		const ranks = { a: 1, b: 1, c: 3, d: 2 }

		for (const uuid of ["a", "b", "c", "d"] as const) {
			void service.request(target(uuid), "card", { rank: () => ranks[uuid] })
		}

		await flush(100)
		expect(calls.map(call => call.uuid)).toEqual(["a", "b"])

		calls[0]?.resolve(probe())
		await flush(100)
		expect(calls.map(call => call.uuid)).toEqual(["a", "b", "d"])
	})

	it("shares one probe between callers and answers later ones from the persisted record", async () => {
		const { service, calls, rows } = harness()
		const first = service.request(target("a"), "card")
		const second = service.request(target("a"), "card")

		await flush()
		expect(calls).toHaveLength(1)

		calls[0]?.resolve(probe())

		const [one, two] = await Promise.all([first, second])

		expect(one).toBe(two)
		expect(one?.tiers.card).toBe(true)
		await flush()
		expect(rows.has("videos.v1.probe.a")).toBe(true)

		await service.request(target("a"), "card")
		expect(calls).toHaveLength(1)
	})

	it("lets a card request join a full probe in flight", async () => {
		const { service, calls } = harness()
		const full = service.request(target("a"), "full")

		await flush()

		const card = service.request(target("a"), "card")

		await flush()
		expect(calls.map(call => call.tier)).toEqual(["full"])

		calls[0]?.resolve(probe())
		expect(await card).toBe(await full)
	})

	it("drops a queued probe nobody wants without reading, and keeps one wanted again within the grace", async () => {
		const { service, calls } = harness()
		void service.request(target("x"), "card")
		void service.request(target("y"), "card")

		const gone = new AbortController()
		const back = new AbortController()

		await flush()

		const dropped = service.request(target("a"), "card", { rank: () => 1, signal: gone.signal })
		const kept = service.request(target("b"), "card", { rank: () => 1, signal: back.signal })

		await flush()
		gone.abort()
		back.abort()
		await flush(PROBE_DROP_GRACE_MS / 2)
		void service.request(target("b"), "card", { rank: () => 1, signal: new AbortController().signal })
		await flush(PROBE_DROP_GRACE_MS)

		calls[0]?.resolve(probe())
		calls[1]?.resolve(probe())
		await flush(100)

		expect(await dropped).toBeNull()
		expect(calls.map(call => call.uuid)).toEqual(["x", "y", "b"])
		calls[2]?.resolve(probe())
		expect((await kept)?.tiers.card).toBe(true)
	})

	it("tells a running probe nobody wants to stop unless it is a block from done", async () => {
		const { service, calls, cancels } = harness()
		const controller = new AbortController()
		const running = service.request(target("a"), "card", { signal: controller.signal })

		await flush()
		expect(calls).toHaveLength(1)

		controller.abort()
		await flush(PROBE_DROP_GRACE_MS)

		expect(cancels).toEqual([[calls[0]?.token, PROBE_FINISH_WITHIN_BLOCKS]])
		expect(await running).toBeNull()
	})

	it("moves a queued card up when an explicit request for a deeper tier waits on it", async () => {
		const { service, calls } = harness()

		void service.request(target("x"), "card")
		void service.request(target("y"), "card")
		await flush()

		void service.request(target("a"), "card", { rank: () => PROBE_RANK.idle, signal: new AbortController().signal })
		void service.request(target("b"), "card", { rank: () => PROBE_RANK.nearViewport, signal: new AbortController().signal })
		await flush()

		const detail = service.request(target("a"), "full")

		await flush(100)
		calls[0]?.resolve(probe())
		await flush(100)

		expect(calls.map(call => `${call.uuid}:${call.tier}`)).toEqual(["x:card", "y:card", "a:card"])

		calls[2]?.resolve(probe())
		calls[1]?.resolve(probe())
		await flush(100)
		expect(calls.map(call => `${call.uuid}:${call.tier}`)).toContain("a:full")
		calls.find(call => call.tier === "full")?.resolve(probe())
		expect((await detail)?.tiers.full).toBe(true)
	})

	it("probes again a transport stream an older probe called no container: MPEG-TS was not read then", async () => {
		const { service, calls, rows } = harness()
		const old = { probe: null, tiers: { card: true, full: true, cover: true }, at: 1 }

		expect(PROBE_KV_PREFIX).toBe("videos.v1.probe.")
		rows.set("videos.v1.probe.a", old)
		rows.set("videos.v1.probe.b", old)

		const request = service.request(named("a", "clip.ts"), "card")
		const other = service.request(named("b", "film.mp4"), "card")

		await flush()
		expect(calls.map(call => call.uuid)).toEqual(["a"])
		calls[0]?.resolve(probe({ container: "ts", index: "none" }))
		expect((await request)?.probe?.container).toBe("ts")
		expect(await other).toEqual(old)
	})

	it("starts nothing for a file another tab probed while this request queued", async () => {
		const { service, calls, rows } = harness()

		void service.request(target("x"), "card")
		void service.request(target("y"), "card")
		await flush()

		const queued = service.request(target("a"), "card")

		await flush()
		rows.set("videos.v1.probe.a", mergeProbe(null, "card", probe(), 9))
		calls[0]?.resolve(probe())

		expect((await queued)?.at).toBe(9)
		expect(calls.map(call => call.uuid)).toEqual(["x", "y"])
	})

	it("gives up on a file after three failed downloads until the connection returns", async () => {
		const { service, calls } = harness()

		for (let i = 0; i < PROBE_FAILURE_LIMIT; i++) {
			const request = service.request(target("a"), "card")

			await flush()
			calls[i]?.reject(new Error("download failed"))
			expect(await request).toBeNull()
		}

		expect(await service.request(target("a"), "card")).toBeNull()
		expect(calls).toHaveLength(PROBE_FAILURE_LIMIT)

		service.onReconnect()
		void service.request(target("a"), "card")
		await flush()
		expect(calls).toHaveLength(PROBE_FAILURE_LIMIT + 1)
	})

	it("starts nothing offline", async () => {
		const { service, calls } = harness(false)

		expect(await service.request(target("a"), "card")).toBeNull()
		expect(calls).toHaveLength(0)
	})

	it("answers with an outdated record that holds the tier when no new probe can be had", async () => {
		const read = probe({ container: "mp4", index: "moov", video: { ...PICTURE, fps: 1000 / 42 } })
		const old = { probe: read, tiers: { card: true, full: true, cover: true }, at: 1, rev: 5 }
		const offline = harness(false)

		offline.rows.set("videos.v1.probe.a", old)
		offline.rows.set("videos.v1.probe.b", { ...old, tiers: { card: true, full: false, cover: false } })
		offline.rows.set("videos.v1.probe.c", { ...old, probe: null, rev: 1 })

		expect(await offline.service.request(target("a"), "full")).toEqual(old)
		expect(await offline.service.request(target("b"), "full")).toBeNull()
		expect(await offline.service.request(named("c", "clip.ts"), "full")).toBeNull()
		expect(offline.calls).toHaveLength(0)

		const { service, calls, rows } = harness()

		rows.set("videos.v1.probe.a", old)

		const failed = service.request(target("a"), "full")

		await flush()
		calls[0]?.reject(new Error("download failed"))
		expect(await failed).toEqual(old)

		const again = service.request(target("a"), "full")

		await flush()
		calls[1]?.resolve(read)
		expect((await again)?.rev).toBe(PROBE_REVISION)
		expect(calls).toHaveLength(2)
	})

	it("replaces an outdated full read by a full one when a card or cover asks, so the file still plays offline", async () => {
		const unnamed: VideoProbe["audio"][number] = {
			id: 2,
			codec: null,
			codecString: null,
			ch: 2,
			rate: 48_000,
			lang: null,
			name: null,
			def: true,
			forced: false,
			commentary: false
		}
		const old = { probe: probe({ audio: [unnamed] }), tiers: { card: true, full: true, cover: true }, at: 1, rev: 5 }

		for (const tier of ["card", "cover"] as const) {
			const { service, calls, rows } = harness()

			rows.set("videos.v1.probe.a", old)
			rows.set("videos.v1.probe.b", { ...old, tiers: { card: true, full: false, cover: true } })

			const read = service.request(target("a"), tier)

			void service.request(target("b"), tier)
			await flush()
			// The player joins the read in flight.
			const full = service.request(target("a"), "full")

			await flush()
			expect(calls.map(call => [call.uuid, call.tier])).toEqual([
				["a", "full"],
				["b", tier]
			])

			calls[0]?.resolve(probe())
			expect((await read)?.tiers.full).toBe(true)
			expect(await full).toBe(await read)
		}
	})

	it("past the soft cap, starts only explicit probes", async () => {
		const { service, calls } = harness()

		for (let i = 0; i < PROBE_SESSION_SOFT_CAP; i++) {
			const request = service.request(target(`f${String(i)}`), "card")

			await flush()
			calls[i]?.resolve(probe())
			await request
		}

		expect(service.startedCount).toBe(PROBE_SESSION_SOFT_CAP)
		const visible = service.request(target("visible"), "card", { rank: () => PROBE_RANK.visible })

		await flush(100)
		expect(await visible).toBeNull()

		const explicit = service.request(target("detail"), "full")

		await flush()
		calls.at(-1)?.resolve(probe())
		expect((await explicit)?.tiers.full).toBe(true)
	})

	it("holds one shared range-read permit per running probe", async () => {
		const { service, calls, reads } = harness()
		const order: string[] = []

		void service.request(target("a"), "card")
		await flush()
		void reads.acquire(() => 0).then(() => order.push("other"))
		await flush()

		// Six permits: the probe holds one, the other feature took one.
		expect(order).toEqual(["other"])
		expect(calls).toHaveLength(1)
	})

	it("aborts everything at reset and writes nothing back", async () => {
		const { service, calls, cancels, rows } = harness()
		const running = service.request(target("a"), "card")

		await flush()
		service.reset()
		calls[0]?.resolve(probe())

		expect(await running).toBeNull()
		expect(cancels.some(([, keepPast]) => keepPast === undefined)).toBe(true)
		await flush()
		expect(rows.size).toBe(0)
	})
})
