import { appendAll, spliceAll } from "../../arrays"
import { Fragment, type Mark, type MarkType, type Node } from "prosemirror-model"
import { closeHistory } from "prosemirror-history"
import type { EditorState, Transaction } from "prosemirror-state"
import type { DocxEditContext } from "../edit/context"
import {
	cellOverrides,
	ownItem,
	rowOverrides,
	sourceChanges,
	tableMap,
	tableOverrides,
	type CellOverrides,
	type RowOverrides
} from "../edit/tables/map"
import {
	canRemoveCells,
	clearCellRevision,
	clearRowRevision,
	removeCells,
	removeRows,
	resolveTableChanges,
	type TableChangeItem
} from "../edit/tables/ops"
import type { PropsStore } from "../props/index"
import { formattingMarks } from "../edit/formatting"
import { markInternal, markerKeysOf, reinsert } from "../edit/invariants/core"
import {
	NO_MARKERS,
	NO_SOURCE,
	docxSchema,
	markerNodeAttrs,
	paragraphAttrsOf,
	survivorsOf,
	tableEdge,
	type MarkerAttrs,
	type MarkerList
} from "../edit/schema"
import type { DocxEditorSession } from "../edit/session"
import { Ns } from "../model/namespaces"
import { partReader } from "../model/reader"
import type { Slicing } from "../../slicing"
import type { XmlDocument } from "../../xml/index"
import { Item, Revision, RevisionFlag, type Section, type StoryPart } from "../model/index"
import {
	ReviewKind,
	anonymousChangeId,
	prepareReviewIndex,
	reviewIndexKept,
	revisionMarkId,
	wantReviewIndex,
	type ReviewEntry,
	type ReviewIndex
} from "./index"
import { bodySections, keepShown, resolveSectionChanges, sectionStates } from "../stories/sections"
import { fieldUpdateOf, resolvedFieldUpdate } from "../fields/evaluate"
import { SOURCE, equationChanges, equationFault, partHasTrackedEquations, resolvedEquation } from "../math/edit"
import {
	MARK_FLAGS,
	markable,
	paragraphChange,
	propertyMarks,
	setParagraphChange,
	withParagraphChange,
	type ParagraphAttrs,
	type ParagraphChange,
	type RevisionStamp
} from "./track"

// Accepting and rejecting tracked changes, as one internal transaction of the story (one undo step): an
// accepted insertion or rejected deletion keeps its content and loses the mark, an accepted deletion or
// rejected insertion removes its content (range markers and comment anchors in it stay), a formatting or
// paragraph property change keeps (accept) or restores (reject) the properties, an inserted or deleted
// paragraph mark stays or joins its paragraph with the next one (a body section break goes with its mark: the
// sections combine as when it is deleted). Moves go as pairs with their range markers.
// Rows and cells inserted or deleted go or stay the same way; a property change of a table, row or cell (the
// editor's record, or the source's w:tblPrChange, w:tblGridChange, w:trPrChange, w:tblPrExChange, w:tcPrChange
// and w:cellMerge) keeps or restores the properties. Changes inside locked blocks, property changes of numbering
// and of sections outside the body, structure a rejection cannot restore (a grid the rows no longer fit) and
// paragraph marks that cannot join (no paragraph after) are skipped and counted.

const nodes = docxSchema.nodes
const marks = docxSchema.marks

// What to resolve: every change of the story, those overlapping a range (an empty range: the change at that
// position), or those with an id (as the review index has it).
// `ids`: the changes with those ids (Accept All Changes Shown: what the markup shows), in one transaction.
export type ReviewScope =
	| { readonly all: true }
	| { readonly from: number; readonly to: number }
	| { readonly id: string }
	| { readonly ids: ReadonlySet<string> }

// Which changes a walk resolves: every one (undefined), the one with an id, or those with the ids of a set.
type ChangeIds = string | ReadonlySet<string> | undefined

function chosen(ids: ChangeIds, id: string): boolean {
	return ids === undefined || (typeof ids === "string" ? ids === id : ids.has(id))
}

export interface ReviewOutcome {
	readonly tr: Transaction | null
	// Changes resolved, and those left as they are (inside locked blocks, property changes of sections, cells a
	// vertical merge holds, table structure a rejection cannot restore, marks that cannot join).
	readonly resolved: number
	readonly skipped: number
}

const INSERTED: ReadonlySet<MarkType> = new Set([marks.insertion, marks.move_to])
const DELETED: ReadonlySet<MarkType> = new Set([marks.deletion, marks.move_from])
const MOVE_MARKERS: ReadonlySet<string> = new Set(["moveFromRangeStart", "moveFromRangeEnd", "moveToRangeStart", "moveToRangeEnd"])

// What a resolution takes: the changes chosen inside the ranges of its scope, the ranges of the moves that go with
// them (both sides), and the range markers of those (by kind and id; undefined: every one).
interface Resolution {
	readonly id: ChangeIds
	readonly ranges: readonly (readonly [number, number])[]
	readonly moves: readonly (readonly [number, number])[]
	readonly markers: ReadonlySet<string> | undefined
}

const EVERYTHING: Resolution = { id: undefined, ranges: [[0, Infinity]], moves: [], markers: undefined }

// Which paragraphs, joined with the next one, give the joined one their page break or lack of one (it keeps the next
// one's otherwise), by position.
interface PageBreaks {
	readonly own: Set<number>
	// Empty ones that start a page: theirs passes on unless the paragraph before them goes too, where the break stood.
	readonly empty: Set<number>
	// Where the joined paragraphs end.
	readonly ends: Set<number>
}

interface Plan {
	readonly resolution: Resolution
	readonly removeMarks: { from: number; to: number; mark: Mark }[]
	readonly addMarks: { from: number; to: number; mark: Mark }[]
	readonly deletes: [number, number][]
	readonly attrs: { pos: number; name: string; value: unknown }[]
	readonly changes: { pos: number; change: ParagraphChange }[]
	// Paragraphs (by position) to join with the next one.
	readonly joins: number[]
	// Move range markers to take out: inline ones by position, listed ones by holder.
	readonly markers: number[]
	readonly lists: { pos: number; name: string; list: MarkerList }[]
	// Table rows (by the table's position and the row's index) whose tracked insertion or deletion goes:
	// cleared (the row stays) or removed.
	readonly rows: { table: number; row: number; flag: number; remove: boolean }[]
	// The same for cells (by their index in the row).
	readonly cells: { table: number; row: number; index: number; flag: number; remove: boolean; key: string }[]
	// Property changes of tables, rows and cells (by the table's position).
	readonly tables: { table: number; item: TableChangeItem; key: string }[]
	// What outlives the content it is in (range markers, comment anchors), and the markers before paragraphs
	// joined to the one before them: comments all of whose anchors are among them go (accepting a deletion).
	// `inside`: taken itself, or between content that goes, not only beside it.
	readonly outliving: { from: number; to: number; markers: MarkerList; inside: boolean }[]
	readonly joined: MarkerAttrs[]
	readonly dropped: Set<string>
	// The body's section breaks by their paragraph's position (and the index of the section each ends), and
	// those whose paragraph mark goes, which take the break with them.
	readonly sectionEnds: ReadonlyMap<number, number>
	readonly breaks: Map<number, number>
	// Where w:pageBreakBefore is a page break, not formatting (ODF).
	readonly pageBreaks: PageBreaks | undefined
	resolved: Set<string>
	skipped: Set<string>
}

// The ranges a scope covers and the test a change must pass.
interface Target {
	readonly ranges: readonly [number, number][]
	readonly id: ChangeIds
}

function targetOf(state: EditorState, index: ReviewIndex, scope: ReviewScope): Target | undefined {
	const size = state.doc.content.size

	if ("all" in scope) return { ranges: [[0, size]], id: undefined }

	const byId = (id: string): Target | undefined => {
		// The body's own section properties count at the story's end, past its content (resolved as section edits).
		const ranges = bridged(
			state.doc,
			index.changeRanges(id).map(([from, to]): [number, number] => [Math.min(from, size), Math.min(to, size)])
		)

		return ranges.length === 0 ? undefined : { ranges, id }
	}

	if ("id" in scope) return byId(scope.id)

	if ("ids" in scope) {
		const ranges: [number, number][] = []

		for (const id of scope.ids) for (const [from, to] of index.changeRanges(id)) ranges.push([Math.min(from, size), Math.min(to, size)])

		if (ranges.length === 0) return undefined

		ranges.sort((a, b) => a[0] - b[0] || a[1] - b[1])

		// Overlapping ranges (changes inside others) as one.
		const merged: [number, number][] = []

		for (const range of ranges) {
			const last = merged[merged.length - 1]

			if (last !== undefined && range[0] < last[1]) last[1] = Math.max(last[1], range[1])
			else merged.push([range[0], range[1]])
		}

		return { ranges: bridged(state.doc, merged), id: scope.ids }
	}
	if (scope.to > scope.from) return { ranges: [[scope.from, scope.to]], id: undefined }

	// The change at a position: the whole change (every piece with its id, in any paragraph).
	const entry = index
		.between(Math.max(0, scope.from - 1), scope.from + 1)
		.find(
			candidate =>
				candidate.kind > ReviewKind.COMMENT_REFERENCE &&
				candidate.from <= scope.from &&
				Math.max(candidate.to, candidate.from + 1) >= scope.from
		)

	if (entry === undefined) return undefined

	// A change without an id of its own (neither the file's nor the editor's) is the range itself.
	return anonymousChangeId(entry.id)
		? { ranges: [[Math.min(entry.from, size), Math.min(Math.max(entry.to, entry.from + 1), size)]], id: entry.id }
		: byId(entry.id)
}

// Ranges of a change in document order, those with only anchors (range markers, comment references) between
// them in one paragraph joined: what stands between pieces of one change is inside it. One walk.
function bridged(doc: Node, ranges: [number, number][]): [number, number][] {
	const first = ranges[0]
	const last = ranges[ranges.length - 1]

	if (first === undefined || last === undefined || ranges.length < 2) return ranges

	// The gap (by the range before it) holding `pos`, or -1.
	const gapAt = (pos: number): number => {
		let low = 0
		let high = ranges.length

		while (low < high) {
			const middle = (low + high) >> 1

			if ((ranges[middle]?.[0] ?? 0) <= pos) low = middle + 1
			else high = middle
		}

		const k = low - 1

		return k >= 0 && k + 1 < ranges.length && pos >= (ranges[k]?.[1] ?? 0) ? k : -1
	}
	// Gaps holding anything but anchors: other content, or a block's start or end.
	const broken = new Set<number>()

	doc.nodesBetween(first[0], last[1], (node, pos) => {
		if (node.isInline) {
			if (!anchorOnly(node)) broken.add(gapAt(pos))

			return false
		}

		broken.add(gapAt(pos))
		broken.add(gapAt(pos + node.nodeSize - 1))

		return true
	})

	const out: [number, number][] = [[first[0], first[1]]]

	for (let index = 1; index < ranges.length; index++) {
		const range = ranges[index] as [number, number]
		const previous = out[out.length - 1] as [number, number]

		if (!broken.has(index - 1) && range[0] >= previous[1]) previous[1] = Math.max(previous[1], range[1])
		else out.push([range[0], range[1]])
	}

	return out
}

const skippedBy = new WeakMap<DocxEditorSession, number>()

// What the session's last resolution left (see ReviewOutcome.skipped).
export function lastSkipped(session: DocxEditorSession): number {
	return skippedBy.get(session) ?? 0
}

