import { elementEffectCounts, elementEffectSplits, type ItemRange } from "../../core/drawingml/canvasEffects"
import { paintDrawingPdf, pictureKey, pictureSource } from "../../core/drawingml/pdf"
import { insetOf, matrixOf, recolorPixels, recolors } from "../../core/drawingml/paintShared"
import {
	ITEM_FLOATS,
	ITEM_INTS,
	ItemFloat,
	ItemInt,
	ItemKind,
	multiply,
	type DrawingData,
	type DrawingImage
} from "../../core/drawingml/index"
import { DocxPagePainter, type DocxPdfRefusal, type PagePaintContext } from "../../core/docx/pdf/paint"
import type { DocxPdfDocument, DocxPdfLinkTarget, DocxPdfObject, DocxPdfRole, DocxPdfStyle } from "../../core/docx/pdf/types"
import type { DocxLinkTarget, DocxTextStyle } from "../../core/docx/layout/index"
import { NO_HINTS, SUBSTITUTIONS, fallbackFor, type BundledFamily } from "../../core/fonts/substitutes"
import { readSfnt } from "../../core/fonts/sfnt"
import type { PdfFaceSource } from "../../core/fonts/manager"
import type { PdfSecurityKey } from "../../core/pdfwrite/crypto"
import { PdfFontSet, type PdfFontAssets, type PdfFontFaceRequest } from "../../core/pdfwrite/fonts/index"
import {
	PdfWriteError,
	PdfWriter,
	type Matrix,
	type PdfAConformance,
	type PdfAbortSignal,
	type PdfDecodedImage,
	type PdfDeflate,
	type PdfDocumentProperties,
	type PdfImage,
	type PdfImageDecoder,
	type PdfImageSource,
	type PdfOutput,
	type PdfPage,
	type PlacedSize,
	type RandomBytes
} from "../../core/pdfwrite/index"
import type { Action, SlideRef } from "../../core/presentation/model"
import { clickLayers, type SlideLayer, type TextPage } from "../../core/presentation/output"
import {
	fitBox,
	type Box,
	type ExportLayerKind,
	type HandoutPage,
	type HandoutMasterExport,
	type NotesPageExport,
	type SlideExport
} from "../../core/presentation/pages"
import { MATH_OBJECT, PICTURE_BULLET_OBJECT, bulletImage, toDocxPdfPage } from "../../core/presentation/text/page"
import type { Slicing } from "../../core/slicing"
import { FRAGMENT_INTS, FRAGMENT_KIND_MASK, FragmentInt, FragmentKind } from "../../core/text/index"
import type { DocxFontFace } from "../docx/protocol"
import { MAX_SVG_SIDE } from "./svgPort"
import { EFFECTS_PIXELS_PER_PX, finishDigest, layerEffectCounts, outerEffectsBox, visibleDigest } from "./thumbs"

// A deck as a tagged PDF (PDF 1.7, ISO 14289-1 PDF/UA-1): slides one per page, notes pages, or handouts, each page
// written as it is painted. A slide is its background, then each layer: its drawing by paintDrawingPdf under the
// layer's matrix, its text by the docx engine's DocxPagePainter wrapped in q … cm … Q under the text matrix (the
// painter draws in the text page's own px), its picture bullets over their places. The fonts are the faces the
// session's text was laid out in (bundled families embedded subset; installed fonts drawn by their bundled substitute).
//
// Structure: a Sect per slide; its title H1, its text P (L/LI/LBody for paragraphs the layout gave a marker), tables
// as Table/TR/TH/TD, pictures (and other drawings with alt text) Figure with that text; layout and master art,
// backgrounds, the drawings of text shapes and the slide number, date, footer and header placeholders are artifacts.
// Links: http, https and mailto URLs, and jumps to slides of the export (a slide, first, last, next, previous); any
// other action is written as nothing (the shared link policy).

export interface PresentationPdfOptions {
	readonly assets: PdfFontAssets
	readonly title: string
	// The deck's core properties' author, subject and keywords.
	readonly properties?: PdfDocumentProperties
	// BCP 47 (a tagged PDF must give one).
	readonly lang: string
	// AES-256 under the source's password, made where the password is (the presentation worker).
	readonly securityKey?: PdfSecurityKey
	// An archival PDF/A file (not with `securityKey`: a PDF/A file cannot be encrypted).
	readonly pdfa?: PdfAConformance
	readonly deterministic?: boolean
	readonly signal?: PdfAbortSignal
	readonly slicing?: Slicing
	readonly deflate?: PdfDeflate | null
	readonly decoder?: PdfImageDecoder
	readonly random?: RandomBytes
}

export interface PresentationPdfSources {
	// The faces the session's text was laid out in ("fonts" events' faces).
	readonly faces: readonly DocxFontFace[]
	// A picture part's bytes; null when the package has none.
	image(part: string): Promise<{ readonly bytes: Uint8Array; readonly type: string } | null>
	// An SVG picture's part drawn as straight RGBA, at most `maxSide` px on its longer side (the PDF has no SVG of its
	// own); undefined where it cannot be drawn. Without it, an SVG without a raster fallback is left out.
	svg?(part: string, maxSide: number): Promise<PdfDecodedImage | undefined>
	// A layer's outer effects (shadow, glow, reflection) drawn alone as straight RGBA, at most `pixelsPerPx` pixels per
	// slide px, over `box` (slide px, within the slide of `size`): the PDF has no blur of its own. Asked only where
	// some of them reach the slide (outerEffectsBox); undefined where they cannot be drawn. Without it, they are left
	// out (and counted). With `items`, only the nested elements' whose effects open there, the layer's own with the
	// first item (rasterizeLayerEffects).
	effects?(
		layer: SlideLayer,
		size: { readonly width: number; readonly height: number },
		pixelsPerPx: number,
		items?: ItemRange
	): Promise<PresentationPdfEffects | undefined>
}

export interface PresentationPdfEffects {
	readonly box: Box
	readonly image: PdfDecodedImage
}

// Drawn approximately or left out, by kind: the docx painter's, and pictures the PDF cannot carry (SVG without a
// raster fallback, metafiles not converted). Text effects, and shape effects the PDF does not draw (inner shadows,
// soft edges, blur; outer ones without a raster of them), count as untranslated (content the pages lack).
export type PresentationPdfRefusal = DocxPdfRefusal | "picture"

export interface PresentationPdfReport {
	// Characters drawn as .notdef because no face has them, by ISO 15924 script.
	readonly missing: ReadonlyMap<string, number>
	readonly refused: ReadonlyMap<PresentationPdfRefusal, number>
}

export interface PresentationPdfResult extends PdfOutput {
	readonly report: PresentationPdfReport
}

