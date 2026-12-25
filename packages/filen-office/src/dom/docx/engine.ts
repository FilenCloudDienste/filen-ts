import {
	DocxDrawings,
	Item,
	OBJECT_INTS,
	ObjectKind,
	PropertyResolver,
	Revision,
	PropsStore,
	RevisionView,
	SOURCE_INTS,
	SourceInt,
	buildDocxModel,
	drawingAltText,
	objectTurnsOf,
	layoutDocument,
	ref,
	openDocxPackage,
	gateReasons,
	withGate,
	parseNumbering,
	parseStyles,
	parseTheme,
	styleSettings,
	vmlAltText,
	type DocumentLayout,
	type DocxModel,
	type DocxGateReason,
	type DocxOpenFailure,
	type DocxPackage,
	type DocxStyles,
	type LayoutEdits,
	type Numbering,
	type ObjectSizer,
	type PageDisplayList
} from "../../core/docx/index"
import type { StoryPart } from "../../core/docx/model/index"
import { viewable } from "../../core/docx/objects/images"
import type { ObjectTable } from "../../core/docx/layout/objects"
import type { RevisionMarks } from "../../core/docx/layout/styles"
import { pageObjects } from "../../core/docx/layout/turns"
import { TextEffectTables } from "../../core/docx/layout/textEffects"
import { drawingDataOf, type DrawingList } from "../../core/drawingml/index"
import { textFaces } from "../../core/drawingml/paintShared"
import {
	FontManager,
	cssFont,
	declareDocxEmbeddedFonts,
	logEmbeddedFontFailures,
	readDocxFontTable,
	type FontAssets,
	type FontFaceDescriptor,
	type FontHost,
	type FontRequest
} from "../../core/fonts/index"
import { OpcError, SliceClock, ZipError, type ByteSource, type ContentTypes, type OpcPackage, type Slicing } from "../../core/opc/index"
import {
	LINE_FLOATS,
	LINE_INTS,
	LineInt,
	SMALL_CAPS_SCALE,
	type HyphenationLibrary,
	type StyleTable,
	type TextMeasurer
} from "../../core/text/index"
import { XmlError, type XmlDocument } from "../../core/xml/index"
import { odfEncryptionReadable } from "../../core/odf/encryption"
import { hasMacros } from "../../core/macros/types"
import type { OdtDocxOpenResult, OdtTranslateOptions } from "../../core/odt/index"
import { collectAnnotations, collectPdfMarkup } from "./annotate"
import type { DocxPdfLive } from "./pdfSnapshot"
import { DocxObjectCache } from "./objectCache"
import type { DocxAbortSignal } from "./protection"
import { parseDocxMarkupFilter, type DocxAnnotations, type DocxMarkupFilter, type DocxMarkupInfo } from "./annotations"
import { changeBarRgb } from "../../core/docx/pdf/review"
import { encryptedPackageVerdict } from "../encryption/sealedPackage"
import { DocxFinder, type FindablePage } from "./find"
import { bookmarkIndex, bookmarkNamed, bookmarkParagraph, linkMapParagraph, paragraphLinks, sourceLinkMap, type LinkRange } from "./links"
import {
	LINK_INTS,
	type DocxErrorReason,
	type DocxEvent,
	type DocxFindOptions,
	type DocxFontFace,
	type DocxLinkTarget,
	type DocxLocation,
	type DocxMedia,
	type DocxObjectData,
	type DocxOpenOptions,
	type DocxPageData,
	type DocxSessionApi,
	type DocxTextPaints,
	type DocxTextStyle,
	type DrawingData
} from "./protocol"

// Runs one document: package → model → styles/numbering/theme → fonts → incremental layout, and hands the
// renderer compacted pages as they are laid out. The same class runs in a worker (web) and time-sliced on
// a UI thread (an Expo DOM component): the host supplies fonts, measurement and how to yield.

export interface DocxEngineServices {
	// Registers faces in the realm that measures. `replay`: also send each face to the renderer (a worker
	// measures in its own realm; an in-thread engine shares the renderer's).
	readonly fontHost: FontHost
	readonly replayFonts: boolean
	// The renderer runs in this realm (an in-thread engine): pages are handed over as the layout's own arrays, never
	// copied or transferred. Unset, each page is a copy whose buffers are listed for transfer, which any host can take.
	readonly rendererRealm?: boolean
	readonly fontAssets: FontAssets
	// Patterns for documents that hyphenate automatically, shared by every document of the realm; without them only
	// soft hyphens break words.
	readonly hyphenation?: HyphenationLibrary
	readonly measurer: TextMeasurer
	// Gives the host a turn between layout slices (a macrotask, so requests are answered meanwhile).
	readonly yield: () => Promise<void>
	readonly sliceMs?: number
	readonly now?: () => number
	// Opens an OpenDocument text document as the package it translates to (format "odt"). A host without it
	// (the in-thread editor) keeps the translator out of its bundle and opens no ODT.
	readonly openOdt?: (source: ByteSource, options: OdtTranslateOptions) => Promise<OdtDocxOpenResult>
}

export type DocxEmit = (event: DocxEvent, transfer: readonly ArrayBuffer[]) => void

// Set by the host, never by the page: `gate` is what makes the document view-only that its package does not say
// (the file a held package was translated from is signed).
export interface DocxEngineOptions extends DocxOpenOptions {
	readonly gate?: readonly DocxGateReason[]
}

// What an editing host (in-thread) gets from the engine once the document is laid out the first time.
export interface DocxEngineOpen {
	readonly pkg: DocxPackage
	// The model as opened, and the one the layout reads (edited blocks added as overlay parts).
	readonly model: DocxModel
	readonly layoutModel: DocxModel
	readonly layout: DocumentLayout
	readonly store: PropsStore
	readonly styles: DocxStyles | undefined
	readonly numbering: Numbering | undefined
	// The document has a styles or numbering part that does not parse (EditContextParts.unreadable).
	readonly unreadable: boolean
	readonly resolver: PropertyResolver
}

// Edits the engine can also lay out apart from the pages shown (pdfApartSource).
export type EngineEdits = LayoutEdits & Required<Pick<LayoutEdits, "frozen">>

// Editing: the engine lays out `edits` over the model `prepare` derives, records the item maps positions
// need, keeps the model, and hands the host what it built.
export interface DocxEngineEditing {
	prepare(model: DocxModel): { readonly model: DocxModel; readonly edits: EngineEdits }
	opened(open: DocxEngineOpen): void
}

// Images larger than this (inflated) are not shown, nor rasters decoding to more pixels (200 MB as RGBA), nor
// bytes that are neither a raster with a readable size nor an SVG (viewable).
const MAX_MEDIA_BYTES = 64 * 1024 * 1024
const MAX_MEDIA_PIXELS = 50_000_000
const COLOR = /^[0-9A-Fa-f]{6}$/
const NO_LINKS: readonly LinkRange[] = []
const IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/gif", "image/bmp", "image/webp", "image/svg+xml"])

