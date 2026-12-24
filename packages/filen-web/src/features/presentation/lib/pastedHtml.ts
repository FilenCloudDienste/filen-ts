import {
	DEFAULT_BULLET,
	MAX_INSERT_COLS,
	MAX_INSERT_ROWS,
	presentationHref,
	xmlSafeText,
	type ColorModel,
	type Paragraph,
	type ParaProps,
	type Run,
	type RunProps
} from "@filen/office/core/presentation"
import { presetColorLower } from "@filen/office/core/drawingml"

// Another app's HTML (a word processor, a browser, a spreadsheet) as slide text, the way PowerPoint pastes it. Kept in
// both modes: paragraphs, line breaks, tabs, lists (bullets and numbering by nesting level, an item's first paragraph
// having the marker; Word's list paragraphs too), alignment, bold, italic, underline, strikethrough, superscript and
// subscript, and http/https/mailto links. "source" (Keep Source Formatting) also keeps the font, its size, the text
// colour and highlight; "destination" (Use Destination Theme) leaves those to the slide. HTML that is one table (a
// spreadsheet's cells, a document's table) is a table, its caption apart from its cells; a table among other content
// becomes lines of tab-separated cells, its caption one before them. Inline styles are read; style sheets and classes
// are not.

export type PasteFormatting = "destination" | "source"

export type PastedHtml =
	| { readonly kind: "text"; readonly paragraphs: readonly Paragraph[] }
	| {
			readonly kind: "table"
			readonly rows: readonly (readonly PastedCell[])[]
			readonly caption?: readonly Paragraph[]
	  }

export interface PastedCell {
	readonly paragraphs: readonly Paragraph[]
	readonly gridSpan?: number
	readonly rowSpan?: number
	readonly hMerge?: boolean
	readonly vMerge?: boolean
}

// Hundredths of a point, as a:rPr@sz allows (ST_TextFontSize).
const MIN_SZ = 100
const MAX_SZ = 400_000
// A list's hanging indent per level (EMU), PowerPoint's for a bullet added to a text box.
const LIST_INDENT = 342_900
const MAX_LEVEL = 8
// 1/100,000 of the font size: PowerPoint's superscript and subscript offsets.
const SUPERSCRIPT = 30_000
const SUBSCRIPT = -25_000
// What one paste converts at most: text past it is cut (a run budget of the body is far larger).
const MAX_RUNS = 20_000

const SKIPPED = new Set(["HEAD", "SCRIPT", "STYLE", "TEMPLATE", "TITLE", "META", "LINK", "NOSCRIPT", "IFRAME", "OBJECT", "SVG", "CANVAS"])
// MathML that is never shown: a formula's source (TeX, content MathML) and a phantom's space-only content.
const NOT_SHOWN = new Set(["ANNOTATION", "ANNOTATION-XML", "MPHANTOM"])
const HIDING_STYLE = /(?:^|;)\s*(?:display\s*:\s*none|visibility\s*:\s*hidden)\s*(?:!important\s*)?(?:;|$)/i
const BLOCKS = new Set([
	"ADDRESS",
	"ARTICLE",
	"ASIDE",
	"BLOCKQUOTE",
	"CAPTION",
	"CENTER",
	"DD",
	"DIV",
	"DL",
	"DT",
	"FIGCAPTION",
	"FIGURE",
	"FOOTER",
	"FORM",
	"H1",
	"H2",
	"H3",
	"H4",
	"H5",
	"H6",
	"HEADER",
	"HR",
	"LI",
	"MAIN",
	"NAV",
	"OL",
	"P",
	"PRE",
	"SECTION",
	"TABLE",
	"TBODY",
	"TFOOT",
	"THEAD",
	"TR",
	"UL"
])
const GENERIC_FAMILIES = new Set([
	"serif",
	"sans-serif",
	"monospace",
	"cursive",
	"fantasy",
	"system-ui",
	"ui-serif",
	"ui-sans-serif",
	"ui-monospace",
	"inherit",
	"initial"
])

