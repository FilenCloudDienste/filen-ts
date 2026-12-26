import type { PartBytes } from "../../opc/index"
import type { XmlDocument, XmlEditor } from "../../xml/index"
import type { DeckOpFamily } from "../../presentation/edit/ops"
import type { Deck, Geometry, ShapeNode } from "../../presentation/model"
import type { EmitRequest, EmitResult } from "../../pptx/write/types"
import { emitOdpSlide } from "./emit/slide"
import { emitOdpShape, type Affine, type Aspects } from "./emit/shape"
import { emitOdpText } from "./emit/text"
import { emitOdpTable } from "./emit/table"
import { emitOdpPicture } from "./emit/picture"
import { emitOdpChart } from "./emit/chart"
import { emitOdpMedia } from "./emit/media"
import { emitOdpNotes } from "./emit/notes"
import { emitOdpComment } from "./emit/comment"
import { emitOdpTiming } from "./emit/timing"
import { emitOdpTransition } from "./emit/transition"
import { emitOdpMotionPath } from "./emit/motionPath"
import { emitOdpDesign } from "./emit/design"
import { emitOdpSmartArt } from "./emit/smartart"
import { emitOdpInk } from "./emit/ink"
import { emitOdpMediaTiming } from "./emit/mediaTiming"
import { emitOdpPresentation } from "./emit/presentation"

// ODF presentation markup out of the model, by family, as the pptx emit (core/pptx/write/emit.ts): a touched
// draw:page is parsed as a fragment and spliced per element, so only edited shapes are written again.

// The automatic styles of the save (content.xml's office:automatic-styles, styles.xml's for master edits).
export interface OdpStylesApi {
	// A style holding `properties` (serialized style:*-properties markup), reused when one with the same markup exists;
	// new names never collide with the document's, and only styles something uses are written.
	automatic(
		family: "graphic" | "presentation" | "paragraph" | "text" | "drawing-page" | "table" | "table-cell",
		properties: string
	): string
	// A Pictures/ or media entry of the package, with its manifest entry; stored when `compress` is false (media),
	// streamed (PartBytes) and checked against `crc32` when given. Returns the entry's path.
	addEntry(
		path: string,
		content: PartBytes,
		mediaType: string,
		options?: { readonly compress?: boolean; readonly crc32?: number }
	): string
	// Whether the package written holds an entry at `path` (a source entry, one this save added, or one the session holds).
	hasEntry?(path: string): boolean
	// Replaces a source entry's bytes whole (a chart object's content.xml written again); false, changing nothing, when
	// the file has no such entry.
	replaceEntry?(path: string, content: PartBytes): boolean
}

// The id attributes a save gives source elements, by the document they are in and their node.
export type GivenIds = ReadonlyMap<XmlDocument, ReadonlyMap<number, readonly (readonly [string, string])[]>>

export interface OdpEmitContext {
	readonly deck: Deck
	// The page fragment the element is spliced into (undefined for a new page) and its editor.
	readonly document: XmlDocument | undefined
	readonly editor: XmlEditor | undefined
	readonly styles: OdpStylesApi
	// The page's animated shapes that had no xml:id/draw:id, with the document-unique id the save gives them.
	readonly targetIds?: ReadonlyMap<number, string>
	// The text:p elements a by-paragraph effect targets that had no xml:id, with the document-unique id the save gives
	// them (by odpParagraphKey).
	readonly paragraphIds?: ReadonlyMap<string, string>
	// Those ids and the paragraphs' for source elements copied as they are, by document and node (the page's, and markup an
	// undo held).
	readonly givenIds?: GivenIds
	// An id no element of the document holds, `base` itself when it is free (a new page's: its timing's nodes).
	readonly newId?: (base: string) => string
	// The id an effect an undo put back goes by: the one its held markup has while nothing else of the document has it.
	readonly heldId?: (id: string) => string
	// Counts what the page is written as only an approximation of (a converted deck's report).
	readonly approximated?: (what: string) => void
	// A shape's outline where its props do not hold it (a converted deck's, from its source).
	readonly outline?: (shape: ShapeNode) => Geometry | undefined
	// What of the request's shape differs from its source, for a family the shape family hands the whole element to.
	readonly aspects?: Aspects
	// Where the groups the request's shape is in put its box on the page (none: the box is the page's).
	readonly mapping?: Affine
}

export interface OdpEmitFamily {
	emit(request: EmitRequest, context: OdpEmitContext): EmitResult
}

export const ODP_EMIT_FAMILIES: { readonly [F in DeckOpFamily]: OdpEmitFamily } = {
	slide: emitOdpSlide,
	shape: emitOdpShape,
	text: emitOdpText,
	table: emitOdpTable,
	picture: emitOdpPicture,
	chart: emitOdpChart,
	media: emitOdpMedia,
	notes: emitOdpNotes,
	comment: emitOdpComment,
	timing: emitOdpTiming,
	transition: emitOdpTransition,
	motionPath: emitOdpMotionPath,
	design: emitOdpDesign,
	smartart: emitOdpSmartArt,
	ink: emitOdpInk,
	mediaTiming: emitOdpMediaTiming,
	presentation: emitOdpPresentation
}

export function emitOdp(family: DeckOpFamily, request: EmitRequest, context: OdpEmitContext): EmitResult {
	return ODP_EMIT_FAMILIES[family].emit(request, context)
}
