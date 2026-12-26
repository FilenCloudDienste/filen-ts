import { appendAll } from "../arrays"
import {
	ZipError,
	sliceClock,
	type ByteSource,
	type SliceClock,
	type Slicing,
	type ZipArchive,
	type ZipEntry,
	type ZipLimits
} from "../opc/index"
import { runSliced } from "../slicing"
import type { LinkedPart } from "../opc/package"
import { METHOD_STORED } from "../opc/zipReader"
import {
	OdfPackage,
	OdfStyleResolver,
	OdfStyleSheet,
	OdfTreeError,
	canonicalAttributes,
	elementName,
	locateBody,
	parseLength,
	readContentPrologue,
	type ContentPrologue,
	type OdfStyle
} from "../odf/index"
import { ODF_LINE_GAP, ODF_OBJECT_LINES, ODF_PADDING, ODF_STYLE_NS } from "../docx/layout/geometry"
import { metaTitle } from "../odf/meta"
import { packagePart } from "../odp/read/fills"
import { FORMULA_MEDIA_TYPE } from "../convert/text/odtMath"
import { baseFontSize, mathmlContent } from "../math/mathml"
import { OMML_NAMESPACE, writeOmml } from "../math/ommlWriter"
import {
	Namespaces,
	NodeKind,
	XmlError,
	assertWellFormed,
	assertWellFormedSliced,
	decodeCharacterData,
	decodeUtf8,
	encodeUtf8,
	escapeText,
	parseXml,
	transcodeUtf16,
	type XmlDocument
} from "../xml/index"
import { concatBytes, indexOfBytes } from "../xml/bytes"
import { paragraph } from "./flow"
import { hyphenationSettings } from "./hyphenation"
import { NOTE_RESTARTS, NUMBER_FORMATS } from "./numberFormats"
import {
	cropped,
	IMAGE_KINDS,
	imageKind,
	jpegHeaderEnd,
	packagePath,
	pictureSize,
	SNIFF_LENGTH,
	type ImageKind,
	type PictureSize
} from "./frames"
import { GeometryError } from "./geometry"
import { readContentPrologueSliced } from "../odf/prologue"
import { BodyFlow } from "./pages"
import { BodyScanner, OdtScanError, type BodyBatch } from "./scan"
import { commentParaId, Translator, type TranslatorSettings } from "./translator"
import type { OdtOrigin, OdtTranslateResult, OdtTranslation } from "./types"
import { PART_NAMESPACES, REL, twips, XML_DECLARATION } from "./wml"

const CORE_PROPERTIES_NS = "http://schemas.openxmlformats.org/package/2006/metadata/core-properties"
const CORE_PROPERTIES_REL = "http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties"
const CORE_PROPERTIES_OVERRIDE =
	'<Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/>'

export interface OdtTranslateOptions {
	readonly slicing?: Slicing
	readonly limits?: Partial<ZipLimits>
	// Every stream read is checked for every well-formedness rule (a written file's proof), not only its structure.
	readonly strict?: boolean
}

// Automatic styles, their resolutions and mappings kept while translating (a body uses most of its automatic styles
// once, in order: past this many, the oldest are let go and read again if a later block asks).
const KEEP_STYLES = 512

// Streams that are never pictures.
function mayBePicture(name: string): boolean {
	return !(
		name.endsWith("/") ||
		name.endsWith(".xml") ||
		name === "mimetype" ||
		name.startsWith("META-INF/") ||
		name.startsWith("Configurations2/") ||
		name.startsWith("Thumbnails/") ||
		name.startsWith("Basic/") ||
		name.startsWith("Scripts/")
	)
}

// A formula object's MathML read no further than this.
const MAX_FORMULA_BYTES = 16 * 1024 * 1024
// All formula objects' streams read no further than this together.
const MAX_FORMULAS_BYTES = 64 * 1024 * 1024
// Formula objects tried as equations (read or not); past this many, formulas show their replacement pictures.
const MAX_FORMULAS = 10_000

// The package's formula objects (ODF 1.3 Part 3 §16, a directory whose manifest media type is a formula) as the
// equations they show (an inline m:oMath, its runs at the formula's size: its own, else its settings' base size), by
// directory. Only those a frame anchored as a character names are read, as the streams naming them are; one that does
// not read as MathML is left out (its frame keeps the replacement picture).
class FormulaReader {
	private readonly odf: OdfPackage
	private readonly clock: SliceClock | undefined
	// Formula object directories by path, without the trailing slash.
	private readonly directories = new Set<string>()
	private readonly tried = new Set<string>()
	private bytes = 0

	constructor(odf: OdfPackage, clock: SliceClock | undefined) {
		this.odf = odf
		this.clock = clock

		for (const entry of odf.manifest?.entries ?? []) {
			if (entry.mediaType === FORMULA_MEDIA_TYPE && entry.fullPath.endsWith("/") && entry.fullPath !== "/")
				this.directories.add(entry.fullPath.slice(0, -1))
		}
	}

