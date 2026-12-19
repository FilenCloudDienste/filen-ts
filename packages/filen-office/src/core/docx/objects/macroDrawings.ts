import type { Node } from "prosemirror-model"
import { basicTriggerTarget } from "../../macros/basic/odf"
import { docxSchema } from "../edit/schema"
import { Layer, ObjectKind } from "../layout/index"
import { Item, type StoryPart } from "../model/index"
import { macroButtonHidden, macroButtonTextShown } from "../model/macroButton"
import { Ns } from "../model/namespaces"
import type { DrawingInfo } from "../model/drawings"
import type { PagedEditor } from "../paged/editor"
import { hiddenTypes } from "../paged/queries"
import type { StoryEdits } from "../paged/edits"
import type { ObjectHit, ObjectHitProvider } from "../paged/objects"
import { memberInParent, readMemberXfrm } from "../../drawingml/memberTransform"
import { drawingState, graphicTop, graphicTransform, memberDrawing, pictureFill, shapeProperties, sourceDrawing } from "./edit"
import { onText, placedObjects, positionIn, type Placed } from "./hits"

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

const ALPHA_WHOLE = 100_000
const SHOWN_CHARACTER = /\S/u
const nodes = docxSchema.nodes
const FILLS: ReadonlySet<string> = new Set(["gradFill", "pattFill", "blipFill", "grpFill"])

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

// The alpha of the colour inside a fill element (a:solidFill): its a:alpha, else opaque.
function colourAlpha(part: StoryPart, fill: number): number {
	const document = part.document
	const colour = document.firstChildElement(fill)

	if (colour < 0) return 1

	for (let child = document.firstChildElement(colour); child >= 0; child = document.nextSiblingElement(child)) {
		if (part.reader.is(child, Ns.A, "alpha")) {
			const value = Number(part.reader.attr(child, Ns.None, "val"))

			return Number.isFinite(value) ? Math.max(0, Math.min(1, value / ALPHA_WHOLE)) : Number.NaN
		}
	}

	return 1
}

// A fill (a:spPr's own, or an a:ln's) as an alpha: undefined for a:noFill, the colour's for a:solidFill, opaque for
// any other; `missing` when it names none.
function fillAlpha(part: StoryPart, owner: number, missing: number | undefined): number | undefined {
	const document = part.document

	for (let child = document.firstChildElement(owner); child >= 0; child = document.nextSiblingElement(child)) {
		if (part.reader.group(child) !== Ns.A) continue

		const local = document.localName(child)

		if (local === "noFill") return undefined
		if (local === "solidFill") return colourAlpha(part, child)
		if (FILLS.has(local)) return 1
	}

	return missing
}

