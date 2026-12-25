import {
	PATH_CLOSE,
	PATH_CUBIC,
	PATH_LINE,
	PATH_MOVE,
	type Action,
	type CustomPath,
	type Deck,
	type FillProps,
	type LineProps,
	type ShapeNode,
	type SlideRef,
	type TableCell,
	type TableModel,
	type TextBody,
	type Xfrm
} from "../../model"
import type { MathRun } from "../../math"
import type { DeckOp, InsertedImage } from "../ops"
import { EMU_PER_PX } from "../../../drawingml/reader"
import { EMU_PER_INCH } from "./design"

// Inserting objects as PowerPoint's Insert tab does: a preset shape, a text box, a picture and a table, each one op
// (one history step) whose new shape the worker gives an id (0 asks for one). Boxes are slide EMU; with none given,
// the object takes PowerPoint's default size centred on the slide. A pptx shape takes the theme through the default
// shape style (p:style: line accent1 shaded, fill accent1, font lt1, as PowerPoint writes a new shape); ODP has no
// shape styles, so an ODP shape carries the same look as colours (ODF graphic properties take sRGB only).

// PowerPoint's size for a shape or text box inserted with a click (no drag): 1 in square; a text box one line high.
const DEFAULT_SHAPE = EMU_PER_INCH
const TEXT_BOX_HEIGHT = 369_332
// A new table's row height (0.4 in) and its width share of the slide.
export const TABLE_ROW_HEIGHT = 370_840
const TABLE_WIDTH_SHARE = 0.8
// A picture takes its own size at 96 dpi, held to this share of the slide.
const PICTURE_SHARE = 0.9

// PowerPoint's default table style (Medium Style 2 – Accent 1) and flags.
export const DEFAULT_TABLE_STYLE = "{5C22544A-7EE6-4342-B048-85BDC9FD1C3A}"

// The Office theme's accent 1 and its 50% shade, and the band tints of Medium Style 2 (ODP only).
const ODP_ACCENT = "4472C4"
const ODP_ACCENT_SHADE = "2F528F"
const ODP_BAND = ["CFD5EA", "E9EBF5"] as const

