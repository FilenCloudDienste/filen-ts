import type { Node } from "prosemirror-model"
import { XLSX_CONTENT_TYPE } from "../../../xlsx/charts/rows"
import { TurnInt, turnsOf } from "../../layout/turns"
import { CHART_CONTENT_TYPE, newChartParts } from "../../objects/chart"
import { canGroup, canUngroup, groupDrawings, selectedDrawingPositions, ungroupDrawing } from "../../objects/group"
import { DIAGRAM_CONTENT_TYPES, namedDrawing, newDiagramParts } from "../../objects/smartart"
import { pendingMediaRelationship } from "../../pendingMedia"
import {
	canInsertFrame,
	canInsertPicture,
	canInsertShape,
	changeDrawing,
	croppedExtent,
	drawingEdit,
	drawingState,
	floatingPosition,
	isNewDiagram,
	frameExtent,
	insertFrame,
	insertPicture,
	insertShape,
	orderDrawing,
	pictureRefusal,
	resizedExtent,
	sameCrop,
	selectedDrawing,
	settleMedia,
	sourceState,
	type DrawingChanges,
	type DrawingEdit,
	type DrawingState
} from "../../objects/edit"
import { turnedBounds } from "../../objects/hits"
import type { DocxEditContext } from "../context"
import type { DocumentCommandContext, DocumentHandlers, FeatureHandlers } from "../registry"

// Pictures, shapes, charts, SmartArt and text boxes as objects: insert a picture, a shape, a text box, WordArt, a chart
// or a SmartArt graphic, and resize,
// move, wrap, rotate, crop, describe, restack, fill, outline or delete the drawing the selection is (a node
// selection of it); group the drawings selected (a drawings selection) and ungroup a group this editor made.
// Document commands: a drawing in
// a header or text box changes in that story's session, one undo step each.
//
// Changes to a drawing's size, position, wrapping, rotation, crop and alt text are never tracked, as in Word:
// WordprocessingML has no revision markup for them (ISO/IEC 29500-1 §17.13: the property revisions are
// rPrChange, pPrChange, sectPrChange and the table ones; wp:inline and wp:anchor have no change element),
// and Word's revision types (WdRevisionType) have none for a picture or shape. Inserting and deleting one is
// a run's insertion or deletion and is tracked as such.

interface Selected {
	readonly pos: number
	readonly node: Node
	readonly state: DrawingState
}

function selected(context: DocumentCommandContext): Selected | undefined {
	const session = context.session

	if (session.readOnly) return undefined

	const found = selectedDrawing(session.state)

	return found === undefined ? undefined : { ...found, state: drawingState(context.context, found.node) }
}

// A SmartArt graphic of gallery layout `layout` holding `outline`, laid out in cx × cy EMUs, its parts registered as
// media (its data naming its drawing); undefined when it cannot be made.
function diagramParts(context: DocxEditContext, layout: string, outline: string, cx: number, cy: number): DrawingEdit | undefined {
	const parts = newDiagramParts(layout, outline, cx, cy)

	if (parts === undefined) return undefined

	const media = context.media
	const drawing = media.add(parts.drawing, { contentType: DIAGRAM_CONTENT_TYPES.drawing })
	// Laid out before a save, the data names its drawing by the drawing's placeholder; the writer names its part.
	const data =
		drawing === undefined
			? undefined
			: media.add(namedDrawing(parts.data, pendingMediaRelationship(drawing)), { contentType: DIAGRAM_CONTENT_TYPES.data })
	const layoutPart = data === undefined ? undefined : media.add(parts.layout, { contentType: DIAGRAM_CONTENT_TYPES.layout })
	const style = layoutPart === undefined ? undefined : media.add(parts.style, { contentType: DIAGRAM_CONTENT_TYPES.style })
	const colors = style === undefined ? undefined : media.add(parts.colors, { contentType: DIAGRAM_CONTENT_TYPES.colors })

	settleMedia(context, [drawing, data, layoutPart, style, colors])

	if (drawing === undefined || data === undefined || layoutPart === undefined || style === undefined || colors === undefined)
		return undefined

	return {
		diagram: layout,
		text: outline,
		diagramData: data,
		diagramLayout: layoutPart,
		diagramStyle: style,
		diagramColors: colors,
		diagramDrawing: drawing
	}
}

// A SmartArt graphic this editor inserted laid out anew for `changes` (its outline, its size).
function relaidDiagram(context: DocxEditContext, found: Selected, changes: DrawingChanges): DrawingChanges | undefined {
	const layout = drawingEdit(found.node)?.diagram

	if (layout === undefined) return undefined

	const parts = diagramParts(
		context,
		layout,
		changes.text ?? found.state.text ?? "",
		changes.cx ?? found.state.cx,
		changes.cy ?? found.state.cy
	)

	return parts === undefined ? undefined : { ...changes, ...parts }
}