// An ODF text document as the word-processing package it translates to. Encrypted ODF (Part 2 §4.8) is refused,
// typed, `readable` when a password opens it (as a held document, never here); other failures read as the docx
// reasons nearest them.
async function openOdt(
	source: ByteSource,
	slicing: Slicing,
	services: DocxEngineServices
): Promise<
	| { readonly ok: true; readonly package: DocxPackage; readonly gate: readonly DocxGateReason[]; readonly macros: boolean }
	| {
			readonly ok: false
			readonly reason: DocxOpenFailure | "malformed" | "failed"
			readonly message: string
			readonly readable?: boolean
	  }
> {
	if (services.openOdt === undefined) return { ok: false, reason: "failed", message: "This host does not open OpenDocument files" }

	const opened = await services.openOdt(source, { slicing })

	if (opened.ok) return { ok: true, package: opened.package, gate: opened.gate, macros: hasMacros(opened.translation.facts.macroFacts) }

	switch (opened.reason) {
		case "encrypted":
			return {
				ok: false,
				reason: opened.reason,
				message: opened.message,
				readable: opened.encryption !== undefined && odfEncryptionReadable(opened.encryption)
			}
		case "notZip":
		case "compoundFile":
		case "tooLarge":
		case "invalidPackage":
		case "malformed":
			return { ok: false, reason: opened.reason, message: opened.message }
		default:
			return { ok: false, reason: "notWordprocessing", message: opened.message }
	}
}

function isDocumentError(error: unknown): boolean {
	return error instanceof XmlError || error instanceof OpcError || error instanceof ZipError
}

function messageOf(error: unknown): string {
	return error instanceof Error ? error.message : String(error)
}

// The part of a kind, or undefined: the document has none, or it does not parse.
async function optionalXml(pkg: DocxPackage, kind: string, slicing?: Slicing): Promise<XmlDocument | undefined> {
	const name = pkg.part(kind)

	if (name === undefined) return undefined

	try {
		return await pkg.xml(name, slicing)
	} catch (error) {
		if (isDocumentError(error)) return undefined

		throw error
	}
}

// What find reads of a page: its paragraphs' text and its lines' ints (the array the page has, which an engine in the
// renderer's realm shares with the renderer).
function findableOf(page: PageDisplayList): FindablePage {
	return {
		index: page.index,
		sourceCount: page.sourceCount,
		sourceTexts: page.sourceTexts,
		lineCount: page.text.lineCount,
		lineInts: page.text.lineInts
	}
}

function bufferOf(array: ArrayBufferView): ArrayBuffer | undefined {
	const buffer = array.buffer

	return buffer instanceof ArrayBuffer ? buffer : undefined
}

// The families a drawing's text draws in, as the engine's fonts resolved them (DrawingData.textFonts, runFonts).
interface DrawingFonts {
	readonly textFonts: readonly string[]
	readonly runFonts: ReadonlyMap<string, string>
}

// Where an object's id is looked up: a layout's table (each layout numbers its own) and the model laid out.
interface ObjectSource {
	readonly model: DocxModel
	readonly table: ObjectTable
	// The equations' run sizes as that layout sized them, by ref (sizeRecorder).
	readonly mathSizes: ReadonlyMap<number, number>
	readonly drawings: () => Promise<DocxDrawings>
}

// Records the run size of each equation a layout lays out in `mathSizes` (the renderer sizes MathML with it); sizes
// nothing itself.
function sizeRecorder(mathSizes: Map<number, number>): ObjectSizer {
	return {
		size(object) {
			if (object.kind === ObjectKind.MATH) mathSizes.set(ref(object.part.index, object.item), object.fontSize)

			return undefined
		}
	}
}

function drawingData(list: DrawingList, transfer: ArrayBuffer[], fonts?: DrawingFonts): DrawingData {
	const data: DrawingData =
		fonts === undefined ? drawingDataOf(list) : { ...drawingDataOf(list), textFonts: fonts.textFonts, runFonts: fonts.runFonts }

	for (const array of [
		data.commands,
		data.coords,
		data.itemFloats,
		data.itemInts,
		...(data.itemClips === undefined ? [] : [data.itemClips]),
		...(data.itemEffects === undefined ? [] : [data.itemEffects])
	]) {
		const buffer = bufferOf(array)

		if (buffer !== undefined) transfer.push(buffer)
	}

	return data
}

// Formatting changes (property revisions other than a section's): what puts balloons in All Markup.
function formattingChanges(kinds: Int32Array): number {
	let count = 0

	for (const kind of kinds) {
		const property = kind >= Revision.RunProperties && kind <= Revision.Numbering && kind !== Revision.SectionProperties

		if (property || kind === Revision.CellMerge) count++
	}

	return count
}

// Records what the layout realm registered so a renderer in another realm can register the same aliases.
function replayingHost(inner: FontHost, sink: (face: DocxFontFace) => void): FontHost {
	return {
		async addBytes(face: FontFaceDescriptor, data: Uint8Array): Promise<boolean> {
			// `data` is only lent for the call: copy before the platform's async load.
			const copy = data.slice()
			const ok = await inner.addBytes(face, data)

			if (ok) sink({ kind: "bytes", face, bytes: copy })

			return ok
		},
		async addLocal(face: FontFaceDescriptor, name: string): Promise<boolean> {
			const ok = await inner.addLocal(face, name)

			if (ok) sink({ kind: "local", face, name })

			return ok
		},
		remove(family: string): void {
			inner.remove(family)
		}
	}
}

