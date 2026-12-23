import { describe, expect, it } from "vitest"
import {
	applyLibraryOverrides,
	classifyVideoLibrary,
	seriesOverrideKeys,
	splitMergeKeysOf,
	type LibraryOverride,
	type LibraryScanInput
} from "@filen/shared/videos"
import { fixtureInput, type FixtureRoot } from "./libraryFixture"

// Corrections of a show made of one release-named directory per season: any of those directories can lend it its id,
// so any of their keys can hold its correction.

const pack = (season: number): string => `TV/Show.S0${String(season)}.1080p`
const key = (season: number): string => `d:${pack(season)}`
const episode = (season: number): string => `Show.S0${String(season)}.1080p/Show.S0${String(season)}E01.mkv`
const OTHER = "Other/Season 1/Other S01E01.mkv"

function corrected({
	paths,
	overrides,
	reversed = false
}: {
	paths: readonly string[] | readonly FixtureRoot[]
	overrides: Record<string, LibraryOverride>
	reversed?: boolean
}) {
	const roots = paths.flatMap((entry): FixtureRoot[] => (typeof entry === "string" ? [] : [entry]))
	const loose = paths.filter(entry => typeof entry === "string")
	const built: LibraryScanInput = fixtureInput(roots.length > 0 ? roots : [{ name: "TV", paths: loose }])
	const input = reversed ? { ...built, dirs: built.dirs.toReversed(), files: built.files.toReversed() } : built
	const result = applyLibraryOverrides({
		library: classifyVideoLibrary({ ...input, splitMergeKeys: splitMergeKeysOf(overrides) }),
		overrides,
		stableUuidOf: file => input.files[file]?.uuid,
		nameOf: file => input.files[file]?.name
	})

	return {
		...result,
		shown: result.library.series.map(series => [
			series.title,
			series.seasons.map(season => [season.number, season.episodes.length]),
			result.hidden.has(series.id)
		])
	}
}

function keysOf(paths: readonly string[], reversed = false): string[] {
	const [series] = corrected({ paths, overrides: {}, reversed }).library.series

	return series === undefined ? [] : seriesOverrideKeys(series)
}

function under(keys: readonly string[], override: LibraryOverride): Record<string, LibraryOverride> {
	return Object.fromEntries(keys.map(stored => [stored, override]))
}

