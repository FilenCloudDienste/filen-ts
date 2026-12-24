import type { SpellingChecker, SpellingKind } from "../../spelling/checker"
import { ParagraphWords, type WordRules, inWordStyle, spellingQuery, withoutInvisible } from "../../spelling/words"
import { WORD_LETTER, wordSegments } from "../../text/wordBreak"
import { SHEET_MAX_COLS, SHEET_MAX_ROWS, type SheetCommandOf, type SheetQueryRequest, type SheetQueryResult } from "../protocol"
import type { SheetChangeSink, SheetHandled, SheetReadContext } from "../registry"
import { CELLS, heldTo, walk, walks, type FindDocument } from "./find"

// Spelling over a sheet's cells, as Excel's Review ▸ Spelling (F7) and Calc's Tools ▸ Spelling check them: the text
// constants (never formulas, numbers or what a format adds), from the active cell on, row by row once round the sheet
// (or only through the selection of more than one cell). The session lists the cells; the checking itself runs where
// the app's spellchecker is, word by word with the documents' rules.

declare module "../protocol" {
	interface SheetCommandMap {
		// Puts `replacement` in place of `word` at [from, to) of the cell's text as typed (empty deletes it) as one step,
		// the cell staying text with its format and runs; nothing when the cell no longer holds that word there.
		"spelling.change": {
			readonly sheet: SheetId
			readonly row: number
			readonly col: number
			readonly from: number
			readonly to: number
			readonly word: string
			readonly replacement: string
		}
	}
	interface SheetQueryMap {
		// The cells holding text with a letter, from `from` (itself first with "at") on, once round the sheet: at most
		// `limit`, and `more` when there are others after them. `cells` are pairs row, col; `texts` the cells' texts
		// as typed.
		"spelling.cells": {
			request: {
				readonly sheet: SheetId
				readonly within?: readonly SheetRange[]
				readonly from: { readonly row: number; readonly col: number }
				readonly start: "at" | "after"
				readonly limit: number
			}
			result: { readonly cells: Uint32Array; readonly texts: readonly string[]; readonly more: boolean; readonly version: number }
		}
	}
}

const LETTER = /\p{L}/u
// Text listed by one query past which it stops (the cells' own limit aside).
const MAX_BATCH_CHARS = 1 << 18

// The spelling.cells query.
export async function spellingCells(
	document: FindDocument,
	request: SheetQueryRequest<"spelling.cells">,
	context: SheetReadContext<unknown>
): Promise<SheetQueryResult<"spelling.cells">> {
	const version = context.version
	const limit = Math.max(0, Math.floor(request.limit))
	const cells: number[] = []
	const texts: string[] = []
	let chars = 0
	let more = false

	if (limit === 0 || request.from.row >= SHEET_MAX_ROWS || request.from.col >= SHEET_MAX_COLS)
		return { cells: new Uint32Array(0), texts, more, version }

	const scope = { sheet: request.sheet }

	await walk(
		document,
		walks(document, scope, { sheet: request.sheet, ...request.from }, request.start),
		context,
		cell => {
			const text = cell.cells.text(cell.row, cell.col)

			return text !== null && LETTER.test(text)
		},
		cell => {
			if (texts.length === limit || chars >= MAX_BATCH_CHARS) {
				more = true

				return true
			}

			const text = cell.cells.text(cell.row, cell.col) ?? ""

			cells.push(cell.row, cell.col)
			texts.push(text)
			chars += text.length

			return false
		},
		{ ...CELLS, within: heldTo(scope, request.within) }
	)

	return { cells: Uint32Array.from(cells), texts, more, version }
}

// The spelling.change command.
export async function changeSpelling(
	document: FindDocument,
	command: SheetCommandOf<"spelling.change">,
	context: SheetReadContext<unknown> & { readonly changes: SheetChangeSink }
): Promise<SheetHandled> {
	const { row, col, from, to } = command

	if (row >= SHEET_MAX_ROWS || col >= SHEET_MAX_COLS || from < 0 || to < from) return null

	const cells = await document.sheet(command.sheet, context)
	const text = cells?.text(row, col) ?? null

	if (text === null || to > text.length || text.slice(from, to) !== command.word) return null

	if (command.replacement === command.word) return null

	// The string edited in place, as Excel's spelling Change does: never typed again ("True" stays text, not TRUE).
	return document.splice(command.sheet, { row, col, from, to, replacement: command.replacement }, context.changes)
}

