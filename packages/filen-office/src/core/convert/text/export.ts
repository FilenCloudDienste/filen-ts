import { openDocxPackage } from "../../docx/package"
import { bytesSource } from "../../opc/index"
import { RtfAborted, jobOf, turn, type RtfJob, type RtfTurns } from "../../rtf/turns"
import { encodeUtf8, escapeAttribute, escapeText } from "../../xml/index"
import {
	readFlatDocument,
	type FlatBlock,
	type FlatDocument,
	type FlatInline,
	type FlatLook,
	type FlatNote,
	type FlatParagraph,
	type FlatTable
} from "./flat"
import { LossyCounts, TextConversionError } from "./report"
import { docToDocx } from "./toDocx"
import { DOCX_REFUSALS } from "./toOdt"

// A WordprocessingML document saved as plain text, HTML or RTF (as Word's and LibreOffice's Save As write them): the
// body as it shows, its notes after it (text, HTML) or in place (RTF), pictures in the file (HTML as data URIs, RTF as
// \pict groups). Headers, footers and comments have no place in these files, and are counted with what else is left out.

export type ExportFormat = "txt" | "html" | "rtf"

// What one export may write.
const WRITTEN_BUDGET = 192 * 1024 * 1024
// Blocks written between turns.
const TURN_BLOCKS = 64
const CRLF = "\r\n"
// EMU per pixel (96 dpi) and per twip.
const EMU_PER_PIXEL = 9525
const EMU_PER_TWIP = 635

// Written text, its size bounded.
class Out {
	private readonly chunks: Uint8Array[] = []
	private pending = ""
	private size = 0

	write(text: string): void {
		this.pending += text

		if (this.pending.length > 1 << 16) this.flush()
	}

	private flush(): void {
		if (this.pending === "") return

		const bytes = encodeUtf8(this.pending)

		this.size += bytes.length
		this.pending = ""

		if (this.size > WRITTEN_BUDGET) throw new TextConversionError("tooLarge", `The file would be past ${String(WRITTEN_BUDGET)} bytes.`)

		this.chunks.push(bytes)
	}

	// `text` before everything written so far (a head that what follows fills in).
	prepend(text: string): void {
		const bytes = encodeUtf8(text)

		this.size += bytes.length

		if (this.size > WRITTEN_BUDGET) throw new TextConversionError("tooLarge", `The file would be past ${String(WRITTEN_BUDGET)} bytes.`)

		this.chunks.unshift(bytes)
	}

	bytes(): Uint8Array {
		this.flush()

		const out = new Uint8Array(this.size)
		let at = 0

		for (const chunk of this.chunks) {
			out.set(chunk, at)
			at += chunk.length
		}

		return out
	}
}

function roman(value: number): string {
	const numerals: readonly (readonly [number, string])[] = [
		[1000, "m"],
		[900, "cm"],
		[500, "d"],
		[400, "cd"],
		[100, "c"],
		[90, "xc"],
		[50, "l"],
		[40, "xl"],
		[10, "x"],
		[9, "ix"],
		[5, "v"],
		[4, "iv"],
		[1, "i"]
	]
	let rest = value
	let out = ""

	for (const [amount, numeral] of numerals)
		while (rest >= amount) {
			out += numeral
			rest -= amount
		}

	return out
}

// A note's mark: footnotes in arabic numerals, endnotes in lower-case roman ones (Word's defaults).
function noteMark(kind: "footnote" | "endnote", number: number): string {
	return kind === "footnote" ? String(number) : roman(number)
}

class Turns {
	private written = 0
	private readonly job: RtfJob | undefined

	constructor(job: RtfJob | undefined) {
		this.job = job
	}

	async block(): Promise<void> {
		if (++this.written % TURN_BLOCKS === 0) await turn(this.job)
	}
}

// A picture's encoded form, held from its first use to its last (a part the document shows more than once is read
// and encoded once).
class Pictures<T> {
	private readonly left = new Map<string, number>()
	private readonly held = new Map<string, T>()

