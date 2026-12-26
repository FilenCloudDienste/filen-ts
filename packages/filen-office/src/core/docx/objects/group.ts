import { closeHistory } from "prosemirror-history"
import { Fragment, Slice, type Node, type ResolvedPos } from "prosemirror-model"
import {
	NodeSelection,
	Selection,
	SelectionRange,
	TextSelection,
	type EditorState,
	type SelectionBookmark,
	type Transaction
} from "prosemirror-state"
import type { Mappable } from "prosemirror-transform"
import type { DocxEditContext } from "../edit/context"
import { registerSelection } from "../edit/jsonIds"
import { markCommand } from "../edit/invariants/index"
import type { DocumentCommandContext } from "../edit/registry"
import { NO_SOURCE, docxSchema } from "../edit/schema"
import { cellOverrides, propertySource } from "../edit/tables/map"
import { drawingStory } from "../model/story"
import { memberInParent, readMemberXfrm } from "../../drawingml/memberTransform"
import { memberFactors } from "../../drawingml/unturnedBox"
import type { Xfrm } from "../../presentation/model"
import { LINE_FLOATS, LINE_INTS, LineFloat, LineInt } from "../../text/index"
import { SOURCE_MARK_FLOATS, SourceMark } from "../layout/index"
import {
	TURN_INTS,
	TurnFlag,
	TurnInt,
	textDirectionLeftToRight,
	textDirectionTurn,
	turnMatrixAt,
	turnsOf,
	unturnX,
	unturnY
} from "../layout/turns"
import { Ns } from "../model/namespaces"
import type { DrawingInfo } from "../model/drawings"
import { Item, type StoryPart } from "../model/index"
import { sectionPropsAt } from "../stories/bodySection"
import {
	EMU_PER_PX,
	changedEdit,
	drawingEdit,
	drawingState,
	drawingZ,
	graphicTop,
	graphicTransform,
	isNewGroup,
	isNewMember,
	isNewPicture,
	isNewShape,
	memberDrawing,
	memberSource,
	sourceDrawing,
	sourceFactsOf,
	type DrawingEdit,
	type DrawingState
} from "./edit"
import { drawingPageBoxes, placedObjects, positionIn, type PageBox } from "./hits"

// Several floating drawings selected at once (shift and a press on each), and grouping them: the members become one
// group (wpg:wgp, [MS-DOCX] 2.6.3) floating where they were on their page, each placed in the group's own space; the
// group is resized, turned and placed as one, and ungrouped back into its members where the group put them. A group of
// the source (and a group member taken out of one) comes apart too: each member a drawing of its own, its transform
// composed with the group's.

const nodes = docxSchema.nodes
// ST_PositiveCoordinate as commands bound it.
const MAX_EXTENT = 2147483647
const MAX_Z = 0x7fffffff

// A selection of two or more drawings of a story (each a range over its node).
export class DrawingsSelection extends Selection {
	readonly positions: readonly number[]

	// `positions`: two or more drawing nodes' positions, in document order (drawingsSelection makes one).
	constructor(doc: Node, positions: readonly number[]) {
		const ranges = positions.map(pos => new SelectionRange(doc.resolve(pos), doc.resolve(pos + 1)))
		const first = ranges[0] as SelectionRange
		const last = ranges[ranges.length - 1] as SelectionRange

		super(first.$from, last.$to, ranges)
		this.positions = positions
	}

	override map(doc: Node, mapping: Mappable): Selection {
		const kept: number[] = []

		for (const pos of this.positions) {
			const result = mapping.mapResult(pos, 1)

			if (!result.deleted && doc.nodeAt(result.pos)?.type === nodes.drawing) kept.push(result.pos)
		}

		return drawingsSelection(doc, kept) ?? Selection.near(doc.resolve(Math.min(mapping.map(this.head), doc.content.size)))
	}

	override eq(other: Selection): boolean {
		return (
			other instanceof DrawingsSelection &&
			other.positions.length === this.positions.length &&
			other.positions.every((pos, k) => pos === this.positions[k])
		)
	}

	// The drawings themselves (a copy holds them, not what lies between).
	override content(): Slice {
		return new Slice(Fragment.fromArray(this.positions.map(pos => this.$from.doc.nodeAt(pos) as Node)), 0, 0)
	}

