import type { CompiledTimegraph } from "../../core/anim/model"
import type { PresentationDesignInfo } from "../../core/presentation/edit/commands/design"
import type {
	CarriedRelationship,
	DeckOp,
	FileLike,
	ImportedDesign,
	ImportedSlide,
	InsertedMedia,
	PastedShape,
	PictureAdjust,
	SmartArtDefRef
} from "../../core/presentation/edit/ops"
import type { PresentationClip } from "../../core/presentation/edit/clip"
import type { SlideReview } from "../../core/presentation/comments"
import type { SlideOutline } from "../../core/presentation/outline"
import type { AccessibilityReport } from "../../core/presentation/accessibility"
import type { HandoutMasterExport, NotesPageExport } from "../../core/presentation/pages"
import type { SmartArtInfo } from "../../core/smartart/edit"
import type {
	CustomShow,
	DeckVariant,
	EdgeFractions,
	Format,
	GateReason,
	Geometry,
	PresentationRefusal,
	Section,
	ShapeRef,
	ShowSettings,
	SlideGrid,
	SlideGuide,
	SlideRef,
	TextBody,
	Xfrm
} from "../../core/presentation/model"
import type { SlideRender, TextPage, TextSeed, TransferableTextLayout } from "../../core/presentation/output"
import type { PlaceholderPrompts } from "../../core/presentation/render/prompts"
import type { ChartText } from "../../core/drawingml/chart/builder"
import type { DocxFontFace } from "../docx/protocol"
import type { TextMailboxTicket } from "./textMailbox"
import type { ChartData } from "../../core/presentation/edit/apply/chart"
import type { ShadedMesh } from "../../core/drawingml/shade"
import type { EmbeddedFile, EmbeddedObject } from "../../core/opc/embeddedObject"

export type { ChartData } from "../../core/presentation/edit/apply/chart"

export type {
	ActionSummary,
	LayerRole,
	RenderEffect,
	RenderEffects,
	SlideLayer,
	SlideMediaInfo,
	SlideRender,
	TextPage,
	TextSeed,
	TransferableTextLayout
} from "../../core/presentation/output"

// What a page and a presentation worker say to each other. Everything is plain data that crosses the boundary by
// structured clone. What is transferred is decided per message (transferablesOf): output arrays (drawing and text
// data, find results), inserted bytes, ports and bitmaps; model values (bodies, shapes, ink, timing) are cloned, so
// neither side's live model or retained values are ever detached. `s` names the open (one deck,
// then its session); `id` names a call on it; answers and events for one open come in the order the worker made
// them. Ports and bitmaps are typed structurally (the module builds without the DOM library).

// A MessagePort as the protocol uses it.
export interface PortLike {
	postMessage(message: unknown, transfer?: readonly unknown[]): void
	start?(): void
	close(): void
}

// An ImageBitmap (transferred; whoever holds it last closes it).
export interface BitmapLike {
	readonly width: number
	readonly height: number
	close(): void
}

// A shaded raster the worker made: a PNG Blob (the office lib has no DOM types: a Blob's shape) and its extent in the
// meshes' local units.
export interface ShadedPng {
	readonly png: { readonly size: number; readonly type: string; arrayBuffer(): Promise<ArrayBuffer> }
	readonly bounds: readonly [number, number, number, number]
}

// The deck's bytes: in memory (archive entries, encrypted packages, ≤ 256 MiB), or a range port to the SDK worker
// (`checked`: it serves readChecked, CRC computed where the bytes live).
export type SourceSpec =
	| { readonly kind: "bytes"; readonly bytes: Uint8Array }
	| { readonly kind: "range"; readonly port: PortLike; readonly size: number; readonly checked: boolean }

export interface OpenInfo {
	readonly format: Format
	readonly variant: DeckVariant
	// Every slide in order, parsed or not (the rail, render and thumbnails name slides by ref).
	readonly slides: readonly { readonly ref: SlideRef; readonly hidden: boolean }[]
	// Every layout, master by master in each master's order (ODP: the synthesized ones), for New slide and Layout.
	readonly layouts?: readonly PresentationLayoutInfo[]
	// EMU.
	readonly size: { readonly cx: number; readonly cy: number; readonly type?: string }
	readonly notesSize: { readonly cx: number; readonly cy: number }
	readonly sections: readonly Section[]
	readonly customShows: readonly CustomShow[]
	readonly protection: { readonly writeProtected: boolean; readonly encrypted: boolean }
	readonly gate: readonly GateReason[]
	readonly editable: boolean
	// Shapes locked from editing (LockReason on the shape), as counted so far.
	readonly locks: number
	readonly packageBytes: number
	readonly source: "bytes" | "range"
	// The deck's slide show settings (p:showPr, presentation:settings) as the file has them.
	readonly show?: ShowSettings
	// The grid shapes snap to while dragged (the file's, else PowerPoint's default).
	readonly grid?: SlideGrid
	// The slide view's drawing guides and whether the file shows them.
	readonly guides?: readonly SlideGuide[]
	readonly showGuides?: boolean
	// The deck's masters as the Design tab shows them (the file's own themes).
	readonly design?: PresentationDesignInfo
	// Set when a .pptx copy of the deck is saved under another extension: a PowerPoint 97–2003 deck whose copy keeps
	// its VBA project (ConversionReport.extension).
	readonly pptxCopyExtension?: "pptm"
	// The deck carries a macro project (a VBA project, or OpenDocument Basic or script libraries), kept and never run
	// here.
	readonly macros?: true
}

