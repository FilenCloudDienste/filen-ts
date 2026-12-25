import { INSERT_CHART_TYPES } from "../../../presentation/edit/commands/chart"
import { SHAPE_GALLERY } from "../../../presentation/edit/commands/insert"
import type { ChartEditType } from "../../../xlsx/charts/edit"
import type { ChartGrouping } from "../../../xlsx/charts/model"
import { MAX_CHART_DATA_CELLS } from "../../../xlsx/charts/rows"
import { SMARTART_LAYOUTS } from "../../../smartart/gallery/index"
import { boolArg, choiceArg, field, hexArg, intArg, optional, stringArg, type DocxCommandInfo, type DocxCommandParser } from "./base"

// Pictures, shapes, charts and text boxes as objects on the page. Image bytes never travel in a command:
// they are registered with the editor first (addMedia) and named by their handle.

export type DocxWrapMode = "inline" | "square" | "tight" | "through" | "topAndBottom" | "behind" | "inFront"
// ST_RelFromH / ST_RelFromV.
export type DocxRelativeH = "margin" | "page" | "column" | "character" | "leftMargin" | "rightMargin" | "insideMargin" | "outsideMargin"
export type DocxRelativeV = "margin" | "page" | "paragraph" | "line" | "topMargin" | "bottomMargin" | "insideMargin" | "outsideMargin"

// What a picture's a:srcRect cuts off each side of it, in thousandths of a percent of its size (ST_Percentage,
// as Word writes it: 25000 is 25%); negative pads. What is left is more than nothing on each axis.
export interface DocxCrop {
	readonly left: number
	readonly top: number
	readonly right: number
	readonly bottom: number
}

// The whole of a picture's side, in srcRect units.
export const CROP_WHOLE = 100_000
// The most a crop pads a side (a hundred times the picture).
export const CROP_MAX_PAD = 10_000_000

// Whether a crop leaves something of the picture on each axis.
export function sensibleCrop(crop: DocxCrop): boolean {
	return crop.left + crop.right < CROP_WHOLE && crop.top + crop.bottom < CROP_WHOLE
}

// The shapes Word's Insert > Shapes gallery offers, by group in its order: PowerPoint's gallery without the action
// buttons (ECMA-376 Part 1 §20.1.10.56 ST_ShapeType, lines with arrowheads by their own names).
export const DOCX_SHAPE_GALLERY = {
	lines: SHAPE_GALLERY.lines,
	rectangles: SHAPE_GALLERY.rectangles,
	basic: SHAPE_GALLERY.basic,
	arrows: SHAPE_GALLERY.arrows,
	equation: SHAPE_GALLERY.equation,
	flowchart: SHAPE_GALLERY.flowchart,
	stars: SHAPE_GALLERY.stars,
	callouts: SHAPE_GALLERY.callouts
} as const

export type DocxShapeGalleryGroup = keyof typeof DOCX_SHAPE_GALLERY
export type DocxShapePreset = (typeof DOCX_SHAPE_GALLERY)[DocxShapeGalleryGroup][number]

const SHAPE_PRESETS: ReadonlySet<string> = new Set(Object.values(DOCX_SHAPE_GALLERY).flat())

export function isDocxShapePreset(value: string): value is DocxShapePreset {
	return SHAPE_PRESETS.has(value)
}

// Arrange > Bring Forward / Bring to Front / Send Backward / Send to Back.
export type DocxDrawingOrder = "forward" | "front" | "backward" | "back"

// A shape's fill or outline colour: RRGGBB, or none.
export type DocxShapeColor = string | "none"

// The widest outline Word sets (1584 pt, ST_LineWidth).
export const MAX_LINE_WIDTH = 20116800

// A cell of a new chart's data: its first row the series' names, its first column the categories' (a scatter
// chart's: the x values).
export type DocxChartCell = string | number | null

