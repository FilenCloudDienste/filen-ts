import type { Node, ResolvedPos } from "prosemirror-model"
import { Selection } from "prosemirror-state"
import { Region, SOURCE_INTS, SourceInt, type PageDisplayList, type RevisionAuthors } from "../layout/index"
import { LINE_INTS, LineInt } from "../../text/index"
import { ref } from "../layout/edits"
import { modelAuthors } from "../layout/styles"
import { equationChangeOf, storyHasTrackedEquations } from "../math/edit"
import { MAX_COMMENT_CHARS, MAX_PREVIEW, MAX_RECTS, commentDateOf, preview, wallDateOf } from "../model/comments"
import { reviewIndexWanted, storyReviewIndex } from "../review/accept"
import { docxComments, type DocxComment as StoreComment, type DocxComments } from "../review/comments"
import { paragraphChangeFormat, textFormatChanges, type EditFormatItem } from "../review/formatChanges"
import { ReviewKind, type ReviewEntry, type ReviewIndex } from "../review/index"
import {
	TEXT_KINDS,
	blockAt,
	blockKind,
	blockStamps,
	finalSectionEntry,
	finalSectionStamp,
	lastTextEnd,
	stampedAuthors,
	textStamp,
	type Stamp
} from "../review/stamps"
import { docxSchema } from "../edit/schema"
import type { DocxEditorSession } from "../edit/session"
import type { DocxStyles } from "../styles/index"
import type { PagedEditor } from "./editor"
import { MarkBoxes, type Affinity, type CaretBox, type PagedGeometry } from "./geometry"

// The comments and tracked changes of a document being edited, live: what a viewer's annotations hold
// (dom/docx/annotations.ts DocxAnnotations, the same shape), read from each story's review index and comments,
// with boxes on the pages laid out so far. Made by the view that shows them (never by the editor itself), and
// read again only for the pages whose version changed.

export type { EditFormatColor, EditFormatItem, EditFormatTab, EditFormatToggle } from "../review/formatChanges"

export interface EditAnnotationRun {
	readonly text: string
	readonly bold: boolean
	readonly italic: boolean
	readonly underline: boolean
	readonly strike: boolean
}

export interface EditAnnotationComment {
	// w:id, as written.
	readonly id: string
	// Index into the authors, or -1 when the comment names none.
	readonly author: number
	readonly initials: string
	// ISO 8601 as the document records it: UTC (with "Z") where known, else its author's wall-clock time (no zone), or "".
	readonly date: string
	// The comment's paragraphs, each its runs.
	readonly paragraphs: readonly (readonly EditAnnotationRun[])[]
	// The comment this one replies to (index into comments), or -1.
	readonly parent: number
	// Resolved (commentsExtended w15:done).
	readonly done: boolean
	// The commented text's boxes: rects [firstRect, firstRect + rectCount). None where it is not laid out (or,
	// live, not on the pages read).
	readonly firstRect: number
	readonly rectCount: number
}

export type EditAnnotationRevisionKind = "insertion" | "deletion" | "moveFrom" | "moveTo" | "formatting"

// What a change applies to: text runs, a paragraph (its mark, properties or numbering), a table (rows,
// cells, properties) or a section's properties.
export type EditAnnotationRevisionTarget = "text" | "paragraph" | "table" | "section"

export interface EditAnnotationRevision {
	readonly kind: EditAnnotationRevisionKind
	readonly target: EditAnnotationRevisionTarget
	readonly author: number
	// Its author's wall-clock time (ISO 8601, no zone), or "".
	readonly date: string
	// The inserted, deleted or moved text (shortened), "" for formatting.
	readonly text: string
	// Formatting: the WordprocessingML properties that changed (local names: "b", "sz", "jc"...), where known.
	readonly properties: readonly string[]
	// Live annotations only: what a formatting change changed, as Word lists it (empty for other kinds).
	readonly format: readonly EditFormatItem[]
	readonly firstRect: number
	readonly rectCount: number
	// Live annotations only: the change's id (what review.accept and review.reject take) and its story.
	readonly id: string
	readonly story: number
}

// Boxes of annotated text: four floats per box (x, y, width, height on its page), the page in rectPages.
export interface EditAnnotationData {
	readonly authors: readonly string[]
	// A comment or change without an author was met (its author -1).
	readonly unnamed: boolean
	// Every comment anchored in the document as edited: threads in document order, each its first comment and
	// then its replies.
	readonly comments: readonly EditAnnotationComment[]
	// The tracked changes with text on the pages read, one per change however many pieces it has.
	readonly revisions: readonly EditAnnotationRevision[]
	readonly rectPages: Int32Array
	readonly rectFloats: Float32Array
}

// Text read for a preview (a long insertion is not read whole).
const PREVIEW_READ = 4 * MAX_PREVIEW
// Numbers per box while gathering: page, x, y, width, height.
const BOX = 5
// A change of up to this many ranges keeps its boxes per page (see boxesOf).
const KEPT_RANGES = 8

interface Range {
	readonly from: number
	readonly to: number
	// Index of the list the boxes go to.
	readonly owner: number
}

// The pages annotations are placed on: the editor's own, or others showing its document (PagedEditor.pagesApart).
export interface AnnotatedPages {
	readonly pageCount: number
	pageInfo(index: number): PageDisplayList | undefined
	storyOnPages(story: number): { readonly session: DocxEditorSession; readonly geometry: PagedGeometry } | undefined
}

// The stories whose boxes can be found, with their geometry.
interface Located {
	readonly session: DocxEditorSession
	readonly geometry: PagedGeometry
	readonly story: number
	// The pages read that show the story.
	readonly pages: readonly number[]
}

// What the layout lays a paragraph out as (StoryEdits.keyOf).
interface ParagraphKey {
	readonly part: number
	readonly item: number
}

