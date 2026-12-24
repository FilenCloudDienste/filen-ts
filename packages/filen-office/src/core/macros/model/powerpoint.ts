import type { MacroBridgeClient } from "../bridge/client"
import type { MacroDeckBox, MacroDeckLayout, MacroDeckOp, MacroDeckShape, MacroDeckSlide, MacroRunInit } from "../bridge/protocol"
import type { MacroConstValue, MacroModuleCode } from "../lang/bytecode"
import { bindArgs, longArg, numberArg, required, textArg } from "../lang/builtins/convert"
import { notSupported, raise } from "../lang/errors"
import { arrayCost, type MacroLedger, objectCost, stringCost } from "../lang/ledger"
import {
	EMPTY,
	type MacroArgNames,
	type MacroEnumerator,
	type MacroNativeContext,
	type MacroNativeResult,
	type MacroObjectValue,
	type MacroValue,
	numberValue,
	stringValue
} from "../lang/variant"
import type { MacroNative } from "../lang/vm"
import { xmlCarries } from "../../presentation/edit/xmlText"
import { MACRO_HEAP_LIMITS } from "../limits"
import {
	booleanArg,
	colorArg,
	createMacroCommonNatives,
	emuToPoints,
	HOST_REFUSAL_ERROR,
	hostError,
	hostProtocolError,
	MACRO_APPLICATION_VERSION,
	MACRO_OPERATING_SYSTEM,
	MacroHostObject,
	noArgs,
	pointsToEmu
} from "./common"
import { MACRO_COMMON_INTRINSICS } from "./constants"

// The PowerPoint object model, in the sandbox. Application, Presentations, Presentation,
// Slides, SlideRange, Slide, SlideMaster, CustomLayouts, CustomLayout, Shapes, Shape, TextFrame, TextRange, Font and
// ColorFormat. Reads come from one `deck.list` snapshot per run; every change is one primitive MacroDeckOp sent at its
// statement in a `deck.apply`. The page builds the real DeckOps from those
// primitives, so nothing here can carry a link, a picture, media, OLE or markup: the members that would (ActionSettings,
// Hyperlink, AddPicture, AddMediaObject, AddOLEObject, Fill.UserPicture) are refused or not supported, and no op this
// file builds has a field for them.
//
// The snapshot:
// - It is read at the run's first access to the deck (the user may have edited the deck between runs) and held on the
//   heap ledger until the run ends.
// - A change that names what it changes (text, format, position, visibility, name, a delete) is applied to the
//   snapshot by the model once the page accepted it, then the boxes the page answers with: what else the change moved
//   or resized (a text box grows with its text, a connector follows its shape). A change that makes a slide or a shape
//   (Slides.Add, Slide.Duplicate, Shapes.AddTextbox) reads the deck again: the new object is the one id the snapshot
//   did not have. A reply that does not show exactly one new id is a protocol violation.
// - The id the page names a slide by is the session's own; Slide.SlideID and FindBySlideID use the presentation's
//   (that one too where the format has none). A slide its file does not name has PowerPoint's automatic name, made
//   from that id: "Slide1" for 256. It is never sent back.
// - Proxies hold ids only (slide id; slide and shape id) and look their object up at each use, so a proxy kept in a
//   module variable from an earlier run still finds its slide or shape when it is there, and raises "Object does not
//   exist" when it is gone.
//
// What deck.list is read as: slides in the deck's order, shapes in z-order (back first), positions and sizes in EMU,
// rotation in degrees, and a shape's text as PowerPoint's TextRange.Text writes it: paragraphs separated by "\r",
// a line break as "\v" (Chr(11)). Text a macro writes is normalized the same way (CR LF and LF become "\r").
//
// Documented deviations (each raises "Not supported in Filen" rather than doing something else, but where it says so):
// - Formatting is written, never read: Font.Bold, Size and Color (and Color.RGB) raise 438 when read, since the bridge
//   has no formatting read. Font formatting applies to a shape's whole text; Characters, Paragraphs, Words, Runs,
//   InsertAfter, InsertBefore, Find and Replace of a TextRange are not supported. Italic, Underline, Name and theme
//   colours are not supported, nor msoTriStateToggle.
// - Layouts are read, never changed: CustomLayouts lists the master's layouts with their names, and Slides.Add with a
//   PpSlideLayout takes the first layout of that type (else of the nearest type the master has; none raises "out of
//   range", where PowerPoint would add a layout). Slide.CustomLayout and Slide.Layout are not supported.
// - Slides cannot be renamed; Slide.SlideNumber is the slide's index (the deck's first slide number is not read).
// - Shape.LockAspectRatio is read from the file and can be set, for the rest of the run only: it is never saved.
// - Shapes.AddTextbox takes msoTextOrientationHorizontal or msoTextOrientationVertical only; other shapes cannot be
//   added. Shape.Type, ZOrder, groups, tables, charts, animations, slide shows, windows and selections are not
//   supported (error 438).

// ---------------------------------------------------------------------------------------------------------------
// Constants

// PowerPoint's run-time errors, as it raises them.
const PP_NOT_FOUND = -2_147_188_160
const PP_OUT_OF_RANGE = -2_147_024_809
const PP_GONE = -2_147_188_720
const PP_NO_TEXT = PP_OUT_OF_RANGE

const NOT_FOUND_MESSAGE = "The item was not found in the collection"
const OUT_OF_RANGE_MESSAGE = "The specified value is out of range"
const GONE_MESSAGE = "Object does not exist"
const NO_TEXT_MESSAGE = "The specified value is out of range: this shape has no text frame"
const STALE_MESSAGE = "This collection is from an earlier run of the macro; get it again"
const LIST_MESSAGE = "Invalid deck list reply"
const APPLY_MESSAGE = "Invalid deck change reply"

// Positions and sizes the model sends: EMU within a signed 32-bit integer (about ±169,000 points), sizes from 0.
const EMU_MIN = -2_147_483_648
const EMU_MAX = 2_147_483_647
// PowerPoint's font sizes (points) and longest shape name.
const MIN_FONT_SIZE = 1
const MAX_FONT_SIZE = 4000
const NAME_CHARS = 255
// A file name the page sends; a longer one is ignored.
const FILE_NAME_CHARS = 255
// The highest id a reply may carry: DrawingML ids are unsigned 32-bit. A macro reads one as a Long, wrapped to its
// signed value (idValue), and FindBySlideID unwraps the Long it is given (idArg), so every id round-trips.
const MAX_ID = 4_294_967_295
// A slide's automatic name counts from the id before the first a slide can have (p:sldId/@id starts at 256).
const SLIDE_NAME_BASE = 255
// PowerPoint keeps a rotation in 60000ths of a degree, from 0 up to a full turn.
const ROTATION_UNITS = 60_000
const FULL_TURN = 360 * ROTATION_UNITS

const CR = 13
const LF = 10
const TAB = 9
const VT = 11
const SPACE = 32
const DEL = 127

// MsoTriState as PowerPoint reads it back.
const MSO_TRUE = -1
const MSO_FALSE = 0
const MSO_TOGGLE = -3
const MSO_MIXED = -2

const ORIENTATION_HORIZONTAL = 1
const ORIENTATION_VERTICAL = 5

type Entry = readonly [name: string, value: number]

const POWERPOINT_LONG: readonly Entry[] = [
	// PpSlideLayout.
	["ppLayoutMixed", -2],
	["ppLayoutTitle", 1],
	["ppLayoutText", 2],
	["ppLayoutTwoColumnText", 3],
	["ppLayoutTable", 4],
	["ppLayoutTextAndChart", 5],
	["ppLayoutChartAndText", 6],
	["ppLayoutOrgchart", 7],
	["ppLayoutChart", 8],
	["ppLayoutTextAndClipart", 9],
	["ppLayoutClipartAndText", 10],
	["ppLayoutTitleOnly", 11],
	["ppLayoutBlank", 12],
	["ppLayoutObject", 16],
	["ppLayoutSectionHeader", 33],
	["ppLayoutComparison", 34],
	["ppLayoutContentWithCaption", 35],
	["ppLayoutPictureWithCaption", 36],
	["ppLayoutCustom", 32],
	["ppLayoutTextAndObject", 13],
	["ppLayoutObjectAndText", 14],
	["ppLayoutLargeObject", 15],
	["ppLayoutTextAndMediaClip", 17],
	["ppLayoutMediaClipAndText", 18],
	["ppLayoutObjectOverText", 19],
	["ppLayoutTextOverObject", 20],
	["ppLayoutTextAndTwoObjects", 21],
	["ppLayoutTwoObjectsAndText", 22],
	["ppLayoutTwoObjectsOverText", 23],
	["ppLayoutFourObjects", 24],
	["ppLayoutVerticalText", 25],
	["ppLayoutClipArtAndVerticalText", 26],
	["ppLayoutVerticalTitleAndText", 27],
	["ppLayoutVerticalTitleAndTextOverChart", 28],
	["ppLayoutTwoObjects", 29],
	["ppLayoutObjectAndTwoObjects", 30],
	["ppLayoutTwoObjectsAndObject", 31],
	// PpMouseActivation and PpActionType (ActionSettings is refused; listed so code naming them compiles).
	["ppMouseClick", 1],
	["ppMouseOver", 2],
	["ppActionNone", 0],
	["ppActionNextSlide", 1],
	["ppActionPreviousSlide", 2],
	["ppActionFirstSlide", 3],
	["ppActionLastSlide", 4],
	["ppActionLastSlideViewed", 5],
	["ppActionEndShow", 6],
	["ppActionHyperlink", 7],
	["ppActionRunMacro", 8],
	["ppActionRunProgram", 9],
	["ppActionNamedSlideShow", 10],
	["ppActionOLEVerb", 11],
	["ppActionPlay", 12]
]

