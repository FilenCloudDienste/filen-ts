import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { DirsAndFiles, UuidStr } from "@filen/sdk-rs"

// Corrections in the library index: a correction re-applies over the last classification instead of classifying the
// library again (only a split, or one of a release directory, changes what the classifier reads), one set while the
// first classification runs isn't lost, and a change only a title's episodes see still refreshes that title.

const { classified } = vi.hoisted(() => ({ classified: { count: 0, slow: false } }))

vi.mock("@filen/shared/videos", async importOriginal => {
	const actual = await importOriginal<typeof import("@filen/shared/videos")>()

	return {
		...actual,
		// Counted; when `slow`, the first step outlasts a slice so the engine yields (and a test can hold it there).
		classifyVideoLibrarySteps: function* (input: Parameters<typeof actual.classifyVideoLibrarySteps>[0]) {
			classified.count++

			if (classified.slow) {
				const start = performance.now()

				while (performance.now() - start < 12) {
					// Busy on purpose: a slice is measured in wall time.
				}

				yield
			}

			return yield* actual.classifyVideoLibrarySteps(input)
		}
	}
})

import {
	activeLibraryOverrides,
	emptyLibraryConfig,
	newSeriesId,
	parseLibraryConfig,
	splitOverrideKey,
	withLibraryOverride,
	type LibraryOverride
} from "@filen/shared/videos"
import {
	draftFor,
	hideEdit,
	mergeEdit,
	overrideFromDraft,
	patchEdit,
	resetEdit,
	saveEdit,
	splitEdit,
	targetSubject,
	titleSubject,
	unhideEdit,
	type ConfigEdit,
	type CorrectionSubject
} from "@/features/videos/lib/corrections.logic"
import { setKindEdit } from "@/features/videos/lib/setAs.logic"
import { VideoIndexEngine, type SnapshotStore } from "@/workers/videoIndex/engine"
import { readSnapshotHeader } from "@/workers/videoIndex/snapshot.logic"
import type { VideoIndexUpdate, VideoTitleView } from "@/workers/videoIndex/view.logic"
import { memoryCatalogStore, trackCatalogTitles } from "@/tests/support/videoIndex"
import { FakeDrive, driveEvent, driveFile, hexUuid } from "@/tests/support/videoDrive"

let drive: FakeDrive
let titles: Map<string, VideoTitleView>
let upserted: string[]

let snapshots: Map<string, [Uint8Array | null, Uint8Array | null]>

const store: SnapshotStore = {
	readSlot: (root, slot) => Promise.resolve(snapshots.get(root)?.[slot] ?? null),
	readGenerations: root => {
		const [a, b] = snapshots.get(root) ?? [null, null]

		return Promise.resolve([
			a === null ? null : (readSnapshotHeader(a)?.generation ?? null),
			b === null ? null : (readSnapshotHeader(b)?.generation ?? null)
		])
	},
	readWatermark: () => Promise.resolve(null),
	writeWatermark: () => Promise.resolve(),
	write: (root, slot, bytes) => {
		const slots = snapshots.get(root) ?? [null, null]

		slots[slot] = bytes
		snapshots.set(root, slots)

		return Promise.resolve()
	},
	remove: root => {
		snapshots.delete(root)

		return Promise.resolve()
	}
}

function engineFor(yieldSlice: () => Promise<void> = () => Promise.resolve()): VideoIndexEngine {
	const engine = new VideoIndexEngine({
		walkRoot: uuid => {
			const raw: DirsAndFiles = drive.walk(uuid)
			const meta = drive.dirs.get(uuid)?.meta

			return Promise.resolve({ type: "ok", name: meta?.type === "decoded" ? meta.data.name : "", raw, ancestors: [] })
		},
		walkMark: () => 0,
		cachedAncestors: () => [],
		readAncestors: () => Promise.resolve({ ancestors: [], gone: false }),
		walkDir: uuid => Promise.resolve(drive.walk(uuid)),
		lastDriveEventId: () => Promise.resolve(50n),
		driveRoot: () => null,
		getFile: uuid => Promise.resolve(drive.files.get(uuid)),
		store,
		catalogStore: memoryCatalogStore(),
		now: () => Date.now(),
		yieldSlice
	})

	engine.onSocketEvent({ type: "authSuccess" })
	engine.subscribe((update: VideoIndexUpdate) => {
		if (update.type === "catalog") {
			upserted.push(...(update.titles ?? []))
		}
	})
	trackCatalogTitles(engine, titles)

	return engine
}

