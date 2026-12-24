import type { Node } from "prosemirror-model"
import type { EditorState, Transaction } from "prosemirror-state"
import type { SpellingChecker, SpellingIssue, SpellingMark, SpellingSuggestOptions } from "../../spelling/checker"
import {
	DictionaryChoice,
	type ParagraphScan,
	ParagraphWords,
	type RelativeIssue,
	type SpellingTimers,
	type WordRules,
	defaultTimers,
	inWordStyle,
	spellingQuery,
	withoutInvisible
} from "../../spelling/words"
import { WORD_LETTER, wordSegments } from "../../text/index"
import type { TextDefaults } from "../edit/commands/text"
import type { ParaProps, RunProps } from "../model"
import { presentationTextSchema, runPropsOf } from "./schema"

// Spelling of one DrawingML text body being edited (a shape's, a notes body's), headless: misspelled and repeated
// words as document ranges for the view to mark, and the actions on them. A run's language is its a:rPr lang, else
// the paragraph level's defRPr lang along the body's chain, else the app's proofing language; noProof runs, fields and
// kept content (math) are never checked. Paragraph nodes are immutable and shared across edits, so a paragraph's
// complete result is kept by node: an edit rescans only the paragraphs it replaced. Marks the edit touched go at once,
// those after it move; a pass after a short pause finds them again. The word being typed is not marked until the caret
// leaves it. Words ignored are kept by a TextSpellingScope, shared by every body of one deck.

// What Ignore All took out, for every body of a deck (the slides' and the notes') for as long as the deck is open.
export class TextSpellingScope {
	private readonly words = new Set<string>()
	private readonly repeats = new Set<string>()
	private readonly listeners = new Set<() => void>()

	// `key`: a misspelled word's spelling query, a repeated word as ParagraphWords.repeats gives it.
	ignores(kind: SpellingIssue["kind"], key: string): boolean {
		return (kind === "repeated" ? this.repeats : this.words).has(key)
	}

	ignore(kind: SpellingIssue["kind"], key: string): void {
		const set = kind === "repeated" ? this.repeats : this.words

		if (set.has(key)) return

		set.add(key)

		for (const listener of [...this.listeners]) listener()
	}

	// Hears every word ignored.
	subscribe(listener: () => void): () => void {
		this.listeners.add(listener)

		return () => {
			this.listeners.delete(listener)
		}
	}
}

export interface TextSpellingOptions {
	// For text whose runs and list styles name no language.
	readonly defaultLanguage?: string
	readonly ignoreUppercase?: boolean
	readonly ignoreWordsWithNumbers?: boolean
	readonly ignoreAddresses?: boolean
	readonly flagRepeated?: boolean
	// Pause after an edit before the body is checked again (ms).
	readonly delayMs?: number
	readonly timers?: SpellingTimers
	// The deck's ignored words; this body's own when absent.
	readonly scope?: TextSpellingScope
}

const DELAY_MS = 300
// Marks kept per body: a body in the wrong language would otherwise be marked word by word.
export const MAX_TEXT_SPELLING_ISSUES = 2000
const NO_MARKS: readonly SpellingIssue[] = Object.freeze([])
const OBJECT = "￼"
const nodes = presentationTextSchema.nodes

const NO_ISSUES: readonly RelativeIssue[] = Object.freeze([])

// The changed range between two documents: its start, and its end in the old and the new one.
function diff(before: Node, after: Node): { readonly start: number; readonly endBefore: number; readonly endAfter: number } | undefined {
	const start = before.content.findDiffStart(after.content)

	if (start === null) return undefined

	const end = before.content.findDiffEnd(after.content)
	let endBefore = end?.a ?? before.content.size
	let endAfter = end?.b ?? after.content.size
	// Repeated content can make the end found before the start: both ends move past it.
	const overlap = start - Math.min(endBefore, endAfter)

	if (overlap > 0) {
		endBefore += overlap
		endAfter += overlap
	}

	return { start, endBefore, endAfter }
}

