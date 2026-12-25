import type { MarkType, Node } from "prosemirror-model"
import { RevisionView, revisionHidden } from "../model/index"
import { docxSchema } from "./schema"

const nodes = docxSchema.nodes
const marks = docxSchema.marks

// The tracked changes whose content each view leaves out (Markup shows every one).
const HIDDEN: readonly (readonly MarkType[])[] = [[], [marks.deletion, marks.move_from], [marks.insertion, marks.move_to]]

// Whether a tracked change leaves `node` itself (inline content, a table row or cell) out of `view`, as StoryPart.hidden
// tells of a source item.
export function nodeHidden(node: Node, view: RevisionView): boolean {
	if (node.isInline) return (HIDDEN[view] ?? []).some(type => type.isInSet(node.marks) !== undefined)

	return (node.type === nodes.table_row || node.type === nodes.table_cell) && revisionHidden(node.attrs["revision"] as number, view)
}

// The changes whose text a reader of the document's own text leaves out in `view`: deletions in Markup too.
export function hiddenTypes(view: RevisionView): readonly MarkType[] {
	return HIDDEN[view === RevisionView.Original ? RevisionView.Original : RevisionView.Final] ?? []
}
