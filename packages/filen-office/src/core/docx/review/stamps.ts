import type { Mark, Node } from "prosemirror-model"
import { fieldUpdateOf } from "../fields/evaluate"
import { equationChangeOf, equationChanges } from "../math/edit"
import { Revision, RevisionFlag } from "../model/index"
import { docxSchema } from "../edit/schema"
import type { DocxEditorSession } from "../edit/session"
import type { EditAnnotationRevisionKind, EditAnnotationRevisionTarget } from "../paged/annotations"
import { ReviewKind, anonymousChangeId, blockRevisionStamp, blockRevisionsOf, type ReviewEntry } from "./index"

// Who made a tracked change and what kind it is, as a review index entry stands for it: what the margin shows of
// it, and what Show Markup filters it by.

const marks = docxSchema.marks
export const TEXT_KINDS: Readonly<Partial<Record<number, { readonly kind: EditAnnotationRevisionKind; readonly mark: unknown }>>> = {
	[ReviewKind.INSERTION]: { kind: "insertion", mark: marks.insertion },
	[ReviewKind.DELETION]: { kind: "deletion", mark: marks.deletion },
	[ReviewKind.MOVE_FROM]: { kind: "moveFrom", mark: marks.move_from },
	[ReviewKind.MOVE_TO]: { kind: "moveTo", mark: marks.move_to },
	[ReviewKind.FORMAT]: { kind: "formatting", mark: marks.format_change }
}
const TEXT_MARKS: ReadonlySet<unknown> = new Set(Object.values(TEXT_KINDS).map(text => text?.mark))
const STAMPED_MARKS = [marks.paragraph_change, marks.section_change, marks.row_props, marks.cell_props]
// Where a block's recorded value holds its stamps: of its properties, of its insertion or deletion.
const PROPERTY_STAMPS = ["props", "change", "gridChange"]
const REVISION_STAMPS = ["inserted", "deleted", "ins", "del"]
const BLOCK_STAMPS = [...PROPERTY_STAMPS, ...REVISION_STAMPS]

export interface Stamp {
	readonly author: string | undefined
	readonly date: string | undefined
}

const NO_STAMP: Stamp = { author: undefined, date: undefined }

function stampOf(value: unknown): Stamp | undefined {
	if (typeof value !== "object" || value === null) return undefined

	const author: unknown = (value as { readonly author?: unknown }).author
	const date: unknown = (value as { readonly date?: unknown }).date

	return typeof author === "string" ? { author, date: typeof date === "string" ? date : undefined } : undefined
}

function markStamp(mark: Mark | undefined): Stamp {
	return (mark === undefined ? undefined : stampOf(mark.attrs)) ?? NO_STAMP
}

// The block a block entry stands for: entries sit before the block's closing token.
export function blockAt(doc: Node, pos: number): { node: Node; start: number; end: number } | undefined {
	if (pos < 0 || pos > doc.content.size) return undefined

	const $pos = doc.resolve(pos)

	return $pos.depth === 0 ? undefined : { node: $pos.parent, start: $pos.start(), end: $pos.end() }
}

// The id of recorded change `value`, if it has one.
function changeIdOf(value: unknown): number | undefined {
	const own: unknown = (value as { readonly id?: unknown }).id

	return typeof own === "number" ? own : undefined
}

// The source revisions a property change stands for (Revision), its own first: what blocks of its type record.
const PARAGRAPH_PROPERTIES = [Revision.ParagraphProperties, Revision.SectionProperties, Revision.Numbering]
const PROPERTY_REVISIONS = new Map<unknown, readonly number[]>([
	[docxSchema.nodes.table, [Revision.TableProperties, Revision.TableGrid]],
	[docxSchema.nodes.table_row, [Revision.RowProperties, Revision.TablePropertiesException]],
	[docxSchema.nodes.table_cell, [Revision.CellProperties, Revision.CellMerge]]
])

// The revisions of a paragraph mark, row or cell, the one told of it first, with the source revision of each.
const BLOCK_REVISIONS: readonly {
	readonly flag: number
	readonly kind: EditAnnotationRevisionKind
	readonly paragraph: number
	readonly row?: number
	readonly cell?: number
}[] = [
	{
		flag: RevisionFlag.Deleted,
		kind: "deletion",
		paragraph: Revision.ParagraphMarkDeletion,
		row: Revision.RowDeletion,
		cell: Revision.CellDeletion
	},
	{ flag: RevisionFlag.MovedFrom, kind: "moveFrom", paragraph: Revision.ParagraphMarkMoveFrom },
	{ flag: RevisionFlag.MovedTo, kind: "moveTo", paragraph: Revision.ParagraphMarkMoveTo },
	{
		flag: RevisionFlag.Inserted,
		kind: "insertion",
		paragraph: Revision.ParagraphMarkInsertion,
		row: Revision.RowInsertion,
		cell: Revision.CellInsertion
	}
]

