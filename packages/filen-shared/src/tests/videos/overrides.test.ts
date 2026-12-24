import { describe, expect, it } from "vitest"
import {
	activeLibraryOverrides,
	applyLibraryOverrides,
	classifyVideoLibrary,
	emptyLibraryConfig,
	newSeriesId,
	parseLibraryConfig,
	splitMergeKeysOf,
	splitOverrideKey,
	rawLibraryOverride,
	titleOverrideKey,
	withLibraryOverride,
	type LibraryOverride,
	type LibraryScanInput
} from "@filen/shared/videos"
import { fixtureInput, summarize, type FixtureRoot } from "./libraryFixture"
import { rng } from "./mulberry32"

function corrected(
	roots: readonly FixtureRoot[],
	overrides: Record<string, LibraryOverride>,
	order?: (input: LibraryScanInput) => LibraryScanInput
) {
	const built: LibraryScanInput = fixtureInput(roots)
	const input = order === undefined ? built : order(built)
	const scan = { ...input, splitMergeKeys: splitMergeKeysOf(overrides) }
	const result = applyLibraryOverrides({
		library: classifyVideoLibrary(scan),
		overrides,
		stableUuidOf: file => input.files[file]?.uuid,
		nameOf: file => input.files[file]?.name
	})

	return { ...result, summary: summarize(result.library, input) }
}

const MOVIES: FixtureRoot = {
	name: "M",
	type: "movies",
	paths: ["Heat (1995)/Heat (1995).mkv", "Loose Clip.mp4", "Arrival (2016).mkv"]
}

const SHOWS: FixtureRoot = {
	name: "S",
	type: "shows",
	paths: ["Andor/Season 1/Andor S01E01.mkv", "Andor/Season 1/Andor S01E02.mkv", "Andor/Season 2/Andor S02E01.mkv"]
}

