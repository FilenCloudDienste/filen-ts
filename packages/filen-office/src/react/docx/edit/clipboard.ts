import {
	DOMParser,
	DOMSerializer,
	Fragment,
	Slice,
	type DOMOutputSpec,
	type Mark,
	type MarkType,
	type Node,
	type ResolvedPos
} from "prosemirror-model"
import { TextSelection, type Transaction } from "prosemirror-state"
import { docxSchema, editsLimited, type DocxEditorSession, type MarkerList } from "../../../core/docx/edit/index"
import type { PagedEditor } from "../../../core/docx/paged/index"
import { COMMENT_MOVE_META, freshSlice, freshSliceKeeping } from "../../../core/docx/edit/invariants/index"
import { sourceCopies } from "../../../core/docx/edit/session"
import { keepCopiedMedia } from "../../../core/docx/objects/edit"
import { PastedDrawings } from "../../../core/docx/stories/storyCopy"
import { RevisionView, revisionHidden } from "../../../core/docx/model/kinds"
import { shownFieldText } from "../../../core/docx/layout/fields"
import { originalViewCopy } from "../../../core/docx/math/edit"
import { docxComments } from "../../../core/docx/review/comments"
import { symbolTable, symbolToUnicode } from "../../../core/fonts/index"
import { NO_SOURCE } from "../../../core/docx/edit/schema"
import type { ListKind } from "../../../core/docx/edit/listLibrary"
import { canInsertTable, newTableLayout } from "../../../core/docx/edit/tables/ops"
import { commandAllowed, formattingRestricted, styleLocked } from "../../../core/docx/edit/protection"
import { linkFormatting } from "../../../core/docx/edit/handlers/insert"
import { linkTargetRefusal, linkTargetUri } from "../../../core/docx/edit/commands/insert"
import { MAX_TABLE_COLUMNS, MAX_TABLE_ROWS } from "../../../core/docx/edit/commands/tables"
import { MAX_HALF_POINTS } from "../../../core/docx/edit/commands/formatting"
import { canonicalStyleName, headingLevelOfName } from "../../../core/docx/styles/styles"
import { presetColorLower } from "../../../core/drawingml/presetColors"

// The clipboard of the editing views (the paged editor's input sink, the reflowed view): what a copy writes
// (structure and formatting as HTML, and text as Word copies it), how a paste is read (HTML rebuilt from its text,
// structure and formatting first, plain text a paragraph per line), and the last copy or cut pasted back whole (a
// cut's comment anchors moved).

const nodes = docxSchema.nodes

function symbolCode(char: unknown): char is number {
	return typeof char === "number" && Number.isInteger(char) && char > 0 && char <= 0x10ffff
}

// A w:sym as the character it shows: a symbol font's code (Symbol, Wingdings...) as the Unicode character the
// font draws there, any other code as itself. What the views show, a copy writes and assistive technology reads.
export function symbolText(node: Node): string {
	const char = node.attrs["char"]
	const font = node.attrs["font"]

	if (!symbolCode(char)) return ""

	const table = typeof font === "string" ? symbolTable(font) : undefined
	const mapped = table === undefined ? 0 : symbolToUnicode(table, char)

	return String.fromCodePoint(mapped > 0 ? mapped : char)
}

export function attrText(name: string): (node: Node) => string {
	return node => {
		const value = node.attrs[name]

		return typeof value === "string" ? value : ""
	}
}

// What a field shows: its result, or a MACROBUTTON's display text where it has none.
export function fieldText(node: Node): string {
	return shownFieldText(attrText("result")(node), attrText("instruction")(node))
}

// What a copy writes of a paragraph beyond its text, from the document's styles and lists.
export interface CopiedParagraphs {
	// The level (1-9) of the heading style paragraph `node` is in, undefined for none.
	heading(node: Node): number | undefined
	// The list paragraph `node` is an item of, undefined for none.
	list(node: Node): { readonly kind: ListKind; readonly numId: number; readonly ilvl: number } | undefined
}

// The paragraphs of the session `session` gives (the story being edited) as a copy writes them.
export function copiedParagraphs(session: () => DocxEditorSession): CopiedParagraphs {
	return {
		heading: node => {
			const id = node.attrs["styleId"] as string | null

			if (id === null) return undefined

			const context = session().context
			const name = context.resolver.styles.byId(id)?.canonicalName ?? context.newStyles.get(id)

			return name === undefined ? undefined : headingLevelOfName(canonicalStyleName(name))
		},
		list: node => session().formats.listOf(node)
	}
}

// CSS text alignment of a paragraph's w:jc.
const CSS_ALIGN: Readonly<Record<string, string>> = {
	left: "left",
	start: "left",
	center: "center",
	right: "right",
	end: "right",
	both: "justify",
	distribute: "justify"
}
const HEX_COLOR = /^[0-9A-Fa-f]{6}$/
// A font name a copy writes into CSS and a paste takes: letters, digits, spaces and a few separators only, so it
// can never end the declaration it is in.
const FONT_NAME = /^[\p{L}\p{N}][\p{L}\p{N} _.-]{0,30}$/u

function copiedParagraph(node: Node, paragraphs: CopiedParagraphs | undefined): DOMOutputSpec {
	const attrs: Record<string, string> = {}
	const align = node.attrs["align"]
	const css = typeof align === "string" ? CSS_ALIGN[align] : undefined

	if (css !== undefined) attrs["style"] = `text-align:${css}`

	const list = paragraphs?.list(node)

	if (list !== undefined) {
		attrs[PASTE_LIST] = list.kind
		attrs[PASTE_LEVEL] = String(list.ilvl)
		attrs[PASTE_GROUP] = String(list.numId)
	}

	const level = paragraphs?.heading(node)

	if (level !== undefined && level > 6) attrs[PASTE_HEADING] = String(level)

	return [level !== undefined && level <= 6 ? `h${String(level)}` : "p", attrs, 0]
}

// Copying writes this HTML (and the text): structure (headings, list items, tables) and formatting (bold, italic,
// underline, strike, colour, size, font, alignment), links only to web, mail and phone targets.
export function clipboardSerializer(paragraphs?: CopiedParagraphs): DOMSerializer {
	const text =
		(value: (node: Node) => string) =>
		(node: Node): DOMOutputSpec => ["span", value(node)]
	const empty = (): DOMOutputSpec => ["span"]
	const nodeSpecs: Record<string, (node: Node) => DOMOutputSpec> = {
		paragraph: node => copiedParagraph(node, paragraphs),
		table: () => ["table", ["tbody", 0]],
		table_row: () => ["tr", 0],
		table_cell: node => {
			const span = node.attrs["colspan"]

			return ["td", typeof span === "number" && span > 1 ? { colspan: String(span) } : {}, 0]
		},
		sdt: () => ["div", 0],
		locked_block: node => ["p", attrText("text")(node)],
		tab: text(() => "\t"),
		break: () => ["br"],
		hyphen: text(node => (node.attrs["soft"] === true ? "" : "\u2011")),
		// The character shown, and the code and font that paste it back as the symbol.
		symbol: node => {
			const font = node.attrs["font"]

			return [
				"span",
				{ [PASTE_SYMBOL]: String(node.attrs["char"]), ...(typeof font === "string" ? { [PASTE_SYMBOL_FONT]: font } : {}) },
				symbolText(node)
			]
		},
		note_ref: empty,
		comment_ref: empty,
		drawing: empty,
		run_object: text(attrText("text")),
		field: text(fieldText),
		marker: empty,
		field_char: empty,
		math: empty,
		proof_err: empty,
		rendered_break: empty,
		opaque_inline: text(attrText("text"))
	}
	const bare = (): DOMOutputSpec => ["span", 0]
	const styled = (css: string | undefined): DOMOutputSpec => (css === undefined ? ["span", 0] : ["span", { style: css }, 0])
	const toggled = (tag: string) => (mark: Mark) => (mark.attrs["value"] === false ? ["span", 0] : [tag, 0]) as DOMOutputSpec
	const markSpecs: Record<string, (mark: Mark, inline: boolean) => DOMOutputSpec> = Object.fromEntries(
		Object.keys(docxSchema.marks).map(name => [name, bare])
	)

	markSpecs["bold"] = toggled("strong")
	markSpecs["italic"] = toggled("em")
	markSpecs["underline"] = mark => (mark.attrs["style"] === "none" ? ["span", 0] : ["u", 0])
	markSpecs["strike"] = toggled("s")
	markSpecs["link"] = mark => {
		const target = mark.attrs["target"]

		return typeof target === "string" && linkTargetRefusal(target) === undefined ? ["a", { href: target }, 0] : ["span", 0]
	}
	markSpecs["color"] = mark => {
		const value = mark.attrs["value"]

		return styled(typeof value === "string" && HEX_COLOR.test(value) ? `color:#${value.toUpperCase()}` : undefined)
	}
	markSpecs["size"] = mark => {
		const value = mark.attrs["value"]

		return styled(typeof value === "number" && Number.isInteger(value) && value > 0 ? `font-size:${String(value / 2)}pt` : undefined)
	}
	markSpecs["font"] = mark => {
		const name = mark.attrs["ascii"] ?? mark.attrs["hAnsi"]

		return styled(typeof name === "string" && FONT_NAME.test(name) ? `font-family:"${name}"` : undefined)
	}

	return new DOMSerializer(nodeSpecs, markSpecs)
}

// What the document a paste goes into gives pasted structure (resolved once per paste; see PasteContext).
export interface PasteTarget {
	// The paragraph style id of heading `level` (1-9), null where none applies.
	heading(level: number): string | null
	// The list items of `kind` of list `group` of the pasted HTML join, and the style they take; null for none.
	list(kind: ListKind, group: string): { readonly numId: number; readonly styleId: string | null } | null
	// A new table of `cols` equal columns: its style, properties and column width (twips); null for none.
	table(cols: number): { readonly styleId: string | null; readonly props: unknown; readonly column: number } | null
}

function intAttr(dom: HTMLElement, name: string, min: number, max: number): number | undefined {
	const value = dom.getAttribute(name)

	if (value === null || !/^[0-9]{1,5}$/.test(value)) return undefined

	const number = Number(value)

	return number >= min && number <= max ? number : undefined
}

function pastedTable(dom: HTMLElement, target: PasteTarget | undefined): ReturnType<PasteTarget["table"]> {
	const cols = intAttr(dom, PASTE_COLS, 1, MAX_TABLE_COLUMNS)

	return cols === undefined ? null : (target?.table(cols) ?? null)
}

