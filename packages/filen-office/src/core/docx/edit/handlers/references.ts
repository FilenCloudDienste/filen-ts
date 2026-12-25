import type { Node } from "prosemirror-model"
import { NodeSelection, TextSelection, type EditorState, type Transaction } from "prosemirror-state"
import type { Mappable } from "prosemirror-transform"
import { bookmarkIndex, bookmarkNameTaken, hiddenBookmarkName, insertBookmark, type DocxBookmark } from "../../fields/bookmarks"
import { captionsOf, seqIdentifier } from "../../fields/captions"
import { FieldEvaluation, pagedFieldHost, parseFieldCode, type FieldHost } from "../../fields/evaluate"
import { indexEntryCode } from "../../fields/indexes"
import type { PagedEditor } from "../../paged/editor"
import { isDeleted } from "../../review/track"
import { AttrChanges } from "../attrs"
import type { DocxCaptionFormat, DocxCaptionPosition, DocxCrossReferenceShow, DocxCrossReferenceTarget } from "../commands/fields"
import { builtInStyleId } from "../formats"
import type { DocumentCommandContext, FeatureHandlers } from "../registry"
import { NO_SOURCE, docxSchema } from "../schema"
import type { DocxEditorSession } from "../session"
import { applyChanges, dispatchJoined, updateStamp, updated } from "./fields"

// References: Insert Caption (a Caption paragraph with a SEQ field, the label's later captions renumbered in the
// same undo step, as Word does), Insert Cross-reference (a REF, PAGEREF or NOTEREF field to a bookmark, or to a
// body paragraph or note reference through the hidden _Ref bookmark Word makes around it, reused when one marks
// the same text) and Mark Entry (an XE field after the selection).

const nodes = docxSchema.nodes

function writable(context: DocumentCommandContext): boolean {
	return !context.editor.body.session.readOnly && !context.session.readOnly
}

function inParagraph(state: EditorState): boolean {
	const { $from, $to } = state.selection

	return $from.parent.type === nodes.paragraph && $to.parent.type === nodes.paragraph
}

// ---- captions -----------------------------------------------------------------------------------------------

// Where a caption goes: before or after the outermost table the selection is in (or a selected table), else
// the selection's paragraph. `sectionEnd`: after a paragraph ending a section (its break stays last).
function captionPlace(state: EditorState, position: DocxCaptionPosition): { at: number; sectionEnd: boolean } | undefined {
	const selection = state.selection
	const $from = selection.$from

	if (selection instanceof NodeSelection && selection.node.type === nodes.table)
		return { at: position === "above" ? selection.from : selection.to, sectionEnd: false }

	for (let depth = 1; depth <= $from.depth; depth++)
		if ($from.node(depth).type === nodes.table)
			return { at: position === "above" ? $from.before(depth) : $from.after(depth), sectionEnd: false }

	if ($from.parent.type !== nodes.paragraph) return undefined
	if (position === "above") return { at: $from.before(), sectionEnd: false }

	return { at: $from.after(), sectionEnd: ($from.parent.attrs["sectPr"] as number) !== NO_SOURCE }
}

// A new paragraph's attributes, and those a split paragraph keeps (its identity, markers and section break).
const FRESH_PARAGRAPH = nodes.paragraph.create().attrs
const KEPT_ON_SPLIT: ReadonlySet<string> = new Set(["src", "before", "sectPr", "revision"])

interface CaptionInput {
	readonly label: string
	readonly position: DocxCaptionPosition
	readonly format: DocxCaptionFormat
	readonly excludeLabel: boolean
	readonly text: string
}

function captionContent(input: CaptionInput): Node[] {
	const field = nodes.field.create({
		src: NO_SOURCE,
		end: NO_SOURCE,
		simple: false,
		type: "SEQ",
		instruction: ` SEQ ${seqIdentifier(input.label)} \\* ${input.format} `,
		result: ""
	})

	return [
		...(input.excludeLabel ? [] : [docxSchema.text(`${input.label.trim()} `)]),
		field,
		...(input.text === "" ? [] : [docxSchema.text(input.text)])
	]
}