export class DocxEngine implements DocxSessionApi {
	private readonly source: ByteSource
	private readonly services: DocxEngineServices
	private readonly emit: DocxEmit
	private readonly view: RevisionView
	// Show Markup's filter (undefined: everything shown).
	private readonly markupFilter: DocxMarkupFilter | undefined
	private readonly signal = { aborted: false }
	private model: DocxModel | undefined = undefined
	private layout: DocumentLayout | undefined = undefined
	private fonts: FontManager | undefined = undefined
	private drawings: Promise<DocxDrawings> | undefined = undefined
	private bookmarks: Map<string, { part: number; item: number }> | undefined = undefined
	private readonly retain: boolean
	private readonly format: "docx" | "odt"
	private readonly chartText: DocxOpenOptions["chartText"]
	private gate: readonly DocxGateReason[] | undefined
	// The zip directory and content types: images are read from them after the model is gone.
	private pkg: { readonly opc: OpcPackage; readonly contentTypes: ContentTypes } | undefined = undefined
	private pages: readonly PageDisplayList[] = []
	// A released viewer's pages, as find reads them: their lines' text ranges and their paragraphs' text, the rest
	// of each display list (geometry, fragments, objects) dropped with the layout.
	private findable: readonly FindablePage[] | undefined = undefined
	// Keeps each page's matches for the open query: searching again as pages stream in scans only the new ones.
	private readonly finder = new DocxFinder()
	private mainPartBytes: number | undefined = undefined
	// Objects the shipped pages show; prepared before the model is released.
	private readonly objectIds = new Set<number>()
	// A viewer's objects, each built once (asked for or prepared by the release) and kept past the model.
	private objectCache: DocxObjectCache | undefined = undefined
	private bookmarkLocations: Map<string, DocxLocation> | undefined = undefined
	// Held with the model, for PDF export (pdfSource).
	private resolver: PropertyResolver | undefined = undefined
	private store: PropsStore | undefined = undefined
	// An editor's edits the layout lays out (pdfSource lays them out again in the Final view).
	private layoutEdits: EngineEdits | undefined = undefined
	private annotationCache: DocxAnnotations | undefined = undefined
	private readonly mathSizes = new Map<number, number>()
	private readonly pendingFaces: DocxFontFace[] = []
	// Embedded-font failures of `fonts` already logged.
	private loggedFontFailures = 0
	private readonly links: DocxLinkTarget[] = []
	private readonly linkKeys = new Map<string, number>()
	// Per part (an edit's overlay part goes with it), by paragraph item, for the text they were placed in (a
	// paragraph's text differs per page with its PAGE fields).
	private paragraphLinkCache = new WeakMap<StoryPart, Map<number, { readonly text: string; readonly ranges: readonly LinkRange[] }>>()
	private shippedPages = 0
	private shippedStyles = 0
	private shippedDecorations = 0
	private shippedLinks = 0
	// Runs' Word text effects, as the styles index them, and how much of each table was sent.
	private readonly textEffects = new TextEffectTables()
	private readonly shippedTextPaints = [0, 0, 0]
	private shippedPageColor = ""

	// The model the layout reads when editing (overlay parts of edited blocks included).
	private layoutModel: DocxModel | undefined = undefined
	private readonly editing: DocxEngineEditing | undefined

	constructor(
		source: ByteSource,
		services: DocxEngineServices,
		emit: DocxEmit,
		options: DocxEngineOptions = {},
		editing?: DocxEngineEditing
	) {
		this.gate = options.gate
		this.source = source
		this.services = services
		this.emit = emit
		this.view =
			options.view === "original" ? RevisionView.Original : options.view === "markup" ? RevisionView.Markup : RevisionView.Final
		this.markupFilter = parseDocxMarkupFilter(options.markupFilter)
		this.retain = options.retain === true || editing !== undefined
		this.objectCache = this.retain ? undefined : new DocxObjectCache()
		this.format = options.format ?? "docx"
		this.chartText = options.chartText
		this.editing = editing
	}

	get closed(): boolean {
		return this.signal.aborted
	}

	// Opens and lays out the whole document; resolves when done, failed or closed. Never throws.
	async run(): Promise<void> {
		try {
			await this.open()
		} catch (error) {
			if (this.closed) return

			this.fail(isDocumentError(error) ? "malformed" : "failed", messageOf(error))
		}
	}

	private fail(reason: DocxErrorReason, message: string): void {
		this.emit(
			{ type: "error", reason, message, ...(this.mainPartBytes === undefined ? {} : { mainPartBytes: this.mainPartBytes }) },
			[]
		)
		this.close()
	}

	private async open(): Promise<void> {
		// Inflating, parsing and building the model in slices: no long task on a UI thread. Closing the engine
		// stops the open at the next slice.
		const slicing = new SliceClock({
			pause: async () => {
				await this.services.yield()

				if (this.closed) throw new Error("Closed")
			},
			sliceMs: this.services.sliceMs ?? 12,
			now: this.services.now ?? Date.now
		})
		const odt = this.format === "odt" ? await openOdt(this.source, slicing, this.services) : undefined
		const opened = odt ?? (await openDocxPackage(this.source, { slicing }))

		if (this.closed) return

		if (odt !== undefined && !odt.ok && odt.reason === "encrypted") {
			this.fail(odt.readable === true ? "needsPassword" : "unsupportedEncryption", odt.message)

			return
		}

		if (!opened.ok) {
			if (opened.reason === "encrypted") {
				const verdict = await encryptedPackageVerdict(this.source)

				if (this.closed) return

				this.fail(
					verdict === "needsPassword"
						? "needsPassword"
						: verdict === "rightsManaged"
							? "rightsManaged"
							: verdict === "unsupported"
								? "unsupportedEncryption"
								: "damagedEncryption",
					opened.message
				)
			} else {
				this.fail(opened.reason, opened.message)
			}

			return
		}

		const pkg = opened.package

		if (odt?.ok === true) this.gate = withGate([...(this.gate ?? [])], odt.gate)

		this.pkg = { opc: pkg.opc, contentTypes: pkg.contentTypes }
		this.mainPartBytes = pkg.opc.entry(pkg.mainPart)?.uncompressedSize ?? 0

		const model = await buildDocxModel(pkg, { slicing })

		if (this.closed) return

		this.model = model

		const store = new PropsStore()
		const stylesXml = await optionalXml(pkg, "styles", slicing)
		const styles = stylesXml === undefined ? undefined : parseStyles(stylesXml, store)
		const numberingXml = await optionalXml(pkg, "numbering", slicing)
		const numbering = numberingXml === undefined ? undefined : parseNumbering(numberingXml, store, styles)
		// A save reads both again and fails on a part that does not parse: the document is view-only.
		const unreadable =
			(stylesXml === undefined && pkg.part("styles") !== undefined) ||
			(numberingXml === undefined && pkg.part("numbering") !== undefined)
		const themeXml = await optionalXml(pkg, "theme", slicing)
		const theme = themeXml === undefined ? undefined : parseTheme(themeXml)
		const fontTablePart = pkg.part("fontTable")
		const fontTable = await optionalXml(pkg, "fontTable", slicing)

		if (this.closed) return

		const services = this.services
		const host = services.replayFonts ? replayingHost(services.fontHost, face => this.pendingFaces.push(face)) : services.fontHost
		const fonts = new FontManager(host, services.fontAssets)

		this.fonts = fonts

		if (fontTable !== undefined && fontTablePart !== undefined) {
			const declarations = readDocxFontTable(fontTable)

			fonts.declare(declarations)
			declareDocxEmbeddedFonts(fonts, pkg.opc, fontTablePart, declarations)
		}

		const resolver = new PropertyResolver({ styles, numbering, theme, settings: styleSettings(model.settings) })

		this.resolver = resolver
		this.store = store
		const body = model.body === undefined ? undefined : model.partOf(model.body)
		let breaks = 0

		if (body !== undefined) for (const kind of body.kinds) if (kind === Item.LastRenderedPageBreak) breaks++

		const firstSection = model.sections[0]
		const section =
			body === undefined || firstSection === undefined || firstSection.sectPr < 0
				? undefined
				: resolver.section(store.section(body.document, firstSection.sectPr))
		// Twips to px (1440 per inch, 96 px per inch); Word's Letter default without a section.
		const pageWidth = section === undefined ? 816 : section.pageWidth / 15
		const pageHeight = section === undefined ? 1056 : section.pageHeight / 15

		this.emit(
			{
				type: "opened",
				info: {
					variant: pkg.facts.variant,
					// An ODT's project is its Basic or script libraries, which its translation leaves out.
					project: odt?.ok === true ? odt.macros : pkg.facts.project,
					gate: withGate(gateReasons(pkg.facts, model, styles, numbering, { malformed: unreadable }), this.gate),
					estimatedPages: breaks + 1,
					pageWidth: pageWidth > 0 && Number.isFinite(pageWidth) ? pageWidth : 816,
					pageHeight: pageHeight > 0 && Number.isFinite(pageHeight) ? pageHeight : 1056,
					mainPartBytes: this.mainPartBytes,
					comments: model.comments.length,
					revisions: model.parts.reduce((sum, part) => sum + part.revisions.count, 0),
					formatting: model.parts.reduce((sum, part) => sum + formattingChanges(part.revisions.kind), 0)
				}
			},
			[]
		)

		const prepared = this.editing?.prepare(model)

		this.layoutModel = prepared?.model
		this.layoutEdits = prepared?.edits

		const layout = layoutDocument(prepared?.model ?? model, resolver, fonts, services.measurer, {
			store,
			sizer: sizeRecorder(this.mathSizes),
			view: this.view,
			...(this.markupFilter === undefined ? {} : { marks: this.markupFilter }),
			signal: this.signal,
			sliceMs: services.sliceMs ?? 12,
			yield: services.yield,
			...(services.now === undefined ? {} : { now: services.now }),
			...(services.hyphenation === undefined ? {} : { hyphenation: services.hyphenation }),
			...(prepared === undefined ? { mapParagraph: linkMapParagraph(this.view) } : { edits: prepared.edits, recordMaps: true })
		})

		this.layout = layout
		this.pages = layout.pages
		this.editing?.opened({
			pkg,
			model,
			layoutModel: prepared?.model ?? model,
			layout,
			store,
			styles,
			numbering,
			unreadable,
			resolver
		})

		const unsubscribe = layout.subscribe(event => {
			// The final batch goes out once, below, with the pages laid out again for page count fields.
			if (!this.closed && !event.final) this.ship(false)
		})

		try {
			await layout.done
		} finally {
			unsubscribe()
		}

		if (this.closed || layout.cancelled) return

		// Pages laid out again for page count fields replace what was sent.
		const dirty = [...layout.dirty].filter(index => index < this.shippedPages)

		this.ship(true, dirty)

		if (!this.retain) await this.release()
	}