interface Change {
	readonly story: Located
	readonly id: string
	readonly kind: EditAnnotationRevisionKind
	readonly target: EditAnnotationRevisionTarget
	readonly stamp: Stamp
	readonly text: string
	readonly format: readonly EditFormatItem[]
	readonly ranges: Range[]
	readonly points: number[]
	// Boxes found already (a story read page by page from its cache, or boxChanges), else found from ranges and points.
	boxes?: number[]
}

const NO_FORMAT: readonly EditFormatItem[] = []

// A story's comments (by id, numbered) and changes with all their ranges, owners the comments then the changes. What
// formatting changes list is told by the styles as they were (`styles`, another object once one changes).
interface StoryReview {
	readonly styles: DocxStyles
	readonly ids: ReadonlyMap<string, number>
	readonly changes: readonly (readonly [string, Change])[]
	readonly ranges: readonly Range[]
}

// Kept by the page's content token (PageDisplayList.content), not the page: an evicted page keeps the token and the
// page laid out again from it shows the same, while holding the page would keep what eviction drops.
interface KeptBoxes {
	readonly content: object
	readonly key: string
	readonly boxes: readonly number[]
}

// The boxes of a page's changes by their ranges' places from the page's first position, kept while the page is
// laid out as before: those of the last read that boxed any, and those of the read before (moved over when used;
// the rest dropped).
interface KeptChangeBoxes {
	readonly content: object
	read: number
	current: Map<string, readonly number[]>
	previous: Map<string, readonly number[]>
}

interface StoryPage {
	readonly content: object | undefined
	readonly doc: Node
	readonly styles: DocxStyles
	readonly comments: ReadonlyMap<string, readonly number[]>
	readonly changes: readonly { readonly key: string; readonly change: Change; readonly boxes: readonly number[] }[]
}

// A comment's plain text (paragraphs on line feeds, line breaks U+2028) as paragraphs of one run each.
function plainParagraphs(text: string): EditAnnotationRun[][] {
	const out: EditAnnotationRun[][] = []

	for (const paragraph of text.slice(0, MAX_COMMENT_CHARS).split("\n")) {
		const flat = paragraph.replaceAll(" ", "\n")

		out.push(flat.length === 0 ? [] : [{ text: flat, bold: false, italic: false, underline: false, strike: false }])
	}

	while (out.length > 0 && (out[out.length - 1]?.length ?? 0) === 0) out.pop()

	return out
}

export class EditAnnotations {
	readonly editor: PagedEditor
	private readonly pages: AnnotatedPages
	private readonly store: DocxComments
	private readonly listeners = new Set<() => void>()
	private readonly stops: (() => void)[] = []
	private readonly pageVersions: number[] = []
	private readonly boxes = new MarkBoxes()
	// Reviewers numbered as the layout numbers them (one colour per author in the text and the margin).
	private readonly numbered: RevisionAuthors
	// Each story's review index as readAuthors last read it (ReviewIndex.version).
	private readonly authorVersions = new WeakMap<DocxEditorSession, number>()
	private readonly pageStories = new WeakMap<object, readonly number[]>()
	private readonly sourceStories = new Map<number, boolean>()
	private readonly commentBases = new WeakMap<StoreComment, Pick<EditAnnotationComment, "initials" | "date" | "paragraphs">>()
	// What other stories show per page (see storyPage).
	private readonly storyPages = new WeakMap<PagedGeometry, Map<number, StoryPage>>()
	// What a story holds, kept while the story is unchanged (a relayout of its page boxes it again only).
	private readonly storyReviews = new WeakMap<Node, StoryReview>()
	// Boxes of each change's few ranges per page, kept while the page and their places are the same.
	private readonly storyBoxes = new WeakMap<PagedGeometry, Map<number, KeptChangeBoxes>>()
	// Boxes of the comments of the body (or the story being edited) per page (see commentBoxesOf).
	private readonly commentPages = new WeakMap<PagedGeometry, Map<number, KeptBoxes>>()
	// The sources of each paragraph (ref of its part and item) on the pages of the read under way.
	private sources = new WeakMap<PageDisplayList, Map<number, number[]>>()
	// The store's comments in order, kept while it is unchanged.
	private flat: { readonly version: number; readonly list: readonly StoreComment[]; readonly order: ReadonlyMap<string, number> } = {
		version: -1,
		list: [],
		order: new Map()
	}
	private readonly formats = new WeakMap<
		Node,
		{ readonly styles: DocxStyles; readonly style: string | undefined; readonly format: readonly EditFormatItem[] }
	>()
	// The document's styles as last told of (see the constructor).
	private knownStyles: DocxStyles
	private global = 0
	// The comments or styles changed while pages are still to be laid out again (see the constructor).
	private held = false
	private reads = 0
	private queued = false
	private disposed = false

	constructor(editor: PagedEditor, pages: AnnotatedPages = editor) {
		this.editor = editor
		this.pages = pages
		this.store = docxComments(editor)
		this.numbered = modelAuthors(editor.edits.model)
		this.knownStyles = this.styles
		this.stops.push(
			editor.subscribe(event => {
				// A style renamed or changed: what formatting changes list may differ on pages not laid out again. Told
				// before the command that did it is done, whose edits may still lay pages out: held until then.
				if (this.knownStyles !== this.styles) {
					this.knownStyles = this.styles
					this.held = true
					this.notify()
				}

				if (event.type === "pages") {
					for (const page of event.changed) this.pageVersions[page] = (this.pageVersions[page] ?? 0) + 1

					this.release()
					this.notify()
				} else if (event.type === "story") {
					this.global++
					this.notify()
				}
			}),
			this.store.subscribe(() => {
				// Text an edit changed has no boxes until its page is laid out again: the pages are read again then, as
				// each is and all of them once layout has caught up. The comments themselves are told at once.
				this.held = true
				this.release()
				this.notify()
			})
		)
	}

	// Changes whenever what page `page` shows of the annotations changes (an edit, a relayout of the page).
	pageVersion(page: number): number {
		return this.global + (this.pageVersions[page] ?? 0)
	}

