import { appendAll } from "../../arrays"
import { OdfNs, canonicalName, readContentPrologue, type ContentPrologue } from "../../odf/index"
import { emitFamilyOf } from "../../pptx/write/emit"
import type { PartChange } from "../../opc/index"
import type { DeckChanges } from "../../presentation/edit/apply"
import { fieldless, sameDigest } from "../../presentation/edit/changes"
import { markupBytes } from "../../presentation/edit/proof"
import { parseInScope } from "../../presentation/edit/canonical"
import { heldStyles, pageMappingSinceBase, textScaleOf } from "../../presentation/edit/apply/design"
import { isRawPart } from "../../presentation/edit/ops"
import {
	PresentationError,
	refused,
	type Deck,
	type Refused,
	type Paragraph,
	type ShapeNode,
	type SlideNode,
	type SlideRef,
	type SourceRef,
	type Xfrm
} from "../../presentation/model"
import { forEachShape, shapeById } from "../../presentation/shapes"
import { inScope, timeNodes } from "../../anim/prune"
import {
	Namespaces,
	NodeKind,
	XmlEditor,
	decodeCharacterData,
	decodeUtf8,
	encodeUtf8,
	parseXml,
	utf8Declared,
	type XmlDocument
} from "../../xml/index"
import { concatBytes, isXmlNameEnd } from "../../xml/bytes"
import type { Fragment } from "../read/context"
import { placeName, type OdpParts } from "../read/document"
import type { PageSpan } from "../read/scan"
import { tableGrid, type ShapeScope } from "../read/shapes"
import type { EmitPiece } from "../../pptx/write/types"
import { emitOdp, type GivenIds, type OdpEmitContext } from "./emit"
import { copyObject, isChartObject } from "./emit/chart"
import { odpDesignStyles, odpNotesTextMarkup } from "./emit/design"
import { IDENTITY, OdpShapeWriter, groupMapping, hasAspects, lineOf, placed, sourceSpan, type Aspects } from "./emit/shape"
import { newPage, pageAspects, pageChanges, startTag, timingPieces } from "./emit/slide"
import { odpTransitionPar, odpTransitionSound, pageIdOf, placeTransitionPar, transitionParOf, withTransitionPar } from "./emit/transition"
import { odpParagraphKey, odpParagraphSource, odpParagraphTargets, odpShapeTargets, odpTimingRoot } from "../../anim/odf"
import { odpGlueTargets, odpNamedShapes } from "./emit/connector"
import {
	contentIds,
	heldIdRenames,
	idsIn,
	markupNames,
	newSettingsMarkup,
	objectPath,
	renameIds,
	savedPageNames,
	settingsMarkup,
	withRenamedIds,
	type MarkupNames
} from "./integrity"
import { withManifestEntries } from "./manifestPrune"
import { settingsAttributes, type SettingsAttribute } from "./emit/presentation"
import { OdpWriteSource, odpWriteSource, outlineOf, timeOutlineOf, type SavedPage } from "./source"
import { notesDiffer, scaledTolerance, slideDiffers } from "./meaning"
import { odpNotesContext, spliceOdpNotes } from "./emit/notes"
import { spliceOdpComments } from "./emit/comment"
import {
	MASTER_PAGE_NAME_SUFFIX,
	OdpStyles,
	STYLE_NAME_SUFFIX,
	attributeValues,
	declared,
	styleDeclarations,
	takenInStreams,
	type OdpWriteEnv
} from "./styles"
import { isRefused } from "../../presentation/refusal"
import { sameBytes } from "../../docx/write/bytes"

// The splice of an ODP save: content.xml is written as the pages of the deck in order, each untouched page
// copied as its byte span of the source (no parse), each touched page parsed as its fragment and spliced element by
// element (only the shapes that differ from the source's reading of the same page are written, the rest copied by
// span), a page an op made written whole. New automatic styles go at the end of office:automatic-styles; custom shows
// and the show's start page follow the pages' names; a duplicated page gets a free name and fresh IDs. styles.xml,
// the manifest and every other entry are copied. Which shapes differ is measured, not trusted from the history's
// dirt: each touched page is compared with a pristine reading of its source (source.ts).

export interface OdpSaveSource {
	readonly parts: OdpParts
}

export interface OdpSaveInput {
	readonly deck: Deck
	readonly source: OdpSaveSource
	readonly changes: DeckChanges
	readonly revision: number
	// Entries this session's saves added that nothing reaches any more: left out, with their manifest entries.
	readonly prune?: readonly string[]
	// Entries a step the history holds names (a deleted picture an undo puts back): one a save leaves out is held for it.
	readonly keep?: readonly string[]
	// The entries this session's saves wrote (judged by the prune, not as the source's media).
	readonly own?: readonly string[]
}

// A copied page's notes thumbnail number rewritten: the value's byte range in content.xml and the bytes it takes.
export interface PageNumberPatch {
	readonly start: number
	readonly end: number
	readonly value: Uint8Array
}

// One page of the written content.xml: copied from the source (its span, its notes thumbnail's page number set to
// its position when that moved), or written (and read back by gate 2).
export type WrittenPage =
	| { readonly kind: "copied"; readonly ref: SlideRef; readonly span: PageSpan; readonly number?: PageNumberPatch }
	| { readonly kind: "written"; readonly ref: SlideRef; readonly bytes: Uint8Array; readonly name: string; readonly source?: PageSpan }

export interface OdpSplice {
	readonly revision: number
	readonly content: Uint8Array | undefined
	readonly pages: readonly WrittenPage[]
	readonly names: ReadonlyMap<SlideRef, string>
	// Of each parsed page, its nodes at the revisions the splice read them (the next reading's baselines).
	readonly baselines: ReadonlyMap<SlideRef, SavedPage>
	// Entries replaced and added (content.xml, and the manifest when an entry is added).
	readonly replace: readonly PartChange[]
	readonly add: readonly PartChange[]
}

// The element naming an embedded object (ODF 1.3 Part 3 §10.4.6.2) and its link (canonical names).
const DRAW_OBJECT = "draw:object"
const XLINK_HREF = "xlink:href"

// Presentation-level changes the ODP writer writes (the slide list, the custom shows and the show settings); the rest
// belong to the families that edit them.
const WRITTEN_PRESENTATION: ReadonlySet<string> = new Set(["slideList", "customShows", "sections", "show", "size"])

const LT = 0x3c
const SLASH = 0x2f
const EQUALS = 0x3d
const QUOTE = 0x22
const APOSTROPHE = 0x27
const NOTES = encodeUtf8(":notes")
const THUMBNAIL = encodeUtf8(":page-thumbnail")
const PAGE_NUMBER = encodeUtf8(":page-number")

function isSpace(byte: number | undefined): boolean {
	return byte === 0x20 || byte === 0x09 || byte === 0x0a || byte === 0x0d
}

function isNameByte(byte: number | undefined): boolean {
	return (
		byte !== undefined &&
		((byte >= 0x61 && byte <= 0x7a) ||
			(byte >= 0x41 && byte <= 0x5a) ||
			(byte >= 0x30 && byte <= 0x39) ||
			byte === 0x2d ||
			byte === 0x2e ||
			byte === 0x5f ||
			byte >= 0x80)
	)
}

function matchesAt(bytes: Uint8Array, at: number, needle: Uint8Array): boolean {
	for (let k = 0; k < needle.length; k++) if (bytes[at + k] !== needle[k]) return false

	return true
}

// The tag a qualified name whose prefix ends at `colon` opens: its "<" and whether it is an end tag, or undefined
// (text, or a prefix reaching back past `from`).
function tagAt(bytes: Uint8Array, colon: number, from: number): { readonly open: number; readonly end: boolean } | undefined {
	let at = colon - 1

	while (at >= from && isNameByte(bytes[at])) at--

	if (at === colon - 1 || at < from) return undefined
	if (bytes[at] === LT) return { open: at, end: false }
	if (bytes[at] === SLASH && at - 1 >= from && bytes[at - 1] === LT) return { open: at - 1, end: true }

	return undefined
}

// Where the notes of the page in bytes [start, end) name another page than `number` (draw:page-number on the
// draw:page-thumbnail of its presentation:notes, ODF 1.3 Part 3 §10.3.4): the value's range and the bytes it takes,
// or undefined. Only the page's tail is scanned (the notes end it); a thumbnail without the attribute stays so.
export function staleThumbnailNumber(bytes: Uint8Array, start: number, end: number, number: number): PageNumberPatch | undefined {
	let close = end
	let notes = -1

	for (let at = end - NOTES.length; at >= start && notes < 0; at--) {
		if (bytes[at] !== NOTES[0] || !matchesAt(bytes, at, NOTES) || !isXmlNameEnd(bytes[at + NOTES.length])) continue

		const tag = tagAt(bytes, at, start)

		if (tag === undefined) continue
		if (tag.end) close = tag.open
		else notes = at + NOTES.length
	}

	if (notes < 0) return undefined

	for (let at = notes; at + THUMBNAIL.length <= close; at++) {
		if (bytes[at] !== THUMBNAIL[0] || !matchesAt(bytes, at, THUMBNAIL) || !isXmlNameEnd(bytes[at + THUMBNAIL.length])) continue

		const tag = tagAt(bytes, at, notes)

		if (tag === undefined || tag.end) continue

		return numberAttribute(bytes, bytes.subarray(tag.open + 1, at), at + THUMBNAIL.length, close, number)
	}

	return undefined
}

// The page-number attribute (in the thumbnail's own prefix) of the start tag whose attributes begin at `from`, when
// its value is not `number`.
function numberAttribute(bytes: Uint8Array, prefix: Uint8Array, from: number, close: number, number: number): PageNumberPatch | undefined {
	let at = from

	while (at < close) {
		while (at < close && isSpace(bytes[at])) at++

		const nameStart = at

		while (at < close && bytes[at] !== EQUALS && !isXmlNameEnd(bytes[at])) at++

		const nameEnd = at

		while (at < close && isSpace(bytes[at])) at++

		if (nameEnd === nameStart || bytes[at] !== EQUALS) return undefined

		at++

		while (at < close && isSpace(bytes[at])) at++

		const quote = bytes[at]

		if (quote !== QUOTE && quote !== APOSTROPHE) return undefined

		const valueStart = at + 1
		const valueEnd = bytes.indexOf(quote, valueStart)

		if (valueEnd < 0 || valueEnd >= close) return undefined

		if (
			nameEnd - nameStart === prefix.length + PAGE_NUMBER.length &&
			matchesAt(bytes, nameStart, prefix) &&
			matchesAt(bytes, nameStart + prefix.length, PAGE_NUMBER)
		) {
			const value = encodeUtf8(String(number))

			return sameBytes(bytes.subarray(valueStart, valueEnd), value) ? undefined : { start: valueStart, end: valueEnd, value }
		}

		at = valueEnd + 1
	}

	return undefined
}

// A written page's notes thumbnail naming the page at `number`.
function withPageNumber(bytes: Uint8Array, number: number): Uint8Array {
	const patch = staleThumbnailNumber(bytes, 0, bytes.length, number)

	return patch === undefined ? bytes : concatBytes([bytes.subarray(0, patch.start), patch.value, bytes.subarray(patch.end)])
}

// A copied page at position `number` (1-based).
function copiedPage(bytes: Uint8Array, ref: SlideRef, span: PageSpan, number: number): WrittenPage {
	const patch = staleThumbnailNumber(bytes, span.start, span.end, number)

	return patch === undefined ? { kind: "copied", ref, span } : { kind: "copied", ref, span, number: patch }
}

// A copied page's bytes, in pieces of `source` (content.xml) and its number.
function copiedChunks(source: Uint8Array, page: WrittenPage & { kind: "copied" }): Uint8Array[] {
	const { span, number } = page

	return number === undefined
		? [source.subarray(span.start, span.end)]
		: [source.subarray(span.start, number.start), number.value, source.subarray(number.end, span.end)]
}

// Whether `other` [start, end) holds a copied page as the splice wrote it.
export function sameCopied(
	source: Uint8Array,
	page: WrittenPage & { kind: "copied" },
	other: Uint8Array,
	start: number,
	end: number
): boolean {
	let at = start

	for (const piece of copiedChunks(source, page)) {
		if (at + piece.length > end || !sameBytes(piece, other.subarray(at, at + piece.length))) return false

		at += piece.length
	}

	return at === end
}

