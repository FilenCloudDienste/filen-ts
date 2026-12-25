import {
	parseLength,
	type MasterRegionKind,
	type OdfElement,
	type OdfMasterPage,
	type OdfPageLayout,
	type OdfProperties,
	type OdfStyleSheet
} from "../odf/index"
import { blockXml, MarkupFlow, paragraph, type Block, type Flow } from "./flow"
import { NUMBER_FORMATS } from "./numberFormats"
import { border, color, layoutRtl } from "./props"
import type { Translator } from "./translator"
import type { OdtLossyReason, OdtOrigin } from "./types"
import { decodeUtf8, encodeUtf8, type XmlDocument } from "../xml/index"
import { PART_NAMESPACES, PartWriter, twips, XML_DECLARATION } from "./wml"

// Master pages as sections. A paragraph or table whose style names a master page starts a new page in that
// page style (Part 3 §19.501 style:master-page-name): a section break, with style:page-number restarting
// the page count. A master page whose style:next-style-name names another is a first page: the section
// gets a title page (w:titlePg) with the first master's headers, and the next master's for the rest.

// LibreOffice's page when a document has no page layout: A4, 2 cm margins.
const A4 = { width: 595.28, height: 841.89, margin: 56.69 }

interface SectionState {
	readonly master: string
	// style:columns of a text:section the section is, when it has columns.
	readonly columns: OdfElement | undefined
	readonly type: "nextPage" | "continuous"
	readonly pageStart: number | undefined
}

// The master page the document's first section is on unless a block names one.
function firstMasterName(sheet: OdfStyleSheet): string {
	return sheet.masterPages.has("Standard") ? "Standard" : (sheet.masterOrder[0] ?? "Standard")
}

function masterLayout(sheet: OdfStyleSheet, master: OdfMasterPage | undefined): OdfPageLayout | undefined {
	return master?.pageLayout === undefined
		? sheet.defaultPageLayout
		: (sheet.pageLayouts.get(master.pageLayout) ?? sheet.defaultPageLayout)
}

// How a section starting on master page `name` starts: on an odd (even) page for a page style of right (left)
// pages only (style:page-usage), else on the next page.
export function masterStartType(sheet: OdfStyleSheet, name: string): "nextPage" | "oddPage" | "evenPage" {
	const usage = masterLayout(sheet, sheet.masterPages.get(name))?.usage

	return usage === "right" ? "oddPage" : usage === "left" ? "evenPage" : "nextPage"
}

// The master page the first page's next-style-name leads to, when it is another.
function followerOf(sheet: OdfStyleSheet, master: OdfMasterPage | undefined): OdfMasterPage | undefined {
	const next = master?.next

	if (master === undefined || next === undefined || next === "" || next === master.name) return undefined

	return sheet.masterPages.get(next)
}

// Whether the pages of a section on master page `name` run right to left (its sectPr's page layout).
function masterRtl(sheet: OdfStyleSheet, name: string): boolean {
	const master = sheet.masterPages.get(name)

	return layoutRtl(masterLayout(sheet, followerOf(sheet, master) ?? master))
}

// The direction of the document's first page style: what the translated styles' "page" writing mode takes.
export function defaultPageRtl(sheet: OdfStyleSheet): boolean {
	return masterRtl(sheet, firstMasterName(sheet))
}

export class BodyFlow implements Flow {
	readonly body = true
	readonly writer = new PartWriter()
	count = 0
	// Markup before the first block, made once that block is translated (it may depend on the block's page style).
	opening: (() => string) | undefined
	private held: Block | undefined

	get last(): Block | undefined {
		return this.held
	}

	add(block: Block): void {
		if (this.held !== undefined) this.write(blockXml(this.held))

		this.held = block
		this.count++
	}

	appendToLast(content: string): void {
		if (this.held?.kind === "p") this.held.content += content
		else this.add(paragraph("", "", content))
	}