	// The reviewers met so far by colour index (the one list, appended to in place), and whether a comment or change
	// without an author was met.
	get authors(): Pick<RevisionAuthors, "names" | "unnamed"> {
		return this.numbered
	}

	// Numbers who commented and who recorded changes in the session where no page does (Mobile view lays none out). A
	// story's changes are read again only after its entries changed. Nothing while pages are laid out: reading them does.
	readAuthors(): void {
		if (!this.editor.suspended) return

		for (const comment of this.flatComments().list) this.numbered.index(comment.author)

		for (const session of this.editor.sessions) {
			const index = this.index(session)

			if (index === undefined || index.revisionCount === 0 || this.authorVersions.get(session) === index.version) continue

			this.authorVersions.set(session, index.version)

			for (const author of stampedAuthors(session)) this.numbered.index(author)
		}
	}

	// The annotations now, with boxes on pages `pages` (the ones mounted) only. `changes: false` reads no tracked
	// change, `comments: false` boxes no comment (each is listed without boxes).
	read(pages: readonly number[], options?: { readonly comments?: boolean; readonly changes?: boolean }): EditAnnotationData {
		this.reads++
		this.sources = new WeakMap()

		const located = this.located(pages)
		const { list: flat, order } = this.flatComments()
		const boxComments = options?.comments !== false
		const readChanges = options?.changes !== false
		const commentBoxes: number[][] = flat.map(() => [])
		const changes = new Map<string, Change>()
		const seen = new Set<string>()
		const evicted = pages.some(page => this.pages.pageInfo(page)?.resident === false)

		for (const story of located) {
			const index = this.index(story.session)

			if (index === undefined) continue

			if (story.session === this.editor.body.session || story.session === this.editor.session) {
				if (boxComments) this.commentBoxesOf(story.geometry, index, order, story.pages, commentBoxes)

				if (readChanges && index.revisionCount > 0) {
					const gather = (): void => {
						for (const page of story.pages) this.pageChanges(story, index, page, changes, seen)
					}

					if (evicted)
						story.geometry.read(() => {
							gather()
							this.boxChanges(
								story,
								[...changes.values()].filter(change => change.story === story)
							)
						})
					else gather()
				}

				continue
			}

			// Another story (a note, a header): what it shows on each page, kept while the page and the story are.
			for (const page of story.pages) {
				const found = this.storyPage(story, index, page)

				if (boxComments) for (const [id, boxes] of found.comments) commentBoxes[order.get(id) ?? -1]?.push(...boxes)

				if (!readChanges) continue

				for (const { key, change, boxes } of found.changes) {
					const known = changes.get(key)

					if (known === undefined) changes.set(key, { ...change, boxes: [...boxes] })
					else known.boxes?.push(...boxes)
				}
			}
		}

		const rectPages: number[] = []
		const rectFloats: number[] = []
		const authors = this.numbered
		const comments = this.commentsOf(flat, order, commentBoxes, rectPages, rectFloats)
		const revisions: EditAnnotationRevision[] = []
		const owned: number[][] = [[]]
		const repeats = new Map<PagedGeometry, boolean>()

		for (const change of changes.values()) {
			const boxes = change.boxes ?? owned[0] ?? []

			if (change.boxes === undefined) {
				boxes.length = 0

				const geometry = change.story.geometry
				let repeating = repeats.get(geometry)

				if (repeating === undefined && change.points.length > 0) {
					repeating = pages.some(page => this.repeatsRows(geometry, page))
					repeats.set(geometry, repeating)
				}

				this.boxesOf(geometry, change.ranges, pages, owned)
				addPoints(change, pages, boxes, point =>
					repeating !== true || pages.some(page => this.mayShow(geometry, point, page)) ? geometry.locate(point, -1) : undefined
				)
			}

			if (boxes.length === 0) continue

			const first = rectPages.length

			pack(boxes, rectPages, rectFloats)
			revisions.push({
				kind: change.kind,
				target: change.target,
				author: authors.index(change.stamp.author),
				date: wallDateOf(change.stamp.date),
				text: change.text,
				properties: [],
				format: change.format,
				firstRect: first,
				rectCount: rectPages.length - first,
				id: change.id,
				story: change.story.story
			})
		}

		return {
			authors: authors.names,
			unnamed: authors.unnamed,
			comments,
			revisions,
			rectPages: Int32Array.from(rectPages),
			rectFloats: Float32Array.from(rectFloats)
		}
	}

	// The comments now, each with one box (on any page): where its text starts. Reads no tracked change and boxes
	// no range: what notes placed at the comments need.
	readStarts(): EditAnnotationData {
		const editor = this.editor
		const located = this.located(Array.from({ length: this.pages.pageCount }, (_, page) => page))
		const { list: flat, order } = this.flatComments()
		const starts: number[][] = flat.map(() => [])

		for (const story of located) {
			const index = this.index(story.session)

			if (index === undefined || index.commentCount === 0) continue

			if (story.session === editor.body.session || story.session === editor.session) {
				// The pages a run at a time, none kept laid out.
				story.geometry.read(() => {
					for (const range of commentRanges(index, order)) {
						const out = starts[range.owner]

						if (out === undefined || out.length > 0) continue

						// Text the view hides: where it would start, as the line before ends.
						const caret = story.geometry.locate(range.from, 1) ?? story.geometry.locate(range.from, -1)

						if (caret !== undefined) out.push(caret.page, caret.x, caret.top, caret.width ?? 0, caret.height)
					}
				})

				continue
			}

			for (const page of story.pages) {
				for (const [id, boxes] of this.storyPage(story, index, page).comments) {
					const out = starts[order.get(id) ?? -1]

					if (out !== undefined && out.length === 0) out.push(...boxes.slice(0, BOX))
				}
			}
		}

		const rectPages: number[] = []
		const rectFloats: number[] = []

		return {
			authors: this.numbered.names,
			comments: this.commentsOf(flat, order, starts, rectPages, rectFloats),
			// After the comments: one without an author is met there.
			unnamed: this.numbered.unnamed,
			revisions: [],
			rectPages: Int32Array.from(rectPages),
			rectFloats: Float32Array.from(rectFloats)
		}
	}

