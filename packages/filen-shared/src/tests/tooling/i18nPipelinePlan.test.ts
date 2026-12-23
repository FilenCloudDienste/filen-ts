import { describe, expect, it, vi } from "vitest"
import {
	applyRemovals,
	buildBatchRequest,
	catalogIssues,
	computeDelta,
	coveredKeyCount,
	coversEveryLanguage,
	englishSource,
	keysToRemove,
	keysToTranslate,
	LANGUAGE_NAMES,
	markupSet,
	missingKeys,
	placeholderSet,
	recordSources,
	sourceHash,
	staleKeys,
	translateBatch,
	TranslationValidationError,
	translateDryRun,
	type BatchResponse
} from "@filen/shared/tooling/i18n"
import { SUPPORTED_LANGUAGES } from "@filen/shared/languages"

const EN = {
	cancel: "Cancel",
	files_one: "{{count}} file",
	files_other: "{{count}} files",
	link: "Open <link>{{name}}</link>"
}

describe("computeDelta", () => {
	it("is empty without a snapshot", () => {
		expect(computeDelta(null, EN)).toEqual({ upsert: {}, removed: [] })
	})

	it("lists changed and new keys as upserts and vanished ones as removals", () => {
		expect(computeDelta({ cancel: "Abort", gone: "x", files_one: "{{count}} file" }, EN)).toEqual({
			upsert: { cancel: "Cancel", files_other: "{{count}} files", link: "Open <link>{{name}}</link>" },
			removed: ["gone"]
		})
	})
})

describe("keysToTranslate", () => {
	const source = englishSource(EN)

	it("expands plural groups to the language's categories in full mode", () => {
		expect(
			Object.keys(keysToTranslate({ source, full: true, delta: { upsert: {}, removed: [] }, existing: {}, lang: "ru" })).sort()
		).toEqual(["cancel", "files_few", "files_many", "files_one", "files_other", "link"].sort())
	})

	it("fills only what a target lacks, and a changed plural's whole group", () => {
		const existing = { cancel: "Abbrechen", files_one: "{{count}} Datei", files_other: "{{count}} Dateien" }

		expect(keysToTranslate({ source, full: false, delta: { upsert: {}, removed: [] }, existing, lang: "de" })).toEqual({
			link: EN.link
		})
		expect(
			Object.keys(
				keysToTranslate({ source, full: false, delta: { upsert: { files_other: "x" }, removed: [] }, existing, lang: "de" })
			).sort()
		).toEqual(["files_one", "files_other", "link"])
	})

	it("adds the CLDR forms a reviewed group is missing without touching it", () => {
		const existing = { cancel: "a", link: "b", files_one: "c", files_other: "d" }

		expect(keysToTranslate({ source, full: false, delta: { upsert: {}, removed: [] }, existing, lang: "pl" })).toEqual({
			files_few: EN.files_other,
			files_many: EN.files_other
		})
	})
})

describe("keysToTranslate resuming a FULL run", () => {
	const source = englishSource(EN)
	const delta = { upsert: {}, removed: [] }
	const translated = {
		cancel: "Abbrechen",
		files_one: "{{count}} Datei",
		files_other: "{{count}} Dateien",
		link: "Öffne <link>{{name}}</link>"
	}

	function recordOf(english: Record<string, string>): Record<string, string> {
		const record: Record<string, string> = {}

		recordSources(record, english, english)

		return record
	}

	it("translates everything without a record", () => {
		expect(keysToTranslate({ source, full: true, delta, existing: translated, lang: "de", sources: null })).toEqual(EN)
	})

	it("skips keys translated from the current English", () => {
		expect(keysToTranslate({ source, full: true, delta, existing: translated, lang: "de", sources: recordOf(EN) })).toEqual({})
	})

	it("retranslates a key whose English changed, or that the catalog lacks", () => {
		const sources = recordOf({ ...EN, cancel: "Abort" })
		const withoutLink: Record<string, string> = { ...translated }

		Reflect.deleteProperty(withoutLink, "link")

		expect(keysToTranslate({ source, full: true, delta, existing: withoutLink, lang: "de", sources })).toEqual({
			cancel: "Cancel",
			link: EN.link
		})
	})

	it("retranslates a plural group whole when one form is stale", () => {
		const sources = recordOf({ ...EN, files_one: "{{count}} item" })

		expect(keysToTranslate({ source, full: true, delta, existing: translated, lang: "de", sources })).toEqual({
			files_one: EN.files_one,
			files_other: EN.files_other
		})
	})

	it("records the English the _few / _many forms were translated from", () => {
		const subset = keysToTranslate({ source, full: true, delta, existing: {}, lang: "ru", sources: {} })
		const record: Record<string, string> = {}

		recordSources(record, { files_few: "x" }, subset)
		expect(record).toEqual({ files_few: sourceHash(EN.files_other) })
		expect(sourceHash("Cancel")).toMatch(/^[0-9a-f]{16}$/)
		expect(sourceHash("Cancel")).not.toBe(sourceHash("Cancel "))
	})
})