// The longest text of a new chart's cell (Excel's limit for a series name).
export const MAX_CHART_TEXT = 255

export type DrawingCommand =
	// `fallback`: the PNG Word shows where it cannot draw an SVG picture (required with one); `altText`: its
	// description.
	| { readonly type: "image.insert"; readonly media: number; readonly fallback?: number; readonly altText?: string }
	// EMUs. A floating drawing's left and top edges stay where they are, or its right and bottom ones when asked.
	| {
			readonly type: "drawing.resize"
			readonly cx: number
			readonly cy: number
			readonly keepRatio?: boolean
			readonly keepRight?: boolean
			readonly keepBottom?: boolean
	  }
	// Offsets from relH and relV. With neither given, the drawing stays placed against what it is now and moves on its
	// page as far as `x` and `y` are from its offsets (section text running sideways measures those another way); with
	// `drawn` it does so on an axis it is aligned on too, which has no offset: `x` or `y` is how far it moves.
	| {
			readonly type: "drawing.position"
			readonly x: number
			readonly y: number
			readonly relH?: DocxRelativeH
			readonly relV?: DocxRelativeV
			readonly drawn?: boolean
	  }
	| { readonly type: "drawing.wrap"; readonly mode: DocxWrapMode }
	| { readonly type: "drawing.altText"; readonly text: string }
	// Clockwise, in quarter turns.
	| { readonly type: "drawing.rotate"; readonly by: 90 | 180 | 270 }
	// A picture cropped to `crop` (all zero: uncropped), its scale kept: the visible part grows or shrinks, a floating
	// one's towards or from the edges drawing.resize keeps.
	| ({ readonly type: "drawing.crop"; readonly keepRight?: boolean; readonly keepBottom?: boolean } & DocxCrop)
	| { readonly type: "drawing.delete" }
	// A shape from the gallery, floating in front of the text where the caret is.
	| { readonly type: "shape.insert"; readonly preset: DocxShapePreset }
	// A text box holding `text` (paragraphs split at line feeds), or WordArt.
	| { readonly type: "textBox.insert"; readonly text: string; readonly wordArt?: boolean }
	// The text of a text box this editor inserted, or the outline of a SmartArt graphic it inserted.
	| { readonly type: "drawing.text"; readonly text: string }
	| { readonly type: "drawing.order"; readonly to: DocxDrawingOrder }
	// The floating drawings selected (two or more) as one group; the group selected back into its members.
	| { readonly type: "drawing.group" }
	| { readonly type: "drawing.ungroup" }
	| { readonly type: "drawing.fill"; readonly color: DocxShapeColor }
	// EMUs.
	| { readonly type: "drawing.outline"; readonly color?: DocxShapeColor; readonly width?: number }
	// A chart of `chart` over `cells` where the selection is, its data embedded as a workbook (Word's Insert >
	// Chart, which starts from sample data).
	| {
			readonly type: "chart.insert"
			readonly chart: ChartEditType
			readonly grouping?: ChartGrouping
			readonly cells: readonly (readonly DocxChartCell[])[]
	  }
	// A SmartArt graphic of gallery layout `layout` where the selection is, holding `text` (a node per line, a
	// leading tab per level below the first; Word's Insert > SmartArt and its text pane).
	| { readonly type: "smartArt.insert"; readonly layout: string; readonly text: string }

const object = { write: true, scope: "document", group: "drawing", context: "drawing" } as const