// The PowerPoint host's intrinsics: the common ones (msoTrue, msoTextOrientationHorizontal…) and PowerPoint's.
export const MACRO_POWERPOINT_INTRINSICS: ReadonlyMap<string, MacroConstValue> = new Map<string, MacroConstValue>([
	...MACRO_COMMON_INTRINSICS,
	...POWERPOINT_LONG.map(([name, value]): [string, MacroConstValue] => [
		name.toLowerCase(),
		Object.freeze({ type: "number", value, numberType: "long" })
	])
])

// A PpSlideLayout's ST_SlideLayoutType (ECMA-376 §19.7.15), then the nearest type a current master has: Slides.Add
// takes the first layout of the first of them the master has.
const SLIDE_LAYOUT_TYPES: ReadonlyMap<number, readonly string[]> = new Map<number, readonly string[]>([
	[1, ["title"]],
	[2, ["tx", "obj"]],
	[3, ["twoColTx", "twoObj"]],
	[4, ["tbl", "obj"]],
	[5, ["txAndChart", "twoObj"]],
	[6, ["chartAndTx", "twoObj"]],
	[7, ["dgm", "obj"]],
	[8, ["chart", "obj"]],
	[9, ["txAndClipArt", "twoObj"]],
	[10, ["clipArtAndTx", "twoObj"]],
	[11, ["titleOnly"]],
	[12, ["blank"]],
	[13, ["txAndObj", "twoObj"]],
	[14, ["objAndTx", "twoObj"]],
	[15, ["objOnly", "obj"]],
	[16, ["obj"]],
	[17, ["txAndMedia", "twoObj"]],
	[18, ["mediaAndTx", "twoObj"]],
	[19, ["objOverTx", "obj"]],
	[20, ["txOverObj", "obj"]],
	[21, ["txAndTwoObj", "twoTxTwoObj"]],
	[22, ["twoObjAndTx", "twoTxTwoObj"]],
	[23, ["twoObjOverTx", "twoObj"]],
	[24, ["fourObj", "twoObj"]],
	[25, ["vertTx"]],
	[26, ["clipArtAndVertTx", "vertTx"]],
	[27, ["vertTitleAndTx"]],
	[28, ["vertTitleAndTxOverChart", "vertTitleAndTx"]],
	[29, ["twoObj"]],
	[30, ["objAndTwoObj", "twoObj"]],
	[31, ["twoObjAndObj", "twoObj"]],
	[32, ["cust"]],
	[33, ["secHead"]],
	[34, ["twoTxTwoObj"]],
	[35, ["objTx"]],
	[36, ["picTx"]]
])

// Members that would carry a link or a picture into the deck, by lower-case name: refused (Shape.ActionSettings
// writes, hyperlinks), counted for the post-run notice. Refused for reads too: nothing a macro learns from them is
// worth a path to writing one.
const LINK_MEMBERS: ReadonlySet<string> = new Set(["actionsettings", "hyperlink"])

// Shapes members that add a file's content (a picture, media, an OLE object) or a linked object: refused.
const SHAPES_REFUSED: ReadonlyMap<string, "files" | "com"> = new Map<string, "files" | "com">([
	["addpicture", "files"],
	["addpicture2", "files"],
	["addmediaobject", "files"],
	["addmediaobject2", "files"],
	["addmediaobjectfromembedtag", "files"],
	["addoleobject", "com"]
])

// Scope cuts with their names in the error.
const SHAPES_LATER: ReadonlyMap<string, string> = new Map([
	["addshape", "adding shapes other than text boxes"],
	["addline", "adding shapes other than text boxes"],
	["addconnector", "adding shapes other than text boxes"],
	["addcurve", "adding shapes other than text boxes"],
	["addpolyline", "adding shapes other than text boxes"],
	["addlabel", "adding shapes other than text boxes"],
	["addtable", "PowerPoint tables"],
	["addchart", "PowerPoint charts"],
	["addchart2", "PowerPoint charts"],
	["addsmartart", "SmartArt"],
	["addtexteffect", "WordArt"],
	["addtitle", "adding placeholders"],
	["addplaceholder", "adding placeholders"],
	["paste", "the clipboard"],
	["pastespecial", "the clipboard"],
	["range", "shape ranges"],
	["selectall", "selections"]
])

const SHAPE_LATER: ReadonlyMap<string, string> = new Map([
	["fill", "shape fills"],
	["line", "shape lines"],
	["textframe2", "TextFrame2"],
	["table", "PowerPoint tables"],
	["chart", "PowerPoint charts"],
	["groupitems", "groups"],
	["animationsettings", "animations"],
	["zorder", "z-order"],
	["type", "shape types"],
	["select", "selections"],
	["copy", "the clipboard"],
	["cut", "the clipboard"],
	["duplicate", "duplicating shapes"]
])

const TEXT_RANGE_LATER: ReadonlyMap<string, string> = new Map([
	["characters", "parts of a text"],
	["paragraphs", "parts of a text"],
	["words", "parts of a text"],
	["sentences", "parts of a text"],
	["lines", "parts of a text"],
	["runs", "parts of a text"],
	["insertafter", "parts of a text"],
	["insertbefore", "parts of a text"],
	["find", "finding text"],
	["replace", "replacing text"],
	["paragraphformat", "paragraph formatting"]
])

// ---------------------------------------------------------------------------------------------------------------
// Snapshot

interface DeckShape {
	readonly id: number
	name: string
	readonly kind: string
	x: number
	y: number
	width: number
	height: number
	rotation: number
	visible: boolean
	text: string | undefined
	lockAspect: boolean
}

interface DeckSlide {
	readonly id: number
	// The presentation's own id.
	readonly slideId: number
	name: string
	// 0-based position in the deck.
	index: number
	readonly shapes: DeckShape[]
	readonly byId: Map<number, DeckShape>
}

interface Deck {
	readonly slides: DeckSlide[]
	readonly byId: Map<number, DeckSlide>
	// The master's layouts, in the order slide.add indexes them.
	readonly layouts: readonly MacroDeckLayout[]
}

type DeckBoxPatch = Partial<Pick<DeckShape, "x" | "y" | "width" | "height" | "rotation">>

function placeShape(shape: DeckShape, patch: DeckBoxPatch): void {
	shape.x = patch.x ?? shape.x
	shape.y = patch.y ?? shape.y
	shape.width = patch.width ?? shape.width
	shape.height = patch.height ?? shape.height
	shape.rotation = patch.rotation ?? shape.rotation
}

// The aspect locks of `from`'s shapes, as the run left them, on the same shapes of `to`.
function keepLocks(from: DeckSlide, to: DeckSlide): void {
	for (const shape of to.shapes) {
		shape.lockAspect = from.byId.get(shape.id)?.lockAspect ?? shape.lockAspect
	}
}

function layoutsBytes(layouts: readonly MacroDeckLayout[]): number {
	let bytes = arrayCost(layouts.length)

	for (const layout of layouts) {
		bytes += objectCost(2) + stringCost(layout.type.length) + stringCost(layout.name.length)
	}

	return bytes
}

function shapeBytes(shape: DeckShape): number {
	return (
		objectCost(11) +
		stringCost(shape.name.length) +
		stringCost(shape.kind.length) +
		(shape.text === undefined ? 0 : stringCost(shape.text.length))
	)
}

function slideBytes(slide: DeckSlide): number {
	let bytes = objectCost(6) + stringCost(slide.name.length) + arrayCost(slide.shapes.length)

	for (const shape of slide.shapes) {
		bytes += shapeBytes(shape)
	}

	return bytes
}

