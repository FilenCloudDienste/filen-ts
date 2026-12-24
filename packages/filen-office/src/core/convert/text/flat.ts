import { spacingTwips } from "../../docx/layout/units"
import type { DocxPackage } from "../../docx/package"
import { NumberingCounters } from "../../docx/numbering/counter"
import { Numbering, parseNumbering } from "../../docx/numbering/numbering"
import {
	parseParagraphProps,
	parseRunProps,
	parseTableProps,
	EMPTY_PARAGRAPH,
	EMPTY_RUN,
	EMPTY_TABLE,
	MAX_TABLE_COLUMNS
} from "../../docx/props/parse"
import { PropsReader } from "../../docx/props/reader"
import { PropsStore } from "../../docx/props/store"
import type { ResolvedRunProps } from "../../docx/props/types"
import { PropertyResolver, type ParagraphFormat } from "../../docx/styles/resolve"
import { styleSettings } from "../../docx/styles/settings"
import { parseStyles, type DocxStyles } from "../../docx/styles/styles"
import { parseTheme } from "../../docx/theme/theme"
import { symbolTable, symbolToUnicode } from "../../fonts/symbols"
import { ByteKeyMap } from "../../odt/write/byteKeys"
import type { Relationships } from "../../opc/index"
import { turn, type RtfJob } from "../../rtf/turns"
import type { XmlDocument } from "../../xml/index"
import { fieldCode, hyperlinkTarget } from "./lower"
import { TextConversionError, type LossyCounts } from "./report"

// A WordprocessingML document read into the plain structure the text, HTML and RTF exporters write: paragraphs with
// their resolved alignment, indents, outline level and list label, runs with their resolved character formatting,
// tables with their merged cells, pictures by package part, notes numbered as they are referenced. What shows is
// read as it shows: tracked changes as accepted, hidden text left out, fields as their results, content controls,
// smart tags and custom XML as their content. What no export holds is counted.

export interface FlatLook {
	readonly bold: boolean
	readonly italic: boolean
	readonly underline: boolean
	readonly strike: boolean
	readonly vertical: "baseline" | "superscript" | "subscript"
	// Half-points.
	readonly size: number
	// "RRGGBB".
	readonly color: string | undefined
	readonly highlight: string | undefined
	readonly font: string | undefined
	readonly caps: boolean
	readonly smallCaps: boolean
}

export type FlatInline =
	| { readonly kind: "text"; readonly text: string; readonly look: FlatLook; readonly link: string | undefined }
	| { readonly kind: "tab"; readonly look: FlatLook }
	| { readonly kind: "break"; readonly type: "line" | "page" | "column" }
	| {
			readonly kind: "image"
			readonly part: string
			readonly contentType: string
			// EMU.
			readonly width: number
			readonly height: number
			readonly alt: string
			readonly link: string | undefined
	  }
	| { readonly kind: "note"; readonly note: "footnote" | "endnote"; readonly number: number; readonly look: FlatLook }
	| { readonly kind: "anchor"; readonly name: string }

export interface FlatParagraph {
	readonly kind: "p"
	// 1 to 9 for an outline level (a heading), 0 for body text.
	readonly heading: number
	readonly alignment: "left" | "center" | "right" | "justify"
	// Twips; firstLine negative for a hanging indent.
	readonly start: number
	readonly end: number
	readonly firstLine: number
	readonly before: number
	readonly after: number
	readonly pageBreakBefore: boolean
	// A list paragraph's label and what follows it.
	readonly marker: { readonly text: string; readonly suffix: "tab" | "space" | "nothing"; readonly look: FlatLook } | undefined
	readonly inlines: readonly FlatInline[]
}

export interface FlatCell {
	readonly blocks: readonly FlatBlock[]
	readonly colSpan: number
	readonly rowSpan: number
	// A cell continuing a vertical merge from the row above (its content is the first cell's).
	readonly merged: boolean
	// Grid column it starts at.
	readonly column: number
	readonly fill: string | undefined
}

export interface FlatTable {
	readonly kind: "table"
	// Grid column widths, twips.
	readonly columns: readonly number[]
	readonly rows: readonly (readonly FlatCell[])[]
	readonly bordered: boolean
	// Nesting depth (1 for a table in the body).
	readonly depth: number
}

export type FlatBlock = FlatParagraph | FlatTable

export interface FlatNote {
	readonly kind: "footnote" | "endnote"
	readonly number: number
	readonly blocks: readonly FlatBlock[]
}