// The SEQ fields of `identifier` in `session`'s document given their numbers, as one change.
function renumber(editor: PagedEditor, session: DocxEditorSession, identifier: string): AttrChanges {
	const stamp = updateStamp(session)
	const changes = new AttrChanges()

	if (stamp === null) return changes

	const doc = session.state.doc
	const evaluation = new FieldEvaluation(pagedFieldHost(editor), session, session.context.identity.now(), doc)
	const key = identifier.toLowerCase()

	doc.descendants((node, pos) => {
		if (node.type !== nodes.field) return !node.isLeaf
		if (node.attrs["type"] !== "SEQ" || isDeleted(node)) return false

		const code = parseFieldCode(node.attrs["instruction"] as string)

		if (code.args[0]?.toLowerCase() !== key) return false

		const result = evaluation.result(node, pos)

		if (result !== undefined && result !== node.attrs["result"]) {
			evaluation.results.set(pos, result)
			changes.set(node, pos, updated(session, node, result, stamp))
		}

		return false
	})

	return changes
}

function insertCaption(editor: PagedEditor, input: CaptionInput): boolean {
	const session = editor.session

	if (session.readOnly) return false

	const place = captionPlace(session.state, input.position)

	if (place === undefined) return false

	const styleId = builtInStyleId(session.context, "caption")
	const content = captionContent(input)
	const tr = session.state.tr
	let caption: number

	if (place.sectionEnd) {
		// Split at the end: the break goes with the new paragraph, which becomes the caption.
		const end = place.at - 1

		tr.split(end)
		caption = end + 1

		const created = tr.doc.nodeAt(caption)

		if (created?.type !== nodes.paragraph) return false

		// The split copied the paragraph's own formatting: a caption has its style's alone.
		for (const [key, value] of Object.entries({ ...FRESH_PARAGRAPH, styleId }))
			if (!KEPT_ON_SPLIT.has(key) && created.attrs[key] !== value) tr.setNodeAttribute(caption, key, value)

		tr.insert(caption + 1, content)
	} else {
		caption = place.at
		tr.insert(caption, nodes.paragraph.create({ styleId }, content))
	}

	const paragraph = tr.doc.nodeAt(caption)

	if (paragraph === null) return false

	tr.setSelection(TextSelection.create(tr.doc, caption + paragraph.nodeSize - 1))

	const joined = dispatchJoined(session, tr.scrollIntoView(), undefined)

	if (joined === undefined) return false

	applyChanges(session, renumber(editor, session, seqIdentifier(input.label)), joined)

	return true
}

// ---- cross-references -----------------------------------------------------------------------------------

// [from, to) with the markers at its ends left out (bookmarks and comment ranges around the same text).
function trimMarkers(doc: Node, from: number, to: number): { from: number; to: number } {
	let start = from
	let end = to

	while (start < end && doc.nodeAt(start)?.type === nodes.marker) start++
	while (end > start && doc.resolve(end).nodeBefore?.type === nodes.marker) end--

	return { from: start, to: end }
}

// The text a cross-reference's bookmark marks in the body's document: [from, to) inside one paragraph.
function targetRange(doc: Node, target: DocxCrossReferenceTarget): { from: number; to: number } | undefined {
	if (target.kind === "bookmark" || target.pos >= doc.content.size) return undefined

	const node = doc.nodeAt(target.pos)

	if (target.kind === "note")
		return node?.type === nodes.note_ref && !isDeleted(node) ? { from: target.pos, to: target.pos + 1 } : undefined
	if (node?.type !== nodes.paragraph || doc.resolve(target.pos).parent.type === nodes.locked_block) return undefined

	const start = target.pos + 1
	const end = target.pos + node.nodeSize - 1

	if (target.kind === "paragraph") return trimMarkers(doc, start, end)

	const caption = captionsOf(doc).find(entry => entry.pos === target.pos)

	if (caption === undefined) return undefined

	switch (target.part) {
		case "whole":
			return trimMarkers(doc, start, end)
		case "label":
			return trimMarkers(doc, start, caption.numberEnd)
		case "text": {
			// After the number and the separator Word's caption text starts with (": ", ". ", " - ").
			let from = caption.numberEnd

			for (;;) {
				const next = from < end ? doc.nodeAt(from) : null

				if (next?.type === nodes.marker) from++
				else if (next?.isText === true) {
					const skip = /^[\s:.\-–—]*/u.exec(next.text ?? "")?.[0].length ?? 0

					if (skip === 0) break

					from += skip

					if (skip < next.nodeSize) break
				} else break
			}

			const range = trimMarkers(doc, from, end)

			return range.from < range.to ? range : undefined
		}
	}
}

