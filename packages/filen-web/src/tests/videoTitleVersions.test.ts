import { describe, expect, it } from "vitest"
import {
	applyLibraryOverrides,
	classifyVideoLibrary,
	episodeOverrideKey,
	selectNextUp,
	selectSeriesPrimaryAction,
	type HomeIndex,
	type ItemRec,
	type LibraryOverride,
	type LibraryRootType
} from "@filen/shared/videos"
import {
	LibraryFiles,
	buildHomeItemsSteps,
	buildTitleDetail,
	buildTitlesSteps,
	type VideoEpisodeView,
	type VideoHomeItem,
	type VideoTitleDetail,
	type VideoTitleView
} from "@/workers/videoIndex/view.logic"
import type { IndexFile } from "@/workers/videoIndex/rootIndex.logic"
import { allItems, catalogContent } from "@/workers/videoIndex/catalog.logic"
import { catalogKey, decodeCatalog, encodeCatalog } from "@/workers/videoIndex/catalogFile.logic"
import { titlePlay } from "@/features/videos/lib/homeRows.logic"
import { buildVideoSearchIndex, searchVideos } from "@/features/videos/lib/search.logic"
import { episodeOrder } from "@/features/videos/lib/player/watchTarget.logic"
import { defaultPart, defaultVersion, entriesByStableUuid, episodeWatch, titleHomeItems } from "@/features/videos/lib/titleDetail.logic"
import { buildVideoHomeIndex } from "@/features/videos/lib/titleWatch.logic"
import { episodeSubject } from "@/features/videos/lib/corrections.logic"
import { homeRows, progress, watched } from "@/tests/support/videoHome"

// Which file a title plays, from real file names through the classifier: a version in a container that can't be played
// never stands in the way of one that can, and dated episodes play in date order. A file's stable uuid is its name.

const NOW = Date.UTC(2026, 9, 1)

function drain<T>(steps: Generator<void, T>): T {
	for (;;) {
		const step = steps.next()

		if (step.done === true) {
			return step.value
		}
	}
}

interface Library {
	files: LibraryFiles
	titles: VideoTitleView[]
	items: VideoHomeItem[]
}

function libraryOf(
	paths: readonly (string | { path: string; stableUuid: string })[],
	{ type = "shows", overrides = {} }: { type?: LibraryRootType; overrides?: Record<string, LibraryOverride> } = {}
): Library {
	const dirs = new Map<string, { uuid: string; parent: string; name: string }>()
	const files = paths.map((entry): IndexFile => {
		const path = typeof entry === "string" ? entry : entry.path
		const names = path.split("/")
		const name = names.pop() ?? ""
		let parent = "root"

		for (const dir of names) {
			const uuid = `${parent}/${dir}`

			dirs.set(uuid, { uuid, parent, name: dir })
			parent = uuid
		}

		return {
			uuid: `${name}-u`,
			stableUuid: typeof entry === "string" ? name : entry.stableUuid,
			parent,
			name,
			size: 2_000_000_000,
			metaSize: 2_000_000_000,
			chunks: 2,
			timestamp: 1,
			created: 1,
			modified: 1,
			dateAdded: 1,
			tombstoneAt: 0,
			tombstoneWalks: 0,
			key: "",
			keyVersion: 3,
			mime: "",
			region: "",
			bucket: "",
			canMakeThumbnail: false,
			favorited: false
		}
	})
	const corrected = applyLibraryOverrides({
		library: classifyVideoLibrary({ roots: [{ uuid: "root", name: "Library", type }], dirs: [...dirs.values()], files }),
		overrides,
		stableUuidOf: file => files[file]?.stableUuid,
		nameOf: file => files[file]?.name
	})
	const libraryFiles = new LibraryFiles({ ...corrected, files, rootUuids: ["root"] })

	return {
		files: libraryFiles,
		titles: drain(buildTitlesSteps(libraryFiles)),
		items: drain(buildHomeItemsSteps(libraryFiles, () => ""))
	}
}