// A layout as the editor offers it: its master, ST_SlideLayoutType ("title", "obj"…) and name, when the file has them.
export interface PresentationLayoutInfo {
	readonly ref: SlideRef
	readonly master: SlideRef
	readonly type?: string
	readonly name?: string
}

// Typed notices: none is ever an untyped string for the user.
export type PresentationNotice =
	| { readonly kind: "gate"; readonly reason: GateReason }
	| {
			readonly kind: "lock"
			readonly shape: ShapeRef
			readonly reason: "proofFailed" | "alternateContent" | "unknownFrame" | "gate" | "budget"
	  }
	| { readonly kind: "linkedFile"; readonly shape?: ShapeRef; readonly target: string }
	| { readonly kind: "refusedAction"; readonly shape: ShapeRef; readonly what: string }
	| {
			readonly kind: "media"
			readonly part: string
			// stopped: its preparation ended without judging it (a read failed); the next media() starts another.
			readonly reason: "unplayable" | "preparing" | "stopped" | "notMedia" | "tooLarge"
			readonly progress?: number
			// The preparation it is of: a later one has the higher number.
			readonly build?: number
	  }
	| { readonly kind: "autosaveOff"; readonly reason: "large" | "encrypted" }
	| { readonly kind: "fontScale"; readonly shape: ShapeRef }
	| { readonly kind: "saveReverted"; readonly ops: number }
	| { readonly kind: "budget"; readonly what: string }
	// Jumps to deleted slides now go to the next slide; `count` of them, in `shapes`.
	| { readonly kind: "jumpsRewritten"; readonly count: number; readonly shapes: readonly ShapeRef[] }

export type PresentationEvent =
	| { readonly type: "opened"; readonly info: OpenInfo }
	| { readonly type: "fonts"; readonly faces: readonly DocxFontFace[] }
	// In order, window-first.
	| { readonly type: "slides"; readonly renders: readonly SlideRender[]; readonly final: boolean }
	// Transferred.
	| {
			readonly type: "thumbs"
			readonly items: readonly { readonly slide: SlideRef; readonly revision: number; readonly bitmap: BitmapLike }[]
	  }
	// slides: the slides whose renders changed; info.slides after slide ops. dirty: the current history node is not the
	// saved one (the dirty indicator).
	| {
			readonly type: "changed"
			readonly revision: number
			readonly dirty: boolean
			// Net bytes dirty against the saved state as the history estimates them (the autosave tiers' 1 KiB rule).
			readonly dirtyBytes?: number
			// Whether the history has a step to undo / redo now (absent: unknown).
			readonly canUndo?: boolean
			readonly canRedo?: boolean
			// The id of the step that made the deck's state (0: none since it opened; absent: unknown). An undo and a redo
			// bring the same id back; any other change of the history makes a new one.
			readonly step?: number
			readonly slides: readonly SlideRef[]
			readonly info?: Partial<OpenInfo>
	  }
	| { readonly type: "saveProgress"; readonly sent: number; readonly total?: number }
	| { readonly type: "notice"; readonly notice: PresentationNotice }
	| { readonly type: "error"; readonly reason: PresentationRefusal; readonly message: string }

// The body open in the text editor view is no more: its shape is deleted, or its cell deleted or merged into another.
export interface BodyGone {
	// The cell of its table nearest to it, while the table is there.
	readonly nearest?: ShapeRef
}

// seed: the body open in the text editor view, laid out again, when the step touched it (the view reseeds from it).
// gone: the step took it away (the view leaves it).
export type CommandResult =
	| {
			readonly ok: true
			readonly revision: number
			readonly dirty: boolean
			readonly seed?: TextSeed
			readonly gone?: BodyGone
			// A grouped command that changed the deck: whether its step joined the group's step on top or started one.
			readonly group?: "started" | "joined"
	  }
	// detail: what the apply family named as refused (the blocking shape, say), English, for logs and reports only, never
	// shown raw to a user. revision: a grouped command's, the history's revision as the refusal left it.
	| { readonly ok: false; readonly refusal: PresentationRefusal; readonly detail?: string; readonly revision?: number }

