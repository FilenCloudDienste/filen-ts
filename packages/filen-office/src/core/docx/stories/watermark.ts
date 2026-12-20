import { closeHistory } from "prosemirror-history"
import type { Node } from "prosemirror-model"
import type { Transaction } from "prosemirror-state"
import type { DocxEditContext } from "../edit/context"
import type { DocxEditorSession } from "../edit/session"
import type { DocxWatermark, DocxWatermarkLayout } from "../edit/commands/sections"
import { markCommand, markInternal } from "../edit/invariants/index"
import { NO_SOURCE, PICTURE_WATERMARK_ID, TEXT_WATERMARK_ID, docxSchema, type WatermarkEdit } from "../edit/schema"
import type { StoryPart } from "../model/index"
import { Ns } from "../model/namespaces"
import { drawingEdit, isNewWatermark, pictureRefusal, settleMedia } from "../objects/edit"
import { naturalExtent, sniffImage } from "../objects/images"
import type { PagedEditor } from "../paged/editor"
import { resolveSection } from "../styles/index"
import { OpcError, ZipError } from "../../opc/index"
import { parseVmlColor } from "../../vml/color"
import { parseAngleValue, parseFractionValue, parseLength, parseStyle } from "../../vml/style"
import { newStory } from "./headers"
import {
	HEADER_TYPES,
	bodySectionsOf,
	editSections,
	evenAndOddHeaders,
	pageDesignSupported,
	sectionNode,
	sectionProps,
	type DocxHeaderType,
	type HeaderReferenceEdits,
	type SectionState
} from "./sections"

// Watermarks (Word's Design > Watermark): a shape behind the text of a header, so on every page showing it. Setting
// one puts it in every header the pages show (one made where a section shows none, as Word makes one), in place of
// any watermark the headers had; removing it takes every watermark out of every header a section refers to. A
// watermark is Word's own (its shape ids) or one this editor made.

const nodes = docxSchema.nodes
const EMU_PER_TWIP = 635
// VML lengths are read in px (96 per inch).
const EMU_PER_PX = 9525
// ST_PositiveCoordinate as commands bound it.
const MAX_EXTENT = 2147483647
// A text watermark's width per character of its height: Word's Auto size gives "DRAFT" a box 5/3 as wide as tall.
const TEXT_ASPECT = 1 / 3
const DEFAULT_FONT = "Calibri"
// VML's "silver", Word's watermark colour.
const DEFAULT_COLOR = "C0C0C0"

// The watermark the pages show, as the Watermark dialog opens with it. `partial`: some page shows none, or another.
export type DocxCurrentWatermark = (
	| {
			readonly kind: "text"
			readonly text: string
			readonly font: string
			readonly color: string
			readonly semitransparent: boolean
			readonly layout: DocxWatermarkLayout
	  }
	| { readonly kind: "picture"; readonly washout: boolean }
) & { readonly partial?: true }

// The v:shape of a watermark Word wrote that drawing `node` of `part` stands for, or -1.
function sourceWatermarkShape(part: StoryPart, node: Node): number {
	const item = node.attrs["src"] as number

	if (node.type !== nodes.drawing || item === NO_SOURCE || item < 0) return -1

	const element = part.node(item)
	const reader = part.reader
	const shape = element < 0 ? -1 : reader.descendant(element, Ns.V, "shape")
	const id = shape < 0 ? "" : (reader.attr(shape, Ns.None, "id") ?? "")

	return id.startsWith(TEXT_WATERMARK_ID) || id.startsWith(PICTURE_WATERMARK_ID) ? shape : -1
}

function isWatermark(part: StoryPart, node: Node): boolean {
	return isNewWatermark(node) || sourceWatermarkShape(part, node) >= 0
}

function fromEdit(edit: WatermarkEdit): DocxCurrentWatermark {
	return edit.kind === "picture"
		? { kind: "picture", washout: edit.washout }
		: {
				kind: "text",
				text: edit.text,
				font: edit.font,
				color: edit.color,
				semitransparent: edit.semitransparent,
				layout: edit.diagonal ? "diagonal" : "horizontal"
			}
}