	// Editing: sends pages laid out again (and any new ones); a layout with fewer pages than were sent says
	// so in pageCount.
	shipPages(replace: readonly number[], final = false): void {
		const layout = this.layout

		if (layout === undefined || this.closed) return

		this.shippedPages = Math.min(this.shippedPages, layout.pages.length)
		this.ship(
			final,
			replace.filter(index => index < this.shippedPages)
		)
	}

	private ship(final: boolean, replace: readonly number[] = []): void {
		const layout = this.layout

		if (layout === undefined) return

		const pages: DocxPageData[] = []
		const transfer: ArrayBuffer[] = []

		for (const index of replace) {
			const page = layout.pages[index]

			if (page !== undefined) pages.push(this.pageData(page, transfer))
		}

		for (; this.shippedPages < layout.pages.length; this.shippedPages++) {
			const page = layout.pages[this.shippedPages]

			if (page !== undefined) pages.push(this.pageData(page, transfer))
		}

		const pageColor = layout.pageColor()

		// A page colour edit is shipped with the pages it lays out again, or alone.
		if (pages.length === 0 && !final && pageColor === this.shippedPageColor) return

		this.shippedPageColor = pageColor
		this.flushFaces()

		const styles = this.newStyles(layout)
		const decorations = layout.decorations.slice(this.shippedDecorations)

		this.shippedDecorations = layout.decorations.length

		const links = this.links.slice(this.shippedLinks)

		this.shippedLinks = this.links.length

		const textPaints = this.newTextPaints()

		this.emit(
			{
				type: "pages",
				pages,
				styles,
				decorations,
				links,
				...(textPaints === undefined ? {} : { textPaints }),
				pageColor,
				final: final && layout.final,
				pageCount: layout.pages.length
			},
			transfer
		)
	}

	// Sends the faces registered since the last call, and logs the embedded faces refused since (both follow a prepare).
	private flushFaces(): void {
		if (this.fonts !== undefined) this.loggedFontFailures = logEmbeddedFontFailures(this.fonts.failures(), this.loggedFontFailures)

		if (this.pendingFaces.length === 0) return

		const faces = this.pendingFaces.splice(0)
		const transfer: ArrayBuffer[] = []

		for (const face of faces) {
			if (face.kind === "bytes") {
				const buffer = bufferOf(face.bytes)

				if (buffer !== undefined) transfer.push(buffer)
			}
		}

		this.emit({ type: "fonts", faces }, transfer)
	}

	// The text paint table entries added since the last call; undefined for none.
	private newTextPaints(): DocxTextPaints | undefined {
		const tables = this.textEffects
		const [paints = 0, strokes = 0, effects = 0] = this.shippedTextPaints

		if (paints === tables.paints.length && strokes === tables.strokes.length && effects === tables.textEffects.length) return undefined

		this.shippedTextPaints[0] = tables.paints.length
		this.shippedTextPaints[1] = tables.strokes.length
		this.shippedTextPaints[2] = tables.textEffects.length

		return {
			paints: tables.paints.slice(paints),
			strokes: tables.strokes.slice(strokes),
			textEffects: tables.textEffects.slice(effects)
		}
	}

	private newStyles(layout: DocumentLayout): DocxTextStyle[] {
		const table = layout.styles
		const info = layout.styleInfo
		const measurer = this.services.measurer
		const out: DocxTextStyle[] = []

		for (let id = this.shippedStyles; id < table.count; id++) {
			const style = table.get(id)
			const font = cssFont(style.font, style.size)
			const extents = measurer.fontExtents(font)
			const color = info[id]?.color
			const effect = info[id]?.effect
			const emphasis = info[id]?.emphasis
			const run = info[id]?.run

			out.push({
				font,
				smallCapsFont: cssFont(style.font, style.size * SMALL_CAPS_SCALE),
				color: color !== undefined && COLOR.test(color) ? color : "",
				kerning: style.kerning ?? true,
				letterSpacing: table.letterSpacing[id] ?? 0,
				scaleX: table.scaleX[id] ?? 1,
				shift: table.shift[id] ?? 0,
				ascent: extents.ascent,
				descent: extents.descent,
				revision: info[id]?.revision ?? 0,
				author: info[id]?.author ?? 0,
				...(run?.vanish === true || run?.specVanish === true ? { hidden: true as const } : {}),
				...(effect === undefined || effect === 0 ? {} : { effect }),
				...(emphasis === undefined || emphasis === 0 ? {} : { emphasis }),
				...this.textEffects.fields(run?.textEffects)
			})
		}

		this.shippedStyles = table.count

		return out
	}

