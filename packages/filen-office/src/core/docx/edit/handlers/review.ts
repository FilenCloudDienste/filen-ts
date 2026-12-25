import type { Node } from "prosemirror-model"
import { Selection, TextSelection } from "prosemirror-state"
import { partHasTrackedEquations } from "../../math/edit"
import type { PagedEditor } from "../../paged/editor"
import { reviewEntryFilter } from "../../review/stamps"
import { equationTracked } from "../../layout/objects"
import { sourceControl } from "../../forms/controls"
import { allRevisionMarks, revisionShown } from "../../layout/styles"
import { Item, RevisionView, SdtLevel, type DocxModel, type Story, type StoryPart } from "../../model/index"
import { drawingEdit } from "../../objects/edit"
import {
	movedChange,
	rememberMovedChange,
	resolveChanges,
	reviewIndexWanted,
	storyReviewIndex,
	wantReviewIndex,
	type ReviewScope
} from "../../review/accept"
import { compareTransaction, documentReadsAs } from "../../review/compare"
import { ReviewKind, anonymousChangeId, blockRevisionsOf, type ReviewEntry } from "../../review/index"
import { trackTransaction } from "../../review/track"
import type { DocxMarkupView } from "../commands/review"
import type { DocxEditContext } from "../context"
import { readOnlyReasons } from "../readOnly"
import type { DocumentCommandContext, DocumentCommandHandler, DocxTransactionTransformer, FeatureHandlers } from "../registry"
import { docxSchema } from "../schema"
import type { DocxEditorSession } from "../session"

// Tracked changes: recording (the transformer), the track switch, accept and reject (at the selection, by id,
// all), moving between changes, and the markup view.

const nodes = docxSchema.nodes

const VIEWS: Readonly<Record<DocxMarkupView, RevisionView>> = {
	all: RevisionView.Markup,
	simple: RevisionView.Final,
	none: RevisionView.Final,
	original: RevisionView.Original
}

function revisionCount(session: DocxEditorSession): number {
	return reviewIndexWanted(session) ? storyReviewIndex(session).revisionCount : 0
}

// The context changed outside a transaction (tracking switched): every session makes its snapshot again.
function refresh(editor: PagedEditor): void {
	for (const session of editor.sessions) session.invalidate()
}

// The stories (by index) of a part whose source has tracked changes (inside its equations too), not counting those of
// the text boxes in them: read once per part.
const changedStoriesOf = new WeakMap<StoryPart, readonly number[]>()

function changedStoriesIn(model: DocxModel, part: StoryPart): readonly number[] {
	let found = changedStoriesOf.get(part)

	if (found !== undefined) return found

	const out = new Set<number>()
	// The innermost story around a change: a text box, not the story holding it.
	const add = (item: number): void => {
		for (let at = item; at >= 0; at = part.parent(at)) {
			const story = model.storyOf(part, at)

			if (story !== undefined) {
				out.add(story.index)

				break
			}
		}
	}

	for (const item of part.revisions.item) add(item)

	// Tracked changes inside an equation are in no revision table.
	if (partHasTrackedEquations(part)) {
		part.kinds.forEach((kind, item) => {
			if ((kind === Item.Math || kind === Item.MathParagraph) && equationTracked(part, item)) add(item)
		})
	}

	found = [...out]
	changedStoriesOf.set(part, found)

	return found
}

// The stories whose source has tracked changes: the document's, and those of the copies of headers, footers and
// notes the editor added.
function changedStories(editor: PagedEditor): readonly number[] {
	const context = editor.body.session.context
	const model = editor.edits.model
	const out: number[] = []

	for (const part of context.model.parts) if (part !== undefined) out.push(...changedStoriesIn(model, part))

	for (const story of context.newStories.keys()) {
		// Without a source, every change is the session's.
		const part = story.item < 0 ? undefined : model.parts[story.part]

		if (part !== undefined) out.push(...changedStoriesIn(model, part))
	}

	return out
}

// How a story's document holds a text box: not at all (its drawing was deleted), or in a locked block (view-only).
type Held = "gone" | "locked" | "held"

// Per text box, how each node of the document holding it holds it: an edit shares the nodes it leaves as they are,
// so only those it changed are looked through again.
const heldIn = new WeakMap<Story, WeakMap<Node, Held>>()