	// Ends a section: its sectPr goes into the last paragraph, or a paragraph of its own after a table.
	closeSection(sectPr: string): void {
		if (this.held?.kind === "p" && this.held.sectPr === "") {
			this.held.sectPr = sectPr

			return
		}

		const carrier = paragraph("", "", "")

		carrier.sectPr = sectPr
		this.add(carrier)
	}

	finish(sectPr: string): void {
		if (this.held !== undefined) this.write(blockXml(this.held))

		this.held = undefined
		this.write(sectPr)
	}

	private write(markup: string): void {
		const opening = this.opening

		if (opening !== undefined) {
			this.opening = undefined
			this.writer.add(opening())
		}

		this.writer.add(markup)
	}
}

function length(properties: OdfProperties | undefined, name: string, fallback: number): number {
	return parseLength(properties?.attributes.get(name)) ?? fallback
}

// A page style's fill: `color` six hex digits ("" for none); `approximated` when more than a colour shows (an image,
// gradient or hatch), which a page colour (w:background, ECMA-376 Part 1 §17.2.1) cannot.
interface PageFill {
	readonly color: string
	readonly approximated: boolean
}

const NO_FILL: PageFill = { color: "", approximated: false }

// draw:fill and draw:fill-color (ODF 1.3 Part 3 §20.137, §20.146); undefined where no draw:fill is set.
function drawFill(attributes: ReadonlyMap<string, string> | undefined): PageFill | undefined {
	const fill = attributes?.get("draw:fill")

	if (fill === undefined) return undefined
	if (fill === "none") return NO_FILL
	if (fill === "solid") return { color: color(attributes?.get("draw:fill-color")) ?? "", approximated: false }

	return { color: "", approximated: true }
}

// LibreOffice's line numbering where text:linenumbering-configuration leaves it out: every 5th line, 0.5 cm from the
// text (SwLineNumberInfo).
const LINE_NUMBER_INCREMENT = 5
const LINE_NUMBER_OFFSET = (0.5 / 2.54) * 72

// text:linenumbering-configuration as each section's w:lnNumType (ECMA-376 Part 1 §17.6.8): every
// text:increment-th line numbered at text:offset from the text, counting through the document or from each page
// (text:restart-on-page). "" when lines are not numbered. `lossy`: what w:lnNumType cannot hold: numbers right of the
// text or on inner or outer sides, a number format other than decimal, empty lines or text boxes counted otherwise, a
// separator between numbers.
function lineNumbering(sheet: OdfStyleSheet): { readonly xml: string; readonly lossy: boolean } {
	const configuration = sheet.lineNumbering

	if (configuration === undefined || configuration.get("text:number-lines") === "false") return { xml: "", lossy: false }

	const increment = Number(configuration.get("text:increment") ?? LINE_NUMBER_INCREMENT)
	const countBy = Number.isInteger(increment) && increment > 0 ? Math.min(100, increment) : LINE_NUMBER_INCREMENT
	const offset = parseLength(configuration.get("text:offset")) ?? LINE_NUMBER_OFFSET
	const restart = configuration.get("text:restart-on-page") === "true" ? "newPage" : "continuous"
	const position = configuration.get("text:number-position") ?? "left"
	const format = configuration.get("style:num-format") ?? "1"

	return {
		xml: `<w:lnNumType w:countBy="${countBy}" w:distance="${Math.min(31680, twips(Math.max(0, offset)))}" w:restart="${restart}"/>`,
		lossy:
			position !== "left" ||
			(format !== "1" && format !== "") ||
			configuration.get("text:count-empty-lines") === "false" ||
			configuration.get("text:count-in-text-boxes") === "true" ||
			sheet.lineNumberSeparator
	}
}

// Column widths and gaps this close (points) are the same: lengths written in inches or centimetres round apart.
const COLUMN_TOLERANCE = 0.1