	constructor(document: FlatDocument) {
		const count = (blocks: readonly FlatBlock[]): void => {
			for (const block of blocks) {
				if (block.kind === "table") {
					for (const row of block.rows) for (const cell of row) count(cell.blocks)

					continue
				}

				for (const inline of block.inlines)
					if (inline.kind === "image") this.left.set(inline.part, (this.left.get(inline.part) ?? 0) + 1)
			}
		}

		count(document.blocks)

		for (const note of document.notes) count(note.blocks)
	}

	async get(part: string, make: () => Promise<T>): Promise<T> {
		const left = (this.left.get(part) ?? 1) - 1
		const value = this.held.get(part) ?? (await make())

		this.left.set(part, left)

		if (left > 0) this.held.set(part, value)
		else this.held.delete(part)

		return value
	}
}

// ---- plain text

class PlainWriter {
	private readonly out = new Out()
	private readonly lossy: LossyCounts
	private readonly turns: Turns

	constructor(lossy: LossyCounts, turns: Turns) {
		this.lossy = lossy
		this.turns = turns
	}

	private inlines(inlines: readonly FlatInline[]): string {
		let text = ""

		for (const inline of inlines) {
			switch (inline.kind) {
				case "text":
					text += inline.text
					break
				case "tab":
					text += "\t"
					break
				case "break":
					text += CRLF
					break
				case "image":
					this.lossy.add("picture")
					break
				case "note":
					text += `[${noteMark(inline.note, inline.number)}]`
					break
				case "anchor":
					break
			}
		}

		return text
	}

	private paragraph(paragraph: FlatParagraph): string {
		const marker = paragraph.marker
		const label = marker === undefined ? "" : `${marker.text}${marker.suffix === "tab" ? "\t" : marker.suffix === "space" ? " " : ""}`

		return label + this.inlines(paragraph.inlines)
	}

	// A table's rows as lines, its cells separated by tabs (a cell's paragraphs joined by spaces).
	private table(table: FlatTable): string {
		let text = ""

		for (const row of table.rows) text += `${row.map(cell => (cell.merged ? "" : this.cellText(cell.blocks))).join("\t")}${CRLF}`

		return text
	}

	private cellText(blocks: readonly FlatBlock[]): string {
		return blocks
			.map(block => (block.kind === "p" ? this.paragraph(block) : this.table(block).trimEnd()))
			.join(" ")
			.replaceAll(CRLF, " ")
	}

	async blocks(blocks: readonly FlatBlock[], prefix = ""): Promise<void> {
		let first = prefix

		for (const block of blocks) {
			await this.turns.block()

			if (block.kind === "p") this.out.write(`${first}${this.paragraph(block)}${CRLF}`)
			else this.out.write(first === "" ? this.table(block) : `${first}${CRLF}${this.table(block)}`)

			first = ""
		}
	}

	async document(document: FlatDocument): Promise<Uint8Array> {
		await this.blocks(document.blocks)

		if (document.notes.length > 0) this.out.write(CRLF)

		for (const note of document.notes) await this.blocks(note.blocks, `[${noteMark(note.kind, note.number)}] `)

		return this.out.bytes()
	}
}

// ---- HTML

// Schemes a link in the written page may keep: a page opened from disk follows only these.
const LINK_SCHEMES = new Set(["http", "https", "mailto", "ftp", "tel"])
// Pictures a browser shows from a data URI in an img (which runs no script, SVG included).
const WEB_PICTURES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp", "image/bmp", "image/svg+xml"])
// A font family as CSS names it in quotes: letters, digits, spaces and a few marks (nothing ends the declaration).
const FONT_NAME = /^[\p{L}\p{N} _.&+-]+$/u
const LANGUAGE = /^[A-Za-z]{2,8}(?:-[A-Za-z0-9]{1,8})*$/u