// The shapes the gallery offers, in PowerPoint's gallery order by group: preset shapes (ECMA-376 Part 1 §20.1.10.56
// ST_ShapeType) by name, and the lines with arrowheads by their own names (galleryPresetOf gives their preset).
// Curve, Freeform and Scribble are drawing tools (insertFreeformOp), not presets.
export const SHAPE_GALLERY = {
	lines: [
		"line",
		"lineArrow",
		"lineDoubleArrow",
		"bentConnector3",
		"elbowArrow",
		"elbowDoubleArrow",
		"curvedConnector3",
		"curvedArrow",
		"curvedDoubleArrow"
	],
	rectangles: [
		"rect",
		"roundRect",
		"snip1Rect",
		"snip2SameRect",
		"snip2DiagRect",
		"snipRoundRect",
		"round1Rect",
		"round2SameRect",
		"round2DiagRect"
	],
	basic: [
		"ellipse",
		"triangle",
		"rtTriangle",
		"parallelogram",
		"trapezoid",
		"diamond",
		"pentagon",
		"hexagon",
		"heptagon",
		"octagon",
		"decagon",
		"dodecagon",
		"pie",
		"chord",
		"teardrop",
		"frame",
		"halfFrame",
		"corner",
		"diagStripe",
		"plus",
		"plaque",
		"can",
		"cube",
		"bevel",
		"donut",
		"noSmoking",
		"blockArc",
		"foldedCorner",
		"smileyFace",
		"heart",
		"lightningBolt",
		"sun",
		"moon",
		"cloud",
		"arc",
		"bracketPair",
		"bracePair",
		"leftBracket",
		"rightBracket",
		"leftBrace",
		"rightBrace"
	],
	arrows: [
		"rightArrow",
		"leftArrow",
		"upArrow",
		"downArrow",
		"leftRightArrow",
		"upDownArrow",
		"quadArrow",
		"leftRightUpArrow",
		"bentArrow",
		"uturnArrow",
		"leftUpArrow",
		"bentUpArrow",
		"curvedRightArrow",
		"curvedLeftArrow",
		"curvedUpArrow",
		"curvedDownArrow",
		"stripedRightArrow",
		"notchedRightArrow",
		"homePlate",
		"chevron",
		"rightArrowCallout",
		"downArrowCallout",
		"leftArrowCallout",
		"upArrowCallout",
		"leftRightArrowCallout",
		"quadArrowCallout",
		"circularArrow"
	],
	equation: ["mathPlus", "mathMinus", "mathMultiply", "mathDivide", "mathEqual", "mathNotEqual"],
	flowchart: [
		"flowChartProcess",
		"flowChartAlternateProcess",
		"flowChartDecision",
		"flowChartInputOutput",
		"flowChartPredefinedProcess",
		"flowChartInternalStorage",
		"flowChartDocument",
		"flowChartMultidocument",
		"flowChartTerminator",
		"flowChartPreparation",
		"flowChartManualInput",
		"flowChartManualOperation",
		"flowChartConnector",
		"flowChartOffpageConnector",
		"flowChartPunchedCard",
		"flowChartPunchedTape",
		"flowChartSummingJunction",
		"flowChartOr",
		"flowChartCollate",
		"flowChartSort",
		"flowChartExtract",
		"flowChartMerge",
		"flowChartOnlineStorage",
		"flowChartDelay",
		"flowChartMagneticTape",
		"flowChartMagneticDisk",
		"flowChartMagneticDrum",
		"flowChartDisplay"
	],
	stars: [
		"irregularSeal1",
		"irregularSeal2",
		"star4",
		"star5",
		"star6",
		"star7",
		"star8",
		"star10",
		"star12",
		"star16",
		"star24",
		"star32",
		"ribbon2",
		"ribbon",
		"ellipseRibbon2",
		"ellipseRibbon",
		"verticalScroll",
		"horizontalScroll",
		"wave",
		"doubleWave"
	],
	callouts: [
		"wedgeRectCallout",
		"wedgeRoundRectCallout",
		"wedgeEllipseCallout",
		"cloudCallout",
		"borderCallout1",
		"borderCallout2",
		"borderCallout3",
		"accentCallout1",
		"accentCallout2",
		"accentCallout3",
		"callout1",
		"callout2",
		"callout3",
		"accentBorderCallout1",
		"accentBorderCallout2",
		"accentBorderCallout3"
	],
	actionButtons: [
		"actionButtonBackPrevious",
		"actionButtonForwardNext",
		"actionButtonBeginning",
		"actionButtonEnd",
		"actionButtonHome",
		"actionButtonInformation",
		"actionButtonReturn",
		"actionButtonMovie",
		"actionButtonDocument",
		"actionButtonSound",
		"actionButtonHelp",
		"actionButtonBlank"
	]
} as const

export type ShapeGalleryGroup = keyof typeof SHAPE_GALLERY
export type GalleryPreset = (typeof SHAPE_GALLERY)[ShapeGalleryGroup][number]