export class TextSpelling {
	private readonly checker: SpellingChecker
	private readonly options: TextSpellingOptions
	private readonly delay: number
	private readonly timers: SpellingTimers
	private readonly listeners = new Set<() => void>()
	private readonly unsubscribe: (() => void)[] = []
	// Complete results (every word had a verdict) by paragraph node; a new map when verdicts or defaults change.
	private results = new WeakMap<Node, readonly RelativeIssue[]>()
	private readonly dictionaries: DictionaryChoice
	private readonly rules: WordRules
	// Words asked for since the last edit or notice, by dictionary (never asked twice), and dictionaries that failed.
	private requested = new Map<string, Set<string>>()
	private readonly failed = new Set<string>()
	private readonly scope: TextSpellingScope
	private docValue: Node | undefined = undefined
	private defaults: TextDefaults | undefined = undefined
	private issues: readonly SpellingIssue[] = NO_MARKS
	private marksValue: readonly SpellingMark[] = NO_MARKS
	private lastEdit: { from: number; to: number } | undefined = undefined
	private suppressed: SpellingIssue | undefined = undefined
	private caret = -1
	private timer: unknown = undefined
	private disposed = false

	constructor(checker: SpellingChecker, options: TextSpellingOptions = {}) {
		this.checker = checker
		this.options = options
		this.delay = options.delayMs ?? DELAY_MS
		this.timers = options.timers ?? defaultTimers("TextSpellingOptions.timers")
		this.dictionaries = new DictionaryChoice(checker)
		this.rules = {
			ignoreUppercase: options.ignoreUppercase ?? true,
			ignoreWordsWithNumbers: options.ignoreWordsWithNumbers ?? true,
			ignoreAddresses: options.ignoreAddresses ?? true
		}
		this.scope = options.scope ?? new TextSpellingScope()
		this.unsubscribe.push(
			checker.subscribe(() => this.invalidate()),
			this.scope.subscribe(() => this.invalidate())
		)

		const close = checker.open?.()

		if (close !== undefined) this.unsubscribe.push(close)
	}

	// The document the marks are positions of.
	get doc(): Node | undefined {
		return this.docValue
	}

	// Ranges to mark, in document order.
	marks(): readonly SpellingMark[] {
		return this.marksValue
	}

	// Hears every new marks().
	subscribe(listener: () => void): () => void {
		this.listeners.add(listener)

		return () => {
			this.listeners.delete(listener)
		}
	}

	dispose(): void {
		this.disposed = true
		this.cancel()

		for (const stop of this.unsubscribe) stop()

		this.unsubscribe.length = 0
		this.listeners.clear()
	}

	// The body as the editor holds it now, its list-style defaults and the caret (-1 with a range selected).
	update(doc: Node, defaults: TextDefaults, caret: number): void {
		if (this.disposed) return

		let changed = false

		if (defaults !== this.defaults) {
			this.defaults = defaults
			this.results = new WeakMap()
			this.schedule(this.docValue === undefined ? 0 : this.delay)
		}

		if (doc !== this.docValue) {
			const before = this.docValue
			const edit = before === undefined ? undefined : diff(before, doc)

			this.docValue = doc

			if (before === undefined) {
				this.schedule(0)
			} else if (edit !== undefined) {
				// Marks the edit touched go; those after it move by its size.
				const shift = edit.endAfter - edit.endBefore
				const kept: SpellingIssue[] = []
				let moved = false

				for (const issue of this.issues) {
					if (issue.to < edit.start) {
						kept.push(issue)
					} else if (issue.from > edit.endBefore) {
						kept.push(shift === 0 ? issue : { ...issue, from: issue.from + shift, to: issue.to + shift })
						moved ||= shift !== 0
					}
				}

				changed = moved || kept.length !== this.issues.length
				this.issues = kept
				this.lastEdit = { from: edit.start, to: edit.endAfter }
				this.requested = new Map()
				this.failed.clear()
				this.schedule(this.delay)
			}
		}

		this.caret = caret
		this.emit(changed)
	}

	// The issue at a position of `doc` (inside the word or at either end).
	spellingAt(pos: number): SpellingIssue | undefined {
		for (const issue of this.issues) {
			if (issue.from > pos) return undefined
			if (pos <= issue.to) return issue
		}

		return undefined
	}