function pastedParagraph(dom: HTMLElement, target: PasteTarget | undefined): Record<string, unknown> {
	const attrs: Record<string, unknown> = {}
	const level = intAttr(dom, PASTE_HEADING, 1, 9)
	const heading = level === undefined ? null : (target?.heading(level) ?? null)

	if (heading !== null) attrs["styleId"] = heading

	const kind = dom.getAttribute(PASTE_LIST)

	if (kind === "bullet" || kind === "numbered") {
		const list = target?.list(kind, dom.getAttribute(PASTE_GROUP) ?? "") ?? null

		if (list !== null) {
			attrs["numId"] = list.numId
			attrs["ilvl"] = intAttr(dom, PASTE_LEVEL, 0, MAX_LIST_LEVEL) ?? 0

			if (heading === null && list.styleId !== null) attrs["styleId"] = list.styleId
		}
	}

	const align = dom.getAttribute(PASTE_ALIGN)

	if (align !== null && PASTE_ALIGNMENTS.has(align)) attrs["align"] = align

	return attrs
}

// Pasted HTML (after safeClipboardHtml) becomes paragraphs with their formatting, breaks and tabs, and with
// `target` (the paste's PasteContext) headings, list items, tables and links; the session's invariants make it
// new content.
export function clipboardParser(target?: () => PasteTarget | undefined): DOMParser {
	return new DOMParser(docxSchema, [
		{
			tag: "table",
			node: "table",
			getAttrs: dom => {
				const table = pastedTable(dom, target?.())
				const cols = intAttr(dom, PASTE_COLS, 1, MAX_TABLE_COLUMNS)

				return table === null || cols === undefined
					? false
					: { styleId: table.styleId, grid: Array.from({ length: cols }, () => table.column), props: table.props }
			}
		},
		{ tag: "tr", node: "table_row", getAttrs: dom => (pastedTable(dom.closest("table") ?? dom, target?.()) === null ? false : null) },
		{
			tag: "td",
			node: "table_cell",
			getAttrs: dom => {
				const table = dom.closest("table")
				const layout = table === null ? null : pastedTable(table, target?.())

				if (layout === null) return false

				const span = intAttr(dom, PASTE_SPAN, 1, MAX_TABLE_COLUMNS) ?? 1
				const merge = dom.getAttribute(PASTE_MERGE)

				return {
					colspan: span,
					colwidth: layout.column * span,
					vMerge: merge === "restart" || merge === "continue" ? merge : null
				}
			}
		},
		{ tag: `p[${PASTE_SPACES}]`, node: "paragraph", preserveWhitespace: true, getAttrs: dom => pastedParagraph(dom, target?.()) },
		{ tag: "p", node: "paragraph", getAttrs: dom => pastedParagraph(dom, target?.()) },
		// Spaces kept; safeClipboardHtml made each line a block of its own, so no newline reaches a text node.
		{ tag: "pre", node: "paragraph", preserveWhitespace: true },
		{ tag: "br", node: "break" },
		{ tag: `span[${PASTE_TAB}]`, node: "tab" },
		{
			tag: `span[${PASTE_SYMBOL}]`,
			node: "symbol",
			getAttrs: dom => ({ char: Number(dom.getAttribute(PASTE_SYMBOL)), font: dom.getAttribute(PASTE_SYMBOL_FONT) })
		},
		{
			tag: `a[${PASTE_LINK}]`,
			mark: "link",
			getAttrs: dom => {
				const href = dom.getAttribute(PASTE_LINK)

				return href !== null && linkTargetRefusal(href) === undefined ? { target: href, anchor: null, tooltip: null } : false
			}
		},
		{
			tag: `span[${PASTE_COLOR}]`,
			mark: "color",
			consuming: false,
			getAttrs: dom => {
				const value = dom.getAttribute(PASTE_COLOR)

				return value !== null && HEX_COLOR.test(value) ? { value: value.toUpperCase() } : false
			}
		},
		{
			tag: `span[${PASTE_SIZE}]`,
			mark: "size",
			consuming: false,
			getAttrs: dom => {
				const value = intAttr(dom, PASTE_SIZE, 2, MAX_HALF_POINTS)

				return value === undefined ? false : { value, cs: value }
			}
		},
		{
			tag: `span[${PASTE_FONT}]`,
			mark: "font",
			consuming: false,
			getAttrs: dom => {
				const name = dom.getAttribute(PASTE_FONT)

				return name !== null && FONT_NAME.test(name) ? { ascii: name, hAnsi: name, cs: name } : false
			}
		},
		{ tag: "b", mark: "bold", attrs: { value: true, cs: null } },
		{ tag: "i", mark: "italic", attrs: { value: true, cs: null } },
		{ tag: "u", mark: "underline" },
		{ tag: "s", mark: "strike", attrs: { value: true } }
	])
}

// What a paste of HTML may make beyond paragraphs with basic formatting (the default, for other editors that read
// the same HTML); each kind as the matching command of the document is allowed.
export interface RichPaste {
	// Colour, size, font and alignment (not under enforced formatting restrictions).
	readonly direct: boolean
	readonly links: boolean
	readonly headings: boolean
	readonly lists: boolean
	// A table at the insertion point (else a paragraph per row).
	readonly tables: boolean
}

// A paste of HTML into the selection of `session`: what it may make, and the document's heading styles, lists
// and table layout it uses, resolved once each.
export class PasteContext implements PasteTarget {
	readonly rich: RichPaste
	private readonly session: DocxEditorSession
	private readonly restricted: boolean
	private readonly headings = new Map<number, string | null>()
	private readonly lists = new Map<string, { readonly numId: number; readonly styleId: string | null }>()
	private readonly layouts = new Map<number, ReturnType<typeof newTableLayout>>()
	private linkMarks: readonly Mark[] | undefined

	constructor(session: DocxEditorSession) {
		this.session = session
		this.restricted = formattingRestricted(session.context)
		this.rich = {
			direct: !this.restricted,
			links: commandAllowed(session, "link.set"),
			headings: commandAllowed(session, "style.set"),
			lists: commandAllowed(session, "list.bullet") && commandAllowed(session, "list.numbered"),
			tables: commandAllowed(session, "table.insert") && canInsertTable(session.state)
		}
	}

	heading(level: number): string | null {
		if (!this.rich.headings) return null

		let id = this.headings.get(level)

		if (id === undefined) {
			const made = this.session.headingStyleId(level)

			id = this.usable(made)
			this.headings.set(level, id)
		}

		return id
	}

	list(kind: ListKind, group: string): { readonly numId: number; readonly styleId: string | null } | null {
		if (!this.rich.lists) return null

		const key = `${kind}:${group}`
		let list = this.lists.get(key)

		if (list === undefined) {
			const numId = this.session.pastedList(kind)
			const styleId = this.session.listParagraph(nodes.paragraph.create()).styleId

			list = { numId, styleId: styleId === undefined ? null : this.usable(styleId) }
			this.lists.set(key, list)
		}

		return list
	}

	table(cols: number): ReturnType<typeof newTableLayout> | null {
		if (!this.rich.tables) return null

		let layout = this.layouts.get(cols)

		if (layout === undefined) {
			const session = this.session

			layout = newTableLayout(session.state, session.context, session.story.part, cols)
			this.layouts.set(cols, layout)
		}

		return layout
	}

	// The parsed paste with its new links formatted as a new link is (the Hyperlink style) where the source gave
	// them no character style.
	linked(slice: Slice): Slice {
		if (!this.rich.links) return slice

		const content = linkFormatted(slice.content, marks => this.linkFormatting(marks))

		return content === slice.content ? slice : new Slice(content, slice.openStart, slice.openEnd)
	}

	private linkFormatting(set: readonly Mark[]): readonly Mark[] {
		const link = docxSchema.marks.link.isInSet(set)

		if (link === undefined || link.attrs["src"] !== NO_SOURCE || docxSchema.marks.char_style.isInSet(set) !== undefined) return set

		this.linkMarks ??= linkFormatting(this.session.context)

		let out = set

		for (const mark of this.linkMarks) if (mark.type.isInSet(out) === undefined) out = mark.addToSet(out)

		return out
	}

	// A style id applies unless enforced formatting restrictions lock it.
	private usable(id: string): string | null {
		return this.restricted && styleLocked(this.session.context, id) ? null : id
	}
}

// The attributes that are a paragraph's properties (not its identity, section break or tracked change).
const PARAGRAPH_PROPERTIES = Object.keys(nodes.paragraph.spec.attrs ?? {}).filter(
	name => name !== "src" && name !== "before" && name !== "sectPr" && name !== "revision"
)

// The properties of `paragraph` for a paragraph made from it; `again`: one more than it, for which a page break
// before it is not repeated.
export function paragraphProperties(paragraph: Node, again: boolean): Record<string, unknown> {
	const attrs: Record<string, unknown> = {}

	for (const name of PARAGRAPH_PROPERTIES) attrs[name] = paragraph.attrs[name]

	if (again && attrs["pageBreakBefore"] === true) attrs["pageBreakBefore"] = null

	return attrs
}

// `slice` pasted at `$to`: a last paragraph that runs on into the text after the selection takes the properties of
// the paragraph that text is in, whose paragraph mark ends it (as Word pastes paragraphs into a paragraph).
function keepingTail(slice: Slice, $to: ResolvedPos): Slice {
	const content = slice.content
	const last = content.lastChild

	if (slice.openEnd === 0 || content.childCount < 2 || last?.type !== nodes.paragraph || $to.parent.type !== nodes.paragraph) return slice

	const target = $to.parent
	const attrs: Record<string, unknown> = { ...last.attrs }
	let changed = false

	for (const name of PARAGRAPH_PROPERTIES) {
		if (attrs[name] === target.attrs[name]) continue

		attrs[name] = target.attrs[name]
		changed = true
	}

	if (!changed) return slice

	return new Slice(
		content.replaceChild(content.childCount - 1, last.type.create(attrs, last.content, last.marks)),
		slice.openStart,
		slice.openEnd
	)
}