// Requests for the text's faces name them by index under this prefix (no document family starts with it).
const FACE_PREFIX = "\u0001face:"
// OS/2 fsType's restricted-license bit: what an unreadable face is taken to have.
const RESTRICTED_LICENSE = 0x0002
const DRAWING_FAMILY = "Calibri"
const BLACK = 0x000000ff
const FRAME = 0x808080ff
const HEX = /^[0-9A-Fa-f]{6}$/u
// cssFont (core/fonts/manager.ts): [italic ]weight sizepx ["alias", ]generic.
const CSS_FONT = /^(italic )?(\d+) ([\d.]+)px (?:"([^"]*)", )?([a-z-]+)$/u
const BUNDLED: readonly BundledFamily[] = ["carlito", "caladea", "arimo", "tinos", "cousine", "gelasio", "selawik"]
const ALLOWED_SCHEMES = /^(?:https?:|mailto:)/iu
// An SVG picture is drawn at 2 pixels per px of the page it lands on (192 dpi at 100 %, as the image export's
// pictures), its side rounded up to a step so near sizes share one raster, and at most the page rasteriser's side.
const SVG_PIXELS_PER_PX = 2
const SVG_SIDE_STEP = 128

const PARAGRAPH: DocxPdfRole = { kind: "paragraph", level: 0, list: -1, cells: [] }
const HEADING: DocxPdfRole = { kind: "heading", level: 1, list: -1, cells: [] }
const FOOTER: DocxPdfRole = { kind: "artifact", level: 0, list: -1, cells: [], artifact: "Footer" }
const HEADER: DocxPdfRole = { kind: "artifact", level: 0, list: -1, cells: [], artifact: "Header" }
const ART: DocxPdfRole = { kind: "artifact", level: 0, list: -1, cells: [] }

// How much `matrix` enlarges a length (its larger axis scale).
function scaleOf(matrix: Matrix): number {
	return Math.max(Math.hypot(matrix[0], matrix[1]), Math.hypot(matrix[2], matrix[3]))
}

// The page box (px) of `box` under `matrix`.
function mapBox(matrix: readonly number[], x: number, y: number, width: number, height: number): [number, number, number, number] {
	const [a = 1, b = 0, c = 0, d = 1, e = 0, f = 0] = matrix
	const xs = [x, x + width, x, x + width]
	const ys = [y, y, y + height, y + height]
	let minX = Number.POSITIVE_INFINITY
	let minY = Number.POSITIVE_INFINITY
	let maxX = Number.NEGATIVE_INFINITY
	let maxY = Number.NEGATIVE_INFINITY

	for (let k = 0; k < 4; k++) {
		const px = a * (xs[k] ?? 0) + c * (ys[k] ?? 0) + e
		const py = b * (xs[k] ?? 0) + d * (ys[k] ?? 0) + f

		minX = Math.min(minX, px)
		minY = Math.min(minY, py)
		maxX = Math.max(maxX, px)
		maxY = Math.max(maxY, py)
	}

	return [minX, minY, Math.max(0, maxX - minX), Math.max(0, maxY - minY)]
}

function bundledFamily(alias: string): BundledFamily | undefined {
	return BUNDLED.find(family => alias === family || alias.endsWith(`-${family}`))
}

function genericFamily(generic: string): BundledFamily {
	return generic === "monospace" ? "cousine" : generic === "serif" ? "tinos" : "arimo"
}

function substituteOf(name: string, generic: string): BundledFamily {
	return SUBSTITUTIONS.get(name.toLowerCase())?.family ?? fallbackFor(name, NO_HINTS, true).family ?? genericFamily(generic)
}

// Families without a face of the session's own (a chart's or WordArt's text): the bundled substitute.
function drawingSource(request: PdfFontFaceRequest): PdfFaceSource {
	const substitution = SUBSTITUTIONS.get(request.family.toLowerCase())
	const family = substitution?.family ?? fallbackFor(request.family, NO_HINTS, true).family ?? "arimo"

	return { kind: "bundled", family, weight: request.bold ? 700 : (substitution?.weight ?? 400), italic: request.italic }
}

interface FaceChoice {
	readonly source: PdfFaceSource
	// Drawn by a substitute fitted to what the layout measured with another face (an installed font).
	readonly fitted: boolean
}

// What one TextPage needs painted: its page, styles and font requests as the docx painter reads them.
interface PreparedText {
	readonly doc: DocxPdfDocument
	readonly requests: readonly PdfFontFaceRequest[]
}

function abortError(signal: PdfAbortSignal): unknown {
	return signal.reason ?? Object.assign(new Error("The PDF export was aborted"), { name: "AbortError" })
}

// Where links lead: the slides of the export (by ref, in order).
interface SlideTargets {
	readonly order: readonly SlideRef[]
	readonly index: ReadonlyMap<SlideRef, number>
	// Every slide of the deck: a jump to another is one to a deleted slide.
	readonly deck?: ReadonlySet<SlideRef>
}

export class PresentationPdf {
	private readonly writer: PdfWriter
	private readonly fonts: PdfFontSet
	private readonly sources: PresentationPdfSources
	private readonly options: PresentationPdfOptions
	private readonly faceSources: PdfFaceSource[] = []
	private readonly faceKeys = new Map<string, number>()
	private readonly choices = new Map<string, FaceChoice>()
	// Picture parts' bytes being read (null: the package has none), held only until the writer has them: it embeds each
	// picture once by its key, and they are read again only where a later slide draws it larger than its pixels were
	// reduced for.
	private readonly reading = new Map<string, Promise<Uint8Array | null>>()
	// Picture parts the package lacks, counted once.
	private readonly absent = new Set<string>()
	// Picture keys the writer refused, counted once.
	private readonly unwritten = new Set<string>()
	// A layer's outer effects as drawn for this export, by what they are drawn from (effectsKey).
	private readonly effectRasters = new Map<string, EffectsRaster>()
	// The last layer's effectsKey, for the item ranges its splits ask about: its drawing is hashed once.
	private lastEffectsKey:
		| {
				readonly layer: SlideLayer
				readonly width: number
				readonly height: number
				readonly pixelsPerPx: number
				readonly key: string
		  }
		| undefined
	// SVG pictures by pictureKey: the largest raster made so far (its side in pixels) and its image.
	private readonly svgs = new Map<string, { readonly side: number; readonly image: Promise<PdfImage | undefined> }>()
	// The page px the drawing being painted puts each SVG part at, on its longer side.
	private readonly svgNeeds = new Map<string, number>()
	private readonly refused = new Map<PresentationPdfRefusal, number>()
	private readonly seen = new Set<string>()
	private targets: SlideTargets = { order: [], index: new Map() }
	private texts = 0
	private closed = false

	private constructor(writer: PdfWriter, fonts: PdfFontSet, sources: PresentationPdfSources, options: PresentationPdfOptions) {
		this.writer = writer
		this.fonts = fonts
		this.sources = sources
		this.options = options
	}