export const DRAWING_COMMANDS: readonly DocxCommandInfo<DrawingCommand["type"]>[] = [
	{
		type: "image.insert",
		labelKey: "docx.image.insert",
		icon: "image",
		write: true,
		scope: "document",
		group: "insert",
		input: "image",
		async: true
	},
	{ type: "drawing.resize", labelKey: "docx.drawing.resize", icon: "resize", ...object },
	{ type: "drawing.position", labelKey: "docx.drawing.position", icon: "move", ...object },
	{ type: "drawing.wrap", labelKey: "docx.drawing.wrap", icon: "wrap", input: "choice", ...object },
	{ type: "drawing.altText", labelKey: "docx.drawing.altText", icon: "alt-text", input: "text", ...object },
	{ type: "drawing.rotate", labelKey: "docx.drawing.rotate", icon: "rotate", ...object },
	{ type: "drawing.crop", labelKey: "docx.drawing.crop", icon: "crop", ...object },
	{ type: "drawing.delete", labelKey: "docx.drawing.delete", icon: "delete", ...object },
	{
		type: "shape.insert",
		labelKey: "docx.shape.insert",
		icon: "shapes",
		write: true,
		scope: "document",
		group: "insert",
		input: "choice"
	},
	{
		type: "textBox.insert",
		labelKey: "docx.textBox.insert",
		icon: "text-box",
		write: true,
		scope: "document",
		group: "insert",
		input: "text"
	},
	{ type: "drawing.text", labelKey: "docx.drawing.text", icon: "text-box", input: "text", ...object },
	{ type: "drawing.order", labelKey: "docx.drawing.order", icon: "arrange", input: "choice", ...object },
	{ type: "drawing.group", labelKey: "docx.drawing.group", icon: "group", ...object },
	{ type: "drawing.ungroup", labelKey: "docx.drawing.ungroup", icon: "ungroup", ...object },
	{ type: "drawing.fill", labelKey: "docx.drawing.fill", icon: "fill", input: "color", ...object },
	{ type: "drawing.outline", labelKey: "docx.drawing.outline", icon: "outline", input: "color", ...object },
	{
		type: "chart.insert",
		labelKey: "docx.chart.insert",
		icon: "chart",
		write: true,
		scope: "document",
		group: "insert",
		input: "choice",
		async: true
	},
	{
		type: "smartArt.insert",
		labelKey: "docx.smartArt.insert",
		icon: "smart-art",
		write: true,
		scope: "document",
		group: "insert",
		input: "text"
	}
]

const WRAPS = new Set<string>(["inline", "square", "tight", "through", "topAndBottom", "behind", "inFront"])
const RELATIVE_H = new Set<string>(["margin", "page", "column", "character", "leftMargin", "rightMargin", "insideMargin", "outsideMargin"])
const RELATIVE_V = new Set<string>(["margin", "page", "paragraph", "line", "topMargin", "bottomMargin", "insideMargin", "outsideMargin"])
// Extents and offsets are ST_PositiveCoordinate / ST_Coordinate32 (EMUs).
const MAX_EMU = 2147483647
const MAX_ALT_TEXT = 10_000
const MAX_BOX_TEXT = 32_767
const ORDERS = new Set<string>(["forward", "front", "backward", "back"])
const CHART_GROUPINGS: ReadonlyMap<string, ReadonlySet<string>> = new Map(
	INSERT_CHART_TYPES.map(entry => [entry.type, new Set<string>(entry.groupings)])
)
const CHART_TYPES: ReadonlySet<string> = new Set(CHART_GROUPINGS.keys())
const DIAGRAM_LAYOUTS: ReadonlySet<string> = new Set(SMARTART_LAYOUTS.map(entry => entry.uniqueId))

// Alt text XML can hold: no C0 controls but tab and line breaks, no lone surrogate or U+FFFE/FFFF.
function altTextArg(value: object, key: string): string | undefined {
	return xmlTextArg(value, key, MAX_ALT_TEXT)
}

function xmlTextArg(value: object, key: string, max: number): string | undefined {
	const text = stringArg(value, key, max)

	if (text === undefined) return undefined

	for (let k = 0; k < text.length; k++) {
		const code = text.charCodeAt(k)

		if (code >= 0xd800 && code <= 0xdbff && (text.charCodeAt(k + 1) & 0xfc00) === 0xdc00) k++
		else if (
			(code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d) ||
			(code >= 0xd800 && code <= 0xdfff) ||
			code === 0xfffe ||
			code === 0xffff
		)
			return undefined
	}

	return text
}