	// The tracked change at `pos` of story `story` (index), for a hover card or the caret's change.
	changeAt(story: number, pos: number): ReviewEntry | undefined {
		const session = this.editor.sessions.find(candidate => candidate.story.story.index === story)
		const index = session === undefined ? undefined : this.index(session)

		return index === undefined || index.revisionCount === 0 ? undefined : index.changeAt(pos)
	}

	// Hears once per burst of changes that alter what read() returns.
	subscribe(listener: () => void): () => void {
		this.listeners.add(listener)

		return () => {
			this.listeners.delete(listener)
		}
	}

	// Stops listening to the editor.
	dispose(): void {
		this.disposed = true

		for (const stop of this.stops.splice(0)) stop()

		this.listeners.clear()
	}

	// ---- internals ----------------------------------------------------------------------------------------

	// Has every page read again for what changed (see held), once layout has caught up or shows nothing.
	private release(): void {
		if (!this.held || !(this.editor.settled || this.editor.suspended)) return

		this.held = false
		this.global++
	}

	// The document's styles with those edits created or changed.
	private get styles(): DocxStyles {
		return this.editor.body.session.context.resolver.styles
	}

	// The store's comments in order (threads, each its first comment and then its replies), kept while it is unchanged.
	private flatComments(): EditAnnotations["flat"] {
		const version = this.store.version

		if (this.flat.version !== version) {
			const list: StoreComment[] = []

			for (const thread of this.store.threads()) list.push(thread.comment, ...thread.replies)

			this.flat = { version, list, order: new Map(list.map((comment, k) => [comment.id, k])) }
		}

		return this.flat
	}

	// The comments `flat` with their boxes (per comment, page, x, y, width, height each) packed into the rects.
	private commentsOf(
		flat: readonly StoreComment[],
		order: ReadonlyMap<string, number>,
		boxes: readonly (readonly number[])[],
		rectPages: number[],
		rectFloats: number[]
	): EditAnnotationComment[] {
		const authors = this.numbered

		return flat.map((comment, k): EditAnnotationComment => {
			const first = rectPages.length

			pack(boxes[k] ?? [], rectPages, rectFloats)

			let base = this.commentBases.get(comment)

			// Read once per comment as the store has it (the same object while it is unchanged).
			if (base === undefined) {
				base = {
					initials: comment.initials?.trim() ?? "",
					date: commentDateOf(comment),
					paragraphs: plainParagraphs(comment.text)
				}
				this.commentBases.set(comment, base)
			}

			return {
				id: comment.id,
				author: authors.index(comment.author),
				...base,
				parent: comment.parentId === undefined ? -1 : (order.get(comment.parentId) ?? -1),
				done: comment.done,
				firstRect: first,
				rectCount: rectPages.length - first
			}
		})
	}

	private notify(): void {
		if (this.queued || this.disposed) return

		this.queued = true
		void Promise.resolve().then(() => {
			this.queued = false

			if (this.disposed) return

			this.release()

			for (const listener of [...this.listeners]) listener()
		})
	}

	// The stories whose boxes are read: the body, the story being edited, and the other stories laid out on the
	// pages read (headers, footers, notes, text boxes) that may hold comments or changes. Those get their session
	// (and geometry) on first read; one without anything to show never does.
	private located(pages: readonly number[]): Located[] {
		const editor = this.editor
		const bodyStory = editor.body.session.story.story.index
		const own = (story: number, geometry: PagedGeometry): PagedGeometry => this.pages.storyOnPages(story)?.geometry ?? geometry
		const out: Located[] = [{ session: editor.body.session, geometry: own(bodyStory, editor.body.geometry), story: bodyStory, pages }]
		const others = new Map<
			number,
			{ readonly session: DocxEditorSession; readonly geometry: PagedGeometry; readonly pages: number[] }
		>()
		const skipped = new Set<number>([bodyStory])

		if (editor.session !== editor.body.session) {
			out.push({
				session: editor.session,
				geometry: own(editor.activeStory, editor.geometry),
				story: editor.activeStory,
				pages
			})
			skipped.add(editor.activeStory)
		}

		let sessions: Set<number> | undefined

		for (const page of pages) {
			for (const story of this.storiesOn(page)) {
				if (skipped.has(story)) continue

				let found = others.get(story)

				if (found === undefined) {
					sessions ??= new Set(editor.sessions.map(session => session.story.story.index))

					const on = sessions.has(story) || this.sourceReview(story) ? this.pages.storyOnPages(story) : undefined

					if (on === undefined) {
						skipped.add(story)

						continue
					}

					found = { session: on.session, geometry: on.geometry, pages: [] }
					others.set(story, found)
				}

				found.pages.push(page)
			}
		}

		for (const [story, found] of others) out.push({ ...found, story })

		return out
	}

	// The stories other than the body a page shows, from its sources (once per layout of the page; an evicted page
	// keeps its sources).
	private storiesOn(page: number): readonly number[] {
		const list = this.pages.pageInfo(page)

		if (list === undefined) return []

		let stories = this.pageStories.get(list.content)

		if (stories === undefined) {
			const body = this.editor.body.session.story.story.index
			const found = new Set<number>()

			for (let source = 0; source < list.sourceCount; source++) {
				const story = list.sourceInts[source * SOURCE_INTS + SourceInt.STORY] ?? -1

				if (story >= 0 && story !== body) found.add(story)
			}

			stories = [...found]
			this.pageStories.set(list.content, stories)
		}

		return stories
	}

