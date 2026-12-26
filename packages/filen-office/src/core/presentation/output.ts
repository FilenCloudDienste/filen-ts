import type { DrawingData, Paint, Rgba, Stroke } from "../drawingml/index"
import type { DecorationValue, DocxLinkTarget, DocxPageData, DocxTextStyle } from "../docx/layout/index"
import type { MediaTiming } from "../anim/media"
import type { MathElement } from "../math/index"
import type { MediaPlayback } from "./edit/ops"
import type {
	Action,
	Geometry,
	LockReason,
	ParaProps,
	PlaceholderType,
	PresetGeometry,
	RunProps,
	ShapeConnection,
	ShapeLocks,
	ShapeNode,
	ShapeRef,
	SlideRef,
	TableModel,
	TextBody,
	Xfrm
} from "./model"

// What the presentation engine hands a painter: plain data (numbers, strings, typed arrays) that crosses a worker
// boundary by structured clone with its typed arrays transferred, never copied. The text and drawing data are the
// docx engine's own page and drawing data (core/docx/layout/pageData.ts, core/drawingml/data.ts), so paintPage, paintDrawing, DocxPagePainter and
// paintDrawingPdf draw them unchanged.

// An effect on text or a shape as drawn: colours resolved, sizes in px.
export type RenderEffect =
	| {
			readonly kind: "outerShadow" | "innerShadow"
			readonly color: Rgba
			readonly blur: number
			readonly dx: number
			readonly dy: number
			readonly sx: number
			readonly sy: number
	  }
	| { readonly kind: "glow"; readonly color: Rgba; readonly radius: number }
	| { readonly kind: "softEdge"; readonly radius: number }
	| { readonly kind: "blur"; readonly radius: number }
	| {
			readonly kind: "reflection"
			readonly blur: number
			readonly startAlpha: number
			readonly endAlpha: number
			readonly endPos: number
			readonly distance: number
			readonly direction: number
	  }

export type RenderEffects = readonly RenderEffect[]

// One text body laid out: a complete page (its size is the body's box, its graphic arrays empty, its objects the
// picture bullets) with the tables its styles index (DocxTextStyle.paint → paints, .outline → strokes, .effects →
// textEffects; a stroke's `paint` indexes paints too).
export interface TextPage {
	readonly page: DocxPageData
	readonly styles: readonly DocxTextStyle[]
	readonly paints: readonly Paint[]
	readonly strokes: readonly Stroke[]
	readonly textEffects: readonly RenderEffects[]
	readonly decorations: readonly DecorationValue[]
	readonly links: readonly DocxLinkTarget[]
	// The pictures the page's picture-bullet objects (text/page.ts PICTURE_BULLET_OBJECT) show, by object id: part
	// names (an inserted image's "inserted:<id>"); absent when it has none.
	readonly images?: readonly string[]
	// The equations the page's math objects (text/page.ts MATH_OBJECT) show, by object id; absent when it has none.
	readonly maths?: readonly TextMath[]
	readonly markers?: Int32Array
}

// An equation of a text page: its tree, its font size (px), its colour (six hex digits, "" for none drawn), and
// whether it stands on a line of its own (display layout).
export interface TextMath {
	readonly tree: MathElement
	readonly size: number
	readonly color: string
	readonly display: boolean
}