	// Corrections for the misspelled word at `pos`, best first; none for a repeated word.
	async suggestions(pos: number, options: SpellingSuggestOptions = {}): Promise<readonly string[]> {
		const issue = this.spellingAt(pos)

		if (issue === undefined || issue.kind !== "spelling") return []

		const query = spellingQuery(issue.word)
		const fast = options.more === true ? [] : await this.checker.suggest(issue.dictionary, query, { more: false })

		return inWordStyle(issue.word, fast.length > 0 ? fast : await this.checker.suggest(issue.dictionary, query, { more: true }))
	}

	// The transaction that replaces the word at `pos` in `state` (its formatting kept); "" for a repeated word deletes
	// it with the spaces before it. Undefined when there is no issue there or `state` is not of the marked document.
	replaceWord(state: EditorState, pos: number, replacement: string): Transaction | undefined {
		if (state.doc !== this.docValue) return undefined

		const issue = this.spellingAt(pos)

		if (issue === undefined) return undefined

		if (replacement !== "") return state.tr.insertText(replacement, issue.from, issue.to).scrollIntoView()

		const $from = state.doc.resolve(issue.from)
		const before = $from.parent.textBetween(Math.max(0, $from.parentOffset - 32), $from.parentOffset, undefined, OBJECT)
		const spaces = before.length - before.trimEnd().length

		return state.tr.delete(issue.from - spaces, issue.to).scrollIntoView()
	}

	// Stops marking this word (a repeated word: its repetitions) in every body of the scope.
	ignoreAll(pos: number): boolean {
		const issue = this.spellingAt(pos)

		if (issue === undefined) return false

		this.issues = this.issues.filter(other => other.kind !== issue.kind || other.word.toLowerCase() !== issue.word.toLowerCase())
		this.emit(true)
		// Every body of the scope hears it and is checked again.
		this.scope.ignore(issue.kind, issue.kind === "repeated" ? withoutInvisible(issue.word).toLowerCase() : spellingQuery(issue.word))

		return true
	}

	// Adds the word at `pos` to the user's dictionary; the checker's notice checks the body again.
	async addToDictionary(pos: number): Promise<boolean> {
		const issue = this.spellingAt(pos)

		if (issue?.kind !== "spelling") return false

		await this.checker.addToDictionary(spellingQuery(issue.word))

		return true
	}

	// ---- internals ----------------------------------------------------------------------------------------------

	private invalidate(): void {
		this.results = new WeakMap()
		this.requested = new Map()
		this.failed.clear()
		this.schedule(0)
	}

	private schedule(ms: number): void {
		if (this.disposed) return

		this.cancel()
		this.timer = this.timers.set(() => {
			this.timer = undefined
			this.pass()
		}, ms)
	}

	private cancel(): void {
		if (this.timer !== undefined) this.timers.clear(this.timer)

		this.timer = undefined
	}

	private pass(): void {
		const doc = this.docValue
		const defaults = this.defaults

		if (this.disposed || doc === undefined || defaults === undefined) return

		const unknown = new Map<string, Set<string>>()
		const found: SpellingIssue[] = []

		doc.forEach((paragraph, offset) => {
			if (found.length >= MAX_TEXT_SPELLING_ISSUES) return

			let issues = this.results.get(paragraph)

			if (issues === undefined) {
				const scan = this.scan(paragraph, defaults, unknown)

				issues = scan.issues

				if (scan.complete) this.results.set(paragraph, issues)
			}

			for (const issue of issues) {
				if (found.length >= MAX_TEXT_SPELLING_ISSUES) break

				found.push({ ...issue, from: issue.from + offset + 1, to: issue.to + offset + 1 })
			}
		})

		this.ask(unknown)

		const same =
			found.length === this.issues.length &&
			found.every((issue, index) => {
				const old = this.issues[index]

				return (
					old !== undefined &&
					old.from === issue.from &&
					old.to === issue.to &&
					old.kind === issue.kind &&
					old.word === issue.word
				)
			})

		if (same) return

		this.issues = found
		this.emit(true)
	}

