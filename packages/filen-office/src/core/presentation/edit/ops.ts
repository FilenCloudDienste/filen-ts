import type { ChartEditType, SheetChartEdit } from "../../xlsx/charts/edit"
import type { ChartGrouping } from "../../xlsx/charts/model"
import type { Behavior, TimeNode, TimingTree, Transition } from "../../anim/model"
import type { TransitionPatch } from "../../anim/presets/transitions/patch"
import type { ApplyContext } from "./apply"
import type { JumpRewrite } from "./integrity"
import { copyMarkup } from "./markupScale"
import type {
	Action,
	Background,
	ColorModel,
	CustomShow,
	EdgeFractions,
	Effect,
	FrameRef,
	Geometry,
	LineProps,
	ShapeConnection,
	ShapeNode,
	ShapePropsEdit,
	ShapeRef,
	ShapeStyleRefs,
	Refused,
	Section,
	SlideNode,
	SlideRef,
	SlideViewAids,
	ShowSettings,
	SourceRef,
	TableCellProps,
	TextBody,
	Xfrm
} from "../model"

// Every edit to a deck, as data: the page sends one per command, the worker applies it in place and keeps its
// inverse (edit/apply.ts). Grouped by family; each family has one apply file and one emit file per format, owned by
// one slice, so a family grows without touching another's. Ops cross the worker boundary by structured clone (only
// inserted image and workbook bytes are transferred; model values are cloned, so the sender keeps them), and hold no
// functions or ports.
//
// Inverses: an inverse holds typed values only for prior state that was itself an edit (`props`, a local xfrm);
// prior state that came from the source is held as bytes — `raw`, source markup serialized when the op was applied,
// re-read on apply and written back byte for byte — never as a SourceRef, so it survives a save's rebase (after which
// "the source group" would be the edit itself). shape.restore is that inverse for every op on one shape whose prior
// state was source.

export type DeckOpFamily =
	| "slide"
	| "shape"
	| "text"
	| "table"
	| "picture"
	| "chart"
	| "media"
	| "notes"
	| "comment"
	| "timing"
	| "transition"
	| "motionPath"
	| "design"
	| "smartart"
	| "ink"
	| "mediaTiming"
	| "presentation"

export const DECK_OP_FAMILIES: readonly DeckOpFamily[] = [
	"slide",
	"shape",
	"text",
	"table",
	"picture",
	"chart",
	"media",
	"notes",
	"comment",
	"timing",
	"transition",
	"motionPath",
	"design",
	"smartart",
	"ink",
	"mediaTiming",
	"presentation"
]

// The prefix of a name the edit session holds markup under (an inverse's source read back after a save's rebase, a
// restored slide's parts: "raw:N"), never a package part: the writer and the pruner read it from the session.
export const RAW_PART_PREFIX = "raw:"

export function isRawPart(name: string): boolean {
	return name.startsWith(RAW_PART_PREFIX)
}

// The "raw:" names anywhere in `value` (nodes, a history's ops and inverses: the sources and frames they hold).
export function heldNamesIn(value: unknown): Set<string> {
	const out = new Set<string>()
	const seen = new WeakSet<object>()
	const visit = (each: unknown): void => {
		if (typeof each === "string") {
			if (isRawPart(each)) out.add(each)

			return
		}

		if (typeof each !== "object" || each === null || ArrayBuffer.isView(each) || seen.has(each)) return

		seen.add(each)

		for (const item of Array.isArray(each) ? each : each instanceof Map ? each.values() : Object.values(each)) visit(item)
	}

	visit(value)

	return out
}

// A source part of a removed slide (the slide, its notes, its comments, its charts…), to restore on undo.
export interface RawPart {
	readonly name: string
	readonly contentType: string
	readonly bytes: Uint8Array
	// Its relationships part, when it has one.
	readonly rels?: Uint8Array
	// Internal targets of its relationships the package did not have when the part was held (a damaged source): written
	// back as they were, never refused as this save's damage. Model part names.
	readonly absent?: readonly string[]
}

// A slide of another deck as a save writes a copy of it (pptx: core/pptx/write/splice.ts exportSlides): its parts, the
// slide first, its relationships to its layout and notes master still naming its deck's; its layout's
// ST_SlideLayoutType and name; its notes' body, for a deck without a notes master of its own. A slide an ODP deck
// takes comes `portable` instead (no parts).
export interface ImportedSlide {
	readonly parts: readonly RawPart[]
	readonly portable?: PortableSlide
	readonly layout: { readonly type?: string; readonly name?: string }
	readonly notes?: TextBody
	// Its master and layout in the deck it came from (that deck's refs): with an ImportedDesign of that master, the slide
	// keeps them (PowerPoint's "Keep Source Formatting").
	readonly design?: { readonly master: SlideRef; readonly layout: SlideRef }
}

// A page of an ODP deck as another ODP deck takes it (a page's markup names its own document's styles): as the reader
// resolved it, every shape typed with no source, each picture an image it carries (`images`, by ids its fills name
// as "inserted", which the deck taking it gives ids of its own), with its background, transition, animations (on the
// shapes' ids), visibility and whether the master's shapes show on it. Its jumps to a slide name slides of its deck:
// `from` is its own ref there, so a jump to a page pasted with it lands on that page's copy.
export interface PortableSlide {
	readonly from?: SlideRef
	readonly shapes: readonly ShapeNode[]
	readonly images: readonly CarriedImage[]
	readonly background?: Background
	readonly transition?: Transition
	readonly timing?: TimingTree
	readonly hidden?: true
	readonly showMasterShapes?: false
}

// A master of another deck as a save writes a copy of it, for slides that keep their source formatting: its parts, the
// master first, then every part it reaches (its layouts, its theme, their pictures), model names of that deck; and
// each of its layouts' parts by the ref that deck gave the layout.
export interface ImportedDesign {
	readonly master: SlideRef
	readonly parts: readonly RawPart[]
	readonly layouts: readonly { readonly ref: SlideRef; readonly part: string }[]
}