// The offsets that leave the edges a resize or crop to `extent` keeps where they are drawn: a floating drawing is placed by its
// extent before its turn (turnedBounds). None for one aligned along an axis, which stays aligned, or anchored in
// sideways text, where offsets may not run along the page.
function keptOffsets(
	context: DocumentCommandContext,
	{ pos, state }: Selected,
	extent: { readonly cx: number; readonly cy: number },
	right: boolean,
	bottom: boolean
): DrawingChanges {
	const { posX, posY, rot } = state

	if (!state.placeable || posX === undefined || posY === undefined) return {}

	const line = context.editor.geometry.locate(context.session.state.doc.resolve(pos).start(), 1)
	const page = line === undefined ? undefined : context.editor.page(line.page)

	if (
		line !== undefined &&
		page !== undefined &&
		(turnsOf(page.turnCount, page.turnInts, page.text.lineCount, TurnInt.LINE_FROM)?.[line.line] ?? -1) >= 0
	)
		return {}

	const was = turnedBounds({ x: posX, y: posY, width: state.cx, height: state.cy }, rot)
	const now = turnedBounds({ x: posX, y: posY, width: extent.cx, height: extent.cy }, rot)
	const x = Math.round(posX + was.x - now.x + (right ? was.width - now.width : 0))
	const y = Math.round(posY + was.y - now.y + (bottom ? was.height - now.height : 0))

	return x === posX && y === posY ? {} : { posX: x, posY: y }
}

function apply(context: DocumentCommandContext, found: Selected, changes: DrawingChanges): boolean {
	const session = context.session
	const tr = changeDrawing(session.state, context.context, found.pos, found.node, changes)

	return tr !== null && session.dispatch(tr)
}