	private linkIndex(target: DocxLinkTarget): number {
		const key =
			target.kind === "external" ? `e${target.href}\u0000${target.tooltip ?? ""}` : `i${target.anchor}\u0000${target.tooltip ?? ""}`
		let index = this.linkKeys.get(key)

		if (index === undefined) {
			index = this.links.length
			this.links.push(target)
			this.linkKeys.set(key, index)
		}

		return index
	}

	private sourceLinks(page: PageDisplayList, source: number): readonly LinkRange[] {
		const model = this.layoutModel ?? this.model
		const at = source * SOURCE_INTS
		const story = page.sourceInts[at + SourceInt.STORY] ?? -1
		const sourcePart = page.sourceParts[source] ?? -1
		const item = page.sourceInts[at + SourceInt.ITEM] ?? -1
		const text = page.sourceTexts[source] ?? ""

		if (model === undefined || story < 0 || item < 0) return NO_LINKS

		// The paragraph's own part (an edited one is laid out from its overlay part), else its story's.
		const partIndex = sourcePart >= 0 ? sourcePart : (model.stories[story]?.part ?? -1)
		const part = model.parts[partIndex]

		if (part === undefined || part.kinds[item] !== Item.Paragraph) return NO_LINKS

		let byItem = this.paragraphLinkCache.get(part)

		if (byItem === undefined) {
			byItem = new Map()
			this.paragraphLinkCache.set(part, byItem)
		}

		const cached = byItem.get(item)

		if (cached !== undefined && cached.text === text) return cached.ranges

		const found = paragraphLinks(part, item, text, this.view, sourceLinkMap(page, source))
		const ranges = found.length === 0 ? NO_LINKS : found

		byItem.set(item, { text, ranges })

		return ranges
	}

	// The page's objects (pageObjects()) with each one's kind and the turn it is drawn through.
	private inlineObjects(page: PageDisplayList): {
		count: number
		floats: Float32Array
		ints: Int32Array
		kinds: Uint8Array
		turns: Int32Array | undefined
	} {
		const table = this.layout?.objects
		const { count, floats, ints, lines } = pageObjects(page, table)
		const kinds = new Uint8Array(count)

		for (let o = 0; o < count; o++) this.objectIds.add(ints[o * OBJECT_INTS] ?? -1)

		for (let o = 0; o < count; o++) kinds[o] = table?.kinds[ints[o * OBJECT_INTS] ?? -1] ?? 0

		return {
			count,
			floats,
			ints,
			kinds,
			turns: objectTurnsOf(page.turnCount, page.turnInts, page.text.lineCount, page.objectCount, lines)
		}
	}

	private pageData(page: PageDisplayList, transfer: ArrayBuffer[]): DocxPageData {
		if (!page.resident) return evictedData(page)

		const objects = this.inlineObjects(page)

		const linkInts: number[] = []

		for (let source = 0; source < page.sourceCount; source++) {
			const ranges = this.sourceLinks(page, source)

			for (const range of ranges) linkInts.push(source, range.start, range.end, this.linkIndex(range.target))
		}

		const text = page.text
		// Copies, transferred, unless the renderer shares this realm: the layout keeps its pages (anchors, page count
		// re-layout). An engine in the renderer's realm hands over the page's own arrays, one copy of every page in
		// memory: the layout never writes a page's arrays once it is laid out (a page laid out again is a new one), the
		// renderer only reads them, and nothing is transferred (that would empty the layout's).
		const copy = this.services.rendererRealm !== true
		const floats = (array: Float32Array): Float32Array => (copy ? array.slice() : array)
		const ints = (array: Int32Array): Int32Array => (copy ? array.slice() : array)
		const data: DocxPageData = {
			index: page.index,
			number: page.number,
			numberText: page.numberText,
			section: page.section,
			width: page.width,
			height: page.height,
			lineCount: text.lineCount,
			fragmentCount: text.fragmentCount,
			decorationCount: text.decorationCount,
			lineFloats: floats(text.lineFloats),
			lineInts: ints(text.lineInts),
			fragmentFloats: floats(text.fragmentFloats),
			fragmentInts: ints(text.fragmentInts),
			decorationFloats: floats(text.decorationFloats),
			decorationInts: ints(text.decorationInts),
			graphicCount: page.graphicCount,
			graphicFloats: floats(page.graphicFloats),
			graphicInts: ints(page.graphicInts),
			objectCount: objects.count,
			objectFloats: objects.floats,
			objectInts: objects.ints,
			objectKinds: objects.kinds,
			sourceCount: page.sourceCount,
			sourceInts: ints(page.sourceInts),
			sourceTexts: page.sourceTexts,
			...(page.sourceOwners.some(owner => owner >= 0) ? { sourceOwners: ints(page.sourceOwners) } : {}),
			...(page.marked ? { sourceMarks: floats(page.sourceMarks) } : {}),
			linkCount: linkInts.length / LINK_INTS,
			linkInts: Int32Array.from(linkInts),
			...(objects.turns === undefined
				? {}
				: {
						turnCount: page.turnCount,
						turnFloats: floats(page.turnFloats),
						turnInts: ints(page.turnInts),
						objectTurns: objects.turns
					})
		}

		if (!copy) return data

		for (const array of [
			data.lineFloats,
			data.lineInts,
			data.fragmentFloats,
			data.fragmentInts,
			data.decorationFloats,
			data.decorationInts,
			data.graphicFloats,
			data.graphicInts,
			data.objectFloats,
			data.objectInts,
			data.objectKinds,
			data.sourceInts,
			data.sourceOwners,
			data.sourceMarks,
			data.linkInts,
			data.turnFloats,
			data.turnInts,
			data.objectTurns
		]) {
			if (array === undefined) continue

			const buffer = bufferOf(array)

			if (buffer !== undefined && buffer.byteLength > 0) transfer.push(buffer)
		}

		return data
	}