describe("keysToTranslate resuming a DELTA run", () => {
	const source = englishSource(EN)
	const translated = {
		cancel: "Abbrechen",
		files_one: "{{count}} Datei",
		files_other: "{{count}} Dateien",
		link: "Öffne <link>{{name}}</link>"
	}
	// Every key changed since the snapshot: the delta a run sees while its translations sit in an unmerged PR.
	const delta = { upsert: EN, removed: [] }

	function recordOf(english: Record<string, string>): Record<string, string> {
		const record: Record<string, string> = {}

		recordSources(record, english, english)

		return record
	}

	it("does not request again what a stopped run already translated from the current English", () => {
		expect(keysToTranslate({ source, full: false, delta, existing: translated, lang: "de", sources: recordOf(EN) })).toEqual({})
	})

	it("requests a changed key whose record holds older English, and its whole plural group", () => {
		const sources = recordOf({ ...EN, cancel: "Abort", files_other: "{{count}} items" })

		expect(keysToTranslate({ source, full: false, delta, existing: translated, lang: "de", sources })).toEqual({
			cancel: EN.cancel,
			files_one: EN.files_one,
			files_other: EN.files_other
		})
	})

	it("requests a recorded key the catalog no longer holds", () => {
		const existing: Record<string, string> = { ...translated }

		Reflect.deleteProperty(existing, "cancel")

		expect(keysToTranslate({ source, full: false, delta, existing, lang: "de", sources: recordOf(EN) })).toEqual({ cancel: EN.cancel })
	})

	it("requests the whole delta without a record", () => {
		expect(keysToTranslate({ source, full: false, delta, existing: translated, lang: "de", sources: null })).toEqual(EN)
	})
})

describe("keysToTranslate after English went back to the snapshot", () => {
	const source = englishSource(EN)
	const delta = computeDelta(EN, EN)
	const existing = {
		cancel: "Отмена",
		files_one: "{{count}} файл",
		files_few: "{{count}} файла",
		files_many: "{{count}} файлов",
		files_other: "{{count}} файла",
		link: "<link>{{name}}</link>"
	}

	function plan(sources: Record<string, string> | null): Record<string, string> {
		return keysToTranslate({ source, full: false, delta, existing, lang: "ru", sources })
	}

	it("requests a key whose record holds other English", () => {
		expect(plan({ cancel: sourceHash("Abort"), link: sourceHash(EN.link) })).toEqual({ cancel: EN.cancel })
	})

	it("requests nothing for a matching or missing record", () => {
		expect(plan({ cancel: sourceHash(EN.cancel), files_few: sourceHash(EN.files_other) })).toEqual({})
		expect(plan({})).toEqual({})
		expect(plan(null)).toEqual({})
	})

	it("requests a plural group whole when the record of one form is stale", () => {
		expect(plan({ files_few: sourceHash("{{count}} items"), files_one: sourceHash(EN.files_one) })).toEqual({
			files_one: EN.files_one,
			files_few: EN.files_other,
			files_many: EN.files_other,
			files_other: EN.files_other
		})
	})

	it("requests nothing more once the new translation is recorded", () => {
		const sources = { cancel: sourceHash("Abort"), files_other: sourceHash("{{count}} items") }
		const planned = plan(sources)

		recordSources(sources, planned, planned)
		expect(plan(sources)).toEqual({})
	})
})

describe("keysToRemove", () => {
	const source = englishSource(EN)
	const existing = { cancel: "a", files_few: "b", added: "c", unknown: "d" }

	it("removes in delta mode what left English since the snapshot or since a stopped run translated it", () => {
		expect(
			keysToRemove({
				source,
				full: false,
				delta: { upsert: {}, removed: ["gone"] },
				existing,
				sources: { cancel: "x", files_few: "x", added: "x" }
			})
		).toEqual(["gone", "added"])
	})

	it("removes in full mode whatever English does not have", () => {
		expect(keysToRemove({ source, full: true, delta: { upsert: {}, removed: [] }, existing, sources: { old: "x" } })).toEqual([
			"added",
			"unknown",
			"old"
		])
	})
})

describe("staleKeys", () => {
	it("lists keys no English key or plural group produces", () => {
		expect(staleKeys(englishSource(EN), { cancel: "a", files_few: "b", files_one: "c", gone: "d", gone_one: "e" })).toEqual([
			"gone",
			"gone_one"
		])
	})
})