// A link's target as the page writes it: an allowed scheme or a fragment; undefined (counted) for anything else.
function webLink(target: string, lossy: LossyCounts): string | undefined {
	if (target.startsWith("#")) return target.length > 1 ? target : undefined

	const scheme = /^([A-Za-z][A-Za-z0-9+.-]*):/u.exec(target.trim())?.[1]?.toLowerCase()

	if (scheme !== undefined && LINK_SCHEMES.has(scheme)) return target.trim()

	lossy.add("linkTarget")

	return undefined
}

function points(twips: number): string {
	return `${String(Math.round(twips * 5) / 100)}pt`
}

const BASE64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"

function base64(bytes: Uint8Array): string {
	const parts: string[] = []
	// A multiple of 3 bytes per piece.
	const piece = 3 * 16_384

	for (let from = 0; from < bytes.length; from += piece) {
		const end = Math.min(bytes.length, from + piece)
		let text = ""

		for (let at = from; at < end; at += 3) {
			const a = bytes[at] ?? 0
			const b = bytes[at + 1] ?? 0
			const c = bytes[at + 2] ?? 0
			const word = (a << 16) | (b << 8) | c

			text +=
				(BASE64[(word >> 18) & 63] ?? "") +
				(BASE64[(word >> 12) & 63] ?? "") +
				(at + 1 < end ? (BASE64[(word >> 6) & 63] ?? "") : "=") +
				(at + 2 < end ? (BASE64[word & 63] ?? "") : "=")
		}

		parts.push(text)
	}

	return parts.join("")
}

function lookStyle(look: FlatLook): string {
	let style = ""

	if (look.font !== undefined && FONT_NAME.test(look.font)) style += `font-family:'${look.font}';`

	style += `font-size:${String(look.size / 2)}pt;`

	if (look.color !== undefined) style += `color:#${look.color};`
	if (look.highlight !== undefined) style += `background-color:#${look.highlight};`
	if (look.caps) style += "text-transform:uppercase;"
	if (look.smallCaps) style += "font-variant:small-caps;"

	return style
}

function wrapLook(html: string, look: FlatLook): string {
	let out = html

	if (look.vertical === "superscript") out = `<sup>${out}</sup>`
	if (look.vertical === "subscript") out = `<sub>${out}</sub>`
	if (look.strike) out = `<s>${out}</s>`
	if (look.underline) out = `<u>${out}</u>`
	if (look.italic) out = `<i>${out}</i>`
	if (look.bold) out = `<b>${out}</b>`

	return `<span style="${escapeAttribute(lookStyle(look))}">${out}</span>`
}

class HtmlWriter {
	private readonly out = new Out()
	private readonly lossy: LossyCounts
	private readonly turns: Turns
	private readonly document: FlatDocument
	// Pictures as base64.
	private readonly pictures: Pictures<string>

	constructor(document: FlatDocument, lossy: LossyCounts, turns: Turns) {
		this.document = document
		this.lossy = lossy
		this.turns = turns
		this.pictures = new Pictures(document)
	}

	private async picture(inline: Extract<FlatInline, { kind: "image" }>): Promise<string> {
		const type = inline.contentType.toLowerCase() === "image/jpg" ? "image/jpeg" : inline.contentType.toLowerCase()

		if (!WEB_PICTURES.has(type)) {
			this.lossy.add("picture")

			return ""
		}

		const data = await this.pictures.get(inline.part, async () => base64(await this.document.pkg.opc.read(inline.part)))
		const width = Math.round(inline.width / EMU_PER_PIXEL)
		const height = Math.round(inline.height / EMU_PER_PIXEL)

		return `<img src="data:${type};base64,${data}" alt="${escapeAttribute(inline.alt)}"${width > 0 ? ` width="${String(width)}"` : ""}${height > 0 ? ` height="${String(height)}"` : ""}>`
	}