// The new shape's name, numbered after it, as PowerPoint names it.
const PRESET_NAMES: Readonly<Record<GalleryPreset, string>> = {
	line: "Straight Connector",
	lineArrow: "Straight Arrow Connector",
	lineDoubleArrow: "Straight Arrow Connector",
	bentConnector3: "Connector: Elbow",
	elbowArrow: "Connector: Elbow",
	elbowDoubleArrow: "Connector: Elbow",
	curvedConnector3: "Connector: Curved",
	curvedArrow: "Connector: Curved",
	curvedDoubleArrow: "Connector: Curved",
	rect: "Rectangle",
	roundRect: "Rectangle: Rounded Corners",
	snip1Rect: "Rectangle: Single Corner Snipped",
	snip2SameRect: "Rectangle: Top Corners Snipped",
	snip2DiagRect: "Rectangle: Diagonal Corners Snipped",
	snipRoundRect: "Rectangle: Top Corners One Rounded and One Snipped",
	round1Rect: "Rectangle: Single Corner Rounded",
	round2SameRect: "Rectangle: Top Corners Rounded",
	round2DiagRect: "Rectangle: Diagonal Corners Rounded",
	ellipse: "Oval",
	triangle: "Isosceles Triangle",
	rtTriangle: "Right Triangle",
	parallelogram: "Parallelogram",
	trapezoid: "Trapezoid",
	diamond: "Diamond",
	pentagon: "Pentagon",
	hexagon: "Hexagon",
	heptagon: "Heptagon",
	octagon: "Octagon",
	decagon: "Decagon",
	dodecagon: "Dodecagon",
	pie: "Partial Circle",
	chord: "Chord",
	teardrop: "Teardrop",
	frame: "Frame",
	halfFrame: "Half Frame",
	corner: "L-Shape",
	diagStripe: "Diagonal Stripe",
	plus: "Cross",
	plaque: "Plaque",
	can: "Cylinder",
	cube: "Cube",
	bevel: "Rectangle: Beveled",
	donut: "Circle: Hollow",
	noSmoking: '"No" Symbol',
	blockArc: "Block Arc",
	foldedCorner: "Rectangle: Folded Corner",
	smileyFace: "Smiley Face",
	heart: "Heart",
	lightningBolt: "Lightning Bolt",
	sun: "Sun",
	moon: "Moon",
	cloud: "Cloud",
	arc: "Arc",
	bracketPair: "Double Bracket",
	bracePair: "Double Brace",
	leftBracket: "Left Bracket",
	rightBracket: "Right Bracket",
	leftBrace: "Left Brace",
	rightBrace: "Right Brace",
	rightArrow: "Arrow: Right",
	leftArrow: "Arrow: Left",
	upArrow: "Arrow: Up",
	downArrow: "Arrow: Down",
	leftRightArrow: "Arrow: Left-Right",
	upDownArrow: "Arrow: Up-Down",
	quadArrow: "Arrow: Quad",
	leftRightUpArrow: "Arrow: Left-Right-Up",
	bentArrow: "Arrow: Bent",
	uturnArrow: "Arrow: U-Turn",
	leftUpArrow: "Arrow: Left-Up",
	bentUpArrow: "Arrow: Bent-Up",
	curvedRightArrow: "Arrow: Curved Right",
	curvedLeftArrow: "Arrow: Curved Left",
	curvedUpArrow: "Arrow: Curved Up",
	curvedDownArrow: "Arrow: Curved Down",
	stripedRightArrow: "Arrow: Striped Right",
	notchedRightArrow: "Arrow: Notched Right",
	homePlate: "Arrow: Pentagon",
	chevron: "Arrow: Chevron",
	rightArrowCallout: "Callout: Right Arrow",
	downArrowCallout: "Callout: Down Arrow",
	leftArrowCallout: "Callout: Left Arrow",
	upArrowCallout: "Callout: Up Arrow",
	leftRightArrowCallout: "Callout: Left-Right Arrow",
	quadArrowCallout: "Callout: Quad Arrow",
	circularArrow: "Arrow: Circular",
	mathPlus: "Plus Sign",
	mathMinus: "Minus Sign",
	mathMultiply: "Multiplication Sign",
	mathDivide: "Division Sign",
	mathEqual: "Equals",
	mathNotEqual: "Not Equal",
	flowChartProcess: "Flowchart: Process",
	flowChartAlternateProcess: "Flowchart: Alternate Process",
	flowChartDecision: "Flowchart: Decision",
	flowChartInputOutput: "Flowchart: Data",
	flowChartPredefinedProcess: "Flowchart: Predefined Process",
	flowChartInternalStorage: "Flowchart: Internal Storage",
	flowChartDocument: "Flowchart: Document",
	flowChartMultidocument: "Flowchart: Multidocument",
	flowChartTerminator: "Flowchart: Terminator",
	flowChartPreparation: "Flowchart: Preparation",
	flowChartManualInput: "Flowchart: Manual Input",
	flowChartManualOperation: "Flowchart: Manual Operation",
	flowChartConnector: "Flowchart: Connector",
	flowChartOffpageConnector: "Flowchart: Off-page Connector",
	flowChartPunchedCard: "Flowchart: Card",
	flowChartPunchedTape: "Flowchart: Punched Tape",
	flowChartSummingJunction: "Flowchart: Summing Junction",
	flowChartOr: "Flowchart: Or",
	flowChartCollate: "Flowchart: Collate",
	flowChartSort: "Flowchart: Sort",
	flowChartExtract: "Flowchart: Extract",
	flowChartMerge: "Flowchart: Merge",
	flowChartOnlineStorage: "Flowchart: Stored Data",
	flowChartDelay: "Flowchart: Delay",
	flowChartMagneticTape: "Flowchart: Sequential Access Storage",
	flowChartMagneticDisk: "Flowchart: Magnetic Disk",
	flowChartMagneticDrum: "Flowchart: Direct Access Storage",
	flowChartDisplay: "Flowchart: Display",
	irregularSeal1: "Explosion: 8 Points",
	irregularSeal2: "Explosion: 14 Points",
	star4: "Star: 4 Points",
	star5: "Star: 5 Points",
	star6: "Star: 6 Points",
	star7: "Star: 7 Points",
	star8: "Star: 8 Points",
	star10: "Star: 10 Points",
	star12: "Star: 12 Points",
	star16: "Star: 16 Points",
	star24: "Star: 24 Points",
	star32: "Star: 32 Points",
	ribbon2: "Ribbon: Tilted Up",
	ribbon: "Ribbon: Tilted Down",
	ellipseRibbon2: "Ribbon: Curved and Tilted Up",
	ellipseRibbon: "Ribbon: Curved and Tilted Down",
	verticalScroll: "Scroll: Vertical",
	horizontalScroll: "Scroll: Horizontal",
	wave: "Wave",
	doubleWave: "Double Wave",
	wedgeRectCallout: "Speech Bubble: Rectangle",
	wedgeRoundRectCallout: "Speech Bubble: Rectangle with Corners Rounded",
	wedgeEllipseCallout: "Speech Bubble: Oval",
	cloudCallout: "Thought Bubble: Cloud",
	borderCallout1: "Callout: Line",
	borderCallout2: "Callout: Bent Line",
	borderCallout3: "Callout: Double Bent Line",
	accentCallout1: "Callout: Line with Accent Bar",
	accentCallout2: "Callout: Bent Line with Accent Bar",
	accentCallout3: "Callout: Double Bent Line with Accent Bar",
	callout1: "Callout: Line with No Border",
	callout2: "Callout: Bent Line with No Border",
	callout3: "Callout: Double Bent Line with No Border",
	accentBorderCallout1: "Callout: Line with Border and Accent Bar",
	accentBorderCallout2: "Callout: Bent Line with Border and Accent Bar",
	accentBorderCallout3: "Callout: Double Bent Line with Border and Accent Bar",
	actionButtonBackPrevious: "Action Button: Go Back or Previous",
	actionButtonForwardNext: "Action Button: Go Forward or Next",
	actionButtonBeginning: "Action Button: Go to Beginning",
	actionButtonEnd: "Action Button: Go to End",
	actionButtonHome: "Action Button: Go Home",
	actionButtonInformation: "Action Button: Get Information",
	actionButtonReturn: "Action Button: Go Back",
	actionButtonMovie: "Action Button: Video",
	actionButtonDocument: "Action Button: Document",
	actionButtonSound: "Action Button: Sound",
	actionButtonHelp: "Action Button: Help",
	actionButtonBlank: "Action Button: Blank"
}