// --- Checking ---

export interface CellSpellingRules extends WordRules {
	readonly flagRepeated: boolean
}

// Words a check leaves alone: Ignore All's, by spelling query (misspelled) or as ParagraphWords.repeats gives
// them (repeated).
export class SheetSpellingIgnores {
	readonly words = new Set<string>()
	readonly repeats = new Set<string>()

	ignores(kind: SpellingKind, key: string): boolean {
		return (kind === "repeated" ? this.repeats : this.words).has(key)
	}

	ignore(kind: SpellingKind, key: string): void {
		const set = kind === "repeated" ? this.repeats : this.words

		set.add(key)
	}
}

export interface CellSpellingIssue {
	readonly from: number
	readonly to: number
	readonly kind: SpellingKind
	// As the cell holds it: spelling.change compares it with the cell's text.
	readonly word: string
}

// The misspelled and repeated words of one cell's text, in order, by the verdicts known now; words without one are
// added to `unknown` (dictionary -> words) and leave the scan incomplete.
export function cellSpellingIssues(
	text: string,
	dictionary: string,
	rules: CellSpellingRules,
	checker: SpellingChecker,
	ignored: SheetSpellingIgnores,
	unknown: Map<string, Set<string>>
): { readonly issues: readonly CellSpellingIssue[]; readonly complete: boolean } {
	const issues: CellSpellingIssue[] = []
	const words = new ParagraphWords(text, rules, checker, unknown)
	let complete = true

	wordSegments(text, (start, end, flags) => {
		if ((flags & WORD_LETTER) === 0) {
			words.between(start, end)

			return
		}

		const word = text.slice(start, end)

		if (rules.flagRepeated) {
			const repeated = words.repeats(word, start, end)

			if (repeated !== undefined && !ignored.ignores("repeated", repeated)) {
				issues.push({ from: start, to: end, kind: "repeated", word })

				return
			}
		}

		if (!words.looksUp(word, start, end, flags)) return

		const query = spellingQuery(word)

		if (ignored.ignores("spelling", query)) return

		const correct = words.verdict(dictionary, query, end)

		if (correct === undefined) complete = false
		else if (!correct) issues.push({ from: start, to: end, kind: "spelling", word })
	})

	return { issues, complete }
}

// Where a repeated word's deletion starts: the spaces before it go with it.
export function repeatedDeletionStart(text: string, from: number): number {
	let start = from

	while (start > 0) {
		const code = text.charCodeAt(start - 1)

		if (code !== 0x20 && code !== 0xa0 && code !== 0x2060) break

		start--
	}

	return start
}

export interface SpellingCellBatch {
	// Pairs row, col.
	readonly cells: Uint32Array
	readonly texts: readonly string[]
	readonly more: boolean
}

export interface SheetSpellingChange {
	readonly row: number
	readonly col: number
	readonly from: number
	readonly to: number
	readonly word: string
	readonly replacement: string
}

// What a check reads and writes: the session's spelling.cells query and spelling.change command, for one sheet.
export interface SheetSpellingSource {
	cells(from: { readonly row: number; readonly col: number }, start: "at" | "after"): Promise<SpellingCellBatch>
	// Writes the change (spelling.change), and resolves to the cell's text after it: null when it holds no text.
	change(change: SheetSpellingChange): Promise<string | null>
}

export interface SheetSpellingIssue extends CellSpellingIssue {
	readonly row: number
	readonly col: number
	// The cell's text as typed.
	readonly text: string
}

export interface SheetSpellingOptions extends CellSpellingRules {
	readonly dictionary: string
	readonly ignored: SheetSpellingIgnores
	// The active cell: the check starts there and ends once round.
	readonly origin: { readonly row: number; readonly col: number }
}

