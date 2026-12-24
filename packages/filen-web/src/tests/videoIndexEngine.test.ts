import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { DirsAndFiles, UuidStr } from "@filen/sdk-rs"
import { WALK_SETTLED_REUSE_MS, WalkCoordinator } from "@/workers/walkCoordinator"
import { CLASSIFIER_VERSION, HLC_SPAN, itemKey, type ItemRec, type LibraryOverride } from "@filen/shared/videos"
import {
	CatalogCallAbandoned,
	VideoIndexEngine,
	type IndexRootConfig,
	type SnapshotStore,
	type SnapshotWatermark
} from "@/workers/videoIndex/engine"
import { SNAPSHOT_HEADER_BYTES, crc32, decodeSnapshot, readSnapshotHeader } from "@/workers/videoIndex/snapshot.logic"
import { LOOKUP_RETRY_MS, RESTORE_WALKS_MS, WALK_FLOOR_MS } from "@/workers/videoIndex/engine"
import { LibraryFiles, buildTitlesSteps, type VideoTitleView } from "@/workers/videoIndex/view.logic"
import { titleCard } from "@/features/videos/lib/homeRows.logic"
import { buildTitleWatch, buildVideoHomeIndex, homeEntries } from "@/features/videos/lib/titleWatch.logic"
import { titleHomeItems } from "@/features/videos/lib/titleDetail.logic"
import { FakeDrive, driveDir, driveEvent, driveFile, hexUuid } from "@/tests/support/videoDrive"
import { memoryCatalogStore, trackCatalogTitles } from "@/tests/support/videoIndex"
import { decodeCatalog, encodeCatalog, readCatalogHeader } from "@/workers/videoIndex/catalogFile.logic"
import { VideoCatalog, allItems, allTitles, catalogContent, type GridQuery } from "@/workers/videoIndex/catalog.logic"
import { DEFAULT_GRID_PREFS } from "@/features/videos/lib/videoGrid.logic"
import { referenceGrid, referenceHome, referenceSearch } from "@/tests/support/videoReference/compose"

let drive: FakeDrive
let latest: bigint
let snapshots: Map<string, [Uint8Array | null, Uint8Array | null]>
let watermarks: Map<string, SnapshotWatermark>
let slotReads: number
let walkGate: Promise<void>
// Holds back snapshot reads (a large root still loading).
let readGate: Promise<void>
let calls: { walks: number; lastEventIds: number; getFile: number }
let titles: Map<string, VideoTitleView>
let walkFails: number
let walkResult: (raw: DirsAndFiles) => DirsAndFiles
// The directories re-listed below a root, and what such a listing tells of them.
let dirWalks: string[]
let dirResult: (raw: DirsAndFiles) => DirsAndFiles
// Holds back those listings.
let dirGate: Promise<void>
// Shares listings of a directory as the worker does, where a test needs it.
let dirCoordinator: WalkCoordinator<DirsAndFiles> | null
let writeFailures: number
let driveRootUuid: string | null
let lastIdFails: number
let goneRoots: Set<string>
// Holds back snapshot slot writes (a large root still encoding or waiting for the lock).
let writeGate: Promise<void>
let getFileFails: number
// Holds back file lookups (a slow network).
let getFileGate: Promise<void>
// The parents the worker's directory cache holds.
let cachedParents: Map<string, string>
// Directories in the trash: what they hold is gone with them.
let trashed: Set<string>
// Directories below a trashed one that the server still lists, as its trash job hasn't reached them yet.
let listable: Set<string>
// How many of the directories above a root a walk tells of.
let toldAbove: number
let ancestorReads: number
let ancestorReadFails: number
// Holds back reads of a root's ancestors.
let ancestorGate: Promise<void>

function ancestorsOf(uuid: string): string[] {
	const out: string[] = []

	for (let parent = drive.dirs.get(uuid)?.parent; parent !== undefined; parent = drive.dirs.get(parent)?.parent) {
		out.push(parent)
	}

	return out
}

function isGone(uuid: string): boolean {
	return goneRoots.has(uuid) || [uuid, ...ancestorsOf(uuid)].some(dir => trashed.has(dir))
}

const store: SnapshotStore = {
	readSlot: async (rootUuid, slot) => {
		await readGate
		slotReads++

		return snapshots.get(rootUuid)?.[slot] ?? null
	},
	readWatermark: rootUuid => Promise.resolve(watermarks.get(rootUuid) ?? null),
	writeWatermark: (rootUuid, mark, cancelled) => {
		if (!cancelled()) {
			watermarks.set(rootUuid, mark)
		}

		return Promise.resolve()
	},
	readGenerations: rootUuid => {
		const [a, b] = snapshots.get(rootUuid) ?? [null, null]

		return Promise.resolve([
			a === null ? null : (readSnapshotHeader(a)?.generation ?? null),
			b === null ? null : (readSnapshotHeader(b)?.generation ?? null)
		])
	},
	write: async (rootUuid, slot, bytes, cancelled) => {
		await writeGate

		if (writeFailures > 0) {
			writeFailures--

			throw new Error("quota")
		}

		// As the OPFS store does under its lock: a cancelled write leaves the slot (and its file) as it was.
		if (cancelled()) {
			return
		}

		const slots = snapshots.get(rootUuid) ?? [null, null]

		slots[slot] = bytes
		snapshots.set(rootUuid, slots)
	},
	remove: rootUuid => {
		snapshots.delete(rootUuid)
		watermarks.delete(rootUuid)

		return Promise.resolve()
	}
}

// What a directory holds when its listing begins.
async function listDir(uuid: string): Promise<DirsAndFiles> {
	dirWalks.push(uuid)

	const raw = dirResult(drive.walk(uuid))

	await dirGate

	return raw
}

function engineFor(catalogStore = memoryCatalogStore(), yieldSlice = () => Promise.resolve()): VideoIndexEngine {
	const engine = new VideoIndexEngine({
		walkRoot: async uuid => {
			calls.walks++

			const raw: DirsAndFiles = drive.walk(uuid)
			const meta = drive.dirs.get(uuid)?.meta
			const gone = isGone(uuid) && !listable.has(uuid)

			await walkGate

			if (gone) {
				return { type: "gone" }
			}

			if (walkFails > 0) {
				walkFails--

				throw new Error("network")
			}

			return {
				type: "ok",
				name: meta?.type === "decoded" ? meta.data.name : "",
				raw: walkResult(raw),
				ancestors: ancestorsOf(uuid).slice(0, toldAbove)
			}
		},
		walkMark: () => dirCoordinator?.mark() ?? 0,
		cachedAncestors: uuid => {
			const out: string[] = []

			for (let parent = cachedParents.get(uuid); parent !== undefined; parent = cachedParents.get(parent)) {
				out.push(parent)
			}

			return out
		},
		readAncestors: async uuid => {
			ancestorReads++

			const chain = ancestorsOf(uuid)
			const end = chain.findIndex(dir => trashed.has(dir))
			const rootGone = goneRoots.has(uuid) || trashed.has(uuid)

			await ancestorGate

			if (ancestorReadFails > 0) {
				ancestorReadFails--

				throw new Error("network")
			}

			return rootGone ? { ancestors: [], gone: true } : { ancestors: end === -1 ? chain : chain.slice(0, end + 1), gone: end !== -1 }
		},
		walkDir: (uuid, startedAfter) => (dirCoordinator === null ? listDir(uuid) : dirCoordinator.walk(uuid, startedAfter)),
		lastDriveEventId: () => {
			calls.lastEventIds++

			if (lastIdFails > 0) {
				lastIdFails--

				return Promise.reject(new Error("offline"))
			}

			return Promise.resolve(latest)
		},
		driveRoot: () => driveRootUuid,
		getFile: async uuid => {
			calls.getFile++

			await getFileGate

			if (getFileFails > 0) {
				getFileFails--

				throw new Error("network")
			}

			return drive.files.get(uuid)
		},
		store,
		catalogStore,
		now: () => Date.now(),
		yieldSlice
	})

	engine.onSocketEvent({ type: "authSuccess" })
	trackCatalogTitles(engine, titles)

	return engine
}

async function settle(): Promise<void> {
	await vi.advanceTimersByTimeAsync(6_000)
}

function roots(...entries: [string, IndexRootConfig["type"]][]): IndexRootConfig[] {
	return entries.map(([uuid, type]) => ({ uuid, type, enabled: true }))
}

beforeEach(() => {
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] })
	drive = new FakeDrive()
	latest = 50n
	snapshots = new Map()
	watermarks = new Map()
	slotReads = 0
	walkGate = Promise.resolve()
	readGate = Promise.resolve()
	calls = { walks: 0, lastEventIds: 0, getFile: 0 }
	titles = new Map()
	walkFails = 0
	walkResult = raw => raw
	dirWalks = []
	dirResult = raw => raw
	dirGate = Promise.resolve()
	dirCoordinator = null
	writeFailures = 0
	driveRootUuid = null
	lastIdFails = 0
	goneRoots = new Set()
	writeGate = Promise.resolve()
	getFileFails = 0
	getFileGate = Promise.resolve()
	cachedParents = new Map()
	trashed = new Set()
	listable = new Set()
	toldAbove = Infinity
	ancestorReads = 0
	ancestorReadFails = 0
	ancestorGate = Promise.resolve()
})

afterEach(() => {
	vi.useRealTimers()
})

describe("library index classification", () => {
	it("merges a title found in two roots by title and year, and keeps a yearless one per root", async () => {
		const a = drive.addDir(hexUuid(), "Films")
		const b = drive.addDir(hexUuid(), "More films")

		drive.addFile(drive.addDir(a, "Heat (1995)"), "Heat (1995).mkv")
		drive.addFile(drive.addDir(b, "Heat (1995)"), "Heat (1995) - 2160p.mkv")
		drive.addFile(drive.addDir(a, "Untitled"), "Untitled.mkv")
		drive.addFile(drive.addDir(b, "Untitled"), "Untitled.mkv")

		const engine = engineFor()

		await engine.configure(roots([a, "auto"], [b, "auto"]))
		await engine.check(latest)
		await settle()

		const heat = [...titles.values()].filter(title => title.title === "Heat")

		expect(heat).toHaveLength(1)
		expect(heat[0]?.roots.sort()).toEqual([a, b].sort())
		expect([...titles.values()].filter(title => title.title === "Untitled")).toHaveLength(2)
	})

	it("honours a root's type override", async () => {
		const root = drive.addDir(hexUuid(), "Stuff")

		drive.addFile(drive.addDir(root, "Heat (1995)"), "Heat (1995).mkv")

		const engine = engineFor()

		await engine.configure(roots([root, "other"]))
		await engine.check(latest)
		await settle()

		expect([...titles.values()].map(title => title.kind)).toEqual(["other"])
	})

	it("serves a series' episodes on request, keyless", async () => {
		const root = drive.addDir(hexUuid(), "Shows")
		const season = drive.addDir(drive.addDir(root, "Show"), "Season 1")

		drive.addFile(season, "Show S01E01.mkv")
		drive.addFile(season, "Show S01E02.mkv")
		drive.addFile(season, "Show S01E02.en.srt")

		const engine = engineFor()

		await engine.configure(roots([root, "auto"]))
		await engine.check(latest)
		await settle()

		const show = [...titles.values()].find(title => title.kind === "series")
		const detail = show === undefined ? null : await engine.titleDetail(show.id)

		expect(detail?.kind).toBe("series")

		if (detail?.kind !== "series") {
			return
		}

		const episodes = detail.seasons[0]?.episodes ?? []

		expect(episodes.map(episode => episode.episode)).toEqual([1, 2])
		expect(episodes[1]?.versions[0]?.parts[0]?.subtitles.map(subtitle => subtitle.language)).toEqual(["en"])
		expect(JSON.stringify(detail)).not.toContain('"key"')
	})

	it("marks a series unsupported only when every episode is, and its card offers no Play then", async () => {
		const root = drive.addDir(hexUuid(), "Shows")
		const old = drive.addDir(drive.addDir(root, "Old Show"), "Season 1")
		const mixed = drive.addDir(drive.addDir(root, "Mixed Show"), "Season 1")

		drive.addFile(old, "Old Show S01E01.wmv")
		drive.addFile(old, "Old Show S01E02.wmv")
		drive.addFile(mixed, "Mixed Show S01E01.wmv")
		drive.addFile(mixed, "Mixed Show S01E02.mkv")

		const engine = engineFor()

		await engine.configure(roots([root, "auto"]))
		await engine.check(latest)
		await settle()

		const series = [...titles.values()].filter(title => title.kind === "series")
		const oldShow = series.find(title => title.title === "Old Show")
		const mixedShow = series.find(title => title.title === "Mixed Show")

		expect(oldShow?.unsupported).toBe(true)
		expect(mixedShow?.unsupported).toBe(false)

		if (oldShow === undefined || mixedShow === undefined) {
			throw new Error("series not classified")
		}

		const details = await Promise.all([engine.titleDetail(oldShow.id), engine.titleDetail(mixedShow.id)])
		const items = details.flatMap(detail => (detail === null ? [] : titleHomeItems(detail)))
		const index = buildVideoHomeIndex({ items, watchItems: {}, lastPlayedCeilingMs: undefined, durationOf: () => null })
		const data = { index, entries: homeEntries(index), watch: buildTitleWatch(index) }

		const oldCard = titleCard({ data, title: oldShow, shape: "poster" })
		const mixedCard = titleCard({ data, title: mixedShow, shape: "poster" })

		expect(oldCard.sublines).toEqual([{ kind: "unsupported", container: "wmv" }])
		expect(oldCard.play).toBeNull()
		expect(mixedCard.sublines.some(subline => subline.kind === "unsupported")).toBe(false)
		expect(mixedCard.play).not.toBeNull()
		// Unplayable episodes count as unwatched, but the card shows no count it could never clear.
		expect(items).toHaveLength(4)
		expect(oldCard.badge).toBeNull()
		expect(mixedCard.badge).toEqual({ kind: "unwatched", count: 2 })
	})

	it("doesn't mark a series without episodes unsupported", () => {
		const noArt = { poster: -1, backdrop: -1, logo: -1 }
		const files = new LibraryFiles({
			library: {
				classifierVersion: CLASSIFIER_VERSION,
				videos: [],
				movies: [],
				others: [],
				series: [
					{
						id: "empty",
						title: "Empty",
						sortName: "empty",
						year: 0,
						mergeKey: "",
						roots: [0],
						nfo: -1,
						art: noArt,
						seasons: [{ number: 1, dirUuid: "", nfo: -1, art: noArt, episodes: [] }],
						extras: [],
						dateAdded: 0
					}
				]
			},
			files: [],
			rootUuids: ["root"]
		})
		const steps = buildTitlesSteps(files)
		let step = steps.next()

		while (step.done !== true) {
			step = steps.next()
		}

		expect(step.value.map(title => [title.id, title.unsupported])).toEqual([["empty", false]])
	})

	it("answers calls made after a failed classification from what is held, and waits for a rerun under way", async () => {
		const flush = (): Promise<void> =>
			new Promise(resolve => {
				setImmediate(resolve)
			})
		// Holds every slice of the rerun once `slow` lets its slices run out.
		let held: Promise<void> | null = null
		let open = (): void => undefined
		const engine = engineFor(memoryCatalogStore(), () => held ?? Promise.resolve())
		const root = drive.addDir(hexUuid(), "Films")
		const grid = { source: { kind: "movies" as const }, prefs: DEFAULT_GRID_PREFS, query: "", seed: 0 }
		let armed = false

		drive.addFile(drive.addDir(root, "Heat (1995)"), "Heat (1995).mkv")
		// A correction the classification throws on, once.
		engine.setOverrides({
			get "m:heat"(): LibraryOverride {
				if (armed) {
					armed = false

					throw new Error("unhandled correction")
				}

				return {}
			}
		})
		armed = true
		await engine.configure(roots([root, "auto"]))
		await flush()

		let answered = false

		void engine.catalogGrid(grid, 0, 10).then(() => {
			answered = true
		})
		void engine.titleDetail("unknown").then(() => undefined)
		await flush()

		expect(armed).toBe(false)
		expect(answered).toBe(true)
		expect(await engine.titleDetail("unknown")).toBeNull()

		// A walk landing classifies again; its slices are held, so a call made meanwhile waits for it.
		let clock = performance.now()
		const now = vi.spyOn(performance, "now").mockImplementation(() => (clock += 50))

		held = new Promise(resolve => {
			open = resolve
		})
		await engine.check(latest)
		await flush()

		let page: Awaited<ReturnType<VideoIndexEngine["catalogGrid"]>> | null = null

		void engine.catalogGrid(grid, 0, 10).then(result => {
			page = result
		})
		await flush()

		expect(page).toBeNull()

		now.mockRestore()
		held = null
		open()
		await settle()
		await flush()

		expect(page).toMatchObject({ total: 1 })
	})
})

describe("library index art", () => {
	it("names a title's art candidates by keyless refs", async () => {
		const root = drive.addDir(hexUuid(), "Films")
		const movie = drive.addDir(root, "Heat (1995)")
		const poster = drive.addFile(movie, "poster.jpg")

		drive.addFile(movie, "Heat (1995).mkv")

		const engine = engineFor()

		await engine.configure(roots([root, "auto"]))
		await engine.check(latest)
		await settle()

		const art = await engine.titleArt([...titles.keys()][0] ?? "", "p")

		expect(art?.candidates[0]).toEqual({ source: "sidecar", file: 0 })
		expect(art?.files[0]).toEqual({ stableUuid: poster.uuid, uuid: poster.uuid, name: "poster.jpg", size: Number(poster.size) })
		expect(JSON.stringify(art)).not.toContain('"key"')
	})

	it("announces a title whose card art alone changed (a video's own thumbnail added), and persists it", async () => {
		const root = drive.addDir(hexUuid(), "Films")
		const movie = drive.addDir(root, "Heat (1995)")

		drive.addFile(movie, "Heat (1995).mkv")
		drive.addFile(movie, "poster.jpg")

		const catalogStore = memoryCatalogStore()
		const engine = engineFor(catalogStore)
		const changed: (string[] | null)[] = []

		engine.setWriter(true)
		await engine.configure(roots([root, "auto"]))
		await engine.check(latest)
		await settle()
		await engine.flush()
		engine.subscribe(update => {
			if (update.type === "catalog") {
				changed.push(update.titles)
			}
		})

		const id = [...titles.keys()][0] ?? ""
		const before = titles.get(id)
		const sidecars = async (): Promise<string[]> =>
			((await engine.titleArt(id, "s"))?.files ?? []).map(file => file.name).filter(name => name.endsWith(".jpg"))

		expect(await sidecars()).toEqual([])

		engine.onSocketEvent(driveEvent(++latest, { type: "fileNew", file: drive.addFile(movie, "Heat (1995)-thumb.jpg") }))
		await settle()
		await engine.flush()

		// The title's view fields are as they were; its card art is not, and neither is its detail
		// hash, the part's thumb being a detail field.
		const now = titles.get(id)

		expect(before).toBeDefined()
		expect({ ...now, detailHash: 0 }).toEqual({ ...before, detailHash: 0 })
		expect(now?.detailHash).not.toBe(before?.detailHash)
		expect(await sidecars()).toEqual(["Heat (1995)-thumb.jpg"])
		// After the current state a subscriber is handed at once: that title alone.
		expect(changed).toEqual([null, [id]])
		expect(catalogStore.writes).toBe(2)
	})
})