interface Columns {
	readonly count: number
	// The gap between columns alike; undefined: `each` says how wide each is and the space after it.
	readonly gap: number | undefined
	readonly each: readonly { readonly width: number; readonly space: number }[]
	// What the columns' gaps take of the width.
	readonly spaces: number
}

// style:columns in a text area `width` points wide. Each style:column's share of it (style:rel-width) holds its start
// and end indents, which make the gaps where fo:column-gap gives none.
function columnsOf(columns: OdfElement | undefined, width: number): Columns {
	const count = Math.max(1, Math.min(45, Number(columns?.attributes.get("fo:column-count") ?? "1") || 1))
	const declared = parseLength(columns?.attributes.get("fo:column-gap"))
	const items = columns?.children.filter(child => child.name === "style:column") ?? []

	if (count === 1 || items.length !== count) return { count, gap: declared ?? 0, each: [], spaces: (declared ?? 0) * (count - 1) }

	const indent = (k: number, side: "start" | "end"): number => parseLength(items[k]?.attributes.get(`fo:${side}-indent`)) ?? 0
	const given = items.map(column => Number((column.attributes.get("style:rel-width") ?? "").replace("*", "")) || 0)
	const weights = given.some(weight => weight > 0) ? given : given.map(() => 1)
	const total = weights.reduce((sum, weight) => sum + weight, 0)
	const each = weights.map((weight, k) => ({
		width: (width * weight) / total - indent(k, "start") - indent(k, "end"),
		space: k + 1 < count ? indent(k, "end") + indent(k + 1, "start") : 0
	}))
	const gap = each[0]?.space ?? 0
	// Whatever their shares: LibreOffice writes two halves as 32767* and 32768*.
	const alike = each.every(
		(column, k) =>
			Math.abs(column.width - (each[0]?.width ?? 0)) <= COLUMN_TOLERANCE &&
			(k + 1 === count || Math.abs(column.space - gap) <= COLUMN_TOLERANCE)
	)

	if (declared !== undefined)
		return {
			count,
			gap: alike || weights.every(weight => weight === weights[0]) ? declared : undefined,
			each,
			spaces: declared * (count - 1)
		}

	return {
		count,
		gap: alike ? gap : undefined,
		each,
		spaces: weights.reduce((sum, _, k) => sum + indent(k, "start") + indent(k, "end"), 0)
	}
}

// An empty header or footer (Pages.emptyRegion): it shows nothing and takes no room.
const EMPTY_REGION = blockXml(spacerParagraph(0))

// What one reads as in the proof of a save: the same as none.
export const NO_REGION = "none"

// Whether a header or footer part is one.
export function isEmptyRegion(document: XmlDocument): boolean {
	const root = document.documentElement()

	return decodeUtf8(document.bytes.subarray(document.contentStart(root), document.contentEnd(root))) === EMPTY_REGION
}

function geometryKey(layout: OdfPageLayout | undefined): string {
	const properties = layout?.properties

	return ["fo:page-width", "fo:page-height", "fo:margin-top", "fo:margin-bottom", "fo:margin-left", "fo:margin-right"]
		.map(name => properties?.attributes.get(name) ?? "")
		.join("|")
}

