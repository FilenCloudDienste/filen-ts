import { Fragment, Slice, type Node } from "prosemirror-model"
import { closeHistory } from "prosemirror-history"
import { TextSelection } from "prosemirror-state"
import { docxSchema, editsLimited, type DocxEditorSession } from "../../../core/docx/edit/index"
import type { PagedEditor } from "../../../core/docx/paged/index"
import { paragraphProperties, plainSlice } from "./clipboard"

// Replacing a selection with plain text an app produced (the assistant's rewrite): one undo step, its text formatted
// as the text it replaces starts and its paragraphs as those it replaces, through the story's own dispatch
// (protection, tracked changes, read-only).

// A story that takes transactions: a PagedEditor (the story being edited) or a DocxEditorSession.
export type DocxTextTarget = Pick<PagedEditor, "state" | "dispatch" | "session"> | DocxEditorSession

export interface DocxTextRange {
	readonly from: number
	readonly to: number
}

const { nodes, marks } = docxSchema

// What a plain-text replacement keeps nothing of but its text: anything else in the range (a table's structure, a
// field, a picture, a comment's anchor, a tracked change) would be lost or half-replaced.
const PLAIN_INLINE: ReadonlySet<unknown> = new Set([nodes.text, nodes.tab, nodes.break, nodes.hyphen, nodes.symbol, nodes.proof_err])
const TRACKED: ReadonlySet<unknown> = new Set([marks.insertion, marks.deletion, marks.move_from, marks.move_to])

// Whether [from, to) holds only paragraphs of plain text (tabs, line breaks, symbols included) and no tracked change.
export function plainTextRange(doc: Node, { from, to }: DocxTextRange): boolean {
	if (from >= to || from < 0 || to > doc.content.size) return false

	let plain = true

	doc.nodesBetween(from, to, (node, pos) => {
		if (!plain) return false

		// An ancestor of the whole range (the paragraph, a table cell it sits in).
		if (pos < from && pos + node.nodeSize > to) return true

		if (node.type === nodes.paragraph) return true

		if (!PLAIN_INLINE.has(node.type) || node.marks.some(mark => TRACKED.has(mark.type))) plain = false

		return false
	})

	return plain
}

// The resolved position whose marks the replacement takes: the range's first character's.
function contextOf(doc: Node, from: number, to: number): ReturnType<Node["resolve"]> {
	const $from = doc.resolve(from)

	return from < to && $from.parentOffset < $from.parent.content.size ? doc.resolve(from + 1) : $from
}

// The lines of `slice` as the paragraphs that replace those of [from, to): each takes the properties of the
// paragraph the line in its place is of (a line break starts a line too, as plainText writes it), the last those of
// the one the range ends in (which text after the range stays in), and lines more than there are those of the last
// one. A page break before a paragraph is not repeated on its further lines: `repeats` where the last line, which ends
// as the paragraph itself, still has it (not where protection limits edits, as in a paste: clipboard.ts breakingOnce).
// While changes are tracked the first line goes after the deleted text, in the paragraph the range ends in, and has that
// one's properties.
function asReplaced(
	slice: Slice,
	doc: Node,
	from: number,
	to: number,
	limited: boolean
): { readonly slice: Slice; readonly repeats: boolean } {
	const paragraphs: Node[] = []
	// The paragraph of each line, by its place in `paragraphs`.
	const replaced: number[] = []

	doc.nodesBetween(from, to, node => {
		if (node.type === nodes.paragraph) paragraphs.push(node)

		if (node.type === nodes.paragraph || node.type === nodes.break) replaced.push(paragraphs.length - 1)

		return true
	})

	const lines: Node[] = []
	const end = slice.content.childCount - 1
	let previous = -1
	let repeats = false

	slice.content.forEach((line, _offset, index) => {
		const at = replaced[index > 0 && index === end ? replaced.length - 1 : Math.min(index, replaced.length - 1)] ?? -1
		const source = paragraphs[at]

		repeats = !limited && index === end && at === previous && source?.attrs["pageBreakBefore"] === true
		lines.push(source === undefined ? line : line.type.create(paragraphProperties(source, at === previous && !repeats), line.content))
		previous = at
	})

	return { slice: new Slice(Fragment.from(lines), slice.openStart, slice.openEnd), repeats }
}

// Replaces `range` (the selection by default) with `text`: one line stays in its paragraph, several split it as a
// paste of plain text does. The replacement ends selected. False when the range is not plain text or the story
// refused the edit (read-only, protected; its onRefused says why).
export function replaceSelectionText(target: DocxTextTarget, text: string, range: DocxTextRange = target.state.selection): boolean {
	const state = target.state
	const { from, to } = range

	if (!plainTextRange(state.doc, range)) return false

	const { context } = "session" in target ? target.session : target
	const lines = plainSlice(text, contextOf(state.doc, from, to))
	const { slice, repeats } = asReplaced(lines, state.doc, from, to, editsLimited(context))
	const tr = state.tr.replace(from, to, slice)

	// In a step of its own, which tracked changes record.
	if (repeats) {
		const $end = tr.doc.resolve(tr.mapping.map(to))
		const last = $end.parent.type === nodes.paragraph ? $end.before() : $end.pos - ($end.nodeBefore?.nodeSize ?? 0)

		tr.setNodeAttribute(last, "pageBreakBefore", null)
	}

	tr.setSelection(TextSelection.create(tr.doc, from, tr.mapping.map(to)))

	return target.dispatch(closeHistory(tr).scrollIntoView())
}
