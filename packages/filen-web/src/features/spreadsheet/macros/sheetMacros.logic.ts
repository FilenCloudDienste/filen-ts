import { AxisFlag, type SheetAxisLayout } from "@filen/office/core/sheet"
import {
	ITEM_FLOATS,
	ITEM_INTS,
	ItemFlag,
	ItemFloat,
	ItemInt,
	ItemKind,
	rgbaAlpha,
	type DrawingText,
	type Paint
} from "@filen/office/core/drawingml"
import type { ChartRender } from "@filen/office/react/sheet/charts"
import type { DrawingRender } from "@filen/office/react/sheet/drawings"
import type { MacroTriggerReference, MacroTriggerShape } from "@/features/office/macros/runController"

// The workbook's side of macro triggers and reads that the bridge host and the view share: which procedure a shape's or
// a button's macro reference names, what a shape shows as drawn (for the hidden or transparent check, made at click
// time), and the size of rows or columns as a layout gives them.

// ---------------------------------------------------------------------------------------------------------------
// Macro references

// A procedure name part: VBA identifier characters (letters, digits, "_", and any non-ASCII letter).
const NAME_PART = /^[\p{L}_][\p{L}\p{N}_]*$/u

function unquoted(text: string): string | null {
	if (!text.startsWith("'")) {
		return text
	}

	if (!text.endsWith("'") || text.length < 2) {
		return null
	}

	const inner = text.slice(1, -1)

	// A lone quote inside is no quoted name; a doubled one is a quote.
	return /'(?!')/.test(inner.replace(/''/g, "")) ? null : inner.replace(/''/g, "'")
}

// The procedure a shape's `macro` attribute or a control's FmlaMacro names, as Excel writes it: "Macro1",
// "Module1.Macro1", "[0]!Macro1" (this workbook), or "Book1.xlsm!Macro1" / "'My Book.xlsm'!Module1.Macro1" with this
// file's own name, each also with the VBA project's name first ("VBAProject.Module1.Macro1"). null for anything else:
// another workbook ("[1]!X", another file's name), another project, arguments ("'Macro1 5'"), or a reference that is no
// procedure name. `fileName` is the open file's name, `projectName` its VBA project's.
export function parseMacroReference(reference: string, fileName: string, projectName?: string): MacroTriggerReference | null {
	let text = reference.trim()

	if (text.startsWith("=")) {
		text = text.slice(1).trim()
	}

	const bang = text.lastIndexOf("!")

	if (bang >= 0) {
		const book = unquoted(text.slice(0, bang).trim())

		if (book === null || (book !== "[0]" && book.toLowerCase() !== fileName.trim().toLowerCase())) {
			return null
		}

		text = text.slice(bang + 1).trim()
	}

	const name = unquoted(text)

	if (name === null) {
		return null
	}

	const parts = name.split(".")

	if (parts.length === 3 && projectName !== undefined && parts[0]?.toLowerCase() === projectName.toLowerCase()) {
		parts.shift()
	}

	if (parts.length > 2 || !parts.every(part => NAME_PART.test(part))) {
		return null
	}

	const [first, second] = parts

	if (first === undefined) {
		return null
	}

	return second === undefined ? { procedure: first } : { module: first, procedure: second }
}

// ---------------------------------------------------------------------------------------------------------------
// What a shape shows

export type SheetDrawingData = Extract<DrawingRender, { kind: "drawing" }>["drawing"]

export interface DrawnLooks {
	readonly fillAlpha: number | undefined
	readonly lineAlpha: number | undefined
	readonly visibleText: boolean
	readonly picture: boolean
}

// Text below this alpha does not count as shown (the trigger check's own threshold).
const TEXT_MIN_ALPHA = 0.1

const NOTHING_DRAWN: DrawnLooks = Object.freeze({ fillAlpha: undefined, lineAlpha: undefined, visibleText: false, picture: false })

// A frame of a kind not drawn (an opaque placeholder stands in): drawn over its whole box.
const FRAME_DRAWN: DrawnLooks = Object.freeze({ fillAlpha: 1, lineAlpha: undefined, visibleText: false, picture: false })