describe("library index videos", () => {
	it("lists every version and episode for the home rows and search, keyless and without requests", async () => {
		const root = drive.addDir(hexUuid(), "Library")
		const movie = drive.addDir(root, "Heat (1995)")
		const season = drive.addDir(drive.addDir(root, "Lost"), "Season 1")

		drive.addFile(movie, "Heat (1995) - 1080p.mkv")
		drive.addFile(movie, "Heat (1995) - 2160p.mkv")

		const pilot = drive.addFile(season, "Lost S01E01 - Pilot.mkv")

		drive.addFile(season, "Lost S01E02.mkv")
		drive.addFile(drive.addDir(root, "Holiday Lisbon"), "VID_0001.mp4")

		const engine = engineFor()

		await engine.configure(roots([root, "auto"]))
		await engine.check(latest)
		await settle()

		const before = { ...calls }
		const heat = [...titles.values()].find(title => title.kind === "movie")
		const lost = [...titles.values()].find(title => title.kind === "series")
		const pilotResult = (await engine.catalogSearch("pilot")).groups.find(group => group.kind === "episodes")?.cards[0]?.item
		const lisbon = (await engine.catalogSearch("lisbon")).groups.find(group => group.kind === "other")?.cards[0]

		expect(await engine.catalogMarkTargets(heat?.id ?? "", null)).toHaveLength(2)
		expect(await engine.catalogMarkTargets(lost?.id ?? "", null)).toHaveLength(2)
		expect(pilotResult).toMatchObject({ titleId: lost?.id, season: 1, episode: 1, episodeTitle: "Pilot", folder: "Season 1" })
		expect(lisbon?.title.kind).toBe("other")
		const shown = JSON.stringify([
			await engine.catalogHome({ roots: [root], now: Date.now(), heroPreviousId: null, heroSeed: 0 }),
			await engine.catalogSearch("lost")
		])

		for (const file of drive.files.values()) {
			expect(shown).not.toContain(file.meta.type === "decoded" ? file.meta.data.key : "")
		}

		const still = await engine.itemArt(lost?.id ?? "", pilot.uuid, "s")

		expect(still?.files.map(file => file.uuid)).toEqual([pilot.uuid])
		expect(calls).toEqual(before)
	})
})

describe("library index catalog notices", () => {
	it("tells of each classification's changes, including ones no title view shows", async () => {
		const root = drive.addDir(hexUuid(), "Shows")
		const season = drive.addDir(drive.addDir(root, "Lost"), "Season 1")

		drive.addFile(season, "Lost S01E01.mkv")

		const second = drive.addFile(season, "Lost S01E02 - Tabula Rasa.mkv")
		const engine = engineFor()
		const notices: { version: number; titles: string[] | null }[] = []

		engine.subscribe(update => {
			if (update.type === "catalog") {
				notices.push({ version: update.version, titles: update.titles })
			}
		})

		await engine.configure(roots([root, "auto"]))
		await engine.check(latest)
		await settle()

		const before = notices.length

		expect(notices[0]).toEqual({ version: 1, titles: null })

		// A new version of the second episode: its file rotates, the series' title view stays the same.
		const version = driveFile(season, "Lost S01E02 - Tabula Rasa.mkv", { stableUuid: second.uuid, size: 5 })

		engine.onSocketEvent(
			driveEvent(++latest, { type: "fileArchived", uuid: second.uuid, stableUUID: second.uuid, newUUID: version.uuid })
		)
		engine.onSocketEvent(driveEvent(++latest, { type: "fileNew", file: version }))
		await settle()

		expect(notices.slice(before)).toEqual([{ version: before + 1, titles: [] }])
		expect((await engine.catalogSearch("tabula")).groups[0]?.cards[0]?.item).toMatchObject({ uuid: version.uuid, size: 5 })
	})
})

describe("library index persisted catalog", () => {
	async function firstSession(root: string, catalogStore: ReturnType<typeof memoryCatalogStore>): Promise<void> {
		const first = engineFor(catalogStore)

		first.setWriter(true)
		await first.configure(roots([root, "auto"]))
		await first.check(latest)
		await settle()
		await first.flush()
	}

	it("paints a cold open from the persisted catalog while the snapshots still load, and writes nothing new after", async () => {
		const root = drive.addDir(hexUuid(), "Films")

		drive.addFile(drive.addDir(root, "Heat (1995)"), "Heat (1995).mkv")

		const catalogStore = memoryCatalogStore()

		await firstSession(root, catalogStore)

		expect(catalogStore.writes).toBe(1)

		let release = (): void => undefined

		readGate = new Promise(resolve => {
			release = resolve
		})

		const second = engineFor(catalogStore)

		second.setWriter(true)

		const configuring = second.configure(roots([root, "auto"]))
		const home = await second.catalogHome({ roots: [root], now: Date.now(), heroPreviousId: null, heroSeed: 0 })

		expect(home.rows.find(row => row.kind === "movies")?.cards.map(card => card.title.title)).toEqual(["Heat"])
		expect(second.rootStatuses()[0]?.state).toBe("loading")
		expect(calls.walks).toBe(1)

		// A card's art is looked up from the persisted catalog too, before the library is classified again.
		const heat = home.rows.find(row => row.kind === "movies")?.cards[0]?.title.id ?? ""
		const kept = await second.titleArt(heat, "p")

		release()
		await configuring
		await settle()
		await second.flush()

		expect(kept).not.toBeNull()
		expect(kept).toEqual(await second.titleArt(heat, "p"))
		// The classification behind it found the same library: nothing more is written.
		expect(catalogStore.writes).toBe(1)
		expect(second.rootStatuses()[0]?.state).toBe("ready")
	})

	it("answers from the persisted catalog and then the classification as the page's own composition would", async () => {
		const root = drive.addDir(hexUuid(), "Films")
		const heat = drive.addDir(root, "Heat (1995)")
		const season = drive.addDir(drive.addDir(root, "Lost"), "Season 1")

		drive.addFile(heat, "Heat (1995) - 1080p.mkv")
		drive.addFile(heat, "Heat (1995) - 2160p.mkv")
		drive.addFile(drive.addDir(root, "Alien (1979)"), "Alien (1979).mkv")
		drive.addFile(season, "Lost S01E01-E02 - Pilot.mkv")
		drive.addFile(season, "Lost S01E03.mkv")
		drive.addFile(drive.addDir(root, "Holiday Lisbon"), "VID_0001.mp4")

		const catalogStore = memoryCatalogStore()

		await firstSession(root, catalogStore)

		const bytes = catalogStore.slots.find(slot => slot !== null) ?? new Uint8Array(0)
		const decoded = decodeCatalog(bytes, readCatalogHeader(bytes)?.key ?? [0, 0])
		const library = {
			titles: decoded === null ? [] : allTitles(decoded.titles),
			items: decoded === null ? [] : allItems(decoded.items)
		}
		const at = Date.now() - 86_400_000
		const pilot = library.items.find(item => item.episodeEnd > item.episode)
		const version = library.items.find(item => item.label !== "")
		const records: Record<string, ItemRec> = {
			[itemKey(pilot?.stableUuid ?? "")]: {
				p: { t: at * HLC_SPAN, d: "dev", pos: 900, dur: 0, lp: at, u: pilot?.uuid ?? "", sz: pilot?.size ?? 0 }
			},
			[itemKey(version?.stableUuid ?? "")]: { w: { t: at * HLC_SPAN + 1, d: "dev", pl: true, pc: 1 } }
		}
		const facts = new Map([[pilot?.uuid ?? "", { durationSec: 2700, height: 1080 }]])
		const reference = { ...library, records, facts, lastPlayedCeilingMs: Date.now() }
		const homeQuery = { roots: [root], now: Date.now(), heroPreviousId: null, heroSeed: 0.5 }
		const gridQueries: GridQuery[] = [
			{ source: { kind: "movies" }, prefs: DEFAULT_GRID_PREFS, query: "", seed: 1 },
			{ source: { kind: "movies" }, prefs: { ...DEFAULT_GRID_PREFS, sort: "played" }, query: "", seed: 1 },
			{ source: { kind: "shows" }, prefs: { ...DEFAULT_GRID_PREFS, quality: "1080" }, query: "", seed: 1 },
			{ source: { kind: "root", uuid: root }, prefs: { ...DEFAULT_GRID_PREFS, sort: "runtime" }, query: "lo", seed: 1 }
		]
		const expectAsReference = async (engine: VideoIndexEngine): Promise<void> => {
			expect(await engine.catalogHome(homeQuery)).toEqual(referenceHome(reference, homeQuery))

			for (const query of gridQueries) {
				expect((await engine.catalogGrid(query, 0, 100)).cards).toEqual(referenceGrid(reference, query).cards)
			}

			for (const text of ["pilot", "lisbon", "heat"]) {
				expect((await engine.catalogSearch(text)).groups).toEqual(referenceSearch(reference, text))
			}
		}

		let release = (): void => undefined

		readGate = new Promise(resolve => {
			release = resolve
		})

		const second = engineFor(catalogStore)
		const configuring = second.configure(roots([root, "auto"]))

		second.setWatch({ reset: true, upserts: records, removed: [], lastPlayedCeilingMs: reference.lastPlayedCeilingMs })
		await second.setFacts({ reset: true, uuids: [...facts.keys()], durations: [2700], heights: [1080] })

		expect(pilot).toBeDefined()
		expect(version).toBeDefined()
		await expectAsReference(second)
		expect(second.rootStatuses()[0]?.state).toBe("loading")

		release()
		await configuring
		await settle()

		expect(second.rootStatuses()[0]?.state).toBe("ready")
		await expectAsReference(second)
	})

	it("rebuilds the orders when the classification places a title where the persisted catalog did not", async () => {
		const root = drive.addDir(hexUuid(), "Films")

		drive.addFile(drive.addDir(root, "Heat (1995)"), "Heat (1995).mkv")
		drive.addFile(drive.addDir(root, "Ronin (1998)"), "Ronin (1998).mkv")

		const clip = drive.addFile(root, "clip.mp4")
		const overrides = { [`s:${clip.uuid}`]: { kind: "movie" as const, title: "A Clip", year: 2001, hidden: true } }
		const catalogStore = memoryCatalogStore()
		const first = engineFor(catalogStore)

		first.setWriter(true)
		first.setOverrides(overrides)
		await first.configure(roots([root, "auto"]))
		await first.check(latest)
		await settle()
		await first.flush()

		// The persisted copy holds the hidden title elsewhere (its own orders consistent with that).
		const slot = catalogStore.slots.findIndex(bytes => bytes !== null) as 0 | 1
		const header = readCatalogHeader(catalogStore.slots[slot] ?? new Uint8Array(0))
		const decoded = header === null ? null : decodeCatalog(catalogStore.slots[slot] ?? new Uint8Array(0), header.key)
		const titles = decoded === null ? [] : allTitles(decoded.titles)
		const moved = [...titles.filter(title => title.hidden === true), ...titles.filter(title => title.hidden !== true)]

		expect(titles.findIndex(title => title.hidden === true)).toBeGreaterThan(0)

		const content = catalogContent(moved, decoded === null ? [] : allItems(decoded.items))
		// The same card art, at the titles' new places.
		const art = {
			at: (index: number, slot: "p" | "s") =>
				decoded?.art.at(
					titles.findIndex(title => title === moved[index]),
					slot
				) ?? null
		}

		catalogStore.slots[slot] = encodeCatalog({
			content: { ...content, art },
			key: header?.key ?? [0, 0],
			generation: (header?.generation ?? 0n) + 1n
		})

		const second = engineFor(catalogStore)

		second.setWriter(true)
		second.setOverrides(overrides)
		await second.configure(roots([root, "auto"]))
		await settle()
		await second.flush()

		const home = await second.catalogHome({ roots: [root], now: Date.now(), heroPreviousId: null, heroSeed: 0 })
		const shown = home.rows.flatMap(row => row.cards.map(card => card.title.title))

		expect(shown).not.toContain("A Clip")
		expect(new Set(shown)).toEqual(new Set(["Heat", "Ronin"]))
		expect(catalogStore.writes).toBe(2)
	})

	it("reads only the newest catalog slot at a cold open, and the other when that one is torn", async () => {
		const root = drive.addDir(hexUuid(), "Films")

		drive.addFile(drive.addDir(root, "Heat (1995)"), "Heat (1995).mkv")

		const catalogStore = memoryCatalogStore()

		await firstSession(root, catalogStore)

		const written = catalogStore.slots.findIndex(bytes => bytes !== null) as 0 | 1
		const intact = catalogStore.slots[written] ?? new Uint8Array(0)
		const header = readCatalogHeader(intact)

		// A newer write torn halfway in the other slot.
		const torn = encodeCatalog({
			content: catalogContent([], []),
			key: header?.key ?? [0, 0],
			generation: (header?.generation ?? 0n) + 1n
		})

		catalogStore.slots[written === 0 ? 1 : 0] = torn.slice(0, torn.length - 8)
		catalogStore.reads = 0

		const second = engineFor(catalogStore)

		void second.configure(roots([root, "auto"]))

		const home = await second.catalogHome({ roots: [root], now: Date.now(), heroPreviousId: null, heroSeed: 0 })

		expect(home.rows.some(row => row.cards.some(card => card.title.title === "Heat"))).toBe(true)
		expect(catalogStore.reads).toBe(2)

		catalogStore.slots[written === 0 ? 1 : 0] = null
		catalogStore.reads = 0

		const third = engineFor(catalogStore)

		void third.configure(roots([root, "auto"]))
		await third.catalogHome({ roots: [root], now: Date.now(), heroPreviousId: null, heroSeed: 0 })

		expect(catalogStore.reads).toBe(1)
	})

	it("persists only a catalog that classifies every configured root", async () => {
		const a = drive.addDir(hexUuid(), "Films")
		const b = drive.addDir(hexUuid(), "More films")

		drive.addFile(drive.addDir(a, "Heat (1995)"), "Heat (1995).mkv")
		drive.addFile(drive.addDir(b, "Ronin (1998)"), "Ronin (1998).mkv")

		const catalogStore = memoryCatalogStore()
		const engine = engineFor(catalogStore)

		walkFails = 1
		engine.setWriter(true)
		await engine.configure(roots([a, "auto"], [b, "auto"]))
		await engine.check(latest)
		await settle()
		await engine.flush()

		// One root's walk failed: what is held lacks it, and a cold open (keyed on both) couldn't use it.
		expect(catalogStore.writes).toBe(0)

		await Promise.all([engine.rescan(a), engine.rescan(b)])
		await settle()
		await engine.flush()

		expect(catalogStore.writes).toBe(1)

		// A later change is persisted too.
		engine.onSocketEvent(driveEvent(++latest, { type: "fileNew", file: drive.addFile(a, "Alien (1979).mkv") }))
		await settle()
		await engine.flush()

		expect(catalogStore.writes).toBe(2)
	})

	it("ignores a persisted catalog classified under other corrections, and replaces it", async () => {
		const root = drive.addDir(hexUuid(), "Films")

		drive.addFile(drive.addDir(root, "Heat (1995)"), "Heat (1995).mkv")

		const catalogStore = memoryCatalogStore()

		await firstSession(root, catalogStore)

		let release = (): void => undefined

		readGate = new Promise(resolve => {
			release = resolve
		})

		const second = engineFor(catalogStore)
		let answered = false

		second.setWriter(true)
		second.setOverrides({ [`r:${root}`]: { hidden: true } })
		void second.configure(roots([root, "auto"]))
		void second.catalogTitle("none").then(() => {
			answered = true
		})
		await vi.advanceTimersByTimeAsync(0)

		expect(answered).toBe(false)

		release()
		await settle()
		await second.flush()

		expect(answered).toBe(true)
		expect(catalogStore.writes).toBe(2)
	})
})

