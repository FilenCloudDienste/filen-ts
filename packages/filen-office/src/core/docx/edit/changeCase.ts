import { closeHistory } from "prosemirror-history"
import type { Node } from "prosemirror-model"
import { TextSelection, type Transaction } from "prosemirror-state"
import { isDeleted } from "../review/track"
import { replaceInFewSteps } from "./find"
import { wordAround } from "./formats"
import type { StoryCommandContext } from "./registry"
import { docxSchema } from "./schema"
import type { DocxCaseMode } from "./commands/formatting"

// Word's Change Case (Shift+F3): the text of the selection, or of the word the caret is inside of, changed
// in place. All lower case becomes title case (each word capitalised), all upper case lower case, anything
// else upper case; a step that would change nothing gives way to the next. The Aa menu's choices change it to
// one case: those three, sentence case (each sentence's first letter capitalised, the rest lower case) and
// toggle case (every letter's case swapped). Each run keeps its formatting and is mapped with its own language
// (w:lang), so length-changing mappings ("ß" to "SS") and surrogate pairs hold. Deleted revisions and what is
// not run text (fields, objects) are left as they are.

export type CaseMode = DocxCaseMode

const nodes = docxSchema.nodes
const marks = docxSchema.marks
const NEXT: Readonly<Record<"title" | "upper" | "lower", "title" | "upper" | "lower">> = { lower: "title", title: "upper", upper: "lower" }
const UPPER = /\p{Lu}/u
const LOWER = /\p{Ll}/u
const LETTER = /[\p{L}\p{N}]/u
// Validated language tags (an invalid one throws from toLocale*Case): undefined maps without a locale.
const LOCALES = new Map<string, string | undefined>()

interface TextPiece {
	readonly from: number
	readonly to: number
	readonly node: Node
	readonly text: string
	// Where the piece starts in the joined text.
	readonly offset: number
}

function localeOf(node: Node): string | undefined {
	const tag = marks.lang.isInSet(node.marks)?.attrs["latin"] as string | null | undefined

	if (tag === null || tag === undefined || tag === "") return undefined

	if (!LOCALES.has(tag)) {
		let locale: string | undefined

		try {
			locale = Intl.getCanonicalLocales(tag)[0]
		} catch {
			locale = undefined
		}

		LOCALES.set(tag, locale)
	}

	return LOCALES.get(tag)
}

// The case Change Case gives `text` first: undefined when it has no cased letters.
export function firstCaseMode(text: string): "title" | "upper" | "lower" | undefined {
	const upper = UPPER.test(text)
	const lower = LOWER.test(text)

	if (!upper && !lower) return undefined

	return lower && !upper ? "title" : upper && !lower ? "lower" : "upper"
}