describe("applyLibraryOverrides", () => {
	it("returns the classification untouched without corrections", () => {
		const input = fixtureInput([MOVIES])
		const library = classifyVideoLibrary(input)
		const result = applyLibraryOverrides({
			library,
			overrides: {},
			stableUuidOf: file => input.files[file]?.uuid,
			nameOf: file => input.files[file]?.name
		})

		expect(result.library).toBe(library)
		expect(result.hidden.size).toBe(0)
	})

	it("renames a directory's movie and a single-file movie by their keys, with sort names", () => {
		const { library } = corrected([MOVIES], {
			"d:M/Heat (1995)": { title: "Heat: Director's Cut", year: 1996 },
			"s:M/Arrival (2016).mkv": { title: "The Arrival" }
		})
		const heat = library.movies.find(movie => movie.id === "M/Heat (1995)")
		const arrival = library.movies.find(movie => movie.id === "M/Arrival (2016).mkv")

		expect(heat).toMatchObject({ title: "Heat: Director's Cut", year: 1996 })
		expect(arrival).toMatchObject({ title: "The Arrival", sortName: "Arrival", year: 2016 })
	})

	it("takes the year off a movie, a series and an episode shown as a movie for a year of 0", () => {
		const roots: FixtureRoot[] = [MOVIES, { name: "S", type: "shows", paths: ["Space (1999)/Season 1/Space S01E01.mkv"] }]
		const { summary } = corrected(roots, { "d:M/Heat (1995)": { year: 0 }, "d:S/Space (1999)": { year: 0 } })

		expect(corrected(roots, {}).summary.series).toMatchObject([{ title: "Space", year: 1999 }])
		expect(summary.movies.find(movie => movie.title === "Heat")?.year).toBe(0)
		expect(summary.series).toMatchObject([{ title: "Space", year: 0 }])
		expect(
			corrected(roots, { "s:S/Space (1999)/Season 1/Space S01E01.mkv": { kind: "movie", title: "Space", year: 0 } }).summary.movies
		).toContainEqual(expect.objectContaining({ title: "Space", year: 0 }))
	})

	it("keys a title by `s:` only when its id is one of its files", () => {
		expect(titleOverrideKey({ id: "f1", stableUuids: ["f0", "f1"] })).toBe("s:f1")
		expect(titleOverrideKey({ id: "dir", stableUuids: ["f0"] })).toBe("d:dir")
	})

	it("shows a movie as another video and another video as a movie, keeping ids", () => {
		const { library } = corrected([MOVIES], {
			"d:M/Heat (1995)": { kind: "other" },
			"s:M/Loose Clip.mp4": { kind: "movie", title: "Loose", year: 2001 }
		})

		expect(library.movies.map(movie => movie.id).sort()).toEqual(["M/Arrival (2016).mkv", "M/Loose Clip.mp4"])
		expect(library.movies.find(movie => movie.id === "M/Loose Clip.mp4")).toMatchObject({ title: "Loose", year: 2001 })
		expect(library.others.map(other => other.id)).toEqual(["M/Heat (1995)"])
	})

	it("makes a movie an episode of an existing series, keeping its title, or of a new series of its own", () => {
		const into = corrected([MOVIES, SHOWS], {
			"s:M/Arrival (2016).mkv": { kind: "episode", season: 2, episode: 5, mergeInto: "d:S/Andor" }
		})

		expect(into.library.movies.map(movie => movie.id)).not.toContain("M/Arrival (2016).mkv")
		expect(into.summary.series[0]?.seasons[2]).toEqual(["E1  = S/Andor/Season 2/Andor S02E01.mkv", "E5 Arrival = M/Arrival (2016).mkv"])

		const own = corrected([MOVIES], { "d:M/Heat (1995)": { kind: "episode", season: 1, episode: 1, title: "Pilot" } })

		expect(own.library.series).toHaveLength(1)
		expect(own.library.series[0]).toMatchObject({ id: newSeriesId("M/Heat (1995)"), title: "Heat" })
		expect(own.summary.series[0]?.seasons[1]).toEqual(["E1 Pilot = M/Heat (1995)/Heat (1995).mkv"])
		// Stored under the directory's key, not the file's: the episode carries it.
		expect(own.episodeKeys.get("M/Heat (1995)/Heat (1995).mkv")).toBe("d:M/Heat (1995)")
	})

	it("takes an episode out of its series as a movie or other video, dropping an emptied season", () => {
		const { library, summary } = corrected([SHOWS], {
			"s:S/Andor/Season 2/Andor S02E01.mkv": { kind: "movie", title: "Andor: The Movie", year: 2025 },
			"s:S/Andor/Season 1/Andor S01E02.mkv": { kind: "other" }
		})

		expect(library.movies).toHaveLength(1)
		expect(library.movies[0]).toMatchObject({ id: "S/Andor/Season 2/Andor S02E01.mkv", title: "Andor: The Movie", year: 2025 })
		expect(library.others.map(other => other.id)).toEqual(["S/Andor/Season 1/Andor S01E02.mkv"])
		expect(Object.keys(summary.series[0]?.seasons ?? {})).toEqual(["1", "2"])
		expect(summary.series[0]?.seasons[1]).toHaveLength(1)
	})

	it("renumbers an episode within its series", () => {
		const { summary } = corrected([SHOWS], {
			"s:S/Andor/Season 1/Andor S01E02.mkv": { kind: "episode", season: 1, episode: 7, title: "Moved" }
		})

		expect(summary.series[0]?.seasons[1]).toEqual([
			"E1  = S/Andor/Season 1/Andor S01E01.mkv",
			"E7 Moved = S/Andor/Season 1/Andor S01E02.mkv"
		])
	})

	it("merges a series into another (following a chain, ignoring loops)", () => {
		const roots: FixtureRoot[] = [
			{ name: "A", type: "shows", paths: ["Show/Season 1/Show S01E01.mkv"] },
			{ name: "B", type: "shows", paths: ["Show (US)/Season 1/Show (US) S01E02.mkv", "Other/Season 1/Other S01E01.mkv"] }
		]
		const merged = corrected(roots, { "d:B/Show (US)": { mergeInto: "d:A/Show" } })

		expect(merged.library.series.map(series => series.id).sort()).toEqual(["A/Show", "B/Other"])
		expect(merged.library.series.find(series => series.id === "A/Show")?.roots).toEqual([0, 1])
		expect(merged.summary.series.find(series => series.title === "Show")?.seasons[1]).toHaveLength(2)

		const loop = corrected(roots, { "d:B/Show (US)": { mergeInto: "d:A/Show" }, "d:A/Show": { mergeInto: "d:B/Show (US)" } })

		expect(loop.library.series).toHaveLength(3)
	})

	it("keeps a split series apart from its same-titled series in another root", () => {
		const roots: FixtureRoot[] = [
			{ name: "A", type: "shows", paths: ["Show (2020)/Season 1/Show (2020) S01E01.mkv"] },
			{ name: "B", type: "shows", paths: ["Show (2020)/Season 1/Show (2020) S01E02.mkv"] }
		]

		const merged = corrected(roots, {})
		const mergeKey = merged.library.series[0]?.mergeKey ?? ""

		expect(merged.library.series).toHaveLength(1)
		expect(merged.autoMerged.get("A/Show (2020)")).toBe(2)

		// Stored by merge key: the same whichever root comes first.
		const split = corrected(roots, { [splitOverrideKey(mergeKey)]: { split: true } })
		const reversed = corrected(roots, { [splitOverrideKey(mergeKey)]: { split: true } }, input => ({
			...input,
			roots: [...input.roots].reverse()
		}))

		expect(split.library.series.map(series => series.id).sort()).toEqual(["A/Show (2020)", "B/Show (2020)"])
		expect(reversed.library.series.map(series => series.id).sort()).toEqual(["A/Show (2020)", "B/Show (2020)"])
	})

	it("reports hidden titles of every kind, after reclassification too", () => {
		const { hidden } = corrected([MOVIES, SHOWS], {
			"d:M/Heat (1995)": { hidden: true, kind: "other" },
			"s:M/Arrival (2016).mkv": { hidden: true },
			"d:S/Andor": { hidden: true }
		})

		expect([...hidden].sort()).toEqual(["M/Arrival (2016).mkv", "M/Heat (1995)", "S/Andor"])
	})

	it("lets a correction win over the names, wherever the classifier put the file", () => {
		const { library } = corrected([{ name: "X", type: "movies", paths: ["Show S01E01.mkv"] }], {
			"s:X/Show S01E01.mkv": { kind: "movie", title: "Not an episode" }
		})

		expect(library.series).toHaveLength(0)
		expect(library.movies[0]?.title).toBe("Not an episode")
	})
})