// The transaction resolving the changes of `scope` (null when there are none).
export function resolveChanges(session: DocxEditorSession, index: ReviewIndex, scope: ReviewScope, accept: boolean): ReviewOutcome {
	const state = session.state
	const target = targetOf(state, index, scope)

	if (target === undefined) return { tr: null, resolved: 0, skipped: 0 }

	const body = session.story.story.kind === "body"
	const { moves, markers } = "all" in scope ? { moves: [], markers: undefined } : movePairs(session, state.doc, target.ranges, target.id)
	const plan: Plan = {
		resolution: { id: target.id, ranges: target.ranges, moves, markers },
		removeMarks: [],
		addMarks: [],
		deletes: [],
		attrs: [],
		changes: [],
		joins: [],
		markers: [],
		lists: [],
		rows: [],
		cells: [],
		tables: [],
		outliving: [],
		joined: [],
		dropped: new Set(),
		sectionEnds: body ? sectionEndsOf(state.doc, session.story.part) : new Map(),
		breaks: new Map(),
		pageBreaks: session.context.format === "odt" ? { own: new Set(), empty: new Set(), ends: new Set() } : undefined,
		resolved: new Set(),
		skipped: new Set()
	}
	const seen = new Set<number>()

	for (const [from, to] of target.ranges) collect(session, state.doc, from, to, target.id, false, accept, plan, seen)

	// The paragraph marks a move of whole paragraphs recorded with its two sides' ids (outside the range markers,
	// which sit inside the paragraphs) go with it.
	const size = state.doc.content.size

	for (const id of editorMoveIds(state.doc, moves)) {
		if (target.id !== undefined && chosen(target.id, id)) continue

		for (const [from, to] of index.changeRanges(id))
			collect(session, state.doc, Math.min(from, size), Math.min(to, size), id, false, accept, plan, seen)
	}

	// The other side of each move the scope touches goes with it, and the range markers of both.
	for (const [from, to] of moves) collect(session, state.doc, from, throughMark(state.doc, to), undefined, true, accept, plan, seen)

	// The story's final section properties (w:sectPrChange): the body's are section edits (below).
	if ("all" in scope && !body && sourcePropertyChanges(session.story.part).others.has(state.doc.attrs["sectPr"] as number))
		plan.skipped.add("props:story")

	if ("all" in scope) collectMoveMarkers(state.doc, 0, state.doc.content.size, markers, plan)
	else for (const [from, to] of moves) collectMoveMarkers(state.doc, Math.max(0, from - 1), to + 1, markers, plan)

	dropComments(plan, state.doc)

	let tr = apply(state, plan, accept, session.story.part, session.context.store)
	let sectionCount = 0

	// The body's section property changes (w:sectPrChange) are resolved as section edits (stories/sections.ts),
	// on the document the rest left; the sections that took in a removed break's text keep what they showed.
	if (body) {
		const sections = tr ?? state.tr
		const range =
			"all" in scope || "id" in scope || "ids" in scope || target.id !== undefined
				? undefined
				: { from: sections.mapping.map(scope.from, -1), to: sections.mapping.map(scope.to, 1) }

		sectionCount = resolveSectionChanges(
			sections,
			session.context,
			session.story.part,
			accept,
			"all" in scope
				? undefined
				: "id" in scope
					? { id: scope.id }
					: "ids" in scope
						? { ids: scope.ids }
						: typeof target.id === "string"
							? { id: target.id }
							: range
		)

		const removed = new Set<number>()

		for (const [index, pos] of plan.breaks) if (!plan.skipped.has(`p:${String(pos)}`)) removed.add(index)

		keepShown(
			sections,
			session.context,
			session.story.part,
			sectionStates(session.context.model.sections, state.doc, session.story.part),
			removed
		)

		if (tr === null && sections.docChanged) tr = markInternal(sections)
	}

	skippedBy.set(session, plan.skipped.size)

	return { tr, resolved: plan.resolved.size + sectionCount, skipped: plan.skipped.size }
}

// The body's section breaks: the position of each paragraph ending a section, and the section's index.
function sectionEndsOf(doc: Node, part: StoryPart): Map<number, number> {
	const out = new Map<number, number>()

	bodySections(doc, part).forEach((section, index) => {
		if (section.pos >= 0 && section.node?.type === nodes.paragraph) out.set(section.pos, index)
	})

	return out
}

// Whether a mark is one the scope resolves: any, the one with `id`, or (`moves`) a move's.
function matches(mark: Mark, id: ChangeIds, moves = false): boolean {
	if (moves) return mark.type === marks.move_from || mark.type === marks.move_to

	return id === undefined || chosen(id, revisionMarkId(mark))
}

function collect(
	session: DocxEditorSession,
	doc: Node,
	from: number,
	to: number,
	id: ChangeIds,
	moves: boolean,
	accept: boolean,
	plan: Plan,
	seen: Set<number>
): void {
	const context = session.context
	const others = sourcePropertyChanges(session.story.part).others
	// The blocks around the node visited (position and index in their parent): a row's table, a cell's row and
	// table without resolving positions (linear in the blocks before them).
	const stack: { pos: number; end: number; index: number }[] = []
	// Anchors (markers, comment references) next to removed content in the paragraph walked, with nothing else
	// between: they go with it (a comment on exactly an insertion goes when it is rejected, as in Word).
	let anchors: { from: number; to: number; markers: MarkerList; inside: boolean }[] = []
	let afterRemoved = false
	// Whether the paragraph walked loses its mark, and whether what precedes the anchors goes: removed content, the
	// mark of the paragraph before, or the start of a paragraph that goes whole.
	let markGoes = false
	let goesBefore = false
	const flush = (): void => {
		if (afterRemoved || (goesBefore && markGoes))
			appendAll(
				plan.outliving,
				anchors.map(anchor => ({ ...anchor, inside: goesBefore && markGoes }))
			)

		anchors = []
		afterRemoved = false
	}
	const [start, end] = withAdjacentAnchors(doc, from, to)

	doc.nodesBetween(start, end, (node, pos, parent, index) => {
		const joinedBefore = markGoes

		if (!node.isInline) {
			flush()
			markGoes = false
			goesBefore = false
		}

		while (stack.length > 0 && (stack[stack.length - 1]?.end ?? 0) <= pos) stack.pop()

		if (!node.isInline && !node.isLeaf) stack.push({ pos, end: pos + node.nodeSize, index })

		if (node.isInline || node.type === nodes.locked_block) {
			if (seen.has(pos)) return false

			seen.add(pos)

			if (node.isInline) {
				const removed = collectInline(context, session.story.part, node, pos, id, moves, accept, plan)

				if (anchorOnly(node) && !removed) {
					anchors.push({ from: pos, to: pos + node.nodeSize, markers: survivorsOf(node), inside: false })
				} else if (removed) {
					appendAll(plan.outliving, goesBefore ? anchors.map(anchor => ({ ...anchor, inside: true })) : anchors)
					anchors = []
					afterRemoved = true
					goesBefore = true
				} else {
					flush()
					goesBefore = false
				}
			} else if (lockedChanges(session.story.part, node)) plan.skipped.add(`locked:${String(pos)}`)

			return false
		}

		const close = pos + node.nodeSize - 1
		const ends = close >= from && close < Math.max(to, from + 1)

		// A block's own changes are read where its range takes its end (once: ranges of one change may share it).
		if (!ends || seen.has(pos)) return true

		seen.add(pos)

		if (!moves && (node.type === nodes.table || node.type === nodes.table_row || node.type === nodes.table_cell))
			collectTableChange(session.story.part, node, pos, index, stack, id, plan)
		// Property changes of numbering, and of sections outside the body: left to their writers (the body's
		// section breaks are section edits, resolved after the walk).
		else if (
			!moves &&
			chosen(id, `#${String(node.attrs["src"])}`) &&
			others.has(node.attrs["src"] as number) &&
			!(session.story.story.kind === "body" && node.type === nodes.paragraph && (node.attrs["sectPr"] as number) !== NO_SOURCE)
		)
			plan.skipped.add(`props:${String(pos)}`)

		if ((node.type === nodes.table_row || node.type === nodes.table_cell) && (node.attrs["revision"] as number) !== 0) {
			if (close >= from && close < Math.max(to, from + 1)) {
				if (moves) {
					// Rows and cells are no part of a move.
				} else if (node.type === nodes.table_row) {
					collectRow(node, stack[stack.length - 2]?.pos ?? -1, index, id, accept, plan)
				} else {
					const row = stack[stack.length - 2]

					collectCell(node, stack[stack.length - 3]?.pos ?? -1, row?.index ?? -1, index, id, accept, plan)
				}
			}
		}

		if (node.type === nodes.paragraph && close >= from && close < Math.max(to, from + 1)) {
			// A table the resolution takes out whole stands in no join: the paragraph joins the block after it.
			let after = index + 1
			let nextPos = pos + node.nodeSize

			while (parent !== null && after < parent.childCount && goesWhole(parent.child(after), id, accept))
				nextPos += parent.child(after++).nodeSize

			const next = parent !== null && after < parent.childCount ? parent.child(after) : null

			if (!moves || moved(node) || (parent !== null && finalOfMove(parent, index)))
				collectParagraph(session, node, pos, next, nextPos, parent?.type === nodes.doc, moves ? undefined : id, accept, plan)

			markGoes = plan.joins.at(-1) === pos
			goesBefore = joinedBefore || (markGoes && textGoes(node, id, moves, accept))
		}

		return true
	})

	flush()
}

// Whether resolving takes all a paragraph holds, but for anchors.
function textGoes(node: Node, id: ChangeIds, moves: boolean, accept: boolean): boolean {
	return node.children.every(
		child => anchorOnly(child) || child.marks.some(mark => matches(mark, id, moves) && (accept ? DELETED : INSERTED).has(mark.type))
	)
}

function moved(node: Node): boolean {
	return ((node.attrs["revision"] as number) & (RevisionFlag.MovedFrom | RevisionFlag.MovedTo)) !== 0
}

// A container's final paragraph, its mark plain after a moved one: its mark cannot move, so a move ending the
// container records the mark before it, and the final paragraph's property change is part of the move.
function finalOfMove(parent: Node, index: number): boolean {
	const node = parent.child(index)
	const previous = index > 0 ? parent.child(index - 1) : undefined

	return (
		index === parent.childCount - 1 &&
		node.type === nodes.paragraph &&
		((node.attrs["revision"] as number) & MARK_FLAGS) === 0 &&
		previous?.type === nodes.paragraph &&
		moved(previous)
	)
}

function collectInline(
	context: DocxEditContext,
	part: StoryPart,
	node: Node,
	pos: number,
	id: ChangeIds,
	moves: boolean,
	accept: boolean,
	plan: Plan
): boolean {
	const end = pos + node.nodeSize
	let remove = false
	const removed: Mark[] = []

	for (const mark of node.marks) {
		if (!matches(mark, id, moves)) continue

		if (INSERTED.has(mark.type)) {
			plan.resolved.add(revisionMarkId(mark))

			if (accept) removed.push(mark)
			else remove = true
		} else if (DELETED.has(mark.type)) {
			plan.resolved.add(revisionMarkId(mark))

			if (accept) remove = true
			else removed.push(mark)
		} else if (mark.type === marks.format_change) {
			plan.resolved.add(revisionMarkId(mark))
			removed.push(mark)

			if (!accept) restoreFormatting(context, node, mark, pos, end, plan)
		}
	}

	// Tracked changes inside an equation: its XML with them resolved; nothing of it left, it goes.
	// What could not be saved is skipped (counted), never written.
	if (node.type === nodes.math && !moves) {
		const resolved = resolvedEquation(node, part, id, accept)

		if (resolved !== undefined && resolved !== null && resolved !== SOURCE && equationFault(resolved, part) !== undefined) {
			plan.skipped.add(`math:${String(pos)}`)
		} else {
			for (const change of equationChanges(node, part)) if (chosen(id, change.id)) plan.resolved.add(change.id)

			if (resolved === null) remove = true
			else if (resolved !== undefined) plan.attrs.push({ pos, name: "omml", value: resolved === SOURCE ? null : resolved })
		}
	}

	const update = node.type === nodes.field && !moves ? fieldUpdateOf(node) : null

	if (update !== null && chosen(id, update.id)) {
		plan.resolved.add(update.id)

		for (const [name, value] of Object.entries(resolvedFieldUpdate(node, accept))) plan.attrs.push({ pos, name, value })
	}

	const markers = remove ? survivorsOf(node) : NO_MARKERS

	if (markers.length > 0) plan.outliving.push({ from: pos, to: end, markers, inside: true })

	// What holds markers in its bytes (a text box with a bookmark) goes as any content (keepRanges puts back the
	// end of a range that stays).
	if (remove && !anchorOnly(node)) {
		const last = plan.deletes[plan.deletes.length - 1]

		if (last !== undefined && last[1] === pos) last[1] = end
		else plan.deletes.push([pos, end])

		return true
	}

	// What outlives deletion (range markers, comment anchors) only loses the marks.
	if (remove) {
		for (const mark of node.marks) if (INSERTED.has(mark.type) || DELETED.has(mark.type)) removed.push(mark)
	}

	for (const mark of removed) plan.removeMarks.push({ from: pos, to: end, mark })

	return remove
}

