import { drawingTheme } from "../../drawingml/color"
import { DrawingList, ItemFlag, ItemFloat, ItemInt, ItemKind, type TextWarp } from "../../drawingml/displayList"
import { D, drawingReader, type DrawingReader } from "../../drawingml/reader"
import { convertGraphic, hidden } from "../../drawingml/shape"
import { readWarp } from "../../drawingml/warp"
import { convertVml, parseStyle } from "../../vml/index"
import type { DocxModel } from "../model/document"
import type { DrawingInfo, VmlInfo } from "../model/drawings"
import { Item } from "../model/kinds"
import type { StoryPart } from "../model/part"
import { ObjectKind, type ObjectTable } from "./objects"
import { verticalTurn } from "./turns"

// Where the text of an object's text boxes lies: a shape's in the object's whole box, inside its insets; in a group or
// canvas, each member's in its own text rectangle.

// Where the text sits when its box has room left: at its top, middle or bottom (the values that spread the lines apart
// count as its top).
export type TextboxAnchor = "t" | "ctr" | "b"

export interface TextboxPlace {
	readonly stories: readonly number[]
	// From the sides of the object's box to the text (left, top, right, bottom px), as the object stands upright.
	readonly insets: readonly number[]
	// As ObjectTable.verticals and ObjectTable.warps hold them.
	readonly vertical: string | undefined
	readonly warp: TextWarp | undefined
	readonly anchor: TextboxAnchor
}

interface Members {
	// The group's text boxes name their stories (-1 for one not laid out).
	readonly list: DrawingList
	// Stories no member of the list holds: of a shape beside the group, of a member the drawing layer leaves out.
	readonly others: readonly number[]
}

const NO_PLACES: readonly TextboxPlace[] = []
const NO_INSETS: readonly number[] = [0, 0, 0, 0]
// Nothing converted here is drawn.
const NO_THEME = drawingTheme(undefined, () => undefined)

// By an object's story list, which is its own and goes when the object is released.
const known = new WeakMap<readonly number[], readonly TextboxPlace[]>()

// The places of the text boxes of object `id`, read once.
export function textboxPlaces(model: DocxModel, objects: ObjectTable, id: number): readonly TextboxPlace[] {
	const stories = objects.textboxes[id]

	if (stories === undefined) return NO_PLACES

	let places = known.get(stories)

	if (places === undefined) {
		places = readPlaces(model, objects, id, stories)
		known.set(stories, places)
	}

	return places
}

function readPlaces(model: DocxModel, objects: ObjectTable, id: number, stories: readonly number[]): readonly TextboxPlace[] {
	const part = model.parts[objects.parts[id] ?? -1]
	const index = objects.indices[id] ?? -1
	const drawing = objects.kinds[id] === ObjectKind.DRAWING ? model.drawings[index] : undefined
	const vml = objects.kinds[id] === ObjectKind.VML ? model.vml[index] : undefined
	const whole = (own: readonly number[], anchor: TextboxAnchor): TextboxPlace => ({
		stories: own,
		insets: objects.insets[id] ?? NO_INSETS,
		vertical: objects.verticals[id],
		warp: objects.warps[id],
		anchor
	})

	if (part !== undefined) {
		const reader = drawingReader(part.document, part.reader.namespaces)
		const members = readMembers(model, part, reader, drawing, vml, objects.items[id] ?? -1)

		if (members === undefined) return [whole(stories, shapeAnchor(reader, drawing, vml))]

		const places = memberPlaces(reader, members.list, objects.widths[id] ?? 0, objects.heights[id] ?? 0)

		if (members.others.length > 0) places.push(whole(members.others, "t"))

		return places
	}

	return [whole(stories, "t")]
}

function anchorOf(value: string | undefined): TextboxAnchor {
	return value === "ctr" || value === "b" ? value : "t"
}

// A shape's own: wps:bodyPr@anchor, or v-text-anchor in its style.
function shapeAnchor(reader: DrawingReader, drawing: DrawingInfo | undefined, vml: VmlInfo | undefined): TextboxAnchor {
	if (drawing !== undefined) return anchorOf(reader.attr(reader.descendant(drawing.graphicData, D.Wps, "bodyPr"), "anchor"))

	const value = parseStyle(reader.attr(vml?.shape ?? -1, "style"))
		.get("v-text-anchor")
		?.toLowerCase()

	return value?.startsWith("middle") === true ? "ctr" : value?.startsWith("bottom") === true ? "b" : "t"
}

