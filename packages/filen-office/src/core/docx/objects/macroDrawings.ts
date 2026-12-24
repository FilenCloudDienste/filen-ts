import type { Node } from "prosemirror-model"
import { basicTriggerTarget } from "../../macros/basic/odf"
import type { DocxShapeColor } from "../edit/commands/drawings"
import { docxSchema } from "../edit/schema"
import {
	GRAPHIC_FLOATS,
	GRAPHIC_INTS,
	Layer,
	OBJECT_FLOATS,
	OBJECT_INTS,
	ObjectKind,
	PageGraphic,
	type PageDisplayList
} from "../layout/index"
import { GraphicInt } from "../layout/output"
import { Item, type StoryPart } from "../model/index"
import { macroButtonHidden, macroButtonTextShown } from "../model/macroButton"
import { Ns } from "../model/namespaces"
import type { DrawingInfo } from "../model/drawings"
import type { PagedEditor } from "../paged/editor"
import type { CaretBox } from "../paged/geometry"
import { hiddenTypes } from "../paged/queries"
import type { ObjectHit, ObjectHitProvider } from "../paged/objects"
import { drawingTheme, type DrawingTheme } from "../../drawingml/color"
import { DrawingList, rgbaAlpha, rgbaHex } from "../../drawingml/displayList"
import { GROUP_PAINT, shapeFill, shapeLine, styleRef, type PaintContext } from "../../drawingml/fill"
import { memberInParent, readMemberXfrm } from "../../drawingml/memberTransform"
import { readBlip, type ImageTarget } from "../../drawingml/picture"
import { D, EMU_PER_PX, drawingReader } from "../../drawingml/reader"
import { propertiesOf } from "../../drawingml/shape"
import { DEFAULT_COLOR_SCHEME_MAPPING, OFFICE_THEME } from "../theme/index"
import { drawingState, graphicTop, graphicTransform, memberDrawing, pictureFill, shapeProperties, sourceDrawing } from "./edit"
import {
	floatTurn,
	mayReach,
	onText,
	placedDrawing,
	placedObjects,
	positionIn,
	turnedBack,
	turnedBounds,
	type PageBox,
	type Placed,
	type PlacedDrawing
} from "./hits"

// Drawings that carry a click binding to a LibreOffice Basic procedure of the document (an OpenDocument text's shape or
// push button: the translation writes the binding as wp:docPr's a:hlinkClick action), for a view that offers them as
// macro triggers. A press anywhere on such a drawing is one, its text included (a push button's label is its face); a
// drawing in front of it takes the press as it would without macros. Whether the binding runs is the view's decision,
// against the document's inspected macros; nothing here runs anything.

// What a macro trigger's checks read of a bound drawing as it is drawn now.
export interface DocxMacroDrawing {
	// The binding's target as written (basicTriggerTarget parses it).
	readonly target: string
	readonly name: string
	readonly hidden: boolean
	// In [0, 1]; undefined for none.
	readonly fillAlpha: number | undefined
	readonly lineAlpha: number | undefined
	readonly visibleText: boolean
	readonly picture: boolean
}

const SHOWN_CHARACTER = /\S/u
const HEX = /^[0-9a-f]{6}$/iu
const nodes = docxSchema.nodes
// The narrowest outline taken as drawn (px), and the width of an a:ln without one (ECMA-376 §20.1.2.2.24: 9525 EMU).
const MIN_LINE_PX = 0.5
const DEFAULT_LINE_EMU = 9525
const ANY_IMAGE: ImageTarget = { partName: "", contentType: undefined }

// The part a source drawing is in.
function partOf(editor: PagedEditor, drawing: DrawingInfo): StoryPart | undefined {
	return editor.edits.model.parts[drawing.part]
}

// The binding a source drawing's wp:docPr a:hlinkClick carries, or undefined.
function bindingOf(part: StoryPart, drawing: DrawingInfo): string | undefined {
	if (drawing.docPr < 0) return undefined

	const link = part.reader.child(drawing.docPr, Ns.A, "hlinkClick")
	const action = link < 0 ? undefined : part.reader.attr(link, Ns.None, "action")

	return action === undefined || basicTriggerTarget(action) === undefined ? undefined : action
}