// A watermark Word wrote, as the dialog shows it.
function fromSource(part: StoryPart, shape: number): DocxCurrentWatermark | undefined {
	const reader = part.reader
	const imageData = reader.descendant(shape, Ns.V, "imagedata")

	if (imageData >= 0) {
		const gain = parseFractionValue(reader.attr(imageData, Ns.None, "gain"), 1)
		const black = parseFractionValue(reader.attr(imageData, Ns.None, "blacklevel"), 0)

		return { kind: "picture", washout: gain < 1 || black > 0 }
	}

	const path = reader.descendant(shape, Ns.V, "textpath")
	const text = path < 0 ? undefined : reader.attr(path, Ns.None, "string")

	if (text === undefined || text.trim() === "") return undefined

	const font = (parseStyle(reader.attr(path, Ns.None, "style")).get("font-family") ?? "").replace(/^["']+|["']+$/g, "").trim()
	const fill = reader.child(shape, Ns.V, "fill")
	const opacity = fill < 0 ? 1 : parseFractionValue(reader.attr(fill, Ns.None, "opacity"), 1)
	const rotation = parseAngleValue(parseStyle(reader.attr(shape, Ns.None, "style")).get("rotation"), 0)

	return {
		kind: "text",
		text,
		font: font === "" ? DEFAULT_FONT : font,
		color: parseVmlColor(reader.attr(shape, Ns.None, "fillcolor")) ?? DEFAULT_COLOR,
		semitransparent: opacity < 1,
		layout: rotation % 180 === 0 ? "horizontal" : "diagonal"
	}
}

// What `read` makes of the first watermark of header `story` it makes something of, or undefined.
function storyWatermark<T>(editor: PagedEditor, story: number, read: (part: StoryPart, node: Node) => T | undefined): T | undefined {
	const session = story < 0 ? undefined : editor.storySession(story)

	if (session === undefined) return undefined

	const part = session.story.part
	let found: T | undefined

	session.state.doc.descendants(node => {
		if (found !== undefined) return false
		if (node.type !== nodes.drawing) return !node.isLeaf
		if (isWatermark(part, node)) found = read(part, node)

		return false
	})

	return found
}

// What `read` makes of the first watermark of the headers the pages show (by section, the default header first)
// it makes something of, or undefined.
function shownWatermark<T>(editor: PagedEditor, read: (part: StoryPart, node: Node) => T | undefined): T | undefined {
	const seen = new Set<number>()

	for (const state of bodySectionsOf(editor).states) {
		for (const type of HEADER_TYPES) {
			const story = state.effectiveHeaders[type]

			if (story < 0 || seen.has(story)) continue

			seen.add(story)

			const found = storyWatermark(editor, story, read)

			if (found !== undefined) return found
		}
	}

	return undefined
}

// The headers pages show (-1 for pages showing none): each section's default one, its first page's where it has a
// title page, its even pages' where the document has even and odd headers.
function displayedHeaders(editor: PagedEditor): Set<number> {
	const body = editor.body.session
	const context = body.context
	const { part, states } = bodySectionsOf(editor)
	const evenAndOdd = evenAndOddHeaders(context, body.state.doc)
	const stories = new Set<number>()

	for (const state of states) {
		const first = titlePage(context, part, state)

		for (const type of HEADER_TYPES) {
			if ((type === "first" && !first) || (type === "even" && !evenAndOdd)) continue

			stories.add(state.effectiveHeaders[type])
		}
	}

	return stories
}

function readWatermark(part: StoryPart, node: Node): DocxCurrentWatermark | undefined {
	const edit = isNewWatermark(node) ? drawingEdit(node)?.watermark : undefined

	return edit !== undefined ? fromEdit(edit) : fromSource(part, sourceWatermarkShape(part, node))
}

function sameWatermark(a: DocxCurrentWatermark, b: DocxCurrentWatermark): boolean {
	if (a.kind === "picture") return b.kind === "picture" && a.washout === b.washout
	if (b.kind === "picture") return false

	return a.text === b.text && a.font === b.font && a.color === b.color && a.semitransparent === b.semitransparent && a.layout === b.layout
}

// The watermark the pages show, or null for none; partial where a page shows none or another one.
export function currentWatermark(editor: PagedEditor): DocxCurrentWatermark | null {
	const shown = shownWatermark(editor, readWatermark)

	if (shown === undefined) return null

	for (const story of displayedHeaders(editor)) {
		const own = storyWatermark(editor, story, readWatermark)

		if (own === undefined || !sameWatermark(own, shown)) return { ...shown, partial: true }
	}

	return shown
}

// The media handle of the picture of the picture watermark the pages show (a picture from the file is read into
// the media store), or undefined.
async function shownPicture(editor: PagedEditor): Promise<number | undefined> {
	const context = editor.body.session.context
	const found = shownWatermark(
		editor,
		(part, node): { readonly media: number } | { readonly partName: string; readonly type?: string } | undefined => {
			if (isNewWatermark(node)) {
				const edit = drawingEdit(node)

				return edit?.watermark?.kind === "picture" && typeof edit.media === "number" ? { media: edit.media } : undefined
			}

			const reader = part.reader
			const imageData = reader.descendant(sourceWatermarkShape(part, node), Ns.V, "imagedata")
			const id = imageData < 0 ? undefined : (reader.attr(imageData, Ns.R, "id") ?? reader.attr(imageData, Ns.O, "relid"))
			const ref = id === undefined ? undefined : context.model.mediaRef(part.index, id)

			return ref?.partName === undefined
				? undefined
				: { partName: ref.partName, ...(ref.contentType === undefined ? {} : { type: ref.contentType }) }
		}
	)

	if (found === undefined || "media" in found) return found?.media

	try {
		const bytes = await context.model.package.opc.read(found.partName)

		return context.media.add(bytes, found.type === undefined ? {} : { contentType: found.type })
	} catch (error) {
		if (error instanceof OpcError || error instanceof ZipError) return undefined

		throw error
	}
}

type Extent = { readonly cx: number; readonly cy: number }

// The extent (EMUs) of a picture watermark drawing, or undefined.
function pictureExtent(part: StoryPart, node: Node): Extent | undefined {
	if (isNewWatermark(node)) {
		const edit = drawingEdit(node)

		return edit?.watermark?.kind === "picture" && edit.cx !== undefined && edit.cy !== undefined
			? { cx: edit.cx, cy: edit.cy }
			: undefined
	}

	const reader = part.reader
	const shape = sourceWatermarkShape(part, node)

	if (reader.descendant(shape, Ns.V, "imagedata") < 0) return undefined

	const style = parseStyle(reader.attr(shape, Ns.None, "style"))
	const width = parseLength(style.get("width"))?.value
	const height = parseLength(style.get("height"))?.value

	return width === undefined || height === undefined || !(width > 0) || !(height > 0)
		? undefined
		: { cx: extent(width * EMU_PER_PX), cy: extent(height * EMU_PER_PX) }
}

// The extent of the picture watermark each header the pages show has (by story), and the first one's.
function shownPictureExtents(editor: PagedEditor): { readonly first: Extent | undefined; readonly byStory: Map<number, Extent> } {
	const byStory = new Map<number, Extent>()
	const seen = new Set<number>()
	let first: Extent | undefined

	for (const state of bodySectionsOf(editor).states) {
		for (const type of HEADER_TYPES) {
			const story = state.effectiveHeaders[type]

			if (story < 0 || seen.has(story)) continue

			seen.add(story)

			const own = storyWatermark(editor, story, pictureExtent)

			if (own === undefined) continue

			first ??= own
			byStory.set(story, own)
		}
	}

	return { first, byStory }
}

// The scale (percent of its natural size) a picture `width` EMUs wide is at, or undefined.
function scaleOf(context: DocxEditContext, media: number, width: number): number | undefined {
	const bytes = context.media.bytes(media)
	const image = bytes === undefined ? undefined : sniffImage(bytes)

	return image === undefined || typeof image === "string" ? undefined : (width / naturalExtent(image).cx) * 100
}

// Whether section `state` shows a different first page (w:titlePg), as edited.
function titlePage(context: DocxEditContext, part: StoryPart, state: SectionState): boolean {
	if (state.edit?.titlePage !== undefined) return state.edit.titlePage

	const node = sectionNode(part, state.edit?.base ?? state.key)

	return node >= 0 && context.store.section(part.document, node).titlePage === true
}

// The EMUs a section's text takes across and down: its page less the margins (and a gutter at a side).
function textBox(context: DocxEditContext, part: StoryPart, state: SectionState): { readonly width: number; readonly height: number } {
	const { pageWidth, pageHeight, margins } = resolveSection(sectionProps(context, part, state))
	const gutter = context.model.settings.gutterAtTop ? 0 : Math.max(0, margins.gutter)
	const width = Math.max(1, pageWidth - margins.left - margins.right - gutter)
	const height = Math.max(1, pageHeight - Math.abs(margins.top) - Math.abs(margins.bottom))

	return { width: width * EMU_PER_TWIP, height: height * EMU_PER_TWIP }
}

const extent = (value: number): number => Math.min(MAX_EXTENT, Math.max(1, Math.round(value)))

// The size of a watermark on a page whose text takes `box`, as Word's Auto size gives it: text as wide as the margins
// allow (turned, its corners on them), a picture fitted to them or at its scale.
function watermarkSize(
	context: DocxEditContext,
	watermark: PlacedWatermark,
	box: { readonly width: number; readonly height: number }
): { readonly cx: number; readonly cy: number } | undefined {
	if (watermark.kind === "picture") {
		const bytes = context.media.bytes(watermark.media)
		const image = bytes === undefined ? undefined : sniffImage(bytes)

		if (image === undefined || typeof image === "string") return undefined

		const natural = naturalExtent(image)
		const scale = watermark.scale === undefined ? Math.min(box.width / natural.cx, box.height / natural.cy) : watermark.scale / 100

		return { cx: extent(natural.cx * scale), cy: extent(natural.cy * scale) }
	}

	const aspect = Math.max(TEXT_ASPECT, [...watermark.text].length * TEXT_ASPECT)

	if ((watermark.layout ?? "diagonal") === "diagonal") {
		const height = (Math.min(box.width, box.height) * Math.SQRT2) / (aspect + 1)

		return { cx: extent(height * aspect), cy: extent(height) }
	}

	const height = Math.min(box.height, box.width / aspect)

	return { cx: extent(height * aspect), cy: extent(height) }
}

function watermarkEdit(watermark: DocxWatermark): WatermarkEdit {
	return watermark.kind === "picture"
		? { kind: "picture", washout: watermark.washout ?? true }
		: {
				kind: "text",
				text: watermark.text,
				font: watermark.font ?? DEFAULT_FONT,
				color: watermark.color ?? DEFAULT_COLOR,
				semitransparent: watermark.semitransparent ?? true,
				diagonal: (watermark.layout ?? "diagonal") === "diagonal"
			}
}

// The position at the start of a story's first paragraph, where a watermark's run goes.
function firstParagraphStart(doc: Node): number | undefined {
	let at: number | undefined

	doc.descendants((node, pos) => {
		if (at !== undefined) return false
		if (node.type === nodes.paragraph) {
			at = pos + 1

			return false
		}

		return !node.isLeaf
	})

	return at
}

// A watermark with its picture known; `kept`: the extents headers keep (by story).
type PlacedWatermark =
	| Exclude<DocxWatermark, { readonly kind: "picture" }>
	| (Extract<DocxWatermark, { readonly kind: "picture" }> & {
			readonly media: number
			readonly kept?: ReadonlyMap<number, Extent>
	  })

// Sets the watermark of every page (null: none); a picture without media keeps the picture the pages show. False
// when nothing changed or it cannot be set.
export function applyWatermark(editor: PagedEditor, watermark: DocxWatermark | null): boolean | Promise<boolean> {
	if (watermark === null || watermark.kind === "text") return setWatermark(editor, watermark)

	const chosen = watermark.media

	if (chosen !== undefined) return setWatermark(editor, { ...watermark, media: chosen })

	// The size kept: each header's picture at the extent it has, a header without one at the scale the first gives.
	const kept = watermark.keepSize === true ? shownPictureExtents(editor) : undefined

	return shownPicture(editor).then(media => {
		if (media === undefined) return false

		const context = editor.body.session.context
		// Used or not, the picture is no longer on its way in: the next save may release what nothing uses.
		settleMedia(context, [media])

		const scale = kept?.first === undefined ? undefined : scaleOf(context, media, kept.first.cx)

		return setWatermark(editor, {
			...watermark,
			media,
			...(scale === undefined ? {} : { scale }),
			...(kept === undefined ? {} : { kept: kept.byStory })
		})
	})
}

// The transaction's story without its watermarks.
function withoutWatermarks(session: DocxEditorSession): Transaction {
	const part = session.story.part
	const tr = session.state.tr
	const found: number[] = []

	session.state.doc.descendants((node, pos) => {
		if (node.type !== nodes.drawing) return !node.isLeaf
		if (isWatermark(part, node)) found.push(pos)

		return false
	})

	for (let k = found.length - 1; k >= 0; k--) {
		const pos = found[k] as number

		tr.delete(pos, pos + 1)
	}

	return tr
}

// Puts the watermark at the start of the story's first paragraph; false when it has none.
function placeWatermark(
	context: DocxEditContext,
	tr: Transaction,
	watermark: PlacedWatermark,
	size: { readonly cx: number; readonly cy: number }
): boolean {
	const at = firstParagraphStart(tr.doc)

	if (at === undefined) return false

	const overrides = Object.freeze({
		watermark: Object.freeze(watermarkEdit(watermark)),
		cx: size.cx,
		cy: size.cy,
		docPr: context.ids.next("docPr"),
		...(watermark.kind === "picture" ? { media: watermark.media } : {})
	})

	tr.insert(at, nodes.drawing.create({ src: NO_SOURCE, kind: "vml", index: -1, anchored: true, overrides }))

	return true
}

function setWatermark(editor: PagedEditor, watermark: PlacedWatermark | null): boolean {
	const body = editor.body.session
	const context = body.context

	if (body.readOnly || !pageDesignSupported(context)) return false
	if (watermark?.kind === "picture" && pictureRefusal(context, watermark.media, undefined) !== undefined) return false

	const { part, states } = bodySectionsOf(editor)
	const evenAndOdd = evenAndOddHeaders(context, body.state.doc)
	// Every header a section refers to, those the pages show (by the first section showing each) and the headers to
	// make where a section shows none (keys below -1 until made).
	const referred = new Set<number>()
	const shown = new Map<number, SectionState>()
	const toMake: { readonly state: SectionState; readonly type: DocxHeaderType; readonly key: number }[] = []
	let previous: Record<DocxHeaderType, number> = { default: -1, first: -1, even: -1 }

	for (const state of states) {
		const first = titlePage(context, part, state)
		const showing = { ...previous }

		for (const type of HEADER_TYPES) {
			const own = state.headers[type]

			if (own >= 0) {
				referred.add(own)
				showing[type] = own
			}

			if (watermark === null || (type === "first" && !first) || (type === "even" && !evenAndOdd)) continue

			if (showing[type] === -1) {
				const key = -2 - toMake.length

				toMake.push({ state, type, key })
				showing[type] = key
			}

			if (!shown.has(showing[type])) shown.set(showing[type], state)
		}

		previous = showing
	}

	// Whatever can refuse is decided before any story changes: a refusal leaves the document as it was.
	const sizes = new Map<number, { readonly cx: number; readonly cy: number }>()

	if (watermark !== null) {
		for (const [story, state] of shown) {
			const size =
				(watermark.kind === "picture" ? watermark.kept?.get(story) : undefined) ??
				watermarkSize(context, watermark, textBox(context, part, state))

			if (size === undefined) return false

			sizes.set(story, size)
		}
	}

	const edits: { readonly session: DocxEditorSession; readonly tr: Transaction }[] = []

	for (const story of new Set([...referred, ...shown.keys()])) {
		if (story < 0) continue

		const session = editor.storySession(story)

		if (session === undefined || session.readOnly) {
			if (shown.has(story)) return false

			continue
		}

		const tr = withoutWatermarks(session)
		const size = sizes.get(story)

		if (watermark !== null && size !== undefined && !placeWatermark(context, tr, watermark, size)) return false
		if (tr.docChanged) edits.push({ session, tr })
	}

	if (edits.length === 0 && toMake.length === 0) return false

	// One undo step, however many stories it changes.
	return editor.groupHistory(() => {
		const references = new Map<number, HeaderReferenceEdits>()

		for (const { state, type, key } of toMake) {
			const story = newStory(editor, "header", state.index)
			const session = story === undefined ? undefined : editor.storySession(story)
			const size = sizes.get(key)

			if (story === undefined || session === undefined || size === undefined || watermark === null) return false

			const tr = session.state.tr

			// A header made here holds its watermark from the start: the reference to it is what undoes (a header
			// nothing refers to is left out of the save).
			if (!placeWatermark(context, tr, watermark, size) || !session.dispatch(markInternal(tr).setMeta("addToHistory", false)))
				return false

			references.set(state.index, { ...references.get(state.index), [type]: story })
		}

		for (const { session, tr } of edits) if (!session.dispatch(closeHistory(markCommand(tr)))) return false

		return (
			references.size === 0 ||
			editSections(
				editor,
				[...references.keys()],
				(state, edit) => ({ ...edit, headers: { ...edit.headers, ...references.get(state.index) } }),
				false
			)
		)
	})
}