// encrypted: whether the deck's next save is sealed under a password.
export type SetPasswordResult =
	| { readonly ok: true; readonly encrypted: boolean }
	| { readonly ok: false; readonly refusal: PresentationRefusal }

// Cut and Copy (engine/clip.ts): the shapes of one slide, or slides (a cut's held as its delete holds them, for the
// paste that puts them back).
export type ClipRequest =
	| { readonly kind: "shapes"; readonly slide: SlideRef; readonly shapes: readonly number[] }
	| { readonly kind: "slides"; readonly slides: readonly SlideRef[]; readonly cut?: boolean }

export type ClipResult =
	| { readonly ok: true; readonly clip: PresentationClip }
	| { readonly ok: false; readonly refusal: PresentationRefusal }

// A part a clip names, for a paste into another deck.
export interface ClipPart {
	readonly name: string
	readonly bytes: Uint8Array
	readonly contentType: string
}

export type ClipPartsResult =
	| { readonly ok: true; readonly parts: readonly ClipPart[] }
	| { readonly ok: false; readonly refusal: PresentationRefusal }

// Slides of this deck as a paste into another takes them (engine/clip.ts clipSlides), with the masters asked for
// (Keep Source Formatting).
export type ClipSlidesResult =
	| { readonly ok: true; readonly slides: readonly ImportedSlide[]; readonly designs?: readonly ImportedDesign[] }
	| { readonly ok: false; readonly refusal: PresentationRefusal }

export interface FindOptions {
	readonly caseSensitive?: boolean
	readonly wholeWord?: boolean
	// Slides, notes, tables and SmartArt text (default all).
	readonly scope?: readonly ("slides" | "notes" | "tables" | "smartart")[]
	// Stops after this many matches and one more (default PRESENTATION_FIND_LIMIT).
	readonly limit?: number
}

export const PRESENTATION_FIND_LIMIT = 10_000

// Slides' text for a reader (the assistant), by index in the deck: each slide's shapes (tables cell by cell, groups
// entered, SmartArt points) a line per paragraph, and its speaker notes.
export interface SlideTexts {
	// `unreadable`: the slide could not be read (its text and notes are empty).
	readonly slides: readonly { readonly index: number; readonly text: string; readonly notes: string; readonly unreadable?: true }[]
	// Cut at the characters asked for: the last slide's text (or notes) ends early and the slides after it are left out.
	readonly truncated: boolean
}

// A slide's title or body placeholder as the Outline view edits it: the body the slide's shape holds (undefined: the
// placeholder has no text of its own).
export interface OutlinePlaceholder {
	readonly id: number
	readonly body: TextBody | undefined
	// The shape is locked against edits (ShapeNode.lock): shown, never changed.
	readonly locked: boolean
}

// A slide of the Outline view, by index in the deck. `unchanged`: the slide is still at the revision the caller knew,
// and its placeholders are left out. `unreadable`: the slide could not be read (its revision is 0, naming no reading).
export interface OutlineSlideText {
	readonly index: number
	readonly ref: SlideRef
	readonly revision: number
	readonly unchanged?: true
	readonly unreadable?: true
	readonly title?: OutlinePlaceholder
	readonly body?: OutlinePlaceholder
}

// A slide's own top-level shape as a macro reads it: the box in EMU (a placeholder's inherited one; absent when no
// level places it), and its text as PowerPoint's TextRange.Text gives it ("\r" between paragraphs, "\v" a line
// break): "" for a plain shape without text, undefined when it has no text frame.
export interface MacroDeckShapeInfo {
	readonly id: number
	readonly name: string
	readonly kind: string
	readonly xfrm?: Xfrm
	readonly hidden: boolean
	readonly text: string | undefined
	// The file locks its aspect ratio.
	readonly lockAspect?: true
}

// A slide as a macro reads it, in the deck's order. `unchanged`: the slide is still at the revision the caller knew,
// and its name and shapes are left out. `slideId`: its p:sldId/@id, or the one the next save gives it; in a read of the
// whole deck only, unchanged slides included (a save can change it and leave the revision), and absent for a deck that
// has none (OpenDocument).
export interface MacroDeckSlideInfo {
	readonly ref: SlideRef
	readonly slideId?: number
	readonly revision: number
	readonly unchanged?: true
	readonly name?: string
	readonly shapes?: readonly MacroDeckShapeInfo[]
	// Every shape id the slide holds, groups' members included: a new shape's id is past all of them.
	readonly ids?: readonly number[]
}

// A diagram as the shapes it is drawn with: one group's markup (its namespaces declared on it) and the relationships
// it names, as a paste takes them.
export interface SmartArtShapes {
	readonly shape: PastedShape
	readonly relationships: readonly CarriedRelationship[]
}