export type SlideOp =
	// `ref` is allocated by the page's session mirror or by apply (absent); `at` is the index in deck.slides.
	| { readonly family: "slide"; readonly kind: "add"; readonly at: number; readonly layout: SlideRef; readonly ref?: SlideRef }
	| { readonly family: "slide"; readonly kind: "duplicate"; readonly slide: SlideRef; readonly at?: number; readonly ref?: SlideRef }
	| { readonly family: "slide"; readonly kind: "delete"; readonly slides: readonly SlideRef[] }
	// The inverse of delete: the slides' parts as they were, at their indices.
	| {
			readonly family: "slide"
			readonly kind: "restore"
			readonly slides: readonly {
				readonly ref: SlideRef
				readonly at: number
				readonly parts: readonly RawPart[]
				// The nodes' typed state when deleted (the slide, then its notes): the edits on them, and the whole of a slide
				// an op made (it has no parts).
				readonly nodes?: readonly SlideNode[]
				// A cut's slides pasted back: the inserted images (by registry id) they name, as the cut took them; the
				// registry, or a later save leaving its part out, may have let go of them since.
				readonly images?: readonly CarriedImage[]
				// A cut's slides pasted back (ODP): the text scale the deck had when they were cut.
				readonly textScale?: number
				// On the first entry: the custom shows as they were, and the jumps the delete rewrote (edit/integrity.ts).
				readonly customShows?: readonly CustomShow[]
				readonly jumps?: readonly JumpRewrite[]
			}[]
	  }
	// Slides of another deck pasted at `at`, each on this deck's layout that matches its own (PowerPoint's "Use
	// Destination Theme"), or with `designs` on its own master and layout, held as this deck's (PowerPoint's "Keep Source
	// Formatting"). As applied, the op carries the slides' refs and the layouts they took, the designs under the part
	// names they took here and, per design, the refs of its master and its layouts (a redo gives them the same).
	| {
			readonly family: "slide"
			readonly kind: "import"
			readonly at: number
			readonly slides: readonly ImportedSlide[]
			readonly refs?: readonly SlideRef[]
			readonly layouts?: readonly SlideRef[]
			readonly designs?: readonly ImportedDesign[]
			readonly designRefs?: readonly (readonly SlideRef[])[]
	  }
	// Slides moved together to `to` of the deck without them; or (a move's undo) each of `slides` put at its index in
	// `at` (ascending, distinct, in the deck), the others filling the rest in their order.
	| { readonly family: "slide"; readonly kind: "move"; readonly slides: readonly SlideRef[]; readonly to: number }
	| { readonly family: "slide"; readonly kind: "move"; readonly slides: readonly SlideRef[]; readonly at: readonly number[] }
	| { readonly family: "slide"; readonly kind: "hide"; readonly slides: readonly SlideRef[]; readonly hidden: boolean }
	| { readonly family: "slide"; readonly kind: "setLayout"; readonly slide: SlideRef; readonly layout: SlideRef }
	// Removes local xfrm and props of placeholders (PowerPoint's Reset).
	| { readonly family: "slide"; readonly kind: "reset"; readonly slide: SlideRef }
	| { readonly family: "slide"; readonly kind: "setSections"; readonly sections: readonly Section[] }
	// The Slide Master view's layout commands (pptx: ODP synthesizes its layouts from page layouts and never writes
	// them). A new layout of `master` after `after` (else its last), with the master's title, date, footer and slide
	// number placeholders; a copy of a layout right after it; the name (p:cSld@name) of a layout or a master; an unused
	// layout removed. As applied, an add or a copy carries the ref it made (a redo gives it the same).
	| {
			readonly family: "slide"
			readonly kind: "addLayout"
			readonly master: SlideRef
			readonly name: string
			readonly after?: SlideRef
			readonly ref?: SlideRef
	  }
	| {
			readonly family: "slide"
			readonly kind: "duplicateLayout"
			readonly layout: SlideRef
			readonly name: string
			readonly ref?: SlideRef
	  }
	| { readonly family: "slide"; readonly kind: "renameLayout"; readonly node: SlideRef; readonly name: string }
	// `undo` marks the inverse of the op that put the layout in: it returns the deck to a state it had, so a master it
	// leaves without layouts (a damaged deck's) is allowed.
	| { readonly family: "slide"; readonly kind: "deleteLayout"; readonly layout: SlideRef; readonly undo?: true }
	// The inverse of deleteLayout: the layout's typed state at `at` in deck.layouts, and its part as the package had it
	// (none for a layout an op made), read back when a save since dropped it.
	| {
			readonly family: "slide"
			readonly kind: "restoreLayout"
			readonly layout: SlideNode
			readonly at: number
			readonly parts: readonly RawPart[]
	  }
	// Header and Footer (pptx): the date, footer and slide number placeholders of each slide put on or taken off as
	// `settings` asks, each new one at its layout's placeholder (a layout without one shows none). Undone by the shape
	// and text ops it ran. As applied, the op carries the ids it gave new placeholders (a redo gives them the same).
	| {
			readonly family: "slide"
			readonly kind: "setHeaderFooter"
			readonly slides: readonly SlideRef[]
			readonly settings: HeaderFooterSettings
			readonly made?: readonly MadeFooter[]
	  }

// What Header and Footer puts on a slide. Absent: that placeholder is taken off. `notOnTitle`: slides on a title
// layout (ST_SlideLayoutType "title") show none.
export interface HeaderFooterSettings {
	// A date field (a:fld type "datetime" or "datetime1"–"datetime13", updated as shown), or text kept as typed. `lang`:
	// the field run's language (a:rPr@lang), which picks how the format reads.
	readonly dateTime?:
		| { readonly kind: "field"; readonly type: string; readonly id: string; readonly lang?: string }
		| { readonly kind: "fixed"; readonly text: string }
	// The slide number field's {GUID} (a:fld@id).
	readonly slideNumber?: { readonly id: string }
	readonly footer?: string
	readonly notOnTitle?: boolean
}

