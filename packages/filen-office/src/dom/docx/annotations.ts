import type {
	EditAnnotationComment,
	EditAnnotationRevision,
	EditAnnotationRevisionKind,
	EditAnnotationRevisionTarget,
	EditAnnotationRun
} from "../../core/docx/paged/annotations"
import { sameRevisionMarks } from "../../core/docx/layout/styles"

// A document's comments and tracked changes as plain data, with where they sit on the laid-out pages: what
// an app needs to draw margin balloons, change bars and highlighted ranges in its own UI. The geometry is
// in the pages' px (unscaled) and belongs to the layout of the view the document was opened in.

// Boxes of annotated text: RECT_FLOATS per box (x, y, width, height on its page), the page in rectPages.
export const RECT_FLOATS = 4

// One definition with the editor's live annotations (core/docx/paged/annotations.ts): the viewer's are the
// same, without a change's id, story and what a formatting change changed.
export type DocxCommentRun = EditAnnotationRun
export type DocxComment = EditAnnotationComment
export type DocxRevisionKind = EditAnnotationRevisionKind
export type DocxRevisionTarget = EditAnnotationRevisionTarget
export type DocxRevision = Omit<EditAnnotationRevision, "id" | "story" | "format">

export interface DocxAnnotations {
	readonly authors: readonly string[]
	readonly comments: readonly DocxComment[]
	readonly revisions: readonly DocxRevision[]
	readonly rectPages: Int32Array
	readonly rectFloats: Float32Array
}

export const EMPTY_ANNOTATIONS: DocxAnnotations = {
	authors: [],
	comments: [],
	revisions: [],
	rectPages: new Int32Array(0),
	rectFloats: new Float32Array(0)
}

// Merges [top, top + height) spans (pairs, any order) where they overlap or touch, sorted by top.
export function mergeSpans(spans: readonly number[]): Float32Array {
	const pairs: [number, number][] = []

	for (let k = 0; k + 1 < spans.length; k += 2) pairs.push([spans[k] ?? 0, spans[k + 1] ?? 0])

	pairs.sort((a, b) => a[0] - b[0])

	const out: number[] = []

	for (const [top, height] of pairs) {
		const last = out.length - 2

		if (last >= 0 && top <= (out[last] ?? 0) + (out[last + 1] ?? 0) + 0.5) {
			out[last + 1] = Math.max(out[last + 1] ?? 0, top + height - (out[last] ?? 0))
		} else {
			out.push(top, height)
		}
	}

	return Float32Array.from(out)
}

// The change bars of tracked changes' boxes: per page, the lines they are on as merged top and height pairs.
export function changeBarsOf(
	revisions: readonly { readonly firstRect: number; readonly rectCount: number }[],
	rectPages: ArrayLike<number>,
	rectFloats: ArrayLike<number>
): Map<number, Float32Array> {
	const spans = new Map<number, number[]>()

	for (const revision of revisions) {
		for (let rect = revision.firstRect; rect < revision.firstRect + revision.rectCount; rect++) {
			const page = rectPages[rect] ?? -1
			const f = rect * RECT_FLOATS
			let list = spans.get(page)

			if (list === undefined) {
				list = []
				spans.set(page, list)
			}

			list.push(rectFloats[f + 1] ?? 0, Math.max(1, rectFloats[f + 3] ?? 0))
		}
	}

	const out = new Map<number, Float32Array>()

	for (const [page, list] of spans) out.set(page, mergeSpans(list))

	return out
}

// How tracked changes and comments show, as in Word's Review > Display for Review. Simple markup lays out
// the document as if every change were accepted and marks changed lines; all markup lays out insertions
// and deletions inline; no markup shows the accepted result alone; original the text before any change.
export type DocxMarkupMode = "all" | "simple" | "none" | "original"

export interface DocxMarkupInfo {
	readonly mode: DocxMarkupMode
	// The revision view the document is laid out in (DocxOpenOptions.view).
	readonly view: "markup" | "final" | "original"
	// Comment balloons in the margin.
	readonly comments: boolean
	// Balloons for formatting changes.
	readonly formatting: boolean
	// Bars beside changed lines.
	readonly changeBars: boolean
	// Commented text shaded in its author's colour.
	readonly highlights: boolean
}

const SIMPLE_MARKUP: DocxMarkupInfo = {
	mode: "simple",
	view: "final",
	comments: true,
	formatting: false,
	changeBars: true,
	highlights: false
}