export interface FlatDocument {
	readonly title: string | undefined
	readonly language: string | undefined
	readonly blocks: readonly FlatBlock[]
	readonly notes: readonly FlatNote[]
	// The body's page size and margins (twips), from its last section.
	readonly page:
		| { readonly width: number; readonly height: number; readonly margins: readonly [number, number, number, number] }
		| undefined
	readonly pkg: DocxPackage
}

// Bounds on what a hostile file makes the reader hold: the body's markup, tables nested in tables.
const SOURCE_BUDGET = 192 * 1024 * 1024
const MAX_TABLE_DEPTH = 32
// Blocks read between turns.
const TURN_BLOCKS = 64

const PLAIN: FlatLook = Object.freeze({
	bold: false,
	italic: false,
	underline: false,
	strike: false,
	vertical: "baseline",
	size: 24,
	color: undefined,
	highlight: undefined,
	font: undefined,
	caps: false,
	smallCaps: false
})

interface FieldFrame {
	phase: "code" | "result"
	code: string
	// A HYPERLINK field's target, pushed while its result is read.
	link: boolean
}

interface StoryContext {
	readonly document: XmlDocument
	readonly relationships: Relationships | undefined
	readonly reader: PropsReader
	readonly counters: NumberingCounters
	// Inside a note: note references there are not numbered again.
	readonly note: boolean
}

interface InlineState {
	readonly out: FlatInline[]
	// Blocks a paragraph's drawings hold (text boxes), written after it.
	readonly after: FlatBlock[]
	readonly format: ParagraphFormat
	readonly fields: FieldFrame[]
	readonly links: string[]
	codeFields: number
}

function child(document: XmlDocument, node: number, local: string): number {
	for (let at = document.firstChildElement(node); at >= 0; at = document.nextSiblingElement(at))
		if (document.localName(at) === local) return at

	return -1
}

// The first descendant of `node` named `local` (depth first).
function descendant(document: XmlDocument, node: number, local: string): number {
	for (let at = document.firstChildElement(node); at >= 0; at = document.nextSiblingElement(at)) {
		if (document.localName(at) === local) return at

		const found = descendant(document, at, local)

		if (found >= 0) return found
	}

	return -1
}

function descendants(document: XmlDocument, node: number, local: string, out: number[] = []): number[] {
	for (let at = document.firstChildElement(node); at >= 0; at = document.nextSiblingElement(at)) {
		if (document.localName(at) === local) out.push(at)
		else descendants(document, at, local, out)
	}

	return out
}

// descendants outside the text boxes the node holds (their content is read as the boxes' blocks).
function ownDescendants(document: XmlDocument, node: number, local: string, out: number[] = []): number[] {
	for (let at = document.firstChildElement(node); at >= 0; at = document.nextSiblingElement(at)) {
		const name = document.localName(at)

		if (name === local) out.push(at)
		else if (name !== "txbxContent") ownDescendants(document, at, local, out)
	}

	return out
}

function number(value: string | undefined, fallback: number): number {
	const parsed = Number(value)

	return value !== undefined && Number.isFinite(parsed) ? parsed : fallback
}

const HEX = /^[0-9A-Fa-f]{6}$/u

function hex(value: string | undefined): string | undefined {
	return value !== undefined && HEX.test(value) ? value.toUpperCase() : undefined
}

function lookOf(resolved: ResolvedRunProps): FlatLook {
	const underline = resolved.underline

	return {
		bold: resolved.bold,
		italic: resolved.italic,
		underline: underline !== undefined && underline.style !== "none",
		strike: resolved.strike || resolved.doubleStrike,
		vertical: resolved.vertAlign,
		size: resolved.size > 0 ? resolved.size : PLAIN.size,
		color: hex(resolved.color),
		highlight: hex(resolved.highlight ?? resolved.shading?.fill),
		font: resolved.fonts.ascii === "" ? undefined : resolved.fonts.ascii,
		caps: resolved.caps,
		smallCaps: resolved.smallCaps
	}
}

// EMU per point (ECMA-376 Part 1 §20.1.2.1).
const EMU_PER_POINT = 12_700

// A VML length (CSS: pt, in, cm, mm, px; points without a unit) in EMU.
function vmlLength(value: string | undefined): number {
	const match = value === undefined ? null : /^(-?[\d.]+) *(pt|in|cm|mm|px|pc)?$/u.exec(value.trim())

	if (match === null) return 0

	const amount = Number(match[1])
	const points =
		match[2] === "in"
			? amount * 72
			: match[2] === "cm"
				? (amount * 72) / 2.54
				: match[2] === "mm"
					? (amount * 72) / 25.4
					: match[2] === "px"
						? amount * 0.75
						: match[2] === "pc"
							? amount * 12
							: amount

	return Number.isFinite(points) ? Math.round(points * EMU_PER_POINT) : 0
}

