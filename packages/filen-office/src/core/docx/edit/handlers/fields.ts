import { closeHistory } from "prosemirror-history"
import { Fragment, Slice, type Node, type ResolvedPos } from "prosemirror-model"
import { NodeSelection, type EditorState, type Transaction } from "prosemirror-state"
import {
	addBookmark,
	bookmarkIndex,
	canDeleteBookmark as deletable,
	canRenameBookmark as renamable,
	canAddBookmark,
	deleteBookmark,
	renameBookmark,
	sessionBookmarks,
	type DocxBookmark
} from "../../fields/bookmarks"
import {
	FieldEvaluation,
	fieldNeeds,
	fieldUpdateOf,
	pagedFieldHost,
	parseFieldCode,
	updatableField,
	type FieldCounts,
	type FieldHost
} from "../../fields/evaluate"
import { documentProperties, loadedProperties, type DocumentProperties } from "../../fields/properties"
import { untrackedFieldResult, type FieldUpdate } from "../../fields/result"
import {
	addTocBookmarks,
	buildToc,
	mayHoldToc,
	renumberToc,
	takenElsewhere,
	tocAt,
	tocInserted,
	tocEntries,
	figuresInstruction,
	tocInstruction,
	tocOptions,
	tocRegions,
	type TocEntry,
	type TocOptions,
	type TocRegion
} from "../../fields/toc"
import { FieldKind, fieldInfo, shownFieldText } from "../../layout/fields"
import { FieldCharType, Item, type StoryPart } from "../../model/index"
import type { PagedEditor } from "../../paged/editor"
import { isDeleted, revisionStamp, type RevisionStamp } from "../../review/track"
import { AttrChanges } from "../attrs"
import { markCommand, markInternal } from "../invariants/index"
import type { DocumentCommandContext, DocumentHandlers, FeatureHandlers } from "../registry"
import { NO_MARKERS, NO_SOURCE, docxSchema } from "../schema"
import type { DocxEditorSession } from "../session"
import { fieldCodeType, TIME_24_FIELD_CODE } from "../commands/fields"
import { commandAllowed } from "../protection"
import { selectionLanguage } from "./forms"
import { INDEX_FIELD_CODE } from "../../fields/indexes"
import { documentSources, loadedSources, type BibliographySources } from "../../fields/bibliography"
import { numericDatePicture } from "../../fields/datePictures"
import { mergeSavedResult } from "../../fields/merge"
import { englishLanguage } from "../../numbering/formats"

// Fields, bookmarks and tables of contents (document commands: an update reads the laid-out pages). Updates
// are Word's manual ones: Update Field (F9) on the selection or the field at the caret, Update All on the
// story, Update Table on a table of contents (its page numbers alone, or the table rebuilt). Each waits for
// layout to settle once, computes every result from the pages as they are and applies them as one step (no
// layout per field); a table rebuilt or inserted lays out once more and gets its page numbers in a second step
// that undoes with the first. While tracking changes an update is recorded as Word records it: a field's old
// result deleted and the new one inserted (its tracked update), a table rebuilt as the old table deleted and
// the new one inserted; results of fields inserted while tracking are part of their insertion.

const nodes = docxSchema.nodes

// An undo step a command began: the document it left, and an empty transaction a later step names as the one
// it is appended to (the step's own would keep every intermediate document while layout catches up).
export interface Joined {
	readonly doc: Node
	readonly tr: Transaction
}

function writable(context: DocumentCommandContext): boolean {
	return !context.editor.body.session.readOnly && !context.session.readOnly
}

// Deleting and renaming go to the body's bookmarks first (those a host lists), whichever story is edited.
function bookmarksWritable(context: DocumentCommandContext, type: "bookmark.delete" | "bookmark.rename"): boolean {
	const body = context.editor.body.session

	return writable(context) && (context.session === body || commandAllowed(body, type))
}

// The story whose bookmark `name` a change goes to: the body's, else the edited one's (a text box's are also in the
// body, inside bytes it cannot change). Undefined when neither can be changed.
function bookmarkSession(
	editor: PagedEditor,
	name: string,
	changeable: (bookmark: DocxBookmark) => boolean
): DocxEditorSession | undefined {
	return [editor.body.session, editor.session].find(session => {
		const bookmark = sessionBookmarks(session).byName.get(name.toLowerCase())

		return bookmark !== undefined && changeable(bookmark)
	})
}

// Whether bookmark.delete can delete the bookmark `name` with the story being edited as it is (a host lists the
// body's, some of which cannot be).
export function canDeleteBookmark(editor: PagedEditor, name: string): boolean {
	return bookmarkSession(editor, name, deletable) !== undefined
}

// Whether bookmark.rename can rename it.
export function canRenameBookmark(editor: PagedEditor, name: string): boolean {
	return bookmarkSession(editor, name, renamable) !== undefined
}

function inParagraph(state: EditorState): boolean {
	const { $from, $to } = state.selection

	return $from.parent.type === nodes.paragraph && $to.parent.type === nodes.paragraph
}