// Per match: slide index, shape id, paragraph, start, end, flags (FIND_IN_*).
export const PRESENTATION_FIND_INTS = 6
export const FIND_IN_NOTES = 1
export const FIND_IN_TABLE = 2
export const FIND_IN_SMARTART = 4
// The match is in a shape no edit may change (ShapeNode.lock), or of a kind whose text cannot be edited: found, never
// replaced.
export const FIND_LOCKED = 8

// A media stream registered on the port: its size and type, and whether ranges can be served.
export interface PortStreamMeta {
	readonly size: number
	readonly contentType: string
	readonly seekable: boolean
}

// unsupported: the deck's file cannot hold a medium (a flat OpenDocument presentation inlines only pictures and objects).
export type MediaRefusal = {
	readonly kind: "refused"
	readonly reason: "notFound" | "linked" | "notMedia" | "preparing" | "tooLarge" | "notImplemented" | "unsupported"
}

// A medium to insert: a device file (structured-cloned) or a drive file's range port (sdkApi.openRangePort). The
// worker reads it once for its CRC-32, size and container, and again at save; the page keeps nothing.
export type MediaInsertSource =
	| { readonly kind: "file"; readonly file: FileLike }
	| {
			readonly kind: "range"
			readonly port: PortLike
			readonly size: number
			readonly checked: boolean
			readonly name: string
			readonly type: string
	  }

// What the show asks layers for: per step, the shapes it animates and how (bitmap, or the DOM layer).
export interface LayerPlan {
	readonly shapes: readonly number[]
	// Per shape of `shapes`, its text sub-ranges built on their own.
	readonly ranges?: readonly (readonly { readonly target: "para" | "char"; readonly range: readonly [number, number] }[] | undefined)[]
	readonly dpr: number
	// Pack the layers into shared page bitmaps of at most this side (device px, 64 to MAX_CANVAS_SIDE) instead of one
	// bitmap each: each layer then names its place in its page (ShowLayer.atlas).
	readonly atlas?: number
}

// A layer bitmap cropped to its shape's bounds plus effect extents (slide px), transferred.
export interface ShowLayer {
	readonly shape: number
	readonly range?: { readonly target: "para" | "char"; readonly range: readonly [number, number] }
	// What an animated text colour is not put on (the range's picture bullets, the shadow and glow of its shape), drawn
	// apart under the range's glyphs; a reflection is with what it mirrors.
	readonly untinted?: true
	readonly bitmap: BitmapLike
	// With LayerPlan.atlas: where its pixels are in `bitmap`, a page its other layers share (transferred once; closing
	// it again is a no-op).
	readonly atlas?: { readonly x: number; readonly y: number; readonly width: number; readonly height: number }
	readonly x: number
	readonly y: number
	readonly width: number
	readonly height: number
	// A run of text's glyph box (slide px), without the effects the bounds above make room for.
	readonly frame?: { readonly x: number; readonly y: number; readonly width: number; readonly height: number }
}

export type SaveResult =
	| { readonly kind: "unchanged" }
	| {
			readonly kind: "written"
			readonly bytes: number
			readonly revision: number
			readonly notices: readonly PresentationNotice[]
			// Network bytes of the save: the package uploaded, and the copies a range-backed deck downloaded for it.
			readonly transfer?: { readonly uploaded: number; readonly downloaded: number }
	  }
	| { readonly kind: "refused"; readonly reason: PresentationRefusal }

// The drive file a save produced (the upload rotates the uuid).
export interface DriveFileRef {
	readonly uuid: string
	readonly name: string
}

export interface ConversionReport {
	readonly target: "pptx" | "odp"
	// Set when the copy's file extension is not the target's: a PresentationML copy that keeps a VBA project.
	readonly extension?: "pptm"
	readonly bytes: number
	// Losses by kind, with counts.
	readonly losses: readonly { readonly kind: string; readonly count: number; readonly slides?: readonly number[] }[]
}

// A picture's crop (1/100,000 of the box per edge) and adjustments, each absent when it has none, and its image's own
// size (any unit, for its proportions: Fill, Fit, an aspect-ratio crop), absent when its header states none.
export interface PictureFormat {
	readonly crop?: EdgeFractions
	readonly adjust?: PictureAdjust
	readonly size?: { readonly width: number; readonly height: number }
}