function vmlStyle(style: string | undefined, name: string): string | undefined {
	return style === undefined ? undefined : new RegExp(`(?:^|;)\\s*${name}\\s*:\\s*([^;]+)`, "iu").exec(style)?.[1]
}

class FlatReader {
	private readonly pkg: DocxPackage
	private readonly lossy: LossyCounts
	private readonly job: RtfJob | undefined
	private readonly resolver: PropertyResolver
	private readonly numbering: Numbering
	// Paragraph formats by their w:pPr's bytes (documents repeat a few).
	private readonly paragraphs = new ByteKeyMap<ParagraphFormat>(4096)
	// Looks by resolved run properties (the resolver interns them): runs alike share one, and join.
	private readonly looks = new Map<number, FlatLook>()
	private readonly notes: FlatNote[] = []
	private readonly noteParts = new Map<
		"footnote" | "endnote",
		Promise<StoryContext & { readonly index: Map<string, number> }> | undefined
	>()
	private readonly noteNumbers = { footnote: 0, endnote: 0 }
	private readonly pending: { readonly kind: "footnote" | "endnote"; readonly id: string; readonly number: number }[] = []
	private blocksRead = 0

	constructor(pkg: DocxPackage, lossy: LossyCounts, job: RtfJob | undefined, resolver: PropertyResolver, numbering: Numbering) {
		this.pkg = pkg
		this.lossy = lossy
		this.job = job
		this.resolver = resolver
		this.numbering = numbering
	}

	async story(part: string, note: boolean): Promise<StoryContext> {
		const document = await this.pkg.xml(part, this.job?.aborting)

		return {
			document,
			relationships: await this.pkg.relationships(part),
			reader: PropsReader.for(document),
			counters: new NumberingCounters(this.numbering),
			note
		}
	}

	async blocks(context: StoryContext, container: number, depth: number): Promise<FlatBlock[]> {
		const out: FlatBlock[] = []
		const document = context.document

		for (let node = document.firstChildElement(container); node >= 0; node = document.nextSiblingElement(node)) {
			if (++this.blocksRead % TURN_BLOCKS === 0) await turn(this.job)

			await this.block(context, node, depth, out)
		}

		return out
	}

	private async block(context: StoryContext, node: number, depth: number, out: FlatBlock[]): Promise<void> {
		const document = context.document

		switch (document.localName(node)) {
			case "p":
				this.paragraph(context, node, out)
				break
			case "tbl":
				if (depth >= MAX_TABLE_DEPTH) {
					this.lossy.add("tableLayout")

					for (const paragraph of descendants(document, node, "p")) this.paragraph(context, paragraph, out)
				} else out.push(await this.table(context, node, depth + 1))
				break
			case "sdt": {
				const content = child(document, node, "sdtContent")

				if (content >= 0) for (const block of await this.blocks(context, content, depth)) out.push(block)

				break
			}
			case "customXml":
			case "ins":
			case "moveTo":
				if (document.localName(node) !== "customXml") this.lossy.add("trackedChange")

				for (const block of await this.blocks(context, node, depth)) out.push(block)

				break
			case "del":
			case "moveFrom":
				this.lossy.add("trackedChange")
				break
			case "AlternateContent": {
				const choice = child(document, node, "Choice")

				if (choice >= 0) for (const block of await this.blocks(context, choice, depth)) out.push(block)

				break
			}
			case "altChunk":
				this.lossy.add("altChunk")
				break
			default:
				break
		}
	}

	private format(context: StoryContext, pPr: number): ParagraphFormat {
		if (pPr < 0) return this.resolver.paragraph(EMPTY_PARAGRAPH)

		const key = context.document.raw(pPr)
		let format = this.paragraphs.get(key)

		if (format === undefined) {
			format = this.resolver.paragraph(parseParagraphProps(context.reader, pPr))
			this.paragraphs.set(key, format)
		}

		return format
	}