// A shape's identity in the source: the element its ref names in its fragment (a page of content.xml, or markup an
// undo held), never the node index alone (a held fragment numbers its nodes from 1 too).
function sourceKey(shape: ShapeNode): string | undefined {
	const src = shape.src

	return src?.format === "odp" ? `${src.part}\u0000${String(src.fragment)}\u0000${String(src.epoch)}\u0000${String(src.node)}` : undefined
}

// The box each table of `shapes` has on its page, its groups' mappings applied.
function tableBoxes(shapes: readonly ShapeNode[], m = IDENTITY, out = new Map<ShapeNode, Xfrm>()): Map<ShapeNode, Xfrm> {
	for (const shape of shapes) {
		if (shape.frame?.kind === "table" && shape.xfrm !== undefined) out.set(shape, placed(shape.xfrm, m))
		if (shape.children === undefined) continue

		const inner = groupMapping(m, shape.xfrm)

		if (!isRefused(inner)) tableBoxes(shape.children, inner, out)
	}

	return out
}

// Whether a table's element (`was`, as that reads), its frame written with `box`, reads other column widths than the shape
// has: those that state none follow the frame. A frame that keeps its box is not written: what it states may be another
// (its master's shows, or a scaled one). A locked table's cells are not written from the model.
function refitsColumns(shape: ShapeNode, was: ShapeNode, box: Xfrm | undefined, source: OdpWriteSource): boolean {
	if (shape.lock !== undefined || shape.frame?.kind !== "table" || was.frame?.kind !== "table") return false
	if (box === undefined || sameDigest(box, was.xfrm)) return false

	const { grid } = shape.frame.table
	const { src } = was.frame.table
	const fragment = src === undefined ? undefined : source.fragmentOf(src)

	if (fragment === undefined || src?.format !== "odp") return false

	return tableGrid(source.heldContext(), fragment, src.node, box.cx).some((read, k) => Math.abs(read - (grid[k] ?? 0)) > 1)
}

// What of each shape differs from the pristine reading of its page (matched by source element).
export function shapeAspects(
	target: readonly ShapeNode[],
	pristine: readonly ShapeNode[],
	source: OdpWriteSource
): Map<ShapeNode, Aspects> {
	const before = new Map<string, ShapeNode>()
	const out = new Map<ShapeNode, Aspects>()
	const boxes = tableBoxes(target)

	forEachShape(pristine, shape => {
		const key = sourceKey(shape)

		if (key !== undefined) before.set(key, shape)
	})

	forEachShape(target, shape => {
		const key = sourceKey(shape)
		const was = key === undefined ? undefined : before.get(key)

		if (was === undefined) return

		const aspects: Aspects = {
			pristine: was,
			...(sameDigest(shape.xfrm, was.xfrm) ? {} : { xfrm: true }),
			...(sameDigest(shape.props?.fill, was.props?.fill) ? {} : { fill: true }),
			...(sameDigest(lineOf(shape), lineOf(was)) ? {} : { ln: true }),
			...(sameDigest(shape.props?.effects, was.props?.effects) ? {} : { effects: true }),
			...(sameDigest(shape.props?.bodyPr, was.props?.bodyPr) ? {} : { bodyPr: true }),
			...(sameDigest(outline(shape), outline(was)) ||
			(shape.kind === "sp" && source.holdsOutline(shape.props?.geometry, was.props?.geometry))
				? {}
				: { geometry: true }),
			...(sameDigest(fieldless(shape.text), fieldless(was.text))
				? {}
				: sameDigest(textWithoutArea(shape), textWithoutArea(was))
					? { textArea: true }
					: { text: true }),
			...(sameDigest(shape.alt, was.alt) ? {} : { alt: true }),
			...(shape.name === was.name ? {} : { name: true }),
			...(shape.hidden === was.hidden ? {} : { hidden: true }),
			...(sameDigest(shape.actions, was.actions) ? {} : { actions: true }),
			...(sameDigest(shape.connection, was.connection) ? {} : { connection: true }),
			...(((shape.frame?.kind === "table" || shape.frame?.kind === "chart") && !sameDigest(shape.frame, was.frame)) ||
			refitsColumns(shape, was, boxes.get(shape), source)
				? { frame: true }
				: {})
		}

		out.set(shape, aspects)
	})

	return out
}

// A shape's text but for its text area (its style's to say).
function textWithoutArea({ text }: ShapeNode): unknown {
	return text === undefined ? undefined : fieldless({ ...text, bodyPr: {} })
}

// A shape's outline: none given is a rectangle (a frame, a session's notes body), as the reader reads one back.
function outline(shape: ShapeNode): unknown {
	return shape.props?.geometry ?? (shape.kind === "sp" ? { kind: "preset", preset: "rect", guides: [] } : undefined)
}

function placeholderKind(ph: ShapeNode["ph"]): unknown {
	return ph === undefined ? undefined : { type: ph.type, idx: ph.idx }
}

// Content a shape's family alone writes (a chart, media): differs → refused until that family is built, never
// dropped. A table's cells are written by the table family (the frame aspect).
function familyContent(target: readonly ShapeNode[], pristine: readonly ShapeNode[]): Refused | undefined {
	const before = new Map<string, ShapeNode>()

	forEachShape(pristine, shape => {
		const key = sourceKey(shape)

		if (key !== undefined) before.set(key, shape)
	})

	let found: Refused | undefined

	forEachShape(target, shape => {
		if (found !== undefined) return

		const key = sourceKey(shape)
		const was = key === undefined ? undefined : before.get(key)

		if (was === undefined) return
		if (shape.kind !== was.kind) found = refused("unsupported", "a shape of another kind")
		else if (
			(shape.frame?.kind !== "table" && shape.frame?.kind !== "chart" && !sameDigest(shape.frame, was.frame)) ||
			!sameDigest(shape.media, was.media)
		)
			found = refused("notImplemented", `odp emit ${shape.frame?.kind ?? "media"}`)
		// What a placeholder is (ODF holds its kind; idxWritten is how a pptx writes its idx).
		else if (!sameDigest(placeholderKind(shape.ph), placeholderKind(was.ph)))
			found = refused("unsupported", "a placeholder of another kind")
	})

	return found
}

const TRAILING: ReadonlySet<string> = new Set(["presentation:animations", "presentation:notes"])

// Whether two readings of a shape hold the same paragraphs, text for text, in order.
function sameParagraphs(shape: ShapeNode, other: ShapeNode): boolean {
	const a = shape.text?.paragraphs ?? []
	const b = other.text?.paragraphs ?? []
	const plain = (paragraph: Paragraph | undefined) => paragraph?.runs.map(run => (run.kind === "r" ? run.text : run.kind)).join("")

	return a.length === b.length && a.every((paragraph, at) => plain(paragraph) === plain(b[at]))
}

// Whether a shape's paragraphs are those of its element (`was`, as that reads), copied with it: not edited since, or kept as
// written with the shape.
function keepsText(shape: ShapeNode, was: ShapeNode): boolean {
	return (shape.lock !== undefined && shape.synthetic !== true) || sameDigest(fieldless(shape.text), fieldless(was.text))
}

// Every style name a file of the deck's session defined or referred to: held markup may refer to one still, also one no
// file defines, which must not come to mean a new style.
const styleNamesHad = new WeakMap<Deck, Set<string>>()

// Every page name a file of the deck's session has had.
const pageNamesHad = new WeakMap<Deck, Set<string>>()

// Where a jump copied as it is lands, by the page name it holds: the slide written under it (`names`), or no slide for a
// name a file of the session had (`now`: this one's) and none is written under. (One no file had was dead in the source.)
function landings(deck: Deck, names: ReadonlyMap<SlideRef, string>, now: readonly (string | undefined)[]): Map<string, SlideRef> {
	let had = pageNamesHad.get(deck)

	if (had === undefined) {
		had = new Set()
		pageNamesHad.set(deck, had)
	}

	for (const name of now) if (name !== undefined) had.add(name)

	const out = new Map<string, SlideRef>()

	for (const name of had) out.set(name, -1 as SlideRef)
	for (const [ref, name] of names) out.set(name, ref)

	return out
}

// The parts of content.xml around its pages: where office:automatic-styles takes new styles, and the settings.
interface ContentLayout {
	readonly stylesAt: number
	// Markup that opens and closes the automatic styles when the stream has none or an empty element.
	readonly stylesOpen: string
	readonly stylesClose: string
	readonly stylesEnd: number
	readonly declarations: string
}

function contentLayout(prologue: ContentPrologue): ContentLayout | Refused {
	if (!prologue.sliced) return refused("unsupported", "a content stream that is not UTF-8")

	const document = prologue.document
	const root = prologue.root

	for (let node = document.firstChildElement(root); node >= 0; node = document.nextSiblingElement(node)) {
		if (prologue.namespaces.elementUri(node) !== OdfNs.office || document.localName(node) !== "automatic-styles") continue

		if (document.isSelfClosing(node)) {
			const name = document.name(node)

			return {
				stylesAt: document.start(node),
				stylesEnd: document.end(node),
				stylesOpen: `<${name}>`,
				stylesClose: `</${name}>`,
				declarations: ""
			}
		}

		return {
			stylesAt: document.contentEnd(node),
			stylesEnd: document.contentEnd(node),
			stylesOpen: "",
			stylesClose: "",
			declarations: ""
		}
	}

	const office = prologue.namespaces.prefixFor(root, OdfNs.office)
	const name = office === undefined || office === "" ? "office:automatic-styles" : `${office}:automatic-styles`
	const declarations = office === undefined ? ` xmlns:office="${OdfNs.office}"` : ""

	return {
		stylesAt: prologue.bodyStart,
		stylesEnd: prologue.bodyStart,
		stylesOpen: `<${name}${declarations}>`,
		stylesClose: `</${name}>`,
		declarations
	}
}

// The presentation:settings element after the last page (its byte range in content.xml), found by its name.
function settingsRange(bytes: Uint8Array, from: number, prefix: string): { readonly start: number; readonly end: number } | undefined {
	const needle = encodeUtf8(`<${prefix}:settings`)
	let at = -1

	for (let k = bytes.indexOf(0x3c, from); k >= 0; k = bytes.indexOf(0x3c, k + 1)) {
		let match = true

		for (let j = 0; j < needle.length && match; j++) if (bytes[k + j] !== needle[j]) match = false

		const next = bytes[k + needle.length]

		if (match && (next === 0x20 || next === 0x3e || next === 0x2f || next === 0x0a || next === 0x0d || next === 0x09)) {
			at = k

			break
		}
	}

	if (at < 0) return undefined

	const closing = encodeUtf8(`</${prefix}:settings>`)
	let quote = 0
	let tagEnd = -1

	for (let k = at + 1; k < bytes.length; k++) {
		const byte = bytes[k]

		if (quote !== 0) {
			if (byte === quote) quote = 0
		} else if (byte === 0x22 || byte === 0x27) quote = byte as number
		else if (byte === 0x3e) {
			tagEnd = k

			break
		}
	}

	if (tagEnd < 0) return undefined
	if (bytes[tagEnd - 1] === 0x2f) return { start: at, end: tagEnd + 1 }

	for (let k = bytes.indexOf(0x3c, tagEnd); k >= 0; k = bytes.indexOf(0x3c, k + 1)) {
		let match = true

		for (let j = 0; j < closing.length && match; j++) if (bytes[k + j] !== closing[j]) match = false

		if (match) return { start: at, end: k + closing.length }
	}

	return undefined
}

function isWhitespace(bytes: Uint8Array): boolean {
	for (const byte of bytes) if (byte !== 0x20 && byte !== 0x09 && byte !== 0x0a && byte !== 0x0d) return false

	return true
}