	private async inlines(inlines: readonly FlatInline[]): Promise<string> {
		let html = ""
		// The link the written runs are in.
		let open: string | undefined

		const linkTo = (target: string | undefined): void => {
			const href = target === undefined ? undefined : webLink(target, this.lossy)

			if (href === open) return
			if (open !== undefined) html += "</a>"
			if (href !== undefined) html += `<a href="${escapeAttribute(href)}">`

			open = href
		}

		for (const inline of inlines) {
			switch (inline.kind) {
				case "text":
					linkTo(inline.link)
					html += wrapLook(escapeText(inline.text), inline.look)
					break
				case "tab":
					html += wrapLook("\t", inline.look)
					break
				case "break":
					html += inline.type === "page" ? '<br style="break-after:page">' : "<br>"
					break
				case "image":
					linkTo(inline.link)
					html += await this.picture(inline)
					break
				case "note": {
					linkTo(undefined)

					const mark = noteMark(inline.note, inline.number)
					const id = `${inline.note === "footnote" ? "fn" : "en"}${String(inline.number)}`

					html += `<sup><a href="#${id}" id="${id}ref">${mark}</a></sup>`
					break
				}
				case "anchor":
					// An element of its own, not an a: a link around it stays one.
					html += `<span id="${escapeAttribute(inline.name)}"></span>`
					break
			}
		}

		linkTo(undefined)

		return html
	}

	private async paragraph(paragraph: FlatParagraph, prefix: string): Promise<string> {
		const tag = paragraph.heading > 0 ? `h${String(Math.min(6, paragraph.heading))}` : "p"
		let style = ""

		if (paragraph.alignment !== "left") style += `text-align:${paragraph.alignment};`
		if (paragraph.start !== 0) style += `margin-left:${points(paragraph.start)};`
		if (paragraph.end !== 0) style += `margin-right:${points(paragraph.end)};`
		if (paragraph.firstLine !== 0) style += `text-indent:${points(paragraph.firstLine)};`
		if (paragraph.before !== 0) style += `margin-top:${points(paragraph.before)};`
		if (paragraph.after !== 0) style += `margin-bottom:${points(paragraph.after)};`
		if (paragraph.pageBreakBefore) style += "break-before:page;"

		const marker = paragraph.marker
		const label =
			marker === undefined
				? ""
				: wrapLook(
						escapeText(`${marker.text}${marker.suffix === "tab" ? "\t" : marker.suffix === "space" ? " " : ""}`),
						marker.look
					)
		const content = prefix + label + (await this.inlines(paragraph.inlines))

		// An empty paragraph keeps its line.
		return `<${tag}${style === "" ? "" : ` style="${escapeAttribute(style)}"`}>${content === "" ? "<br>" : content}</${tag}>\n`
	}

	private async table(table: FlatTable): Promise<string> {
		const border = table.bordered ? "border:0.5pt solid #000;" : ""
		let html = '<table style="border-collapse:collapse">'

		if (table.columns.some(width => width > 0))
			html += `<colgroup>${table.columns.map(width => `<col style="width:${points(width)}">`).join("")}</colgroup>`

		for (const row of table.rows) {
			html += "<tr>"

			for (const cell of row) {
				if (cell.merged) continue

				const style = `${border}${cell.fill === undefined ? "" : `background-color:#${cell.fill};`}`

				html +=
					"<td" +
					(cell.colSpan > 1 ? ` colspan="${String(cell.colSpan)}"` : "") +
					(cell.rowSpan > 1 ? ` rowspan="${String(cell.rowSpan)}"` : "") +
					(style === "" ? "" : ` style="${style}"`) +
					`>${await this.blockMarkup(cell.blocks)}</td>`
			}

			html += "</tr>\n"
		}

		return `${html}</table>\n`
	}

	private async blockMarkup(blocks: readonly FlatBlock[], prefix = ""): Promise<string> {
		let html = ""
		let first = prefix

		for (const block of blocks) {
			await this.turns.block()

			if (block.kind === "p") {
				html += await this.paragraph(block, first)
				first = ""
			} else html += await this.table(block)
		}

		// A note whose first block is a table: its mark on a line of its own.
		return first === "" ? html : `<p>${first}</p>${html}`
	}