	// The formulas named by the draw:object elements from node `first` up to those starting at `end`, into `into`.
	async read(document: XmlDocument, namespaces: Namespaces, first: number, end: number, into: Map<string, string>): Promise<void> {
		if (this.directories.size === 0) return

		for (let node = Math.max(0, first); node < document.count && document.start(node) < end; node++) {
			if (document.kinds[node] !== NodeKind.Element || document.localName(node) !== "object") continue
			if (elementName(document, namespaces, node) !== "draw:object") continue

			const frame = document.parent(node)

			if (frame < 0 || elementName(document, namespaces, frame) !== "draw:frame") continue
			if (canonicalAttributes(document, namespaces, frame).get("text:anchor-type") !== "as-char") continue

			const href = canonicalAttributes(document, namespaces, node).get("xlink:href")
			const path = href === undefined ? undefined : packagePath(href)
			const directory = path === undefined ? undefined : path.endsWith("/") ? path.slice(0, -1) : path

			if (directory === undefined || !this.directories.has(directory) || this.tried.has(directory)) continue
			if (this.tried.size >= MAX_FORMULAS) return

			this.tried.add(directory)

			const omml = await this.formula(directory)

			if (omml !== undefined) into.set(directory, omml)
		}
	}

	private async part(path: string): Promise<XmlDocument | undefined> {
		const entry = this.odf.archive.get(path)

		if (entry === undefined || entry.uncompressedSize > MAX_FORMULA_BYTES || this.bytes + entry.uncompressedSize > MAX_FORMULAS_BYTES)
			return undefined

		this.bytes += entry.uncompressedSize

		return this.odf.xml(path, this.clock)
	}

	private async formula(directory: string): Promise<string | undefined> {
		try {
			const content = await this.part(`${directory}/content.xml`)
			const formula = content === undefined ? undefined : mathmlContent(content)

			if (formula === undefined) return undefined

			let size = formula.size

			if (size === undefined) {
				const settings = await this.part(`${directory}/settings.xml`)

				size = settings === undefined ? undefined : baseFontSize(settings)
			}

			// w:sz in half-points.
			const halves = size === undefined ? 0 : Math.max(2, Math.min(3276, Math.round(size / 50)))
			const runProperties = halves === 0 ? "" : `<w:rPr><w:sz w:val="${String(halves)}"/><w:szCs w:val="${String(halves)}"/></w:rPr>`
			const omml = writeOmml(formula.content, { display: false, runProperties })

			return omml.replace(/^<m:oMath>/u, `<m:oMath xmlns:m="${OMML_NAMESPACE}">`)
		} catch (error) {
			// Objects nested deeper than an equation is written (RangeError), or a part that does not read.
			if (!(error instanceof RangeError || error instanceof XmlError || error instanceof ZipError)) throw error

			return undefined
		}
	}
}

// The first `length` bytes of a stream (fewer where it is shorter), inflating no further than they reach; none of a
// damaged one.
async function head(archive: ZipArchive, name: string, clock: SliceClock | undefined, length = SNIFF_LENGTH): Promise<Uint8Array> {
	const entry = archive.get(name)

	if (entry === undefined) return new Uint8Array(0)

	try {
		if (entry.method === METHOD_STORED) {
			const { dataOffset } = await archive.layout(entry)

			return await archive.source.read(dataOffset, Math.min(length, entry.compressedSize))
		}

		// A step can inflate nothing (a stored deflate block not yet whole) or less than the sniff needs: chunks are
		// copied in (each is the caller's only until the stream moves on) until it is held.
		const out = new Uint8Array(Math.min(length, entry.uncompressedSize))
		let held = 0

		for await (const chunk of archive.stream(entry, clock)) {
			const take = Math.min(chunk.length, out.length - held)

			out.set(chunk.subarray(0, take), held)
			held += take

			if (held === out.length) break
		}

		return out.subarray(0, held)
	} catch (error) {
		if (error instanceof ZipError) return new Uint8Array(0)

		throw error
	}
}

// How far into a JPEG its frame header is looked for: EXIF (with its thumbnail), ICC and other application segments
// come first, each at most 64 KiB.
const JPEG_HEADER_LIMIT = 1024 * 1024

// A JPEG's own size where its frame header may lie past its first bytes: its segments are walked by their lengths, the
// prefix read again longer (doubling) until the header is in it.
export async function jpegSize(archive: ZipArchive, name: string, clock: SliceClock | undefined): Promise<PictureSize | undefined> {
	let held = await head(archive, name, clock)

	for (;;) {
		const end = jpegHeaderEnd(held)

		if (typeof end === "number") return pictureSize(held.subarray(0, end))
		if (end.need > JPEG_HEADER_LIMIT) return undefined

		const longer = await head(archive, name, clock, Math.min(JPEG_HEADER_LIMIT, Math.max(end.need + SNIFF_LENGTH, held.length * 2)))

		// The stream ends before the header.
		if (longer.length <= held.length) return undefined

		held = longer
	}
}

// Whether any graphic style of the document crops (fo:clip, Part 3 §20.179): the own size of any picture may then
// matter, else only a bitmap fill's (fillPictures).
function cropsPictures(sheet: OdfStyleSheet): boolean {
	const crops = (style: OdfStyle | undefined): boolean => cropped(style?.properties.get("graphic")?.attributes.get("fo:clip"))

	if (crops(sheet.defaults.get("graphic"))) return true

	for (const style of sheet.commonStyles("graphic")) if (crops(style)) return true

	for (const scope of ["styles", "content"] as const) {
		for (const name of sheet.automaticNames("graphic", scope)) if (crops(sheet.style("graphic", name, scope))) return true
	}

	return false
}