	override toJSON(): { type: string; positions: number[] } {
		return { type: "docxDrawings", positions: [...this.positions] }
	}

	static override fromJSON(doc: Node, json: { positions?: unknown }): Selection {
		const positions = Array.isArray(json.positions) ? json.positions.filter((pos): pos is number => Number.isInteger(pos)) : []

		return drawingsSelection(doc, positions) ?? Selection.atStart(doc)
	}

	override getBookmark(): SelectionBookmark {
		return new DrawingsBookmark(this.positions)
	}
}

class DrawingsBookmark implements SelectionBookmark {
	private readonly positions: readonly number[]

	constructor(positions: readonly number[]) {
		this.positions = positions
	}

	map(mapping: Mappable): SelectionBookmark {
		return new DrawingsBookmark(this.positions.map(pos => mapping.map(pos, 1)))
	}

	resolve(doc: Node): Selection {
		const kept = this.positions.filter(pos => pos >= 0 && pos < doc.content.size && doc.nodeAt(pos)?.type === nodes.drawing)

		return drawingsSelection(doc, kept) ?? Selection.atStart(doc)
	}
}

registerSelection("docxDrawings", DrawingsSelection)

// The selection of the drawings at `positions` (a node selection for one); undefined for none.
export function drawingsSelection(doc: Node, positions: readonly number[]): Selection | undefined {
	const sorted = [...new Set(positions)].sort((a, b) => a - b)

	if (sorted.length === 0) return undefined
	if (sorted.length === 1) return NodeSelection.create(doc, sorted[0] as number)

	return new DrawingsSelection(doc, sorted)
}

// The drawings the selection is: those of a drawings selection, the one of a node selection of a drawing, else none.
export function selectedDrawingPositions(state: EditorState): readonly number[] {
	const selection = state.selection

	if (selection instanceof DrawingsSelection) return selection.positions
	if (selection instanceof NodeSelection && selection.node.type === nodes.drawing) return [selection.from]

	return []
}

// The selection with drawing `pos` added to the drawings selected, or taken out when it is one of them.
export function toggledDrawing(state: EditorState, pos: number): Selection {
	const current = selectedDrawingPositions(state)
	const next = current.includes(pos) ? current.filter(each => each !== pos) : [...current, pos]

	return drawingsSelection(state.doc, next) ?? TextSelection.create(state.doc, pos)
}

// ---- in table cells -------------------------------------------------------------------------------------------------

// The frames of a page a drawing laid out in its table cell takes the cell for (ST_RelFromH, ST_RelFromV).
const CELL_FRAMES: ReadonlySet<string> = new Set(["page", "margin"])

// How far below a drawing's top the paragraph top it is aligned to lies, as a part of its height (ST_AlignV).
const ALIGNED: Readonly<Record<string, number>> = { top: 0, center: 0.5, bottom: 1 }

// Whether the lines of the sideways frame holding `$pos` follow each other left to right (tbLrV): layout mirrors the
// frame across them (PageOutput.mirrorSince). `section`: the frame is its section's page, else a table cell's.
function mirroredFrame(context: DocumentCommandContext, $pos: ResolvedPos, section: boolean): boolean {
	const part = context.session.story.part
	const store = context.context.store

	if (section) return textDirectionLeftToRight(sectionPropsAt(context.context, part, $pos.doc, $pos.pos).textDirection)

	for (let d = $pos.depth; d > 0; d--) {
		const cell = $pos.node(d)

		if (cell.type !== nodes.table_cell) continue

		const source = propertySource(part, cell, Item.Cell)
		const own = source === NO_SOURCE ? undefined : store.cell(part.document, part.cells.tcPr[part.aux[source] ?? -1] ?? -1)
		const direction = cellOverrides(cell).textDirection ?? own?.textDirection

		// The innermost sideways cell's.
		if (textDirectionTurn(direction) !== 0) return textDirectionLeftToRight(direction)
	}

	return false
}