async function settle(): Promise<void> {
	await vi.advanceTimersByTimeAsync(6_000)
}

beforeEach(() => {
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] })
	drive = new FakeDrive()
	titles = new Map()
	upserted = []
	snapshots = new Map()
	classified.count = 0
	classified.slow = false
})

afterEach(() => {
	vi.useRealTimers()
})

describe("corrections in the library index", () => {
	it("re-applies a correction without classifying again; only a split does", async () => {
		const a = drive.addDir(hexUuid(), "Shows A")
		const b = drive.addDir(hexUuid(), "Shows B")

		drive.addFile(drive.addDir(drive.addDir(a, "Show (2020)"), "Season 1"), "Show (2020) S01E01.mkv")
		drive.addFile(drive.addDir(drive.addDir(b, "Show (2020)"), "Season 1"), "Show (2020) S01E02.mkv")

		const engine = engineFor()

		await engine.configure([
			{ uuid: a, type: "shows", enabled: true },
			{ uuid: b, type: "shows", enabled: true }
		])
		await engine.check(50n)
		await settle()

		const series = [...titles.values()]
		const before = classified.count

		expect(series).toHaveLength(1)

		engine.setOverrides({ [`d:${series[0]?.id ?? ""}`]: { title: "Renamed" } })
		await settle()

		expect([...titles.values()].map(title => title.title)).toEqual(["Renamed"])
		expect(classified.count).toBe(before)

		engine.setOverrides({
			[`d:${series[0]?.id ?? ""}`]: { title: "Renamed" },
			[splitOverrideKey(series[0]?.mergeKey ?? "")]: { split: true }
		})
		await settle()

		expect(titles.size).toBe(2)
		expect(classified.count).toBe(before + 1)
	})

	it("keeps a release directory of one episode apart while it has a correction", async () => {
		const root = drive.addDir(hexUuid(), "TV")
		const dirs = ["S01E01", "S01E02", "S01E03"].map(code => {
			const dir = drive.addDir(root, `Show.${code}.1080p-GRP`)

			drive.addFile(dir, `Show.${code}.1080p-GRP.mkv`)

			return dir
		})
		const [first = "", second = ""] = dirs
		const engine = engineFor()

		await engine.configure([{ uuid: root, type: "auto", enabled: true }])
		await engine.check(50n)
		await settle()

		const before = classified.count

		expect([...titles.values()].map(title => title.title)).toEqual(["Show"])

		engine.setOverrides({ [`d:${first}`]: { title: "Mine" }, [`d:${second}`]: { mergeInto: `d:${first}` } })
		await settle()

		expect([...titles.values()].map(title => title.title).sort()).toEqual(["Mine", "Show"])
		expect(classified.count).toBe(before + 1)

		engine.setOverrides({ [`d:${first}`]: { title: "Other" }, [`d:${second}`]: { mergeInto: `d:${first}` } })
		await settle()

		expect([...titles.values()].map(title => title.title).sort()).toEqual(["Other", "Show"])
		expect(classified.count).toBe(before + 1)

		engine.setOverrides({})
		await settle()

		expect([...titles.values()].map(title => title.title)).toEqual(["Show"])
	})

	it("keeps a file named like an extra beside a show's episodes a title of its own while it has a correction", async () => {
		const root = drive.addDir(hexUuid(), "TV")
		const show = drive.addDir(root, "Fargo")
		const short = drive.addFile(show, "Christmas-short.mkv").stableUUID ?? ""

		drive.addFile(show, "Fargo.S01E01.mkv")
		drive.addFile(show, "Fargo.S01E02.mkv")

		const engine = engineFor()

		await engine.configure([{ uuid: root, type: "auto", enabled: true }])
		await engine.check(50n)
		await settle()
		expect([...titles.values()].map(title => title.title)).toEqual(["Fargo"])

		engine.setOverrides({ [`s:${short}`]: { kind: "movie", title: "Christmas" } })
		await settle()

		expect([...titles.values()].map(title => title.title).sort()).toEqual(["Christmas", "Fargo"])
	})

	it("keeps a correction set while the first classification is still running", async () => {
		const a = drive.addDir(hexUuid(), "Shows A")
		const b = drive.addDir(hexUuid(), "Shows B")

		drive.addFile(drive.addDir(drive.addDir(a, "Show (2020)"), "Season 1"), "Show (2020) S01E01.mkv")
		drive.addFile(drive.addDir(drive.addDir(b, "Show (2020)"), "Season 1"), "Show (2020) S01E02.mkv")

		const roots = [
			{ uuid: a, type: "shows" as const, enabled: true },
			{ uuid: b, type: "shows" as const, enabled: true }
		]
		const first = engineFor()

		first.setWriter(true)
		await first.configure(roots)
		await first.check(50n)
		await first.flush()

		// A new session loads the snapshots and classifies them; nothing walks or patches afterwards.
		let release: () => void = () => undefined
		const gate = new Promise<void>(resolve => {
			release = resolve
		})
		const second = engineFor(() => gate)

		titles.clear()
		classified.slow = true

		const configured = second.configure(roots)

		await vi.advanceTimersByTimeAsync(0)
		second.setOverrides({ [splitOverrideKey("show|2020")]: { split: true } })
		classified.slow = false
		release()
		await configured
		await settle()

		expect([...titles.values()].filter(title => title.kind === "series")).toHaveLength(2)
	})

	it("refreshes a series when only an episode's correction changes it", async () => {
		const root = drive.addDir(hexUuid(), "Shows")
		const season = drive.addDir(drive.addDir(root, "Show"), "Season 1")
		const file = drive.addFile(season, "Show S01E01.mkv")
		const engine = engineFor()

		await engine.configure([{ uuid: root, type: "shows", enabled: true }])
		await engine.check(50n)
		await settle()

		const id = [...titles.values()][0]?.id ?? ""
		const hash = titles.get(id)?.detailHash

		upserted = []
		engine.setOverrides({ [`s:${file.stableUUID ?? file.uuid}`]: { title: "Renamed episode" } })
		await settle()

		expect(upserted).toEqual([id])
		expect(titles.get(id)?.detailHash).not.toBe(hash)
		expect(titles.get(id)?.title).toBe("Show")
	})
})