// The drawing theme a bound drawing's style references and scheme colours resolve against, built as the document's
// drawings are drawn (DocxDrawings.open): the theme part's colours and format scheme; the default Office theme's colours
// for a document without a theme part; no scheme colours at all when it has one that cannot be read.
const THEMES = new WeakMap<object, DrawingTheme>()

function themeOf(editor: PagedEditor): DrawingTheme {
	const context = editor.session.context
	const resolver = context.resolver
	let drawing = THEMES.get(resolver)

	if (drawing === undefined) {
		const theme = resolver.theme ?? (context.model.package.part("theme") === undefined ? OFFICE_THEME : undefined)
		const mapping = context.model.settings.colorSchemeMapping ?? DEFAULT_COLOR_SCHEME_MAPPING

		drawing = drawingTheme(theme?.document, name => theme?.schemeColor(name, mapping))
		THEMES.set(resolver, drawing)
	}

	return drawing
}

// The highest alpha a paint draws with (its stops', a pattern's two colours', a picture's own), in [0, 1].
function paintAlpha(list: DrawingList, index: number): number {
	const paint = list.paints[index]

	if (paint === undefined) return 0

	switch (paint.kind) {
		case "solid":
			return rgbaAlpha(paint.color)
		case "pattern":
			return Math.max(rgbaAlpha(paint.foreground), rgbaAlpha(paint.background))
		case "image":
			return list.images[paint.image]?.alpha ?? 0
		case "linear":
		case "path":
		case "gradient":
		case "shaded": {
			const colors = paint.kind === "shaded" ? paint.colors : paint.stops.colors
			let alpha = 0

			for (const color of colors) alpha = Math.max(alpha, rgbaAlpha(color))

			return alpha
		}
	}
}

// A shape's fill and outline as the shared DrawingML painter resolves them (own properties, else the style's theme
// references, alpha and its modulations applied), and the alpha of its picture: undefined for what is not drawn.
interface Painted {
	readonly fill: number | undefined
	// The fill's colour (six hex digits) when it is one opaque colour; undefined for any other fill.
	readonly fillColor: string | undefined
	readonly fillPicture: boolean
	readonly line: number | undefined
	readonly picture: number | undefined
}

function painted(editor: PagedEditor, part: StoryPart, holder: DrawingInfo, shape: DrawingInfo, spPr: number): Painted {
	// Every picture resolves (to no part): only its alpha is read, which a missing picture's placeholder would not keep.
	const context: PaintContext = { list: new DrawingList(), theme: themeOf(editor), images: () => ANY_IMAGE, effects: false }
	const list = context.list
	const reader = drawingReader(part.document, part.reader.namespaces)
	const blipFill = pictureFill(part, shape)
	const image = blipFill < 0 ? -1 : readBlip(context, reader, blipFill)
	const picture = image < 0 ? undefined : (list.images[image]?.alpha ?? 0)

	if (spPr < 0) return { fill: undefined, fillColor: undefined, fillPicture: false, line: undefined, picture }

	const owner = part.document.parent(spPr)
	const style = owner < 0 ? -1 : propertiesOf(reader, owner, "style")
	let fill = shapeFill(context, reader, spPr, styleRef(context, reader, reader.child(style, D.A, "fillRef"), "fill"))

	// A group member's a:grpFill is the group's own fill (a group's grpSpPr); a drawing outside a group has none.
	if (fill === GROUP_PAINT) {
		const top = shape === holder ? -1 : graphicTop(part, holder)
		const group = top < 0 ? -1 : propertiesOf(reader, top, "grpSpPr")

		fill = group < 0 ? undefined : shapeFill(context, reader, group, undefined)
	}

	const ln = reader.child(spPr, D.A, "ln")
	const lnRef = styleRef(context, reader, reader.child(style, D.A, "lnRef"), "line")
	const line = shapeLine(context, reader, ln, lnRef)
	const stroke = line === undefined ? undefined : list.strokes[line.stroke]
	// The width as written (the painter draws a zero width as the thinnest line the device has), own or the theme line's.
	const width =
		ln >= 0 && reader.attr(ln, "w") !== undefined
			? reader.emu(ln, "w", 0)
			: lnRef !== undefined && lnRef.node >= 0 && lnRef.reader.attr(lnRef.node, "w") !== undefined
				? lnRef.reader.emu(lnRef.node, "w", 0)
				: DEFAULT_LINE_EMU
	const filled = fill === undefined || fill < 0 ? undefined : fill
	const paint = filled === undefined ? undefined : list.paints[filled]

	return {
		fill: filled === undefined ? undefined : paintAlpha(list, filled),
		fillColor: paint?.kind === "solid" && rgbaAlpha(paint.color) === 1 ? rgbaHex(paint.color) : undefined,
		fillPicture: paint?.kind === "image",
		// An outline thinner than half a pixel (a zero width included) is not taken as one.
		line: stroke === undefined || !(width / EMU_PER_PX >= MIN_LINE_PX) ? undefined : paintAlpha(list, stroke.paint),
		picture
	}
}

