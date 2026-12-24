import { Fragment, Slice, type Mark, type MarkType, type Node, type NodeType } from "prosemirror-model"
import { Transform } from "prosemirror-transform"
import type { DocxEditContext } from "../edit/context"
import { freshSlice, writableNew } from "../edit/invariants/index"
import { NO_SOURCE, docxSchema } from "../edit/schema"
import { sourceCopies, type DocxEditorSession } from "../edit/session"
import { Revision, RevisionFlag } from "../model/index"
import { revisionMarkId } from "../review/index"
import { sourceStamp, untrackableField, type RevisionStamp } from "../review/track"

// The content of a story (a note, a header or footer) made new for a copy of it that no part holds whole, with the
// atoms and the tracked insertions and deletions a paste leaves out kept.

const nodes = docxSchema.nodes
const marks = docxSchema.marks

// What a copy of a story keeps of an atom freshSlice leaves out of a paste (content kept as its source bytes,
// what the editor made): the atom to stand where it stood, or null where it cannot be kept (the copy is refused:
// nothing is dropped). An inline atom takes the marks the copy has there.
export type KeepAtom = (atom: Node) => Node | null

// Atoms a copy leaves out as a paste does (a range marker or comment reference stays with the original).
const LEFT_WITH_ORIGINAL = new Set([nodes.marker, nodes.comment_ref, nodes.proof_err, nodes.rendered_break])
// Atoms written from their source bytes (or, made by the editor, from what they carry).
const BYTE_ATOMS = new Set([nodes.drawing, nodes.run_object, nodes.math, nodes.opaque_inline, nodes.field])

// The tracked changes of content a copy has too, each as one of its own by the same author. A move is recorded as
// what its half is alone: its range markers stay with the original.
const COPIED_REVISIONS = new Map<MarkType, MarkType>([
	[marks.insertion, marks.insertion],
	[marks.deletion, marks.deletion],
	[marks.move_from, marks.deletion],
	[marks.move_to, marks.insertion]
])

// The same of a paragraph mark, a row and a cell: the node mark holding their stamps, and by flag the stamp's key
// there and the source's revision kind.
const { Inserted, Deleted, MovedFrom, MovedTo } = RevisionFlag
const BLOCK_REVISIONS = new Map<NodeType, { readonly mark: MarkType; readonly kinds: readonly (readonly [number, string, Revision])[] }>([
	[
		nodes.paragraph,
		{
			mark: marks.paragraph_change,
			kinds: [
				[Inserted, "inserted", Revision.ParagraphMarkInsertion],
				[Deleted, "deleted", Revision.ParagraphMarkDeletion],
				[MovedTo, "inserted", Revision.ParagraphMarkMoveTo],
				[MovedFrom, "deleted", Revision.ParagraphMarkMoveFrom]
			]
		}
	],
	[
		nodes.table_row,
		{
			mark: marks.row_props,
			kinds: [
				[Inserted, "ins", Revision.RowInsertion],
				[Deleted, "del", Revision.RowDeletion]
			]
		}
	],
	[
		nodes.table_cell,
		{
			mark: marks.cell_props,
			kinds: [
				[Inserted, "ins", Revision.CellInsertion],
				[Deleted, "del", Revision.CellDeletion]
			]
		}
	]
])

// The marks of `node` of story `live` a copy can have too: a tracked change it cannot record (without an author, or
// around a field no tracked change can hold) is taken as accepted there. Undefined where that leaves the node out.
function copiedMarks(node: Node, live: DocxEditorSession): readonly Mark[] | undefined {
	const lost = node.marks.filter(
		mark =>
			COPIED_REVISIONS.has(mark.type) &&
			(typeof mark.attrs["author"] !== "string" || mark.attrs["author"] === "" || untrackableField(node, live))
	)

	if (lost.length === 0) return node.marks
	if (lost.some(mark => COPIED_REVISIONS.get(mark.type) === marks.deletion)) return undefined

	return node.marks.filter(mark => !lost.includes(mark))
}