// A TextLayout (core/text/displayList.ts) with the StyleTable rows HitTester reads, as typed arrays the page
// rebuilds a hit tester from (caret and selection on the main thread over the worker's layout).
export interface TransferableTextLayout {
	readonly lineCount: number
	readonly fragmentCount: number
	readonly decorationCount: number
	readonly lineFloats: Float32Array
	readonly lineInts: Int32Array
	readonly fragmentFloats: Float32Array
	readonly fragmentInts: Int32Array
	readonly decorationFloats: Float32Array
	readonly decorationInts: Int32Array
	readonly styleCount: number
	// Per style, TEXT_STYLE_INTS ints: font key, small-caps font key, caps.
	readonly styleInts: Int32Array
	// Per style, TEXT_STYLE_FLOATS floats: letter spacing, horizontal scale, em, ascent, descent.
	readonly styleFloats: Float64Array
	// Per font key, the CSS font the main thread measures prefixes with (the faces of the "fonts" event).
	readonly fonts: readonly string[]
	// Per paragraph source, its text (line and fragment offsets index it).
	readonly texts: readonly string[]
	// Per paragraph, the length of the generated marker (bullet or number and its tab) its text starts with.
	readonly prefixes?: Int32Array
	// Per paragraph p, its model runs' end offsets in texts[p] are runEnds[runStarts[p] .. runStarts[p + 1]).
	readonly runStarts?: Int32Array
	readonly runEnds?: Int32Array
	// Per font key, 1 when the font is measured with kerning.
	readonly kerning?: Uint8Array
}

// A table area's text layout as SlideLayer.table.cellText packs it: the anchor's index, and the direction's (tcPr@vert,
// ECMA-376 §21.1.3.17: horizontal, turned 90° or 270°; any other kind is "other").
export const CELL_ANCHORS = ["t", "ctr", "b"] as const
export const CELL_DIRECTIONS = ["horz", "vert", "vert270", "other"] as const

export function cellTextCode(anchor: "t" | "ctr" | "b", vert: string | undefined): number {
	const direction = vert === undefined || vert === "horz" ? 0 : vert === "vert" ? 1 : vert === "vert270" ? 2 : 3

	return CELL_ANCHORS.indexOf(anchor) | (direction << 2)
}

export function cellTextOf(code: number): {
	readonly anchor: (typeof CELL_ANCHORS)[number]
	readonly direction: (typeof CELL_DIRECTIONS)[number]
} {
	return { anchor: CELL_ANCHORS[code & 3] ?? "t", direction: CELL_DIRECTIONS[(code >> 2) & 3] ?? "horz" }
}

export const TEXT_STYLE_INTS = 3
export const TextStyleInt = { FONT: 0, SMALL_FONT: 1, CAPS: 2 } as const
export const TEXT_STYLE_FLOATS = 5
export const TextStyleFloat = { LETTER_SPACING: 0, SCALE_X: 1, EM: 2, ASCENT: 3, DESCENT: 4 } as const

// What a layer is, for painting order, selection and the show.
export type LayerRole =
	| "master"
	| "layout"
	| "placeholder"
	| "shape"
	| "picture"
	| "table"
	| "chart"
	| "smartart"
	| "media"
	| "ole"
	| "ink"
	| "group"

// The text body a slide's top-level shape holds (SlideLayer.box.body).
export type ShapeBodyKind = "placeholder" | "textBox" | "shape" | "table"

// A medium a layer plays: a picture shape with a:videoFile/a:audioFile (p14:media), an ODP draw:plugin frame.
export interface SlideMediaInfo {
	readonly kind: "audio" | "video"
	// The package part, or "inserted:<id>" for a medium inserted since the last save; served by media(part, port).
	// Absent for linked media.
	readonly part?: string
	// A linked target: never fetched (an http(s) link is offered to open).
	readonly external?: string
	readonly contentType: string
	readonly size?: number
	// Its playback options from the slide's timing (core/presentation/edit/apply/media.ts mediaPlayback): what the
	// Video/Audio tabs show checked and what the player applies (volume, mute, loop).
	readonly playback?: MediaPlayback
	// Its trim, fade and bookmarks (p14:media): what the player cuts, fades and fires bookmark triggers by.
	readonly timing?: MediaTiming
	// Its bookmarks an animation's trigger names on the slide (they cannot be removed while it does).
	readonly triggered?: readonly string[]
}

// A shape's actions as the page may show and activate them (judged again on click, never on paint).
export interface ActionSummary {
	readonly click?: Action
	readonly hover?: Action
}