export type FooterPlaceholderType = "dt" | "ftr" | "sldNum"

export interface MadeFooter {
	readonly slide: SlideRef
	readonly type: FooterPlaceholderType
	readonly id: number
}

export type ZOrder = "front" | "back" | "forward" | "backward"

// A relationship pasted markup names by `id` in the part it was copied from (pptx). The slide it is pasted onto is
// given it under an id of its own (the markup renamed to match): `target` is a part of the deck the paste is in (a zip
// name), a part of another deck whose `bytes` come along (named in this deck when applied), or an external URL.
export interface CarriedRelationship {
	readonly id: string
	readonly type: string
	readonly target: string
	readonly external?: boolean
	readonly bytes?: Uint8Array
	readonly contentType?: string
	// A part the pasted element owns (a chart, a diagram's parts, an embedded object, ink): the target first (its bytes
	// the relationship's), then every part it reaches. The slide is given a copy of its own under new names, as
	// PowerPoint pastes them, never the original's part.
	readonly tree?: readonly CarriedPart[]
	// The id of the relationship whose target names this one (a diagram's data part naming its drawing by
	// dsp:dataModelExt@relId): related with it, though no pasted markup names it.
	readonly with?: string
	// A link to a slide of another deck, pasted as one to the next slide.
	readonly jump?: true
}

// A part of a carried tree and the relationships it has (`target`: another part of the tree by its name, an external
// URL, or for a link to a slide that slide's part). `jump`: a link to a slide of another deck, pasted as one to the next
// slide.
export interface CarriedPart {
	readonly name: string
	readonly contentType: string
	readonly bytes: Uint8Array
	readonly links: readonly {
		readonly id: string
		readonly type: string
		readonly target: string
		readonly external?: boolean
		readonly jump?: true
	}[]
}

// One element of a paste: markup read as a new element of the slide (pptx: the shape written out with its edits when
// it was copied, its namespaces declared on it; ODP: its source element), and over it the typed state it had where
// the markup is its source's (ODP, within one deck); a shape an op made has no markup, only its typed state.
export interface PastedShape {
	readonly raw?: Uint8Array
	readonly shape?: ShapeNode
	// The members of a group (ODP) whose markup has not all of theirs (none, for one no save wrote yet), each with its own.
	readonly members?: readonly PastedShape[]
}

// What a duplicate takes of a copy of its shapes (ShapeOp duplicate), as a paste takes a clip.
export interface DuplicateCarry {
	readonly shapes: readonly PastedShape[]
	readonly relationships?: readonly CarriedRelationship[]
	readonly images?: readonly CarriedImage[]
}