// The chart objects of the package a page's frames name.
function chartObjects(parts: OdpParts, bytes: Uint8Array): Set<string> {
	const out = new Set<string>()

	for (const match of decodeUtf8(bytes).matchAll(/:href="(?:\.\/)?([^"#]+?)\/?"/gu))
		if (isChartObject(parts, match[1] ?? "")) out.add(match[1] ?? "")

	return out
}

interface Reading {
	readonly shapes: readonly ShapeNode[]
	readonly byNode: ReadonlyMap<number, ShapeNode>
}

const CONTINUED_LIST = "text:continue-list"
const ID_ATTRIBUTES: readonly string[] = ["xml:id", "draw:id", "text:id", CONTINUED_LIST]

// The ids an element and those in it have (a glue point's draw:id is a number of its shape's own), and the lists theirs
// continue by id.
function idAttributes(fragment: Fragment, root: number): Map<number, GivenIdList> {
	const out = new Map<number, GivenIdList>()
	const stack = [root]

	for (let node = stack.pop(); node !== undefined; node = stack.pop()) {
		if (fragment.name(node) !== "draw:glue-point") {
			const attributes = fragment.attributes(node)
			const ids = ID_ATTRIBUTES.flatMap(name => {
				const value = attributes.get(name)

				return value === undefined ? [] : [[name, value] as const]
			})

			if (ids.length > 0) out.set(node, ids)
		}

		for (let child = fragment.document.firstChildElement(node); child >= 0; child = fragment.document.nextSiblingElement(child))
			stack.push(child)
	}

	return out
}

type GivenIdList = readonly (readonly [string, string])[]
type Give = (at: SourceRef | undefined, ids: GivenIdList) => void

// The id a paragraph's element is named by.
function paragraphId(fragment: Fragment, node: number): string | undefined {
	const attributes = fragment.attributes(node)

	return attributes.get("xml:id") ?? attributes.get("text:id")
}

class Splicer {
	readonly deck: Deck
	readonly parts: OdpParts
	readonly source: OdpWriteSource
	readonly styles: OdpStyles
	readonly context: OdpEmitContext
	readonly names: Map<SlideRef, string>
	// Where a jump in markup copied as it is lands (landings).
	private readonly lands: ReadonlyMap<string, SlideRef>
	// content.xml's prologue, parsed once for the save.
	readonly prologue: ContentPrologue
	// The namespaces content.xml's root binds (new pages and styles declare what it does not).
	readonly scope: ReadonlyMap<string, string>
	// Generated markup (the styles it names are the ones kept).
	readonly written: string[] = []
	private readonly fragments = new WeakMap<XmlDocument, Fragment>()
	private readonly notesNames = new Map<string, string>()
	private ids: Set<string> | undefined
	// Those this save named an element with.
	private readonly handed = new Set<string>()
	// Those of the file alone.
	private fileIds: ReadonlySet<string> | undefined
	// Those shapes written from markup of their own took on the pages written so far (ownIds()).
	private readonly ownTaken = new Set<string>()
	// Ids this save gave the elements of a source page fragment, by fragment and target: a page duplicated in the same
	// save takes the same ones before its copy is renamed, as it would after a rebase (so a state writes the same ids).
	private readonly givenIds = new Map<string, string>()
	// The ids the page being written gives source elements (an animated shape's, a targeted paragraph's): a source span
	// copied into rewritten markup carries them (bytes()).
	private given: GivenIds | undefined
	// The shapes of the page being written and of held markup as their fragments read there, by element (reading()).
	private readings = new WeakMap<Fragment, Reading>()
	// The field texts of the page being written (a held shape's markup is held without the page's).
	private fields: ShapeScope["text"]["fields"]
	// Of the shapes of the page being written, the element each paragraph is written from (paragraphSource()).
	private readonly paragraphSources = new WeakMap<ShapeNode, readonly (SourceRef | undefined)[]>()

	constructor(deck: Deck, parts: OdpParts, source: OdpWriteSource, names: Map<SlideRef, string>, lands: ReadonlyMap<string, SlideRef>) {
		this.deck = deck
		this.parts = parts
		this.source = source
		this.names = names
		this.lands = lands

		const env: OdpWriteEnv = {
			// Held markup names styles a save retired, and its new styles copy them.
			context: source.heldContext(),
			stylesFragment: parts.stylesFragment,
			fragmentOf: document => this.fragments.get(document),
			sourceFragment: src => this.source.fragmentOf(src),
			textScale: fragment => this.source.textScale(fragment),
			pageName: ref => names.get(ref),
			inFile: path => parts.opc.entry(path) !== undefined,
			placeholderBoxes: source.placeholderBoxes,
			mirrorValues: source.mirrorValues,
			newOutlines: source.newOutlines,
			dispatch: emitOdp,
			familyOf: emitFamilyOf
		}
		const prologue = readContentPrologue(parts.content.bytes)
		const had = styleNamesHad.get(deck) ?? new Set<string>()

		styleNamesHad.set(deck, had)
		for (const name of takenInStreams(parts, prologue)) had.add(name)

		const taken = new Set([...had, ...source.retired.keys()])

		this.prologue = prologue
		this.scope = prologue.namespaces.inScope(prologue.root)
		this.styles = new OdpStyles(env, "content", taken, styleDeclarations(this.scope))
		// The styles a save retired first (what an undo returns to had them; a source may hold equal copies, as Google's
		// export does), then the stream's own: a style written again in the form one of them has takes its name, so a state
		// saved again (an undo back to it) writes the same bytes.
		const own = new Map<string, string>(source.retired)
		// Date and time styles likewise (a data style may share its name with a style).
		const data = new Map<string, string>(source.retired)

		if (prologue.sliced) {
			const document = prologue.document

			for (let section = document.firstChildElement(prologue.root); section >= 0; section = document.nextSiblingElement(section)) {
				if (document.localName(section) !== "automatic-styles") continue

				for (let style = document.firstChildElement(section); style >= 0; style = document.nextSiblingElement(style)) {
					const local = document.localName(style)
					const into = local === "style" ? own : local === "date-style" || local === "time-style" ? data : undefined
					const name = document.attributes(style).find(attribute => attribute.name === "style:name")?.value

					if (into === undefined || name === undefined || into.has(name)) continue

					const raw = document.raw(style)

					into.set(name, decodeUtf8(raw, 0, raw.length))
				}
			}
		}

		this.styles.reuseRetired(own)
		this.styles.reuseDataStyles(data)
		this.context = { deck, document: undefined, editor: undefined, styles: this.styles }
	}

	fragment(span: PageSpan): Fragment {
		const fragment = this.source.fragment(span)

		this.fragments.set(fragment.document, fragment)

		return fragment
	}

	// The bytes of pieces, holes copied from `document`, generated strings kept for the style collection.
	// A shape's markup where it goes: the prefixes it writes that the scope there does not bind declared on its start tag
	// (a page whose document binds no xlink, a picture written into it).
	private shapeBytes(
		pieces: readonly EmitPiece[],
		fragment: { readonly document: XmlDocument; readonly namespaces: Namespaces },
		at: number
	): Uint8Array {
		const bytes = this.bytes(pieces, fragment.document)

		return encodeUtf8(declared(decodeUtf8(bytes, 0, bytes.length), fragment.namespaces.inScope(at)))
	}

	bytes(pieces: readonly EmitPiece[], document: XmlDocument | undefined): Uint8Array {
		for (const piece of pieces) if (typeof piece === "string") this.written.push(piece)

		const given = document === undefined || this.given?.has(document) !== true ? undefined : this.given
		const out =
			given === undefined || document === undefined
				? pieces
				: pieces.map(piece => (typeof piece === "object" && "hole" in piece ? sourceSpan(document, piece.hole, given) : piece))

		return markupBytes({ kind: "markup", pieces: out }, document)
	}

	// A page written from its source: its start tag patched, its shapes and notes spliced against the pristine reading
	// of the same markup. `span`: the source page it was read from (a page held by an undo has none); `replaced`: the page
	// the file has of the slide.
	async page(
		node: SlideNode,
		fragment: Fragment,
		pristine: { readonly slide: SlideNode; readonly notes: SlideNode | undefined },
		duplicate: boolean,
		span: PageSpan | undefined,
		replaced: PageSpan | undefined
	): Promise<Uint8Array | undefined | Refused> {
		const document = fragment.document
		const page = document.firstChildElement(document.documentElement())

		this.fragments.set(document, fragment)
		this.readings = new WeakMap()
		this.fields = this.parts.pageTextFields(fragment, page)
		this.reading(fragment, pristine.slide.shapes)

		// A page the file has not (its delete was saved): no id it has is free.
		if (span === undefined) {
			const ids = (this.ids ??= contentIds(this.parts.content.bytes))

			for (const id of contentIds(document.bytes)) ids.add(id)
		}

		const name = this.names.get(node.ref) ?? node.name ?? ""
		const aspects = pageAspects(node, pristine.slide, name)
		// The ids this save gives source elements, set on them below, and carried by any copy of them a rewrite makes.
		const given = new Map<XmlDocument, Map<number, (readonly [string, string])[]>>()
		const give = this.giver(given, fragment)
		const timed = aspects.timing === true
		const onPage = this.onPage(node, fragment, pristine.slide)
		const own = this.ownIds(node, { fragment, onPage, timed }, replaced, give)
		const targetIds = this.targetIds(fragment, node, onPage, timed, own.shapes, give)
		const paragraphIds = this.paragraphIds(fragment, node, onPage, timed, own.paragraphs, give)

		if (isRefused(paragraphIds)) return paragraphIds

		this.given = given.size === 0 ? undefined : given

		const context: OdpEmitContext = {
			...this.context,
			document,
			...(targetIds.size === 0 ? {} : { targetIds }),
			...(paragraphIds.size === 0 ? {} : { paragraphIds }),
			...(given.size === 0 ? {} : { givenIds: given })
		}
		const attributes = pageChanges(this.deck, node, aspects, fragment.attributes(page), context)

		if (isRefused(attributes)) return attributes

		// A page without a name reads as its place's: one that moved is given the name it had.
		if (
			!attributes.has("draw:name") &&
			!fragment.attributes(page).has("draw:name") &&
			placeName(this.deck.slides.indexOf(node.ref)) !== name
		)
			attributes.set("draw:name", name)

		const editor = new XmlEditor(document)
		const slideEdits = this.container(editor, fragment, page, node, node.shapes, pristine.slide.shapes, context)

		if (isRefused(slideEdits)) return slideEdits

		// The transition par begins by the page's id; a page without one is given one.
		let par: string | undefined

		if (aspects.transition === true && odpTransitionPar(node.transition, "") !== undefined) {
			let id = pageIdOf(fragment.attributes(page))

			if (id === undefined) {
				id = this.freshId()
				attributes.set("xml:id", id)
				attributes.set("draw:id", id)
			}

			const sound = odpTransitionSound(node.transition, context)

			if (isRefused(sound)) return sound

			par = odpTransitionPar(node.transition, id, sound)
		}

		// An element still in place takes its ids here; one a rewrite covers has them in the new markup already (its copy
		// through bytes(), a shape's rewritten tag in emit/shape.ts, a paragraph the text family wrote). A paragraph target is
		// the text:p's own xml:id, as LibreOffice writes it.
		for (const [at, ids] of given.get(document) ?? [])
			if (!editor.covered(at)) for (const [attribute, value] of ids) editor.setAttribute(at, attribute, value)

		this.given = undefined

		const placed = timed ? this.timing(editor, fragment, page, node, context, aspects.transition === true, par) : false

		if (isRefused(placed)) return placed
		if (aspects.transition === true && !placed) placeTransitionPar(editor, fragment, page, par)

		const notesNode = node.notes === undefined ? undefined : this.deck.nodes.get(node.notes)
		const notesContext = odpNotesContext(context)

		this.fields = undefined

		if (notesNode?.src?.format === "odp" && pristine.notes !== undefined) {
			const notesEdits = this.container(
				editor,
				fragment,
				notesNode.src.node,
				notesNode,
				notesNode.shapes,
				pristine.notes.shapes,
				notesContext
			)

			if (isRefused(notesEdits)) return notesEdits
		} else if (notesNode !== undefined || pristine.notes !== undefined) {
			// Notes the session made (or an undo took back after the save that wrote them): the page's presentation:notes.
			const made = spliceOdpNotes(
				node,
				notesNode,
				pristine.notes,
				this.deck.slides.indexOf(node.ref) + 1,
				fragment,
				page,
				editor,
				notesContext
			)

			if (made !== undefined) return made
		}

		spliceOdpComments(this.deck, node, fragment, page, editor)

		const edited = editor.changed ? editor.serialize() : document.bytes
		const out = notesNode === undefined ? edited : this.notesText(edited, fragment)

		if (attributes.size === 0 && out === document.bytes && !duplicate) return undefined

		// An empty element the edits gave content is written with an end tag, as the editor wrote it.
		const selfClosing = document.isSelfClosing(page)
		const filled = selfClosing && out !== document.bytes
		const empty = selfClosing && !filled
		const head = startTag(fragment, page, attributes, empty)
		const close = empty ? "" : `</${document.name(page)}>`
		// The page's content as edited: everything between its start and end tags (edits stay inside the page).
		const contentStart = filled ? document.openEnd(page) - 1 : document.contentStart(page)
		const tailLength = document.bytes.length - (filled ? document.end(page) - encodeUtf8(close).length : document.contentEnd(page))
		const content = empty ? new Uint8Array(0) : out.subarray(contentStart, out.length - tailLength)

		this.written.push(head)

		let bytes = concatBytes([encodeUtf8(head), content, encodeUtf8(close)])

		// A page written back as the bytes it was (a model the file reads in another form: a relative jump the file
		// names by page) is copied.
		if (!duplicate && span !== undefined && sameBytes(bytes, this.parts.content.bytes.subarray(span.start, span.end))) return undefined

		if (duplicate && span !== undefined) {
			const renamed = this.renamed(bytes, span.inject, node.ref)

			if (isRefused(renamed)) return renamed

			bytes = renamed
		}

		return bytes
	}

	// A page's notes naming a style of styles.xml that a scaled size change scales: they keep their size, so they name
	// copies that state what it stated. A styles.xml an undo put back is written as it was, not scaled; markup it put back
	// from before the change means the styles as the scale leaves them.
	private notesText(page: Uint8Array, fragment: Fragment): Uint8Array {
		if (textScaleOf(this.deck) === 1 || heldStyles(this.deck) !== undefined || this.source.textScale(fragment) === 1) return page

		let changed = false
		const whole = decodeUtf8(page)
		const master = /\sdraw:master-page-name="([^"]*)"/u.exec(whole.slice(0, whole.indexOf(">")))?.[1]
		const text = whole.replace(/<presentation:notes\b.*<\/presentation:notes>/su, markup => {
			const notes = odpNotesTextMarkup(markup, this.styles, this.notesNames, master)

			changed = notes !== markup

			if (changed) this.written.push(notes)

			return notes
		})

		return changed ? encodeUtf8(text) : page
	}

	// Sets the ids given to a source element, by the document it is in.
	private giver(given: Map<XmlDocument, Map<number, GivenIdList>>, page?: Fragment): Give {
		return (at, ids) => {
			const held = at?.format !== "odp" ? undefined : page?.holds(at) === true ? page : this.source.fragmentOf(at)

			if (at === undefined || held === undefined) return

			const nodes = given.get(held.document) ?? new Map<number, GivenIdList>()

			given.set(held.document, nodes.set(at.node, ids))
		}
	}

	// The shapes of the page (`pristine`) that those written from markup of their own are, by the ids of these: the one whose
	// element has the id theirs has, else the one of their number, unless another shape is it. (The page numbers its shapes as
	// it reads: once a group is gone or new, a number may be another's, so one of the same name and kind goes before it.)
	private onPage(node: SlideNode, fragment: Fragment, pristine: SlideNode): ReadonlyMap<number, ShapeNode> {
		const out = new Map<number, ShapeNode>()
		const held: ShapeNode[] = []
		const written = new Set<number>()

		forEachShape(node.shapes, shape => {
			if (shape.src?.format === "odp" && fragment.holds(shape.src)) written.add(shape.src.node)
			else held.push(shape)
		})

		if (held.length === 0) return out

		const free = new Map<number, ShapeNode>()
		const byId = new Map<string, ShapeNode>()
		const byName = new Map<string, ShapeNode | undefined>()
		const nameOf = (shape: ShapeNode): string => `${shape.kind} ${shape.name}`

		forEachShape(pristine.shapes, shape => {
			if (shape.src?.format !== "odp" || written.has(shape.src.node)) return

			const id = this.elementId(shape, fragment)

			free.set(shape.id, shape)
			if (id !== undefined) byId.set(id, shape)
			if (shape.name !== "") byName.set(nameOf(shape), byName.has(nameOf(shape)) ? undefined : shape)
		})

		const take = (shape: ShapeNode, found: ShapeNode | undefined): void => {
			if (out.has(shape.id) || found === undefined || free.get(found.id) !== found) return

			free.delete(found.id)
			out.set(shape.id, found)
		}

		for (const shape of held) {
			const id = this.elementId(shape, fragment)

			if (id !== undefined) take(shape, byId.get(id))
		}

		for (const shape of held) {
			const numbered = free.get(shape.id)

			if (numbered !== undefined && nameOf(numbered) === nameOf(shape)) take(shape, numbered)
		}

		for (const shape of held) take(shape, byName.get(nameOf(shape)))
		for (const shape of held) take(shape, free.get(shape.id))

		return out
	}

	// The ids given to shapes of a page written from markup of their own (a paste, one an undo put back), to their
	// paragraphs and to what else in them has one (a list), other than the ones they come with: where another element has
	// that (a shape beside its original, or of another page), or the page's timing or a connector names their element on the
	// page (`onPage`) by another. A timing written as the page has it (not `timed`) names a paragraph by its place alone.
	private ownIds(
		node: SlideNode,
		page: { readonly fragment: Fragment; readonly onPage: ReadonlyMap<number, ShapeNode>; readonly timed: boolean } | undefined,
		replaced: PageSpan | undefined,
		give: Give
	): { readonly shapes: ReadonlyMap<number, string>; readonly paragraphs: ReadonlyMap<string, string> } {
		const out = { shapes: new Map<number, string>(), paragraphs: new Map<string, string>() }
		const held: { readonly shape: ShapeNode; readonly fragment: Fragment }[] = []
		const taken = new Set<string>()
		// Shapes of the page by their element: a copy no save has written yet names its original's.
		const byElement = new Map<number, ShapeNode[]>()

		forEachShape(node.shapes, shape => {
			const { src } = shape

			if (src?.format !== "odp") return

			if (page?.fragment.holds(src) === true) {
				byElement.set(src.node, [...(byElement.get(src.node) ?? []), shape])

				return
			}

			const fragment = this.source.fragmentOf(src)

			if (fragment !== undefined) held.push({ shape, fragment })
		})

		for (const same of byElement.values())
			for (const copy of same.sort((a, b) => a.id - b.id).slice(1)) {
				const id = page === undefined ? undefined : this.elementId(copy, page.fragment)

				// (A copy is written moved: its start tag takes the id.)
				if (id !== undefined) out.shapes.set(copy.id, this.newId(id))
			}

		if (held.length === 0) return out

		const ids = (this.ids ??= contentIds(this.parts.content.bytes))
		const here = page === undefined ? undefined : contentIds(page.fragment.document.bytes)
		const content = this.parts.content.bytes
		const own = replaced === undefined ? undefined : contentIds(content.subarray(replaced.start, replaced.end))

		// (The page its page was read from may have it still, from before the shape was put back or the page copied; the page
		// written in place of `replaced` has what is written of it alone.)
		for (const id of (this.fileIds ??= contentIds(content))) if (here?.has(id) !== true && own?.has(id) !== true) taken.add(id)
		for (const id of this.ownTaken) if (here?.has(id) !== true) taken.add(id)

		// Markup of its own may have ids the file has not.
		for (const { document } of new Set(held.map(({ fragment }) => fragment))) for (const id of contentIds(document.bytes)) ids.add(id)

		const pageIds = new Set<string>()

		if (page !== undefined)
			forEachShape(node.shapes, shape => {
				if (shape.src === undefined || !page.fragment.holds(shape.src)) return

				const id = this.elementId(shape, page.fragment)

				if (id !== undefined) taken.add(id)

				// (A group's members, by themselves: one taken out may still be in its element.)
				if (shape.kind !== "grpSp" && shape.src?.format === "odp")
					for (const [, ids] of idAttributes(page.fragment, shape.src.node))
						for (const [name, value] of ids) if (name !== CONTINUED_LIST) pageIds.add(value)
			})

		for (const id of pageIds) taken.add(id)

		const named = odpNamedShapes(node)
		const targeted = new Set(odpParagraphTargets(node.timing, true).map(({ shape, paragraph }) => odpParagraphKey(shape, paragraph)))
		// The id for an element with `own`, `was` the one its element on the page has; undefined: it keeps its own.
		const chosen = (own: string, isNamed: boolean, was: () => string | undefined): string | undefined => {
			const before = isNamed || taken.has(own) ? was() : undefined
			const id = before !== undefined && !taken.has(before) ? before : taken.has(own) ? this.newId(own) : own

			taken.add(id)
			this.ownTaken.add(id)

			return id === own ? undefined : id
		}

		// By the document of their markup, the ids its elements go by now, and what else in each shape has one.
		const names = new Map<XmlDocument, Map<string, string>>()
		const others = new Map<ShapeNode, ReadonlyMap<number, GivenIdList>>()

		// (Those something names first: a copy never takes the name of its original.)
		for (const { shape, fragment } of [...held].sort((a, b) => Number(named.has(b.shape.id)) - Number(named.has(a.shape.id)))) {
			const own = this.elementId(shape, fragment)
			const before = page?.onPage.get(shape.id)
			const id =
				own === undefined
					? undefined
					: chosen(own, named.has(shape.id), () =>
							before === undefined || page === undefined ? undefined : this.elementId(before, page.fragment)
						)

			if (id !== undefined) {
				out.shapes.set(shape.id, id)
				give(shape.src, [
					["xml:id", id],
					["draw:id", id]
				])
			}

			if (shape.kind === "grpSp" || shape.src?.format !== "odp") continue

			const was =
				before === undefined || (page?.timed === true && !sameParagraphs(shape, before)) ? undefined : before.text?.paragraphs
			const renamed = names.get(fragment.document) ?? new Map<string, string>()
			const done = new Set([shape.src.node])

			names.set(fragment.document, renamed)

			for (const at of shape.text?.paragraphs.keys() ?? []) {
				const src = this.paragraphSource(fragment, shape, at)
				const each = src === undefined ? undefined : paragraphId(fragment, src.node)

				if (src === undefined || each === undefined) continue

				done.add(src.node)

				const key = odpParagraphKey(shape.id, at)
				const name = chosen(each, targeted.has(key), () => {
					const element = was?.[at]?.src

					return page === undefined || element === undefined ? undefined : paragraphId(page.fragment, element.node)
				})

				renamed.set(each, name ?? each)

				if (name === undefined) continue

				out.paragraphs.set(key, name)

				const named = fragment.attributes(src.node)

				give(
					src,
					(["xml:id", "text:id"] as const).filter(id => named.has(id)).map(id => [id, name])
				)
			}

			// (Its other paragraphs are not written: their ids are free, for the ones written anew in their place too.)
			for (const { src } of this.reading(fragment).byNode.get(shape.src.node)?.text?.paragraphs ?? [])
				if (src?.format === "odp") done.add(src.node)

			const rest = new Map([...idAttributes(fragment, shape.src.node)].filter(([element]) => !done.has(element)))
			const seen = new Set<string>()

			others.set(shape, rest)

			for (const ids of rest.values())
				for (const [name, value] of ids) {
					if (name === CONTINUED_LIST || seen.has(value)) continue

					seen.add(value)
					renamed.set(value, chosen(value, false, () => undefined) ?? value)
				}
		}

		// A list continues the one of its own markup, else (that in a shape copied with it) the last before it on the page,
		// unless a shape of the page itself has that id.
		const last = new Map<string, string>()

		for (const { shape, fragment } of held) {
			const renamed = names.get(fragment.document)

			for (const [element, ids] of others.get(shape) ?? []) {
				const now = ids.map(([name, value]) => {
					const id = renamed?.get(value) ?? (pageIds.has(value) ? value : last.get(value)) ?? value

					if (name !== CONTINUED_LIST) last.set(value, id)

					return [name, id] as const
				})

				if (now.some(([, id], k) => id !== ids[k]?.[1])) give(fragment.src(element), now)
			}
		}

		return out
	}

	// The id each shape the page's timing targets or its connectors are glued to is named by: the one it was given
	// (`given`), its element's own, else (one written from markup an undo held, from before it had an id, or made in the
	// session and saved since) the one its element on the page has, which source spans name it by, else one unique in the
	// document, which `give` sets.
	private targetIds(
		fragment: Fragment,
		node: SlideNode,
		counterparts: ReadonlyMap<number, ShapeNode>,
		timed: boolean,
		given: ReadonlyMap<number, string>,
		give: Give
	): Map<number, string> {
		const out = new Map(given)
		const named = odpNamedShapes(node)

		if (named.size === 0) return out

		const taken = new Set<string>()

		forEachShape(node.shapes, shape => {
			const own = out.get(shape.id) ?? this.elementId(shape, fragment)

			if (own === undefined) return

			taken.add(own)

			if (named.has(shape.id)) out.set(shape.id, own)
		})

		// A shape a connector is glued to is named whether or not the page's timing is written.
		const glued = odpGlueTargets(node.shapes)
		const timedShapes = odpShapeTargets(node.timing)

		for (const id of named) {
			const shape = out.has(id) ? undefined : shapeById(node.shapes, id)

			if (shape === undefined) continue

			const src = shape.src
			const onPage = src !== undefined && fragment.holds(src)

			// (One written from markup it has gets no id nothing written names it by.)
			if (src !== undefined && !glued.has(id) && !timedShapes.has(id)) continue

			const before = onPage ? undefined : counterparts.get(id)
			const was = before === undefined ? undefined : this.elementId(before, fragment)
			const name = was === undefined || taken.has(was) ? this.givenName(fragment, id) : was

			taken.add(name)
			out.set(id, name)

			if (!onPage || timed || glued.has(id))
				give(src, [
					["xml:id", name],
					["draw:id", name]
				])
		}

		return out
	}

	// The id of the element a shape is written from: the page's, or that of markup of its own.
	private elementId(shape: ShapeNode, fragment: Fragment): string | undefined {
		const src = shape.src?.format === "odp" ? shape.src : undefined
		const held = src === undefined ? undefined : fragment.holds(src) ? fragment : this.source.fragmentOf(src)
		const attributes = src === undefined ? undefined : held?.attributes(src.node)

		return attributes?.get("xml:id") ?? attributes?.get("draw:id")
	}

	// Every text:p the page's timing targets on its own that has no id gets one unique in the document: a source
	// paragraph on its element (`give`), a paragraph the save writes new (of a shape inserted or a body edited since) by
	// the text family as it writes it. A paragraph the shape does not have refuses. With the timing as the page has it
	// (`timed` false), each keeps the name its element on the page has, one written anew too.
	private paragraphIds(
		fragment: Fragment,
		node: SlideNode,
		counterparts: ReadonlyMap<number, ShapeNode>,
		timed: boolean,
		given: ReadonlyMap<string, string>,
		give: Give
	): Map<string, string> | Refused {
		const out = new Map(given)

		// Of a shape written from `home`, its paragraphs as the page has them and the ids its own come with.
		const onPageOf = (shape: ShapeNode, home: Fragment) => {
			const { src } = shape
			const own = src !== undefined && fragment.holds(src) ? this.reading(fragment).byNode.get(src.node) : undefined
			const before = own ?? counterparts.get(shape.id)
			const taken = new Set<string>()

			for (const at of shape.text?.paragraphs.keys() ?? []) {
				const from = this.paragraphSource(home, shape, at)
				const name = given.get(odpParagraphKey(shape.id, at)) ?? (from === undefined ? undefined : paragraphId(home, from.node))

				if (name !== undefined) taken.add(name)
			}

			return {
				before: before === undefined || (timed && !sameParagraphs(shape, before)) ? undefined : before.text?.paragraphs,
				taken
			}
		}
		const pages = new Map<ShapeNode, { readonly before: readonly Paragraph[] | undefined; readonly taken: ReadonlySet<string> }>()
		// The id the page names a paragraph by, unless another paragraph of the shape comes with it or another shape has it.
		const named = (shape: ShapeNode, paragraph: number, home: Fragment): string | undefined => {
			let page = pages.get(shape)

			if (page === undefined) pages.set(shape, (page = onPageOf(shape, home)))

			const element = page.before?.[paragraph]?.src
			const name = element === undefined ? undefined : paragraphId(fragment, element.node)

			return name === undefined || page.taken.has(name) || this.ownTaken.has(name) ? undefined : name
		}

		for (const { shape: id, paragraph, played } of odpParagraphTargets(node.timing, true)) {
			const shape = shapeById(node.shapes, id)

			if (shape === undefined || (shape.src !== undefined && shape.src.format !== "odp")) continue

			const onPage = shape.src === undefined || fragment.holds(shape.src)

			if (shape.text?.paragraphs[paragraph] === undefined) {
				if (played === true || (onPage && !timed)) continue

				return refused("malformed", `a paragraph target past the text of shape ${String(id)}`)
			}

			const key = odpParagraphKey(id, paragraph)

			if (given.has(key)) continue

			// The markup the shape is written from: the page's, else what an undo or a paste holds.
			const home = shape.src === undefined || onPage ? fragment : this.source.fragmentOf(shape.src)

			if (home === undefined) continue

			const src = this.paragraphSource(home, shape, paragraph)
			const own = src === undefined ? undefined : paragraphId(home, src.node)
			const name = own ?? named(shape, paragraph, home) ?? (timed || !onPage ? this.givenName(fragment, id, paragraph) : undefined)

			if (name === undefined) continue

			out.set(key, name)
			if (own === undefined) give(src, [["xml:id", name]])
		}

		return out
	}

	// The id a save gives shape `id` on a page, or its paragraph `paragraph` (the same for the page however often it asks),
	// unique in the content.
	private givenName(fragment: Fragment, id: number, paragraph?: number): string {
		const base = `id${String(id)}${paragraph === undefined ? "" : `p${String(paragraph)}`}`
		const key = `${fragment.part}:${String(fragment.offset)}:${String(fragment.epoch)}:${base}`
		const name = this.givenIds.get(key) ?? this.newId(base)

		this.givenIds.set(key, name)

		return name
	}

	// The id of an effect an undo put back whose held markup has `id`: that one while no element of the content but the
	// page's timing as it was (which the effect's is written over) has it, nor one this save named (the ids of held markup
	// it reads count as held in `ids`: the effect's own among them).
	private heldName(place: string, root: Uint8Array | undefined, id: string): string {
		const key = `${place}:held:${id}`
		const known = this.givenIds.get(key)

		if (known !== undefined) return known

		const ids = (this.ids ??= contentIds(this.parts.content.bytes))

		this.fileIds ??= contentIds(this.parts.content.bytes)

		const isFree = !this.handed.has(id) && (!this.fileIds.has(id) || (root !== undefined && contentIds(root).has(id)))
		const name = isFree ? id : this.newId(id)

		ids.add(name)
		this.handed.add(name)
		this.givenIds.set(key, name)

		return name
	}

	// An id no element of the content holds: `base` when it is free, else `base` with a number.
	newId(base?: string): string {
		if (base === undefined) return this.freshId()

		const ids = (this.ids ??= contentIds(this.parts.content.bytes))
		let name = base

		for (let n = 2; ids.has(name); n++) name = `${base}_${String(n)}`

		ids.add(name)
		this.handed.add(name)

		return name
	}

	private freshId(): string {
		const ids = (this.ids ??= contentIds(this.parts.content.bytes))

		for (let n = ids.size + 1; ; n++) {
			const id = `id${String(n)}`

			if (!ids.has(id)) {
				ids.add(id)
				this.handed.add(id)

				return id
			}
		}
	}

	// The page's timing root replaced by the timing family's element (removed when the slide lost its timing), or
	// inserted after the shapes and before presentation:notes when the source has none. With `transition`, the root
	// carries the page's transition par as it now is: true when it was placed so, false when the root stayed its
	// source span (the par is placed in the source then).
	private timing(
		editor: XmlEditor,
		fragment: Fragment,
		page: number,
		node: SlideNode,
		context: OdpEmitContext,
		transition = false,
		par: string | undefined = undefined
	): boolean | Refused {
		const before = odpTimingRoot(fragment, page)
		const place = `${fragment.part}:${String(fragment.offset)}:${String(fragment.epoch)}`
		const heldId = (id: string): string => this.heldName(place, before < 0 ? undefined : fragment.document.raw(before), id)
		const own = timingPieces(node, { ...context, heldId })

		if (isRefused(own)) return own

		const sourcePar = transition ? -1 : transitionParOf(fragment, odpTimingRoot(fragment, page))
		const holdsPar = own.some(piece => typeof piece === "object" && !(piece instanceof Uint8Array) && piece.hole === sourcePar)
		// The page's own par (its transition unchanged) stays first in a root written anew from the model (an undo's).
		const withPar = transition
			? withTransitionPar(own, fragment, page, par)
			: sourcePar >= 0 && own.length > 0 && !holdsPar
				? (withTransitionPar(own, fragment, page, this.markupOf(fragment, sourcePar)) ?? own)
				: own

		if (withPar === undefined) return false

		const kept = transition || withPar.length > 0 ? -1 : transitionParOf(fragment, odpTimingRoot(fragment, page))
		// A page that lost its animations keeps its transition par in a root of its own.
		const pieces: readonly EmitPiece[] =
			kept < 0 ? withPar : ['<anim:par presentation:node-type="timing-root">', { hole: kept }, "</anim:par>"]

		const document = fragment.document
		// Sources that bind anim: only on each page's own timing root (Google's export) need it declared on the new one.
		const bytes = this.shapeBytes(pieces, fragment, page)
		const root = odpTimingRoot(fragment, page)

		if (root >= 0) {
			if (bytes.length === 0) editor.remove(root)
			else editor.replace(root, bytes)

			return true
		}

		if (bytes.length === 0) return true

		for (let child = document.firstChildElement(page); child >= 0; child = document.nextSiblingElement(child)) {
			if (fragment.name(child) === "presentation:notes") {
				editor.insertBefore(child, bytes)

				return true
			}
		}

		editor.append(page, bytes)

		return true
	}

	// An element of a page's source as it is written there.
	private markupOf(fragment: Fragment, node: number): string {
		const document = fragment.document

		return decodeUtf8(document.bytes, document.start(node), document.end(node))
	}

	// A copied page's xml:id and draw:id values made unique in the document, and each chart object its frames name from
	// the package copied to one of the page's own (emit/chart.ts copyObject): two pages never share a chart the session
	// may edit (other objects, a chart that cannot be drawn too, are kept as the file has them, shared: nothing edits
	// them). `held`: for a page that keeps the names only it has, which of its names another page has (all of them when not
	// given), and the page as the file has it.
	private renamed(
		bytes: Uint8Array,
		inject: Uint8Array | undefined,
		ref: SlideRef,
		held?: { readonly shared: (name: string) => boolean; readonly own: MarkupNames | undefined }
	): Uint8Array | Refused {
		const content = this.parts.content

		this.ids ??= contentIds(content.bytes)

		const document = parseXml(
			concatBytes([content.rootOpen, inject === undefined ? bytes : withInjection(bytes, inject), content.rootClose])
		)
		const namespaces = new Namespaces(document, { lenient: true })
		const canonical = (node: number, name: string): string => {
			const colon = name.indexOf(":")

			return colon < 0 || name.startsWith("xml:")
				? name
				: canonicalName(namespaces.uri(node, name.slice(0, colon)), name.slice(colon + 1))
		}
		const page = document.firstChildElement(document.documentElement())
		const elementName = (node: number): string => canonicalName(namespaces.elementUri(node), document.localName(node))
		let editor =
			held === undefined
				? renameIds(document, page, this.ids, canonical, elementName)
				: withRenamedIds(
						document,
						page,
						heldIdRenames(idsIn(document, page, canonical, elementName), held.own, held.shared, id => this.newId(id)),
						canonical,
						elementName
					)
		const objects: number[] = []
		const stack = [page]

		for (let node = stack.pop(); node !== undefined; node = stack.pop()) {
			if (elementName(node) === DRAW_OBJECT) objects.push(node)

			for (let child = document.firstChildElement(node); child >= 0; child = document.nextSiblingElement(child)) stack.push(child)
		}

		const rewritten = new Set(this.styles.replaced().map(entry => entry.path))
		const entries = new Set(objects.length === 0 ? [] : this.parts.odf.archive.entries.map(entry => entry.name))

		for (const object of objects) {
			const attribute = document.attributes(object).find(each => canonical(object, each.name) === XLINK_HREF)
			const path = attribute === undefined ? undefined : objectPath(attribute.value)

			// An object this save wrote a chart version into (the chart family's: its frame's own) stays the frame's.
			if (
				attribute === undefined ||
				path === undefined ||
				!isChartObject(this.parts, path) ||
				this.parts.isUndrawn(path) ||
				rewritten.has(`${path}/content.xml`)
			)
				continue
			// One only this page names is its own (one a save let go of comes back whole).
			if (held?.shared(path) === false || (!entries.has(`${path}/content.xml`) && this.parts.heldEntries(path).length === 0)) continue

			const copy = copyObject(this.context, this.parts, path, `${String(ref)} ${path}`)

			if (isRefused(copy)) return copy

			editor ??= new XmlEditor(document)
			editor.setAttribute(object, attribute.name, `./${copy}`)
		}

		if (editor === undefined) return bytes

		const out = editor.serialize()
		const start = document.start(page)
		const end = out.length - (document.bytes.length - document.end(page))
		const edited = out.subarray(start, end)

		return inject === undefined ? edited.slice() : withoutInjection(edited, inject)
	}

	// Whether anything of a page is written from markup an undo or a paste held.
	holdsMarkup(node: SlideNode): boolean {
		const notes = node.notes === undefined ? undefined : this.deck.nodes.get(node.notes)
		let held = timeNodes(node.timing?.root).some(({ ctn }) => ctn.raw !== undefined)

		forEachShape([...node.shapes, ...(notes?.shapes ?? [])], shape => {
			if (shape.src !== undefined && isRawPart(shape.src.part)) held = true
		})

		return held
	}

	// The pages written from held markup, or with shapes that are (`held`, each with its page in the file), that share an id
	// or a chart object with another page (a copy whose page was written since it was made) given ones of their own, in place:
	// a page keeps those it has in the file.
	separateHeld(pages: WrittenPage[], held: ReadonlyMap<SlideRef, PageSpan | undefined>): Refused | undefined {
		const content = this.parts.content.bytes
		const bytesOf = (page: WrittenPage): Uint8Array =>
			page.kind === "written" ? page.bytes : content.subarray(page.span.start, page.span.end)
		const mine = new Map<SlideRef, { readonly names: ReadonlySet<string>; readonly own: MarkupNames | undefined }>()
		// Of the names the held pages have, those of their pages in the file, by page.
		const owners = new Map<string, SlideRef>()

		for (const page of pages) {
			if (!held.has(page.ref)) continue

			const bytes = bytesOf(page)
			const names = new Set([...contentIds(bytes), ...chartObjects(this.parts, bytes)])

			if (names.size === 0) continue

			const span = held.get(page.ref)
			const own = span === undefined ? undefined : markupNames(content.subarray(span.start, span.end))

			mine.set(page.ref, { names, own })

			if (own !== undefined)
				for (const name of names) if ((own.ids.has(name) || own.objects.has(name)) && !owners.has(name)) owners.set(name, page.ref)
		}

		if (mine.size === 0) return undefined

		const others = new Set<string>()

		for (const page of pages) {
			if (mine.has(page.ref)) continue
			for (const id of contentIds(bytesOf(page))) others.add(id)
			for (const object of chartObjects(this.parts, bytesOf(page))) others.add(object)
		}

		const ids = (this.ids ??= contentIds(content))

		for (const names of [others, ...[...mine.values()].map(each => each.names)]) for (const name of names) ids.add(name)

		for (const [index, page] of pages.entries()) {
			const { names, own } = mine.get(page.ref) ?? {}

			if (names === undefined || page.kind !== "written") continue

			const shared = (name: string): boolean =>
				own?.ids.has(name) !== true &&
				own?.objects.has(name) !== true &&
				(others.has(name) || (owners.get(name) ?? page.ref) !== page.ref)

			if ([...names].some(shared)) {
				const renamed = this.renamed(page.bytes, undefined, page.ref, { shared, own })

				if (isRefused(renamed)) return renamed

				pages[index] = { ...page, bytes: renamed }
				for (const id of contentIds(renamed)) others.add(id)
			}

			for (const name of names) others.add(name)
		}

		return undefined
	}

	// A page an op made: its shapes put there from held markup (a paste, a delete undone) are written from it, edited as
	// they differ from what it reads as.
	made(node: SlideNode, name: string, replaced: PageSpan | undefined): string | Refused {
		this.readings = new WeakMap()
		this.fields = this.parts.declFields(node.odpHeaderFooter)

		const compared = this.heldPristine(node.shapes)
		const familyRefusal = familyContent(node.shapes, compared)

		if (familyRefusal !== undefined) return familyRefusal

		const aspects = shapeAspects(node.shapes, compared, this.source)
		const givenIds = new Map<XmlDocument, Map<number, GivenIdList>>()
		const own = this.ownIds(node, undefined, replaced, this.giver(givenIds))

		return newPage(
			this.deck,
			node,
			name,
			{
				...this.context,
				targetIds: own.shapes,
				paragraphIds: own.paragraphs,
				givenIds,
				heldId: id => this.heldName(`new:${String(node.ref)}`, undefined, id)
			},
			base => this.newId(base),
			shape => aspects.get(shape)
		)
	}

	// The shapes held markup (other than the page's own fragment) reads as, for each held fragment `target` names.
	private heldPristine(target: readonly ShapeNode[], page?: Fragment): ShapeNode[] {
		const out: ShapeNode[] = []
		const seen = new Set<string>()

		forEachShape(target, shape => {
			const src = shape.src

			if (src?.format !== "odp" || src.part === page?.part || !isRawPart(src.part) || seen.has(src.part)) return

			seen.add(src.part)

			const held = this.source.fragmentOf(src)

			if (held !== undefined) out.push(...this.reading(held).shapes)
		})

		return out
	}

	// What a fragment's shapes read as: the page being written as `shapes` of its source, held markup read once.
	private reading(fragment: Fragment, shapes?: readonly ShapeNode[]): Reading {
		let reading = shapes === undefined ? this.readings.get(fragment) : undefined

		if (reading === undefined) {
			const byNode = new Map<number, ShapeNode>()

			if (shapes === undefined) {
				const { slide, notes } = this.source.readHeld(fragment, this.lands, this.fields)

				shapes = [...slide.shapes, ...(notes?.shapes ?? [])]
			}

			reading = { shapes, byNode }
			forEachShape(reading.shapes, shape => {
				if (shape.src?.format === "odp" && fragment.holds(shape.src)) byNode.set(shape.src.node, shape)
			})
			this.readings.set(fragment, reading)
		}

		return reading
	}

	// The element of `fragment` (its shape's) a paragraph is written from; undefined: it is written new.
	private paragraphSource(fragment: Fragment, shape: ShapeNode, index: number): SourceRef | undefined {
		let sources = this.paragraphSources.get(shape)

		if (sources === undefined) {
			const was =
				shape.src === undefined || !fragment.holds(shape.src) ? undefined : this.reading(fragment).byNode.get(shape.src.node)
			const written = was === undefined || !keepsText(shape, was)

			sources = (shape.text?.paragraphs ?? []).map((_, at) => {
				const src = odpParagraphSource(shape, at, was, written)

				return src !== undefined && fragment.holds(src) ? src : undefined
			})
			this.paragraphSources.set(shape, sources)
		}

		return sources[index]
	}

	// The shapes of one container (a page or its notes) spliced into `editor`.
	private container(
		editor: XmlEditor,
		fragment: Fragment,
		container: number,
		node: SlideNode,
		target: readonly ShapeNode[],
		pristine: readonly ShapeNode[],
		context: OdpEmitContext
	): Refused | undefined {
		// Shapes an undo put back from held markup compare with what that markup reads as.
		const compared = [...pristine, ...this.heldPristine(target, fragment)]
		const familyRefusal = familyContent(target, compared)

		if (familyRefusal !== undefined) return familyRefusal

		const aspects = shapeAspects(target, compared, this.source)
		const writer = new OdpShapeWriter(context, fragment, node, shape => aspects.get(shape))
		const document = fragment.document
		const sourceOuter = pristine
			.filter(
				shape =>
					shape.synthetic !== true &&
					shape.src?.format === "odp" &&
					shape.src.part === fragment.part &&
					shape.src.fragment === fragment.offset
			)
			.map(shape => writer.outerNode((shape.src as { node: number }).node))
		const targetShapes = target.filter(shape => shape.synthetic !== true)
		const targetOuter = targetShapes.map(shape => {
			const at = writer.sourceNode(shape)

			return at === undefined ? undefined : writer.outerNode(at)
		})
		const inPlace = targetOuter.length === sourceOuter.length && targetOuter.every((at, k) => at === sourceOuter[k])

		if (inPlace) {
			for (let k = 0; k < targetShapes.length; k++) {
				const shape = targetShapes[k] as ShapeNode
				const outer = targetOuter[k] as number

				if (!hasAspects(aspects.get(shape)) && (shape.kind !== "grpSp" || !writer.membersChanged(shape))) continue

				const pieces = writer.element(shape, IDENTITY)

				if (isRefused(pieces)) return pieces
				if (
					pieces.length === 1 &&
					typeof pieces[0] === "object" &&
					"hole" in (pieces[0] as object) &&
					(pieces[0] as { hole: number }).hole === outer
				)
					continue

				editor.replace(outer, this.shapeBytes(pieces, fragment, outer))
			}

			return undefined
		}

		// The shapes reordered, added or taken out: the source's shapes go, each with the whitespace before it, and the
		// deck's are written where the first was, the k-th after the whitespace the k-th source shape had (past them,
		// the last one's): a pretty-printed page keeps its layout, and writing the same shapes again gives the same bytes.
		const ordered = [...sourceOuter].sort((a, b) => a - b)
		const leads = leadingSpaces(document, ordered)
		const markup: Uint8Array[] = []

		for (let k = 0; k < targetShapes.length; k++) {
			const pieces = writer.element(targetShapes[k] as ShapeNode, IDENTITY)

			if (isRefused(pieces)) return pieces

			const lead = leads[Math.min(k, leads.length - 1)]

			if (lead !== undefined) markup.push(document.raw(lead))

			markup.push(this.shapeBytes(pieces, fragment, container))
		}

		const all = concatBytes(markup)
		const first = ordered[0]

		if (first !== undefined) {
			const lead = leads[0]

			if (lead === undefined) editor.insertBefore(first, all)
			else editor.replace(lead, all)

			for (const other of leads.slice(1)) if (other !== undefined) editor.remove(other)
		} else {
			let anchor = -1

			for (let child = document.firstChildElement(container); child >= 0 && anchor < 0; child = document.nextSiblingElement(child)) {
				const name = fragment.name(child)

				if (TRAILING.has(name) || name.startsWith("anim:")) anchor = child
			}

			if (anchor >= 0) editor.insertBefore(anchor, all)
			else if (all.length > 0) editor.append(container, all)
		}

		for (const outer of ordered) editor.remove(outer)

		return undefined
	}
}