describe("library index lifecycle", () => {
	it("applies events that land during a walk over its result", async () => {
		const root = drive.addDir(hexUuid(), "Films")
		const heat = drive.addFile(drive.addDir(root, "Heat (1995)"), "Heat (1995).mkv")
		let release = (): void => undefined

		walkGate = new Promise(resolve => {
			release = resolve
		})

		const engine = engineFor()

		await engine.configure(roots([root, "auto"]))

		const checking = engine.check(latest)

		// The walk read the tree before this trash; the event arrives while it is still out.
		engine.onSocketEvent(driveEvent(++latest, { type: "fileTrash", uuid: heat.uuid, stableUUID: heat.uuid, newUUID: undefined }))
		release()
		await checking
		await settle()

		expect(titles.size).toBe(0)
		expect(engine.rootStatuses()[0]).toMatchObject({ current: true, state: "ready" })
	})

	it("checks once after a reconnect and walks only when something was missed", async () => {
		const root = drive.addDir(hexUuid(), "Films")

		drive.addFile(drive.addDir(root, "Heat (1995)"), "Heat (1995).mkv")

		const engine = engineFor()

		await engine.configure(roots([root, "auto"]))
		await engine.check(latest)
		await settle()
		calls = { walks: 0, lastEventIds: 0, getFile: 0 }

		engine.onSocketEvent({ type: "reconnecting" })
		engine.onSocketEvent({ type: "authSuccess" })
		await settle()

		expect(calls).toEqual({ walks: 0, lastEventIds: 1, getFile: 0 })
		expect(engine.rootStatuses()[0]?.current).toBe(true)
	})

	it("needs no walk when the events delivered since the snapshot loaded cover the gap", async () => {
		const root = drive.addDir(hexUuid(), "Films")

		drive.addFile(drive.addDir(root, "Heat (1995)"), "Heat (1995).mkv")

		const first = engineFor()

		first.setWriter(true)
		await first.configure(roots([root, "auto"]))
		await first.check(latest)
		await first.flush()

		const second = engineFor()

		await second.configure(roots([root, "auto"]))
		calls = { walks: 0, lastEventIds: 0, getFile: 0 }

		const ronin = drive.addFile(root, "Ronin (1998).mkv")

		second.onSocketEvent(driveEvent(++latest, { type: "trashEmpty" }))
		second.onSocketEvent(driveEvent(++latest, { type: "fileNew", file: ronin }))
		await second.check(latest)
		await settle()

		expect(calls.walks).toBe(0)
		expect(second.rootStatuses()[0]?.current).toBe(true)
		expect([...titles.values()].map(title => title.title).sort()).toEqual(["Heat", "Ronin"])
	})

	it("doesn't replay an event held from before a drop over a walk that already reflects a later one", async () => {
		const root = drive.addDir(hexUuid(), "Films")

		drive.addFile(drive.addDir(root, "Heat (1995)"), "Heat (1995).mkv")

		const first = engineFor()

		first.setWriter(true)
		await first.configure(roots([root, "auto"]))
		await first.check(latest)
		await first.flush()
		// Past the walk floor, so the check's walk runs rather than giving up on the held events.
		await vi.advanceTimersByTimeAsync(WALK_FLOOR_MS + 1_000)

		const second = engineFor()

		await second.configure(roots([root, "auto"]))

		// Held while the loaded root is unchecked; the socket then drops, and its trash is never delivered.
		const ronin = drive.addFile(root, "Ronin (1998).mkv")

		second.onSocketEvent(driveEvent(++latest, { type: "fileNew", file: ronin }))
		second.onSocketEvent({ type: "reconnecting" })
		drive.files.delete(ronin.uuid)
		latest += 5n
		second.onSocketEvent(driveEvent(++latest, { type: "trashEmpty" }))
		await second.check(latest)
		await settle()

		expect([...titles.values()].map(title => title.title)).toEqual(["Heat"])
		expect(second.rootStatuses()[0]?.current).toBe(true)
	})

	it("applies an event up to the watermark delivered after the walk's listing was taken", async () => {
		const root = drive.addDir(hexUuid(), "Films")

		drive.addFile(drive.addDir(root, "Heat (1995)"), "Heat (1995).mkv")

		const first = engineFor()

		first.setWriter(true)
		await first.configure(roots([root, "auto"]))
		await first.check(latest)
		await first.flush()
		await vi.advanceTimersByTimeAsync(WALK_FLOOR_MS + 1_000)

		const second = engineFor()

		await second.configure(roots([root, "auto"]))

		let release = (): void => undefined

		walkGate = new Promise(resolve => {
			release = resolve
		})

		// The drive's latest id already covers the file, but the listing (shared, begun earlier) read the tree before
		// it; its event reaches the socket only after the listing was taken.
		const ronin = drive.addFile(root, "Ronin (1998).mkv")

		drive.files.delete(ronin.uuid)
		latest++
		calls = { walks: 0, lastEventIds: 0, getFile: 0 }

		const checking = second.check()

		await vi.advanceTimersByTimeAsync(0)
		expect(calls.walks).toBe(1)

		drive.files.set(ronin.uuid, ronin)
		second.onSocketEvent(driveEvent(latest, { type: "fileNew", file: ronin }))
		release()
		await checking
		await settle()

		expect([...titles.values()].map(title => title.title).sort()).toEqual(["Heat", "Ronin"])
		expect(second.rootStatuses()[0]?.current).toBe(true)
	})

	it("rebuilds a playable file for a live indexed video only", async () => {
		const root = drive.addDir(hexUuid(), "Films")
		const heat = drive.addFile(drive.addDir(root, "Heat (1995)"), "Heat (1995).mkv", { key: "b".repeat(64) })
		const engine = engineFor()

		await engine.configure(roots([root, "auto"]))
		await engine.check(latest)

		const [file] = await engine.playableFiles([heat.uuid])

		expect(file).toMatchObject({ uuid: heat.uuid, stableUUID: heat.uuid, parent: heat.parent, size: heat.size, chunks: heat.chunks })
		expect(file?.meta).toEqual(heat.meta)

		engine.onSocketEvent(driveEvent(++latest, { type: "fileTrash", uuid: heat.uuid, stableUUID: heat.uuid, newUUID: undefined }))

		expect(await engine.playableFiles([heat.uuid])).toEqual([])
	})

	it("writes snapshots only as the leader, alternating slots with rising generations", async () => {
		const root = drive.addDir(hexUuid(), "Films")
		const engine = engineFor()

		drive.addFile(drive.addDir(root, "Heat (1995)"), "Heat (1995).mkv")

		await engine.configure(roots([root, "auto"]))
		await engine.check(latest)
		await vi.advanceTimersByTimeAsync(120_000)

		expect(snapshots.has(root)).toBe(false)

		engine.setWriter(true)
		await vi.advanceTimersByTimeAsync(120_000)

		expect(snapshots.get(root)?.map(slot => (slot === null ? null : readSnapshotHeader(slot)?.generation))).toEqual([1n, null])

		engine.onSocketEvent(driveEvent(++latest, { type: "fileNew", file: drive.addFile(root, "Ronin (1998).mkv") }))
		await engine.flush()

		expect(snapshots.get(root)?.map(slot => (slot === null ? null : readSnapshotHeader(slot)?.generation))).toEqual([1n, 2n])
	})

	it("keeps a root that went missing, flagged", async () => {
		const root = drive.addDir(hexUuid(), "Films")
		const engine = engineFor()

		drive.addFile(drive.addDir(root, "Heat (1995)"), "Heat (1995).mkv")

		await engine.configure(roots([root, "auto"]))
		await engine.check(latest)
		await settle()

		engine.onSocketEvent(
			driveEvent(++latest, { type: "folderTrash", parent: hexUuid(), uuid: root as `${string}-${string}-${string}-${string}` })
		)
		await settle()

		expect(engine.rootStatuses()[0]?.state).toBe("missing")
		expect(titles.size).toBe(1)
	})
})

// A root with one movie, indexed and current.
async function indexedRoot(engine: VideoIndexEngine): Promise<string> {
	const root = drive.addDir(hexUuid(), "Films")

	drive.addFile(drive.addDir(root, "Heat (1995)"), "Heat (1995).mkv")

	await engine.configure(roots([root, "auto"]))
	await engine.check(latest)
	await settle()
	calls = { walks: 0, lastEventIds: 0, getFile: 0 }

	return root
}

describe("library index recovery", () => {
	it("walks a root whose snapshot was written by another classifier, whatever the floor", async () => {
		const first = engineFor()

		first.setWriter(true)

		const root = await indexedRoot(first)

		await first.flush()

		const slot = snapshots.get(root)?.[0]

		if (slot === null || slot === undefined) {
			throw new Error("no snapshot written")
		}

		// The classifier version sits outside the CRC; the kinds signature inside it.
		new DataView(slot.buffer).setUint16(6, 0, true)

		const second = engineFor()

		await second.configure(roots([root, "auto"]))
		await second.check(latest)

		expect(calls.walks).toBe(1)

		new DataView(slot.buffer).setUint16(6, CLASSIFIER_VERSION, true)
		new DataView(slot.buffer).setUint32(92, 1, true)
		new DataView(slot.buffer).setUint32(12, crc32(slot.subarray(16)), true)
		snapshots.set(root, [slot, null])

		const third = engineFor()

		await third.configure(roots([root, "auto"]))
		await third.check(latest)

		expect(calls.walks).toBe(2)
		expect(slot.length).toBeGreaterThan(SNAPSHOT_HEADER_BYTES)
	})

	it("a whole-drive delete empties the index at once and walks whatever the floor", async () => {
		const engine = engineFor()
		const root = await indexedRoot(engine)

		expect(titles.size).toBe(1)

		// The walk it starts doesn't come back during the test: the index is empty before it does.
		walkGate = new Promise(() => undefined)
		drive.dirs.set(root, driveDir(hexUuid(), "Films", root as `${string}-${string}-${string}-${string}`))
		engine.onSocketEvent(driveEvent(++latest, { type: "deleteAll" }))
		await settle()

		expect(calls.walks).toBe(1)
		expect(titles.size).toBe(0)
	})

	it("more directories moved in than are re-listed one by one walk the root, whatever the floor", async () => {
		const engine = engineFor()
		const root = await indexedRoot(engine)

		for (let i = 0; i < 9; i++) {
			const dir = driveDir(root, `Incoming ${String(i)}`)

			drive.dirs.set(dir.uuid, dir)
			engine.onSocketEvent(driveEvent(++latest, { type: "folderMove", dir }))
		}

		await settle()

		expect(calls.walks).toBe(1)
	})

	it("doesn't take the last event id from before a drop for a watermark", async () => {
		const engine = engineFor()
		const root = drive.addDir(hexUuid(), "Films")

		engine.onSocketEvent(driveEvent(60n, { type: "trashEmpty" }))
		engine.onSocketEvent({ type: "reconnecting" })
		engine.onSocketEvent({ type: "authSuccess" })
		await engine.configure(roots([root, "auto"]))
		await engine.rescan(root)

		expect(calls.lastEventIds).toBe(1)
	})

	it("writes a watermark-only change alone when the page goes away, never re-encoding the snapshot", async () => {
		const engine = engineFor()

		engine.setWriter(true)

		const root = await indexedRoot(engine)

		await vi.advanceTimersByTimeAsync(120_000)

		const generations = (): (bigint | null | undefined)[] =>
			snapshots.get(root)?.map(slot => (slot === null ? null : readSnapshotHeader(slot)?.generation)) ?? []

		expect(generations()).toEqual([1n, null])

		engine.onSocketEvent(driveEvent(++latest, { type: "trashEmpty" }))
		await vi.advanceTimersByTimeAsync(120_000)

		expect(watermarks.has(root)).toBe(false)

		await engine.flush()

		expect(generations()).toEqual([1n, null])
		expect(watermarks.get(root)).toMatchObject({ generation: 1n, watermark: latest })

		// The next session starts from it: no walk for what the events already covered.
		const second = engineFor()

		await second.configure(roots([root, "auto"]))
		await second.check(latest)

		expect(calls.walks).toBe(0)
		expect(second.rootStatuses()[0]?.current).toBe(true)

		// A content write supersedes the watermark kept apart.
		engine.onSocketEvent(driveEvent(++latest, { type: "fileNew", file: drive.addFile(root, "Ronin (1998).mkv") }))
		await engine.flush()

		expect(generations()).toEqual([1n, 2n])
	})

	it("loads only the newest snapshot slot, and the other when that one is torn", async () => {
		const first = engineFor()

		first.setWriter(true)

		const root = await indexedRoot(first)

		await first.flush()
		first.onSocketEvent(driveEvent(++latest, { type: "fileNew", file: drive.addFile(root, "Ronin (1998).mkv") }))
		await first.flush()

		expect(snapshots.get(root)?.map(slot => (slot === null ? null : readSnapshotHeader(slot)?.generation))).toEqual([1n, 2n])

		slotReads = 0
		await engineFor().configure(roots([root, "auto"]))

		expect(slotReads).toBe(1)

		const newest = snapshots.get(root)?.[1]

		if (newest !== null && newest !== undefined) {
			newest.set([(newest.at(-1) ?? 0) ^ 0xff], newest.length - 1)
		}

		await settle()
		slotReads = 0
		titles.clear()

		const second = engineFor()

		await second.configure(roots([root, "auto"]))
		await settle()

		expect(slotReads).toBe(2)
		expect(second.rootStatuses()[0]?.state).toBe("ready")
		expect([...titles.values()].map(title => title.title)).toEqual(["Heat"])
	})

	it("keeps a walk that landed while the snapshot still loaded, and walks no root whose snapshot is loading", async () => {
		const first = engineFor()

		first.setWriter(true)

		const root = await indexedRoot(first)

		await first.flush()

		let release = (): void => undefined

		readGate = new Promise(resolve => {
			release = resolve
		})

		const second = engineFor()
		const configuring = second.configure(roots([root, "auto"]))

		await vi.advanceTimersByTimeAsync(0)

		expect(second.needsCheck()).toBe(false)

		await second.check(latest)

		expect(calls.walks).toBe(0)

		// A rescan walks now; the snapshot landing after it doesn't replace its result.
		drive.addFile(drive.addDir(root, "Alien (1979)"), "Alien (1979).mkv")
		await second.rescan(root)
		release()
		await configuring
		await settle()

		expect([...titles.values()].map(title => title.title).sort()).toEqual(["Alien", "Heat"])
	})

	it("doesn't check a root found gone before it was ever walked again, until it is restored", async () => {
		const engine = engineFor()
		const root = drive.addDir(hexUuid(), "Films")

		goneRoots.add(root)
		await engine.configure(roots([root, "auto"]))
		await engine.check(latest)

		expect(engine.rootStatuses()[0]?.state).toBe("missing")
		expect(calls.walks).toBe(1)

		await engine.configure(roots([root, "auto"]))

		expect(engine.needsCheck()).toBe(false)

		await engine.check(latest)

		expect(calls.walks).toBe(1)

		goneRoots.delete(root)
		drive.addFile(drive.addDir(root, "Heat (1995)"), "Heat (1995).mkv")
		engine.onSocketEvent(
			driveEvent(++latest, {
				type: "folderRestore",
				dir: driveDir(hexUuid(), "Films", root as `${string}-${string}-${string}-${string}`)
			})
		)
		await settle()

		expect(calls.walks).toBe(2)
		expect(engine.rootStatuses()[0]?.state).toBe("ready")
	})

	it("stops writing after repeated failures instead of retrying for the session", async () => {
		const engine = engineFor()

		writeFailures = 10
		engine.setWriter(true)

		const root = await indexedRoot(engine)

		for (let i = 0; i < 6; i++) {
			drive.addFile(root, `Clip ${String(i)} (2001).mkv`)
			engine.onSocketEvent(
				driveEvent(++latest, { type: "fileNew", file: [...drive.files.values()].at(-1) ?? driveFile(root, "x.mkv") })
			)
			await vi.advanceTimersByTimeAsync(120_000)
		}

		await engine.flush()

		expect(writeFailures).toBe(7)
	})

	it("looks up a renamed file only when no root knows it", async () => {
		const engine = engineFor()
		const a = drive.addDir(hexUuid(), "Films")
		const b = drive.addDir(hexUuid(), "Shows")
		const known = drive.addFile(a, "heat.part")

		drive.addFile(a, "Ronin (1998).mkv")
		await engine.configure(roots([a, "auto"], [b, "auto"]))
		await engine.check(latest)
		await settle()

		const rename = (uuid: string, name: string) => {
			engine.onSocketEvent(
				driveEvent(++latest, {
					type: "fileMetadataChanged",
					uuid: uuid as `${string}-${string}-${string}-${string}`,
					metadata: { type: "decoded", data: { name, mime: "", modified: 0n, size: 2_000_000_000n, key: "k", version: 3 } }
				})
			)
		}
		const ronin = [...drive.files.values()].find(file => file.meta.type === "decoded" && file.meta.data.name.startsWith("Ronin"))

		calls.getFile = 0
		rename(ronin?.uuid ?? "", "Ronin.1998.mkv")
		await settle()

		expect(calls.getFile).toBe(0)

		rename(known.uuid, "Heat (1995).mkv")
		await settle()

		expect(calls.getFile).toBe(1)
	})

	it("a trashed directory above the root takes the root away", async () => {
		const engine = engineFor()
		const parent = drive.addDir(hexUuid(), "Media")
		const root = drive.addDir(parent, "Films")

		drive.addFile(drive.addDir(root, "Heat (1995)"), "Heat (1995).mkv")
		await engine.configure(roots([root, "auto"]))
		await engine.check(latest)
		await settle()

		engine.onSocketEvent(
			driveEvent(++latest, { type: "folderTrash", parent: hexUuid(), uuid: parent as `${string}-${string}-${string}-${string}` })
		)

		expect(engine.rootStatuses()[0]?.state).toBe("missing")
	})

	it("walks a root again once the floor passes when a walk came back partial", async () => {
		const engine = engineFor()

		walkResult = raw => ({ ...raw, files: [...raw.files, driveFile(hexUuid(), "Orphan.mkv")] })

		const root = await indexedRoot(engine)

		walkResult = raw => raw

		expect(engine.rootStatuses().find(status => status.uuid === root)?.current).toBe(false)

		await vi.advanceTimersByTimeAsync(WALK_FLOOR_MS + 1_000)

		expect(calls.walks).toBe(1)
		expect(engine.rootStatuses()[0]?.current).toBe(true)
	})
})

// The stored snapshot with the highest generation, decoded.
function newestSnapshot(root: string): ReturnType<typeof decodeSnapshot> {
	const slots = (snapshots.get(root) ?? [null, null]).filter(slot => slot !== null)
	const newest = slots.sort((a, b) => Number((readSnapshotHeader(b)?.generation ?? 0n) - (readSnapshotHeader(a)?.generation ?? 0n)))[0]

	return newest === undefined ? null : decodeSnapshot(newest, root)
}

function generationsOf(root: string): (bigint | null | undefined)[] {
	return snapshots.get(root)?.map(slot => (slot === null ? null : readSnapshotHeader(slot)?.generation)) ?? []
}

// Moves a directory holding one movie from outside into `root`, as another device would.
function moveMovieIn(engine: VideoIndexEngine, root: string): void {
	const outside = drive.addDir(hexUuid(), "Ronin (1998)")

	drive.addFile(outside, "Ronin (1998).mkv")

	const dir = drive.dirs.get(outside)

	if (dir === undefined) {
		throw new Error("no directory")
	}

	const moved = { ...dir, parent: root as typeof dir.parent }

	drive.dirs.set(outside, moved)
	engine.onSocketEvent(driveEvent(++latest, { type: "folderMove", dir: moved }))
}

const DRIVE_ROOT = hexUuid()

function gate(): { held: Promise<void>; release: () => void } {
	let release = (): void => undefined
	const held = new Promise<void>(resolve => {
		release = resolve
	})

	return {
		held,
		release: () => {
			release()
		}
	}
}

// What another device does to a directory, and its event.
function trashDir(engine: VideoIndexEngine, uuid: string): void {
	trashed.add(uuid)
	engine.onSocketEvent(driveEvent(++latest, { type: "folderTrash", parent: hexUuid(), uuid: uuid as UuidStr }))
}