export type ShapeOp =
	// `parent`: a group's id on the slide; `index`: z-position among its siblings (end when absent). With `raw`, the
	// shape is that source element (an undone delete).
	| {
			readonly family: "shape"
			readonly kind: "insert"
			readonly slide: SlideRef
			readonly shape: ShapeNode
			readonly index?: number
			readonly parent?: number
			readonly raw?: Uint8Array
	  }
	| { readonly family: "shape"; readonly kind: "delete"; readonly slide: SlideRef; readonly shapes: readonly number[] }
	// undefined removes the local xfrm (the placeholder inherits its box again).
	| { readonly family: "shape"; readonly kind: "setXfrm"; readonly target: ShapeRef; readonly xfrm: Xfrm | undefined }
	// Several shapes of one slide moved, resized or turned at once (a drag or nudge of a multi-selection): one step.
	// undefined removes that shape's local xfrm. A pptx group holding a moved, copied or deleted member is fitted to
	// its members again in the same step; `exact` (an undo's) sets the boxes as given, fits nothing and leaves glued
	// connectors and locked motion paths alone. `geometry` (a connector's end dragged, or the undo of a connector
	// re-routed with the shapes it is glued to) sets that connector's route (a custom one in place of the one it has)
	// with its box.
	| {
			readonly family: "shape"
			readonly kind: "setXfrms"
			readonly slide: SlideRef
			readonly xfrms: readonly { readonly id: number; readonly xfrm: Xfrm | undefined; readonly geometry?: Geometry }[]
			readonly exact?: true
	  }
	// The shape's element replaced by these bytes (whole-node dirt): the inverse of setProps, setStyle, setAlt,
	// setAction, picture crop/adjust/replace, media setPoster/setPlayback, every mediaTiming op and the table ops
	// (the graphicFrame) when their prior state was source.
	| { readonly family: "shape"; readonly kind: "restore"; readonly target: ShapeRef; readonly raw: Uint8Array }
	// Each present group replaces that group; undefined in `props` for a group restores the source group.
	// `image`: the picture a picture fill shows (its `inserted` id is assigned at apply).
	| {
			readonly family: "shape"
			readonly kind: "setProps"
			readonly target: ShapeRef
			readonly props: ShapePropsEdit
			readonly image?: InsertedImage
	  }
	// The shape's line with these fields replaced and the rest kept as it is drawn now (its own, a placeholder's or its
	// source's a:ln): an outline weight or colour pick. Applied as the setProps of the line it resolves to.
	// `alpha` (a:alpha, 100000 opaque), when `line` names no fill: the line's colours as drawn now (its own, else its
	// p:style's theme line) with their alpha replaced, a transparency pick that keeps each shape's colour.
	| {
			readonly family: "shape"
			readonly kind: "patchLine"
			readonly target: ShapeRef
			readonly line: LineProps
			readonly alpha?: number
	  }
	// The shape's effects of `kinds` replaced by `effects` (those of these kinds; none takes them off) and its others
	// kept as drawn now (its own, a placeholder's or its source's a:effectLst): a Shadow, Glow, Soft Edges or Reflection
	// pick. Applied as the setProps of the effect list it resolves to.
	| {
			readonly family: "shape"
			readonly kind: "patchEffects"
			readonly target: ShapeRef
			readonly kinds: readonly Effect["kind"][]
			readonly effects: readonly Effect[]
	  }
	| { readonly family: "shape"; readonly kind: "setStyle"; readonly target: ShapeRef; readonly style: ShapeStyleRefs | undefined }
	// `to` a number (the Selection Pane's drag): the shapes put at that index among their siblings that are not moved,
	// back to front, keeping their order among themselves.
	| {
			readonly family: "shape"
			readonly kind: "zOrder"
			readonly slide: SlideRef
			readonly shapes: readonly number[]
			readonly to: ZOrder | number
	  }
	// Shapes of one slide hidden or shown (cNvPr hidden; ODF draw:display="none"), in edit view and the show alike.
	| {
			readonly family: "shape"
			readonly kind: "setHidden"
			readonly slide: SlideRef
			readonly shapes: readonly number[]
			readonly hidden: boolean
	  }
	// A connector's glued ends (pptx a:stCxn, a:endCxn), undefined: neither end glued. An end naming a shape the slide
	// does not hold, or one whose written id is not its own, is not glued.
	| {
			readonly family: "shape"
			readonly kind: "setConnection"
			readonly target: ShapeRef
			readonly connection: ShapeConnection | undefined
	  }
	// The shape's name (cNvPr name; ODF draw:name), as the Selection Pane lists it.
	| { readonly family: "shape"; readonly kind: "setName"; readonly target: ShapeRef; readonly name: string }
	| {
			readonly family: "shape"
			readonly kind: "group"
			readonly slide: SlideRef
			readonly shapes: readonly number[]
			readonly id?: number
			readonly name?: string
	  }
	| { readonly family: "shape"; readonly kind: "ungroup"; readonly slide: SlideRef; readonly group: number }
	// Copies of shapes of one slide (Duplicate, Ctrl+D), each moved by (dx, dy) EMU and put on top of its siblings, in
	// the order named. `ids`: the copies' ids, which the op as applied carries (a redo gives them the same).
	// `carried`: the shapes as a copy of them reads (one per shape named, in that order), for shapes owning parts of
	// their own (a chart, a diagram, an embedded object, a medium, ink, markup kept whole): each copy is given parts of
	// its own as a paste of it would be. As applied, its markup and relationships as the slide took them.
	| {
			readonly family: "shape"
			readonly kind: "duplicate"
			readonly slide: SlideRef
			readonly shapes: readonly number[]
			readonly dx: number
			readonly dy: number
			readonly ids?: readonly number[]
			readonly carried?: DuplicateCarry
	  }
	// Copied shapes put on top of the slide, in the order named, each moved by (dx, dy) EMU (Paste). `relationships`:
	// what their markup names that the slide is given (pptx). As applied, the op carries the markup renamed to the
	// slide's ids, the relationships under them and the shapes' ids (a redo gives them the same).
	| {
			readonly family: "shape"
			readonly kind: "paste"
			readonly slide: SlideRef
			readonly shapes: readonly PastedShape[]
			readonly relationships?: readonly CarriedRelationship[]
			// The inserted images (by registry id) the typed shapes name, as the copy took them (ODP).
			readonly images?: readonly CarriedImage[]
			// The text scale the deck had when the typed shapes were copied (ODP): their text takes what scaled it since.
			readonly textScale?: number
			readonly dx: number
			readonly dy: number
			readonly ids?: readonly number[]
	  }
	| {
			readonly family: "shape"
			readonly kind: "align"
			readonly slide: SlideRef
			readonly shapes: readonly number[]
			readonly edge: "left" | "center" | "right" | "top" | "middle" | "bottom"
			readonly relativeTo: "slide" | "selection"
	  }
	| {
			readonly family: "shape"
			readonly kind: "distribute"
			readonly slide: SlideRef
			readonly shapes: readonly number[]
			readonly axis: "horizontal" | "vertical"
			readonly relativeTo: "slide" | "selection"
	  }
	| {
			readonly family: "shape"
			readonly kind: "setAlt"
			readonly target: ShapeRef
			readonly alt: { readonly descr?: string; readonly title?: string; readonly decorative?: boolean } | undefined
	  }
	| {
			readonly family: "shape"
			readonly kind: "setAction"
			readonly target: ShapeRef
			readonly trigger: "click" | "hover"
			readonly action: Action | undefined
	  }

export type TextOp =
	// The whole new body of one shape. `burst` groups the transactions of one typing run into one history step. On a
	// layout's or master's placeholder the formatting a whole level shares moves to its list style (edit/levelStyle.ts),
	// unless `asIs` (an undo puts the body back exactly as it was).
	| {
			readonly family: "text"
			readonly kind: "setText"
			readonly target: ShapeRef
			readonly body: TextBody
			readonly burst?: number
			readonly raw?: Uint8Array
			readonly asIs?: true
	  }
	// The worker's autofit result for a body: normAutofit fontScale and lnSpcReduction (1/100,000), spAutoFit height (EMU).
	| {
			readonly family: "text"
			readonly kind: "setAutofitResult"
			readonly target: ShapeRef
			readonly fontScale?: number
			readonly lnSpcReduction?: number
			readonly height?: number
	  }
	// Every match of `query` in the target bodies replaced by `replacement` (each takes the formatting of the first
	// character it replaces); `match` (paragraph, start, end in find text, edit/find.ts) limits a target to that one
	// match, refused as stale when it no longer holds there.
	| {
			readonly family: "text"
			readonly kind: "replace"
			readonly query: string
			readonly replacement: string
			readonly caseSensitive?: boolean
			readonly wholeWord?: boolean
			readonly targets: readonly {
				readonly target: ShapeRef
				// The body is the notes of slide `target.slide` (target.id is the notes body's shape id); applied, the op
				// names the notes slide's own ref instead.
				readonly notes?: boolean
				readonly match?: readonly [number, number, number]
			}[]
	  }
	// The text colour a Shape Styles pick gives a shape with its fill, a colour set on a run kept. Pptx: the colour of
	// its p:style's a:fontRef, the shape's other style references kept (one without a p:style gets one that names nothing
	// else). ODP, whose shapes have no style references: the runs and paragraph marks holding one of the colours
	// `replaces` (sRGB: a new shape's white, the ones the styles set).
	| {
			readonly family: "text"
			readonly kind: "setStyleColor"
			readonly target: ShapeRef
			readonly color: ColorModel
			readonly replaces: readonly string[]
	  }