// A group or canvas as the drawing layer converts it; undefined for a shape, and for a drawing that layer cannot
// convert.
function readMembers(
	model: DocxModel,
	part: StoryPart,
	reader: DrawingReader,
	drawing: DrawingInfo | undefined,
	vml: VmlInfo | undefined,
	item: number
): Members | undefined {
	const graphic = drawing?.graphic
	const grouped = graphic === "group" || graphic === "canvas" || graphic === "lockedCanvas"

	if (!grouped && !(vml !== undefined && reader.is(vml.shape, D.V, "group"))) return undefined

	const byNode = new Map<number, number>()

	// By the text boxes of this part: in an edited paragraph they name stories of the part it was read from.
	for (let child = item + 1; child < part.end(item); child = part.end(child)) {
		const story = part.kinds[child] === Item.Textbox ? model.storyOf(part, child) : undefined

		if (story !== undefined) byNode.set(part.node(child), story.index)
	}

	const found = new Set<number>()
	const context = {
		list: new DrawingList(),
		theme: NO_THEME,
		images: () => undefined,
		effects: false,
		storiesOnly: true,
		story: (content: number): number => {
			const story = byNode.get(content) ?? -1

			found.add(story)

			return story
		}
	}

	try {
		const list =
			drawing === undefined
				? convertVml(context, part.document, vml?.shape ?? -1)?.list
				: convertGraphic(context, part.document, drawing.graphicData, drawing.width, drawing.height).list

		if (list === undefined) return undefined

		const others: number[] = []

		for (const [content, story] of byNode) if (!found.has(story) && !inHidden(reader, content)) others.push(story)

		return { list, others }
	} catch {
		return undefined
	}
}

// Whether a text box lies in a hidden DrawingML shape or group of its drawing, which converts to nothing.
function inHidden(reader: DrawingReader, content: number): boolean {
	for (let node = reader.document.parent(content); node >= 0; node = reader.document.parent(node)) {
		if (hidden(reader, node)) return true
		if (reader.local(node) === "graphicData") return false
	}

	return false
}

// A place per text box of `list`, scaled as the drawing is onto its object's box (`width` by `height`). The text of a
// turned or mirrored member stands upright about the middle of its rectangle, a hidden member's is left out.
function memberPlaces(reader: DrawingReader, list: DrawingList, width: number, height: number): TextboxPlace[] {
	const scaleX = list.width > 0 ? width / list.width : 1
	const scaleY = list.height > 0 ? height / list.height : 1
	const places: TextboxPlace[] = []

	for (let item = 0; item < list.itemCount; item++) {
		const text = list.kind(item) === ItemKind.TEXT ? list.texts[list.itemInt(item, ItemInt.REF)] : undefined

		if (text?.kind !== "story" || text.story < 0 || (list.itemInt(item, ItemInt.FLAGS) & ItemFlag.HIDDEN) !== 0) continue

		const w = list.itemFloat(item, ItemFloat.WIDTH)
		const h = list.itemFloat(item, ItemFloat.HEIGHT)
		const localX = list.itemFloat(item, ItemFloat.X) + w / 2
		const localY = list.itemFloat(item, ItemFloat.Y) + h / 2
		const x =
			list.itemFloat(item, ItemFloat.A) * localX + list.itemFloat(item, ItemFloat.C) * localY + list.itemFloat(item, ItemFloat.E)
		const y =
			list.itemFloat(item, ItemFloat.B) * localX + list.itemFloat(item, ItemFloat.D) * localY + list.itemFloat(item, ItemFloat.F)
		const { insets, vertical, anchor } = text.body
		const sideways = verticalTurn(vertical) !== 0
		const fitX = sideways ? 1 : insetFit(insets.left + insets.right, w * scaleX)
		const fitY = sideways ? insetFit(insets.top + insets.bottom, h * scaleY) : 1
		const bodyPr = reader.child(list.itemInt(item, ItemInt.SOURCE), D.Wps, "bodyPr")

		places.push({
			stories: [text.story],
			insets: [
				(x - w / 2) * scaleX + insets.left * fitX,
				(y - h / 2) * scaleY + insets.top * fitY,
				width - (x + w / 2) * scaleX + insets.right * fitX,
				height - (y + h / 2) * scaleY + insets.bottom * fitY
			],
			vertical: vertical === "horz" ? undefined : vertical,
			warp: bodyPr < 0 ? undefined : readWarp(reader, bodyPr),
			anchor: anchorOf(anchor)
		})
	}

	return places
}

// The insets along its lines give way in a member of `length` px they leave no room in: without any width its text would
// not be laid out at all.
function insetFit(insets: number, length: number): number {
	return insets < length ? 1 : 0
}