// The story the text box of `shape` (a drawing, or a member of the group drawing `holder`) is laid out as (an edited
// block's text box: its source story), or -1.
function textboxStory(part: StoryPart, holder: DrawingInfo, shape: DrawingInfo): number {
	const top = graphicTop(part, shape)
	const content = top < 0 ? -1 : part.reader.descendant(top, Ns.W, "txbxContent")

	if (content < 0 || holder.item < 0) return -1

	const end = part.end(holder.item)

	for (let item = holder.item + 1; item < end; item++)
		if (part.kind(item) === Item.Textbox && part.node(item) === content) return part.aux[item] ?? -1

	return -1
}

// The middle of a caret on its page: of its height, or of its length when its line runs sideways.
function caretMiddleX(caret: CaretBox): number {
	return caret.turn === undefined ? caret.x : caret.x + (caret.width ?? 0) / 2
}

function caretMiddleY(caret: CaretBox): number {
	return caret.top + caret.height / 2
}

// Whether a shape's text box shows text as it stands now: a character but white space drawn in a colour at least
// `minAlpha` opaque that stands out from what is painted behind it where it is drawn (docxTextBackdrop: the shape's own
// fill, else what lies under the shape). Hidden text (w:vanish, w:specVanish) and revisions the view does not draw
// (deleted and moved-away text; in the original view, inserted and moved-in text) count as none, as do fields
// (instructions are never drawn; a result is not taken as the face), text that is not laid out on a page and text in a
// table, whose cells may paint behind it what is not read here.
function showsText(editor: PagedEditor, part: StoryPart, holder: DrawingInfo, shape: DrawingInfo, minAlpha: number): boolean {
	const story = textboxStory(part, holder, shape)
	const onPages = story < 0 ? undefined : editor.storyOnPages(story)

	if (onPages === undefined) return false

	const { session, geometry } = onPages
	const formats = session.formats
	const hidden = hiddenTypes(editor.view)
	let shown = false

	session.state.doc.descendants((paragraph, paragraphPos) => {
		if (shown || paragraph.type === nodes.table) return false
		if (paragraph.type !== nodes.paragraph) return true

		const format = formats.paragraph(paragraph)

		paragraph.descendants((child, childPos) => {
			if (shown) return false

			const first = child.isText ? (child.text ?? "").search(SHOWN_CHARACTER) : -1

			if (first < 0) return true
			if (hidden.some(type => type.isInSet(child.marks) !== undefined)) return false

			const run = formats.resolvedRun(format, child.marks)

			if (macroButtonHidden(run)) return false

			// The backdrop at the middle of the run's first shown character: between the carets on either side of it.
			const at = paragraphPos + 1 + childPos + first
			const caret = geometry.locate(at, 1)
			const next = caret === undefined ? undefined : geometry.locate(at + 1, -1)
			const pair = next !== undefined && caret !== undefined && next.page === caret.page && next.line === caret.line
			const backdrop =
				caret === undefined
					? undefined
					: docxTextBackdrop(
							editor,
							caret.page,
							pair ? (caretMiddleX(caret) + caretMiddleX(next)) / 2 : caretMiddleX(caret),
							pair ? (caretMiddleY(caret) + caretMiddleY(next)) / 2 : caretMiddleY(caret),
							story
						)

			shown = macroButtonTextShown(run, backdrop, minAlpha)

			return false
		})

		return false
	})

	return shown
}