function only(library: Library): { title: VideoTitleView; detail: VideoTitleDetail } {
	const title = library.titles[0]
	const detail = title === undefined ? null : buildTitleDetail(library.files, title)

	if (title === undefined || detail === null || library.titles.length !== 1) {
		throw new Error(`expected one title, got ${String(library.titles.length)}`)
	}

	return { title, detail }
}

function episodesOf(library: Library): VideoEpisodeView[] {
	const { detail } = only(library)

	return detail.kind === "series" ? detail.seasons.flatMap(season => season.episodes) : []
}

function indexOf(items: readonly VideoHomeItem[], records: [string, ItemRec][] = []): HomeIndex {
	return buildVideoHomeIndex({
		items,
		watchItems: Object.fromEntries(records),
		lastPlayedCeilingMs: undefined,
		durationOf: () => null
	})
}

function itemOf(items: readonly VideoHomeItem[], stableUuid: string): VideoHomeItem {
	const item = items.find(entry => entry.stableUuid === stableUuid)

	if (item === undefined) {
		throw new Error(`no item ${stableUuid}`)
	}

	return item
}

describe("a title with a version that can't be played", () => {
	const wmv = "Show S01E02 1080p.wmv"
	const mp4 = "Show S01E02 720p.mp4"

	it.each([
		["listed first", [wmv, mp4]],
		["listed last", [mp4, wmv]]
	])("plays an episode's playable version (the other %s)", (_, names) => {
		const library = libraryOf(names.map(name => `Show/Season 1/${name}`))
		const { title, detail } = only(library)
		const [episode] = episodesOf(library)

		if (episode === undefined) {
			throw new Error("no episode")
		}

		// The picker order, and with it the correction's key, stays the classifier's.
		expect(episode.versions.map(version => version.parts[0]?.file.stableUuid)).toEqual([wmv, mp4])
		expect(episodeSubject(title.id, episode)?.key).toBe(episodeOverrideKey(wmv))

		expect(defaultPart(episode.versions)?.file.stableUuid).toBe(mp4)
		expect(episodeWatch(episode.versions, new Map()).stableUuid).toBe(mp4)
		expect(title).toMatchObject({ unsupported: false, container: "mp4", height: 720, primary: { stableUuid: mp4 } })

		for (const items of [library.items, titleHomeItems(detail)]) {
			expect(titlePlay({ index: indexOf(items) }, title)?.stableUuid).toBe(mp4)
		}
	})

	it("still finds an episode's correction under its first file", () => {
		const library = libraryOf([`Show/Season 1/${wmv}`, `Show/Season 1/${mp4}`], {
			overrides: { [episodeOverrideKey(wmv)]: { title: "Renamed" } }
		})
		const [episode] = episodesOf(library)

		expect(episode?.title).toBe("Renamed")
		expect(episode?.original?.title).not.toBe("Renamed")
	})

	it("keeps Play on the playable version after the other one was played last", () => {
		const library = libraryOf([`Show/Season 1/${wmv}`, `Show/Season 1/${mp4}`])
		const [episode] = episodesOf(library)
		const versions = episode?.versions ?? []
		const other = progress(itemOf(library.items, wmv), { pos: 1000, dur: 3000, at: NOW })
		const played = entriesByStableUuid(indexOf(library.items, [other]))

		expect(episodeWatch(versions, played)).toEqual({ played: false, progress: null, remainingSec: null, stableUuid: mp4 })
		expect(defaultVersion(versions, played)).toBe(1)

		const both = entriesByStableUuid(
			indexOf(library.items, [other, progress(itemOf(library.items, mp4), { pos: 600, dur: 3000, at: NOW - 1000 })])
		)

		expect(episodeWatch(versions, both)).toMatchObject({ progress: 0.2, stableUuid: mp4 })
	})

	it("starts a movie on its playable version", () => {
		const library = libraryOf(["Trip (1999)/Trip (1999).mpg", "Trip (1999)/Trip (1999) - 720p.mp4"], { type: "movies" })
		const { title, detail } = only(library)
		const versions = detail.kind === "movie" ? detail.versions : []

		expect(versions.map(version => version.parts[0]?.container)).toEqual(["mpg", "mp4"])
		expect(defaultVersion(versions, new Map())).toBe(1)
		expect(title.primary?.stableUuid).toBe("Trip (1999) - 720p.mp4")
	})

	it("shows the resume point of the movie version Play starts", () => {
		const { titles, items } = libraryOf(["Trip (1999)/Trip (1999).mpg", "Trip (1999)/Trip (1999) - 720p.mp4"], { type: "movies" })
		const other = progress(itemOf(items, "Trip (1999).mpg"), { pos: 2400, dur: 3000, at: NOW })
		const playable = "Trip (1999) - 720p.mp4"
		const cards = (records: [string, ItemRec][]): Record<string, unknown[]> =>
			Object.fromEntries(
				homeRows({ titles, items, records, now: NOW }).map(row => [
					row.kind,
					row.cards.map(card => [card.play, card.resumeSec, card.progress])
				])
			)

		const both = cards([other, progress(itemOf(items, playable), { pos: 1200, dur: 3000, at: NOW - 1000 })])

		expect(both["continue"]).toEqual([[playable, 1200, 0.4]])
		expect(both["movies"]).toEqual([[playable, 1200, 0.4]])

		// The other version alone has no resume point Play could use.
		const single = cards([other])

		expect(single["continue"]).toBeUndefined()
		expect(single["movies"]).toEqual([[playable, 0, null]])
	})

	it("keeps the first version when none can be played", () => {
		const library = libraryOf(["Show/Season 1/Show S01E01 720p.wmv", "Show/Season 1/Show S01E01 1080p.wmv"])
		const { title } = only(library)
		const [episode] = episodesOf(library)

		expect(title).toMatchObject({ unsupported: true, primary: { stableUuid: "Show S01E01 1080p.wmv" } })
		expect(defaultPart(episode?.versions ?? [])).toMatchObject({ unsupported: true, height: 1080 })
		expect(defaultVersion(episode?.versions ?? [], new Map())).toBe(0)
	})

	it("finds the episode by name with its playable version", () => {
		const library = libraryOf(["Show/Season 1/Show S01E01 Pilot 1080p.wmv", "Show/Season 1/Show S01E01 Pilot 720p.mp4"])
		const groups = searchVideos({ index: buildVideoSearchIndex(library), query: "pilot" })

		expect(groups.map(group => [group.kind, group.results.map(result => result.item?.stableUuid)])).toEqual([
			["episodes", ["Show S01E01 Pilot 720p.mp4"]]
		])
	})
})