function isId(value: unknown): value is number {
	return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= MAX_ID
}

function isString(value: unknown): value is string {
	return typeof value === "string" && value.length <= MACRO_HEAP_LIMITS.stringChars
}

function isNumber(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value)
}

// A deck.list reply as fresh objects: every field checked, nothing of the reply kept but its strings.
function readShape(value: unknown): DeckShape {
	const shape = value as Partial<Record<keyof MacroDeckShape, unknown>> | null

	if (typeof shape !== "object" || shape === null) {
		return hostProtocolError(LIST_MESSAGE)
	}

	const { id, name, kind, x, y, width, height, rotation, visible, text, lockAspect } = shape

	if (
		!isId(id) ||
		!isString(name) ||
		!isString(kind) ||
		!isNumber(x) ||
		!isNumber(y) ||
		!isNumber(width) ||
		!isNumber(height) ||
		!isNumber(rotation) ||
		typeof visible !== "boolean" ||
		!(text === undefined || isString(text)) ||
		!(lockAspect === undefined || typeof lockAspect === "boolean")
	) {
		return hostProtocolError(LIST_MESSAGE)
	}

	return { id, name, kind, x, y, width, height, rotation, visible, text, lockAspect: lockAspect === true }
}

// The boxes a deck.apply reply carries, checked and copied as readShape does.
function readBoxes(ctx: MacroNativeContext, result: unknown): MacroDeckBox[] {
	const boxesValue = (result as { readonly boxes?: unknown } | null | undefined)?.boxes

	if (boxesValue === undefined) {
		return []
	}

	if (!Array.isArray(boxesValue)) {
		return hostProtocolError(APPLY_MESSAGE)
	}

	ctx.chargeSteps(boxesValue.length)

	return (boxesValue as readonly unknown[]).map(value => {
		const box = value as Partial<Record<keyof MacroDeckBox, unknown>> | null

		if (typeof box !== "object" || box === null) {
			return hostProtocolError(APPLY_MESSAGE)
		}

		const { slide, shape, x, y, width, height, rotation } = box

		if (!isId(slide) || !isId(shape) || !isNumber(x) || !isNumber(y) || !isNumber(width) || !isNumber(height) || !isNumber(rotation)) {
			return hostProtocolError(APPLY_MESSAGE)
		}

		return { slide, shape, x, y, width, height, rotation }
	})
}

// The automatic names of `unnamed`: PowerPoint's, or that with a number after it where another slide is named so.
function nameSlides(ctx: MacroNativeContext, slides: readonly DeckSlide[], unnamed: readonly DeckSlide[]): void {
	ctx.chargeSteps(slides.length + unnamed.length)

	const taken = new Set(slides.map(slide => slide.name.toLowerCase()))

	for (const slide of unnamed) {
		const automatic = `Slide${slide.slideId - SLIDE_NAME_BASE}`
		let name = automatic

		for (let n = 1; taken.has(name.toLowerCase()); n++) {
			ctx.chargeSteps(1)
			name = `${automatic}_${n}`
		}

		slide.name = name
	}
}

function readDeck(ctx: MacroNativeContext, result: unknown): Deck {
	const slidesValue = (result as { readonly slides?: unknown } | null)?.slides

	if (!Array.isArray(slidesValue)) {
		return hostProtocolError(LIST_MESSAGE)
	}

	const slides: DeckSlide[] = []
	const unnamed: DeckSlide[] = []
	const byId = new Map<number, DeckSlide>()

	for (const value of slidesValue as readonly unknown[]) {
		const slide = value as Partial<Record<keyof MacroDeckSlide, unknown>> | null

		if (typeof slide !== "object" || slide === null) {
			return hostProtocolError(LIST_MESSAGE)
		}

		const { id, slideId, name, shapes: shapesValue } = slide

		if (!isId(id) || !(slideId === undefined || isId(slideId)) || !isString(name) || !Array.isArray(shapesValue) || byId.has(id)) {
			return hostProtocolError(LIST_MESSAGE)
		}

		ctx.chargeSteps(shapesValue.length + 1)

		const shapes: DeckShape[] = []
		const shapesById = new Map<number, DeckShape>()

		for (const item of shapesValue as readonly unknown[]) {
			const shape = readShape(item)

			if (shapesById.has(shape.id)) {
				return hostProtocolError(LIST_MESSAGE)
			}

			shapes.push(shape)
			shapesById.set(shape.id, shape)
		}

		const entry: DeckSlide = { id, slideId: slideId ?? id, name, index: slides.length, shapes, byId: shapesById }

		slides.push(entry)
		byId.set(id, entry)

		if (name === "" && slideId !== undefined && slideId > SLIDE_NAME_BASE) {
			unnamed.push(entry)
		}
	}

	if (unnamed.length > 0) {
		nameSlides(ctx, slides, unnamed)
	}

	return { slides, byId, layouts: readLayouts(ctx, result) }
}

function readLayouts(ctx: MacroNativeContext, result: unknown): MacroDeckLayout[] {
	const layoutsValue = (result as { readonly layouts?: unknown } | null)?.layouts

	if (!Array.isArray(layoutsValue)) {
		return hostProtocolError(LIST_MESSAGE)
	}

	ctx.chargeSteps(layoutsValue.length)

	const layouts: MacroDeckLayout[] = []

	for (const value of layoutsValue as readonly unknown[]) {
		const layout = value as Partial<Record<keyof MacroDeckLayout, unknown>> | null

		if (typeof layout !== "object" || layout === null) {
			return hostProtocolError(LIST_MESSAGE)
		}

		const { type, name } = layout

		if (!isString(type) || !isString(name)) {
			return hostProtocolError(LIST_MESSAGE)
		}

		layouts.push({ type, name })
	}

	return layouts
}

// ---------------------------------------------------------------------------------------------------------------
// Arguments

function outOfRange(): never {
	return raise(PP_OUT_OF_RANGE, OUT_OF_RANGE_MESSAGE)
}

function notFound(): never {
	return raise(PP_NOT_FOUND, NOT_FOUND_MESSAGE)
}

// A position or size in points as EMU within the range the model sends.
function emuArg(ctx: MacroNativeContext, value: MacroValue, size: boolean): number {
	const points = numberArg(ctx, value)

	if (!Number.isFinite(points)) {
		return outOfRange()
	}

	const emu = pointsToEmu(points) + 0

	return emu >= (size ? 0 : EMU_MIN) && emu <= EMU_MAX ? emu : outOfRange()
}

// A rotation in degrees, from 0 up to 360, at the file's precision (1/60000 of a degree), so what the snapshot holds
// is what the deck stores: rounded first, then taken mod a full turn (a value rounding to 360 becomes 0).
function rotationArg(ctx: MacroNativeContext, value: MacroValue): number {
	const degrees = numberArg(ctx, value)

	if (!Number.isFinite(degrees) || Math.abs(degrees) > 1e9) {
		return outOfRange()
	}

	const units = ((Math.round(degrees * ROTATION_UNITS) % FULL_TURN) + FULL_TURN) % FULL_TURN

	return units / ROTATION_UNITS + 0
}

// A slide or shape id as the Long a macro reads: an id above 2^31 - 1 wraps to its negative value, as a Long holds it.
function idValue(id: number): MacroValue {
	return numberValue(id | 0, "long")
}

// A slide id a macro passes (a Long, as idValue gives it) as the id the deck holds.
function idArg(ctx: MacroNativeContext, value: MacroValue): number {
	return longArg(ctx, value) >>> 0
}

// An MsoTriState or Boolean as on or off: msoTrue, msoCTrue, True, msoFalse, False.
function stateArg(ctx: MacroNativeContext, value: MacroValue): boolean {
	if (value.type === "number" && value.value === MSO_TOGGLE) {
		return notSupported("msoTriStateToggle")
	}

	if (value.type === "number" && value.value === MSO_MIXED) {
		return outOfRange()
	}

	return booleanArg(ctx, value)
}

function stateValue(on: boolean): MacroValue {
	return numberValue(on ? MSO_TRUE : MSO_FALSE, "long")
}

// A shape's name: 1 to 255 characters, no control characters, nothing XML cannot hold (an unpaired surrogate,
// U+FFFE, U+FFFF): the page would store such a name changed, and the snapshot would no longer read as the deck.
function nameArg(ctx: MacroNativeContext, value: MacroValue): string {
	const name = textArg(ctx, value)

	if (name.length === 0 || name.length > NAME_CHARS) {
		return outOfRange()
	}

	ctx.chargeSteps(name.length)

	for (let i = 0; i < name.length; i++) {
		const code = name.charCodeAt(i)

		if (code < SPACE || code === DEL) {
			return outOfRange()
		}
	}

	return xmlCarries(name) ? name : outOfRange()
}

