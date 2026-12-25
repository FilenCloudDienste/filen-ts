import { openDocxPackage, type DocxPackage } from "../../docx/package"
import { parseBackgroundColor } from "../../docx/props/parse"
import { PropsReader } from "../../docx/props/reader"
import { PAGE_MIN_TWIPS, PropertyResolver } from "../../docx/styles/resolve"
import { styleSettings } from "../../docx/styles/settings"
import { parseTheme } from "../../docx/theme/index"
import { nativeDeflate, nativeDeflateChunks } from "../../docx/write/zip"
import { OdfStyleResolver, readContentPrologue } from "../../odf/index"
import { OdfNs } from "../../odf/namespaces"
import { OdfStyleSheet } from "../../odf/styles"
import { boxAttributes } from "../../odp/write/emit/shape"
import {
	BytePieces,
	bytesSource,
	deflatesWell,
	memorySink,
	writeZip,
	type Relationships,
	type Slicing,
	type ZipPlanItem
} from "../../opc/index"
import { entryPictureSize, type PictureSize } from "../../opc/pictureSize"
import { StyleMapper } from "../../odt/styles"
import {
	AtomPool,
	ListIds,
	noteId,
	noteReference,
	flattenedNote,
	OdfEmitter,
	OdtWriteRefusal,
	StyleRegistry,
	WrittenNotes,
	type EmitContext,
	type TableStream
} from "../../odt/write/emit"
import { StyleChains } from "../../odt/write/meaning"
import { COLUMN_SEPARATOR } from "../../odt/write/writer"
import { RtfAborted, jobOf, turn, type RtfJob, type RtfTurns } from "../../rtf/turns"
import { decodeUtf8, encodeUtf8, escapeAttribute, escapeText, parseXml, type XmlDocument } from "../../xml/index"
import {
	isBookmark,
	isMark,
	LOWERED_NAMESPACES,
	LoweredIds,
	Lowering,
	MAX_TABLE_COLUMNS,
	type PartLinks,
	type Theme,
	type TocEvent
} from "./lower"
import { graphicAttributes, OdtDrawings, SHAPE_STYLE_NAME, type DrawingHost } from "./odtDrawings"
import { FORMULA_MEDIA_TYPE, formulaContent, replacementPath } from "./odtMath"
import { dataStyleMarkup, ODF_TOC_END, odfFieldMarkup, odfToc, odfTocStart, type OdfFieldSink } from "./odtFields"
import { convertLists, convertStyles, FontFaces, pt, StyleNames, type ConvertedLists } from "./odtStyles"
import { LossyCounts, TextConversionError, type TextRefusalReason } from "./report"
import { isOn, NUMBER_FORMATS } from "./shared"
import { docToDocx } from "./toDocx"

// A WordprocessingML document (.docx, .docm, .dotx, .dotm) as an OpenDocument text (ODF 1.3): each story lowered to
// what the ODF writer's emitter writes (lower.ts), the styles, lists and sections converted (odtStyles.ts), the blocks
// written by the emitter the ODT writer rewrites blocks with (core/odt/write/emit.ts), pictures and text boxes as
// frames, shapes, groups, charts and SmartArt as drawing shapes and chart objects (odtDrawings.ts), Office Math as
// formula objects (odtMath.ts), headers and footers
// in master pages. A block the emitter cannot write is written with its text and paragraph style only, and counted;
// nothing is dropped silently.

export interface ToOdtOptions {
	readonly turns?: RtfTurns | undefined
}

const NS = {
	office: "urn:oasis:names:tc:opendocument:xmlns:office:1.0",
	style: "urn:oasis:names:tc:opendocument:xmlns:style:1.0",
	text: "urn:oasis:names:tc:opendocument:xmlns:text:1.0",
	table: "urn:oasis:names:tc:opendocument:xmlns:table:1.0",
	draw: "urn:oasis:names:tc:opendocument:xmlns:drawing:1.0",
	fo: "urn:oasis:names:tc:opendocument:xmlns:xsl-fo-compatible:1.0",
	xlink: "http://www.w3.org/1999/xlink",
	dc: "http://purl.org/dc/elements/1.1/",
	meta: "urn:oasis:names:tc:opendocument:xmlns:meta:1.0",
	svg: "urn:oasis:names:tc:opendocument:xmlns:svg-compatible:1.0",
	config: "urn:oasis:names:tc:opendocument:xmlns:config:1.0",
	// Data styles (date and time fields), and the formula namespace a sequence's text:formula names (ODF 1.3 Part 3 §19.802).
	number: "urn:oasis:names:tc:opendocument:xmlns:datastyle:1.0",
	ooow: "http://openoffice.org/2004/writer",
	// LibreOffice's own hyphenation attributes, foreign ones (ODF 1.3 Part 1 §3.17).
	loext: OdfNs.loext
} as const
const ROOT_NAMESPACES = Object.entries(NS)
	.map(([prefix, uri]) => `xmlns:${prefix}="${uri}"`)
	.join(" ")
const MEDIA_TYPE = "application/vnd.oasis.opendocument.text"
const XML_DECLARATION = '<?xml version="1.0" encoding="UTF-8"?>'
// Blocks the emitter writes at once (a list stays one list within a run); a run that refuses is written block by block.
const RUN = 64

// Whether a body's block is an empty element that becomes no paragraph (a range's or bookmark's mark).
function isBare(document: XmlDocument, node: number): boolean {
	const local = document.localName(node)

	return local !== "p" && local !== "tbl" && document.firstChild(node) < 0
}
// A top-level table past so many rows is lowered and written that many rows at a time.
const STREAMED_ROWS = 256
// The most a conversion writes in all, charged per block and table row as it goes (so a hostile file is refused
// before its markup is held): within what our own reader opens (DEFAULT_ZIP_LIMITS, 512 MiB inflated) and what a
// browser worker holds, past 4 times the corpus' largest content.xml (Tariff's, 28 MB).
const WRITTEN_BUDGET = 192 * 1024 * 1024
// The most of a body this converts, refused before it is parsed: half again the corpus' largest (Tariff's
// document.xml, 131 MB); parsed and lowered it takes several times its size.
const SOURCE_BUDGET = 192 * 1024 * 1024
// The most one block's markup holds while it is written (UTF-16 units): its lowered form past 32 MiB is refused, and
// written it may grow several times (a space each becomes text:s).
const BLOCK_BUDGET = 16 * 1024 * 1024
// What lowering one run of blocks (or a notes, header or footer part) may make, held while it is written.
const LOWERED_BUDGET = 32 * 1024 * 1024
const IMAGE_TYPES: Readonly<Record<string, string>> = {
	png: "image/png",
	jpg: "image/jpeg",
	jpeg: "image/jpeg",
	gif: "image/gif",
	bmp: "image/bmp",
	tif: "image/tiff",
	tiff: "image/tiff",
	svg: "image/svg+xml",
	emf: "image/x-emf",
	wmf: "image/x-wmf",
	webp: "image/webp"
}
const EMU_PER_CM = 360_000
// LibreOffice's layout compatibility settings. A set it reads that misses one takes the value a document from before
// that setting would have (no external leading, the former line spacing, printer metrics), so every one is written:
// the values LibreOffice 7.5's Word import sets for a Word 2013 document (TabsRelativeToIndent false among them, as Word
// measures tab stops from the page margin), then what the document's own options change (below). Printing, the
// printer, the database, font embedding, saving and session ids are no layout and left out; protection is written
// when the source sets it.
const COMPATIBILITY_SETTINGS: readonly (readonly [name: string, type: string, value: string])[] = [
	["AddExternalLeading", "boolean", "true"],
	["AddFrameOffsets", "boolean", "false"],
	["AddParaLineSpacingToTableCells", "boolean", "true"],
	["AddParaSpacingToTableCells", "boolean", "true"],
	["AddParaTableSpacing", "boolean", "false"],
	["AddParaTableSpacingAtStart", "boolean", "true"],
	["AddVerticalFrameOffsets", "boolean", "true"],
	["AlignTabStopPosition", "boolean", "true"],
	["ApplyParagraphMarkFormatToNumbering", "boolean", "true"],
	["AutoFirstLineIndentDisregardLineSpace", "boolean", "true"],
	["BackgroundParaOverDrawings", "boolean", "true"],
	["CharacterCompressionType", "short", "0"],
	["ClipAsCharacterAnchoredWriterFlyFrames", "boolean", "false"],
	["ClippedPictures", "boolean", "true"],
	["CollapseEmptyCellPara", "boolean", "true"],
	["ConsiderTextWrapOnObjPos", "boolean", "true"],
	["ContinuousEndnotes", "boolean", "false"],
	["DisableOffPagePositioning", "boolean", "true"],
	["DoNotCaptureDrawObjsOnPage", "boolean", "false"],
	["DoNotJustifyLinesWithManualBreak", "boolean", "false"],
	["DoNotResetParaAttrsForNumFont", "boolean", "false"],
	["DropCapPunctuation", "boolean", "true"],
	["EmptyDbFieldHidesPara", "boolean", "true"],
	["FloattableNomargins", "boolean", "true"],
	["FootnoteInColumnToPageEnd", "boolean", "true"],
	["FrameAutowidthWithMorePara", "boolean", "true"],
	["GutterAtTop", "boolean", "false"],
	["HeaderSpacingBelowLastPara", "boolean", "true"],
	["IgnoreFirstLineIndentInNumbering", "boolean", "false"],
	["IgnoreTabsAndBlanksForLineCalculation", "boolean", "true"],
	["InvertBorderSpacing", "boolean", "true"],
	["IsKernAsianPunctuation", "boolean", "false"],
	["MathBaselineAlignment", "boolean", "true"],
	["MsWordCompMinLineHeightByFly", "boolean", "false"],
	["MsWordCompTrailingBlanks", "boolean", "true"],
	["NoNumberingShowFollowBy", "boolean", "true"],
	["OutlineLevelYieldsNumbering", "boolean", "false"],
	["PrinterIndependentLayout", "string", "high-resolution"],
	["PropLineSpacingShrinksFirstLine", "boolean", "true"],
	["SmallCapsPercentage66", "boolean", "false"],
	["SubtractFlysAnchoredAtFlys", "boolean", "false"],
	["SurroundTextWrapSmall", "boolean", "true"],
	["TabAtLeftIndentForParagraphsInList", "boolean", "true"],
	["TabOverMargin", "boolean", "false"],
	["TabOverSpacing", "boolean", "true"],
	["TabOverflow", "boolean", "true"],
	["TableRowKeep", "boolean", "true"],
	["TabsRelativeToIndent", "boolean", "false"],
	["TreatSingleColumnBreakAsPageBreak", "boolean", "true"],
	["UnbreakableNumberings", "boolean", "true"],
	["UnxForceZeroExtLeading", "boolean", "false"],
	["UseFormerLineSpacing", "boolean", "false"],
	["UseFormerObjectPositioning", "boolean", "false"],
	["UseFormerTextWrapping", "boolean", "false"],
	["UseOldNumbering", "boolean", "false"],
	["UseOldPrinterMetrics", "boolean", "false"],
	["WordLikeWrapForAsCharFlys", "boolean", "true"]
]
// Word's compatibility options (ECMA-376 Part 1 §17.15.3, Part 4 §14.8.3) and the setting LibreOffice 7.5's Word
// import gives each.
const COMPATIBILITY_OPTIONS: Readonly<Record<string, readonly [name: string, value: string]>> = {
	doNotExpandShiftReturn: ["DoNotJustifyLinesWithManualBreak", "true"],
	doNotUseHTMLParagraphAutoSpacing: ["AddParaTableSpacing", "true"],
	noLeading: ["AddExternalLeading", "false"],
	usePrinterMetrics: ["PrinterIndependentLayout", "disabled"]
}
// What LibreOffice 7.5's Word import sets for a layout before Word 2013's (compatibilityMode below 15, or none).
const BEFORE_WORD_2013 = ["AddFrameOffsets", "MsWordCompMinLineHeightByFly", "TabOverMargin"]
const WORD_URI = "http://schemas.microsoft.com/office/word"