// `slice` as a paste replaces [$from, $to] with it: its first and last paragraphs keep what they are (a heading, a
// list item, an alignment) as whole paragraphs, as the paragraph mark of each comes with it: the first where the
// selection starts a paragraph (the paste does not join text before it), the last where text follows the
// selection in its paragraph (that text stays in its own paragraph; with none, the last holds that paragraph's
// mark); a paste of one such paragraph does so into an empty paragraph only. A last paragraph that still runs on
// into the text after the selection takes that paragraph's properties (keepingTail).
function pasteEdges(slice: Slice, $from: ResolvedPos, $to: ResolvedPos): Slice {
	const content = slice.content
	const kept = (node: Node | null): boolean => node?.type === nodes.paragraph && ownProperties(node)
	const lastKept = kept(content.lastChild)
	const tailEmpty = $to.parent.isTextblock && $to.parentOffset === $to.parent.content.size
	let openStart = slice.openStart
	let openEnd = slice.openEnd

	if (content.childCount > 1) {
		if (openStart > 0 && $from.parent.isTextblock && $from.parentOffset === 0 && kept(content.firstChild)) openStart = 0
		if (openEnd > 0 && lastKept && !tailEmpty) openEnd = 0
	} else if (kept(content.firstChild) && $from.parent.isTextblock && $from.parent.content.size === 0) {
		openStart = 0
		openEnd = 0
	}

	const edged = openStart === slice.openStart && openEnd === slice.openEnd ? slice : new Slice(content, openStart, openEnd)

	return lastKept && tailEmpty ? edged : keepingTail(edged, $to)
}

// `tr`, whose steps from `steps` on pasted over [$from, $to]: where that split one paragraph, a page break before it
// stays before its first part only, not before the text after the paste too. `limited` (editsLimited): it stays before
// both, as the change to the whole paragraph could reach past the range open to edits and have the paste refused.
function breakingOnce(tr: Transaction, steps: number, $from: ResolvedPos, $to: ResolvedPos, limited: boolean): Transaction {
	if (limited || $from.parent !== $to.parent || $from.parent.attrs["pageBreakBefore"] !== true) return tr

	const mapping = tr.mapping.slice(steps)
	const $head = tr.doc.resolve(mapping.map($from.pos, -1))
	const $tail = tr.doc.resolve(mapping.map($to.pos, 1))
	const breaks = ({ parent }: ResolvedPos): boolean => parent.type === nodes.paragraph && parent.attrs["pageBreakBefore"] === true

	return breaks($head) && breaks($tail) && $head.start() !== $tail.start()
		? tr.setNodeAttribute($tail.before(), "pageBreakBefore", null)
		: tr
}

// Whether `pasted` (as pasteEdges makes it) replaces [$from, $to] by pasteOverParagraph: the selection is the whole
// content of one paragraph, empty or (for more than one pasted block) not, and the paste starts and ends with a
// paragraph.
function pastesOverParagraph(pasted: Slice, $from: ResolvedPos, $to: ResolvedPos): boolean {
	const target = $from.parent
	const content = pasted.content

	return (
		target === $to.parent &&
		target.type === nodes.paragraph &&
		$from.parentOffset === 0 &&
		$to.parentOffset === target.content.size &&
		(target.content.size === 0 || content.childCount > 1) &&
		content.firstChild?.type === nodes.paragraph &&
		content.lastChild?.type === nodes.paragraph
	)
}

// A pasted paragraph with properties of its own: a style, a list, an alignment other than the default (left).
function ownProperties(node: Node): boolean {
	const align = node.attrs["align"]

	return node.attrs["styleId"] !== null || node.attrs["numId"] !== null || (align !== null && align !== "left")
}

// `tr` pasting `pasted` over the whole content of the paragraph at `pos` (pastesOverParagraph): that paragraph
// keeps its identity and tracked change and holds the first pasted paragraph, whose properties it takes when that
// one comes whole (openStart 0); the last pasted paragraph holds its paragraph mark, and so its section break.
function pasteOverParagraph(tr: Transaction, pos: number, pasted: Slice): Transaction {
	const target = tr.doc.nodeAt(pos)
	const first = pasted.content.firstChild

	if (target === null || first === null) return tr

	const end = pos + 1 + target.content.size
	const steps = tr.steps.length

	tr.replace(pos + 1, end, new Slice(pasted.content, 1, 1))

	if (pasted.openStart === 0)
		for (const name of PARAGRAPH_PROPERTIES)
			if (target.attrs[name] !== first.attrs[name]) tr.setNodeAttribute(pos, name, first.attrs[name])

	return tr.setSelection(TextSelection.near(tr.doc.resolve(tr.mapping.slice(steps).map(end, 1)), -1))
}

// `slice` as a paste ending at `$to`: the paragraph mark there stays, as in Word, and a block that cannot hold
// it (a table, closed if the slice ends inside it) does not end the paste: an empty paragraph of that paragraph's
// properties does, taking the text after the selection and the paragraph mark (with the section break it ends).
function keepingMark(slice: Slice, $to: ResolvedPos): Slice {
	const last = slice.content.lastChild

	if (last === null || last.isTextblock || $to.parent.type !== nodes.paragraph) return slice

	const mark = nodes.paragraph.create(paragraphProperties($to.parent, false))

	return new Slice(closedEnd(slice.content, slice.openEnd).addToEnd(mark), slice.openStart, 1)
}

// `tr` pasting `slice` (from another program) over its selection, its first and last paragraphs as pasteEdges
// makes them and the paragraph marks at the selection's ends kept as Word keeps them (pastingBlocks); null when
// ProseMirror pastes it as it is. `limited`: see breakingOnce.
export function pasteTransaction(tr: Transaction, slice: Slice, limited: boolean): Transaction | null {
	const steps = tr.steps.length
	const start = tr.selection
	const inner = unwrapped(slice)
	const rest = pastingBlocks(tr, inner)

	if (rest === null) return tr

	const { $from, $to } = tr.selection
	const pasted = keepingMark(pasteEdges(rest, $from, $to), $to)

	if (pasted === inner) return null

	const single = pasted.openStart === 0 && pasted.openEnd === 0 && pasted.content.childCount === 1 ? pasted.content.firstChild : null

	const done = pastesOverParagraph(pasted, $from, $to)
		? pasteOverParagraph(tr, $from.before(), pasted)
		: single === null
			? tr.replaceSelection(pasted)
			: tr.replaceSelectionWith(single, false)

	return breakingOnce(done, steps, start.$from, start.$to, limited)
}

// `tr` pasting `slice` (this editor's copy, whole) over its selection, its last paragraph running on as
// keepingTail makes it and the paragraph marks at the selection's ends kept (pastingBlocks).
export function pasteCopyTransaction(tr: Transaction, slice: Slice, limited: boolean): Transaction {
	// What a selected atom copies: content of a line.
	if (slice.content.firstChild?.isInline === true) return tr.replaceSelection(slice)

	const steps = tr.steps.length
	const { $from, $to } = tr.selection
	const rest = pastingBlocks(tr, unwrapped(slice))

	if (rest === null) return tr

	tr.replaceSelection(keepingMark(keepingTail(rest, tr.selection.$to), tr.selection.$to))

	return breakingOnce(tr, steps, $from, $to, limited)
}

// `slice` without the open nodes that hold all of it (the table, row and cell, or the content control, a selection
// lies inside), down to the deepest level of blocks: part of a cell's content pastes as that content, as ProseMirror
// fits it and Word pastes it, not as a table. A slice across cells keeps its table. A copy writes it so too:
// ProseMirror's serializer drops only wrappers holding a single block, so a copy of several paragraphs in a cell
// would write that cell, and a paste from another window would read it as a new table.
export function unwrapped(slice: Slice): Slice {
	let content = slice.content
	let openStart = slice.openStart
	let openEnd = slice.openEnd
	let inner = slice

	while (openStart > 0 && openEnd > 0 && content.childCount === 1) {
		const node = content.child(0)

		if (node.isTextblock) break

		content = node.content
		openStart--
		openEnd--

		if (allBlocks(content)) inner = new Slice(content, openStart, openEnd)
	}

	return inner
}

function allBlocks(fragment: Fragment): boolean {
	for (let i = 0; i < fragment.childCount; i++) if (!fragment.child(i).type.isInGroup("block")) return false

	return true
}

// Blocks that are not paragraphs (tables) starting a paste at the start of a paragraph go in before it, in `tr`,
// so that paragraph keeps its identity and paragraph mark (ProseMirror would replace it whole, with the section
// break its mark ends): what remains to paste over the selection, or null when nothing does (the selection
// deleted). A paste ending with such a block ends with keepingMark.
function pastingBlocks(tr: Transaction, slice: Slice): Slice | null {
	const $start = tr.selection.$from
	const first = slice.content.firstChild

	if (first === null || first.isTextblock || $start.parent.type !== nodes.paragraph || $start.parentOffset > 0) return slice

	// A slice starting inside a table: that table closed.
	const content = closedStart(slice.content, slice.openStart)
	let lead = 0
	let size = 0

	while (lead < content.childCount && !content.child(lead).isTextblock) size += content.child(lead++).nodeSize

	const all = lead === content.childCount
	const steps = tr.steps.length

	tr.insert($start.before(), all ? closedEnd(content, slice.openEnd) : content.cut(0, size))

	// Where the paragraph's parent cannot hold them, the paste goes as ProseMirror fits it.
	if (tr.steps.length === steps) return slice
	if (!all) return new Slice(content.cut(size), 1, slice.openEnd)
	if (!tr.selection.empty) tr.deleteSelection()

	return null
}

// `fragment` with its first node closed `depth` deep: what each open node's content lacks before it to be valid
// added, as ProseMirror closes a slice's open nodes.
function closedStart(fragment: Fragment, depth: number): Fragment {
	const first = fragment.firstChild

	if (depth === 0 || first === null) return fragment

	const content = closedStart(first.content, depth - 1)
	const fill = first.type.contentMatch.fillBefore(content) ?? Fragment.empty

	return fragment.replaceChild(0, first.copy(fill.append(content)))
}

// `fragment` with its last node closed `depth` deep: what each open node's content lacks after it added.
function closedEnd(fragment: Fragment, depth: number): Fragment {
	const last = fragment.lastChild

	if (depth === 0 || last === null) return fragment

	const content = closedEnd(last.content, depth - 1)
	const fill = last.type.contentMatch.matchFragment(content)?.fillBefore(Fragment.empty, true) ?? Fragment.empty

	return fragment.replaceChild(fragment.childCount - 1, last.copy(content.append(fill)))
}

function linkFormatted(fragment: Fragment, format: (marks: readonly Mark[]) => readonly Mark[]): Fragment {
	let out: Node[] | undefined

	fragment.forEach((child, _offset, index) => {
		let next = child

		if (child.isInline) {
			const marks = format(child.marks)

			if (marks !== child.marks) next = child.mark(marks)
		} else if (child.childCount > 0) {
			const content = linkFormatted(child.content, format)

			if (content !== child.content) next = child.copy(content)
		}

		if (next !== child && out === undefined) {
			out = []
			for (let k = 0; k < index; k++) out.push(fragment.child(k))
		}

		out?.push(next)
	})

	return out === undefined ? fragment : Fragment.fromArray(out)
}