describe("applyLibraryOverrides: corrections against the classification", () => {
	it("records what the classifier made of every corrected item, by key", () => {
		const { originals } = corrected([MOVIES, SHOWS], {
			"d:M/Heat (1995)": { title: "Heat!" },
			"s:S/Andor/Season 1/Andor S01E02.mkv": { kind: "movie" },
			"d:S/Andor": { year: 2022 }
		})

		expect(originals.get("d:M/Heat (1995)")).toEqual({
			kind: "movie",
			title: "Heat",
			year: 1995,
			season: 0,
			episode: 0,
			episodeEnd: 0,
			seriesKey: ""
		})
		expect(originals.get("s:S/Andor/Season 1/Andor S01E02.mkv")).toMatchObject({
			kind: "episode",
			season: 1,
			episode: 2,
			episodeEnd: 2,
			seriesKey: "d:S/Andor"
		})
		expect(originals.get("d:S/Andor")).toMatchObject({ kind: "series", title: "Andor" })
	})

	it("governs every part of a multi-part title shown as other videos by the title's own key", () => {
		const roots: FixtureRoot[] = [
			{ name: "M", type: "movies", paths: ["Film (2003)/Film (2003) cd1.mp4", "Film (2003)/Film (2003) cd2.mp4"] }
		]
		const { library, hidden, titleKeys } = corrected(roots, { "d:M/Film (2003)": { kind: "other", hidden: true, title: "Film parts" } })

		expect(library.others.map(other => other.title)).toEqual(["Film parts", "Film parts"])
		expect([...hidden].sort()).toEqual(["M/Film (2003)", "M/Film (2003)/Film (2003) cd2.mp4"])
		expect(titleKeys.get("M/Film (2003)/Film (2003) cd2.mp4")).toBe("d:M/Film (2003)")
	})

	it("keeps a renumbered multi-episode file's span unless the correction sets its end", () => {
		const roots: FixtureRoot[] = [{ name: "S", type: "shows", paths: ["Show/Season 1/Show S01E01-E02.mkv"] }]

		expect(
			corrected(roots, { "s:S/Show/Season 1/Show S01E01-E02.mkv": { kind: "episode", season: 1, episode: 5 } }).summary.series[0]
				?.seasons[1]
		).toEqual(["E5-6  = S/Show/Season 1/Show S01E01-E02.mkv"])
		expect(
			corrected(roots, { "s:S/Show/Season 1/Show S01E01-E02.mkv": { kind: "episode", season: 1, episode: 5, episodeEnd: 7 } }).summary
				.series[0]?.seasons[1]
		).toEqual(["E5-7  = S/Show/Season 1/Show S01E01-E02.mkv"])
	})

	it("supports new series fully: as targets, with their own corrections, and merged into others", () => {
		const roots: FixtureRoot[] = [MOVIES, SHOWS]
		const arrival = "s:M/Arrival (2016).mkv"
		const own = newSeriesId("M/Arrival (2016).mkv")
		const into = corrected(roots, {
			"s:M/Loose Clip.mp4": { kind: "episode", season: 1, episode: 2, mergeInto: `d:${own}` },
			[arrival]: { kind: "episode", season: 1, episode: 1 },
			[`d:${own}`]: { title: "Arrival Shorts", hidden: true }
		})
		const series = into.library.series.find(item => item.id === own)

		expect(series?.title).toBe("Arrival Shorts")
		expect(into.hidden.has(own)).toBe(true)
		// What the series would be named without its correction: after the title that starts it.
		expect(into.originals.get(`d:${own}`)).toMatchObject({ kind: "series", title: "Arrival", year: 2016 })
		// Made episodes keep their own titles: a movie's and an other video's.
		expect(into.summary.series.find(item => item.title === "Arrival Shorts")?.seasons[1]).toEqual([
			"E1 Arrival = M/Arrival (2016).mkv",
			"E2 Loose Clip = M/Loose Clip.mp4"
		])

		const merged = corrected(roots, { [arrival]: { kind: "episode", season: 3, episode: 1 }, [`d:${own}`]: { mergeInto: "d:S/Andor" } })

		expect(merged.library.series.map(item => item.id)).toEqual(["S/Andor"])
		expect(merged.summary.series[0]?.seasons[3]).toEqual(["E1 Arrival = M/Arrival (2016).mkv"])
	})

	it("groups the same way whatever order the files were listed in", () => {
		const roots: FixtureRoot[] = [
			MOVIES,
			SHOWS,
			{ name: "T", type: "shows", paths: ["Other/Season 1/Other S01E01.mkv", "Other/Season 1/Other S01E02.mkv"] }
		]
		const own = newSeriesId("M/Arrival (2016).mkv")
		const overrides: Record<string, LibraryOverride> = {
			"s:M/Loose Clip.mp4": { kind: "episode", season: 1, episode: 9, mergeInto: `d:${own}` },
			"s:M/Arrival (2016).mkv": { kind: "episode", season: 1, episode: 1 },
			[`d:${own}`]: { mergeInto: "d:T/Other" },
			"d:T/Other": { mergeInto: "d:S/Andor" },
			"s:S/Andor/Season 2/Andor S02E01.mkv": { mergeInto: `d:${own}` }
		}
		const grouping = (order?: (input: LibraryScanInput) => LibraryScanInput) => {
			const { library, summary } = corrected(roots, overrides, order)

			return library.series
				.map(
					(series, index) =>
						`${series.id}=${JSON.stringify(
							Object.values(summary.series[index]?.seasons ?? {})
								.flat()
								.map(line => line.split(" = ")[1])
								.sort()
						)}`
				)
				.sort()
		}
		const expected = grouping()
		const draw = rng(7)

		for (let round = 0; round < 12; round++) {
			const shuffled = (input: LibraryScanInput): LibraryScanInput => {
				const files = [...input.files]
				const dirs = [...input.dirs]

				for (const list of [files, dirs] as unknown[][]) {
					for (let i = list.length - 1; i > 0; i--) {
						const j = Math.floor(draw() * (i + 1))
						const swap = list[i]

						list[i] = list[j]
						list[j] = swap
					}
				}

				return { ...input, files, dirs }
			}

			expect(grouping(shuffled)).toEqual(expected)
		}

		expect(expected).toHaveLength(1)
	})
})

