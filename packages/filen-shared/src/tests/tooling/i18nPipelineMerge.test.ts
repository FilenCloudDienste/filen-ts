import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import {
	computeDelta,
	englishSource,
	keysToTranslate,
	mergeLocaleFiles,
	mergeLocaleState,
	sourceHash,
	type Catalog,
	type LocaleState
} from "@filen/shared/tooling/i18n"

function state(snapshot: Catalog, de: Catalog, sources?: Catalog): LocaleState {
	return { snapshot, catalogs: { de }, sources: sources === undefined ? {} : { de: sources } }
}

// What the run that starts from the merged state would request.
function planned(english: Catalog, merged: LocaleState, lang = "de", full = false): Catalog {
	return keysToTranslate({
		source: englishSource(english),
		full,
		delta: computeDelta(merged.snapshot, english),
		existing: merged.catalogs[lang] ?? {},
		lang,
		sources: merged.sources[lang] ?? null
	})
}

function merge(english: Catalog, base: LocaleState, main: LocaleState, pr: LocaleState): LocaleState {
	return mergeLocaleState({ source: englishSource(english), base, main, pr })
}

describe("mergeLocaleState", () => {
	const OLD = { a: "Save", b: "Open" }
	const base = state(OLD, { a: "wrong", b: "Öffnen" })

	it("keeps a correction made on main and the PR's translation of another key", () => {
		const english = { ...OLD, b: "Open file" }
		const merged = merge(english, base, state(OLD, { a: "Speichern", b: "Öffnen" }), state(english, { a: "wrong", b: "Datei öffnen" }))

		expect(merged).toEqual(state(english, { a: "Speichern", b: "Datei öffnen" }, {}))
		expect(planned(english, merged)).toEqual({})
	})

	it("keeps the PR's translation of newer English over a correction of the old one", () => {
		const english = { ...OLD, a: "Save a copy" }
		const main = state(OLD, { a: "Speichern", b: "Öffnen" })
		const translated = { a: "Kopie speichern", b: "Öffnen" }

		expect(merge(english, base, main, state(english, translated)).catalogs["de"]).toEqual(translated)

		// The same for a stopped run, whose snapshot has not advanced: its record names the English.
		const stopped = merge(english, base, main, state(OLD, translated, { a: sourceHash(english.a) }))

		expect(stopped).toEqual(state(OLD, translated, { a: sourceHash(english.a) }))
		expect(planned(english, stopped)).toEqual({})
	})

	it("keeps a retranslation in the PR that main did not touch", () => {
		expect(merge(OLD, base, base, state(OLD, { a: "Sichern", b: "Öffnen" })).catalogs["de"]).toEqual({ a: "Sichern", b: "Öffnen" })
	})

	it("takes value and snapshot from main where only main covers the current English", () => {
		const english = { ...OLD, a: "Save a copy" }
		const main = state(english, { a: "Kopie speichern", b: "Öffnen" })
		const merged = merge(english, base, main, base)

		expect(merged).toEqual({ ...main, sources: { de: {} } })
		expect(planned(english, merged)).toEqual({})
	})

	it("keeps the PR's value where neither side covers the current English, and has it translated", () => {
		const english = { ...OLD, a: "Save now" }
		const merged = merge(
			english,
			base,
			state({ ...OLD, a: "Save it" }, { a: "Es speichern", b: "Öffnen" }),
			state({ ...OLD, a: "Save a copy" }, { a: "Kopie speichern", b: "Öffnen" })
		)

		expect(merged.catalogs["de"]).toEqual({ a: "Kopie speichern", b: "Öffnen" })
		expect(planned(english, merged)).toEqual({ a: "Save now" })
	})

	it("keeps a key removed on main removed", () => {
		const english = { a: OLD.a }
		const merged = merge(english, base, state(english, { a: "wrong" }), state(OLD, { a: "wrong", b: "Aufmachen" }, { b: "x" }))

		expect(merged).toEqual(state(english, { a: "wrong" }, {}))
	})

	it("has a translation deleted on main requested again", () => {
		const merged = merge(OLD, base, state(OLD, { b: "Öffnen" }), base)

		expect(merged.catalogs["de"]).toEqual({ b: "Öffnen" })
		expect(planned(OLD, merged)).toEqual({ a: OLD.a })
	})

	it("treats a plural group as one unit", () => {
		const english = { n_one: "{{count}} file", n_other: "{{count}} files" }
		const forms = { n_one: "a1", n_few: "a2", n_many: "a3", n_other: "a4" }
		const plural = (snapshot: Catalog, ru: Catalog): LocaleState => ({ snapshot, catalogs: { ru }, sources: {} })
		const corrected = { ...forms, n_few: "b2" }

		// Main corrected a form English lacks, the PR retranslated another one from the same English.
		expect(
			merge(english, plural(english, forms), plural(english, corrected), plural(english, { ...forms, n_one: "c1" })).catalogs["ru"]
		).toEqual(corrected)

		// The PR translated a changed `_one`: main's group belongs to the old wording.
		const before = { ...english, n_one: "One file" }
		const pr = { n_one: "c1", n_few: "c2", n_many: "c3", n_other: "c4" }

		expect(merge(english, plural(before, forms), plural(before, corrected), plural(english, pr)).catalogs["ru"]).toEqual(pr)
	})

	it("records the English of a value that the merged snapshot does not state", () => {
		// Main and the PR's stopped run both cover "Save a copy"; English has gone back to "Save".
		const newer = { ...OLD, a: "Save a copy" }
		const merged = merge(
			OLD,
			base,
			state(newer, { a: "Kopie speichern", b: "Öffnen" }),
			state(OLD, { a: "Kopie sichern", b: "Öffnen" }, { a: sourceHash(newer.a) })
		)

		expect(merged).toEqual(state(OLD, { a: "Kopie speichern", b: "Öffnen" }, { a: sourceHash(newer.a) }))
		expect(planned(OLD, merged)).toEqual({ a: OLD.a })
	})

	it("does not have a resumed full run request a correction again", () => {
		// The stopped full run covered `a` before it was corrected on main; `b` is still to do.
		const main = state(OLD, { a: "Speichern", b: "Öffnen" })
		const merged = merge(OLD, base, main, state(OLD, { a: "Sichern", b: "Öffnen" }, { a: sourceHash(OLD.a) }))

		expect(merged).toEqual({ ...main, sources: { de: { a: sourceHash(OLD.a) } } })
		expect(planned(OLD, merged, "de", true)).toEqual({ b: OLD.b })

		// A plural group, with a correction of a form English lacks.
		const english = { n_one: "{{count}} file", n_other: "{{count}} files" }
		const forms = { n_one: "a1", n_few: "a2", n_many: "a3", n_other: "a4" }
		const corrected = { ...forms, n_few: "b2" }
		const other = sourceHash(english.n_other)
		const record = { n_one: sourceHash(english.n_one), n_few: other, n_many: other, n_other: other }
		const plural = (ru: Catalog, sources: Record<string, Catalog> = {}): LocaleState => ({
			snapshot: english,
			catalogs: { ru },
			sources
		})
		const group = merge(english, plural(forms), plural(corrected), plural({ ...forms, n_one: "c1" }, { ru: record }))

		expect(group).toEqual(plural(corrected, { ru: record }))
		expect(planned(english, group, "ru", true)).toEqual({})
	})

	it("decides per language and keeps languages only one side has", () => {
		const languages = (catalogs: Record<string, Catalog>): LocaleState => ({ snapshot: OLD, catalogs, sources: {} })
		const merged = merge(
			OLD,
			languages({ de: { a: "1" }, fr: { a: "1" }, gone: { a: "1" } }),
			languages({ de: { a: "2" }, fr: { a: "1" }, ja: { a: "3" } }),
			languages({ de: { a: "1" }, fr: { a: "4" }, gone: { a: "1" }, ko: { a: "5" } })
		)

		expect(merged.catalogs).toEqual({ de: { a: "2" }, fr: { a: "4" }, ja: { a: "3" }, ko: { a: "5" } })
	})
})

