import { describe, expect, it } from "vitest"
import {
	applyLibraryOverrides,
	classifyVideoLibrary,
	correctedExtrasOf,
	correctedReleasesOf,
	type LibraryOverride
} from "@filen/shared/videos"
import { fixtureInput, summarize, type FixtureRoot } from "./libraryFixture"

// The library a user sees: what the corrections name goes to the classifier, then they apply to what it made.
function correct(paths: readonly string[], overrides: Record<string, LibraryOverride>) {
	return correctRoots([{ name: "TV", paths }], overrides)
}

function correctRoots(roots: readonly FixtureRoot[], overrides: Record<string, LibraryOverride>) {
	const input = fixtureInput(roots)
	const names = new Map([...input.dirs, ...input.files].map(entry => [entry.uuid, entry.name]))
	const result = applyLibraryOverrides({
		library: classifyVideoLibrary({
			...input,
			correctedReleases: correctedReleasesOf(overrides, uuid => names.get(uuid)),
			correctedExtras: correctedExtrasOf(overrides, uuid => names.get(uuid))
		}),
		overrides,
		stableUuidOf: file => input.files[file]?.uuid,
		nameOf: file => input.files[file]?.name
	})

	return {
		hidden: [...result.hidden],
		movies: result.library.movies.map(movie => [movie.title, movie.year]),
		series: summarize(result.library, input).series.map(series => [
			series.title,
			series.year,
			Object.fromEntries(Object.entries(series.seasons).map(([number, episodes]) => [number, episodes.length]))
		])
	}
}

const release = (code: string): string => `Show.${code}.1080p-GRP`
const dir = (code: string): string => `d:TV/${release(code)}`
const started = (code: string): string => `d:series-TV/${release(code)}`
const files = (...codes: string[]): string[] => codes.map(code => `${release(code)}/${release(code)}.mkv`)
// Release groups often abbreviate the file: such a directory used to be a movie.
const abbreviated = (...codes: string[]): string[] => codes.map(code => `${release(code)}/grp-${code.toLowerCase()}.mkv`)

// Every such directory was a title of its own when its correction was saved.
describe("corrections stored for release directories of single episodes", () => {
	it("keep merging them into the show's own directory", () => {
		expect(
			correct(["Show/Season 1/Show S01E01.mkv", ...files("S02E01", "S02E02")], {
				[dir("S02E01")]: { mergeInto: "d:TV/Show" },
				[dir("S02E02")]: { mergeInto: "d:TV/Show" }
			})
		).toEqual({ hidden: [], movies: [], series: [["Show", 0, { 1: 1, 2: 2 }]] })
	})

	it("keep the episodes set as some of the show's", () => {
		expect(
			correct(["Show/Season 1/Show S01E01.mkv", ...abbreviated("S02E01", "S02E02")], {
				[dir("S02E01")]: { kind: "episode", season: 2, episode: 1, mergeInto: "d:TV/Show" },
				[dir("S02E02")]: { kind: "episode", season: 2, episode: 2, mergeInto: "d:TV/Show" }
			})
		).toEqual({ hidden: [], movies: [], series: [["Show", 0, { 1: 1, 2: 2 }]] })
	})

	it("keep them hidden, and the show of the others shown", () => {
		const overrides = { [dir("S01E01")]: { hidden: true }, [dir("S01E02")]: { hidden: true } }

		expect(correct(files("S01E01", "S01E02"), overrides).hidden).toEqual([`TV/${release("S01E01")}`, `TV/${release("S01E02")}`])
		expect(correct(files("S01E01", "S01E02", "S01E03", "S01E04"), overrides)).toMatchObject({
			hidden: [`TV/${release("S01E01")}`, `TV/${release("S01E02")}`],
			series: [
				["Show S01E01", 0, { 1: 1 }],
				["Show S01E02", 0, { 1: 1 }],
				["Show", 0, { 1: 2 }]
			]
		})
	})

	it("keep the show merged from them, with its title, year and hiding", () => {
		expect(
			correct([...files("S01E01", "S01E02"), "Other/Season 1/Other S01E03.mkv"], {
				[dir("S01E01")]: { title: "My Show", year: 2010, hidden: true },
				[dir("S01E02")]: { mergeInto: dir("S01E01") },
				"d:TV/Other": { mergeInto: dir("S01E01") }
			})
		).toEqual({ hidden: [`TV/${release("S01E01")}`], movies: [], series: [["My Show", 2010, { 1: 3 }]] })
	})

	it("keep a directory others merge into without a correction of its own", () => {
		expect(correct(files("S01E01", "S01E02", "S01E03"), { [dir("S01E02")]: { mergeInto: dir("S01E01") } }).series).toEqual([
			["Show S01E01", 0, { 1: 2 }],
			["Show", 0, { 1: 1 }]
		])
	})

	it("keep the show put together from them by hand, with its title and year", () => {
		expect(
			correct(abbreviated("S01E01", "S01E02", "S01E03"), {
				[dir("S01E01")]: { kind: "episode", season: 1, episode: 1, title: "Pilot" },
				[dir("S01E02")]: { kind: "episode", season: 1, episode: 2, title: "Two", mergeInto: started("S01E01") },
				[dir("S01E03")]: { kind: "episode", season: 1, episode: 3, mergeInto: started("S01E01") },
				[started("S01E01")]: { title: "My Show", year: 2010 }
			})
		).toEqual({ hidden: [], movies: [], series: [["My Show", 2010, { 1: 3 }]] })
	})

	it("keep a movie's title and year, without giving them to the show", () => {
		expect(correct(abbreviated("S01E01", "S01E02"), { [dir("S01E01")]: { title: "Pilot", year: 1999 } })).toEqual({
			hidden: [],
			movies: [["Pilot", 1999]],
			series: [["Show", 0, { 1: 1 }]]
		})
	})
})

