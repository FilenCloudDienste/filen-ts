import type { MarkupColor } from "@/features/preview/imageEdit/types"

// The markup tools' settings: palette, widths and sizes, and the screen↔source mapping the drawing layer works in.

export type MarkupTool = "pen" | "highlighter" | "arrow" | "text" | "eraser"

export type MarkupWidth = 0 | 1 | 2

// The markup palette, in swatch order.
export const MARKUP_COLORS: readonly { color: MarkupColor; labelKey: ColorLabelKey }[] = [
	{ color: "#ef4444", labelKey: "previewImageEditColorRed" },
	{ color: "#f97316", labelKey: "previewImageEditColorOrange" },
	{ color: "#facc15", labelKey: "previewImageEditColorYellow" },
	{ color: "#22c55e", labelKey: "previewImageEditColorGreen" },
	{ color: "#3b82f6", labelKey: "previewImageEditColorBlue" },
	{ color: "#a855f7", labelKey: "previewImageEditColorPurple" },
	{ color: "#000000", labelKey: "previewImageEditColorBlack" },
	{ color: "#ffffff", labelKey: "previewImageEditColorWhite" }
]

type ColorLabelKey =
	| "previewImageEditColorRed"
	| "previewImageEditColorOrange"
	| "previewImageEditColorYellow"
	| "previewImageEditColorGreen"
	| "previewImageEditColorBlue"
	| "previewImageEditColorPurple"
	| "previewImageEditColorBlack"
	| "previewImageEditColorWhite"

// Stroke widths and text sizes as fractions of the source's longer side, so they look alike on any resolution.
const STROKE_FRACTIONS: readonly [number, number, number] = [0.004, 0.008, 0.016]
const TEXT_FRACTIONS: readonly [number, number, number] = [0.03, 0.045, 0.065]
// A highlighter is a broad marker.
const HIGHLIGHTER_SCALE = 3
export const HIGHLIGHTER_ALPHA = 0.35

export function strokeWidth(width: MarkupWidth, tool: "pen" | "highlighter" | "arrow", longerSide: number): number {
	return STROKE_FRACTIONS[width] * longerSide * (tool === "highlighter" ? HIGHLIGHTER_SCALE : 1)
}

export function textSize(width: MarkupWidth, longerSide: number): number {
	return TEXT_FRACTIONS[width] * longerSide
}

// The face markup text is drawn in, the app's own (index.css): the render worker draws with it, and the page measures
// with it.
export const MARKUP_FONT_FAMILY = "Inter Variable"
export const MARKUP_TEXT_WEIGHT = 600
export const MARKUP_TEXT_LINE_HEIGHT = 1.2
// Where CSS puts the baseline in that line box, in em from its top: the face's ascent and descent (1984 and 494 of
// 2048 units) centred in it. Fixed, not measured, so it holds for every subset and while a fallback draws.
export const MARKUP_TEXT_BASELINE = (MARKUP_TEXT_LINE_HEIGHT + (1984 - 494) / 2048) / 2

export function markupFontSpec(px: number): string {
	return `${String(MARKUP_TEXT_WEIGHT)} ${String(px)}px "${MARKUP_FONT_FAMILY}", sans-serif`
}

// The width in px of a line of markup text at `px` font size.
export type MarkupTextMeasure = (text: string, px: number) => number

// One context for every measure, made on first use. Null where the page has no 2D canvas.
let measureContext: CanvasRenderingContext2D | null | undefined

// A line of markup text measured as the worker draws it, at the time of asking (the face may load meanwhile). Without
// a 2D canvas, 0.6 em a UTF-16 unit.
export function measureMarkupText(text: string, px: number): number {
	measureContext ??= document.createElement("canvas").getContext("2d")

	if (measureContext === null) {
		return text.length * px * 0.6
	}

	measureContext.font = markupFontSpec(px)

	return measureContext.measureText(text).width
}

type PathContext = Pick<CanvasRenderingContext2D, "beginPath" | "moveTo" | "lineTo" | "closePath" | "stroke" | "fill">

// An arrow in the context's own stroke and fill, `width` its line width: the live drawing and the render worker's.
export function drawArrow(ctx: PathContext, from: readonly [number, number], to: readonly [number, number], width: number): void {
	const [x0, y0] = from
	const [x1, y1] = to
	const length = Math.hypot(x1 - x0, y1 - y0)

	if (length === 0) {
		return
	}

	const ux = (x1 - x0) / length
	const uy = (y1 - y0) / length
	// Head length and half-width in the stroke's widths, the shaft stopping where the head begins.
	const head = Math.min(length, width * 4)
	const half = width * 2.5
	const bx = x1 - ux * head
	const by = y1 - uy * head

	ctx.beginPath()
	ctx.moveTo(x0, y0)
	ctx.lineTo(bx, by)
	ctx.stroke()

	ctx.beginPath()
	ctx.moveTo(x1, y1)
	ctx.lineTo(bx - uy * half, by + ux * half)
	ctx.lineTo(bx + uy * half, by - ux * half)
	ctx.closePath()
	ctx.fill()
}

// Mapping between the frame (screen px from the picture's top left) and the upright source's pixels.
export interface MarkupMapping {
	toSource: (x: number, y: number) => readonly [number, number]
	toScreen: (x: number, y: number) => readonly [number, number]
	// Screen px per source px.
	scale: number
}