// Where a click acts as a shape of a group (the group itself, or a member however deep) or as ink: the shape's own box, px
// under `matrix`, which places it on the slide.
export interface ClickArea {
	readonly id: number
	readonly alt?: string
	// Absent on a shape whose click only starts animations.
	readonly click?: Action
	// What the shape plays, when it is a medium.
	readonly media?: SlideMediaInfo
	readonly width: number
	readonly height: number
	readonly matrix: readonly number[]
	// The layer that carries the area draws the shape (or a part of the group). Absent: it draws among its siblings, and
	// nothing tells whether it shows.
	readonly drawn?: true
	// The group's own, drawn on several layers: what each of them draws (the layers' own data).
	readonly parts?: readonly LayerPart[]
}

export type LayerPart = Pick<SlideLayer, "drawing" | "text">

// A member of one of the slide's groups, however deep: what selecting, moving and entering it inside its group start
// from (PowerPoint's click into a group). `own`: its box in its group's child space, as the model holds it (a member
// group's with its child space); `xfrm`: that box as it shows on the slide (EMU), through every enclosing group
// (groupSpace.ts shownThrough). `locks`, `line` and `body` as on SlideLayer.box; `lock`: the reason the editor may not
// change it (its own, else its group's); `members`: a member group's.
export interface GroupMember {
	readonly id: number
	readonly role: LayerRole
	readonly own: Xfrm
	readonly xfrm: Xfrm
	readonly alt?: ShapeNode["alt"]
	readonly locks?: ShapeLocks
	readonly line?: true
	// The box's `path`, in EMU of `xfrm` (the editor's renders of a slide).
	readonly path?: readonly number[]
	// An ODF connector's route of its own (the box's `route`).
	readonly route?: Geometry
	// The box's `adjust`.
	readonly adjust?: PresetGeometry
	readonly body?: ShapeBodyKind
	readonly lock?: LockReason
	readonly media?: SlideMediaInfo
	readonly members?: readonly GroupMember[]
}