// The field atom at the caret (selected, or just before or after it).
function fieldAtCaret(state: EditorState): { node: Node; pos: number } | undefined {
	const selection = state.selection

	if (selection instanceof NodeSelection)
		return selection.node.type === nodes.field ? { node: selection.node, pos: selection.from } : undefined
	if (!selection.empty) return undefined

	const $pos = selection.$from
	const after = $pos.nodeAfter
	const before = $pos.nodeBefore

	if (after?.type === nodes.field) return { node: after, pos: $pos.pos }
	if (before?.type === nodes.field) return { node: before, pos: $pos.pos - before.nodeSize }

	return undefined
}

// Whether the selection is on a table of contents: a locked block of one of the file's selected, or a paragraph
// holding field characters of one built as paragraphs (`entries`: or a page number reference, as its entries
// between the first and the last hold; looked at in the selection's paragraph alone).
function onToc(state: EditorState, entries = false): boolean {
	const { $from } = state.selection
	const selected = $from.nodeAfter

	if (selected?.type === nodes.locked_block && selected.attrs["reason"] === "fieldSpansBlocks") return true

	let found = false

	$from.parent.forEach(child => {
		if (child.type === nodes.field_char || (entries && child.type === nodes.field && child.attrs["type"] === "PAGEREF")) found = true
	})

	return found
}

// The fields Shift+F9 switches: those of the selection (field atoms and the begin characters of fields
// spanning paragraphs), else the field at the caret, else the table of contents the caret is in; with the
// range of the document they are in (a table of contents whole).
function fieldsToSwitch(session: DocxEditorSession): { readonly fields: Node[]; readonly from: number; readonly to: number } {
	const state = session.state
	const { from, to, empty } = state.selection
	const out: Node[] = []
	let spans = false

	if (!empty)
		state.doc.nodesBetween(from, to, node => {
			if (node.type === nodes.field) out.push(node)
			else if (node.type === nodes.field_char && node.attrs["kind"] === "begin") {
				out.push(node)
				spans = true
			}

			return !node.isLeaf
		})

	if (out.length > 0) {
		if (!spans) return { fields: out, from, to }

		// A field spanning paragraphs changes how all of them are shown.
		let start = from
		let end = to

		for (const region of tocRegions(session)) {
			if (region.from >= to || region.to <= from) continue

			start = Math.min(start, region.from)
			end = Math.max(end, region.to)
		}

		return { fields: out, from: start, to: end }
	}

	const caret = fieldAtCaret(state)

	if (caret !== undefined) return { fields: [caret.node], from: caret.pos, to: caret.pos + caret.node.nodeSize }

	const region = onToc(state) ? tocAt(session) : undefined
	const first = region === undefined || region.source ? undefined : state.doc.nodeAt(region.from)

	first?.forEach(child => {
		if (out.length === 0 && child.type === nodes.field_char && child.attrs["kind"] === "begin") out.push(child)
	})

	return { fields: out, from: region?.from ?? from, to: region?.to ?? to }
}

// Update Table stays offered in a story a table was inserted into.
function hasToc(session: DocxEditorSession): boolean {
	return mayHoldToc(session) || onToc(session.state)
}

// The field characters of a paragraph kept locked whose field is not in it whole, in order.
function spanningChars(part: StoryPart, locked: Node): string[] {
	const from = locked.attrs["src"] as number
	const out: string[] = []

	if (from < 0) return out

	const to = part.end(from)

	for (let item = from; item < to; item++) {
		if (part.kinds[item] !== Item.FieldChar) continue

		const type = part.fieldCharType(item)
		const field = part.fieldOf(item)
		const end = part.fields.end[field] ?? -1

		if (field >= 0 && (part.fields.begin[field] ?? -1) >= from && end >= 0 && end < to) continue

		out.push(type === FieldCharType.Begin ? "begin" : type === FieldCharType.End ? "end" : "separate")
	}

	return out
}

// Calls `visit` with the kinds of the field characters before or after `$pos` (in a paragraph), nearest first, in its
// paragraph and its siblings that way, until it returns true. A table of contents built as paragraphs holds paragraphs
// alone, some of the file's maybe kept locked.
function eachFieldChar($pos: ResolvedPos, step: -1 | 1, part: StoryPart, visit: (kind: string) => boolean): void {
	const container = $pos.node(-1)
	let index = $pos.index(-1)
	let block: Node | null = $pos.parent
	let child = step < 0 ? $pos.index() - 1 : $pos.index()

	while (block !== null) {
		if (block.type === nodes.paragraph) {
			for (; child >= 0 && child < block.childCount; child += step) {
				const node = block.child(child)

				if (node.type === nodes.field_char && visit(node.attrs["kind"] as string)) return
			}
		} else if (block.type === nodes.locked_block && block.attrs["kind"] === "paragraph") {
			const kinds = spanningChars(part, block)

			for (const kind of step < 0 ? kinds.reverse() : kinds) if (visit(kind)) return
		} else return

		block = container.maybeChild((index += step))
		child = step < 0 ? (block?.childCount ?? 0) - 1 : 0
	}
}

// Whether `$pos` (in a paragraph) is within a table of contents built as paragraphs, one recorded deleted too. Not after
// a field character of an incomplete one (without its begin or end).
function inToc($pos: ResolvedPos, part: StoryPart): boolean {
	let depth = 0

	eachFieldChar($pos, -1, part, kind => {
		if (kind === "begin") depth = 1

		return kind === "begin" || kind === "end"
	})

	if (depth === 0) return false

	eachFieldChar($pos, 1, part, kind => {
		if (kind === "begin") depth++
		else if (kind === "end") depth--

		return depth === 0
	})

	return depth === 0
}

