import {
	PDF_MAX_VERTICES,
	PDF_MEASURE_KINDS,
	PDF_MEASURE_UNITS,
	PDF_PRESET_STAMPS,
	PDF_REVIEW_STATES,
	type PdfAnnotationRef,
	type PdfLineEnding,
	type PdfMarkupKind,
	type PdfMeasureKind,
	type PdfMeasureUnit,
	type PdfPoint,
	type PdfPresetStamp,
	type PdfQuad,
	type PdfRect,
	type PdfReviewState,
	type PdfRgb,
	type PdfTextAlign,
	type PdfTextFont
} from "../../../core/pdfedit/annotations"
import {
	addCallout,
	addDocumentAttachment,
	addFileAttachment,
	addImageStamp,
	addInk,
	addInkStroke,
	addLine,
	addMeasure,
	addPolyShape,
	addPresetStamp,
	addReply,
	addShape,
	addStickyNote,
	addTextBox,
	addTextMarkup,
	deleteAnnotation,
	flattenAnnotations,
	moveAnnotation,
	importXfdf,
	PdfAnnotationError,
	removeDocumentAttachment,
	resizeAnnotation,
	setAnnotationStyle,
	setAnnotationText,
	setCalloutAnchor,
	setReviewState,
	withPageScope,
	xfdfNeedsTextLayout,
	type PdfAnnotationStyle,
	type PdfCreated
} from "../annotations/index"
import { refuseTextRedaction } from "../annotations/shared"
import { parseXfdf, XFDF_MAX_BYTES, XfdfError, type XfdfAnnotation } from "../../../core/pdfedit/xfdf"
import { isTextFont, needsTextLayout } from "../../../core/pdfedit/textFonts"
import {
	layOutMade,
	PDF_TEXT_LAYOUT_MAX_CHARS,
	PDF_TEXT_LAYOUT_MAX_ENTRIES,
	PDF_TEXT_LAYOUT_MAX_KEY,
	withTextLayout,
	type PdfTextLayout,
	type PdfTextLayoutEntry
} from "../annotations/textAppearance"
import { PdfEngineRefusal } from "../context"
import { insertedImageBytes } from "../pages/organise"
import {
	isFiniteNumber,
	isFiniteTuple,
	isIndex,
	isRecord,
	isText,
	parseQuad,
	parseRect,
	parseRgb,
	requirePage,
	type PdfCommandContext,
	type PdfCommandOutcome,
	type PdfCommandTable
} from "./types"

// Annotations and comments (dom/pdfedit/annotations) as editor commands: each is one journal operation, its arguments
// checked here (they arrive structured-cloned), its author and text carried in them so a rebuild replays it alike.
// Geometry is MuPDF page space (points, origin at the page's top left, y down). A command that makes an annotation
// reports it, so the page selects it (and the ink tool adds its next stroke to it). Locked annotations are refused
// ("notAllowed"); a missing one or malformed geometry is a "badRequest".

// The longest text a note, text box or reply takes, and an author's name (every annotation command, Fill & Sign too).
const MAX_TEXT = 100_000
export const MAX_AUTHOR = 256
// The largest encoded image a stamp takes (the host scales pictures down before).
export const PDF_STAMP_MAX_BYTES = 16 * 1024 * 1024
// The most quads one markup takes (a drag over a few pages' worth of lines).
const MAX_QUADS = 4096
// The largest file one attachment takes (the edit budget refuses less where memory is short).
export const PDF_ATTACHMENT_MAX_BYTES = 256 * 1024 * 1024
// The longest attachment name and media type taken (the engine shortens the name further).
const MAX_FILE_NAME = 4096
const MAX_MIME = 255
// An embedded tree key, as listed by the attachments read.
const MAX_KEY = 65_536

// What an XFDF import is refused with: the file is not XFDF, or it has no comments.
export const XFDF_INVALID = "annotations.xfdfInvalid"
export const XFDF_EMPTY = "annotations.xfdfEmpty"

const MARKUPS: readonly PdfMarkupKind[] = ["Highlight", "Underline", "StrikeOut", "Squiggly"]
const ENDINGS: readonly PdfLineEnding[] = [
	"None",
	"Square",
	"Circle",
	"Diamond",
	"OpenArrow",
	"ClosedArrow",
	"Butt",
	"ROpenArrow",
	"RClosedArrow",
	"Slash"
]
// The commands that take a text layout, laid out ahead by the annotationTextPrepare request.
export const PDF_TEXT_LAYOUT_COMMANDS = [
	"annotations.textBox",
	"annotations.callout",
	"annotations.text",
	"annotations.style",
	"annotations.resize",
	"annotations.importXfdf",
	"fillSign.text"
] as const