// The package entries the bitmap fills name (§16.42 draw:fill-image), as resourceFill looks up their sizes: a tile sized
// by a length scales by its picture's own size.
function fillPictures(sheet: OdfStyleSheet): Set<string> {
	const names = new Set<string>()

	for (const element of sheet.drawResources.get("draw:fill-image")?.values() ?? []) {
		const part = packagePart(element.attributes.get("xlink:href"))

		if (part !== undefined) names.add(part.slice(1))
	}

	return names
}

export function configBoolean(settings: XmlDocument | undefined, name: string): boolean | undefined {
	if (settings === undefined) return undefined

	const namespaces = new Namespaces(settings)
	const stack = [settings.documentElement()]

	while (stack.length > 0) {
		const node = stack.pop() ?? -1

		for (let child = settings.firstChildElement(node); child >= 0; child = settings.nextSiblingElement(child)) {
			if (elementName(settings, namespaces, child) === "config:config-item") {
				const attributes = settings.attributes(child)

				if (attributes.some(attribute => attribute.name.endsWith("name") && attribute.value === name)) {
					const value = settings.textContent(child).trim()

					return value === "true" ? true : value === "false" ? false : undefined
				}
			} else {
				stack.push(child)
			}
		}
	}

	return undefined
}

function failure(reason: "malformed", error: Error): OdtTranslateResult {
	return { ok: false, reason, message: error.message }
}

function isDamage(error: unknown): error is Error {
	return (
		error instanceof XmlError ||
		error instanceof ZipError ||
		error instanceof OdtScanError ||
		error instanceof OdfTreeError ||
		error instanceof GeometryError
	)
}

// Translates an ODF text document into a WordprocessingML package held in memory. content.xml is read once,
// streamed: its prologue (automatic styles) first, then the body a batch of top-level blocks at a time.
async function wellFormed(document: XmlDocument, clock: SliceClock | undefined): Promise<void> {
	if (clock === undefined) assertWellFormed(document)
	else await assertWellFormedSliced(document, clock)
}

export async function translateOdt(source: ByteSource, options: OdtTranslateOptions = {}): Promise<OdtTranslateResult> {
	const opened = await OdfPackage.open(source, {
		kinds: ["text", "text-master", "text-web"],
		...(options.limits === undefined ? {} : { limits: options.limits })
	})

	if (!opened.ok) {
		return {
			ok: false,
			reason: opened.reason,
			message: opened.message,
			...(opened.encryption === undefined ? {} : { encryption: opened.encryption })
		}
	}

	try {
		return await translate(opened.package, options)
	} catch (error) {
		if (isDamage(error)) return failure("malformed", error)

		throw error
	}
}

const OOO_NS = "http://openoffice.org/2004/office"

// The items of settings.xml's "ooo:configuration-settings" set (its prefix resolved, as LibreOffice reads it), by name;
// undefined when the document has none.
function configurationSettings(settings: XmlDocument | undefined): Map<string, string> | undefined {
	if (settings === undefined) return undefined

	const namespaces = new Namespaces(settings)

	for (let block = settings.firstChildElement(settings.documentElement()); block >= 0; block = settings.nextSiblingElement(block)) {
		if (elementName(settings, namespaces, block) !== "office:settings") continue

		for (let set = settings.firstChildElement(block); set >= 0; set = settings.nextSiblingElement(set)) {
			if (elementName(settings, namespaces, set) !== "config:config-item-set") continue

			const name = canonicalAttributes(settings, namespaces, set).get("config:name") ?? ""
			const colon = name.indexOf(":")

			if (name.slice(colon + 1) !== "configuration-settings" || namespaces.uri(set, name.slice(0, Math.max(0, colon))) !== OOO_NS) {
				continue
			}

			const items = new Map<string, string>()

			for (let item = settings.firstChildElement(set); item >= 0; item = settings.nextSiblingElement(item)) {
				const itemName = canonicalAttributes(settings, namespaces, item).get("config:name")

				if (elementName(settings, namespaces, item) === "config:config-item" && itemName !== undefined) {
					items.set(itemName, settings.textContent(item).trim())
				}
			}

			return items
		}
	}

	return undefined
}

// Whether LibreOffice adds a font's line gap (external leading) under each line (ODF_LINE_GAP; measured, LibreOffice
// 7.5). A document without its configuration gets a new document's: external leading on, the high-resolution layout,
// no forced zero leading. One with it, as an older document, has external leading off unless AddExternalLeading says
// true, and the high-resolution layout's zero leading unless UnxForceZeroExtLeading says false.
function lineGap(configuration: ReadonlyMap<string, string> | undefined): "below" | "none" {
	if (configuration === undefined) return "below"

	if (configuration.get("AddExternalLeading") !== "true") return "none"

	return configuration.get("PrinterIndependentLayout") === "high-resolution" && configuration.get("UnxForceZeroExtLeading") !== "false"
		? "none"
		: "below"
}