// Whether a node without content (an atom or locked block, kept as its source) holds item `item` of `part`.
function keeps(node: Node, part: StoryPart, item: number): boolean {
	const src = node.attrs["src"] as number | undefined

	if (src === undefined) return false
	// A field ends at a run of its own.
	if (src >= 0) return item >= src && item < part.end(node.type === nodes.field ? (node.attrs["end"] as number) : src)

	const edit = node.type === nodes.drawing ? drawingEdit(node) : null

	if (edit?.group !== undefined) return edit.group.some(member => keeps(member, part, item))
	if (edit?.member === undefined || edit.part !== part.index) return false

	const document = part.document
	const at = document.start(part.node(item))

	return at >= document.start(edit.member) && at < document.end(edit.member)
}

function holding(node: Node, part: StoryPart, item: number, known: WeakMap<Node, Held>): Held {
	if (node.isLeaf) return !keeps(node, part, item) ? "gone" : node.type === nodes.locked_block ? "locked" : "held"

	let held = known.get(node)

	if (held === undefined) {
		held = "gone"

		for (let k = 0; k < node.childCount && held === "gone"; k++) held = holding(node.child(k), part, item, known)

		known.set(node, held)
	}

	return held
}

// Whether a text box's source stands in a content control around blocks whose content is locked (its document then holds it in a locked
// block): read once per box.
const lockedSource = new WeakMap<Story, boolean>()

function sourceLocked(part: StoryPart, box: Story, holder: Story | undefined): boolean {
	let found = lockedSource.get(box)

	if (found === undefined) {
		found = false

		for (let at = part.parent(box.item); at >= 0 && at !== holder?.item && !found; at = part.parent(at)) {
			if (part.kinds[at] !== Item.Sdt || part.sdtLevel(part.aux[at] ?? -1) === SdtLevel.Run) continue

			const { lock } = sourceControl(part, at)

			found = lock === "contentLocked" || lock === "sdtContentLocked"
		}

		lockedSource.set(box, found)
	}

	return found
}

// How the documents of the stories around text box `box` hold it as they stand (one without a session: as its
// source does, but for blocks locked for another reason than a content control, which only its document knows).
function heldNow(editor: PagedEditor, box: Story): Held {
	const model = editor.edits.model
	const part = model.parts[box.part]
	let out: Held = "held"
	let at: Story | undefined = box

	if (part === undefined) return "gone"

	while (at?.kind === "textbox") {
		const holder: number = at.parent
		const session = editor.sessions.find(entry => entry.story.story.index === holder)

		if (session !== undefined) {
			let known = heldIn.get(at)

			if (known === undefined) {
				known = new WeakMap()
				heldIn.set(at, known)
			}

			const held = holding(session.state.doc, part, at.item, known)

			if (held === "gone") return held
			if (held === "locked") out = held
		} else if (sourceLocked(part, at, model.stories[holder])) out = "locked"

		at = model.stories[holder]
	}

	return out
}

// Whether the changes a session indexes are still in the document: those of a deleted text box are not.
function standing(editor: PagedEditor, session: DocxEditorSession): boolean {
	const story = session.story.story

	return story.kind !== "textbox" || heldNow(editor, story) !== "gone"
}

// Whether a text box opens view-only whatever its holder's document is (its branches decide): read once per box.
const viewOnly = new WeakMap<Story, boolean>()

function opensViewOnly(context: DocxEditContext, box: Story, part: StoryPart | undefined): boolean {
	let found = viewOnly.get(box)

	if (found === undefined) {
		found = readOnlyReasons(context, box, false, part).length > context.gate.length
		viewOnly.set(box, found)
	}

	return found
}

// Whether the changes in the source of a story without a session are still in the document (`editable`: and may be
// resolved): a text box may be deleted or view-only.
function sourceChangesCount(editor: PagedEditor, index: number, editable: boolean): boolean {
	const context = editor.body.session.context
	const model = editor.edits.model
	const story = model.stories[index]

	if (story?.kind !== "textbox") return story !== undefined
	// Known without the holder's document, which is another one after each edit.
	if (editable && opensViewOnly(context, story, model.parts[story.part])) return false

	const held = heldNow(editor, story)

	return held !== "gone" && !(editable && held === "locked")
}