// Lines drawn with arrowheads: the preset each is (a straight one is PowerPoint's straightConnector1 in pptx, ODF's
// line in ODP) and which of its ends carry one.
const ARROWED: Readonly<Partial<Record<GalleryPreset, { readonly preset: string; readonly both: boolean }>>> = {
	lineArrow: { preset: "straightConnector1", both: false },
	lineDoubleArrow: { preset: "straightConnector1", both: true },
	elbowArrow: { preset: "bentConnector3", both: false },
	elbowDoubleArrow: { preset: "bentConnector3", both: true },
	curvedArrow: { preset: "curvedConnector3", both: false },
	curvedDoubleArrow: { preset: "curvedConnector3", both: true }
}

// PowerPoint's arrowhead on a new line: a medium triangle.
const ARROW_HEAD = { type: "triangle", w: "med", len: "med" } as const

// The gallery's connectors: drawn between two ends (p:cxnSp), their ends glued to the shapes they are dragged onto.
const CONNECTORS: ReadonlySet<GalleryPreset> = new Set<GalleryPreset>(SHAPE_GALLERY.lines)

// The click action an action button gets on insert, as PowerPoint gives it; the others act on nothing until one is set.
const BUTTON_JUMPS: Readonly<Partial<Record<GalleryPreset, Extract<Action, { kind: "internal" }>["jump"]>>> = {
	actionButtonBackPrevious: "previous",
	actionButtonForwardNext: "next",
	actionButtonBeginning: "first",
	actionButtonEnd: "last",
	actionButtonHome: "first",
	actionButtonReturn: "lastViewed"
}