async function translate(odf: OdfPackage, options: OdtTranslateOptions): Promise<OdtTranslateResult> {
	const clock = options.slicing === undefined ? undefined : sliceClock(options.slicing)
	const styles = await odf.xml("styles.xml", clock)

	if (options.strict === true && styles !== undefined) await wellFormed(styles, clock)

	let settingsXml: XmlDocument | undefined

	try {
		settingsXml = await odf.xml("settings.xml", clock)
	} catch (error) {
		if (!(error instanceof XmlError || error instanceof ZipError)) throw error
	}

	const title = await metaTitle(odf, clock)
	const settings: TranslatorSettings = {
		tabsRelativeToIndent: configBoolean(settingsXml, "TabsRelativeToIndent") ?? true,
		keepAtMost: KEEP_STYLES
	}
	// Drawing shapes stay on their anchor's page (ODF 1.3 Part 3 §20.267, style:flow-with-text false) unless the
	// document lets LibreOffice place them past it.
	const floatsOnPage = !(configBoolean(settingsXml, "DoNotCaptureDrawObjsOnPage") ?? false)
	const gap = lineGap(configurationSettings(settingsXml))
	const kinds = new Map<string, ImageKind>()
	const sizes = new Map<string, PictureSize>()
	// JPEGs whose frame header lies past their first bytes (EXIF first): sized where a style crops or a bitmap fill names them.
	const unsized: string[] = []
	// Those of them read to no size (header past the limit, truncated stream).
	const unsizable = new Set<string>()

	for (const entry of odf.archive.entries) {
		if (!mayBePicture(entry.name) || kinds.size >= 10_000) continue

		const bytes = await head(odf.archive, entry.name, clock)
		const size = pictureSize(bytes)
		const kind = imageKind(bytes)

		kinds.set(entry.name, kind)

		if (size !== undefined) sizes.set(entry.name, size)
		else if (kind === "jpeg" && bytes.length === SNIFF_LENGTH) unsized.push(entry.name)
	}

	const formulaReader = new FormulaReader(odf, clock)
	// Those the header and footer frames name (styles.xml).
	const formulas = new Map<string, string>()

	if (styles !== undefined) await formulaReader.read(styles, new Namespaces(styles), 0, Infinity, formulas)

	const content = odf.archive.get("content.xml")

	if (content === undefined) throw new OdtScanError("The package has no content.xml")

	let translator: Translator | undefined
	let scanner: BodyScanner | undefined
	// Body batches taken so far.
	let taken = 0
	let streamedEnds: ReadonlySet<string> | undefined
	const body = new BodyFlow()
	const origins: OdtOrigin[] = []
	let originsExact = true
	const start = async (prologue: ContentPrologue): Promise<Translator> => {
		const sheet = clock === undefined ? new OdfStyleSheet(styles, prologue) : await OdfStyleSheet.build(styles, prologue, clock)
		sheet.keepAtMost = KEEP_STYLES

		if (unsized.length > 0) {
			const wanted = cropsPictures(sheet) ? undefined : fillPictures(sheet)

			for (const name of unsized) {
				if (wanted?.has(name) === false) continue

				const size = await jpegSize(odf.archive, name, clock)

				if (size === undefined) unsizable.add(name)
				else sizes.set(name, size)
			}
		}

		unsized.length = 0

		const created = new Translator(odf, sheet, new OdfStyleResolver(sheet, { keepAtMost: KEEP_STYLES }), settings)

		for (const [name, kind] of kinds) created.frames.kinds.set(name, kind)
		for (const [name, size] of sizes) created.frames.sizes.set(name, size)
		for (const [path, omml] of formulas) created.frames.formulas.set(path, omml)

		created.pages.body = body
		// The page colour comes before w:body (CT_Document): the first page's, known once the first block is.
		body.opening = () => `${created.pages.backgroundXml}<w:body>`
		created.document = prologue.document
		created.namespaces = prologue.namespaces

		return created
	}
	const take = async (batches: readonly BodyBatch[]): Promise<void> => {
		if (translator === undefined) return

		// A batch with the whole body in it: none came before, and the body ends in it.
		const whole = taken === 0 && batches.length === 1 && (scanner === undefined || scanner.finished)

		for (const batch of batches) {
			taken++
			translator.document = batch.document
			translator.namespaces = batch.namespaces
			translator.scope = "content"

			// Whether an index may be a TOC field depends on marks anywhere in content.xml (indexes.ts), settled before
			// the first batch with an index is translated: from that batch where it is the whole body or holds marks,
			// else from the stream.
			if (translator.tocMarks === undefined) {
				const names = translator.tocNames()

				if (names.marks) translator.tocMarks = true
				else if (names.index) translator.tocMarks = whole ? false : await streamHoldsTocMarks(odf.archive, content, clock)
			}

			// Whether a named annotation marks a range depends on its end, which may be in a later batch.
			if (streamedEnds === undefined) {
				const { named, ended } = translator.annotationsHeld()

				if (!whole && [...named].some(name => !ended.has(name)))
					streamedEnds = await streamAnnotationEnds(odf.archive, content, clock)

				translator.annotationEnds = streamedEnds ?? ended
			}

			const last = batch.blocks.at(-1)

			if (last !== undefined)
				await formulaReader.read(
					batch.document,
					batch.namespaces,
					batch.blocks[0]?.node ?? 0,
					batch.document.end(last.node),
					translator.frames.formulas
				)

			for (const block of batch.blocks) {
				if (clock?.due === true) await clock.pause()

				let first = body.count
				let state = translator.blockState()

				body.begin()
				translator.blockBase = block.start - batch.document.start(block.node)
				await runSliced(translator.blockSteps(block.node, body), clock)
				translator.blockBase = undefined

				// The paragraph a section ends in after a table is of neither the table nor what starts the next section: a block of
				// its own, of no element.
				if (body.carriers.has(first)) {
					const at = origins.findLastIndex(origin => origin.count > 0) + 1
					const end = origins[at - 1]?.end ?? block.start

					origins.splice(at, 0, {
						stream: "content.xml",
						start: end,
						end,
						part: "word/document.xml",
						first: first++,
						count: 1,
						lossy: [],
						state: origins[at]?.state ?? state
					})
					state = undefined
				}

				origins.push({
					stream: "content.xml",
					start: block.start,
					end: block.end,
					part: "word/document.xml",
					first,
					count: body.count - first,
					lossy: translator.takeLossy(),
					state
				})
			}

			if (clock?.due === true) await clock.pause()
		}
	}

	body.writer.add(`${XML_DECLARATION}<w:document ${PART_NAMESPACES}>`)

	// The stream until office:body is located, then the body through the scanner.
	let prefix = new Uint8Array(0)
	let offset = 0
	let looked = 0

	for await (const chunk of odf.archive.stream(content, clock)) {
		if (scanner !== undefined) {
			await take(scanner.push(chunk, offset))
			offset += chunk.length

			continue
		}

		const grown = new Uint8Array(prefix.length + chunk.length)

		grown.set(prefix)
		grown.set(chunk, prefix.length)
		prefix = grown
		offset += chunk.length

		if (indexOfBody(prefix, Math.max(0, looked - 8)) < 0) {
			looked = prefix.length

			continue
		}

		looked = prefix.length

		const located = locateBody(prefix)

		if (located === undefined) continue

		const head = prefix.subarray(0, Math.min(prefix.length, located.bodyStart + 64))

		const prologue = clock === undefined ? readContentPrologue(head) : await readContentPrologueSliced(head, clock)

		if (options.strict === true) await wellFormed(prologue.document, clock)

		translator = await start(prologue)
		scanner = new BodyScanner(prefix.subarray(located.rootStart, located.openEnd), located.bodyStart, {
			strict: options.strict === true
		})
		await take(scanner.push(prefix, 0))
		prefix = new Uint8Array(0)
	}

	if (scanner === undefined) {
		// No office:body found by the byte scan (UTF-16, a document type declaration...): the whole stream parsed.
		originsExact = false

		const utf16 = (prefix[0] === 0xfe && prefix[1] === 0xff) || (prefix[0] === 0xff && prefix[1] === 0xfe)
		const bytes = utf16 ? transcodeUtf16(prefix, 2, prefix[0] === 0xff) : prefix
		const document = parseXml(bytes)

		if (options.strict === true) await wellFormed(document, clock)

		const namespaces = new Namespaces(document)
		const root = document.documentElement()

		translator = await start({ document, namespaces, root, bodyStart: -1, sliced: false })

		for (let node = document.firstChildElement(root); node >= 0; node = document.nextSiblingElement(node)) {
			if (elementName(document, namespaces, node) !== "office:body") continue

			for (let text = document.firstChildElement(node); text >= 0; text = document.nextSiblingElement(text)) {
				const blocks = []

				for (let block = document.firstChildElement(text); block >= 0; block = document.nextSiblingElement(block)) {
					blocks.push({ node: block, start: document.start(block), end: document.end(block) })
				}

				await take([{ document, namespaces, blocks }])
			}
		}
	} else if (!scanner.finished) {
		scanner.finish()
	}

	if (translator === undefined) throw new OdtScanError("content.xml has no document")

	const endState = translator.blockState()

	translator.endBody()

	// Comment ranges of the body with no office:annotation-end end with it.
	translator.closeOpenAnnotations(body)

	// Frames anchored to the page with no paragraph after them.
	if (translator.pendingAnchors.length > 0) {
		body.add(paragraph("", "", translator.pendingAnchors.join("")))
		translator.pendingAnchors.length = 0
	}

	body.finish(translator.pages.finalSectPr())
	body.writer.add("</w:body></w:document>")

	return {
		ok: true,
		translation: {
			...assemble(odf, translator, body, origins, originsExact, floatsOnPage, gap, title),
			endState,
			...(translator.tableSpacing.size === 0 ? {} : { tableSpacing: translator.tableSpacing }),
			...(body.carriers.size === 0 ? {} : { carriers: body.carriers }),
			...(unsizable.size === 0 ? {} : { unsizedPictures: unsizable })
		}
	}
}