describe("mergeLocaleFiles", () => {
	let root = ""

	beforeEach(() => {
		root = mkdtempSync(join(tmpdir(), "i18n-merge-"))
	})

	afterEach(() => {
		rmSync(root, { recursive: true, force: true })
	})

	function write(files: Record<string, unknown>): void {
		for (const [path, value] of Object.entries(files)) {
			mkdirSync(dirname(join(root, path)), { recursive: true })
			writeFileSync(join(root, path), JSON.stringify(value))
		}
	}

	function read(path: string): unknown {
		return JSON.parse(readFileSync(join(root, path), "utf8"))
	}

	function run(english: Catalog | Record<string, Catalog>): boolean {
		return mergeLocaleFiles({ english, baseDir: join(root, "base"), mainDir: join(root, "main"), prDir: join(root, "pr") })
	}

	it("merges flat catalogs into the PR's files, sorted", () => {
		write({
			"base/.en-snapshot.json": { a: "A", b: "B" },
			"base/de.json": { a: "old", b: "b" },
			"main/.en-snapshot.json": { a: "A", b: "B" },
			"main/de.json": { a: "fixed", b: "b" },
			"pr/.en-snapshot.json": { a: "A", b: "B" },
			"pr/.catalogs.json": { languages: { de: 2 } },
			"pr/de.json": { b: "b2", a: "old" },
			"pr/.sources/de.json": { b: sourceHash("B2") }
		})

		expect(run({ b: "B2", a: "A" })).toBe(true)
		expect(readFileSync(join(root, "pr/de.json"), "utf8")).toBe('{\n\t"a": "fixed",\n\t"b": "b2"\n}\n')
		expect(read("pr/.en-snapshot.json")).toEqual({ a: "A", b: "B" })
		expect(read("pr/.sources/de.json")).toEqual({ b: sourceHash("B2") })
		expect(read("pr/.catalogs.json")).toEqual({ languages: { de: 2 } })
	})

	it("merges each namespace of nested catalogs on its own", () => {
		write({
			"base/.en-snapshot.json": { one: { a: "A" }, two: { a: "X" } },
			"base/de.json": { one: { a: "old" }, two: { a: "x" } },
			"main/.en-snapshot.json": { one: { a: "A" }, two: { a: "X" } },
			"main/de.json": { one: { a: "fixed" }, two: { a: "x" } },
			"pr/.en-snapshot.json": { one: { a: "A" }, two: { a: "Y" } },
			"pr/de.json": { one: { a: "old" }, two: { a: "y" } }
		})

		expect(run({ one: { a: "A" }, two: { a: "Y" }, three: { a: "Z" } })).toBe(true)
		expect(read("pr/de.json")).toEqual({ one: { a: "fixed" }, two: { a: "y" }, three: {} })
		expect(read("pr/.en-snapshot.json")).toEqual({ one: { a: "A" }, two: { a: "Y" }, three: {} })
		// No record, no file.
		expect(readdirSync(join(root, "pr")).sort()).toEqual([".en-snapshot.json", "de.json"])
	})

	it("leaves the PR's files alone when a side has no snapshot", () => {
		write({
			"main/.en-snapshot.json": { a: "A" },
			"main/de.json": { a: "fixed" },
			"pr/.en-snapshot.json": { a: "A" },
			"pr/de.json": { a: "old" }
		})

		expect(run({ a: "A" })).toBe(false)
		expect(read("pr/de.json")).toEqual({ a: "old" })
	})
})