// Stand for a kept atom while the rest is made new, a kept block as a paragraph's text: U+FFFF and U+FFFE, which no
// XML text holds.
const KEPT = "\uffff"
const KEPT_BLOCK = "\ufffe"

// The content of story `live` made new as freshSlice makes a copy of it for part `target`, each atom it leaves out
// kept as `keep` says where it stood, with its tracked insertions and deletions; undefined where something cannot be
// kept (an atom or block `keep` refuses, a note reference).
export function renewedKeeping(live: DocxEditorSession, context: DocxEditContext, target: number, keep: KeepAtom): Fragment | undefined {
	const kept: Node[] = []
	let refused = false
	const stand = (fragment: Fragment): Fragment => {
		const out: Node[] = []

		fragment.forEach(child => {
			if (refused) return

			if (child.type === nodes.note_ref) {
				refused = true

				return
			}

			if (LEFT_WITH_ORIGINAL.has(child.type)) return

			const marked = copiedMarks(child, live)

			if (marked === undefined) return

			const block = child.type === nodes.locked_block

			// (A field the editor made is made new as any content.)
			if (block || (BYTE_ATOMS.has(child.type) && (child.type !== nodes.field || child.attrs["src"] !== NO_SOURCE))) {
				const atom = keep(child)

				if (atom === null) {
					refused = true

					return
				}

				kept.push(atom)
				out.push(block ? nodes.paragraph.create(null, docxSchema.text(KEPT_BLOCK)) : docxSchema.text(KEPT, marked))

				return
			}

			out.push(child.isInline ? child.mark(marked) : child.isLeaf ? child : child.copy(stand(child.content)))
		})

		return Fragment.fromArray(out)
	}
	const stood = stand(live.state.doc.content)

	if (refused) return undefined

	const fresh = revisedAs(
		freshSlice(new Slice(stood, 0, 0), sourceCopies(context), live.story.part.index, target).content,
		stood,
		live,
		context
	)
	let next = 0
	const back = (fragment: Fragment): Fragment => {
		const out: Node[] = []

		fragment.forEach(child => {
			if (child.isText) {
				const text = child.text ?? ""
				let from = 0

				for (let at = text.indexOf(KEPT); at >= 0; at = text.indexOf(KEPT, from)) {
					if (at > from) out.push(child.cut(from, at))

					const atom = kept[next++]

					if (atom !== undefined) out.push(atom.mark(child.marks))

					from = at + 1
				}

				if (from < text.length) out.push(from === 0 ? child : child.cut(from))
			} else if (child.type === nodes.paragraph && child.firstChild?.text === KEPT_BLOCK) {
				const block = kept[next++]

				if (block !== undefined) out.push(block)
			} else {
				out.push(child.isLeaf ? child : child.copy(back(child.content)))
			}
		})

		return Fragment.fromArray(out)
	}

	return back(fresh)
}