export type PdfTextLayoutCommand = (typeof PDF_TEXT_LAYOUT_COMMANDS)[number]

// The largest text layout a command takes (core/pdfedit/textBoxLayout.ts: subsets of the faces its boxes use).
const MAX_LAYOUT_BYTES = 32 * 1024 * 1024
// A layout's entry keys together: the boxes' texts escaped (at most six characters each) and their geometry.
const MAX_LAYOUT_KEYS = 6 * PDF_TEXT_LAYOUT_MAX_CHARS + 1024 * PDF_TEXT_LAYOUT_MAX_ENTRIES
const ALIGNS: readonly PdfTextAlign[] = ["left", "center", "right"]

interface Target {
	readonly page: number
	readonly id: number
}

interface Authored {
	readonly page: number
	readonly author: string
}

// Laid out ahead (annotationTextPrepare) for a text box whose text is set in embedded fonts (textAppearance.ts).
interface Laid {
	readonly layout?: PdfTextLayout
}

interface Stroke {
	readonly color?: PdfRgb
	readonly width?: number
	readonly opacity?: number
}

export interface PdfAnnotationCommands {
	"annotations.textBox": Authored &
		Laid & {
			readonly rect: PdfRect
			readonly text: string
			readonly font: PdfTextFont
			readonly size: number
			readonly color: PdfRgb
			readonly align: PdfTextAlign
		}
	"annotations.ink": Authored & Stroke & { readonly strokes: readonly (readonly PdfPoint[])[] }
	"annotations.inkStroke": Target & { readonly stroke: readonly PdfPoint[] }
	// Over `quads`, or over the text between `from` and `to` (the page's structured text finds the quads).
	"annotations.markup": Authored & {
		readonly kind: PdfMarkupKind
		readonly quads?: readonly PdfQuad[]
		readonly from?: PdfPoint
		readonly to?: PdfPoint
		readonly color?: PdfRgb
		readonly opacity?: number
	}
	"annotations.shape": Authored & Stroke & { readonly kind: "Square" | "Circle"; readonly rect: PdfRect; readonly fill?: PdfRgb }
	"annotations.line": Authored &
		Stroke & { readonly from: PdfPoint; readonly to: PdfPoint; readonly start?: PdfLineEnding; readonly end?: PdfLineEnding }
	"annotations.image": Authored & { readonly rect: PdfRect; readonly image: Uint8Array }
	"annotations.stamp": Authored & { readonly rect: PdfRect; readonly name: PdfPresetStamp }
	"annotations.note": Authored & { readonly at: PdfPoint; readonly text: string; readonly color?: PdfRgb }
	"annotations.move": Target & { readonly dx: number; readonly dy: number }
	"annotations.resize": Target & Laid & { readonly rect: PdfRect }
	// Points a callout's leader at `anchor`.
	"annotations.anchor": Target & { readonly anchor: PdfPoint }
	// `rect`: the rect a text box takes along, for its text in the new style.
	"annotations.style": Target & Laid & { readonly style: PdfAnnotationStyle; readonly rect?: PdfRect }
	// `rect`: the rect a text box takes along, for its new text.
	"annotations.text": Target & Laid & { readonly text: string; readonly rect?: PdfRect }
	"annotations.delete": Target
	"annotations.reply": Target & { readonly text: string; readonly author: string }
	"annotations.state": Target & { readonly state: PdfReviewState; readonly author: string }
	// A text box with a leader line pointing at `anchor`.
	"annotations.callout": Authored &
		Laid & {
			readonly rect: PdfRect
			readonly text: string
			readonly font: PdfTextFont
			readonly size: number
			readonly color: PdfRgb
			readonly align: PdfTextAlign
			readonly anchor: PdfPoint
		}
	// A polygon (optionally filled, or drawn as a cloud) or a polyline (with line endings).
	"annotations.poly": Authored &
		Stroke & {
			readonly kind: "Polygon" | "PolyLine"
			readonly vertices: readonly PdfPoint[]
			readonly fill?: PdfRgb
			readonly cloud?: boolean
			readonly start?: PdfLineEnding
			readonly end?: PdfLineEnding
		}
	// A distance, perimeter or area measured at the page's real size.
	"annotations.measure": Authored &
		Stroke & { readonly kind: PdfMeasureKind; readonly points: readonly PdfPoint[]; readonly unit: PdfMeasureUnit }
	// Every annotation drawn into its page (the save option "Flatten annotations").
	"annotations.flatten": Record<string, never>
	// The comments of an XFDF file (its bytes, UTF-8 or UTF-16) added to the document (core/pdfedit/xfdf.ts).
	"annotations.importXfdf": { readonly xfdf: Uint8Array } & Laid
	// A file embedded as a document attachment, and one removed by its key.
	"annotations.attach": AttachedFile
	"annotations.detach": { readonly key: string }
	// A file attachment annotation whose icon's top-left is `at`.
	"annotations.fileAttachment": Authored & AttachedFile & { readonly at: PdfPoint }
}

