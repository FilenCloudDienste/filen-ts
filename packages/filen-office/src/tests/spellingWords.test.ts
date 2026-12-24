import { describe, expect, it } from "vitest"
import type { SpellingChecker } from "../core/spelling/checker"
import { DictionaryChoice, ParagraphWords, type WordRules, spacesOnly, spellingQuery } from "../core/spelling/words"
import { wordSegments } from "../core/text/index"

function checker(known: Record<string, boolean>, dictionaryFor: (language: string) => string | undefined = () => "en"): SpellingChecker {
	return {
		dictionaryFor,
		known: (_dictionary, word) => known[word],
		check: () => Promise.resolve(),
		suggest: () => Promise.resolve([]),
		addToDictionary: () => Promise.resolve(),
		subscribe: () => () => undefined
	}
}

const RULES: WordRules = { ignoreUppercase: true, ignoreWordsWithNumbers: true, ignoreAddresses: true }

// The words of `text` that are looked up.
function lookedUp(text: string, rules: WordRules = RULES): string[] {
	const words = new ParagraphWords(text, rules, checker({}), new Map())
	const out: string[] = []

	wordSegments(text, (start, end, flags) => {
		const word = text.slice(start, end)

		if (/\p{L}/u.test(word) && words.looksUp(word, start, end, flags)) out.push(word)
	})

	return out
}

describe("spelling words", () => {
	it("skips numbers, capitals, dotted and underscored words, kana and addresses", () => {
		expect(lookedUp("plain ABC abc1 snake_case e.g カタカナ see https://example.com/path or mail a@b.org end")).toEqual([
			"plain",
			"see",
			"or",
			"mail",
			"end"
		])
		expect(
			lookedUp("ABC abc1 https://example.com", { ignoreUppercase: false, ignoreWordsWithNumbers: false, ignoreAddresses: false })
		).toEqual(["ABC", "abc1", "https"])
	})

	it("answers a word before a period by its abbreviation, and collects unknown words", () => {
		const unknown = new Map<string, Set<string>>()
		const text = "etc. foo. bar"
		const words = new ParagraphWords(text, RULES, checker({ etc: false, "etc.": true, foo: false, "foo.": false }), unknown)

		expect(words.verdict("en", "etc", 3)).toBe(true)
		expect(words.verdict("en", "foo", 8)).toBe(false)
		expect(words.verdict("en", "bar", 13)).toBeUndefined()
		expect(unknown.get("en")).toEqual(new Set(["bar"]))

		const dotted = new Map<string, Set<string>>()

		expect(new ParagraphWords("qux.", RULES, checker({}), dotted).verdict("en", "qux", 3)).toBeUndefined()
		expect(dotted.get("en")).toEqual(new Set(["qux", "qux."]))
	})

	it("asks the checker for a language's dictionary once", () => {
		let asked = 0
		const choice = new DictionaryChoice(
			checker({}, language => {
				asked++

				return language === "en-US" ? "en" : undefined
			})
		)

		expect(choice.for("en-US")).toBe("en")
		expect(choice.for("en-US")).toBe("en")
		expect(choice.for("xx")).toBeUndefined()
		expect(choice.for("xx")).toBeUndefined()
		expect(asked).toBe(2)
	})

	it("finds a word repeated after only spaces, case-insensitively, until something parts them", () => {
		const text = "The the, the x the the"
		const words = new ParagraphWords(text, RULES, checker({}), new Map())
		const repeated: string[] = []

		wordSegments(text, (start, end) => {
			const word = text.slice(start, end)

			if (!/\p{L}/u.test(word)) {
				words.between(start, end)

				return
			}

			if (word === "x") {
				words.skipped()

				return
			}

			const lower = words.repeats(word, start, end)

			if (lower !== undefined) repeated.push(`${lower}@${start}`)
		})

		expect(repeated).toEqual(["the@4", "the@19"])
	})

	it("looks words up without soft hyphens and word joiners", () => {
		expect(spellingQuery("infor\u00adma\u00adtion")).toBe("information")
		expect(spellingQuery("infor\u2060mation")).toBe("information")
		expect(spellingQuery("cafe\u00ad\u0301\u2019s")).toBe("caf\u00e9's")
	})

	it("finds a word repeated with other soft hyphens, by its plain form", () => {
		const text = "Pro\u00adgram program pro\u2060gram"
		const words = new ParagraphWords(text, RULES, checker({}), new Map())

		expect(words.repeats("Pro\u00adgram", 0, 8)).toBeUndefined()
		expect(words.repeats("program", 9, 16)).toBe("program")
		expect(words.repeats("pro\u2060gram", 17, 25)).toBe("program")
	})

	it("counts spaces, no-break spaces and word joiners as spaces", () => {
		expect(spacesOnly("a  ⁠b", 1, 4)).toBe(true)
		expect(spacesOnly("a, b", 1, 3)).toBe(false)
		expect(spacesOnly("ab", 1, 1)).toBe(false)
	})
})