	static async create(options: PresentationPdfOptions, sources: PresentationPdfSources): Promise<PresentationPdf> {
		const holder: { pdf?: PresentationPdf } = {}
		const fonts = new PdfFontSet({
			assets: options.assets,
			resolve: request => {
				if (request.family.startsWith(FACE_PREFIX)) {
					const source = holder.pdf?.faceSources[Number(request.family.slice(FACE_PREFIX.length))]

					if (source !== undefined) return source
				}

				return drawingSource(request)
			},
			...(options.signal === undefined ? {} : { signal: options.signal })
		})

		try {
			const writer = await PdfWriter.create({
				tagged: true,
				deterministic: options.deterministic === true,
				title: options.title,
				...(options.properties === undefined ? {} : { properties: options.properties }),
				lang: options.lang,
				...(options.securityKey === undefined ? {} : { securityKey: options.securityKey }),
				...(options.pdfa === undefined ? {} : { pdfa: options.pdfa }),
				...(options.signal === undefined ? {} : { signal: options.signal }),
				...(options.slicing === undefined ? {} : { slicing: options.slicing }),
				...(options.deflate === undefined ? {} : { deflate: options.deflate }),
				...(options.decoder === undefined ? {} : { decoder: options.decoder }),
				...(options.random === undefined ? {} : { random: options.random })
			})

			holder.pdf = new PresentationPdf(writer, fonts, sources, options)

			return holder.pdf
		} catch (error) {
			fonts.close()

			throw error
		}
	}

	// The slides of the export in order, and where each is (its page, its top in px there): link targets. `deck`: all the
	// deck has.
	declareSlides(
		order: readonly SlideRef[],
		place: (index: number) => { readonly page: number; readonly y: number },
		deck?: readonly SlideRef[]
	): void {
		this.targets = {
			order,
			index: new Map(order.map((ref, index) => [ref, index])),
			...(deck === undefined ? {} : { deck: new Set(deck) })
		}

		order.forEach((ref, index) => {
			const at = place(index)

			this.writer.destination(`slide:${String(ref)}`, { page: at.page, y: at.y })
		})
	}

	// One slide on a page of its own size.
	async slidePage(slide: SlideExport): Promise<void> {
		const { width, height } = slide.render.background
		const page = this.writer.beginPage(Math.max(1, width), Math.max(1, height))

		await this.paintSlide(page, slide, [1, 0, 0, 1, 0, 0], undefined)
		await this.endPage(page)
	}

	// A notes page: the notes slide (or its master's art), the slide in its box.
	async notesPage(notes: NotesPageExport, slide: SlideExport): Promise<void> {
		const page = this.writer.beginPage(Math.max(1, notes.width), Math.max(1, notes.height))
		const render = notes.page.render
		const background = render.background

		page.beginArtifact({ type: "Background" })
		await this.drawing(page, background, [
			background.width > 0 ? notes.width / background.width : 1,
			0,
			0,
			background.height > 0 ? notes.height / background.height : 1,
			0,
			0
		])
		page.endArtifact()

		const section = this.writer.open("Sect")
		const box = notes.slideBox
		const paintSlide = async (): Promise<void> => {
			if (box === undefined) return

			const fitted = fitBox(slide.render.background.width, slide.render.background.height, box)
			const scale = slide.render.background.width > 0 ? fitted.width / slide.render.background.width : 1

			await this.paintSlide(page, slide, [scale, 0, 0, scale, fitted.x, fitted.y], fitted)
		}
		let painted = false

		for (let k = 0; k < render.layers.length; k++) {
			if (k === notes.slideAfter) {
				await paintSlide()
				painted = true
			}

			const layer = render.layers[k]

			if (layer !== undefined) await this.layer(page, layer, notes.page.kinds[k] ?? "art", [1, 0, 0, 1, 0, 0], notes.page)
		}

		if (!painted) await paintSlide()

		this.writer.close(section)
		await this.endPage(page)
	}

	// A handout page: its handout master (absent: none) under its slides in their boxes, framed, and the ruled lines
	// of the 3-per-page layout.
	async handoutPage(geometry: HandoutPage, slides: readonly SlideExport[], master?: HandoutMasterExport): Promise<void> {
		const page = this.writer.beginPage(geometry.width, geometry.height)

		if (master !== undefined) {
			const render = master.page.render
			const background = render.background

			page.beginArtifact({ type: "Background" })
			await this.drawing(page, background, [
				background.width > 0 ? geometry.width / background.width : 1,
				0,
				0,
				background.height > 0 ? geometry.height / background.height : 1,
				0,
				0
			])
			page.endArtifact()

			for (let k = 0; k < render.layers.length; k++) {
				const layer = render.layers[k]

				if (layer !== undefined) await this.layer(page, layer, master.page.kinds[k] ?? "art", [1, 0, 0, 1, 0, 0], master.page)
			}
		}

		for (let k = 0; k < slides.length; k++) {
			const slide = slides[k]
			const box = geometry.slides[k]

			if (slide === undefined || box === undefined) continue

			const scale = slide.render.background.width > 0 ? box.width / slide.render.background.width : 1

			await this.paintSlide(page, slide, [scale, 0, 0, scale, box.x, box.y], box)
			page.beginArtifact({ type: "Layout" })
			page.saveState()
			page.strokeColor(FRAME).lineWidth(1).rect(box.x, box.y, box.width, box.height).stroke()

			const rules = geometry.rules[k]

			if (rules !== undefined) {
				for (const y of rules.ys)
					page.moveTo(rules.x, y)
						.lineTo(rules.x + rules.width, y)
						.stroke()
			}

			page.restoreState()
			page.endArtifact()
		}

		await this.endPage(page)
	}

	async finish(): Promise<PresentationPdfResult> {
		const output = await this.writer.finish()
		const unshaped = this.fonts.unshaped()

		if (unshaped > 0) this.refuse("shaping", unshaped)

		return { ...output, report: { missing: new Map(this.fonts.missing()), refused: new Map(this.refused) } }
	}

	close(): void {
		if (this.closed) return

		this.closed = true
		this.fonts.close()
		this.reading.clear()
		this.absent.clear()
		this.unwritten.clear()
		this.svgs.clear()
		this.effectRasters.clear()
	}

	private refuse(kind: PresentationPdfRefusal, count = 1): void {
		this.refused.set(kind, (this.refused.get(kind) ?? 0) + count)
	}

	private checkAbort(): void {
		const signal = this.options.signal

		if (signal?.aborted === true) throw abortError(signal)
	}

	private async endPage(page: PdfPage): Promise<void> {
		await this.writer.endPage(page)
		this.checkAbort()
	}

	// A slide under `placement` (slide px → page px), clipped to `clip` (page px) when given.
	private async paintSlide(page: PdfPage, slide: SlideExport, placement: Matrix, clip: Box | undefined): Promise<void> {
		const render = slide.render
		const section = this.writer.open("Sect")

		if (clip !== undefined) {
			page.saveState()
			page.rect(clip.x, clip.y, clip.width, clip.height).clip().endPath()
		}

		page.beginArtifact({ type: "Background" })
		await this.drawing(page, render.background, placement)
		page.endArtifact()

		const tables = new Map<string, SlideLayer[]>()

		for (const layer of render.layers) {
			if (layer.cell === undefined) continue

			const key = `${String(layer.shape.slide)}:${String(layer.shape.id)}`
			const list = tables.get(key)

			if (list === undefined) tables.set(key, [layer])
			else list.push(layer)
		}

		for (let k = 0; k < render.layers.length; k++) {
			const layer = render.layers[k]

			if (layer === undefined || layer.cell !== undefined) continue

			if (layer.table !== undefined) {
				await this.effects(page, layer, placement, render.background)
				this.action(page, layer, placement, render.ref)
				await this.table(
					page,
					layer,
					tables.get(`${String(layer.shape.slide)}:${String(layer.shape.id)}`) ?? [],
					placement,
					render.ref
				)
				continue
			}

			await this.layer(page, layer, slide.kinds[k] ?? "content", placement, slide)
			await this.writer.yieldIfDue()
		}

		if (clip !== undefined) page.restoreState()

		this.writer.close(section)
	}