// Text a macro writes into a shape: CR LF and LF become paragraph marks ("\r"); tab and the line break (vbVerticalTab)
// stay; any other control character is not supported, nor is what XML cannot hold (an unpaired surrogate, U+FFFE,
// U+FFFF), which the page would store changed (xmlText.ts), so the snapshot would no longer read as the deck. One
// scan in place judges all of it (a line break cannot be half of a surrogate pair); the only copy, the normalized one,
// is charged before it is built.
function shapeTextArg(ctx: MacroNativeContext, value: MacroValue): string {
	const text = textArg(ctx, value)
	let lineFeeds = false
	let unheld = false

	ctx.chargeSteps(text.length)

	for (let i = 0; i < text.length; i++) {
		const code = text.charCodeAt(i)

		if (code === LF) {
			lineFeeds = true
		} else if ((code < SPACE && code !== CR && code !== TAB && code !== VT) || code === DEL) {
			return notSupported("control characters in text")
		} else if (code >= 0xd800 && code <= 0xdbff) {
			const next = text.charCodeAt(i + 1)

			if (next >= 0xdc00 && next <= 0xdfff) {
				i++
			} else {
				unheld = true
			}
		} else if ((code >= 0xdc00 && code <= 0xdfff) || code >= 0xfffe) {
			unheld = true
		}
	}

	if (unheld) {
		return notSupported("characters XML cannot hold in text")
	}

	if (!lineFeeds) {
		return text
	}

	ctx.allocString(text.length)

	return text.replace(/\r?\n/gu, "\r")
}

function fontSizeArg(ctx: MacroNativeContext, value: MacroValue): number {
	const size = Math.round(numberArg(ctx, value) * 100) / 100

	return size >= MIN_FONT_SIZE && size <= MAX_FONT_SIZE ? size : outOfRange()
}

function pageName(value: unknown): string | undefined {
	return typeof value === "string" && value.length > 0 && value.length <= FILE_NAME_CHARS ? value : undefined
}

// A slide or shape name as a VBA String, charged.
function textValue(ctx: MacroNativeContext, text: string): MacroValue {
	ctx.allocString(text.length)

	return stringValue(text)
}

const ITEM_PARAMS: readonly string[] = ["index"]

// ---------------------------------------------------------------------------------------------------------------
// The host

class DeckHost {
	readonly client: MacroBridgeClient
	readonly application: Application
	readonly presentations: Presentations
	readonly presentation: Presentation
	readonly slides: Slides
	readonly master: SlideMaster
	readonly layouts: CustomLayouts

	// Per run.
	private deck: Deck | undefined
	private held = 0
	private ledger: MacroLedger | undefined
	name: string | undefined

	constructor(client: MacroBridgeClient) {
		this.client = client
		this.application = new Application(this)
		this.presentations = new Presentations(this)
		this.presentation = new Presentation(this)
		this.slides = new Slides(this)
		this.master = new SlideMaster(this)
		this.layouts = new CustomLayouts(this)
	}

	beginRun(init: MacroRunInit): void {
		this.endRun()
		this.name = pageName(init.workbookName)
	}

	// Drops the snapshot (the user may edit the deck before the next run) and its ledger hold.
	endRun(): void {
		this.ledger?.drop(this.held)
		this.held = 0
		this.deck = undefined
	}

	private hold(ctx: MacroNativeContext, bytes: number): void {
		ctx.ledger.hold(bytes)
		this.ledger = ctx.ledger
		this.held += bytes
	}

	private drop(bytes: number): void {
		const released = Math.min(bytes, this.held)

		this.ledger?.drop(released)
		this.held -= released
	}

	// Moves the hold by the bytes a change of the snapshot added or removed.
	private rehold(ctx: MacroNativeContext, before: number, after: number): void {
		if (after > before) {
			this.hold(ctx, after - before)
		} else {
			this.drop(before - after)
		}
	}

	// The snapshot, which only a run that read it has (enumerations cannot read).
	get loaded(): Deck {
		return this.deck ?? hostError(STALE_MESSAGE)
	}

	private install(ctx: MacroNativeContext, result: unknown): Deck {
		const deck = readDeck(ctx, result)
		let bytes = objectCost(3) + arrayCost(deck.slides.length) + layoutsBytes(deck.layouts)

		for (const slide of deck.slides) {
			const before = this.deck?.byId.get(slide.id)

			bytes += slideBytes(slide)

			if (before !== undefined) {
				keepLocks(before, slide)
			}
		}

		this.drop(this.held)
		this.deck = undefined
		this.hold(ctx, bytes)
		this.deck = deck

		return deck
	}

	// fn with the snapshot: at once when this run read it, else after one deck.list.
	withDeck(ctx: MacroNativeContext, fn: (deck: Deck) => MacroNativeResult): MacroNativeResult {
		const deck = this.deck

		if (deck !== undefined) {
			return fn(deck)
		}

		return this.client.call(ctx, { op: "deck.list" }, result => fn(this.install(ctx, result)))
	}

	withSlide(ctx: MacroNativeContext, id: number, fn: (slide: DeckSlide, deck: Deck) => MacroNativeResult): MacroNativeResult {
		return this.withDeck(ctx, deck => {
			const slide = deck.byId.get(id)

			return slide === undefined ? raise(PP_GONE, GONE_MESSAGE) : fn(slide, deck)
		})
	}

	withShape(
		ctx: MacroNativeContext,
		slideId: number,
		shapeId: number,
		fn: (shape: DeckShape, slide: DeckSlide) => MacroNativeResult
	): MacroNativeResult {
		return this.withSlide(ctx, slideId, slide => {
			const shape = slide.byId.get(shapeId)

			return shape === undefined ? raise(PP_GONE, GONE_MESSAGE) : fn(shape, slide)
		})
	}

	// -----------------------------------------------------------------------------------------------------------
	// Changes

	// Sends one op; once the page accepted it, change applies it to the snapshot (which this run has: every op names
	// an object the macro found in it), then the boxes the page read after it do.
	apply(ctx: MacroNativeContext, op: MacroDeckOp, change: (deck: Deck) => MacroNativeResult): MacroNativeResult {
		return this.client.call(ctx, { op: "deck.apply", ops: [op] }, result => {
			const boxes = readBoxes(ctx, result)
			const deck = this.loaded
			const value = change(deck)

			for (const box of boxes) {
				const target = deck.byId.get(box.slide)?.byId.get(box.shape)

				if (target !== undefined) {
					placeShape(target, box)
				}
			}

			return value
		})
	}

	// Sends an op that makes a slide or a shape, then reads the deck again: fn gets the new snapshot.
	create(ctx: MacroNativeContext, op: MacroDeckOp, fn: (deck: Deck, before: Deck) => MacroNativeResult): MacroNativeResult {
		const before = this.loaded

		return this.client.call(ctx, { op: "deck.apply", ops: [op] }, () =>
			this.client.call(ctx, { op: "deck.list" }, result => fn(this.install(ctx, result), before))
		)
	}

	setText(ctx: MacroNativeContext, shape: DeckShape, slide: DeckSlide, text: string): MacroNativeResult {
		return this.apply(ctx, { op: "text.set", slide: slide.id, shape: shape.id, text }, () => {
			const before = shapeBytes(shape)

			shape.text = text
			this.rehold(ctx, before, shapeBytes(shape))

			return EMPTY
		})
	}

	setName(ctx: MacroNativeContext, shape: DeckShape, slide: DeckSlide, name: string): MacroNativeResult {
		return this.apply(ctx, { op: "shape.name", slide: slide.id, shape: shape.id, name }, () => {
			const before = shapeBytes(shape)

			shape.name = name
			this.rehold(ctx, before, shapeBytes(shape))

			return EMPTY
		})
	}

	deleteShape(ctx: MacroNativeContext, shape: DeckShape, slide: DeckSlide): MacroNativeResult {
		return this.apply(ctx, { op: "shape.delete", slide: slide.id, shape: shape.id }, () => {
			const at = slide.shapes.indexOf(shape)

			if (at >= 0) {
				slide.shapes.splice(at, 1)
			}

			slide.byId.delete(shape.id)
			this.drop(shapeBytes(shape))

			return EMPTY
		})
	}