interface Placement {
	// Offsets from the anchor's column and paragraph do not run as drawingPageBoxes gives boxes: they are along the turned
	// page of a sideways section, or across a mirrored cell.
	readonly turned: boolean
	readonly inCell: boolean
	// What places a new drawing of `cx` by `cy` at (x, y) of the page (EMUs, before a turn of its own).
	at(x: number, y: number, cx: number, cy: number): Required<Pick<DrawingEdit, "relH" | "relV" | "posX" | "posY">>
}

function onPage(x: number, y: number): ReturnType<Placement["at"]> {
	return { relH: "page", relV: "page", posX: x, posY: y }
}

// How a new drawing anchored at `pos` is placed where page `index` shows it, given as drawingPageBoxes gives a box: on
// the page, or in a table from its cell's column and its paragraph. A new frame is laid out in its cell (layoutInCell),
// where an offset from the page counts from the cell too.
function placement(context: DocumentCommandContext, pos: number, index: number): Placement {
	const editor = context.editor
	const $pos = context.session.state.doc.resolve(pos)
	const first = editor.geometry.locate($pos.start(), 1)
	const lines = first === undefined ? undefined : editor.page(first.page)
	const page = editor.page(index)

	if (first === undefined || lines === undefined || page === undefined) return { turned: false, inCell: false, at: onPage }

	const { lineFloats, lineInts, lineCount } = lines.text
	const turn = turnsOf(lines.turnCount, lines.turnInts, lineCount, TurnInt.LINE_FROM)?.[first.line] ?? -1
	// The drawings of a sideways section stand upright on its page; those of a sideways cell are given in its frame.
	const sideways = turn >= 0 && ((lines.turnInts[turn * TURN_INTS + TurnInt.FLAGS] ?? 0) & TurnFlag.UPRIGHT_OBJECTS) !== 0
	let inCell = false

	for (let d = $pos.depth; d > 0 && !inCell; d--) inCell = $pos.node(d).type === nodes.table_cell

	if (!inCell) return { turned: sideways, inCell, at: onPage }

	const matrix = sideways ? turnMatrixAt(lines.turnFloats, lines.turnInts, turn) : undefined
	const mirrored = turn >= 0 && mirroredFrame(context, $pos, sideways)
	const inFrame = (at: PageBox): PageBox => {
		if (matrix === undefined) return at

		const x0 = unturnX(matrix, at.x, at.y)
		const y0 = unturnY(matrix, at.x, at.y)
		const x1 = unturnX(matrix, at.x + at.width, at.y + at.height)
		const y1 = unturnY(matrix, at.x + at.width, at.y + at.height)

		return { x: Math.min(x0, x1), y: Math.min(y0, y1), width: Math.abs(x1 - x0), height: Math.abs(y1 - y0) }
	}
	// How far down the frame a box starts, as layout has it (up to what mirroring moves everything by).
	const startOf = (y: number, height: number): number => (mirrored ? -(y + height) : y)
	const source = lineInts[first.line * LINE_INTS + LineInt.SOURCE] ?? -1
	const start = lines.sourceMarks[source * SOURCE_MARK_FLOATS + SourceMark.START] ?? Number.NaN
	const left = Number.isFinite(start) ? start : editor.geometry.columnBox(lines, first.line).left
	const line = first.line * LINE_FLOATS
	// The line's own top, not the caret's: sideways text and its drawings are placed in a frame of their own.
	const pushed = lines.sourceMarks[source * SOURCE_MARK_FLOATS + SourceMark.PUSHED] ?? Number.NaN
	let top =
		first.page === index
			? startOf(lineFloats[line + LineFloat.TOP] ?? 0, lineFloats[line + LineFloat.HEIGHT] ?? 0) - (Number.isNaN(pushed) ? 0 : pushed)
			: Infinity

	// Drawings the text wraps around push its first line down, and one that may not overlap them moves down itself: the
	// highest place any of them gives is the paragraph's top.
	const objects = editor.layout.objects

	for (const { id, box } of placedObjects(page, objects)) {
		const spec = objects.floats[id]
		const part = editor.edits.model.parts[objects.parts[id] ?? -1]

		if (spec === undefined || part === undefined) continue
		if (spec.verticalFrom !== "paragraph" && !(spec.layoutInCell && CELL_FRAMES.has(spec.verticalFrom))) continue

		const own = inFrame(box)
		const below = spec.verticalAlign === undefined ? -spec.verticalOffset : (ALIGNED[spec.verticalAlign] ?? Number.NaN) * own.height
		const at = Number.isNaN(below) ? undefined : positionIn(editor.story, part, objects.items[id] ?? -1)

		if (at !== undefined && at >= $pos.start() && at < $pos.end()) top = Math.min(top, startOf(own.y, own.height) + below)
	}

	if (top === Infinity) return { turned: false, inCell: false, at: onPage }

	return {
		turned: sideways || mirrored,
		inCell,
		at: (x, y, cx, cy) => {
			const box = inFrame({ x: x / EMU_PER_PX, y: y / EMU_PER_PX, width: cx / EMU_PER_PX, height: cy / EMU_PER_PX })

			return {
				relH: "column",
				relV: "paragraph",
				posX: Math.round((box.x - left) * EMU_PER_PX),
				posY: Math.round((startOf(box.y, box.height) - top) * EMU_PER_PX)
			}
		}
	}
}