	// The fonts a drawing's text draws in, resolved like page text (an internal alias and a generic family, never the
	// document's family name): the family list for each positioned text (metafile text), and runFonts by typeface for
	// body runs and bullet characters.
	private async drawingFonts(list: DrawingList): Promise<DrawingFonts | undefined> {
		const fonts = this.fonts
		// Every typeface and style the text draws in: positioned and block text, body runs and bullet characters.
		const requests: FontRequest[] = textFaces(list.texts).map(face => ({
			family: face.font,
			bold: face.bold,
			italic: face.italic,
			slot: "ascii"
		}))

		if (fonts === undefined || requests.length === 0) return undefined

		try {
			await fonts.prepare(requests)
		} catch {
			return undefined
		}

		if (this.fonts !== fonts) return undefined

		this.flushFaces()

		const familyOf = (request: FontRequest): string => {
			const resolved = fonts.resolve(request)

			return resolved.family === null ? resolved.generic : `"${resolved.family}", ${resolved.generic}`
		}
		// A typeface's family list, from the first style it is drawn in (a family's styles share one alias).
		const runFonts = new Map<string, string>()

		for (const request of requests) if (!runFonts.has(request.family)) runFonts.set(request.family, familyOf(request))

		return {
			textFonts: list.texts.map(text =>
				text.kind === "glyphs" || text.kind === "block"
					? familyOf({ family: text.run.font, bold: text.run.bold, italic: text.run.italic, slot: "ascii" })
					: ""
			),
			runFonts
		}
	}

	private openDrawings(model: DocxModel): Promise<DocxDrawings> {
		return DocxDrawings.open(model, this.chartText === undefined ? {} : { chartText: this.chartText })
	}

	// The live model and the layout shown.
	private shownObjects(): ObjectSource | undefined {
		const model = this.layoutModel ?? this.model
		const table = this.layout?.objects

		return model === undefined || table === undefined
			? undefined
			: { model, table, mathSizes: this.mathSizes, drawings: () => (this.drawings ??= this.openDrawings(model)) }
	}

	// One object as the renderer draws it.
	private async objectData(id: number, transfer: ArrayBuffer[], source = this.shownObjects()): Promise<DocxObjectData> {
		if (source === undefined) return { kind: "placeholder", id, reason: "closed" }

		const { model, table } = source
		const kind = table.kinds[id]
		const index = table.indices[id] ?? -1

		if (kind === ObjectKind.SEPARATOR || kind === ObjectKind.CONTINUATION_SEPARATOR) return { kind: "separator", id }
		if (kind === ObjectKind.CHECKBOX) return { kind: "checkbox", id, checked: index === 1 }

		if (kind === ObjectKind.PICTURE_BULLET) {
			const bullet = table.bullets.get(id)
			const result = bullet === undefined ? undefined : await (await source.drawings()).pictureBullet(bullet)

			if (result === undefined || result.kind !== "drawing") return { kind: "placeholder", id, reason: result?.reason ?? "missing" }

			return {
				kind: "drawing",
				id,
				drawing: drawingData(result.list, transfer, await this.drawingFonts(result.list)),
				...(result.approximated === undefined ? {} : { approximated: result.approximated })
			}
		}

		if (kind === ObjectKind.MATH) {
			const part = table.parts[id] ?? -1
			const item = table.items[id] ?? -1
			const node = model.parts[part]?.node(item) ?? -1
			const tree = node < 0 ? undefined : (await source.drawings()).math(part, node, index, table.equationMarks(id))

			return tree === undefined
				? { kind: "placeholder", id, reason: "math" }
				: { kind: "math", id, tree, fontSize: source.mathSizes.get(ref(part, item)) ?? 14.667 }
		}

		if (kind === ObjectKind.DRAWING || kind === ObjectKind.VML) {
			const drawings = await source.drawings()
			const drawingInfo = kind === ObjectKind.DRAWING ? model.drawings[index] : undefined
			const vmlInfo = kind === ObjectKind.VML ? model.vml[index] : undefined
			const result =
				drawingInfo !== undefined
					? await drawings.drawing(drawingInfo)
					: vmlInfo !== undefined
						? await drawings.vmlDrawing(vmlInfo)
						: ({ kind: "placeholder", reason: "missing" } as const)

			if (result.kind !== "drawing") return { kind: "placeholder", id, reason: result.reason }

			const reader = model.parts[drawingInfo?.part ?? vmlInfo?.part ?? -1]?.reader
			const alt =
				reader === undefined
					? ""
					: drawingInfo !== undefined
						? drawingAltText(reader, drawingInfo.docPr)
						: vmlAltText(reader, vmlInfo?.shape ?? -1)

			// The drawing's own approximations, then its text box's warp, which layout draws.
			const boxWarp = kind === ObjectKind.DRAWING ? table.warpApproximation(id) : undefined
			const approximated = [
				...("approximated" in result && result.approximated !== undefined ? result.approximated : []),
				...(boxWarp === undefined ? [] : [boxWarp])
			]

			return {
				kind: "drawing",
				id,
				drawing: drawingData(result.list, transfer, await this.drawingFonts(result.list)),
				...(alt === "" ? {} : { alt }),
				...("effects" in result && result.effects !== undefined ? { effects: result.effects } : {}),
				...("lostEffects" in result && result.lostEffects !== undefined ? { lostEffects: result.lostEffects } : {}),
				...(approximated.length === 0 ? {} : { approximated })
			}
		}

		return { kind: "placeholder", id, reason: "unsupported" }
	}

	async objects(ids: readonly number[], transfer: ArrayBuffer[] = []): Promise<readonly DocxObjectData[]> {
		if (this.closed) return []

		const cache = this.objectCache
		const out: DocxObjectData[] = []

		for (const id of ids) {
			if (cache === undefined) {
				out.push(await this.objectData(id, transfer))

				continue
			}

			if (this.layout === undefined && !cache.has(id)) {
				out.push({ kind: "placeholder", id, reason: this.closed ? "closed" : "missing" })

				continue
			}

			// Kept objects are cloned by the message, never transferred: the cache still needs them.
			out.push(await cache.answer(id, () => this.objectData(id, [])))
		}

		return this.closed ? [] : out
	}

	// The objects of a layout apart from the one shown: never the kept ones.
	private async objectsOf(source: ObjectSource, ids: readonly number[]): Promise<readonly DocxObjectData[]> {
		const out: DocxObjectData[] = []

		for (const id of ids) {
			if (this.closed) return []

			out.push(await this.objectData(id, [], source))
		}

		return this.closed ? [] : out
	}

	async media(partName: string): Promise<DocxMedia | null> {
		const pkg = this.pkg

		if (pkg === undefined || this.closed) return null

		return packageMedia(pkg, this.layoutModel?.pendingMedia, partName)
	}

	async find(query: string, options: DocxFindOptions = {}): Promise<Int32Array> {
		if (this.closed) return new Int32Array(0)

		return Promise.resolve(this.finder.find(this.findablePages(), query, options))
	}

	private *findablePages(): Iterable<FindablePage> {
		if (this.findable !== undefined) {
			yield* this.findable

			return
		}

		// An editor's evicted pages are laid out again for it, a few at a time.
		for (const page of this.layout?.shownPages() ?? this.pages) yield findableOf(page)
	}