// The ST_ShapeType a gallery entry inserts in a deck of `format`.
export function galleryPresetOf(item: GalleryPreset, format: Deck["format"]): string {
	const arrowed = ARROWED[item]

	if (arrowed === undefined) return item

	return format === "odp" && arrowed.preset === "straightConnector1" ? "line" : arrowed.preset
}

// The arrowheads of a gallery line: at its end (tail), and at its start (head) on a double arrow.
export function galleryLineEnds(item: GalleryPreset): { readonly head: boolean; readonly tail: boolean } {
	const arrowed = ARROWED[item]

	return { head: arrowed?.both === true, tail: arrowed !== undefined }
}

// What an insert needs of the deck (the page knows it from OpenInfo): its slide size and format.
export type InsertDeck = Pick<Deck, "size" | "format">

// The next cNvPr id of a slide from the ids the page knows (its render's layers): what the worker would give.
export function nextShapeIdOf(ids: Iterable<number>): number {
	let max = 1

	for (const id of ids) if (id > max) max = id

	return max + 1
}

function centred(deck: InsertDeck, cx: number, cy: number): Xfrm {
	return {
		x: Math.round((deck.size.cx - cx) / 2),
		y: Math.round((deck.size.cy - cy) / 2),
		cx: Math.round(cx),
		cy: Math.round(cy),
		rot: 0,
		flipH: false,
		flipV: false
	}
}

function srgb(rgb: string): FillProps {
	return { kind: "solid", color: { kind: "srgb", rgb } }
}

function emptyText(body: Partial<TextBody["bodyPr"]>, endRPr?: TextBody["paragraphs"][number]["endRPr"]): TextBody {
	return { bodyPr: body, paragraphs: [{ pPr: {}, runs: [], ...(endRPr === undefined ? {} : { endRPr }) }] }
}

// The look of a new shape: in pptx the theme's default shape style (a line's: its line only), in ODP that look as
// colours (ODF has no shape styles).
function newShapeLook(odp: boolean, line: boolean, ln?: Pick<LineProps, "head" | "tail">): Pick<ShapeNode, "props" | "style"> {
	if (odp)
		return {
			props: line
				? { ln: { w: 9525, fill: srgb(ODP_ACCENT), ...ln } satisfies LineProps }
				: { fill: srgb(ODP_ACCENT), ln: { w: 12_700, fill: srgb(ODP_ACCENT_SHADE) } satisfies LineProps }
		}

	return {
		props: ln === undefined ? {} : { ln },
		style: line
			? {
					ln: { idx: 1, color: { kind: "scheme", slot: "accent1" } },
					fill: { idx: 0, color: { kind: "scheme", slot: "accent1" } },
					effect: { idx: 0, color: { kind: "scheme", slot: "accent1" } },
					font: { idx: "minor", color: { kind: "scheme", slot: "tx1" } }
				}
			: {
					ln: { idx: 2, color: { kind: "scheme", slot: "accent1", mods: [{ name: "shade", value: 50_000 }] } },
					fill: { idx: 1, color: { kind: "scheme", slot: "accent1" } },
					effect: { idx: 0, color: { kind: "scheme", slot: "accent1" } },
					font: { idx: "minor", color: { kind: "scheme", slot: "lt1" } }
				}
	}
}