// Pasted HTML is rebuilt from its text and formatting before ProseMirror reads it: a flat list of <p> (or <pre>)
// blocks holding text, <br>, tabs, this editor's symbols (by code and font) and b/i/u/s only, with no other
// attribute than the mark of a paragraph whose white space shows as it is; text is escaped. With `rich` (this
// editor's own paste), also what the parser reads as headings, list items, alignment, links, colour, size and font,
// and tables (a row of cells each holding paragraphs, every row as wide as the table, a cell spanning rows as the
// merge Word writes), each as this editor's own attribute of a validated value. Content that is not text is dropped
// (scripts, styles, embedded and replaced content). Otherwise a table becomes a paragraph per row, its cells
// separated by tabs and a cell's paragraphs by line breaks, as Word pastes a table as text (and as a copy's plain
// text has it); so does a table inside a table's cell. Nesting is resolved here, never by the HTML parser or
// ProseMirror's clipboard reader, which would treat a leading cell as a table fragment and drop the rest. The source
// is parsed by DOMParser, which never runs scripts or loads anything, so what ProseMirror parses next references
// nothing; ProseMirror's own slice data (data-pm-slice) goes too.
const PASTE_TAB = "data-fo-tab"
const TAB_OPEN = `<span ${PASTE_TAB}>`
const TAB_HTML = `${TAB_OPEN}</span>`
// A symbol of this editor's copy: its code (decimal) and font, kept so it pastes back as the symbol.
const PASTE_SYMBOL = "data-fo-sym"
const PASTE_SYMBOL_FONT = "data-fo-sym-font"
const SYMBOL_OPEN = `<span ${PASTE_SYMBOL}=`
// A link's target (a URI of a scheme a link may have).
const PASTE_LINK = "data-fo-link"
// Text colour (RRGGBB), size (half-points) and font name.
const PASTE_COLOR = "data-fo-color"
const PASTE_SIZE = "data-fo-size"
const PASTE_FONT = "data-fo-font"
// A paragraph's heading level (1-9), list (kind, level 0-8 and the list it belongs to) and alignment (w:jc). A copy
// writes the list attributes and a heading level h1-h6 cannot hold.
const PASTE_HEADING = "data-fo-h"
const PASTE_LIST = "data-fo-list"
const PASTE_LEVEL = "data-fo-level"
const PASTE_GROUP = "data-fo-group"
const PASTE_ALIGN = "data-fo-align"
// A paragraph whose text holds white space that shows as it is (kept spaces at its ends or in a row).
const PASTE_SPACES = "data-fo-space"
// A table's column count, a cell's column span and vertical merge.
const PASTE_COLS = "data-fo-cols"
const PASTE_SPAN = "data-fo-span"
const PASTE_MERGE = "data-fo-merge"
const PASTE_ALIGNMENTS: ReadonlySet<string> = new Set(["left", "center", "right", "both"])
const MAX_LIST_LEVEL = 8
const MAX_SYMBOL_FONT = 64
// A list's group as a copy writes it (a w:numId).
const MAX_GROUP = 12
const PASTE_DROPPED = new Set([
	"script",
	"style",
	"template",
	"noscript",
	"head",
	"title",
	"meta",
	"link",
	"base",
	"iframe",
	"frame",
	"frameset",
	"object",
	"embed",
	"applet",
	"img",
	"picture",
	"source",
	"track",
	"video",
	"audio",
	"canvas",
	"svg",
	"math",
	"map",
	"area",
	"form",
	"input",
	"button",
	"select",
	"textarea",
	"option",
	"dialog",
	"portal",
	"colgroup",
	"col"
])
// Elements that end the paragraph before them and start a new one.
const PASTE_BLOCKS = new Set([
	"p",
	"div",
	"h1",
	"h2",
	"h3",
	"h4",
	"h5",
	"h6",
	"li",
	"dt",
	"dd",
	"blockquote",
	"pre",
	"address",
	"article",
	"aside",
	"section",
	"header",
	"footer",
	"nav",
	"main",
	"figure",
	"figcaption",
	"center",
	"ul",
	"ol",
	"dl",
	"details",
	"summary",
	"hr",
	"caption",
	"table",
	"thead",
	"tbody",
	"tfoot",
	"tr",
	"td",
	"th"
])
// Blocks that are a paragraph of their own even when empty.
const PASTE_PARAGRAPHS = new Set(["p", "h1", "h2", "h3", "h4", "h5", "h6", "li", "dt", "dd", "pre"])
const ESCAPED: Readonly<Record<string, string>> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }
// Word's tab characters in its HTML (`<span style='mso-tab-count:2'>`).
const MSO_TABS = /mso-tab-count\s*:\s*(\d+)/i
// A list paragraph of Word's HTML (`<p style='mso-list:l0 level1 lfo1'>`), and the span holding its bullet or
// number as text (`<span style='mso-list:Ignore'>`).
const MSO_LIST = /mso-list\s*:\s*l(\d+)\s+level(\d+)(?:\s+lfo(\d+))?/i
const MSO_LIST_IGNORE = /mso-list\s*:\s*ignore/i
// A list number as text ("1.", "a)", "(iv)", "1.1", "1.a.", "1"). A letter alone is a bullet's glyph ("o").
const NUMBER_TEXT = /^\s*(?:[0-9]{1,6}|\(?[0-9A-Za-z]{1,6}(?:(?:\.[0-9A-Za-z]{1,6})+[.)]?|[.)]))\s*$/
// The space WebKit writes as a no-break one where it copies text.
const CONVERTED_SPACE = /(?:^|\s)Apple-converted-space(?:\s|$)/
const MARK_TAGS = ["b", "i", "u", "s"] as const
const HEADING_TAG = /^h([1-6])$/
// Generic CSS font families and system keywords: no font name.
const GENERIC_FONTS: ReadonlySet<string> = new Set([
	"serif",
	"sans-serif",
	"monospace",
	"cursive",
	"fantasy",
	"system-ui",
	"ui-serif",
	"ui-sans-serif",
	"ui-monospace",
	"ui-rounded",
	"emoji",
	"math",
	"fangsong",
	"inherit",
	"initial",
	"unset",
	"revert"
])

interface ParsedHtml {
	readonly body: (ParsedNode & { querySelector(selectors: string): unknown }) | null
}

interface ParsedNode {
	readonly nodeType: number
	readonly nodeValue: string | null
	readonly localName?: string
	readonly textContent?: string | null
	readonly childNodes: ArrayLike<ParsedNode>
	readonly style?: {
		readonly fontWeight?: string
		readonly fontStyle?: string
		readonly textDecoration?: string
		readonly color?: string
		readonly fontSize?: string
		readonly fontFamily?: string
		readonly textAlign?: string
	}
	getAttribute?(name: string): string | null
}

// Bold, italic, underline, strike: on, or off when unset; with RichPaste, the colour, size, font and link target.
interface PasteMarks {
	readonly bold: boolean
	readonly italic: boolean
	readonly underline: boolean
	readonly strike: boolean
	readonly color: string | undefined
	readonly size: number | undefined
	readonly font: string | undefined
	readonly link: string | undefined
}

const NO_MARKS: PasteMarks = {
	bold: false,
	italic: false,
	underline: false,
	strike: false,
	color: undefined,
	size: undefined,
	font: undefined,
	link: undefined
}

function channel(value: string): number | undefined {
	const trimmed = value.trim()
	const number = Number.parseFloat(trimmed)

	if (!Number.isFinite(number)) return undefined

	return Math.round(Math.min(255, Math.max(0, trimmed.endsWith("%") ? (number * 255) / 100 : number)))
}

function hex(value: number): string {
	return value.toString(16).toUpperCase().padStart(2, "0")
}

// A CSS colour as RRGGBB: hex, rgb()/rgba() and the colour names; undefined for anything else or a transparent one.
export function cssColor(value: string): string | undefined {
	const css = value.trim().toLowerCase()

	if (css.length === 0 || css.length > 64) return undefined

	const named = presetColorLower(css)

	if (named !== undefined) return named

	const short = /^#([0-9a-f])([0-9a-f])([0-9a-f])$/.exec(css)

	if (short !== null)
		return `${short[1] ?? ""}${short[1] ?? ""}${short[2] ?? ""}${short[2] ?? ""}${short[3] ?? ""}${short[3] ?? ""}`.toUpperCase()

	const long = /^#([0-9a-f]{6})([0-9a-f]{2})?$/.exec(css)

	if (long !== null) return long[2] === "00" ? undefined : (long[1] ?? "").toUpperCase()

	const rgb = /^rgba?\(([^)]*)\)$/.exec(css)

	if (rgb === null) return undefined

	const parts = (rgb[1] ?? "").split(/\s*[,/]\s*|\s+/).filter(part => part.length > 0)

	if (parts.length < 3 || parts.length > 4) return undefined

	const alpha = parts[3] === undefined ? 1 : Number.parseFloat(parts[3]) / (parts[3].endsWith("%") ? 100 : 1)

	if (!(alpha > 0)) return undefined

	const [r, g, b] = parts.slice(0, 3).map(channel)

	return r === undefined || g === undefined || b === undefined ? undefined : hex(r) + hex(g) + hex(b)
}

// A CSS font size in points or pixels as half-points; undefined for anything else.
export function cssSize(value: string): number | undefined {
	const match = /^\s*([0-9]{1,4}(?:\.[0-9]+)?)\s*(pt|px)\s*$/i.exec(value)

	if (match === null) return undefined

	const number = Number(match[1])
	const halfPoints = Math.round((match[2] ?? "").toLowerCase() === "pt" ? number * 2 : number * 1.5)

	return halfPoints >= 2 && halfPoints <= MAX_HALF_POINTS ? halfPoints : undefined
}

// The first font a CSS font-family names, undefined for a generic family or a name a font may not have.
export function cssFont(value: string): string | undefined {
	const first = /^\s*(?:"([^"]*)"|'([^']*)'|([^,]*))/.exec(value)
	const name = (first?.[1] ?? first?.[2] ?? first?.[3] ?? "").trim()

	return name.length === 0 || GENERIC_FONTS.has(name.toLowerCase()) || !FONT_NAME.test(name) ? undefined : name
}

// A pasted link's target: a URI of a scheme a link may have (web, mail, phone), as the file holds it.
function pastedLink(href: string | null): string | undefined {
	if (href === null) return undefined

	const trimmed = href.trim()

	if (trimmed.length === 0 || trimmed.length > MAX_LINK_TARGET || linkTargetRefusal(trimmed) !== undefined) return undefined

	const written = linkTargetUri(trimmed)

	return "uri" in written ? written.uri : undefined
}

// The longest link target a paste takes (Word's limit on a hyperlink's address).
const MAX_LINK_TARGET = 2083

