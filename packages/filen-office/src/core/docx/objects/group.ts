import { closeHistory } from "prosemirror-history"
import { Fragment, Slice, type Node } from "prosemirror-model"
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
import { markCommand } from "../edit/invariants/index"
import type { DocumentCommandContext } from "../edit/registry"
import { NO_SOURCE, docxSchema } from "../edit/schema"
import { drawingStory } from "../model/story"
import {
	EMU_PER_PX,
	changedEdit,
	drawingEdit,
	drawingState,
	drawingZ,
	graphicTransform,
	isNewGroup,
	isNewPicture,
	isNewShape,
	sourceDrawing,
	type DrawingEdit
} from "./edit"
import { drawingPageBoxes } from "./hits"

// Several floating drawings selected at once (shift and a press on each), and grouping them: the members become one
// group (wpg:wgp, [MS-DOCX] 2.6.3) floating where they were on their page, each placed in the group's own space; the
// group is resized, turned and placed as one, and ungrouped back into its members where the group put them.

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

Selection.jsonID("docxDrawings", DrawingsSelection)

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

// The transaction grouping the drawings selected: one group where they are on their page (all on one page), floating
// as the first of them does and anchored where it is, above them all; its members in their stacking order. Null when
// they cannot be grouped or are not laid out.
export function groupDrawings(context: DocumentCommandContext): Transaction | null {
	const members = membersOf(context)

	if (members === undefined) return null

	const edit = context.context
	const boxes = drawingPageBoxes(
		context.editor,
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

	if (!(width >= 1 && height >= 1 && width <= MAX_EXTENT && height <= MAX_EXTENT)) return null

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
		relH: "page" as const,
		relV: "page" as const,
		posX: left,
		posY: top,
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

export function canUngroup(context: DocumentCommandContext): boolean {
	const selection = context.session.state.selection

	return !context.session.readOnly && selection instanceof NodeSelection && isNewGroup(selection.node)
}

// The transaction putting the members of the group this editor made, selected (a node selection of it), back as
// drawings of their own where the group shows them (scaled with it, turned about its middle with it), floating as it
// does, all selected; null when the selection is no such group.
export function ungroupDrawing(context: DocumentCommandContext): Transaction | null {
	if (!canUngroup(context)) return null

	const edit = context.context
	const state = context.session.state
	const pos = state.selection.from
	const groupNode = (state.selection as NodeSelection).node
	const own = drawingEdit(groupNode)
	const group = drawingState(edit, groupNode)
	const members = own?.group ?? []
	const sx = group.cx / Math.max(1, own?.chCx ?? group.cx)
	const sy = group.cy / Math.max(1, own?.chCy ?? group.cy)
	const turn = (group.rot * Math.PI) / 180
	const middleX = (group.posX ?? 0) + group.cx / 2
	const middleY = (group.posY ?? 0) + group.cy / 2
	const z = drawingZ(edit, groupNode, group)
	const out = members.map((member, k) => {
		const inner = drawingState(edit, member)
		const cx = Math.max(1, Math.round(inner.cx * sx))
		const cy = Math.max(1, Math.round(inner.cy * sy))
		// The member's middle from the group's, turned with it.
		const dx = ((inner.posX ?? 0) + inner.cx / 2) * sx - group.cx / 2
		const dy = ((inner.posY ?? 0) + inner.cy / 2) * sy - group.cy / 2
		const x = middleX + dx * Math.cos(turn) - dy * Math.sin(turn)
		const y = middleY + dx * Math.sin(turn) + dy * Math.cos(turn)
		const next = changedEdit(edit, member, {
			wrap: group.wrap,
			relH: group.relH,
			relV: group.relV,
			posX: Math.round(x - cx / 2),
			posY: Math.round(y - cy / 2),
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