// Cells a check asks of the session at a time (the spelling.cells limit).
export const SHEET_SPELLING_BATCH = 256
const CELL_COUNT = SHEET_MAX_ROWS * SHEET_MAX_COLS

// One spelling check over a sheet, headless: next() finds the first issue from where the check stands, and the
// dialog's buttons move it on (Ignore once or all, Change or Change All, Add to dictionary). Each batch of cells has its
// unknown words checked at once. The check ends when the walk comes round to the cell it started at.
export class SheetSpellingCheck {
	private readonly checker: SpellingChecker
	private readonly source: SheetSpellingSource
	private readonly options: SheetSpellingOptions
	private readonly origin: number
	// Change All's replacements, by the word's spelling query.
	private readonly changes = new Map<string, string>()
	private batch: { cells: Uint32Array; texts: string[]; more: boolean } | null = null
	private index = 0
	// Where the scan of the current cell goes on from.
	private offset = 0
	// How far round from the origin the last cell taken was (-1: none yet).
	private rank = -1
	private finished = false
	private stopped = false
	private current: SheetSpellingIssue | null = null

	constructor(checker: SpellingChecker, source: SheetSpellingSource, options: SheetSpellingOptions) {
		this.checker = checker
		this.source = source
		this.options = options
		this.origin = options.origin.row * SHEET_MAX_COLS + options.origin.col
	}

	get issue(): SheetSpellingIssue | null {
		return this.current
	}

	// Ends the check (its dialog closed): a next() under way resolves to null without writing anything more.
	stop(): void {
		this.stopped = true
		this.current = null
	}

	// The issue the check stands on, found from where it stood; null when the check is done.
	async next(): Promise<SheetSpellingIssue | null> {
		this.current = null

		for (;;) {
			if (this.stopped) return null

			const batch = await this.cellBatch()

			if (batch === null || this.stopped) return null

			const row = batch.cells[this.index * 2] ?? 0
			const col = batch.cells[this.index * 2 + 1] ?? 0
			const text = batch.texts[this.index] ?? ""
			const issue = (await this.scan(text)).find(found => found.from >= this.offset)

			if (this.stopped) return null

			if (issue === undefined) {
				this.index++
				this.offset = 0

				continue
			}

			const replacement = issue.kind === "spelling" ? this.changes.get(spellingQuery(issue.word)) : undefined

			if (replacement !== undefined) {
				await this.write({ ...issue, row, col, text }, issue.from, replacement)

				continue
			}

			this.current = { ...issue, row, col, text }

			return this.current
		}
	}

	// Ignore once: on past the issue.
	ignore(): Promise<SheetSpellingIssue | null> {
		if (this.current !== null) this.offset = this.current.to

		return this.next()
	}

	// Ignore All: the word (or the repetition) is left alone for the rest of this check and later ones sharing the ignores.
	ignoreAll(): Promise<SheetSpellingIssue | null> {
		const issue = this.current

		if (issue !== null) {
			this.options.ignored.ignore(
				issue.kind,
				issue.kind === "repeated" ? withoutInvisible(issue.word).toLowerCase() : spellingQuery(issue.word)
			)
			this.offset = issue.to
		}

		return this.next()
	}

	// Add to dictionary: the user's dictionary takes the word; it is not flagged again.
	async add(): Promise<SheetSpellingIssue | null> {
		const issue = this.current

		if (issue !== null && issue.kind === "spelling") {
			const query = spellingQuery(issue.word)

			this.options.ignored.ignore("spelling", query)
			await this.checker.addToDictionary(query)
			this.offset = issue.to
		}

		return this.next()
	}

	// Change (and with `all`, Change All: every later occurrence too): the issue's word typed over with `replacement`.
	// A repeated word's change deletes it with the spaces before it.
	async change(replacement: string, all = false): Promise<SheetSpellingIssue | null> {
		const issue = this.current

		if (issue !== null) {
			if (issue.kind === "repeated") {
				await this.write(issue, repeatedDeletionStart(issue.text, issue.from), "")
			} else {
				if (all) this.changes.set(spellingQuery(issue.word), replacement)

				await this.write(issue, issue.from, replacement)
			}
		}

		return this.next()
	}