	// Whether the file has comments or tracked changes in story `story` (read once per story).
	private sourceReview(story: number): boolean {
		let has = this.sourceStories.get(story)

		if (has === undefined) {
			const model = this.editor.edits.model
			const target = model.stories[story]
			const part = target === undefined ? undefined : model.parts[target.part]

			has = false

			if (target !== undefined && part !== undefined) {
				const end = part.end(target.item)
				const inside = (partIndex: number, item: number): boolean => partIndex === target.part && item >= target.item && item < end
				const revisions = part.revisions
				const anchors = model.commentAnchors

				for (let row = 0; row < revisions.count && !has; row++) has = inside(target.part, revisions.item[row] ?? -1)

				has ||= storyHasTrackedEquations(part, target.item)

				for (let row = 0; row < anchors.count && !has; row++) {
					has =
						inside(anchors.startPart[row] ?? -1, anchors.startItem[row] ?? -1) ||
						inside(anchors.referencePart[row] ?? -1, anchors.referenceItem[row] ?? -1)
				}
			}

			this.sourceStories.set(story, has)
		}

		return has
	}

	// A story's review index, where it may hold comments or changes (none is made for a story without).
	private index(session: DocxEditorSession): ReviewIndex | undefined {
		return reviewIndexWanted(session) ? storyReviewIndex(session) : undefined
	}

	// What story `story` (not the body or the story being edited) shows on page `page`: each comment's boxes by
	// id and each change with its boxes; read again only when the page was laid out again or the story changed.
	private storyPage(story: Located, index: ReviewIndex, page: number): StoryPage {
		const content = this.pages.pageInfo(page)?.content
		const doc = story.session.state.doc
		let kept = this.storyPages.get(story.geometry)

		if (kept === undefined) {
			kept = new Map()
			this.storyPages.set(story.geometry, kept)
		}

		const cached = kept.get(page)

		if (cached !== undefined && cached.content === content && cached.doc === doc && cached.styles === this.styles) return cached

		const { ids, changes: changeList, ranges } = this.storyReview(story, index, doc)
		const owned = Array.from({ length: ids.size + changeList.length }, (): number[] => [])
		const found = this.pageBoxes(story.geometry, ranges, page)

		for (let k = 0; k + BOX < found.length; k += BOX + 1) owned[found[k] ?? -1]?.push(...found.slice(k + 1, k + 1 + BOX))

		const comments = new Map<string, number[]>()

		for (const [id, at] of ids) if ((owned[at]?.length ?? 0) > 0) comments.set(id, owned[at] ?? [])

		const result: StoryPage = {
			content,
			doc,
			styles: this.styles,
			comments,
			changes: changeList.map(([key, change], k) => {
				const boxes = owned[ids.size + k] ?? []

				for (const point of change.points) {
					const caret = story.geometry.locate(point, -1)

					if (caret?.page === page) boxes.push(page, caret.x, caret.top, caret.width ?? 0, caret.height)
				}

				return { key, change, boxes }
			})
		}

		kept.set(page, result)

		return result
	}

	private storyReview(story: Located, index: ReviewIndex, doc: Node): StoryReview {
		const styles = this.styles
		const kept = this.storyReviews.get(doc)

		if (kept?.styles === styles) return kept

		const ids = new Map<string, number>()
		const entries = index.commentEntries()

		for (let k = 0; k < entries.length; k++) {
			const id = index.idOf(entries[k] ?? 0)

			if (!ids.has(id)) ids.set(id, ids.size)
		}

		// The story's changes (it is small: every entry, no search for the page's part of it).
		const changes = new Map<string, Change>()

		if (index.revisionCount > 0) {
			for (const entry of index.entries()) {
				if (entry.kind <= ReviewKind.COMMENT_REFERENCE) continue

				const key = `${String(story.story)}:${String(entry.kind)}:${entry.id}`
				const change = changes.get(key) ?? this.change(story, doc, entry)

				if (change === undefined) continue

				changes.set(key, change)
				place(change, doc, entry)
			}
		}

		// Owners are the comments, then the changes, so that one pass over a page's lines boxes both.
		const changeList = [...changes]
		const ranges = commentRanges(index, ids)

		changeList.forEach(([, change], k) => {
			for (const range of change.ranges) ranges.push({ from: range.from, to: range.to, owner: ids.size + k })
		})
		ranges.sort((a, b) => a.from - b.from)

		const review: StoryReview = { styles, ids, changes: changeList, ranges }

		this.storyReviews.set(doc, review)

		return review
	}

	// Boxes of `ranges` (sorted by from) on `pages`, each (page, x, y, width, height) to its owner's list.
	private boxesOf(geometry: PagedGeometry, ranges: readonly Range[], pages: readonly number[], out: number[][]): void {
		if (ranges.length === 0) return

		// The boxes a change of few ranges has on a page are kept while the page is laid out as before, by the ranges'
		// places from the page's first position: typing on an earlier page moves the page's places without laying it out
		// again, which keeps its boxes and changes no other key.
		const small = ranges.length <= KEPT_RANGES
		let kept = small ? this.storyBoxes.get(geometry) : undefined

		if (small && kept === undefined) {
			kept = new Map()
			this.storyBoxes.set(geometry, kept)
		}

		for (const page of pages) {
			const content = kept === undefined ? undefined : this.pages.pageInfo(page)?.content
			const start = content === undefined ? undefined : geometry.pageRange(page)?.from

			if (kept === undefined || content === undefined || start === undefined) {
				addBoxes(this.pageBoxes(geometry, ranges, page), out)

				continue
			}

			let slot = kept.get(page)

			if (slot?.content !== content) {
				slot = { content, read: this.reads, current: new Map(), previous: new Map() }
				kept.set(page, slot)
			} else if (slot.read !== this.reads) {
				slot.previous = slot.current
				slot.current = new Map()
				slot.read = this.reads
			}

			const key = ranges.map(range => `${String(range.from - start)}:${String(range.to - start)}:${String(range.owner)}`).join(",")
			const found = slot.current.get(key) ?? slot.previous.get(key) ?? this.pageBoxes(geometry, ranges, page)

			slot.current.set(key, found)
			addBoxes(found, out)
		}
	}