	private paragraph(context: StoryContext, node: number, out: FlatBlock[]): void {
		const document = context.document
		const format = this.format(context, child(document, node, "pPr"))
		const props = format.props
		const state: InlineState = { out: [], after: [], format, fields: [], links: [], codeFields: 0 }

		this.inline(context, node, state)

		const numbering = props.numbering
		const counted = numbering === undefined || numbering.numId <= 0 ? undefined : context.counters.next(numbering.numId, numbering.ilvl)
		const markLook = this.lookOf(this.resolver.paragraphMark(format))
		const markerText = counted === undefined ? "" : counted.pictureBullet !== undefined && counted.text === "" ? "•" : counted.text
		const outline = props.outlineLevel
		const physical = props.physicalAlignment

		out.push({
			kind: "p",
			heading: outline === undefined ? 0 : outline + 1,
			alignment: physical === "distribute" ? "justify" : physical,
			start: props.indent.start,
			end: props.indent.end,
			firstLine: props.indent.firstLine,
			before: Math.round(spacingTwips(props.spacing.before, props.spacing.beforeLines)),
			after: Math.round(spacingTwips(props.spacing.after, props.spacing.afterLines)),
			pageBreakBefore: props.pageBreakBefore,
			marker: counted === undefined || markerText === "" ? undefined : { text: markerText, suffix: counted.suffix, look: markLook },
			inlines: state.out
		})

		for (const block of state.after) out.push(block)
	}

	private suppressed(state: InlineState): boolean {
		return state.codeFields > 0
	}

	private link(state: InlineState): string | undefined {
		return state.links.at(-1)
	}

	private inline(context: StoryContext, node: number, state: InlineState): void {
		const document = context.document

		for (let at = document.firstChildElement(node); at >= 0; at = document.nextSiblingElement(at)) {
			switch (document.localName(at)) {
				case "r":
					this.run(context, at, state)
					break
				case "hyperlink": {
					const id = document.attribute(at, "r:id")
					const anchor = document.attribute(at, "w:anchor")
					const relationship = id === undefined ? undefined : context.relationships?.byId(id)
					const target =
						relationship?.external === true
							? `${relationship.target}${anchor === undefined ? "" : `#${anchor}`}`
							: anchor === undefined
								? undefined
								: `#${anchor}`

					if (target !== undefined) state.links.push(target)

					this.inline(context, at, state)

					if (target !== undefined) state.links.pop()

					break
				}
				case "fldSimple": {
					const instruction = document.attribute(at, "w:instr") ?? ""
					const target = fieldCode(instruction) === "HYPERLINK" ? hyperlinkTarget(instruction) : undefined

					if (target !== undefined) state.links.push(target)

					this.inline(context, at, state)

					if (target !== undefined) state.links.pop()

					break
				}
				case "ins":
				case "moveTo":
					this.lossy.add("trackedChange")
					this.inline(context, at, state)
					break
				case "del":
				case "moveFrom":
					this.lossy.add("trackedChange")
					break
				case "smartTag":
				case "customXml":
				case "dir":
				case "bdo":
					this.inline(context, at, state)
					break
				case "sdt": {
					const content = child(document, at, "sdtContent")

					if (content >= 0) this.inline(context, content, state)

					break
				}
				case "AlternateContent": {
					const choice = child(document, at, "Choice")

					if (choice >= 0) this.inline(context, choice, state)

					break
				}
				case "bookmarkStart": {
					const name = document.attribute(at, "w:name")

					if (name !== undefined && name !== "" && !this.suppressed(state)) state.out.push({ kind: "anchor", name })

					break
				}
				case "oMath":
				case "oMathPara":
					this.math(document, at, state)
					break
				default:
					break
			}
		}
	}

	// An equation as its text.
	private math(document: XmlDocument, node: number, state: InlineState): void {
		if (this.suppressed(state)) return

		const text = descendants(document, node, "t")
			.map(t => document.textContent(t))
			.join("")

		this.lossy.add("math")

		if (text !== "")
			state.out.push({ kind: "text", text, look: this.lookOf(this.resolver.run(state.format, EMPTY_RUN)), link: this.link(state) })
	}

	private lookOf(resolved: ResolvedRunProps): FlatLook {
		let look = this.looks.get(resolved.id)

		if (look === undefined) {
			look = lookOf(resolved)
			this.looks.set(resolved.id, look)
		}

		return look
	}

	private look(context: StoryContext, rPr: number, format: ParagraphFormat): { look: FlatLook; hidden: boolean } {
		const resolved = this.resolver.run(format, rPr < 0 ? EMPTY_RUN : parseRunProps(context.reader, rPr))

		return { look: this.lookOf(resolved), hidden: resolved.vanish }
	}