	suggest(issue: SheetSpellingIssue, more = false): Promise<readonly string[]> {
		return this.checker
			.suggest(this.options.dictionary, spellingQuery(issue.word), { more })
			.then(suggestions => inWordStyle(issue.word, suggestions))
	}

	private async write(issue: SheetSpellingIssue, from: number, replacement: string): Promise<void> {
		const word = issue.text.slice(from, issue.to)
		const expected = issue.text.slice(0, from) + replacement + issue.text.slice(issue.to)
		const text = await this.source.change({ row: issue.row, col: issue.col, from, to: issue.to, word, replacement })
		const batch = this.batch

		if (batch !== null) batch.texts[this.index] = text ?? ""

		// Written: on past the replacement; otherwise (refused, or changed meanwhile) past the word, or from the start of
		// what the cell now holds.
		this.offset = text === expected ? from + replacement.length : text === issue.text ? issue.to : 0
	}

	// The cell's issues, its words without a verdict checked first.
	private async scan(text: string): Promise<readonly CellSpellingIssue[]> {
		const unknown = new Map<string, Set<string>>()
		const first = cellSpellingIssues(text, this.options.dictionary, this.options, this.checker, this.options.ignored, unknown)

		if (first.complete) return first.issues

		await this.check(unknown)

		// Words the checker gave no verdict for pass.
		return cellSpellingIssues(text, this.options.dictionary, this.options, this.checker, this.options.ignored, new Map()).issues
	}

	// A dictionary that fails to load fails the check (next() rejects): its words are never passed unchecked.
	private async check(unknown: Map<string, Set<string>>): Promise<void> {
		await Promise.all([...unknown].map(([dictionary, words]) => this.checker.check(dictionary, words)))
	}

	// The batch the current cell is in, the next one asked when the last ran out; null when the check is done.
	private async cellBatch(): Promise<{ cells: Uint32Array; texts: string[]; more: boolean } | null> {
		for (;;) {
			const held = this.batch

			if (held !== null && this.index < held.texts.length) {
				const rank = this.rankOf(held.cells[this.index * 2] ?? 0, held.cells[this.index * 2 + 1] ?? 0)

				if (this.offset === 0) this.rank = rank

				return held
			}

			if (this.finished || (held !== null && !held.more)) {
				this.finished = true
				this.batch = null

				return null
			}

			const last = held === null ? null : held.texts.length - 1
			const from =
				held === null || last === null
					? this.options.origin
					: { row: held.cells[last * 2] ?? 0, col: held.cells[last * 2 + 1] ?? 0 }
			const fetched = await this.source.cells(from, held === null ? "at" : "after")

			// Its words are not checked: the spellchecker may have let its dictionary go with the dialog.
			if (this.stopped) return null

			// Past the origin the walk came round: the cells from there were checked.
			let count = 0
			let rank = this.rank

			while (count < fetched.texts.length) {
				const next = this.rankOf(fetched.cells[count * 2] ?? 0, fetched.cells[count * 2 + 1] ?? 0)

				if (next <= rank) break

				rank = next
				count++
			}

			const whole = count === fetched.texts.length
			const batch = {
				cells: fetched.cells.slice(0, count * 2),
				texts: fetched.texts.slice(0, count),
				more: whole && fetched.more
			}

			this.batch = batch
			this.index = 0
			this.offset = 0

			// Every unknown word of the batch checked at once.
			const unknown = new Map<string, Set<string>>()

			for (const text of batch.texts)
				cellSpellingIssues(text, this.options.dictionary, this.options, this.checker, this.options.ignored, unknown)

			if (unknown.size > 0) await this.check(unknown)
		}
	}

	private rankOf(row: number, col: number): number {
		return (row * SHEET_MAX_COLS + col - this.origin + CELL_COUNT) % CELL_COUNT
	}
}