// The flat colour (six hex digits) painted behind text of story `story` at page point (x, y) of page `pageIndex`: the
// fill of the text box the story is laid out in when it is one; else the fill of the topmost object drawn before the
// text whose box holds the point and that has one (for the body's text, a drawing behind the text (behindDoc); for a
// text box's, any object drawn before that text box, in its layer or a lower one); else, as the page paints all shading
// below every object, the shading painted last there (a paragraph's, a table cell's, row's or table's, wherever it was
// laid out); else the page colour (white without one).
// Undefined when it is not one flat colour (a gradient, a pattern, a picture or a see-through colour, or a drawing that
// is not a shape) or cannot be told (the page or the text box is not laid out): text over it is not taken as shown.
export function docxTextBackdrop(editor: PagedEditor, pageIndex: number, x: number, y: number, story: number): string | undefined {
	const page = editor.page(pageIndex)

	if (page === undefined) return undefined

	const model = editor.edits.model
	const objects = editor.layout.objects
	const decorations = editor.layout.decorations
	const inside = (box: PageBox, px: number, py: number): boolean =>
		px >= box.x && px <= box.x + box.width && py >= box.y && py <= box.y + box.height
	const textbox = model.stories[story]?.kind === "textbox"
	// The body's text is drawn over only the drawings placed apart behind it, which never sit on its lines.
	const placed = textbox ? placedObjects(page, objects) : floatingObjects(page)
	let holder: Placed | undefined
	let holderAt = -1

	if (textbox) {
		for (let o = 0; o < placed.length; o++) {
			const entry = placed[o] as Placed

			if (objects.textboxes[entry.id]?.includes(story) === true && inside(entry.box, x, y)) {
				holder = entry
				holderAt = o
			}
		}

		if (holder === undefined) return undefined
	}

	if (holder !== undefined) {
		const own = objectFill(editor, holder.id)

		if (own !== null) return own
	}

	// The fill of the front object drawn before the text under the point (layer by layer, each in slot order) whose box
	// holds the point and that paints one. Text of the body is drawn over the drawings behind it; a text box's text over
	// every object drawn before its own, whatever their layers. The page paints all shading, that laid out inside text
	// boxes included, below every object, so no shading is taken while a fill lies under the point.
	const layer = holder?.layer ?? Layer.BEHIND
	const slot = holder === undefined ? placed.length : holderAt

	for (let l = layer; l >= Layer.BEHIND; l--) {
		for (let o = (l === layer ? slot : placed.length) - 1; o >= 0; o--) {
			const entry = placed[o] as Placed

			if (entry.layer !== l || !inside(entry.box, x, y)) continue

			const fill = objectFill(editor, entry.id)

			if (fill !== null) return fill
		}
	}

	// Then the topmost shading under the point: the page paints every shading in one layer in index order, whatever
	// story or text box it was laid out in, so the last one painted there is what shows.
	for (let g = page.graphicCount - 1; g >= 0; g--) {
		if (page.graphicInts[g * GRAPHIC_INTS + GraphicInt.KIND] !== PageGraphic.SHADING) continue

		const f = g * GRAPHIC_FLOATS
		const box = {
			x: page.graphicFloats[f] ?? 0,
			y: page.graphicFloats[f + 1] ?? 0,
			width: page.graphicFloats[f + 2] ?? 0,
			height: page.graphicFloats[f + 3] ?? 0
		}

		if (!inside(box, x, y)) continue

		const value = decorations[(page.graphicInts[g * GRAPHIC_INTS + GraphicInt.KEY] ?? 0) - 1]

		return value?.kind === "color" && HEX.test(value.color) ? value.color : undefined
	}

	const color = editor.layout.pageColor()

	return color === "" ? "FFFFFF" : HEX.test(color) ? color : undefined
}