// Whether the document has changes (`editable`: in stories that may be edited): a session's index counts its story
// (resolved ones are gone), the source counts stories no session indexes.
function hasChanges(editor: PagedEditor, editable: boolean): boolean {
	const indexed = new Set<number>()

	for (const session of editor.sessions) {
		if (!editable || !session.readOnly) {
			if (!reviewIndexWanted(session)) continue
			if (storyReviewIndex(session).revisionCount > 0 && standing(editor, session)) return true
		}

		indexed.add(session.story.story.index)
	}

	return changedStories(editor).some(index => !indexed.has(index) && sourceChangesCount(editor, index, editable))
}

// Every editable session whose changes are in the document: those the editor has, and the stories whose source has
// changes.
function sessionsWithChanges(editor: PagedEditor): DocxEditorSession[] {
	const out = editor.sessions.filter(session => !session.readOnly && standing(editor, session))
	const opened = new Set(editor.sessions.map(session => session.story.story.index))

	for (const index of changedStories(editor)) {
		if (opened.has(index) || !sourceChangesCount(editor, index, true)) continue

		const session = editor.storySession(index)

		if (session !== undefined && !session.readOnly) out.push(session)
	}

	return out
}

// The changes Show Markup shows (the editor's revision marks): undefined when it shows them all.
type ChangeShown = (session: DocxEditorSession, entry: ReviewEntry) => boolean

// `whole`: a change several reviewers stand for is shown while all of them are (what resolves it resolves each one's),
// else while the one its balloon names is.
function shownChanges(editor: PagedEditor, whole: boolean): ChangeShown | undefined {
	const marks = editor.revisionMarks

	if (allRevisionMarks(marks)) return undefined

	return (session, entry) => {
		const { formatting, authors } = reviewEntryFilter(session, entry)

		return whole ? authors.every(author => revisionShown(marks, formatting, author)) : revisionShown(marks, formatting, authors[0])
	}
}

// The ids of a story's changes that `shown` shows: none of which a piece is hidden (pieces of one id, a paragraph
// mark's change and its properties' change, are resolved together).
function shownIds(session: DocxEditorSession, shown: ChangeShown): Set<string> {
	const ids = new Set<string>()
	const hidden = new Set<string>()

	for (const entry of storyReviewIndex(session).entries()) {
		if (entry.kind <= ReviewKind.COMMENT_REFERENCE || hidden.has(entry.id)) continue

		if (shown(session, entry)) ids.add(entry.id)
		else hidden.add(entry.id)
	}

	for (const id of hidden) ids.delete(id)

	return ids
}

// `shown`: only the changes it shows (Word's Accept All Changes Shown).
function resolve(sessions: readonly DocxEditorSession[], scope: ReviewScope, accept: boolean, shown?: ChangeShown): boolean {
	let done = false

	for (const session of sessions) {
		if (!reviewIndexWanted(session)) continue

		let wanted = scope

		if (shown !== undefined) {
			const ids = shownIds(session, shown)

			if (ids.size === 0) continue

			wanted = { ids }
		}

		const outcome = resolveChanges(session, storyReviewIndex(session), wanted, accept)

		if (outcome.tr !== null && session.dispatch(outcome.tr)) done = true
	}

	return done
}

// The revisions (RevisionFlag bits) of the paragraph marks, rows and cells change `id` stands for.
function blockRevisions(session: DocxEditorSession, id: string): number {
	const doc = session.state.doc
	let out = 0

	for (const [from] of storyReviewIndex(session).changeRanges(id))
		if (from <= doc.content.size) out |= blockRevisionsOf(doc.resolve(from).parent, id)

	return out
}

const resolveOne = <T extends "review.accept" | "review.reject">(accept: boolean): DocumentCommandHandler<T> => ({
	enabled: context => revisionCount(context.session) > 0,
	run(context, command) {
		const session = context.session
		const selection = session.state.selection
		const { id, next } = command as { readonly id?: string; readonly next?: boolean }
		// Without an id: the change a move selected (others can be at the same place, or inside it), else those selected.
		const moved = id === undefined ? movedChange(session) : undefined
		const one = moved === undefined || anonymousChangeId(moved) ? id : moved
		const scope: ReviewScope = one !== undefined ? { id: one } : { from: selection.from, to: selection.to }
		const resolved =
			next === true && id === undefined && one !== undefined
				? {
						id: one,
						from: storyReviewIndex(session).changeRanges(one)[0]?.[0] ?? selection.from,
						revisions: blockRevisions(session, one)
					}
				: undefined

		if (!resolve([session], scope, accept)) return false
		// The resolved change is gone: the next one after where it was (none left: done all the same).
		if (next === true) step(context, true, resolved)

		return true
	}
})