const BODY = encodeUtf8("body")

const TOC_MARK = "toc-mark"
const ANNOTATION_END = encodeUtf8("annotation-end")
const LT = 0x3c
const COLON = 0x3a

// Whether a stream names a table-of-contents mark anywhere: an element whose local name begins "toc-mark"
// (text:toc-mark, text:toc-mark-start, under any prefix), found by its bytes, one byte state carried across chunks.
// A find in a comment or another namespace keeps an index as the entries it shows, which loses none.
async function streamHoldsTocMarks(archive: ZipArchive, entry: ZipEntry, clock: SliceClock | undefined): Promise<boolean> {
	// -2: outside a tag name; -1: in one that is not a mark's; 0-8: the local name's characters matching TOC_MARK.
	let matched = -2

	for await (const chunk of archive.stream(entry, clock)) {
		let at = 0

		while (at < chunk.length) {
			if (matched === -2) {
				const open = chunk.indexOf(LT, at)

				if (open < 0) break

				matched = 0
				at = open + 1

				continue
			}

			const byte = chunk[at++] ?? 0

			if (byte === LT) matched = 0
			// The local name follows the prefix.
			else if (byte === COLON) matched = 0
			else if (byte === 0x3e || byte === 0x2f || byte === 0x20 || byte === 0x09 || byte === 0x0a || byte === 0x0d) {
				if (matched === TOC_MARK.length) return true

				matched = -2
			} else if (matched >= 0 && matched < TOC_MARK.length) matched = byte === TOC_MARK.charCodeAt(matched) ? matched + 1 : -1
		}
	}

	return false
}