	private async layer(page: PdfPage, layer: SlideLayer, kind: ExportLayerKind, placement: Matrix, slide: SlideExport): Promise<void> {
		// Its items are drawn by the layers after it.
		if (layer.effectsOnly === true) {
			await this.effects(page, layer, placement, slide.render.background)

			return
		}

		const matrix = multiply(placement, layer.matrix)
		const text = layer.text
		const alt = layer.alt?.trim() ?? ""
		const figure = kind !== "art" && (kind === "picture" || text === undefined) && alt.length > 0
		const size = slide.render.background
		// Where a nested element's effects open past the first item: each split's raster goes between the vectors
		// before and after it, as the canvas draws them over what precedes them.
		const splits = elementEffectSplits(layer.drawing)

		await this.effects(page, layer, placement, size, splits[0])

		if (figure) {
			const node = this.writer.open("Figure", { alt, bbox: mapBox(matrix, 0, 0, layer.drawing.width, layer.drawing.height) })

			page.beginContent(node)
			await this.splitDrawing(page, layer, matrix, placement, size, splits)
			page.endContent()
			this.writer.close(node)
		} else {
			page.beginArtifact({ type: kind === "art" ? "Background" : "Layout" })
			await this.splitDrawing(page, layer, matrix, placement, size, splits)
			page.endArtifact()
		}

		// The last annotation is the topmost: the links of its text lie over the shape's own.
		this.action(page, layer, placement, slide.render.ref)

		if (text !== undefined && text.page.lineCount > 0)
			await this.text(
				page,
				text,
				multiply(placement, layer.textMatrix ?? layer.matrix),
				this.rolesOf(text, kind),
				slide.render.ref,
				layer.textClip
			)
	}

	// A layer's shape effects under it: the outer ones (its drawing's shadow, glow, reflection, further shadows, and its
	// nested elements' that open before item `split`) as the source's raster of them, an artifact; what is not drawn is
	// counted.
	private async effects(
		page: PdfPage,
		layer: SlideLayer,
		placement: Matrix,
		size: { readonly width: number; readonly height: number },
		split?: number
	): Promise<void> {
		// The first outer shadow is the drawing's own (paintDrawingPdf draws no shadow); nested elements' effects opening
		// at a split are drawn with it (splitDrawing).
		const { outer, other } = layerEffectCounts(layer, split)
		let left = other

		if (outer === 0 && other === 0) return

		const items = split === undefined ? undefined : { start: 0, end: split }

		if (outer > 0 && !(await this.outerEffects(page, layer, placement, size, items, true))) left += outer
		if (left > 0) this.refuse("untranslated", left)
	}

	// A layer's drawing as vectors, split at `splits` (elementEffectSplits): the raster of the nested elements' effects
	// that open at a split goes between the items before and after it, in the marked content open around the drawing.
	private async splitDrawing(
		page: PdfPage,
		layer: SlideLayer,
		matrix: Matrix,
		placement: Matrix,
		size: { readonly width: number; readonly height: number },
		splits: readonly number[]
	): Promise<void> {
		const drawing = layer.drawing

		if (splits.length === 0) {
			await this.drawing(page, drawing, matrix)

			return
		}

		// Measured once for every range.
		this.measureSvgs(drawing, matrix)

		let start = 0

		for (let k = 0; k < splits.length; k++) {
			const split = splits[k] ?? drawing.itemCount
			const items = { start: split, end: splits[k + 1] ?? drawing.itemCount }

			await this.drawing(page, drawing, matrix, { start, end: split }, true)

			const outer = elementEffectCounts(drawing, items).outer

			if (outer > 0 && !(await this.outerEffects(page, layer, placement, size, items, false))) this.refuse("untranslated", outer)

			start = split
		}

		await this.drawing(page, drawing, matrix, { start, end: drawing.itemCount }, true)
	}

	// Whether the layer's outer effects are drawn (placed when anything of them shows; an artifact of its own when
	// `artifact`): nothing to draw where none of them reaches the slide; else the source's raster of them, made once
	// per export for the same art (a master's shadowed logo on every slide). With `items`, rasterizeLayerEffects's.
	private async outerEffects(
		page: PdfPage,
		layer: SlideLayer,
		placement: Matrix,
		size: { readonly width: number; readonly height: number },
		items: ItemRange | undefined,
		artifact: boolean
	): Promise<boolean> {
		if (outerEffectsBox(layer, size, items) === undefined) return true
		// No source draws them (a realm without a canvas): nothing to key, the layer's drawing is never hashed.
		if (this.sources.effects === undefined) return false

		const pixelsPerPx = EFFECTS_PIXELS_PER_PX * scaleOf(placement)
		const key = `${this.effectsKeyOf(layer, size, pixelsPerPx)}:${items === undefined ? "" : `${String(items.start)}-${String(items.end)}`}`
		let made = this.effectRasters.get(key)

		if (made === undefined) {
			made = await this.effectsRaster(layer, size, pixelsPerPx, items)
			this.effectRasters.set(key, made)
		}

		if (made === "undrawn") return false
		if (made === "none") return true

		if (made === "unwritten") {
			this.refuse("image")

			return true
		}

		if (artifact) page.beginArtifact({ type: "Layout" })

		page.saveState()
		page.concat(placement)
		page.fillAlpha(1)
		page.drawImage(made.image, made.box.x, made.box.y, made.box.width, made.box.height)
		page.restoreState()

		if (artifact) page.endArtifact()

		return true
	}

	private effectsKeyOf(layer: SlideLayer, size: { readonly width: number; readonly height: number }, pixelsPerPx: number): string {
		const last = this.lastEffectsKey

		if (last?.layer === layer && last.width === size.width && last.height === size.height && last.pixelsPerPx === pixelsPerPx)
			return last.key

		const key = effectsKey(layer, size, pixelsPerPx)

		this.lastEffectsKey = { layer, width: size.width, height: size.height, pixelsPerPx, key }

		return key
	}

	// The source's raster of a layer's outer effects, written to the PDF.
	private async effectsRaster(
		layer: SlideLayer,
		size: { readonly width: number; readonly height: number },
		pixelsPerPx: number,
		items: ItemRange | undefined
	): Promise<EffectsRaster> {
		const made = await this.sources.effects?.(layer, size, pixelsPerPx, items)

		if (made === undefined) return "undrawn"

		const { box, image } = made
		const digest = visibleDigest(image.rgba)

		// Nothing of them shows (a reflection at no opacity, a shadow wholly transparent).
		if (digest === undefined) return "none"

		try {
			// The same pixels from other art are written once.
			const written = await this.writer.pixels({
				...image,
				key: `effects:${String(image.width)}x${String(image.height)}:${digest}`,
				interpolate: true
			})

			return { box, image: written }
		} catch (error) {
			if (!(error instanceof PdfWriteError)) throw error

			return "unwritten"
		}
	}