// Where the drawings at `positions` are drawn on one page: a header's or footer's, which every page showing it draws
// (each where its own margins put it), on the page the first is edited on.
function shownBoxes(context: DocumentCommandContext, positions: readonly number[]): ReturnType<typeof drawingPageBoxes> {
	const editor = context.editor
	const first = context.session.story.story.kind === "body" ? undefined : positions[0]

	return drawingPageBoxes(editor, positions, first === undefined ? undefined : editor.geometry.locate(first)?.page)
}

// ---- grouping -----------------------------------------------------------------------------------------------------

interface Member {
	readonly pos: number
	readonly node: Node
	readonly z: number
}

// Whether drawing `node` can be a member of a group: a floating picture, shape, text box or group this editor made,
// or a source one of the story's part whose DrawingML it can copy (a picture, a shape or a group with a transform
// of its own; never a chart, diagram, canvas, ink or VML shape).
function groupable(context: DocxEditContext, node: Node, part: number): boolean {
	const state = drawingState(context, node)

	if (state.wrap === "inline" || !state.placeable) return false
	if (isNewPicture(node) || isNewShape(node) || isNewGroup(node)) return true
	// A member taken out of a group: its markup is its part's.
	if (isNewMember(node)) return drawingEdit(node)?.part === part

	const drawing = sourceDrawing(context, node)
	const storyPart = drawing === undefined ? undefined : context.model.parts[drawing.part]

	return (
		drawing !== undefined &&
		storyPart !== undefined &&
		drawing.part === part &&
		(drawing.graphic === "picture" || drawing.graphic === "shape" || drawing.graphic === "group") &&
		graphicTransform(storyPart, drawing) >= 0
	)
}

function membersOf(context: DocumentCommandContext): Member[] | undefined {
	const session = context.session
	const state = session.state

	if (session.readOnly || !drawingStory(session.story.story.kind) || !(state.selection instanceof DrawingsSelection)) return undefined

	const part = session.story.part.index
	const members: Member[] = []

	for (const pos of state.selection.positions) {
		const node = state.doc.nodeAt(pos)

		if (node?.type !== nodes.drawing || !groupable(context.context, node, part)) return undefined

		members.push({ pos, node, z: drawingZ(context.context, node) })
	}

	return members.length >= 2 ? members : undefined
}

export function canGroup(context: DocumentCommandContext): boolean {
	return membersOf(context) !== undefined
}