	// A paragraph's issues by the verdicts known now (offsets in its content); words without one go to `unknown`.
	private scan(paragraph: Node, defaults: TextDefaults, unknown: Map<string, Set<string>>): ParagraphScan {
		const pPr = paragraph.attrs["pPr"] as ParaProps | undefined
		const level = Math.max(0, Math.min(8, (pPr?.lvl ?? 0) | 0))
		const inherited: RunProps = { ...defaults.paragraph(level).defRPr, ...pPr?.defRPr }
		const endRPr = paragraph.attrs["endRPr"] as RunProps | null
		// Per text node: where it starts, and its language (undefined: not checked).
		const runStarts: number[] = []
		const runLanguages: (string | undefined)[] = []
		let text = ""

		paragraph.forEach(child => {
			if (child.isText) {
				const rPr = runPropsOf(child.marks, endRPr)
				const noProof = rPr.noProof ?? inherited.noProof ?? false

				runStarts.push(text.length)
				runLanguages.push(noProof ? undefined : (rPr.lang ?? inherited.lang ?? this.options.defaultLanguage ?? ""))
				text += child.text ?? ""
			} else if (child.type === nodes.br) {
				text += "\n"
			} else {
				text += OBJECT
			}
		})

		if (runStarts.length === 0) return { issues: NO_ISSUES, complete: true }

		const flagRepeated = this.options.flagRepeated ?? true
		const words = new ParagraphWords(text, this.rules, this.checker, unknown)
		const issues: RelativeIssue[] = []
		let run = 0
		let complete = true

		wordSegments(text, (start, end, flags) => {
			if ((flags & WORD_LETTER) === 0) {
				words.between(start, end)

				return
			}

			while (run + 1 < runStarts.length && (runStarts[run + 1] ?? 0) <= start) run++

			const language = (runStarts[run] ?? 0) <= start ? runLanguages[run] : undefined

			if (language === undefined) {
				words.skipped()

				return
			}

			const word = text.slice(start, end)
			const dictionary = language === "" ? undefined : this.dictionaries.for(language)

			if (flagRepeated) {
				const repeated = words.repeats(word, start, end)

				if (repeated !== undefined && !this.scope.ignores("repeated", repeated)) {
					issues.push({ from: start, to: end, kind: "repeated", word, language, dictionary: dictionary ?? "" })

					return
				}
			}

			if (!words.looksUp(word, start, end, flags)) return

			const query = spellingQuery(word)

			if (dictionary === undefined || this.scope.ignores("spelling", query)) return

			const correct = words.verdict(dictionary, query, end)

			if (correct === undefined) {
				complete = false
			} else if (!correct) {
				issues.push({ from: start, to: end, kind: "spelling", word, language, dictionary })
			}
		})

		return { issues, complete }
	}

	// Sends words without a verdict to the checker, each once until the next edit or notice; its answer checks the
	// body again (only paragraphs without a complete result are scanned).
	private ask(unknown: Map<string, Set<string>>): void {
		for (const [dictionary, words] of unknown) {
			if (this.failed.has(dictionary)) continue

			let asked = this.requested.get(dictionary)

			if (asked === undefined) {
				asked = new Set()
				this.requested.set(dictionary, asked)
			}

			const fresh: string[] = []

			for (const word of words) {
				if (!asked.has(word)) {
					asked.add(word)
					fresh.push(word)
				}
			}

			if (fresh.length === 0) continue

			const requested = this.requested

			this.checker.check(dictionary, fresh).then(
				() => {
					if (!this.disposed && this.timer === undefined) this.schedule(0)
				},
				() => {
					if (requested === this.requested) this.failed.add(dictionary)
				}
			)
		}
	}

	// The issue being typed is left out; listeners hear when the marks changed.
	private emit(issuesChanged: boolean): void {
		const caret = this.caret
		let suppressed: SpellingIssue | undefined
		const edit = this.lastEdit

		if (caret >= 0 && edit !== undefined) {
			for (const issue of this.issues) {
				if (issue.from > caret) break

				const typed =
					edit.from === edit.to ? issue.from <= edit.from && edit.from <= issue.to : edit.from < issue.to && issue.from < edit.to

				if (caret <= issue.to && typed) {
					suppressed = issue

					break
				}
			}

			// The caret left the edited word: later visits to it are not typing.
			if (suppressed === undefined && (caret < edit.from - 1 || caret > edit.to + 1)) this.lastEdit = undefined
		} else if (caret < 0) {
			this.lastEdit = undefined
		}

		if (!issuesChanged && suppressed === this.suppressed) return

		this.suppressed = suppressed
		this.marksValue = suppressed === undefined ? this.issues : this.issues.filter(issue => issue !== suppressed)

		for (const listener of [...this.listeners]) listener()
	}
}