// Per element, the whitespace-only text right before it (its indentation in a pretty-printed page), or undefined; each
// parent's children are walked once.
function leadingSpaces(document: XmlDocument, nodes: readonly number[]): (number | undefined)[] {
	const before = new Map<number, number>()
	const walked = new Set<number>()

	for (const node of nodes) {
		const parent = document.parent(node)

		if (parent < 0 || walked.has(parent)) continue

		walked.add(parent)

		let previous = -1

		for (let child = document.firstChild(parent); child >= 0; child = document.nextSibling(child)) {
			if (previous >= 0 && document.kind(previous) === NodeKind.Text) before.set(child, previous)

			previous = child
		}
	}

	return nodes.map(node => {
		const text = before.get(node)

		if (text === undefined) return undefined

		const raw = document.raw(text)

		if (raw.length === 0) return undefined

		for (const byte of raw) if (byte !== 0x20 && byte !== 0x0a && byte !== 0x0d && byte !== 0x09) return undefined

		return text
	})
}

function withInjection(bytes: Uint8Array, inject: Uint8Array): Uint8Array {
	const end = startTagEnd(bytes)

	return concatBytes([bytes.subarray(0, end), inject, bytes.subarray(end)])
}

function withoutInjection(bytes: Uint8Array, inject: Uint8Array): Uint8Array {
	const end = startTagEnd(bytes)
	const from = end - inject.length

	for (let k = 0; k < inject.length; k++) if (bytes[from + k] !== inject[k]) return bytes.slice()

	return concatBytes([bytes.subarray(0, from), bytes.subarray(end)])
}