// The transaction grouping the drawings selected: one group where they are on their page (all on one page; placed from
// its cell when anchored in a table), floating as the first of them does and anchored where it is, above them all; its
// members in their stacking order. Null when they cannot be grouped or are not laid out.
export function groupDrawings(context: DocumentCommandContext): Transaction | null {
	const members = membersOf(context)

	if (members === undefined) return null

	const edit = context.context
	const boxes = shownBoxes(
		context,
		members.map(member => member.pos)
	)
	const placed: { readonly member: Member; readonly x: number; readonly y: number; readonly cx: number; readonly cy: number }[] = []
	let page: number | undefined

	for (const member of members) {
		const found = boxes.get(member.pos)
		const state = drawingState(edit, member.node)

		if (found === undefined || (page !== undefined && found.page !== page)) return null

		page = found.page

		// The middle of what the page shows (a turn keeps it), the extent around it.
		const middleX = (found.box.x + found.box.width / 2) * EMU_PER_PX
		const middleY = (found.box.y + found.box.height / 2) * EMU_PER_PX

		placed.push({ member, x: Math.round(middleX - state.cx / 2), y: Math.round(middleY - state.cy / 2), cx: state.cx, cy: state.cy })
	}

	const left = Math.min(...placed.map(item => item.x))
	const top = Math.min(...placed.map(item => item.y))
	const width = Math.max(...placed.map(item => item.x + item.cx)) - left
	const height = Math.max(...placed.map(item => item.y + item.cy)) - top

	if (page === undefined || !(width >= 1 && height >= 1 && width <= MAX_EXTENT && height <= MAX_EXTENT)) return null

	const first = members[0] as Member
	const ordered = [...placed].sort((a, b) => a.member.z - b.member.z || a.member.pos - b.member.pos)
	const group = ordered.map(item =>
		item.member.node.type.create(
			{
				...item.member.node.attrs,
				overrides: Object.freeze({
					...(drawingEdit(item.member.node) ?? {}),
					posX: item.x - left,
					posY: item.y - top
				})
			},
			null,
			item.member.node.marks
		)
	)
	const sourced = group.some(member => member.attrs["src"] !== NO_SOURCE || drawingEdit(member)?.part !== undefined)
	const overrides: DrawingEdit = Object.freeze({
		group: Object.freeze(group),
		chCx: width,
		chCy: height,
		cx: width,
		cy: height,
		docPr: edit.ids.next("docPr"),
		wrap: drawingState(edit, first.node).wrap,
		...placement(context, first.pos, page).at(left, top, width, height),
		z: Math.min(Math.max(...members.map(member => member.z)), MAX_Z),
		...(sourced ? { part: context.session.story.part.index } : {})
	})
	const node = nodes.drawing.create({ src: NO_SOURCE, kind: "drawing", index: -1, anchored: true, overrides }, null, first.node.marks)
	let tr = context.session.state.tr

	for (const member of [...members].reverse()) tr = tr.delete(member.pos, member.pos + 1)

	tr = tr.insert(first.pos, node)

	// One undo step of its own, as in Word.
	return closeHistory(markCommand(tr.setSelection(NodeSelection.create(tr.doc, first.pos)))).scrollIntoView()
}

// ---- ungrouping ---------------------------------------------------------------------------------------------------

// What a source group (or a group member taken out of one) holds besides its members.
const GROUP_OWN: ReadonlySet<string> = new Set(["cNvPr", "cNvGrpSpPr", "grpSpPr"])

interface MarkupGroup {
	readonly part: StoryPart
	// Its own frame (where it shows, its child space) and its members' elements with what each stands for.
	readonly frame: Xfrm
	readonly members: readonly { readonly element: number; readonly drawing: DrawingInfo; readonly own: Xfrm }[]
	readonly state: DrawingState
}

// Whether a drawing can be placed and turned as its group shows it. One its document has no form of its own for otherwise
// (DrawingState.held) can: its members are drawings of their own then.
function comesApart(state: Pick<DrawingState, "rotatable" | "held">): boolean {
	return state.rotatable || state.held === true
}

