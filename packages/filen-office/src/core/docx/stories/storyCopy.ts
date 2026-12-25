import { Fragment, Slice, type Mark, type MarkType, type Node, type NodeType } from "prosemirror-model"
import { Transform } from "prosemirror-transform"
import type { DocxEditContext } from "../edit/context"
import { freshSlice, writableNew } from "../edit/invariants/index"
import { sessionBookmarks, sourceName } from "../fields/bookmarks"
import { NO_SOURCE, docxSchema, survivorsOf } from "../edit/schema"
import { sourceCopies, type DocxEditorSession } from "../edit/session"
import { Revision, RevisionFlag } from "../model/index"
import { drawingEdit, drawingState, isNewGroup, isNewMember, isNewPicture, sourceDrawing } from "../objects/edit"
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

// What drawings are written from, as keys: their own source item or drawing id, and the source group a member was
// taken out of.
interface DrawingKeys {
	readonly own: Set<string>
	readonly groups: Set<string>
}

function addDrawingKeys(node: Node, part: number, context: DocxEditContext, out: DrawingKeys): void {
	const edit = drawingEdit(node)
	const source = sourceDrawing(context, node)

	if (source !== undefined) out.own.add(`drawing:${String(source.index)}`)
	else if (node.attrs["src"] !== NO_SOURCE) out.own.add(`${String(part)}:${String(node.attrs["src"])}`)
	else out.own.add(`new:${String(edit?.docPr)}`)

	// A new group holds its members' markup.
	if (isNewGroup(node)) for (const member of edit?.group ?? []) addDrawingKeys(member, edit?.part ?? part, context, out)

	if (isNewMember(node)) {
		const document = context.model.parts[edit?.part ?? part]?.document
		const at = document?.start(edit?.member ?? 0) ?? 0
		// The innermost drawing around the member's markup.
		const group = context.model.drawings.findLast(
			drawing =>
				drawing.part === edit?.part &&
				document !== undefined &&
				document.start(drawing.node) < at &&
				document.end(drawing.node) > at
		)

		if (group !== undefined) out.groups.add(`drawing:${String(group.index)}`)
	}
}

// The drawings a paste of content of story `from` into story `into` keeps (KeptMarkers.drawing). One that stands in
// no story any more (`stories`: cut, untracked, or taken back out since) goes back as it is, into the story it came
// from, a picture in the line into any story of its part; a new picture goes in as a copy. Others are left out: a
// second drawing cannot share a source item, a text box's story or a chart's parts.
export class PastedDrawings {
	// Whether a drawing was left out.
	leftOut = false
	private readonly stories: readonly DocxEditorSession[]
	private readonly from: DocxEditorSession
	private readonly into: DocxEditorSession
	private standing: DrawingKeys | undefined = undefined

	constructor(stories: readonly DocxEditorSession[], from: DocxEditorSession, into: DocxEditorSession) {
		this.stories = stories
		this.from = from
		this.into = into
	}

	readonly keep = (node: Node): Node | null => {
		const kept = this.kept(node)

		if (kept === null) this.leftOut = true

		return kept
	}

	// Whether a drawing of `content` stands in a story (what was cut was put back since).
	stands(content: Fragment): boolean {
		let found = false

		content.descendants(node => {
			if (node.type === nodes.drawing) found ||= this.standsNow(node)

			return !found && !node.isInline
		})

		return found
	}

	private standsNow(node: Node): boolean {
		const keys: DrawingKeys = { own: new Set(), groups: new Set() }
		const standing = (this.standing ??= this.standingKeys())

		addDrawingKeys(node, this.from.story.part.index, this.from.context, keys)

		for (const key of keys.own) if (standing.own.has(key) || standing.groups.has(key)) return true
		for (const key of keys.groups) if (standing.own.has(key)) return true

		return false
	}

	private kept(node: Node): Node | null {
		const context = this.from.context

		if (isNewPicture(node)) return keptNew(node, context)

		const part = this.from.story.part.index

		if (this.into !== this.from) {
			// The markers it is written with stand in the story it came from.
			if (node.attrs["src"] === NO_SOURCE || this.into.story.part.index !== part || survivorsOf(node).length > 0) return null

			const state = drawingState(context, node)

			if (state.kind !== "picture" || state.wrap !== "inline") return null
		}

		return this.standsNow(node) || this.renamesHeld(node) ? null : node
	}

	// Whether a bookmark in the bytes of `node` shares its name with another one a story holds now, made since: two of
	// one name cannot be saved.
	private renamesHeld(node: Node): boolean {
		const part = this.from.story.part

		return survivorsOf(node).some(({ kind, id, src }) => {
			const name = kind === "bookmarkStart" ? sourceName(part, src)?.toLowerCase() : undefined

			return name !== undefined && this.stories.some(session => (sessionBookmarks(session).byName.get(name)?.id ?? id) !== id)
		})
	}

	// Of the drawings every story holds now, but for the selection the paste replaces (kept while tracking).
	private standingKeys(): DrawingKeys {
		const out: DrawingKeys = { own: new Set(), groups: new Set() }
		const { from, to, ranges } = this.into.state.selection
		const replaces = ranges.length === 1 && !this.into.context.review.tracking

		for (const session of this.stories) {
			session.state.doc.descendants((node, pos) => {
				if (node.type === nodes.drawing && !(replaces && session === this.into && pos >= from && pos < to))
					addDrawingKeys(node, session.story.part.index, session.context, out)

				return !node.isInline
			})
		}

		return out
	}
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