// Rejecting a formatting change: the formatting before it comes back.
function restoreFormatting(context: DocxEditContext, node: Node, change: Mark, from: number, to: number, plan: Plan): void {
	const base = change.attrs["base"] as number | null
	let before: readonly Mark[]

	if (base === null) {
		// Read from the file: the properties its w:rPrChange holds, written from those bytes (a run of their own:
		// properties the editor has no mark for come back too, those of the change go).
		const runMark = marks.run.isInSet(node.marks)
		const runBase = context.bases.get((runMark?.attrs["base"] as number | undefined) ?? -1)
		const inner = runBase === undefined ? -1 : previousProperties(runBase.document, runBase.node)
		const previous = inner < 0 || runBase === undefined ? undefined : context.bases.of(runBase.document, inner)

		const fallback = inner < 0 ? runBase?.props.change?.previous : undefined

		before = (previous?.marks ?? (fallback === undefined ? [] : formattingMarks(fallback))).filter(
			mark => mark.type !== marks.format_change
		)

		if (runBase !== undefined && inner >= 0)
			plan.addMarks.push({ from, to, mark: marks.run.create({ src: NO_SOURCE, base: previous?.id ?? -1 }) })
	} else {
		before = base < 0 ? [] : (context.bases.get(base)?.marks.filter(mark => mark.type !== marks.format_change) ?? [])
	}

	for (const mark of propertyMarks(node.marks)) plan.removeMarks.push({ from, to, mark })
	for (const mark of before) plan.addMarks.push({ from, to, mark })

	// The run the change replaced comes back (its source bytes with it).
	const run = change.attrs["run"] as { readonly src: number; readonly base: number } | false | null

	if (run === null) return

	const current = marks.run.isInSet(node.marks)

	if (run === false) {
		if (current !== undefined) plan.removeMarks.push({ from, to, mark: current })
	} else plan.addMarks.push({ from, to, mark: marks.run.create(run) })
}

// The w:rPr inside a w:rPr's w:rPrChange (the properties before the change), or -1.
function previousProperties(document: XmlDocument, rPr: number): number {
	const reader = partReader(document)

	for (let child = document.firstChildElement(rPr); child >= 0; child = document.nextSiblingElement(child)) {
		if (!reader.is(child, Ns.W, "rPrChange")) continue

		for (let inner = document.firstChildElement(child); inner >= 0; inner = document.nextSiblingElement(inner))
			if (reader.is(inner, Ns.W, "rPr")) return inner
	}

	return -1
}

function collectParagraph(
	session: DocxEditorSession,
	node: Node,
	pos: number,
	next: Node | null,
	nextPos: number,
	inBody: boolean,
	id: ChangeIds,
	accept: boolean,
	plan: Plan
): void {
	const src = node.attrs["src"] as number
	const own = `#${String(src)}`
	const revision = node.attrs["revision"] as number
	const recorded = paragraphChange(node)
	// By id, only the changes with that id: a recorded one by its own, the source's by its paragraph.
	const named = (stamp: { readonly id?: number } | undefined): boolean =>
		id === undefined || (stamp?.id !== undefined ? chosen(id, String(stamp.id)) : src !== NO_SOURCE && chosen(id, own))
	const remove = (revision & RevisionFlag.Deleted) !== 0 && named(recorded?.deleted)
	// (One id for both of the source's: the deletion only, as in chosenFlags.)
	const insert = (revision & RevisionFlag.Inserted) !== 0 && named(recorded?.inserted) && !(remove && typeof id === "string")
	const move = (revision & (RevisionFlag.MovedFrom | RevisionFlag.MovedTo)) !== 0 && named(undefined)
	const props = recorded?.props !== undefined && named(recorded.props)
	const source = recorded?.props === undefined && recorded?.source === undefined && named(undefined)
	let change: ParagraphChange = recorded ?? {}
	let flags = revision
	let join = false
	const key = `p:${String(pos)}`

	if (insert) {
		plan.resolved.add(`${key}:ins`)
		flags &= ~RevisionFlag.Inserted

		const { inserted: _inserted, ...rest } = change

		change = rest

		if (!accept) join = true
	}

	if (remove) {
		plan.resolved.add(`${key}:del`)
		flags &= ~RevisionFlag.Deleted

		const { deleted: _deleted, ...rest } = change

		change = rest

		if (accept) join = true
	}

	if (move) {
		plan.resolved.add(`${key}:move`)
		flags &= ~(RevisionFlag.MovedFrom | RevisionFlag.MovedTo)

		if ((revision & RevisionFlag.MovedFrom) !== 0 ? accept : !accept) join = true
	}

	if (props && recorded?.props !== undefined) {
		plan.resolved.add(`${key}:props`)

		if (!accept) setParagraphAttrs(node, pos, recorded.props.before, plan)

		const { props: _props, ...rest } = change

		change = rest
	} else if (source) {
		const previous = sourcePropertyChange(session, node)

		if (previous !== undefined) {
			plan.resolved.add(`${key}:source`)
			change = { ...change, source: accept ? "accept" : "reject" }

			if (!accept) setParagraphAttrs(node, pos, previous, plan)
		}
	}

	const ends = join ? plan.sectionEnds.get(pos) : undefined

	if (ends !== undefined) {
		// A body section break goes with its mark: the paragraph joins the one after it (whose section takes its
		// text, as when the break is deleted), or without one after it, the break leaves the paragraph.
		plan.breaks.set(ends, pos)

		if (next?.type === nodes.paragraph) {
			plan.joins.push(pos)
			appendAll(plan.joined, next.attrs["before"] as MarkerList)
		} else plan.attrs.push({ pos, name: "sectPr", value: NO_SOURCE })
	} else if (join) {
		// A mark holding a section break in a table cell, or before a paragraph that does, stays as it was (a
		// paragraph ending a section of the body keeps its break when joined); one with no paragraph after it goes
		// with its paragraph when that is left empty (see joinWithNext), but only last in the body (a table cell
		// ends in a paragraph).
		const blocked =
			(node.attrs["sectPr"] as number) !== NO_SOURCE ||
			(next === null
				? !inBody ||
					(node.attrs["before"] as MarkerList).some(marker => !moveMarkerGoes(plan.resolution.markers, marker.kind, marker.id)) ||
					!emptied(node, pos, accept, plan.resolution)
				: next.type === nodes.paragraph
					? (next.attrs["sectPr"] as number) !== NO_SOURCE && !plan.sectionEnds.has(nextPos)
					: !("before" in next.attrs) || !emptied(node, pos, accept, plan.resolution))

		if (blocked) {
			plan.skipped.add(key)
			flags = revision

			change = withMarkChange(change, recorded)
		} else {
			plan.joins.push(pos)

			if (next?.type === nodes.paragraph) appendAll(plan.joined, next.attrs["before"] as MarkerList)
		}
	}

	if (join && plan.pageBreaks !== undefined)
		recordPageBreak(plan.pageBreaks, node, pos, insert && !accept ? recorded?.inserted : undefined, accept, plan.resolution)

	if (flags !== revision) plan.attrs.push({ pos, name: "revision", value: flags })
	if (change !== recorded && !(recorded === undefined && Object.keys(change).length === 0)) plan.changes.push({ pos, change })
}

// Notes whose page break the paragraph has that `node` at `pos` makes with the next one: its own when some of its text
// stays, the next one's when the text goes whole with the mark (a paragraph moved, pasted or deleted). `rejected`: the
// insertion of its mark the editor recorded; a paragraph with a source then began where the one it was split off did,
// and has its break.
function recordPageBreak(
	{ own, empty, ends }: PageBreaks,
	node: Node,
	pos: number,
	rejected: RevisionStamp | undefined,
	accept: boolean,
	resolution: Resolution
): void {
	ends.add(pos + node.nodeSize)

	if (!emptied(node, pos, accept, resolution, true) || (rejected !== undefined && node.attrs["src"] !== NO_SOURCE)) own.add(pos)
	else if (rejected === undefined && node.attrs["pageBreakBefore"] === true && node.children.every(anchorOnly)) empty.add(pos)
}

function keepsPageBreak({ pageBreaks }: Plan, pos: number): boolean {
	return pageBreaks !== undefined && (pageBreaks.own.has(pos) || (pageBreaks.empty.has(pos) && !pageBreaks.ends.has(pos)))
}

// [from, to) widened over the anchors right next to it in its paragraphs.
function withAdjacentAnchors(doc: Node, from: number, to: number): [number, number] {
	let start = from
	let end = to

	for (let $pos = doc.resolve(start); $pos.parent.inlineContent && $pos.nodeBefore !== null && anchorOnly($pos.nodeBefore);)
		$pos = doc.resolve((start -= $pos.nodeBefore.nodeSize))

	for (let $pos = doc.resolve(end); $pos.parent.inlineContent && $pos.nodeAfter !== null && anchorOnly($pos.nodeAfter);)
		$pos = doc.resolve((end += $pos.nodeAfter.nodeSize))

	return [start, end]
}

// An inline node that is only anchors (a range marker, a comment reference).
function anchorOnly(node: Node): boolean {
	return node.type === nodes.marker || node.type === nodes.comment_ref
}

const ANCHORS: Readonly<Record<string, number>> = { commentRangeStart: 1, commentRangeEnd: 2, commentReference: 4 }

// The change a session's last review.next or review.prev selected, while that selection stands (the caret a
// paragraph's property change leaves is inside other changes too).
const movedChanges = new WeakMap<
	DocxEditorSession,
	{ readonly doc: Node; readonly from: number; readonly to: number; readonly id: string }
>()

export function rememberMovedChange(session: DocxEditorSession, doc: Node, selection: { from: number; to: number }, id: string): void {
	movedChanges.set(session, { doc, from: selection.from, to: selection.to, id })
}

export function movedChange(
	session: DocxEditorSession,
	state: { readonly doc: Node; readonly selection: { readonly from: number; readonly to: number } } = session.state
): string | undefined {
	const moved = movedChanges.get(session)
	const { doc, selection } = state

	return moved !== undefined && moved.doc === doc && moved.from === selection.from && moved.to === selection.to ? moved.id : undefined
}

// Comments whose range start, range end and reference all lie in what resolving removes (a deletion accepted,
// an insertion rejected) go with it, as in Word (the comment shows until then; the save leaves out a comment
// without anchors): their anchors are deleted too, or left out where joined paragraphs meet. So does one of `doc`
// that its reference alone anchors, where the reference stands inside what goes (beside it, it stays).
function dropComments(plan: Plan, doc: Node): void {
	const found = new Map<string, number>()
	const inside = new Set<string>()
	let anchored: ReadonlySet<string> | undefined
	const add = (marker: MarkerAttrs): void => {
		const bit = ANCHORS[marker.kind]

		if (bit !== undefined && marker.id !== null) found.set(marker.id, (found.get(marker.id) ?? 0) | bit)
	}

	for (const anchor of plan.outliving) {
		for (const marker of anchor.markers) {
			add(marker)

			if (anchor.inside && marker.kind === "commentReference" && marker.id !== null) inside.add(marker.id)
		}
	}

	for (const marker of plan.joined) add(marker)

	for (const [id, bits] of found) {
		if (bits === 7) plan.dropped.add(id)
		else if (bits === ANCHORS["commentReference"] && inside.has(id)) {
			anchored ??= markerKeysOf(doc)

			if (!anchored.has(`commentRangeStart:${id}`) && !anchored.has(`commentRangeEnd:${id}`)) plan.dropped.add(id)
		}
	}

	if (plan.dropped.size === 0) return

	for (const { from, to, markers } of plan.outliving) {
		const node = doc.nodeAt(from)

		// (What holds them in its bytes is among the deletions.)
		if (node !== null && anchorOnly(node) && markers.every(marker => droppedAnchor(plan.dropped, marker))) plan.deletes.push([from, to])
	}
}