export interface PresentationSessionApi {
	// prompts: the editor's view of an editable deck: empty placeholders carry their prompt (SlideLayer.prompt) in the
	// open's prompt strings. Nothing else asks for them.
	render(refs: readonly SlideRef[], options?: { readonly scale?: number; readonly prompts?: boolean }): Promise<readonly SlideRender[]>
	// Answers through "thumbs" events.
	thumbnails(refs: readonly SlideRef[], widthPx: number): Promise<void>
	textSeed(shape: ShapeRef): Promise<TextSeed>
	layoutText(
		shape: ShapeRef,
		body: TextBody,
		caretHint?: number,
		// Where a cross-origin isolated page reads the answer inside its next frame (textMailbox.ts); the answer is
		// posted as well.
		mailbox?: TextMailboxTicket
	): Promise<{ readonly page: TextPage; readonly layout: TransferableTextLayout; readonly revision: number }>
	// `open`: the body open in the text editor view, reseeded in the answer when the command or step touches it.
	// `group`: consecutive commands of one group join one undo step, their ops redone as one batch. A command never joins
	// across the saved state or a save in flight, nor over any other step now on top (an edit in between, or an undo or
	// redo that leaves another step on top): it starts a new step of the group, answered `group: "started"` (a joining one
	// `"joined"`). The group is one undo step only while exactly its first command that changed the deck answered
	// "started". One that would take the group's step past the history's byte budget is taken back and refused "tooLarge"
	// (or, when taking it back fails, kept as a step of its own and refused "failed"). A grouped refusal carries the
	// history's revision: the group's step is on top, for one undo to take the group back, only when the group is one step
	// and that revision equals the one its last command answering `group` answered. A refusal before any command changed
	// the deck, or with any other revision, leaves no group step on top to undo (one undo would take back an earlier,
	// unrelated step).
	command(op: DeckOp, open?: ShapeRef, group?: string): Promise<CommandResult>
	// What a Cut or Copy takes (nothing changes; a cut's delete is a command of its own).
	clip(request: ClipRequest): Promise<ClipResult>
	// The bytes of parts a clip of this deck names (core/presentation/edit/clip.ts clipPartNames), for a paste into another.
	clipParts(names: readonly string[]): Promise<ClipPartsResult>
	// Slides of this deck as a save writes a copy of each, for a paste into another (pptx). `designs`: their masters too
	// (true), or the masters listed (a cut's, with no slides), for a paste that keeps the source formatting.
	clipSlides(slides: readonly SlideRef[], designs?: boolean | readonly SlideRef[]): Promise<ClipSlidesResult>
	// `top`: only while the step on top in the undo's turn is that one (the "changed" event's `step`); refused "stale"
	// otherwise, with nothing undone.
	undo(open?: ShapeRef, top?: number): Promise<CommandResult>
	redo(open?: ShapeRef): Promise<CommandResult>
	// Takes back the step whose command answered `revision`, while it is still the last thing done (saves aside): the
	// deck and the history as they were before it, its discarded redo branch back, no redo step left. Refused "stale"
	// otherwise (anything done, undone or redone since). The notes pane's notes started and left with nothing typed.
	retract(revision: number): Promise<CommandResult>
	// PRESENTATION_FIND_INTS per match. A slide that cannot be read is passed over; refused when none can be.
	find(query: string, options?: FindOptions): Promise<Int32Array>
	// The text of slides `from` to `to` (indices in the deck, inclusive), at most `maxChars` characters of it. Reads
	// slides as find does: no edit state starts. A slide that cannot be read is marked; refused when none can be.
	text(from: number, to: number, maxChars: number): Promise<SlideTexts>
	// Every slide's title and body placeholder for the Outline view, read as find reads slides. `known`: the slide
	// revisions the caller holds; a slide still parsed at that revision, or let go of since (no edit touched it), answers
	// `unchanged`, one that cannot be read `unreadable`; refused when none can be.
	outlineText(known?: ReadonlyMap<SlideRef, number>): Promise<readonly OutlineSlideText[]>
	media(part: string, port: PortLike): Promise<PortStreamMeta | MediaRefusal>
	// Registers a medium for media.insert (InsertedMedia without poster or duration: the page probes those).
	registerMedia(source: MediaInsertSource): Promise<InsertedMedia | MediaRefusal>
	// A picture's bytes for the SVG painter (a part name, or "inserted:<id>" for an image an op inserted); null when
	// the package has none.
	image(part: string): Promise<{ readonly bytes: Uint8Array; readonly type: string } | null>
	// Shaded meshes (a render's, sent back) rasterised together at `scale` px per local unit within `maxPixels`, and
	// encoded: a PNG as a Blob with its extent in the meshes' local units. null when the raster is refused (the page
	// shows the meshes' mean colour).
	shade(meshes: readonly ShadedMesh[], scale: number, maxPixels: number): Promise<ShadedPng | null>
	// A SmartArt layout (with a style and colours) laid out over sample text, for the gallery and the switch-layout
	// previews.
	smartArtPreview(
		layout: SmartArtDefRef,
		options: {
			readonly style?: SmartArtDefRef
			readonly colors?: SmartArtDefRef
			readonly widthPx: number
			readonly sample?: readonly string[]
		}
	): Promise<BitmapLike>
	// A diagram's nodes as the text pane lists them, the definitions it names and those the deck embeds.
	smartArtInfo(target: ShapeRef): Promise<SmartArtInfo>
	// A diagram on the slide itself as one group of the shapes it is drawn with (Convert to Shapes), its group and
	// shapes named `names.group` and `names.shape` with a number: what a paste in its place reads.
	smartArtShapes(target: ShapeRef, names: { readonly group: string; readonly shape: string }): Promise<SmartArtShapes>
	// A chart frame's chart for the Chart tab (info null when the chart does not read) and, with `workbook`, its data
	// as a workbook for Edit Data (kind "xls": an embedded .xls the first Edit Data turns into an .xlsx part).
	chartData(target: ShapeRef, options?: { readonly workbook?: boolean }): Promise<ChartData>
	// A picture's crop and adjustments as an edit of it starts from (the Picture tab's Crop and Corrections dialogs).
	pictureFormat(target: ShapeRef): Promise<PictureFormat>
	// A shape's outline as it resolves (its own, its placeholder chain's, a plain shape's rectangle); null for a shape
	// with none (a picture, a group, a frame) or one this build cannot read. What Edit Points starts from.
	shapeGeometry(target: ShapeRef): Promise<Geometry | null>
	timegraph(slide: SlideRef): Promise<CompiledTimegraph>
	layers(slide: SlideRef, widthPx: number, plan: LayerPlan): Promise<readonly ShowLayer[]>
	// Writes to the save port (pull protocol, ≤ 1 MiB chunks, ≤ 4 in flight).
	save(options: { readonly reason: "user" | "auto"; readonly port: PortLike }): Promise<SaveResult>
	// revision: the SaveResult's; answers whether edits made during the save keep the deck dirty.
	commitSaved(options: {
		readonly file: DriveFileRef
		readonly port: PortLike
		readonly size: number
		readonly revision: number
	}): Promise<{ readonly dirty: boolean }>
	// Encrypt with Password: the deck's saves sealed under `password` from the next one on (a PresentationML deck as
	// Agile, an OpenDocument one per entry with AES-256-CBC), or without one (null). The deck reads dirty until a save
	// writes it, even with no edit. Refused for a deck saved only as a copy (PowerPoint 97–2003) or view-only.
	setPassword(password: string | null): Promise<SetPasswordResult>
	// Serves a jobs worker on `port` (exports and conversions read the unsaved session through it). Answered only once
	// the port is no longer served (the job has read all it needs), so never awaited before the job runs; rejects when
	// the deck closes or its worker dies first.
	jobsPort(port: PortLike): Promise<void>
	// Streams a fresh package of the session's state to `port`.
	freshParts(target: "pptx" | "odp", port: PortLike): Promise<ConversionReport>
	// A slide's notes body and comments for the review panes (core/presentation/comments.ts); `comments: false` (the
	// notes pane): the slide's comments are neither read nor kept, and `comments` is empty.
	review(slide: SlideRef, options?: { readonly comments?: boolean }): Promise<SlideReview>
	// The slide's own objects for the Selection Pane: hidden ones included, groups with their members, back to front.
	outline(slide: SlideRef): Promise<SlideOutline>
	// Check Accessibility over the whole deck (core/presentation/accessibility.ts): objects without alternative text,
	// slides without or with the same title, hard-to-read text and titles not read first.
	accessibility(): Promise<AccessibilityReport>
	// The slide's notes page as a print or an export lays it out (core/presentation/pages.ts): its notes slide (or the
	// notes master's art) rendered at the deck's notes size, and where the slide shows on it.
	notesPage(slide: SlideRef): Promise<NotesPageExport>
	// Handout page `pageNumber` (from 1)'s handout master as a print or an export draws it under the page's slides
	// (core/presentation/pages.ts), rendered at the deck's notes size; null for a deck without one.
	handoutMaster(pageNumber: number): Promise<HandoutMasterExport | null>
	// The deck's embedded objects that hold a file to hand out (core/opc embeddedObjects), from the package as last
	// opened or saved; empty for a deck without one (OpenDocument).
	embeddedObjects(): Promise<readonly EmbeddedObject[]>
	// The file one of those parts holds, its bytes its own (transferred); null when the part holds none.
	embeddedFile(part: string): Promise<EmbeddedFile | null>
	// The slides and their own top-level shapes as a macro run reads them (MacroDeckSlideInfo); `known` as outlineText's.
	// With `only`, just that slide (none when the deck no longer has it), for a read after an op that changed one slide.
	macroDeck(known?: ReadonlyMap<SlideRef, number>, only?: SlideRef): Promise<readonly MacroDeckSlideInfo[]>
	// A shape's text body as the model holds it, for a macro's text edit to build the new body from; null when it has no
	// text frame.
	macroText(shape: ShapeRef): Promise<TextBody | null>
	// A password-encrypted OpenDocument deck's decrypted package (its bytes its own, transferred), for its macros to be
	// read from; null for any other deck, whose stored file holds them readable.
	macroPackage(): Promise<{ readonly bytes: Uint8Array } | null>
	// Drops the session's password and caches.
	close(): void
}

