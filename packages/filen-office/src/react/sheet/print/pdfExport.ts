import { appendAll } from "../../../core/arrays"
import { elementEffectCounts, elementEffectSplits, type ItemRange } from "../../../core/drawingml/canvasEffects"
import { grayPixels, grayRgba, paintDrawingPdf, pictureSource } from "../../../core/drawingml/pdf"
import { recolors } from "../../../core/drawingml/paintShared"
import type { DrawingImage } from "../../../core/drawingml/displayList"
import type { Matrix } from "../../../core/pdfwrite/content"
import type { PdfDeflate } from "../../../core/pdfwrite/deflate"
import type { PdfFontAssets } from "../../../core/pdfwrite/fonts/assets"
import { FAUX_ITALIC, fauxStroke, runGroups } from "../../../core/pdfwrite/fonts/faux"
import { PdfFontSet, type PdfFontFaceRequest, type PdfShapedText } from "../../../core/pdfwrite/fonts/fontSet"
import type { PdfImageData, PdfImageDecoder } from "../../../core/pdfwrite/images"
import type { PdfImage, PdfLinkTarget, PdfPage } from "../../../core/pdfwrite/page"
import { pdfProtectionRefusal, type PdfProtection } from "../../../core/pdfwrite/crypto"
import type { PdfAConformance } from "../../../core/pdfwrite/metadata"
import { pageRangeIndices, type PageRange } from "../../../core/pdfedit/pageRanges"
import { PdfWriteError } from "../../../core/pdfwrite/errors"
import {
	PdfWriter,
	type PdfAbortSignal,
	type PdfDocumentProperties,
	type PdfImageSource,
	type PdfOutput,
	type PlacedSize
} from "../../../core/pdfwrite/writer"
import { parseHeaderFooter, type HeaderFooterStyle, type HeaderFooterValues } from "../../../core/sheet/print/headerFooter"
import { cellKey, cellKeyCol, cellKeyRow } from "../../../core/sheet/model/model"
import { MAX_PRINT_PAGES, type PrintPage } from "../../../core/sheet/print/paginate"
import type { SheetHeaderImage, SheetPrintNote } from "../../../core/sheet/print/xlsx"
import {
	CellFlag,
	TILE_COLS,
	TILE_ROWS,
	tilePositionCol,
	tilePositionRow,
	type SheetAbortSignal,
	type SheetFileKind,
	type SheetId,
	type SheetRange,
	type SheetRenderStyle,
	type SheetSessionApi,
	type SheetSummary,
	type SheetTile
} from "../../../core/sheet/protocol"
import type { Slicing } from "../../../core/slicing"
import type { SheetDrawingObject } from "../../../core/xlsx/drawings/feature"
import type { SheetDrawingData } from "../../../core/xlsx/drawings/render"
import type { RealmCanvas } from "../../../dom/presentation/services"
import {
	DecodedPictures,
	EFFECTS_PIXELS_PER_PX,
	layerEffectCounts,
	outerEffectsBox,
	rasterizeLayerEffects,
	visibleDigest,
	type EffectsLayer
} from "../../../dom/presentation/thumbs"
// The query names these modules declare (print.tiles, link.get): types only, nothing of theirs runs from here.
import type {} from "../../../core/sheet/session"
import type {} from "../../../core/xlsx/hyperlinks/feature"
import type {} from "../../../core/xlsx/slicers/feature"
import { printedBox, type SheetBox } from "../drawings/geometry"
import { SheetGridModel } from "../model"
import { DEFAULT_POINTS, runStyle, textFont } from "../paint/text"
import { entryInput, entryRepeat, entryRuns, entryText } from "../tiles"
import { inLead, screenOf, tileSpans, type AxisView, type GridView } from "../view"
import { PdfCanvas, PdfShapeCache, canvasFont, canvasText } from "./pdfCanvas"
import {
	LIST_FONT_PT,
	LIST_LINE_PT,
	NOTE_FONT_PX,
	NOTE_LINE_PX,
	blackAndWhite,
	chartPlacement,
	labelText,
	layOutPrint,
	MAX_PAGE_CELLS,
	meetsPage,
	overPlacement,
	pageCount,
	printedTile,
	printPageAt,
	PrintPageTooLarge,
	sheetPages,
	shownNoteLines,
	type NotesPage,
	type PrintJob,
	type PrintChart,
	type PrintJobSheet,
	type PrintSheetRequest
} from "./printLayout"
import {
	BAND_ASCENT,
	BAND_DESCENT,
	POINTS_PER_PX,
	PRINT_THEME,
	bandLayout,
	bandPictureSlot,
	bandVariant,
	pagePlacement,
	pageView,
	paintPrintedCells,
	type BandSide
} from "./printPage"
import {
	meetsRows,
	pageMerges,
	pageRequests,
	planSlices,
	shownOffsets,
	slicePage,
	SliceTiles,
	sliceView,
	surveyPage,
	type PageSurvey
} from "./printSlices"
import { noteBox } from "./printRanges"
import { CONTROL_CAPTION_FONT, CONTROL_FONT, slicerMarks, timelineMarks, type ControlMark } from "./slicerMarkup"

// A print as a PDF, made where the session runs (the sheet worker): the pages the print dialog would print, cut by the
// same pagination and drawn by the grid's own painters onto PdfCanvas, the sheet's objects and charts from their
// display lists, notes, headings, headers and footers with their pictures. Tagged (PDF/UA-1): each page's cells are a
// table (header cells where print titles or a table's header row say so, hyperlinks as Link elements around their
// annotations), objects are figures with their alternative text, everything else an artifact; one outline item per
// sheet. Untagged past TAGGED_MAX_CELLS unless the request asks (the same pages and links, no structure). Encrypted
// (AES-256) with the workbook's own password when it had one.
//
// Tiles come through print.tiles, which holds nothing for the page's grid; the pages' models never release anything.

export interface SheetPdfRequest {
	readonly sheets: readonly PrintSheetRequest[]
	// The file's name and path (&F, &Z) and the date and time (&D, &T) as the app formats them.
	readonly values: Omit<HeaderFooterValues, "page" | "pages" | "sheet">
	readonly title: string
	// The workbook's author, subject and keywords, as Excel's Save as PDF writes them (SheetWorkbookInfo.properties).
	readonly properties?: PdfDocumentProperties
	// BCP 47.
	readonly lang?: string
	// What the page's grid shows: the workbook's kind, its sheets and whether formulas show instead of values.
	readonly kind: SheetFileKind
	readonly summaries: readonly SheetSummary[]
	readonly date1904: boolean
	readonly showFormulas: boolean
	// Structure tags for accessibility (PDF/UA-1). Default: tagged unless the pages span more than TAGGED_MAX_CELLS
	// cells, where the structure tree (an element per cell) would outweigh the content.
	readonly tagged?: boolean
	// The pages written (1-based, counted through the print from its first page as the print dialog shows them), read
	// against the pages the print lays out: pages past its last are left out. Absent: every page.
	readonly pages?: readonly PageRange[]
}

export interface SheetPdfEnvironment {
	readonly session: SheetSessionApi
	readonly assets: PdfFontAssets
	// The PDF is encrypted with it: the workbook's password, when it opened with one, or the passwords and permissions
	// chosen for the export.
	readonly password?: string | PdfProtection
	// An archival PDF/A file (not with `password`: a PDF/A file cannot be encrypted).
	readonly pdfa?: PdfAConformance
	readonly signal?: PdfAbortSignal & SheetAbortSignal
	readonly slicing?: Slicing
	readonly progress?: (done: number, total: number) => void
	readonly deterministic?: boolean
	readonly deflate?: PdfDeflate | null
	readonly decoder?: PdfImageDecoder
	// The realm's canvases, which draw the objects' outer effects (shadow, glow, reflection) the PDF has no blur for;
	// without them those effects are left out (and counted).
	readonly canvas?: RealmCanvas
}