	private run(context: StoryContext, node: number, state: InlineState): void {
		const document = context.document
		const { look, hidden } = this.look(context, child(document, node, "rPr"), state.format)
		const text = (value: string): void => {
			if (value === "" || hidden || this.suppressed(state)) return

			const link = this.link(state)
			const last = state.out.at(-1)

			// Runs alike join.
			if (last?.kind === "text" && last.look === look && last.link === link)
				state.out[state.out.length - 1] = { ...last, text: last.text + value }
			else state.out.push({ kind: "text", text: value, look, link })
		}

		for (let at = document.firstChildElement(node); at >= 0; at = document.nextSiblingElement(at)) {
			const local = document.localName(at)

			switch (local) {
				case "fldChar":
					this.fieldChar(document, at, state)
					break
				case "instrText": {
					const field = state.fields.at(-1)

					if (field !== undefined && field.phase === "code") field.code += document.textContent(at)

					break
				}
				case "t":
					text(document.textContent(at))
					break
				case "tab":
				case "ptab":
					if (!hidden && !this.suppressed(state)) state.out.push({ kind: "tab", look })
					break
				case "br":
				case "cr": {
					if (hidden || this.suppressed(state)) break

					const type = local === "cr" ? undefined : document.attribute(at, "w:type")

					state.out.push({ kind: "break", type: type === "page" ? "page" : type === "column" ? "column" : "line" })
					break
				}
				case "noBreakHyphen":
					text("‑")
					break
				case "softHyphen":
					text("­")
					break
				case "sym": {
					const font = document.attribute(at, "w:font") ?? ""
					const code = parseInt(document.attribute(at, "w:char") ?? "", 16)
					const table = symbolTable(font)
					const mapped = table === undefined || !Number.isFinite(code) ? 0 : symbolToUnicode(table, code)
					const shown = mapped > 0 ? mapped : Number.isFinite(code) && code >= 0x20 && code < 0xf000 ? code : 0

					if (shown > 0) text(String.fromCodePoint(shown))

					break
				}
				case "footnoteReference":
				case "endnoteReference":
					this.noteReference(context, at, local === "footnoteReference" ? "footnote" : "endnote", look, state)
					break
				case "commentReference":
					this.lossy.add("comment")
					break
				case "drawing":
					if (!hidden && !this.suppressed(state)) this.drawing(context, at, state)
					break
				case "pict":
				case "object":
					if (!hidden && !this.suppressed(state)) this.vml(context, at, state)
					break
				case "ruby": {
					const base = child(document, at, "rubyBase")

					if (base >= 0) this.inline(context, base, state)

					break
				}
				case "AlternateContent": {
					const choice = child(document, at, "Choice")

					if (choice >= 0) this.run(context, choice, state)

					break
				}
				default:
					break
			}
		}
	}

	private fieldChar(document: XmlDocument, node: number, state: InlineState): void {
		const type = document.attribute(node, "w:fldCharType")

		if (type === "begin") {
			state.fields.push({ phase: "code", code: "", link: false })
			state.codeFields++

			return
		}

		const field = state.fields.at(-1)

		if (field === undefined) return

		if (type === "separate") {
			if (field.phase === "code") state.codeFields--

			field.phase = "result"

			const target = fieldCode(field.code) === "HYPERLINK" ? hyperlinkTarget(field.code) : undefined

			if (target !== undefined) {
				state.links.push(target)
				field.link = true
			}

			return
		}

		if (type !== "end") return

		state.fields.pop()

		if (field.phase === "code") state.codeFields--
		if (field.link) state.links.pop()
	}

	private noteReference(context: StoryContext, node: number, kind: "footnote" | "endnote", look: FlatLook, state: InlineState): void {
		if (this.suppressed(state)) return

		// A note referenced from a note: its text is not written twice.
		if (context.note) {
			this.lossy.add("nestedNote")

			return
		}

		const id = context.document.attribute(node, "w:id") ?? ""
		const number = ++this.noteNumbers[kind]

		this.pending.push({ kind, id, number })
		state.out.push({ kind: "note", note: kind, number, look })
	}

	// Notes referenced so far, read from their parts.
	async readNotes(): Promise<readonly FlatNote[]> {
		for (const { kind, id, number } of this.pending) {
			const part = await this.notePart(kind)
			const node = part?.index.get(id)
			const blocks = part === undefined || node === undefined ? [] : await this.blocks(part, node, 0)

			this.notes.push({ kind, number, blocks })
		}

		this.pending.length = 0

		return this.notes
	}