describe("a series named by date", () => {
	const names = Array.from({ length: 12 }, (_, i) => `The Daily Show 2023-05-${String(i + 10)} Guest.mkv`)
	const library = libraryOf([...names.map(name => `The Daily Show/${name}`), "The Daily Show/Specials/The Daily Show S00E01.mkv"])
	const { title, detail } = only(library)

	it.each([
		["the library's list", library.items],
		["the series page", titleHomeItems(detail)]
	])("continues after the last watched episode, from %s", (_, items) => {
		const action = (records: [string, ItemRec][]): string => {
			const picked = selectSeriesPrimaryAction({ index: indexOf(items, records), seriesId: title.id })

			return picked === null ? "none" : `${picked.type}:${picked.entry.video.id}`
		}
		const seen = names.slice(0, 5).map((name, i): [string, ItemRec] => watched(itemOf(items, name), NOW + i))
		const sixth = names[5] ?? ""

		expect(action([])).toBe(`playFirst:${names[0] ?? ""}`)
		expect(action(seen)).toBe(`play:${sixth}`)
		expect(action([...seen, progress(itemOf(items, sixth), { pos: 1000, dur: 3000, at: NOW })])).toBe(`resume:${sixth}`)
	})
})

describe("a dated episode corrected to a number", () => {
	const moved = "Show 2023-05-12.mkv"
	const names = ["Show S01E01.mkv", "Show S01E02.mkv", "Show S01E03.mkv", moved, "Show S01E05.mkv", "Show S01E06.mkv"]
	const library = libraryOf(
		names.map(name => `Show/Season 1/${name}`),
		{ overrides: { [episodeOverrideKey(moved)]: { kind: "episode", season: 1, episode: 4 } } }
	)
	const { title, detail } = only(library)

	it.each([
		["the library's list", library.items],
		["the series page", titleHomeItems(detail)]
	])("plays in its number's place, as the player's order has it, from %s", (_, items) => {
		expect(itemOf(items, moved)).toMatchObject({ season: 1, episode: 4, date: 20230512 })
		expect(detail.kind === "series" ? episodeOrder(detail).map(episode => episode.episode) : []).toEqual([1, 2, 3, 4, 5, 6])

		for (let seen = 1; seen < names.length; seen++) {
			const index = indexOf(
				items,
				names.slice(0, seen).map((name, i) => watched(itemOf(items, name), NOW + i))
			)

			expect(selectSeriesPrimaryAction({ index, seriesId: title.id })).toMatchObject({
				type: "play",
				entry: { video: { id: names[seen] } }
			})
			expect(selectNextUp({ index, now: NOW }).map(next => next.entry.video.id)).toEqual([names[seen]])
		}
	})
})