export interface CellRange {
	readonly row: number
	readonly col: number
	readonly rows: number
	readonly cols: number
}

export type TableOp =
	// `like`: the line the new ones are formatted like and whose merges they repeat, counted before the insertion: `at` or
	// `at - 1`, any other is refused (the one before `at`, else the first, when absent).
	| {
			readonly family: "table"
			readonly kind: "insertRows"
			readonly target: ShapeRef
			readonly at: number
			readonly count: number
			readonly like?: number
	  }
	| { readonly family: "table"; readonly kind: "deleteRows"; readonly target: ShapeRef; readonly at: number; readonly count: number }
	| {
			readonly family: "table"
			readonly kind: "insertColumns"
			readonly target: ShapeRef
			readonly at: number
			readonly count: number
			readonly like?: number
	  }
	| { readonly family: "table"; readonly kind: "deleteColumns"; readonly target: ShapeRef; readonly at: number; readonly count: number }
	| { readonly family: "table"; readonly kind: "merge"; readonly target: ShapeRef; readonly range: CellRange }
	| { readonly family: "table"; readonly kind: "split"; readonly target: ShapeRef; readonly row: number; readonly col: number }
	| {
			readonly family: "table"
			readonly kind: "setCellText"
			readonly target: ShapeRef
			readonly row: number
			readonly col: number
			readonly body: TextBody
			readonly burst?: number
			readonly raw?: Uint8Array
	  }
	| {
			readonly family: "table"
			readonly kind: "setCellProps"
			readonly target: ShapeRef
			readonly range: CellRange
			readonly props: TableCellProps
	  }
	| {
			readonly family: "table"
			readonly kind: "setStyle"
			readonly target: ShapeRef
			// Absent: the style kept; null: removed; a string: set.
			readonly styleId?: string | null
			readonly flags?: { readonly [flag in "firstRow" | "lastRow" | "firstCol" | "lastCol" | "bandRow" | "bandCol"]?: boolean }
	  }
	// EMU.
	| { readonly family: "table"; readonly kind: "setColumnWidth"; readonly target: ShapeRef; readonly col: number; readonly width: number }
	| { readonly family: "table"; readonly kind: "setRowHeight"; readonly target: ShapeRef; readonly row: number; readonly height: number }
	// Consecutive lines from `col` / `row` at once (a distribute): one op, one inverse for them all.
	| {
			readonly family: "table"
			readonly kind: "setColumnWidths"
			readonly target: ShapeRef
			readonly col: number
			readonly widths: readonly number[]
	  }
	| {
			readonly family: "table"
			readonly kind: "setRowHeights"
			readonly target: ShapeRef
			readonly row: number
			readonly heights: readonly number[]
	  }

// An image prepared in the worker (decoded, size-checked, re-encoded when needed), held by the op until a save
// gives it a part.
// An inserted image a clip took along with its registry id (the id the copy's fills and held markup name): held, or
// written by a save (its part's bytes).
export interface CarriedImage {
	readonly id: number
	readonly image: InsertedImage
}

export interface InsertedImage {
	readonly bytes: Uint8Array
	readonly contentType: string
	readonly width: number
	readonly height: number
}

export interface PictureAdjust {
	// -100,000..100,000.
	readonly brightness?: number
	readonly contrast?: number
	readonly grayscale?: boolean
	readonly biLevel?: number
	readonly duotone?: readonly [ColorModel, ColorModel]
	readonly alpha?: number
}

export type PictureOp =
	| {
			readonly family: "picture"
			readonly kind: "insert"
			readonly slide: SlideRef
			readonly shape: ShapeNode
			readonly image: InsertedImage
			readonly index?: number
	  }
	| { readonly family: "picture"; readonly kind: "replace"; readonly target: ShapeRef; readonly image: InsertedImage }
	| { readonly family: "picture"; readonly kind: "crop"; readonly target: ShapeRef; readonly crop: EdgeFractions | undefined }
	| { readonly family: "picture"; readonly kind: "adjust"; readonly target: ShapeRef; readonly adjust: PictureAdjust | undefined }

export type ChartOp =
	// A new chart part with an embedded workbook holding `cells` (rows of the data range, the first row and column
	// the names).
	| {
			readonly family: "chart"
			readonly kind: "insert"
			readonly slide: SlideRef
			readonly shape: ShapeNode
			readonly type: ChartEditType
			readonly grouping?: ChartGrouping
			readonly cells: readonly (readonly (string | number | null)[])[]
	  }
	| { readonly family: "chart"; readonly kind: "edit"; readonly target: ShapeRef; readonly edit: SheetChartEdit }
	// Edit Data: the embedded workbook as the sheet worker saved it; the chart's caches refresh from it.
	| {
			readonly family: "chart"
			readonly kind: "setWorkbook"
			readonly target: ShapeRef
			readonly workbook: Uint8Array
			readonly contentType: string
	  }
	// The inverse of the ops above: the frame names `frame` again (a version the session holds).
	| {
			readonly family: "chart"
			readonly kind: "restore"
			readonly target: ShapeRef
			readonly frame: Extract<FrameRef, { kind: "chart" }>
	  }