// The kind of the last field character of `node` before offset `end` that begins or ends a field, in any container.
function lastBound(node: Node, end: number, part: StoryPart): string | undefined {
	let offset = node.content.size

	for (let index = node.childCount - 1; index >= 0; index--) {
		const child = node.child(index)
		let kind: string | undefined

		offset -= child.nodeSize

		if (offset >= end) continue
		if (child.type === nodes.field_char) kind = child.attrs["kind"] as string
		else if (child.type === nodes.locked_block) kind = spanningChars(part, child).findLast(held => held !== "separate")
		else if (!child.isLeaf) kind = lastBound(child, end - offset - 1, part)
		if (kind === "begin" || kind === "end") return kind
	}

	return undefined
}

// Where the first node in `parent` that `matches` is, in document order, from the start of its content, or -1. (Unlike
// descendants, it goes no further: a table is most often at the start of a long document.)
function findNode(parent: Node, matches: (node: Node) => boolean): number {
	let offset = 0

	for (let index = 0; index < parent.childCount; index++) {
		const child = parent.child(index)

		if (matches(child)) return offset

		const inside = child.isLeaf ? -1 : findNode(child, matches)

		if (inside >= 0) return offset + 1 + inside

		offset += child.nodeSize
	}

	return -1
}

// Whether inserting at a state's selection cuts a table of contents (see cutsToc), as tried last: both commands ask at
// every change of the selection.
const tries = new WeakMap<EditorState, { readonly tracking: boolean; readonly cuts: boolean }>()

// Whether a table of contents inserted at the selection would go into the entries of another, which read back as locked
// blocks, or be lost with one the selection takes a part of. Tried where the selection starts or ends in one: whether it
// goes before or after the other one, or replaces it, depends on tracking and on what holds the two ends.
function cutsToc(session: DocxEditorSession): boolean {
	const { state, context } = session

	// (The part has fields, but no table, where one is recorded deleted.)
	if (session.story.part.fields.count === 0 && !mayHoldToc(session) && !onToc(state, true)) return false

	const tracking = context.review.tracking
	const known = tries.get(state)

	if (known?.tracking === tracking) return known.cuts

	const cuts = triesCutting(session)

	if (cuts !== undefined) tries.set(state, { tracking, cuts })

	return cuts === true
}

// Tries the insertion (nothing changes). Undefined when it would be refused (no author to track it for).
function triesCutting(session: DocxEditorSession): boolean | undefined {
	const state = session.state
	const part = session.story.part
	const { $from, $to, empty } = state.selection

	const within = inToc($from, part)

	if (!within && (empty || !inToc($to, part))) return false
	// What goes in at a caret among the text of its entries is between its begin and end as the caret is: not tried. (Beside
	// its field characters, or text recorded deleted, a table may lose some of them with the split.)
	const beside = empty ? [$from.nodeBefore, $from.nodeAfter].filter(node => node !== null) : []

	if (beside.length > 0 && beside.every(node => node.type !== nodes.field_char && !isDeleted(node)))
		return updateStamp(session) === null ? undefined : true

	const tr = state.tr

	if (!empty) tr.deleteSelection()

	const at = insertionPoint(tr)

	if (at === undefined) return false

	const begin = nodes.field_char.create({ kind: "begin", instruction: "TOC" })

	tr.insert(at, [
		nodes.paragraph.create(null, [
			begin,
			nodes.field_char.create({ kind: "instruction", instruction: "TOC" }),
			nodes.field_char.create({ kind: "separate" })
		]),
		nodes.paragraph.create(null, nodes.field_char.create({ kind: "end" }))
	])

	const doc = session.tried(tr)

	if (doc === undefined) return undefined

	const found = findNode(doc, node => node.attrs === begin.attrs)

	if (found < 0) return true

	// (Also behind the start of one whose end the selection took with it, or left in another container.)
	return (
		inToc(doc.resolve(found), part) ||
		(within && lastBound(doc, found, part) === "begin") ||
		!inToc(doc.resolve(found + begin.nodeSize), part)
	)
}

// Applies `tr` to `session` as part of the undo step `joined` began, when nothing changed the document since.
export function dispatchJoined(session: DocxEditorSession, tr: Transaction, joined: Joined | undefined): Joined | undefined {
	if (joined !== undefined && session.state.doc === joined.doc) tr.setMeta("appendedTransaction", joined.tr)
	else closeHistory(tr)

	return session.dispatch(tr) ? { doc: session.state.doc, tr: session.state.tr } : undefined
}

// Who records the session's updates: undefined while not tracking, null while tracking without an author name
// (nothing can be recorded then).
export function updateStamp(session: DocxEditorSession): RevisionStamp | null | undefined {
	return session.context.review.tracking ? (revisionStamp(session.context.identity) ?? null) : undefined
}

