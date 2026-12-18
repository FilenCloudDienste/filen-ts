import type { Node } from "prosemirror-model"
import { NodeSelection, TextSelection } from "prosemirror-state"
import { changeDrawing, croppedExtent, drawingState, type DrawingChanges } from "../../../core/docx/objects/edit"
import { DOCX_SHAPE_GALLERY } from "../../../core/docx/edit/commands/drawings"
import { docxSchema, type DocxEditorCommand, type DocxEditorSession } from "../harness"
import { textblocks } from "./base"
import type { EditOp, OpContext, Rand } from "./index"

// Pictures, shapes, charts and text boxes as objects: resize, move, wrap, rotate, crop, describe, restack, fill,
// outline and delete the document's drawings and insert new pictures, shapes, text boxes and WordArt, through the drawing commands under the paged editor (whose
// pages must stay those of the saved file); overrides set raw (extreme values included) and new pictures
// inserted raw for the writer and Gate 2; a resize and a new picture in the scripted suite.

const nodes = docxSchema.nodes
const WRAPS = ["inline", "square", "tight", "through", "topAndBottom", "behind", "inFront"] as const
const RELATIVE_H = ["margin", "page", "column", "character"] as const
const RELATIVE_V = ["margin", "page", "paragraph", "line"] as const
const TEXTS = ["A chart of results", "", "Line one\nline two", 'Quotes "and" <brackets> & ampersands', "Kraków — naïve"]
const EMU_PER_INCH = 914400

function pick<T>(rand: Rand, list: readonly T[]): T {
	return list[Math.floor(rand() * list.length)] as T
}

function u32(value: number): number[] {
	return [(value >>> 24) & 255, (value >>> 16) & 255, (value >>> 8) & 255, value & 255]
}

function chunk(type: string, data: readonly number[]): number[] {
	return [...u32(data.length), ...[...type].map(c => c.charCodeAt(0)), ...data, 0, 0, 0, 0]
}

// A PNG header of a width x height picture (what placing it needs; the pixels are not read).
export function pngHeader(width: number, height: number): Uint8Array {
	return new Uint8Array([
		0x89,
		0x50,
		0x4e,
		0x47,
		0x0d,
		0x0a,
		0x1a,
		0x0a,
		...chunk("IHDR", [...u32(width), ...u32(height), 8, 6, 0, 0, 0]),
		...chunk("IEND", [])
	])
}

// The drawings of a document with their positions.
function drawings(doc: Node): { node: Node; pos: number }[] {
	const out: { node: Node; pos: number }[] = []

	doc.descendants((node, pos) => {
		if (node.type === nodes.drawing) out.push({ node, pos })

		return !node.isLeaf && node.type !== nodes.locked_block
	})

	return out
}

function selectDrawing(session: DocxEditorSession, pos: number): boolean {
	try {
		return session.dispatch(session.state.tr.setSelection(NodeSelection.create(session.state.doc, pos)))
	} catch {
		return false
	}
}

// Selects a random drawing of the story being edited and runs the command `make` gives for it.
function onDrawing(context: OpContext, make: (node: Node, rand: Rand) => DocxEditorCommand | undefined): string {
	const session = context.session
	const found = drawings(session.state.doc)

	if (found.length === 0) return "noop"

	const target = pick(context.rand, found)

	if (!selectDrawing(session, target.pos)) return "noop"

	const command = make(target.node, context.rand)

	if (command === undefined) return "noop"

	return `${command.type}@${String(target.pos)} -> ${context.execute(command.type, command)}`
}

function resize(node: Node, rand: Rand, session: DocxEditorSession): DocxEditorCommand | undefined {
	const state = drawingState(session.context, node)

	if (!state.resizable) return undefined

	const scale = 0.4 + rand() * 1.2

	return {
		type: "drawing.resize",
		cx: Math.max(1, Math.round(state.cx * scale)),
		cy: Math.max(1, Math.round(state.cy * (rand() < 0.5 ? scale : 0.4 + rand() * 1.2))),
		keepRatio: rand() < 0.5
	}
}

// A crop of a picture: each side cut or padded, or none (uncropped).
function crop(node: Node, rand: Rand, session: DocxEditorSession): DocxEditorCommand | undefined {
	if (!drawingState(session.context, node).croppable) return undefined
	if (rand() < 0.2) return { type: "drawing.crop", left: 0, top: 0, right: 0, bottom: 0 }

	const side = (): number => (rand() < 0.4 ? 0 : Math.round((rand() * 0.65 - 0.2) * 100000))

	return { type: "drawing.crop", left: side(), top: side(), right: side(), bottom: side() }
}