// The property change the editor recorded on a block under `id` (a review entry's), if it did: a block can hold
// several (a paragraph with a source property change and a recorded section change), and a stamp of another id is
// never taken for it.
function recordedPropertyStamp(node: Node, id: string): Stamp | undefined {
	const values: unknown[] = STAMPED_MARKS.map(type => type.isInSet(node.marks)?.attrs["value"])
	// A recorded change without an id is listed under its block's id, a section change under the anonymous one.
	const anonymous = anonymousChangeId(id)
	let fallback: Stamp | undefined

	if (node.type === docxSchema.nodes.table) values.push(node.attrs["props"])

	for (let k = 0; k < values.length; k++) {
		const value = values[k]

		if (typeof value !== "object" || value === null) continue

		for (const key of PROPERTY_STAMPS) {
			const recorded: unknown = (value as Readonly<Record<string, unknown>>)[key]
			const stamp = stampOf(recorded)

			if (stamp === undefined) continue

			const own = changeIdOf(recorded)

			if (own !== undefined && String(own) === id) return stamp

			if (own === undefined && (anonymous || STAMPED_MARKS[k] !== marks.section_change)) fallback ??= stamp
		}
	}

	return fallback
}

// Who made the changes of block `node` entry `id` of kind `kind` stands for and when, the one told of it (blockKind)
// first: stamps the editor recorded, else the source's revisions. Never empty.
export function blockStamps(session: DocxEditorSession, node: Node, kind: ReviewKind, id: string): readonly [Stamp, ...Stamp[]] {
	const src: unknown = node.attrs["src"]
	const out: Stamp[] = []
	const add = (stamp: Stamp | undefined): void => {
		if (stamp !== undefined) out.push(stamp)
	}
	const source = (revision: number | undefined): Stamp | undefined =>
		typeof src !== "number" || src < 0 || revision === undefined ? undefined : sourceStamp(session, src, revision)

	if (kind === ReviewKind.PROPERTIES) {
		const recorded = recordedPropertyStamp(node, id)

		if (recorded !== undefined) return [recorded]

		// A section change the editor recorded is an entry of its own, in place of the source's.
		const section = marks.section_change.isInSet(node.marks)?.attrs["value"] as { readonly change?: unknown } | null | undefined

		for (const revision of PROPERTY_REVISIONS.get(node.type) ?? PARAGRAPH_PROPERTIES)
			if (revision !== Revision.SectionProperties || section?.change === undefined) add(source(revision))
	} else {
		const flags = blockRevisionsOf(node, id)
		const of = kind === ReviewKind.ROW ? "row" : kind === ReviewKind.CELL ? "cell" : "paragraph"

		for (const revision of BLOCK_REVISIONS)
			if ((flags & revision.flag) !== 0) add(stampOf(blockRevisionStamp(node, revision.flag)) ?? source(revision[of]))
	}

	const [first = NO_STAMP, ...rest] = out

	return [first, ...rest]
}

// What entry `id` of kind `kind` of block `node` is shown as.
export function blockKind(
	node: Node,
	kind: ReviewKind,
	id: string
): { kind: EditAnnotationRevisionKind; target: EditAnnotationRevisionTarget } {
	const target = node.isTextblock ? "paragraph" : "table"

	if (kind === ReviewKind.PROPERTIES) return { kind: "formatting", target }

	const flags = blockRevisionsOf(node, id)

	return { kind: BLOCK_REVISIONS.find(({ flag }) => (flags & flag) !== 0)?.kind ?? "insertion", target }
}

// Who made the text change `kind` of `node` and when: its mark's stamp, or what a field's tracked update holds.
export function textStamp(node: Node | null, kind: ReviewKind): Stamp {
	if (node === null) return NO_STAMP

	if (kind === ReviewKind.FIELD_UPDATE) {
		const update = fieldUpdateOf(node)

		return update === null ? NO_STAMP : { author: filled(update.author), date: filled(update.date) }
	}

	const type = TEXT_KINDS[kind]?.mark

	return markStamp(node.marks.find(mark => mark.type === type))
}

function filled(value: string): string | undefined {
	return value === "" ? undefined : value
}

// The source revisions' authors and dates by item and kind (see stampKey), per story part (read once).
const sourceStamps = new WeakMap<object, Map<number, Stamp>>()

// Revision kinds are below 32.
function stampKey(item: number, kind: number): number {
	return item * 32 + kind
}

