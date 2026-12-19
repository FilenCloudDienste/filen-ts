import type { MarkType, Node } from "prosemirror-model"
import { docxSchema, type DocxEditorSession } from "../edit/index"
import { Item, RevisionView, TRANSPARENT, type StoryPart } from "../model/index"
import { hiddenTypes, inlineText } from "./queries"
import type { DocxEditContext } from "../edit/context"
import { runLanguage, runStyleFacts } from "../spelling/scan"

// Word's Read Aloud: the text of a session's document as `view` shows it, a paragraph at a time, to hand to a
// speech engine. Hidden text (w:vanish, the revisions the view hides) is not read; a field reads as its result.

const nodes = docxSchema.nodes

export interface DocxSpokenParagraph {
	// What to read: never empty (paragraphs of spaces only are skipped).
	readonly text: string
	// The paragraph's language tag (its first word's w:lang slot), undefined when its runs and styles name none.
	readonly language: string | undefined
	// The document range read: a paragraph's, cut to the range asked for; a locked block is read whole, so each of
	// its paragraphs reports the block's range cut to the range asked for.
	readonly from: number
	readonly to: number
}

function firstLetter(text: string): number | undefined {
	for (const char of text) {
		if (char.trim() !== "") return char.codePointAt(0)
	}

	return undefined
}

function spoken(text: string, language: string | undefined, from: number, to: number): DocxSpokenParagraph | undefined {
	const trimmed = text.replace(/\s+/g, " ").trim()

	return trimmed === "" ? undefined : { text: trimmed, language, from, to }
}

function paragraphSpeech(
	session: DocxEditorSession,
	node: Node,
	pos: number,
	from: number,
	to: number,
	hidden: readonly MarkType[]
): DocxSpokenParagraph | undefined {
	const format = session.formats.paragraph(node)
	let text = ""
	let language: string | undefined = undefined
	let languageSet = false

	node.forEach((child, offset) => {
		const start = pos + 1 + offset
		const stop = start + child.nodeSize

		if (stop <= from || start >= to || hidden.some(type => type.isInSet(child.marks) !== undefined)) return

		const facts = runStyleFacts(session.context, session.formats, format, child.marks)

		if (facts.hidden) return

		if (!child.isText) {
			// A line break or tab reads as a space between words; a field as its result.
			text += child.type === nodes.break ? " " : inlineText(child)

			return
		}

		const piece = (child.text ?? "").slice(Math.max(from, start) - start, Math.min(to, stop) - start)

		if (!languageSet) {
			const cp = firstLetter(piece)

			if (cp !== undefined) {
				language = runLanguage(facts, cp)
				languageSet = true
			}
		}

		text += piece
	})

	return spoken(text, language, Math.max(from, pos), Math.min(to, pos + node.nodeSize))
}

// Source paragraph `at` as the file has it, w:vanish and w:specVanish runs left out; its language is that of its
// first shown letter's run.
function sourceParagraph(
	context: DocxEditContext,
	part: StoryPart,
	at: number,
	view: RevisionView,
	from: number,
	to: number
): DocxSpokenParagraph | undefined {
	const end = part.end(at)
	const offsets = new Int32Array(end - at + 1)
	const full = part.paragraphText(at, view, offsets)
	const format = context.resolver.paragraph(context.store.paragraphLook(part.document, part.paragraphs.pPr[part.aux[at] ?? -1] ?? -1))
	let text = ""
	let language: string | undefined = undefined
	let languageSet = false
	// Text before the first run and between runs (field display text, symbols outside runs) is shown.
	let shownFrom = 0

	for (let i = at + 1; i < end;) {
		const kind = part.kinds[i] ?? 0

		if (view !== RevisionView.Markup && part.hidden(i, view)) {
			i = part.end(i)

			continue
		}

		if (kind !== Item.Run) {
			i = TRANSPARENT[kind] === 1 ? i + 1 : part.end(i)

			continue
		}

		const runEnd = part.end(i)
		const start = offsets[i - at] ?? 0
		const stop = offsets[runEnd - at] ?? start
		const run = context.resolver.run(format, context.store.runLook(part.document, part.runs.rPr[part.aux[i] ?? -1] ?? -1))

		text += full.slice(shownFrom, start)
		shownFrom = stop

		if (!(run.vanish || run.specVanish) && stop > start) {
			const piece = full.slice(start, stop)

			if (!languageSet) {
				const cp = firstLetter(piece)

				if (cp !== undefined) {
					language = runLanguage({ complex: run.rtl || run.cs, ...run.lang }, cp)
					languageSet = true
				}
			}

			text += piece
		}

		i = runEnd
	}

	return spoken(text + full.slice(shownFrom), language, from, to)
}

// The paragraphs inside source item `item` (a block kept as its source bytes) as the file has them; wrappers,
// rows and cells a tracked change hides in `view` are left out whole, as layout leaves them out.
function* itemSpeech(
	context: DocxEditContext,
	part: StoryPart,
	item: number,
	view: RevisionView,
	from: number,
	to: number
): Generator<DocxSpokenParagraph> {
	const shown = (at: number): boolean => view === RevisionView.Markup || !part.hidden(at, view)

	if (!shown(item)) return

	if (part.kinds[item] === Item.Paragraph) {
		const paragraph = sourceParagraph(context, part, item, view, from, to)

		if (paragraph !== undefined) yield paragraph

		return
	}

	const end = part.end(item)

	for (let at = item + 1; at < end; at++) {
		if (part.kinds[at] !== Item.Paragraph) {
			if (!shown(at)) at = part.end(at) - 1

			continue
		}

		const paragraph = sourceParagraph(context, part, at, view, from, to)

		if (paragraph !== undefined) yield paragraph

		at = part.end(at) - 1
	}
}

function* blockSpeech(
	session: DocxEditorSession,
	node: Node,
	pos: number,
	from: number,
	to: number,
	view: RevisionView,
	hidden: readonly MarkType[]
): Generator<DocxSpokenParagraph> {
	if (pos + node.nodeSize <= from || pos >= to) return

	if (node.type === nodes.paragraph) {
		const paragraph = paragraphSpeech(session, node, pos, from, to, hidden)

		if (paragraph !== undefined) yield paragraph

		return
	}

	if (node.type === nodes.locked_block) {
		const src = node.attrs["src"] as number

		if (src >= 0) {
			yield* itemSpeech(session.context, session.story.part, src, view, Math.max(from, pos), Math.min(to, pos + node.nodeSize))
		}

		return
	}

	let offset = pos + 1

	for (let k = 0; k < node.childCount; k++) {
		const child = node.child(k)

		yield* blockSpeech(session, child, offset, from, to, view, hidden)
		offset += child.nodeSize
	}
}

// The paragraphs between positions `from` and `to` of the session's document as it is now, read one at a time
// (a long document is never turned into one string): later edits do not change what an iteration reads.
export function* docxSpokenParagraphs(
	session: DocxEditorSession,
	from: number,
	to: number,
	view: RevisionView = RevisionView.Final
): Generator<DocxSpokenParagraph> {
	const doc = session.state.doc
	const hidden = hiddenTypes(view)
	let offset = 0

	for (let k = 0; k < doc.childCount; k++) {
		const child = doc.child(k)

		if (offset >= to) return

		yield* blockSpeech(session, child, offset, from, to, view, hidden)
		offset += child.nodeSize
	}
}