interface AttachedFile {
	readonly name: string
	readonly mime: string
	readonly bytes: Uint8Array
	readonly modified?: number
}

// --- Argument checks ---

function point(value: unknown): PdfPoint | null {
	return isFiniteTuple(value, 2) ? [value[0] ?? 0, value[1] ?? 0] : null
}

function points(value: unknown): PdfPoint[] | null {
	if (!Array.isArray(value) || value.length === 0) return null

	const out: PdfPoint[] = []

	for (const entry of value) {
		const parsed = point(entry)

		if (parsed === null) return null

		out.push(parsed)
	}

	return out
}

// Points of a polygon, polyline or measurement: at most PDF_MAX_VERTICES.
function vertices(value: unknown): PdfPoint[] | null {
	return Array.isArray(value) && value.length <= PDF_MAX_VERTICES ? points(value) : null
}

// A text box's style and text, shared by the text box and the callout.
function textStyle(
	args: Readonly<Record<string, unknown>>
): { rect: PdfRect; text: string; font: PdfTextFont; size: number; color: PdfRgb; align: PdfTextAlign } | null {
	const box = parseRect(args["rect"])
	const font = isTextFont(args["font"]) ? args["font"] : null
	const align = oneOf(args["align"], ALIGNS)
	const color = parseRgb(args["color"])
	const size = args["size"]
	const text = args["text"]

	return box === null || font === null || align === null || color === null || !isFiniteNumber(size) || !isText(text, MAX_TEXT)
		? null
		: { rect: box, text, font, size, color, align }
}

function oneOf<T extends string>(value: unknown, allowed: readonly T[]): T | null {
	return typeof value === "string" && (allowed as readonly string[]).includes(value) ? (value as T) : null
}

function target(args: unknown): Target | null {
	return isRecord(args) && isIndex(args["page"]) && isIndex(args["id"]) ? { page: args["page"], id: args["id"] } : null
}

function authored(args: unknown): Authored | null {
	return isRecord(args) && isIndex(args["page"]) && isText(args["author"], MAX_AUTHOR)
		? { page: args["page"], author: args["author"] }
		: null
}

// The optional stroke style; null when one given is malformed.
function stroke(args: Readonly<Record<string, unknown>>): Stroke | null {
	const out: { color?: PdfRgb; width?: number; opacity?: number } = {}

	if (args["color"] !== undefined) {
		const color = parseRgb(args["color"])

		if (color === null) return null

		out.color = color
	}

	for (const key of ["width", "opacity"] as const) {
		const value = args[key]

		if (value === undefined) continue
		if (!isFiniteNumber(value) || value < 0) return null

		out[key] = value
	}

	return out
}

// Fields that must be absent or valid, parsed one by one: null when any is malformed.
function optional<T>(value: unknown, parse: (value: unknown) => T | null): { readonly ok: boolean; readonly value?: T } {
	if (value === undefined) return { ok: true }

	const parsed = parse(value)

	return parsed === null ? { ok: false } : { ok: true, value: parsed }
}