// The author and date of the source revision of kind `kind` (Revision) of item `src` in a story's part, if it has one.
function sourceStamp(session: DocxEditorSession, src: number, kind: number): Stamp | undefined {
	const part = session.story.part
	let stamps = sourceStamps.get(part)

	if (stamps === undefined) {
		stamps = new Map()

		const table = part.revisions
		const model = session.context.model

		for (let row = 0; row < table.count; row++) {
			const item = table.item[row] ?? -1
			const key = stampKey(item, table.kind[row] ?? 0)

			if (item >= 0 && !stamps.has(key))
				stamps.set(key, { author: model.string(table.author[row] ?? -1), date: model.string(table.date[row] ?? -1) })
		}

		sourceStamps.set(part, stamps)
	}

	return stamps.get(stampKey(src, kind))
}

// Whether `entry` is the change of the body's own final section properties: it sits at the story's end.
export function finalSectionEntry(doc: Node, entry: ReviewEntry): boolean {
	return entry.kind === ReviewKind.PROPERTIES && entry.from === doc.content.size
}

// Who changed the body's own final section properties: a stamp the editor recorded, else the source's.
export function finalSectionStamp(session: DocxEditorSession): Stamp {
	const doc = session.state.doc
	const final: unknown = (doc.attrs["sectionChanges"] as { readonly final?: unknown } | null | undefined)?.final
	const recorded = typeof final === "object" && final !== null ? stampOf((final as { readonly change?: unknown }).change) : undefined
	const src: unknown = doc.attrs["sectPr"]

	return recorded ?? (typeof src === "number" && src >= 0 ? sourceStamp(session, src, Revision.SectionProperties) : undefined) ?? NO_STAMP
}

// The end of the text of a story's last paragraph: where the final section's change is drawn.
export function lastTextEnd(doc: Node): number | undefined {
	let end = doc.content.size
	let node = doc.lastChild

	while (node !== null && !node.isTextblock) {
		end--
		node = node.lastChild
	}

	return node === null ? undefined : end - 1
}

// What Show Markup tells tracked change `entry` of a session's story by: whether it changed formatting, and the
// authors of what it stands for (the margin names the first).
export function reviewEntryFilter(
	session: DocxEditorSession,
	entry: ReviewEntry
): { readonly formatting: boolean; readonly authors: readonly (string | undefined)[] } {
	const doc = session.state.doc
	const text = TEXT_KINDS[entry.kind]

	if (text !== undefined || entry.kind === ReviewKind.FIELD_UPDATE) {
		const node = doc.nodeAt(entry.from)
		const inEquation = node?.type === docxSchema.nodes.math ? equationChangeOf(node, session.story.part, entry.id) : undefined

		if (inEquation !== undefined) return { formatting: false, authors: [inEquation.author] }

		return { formatting: text?.kind === "formatting", authors: [textStamp(node, entry.kind).author] }
	}

	const block = blockAt(doc, entry.from)

	if (block === undefined)
		return finalSectionEntry(doc, entry)
			? { formatting: true, authors: [finalSectionStamp(session).author] }
			: { formatting: false, authors: [undefined] }

	return {
		formatting: entry.kind === ReviewKind.PROPERTIES,
		authors: blockStamps(session, block.node, entry.kind, entry.id).map(stamp => stamp.author)
	}
}

// The authors stamped on a story's tracked changes, in document order: every one who recorded a change in the
// session (a block's source change carries no stamp; modelAuthors() numbers the file's own). One pass over the
// document, no look-up per change.
export function stampedAuthors(session: DocxEditorSession): ReadonlySet<string> {
	const doc = session.state.doc
	const part = session.story.part
	const authors = new Set<string>()
	const add = (author: string | undefined): void => {
		if (author !== undefined) authors.add(author)
	}
	const addRecorded = (value: unknown): void => {
		if (typeof value !== "object" || value === null) return

		for (const key of BLOCK_STAMPS) add(stampOf((value as Readonly<Record<string, unknown>>)[key])?.author)
	}

	doc.descendants(node => {
		for (const mark of node.marks) {
			if (TEXT_MARKS.has(mark.type)) add(markStamp(mark).author)
			else if (STAMPED_MARKS.includes(mark.type)) addRecorded(mark.attrs["value"])
		}

		if (node.type === docxSchema.nodes.table) addRecorded(node.attrs["props"])
		else if (node.type === docxSchema.nodes.math) for (const change of equationChanges(node, part)) add(change.author)
		else if (node.type === docxSchema.nodes.field) add(textStamp(node, ReviewKind.FIELD_UPDATE).author)
	})
	add(finalSectionStamp(session).author)

	return authors
}