export class Pages {
	private readonly translator: Translator
	body: BodyFlow | undefined = undefined
	private state: SectionState | undefined = undefined
	private readonly saved: SectionState[] = []
	// The body's blocks when the current section started; -1 for one that began before them (resume).
	private sectionStart = 0
	// The header and footer references sections named so far ("header:default"), which a later one leaving them out would
	// take over (ECMA-376 Part 1 §17.10.5).
	private readonly referenced = new Set<string>()
	private readonly regionParts = new Map<string, string | undefined>()
	readonly parts = new Map<string, Uint8Array>()
	readonly contentTypes: string[] = []
	readonly origins: OdtOrigin[] = []
	// Each section's master page and page layout, in the order their sectPr come; `columned`: its columns are a
	// text:section's.
	readonly sections: {
		readonly master: string
		readonly layout: string | undefined
		readonly start: string
		readonly columned: boolean
	}[] = []
	readonly evenAndOdd: boolean
	// Pages mirror their margins (style:page-usage "mirrored"): w:mirrorMargins. `mirrorMixed`: only
	// some page styles do, which WordprocessingML (all pages or none) cannot hold.
	readonly mirror: boolean
	readonly mirrorMixed: boolean
	// The page style the first page is on: the first block's, else the default one.
	private firstStart: string | undefined
	// Lines numbered (text:linenumbering-configuration): each section's w:lnNumType, "" for none.
	readonly lineNumbers: string
	// What the pages approximate, the whole document's (a page style's properties, not a block's).
	readonly lossyReasons = new Set<OdtLossyReason>()
	private readonly fills = new Map<string, PageFill>()
	private nextPart = 1

	constructor(translator: Translator) {
		this.translator = translator

		const sheet = translator.sheet
		const masters = [...sheet.masterPages.values()]

		this.evenAndOdd = masters.some(master =>
			master.regions.some(region => region.display && (region.kind === "header-left" || region.kind === "footer-left"))
		)

		const usages = new Set(
			masters.length === 0
				? [sheet.defaultPageLayout?.usage ?? "all"]
				: masters.map(master => masterLayout(sheet, master)?.usage ?? "all")
		)

		this.mirror = usages.has("mirrored")
		this.mirrorMixed = this.mirror && usages.size > 1

		const numbering = lineNumbering(sheet)

		this.lineNumbers = numbering.xml

		if (numbering.lossy) this.lossyReasons.add("lineNumbering")
	}

	// The document's page colour (w:background), that of the page style the first page is on; "" for none.
	// WordprocessingML has one for the whole document.
	get background(): string {
		return this.fill(this.translator.sheet.masterPages.get(this.firstStart ?? this.firstMaster)).color
	}

	// w:background of the main document (before w:body), "" for none.
	get backgroundXml(): string {
		return this.background === "" ? "" : `<w:background w:color="${this.background}"/>`
	}

	// A page style's fill: its drawing-page style's (the master page's draw:style-name, Part 3 §16.9), else its page
	// layout's draw:fill, else fo:background-color under any style:background-image (§17.3).
	private fill(master: OdfMasterPage | undefined): PageFill {
		const key = master?.name ?? ""
		const known = this.fills.get(key)

		if (known !== undefined) return known

		const drawStyle = master?.drawStyle
		const page =
			drawStyle === undefined
				? undefined
				: this.translator.resolver.resolve("drawing-page", drawStyle, "styles").properties("drawing-page").attributes
		const properties = this.layout(master)?.properties
		const image = properties?.children.find(child => child.name === "style:background-image")
		const fill = drawFill(page) ??
			drawFill(properties?.attributes) ?? {
				color: color(properties?.attributes.get("fo:background-color")) ?? "",
				approximated:
					image !== undefined &&
					(image.attributes.has("xlink:href") || image.children.some(child => child.name === "office:binary-data"))
			}

		this.fills.set(key, fill)

		return fill
	}

	// Whether the current section holds no block yet.
	private get empty(): boolean {
		return this.body?.count === this.sectionStart
	}

	// The master page the next block is on when nothing but it is set (no columns open, not the first block of its
	// section); undefined otherwise.
	plainMaster(): string | undefined {
		if (this.state === undefined) return this.firstMaster
		if (this.empty) return undefined

		return this.state.columns === undefined && this.saved.length === 0 ? this.state.master : undefined
	}

	// Continues on master page `master` (a run of blocks translated on its own, from where the document had it).
	resume(master: string): void {
		this.firstStart ??= master
		this.sectionStart = -1
		this.state = { master, columns: undefined, type: "nextPage", pageStart: undefined }
	}

	private get firstMaster(): string {
		return firstMasterName(this.translator.sheet)
	}