export type SheetPdfRefusal =
	// No page prints (empty sheets, a chart sheet).
	| "nothing"
	// More pages than a print lays out (MAX_PRINT_PAGES).
	| "tooManyPages"
	// A page holding more cells than a page is drawn with (MAX_PAGE_CELLS, printLayout.ts); `pages` is its number.
	| "pageTooLarge"
	// A password the PDF standard security handler cannot take (SASLprep prohibits it).
	| "passwordUnsupported"
	// Restricted permissions with a permissions password that is empty or equal to the open password.
	| "protectionInvalid"

export type SheetPdfResult =
	| {
			readonly ok: true
			readonly output: PdfOutput
			readonly pages: number
			// Pictures that could not be embedded (a format no decoder here reads), drawn as placeholders.
			readonly missingImages: number
			// Objects and charts whose display list could not be made (the session's render failed): left off their pages.
			readonly missingObjects: number
			// Objects drawn only approximately (a WordArt warp fitted by one affine map or drawn straight).
			readonly approximatedObjects: number
			// Shape effects left out: soft edges, inner shadows and blurs, and outer ones the realm could not draw.
			readonly undrawnEffects: number
			// Characters no font has, by script: drawn as missing glyphs.
			readonly missingGlyphs: number
			// Runs drawn without their font's layout tables: shaping them went past the shaper's limits.
			readonly unshapedRuns: number
	  }
	| { readonly ok: false; readonly reason: SheetPdfRefusal; readonly pages?: number }

const PX_PER_POINT = 4 / 3

// What the headings show: column letters and row numbers.
const HEADING_TEXT = "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789"
const NOTE_FILL = 0xffffe1ff
const BLACK = 0x000000ff

function defaultFace(family: string, bold: boolean = false, italic: boolean = false): PdfFontFaceRequest {
	return { family, bold, italic, slot: "hAnsi" }
}

// A family named in the file, else the sheet's own (its default style's), else Calibri.
function familyOf(name: string | null | undefined, fallback: string): string {
	return name !== null && name !== undefined && name !== "" ? name : fallback
}

// Cells the pages of a print may span (each page's rows and title rows by its columns and title columns) for it to be
// tagged by default.
export const TAGGED_MAX_CELLS = 500_000

// Whether the pages of `job` written (`pages`, ascending 0-based indices; undefined: all) span more than `limit` cells.
function spansMoreCells(job: PrintJob, limit: number, pages: readonly number[] | undefined): boolean {
	const length = (span: { readonly first: number; readonly last: number } | null): number =>
		span === null ? 0 : Math.max(0, span.last - span.first + 1)
	let cells = 0
	let index = 0
	let next = 0

	for (const sheet of job.sheets) {
		for (const page of sheet.pagination.pages) {
			const at = index++

			if (pages !== undefined) {
				while (next < pages.length && (pages[next] ?? 0) < at) next++

				if (pages[next] !== at) continue
			}

			cells += (length(page.rows) + length(page.titleRows)) * (length(page.cols) + length(page.titleCols))

			if (cells > limit) return true
		}

		index += sheet.notesAtEnd.length
	}

	return false
}

// An object's key for the export's caches: the same object at the same stamp.
function objectKey(sheet: PrintJobSheet, object: SheetDrawingObject): string {
	return `${String(sheet.sheet)}:${String(object.key)}:${object.stamp}`
}

// Cells one slice of a large page draws (printSlices.ts).
const PDF_SLICE_CELLS = 32_768
// Table rows written between two turns for the host.
const TABLE_ROWS_PER_TURN = 256

// A large page's table, written a slice at a time: its node once a slice has text, and the columns every row has
// (those of any cell the page's tiles hold, so that rows stay regular before every slice is drawn).
interface SlicedTable {
	node: number | null
	readonly columns: readonly number[]
}

function within(span: { readonly first: number; readonly last: number } | null, index: number): boolean {
	return span !== null && index >= span.first && index <= span.last
}

// Reading order: print title rows (or columns) first.
function titlesFirst(titles: { readonly first: number; readonly last: number } | null): (a: number, b: number) => number {
	return (a, b) => (within(titles, a) ? 0 : 1) - (within(titles, b) ? 0 : 1) || a - b
}

// What an object prints as: a display list, or a slicer's or timeline's marks.
type DrawnObject =
	| { readonly kind: "drawing"; readonly drawing: SheetDrawingData }
	| { readonly kind: "control"; readonly marks: readonly ControlMark[] }

class SheetPdfExport {
	private readonly fonts: PdfFontSet
	private readonly shapes: PdfShapeCache
	private readonly styles: SheetRenderStyle[] = [{}]
	private grayStyles: SheetRenderStyle[] | null = null
	private readonly drawn = new Map<string, Promise<DrawnObject | null>>()
	// Pictures the effects rasters draw, decoded once for the export; absent without the realm's canvases.
	private readonly pictures: DecodedPictures | undefined
	// A picture part's bytes, held from the first page that draws it until the last (mediaUntil): the writer shares its
	// image by key and writes it again from them when it is later drawn much larger than the size it was reduced for.
	private readonly media = new Map<string, Promise<Uint8Array | null>>()
	// The index of the last page known to draw each part in `media`.
	private readonly mediaUntil = new Map<string, number>()
	// The index of the last page that draws each object (objectKey).
	private readonly objectUntil = new Map<string, number>()
	// The index of the current sheet's first page.
	private sheetStart = 0
	// Pictures already counted in missingImages (a part's name or key, or a carried bitmap's bytes).
	private readonly failedImages = new Set<string | PdfImageData>()
	// Keys of the pictures carried as bytes, and the last given.
	private readonly byteKeys = new WeakMap<Uint8Array, string>()
	private lastByteKey = 0
	private missingImages = 0
	private missingObjects = 0
	private approximatedObjects = 0
	private undrawnEffects = 0
	private writer: PdfWriter | null = null

	private readonly request: SheetPdfRequest
	private readonly environment: SheetPdfEnvironment

	constructor(request: SheetPdfRequest, environment: SheetPdfEnvironment) {
		this.request = request
		this.environment = environment
		this.fonts = new PdfFontSet({
			assets: environment.assets,
			...(environment.signal !== undefined && { signal: environment.signal })
		})
		this.shapes = new PdfShapeCache(this.fonts)
		this.pictures = environment.canvas === undefined ? undefined : new DecodedPictures()
	}

	private get session(): SheetSessionApi {
		return this.environment.session
	}

	private get signal(): SheetAbortSignal | undefined {
		return this.environment.signal
	}

	private aborted(): void {
		if (this.signal?.aborted === true) throw Object.assign(new Error("The PDF export was aborted"), { name: "AbortError" })
	}

	// A turn for the host between pieces of one page, once the writer's slice clock is up (never without slicing): an
	// abort sent as a message is heard, and the session serves the grid meanwhile. Never inside marked content.
	private async turn(): Promise<void> {
		this.aborted()
		await this.writer?.yieldIfDue()
		this.aborted()
	}

	// A text measure for what the print lays out itself (the notes it lists): the export's own faces, loaded first.
	private measurer: PdfCanvas | null = null

	private measure = (font: string, text: string): number => {
		this.measurer ??= new PdfCanvas({ page: null, shapes: this.shapes, base: [1, 0, 0, 1, 0, 0], gray: false, tagged: false })
		this.measurer.font = font

		return this.measurer.measureText(text).width
	}