function restoreDir(engine: VideoIndexEngine, uuid: string): void {
	const dir = drive.dirs.get(uuid)

	if (dir === undefined) {
		throw new Error("no directory")
	}

	trashed.delete(uuid)
	engine.onSocketEvent(driveEvent(++latest, { type: "folderRestore", dir }))
}

function moveDir(engine: VideoIndexEngine, uuid: string, parent: string): void {
	const dir = drive.dirs.get(uuid)

	if (dir === undefined) {
		throw new Error("no directory")
	}

	const moved = { ...dir, parent: parent as UuidStr }

	drive.dirs.set(uuid, moved)
	engine.onSocketEvent(driveEvent(++latest, { type: "folderMove", dir: moved }))
}

// Media in the drive root, holding the library directory Films with one movie.
function addFilms(): { media: string; films: string } {
	driveRootUuid = DRIVE_ROOT

	const media = drive.addDir(DRIVE_ROOT, "Media")
	const films = drive.addDir(media, "Films")

	drive.addFile(drive.addDir(films, "Heat (1995)"), "Heat (1995).mkv")

	return { media, films }
}

// Moves `media` below a directory that the walks of what it holds don't tell of, as where nothing above was ever listed.
function putBelowUntold(media: string): string {
	const top = drive.addDir(DRIVE_ROOT, "Top")
	const dir = drive.dirs.get(media)

	if (dir === undefined) {
		throw new Error("no directory")
	}

	drive.dirs.set(media, { ...dir, parent: top as UuidStr })
	toldAbove = 1

	return top
}

function resetCalls(): void {
	calls = { walks: 0, lastEventIds: 0, getFile: 0 }
	ancestorReads = 0
}

async function open(films: string): Promise<VideoIndexEngine> {
	const engine = engineFor()

	engine.setWriter(true)
	await engine.configure(roots([films, "auto"]))
	await engine.check(latest)
	await settle()

	return engine
}

// Films indexed in an earlier session and opened again: current from its snapshot, with nothing walked.
async function reopened(): Promise<{ engine: VideoIndexEngine; media: string; films: string }> {
	const { media, films } = addFilms()

	await (await open(films)).flush()
	resetCalls()

	const engine = await open(films)

	expect(calls.walks).toBe(0)
	expect(engine.rootStatuses()[0]).toMatchObject({ state: "ready", current: true })

	return { engine, media, films }
}

describe("library index directories above a root", () => {
	it("a root moved out of a directory stays when that one is trashed, and goes with its new one", async () => {
		const { media, films } = addFilms()
		const engine = await open(films)
		const other = drive.addDir(DRIVE_ROOT, "Other")

		// What the directory cache holds is older than the event.
		cachedParents.set(films, media)
		cachedParents.set(other, DRIVE_ROOT)
		moveDir(engine, films, other)
		trashDir(engine, media)

		expect(engine.rootStatuses()[0]).toMatchObject({ state: "ready", moved: true })

		trashDir(engine, other)

		expect(engine.rootStatuses()[0]?.state).toBe("missing")
		expect(ancestorReads).toBe(0)
	})

	it("follows a directory above the root to its new place", async () => {
		const { media, films } = addFilms()
		const old = drive.addDir(DRIVE_ROOT, "Old")
		const other = drive.addDir(DRIVE_ROOT, "Other")

		drive.dirs.set(media, driveDir(old, "Media", media as UuidStr))
		cachedParents.set(other, DRIVE_ROOT)

		const engine = await open(films)

		moveDir(engine, media, other)
		trashDir(engine, old)

		expect(engine.rootStatuses()[0]?.state).toBe("ready")

		trashDir(engine, other)

		expect(engine.rootStatuses()[0]?.state).toBe("missing")
		expect(ancestorReads).toBe(0)
	})

	it("reads what lies above a root opened from its snapshot once, at the first directory trashed", async () => {
		const { engine, media } = await reopened()

		trashDir(engine, drive.addDir(DRIVE_ROOT, "Unrelated"))
		await settle()

		expect(engine.rootStatuses()[0]?.state).toBe("ready")

		trashDir(engine, drive.addDir(DRIVE_ROOT, "Another"))
		await settle()
		trashDir(engine, media)

		expect(engine.rootStatuses()[0]?.state).toBe("missing")
		expect(ancestorReads).toBe(1)

		await settle()
		restoreDir(engine, media)
		await settle()

		expect(engine.rootStatuses()[0]?.state).toBe("ready")
		expect(calls.walks).toBe(1)
	})

	it("notices the trash that made it read them", async () => {
		const { engine, media } = await reopened()

		trashDir(engine, media)
		await settle()

		expect(engine.rootStatuses()[0]?.state).toBe("missing")
		expect(ancestorReads).toBe(1)
	})

	it("reads nothing when the directory cache reaches the drive root", async () => {
		const { engine, media, films } = await reopened()

		cachedParents.set(films, media)
		cachedParents.set(media, DRIVE_ROOT)
		trashDir(engine, drive.addDir(DRIVE_ROOT, "Unrelated"))
		await settle()
		expect(engine.rootStatuses()[0]?.state).toBe("ready")

		trashDir(engine, media)

		expect(engine.rootStatuses()[0]?.state).toBe("missing")
		expect(ancestorReads).toBe(0)
	})

	it("follows what happens while they are read", async () => {
		const { engine, media } = await reopened()
		const { held, release } = gate()

		ancestorGate = held
		trashDir(engine, media)
		restoreDir(engine, media)
		release()
		await settle()

		expect(engine.rootStatuses()[0]).toMatchObject({ state: "ready", current: true })
		expect(ancestorReads).toBe(1)
	})

	it("walks the root once the floor passes when they can't be read", async () => {
		const { engine, media } = await reopened()

		ancestorReadFails = 1
		trashDir(engine, media)
		await settle()
		expect(calls.walks).toBe(0)

		await vi.advanceTimersByTimeAsync(WALK_FLOOR_MS + 1_000)

		expect(engine.rootStatuses()[0]?.state).toBe("missing")
		expect(calls.walks).toBe(1)
	})

	it("reads nothing for a library that is the whole drive", async () => {
		driveRootUuid = DRIVE_ROOT
		drive.addFile(drive.addDir(DRIVE_ROOT, "Heat (1995)"), "Heat (1995).mkv")

		const engine = await open(DRIVE_ROOT)

		trashDir(engine, hexUuid())
		await settle()

		expect(engine.rootStatuses()[0]?.state).toBe("ready")
		expect(ancestorReads).toBe(0)
	})

	it("brings back a root a walk found gone when a directory above it is restored", async () => {
		const { engine, media, films } = await reopened()

		trashed.add(media)
		await engine.rescan(films)
		expect(engine.rootStatuses()[0]?.state).toBe("missing")

		// Not the one: the root is found still gone.
		restoreDir(engine, drive.addDir(DRIVE_ROOT, "Unrelated"))
		await settle()
		expect(engine.rootStatuses()[0]?.state).toBe("missing")

		restoreDir(engine, media)
		await settle()

		expect(engine.rootStatuses()[0]).toMatchObject({ state: "ready", current: true })
	})

	it("brings back a root never walked, also when the restore lands while the walk that finds it gone is out", async () => {
		const { media, films } = addFilms()

		trashed.add(media)

		const engine = await open(films)

		expect(engine.rootStatuses()[0]?.state).toBe("missing")

		const { held, release } = gate()

		// A move that may have brought it back has it looked for, which finds the parent still trashed.
		ancestorGate = held
		resetCalls()
		moveDir(engine, drive.addDir(DRIVE_ROOT, "Unrelated"), DRIVE_ROOT)
		await settle()
		expect(ancestorReads).toBe(1)

		restoreDir(engine, media)
		release()
		await settle()

		expect(engine.rootStatuses()[0]?.state).toBe("ready")
	})

	it("keeps a root missing while its parent is in the trash, although the server still lists it", async () => {
		const { engine, media, films } = await reopened()

		listable.add(films)
		trashDir(engine, media)
		await settle()
		expect(engine.rootStatuses()[0]?.state).toBe("missing")

		moveDir(engine, drive.addDir(DRIVE_ROOT, "Unrelated"), DRIVE_ROOT)
		await settle()

		expect(engine.rootStatuses()[0]?.state).toBe("missing")
		expect(calls.walks).toBe(0)
	})

	it.each([
		["indexed", false],
		["never walked", true]
	] as const)("looks for a missing root (%s) once per burst of directories moved elsewhere", async (_label, first) => {
		const { media, films } = addFilms()

		if (first) {
			trashed.add(media)
		}

		const engine = await open(films)

		if (!first) {
			trashed.add(films)
			await engine.rescan(films)
		}

		expect(engine.rootStatuses()[0]?.state).toBe("missing")
		resetCalls()

		for (let i = 0; i < 100; i++) {
			moveDir(engine, drive.addDir(DRIVE_ROOT, `Moved ${i.toString()}`), DRIVE_ROOT)
			await vi.advanceTimersByTimeAsync(50)
		}

		await settle()

		expect(engine.rootStatuses()[0]?.state).toBe("missing")
		expect(calls.walks).toBe(0)
		expect(ancestorReads).toBe(1)
	})

	it.each([
		["known", 1],
		["unknown", 0]
	] as const)(
		"finds a root the server takes out of the trash only after the restore of its parent (%s to be above it)",
		async (_label, known) => {
			const { engine, media, films } = await reopened()

			if (known === 0) {
				trashed.add(media)
				goneRoots.add(films)
				await engine.rescan(films)
			} else {
				trashDir(engine, media)
				await settle()
				goneRoots.add(films)
			}

			expect(engine.rootStatuses()[0]?.state).toBe("missing")

			restoreDir(engine, media)
			await settle()
			expect(engine.rootStatuses()[0]?.state).toBe("missing")

			goneRoots.delete(films)
			await vi.advanceTimersByTimeAsync(RESTORE_WALKS_MS[0])

			expect(engine.rootStatuses()[0]).toMatchObject({ state: "ready", current: true })
			expect(titles.size).toBe(1)
		}
	)

	it("walks a restored root again until what it held is back, and no longer", async () => {
		const { engine, films } = await reopened()

		trashDir(engine, films)
		await settle()
		walkResult = raw => ({ dirs: raw.dirs, files: [] })
		restoreDir(engine, films)
		await settle()
		expect(calls.walks).toBe(1)
		expect(titles.size).toBe(0)

		// Not vouched for while it is waited for.
		await engine.flush()
		expect(watermarks.get(films)?.watermark ?? null).toBeNull()

		walkResult = raw => raw
		await vi.advanceTimersByTimeAsync(RESTORE_WALKS_MS[0])
		expect(engine.rootStatuses()[0]).toMatchObject({ state: "ready", current: true })
		expect(titles.size).toBe(1)

		await vi.advanceTimersByTimeAsync(2 * RESTORE_WALKS_MS[1])
		expect(calls.walks).toBe(2)
	})

	it("walks a restored root that stays smaller once more after the floor, and no longer", async () => {
		const { engine, films } = await reopened()

		trashDir(engine, films)
		await settle()
		walkResult = raw => ({ dirs: raw.dirs, files: [] })
		restoreDir(engine, films)
		await vi.advanceTimersByTimeAsync(WALK_FLOOR_MS - 1_000)

		expect(calls.walks).toBe(1 + RESTORE_WALKS_MS.length)
		expect(engine.rootStatuses()[0]).toMatchObject({ state: "ready", current: true })

		// Not vouched for before that walk.
		await engine.flush()
		expect(newestSnapshot(films)?.header.watermark ?? null).toBeNull()
		expect(watermarks.get(films)?.watermark ?? null).toBeNull()

		await vi.advanceTimersByTimeAsync(3 * WALK_FLOOR_MS)
		expect(calls.walks).toBe(2 + RESTORE_WALKS_MS.length)

		await engine.flush()
		expect(watermarks.get(films)?.watermark ?? newestSnapshot(films)?.header.watermark).toBe(latest)
	})

	it.each(["still in the trash", "listed without its files"] as const)(
		"finds a restored root the server is through with only after the last walk (%s until then)",
		async until => {
			const { engine, media, films } = await reopened()

			trashDir(engine, media)
			await settle()

			if (until === "still in the trash") {
				goneRoots.add(films)
			} else {
				walkResult = raw => ({ dirs: raw.dirs, files: [] })
			}

			restoreDir(engine, media)
			await vi.advanceTimersByTimeAsync(RESTORE_WALKS_MS[1] + 10_000)
			expect(engine.rootStatuses()[0]?.state).toBe(until === "still in the trash" ? "missing" : "ready")
			// What a missing root held is kept.
			expect(titles.size).toBe(until === "still in the trash" ? 1 : 0)

			goneRoots.delete(films)
			walkResult = raw => raw
			await vi.advanceTimersByTimeAsync(WALK_FLOOR_MS + 1_000)

			expect(engine.rootStatuses()[0]).toMatchObject({ state: "ready", current: true })
			expect(titles.size).toBe(1)
		}
	)

	it("waits for the socket before it looks for a missing root", async () => {
		const { engine, media, films } = await reopened()

		trashed.add(media)
		await engine.rescan(films)
		restoreDir(engine, media)
		engine.onSocketEvent({ type: "reconnecting" })
		resetCalls()
		await settle()
		expect(ancestorReads).toBe(0)

		engine.onSocketEvent({ type: "authSuccess" })
		await settle()

		expect(engine.rootStatuses()[0]).toMatchObject({ state: "ready", current: true })
	})

	it("walks a missing root that is moved", async () => {
		const { engine, media, films } = await reopened()

		trashed.add(media)
		await engine.rescan(films)
		expect(engine.rootStatuses()[0]?.state).toBe("missing")

		moveDir(engine, films, DRIVE_ROOT)
		await settle()

		expect(engine.rootStatuses()[0]).toMatchObject({ state: "ready", current: true })
	})
})