describe("corrections of a show made of season packs", () => {
	it("are kept under every pack's key, the id's first", () => {
		expect(keysOf([episode(1), episode(2), episode(3)])).toEqual([key(1), key(2), key(3)])
		expect(keysOf([episode(1), episode(2), episode(3)], true)).toEqual([key(3), key(1), key(2)])
		expect(keysOf([episode(1)])).toEqual([key(1)])
		expect(keysOf(["Show/Show.S01.1080p/Show.S01E01.mkv", "Show/Show.S02.1080p/Show.S02E01.mkv"])).toEqual(["d:TV/Show"])
	})

	it("outlive the pack that gave the show its id", () => {
		const overrides = under(keysOf([episode(1), episode(2)]), { title: "Mine", hidden: true })

		expect(corrected({ paths: [episode(2)], overrides }).shown).toEqual([["Mine", [[2, 1]], true]])
	})

	it("apply when only one pack's key holds them, whichever pack is listed first or joined later", () => {
		const overrides = { [key(1)]: { title: "Mine", year: 2001, hidden: true } }
		const same = corrected({ paths: [episode(1), episode(2)], overrides })
		const reversed = corrected({ paths: [episode(1), episode(2)], overrides, reversed: true })
		const joined = corrected({ paths: [episode(3), episode(2), episode(1)], overrides })

		expect(same.titleKeys.size).toBe(0)

		for (const { library, hidden, titleKeys, originals } of [reversed, joined]) {
			const [series] = library.series

			expect(series).toMatchObject({ title: "Mine", year: 2001 })
			expect(series?.id).not.toBe(pack(1))
			expect(hidden.has(series?.id ?? "")).toBe(true)
			expect(titleKeys.get(series?.id ?? "")).toBe(key(1))
			expect(originals.get(key(1))).toMatchObject({ kind: "series", title: "Show" })
		}
	})

	it("read the id's key first, then the packs' in an order the listing has no say in", () => {
		const overrides = { [key(1)]: { title: "One" }, [key(2)]: { title: "Two" } }
		const title = (paths: string[], reversed = false) => corrected({ paths, overrides, reversed }).library.series[0]?.title

		expect(title([episode(1), episode(2), episode(3)])).toBe("One")
		expect(title([episode(2), episode(1), episode(3)])).toBe("Two")
		expect(title([episode(3), episode(1), episode(2)])).toBe("One")
		expect(title([episode(3), episode(2), episode(1)])).toBe("One")
	})

	it("leave out what a pack's directory was corrected as when it was a title", () => {
		const overrides: Record<string, LibraryOverride> = {
			[key(2)]: { kind: "episode", season: 2, episode: 1, title: "Finale", mergeInto: key(1) }
		}

		expect(corrected({ paths: [episode(1), episode(2)], overrides }).library.series[0]?.title).toBe("Show")
	})

	it("merge it into another show without its first pack", () => {
		const overrides = under(keysOf([episode(1), episode(2)]), { mergeInto: "d:TV/Other" })
		const merged = [
			[
				"Other",
				[
					[1, 1],
					[2, 1]
				],
				false
			]
		]

		expect(corrected({ paths: [episode(2), OTHER], overrides }).shown).toEqual(merged)
		expect(corrected({ paths: [episode(2), OTHER], overrides, reversed: true }).shown).toEqual(merged)
	})

	it("merge other shows, episodes and videos into it by any of its packs' keys", () => {
		const overrides: Record<string, LibraryOverride> = {
			"d:TV/Other": { mergeInto: key(1) },
			"s:TV/Movie (2016).mkv": { kind: "episode", season: 9, episode: 1, mergeInto: key(1) },
			"s:TV/clip.mp4": { kind: "episode", season: 9, episode: 2, mergeInto: key(1) },
			"s:TV/Third/Season 1/Third S01E07.mkv": { kind: "episode", season: 9, episode: 3, mergeInto: key(1) }
		}
		const paths = [episode(1), episode(2), OTHER, "Movie (2016).mkv", "clip.mp4", "Third/Season 1/Third S01E07.mkv"]

		for (const reversed of [false, true]) {
			const { shown, originals, library } = corrected({ paths, overrides, reversed })

			expect(shown).toEqual([
				[
					"Show",
					[
						[1, 2],
						[2, 1],
						[9, 3]
					],
					false
				]
			])

			// The series an edit starts from is the one shown now.
			for (const stored of Object.keys(overrides).filter(stored => stored.startsWith("s:"))) {
				expect(originals.get(stored)?.intoKey ?? key(1)).toBe(`d:${library.series[0]?.id ?? ""}`)
			}
		}
	})

	it("never merge it into itself, nor break the merge of another show into it", () => {
		const overrides: Record<string, LibraryOverride> = {
			[key(2)]: { mergeInto: key(1) },
			"d:TV/Other": { mergeInto: key(2) }
		}

		for (const reversed of [false, true]) {
			expect(corrected({ paths: [episode(1), episode(2), OTHER], overrides, reversed }).shown).toEqual([
				[
					"Show",
					[
						[1, 2],
						[2, 1]
					],
					false
				]
			])
		}
	})

	it("keep an episode placed in its own show by another pack's key where it is", () => {
		const overrides: Record<string, LibraryOverride> = {
			[`s:TV/${episode(1)}`]: { kind: "episode", season: 1, episode: 5, mergeInto: key(2) }
		}
		const { library, shown } = corrected({ paths: [episode(1), episode(2)], overrides })

		expect(shown).toEqual([
			[
				"Show",
				[
					[1, 1],
					[2, 1]
				],
				false
			]
		])
		expect(library.series[0]?.seasons[0]?.episodes[0]?.episode).toBe(5)
	})

	it("cover the packs of every directory the show was merged from", () => {
		const roots: FixtureRoot[] = [
			{ name: "A", paths: ["Show.2020.S01.1080p/Show.2020.S01E01.mkv"] },
			{ name: "B", paths: ["Show.2020.S02.1080p/Show.2020.S02E01.mkv", "Show.2020.S03.1080p/Show.2020.S03E01.mkv"] }
		]
		const [series] = corrected({ paths: roots, overrides: {} }).library.series
		const keys = series === undefined ? [] : seriesOverrideKeys(series)

		expect(keys).toEqual(["d:A/Show.2020.S01.1080p", "d:B/Show.2020.S02.1080p", "d:B/Show.2020.S03.1080p"])
		expect(corrected({ paths: roots.slice(1), overrides: under(keys, { title: "Mine" }) }).library.series[0]?.title).toBe("Mine")
	})
	it("cover a show directory it was merged with, whichever root comes first", () => {
		const roots: FixtureRoot[] = [
			{ name: "A", paths: ["Show.2020.S01.1080p/Show.2020.S01E01.mkv", "Show.2020.S03.1080p/Show.2020.S03E01.mkv"] },
			{ name: "B", paths: ["Show (2020)/Season 2/Show S02E01.mkv"] },
			{ name: "C", paths: ["Show (2020)/Season 4/Show S04E01.mkv"] }
		]

		for (const order of [roots, roots.toReversed()]) {
			const [series] = corrected({ paths: order, overrides: {} }).library.series
			const keys = series === undefined ? [] : seriesOverrideKeys(series)

			expect(keys.toSorted()).toEqual(["d:A/Show.2020.S01.1080p", "d:A/Show.2020.S03.1080p", "d:B/Show (2020)", "d:C/Show (2020)"])

			for (const root of roots) {
				const { library, hidden } = corrected({ paths: [root], overrides: under(keys, { title: "Mine", hidden: true }) })

				expect(library.series.map(({ id, title }) => [title, hidden.has(id)])).toEqual([["Mine", true]])
			}
		}
	})

	it("leave out one of another root's copy, saved while the two were kept apart", () => {
		const roots: FixtureRoot[] = [
			{ name: "A", paths: ["Show.2020.S01.1080p/Show.2020.S01E01.mkv", "Show.2020.S02.1080p/Show.2020.S02E01.mkv"] },
			{ name: "B", paths: ["Show.2020.S01.1080p/Show.2020.S01E01.mkv"] }
		]
		const overrides: Record<string, LibraryOverride> = { "d:B/Show.2020.S01.1080p": { title: "Copy", hidden: true } }
		const apart = corrected({ paths: roots, overrides: { ...overrides, "m:show|2020": { split: true } } })
		const together = corrected({ paths: roots, overrides })

		expect(apart.shown.map(([title, , hidden]) => [title, hidden])).toEqual([
			["Show", false],
			["Copy", true]
		])
		expect(together.shown.map(([title, , hidden]) => [title, hidden])).toEqual([["Show", false]])
		expect(together.titleKeys.size).toBe(0)
	})
})