	deleteSlide(ctx: MacroNativeContext, slide: DeckSlide): MacroNativeResult {
		return this.apply(ctx, { op: "slide.delete", slide: slide.id }, deck => {
			const at = deck.slides.indexOf(slide)

			if (at >= 0) {
				deck.slides.splice(at, 1)
				ctx.chargeSteps(deck.slides.length - at)

				for (let i = at; i < deck.slides.length; i++) {
					const after = deck.slides[i]

					if (after !== undefined) {
						after.index = i
					}
				}
			}

			deck.byId.delete(slide.id)
			this.drop(slideBytes(slide))

			return EMPTY
		})
	}

	// The one slide of deck that before did not have.
	newSlide(deck: Deck, before: Deck): DeckSlide {
		let found: DeckSlide | undefined

		for (const slide of deck.slides) {
			if (!before.byId.has(slide.id)) {
				if (found !== undefined) {
					return hostProtocolError("The deck did not change the way the macro expected")
				}

				found = slide
			}
		}

		if (found === undefined || deck.slides.length !== before.slides.length + 1) {
			return hostProtocolError("The deck did not change the way the macro expected")
		}

		return found
	}

	// -----------------------------------------------------------------------------------------------------------
	// Proxies (each charged as it is made)

	slide(ctx: MacroNativeContext, id: number): Slide {
		ctx.ledger.charge(objectCost(1))

		return new Slide(this, id)
	}

	layout(ctx: MacroNativeContext, index: number): CustomLayout {
		ctx.ledger.charge(objectCost(1))

		return new CustomLayout(this, index)
	}

	shape(ctx: MacroNativeContext, slideId: number, shapeId: number): Shape {
		ctx.ledger.charge(objectCost(2))

		return new Shape(this, slideId, shapeId)
	}

	// A range of count slides, charged before build allocates their ids.
	slideRange(ctx: MacroNativeContext, count: number, build: () => readonly number[]): SlideRange {
		ctx.ledger.charge(objectCost(1) + arrayCost(count))

		return new SlideRange(this, build())
	}
}

// ---------------------------------------------------------------------------------------------------------------
// Proxies

abstract class DeckObject extends MacroHostObject {
	protected readonly library = "powerpoint"
	protected readonly host: DeckHost

	constructor(host: DeckHost) {
		super()
		this.host = host
	}

	// Links are refused on every PowerPoint object, before its own members.
	override member(ctx: MacroNativeContext, name: string, args: readonly MacroValue[], names: MacroArgNames): MacroNativeResult {
		refuseLinks(ctx, this.className, name)

		return super.member(ctx, name, args, names)
	}

	override assign(
		ctx: MacroNativeContext,
		name: string,
		args: readonly MacroValue[],
		names: MacroArgNames,
		value: MacroValue,
		set: boolean
	): MacroNativeResult {
		refuseLinks(ctx, this.className, name)

		return super.assign(ctx, name, args, names, value, set)
	}
}

function refuseLinks(ctx: MacroNativeContext, owner: string, name: string): void {
	if (LINK_MEMBERS.has(name)) {
		ctx.refuse("links", `${owner}.${name}`, HOST_REFUSAL_ERROR)
	}
}

class Application extends DeckObject {
	readonly className = "Application"

	protected get(ctx: MacroNativeContext, name: string, args: readonly MacroValue[], names: MacroArgNames): MacroNativeResult {
		const host = this.host

		switch (name) {
			case "application":
			case "parent":
				noArgs(args)

				return this
			case "activepresentation":
				noArgs(args)

				return host.presentation
			case "presentations":
				return args.length === 0 ? host.presentations : host.presentations.member(ctx, "", args, names)
			case "name":
				return stringValue("Microsoft PowerPoint")
			case "version":
				return stringValue(MACRO_APPLICATION_VERSION)
			case "operatingsystem":
				return stringValue(MACRO_OPERATING_SYSTEM)
			// Identity is never exposed.
			case "username":
			case "path":
				return stringValue("")
			default:
				return raise(438)
		}
	}
}

// The one open presentation; Open and Add are refused before anything else.
class Presentations extends DeckObject {
	readonly className = "Presentations"

	protected get(ctx: MacroNativeContext, name: string, args: readonly MacroValue[], names: MacroArgNames): MacroNativeResult {
		switch (name) {
			case "count":
				noArgs(args)

				return numberValue(1, "long")
			case "":
			case "item": {
				const key = required(bindArgs(args, names, ITEM_PARAMS), 0)

				if (key.type === "string") {
					const own = this.host.name

					return own !== undefined && key.value.toLowerCase() === own.toLowerCase() ? this.host.presentation : notFound()
				}

				return longArg(ctx, key) === 1 ? this.host.presentation : notFound()
			}
			case "application":
			case "parent":
				return this.host.application
			default:
				return raise(438)
		}
	}

	enumerate(): MacroEnumerator {
		let done = false

		return {
			next: () => {
				if (done) {
					return undefined
				}

				done = true

				return this.host.presentation
			},
			visit: fn => {
				fn(this)
			}
		}
	}
}

class Presentation extends DeckObject {
	readonly className = "Presentation"

	protected get(ctx: MacroNativeContext, name: string, args: readonly MacroValue[], names: MacroArgNames): MacroNativeResult {
		const host = this.host

		switch (name) {
			case "slides":
				// Read before the collection is returned, so a For Each over it has the slides.
				return host.withDeck(ctx, () => (args.length === 0 ? host.slides : host.slides.member(ctx, "", args, names)))
			case "slidemaster":
				noArgs(args)

				return host.master
			// The name without a path.
			case "name":
			case "fullname":
				noArgs(args)

				return stringValue(host.name ?? "")
			case "path":
				return stringValue("")
			case "application":
				return host.application
			case "parent":
				return host.application
			default:
				return raise(438)
		}
	}
}

class SlideMaster extends DeckObject {
	readonly className = "Master"

	protected get(ctx: MacroNativeContext, name: string, args: readonly MacroValue[], names: MacroArgNames): MacroNativeResult {
		switch (name) {
			case "customlayouts":
				// Read before the collection is returned, so a For Each over it has the layouts.
				return this.host.withDeck(ctx, () =>
					args.length === 0 ? this.host.layouts : this.host.layouts.member(ctx, "", args, names)
				)
			case "application":
				return this.host.application
			case "parent":
				return this.host.presentation
			default:
				return raise(438)
		}
	}
}

// The master's layouts, from the run's snapshot. An item holds the layout's index; the page checks it when a slide
// uses it (the user may change the layouts between runs).
class CustomLayouts extends DeckObject {
	readonly className = "CustomLayouts"

	protected get(ctx: MacroNativeContext, name: string, args: readonly MacroValue[], names: MacroArgNames): MacroNativeResult {
		const host = this.host

		switch (name) {
			case "":
			case "item": {
				const key = required(bindArgs(args, names, ITEM_PARAMS), 0)

				return host.withDeck(ctx, deck => host.layout(ctx, this.find(ctx, deck, key)))
			}
			case "count":
				noArgs(args)

				return host.withDeck(ctx, deck => numberValue(deck.layouts.length, "long"))
			case "application":
				return this.host.application
			case "parent":
				return this.host.master
			default:
				return raise(438)
		}
	}

	// A layout's 0-based index, by 1-based index or by name (case-insensitive).
	private find(ctx: MacroNativeContext, deck: Deck, key: MacroValue): number {
		if (key.type === "string") {
			const wanted = key.value.toLowerCase()

			ctx.chargeSteps(deck.layouts.length)

			const at = deck.layouts.findIndex(layout => layout.name.toLowerCase() === wanted)

			return at >= 0 ? at : notFound()
		}

		const index = longArg(ctx, key)

		return index >= 1 && index <= deck.layouts.length ? index - 1 : notFound()
	}

	// The layouts as they are when the loop starts.
	enumerate(ctx: MacroNativeContext): MacroEnumerator {
		const count = this.host.loaded.layouts.length
		let k = 0

		return {
			next: () => (k < count ? this.host.layout(ctx, k++) : undefined),
			visit: fn => {
				fn(this)
			}
		}
	}
}

class CustomLayout extends DeckObject {
	readonly className = "CustomLayout"
	// 0-based, in the master's layouts.
	readonly index: number

	constructor(host: DeckHost, index: number) {
		super(host)
		this.index = index
	}

	protected get(ctx: MacroNativeContext, name: string, args: readonly MacroValue[]): MacroNativeResult {
		switch (name) {
			case "index":
				noArgs(args)

				return numberValue(this.index + 1, "long")
			case "name":
				noArgs(args)

				return this.host.withDeck(ctx, deck => {
					const layout = deck.layouts[this.index]

					return layout === undefined ? raise(PP_GONE, GONE_MESSAGE) : textValue(ctx, layout.name)
				})
			case "application":
				return this.host.application
			case "parent":
				return this.host.master
			default:
				return raise(438)
		}
	}
}