// The group kept as markup the selection is (a node selection of a floating source wpg:wgp, or of a wpg:grpSp taken out
// of its group) when it can come apart: the file lets it (no a:grpSpLocks noUngrp), it shows, and every member is a
// shape, picture or group with a transform of its own. Undefined otherwise. Where it is aligned rather than placed by
// offsets, `at` gives where it shows on its page (EMUs, relative to the page).
function markupGroup(context: DocumentCommandContext, node: Node): MarkupGroup | undefined {
	const edit = context.context
	const drawing = isNewMember(node) ? memberSource(edit, node) : sourceDrawing(edit, node)
	const part = drawing === undefined ? undefined : edit.model.parts[drawing.part]

	if (drawing === undefined || part === undefined || drawing.graphic !== "group" || drawing.hidden) return undefined
	if (drawing.part !== context.session.story.part.index || !drawingStory(context.session.story.story.kind)) return undefined

	const state = drawingState(edit, node)

	if (state.wrap === "inline" || !state.placeable || !comesApart(state)) return undefined

	const document = part.document
	const reader = part.reader
	const top = graphicTop(part, drawing)
	const own = readMemberXfrm(document, graphicTransform(part, drawing))

	if (top < 0 || own === undefined || reader.group(top) !== Ns.Wpg) return undefined

	const properties = reader.child(top, Ns.Wpg, "cNvGrpSpPr")
	const locks = properties < 0 ? -1 : reader.child(properties, Ns.A, "grpSpLocks")

	if (locks >= 0 && reader.flag(locks, Ns.None, "noUngrp")) return undefined

	const members: { element: number; drawing: DrawingInfo; own: Xfrm }[] = []

	for (let child = document.firstChildElement(top); child >= 0; child = document.nextSiblingElement(child)) {
		if (reader.group(child) === Ns.Wpg && GROUP_OWN.has(document.localName(child))) continue

		const member = memberDrawing(edit, drawing.part, child)
		const xfrm = member === undefined ? undefined : readMemberXfrm(document, graphicTransform(part, member))

		if (member === undefined || xfrm === undefined || !comesApart(sourceFactsOf(edit, member))) return undefined

		members.push({ element: child, drawing: member, own: xfrm })
	}

	if (members.length === 0) return undefined

	return {
		part,
		members,
		state,
		frame: {
			x: state.posX ?? 0,
			y: state.posY ?? 0,
			cx: state.cx,
			cy: state.cy,
			rot: Math.round(state.rot * 60000),
			flipH: state.flipH,
			flipV: state.flipV,
			// Without a child space of its own its members are placed in its box as its markup has it.
			chX: own.chX ?? own.x,
			chY: own.chY ?? own.y,
			chCx: own.chCx ?? own.cx,
			chCy: own.chCy ?? own.cy
		}
	}
}

export function canUngroup(context: DocumentCommandContext): boolean {
	const selection = context.session.state.selection

	return (
		!context.session.readOnly &&
		selection instanceof NodeSelection &&
		selection.node.type === nodes.drawing &&
		(isNewGroup(selection.node) || markupGroup(context, selection.node) !== undefined)
	)
}

function degrees(rot: number): number {
	const turned = (rot / 60000) % 360

	return turned < 0 ? turned + 360 : turned + 0
}

// The members of the group kept as markup, selected, as drawings of their own where it shows them (their transforms
// composed with its own: scaled, mirrored and turned with it), floating as it does, above one another in its place.
function ungroupMarkup(context: DocumentCommandContext, pos: number, groupNode: Node, group: MarkupGroup): Transaction | null {
	const edit = context.context
	const state = context.session.state
	const placed = group.state.posX !== undefined && group.state.posY !== undefined
	const { relH, relV } = group.state
	const found = shownBoxes(context, [pos]).get(pos)
	const place = found === undefined ? undefined : placement(context, pos, found.page)

	if (!placed && place === undefined) return null

	// Aligned rather than placed: its members are placed where it shows (a turn keeps its middle). So are those of one
	// whose offsets run turned, and of one placed on the page from a table cell: as new drawings they count from the cell.
	const outOfCell = sourceDrawing(edit, groupNode)?.anchor?.layoutInCell === false && (CELL_FRAMES.has(relH) || CELL_FRAMES.has(relV))
	const shown = place !== undefined && (!placed || place.turned || (outOfCell && place.inCell)) ? found : undefined
	const frame: Xfrm =
		shown === undefined
			? group.frame
			: {
					...group.frame,
					x: Math.round((shown.box.x + shown.box.width / 2) * EMU_PER_PX - group.frame.cx / 2),
					y: Math.round((shown.box.y + shown.box.height / 2) * EMU_PER_PX - group.frame.cy / 2)
				}
	const z = drawingZ(edit, groupNode, group.state)
	const out = group.members.map((member, k) => {
		const box = memberInParent(frame, member.own, member.drawing.graphic === "group")
		const x = Math.round(box.x)
		const y = Math.round(box.y)
		const cx = Math.min(Math.max(1, Math.round(box.cx)), MAX_EXTENT)
		const cy = Math.min(Math.max(1, Math.round(box.cy)), MAX_EXTENT)
		const overrides: DrawingEdit = Object.freeze({
			member: member.element,
			part: member.drawing.part,
			docPr: edit.ids.next("docPr"),
			wrap: group.state.wrap,
			...(place === undefined || shown === undefined ? { relH, relV, posX: x, posY: y } : place.at(x, y, cx, cy)),
			cx,
			cy,
			rot: degrees(box.rot),
			flipH: box.flipH,
			flipV: box.flipV,
			z: Math.min(z + k, MAX_Z)
		})

		return nodes.drawing.create({ src: NO_SOURCE, kind: "drawing", index: -1, anchored: true, overrides }, null, groupNode.marks)
	})
	const tr = state.tr.replaceWith(pos, pos + 1, out)
	const selection = drawingsSelection(
		tr.doc,
		out.map((_, k) => pos + k)
	)

	return closeHistory(markCommand(selection === undefined ? tr : tr.setSelection(selection))).scrollIntoView()
}