	private async notes(notes: readonly FlatNote[]): Promise<void> {
		if (notes.length === 0) return

		this.out.write('<hr>\n<section class="notes">\n')

		for (const note of notes) {
			const id = `${note.kind === "footnote" ? "fn" : "en"}${String(note.number)}`
			const mark = `<sup><a href="#${id}ref" id="${id}">${noteMark(note.kind, note.number)}</a></sup> `

			this.out.write(await this.blockMarkup(note.blocks, mark))
		}

		this.out.write("</section>\n")
	}

	async write(): Promise<Uint8Array> {
		const document = this.document
		const title = document.title ?? firstText(document.blocks)
		const language = document.language !== undefined && LANGUAGE.test(document.language) ? ` lang="${document.language}"` : ""

		this.out.write(
			`<!DOCTYPE html>\n<html${language}>\n<head>\n<meta charset="utf-8">\n<title>${escapeText(title)}</title>\n` +
				"<style>p,h1,h2,h3,h4,h5,h6{margin:0;white-space:pre-wrap}td{vertical-align:top;padding:0 5.4pt}</style>\n</head>\n<body>\n"
		)

		for (const block of document.blocks) {
			await this.turns.block()
			this.out.write(block.kind === "p" ? await this.paragraph(block, "") : await this.table(block))
		}

		await this.notes(document.notes)
		this.out.write("</body>\n</html>\n")

		return this.out.bytes()
	}
}

// The text of the first paragraph that holds some, as a page's title when the document has none.
function firstText(blocks: readonly FlatBlock[]): string {
	for (const block of blocks) {
		if (block.kind !== "p") continue

		const text = block.inlines
			.map(inline => (inline.kind === "text" ? inline.text : ""))
			.join("")
			.trim()

		if (text !== "") return text.length > 120 ? `${text.slice(0, 120)}…` : text
	}

	return ""
}

// ---- RTF (Microsoft RTF Specification 1.9.1)

// Text as RTF: ASCII as it is (\\, { and } escaped), the rest as \\uN with "?" for readers without Unicode (\\uc1).
function rtfText(text: string): string {
	let out = ""

	for (let at = 0; at < text.length; at++) {
		const code = text.charCodeAt(at)

		if (code === 0x5c || code === 0x7b || code === 0x7d) out += `\\${text[at] ?? ""}`
		else if (code === 0x09) out += "\\tab "
		else if (code === 0xa0) out += "\\~"
		else if (code === 0xad) out += "\\-"
		else if (code === 0x2011) out += "\\_"
		else if (code < 0x20) continue
		else if (code < 0x80) out += text[at] ?? ""
		else out += `\\u${String(code > 0x7fff ? code - 0x10000 : code)}?`
	}

	return out
}

// Pictures RTF holds (RTF 1.9.1, "Pictures") by content type: their blip word.
const RTF_PICTURES: Readonly<Record<string, string>> = {
	"image/png": "pngblip",
	"image/jpeg": "jpegblip",
	"image/jpg": "jpegblip",
	"image/x-emf": "emfblip",
	"image/emf": "emfblip",
	"image/x-wmf": "wmetafile8",
	"image/wmf": "wmetafile8"
}

const HEX_DIGITS = "0123456789abcdef"

// A picture's bytes as hex, 64 bytes a line.
function writeHex(out: Out, bytes: Uint8Array): void {
	for (let from = 0; from < bytes.length; from += 64) {
		let line = from === 0 ? "" : "\n"

		for (let at = from; at < Math.min(bytes.length, from + 64); at++) {
			const byte = bytes[at] ?? 0

			line += (HEX_DIGITS[byte >> 4] ?? "") + (HEX_DIGITS[byte & 15] ?? "")
		}

		out.write(line)
	}
}

// Twips a grid column takes when the table states no width.
const DEFAULT_COLUMN = 1440