// A field's attributes for a new result: while tracking (`stamp`), with its tracked update (the result before
// its first tracked update, the latest stamp; none when the result is back to that and its code holds no tracked
// change), except for a field inserted while tracking, whose result is part of its insertion. An update not
// tracked leaves tracked changes in the code pending, its result not tracked.
export function updated(session: DocxEditorSession, node: Node, result: string, stamp: RevisionStamp | undefined): Record<string, unknown> {
	if (stamp === undefined || docxSchema.marks.insertion.isInSet(node.marks) !== undefined) return untrackedFieldResult(node, result)

	const update = fieldUpdateOf(node)
	// A merge field showing a record: the result before is what the file holds (its name), not the record's value.
	const before = update?.result ?? mergeSavedResult(node, session.context) ?? (node.attrs["result"] as string)

	if (before === result && update?.code !== undefined) return { result, update: Object.freeze({ ...update, result }) }

	const next: FieldUpdate | null =
		before === result
			? null
			: Object.freeze({
					result: before,
					author: stamp.author,
					date: stamp.date,
					id: update?.id ?? String(session.context.ids.next("revision")),
					...(update?.code === undefined ? {} : { code: update.code })
				})

	return { result, update: next }
}

// New results for the fields of [from, to) of the session's document (deleted fields stay as they are).
function fieldChanges(host: FieldHost, session: DocxEditorSession, from: number, to: number, stamp?: RevisionStamp): AttrChanges {
	const evaluation = new FieldEvaluation(host, session, session.context.identity.now(), session.state.doc, { from, to })
	const changes = new AttrChanges()
	const walk = (): void =>
		session.state.doc.nodesBetween(from, to, (node, pos) => {
			if (node.type !== nodes.field) return !node.isLeaf
			if (!updatableField(session, node) || isDeleted(node)) return false

			const result = evaluation.result(node, pos)

			if (result !== undefined && result !== node.attrs["result"]) {
				evaluation.results.set(pos, result)
				changes.set(node, pos, updated(session, node, result, stamp))
			}

			return false
		})

	readPages(host, walk)

	return changes
}

// What `fn` returns, reading many pages (the fields of a table of contents or an index, list numbers): a run at a
// time, none kept.
function readPages<T>(host: FieldHost, fn: () => T): T {
	return host.pages?.read === undefined ? fn() : host.pages.read(fn)
}

export function applyChanges(session: DocxEditorSession, changes: AttrChanges, joined: Joined | undefined): Joined | undefined {
	if (changes.empty) return joined

	const tr = session.state.tr

	changes.step(tr)

	return dispatchJoined(session, markCommand(tr), joined)
}

// The page number the heading holding `pos` is on, as shown.
function headingPage(host: FieldHost, session: DocxEditorSession, pos: number): string {
	const pages = host.pages
	const index = pages?.pageAt(session, pos)

	return (index === undefined ? undefined : pages?.page(index))?.numberText ?? ""
}

// Where a new table goes: before the caret's paragraph when the caret is at its start, after it at its end,
// else between its halves (a section break stays with the second).
function insertionPoint(tr: Transaction): number | undefined {
	const { $from } = tr.selection

	if ($from.parent.type !== nodes.paragraph) return undefined
	if ($from.parentOffset === 0) return $from.before()
	if ($from.parentOffset === $from.parent.content.size && ($from.parent.attrs["sectPr"] as number) === NO_SOURCE) return $from.after()

	const pos = $from.pos

	tr.split(pos)

	return pos + 1
}

// The page numbers of the table at `pos` (or the first after it: a table rebuilt while tracking follows the
// old one, deleted), once layout caught up with it; with `listed`, its entries' list numbers too.
async function refreshToc(
	editor: PagedEditor,
	session: DocxEditorSession,
	pos: number,
	joined: Joined,
	listed?: { readonly options: TocOptions; readonly entries: readonly TocEntry[] }
): Promise<Joined> {
	await editor.whenSettled()

	const region = tocRegions(session).find(candidate => pos < candidate.to)
	const stamp = updateStamp(session)

	if (region === undefined || session.readOnly || stamp === null) return joined

	const host = pagedFieldHost(editor)
	const tr = session.state.tr

	fieldChanges(host, session, region.from, region.to, stamp).step(tr)

	if (listed !== undefined)
		renumberToc(
			tr,
			session,
			listed.options,
			region,
			listed.entries,
			readPages(host, () => tocEntries(host, session, listed.options, region.from, region.to))
		)

	return tr.docChanged ? (dispatchJoined(session, markCommand(tr), joined) ?? joined) : joined
}

// Whether what is selected (or the caret's paragraph) may count in a list, so that removing or splitting it gives others
// other numbers.
function selectionCounts(session: DocxEditorSession): boolean {
	const { doc, selection } = session.state
	let counts = false

	for (const { $from, $to } of selection.ranges)
		doc.nodesBetween($from.pos, $to.pos, node => {
			if (node.type === nodes.locked_block) counts = true
			else if (node.type === nodes.paragraph) {
				const direct = node.attrs["numId"] as number | null

				// A list made in this session has a negative id its formatting does not know yet.
				counts ||= (direct ?? 0) < 0 || (session.formats.paragraph(node).props.numbering?.numId ?? 0) > 0
			}

			return !counts && node.type !== nodes.paragraph
		})

	return counts
}