	// Boxes every change of `story` at once, a page at a time: change by change, evicted pages would be laid out again
	// for each. The boxes and their order are boxesOf()'s, then the points'.
	private boxChanges(story: Located, changes: readonly Change[]): void {
		const geometry = story.geometry
		const owned = changes.map((): number[] => [])
		const ranges = changes
			.flatMap((change, owner) => change.ranges.map(({ from, to }): Range => ({ from, to, owner })))
			.sort((a, b) => a.from - b.from)
		const points = changes.flatMap(change => change.points).sort((a, b) => a - b)
		const carets = new Map<number, CaretBox | undefined>()
		let next = 0
		// Each point while the pages around it are at hand.
		const locate = (end: number): void => {
			for (let point = points[next]; point !== undefined && point <= end; point = points[++next])
				if (!carets.has(point)) carets.set(point, geometry.locate(point, -1))
		}

		for (const page of story.pages) {
			addBoxes(this.pageBoxes(geometry, ranges, page), owned)
			locate(geometry.pageRange(page)?.to ?? -1)
		}

		locate(Infinity)
		changes.forEach((change, k) => {
			const boxes = owned[k] ?? []

			addPoints(change, story.pages, boxes, point => carets.get(point))
			change.boxes = boxes
		})
	}

	// The boxes of the comments of the story being read in full (the body, or the story edited) on `pages`. A
	// page's are kept while it is laid out as before and neither the story's comment entries nor the store
	// changed: a keystroke boxes them again on the pages it laid out again only (the comments' places elsewhere
	// moved in the document, not on the page), and typed tracked changes do not count.
	private commentBoxesOf(
		geometry: PagedGeometry,
		index: ReviewIndex,
		order: ReadonlyMap<string, number>,
		pages: readonly number[],
		out: number[][]
	): void {
		if (index.commentCount === 0) return

		const key = `${String(index.commentVersion)}:${String(this.flat.version)}`
		let kept = this.commentPages.get(geometry)
		let ranges: Range[] | undefined

		if (kept === undefined) {
			kept = new Map()
			this.commentPages.set(geometry, kept)
		}

		for (const page of pages) {
			const content = this.pages.pageInfo(page)?.content
			const cached = kept.get(page)
			let found: readonly number[]

			if (content !== undefined && cached?.content === content && cached.key === key) {
				found = cached.boxes
			} else {
				ranges ??= commentRanges(index, order)
				found = ranges.length === 0 ? [] : this.pageBoxes(geometry, ranges, page)

				if (content !== undefined) kept.set(page, { content, key, boxes: found })
			}

			addBoxes(found, out)
		}
	}

	// The boxes of `ranges` (sorted by from) on page `page`, each its owner and then page, x, y, width, height.
	private pageBoxes(geometry: PagedGeometry, ranges: readonly Range[], page: number): number[] {
		const out: number[] = []
		const shown = geometry.pageRange(page)

		if (shown === undefined) return out

		let longest = 0
		let before: number | undefined
		const spans: Range[] = []
		// A zero-width box where a range starts (zero-height in sideways text), when that is on the page. A position the
		// page does not show is not located: that would lay its own page out again.
		const caretBox = ({ from, owner }: Range, affinity: Affinity): void => {
			if (from >= shown.to) return

			// Between blocks a position is drawn at the start of the text after it, which may be the page's first.
			if (from < shown.from && from <= (before ??= textEndBefore(geometry.story.document, shown.from))) return
			if (!this.mayShow(geometry, from, page)) return

			const caret = geometry.locate(from, affinity)

			if (caret?.page === page) out.push(owner, page, caret.x, caret.top, caret.width ?? 0, caret.height)
		}

		for (const range of ranges) {
			if (range.from > shown.to) break

			if (range.from === range.to) {
				caretBox(range, 1)

				continue
			}

			if (range.to < shown.from) continue

			spans.push(range)
			longest = Math.max(longest, range.to - range.from)
		}

		if (spans.length === 0) return out

		const boxes = this.boxes
		const boxed = new Set<number>()

		boxes.clear()
		geometry.rangesBoxes(spans, longest, page, boxes)

		for (let b = 0; b < boxes.count; b++) {
			const owner = spans[boxes.owners[b] ?? -1]?.owner ?? -1
			const at = b * 4

			boxed.add(owner)
			out.push(owner, page, boxes.values[at + 2] ?? 0, boxes.values[at] ?? 0, boxes.values[at + 3] ?? 0, boxes.values[at + 1] ?? 0)
		}

		// Text the view hides (a deletion in Final) or none at all (an atom): where it starts, as one zero-width
		// box, as the line before ends.
		for (const range of spans) {
			if (boxed.has(range.owner)) continue

			boxed.add(range.owner)
			caretBox(range, -1)
		}

		return out
	}

	// Whether page `page` may show position `pos` of its range, told from the pages' sources. The range of a page that
	// repeats a table's header rows starts at those, and takes in the rows of the pages between.
	private mayShow(geometry: PagedGeometry, pos: number, page: number): boolean {
		const list = this.pages.pageInfo(page)
		const doc = geometry.story.document
		let $text = Selection.findFrom(doc.resolve(pos), 1, true)?.$from
		let depth = $text?.depth ?? 0

		while (depth > 0 && $text?.node(depth).type !== docxSchema.nodes.table_cell) depth--

		if (list === undefined || $text === undefined || depth === 0) return true

		// Back in the cell to the first paragraph drawn: those without a source of their own may be joined to it.
		for (const cell = $text.start(depth); $text !== undefined && $text.pos > cell;) {
			const start = $text.before()
			const key = geometry.story.keyOf(start, $text.parent)
			const source = key === undefined ? -1 : this.sourceOn(list, geometry, key)

			// A repeated row's text is located on the first page showing it.
			if (key !== undefined && source >= 0)
				return !(
					geometry.region === Region.BODY &&
					textStart(list, source) === 0 &&
					this.shownOn(geometry, key, (other, at) => other.index < page && textStart(other, at) === 0)
				)

			if (key !== undefined && this.shownOn(geometry, key)) return false

			$text = Selection.findFrom(doc.resolve(start), -1, true)?.$from
		}

		return false
	}