// The office:names of the office:annotation-ends anywhere in a stream, found by their bytes. A find in a comment keeps
// an annotation of that name a range, which loses nothing.
async function streamAnnotationEnds(archive: ZipArchive, entry: ZipEntry, clock: SliceClock | undefined): Promise<Set<string>> {
	const names = new Set<string>()
	let held: Uint8Array = new Uint8Array(0)

	for await (const chunk of archive.stream(entry, clock)) {
		const bytes = held.length === 0 ? chunk : concatBytes([held, chunk])
		let from = Math.max(0, bytes.length - ANNOTATION_END.length + 1)

		for (let at = indexOfBytes(bytes, ANNOTATION_END, 0); at >= 0;) {
			// The tag ends before the next "<", which no attribute value holds.
			const next = bytes.indexOf(LT, at)

			if (next < 0) {
				from = at

				break
			}

			const name = /\s(?:[^\s=:]+:)?name\s*=\s*(["'])([\s\S]*?)\1/u.exec(decodeUtf8(bytes.subarray(at, next)))?.[2]

			if (name !== undefined) {
				const value = encodeUtf8(name)

				names.add(decodeCharacterData(value, 0, value.length, true))
			}

			at = indexOfBytes(bytes, ANNOTATION_END, next)
		}

		held = bytes.slice(from)
	}

	return names
}

function indexOfBody(bytes: Uint8Array, from: number): number {
	for (let at = bytes.indexOf(BODY[0] ?? 0, from); at >= 0 && at + 4 <= bytes.length; at = bytes.indexOf(BODY[0] ?? 0, at + 1)) {
		if (bytes[at + 1] === BODY[1] && bytes[at + 2] === BODY[2] && bytes[at + 3] === BODY[3]) return at
	}

	return -1
}

function notesProperties(translator: Translator, noteClass: "footnote" | "endnote"): string {
	const configuration = translator.sheet.notesConfiguration.get(noteClass)

	if (configuration === undefined) return ""

	const format = NUMBER_FORMATS[configuration.get("style:num-format") ?? "1"]
	const start = Number(configuration.get("text:start-value") ?? "0")
	const restart = noteClass === "footnote" ? NOTE_RESTARTS[configuration.get("text:start-numbering-at") ?? "document"] : undefined

	if (noteClass === "footnote" && configuration.get("text:footnotes-position") === "document") translator.lossy("sectionProperties")

	return `<w:${noteClass}Pr>${format === undefined ? "" : `<w:numFmt w:val="${format}"/>`}${Number.isInteger(start) && start > 0 ? `<w:numStart w:val="${start + 1}"/>` : ""}${restart === undefined ? "" : `<w:numRestart w:val="${restart}"/>`}</w:${noteClass}Pr>`
}

const W15_NS = "http://schemas.microsoft.com/office/word/2012/wordml"

// word/commentsExtended.xml for annotations LibreOffice threads (loext:parent-name, the office:name of the one
// answered) or marks resolved (loext:resolved); undefined where none is. A reply answers its thread's first comment,
// as Word threads them (MS-DOCX 2.5.3.1); a parent name naming no annotation, or a loop, threads nothing.
export function commentsExtended(
	annotations: readonly { readonly name: string | undefined; readonly parent: string | undefined; readonly resolved: boolean }[]
): string | undefined {
	if (!annotations.some(annotation => annotation.resolved || annotation.parent !== undefined)) return undefined

	const byName = new Map<string, number>()

	annotations.forEach((annotation, id) => {
		if (annotation.name !== undefined && !byName.has(annotation.name)) byName.set(annotation.name, id)
	})

	let entries = ""

	annotations.forEach((annotation, id) => {
		const seen = new Set([id])
		let root: number | undefined

		for (let at = annotation.parent === undefined ? undefined : byName.get(annotation.parent); at !== undefined;) {
			if (seen.has(at)) {
				root = undefined

				break
			}

			seen.add(at)
			root = at

			const next = annotations[at]?.parent

			at = next === undefined ? undefined : byName.get(next)
		}

		entries += `<w15:commentEx w15:paraId="${commentParaId(id)}"${root === undefined ? "" : ` w15:paraIdParent="${commentParaId(root)}"`} w15:done="${annotation.resolved ? "1" : "0"}"/>`
	})

	return `${XML_DECLARATION}<w15:commentsEx xmlns:w15="${W15_NS}">${entries}</w15:commentsEx>`
}

function relationshipsPart(relationships: readonly string[]): Uint8Array {
	return encodeUtf8(
		`${XML_DECLARATION}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${relationships.join("")}</Relationships>`
	)
}

function assemble(
	odf: OdfPackage,
	translator: Translator,
	body: BodyFlow,
	origins: OdtOrigin[],
	originsExact: boolean,
	floatsOnPage: boolean,
	gap: "below" | "none",
	title: string | undefined
): OdtTranslation {
	const parts = new Map<string, Uint8Array | LinkedPart>()
	const overrides: string[] = []
	const relationships: string[] = []
	const override = (part: string, type: string): void => {
		overrides.push(
			`<Override PartName="/${part}" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.${type}+xml"/>`
		)
	}
	const relate = (type: string, target: string): void => {
		relationships.push(`<Relationship Id="rIdOdt${relationships.length + 1}" Type="${REL}${type}" Target="${target}"/>`)
	}
	const stylesMarkup = translator.styles.stylesXml(translator)

	parts.set("word/styles.xml", encodeUtf8(`${XML_DECLARATION}<w:styles ${PART_NAMESPACES}>${stylesMarkup}</w:styles>`))
	override("word/styles.xml", "styles")
	relate("styles", "styles.xml")

	if (!translator.lists.empty) {
		parts.set(
			"word/numbering.xml",
			encodeUtf8(`${XML_DECLARATION}<w:numbering ${PART_NAMESPACES}>${translator.lists.numberingXml()}</w:numbering>`)
		)
		override("word/numbering.xml", "numbering")
		relate("numbering", "numbering.xml")

		const numberingRelationships = translator.lists.numberingRelationships()

		if (numberingRelationships.length > 0) {
			parts.set("word/_rels/numbering.xml.rels", relationshipsPart(numberingRelationships))
		}
	}

	const defaults = translator.sheet.defaults.get("paragraph")?.properties.get("paragraph")?.attributes
	const tabStop = parseLength(defaults?.get("style:tab-stop-distance")) ?? (1.25 / 2.54) * 72
	const footnotePr = notesProperties(translator, "footnote")
	const endnotePr = notesProperties(translator, "endnote")
	const hyphenation = hyphenationSettings(translator.sheet)

	if (translator.pages.mirrorMixed) translator.lossy("sectionProperties")

	for (const reason of translator.pages.lossyReasons) translator.lossy(reason)

	// What the common styles, defaults and note settings approximate, past the last block's bookkeeping.
	translator.takeDocumentLossy()

	// A line of only as-char objects is as tall as they are (ODF_OBJECT_LINES, measured); paragraph borders and padding
	// join as LibreOffice joins them (ODF_PADDING); lines are measured as LibreOffice measures them (ODF_LINE_GAP).
	// LibreOffice adds one paragraph's space after to the next one's space before whatever AddParaTableSpacing says
	// (measured: that setting is about tables); the layout adds them only under w:doNotUseHTMLParagraphAutoSpacing,
	// which otherwise changes only auto spacing, which a translation never writes.
	parts.set(
		"word/settings.xml",
		encodeUtf8(
			`${XML_DECLARATION}<w:settings ${PART_NAMESPACES}>${translator.pages.background === "" ? "" : "<w:displayBackgroundShape/>"}${translator.pages.mirror ? "<w:mirrorMargins/>" : ""}<w:defaultTabStop w:val="${Math.max(1, twips(tabStop))}"/>${hyphenation.settings}${translator.pages.evenAndOdd ? "<w:evenAndOddHeaders/>" : ""}${footnotePr}${endnotePr}<w:compat><w:doNotUseHTMLParagraphAutoSpacing/><w:compatSetting w:name="compatibilityMode" w:uri="http://schemas.microsoft.com/office/word" w:val="15"/>${floatsOnPage ? `<w:compatSetting w:name="flow-with-text" w:uri="${ODF_STYLE_NS}" w:val="false"/>` : ""}<w:compatSetting w:name="${ODF_OBJECT_LINES}" w:uri="${ODF_STYLE_NS}" w:val="objects"/><w:compatSetting w:name="${ODF_PADDING}" w:uri="${ODF_STYLE_NS}" w:val="borders"/><w:compatSetting w:name="${ODF_LINE_GAP}" w:uri="${ODF_STYLE_NS}" w:val="${gap}"/>${hyphenation.compat}</w:compat></w:settings>`
		)
	)
	override("word/settings.xml", "settings")
	relate("settings", "settings.xml")

	const separators = (tag: string): string =>
		`<w:${tag} w:type="separator" w:id="-1"><w:p><w:pPr><w:spacing w:after="0" w:line="240" w:lineRule="auto"/></w:pPr><w:r><w:separator/></w:r></w:p></w:${tag}><w:${tag} w:type="continuationSeparator" w:id="0"><w:p><w:pPr><w:spacing w:after="0" w:line="240" w:lineRule="auto"/></w:pPr><w:r><w:continuationSeparator/></w:r></w:p></w:${tag}>`

	if (translator.noteCount > 0) {
		parts.set(
			"word/footnotes.xml",
			encodeUtf8(
				`${XML_DECLARATION}<w:footnotes ${PART_NAMESPACES}>${separators("footnote")}${decodeUtf8(translator.footnotes.bytes())}</w:footnotes>`
			)
		)
		override("word/footnotes.xml", "footnotes")
		relate("footnotes", "footnotes.xml")
	}

	if (translator.endnoteCount > 0) {
		parts.set(
			"word/endnotes.xml",
			encodeUtf8(
				`${XML_DECLARATION}<w:endnotes ${PART_NAMESPACES}>${separators("endnote")}${decodeUtf8(translator.endnotes.bytes())}</w:endnotes>`
			)
		)
		override("word/endnotes.xml", "endnotes")
		relate("endnotes", "endnotes.xml")
	}

	if (translator.commentCount > 0) {
		parts.set(
			"word/comments.xml",
			encodeUtf8(`${XML_DECLARATION}<w:comments ${PART_NAMESPACES}>${decodeUtf8(translator.comments.bytes())}</w:comments>`)
		)
		override("word/comments.xml", "comments")
		relate("comments", "comments.xml")

		const extended = commentsExtended(translator.annotations)

		if (extended !== undefined) {
			parts.set("word/commentsExtended.xml", encodeUtf8(extended))
			overrides.push(
				'<Override PartName="/word/commentsExtended.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.commentsExtended+xml"/>'
			)
			relationships.push(
				`<Relationship Id="rIdOdt${relationships.length + 1}" Type="http://schemas.microsoft.com/office/2011/relationships/commentsExtended" Target="commentsExtended.xml"/>`
			)
		}
	}

	for (const [name, bytes] of translator.pages.parts) parts.set(name, bytes)

	appendAll(overrides, translator.pages.contentTypes)
	// Headers and footers are translated as pages first use them: their origins go in styles.xml's stream order.
	appendAll(
		origins,
		translator.pages.origins.slice().sort((a, b) => a.start - b.start)
	)

	const archive = odf.archive

	for (const media of translator.frames.media) {
		const entry = archive.get(media.source)

		if (entry === undefined) continue

		parts.set(media.part, { size: entry.uncompressedSize, read: () => archive.read(entry) })
	}

	parts.set("word/document.xml", body.writer.bytes())
	parts.set("word/_rels/document.xml.rels", relationshipsPart([...relationships, ...translator.relationships]))

	for (const [name, own] of translator.storyRelationships) parts.set(`word/_rels/${name}.rels`, relationshipsPart(own))

	// The title as the package's core properties (ECMA-376 Part 2 §11): what the PDF export and a .docx copy show.
	if (title !== undefined) {
		parts.set(
			"docProps/core.xml",
			encodeUtf8(
				`${XML_DECLARATION}<cp:coreProperties xmlns:cp="${CORE_PROPERTIES_NS}" xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>${escapeText(title)}</dc:title></cp:coreProperties>`
			)
		)
	}

	const coreRelationship = title === undefined ? "" : `<Relationship Id="rId2" Type="${CORE_PROPERTIES_REL}" Target="docProps/core.xml"/>`

	parts.set(
		"_rels/.rels",
		encodeUtf8(
			`${XML_DECLARATION}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${REL}officeDocument" Target="word/document.xml"/>${coreRelationship}</Relationships>`
		)
	)

	const defaultsXml = Object.values(IMAGE_KINDS)
		.map(kind => `<Default Extension="${kind.extension}" ContentType="${kind.contentType}"/>`)
		.join("")

	parts.set(
		"[Content_Types].xml",
		encodeUtf8(
			`${XML_DECLARATION}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>${defaultsXml}<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>${title === undefined ? "" : CORE_PROPERTIES_OVERRIDE}${overrides.join("")}</Types>`
		)
	)

	const annotationNames = new Map<string, string>()
	const annotationsAnswered = new Set<string>()
	const parents = new Set(translator.annotations.map(annotation => annotation.parent))

	translator.annotations.forEach(({ name }, id) => {
		if (name === undefined) return

		annotationNames.set(String(id), name)

		if (parents.has(name)) annotationsAnswered.add(String(id))
	})

	if (odf.facts.macros) translator.lossyCounts.set("macros", 1)

	return {
		parts,
		origins,
		originsExact,
		...(annotationNames.size === 0 ? {} : { annotationNames }),
		...(annotationsAnswered.size === 0 ? {} : { annotationsAnswered }),
		...(translator.noteIds.size === 0 ? {} : { noteIds: translator.noteIds }),
		facts: odf.facts,
		lossy: translator.lossyCounts,
		objects: translator.objectKinds,
		numbering: translator.lists.numStyles,
		media: new Map(translator.frames.media.map(media => [media.part, media.source])),
		pictureSizes: new Map(
			translator.frames.media.flatMap(media => {
				const size = translator.frames.sizes.get(media.source)

				return size === undefined ? [] : [[media.source, size] as const]
			})
		),
		sections: translator.pages.sections
	}
}