	async run(): Promise<SheetPdfResult> {
		const { request, environment } = this
		const first = request.sheets[0]

		if (first === undefined) return { ok: false, reason: "nothing" }

		// Passwords the PDF cannot take are refused before anything is laid out.
		const refusal = environment.password === undefined ? undefined : pdfProtectionRefusal(environment.password)

		if (refusal !== undefined) return { ok: false, reason: refusal === "password" ? "passwordUnsupported" : "protectionInvalid" }

		const activeLayout = await this.session.layout(first.sheet)
		const base = new SheetGridModel({
			source: this.session,
			info: {
				kind: request.kind,
				sheets: request.summaries,
				activeSheet: first.sheet,
				activeLayout,
				styles: { from: 0, styles: [] },
				writability: { state: "unproven" },
				state: { version: 0, dirty: false, canUndo: false, canRedo: false },
				date1904: request.date1904,
				protection: null,
				fileSharing: null
			}
		})
		let job: PrintJob | null = null

		try {
			// The notes list is measured and drawn in the base style's family, its faces loaded for the list's texts
			// before they are measured.
			job = await layOutPrint(base, request.sheets, this.measure, MAX_PRINT_PAGES, {
				family: familyOf(this.styles[0]?.font, "Calibri"),
				prepare: async (family, texts) => {
					const text = texts.join("\n")

					await this.load(text, defaultFace(family))
					await this.load(text, defaultFace(family, true))
				}
			})
			this.job = job

			if (job.more) return { ok: false, reason: "tooManyPages", pages: pageCount(job) }

			const total = pageCount(job)
			const pages = request.pages === undefined ? undefined : pageRangeIndices(request.pages, total)
			const written = pages?.length ?? total

			if (written === 0) return { ok: false, reason: "nothing" }

			const writer = await PdfWriter.create({
				title: request.title,
				...(request.properties !== undefined && { properties: request.properties }),
				...(request.lang !== undefined && { lang: request.lang }),
				tagged: request.tagged ?? !spansMoreCells(job, TAGGED_MAX_CELLS, pages),
				deterministic: environment.deterministic === true,
				...(environment.password !== undefined && { password: environment.password }),
				...(environment.pdfa !== undefined && { pdfa: environment.pdfa }),
				...(environment.signal !== undefined && { signal: environment.signal }),
				...(environment.slicing !== undefined && { slicing: environment.slicing }),
				...(environment.deflate !== undefined && { deflate: environment.deflate }),
				...(environment.decoder !== undefined && { decoder: environment.decoder }),
				...(pages !== undefined && { pages })
			})

			this.writer = writer

			// Each sheet's section and outline item open on its first page written.
			let section: number | null = null
			let done = 0

			for (let index = 0; index < total; index++) {
				this.aborted()

				const found = printPageAt(job, index)

				if (found === null) break

				if (found.first) {
					if (section !== null) writer.close(section)

					section = null
					this.sheetStart = index
				}

				if (!writer.includesPage(index)) {
					this.release(index)
					continue
				}

				if (section === null) {
					section = writer.open("Sect", { title: found.sheet.name })
					writer.outline(found.sheet.name, 1, { page: index })
				}

				try {
					await this.page(found, total, index)
				} catch (error) {
					if (error instanceof PrintPageTooLarge) return { ok: false, reason: "pageTooLarge", pages: error.page }

					throw error
				}

				this.release(index)
				environment.progress?.(++done, written)
			}

			if (section !== null) writer.close(section)

			const output = await writer.finish()
			let missingGlyphs = 0

			for (const count of this.fonts.missing().values()) missingGlyphs += count

			return {
				ok: true,
				output,
				pages: written,
				missingImages: this.missingImages,
				missingObjects: this.missingObjects,
				approximatedObjects: this.approximatedObjects,
				undrawnEffects: this.undrawnEffects,
				missingGlyphs,
				unshapedRuns: this.fonts.unshaped()
			}
		} finally {
			job?.dispose()
			base.dispose()
			this.fonts.close()
			this.drawn.clear()
			this.media.clear()
			this.mediaUntil.clear()
			this.objectUntil.clear()
			this.failedImages.clear()
			this.pictures?.clear()
		}
	}

	// Lets go of the bytes of the pictures no page after page `index` draws.
	private release(index: number): void {
		for (const [part, until] of this.mediaUntil) {
			if (until > index) continue

			this.mediaUntil.delete(part)
			this.media.delete(part)
		}
	}

	private async load(text: string, request: PdfFontFaceRequest): Promise<void> {
		const pending = this.fonts.prepare(text, 0, text.length, request)

		if (pending !== undefined) await pending
	}

	private color(color: number, gray: boolean): number {
		return gray ? grayRgba(color) : color
	}

	// --- One page ---

	private async page(found: NonNullable<ReturnType<typeof printPageAt>>, total: number, index: number): Promise<void> {
		const writer = this.writer as PdfWriter
		const sheet = found.sheet
		const { paper, area } = sheet.pagination
		const gray = sheet.setup.blackAndWhite
		const page = writer.beginPage(paper.width / POINTS_PER_PX, paper.height / POINTS_PER_PX)

		// What prints inside the margins is clipped to them.
		page.saveState()
		page.rect(area.x / POINTS_PER_PX, area.y / POINTS_PER_PX, area.width / POINTS_PER_PX, area.height / POINTS_PER_PX).clip()

		if (sheet.chart !== null) await this.chartPage(sheet, sheet.chart, page, index)
		else if (found.page !== null) await this.cells(sheet, found.page, page, index)
		else if (found.notes !== null) await this.notesList(sheet, found.notes, page)

		page.restoreState()

		await this.bands(sheet, found.number, total, found.first, page, gray, this.sheetStart + sheetPages(sheet) - 1)
		this.shapes.clear()
		await writer.endPage(page)
	}

	// A chartsheet's page: its chart, a figure, where the print places it.
	private async chartPage(sheet: PrintJobSheet, chart: PrintChart, page: PdfPage, index: number): Promise<void> {
		const writer = this.writer as PdfWriter
		const at = chartPlacement(sheet, chart)
		const rendered = await this.session
			.query("chart.render", { part: chart.part, width: chart.width, height: chart.height })
			.catch((error: unknown) => this.objectFailed(error))

		if (rendered?.kind !== "drawing" || !(rendered.drawing.width > 0 && rendered.drawing.height > 0)) return

		const data = rendered.drawing
		const box: [number, number, number, number] = [
			at.x / POINTS_PER_PX,
			at.y / POINTS_PER_PX,
			at.width / POINTS_PER_PX,
			at.height / POINTS_PER_PX
		]
		const node = writer.open("Figure", { alt: labelText(sheet.labels.chartSheet, "name", sheet.name), bbox: box })

		await this.placedDrawing(
			page,
			data,
			[box[2] / data.width, 0, 0, box[3] / data.height, box[0], box[1]],
			{ view: { x: 0, y: 0, width: page.width, height: page.height }, scale: 1, artifact: true },
			sheet.setup.blackAndWhite,
			index,
			node
		)
		writer.close(node)
	}

	// The page's content transform: the view at 100 % (px) onto the page (px), as printPageSvg places it.
	private placement(sheet: PrintJobSheet, view: GridView): Matrix {
		const { scale } = sheet.pagination
		const { x, y } = pagePlacement(sheet, view)

		return [scale, 0, 0, scale, x / POINTS_PER_PX, y / POINTS_PER_PX]
	}

	private async tiles(sheet: SheetId, coordinates: Uint32Array): Promise<SheetTile[]> {
		const answer = await this.session.query(
			"print.tiles",
			{ sheet, coordinates, known: this.styles.length },
			this.signal === undefined ? undefined : { signal: this.signal }
		)
		const styles = answer.styles

		for (let k = 0; k < styles.styles.length; k++) this.styles[styles.from + k] = styles.styles[k] ?? {}

		if (styles.styles.length > 0) this.grayStyles = null

		return [...answer.tiles]
	}

	// A model of `tiles`, as printed (printedTile).
	private pageModel(sheet: PrintJobSheet, tiles: readonly SheetTile[]): SheetGridModel {
		let styles = this.styles

		if (sheet.setup.blackAndWhite) {
			this.grayStyles ??= this.styles.map(blackAndWhite)
			styles = this.grayStyles
		}

		const model = new SheetGridModel({
			source: this.session,
			info: {
				kind: this.request.kind,
				sheets: this.request.summaries,
				activeSheet: sheet.sheet,
				activeLayout: sheet.layout,
				styles: { from: 0, styles },
				writability: { state: "unproven" },
				state: { version: 0, dirty: false, canUndo: false, canRedo: false },
				date1904: this.request.date1904,
				protection: null,
				fileSharing: null
			}
		})

		// Done with the session: it holds all it draws, and the active cell's tile, read while the page waits for its
		// faces, would land over the one as printed.
		model.dispose()
		model.setShowFormulas(this.request.showFormulas)

		for (const tile of tiles) model.tiles.put(tile)

		return model
	}