export type PresentationMethod = Exclude<keyof PresentationSessionApi, "close">

export const PRESENTATION_METHODS: readonly PresentationMethod[] = [
	"render",
	"thumbnails",
	"textSeed",
	"layoutText",
	"command",
	"clip",
	"clipParts",
	"clipSlides",
	"undo",
	"redo",
	"retract",
	"find",
	"text",
	"outlineText",
	"media",
	"registerMedia",
	"image",
	"shade",
	"smartArtPreview",
	"smartArtInfo",
	"smartArtShapes",
	"chartData",
	"pictureFormat",
	"shapeGeometry",
	"timegraph",
	"layers",
	"save",
	"commitSaved",
	"setPassword",
	"jobsPort",
	"freshParts",
	"review",
	"outline",
	"accessibility",
	"notesPage",
	"handoutMaster",
	"embeddedObjects",
	"embeddedFile",
	"macroDeck",
	"macroText",
	"macroPackage"
]

export type PresentationArgs<M extends PresentationMethod> = Parameters<PresentationSessionApi[M]>

export type PresentationValue<M extends PresentationMethod> = Awaited<ReturnType<PresentationSessionApi[M]>>

export interface PresentationOpenOptions {
	readonly format: Format
	readonly fileName: string
	// Slides rendered first (the window around the slide the page shows), then the rest in order.
	readonly window?: { readonly from: number; readonly count: number }
	readonly viewOnly?: boolean
	// The editor's empty-placeholder prompts in the page's locale: the open window streams with them, and render()
	// adds them when asked (an editable deck only).
	readonly prompts?: PlaceholderPrompts
	// What charts show where the file names nothing (unnamed series, automatic titles) in the page's locale; English
	// without it.
	readonly chartText?: ChartText
}