	// The structure role of each paragraph of a text page.
	private rolesOf(text: TextPage, kind: ExportLayerKind): DocxPdfRole[] {
		const roles: DocxPdfRole[] = []
		const markers = (text as TextPage & { readonly markers?: Int32Array }).markers
		const list = this.texts

		for (let source = 0; source < text.page.sourceCount; source++) {
			switch (kind) {
				case "title":
					roles.push(HEADING)
					break
				case "number":
				case "date":
				case "footer":
					roles.push(FOOTER)
					break
				case "header":
					roles.push(HEADER)
					break
				case "art":
					roles.push(ART)
					break
				default:
					roles.push((markers?.[source] ?? 0) > 0 ? { kind: "listItem", level: 0, list, cells: [] } : PARAGRAPH)
			}
		}

		return roles
	}

	// A table frame: its fills and borders (the base layer's drawing) as artifacts, then a Table element, a row per
	// row and a cell per merged area (TH in a header row), each cell's text inside.
	private async table(page: PdfPage, base: SlideLayer, cells: readonly SlideLayer[], placement: Matrix, from: SlideRef): Promise<void> {
		const matrix = multiply(placement, base.matrix)
		const structure = base.table

		page.beginArtifact({ type: "Layout" })
		await this.drawing(page, base.drawing, matrix)
		page.endArtifact()

		if (structure === undefined) return

		const byCell = new Map<string, SlideLayer>()

		for (const cell of cells) if (cell.cell !== undefined) byCell.set(`${String(cell.cell[0])}:${String(cell.cell[1])}`, cell)

		const tableNode = this.writer.open("Table", { bbox: mapBox(matrix, 0, 0, base.drawing.width, base.drawing.height) })
		let rowNode: number | undefined
		let row = -1
		const header = structure.flags.firstRow === true

		for (let k = 0; k + 3 < structure.areas.length; k += 4) {
			const r = structure.areas[k] ?? 0
			const c = structure.areas[k + 1] ?? 0
			const rows = structure.areas[k + 2] ?? 1
			const cols = structure.areas[k + 3] ?? 1

			if (r !== row) {
				if (rowNode !== undefined) this.writer.close(rowNode)

				rowNode = this.writer.open("TR")
				row = r
			}

			const isHeader = header && r === 0
			const cellNode = this.writer.open(isHeader ? "TH" : "TD", {
				...(isHeader ? { scope: "Column" as const } : {}),
				...(rows > 1 ? { rowSpan: rows } : {}),
				...(cols > 1 ? { colSpan: cols } : {})
			})
			const layer = byCell.get(`${String(r)}:${String(c)}`)

			if (layer !== undefined) {
				const cellMatrix = multiply(placement, layer.matrix)

				page.beginArtifact({ type: "Layout" })
				await this.drawing(page, layer.drawing, cellMatrix)
				page.endArtifact()

				if (layer.text !== undefined && layer.text.page.lineCount > 0)
					await this.text(
						page,
						layer.text,
						multiply(placement, layer.textMatrix ?? layer.matrix),
						this.rolesOf(layer.text, "body"),
						from,
						layer.textClip
					)
			}

			this.writer.close(cellNode)
		}

		if (rowNode !== undefined) this.writer.close(rowNode)

		this.writer.close(tableNode)
	}

	// A shape's click action as a link over its box: a URL of an allowed scheme, or a jump to a slide of the export.
	// Its description: the shape's alt text, else its text, else the URL or the slide's number.
	private action(page: PdfPage, layer: SlideLayer, placement: Matrix, from: SlideRef): void {
		if (layer.cell !== undefined) return

		for (const { shape, alt, actions, drawing, matrix } of clickLayers(layer)) {
			const target = actions?.click === undefined ? undefined : this.actionTarget(actions.click, from)

			if (target === undefined) continue

			const box = mapBox(multiply(placement, matrix), 0, 0, drawing.width, drawing.height)

			if (!(box[2] > 0 && box[3] > 0)) continue

			const text = shape.id === layer.shape.id ? layer.text?.page.sourceTexts.join(" ") : undefined
			const own = (alt ?? text ?? "").trim()
			const contents =
				own.length > 0
					? own
					: target.kind === "external"
						? target.href
						: String((this.targets.index.get(Number(target.anchor.slice(6)) as SlideRef) ?? 0) + 1)

			page.link(box, target.kind === "external" ? { uri: target.href } : { dest: target.anchor }, { contents })
		}
	}

	private actionTarget(action: Action, from: SlideRef): DocxPdfLinkTarget | undefined {
		switch (action.kind) {
			case "url":
				return ALLOWED_SCHEMES.test(action.href) ? { kind: "external", href: action.href } : undefined
			case "slide": {
				const ref = this.slideTarget(action.slide, from)

				return ref === undefined ? undefined : { kind: "internal", anchor: `slide:${String(ref)}` }
			}
			case "internal": {
				const ref = this.jump(action.jump, from)

				return ref === undefined ? undefined : { kind: "internal", anchor: `slide:${String(ref)}` }
			}
			default:
				return undefined
		}
	}

	// The slide of the export a jump to `slide` leads to: the next one for a slide the deck has no more, as a save writes
	// it (JUMP_REPLACEMENT).
	private slideTarget(slide: SlideRef, from: SlideRef): SlideRef | undefined {
		const { index, deck } = this.targets

		if (index.has(slide)) return slide

		return deck === undefined || deck.has(slide) ? undefined : this.jump("next", from)
	}

	private jump(jump: Extract<Action, { kind: "internal" }>["jump"], from: SlideRef): SlideRef | undefined {
		const order = this.targets.order
		const at = this.targets.index.get(from)

		switch (jump) {
			case "first":
				return order[0]
			case "last":
				return order[order.length - 1]
			case "next":
				return at === undefined ? undefined : order[at + 1]
			case "previous":
				return at === undefined ? undefined : order[at - 1]
			default:
				return undefined
		}
	}

	// A text page's link table as the painter writes it: allowed URLs, jumps to slides of the export; any other link
	// an empty anchor (the painter writes none).
	private links(links: readonly DocxLinkTarget[], from: SlideRef): DocxPdfLinkTarget[] {
		return links.map((link): DocxPdfLinkTarget => {
			if (link.kind === "external")
				return ALLOWED_SCHEMES.test(link.href) ? { kind: "external", href: link.href } : { kind: "internal", anchor: "" }

			const anchor = link.anchor

			if (anchor.startsWith("slide:")) {
				const ref = this.slideTarget(Number(anchor.slice(6)) as SlideRef, from)

				return { kind: "internal", anchor: ref === undefined ? "" : `slide:${String(ref)}` }
			}

			if (anchor.startsWith("jump:")) {
				const ref = this.jump(anchor.slice(5) as Extract<Action, { kind: "internal" }>["jump"], from)

				return { kind: "internal", anchor: ref === undefined ? "" : `slide:${String(ref)}` }
			}

			return { kind: "internal", anchor: "" }
		})
	}