	private async cells(sheet: PrintJobSheet, printPage: PrintPage, page: PdfPage, index: number): Promise<void> {
		const view = pageView(sheet, printPage)
		const base = this.placement(sheet, view)
		const merges = pageMerges(view, sheet.layout.merges)
		const requests = pageRequests(view, merges)

		if (requests !== null) {
			const tiles: SheetTile[] = []

			for (const coordinates of requests) {
				appendAll(tiles, await this.tiles(sheet.sheet, Uint32Array.from(coordinates)))
				this.aborted()
			}

			await this.slice(sheet, printPage, view, base, tiles, merges, page, null)
		} else {
			await this.slices(sheet, printPage, view, merges, base, page, index)
		}

		this.aborted()
		await this.over(sheet, printPage, view, base, page, index)
	}

	// A large page's cells, slice by slice (printSlices.ts), in one table.
	private async slices(
		sheet: PrintJobSheet,
		printPage: PrintPage,
		whole: GridView,
		merges: readonly SheetRange[],
		base: Matrix,
		page: PdfPage,
		index: number
	): Promise<void> {
		const fetch = (coordinates: Uint32Array): Promise<SheetTile[]> => this.tiles(sheet.sheet, coordinates)
		// Edits the session runs during a turn reach the slices after it, as they reach the pages after a page.
		const between = (): Promise<void> => this.turn()
		const survey: PageSurvey | null = await surveyPage(whole, merges, fetch, MAX_PAGE_CELLS, between)

		if (survey === null) throw new PrintPageTooLarge(index + 1)

		const tiles = new SliceTiles(whole, merges, fetch, between)
		const table: SlicedTable = { node: null, columns: [...survey.columns].sort(titlesFirst(printPage.titleCols)) }

		for (const [k, span] of planSlices(printPage, survey, sheet.layout.merges, PDF_SLICE_CELLS).entries()) {
			this.aborted()

			const slice = slicePage(printPage, span, k === 0)
			const { view, top } = sliceView(sheet, printPage, slice, k === 0)
			const placed: Matrix = [base[0], base[1], base[2], base[3], base[4], base[5] + base[3] * top]

			await this.slice(sheet, slice, view, placed, await tiles.take(view), merges, page, table)
			tiles.drop(view)
		}

		if (table.node !== null) (this.writer as PdfWriter).close(table.node)
	}

	// Cells drawn from the tiles `fetched` in `view` (a page's, or a slice's of it) placed by `base`, and their table (its
	// rows added to `sliced` for a slice). `merges`: the merged blocks reaching into the page (pageMerges).
	private async slice(
		sheet: PrintJobSheet,
		printPage: PrintPage,
		view: GridView,
		base: Matrix,
		fetched: readonly SheetTile[],
		merges: readonly SheetRange[],
		page: PdfPage,
		sliced: SlicedTable | null
	): Promise<void> {
		// What is prepared is what is painted: an error printed as blank lets the text behind it run on.
		const tiles = fetched.map(tile => printedTile(tile, sheet.setup.errors))
		const model = this.pageModel(sheet, tiles)
		const gray = sheet.setup.blackAndWhite

		// The faces the page's text needs, loaded before it is drawn: its cells' texts (each in its look and its
		// rich runs' looks) and the headings, shaped up front. When that loaded nothing and every text is in its own
		// face (the usual page) the page draws at once; otherwise it is measured until every face its text needs is
		// in (each pass loads what the last one found), then drawn: drawing never meets a face still loading.
		for (let pass = 0, measure = await this.prepareTexts(model, tiles, view, merges); measure; pass++) {
			const probe = new PdfCanvas({ page: null, shapes: this.shapes, base, gray, tagged: true })

			paintPrintedCells(probe, model, sheet, printPage, PRINT_THEME, undefined, view)

			if (probe.loads.length === 0) break
			if (pass === 8) throw new Error("The fonts a page needs did not load")

			await Promise.all(probe.loads)
			this.aborted()
		}

		await this.turn()

		const canvas = new PdfCanvas({ page, shapes: this.shapes, base, gray, tagged: true })

		paintPrintedCells(
			canvas,
			model,
			sheet,
			printPage,
			PRINT_THEME,
			(row, col) => {
				canvas.content = row < 0 ? null : cellKey(row, col)
			},
			view
		)
		canvas.flush()
		this.aborted()
		await this.table(sheet, printPage, tiles, merges, view, base, page, canvas, sliced)
	}

	// Shapes every text the page shows in the looks it is drawn in (a cell's, its rich runs') and the headings' letters
	// and digits, loading what they need. True when the page has to be measured before it is drawn: something had to
	// load, or a text needs a fallback, as a part of it drawn on its own (a wrapped line, a stacked character) may take
	// another than the whole text does.
	private async prepareTexts(
		model: SheetGridModel,
		tiles: readonly SheetTile[],
		view: GridView,
		merges: readonly SheetRange[]
	): Promise<boolean> {
		const loads: Promise<void>[] = []
		const base = model.style(0)
		const { showFormulas } = this.request
		let fallbacks = false
		const prepare = (raw: string, style: SheetRenderStyle): void => {
			if (raw === "") return

			const text = canvasText(raw)
			const { request } = canvasFont(textFont(style, base, PRINT_THEME.font, 1).css)

			this.shapes.get(text, request, loads)
			fallbacks ||= !this.shapes.covered(text, request)
		}
		// As the grid's painter shows a cell: a formula as typed when formulas show, anything else as its text.
		const formula = (tile: SheetTile, entry: number): boolean => showFormulas && ((tile.flags[entry] ?? 0) & CellFlag.FORMULA) !== 0
		const shown = (tile: SheetTile, entry: number): string => (formula(tile, entry) ? entryInput(tile, entry) : entryText(tile, entry))
		const cell = (tile: SheetTile, entry: number): void => {
			const text = shown(tile, entry)
			const style = model.style(tile.styles[entry] ?? 0)

			prepare(text, style)

			if (formula(tile, entry)) return

			const flags = tile.flags[entry] ?? 0
			const runs = (flags & CellFlag.RICH) === 0 ? null : entryRuns(tile, entry)
			const repeat = (flags & CellFlag.REPEAT) === 0 ? null : entryRepeat(tile, entry)

			for (let k = 1; runs !== null && k < runs.length; k += 2) prepare(text, runStyle(style, model.style(runs[k] ?? 0)))

			if (repeat !== null) prepare(repeat.char, style)
		}

		this.shapes.get(HEADING_TEXT, canvasFont(`11px ${PRINT_THEME.font}`).request, loads)

		// The first cells of the merged blocks drawn, wherever they are.
		const firsts = new Set<number>()

		for (const merge of merges) if (meetsRows(view, merge)) firsts.add(cellKey(merge.startRow, merge.startCol))

		// Beside the page's columns only the nearest cell with text can run on into them, on each side of each pane.
		const panes = tileSpans(view.cols, 0)
		const beside = new Map<number, { readonly col: number; readonly tile: SheetTile; readonly entry: number }>()

		for (const tile of tiles) {
			const firstRow = tile.tileRow * TILE_ROWS
			const firstCol = tile.tileCol * TILE_COLS
			const rowShown = shownOffsets(view.rows, firstRow, TILE_ROWS)
			const colShown = shownOffsets(view.cols, firstCol, TILE_COLS)

			for (let entry = 0; entry < tile.count; entry++) {
				const position = tile.positions[entry] ?? 0
				const row = tilePositionRow(position)
				const col = tilePositionCol(position)
				const first = firsts.size > 0 && firsts.has(cellKey(firstRow + row, firstCol + col))

				if ((rowShown[row] !== true && !first) || shown(tile, entry) === "") continue

				if (first || colShown[col] === true) {
					cell(tile, entry)
					continue
				}

				const at = firstCol + col

				if (view.cols.axis.hidden(at)) continue

				for (const [k, [from, to]] of panes.entries()) {
					if (at >= from && at <= to) continue

					const key = (firstRow + row) * 4 + 2 * k + (at < from ? 0 : 1)
					const known = beside.get(key)

					if (known === undefined || (at < from ? at > known.col : at < known.col)) beside.set(key, { col: at, tile, entry })
				}
			}
		}

		for (const { tile, entry } of beside.values()) cell(tile, entry)

		if (loads.length > 0) await Promise.all(loads)

		return loads.length > 0 || fallbacks
	}