export type PresentationCall = {
	readonly [M in PresentationMethod]: {
		readonly t: "call"
		readonly s: number
		readonly id: number
		readonly method: M
		readonly args: PresentationArgs<M>
	}
}[PresentationMethod]

export type ToPresentationWorker =
	| { readonly t: "open"; readonly s: number; readonly source: SourceSpec; readonly options: PresentationOpenOptions }
	| { readonly t: "abortOpen"; readonly s: number }
	// The password of an encrypted deck (answered by "opened" or an "error" event with wrongPassword); it stays in
	// the worker's session.
	| { readonly t: "unlock"; readonly s: number; readonly password: string }
	| PresentationCall
	| { readonly t: "abort"; readonly s: number; readonly id: number }
	| { readonly t: "dispose"; readonly s: number }

export type PresentationResult = {
	readonly [M in PresentationMethod]: {
		readonly t: "result"
		readonly s: number
		readonly id: number
		readonly method: M
		readonly value: PresentationValue<M>
	}
}[PresentationMethod]

export type FromPresentationWorker =
	| { readonly t: "event"; readonly s: number; readonly event: PresentationEvent }
	| PresentationResult
	| { readonly t: "refused"; readonly s: number; readonly id: number; readonly reason: PresentationRefusal; readonly message: string }

// What posting `message` transfers, by message, method and event: never a model value (see the header).
export function transferablesOf(message: ToPresentationWorker | FromPresentationWorker): unknown[] {
	const into = new Set<unknown>()

	switch (message.t) {
		case "open":
			if (message.source.kind === "bytes") addView(message.source.bytes, into)
			else addPort(message.source.port, into)
			break
		case "call":
			callTransferables(message, into)
			break
		case "result":
			resultTransferables(message, into)
			break
		case "event":
			if (message.event.type === "slides") for (const render of message.event.renders) renderTransferables(render, into)
			else if (message.event.type === "thumbs") for (const item of message.event.items) addBitmap(item.bitmap, into)
			break
		default:
			break
	}

	return [...into]
}

function callTransferables(call: PresentationCall, into: Set<unknown>): void {
	switch (call.method) {
		case "media":
			addPort(call.args[1], into)
			return
		case "registerMedia":
			if (call.args[0].kind === "range") addPort(call.args[0].port, into)
			return
		case "save":
		case "commitSaved":
			addPort(call.args[0].port, into)
			return
		case "jobsPort":
			addPort(call.args[0], into)
			return
		case "freshParts":
			addPort(call.args[1], into)
			return
		case "command":
			addOpBytes(call.args[0], into)
			return
		default:
			return
	}
}