// The body is written as it is read; the font and colour tables it fills head the file once it is done.
class RtfWriter {
	private readonly out = new Out()
	private readonly lossy: LossyCounts
	private readonly turns: Turns
	private readonly document: FlatDocument
	private readonly fonts = new Map<string, number>([["Times New Roman", 0]])
	private readonly colors = new Map<string, number>()
	private readonly notes = new Map<string, FlatNote>()
	private readonly pictures: Pictures<Uint8Array>
	// A note's mark, for the first paragraph its note writes.
	private mark = ""

	constructor(document: FlatDocument, lossy: LossyCounts, turns: Turns) {
		this.document = document
		this.lossy = lossy
		this.turns = turns
		this.pictures = new Pictures(document)

		for (const note of document.notes) this.notes.set(`${note.kind}:${String(note.number)}`, note)
	}

	private font(name: string): number {
		let index = this.fonts.get(name)

		if (index === undefined) {
			index = this.fonts.size
			this.fonts.set(name, index)
		}

		return index
	}

	private color(value: string): number {
		let index = this.colors.get(value)

		if (index === undefined) {
			index = this.colors.size + 1
			this.colors.set(value, index)
		}

		return index
	}

	private look(look: FlatLook): string {
		let words = ""

		if (look.bold) words += "\\b"
		if (look.italic) words += "\\i"
		if (look.underline) words += "\\ul"
		if (look.strike) words += "\\strike"
		if (look.vertical === "superscript") words += "\\super"
		if (look.vertical === "subscript") words += "\\sub"
		if (look.caps) words += "\\caps"
		if (look.smallCaps) words += "\\scaps"

		words += `\\fs${String(look.size)}`

		if (look.font !== undefined) words += `\\f${String(this.font(look.font))}`
		if (look.color !== undefined) words += `\\cf${String(this.color(look.color))}`
		if (look.highlight !== undefined) words += `\\highlight${String(this.color(look.highlight))}`

		return words
	}

	private async picture(inline: Extract<FlatInline, { kind: "image" }>): Promise<void> {
		const blip = RTF_PICTURES[inline.contentType.toLowerCase()]

		if (blip === undefined) {
			this.lossy.add("picture")

			return
		}

		const bytes = await this.pictures.get(inline.part, () => this.document.pkg.opc.read(inline.part))
		const width = Math.max(1, Math.round(inline.width / EMU_PER_TWIP))
		const height = Math.max(1, Math.round(inline.height / EMU_PER_TWIP))

		this.out.write(
			`{\\pict\\${blip}\\picw${String(Math.round(width / 15))}\\pich${String(Math.round(height / 15))}\\picwgoal${String(width)}\\pichgoal${String(height)}\n`
		)
		writeHex(this.out, bytes)
		this.out.write("}")
	}