describe("applyLibraryOverrides: a correction stored under an older version's file", () => {
	const OLD = "s:M/Arrival (2016) 1080p.mkv"
	const NEW = "M/Arrival (2016) 2160p.mkv"
	const LOOSE: FixtureRoot[] = [{ name: "M", type: "movies", paths: ["Arrival (2016) 1080p.mkv", "Arrival (2016) 2160p.mkv"] }]
	const OLD_EPISODE = "s:S/Show/Season 1/Show S01E02 1080p.mkv"
	const NEW_EPISODE = "S/Show/Season 1/Show S01E02 2160p.mkv"
	const EPISODES: FixtureRoot[] = [
		{
			name: "S",
			type: "shows",
			paths: ["Show/Season 1/Show S01E01.mkv", "Show/Season 1/Show S01E02 1080p.mkv", "Show/Season 1/Show S01E02 2160p.mkv"]
		}
	]

	it("keeps a loose movie's title and hiding when a better version takes the first place", () => {
		const { library, hidden, titleKeys, originals } = corrected(LOOSE, { [OLD]: { title: "The Arrival", hidden: true } })

		expect(library.movies.map(movie => [movie.id, movie.title, movie.versions.length])).toEqual([[NEW, "The Arrival", 2]])
		expect([...hidden]).toEqual([NEW])
		expect(titleKeys.get(NEW)).toBe(OLD)
		expect(originals.get(OLD)).toMatchObject({ kind: "movie", title: "Arrival", year: 2016, id: NEW })
	})

	it("prefers the title's own correction over an older version's", () => {
		const { library, hidden, titleKeys, originals } = corrected(LOOSE, {
			[OLD]: { title: "Old", hidden: true },
			[`s:${NEW}`]: { title: "New" }
		})

		expect(library.movies[0]?.title).toBe("New")
		expect(hidden.size).toBe(0)
		expect(titleKeys.size).toBe(0)
		expect(originals.get(`s:${NEW}`)).not.toHaveProperty("id")
	})

	it("names the other files' corrections, which would apply once the one in effect is gone", () => {
		const keys = (overrides: Record<string, LibraryOverride>, key: string, roots = LOOSE) =>
			corrected(roots, overrides).originals.get(key)?.otherKeys

		expect(keys({ [OLD]: { hidden: true }, [`s:${NEW}`]: { hidden: true } }, `s:${NEW}`)).toEqual([OLD])
		expect(keys({ [OLD]: { hidden: true }, [`s:${NEW}`]: { kind: "other" } }, `s:${NEW}`)).toEqual([OLD])
		expect(keys({ [OLD_EPISODE]: { title: "Old" }, [`s:${NEW_EPISODE}`]: { title: "New" } }, `s:${NEW_EPISODE}`, EPISODES)).toEqual([
			OLD_EPISODE
		])
		expect(corrected(LOOSE, { [OLD]: { hidden: true } }).originals.get(OLD)).not.toHaveProperty("otherKeys")

		// A directory's title never reads its files' corrections.
		const heat: FixtureRoot[] = [{ name: "M", type: "movies", paths: ["Heat (1995)/Heat (1995).mkv"] }]

		expect(
			corrected(heat, { "d:M/Heat (1995)": { title: "Heat!" }, "s:M/Heat (1995)/Heat (1995).mkv": { title: "Stale" } }).originals.get(
				"d:M/Heat (1995)"
			)
		).not.toHaveProperty("otherKeys")
	})

	it("never gives a title with its own directory a file's correction", () => {
		const roots: FixtureRoot[] = [
			{ name: "M", type: "movies", paths: ["Heat (1995)/Heat (1995) 1080p.mkv", "Heat (1995)/Heat (1995) 2160p.mkv"] }
		]
		const { library, hidden, titleKeys } = corrected(roots, {
			"s:M/Heat (1995)/Heat (1995) 1080p.mkv": { title: "Stale", hidden: true },
			"s:M/Heat (1995)/Heat (1995) 2160p.mkv": { title: "Stale", hidden: true }
		})

		expect(library.movies.map(movie => [movie.id, movie.title])).toEqual([["M/Heat (1995)", "Heat"]])
		expect(hidden.size).toBe(0)
		expect(titleKeys.size).toBe(0)
	})

	it("keeps an episode renumbered, and points its corrections at the older file's key", () => {
		const { summary, episodeKeys, originals } = corrected(EPISODES, {
			[OLD_EPISODE]: { kind: "episode", season: 1, episode: 7, title: "Moved" }
		})

		expect(summary.series[0]?.seasons[1]).toEqual([
			"E1  = S/Show/Season 1/Show S01E01.mkv",
			"E7 Moved = 2160p: S/Show/Season 1/Show S01E02 2160p.mkv | 1080p: S/Show/Season 1/Show S01E02 1080p.mkv"
		])
		expect(episodeKeys.get(NEW_EPISODE)).toBe(OLD_EPISODE)
		expect(originals.get(OLD_EPISODE)).toMatchObject({ kind: "episode", season: 1, episode: 2, id: NEW_EPISODE })
	})

	it("keeps an episode shown as a hidden movie, and one shown as other videos", () => {
		const movie = corrected(EPISODES, { [OLD_EPISODE]: { kind: "movie", title: "Film", hidden: true } })

		expect(movie.library.movies.map(item => [item.id, item.title])).toEqual([[NEW_EPISODE, "Film"]])
		expect([...movie.hidden]).toEqual([NEW_EPISODE])
		expect(movie.titleKeys.get(NEW_EPISODE)).toBe(OLD_EPISODE)

		const other = corrected(EPISODES, { [OLD_EPISODE]: { kind: "other", hidden: true } })

		expect([...other.hidden].sort()).toEqual([OLD_EPISODE.slice(2), NEW_EPISODE])
		expect(other.titleKeys.get(NEW_EPISODE)).toBe(OLD_EPISODE)
	})

	it("keeps a show started by a loose movie whole when that movie gains a better version", () => {
		const own = newSeriesId(OLD.slice(2))
		const { library, summary, episodeKeys } = corrected(
			[{ name: "M", type: "movies", paths: [...(LOOSE[0]?.paths ?? []), "Heat (1995).mkv", "Alien (1979).mkv"] }],
			{
				[OLD]: { kind: "episode", season: 1, episode: 1 },
				"s:M/Heat (1995).mkv": { kind: "episode", season: 1, episode: 2, mergeInto: `d:${own}` },
				"s:M/Alien (1979).mkv": { kind: "episode", season: 1, episode: 3, mergeInto: `d:${own}` },
				[`d:${own}`]: { title: "My Show" }
			}
		)

		expect(library.movies).toEqual([])
		expect(library.series.map(series => [series.id, series.title])).toEqual([[own, "My Show"]])
		expect(summary.series[0]?.seasons[1]).toHaveLength(3)
		expect(episodeKeys.get(NEW)).toBe(OLD)
	})
})