	// `measured`: measureSvgs already ran for this drawing and matrix (a split drawing's ranges).
	private async drawing(page: PdfPage, drawing: DrawingData, matrix: Matrix, items?: ItemRange, measured = false): Promise<void> {
		if (drawing.itemCount <= 0 || (items !== undefined && items.end <= items.start)) return

		if (!measured) this.measureSvgs(drawing, matrix)
		await paintDrawingPdf(
			{ page, fonts: this.fonts, image: (image, size) => this.image(image, size), defaultFamily: DRAWING_FAMILY },
			drawing,
			matrix,
			items
		)
	}

	// Where `drawing` under `matrix` draws its SVG pictures (page px on the longer side), so each is rasterised at the
	// size it lands at, the part a crop hides included: pictures, and picture fills where they are stretched or tiled to.
	private measureSvgs(drawing: DrawingData, matrix: Matrix): void {
		this.svgNeeds.clear()

		if (this.sources.svg === undefined || !drawing.images.some(image => image.format === "svg")) return

		const ints = drawing.itemInts
		const floats = drawing.itemFloats

		for (let item = 0; item < drawing.itemCount; item++) {
			const i = item * ITEM_INTS
			const f = item * ITEM_FLOATS
			const kind = ints[i + ItemInt.KIND]
			let ref = -1
			let width = Math.abs(floats[f + ItemFloat.WIDTH] ?? 0)
			let height = Math.abs(floats[f + ItemFloat.HEIGHT] ?? 0)
			let plane: Matrix | undefined

			if (kind === ItemKind.IMAGE) {
				ref = ints[i + ItemInt.REF] ?? -1
			} else if (kind === ItemKind.PATH) {
				const paint = drawing.paints[ints[i + ItemInt.FILL] ?? -1]

				if (paint?.kind === "image") {
					const tile = paint.tile

					ref = paint.image

					if (Array.isArray(tile?.matrix)) plane = matrixOf(tile.matrix)

					if (tile?.width !== undefined) {
						// An explicit tile's own size, whatever the box.
						width = tile.width
						height = tile.height ?? 0
					} else {
						const [left, top, right, bottom] = insetOf(paint.stretch, -10, 10)

						width *= 1 - left - right
						height *= 1 - top - bottom
					}
				}
			}

			const image = drawing.images[ref]

			if (image?.format !== "svg" || image.partName === undefined) continue

			const [left, top, right, bottom] = insetOf(image.crop, -10, 1)
			const cropWidth = 1 - left - right
			const cropHeight = 1 - top - bottom

			if (!(width > 0 && height > 0 && cropWidth > 0.0001 && cropHeight > 0.0001)) continue

			const own: Matrix = [
				floats[f + ItemFloat.A] ?? 1,
				floats[f + ItemFloat.B] ?? 0,
				floats[f + ItemFloat.C] ?? 0,
				floats[f + ItemFloat.D] ?? 1,
				0,
				0
			]
			const m = multiply(matrix, plane === undefined ? own : multiply(own, plane))
			const side = Math.max((width * Math.hypot(m[0], m[1])) / cropWidth, (height * Math.hypot(m[2], m[3])) / cropHeight)

			if (Number.isFinite(side)) this.svgNeeds.set(image.partName, Math.max(this.svgNeeds.get(image.partName) ?? 0, side))
		}
	}

	// A picture drawn at `size` (PdfImageSource.size), written once per export at the pixels its largest drawn size
	// needs; one the PDF cannot carry is counted, not drawn. `side`: the page px an SVG lands at on its longer side,
	// when the drawing did not say.
	private async image(image: DrawingImage, size: PlacedSize | undefined, side?: number): Promise<PdfImage | undefined> {
		if (image.format === "svg" && image.partName !== undefined && this.sources.svg !== undefined)
			return await this.svgImage(image, image.partName, side ?? this.svgNeeds.get(image.partName) ?? 0)

		if (image.handling === "placeholder" || image.handling === "metafile" || image.format === "svg") {
			if (image.partName !== undefined || image.bytes !== undefined) this.refuse("picture")

			return undefined
		}

		const inline = image.bytes

		if (image.partName === undefined) {
			if (inline === undefined) return undefined

			return await this.write(pictureSource(image, inline, image.bytesKey, size), image.bytesKey)
		}

		const part = image.partName
		const key = pictureKey(image, part)

		if (this.absent.has(part) || this.unwritten.has(key)) return undefined

		const held = this.writer.imageFor(key, size)

		if (held !== undefined) return await this.settle(held, key)

		let bytes = this.reading.get(part)

		if (bytes === undefined) {
			bytes = this.sources.image(part).then(
				found => {
					this.reading.delete(part)

					if (found === null) {
						this.absent.add(part)
						this.refuse("picture")
					}

					return found?.bytes ?? null
				},
				(error: unknown) => {
					this.reading.delete(part)

					throw error
				}
			)
			this.reading.set(part, bytes)
		}

		const data = await bytes

		return data === null ? undefined : await this.write(pictureSource(image, data, part, size), key)
	}

	// An SVG picture rasterised for the page, recoloured as the screen draws it: once per part and recolouring, again only
	// where it lands larger than before.
	private svgImage(source: DrawingImage, part: string, landed: number): Promise<PdfImage | undefined> {
		const wanted = Math.max(1, landed) * SVG_PIXELS_PER_PX
		const side = Math.min(MAX_SVG_SIDE, Math.ceil(wanted / SVG_SIDE_STEP) * SVG_SIDE_STEP)
		const key = pictureKey(source, part)
		const held = this.svgs.get(key)

		if (held !== undefined && held.side >= side) return held.image

		const svg = this.sources.svg
		const image = (async (): Promise<PdfImage | undefined> => {
			const pixels = svg === undefined ? undefined : await svg(part, side)

			if (pixels === undefined) {
				this.refuse("picture")

				return undefined
			}

			if (recolors(source)) {
				const { rgba } = pixels

				recolorPixels(new Uint8ClampedArray(rgba.buffer, rgba.byteOffset, rgba.length), source)
			}

			try {
				return await this.writer.pixels({ ...pixels, key: `svg:${key}@${String(side)}`, interpolate: true })
			} catch (error) {
				if (!(error instanceof PdfWriteError)) throw error

				this.refuse("image")

				return undefined
			}
		})()

		this.svgs.set(key, { side, image })

		return image
	}

	// An image through the writer; one it refuses is counted once per picture (`identity`, when it has one) and not
	// drawn.
	private async write(source: PdfImageSource, identity: string | undefined): Promise<PdfImage | undefined> {
		if (identity !== undefined && this.unwritten.has(identity)) return undefined

		return await this.settle(this.writer.image(source), identity)
	}

	private async settle(made: Promise<PdfImage>, identity: string | undefined): Promise<PdfImage | undefined> {
		try {
			return await made
		} catch (error) {
			if (!(error instanceof PdfWriteError)) throw error

			if (identity !== undefined) {
				if (this.unwritten.has(identity)) return undefined

				this.unwritten.add(identity)
			}

			this.refuse("image")

			return undefined
		}
	}