function maxAlpha(colors: Iterable<number>): number {
	let alpha = 0

	for (const color of colors) {
		alpha = Math.max(alpha, rgbaAlpha(color))
	}

	return alpha
}

// The most opaque a paint draws; a picture fill counts as opaque.
function paintAlpha(paint: Paint | undefined): number {
	switch (paint?.kind) {
		case undefined:
			return 0
		case "solid":
			return rgbaAlpha(paint.color)
		case "linear":
		case "path":
		case "gradient":
			return maxAlpha(paint.stops.colors)
		case "pattern":
			return Math.max(rgbaAlpha(paint.foreground), rgbaAlpha(paint.background))
		case "image":
			return 1
		case "shaded":
			return Math.max(maxAlpha(paint.colors), paint.ramp === null ? 0 : rgbaAlpha(paint.ramp.center))
	}
}

function shows(
	text: string,
	color: number,
	outline: { readonly color: number; readonly width: number } | undefined,
	opacity: number
): boolean {
	return (
		text.trim() !== "" &&
		(rgbaAlpha(color) * opacity >= TEXT_MIN_ALPHA ||
			((outline?.width ?? 0) > 0 && rgbaAlpha(outline?.color ?? 0) * opacity >= TEXT_MIN_ALPHA))
	)
}

function textShown(text: DrawingText | undefined, paints: readonly Paint[], opacity: number): boolean {
	switch (text?.kind) {
		case "body":
			return text.paragraphs.some(paragraph => paragraph.runs.some(run => shows(run.text, run.color, run.outline, opacity)))
		case "glyphs":
		case "block":
			return text.fill === undefined
				? shows(text.run.text, text.run.color, text.run.outline, opacity)
				: text.run.text.trim() !== "" && paintAlpha(paints[text.fill]) * opacity >= TEXT_MIN_ALPHA
		// A story the host lays out: none in a workbook. Unknown counts as not shown.
		case "story":
		case undefined:
			return false
	}
}

// The opacity an item's clips draw it at (each clip's group opacity, its parents' too): 0 when a clip hides it
// (an empty clip, or opacity 0).
function clipOpacity(drawing: SheetDrawingData, item: number): number {
	const clips = drawing.clips ?? []
	let clip = drawing.itemClips?.[item] ?? -1
	let opacity = 1

	// Parents are earlier clips: the walk ends within clips.length steps.
	for (let steps = 0; clip >= 0 && steps <= clips.length; steps++) {
		const entry = clips[clip]

		if (entry === undefined) {
			return 0
		}

		if (entry.commandCount === 0 && (entry.shapes?.length ?? 0) === 0 && (entry.add?.length ?? 0) === 0) {
			return 0
		}

		opacity *= entry.opacity ?? 1
		clip = entry.parent < clip ? entry.parent : -1
	}

	return opacity
}