// The transaction putting the members of the group selected (a node selection of it) back as drawings of their own
// where the group shows them (scaled with it, turned about its middle with it), floating as it does, all selected; null
// when the selection is no group that can come apart.
export function ungroupDrawing(context: DocumentCommandContext): Transaction | null {
	if (!canUngroup(context)) return null

	const edit = context.context
	const state = context.session.state
	const pos = state.selection.from
	const groupNode = (state.selection as NodeSelection).node

	if (!isNewGroup(groupNode)) {
		const markup = markupGroup(context, groupNode)

		return markup === undefined ? null : ungroupMarkup(context, pos, groupNode, markup)
	}

	const own = drawingEdit(groupNode)
	const group = drawingState(edit, groupNode)
	const members = own?.group ?? []
	const sx = group.cx / Math.max(1, own?.chCx ?? group.cx)
	const sy = group.cy / Math.max(1, own?.chCy ?? group.cy)
	const turn = (group.rot * Math.PI) / 180
	const found = shownBoxes(context, [pos]).get(pos)
	const place = found === undefined ? undefined : placement(context, pos, found.page)
	// Where offsets run turned, its members are placed where it shows.
	const shown = place?.turned === true ? found : undefined
	const middleX = shown === undefined ? (group.posX ?? 0) + group.cx / 2 : (shown.box.x + shown.box.width / 2) * EMU_PER_PX
	const middleY = shown === undefined ? (group.posY ?? 0) + group.cy / 2 : (shown.box.y + shown.box.height / 2) * EMU_PER_PX
	const z = drawingZ(edit, groupNode, group)
	const out = members.map((member, k) => {
		const inner = drawingState(edit, member)
		const [fx, fy] = memberFactors(inner.rot, sx, sy)
		const cx = Math.max(1, Math.round(inner.cx * fx))
		const cy = Math.max(1, Math.round(inner.cy * fy))
		// The member's middle from the group's, turned with it.
		const dx = ((inner.posX ?? 0) + inner.cx / 2) * sx - group.cx / 2
		const dy = ((inner.posY ?? 0) + inner.cy / 2) * sy - group.cy / 2
		const x = Math.round(middleX + dx * Math.cos(turn) - dy * Math.sin(turn) - cx / 2)
		const y = Math.round(middleY + dx * Math.sin(turn) + dy * Math.cos(turn) - cy / 2)
		const next = changedEdit(edit, member, {
			wrap: group.wrap,
			...(place === undefined || shown === undefined
				? { relH: group.relH, relV: group.relV, posX: x, posY: y }
				: place.at(x, y, cx, cy)),
			cx,
			cy,
			...(inner.rotatable ? { rot: (inner.rot + group.rot) % 360 } : {}),
			z: Math.min(z + k, MAX_Z)
		})

		return member.type.create({ ...member.attrs, overrides: next }, null, groupNode.marks)
	})
	const tr = state.tr.replaceWith(pos, pos + 1, out)
	const selection = drawingsSelection(
		tr.doc,
		out.map((_, k) => pos + k)
	)

	return closeHistory(markCommand(selection === undefined ? tr : tr.setSelection(selection))).scrollIntoView()
}