describe("library index directories restored inside a root", () => {
	const nothing = (): DirsAndFiles => ({ dirs: [], files: [] })
	const oneFile = (raw: DirsAndFiles): DirsAndFiles => ({ dirs: raw.dirs, files: raw.files.slice(0, 1) })
	const without =
		(dirUuid: string) =>
		(raw: DirsAndFiles): DirsAndFiles => ({
			dirs: raw.dirs.filter(dir => dir.type !== "normal" || dir.uuid !== dirUuid),
			files: raw.files.filter(file => file.parent !== dirUuid)
		})

	function dirNamed(name: string): string {
		const dir = [...drive.dirs.values()].find(({ meta }) => meta.type === "decoded" && meta.data.name === name)

		if (dir === undefined) {
			throw new Error("no directory")
		}

		return dir.uuid
	}

	// Films opened again from its snapshot, with a directory of three movies in directories of their own.
	async function withPack(): Promise<{ engine: VideoIndexEngine; films: string; pack: string }> {
		const { films } = addFilms()
		const pack = drive.addDir(films, "Pack")

		for (const name of ["Ronin (1998)", "Alien (1979)", "Tenet (2020)"]) {
			drive.addFile(drive.addDir(pack, name), `${name}.mkv`)
		}

		await (await open(films)).flush()
		resetCalls()

		const engine = await open(films)

		expect(titles.size).toBe(4)

		return { engine, films, pack }
	}

	// The watermark the next session would read.
	function storedWatermark(root: string): bigint | null | undefined {
		const mark = watermarks.get(root)
		const written = newestSnapshot(root)

		return mark?.generation === written?.header.generation ? mark?.watermark : written?.header.watermark
	}

	it.each([
		["no file", nothing, 1],
		["some of its files", oneFile, 2]
	] as const)(
		"lists a directory again until what it held is back when the first listing holds %s, and no longer",
		async (_label, first, shown) => {
			const { engine, films, pack } = await withPack()

			trashDir(engine, pack)
			await settle()
			expect(titles.size).toBe(1)

			dirResult = first
			restoreDir(engine, pack)
			await settle()
			expect(dirWalks).toEqual([pack])
			expect(titles.size).toBe(shown)

			// Not vouched for while it is waited for.
			await engine.flush()
			expect(storedWatermark(films)).toBeNull()

			dirResult = raw => raw
			await vi.advanceTimersByTimeAsync(RESTORE_WALKS_MS[0])
			expect(titles.size).toBe(4)
			expect(engine.rootStatuses()[0]).toMatchObject({ state: "ready", current: true })

			await engine.flush()
			expect(storedWatermark(films)).toBe(latest)

			await vi.advanceTimersByTimeAsync(2 * WALK_FLOOR_MS)
			expect(dirWalks).toEqual([pack, pack])
			expect(calls.walks).toBe(0)
		}
	)

	it("lists a directory once whose first listing holds all it did", async () => {
		const { engine, films, pack } = await withPack()

		trashDir(engine, pack)
		await settle()
		restoreDir(engine, pack)
		await vi.advanceTimersByTimeAsync(2 * WALK_FLOOR_MS)

		expect(titles.size).toBe(4)
		expect(dirWalks).toEqual([pack])
		expect(calls.walks).toBe(0)

		await engine.flush()
		expect(storedWatermark(films)).toBe(latest)
	})

	// The server takes all a directory holds out of the trash with it, however it got there.
	it("waits for files that were in the trash before their directory was", async () => {
		const { engine, pack } = await withPack()

		for (const file of drive.walk(pack).files) {
			engine.onSocketEvent(driveEvent(++latest, { type: "fileTrash", uuid: file.uuid, stableUUID: file.uuid, newUUID: undefined }))
		}

		trashDir(engine, pack)
		await settle()
		dirResult = nothing
		restoreDir(engine, pack)
		await settle()
		expect(titles.size).toBe(1)

		dirResult = raw => raw
		await vi.advanceTimersByTimeAsync(RESTORE_WALKS_MS[0])
		expect(titles.size).toBe(4)
		expect(dirWalks).toEqual([pack, pack])
	})

	it("waits for a directory that was in the trash before the one above it was", async () => {
		const { engine, pack } = await withPack()
		const ronin = dirNamed("Ronin (1998)")

		trashDir(engine, ronin)
		await settle()
		trashDir(engine, pack)
		await settle()
		dirResult = without(ronin)
		restoreDir(engine, pack)
		await settle()
		expect(titles.size).toBe(3)

		dirResult = raw => raw
		await vi.advanceTimersByTimeAsync(RESTORE_WALKS_MS[0])
		expect(titles.size).toBe(4)
		expect(dirWalks).toEqual([pack, pack])
	})

	it("waits for a directory without videos, which later uploads may go to", async () => {
		const { engine, pack } = await withPack()
		const empty = drive.addDir(pack, "Heat 2 (2027)")

		engine.onSocketEvent(driveEvent(++latest, { type: "folderSubCreated", dir: driveDir(pack, "Heat 2 (2027)", empty as UuidStr) }))
		trashDir(engine, pack)
		await settle()
		dirResult = without(empty)
		restoreDir(engine, pack)
		await settle()
		expect(titles.size).toBe(4)

		dirResult = raw => raw
		await vi.advanceTimersByTimeAsync(2 * RESTORE_WALKS_MS[1])
		expect(dirWalks).toEqual([pack, pack])

		engine.onSocketEvent(driveEvent(++latest, { type: "fileNew", file: drive.addFile(empty, "Heat 2 (2027).mkv") }))
		await settle()
		expect(titles.size).toBe(5)
	})

	it("doesn't take the answer of a slow first listing for that of the next", async () => {
		const { engine, pack } = await withPack()
		const listing = 6_000

		// Settled just before the next listing is due, so it is still shared then.
		expect(listing + WALK_SETTLED_REUSE_MS).toBeGreaterThan(RESTORE_WALKS_MS[0])
		dirCoordinator = new WalkCoordinator(async uuid => {
			const raw = await listDir(uuid)

			await new Promise(resolve => setTimeout(resolve, listing))

			return raw
		})

		trashDir(engine, pack)
		await settle()
		dirResult = nothing
		restoreDir(engine, pack)
		await vi.advanceTimersByTimeAsync(2_000 + listing)
		dirResult = raw => raw
		await vi.advanceTimersByTimeAsync(RESTORE_WALKS_MS[0] + listing + 6_000)

		expect(titles.size).toBe(4)
		expect(dirWalks).toEqual([pack, pack])
	})

	it("goes on waiting for a directory trashed and restored while a file is looked up", async () => {
		const { engine, pack } = await withPack()
		const { held, release } = gate()
		const outside = drive.addFile(hexUuid(), "Elsewhere (2001).mkv")

		if (outside.meta.type !== "decoded") {
			throw new Error("no name")
		}

		getFileGate = held
		engine.onSocketEvent(driveEvent(++latest, { type: "fileMetadataChanged", uuid: outside.uuid, metadata: outside.meta }))
		expect(calls.getFile).toBe(1)

		dirResult = nothing
		trashDir(engine, pack)
		restoreDir(engine, pack)
		release()
		await settle()
		expect(titles.size).toBe(1)

		dirResult = raw => raw
		await vi.advanceTimersByTimeAsync(RESTORE_WALKS_MS[0])
		expect(titles.size).toBe(4)
	})

	it.each(["another directory", "the same directory"] as const)(
		"goes on waiting for a directory trashed and restored while %s is listed",
		async which => {
			const { engine, films, pack } = await withPack()
			const other = drive.addDir(films, "Extra")
			const listed = which === "the same directory" ? pack : other

			engine.onSocketEvent(driveEvent(++latest, { type: "folderSubCreated", dir: driveDir(films, "Extra", other as UuidStr) }))

			const { held, release } = gate()

			trashDir(engine, listed)
			await settle()
			dirResult = oneFile
			dirGate = held
			restoreDir(engine, listed)
			await settle()
			expect(dirWalks).toEqual([listed])

			trashDir(engine, pack)
			restoreDir(engine, pack)
			release()
			await settle()
			expect(titles.size).toBe(2)

			dirResult = raw => raw
			await vi.advanceTimersByTimeAsync(RESTORE_WALKS_MS[0])
			expect(titles.size).toBe(4)
		}
	)

	it.each([
		["before the first listing", 0],
		["after one that told of it without its files", 6_000]
	] as const)("waits for a directory moved out of one still coming back %s", async (_label, wait) => {
		const { engine, films, pack } = await withPack()
		const ronin = dirNamed("Ronin (1998)")

		trashDir(engine, pack)
		await settle()
		dirResult = raw => ({ dirs: raw.dirs, files: [] })
		restoreDir(engine, pack)
		await vi.advanceTimersByTimeAsync(wait)
		moveDir(engine, ronin, films)
		await settle()
		expect(titles.size).toBe(1)

		dirResult = raw => raw
		await vi.advanceTimersByTimeAsync(RESTORE_WALKS_MS[0])
		expect(titles.size).toBe(4)

		await vi.advanceTimersByTimeAsync(2 * WALK_FLOOR_MS)
		expect(dirWalks.filter(uuid => uuid === ronin).length).toBeLessThanOrEqual(1 + RESTORE_WALKS_MS.length)
		expect(calls.walks).toBe(0)
		await engine.flush()
		expect(storedWatermark(films)).toBe(latest)
	})

	it("waits for a directory moved out of one restored while a walk was out", async () => {
		const { engine, films, pack } = await withPack()
		const { held, release } = gate()

		walkGate = held
		walkResult = raw => ({ dirs: raw.dirs, files: raw.files.slice(0, 1) })
		dirResult = nothing
		trashDir(engine, pack)
		await settle()

		const walk = engine.rescan(films)

		await vi.advanceTimersByTimeAsync(0)
		restoreDir(engine, pack)
		moveDir(engine, dirNamed("Ronin (1998)"), films)
		release()
		await walk
		await settle()
		expect(titles.size).toBe(1)

		dirResult = raw => raw
		await vi.advanceTimersByTimeAsync(RESTORE_WALKS_MS[0])
		expect(titles.size).toBe(4)
		expect(calls.walks).toBe(1)
	})

	// Trashed in an earlier session, so what it held isn't known, and the walk already lists the moved one at its new place.
	it.each(["before the walk's listing", "twice while the walk was out", "during the walk and told of after it"] as const)(
		"waits for a directory moved out of one trashed in an earlier session (moved %s)",
		async when => {
			const { engine: first, films, pack } = await withPack()
			const ronin = dirNamed("Ronin (1998)")

			trashDir(first, pack)
			await settle()
			await first.flush()
			first.reset()
			titles.clear()

			const engine = await open(films)

			resetCalls()
			// Read as late as it can be.
			walkResult = () => ({ dirs: drive.walk(films).dirs, files: drive.walk(films).files.slice(0, 1) })
			dirResult = nothing

			if (when === "before the walk's listing") {
				await vi.advanceTimersByTimeAsync(WALK_FLOOR_MS)
				engine.onSocketEvent({ type: "reconnecting" })
				latest++
				restoreDir(engine, pack)
				moveDir(engine, ronin, films)
				engine.onSocketEvent({ type: "authSuccess" })
			} else {
				const { held, release } = gate()

				walkGate = held

				const walk = engine.rescan(films)

				await vi.advanceTimersByTimeAsync(0)
				restoreDir(engine, pack)

				if (when === "twice while the walk was out") {
					moveDir(engine, ronin, dirNamed("Heat (1995)"))
					moveDir(engine, ronin, films)
					release()
					await walk
				} else {
					drive.dirs.set(ronin, driveDir(films, "Ronin (1998)", ronin as UuidStr))
					release()
					await walk
					moveDir(engine, ronin, films)
				}
			}

			await settle()
			expect(titles.size).toBe(1)

			dirResult = raw => raw
			await vi.advanceTimersByTimeAsync(RESTORE_WALKS_MS[0])
			expect(titles.size).toBe(4)

			await vi.advanceTimersByTimeAsync(2 * WALK_FLOOR_MS)
			expect(dirWalks.filter(uuid => uuid === ronin).length).toBeLessThanOrEqual(1 + RESTORE_WALKS_MS.length)
			expect(calls.walks).toBe(1)
			await engine.flush()
			expect(storedWatermark(films)).toBe(latest)
		}
	)

	it.each(["the restore", "the restore and the move"] as const)(
		"waits for a directory moved out of one restored when %s went unseen",
		async unseen => {
			const { engine, films, pack } = await withPack()
			const ronin = dirNamed("Ronin (1998)")

			trashDir(engine, pack)
			await vi.advanceTimersByTimeAsync(WALK_FLOOR_MS)
			walkResult = raw => ({ dirs: raw.dirs, files: raw.files.slice(0, 1) })
			dirResult = nothing
			engine.onSocketEvent({ type: "reconnecting" })
			trashed.delete(pack)
			latest++

			if (unseen === "the restore") {
				moveDir(engine, ronin, films)
			} else {
				drive.dirs.set(ronin, driveDir(films, "Ronin (1998)", ronin as UuidStr))
				latest++
			}

			engine.onSocketEvent({ type: "authSuccess" })
			await settle()
			expect(titles.size).toBe(1)

			dirResult = raw => raw
			await vi.advanceTimersByTimeAsync(RESTORE_WALKS_MS[0])
			expect(titles.size).toBe(4)

			await vi.advanceTimersByTimeAsync(2 * WALK_FLOOR_MS)
			expect(dirWalks.filter(uuid => uuid === ronin).length).toBeLessThanOrEqual(RESTORE_WALKS_MS.length)
			expect(calls.walks).toBe(1)
			await engine.flush()
			expect(storedWatermark(films)).toBe(latest)
		}
	)

	it.each([
		["the restored one", "live"],
		["one out of the restored one", "live"],
		["one that was in the root before", "live"],
		["the restored one", "while a walk was out"],
		["the restored one", "before the walk's listing"]
	] as const)("waits for a directory moved in from outside soon after a restore there (%s, %s)", async (which, when) => {
		const { engine, films, pack } = await withPack()
		const downloads = drive.addDir(DRIVE_ROOT, "Downloads")
		const outer = which === "one that was in the root before" ? pack : drive.addDir(downloads, "Outer")
		const moved = which === "one out of the restored one" ? drive.addDir(outer, "Inner") : outer
		const { held, release } = gate()
		let walk = Promise.resolve()

		if (outer === pack) {
			// What lies above the root is read at the first directory trashed, which leaves in doubt what one trashed meanwhile held.
			trashDir(engine, drive.addDir(downloads, "Old"))
			await settle()
			moveDir(engine, pack, downloads)
			await settle()
		}

		const before = titles.size

		drive.addFile(drive.addDir(moved, "Dune (2021)"), "Dune (2021).mkv")
		trashDir(engine, outer)
		await vi.advanceTimersByTimeAsync(WALK_FLOOR_MS)

		const lacking = without(dirNamed("Dune (2021)"))

		dirResult = lacking
		walkResult = lacking

		if (when === "while a walk was out") {
			walkGate = held
			walk = engine.rescan(films)
			await vi.advanceTimersByTimeAsync(0)
		} else if (when === "before the walk's listing") {
			engine.onSocketEvent({ type: "reconnecting" })
			latest++
		}

		restoreDir(engine, outer)
		moveDir(engine, moved, films)
		engine.onSocketEvent({ type: "authSuccess" })
		release()
		await walk
		await settle()

		const known = outer === pack ? 3 : 0

		expect(titles.size).toBe(before + known)
		await engine.flush()
		expect(storedWatermark(films)).toBeNull()

		dirResult = raw => raw
		await vi.advanceTimersByTimeAsync(RESTORE_WALKS_MS[0])
		expect(titles.size).toBe(before + known + 1)

		await vi.advanceTimersByTimeAsync(2 * WALK_FLOOR_MS)
		expect(new Set(dirWalks)).toEqual(new Set([moved]))
		expect(dirWalks.length).toBeLessThanOrEqual(1 + RESTORE_WALKS_MS.length)
		expect(calls.walks).toBe(when === "live" ? 0 : 1)
		await engine.flush()
		expect(storedWatermark(films)).toBe(latest)
	})

	it("lists a directory once that is moved in long after a restore outside the root", async () => {
		const { engine, films } = await withPack()
		const outer = drive.addDir(drive.addDir(DRIVE_ROOT, "Downloads"), "Outer")

		drive.addFile(drive.addDir(outer, "Dune (2021)"), "Dune (2021).mkv")
		trashDir(engine, outer)
		restoreDir(engine, outer)
		await vi.advanceTimersByTimeAsync(RESTORE_WALKS_MS[1])
		moveDir(engine, outer, films)
		await vi.advanceTimersByTimeAsync(2 * WALK_FLOOR_MS)

		expect(titles.size).toBe(5)
		expect(dirWalks).toEqual([outer])
		expect(calls.walks).toBe(0)
	})

	it("lists nothing for a directory moved within the root soon after a restore outside it", async () => {
		const { engine, films } = await withPack()
		const outer = drive.addDir(drive.addDir(DRIVE_ROOT, "Downloads"), "Outer")

		trashDir(engine, outer)
		restoreDir(engine, outer)
		moveDir(engine, dirNamed("Ronin (1998)"), films)
		await vi.advanceTimersByTimeAsync(2 * WALK_FLOOR_MS)

		expect(titles.size).toBe(4)
		expect(dirWalks).toEqual([])
		expect(calls.walks).toBe(0)
	})

	it("lists nothing more for a directory moved within the root that isn't coming back", async () => {
		const { engine, films, pack } = await withPack()
		const other = drive.addDir(films, "Other")

		engine.onSocketEvent(driveEvent(++latest, { type: "folderSubCreated", dir: driveDir(films, "Other", other as UuidStr) }))
		trashDir(engine, pack)
		await settle()
		dirResult = nothing
		restoreDir(engine, pack)
		await settle()
		moveDir(engine, other, dirNamed("Heat (1995)"))
		await settle()
		expect(dirWalks).toEqual([pack])
	})

	it("lists a directory again after a long walk that began before that was due", async () => {
		const { engine, films, pack } = await withPack()

		trashDir(engine, pack)
		await settle()
		dirResult = nothing
		restoreDir(engine, pack)
		await settle()

		const { held, release } = gate()

		walkGate = held
		walkResult = raw => ({ dirs: raw.dirs, files: raw.files.slice(0, 1) })

		const walk = engine.rescan(films)

		await vi.advanceTimersByTimeAsync(RESTORE_WALKS_MS[1])
		dirResult = raw => raw
		release()
		await walk
		await settle()

		expect(titles.size).toBe(4)
		expect(dirWalks).toEqual([pack, pack])
		await vi.advanceTimersByTimeAsync(2 * WALK_FLOOR_MS)
		expect(dirWalks).toEqual([pack, pack])
		expect(calls.walks).toBe(1)
		await engine.flush()
		expect(storedWatermark(films)).toBe(latest)
	})

	it("stops listing a directory that stays smaller", async () => {
		const { engine, films, pack } = await withPack()

		trashDir(engine, pack)
		await settle()
		dirResult = oneFile
		restoreDir(engine, pack)
		await vi.advanceTimersByTimeAsync(3 * WALK_FLOOR_MS)

		expect(dirWalks).toHaveLength(1 + RESTORE_WALKS_MS.length)
		expect(calls.walks).toBe(0)
		expect(titles.size).toBe(2)
		expect(engine.rootStatuses()[0]).toMatchObject({ state: "ready", current: true })

		await engine.flush()
		expect(storedWatermark(films)).toBe(latest)
	})

	it("lists a directory as often as it may take when what it held isn't known", async () => {
		const { engine, films, pack } = await withPack()

		trashDir(engine, pack)
		await settle()
		await engine.flush()
		engine.reset()
		titles.clear()

		const second = await open(films)

		dirResult = oneFile
		restoreDir(second, pack)
		await vi.advanceTimersByTimeAsync(RESTORE_WALKS_MS[0] + 6_000)
		expect(titles.size).toBe(2)

		dirResult = raw => raw
		await vi.advanceTimersByTimeAsync(3 * WALK_FLOOR_MS)
		expect(titles.size).toBe(4)
		expect(dirWalks).toHaveLength(1 + RESTORE_WALKS_MS.length)
		expect(calls.walks).toBe(0)
	})

	it.each(["before the first listing", "after it"] as const)(
		"goes on waiting for a directory's files when the app is reopened %s",
		async when => {
			const { engine, films, pack } = await withPack()

			trashDir(engine, pack)
			await settle()
			dirResult = nothing
			restoreDir(engine, pack)

			if (when === "after it") {
				await settle()
			}

			await engine.flush()
			engine.reset()
			titles.clear()
			resetCalls()
			// The walk the next session starts with is too early as well.
			walkResult = raw => ({ dirs: raw.dirs, files: raw.files.slice(0, 1) })

			const second = await open(films)

			expect(calls.walks).toBe(1)
			expect(titles.size).toBe(1)

			walkResult = raw => raw
			await vi.advanceTimersByTimeAsync(RESTORE_WALKS_MS[0])
			await settle()
			expect(titles.size).toBe(4)
			expect(second.rootStatuses()[0]).toMatchObject({ state: "ready", current: true })

			await vi.advanceTimersByTimeAsync(2 * WALK_FLOOR_MS)
			expect(calls.walks).toBe(2)

			await second.flush()
			second.reset()
			resetCalls()
			await open(films)
			await vi.advanceTimersByTimeAsync(2 * WALK_FLOOR_MS)
			expect(calls.walks).toBe(0)
		}
	)

	it.each([
		["come back", true],
		["stay away", false]
	] as const)(
		"walks the root until many directories restored at once are back, and no longer when their files %s",
		async (_label, back) => {
			const { films } = addFilms()
			const dirs = Array.from({ length: 30 }, (_, i) => drive.addDir(films, `Movie ${i.toString()} (2001)`))

			for (const [i, dir] of dirs.entries()) {
				drive.addFile(dir, `Movie ${i.toString()} (2001).mkv`)
			}

			const engine = await open(films)

			for (const dir of dirs) {
				trashDir(engine, dir)
			}

			await settle()
			expect(titles.size).toBe(1)
			resetCalls()

			const parents = new Set(dirs)

			walkResult = raw => ({ dirs: raw.dirs, files: raw.files.filter(file => !parents.has(file.parent)) })
			dirResult = nothing

			for (const dir of dirs) {
				restoreDir(engine, dir)
				await vi.advanceTimersByTimeAsync(100)
			}

			await settle()
			expect(titles.size).toBe(1)

			const walks = calls.walks

			if (back) {
				walkResult = raw => raw
			}

			await vi.advanceTimersByTimeAsync(2 * WALK_FLOOR_MS)
			expect(titles.size).toBe(back ? 31 : 1)
			expect(calls.walks).toBe(walks + (back ? 1 : RESTORE_WALKS_MS.length))
			expect(engine.rootStatuses()[0]).toMatchObject({ state: "ready", current: true })
		}
	)

	it.each(["while a walk was out", "just before a walk began"] as const)(
		"lists a directory again that was restored %s which found it without its files",
		async when => {
			const { engine, films, pack } = await withPack()

			walkResult = raw => ({ dirs: raw.dirs, files: raw.files.slice(0, 1) })
			dirResult = nothing

			if (when === "while a walk was out") {
				const { held, release } = gate()

				walkGate = held

				const walk = engine.rescan(films)

				await vi.advanceTimersByTimeAsync(0)
				trashDir(engine, pack)
				restoreDir(engine, pack)
				release()
				await walk
			} else {
				await vi.advanceTimersByTimeAsync(WALK_FLOOR_MS)
				engine.onSocketEvent({ type: "reconnecting" })
				latest++
				trashDir(engine, pack)
				restoreDir(engine, pack)
				engine.onSocketEvent({ type: "authSuccess" })
			}

			await settle()
			expect(titles.size).toBe(1)

			dirResult = raw => raw
			await vi.advanceTimersByTimeAsync(RESTORE_WALKS_MS[0])
			expect(titles.size).toBe(4)
			expect(calls.walks).toBe(1)
			expect(engine.rootStatuses()[0]).toMatchObject({ state: "ready", current: true })
		}
	)

	it("lists nothing more once a walk of the root finds the files", async () => {
		const { engine, films, pack } = await withPack()

		trashDir(engine, pack)
		await settle()
		dirResult = nothing
		restoreDir(engine, pack)
		await settle()
		await engine.rescan(films)
		await vi.advanceTimersByTimeAsync(2 * WALK_FLOOR_MS)

		expect(titles.size).toBe(4)
		expect(dirWalks).toEqual([pack])
		expect(calls.walks).toBe(1)
	})

	it("still knows what a directory held that is trashed and restored again before its files were back", async () => {
		const { engine, films, pack } = await withPack()

		trashDir(engine, pack)
		await settle()
		dirResult = oneFile
		restoreDir(engine, pack)
		await settle()
		trashDir(engine, pack)
		// Nothing is awaited while it is in the trash.
		await engine.flush()
		expect(storedWatermark(films)).toBe(latest)
		await vi.advanceTimersByTimeAsync(RESTORE_WALKS_MS[1])
		expect(dirWalks).toEqual([pack])

		restoreDir(engine, pack)
		await settle()
		expect(titles.size).toBe(2)

		dirResult = raw => raw
		await vi.advanceTimersByTimeAsync(RESTORE_WALKS_MS[0])
		expect(titles.size).toBe(4)
		expect(dirWalks).toHaveLength(3)
	})

	it("doesn't take the part of a directory that was back when it is trashed again for all it held", async () => {
		const { engine, films, pack } = await withPack()

		trashDir(engine, pack)
		await settle()
		await engine.flush()
		engine.reset()
		titles.clear()

		const second = await open(films)

		dirResult = oneFile
		restoreDir(second, pack)
		await settle()
		trashDir(second, pack)
		await settle()
		restoreDir(second, pack)
		await settle()
		expect(titles.size).toBe(2)

		dirResult = raw => raw
		await vi.advanceTimersByTimeAsync(RESTORE_WALKS_MS[0])
		expect(titles.size).toBe(4)
	})

	it("lists nothing on its own while a walk of the root is out", async () => {
		const { engine, films, pack } = await withPack()

		trashDir(engine, pack)
		await settle()
		dirResult = nothing
		restoreDir(engine, pack)
		await settle()

		const { held, release } = gate()

		walkGate = held

		const walk = engine.rescan(films)

		await vi.advanceTimersByTimeAsync(RESTORE_WALKS_MS[0] + 6_000)
		release()
		await walk
		await vi.advanceTimersByTimeAsync(2 * WALK_FLOOR_MS)

		expect(titles.size).toBe(4)
		expect(dirWalks).toEqual([pack])
		expect(calls.walks).toBe(1)
	})

	it("waits for the socket before it lists a directory again", async () => {
		const { engine, pack } = await withPack()

		trashDir(engine, pack)
		await settle()
		dirResult = nothing
		restoreDir(engine, pack)
		await settle()
		engine.onSocketEvent({ type: "reconnecting" })
		await vi.advanceTimersByTimeAsync(2 * RESTORE_WALKS_MS[1])
		expect(dirWalks).toEqual([pack])

		dirResult = raw => raw
		engine.onSocketEvent({ type: "authSuccess" })
		await vi.advanceTimersByTimeAsync(RESTORE_WALKS_MS[0] + 6_000)
		expect(titles.size).toBe(4)
		expect(calls.walks).toBe(0)
		expect(engine.rootStatuses()[0]).toMatchObject({ state: "ready", current: true })
	})

	it("still waits for a directory's files when the root goes missing and comes back meanwhile", async () => {
		const { engine, films, pack } = await withPack()

		trashDir(engine, pack)
		await settle()
		dirResult = nothing
		restoreDir(engine, pack)
		await settle()
		trashDir(engine, films)
		await vi.advanceTimersByTimeAsync(2 * RESTORE_WALKS_MS[1])
		expect(dirWalks).toEqual([pack])

		walkResult = raw => ({ dirs: raw.dirs, files: raw.files.slice(0, 1) })
		restoreDir(engine, films)
		await settle()
		expect(titles.size).toBe(1)

		dirResult = raw => raw
		await vi.advanceTimersByTimeAsync(RESTORE_WALKS_MS[0])
		await settle()
		expect(titles.size).toBe(4)
	})

	it.each([
		["lacks its files", 1, 1],
		["holds them", 4, 0]
	] as const)(
		"waits for a directory whose restore was lost with the socket when the walk after it %s",
		async (_label, shown, listings) => {
			const { engine, films, pack } = await withPack()

			trashDir(engine, pack)
			await vi.advanceTimersByTimeAsync(WALK_FLOOR_MS)
			expect(titles.size).toBe(1)

			engine.onSocketEvent({ type: "reconnecting" })
			latest++
			trashed.delete(pack)

			if (listings > 0) {
				walkResult = raw => ({ dirs: raw.dirs, files: raw.files.slice(0, 1) })
			}

			engine.onSocketEvent({ type: "authSuccess" })
			await settle()
			expect(calls.walks).toBe(1)
			expect(titles.size).toBe(shown)

			await engine.flush()
			expect(storedWatermark(films)).toBe(listings > 0 ? null : latest)

			await vi.advanceTimersByTimeAsync(RESTORE_WALKS_MS[0])
			expect(titles.size).toBe(4)

			await vi.advanceTimersByTimeAsync(2 * WALK_FLOOR_MS)
			expect(dirWalks).toHaveLength(listings)
			expect(calls.walks).toBe(1)
			expect(engine.rootStatuses()[0]).toMatchObject({ state: "ready", current: true })

			await engine.flush()
			expect(storedWatermark(films)).toBe(latest)
		}
	)

	it("lists a directory that was moved out and back while a walk was out", async () => {
		const { engine, films, pack } = await withPack()
		const elsewhere = drive.addDir(DRIVE_ROOT, "Elsewhere")
		const { held, release } = gate()

		walkGate = held

		const walk = engine.rescan(films)

		await vi.advanceTimersByTimeAsync(0)
		moveDir(engine, pack, elsewhere)
		moveDir(engine, pack, films)
		release()
		await walk
		await settle()

		expect(titles.size).toBe(4)

		await vi.advanceTimersByTimeAsync(2 * WALK_FLOOR_MS)
		expect(dirWalks).toEqual([pack])
		expect(calls.walks).toBe(1)
		expect(engine.rootStatuses()[0]).toMatchObject({ state: "ready", current: true })
	})

	it("lists nothing for a directory only moved within the root while a walk was out", async () => {
		const { engine, films } = await withPack()
		const { held, release } = gate()

		walkGate = held

		const walk = engine.rescan(films)

		await vi.advanceTimersByTimeAsync(0)
		moveDir(engine, dirNamed("Tenet (2020)"), films)
		release()
		await walk
		await vi.advanceTimersByTimeAsync(2 * WALK_FLOOR_MS)

		expect(titles.size).toBe(4)
		expect(dirWalks).toEqual([])
		expect(calls.walks).toBe(1)
	})

	it("keeps a directory moved out and back when an older listing of it lands after the newer one", async () => {
		const { engine, films, pack } = await withPack()
		const elsewhere = drive.addDir(DRIVE_ROOT, "Elsewhere")
		const { held, release } = gate()

		dirGate = held
		moveDir(engine, pack, elsewhere)
		moveDir(engine, pack, films)
		await settle()
		expect(dirWalks).toEqual([pack])

		dirGate = Promise.resolve()
		moveDir(engine, pack, elsewhere)
		moveDir(engine, pack, films)
		await settle()
		expect(dirWalks).toEqual([pack, pack])
		expect(titles.size).toBe(4)

		release()
		await settle()
		expect(titles.size).toBe(4)

		await vi.advanceTimersByTimeAsync(2 * WALK_FLOOR_MS)
		expect(dirWalks).toHaveLength(3)
		expect(calls.walks).toBe(0)
	})

	it.each(["is known", "isn't known"] as const)(
		"goes on waiting when the directory above one still coming back is moved out and back and what that held %s",
		async known => {
			const first = await withPack()
			const { films, pack } = first
			const ronin = dirNamed("Ronin (1998)")
			const elsewhere = drive.addDir(DRIVE_ROOT, "Elsewhere")
			const filesOf = (dirUuid: string) => (raw: DirsAndFiles) => ({
				dirs: raw.dirs,
				files: raw.files.filter(file => file.parent !== dirUuid)
			})
			let engine = first.engine

			trashDir(engine, ronin)
			await settle()

			if (known === "isn't known") {
				await engine.flush()
				engine.reset()
				titles.clear()
				resetCalls()
				engine = await open(films)
			}

			dirResult = filesOf(ronin)
			restoreDir(engine, ronin)
			await settle()
			expect(titles.size).toBe(3)

			moveDir(engine, pack, elsewhere)
			await settle()
			expect(titles.size).toBe(1)
			moveDir(engine, pack, films)
			await settle()
			expect(titles.size).toBe(3)
			await engine.flush()
			expect(storedWatermark(films)).toBeNull()

			dirResult = raw => raw
			await vi.advanceTimersByTimeAsync(RESTORE_WALKS_MS[0])
			expect(titles.size).toBe(4)

			await vi.advanceTimersByTimeAsync(2 * WALK_FLOOR_MS)
			expect(dirWalks).toEqual([ronin, ...Array.from({ length: 1 + RESTORE_WALKS_MS.length }, () => pack)])
			expect(calls.walks).toBe(0)
			await engine.flush()
			expect(storedWatermark(films)).toBe(latest)
		}
	)

	// Each: one directory of the root is still coming back from the trash when the moves take it out of the index and in again.
	it.each([
		["one of its directories moved in after it left", "part"],
		["the directory it was moved into outside", "around"],
		["a directory between it and the one moved out", "between"],
		["one just restored, not listed yet, that it was moved into", "unlisted"]
	] as const)("waits for a directory still coming back that returns with %s", async (_, how) => {
		const { engine, films, pack } = await withPack()
		const elsewhere = drive.addDir(DRIVE_ROOT, "Elsewhere")
		const outer = drive.addDir(pack, "Outer")
		const slow = drive.addDir(outer, "Slow")
		const film = drive.addDir(slow, "Dune (2021)")
		const other = drive.addDir(films, "Other")
		const below = drive.addDir(other, "Below")

		drive.addFile(film, "Dune (2021).mkv")
		await engine.rescan(films)
		await settle()
		expect(titles.size).toBe(5)

		if (how === "unlisted") {
			trashDir(engine, other)
			await settle()
		}

		dirResult = raw => ({ dirs: raw.dirs, files: raw.files.filter(file => file.parent !== film) })
		trashDir(engine, slow)
		await settle()
		restoreDir(engine, slow)
		await settle()
		expect(titles.size).toBe(4)
		resetCalls()

		if (how === "part") {
			moveDir(engine, slow, elsewhere)
			moveDir(engine, film, films)
		} else if (how === "around") {
			const inside = drive.addDir(elsewhere, "Inside")

			moveDir(engine, slow, inside)
			moveDir(engine, inside, films)
		} else if (how === "between") {
			moveDir(engine, pack, elsewhere)
			moveDir(engine, outer, films)
		} else {
			restoreDir(engine, other)
			moveDir(engine, slow, below)
		}

		await settle()
		dirResult = raw => raw
		await vi.advanceTimersByTimeAsync(2 * WALK_FLOOR_MS)

		expect(titles.size).toBe(how === "between" ? 2 : 5)
		expect(calls.walks).toBe(0)
		await engine.flush()
		expect(storedWatermark(films)).toBe(latest)
	})

	it("lists a directory once that was only moved out and back", async () => {
		const { engine, films, pack } = await withPack()

		moveDir(engine, pack, drive.addDir(DRIVE_ROOT, "Elsewhere"))
		await settle()
		moveDir(engine, pack, films)
		await vi.advanceTimersByTimeAsync(2 * WALK_FLOOR_MS)

		expect(titles.size).toBe(4)
		expect(dirWalks).toEqual([pack])
		expect(calls.walks).toBe(0)
	})

	it("lists nothing again for a root whose scan the user stopped", async () => {
		const { engine, films, pack } = await withPack()

		trashDir(engine, pack)
		await settle()
		dirResult = nothing
		restoreDir(engine, pack)
		await settle()

		const { held, release } = gate()

		walkGate = held

		const walk = engine.rescan(films)

		await vi.advanceTimersByTimeAsync(0)
		engine.stopWalk(films)
		release()
		await walk
		await vi.advanceTimersByTimeAsync(2 * WALK_FLOOR_MS)

		expect(dirWalks).toEqual([pack])
		expect(calls.walks).toBe(1)
		// What is missing isn't vouched for.
		expect(engine.rootStatuses()[0]).toMatchObject({ current: false, incomplete: true })
		await engine.flush()
		expect(storedWatermark(films)).toBeNull()
	})
})