// The objects a page places apart (floating), in drawing order.
function floatingObjects(page: PageDisplayList): Placed[] {
	const out: Placed[] = []

	for (let o = 0; o < page.objectCount; o++) {
		const f = o * OBJECT_FLOATS

		out.push({
			id: page.objectInts[o * OBJECT_INTS] ?? -1,
			layer: page.objectInts[o * OBJECT_INTS + 1] ?? Layer.TEXT,
			box: {
				x: page.objectFloats[f] ?? 0,
				y: page.objectFloats[f + 1] ?? 0,
				width: page.objectFloats[f + 2] ?? 0,
				height: page.objectFloats[f + 3] ?? 0
			}
		})
	}

	return out
}

// The fill of the shape placed as object `id`, as drawn now: its colour when it is one opaque colour, null for none
// (or a wholly see-through one), undefined for any other, and for an object that is not a shape (a picture, a chart, a
// group, a VML shape).
function objectFill(editor: PagedEditor, id: number): string | undefined | null {
	const objects = editor.layout.objects
	const partIndex = objects.parts[id] ?? -1
	const item = objects.items[id] ?? -1
	const part = editor.edits.model.parts[partIndex]

	if (part === undefined || item < 0 || objects.kinds[id] !== ObjectKind.DRAWING) return undefined

	const context = editor.session.context
	const drawing = context.model.drawings.find(entry => entry?.part === partIndex && entry.item === item)

	if (drawing?.graphic !== "shape") return undefined

	const pos = positionIn(editor.body.edits, part, item)
	const node = pos === undefined ? undefined : editor.body.session.state.doc.nodeAt(pos)

	return docxShapeFill(
		editor,
		drawing,
		node === undefined || node === null || node.type !== nodes.drawing ? undefined : drawingState(context, node).fill
	)
}

// The fill of source drawing `drawing` with the fill an edit gave it (DrawingState.fill): its colour when it is one opaque
// colour, null for none (or a wholly see-through one), undefined for any other and for a drawing that is not a shape.
export function docxShapeFill(editor: PagedEditor, drawing: DrawingInfo, edited: DocxShapeColor | undefined): string | undefined | null {
	const part = partOf(editor, drawing)

	if (part === undefined || drawing.graphic !== "shape") return undefined
	if (edited !== undefined) return edited === "none" ? null : HEX.test(edited) ? edited : undefined

	const source = painted(editor, part, drawing, drawing, shapeProperties(part, drawing))

	if (source.fill === undefined || source.fill === 0) return null

	return source.fillColor
}

interface Bound {
	readonly node: Node
	readonly drawing: DrawingInfo
	// What was pressed: the drawing, or the member of a group drawing under the press.
	readonly shape: DrawingInfo
	readonly part: StoryPart
	readonly target: string
}

const MEMBER_PART = "member:"
const FULL_TURN = 21_600_000
// The members a group's press can land on (its own groups' members are not taken apart here).
const PRESSED_MEMBERS: ReadonlySet<string> = new Set(["wsp", "pic"])