// The deck's slides, live: they follow the run's snapshot.
class Slides extends DeckObject {
	readonly className = "Slides"

	protected get(ctx: MacroNativeContext, name: string, args: readonly MacroValue[], names: MacroArgNames): MacroNativeResult {
		const host = this.host

		switch (name) {
			case "count":
				noArgs(args)

				return host.withDeck(ctx, deck => numberValue(deck.slides.length, "long"))
			case "":
			case "item": {
				const key = required(bindArgs(args, names, ITEM_PARAMS), 0)

				return host.withDeck(ctx, deck => host.slide(ctx, this.find(ctx, deck, key).id))
			}
			case "findbyslideid": {
				const id = idArg(ctx, required(bindArgs(args, names, ["slideid"]), 0))

				return host.withDeck(ctx, deck => {
					ctx.chargeSteps(deck.slides.length)

					// A damaged deck can list an id twice: the first slide has it.
					const found = deck.slides.find(slide => slide.slideId === id) ?? notFound()

					return host.slide(ctx, found.id)
				})
			}
			case "range":
				return host.withDeck(ctx, deck => this.range(ctx, deck, bindArgs(args, names, ITEM_PARAMS)[0]))
			case "add":
				return this.add(ctx, bindArgs(args, names, ["index", "layout"]))
			case "addslide":
				return this.add(ctx, bindArgs(args, names, ["index", "pcustomlayout"]))
			case "application":
				return host.application
			case "parent":
				return host.presentation
			default:
				return raise(438)
		}
	}

	// A slide by 1-based index or by name (case-insensitive).
	find(ctx: MacroNativeContext, deck: Deck, key: MacroValue): DeckSlide {
		if (key.type === "string") {
			const wanted = key.value.toLowerCase()

			ctx.chargeSteps(deck.slides.length)

			return deck.slides.find(slide => slide.name.toLowerCase() === wanted) ?? notFound()
		}

		const index = longArg(ctx, key)

		return deck.slides[index - 1] ?? notFound()
	}

	// Slides.Range([Index]): every slide, one (by index or name) or several (an array of them).
	private range(ctx: MacroNativeContext, deck: Deck, key: MacroValue | undefined): MacroNativeResult {
		if (key === undefined) {
			ctx.chargeSteps(deck.slides.length)

			return this.host.slideRange(ctx, deck.slides.length, () => deck.slides.map(slide => slide.id))
		}

		if (key.type !== "array") {
			const id = this.find(ctx, deck, key).id

			return this.host.slideRange(ctx, 1, () => [id])
		}

		const count = key.data.length

		ctx.chargeSteps(count)
		// The set that finds a slide named twice, held for this call only.
		ctx.ledger.charge(arrayCost(count))

		return this.host.slideRange(ctx, count, () => {
			const ids: number[] = []
			const seen = new Set<number>()

			for (const element of key.data) {
				if (element.type === "ref" || element.type === "enumerator") {
					return raise(13)
				}

				const id = this.find(ctx, deck, element).id

				// PowerPoint names each slide of a range once.
				if (seen.has(id)) {
					return outOfRange()
				}

				seen.add(id)
				ids.push(id)
			}

			return ids
		})
	}

	// Slides.Add(Index, Layout) and AddSlide(Index, pCustomLayout): a new slide at Index (1 to Count + 1) on a layout
	// of the master; the new Slide.
	private add(ctx: MacroNativeContext, args: readonly (MacroValue | undefined)[]): MacroNativeResult {
		const host = this.host
		const index = longArg(ctx, required(args, 0))
		const layout = required(args, 1)

		if (!(layout instanceof CustomLayout) && layout.type === "object") {
			return raise(13)
		}

		const types = layout instanceof CustomLayout ? undefined : layoutTypesArg(ctx, layout)

		return host.withDeck(ctx, deck => {
			if (index < 1 || index > deck.slides.length + 1) {
				return outOfRange()
			}

			const at = layout instanceof CustomLayout ? layout.index : layoutOfType(ctx, deck, types ?? [])

			return host.create(ctx, { op: "slide.add", index: index - 1, layout: at }, (after, before) =>
				host.slide(ctx, host.newSlide(after, before).id)
			)
		})
	}

	// The slides as they are when the loop starts.
	enumerate(ctx: MacroNativeContext): MacroEnumerator {
		const deck = this.host.loaded

		ctx.chargeSteps(deck.slides.length)

		const ids = deck.slides.map(slide => slide.id)

		return idEnumerator(ids, id => this.host.slide(ctx, id), this)
	}
}

// The layout types a PpSlideLayout asks for.
function layoutTypesArg(ctx: MacroNativeContext, value: MacroValue): readonly string[] {
	return SLIDE_LAYOUT_TYPES.get(longArg(ctx, value)) ?? outOfRange()
}

// The index of the master's first layout of the first of types it has.
function layoutOfType(ctx: MacroNativeContext, deck: Deck, types: readonly string[]): number {
	ctx.chargeSteps(deck.layouts.length * types.length)

	for (const type of types) {
		const at = deck.layouts.findIndex(layout => layout.type === type)

		if (at >= 0) {
			return at
		}
	}

	return outOfRange()
}

function idEnumerator(ids: readonly number[], make: (id: number) => MacroValue, owner: MacroValue): MacroEnumerator {
	let k = 0

	return {
		next: () => {
			const id = ids[k++]

			return id === undefined ? undefined : make(id)
		},
		visit: fn => {
			fn(owner)
		}
	}
}

// Slides by id (Slides.Range, Slide.Duplicate), read only.
class SlideRange extends DeckObject {
	readonly className = "SlideRange"
	private readonly ids: readonly number[]

	constructor(host: DeckHost, ids: readonly number[]) {
		super(host)
		this.ids = ids
	}

	override bytes(): number {
		return objectCost(1) + arrayCost(this.ids.length)
	}

	protected get(ctx: MacroNativeContext, name: string, args: readonly MacroValue[], names: MacroArgNames): MacroNativeResult {
		const host = this.host

		switch (name) {
			case "count":
				noArgs(args)

				return numberValue(this.ids.length, "long")
			case "":
			case "item": {
				const index = longArg(ctx, required(bindArgs(args, names, ITEM_PARAMS), 0))
				const id = this.ids[index - 1]

				return id === undefined ? notFound() : host.slide(ctx, id)
			}
			// A range of one slide reads as that slide.
			case "name":
			case "slideindex":
			case "slidenumber":
			case "slideid":
			case "shapes": {
				const id = this.ids.length === 1 ? this.ids[0] : undefined

				return id === undefined
					? notSupported("reading several slides at once")
					: host.slide(ctx, id).member(ctx, name, args, names)
			}
			case "application":
				return host.application
			case "parent":
				return host.presentation
			default:
				return raise(438)
		}
	}

	enumerate(ctx: MacroNativeContext): MacroEnumerator {
		return idEnumerator(this.ids, id => this.host.slide(ctx, id), this)
	}
}

class Slide extends DeckObject {
	readonly className = "Slide"
	readonly id: number

	constructor(host: DeckHost, id: number) {
		super(host)
		this.id = id
	}

	protected get(ctx: MacroNativeContext, name: string, args: readonly MacroValue[], names: MacroArgNames): MacroNativeResult {
		const host = this.host

		switch (name) {
			case "shapes":
				return host.withSlide(ctx, this.id, () => {
					ctx.ledger.charge(objectCost(1))

					const shapes = new Shapes(host, this.id)

					return args.length === 0 ? shapes : shapes.member(ctx, "", args, names)
				})
			case "slideindex":
			case "slidenumber":
				noArgs(args)

				return host.withSlide(ctx, this.id, slide => numberValue(slide.index + 1, "long"))
			case "slideid":
				noArgs(args)

				return host.withSlide(ctx, this.id, slide => idValue(slide.slideId))
			case "name":
				noArgs(args)

				return host.withSlide(ctx, this.id, slide => textValue(ctx, slide.name))
			case "duplicate":
				return host.withSlide(ctx, this.id, slide =>
					host.create(ctx, { op: "slide.duplicate", slide: slide.id }, (after, before) => {
						const made = host.newSlide(after, before)

						keepLocks(slide, made)

						const range = host.slideRange(ctx, 1, () => [made.id])

						return args.length === 0 ? range : range.member(ctx, "", args, names)
					})
				)
			case "delete":
				noArgs(args)

				return host.withSlide(ctx, this.id, slide => host.deleteSlide(ctx, slide))
			case "customlayout":
			case "layout":
				return notSupported("slide layouts")
			case "application":
				return host.application
			case "parent":
				return host.presentation
			default:
				return raise(438)
		}
	}