// Where a start tag's ">" or "/>" is (the injection point a page fragment uses).
function startTagEnd(bytes: Uint8Array): number {
	let quote = 0

	for (let k = 1; k < bytes.length; k++) {
		const byte = bytes[k]

		if (quote !== 0) {
			if (byte === quote) quote = 0
		} else if (byte === 0x22 || byte === 0x27) quote = byte as number
		else if (byte === 0x3e) return bytes[k - 1] === 0x2f ? k - 1 : k
	}

	return bytes.length
}

// What an edited slide whose page the splice copies (nothing found to write) still holds that its source page does not
// say, or undefined: the slide against the source's reading, as gate 2 compares a written page.
export function copiedPageDiffers(
	deck: Deck,
	node: SlideNode,
	pristine: { readonly slide: SlideNode; readonly notes: SlideNode | undefined },
	name: string
): string | undefined {
	const at = deck.slides.indexOf(node.ref)
	const index = deck.slides.indexOf.bind(deck.slides)
	const jumps = { at, count: deck.slides.length, expected: index, read: index }
	const differs = slideDiffers(node, pristine.slide, name, jumps, scaledTolerance(deck))

	if (differs !== undefined) return differs

	return notesDiffer(node.notes === undefined ? undefined : deck.nodes.get(node.notes), pristine.notes, jumps)
}