function shapeName(name: string, id: number): string {
	return `${name} ${String(Math.max(1, id - 1))}`
}

// A gallery shape: `box` where dragged, else 1 in square centred (a line runs across it). A line with arrowheads
// carries them as its line ends; an action button that moves through the show gets PowerPoint's click action.
export function insertShapeOp(deck: InsertDeck, slide: SlideRef, preset: GalleryPreset, id: number, box?: Xfrm): DeckOp {
	const xfrm = box ?? centred(deck, DEFAULT_SHAPE, DEFAULT_SHAPE)
	const line = CONNECTORS.has(preset)
	const odp = deck.format === "odp"
	const ends = galleryLineEnds(preset)
	const look = newShapeLook(odp, line, ends.tail ? { tail: ARROW_HEAD, ...(ends.head ? { head: ARROW_HEAD } : {}) } : undefined)
	const jump = BUTTON_JUMPS[preset]
	const shape: ShapeNode = {
		id,
		name: shapeName(PRESET_NAMES[preset], id),
		hidden: false,
		kind: line ? "cxnSp" : "sp",
		xfrm,
		...look,
		props: { geometry: { kind: "preset", preset: galleryPresetOf(preset, deck.format), guides: [] }, ...look.props },
		...(jump === undefined ? {} : { actions: { click: { kind: "internal", jump } } }),
		...(line ? {} : { text: emptyText({ anchor: "ctr" }, odp ? { fill: srgb("FFFFFF") } : undefined) })
	}

	return { family: "shape", kind: "insert", slide, shape }
}

// The drawing tools of the gallery's Lines: a path of curves through clicked points, one of straight segments and
// freehand runs, and one freehand stroke.
export type FreeformTool = "curve" | "freeform" | "scribble"

export const FREEFORM_TOOLS: readonly FreeformTool[] = ["curve", "freeform", "scribble"]

// A drawn path's points, as slide fractions (x of the width, y of the height, from the slide's top left): anchors,
// per segment whether it is a cubic and its control points c1x c1y c2x c2y, and whether it closes.
export interface DrawnPath {
	readonly xs: ArrayLike<number>
	readonly ys: ArrayLike<number>
	readonly curves: ArrayLike<number>
	readonly controls: ArrayLike<number>
	readonly closed: boolean
}

// Bézier extremes of one cubic coordinate (where its derivative is zero, inside (0, 1)) into `out`.
export function cubicExtremes(p0: number, p1: number, p2: number, p3: number, out: number[]): void {
	const a = -p0 + 3 * p1 - 3 * p2 + p3
	const b = 2 * (p0 - 2 * p1 + p2)
	const c = p1 - p0
	const at = (t: number): void => {
		if (t > 0 && t < 1) {
			const u = 1 - t

			out.push(u * u * u * p0 + 3 * u * u * t * p1 + 3 * u * t * t * p2 + t * t * t * p3)
		}
	}

	// Quadratic but for the coordinates' own rounding: dividing by that noise loses the extreme.
	if (Math.abs(a) <= 1e-9 * (Math.abs(b) + Math.abs(c))) {
		if (Math.abs(b) > 1e-12) at(-c / b)

		return
	}

	const disc = b * b - 4 * a * c

	if (disc < 0) return

	const root = Math.sqrt(disc)

	at((-b + root) / (2 * a))
	at((-b - root) / (2 * a))
}