// The member of source group drawing `drawing` (its node `node`, drawn in page box `box`) under page point (x, y): the
// front one whose own box, turned as drawn, holds the point; -1 for none, and for a group turned as a whole (its
// members' boxes are not taken through its turn here).
function memberAt(
	editor: PagedEditor,
	node: Node,
	drawing: DrawingInfo,
	part: StoryPart,
	box: { readonly x: number; readonly y: number; readonly width: number; readonly height: number },
	x: number,
	y: number
): number {
	const context = editor.session.context
	const document = part.document
	const group = readMemberXfrm(document, graphicTransform(part, drawing))
	const top = graphicTop(part, drawing)

	if (group === undefined || top < 0 || group.rot % FULL_TURN !== 0 || drawingState(context, node).rot % 360 !== 0) return -1
	if (!(group.cx > 0 && group.cy > 0 && box.width > 0 && box.height > 0)) return -1

	// The point in the group's parent space (EMU), where memberInParent places its members.
	const px = group.x + ((x - box.x) / box.width) * group.cx
	const py = group.y + ((y - box.y) / box.height) * group.cy
	let found = -1

	for (let child = document.firstChildElement(top); child >= 0; child = document.nextSiblingElement(child)) {
		if (!PRESSED_MEMBERS.has(document.localName(child))) continue

		const member = memberDrawing(context, drawing.part, child)
		const own = member === undefined ? undefined : readMemberXfrm(document, graphicTransform(part, member))

		if (own === undefined) continue

		const placed = memberInParent(group, own, false)
		const angle = (-placed.rot / 60_000) * (Math.PI / 180)
		const dx = px - (placed.x + placed.cx / 2)
		const dy = py - (placed.y + placed.cy / 2)
		const along = dx * Math.cos(angle) - dy * Math.sin(angle)
		const across = dx * Math.sin(angle) + dy * Math.cos(angle)

		// Later members are drawn in front.
		if (Math.abs(along) <= placed.cx / 2 && Math.abs(across) <= placed.cy / 2) found = child
	}

	return found
}

// The source drawing at `pos` of the story `hit` names (the one being edited, or the body while a text box of it is),
// its node and its part.
function sourceAt(
	editor: PagedEditor,
	hit: ObjectHit
): { readonly node: Node; readonly drawing: DrawingInfo; readonly part: StoryPart } | undefined {
	const session =
		hit.story === editor.activeStory
			? editor.session
			: hit.story === editor.body.session.story.story.index
				? editor.body.session
				: undefined
	const node = session?.state.doc.nodeAt(hit.pos)

	if (node === undefined || node === null || node.type !== nodes.drawing) return undefined

	const drawing = sourceDrawing(editor.session.context, node)
	const part = drawing === undefined ? undefined : partOf(editor, drawing)

	return drawing === undefined || part === undefined ? undefined : { node, drawing, part }
}

// The bound drawing at `pos` of the story `hit` names, with its binding;
// undefined when it carries none. A group drawing is pressed on the member `hit` names (its part), whose own binding
// comes before the group's.
function boundDrawing(editor: PagedEditor, hit: ObjectHit): Bound | undefined {
	const source = hit.kind === "macroDrawing" ? sourceAt(editor, hit) : undefined

	if (source === undefined) return undefined

	const { node, drawing, part } = source
	const context = editor.session.context

	if (drawing.graphic !== "group") {
		const target = bindingOf(part, drawing)

		return target === undefined ? undefined : { node, drawing, shape: drawing, part, target }
	}

	const element = hit.part?.startsWith(MEMBER_PART) === true ? Number(hit.part.slice(MEMBER_PART.length)) : Number.NaN
	const top = graphicTop(part, drawing)

	if (!Number.isInteger(element) || element < 0 || top < 0 || part.document.parent(element) !== top) return undefined
	if (!PRESSED_MEMBERS.has(part.document.localName(element))) return undefined

	const shape = memberDrawing(context, drawing.part, element)
	const target = shape === undefined ? undefined : (bindingOf(part, shape) ?? bindingOf(part, drawing))

	return shape === undefined || target === undefined ? undefined : { node, drawing, shape, part, target }
}