	// Kept answers are cloned by the message, never transferred.
	async annotations(): Promise<DocxAnnotations | null> {
		await this.layout?.done.catch(() => undefined)

		if (this.closed) return null

		if (this.annotationCache === undefined && this.model !== undefined && this.layout?.final === true) {
			this.annotationCache = collectAnnotations(this.model, [...this.layout.shownPages()], this.view, this.layout.styles)
		}

		return this.annotationCache ?? null
	}

	// Where every laid-out paragraph starts: "part:paragraph" -> its first line. On an editor's evicted page only the
	// page is known (y NaN): bookmarkLocation lays it out again when one of them is asked for.
	private paragraphStarts(model: DocxModel): Map<string, DocxLocation> {
		const out = new Map<string, DocxLocation>()

		for (const page of this.pages) {
			if (!page.resident) {
				for (let source = 0; source < page.sourceCount; source++) {
					const key = startKey(model, page, source)

					if (key !== undefined && !out.has(key)) out.set(key, { page: page.index, y: Number.NaN })
				}

				continue
			}

			const text = page.text

			for (let line = 0; line < text.lineCount; line++) {
				const key = startKey(model, page, text.lineInts[line * LINE_INTS + LineInt.SOURCE] ?? -1)

				if (key !== undefined && !out.has(key)) out.set(key, { page: page.index, y: text.lineFloats[line * LINE_FLOATS] ?? 0 })
			}
		}

		return out
	}

	private bookmarkLocation(model: DocxModel, anchor: string, starts: Map<string, DocxLocation>): DocxLocation | null {
		this.bookmarks ??= bookmarkIndex(model)

		const target = bookmarkNamed(this.bookmarks, anchor)
		const part = target === undefined ? undefined : model.parts[target.part]

		if (target === undefined || part === undefined) return null

		// Pages still to come may show the paragraph nearest to a bookmark between blocks.
		const laidOut = this.layout?.final === true ? (item: number): boolean => starts.has(`${target.part}:${item}`) : undefined
		const key = `${target.part}:${bookmarkParagraph(part, target.item, laidOut)}`
		const found = starts.get(key)

		if (found === undefined || !Number.isNaN(found.y)) return found ?? null

		// On an evicted page: its first line there.
		const page = this.layout?.peek(found.page)
		const text = page?.text
		let y = 0

		for (let line = 0; page !== undefined && text !== undefined && line < text.lineCount; line++) {
			if (startKey(model, page, text.lineInts[line * LINE_INTS + LineInt.SOURCE] ?? -1) !== key) continue

			y = text.lineFloats[line * LINE_FLOATS] ?? 0

			break
		}

		const located = { page: found.page, y }

		starts.set(key, located)

		return located
	}

	async locate(anchor: string): Promise<DocxLocation | null> {
		if (anchor === "_top") return this.closed ? null : { page: 0, y: 0 }

		const kept = this.bookmarkLocations

		if (kept !== undefined) return this.closed ? null : (bookmarkNamed(kept, anchor) ?? null)

		const model = this.model
		const layout = this.layout

		if (model === undefined || layout === undefined || this.closed) return null

		const now = this.bookmarkLocation(model, anchor, this.paragraphStarts(model))

		if (now !== null || layout.final) return now

		await layout.done.catch(() => undefined)

		if (this.bookmarkLocations !== undefined) return this.closed ? null : (bookmarkNamed(this.bookmarkLocations, anchor) ?? null)

		return this.closed || this.model === undefined ? null : this.bookmarkLocation(this.model, anchor, this.paragraphStarts(this.model))
	}

	// After the last page: prepares every bookmark and object the pages can ask for, then drops the model,
	// its XML and the worker's font faces. What remains is what find reads of the pages, the zip directory (images) and
	// those prepared answers. Bookmarks and annotations are ready before the first yield; objects asked for
	// meanwhile are built on demand into the same cache, so none waits for the rest or is built twice.
	private async release(): Promise<void> {
		const model = this.model
		const cache = this.objectCache

		if (model === undefined || cache === undefined) return

		const starts = this.paragraphStarts(model)
		const bookmarks = new Map<string, DocxLocation>()

		this.bookmarks ??= bookmarkIndex(model)

		for (const name of this.bookmarks.keys()) {
			const location = this.bookmarkLocation(model, name, starts)

			if (location !== null) bookmarks.set(name, location)
		}

		this.bookmarkLocations = bookmarks
		this.annotationCache ??= collectAnnotations(model, this.pages, this.view, this.layout?.styles)

		const services = this.services
		let slice = (services.now ?? Date.now)()

		for (const id of this.objectIds) {
			await cache.prepare(id, () => this.objectData(id, []))

			if (this.closed) return

			const now = (services.now ?? Date.now)()

			if (now - slice > (services.sliceMs ?? 12)) {
				await services.yield()

				if (this.closed) return

				slice = (services.now ?? Date.now)()
			}
		}

		// A worker's faces only served measuring; an in-thread engine's are the page's own, drawn until close.
		if (this.services.replayFonts) {
			this.fonts?.dispose()
			this.fonts = undefined
		}

		this.findable = this.pages.map(findableOf)
		this.pages = []
		this.layout = undefined
		this.model = undefined
		this.resolver = undefined
		this.store = undefined
		this.layoutEdits = undefined
		this.drawings = undefined
		this.bookmarks = undefined
		this.paragraphLinkCache = new WeakMap()
		this.mathSizes.clear()
		this.objectIds.clear()
	}

	// What a PDF export reads (dom/docx/pdfSnapshot.ts): the document as laid out, while the model is held (a
	// retained engine, or a viewer's before its release), with what review mode `shown` marks (comments as notes,
	// change bars) where the document has any. Undefined before the layout starts or once closed.
	pdfSource(shown?: DocxMarkupInfo): DocxPdfLive | undefined {
		const model = this.layoutModel ?? this.model
		const { layout, fonts, resolver, store, pkg, view } = this

		if (
			this.closed ||
			pkg === undefined ||
			model === undefined ||
			layout === undefined ||
			fonts === undefined ||
			resolver === undefined ||
			store === undefined
		)
			return undefined

		return {
			model,
			layout,
			fonts,
			resolver,
			store,
			view,
			edits: this.layoutEdits,
			objects: ids => this.objects(ids),
			// The export reads the pictures as it paints their pages, and may outlive the engine and this layout: the
			// reader holds only the package and the editor's media store, never the engine or a model.
			media: mediaReader(pkg, this.layoutModel?.pendingMedia),
			...(markupReader(model, view, layout.styles, shown, this.markupFilter) ?? {})
		}
	}