function parseStyle(value: unknown): PdfAnnotationStyle | null {
	if (!isRecord(value)) return null

	const color = optional(value["color"], parseRgb)
	const fill = value["fill"] === null ? { ok: true, value: null } : optional(value["fill"], parseRgb)
	const font = optional(value["font"], entry => (isTextFont(entry) ? entry : null))
	const align = optional(value["align"], entry => oneOf(entry, ALIGNS))
	const numeric = (entry: unknown): number | null => (isFiniteNumber(entry) && entry >= 0 ? entry : null)
	const opacity = optional(value["opacity"], numeric)
	const width = optional(value["width"], numeric)
	const size = optional(value["size"], numeric)
	const endings = optional(value["lineEndings"], entry => {
		if (!isRecord(entry)) return null

		const start = oneOf(entry["start"], ENDINGS)
		const end = oneOf(entry["end"], ENDINGS)

		return start === null || end === null ? null : { start, end }
	})

	if (![color, fill, font, align, opacity, width, size, endings].every(entry => entry.ok)) return null

	return {
		...(color.value === undefined ? {} : { color: color.value }),
		...(fill.value === undefined ? {} : { fill: fill.value }),
		...(font.value === undefined ? {} : { font: font.value }),
		...(align.value === undefined ? {} : { align: align.value }),
		...(opacity.value === undefined ? {} : { opacity: opacity.value }),
		...(width.value === undefined ? {} : { width: width.value }),
		...(size.value === undefined ? {} : { size: size.value }),
		...(endings.value === undefined ? {} : { lineEndings: endings.value })
	}
}

// An XFDF file's annotations; refused ("badRequest") with XFDF_INVALID when it is not XFDF, XFDF_EMPTY when it has
// no comments.
function xfdfEntries(xfdf: Uint8Array): XfdfAnnotation[] {
	let entries: XfdfAnnotation[]

	try {
		entries = parseXfdf(xfdf)
	} catch (error) {
		if (error instanceof XfdfError) throw new PdfEngineRefusal("badRequest", XFDF_INVALID)

		throw error
	}

	if (entries.length === 0) throw new PdfEngineRefusal("badRequest", XFDF_EMPTY)

	return entries
}

// The entries mayLayOutText read, for the dry run that follows it in the same request: the file is parsed once there.
// Taken by that run, so the history's arguments never keep them.
const preparedXfdf = new WeakMap<Uint8Array, XfdfAnnotation[]>()

function attachedFile(args: unknown): AttachedFile | null {
	if (!isRecord(args)) return null

	const { name, mime, bytes, modified } = args

	if (!isText(name, MAX_FILE_NAME) || !isText(mime, MAX_MIME)) return null
	if (!(bytes instanceof Uint8Array) || bytes.byteLength === 0 || bytes.byteLength > PDF_ATTACHMENT_MAX_BYTES) return null
	if (modified !== undefined && !isFiniteNumber(modified)) return null

	return { name, mime, bytes, ...(modified === undefined ? {} : { modified }) }
}

function layoutEntry(value: unknown): PdfTextLayoutEntry | null {
	if (!isRecord(value) || !isText(value["key"], PDF_TEXT_LAYOUT_MAX_KEY)) return null
	if (value["self"] === true) return { self: true, key: value["key"] }

	return isIndex(value["page"]) && isIndex(value["at"]) ? { page: value["page"], at: value["at"], key: value["key"] } : null
}

// A command's optional text layout: absent, well-formed, or malformed (ok false). At most one entry is the command's
// own box; an import names every box by place.
export function parseLayout(args: Readonly<Record<string, unknown>>): { readonly ok: boolean; readonly value?: PdfTextLayout } {
	return optional(args["layout"], value => {
		if (!isRecord(value)) return null

		const { bytes, entries } = value

		if (!(bytes instanceof Uint8Array) || bytes.byteLength === 0 || bytes.byteLength > MAX_LAYOUT_BYTES) return null
		if (!Array.isArray(entries) || entries.length === 0 || entries.length > PDF_TEXT_LAYOUT_MAX_ENTRIES) return null

		const parsed = (entries as unknown[]).map(layoutEntry)

		const out = parsed.filter(entry => entry !== null)

		if (out.length !== parsed.length || out.filter(entry => entry.self === true).length > 1) return null
		if (out.reduce((total, entry) => total + entry.key.length, 0) > MAX_LAYOUT_KEYS) return null

		return { bytes, entries: out }
	})
}

// Arguments with their layout parsed in; null when it is malformed.
function withLayout<A extends object>(args: Readonly<Record<string, unknown>>, parsed: A | null): (A & Laid) | null {
	const layout = parseLayout(args)

	if (parsed === null || !layout.ok) return null

	return layout.value === undefined ? parsed : { ...parsed, layout: layout.value }
}

// Arguments with their optional rect parsed in; null when it is malformed.
function withRect<A extends object>(args: Readonly<Record<string, unknown>>, parsed: A): (A & { readonly rect?: PdfRect }) | null {
	const rect = optional(args["rect"], parseRect)

	if (!rect.ok) return null

	return rect.value === undefined ? parsed : { ...parsed, rect: rect.value }
}