export interface SlideLayer {
	// The shape the layer draws, named in the node that owns it: a layout's or master's shape drawn on a slide names
	// that layout or master (never the slide, whose own shapes may repeat its ids).
	readonly shape: ShapeRef
	readonly drawing: DrawingData
	readonly text?: TextPage
	// An empty placeholder's prompt, laid out in its text box (`textMatrix`): only in the editor's renders (render's
	// `prompts` option), and only the editor's painter draws it.
	readonly prompt?: TextPage
	// Slide px: a b c d e f, placing the layer's drawing on the slide.
	readonly matrix: readonly number[]
	// TextPage px → slide px: the text box (geometry text rectangle minus insets, turned for vert/vert270); absent =
	// `matrix`. A slide's top-level shape that can hold text has it even with no text to paint (the editor enters it).
	readonly textMatrix?: readonly number[]
	// a:bodyPr vertOverflow (clip, ellipsis) and horzOverflow (clip): the text (and prompt) is clipped to this rectangle,
	// x0 y0 x1 y1 in TextPage px under `textMatrix` (an axis left to overflow reaches far past the box). Absent: none.
	readonly textClip?: readonly [number, number, number, number]
	// Shape effects drawn around the drawing (glow, soft edge, reflection…).
	readonly effects?: RenderEffects
	// The shape draws no fill, line or picture: its effects are drawn on its text instead (PowerPoint).
	readonly effectsOnText?: true
	// Only the outer effects of the drawing's nested elements are drawn (shadows, glows, reflections), never its items:
	// effects cast across a cut, from items the layers after it draw. It has no text, effects, alt or actions.
	readonly effectsOnly?: true
	readonly role: LayerRole
	readonly alt?: string
	readonly actions?: ActionSummary
	// On the layers of a group with a clickable shape or a medium, and of clickable ink drawn from its fallback picture
	// (its layer is the slide's size): the click areas of the shapes each draws, back to front (a group's own on the
	// first). They stand for `actions` and `media`, whose box is the layer's; read through clickLayers.
	readonly clicks?: readonly ClickArea[]
	// On clickLayers' layer of a group drawn on several layers: all it shows, where `drawing` and `text` are the first's.
	readonly parts?: readonly LayerPart[]
	// Paragraph or character runs of the text the timing animates on their own.
	readonly subLayers?: readonly { readonly target: "para" | "char"; readonly range: readonly [number, number] }[]
	readonly lock?: LockReason
	// What the layer plays, when it is a medium. A medium in a group is on its click area (`clicks`).
	readonly media?: SlideMediaInfo
	// A group's: the roles of the graphic frames and media among its members however deep, drawn on this layer or on
	// their own (what flipping the group would mirror).
	readonly holds?: readonly LayerRole[]
	// The slide's own top-level shape this layer draws (absent on master and layout layers): its id (a group's for a
	// layer of one of its children), its box as the model resolves it (EMU; a placeholder's inherited box when it has
	// none of its own) and its alt text. What the editor's selection and arrange commands start from.
	// `locks`: the file's own locks; `line`: drawn from the box's top-left to its bottom-right corner (flips swap the
	// ends), a connector or a line preset: the editor drags its two ends, not its box. `body`: the text body the shape
	// holds, absent for one with none (a picture, a group, a chart, a connector): a placeholder's or text box's (a
	// click puts the caret in), another shape's (a click selects it, typing adds text), a table's (one per cell).
	readonly box?: {
		readonly id: number
		readonly xfrm: Xfrm
		readonly alt?: ShapeNode["alt"]
		readonly locks?: ShapeLocks
		readonly line?: true
		// A line whose stroke is not the segment between its ends (an elbow or curved connector): the stroke as a
		// polyline, x y pairs in EMU of the box before its turn and flips (a NaN pair between subpaths). What a click
		// on the line is tested against.
		readonly path?: readonly number[]
		// An ODF connector's route of its own (svg:d; the editor's renders of a slide): its ends need not be its box's
		// corners, and dragging one re-routes it.
		readonly route?: Geometry
		// A connector's glued ends ({} when neither is); absent on any other shape (a line preset cannot be glued).
		readonly connection?: ShapeConnection
		// The connection sites a connector's end glues to (the editor's renders of a slide, a preset shape's):
		// x y pairs in EMU of the box before its turn and flips, in its geometry's a:cxnLst order.
		readonly sites?: readonly number[]
		// A preset outline with adjust handles (ECMA-376 Part 1 §20.1.9.1; the editor's renders of a slide): its preset
		// and the a:avLst values it overrides, where the handles sit and what a drag of one writes.
		readonly adjust?: PresetGeometry
		readonly body?: ShapeBodyKind
		// A group's shown members, back to front (one hidden or without a box of its own is not drawn).
		readonly members?: readonly GroupMember[]
		// The shape is a placeholder: its type and index (what the Slide Master view's layout commands read).
		readonly placeholder?: { readonly type: PlaceholderType; readonly idx: number }
	}
	// On a table frame's base layer: its structure as drawn, for picking cells and building the table commands on the
	// page. Column and row edges in px of the layer's matrix space (rows grown to their text), and the merged areas:
	// row, col, rows, cols per origin cell, row-major; `textBoxes` each area's text box (x, y, width, height: the cell
	// less its margins), where the editor places a cell's body; `margins` each area's left, top, right and bottom
	// margins (px); `cellText` each area's text layout: its anchor (CELL_ANCHORS index) in the low two bits, its
	// direction (CELL_DIRECTIONS index) above them; the table's style id and its style options.
	readonly table?: {
		readonly columnEdges: readonly number[]
		readonly rowEdges: readonly number[]
		readonly areas: Int32Array
		readonly textBoxes: Float64Array
		readonly margins: Float64Array
		readonly cellText: Uint8Array
		readonly styleId?: string
		readonly flags: TableModel["flags"]
	}
	// On a table cell's text layer: the cell (row, col) it draws.
	readonly cell?: readonly [number, number]
}