	// pdfSource of the document (an editor's edits and styles as they are now) laid out again apart in view `view`, in
	// slices (`whole`: in one go), the pages on screen untouched. `marks`: the tracked changes the Markup view marks;
	// `maps`: the maps placing annotations needs are recorded. Undefined when `signal` aborted or the engine closed meanwhile.
	async pdfApartSource(options: {
		readonly view: RevisionView
		readonly signal?: DocxAbortSignal | undefined
		readonly marks?: RevisionMarks | undefined
		readonly maps?: boolean
		readonly whole?: boolean
	}): Promise<DocxPdfLive | undefined> {
		const live = this.pdfSource()

		if (live === undefined) return undefined

		const { view, signal, marks } = options
		const services = this.services
		// The editor's layout goes on with its own: each merge and each block left for later is handed out once, and parts
		// are released by the pages of the layout that asks.
		const frozen = this.layoutEdits?.frozen()
		const model = frozen?.model ?? live.model
		const edits = frozen?.edits
		// The editor gives its own other styles and lists in place.
		const resolver = new PropertyResolver(live.resolver)
		const mathSizes = new Map<number, number>()
		const stop = { aborted: false }
		const layout = layoutDocument(model, resolver, live.fonts, services.measurer, {
			store: live.store,
			sizer: sizeRecorder(mathSizes),
			view,
			...(marks === undefined ? {} : { marks }),
			...(options.maps === true ? { recordMaps: true } : { mapParagraph: linkMapParagraph(view) }),
			signal: stop,
			sliceMs: options.whole === true ? Infinity : (services.sliceMs ?? 12),
			yield: async () => {
				if (options.whole !== true) await services.yield()

				if (signal?.aborted === true || this.closed) stop.aborted = true
			},
			...(services.now === undefined ? {} : { now: services.now }),
			...(services.hyphenation === undefined ? {} : { hyphenation: services.hyphenation }),
			...(edits === undefined ? {} : { edits })
		})

		await layout.done

		if (layout.cancelled || signal?.aborted === true) return undefined

		let drawings: Promise<DocxDrawings> | undefined
		const source: ObjectSource = {
			model,
			table: layout.objects,
			mathSizes,
			drawings: () => (drawings ??= this.openDrawings(model))
		}

		return { ...live, model, layout, resolver, view, edits, objects: ids => this.objectsOf(source, ids) }
	}

	close(): void {
		if (this.signal.aborted) return

		this.signal.aborted = true
		this.layout?.cancel()
		this.fonts?.dispose()
		this.fonts = undefined
		this.layout = undefined
		this.model = undefined
		this.resolver = undefined
		this.store = undefined
		this.layoutEdits = undefined
		this.pkg = undefined
		this.pages = []
		this.findable = undefined
		this.finder.clear()
		this.drawings = undefined
		this.bookmarks = undefined
		this.objectCache = undefined
		this.bookmarkLocations = undefined
		this.annotationCache = undefined
		this.paragraphLinkCache = new WeakMap()
		this.mathSizes.clear()
		this.objectIds.clear()
		this.pendingFaces.length = 0
	}
}

const NO_FLOATS = new Float32Array(0)
const NO_INTS = new Int32Array(0)
const NO_KINDS = new Uint8Array(0)

// The markup review mode `shown` adds to a PDF (DocxPdfLive.markup), placed on the pages the snapshot reads: only
// where the document has comments or tracked changes the mode marks, as the snapshot keeps every page for it.
function markupReader(
	model: DocxModel,
	view: RevisionView,
	styles: StyleTable,
	shown: DocxMarkupInfo | undefined,
	filter: DocxMarkupFilter | undefined
): Pick<DocxPdfLive, "markup"> | undefined {
	if (shown === undefined) return undefined

	const want = {
		comments: shown.comments && model.comments.length > 0,
		bars: shown.changeBars && model.parts.some(part => part.revisions.count > 0)
	}

	if (!want.comments && !want.bars) return undefined

	return {
		markup: { kind: "pages", barColor: changeBarRgb(shown), read: pages => collectPdfMarkup(model, pages, view, want, styles, filter) }
	}
}

// The renderer's stand-in for an evicted page: where it goes and its size, nothing to draw (shared empty arrays, never
// transferred).
function evictedData(page: PageDisplayList): DocxPageData {
	return {
		resident: false,
		index: page.index,
		number: page.number,
		numberText: page.numberText,
		section: page.section,
		width: page.width,
		height: page.height,
		lineCount: 0,
		fragmentCount: 0,
		decorationCount: 0,
		lineFloats: NO_FLOATS,
		lineInts: NO_INTS,
		fragmentFloats: NO_FLOATS,
		fragmentInts: NO_INTS,
		decorationFloats: NO_FLOATS,
		decorationInts: NO_INTS,
		graphicCount: 0,
		graphicFloats: NO_FLOATS,
		graphicInts: NO_INTS,
		objectCount: 0,
		objectFloats: NO_FLOATS,
		objectInts: NO_INTS,
		objectKinds: NO_KINDS,
		sourceCount: 0,
		sourceInts: NO_INTS,
		sourceTexts: [],
		linkCount: 0,
		linkInts: NO_INTS
	}
}

// "part:paragraph" of a page's source `source` (the key paragraphStarts records), undefined for none.
function startKey(model: DocxModel, page: PageDisplayList, source: number): string | undefined {
	if (source < 0) return undefined

	const at = source * SOURCE_INTS
	const story = model.stories[page.sourceInts[at + SourceInt.STORY] ?? -1]

	return story === undefined ? undefined : `${story.part}:${page.sourceInts[at + SourceInt.ITEM] ?? -1}`
}

interface MediaPackage {
	readonly opc: OpcPackage
	readonly contentTypes: ContentTypes
}

// packageMedia as a closure over only what it reads (built outside any scope holding an engine or a model, whose
// closures would share their context with it).
function mediaReader(pkg: MediaPackage, pending: DocxModel["pendingMedia"]): (partName: string) => Promise<DocxMedia | null> {
	return partName => packageMedia(pkg, pending, partName)
}

// A picture of `pkg` (or a new one the editor's store `pendingMedia` holds, not in the package yet), checked as one the
// pages may show.
async function packageMedia(pkg: MediaPackage, pendingMedia: DocxModel["pendingMedia"], partName: string): Promise<DocxMedia | null> {
	const pending = pkg.opc.entry(partName) !== undefined ? undefined : pendingMedia?.media(partName)

	if (pending !== undefined) {
		if (!viewable(pending.bytes, MAX_MEDIA_PIXELS)) return null

		return { bytes: pending.bytes.slice(), type: IMAGE_TYPES.has(pending.contentType) ? pending.contentType : "" }
	}

	const entry = pkg.opc.entry(partName)

	if (entry === undefined || entry.uncompressedSize > MAX_MEDIA_BYTES) return null

	try {
		const bytes = await pkg.opc.read(partName)
		const type = (pkg.contentTypes.typeOf(partName) ?? "").toLowerCase()

		if (!viewable(bytes, MAX_MEDIA_PIXELS)) return null

		return { bytes, type: IMAGE_TYPES.has(type) ? type : "" }
	} catch (error) {
		if (isDocumentError(error)) return null

		throw error
	}
}