describe("corrections of the show release directories form", () => {
	const corrected = { [started("S01E02")]: { hidden: true, title: "Mine" } }
	const kept = { hidden: [`series-TV/${release("S01E02")}`], movies: [] }

	it("apply by the show's own key", () => {
		expect(correct(files("S01E02", "S01E03"), corrected)).toEqual({ ...kept, series: [["Mine", 0, { 1: 2 }]] })
	})

	it.each([
		["an earlier episode", files("S01E01"), { 1: 3 }],
		["a season pack", ["Show.S02.1080p-GRP/Show.S02E01.mkv", "Show.S02.1080p-GRP/Show.S02E02.mkv"], { 1: 2, 2: 2 }]
	])("stay when %s joins it", (_, added, seasons) => {
		for (const paths of [
			[...added, ...files("S01E02", "S01E03")],
			[...files("S01E02", "S01E03"), ...added]
		]) {
			expect(correct(paths, corrected)).toEqual({ ...kept, series: [["Mine", 0, seasons]] })
		}
	})
})

describe("corrections of a show with a directory of its own and release directories in another root", () => {
	const own: FixtureRoot = { name: "B", paths: ["Show (2010)/Season 1/Show S01E01.mkv", "Zed/Season 1/Zed S01E07.mkv"] }

	it.each([
		["an abbreviated file", ["Show.2010.S02E01.1080p-GRP/grp-show.s02e01.mkv"]],
		["the show's directory", ["Show (2010)/Show.S02E01.1080p-GRP/Show.S02E01.1080p-GRP.mkv"]]
	])("stay with either root first, and %s", (_, paths) => {
		const releases: FixtureRoot = { name: "A", paths }

		for (const roots of [
			[releases, own],
			[own, releases]
		]) {
			expect(
				correctRoots(roots, {
					"d:B/Show (2010)": { title: "Mine", hidden: true },
					"d:B/Zed": { mergeInto: "d:B/Show (2010)" }
				})
			).toEqual({ hidden: ["B/Show (2010)"], movies: [], series: [["Mine", 2010, { 1: 2, 2: 1 }]] })
		}
	})

	it("stay when the root of the release directories holds another directory of the show", () => {
		const both: FixtureRoot = {
			name: "A",
			paths: ["Show (2010)/Season 3/Show S03E01.mkv", "!new/Show.2010.S02E01.1080p-GRP/grp-show.s02e01.mkv"]
		}

		expect(correctRoots([both, own], { "d:A/Show (2010)": { hidden: true } })).toMatchObject({
			hidden: ["A/Show (2010)"],
			series: expect.arrayContaining([["Show", 2010, { 1: 1, 3: 1 }]]) as unknown
		})
	})
})

describe("corrections stored for files named like extras beside a show's episodes", () => {
	const paths = ["Fargo/Fargo.S01E01.mkv", "Fargo/Fargo.S01E02.mkv", "Fargo/Christmas-short.mkv"]
	const special: LibraryOverride = { kind: "episode", season: 0, episode: 1, title: "Christmas", mergeInto: "d:TV/Fargo" }

	it("keep the episode one was set as", () => {
		expect(correct(paths, { "s:TV/Fargo/Christmas-short.mkv": special }).series).toEqual([["Fargo", 0, { 0: 1, 1: 2 }]])
		expect(correct(paths, {}).series).toEqual([["Fargo", 0, { 1: 2 }]])
	})

	it("keep an episode with such a suffix in the list", () => {
		const interview = "Fargo/Fargo.S01E03-Interview.mkv"

		expect(correct([...paths, interview], { [`s:TV/${interview}`]: { title: "The interview" } }).series).toEqual([
			["Fargo", 0, { 1: 3 }]
		])
		expect(correct([...paths, interview], {}).series).toEqual([["Fargo", 0, { 1: 2 }]])
	})

	it("names only such files", () => {
		const names: Record<string, string> = { a: "Christmas-short.mkv", b: "Fargo.S01E01.mkv" }

		expect([
			...correctedExtrasOf({ "s:a": special, "s:b": { title: "x" }, "d:a": { hidden: true }, "s:gone": special }, id => names[id])
		]).toEqual(["a"])
	})
})

describe("correctedReleasesOf", () => {
	it("names only directories of single episodes, and series named after one", () => {
		const names: Record<string, string> = {
			a: release("S01E01"),
			b: release("S01E02"),
			c: "Show",
			d: "S01E01",
			e: "Show.S01.1080p-GRP"
		}

		expect(
			[
				...correctedReleasesOf(
					{
						"d:a": { hidden: true },
						"d:c": { mergeInto: "d:b" },
						"d:d": { hidden: true },
						"d:e": { mergeInto: "d:series-b" },
						"d:gone": { hidden: true },
						"s:a": { title: "File" },
						"m:show|2010": { split: true }
					},
					uuid => names[uuid]
				)
			].sort()
		).toEqual(["a", "b", "series-b"])
	})
})