const resolveAll = <T extends "review.acceptAll" | "review.rejectAll">(accept: boolean): DocumentCommandHandler<T> => ({
	enabled: context => hasChanges(context.editor, true),
	run(context) {
		const editor = context.editor
		const sessions = sessionsWithChanges(editor)
		const shown = shownChanges(editor, true)

		// One undo step, however many stories it changes.
		return editor.groupHistory(() => resolve(sessions, { all: true }, accept, shown))
	}
})

interface Change {
	readonly session: DocxEditorSession
	// The story's place in the order (the body first, then by story index), as comment navigation ranks.
	readonly rank: number
	readonly id: string
	readonly from: number
	readonly to: number
}

function rankOf(editor: PagedEditor, session: DocxEditorSession): number {
	return session === editor.body.session ? -1 : session.story.story.index
}

// The sessions a move can enter (the body and stories on the pages), with those of stories whose source has
// changes made: in the order of their ranks.
function navigableSessions(editor: PagedEditor): DocxEditorSession[] {
	const body = editor.body.session
	const sessions = editor.sessions
	const out = sessions.filter(
		session => session === body || (standing(editor, session) && editor.storyOnPages(session.story.story.index) !== undefined)
	)
	const opened = new Set(sessions.map(session => session.story.story.index))

	for (const index of changedStories(editor)) {
		if (opened.has(index) || !sourceChangesCount(editor, index, false)) continue

		const story = editor.storyOnPages(index)

		if (story !== undefined) out.push(story.session)
	}

	return out.sort((a, b) => rankOf(editor, a) - rankOf(editor, b))
}

// Session `session`'s changes (those `shown` shows), whole (from the first piece to the last), in the order of their
// first pieces (one inside another's span, as a paragraph's property change inside a deletion across paragraphs,
// after it).
function storyChanges(editor: PagedEditor, session: DocxEditorSession, out: Change[], shown: ChangeShown | undefined): void {
	const spans = new Map<string, { from: number; to: number }>()

	for (const entry of storyReviewIndex(session).entries()) {
		if (entry.kind <= ReviewKind.COMMENT_REFERENCE || (shown !== undefined && !shown(session, entry))) continue

		const span = spans.get(entry.id)

		if (span === undefined) spans.set(entry.id, { from: entry.from, to: entry.to })
		else {
			span.from = Math.min(span.from, entry.from)
			span.to = Math.max(span.to, entry.to)
		}
	}

	const rank = rankOf(editor, session)
	const sorted = [...spans].sort((a, b) => a[1].from - b[1].from || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))

	for (const [id, span] of sorted) out.push({ session, rank, id, from: span.from, to: span.to })
}

// The change at session `session`'s selection: the one a move selected, or the narrowest the caret is inside.
function currentChange(session: DocxEditorSession, changes: readonly Change[]): string | undefined {
	const last = movedChange(session)

	if (last !== undefined && changes.some(change => change.session === session && change.id === last)) return last

	const { from, to } = session.state.selection
	const here = storyReviewIndex(session).changeAt(from)

	return here !== undefined && (from < to || (here.from < from && Math.max(here.to, here.from + 1) > from)) ? here.id : undefined
}

// Selects change `change` whole, in its story (entered first).
function selectChange(editor: PagedEditor, change: Change): boolean {
	const session = change.session

	if (session !== editor.session && !editor.enterStory(session.story.story.index, -1)) return false

	const state = session.state
	const doc = state.doc
	const size = doc.content.size
	const start = Math.min(size, change.from)
	const end = Math.min(size, change.to)
	const $from = doc.resolve(start)
	// A paragraph mark's entry ends past its paragraph.
	const stop = doc.resolve(end).parent.inlineContent || end === start ? end : end - 1
	const selection =
		$from.parent.inlineContent && doc.resolve(stop).parent.inlineContent
			? TextSelection.create(doc, start, stop)
			: Selection.near($from)
	const tr = state.tr.setSelection(selection).scrollIntoView()

	rememberMovedChange(session, tr.doc, tr.selection, change.id)

	return session.dispatch(tr)
}