describe("a title's detail hash", () => {
	it("changes when a sidecar subtitle is renamed", () => {
		const hash = (subtitle: string): number | undefined =>
			only(
				libraryOf(["Heat (1995)/Heat (1995).mkv", { path: `Heat (1995)/${subtitle}`, stableUuid: "subtitle" }], { type: "movies" })
			).title.detailHash

		// Both read as Portuguese with nothing else to tell them apart.
		expect(hash("Heat (1995).pt-BR.srt")).not.toBe(hash("Heat (1995).pt-PT.srt"))
		expect(hash("Heat (1995).pt-BR.srt")).toBe(hash("Heat (1995).pt-BR.srt"))
	})
})

describe("a movie split into several files", () => {
	const parts = ["Dune (2021)/Dune (2021) cd1.mkv", "Dune (2021)/Dune (2021) cd2.mkv"]

	it("says so on its item, also in the persisted catalog", () => {
		const stack = libraryOf(parts, { type: "movies" })
		const single = libraryOf(parts.slice(0, 1), { type: "movies" })

		expect(stack.items.map(item => item.stacked)).toEqual([true])
		expect(single.items.map(item => item.stacked)).toEqual([undefined])

		for (const library of [stack, single]) {
			const key = catalogKey("roots")
			const content = decodeCatalog(
				encodeCatalog({ content: catalogContent(library.titles, library.items), key, generation: 1n }),
				key
			)

			expect(content === null ? null : allItems(content.items)).toEqual(library.items)
		}
	})

	it("drops a resume point in a part that is gone, on its page and at home", () => {
		const record = (item: VideoHomeItem): [string, ItemRec][] => {
			const [key, rec] = progress(item, { pos: 4800, dur: 7500, at: NOW })

			return [[key, { ...rec, ...(rec.p === undefined ? {} : { p: { ...rec.p, part: 1 } }) }]]
		}

		for (const [names, inProgress] of [
			[parts, true],
			[parts.slice(0, 1), false]
		] as const) {
			const library = libraryOf(names, { type: "movies" })
			const records = library.items.flatMap(record)

			for (const items of [library.items, titleHomeItems(only(library).detail)]) {
				const index = buildVideoHomeIndex({
					items,
					watchItems: Object.fromEntries(records),
					lastPlayedCeilingMs: undefined,
					durationOf: () => 3720
				})

				expect(index.entries.map(entry => entry.state.inProgress)).toEqual([inProgress])
			}
		}
	})
})