// A new chart's cells: rows of text, finite numbers and empty cells. The chart reads the rectangle of its rows by
// its longest row, at most MAX_CHART_DATA_CELLS cells.
function chartCellsArg(value: object, key: string): DocxChartCell[][] | undefined {
	const rows = field(value, key)

	if (!Array.isArray(rows) || rows.length === 0 || rows.length > MAX_CHART_DATA_CELLS) return undefined

	const out: DocxChartCell[][] = []
	let count = 0
	let width = 0

	for (const row of rows as unknown[]) {
		if (!Array.isArray(row)) return undefined

		count += row.length
		width = Math.max(width, row.length)

		if (rows.length * width > MAX_CHART_DATA_CELLS) return undefined

		const cells: DocxChartCell[] = []

		for (let index = 0; index < row.length; index++) {
			const cell: unknown = row[index]

			if (cell === null || (typeof cell === "number" && Number.isFinite(cell))) cells.push(cell)
			else if (typeof cell === "string") {
				const text = xmlTextArg(row, String(index), MAX_CHART_TEXT)

				if (text === undefined) return undefined

				cells.push(text)
			} else return undefined
		}

		out.push(cells)
	}

	return count === 0 ? undefined : out
}

function shapeColorArg(value: object, key: string): DocxShapeColor | undefined {
	return field(value, key) === "none" ? "none" : hexArg(value, key)
}

function offsetArg(value: object, key: string): number | undefined {
	return intArg(value, key, -MAX_EMU, MAX_EMU)
}