describe("corrections of a show made of season packs", () => {
	const seasonPacks = async (...seasons: number[]) => {
		const root = drive.addDir(hexUuid(), "TV")
		const packs = seasons.map(season => {
			const dir = drive.addDir(root, `Show.S0${String(season)}.1080p`)

			drive.addFile(dir, `Show.S0${String(season)}E01.mkv`)

			return dir
		})
		const engine = engineFor()

		await engine.configure([{ uuid: root, type: "auto", enabled: true }])
		await engine.check(50n)
		await settle()

		return { engine, root, packs }
	}
	const shown = () => [...titles.values()].map(title => [title.id, title.title, title.hidden === true])
	// As the grid, the menu and the dialog read a series: its subject from the worker.
	const subjectOfShow = async (engine: VideoIndexEngine): Promise<CorrectionSubject> => {
		const id = [...titles.keys()][0] ?? ""
		const [target] = await engine.correctionTargets([id])
		const detail = await engine.titleDetail(id)

		if (target === undefined || detail === null) {
			throw new Error("no show")
		}

		expect(titleSubject(detail)).toEqual(targetSubject(target))

		return targetSubject(target)
	}

	it("survive the deletion of the first pack, and go from every key when reset", async () => {
		const { engine, root, packs } = await seasonPacks(1, 2)
		const [first = "", second = ""] = packs
		let doc = saveEdit(await subjectOfShow(engine), { title: "Mine", hidden: true })(emptyLibraryConfig(), { t: 1, d: "w" })

		engine.setOverrides(activeLibraryOverrides(doc))
		await settle()
		expect(shown()).toEqual([[first, "Mine", true]])

		engine.onSocketEvent(driveEvent(51n, { type: "folderTrash", parent: root as UuidStr, uuid: first as UuidStr }))
		await settle()
		expect(shown()).toEqual([[second, "Mine", true]])

		const subject = await subjectOfShow(engine)

		expect(subject.original.title).toBe("Show")

		doc = unhideEdit(second, subject)(doc, { t: 2, d: "w" })
		engine.setOverrides(activeLibraryOverrides(doc))
		await settle()
		expect(shown()).toEqual([[second, "Mine", false]])

		doc = resetEdit(await subjectOfShow(engine))(doc, { t: 3, d: "w" })
		engine.setOverrides(activeLibraryOverrides(doc))
		await settle()
		expect(shown()).toEqual([[second, "Show", false]])
	})

	it("read one an older version stored under a single pack's key, edit it there and remove it for good", async () => {
		const { engine, packs } = await seasonPacks(1, 2, 3)
		const [first = "", second = "", third = ""] = packs
		const parsed = parseLibraryConfig({
			v: 1,
			roots: {},
			prefs: {},
			overrides: { [`d:${second}`]: { o: { t: 1, d: "old", title: "Mine", hidden: true } } }
		})

		if (parsed === null) {
			throw new Error("not a library file")
		}

		engine.setOverrides(activeLibraryOverrides(parsed))
		await settle()
		expect(shown()).toEqual([[first, "Mine", true]])

		const subject = await subjectOfShow(engine)

		expect(subject).toMatchObject({ key: `d:${second}`, original: { title: "Show" } })
		expect([...(subject.keys ?? [])].sort()).toEqual([first, second, third].map(uuid => `d:${uuid}`).sort())

		const renamed = saveEdit(subject, { title: "Ours", hidden: true })(parsed, { t: 2, d: "w" })

		expect(Object.keys(activeLibraryOverrides(renamed)).sort()).toEqual([...(subject.keys ?? [])].sort())

		engine.setOverrides(activeLibraryOverrides(resetEdit(subject)(renamed, { t: 3, d: "w" })))
		await settle()
		expect(shown()).toEqual([[first, "Show", false]])
	})

	// The show with the given season packs in the first and the second root; a show in one directory each without any.
	const twoRoots = async (packs?: { first: number[]; second: number[] }) => {
		const showIn = (root: string, seasons: number[] | undefined): string => {
			const dirs = (seasons ?? [0]).map(season => {
				const dir = drive.addDir(root, season === 0 ? "Show (2020)" : `Show.2020.S0${String(season)}.1080p`)

				drive.addFile(dir, `Show.2020.S0${String(season || 1)}E01.mkv`)

				return dir
			})

			return dirs[0] ?? ""
		}
		const roots = [drive.addDir(hexUuid(), "A"), drive.addDir(hexUuid(), "B")]
		const [rootA = "", rootB = ""] = roots
		const first = showIn(rootA, packs?.first)
		const copy = showIn(rootB, packs?.second)
		const engine = engineFor()
		let doc = emptyLibraryConfig()
		let t = 0

		await engine.configure(roots.map(uuid => ({ uuid, type: "auto", enabled: true })))
		await engine.check(50n)
		await settle()
		expect(shown()).toEqual([[first, "Show", false]])

		return {
			first,
			copy,
			subjectOf: async (id: string): Promise<CorrectionSubject> => {
				const [target] = await engine.correctionTargets([id])

				if (target === undefined) {
					throw new Error("no show")
				}

				return targetSubject(target)
			},
			edited: async (edit: ConfigEdit): Promise<void> => {
				doc = edit(doc, { t: ++t, d: "w" })
				engine.setOverrides(activeLibraryOverrides(doc))
				await settle()
			}
		}
	}

	it("joining the copies of two roots again doesn't take the other copy's, nor does taking them apart copy one", async () => {
		const { first, copy, subjectOf, edited } = await twoRoots({ first: [1, 2], second: [1] })

		await edited(splitEdit(await subjectOf(first)))
		await edited(hideEdit(await subjectOf(copy), true))
		expect(shown().toSorted()).toEqual(
			[
				[first, "Show", false],
				[copy, "Show", true]
			].toSorted()
		)

		await edited(resetEdit(await subjectOf(first)))
		expect(shown()).toEqual([[first, "Show", false]])

		// Saved for both while they are one, a correction stays with the first when they are taken apart.
		await edited(saveEdit(await subjectOf(first), { title: "Mine" }))
		await edited(splitEdit(await subjectOf(first)))
		expect(shown().toSorted()).toEqual(
			[
				[first, "Mine", false],
				[copy, "Show", false]
			].toSorted()
		)
	})

	it.each([
		["made of season packs, the copy merged", { first: [1, 2], second: [1] }, false],
		["made of season packs, merged into the copy", { first: [1, 2], second: [1] }, true],
		["in one directory each, the copy merged", undefined, false],
		["in one directory each, merged into the copy", undefined, true]
	])("one split undoes a merge by hand and the joining by title: %s", async (_name, packs, intoCopy) => {
		const { first, copy, subjectOf, edited } = await twoRoots(packs)
		const [merged, into] = intoCopy ? [first, copy] : [copy, first]
		const apart = (title: string) =>
			[
				[first, title, false],
				[copy, "Show", false]
			].toSorted()

		await edited(splitEdit(await subjectOf(first)))
		await edited(mergeEdit(merged, into, await subjectOf(merged)))
		expect(shown()).toEqual([[into, "Show", false]])

		await edited(resetEdit(await subjectOf(into)))
		expect(shown()).toEqual([[first, "Show", false]])

		// Saved while they are one, on top of the merge still stored.
		await edited(patchEdit(await subjectOf(first), current => ({ ...current, title: "Mine" })))
		await edited(splitEdit(await subjectOf(first)))
		expect(shown().toSorted()).toEqual(apart("Mine"))
	})
})