// Whether the shape's style (wps:style) names a theme fill or line (`ref`: fillRef or lnRef, idx past 0).
function styleRef(part: StoryPart, spPr: number, ref: "fillRef" | "lnRef"): boolean {
	const parent = part.document.parent(spPr)
	const style = parent < 0 ? -1 : part.reader.child(parent, Ns.Wps, "style")
	const found = style < 0 ? -1 : part.reader.child(style, Ns.A, ref)

	return found >= 0 && Number(part.reader.attr(found, Ns.None, "idx") ?? "0") > 0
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

// Whether a shape's text box shows text as it stands now: a character but white space drawn in a colour at least
// `minAlpha` opaque that stands out from the page (the shape's own fill counts apart). Hidden text (w:vanish,
// w:specVanish) and revisions the view does not draw (deleted and moved-away text; in the original view, inserted and
// moved-in text) count as none, as do fields (instructions are never drawn; a result is not taken as the face).
function showsText(editor: PagedEditor, part: StoryPart, holder: DrawingInfo, shape: DrawingInfo, minAlpha: number): boolean {
	const story = textboxStory(part, holder, shape)
	const session = story < 0 ? undefined : editor.storySession(story)

	if (session === undefined) return false

	const formats = session.formats
	const page = editor.layout.pageColor()
	const hidden = hiddenTypes(editor.view)
	let shown = false

	session.state.doc.descendants(paragraph => {
		if (shown) return false
		if (paragraph.type !== nodes.paragraph) return true

		const format = formats.paragraph(paragraph)

		paragraph.descendants(child => {
			if (shown) return false
			if (!child.isText || !SHOWN_CHARACTER.test(child.text ?? "")) return true
			if (hidden.some(type => type.isInSet(child.marks) !== undefined)) return false

			const run = formats.resolvedRun(format, child.marks)

			shown = !macroButtonHidden(run) && macroButtonTextShown(run, format.props.shading, page, minAlpha)

			return false
		})

		return false
	})

	return shown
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
	const line = spPr < 0 ? -1 : part.reader.child(spPr, Ns.A, "ln")
	const sourceFill = spPr < 0 ? undefined : fillAlpha(part, spPr, styleRef(part, spPr, "fillRef") ? 1 : undefined)
	const lineWidth = line < 0 ? undefined : Number(part.reader.attr(line, Ns.None, "w") ?? "1")
	const sourceLine =
		spPr < 0
			? undefined
			: line < 0
				? styleRef(part, spPr, "lnRef")
					? 1
					: undefined
				: lineWidth === 0
					? undefined
					: fillAlpha(part, line, styleRef(part, spPr, "lnRef") ? 1 : undefined)
	const name = shape.docPr < 0 ? "" : (part.reader.attr(shape.docPr, Ns.None, "name") ?? "")

	return {
		target,
		name,
		hidden: drawing.hidden || shape.hidden,
		fillAlpha: state?.fill === undefined ? sourceFill : state.fill === "none" ? undefined : 1,
		lineAlpha: state?.line === undefined ? sourceLine : state.line === "none" ? undefined : 1,
		visibleText: showsText(editor, part, drawing, shape, minAlpha),
		picture: shape.graphic === "picture" || pictureFill(part, shape) >= 0
	}
}

// The front drawing under a page point when it carries a binding: inside its box (its text box's text too), a drawing
// behind the text only where no line of text is.
function macroDrawingHit(editor: PagedEditor, pageIndex: number, x: number, y: number): ObjectHit | undefined {
	const page = editor.page(pageIndex)

	if (page === undefined) return undefined

	const objects = editor.layout.objects
	const parts = editor.edits.model.parts
	const stories: readonly StoryEdits[] = editor.story === editor.body.edits ? [editor.story] : [editor.story, editor.body.edits]
	const placed = placedObjects(page, objects)
	let front: { placed: Placed; order: number } | undefined

	for (let o = 0; o < placed.length; o++) {
		const entry = placed[o] as Placed
		const { id, layer, box } = entry

		if (objects.kinds[id] !== ObjectKind.DRAWING && objects.kinds[id] !== ObjectKind.VML) continue
		if (x < box.x || x > box.x + box.width || y < box.y || y > box.y + box.height) continue
		if (layer === Layer.BEHIND && onText(page, x, y)) continue
		if (front === undefined || layer > front.placed.layer || (layer === front.placed.layer && o > front.order))
			front = { placed: entry, order: o }
	}

	if (front === undefined || objects.kinds[front.placed.id] !== ObjectKind.DRAWING) return undefined

	const part = parts[objects.parts[front.placed.id] ?? -1]
	const item = objects.items[front.placed.id] ?? -1

	if (part === undefined || item < 0) return undefined

	for (const story of stories) {
		const pos = positionIn(story, part, item)

		if (pos === undefined) continue

		const box = front.placed.box
		const hit: ObjectHit = { kind: "macroDrawing", story: story.story.story.index, pos, box }
		const pressed = groupPress(editor, hit, x, y) ?? hit

		return boundDrawing(editor, pressed) === undefined ? undefined : pressed
	}

	return undefined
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