// The save's splice: content.xml as the deck now is, or undefined parts when nothing differs from the source.
export async function odpSplice(input: OdpSaveInput): Promise<OdpSplice | Refused> {
	const { deck, changes } = input
	const parts = input.source.parts

	if (deck.format !== "odp") return refused("unsupported", `a ${deck.format} deck in the ODP writer`)
	if (deck.gate.length > 0) return refused("viewOnly", deck.gate.join(","))

	for (const what of changes.presentation) if (!WRITTEN_PRESENTATION.has(what)) return refused("notImplemented", `odp emit ${what}`)

	const source = odpWriteSource(parts)
	const base = await source.pages()
	const content = parts.content
	const baseIndex = new Map(base.map((ref, index) => [ref, index]))
	const names = savedPageNames(deck, parts)
	const lands = landings(
		deck,
		names,
		base.map(ref => parts.pageName(ref))
	)
	// Pages that link by its name in the file (the first page of that name) to one the save writes under another, or not
	// (a slide added and undone, that a link to the next slide was written to).
	const named = new Map([...base].reverse().map(ref => [parts.pageName(ref) ?? "", ref]))
	const renamed = [...named].filter(([name, ref]) => name !== "" && lands.get(name) !== ref)
	const relinked = new Set(
		await source.linkingTo(
			renamed.map(([, ref]) => ref),
			deck
		)
	)
	const splicer = new Splicer(deck, parts, source, names, lands)
	const pages: WrittenPage[] = []
	const baselines = new Map<SlideRef, SavedPage>()
	// The pages written with markup an undo or a paste held, each with its page in the file.
	const heldPages = new Map<SlideRef, PageSpan | undefined>()
	const spanOf = (ref: SlideRef): PageSpan | undefined => {
		const at = baseIndex.get(ref)

		return at === undefined ? undefined : content.pages[at]
	}
	let structural = deck.slides.length !== base.length
	// A page copied where it was keeps its bytes; one that moved has its notes thumbnail name its new place.
	const copied = (ref: SlideRef, span: PageSpan, index: number): WrittenPage =>
		content.pages[index] === span ? { kind: "copied", ref, span } : copiedPage(content.bytes, ref, span, index + 1)

	try {
		for (const [index, ref] of deck.slides.entries()) {
			// A page not read yet is read when its bytes would read back by another name (a second of one name, one moved
			// without a name): it is written with its name.
			const node =
				deck.nodes.get(ref) ??
				(baseIndex.has(ref) && names.get(ref) !== parts.pageNameAt(ref, index) ? await parts.slide(ref) : undefined)

			if (base[index] !== ref) structural = true

			if (node === undefined) {
				const span = spanOf(ref)

				if (span === undefined) return refused("notFound", `slide ${String(ref)} is neither parsed nor in the source`)

				pages.push(copied(ref, span, index))

				continue
			}

			if (node.src === undefined) {
				const name = names.get(ref) ?? ""
				const page = splicer.made(node, name, spanOf(ref))

				if (isRefused(page)) return page

				const markup = declared(page, splicer.scope)

				splicer.written.push(markup)
				pages.push({ kind: "written", ref, bytes: encodeUtf8(markup), name })

				continue
			}

			if (node.src.format !== "odp") return refused("unsupported", "a slide read from another format")

			const notes = node.notes === undefined ? undefined : deck.nodes.get(node.notes)
			const baseline = source.baselines.get(ref)

			// Read before the page is: an edit made while it is written moves the node past what the file will hold.
			baselines.set(ref, {
				node,
				src: node.src,
				background: node.background,
				revision: node.revision,
				notes,
				notesRevision: notes?.revision ?? 0,
				shapes: outlineOf(node.shapes),
				notesShapes: outlineOf(notes?.shapes ?? []),
				timing: timeOutlineOf(timeNodes(node.timing?.root))
			})

			const held = isRawPart(node.src.part) ? source.fragmentOf(node.src) : undefined

			if (held !== undefined) {
				// A page an undo held (deleted, saved, then restored): written from the held markup.
				const name = names.get(ref) ?? ""
				const bytes = await splicer.page(node, held, source.readHeldPage(held, lands), false, undefined, spanOf(ref))

				if (isRefused(bytes)) return bytes

				heldPages.set(ref, spanOf(ref))
				// The declarations it carried to be read on its own that the content's root makes come off again.
				pages.push({
					kind: "written",
					ref,
					bytes: withPageNumber(
						inScope(
							bytes ?? held.document.raw(held.document.firstChildElement(held.document.documentElement())),
							splicer.scope
						),
						index + 1
					),
					name
				})

				continue
			}

			if (node.src.epoch !== parts.epoch) return refused("stale", "a slide read from an older source")

			const span = source.spanAt(node.src.fragment)
			const spanIndex = span === undefined ? -1 : content.pages.indexOf(span)
			const baseRef = base[spanIndex]

			if (span === undefined || baseRef === undefined) return refused("notFound", "the page a slide was read from")

			const duplicate = baseRef !== ref
			// Edited since the file was saved (or, for a first reading or nodes an undo put back, ever).
			const edited =
				baseline !== undefined && baseline.node === node && baseline.notes === notes
					? node.revision !== baseline.revision || (notes?.revision ?? 0) !== baseline.notesRevision
					: node.revision > 0 || (notes?.revision ?? 0) > 0
			const touched = duplicate || edited || names.get(ref) !== parts.pageNameAt(ref, index) || relinked.has(ref)

			if (!touched) {
				pages.push(copied(ref, span, index))

				continue
			}

			const pristine = await source.pristine(baseRef, lands)

			if (pristine === undefined) return refused("notFound", "the page's source")

			const bytes = await splicer.page(node, splicer.fragment(span), pristine, duplicate, span, spanOf(ref))

			if (isRefused(bytes)) return bytes

			if (bytes === undefined) {
				// Nothing written for an edited page: decisive only when the page's source reads as the slide does.
				const differs = copiedPageDiffers(deck, node, pristine, names.get(ref) ?? "")

				if (differs !== undefined)
					return refused("failed", `page ${String(index + 1)} (${node.part}) differs from its source unwritten: ${differs}`)

				pages.push(copied(ref, span, index))
			} else {
				if (!duplicate && splicer.holdsMarkup(node)) heldPages.set(ref, span)

				pages.push({ kind: "written", ref, bytes: withPageNumber(bytes, index + 1), name: names.get(ref) ?? "", source: span })
			}
		}

		const shared = splicer.separateHeld(pages, heldPages)

		if (shared !== undefined) return shared
	} catch (error) {
		if (error instanceof PresentationError) return refused(error.reason, error.message)

		throw error
	}

	// ODF names a custom-show range's show by name, the model by id: a renamed show rewrites the range's attribute.
	const showNamed = changes.presentation.has("customShows") && deck.show.range.kind === "customShow"
	const show = changes.presentation.has("show") || showNamed ? settingsAttributes(deck, deck.show, names) : undefined

	if (show !== undefined && isRefused(show)) return show

	const settingsChanged = structural || changes.presentation.has("customShows") || show !== undefined
	const rewritten = pages.some(page => page.kind === "written")
	// styles.xml: a slide size change (page layouts, moved master shapes), the drawing resources the written pages
	// name, and the gallery master pages (emit/design.ts).
	// A size change that moved or scaled the content is in styles.xml also where another one put the size itself back.
	const { dx, dy } = pageMappingSinceBase(deck)
	const scaled = textScaleOf(deck) !== 1 || Math.round(dx) !== 0 || Math.round(dy) !== 0
	// Nothing of content.xml changed: unchanged, unless styles.xml did (written with content.xml as it is).
	const same = !rewritten && !structural && !settingsChanged && splicer.styles.empty && splicer.styles.replaced().length === 0
	const whole = same ? parts.content.bytes : assemble(parts, pages, splicer, structural, settingsChanged, show)

	if (isRefused(whole)) return whole

	const assembled = same
		? whole
		: utf8Declared(
				withRetired(
					withoutOrphans(parts.content.bytes, whole, source.retired, source.retiredAfter),
					source.retired,
					source.retiredAfter
				)
			)
	const sized = odpDesignStyles(deck, parts.stylesFragment, scaled || changes.presentation.has("size"), assembled)

	if (isRefused(sized)) return sized
	if (same && sized === undefined) return { revision: input.revision, content: undefined, pages, names, baselines, replace: [], add: [] }

	const stylesReplaced = sized === undefined ? [] : [{ name: "styles.xml", bytes: utf8Declared(sized) }]

	// Entries the written pages added (an inserted picture), each with its manifest entry.
	const added = splicer.styles.added()
	const manifest = parts.odf.manifest

	if (added.length > 0 && manifest === undefined) return refused("unsupported", "a package without a manifest")

	// The manifest as the package has it (its version, its namespaces, every entry byte for byte), the new entries
	// added before its end tag.
	const manifestEntry = parts.odf.archive.entries.find(entry => entry.name === "META-INF/manifest.xml")
	const manifestBytes =
		added.length === 0 || manifestEntry === undefined
			? undefined
			: withManifestEntries(
					await parts.odf.archive.read(manifestEntry),
					added.map(entry => ({ path: entry.path, mediaType: entry.mediaType }))
				)

	if (added.length > 0 && manifestBytes === undefined) return refused("unsupported", "a manifest that cannot take new entries")

	return {
		revision: input.revision,
		content: assembled,
		pages,
		names,
		baselines,
		replace: [
			{ name: "content.xml", bytes: assembled },
			...stylesReplaced,
			...(manifestBytes === undefined ? [] : [{ name: "META-INF/manifest.xml", bytes: manifestBytes }]),
			...splicer.styles.replaced().map(entry => ({ name: entry.path, bytes: entry.content }))
		],
		// Pictures (PNG, JPEG, GIF) and media are compressed already: stored, as LibreOffice stores them; a medium streams
		// once, checked against its CRC-32.
		add: added.map(entry => ({
			name: entry.path,
			bytes: entry.content,
			compress: entry.compress ?? !/^(?:image\/(?:png|jpeg|gif)|video\/|audio\/)/u.test(entry.mediaType),
			...(entry.crc32 === undefined ? {} : { crc32: entry.crc32 })
		}))
	}
}