// A file the page handed the worker (a device File, structured-cloned without copying its bytes).
export interface FileLike {
	readonly size: number
	readonly type: string
	readonly name: string
	slice(start?: number, end?: number): { arrayBuffer(): Promise<ArrayBuffer> }
}

// An inserted medium as the worker registered it (core media registry): read once at insert for its CRC-32 and
// probe, once more at save as a stored entry.
export interface InsertedMedia {
	// The worker's media registry id.
	readonly id: number
	readonly kind: "audio" | "video"
	readonly contentType: string
	readonly size: number
	readonly crc32: number
	readonly durationMs?: number
	readonly poster?: InsertedImage
}

export interface MediaPlayback {
	// 0..100,000.
	readonly volume?: number
	readonly mute?: boolean
	readonly loop?: boolean
	readonly rewind?: boolean
	readonly autoPlay?: boolean
	readonly fullScreen?: boolean
	readonly hideWhenStopped?: boolean
}

export type MediaOp =
	| {
			readonly family: "media"
			readonly kind: "insert"
			readonly slide: SlideRef
			readonly shape: ShapeNode
			readonly media: InsertedMedia
			readonly index?: number
	  }
	| { readonly family: "media"; readonly kind: "setPoster"; readonly target: ShapeRef; readonly poster: InsertedImage }
	| { readonly family: "media"; readonly kind: "setPlayback"; readonly target: ShapeRef; readonly playback: MediaPlayback }
	// Recorded narration (Record Slide Show), PresentationML only: the audio `media` (its durationMs required) inserted
	// as `shape` on `slide`, hidden while stopped, marked as narration (p:audio isNarration, ECMA-376 §19.5.1) and
	// played from its start as the main sequence's first effect, once the slide is in.
	| {
			readonly family: "media"
			readonly kind: "insertNarration"
			readonly slide: SlideRef
			readonly shape: ShapeNode
			readonly media: InsertedMedia
	  }

export type NotesOp = {
	readonly family: "notes"
	readonly kind: "setNotes"
	readonly slide: SlideRef
	readonly body: TextBody
	readonly burst?: number
	readonly raw?: Uint8Array
}

export interface CommentModel {
	readonly id: string
	// An Author id of the deck (added when new).
	readonly author: string
	readonly text: string
	// ISO 8601.
	readonly created: string
	readonly anchor?: { readonly shape?: number; readonly x?: number; readonly y?: number }
	readonly resolved?: boolean
}

export type CommentOp =
	| {
			readonly family: "comment"
			readonly kind: "add"
			readonly slide: SlideRef
			readonly comment: CommentModel
			readonly authorName?: string
			// A new author's initials, the user's own; derived from the name when absent, none when empty.
			readonly authorInitials?: string
	  }
	| {
			readonly family: "comment"
			readonly kind: "reply"
			readonly slide: SlideRef
			readonly parent: string
			readonly comment: CommentModel
			readonly authorName?: string
			// A new author's initials, the user's own; derived from the name when absent, none when empty.
			readonly authorInitials?: string
	  }
	| { readonly family: "comment"; readonly kind: "edit"; readonly slide: SlideRef; readonly id: string; readonly text: string }
	| { readonly family: "comment"; readonly kind: "resolve"; readonly slide: SlideRef; readonly id: string; readonly resolved: boolean }
	| { readonly family: "comment"; readonly kind: "delete"; readonly slide: SlideRef; readonly id: string; readonly raw?: Uint8Array }

export interface EffectTiming {
	readonly start?: "click" | "with" | "after"
	readonly durationMs?: number
	readonly delayMs?: number
	readonly repeat?: number | "untilNextClick" | "untilEndOfSlide"
	readonly rewind?: boolean
	readonly autoReverse?: boolean
	readonly trigger?:
		// Back to the main sequence (the click sequence).
		| { readonly kind: "none" }
		| { readonly kind: "shapeClick"; readonly shape: number }
		| { readonly kind: "bookmark"; readonly shape: number; readonly bookmark: string }
}

export type TimingOp =
	// The whole tree of one slide (undefined removes p:timing); with `raw`, that source element.
	| {
			readonly family: "timing"
			readonly kind: "setTiming"
			readonly slide: SlideRef
			readonly timing: TimingTree | undefined
			readonly raw?: Uint8Array
	  }
	// One effect (a click/with/after group's par with its behaviours) placed at `at` in the main sequence, or in the
	// interactive sequence of `trigger` when it is given (at the end when `at` is absent).
	| {
			readonly family: "timing"
			readonly kind: "addEffect"
			readonly slide: SlideRef
			readonly effect: TimeNode
			readonly at?: number
			readonly trigger?: Exclude<NonNullable<EffectTiming["trigger"]>, { readonly kind: "none" }>
	  }
	| { readonly family: "timing"; readonly kind: "removeEffect"; readonly slide: SlideRef; readonly node: number }
	| { readonly family: "timing"; readonly kind: "moveEffect"; readonly slide: SlideRef; readonly node: number; readonly to: number }
	| {
			readonly family: "timing"
			readonly kind: "setEffectTiming"
			readonly slide: SlideRef
			readonly node: number
			readonly timing: EffectTiming
	  }
	| {
			readonly family: "timing"
			readonly kind: "setBehavior"
			readonly slide: SlideRef
			readonly node: number
			readonly behavior: Behavior
	  }