// A CSS colour as six hex digits; undefined for a transparent, partly transparent or unread one.
export function cssColor(value: string): string | undefined {
	const text = value.trim().toLowerCase()

	if (text === "") return undefined

	// element.style keeps a colour's name; DrawingML's names are CSS's but for this one.
	const named = text === "rebeccapurple" ? "663399" : presetColorLower(text)

	if (named !== undefined) return named

	const hex = /^#([0-9a-f]{3}|[0-9a-f]{6})$/u.exec(text)?.[1]

	if (hex !== undefined) return (hex.length === 3 ? hex.replace(/./gu, digit => digit + digit) : hex).toUpperCase()

	const rgb = /^rgba?\(\s*(\d{1,3})[\s,]+(\d{1,3})[\s,]+(\d{1,3})(?:\s*[,/]\s*([\d.]+%?))?\s*\)$/u.exec(text)

	if (rgb === null) return undefined

	const alpha = rgb[4]

	if (alpha !== undefined && (alpha.endsWith("%") ? Number.parseFloat(alpha) < 100 : Number.parseFloat(alpha) < 1)) return undefined

	return [rgb[1], rgb[2], rgb[3]]
		.map(channel =>
			Math.min(255, Number(channel ?? 0))
				.toString(16)
				.padStart(2, "0")
		)
		.join("")
		.toUpperCase()
}

// A CSS font size in hundredths of a point; relative sizes (em, %) scale `parent` when it is known.
export function cssFontSize(value: string, parent: number | undefined): number | undefined {
	const match = /^([\d.]+)\s*(pt|px|em|rem|%)$/u.exec(value.trim().toLowerCase())

	if (match === null) return undefined

	const amount = Number.parseFloat(match[1] ?? "")

	if (!Number.isFinite(amount) || amount <= 0) return undefined

	let points: number | undefined

	switch (match[2]) {
		case "pt":
			points = amount
			break
		case "px":
			points = amount * 0.75
			break
		case "%":
			points = parent === undefined ? undefined : (parent / 100) * (amount / 100)
			break
		default:
			points = parent === undefined ? undefined : (parent / 100) * amount
	}

	return points === undefined ? undefined : Math.min(MAX_SZ, Math.max(MIN_SZ, Math.round(points * 100)))
}