	// Whether the current section's pages run right to left.
	get rtl(): boolean {
		return masterRtl(this.translator.sheet, this.state?.master ?? this.firstMaster)
	}

	// The document's first section starts with the default page style unless a block names one.
	begin(): void {
		if (this.state !== undefined) return

		this.firstStart ??= this.firstMaster
		this.state = { master: this.firstMaster, columns: undefined, type: "nextPage", pageStart: undefined }
	}

	// A block names master page `master`: true when that made a section break (which starts the new page);
	// false when the block only needs a page break of its own (same page style, page count continuing).
	pageStyle(master: string, pageNumber: string | undefined): boolean {
		const start = pageNumber === undefined || pageNumber === "auto" ? undefined : Number(pageNumber)
		const restart = start !== undefined && Number.isInteger(start) && start >= 0 ? start : undefined

		if (this.state === undefined) {
			this.firstStart ??= master
			this.state = { master, columns: undefined, type: "nextPage", pageStart: restart }

			return true
		}

		const { columns, pageStart } = this.state

		// The first block of its section: the section takes the page style, on a page of its own.
		if (this.empty) {
			if (this.body?.count === 0) this.firstStart = master

			this.state = { master, columns, type: "nextPage", pageStart: restart ?? pageStart }

			return true
		}

		// On the pages of a master with a follower the page style is the follower's by now: naming it starts a new first page.
		if (
			master === this.state.master &&
			restart === undefined &&
			this.follower(this.translator.sheet.masterPages.get(master)) === undefined
		)
			return false

		this.close()
		this.state = { master, columns, type: "nextPage", pageStart: restart }

		return true
	}

	openColumns(columns: OdfElement | undefined): void {
		this.saved.push(this.current)
		this.changeColumns(columns)
	}

	closeColumns(): void {
		this.changeColumns((this.saved.pop() ?? this.current).columns)
	}

	// The next block is in a section with `columns`, on the page it is on.
	private changeColumns(columns: OdfElement | undefined): void {
		const state = this.current

		if (this.empty) {
			this.state = { ...state, columns }

			return
		}

		this.close()
		this.state = { master: state.master, columns, type: "continuous", pageStart: undefined }
	}

	private get current(): SectionState {
		this.begin()

		return this.state ?? { master: this.firstMaster, columns: undefined, type: "nextPage", pageStart: undefined }
	}

	private close(): void {
		this.body?.closeSection(this.sectPr(this.current))
		this.sectionStart = this.body?.count ?? 0
	}

	finalSectPr(): string {
		return this.sectPr(this.current)
	}

	private layout(master: OdfMasterPage | undefined): OdfPageLayout | undefined {
		return masterLayout(this.translator.sheet, master)
	}

	// The current page's left margin (points): frames placed from the page edge.
	get marginLeft(): number {
		const master = this.translator.sheet.masterPages.get(this.current.master)

		return length(this.layout(this.follower(master) ?? master)?.properties, "fo:margin-left", A4.margin)
	}

	// The width text runs in on the current page, in points: for tables sized relative to it.
	get textWidth(): number {
		const state = this.current
		const master = this.translator.sheet.masterPages.get(state.master)
		const properties = this.layout(this.follower(master) ?? master)?.properties
		const width = this.textWidthOfPage()
		const { count, spaces } = columnsOf(state.columns ?? properties?.children.find(child => child.name === "style:columns"), width)

		return Math.max(1, (width - spaces) / count)
	}

	// The master page the first page's next-style-name leads to, when it is another.
	private follower(master: OdfMasterPage | undefined): OdfMasterPage | undefined {
		return followerOf(this.translator.sheet, master)
	}