const document: DocumentHandlers = {
	"image.insert": {
		enabled: context => !context.session.readOnly && canInsertPicture(context.session.state),
		run: (context, command) => {
			// Used or not, the pictures are no longer on their way in: the next save may release what nothing uses.
			settleMedia(context.context, [command.media, command.fallback])

			if (pictureRefusal(context.context, command.media, command.fallback) !== undefined) return Promise.resolve(false)

			const tr = insertPicture(context, command)

			return Promise.resolve(tr !== null && context.session.dispatch(tr))
		}
	},
	"drawing.resize": {
		enabled: context => selected(context)?.state.resizable === true,
		run: (context, command) => {
			const found = selected(context)

			if (found?.state.resizable !== true) return false

			const extent = resizedExtent(found.state, command.cx, command.cy, command.keepRatio === true)

			const changes = {
				...extent,
				...keptOffsets(context, found, extent, command.keepRight === true, command.keepBottom === true)
			}

			if (!isNewDiagram(found.node)) return apply(context, found, changes)
			if (extent.cx === found.state.cx && extent.cy === found.state.cy) return false

			// A diagram's drawing is laid out for its size.
			const relaid = relaidDiagram(context.context, found, changes)

			return relaid !== undefined && apply(context, found, relaid)
		}
	},
	"drawing.position": {
		enabled: context => {
			const state = selected(context)?.state

			return state !== undefined && state.placeable && state.wrap !== "inline"
		},
		run: (context, command) => {
			const found = selected(context)

			if (found === undefined || !found.state.placeable || found.state.wrap === "inline") return false

			return apply(context, found, {
				posX: command.x,
				posY: command.y,
				relH: command.relH ?? found.state.relH,
				relV: command.relV ?? found.state.relV
			})
		}
	},
	"drawing.wrap": {
		enabled: context => selected(context)?.state.placeable === true,
		run: (context, command) => {
			const found = selected(context)

			if (found?.state.placeable !== true || found.state.wrap === command.mode) return false
			if (command.mode === "inline")
				return apply(context, found, { wrap: "inline", posX: undefined, posY: undefined, relH: undefined, relV: undefined })

			// Floating from inline: where it stands now, from its column and paragraph (as Word places it).
			const position = found.state.wrap === "inline" ? floatingPosition(context, found.pos) : {}

			return apply(context, found, { wrap: command.mode, ...position })
		}
	},
	"drawing.altText": {
		enabled: context => selected(context)?.state.placeable === true,
		run: (context, command) => {
			const found = selected(context)

			return found?.state.placeable === true && apply(context, found, { descr: command.text })
		}
	},
	"drawing.rotate": {
		enabled: context => selected(context)?.state.rotatable === true,
		run: (context, command) => {
			const found = selected(context)

			return found?.state.rotatable === true && apply(context, found, { rot: (found.state.rot + command.by) % 360 })
		}
	},
	"drawing.crop": {
		enabled: context => selected(context)?.state.croppable === true,
		run: (context, command) => {
			const found = selected(context)

			if (found?.state.croppable !== true) return false

			const crop = { left: command.left, top: command.top, right: command.right, bottom: command.bottom }

			if (sameCrop(crop, found.state.crop)) return false

			const extent = croppedExtent(found.state, sourceState(context.context, found.node), crop)

			return (
				extent !== undefined &&
				apply(context, found, {
					...extent,
					...keptOffsets(context, found, extent, command.keepRight === true, command.keepBottom === true),
					cropLeft: crop.left,
					cropTop: crop.top,
					cropRight: crop.right,
					cropBottom: crop.bottom
				})
			)
		}
	},
	"shape.insert": {
		enabled: context => !context.session.readOnly && canInsertShape(context),
		run: (context, command) => {
			const tr = context.session.readOnly ? null : insertShape(context, { preset: command.preset })

			return tr !== null && context.session.dispatch(tr)
		}
	},
	"textBox.insert": {
		enabled: context => !context.session.readOnly && canInsertShape(context),
		run: (context, command) => {
			const tr = context.session.readOnly
				? null
				: insertShape(context, { preset: "rect", text: command.text, ...(command.wordArt === true ? { wordArt: true } : {}) })

			return tr !== null && context.session.dispatch(tr)
		}
	},
	"drawing.text": {
		enabled: context => selected(context)?.state.text !== undefined,
		run: (context, command) => {
			const found = selected(context)

			// WordArt is its text.
			if (found?.state.text === undefined || (command.text.trim() === "" && drawingEdit(found.node)?.wordArt === true)) return false
			if (!isNewDiagram(found.node)) return apply(context, found, { text: command.text })
			if (command.text === found.state.text) return false

			const relaid = relaidDiagram(context.context, found, { text: command.text })

			return relaid !== undefined && apply(context, found, relaid)
		}
	},
	"drawing.order": {
		enabled: context => {
			const state = selected(context)?.state

			return state !== undefined && state.placeable && state.wrap !== "inline"
		},
		run: (context, command) => {
			const found = selected(context)

			if (found === undefined) return false

			const tr = orderDrawing(context.session.state, context.context, found.pos, found.node, command.to)

			return tr !== null && context.session.dispatch(tr)
		}
	},
	"drawing.fill": {
		enabled: context => selected(context)?.state.fillable === true,
		run: (context, command) => {
			const found = selected(context)

			return found?.state.fillable === true && apply(context, found, { fill: command.color })
		}
	},
	"drawing.outline": {
		enabled: context => selected(context)?.state.outlinable === true,
		run: (context, command) => {
			const found = selected(context)

			if (found?.state.outlinable !== true) return false

			return apply(context, found, {
				...(command.color === undefined ? {} : { line: command.color }),
				...(command.width === undefined ? {} : { lineWidth: command.width })
			})
		}
	},
	"chart.insert": {
		enabled: context => !context.session.readOnly && canInsertFrame(context),
		run: async (context, command) => {
			if (context.session.readOnly || !canInsertFrame(context)) return false

			const made = await newChartParts(command.cells, command.chart, command.grouping)

			// The selection may have moved on while the workbook was made.
			if (made === undefined || context.session.readOnly || !canInsertFrame(context)) return false

			const media = context.context.media
			const chart = media.add(made.chart, { contentType: CHART_CONTENT_TYPE })
			const workbook = chart === undefined ? undefined : media.add(made.workbook, { contentType: XLSX_CONTENT_TYPE })

			settleMedia(context.context, [chart, workbook])

			if (chart === undefined || workbook === undefined) return false

			const tr = insertFrame(context, { chart, workbook })

			return tr !== null && context.session.dispatch(tr)
		}
	},
	"smartArt.insert": {
		enabled: context => !context.session.readOnly && canInsertFrame(context),
		run: (context, command) => {
			if (context.session.readOnly || !canInsertFrame(context)) return false

			const extent = frameExtent(context)
			const parts = diagramParts(context.context, command.layout, command.text, extent.cx, extent.cy)
			const tr = parts === undefined ? null : insertFrame(context, parts, extent)

			return tr !== null && context.session.dispatch(tr)
		}
	},
	"drawing.group": {
		enabled: canGroup,
		run: context => {
			const tr = groupDrawings(context)

			return tr !== null && context.session.dispatch(tr)
		}
	},
	"drawing.ungroup": {
		enabled: canUngroup,
		run: context => {
			const tr = ungroupDrawing(context)

			return tr !== null && context.session.dispatch(tr)
		}
	},
	// The drawing selected, or all of the drawings selected.
	"drawing.delete": {
		enabled: context => !context.session.readOnly && selectedDrawingPositions(context.session.state).length > 0,
		run: context => {
			const session = context.session

			if (session.readOnly || selectedDrawingPositions(session.state).length === 0) return false

			return session.dispatch(session.state.tr.deleteSelection())
		}
	}
}

export const DRAWING_HANDLERS: FeatureHandlers = { document }