// `fresh` (a copy of `stood`, content of story `live`, position by position) with the tracked insertions and
// deletions of `stood`, each an id of its own.
function revisedAs(fresh: Fragment, stood: Fragment, live: DocxEditorSession, context: DocxEditContext): Fragment {
	const tr = new Transform(nodes.doc.create(null, fresh))
	const ids = new Map<string, number>()
	const idOf = (type: MarkType, own: string): number => {
		const key = `${type.name}:${own}`
		const id = ids.get(key) ?? context.ids.next("revision")

		ids.set(key, id)

		return id
	}

	stood.descendants((node, pos) => {
		for (const mark of node.marks) {
			const type = COPIED_REVISIONS.get(mark.type)

			if (type === undefined) continue

			const { author, date } = mark.attrs
			const id = idOf(type, revisionMarkId(mark))

			tr.addMark(pos, pos + node.nodeSize, type.create({ src: NO_SOURCE, id, author, date }))
		}

		const block = BLOCK_REVISIONS.get(node.type)
		const flags = block === undefined ? 0 : (node.attrs["revision"] as number)

		if (block === undefined || flags === 0) return !node.isInline

		const recorded = block.mark.isInSet(node.marks)?.attrs["value"] as Readonly<Record<string, RevisionStamp | undefined>> | undefined
		const stamps: Record<string, RevisionStamp> = {}
		let revision = 0

		for (const [flag, key, kind] of block.kinds) {
			const stamp = (flags & flag) === 0 ? undefined : (recorded?.[key] ?? sourceStamp(live, node.attrs["src"] as number, kind))

			if (stamp === undefined || stamp.author === "") continue

			const inserted = (flag & (Inserted | MovedTo)) !== 0
			// (One change with the text of its id.)
			const id =
				stamp.id === undefined ? context.ids.next("revision") : idOf(inserted ? marks.insertion : marks.deletion, String(stamp.id))

			stamps[key] = { author: stamp.author, date: stamp.date, id }
			revision |= inserted ? Inserted : Deleted
		}

		if (revision !== 0) {
			const own = block.mark.isInSet(tr.doc.nodeAt(pos)?.marks ?? [])?.attrs["value"] as object | undefined

			tr.setNodeAttribute(pos, "revision", revision)
			tr.addNodeMark(pos, block.mark.create({ value: { ...own, ...stamps } }))
		}

		return true
	})

	return tr.doc.content
}

// The atoms of a story document written from bytes (with `source`, those of the source only; with `blocks`, blocks
// kept as their bytes too), in document order.
export function byteAtoms(doc: Node, source: boolean, blocks = false): Node[] {
	const out: Node[] = []

	doc.descendants(node => {
		if ((BYTE_ATOMS.has(node.type) || (blocks && node.type === nodes.locked_block)) && (!source || node.attrs["src"] !== NO_SOURCE))
			out.push(node)

		return !node.isInline
	})

	return out
}

// An atom the editor made that a copy can hold as it is (writableNew): a drawing with an id of its own, unless its
// markup is another part's (a group of its drawings, a drawing taken out of a group there).
export function keptNew(atom: Node, context: DocxEditContext): Node | null {
	if (atom.attrs["src"] !== NO_SOURCE || !writableNew(atom)) return null
	if (atom.type !== nodes.drawing) return atom

	const overrides = atom.attrs["overrides"] as Record<string, unknown>

	if (typeof overrides["part"] === "number") return null

	return atom.type.create({ ...atom.attrs, overrides: { ...overrides, docPr: context.ids.next("docPr") } }, null, atom.marks)
}

// The atoms of story `live` in a copy made of its source as opened (`copy`, its document): each source atom's own
// there with what commands set on it since, what the editor made as it is. `blocks`: blocks kept as their bytes too.
export function placedAtoms(live: DocxEditorSession, copy: Node, context: DocxEditContext, blocks = false): KeepAtom {
	const opened = byteAtoms(live.story.doc, true, blocks)
	const copies = byteAtoms(copy, false, blocks)
	const places = new Map(opened.length === copies.length ? opened.map((atom, k) => [atom.attrs["src"] as number, copies[k]]) : [])

	return atom => {
		if (atom.attrs["src"] === NO_SOURCE) return keptNew(atom, context)

		const copied = places.get(atom.attrs["src"] as number)

		if (copied === undefined) return null
		if (atom.type === nodes.drawing) return copied.type.create({ ...copied.attrs, overrides: atom.attrs["overrides"] })
		if (atom.type === nodes.math) return copied.type.create({ ...copied.attrs, omml: atom.attrs["omml"] })
		if (atom.type === nodes.field) {
			const { src, end, markers } = copied.attrs

			return copied.type.create({ ...atom.attrs, src, end, markers })
		}

		return copied
	}
}
