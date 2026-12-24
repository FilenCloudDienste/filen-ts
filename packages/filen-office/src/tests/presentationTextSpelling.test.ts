import { EditorState, TextSelection } from "prosemirror-state"
import { describe, expect, it } from "vitest"
import type { SpellingChecker } from "@filen/office/core/docx/spelling"
import type { TextDefaults } from "../core/presentation/edit/commands/text"
import type { Paragraph, RunProps } from "../core/presentation/model"
import { bodyToDoc, presentationTextSchema } from "../core/presentation/text/schema"
import { MAX_TEXT_SPELLING_ISSUES, TextSpelling, TextSpellingScope, type TextSpellingOptions } from "../core/presentation/text/spelling"
import { spellingPaths } from "../react/presentation/edit/text/spelling"

// A spellchecker over fixed word lists, answering checks asynchronously like a worker would.
class FakeChecker implements SpellingChecker {
	readonly words: Record<string, Set<string>> = {
		en: new Set(["hello", "world", "the", "end", "is", "a", "slide", "title", "etc."]),
		de: new Set(["Haus", "und"])
	}
	readonly cache = new Map<string, boolean>()
	readonly checked: string[] = []
	documents = 0
	private readonly listeners = new Set<() => void>()

	open(): () => void {
		this.documents++

		return () => {
			this.documents--

			// Like the real host, the last close drops every held verdict.
			if (this.documents === 0) this.cache.clear()
		}
	}

	dictionaryFor(language: string): string | undefined {
		return language.startsWith("en") ? "en" : language.startsWith("de") ? "de" : undefined
	}

	known(dictionary: string, word: string): boolean | undefined {
		return this.cache.get(`${dictionary}:${word}`)
	}

	check(dictionary: string, words: Iterable<string>): Promise<void> {
		const list = [...words]

		this.checked.push(...list)

		return Promise.resolve().then(() => {
			for (const word of list)
				this.cache.set(
					`${dictionary}:${word}`,
					this.words[dictionary]?.has(word) === true || this.words[dictionary]?.has(word.toLowerCase()) === true
				)
		})
	}

	suggest(_dictionary: string, word: string, options: { more?: boolean } = {}): Promise<readonly string[]> {
		if (word === "wrold") return Promise.resolve(["world"])

		return Promise.resolve(options.more === true ? ["slow"] : [])
	}

	addToDictionary(word: string): Promise<void> {
		this.words["en"]?.add(word.toLowerCase())

		for (const key of [...this.cache.keys()]) if (this.cache.get(key) === false) this.cache.delete(key)
		for (const listener of this.listeners) listener()

		return Promise.resolve()
	}

	subscribe(listener: () => void): () => void {
		this.listeners.add(listener)

		return () => {
			this.listeners.delete(listener)
		}
	}
}

// Timers run by hand: advance() runs what is due and the promises it starts until nothing more is.
function manualTimers() {
	let time = 0
	const queue = new Map<number, { at: number; callback: () => void }>()
	let next = 1

	return {
		timers: {
			set: (callback: () => void, ms: number) => {
				const id = next++

				queue.set(id, { at: time + ms, callback })

				return id
			},
			clear: (handle: unknown) => {
				queue.delete(handle as number)
			}
		},
		async advance(ms: number): Promise<void> {
			time += ms

			for (let round = 0; round < 100; round++) {
				await new Promise(resolve => setTimeout(resolve, 0))

				const due = [...queue].filter(([, entry]) => entry.at <= time)

				if (due.length === 0) return

				for (const [id, entry] of due) {
					queue.delete(id)
					entry.callback()
				}
			}
		}
	}
}

const EN: RunProps = { lang: "en-US" }

function para(...runs: (string | readonly [string, RunProps])[]): Paragraph {
	return {
		pPr: {},
		runs: runs.map(run => (typeof run === "string" ? { kind: "r", text: run, rPr: EN } : { kind: "r", text: run[0], rPr: run[1] }))
	}
}

function stateOf(...paragraphs: Paragraph[]): EditorState {
	const { doc } = bodyToDoc({ bodyPr: {}, paragraphs })

	return EditorState.create({ doc, schema: presentationTextSchema, selection: TextSelection.atEnd(doc) })
}

const NO_DEFAULTS: TextDefaults = { paragraph: () => ({}) }

async function open(state: EditorState, options: Omit<TextSpellingOptions, "timers"> = {}, defaults: TextDefaults = NO_DEFAULTS) {
	const checker = new FakeChecker()
	const clock = manualTimers()
	const spelling = new TextSpelling(checker, { ...options, timers: clock.timers })

	spelling.update(state.doc, defaults, -1)
	await clock.advance(0)

	return { checker, clock, spelling }
}