	private notePart(kind: "footnote" | "endnote"): Promise<(StoryContext & { readonly index: Map<string, number> }) | undefined> {
		let part = this.noteParts.get(kind)

		if (part === undefined && !this.noteParts.has(kind)) {
			const name = this.pkg.part(kind === "footnote" ? "footnotes" : "endnotes")

			part =
				name === undefined
					? undefined
					: this.story(name, true).then(context => {
							const index = new Map<string, number>()
							const document = context.document

							for (
								let at = document.firstChildElement(document.documentElement());
								at >= 0;
								at = document.nextSiblingElement(at)
							)
								if (document.localName(at) === kind) index.set(document.attribute(at, "w:id") ?? "", at)

							return { ...context, index }
						})
			this.noteParts.set(kind, part)
		}

		return part ?? Promise.resolve(undefined)
	}

	private image(context: StoryContext, id: string | undefined, width: number, height: number, alt: string, state: InlineState): boolean {
		const relationship = id === undefined ? undefined : context.relationships?.byId(id)
		const part = relationship === undefined || relationship.external ? undefined : relationship.partName

		if (part === undefined || !this.pkg.has(part)) return false

		state.out.push({
			kind: "image",
			part,
			contentType: this.pkg.contentTypes.typeOf(part) ?? "",
			width,
			height,
			alt,
			link: this.link(state)
		})

		return true
	}

	// A DrawingML object (an inline or anchored picture, a text box, a group, a chart or diagram): its pictures, and its
	// text boxes' blocks after the paragraph. What else it draws is counted.
	private drawing(context: StoryContext, node: number, state: InlineState): void {
		const document = context.document
		const holder = document.firstChildElement(node)

		if (holder < 0) return

		const extent = child(document, holder, "extent")
		const docPr = child(document, holder, "docPr")
		const alt = document.attribute(docPr, "descr") ?? document.attribute(docPr, "title") ?? ""
		const blips = ownDescendants(document, holder, "blip")
		const boxes = descendants(document, holder, "txbxContent")
		let width = number(document.attribute(extent, "cx"), 0)
		let height = number(document.attribute(extent, "cy"), 0)
		let shown = 0

		for (const blip of blips) {
			if (blips.length > 1) {
				// A group's pictures, each at its own size.
				const pic = this.ancestor(document, blip, "pic")
				const ext = pic < 0 ? -1 : descendant(document, pic, "ext")

				width = number(document.attribute(ext, "cx"), width)
				height = number(document.attribute(ext, "cy"), height)
			}

			if (this.image(context, document.attribute(blip, "r:embed"), width, height, alt, state)) shown++
			else this.lossy.add("picture")
		}

		for (const box of boxes) this.boxBlocks(context, box, state)

		// A shape, chart or diagram beyond its pictures and text.
		const drawn = descendant(document, holder, "graphicData")
		const uri = drawn < 0 ? "" : (document.attribute(drawn, "uri") ?? "")

		if (shown + boxes.length === 0 || (!uri.endsWith("/picture") && boxes.length > 0) || /chart|diagram/u.test(uri))
			this.lossy.add("drawing")
	}

	private ancestor(document: XmlDocument, node: number, local: string): number {
		for (let at = document.parent(node); at >= 0; at = document.parent(at)) if (document.localName(at) === local) return at

		return -1
	}

	// A VML picture or object (w:pict, w:object): its image data and text boxes.
	private vml(context: StoryContext, node: number, state: InlineState): void {
		const document = context.document
		const images = ownDescendants(document, node, "imagedata")
		const boxes = descendants(document, node, "txbxContent")

		for (const image of images) {
			const shape = document.parent(image)
			const style = document.attribute(shape, "style")
			const shown = this.image(
				context,
				document.attribute(image, "r:id"),
				vmlLength(vmlStyle(style, "width")),
				vmlLength(vmlStyle(style, "height")),
				document.attribute(shape, "alt") ?? document.attribute(image, "o:title") ?? "",
				state
			)

			if (!shown) this.lossy.add("picture")
		}

		for (const box of boxes) this.boxBlocks(context, box, state)

		if (images.length + boxes.length === 0) this.lossy.add("drawing")
	}

	// A text box's paragraphs (its tables' text), after the paragraph holding it.
	private boxBlocks(context: StoryContext, box: number, state: InlineState): void {
		const document = context.document

		for (const paragraph of descendants(document, box, "p")) {
			if (this.ancestor(document, paragraph, "txbxContent") !== box) continue

			this.paragraph(context, paragraph, state.after)
		}
	}

