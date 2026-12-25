import type { Node } from "prosemirror-model"
import { docxSchema } from "../edit/schema"
import { parseFieldCode } from "./code"
import { rangeText } from "./evaluate"

// Captions as Word's Insert Caption writes them: a paragraph holding the label, a SEQ field numbering the label's
// captions (its identifier the label with "_" for each space) and the caption's text. The captions of a document
// are the paragraphs holding a SEQ field, found by one walk per document state (a dialog reads them, never a
// keystroke).

const nodes = docxSchema.nodes
const marks = docxSchema.marks

// Word's built-in caption labels.
export const CAPTION_LABELS: readonly string[] = ["Figure", "Table", "Equation"]

// A label's SEQ identifier (a field argument is one word).
export function seqIdentifier(label: string): string {
	return label.trim().replace(/\s+/g, "_")
}

// A SEQ identifier as a label.
function labelOf(identifier: string): string {
	return identifier.replace(/_/g, " ")
}

export interface DocxCaption {
	// The caption paragraph's position.
	readonly pos: number
	// Its label, as its SEQ identifier names it.
	readonly label: string
	// Its text as shown (the label, the number and the text after them).
	readonly text: string
	// Where its SEQ field ends: the label and number are before it, the caption's own text after.
	readonly numberEnd: number
}

const CAPTIONS = new WeakMap<Node, readonly DocxCaption[]>()

function deleted(node: Node): boolean {
	return marks.deletion.isInSet(node.marks) !== undefined || marks.move_from.isInSet(node.marks) !== undefined
}

// The paragraphs of `doc` holding a SEQ field that counts (outside locked blocks), by the first one's identifier, in order.
export function captionsOf(doc: Node): readonly DocxCaption[] {
	let captions = CAPTIONS.get(doc)

	if (captions !== undefined) return captions

	const out: DocxCaption[] = []

	doc.descendants((node, pos) => {
		if (node.type !== nodes.paragraph) return node.type !== nodes.locked_block && !node.isInline

		let identifier: string | undefined
		let end = -1

		node.forEach((child, offset) => {
			if (identifier !== undefined || child.type !== nodes.field || deleted(child)) return

			const code = parseFieldCode(child.attrs["instruction"] as string)

			// One naming a bookmark shows another caption's number.
			if (code.type !== "SEQ" || code.args[0] === undefined || code.args.length > 1) return

			identifier = code.args[0]
			end = pos + 1 + offset + child.nodeSize
		})

		if (identifier !== undefined) {
			const text = rangeText(doc, pos + 1, pos + node.nodeSize - 1)
				.replace(/[\t\n]/g, " ")
				.trim()

			out.push(Object.freeze({ pos, label: labelOf(identifier), text, numberEnd: end }))
		}

		return false
	})

	captions = Object.freeze(out)
	CAPTIONS.set(doc, captions)

	return captions
}

// The labels a caption may take: Word's built-in ones, then those of the document's captions (case-insensitive).
export function captionLabels(doc: Node): readonly string[] {
	const out = [...CAPTION_LABELS]
	const seen = new Set(out.map(label => label.toLowerCase()))

	for (const caption of captionsOf(doc)) {
		const key = caption.label.toLowerCase()

		if (!seen.has(key)) {
			seen.add(key)
			out.push(caption.label)
		}
	}

	return out
}