	// The face a style's CSS font draws with: the session face of its alias (a bundled family, or an installed font's
	// bundled substitute), else the generic family's.
	private faceOf(font: string): { readonly index: number; readonly weight: number; readonly italic: boolean; readonly fitted: boolean } {
		const match = CSS_FONT.exec(font)
		const italic = match?.[1] !== undefined
		const weight = Number(match?.[2] ?? 400)
		const alias = match?.[4]
		const generic = match?.[5] ?? "sans-serif"
		const key = `${alias ?? ""}|${generic}|${String(weight)}|${italic ? 1 : 0}`
		let choice = this.choices.get(key)

		if (choice === undefined) {
			choice = this.choose(alias, generic, weight, italic)
			this.choices.set(key, choice)
		}

		const sourceKey =
			choice.source.kind === "bundled"
				? `b:${choice.source.family}:${String(choice.source.weight)}:${choice.source.italic ? 1 : 0}`
				: `e:${choice.source.key}`
		let index = this.faceKeys.get(sourceKey)

		if (index === undefined) {
			index = this.faceSources.push(choice.source) - 1
			this.faceKeys.set(sourceKey, index)
		}

		return { index, weight, italic, fitted: choice.fitted }
	}

	private choose(alias: string | undefined, generic: string, weight: number, italic: boolean): FaceChoice {
		const faces = alias === undefined ? [] : this.sources.faces.filter(face => face.face.family === alias)
		const face =
			faces.find(entry => entry.face.weight === weight && entry.face.italic === italic) ??
			faces.find(entry => entry.face.italic === italic) ??
			faces[0]

		if (face?.kind === "local")
			return { source: { kind: "bundled", family: substituteOf(face.name, generic), weight, italic }, fitted: true }

		const family = alias === undefined ? undefined : bundledFamily(alias)

		// A face of the deck's own (an embedded font, decoded): embedded in its own right, unless its licence forbids it
		// (then its bundled stand-in for the generic family draws).
		if (face?.kind === "bytes" && family === undefined) {
			const bytes = face.bytes
			let fsType: number

			try {
				fsType = readSfnt(bytes).fsType
			} catch {
				fsType = RESTRICTED_LICENSE
			}

			const faceWeight = typeof face.face.weight === "number" ? face.face.weight : face.face.weight[0]

			return {
				source: {
					kind: "embedded",
					key: `${alias ?? ""}:${String(faceWeight)}:${face.face.italic ? 1 : 0}`,
					read: () => Promise.resolve(bytes),
					fsType,
					weight: faceWeight,
					italic: face.face.italic,
					substitute: genericFamily(generic)
				},
				fitted: false
			}
		}

		if (family !== undefined) return { source: { kind: "bundled", family, weight, italic }, fitted: false }

		return { source: { kind: "bundled", family: genericFamily(generic), weight, italic }, fitted: false }
	}

	private prepare(text: TextPage, roles: readonly DocxPdfRole[], from: SlideRef): PreparedText {
		const styles: DocxPdfStyle[] = []
		const requests: PdfFontFaceRequest[] = []

		for (const style of text.styles) {
			const face = this.faceOf(style.font)

			styles.push(pdfStyle(style, face))
			requests.push({ family: `${FACE_PREFIX}${String(face.index)}`, bold: face.weight >= 700, italic: face.italic, slot: "ascii" })
		}

		this.refuseEffects(text)

		const layer = this.texts++
		const base = toDocxPdfPage(text)
		const equations = pdfEquations(text)
		const page = {
			...base,
			...(equations === undefined ? {} : { objectInts: equations.ints }),
			roles,
			keys: base.keys.map(key => `t${String(layer)}:${key}`)
		}
		const doc: DocxPdfDocument = {
			pages: [page],
			styles,
			faces: [],
			decorations: text.decorations,
			links: this.links(text.links, from),
			objects: equations?.objects ?? new Map(),
			media: new Map(),
			destinations: new Map(),
			outline: [],
			lang: undefined,
			title: this.options.title,
			paints: text.paints,
			strokes: text.strokes
		}

		return { doc, requests }
	}

	// Text effects (shadow, glow, reflection, soft edges) the PDF leaves out: one per text fragment drawn with them.
	private refuseEffects(text: TextPage): void {
		const styles = text.styles
		const data = text.page
		let count = 0

		if (!styles.some(style => (text.textEffects[style.effects ?? -1]?.length ?? 0) > 0)) return

		for (let k = 0; k < data.fragmentCount; k++) {
			const fi = k * FRAGMENT_INTS

			if (((data.fragmentInts[fi + FragmentInt.INFO] ?? 0) & FRAGMENT_KIND_MASK) !== FragmentKind.TEXT) continue

			const effects = styles[data.fragmentInts[fi + FragmentInt.STYLE] ?? -1]?.effects

			if ((text.textEffects[effects ?? -1]?.length ?? 0) > 0) count++
		}

		if (count > 0) this.refuse("untranslated", count)
	}

	// A text page under `matrix` (its px → page px): the painter in its own space, its links mapped onto the page,
	// then its picture bullets.
	private async text(
		page: PdfPage,
		text: TextPage,
		matrix: Matrix,
		roles: readonly DocxPdfRole[],
		from: SlideRef,
		// SlideLayer.textClip: TextPage px under `matrix`.
		clip?: SlideLayer["textClip"]
	): Promise<void> {
		const prepared = this.prepare(text, roles, from)
		const data = prepared.doc.pages[0]

		if (data === undefined) return

		const mapped = linkMapped(page, matrix, clip)
		const context: PagePaintContext = {
			writer: this.writer,
			fonts: this.fonts,
			doc: prepared.doc,
			requests: prepared.requests,
			// The text styles carry no language of their own.
			langs: [],
			media: prepared.doc.media,
			seen: this.seen,
			heading: 0,
			refused: this.refused as Map<DocxPdfRefusal, number>,
			yieldIfDue: () => this.writer.yieldIfDue()
		}

		page.saveState()
		page.concat(matrix)

		if (clip !== undefined) {
			const [x0, y0, x1, y1] = clip

			page.rect(x0, y0, x1 - x0, y1 - y0).clip()
		}

		const painter = new DocxPagePainter(context, mapped, data)

		await painter.paint()
		painter.closeAll()
		await this.bullets(page, text, matrix)
		page.restoreState()
	}

	// Picture bullets over their places (artifacts: the marker's text is the paragraph's own).
	private async bullets(page: PdfPage, text: TextPage, matrix: Matrix): Promise<void> {
		const data = text.page

		for (let k = 0; k < data.objectCount; k++) {
			if (data.objectKinds[k] !== PICTURE_BULLET_OBJECT) continue

			const part = text.images?.[data.objectInts[k * 3] ?? -1]

			if (part === undefined) continue

			const width = data.objectFloats[k * 4 + 2] ?? 0
			const height = data.objectFloats[k * 4 + 3] ?? 0
			// The page already carries `matrix` here.
			const image = await this.image(bulletImage(part), page.placedSize(width, height), Math.max(width, height) * scaleOf(matrix))

			if (image === undefined) continue

			page.beginArtifact({ type: "Layout" })
			page.fillAlpha(1)
			page.drawImage(image, data.objectFloats[k * 4] ?? 0, data.objectFloats[k * 4 + 1] ?? 0, width, height)
			page.endArtifact()
		}
	}
}