	protected override put(_ctx: MacroNativeContext, name: string): MacroNativeResult {
		return name === "name" ? notSupported("renaming slides") : raise(438)
	}
}

// The shapes of one slide in z-order, live.
class Shapes extends DeckObject {
	readonly className = "Shapes"
	private readonly slideId: number

	constructor(host: DeckHost, slideId: number) {
		super(host)
		this.slideId = slideId
	}

	protected get(ctx: MacroNativeContext, name: string, args: readonly MacroValue[], names: MacroArgNames): MacroNativeResult {
		const host = this.host
		const refused = SHAPES_REFUSED.get(name)

		if (refused !== undefined) {
			return ctx.refuse(refused, `Shapes.${name}`, HOST_REFUSAL_ERROR)
		}

		const later = SHAPES_LATER.get(name)

		if (later !== undefined) {
			return notSupported(later)
		}

		switch (name) {
			case "count":
				noArgs(args)

				return host.withSlide(ctx, this.slideId, slide => numberValue(slide.shapes.length, "long"))
			case "":
			case "item": {
				const key = required(bindArgs(args, names, ITEM_PARAMS), 0)

				return host.withSlide(ctx, this.slideId, slide => host.shape(ctx, slide.id, this.find(ctx, slide, key).id))
			}
			case "addtextbox":
				return this.addTextbox(ctx, bindArgs(args, names, ["orientation", "left", "top", "width", "height"]))
			case "application":
				return host.application
			case "parent":
				return host.slide(ctx, this.slideId)
			default:
				return raise(438)
		}
	}

	// A shape by 1-based z-order index or by name (case-insensitive).
	private find(ctx: MacroNativeContext, slide: DeckSlide, key: MacroValue): DeckShape {
		if (key.type === "string") {
			const wanted = key.value.toLowerCase()

			ctx.chargeSteps(slide.shapes.length)

			return slide.shapes.find(shape => shape.name.toLowerCase() === wanted) ?? notFound()
		}

		return slide.shapes[longArg(ctx, key) - 1] ?? notFound()
	}

	// Shapes.AddTextbox(Orientation, Left, Top, Width, Height): the new text box (points).
	private addTextbox(ctx: MacroNativeContext, args: readonly (MacroValue | undefined)[]): MacroNativeResult {
		const host = this.host
		const orientation = longArg(ctx, required(args, 0))

		if (orientation !== ORIENTATION_HORIZONTAL && orientation !== ORIENTATION_VERTICAL) {
			return orientation >= 1 && orientation <= 6 ? notSupported("this text orientation") : outOfRange()
		}

		const x = emuArg(ctx, required(args, 1), false)
		const y = emuArg(ctx, required(args, 2), false)
		const width = emuArg(ctx, required(args, 3), true)
		const height = emuArg(ctx, required(args, 4), true)

		return host.withSlide(ctx, this.slideId, slide => {
			const op: MacroDeckOp = {
				op: "shape.addTextbox",
				slide: slide.id,
				vertical: orientation === ORIENTATION_VERTICAL,
				x,
				y,
				width,
				height
			}

			return host.create(ctx, op, (after, before) => {
				const now = after.byId.get(slide.id)
				const old = before.byId.get(slide.id)

				if (now === undefined || old === undefined || now.shapes.length !== old.shapes.length + 1) {
					return hostProtocolError("The deck did not change the way the macro expected")
				}

				const added = now.shapes.filter(shape => !old.byId.has(shape.id))
				const shape = added.length === 1 ? added[0] : undefined

				return shape === undefined
					? hostProtocolError("The deck did not change the way the macro expected")
					: host.shape(ctx, slide.id, shape.id)
			})
		})
	}

	enumerate(ctx: MacroNativeContext): MacroEnumerator {
		const slide = this.host.loaded.byId.get(this.slideId) ?? raise(PP_GONE, GONE_MESSAGE)

		ctx.chargeSteps(slide.shapes.length)

		const ids = slide.shapes.map(shape => shape.id)

		return idEnumerator(ids, id => this.host.shape(ctx, this.slideId, id), this)
	}
}

// One side of a shape set, the other following where the shape keeps its aspect (as the ribbon's size fields do): both
// go in one op.
function sizePatch(shape: DeckShape, side: "width" | "height", emu: number): DeckBoxPatch {
	if (!shape.lockAspect || shape[side] <= 0) {
		return side === "width" ? { width: emu } : { height: emu }
	}

	const other = Math.round((shape[side === "width" ? "height" : "width"] * emu) / shape[side])

	if (other > EMU_MAX) {
		return outOfRange()
	}

	return side === "width" ? { width: emu, height: other } : { width: other, height: emu }
}

class Shape extends DeckObject {
	readonly className = "Shape"
	readonly slideId: number
	readonly id: number

	constructor(host: DeckHost, slideId: number, id: number) {
		super(host)
		this.slideId = slideId
		this.id = id
	}

	protected get(ctx: MacroNativeContext, name: string, args: readonly MacroValue[]): MacroNativeResult {
		const host = this.host
		const later = SHAPE_LATER.get(name)

		if (later !== undefined) {
			return notSupported(later)
		}

		const read = (fn: (shape: DeckShape, slide: DeckSlide) => MacroNativeResult): MacroNativeResult => {
			noArgs(args)

			return host.withShape(ctx, this.slideId, this.id, fn)
		}

		switch (name) {
			case "name":
				return read(shape => textValue(ctx, shape.name))
			case "id":
				return read(shape => idValue(shape.id))
			case "left":
				return read(shape => numberValue(Math.fround(emuToPoints(shape.x)), "single"))
			case "top":
				return read(shape => numberValue(Math.fround(emuToPoints(shape.y)), "single"))
			case "width":
				return read(shape => numberValue(Math.fround(emuToPoints(shape.width)), "single"))
			case "height":
				return read(shape => numberValue(Math.fround(emuToPoints(shape.height)), "single"))
			case "rotation":
				return read(shape => numberValue(Math.fround(shape.rotation), "single"))
			case "visible":
				return read(shape => stateValue(shape.visible))
			case "lockaspectratio":
				return read(shape => stateValue(shape.lockAspect))
			case "hastextframe":
				return read(shape => stateValue(shape.text !== undefined))
			case "textframe":
				return read(shape => {
					if (shape.text === undefined) {
						return raise(PP_NO_TEXT, NO_TEXT_MESSAGE)
					}

					ctx.ledger.charge(objectCost(1))

					return new TextFrame(host, this)
				})
			case "delete":
				return read((shape, slide) => host.deleteShape(ctx, shape, slide))
			case "application":
				return host.application
			case "parent":
				return host.slide(ctx, this.slideId)
			default:
				return raise(438)
		}
	}

	protected override put(
		ctx: MacroNativeContext,
		name: string,
		args: readonly MacroValue[],
		_names: MacroArgNames,
		value: MacroValue
	): MacroNativeResult {
		const host = this.host

		noArgs(args)

		const xfrm = (patchOf: (shape: DeckShape) => DeckBoxPatch): MacroNativeResult =>
			host.withShape(ctx, this.slideId, this.id, (shape, slide) => {
				const patch = patchOf(shape)

				return host.apply(ctx, { op: "shape.xfrm", slide: slide.id, shape: shape.id, ...patch }, () => {
					placeShape(shape, patch)

					return EMPTY
				})
			})

		switch (name) {
			case "name": {
				const text = nameArg(ctx, value)

				return host.withShape(ctx, this.slideId, this.id, (shape, slide) => host.setName(ctx, shape, slide, text))
			}
			case "left": {
				const x = emuArg(ctx, value, false)

				return xfrm(() => ({ x }))
			}
			case "top": {
				const y = emuArg(ctx, value, false)

				return xfrm(() => ({ y }))
			}
			case "width":
			case "height": {
				const side = emuArg(ctx, value, true)

				return xfrm(shape => sizePatch(shape, name, side))
			}
			case "rotation": {
				const rotation = rotationArg(ctx, value)

				return xfrm(() => ({ rotation }))
			}
			case "lockaspectratio": {
				const lockAspect = stateArg(ctx, value)

				return host.withShape(ctx, this.slideId, this.id, shape => {
					shape.lockAspect = lockAspect

					return EMPTY
				})
			}
			case "visible": {
				const visible = stateArg(ctx, value)

				return host.withShape(ctx, this.slideId, this.id, (shape, slide) =>
					host.apply(ctx, { op: "shape.visible", slide: slide.id, shape: shape.id, visible }, () => {
						shape.visible = visible

						return EMPTY
					})
				)
			}
			default: {
				const later = SHAPE_LATER.get(name)

				return later === undefined ? raise(438) : notSupported(later)
			}
		}
	}