describe("corrections of titles with several files", () => {
	const indexed = async (engine: VideoIndexEngine, roots: readonly string[], type: "movies" | "shows"): Promise<void> => {
		await engine.configure(roots.map(uuid => ({ uuid, type, enabled: true })))
		await engine.check(50n)
		await settle()
	}

	it("keeps a hidden title hidden when a better version joins it, and names its stored key", async () => {
		const root = drive.addDir(hexUuid(), "Movies")
		const old = drive.addFile(root, "Arrival (2016) 1080p.mkv")
		const engine = engineFor()
		const overrides = { [`s:${old.uuid}`]: { title: "The Arrival", hidden: true } }

		await indexed(engine, [root], "movies")
		engine.setOverrides(overrides)
		await settle()

		const better = drive.addFile(root, "Arrival (2016) 2160p.mkv")

		engine.onSocketEvent(driveEvent(51n, { type: "fileNew", file: better }))
		await settle()

		expect([...titles.values()].map(title => [title.id, title.title, title.hidden])).toEqual([[better.uuid, "The Arrival", true]])

		const [target] = await engine.correctionTargets([better.uuid])
		const doc = withLibraryOverride({
			doc: emptyLibraryConfig(),
			key: `s:${old.uuid}`,
			override: overrides[`s:${old.uuid}`] ?? null,
			stamp: { t: 1, d: "w" },
			at: 1
		})

		expect(target?.overrideKey).toBe(`s:${old.uuid}`)

		const subject = target === undefined ? undefined : targetSubject(target)

		engine.setOverrides(activeLibraryOverrides(unhideEdit(better.uuid, subject)(doc, { t: 2, d: "w" })))
		await settle()

		expect([...titles.values()].map(title => [title.title, title.hidden === true])).toEqual([["The Arrival", false]])
	})

	it("shows a title again at once, and takes Set as back, when an older file of it holds a correction too", async () => {
		const root = drive.addDir(hexUuid(), "Movies")
		const old = drive.addFile(root, "Arrival (2016) 1080p.mkv")
		const better = drive.addFile(root, "Arrival (2016) 2160p.mkv")
		const engine = engineFor()
		const stored = (override: LibraryOverride) => {
			const doc = withLibraryOverride({
				doc: emptyLibraryConfig(),
				key: `s:${old.uuid}`,
				override: { title: "Old", kind: "other", hidden: true },
				stamp: { t: 1, d: "w" },
				at: 1
			})

			return withLibraryOverride({ doc, key: `s:${better.uuid}`, override, stamp: { t: 2, d: "w" }, at: 1 })
		}
		const edited = async (override: LibraryOverride, edit: (subject: CorrectionSubject) => ConfigEdit) => {
			const doc = stored(override)

			engine.setOverrides(activeLibraryOverrides(doc))
			await settle()

			const [target] = await engine.correctionTargets([better.uuid])

			if (target !== undefined) {
				engine.setOverrides(activeLibraryOverrides(edit(targetSubject(target))(doc, { t: 3, d: "w" })))
				await settle()
			}

			return [...titles.values()].map(title => [title.id, title.kind, title.title, title.hidden === true])
		}

		await indexed(engine, [root], "movies")

		expect(await edited({ hidden: true }, subject => unhideEdit(better.uuid, subject))).toEqual([
			[better.uuid, "movie", "Arrival", false]
		])
		expect(await edited({ kind: "other" }, subject => setKindEdit([subject], "movie"))).toEqual([
			[better.uuid, "movie", "Arrival", false]
		])
	})

	it("saves a corrected new series again unchanged without losing its name", async () => {
		const root = drive.addDir(hexUuid(), "Movies")
		const file = drive.addFile(root, "Arrival (2016).mkv")
		const engine = engineFor()
		const id = newSeriesId(file.uuid)
		const stored = { title: "My Shorts" }

		await indexed(engine, [root], "movies")
		engine.setOverrides({ [`s:${file.uuid}`]: { kind: "episode", season: 1, episode: 1 }, [`d:${id}`]: stored })
		await settle()

		const detail = await engine.titleDetail(id)

		expect(detail?.title.title).toBe("My Shorts")

		const subject = detail === null ? null : titleSubject(detail)

		expect(subject === null ? null : overrideFromDraft({ subject, draft: draftFor(subject, stored), raw: stored })).toEqual(stored)
	})

	it("labels the copies of an episode in two series merged by hand by their names", async () => {
		const a = drive.addDir(hexUuid(), "Shows A")
		const b = drive.addDir(hexUuid(), "Shows B")
		const showA = drive.addDir(a, "Show")
		const showB = drive.addDir(b, "Show")

		drive.addFile(showA, "Show S01E01 1080p.mkv")
		drive.addFile(showB, "Show S01E01 2160p.mkv")

		const engine = engineFor()

		await indexed(engine, [a, b], "shows")
		engine.setOverrides({ [`d:${showB}`]: { mergeInto: `d:${showA}` } })
		await settle()

		const detail = await engine.titleDetail(showA)

		expect(titles.get(showA)?.episodeCount).toBe(1)
		expect(
			detail?.kind === "series" ? detail.seasons[0]?.episodes.map(item => item.versions.map(version => version.label)) : null
		).toEqual([["2160p", "1080p"]])
	})
})