function droppedAnchor(dropped: ReadonlySet<string>, marker: MarkerAttrs): boolean {
	return ANCHORS[marker.kind] !== undefined && marker.id !== null && dropped.has(marker.id)
}

// The markers between two paragraphs joined, standing at the join inline (the comment anchors of comments
// that go left out).
function betweenNodes(dropped: ReadonlySet<string>, list: MarkerList): Node[] {
	return list
		.filter(marker => !droppedAnchor(dropped, marker))
		.map(marker =>
			marker.kind === "commentReference"
				? nodes.comment_ref.create({ src: marker.src, id: marker.id })
				: nodes.marker.create(markerNodeAttrs(marker))
		)
}

// Whether resolving takes `node`, a table, out whole: every row an insertion it rejects (or a deletion it
// accepts) of the scope.
function goesWhole(node: Node, id: ChangeIds, accept: boolean): boolean {
	if (node.type !== nodes.table || node.childCount === 0) return false

	const flag = accept ? RevisionFlag.Deleted : RevisionFlag.Inserted

	for (let k = 0; k < node.childCount; k++) {
		if ((chosenFlags(node.child(k), id) & flag) === 0) return false
	}

	return true
}

// The id a row's or a cell's tracked insertion or deletion (`flag`) counts under in the review index.
function tableChangeId(node: Node, flag: number): string {
	const value = node.type === nodes.table_row ? rowOverrides(node) : cellOverrides(node)
	const id = (flag === RevisionFlag.Inserted ? value.ins : value.del)?.id

	return id === undefined ? `#${String(node.attrs["src"])}` : String(id)
}

// Which of a row's or a cell's tracked insertion and deletion a scope resolves, each by its own id (RevisionFlag
// bits). A source with both has them under one id, shown as a deletion: that id alone resolves the deletion, and
// the insertion stays for the next time.
function chosenFlags(node: Node, id: ChangeIds): number {
	let flags = 0

	for (const flag of [RevisionFlag.Deleted, RevisionFlag.Inserted]) {
		if (((node.attrs["revision"] as number) & flag) === 0 || !chosen(id, tableChangeId(node, flag))) continue
		if (typeof id === "string" && flags !== 0) continue

		flags |= flag
	}

	return flags
}

const TABLE_KINDS = new Map<unknown, number>([
	[nodes.table, Item.Table],
	[nodes.table_row, Item.Row],
	[nodes.table_cell, Item.Cell]
])

// The property changes of a table, row or cell (`node` at `pos`, `index` in its parent; `stack` the blocks
// around it) the scope resolves: the editor's records (by their ids) and the source's own changes (by the
// node's item, as the review index counts them).
function collectTableChange(
	part: StoryPart,
	node: Node,
	pos: number,
	index: number,
	stack: readonly { pos: number; index: number }[],
	id: ChangeIds,
	plan: Plan
): void {
	const isTable = node.type === nodes.table
	const isRow = node.type === nodes.table_row
	const table = isTable ? pos : (stack[stack.length - (isRow ? 2 : 3)]?.pos ?? -1)
	const row = isTable ? -1 : isRow ? index : (stack[stack.length - 2]?.index ?? -1)
	const cell = isTable || isRow ? -1 : index
	const value = isTable ? tableOverrides(node) : isRow ? rowOverrides(node) : cellOverrides(node)
	const src = node.attrs["src"] as number
	const own = `#${String(src)}`
	const add = (what: TableChangeItem["what"], changeId: string): void => {
		if (table < 0 || !chosen(id, changeId)) return

		const key = `t:${String(table)}:${String(row)}:${String(cell)}:${what}`

		plan.resolved.add(key)
		plan.tables.push({ table, item: { row, cell, what }, key })
	}

	if (value.change !== undefined) add("change", value.change.id === undefined ? own : String(value.change.id))
	if (isTable) {
		const grid = tableOverrides(node).gridChange

		if (grid !== undefined) add("grid", grid.id === undefined ? own : String(grid.id))
	}

	if (value.source === undefined && sourceChanges(part, ownItem(part, node, TABLE_KINDS.get(node.type) ?? Item.Table)).size > 0)
		add("source", own)
}

// Resolves the property changes of tables (one step each, moving no position), before what removes content.
function resolveTables(
	tr: Transaction,
	plan: Plan,
	accept: boolean,
	part: StoryPart,
	store: PropsStore,
	removals: Map<number, { rows: number[]; cells: Plan["cells"] }>
): void {
	const byTable = new Map<number, { item: TableChangeItem; key: string }[]>()

	for (const entry of plan.tables) {
		const list = byTable.get(entry.table)

		if (list === undefined) byTable.set(entry.table, [entry])
		else list.push(entry)
	}

	for (const [table, entries] of byTable) {
		const removal = removals.get(table)
		const skipped = resolveTableChanges(
			tr,
			table,
			entries.map(entry => entry.item),
			accept,
			part,
			store,
			removal === undefined ? undefined : { rows: removal.rows, cells: removal.cells }
		)

		for (const item of skipped) {
			const entry = entries.find(candidate => candidate.item === item)

			if (entry === undefined) continue

			plan.resolved.delete(entry.key)
			plan.skipped.add(entry.key)
		}
	}
}

// A row's tracked insertion (or deletion) accepted keeps the row, rejected takes it out (and the reverse).
function collectRow(node: Node, table: number, row: number, id: ChangeIds, accept: boolean, plan: Plan): void {
	const flags = chosenFlags(node, id)

	for (const flag of [RevisionFlag.Inserted, RevisionFlag.Deleted]) {
		if ((flags & flag) === 0) continue

		plan.resolved.add(`r:${String(table)}:${String(row)}:${String(flag)}`)
		plan.rows.push({ table, row, flag, remove: (flag === RevisionFlag.Inserted) !== accept })
	}
}

// A cell's likewise: accepted insertion or rejected deletion keeps it, the others take it out.
function collectCell(node: Node, table: number, row: number, index: number, id: ChangeIds, accept: boolean, plan: Plan): void {
	const flags = chosenFlags(node, id)

	for (const flag of [RevisionFlag.Inserted, RevisionFlag.Deleted]) {
		if ((flags & flag) === 0) continue

		const key = `c:${String(table)}:${String(row)}:${String(index)}:${String(flag)}`

		plan.resolved.add(key)
		plan.cells.push({ table, row, index, flag, remove: (flag === RevisionFlag.Inserted) !== accept, key })
	}
}

// Whether resolving leaves the paragraph at `pos` without content: every child goes (an accepted deletion, a
// rejected insertion, a range marker of a move resolved), none outlives deletion. `textOnly`: whatever anchors stay.
function emptied(node: Node, pos: number, accept: boolean, { id, ranges, moves, markers }: Resolution, textOnly = false): boolean {
	const removed = accept ? DELETED : INSERTED
	let empty = true

	node.forEach((child, offset) => {
		if (!empty || (textOnly && anchorOnly(child))) return

		if (child.type === nodes.marker) {
			empty = moveMarkerGoes(markers, child.attrs["kind"] as string, child.attrs["id"] as string | null)

			return
		}

		const from = pos + 1 + offset
		const within = (list: Resolution["ranges"]): boolean => list.some(range => range[0] < from + child.nodeSize && range[1] > from)
		// (The ranges of a scope by id are those of its changes.)
		const goes = child.marks.some(
			mark =>
				removed.has(mark.type) &&
				((matches(mark, id) && (id !== undefined || within(ranges))) || (matches(mark, id, true) && within(moves)))
		)

		if (!goes || anchorOnly(child)) empty = false
	})

	return empty
}

// Whether a paragraph a failed join left (`node`, see joinWithNext) holds only what resolving everything the same way
// takes too, as another move's range marker: its mark keeps its change, or nothing would take the paragraph then.
function goesLater(node: Node, accept: boolean): boolean {
	const before = node.attrs["before"] as MarkerList

	return (
		node.content.size + before.length > 0 &&
		before.every(marker => moveMarkerGoes(undefined, marker.kind, marker.id)) &&
		emptied(node, 0, accept, EVERYTHING)
	)
}

// A paragraph change with the insertion and deletion of the mark `recorded` has.
function withMarkChange(change: ParagraphChange, recorded: ParagraphChange | undefined): ParagraphChange {
	return {
		...change,
		...(recorded?.inserted === undefined ? {} : { inserted: recorded.inserted }),
		...(recorded?.deleted === undefined ? {} : { deleted: recorded.deleted })
	}
}

function setParagraphAttrs(node: Node, pos: number, attrs: ParagraphAttrs, plan: Plan): void {
	for (const [name, value] of Object.entries(attrs)) if (node.attrs[name] !== value) plan.attrs.push({ pos, name, value })
}

// The attributes before a source paragraph's own w:pPrChange, when it has one.
function sourcePropertyChange(session: DocxEditorSession, node: Node): ParagraphAttrs | undefined {
	const src = node.attrs["src"] as number

	if (src === NO_SOURCE) return undefined

	const part = session.story.part
	const row = part.aux[src] ?? -1
	const pPr = row < 0 ? -1 : (part.paragraphs.pPr[row] ?? -1)
	const previous = pPr < 0 ? undefined : session.context.store.paragraph(part.document, pPr).change?.previous

	if (previous === undefined) return undefined

	return paragraphAttrsOf(previous)
}

// Whether a locked block's source holds tracked changes (they stay as they are).
function lockedChanges(part: StoryPart, node: Node): boolean {
	const src = node.attrs["src"] as number

	if (src === NO_SOURCE) return false

	const start = part.document.start(part.node(src))
	const end = part.document.end(part.node(src))
	const revisions = part.revisions

	for (let k = 0; k < revisions.count; k++) {
		const at = part.document.start(revisions.node[k] ?? -1)

		if (at >= start && at < end) return true
	}

	return false
}

// ---- the index ----------------------------------------------------------------------------------------------

// Source items of a part whose properties hold a tracked change: paragraphs with a w:pPrChange and tables,
// rows and cells with w:tblPrChange, w:tblGridChange, w:trPrChange, w:tblPrExChange, w:tcPrChange or
// w:cellMerge (resolved here), and what is left to the section writer (w:sectPrChange, w:numberingChange):
// counted, and skipped when resolving.
interface SourceChanges {
	readonly paragraphs: ReadonlySet<number>
	readonly others: ReadonlySet<number>
	readonly all: ReadonlySet<number>
}

const TABLE_CHANGES: ReadonlySet<number> = new Set([
	Revision.TableProperties,
	Revision.TableGrid,
	Revision.RowProperties,
	Revision.TablePropertiesException,
	Revision.CellProperties,
	Revision.CellMerge
])
const UNRESOLVED: ReadonlySet<number> = new Set([Revision.SectionProperties, Revision.Numbering])

const sourceChangesOf = new WeakMap<StoryPart, SourceChanges>()

function sourcePropertyChanges(part: StoryPart): SourceChanges {
	let found = sourceChangesOf.get(part)

	if (found === undefined) {
		const paragraphs = new Set<number>()
		const tables = new Set<number>()
		const others = new Set<number>()
		const revisions = part.revisions

		for (let k = 0; k < revisions.count; k++) {
			const kind = revisions.kind[k] ?? 0

			if (kind === Revision.ParagraphProperties) paragraphs.add(revisions.item[k] ?? -1)
			else if (TABLE_CHANGES.has(kind)) tables.add(revisions.item[k] ?? -1)
			else if (UNRESOLVED.has(kind)) others.add(revisions.item[k] ?? -1)
		}

		found = { paragraphs, others, all: new Set([...paragraphs, ...tables, ...others]) }
		sourceChangesOf.set(part, found)
	}

	return found
}