	private async table(context: StoryContext, node: number, depth: number): Promise<FlatTable> {
		const document = context.document
		const tblPr = child(document, node, "tblPr")
		const grid = child(document, node, "tblGrid")
		const gridCols = grid < 0 ? [] : descendants(document, grid, "gridCol")

		// WordprocessingML sets no column limit; a grid, a row's skipped columns or its spans past MAX_TABLE_COLUMNS are cut
		// there, so a hostile file cannot make the writers lay out one entry per column without bound.
		if (gridCols.length > MAX_TABLE_COLUMNS) this.lossy.add("tableLayout")

		const columns = gridCols.slice(0, MAX_TABLE_COLUMNS).map(col => Math.max(0, context.reader.measure(col, "w", 20) ?? 0))
		const format = this.resolver.table(tblPr < 0 ? EMPTY_TABLE : parseTableProps(context.reader, tblPr))
		const borders = format.props.borders
		const bordered = [borders.top, borders.start, borders.bottom, borders.end, borders.insideH, borders.insideV].some(
			border => border !== undefined && border.style !== "none" && border.style !== "nil"
		)
		const rows: FlatCell[][] = []
		// The cell a vertical merge started, by grid column, and its row span so far.
		const open = new Map<number, { rowSpan: number; readonly row: number; readonly index: number }>()
		// Text of cells past the last column, by host cell (row × MAX_TABLE_COLUMNS + index), joined once at the end.
		const overflow = new Map<number, FlatBlock[]>()

		for (const tr of this.rowsOf(document, node)) {
			const cells: FlatCell[] = []
			const gridBefore = child(document, child(document, tr, "trPr"), "gridBefore")
			const before = Math.max(0, context.reader.integer(gridBefore, "val") ?? 0)
			let column = Math.min(before, MAX_TABLE_COLUMNS - 1)
			let extra: FlatBlock[] | undefined

			if (before > column) this.lossy.add("tableLayout")

			for (const tc of this.cellsOf(document, tr)) {
				const tcPr = child(document, tc, "tcPr")
				const vMerge = child(document, tcPr, "vMerge")
				const continues = vMerge >= 0 && (document.attribute(vMerge, "w:val") ?? "continue") === "continue"

				if (column >= MAX_TABLE_COLUMNS) {
					// A cell past the last column: its text joins the row's last cell that shows its own, or the cell
					// its last merge continues when every cell only continues one.
					this.lossy.add("tableLayout")

					if (continues) continue

					if (extra === undefined) {
						let last = cells.length - 1

						while (last >= 0 && (cells[last] as FlatCell).merged) last--

						const origin = last < 0 ? open.get((cells[cells.length - 1] as FlatCell).column) : undefined
						const key =
							origin === undefined ? rows.length * MAX_TABLE_COLUMNS + last : origin.row * MAX_TABLE_COLUMNS + origin.index

						extra = overflow.get(key)

						if (extra === undefined) {
							extra = []
							overflow.set(key, extra)
						}
					}

					for (const block of await this.blocks(context, tc, depth)) extra.push(block)

					continue
				}

				const wanted = Math.max(1, context.reader.integer(child(document, tcPr, "gridSpan"), "val") ?? 1)
				const span = Math.min(wanted, MAX_TABLE_COLUMNS - column)

				if (span < wanted) this.lossy.add("tableLayout")

				const fill = hex(document.attribute(child(document, tcPr, "shd"), "w:fill"))
				const started = continues ? open.get(column) : undefined

				if (started !== undefined) {
					started.rowSpan++

					const first = rows[started.row]?.[started.index]

					if (first !== undefined) (rows[started.row] as FlatCell[])[started.index] = { ...first, rowSpan: started.rowSpan }

					cells.push({ blocks: [], colSpan: span, rowSpan: 1, merged: true, column, fill })
				} else {
					if (vMerge >= 0) open.set(column, { rowSpan: 1, row: rows.length, index: cells.length })
					else open.delete(column)

					cells.push({ blocks: await this.blocks(context, tc, depth), colSpan: span, rowSpan: 1, merged: false, column, fill })
				}

				column += span
			}

			rows.push(cells)
		}

		for (const [key, extra] of overflow) {
			const row = rows[Math.floor(key / MAX_TABLE_COLUMNS)]
			const index = key % MAX_TABLE_COLUMNS
			const host = row?.[index]

			if (row !== undefined && host !== undefined) row[index] = { ...host, blocks: host.blocks.concat(extra) }
		}

		return { kind: "table", columns, rows, bordered, depth }
	}