// The bytes a layout adds to the document.
function layoutBytes(args: Laid): number {
	return args.layout?.bytes.byteLength ?? 0
}

// --- Running ---

// Runs an annotation function with its pages closed afterwards, its errors as the editor's refusals.
export function guarded<T>(context: PdfCommandContext, run: () => T): T {
	try {
		return withPageScope(context.document, run)
	} catch (error) {
		if (error instanceof PdfAnnotationError) {
			throw new PdfEngineRefusal(error.reason === "locked" ? "notAllowed" : "badRequest", error.message)
		}

		throw error
	}
}

function made(created: PdfCreated): PdfCommandOutcome {
	return { pages: created.pages, created: created.ref }
}

// Runs a change of the text box `target` (null: a command that makes one, reporting it) with its laid-out text kept or
// drawn (textAppearance.ts).
export function laidOut<T extends readonly number[] | PdfCommandOutcome>(
	context: PdfCommandContext,
	target: Target | null,
	layout: PdfTextLayout | undefined,
	change: () => T,
	created: (outcome: T) => Target | null = outcome => ("created" in outcome ? outcome.created : null)
): T {
	return withTextLayout(
		{
			mupdf: context.mupdf,
			document: context.document,
			shareFonts: context.signatures.fields.length === 0,
			probe: context.textProbe
		},
		target === null ? null : { page: target.page, id: target.id },
		layout,
		change,
		created
	)
}

// The quads of the text between two points of a page, from its structured text (what a drag over text marks).
export function textQuadsBetween(context: PdfCommandContext, page: number, from: PdfPoint, to: PdfPoint): PdfQuad[] {
	requirePage(context, page)

	const text = context.page(page).toStructuredText("preserve-whitespace")

	try {
		return text.highlight([from[0], from[1]], [to[0], to[1]], MAX_QUADS).map(entry => parseQuad(entry) ?? [0, 0, 0, 0, 0, 0, 0, 0])
	} finally {
		text.destroy()
	}
}