// Names a stream refers to styles by (§19.4xx *-style-name, list styles, data styles, master pages): every value of
// an attribute whose local name ends in "style-name" or "master-page-name", either quote, the value decoded (a style
// name spelled with a character reference names the style it decodes to); a byte scan linear in the stream
// (styles.ts attributeValues).
export function styleReferences(bytes: Uint8Array): Set<string> {
	const out = new Set<string>()

	attributeValues(bytes, REFERENCE_SUFFIXES, true, (start, end) => {
		out.add(bytes.subarray(start, end).includes(AMP) ? decodeAttribute(bytes, start, end) : decodeUtf8(bytes, start, end))
	})

	return out
}

const REFERENCE_SUFFIXES = [STYLE_NAME_SUFFIX, MASTER_PAGE_NAME_SUFFIX]
const AMP = 0x26

// A value with references as an attribute decodes it; one that does not decode stays as written.
function decodeAttribute(bytes: Uint8Array, start: number, end: number): string {
	try {
		return decodeCharacterData(bytes, start, end, true)
	} catch {
		return decodeUtf8(bytes, start, end)
	}
}

// The automatic styles of content.xml an edit left without a reference (a deleted page's, a style a patched copy
// replaced) taken out, until none is: the source's own unreferenced ones stay as they were. Each one taken out is
// kept in `retired` (markup an undo puts back may name it), with the style it followed in `after` (null: the first).
function withoutOrphans(
	source: Uint8Array,
	output: Uint8Array,
	retired: Map<string, string>,
	after: Map<string, string | null>
): Uint8Array {
	const before = styleReferences(source)
	let current = output

	for (let pass = 0; pass < 8; pass++) {
		const prologue = readContentPrologue(current)

		if (!prologue.sliced) return current

		const document = prologue.document
		const ranges: { readonly start: number; readonly end: number }[] = []
		const now = styleReferences(current)

		for (let section = document.firstChildElement(prologue.root); section >= 0; section = document.nextSiblingElement(section)) {
			if (prologue.namespaces.elementUri(section) !== OdfNs.office || document.localName(section) !== "automatic-styles") continue

			let previous: string | null = null

			for (let style = document.firstChildElement(section); style >= 0; style = document.nextSiblingElement(style)) {
				const name = document.attributes(style).find(attribute => attribute.name.endsWith(":name"))?.value

				if (name !== undefined && before.has(name) && !now.has(name)) {
					// The whitespace after a style goes with it (an undo puts both back where they were).
					const end = afterSpace(document, current, style)

					ranges.push({ start: document.start(style), end })

					if (!retired.has(name)) {
						retired.set(name, decodeUtf8(current, document.start(style), end))
						after.set(name, previous)
					}
				}

				if (name !== undefined) previous = name
			}
		}

		if (ranges.length === 0) return current

		const chunks: Uint8Array[] = []
		let at = 0

		for (const range of ranges) {
			chunks.push(current.subarray(at, range.start))
			at = range.end
		}

		chunks.push(current.subarray(at))
		current = concatBytes(chunks)
	}

	return current
}