	// Whether page `page` starts with a table's header rows repeated from a page before: its range then takes in what
	// pages before it show.
	private repeatsRows(geometry: PagedGeometry, page: number): boolean {
		const from = geometry.pageRange(page)?.from

		return from !== undefined && !this.mayShow(geometry, from, page)
	}

	// Whether a page (one `accept` takes, given the source) shows the paragraph laid out as `key`, told from the sources.
	private shownOn(geometry: PagedGeometry, key: ParagraphKey, accept?: (page: PageDisplayList, source: number) => boolean): boolean {
		const entry = geometry.story.entryOf(key.part, key.item)

		if (entry === undefined) return false

		return geometry.index.pagesOf(entry).some(index => {
			const list = this.pages.pageInfo(index)
			const source = list === undefined ? -1 : this.sourceOn(list, geometry, key)

			return list !== undefined && source >= 0 && (accept?.(list, source) ?? true)
		})
	}

	// The source of `list` that paragraph `key` of the geometry's story is laid out under, or -1.
	private sourceOn(list: PageDisplayList, geometry: PagedGeometry, key: ParagraphKey): number {
		const story = geometry.story.story.story.index
		let sources = this.sources.get(list)

		if (sources === undefined) {
			sources = new Map()

			for (let source = 0; source < list.sourceCount; source++) {
				const paragraph = ref(list.sourceParts[source] ?? 0, list.sourceInts[source * SOURCE_INTS + SourceInt.ITEM] ?? 0)
				const known = sources.get(paragraph)

				if (known === undefined) sources.set(paragraph, [source])
				else known.push(source)
			}

			this.sources.set(list, sources)
		}

		return (
			sources
				.get(ref(key.part, key.item))
				?.find(
					source =>
						list.sourceInts[source * SOURCE_INTS + SourceInt.REGION] === geometry.region &&
						list.sourceInts[source * SOURCE_INTS + SourceInt.STORY] === story
				) ?? -1
		)
	}

	// The end of the blocks that end with `$to` (where a page's last paragraph ends), whatever follows in them that no
	// page draws (rows the view hides). A row ends with it whatever cells follow, as those continuing a merged one.
	private closedAfter(geometry: PagedGeometry, $to: ResolvedPos): number {
		let end = $to.pos

		for (let depth = $to.depth; depth > 0; depth--) {
			const node = $to.node(depth)

			if (node.type !== docxSchema.nodes.table_row) {
				let after = end

				for (let k = $to.indexAfter(depth); k < node.childCount; k++) {
					const size = node.child(k).nodeSize

					if (this.drawn(geometry, after, after + size)) break

					after += size
				}

				if (after !== $to.end(depth)) break
			}

			end = $to.after(depth)
		}

		return end
	}

	// Whether a page draws a paragraph of the blocks in [from, to).
	private drawn(geometry: PagedGeometry, from: number, to: number): boolean {
		const { story } = geometry
		let found = false

		story.document.nodesBetween(from, to, (node, pos) => {
			if (!found && node.isTextblock) {
				const key = story.keyOf(pos, node)

				found = key !== undefined && this.shownOn(geometry, key)
			}

			return !found && !node.isTextblock
		})

		return found
	}

	// The changes with an entry on page `page` of a story, added to `changes` (one per change). `seen`: the
	// entries placed already (pages overlap where a paragraph spans two).
	private pageChanges(story: Located, index: ReviewIndex, page: number, changes: Map<string, Change>, seen: Set<string>): void {
		const shown = story.geometry.pageRange(page)

		if (shown === undefined) return

		const doc = story.session.state.doc
		// A block's change sits at its end: the paragraph the page ends in counts whole, and the page holding the
		// story's last paragraph the final section's change (at the story's end). A cell's, a row's and a table's sit
		// where each ends, after the last paragraph on the page.
		const $to = doc.resolve(Math.min(doc.content.size, shown.to))
		const last = lastTextEnd(doc)
		const to =
			last !== undefined && shown.to >= last
				? doc.content.size + 1
				: $to.depth > 0 && $to.parent.isTextblock
					? $to.end() + 1
					: this.closedAfter(story.geometry, $to)

		for (const entry of index.between(shown.from, to)) {
			if (entry.kind <= ReviewKind.COMMENT_REFERENCE) continue

			const key = `${String(story.story)}:${String(entry.kind)}:${entry.id}`
			const at = `${key}@${String(entry.from)}`

			if (seen.has(at)) continue

			seen.add(at)

			const change = changes.get(key) ?? this.change(story, doc, entry)

			if (change === undefined) continue

			changes.set(key, change)
			place(change, doc, entry)
		}
	}

	private change(story: Located, doc: Node, entry: ReviewEntry): Change | undefined {
		const text = TEXT_KINDS[entry.kind]

		if (text !== undefined || entry.kind === ReviewKind.FIELD_UPDATE) {
			const node = doc.nodeAt(entry.from)
			// A change inside an equation: its revisions' author and date (the equation carries no mark for it).
			const inEquation = node?.type === docxSchema.nodes.math ? equationChangeOf(node, story.session.story.part, entry.id) : undefined

			return {
				story,
				id: entry.id,
				kind: inEquation === undefined ? (text?.kind ?? "insertion") : inEquation.kind === "del" ? "deletion" : "insertion",
				target: "text",
				stamp:
					inEquation === undefined
						? textStamp(node, entry.kind)
						: { author: inEquation.author, date: inEquation.date === "" ? undefined : inEquation.date },
				text:
					text === undefined || text.kind === "formatting" || inEquation !== undefined
						? ""
						: preview(doc.textBetween(entry.from, Math.min(entry.to, entry.from + PREVIEW_READ), " ", "")),
				format:
					text?.kind === "formatting" && node !== null
						? this.formatOf(node, paragraphStyleAt(doc, entry.from), style =>
								textFormatChanges(story.session.context, node, style)
							)
						: NO_FORMAT,
				ranges: [],
				points: []
			}
		}

		const block = blockAt(doc, entry.from)

		if (block === undefined)
			return finalSectionEntry(doc, entry)
				? {
						story,
						id: entry.id,
						kind: "formatting",
						target: "section",
						stamp: finalSectionStamp(story.session),
						text: "",
						format: NO_FORMAT,
						ranges: [],
						points: []
					}
				: undefined

		const described = blockKind(block.node, entry.kind, entry.id)

		return {
			story,
			id: entry.id,
			kind: described.kind,
			target: described.target,
			stamp: blockStamps(story.session, block.node, entry.kind, entry.id)[0],
			text: "",
			format:
				described.kind === "formatting" && block.node.isTextblock
					? this.formatOf(block.node, undefined, () =>
							paragraphChangeFormat(story.session.context, story.session.story.part, block.node)
						)
					: NO_FORMAT,
			ranges: [],
			points: []
		}
	}