// A drawn path as a freeform shape (a:custGeom, §20.1.9.8): its box the path's extent on the slide, its one path in
// that box's EMU. Closed, it is filled like any new shape; open, the path is a line only (fill="none"), as a drawn
// stroke is. Undefined for a path of fewer than two points.
export function insertFreeformOp(deck: InsertDeck, slide: SlideRef, tool: FreeformTool, drawn: DrawnPath, id: number): DeckOp | undefined {
	const n = drawn.xs.length

	if (n < 2) return undefined

	const segments = drawn.closed ? n : n - 1
	const xs: number[] = []
	const ys: number[] = []

	for (let k = 0; k < n; k++) {
		xs.push((drawn.xs[k] ?? 0) * deck.size.cx)
		ys.push((drawn.ys[k] ?? 0) * deck.size.cy)
	}

	const controls: number[] = []

	for (let s = 0; s < segments * 4; s += 2) {
		controls.push((drawn.controls[s] ?? 0) * deck.size.cx, (drawn.controls[s + 1] ?? 0) * deck.size.cy)
	}

	// The extent: anchors and each curve's extremes.
	const extentX = [...xs]
	const extentY = [...ys]

	for (let s = 0; s < segments; s++) {
		if (drawn.curves[s] !== 1) continue

		const to = (s + 1) % n

		cubicExtremes(xs[s] ?? 0, controls[s * 4] ?? 0, controls[s * 4 + 2] ?? 0, xs[to] ?? 0, extentX)
		cubicExtremes(ys[s] ?? 0, controls[s * 4 + 1] ?? 0, controls[s * 4 + 3] ?? 0, ys[to] ?? 0, extentY)
	}

	const left = Math.round(Math.min(...extentX))
	const top = Math.round(Math.min(...extentY))
	const w = Math.max(1, Math.round(Math.max(...extentX)) - left)
	const h = Math.max(1, Math.round(Math.max(...extentY)) - top)
	const commands = new Uint8Array(1 + segments + (drawn.closed ? 1 : 0))
	const coords: number[] = [Math.round((xs[0] ?? 0) - left), Math.round((ys[0] ?? 0) - top)]
	let c = 0

	commands[c++] = PATH_MOVE

	for (let s = 0; s < segments; s++) {
		const to = (s + 1) % n

		if (drawn.curves[s] === 1) {
			commands[c++] = PATH_CUBIC

			for (let k = 0; k < 4; k += 2)
				coords.push(Math.round((controls[s * 4 + k] ?? 0) - left), Math.round((controls[s * 4 + k + 1] ?? 0) - top))
		} else commands[c++] = PATH_LINE

		coords.push(Math.round((xs[to] ?? 0) - left), Math.round((ys[to] ?? 0) - top))
	}

	if (drawn.closed) commands[c] = PATH_CLOSE

	const odp = deck.format === "odp"
	const look = newShapeLook(odp, false)
	const path: CustomPath = {
		w,
		h,
		fill: drawn.closed ? "norm" : "none",
		stroke: true,
		extrusionOk: false,
		commands,
		coords: Float64Array.from(coords)
	}
	const shape: ShapeNode = {
		id,
		name: shapeName(tool === "scribble" ? "Freeform: Scribble" : "Freeform: Shape", id),
		hidden: false,
		kind: "sp",
		xfrm: { x: left, y: top, cx: w, cy: h, rot: 0, flipH: false, flipV: false },
		...look,
		props: { geometry: { kind: "custom", guides: [], paths: [path] }, ...look.props },
		text: emptyText({ anchor: "ctr" }, odp ? { fill: srgb("FFFFFF") } : undefined)
	}

	return { family: "shape", kind: "insert", slide, shape }
}

// A text box: `box` where dragged (its width wraps the text), else one line high at PowerPoint's default width,
// centred; it grows with its text (spAutoFit).
export function insertTextBoxOp(deck: InsertDeck, slide: SlideRef, id: number, box?: Xfrm): DeckOp {
	const xfrm = box ?? centred(deck, Math.min(deck.size.cx, 2_743_200), TEXT_BOX_HEIGHT)
	const shape: ShapeNode = {
		id,
		name: `TextBox ${String(Math.max(1, id - 1))}`,
		hidden: false,
		kind: "sp",
		txBox: true,
		xfrm,
		props: { geometry: { kind: "preset", preset: "rect", guides: [] }, ...(deck.format === "odp" ? { fill: "none", ln: "none" } : {}) },
		text: emptyText({ wrap: true, autofit: "shape" })
	}

	return { family: "shape", kind: "insert", slide, shape }
}