	// --- Structure: the page's cells as a table ---

	// The text the page's cells drew, as its Table: a row per row with text and a cell per cell with text, in reading
	// order (print title rows and columns first); header cells (TH) in print title rows and columns and in a filter's
	// or table's header row. A hyperlinked cell holds a Link element: its text and its annotation.
	private async table(
		sheet: PrintJobSheet,
		printPage: PrintPage,
		tiles: readonly SheetTile[],
		merges: readonly SheetRange[],
		view: GridView,
		base: Matrix,
		page: PdfPage,
		canvas: PdfCanvas,
		sliced: SlicedTable | null
	): Promise<void> {
		const writer = this.writer as PdfWriter
		const cells = canvas.keptCells()

		if (cells.size === 0) return

		const linked = new Set<number>()

		for (const tile of tiles) {
			for (let entry = 0; entry < tile.count; entry++) {
				if (((tile.flags[entry] ?? 0) & CellFlag.HYPERLINK) === 0) continue

				const position = tile.positions[entry] ?? 0

				linked.add(
					cellKey(tile.tileRow * TILE_ROWS + tilePositionRow(position), tile.tileCol * TILE_COLS + tilePositionCol(position))
				)
			}
		}

		// The merged blocks with a link.
		const blocks = new Map<number, SheetRange>()

		if (linked.size > 0)
			for (const merge of merges) {
				const key = cellKey(merge.startRow, merge.startCol)

				if (linked.has(key)) blocks.set(key, merge)
			}

		const headerRows = new Map<number, { readonly first: number; readonly last: number }[]>()

		for (const filter of sheet.layout.extensions?.filters?.ranges ?? []) {
			const list = headerRows.get(filter.range.startRow) ?? []

			list.push({ first: filter.range.startCol, last: filter.range.endCol })
			headerRows.set(filter.range.startRow, list)
		}

		const byRow = new Map<number, number[]>()

		for (const key of cells) {
			const row = cellKeyRow(key)
			const list = byRow.get(row) ?? []

			list.push(cellKeyCol(key))
			byRow.set(row, list)
		}

		// Rows are regular (ISO 14289-1 §7.2: every row as many columns): the columns any row has text in (a large
		// page's slices: any its tiles have a cell in), a row's columns without text one empty cell spanning them.
		const columns = sliced?.columns ?? [...new Set([...byRow.values()].flat())].sort(titlesFirst(printPage.titleCols))

		if (sliced !== null) sliced.node ??= writer.open("Table")

		const table = sliced?.node ?? writer.open("Table")
		let rows = 0

		for (const row of [...byRow.keys()].sort(titlesFirst(printPage.titleRows))) {
			// Between rows no marked content is open.
			if (++rows % TABLE_ROWS_PER_TURN === 0) await this.turn()

			const tr = writer.open("TR")
			const own = new Set(byRow.get(row))
			let empty = 0
			const gap = (): void => {
				if (empty === 0) return

				writer.close(writer.open("TD", empty > 1 ? { colSpan: empty } : undefined))
				empty = 0
			}

			for (const col of columns) {
				if (!own.has(col)) {
					empty++
					continue
				}

				gap()

				const titleRow =
					within(printPage.titleRows, row) || (headerRows.get(row)?.some(span => col >= span.first && col <= span.last) ?? false)
				const titleCol = within(printPage.titleCols, col)
				const header = titleRow || titleCol
				const cell = writer.open(
					header ? "TH" : "TD",
					header ? { scope: titleRow && titleCol ? "Both" : titleRow ? "Column" : "Row" } : undefined
				)
				const key = cellKey(row, col)

				const box = linked.has(key)
					? linkBox(sheet, view, base, blocks.get(key) ?? { startRow: row, startCol: col, endRow: row, endCol: col })
					: null
				const link = box === null ? null : await this.link(sheet, row, col)

				if (box !== null && link !== null) {
					const node = writer.open("Link")

					canvas.drawCell(key, node)
					page.link(box, link.target, { node, contents: link.contents })
					writer.close(node)
				} else {
					canvas.drawCell(key, cell)
				}

				writer.close(cell)
			}

			gap()
			writer.close(tr)
		}

		// A cell given text by an edit run during a turn, in a column the page's survey did not see, has no place in
		// the table: its text is drawn all the same, as an artifact.
		for (const key of canvas.keptCells()) canvas.drawArtifact(key)

		if (sliced === null) writer.close(table)
	}

	// Where a hyperlinked cell's link goes: a URL (page.link applies the shared link policy), or a place in the workbook
	// as the page that prints it. Null when no page does.
	private async link(sheet: PrintJobSheet, row: number, col: number): Promise<{ target: PdfLinkTarget; contents: string } | null> {
		const link = await this.session.query("link.get", { sheet: sheet.sheet, row, col }).catch(() => null)

		if (link === null) return null
		if (link.url !== null) return { target: { uri: link.url }, contents: link.tooltip ?? link.url }

		const place = link.place
		const page = place === null ? null : this.pageOf(place.sheet, place.range.startRow, place.range.startCol)

		return page === null ? null : { target: { page }, contents: link.tooltip ?? link.location ?? "" }
	}

	private job: PrintJob | null = null

	// The index of the page printing a cell, or null.
	private pageOf(sheet: SheetId, row: number, col: number): number | null {
		const job = this.job

		if (job === null) return null

		let before = 0

		for (const printed of job.sheets) {
			if (printed.sheet === sheet) {
				const at = printed.pagination.pages.findIndex(
					candidate =>
						row >= candidate.rows.first &&
						row <= candidate.rows.last &&
						col >= candidate.cols.first &&
						col <= candidate.cols.last
				)

				return at < 0 ? null : before + at
			}

			before += printed.pagination.pages.length + printed.notesAtEnd.length
		}

		return null
	}

	// --- Objects and shown notes ---

	private async over(
		sheet: PrintJobSheet,
		printPage: PrintPage,
		view: GridView,
		base: Matrix,
		page: PdfPage,
		index: number
	): Promise<void> {
		if (sheet.objects.length === 0 && sheet.shownNotes.length === 0) return

		const { axes, place, meets, clip } = overPlacement(sheet, printPage, view)
		const writer = this.writer as PdfWriter
		const gray = sheet.setup.blackAndWhite

		page.saveState()
		page.concat(base)
		page.rect(clip.x, clip.y, clip.width, clip.height).clip()

		for (const object of sheet.objects) {
			const box = printedBox(object, axes)

			if (box === null || !meets(box)) continue

			const key = objectKey(sheet, object)
			const drawn = await this.objectData(sheet, object, box, key)

			if (drawn === null || (drawn.kind === "drawing" && !(drawn.drawing.width > 0 && drawn.drawing.height > 0))) continue

			const at = place(box)
			const alt = object.alt !== "" ? object.alt : object.name
			const node = writer.open("Figure", {
				alt: alt === "" ? (object.chartPart !== undefined ? sheet.labels.chart : sheet.labels.picture) : alt,
				bbox: [base[0] * at.x + base[4], base[3] * at.y + base[5], base[0] * at.width, base[3] * at.height]
			})

			if (drawn.kind === "control") {
				page.beginContent(node)
				await this.control(drawn.marks, at, page, gray)
				page.endContent()
			} else {
				const data = drawn.drawing

				await this.placedDrawing(
					page,
					data,
					[at.width / data.width, 0, 0, at.height / data.height, at.x, at.y],
					{ view: clip, scale: scaleOf(base), artifact: true },
					gray,
					this.lastPageOf(sheet, key, box, axes, index),
					node
				)
			}

			writer.close(node)
		}

		for (const note of sheet.shownNotes) {
			const box = noteBox(note, axes)

			if (meets(box)) await this.shownNote(note, place(box), page, gray)
		}

		page.restoreState()
	}