function pasteMarks(node: ParsedNode, tag: string, marks: PasteMarks, rich: RichPaste | undefined): PasteMarks {
	let { bold, italic, underline, strike, color, size, font, link } = marks

	if (tag === "b" || tag === "strong") bold = true
	else if (tag === "i" || tag === "em") italic = true
	else if (tag === "u" || tag === "ins") underline = true
	else if (tag === "s" || tag === "del" || tag === "strike") strike = true

	const style = node.style

	if (style !== undefined) {
		const weight = style.fontWeight ?? ""

		// Google Docs wraps what it copies in <b style="font-weight:normal">.
		if (/^(bold|bolder|[6-9]00)$/.test(weight)) bold = true
		else if (/^(normal|lighter|[1-5]00)$/.test(weight)) bold = false

		const fontStyle = style.fontStyle ?? ""

		if (fontStyle === "italic" || fontStyle === "oblique") italic = true
		else if (fontStyle === "normal") italic = false

		const decoration = style.textDecoration ?? ""

		if (decoration.includes("underline")) underline = true
		if (decoration.includes("line-through")) strike = true
	}

	if (rich?.direct === true) {
		color = cssColor(style?.color ?? "") ?? (tag === "font" ? cssColor(node.getAttribute?.("color") ?? "") : undefined) ?? color
		size = cssSize(style?.fontSize ?? "") ?? size
		font = cssFont(style?.fontFamily ?? "") ?? (tag === "font" ? cssFont(node.getAttribute?.("face") ?? "") : undefined) ?? font
	}

	if (rich?.links === true && tag === "a") link = pastedLink(node.getAttribute?.("href") ?? null) ?? link

	return bold === marks.bold &&
		italic === marks.italic &&
		underline === marks.underline &&
		strike === marks.strike &&
		color === marks.color &&
		size === marks.size &&
		font === marks.font &&
		link === marks.link
		? marks
		: { bold, italic, underline, strike, color, size, font, link }
}

// What of the white space of text shows (CSS white-space): its spaces and tabs, its line feeds.
interface PasteSpace {
	readonly spaces: boolean
	readonly lines: boolean
}

const COLLAPSED: PasteSpace = { spaces: false, lines: false }
const PRESERVED: PasteSpace = { spaces: true, lines: true }
const LINES_ONLY: PasteSpace = { spaces: false, lines: true }
// This editor's own copy: its text as it is, a line feed no line.
const SPACES_ONLY: PasteSpace = { spaces: true, lines: false }
// White space kept text may hold line feeds in: those are the layout of the source, one collapsed space.
const SPACE_RUN = /[ \t\r\n]{2,}|[\r\n]/g
const WHITE_SPACE = /(?:^|;)\s*white-space(?:-collapse)?\s*:([^;]*)/gi
const PRESERVING: ReadonlyMap<string, PasteSpace> = new Map([
	["pre", PRESERVED],
	["pre-wrap", PRESERVED],
	["break-spaces", PRESERVED],
	["preserve", PRESERVED],
	["pre-line", LINES_ONLY],
	["preserve-breaks", LINES_ONLY],
	["preserve-spaces", SPACES_ONLY]
])
const COLLAPSING: ReadonlySet<string> = new Set(["normal", "nowrap", "collapse", "initial"])

// The white space of an element's content in content of white space `inherited`. Read from the style's text:
// browsers do not all give both properties, and copies hold either.
function pasteSpace(node: ParsedNode, tag: string, inherited: PasteSpace): PasteSpace {
	const style = node.getAttribute?.("style") ?? ""
	let space = tag === "pre" ? PRESERVED : inherited

	if (!/white-space/i.test(style)) return space

	for (const match of style.matchAll(WHITE_SPACE)) {
		const words = (match[1] ?? "").toLowerCase().split(/[\s!]+/)
		const preserving = words.find(word => PRESERVING.has(word))

		if (preserving !== undefined) space = PRESERVING.get(preserving) ?? space
		else if (words.some(word => COLLAPSING.has(word))) space = COLLAPSED
	}

	return space
}

// Whether the node before or after child `at` of `children` (comments and dropped elements apart) is a block.
function besideBlock(children: ArrayLike<ParsedNode>, at: number): boolean {
	for (const step of [-1, 1]) {
		let k = at + step
		let node = children[k]

		while (node !== undefined && (node.nodeType === 8 || PASTE_DROPPED.has(node.localName ?? ""))) node = children[(k += step)]

		if (PASTE_BLOCKS.has(node?.localName ?? "")) return true
	}

	return false
}

// Rebuilt inline HTML with its white space collapsed as it shows, `after`: following such white space or a line's
// start; `open`: whether what follows it does.
function collapsed(inline: string, after: boolean): { readonly inline: string; readonly open: boolean } {
	let open = after
	const out = inline.replace(/<[^>]*>|[ \t\r\n\f]+|[^< \t\r\n\f]+/g, part => {
		if (part.startsWith("<")) {
			if (part === "<br>") open = true
			else if (part === TAB_OPEN || part.startsWith(SYMBOL_OPEN)) open = false

			return part
		}

		const space = /^[ \t\r\n\f]/.test(part)
		const kept = space && open ? "" : space ? " " : part

		open = space

		return kept
	})

	return { inline: out, open }
}

// Without the collapsed space rebuilt inline HTML ends with.
function withoutEndSpace(inline: string): string {
	return inline.replace(/ ((?:<\/\w+>)*)$/, "$1")
}

// Whether kept white space in rebuilt inline HTML would collapse: at its ends, after a line break or in a row.
function needsSpaces(inline: string): boolean {
	return /^ | $| {2}|<br> /.test(inline.replace(/<(?!br>)[^>]*>/g, ""))
}