const HYPHENS_UNSUPPRESSED = /<w:suppressAutoHyphens\b[^>]*?\sw:val="(?:0|false|off)"[^>]*\/>/gu

const EMU_PER_PT = 12_700
const EMU_PER_TWIP = 635

function cm(emu: number): string {
	return `${String(Math.round((emu / EMU_PER_CM) * 10_000) / 10_000)}cm`
}

// Why a package that does not open as a WordprocessingML document is refused.
export const DOCX_REFUSALS: Readonly<Record<string, TextRefusalReason>> = {
	encrypted: "encrypted",
	legacyBinary: "notSource",
	compoundFile: "notSource",
	notZip: "notSource",
	notWordprocessing: "notSource",
	invalidPackage: "corrupt",
	tooLarge: "tooLarge"
}

const NOTE_RESTARTS: Readonly<Record<string, string>> = { continuous: "document", eachPage: "page", eachSect: "chapter" }
const FOOTNOTE_POSITIONS: Readonly<Record<string, string>> = {
	pageBottom: "page",
	beneathText: "text",
	sectEnd: "section",
	docEnd: "document"
}
// The lowered forms of a shape, group, chart or diagram (lower.ts `drawn`).
const DRAWN = new Set(["sp", "cxnSp", "grpSp", "chart", "diagram"])

function child(document: XmlDocument, node: number, local: string): number {
	for (let at = document.firstChildElement(node); at >= 0; at = document.nextSiblingElement(at))
		if (document.localName(at) === local) return at

	return -1
}

function children(document: XmlDocument, node: number): number[] {
	const out: number[] = []

	for (let at = document.firstChildElement(node); at >= 0; at = document.nextSiblingElement(at)) out.push(at)

	return out
}

function descendant(document: XmlDocument, node: number, local: string): number {
	for (let at = document.firstChildElement(node); at >= 0; at = document.nextSiblingElement(at)) {
		if (document.localName(at) === local) return at

		const found = descendant(document, at, local)

		if (found >= 0) return found
	}

	return -1
}

// The registry's automatic styles markup names: only names are kept, not every attribute value (a substring would
// keep the whole markup string alive).
function collectReferences(text: string, registry: StyleRegistry, into: Set<string>): void {
	for (const match of text.matchAll(/="([^"]*)"/gu)) {
		const value = match[1] ?? ""

		if (registry.has(value)) into.add(value)
	}
}

// Table styles with conditional formatting (w:tblStylePr).
function conditionalTables(document: XmlDocument): Set<string> {
	const out = new Set<string>()

	for (const node of children(document, document.documentElement())) {
		if (document.localName(node) === "style" && child(document, node, "tblStylePr") >= 0)
			out.add(document.attribute(node, "w:styleId") ?? "")
	}

	return out
}

function partLinks(relationships: Relationships | undefined): PartLinks {
	return {
		relationship: id => {
			const relationship = relationships?.byId(id)

			if (relationship === undefined) return undefined

			return relationship.external
				? { target: relationship.target, external: true }
				: relationship.partName === undefined
					? undefined
					: { target: relationship.partName, external: false }
		}
	}
}

// The theme part's fonts, and the part as read (the drawings take their colours from it).
async function themeOf(
	pkg: DocxPackage,
	slicing: Slicing | undefined
): Promise<{ readonly fonts: Theme | undefined; readonly document: XmlDocument | undefined }> {
	const part = pkg.part("theme")

	if (part === undefined) return { fonts: undefined, document: undefined }

	try {
		const document = await pkg.xml(part, slicing)
		const scheme = (local: "majorFont" | "minorFont"): Theme["major"] => {
			const font = descendant(document, document.documentElement(), local)
			const face = (name: string): string | undefined => {
				const value = font < 0 ? undefined : document.attribute(child(document, font, name), "typeface")

				return value === "" ? undefined : value
			}
			const latin = face("latin")
			const eastAsia = face("ea")
			const cs = face("cs")

			return {
				...(latin === undefined ? {} : { latin }),
				...(eastAsia === undefined ? {} : { eastAsia }),
				...(cs === undefined ? {} : { cs })
			}
		}

		return { fonts: { major: scheme("majorFont"), minor: scheme("minorFont") }, document }
	} finally {
		pkg.release(part)
	}
}

// The emitter's view of one output stream (content.xml or styles.xml).
interface Stream {
	readonly registry: StyleRegistry
	readonly listIds: ListIds
	readonly context: EmitContext
	readonly emitter: OdfEmitter
}

interface Section {
	readonly sectPr: XmlDocument
	readonly root: number
	readonly first: number
}

interface StreamInputs {
	readonly sheet: OdfStyleSheet
	readonly mapper: StyleMapper
	readonly chains: StyleChains
	readonly styles: { readonly paragraph: ReadonlyMap<string, string>; readonly character: ReadonlyMap<string, string> }
	readonly lists: ConvertedLists
	readonly masterOf: ReadonlyMap<number, string>
	// The names of the bookmarks started so far in the story being written, by id.
	readonly bookmarks: ReadonlyMap<string, string>
	// The body run being written.
	readonly body: { readonly document: XmlDocument | undefined }
}

// A page's height and the parts of it its top margin (a gutter there included) and bottom margin take, in twips.
interface PageMargins {
	readonly height: number
	readonly top: number
	readonly bottom: number
}

// The page style a block starts.
interface PageStart {
	readonly name: string
	readonly page: PageMargins
}

// A lowered document being written, and the pages its nodes are on: each from its first node on, in document order.
interface PlacedDocument {
	document: XmlDocument | undefined
	pages: readonly { readonly from: number; readonly page: PageMargins }[]
}

interface MasterPage {
	readonly name: string
	readonly layout: string
	readonly page: PageMargins
	// Each header or footer element, its part ("" for an empty one), and whether it shows.
	readonly stories: readonly (readonly [string, string, boolean])[]
}

class Converter {
	private readonly lossy: LossyCounts
	private readonly pkg: DocxPackage
	private readonly job: RtfJob | undefined
	private readonly ids = new LoweredIds()
	private readonly fonts = new FontFaces()
	private readonly taken = new Set<string>()
	private readonly names = new StyleNames(this.taken, SHAPE_STYLE_NAME)
	// Pictures by source part: their path in the ODF package.
	private readonly media = new Map<string, string>()
	// Cropped pictures' own sizes (points) by source part, from their headers; undefined for a size no header states.
	private readonly pictureSizes = new Map<string, PictureSize | undefined>()
	// Shapes, groups, charts and diagrams.
	private readonly drawings = new OdtDrawings()
	// Formula objects written, by lowered formula id.
	private readonly formulaPaths = new Map<string, string>()
	// The body's tracked changes' regions as written (text:tracked-changes), and those of the blocks being written.
	private readonly changes: Uint8Array[] = []
	private pendingChanges: { readonly open: string; readonly deleted: string; readonly close: string }[] = []
	private readonly lowered = new Map<string, XmlDocument>()
	private readonly stories = new Map<string, XmlDocument | undefined>()
	private readonly headerParts = new Map<string, string>()
	// Notes and comments by element and id, per lowered part.
	private readonly noteIndex = new WeakMap<XmlDocument, Map<string, number>>()
	// Lists written so far, by xml:id (continuable).
	private readonly listNames = new Set<string>()
	private spent = 0
	// Fields written as ODF fields: the sequences they count, data styles by picture, and atoms keyed so far.
	private readonly sequences = new Set<string>()
	private readonly dataStyles = new Map<string, { readonly name: string; readonly markup: string }>()
	private fieldAtoms = 0
	// meta.xml's properties by element name (readProperties).
	private readonly properties = new Map<string, string>()
	private readonly fieldSink: OdfFieldSink = {
		holds: property => this.properties.has(property),
		sequence: name => {
			this.sequences.add(name)
		},
		dataStyle: (picture, kind) => {
			const key = `${kind}\u0000${picture}`
			let style = this.dataStyles.get(key)

			if (style === undefined) {
				const name = this.names.name(kind === "time" ? "FieldTime" : "FieldDate")

				style = { name, markup: dataStyleMarkup(name, picture, kind) ?? "" }
				this.dataStyles.set(key, style)
			}

			return style.name
		}
	}
	// A table of contents is open in the body (its index body being written).
	private tocOpen = false
	// What is being written: the body's blocks, or a header or footer.
	private placed: PlacedDocument = { document: undefined, pages: [] }
	// Whether a drawing was placed by its page's margins since last reset: a header holding one differs by page style.
	private placedByMargins = false

	constructor(pkg: DocxPackage, lossy: LossyCounts, job: RtfJob | undefined) {
		this.pkg = pkg
		this.lossy = lossy
		this.job = job
	}

	private async xml(part: string | undefined): Promise<XmlDocument | undefined> {
		return part === undefined ? undefined : this.pkg.xml(part, this.job?.aborting)
	}

	// Lowered markup, without w:suppressAutoHyphens turned off where the document hyphenates nothing (as the styles).
	private parsed(lowered: string): XmlDocument {
		return parseXml(encodeUtf8(this.pkg.settings.autoHyphenation ? lowered : lowered.replace(HYPHENS_UNSUPPRESSED, "")))
	}

	// What the frames lowered since the last call need before they are written: cropped pictures' sizes, the parts
	// and theme the shapes, charts and diagrams draw from.
	private async readDrawn(): Promise<void> {
		await this.sizeCropped()
		await this.drawings.read(this.pkg, this.ids, this.job?.aborting)
	}

	// The own size of each picture lowering found cropped since the last call (fo:clip is in lengths of it), read
	// before the frames showing them are written: only a sized type's header is inflated, streamed until it is in.
	// The package reads the whole picture once, when it is copied.
	private async sizeCropped(): Promise<void> {
		if (this.pictureSizes.size === this.ids.cropped.size) return

		const types = await this.pkg.opc.contentTypes()

		for (const part of this.ids.cropped) {
			if (this.pictureSizes.has(part)) continue

			const entry = this.pkg.opc.entry(part)

			this.pictureSizes.set(
				part,
				entry === undefined ? undefined : await entryPictureSize(this.pkg.opc.zip, entry, types.typeOf(part))
			)
		}
	}

	private async links(part: string): Promise<PartLinks> {
		return partLinks(await this.pkg.relationships(part))
	}