	// A table's rows, content controls and custom XML around them unwrapped; deleted rows left out.
	private rowsOf(document: XmlDocument, node: number, out: number[] = []): number[] {
		for (let at = document.firstChildElement(node); at >= 0; at = document.nextSiblingElement(at)) {
			const local = document.localName(at)

			if (local === "tr") {
				if (child(document, child(document, at, "trPr"), "del") >= 0) this.lossy.add("trackedChange")
				else out.push(at)
			} else if (local === "sdt") this.rowsOf(document, child(document, at, "sdtContent"), out)
			else if (local === "customXml") this.rowsOf(document, at, out)
		}

		return out
	}

	private cellsOf(document: XmlDocument, node: number, out: number[] = []): number[] {
		for (let at = document.firstChildElement(node); at >= 0; at = document.nextSiblingElement(at)) {
			const local = document.localName(at)

			if (local === "tc") out.push(at)
			else if (local === "sdt") this.cellsOf(document, child(document, at, "sdtContent"), out)
			else if (local === "customXml") this.cellsOf(document, at, out)
		}

		return out
	}
}

async function optionalXml(pkg: DocxPackage, kind: string, job: RtfJob | undefined): Promise<XmlDocument | undefined> {
	const name = pkg.part(kind)

	if (name === undefined || !pkg.has(name)) return undefined

	try {
		return await pkg.xml(name, job?.aborting)
	} catch {
		return undefined
	}
}

// dc:title of docProps/core.xml.
async function titleOf(pkg: DocxPackage): Promise<string | undefined> {
	const name = "docProps/core.xml"

	if (!pkg.has(name)) return undefined

	try {
		const document = await pkg.xml(name)
		const title = descendant(document, document.documentElement(), "title")
		const text = title < 0 ? "" : document.textContent(title).trim()

		return text === "" ? undefined : text
	} catch {
		return undefined
	}
}

export async function readFlatDocument(pkg: DocxPackage, lossy: LossyCounts, job: RtfJob | undefined): Promise<FlatDocument> {
	const main = pkg.mainPart

	if ((pkg.opc.entry(main)?.uncompressedSize ?? 0) > SOURCE_BUDGET)
		throw new TextConversionError("tooLarge", `The document's body is past ${String(SOURCE_BUDGET)} bytes.`)

	const store = new PropsStore()
	const stylesXml = await optionalXml(pkg, "styles", job)
	const styles: DocxStyles | undefined = stylesXml === undefined ? undefined : parseStyles(stylesXml, store)
	const numberingXml = await optionalXml(pkg, "numbering", job)
	const numbering = numberingXml === undefined ? Numbering.empty() : parseNumbering(numberingXml, store, styles)
	const themeXml = await optionalXml(pkg, "theme", job)
	const resolver = new PropertyResolver({
		styles,
		numbering,
		theme: themeXml === undefined ? undefined : parseTheme(themeXml),
		settings: styleSettings(pkg.settings)
	})
	const reader = new FlatReader(pkg, lossy, job, resolver, numbering)
	const context = await reader.story(main, false)
	const document = context.document
	const body = child(document, document.documentElement(), "body")
	const blocks = body < 0 ? [] : await reader.blocks(context, body, 0)
	const notes = await reader.readNotes()

	// Headers, footers and comments have no place in a flowing export.
	for (const relationship of context.relationships?.all ?? [])
		if (/\/(?:header|footer)$/u.test(relationship.type) && !relationship.external) lossy.add("headerFooter")

	const sectPr = body < 0 ? -1 : child(document, body, "sectPr")
	const size = child(document, sectPr, "pgSz")
	const margins = child(document, sectPr, "pgMar")
	// Twips, read as Word does: rounded, and a universal measure ("21cm") converted.
	const width = context.reader.measure(size, "w", 20) ?? 0
	const height = context.reader.measure(size, "h", 20) ?? 0
	const language = styles === undefined ? undefined : resolver.run(resolver.paragraph(EMPTY_PARAGRAPH), EMPTY_RUN).lang.latin

	return {
		title: await titleOf(pkg),
		language,
		blocks,
		notes,
		page:
			size < 0 || width <= 0 || height <= 0
				? undefined
				: {
						width,
						height,
						margins: [
							context.reader.measure(margins, "top", 20) ?? 1440,
							context.reader.measure(margins, "right", 20) ?? 1440,
							context.reader.measure(margins, "bottom", 20) ?? 1440,
							context.reader.measure(margins, "left", 20) ?? 1440
						]
					},
		pkg
	}
}