export const parseDrawingCommand: DocxCommandParser<DrawingCommand> = (type, value) => {
	switch (type) {
		case "image.insert": {
			const media = intArg(value, "media", 1, Number.MAX_SAFE_INTEGER)
			const fallback = optional(value, "fallback", (holder, key) => intArg(holder, key, 1, Number.MAX_SAFE_INTEGER))
			const altText = optional(value, "altText", altTextArg)

			if (media === undefined || !fallback.ok || !altText.ok || fallback.value === media) return undefined

			return {
				type,
				media,
				...(fallback.value === undefined ? {} : { fallback: fallback.value }),
				...(altText.value === undefined ? {} : { altText: altText.value })
			}
		}
		case "drawing.resize": {
			const cx = intArg(value, "cx", 1, MAX_EMU)
			const cy = intArg(value, "cy", 1, MAX_EMU)
			const keepRatio = optional(value, "keepRatio", boolArg)
			const keepRight = optional(value, "keepRight", boolArg)
			const keepBottom = optional(value, "keepBottom", boolArg)

			if (cx === undefined || cy === undefined || !keepRatio.ok || !keepRight.ok || !keepBottom.ok) return undefined

			return {
				type,
				cx,
				cy,
				...(keepRatio.value === undefined ? {} : { keepRatio: keepRatio.value }),
				...(keepRight.value === undefined ? {} : { keepRight: keepRight.value }),
				...(keepBottom.value === undefined ? {} : { keepBottom: keepBottom.value })
			}
		}
		case "drawing.position": {
			const x = offsetArg(value, "x")
			const y = offsetArg(value, "y")
			const relH = optional(value, "relH", (holder, key) => choiceArg<DocxRelativeH>(holder, key, RELATIVE_H))
			const relV = optional(value, "relV", (holder, key) => choiceArg<DocxRelativeV>(holder, key, RELATIVE_V))

			const drawn = optional(value, "drawn", boolArg)

			if (x === undefined || y === undefined || !relH.ok || !relV.ok || !drawn.ok) return undefined

			return {
				type,
				x,
				y,
				...(relH.value === undefined ? {} : { relH: relH.value }),
				...(relV.value === undefined ? {} : { relV: relV.value }),
				...(drawn.value === undefined ? {} : { drawn: drawn.value })
			}
		}
		case "drawing.wrap": {
			const mode = choiceArg<DocxWrapMode>(value, "mode", WRAPS)

			return mode === undefined ? undefined : { type, mode }
		}
		case "drawing.altText": {
			const text = altTextArg(value, "text")

			return text === undefined ? undefined : { type, text }
		}
		case "drawing.rotate": {
			const by = field(value, "by")

			return by === 90 || by === 180 || by === 270 ? { type, by } : undefined
		}
		case "drawing.crop": {
			const sides = ["left", "top", "right", "bottom"].map(key => intArg(value, key, -CROP_MAX_PAD, CROP_WHOLE - 1))
			const [left, top, right, bottom] = sides
			const keepRight = optional(value, "keepRight", boolArg)
			const keepBottom = optional(value, "keepBottom", boolArg)

			if (left === undefined || top === undefined || right === undefined || bottom === undefined) return undefined

			const crop = { left, top, right, bottom }

			if (!sensibleCrop(crop) || !keepRight.ok || !keepBottom.ok) return undefined

			return {
				type,
				...crop,
				...(keepRight.value === undefined ? {} : { keepRight: keepRight.value }),
				...(keepBottom.value === undefined ? {} : { keepBottom: keepBottom.value })
			}
		}
		case "drawing.delete":
		case "drawing.group":
		case "drawing.ungroup":
			return { type }
		case "shape.insert": {
			const preset = choiceArg<DocxShapePreset>(value, "preset", SHAPE_PRESETS)

			return preset === undefined ? undefined : { type, preset }
		}
		case "textBox.insert": {
			const text = xmlTextArg(value, "text", MAX_BOX_TEXT)
			const wordArt = optional(value, "wordArt", boolArg)

			// WordArt is its text.
			if (text === undefined || !wordArt.ok || (wordArt.value === true && text.trim() === "")) return undefined

			return { type, text, ...(wordArt.value === undefined ? {} : { wordArt: wordArt.value }) }
		}
		case "drawing.text": {
			const text = xmlTextArg(value, "text", MAX_BOX_TEXT)

			return text === undefined ? undefined : { type, text }
		}
		case "drawing.order": {
			const to = choiceArg<DocxDrawingOrder>(value, "to", ORDERS)

			return to === undefined ? undefined : { type, to }
		}
		case "drawing.fill": {
			const color = shapeColorArg(value, "color")

			return color === undefined ? undefined : { type, color }
		}
		case "drawing.outline": {
			const color = optional(value, "color", shapeColorArg)
			const width = optional(value, "width", (holder, key) => intArg(holder, key, 0, MAX_LINE_WIDTH))

			if (!color.ok || !width.ok || (color.value === undefined && width.value === undefined)) return undefined

			return {
				type,
				...(color.value === undefined ? {} : { color: color.value }),
				...(width.value === undefined ? {} : { width: width.value })
			}
		}
		case "chart.insert": {
			const chart = choiceArg<ChartEditType>(value, "chart", CHART_TYPES)
			const groupings = chart === undefined ? undefined : CHART_GROUPINGS.get(chart)
			const grouping = optional(value, "grouping", (holder, key) =>
				groupings === undefined ? undefined : choiceArg<ChartGrouping>(holder, key, groupings)
			)
			const cells = chartCellsArg(value, "cells")

			if (chart === undefined || !grouping.ok || cells === undefined) return undefined

			return { type, chart, cells, ...(grouping.value === undefined ? {} : { grouping: grouping.value }) }
		}
		case "smartArt.insert": {
			const layout = choiceArg<string>(value, "layout", DIAGRAM_LAYOUTS)
			const text = xmlTextArg(value, "text", MAX_BOX_TEXT)

			return layout === undefined || text === undefined ? undefined : { type, layout, text }
		}
	}
}