describe("detail-only changes in the library index", () => {
	let latest = 50n

	async function indexed(root: string, type: "movies" | "shows" | "other"): Promise<VideoIndexEngine> {
		const engine = engineFor()

		latest = 50n
		await engine.configure([{ uuid: root, type, enabled: true }])
		await engine.check(latest)
		await settle()
		upserted = []

		return engine
	}

	function only(): string {
		return [...titles.keys()][0] ?? ""
	}

	it("refreshes a movie when a sidecar subtitle is added or removed, not for a new version of its video", async () => {
		const root = drive.addDir(hexUuid(), "Movies")
		const dir = drive.addDir(root, "Heat (1995)")
		const video = drive.addFile(dir, "Heat (1995).mkv")
		const engine = await indexed(root, "movies")
		const id = only()

		const subtitle = drive.addFile(dir, "Heat (1995).en.srt", { size: 40_000 })

		engine.onSocketEvent(driveEvent(++latest, { type: "fileNew", file: subtitle }))
		await settle()

		expect(upserted).toEqual([id])

		upserted = []
		drive.files.delete(subtitle.uuid)
		engine.onSocketEvent(
			driveEvent(++latest, { type: "fileTrash", uuid: subtitle.uuid, stableUUID: subtitle.uuid, newUUID: undefined })
		)
		await settle()

		expect(upserted).toEqual([id])

		// A new version of the video: its playable file rotates in the view, its detail hash stays.
		const hash = titles.get(id)?.detailHash
		const version = driveFile(dir, "Heat (1995).mkv", { stableUuid: video.uuid, size: 5 })

		drive.files.delete(video.uuid)
		drive.files.set(version.uuid, version)
		engine.onSocketEvent(
			driveEvent(++latest, { type: "fileArchived", uuid: video.uuid, stableUUID: video.uuid, newUUID: version.uuid })
		)
		engine.onSocketEvent(driveEvent(++latest, { type: "fileNew", file: version }))
		await settle()

		expect(titles.get(id)?.primary?.uuid).toBe(version.uuid)
		expect(titles.get(id)?.detailHash).toBe(hash)
	})

	// A season poster already reaches the series card's art candidates; a season's nfo reaches only the detail.
	it("refreshes a series when a season's nfo is added", async () => {
		const root = drive.addDir(hexUuid(), "Shows")
		const season = drive.addDir(drive.addDir(root, "Show"), "Season 1")

		drive.addFile(season, "Show S01E01.mkv")

		const engine = await indexed(root, "shows")
		const id = only()

		engine.onSocketEvent(driveEvent(++latest, { type: "fileNew", file: drive.addFile(season, "season.nfo", { size: 4_000 }) }))
		await settle()

		expect(upserted).toEqual([id])
	})

	it("refreshes an other video when a subtitle appears beside it", async () => {
		const root = drive.addDir(hexUuid(), "Clips")

		drive.addFile(root, "VID_0001.mp4")

		const engine = await indexed(root, "other")
		const id = only()

		expect(titles.get(id)?.kind).toBe("other")

		engine.onSocketEvent(driveEvent(++latest, { type: "fileNew", file: drive.addFile(root, "VID_0001.en.srt", { size: 40_000 }) }))
		await settle()

		expect(upserted).toEqual([id])
	})
})

describe("transport-stream verdicts in the library index", () => {
	it("leaves out a .ts a content read found to be TypeScript, classifying again without a walk", async () => {
		const root = drive.addDir(hexUuid(), "Movies")

		drive.addFile(root, "Heat (1995).ts", { size: 40 * 1024 * 1024 })

		const code = drive.addFile(root, "Big (1988).ts", { size: 40 * 1024 * 1024 })
		const engine = engineFor()

		await engine.configure([{ uuid: root, type: "movies", enabled: true }])
		await engine.check(50n)
		await settle()

		expect([...titles.values()].map(title => title.title).sort()).toEqual(["Big", "Heat"])

		const walk = vi.spyOn(drive, "walk")

		engine.setNotTransportStreams([code.uuid])
		engine.setNotTransportStreams([code.uuid])
		await settle()

		expect([...titles.values()].map(title => title.title)).toEqual(["Heat"])
		expect(walk).not.toHaveBeenCalled()
	})
})