// What a click on a layer lands on, back to front: the layer itself, or a layer per click area, its shape's box, action
// and medium. One that is not `drawn` shows nothing, so nothing takes its siblings' paint for its own.
export function clickLayers(layer: SlideLayer): readonly SlideLayer[] {
	return layer.clicks === undefined
		? [layer]
		: layer.clicks.map(({ id, alt, click, media, width, height, matrix, drawn, parts }) => ({
				shape: { slide: layer.shape.slide, id },
				role: layer.role,
				drawing: { ...layer.drawing, ...(drawn === true ? {} : { itemCount: 0 }), width, height },
				matrix,
				...(drawn === true && layer.text !== undefined ? { text: layer.text } : {}),
				...(alt === undefined ? {} : { alt }),
				...(click === undefined ? {} : { actions: { click } }),
				...(media === undefined ? {} : { media }),
				...(parts === undefined ? {} : { parts }),
				...(layer.box === undefined ? {} : { box: layer.box })
			}))
}

export interface SlideRender {
	readonly ref: SlideRef
	readonly index: number
	readonly revision: number
	readonly hidden: boolean
	// The slide's layout (its parent), when it has one.
	readonly layout?: SlideRef
	// The slide hides its layout's and master's graphics (p:cSld/@showMasterSp="0"); absent when it shows them.
	readonly hidesMasterShapes?: true
	// Drawn over the deck's size (OpenInfo.size, EMU / 9525 px).
	readonly background: DrawingData
	readonly layers: readonly SlideLayer[]
	// The node's own top-level placeholders it does not draw (hidden, so no layer has their box): with the drawn
	// ones, what the Slide Master view's layout commands read. Absent when there are none.
	readonly hiddenPlaceholders?: readonly {
		readonly id: number
		readonly type: PlaceholderType
		readonly idx: number
		// It has no box, and neither has a placeholder it inherits from.
		readonly unplaced?: true
	}[]
	// On a layout: the types its Title and Footers commands make that its master gives no box. Absent when it gives all.
	readonly unplacedTypes?: readonly PlaceholderType[]
	readonly notesText: string
	// The notes as the presenter view shows them; absent when the notes hold no text.
	readonly notes?: readonly NotesParagraph[]
	readonly animated: boolean
}

// A run of speaker notes with the character formatting PowerPoint's notes pane and Presenter view keep. Font, size and
// colour are not carried: those views show neither. `text` holds a line break as "\n".
export interface NotesRun {
	readonly text: string
	readonly b?: true
	readonly i?: true
	readonly u?: true
	readonly strike?: true
	readonly script?: "sup" | "sub"
}

// A paragraph of speaker notes: its level (0-8), alignment (left when absent), its left margin and first-line indent
// in em of its own text size (so they scale with the size the presenter picks), and its bullet or number.
export interface NotesParagraph {
	readonly level: number
	readonly align?: "ctr" | "r" | "just"
	readonly rtl?: true
	readonly start: number
	readonly first: number
	readonly marker?: string
	readonly runs: readonly NotesRun[]
}

// The formatting the seed of a layout's or master's placeholder moved from one level of its list style onto the
// level's own paragraphs (pPr) and characters (rPr).
export interface LevelCarry {
	readonly pPr: Partial<ParaProps>
	readonly rPr: Partial<RunProps>
}

// What the text editor view starts from on entering a body: the body as the model holds it, the effective props
// per paragraph and run (inheritance applied, for the ribbon), and the worker's layout of it.
export interface TextSeed {
	readonly shape: ShapeRef
	readonly revision: number
	readonly body: TextBody
	// By level, what of the list style `body` carries on its text instead (a layout's or master's placeholder): a
	// paragraph changing level trades the one level's for the other's.
	readonly levels?: readonly (LevelCarry | undefined)[]
	readonly resolved: readonly { readonly pPr: ParaProps; readonly runs: readonly RunProps[] }[]
	// By level (0-8), the paragraph properties along the chain under `body` (its own list style included), without
	// any paragraph's own a:pPr: what a paragraph shows where it sets nothing itself.
	readonly chain: readonly ParaProps[]
	readonly page: TextPage
	readonly layout: TransferableTextLayout
	// The body's text matrix (SlideLayer.textMatrix): TextPage px → slide px.
	readonly matrix: readonly number[]
}