	// A link's field instruction; undefined (counted) for a target the field cannot quote.
	private linkInstruction(target: string): string | undefined {
		const internal = target.startsWith("#")
		const value = internal ? target.slice(1) : target

		if (value === "" || /["\\]/u.test(value)) {
			this.lossy.add("linkTarget")

			return undefined
		}

		return internal ? `HYPERLINK \\\\l "${rtfText(value)}"` : `HYPERLINK "${rtfText(value)}"`
	}

	private async inlines(inlines: readonly FlatInline[], inNote: boolean): Promise<void> {
		const out = this.out
		let open: string | undefined

		const linkTo = (target: string | undefined): void => {
			const instruction = target === undefined ? undefined : this.linkInstruction(target)

			if (instruction === open) return
			if (open !== undefined) out.write("}}}")
			if (instruction !== undefined) out.write(`{\\field{\\*\\fldinst{${instruction}}}{\\fldrslt{`)

			open = instruction
		}

		for (const inline of inlines) {
			switch (inline.kind) {
				case "text":
					linkTo(inline.link)
					out.write(`{${this.look(inline.look)} ${rtfText(inline.text)}}`)
					break
				case "tab":
					out.write(`{${this.look(inline.look)}\\tab}`)
					break
				case "break":
					out.write(inline.type === "page" ? "\\page " : inline.type === "column" ? "\\column " : "\\line ")
					break
				case "image":
					linkTo(inline.link)
					await this.picture(inline)
					break
				case "note": {
					linkTo(undefined)

					const note = this.notes.get(`${inline.note}:${String(inline.number)}`)

					if (note === undefined || inNote) break

					const mark = `{${this.look(inline.look)}\\super\\chftn}`

					out.write(`${mark}{\\footnote${inline.note === "endnote" ? "\\ftnalt" : ""}`)
					this.mark = `${mark} `

					for (const block of note.blocks) await this.block(block, false, true)

					// A note without a paragraph keeps its mark.
					if (this.mark !== "") out.write(`\\pard\\plain ${mark}\\par`)

					this.mark = ""
					out.write("}")
					break
				}
				case "anchor": {
					const name = rtfText(inline.name)

					out.write(`{\\*\\bkmkstart ${name}}{\\*\\bkmkend ${name}}`)
					break
				}
			}
		}

		linkTo(undefined)
	}

	// A paragraph, ended by \\par or (`cell`) \\cell.
	private async paragraph(paragraph: FlatParagraph, cell: boolean, inNote: boolean, end: string): Promise<void> {
		let words = `\\pard\\plain${cell ? "\\intbl" : ""}`

		words +=
			paragraph.alignment === "center"
				? "\\qc"
				: paragraph.alignment === "right"
					? "\\qr"
					: paragraph.alignment === "justify"
						? "\\qj"
						: "\\ql"

		if (paragraph.start !== 0) words += `\\li${String(paragraph.start)}`
		if (paragraph.end !== 0) words += `\\ri${String(paragraph.end)}`
		if (paragraph.firstLine !== 0) words += `\\fi${String(paragraph.firstLine)}`
		if (paragraph.before !== 0) words += `\\sb${String(paragraph.before)}`
		if (paragraph.after !== 0) words += `\\sa${String(paragraph.after)}`
		if (paragraph.heading > 0) words += `\\outlinelevel${String(paragraph.heading - 1)}`
		if (paragraph.pageBreakBefore) words += "\\pagebb"

		const marker = paragraph.marker
		const label =
			marker === undefined
				? ""
				: `{${this.look(marker.look)} ${rtfText(marker.text)}${marker.suffix === "tab" ? "\\tab" : marker.suffix === "space" ? " " : ""}}`
		const mark = this.mark

		this.mark = ""
		this.out.write(`{${words} ${mark}${label}`)
		await this.inlines(paragraph.inlines, inNote)
		this.out.write(`${end}}\n`)
	}

	// A block outside a table, or in a cell (`cell`): a table there is written as its cells' paragraphs (RTF nests
	// tables with \\itap, which this writer does not write), counted.
	private async block(block: FlatBlock, cell: boolean, inNote: boolean): Promise<void> {
		await this.turns.block()

		if (block.kind === "p") return this.paragraph(block, cell, inNote, "\\par")

		if (cell || inNote) {
			this.lossy.add("tableLayout")

			for (const row of block.rows) for (const item of row) for (const inner of item.blocks) await this.block(inner, cell, inNote)

			return
		}

		return this.table(block)
	}

	private async table(table: FlatTable): Promise<void> {
		const out = this.out
		const edges: number[] = []
		let edge = 0

		let count = table.columns.length

		for (const row of table.rows) for (const cell of row) count = Math.max(count, cell.column + cell.colSpan)

		for (let column = 0; column < count; column++) {
			const width = table.columns[column] ?? 0

			edge += width > 0 ? width : DEFAULT_COLUMN
			edges.push(edge)
		}

		const border = table.bordered
			? "\\clbrdrt\\brdrs\\brdrw10\\clbrdrl\\brdrs\\brdrw10\\clbrdrb\\brdrs\\brdrw10\\clbrdrr\\brdrs\\brdrw10"
			: ""

		for (const row of table.rows) {
			if (row.length === 0) continue

			let definition = "\\trowd\\trgaph108\\trleft0"

			for (const cell of row) {
				const right = edges[Math.min(edges.length - 1, cell.column + cell.colSpan - 1)] ?? DEFAULT_COLUMN

				definition +=
					(cell.merged ? "\\clvmrg" : cell.rowSpan > 1 ? "\\clvmgf" : "") +
					border +
					(cell.fill === undefined ? "" : `\\clcbpat${String(this.color(cell.fill))}`) +
					`\\cellx${String(right)}`
			}

			out.write(`${definition}\n`)

			for (const cell of row) {
				const blocks = cell.merged ? [] : cell.blocks

				for (let k = 0; k < blocks.length; k++) {
					const block = blocks[k] as FlatBlock

					if (block.kind === "p" && k === blocks.length - 1) await this.paragraph(block, true, false, "\\cell")
					else await this.block(block, true, false)
				}

				// A cell whose last block is a table (written as its paragraphs) or that holds none ends after them.
				if (blocks.at(-1)?.kind !== "p") out.write("{\\pard\\plain\\intbl \\cell}\n")
			}

			out.write("\\row\n")
		}
	}

	async write(): Promise<Uint8Array> {
		const document = this.document

		for (const block of document.blocks) await this.block(block, false, false)

		const page = document.page
		const fonts = [...this.fonts].map(([name, index]) => `{\\f${String(index)}\\fnil\\fcharset0 ${rtfText(name)};}`).join("")
		const colors = [...this.colors.keys()]
			.map(
				value =>
					`\\red${String(parseInt(value.slice(0, 2), 16))}\\green${String(parseInt(value.slice(2, 4), 16))}\\blue${String(parseInt(value.slice(4, 6), 16))};`
			)
			.join("")
		const info = document.title === undefined ? "" : `{\\info{\\title ${rtfText(document.title)}}}`
		const layout =
			page === undefined
				? ""
				: `\\paperw${String(page.width)}\\paperh${String(page.height)}\\margt${String(page.margins[0])}\\margr${String(page.margins[1])}\\margb${String(page.margins[2])}\\margl${String(page.margins[3])}`

		this.out.write("}\n")
		this.out.prepend(`{\\rtf1\\ansi\\ansicpg1252\\uc1\\deff0{\\fonttbl${fonts}}{\\colortbl;${colors}}${info}${layout}\n`)

		return this.out.bytes()
	}
}

// A .docx (.docm, .dotx, .dotm) as plain text, HTML or RTF.
export async function exportDocx(
	source: Uint8Array,
	to: ExportFormat,
	options: { readonly turns?: RtfTurns | undefined } = {}
): Promise<{ bytes: Uint8Array; lossy: LossyCounts }> {
	const job = jobOf(options.turns)

	try {
		const opened = await openDocxPackage(bytesSource(source), job === undefined ? {} : { slicing: job.aborting })

		// A Word 97–2003 document under a .docx name: converted to its package first.
		if (!opened.ok && opened.reason === "legacyBinary") {
			const converted = await docToDocx(source, options)
			const inner = await exportDocx(converted.bytes, to, options)

			for (const feature of converted.lossy.report("doc", "docx").features) inner.lossy.add(feature.kind, feature.count)

			return inner
		}

		if (!opened.ok) throw new TextConversionError(DOCX_REFUSALS[opened.reason] ?? "corrupt", opened.message)

		const lossy = new LossyCounts()
		const document = await readFlatDocument(opened.package, lossy, job)
		const turns = new Turns(job)
		const bytes =
			to === "txt"
				? await new PlainWriter(lossy, turns).document(document)
				: to === "html"
					? await new HtmlWriter(document, lossy, turns).write()
					: await new RtfWriter(document, lossy, turns).write()

		return { bytes, lossy }
	} catch (error) {
		if (error instanceof RtfAborted) throw new TextConversionError("aborted", "aborted")
		if (error instanceof TextConversionError) throw error

		throw new TextConversionError("corrupt", error instanceof Error ? `${error.name}: ${error.message}` : String(error))
	}
}