export const DOCX_MARKUP_MODES: readonly DocxMarkupInfo[] = [
	{ mode: "all", view: "markup", comments: true, formatting: true, changeBars: true, highlights: true },
	SIMPLE_MARKUP,
	{ mode: "none", view: "final", comments: false, formatting: false, changeBars: false, highlights: false },
	{
		mode: "original",
		view: "original",
		comments: false,
		formatting: false,
		changeBars: false,
		highlights: false
	}
]

// The mode a reviewed document opens in (our default: comments and changed lines shown, no relayout).
export const DEFAULT_MARKUP_MODE: DocxMarkupMode = SIMPLE_MARKUP.mode

export function markupInfo(mode: DocxMarkupMode): DocxMarkupInfo {
	return DOCX_MARKUP_MODES.find(info => info.mode === mode) ?? SIMPLE_MARKUP
}

// Untrusted input (a bridge message) to a mode, or undefined.
export function parseDocxMarkupMode(value: unknown): DocxMarkupMode | undefined {
	return DOCX_MARKUP_MODES.find(info => info.mode === value)?.mode
}

// What the markup shows of comments and tracked changes (Word's Review > Show Markup): comments, insertions and
// deletions (moves with them), formatting changes, and the reviewers (names, trimmed) whose comments and changes
// are left out. Within the mode's own markup: a mode showing no comments shows none whatever the filter says.
export interface DocxMarkupFilter {
	readonly comments: boolean
	readonly insertionsDeletions: boolean
	readonly formatting: boolean
	readonly hiddenAuthors: ReadonlySet<string>
}

export const DOCX_MARKUP_FILTER_ALL: DocxMarkupFilter = {
	comments: true,
	insertionsDeletions: true,
	formatting: true,
	hiddenAuthors: new Set()
}

// Whether the filter leaves everything shown.
export function markupFilterAll(filter: DocxMarkupFilter): boolean {
	return filter.comments && filter.insertionsDeletions && filter.formatting && filter.hiddenAuthors.size === 0
}

// Whether two filters mark the same changes in the Markup view (comments and formatting changes lay nothing out).
export function sameMarkupLayout(a: DocxMarkupFilter, b: DocxMarkupFilter): boolean {
	return sameRevisionMarks(a, b)
}

// Reviewers a filter may name: more are dropped.
const MAX_FILTER_AUTHORS = 4096

// Untrusted input (a bridge or worker message) to a filter, or undefined (everything shown): flags that are not
// booleans show, names that are not strings are dropped.
export function parseDocxMarkupFilter(value: unknown): DocxMarkupFilter | undefined {
	if (typeof value !== "object" || value === null) return undefined

	const read = value as Readonly<Record<string, unknown>>
	const names: unknown = read["hiddenAuthors"]
	const hiddenAuthors = new Set<string>()

	if (names instanceof Set || Array.isArray(names)) {
		for (const name of names as Iterable<unknown>) {
			if (hiddenAuthors.size >= MAX_FILTER_AUTHORS) break
			if (typeof name === "string") hiddenAuthors.add(name.trim())
		}
	}

	const filter: DocxMarkupFilter = {
		comments: read["comments"] !== false,
		insertionsDeletions: read["insertionsDeletions"] !== false,
		formatting: read["formatting"] !== false,
		hiddenAuthors
	}

	return markupFilterAll(filter) ? undefined : filter
}

function authorShown(filter: DocxMarkupFilter, name: string | undefined): boolean {
	return filter.hiddenAuthors.size === 0 || !filter.hiddenAuthors.has(name?.trim() ?? "")
}

// Whether a comment thread whose first comment is by `author` shows.
export function markupShowsComment(filter: DocxMarkupFilter, author: string | undefined): boolean {
	return filter.comments && authorShown(filter, author)
}

// Whether a tracked change of `kind` by `author` shows.
export function markupShowsRevision(filter: DocxMarkupFilter, kind: DocxRevisionKind, author: string | undefined): boolean {
	return (kind === "formatting" ? filter.formatting : filter.insertionsDeletions) && authorShown(filter, author)
}

// Authors' colours cycle through this many --fo-revision-<n> variables (1-based).
export const DOCX_REVISION_COLORS = 8

// The CSS colour of an author (-1: no author), as a --fo-revision-<n> variable.
export function revisionColor(author: number): string {
	const slot = author < 0 ? DOCX_REVISION_COLORS : (author % DOCX_REVISION_COLORS) + 1

	return `var(--fo-revision-${slot}, var(--fo-revision-mark, #000))`
}