// Story documents above this size (positions) take longer than a frame to read for the index.
const PREPARE_SIZE = 1 << 18

// Makes a long story's review index in slices (as storyReviewIndex would at once, on the first comment or
// once tracking is on): it is kept up to date edit by edit from then on. Nothing while it is short.
export async function prepareStoryReviewIndex(session: DocxEditorSession, slicing: Slicing, closed: () => boolean): Promise<void> {
	const doc = session.state.doc

	if (doc.content.size < PREPARE_SIZE) return

	const part = session.story.part
	const ready = await prepareReviewIndex(
		doc,
		sourcePropertyChanges(part).all,
		session.story.story.kind === "body" ? sourceSectionLinks(part, session.context.model.sections) : undefined,
		part,
		partHasTrackedEquations(part),
		slicing,
		closed
	)

	if (ready && session.state.doc === doc) storyReviewIndex(session)
}

// The session's review index with its source paragraph property changes counted.
export function storyReviewIndex(session: DocxEditorSession): ReviewIndex {
	const index = session.reviewIndex

	if (!index.sourcesAttached) {
		const part = session.story.part

		index.attachSources(
			sourcePropertyChanges(part).all,
			session.story.story.kind === "body" ? sourceSectionLinks(part, session.context.model.sections) : undefined,
			part,
			partHasTrackedEquations(part)
		)
	}

	return index
}

const sectionLinksOf = new WeakMap<StoryPart, ReadonlyMap<number, string>>()

// Source section changes that are one change with the inserted break before them, as the editor records a break
// inserted while tracking (stories/sections.ts insertSectionBreak) and reads it back from its save: the section's
// own w:sectPrChange (no w:pPrChange beside it) by the author and of the date of the inserted paragraph mark
// ending the section before it counts under that paragraph's id. By section item.
export function sourceSectionLinks(part: StoryPart, sections: readonly Section[]): ReadonlyMap<number, string> {
	let found = sectionLinksOf.get(part)

	if (found !== undefined) return found

	const out = new Map<number, string>()
	const revisions = part.revisions
	const marks = new Map<number, number>()
	const changes = new Map<number, number>()

	for (let k = 0; k < revisions.count; k++) {
		const kind = revisions.kind[k]
		const item = revisions.item[k] ?? -1

		if (kind === Revision.ParagraphMarkInsertion) marks.set(item, k)
		else if (kind === Revision.SectionProperties) changes.set(item, k)
	}

	if (marks.size > 0 && changes.size > 0) {
		const paragraphs = sourcePropertyChanges(part).paragraphs

		for (let index = 1; index < sections.length; index++) {
			const item = (sections[index] as Section).item
			const before = (sections[index - 1] as Section).item
			const change = changes.get(item)
			const mark = marks.get(before)

			if (change === undefined || mark === undefined || paragraphs.has(item)) continue
			if (revisions.author[change] !== revisions.author[mark] || revisions.date[change] !== revisions.date[mark]) continue

			out.set(item, `#${String(before)}`)
		}
	}

	found = out
	sectionLinksOf.set(part, found)

	return found
}

// Whether keeping the session's review index pays: changes are or were recorded (review/track.ts marks a session
// a tracked edit reaches, read or not), the story's part has changes or the document comments. Otherwise there
// is nothing to count (and no reason to read a long document).
export function reviewIndexWanted(session: DocxEditorSession): boolean {
	if (reviewIndexKept(session)) return true

	const context = session.context

	if (
		!context.review.tracking &&
		session.story.part.revisions.count === 0 &&
		context.model.commentAnchors.count === 0 &&
		!partHasTrackedEquations(session.story.part)
	)
		return false

	wantReviewIndex(session)

	return true
}

export { wantReviewIndex }

// ---- moves --------------------------------------------------------------------------------------------------

interface MoveRange {
	readonly from: number
	readonly to: number
	// The end marker's position (`to` is past it, or the document's end where the marker stands behind the last block).
	readonly end: number
	readonly id: string
	readonly name: string | undefined
	readonly kind: "from" | "to"
}

// The move ranges (range markers by w:id) of a document, with their names as the source writes them; markers
// stand inline or in a block's lists (before it, at its end).
function moveRanges(session: DocxEditorSession, doc: Node): MoveRange[] {
	const part = session.story.part
	const starts = new Map<string, { pos: number; name: string | undefined }>()
	const out: MoveRange[] = []
	const marker = (kind: string, id: string | null, src: number, own: string | null, pos: number): void => {
		if (id === null) return

		if (kind === "moveFromRangeStart" || kind === "moveToRangeStart") {
			const name = src === NO_SOURCE ? own : (part.reader.attr(part.node(src), Ns.W, "name") ?? null)

			starts.set(`${kind}:${id}`, { pos, name: name ?? undefined })
		} else if (kind === "moveFromRangeEnd" || kind === "moveToRangeEnd") {
			const start = starts.get(`${kind === "moveFromRangeEnd" ? "moveFromRangeStart" : "moveToRangeStart"}:${id}`)

			if (start !== undefined)
				out.push({
					from: start.pos,
					to: Math.min(pos + 1, doc.content.size),
					end: pos,
					id,
					name: start.name,
					kind: kind === "moveFromRangeEnd" ? "from" : "to"
				})
		}
	}
	const listed = (list: unknown, pos: number): void => {
		if (Array.isArray(list)) for (const entry of list as MarkerList) marker(entry.kind, entry.id, entry.src, null, pos)
	}

	const visit = (node: Node, pos: number): void => {
		if (node.type === nodes.marker) {
			marker(
				node.attrs["kind"] as string,
				node.attrs["id"] as string | null,
				node.attrs["src"] as number,
				node.attrs["name"] as string | null,
				pos
			)

			return
		}

		if (node.isInline) return

		listed(node.attrs["before"], pos)
		node.forEach((child, offset) => visit(child, pos + 1 + offset))
		listed(node.attrs["end"], pos + node.nodeSize - 1)
	}

	doc.forEach((child, offset) => visit(child, offset))
	listed(doc.attrs["end"], doc.content.size)

	return out
}

// The move ranges (both sides) of each move whose content `ranges` touch: a move is accepted or rejected whole.
// By id, only the moves with a chosen mark there: another change on moved text leaves the move alone.
// `markers`: the range markers that go with them (by kind and id), also those of ranges inside, whose marks go too;
// a move side by side with one of them keeps its own.
function movePairs(
	session: DocxEditorSession,
	doc: Node,
	ranges: readonly (readonly [number, number])[],
	id: ChangeIds
): { readonly moves: readonly [number, number][]; readonly markers: ReadonlySet<string> } {
	const pieces: [number, number][] = []

	for (const [from, to] of ranges)
		doc.nodesBetween(from, to, (node, pos) => {
			if (node.isInline && node.marks.some(mark => matches(mark, id, true) && matches(mark, id)))
				pieces.push([Math.max(from, pos), Math.min(to, pos + node.nodeSize)])

			// The moved mark of a paragraph (the file's: one the editor records has its move's id) is a piece too.
			if (node.type === nodes.paragraph && moved(node) && chosen(id, `#${String(node.attrs["src"])}`)) {
				const mark = pos + node.nodeSize - 1

				if (mark >= from && mark < to) pieces.push([mark, mark + 1])
			}

			return id !== undefined || pieces.length === 0
		})

	const out: [number, number][] = []
	const markers = new Set<string>()

	if (pieces.length === 0) return { moves: out, markers }

	const known = moveRanges(session, doc)
	const touched = id === undefined ? ranges : pieces

	for (const range of known) {
		const end = throughMark(doc, range.to)

		if (!touched.some(([from, to]) => range.from < to && end > from)) continue

		out.push([range.from, range.to])

		for (const other of known)
			if (other !== range && other.name !== undefined && other.name === range.name) out.push([other.from, other.to])
	}

	for (const range of known) {
		if (!out.some(([from, to]) => range.from >= from && range.to <= to)) continue

		const kind = range.kind === "from" ? "moveFromRange" : "moveToRange"

		markers.add(`${kind}Start:${range.id}`).add(`${kind}End:${range.id}`)
	}

	return { moves: out, markers }
}

// A move range's end, taken past the paragraph mark when only range markers follow it in its paragraph: the
// paragraph's moved mark (w:moveFrom, w:moveTo) is part of the move. One whose end marker stands before the
// paragraph ends there.
function throughMark(doc: Node, to: number): number {
	const $to = doc.resolve(to)
	const parent = $to.parent

	if (!parent.inlineContent || $to.depth === 0 || $to.parentOffset === 0) return to

	for (let index = $to.index(); index < parent.childCount; index++) if (parent.child(index).type !== nodes.marker) return to

	return $to.after()
}

// The ids of the move marks the editor recorded (no source) inside `ranges`.
function editorMoveIds(doc: Node, ranges: readonly (readonly [number, number])[]): Set<string> {
	const ids = new Set<string>()

	for (const [from, to] of ranges)
		doc.nodesBetween(from, to, node => {
			if (!node.isInline) return true

			for (const mark of node.marks)
				if ((mark.type === marks.move_from || mark.type === marks.move_to) && mark.attrs["src"] === NO_SOURCE)
					ids.add(revisionMarkId(mark))

			return false
		})

	return ids
}

const REVISION_MARKS: ReadonlySet<MarkType> = new Set([...INSERTED, ...DELETED, marks.format_change])

// The one mark of `type` by `author` all the text of `count` paragraphs of `container` from `first` has, with no
// other change recorded on it; undefined when there is none.
function movedText(container: Node, first: number, count: number, type: MarkType, author: string): Mark | undefined {
	let found: Mark | undefined
	let ok = true

	for (let k = first; k < first + count && ok; k++) {
		const block = container.child(k)

		if (block.type !== nodes.paragraph) return undefined

		block.forEach(child => {
			if (!ok) return

			for (const mark of child.marks) {
				if (!REVISION_MARKS.has(mark.type)) continue
				if (mark.type !== type || mark.attrs["author"] !== author) ok = false
				else if (found === undefined) found = mark
				else if (revisionMarkId(mark) !== revisionMarkId(found)) ok = false
			}

			if (markable(child) && type.isInSet(child.marks) === undefined) ok = false
		})
	}

	return ok ? found : undefined
}

// When the whole blocks [from, to) of one container are all of the copy a move of `author`'s made, nothing else
// recorded on their text, and its source is as many blocks of one container with the same text: the move's id
// (as the review index has it) and its source's blocks. Moving that copy again changes the move.
export function ownMovedCopy(
	session: DocxEditorSession,
	doc: Node,
	from: number,
	to: number,
	author: string
): { readonly id: string; readonly source: readonly [number, number] } | undefined {
	const $from = doc.resolve(from)
	const $to = doc.resolve(to)

	if ($from.depth !== $to.depth || !$from.sameParent($to) || $from.parent.inlineContent) return undefined

	const first = $from.index()
	const count = $to.index() - first
	const copy = count > 0 ? movedText($from.parent, first, count, marks.move_to, author) : undefined

	if (copy === undefined) return undefined

	const id = revisionMarkId(copy)
	let outside = false

	doc.descendants((node, pos) => {
		if (outside || (pos >= from && pos + node.nodeSize <= to)) return false
		if (!node.isInline) return true

		for (const mark of node.marks) if (mark.type === marks.move_to && revisionMarkId(mark) === id) outside = true

		return false
	})

	if (outside) return undefined

	const ranges = moveRanges(session, doc)
	const targets = ranges.filter(range => range.kind === "to" && range.from < to && range.to > from)
	const name = targets.length === 1 ? targets[0]?.name : undefined
	const sources = name === undefined ? [] : ranges.filter(range => range.kind === "from" && range.name === name)
	const range = sources.length === 1 ? sources[0] : undefined

	if (range === undefined) return undefined

	// The source's last block holds its range's end (inside it, or in the list of the block after it).
	const $end = doc.resolve(range.end)
	const inside = $end.parent.inlineContent
	const depth = inside ? $end.depth - 1 : $end.depth
	const owner = $end.node(depth)
	const last = inside ? $end.index(depth) : $end.index(depth) - 1
	const start = last - count + 1

	if (start < 0 || last >= owner.childCount || movedText(owner, start, count, marks.move_from, author) === undefined) return undefined

	const source = [$end.posAtIndex(start, depth), $end.posAtIndex(last + 1, depth)] as const

	if (source[0] < to && from < source[1]) return undefined
	// Range markers aside, the same text.
	const leaf = (node: Node): string => (node.type === nodes.marker ? "" : "￼")

	if (doc.textBetween(source[0], source[1], "\n", leaf) !== doc.textBetween(from, to, "\n", leaf)) return undefined

	return { id, source }
}