// An equation in a text box of its own, as PowerPoint's Insert Equation makes one where no text is being edited:
// the text box's size and place, the equation its one paragraph (a line of its own, centred).
export function insertEquationOp(deck: InsertDeck, slide: SlideRef, id: number, equation: MathRun, box?: Xfrm): DeckOp {
	const op = insertTextBoxOp(deck, slide, id, box)

	if (op.family !== "shape" || op.kind !== "insert") return op

	const shape: ShapeNode = {
		...op.shape,
		text: { bodyPr: { wrap: true, autofit: "shape" }, paragraphs: [{ pPr: { algn: "ctr" }, runs: [equation] }] }
	}

	return { ...op, shape }
}

// The box a picture takes: its pixels at 96 dpi, scaled down to fit the slide (keeping its proportions), centred.
export function pictureBox(deck: InsertDeck, width: number, height: number): Xfrm {
	let cx = width * EMU_PER_PX
	let cy = height * EMU_PER_PX
	const scale = Math.min(1, (deck.size.cx * PICTURE_SHARE) / cx, (deck.size.cy * PICTURE_SHARE) / cy)

	cx *= scale
	cy *= scale

	return centred(deck, Math.max(1, cx), Math.max(1, cy))
}

// `altText` is alternative text the user typed; none leaves the picture without it (the Alt Text dialog shows it as
// missing), never the picked file's name.
export function insertPictureOp(deck: InsertDeck, slide: SlideRef, image: InsertedImage, id: number, altText?: string, box?: Xfrm): DeckOp {
	const shape: ShapeNode = {
		id,
		name: `Picture ${String(Math.max(1, id - 1))}`,
		hidden: false,
		kind: "pic",
		xfrm: box ?? pictureBox(deck, image.width, image.height),
		...(altText === undefined || altText === "" ? {} : { alt: { descr: altText } })
	}

	return { family: "picture", kind: "insert", slide, shape, image }
}

// An ODP cell of the Medium Style 2 look, as properties: the header row accent with white bold text, the body rows
// banded in its tints, white borders.
function odpCell(row: number): TableCell {
	const header = row === 0
	const border: LineProps = { w: 12_700, fill: srgb("FFFFFF") }

	return {
		text: emptyText({}, header ? { b: true, fill: srgb("FFFFFF") } : undefined),
		props: {
			fill: srgb(header ? ODP_ACCENT : (ODP_BAND[(row - 1) % 2] as string)),
			borders: { l: border, r: border, t: border, b: border }
		}
	}
}

// A rows × cols table: 80% of the slide's width in equal columns, 0.4 in rows, centred; PowerPoint's default style
// and flags in pptx, the same look as cell properties in ODP.
export function newTable(deck: InsertDeck, rows: number, cols: number): TableModel {
	const width = Math.round((deck.size.cx * TABLE_WIDTH_SHARE) / cols)
	const odp = deck.format === "odp"

	return {
		grid: Array.from({ length: cols }, () => width),
		rows: Array.from({ length: rows }, (_, r) => ({
			h: TABLE_ROW_HEIGHT,
			cells: Array.from({ length: cols }, () => (odp ? odpCell(r) : { text: emptyText({}) }))
		})),
		...(odp ? {} : { styleId: DEFAULT_TABLE_STYLE }),
		flags: { firstRow: true, lastRow: false, firstCol: false, lastCol: false, bandRow: true, bandCol: false }
	}
}

export const MAX_INSERT_ROWS = 75
export const MAX_INSERT_COLS = 75

export function insertTableOp(deck: InsertDeck, slide: SlideRef, rows: number, cols: number, id: number): DeckOp | undefined {
	if (!Number.isInteger(rows) || !Number.isInteger(cols) || rows < 1 || cols < 1 || rows > MAX_INSERT_ROWS || cols > MAX_INSERT_COLS)
		return undefined

	const table = newTable(deck, rows, cols)
	const cx = table.grid.reduce((sum, width) => sum + width, 0)
	const box = centred(deck, cx, rows * TABLE_ROW_HEIGHT)
	const shape: ShapeNode = {
		id,
		name: `Table ${String(Math.max(1, id - 1))}`,
		hidden: false,
		kind: "frame",
		// One taller than the slide runs off its bottom, the header row kept on it.
		xfrm: { ...box, y: Math.max(0, box.y) },
		frame: { kind: "table", table }
	}

	return { family: "shape", kind: "insert", slide, shape }
}