function escaped(value: string): string {
	return value.replace(/[&<>"]/g, c => ESCAPED[c] ?? c)
}

function marked(html: string, marks: PasteMarks): string {
	let open = ""
	let close = ""

	if (marks.link !== undefined) {
		open += `<a ${PASTE_LINK}="${escaped(marks.link)}">`
		close = "</a>"
	}

	const span =
		(marks.color === undefined ? "" : ` ${PASTE_COLOR}="${marks.color}"`) +
		(marks.size === undefined ? "" : ` ${PASTE_SIZE}="${String(marks.size)}"`) +
		(marks.font === undefined ? "" : ` ${PASTE_FONT}="${escaped(marks.font)}"`)

	if (span.length > 0) {
		open += `<span${span}>`
		close = "</span>" + close
	}

	const on = [marks.bold, marks.italic, marks.underline, marks.strike]

	for (let k = 0; k < MARK_TAGS.length; k++) {
		if (on[k] !== true) continue

		open += `<${MARK_TAGS[k] ?? ""}>`
		close = `</${MARK_TAGS[k] ?? ""}>` + close
	}

	return open + html + close
}

// A list item a paragraph starts: its kind, level (0-8) and the list of the source it belongs to; `word` for one
// of Word's HTML, whose kind its number text tells.
interface PasteItem {
	kind: ListKind
	readonly level: number
	readonly group: string
	readonly word: boolean
}

interface PasteParagraph {
	readonly kind: "paragraph"
	readonly inline: string
	readonly pre: boolean
	// Its white space shows as it is (the paragraph's own was collapsed where it does not).
	readonly spaces: boolean
	readonly heading: number | undefined
	readonly align: string | undefined
	readonly item: PasteItem | undefined
}

interface PasteRow {
	readonly row: ParsedNode
	readonly marks: PasteMarks
	readonly space: PasteSpace
}

interface PasteCell {
	readonly span: number
	merge: "restart" | "continue" | null
	readonly blocks: readonly PasteParagraph[]
}

interface PasteTable {
	readonly kind: "table"
	readonly rows: readonly (readonly PasteCell[])[]
	readonly cols: number
}

type PasteBlock = PasteParagraph | PasteTable

// A block's alignment (w:jc): null for CSS's initial one, which overrides an inherited alignment; undefined for none.
function blockAlign(node: ParsedNode): string | null | undefined {
	const value = (node.style?.textAlign || node.getAttribute?.("align") || "").trim().toLowerCase()

	switch (value) {
		// CSS's initial value (browsers write it into copied content): the paragraph's own default, which follows
		// its direction.
		case "start":
			return null
		case "left":
			return "left"
		case "center":
			return "center"
		case "right":
		case "end":
			return "right"
		case "justify":
			return "both"
		default:
			return undefined
	}
}

// The list item a block of this editor's copy (its list attributes) or of Word's HTML (mso-list) starts.
function ownListItem(node: ParsedNode): PasteItem | undefined {
	const kind = node.getAttribute?.(PASTE_LIST) ?? null

	if (kind === "bullet" || kind === "numbered") {
		const level = Number(node.getAttribute?.(PASTE_LEVEL) ?? "0")
		const group = node.getAttribute?.(PASTE_GROUP) ?? ""

		return {
			kind,
			level: Number.isInteger(level) ? Math.min(MAX_LIST_LEVEL, Math.max(0, level)) : 0,
			group: `c${/^-?[0-9]+$/.test(group) && group.length <= MAX_GROUP ? group : ""}`,
			word: false
		}
	}

	const word = MSO_LIST.exec(node.getAttribute?.("style") ?? "")

	if (word === null) return undefined

	return {
		kind: "bullet",
		level: Math.min(MAX_LIST_LEVEL, Math.max(0, Number(word[2]) - 1)),
		group: `w${word[3] ?? word[1] ?? ""}`,
		word: true
	}
}

// Counts the lists a paste holds, across the cells of its tables.
interface PasteIds {
	lists: number
}

// Collects the paragraphs of a piece of HTML: inline content accumulates until a block boundary.
class PasteBlocks {
	readonly blocks: PasteBlock[] = []
	// The preserving <pre> elements the content is in, and its white space.
	pre = 0
	space: PasteSpace = COLLAPSED
	align: string | undefined = undefined
	private inline = ""
	// The inline content holds more than collapsible white space.
	private content = false
	// It holds text whose spaces are kept (its other white space is then collapsed here, not by the parser, as in a
	// <pre>), and whether collapsible white space following it would go.
	private kept = false
	private open = true
	private readonly rich: RichPaste | undefined
	// What the content of a table's cell may hold: no table of its own.
	private readonly cellRich: RichPaste | undefined
	private readonly ids: PasteIds
	private heading: number | undefined = undefined
	// The kinds of the lists (ul, ol) the content is in, the source list the outermost one is, the item started.
	private readonly lists: ListKind[] = []
	private group = ""
	private item: PasteItem | undefined = undefined

	constructor(rich?: RichPaste, ids: PasteIds = { lists: 0 }) {
		this.rich = rich
		this.cellRich = rich === undefined || !rich.tables ? rich : { ...rich, tables: false }
		this.ids = ids
	}

	add(parent: ParsedNode, marks: PasteMarks): void {
		const children = parent.childNodes

		for (let k = 0; k < children.length; k++) {
			const child = children[k]

			if (child === undefined) continue

			if (child.nodeType === 3) {
				this.text(child.nodeValue ?? "", marks, children, k)

				continue
			}

			if (child.nodeType !== 1) continue

			const tag = child.localName ?? ""

			if (PASTE_DROPPED.has(tag)) continue

			// The bullet or number of a list item of Word's HTML: told by its text, which the list draws.
			if (this.item?.word === true && tag === "span" && MSO_LIST_IGNORE.test(child.getAttribute?.("style") ?? "")) {
				if (NUMBER_TEXT.test(child.textContent ?? "")) this.item.kind = "numbered"

				continue
			}

			const inner = pasteMarks(child, tag, marks, this.rich)
			const space = this.space

			this.space = pasteSpace(child, tag, space)

			if (tag === "br") {
				this.put(marked("<br>", inner), true)
			} else if (tag === "table") {
				this.flush(false)

				if (this.rich?.tables === true) this.richTable(child, inner)
				else this.table(child, inner)
			} else if (PASTE_BLOCKS.has(tag)) {
				this.block(child, tag, inner)
			} else if (tag === "span" && CONVERTED_SPACE.test(child.getAttribute?.("class") ?? "") && child.textContent === "\u00a0") {
				this.put(this.shown(" ", inner), this.open)
			} else if (tag !== "span" || !this.symbol(child, inner)) {
				const tabs = MSO_TABS.exec(child.getAttribute?.("style") ?? "")

				if (tabs === null) {
					this.add(child, inner)
				} else {
					this.put(marked(TAB_HTML.repeat(Math.min(Number(tabs[1]), 16)), inner), false)
				}
			}

			this.space = space
		}
	}

	// Adds inline HTML that is content; `open`: see the field.
	private put(html: string, open: boolean): void {
		this.inline += html
		this.content = true
		this.open = open
	}

	// A symbol this editor copied, rebuilt from its code and font alone (its text is the character shown); false for
	// any other span.
	private symbol(node: ParsedNode, marks: PasteMarks): boolean {
		const code = node.getAttribute?.(PASTE_SYMBOL) ?? null

		if (code === null || !/^[0-9]{1,7}$/.test(code) || !symbolCode(Number(code))) return false

		const font = node.getAttribute?.(PASTE_SYMBOL_FONT) ?? null
		const fontAttr =
			font === null || font.length === 0 || font.length > MAX_SYMBOL_FONT ? "" : ` ${PASTE_SYMBOL_FONT}="${escaped(font)}"`

		this.put(marked(`<span ${PASTE_SYMBOL}="${code}"${fontAttr}></span>`, marks), false)

		return true
	}

	// What is left once the source is read.
	finish(): PasteBlock[] {
		this.flush(false)

		return this.blocks
	}

	// Child `at` of `children`, a text node.
	private text(value: string, marks: PasteMarks, children: ArrayLike<ParsedNode>, at: number): void {
		if (value.length === 0) return

		const { spaces, lines } = this.space

		// White space only: a separator, never a paragraph of its own, where it does not show and between blocks.
		if (!/[^ \t\r\n\f]/.test(value) && (!(/[\r\n]/.test(value) ? lines : spaces) || (this.pre === 0 && besideBlock(children, at)))) {
			this.separate()

			return
		}

		// Kept lines are a paragraph each, as a plain-text paste makes them.
		const parts = lines ? value.split(/\r\n?|\n/) : [value]

		parts.forEach((part, k) => {
			if (k > 0) this.flush(true)

			if (part.length === 0) return

			if (!spaces && !/[^ \t\r\n\f]/.test(part)) this.separate()
			else this.put(this.shown(part, marks), this.open)
		})
	}

	// Whether white space that does not show is collapsed here: the parser keeps all of the paragraph's.
	private collapses(): boolean {
		return this.kept || this.pre > 0
	}

	// White space that only separates what is around it.
	private separate(): void {
		if (this.inline.length === 0 || (this.collapses() && this.open)) return

		this.inline += " "
		this.open = true
	}

	// Text as inline HTML with the white space the content is in: kept (tabs too), or collapsed here or by the parser.
	private shown(text: string, marks: PasteMarks): string {
		const html = text.replace(/[&<>]/g, c => ESCAPED[c] ?? c)

		if (this.space.spaces) {
			if (!this.kept) {
				const before = collapsed(this.inline, true)

				this.inline = before.inline
				this.open = before.open
				this.kept = true
			}

			const start = this.open
			const shown = html.replace(SPACE_RUN, (run, at: number) => (!/[\r\n]/.test(run) ? run : at === 0 && start ? "" : " "))

			this.open = /[\r\n][ \t]*$/.test(html)

			return marked(shown.split("\t").join(TAB_HTML), marks)
		}

		if (!this.collapses()) return marked(html, marks)

		const out = collapsed(html, this.open)

		this.open = out.open

		return marked(out.inline, marks)
	}

	private block(node: ParsedNode, tag: string, marks: PasteMarks): void {
		this.flush(false)

		const before = this.blocks.length
		const rich = this.rich
		const heading = this.heading
		const align = this.align
		let started: PasteItem | undefined
		let list = false

		const pre = tag === "pre" && this.space.spaces

		if (pre) this.pre++

		if (rich !== undefined) {
			if (rich.headings) {
				const level = HEADING_TAG.exec(tag)?.[1] ?? node.getAttribute?.(PASTE_HEADING) ?? null
				const number = level === null || !/^[1-9]$/.test(level) ? undefined : Number(level)

				if (number !== undefined) this.heading = number
			}

			if (rich.direct) {
				const align = blockAlign(node)

				if (align !== undefined) this.align = align ?? undefined
			}

			if (rich.lists) {
				if (tag === "ul" || tag === "ol") {
					if (this.lists.length === 0) this.group = `l${String(++this.ids.lists)}`

					this.lists.push(tag === "ol" ? "numbered" : "bullet")
					list = true
				} else {
					const top = this.lists[this.lists.length - 1]

					started =
						tag === "li" && top !== undefined
							? { kind: top, level: Math.min(MAX_LIST_LEVEL, this.lists.length - 1), group: this.group, word: false }
							: ownListItem(node)

					if (started !== undefined) this.item = started
				}
			}
		}

		this.add(node, marks)

		const paragraph = PASTE_PARAGRAPHS.has(tag)

		this.flush(paragraph && this.blocks.length === before)

		if (pre) this.pre--
		if (list) this.lists.pop()
		if (started !== undefined && this.item === started) this.item = undefined

		this.heading = heading
		this.align = align
	}

	// The rows of a table (in its sections), its caption a paragraph before it.
	private rows(node: ParsedNode, marks: PasteMarks): PasteRow[] {
		const rows: PasteRow[] = []
		const findRows = (parent: ParsedNode, inherited: PasteMarks, around: PasteSpace): void => {
			const children = parent.childNodes

			for (let k = 0; k < children.length; k++) {
				const child = children[k]
				const tag = child?.localName ?? ""

				if (child === undefined || child.nodeType !== 1 || PASTE_DROPPED.has(tag)) continue

				const inner = pasteMarks(child, tag, inherited, this.rich)
				const space = pasteSpace(child, tag, around)

				if (tag === "tr") {
					rows.push({ row: child, marks: inner, space })
				} else if (tag === "thead" || tag === "tbody" || tag === "tfoot") {
					findRows(child, inner, space)
				} else if (tag === "caption") {
					this.space = space
					this.block(child, tag, inner)
					this.space = around
				}
			}
		}

		findRows(node, marks, this.space)

		return rows
	}

	// The paragraphs of a cell (no table of their own) in a row of white space `space`.
	private cell(cell: ParsedNode, marks: PasteMarks, space: PasteSpace): PasteParagraph[] {
		const inner = new PasteBlocks(this.cellRich, this.ids)

		inner.pre = this.pre
		inner.space = pasteSpace(cell, "td", space)
		inner.align = this.rich?.direct === true ? (blockAlign(cell) ?? undefined) : undefined
		inner.add(cell, marks)

		return inner.finish().filter((block): block is PasteParagraph => block.kind === "paragraph")
	}

	// A paragraph per row, cells separated by tabs.
	private table(node: ParsedNode, marks: PasteMarks): void {
		for (const { row, marks: rowMarks, space } of this.rows(node, marks)) {
			const cells: PasteParagraph[][] = []
			const children = row.childNodes

			for (let k = 0; k < children.length; k++) {
				const cell = children[k]
				const tag = cell?.localName ?? ""

				if (cell === undefined || (tag !== "td" && tag !== "th")) continue

				cells.push(this.cell(cell, pasteMarks(cell, tag, rowMarks, this.rich), space))
			}

			const spaces = cells.some(blocks => blocks.some(block => block.spaces || (block.pre && needsSpaces(block.inline))))
			const text = ({ inline, pre, spaces: own }: PasteParagraph): string =>
				spaces && !own && !pre ? withoutEndSpace(collapsed(inline, true).inline) : inline

			this.blocks.push(this.paragraph(cells.map(blocks => blocks.map(text).join("<br>")).join(TAB_HTML), spaces))
		}
	}

	// The table as a table: every row as wide as the widest, a cell spanning rows (rowspan) followed by merged cells
	// below it. One too large for a table is pasted as text.
	private richTable(node: ParsedNode, marks: PasteMarks): void {
		const rows = this.rows(node, marks)

		if (rows.length === 0) return

		if (rows.length > MAX_TABLE_ROWS) {
			this.table(node, marks)

			return
		}

		// The cells spanning rows into the next, by first column: the cell and the rows still to cover.
		const spanning = new Map<number, { readonly origin: PasteCell; left: number }>()
		const out: PasteCell[][] = []
		let cols = 0

		rows.forEach(({ row, marks: rowMarks, space }, index) => {
			const cells: PasteCell[] = []
			let col = 0
			// Merged cells continuing spans from above at the current column.
			const carry = (): void => {
				for (let span = spanning.get(col); span !== undefined; span = spanning.get(col)) {
					cells.push({ span: span.origin.span, merge: "continue", blocks: [] })
					span.origin.merge = "restart"
					col += span.origin.span

					if (--span.left === 0) spanning.delete(col - span.origin.span)
				}
			}
			const children = row.childNodes

			for (let k = 0; k < children.length; k++) {
				const child = children[k]
				const tag = child?.localName ?? ""

				if (child === undefined || (tag !== "td" && tag !== "th")) continue

				carry()

				const span = Math.min(MAX_TABLE_COLUMNS, Math.max(1, Number.parseInt(child.getAttribute?.("colspan") ?? "1", 10) || 1))
				const down = Math.min(rows.length - index, Math.max(1, Number.parseInt(child.getAttribute?.("rowspan") ?? "1", 10) || 1))
				const cell: PasteCell = { span, merge: null, blocks: this.cell(child, pasteMarks(child, tag, rowMarks, this.rich), space) }

				cells.push(cell)

				if (down > 1) spanning.set(col, { origin: cell, left: down - 1 })

				col += span
			}

			// Spans from above past the row's own cells, with empty cells before them.
			for (;;) {
				carry()

				let next: number | undefined

				for (const start of spanning.keys()) if (start > col && (next === undefined || start < next)) next = start

				if (next === undefined) break

				while (col < next) {
					cells.push({ span: 1, merge: null, blocks: [] })
					col++
				}
			}

			cols = Math.max(cols, col)
			out.push(cells)
		})

		if (cols === 0) return

		if (cols > MAX_TABLE_COLUMNS) {
			this.table(node, marks)

			return
		}

		for (const cells of out) {
			let width = cells.reduce((sum, cell) => sum + cell.span, 0)

			for (; width < cols; width++) cells.push({ span: 1, merge: null, blocks: [] })
		}

		this.blocks.push({ kind: "table", rows: out, cols })
	}

	private paragraph(inline: string, spaces: boolean): PasteParagraph {
		const pre = this.pre > 0
		const item = pre ? undefined : this.item

		if (item !== undefined) this.item = undefined

		return { kind: "paragraph", inline, pre, spaces: !pre && spaces, heading: pre ? undefined : this.heading, align: this.align, item }
	}

	// Ends the paragraph being collected: kept when it has content (a lone line break or no-break space is an
	// empty paragraph, as editors write one) or when `empty` asks for it.
	private flush(empty: boolean): void {
		if (this.content || empty) {
			const kept = this.collapses() && this.open ? withoutEndSpace(this.inline) : this.inline
			// A line break that ends a block adds no line (as HTML shows it).
			const inline = kept.replace(/(?:<(?:[bius]|a|span)\b[^>]*>)*<br>(?:<\/(?:[bius]|a|span)>)*\s*$/, "")

			this.blocks.push(this.paragraph(/^\s*$/.test(inline) ? "" : inline, this.kept && needsSpaces(inline)))
		}

		this.inline = ""
		this.content = false
		this.kept = false
		this.open = true
	}
}

function paragraphHtml(block: PasteParagraph): string {
	if (block.pre) return `<pre>${block.inline}</pre>`

	let attrs = block.spaces ? ` ${PASTE_SPACES}` : ""

	if (block.heading !== undefined) attrs += ` ${PASTE_HEADING}="${String(block.heading)}"`
	if (block.item !== undefined)
		attrs += ` ${PASTE_LIST}="${block.item.kind}" ${PASTE_LEVEL}="${String(block.item.level)}" ${PASTE_GROUP}="${escaped(block.item.group)}"`
	if (block.align !== undefined) attrs += ` ${PASTE_ALIGN}="${block.align}"`

	return `<p${attrs}>${block.inline}</p>`
}

function blockHtml(block: PasteBlock): string {
	if (block.kind === "paragraph") return paragraphHtml(block)

	let html = `<table ${PASTE_COLS}="${String(block.cols)}">`

	for (const row of block.rows) {
		html += "<tr>"

		for (const cell of row) {
			const span = cell.span > 1 ? ` ${PASTE_SPAN}="${String(cell.span)}"` : ""
			const merge = cell.merge === null ? "" : ` ${PASTE_MERGE}="${cell.merge}"`

			html += `<td${span}${merge}>${cell.blocks.length === 0 ? "<p></p>" : cell.blocks.map(paragraphHtml).join("")}</td>`
		}

		html += "</tr>"
	}

	return html + "</table>"
}

export function safeClipboardHtml(html: string, rich?: RichPaste): string {
	const Parser: unknown = Reflect.get(globalThis, "DOMParser")

	if (typeof Parser !== "function") return ""

	const parsed = new (Parser as new () => { parseFromString(source: string, type: string): ParsedHtml })().parseFromString(
		html,
		"text/html"
	)

	if (parsed.body === null) return ""

	const blocks = new PasteBlocks(rich)

	// This editor's copy holds its spaces as they are, and so does any ProseMirror writes (one dragged has its mark
	// alone).
	if (parsed.body.querySelector(`[${PASTE_COPY}],[data-pm-slice]`) !== null) blocks.space = SPACES_ONLY

	blocks.add(parsed.body, NO_MARKS)

	return blocks.finish().map(blockHtml).join("")
}

// Leaves as plain text (what a copy writes and assistive technology reads).
const PLAIN_LEAVES: Record<string, (node: Node) => string> = {
	tab: () => "\t",
	break: () => "\n",
	hyphen: node => (node.attrs["soft"] === true ? "" : "\u2011"),
	symbol: symbolText,
	run_object: attrText("text"),
	field: fieldText,
	opaque_inline: attrText("text")
}
const plainLeaf = (node: Node): string => PLAIN_LEAVES[node.type.name]?.(node) ?? ""

// ---- what the revision view shows -----------------------------------------------------------------------------

// The marks of text revision view `view` hides: deletions in the Final view (No Markup), insertions in the
// Original view, none in Markup (which shows and copies tracked changes as they are).
export function hiddenMarks(view: RevisionView): readonly MarkType[] {
	if (view === RevisionView.Final) return [docxSchema.marks.deletion, docxSchema.marks.move_from]
	if (view === RevisionView.Original) return [docxSchema.marks.insertion, docxSchema.marks.move_to]

	return []
}

function hiddenBy(node: Node, hidden: readonly MarkType[]): boolean {
	return node.isInline && node.marks.some(mark => hidden.includes(mark.type))
}

// A tracked row or cell `view` does not show (a deleted one in Final, an inserted one in Original).
function rowOrCellHidden(node: Node, view: RevisionView): boolean {
	return (node.type === nodes.table_row || node.type === nodes.table_cell) && revisionHidden(node.attrs["revision"] as number, view)
}

// A paragraph whose mark `view` does not show: it runs on into the next paragraph there.
function markHidden(node: Node, view: RevisionView): boolean {
	return node.type === nodes.paragraph && revisionHidden(node.attrs["revision"] as number, view)
}

// `fragment` as revision view `view` shows it: without the inline content `hidden` marks and the rows and cells
// the view leaves out, a paragraph whose mark it leaves out joined to the next (which keeps its mark).
function shownFragment(fragment: Fragment, view: RevisionView, hidden: readonly MarkType[]): Fragment {
	let changed = false
	const children: Node[] = []
	// A paragraph whose mark is not shown, waiting for the next paragraph to run on into.
	let pending: { readonly node: Node; readonly content: Fragment } | undefined
	const flush = (): void => {
		if (pending !== undefined) children.push(pending.node.copy(pending.content))

		pending = undefined
	}

	fragment.forEach(child => {
		if (hiddenBy(child, hidden) || rowOrCellHidden(child, view)) {
			changed = true

			return
		}

		// An equation copied as Original view shows it: its tracked changes rejected when pasted.
		if (view === RevisionView.Original && child.type === nodes.math) {
			children.push(originalViewCopy(child))
			changed = true

			return
		}

		let content = child.isLeaf || child.isText ? child.content : shownFragment(child.content, view, hidden)

		if (content !== child.content) changed = true

		// A table row without a cell shown, or a table without a row: none.
		if (content.childCount === 0 && (child.type === nodes.table_row || child.type === nodes.table)) {
			changed = true

			return
		}

		if (pending !== undefined && child.isTextblock) {
			content = pending.content.append(content)
			pending = undefined
		} else flush()

		if (markHidden(child, view)) {
			pending = { node: child, content }
			changed = true

			return
		}

		children.push(content === child.content ? child : child.copy(content))
	})
	// The run-on text with no paragraph after it here stays a paragraph of its own.
	flush()

	return changed ? Fragment.from(children) : fragment
}

// A copied slice as revision view `view` shows it: text it hides is left out (none in Markup).
export function shownSlice(slice: Slice, view: RevisionView): Slice {
	if (view === RevisionView.Markup) return slice

	const content = shownFragment(slice.content, view, hiddenMarks(view))

	return content === slice.content ? slice : new Slice(content, slice.openStart, slice.openEnd)
}

// [from, to) of a textblock's content as plain text, leaving out what `hidden` marks.
function shownText(block: Node, from: number, to: number, hidden: readonly MarkType[]): string {
	if (hidden.length === 0) return block.textBetween(from, to, undefined, plainLeaf)

	let out = ""

	block.forEach((child, at) => {
		const end = at + child.nodeSize

		if (end <= from || at >= to || hiddenBy(child, hidden)) return

		out += child.isText ? (child.text ?? "").slice(Math.max(0, from - at), Math.min(child.nodeSize, to - at)) : plainLeaf(child)
	})

	return out
}

// [from, to) of `doc` as plain text, as Word copies it: paragraphs on lines of their own (empty ones
// kept), a table's cells separated by tabs and its rows by line breaks, list numbers as text. What revision view
// `view` hides is left out: text, rows and cells, and paragraph marks (the next paragraph runs on).
export function plainText(
	doc: Node,
	from: number,
	to: number,
	marker: (pos: number) => string,
	view: RevisionView = RevisionView.Markup
): string {
	const hidden = hiddenMarks(view)
	const blocks = (parent: Node, offset: number, out: string[]): string[] => {
		// The previous paragraph's mark is not shown: this one's text runs on from it.
		let runOn = false

		parent.forEach((child, at) => {
			const pos = offset + at
			const end = pos + child.nodeSize

			if (end <= from || pos >= to) return

			const joins = runOn

			runOn = false

			if (child.isTextblock) {
				const a = Math.max(from, pos + 1) - pos - 1
				const b = Math.max(a, Math.min(to, end - 1) - pos - 1)
				const prefix = from <= pos + 1 && to > pos + 1 ? marker(pos + 1) : ""
				const text = prefix + shownText(child, a, b, hidden)

				if (joins && out.length > 0) out[out.length - 1] += text
				else out.push(text)

				runOn = markHidden(child, view)
			} else if (child.type === nodes.table) {
				child.forEach((row, rowAt) => {
					const rowPos = pos + 1 + rowAt

					if (rowPos + row.nodeSize <= from || rowPos >= to || rowOrCellHidden(row, view)) return

					const cells: string[] = []

					row.forEach((cell, cellAt) => {
						const cellPos = rowPos + 1 + cellAt

						if (cellPos + cell.nodeSize > from && cellPos < to && !rowOrCellHidden(cell, view))
							cells.push(blocks(cell, cellPos + 1, []).join("\n"))
					})

					if (cells.length > 0) out.push(cells.join("\t"))
				})
			} else if (child.type === nodes.locked_block) {
				out.push(attrText("text")(child))
			} else {
				blocks(child, pos + 1, out)
			}
		})

		return out
	}

	return blocks(doc, 0, []).join("\n")
}

// Without the control characters XML cannot hold (tabs and vertical tabs become nodes).
function withoutControls(text: string): string {
	let out = ""
	let last = 0

	for (let k = 0; k < text.length; k++) {
		const c = text.charCodeAt(k)

		if (c < 0x20 && c !== 0x09 && c !== 0x0b) {
			out += text.slice(last, k)
			last = k + 1
		}
	}

	return last === 0 ? text : out + text.slice(last)
}

// Pasted plain text: one paragraph per line (empty lines kept), tabs and vertical tabs (Word's line breaks)
// as nodes, formatted as the text at the insertion point (`marks`). The lines between the first and the last take the
// properties of its paragraph; those two join the paragraphs around the paste, which give them theirs.
export function plainSlice(text: string, $context: ResolvedPos, marks: readonly Mark[] = $context.marks()): Slice {
	const between = $context.parent.type === nodes.paragraph ? paragraphProperties($context.parent, true) : null
	const lines = text.split(/\r\n?|\n/)
	const paragraphs = lines.map((line, index) => {
		const inline: Node[] = []
		const parts = withoutControls(line).split(/([\t\v])/)

		for (const part of parts) {
			if (part === "\t") inline.push(nodes.tab.create(null, null, marks))
			else if (part === "\v") inline.push(nodes.break.create({ type: "textWrapping" }, null, marks))
			else if (part.length > 0) inline.push(docxSchema.text(part, marks))
		}

		return nodes.paragraph.create(index > 0 && index < lines.length - 1 ? between : null, inline)
	})

	return new Slice(Fragment.from(paragraphs), 1, 1)
}

const COMMENT_MARKERS: ReadonlySet<unknown> = new Set(["commentRangeStart", "commentRangeEnd"])

// Ids of the comments anchored in `fragment` (ranges, references, marker lists of blocks).
export function commentIds(fragment: Fragment): string[] {
	const out = new Set<string>()
	const list = (value: unknown): void => {
		if (!Array.isArray(value)) return

		for (const marker of value as MarkerList)
			if (COMMENT_MARKERS.has(marker.kind) || marker.kind === "commentReference") if (marker.id !== null) out.add(marker.id)
	}

	fragment.descendants(node => {
		const id: unknown = node.attrs["id"]

		if (
			node.type === docxSchema.nodes.comment_ref ||
			(node.type === docxSchema.nodes.marker && COMMENT_MARKERS.has(node.attrs["kind"]))
		) {
			if (typeof id === "string") out.add(id)
		}

		list(node.attrs["before"])
		list(node.attrs["end"])

		return true
	})

	return [...out]
}

// What an app read from the system clipboard to paste; `textOnly`: its text alone, without formatting (Keep Text
// Only).
export interface PastedContent {
	readonly html?: string
	readonly text?: string
	readonly textOnly?: boolean
}

const MEMORIES = new WeakMap<object, ClipboardMemory>()

// The clipboard memory of an editor's views (the pages' input view and Mobile view share it: a copy or cut in one
// pastes back in the other).
export function clipboardMemory(editor: PagedEditor): ClipboardMemory {
	let memory = MEMORIES.get(editor)

	if (memory === undefined) {
		memory = new ClipboardMemory(editor)
		MEMORIES.set(editor, memory)
	}

	return memory
}

// The attribute that marks this editor's own copy in the HTML it writes (its value is the copy's).
const PASTE_COPY = "data-fo-copy"

interface Copied {
	readonly session: DocxEditorSession
	readonly text: string
	// The copy's own mark in its HTML; undefined when the clipboard was written without one.
	readonly token: string | undefined
	// What revision view showed (what the copy wrote).
	readonly slice: Slice
	// The selection copied, to tell a cut of the same selection.
	readonly doc: Node
	readonly from: number
	readonly to: number
	// A cut that took out comment anchors: what it took, whole, and the comments' ids, until pasted back once;
	// `deleted`: how many comments had been deleted by then (DocxComments.deleted).
	moved?: { readonly slice: Slice; readonly ids: readonly string[]; readonly deleted: number } | undefined
}

function sameText(a: string, b: string): boolean {
	return a.replace(/\r\n?/g, "\n") === b.replace(/\r\n?/g, "\n")
}

// What the editor's views last copied or cut, as content of the document: pasted back (the clipboard still holds
// what it wrote) it goes in whole, as Word and Writer paste inside a document (tables, styles, fonts, colours,
// links, equations, pictures), as new content. A cut's comments move with it the first time (as in Word).
export class ClipboardMemory {
	private readonly editor: PagedEditor
	private copied: Copied | undefined
	private copies = 0

	constructor(editor: PagedEditor) {
		this.editor = editor
	}

	forget(): void {
		if (this.copied !== undefined) keepCopiedMedia(this.copied.session.context, undefined)

		this.copied = undefined
	}

	// Keeps `session`'s selection as a copy writes it (`slice`, `text`); the HTML it writes is marked as this copy's
	// (`dom`, ProseMirror's serialized clipboard).
	remember(session: DocxEditorSession, slice: Slice, text: string, dom: HTMLElement | undefined): void {
		const first = dom?.firstElementChild ?? null
		const token = first === null ? undefined : `${String(++this.copies)}-${randomToken()}`
		const { from, to } = session.state.selection

		if (token !== undefined) first?.setAttribute(PASTE_COPY, token)

		this.copied = { session, text, token, slice, doc: session.state.doc, from, to }
		keepCopiedMedia(session.context, slice.content)
	}

	// `session`'s selection is about to be cut: kept (remembered unless it is the one copied last, `text` is what
	// the cut writes as text), with the comments it anchors to move when pasted back.
	cutting(session: DocxEditorSession, text: (slice: Slice) => string): void {
		const state = session.state
		const { from, to } = state.selection
		let copied = this.copied

		if (copied === undefined || copied.session !== session || copied.doc !== state.doc || copied.from !== from || copied.to !== to) {
			const slice = state.selection.content()

			copied = { session, text: text(slice), token: undefined, slice, doc: state.doc, from, to }
			this.copied = copied
			keepCopiedMedia(session.context, slice.content)
		}

		const whole = state.selection.content()
		const ids = commentIds(whole.content)

		copied.moved = ids.length === 0 ? undefined : { slice: whole, ids, deleted: docxComments(this.editor).deleted.length }
	}

	// The last copy or cut pasted into `target`'s selection, when `content` is what it wrote: its text, and its
	// HTML holds its mark (HTML of anything else is that content's). A cut's comments move when they are anchored
	// nowhere now (the cut took them out, untracked, and no paste put them back), into any story (as in Word), the
	// first time only. Undefined for anything else (it pastes as usual).
	take(editor: PagedEditor, target: DocxEditorSession, content: PastedContent): TakenCopy | undefined {
		const copied = this.copied
		const { html, text } = content

		if (copied === undefined || text === undefined || !sameText(text, copied.text)) return undefined
		if (html !== undefined && html.length > 0 && (copied.token === undefined || !html.includes(`${PASTE_COPY}="${copied.token}"`)))
			return undefined

		const moved = copied.moved
		const origin = copied.session.story.part.index
		const into = target.story.part.index
		const notes = target.story.story.kind === "body"
		const limited = editsLimited(target.context)
		const drawings = new PastedDrawings(editor.sessions, copied.session, target)

		copied.moved = undefined

		if (moved !== undefined) {
			const comments = docxComments(editor)
			const deleted = new Set(comments.deleted.slice(moved.deleted))

			// A comment deleted since, or a drawing of the cut that stands again: the cut was undone, and is pasted as
			// a copy.
			if (!moved.ids.some(id => comments.comment(id) !== undefined || deleted.has(id)) && !drawings.stands(moved.slice.content)) {
				// Into another story, the cut's source identities are not that story's: new content, the anchors kept.
				const slice =
					target === copied.session
						? moved.slice
						: freshSliceKeeping(
								moved.slice,
								new Set(
									moved.ids.flatMap(id =>
										["commentRangeStart", "commentRangeEnd", "commentReference"].map(kind => `${kind}:${id}`)
									)
								),
								sourceCopies(copied.session.context),
								origin,
								into,
								notes,
								drawings.keep
							)

				return {
					tr: pasteCopyTransaction(target.state.tr, slice, limited)
						.scrollIntoView()
						.setMeta("uiEvent", "paste")
						.setMeta(COMMENT_MOVE_META, moved.ids),
					leftOut: drawings.leftOut
				}
			}
		}

		const slice = freshSlice(copied.slice, sourceCopies(copied.session.context), origin, into, notes, drawings.keep)

		// Nothing else copied: the selection stays as it is.
		if (drawings.leftOut && !holdsContent(slice.content)) return { tr: undefined, leftOut: true }

		return {
			tr: pasteCopyTransaction(target.state.tr, slice, limited).scrollIntoView().setMeta("uiEvent", "paste"),
			leftOut: drawings.leftOut
		}
	}
}

// The last copy or cut pasted: undefined when nothing of it can go in; `leftOut`: a drawing it holds could not.
export interface TakenCopy {
	readonly tr: Transaction | undefined
	readonly leftOut: boolean
}

// Whether a slice's content holds anything in a line, or a table.
function holdsContent(content: Fragment): boolean {
	let found = false

	content.descendants(node => {
		found ||= node.isInline || node.type === nodes.table

		return !found
	})

	return found
}

function randomToken(): string {
	const bytes = new Uint8Array(8)

	crypto.getRandomValues(bytes)

	return Array.from(bytes, byte => byte.toString(16).padStart(2, "0")).join("")
}

// Writes `content` to a copy or cut event's clipboard instead of the browser's own copy; false without one.
export function writeClipboardEvent(event: ClipboardEvent, content: { readonly html: string; readonly text: string } | undefined): boolean {
	const data = event.clipboardData

	if (data === null || content === undefined) return false

	event.preventDefault()
	data.clearData()
	data.setData("text/html", content.html)
	data.setData("text/plain", content.text)

	return true
}