	// A slicer's or timeline's marks, its box at `at`.
	private async control(marks: readonly ControlMark[], at: SheetBox, page: PdfPage, gray: boolean): Promise<void> {
		const colorOf = (rgb: number): number => this.color((rgb * 256 + 255) >>> 0, gray)

		for (const mark of marks) {
			if (mark.kind === "rect") {
				const box = { x: at.x + mark.x, y: at.y + mark.y, width: mark.width, height: mark.height }

				roundedRect(page.fillColor(colorOf(mark.fill)), box, mark.radius).fill()

				if (mark.stroke !== null) roundedRect(page.strokeColor(colorOf(mark.stroke)).lineWidth(1), box, mark.radius).stroke()

				continue
			}

			const { px, request } = canvasFont(mark.bold ? CONTROL_CAPTION_FONT : CONTROL_FONT)
			const size = px * mark.scale
			const before = mark.anchor === "middle" ? (await this.width(mark.text, request, size)) / 2 : 0

			await this.text(page, mark.text, request, at.x + mark.x - before, at.y + mark.y, size, colorOf(mark.color))
		}
	}

	// What `lay` makes with the export's own measure, its texts' faces loaded: laid out again until none is missing.
	private async laidOut<T>(lay: (measure: (font: string, text: string) => number) => T): Promise<T> {
		for (let pass = 0; pass <= 8; pass++) {
			const canvas = new PdfCanvas({ page: null, shapes: this.shapes, base: [1, 0, 0, 1, 0, 0], gray: false, tagged: false })
			const laid = lay((font, text) => {
				canvas.font = font

				return canvas.measureText(text).width
			})

			if (canvas.loads.length === 0) return laid

			await Promise.all(canvas.loads)
			this.aborted()
		}

		throw new Error("The fonts a text needs did not load")
	}

	// A slicer or timeline as its state shows it (slicer.get, timeline.get), or null when the session has none.
	private async controlMarks(sheet: PrintJobSheet, object: SheetDrawingObject, box: SheetBox): Promise<readonly ControlMark[] | null> {
		if (object.control === undefined) return null

		const request = { sheet: sheet.sheet, name: object.control }

		if (object.kind === "slicer") {
			const slicer = await this.session.query("slicer.get", request)

			return slicer === null ? null : await this.laidOut(measure => slicerMarks(slicer, box.width, box.height, measure))
		}

		if (object.kind !== "timeline") return null

		const timeline = await this.session.query("timeline.get", request)

		return timeline === null
			? null
			: await this.laidOut(measure => timelineMarks(timeline, box.width, box.height, sheet.labels, measure))
	}

	// A drawing placed by `matrix` (px of the space the page is drawing in, `effects.scale` page px each), in the marked
	// content of structure element `node` (none: inside an artifact already open), its pictures held until page `until`
	// (an index), with its shape effects: the outer ones as rasters (under it, and between its items where a nested
	// element's open, as the canvas draws them over what precedes them), what is left out counted. `effects.view`: what
	// of that space the page shows; `effects.artifact`: the raster under the drawing is an artifact of its own.
	private async placedDrawing(
		page: PdfPage,
		data: SheetDrawingData,
		matrix: Matrix,
		effects: { readonly view: SheetBox; readonly scale: number; readonly artifact: boolean },
		gray: boolean,
		until: number,
		node?: number
	): Promise<void> {
		const context = this.drawingContext(page, gray, until)
		const layer: EffectsLayer = { drawing: data, matrix, ...(data.effects === undefined ? {} : { effects: data.effects }) }
		const splits = elementEffectSplits(data)
		const split = splits[0]
		const { outer, other } = layerEffectCounts(layer, split)

		this.undrawnEffects += other

		const first = split === undefined ? undefined : { start: 0, end: split }

		if (outer > 0 && !(await this.drawingEffects(page, layer, effects, first, gray, until, effects.artifact && node !== undefined)))
			this.undrawnEffects += outer

		if (node !== undefined) page.beginContent(node)

		let start = 0

		for (let k = 0; k < splits.length; k++) {
			const at = splits[k] ?? data.itemCount
			const items = { start: at, end: splits[k + 1] ?? data.itemCount }

			if (at > start) await paintDrawingPdf(context, data, matrix, { start, end: at })

			const later = elementEffectCounts(data, items).outer

			if (later > 0 && !(await this.drawingEffects(page, layer, effects, items, gray, until, false))) this.undrawnEffects += later

			start = at
		}

		await paintDrawingPdf(context, data, matrix, splits.length === 0 ? undefined : { start, end: data.itemCount })

		if (node !== undefined) page.endContent()
	}

	// Whether a drawing's outer effects (with `items`, rasterizeLayerEffects's) are drawn: nothing to draw where none
	// of them reaches the view; else the realm's raster of them placed over what is drawn so far (an artifact of its
	// own when `artifact`; grey when `gray`, as the vectors are), its pictures' bytes held until page `until`. Undrawn
	// without the realm's canvases or where they cannot draw them.
	private async drawingEffects(
		page: PdfPage,
		layer: EffectsLayer,
		effects: { readonly view: SheetBox; readonly scale: number },
		items: ItemRange | undefined,
		gray: boolean,
		until: number,
		artifact: boolean
	): Promise<boolean> {
		const { view, scale } = effects
		// Rasterised in the view's own space: what lies outside it is not drawn.
		const [a = 1, b = 0, c = 0, d = 1, e = 0, f = 0] = layer.matrix
		const shifted: EffectsLayer = { ...layer, matrix: [a, b, c, d, e - view.x, f - view.y] }
		const size = { width: view.width, height: view.height }

		if (outerEffectsBox(shifted, size, items) === undefined) return true

		const canvas = this.environment.canvas
		const pictures = this.pictures

		if (canvas === undefined || pictures === undefined) return false

		const raster = await rasterizeLayerEffects(
			shifted,
			size,
			EFFECTS_PIXELS_PER_PX * scale,
			{ canvas, pictures, read: part => this.mediaBytes(part, until) },
			items
		)

		if (raster === undefined) return false

		if (gray) grayPixels(raster.rgba)

		const digest = visibleDigest(raster.rgba)

		// Nothing of them shows (a reflection at no opacity, a shadow wholly transparent).
		if (digest === undefined) return true

		let image: PdfImage

		try {
			// The same pixels from other objects are written once.
			image = await (this.writer as PdfWriter).pixels({
				width: raster.width,
				height: raster.height,
				rgba: raster.rgba,
				key: `effects:${String(raster.width)}x${String(raster.height)}:${digest}`,
				interpolate: true
			})
		} catch (error) {
			if (!(error instanceof PdfWriteError)) throw error

			return false
		}

		if (artifact) page.beginArtifact({ type: "Layout" })

		page.drawImage(image, raster.box.x + view.x, raster.box.y + view.y, raster.box.width, raster.box.height)

		if (artifact) page.endArtifact()

		return true
	}

	// A drawing's context on a page, its pictures held until page `until` (an index).
	private drawingContext(page: PdfPage, gray: boolean, until: number): Parameters<typeof paintDrawingPdf>[0] {
		return { page, fonts: this.fonts, image: (image, size) => this.image(image, size, gray, until), defaultFamily: "Calibri", gray }
	}

	// The index of the last page that draws an object (`key`, at `box` on the sheet's whole `axes`), first drawn on
	// page `index`; found once per object.
	private lastPageOf(sheet: PrintJobSheet, key: string, box: SheetBox, axes: Parameters<typeof meetsPage>[0], index: number): number {
		let until = this.objectUntil.get(key)

		if (until === undefined) {
			const pages = sheet.pagination.pages

			until = index

			// Pages run down then over (or over then down): an object across a column break returns after a gap.
			for (let local = index - this.sheetStart + 1; local < pages.length; local++) {
				const later = pages[local]

				if (later !== undefined && meetsPage(axes, later, box)) until = this.sheetStart + local
			}

			this.objectUntil.set(key, until)
		}

		return until
	}