export const ANNOTATION_COMMANDS: PdfCommandTable<PdfAnnotationCommands> = {
	"annotations.textBox": {
		tool: "annotate",
		bytes: layoutBytes,
		// The box is new: its arguments alone decide whether it needs a layout.
		mayLayOutText: args => needsTextLayout(args.font, args.text),
		parse: args => {
			const base = authored(args)

			if (base === null || !isRecord(args)) return null

			const style = textStyle(args)

			return withLayout(args, style === null ? null : { ...base, ...style })
		},
		run: (context, args) =>
			guarded(context, () =>
				laidOut(context, null, args.layout, () => made(addTextBox(context.document, { ...args, now: context.now() })))
			)
	},
	"annotations.ink": {
		tool: "annotate",
		parse: args => {
			const base = authored(args)

			if (base === null || !isRecord(args) || !Array.isArray(args["strokes"])) return null

			const style = stroke(args)
			const strokes = (args["strokes"] as unknown[]).map(points)

			return style === null || strokes.length === 0 || strokes.some(entry => entry === null)
				? null
				: { ...base, ...style, strokes: strokes.filter(entry => entry !== null) }
		},
		run: (context, args) => guarded(context, () => made(addInk(context.document, { ...args, now: context.now() })))
	},
	"annotations.inkStroke": {
		tool: "annotate",
		target: "id",
		parse: args => {
			const ref = target(args)
			const line = isRecord(args) ? points(args["stroke"]) : null

			return ref === null || line === null ? null : { ...ref, stroke: line }
		},
		run: (context, args) => guarded(context, () => addInkStroke(context.document, args, args.stroke, context.now()))
	},
	"annotations.markup": {
		tool: "annotate",
		parse: args => {
			const base = authored(args)

			if (base === null || !isRecord(args)) return null

			const kind = oneOf(args["kind"], MARKUPS)
			const color = optional(args["color"], parseRgb)
			const opacity = optional(args["opacity"], entry => (isFiniteNumber(entry) ? entry : null))
			const from = optional(args["from"], point)
			const to = optional(args["to"], point)
			const quads = optional(args["quads"], entry => {
				if (!Array.isArray(entry) || entry.length > MAX_QUADS) return null

				const parsed = entry.map(parseQuad)

				return parsed.some(value => value === null) ? null : parsed.filter(value => value !== null)
			})
			const between = from.value !== undefined && to.value !== undefined

			if (kind === null || ![color, opacity, from, to, quads].every(entry => entry.ok)) return null
			// Quads, or both points of a drag.
			if (quads.value === undefined ? !between : from.value !== undefined || to.value !== undefined) return null

			return {
				...base,
				kind,
				...(quads.value === undefined ? {} : { quads: quads.value }),
				...(from.value === undefined ? {} : { from: from.value }),
				...(to.value === undefined ? {} : { to: to.value }),
				...(color.value === undefined ? {} : { color: color.value }),
				...(opacity.value === undefined ? {} : { opacity: opacity.value })
			}
		},
		run: (context, args) => {
			const quads =
				args.quads ??
				(args.from !== undefined && args.to !== undefined ? textQuadsBetween(context, args.page, args.from, args.to) : [])

			if (quads.length === 0) throw new PdfEngineRefusal("badRequest", "no text there")

			return guarded(context, () =>
				made(
					addTextMarkup(context.document, {
						page: args.page,
						author: args.author,
						now: context.now(),
						kind: args.kind,
						quads,
						...(args.color === undefined ? {} : { color: args.color }),
						...(args.opacity === undefined ? {} : { opacity: args.opacity })
					})
				)
			)
		}
	},
	"annotations.shape": {
		tool: "annotate",
		parse: args => {
			const base = authored(args)

			if (base === null || !isRecord(args)) return null

			const kind = oneOf(args["kind"], ["Square", "Circle"] as const)
			const box = parseRect(args["rect"])
			const style = stroke(args)
			const fill = optional(args["fill"], parseRgb)

			return kind === null || box === null || style === null || !fill.ok
				? null
				: { ...base, ...style, kind, rect: box, ...(fill.value === undefined ? {} : { fill: fill.value }) }
		},
		run: (context, args) => guarded(context, () => made(addShape(context.document, { ...args, now: context.now() })))
	},
	"annotations.line": {
		tool: "annotate",
		parse: args => {
			const base = authored(args)

			if (base === null || !isRecord(args)) return null

			const from = point(args["from"])
			const to = point(args["to"])
			const style = stroke(args)
			const start = optional(args["start"], entry => oneOf(entry, ENDINGS))
			const end = optional(args["end"], entry => oneOf(entry, ENDINGS))

			return from === null || to === null || style === null || !start.ok || !end.ok
				? null
				: {
						...base,
						...style,
						from,
						to,
						...(start.value === undefined ? {} : { start: start.value }),
						...(end.value === undefined ? {} : { end: end.value })
					}
		},
		run: (context, args) => guarded(context, () => made(addLine(context.document, { ...args, now: context.now() })))
	},
	"annotations.image": {
		tool: "annotate",
		// setStampImage adds the picture as insertImage does, so it counts the same.
		bytes: (args, mupdf) => insertedImageBytes(mupdf, args.image),
		parse: args => {
			const base = authored(args)

			if (base === null || !isRecord(args)) return null

			const box = parseRect(args["rect"])
			const image = args["image"]

			return box === null || !(image instanceof Uint8Array) || image.byteLength === 0 || image.byteLength > PDF_STAMP_MAX_BYTES
				? null
				: { ...base, rect: box, image }
		},
		run: (context, args) => {
			requirePage(context, args.page)

			return guarded(context, () => made(addImageStamp(context.mupdf, context.document, { ...args, now: context.now() })))
		}
	},
	"annotations.stamp": {
		tool: "annotate",
		parse: args => {
			const base = authored(args)

			if (base === null || !isRecord(args)) return null

			const box = parseRect(args["rect"])
			const name = oneOf(args["name"], PDF_PRESET_STAMPS)

			return box === null || name === null ? null : { ...base, rect: box, name }
		},
		run: (context, args) => guarded(context, () => made(addPresetStamp(context.document, { ...args, now: context.now() })))
	},
	"annotations.note": {
		tool: "annotate",
		parse: args => {
			const base = authored(args)

			if (base === null || !isRecord(args)) return null

			const at = point(args["at"])
			const color = optional(args["color"], parseRgb)

			return at === null || !color.ok || !isText(args["text"], MAX_TEXT)
				? null
				: { ...base, at, text: args["text"], ...(color.value === undefined ? {} : { color: color.value }) }
		},
		run: (context, args) => guarded(context, () => made(addStickyNote(context.document, { ...args, now: context.now() })))
	},
	"annotations.move": {
		tool: "annotate",
		target: "id",
		parse: args => {
			const ref = target(args)

			return ref === null || !isRecord(args) || !isFiniteNumber(args["dx"]) || !isFiniteNumber(args["dy"])
				? null
				: { ...ref, dx: args["dx"], dy: args["dy"] }
		},
		run: (context, args) =>
			guarded(context, () => {
				refuseTextRedaction(context.document, args)

				return laidOut(context, args, undefined, () => moveAnnotation(context.document, args, args.dx, args.dy, context.now()))
			})
	},
	"annotations.resize": {
		tool: "annotate",
		target: "id",
		bytes: layoutBytes,
		parse: args => {
			const ref = target(args)
			const box = isRecord(args) ? parseRect(args["rect"]) : null

			return ref === null || box === null || !isRecord(args) ? null : withLayout(args, { ...ref, rect: box })
		},
		run: (context, args) =>
			guarded(context, () => {
				refuseTextRedaction(context.document, args)

				return laidOut(context, args, args.layout, () => resizeAnnotation(context.document, args, args.rect, context.now()))
			})
	},
	"annotations.anchor": {
		tool: "annotate",
		target: "id",
		parse: args => {
			const ref = target(args)
			const anchor = isRecord(args) ? point(args["anchor"]) : null

			return ref === null || anchor === null ? null : { ...ref, anchor }
		},
		run: (context, args) =>
			guarded(context, () =>
				laidOut(context, args, undefined, () => setCalloutAnchor(context.document, args, args.anchor, context.now()))
			)
	},
	"annotations.style": {
		tool: "annotate",
		target: "id",
		bytes: layoutBytes,
		parse: args => {
			const ref = target(args)
			const style = isRecord(args) ? parseStyle(args["style"]) : null

			if (ref === null || style === null || !isRecord(args)) return null

			return withLayout(args, withRect(args, { ...ref, style }))
		},
		run: (context, args) =>
			guarded(context, () =>
				laidOut(context, args, args.layout, () => setAnnotationStyle(context.document, args, args.style, context.now(), args.rect))
			)
	},
	"annotations.text": {
		tool: "annotate",
		target: "id",
		bytes: layoutBytes,
		parse: args => {
			const ref = target(args)

			return ref === null || !isRecord(args) || !isText(args["text"], MAX_TEXT)
				? null
				: withLayout(args, withRect(args, { ...ref, text: args["text"] }))
		},
		run: (context, args) =>
			guarded(context, () =>
				laidOut(context, args, args.layout, () => setAnnotationText(context.document, args, args.text, context.now(), args.rect))
			)
	},
	"annotations.delete": {
		tool: "annotate",
		target: "id",
		parse: target,
		run: (context, args) => guarded(context, () => deleteAnnotation(context.document, args))
	},
	"annotations.reply": {
		tool: "annotate",
		target: "id",
		parse: args => {
			const ref = target(args)

			return ref === null || !isRecord(args) || !isText(args["text"], MAX_TEXT) || !isText(args["author"], MAX_AUTHOR)
				? null
				: { ...ref, text: args["text"], author: args["author"] }
		},
		run: (context, args) =>
			guarded(context, () => made(addReply(context.document, args, { text: args.text, author: args.author, now: context.now() })))
	},
	"annotations.state": {
		tool: "annotate",
		target: "id",
		parse: args => {
			const ref = target(args)
			const state = isRecord(args) ? oneOf(args["state"], PDF_REVIEW_STATES) : null

			return ref === null || state === null || !isRecord(args) || !isText(args["author"], MAX_AUTHOR)
				? null
				: { ...ref, state, author: args["author"] }
		},
		run: (context, args) =>
			guarded(context, () => setReviewState(context.document, args, { state: args.state, author: args.author, now: context.now() }))
	},
	"annotations.callout": {
		tool: "annotate",
		bytes: layoutBytes,
		// The box is new: its arguments alone decide whether it needs a layout.
		mayLayOutText: args => needsTextLayout(args.font, args.text),
		parse: args => {
			const base = authored(args)

			if (base === null || !isRecord(args)) return null

			const style = textStyle(args)
			const anchor = point(args["anchor"])

			return withLayout(args, style === null || anchor === null ? null : { ...base, ...style, anchor })
		},
		run: (context, args) =>
			guarded(context, () =>
				laidOut(context, null, args.layout, () => made(addCallout(context.document, { ...args, now: context.now() })))
			)
	},
	"annotations.poly": {
		tool: "annotate",
		parse: args => {
			const base = authored(args)

			if (base === null || !isRecord(args)) return null

			const kind = oneOf(args["kind"], ["Polygon", "PolyLine"] as const)
			const corners = vertices(args["vertices"])
			const style = stroke(args)
			const fill = optional(args["fill"], parseRgb)
			const cloud = optional(args["cloud"], entry => (typeof entry === "boolean" ? entry : null))
			const start = optional(args["start"], entry => oneOf(entry, ENDINGS))
			const end = optional(args["end"], entry => oneOf(entry, ENDINGS))

			if (kind === null || corners === null || style === null || ![fill, cloud, start, end].every(entry => entry.ok)) return null
			// Fill and cloud are a polygon's; line endings a polyline's.
			if (
				kind === "Polygon"
					? start.value !== undefined || end.value !== undefined
					: fill.value !== undefined || cloud.value !== undefined
			)
				return null

			return {
				...base,
				...style,
				kind,
				vertices: corners,
				...(fill.value === undefined ? {} : { fill: fill.value }),
				...(cloud.value === undefined ? {} : { cloud: cloud.value }),
				...(start.value === undefined ? {} : { start: start.value }),
				...(end.value === undefined ? {} : { end: end.value })
			}
		},
		run: (context, args) => guarded(context, () => made(addPolyShape(context.document, { ...args, now: context.now() })))
	},
	"annotations.measure": {
		tool: "annotate",
		parse: args => {
			const base = authored(args)

			if (base === null || !isRecord(args)) return null

			const kind = oneOf(args["kind"], PDF_MEASURE_KINDS)
			const unit = oneOf(args["unit"], PDF_MEASURE_UNITS)
			const along = vertices(args["points"])
			const style = stroke(args)

			return kind === null || unit === null || along === null || style === null
				? null
				: { ...base, ...style, kind, unit, points: along }
		},
		run: (context, args) => guarded(context, () => made(addMeasure(context.document, { ...args, now: context.now() })))
	},
	"annotations.flatten": {
		// Drawn into the page content, the annotations stop being annotations.
		tool: "content",
		parse: args => (isRecord(args) && Object.keys(args).length === 0 ? {} : null),
		run: context => guarded(context, () => flattenAnnotations(context.document))
	},
	"annotations.importXfdf": {
		tool: "annotate",
		// The annotations it adds take about the room their XML does.
		bytes: args => args.xfdf.byteLength + layoutBytes(args),
		parse: args => {
			const xfdf = isRecord(args) ? args["xfdf"] : null

			return isRecord(args) && xfdf instanceof Uint8Array && xfdf.byteLength <= XFDF_MAX_BYTES ? withLayout(args, { xfdf }) : null
		},
		mayLayOutText: args => {
			const entries = xfdfEntries(args.xfdf)
			const lays = entries.some(xfdfNeedsTextLayout)

			if (lays) preparedXfdf.set(args.xfdf, entries)

			return lays
		},
		run: (context, args) => {
			const entries = preparedXfdf.get(args.xfdf) ?? xfdfEntries(args.xfdf)

			preparedXfdf.delete(args.xfdf)

			return guarded(context, () => {
				const made: PdfAnnotationRef[] = []
				const pages = importXfdf(context.document, entries, context.now(), ref => made.push(ref))

				layOutMade(
					{
						mupdf: context.mupdf,
						document: context.document,
						shareFonts: context.signatures.fields.length === 0,
						probe: context.textProbe
					},
					made,
					args.layout
				)

				return pages
			})
		}
	},
	"annotations.attach": {
		// The document's attachments are not annotations: a change signatures and the author's restrictions treat as an
		// edit of the document.
		tool: "content",
		bytes: args => args.bytes.byteLength,
		parse: attachedFile,
		run: (context, args) =>
			guarded(context, () => {
				addDocumentAttachment(context.document, args, context.now())

				return []
			})
	},
	"annotations.detach": {
		tool: "content",
		removesContent: true,
		parse: args => (isRecord(args) && isText(args["key"], MAX_KEY) ? { key: args["key"] } : null),
		run: (context, args) =>
			guarded(context, () => {
				removeDocumentAttachment(context.document, args.key)

				return []
			})
	},
	"annotations.fileAttachment": {
		tool: "annotate",
		bytes: args => args.bytes.byteLength,
		parse: args => {
			const base = authored(args)
			const file = attachedFile(args)
			const at = isRecord(args) ? point(args["at"]) : null

			return base === null || file === null || at === null ? null : { ...base, ...file, at }
		},
		run: (context, args) => {
			requirePage(context, args.page)

			return guarded(context, () => made(addFileAttachment(context.document, { ...args, now: context.now() })))
		}
	}
}