// A _Ref bookmark of `session`'s document marking the same text as [from, to).
function reusableBookmark(doc: Node, session: DocxEditorSession, range: { from: number; to: number }): DocxBookmark | undefined {
	for (const bookmark of bookmarkIndex(doc, session.story.part).list) {
		if (!bookmark.name.startsWith("_Ref") || bookmark.start !== "inline" || bookmark.end !== "inline") continue

		const marked = trimMarkers(doc, bookmark.startPos + 1, bookmark.endPos)

		if (marked.from === range.from && marked.to === range.to) return bookmark
	}

	return undefined
}

// The hidden bookmark marking [from, to) of the body: a _Ref bookmark around the same text, else a new one put
// in `tr` (the body's).
function referenceBookmark(tr: Transaction, session: DocxEditorSession, range: { from: number; to: number }): string {
	const doc = tr.doc
	const reused = reusableBookmark(doc, session, range)

	if (reused !== undefined) return reused.name

	const index = bookmarkIndex(doc, session.story.part)
	const name = hiddenBookmarkName(
		"_Ref",
		candidate => index.byName.has(candidate.toLowerCase()) || bookmarkNameTaken(session.context, [session], candidate)
	)

	insertBookmark(tr, range.from, range.to, String(session.context.ids.next("bookmark")), name)

	return name
}

// The field code a cross-reference shows itself with.
function referenceCode(name: string, show: DocxCrossReferenceShow, hyperlink: boolean, position: boolean): string {
	const type = show === "page" ? "PAGEREF" : show === "note" || show === "noteFormatted" ? "NOTEREF" : "REF"
	const switches: string[] = []

	if (show === "number") switches.push("\\r")
	else if (show === "numberNoContext") switches.push("\\n")
	else if (show === "numberFullContext") switches.push("\\w")
	else if (show === "noteFormatted") switches.push("\\f")

	if (show === "position" || position) switches.push("\\p")
	if (hyperlink) switches.push("\\h")

	return ` ${type} ${name}${switches.map(item => ` ${item}`).join("")} `
}

interface CrossReferenceInput {
	readonly target: DocxCrossReferenceTarget
	readonly show: DocxCrossReferenceShow
	readonly hyperlink: boolean
	readonly position: boolean
}

// Why a cross-reference to `target` cannot go at the selection: "body", a heading, numbered paragraph, caption or
// note (whose new bookmark goes in the body's document) from outside the body; "self", a selection touching the
// text it would mark (the field would land in, or cut, its own bookmark).
export type DocxCrossReferenceRefusal = "body" | "self"

export function crossReferenceRefusal(editor: PagedEditor, target: DocxCrossReferenceTarget): DocxCrossReferenceRefusal | undefined {
	if (target.kind === "bookmark") return undefined
	if (editor.session !== editor.body.session) return "body"

	const state = editor.session.state
	const range = targetRange(state.doc, target)

	if (range === undefined) return undefined

	const { from, to } = state.selection
	const reused = reusableBookmark(state.doc, editor.session, range)

	// An existing bookmark: the field lands inside it anywhere between its markers.
	if (reused !== undefined) return from <= reused.endPos && to > reused.startPos ? "self" : undefined

	// A caret at the range's start maps past the new start marker (inside); one at its end past the end marker.
	return from < range.to && to >= range.from ? "self" : undefined
}