// A table of contents with `instruction` in place of `region` (else at the selection), its entries' page
// numbers given once the pages are laid out again.
async function placeToc(
	editor: PagedEditor,
	session: DocxEditorSession,
	instruction: string,
	region: TocRegion | undefined,
	joined: Joined | undefined
): Promise<Joined | undefined> {
	const options = tocOptions(parseFieldCode(instruction))
	// Rebuilt while tracking: the old result stays, deleted, with its markers and section break, between the
	// table's own code and end (as Word records an update of a field); an empty table read as one field (its
	// code and end inside it) stays whole, deleted, the new table inserted after it.
	const tracked = region !== undefined && session.context.review.tracking
	const atom = region !== undefined && region.atom >= 0

	// A table of the file kept as locked blocks cannot be recorded deleted.
	if (!options.supported || (tracked && !atom && (region.source || region.codeEnd < 0))) return undefined

	let range: { from: number; to: number; head: "title" | "join" | undefined; tail: "whole" | "open" | undefined } | undefined

	if (region !== undefined) {
		range = { from: region.replaceFrom, to: region.replaceTo, head: region.head ? "title" : undefined, tail: region.tail }

		if (tracked && !atom && range.head === undefined) range = { ...range, from: region.codeEnd, head: "join" }
		if (tracked && !atom && range.tail === undefined) range = { ...range, to: region.endAt, tail: "open" }
	}

	const host = pagedFieldHost(editor)
	const tr = session.state.tr
	let at = region?.from

	// A table inserted replaces the selection and may split a paragraph: its entries are the headings then around it.
	// With the text removed recorded as deleted (tracking), the document reads the same.
	if (region === undefined) {
		if (!tr.selection.empty) tr.deleteSelection()

		at = insertionPoint(tr)
	}

	if (at === undefined) return undefined

	const entries = tocEntries(host, session, options, region?.from ?? -1, region?.to ?? -1, region === undefined ? tr : undefined)
	const build = buildToc({
		session,
		host,
		instruction,
		entries,
		doc: tr.doc,
		pos: at,
		templates: region?.templates ?? new Map<number, number>(),
		markers: tracked ? NO_MARKERS : (region?.markers ?? NO_MARKERS),
		sectPr: tracked ? NO_SOURCE : (region?.sectPr ?? NO_SOURCE),
		taken: takenElsewhere(host.sessions, session),
		page: entry => headingPage(host, session, entry.from),
		head: range?.head,
		tail: range?.tail
	})

	const steps = tr.steps.length
	// The entries' numbers are those drawn before the insertion: headings it removed or split count otherwise then.
	const renumber = steps > 0 && entries.some(entry => entry.number !== "") && selectionCounts(session)

	if (range === undefined) tr.insert(at, build.paragraphs)
	else {
		// What the table keeps in its first and last paragraphs joins the entries there (see TocRegion). While
		// tracking, the last paragraph keeps its own properties (a rejection could not bring them back).
		const paragraphs = range.head === "title" ? [nodes.paragraph.create(), ...build.paragraphs] : [...build.paragraphs]
		const last = paragraphs[paragraphs.length - 1]

		if (tracked && range.tail === "open" && last !== undefined) {
			const kept = tr.doc.resolve(range.to).parent

			paragraphs[paragraphs.length - 1] = last.type.create(kept.attrs, last.content, kept.marks)
		}

		tr.replace(
			range.from,
			range.to,
			new Slice(Fragment.from(paragraphs), range.head === undefined ? 0 : 1, range.tail === "open" ? 1 : 0)
		)
	}

	addTocBookmarks(tr, build)

	// Inserted as the user's edit (a tracked insertion while tracking); replaced by the session's own step (a
	// table of the file may be locked blocks no edit may delete), or, while tracking, as the user's edit:
	// recorded deleted and inserted.
	const first = dispatchJoined(session, region === undefined ? tr.scrollIntoView() : tracked ? tr : markInternal(tr), joined)

	if (first === undefined) return undefined
	if (region === undefined) tocInserted(session)

	return refreshToc(editor, session, tr.mapping.slice(steps).map(at, -1), first, renumber ? { options, entries } : undefined)
}

// What the fields of `session`'s document read besides the story (fieldNeeds), for the whole document.
function storyNeeds(session: DocxEditorSession): { properties: boolean; counts: boolean; sources: boolean } {
	const needs = { properties: false, counts: false, sources: false }

	session.state.doc.descendants(node => {
		if (needs.properties && needs.counts && needs.sources) return false
		if (node.type !== nodes.field) return !node.isLeaf

		const own = fieldNeeds(parseFieldCode(node.attrs["instruction"] as string))

		needs.properties ||= own.properties
		needs.counts ||= own.counts
		needs.sources ||= own.sources

		return false
	})

	return needs
}

// The document's properties, the body's statistics and the bibliography sources, read when `needs` asks for them.
export interface FieldExtras {
	readonly properties?: DocumentProperties | undefined
	readonly counts?: FieldCounts | undefined
	readonly sources?: BibliographySources | undefined
}

interface ExtraNeeds {
	readonly properties: boolean
	readonly counts: boolean
	readonly sources: boolean
}