export type TransitionOp =
	| {
			readonly family: "transition"
			readonly kind: "set"
			readonly slides: readonly SlideRef[]
			readonly transition: Transition | undefined
			// Per slide of `slides`, its p:transition (with its mc:AlternateContent) as it was.
			readonly raws?: readonly (Uint8Array | undefined)[]
			// The sound a transition's sound part "inserted:<id>" names, as registerMedia registered it (embedded when saved).
			readonly media?: InsertedMedia
	  }
	// Each slide's advance-after time (Rehearse Timings), the rest of its transition kept; a slide without one gets an
	// instant cut that advances on a click too.
	| {
			readonly family: "transition"
			readonly kind: "setAdvance"
			readonly timings: readonly { readonly slide: SlideRef; readonly afterMs: number }[]
	  }
	// Some fields of each slide's own transition changed, the rest of it kept (a timing, a sound, an option or a gallery
	// pick for several slides). `media` as for `set`.
	| {
			readonly family: "transition"
			readonly kind: "patch"
			readonly slides: readonly SlideRef[]
			readonly patch: TransitionPatch
			readonly media?: InsertedMedia
	  }

export type MotionPathOp = {
	readonly family: "motionPath"
	readonly kind: "setPath"
	readonly slide: SlideRef
	// The animMotion behaviour's ctn id.
	readonly node: number
	// ECMA §19.5.4 path syntax, slide-relative.
	readonly path: string
	// §19.5.4 ptsTypes: one letter per point of `path` (A auto, F corner, T straight, S smooth; upper case when a
	// line follows the point, lower case when a curve does).
	readonly ptsTypes?: string
	readonly origin?: "parent" | "layout"
	readonly pathEditMode?: "relative" | "fixed"
	readonly rAng?: number
}

// A theme of the Filen gallery by id and variant (its layouts named by type in the user's language, else in
// English), or one the deck already has (by its part).
export type ThemeChoice =
	| {
			readonly kind: "gallery"
			readonly id: string
			readonly variant: number
			readonly layoutNames?: Readonly<Partial<Record<string, string>>>
	  }
	| { readonly kind: "deck"; readonly part: string }

// The twelve slots of a theme's colour scheme (a:clrScheme, ECMA-376 Part 1 §20.1.6.2), in schema order.
export const THEME_SCHEME_SLOTS = [
	"dk1",
	"lt1",
	"dk2",
	"lt2",
	"accent1",
	"accent2",
	"accent3",
	"accent4",
	"accent5",
	"accent6",
	"hlink",
	"folHlink"
] as const

export type ThemeSchemeSlot = (typeof THEME_SCHEME_SLOTS)[number]

// Our own theme's colours (the one a deck that brings no theme is written with): what a slot a theme lacks stands for.
export const DEFAULT_THEME_COLORS: Readonly<Record<ThemeSchemeSlot, string>> = {
	dk1: "000000",
	lt1: "FFFFFF",
	dk2: "1F2937",
	lt2: "F3F4F6",
	accent1: "2563EB",
	accent2: "F97316",
	accent3: "6B7280",
	accent4: "EAB308",
	accent5: "0EA5E9",
	accent6: "16A34A",
	hlink: "1D4ED8",
	folHlink: "7C3AED"
}

// A theme's colour scheme: its name and each slot as six hex digits.
export interface ThemeColorScheme {
	readonly name: string
	readonly colors: Readonly<Record<ThemeSchemeSlot, string>>
}

// A theme's font scheme (a:fontScheme, §20.1.4.1.18): its name and the Latin heading (major) and body (minor)
// typefaces; the scheme's other scripts stay as the theme has them.
export interface ThemeFontScheme {
	readonly name: string
	readonly major: string
	readonly minor: string
}

export type DesignOp =
	| {
			readonly family: "design"
			readonly kind: "setTheme"
			readonly theme: ThemeChoice
			readonly slides?: readonly SlideRef[]
			readonly raw?: readonly RawPart[]
	  }
	| { readonly family: "design"; readonly kind: "setVariant"; readonly master: SlideRef; readonly variant: number }
	// The colours or fonts of a master's theme part (every master on that part follows): a scheme of the user's, or
	// "theme" for the part as the file (or the gallery theme) has it; an absent one stays as it is. Pptx only.
	| {
			readonly family: "design"
			readonly kind: "setThemeScheme"
			readonly master: SlideRef
			readonly colors?: ThemeColorScheme | "theme"
			readonly fonts?: ThemeFontScheme | "theme"
	  }
	// EMU; "maximize" or "ensureFit" scales content like PowerPoint's dialog.
	| {
			readonly family: "design"
			readonly kind: "setSize"
			readonly cx: number
			readonly cy: number
			readonly type?: string
			readonly scale: "maximize" | "ensureFit" | "none"
	  }
	| {
			readonly family: "design"
			readonly kind: "setBackground"
			readonly slides: readonly SlideRef[] | "all"
			readonly background: Background | undefined
			readonly hideGraphics?: boolean
			// Each slide's own background stays as it is (`background` is not read): only hideGraphics applies.
			readonly keepBackground?: boolean
			// Per slide of `slides` (a list), its p:bg as it was.
			readonly raws?: readonly (Uint8Array | undefined)[]
			// The picture a picture fill shows (its `inserted` id is assigned at apply).
			readonly image?: InsertedImage
	  }

// A SmartArt layout, style or colours definition by its uniqueId: our gallery's, or the file's own embedded one.
export interface SmartArtDefRef {
	readonly uniqueId: string
	readonly source: "gallery" | "deck"
}

