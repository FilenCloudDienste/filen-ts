import type { Mark, Node } from "prosemirror-model"
import { equationChangeOf, equationChanges } from "../math/edit"
import { RevisionFlag } from "../model/index"
import { docxSchema } from "../edit/schema"
import type { DocxEditorSession } from "../edit/session"
import type { EditAnnotationRevisionKind, EditAnnotationRevisionTarget } from "../paged/annotations"
import { ReviewKind, anonymousChangeId, type ReviewEntry } from "./index"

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

export const NO_STAMP: Stamp = { author: undefined, date: undefined }

function stampOf(value: unknown): Stamp | undefined {
	if (typeof value !== "object" || value === null) return undefined

	const author: unknown = (value as { readonly author?: unknown }).author
	const date: unknown = (value as { readonly date?: unknown }).date

	return typeof author === "string" ? { author, date: typeof date === "string" ? date : undefined } : undefined
}

export function markStamp(mark: Mark | undefined): Stamp {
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

// Who recorded a block's change and when: a stamp the editor recorded on it, else the source's revision. With
// `id` (a review entry's), the stamp of that change when the block holds several (a paragraph with a source
// property change and a recorded section change): a stamp of another id is never taken for it.
export function blockStamp(node: Node, kind: ReviewKind, source: (src: number) => Stamp, id?: string): Stamp {
	const keys = kind === ReviewKind.PROPERTIES ? PROPERTY_STAMPS : REVISION_STAMPS
	const values: unknown[] = STAMPED_MARKS.map(type => type.isInSet(node.marks)?.attrs["value"])
	// A recorded change without an id is listed under its block's id, a section change under the anonymous one.
	const anonymous = id !== undefined && anonymousChangeId(id)
	let fallback: Stamp | undefined

	if (node.type === docxSchema.nodes.table) values.push(node.attrs["props"])

	for (let k = 0; k < values.length; k++) {
		const value = values[k]

		if (typeof value !== "object" || value === null) continue

		for (const key of keys) {
			const recorded: unknown = (value as Readonly<Record<string, unknown>>)[key]
			const stamp = stampOf(recorded)

			if (stamp === undefined) continue
			if (id === undefined) return stamp

			const own = changeIdOf(recorded)

			if (own !== undefined && String(own) === id) return stamp

			if (own === undefined && (anonymous || STAMPED_MARKS[k] !== marks.section_change)) fallback ??= stamp
		}
	}

	if (fallback !== undefined) return fallback

	const src: unknown = node.attrs["src"]

	return typeof src === "number" && src >= 0 ? source(src) : NO_STAMP
}

export function blockKind(node: Node, kind: ReviewKind): { kind: EditAnnotationRevisionKind; target: EditAnnotationRevisionTarget } {
	const target = node.isTextblock ? "paragraph" : "table"

	if (kind === ReviewKind.PROPERTIES) return { kind: "formatting", target }

	const revision: unknown = node.attrs["revision"]
	const flags = typeof revision === "number" ? revision : 0

	if ((flags & RevisionFlag.Deleted) !== 0) return { kind: "deletion", target }
	if ((flags & RevisionFlag.MovedFrom) !== 0) return { kind: "moveFrom", target }
	if ((flags & RevisionFlag.MovedTo) !== 0) return { kind: "moveTo", target }

	return { kind: "insertion", target }
}

// The source revisions' authors and dates by item, per story part (read once).
const sourceStamps = new WeakMap<object, Map<number, Stamp>>()

// The author and date of a source revision of item `src` in a story's part.
export function sourceStamp(session: DocxEditorSession, src: number): Stamp {
	const part = session.story.part
	let stamps = sourceStamps.get(part)

	if (stamps === undefined) {
		stamps = new Map()

		const table = part.revisions
		const model = session.context.model

		for (let row = 0; row < table.count; row++) {
			const item = table.item[row] ?? -1

			if (item >= 0 && !stamps.has(item))
				stamps.set(item, { author: model.string(table.author[row] ?? -1), date: model.string(table.date[row] ?? -1) })
		}

		sourceStamps.set(part, stamps)
	}

	return stamps.get(src) ?? NO_STAMP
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

	return recorded ?? (typeof src === "number" && src >= 0 ? sourceStamp(session, src) : NO_STAMP)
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

// What Show Markup tells tracked change `entry` of a session's story by: whether it changed formatting, and its
// author (as the margin reads them).
export function reviewEntryFilter(
	session: DocxEditorSession,
	entry: ReviewEntry
): { readonly formatting: boolean; readonly author: string | undefined } {
	const doc = session.state.doc
	const text = TEXT_KINDS[entry.kind]

	if (text !== undefined || entry.kind === ReviewKind.FIELD_UPDATE) {
		const node = doc.nodeAt(entry.from)
		const inEquation = node?.type === docxSchema.nodes.math ? equationChangeOf(node, session.story.part, entry.id) : undefined

		if (inEquation !== undefined) return { formatting: false, author: inEquation.author }

		const mark = text === undefined ? undefined : node?.marks.find(candidate => candidate.type === text.mark)

		return { formatting: text?.kind === "formatting", author: markStamp(mark).author }
	}

	const block = blockAt(doc, entry.from)

	if (block === undefined)
		return finalSectionEntry(doc, entry)
			? { formatting: true, author: finalSectionStamp(session).author }
			: { formatting: false, author: undefined }

	return {
		formatting: blockKind(block.node, entry.kind).kind === "formatting",
		author: blockStamp(block.node, entry.kind, src => sourceStamp(session, src), entry.id).author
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
	})
	add(finalSectionStamp(session).author)

	return authors
}