// Where words start in `text` (1 at a word's first character).
function wordStarts(text: string): Uint8Array {
	const starts = new Uint8Array(text.length)
	const Segmenter = (Intl as { Segmenter?: typeof Intl.Segmenter }).Segmenter

	if (Segmenter !== undefined) {
		for (const segment of new Segmenter(undefined, { granularity: "word" }).segment(text)) {
			if (segment.isWordLike === true) starts[segment.index] = 1
		}

		return starts
	}

	for (let k = 0; k < text.length; k++) {
		if (LETTER.test(text.charAt(k)) && (k === 0 || !/[\p{L}\p{N}\p{M}\p{Cf}'’]/u.test(text.charAt(k - 1)))) starts[k] = 1
	}

	return starts
}

// What stands in the joined text for an object shown inside a paragraph (a field, a picture, a note reference):
// a format character, so it breaks no word, and no sentence starts or ends at it.
const OBJECT = "\u2060"
const SENTENCE_END = /[.!?\u2026\u3002\uff01\uff1f]/u
const CLOSING = /[\p{Pe}\p{Pf}"']/u

// Where sentences start in `text` (1 at a sentence's first letter): the first letter of the text, of a paragraph
// and the first after a ".", "!" or "?" and white space (closing quotes and brackets between).
function sentenceStarts(text: string): Uint8Array {
	const starts = new Uint8Array(text.length)
	// 2: at a sentence's start, 1: after its end mark, 0: inside it.
	let state = 2

	for (let k = 0; k < text.length; k++) {
		const char = String.fromCodePoint(text.codePointAt(k) ?? 0)

		if (char.length === 2) k++

		if (char === OBJECT) continue

		if (state === 2 && LETTER.test(char)) {
			starts[k - char.length + 1] = 1
			state = 0
		} else if (char === "\n") state = 2
		else if (SENTENCE_END.test(char)) state = state === 2 ? 2 : 1
		else if (state === 1 && /\s/u.test(char)) state = 2
		else if (state === 1 && !CLOSING.test(char)) state = 0
	}

	return starts
}

// Every letter's case swapped, a code point at a time.
function toggled(text: string, locale: string | undefined): string {
	let out = ""

	for (const char of text) {
		const upper = char.toLocaleUpperCase(locale)

		out += upper === char ? char.toLocaleLowerCase(locale) : upper
	}

	return out
}

function mapped(piece: TextPiece, mode: CaseMode, starts: Uint8Array | undefined): string {
	const locale = localeOf(piece.node)
	const text = piece.text

	if (mode === "upper") return text.toLocaleUpperCase(locale)
	if (mode === "toggle") return toggled(text, locale)
	if (mode === "lower" || starts === undefined) return text.toLocaleLowerCase(locale)

	let out = ""
	let k = 0

	while (k < text.length) {
		if (starts[piece.offset + k] === 1) {
			const pair = (text.charCodeAt(k) & 0xfc00) === 0xd800 && (text.charCodeAt(k + 1) & 0xfc00) === 0xdc00

			out += text.slice(k, k + (pair ? 2 : 1)).toLocaleUpperCase(locale)
			k += pair ? 2 : 1

			continue
		}

		let end = k + 1

		while (end < text.length && starts[piece.offset + end] !== 1) end++

		out += text.slice(k, end).toLocaleLowerCase(locale)
		k = end
	}

	return out
}

// What an inline node other than run text stands for in the joined text: white space for a tab or a break, the
// hyphen a nonbreaking hyphen shows, OBJECT for what shows something else, and nothing for what is zero width
// (range and comment markers, proofing marks, soft hyphens) or deleted.
function gapOf(node: Node): string {
	if (isDeleted(node)) return ""

	switch (node.type) {
		case nodes.tab:
			return "\t"
		case nodes.break:
			return "\u2028"
		case nodes.hyphen:
			return node.attrs["soft"] === true ? "" : "-"
		case nodes.marker:
		case nodes.comment_ref:
		case nodes.proof_err:
		case nodes.rendered_break:
		case nodes.field_char:
			return ""
		default:
			return OBJECT
	}
}

// The run text of `ranges`, in document order: paragraphs (and ranges) apart by "\n", what lies between
// two pieces of one paragraph by what it stands for (gapOf).
function textPieces(doc: Node, ranges: readonly { readonly from: number; readonly to: number }[]): { pieces: TextPiece[]; text: string } {
	const pieces: TextPiece[] = []
	let text = ""

	for (const { from, to } of ranges) {
		// The textblock the last piece is in (its position), and what stands between it and the next piece.
		let block = -1
		let pieceBlock = -2
		let gap = ""

		doc.nodesBetween(from, to, (node, pos, parent) => {
			if (!node.isInline) {
				if (node.isTextblock) block = pos

				return node.type !== nodes.locked_block
			}

			if (node.isText && parent !== null && parent.type === nodes.paragraph && !isDeleted(node)) {
				const start = Math.max(from, pos)
				const end = Math.min(to, pos + node.nodeSize)

				if (end > start) {
					if (pieces.length > 0) text += pieceBlock === block ? gap : "\n"

					const slice = (node.text ?? "").slice(start - pos, end - pos)

					pieces.push({ from: start, to: end, node, text: slice, offset: text.length })
					text += slice
					pieceBlock = block
					gap = ""
				}
			} else if (pieceBlock === block && !node.isText) gap += gapOf(node)

			return false
		})
	}

	return { pieces, text }
}

// The replace of only what differs between `before` and `after` (never splitting a surrogate pair), so the
// rest of the run, and a tracked change's record of it, stays.
function diffOf(piece: TextPiece, after: string): { readonly from: number; readonly to: number; readonly text: Node | undefined } {
	const before = piece.text
	let head = 0

	while (head < before.length && head < after.length && before.charCodeAt(head) === after.charCodeAt(head)) head++

	if (head > 0 && (before.charCodeAt(head - 1) & 0xfc00) === 0xd800) head--

	let tail = 0

	while (
		tail < before.length - head &&
		tail < after.length - head &&
		before.charCodeAt(before.length - 1 - tail) === after.charCodeAt(after.length - 1 - tail)
	)
		tail++

	if (tail > 0 && (before.charCodeAt(before.length - tail) & 0xfc00) === 0xdc00) tail--

	const middle = after.slice(head, after.length - tail)

	return { from: piece.from + head, to: piece.to - tail, text: middle === "" ? undefined : docxSchema.text(middle, piece.node.marks) }
}

export function changeCase(context: StoryCommandContext, to?: CaseMode): Transaction | null {
	const state = context.state
	const selection = state.selection
	const word = selection.empty ? wordAround(state) : undefined

	if (selection.empty && word === undefined) return null

	const ranges = word === undefined ? selection.ranges.map(range => ({ from: range.$from.pos, to: range.$to.pos })) : [word]
	const { pieces, text } = textPieces(state.doc, ranges)
	let results: string[] = []

	if (to !== undefined) {
		const starts = to === "title" ? wordStarts(text) : to === "sentence" ? sentenceStarts(text) : undefined

		results = pieces.map(piece => mapped(piece, to, starts))
	} else {
		let mode = firstCaseMode(text)

		if (mode === undefined) return null

		let starts: Uint8Array | undefined

		for (let tries = 0; tries < 3; tries++, mode = NEXT[mode]) {
			if (mode === "title") starts ??= wordStarts(text)

			const current = mode

			results = pieces.map(piece => mapped(piece, current, starts))

			if (results.some((result, k) => result !== pieces[k]?.text)) break
		}
	}

	const caret = selection.empty ? selection.from : undefined
	const changes: { readonly from: number; readonly to: number; readonly text: Node | undefined }[] = []
	let shift = 0

	for (let k = 0; k < pieces.length; k++) {
		const piece = pieces[k] as TextPiece
		const result = results[k] ?? piece.text

		if (result === piece.text) continue

		changes.push(diffOf(piece, result))

		if (caret !== undefined) {
			if (piece.to <= caret) shift += result.length - piece.text.length
			else if (piece.from < caret) shift += Math.min(caret - piece.from, result.length) - (caret - piece.from)
		}
	}

	// In document order (a selection's ranges need not be), rebuilt in few steps: a step per run would copy the
	// block list each time and keep every intermediate document.
	changes.sort((a, b) => a.from - b.from)

	const tr = replaceInFewSteps(state, changes, k => changes[k]?.text)

	if (tr === null || tr === "tooLarge") return null

	// The caret stays where it was in the word (a replaced span would carry it to its end).
	if (caret !== undefined) tr.setSelection(TextSelection.create(tr.doc, caret + shift))

	// Its own undo step (one rebuild touching the last one's ranges would join it).
	return closeHistory(tr).scrollIntoView()
}