describe("applyLibraryOverrides: series merged by hand that share episodes", () => {
	const paths = (name: string, quality: string, episodes: readonly string[] = ["S01E01", "S01E02"]): string[] =>
		episodes.map(episode => `${name}/Season 1/${name} ${episode} ${quality}.mkv`)
	const root = (name: string, files: readonly string[]): FixtureRoot => ({ name, type: "shows", paths: files })
	const seasonOne = (result: ReturnType<typeof corrected>, title: string): string[] | undefined =>
		result.summary.series.find(series => series.title === title)?.seasons[1]

	it("joins a shared episode's copies as versions of it, as the automatic merge does", () => {
		const roots = [root("A", paths("Show", "1080p")), root("B", paths("Show", "2160p", ["S01E01", "S01E02", "S01E03"]))]
		const merged = corrected(roots, { "d:B/Show": { mergeInto: "d:A/Show" } })
		const versions = (result: ReturnType<typeof corrected>): string[][] =>
			(result.library.series[0]?.seasons[0]?.episodes ?? []).map(episode =>
				episode.versions.map(version => `${version.label}:${String(result.library.videos[version.parts[0] ?? -1]?.height)}`)
			)

		expect(seasonOne(merged, "Show")).toEqual([
			"E1  = 2160p: B/Show/Season 1/Show S01E01 2160p.mkv | 1080p: A/Show/Season 1/Show S01E01 1080p.mkv",
			"E2  = 2160p: B/Show/Season 1/Show S01E02 2160p.mkv | 1080p: A/Show/Season 1/Show S01E02 1080p.mkv",
			"E3  = B/Show/Season 1/Show S01E03 2160p.mkv"
		])
		// The earlier of the two copies' dates.
		expect(merged.library.series[0]?.seasons[0]?.episodes[0]?.dateAdded).toBe(1)

		const automatic = corrected(
			[root("A", paths("Show (2020)", "1080p")), root("B", paths("Show (2020)", "2160p", ["S01E01", "S01E02", "S01E03"]))],
			{}
		)

		expect(versions(merged)).toEqual(versions(automatic))

		// The merge is derived: taking it back restores both.
		expect(
			corrected(roots, {}).library.series.map(series => series.seasons[0]?.episodes.map(episode => episode.versions.length))
		).toEqual([
			[1, 1],
			[1, 1, 1]
		])
	})

	it("joins copies in one root whose directories only differ in quality, and dated episodes", () => {
		const quality = corrected([root("A", [...paths("Show 1080p", "1080p"), ...paths("Show 2160p", "2160p")])], {
			"d:A/Show 2160p": { mergeInto: "d:A/Show 1080p" }
		})

		expect(quality.library.series.map(series => series.seasons[0]?.episodes.map(episode => episode.versions.length))).toEqual([[2, 2]])

		const dated = corrected(
			[
				root("A", ["Daily/Daily 2024-03-01 1080p.mkv"]),
				root("B", ["Daily/Daily 2024-03-01 2160p.mkv", "Daily/Daily 2024-03-02 2160p.mkv"])
			],
			{ "d:B/Daily": { mergeInto: "d:A/Daily" } }
		)

		expect(
			dated.library.series.flatMap(series => series.seasons).flatMap(season => season.episodes.map(item => item.versions.length))
		).toEqual([2, 1])
	})

	// Episode titles read from file names are often generic or release text, so equal ones say nothing.
	it.each(["", " - Episode %", " German DL 1080p BluRay x264-GRP", " Pilot"])(
		"keeps every episode of a differently titled series (named like S01E01%s)",
		suffix => {
			const files = (name: string): string[] =>
				[1, 2, 3].map(n => `${name}/Season 1/${name} S01E0${String(n)}${suffix.replace("%", String(n))}.mkv`)
			const { library } = corrected([root("A", files("Naruto")), root("B", files("Naruto Shippuden"))], {
				"d:B/Naruto Shippuden": { mergeInto: "d:A/Naruto" }
			})

			expect(library.series[0]?.seasons[0]?.episodes.map(episode => [episode.episode, episode.versions.length])).toEqual([
				[1, 1],
				[1, 1],
				[2, 1],
				[2, 1],
				[3, 1],
				[3, 1]
			])
		}
	)

	it("joins the same copies whatever order the files were listed in, never two different years", () => {
		const files = ["480p", "720p"].map(quality => `Show/Season 1/Show S01E0${quality === "480p" ? "1" : "2"} ${quality}.mkv`)
		const roots = [root("A", [...files, ...paths("Show (2010)", "1080p"), ...paths("Show (2020)", "2160p")])]
		const merge = { "d:A/Show": { mergeInto: "d:A/Show (2010)" }, "d:A/Show (2020)": { mergeInto: "d:A/Show (2010)" } }
		const listed = seasonOne(corrected(roots, merge), "Show")

		expect(listed).toEqual([
			"E1  = S01E01 1080p: A/Show (2010)/Season 1/Show (2010) S01E01 1080p.mkv | S01E01 480p: A/Show/Season 1/Show S01E01 480p.mkv",
			"E1  = A/Show (2020)/Season 1/Show (2020) S01E01 2160p.mkv",
			"E2  = S01E02 1080p: A/Show (2010)/Season 1/Show (2010) S01E02 1080p.mkv | S01E02 720p: A/Show/Season 1/Show S01E02 720p.mkv",
			"E2  = A/Show (2020)/Season 1/Show (2020) S01E02 2160p.mkv"
		])
		expect(
			seasonOne(
				corrected(roots, merge, input => ({ ...input, files: [...input.files].reverse(), dirs: [...input.dirs].reverse() })),
				"Show"
			)
		).toEqual(listed)
	})

	it("keeps a remake's episodes apart from the original's", () => {
		const roots = [root("A", paths("Show (1978)", "480p")), root("B", paths("Show (2004)", "1080p"))]
		const { library } = corrected(roots, { "d:B/Show (2004)": { mergeInto: "d:A/Show (1978)" } })

		expect(library.series[0]?.seasons[0]?.episodes).toHaveLength(4)
	})

	it("joins along a chain, each series with the ones it is a copy of", () => {
		const roots = [root("A", paths("Show", "480p")), root("B", paths("Show US", "1080p")), root("C", paths("Show US", "2160p"))]
		const { library, summary } = corrected(roots, {
			"d:C/Show US": { mergeInto: "d:B/Show US" },
			"d:B/Show US": { mergeInto: "d:A/Show" }
		})

		expect(library.series).toHaveLength(1)
		expect(summary.series[0]?.seasons[1]?.filter(line => line.startsWith("E1 ")).map(line => line.split(" = ")[1])).toEqual([
			"A/Show/Season 1/Show S01E01 480p.mkv",
			"2160p: C/Show US/Season 1/Show US S01E01 2160p.mkv | 1080p: B/Show US/Season 1/Show US S01E01 1080p.mkv"
		])

		const same = corrected([root("A", paths("Show", "480p")), root("B", paths("Show", "1080p")), root("C", paths("Show", "2160p"))], {
			"d:C/Show": { mergeInto: "d:B/Show" },
			"d:B/Show": { mergeInto: "d:A/Show" }
		})

		expect(same.library.series[0]?.seasons[0]?.episodes.map(episode => episode.versions.map(version => version.label))).toEqual([
			["2160p", "1080p", "480p"],
			["2160p", "1080p", "480p"]
		])
	})

	it("keeps the corrected copy's file first, and two corrected copies apart", () => {
		const roots = [root("A", paths("Show", "1080p")), root("B", paths("Show", "2160p"))]
		const merge = { "d:B/Show": { mergeInto: "d:A/Show" } }
		const a = "s:A/Show/Season 1/Show S01E01 1080p.mkv"
		const b = "s:B/Show/Season 1/Show S01E01 2160p.mkv"
		const one = corrected(roots, { ...merge, [a]: { title: "Fixed" } })

		expect(seasonOne(one, "Show")?.[0]).toBe(
			"E1 Fixed = 1080p: A/Show/Season 1/Show S01E01 1080p.mkv | 2160p: B/Show/Season 1/Show S01E01 2160p.mkv"
		)
		expect(one.originals.get(a)).toMatchObject({ kind: "episode", title: "" })

		const other = corrected(roots, { ...merge, [b]: { title: "Fixed" } })

		expect(seasonOne(other, "Show")?.[0]).toBe(
			"E1 Fixed = 2160p: B/Show/Season 1/Show S01E01 2160p.mkv | 1080p: A/Show/Season 1/Show S01E01 1080p.mkv"
		)

		const both = corrected(roots, { ...merge, [a]: { title: "One" }, [b]: { title: "Two" } })

		expect(seasonOne(both, "Show")).toHaveLength(3)
	})

	it("moves only the corrected copy, and joins the other again once it is corrected alike", () => {
		const roots = [root("A", paths("Show", "1080p")), root("B", paths("Show", "2160p"))]
		const merge = { "d:B/Show": { mergeInto: "d:A/Show" } }
		const a = "s:A/Show/Season 1/Show S01E01 1080p.mkv"
		const b = "s:B/Show/Season 1/Show S01E01 2160p.mkv"
		const moved: LibraryOverride = { kind: "episode", season: 1, episode: 5 }

		// The other copy may be another episode, one of the two being misnumbered.
		expect(seasonOne(corrected(roots, { ...merge, [b]: moved }), "Show")).toEqual([
			"E1  = A/Show/Season 1/Show S01E01 1080p.mkv",
			expect.stringMatching(/^E2 /),
			"E5  = B/Show/Season 1/Show S01E01 2160p.mkv"
		])

		const both = corrected(roots, { ...merge, [b]: moved, [a]: { ...moved, title: "Finale" } })

		expect(seasonOne(both, "Show")).toEqual([
			expect.stringMatching(/^E2 /),
			"E5 Finale = 2160p: B/Show/Season 1/Show S01E01 2160p.mkv | 1080p: A/Show/Season 1/Show S01E01 1080p.mkv"
		])
		// Resetting the joined episode takes both corrections.
		expect(both.originals.get(b)?.otherKeys).toEqual([a])
	})

	it("joins only the two series' own numbered episodes, not ones moved into them", () => {
		const roots = [
			root("A", [...paths("Show", "1080p"), "Show/Season 1/Bonus.mkv"]),
			root("B", [...paths("Show", "2160p"), "Show/Season 1/Bonus.mkv"]),
			MOVIES
		]
		const { summary } = corrected(roots, {
			"d:B/Show": { mergeInto: "d:A/Show" },
			"s:M/Arrival (2016).mkv": { kind: "episode", season: 1, episode: 1, mergeInto: "d:B/Show" }
		})
		const season = summary.series[0]?.seasons[1] ?? []

		expect(season.filter(line => line.startsWith("E1 "))).toHaveLength(2)
		expect(season.filter(line => line.includes("Bonus.mkv"))).toHaveLength(2)
	})
})