function resultTransferables(result: PresentationResult, into: Set<unknown>): void {
	switch (result.method) {
		case "render":
			for (const render of result.value) renderTransferables(render, into)
			return
		case "notesPage":
			renderTransferables(result.value.page.render, into)
			return
		case "handoutMaster":
			if (result.value !== null) renderTransferables(result.value.page.render, into)
			return
		case "textSeed":
		case "layoutText":
			presentationTransferables(result.value.page, into)
			presentationTransferables(result.value.layout, into)
			return
		case "command":
		case "undo":
		case "redo":
		case "retract":
			if (result.value.ok && result.value.seed !== undefined) {
				presentationTransferables(result.value.seed.page, into)
				presentationTransferables(result.value.seed.layout, into)
			}

			return
		case "find":
			addView(result.value, into)
			return
		// Made for the answer: a shape clip's markup and owned parts, the parts' bytes (held ones copied first).
		case "clip":
			if (result.value.ok && result.value.clip.kind === "shapes") {
				for (const shape of result.value.clip.shapes)
					if (shape.raw !== undefined && shape.shape === undefined) addView(shape.raw, into)
				// The parts copied objects own, read or copied for the answer.
				for (const relationship of result.value.clip.relationships)
					for (const part of relationship.tree ?? []) addView(part.bytes, into)
			}
			return
		case "clipParts":
			if (result.value.ok) for (const part of result.value.parts) addView(part.bytes, into)
			return
		case "image":
			if (result.value !== null) addView(result.value.bytes, into)
			return
		case "embeddedFile":
		case "macroPackage":
			if (result.value !== null) addView(result.value.bytes, into)
			return
		case "layers":
			for (const layer of result.value) addBitmap(layer.bitmap, into)
			return
		case "smartArtPreview":
			addBitmap(result.value, into)
			return
		case "smartArtShapes":
			if (result.value.shape.raw !== undefined) addView(result.value.shape.raw, into)
			return
		default:
			return
	}
}

// A render's drawing and text data (made for this message, so the worker gives it up).
function renderTransferables(render: SlideRender, into: Set<unknown>): void {
	presentationTransferables(render.background, into)

	for (const layer of render.layers) {
		presentationTransferables(layer.drawing, into)

		if (layer.prompt !== undefined) presentationTransferables(layer.prompt, into)

		if (layer.text !== undefined) presentationTransferables(layer.text, into)
	}
}

// The inserted bytes an op carries (a batch's, at any depth): the page no longer needs them once sent.
function addOpBytes(op: DeckOp, into: Set<unknown>): void {
	if (op.family === "batch") for (const each of op.ops) addOpBytes(each, into)
	else if (op.family === "picture" && (op.kind === "insert" || op.kind === "replace")) addView(op.image.bytes, into)
	else if (op.family === "media" && (op.kind === "insert" || op.kind === "insertNarration") && op.media.poster !== undefined)
		addView(op.media.poster.bytes, into)
	else if (op.family === "media" && op.kind === "setPoster") addView(op.poster.bytes, into)
	else if (op.family === "chart" && op.kind === "setWorkbook") addView(op.workbook, into)
}

function addView(view: ArrayBufferView, into: Set<unknown>): void {
	const buffer = view.buffer

	// Only a view owning its whole buffer: transferring a shared buffer would detach its other views.
	if (buffer instanceof ArrayBuffer && buffer.byteLength === view.byteLength) into.add(buffer)
}

function addPort(port: PortLike, into: Set<unknown>): void {
	if (PORT === undefined || port instanceof PORT) into.add(port)
}

function addBitmap(bitmap: BitmapLike, into: Set<unknown>): void {
	if (BITMAP !== undefined && bitmap instanceof BITMAP) into.add(bitmap)
}

// The output arrays of an output subtree (drawing data, a text page or layout): the buffers of its typed arrays
// (each owns its whole buffer), its ports and its bitmaps, walking plain objects and arrays at most MAX_DEPTH levels
// down. Only for values made for the message.
export function presentationTransferables(value: unknown, into: Set<unknown> = new Set(), depth = 0): unknown[] {
	collect(value, into, depth)

	return [...into]
}

function constructorOf(name: string): (abstract new (...args: never[]) => unknown) | undefined {
	const found: unknown = Reflect.get(globalThis, name)

	return typeof found === "function" ? (found as abstract new (...args: never[]) => unknown) : undefined
}

const PORT = constructorOf("MessagePort")
const BITMAP = constructorOf("ImageBitmap")
const MAX_DEPTH = 12

function collect(value: unknown, into: Set<unknown>, depth: number): void {
	if (depth > MAX_DEPTH || typeof value !== "object" || value === null) return

	if (ArrayBuffer.isView(value)) {
		const buffer = value.buffer

		if (buffer instanceof ArrayBuffer && buffer.byteLength === value.byteLength) into.add(buffer)

		return
	}

	if ((PORT !== undefined && value instanceof PORT) || (BITMAP !== undefined && value instanceof BITMAP)) {
		into.add(value)

		return
	}

	if (Array.isArray(value)) {
		for (const item of value) collect(item, into, depth + 1)

		return
	}

	if (value instanceof Map || value instanceof Set || value instanceof ArrayBuffer) return

	for (const item of Object.values(value)) collect(item, into, depth + 1)
}