// Whether [from, to) holds part of a move: moved text, or a paragraph mark moved (or standing for a container's
// final mark) with whole paragraphs.
export function holdsMove(doc: Node, from: number, to: number): boolean {
	let found = false

	doc.nodesBetween(from, to, node => {
		if (found) return false

		if (node.isInline) {
			found = marks.move_to.isInSet(node.marks) !== undefined || marks.move_from.isInSet(node.marks) !== undefined

			return false
		}

		if (node.type === nodes.paragraph) {
			const change = paragraphChange(node)

			found = moved(node) || change?.inserted?.move === true || change?.deleted?.move === true
		}

		return !found
	})

	return found
}

// Whether a marker is a move range's that goes: any, or one of `markers` (see movePairs).
function moveMarkerGoes(markers: ReadonlySet<string> | undefined, kind: string, id: string | null): boolean {
	return MOVE_MARKERS.has(kind) && (markers === undefined || markers.has(`${kind}:${id ?? ""}`))
}

// Move range markers inside [from, to), every one or those of `markers`: a resolved move keeps none.
function collectMoveMarkers(doc: Node, from: number, to: number, markers: ReadonlySet<string> | undefined, plan: Plan): void {
	const size = doc.content.size
	const goes = (kind: string, id: string | null): boolean => moveMarkerGoes(markers, kind, id)
	const lists = (node: Node, pos: number): void => {
		for (const name of ["before", "end"]) {
			const list = node.attrs[name] as MarkerList | undefined

			if (list === undefined || !list.some(marker => goes(marker.kind, marker.id))) continue

			const kept = list.filter(marker => !goes(marker.kind, marker.id))

			plan.lists.push({ pos, name, list: kept.length === 0 ? NO_MARKERS : kept })
		}
	}

	doc.nodesBetween(Math.max(0, from), Math.min(size, to), (node, pos) => {
		if (node.type === nodes.marker) {
			if (goes(node.attrs["kind"] as string, node.attrs["id"] as string | null)) plan.markers.push(pos)

			return false
		}

		if (node.isBlock) lists(node, pos)

		return !node.isInline
	})

	if (to >= size) lists(doc, -1)
}

// ---- applying -----------------------------------------------------------------------------------------------

// Paragraphs whose mark's change goes (an accepted deletion, a rejected insertion), all there is between two tables
// that stay (or after the body's last one) but tables that go and the start of a content control: the last keeps its
// place instead of joining the table after it, the others join it. Tables with no paragraph between them are one table
// to Word and LibreOffice, which these pages would not show, and Word always keeps a paragraph after the last. Its
// change resolved, it is an untracked paragraph.
function keepBetweenTables(doc: Node, plan: Plan, removals: ReadonlyMap<number, { readonly rows: readonly number[] }>): void {
	const goes = (node: Node, pos: number): boolean => node.type === nodes.table && (removals.get(pos)?.rows.length ?? 0) >= node.childCount
	const joins = new Set(plan.joins)

	for (let k = plan.joins.length - 1; k >= 0; k--) {
		const pos = plan.joins[k] ?? -1
		const node = doc.nodeAt(pos)

		if (node?.type !== nodes.paragraph) continue

		const $pos = doc.resolve(pos)
		const parent = $pos.parent
		let index = $pos.index() + 1
		let at = pos + node.nodeSize

		for (let next = parent.maybeChild(index); next !== null && goes(next, at); next = parent.maybeChild(++index)) at += next.nodeSize

		const after = parent.maybeChild(index)

		if (after !== null && !tableEdge(after, false)) continue

		let depth = $pos.depth
		let previous: Node | null

		index = $pos.index() - 1
		at = pos

		// `at`: the end of the block looked at (out of a content control the run starts, the one before that).
		for (;;) {
			previous = $pos.node(depth).maybeChild(index)

			if (previous === null) {
				if ($pos.node(depth).type !== nodes.sdt) break

				at = $pos.before(depth)
				index = $pos.index(--depth) - 1
			} else {
				const start = at - previous.nodeSize

				if (!joins.has(start) && !goes(previous, start)) break

				at = start
				index--
			}
		}

		if (tableEdge(previous, true)) plan.joins.splice(k, 1)
	}
}

// Tables losing rows or cells, with the rows and the cells (outside those rows) that go.
function tableRemovals(plan: Plan): Map<number, { rows: number[]; cells: Plan["cells"] }> {
	const out = new Map<number, { rows: number[]; cells: Plan["cells"] }>()
	const of = (table: number): { rows: number[]; cells: Plan["cells"] } => {
		let entry = out.get(table)

		if (entry === undefined) {
			entry = { rows: [], cells: [] }
			out.set(table, entry)
		}

		return entry
	}

	for (const row of plan.rows) {
		if (!row.remove) continue

		const entry = of(row.table)

		if (!entry.rows.includes(row.row)) entry.rows.push(row.row)
	}

	for (const cell of plan.cells) if (cell.remove) of(cell.table).cells.push(cell)

	for (const entry of out.values()) entry.cells = entry.cells.filter(cell => !entry.rows.includes(cell.row))

	return out
}

// Cells that cannot go (a vertical merge runs through what would move, or a structural record of their table
// cannot resolve with them: a merge took one in), found by doing on a scratch transaction what apply does to
// their table (its property records resolved, its rows taken out): they and the table's property records stay
// as they are, counted skipped, so a resolution never half applies (widths back around cells that stay).
function keepFeasibleRemovals(
	state: EditorState,
	plan: Plan,
	accept: boolean,
	part: StoryPart,
	store: PropsStore,
	removals: Map<number, { rows: number[]; cells: Plan["cells"] }>
): void {
	for (const [pos, removal] of removals) {
		const table = state.doc.nodeAt(pos)

		if (removal.cells.length === 0 || table?.type !== nodes.table || removal.rows.length >= table.childCount) continue

		const tr = state.tr
		const items = plan.tables.filter(entry => entry.table === pos).map(entry => entry.item)

		const blocked = resolveTableChanges(tr, pos, items, accept, part, store, { rows: removal.rows, cells: removal.cells }).length > 0

		if (removal.rows.length > 0) removeTableRows(tr, pos, tr.doc.nodeAt(pos) ?? table, removal.rows, part, store)

		const now = tr.doc.nodeAt(pos)
		const cells = removal.cells.map(cell => ({ row: cell.row - removal.rows.filter(row => row < cell.row).length, index: cell.index }))

		if (!blocked && now?.type === nodes.table && canRemoveCells(tableMap(now, part, store), cells)) continue

		for (const { key } of [...removal.cells, ...plan.tables.filter(entry => entry.table === pos)]) {
			plan.resolved.delete(key)
			plan.skipped.add(key)
		}

		removal.cells = []
		spliceAll(
			plan.tables,
			0,
			plan.tables.length,
			plan.tables.filter(entry => entry.table !== pos)
		)

		if (removal.rows.length === 0) removals.delete(pos)
	}
}

// Takes rows, then cells, out of the table at `pos` (the whole table when every row goes). Cells that cannot go
// (a vertical merge runs through what would move) stay, counted skipped.
function removeFromTable(
	tr: Transaction,
	pos: number,
	removal: { rows: readonly number[]; cells: Plan["cells"] },
	part: StoryPart,
	store: PropsStore,
	plan: Plan
): void {
	const table = tr.doc.nodeAt(pos)

	if (table?.type !== nodes.table) return

	if (removal.rows.length >= table.childCount) {
		tr.delete(pos, pos + table.nodeSize)

		return
	}

	if (removal.rows.length > 0) removeTableRows(tr, pos, table, removal.rows, part, store)
	if (removal.cells.length === 0) return

	// Row indices after the rows above them went.
	const cells = removal.cells.map(cell => ({ row: cell.row - removal.rows.filter(row => row < cell.row).length, index: cell.index }))
	const now = tr.doc.nodeAt(pos) ?? table

	if (!removeCells(tr, tableMap(now, part, store), pos, cells)) {
		for (const cell of removal.cells) {
			plan.resolved.delete(cell.key)
			plan.skipped.add(cell.key)
		}
	}
}

// Takes rows out of the table at `pos`, from the bottom (some row stays).
function removeTableRows(tr: Transaction, pos: number, table: Node, rows: readonly number[], part: StoryPart, store: PropsStore): void {
	const sorted = [...rows].sort((a, b) => b - a)
	let bottom = (sorted[0] ?? 0) + 1
	let top = bottom - 1

	for (const row of sorted.slice(1)) {
		if (row === top - 1) {
			top = row

			continue
		}

		removeRows(tr, tableMap(tr.doc.nodeAt(pos) ?? table, part, store), pos, top, bottom)
		bottom = row + 1
		top = row
	}

	removeRows(tr, tableMap(tr.doc.nodeAt(pos) ?? table, part, store), pos, top, bottom)
}

// Plans with more operations than this are applied as one rebuild of the blocks they touch: a step per
// operation copies the document's block list for each (accepting a deletion of a long document that way runs
// out of memory).
export const RESOLVE_BULK = 64