	async run(): Promise<Uint8Array> {
		const pkg = this.pkg
		const lossy = this.lossy
		const facts = pkg.facts

		if (facts.macros) lossy.add("macros")
		if (facts.glossary) lossy.add("glossary")

		for (const entry of pkg.opc.zip.entries) {
			if (/^customXml\/item\d+\.xml$/iu.test(entry.name)) lossy.add("customXml")
			if (/\.odttf$/iu.test(entry.name)) lossy.add("embeddedFont")
		}

		const mainRelationships = await pkg.relationships(pkg.mainPart)

		await this.readProperties()

		for (const relationship of mainRelationships.all) {
			if (!relationship.external && relationship.partName !== undefined && /\/(?:header|footer)$/u.test(relationship.type))
				this.headerParts.set(relationship.id, relationship.partName)
		}

		const main = pkg.mainPart

		if ((pkg.opc.entry(main)?.uncompressedSize ?? 0) > SOURCE_BUDGET)
			throw new TextConversionError("tooLarge", `The document's body is past ${String(SOURCE_BUDGET)} bytes.`)

		const settings = await this.xml(pkg.settingsPart)
		const settingsRoot = settings?.documentElement() ?? -1
		const defaultTab = Number(
			settings === undefined ? Number.NaN : settings.attribute(child(settings, settingsRoot, "defaultTabStop"), "w:val")
		)
		const protection = this.protection(settings)
		const tracking = protection.tracking || (settings !== undefined && isOn(settings, child(settings, settingsRoot, "trackRevisions")))
		const theme = await themeOf(pkg, this.job?.aborting)
		const lowering = new Lowering(lossy, this.ids, theme.fonts)

		this.drawings.useTheme(theme.document)
		lowering.useDrawingTheme(() => this.drawings.colors(pkg))

		const pageColor = await this.pageColor(theme.document)

		lowering.budget(LOWERED_BUDGET)
		const normalized = async (kind: string): Promise<XmlDocument | undefined> => {
			const part = pkg.part(kind)
			const document = await this.xml(part)

			if (part === undefined || document === undefined) return undefined

			pkg.release(part)

			return lowering.normalize(document)
		}
		const stylesDocument = await normalized("styles")
		const numberingDocument = await normalized("numbering")
		const styles = convertStyles(
			stylesDocument,
			this.fonts,
			this.names,
			lossy,
			Number.isFinite(defaultTab) && defaultTab > 0 ? defaultTab : 720,
			pkg.settings,
			pageColor !== undefined
		)
		const lists = convertLists(numberingDocument, this.fonts, this.names, lossy)
		// A table style's conditional formatting has no ODF form: the chains read the styles without it.
		const chains = new StyleChains(stylesDocument === undefined ? undefined : this.withoutConditional(stylesDocument))
		lowering.use({
			chains,
			paragraphStyles: styles.paragraph,
			characterStyles: styles.character,
			lists,
			conditionalTables: stylesDocument === undefined ? new Set() : conditionalTables(stylesDocument)
		})

		await turn(this.job)

		// Notes and comments first (the body's references write them), lowered and parsed again.
		for (const kind of ["footnotes", "endnotes", "comments"] as const) {
			const part = pkg.part(kind)

			if (part === undefined) continue

			const lowered = lowering.notes(await pkg.xml(part, this.job?.aborting), await this.links(part), kind)

			pkg.release(part)
			await this.readDrawn()
			this.lowered.set(kind, this.parsed(lowered))
			await turn(this.job)
		}

		const extended = pkg.part("commentsExtended")

		if (extended !== undefined) await this.commentThreads(extended)

		const source = await pkg.xml(main, this.job?.aborting)
		const body = lowering.openBody(source, partLinks(mainRelationships))
		const sections = body.sections.map(section => {
			const document = parseXml(encodeUtf8(`<w:root ${LOWERED_NAMESPACES}>${section.sectPr}</w:root>`))

			return { sectPr: document, root: document.firstChildElement(document.documentElement()), first: section.first }
		})

		// The style sheet the emitter reads (the converted common styles), and a content prologue to go with it.
		const commonStyles = `${styles.markup}${lists.markup}`
		const sheetStyles = parseXml(
			encodeUtf8(
				`${XML_DECLARATION}<office:document-styles ${ROOT_NAMESPACES} office:version="1.3">${this.fonts.markup()}<office:styles>${commonStyles}</office:styles></office:document-styles>`
			)
		)
		const prologue = readContentPrologue(
			encodeUtf8(
				`${XML_DECLARATION}<office:document-content ${ROOT_NAMESPACES} office:version="1.3"><office:automatic-styles/><office:body><office:text/></office:body></office:document-content>`
			)
		)
		const sheet = new OdfStyleSheet(sheetStyles, prologue)
		const mapper = new StyleMapper(sheet, new OdfStyleResolver(sheet), { tabsRelativeToIndent: false })
		const masters = this.masters(sections, body.blocks.length, pageColor)
		const notesConfiguration = this.notesConfiguration(settings, sections)
		const masterOf = new Map<number, string>()
		const run: PlacedDocument = { document: undefined, pages: [] }
		const bookmarks = lowering.bookmarkNames
		const content = this.stream("content", { sheet, mapper, chains, styles, lists, masterOf, bookmarks, body: run })
		const stylesStream = this.stream("styles", {
			sheet,
			mapper,
			chains,
			styles,
			lists,
			masterOf: new Map(),
			bookmarks,
			body: { document: undefined }
		})

		// The body, lowered, parsed and written a run of blocks at a time: no whole lowered copy is held, and what is
		// written is held as bytes.
		const written: Uint8Array[] = []
		const referenced = new Set<string>()
		// Forms protection: from each section's first block, whether Word protects it (w:formProt, on unless set off),
		// written as a protected text:section (Part 3 §5.4) as LibreOffice reads it.
		const formSections = new Map<number, boolean>()

		if (protection.forms)
			for (const section of sections) {
				const formProt = child(section.sectPr, section.root, "formProt")

				formSections.set(section.first, formProt < 0 || isOn(section.sectPr, formProt))
			}

		// The page style the blocks being written are on.
		let page: PageMargins | undefined

		this.placed = run

		let inSection = false
		const sectionAt = (at: number): void => {
			const wanted = formSections.get(at)

			if (wanted === undefined || wanted === inSection) return

			this.closeToc(written)
			written.push(
				encodeUtf8(
					inSection
						? "</text:section>"
						: `<text:section text:name="${escapeAttribute(this.names.name("Section"))}" text:protected="true">`
				)
			)
			inSection = wanted
		}

		// The page style that starts at the next block written: the section's blocks so far lowered to nothing.
		let start: PageStart | undefined
		// The marks after the last block that can hold a paragraph: written with it, whose paragraph takes a comment's end.
		let trailing = body.blocks.length

		while (trailing > 0 && isBare(source, body.blocks[trailing - 1] ?? -1)) trailing--

		for (let from = 0; from < body.blocks.length;) {
			await turn(this.job)
			sectionAt(from)

			// A long top-level table is written on its own, a few rows at a time.
			const table = body.blocks[from] ?? -1

			if (this.streamed(source, table)) {
				const starting = masters.starts.get(from) ?? start

				start = undefined
				page = starting?.page ?? page
				run.pages = page === undefined ? [] : [{ from: 0, page }]
				this.closeToc(written)

				for await (const piece of this.streamTable(
					content,
					lowering,
					table,
					starting?.name,
					from + 1 >= body.blocks.length,
					run,
					masterOf
				)) {
					collectReferences(piece, content.registry, referenced)
					written.push(encodeUtf8(piece))
					this.flushChanges(content.registry, referenced)
				}

				from++

				continue
			}

			let to = from + 1

			// Marks after a run's last paragraph go into it.
			while (
				to < body.blocks.length &&
				(to - from < RUN || to >= trailing || (isMark(source.localName(body.blocks[to] ?? -1)) && !masters.starts.has(to))) &&
				!this.streamed(source, body.blocks[to] ?? -1) &&
				!formSections.has(to)
			)
				to++

			const lowered = lowering.lowerBlocks(body.blocks.slice(from, to), to >= body.blocks.length)

			await this.readDrawn()

			const document = this.parsed(lowered.xml)
			const nodes = children(document, child(document, document.documentElement(), "body"))
			const pages = page === undefined ? [] : [{ from: 0, page }]

			masterOf.clear()
			lowered.firsts.forEach((first, k) => {
				start = masters.starts.get(from + k) ?? start

				const node = nodes[first]

				if (start === undefined || node === undefined) return

				masterOf.set(node, start.name)
				page = start.page
				pages.push({ from: node, page })
				start = undefined
			})
			run.document = document
			run.pages = pages

			const text = this.continuable(
				this.resolved(
					content,
					this.tocBlocks(
						content,
						document,
						nodes,
						lowered.tocs,
						level => styles.paragraph.get(`TOC${String(level)}`) ?? `Contents_20_${String(level)}`
					)
				)
			)

			collectReferences(text, content.registry, referenced)

			// Charged as each block was written.
			written.push(encodeUtf8(text))
			this.flushChanges(content.registry, referenced)
			from = to
		}

		this.closeToc(written)

		if (inSection) written.push(encodeUtf8("</text:section>"))

		pkg.release(main)

		// Master pages with their headers and footers.
		let masterStyles = ""
		// A header or footer each master page holds a copy of (ODF master pages share no content): written once and
		// copied where it names no unique id, each copy charged to the budget. One with a drawing placed by its page's
		// margins is copied to pages of the same margins.
		const copies = new Map<string, string>()

		for (const master of masters.pages) {
			await turn(this.job)

			let inner = ""
			const { height, top, bottom } = master.page

			for (const [element, part, shown] of master.stories) {
				const document =
					part === "" ? undefined : await this.story(part, lowering, element.startsWith("style:header") ? "hdr" : "ftr")
				const paged = `${part}\u0000${String(height)} ${String(top)} ${String(bottom)}`
				const copy = copies.get(part) ?? copies.get(paged)
				let markup: string

				if (copy !== undefined) {
					this.spend(copy.length)
					markup = copy
				} else {
					this.placed = { document, pages: [{ from: 0, page: master.page }] }
					this.placedByMargins = false
					markup =
						document === undefined ? "" : this.blocks(stylesStream, document, children(document, document.documentElement()))

					// Its tracked changes are recorded in it (the body's are written by now), its styles being this stream's.
					if (this.pendingChanges.length > 0) {
						markup = `<text:tracked-changes>${this.pendingChanges.map(({ open, deleted, close }) => `${open}${deleted}${close}`).join("")}</text:tracked-changes>${markup}`
						this.pendingChanges = []
					}

					if (!/ (?:xml:id|office:name)="/u.test(markup)) copies.set(this.placedByMargins ? paged : part, markup)
				}

				inner += `<${element}${shown ? "" : ' style:display="false"'}>${markup === "" ? "<text:p/>" : markup}</${element}>`
			}

			masterStyles += `<style:master-page style:name="${escapeAttribute(master.name)}" style:page-layout-name="${escapeAttribute(master.layout)}"${inner === "" ? "/>" : `>${inner}</style:master-page>`}`
		}

		await turn(this.job)

		// Whether changes are tracked (w:trackRevisions, or forced by the editing restriction): Part 3 §5.5.1.
		const trackedChanges =
			this.changes.length === 0
				? tracking
					? [encodeUtf8('<text:tracked-changes text:track-changes="true"/>')]
					: []
				: [
						encodeUtf8(`<text:tracked-changes text:track-changes="${String(tracking)}">`),
						...this.changes,
						encodeUtf8("</text:tracked-changes>")
					]
		const contentHead =
			`${XML_DECLARATION}<office:document-content ${ROOT_NAMESPACES} office:version="1.3">${this.fonts.markup()}` +
			`<office:automatic-styles>${content.registry.used([], referenced)}</office:automatic-styles>` +
			"<office:body><office:text>"
		// The sequences caption numbers count (Part 3 §7.4.13), after the tracked changes (office-text-content-prelude).
		const sequenceDecls =
			this.sequences.size === 0
				? []
				: [
						encodeUtf8(
							`<text:sequence-decls>${[...this.sequences].map(name => `<text:sequence-decl text:name="${escapeAttribute(name)}" text:display-outline-level="0"/>`).join("")}</text:sequence-decls>`
						)
					]
		const contentXml = [
			encodeUtf8(contentHead),
			...trackedChanges,
			...sequenceDecls,
			...written,
			encodeUtf8("</office:text></office:body></office:document-content>")
		]
		const masterText = this.continuable(this.resolved(stylesStream, masterStyles))
		const stylesXml =
			`${XML_DECLARATION}<office:document-styles ${ROOT_NAMESPACES} office:version="1.3">${this.fonts.markup()}` +
			`<office:styles>${commonStyles}${notesConfiguration}${this.drawings.stylesMarkup()}${[...this.dataStyles.values()].map(style => style.markup).join("")}</office:styles>` +
			`<office:automatic-styles>${masters.layouts}${stylesStream.registry.used([masterText])}</office:automatic-styles>` +
			`<office:master-styles>${masterText}</office:master-styles></office:document-styles>`
		const settingsXml =
			// LibreOffice reads the set's name as a qualified name: without the ooo prefix declared it applies none of it.
			`${XML_DECLARATION}<office:document-settings ${ROOT_NAMESPACES} xmlns:ooo="http://openoffice.org/2004/office" office:version="1.3"><office:settings>` +
			`<config:config-item-set config:name="ooo:configuration-settings">${this.compatibility(settings)}` +
			(protection.readOnly ? '<config:config-item config:name="LoadReadonly" config:type="boolean">true</config:config-item>' : "") +
			(protection.forms ? '<config:config-item config:name="ProtectForm" config:type="boolean">true</config:config-item>' : "") +
			"</config:config-item-set>" +
			"</office:settings></office:document-settings>"

		return this.packageOf(contentXml, stylesXml, settingsXml, this.metaXml())
	}

	// The layout compatibility settings for this document: its compatibility mode and options as LibreOffice's Word
	// import reads them (ECMA-376 Part 1 §17.15.1.50 gutterAtTop, §17.15.1.21 compat, §17.15.3.4 compatSetting).
	private compatibility(settings: XmlDocument | undefined): string {
		const changed = new Map<string, string>()
		const root = settings?.documentElement() ?? -1
		const compat = settings === undefined ? -1 : child(settings, root, "compat")
		let mode = Number.NaN

		if (settings !== undefined && compat >= 0)
			for (const option of children(settings, compat)) {
				const local = settings.localName(option)
				const setting = COMPATIBILITY_OPTIONS[local]

				if (setting !== undefined && isOn(settings, option)) changed.set(setting[0], setting[1])
				else if (
					local === "compatSetting" &&
					settings.attribute(option, "w:name") === "compatibilityMode" &&
					settings.attribute(option, "w:uri") === WORD_URI
				)
					mode = Number(settings.attribute(option, "w:val")?.trim() ?? "")
			}

		if (!(mode >= 15)) for (const name of BEFORE_WORD_2013) changed.set(name, "true")
		// Without settings LibreOffice keeps the fixed spacing that w:doNotUseHTMLParagraphAutoSpacing asks for.
		if (settings === undefined) changed.set("AddParaTableSpacing", "true")
		if (settings !== undefined && isOn(settings, child(settings, root, "gutterAtTop"))) changed.set("GutterAtTop", "true")

		let out = ""

		for (const [name, type, value] of COMPATIBILITY_SETTINGS)
			out += `<config:config-item config:name="${name}" config:type="${type}">${changed.get(name) ?? value}</config:config-item>`

		return out
	}

	// Word's editing restriction (w:documentProtection, when enforced) and its recommendation to open read-only
	// (w:writeProtection) as LibreOffice keeps them: read-only as LoadReadonly, forms as ProtectForm (and protected
	// sections), forced change tracking as tracking on. What an OpenDocument text has no form for is counted.
	private protection(settings: XmlDocument | undefined): { readOnly: boolean; forms: boolean; tracking: boolean } {
		const root = settings?.documentElement() ?? -1
		const restriction = settings === undefined ? -1 : child(settings, root, "documentProtection")
		const recommended = settings === undefined ? -1 : child(settings, root, "writeProtection")
		const enforced = settings !== undefined && restriction >= 0 && isOn(settings, restriction, "w:enforcement", false)
		const edit = enforced ? (settings.attribute(restriction, "w:edit") ?? "none") : "none"
		const password = (node: number): boolean =>
			settings !== undefined &&
			node >= 0 &&
			(settings.attribute(node, "w:hash") ?? settings.attribute(node, "w:hashValue")) !== undefined

		// Comments-only editing has no ODF form; forced tracking's lock and a restriction's password neither.
		if (edit === "comments" || edit === "trackedChanges") this.lossy.add("documentProtection")
		if ((edit === "readOnly" || edit === "forms") && password(restriction)) this.lossy.add("documentProtection")
		if (password(recommended)) this.lossy.add("documentProtection")

		return { readOnly: edit === "readOnly" || recommended >= 0, forms: edit === "forms", tracking: edit === "trackedChanges" }
	}

	// Footnote and endnote numbering and placement (w:footnotePr, w:endnotePr: the document's, then each section's) as
	// text:notes-configuration (Part 3 §16.31.3). Numbering from 1 leaves text:start-value out (its default, §19.874.5);
	// another start is written counted from 0, as LibreOffice reads and writes it.
	private notesConfiguration(settings: XmlDocument | undefined, sections: readonly Section[]): string {
		let out = ""

		for (const kind of ["footnote", "endnote"] as const) {
			const fromSettings = settings === undefined ? -1 : child(settings, settings.documentElement(), `${kind}Pr`)
			const value = (local: string, fallback: string): string[] =>
				(sections.length === 0 ? [undefined] : sections).map(section => {
					const own =
						section === undefined || section.root < 0
							? undefined
							: section.sectPr.attribute(
									child(section.sectPr, child(section.sectPr, section.root, `${kind}Pr`), local),
									"w:val"
								)

					return own ?? settings?.attribute(child(settings, fromSettings, local), "w:val") ?? fallback
				})
			const settled = (values: readonly string[]): string => {
				if (values.some(other => other !== values[0])) this.lossy.add("noteSettings")

				return values[0] ?? ""
			}
			const format = settled(value("numFmt", kind === "footnote" ? "decimal" : "lowerRoman"))
			const start = Number(settled(value("numStart", "1")))
			const restart = settled(value("numRestart", "continuous"))
			const position = settled(value("pos", kind === "footnote" ? "pageBottom" : "docEnd"))
			const written = NUMBER_FORMATS[format]

			if (written === undefined) this.lossy.add("noteSettings")

			let attributes = ` style:num-format="${written ?? "1"}"${written === "a" || written === "A" ? ' style:num-letter-sync="true"' : ""}`

			if (Number.isInteger(start) && start > 1) attributes += ` text:start-value="${String(start - 1)}"`

			if (kind === "footnote") {
				const at = FOOTNOTE_POSITIONS[position]
				const restarts = NOTE_RESTARTS[restart]

				// Numbering per section has none (chapter: LibreOffice's nearest, §19.875).
				if (at === undefined) this.lossy.add("noteSettings")
				if (restarts === undefined || restart === "eachSect") this.lossy.add("noteSettings")

				attributes += ` text:footnotes-position="${at ?? "page"}" text:start-numbering-at="${restarts ?? "document"}"`
			} else {
				// Endnotes number through the document, after its end.
				if (restart !== "continuous") this.lossy.add("noteSettings")
				if (position !== "docEnd") this.lossy.add("noteSettings")
			}

			out += `<text:notes-configuration text:note-class="${kind}"${attributes}/>`
		}

		return out
	}

	// The colour pages show (w:background, ECMA-376 Part 1 §17.2.1, shown with w:displayBackgroundShape, §17.15.1.25);
	// undefined for none. A picture, gradient or pattern in it is counted.
	private async pageColor(theme: XmlDocument | undefined): Promise<string | undefined> {
		if (!this.pkg.settings.displayBackgroundShape) return undefined

		const document = await this.pkg.xml(this.pkg.mainPart, this.job?.aborting)
		const background = child(document, document.documentElement(), "background")

		if (background < 0) return undefined

		const fill = descendant(document, background, "fill")

		if (child(document, background, "drawing") >= 0 || (fill >= 0 && (document.attribute(fill, "type") ?? "solid") !== "solid"))
			this.lossy.add("sectionLayout")

		const resolver = new PropertyResolver({
			theme: theme === undefined ? undefined : parseTheme(theme),
			settings: styleSettings(this.pkg.settings)
		})
		const color = resolver.color(parseBackgroundColor(PropsReader.for(document), background))

		return color === undefined ? undefined : `#${color.toLowerCase()}`
	}

	private withoutConditional(document: XmlDocument): XmlDocument {
		const text = decodeUtf8(document.bytes)

		if (!text.includes("tblStylePr")) return document

		return parseXml(encodeUtf8(text.replace(/<w:tblStylePr\b[\s\S]*?<\/w:tblStylePr>/gu, "")))
	}

	private async commentThreads(part: string): Promise<void> {
		const document = await this.xml(part)

		if (document === undefined) return

		const text = decodeUtf8(document.bytes)

		this.lossy.add("commentThread", (text.match(/paraIdParent=/gu) ?? []).length + (text.match(/done="1"/gu) ?? []).length)
		this.pkg.release(part)
	}

	private async story(part: string, lowering: Lowering, root: "hdr" | "ftr"): Promise<XmlDocument | undefined> {
		if (this.stories.has(part)) return this.stories.get(part)

		let document: XmlDocument | undefined

		if (this.pkg.has(part)) {
			const source = await this.pkg.xml(part, this.job?.aborting)

			document = this.parsed(lowering.story(source, await this.links(part), root))
			this.pkg.release(part)
			await this.readDrawn()
		}

		this.stories.set(part, document)

		return document
	}

	// --- Emitting ---

	private stream(scope: "content" | "styles", inputs: StreamInputs): Stream {
		const registry = new StyleRegistry(this.taken, "")
		const listIds = new ListIds(() => registry.name("list", true))
		const bookmarkNames = new WeakMap<XmlDocument, Map<string, string>>()
		const item = (
			kind: "footnotes" | "endnotes" | "comments",
			local: string,
			id: string
		): { document: XmlDocument; node: number } | undefined => {
			const document = this.lowered.get(kind)

			if (document === undefined) return undefined

			let index = this.noteIndex.get(document)

			if (index === undefined) {
				index = new Map()

				for (const node of children(document, document.documentElement()))
					index.set(`${document.localName(node)}\u0000${document.attribute(node, "w:id") ?? ""}`, node)

				this.noteIndex.set(document, index)
			}

			const node = index.get(`${local}\u0000${id}`)

			return node === undefined ? undefined : { document, node }
		}
		const holder: { stream?: Stream } = {}
		const atoms = new AtomPool()
		const context: EmitContext = {
			scope,
			sheet: inputs.sheet,
			mapper: inputs.mapper,
			chains: inputs.chains,
			registry,
			listIds,
			fonts: this.fonts,
			tabsRelativeToIndent: false,
			atoms,
			declarations: "",
			paragraphStyle: id => inputs.styles.paragraph.get(id),
			characterStyle: id => inputs.styles.character.get(id),
			hyperlink: id => this.ids.hyperlinks.get(id),
			change: (kind, author, date, deleted) => {
				const id = registry.name("ct", true)
				const open = `<text:changed-region xml:id="${escapeAttribute(id)}" text:id="${escapeAttribute(id)}"><text:${kind}><office:change-info><dc:creator>${escapeText(author)}</dc:creator><dc:date>${escapeText((date ?? "1970-01-01T00:00:00").replace(/Z$/u, ""))}</dc:date></office:change-info>`
				const close = `</text:${kind}></text:changed-region>`
				// Its lists named by the stream that wrote it, and charged as written: held as bytes once its blocks are.
				const region = { open, deleted: holder.stream === undefined ? deleted : this.resolved(holder.stream, deleted), close }

				this.spend(open.length + region.deleted.length + close.length)
				this.pendingChanges.push(region)

				return id
			},
			picture: (document, drawing) => this.frame(document, drawing, holder.stream),
			list: numId => inputs.lists.target(numId),
			masterOf: (document, node) => (document === inputs.body.document ? inputs.masterOf.get(node) : undefined),
			levelIndent: (numId, ilvl) => inputs.lists.indent(numId, ilvl),
			levelStart: (numId, ilvl) => inputs.lists.start(numId, ilvl),
			sourceListId: () => undefined,
			continuesLists: true,
			note: (kind, id) => item(kind === "footnote" ? "footnotes" : "endnotes", kind, id),
			comment: id => item("comments", "comment", id),
			drawingKey: () => "",
			shellKey: () => "",
			noteKey: (kind, id) => `${kind}:${id}`,
			notes: new WrittenNotes(),
			spend: (bytes, held) => this.spend(bytes, held),
			lose: kind => this.lossy.add(kind),
			commentKey: id => `comment:${id}`,
			// A field the lowering kept (odtFields.ts) as its ODF field, holding the result it showed.
			fieldKey: (document, field) => {
				const markup = odfFieldMarkup(document.attribute(field, "w:instr") ?? "", document.textContent(field), this.fieldSink)

				if (markup === undefined) return ""

				const key = `field:${String(++this.fieldAtoms)}`

				atoms.add(key, { bytes: markup, used: false })

				return key
			},
			referenceMarks: new Set(),
			sourceBookmarks: new Set(),
			paragraphSources: new Map(),
			links: new Map(),
			bookmarkName: (document, id) => {
				let names = bookmarkNames.get(document)

				if (names === undefined) {
					names = new Map()

					for (let node = 0; node < document.count; node++) {
						if (document.localName(node) === "bookmarkStart")
							names.set(document.attribute(node, "w:id") ?? "", document.attribute(node, "w:name") ?? "")
					}

					bookmarkNames.set(document, names)
				}

				return names.get(id) ?? inputs.bookmarks.get(id)
			}
		}
		const stream: Stream = { registry, listIds, context, emitter: new OdfEmitter(context) }

		holder.stream = stream

		return stream
	}

	// Written markup with its lists' ids: every list it holds named, as a list written later may continue any of them.
	private resolved(stream: Stream, text: string): string {
		for (let at = text.indexOf("\u0002"); at >= 0; at = text.indexOf("\u0002", at + 1)) {
			const end = text.indexOf("\u0003", at)

			if (end > at) stream.listIds.id(Number(text.slice(at + 1, end)))
		}

		return stream.listIds.resolve(text)
	}

	// A list continuing one that was not written (its paragraphs fell back to plain text) numbers anew: its
	// text:continue-list (Part 3 §19.785) left out, counted.
	private continuable(text: string): string {
		for (const match of text.matchAll(/<text:list\b[^>]*?\sxml:id="([^"]*)"/gu)) this.listNames.add(match[1] ?? "")

		return text.replace(/ text:continue-list="([^"]*)"/gu, (attribute, id: string) => {
			if (this.listNames.has(id)) return attribute

			this.lossy.add("listFormat")

			return ""
		})
	}

	// The change regions of blocks now written, as bytes: a list they continue is known by now (continuable).
	// `registry`: the content stream's, whose styles `referenced` collects.
	private flushChanges(registry: StyleRegistry, referenced: Set<string>): void {
		if (this.pendingChanges.length === 0) return

		let text = ""

		for (const { open, deleted, close } of this.pendingChanges) {
			const written = deleted.includes("<text:list") ? this.continuable(deleted) : deleted

			collectReferences(written, registry, referenced)
			text += `${open}${written}${close}`
		}

		this.changes.push(encodeUtf8(text))
		this.pendingChanges = []
	}

	// `held`: the markup of the block being written so far, past what one block may hold.
	private spend(bytes: number, held = 0): void {
		this.spent += bytes

		if (held > BLOCK_BUDGET) throw new TextConversionError("tooLarge", `A block past ${String(BLOCK_BUDGET)} characters.`)

		if (this.spent > WRITTEN_BUDGET)
			throw new TextConversionError("tooLarge", `The OpenDocument text would be past ${String(WRITTEN_BUDGET)} bytes.`)
	}

	// Whether a top-level block is a table long enough to be written a few rows at a time.
	private streamed(source: XmlDocument, node: number): boolean {
		if (node < 0 || source.localName(node) !== "tbl") return false

		let rows = 0

		for (let at = source.firstChildElement(node); at >= 0; at = source.nextSiblingElement(at))
			if (source.localName(at) === "tr" && ++rows > STREAMED_ROWS) return true

		return false
	}

	// A long table lowered and written STREAMED_ROWS rows at a time, its markup given as it is final (a cell spanning
	// down held until its span is known): memory follows what is written. A row the emitter refuses is written with
	// its text only (counted); a table it refuses whole, every row so.
	private async *streamTable(
		content: Stream,
		lowering: Lowering,
		table: number,
		master: string | undefined,
		last: boolean,
		run: { document: XmlDocument | undefined },
		masterOf: Map<number, string>
	): AsyncGenerator<string> {
		const parts = lowering.tableStream(table)

		await this.readDrawn()

		const lowered = (inner: string): XmlDocument =>
			this.parsed(`<w:document ${LOWERED_NAMESPACES}><w:body>${inner}</w:body></w:document>`)
		const columns = Math.min(MAX_TABLE_COLUMNS, Math.max(1, parts.width))
		let emitted: { readonly state: TableStream } | undefined
		let held = ""
		// Where in `held` the cells spanning down take their spans, by offset.
		const slots: { at: number; id: number }[] = []

		if (parts.before !== "") {
			const document = lowered(parts.before)
			const nodes = children(document, child(document, document.documentElement(), "body"))

			masterOf.clear()

			if (master !== undefined && nodes[0] !== undefined) masterOf.set(nodes[0], master)

			run.document = document

			yield this.continuable(this.resolved(content, this.blocks(content, document, nodes)))
		}

		for (let from = 0; from < parts.rows.length; from += STREAMED_ROWS) {
			await turn(this.job)

			const rows = lowering.tableRows(parts.rows.slice(from, from + STREAMED_ROWS), parts.width)

			await this.readDrawn()

			const document = lowered(`${parts.head}${rows}</w:tbl>`)
			const node = child(document, child(document, document.documentElement(), "body"), "tbl")

			run.document = document

			masterOf.clear()

			if (from === 0) {
				// The table starts the page style a section break before it names (the paragraph before it took it).
				if (master !== undefined && parts.before === "") masterOf.set(node, master)

				const spent = this.spent

				try {
					const start = content.emitter.tableStart(document, node, parts.rows.length)

					this.spend(start.markup.length)
					held = start.markup
					emitted = { state: start.state }
				} catch (error) {
					if (!(error instanceof OdtWriteRefusal)) throw error

					this.spent = spent
					this.lossy.add("blockFormat")
					held = this.plainTableStart(content, columns)
					this.spend(held.length)
				}
			}

			const state = emitted?.state

			if (state === undefined) {
				for (const row of children(document, node)) {
					if (document.localName(row) !== "tr") continue

					const plain = this.plainRow(content, document, row, columns)

					this.spend(plain.length)
					held += plain
				}
			} else {
				content.emitter.tableRows(document, node, from, state, (write, row) => {
					const changes = this.pendingChanges.length
					const notes = content.context.notes?.size ?? 0
					const spent = this.spent

					try {
						// Charged as it was written.
						const row = content.emitter.attempt(write)

						for (const slot of row.slots) slots.push({ at: held.length + slot.at, id: slot.id })

						held += row.markup
					} catch (error) {
						if (!(error instanceof OdtWriteRefusal)) throw error

						this.pendingChanges.length = changes
						content.context.notes?.rollback(notes)
						this.spent = spent
						this.lossy.add("blockFormat")

						const plain = content.emitter.tableInterrupt(state) + this.plainRow(content, document, row, state.columns)

						this.spend(plain.length)
						held += plain
					}
				})
			}

			// What is final goes; what a cell spanning down still waits on stays.
			if (state === undefined || content.emitter.tableSettled(state)) {
				yield this.continuable(
					this.resolved(content, state === undefined ? held : content.emitter.tableResolve(held, slots, state))
				)
				held = ""
				slots.length = 0
			}
		}

		held += emitted === undefined ? "</table:table>" : content.emitter.tableEnd(emitted.state)

		if (emitted !== undefined) held = content.emitter.tableResolve(held, slots, emitted.state)

		yield this.continuable(this.resolved(content, held))

		if (last) {
			const tail = lowering.lowerBlocks([], true)

			await this.readDrawn()

			const document = this.parsed(tail.xml)

			yield this.continuable(
				this.resolved(
					content,
					this.blocks(content, document, children(document, child(document, document.documentElement(), "body")))
				)
			)
		}
	}

	// A run's blocks with the tables of contents among them written as indexes (Part 3 §8.3): one open at the run's end
	// stays open into the next.
	private tocBlocks(
		stream: Stream,
		document: XmlDocument,
		nodes: readonly number[],
		events: readonly TocEvent[],
		entryStyle: (level: number) => string
	): string {
		if (events.length === 0) return this.blocks(stream, document, nodes)

		let out = ""
		let from = 0

		for (const event of events) {
			const at = Math.max(from, Math.min(event.at, nodes.length))

			if (at > from) out += this.blocks(stream, document, nodes.slice(from, at))

			from = at

			if (event.kind === "end") {
				if (this.tocOpen) out += ODF_TOC_END

				this.tocOpen = false

				continue
			}

			const toc = this.tocOpen ? undefined : odfToc(event.instruction)

			if (toc === undefined) continue

			const start = odfTocStart(toc, this.names.name("Table_of_Contents"), entryStyle)

			this.spend(start.length)
			out += start
			this.tocOpen = true
		}

		return from < nodes.length ? out + this.blocks(stream, document, nodes.slice(from)) : out
	}

	// Ends the table of contents still open, before what an index body cannot hold (a section, a streamed table) or the body's end.
	private closeToc(written: Uint8Array[]): void {
		if (!this.tocOpen) return

		written.push(encodeUtf8(ODF_TOC_END))
		this.tocOpen = false
	}

	// Blocks written by the emitter: a run at once, or (when the run refuses) each block on its own; a block that
	// refuses alone is written plain.
	private blocks(stream: Stream, document: XmlDocument, nodes: readonly number[]): string {
		const changes = this.pendingChanges.length
		const notes = stream.context.notes?.size ?? 0
		const spent = this.spent

		try {
			return stream.emitter.attempt(() => stream.emitter.blocks(document, nodes))
		} catch (error) {
			if (!(error instanceof OdtWriteRefusal)) throw error

			this.pendingChanges.length = changes
			stream.context.notes?.rollback(notes)
			this.spent = spent
		}

		let out = ""

		for (const node of nodes) {
			const before = this.pendingChanges.length
			const notesBefore = stream.context.notes?.size ?? 0
			const spentBefore = this.spent

			try {
				out += stream.emitter.attempt(() => stream.emitter.blocks(document, [node]))
			} catch (error) {
				if (!(error instanceof OdtWriteRefusal)) throw error

				this.pendingChanges.length = before
				stream.context.notes?.rollback(notesBefore)
				this.spent = spentBefore
				this.lossy.add("blockFormat")

				const plain = this.plainBlock(stream, document, node)

				this.spend(plain.length)
				out += plain
			}
		}

		return out
	}

	// A block with its text, bookmarks and paragraph style only (a table: its rows and cells), its notes with it.
	private plainBlock(stream: Stream, document: XmlDocument, node: number): string {
		const local = document.localName(node)

		if (local === "tbl") {
			const rows = children(document, node).filter(row => document.localName(row) === "tr")
			const grid = child(document, node, "tblGrid")
			// The lowering bounded both (a grid past what a table holds is cut to its widest row).
			const columns = Math.min(
				MAX_TABLE_COLUMNS,
				Math.max(1, grid < 0 ? 0 : children(document, grid).length, ...rows.map(row => this.rowWidth(document, row)))
			)
			let out = this.plainTableStart(stream, columns)

			for (const row of rows) out += this.plainRow(stream, document, row, columns)

			return `${out}</table:table>`
		}

		if (local !== "p") return ""

		const pPr = child(document, node, "pPr")
		const styleId = pPr < 0 ? undefined : document.attribute(child(document, pPr, "pStyle"), "w:val")
		const style = styleId === undefined ? undefined : stream.context.paragraphStyle(styleId)
		const after: string[] = []
		const inner = this.plainInline(stream, document, node, after)

		return `<text:p${style === undefined ? "" : ` text:style-name="${escapeAttribute(style)}"`}>${inner}</text:p>${after.join("")}`
	}

	private plainTableStart(stream: Stream, columns: number): string {
		return `<table:table table:name="${escapeAttribute(stream.registry.name("Table", true))}"><table:table-column table:number-columns-repeated="${String(columns)}"/>`
	}

	// A row with its cells' text and paragraph styles only, as wide as the table's `columns`.
	private plainRow(stream: Stream, document: XmlDocument, row: number, columns: number): string {
		let cells = ""
		let used = 0

		for (const cell of children(document, row)) {
			if (document.localName(cell) !== "tc") continue

			const span = this.cellSpan(document, cell)
			const inner = children(document, cell)
				.filter(block => document.localName(block) === "p" || document.localName(block) === "tbl")
				.map(block => this.plainBlock(stream, document, block))
				.join("")

			cells += `<table:table-cell${span > 1 ? ` table:number-columns-spanned="${String(span)}"` : ""} office:value-type="string">${inner === "" ? "<text:p/>" : inner}</table:table-cell>`
			cells += "<table:covered-table-cell/>".repeat(span - 1)
			used += span
		}

		if (used < columns) cells += "<table:table-cell/>".repeat(columns - used)

		return `<table:table-row>${cells}</table:table-row>`
	}

	private rowWidth(document: XmlDocument, row: number): number {
		let width = 0

		for (const cell of children(document, row)) if (document.localName(cell) === "tc") width += this.cellSpan(document, cell)

		return width
	}

	private cellSpan(document: XmlDocument, cell: number): number {
		const tcPr = child(document, cell, "tcPr")
		const span = Number(tcPr < 0 ? "1" : (document.attribute(child(document, tcPr, "gridSpan"), "w:val") ?? "1"))

		return Number.isInteger(span) && span > 0 ? Math.min(span, MAX_TABLE_COLUMNS) : 1
	}

	private plainInline(stream: Stream, document: XmlDocument, node: number, after: string[]): string {
		let out = ""
		let spaces = 0
		let leading = true
		// Characters written: every so many, what the block holds is checked.
		let written = 0
		const flushSpaces = (): void => {
			if (spaces === 0) return

			if (leading) out += spaces === 1 ? "<text:s/>" : `<text:s text:c="${String(spaces)}"/>`
			else out += spaces === 1 ? " " : ` <text:s${spaces === 2 ? "" : ` text:c="${String(spaces - 1)}"`}/>`

			spaces = 0
		}
		const mark = (item: number): void => {
			const start = document.localName(item) === "bookmarkStart"
			const name = start
				? (document.attribute(item, "w:name") ?? "")
				: stream.context.bookmarkName(document, document.attribute(item, "w:id") ?? "")

			if (name === undefined) return

			flushSpaces()
			out += `<text:bookmark-${start ? "start" : "end"} text:name="${escapeAttribute(name)}"/>`
			// A space after the mark collapses into one before it.
			leading = true
		}
		const walk = (at: number): void => {
			for (let item = document.firstChildElement(at); item >= 0; item = document.nextSiblingElement(item)) {
				const local = document.localName(item)

				switch (local) {
					case "pPr":
					case "rPr":
						break
					case "del":
						for (const at of children(document, item)) if (isBookmark(document.localName(at))) mark(at)

						break
					case "bookmarkStart":
					case "bookmarkEnd":
						mark(item)
						break
					case "t":
						for (const character of document.textContent(item)) {
							if (character === " ") {
								spaces++

								continue
							}

							flushSpaces()

							// Charged with the block once written; refused here as soon as it outgrows one.
							if (++written % 65_536 === 0) this.spend(0, out.length)
							leading = false
							out += escapeText(character)
						}

						break
					case "tab":
						flushSpaces()
						out += "<text:tab/>"
						leading = false
						break
					case "br":
					case "cr":
						flushSpaces()
						out += "<text:line-break/>"
						leading = false
						break
					case "footnoteReference":
					case "endnoteReference": {
						const kind = local === "footnoteReference" ? "footnote" : "endnote"
						const id = document.attribute(item, "w:id") ?? ""
						const note = stream.context.note(kind, id)
						const notes = stream.context.notes

						if (note !== undefined && notes !== undefined) {
							flushSpaces()

							const shown = notes.citation(kind, id)

							if (notes.depth > 0 || stream.context.scope === "styles")
								out += escapeText(
									flattenedNote(
										(noteKind, noteId) => stream.context.note(noteKind, noteId),
										kind,
										id,
										"",
										() => this.lossy.add("nestedNote"),
										new Set(notes.open)
									)
								)
							else if (shown !== undefined) out += noteReference(kind, id, shown)
							else {
								notes.add(kind, id, undefined)
								notes.depth++
								notes.open.add(`${kind}:${id}`)

								let blocks: string

								try {
									blocks = children(note.document, note.node)
										.map(block => this.plainBlock(stream, note.document, block))
										.join("")
								} finally {
									notes.depth--
									notes.open.delete(`${kind}:${id}`)
								}

								out += `<text:note text:note-class="${kind}" text:id="${escapeAttribute(noteId(kind, id))}"><text:note-citation/><text:note-body>${blocks === "" ? "<text:p/>" : blocks}</text:note-body></text:note>`
							}

							leading = false
						}

						break
					}
					case "drawing": {
						// An equation: its formula object's frame.
						if (child(document, document.firstChildElement(item), "formula") >= 0) {
							flushSpaces()
							out += this.frame(document, item, stream)
							leading = false

							break
						}

						// Every text box and shape's text, after the paragraph.
						const boxes = (node: number): void => {
							for (const at of children(document, node)) {
								if (document.localName(at) === "txbxContent")
									for (const block of children(document, at)) after.push(this.plainBlock(stream, document, block))
								else boxes(at)
							}
						}

						boxes(item)

						break
					}
					default:
						walk(item)
				}
			}
		}

		walk(node)
		flushSpaces()

		return out
	}

	// --- Frames ---

	// A picture or a text box as a draw:frame: inline as a character, else anchored to its paragraph's
	// character where Word positions it, with its wrapping and distances; "" (counted) for what is neither.
	private frame(document: XmlDocument, drawing: number, stream: Stream | undefined): string {
		const holder = document.firstChildElement(drawing)

		if (holder < 0 || stream === undefined) return ""

		const inline = document.localName(holder) === "inline"
		const extent = child(document, holder, "extent")
		const width = Number(document.attribute(extent, "cx") ?? "0")
		const height = Number(document.attribute(extent, "cy") ?? "0")
		const docPr = child(document, holder, "docPr")
		const title = document.attribute(docPr, "title") ?? ""
		const description = document.attribute(docPr, "descr") ?? ""
		const graphic = new Map<string, string>()
		let anchor = ' text:anchor-type="as-char"'
		let position = ""
		let turned = ""
		// An anchored frame's offsets from where Word positions it (EMU), when it gives them.
		let offsetX: number | undefined
		let offsetY: number | undefined

		if (inline) {
			graphic.set("style:vertical-pos", "top")
			graphic.set("style:vertical-rel", "baseline")
		} else {
			anchor = ' text:anchor-type="char"'

			const horizontal = this.axis(document, child(document, holder, "positionH"), "H")
			const vertical = this.byMargin(document, child(document, holder, "positionV"), height)

			graphic.set("style:horizontal-pos", horizontal.pos)
			graphic.set("style:horizontal-rel", horizontal.rel)
			graphic.set("style:vertical-pos", vertical.pos)
			graphic.set("style:vertical-rel", vertical.rel)

			offsetX = horizontal.offset
			offsetY = vertical.offset

			if (offsetX !== undefined) position += ` svg:x="${cm(offsetX)}"`
			if (offsetY !== undefined) position += ` svg:y="${cm(offsetY)}"`

			this.wrap(document, holder, graphic)
		}

		for (const [side, attribute] of [
			["top", "distT"],
			["bottom", "distB"],
			["left", "distL"],
			["right", "distR"]
		] as const) {
			const value = Number(document.attribute(holder, attribute) ?? "0")

			if (value > 0) graphic.set(`fo:margin-${side}`, cm(value))
		}

		const titled = `${title === "" ? "" : `<svg:title>${escapeText(title)}</svg:title>`}${description === "" ? "" : `<svg:desc>${escapeText(description)}</svg:desc>`}`
		const drawn = children(document, holder).find(node => DRAWN.has(document.localName(node)))

		if (drawn !== undefined)
			return this.drawings.write(
				document,
				drawn,
				{ anchor, position, graphic, box: { x: offsetX ?? 0, y: offsetY ?? 0, cx: width, cy: height }, titled },
				this.drawingHost(stream)
			)

		const formula = child(document, holder, "formula")

		if (formula >= 0) {
			const path = this.formulaPath(document.attribute(formula, "id") ?? "")

			if (path === undefined) {
				const text = document.attribute(formula, "text") ?? ""

				if (text !== "") this.lossy.add("math")

				return escapeText(text)
			}

			const style = stream.registry.style("graphic", "fr", "", `<style:graphic-properties${graphicAttributes(graphic)}/>`)
			const name = stream.registry.name("Object", true)
			const replacement = `<draw:image xlink:href="./${escapeAttribute(replacementPath(path))}" xlink:type="simple" xlink:show="embed" xlink:actuate="onLoad"/>`

			return `<draw:frame draw:style-name="${escapeAttribute(style)}" draw:name="${escapeAttribute(name)}"${anchor} svg:width="${cm(width)}" svg:height="${cm(height)}"><draw:object xlink:href="./${escapeAttribute(path)}" xlink:type="simple" xlink:show="embed" xlink:actuate="onLoad"/>${replacement}${titled}</draw:frame>`
		}

		const box = child(document, holder, "txbxContent")
		let content: string

		if (box >= 0) {
			const markup = this.boxText(stream, document, box)
			const insets = child(document, holder, "bodyPr")

			for (const [side, attribute, fallback] of [
				["top", "tIns", 45_720],
				["bottom", "bIns", 45_720],
				["left", "lIns", 91_440],
				["right", "rIns", 91_440]
			] as const)
				graphic.set(`fo:padding-${side}`, cm(Number(document.attribute(insets, attribute) ?? String(fallback))))

			graphic.set("fo:border", document.attribute(child(document, holder, "line"), "value") ?? "none")

			const look = child(document, holder, "fill")
			const fill = document.attribute(look, "color")
			const opacity = document.attribute(look, "opacity")

			if (fill !== undefined) {
				graphic.set("draw:fill", "solid")
				graphic.set("draw:fill-color", fill)

				if (opacity !== undefined) graphic.set("draw:opacity", opacity)
			} else graphic.set("draw:fill", "none")

			content = `<draw:text-box>${markup === "" ? "<text:p/>" : markup}</draw:text-box>`
		} else {
			const blip = child(document, holder, "blip")
			const part = this.ids.pictures.get(document.attribute(blip, "r:embed") ?? "")

			if (part === undefined) {
				this.lossy.add("drawing")

				return ""
			}

			const path = this.mediaPath(part)

			this.pictureLook(document, holder, blip, part, graphic)

			// A turned picture: its unturned box turned about its centre (draw:transform), placed where Word places it.
			const turn = Number(document.attribute(child(document, holder, "xfrm"), "rot") ?? "0")

			if (Number.isFinite(turn) && turn % 21_600_000 !== 0) {
				const transform = boxAttributes({
					x: offsetX ?? 0,
					y: offsetY ?? 0,
					cx: width,
					cy: height,
					rot: turn,
					flipH: false,
					flipV: false
				}).find(attribute => attribute.name === "draw:transform")?.value

				if (typeof transform === "string") {
					position = ""
					turned = ` draw:transform="${escapeAttribute(transform)}"`
				}
			}

			content = `<draw:image xlink:href="${escapeAttribute(path)}" xlink:type="simple" xlink:show="embed" xlink:actuate="onLoad"/>`
		}

		const style = stream.registry.style("graphic", "fr", "", `<style:graphic-properties${graphicAttributes(graphic)}/>`)
		const name = stream.registry.name(box >= 0 ? "Frame" : "Image", true)

		return `<draw:frame draw:style-name="${escapeAttribute(style)}" draw:name="${escapeAttribute(name)}"${anchor}${position} svg:width="${cm(width)}" svg:height="${cm(height)}"${turned}>${content}${titled}</draw:frame>`
	}

	// The object directory an equation (a lowered formula id) is written to, once per equation; undefined for an id
	// lowering made none for.
	private formulaPath(id: string): string | undefined {
		let path = this.formulaPaths.get(id)

		if (path === undefined) {
			const formula = this.ids.formulas.get(id)

			if (formula === undefined) return undefined

			const content = encodeUtf8(formulaContent(formula.mathml))

			path = `Object ${String(this.drawings.objects.length + 1)}`
			this.drawings.objects.push({ path, content, mediaType: FORMULA_MEDIA_TYPE, replacement: encodeUtf8(formula.svg) })
			this.formulaPaths.set(id, path)
		}

		return path
	}

	// The package path a picture part is copied to.
	private mediaPath(part: string): string {
		let path = this.media.get(part)

		if (path === undefined) {
			const extension = (/\.([A-Za-z0-9]+)$/u.exec(part)?.[1] ?? "png").toLowerCase()

			path = `Pictures/${String(this.media.size + 1)}.${extension}`
			this.media.set(part, path)
		}

		return path
	}

	// A text box's blocks, by an emitter of its own (its lists and spans are its own); a run the emitter refuses as
	// plain blocks, counted.
	private boxText(stream: Stream, document: XmlDocument, box: number): string {
		const blocks = children(document, box)
		const nested = new OdfEmitter(stream.context)
		const notes = stream.context.notes?.size ?? 0

		try {
			return nested.blocks(document, blocks)
		} catch (error) {
			if (!(error instanceof OdtWriteRefusal)) throw error

			stream.context.notes?.rollback(notes)
			this.lossy.add("blockFormat")

			return blocks.map(block => this.plainBlock(stream, document, block)).join("")
		}
	}

	// What the drawing writer writes a stream's shapes, groups, charts and diagrams with. A shape holds paragraphs and
	// lists only (ODF 1.3 Part 3 §10.6.1): text holding a table is written as the paragraphs of its cells, counted.
	private drawingHost(stream: Stream): DrawingHost {
		return {
			style: (attributes, properties) => stream.registry.style("graphic", "gr", attributes, properties),
			text: (document, content) => {
				const notes = stream.context.notes?.size ?? 0
				const markup = this.boxText(stream, document, content)

				if (!markup.includes("<table:table")) return markup

				// The notes the discarded markup registered are written again with the paragraphs.
				stream.context.notes?.rollback(notes)
				this.lossy.add("drawing")

				const paragraphs: number[] = []
				const visit = (node: number): void => {
					for (const at of children(document, node)) {
						if (document.localName(at) === "p") paragraphs.push(at)
						else visit(at)
					}
				}

				visit(content)

				return paragraphs.map(paragraph => this.plainBlock(stream, document, paragraph)).join("")
			},
			picture: id => {
				const part = this.ids.pictures.get(id)

				return part === undefined ? undefined : this.mediaPath(part)
			},
			lose: (count = 1) => this.lossy.add("drawing", count)
		}
	}

	// A lowered picture's look as its frame's graphic properties: its adjustments (draw:image-opacity,
	// draw:color-mode, draw:luminance, draw:contrast), its crop (fo:clip, top, right, bottom and left in lengths of the
	// picture's own size, ODF 1.3 Part 3 §20.180) and its flips (style:mirror). A crop of a picture whose size no
	// header states, or one past the picture's edges, is counted.
	private pictureLook(document: XmlDocument, holder: number, blip: number, part: string, graphic: Map<string, string>): void {
		const number = (node: number, name: string): number => {
			const value = Number(document.attribute(node, name) ?? "0")

			return Number.isFinite(value) ? value : 0
		}
		const percent = (thousandths: number): string => `${String(Number((thousandths / 1000).toFixed(3)))}%`
		let lost = false

		for (let effect = document.firstChildElement(blip); effect >= 0; effect = document.nextSiblingElement(effect)) {
			switch (document.localName(effect)) {
				case "alphaModFix": {
					const amount = Math.min(100_000, Math.max(0, number(effect, "amt")))

					if (amount < 100_000) graphic.set("draw:image-opacity", percent(amount))

					break
				}
				case "grayscl":
					if (graphic.get("draw:color-mode") !== "mono") graphic.set("draw:color-mode", "greyscale")
					break
				case "biLevel":
					graphic.set("draw:color-mode", "mono")
					break
				case "lum": {
					const bright = Math.min(100_000, Math.max(-100_000, number(effect, "bright")))
					const contrast = Math.min(100_000, Math.max(-100_000, number(effect, "contrast")))

					if (bright !== 0) graphic.set("draw:luminance", percent(bright))
					if (contrast !== 0) graphic.set("draw:contrast", percent(contrast))

					break
				}
				default:
					break
			}
		}

		const crop = child(document, holder, "srcRect")

		if (crop >= 0) {
			const [left, top, right, bottom] = ["l", "t", "r", "b"].map(side => number(crop, side) / 100_000) as [
				number,
				number,
				number,
				number
			]
			const size = this.pictureSizes.get(part)

			if (size === undefined || !(size.width > 0) || !(size.height > 0)) lost = true
			else {
				// A negative side (the picture shrunk inside its frame) has no fo:clip form.
				if (left < 0 || top < 0 || right < 0 || bottom < 0) lost = true

				const length = (fraction: number, whole: number): string => cm(Math.max(0, fraction) * whole * EMU_PER_PT)

				graphic.set(
					"fo:clip",
					`rect(${length(top, size.height)}, ${length(right, size.width)}, ${length(bottom, size.height)}, ${length(left, size.width)})`
				)
			}
		}

		const xfrm = child(document, holder, "xfrm")
		const flipH = document.attribute(xfrm, "flipH") === "1"
		const flipV = document.attribute(xfrm, "flipV") === "1"

		if (flipH || flipV) graphic.set("style:mirror", flipH && flipV ? "horizontal vertical" : flipH ? "horizontal" : "vertical")
		if (lost) this.lossy.add("drawing")
	}

	// wp:positionH / wp:positionV as ODF's horizontal and vertical position and relation
	// (style:horizontal-pos, style:horizontal-rel, style:vertical-pos, style:vertical-rel).
	private axis(document: XmlDocument, node: number, axis: "H" | "V"): { pos: string; rel: string; offset?: number } {
		const from = document.attribute(node, "relativeFrom") ?? (axis === "H" ? "column" : "paragraph")
		const relations: Readonly<Record<string, string>> =
			axis === "H"
				? {
						page: "page",
						margin: "page-content",
						column: "paragraph",
						character: "char",
						leftMargin: "page-start-margin",
						rightMargin: "page-end-margin",
						insideMargin: "page-start-margin",
						outsideMargin: "page-end-margin"
					}
				: {
						page: "page",
						margin: "page-content",
						paragraph: "paragraph",
						line: "line",
						topMargin: "page",
						bottomMargin: "page",
						insideMargin: "page",
						outsideMargin: "page"
					}
		const rel = relations[from] ?? "paragraph"
		const alignNode = child(document, node, "align")

		if (alignNode >= 0) {
			const align = document.textContent(alignNode).trim()
			const positions: Readonly<Record<string, string>> =
				axis === "H"
					? { left: "left", center: "center", right: "right", inside: "inside", outside: "outside" }
					: { top: "top", center: "middle", bottom: "bottom", inside: "top", outside: "bottom" }

			return { pos: positions[align] ?? (axis === "H" ? "left" : "top"), rel }
		}

		const value = Number(document.textContent(child(document, node, "posOffset")))

		return { pos: axis === "H" ? "from-left" : "from-top", rel, offset: Number.isFinite(value) ? value : 0 }
	}

	// A wp:positionV as `axis` gives it. One from the page's top or bottom margin (ST_RelFromV topMargin, bottomMargin,
	// insideMargin, outsideMargin), which ODF has no relation for, as an offset from the page's top where the page's own
	// edge says something else: `height` tall, inside and outside as on an odd page. A page not known is counted.
	private byMargin(document: XmlDocument, node: number, height: number): { pos: string; rel: string; offset?: number } {
		const placed = this.axis(document, node, "V")
		const from = document.attribute(node, "relativeFrom") ?? ""
		const below = from === "bottomMargin"

		if (!below && from !== "topMargin" && from !== "insideMargin" && from !== "outsideMargin") return placed
		if (placed.pos === (below ? "bottom" : "top") || (!below && placed.offset !== undefined)) return placed

		const page = document === this.placed.document ? this.placed.pages.findLast(start => start.from <= node)?.page : undefined

		if (page === undefined) {
			this.lossy.add("drawing")

			return placed
		}

		this.placedByMargins = true

		const start = below ? (page.height - page.bottom) * EMU_PER_TWIP : 0
		const room = (below ? page.bottom : page.top) * EMU_PER_TWIP - height
		const offset = placed.offset ?? (placed.pos === "top" ? 0 : placed.pos === "middle" ? room / 2 : room)

		return { pos: "from-top", rel: "page", offset: start + offset }
	}

	// Word's wrapping as style:wrap and style:run-through.
	private wrap(document: XmlDocument, holder: number, graphic: Map<string, string>): void {
		const behind = document.attribute(holder, "behindDoc") === "1"

		for (const node of children(document, holder)) {
			const local = document.localName(node)

			if (local === "wrapTopAndBottom") {
				graphic.set("style:wrap", "none")

				return
			}

			if (local === "wrapSquare" || local === "wrapTight" || local === "wrapThrough") {
				const side = document.attribute(node, "wrapText") ?? "bothSides"

				graphic.set(
					"style:wrap",
					side === "left" ? "left" : side === "right" ? "right" : side === "largest" ? "dynamic" : "parallel"
				)

				// Contour wrapping: wrapped around the frame's box.
				if (local !== "wrapSquare") this.lossy.add("drawing")

				return
			}
		}

		graphic.set("style:wrap", "run-through")
		graphic.set("style:run-through", behind ? "background" : "foreground")
	}

	// --- Sections ---

	private masters(
		sections: readonly Section[],
		blocks: number,
		pageColor: string | undefined
	): {
		readonly layouts: string
		readonly pages: readonly MasterPage[]
		// The page style each block starting one starts.
		readonly starts: ReadonlyMap<number, PageStart>
	} {
		const { evenAndOddHeaders: evenAndOdd, mirrorMargins, gutterAtTop } = this.pkg.settings
		const layouts = new Map<string, string>()
		const pages = new Map<string, MasterPage>()
		const starts = new Map<number, PageStart>()
		const inherited = new Map<string, string>()
		let layoutMarkup = ""
		let previous: string | undefined
		// The size of the section before's pages.
		let size: readonly [width: number, height: number] = [0, 0]

		sections.forEach((section, k) => {
			const { sectPr, root } = section
			const value = (local: string, attribute: string): string | undefined =>
				root < 0 ? undefined : sectPr.attribute(child(sectPr, root, local), `w:${attribute}`)
			const number = (local: string, attribute: string, fallback: number): number => {
				const parsed = Number(value(local, attribute) ?? Number.NaN)

				return Number.isFinite(parsed) ? parsed : fallback
			}

			// Headers and footers a section does not name are the previous section's.
			if (root >= 0) {
				for (const reference of children(sectPr, root)) {
					const local = sectPr.localName(reference)

					if (local !== "headerReference" && local !== "footerReference") continue

					const part = this.headerParts.get(sectPr.attribute(reference, "r:id") ?? "")

					if (part !== undefined) inherited.set(`${local}:${sectPr.attribute(reference, "w:type") ?? "default"}`, part)
				}
			}

			const titlePage = root >= 0 && isOn(sectPr, child(sectPr, root, "titlePg"))
			const stories: [string, string, boolean][] = []

			for (const kind of ["header", "footer"] as const) {
				const reference = `${kind}Reference`
				const part = (type: string): string | undefined => inherited.get(`${reference}:${type}`)

				if (part("default") === undefined && part("even") === undefined && part("first") === undefined) continue

				const shown =
					part("default") !== undefined ||
					(evenAndOdd && part("even") !== undefined) ||
					(titlePage && part("first") !== undefined)

				stories.push([`style:${kind}`, part("default") ?? "", shown])

				// Even and first-page headers Word does not show (no w:evenAndOddHeaders, no w:titlePg) are kept, not
				// shown (style:display false, ODF 1.3 schema common-style-header-footer-attlist): their text stays in the file.
				// Ones it shows that the section has none for are empty: without them ODF shows the main one.
				if (part("even") !== undefined || (evenAndOdd && shown))
					stories.push([`style:${kind}-left`, part("even") ?? "", evenAndOdd])
				if (titlePage || part("first") !== undefined) stories.push([`style:${kind}-first`, part("first") ?? "", titlePage])
			}

			const header = stories.some(([element, , shown]) => shown && element.startsWith("style:header"))
			const footer = stories.some(([element, , shown]) => shown && element.startsWith("style:footer"))
			const width = number("pgSz", "w", 12_240)
			const height = number("pgSz", "h", 15_840)
			const gutter = number("pgMar", "gutter", 0)
			const bottom = Math.abs(number("pgMar", "bottom", 1440))
			const margin = Math.abs(number("pgMar", "top", 1440))
			// A gutter at the top (w:gutterAtTop) as far as the page keeps a line of text, as the layout sets it.
			const top = gutterAtTop
				? margin + Math.min(Math.max(0, gutter), Math.max(0, height - margin - bottom - PAGE_MIN_TWIPS))
				: margin
			const left = number("pgMar", "left", 1440) + (gutterAtTop ? 0 : gutter)
			const right = number("pgMar", "right", 1440)
			const headerDistance = Math.max(0, number("pgMar", "header", 720))
			const footerDistance = Math.max(0, number("pgMar", "footer", 720))
			const columns = number("cols", "num", 1)
			const format = NUMBER_FORMATS[value("pgNumType", "fmt") ?? "decimal"]
			// With a header, the page's top margin is the header's distance from the edge and the header area reaches down
			// to where the body starts (dynamic spacing: a taller header, or one starting below the body's top margin, pushes
			// the body down, as in Word).
			let properties = `fo:page-width="${pt(width)}" fo:page-height="${pt(height)}" style:print-orientation="${value("pgSz", "orient") === "landscape" ? "landscape" : "portrait"}"`

			properties += ` fo:margin-top="${pt(header ? headerDistance : top)}" fo:margin-bottom="${pt(footer ? footerDistance : bottom)}" fo:margin-left="${pt(Math.max(0, left))}" fo:margin-right="${pt(Math.max(0, right))}"`

			if (pageColor !== undefined) properties += ` fo:background-color="${pageColor}"`

			if (format !== undefined) properties += ` style:num-format="${format}"`
			else this.lossy.add("sectionLayout")

			if (columns > 1 && value("cols", "equalWidth") === "0") this.lossy.add("sectionLayout")

			for (const local of ["pgBorders", "lnNumType", "vAlign", "textDirection", "bidi", "rtlGutter"])
				if (root >= 0 && child(sectPr, root, local) >= 0) this.lossy.add("sectionLayout")

			const start = value("pgNumType", "start")

			if (start !== undefined && (k > 0 || start !== "1")) this.lossy.add("sectionLayout")

			const separator = columns > 1 && isOn(sectPr, child(sectPr, root, "cols"), "w:sep", false)
			const columnsMarkup =
				columns > 1
					? `<style:columns fo:column-count="${String(Math.min(columns, 50))}" fo:column-gap="${pt(number("cols", "space", 720))}"${separator ? `>${COLUMN_SEPARATOR}</style:columns>` : "/>"}`
					: ""
			const area = (distance: number, edge: number, side: "bottom" | "top"): string =>
				`<style:header-footer-properties fo:min-height="${pt(Math.max(0, edge - distance))}" fo:margin-${side}="0pt" style:dynamic-spacing="true"/>`
			const layout =
				`<style:page-layout-properties ${properties}${columnsMarkup === "" ? "/>" : `>${columnsMarkup}</style:page-layout-properties>`}` +
				(header ? `<style:header-style>${area(headerDistance, top, "bottom")}</style:header-style>` : "") +
				(footer ? `<style:footer-style>${area(footerDistance, bottom, "top")}</style:footer-style>` : "")
			let layoutName = layouts.get(layout)

			if (layoutName === undefined) {
				layoutName = this.names.name(`pm${String(layouts.size + 1)}`)
				layouts.set(layout, layoutName)
				layoutMarkup += `<style:page-layout style:name="${escapeAttribute(layoutName)}"${mirrorMargins ? ' style:page-usage="mirrored"' : ""}>${layout}</style:page-layout>`
			}

			const key = `${layoutName}\u0000${stories.map(([element, part, shown]) => `${element}=${part}=${String(shown)}`).join("\u0000")}`
			const margins: PageMargins = { height, top, bottom }
			let page = pages.get(key)

			if (page === undefined) {
				page = {
					name: this.names.name(pages.size === 0 ? "Standard" : `MP${String(pages.size + 1)}`),
					layout: layoutName,
					page: margins,
					stories
				}
				pages.set(key, page)
			}

			const type = value("type", "val") ?? "nextPage"
			const sameSize = Math.abs(width - size[0]) < 1 && Math.abs(height - size[1]) < 1

			size = [width, height]

			// ODF changes page style at a page break only: a continuous section break keeps the page style it is in. One to
			// pages of another size starts a page, as in Word.
			if (k > 0 && sameSize && (type === "continuous" || type === "nextColumn")) {
				if (page.name !== previous) this.lossy.add("sectionLayout")

				return
			}

			if (type === "evenPage" || type === "oddPage") this.lossy.add("sectionLayout")

			if (section.first < blocks) starts.set(section.first, { name: page.name, page: margins })

			previous = page.name
		})

		return { layouts: layoutMarkup, pages: [...pages.values()], starts }
	}

	// --- Package ---

	// The core properties (ECMA-376 Part 2 §11) as meta.xml's (Part 3 §4.3), read before the body: fields showing them
	// stay live only where meta.xml holds them.
	private async readProperties(): Promise<void> {
		const part = "docProps/core.xml"

		if (!this.pkg.has(part)) return

		let document: XmlDocument

		try {
			document = await this.pkg.xml(part)
		} catch {
			return
		}

		const root = document.documentElement()
		const value = (local: string): string | undefined => {
			const node = child(document, root, local)
			const text = node < 0 ? "" : document.textContent(node).trim()

			return text === "" ? undefined : text
		}
		// W3CDTF as xsd:dateTime without its zone, as LibreOffice writes meta.xml's dates.
		const date = (local: string): string | undefined => {
			const text = value(local)
			const match = text === undefined ? null : /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?/u.exec(text)

			return match?.[0]
		}
		const fields: [string, string | undefined][] = [
			["dc:title", value("title")],
			["dc:subject", value("subject")],
			["dc:description", value("description")],
			["meta:initial-creator", value("creator")],
			["meta:keyword", value("keywords")],
			["dc:creator", value("lastModifiedBy")],
			["meta:creation-date", date("created")],
			["dc:date", date("modified")],
			["meta:print-date", date("lastPrinted")]
		]

		this.pkg.release(part)

		for (const [name, text] of fields) if (text !== undefined) this.properties.set(name, text)
	}

	private metaXml(): string | undefined {
		if (this.properties.size === 0) return undefined

		let inner = ""

		for (const [name, text] of this.properties) inner += `<${name}>${escapeText(text)}</${name}>`

		return `${XML_DECLARATION}<office:document-meta ${ROOT_NAMESPACES} office:version="1.3"><office:meta>${inner}</office:meta></office:document-meta>`
	}

	private async packageOf(
		content: readonly Uint8Array[],
		styles: string,
		settings: string,
		meta: string | undefined
	): Promise<Uint8Array> {
		const streams: [string, Uint8Array][] = [
			["styles.xml", encodeUtf8(styles)],
			["settings.xml", encodeUtf8(settings)],
			...(meta === undefined ? [] : ([["meta.xml", encodeUtf8(meta)]] as [string, Uint8Array][]))
		]
		const opc = this.pkg.opc
		// Pictures go across as their compressed entries, renamed (never held or deflated again); one the archive does
		// not hold as written is read and stored. A renamed copy is not checked as it is written, so each is first
		// inflated and CRC-checked in a stream: a damaged picture refuses the conversion as reading it would.
		const pictures: { name: string; item: ZipPlanItem; type: string }[] = []

		// The body and the master pages' stories are charged as written: content.xml's head, settings and metadata.
		this.spend((content[0]?.length ?? 0) + streams.slice(1).reduce((sum, [, bytes]) => sum + bytes.length, 0))

		for (const [part, path] of this.media) {
			await turn(this.job)

			const type = IMAGE_TYPES[path.slice(path.lastIndexOf(".") + 1)] ?? "application/octet-stream"
			const entry = opc.archived(part)

			if (entry !== undefined) {
				this.spend(entry.compressedSize)
				await opc.zip.verify(entry, this.job?.aborting)
				pictures.push({ name: path, item: { kind: "copy", entry, name: path }, type })

				continue
			}

			const bytes = await opc.read(part)

			this.spend(bytes.length)
			pictures.push({ name: path, item: { kind: "data", name: path, bytes, compress: deflatesWell(type) }, type })
		}

		// Chart and formula objects (ODF 1.3 Part 2 §4.3: a sub-document's directory, its own media type).
		const objects = this.drawings.objects

		for (const object of objects) this.spend(object.content.length + (object.replacement?.length ?? 0))

		const manifest =
			`${XML_DECLARATION}<manifest:manifest xmlns:manifest="urn:oasis:names:tc:opendocument:xmlns:manifest:1.0" manifest:version="1.3">` +
			`<manifest:file-entry manifest:full-path="/" manifest:version="1.3" manifest:media-type="${MEDIA_TYPE}"/>` +
			["content.xml", ...streams.map(([name]) => name)]
				.map(name => `<manifest:file-entry manifest:full-path="${name}" manifest:media-type="text/xml"/>`)
				.join("") +
			pictures
				.map(
					picture =>
						`<manifest:file-entry manifest:full-path="${escapeAttribute(picture.name)}" manifest:media-type="${picture.type}"/>`
				)
				.join("") +
			objects
				.map(
					object =>
						`<manifest:file-entry manifest:full-path="${escapeAttribute(object.path)}/" manifest:version="1.3" manifest:media-type="${object.mediaType}"/>` +
						`<manifest:file-entry manifest:full-path="${escapeAttribute(object.path)}/content.xml" manifest:media-type="text/xml"/>` +
						(object.replacement === undefined
							? ""
							: `<manifest:file-entry manifest:full-path="${escapeAttribute(replacementPath(object.path))}" manifest:media-type="image/svg+xml"/>`)
				)
				.join("") +
			"</manifest:manifest>"
		const sink = memorySink()
		const deflate = nativeDeflate()
		const deflateChunks = nativeDeflateChunks()

		await writeZip(
			{
				items: [
					// mimetype first and stored (ODF 1.3 Part 2 §3.3).
					{ kind: "data", name: "mimetype", bytes: encodeUtf8(MEDIA_TYPE), compress: false },
					{ kind: "data", name: "content.xml", bytes: BytePieces.of(content), compress: true },
					...streams.map(([name, bytes]) => ({ kind: "data" as const, name, bytes, compress: true })),
					...pictures.map(picture => picture.item),
					...objects.flatMap(object => [
						{ kind: "data" as const, name: `${object.path}/content.xml`, bytes: object.content, compress: true },
						...(object.replacement === undefined
							? []
							: [{ kind: "data" as const, name: replacementPath(object.path), bytes: object.replacement, compress: true }])
					]),
					{ kind: "data", name: "META-INF/manifest.xml", bytes: encodeUtf8(manifest), compress: true }
				]
			},
			pictures.some(picture => picture.item.kind === "copy") ? opc.zip : null,
			sink,
			{
				level: 6,
				...(deflate === undefined ? {} : { deflate }),
				...(deflateChunks === undefined ? {} : { deflateChunks }),
				...(this.job === undefined ? {} : { slicing: this.job.aborting })
			}
		)

		return sink.bytes()
	}
}

export async function docxToOdt(source: Uint8Array, options: ToOdtOptions): Promise<{ bytes: Uint8Array; lossy: LossyCounts }> {
	const job = jobOf(options.turns)

	try {
		const opened = await openDocxPackage(bytesSource(source), job === undefined ? {} : { slicing: job.aborting })

		// A Word 97–2003 document under a .docx name (the viewer sniffs it too): converted to its package first.
		if (!opened.ok && opened.reason === "legacyBinary") {
			const converted = await docToDocx(source, options)
			const inner = await docxToOdt(converted.bytes, options)

			for (const feature of converted.lossy.report("doc", "docx").features) inner.lossy.add(feature.kind, feature.count)

			return inner
		}

		if (!opened.ok) throw new TextConversionError(DOCX_REFUSALS[opened.reason] ?? "corrupt", opened.message)

		const lossy = new LossyCounts()

		return { bytes: await new Converter(opened.package, lossy, job).run(), lossy }
	} catch (error) {
		if (error instanceof RtfAborted) throw new TextConversionError("aborted", "aborted")
		if (error instanceof TextConversionError) throw error

		throw new TextConversionError("corrupt", error instanceof Error ? `${error.name}: ${error.message}` : String(error))
	}
}