async function fieldExtras(editor: PagedEditor, needs: ExtraNeeds): Promise<FieldExtras> {
	const context = editor.body.session.context
	const [properties, counts, sources] = await Promise.all([
		needs.properties ? documentProperties(context.model.package) : undefined,
		needs.counts ? editor.bodyCount() : undefined,
		needs.sources ? documentSources(context) : undefined
	])

	return { properties, counts, sources }
}

// Field results of the selection (or the field at the caret), or of the whole story, brought up to date.
async function update(editor: PagedEditor, all: boolean): Promise<boolean> {
	const session = editor.session
	const needs = storyNeeds(session)
	// The properties and sources are read while layout settles; the statistics once it has (edits made meanwhile
	// counted).
	const [properties, sources] = await Promise.all([
		needs.properties ? documentProperties(session.context.model.package) : undefined,
		needs.sources ? documentSources(session.context) : undefined
	])

	await editor.whenSettled()

	const counts = needs.counts ? await editor.bodyCount() : undefined
	const stamp = updateStamp(session)

	if (session.readOnly || editor.session !== session || stamp === null) return false

	const state = session.state
	const caret = all ? undefined : fieldAtCaret(state)
	const regions = tocRegions(session)
	let from = all ? 0 : (caret?.pos ?? state.selection.from)
	let to = all ? state.doc.content.size : caret === undefined ? state.selection.to : caret.pos + caret.node.nodeSize

	// Anywhere in a table of contents (not on one of its fields), the table's page numbers, as Word's Update Table
	// offers first.
	if (caret === undefined)
		for (const region of regions)
			if (!region.source && region.from <= to && region.to >= from) {
				from = Math.min(from, region.from)
				to = Math.max(to, region.to)
			}

	// A table of the file kept as locked blocks stays as it is: Update Field updates page numbers only (Word's
	// Update Table offers that first), and its entries are bytes; Update Table rebuilds it.
	applyChanges(session, fieldChanges(pagedFieldHost(editor, { properties, counts, sources }), session, from, to, stamp), undefined)

	return true
}

async function updateToc(editor: PagedEditor, pagesOnly: boolean): Promise<boolean> {
	const session = editor.session

	await editor.whenSettled()

	const stamp = updateStamp(session)

	if (session.readOnly || editor.session !== session || stamp === null) return false

	const region = tocAt(session)

	if (region === undefined || !region.updatable) return false

	// Page numbers alone are the table's PAGEREF fields, updated in place (a table kept as locked blocks has
	// none the editor can reach: it stays as it is; one read as a single field has none).
	if (pagesOnly) {
		if (region.atom < 0) applyChanges(session, fieldChanges(pagedFieldHost(editor), session, region.from, region.to, stamp), undefined)

		return true
	}

	return (await placeToc(editor, session, region.instruction, region, undefined)) !== undefined
}

async function insertToc(editor: PagedEditor, instruction: string): Promise<boolean> {
	const session = editor.session

	await editor.whenSettled()

	if (session.readOnly || editor.session !== session || !inParagraph(session.state) || cutsToc(session)) return false

	return (await placeToc(editor, session, instruction, undefined, undefined)) !== undefined
}

// INDEX reads the pages its entries are on: after layout has caught up with the edits before it.
async function insertIndex(editor: PagedEditor): Promise<boolean> {
	const session = editor.session

	await editor.whenSettled()

	if (editor.session !== session) return false

	return insertField(editor, INDEX_FIELD_CODE)
}

// A new field at the selection, its result computed from the pages as they are (a field showing the document's
// properties, statistics or sources once they are read).
export function insertField(editor: PagedEditor, instruction: string, extras?: FieldExtras): boolean | Promise<boolean> {
	const session = editor.session
	const code = parseFieldCode(instruction)

	if (session.readOnly || !inParagraph(session.state) || code.type === "") return false

	if (extras === undefined) {
		const needs = fieldNeeds(code)
		const properties = loadedProperties(session.context.model.package)
		const sources = loadedSources(session.context)

		if (needs.counts || (needs.properties && properties === undefined) || (needs.sources && sources === undefined))
			return fieldExtras(editor, needs).then(read => editor.session === session && insertField(editor, instruction, read))

		if (needs.properties || needs.sources) return insertField(editor, instruction, { properties, sources })
	}

	if (code.type === "REF" || code.type === "PAGEREF" || code.type === "NOTEREF") {
		const name = code.args[0]?.toLowerCase() ?? ""
		const body = editor.body.session

		if (
			!bookmarkIndex(session.state.doc, session.story.part).byName.has(name) &&
			!bookmarkIndex(body.state.doc, body.story.part).byName.has(name)
		)
			return false
	}

	const field = nodes.field.create({
		src: NO_SOURCE,
		end: NO_SOURCE,
		simple: false,
		type: code.type,
		instruction: ` ${instruction.trim()} `,
		result: ""
	})
	// The field takes the formatting at the caret (its w:lang the language its result is in), as typed text does.
	const tr = session.formats.besideLink(session.state.tr).replaceSelectionWith(field, true)
	const pos = tr.selection.from - field.nodeSize
	const inserted = tr.doc.nodeAt(pos)

	if (inserted?.type !== nodes.field) return false

	const result = new FieldEvaluation(pagedFieldHost(editor, extras), session, session.context.identity.now(), tr.doc).result(
		inserted,
		pos
	)

	if (result !== undefined && result !== "") tr.setNodeAttribute(pos, "result", result)

	return session.dispatch(tr.scrollIntoView())
}