function words(spelling: TextSpelling, state: EditorState): string[] {
	return spelling.marks().map(mark => `${mark.kind}:${state.doc.textBetween(mark.from, mark.to)}`)
}

describe("TextSpelling", () => {
	it("marks misspelt and repeated words by each run's language", async () => {
		const state = stateOf(para("Hello wrold, the the end"), para(["Haus und Strase", { lang: "de-DE" }]))
		const { spelling, checker } = await open(state)

		expect(words(spelling, state)).toEqual(["spelling:wrold", "repeated:the", "spelling:Strase"])
		expect(checker.documents).toBe(1)

		spelling.dispose()
		expect(checker.documents).toBe(0)
	})

	it("takes the language from the list style's defRPr, then the default; skips noProof, fields and unknown languages", async () => {
		const { doc } = bodyToDoc({
			bodyPr: {},
			paragraphs: [
				{
					pPr: {},
					runs: [
						{ kind: "r", text: "wrold ", rPr: {} },
						{ kind: "r", text: "xyzzy ", rPr: { noProof: true } },
						{ kind: "fld", type: "slidenum", id: "{1}", text: "qqq", rPr: {} },
						{ kind: "r", text: " blorp", rPr: { lang: "fr-FR" } }
					]
				}
			]
		})
		const state = EditorState.create({ doc, schema: presentationTextSchema })
		const inherited: TextDefaults = { paragraph: () => ({ defRPr: { lang: "en-GB" } }) }

		expect(words((await open(state, {}, inherited)).spelling, state)).toEqual(["spelling:wrold"])
		expect(words((await open(state, { defaultLanguage: "en-US" })).spelling, state)).toEqual(["spelling:wrold"])
		expect(words((await open(state)).spelling, state)).toEqual([])
	})

	it("follows the proofing options", async () => {
		const state = stateOf(para("ABCD x2y ~/blorp/zzq the the"))

		expect(words((await open(state)).spelling, state)).toEqual(["repeated:the"])
		expect(
			words(
				(await open(state, { ignoreUppercase: false, ignoreWordsWithNumbers: false, ignoreAddresses: false, flagRepeated: false }))
					.spelling,
				state
			)
		).toEqual(["spelling:ABCD", "spelling:x2y", "spelling:blorp", "spelling:zzq"])
	})

	it("moves marks through an edit, drops those it touched, and rescans only the edited paragraph", async () => {
		let state = stateOf(para("wrold"), para("Hello wrold"))
		const { spelling, checker, clock } = await open(state)

		expect(spelling.marks().map(mark => mark.from)).toEqual([1, 14])

		// Text typed in the first paragraph moves the second one's mark at once.
		state = state.apply(state.tr.insertText("Hello ", 1))
		spelling.update(state.doc, NO_DEFAULTS, -1)
		expect(spelling.marks().map(mark => [mark.from, mark.to])).toEqual([[20, 25]])

		checker.checked.length = 0
		await clock.advance(300)
		expect(words(spelling, state)).toEqual(["spelling:wrold", "spelling:wrold"])
		// Every word already had a verdict, and the second paragraph's result was kept.
		expect(checker.checked).toEqual([])
	})

	it("does not mark the word being typed until the caret leaves it", async () => {
		let state = stateOf(para("Hello "))
		const { spelling, clock } = await open(state)

		state = state.apply(state.tr.insertText("wrol", state.doc.content.size - 1))
		spelling.update(state.doc, NO_DEFAULTS, state.doc.content.size - 1)
		await clock.advance(300)
		expect(spelling.marks()).toEqual([])

		spelling.update(state.doc, NO_DEFAULTS, 1)
		expect(words(spelling, state)).toEqual(["spelling:wrol"])
	})

	it("suggests, replaces, ignores and adds words", async () => {
		const state = stateOf(para("Hello wrold the the"))
		const { spelling, clock } = await open(state)
		const at = spelling.marks()[0]?.from ?? -1

		expect(await spelling.suggestions(at)).toEqual(["world"])

		const replaced = spelling.replaceWord(state, at, "world")

		expect(replaced?.doc.textContent).toBe("Hello world the the")

		const repeat = spelling.marks().find(mark => mark.kind === "repeated")?.from ?? -1

		expect(spelling.replaceWord(state, repeat, "")?.doc.textContent).toBe("Hello wrold the")
		// A state of another document is never edited.
		expect(spelling.replaceWord(stateOf(para("other")), at, "world")).toBeUndefined()

		expect(spelling.ignoreAll(at)).toBe(true)
		expect(words(spelling, state)).toEqual(["repeated:the"])
		await clock.advance(0)
		expect(words(spelling, state)).toEqual(["repeated:the"])

		const state2 = stateOf(para("Hello blorp"))
		const second = await open(state2)

		expect(await second.spelling.addToDictionary(second.spelling.marks()[0]?.from ?? -1)).toBe(true)
		await second.clock.advance(0)
		expect(second.spelling.marks()).toEqual([])
	})

	it("checks words without their soft hyphens and word joiners", async () => {
		const state = stateOf(para("Hel\u00adlo wor\u2060ld wr\u00adold"))
		const { spelling, checker } = await open(state)

		expect(checker.checked).toEqual(["Hello", "world", "wrold"])
		expect(words(spelling, state)).toEqual(["spelling:wr\u00adold"])

		const at = spelling.marks()[0]?.from ?? -1

		expect(await spelling.suggestions(at)).toEqual(["world"])
		expect(spelling.replaceWord(state, at, "world")?.doc.textContent).toBe("Hel\u00adlo wor\u2060ld world")
	})

	it("ignores a repeated word with soft hyphens wherever it repeats", async () => {
		const state = stateOf(para("slide sli\u00adde"), para("sl\u00adide slide"))
		const { spelling, clock } = await open(state)

		expect(words(spelling, state)).toEqual(["repeated:sli\u00adde", "repeated:slide"])
		expect(spelling.ignoreAll(spelling.marks()[0]?.from ?? -1)).toBe(true)
		await clock.advance(0)
		expect(words(spelling, state)).toEqual([])
	})

	it("keeps Ignore All for every body of a scope, after the body that ignored closes", async () => {
		const checker = new FakeChecker()
		const clock = manualTimers()
		const scope = new TextSpellingScope()
		// The deck holds its own handle while its bodies open and close.
		const deck = checker.open()
		const slide = stateOf(para("Hello wrold the the"))
		const notes = stateOf(para("wrold the the end"))
		const first = new TextSpelling(checker, { timers: clock.timers, scope })
		const other = new TextSpelling(checker, { timers: clock.timers, scope })

		first.update(slide.doc, NO_DEFAULTS, -1)
		other.update(notes.doc, NO_DEFAULTS, -1)
		await clock.advance(0)
		expect(words(other, notes)).toEqual(["spelling:wrold", "repeated:the"])

		expect(first.ignoreAll(first.marks()[0]?.from ?? -1)).toBe(true)
		expect(first.ignoreAll(first.marks()[0]?.from ?? -1)).toBe(true)
		await clock.advance(0)
		// The other body open meanwhile drops them as well.
		expect(words(other, notes)).toEqual([])
		first.dispose()
		other.dispose()

		const checked = checker.checked.length
		const reopened = new TextSpelling(checker, { timers: clock.timers, scope })

		reopened.update(slide.doc, NO_DEFAULTS, -1)
		await clock.advance(0)
		expect(words(reopened, slide)).toEqual([])
		// Verdicts held by the checker are not asked for again.
		expect(checker.checked.length).toBe(checked)
		reopened.dispose()
		expect(checker.documents).toBe(1)
		deck()
		expect(checker.documents).toBe(0)

		// Without a handle held across them, a reopened body asks for every verdict again.
		const after = new TextSpelling(checker, { timers: clock.timers, scope })

		after.update(slide.doc, NO_DEFAULTS, -1)
		await clock.advance(0)
		expect(checker.checked.length).toBeGreaterThan(checked)
		after.dispose()
	})

	it("keeps at most a bounded number of marks", async () => {
		const state = stateOf(para(Array.from({ length: MAX_TEXT_SPELLING_ISSUES + 50 }, () => "zzq").join(" ")))
		const { spelling } = await open(state, { flagRepeated: false })

		expect(spelling.marks()).toHaveLength(MAX_TEXT_SPELLING_ISSUES)
	})
})

describe("spellingPaths", () => {
	it("draws a wave under misspellings and a double line under repeated words, in screen px", () => {
		const boxes = () => [{ x: 10, top: 0, width: 12, height: 20 }]
		const paths = spellingPaths(
			[
				{ from: 1, to: 3, kind: "spelling" },
				{ from: 5, to: 7, kind: "repeated" }
			],
			boxes,
			0.5
		)

		expect(paths.spelling).toBe("M10 19.5q0.75 -2 1.5 0t1.5 0t1.5 0t1.5 0t1.5 0t1.5 0t1.5 0t1.5 0")
		expect(paths.repeated).toBe("M10 19.5h12M10 18.5h12")
	})
})