// What a drawn object shows, from its display list as the session renders it now, item by item: the most opaque fill
// and line (a line only with a width), whether any text shows and whether it draws a picture. Hidden items, items of
// no area (a line keeps its stroke) and items a clip hides draw nothing; a clip's opacity scales what it draws.
// `source`: only the items of that group member (DrawingMacroArea.source) count. A chart frame is measured from its
// chart's own display list (ChartRender: its chart area's fill counts only as drawn); a frame of another kind shows its
// whole box; an empty or failed render, or a chart frame's render that is not its chart's, shows nothing.
export function drawnLooks(render: DrawingRender | ChartRender | null, source?: number): DrawnLooks {
	if (render?.kind === "placeholder" && render.reason === "graphic" && source === undefined) {
		return FRAME_DRAWN
	}

	if (render?.kind !== "drawing") {
		return NOTHING_DRAWN
	}

	const drawing = render.drawing
	const ints = drawing.itemInts
	const floats = drawing.itemFloats
	const count = Math.min(drawing.itemCount, Math.floor(ints.length / ITEM_INTS), Math.floor(floats.length / ITEM_FLOATS))
	let lineAlpha: number | undefined
	let fillAlpha: number | undefined
	let visibleText = false
	let picture = false

	for (let item = 0; item < count; item++) {
		const i = item * ITEM_INTS
		const f = item * ITEM_FLOATS

		if (((ints[i + ItemInt.FLAGS] ?? 0) & ItemFlag.HIDDEN) !== 0 || (source !== undefined && ints[i + ItemInt.SOURCE] !== source)) {
			continue
		}

		const opacity = clipOpacity(drawing, item)
		const a = floats[f + ItemFloat.A] ?? 0
		const b = floats[f + ItemFloat.B] ?? 0
		const c = floats[f + ItemFloat.C] ?? 0
		const d = floats[f + ItemFloat.D] ?? 0

		if (opacity <= 0 || a * d - b * c === 0) {
			continue
		}

		const area = (floats[f + ItemFloat.WIDTH] ?? 0) > 0 && (floats[f + ItemFloat.HEIGHT] ?? 0) > 0
		const ref = ints[i + ItemInt.REF] ?? -1

		switch (ints[i + ItemInt.KIND]) {
			case ItemKind.PATH: {
				const fill = drawing.paints[ints[i + ItemInt.FILL] ?? -1]
				const stroke = drawing.strokes[ints[i + ItemInt.STROKE] ?? -1]

				if (area && fill !== undefined) {
					fillAlpha = Math.max(fillAlpha ?? 0, paintAlpha(fill) * opacity)
					picture ||= fill.kind === "image"
				}

				if (stroke !== undefined && stroke.width > 0) {
					lineAlpha = Math.max(lineAlpha ?? 0, paintAlpha(drawing.paints[stroke.paint]) * opacity)
				}

				break
			}
			case ItemKind.IMAGE:
				picture ||= area && drawing.images[ref] !== undefined
				break
			case ItemKind.TEXT:
				visibleText ||= textShown(drawing.texts[ref], drawing.paints, opacity)
				break
		}
	}

	return { fillAlpha, lineAlpha, visibleText, picture }
}

export interface ClientBox {
	readonly left: number
	readonly top: number
	readonly width: number
	readonly height: number
}

// A trigger's shape for the run controller's check, in client pixels: its box as drawn on screen, within `area` (the
// grid's visible cells).
export function triggerShape(box: ClientBox, area: ClientBox, hidden: boolean, looks: DrawnLooks): MacroTriggerShape {
	return {
		hidden,
		x: box.left,
		y: box.top,
		width: box.width,
		height: box.height,
		area: { x: area.left, y: area.top, width: area.width, height: area.height },
		fillAlpha: looks.fillAlpha,
		lineAlpha: looks.lineAlpha,
		visibleText: looks.visibleText,
		picture: looks.picture
	}
}

// ---------------------------------------------------------------------------------------------------------------
// Row and column sizes

// The first entry of `axis` that ends after `index`.
function firstEntry(axis: SheetAxisLayout, index: number): number {
	let low = 0
	let high = axis.indices.length

	while (low < high) {
		const mid = (low + high) >>> 1
		const end = (axis.indices[mid] ?? 0) + (axis.counts?.[mid] ?? 1)

		if (end <= index) {
			low = mid + 1
		} else {
			high = mid
		}
	}

	return low
}

// The size (pixels at 100 %, 0 for a hidden one) every row or column of `spans` has, or null when they differ.
// Walks only the layout's entries the spans cover.
export function axisSpanSize(axis: SheetAxisLayout, spans: readonly { readonly at: number; readonly count: number }[]): number | null {
	let size: number | undefined

	const take = (next: number): boolean => {
		size ??= next

		return size === next
	}

	for (const span of spans) {
		const end = span.at + span.count
		let covered = 0

		for (let k = firstEntry(axis, span.at); k < axis.indices.length; k++) {
			const start = axis.indices[k] ?? 0

			if (start >= end) {
				break
			}

			const stop = Math.min(end, start + (axis.counts?.[k] ?? 1))

			covered += stop - Math.max(start, span.at)

			if (!take(((axis.flags[k] ?? 0) & AxisFlag.HIDDEN) !== 0 ? 0 : (axis.sizes[k] ?? axis.defaultSize))) {
				return null
			}
		}

		if (covered < span.count && !take(axis.defaultSize)) {
			return null
		}
	}

	return size ?? null
}