describe("library index missing roots across sessions", () => {
	it("opens a root trashed in an earlier session as missing without a walk, and walks it once it is restored", async () => {
		const { engine, films } = await reopened()

		trashDir(engine, films)
		await settle()
		await engine.flush()
		resetCalls()

		const second = await open(films)

		expect(second.rootStatuses()[0]).toMatchObject({ state: "missing", current: true })
		expect(calls.walks).toBe(0)

		restoreDir(second, films)
		await settle()

		expect(second.rootStatuses()[0]?.state).toBe("ready")
		expect(calls.walks).toBe(1)

		await second.flush()

		expect((await open(films)).rootStatuses()[0]?.state).toBe("ready")
		expect(calls.walks).toBe(1)
	})

	it("opens a root whose parent was trashed as missing, and brings it back with the parent", async () => {
		const { engine, media, films } = await reopened()

		trashDir(engine, media)
		await settle()
		await engine.flush()
		resetCalls()

		const second = await open(films)

		expect(second.rootStatuses()[0]?.state).toBe("missing")
		expect(calls.walks).toBe(0)

		restoreDir(second, media)
		await settle()

		expect(second.rootStatuses()[0]).toMatchObject({ state: "ready", current: true })
	})

	it("finds a root restored while the app was closed at once, whatever the floor", async () => {
		const { engine, films } = await reopened()

		trashDir(engine, films)
		await engine.flush()
		trashed.delete(films)
		latest++
		resetCalls()

		expect((await open(films)).rootStatuses()[0]).toMatchObject({ state: "ready", current: true })
		expect(calls.walks).toBe(1)
	})

	it("keeps a root missing over a snapshot written while it is, and over a walk that fails", async () => {
		const { engine, films } = await reopened()

		trashDir(engine, films)
		engine.onSocketEvent(driveEvent(++latest, { type: "fileNew", file: driveFile(films, "Ronin (1998).mkv") }))
		await engine.flush()

		expect(generationsOf(films)).toEqual([1n, 2n])
		expect(watermarks.get(films)).toMatchObject({ generation: 2n, watermark: latest, missing: true })

		const second = await open(films)

		expect(second.rootStatuses()[0]?.state).toBe("missing")

		trashed.delete(films)
		walkFails = 1
		await second.rescan(films)

		expect(second.rootStatuses()[0]?.state).toBe("missing")
	})

	it("keeps a root missing that a walk found gone", async () => {
		const { engine, films } = await reopened()

		trashed.add(films)
		await engine.rescan(films)
		await engine.flush()

		expect(watermarks.get(films)).toMatchObject({ watermark: null, missing: true })

		// Nothing vouches for it: looked for again, whatever the floor.
		resetCalls()
		expect((await open(films)).rootStatuses()[0]?.state).toBe("missing")
		expect(ancestorReads).toBe(1)
		expect(calls.walks).toBe(0)
	})

	it("finds a root restored during a drop after a walk found it gone", async () => {
		const { engine, films } = await reopened()

		trashed.add(films)
		await engine.rescan(films)
		engine.onSocketEvent({ type: "reconnecting" })
		trashed.delete(films)
		latest++
		engine.onSocketEvent({ type: "authSuccess" })
		await settle()

		expect(engine.rootStatuses()[0]).toMatchObject({ state: "ready", current: true })
	})

	it.each([
		["before", true],
		["after", true],
		["before", false],
		["after", false]
	] as const)(
		"finds a root restored during a drop while a walk found it gone (socket back %s it lands, indexed: %s)",
		async (back, indexed) => {
			const { media, films } = addFilms()
			const engine = indexed ? await open(films) : engineFor()
			const { held, release } = gate()

			trashed.add(media)
			await engine.configure(roots([films, "auto"]))
			walkGate = held

			const walk = indexed ? engine.rescan(films) : engine.check(latest)

			await vi.advanceTimersByTimeAsync(0)
			engine.onSocketEvent({ type: "reconnecting" })
			trashed.delete(media)
			latest++

			if (back === "before") {
				engine.onSocketEvent({ type: "authSuccess" })
				release()
				await walk
			} else {
				release()
				await walk
				expect(engine.rootStatuses()[0]?.state).toBe("missing")
				engine.onSocketEvent({ type: "authSuccess" })
			}

			await settle()

			expect(engine.rootStatuses()[0]).toMatchObject({ state: "ready", current: true })
		}
	)

	it.each(["while the app was closed", "during a drop", "while a walk of it was out"] as const)(
		"walks a root restored %s again until what it held is back",
		async when => {
			const { engine, films } = await reopened()
			let current = engine

			trashDir(engine, films)
			await settle()
			await engine.flush()
			resetCalls()
			// The server's job is still putting the files back.
			walkResult = raw => ({ dirs: raw.dirs, files: [] })

			if (when === "while the app was closed") {
				trashed.delete(films)
				latest++
				current = await open(films)
			} else if (when === "during a drop") {
				engine.onSocketEvent({ type: "reconnecting" })
				trashed.delete(films)
				latest++
				engine.onSocketEvent({ type: "authSuccess" })
			} else {
				const { held, release } = gate()

				walkGate = held
				trashed.delete(films)

				const walk = engine.rescan(films)

				await vi.advanceTimersByTimeAsync(0)
				restoreDir(engine, films)
				release()
				await walk
			}

			await settle()
			expect(current.rootStatuses()[0]?.state).toBe("ready")
			expect(titles.size).toBe(0)

			walkResult = raw => raw
			await vi.advanceTimersByTimeAsync(RESTORE_WALKS_MS[0])
			await settle()
			expect(current.rootStatuses()[0]).toMatchObject({ state: "ready", current: true })
			expect(titles.size).toBe(1)

			const walks = calls.walks

			await vi.advanceTimersByTimeAsync(2 * WALK_FLOOR_MS)
			expect(calls.walks).toBe(walks)
		}
	)

	it.each([
		["the directory", "in full"],
		["the directory", "in part"],
		["the one above it", "in full"],
		["the one above it", "in part"],
		["one further up, which no walk tells of", "in full"],
		["one further up, which no walk tells of", "in part"]
	] as const)(
		"walks a root again until its files are back when %s is trashed and restored during a walk that lists it %s",
		async (which, listed) => {
			const { engine, media, films } = await reopened()
			const dir = which === "the directory" ? films : which === "the one above it" ? media : putBelowUntold(media)
			const { held, release } = gate()
			const withoutFiles = (raw: DirsAndFiles): DirsAndFiles => ({ dirs: raw.dirs, files: [] })

			walkGate = held
			walkResult = raw => (listed === "in full" && calls.walks === 1 ? raw : withoutFiles(raw))

			const walk = engine.rescan(films)

			await vi.advanceTimersByTimeAsync(0)
			trashDir(engine, dir)
			restoreDir(engine, dir)
			release()
			await walk
			await settle()
			expect(calls.walks).toBe(2)
			expect(titles.size).toBe(0)

			walkResult = raw => raw
			await vi.advanceTimersByTimeAsync(RESTORE_WALKS_MS[0])
			await settle()
			expect(engine.rootStatuses()[0]).toMatchObject({ state: "ready", current: true })
			expect(titles.size).toBe(1)
			expect(calls.walks).toBe(3)

			await vi.advanceTimersByTimeAsync(2 * WALK_FLOOR_MS)
			expect(calls.walks).toBe(3)
		}
	)

	it.each(["the directory", "the one above it", "one further up, which no walk tells of"] as const)(
		"walks a root again until its files are back when %s was trashed and restored just before a walk began",
		async which => {
			const { engine, media, films } = await reopened()
			const dir = which === "the directory" ? films : which === "the one above it" ? media : putBelowUntold(media)

			await vi.advanceTimersByTimeAsync(WALK_FLOOR_MS)
			// A change missed in the drop, so the events held behind it can't be applied without a walk.
			engine.onSocketEvent({ type: "reconnecting" })
			latest++
			trashDir(engine, dir)
			restoreDir(engine, dir)
			walkResult = raw => ({ dirs: raw.dirs, files: [] })
			engine.onSocketEvent({ type: "authSuccess" })
			await settle()
			expect(calls.walks).toBe(1)
			expect(titles.size).toBe(0)

			walkResult = raw => raw
			await vi.advanceTimersByTimeAsync(RESTORE_WALKS_MS[0])
			await settle()
			expect(engine.rootStatuses()[0]).toMatchObject({ state: "ready", current: true })
			expect(titles.size).toBe(1)
			expect(calls.walks).toBe(2)

			await vi.advanceTimersByTimeAsync(2 * WALK_FLOOR_MS)
			expect(calls.walks).toBe(2)
		}
	)

	it.each([
		["between the first, empty listing and the next", false],
		["while its first walk was out", false],
		["between the first, empty listing and the next", true]
	] as const)(
		"goes on waiting for a restored root's files when the app is reopened %s (never walked before: %s)",
		async (when, first) => {
			const { engine, films } = first ? { engine: engineFor(), ...addFilms() } : await reopened()

			if (first) {
				trashed.add(films)
				await engine.configure(roots([films, "auto"]))
				engine.setWriter(true)
				await engine.check(latest)
			} else {
				trashDir(engine, films)
				await settle()
			}

			walkResult = raw => ({ dirs: raw.dirs, files: [] })

			if (when === "while its first walk was out") {
				walkGate = new Promise(() => undefined)
				restoreDir(engine, films)
				await engine.flush()
				walkGate = Promise.resolve()
			} else {
				restoreDir(engine, films)
				await settle()
				await engine.flush()
			}

			engine.reset()
			titles.clear()
			resetCalls()

			// Walked at once whatever the floor, and again as the session before would have.
			const second = await open(films)

			expect(calls.walks).toBe(1)
			expect(second.rootStatuses()[0]?.state).toBe("ready")
			expect(titles.size).toBe(0)

			walkResult = raw => raw
			await vi.advanceTimersByTimeAsync(RESTORE_WALKS_MS[0])
			await settle()
			expect(second.rootStatuses()[0]).toMatchObject({ state: "ready", current: true })
			expect(titles.size).toBe(1)
			expect(calls.walks).toBe(2)

			// What one never walked held isn't known: it gets every walk.
			await vi.advanceTimersByTimeAsync(2 * WALK_FLOOR_MS)
			expect(calls.walks).toBe(first ? 4 : 2)

			// Nothing is awaited any more: the next session walks nothing.
			await second.flush()
			second.reset()
			resetCalls()
			expect((await open(films)).rootStatuses()[0]).toMatchObject({ state: "ready", current: true })
			await vi.advanceTimersByTimeAsync(2 * WALK_FLOOR_MS)
			expect(calls.walks).toBe(0)
		}
	)

	it("doesn't start the walks of a restored root over when the app is reopened long after", async () => {
		const { engine, films } = await reopened()

		trashDir(engine, films)
		await settle()
		walkResult = raw => ({ dirs: raw.dirs, files: [] })
		restoreDir(engine, films)
		await settle()
		await engine.flush()
		engine.reset()
		await vi.advanceTimersByTimeAsync(RESTORE_WALKS_MS[1])
		resetCalls()

		const second = await open(films)

		await vi.advanceTimersByTimeAsync(WALK_FLOOR_MS - 10_000)
		expect(calls.walks).toBe(1)

		await vi.advanceTimersByTimeAsync(3 * WALK_FLOOR_MS)
		expect(calls.walks).toBe(2)
		expect(second.rootStatuses()[0]).toMatchObject({ state: "ready", current: true })
	})

	it("stays current after a restore held through a drop, whatever was held behind it", async () => {
		const { engine, films } = await reopened()

		trashDir(engine, films)
		await settle()
		resetCalls()
		engine.onSocketEvent({ type: "reconnecting" })
		restoreDir(engine, films)
		trashDir(engine, drive.addDir(DRIVE_ROOT, "Unrelated"))
		trashDir(engine, drive.addDir(DRIVE_ROOT, "Another"))
		engine.onSocketEvent({ type: "authSuccess" })
		await settle()
		trashDir(engine, drive.addDir(DRIVE_ROOT, "A third"))
		await settle()

		expect(engine.rootStatuses()[0]).toMatchObject({ state: "ready", current: true })
		expect(calls.walks).toBe(1)
	})

	it("finds a root never walked that was restored during a drop", async () => {
		const { media, films } = addFilms()

		trashed.add(media)

		const engine = await open(films)

		expect(engine.rootStatuses()[0]?.state).toBe("missing")
		resetCalls()
		engine.onSocketEvent({ type: "reconnecting" })
		trashed.delete(media)
		latest++
		engine.onSocketEvent({ type: "authSuccess" })
		await settle()

		expect(engine.rootStatuses()[0]).toMatchObject({ state: "ready", current: true })
		expect(calls.walks).toBe(1)
	})
})