export type SmartArtOp =
	| {
			readonly family: "smartart"
			readonly kind: "insert"
			readonly slide: SlideRef
			readonly shape: ShapeNode
			readonly layout: SmartArtDefRef
			readonly texts: readonly string[]
	  }
	// `node`: a dgm:pt modelId.
	| { readonly family: "smartart"; readonly kind: "setNodeText"; readonly target: ShapeRef; readonly node: string; readonly text: string }
	| {
			readonly family: "smartart"
			readonly kind: "addNode"
			readonly target: ShapeRef
			readonly relativeTo: string
			readonly position: "before" | "after" | "above" | "below"
			readonly text?: string
			// The new pt's modelId (allocated by the page's mirror, so the next op can name it).
			readonly id?: string
	  }
	| { readonly family: "smartart"; readonly kind: "removeNode"; readonly target: ShapeRef; readonly node: string }
	| { readonly family: "smartart"; readonly kind: "promote" | "demote"; readonly target: ShapeRef; readonly node: string }
	| {
			readonly family: "smartart"
			readonly kind: "moveNode"
			readonly target: ShapeRef
			readonly node: string
			readonly direction: "up" | "down"
	  }
	| {
			readonly family: "smartart"
			readonly kind: "setLayout" | "setStyle" | "setColors"
			readonly target: ShapeRef
			readonly def: SmartArtDefRef
	  }
	// Every match of `query` in the diagram's node texts replaced by `replacement` (each takes the formatting of the
	// first character it replaces). A node's find text is its paragraphs joined by "\n", the nodes in data order
	// (FIND_IN_SMARTART); `match` (that node's index, start, end) limits it to one match, refused as stale when it no
	// longer holds there.
	| {
			readonly family: "smartart"
			readonly kind: "replace"
			readonly target: ShapeRef
			readonly query: string
			readonly replacement: string
			readonly caseSensitive?: boolean
			readonly wholeWord?: boolean
			readonly match?: readonly [number, number, number]
	  }
	// The diagram's parts as they were (the inverse of any of the above).
	| { readonly family: "smartart"; readonly kind: "restore"; readonly target: ShapeRef; readonly parts: readonly RawPart[] }
	// A picture into a picture placeholder of a diagram (a layout node whose dgm:shape has blipPhldr): `node` the dgm:pt
	// modelId the placeholder belongs to, `placeholder` the layout node's name (the presentation point's presName).
	// Inserts or replaces the picture; `crop` (srcRect) fits it to the placeholder; `inserted` is the image's registry
	// id, assigned at apply.
	| {
			readonly family: "smartart"
			readonly kind: "setPicture"
			readonly target: ShapeRef
			readonly node: string
			readonly placeholder: string
			readonly image: InsertedImage
			readonly crop?: EdgeFractions
			readonly inserted?: number
	  }

// One pen or highlighter stroke: x, y pairs in slide EMU.
export interface InkStroke {
	readonly points: Float64Array
	// EMU.
	readonly width: number
	readonly color: ColorModel
	readonly highlighter: boolean
}

export type InkOp = {
	readonly family: "ink"
	readonly kind: "add"
	readonly slide: SlideRef
	readonly strokes: readonly InkStroke[]
	// The group's name (from the locale), and its id when the page allocated one.
	readonly name: string
	readonly id?: number
}

// `restore`: an inverse putting back a value the file held, held only to what can be written (each time within a day,
// a writable name), never to the editor's own rules (cuts adding up past a day, a name or time another bookmark has).
export type MediaTimingOp =
	| {
			readonly family: "mediaTiming"
			readonly kind: "setTrim"
			readonly target: ShapeRef
			readonly startMs: number
			readonly endMs: number
			readonly restore?: boolean
	  }
	| {
			readonly family: "mediaTiming"
			readonly kind: "setFade"
			readonly target: ShapeRef
			readonly inMs: number
			readonly outMs: number
			readonly restore?: boolean
	  }
	| {
			readonly family: "mediaTiming"
			readonly kind: "addBookmark"
			readonly target: ShapeRef
			readonly name: string
			readonly timeMs: number
			readonly restore?: boolean
	  }
	| { readonly family: "mediaTiming"; readonly kind: "removeBookmark"; readonly target: ShapeRef; readonly name: string }

// Presentation-level settings, each replaced whole: Set Up Slide Show (p:showPr in presProps.xml; ODF
// presentation:settings) and the custom shows (p:custShowLst; ODF presentation:show). A show range naming a custom show
// no longer there plays every slide.
export type PresentationOp =
	| { readonly family: "presentation"; readonly kind: "setShow"; readonly show: ShowSettings }
	| { readonly family: "presentation"; readonly kind: "setCustomShows"; readonly shows: readonly CustomShow[] }
	// The slide view's grid, drawing guides and their visibility (p:viewPr in viewProps.xml).
	| { readonly family: "presentation"; readonly kind: "setViewAids"; readonly aids: SlideViewAids }

// Several ops as one step, applied in order and all or nothing: a refusal undoes the ones before it, in reverse,
// and refuses the batch. Its inverse is its ops' inverses, the last op's first.
export interface BatchOp {
	readonly family: "batch"
	readonly kind: "batch"
	readonly ops: readonly DeckOp[]
}

// One family's op (every op but a batch).
export type FamilyOp =
	| SlideOp
	| ShapeOp
	| TextOp
	| TableOp
	| PictureOp
	| ChartOp
	| MediaOp
	| NotesOp
	| CommentOp
	| TimingOp
	| TransitionOp
	| MotionPathOp
	| DesignOp
	| SmartArtOp
	| InkOp
	| MediaTimingOp
	| PresentationOp

export type DeckOp = FamilyOp | BatchOp

export type OpOf<F extends DeckOpFamily> = Extract<DeckOp, { readonly family: F }>

// The source subtree `src` names as bytes an inverse may hold: sourceBytes answers a view on the whole part's buffer,
// which a held view would keep reachable past a save's rebase. Here, not in apply.ts: apply.ts imports every family, so
// a family importing it would be a cycle.
export function heldBytes(context: ApplyContext, src: SourceRef): Uint8Array | Refused {
	const bytes = context.sourceBytes(src)

	return bytes instanceof Uint8Array ? copyMarkup(bytes) : bytes
}

// The parts an undo of a slide or layout delete holds.
export function restoredParts(op: DeckOp): readonly RawPart[] {
	if (op.family === "batch") return op.ops.flatMap(restoredParts)
	if (op.family !== "slide") return []

	return op.kind === "restore" ? op.slides.flatMap(slide => slide.parts) : op.kind === "restoreLayout" ? op.parts : []
}