// A DATE or TIME code in the caret language: its short date (en-US "M/d/yyyy", de-DE "dd.MM.yyyy"), a 24-hour time
// outside English; other codes, and English times, as they are.
function caretCode(session: DocxEditorSession, instruction: string): string {
	const type = fieldCodeType(instruction)

	if (type !== "DATE" && type !== "TIME") return instruction

	const language = selectionLanguage(session)

	if (type === "DATE") return ` DATE \\@ "${numericDatePicture(language)}" `

	return englishLanguage(language) ? instruction : TIME_24_FIELD_CODE
}

// insert.date as text: what a DATE field with the picture shows at the caret now (its language the caret's),
// typed there with the caret's formatting (a tracked insertion while tracking).
function insertDateText(editor: PagedEditor, format: string): boolean {
	const session = editor.session

	if (session.readOnly || !inParagraph(session.state)) return false

	const field = nodes.field.create({ src: NO_SOURCE, end: NO_SOURCE, type: "DATE", instruction: ` DATE \\@ "${format}" ` })
	const probe = session.formats.besideLink(session.state.tr).replaceSelectionWith(field, true)
	const pos = probe.selection.from - field.nodeSize
	const inserted = probe.doc.nodeAt(pos)
	// Evaluated as inserted: with the caret's formatting, its w:lang the language the date is in.
	const text =
		inserted?.type === nodes.field
			? new FieldEvaluation(pagedFieldHost(editor), session, session.context.identity.now(), probe.doc).result(inserted, pos)
			: undefined

	return (
		text !== undefined &&
		text !== "" &&
		session.dispatch(session.formats.besideLink(session.state.tr).insertText(text).scrollIntoView())
	)
}

// Whether Unlink Fields turns `node` into text: not a field deleted while tracking, nor a legacy check box or
// drop-down (what they show is their form data, not a result).
function unlinkable(node: Node): boolean {
	const type = node.attrs["type"] as string

	return node.type === nodes.field && !isDeleted(node) && type !== "FORMCHECKBOX" && type !== "FORMDROPDOWN"
}

// The fields Unlink Fields takes: those of the selection, else the one at the caret.
function fieldsToUnlink(state: EditorState): { node: Node; pos: number }[] {
	const out: { node: Node; pos: number }[] = []

	if (state.selection.empty || state.selection instanceof NodeSelection) {
		const caret = fieldAtCaret(state)

		if (caret !== undefined && unlinkable(caret.node)) out.push(caret)

		return out
	}

	state.doc.nodesBetween(state.selection.from, state.selection.to, (node, pos) => {
		if (unlinkable(node)) out.push({ node, pos })

		return !node.isLeaf
	})

	return out
}

// The kinds of fields the pages show with a value of their own that an update computes too.
const LIVE_KINDS: ReadonlySet<FieldKind> = new Set<FieldKind>([
	FieldKind.PAGE,
	FieldKind.NUMPAGES,
	FieldKind.SECTIONPAGES,
	FieldKind.DATE,
	FieldKind.TIME
])

// Whether the pages show a value of their own for field `node` of the story edited, not its stored result (a locked
// date's), and it is known: a page count once they reached the document's end.
function live(editor: PagedEditor, node: Node): boolean {
	const part = editor.session.story.part
	const src = node.attrs["src"] as number
	// The begin character is the first item of the field's first run.
	const begin = src === NO_SOURCE ? -1 : part.kinds[src] === Item.FieldSimple ? src : src + 1
	const kind = fieldInfo(node.attrs["instruction"] as string, part, begin).kind

	return LIVE_KINDS.has(kind) && (editor.complete || (kind !== FieldKind.NUMPAGES && kind !== FieldKind.SECTIONPAGES))
}

// What is shown for each of `fields`: on the pages a live one's value, its stored result where they have not laid it
// out or, for a page count, not reached the document's end yet; while paged layout is suspended the stored result, as
// the surface shown then.
function shownResults(editor: PagedEditor, fields: readonly { readonly node: Node; readonly pos: number }[]): string[] {
	const session = editor.session
	const stored = (node: Node): string => node.attrs["result"] as string

	if (editor.suspended) return fields.map(({ node }) => stored(node))

	const host = pagedFieldHost(editor)
	const evaluation = new FieldEvaluation(host, session, editor.layout.date)

	return readPages(host, () =>
		fields.map(({ node, pos }) => (live(editor, node) ? evaluation.result(node, pos) : undefined) ?? stored(node))
	)
}

// A field showing `result` as inline content with the field's marks: tabs and line breaks as their nodes.
function resultContent(node: Node, result: string): Node[] {
	const text = shownFieldText(result, node.attrs["instruction"] as string)
	const out: Node[] = []
	let start = 0

	for (let k = 0; k <= text.length; k++) {
		const code = k < text.length ? text.charCodeAt(k) : -1

		if (code !== -1 && code !== 0x09 && code !== 0x0a) continue
		if (k > start) out.push(docxSchema.text(text.slice(start, k), node.marks))
		if (code === 0x09) out.push(nodes.tab.create(null, null, node.marks))
		else if (code === 0x0a) out.push(nodes.break.create({ type: "textWrapping" }, null, node.marks))

		start = k + 1
	}

	return out
}