function apply(state: EditorState, plan: Plan, accept: boolean, part: StoryPart, store: PropsStore): Transaction | null {
	const count =
		plan.removeMarks.length +
		plan.addMarks.length +
		plan.attrs.length +
		plan.changes.length +
		plan.deletes.length +
		plan.markers.length +
		plan.joins.length +
		plan.lists.length +
		plan.rows.length +
		plan.cells.length

	const removals = tableRemovals(plan)

	keepFeasibleRemovals(state, plan, accept, part, store, removals)
	keepBetweenTables(state.doc, plan, removals)

	if (count > RESOLVE_BULK) return applyBulk(state, plan, accept, part, store, removals)

	const tr = state.tr

	resolveTables(tr, plan, accept, part, store, removals)

	// What moves nothing first: marks and attributes.
	for (const { from, to, mark } of plan.removeMarks) tr.removeMark(from, to, mark)
	for (const { from, to, mark } of plan.addMarks) tr.addMark(from, to, mark)
	for (const { pos, name, value } of plan.attrs) {
		tr.setNodeAttribute(pos, name, value)

		// A break taken off its paragraph takes its section edit with it.
		const edit = name === "sectPr" ? marks.section_change.isInSet(tr.doc.nodeAt(pos)?.marks ?? []) : undefined

		if (edit !== undefined) tr.removeNodeMark(pos, edit)
	}

	for (const { pos, change } of plan.changes) {
		const node = tr.doc.nodeAt(pos)

		if (node !== null) setParagraphChange(tr, pos, node, change)
	}

	for (const { pos, name, list } of plan.lists) {
		if (pos < 0) tr.setDocAttribute(name, list)
		else tr.setNodeAttribute(pos, name, list)
	}

	for (const row of plan.rows)
		if (!row.remove && !plan.rows.some(other => other.remove && other.table === row.table && other.row === row.row))
			clearRowRevision(tr, row.table, row.row, row.flag)

	for (const cell of plan.cells) {
		const goes = (other: Plan["cells"][number]): boolean =>
			other.remove && other.table === cell.table && other.row === cell.row && other.index === cell.index

		if (
			!cell.remove &&
			!plan.cells.some(goes) &&
			!plan.rows.some(row => row.remove && row.table === cell.table && row.row === cell.row)
		)
			clearCellRevision(tr, cell.table, cell.row, cell.index, cell.flag)
	}

	// Then what removes content, from the end.
	const before = tr.steps.length
	const failed: number[] = []
	const steps: { pos: number; run: () => void }[] = [
		...[...removals].map(([table, removal]) => ({
			pos: table,
			run: () => removeFromTable(tr, table, removal, part, store, plan)
		})),
		...plan.deletes.map(([from, to]) => ({ pos: from, run: () => void tr.delete(from, to) })),
		// (Move ranges overlap: a marker may be listed twice.)
		...[...new Set(plan.markers)]
			.filter(pos => !plan.deletes.some(([from, to]) => pos >= from && pos < to))
			.map(pos => ({ pos, run: () => void tr.delete(pos, pos + 1) })),
		...plan.joins.map(pos => ({
			pos,
			run: () => {
				if (joinWithNext(tr, pos, plan.dropped, keepsPageBreak(plan, pos))) return

				plan.skipped.add(`p:${String(pos)}`)
				failed.push(pos)
			}
		}))
	]

	// A join at a paragraph's end comes before deletions inside it (higher position first).
	steps.sort((a, b) => b.pos - a.pos)

	for (const step of steps) step.run()

	for (const pos of failed) {
		// (With what joined it since; gone with a table or row around it: another depth, or no paragraph there.)
		const at = tr.mapping.slice(before).map(pos, -1)
		const node = tr.doc.nodeAt(at)
		const source = state.doc.nodeAt(pos)

		if (node?.type !== nodes.paragraph || source === null || tr.doc.resolve(at).depth !== state.doc.resolve(pos).depth) continue
		if (!goesLater(node, accept)) continue

		tr.setNodeAttribute(at, "revision", source.attrs["revision"])
		setParagraphChange(tr, at, tr.doc.nodeAt(at) ?? node, withMarkChange(paragraphChange(node) ?? {}, paragraphChange(source)))
	}

	return tr.docChanged ? keepRanges(state.doc, closeHistory(markInternal(tr)), plan) : null
}

// A range marker or comment reference, where it is, and whether it stands in a block's marker list (before it, or
// after its content), not inline.
interface RangeAnchor {
	readonly marker: MarkerAttrs
	readonly pos: number
	readonly listed: "before" | "end" | undefined
}

const KEPT_RANGES: ReadonlySet<string> = new Set([
	"bookmarkStart",
	"bookmarkEnd",
	"commentRangeStart",
	"commentRangeEnd",
	"commentReference",
	"permissionStart",
	"permissionEnd"
])

// Range markers (and comment references) of `doc` by key.
function rangeAnchors(doc: Node): Map<string, RangeAnchor> {
	const out = new Map<string, RangeAnchor>()
	const add = (marker: MarkerAttrs, pos: number, listed: RangeAnchor["listed"]): void => {
		if (marker.id !== null && KEPT_RANGES.has(marker.kind)) out.set(`${marker.kind}:${marker.id}`, { marker, pos, listed })
	}

	doc.descendants((node, pos) => {
		for (const name of ["before", "end"] as const) {
			const list: unknown = node.attrs[name]

			if (Array.isArray(list))
				for (const marker of list as MarkerList) add(marker, name === "before" ? pos : pos + node.nodeSize, name)
		}

		if (node.isInline) {
			for (const marker of survivorsOf(node)) add(marker, pos, undefined)

			return false
		}

		return true
	})

	return out
}

// The other end of a range marker's range (its own kind for a comment reference).
function partnerKind(kind: string): string {
	return kind.endsWith("Start") ? `${kind.slice(0, -5)}End` : kind.endsWith("End") ? `${kind.slice(0, -3)}Start` : kind
}

// What resolving took out with removed rows, tables or paragraphs of a range whose other markers stay (a comment
// started in a rejected inserted row and ended after it) goes back where the content was: the range shrinks.
// Ranges that went whole (a comment its resolution drops) stay out. `placeOf`: where an anchor's place in `before`
// is in the transaction's document.
function keepRanges(
	before: Node,
	tr: Transaction,
	plan: Plan,
	placeOf: (key: string, anchor: RangeAnchor) => number = (_key, { pos }) => tr.mapping.map(pos, -1)
): Transaction {
	const was = rangeAnchors(before)

	if (was.size === 0) return tr

	const is = rangeAnchors(tr.doc)
	// A range by its family (comment, bookmark, permission: their ids are apart) and id.
	const range = (marker: MarkerAttrs): string => `${marker.kind.slice(0, 4)}:${marker.id ?? ""}`
	const staying = new Set([...is.values()].map(({ marker }) => range(marker)))
	const lost = new Map<number, MarkerAttrs[]>()

	for (const [key, anchor] of was) {
		const marker = anchor.marker
		const comment = marker.kind.startsWith("comment")

		if (is.has(key) || (comment && plan.dropped.has(marker.id ?? "")) || !staying.has(range(marker))) continue

		// Where the content was, but never on the wrong side of the range's end that stays (a start) or of its
		// start (an end): content that went may have held one of them and not the other.
		let at = placeOf(key, anchor)
		const partner = is.get(`${partnerKind(marker.kind)}:${marker.id ?? ""}`)

		if (partner !== undefined && marker.kind.endsWith("Start"))
			at = Math.min(at, partner.listed === "end" ? partner.pos - 1 : partner.pos)
		else if (partner !== undefined && marker.kind.endsWith("End"))
			at = Math.max(at, partner.listed === "end" ? partner.pos : partner.pos + 1)

		const list = lost.get(at)

		if (list === undefined) lost.set(at, [marker])
		else list.push(marker)
	}

	if (lost.size === 0) return tr

	for (const [pos, markers] of [...lost].sort((a, b) => b[0] - a[0])) reinsert(tr, pos, markers)

	return tr
}

// ---- applying a large plan: one rebuild ----------------------------------------------------------------------

// What the plan does, by position of the node it acts on.
interface Rebuild {
	readonly marks: Map<number, { readonly remove: Mark[]; readonly add: Mark[] }>
	readonly deletes: readonly [number, number][]
	readonly markers: ReadonlySet<number>
	readonly attrs: Map<number, Record<string, unknown>>
	readonly changes: Map<number, ParagraphChange>
	readonly lists: Map<number, Record<string, MarkerList>>
	readonly joins: ReadonlySet<number>
	// Revisions cleared from rows ("table:row") and cells ("table:row:cell"): the RevisionFlag bits.
	readonly rows: Map<string, number>
	readonly cells: Map<string, number>
	// Tables every row of which goes, and tables with cells to clear (their rows are rebuilt).
	readonly gone: ReadonlySet<number>
	// Where the rebuilt document would have the tables that go (those not inside another).
	readonly goneAt: Map<number, number>
	readonly cellTables: ReadonlySet<number>
	// Every position an operation acts on, sorted (what a subtree holds is found by binary search).
	readonly positions: readonly number[]
	readonly plan: Plan
	readonly accept: boolean
}

function rebuildOf(
	state: EditorState,
	plan: Plan,
	accept: boolean,
	removals: Map<number, { rows: number[]; cells: Plan["cells"] }>
): Rebuild {
	const positions: number[] = []
	const marks = new Map<number, { remove: Mark[]; add: Mark[] }>()
	const at = <T>(map: Map<number, T>, pos: number, make: () => T): T => {
		let entry = map.get(pos)

		if (entry === undefined) {
			entry = make()
			map.set(pos, entry)
			positions.push(pos)
		}

		return entry
	}

	for (const { from, mark } of plan.removeMarks) at(marks, from, () => ({ remove: [], add: [] })).remove.push(mark)
	for (const { from, mark } of plan.addMarks) at(marks, from, () => ({ remove: [], add: [] })).add.push(mark)

	const attrs = new Map<number, Record<string, unknown>>()

	for (const { pos, name, value } of plan.attrs) at<Record<string, unknown>>(attrs, pos, () => ({}))[name] = value

	const changes = new Map<number, ParagraphChange>()

	for (const { pos, change } of plan.changes) {
		changes.set(pos, change)
		positions.push(pos)
	}

	const lists = new Map<number, Record<string, MarkerList>>()

	for (const { pos, name, list } of plan.lists) if (pos >= 0) at<Record<string, MarkerList>>(lists, pos, () => ({}))[name] = list

	const rows = new Map<string, number>()
	const cells = new Map<string, number>()
	const gone = new Set<number>()

	for (const [table, removal] of removals) {
		const node = state.doc.nodeAt(table)

		if (node !== null && removal.rows.length >= node.childCount) gone.add(table)
	}

	const removedRow = (table: number, row: number): boolean => removals.get(table)?.rows.includes(row) === true

	for (const row of plan.rows) {
		if (row.remove || removedRow(row.table, row.row)) continue

		const key = `${String(row.table)}:${String(row.row)}`

		rows.set(key, (rows.get(key) ?? 0) | row.flag)
		positions.push(row.table)
	}

	for (const cell of plan.cells) {
		if (cell.remove || removedRow(cell.table, cell.row)) continue
		if (removals.get(cell.table)?.cells.some(other => other.row === cell.row && other.index === cell.index) === true) continue

		const key = `${String(cell.table)}:${String(cell.row)}:${String(cell.index)}`

		cells.set(key, (cells.get(key) ?? 0) | cell.flag)
		positions.push(cell.table)
	}

	for (const table of removals.keys()) positions.push(table)
	for (const pos of plan.joins) positions.push(pos)
	for (const pos of plan.markers) positions.push(pos)
	for (const [from] of plan.deletes) positions.push(from)

	positions.sort((a, b) => a - b)

	return {
		marks,
		deletes: [...plan.deletes].sort((a, b) => a[0] - b[0]),
		markers: new Set(plan.markers),
		attrs,
		changes,
		lists,
		joins: new Set(plan.joins),
		rows,
		cells,
		gone,
		goneAt: new Map(),
		cellTables: new Set([...cells.keys()].map(key => Number(key.split(":")[0]))),
		positions,
		plan,
		accept
	}
}

// Whether an operation acts inside [from, to).
function touches(rebuild: Rebuild, from: number, to: number): boolean {
	const positions = rebuild.positions
	let low = 0
	let high = positions.length

	while (low < high) {
		const middle = (low + high) >> 1

		if ((positions[middle] ?? 0) < from) low = middle + 1
		else high = middle
	}

	return low < positions.length && (positions[low] ?? 0) < to
}

function deletedAt(rebuild: Rebuild, pos: number): boolean {
	const deletes = rebuild.deletes
	let low = 0
	let high = deletes.length

	while (low < high) {
		const middle = (low + high) >> 1

		if ((deletes[middle]?.[0] ?? 0) <= pos) low = middle + 1
		else high = middle
	}

	const range = deletes[low - 1]

	return range !== undefined && pos < range[1]
}

// A row or cell without its tracked insertion or deletion (`flags`), as clearRowRevision and clearCellRevision
// leave it.
function withoutRevision(node: Node, flags: number): Node {
	const row = node.type === nodes.table_row
	const type = row ? marks.row_props : marks.cell_props
	const value: RowOverrides | CellOverrides = row ? rowOverrides(node) : cellOverrides(node)
	const rest: Record<string, unknown> = {}

	for (const [key, entry] of Object.entries(value))
		if (
			entry !== undefined &&
			!(key === "ins" && (flags & RevisionFlag.Inserted) !== 0) &&
			!(key === "del" && (flags & RevisionFlag.Deleted) !== 0)
		)
			rest[key] = entry

	return node.type.create(
		{ ...node.attrs, revision: (node.attrs["revision"] as number) & ~flags },
		node.content,
		Object.keys(rest).length === 0 ? type.removeFromSet(node.marks) : type.create({ value: rest }).addToSet(node.marks)
	)
}