// Selects the next (previous) change of the document Show Markup shows, across stories (the body, then the other
// stories on the pages by index); past the last (first) one, the first (last) again. The change at the selection
// is skipped. `resolved`: the change just resolved, where it started and its blocks' revisions, to go on from there: the
// first of the others, one left under the same id (an insertion below a deletion) included.
function step(
	context: DocumentCommandContext,
	forward: boolean,
	resolved?: { readonly id: string; readonly from: number; readonly revisions: number }
): boolean {
	const editor = context.editor
	const active = context.session
	const changes: Change[] = []
	const shown = shownChanges(editor, false)
	let activeIndexed = false

	for (const session of navigableSessions(editor)) {
		if (!reviewIndexWanted(session)) continue
		if (session === active) activeIndexed = true

		storyChanges(editor, session, changes, shown)
	}

	if (changes.length === 0) return false

	const current = activeIndexed && resolved === undefined ? currentChange(active, changes) : undefined
	const at = current === undefined ? -1 : changes.findIndex(change => change.session === active && change.id === current)
	let next: number

	if (at >= 0) next = (at + (forward ? 1 : -1) + changes.length) % changes.length
	else {
		const here = rankOf(editor, active)
		const { from, to } = active.state.selection
		const after = resolved === undefined ? to : Math.min(from, resolved.from)
		// Left as it was where it could not be resolved.
		const passed = resolved !== undefined && blockRevisions(active, resolved.id) === resolved.revisions ? resolved.id : undefined

		next = forward
			? changes.findIndex(change => change.rank > here || (change.rank === here && change.from >= after && change.id !== passed))
			: changes.findLastIndex(change => change.rank < here || (change.rank === here && change.from < from))

		if (next < 0) next = forward ? 0 : changes.length - 1
	}

	const target = changes[next]

	return target !== undefined && selectChange(editor, target)
}

const move = <T extends "review.next" | "review.prev">(forward: boolean): DocumentCommandHandler<T> => ({
	enabled: context => hasChanges(context.editor, false),
	run: context => step(context, forward)
})

export const REVIEW_HANDLERS: FeatureHandlers = {
	document: {
		"review.track": {
			enabled: () => true,
			run(context, command) {
				const review = context.context.review
				const on = command.on ?? !review.tracking

				// Recording names its author (the app asks for it first).
				if (on && (context.context.identity.author ?? "") === "") return false
				if (review.tracking === on) return true

				review.tracking = on

				if (on) for (const session of context.editor.sessions) wantReviewIndex(session)

				refresh(context.editor)

				return true
			}
		},
		"review.accept": resolveOne(true),
		"review.reject": resolveOne(false),
		"review.acceptAll": resolveAll(true),
		"review.rejectAll": resolveAll(false),
		"review.next": move(true),
		"review.prev": move(false),
		// Recorded with tracking on whatever the switch says (Word's Compare shows every difference as a change),
		// the switch as it was after.
		"review.compare": {
			enabled: context => !context.editor.body.session.readOnly,
			run(context, command) {
				const session = context.editor.body.session

				if (session.readOnly || (context.context.identity.author ?? "") === "") return false

				const tr = compareTransaction(session, command.paragraphs)

				// Nothing to change: done when the texts are the same, refused when every difference is in what compare
				// keeps, or when the differences are too many to build.
				if (tr === null) return documentReadsAs(session, command.paragraphs)
				if (tr === "tooLarge") return false

				const review = context.context.review
				const tracking = review.tracking

				review.tracking = true

				try {
					return session.dispatch(tr)
				} finally {
					review.tracking = tracking

					if (!tracking) refresh(context.editor)
				}
			}
		},
		"view.markup": {
			enabled: () => true,
			run(context, command) {
				context.editor.setView(VIEWS[command.mode])

				return true
			}
		}
	}
}

// Records edits as tracked changes while the document's review.tracking is on.
export const REVIEW_TRANSFORMER: DocxTransactionTransformer | null = trackTransaction