	private sectPr(state: SectionState): string {
		const sheet = this.translator.sheet
		const master = sheet.masterPages.get(state.master)
		const follower = this.follower(master)
		const main = follower ?? master
		const layout = this.layout(main)

		this.sections.push({
			master: main?.name ?? state.master,
			layout: layout?.name,
			start: state.master,
			columned: state.columns !== undefined
		})
		const properties = layout?.properties

		// One page colour holds for the whole document.
		for (const shown of follower === undefined ? [main] : [master, main]) {
			const fill = this.fill(shown)

			if (fill.approximated || fill.color !== this.background) this.lossyReasons.add("pageBackground")
		}

		// A page style for right (left) pages only starts on one (style:page-usage); LibreOffice puts a
		// blank page before each of its later pages too, which a section's start (w:type) does not.
		const type = state.type !== "nextPage" ? state.type : masterStartType(sheet, state.master)
		const mainUsage = layout?.usage

		if (state.type === "nextPage" && (mainUsage === "left" || mainUsage === "right")) this.lossyReasons.add("pageUsage")

		if (follower !== undefined) {
			if (geometryKey(this.layout(master)) !== geometryKey(layout)) this.translator.lossy("masterPageChain")
			if (this.follower(follower) !== undefined) this.translator.lossy("masterPageChain")
		}

		let references = ""
		// One region's first-page variant makes a title page for both; the other keeps its regular region on page 1
		// (ODF 1.3 Part 3 §16.11, §16.13), since titlePg with no first reference blanks it (ECMA-376 Part 1 §17.10.5).
		const titlePage =
			follower !== undefined || this.region(master, "header-first") !== undefined || this.region(master, "footer-first") !== undefined
		const reference = (tag: "header" | "footer", type: string, part: string | undefined): void => {
			const key = `${tag}:${type}`
			// One this page style does not have is empty where an earlier section's would show.
			const shown = part ?? (this.referenced.has(key) ? this.emptyRegion(tag) : undefined)

			if (shown === undefined) return

			this.referenced.add(key)
			references += `<w:${tag}Reference w:type="${type}" r:id="${shown}"/>`
		}

		for (const tag of ["header", "footer"] as const) {
			const main_ = this.region(main, tag)

			reference(tag, "default", main_)

			if (this.evenAndOdd) reference(tag, "even", this.region(main, `${tag}-left`) ?? main_)

			if (!titlePage) continue

			const first = this.region(master, `${tag}-first`)

			reference(tag, "first", first ?? (follower === undefined ? main_ : (this.region(master, tag) ?? this.emptyRegion(tag))))
		}

		const pageWidth = length(properties, "fo:page-width", A4.width)
		const pageHeight = length(properties, "fo:page-height", A4.height)
		const top = length(properties, "fo:margin-top", A4.margin)
		const bottom = length(properties, "fo:margin-bottom", A4.margin)
		const left = length(properties, "fo:margin-left", A4.margin)
		const right = length(properties, "fo:margin-right", A4.margin)
		const headerExtent = this.displays(main, "header") ? this.extent(layout?.header, "fo:margin-bottom") : 0
		const footerExtent = this.displays(main, "footer") ? this.extent(layout?.footer, "fo:margin-top") : 0
		// A header only the first page shows sits where the first page's layout puts it (w:header, w:footer: the edge
		// of the page to the header, ECMA-376 Part 1 §17.6.11).
		const firstLayout = follower === undefined ? undefined : this.layout(master)
		const headerAt =
			!this.displays(main, "header") && firstLayout !== undefined && this.displays(master, "header")
				? length(firstLayout.properties, "fo:margin-top", top)
				: top
		const footerAt =
			!this.displays(main, "footer") && firstLayout !== undefined && this.displays(master, "footer")
				? length(firstLayout.properties, "fo:margin-bottom", bottom)
				: bottom
		const orientation = properties?.attributes.get("style:print-orientation") === "landscape" ? ' w:orient="landscape"' : ""
		const borders = ["top", "left", "bottom", "right"]
			.map(side => border(side, properties?.attributes.get(`fo:border-${side}`), properties?.attributes.get(`fo:padding-${side}`)))
			.join("")
		const columns = state.columns ?? properties?.children.find(child => child.name === "style:columns")
		const format = NUMBER_FORMATS[properties?.attributes.get("style:num-format") ?? "1"]
		const numbering =
			state.pageStart !== undefined || (format !== undefined && format !== "decimal")
				? `<w:pgNumType${format === undefined || format === "decimal" ? "" : ` w:fmt="${format}"`}${state.pageStart === undefined ? "" : ` w:start="${state.pageStart}"`}/>`
				: ""

		return `<w:sectPr>${references}<w:type w:val="${type}"/><w:pgSz w:w="${twips(pageWidth)}" w:h="${twips(pageHeight)}"${orientation}/><w:pgMar w:top="${twips(top + headerExtent)}" w:right="${twips(right)}" w:bottom="${twips(bottom + footerExtent)}" w:left="${twips(left)}" w:header="${twips(headerAt)}" w:footer="${twips(footerAt)}" w:gutter="0"/>${borders === "" || !/w:val="(?!nil)/.test(borders) ? "" : `<w:pgBorders w:offsetFrom="text">${borders}</w:pgBorders>`}${this.lineNumbers}${numbering}${this.columnsXml(columns)}${titlePage ? "<w:titlePg/>" : ""}${layoutRtl(layout) ? "<w:bidi/>" : ""}</w:sectPr>`
	}