function paged(name: string, weight: number, run: (context: OpContext) => string): EditOp {
	return {
		name,
		harness: "paged",
		weight,
		run(context) {
			return context.editor === undefined ? "noop" : run(context)
		}
	}
}

// A new picture where the caret goes: on a random paragraph, the caret anywhere in it.
// A picture inserted at a random place, or over a selected drawing (Change Picture for a picture).
function insertPicture(context: OpContext): string {
	const editor = context.editor
	const session = context.session
	const blocks = textblocks(session.state.doc)
	const found = drawings(session.state.doc)

	if (editor === undefined || blocks.length === 0) return "noop"

	const block = pick(context.rand, blocks)
	const over = found.length > 0 && context.rand() < 0.3 ? pick(context.rand, found) : undefined
	const at = over?.pos ?? block.pos + 1 + Math.floor(context.rand() * (block.node.content.size + 1))

	try {
		const doc = session.state.doc

		session.dispatch(session.state.tr.setSelection(over === undefined ? TextSelection.create(doc, at) : NodeSelection.create(doc, at)))
	} catch {
		return "noop"
	}

	const media = editor.addMedia(pngHeader(16 + Math.floor(context.rand() * 1200), 16 + Math.floor(context.rand() * 900)))

	if (media === undefined) return "noop"

	const command: DocxEditorCommand = { type: "image.insert", media, altText: pick(context.rand, TEXTS) }

	return `image.insert@${String(at)} -> ${context.execute(command.type, command)}`
}

// Overrides set raw on a random drawing: any values the schema allows, sizes from 1 EMU up.
function rawOverrides(context: OpContext): string {
	const session = context.session
	const found = drawings(session.state.doc)

	if (found.length === 0) return "noop"

	const target = pick(context.rand, found)
	const rand = context.rand
	const changes: DrawingChanges = {
		...(rand() < 0.5 ? { cx: rand() < 0.1 ? 1 : Math.round(rand() * 8 * EMU_PER_INCH) + 1 } : {}),
		...(rand() < 0.5 ? { cy: rand() < 0.1 ? 2147483647 : Math.round(rand() * 8 * EMU_PER_INCH) + 1 } : {}),
		...(rand() < 0.3 ? { wrap: pick(rand, WRAPS) } : {}),
		...(rand() < 0.3 ? { posX: Math.round((rand() - 0.5) * 4 * EMU_PER_INCH), relH: pick(rand, RELATIVE_H) } : {}),
		...(rand() < 0.3 ? { posY: Math.round((rand() - 0.5) * 4 * EMU_PER_INCH), relV: pick(rand, RELATIVE_V) } : {}),
		...(rand() < 0.3 ? { descr: pick(rand, TEXTS) } : {}),
		...(rand() < 0.3 ? { rot: pick(rand, [0, 90, 180, 270]) } : {}),
		...(rand() < 0.2 && drawingState(session.context, target.node).croppable
			? { cropLeft: Math.round((rand() * 0.6 - 0.1) * 100000), cropBottom: Math.round((rand() * 0.6 - 0.1) * 100000) }
			: {})
	}
	const tr = changeDrawing(session.state, session.context, target.pos, target.node, changes)

	return tr === null ? "noop" : `drawingRaw@${String(target.pos)} ${JSON.stringify(changes)} -> ${String(session.dispatch(tr))}`
}

// A new picture node, at the end of the last paragraph (`last`) or anywhere in a random one.
function newPicture(session: DocxEditorSession, rand: Rand | undefined): string {
	const blocks = textblocks(session.state.doc)

	if (blocks.length === 0) return "noop"

	const block = rand === undefined ? (blocks[blocks.length - 1] as { node: Node; pos: number }) : pick(rand, blocks)
	const at = block.pos + 1 + (rand === undefined ? block.node.content.size : Math.floor(rand() * (block.node.content.size + 1)))
	const media = session.context.media.add(pngHeader(96, 48))

	if (media === undefined) return "noop"

	const node = nodes.drawing.create({
		src: -1,
		kind: "drawing",
		index: -1,
		overrides: {
			media,
			cx: 914400,
			cy: 457200,
			docPr: session.context.ids.next("docPr"),
			descr: "Inserted by the edit suite",
			...(rand !== undefined && rand() < 0.3 ? { wrap: "square", posX: 0, posY: 0, relH: "column", relV: "paragraph" } : {})
		}
	})

	try {
		return `pictureRaw@${String(at)} -> ${String(session.dispatch(session.state.tr.insert(at, node)))}`
	} catch {
		return "noop"
	}
}