	// What an object prints as, once per export: a slicer or timeline from its state, a chart through chart.render at the
	// object's size, a picture or shape (and a slicer or timeline without a state) through drawing.render.
	private objectData(sheet: PrintJobSheet, object: SheetDrawingObject, box: SheetBox, key: string): Promise<DrawnObject | null> {
		let made = this.drawn.get(key)

		if (made === undefined) {
			made = (async (): Promise<DrawnObject | null> => {
				try {
					const marks = await this.controlMarks(sheet, object, box)

					if (marks !== null) return { kind: "control", marks }

					if (object.chartPart !== undefined) {
						const chart = await this.session.query("chart.render", {
							part: object.chartPart,
							width: Math.max(1, Math.round(box.width)) * 9525,
							height: Math.max(1, Math.round(box.height)) * 9525
						})

						return chart.kind === "drawing" ? { kind: "drawing", drawing: chart.drawing } : null
					}

					const rendered = await this.session.query("drawing.render", {
						sheet: sheet.sheet,
						key: object.key,
						stamp: object.stamp
					})

					if (rendered?.kind !== "drawing") return null
					if (rendered.approximated !== undefined) this.approximatedObjects++

					return { kind: "drawing", drawing: rendered.drawing }
				} catch (error) {
					return this.objectFailed(error, key)
				}
			})()
			this.drawn.set(key, made)
		}

		return made
	}

	// An object or chart whose render failed: counted, the export going on without it. An abort is the export's own
	// end, not the object's: it propagates, and the object (`key`) is not cached as failed.
	private objectFailed(error: unknown, key?: string): null {
		if ((error instanceof Error && error.name === "AbortError") || this.signal?.aborted === true) {
			if (key !== undefined) this.drawn.delete(key)

			this.aborted()

			throw error
		}

		this.missingObjects++

		return null
	}

	// A drawing's picture drawn at `size` (PdfImageSource.size) on pages up to `until` (an index), embedded once per
	// export (in colour and as its grey apart) at the pixels its largest drawn size needs: its own bytes (a metafile's
	// bitmap), else its part (an SVG's raster fallback); undefined where it cannot be.
	private async image(image: DrawingImage, size: PlacedSize | undefined, gray: boolean, until: number): Promise<PdfImage | undefined> {
		const writer = this.writer as PdfWriter
		const partName = image.partName

		if (image.bytes !== undefined) {
			// The writer shares unchanged bytes by content, recoloured ones by key alone.
			const key = gray || recolors(image) ? this.bytesKey(image.bytes) : undefined

			return await this.embed(writer, pictureSource(image, image.bytes, key, size, gray))
		}

		if (partName === undefined || image.format === "svg") return undefined

		const data = await this.mediaBytes(partName, until)

		return data === null ? undefined : await this.embed(writer, pictureSource(image, data, partName, size, gray))
	}

	// The key of a picture's own bytes in this export.
	private bytesKey(bytes: Uint8Array): string {
		let key = this.byteKeys.get(bytes)

		if (key === undefined) {
			key = `bytes:${String(++this.lastByteKey)}`
			this.byteKeys.set(bytes, key)
		}

		return key
	}

	// A picture part's bytes, asked once and held until page `until` (an index); null where the session has none.
	private mediaBytes(partName: string, until: number): Promise<Uint8Array | null> {
		let bytes = this.media.get(partName)

		if (bytes === undefined) {
			// A part whose query failed is counted once, not asked for again on a later page.
			if (this.failedImages.has(partName)) return Promise.resolve(null)

			bytes = this.session.query("drawing.media", { partName }).then(
				media => media?.bytes ?? null,
				() => {
					this.failed(partName)

					return null
				}
			)
			this.media.set(partName, bytes)
		}

		const held = this.mediaUntil.get(partName)

		if (held === undefined || held < until) this.mediaUntil.set(partName, until)

		return bytes
	}

	// An image through the writer; one it refuses is counted once per picture (its key, else its bytes) and not drawn.
	private async embed(writer: PdfWriter, source: PdfImageSource): Promise<PdfImage | undefined> {
		try {
			return await writer.image(source)
		} catch {
			this.failed(source.key ?? source.data)

			return undefined
		}
	}

	private failed(identity: string | PdfImageData): void {
		if (this.failedImages.has(identity)) return

		this.failedImages.add(identity)
		this.missingImages++
	}

	// Text drawn with its pen at (x, y) on the baseline, px. The width drawn.
	private async text(
		page: PdfPage,
		raw: string,
		request: PdfFontFaceRequest,
		x: number,
		y: number,
		px: number,
		color: number
	): Promise<number> {
		const text = canvasText(raw)

		if (text === "") return 0

		const shaped = await this.shaped(text, request)

		for (const { runs, offset, fauxBold, fauxItalic } of runGroups(shaped.runs))
			page.text(runs, {
				x: x + (offset * px) / 1000,
				y,
				size: px,
				color,
				text,
				...(fauxItalic && { transform: [1, 0, -FAUX_ITALIC, 1] }),
				...(fauxBold && { render: "fillStroke", strokeWidth: fauxStroke(px) })
			})

		return (shaped.width * px) / 1000
	}

	private async width(raw: string, request: PdfFontFaceRequest, px: number): Promise<number> {
		const text = canvasText(raw)

		if (text === "") return 0

		return ((await this.shaped(text, request)).width * px) / 1000
	}

	private async shaped(text: string, request: PdfFontFaceRequest): Promise<PdfShapedText> {
		for (let pass = 0; pass <= 8; pass++) {
			const loads: Promise<void>[] = []
			const shaped = this.shapes.get(text, request, loads)

			if (shaped !== null) return shaped

			await Promise.all(loads)
		}

		throw new Error("The fonts a text needs did not load")
	}

	private async shownNote(note: SheetPrintNote, box: SheetBox, page: PdfPage, gray: boolean): Promise<void> {
		const writer = this.writer as PdfWriter
		const regular = defaultFace("Tahoma")
		const bold = defaultFace("Tahoma", true)

		await this.load(`${note.author} ${note.text}`, regular)
		await this.load(note.author, bold)

		const fitting = shownNoteLines(note, box, this.measure)

		page.beginArtifact({ type: "Layout" })
		page.fillColor(this.color(NOTE_FILL, gray))
			.rect(box.x + 0.5, box.y + 0.5, box.width - 1, box.height - 1)
			.fill()
		page.strokeColor(BLACK)
			.lineWidth(1)
			.rect(box.x + 0.5, box.y + 0.5, box.width - 1, box.height - 1)
			.stroke()
		page.endArtifact()

		const node = writer.open("P")

		page.beginContent(node)

		for (const [k, line] of fitting.entries())
			await this.text(
				page,
				line,
				k === 0 && note.author !== "" ? bold : regular,
				box.x + 4,
				box.y + 3 + NOTE_FONT_PX + k * NOTE_LINE_PX,
				NOTE_FONT_PX,
				BLACK
			)

		page.endContent()
		writer.close(node)
	}

	// --- Notes listed at the end ---

	private async notesList(sheet: PrintJobSheet, notes: NotesPage, page: PdfPage): Promise<void> {
		const writer = this.writer as PdfWriter
		const { area } = sheet.pagination

		for (const [k, line] of notes.lines.entries()) {
			if (line.text === "") continue

			const node = writer.open("P")

			page.beginContent(node)
			await this.text(
				page,
				line.text,
				defaultFace(notes.family, line.bold),
				area.x / POINTS_PER_PX,
				(area.y + LIST_FONT_PT + k * LIST_LINE_PT) / POINTS_PER_PX,
				LIST_FONT_PT * PX_PER_POINT,
				BLACK
			)
			page.endContent()
			writer.close(node)
		}
	}

	// --- Header and footer ---