	// The shape and its slide, for a member of its text frame: the shape must still have one.
	withText(ctx: MacroNativeContext, fn: (shape: DeckShape, slide: DeckSlide, text: string) => MacroNativeResult): MacroNativeResult {
		return this.host.withShape(ctx, this.slideId, this.id, (shape, slide) =>
			shape.text === undefined ? raise(PP_NO_TEXT, NO_TEXT_MESSAGE) : fn(shape, slide, shape.text)
		)
	}
}

class TextFrame extends DeckObject {
	readonly className = "TextFrame"
	private readonly shape: Shape

	constructor(host: DeckHost, shape: Shape) {
		super(host)
		this.shape = shape
	}

	visit(fn: (value: MacroValue) => void): void {
		fn(this.shape)
	}

	protected get(ctx: MacroNativeContext, name: string, args: readonly MacroValue[]): MacroNativeResult {
		switch (name) {
			case "textrange":
				noArgs(args)

				return this.shape.withText(ctx, () => {
					ctx.ledger.charge(objectCost(1))

					return new TextRange(this.host, this.shape)
				})
			case "hastext":
				noArgs(args)

				return this.shape.withText(ctx, (_shape, _slide, text) => stateValue(text.length > 0))
			case "application":
				return this.host.application
			case "parent":
				return this.shape
			default:
				return raise(438)
		}
	}

	// `TextFrame.TextRange = "x"`: a Let of the text range's default member, its Text.
	protected override put(
		ctx: MacroNativeContext,
		name: string,
		args: readonly MacroValue[],
		_names: MacroArgNames,
		value: MacroValue
	): MacroNativeResult {
		noArgs(args)

		if (name !== "textrange") {
			return raise(438)
		}

		const text = shapeTextArg(ctx, value)

		return this.shape.withText(ctx, (shape, slide) => this.host.setText(ctx, shape, slide, text))
	}
}

// A shape's whole text.
class TextRange extends DeckObject {
	readonly className = "TextRange"
	private readonly shape: Shape

	constructor(host: DeckHost, shape: Shape) {
		super(host)
		this.shape = shape
	}

	visit(fn: (value: MacroValue) => void): void {
		fn(this.shape)
	}

	protected get(ctx: MacroNativeContext, name: string, args: readonly MacroValue[]): MacroNativeResult {
		const later = TEXT_RANGE_LATER.get(name)

		if (later !== undefined) {
			return notSupported(later)
		}

		switch (name) {
			case "":
			case "text":
				noArgs(args)

				return this.shape.withText(ctx, (_shape, _slide, text) => textValue(ctx, text))
			case "length":
				noArgs(args)

				return this.shape.withText(ctx, (_shape, _slide, text) => numberValue(text.length, "long"))
			case "count":
				noArgs(args)

				return numberValue(1, "long")
			case "font":
				noArgs(args)
				ctx.ledger.charge(objectCost(1))

				return new Font(this.host, this.shape)
			case "delete":
				noArgs(args)

				return this.shape.withText(ctx, (shape, slide) => this.host.setText(ctx, shape, slide, ""))
			case "application":
				return this.host.application
			case "parent":
				return this.shape
			default:
				return raise(438)
		}
	}

	protected override put(
		ctx: MacroNativeContext,
		name: string,
		args: readonly MacroValue[],
		_names: MacroArgNames,
		value: MacroValue
	): MacroNativeResult {
		noArgs(args)

		if (name !== "" && name !== "text") {
			const later = TEXT_RANGE_LATER.get(name)

			return later === undefined ? raise(438) : notSupported(later)
		}

		const text = shapeTextArg(ctx, value)

		return this.shape.withText(ctx, (shape, slide) => this.host.setText(ctx, shape, slide, text))
	}
}

// The font of a shape's whole text: written, never read.
function fontPut(ctx: MacroNativeContext, host: DeckHost, target: Shape, name: string, value: MacroValue): MacroNativeResult {
	let patch: { readonly bold: boolean } | { readonly size: number } | { readonly color: number }

	switch (name) {
		case "bold":
			patch = { bold: stateArg(ctx, value) }
			break
		case "size":
			patch = { size: fontSizeArg(ctx, value) }
			break
		case "color":
			patch = { color: colorArg(ctx, value) }
			break
		case "italic":
		case "underline":
		case "name":
		case "shadow":
		case "emboss":
		case "subscript":
		case "superscript":
		case "baselineoffset":
			return notSupported("this font property")
		default:
			return raise(438)
	}

	return target.withText(ctx, (shape, slide) =>
		host.apply(ctx, { op: "text.format", slide: slide.id, shape: shape.id, ...patch }, () => EMPTY)
	)
}

class Font extends DeckObject {
	readonly className = "Font"
	private readonly shape: Shape

	constructor(host: DeckHost, shape: Shape) {
		super(host)
		this.shape = shape
	}

	visit(fn: (value: MacroValue) => void): void {
		fn(this.shape)
	}

	protected get(ctx: MacroNativeContext, name: string, args: readonly MacroValue[]): MacroNativeResult {
		noArgs(args)

		switch (name) {
			case "color":
				ctx.ledger.charge(objectCost(1))

				return new ColorFormat(this.host, this.shape)
			case "bold":
			case "size":
				return notSupported("reading formatting")
			case "italic":
			case "underline":
			case "name":
				return notSupported("this font property")
			case "application":
				return this.host.application
			case "parent":
				return this.shape
			default:
				return raise(438)
		}
	}

	protected override put(
		ctx: MacroNativeContext,
		name: string,
		args: readonly MacroValue[],
		_names: MacroArgNames,
		value: MacroValue
	): MacroNativeResult {
		noArgs(args)

		return fontPut(ctx, this.host, this.shape, name, value)
	}
}

// Font.Color: its RGB (VBA's BGR), written, never read.
class ColorFormat extends DeckObject {
	readonly className = "ColorFormat"
	private readonly shape: Shape

	constructor(host: DeckHost, shape: Shape) {
		super(host)
		this.shape = shape
	}

	visit(fn: (value: MacroValue) => void): void {
		fn(this.shape)
	}

	protected get(_ctx: MacroNativeContext, name: string, args: readonly MacroValue[]): MacroNativeResult {
		noArgs(args)

		switch (name) {
			case "":
			case "rgb":
				return notSupported("reading formatting")
			case "objectthemecolor":
			case "schemecolor":
				return notSupported("theme colours")
			case "application":
				return this.host.application
			case "parent":
				return this.shape
			default:
				return raise(438)
		}
	}

	protected override put(
		ctx: MacroNativeContext,
		name: string,
		args: readonly MacroValue[],
		_names: MacroArgNames,
		value: MacroValue
	): MacroNativeResult {
		noArgs(args)

		if (name === "objectthemecolor" || name === "schemecolor") {
			return notSupported("theme colours")
		}

		return name === "" || name === "rgb" ? fontPut(ctx, this.host, this.shape, "color", value) : raise(438)
	}
}

// ---------------------------------------------------------------------------------------------------------------
// The model

export interface MacroPowerPointModel {
	// Host globals and built-ins of the PowerPoint host, by lower-case name (MacroVmOptions.natives).
	readonly natives: ReadonlyMap<string, MacroNative>
	// Their names, for the compiler (MacroCompileOptions.globals).
	readonly globals: ReadonlySet<string>
	// MacroCompileOptions.intrinsics.
	readonly intrinsics: ReadonlyMap<string, MacroConstValue>
	// MacroVmOptions.documentObject: a PowerPoint project has no document modules.
	readonly documentObject: (module: MacroModuleCode) => MacroObjectValue | undefined
	// Before each run, after the client's beginRun: the run's init (the file's name).
	beginRun(init: MacroRunInit): void
	// After each run: drops the run's snapshot of the deck and releases its ledger hold.
	endRun(): void
}

// Global names that reach Application's members.
const APPLICATION_GLOBALS: readonly string[] = ["activepresentation", "presentations"]

export function createMacroPowerPointModel(client: MacroBridgeClient): MacroPowerPointModel {
	const host = new DeckHost(client)
	const application = host.application
	const natives = createMacroCommonNatives(client)

	natives.set("application", { call: () => application, objects: true })

	for (const name of APPLICATION_GLOBALS) {
		natives.set(name, { call: (ctx, args, names) => application.member(ctx, name, args, names) })
	}

	return {
		natives,
		globals: new Set(natives.keys()),
		intrinsics: MACRO_POWERPOINT_INTRINSICS,
		documentObject: () => undefined,
		beginRun: init => {
			host.beginRun(init)
		},
		endRun: () => {
			host.endRun()
		}
	}
}