	private columnsXml(columns: OdfElement | undefined): string {
		const { count, gap, each } = columnsOf(columns, this.textWidthOfPage())

		if (columns === undefined || count <= 1) return ""

		const separator = columns.children.some(
			child => child.name === "style:column-sep" && (child.attributes.get("style:style") ?? "solid") !== "none"
		)

		if (gap !== undefined) return `<w:cols w:num="${count}" w:space="${twips(gap)}"${separator ? ' w:sep="1"' : ""}/>`

		return `<w:cols w:num="${count}" w:equalWidth="0"${separator ? ' w:sep="1"' : ""}>${each.map(({ width, space }) => `<w:col w:w="${twips(Math.max(1, width))}" w:space="${twips(space)}"/>`).join("")}</w:cols>`
	}

	private textWidthOfPage(): number {
		const master = this.translator.sheet.masterPages.get(this.current.master)
		const properties = this.layout(this.follower(master) ?? master)?.properties

		return (
			length(properties, "fo:page-width", A4.width) -
			length(properties, "fo:margin-left", A4.margin) -
			length(properties, "fo:margin-right", A4.margin)
		)
	}

	// How far a header (footer) reaches into the page beyond the margin at least: its minimum (or fixed) height, which
	// includes its spacing, never less than that spacing (LibreOffice, measured). Taller content grows it, as a Word
	// header grows past w:top.
	private extent(properties: OdfProperties | undefined, spacing: string): number {
		if (properties === undefined) return 0

		const fixed = parseLength(properties.attributes.get("svg:height"))
		const minimum = parseLength(properties.attributes.get("fo:min-height"))

		if (fixed !== undefined && minimum === undefined) this.translator.lossy("fixedHeaderHeight")

		return Math.max(minimum ?? fixed ?? 0, parseLength(properties.attributes.get(spacing)) ?? 0)
	}

	private displays(master: OdfMasterPage | undefined, kind: MasterRegionKind): boolean {
		return master?.regions.some(region => region.kind === kind && region.display) === true
	}

