import { Fragment, Slice, type Node } from "prosemirror-model"
import type { Transaction } from "prosemirror-state"
import { ReplaceStep } from "prosemirror-transform"
import { docxSchema } from "./schema"

// Splits the paragraph holding `pos` in one step: it keeps what is before `pos`, the (empty) paragraphs `after`
// follow it, and the last of them gets what was behind `pos`.
export function splitInto(tr: Transaction, pos: number, after: readonly Node[]): void {
	const before = tr.doc.resolve(pos).parent.copy()

	tr.step(new ReplaceStep(pos, pos, new Slice(Fragment.fromArray([before, ...after]), 1, 1), true))
}

// An empty paragraph like `paragraph`, starting a new page or not.
export function emptyParagraph(paragraph: Node, pageBreakBefore: true | null): Node {
	return docxSchema.nodes.paragraph.create({ ...paragraph.attrs, pageBreakBefore }, null, paragraph.marks)
}