// `host` reading the pages of `session` as laid out before `mapping` (positions of the mapped document are
// mapped back): a field evaluated in a transaction not yet dispatched.
function mappedHost(host: FieldHost, session: DocxEditorSession, mapping: Mappable): FieldHost {
	const pages = host.pages

	if (pages === undefined) return host

	const back = (of: DocxEditorSession, pos: number): number => (of === session ? mapping.map(pos, 1) : pos)

	return {
		...host,
		pages: {
			get count() {
				return pages.count
			},
			page: index => pages.page(index),
			pageAt: (of, pos) => pages.pageAt(of, back(of, pos)),
			markerAt: (of, pos) => pages.markerAt(of, back(of, pos)),
			sectionPages: section => pages.sectionPages(section)
		}
	}
}

function insertCrossReference(editor: PagedEditor, input: CrossReferenceInput): boolean {
	const session = editor.session
	const body = editor.body.session

	if (session.readOnly || !inParagraph(session.state) || crossReferenceRefusal(editor, input.target) !== undefined) return false

	const tr = session.state.tr
	let name: string

	if (input.target.kind === "bookmark") {
		const key = input.target.name.toLowerCase()
		const found =
			bookmarkIndex(session.state.doc, session.story.part).byName.get(key) ??
			bookmarkIndex(body.state.doc, body.story.part).byName.get(key)

		if (found === undefined) return false

		name = found.name
	} else {
		const range = targetRange(tr.doc, input.target)

		if (range === undefined) return false

		name = referenceBookmark(tr, session, range)
	}

	const instruction = referenceCode(name, input.show, input.hyperlink, input.position)
	const field = nodes.field.create({
		src: NO_SOURCE,
		end: NO_SOURCE,
		simple: false,
		type: parseFieldCode(instruction).type,
		instruction,
		result: ""
	})
	// (The selection maps over the bookmark's markers.)
	session.formats.besideLink(tr).replaceSelectionWith(field, true)

	const pos = tr.selection.from - field.nodeSize
	const inserted = tr.doc.nodeAt(pos)

	if (inserted?.type !== nodes.field) return false

	// The layout is the document's before `tr`: page lookups map back through it.
	const back = tr.mapping.invert()
	const host = mappedHost(pagedFieldHost(editor), session, back)
	const noteMark = (at: number): string | undefined => editor.noteMark(session === body ? back.map(at, 1) : at)
	const result = new FieldEvaluation({ ...host, noteMark }, session, session.context.identity.now(), tr.doc).result(inserted, pos)

	if (result !== undefined && result !== "") tr.setNodeAttribute(pos, "result", result)

	return session.dispatch(tr.scrollIntoView())
}

// ---- index entries --------------------------------------------------------------------------------------

function markIndexEntry(session: DocxEditorSession, instruction: string): boolean {
	if (session.readOnly || !inParagraph(session.state)) return false

	const field = nodes.field.create({ src: NO_SOURCE, end: NO_SOURCE, simple: false, type: "XE", instruction, result: "" })
	const to = session.state.selection.to
	const tr = session.state.tr.insert(to, field)

	return session.dispatch(tr.scrollIntoView())
}

const insertable = (context: DocumentCommandContext): boolean => writable(context) && inParagraph(context.session.state)

export const REFERENCE_HANDLERS: FeatureHandlers = {
	document: {
		"caption.insert": {
			enabled: context => writable(context) && captionPlace(context.session.state, "above") !== undefined,
			run: (context, command) => insertCaption(context.editor, command)
		},
		"crossref.insert": {
			enabled: insertable,
			run: (context, command) => insertCrossReference(context.editor, command)
		},
		"index.mark": {
			enabled: insertable,
			run: (context, command) => markIndexEntry(context.session, indexEntryCode(command, context.context.strings.indexSee))
		}
	}
}