	// What a formatting change of `node` (text in a paragraph of style `style`) changed: read once per node,
	// style and styles (an unchanged node is the same object).
	private formatOf(
		node: Node,
		style: string | undefined,
		read: (style: string | undefined) => readonly EditFormatItem[]
	): readonly EditFormatItem[] {
		const styles = this.styles
		let cached = this.formats.get(node)

		if (cached?.styles !== styles || cached.style !== style) {
			cached = { styles, style, format: read(style) }
			this.formats.set(node, cached)
		}

		return cached.format
	}
}

// The style of the paragraph holding `pos`.
function paragraphStyleAt(doc: Node, pos: number): string | undefined {
	const style: unknown = doc.resolve(pos).parent.attrs["styleId"]

	return typeof style === "string" ? style : undefined
}

// Where the text before `pos` (a block's start) ends, or -1 when there is none.
function textEndBefore(doc: Node, pos: number): number {
	return Selection.findFrom(doc.resolve(pos), -1, true)?.to ?? -1
}

// Where the part of its text that `source`'s lines on page `list` show starts, or -1 without a line.
function textStart(list: PageDisplayList, source: number): number {
	if (list.sourceSpans !== undefined) return list.sourceSpans[source * 2] ?? -1

	const { lineCount, lineInts } = list.text

	for (let line = 0; line < lineCount; line++)
		if (lineInts[line * LINE_INTS + LineInt.SOURCE] === source) return lineInts[line * LINE_INTS + LineInt.TEXT_START] ?? -1

	return -1
}

// Adds an entry's place to its change: its text, or a paragraph mark's place at its paragraph's end, or a
// block's text (a paragraph's or row's properties).
function place(change: Change, doc: Node, entry: ReviewEntry): void {
	if (TEXT_KINDS[entry.kind] !== undefined || entry.kind === ReviewKind.FIELD_UPDATE) {
		change.ranges.push({ from: entry.from, to: Math.max(entry.from + 1, entry.to), owner: 0 })

		return
	}

	if (entry.kind === ReviewKind.PARAGRAPH) {
		change.points.push(entry.from)

		return
	}

	const block = blockAt(doc, entry.from)

	if (block === undefined) {
		const end = finalSectionEntry(doc, entry) ? lastTextEnd(doc) : undefined

		if (end !== undefined) change.points.push(end)

		return
	}

	if (block.end > block.start) change.ranges.push({ from: block.start, to: block.end, owner: 0 })
	else change.points.push(block.start)
}

// Adds the boxes of a change's points on `pages`, each where `locate` places it.
function addPoints(change: Change, pages: readonly number[], boxes: number[], locate: (point: number) => CaretBox | undefined): void {
	for (const point of change.points) {
		const caret = locate(point)

		if (caret !== undefined && pages.includes(caret.page) && boxes.length < MAX_RECTS * BOX)
			boxes.push(caret.page, caret.x, caret.top, caret.width ?? 0, caret.height)
	}
}

// Boxes found (each its owner, then page, x, y, width, height) added to their owners' lists.
function addBoxes(found: readonly number[], out: number[][]): void {
	for (let k = 0; k + BOX < found.length; k += BOX + 1) {
		const into = out[found[k] ?? -1]

		if (into !== undefined && into.length < MAX_RECTS * BOX) into.push(...found.slice(k + 1, k + 1 + BOX))
	}
}

// Each comment's range in a story (its start to its end marker; its reference where it has no range), sorted
// by `from`, owned by the comment's place in `order`.
function commentRanges(index: ReviewIndex, order: ReadonlyMap<string, number>): Range[] {
	if (index.commentCount === 0) return []

	const entries = index.commentEntries()
	const starts = new Map<string, number>()
	const ends = new Map<string, number>()
	const references = new Map<string, number>()

	for (let k = 0; k < entries.length; k++) {
		const entry = entries[k] ?? 0
		const id = index.idOf(entry)
		const from = index.fromOf(entry)
		const kind = index.kindOf(entry)
		const map = kind === ReviewKind.COMMENT_START ? starts : kind === ReviewKind.COMMENT_END ? ends : references

		if (!map.has(id)) map.set(id, from)
	}

	const out: Range[] = []

	// The story's own comments only (what its index holds), never every comment of the document.
	for (const id of new Set([...starts.keys(), ...references.keys()])) {
		const owner = order.get(id)
		const reference = references.get(id)
		const from = starts.get(id) ?? reference

		if (owner === undefined || from === undefined) continue

		out.push({ from, to: Math.max(from, ends.get(id) ?? reference ?? from), owner })
	}

	return out.sort((a, b) => a.from - b.from)
}

// Appends gathered boxes (page, x, y, width, height each) to the packed arrays.
function pack(boxes: readonly number[], rectPages: number[], rectFloats: number[]): void {
	for (let k = 0; k + BOX <= boxes.length; k += BOX) {
		rectPages.push(boxes[k] ?? -1)
		rectFloats.push(boxes[k + 1] ?? 0, boxes[k + 2] ?? 0, boxes[k + 3] ?? 0, boxes[k + 4] ?? 0)
	}
}