describe("applyRemovals", () => {
	it("drops a removed key and every plural sibling", () => {
		const target = { gone_one: "a", gone_few: "b", gone_other: "c", kept: "d" }

		applyRemovals(target, ["gone_one"])

		expect(target).toEqual({ kept: "d" })
	})
})

describe("coversEveryLanguage", () => {
	it("is true only for a run over every language", () => {
		expect(coversEveryLanguage(["de", "fr"], ["fr", "de"])).toBe(true)
		expect(coversEveryLanguage(["de"], ["fr", "de"])).toBe(false)
	})
})

describe("LANGUAGE_NAMES", () => {
	it("names every target language", () => {
		expect(Object.keys(LANGUAGE_NAMES).sort()).toEqual(SUPPORTED_LANGUAGES.filter(lang => lang !== "en").sort())
	})
})

describe("translateBatch", () => {
	const ok: BatchResponse = {
		stop_reason: "end_turn",
		content: [{ type: "thinking" }, { type: "text", text: JSON.stringify({ cancel: "Abbrechen" }) }]
	}

	it("sends the cached system blocks and reads the reply", async () => {
		const createMessage = vi.fn(() => Promise.resolve(ok))

		await expect(
			translateBatch({ createMessage, model: "m", system: ["ctx"], lang: "de", languageName: "German", batch: { cancel: "Cancel" } })
		).resolves.toEqual({ cancel: "Abbrechen" })

		expect(createMessage).toHaveBeenCalledWith(
			buildBatchRequest({ model: "m", system: ["ctx"], languageName: "German", batch: { cancel: "Cancel" } })
		)
		expect(buildBatchRequest({ model: "m", system: ["a"], languageName: "German", batch: {} }).system).toEqual([
			{ type: "text", text: "a", cache_control: { type: "ephemeral" } }
		])
	})

	it("throws a validation error when the model stops early, returns no text or unreadable JSON", async () => {
		const args = { model: "m", system: [], lang: "de", languageName: "German", batch: {} }

		await expect(
			translateBatch({
				...args,
				createMessage: () => Promise.resolve({ stop_reason: "end_turn", content: [{ type: "text", text: "{" }] })
			})
		).rejects.toBeInstanceOf(TranslationValidationError)

		await expect(
			translateBatch({ ...args, createMessage: () => Promise.resolve({ stop_reason: "max_tokens", content: [] }) })
		).rejects.toThrow("stopped early")
		await expect(
			translateBatch({ ...args, createMessage: () => Promise.resolve({ stop_reason: "end_turn", content: [] }) })
		).rejects.toThrow("No text content")
	})

	it("has a free dry-run stub", () => {
		expect(translateDryRun("de", { a: "Cancel" })).toEqual({ a: "de:Cancel" })
	})
})

describe("catalog checks", () => {
	it("read placeholder and markup sets", () => {
		expect([...placeholderSet("{{a}} {{ b }} {{a}}")]).toEqual(["a", "b"])
		expect([...markupSet("<link>x</link><br/>")]).toEqual(["<link>", "</link>", "<br/>"])
	})

	it("pass a faithful translation", () => {
		const target = {
			cancel: "Отмена",
			files_one: "{{count}} файл",
			files_few: "{{count}} файла",
			files_many: "{{count}} файлов",
			files_other: "{{count}} файла",
			link: "<link>{{name}}</link>"
		}

		expect(catalogIssues(EN, target, "ru")).toEqual([])
		expect(missingKeys(EN, target)).toEqual([])
		expect(coveredKeyCount(EN, target)).toBe(4)
	})

	it("allow a _one form without {{count}}", () => {
		expect(catalogIssues(EN, { files_one: "Eine Datei", files_other: "{{count}} Dateien" }, "de")).toEqual([])
	})

	it("report placeholder, markup, plural and unknown-key problems", () => {
		const target = { cancel: "{{x}}", files_one: "{{count}} файл", files_other: "{{count}} файла", link: "{{name}}", extra: "?" }

		expect(catalogIssues(EN, target, "ru")).toEqual([
			"cancel: placeholders x differ from English ",
			"link: markup differs from English",
			"extra: not in English",
			"files: missing plural form _many",
			"files: missing plural form _few"
		])
		expect(catalogIssues(EN, { files_few: "{{count}}", files_one: "a", files_other: "b {{count}}" }, "de")).toContain(
			"files: plural form _few is never selected in de"
		)
		expect(missingKeys(EN, {})).toEqual(Object.keys(EN))
	})
})