describe("library index socket drops during a walk", () => {
	// Films being walked, with its listing already taken.
	async function walking(first: boolean): Promise<{ engine: VideoIndexEngine; films: string; walk: Promise<void>; release: () => void }> {
		const { films } = addFilms()
		const engine = first ? engineFor() : await open(films)
		const { held, release } = gate()

		await engine.configure(roots([films, "auto"]))
		walkGate = held
		resetCalls()

		const walk = first ? engine.check(latest) : engine.rescan(films)

		await vi.advanceTimersByTimeAsync(0)
		expect(calls.walks).toBe(1)

		return { engine, films, walk, release }
	}

	function addRonin(films: string): void {
		drive.addFile(films, "Ronin (1998).mkv")
		latest++
	}

	const shown = () => [...titles.values()].map(title => title.title).sort()

	it.each([
		["a rescan", "before", false],
		["a rescan", "after", false],
		["a first scan", "before", true],
		["a first scan", "after", true]
	] as const)("%s missing a change is walked again once the floor passes (socket back %s it lands)", async (_label, back, first) => {
		const { engine, films, walk, release } = await walking(first)

		engine.onSocketEvent({ type: "reconnecting" })
		addRonin(films)

		if (back === "before") {
			engine.onSocketEvent({ type: "authSuccess" })
			release()
			await walk
		} else {
			release()
			await walk
			await settle()
			expect(calls.lastEventIds).toBe(0)
			engine.onSocketEvent({ type: "authSuccess" })
		}

		await settle()

		expect(calls).toMatchObject({ walks: 1, lastEventIds: 1 })
		expect(engine.rootStatuses()[0]?.current).toBe(false)
		expect(shown()).toEqual(["Heat"])

		await vi.advanceTimersByTimeAsync(WALK_FLOOR_MS + 1_000)

		expect(calls.walks).toBe(2)
		expect(engine.rootStatuses()[0]?.current).toBe(true)
		expect(shown()).toEqual(["Heat", "Ronin"])
	})

	it("costs one event id request and no second walk when nothing changed", async () => {
		const { engine, walk, release } = await walking(false)

		engine.onSocketEvent({ type: "reconnecting" })
		engine.onSocketEvent({ type: "authSuccess" })
		release()
		await walk
		await settle()

		expect(calls).toMatchObject({ walks: 1, lastEventIds: 1 })
		expect(engine.rootStatuses()[0]?.current).toBe(true)
	})

	it.each([
		["missing a change", true],
		["with nothing changed", false]
	] as const)("checks a walk that began while the socket was down, %s", async (_label, change) => {
		const { films } = addFilms()
		const engine = await open(films)
		const { held, release } = gate()

		resetCalls()
		engine.onSocketEvent({ type: "reconnecting" })
		walkGate = held

		const walk = engine.rescan(films)

		await vi.advanceTimersByTimeAsync(0)

		if (change) {
			addRonin(films)
		}

		release()
		await walk
		engine.onSocketEvent({ type: "authSuccess" })
		await settle()

		// One for the walk itself, one for the check.
		expect(calls).toMatchObject({ walks: 1, lastEventIds: 2 })
		expect(engine.rootStatuses()[0]?.current).toBe(!change)

		await vi.advanceTimersByTimeAsync(WALK_FLOOR_MS + 1_000)
		expect(calls.walks).toBe(change ? 2 : 1)
		expect(engine.rootStatuses()[0]?.current).toBe(true)
	})

	it("checks a root again that was found current while the socket was down", async () => {
		const { films } = addFilms()
		const engine = await open(films)

		engine.onSocketEvent({ type: "reconnecting" })
		await engine.check(latest)
		resetCalls()
		addRonin(films)
		engine.onSocketEvent({ type: "authSuccess" })
		await settle()

		expect(calls.lastEventIds).toBe(1)
		expect(engine.rootStatuses()[0]?.current).toBe(false)

		await vi.advanceTimersByTimeAsync(WALK_FLOOR_MS + 1_000)
		expect(shown()).toEqual(["Heat", "Ronin"])
	})
})

describe("library index edge cases", () => {
	it("re-lists a directory moved in when the socket dropped before it ran and the check finds no gap", async () => {
		const engine = engineFor()

		await indexedRoot(engine)
		moveMovieIn(engine, engine.rootStatuses()[0]?.uuid ?? "")
		engine.onSocketEvent({ type: "reconnecting" })
		await vi.advanceTimersByTimeAsync(3_000)
		engine.onSocketEvent({ type: "authSuccess" })
		await settle()

		expect(calls.walks).toBe(0)
		expect(engine.rootStatuses()[0]?.current).toBe(true)
		expect([...titles.values()].map(title => title.title).sort()).toEqual(["Heat", "Ronin"])
	})

	// Renames a non-video file in `root` into a movie name, as another device would.
	function renameIntoVideo(engine: VideoIndexEngine, root: string): void {
		const part = [...drive.files.values()].find(
			file => file.parent === root && file.meta.type === "decoded" && file.meta.data.name === "ronin.part"
		)
		const renamed = driveFile(root, "Ronin (1998).mkv", { uuid: part?.uuid ?? hexUuid() })

		drive.files.set(renamed.uuid, renamed)
		engine.onSocketEvent(
			driveEvent(++latest, {
				type: "fileMetadataChanged",
				uuid: renamed.uuid,
				metadata: renamed.meta
			})
		)
	}

	it("walks the roots a renamed file may lie in when its lookup fails twice, once the floor passes", async () => {
		const engine = engineFor()
		const root = await indexedRoot(engine)

		drive.addFile(root, "ronin.part")
		getFileFails = 2
		renameIntoVideo(engine, root)
		await settle()

		expect(calls.getFile).toBe(1)

		await vi.advanceTimersByTimeAsync(LOOKUP_RETRY_MS)

		expect(calls.getFile).toBe(2)
		expect(engine.rootStatuses()[0]?.current).toBe(false)

		await vi.advanceTimersByTimeAsync(WALK_FLOOR_MS)

		expect(calls.walks).toBe(1)
		expect([...titles.values()].map(title => title.title).sort()).toEqual(["Heat", "Ronin"])
	})

	it("tries a renamed file's failed lookup again once the socket is back, and walks nothing when that one lands", async () => {
		const engine = engineFor()
		const root = await indexedRoot(engine)

		drive.addFile(root, "ronin.part")
		getFileFails = 1
		renameIntoVideo(engine, root)
		// The network drops: the lookup and the socket fail together.
		engine.onSocketEvent({ type: "reconnecting" })
		await vi.advanceTimersByTimeAsync(LOOKUP_RETRY_MS * 3)

		expect(calls.getFile).toBe(1)

		engine.onSocketEvent({ type: "authSuccess" })
		await settle()
		await vi.advanceTimersByTimeAsync(WALK_FLOOR_MS)

		expect(calls.getFile).toBe(2)
		expect(calls.walks).toBe(0)
		expect(engine.rootStatuses()[0]?.current).toBe(true)
		expect([...titles.values()].map(title => title.title).sort()).toEqual(["Heat", "Ronin"])
	})

	it("asks once for each file of a bulk rename outside the library, in whatever order the lookups land", async () => {
		const engine = engineFor()

		await indexedRoot(engine)

		const outside = drive.addDir(hexUuid(), "Downloads")
		const releases: (() => void)[] = []

		for (let i = 0; i < 4; i++) {
			const renamed = driveFile(outside, `Heat ${String(i)}.srt`)

			drive.files.set(renamed.uuid, renamed)
			getFileGate = new Promise(resolve => {
				releases.push(resolve)
			})
			engine.onSocketEvent(driveEvent(++latest, { type: "fileMetadataChanged", uuid: renamed.uuid, metadata: renamed.meta }))
		}

		for (const release of releases.reverse()) {
			release()
			await vi.advanceTimersByTimeAsync(0)
		}

		await settle()

		expect(calls.getFile).toBe(4)
		expect(engine.rootStatuses()[0]?.current).toBe(true)
	})

	it("asks again for a file renamed back into a video name while its lookup answered with the name between", async () => {
		const engine = engineFor()
		const root = await indexedRoot(engine)
		const between = driveFile(root, "ronin.part")
		const video = driveFile(root, "Ronin (1998).mkv", { uuid: between.uuid })
		const releases: (() => void)[] = []

		drive.files.set(between.uuid, between)

		// One gate for the lookup out now, one for the next.
		for (const metas of [[video.meta], [between.meta, video.meta]]) {
			getFileGate = new Promise(resolve => {
				releases.push(resolve)
			})

			for (const metadata of metas) {
				engine.onSocketEvent(driveEvent(++latest, { type: "fileMetadataChanged", uuid: between.uuid, metadata }))
			}
		}

		releases[0]?.()
		await vi.advanceTimersByTimeAsync(0)
		drive.files.set(video.uuid, video)
		releases[1]?.()
		await settle()

		expect(calls.getFile).toBe(2)
		expect([...titles.values()].map(title => title.title).sort()).toEqual(["Heat", "Ronin"])
	})

	it("keeps a file renamed away and back, its own lookup done, while another file's lookup is out", async () => {
		const engine = engineFor()
		const root = await indexedRoot(engine)
		const video = drive.addFile(root, "Ronin (1998).mkv")
		const away = driveFile(root, "Ronin (1998).bak", { uuid: video.uuid })
		const other = driveFile(drive.addDir(hexUuid(), "Downloads"), "Other.srt")
		const { held, release } = gate()

		drive.files.set(other.uuid, other)
		engine.onSocketEvent(driveEvent(++latest, { type: "fileNew", file: video }))
		getFileGate = held
		engine.onSocketEvent(driveEvent(++latest, { type: "fileMetadataChanged", uuid: other.uuid, metadata: other.meta }))
		getFileGate = Promise.resolve()

		for (const metadata of [away.meta, video.meta]) {
			engine.onSocketEvent(driveEvent(++latest, { type: "fileMetadataChanged", uuid: video.uuid, metadata }))
		}

		await settle()
		expect([...titles.values()].map(title => title.title).sort()).toEqual(["Heat", "Ronin"])

		release()
		await settle()

		expect(engine.rootStatuses()[0]?.current).toBe(true)
		expect([...titles.values()].map(title => title.title).sort()).toEqual(["Heat", "Ronin"])
	})

	it("walks a root that settled while a failing lookup was out, when its own held rename asked for the same file", async () => {
		const shows = drive.addDir(hexUuid(), "Shows")

		drive.addFile(shows, "ronin.part")

		const first = engineFor()

		first.setWriter(true)
		await first.configure(roots([shows, "auto"]))
		await first.check(latest)
		await settle()
		await first.flush()

		const engine = engineFor()
		const films = await indexedRoot(engine)
		let releaseRead = (): void => undefined
		let releaseLookup = (): void => undefined

		readGate = new Promise(resolve => {
			releaseRead = resolve
		})
		getFileGate = new Promise(resolve => {
			releaseLookup = resolve
		})

		const configuring = engine.configure(roots([films, "auto"], [shows, "auto"]))

		await vi.advanceTimersByTimeAsync(0)
		// Held by the loading root; the loaded one asks for the file.
		renameIntoVideo(engine, shows)
		await vi.advanceTimersByTimeAsync(0)

		expect(calls.getFile).toBe(1)

		releaseRead()
		await configuring
		await engine.check(latest)
		getFileFails = 2
		releaseLookup()
		await settle()
		await vi.advanceTimersByTimeAsync(LOOKUP_RETRY_MS)
		await vi.advanceTimersByTimeAsync(WALK_FLOOR_MS)

		expect(calls.getFile).toBe(2)
		expect([...titles.values()].map(title => title.title).sort()).toEqual(["Heat", "Ronin"])
	})

	it("writes no watermark while a re-listing is out, and the watermark once it landed", async () => {
		const engine = engineFor()

		engine.setWriter(true)

		const root = await indexedRoot(engine)

		moveMovieIn(engine, root)
		await engine.flush()

		expect(newestSnapshot(root)?.header.watermark).toBeNull()

		await settle()
		await engine.flush()

		const mark = watermarks.get(root)
		const written = newestSnapshot(root)

		expect(mark?.generation === written?.header.generation ? mark?.watermark : written?.header.watermark).toBe(latest)
	})

	// The watermark a write leaves, whichever of the snapshot or the record kept apart names the newer generation.
	function writtenWatermark(root: string): bigint | null | undefined {
		const mark = watermarks.get(root)
		const written = newestSnapshot(root)

		return mark?.generation === written?.header.generation ? mark?.watermark : written?.header.watermark
	}

	function gateWalk(): () => void {
		let release = (): void => undefined

		walkGate = new Promise(resolve => {
			release = resolve
		})

		return () => {
			release()
		}
	}

	it("writes no watermark while a walk taking over too many re-listings is out, and the watermark once it landed", async () => {
		const engine = engineFor()

		engine.setWriter(true)

		const root = await indexedRoot(engine)

		await engine.flush()

		const release = gateWalk()

		for (let i = 0; i < 9; i++) {
			moveMovieIn(engine, root)
		}

		await vi.advanceTimersByTimeAsync(0)
		expect(engine.rootStatuses()[0]?.walking).toBe(true)
		await engine.flush()

		expect(writtenWatermark(root)).toBeNull()

		release()
		await settle()
		await engine.flush()

		expect(calls.walks).toBe(1)
		expect(writtenWatermark(root)).toBe(latest)
	})

	it("writes no watermark while a walk under way stands in for a queued re-listing", async () => {
		const engine = engineFor()

		engine.setWriter(true)

		const root = await indexedRoot(engine)

		await engine.flush()
		moveMovieIn(engine, root)

		const release = gateWalk()
		const rescanning = engine.rescan(root)

		// The re-listing's timer fires while the walk is out.
		await settle()
		await engine.flush()

		expect(writtenWatermark(root)).toBeNull()

		release()
		await rescanning
		await settle()
		await engine.flush()

		expect(writtenWatermark(root)).toBe(latest)
		expect([...titles.values()].map(title => title.title).sort()).toEqual(["Heat", "Ronin"])
	})

	it("leaves a root out of date when the walk standing in for its re-listings is stopped", async () => {
		const engine = engineFor()

		engine.setWriter(true)

		const root = await indexedRoot(engine)
		const release = gateWalk()

		for (let i = 0; i < 9; i++) {
			moveMovieIn(engine, root)
		}

		await vi.advanceTimersByTimeAsync(0)
		engine.stopWalk(root)
		release()
		await settle()
		await engine.flush()

		expect(engine.rootStatuses()[0]?.current).toBe(false)
		expect(writtenWatermark(root)).toBeNull()
	})
})