// The first named family of a CSS font-family list (a generic one names none).
export function cssFontFamily(value: string): string | undefined {
	for (const entry of value.split(",")) {
		const name = entry
			.trim()
			.replace(/^["']|["']$/gu, "")
			.trim()

		if (name === "" || GENERIC_FAMILIES.has(name.toLowerCase())) continue

		return name
	}

	return undefined
}

interface Inline {
	readonly rPr: RunProps
	readonly pre: boolean
}

// A numbered list as it is read. Its paragraphs share one start (a paragraph with another start begins a run of its
// own, ECMA-376 §21.1.2.4.1); an unnumbered one at its level or above ends the run.
interface NumberedList {
	readonly level: number
	readonly scheme: string
	startAt: number
	// The number of its next item.
	next: number
	broken: boolean
}

interface ListItem {
	readonly list: NumberedList | undefined
	// A paragraph of it has its bullet or number: the ones after it have none.
	marked: boolean
}

interface Block {
	readonly pPr: ParaProps
	readonly item?: ListItem
}

function solid(rgb: string): ColorModel {
	return { kind: "srgb", rgb }
}

function without(rPr: RunProps, keys: readonly (keyof RunProps)[]): RunProps {
	if (!keys.some(key => rPr[key] !== undefined)) return rPr

	return Object.fromEntries(Object.entries(rPr).filter(([key]) => !keys.includes(key as keyof RunProps))) as RunProps
}

// The inline formatting an element adds to what it inherits.
function inlineOf(element: HTMLElement, inherited: Inline, keep: PasteFormatting): Inline {
	const tag = element.tagName
	const style = element.style
	let rPr: RunProps = inherited.rPr
	const set = (patch: RunProps): void => {
		rPr = { ...rPr, ...patch }
	}

	if (tag === "B" || tag === "STRONG" || /^H[1-6]$/u.test(tag) || tag === "TH") set({ b: true })
	if (tag === "I" || tag === "EM" || tag === "CITE" || tag === "DFN" || tag === "VAR") set({ i: true })
	if (tag === "U" || tag === "INS") set({ u: "sng" })
	if (tag === "S" || tag === "STRIKE" || tag === "DEL") set({ strike: "sngStrike" })
	if (tag === "SUP") set({ baseline: SUPERSCRIPT })
	if (tag === "SUB") set({ baseline: SUBSCRIPT })

	const weight = style.fontWeight

	if (weight !== "") set({ b: weight === "bold" || weight === "bolder" || Number.parseInt(weight, 10) >= 600 })

	const fontStyle = style.fontStyle

	if (fontStyle !== "") set({ i: fontStyle === "italic" || fontStyle === "oblique" })

	const decoration = `${style.textDecorationLine} ${style.textDecoration}`

	if (/\bunderline\b/u.test(decoration)) set({ u: "sng" })
	if (/\bline-through\b/u.test(decoration)) set({ strike: "sngStrike" })
	if (/\bnone\b/u.test(decoration) && !/underline|line-through/u.test(decoration)) rPr = without(rPr, ["u", "strike"])

	const vertical = style.verticalAlign

	if (vertical === "super") set({ baseline: SUPERSCRIPT })
	else if (vertical === "sub") set({ baseline: SUBSCRIPT })

	if (tag === "A") {
		const href = presentationHref(element.getAttribute("href") ?? "")

		if (href !== undefined) set({ hlinkClick: { kind: "url", href } })
	}

	if (keep === "source") {
		const sz = cssFontSize(style.fontSize, rPr.sz)

		// A superscript or subscript is drawn smaller than its size: the source's own reduction would shrink it twice.
		if (sz !== undefined && (rPr.baseline === undefined || inherited.rPr.sz === undefined || sz >= inherited.rPr.sz)) set({ sz })

		const family = cssFontFamily(style.fontFamily) ?? (tag === "FONT" ? cssFontFamily(element.getAttribute("face") ?? "") : undefined)

		if (family !== undefined) set({ latin: { typeface: family } })

		const color = cssColor(style.color) ?? (tag === "FONT" ? cssColor(element.getAttribute("color") ?? "") : undefined)

		if (color !== undefined) set({ fill: { kind: "solid", color: solid(color) } })

		const highlight = cssColor(style.backgroundColor)

		if (highlight !== undefined && !BLOCKS.has(tag)) set({ highlight: solid(highlight) })
	}

	const whiteSpace = style.whiteSpace
	const pre = tag === "PRE" || (whiteSpace === "" ? inherited.pre : whiteSpace.startsWith("pre") || whiteSpace === "break-spaces")

	return rPr === inherited.rPr && pre === inherited.pre ? inherited : { rPr, pre }
}

// What a table, its section or row adds for its cells. A normal weight or style that undoes nothing stays unset: it
// would turn off the bold of the slide's table style.
function tablePartInline(element: HTMLElement, inherited: Inline, keep: PasteFormatting): Inline {
	const own = inlineOf(element, inherited, keep)
	const idle = (["b", "i"] as const).filter(key => own.rPr[key] === false && inherited.rPr[key] === undefined)

	return idle.length === 0 ? own : { ...own, rPr: without(own.rPr, idle) }
}

function alignOf(element: HTMLElement): ParaProps["algn"] | undefined {
	const styled = element.style.textAlign
	const attribute = element.getAttribute("align") ?? ""
	const align = (styled !== "" ? styled : attribute !== "" ? attribute : element.tagName === "CENTER" ? "center" : "").toLowerCase()

	switch (align) {
		case "left":
		case "start":
			return "l"
		case "center":
			return "ctr"
		case "right":
		case "end":
			return "r"
		case "justify":
			return "just"
		default:
			return undefined
	}
}

function sameRunProps(a: RunProps, b: RunProps): boolean {
	return a === b || JSON.stringify(a) === JSON.stringify(b)
}

// Paragraphs built as the tree is walked: text joins the open paragraph, a block boundary closes it.
class ParagraphBuilder {
	readonly paragraphs: Paragraph[] = []
	// The numbered lists being read, the innermost last.
	readonly lists: NumberedList[] = []
	private runs: Run[] | undefined
	private block: Block = { pPr: {} }
	// The open paragraph ends in collapsible white space (a following space is dropped).
	private trailingSpace = true
	// A block that held only non-breaking spaces: an empty line, as Word marks one.
	private blank = false
	private count = 0

	get full(): boolean {
		return this.count >= MAX_RUNS
	}

	text(value: string, inline: Inline, block: Block): void {
		let text = value

		if (!inline.pre) {
			text = text.replace(/[\t\n\r\f ]+/gu, " ")

			if (this.trailingSpace) text = text.replace(/^ /u, "")
		}

		if (text === "") return

		if (!inline.pre && /^ +$/u.test(text) && this.runs === undefined) {
			this.blank = true
			this.block = block

			return
		}

		const lines = inline.pre ? text.replace(/\r\n?/gu, "\n").split("\n") : [text]

		lines.forEach((line, index) => {
			if (index > 0) this.lineBreak(inline, block)
			if (line !== "") this.push(line.replace(/ /gu, " "), inline.rPr, block)
		})

		this.trailingSpace = !inline.pre && text.endsWith(" ")
	}

	tab(inline: Inline, block: Block): void {
		this.push("\t", inline.rPr, block)
		this.trailingSpace = false
	}

	lineBreak(inline: Inline, block: Block): void {
		this.open(block).push({ kind: "br", rPr: inline.rPr })
		this.count++
		this.trailingSpace = true
	}

	// Ends the open paragraph (a block's edge); an empty line where the block held only non-breaking spaces.
	close(): void {
		const runs = this.runs

		if (runs !== undefined) {
			// A browser shows no line for a break that ends a block.
			if (runs[runs.length - 1]?.kind === "br") runs.pop()

			const last = runs[runs.length - 1]

			if (last?.kind === "r" && last.text.endsWith(" ")) runs[runs.length - 1] = { ...last, text: last.text.replace(/ +$/u, "") }

			this.add(runs.filter(run => run.kind !== "r" || run.text !== ""))
		} else if (this.blank) {
			this.add([])
		}

		this.runs = undefined
		this.blank = false
		this.trailingSpace = true
	}

	// A finished paragraph; in a list item, the first with text has its marker.
	private add(runs: Run[]): void {
		const { item } = this.block
		const shown = runs.length > 0
		let pPr = this.block.pPr
		let numbered: NumberedList | undefined

		if (item?.marked === true) pPr = { ...pPr, indent: 0, bullet: { kind: "none" } }
		else if (item !== undefined && shown) {
			item.marked = true
			numbered = item.list
		} else if (item?.list !== undefined) {
			// An empty line before the item's text: the start of the run it is in, which another start would split.
			const { scheme, broken, next, startAt } = item.list

			pPr = { ...pPr, bullet: autoNumber(scheme, broken ? next : startAt) }
		}

		if (numbered !== undefined) {
			if (numbered.broken) numbered.startAt = numbered.next

			numbered.broken = false
			numbered.next++
			pPr = { ...pPr, bullet: autoNumber(numbered.scheme, numbered.startAt) }
		}

		// A numbered paragraph without text shows no number and ends no run.
		if (shown || pPr.bullet?.kind !== "autoNum") {
			for (const list of this.lists) if (list !== numbered && list.level >= (pPr.lvl ?? 0)) list.broken = true
		}

		this.paragraphs.push({ pPr, runs })
	}

	private open(block: Block): Run[] {
		if (this.runs === undefined) {
			this.runs = []
			this.block = block
		}

		return this.runs
	}

	private push(text: string, rPr: RunProps, block: Block): void {
		const clean = xmlSafeText(text)

		if (clean === "" || this.full) return

		const runs = this.open(block)
		const last = runs[runs.length - 1]

		if (last?.kind === "r" && sameRunProps(last.rPr, rPr)) {
			runs[runs.length - 1] = { ...last, text: last.text + clean }

			return
		}

		runs.push({ kind: "r", text: clean, rPr })
		this.count++
	}
}

interface Walk {
	readonly keep: PasteFormatting
	readonly out: ParagraphBuilder
	// Word's numbered lists running, by level: the scheme and start each run's paragraphs share (a paragraph with
	// another start begins a run of its own, ECMA-376 §21.1.2.4.1).
	readonly word: Map<number, { readonly scheme: string; readonly startAt: number | undefined; next: number }>
}

// Word marks a tab as a span of spaces with mso-tab-count.
function msoTabs(element: HTMLElement): number {
	const count = /mso-tab-count:\s*(\d+)/u.exec(element.getAttribute("style") ?? "")?.[1]

	return count === undefined ? 0 : Math.min(64, Number.parseInt(count, 10))
}

// Word writes a list item as a paragraph styled mso-list (its list, level and override), its bullet or number as
// literal text in a span styled mso-list:Ignore.
const MSO_LIST = /mso-list:\s*l\d+\s+level(\d+)/iu
const MSO_IGNORE = /mso-list:\s*ignore/iu
// A number's marker as Word writes it: "1.", "a)", "(iv)".
const NUMBER_MARKER = /^(\()?(\d+|[a-z]{1,4})([.)])$/iu
const ROMAN_NUMERAL = /^m{0,3}(?:cm|cd|d?c{0,3})(?:xc|xl|l?x{0,3})(?:ix|iv|v?i{0,3})$/u
const ROMAN_VALUES: Readonly<Record<string, number>> = { i: 1, v: 5, x: 10, l: 50, c: 100, d: 500, m: 1000 }
// ST_TextBulletStartAtNum's largest value.
const MAX_START = 32_767

type NumberKind = "arabic" | "alphaLc" | "alphaUc" | "romanLc" | "romanUc"

// A numbered list's look as DrawingML names it (ST_TextAutonumberScheme, ECMA-376 §20.1.10.61).
interface Numbering {
	readonly scheme: string
	// The marker's own value (Word's list paragraphs carry their number).
	readonly value?: number
}

function romanValue(text: string): number {
	let total = 0

	for (let k = 0; k < text.length; k++) {
		const value = ROMAN_VALUES[text[k] ?? ""] ?? 0
		const next = ROMAN_VALUES[text[k + 1] ?? ""] ?? 0

		total += value < next ? -value : value
	}

	return total
}

// A Word marker's numbering: "iv." roman, "b)" a letter, "(3)" a number in parentheses. A lone i, v or x is read as a
// roman numeral (Word's lower-roman lists start "i."), any other lone letter as a letter.
function markerNumbering(marker: string): Numbering | undefined {
	const match = NUMBER_MARKER.exec(marker)

	if (match === null) return undefined

	const open = match[1] !== undefined
	const body = match[2] ?? ""
	const close = match[3] ?? "."
	const lower = body.toLowerCase()
	const suffix = close === "." ? (open ? undefined : "Period") : open ? "ParenBoth" : "ParenR"

	if (suffix === undefined) return undefined

	const upper = body !== lower
	let kind: NumberKind
	let value: number

	if (/^\d+$/u.test(body)) {
		kind = "arabic"
		value = Number.parseInt(body, 10)
	} else if (ROMAN_NUMERAL.test(lower) && (lower.length > 1 || /^[ivx]$/u.test(lower))) {
		kind = upper ? "romanUc" : "romanLc"
		value = romanValue(lower)
	} else if (/^([a-z])\1*$/u.test(lower)) {
		kind = upper ? "alphaUc" : "alphaLc"
		value = lower.charCodeAt(0) - 96 + 26 * (lower.length - 1)
	} else return undefined

	return { scheme: `${kind}${suffix}`, value }
}

// An HTML list's numbering: its type attribute (HTML §4.4.5) or its list-style-type, as a browser shows it ("a.").
function listNumbering(list: HTMLElement): Numbering {
	const type = list.getAttribute("type")?.trim()
	const style = list.style.listStyleType.trim().toLowerCase()
	let kind: NumberKind = "arabic"

	if (type === "a" || style === "lower-alpha" || style === "lower-latin") kind = "alphaLc"
	else if (type === "A" || style === "upper-alpha" || style === "upper-latin") kind = "alphaUc"
	else if (type === "i" || style === "lower-roman") kind = "romanLc"
	else if (type === "I" || style === "upper-roman") kind = "romanUc"

	return { scheme: `${kind}Period` }
}

function msoIgnored(element: HTMLElement): boolean {
	return MSO_IGNORE.test(element.getAttribute("style") ?? "")
}

function msoListItem(element: HTMLElement): { readonly level: number; readonly numbering: Numbering | undefined } | undefined {
	const level = MSO_LIST.exec(element.getAttribute("style") ?? "")?.[1]

	if (level === undefined) return undefined

	let marker = ""

	for (const span of element.getElementsByTagName("span")) {
		if (!msoIgnored(span)) continue

		marker = span.textContent.replace(/[\s ]+/gu, "")
		break
	}

	return { level: Math.max(0, Number.parseInt(level, 10) - 1), numbering: markerNumbering(marker) }
}

// A Word list paragraph's numbering as its run has it: the first of a run at its level starts at its own number, the
// rest share that start; a shallower paragraph ends the deeper runs.
function wordNumbering(state: Walk, level: number, numbering: Numbering | undefined): Numbering | undefined {
	const runs = state.word

	for (const at of [...runs.keys()]) if (at > level) runs.delete(at)

	if (numbering === undefined) {
		runs.delete(level)

		return undefined
	}

	const running = runs.get(level)
	const value = numbering.value

	// A marker that is not the run's next number (a list override restarting or skipping) starts a run of its own.
	if (running?.scheme === numbering.scheme && (value === undefined || value <= 1 || value === running.next)) {
		running.next++

		return { scheme: numbering.scheme, ...(running.startAt === undefined ? {} : { value: running.startAt }) }
	}

	const startAt = value !== undefined && value > 1 ? Math.min(MAX_START, value) : undefined

	runs.set(level, { scheme: numbering.scheme, startAt, next: (startAt ?? 1) + 1 })

	return { scheme: numbering.scheme, ...(startAt === undefined ? {} : { value: startAt }) }
}

function autoNumber(scheme: string, startAt: number | undefined): NonNullable<ParaProps["bullet"]> {
	return { kind: "autoNum", scheme, ...(startAt === undefined || startAt <= 1 ? {} : { startAt: Math.min(MAX_START, startAt) }) }
}

// A list paragraph's properties at `level`: PowerPoint's bullet, or its numbering in `numbering`'s scheme from its
// value, with its hanging indent.
function listPPr(base: ParaProps, level: number, numbering: Numbering | undefined): ParaProps {
	const lvl = Math.min(MAX_LEVEL, level)

	return {
		...base,
		...(lvl === 0 ? {} : { lvl }),
		marL: (lvl + 1) * LIST_INDENT,
		indent: -LIST_INDENT,
		bullet: numbering === undefined ? DEFAULT_BULLET : autoNumber(numbering.scheme, numbering.value)
	}
}

function hidden(element: HTMLElement): boolean {
	return element.style.display === "none" || element.style.visibility === "hidden" || element.hidden !== false
}

function shownForeign(element: Element): boolean {
	const tag = element.tagName.toUpperCase()

	return (
		!SKIPPED.has(tag) &&
		!NOT_SHOWN.has(tag) &&
		!element.hasAttribute("hidden") &&
		!HIDING_STYLE.test(element.getAttribute("style") ?? "")
	)
}

function walk(node: Node, inline: Inline, block: Block, level: number, state: Walk): void {
	if (state.out.full) return

	if (node.nodeType === Node.TEXT_NODE) {
		state.out.text(node.nodeValue ?? "", inline, block)

		return
	}

	if (node.nodeType !== Node.ELEMENT_NODE) return

	// An element that is not HTML's (MathML) has none of its styling: its text runs on in the text around it.
	if (!(node instanceof HTMLElement)) {
		if (shownForeign(node as Element)) walkChildren(node, inline, block, level, state, false)

		return
	}

	const element = node
	const tag = element.tagName.toUpperCase()

	if (SKIPPED.has(tag) || hidden(element) || msoIgnored(element)) return

	if (tag === "BR") {
		state.out.lineBreak(inline, block)

		return
	}

	const tabs = msoTabs(element)

	if (tabs > 0) {
		for (let k = 0; k < tabs; k++) state.out.tab(inline, block)

		return
	}

	if (tag === "TABLE") {
		const table = tablePartInline(element, inline, state.keep)

		state.out.close()
		walkCaption(element, table, block, level, state)

		for (const row of tableRows(element, table, state.keep)) {
			row.cells.forEach((cell, k) => {
				if (k > 0) state.out.tab(row.inline, block)

				walkCellFlat(cell, row.inline, block, level, state)
			})
			state.out.close()
		}

		return
	}

	const own = inlineOf(element, inline, state.keep)

	if (tag === "UL" || tag === "OL") {
		state.out.close()

		const start = Number.parseInt(element.getAttribute("start") ?? "", 10)
		const first = Number.isInteger(start) && start > 1 ? start : 1
		const numbering = tag === "OL" ? { ...listNumbering(element), value: first } : undefined
		const list: NumberedList | undefined =
			numbering === undefined
				? undefined
				: { level: Math.min(MAX_LEVEL, level), scheme: numbering.scheme, startAt: first, next: first, broken: false }
		const outer = aligned(block, element)
		const pPr = listPPr(outer.pPr, level, numbering)

		state.word.clear()

		if (list !== undefined) state.out.lists.push(list)

		for (const child of element.childNodes) {
			// A list directly in a list (as Google Docs nests them) is the next level's, through the list branch.
			if (!(child instanceof HTMLElement) || child.tagName.toUpperCase() !== "LI") {
				walk(child, own, outer, level + 1, state)
				continue
			}

			if (hidden(child) || msoIgnored(child)) continue

			const item = aligned({ pPr, item: { list, marked: false } }, child)

			walkChildren(child, inlineOf(child, own, state.keep), item, level + 1, state, true)
		}

		state.out.close()

		if (list !== undefined) state.out.lists.pop()

		return
	}

	if (!BLOCKS.has(tag) && tag !== "TD" && tag !== "TH" && tag !== "LI") {
		walkChildren(element, own, block, level, state, false)

		return
	}

	const word = msoListItem(element)

	// A paragraph that is no list item ends Word's runs.
	if (word === undefined && tag !== "LI" && tag !== "TD" && tag !== "TH") state.word.clear()

	const inner: Block =
		word === undefined ? block : { pPr: listPPr(block.pPr, word.level, wordNumbering(state, word.level, word.numbering)) }

	walkChildren(element, own, aligned(inner, element), level, state, true)
}

// The block with the element's own alignment, where it has one.
function aligned(block: Block, element: HTMLElement): Block {
	const algn = alignOf(element)

	return algn === undefined ? block : { ...block, pPr: { ...block.pPr, algn } }
}

function walkChildren(node: Node, inline: Inline, block: Block, level: number, state: Walk, isBlock: boolean): void {
	if (isBlock) state.out.close()

	for (const child of node.childNodes) walk(child, inline, block, level, state)

	if (isBlock) state.out.close()
}

// A cell's content in a line of tab-separated cells: its blocks and line breaks run together with spaces.
function walkCellFlat(cell: HTMLElement, inline: Inline, block: Block, level: number, state: Walk): void {
	const flat = new ParagraphBuilder()

	// Only its runs are read: the block's list item stays the line's to mark.
	walkChildren(cell, inlineOf(cell, inline, state.keep), { pPr: {} }, level, { keep: state.keep, out: flat, word: new Map() }, true)
	flat.paragraphs.forEach((paragraph, k) => {
		if (k > 0) state.out.text(" ", inline, block)

		for (const run of paragraph.runs) {
			if (run.kind === "r") state.out.text(run.text, { rPr: run.rPr, pre: true }, block)
			else if (run.kind === "br") state.out.text(" ", { rPr: run.rPr, pre: true }, block)
		}
	})
}

interface TableRow {
	readonly cells: readonly HTMLElement[]
	// The formatting its cells inherit from the table, its section and it.
	readonly inline: Inline
}

// A table's rows (its own only: a nested table's are its cells' content), `inline` its own formatting.
function* tableRows(parent: HTMLElement, inline: Inline, keep: PasteFormatting): Generator<TableRow> {
	for (const child of parent.children) {
		if (!(child instanceof HTMLElement)) continue

		const tag = child.tagName.toUpperCase()

		if (tag === "TR") {
			yield {
				cells: [...child.children].filter((cell): cell is HTMLElement => /^T[DH]$/u.test(cell.tagName.toUpperCase())),
				inline: tablePartInline(child, inline, keep)
			}
		} else if (tag === "THEAD" || tag === "TBODY" || tag === "TFOOT")
			yield* tableRows(child, tablePartInline(child, inline, keep), keep)
	}
}

// A table's caption as the paragraphs before its rows.
function walkCaption(table: HTMLElement, inline: Inline, block: Block, level: number, state: Walk): void {
	for (const child of table.children) if (child.tagName.toUpperCase() === "CAPTION") walk(child, inline, block, level, state)
}

// The one table the HTML holds, when nothing but white space is around it.
function loneTable(body: HTMLElement): HTMLElement | undefined {
	let found: HTMLElement | undefined

	const visit = (node: Node): boolean => {
		for (const child of node.childNodes) {
			if (child.nodeType === Node.TEXT_NODE) {
				if ((child.nodeValue ?? "").replace(/[\s ]+/gu, "") !== "") return false

				continue
			}

			if (child.nodeType !== Node.ELEMENT_NODE) continue

			const element = child as HTMLElement
			const tag = element.tagName.toUpperCase()

			if (SKIPPED.has(tag) || tag === "BR" || tag === "COL" || tag === "COLGROUP") continue
			if (tag === "TABLE") {
				if (found !== undefined) return false

				found = element
				continue
			}

			if (!visit(element)) return false
		}

		return true
	}

	return visit(body) ? found : undefined
}

function spanOf(cell: HTMLElement, attribute: "colspan" | "rowspan"): number {
	const value = Number.parseInt(cell.getAttribute(attribute) ?? "1", 10)

	return Number.isInteger(value) && value > 1 ? Math.min(value, attribute === "colspan" ? MAX_INSERT_COLS : MAX_INSERT_ROWS) : 1
}

// The table as a grid of cells: spans as gridSpan/rowSpan on the first cell and merged cells after it. Undefined past
// the insertable size, or for a table without cells.
function pastedTable(table: HTMLElement, keep: PasteFormatting): PastedHtml | undefined {
	const own = tablePartInline(table, { rPr: {}, pre: false }, keep)
	const rows: TableRow[] = []

	// Past the insertable size before any cell is converted (the HTML then pastes as text).
	for (const row of tableRows(table, own, keep)) {
		let width = 0

		for (const cell of row.cells) width += spanOf(cell, "colspan")

		if (width > MAX_INSERT_COLS || rows.length === MAX_INSERT_ROWS) return undefined

		rows.push(row)
	}

	const grid: (PastedCell | undefined)[][] = []

	for (const [r, { cells, inline }] of rows.entries()) {
		grid[r] ??= []

		let c = 0

		for (const cell of cells) {
			const line = grid[r] ?? []

			while (line[c] !== undefined) c++

			const colSpan = spanOf(cell, "colspan")
			const rowSpan = Math.min(spanOf(cell, "rowspan"), rows.length - r)
			const out = new ParagraphBuilder()

			walkChildren(cell, inlineOf(cell, inline, keep), aligned({ pPr: {} }, cell), 0, { keep, out, word: new Map() }, true)

			for (let dr = 0; dr < rowSpan; dr++) {
				const target = (grid[r + dr] ??= [])

				for (let dc = 0; dc < colSpan; dc++) {
					const first = dr === 0 && dc === 0

					target[c + dc] = first
						? {
								paragraphs: out.paragraphs,
								...(colSpan > 1 ? { gridSpan: colSpan } : {}),
								...(rowSpan > 1 ? { rowSpan } : {})
							}
						: { paragraphs: [], ...(dc > 0 ? { hMerge: true } : {}), ...(dr > 0 ? { vMerge: true } : {}) }
				}
			}

			c += colSpan
		}
	}

	const cols = Math.max(0, ...grid.map(line => line.length))

	if (grid.length === 0 || cols === 0 || grid.length > MAX_INSERT_ROWS || cols > MAX_INSERT_COLS) return undefined

	const caption = new ParagraphBuilder()

	walkCaption(table, own, { pPr: {} }, 0, { keep, out: caption, word: new Map() })

	const captioned = framed(caption.paragraphs)

	return {
		kind: "table",
		...(captioned.length === 0 ? {} : { caption: captioned }),
		rows: grid.map(line => Array.from({ length: cols }, (_, c) => line[c] ?? { paragraphs: [] }))
	}
}

// Without the empty lines before and after: the HTML's framing, not the text's.
function framed(paragraphs: readonly Paragraph[]): readonly Paragraph[] {
	const shown = (paragraph: Paragraph): boolean => paragraph.runs.length > 0

	return paragraphs.slice(paragraphs.findIndex(shown), paragraphs.findLastIndex(shown) + 1)
}

// The slide content another app's HTML pastes as; undefined when it holds no text.
export function pastedHtml(html: string, keep: PasteFormatting): PastedHtml | undefined {
	if (html.trim() === "") return undefined

	const body = new DOMParser().parseFromString(html, "text/html").body

	const table = loneTable(body)
	const asTable = table === undefined ? undefined : pastedTable(table, keep)

	if (asTable !== undefined) return asTable

	const out = new ParagraphBuilder()

	walkChildren(body, { rPr: {}, pre: false }, { pPr: {} }, 0, { keep, out, word: new Map() }, true)

	const paragraphs = framed(out.paragraphs)

	return paragraphs.length === 0 ? undefined : { kind: "text", paragraphs }
}