// The children of `parent` (content at `start`, written at `out`) rebuilt, with joined paragraphs joined.
// `row`: the table and row index when `parent` is a row; `table`: the table's position when it is a table.
// `placed`: where the tables left to the steps after the rebuild end up.
function rebuildChildren(
	rebuild: Rebuild,
	parent: Node,
	start: number,
	out: number,
	context: { readonly table?: number; readonly row?: { readonly table: number; readonly index: number } },
	placed: Map<number, number>,
	fill = true
): Node[] {
	const children: Node[] = []
	let size = 0
	// The paragraphs so far joined with what follows them, and where they were.
	const pending: { readonly node: Node; readonly pos: number; readonly source: Node }[] = []
	// The tables that go behind them, and the number of them before each.
	const passed: { readonly pos: number; readonly behind: number }[] = []
	// The next paragraph keeps its properties; markers between the two stand at the join, inline.
	const joined = (next: Node): Node =>
		pending.reduceRight((after, { node, pos }) => {
			const between = betweenNodes(rebuild.plan.dropped, after.attrs["before"] as MarkerList)

			return joinedParagraph(node, after, between, keepsPageBreak(rebuild.plan, pos))
		}, next)
	// No paragraph follows the pending ones: from the last, those left empty go where `goes` (their markers returned),
	// and what is before joins the first that stays (joinWithNext).
	const settle = (goes: (node: Node) => boolean): MarkerList => {
		const carry: MarkerList[] = []
		let last = pending.pop()

		while (last !== undefined && last.node.content.size === 0 && goes(last.node)) {
			carry.unshift(last.node.attrs["before"] as MarkerList)
			last = pending.pop()
		}

		if (last !== undefined) {
			let kept = joined(last.node)

			if (goesLater(kept, rebuild.accept))
				kept = kept.type.create(
					{ ...kept.attrs, revision: last.source.attrs["revision"] as number },
					kept.content,
					withParagraphChange(kept.marks, withMarkChange(paragraphChange(kept) ?? {}, paragraphChange(last.source)))
				)

			rebuild.plan.skipped.add(`p:${String(last.pos)}`)
			children.push(kept)
			size += kept.nodeSize

			for (const { pos, behind } of passed) if (behind > pending.length) rebuild.goneAt.set(pos, out + size)
		}

		pending.length = 0
		passed.length = 0

		return carry.flat()
	}

	parent.forEach((child, offset, index) => {
		const pos = start + offset

		// A table that goes: what was joined with it joins what follows.
		if (child.type === nodes.table && rebuild.gone.has(pos)) {
			rebuild.goneAt.set(pos, out + size)
			passed.push({ pos, behind: pending.length })

			return
		}

		// The markers of paragraphs that go with no paragraph after them go to the block after them.
		const carry = pending.length > 0 && child.type !== nodes.paragraph ? settle(() => "before" in child.attrs) : []

		let node =
			touches(rebuild, pos, pos + child.nodeSize) || (context.table !== undefined && rebuild.cellTables.has(context.table))
				? rebuildNode(
						rebuild,
						child,
						pos,
						out + size,
						context.table === undefined ? {} : { row: { table: context.table, index } },
						placed
					)
				: child
		const key =
			context.table !== undefined
				? `${String(context.table)}:${String(index)}`
				: context.row === undefined
					? undefined
					: `${String(context.row.table)}:${String(context.row.index)}:${String(index)}`
		const flags = key === undefined ? 0 : context.table !== undefined ? (rebuild.rows.get(key) ?? 0) : (rebuild.cells.get(key) ?? 0)

		if (flags !== 0) node = withoutRevision(node, flags)

		if (carry.length > 0)
			node = node.type.create(
				{ ...node.attrs, before: [...carry, ...(node.attrs["before"] as MarkerList)] },
				node.content,
				node.marks
			)

		if (node.type === nodes.paragraph && rebuild.joins.has(pos)) {
			pending.push({ node, pos, source: child })

			return
		}

		if (pending.length > 0) {
			node = joined(node)
			pending.length = 0
		}

		passed.length = 0
		children.push(node)
		size += node.nodeSize
	})

	// Left empty last in the body, a joined paragraph goes (see joinWithNext).
	settle(
		node =>
			parent.type === nodes.doc &&
			(node.attrs["before"] as MarkerList).length === 0 &&
			(children.length > 0 || pending.length > 0 || !fill)
	)

	// A container left empty gets what its content needs (a table that went was its only block).
	if (children.length === 0 && fill) parent.type.contentMatch.fillBefore(Fragment.empty, true)?.forEach(node => children.push(node))

	return children
}

function rebuildNode(
	rebuild: Rebuild,
	node: Node,
	pos: number,
	out: number,
	context: { readonly row?: { readonly table: number; readonly index: number } },
	placed: Map<number, number>
): Node {
	let content = node.content

	if (node.isTextblock) {
		const inline: Node[] = []
		let changed = false

		node.forEach((child, offset) => {
			const at = pos + 1 + offset

			if (deletedAt(rebuild, at) || rebuild.markers.has(at)) {
				changed = true

				return
			}

			const ops = rebuild.marks.get(at)
			let set = child.marks

			if (ops !== undefined) {
				for (const mark of ops.remove) set = mark.removeFromSet(set)
				for (const mark of ops.add) if (node.type.allowsMarkType(mark.type)) set = mark.addToSet(set)
			}

			if (set !== child.marks) changed = true

			// An atom's attributes (a field's tracked update resolved).
			const attrs = child.isText ? undefined : rebuild.attrs.get(at)

			if (attrs !== undefined) {
				changed = true
				inline.push(child.type.create({ ...child.attrs, ...attrs }, child.content, set))
			} else {
				inline.push(set === child.marks ? child : child.mark(set))
			}
		})

		if (changed) content = Fragment.fromArray(inline)
	} else if (!node.isLeaf && node.content.size > 0) {
		if (node.type === nodes.table) placed.set(pos, out)

		const children = rebuildChildren(
			rebuild,
			node,
			pos + 1,
			out + 1,
			node.type === nodes.table
				? { table: pos }
				: node.type === nodes.table_row && context.row !== undefined
					? { row: context.row }
					: {},
			placed
		)

		content = Fragment.fromArray(children)
	}

	const attrs = rebuild.attrs.get(pos)
	const lists = rebuild.lists.get(pos)
	const change = rebuild.changes.get(pos)

	if (attrs === undefined && lists === undefined && change === undefined) return content === node.content ? node : node.copy(content)

	const nodeMarks = change === undefined ? node.marks : withParagraphChange(node.marks, change)

	return node.type.create(
		{ ...node.attrs, ...attrs, ...lists },
		content,
		// A break taken off its paragraph takes its section edit with it.
		attrs?.["sectPr"] === NO_SOURCE ? marks.section_change.removeFromSet(nodeMarks) : nodeMarks
	)
}

function applyBulk(
	state: EditorState,
	plan: Plan,
	accept: boolean,
	part: StoryPart,
	store: PropsStore,
	removals: Map<number, { rows: number[]; cells: Plan["cells"] }>
): Transaction | null {
	const tr = state.tr

	// Positions stay: the rebuild reads the document they left.
	resolveTables(tr, plan, accept, part, store, removals)

	const doc = tr.doc
	const rebuild = rebuildOf(state, plan, accept, removals)
	const low = rebuild.positions[0]
	const high = rebuild.positions[rebuild.positions.length - 1]
	const placed = new Map<number, number>()

	if (low !== undefined && high !== undefined) {
		// The top-level blocks the operations touch, and those a join at the end of the last one takes in (past
		// tables that go).
		let first = -1
		let last = -1
		let from = 0
		let to = 0

		doc.forEach((child, offset, index) => {
			if (offset + child.nodeSize <= low || offset > high) return

			if (first < 0) {
				first = index
				from = offset
			}

			last = index
			to = offset + child.nodeSize
		})

		while (first >= 0 && last + 1 < doc.childCount) {
			const child = doc.child(last)
			const at = to - child.nodeSize

			if (!(child.type === nodes.paragraph && rebuild.joins.has(at)) && !(child.type === nodes.table && rebuild.gone.has(at))) break

			last++
			to += doc.child(last).nodeSize
		}

		if (first >= 0) {
			const range = doc.copy(doc.content.cut(from, to))
			const children = rebuildChildren(rebuild, range, from, from, {}, placed, from === 0 && to === doc.content.size)

			tr.replaceWith(from, to, children)
		}
	}

	const rebuilt = tr.doc
	const steps = tr.steps.length

	// Rows and cells that go from tables that stay (by their positions now), from the end. A table inside one that
	// went has no place.
	for (const [table, removal] of [...removals].sort((a, b) => b[0] - a[0])) {
		const at = placed.get(table)

		if (at !== undefined) removeFromTable(tr, at, removal, part, store, plan)
	}

	for (const { pos, name, list } of plan.lists) if (pos < 0) tr.setDocAttribute(name, list)

	if (!tr.docChanged) return null

	// The rebuild replaced the blocks at once, which maps every position in them to their start: an anchor's place
	// is read from the rebuilt document (rows that went were still in it), or is that of the table that went with it.
	let anchors: Map<string, RangeAnchor> | undefined

	return keepRanges(state.doc, closeHistory(markInternal(tr)), plan, (key, { pos, listed }) => {
		anchors ??= rangeAnchors(rebuilt)

		const at = anchors.get(key)?.pos ?? goneTableAt(state.doc, rebuild.goneAt, listed === "end" ? pos - 1 : pos)

		return at === undefined ? tr.mapping.map(pos, -1) : tr.mapping.slice(steps).map(at, -1)
	})
}

// The rebuilt place of the table that went with what stood at `pos` (in it, or right before it).
function goneTableAt(doc: Node, goneAt: ReadonlyMap<number, number>, pos: number): number | undefined {
	const $pos = doc.resolve(pos)

	for (let depth = 1; depth <= $pos.depth; depth++) {
		const at = goneAt.get($pos.before(depth))

		if (at !== undefined) return at
	}

	return goneAt.get(pos)
}

const NO_DROPPED: ReadonlySet<string> = new Set()

// Joins the paragraph at `pos` with the next one, which keeps its properties (the joined paragraph ends with
// the next one's mark); markers before the first stay before the joined one. Without a paragraph after it,
// a paragraph left empty goes (its markers to the block after it; last in the body, only without markers);
// otherwise it stays: false.
export function joinWithNext(tr: Transaction, pos: number, dropped: ReadonlySet<string> = NO_DROPPED, keepsBreak = false): boolean {
	const node = tr.doc.nodeAt(pos)

	if (node?.type !== nodes.paragraph) return false

	const end = pos + node.nodeSize
	const next = tr.doc.nodeAt(end)

	if (next?.type !== nodes.paragraph) {
		const $pos = tr.doc.resolve(pos)
		const before = node.attrs["before"] as MarkerList

		if (node.content.size > 0 || $pos.parent.childCount < 2) return false

		if (next === null) {
			if (before.length > 0 || $pos.depth > 0) return false

			tr.delete(pos, end)

			return true
		}

		if (!("before" in next.attrs)) return false

		tr.delete(pos, end)

		if (before.length > 0) tr.setNodeAttribute(pos, "before", [...before, ...(next.attrs["before"] as MarkerList)])

		return true
	}

	// Markers between the two (the next one's `before`) stand where they were: at the join, inline.
	const between = betweenNodes(dropped, next.attrs["before"] as MarkerList)

	tr.replaceWith(pos, end + next.nodeSize, joinedParagraph(node, next, between, keepsBreak))

	return true
}

// The paragraph `node` and `next` make, with what stands `between` them. `keepsBreak`: see PageBreaks.
function joinedParagraph(node: Node, next: Node, between: readonly Node[], keepsBreak: boolean): Node {
	return next.type.create(
		{
			...next.attrs,
			before: node.attrs["before"],
			...(keepsBreak ? { pageBreakBefore: node.attrs["pageBreakBefore"] as boolean | null } : {})
		},
		node.content.append(Fragment.fromArray(between)).append(next.content),
		next.marks
	)
}

export type { ReviewEntry }