// A shape, text box or WordArt from the Insert tab where a random caret is.
function insertShape(context: OpContext): string {
	const session = context.session
	const blocks = textblocks(session.state.doc)

	if (context.editor === undefined || blocks.length === 0) return "noop"

	const block = pick(context.rand, blocks)
	const at = block.pos + 1 + Math.floor(context.rand() * (block.node.content.size + 1))

	try {
		session.dispatch(session.state.tr.setSelection(TextSelection.create(session.state.doc, at)))
	} catch {
		return "noop"
	}

	const roll = context.rand()
	const groups = Object.values(DOCX_SHAPE_GALLERY)
	const command: DocxEditorCommand =
		roll < 0.6
			? { type: "shape.insert", preset: pick(context.rand, pick(context.rand, groups)) }
			: { type: "textBox.insert", text: pick(context.rand, TEXTS.slice(2)), wordArt: roll > 0.85 }

	return `${command.type}@${String(at)} -> ${context.execute(command.type, command)}`
}

const COLORS = ["none", "FF0000", "4472C4", "000000"] as const
const ORDERS = ["forward", "front", "backward", "back"] as const

export const drawingOps: readonly EditOp[] = [
	paged("drawingResize", 3, context => onDrawing(context, (node, rand) => resize(node, rand, context.session))),
	paged("drawingWrap", 2, context => onDrawing(context, (_node, rand) => ({ type: "drawing.wrap", mode: pick(rand, WRAPS) }))),
	paged("drawingPosition", 2, context =>
		onDrawing(context, (node, rand) =>
			drawingState(context.session.context, node).wrap === "inline"
				? undefined
				: {
						type: "drawing.position",
						x: Math.round((rand() - 0.3) * 3 * EMU_PER_INCH),
						y: Math.round((rand() - 0.3) * 3 * EMU_PER_INCH),
						...(rand() < 0.3 ? { relH: pick(rand, RELATIVE_H) } : {}),
						...(rand() < 0.3 ? { relV: pick(rand, RELATIVE_V) } : {})
					}
		)
	),
	paged("drawingRotate", 1, context =>
		onDrawing(context, (_node, rand) => ({ type: "drawing.rotate", by: pick(rand, [90, 180, 270] as const) }))
	),
	paged("drawingCrop", 2, context => onDrawing(context, (node, rand) => crop(node, rand, context.session))),
	paged("drawingAltText", 1, context => onDrawing(context, (_node, rand) => ({ type: "drawing.altText", text: pick(rand, TEXTS) }))),
	paged("drawingDelete", 1, context => onDrawing(context, () => ({ type: "drawing.delete" }))),
	paged("imageInsert", 2, insertPicture),
	paged("shapeInsert", 2, insertShape),
	paged("drawingOrder", 1, context => onDrawing(context, (_node, rand) => ({ type: "drawing.order", to: pick(rand, ORDERS) }))),
	paged("drawingFill", 1, context => onDrawing(context, (_node, rand) => ({ type: "drawing.fill", color: pick(rand, COLORS) }))),
	paged("drawingOutline", 1, context =>
		onDrawing(context, (_node, rand) => ({
			type: "drawing.outline",
			color: pick(rand, COLORS),
			...(rand() < 0.5 ? { width: pick(rand, [0, 6350, 28575]) } : {})
		}))
	),
	paged("drawingText", 1, context => onDrawing(context, (_node, rand) => ({ type: "drawing.text", text: pick(rand, TEXTS) }))),
	{ name: "drawingRaw", harness: "damage", weight: 3, run: rawOverrides },
	{ name: "pictureRaw", harness: "damage", weight: 1, run: context => newPicture(context.session, context.rand) },
	{
		name: "drawingResizeScripted",
		harness: "damage",
		weight: 0,
		run: rawOverrides,
		script: {
			order: 700,
			run(target) {
				const session = target.session
				const found = drawings(session.state.doc).find(entry => drawingState(session.context, entry.node).resizable)

				if (found === undefined) return false

				const state = drawingState(session.context, found.node)
				// A picture is cropped a little off its left as well.
				const cropped = state.croppable
					? croppedExtent(state, undefined, { ...state.crop, left: state.crop.left + 5000 })
					: undefined
				const tr = changeDrawing(session.state, session.context, found.pos, found.node, {
					cx: Math.max(1, Math.round((cropped?.cx ?? state.cx) * 0.9)),
					cy: Math.max(1, Math.round((cropped?.cy ?? state.cy) * 0.9)),
					descr: "Resized by the edit suite",
					...(cropped === undefined ? {} : { cropLeft: state.crop.left + 5000 })
				})

				return tr !== null && session.dispatch(tr)
			}
		}
	},
	{
		name: "pictureInsertScripted",
		harness: "damage",
		weight: 0,
		run: context => newPicture(context.session, context.rand),
		writes: ["image/png"],
		script: {
			order: 710,
			run(target) {
				return newPicture(target.session, undefined).endsWith("true")
			}
		}
	}
]