describe("library index snapshot writes", () => {
	it("writes a whole snapshot rather than a watermark naming a generation another writer superseded", async () => {
		const a = engineFor()

		a.setWriter(true)

		const root = await indexedRoot(a)

		await a.flush()

		const b = engineFor()

		await b.configure(roots([root, "auto"]))
		await b.check(latest)

		// Only the writer's index changed (a rescan); then an event that moves both watermarks.
		await a.rescan(root)
		await a.flush()

		const event = driveEvent(++latest, { type: "trashEmpty" })

		a.onSocketEvent(event)
		b.onSocketEvent(event)
		await a.flush()

		expect(watermarks.get(root)).toMatchObject({ generation: 2n, watermark: latest })

		a.setWriter(false)
		b.setWriter(true)

		const next = driveEvent(++latest, { type: "trashEmpty" })

		a.onSocketEvent(next)
		b.onSocketEvent(next)
		await b.flush()

		calls = { walks: 0, lastEventIds: 0, getFile: 0 }

		const c = engineFor()

		await c.configure(roots([root, "auto"]))
		await c.check(latest)

		expect(calls.walks).toBe(0)
		expect(c.rootStatuses()[0]?.current).toBe(true)
	})

	it("overwrites a torn newer slot, never the intact one the snapshot loaded from", async () => {
		const first = engineFor()

		first.setWriter(true)

		const root = await indexedRoot(first)

		await first.flush()
		first.onSocketEvent(driveEvent(++latest, { type: "fileNew", file: drive.addFile(root, "Ronin (1998).mkv") }))
		await first.flush()

		const newest = snapshots.get(root)?.[1]

		if (newest === null || newest === undefined) {
			throw new Error("no second slot")
		}

		newest.set([(newest.at(-1) ?? 0) ^ 0xff], newest.length - 1)

		const second = engineFor()

		second.setWriter(true)
		await second.configure(roots([root, "auto"]))
		second.onSocketEvent(driveEvent(++latest, { type: "fileNew", file: drive.addFile(root, "Heat 2 (2026).mkv") }))
		await second.check(latest)
		await second.flush()

		expect(generationsOf(root)).toEqual([1n, 3n])
	})

	it("leaves no snapshot behind for a root removed while its write was out", async () => {
		let release = (): void => undefined

		writeGate = new Promise(resolve => {
			release = resolve
		})

		const engine = engineFor()

		engine.setWriter(true)

		const root = await indexedRoot(engine)
		const flushing = engine.flush()

		await engine.configure([])
		release()
		await flushing
		await settle()

		expect(snapshots.has(root)).toBe(false)
		expect(watermarks.has(root)).toBe(false)
	})
})

describe("library index scan stop", () => {
	function gateWalks(): () => void {
		let release = (): void => undefined

		walkGate = new Promise(resolve => {
			release = resolve
		})

		return () => {
			release()
		}
	}

	async function firstScanStopped(engine: VideoIndexEngine): Promise<{ root: string; release: () => void; checking: Promise<void> }> {
		const root = drive.addDir(hexUuid(), "Films")

		drive.addFile(drive.addDir(root, "Heat (1995)"), "Heat (1995).mkv")

		const release = gateWalks()

		await engine.configure(roots([root, "auto"]))

		const checking = engine.check(latest)

		await vi.advanceTimersByTimeAsync(0)
		expect(engine.rootStatuses()[0]?.walking).toBe(true)
		engine.stopWalk(root)

		return { root, release, checking }
	}

	it("flags a stopped first scan incomplete at once, then drops its result when it lands", async () => {
		const engine = engineFor()
		const { release, checking } = await firstScanStopped(engine)

		expect(engine.rootStatuses()[0]).toMatchObject({ walking: false, incomplete: true, state: "error" })

		release()
		await checking
		await settle()

		expect(titles.size).toBe(0)
		expect(engine.rootStatuses()[0]).toMatchObject({ walking: false, incomplete: true, state: "error", videos: 0 })
	})

	it("walks a stopped root again only when a rescan asks, not on the next check or configuration", async () => {
		const engine = engineFor()
		const { root, release, checking } = await firstScanStopped(engine)

		release()
		await checking
		await settle()

		expect(engine.needsCheck()).toBe(false)
		await engine.configure(roots([root, "movies"]))
		await engine.check(latest)
		await vi.advanceTimersByTimeAsync(WALK_FLOOR_MS + 1_000)
		expect(calls.walks).toBe(1)

		await engine.rescan(root)
		await settle()

		expect(calls.walks).toBe(2)
		expect(engine.rootStatuses()[0]).toMatchObject({ state: "ready", incomplete: false })
	})

	it("keeps the previous index when a rescan is stopped", async () => {
		const engine = engineFor()
		const root = await indexedRoot(engine)

		drive.addFile(drive.addDir(root, "Alien (1979)"), "Alien (1979).mkv")

		const release = gateWalks()
		const rescanning = engine.rescan(root)

		engine.stopWalk(root)

		expect(engine.rootStatuses()[0]).toMatchObject({ walking: false, state: "ready", incomplete: true })

		release()
		await rescanning
		await settle()

		expect([...titles.values()].map(title => title.title)).toEqual(["Heat"])
		expect(engine.rootStatuses()[0]).toMatchObject({ state: "ready", incomplete: true })
	})

	it("a root that was current stays current after a stopped rescan, with the events delivered meanwhile", async () => {
		const engine = engineFor()
		const root = await indexedRoot(engine)

		expect(engine.rootStatuses()[0]?.current).toBe(true)

		const release = gateWalks()
		const rescanning = engine.rescan(root)

		engine.stopWalk(root)

		const alien = drive.addFile(drive.addDir(root, "Alien (1979)"), "Alien (1979).mkv")

		engine.onSocketEvent(driveEvent(++latest, { type: "folderSubCreated", dir: drive.dirs.get(alien.parent) ?? driveDir(root, "x") }))
		engine.onSocketEvent(driveEvent(++latest, { type: "fileNew", file: alien }))
		release()
		await rescanning
		await settle()

		expect(engine.rootStatuses()[0]?.current).toBe(true)
		expect([...titles.values()].map(title => title.title).sort()).toEqual(["Alien", "Heat"])
	})

	it("shows a root trashed while its stopped walk was out as missing", async () => {
		const engine = engineFor()
		const root = await indexedRoot(engine)
		let release = (): void => undefined

		walkGate = new Promise(resolve => {
			release = resolve
		})
		goneRoots.add(root)

		const rescanning = engine.rescan(root)

		engine.stopWalk(root)
		release()
		await rescanning

		expect(engine.rootStatuses()[0]?.state).toBe("missing")
	})

	it("takes a stopped walk back when a rescan is asked for while it is still out", async () => {
		const engine = engineFor()
		const root = await indexedRoot(engine)

		drive.addFile(drive.addDir(root, "Alien (1979)"), "Alien (1979).mkv")

		const release = gateWalks()
		const rescanning = engine.rescan(root)

		engine.stopWalk(root)

		const again = engine.rescan(root)

		expect(engine.rootStatuses()[0]?.walking).toBe(true)

		release()
		await Promise.all([rescanning, again])
		await settle()

		expect(calls.walks).toBe(1)
		expect([...titles.values()].map(title => title.title).sort()).toEqual(["Alien", "Heat"])
		expect(engine.rootStatuses()[0]?.incomplete).toBe(false)
	})

	it("reads a scan as under way until its result is classified, so it ends with the new count", async () => {
		const root = drive.addDir(hexUuid(), "Films")

		drive.addFile(drive.addDir(root, "Heat (1995)"), "Heat (1995).mkv")
		drive.addFile(drive.addDir(root, "Alien (1979)"), "Alien (1979).mkv")

		const engine = engineFor()
		const ended: number[] = []
		let walking = false

		engine.subscribe(update => {
			const status = update.type === "roots" ? update.roots[0] : undefined

			if (status === undefined) {
				return
			}

			if (walking && !status.walking) {
				ended.push(status.videos)
			}

			walking = status.walking
		})

		await engine.configure(roots([root, "auto"]))
		await engine.check(latest)
		await settle()

		expect(ended).toEqual([2])
	})

	it("flags a failed walk incomplete until a complete one lands", async () => {
		const engine = engineFor()
		const root = await indexedRoot(engine)

		walkFails = 1
		await engine.rescan(root)

		expect(engine.rootStatuses()[0]).toMatchObject({ state: "ready", incomplete: true })

		await engine.rescan(root)

		expect(engine.rootStatuses()[0]?.incomplete).toBe(false)
	})
})

describe("library index checks", () => {
	it("walks a new root even when the latest event id can't be read, and reports a walk that fails too", async () => {
		const root = drive.addDir(hexUuid(), "Films")

		drive.addFile(drive.addDir(root, "Heat (1995)"), "Heat (1995).mkv")

		const engine = engineFor()

		engine.onSocketEvent({ type: "reconnecting" })
		lastIdFails = 1
		await engine.configure(roots([root, "auto"]))
		await engine.check()
		await settle()

		expect(engine.rootStatuses()[0]).toMatchObject({ state: "ready", incomplete: false })
		expect([...titles.values()].map(title => title.title)).toEqual(["Heat"])

		const other = drive.addDir(hexUuid(), "More")

		lastIdFails = 2
		await engine.configure(roots([root, "auto"], [other, "auto"]))
		await engine.check()
		await settle()

		expect(engine.rootStatuses().find(status => status.uuid === other)).toMatchObject({
			state: "error",
			incomplete: true,
			walking: false
		})
	})

	it("reads a root whose only stored walk was partial as incomplete after a reload", async () => {
		const first = engineFor()

		first.setWriter(true)
		walkResult = raw => ({ ...raw, files: [...raw.files, driveFile(hexUuid(), "Orphan.mkv")] })

		const root = drive.addDir(hexUuid(), "Films")

		drive.addFile(drive.addDir(root, "Heat (1995)"), "Heat (1995).mkv")
		await first.configure(roots([root, "auto"]))
		await first.check(latest)
		await settle()
		await first.flush()

		expect(first.rootStatuses()[0]?.incomplete).toBe(true)

		const second = engineFor()

		await second.configure(roots([root, "auto"]))

		expect(second.rootStatuses()[0]).toMatchObject({ state: "ready", incomplete: true })
	})

	it("leaves Filen's own directory out of a drive-root library, walked or created later", async () => {
		const driveRoot = hexUuid()
		const dotFilen = drive.addDir(driveRoot, ".filen")

		driveRootUuid = driveRoot
		drive.addFile(drive.addDir(dotFilen, "Chat Uploads"), "clip.mp4")
		drive.addFile(drive.addDir(driveRoot, "Heat (1995)"), "Heat (1995).mkv")

		const engine = engineFor()

		await engine.configure(roots([driveRoot, "auto"]))
		await engine.check(latest)
		await settle()

		expect([...titles.values()].map(title => title.title)).toEqual(["Heat"])

		const again = driveDir(driveRoot, ".Filen")

		engine.onSocketEvent(driveEvent(++latest, { type: "folderSubCreated", dir: again }))
		engine.onSocketEvent(driveEvent(++latest, { type: "fileNew", file: driveFile(again.uuid, "clip 2.mp4") }))
		await settle()

		expect([...titles.values()].map(title => title.title)).toEqual(["Heat"])
	})
})

describe("library catalog queries", () => {
	// Real macrotasks (only timeouts are faked): every pending slice and reaction runs.
	const flush = (): Promise<void> =>
		new Promise(resolve => {
			setImmediate(resolve)
		})

	it("shares a grid order's warm-up, answers only from a held order, and stops a warm-up nobody waits for", async () => {
		// Slices end only when the test lets them, so calls can come and go mid warm-up.
		let releases: (() => void)[] = []
		const release = (): void => {
			const pending = releases

			releases = []
			pending.forEach(resolve => {
				resolve()
			})
		}
		const engine = engineFor(memoryCatalogStore(), () => new Promise(resolve => releases.push(resolve)))
		const root = drive.addDir(hexUuid(), "Films")

		drive.addFile(drive.addDir(root, "Heat (1995)"), "Heat (1995).mkv")
		drive.addFile(drive.addDir(root, "Ronin (1998)"), "Ronin (1998).mkv")

		const configured = engine.configure(roots([root, "auto"])).then(() => engine.check(latest))

		for (let i = 0; i < 50; i++) {
			release()
			await flush()
			await vi.advanceTimersByTimeAsync(1_000)
		}

		await configured

		const grid = Object.getOwnPropertyDescriptor(VideoCatalog.prototype, "grid")?.value as VideoCatalog["grid"]
		const gridWarmSteps = Object.getOwnPropertyDescriptor(VideoCatalog.prototype, "gridWarmSteps")
			?.value as VideoCatalog["gridWarmSteps"]
		const answeredFromHeld: boolean[] = []
		const cancelledSeen: boolean[] = []

		vi.spyOn(VideoCatalog.prototype, "grid").mockImplementation(function (this: VideoCatalog, query, start, count) {
			answeredFromHeld.push(this.hasGrid(query))

			return grid.call(this, query, start, count)
		})

		const warmUps = vi.spyOn(VideoCatalog.prototype, "gridWarmSteps").mockImplementation(function* (
			this: VideoCatalog,
			query,
			cancelled
		) {
			// Three slices' worth of work before the real build.
			for (let step = 0; step < 3; step++) {
				const until = performance.now() + 8

				while (performance.now() < until) {
					// Busy: the slice runs out.
				}

				if (cancelled()) {
					cancelledSeen.push(true)

					return
				}

				yield
			}

			yield* gridWarmSteps.call(this, query, cancelled)
		})

		const byYear: GridQuery = { source: { kind: "movies" }, prefs: { ...DEFAULT_GRID_PREFS, sort: "year" }, query: "", seed: 1 }
		const first = engine.catalogGrid(byYear, 0, 10, 1)
		const second = engine.catalogGrid(byYear, 0, 10, 2)

		await flush()
		engine.catalogAbandon(1)

		await expect(first).rejects.toBeInstanceOf(CatalogCallAbandoned)

		for (let i = 0; i < 10; i++) {
			release()
			await flush()
		}

		expect((await second).total).toBe(2)
		expect(warmUps).toHaveBeenCalledTimes(1)
		expect(cancelledSeen).toEqual([])

		const byAdded: GridQuery = { ...byYear, prefs: { ...DEFAULT_GRID_PREFS, sort: "added" } }
		const third = engine.catalogGrid(byAdded, 0, 10, 3)

		await flush()
		engine.catalogAbandon(3)

		await expect(third).rejects.toBeInstanceOf(CatalogCallAbandoned)

		for (let i = 0; i < 10; i++) {
			release()
			await flush()
		}

		expect(cancelledSeen).toEqual([true])
		expect(answeredFromHeld).toEqual([true])
		vi.restoreAllMocks()
	})
})