describe("rawLibraryOverride", () => {
	it("returns a stored correction as written, unknown fields included, without its stamp", () => {
		const doc = withLibraryOverride({
			doc: emptyLibraryConfig(),
			key: "s:x",
			override: { title: "T", future: { a: 1 } },
			stamp: { t: 1, d: "a" },
			at: 1
		})

		expect(rawLibraryOverride(doc, "s:x")).toEqual({ title: "T", future: { a: 1 } })
		expect(rawLibraryOverride(doc, "s:y")).toBeNull()
	})
})

describe("activeLibraryOverrides", () => {
	it("reads only live corrections, with checked fields", () => {
		const stamp = { t: 1, d: "a" }
		let doc = withLibraryOverride({
			doc: emptyLibraryConfig(),
			key: "s:x",
			override: { title: " Fixed ", kind: "episode", season: 1, episode: 2 },
			stamp,
			at: 1
		})

		doc = withLibraryOverride({ doc, key: "d:y", override: { hidden: true }, stamp, at: 1 })
		doc = withLibraryOverride({ doc, key: "d:y", override: null, stamp: { t: 2, d: "a" }, at: 2 })

		const parsed = parseLibraryConfig({
			...JSON.parse(JSON.stringify(doc)),
			overrides: { ...doc.overrides, "d:z": { o: { t: 3, d: "b", year: 99999, kind: "film", season: -1, split: true, extra: 1 } } }
		})

		expect(parsed).not.toBeNull()
		expect(activeLibraryOverrides(parsed ?? doc)).toEqual({
			"s:x": { title: "Fixed", kind: "episode", season: 1, episode: 2 },
			"d:z": { split: true }
		})
	})

	it("keeps a year of 0 (no year), and drops one outside the range", () => {
		const doc = parseLibraryConfig({
			v: 1,
			overrides: Object.fromEntries(
				[0, 1800, 2200, -1, 1, 1799, 2201].map((year, index) => [
					`d:${String(year)}`,
					{ o: { t: index + 1, d: "a", year, hidden: true } }
				])
			)
		})

		expect(activeLibraryOverrides(doc ?? emptyLibraryConfig())).toEqual({
			"d:0": { year: 0, hidden: true },
			"d:1800": { year: 1800, hidden: true },
			"d:2200": { year: 2200, hidden: true },
			"d:-1": { hidden: true },
			"d:1": { hidden: true },
			"d:1799": { hidden: true },
			"d:2201": { hidden: true }
		})
	})
})