	// The relationship id of a master page region's part, translated once.
	private region(master: OdfMasterPage | undefined, kind: MasterRegionKind): string | undefined {
		if (master === undefined) return undefined

		const key = `${master.name}\u0000${kind}`

		if (this.regionParts.has(key)) return this.regionParts.get(key)

		const region = master.regions.find(item => item.kind === kind && item.display)
		const sheet = this.translator.sheet
		let id: string | undefined

		if (region !== undefined && sheet.stylesDocument !== undefined && sheet.stylesNamespaces !== undefined) {
			const header = kind.startsWith("header")
			const layout = this.layout(master)
			const properties = header ? layout?.header : layout?.footer
			const spacing = parseLength(properties?.attributes.get(header ? "fo:margin-bottom" : "fo:margin-top")) ?? 0
			const translator = this.translator
			const saved = {
				document: translator.document,
				namespaces: translator.namespaces,
				scope: translator.scope,
				direction: translator.direction
			}

			translator.document = sheet.stylesDocument
			translator.namespaces = sheet.stylesNamespaces
			translator.scope = "styles"
			// A header or footer runs in its own master page's direction.
			translator.direction = layoutRtl(layout)

			const name = `${header ? "header" : "footer"}${this.nextPart++}.xml`
			const flow = new MarkupFlow()
			const lossyBefore = new Set(translator.blockLossy)

			translator.blockLossy.clear()
			translator.widths.push(this.textWidthOfMaster(master))
			translator.regionBlocks(region.node, flow, name)
			translator.widths.pop()

			const lossy = translator.takeLossy()

			for (const reason of lossyBefore) translator.blockLossy.add(reason)

			translator.document = saved.document
			translator.namespaces = saved.namespaces
			translator.scope = saved.scope
			translator.direction = saved.direction

			const count = flow.blocks.length
			const spacer = spacing > 0 ? spacerParagraph(spacing) : undefined

			if (spacer !== undefined && header) flow.add(spacer)
			if (!flow.endsWithParagraph) flow.add(paragraph("", "", ""))

			const tag = header ? "hdr" : "ftr"
			const markup = `${spacer !== undefined && !header ? blockXml(spacer) : ""}${flow.xml()}`

			this.parts.set(`word/${name}`, encodeUtf8(`${XML_DECLARATION}<w:${tag} ${PART_NAMESPACES}>${markup}</w:${tag}>`))
			this.contentTypes.push(
				`<Override PartName="/word/${name}" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.${header ? "header" : "footer"}+xml"/>`
			)
			this.origins.push({
				stream: "styles.xml",
				start: sheet.stylesDocument.start(region.node),
				end: sheet.stylesDocument.end(region.node),
				part: `word/${name}`,
				first: spacer !== undefined && !header ? 1 : 0,
				count,
				lossy
			})
			id = translator.relationship(header ? "header" : "footer", name, false)
		}

		this.regionParts.set(key, id)

		return id
	}

	private textWidthOfMaster(master: OdfMasterPage): number {
		const properties = this.layout(master)?.properties

		return (
			length(properties, "fo:page-width", A4.width) -
			length(properties, "fo:margin-left", A4.margin) -
			length(properties, "fo:margin-right", A4.margin)
		)
	}

	// A header or footer that shows nothing and takes no room: the one of a first page or a later section whose page
	// style has none.
	private emptyRegion(tag: "header" | "footer"): string {
		const key = `\u0000empty\u0000${tag}`
		const known = this.regionParts.get(key)

		if (known !== undefined) return known

		const name = `${tag}${this.nextPart++}.xml`
		const root = tag === "header" ? "hdr" : "ftr"

		this.parts.set(`word/${name}`, encodeUtf8(`${XML_DECLARATION}<w:${root} ${PART_NAMESPACES}>${EMPTY_REGION}</w:${root}>`))
		this.contentTypes.push(
			`<Override PartName="/word/${name}" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.${tag}+xml"/>`
		)

		const id = this.translator.relationship(tag, name, false)

		this.regionParts.set(key, id)

		return id
	}
}

// A paragraph exactly `points` tall: the spacing between a header (footer) and the body.
function spacerParagraph(points: number): Block {
	return paragraph(
		`<w:spacing w:before="0" w:after="0" w:line="${Math.max(1, twips(points))}" w:lineRule="exact"/>`,
		'<w:sz w:val="2"/>',
		""
	)
}