	// The header and footer; their pictures repeat on the sheet's pages up to `until` (an index).
	private async bands(
		sheet: PrintJobSheet,
		number: number,
		pages: number,
		first: boolean,
		page: PdfPage,
		gray: boolean,
		until: number
	): Promise<void> {
		const { setup, pagination } = sheet
		const { headerFooter, margins } = setup
		const { texts } = bandVariant(headerFooter, number, first)
		const values: HeaderFooterValues = { ...this.request.values, sheet: sheet.name, page: number, pages }
		const family = familyOf(this.styles[0]?.font, "Calibri")
		const scale = headerFooter.scaleWithDoc ? pagination.scale : 1
		const across = { left: margins.left * 72, right: pagination.paper.width - margins.right * 72 }
		const pictures = await this.bandPictures(sheet, number, first)

		for (const header of [true, false]) {
			const sections = parseHeaderFooter(header ? texts.header : texts.footer)
			const at = header ? margins.header * 72 : pagination.paper.height - margins.footer * 72
			const laid = bandLayout(sections, values, across, at, header, scale, header ? pictures.header : pictures.footer)

			if (laid.every(section => section.lines.length === 0 && section.picture === null)) continue

			page.beginArtifact({ type: "Pagination", subtype: header ? "Header" : "Footer" })

			for (const section of laid) {
				const placed = section.picture

				if (placed !== null) await this.bandPicture(placed.picture, placed.left, placed.top, placed.scale, page, gray, until)

				for (const line of section.lines) {
					const pieces: { text: string; style: HeaderFooterStyle; request: PdfFontFaceRequest; px: number; width: number }[] = []
					let width = 0
					let tallest = 0

					for (const piece of line.pieces) {
						const points = (piece.style.size ?? DEFAULT_POINTS) * scale * (piece.style.script === null ? 1 : 0.65)
						const px = points * PX_PER_POINT
						const request = defaultFace(familyOf(piece.style.font, family), piece.style.bold, piece.style.italic)
						const measured = await this.width(piece.text, request, px)

						pieces.push({ text: piece.text, style: piece.style, request, px, width: measured })
						width += measured
						tallest = Math.max(tallest, px)
					}

					const x = section.x / POINTS_PER_PX - (section.anchor === "middle" ? width / 2 : section.anchor === "end" ? width : 0)
					const edge = line.y / POINTS_PER_PX
					const baseline = header ? edge + tallest * BAND_ASCENT : edge - tallest * BAND_DESCENT
					let pen = x

					for (const piece of pieces) {
						const shift =
							piece.style.script === "superscript"
								? -piece.px * 0.5
								: piece.style.script === "subscript"
									? piece.px * 0.25
									: 0
						const color = this.color(
							piece.style.color === null ? BLACK : ((piece.style.color & 0xffffff) * 256 + 255) >>> 0,
							gray
						)

						await this.text(page, piece.text, piece.request, pen, baseline + shift, piece.px, color)

						const thickness = Math.max(0.5, piece.px / 14)

						if (piece.style.underline !== null) {
							page.fillColor(color)
								.rect(pen, baseline + shift + piece.px * 0.12, piece.width, thickness)
								.fill()

							if (piece.style.underline === "double")
								page.rect(pen, baseline + shift + piece.px * 0.12 + thickness * 2, piece.width, thickness).fill()
						}

						if (piece.style.strike)
							page.fillColor(color)
								.rect(pen, baseline + shift - piece.px * 0.3, piece.width, thickness)
								.fill()

						pen += piece.width
					}
				}
			}

			page.endArtifact()
		}
	}

	private async bandPictures(
		sheet: PrintJobSheet,
		number: number,
		first: boolean
	): Promise<{
		header: Partial<Record<BandSide, SheetHeaderImage>>
		footer: Partial<Record<BandSide, SheetHeaderImage>>
	}> {
		const header: Partial<Record<BandSide, SheetHeaderImage>> = {}
		const footer: Partial<Record<BandSide, SheetHeaderImage>> = {}
		const { pictures } = bandVariant(sheet.setup.headerFooter, number, first)

		for (const image of sheet.headerImages) {
			const slot = bandPictureSlot(image.position, pictures)

			if (slot !== null) (slot.header ? header : footer)[slot.side] = image
		}

		return { header, footer }
	}

	// A header or footer picture at (left, top) in points, at its own size times `scale`.
	private async bandPicture(
		image: SheetHeaderImage,
		left: number,
		top: number,
		scale: number,
		page: PdfPage,
		gray: boolean,
		until: number
	): Promise<void> {
		const x = left / POINTS_PER_PX
		const y = top / POINTS_PER_PX
		const width = (image.width * scale) / POINTS_PER_PX
		const height = (image.height * scale) / POINTS_PER_PX

		if (!(width > 0 && height > 0)) return

		if (image.image.kind === "drawing") {
			const data = image.image.drawing

			if (data.width > 0 && data.height > 0)
				await this.placedDrawing(
					page,
					data,
					[width / data.width, 0, 0, height / data.height, x, y],
					{ view: { x: 0, y: 0, width: page.width, height: page.height }, scale: 1, artifact: false },
					gray,
					until
				)

			return
		}

		const picture = await this.image(
			{
				partName: image.image.partName,
				format: "unknown",
				handling: "native",
				svgPartName: undefined,
				crop: { left: 0, top: 0, right: 0, bottom: 0 },
				alpha: 1,
				grayscale: false,
				biLevel: -1,
				duotone: null,
				brightness: 0,
				contrast: 0,
				colorChange: null
			},
			page.placedSize(width, height),
			gray,
			until
		)

		if (picture !== undefined) page.drawImage(picture, x, y, width, height)
	}
}

// A box's path, its corners `radius` round (a quarter circle's control points, 0.5523 of the radius from its ends).
function roundedRect(page: PdfPage, box: SheetBox, radius: number): PdfPage {
	const { x, y, width, height } = box

	if (radius === 0) return page.rect(x, y, width, height)

	const right = x + width
	const bottom = y + height
	const k = radius * (1 - 0.5523)

	return page
		.moveTo(x + radius, y)
		.lineTo(right - radius, y)
		.curveTo(right - k, y, right, y + k, right, y + radius)
		.lineTo(right, bottom - radius)
		.curveTo(right, bottom - k, right - k, bottom, right - radius, bottom)
		.lineTo(x + radius, bottom)
		.curveTo(x + k, bottom, x, bottom - k, x, bottom - radius)
		.lineTo(x, y + radius)
		.curveTo(x, y + k, x + k, y, x + radius, y)
		.closePath()
}

// What a view shows of the cells `first` to `last` of one axis: null when nothing. Placed as the painter places them,
// all from the leading pane's origin when the first is before its end, and clipped to the panes they reach.
function shownSpan(view: AxisView, first: number, last: number): { readonly start: number; readonly size: number } | null {
	const { axis } = view
	const lead = inLead(view, first)
	const body = view.header + view.frozenSize
	const at = screenOf(view, first)
	const start = Math.max(lead ? view.header : body, at)
	const size = Math.min(lead && last < view.first ? body : view.view, at + axis.offset(last + 1) - axis.offset(first)) - start

	return size > 0 ? { start, size } : null
}

// A hyperlinked cell's box on the page (px), its whole merged block's: what shows of it in the view.
function linkBox(sheet: PrintJobSheet, view: GridView, base: Matrix, cells: SheetRange): [number, number, number, number] | null {
	const across = shownSpan(view.cols, cells.startCol, cells.endCol)
	const down = shownSpan(view.rows, cells.startRow, cells.endRow)

	if (across === null || down === null) return null

	const x = sheet.layout.rightToLeft ? view.width - across.start - across.size : across.start

	return [base[0] * x + base[4], base[3] * down.start + base[5], base[0] * across.size, base[3] * down.size]
}

// The page px per px of a placement: its larger scale.
function scaleOf(matrix: Matrix): number {
	return Math.max(Math.hypot(matrix[0], matrix[1]), Math.hypot(matrix[2], matrix[3]))
}

// The print as a PDF. Throws an AbortError when the signal aborts; refuses an empty print and one past the page cap.
export async function exportSheetPdf(request: SheetPdfRequest, environment: SheetPdfEnvironment): Promise<SheetPdfResult> {
	return await new SheetPdfExport(request, environment).run()
}