// The bound drawing at `pos` of the story `hit` names, as drawn now (its fill, outline and text as edits left them),
// text drawn below `minAlpha` opacity counting as none; undefined when it carries no binding.
export function docxMacroDrawing(editor: PagedEditor, hit: ObjectHit, minAlpha: number): DocxMacroDrawing | undefined {
	const bound = boundDrawing(editor, hit)

	if (bound === undefined) return undefined

	const { node, drawing, shape, part, target } = bound
	const context = editor.session.context
	// A group member as its source has it: edits change a group as a whole.
	const state = shape === drawing ? drawingState(context, node) : undefined
	const spPr = shapeProperties(part, shape)
	const source = painted(editor, part, drawing, shape, spPr)
	const name = shape.docPr < 0 ? "" : (part.reader.attr(shape.docPr, Ns.None, "name") ?? "")
	const shownPicture = (alpha: number | undefined): boolean => alpha !== undefined && alpha >= minAlpha

	return {
		target,
		name,
		hidden: drawing.hidden || shape.hidden,
		fillAlpha: state?.fill === undefined ? source.fill : state.fill === "none" ? undefined : 1,
		lineAlpha: state?.line === undefined ? source.line : state.line === "none" ? undefined : 1,
		visibleText: showsText(editor, part, drawing, shape, minAlpha),
		picture: shownPicture(source.picture) || (state?.fill === undefined && source.fillPicture && shownPicture(source.fill))
	}
}

// The front drawing under a page point when it carries a binding: where it is drawn (its text box's text too), a
// drawing behind the text only where no line of text is.
function macroDrawingHit(editor: PagedEditor, pageIndex: number, x: number, y: number): ObjectHit | undefined {
	const page = editor.page(pageIndex)

	if (page === undefined) return undefined

	const objects = editor.layout.objects
	const placed = placedObjects(page, objects)
	let front: { placed: Placed; order: number; turn: number; found: PlacedDrawing | undefined } | undefined

	for (let o = 0; o < placed.length; o++) {
		const entry = placed[o] as Placed
		const { id, layer, box } = entry

		if (objects.kinds[id] !== ObjectKind.DRAWING && objects.kinds[id] !== ObjectKind.VML) continue
		if (!mayReach(objects, id, box, x, y, 0)) continue

		const found = placedDrawing(editor, id)
		const turn = found === undefined ? 0 : floatTurn(objects, id, drawingState(editor.session.context, found.node))
		const [ownX, ownY] = turnedBack(box, turn, x, y)

		if (ownX < box.x || ownX > box.x + box.width || ownY < box.y || ownY > box.y + box.height) continue
		if (layer === Layer.BEHIND && onText(page, x, y)) continue
		if (front === undefined || layer > front.placed.layer || (layer === front.placed.layer && o > front.order))
			front = { placed: entry, order: o, turn, found }
	}

	if (front === undefined || objects.kinds[front.placed.id] !== ObjectKind.DRAWING) return undefined

	const found = front.found

	if (found === undefined) return undefined

	// A group's members are found by its box as placed (memberAt).
	const box = front.placed.box
	const hit: ObjectHit = { kind: "macroDrawing", story: found.story.story.story.index, pos: found.pos, box }
	const pressed: ObjectHit = { ...(groupPress(editor, hit, x, y) ?? hit), box: turnedBounds(box, front.turn) }

	return boundDrawing(editor, pressed) === undefined ? undefined : pressed
}

// Asked only when a view takes macro presses (macros enabled for the document).
export const MACRO_DRAWING_HITS: readonly ObjectHitProvider[] = [{ kind: "macroDrawing", hit: macroDrawingHit, onRequest: true }]

// A press on a source group drawing as one on the member under it (the hit's part); undefined for any other drawing.
function groupPress(editor: PagedEditor, hit: ObjectHit, x: number, y: number): ObjectHit | undefined {
	const source = sourceAt(editor, hit)

	if (source?.drawing.graphic !== "group" || hit.box === undefined) return undefined

	const member = memberAt(editor, source.node, source.drawing, source.part, hit.box, x, y)

	return { ...hit, part: `${MEMBER_PART}${String(member)}` }
}