// A text page's equations as the docx painter's math objects (drawn as a Formula with its text as alternate
// description) in their text's colour (0xRRGGBB), and the page's object ints with every other object's id cleared
// (picture bullets are drawn apart); an equation without a fill is not drawn, as on the slide.
function pdfEquations(text: TextPage): { readonly ints: Int32Array; readonly objects: Map<number, DocxPdfObject> } | undefined {
	const maths = text.maths
	const data = text.page

	if (maths === undefined) return undefined

	const ints = Int32Array.from(data.objectInts)
	const objects = new Map<number, DocxPdfObject>()

	for (let k = 0; k < data.objectCount; k++) {
		const id = ints[k * 3] ?? -1
		const math = data.objectKinds[k] === MATH_OBJECT ? maths[id] : undefined
		const color = math === undefined || math.color === "" ? Number.NaN : Number.parseInt(math.color, 16)

		if (math === undefined || !Number.isFinite(color)) {
			ints[k * 3] = -1

			continue
		}

		objects.set(id, { kind: "math", id, tree: math.tree, fontSize: math.size, color })
	}

	return { ints, objects }
}

// A layer's outer effects as an export drew them: placed over `box`, nothing to show, not drawn by the source, or drawn
// and refused by the writer.
type EffectsRaster = { readonly box: Box; readonly image: PdfImage } | "none" | "undrawn" | "unwritten"

// What a layer's outer effects are drawn from (its drawing, effects, placing and, where they are cast by it, its
// text), at `pixelsPerPx` within a slide of `size`, as a digest: the same art on many slides draws the same raster.
function effectsKey(layer: SlideLayer, size: { readonly width: number; readonly height: number }, pixelsPerPx: number): string {
	const text = layer.text
	const onText = layer.effectsOnText === true
	const digest = new Digest()

	digest.value([
		layer.drawing,
		layer.effects ?? [],
		layer.matrix,
		layer.textMatrix ?? null,
		layer.textClip ?? null,
		onText,
		text === undefined ? null : onText ? text : [text.page.width, text.page.height],
		size.width,
		size.height,
		pixelsPerPx
	])

	return digest.finish()
}

// cyrb53 over a value's parts (tagged, so differently shaped values differ), 53 bits as hex: typed arrays by their
// bytes, numbers by their 64 bits.
class Digest {
	private h1 = 0xdeadbeef
	private h2 = 0x41c6ce57
	private readonly number = new Float64Array(1)
	private readonly numberWords = new Uint32Array(this.number.buffer)

	unit(word: number): void {
		this.h1 = Math.imul(this.h1 ^ word, 2654435761)
		this.h2 = Math.imul(this.h2 ^ word, 1597334677)
	}

	value(value: unknown): void {
		if (value === null || value === undefined) {
			this.unit(value === null ? 1 : 2)
		} else if (typeof value === "number") {
			this.number[0] = value
			this.unit(3)
			this.unit(this.numberWords[0] ?? 0)
			this.unit(this.numberWords[1] ?? 0)
		} else if (typeof value === "string") {
			this.unit(4)
			this.unit(value.length)

			for (let k = 0; k < value.length; k++) this.unit(value.charCodeAt(k))
		} else if (typeof value === "boolean") {
			this.unit(value ? 5 : 6)
		} else if (ArrayBuffer.isView(value)) {
			const bytes = new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
			const words = bytes.byteOffset % 4 === 0 ? new Uint32Array(bytes.buffer, bytes.byteOffset, bytes.byteLength >>> 2) : undefined

			this.unit(7)
			this.unit(bytes.byteLength)

			for (let k = 0, count = bytes.byteLength >>> 2; k < count; k++)
				this.unit(
					words?.[k] ??
						(bytes[k * 4] ?? 0) |
							((bytes[k * 4 + 1] ?? 0) << 8) |
							((bytes[k * 4 + 2] ?? 0) << 16) |
							((bytes[k * 4 + 3] ?? 0) << 24)
				)

			for (let k = bytes.byteLength & ~3; k < bytes.byteLength; k++) this.unit(bytes[k] ?? 0)
		} else if (Array.isArray(value)) {
			this.unit(8)
			this.unit(value.length)

			for (const item of value as readonly unknown[]) this.value(item)
		} else if (value instanceof Map || value instanceof Set) {
			this.unit(9)
			this.unit(value.size)

			for (const item of value instanceof Map ? value.entries() : value.values()) this.value(item)
		} else if (typeof value === "object") {
			const all = Object.entries(value)
			// A bitmap a drawing carries (DrawingImage.bytes) is named by its bytesKey where one is given: hashed by that
			// name, never byte by byte.
			const entries = "bytesKey" in value && typeof value.bytesKey === "string" ? all.filter(([name]) => name !== "bytes") : all

			this.unit(10)
			this.unit(entries.length)

			for (const entry of entries) this.value(entry)
		} else {
			this.unit(11)
		}
	}

	finish(): string {
		return finishDigest(this.h1, this.h2)
	}
}

function pdfStyle(
	style: DocxTextStyle,
	face: { readonly index: number; readonly weight: number; readonly italic: boolean; readonly fitted: boolean }
): DocxPdfStyle {
	const size = Number(CSS_FONT.exec(style.font)?.[3] ?? 0)

	return {
		face: face.index,
		bold: face.weight >= 700,
		italic: face.italic,
		slot: "ascii",
		language: undefined,
		size: Number.isFinite(size) ? size : 0,
		color: HEX.test(style.color) ? (Number.parseInt(style.color, 16) * 256 + 255) >>> 0 : BLACK,
		letterSpacing: style.letterSpacing,
		scaleX: style.scaleX,
		shift: style.shift,
		fit: face.fitted ? "scale" : "spread",
		...(style.paint === undefined ? {} : { paint: style.paint }),
		...(style.alpha === undefined ? {} : { alpha: style.alpha }),
		...(style.outline === undefined ? {} : { outline: style.outline })
	}
}

// The page as the docx painter sees it inside a q … cm … Q: its link annotations (written in default user space,
// which the content's matrix does not move) placed where the matrix puts their boxes.
function linkMapped(page: PdfPage, matrix: Matrix, clip: SlideLayer["textClip"]): PdfPage {
	return new Proxy(page, {
		get(target, property) {
			if (property === "link") {
				return (
					box: readonly [number, number, number, number],
					...rest: Parameters<PdfPage["link"]> extends [unknown, ...infer R] ? R : never
				): boolean => {
					// x y width height. A link of text the clip hides is no target; one it cuts is cut with it.
					const [x, y, width, height] = box

					if (clip === undefined) return target.link(mapBox(matrix, x, y, width, height), ...rest)

					const x0 = Math.max(x, clip[0])
					const y0 = Math.max(y, clip[1])
					const x1 = Math.min(x + width, clip[2])
					const y1 = Math.min(y + height, clip[3])

					return x1 > x0 && y1 > y0 && target.link(mapBox(matrix, x0, y0, x1 - x0, y1 - y0), ...rest)
				}
			}

			const value: unknown = Reflect.get(target, property, target)

			return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value
		}
	})
}