// The retired automatic styles the written content names but no longer defines (markup an undo put back) added to
// office:automatic-styles again, with the retired ones they name in turn: each after the style it followed when it
// was retired (first, when it was the first), so content an undo returned to its source state is written as the
// source had it; last when that style is gone.
function withRetired(output: Uint8Array, retired: ReadonlyMap<string, string>, after: ReadonlyMap<string, string | null>): Uint8Array {
	if (retired.size === 0) return output

	const prologue = readContentPrologue(output)

	if (!prologue.sliced) return output

	const document = prologue.document
	let section = -1
	const defined = new Map<string, number>()

	for (let node = document.firstChildElement(prologue.root); node >= 0; node = document.nextSiblingElement(node)) {
		if (prologue.namespaces.elementUri(node) !== OdfNs.office || document.localName(node) !== "automatic-styles") continue

		section = node

		for (let style = document.firstChildElement(node); style >= 0; style = document.nextSiblingElement(style)) {
			const name = document.attributes(style).find(attribute => attribute.name.endsWith(":name"))?.value

			if (name !== undefined) defined.set(name, afterSpace(document, output, style))
		}
	}

	const added: string[] = []
	const adding = new Set<string>()
	let wanted = [...styleReferences(output)]

	while (wanted.length > 0) {
		const more: string[] = []

		for (const name of wanted) {
			const markup = retired.get(name)

			if (markup === undefined || defined.has(name) || adding.has(name)) continue

			adding.add(name)
			added.push(name)
			appendAll(more, styleReferences(encodeUtf8(markup)))
		}

		wanted = more
	}

	if (added.length === 0) return output

	if (section < 0 || document.isSelfClosing(section)) {
		const at = section < 0 ? prologue.bodyStart : document.start(section)
		const end = section < 0 ? prologue.bodyStart : document.end(section)

		return concatBytes([
			output.subarray(0, at),
			encodeUtf8(`<office:automatic-styles xmlns:office="${OdfNs.office}">`),
			encodeUtf8(added.map(name => retired.get(name) ?? "").join("")),
			encodeUtf8("</office:automatic-styles>"),
			output.subarray(end)
		])
	}

	// Each one's place: after the style it followed (one being added goes before it in the same run), the section's
	// start for the first, its end when that style is gone.
	const opening = document.firstChild(section)
	const first =
		opening >= 0 &&
		document.kind(opening) !== NodeKind.Element &&
		isWhitespace(output.subarray(document.start(opening), document.end(opening)))
			? document.end(opening)
			: document.contentStart(section)
	const last = document.contentEnd(section)
	const placeOf = (name: string): { readonly at: number; readonly depth: number } => {
		let depth = 0
		let anchor = after.get(name)

		for (const seen = new Set([name]); anchor !== undefined && anchor !== null && adding.has(anchor) && !seen.has(anchor); depth++) {
			seen.add(anchor)
			anchor = after.get(anchor)
		}

		const at = anchor === null ? first : anchor === undefined ? last : (defined.get(anchor) ?? last)

		return { at, depth }
	}
	const placed = added
		.map((name, order) => ({ name, order, ...placeOf(name) }))
		.sort((a, b) => a.at - b.at || a.depth - b.depth || a.order - b.order)
	const chunks: Uint8Array[] = []
	let at = 0

	for (const each of placed) {
		chunks.push(output.subarray(at, each.at), encodeUtf8(retired.get(each.name) ?? ""))
		at = each.at
	}

	chunks.push(output.subarray(at))

	return concatBytes(chunks)
}

// The end of an element and the whitespace-only text right after it.
function afterSpace(document: XmlDocument, bytes: Uint8Array, node: number): number {
	const next = document.nextSibling(node)

	return next >= 0 && document.kind(next) !== NodeKind.Element && isWhitespace(bytes.subarray(document.start(next), document.end(next)))
		? document.end(next)
		: document.end(node)
}

// content.xml from its parts: the prologue with the new automatic styles, the body's head, the pages, the tail with
// the settings as the deck now has them.
function assemble(
	parts: OdpParts,
	pages: readonly WrittenPage[],
	splicer: Splicer,
	structural: boolean,
	settingsChanged: boolean,
	show: readonly SettingsAttribute[] | undefined
): Uint8Array | Refused {
	const content = parts.content
	const bytes = content.bytes
	const layout = contentLayout(splicer.prologue)

	if (isRefused(layout)) return layout

	const sourcePages = content.pages
	const firstStart = sourcePages[0]?.start
	const lastEnd = sourcePages[sourcePages.length - 1]?.end
	const chunks: Uint8Array[] = []
	const styles = splicer.styles.markup(splicer.written)
	const presentationPrefix = splicer.prologue.namespaces.prefixFor(splicer.prologue.root, OdfNs.presentation)

	if (show !== undefined && (presentationPrefix === undefined || presentationPrefix === ""))
		return refused("unsupported", "content.xml binds no presentation prefix")

	// The settings as the deck has them after the pages (which end at `from`): rewritten, written new, or kept.
	const tail = (from: number): Refused | undefined => {
		const settings = settingsChanged && presentationPrefix !== undefined ? settingsRange(bytes, from, presentationPrefix) : undefined

		if (settings === undefined) {
			const fresh =
				settingsChanged && presentationPrefix !== undefined
					? newSettingsMarkup(splicer.deck, splicer.names, presentationPrefix, show)
					: ""

			if (fresh !== "") {
				const close = lastClose(bytes)

				if (close < from) return refused("malformed", "content.xml without its presentation's end")

				chunks.push(bytes.subarray(from, close), encodeUtf8(fresh), bytes.subarray(close))
			} else {
				chunks.push(bytes.subarray(from))
			}

			return undefined
		}

		const scope = new Map<string, string>()
		const rootDocument = parseXml(concatBytes([content.rootOpen, content.rootClose]))
		const rootNamespaces = new Namespaces(rootDocument)

		for (const [prefix, uri] of rootNamespaces.inScope(rootDocument.documentElement())) scope.set(prefix, uri)

		const parsed = parseInScope(bytes.subarray(settings.start, settings.end), scope)
		const settingsNamespaces = new Namespaces(parsed.document, { lenient: true })
		const canonical = (node: number, name: string): string => {
			const colon = name.indexOf(":")

			return colon < 0 ? name : canonicalName(settingsNamespaces.uri(node, name.slice(0, colon)), name.slice(colon + 1))
		}
		const rewritten = settingsMarkup(
			parsed.document,
			parsed.node,
			splicer.deck,
			splicer.names,
			canonical,
			node => canonicalName(settingsNamespaces.elementUri(node), parsed.document.localName(node)),
			show === undefined || presentationPrefix === undefined ? undefined : { attributes: show, prefix: presentationPrefix }
		)

		if (isRefused(rewritten)) return rewritten

		chunks.push(bytes.subarray(from, settings.start), rewritten, bytes.subarray(settings.end))

		return undefined
	}

	// The prologue, its automatic styles grown.
	chunks.push(bytes.subarray(0, layout.stylesAt))
	if (styles !== "") chunks.push(encodeUtf8(layout.stylesOpen + styles + layout.stylesClose))
	else if (layout.stylesOpen !== "" && layout.stylesEnd > layout.stylesAt) chunks.push(bytes.subarray(layout.stylesAt, layout.stylesEnd))

	const bodyFrom = layout.stylesOpen !== "" && styles !== "" ? layout.stylesEnd : layout.stylesAt

	if (firstStart === undefined || lastEnd === undefined) {
		// A deck whose source has no page: the new pages go before the settings, or before office:presentation ends.
		const settings = presentationPrefix === undefined ? undefined : settingsRange(bytes, bodyFrom, presentationPrefix)
		const insertAt = settings?.start ?? lastClose(bytes)

		if (insertAt < 0) return refused("malformed", "content.xml without its presentation's end")

		chunks.push(bytes.subarray(bodyFrom, insertAt))

		for (const page of pages) chunks.push(...(page.kind === "copied" ? copiedChunks(bytes, page) : [page.bytes]))

		const failed = tail(insertAt)

		return failed ?? concatBytes(chunks)
	}

	chunks.push(bytes.subarray(bodyFrom, firstStart))

	if (!structural) {
		// The same pages in the same order: each in its place, the bytes between pages kept.
		for (const [index, page] of pages.entries()) {
			const span = sourcePages[index] as PageSpan

			if (index > 0) chunks.push(bytes.subarray((sourcePages[index - 1] as PageSpan).end, span.start))

			chunks.push(page.kind === "copied" ? bytes.subarray(span.start, span.end) : page.bytes)
		}
	} else {
		for (let index = 1; index < sourcePages.length; index++) {
			const gap = bytes.subarray((sourcePages[index - 1] as PageSpan).end, (sourcePages[index] as PageSpan).start)

			if (!isWhitespace(gap)) return refused("unsupported", "markup between pages")
		}

		for (const page of pages) chunks.push(...(page.kind === "copied" ? copiedChunks(bytes, page) : [page.bytes]))
	}

	// The tail: the settings (custom shows, start page, the show's attributes) as the deck has them.
	const failed = tail(lastEnd)

	return failed ?? concatBytes(chunks)
}

// The start of office:presentation's end tag (the last "</" before office:body ends): where pages and settings go
// when there is no page to follow. Counted back from the end: the window may start inside a character, the matched
// tail (ASCII, from a "<") never does.
function lastClose(bytes: Uint8Array): number {
	const text = decodeUtf8(bytes, Math.max(0, bytes.length - 4096), bytes.length)
	const at = text.search(/<\/[\w.-]*:?presentation>\s*<\/[\w.-]*:?body>\s*<\/[\w.-]*:?document-content>\s*$/u)

	return at < 0 ? -1 : bytes.length - encodeUtf8(text.slice(at)).length
}