// Unlink Fields (Ctrl+Shift+F9): each field replaced by the result it shows as text with the field's formatting, as
// the user's edit (while tracking, the field deleted and its result inserted).
function unlinkFields(editor: PagedEditor): boolean {
	const session = editor.session
	const targets = fieldsToUnlink(session.state)

	if (targets.length === 0) return false

	const results = shownResults(editor, targets)
	const tr = session.state.tr

	for (let k = targets.length - 1; k >= 0; k--) {
		const { node, pos } = targets[k] as { node: Node; pos: number }

		tr.replaceWith(pos, pos + node.nodeSize, resultContent(node, results[k] as string))
	}

	return session.dispatch(tr.scrollIntoView())
}

const insertable = (context: DocumentCommandContext): boolean => writable(context) && inParagraph(context.session.state)
// A table of contents lists the body's headings, or captions.
const tocInsertable = (context: DocumentCommandContext): boolean =>
	insertable(context) && !context.editor.suspended && context.session === context.editor.body.session && !cutsToc(context.session)
// Updates read the laid-out pages and wait for layout to catch up: none while paged layout is suspended (another
// surface shows the document), where they would wait until it resumes.
const updatable = (context: DocumentCommandContext): boolean => writable(context) && !context.editor.suspended

const document: DocumentHandlers = {
	"view.fieldCodes": {
		enabled: () => true,
		run: context => context.editor.setFieldCodes(!context.editor.fieldCodes)
	},
	"view.formattingMarks": {
		enabled: () => true,
		run: context => context.editor.setFormattingMarks(!context.editor.formattingMarks)
	},
	"view.fieldCode": {
		enabled: context => {
			const state = context.session.state

			return !state.selection.empty || fieldAtCaret(state) !== undefined || onToc(state)
		},
		run: context => {
			const { fields, from, to } = fieldsToSwitch(context.session)

			return context.editor.toggleFieldCodes(fields, { from, to })
		}
	},
	"field.update": {
		enabled: context => {
			const state = context.session.state

			return updatable(context) && (!state.selection.empty || fieldAtCaret(state) !== undefined || onToc(state, true))
		},
		run: context => update(context.editor, false)
	},
	"field.updateAll": {
		enabled: updatable,
		run: context => update(context.editor, true)
	},
	"field.unlink": {
		// As Update Field's: any selection (not walked for each snapshot), or a field at the caret.
		enabled: context => {
			const state = context.session.state
			const selection = state.selection

			if (!writable(context)) return false
			if (!selection.empty && !(selection instanceof NodeSelection)) return true

			const caret = fieldAtCaret(state)

			return caret !== undefined && unlinkable(caret.node)
		},
		run: context => unlinkFields(context.editor)
	},
	"toc.insert": {
		enabled: tocInsertable,
		run: (context, command) => insertToc(context.editor, tocInstruction(command.levels, command.hyperlinks))
	},
	"toc.insertFigures": {
		enabled: tocInsertable,
		run: (context, command) => insertToc(context.editor, figuresInstruction(command.label, command.hyperlinks))
	},
	// Word's default index: a heading per letter. Its entries are the body's: inserted there alone.
	"index.insert": {
		enabled: context => insertable(context) && !context.editor.suspended && context.session === context.editor.body.session,
		run: context => insertIndex(context.editor)
	},
	"toc.update": {
		enabled: context => updatable(context) && hasToc(context.session),
		run: (context, command) => updateToc(context.editor, command.pagesOnly)
	},
	"insert.pageNumber": {
		enabled: insertable,
		run: context => insertField(context.editor, "PAGE \\* MERGEFORMAT")
	},
	"insert.pageCount": {
		enabled: insertable,
		run: context => insertField(context.editor, "NUMPAGES \\* MERGEFORMAT")
	},
	"insert.date": {
		enabled: insertable,
		run: (context, command) =>
			command.field === false
				? insertDateText(context.editor, command.format)
				: insertField(context.editor, `DATE \\@ "${command.format}"`)
	},
	"insert.field": {
		enabled: insertable,
		run: (context, command) =>
			insertField(
				context.editor,
				command.caretLanguage === true ? caretCode(context.editor.session, command.instruction) : command.instruction
			)
	},
	"bookmark.add": {
		enabled: context => writable(context) && canAddBookmark(context.session),
		run: (context, command) => addBookmark(context.session, context.editor.sessions, command.name)
	},
	"bookmark.delete": {
		enabled: context => bookmarksWritable(context, "bookmark.delete"),
		run: (context, command) => {
			const session = bookmarkSession(context.editor, command.name, deletable)

			return session !== undefined && deleteBookmark(session, command.name)
		}
	},
	"bookmark.rename": {
		enabled: context => bookmarksWritable(context, "bookmark.rename"),
		run: (context, command) => {
			const session = bookmarkSession(context.editor, command.name, renamable)

			return session !== undefined && renameBookmark(session, context.editor.sessions, command.name, command.to)
		}
	}
}

export const FIELD_HANDLERS: FeatureHandlers = { document }
