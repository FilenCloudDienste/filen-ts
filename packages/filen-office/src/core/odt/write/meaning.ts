import { NodeKind, type XmlDocument } from "../../xml/index"
import { levelNumberFormat } from "../../docx/numbering/numbering"
import { capBefore, isAttachedCap, isLoneCap } from "../dropCap"
import { shownLabel } from "../lists"
import { NO_REGION, spacerGap } from "../emptyRegion"
import { OTHER_PAGE_SWITCH } from "../numberFormats"
import { effectiveTable, looksAs, tableProperties, type EffectiveCell } from "./tables"
import { blipEffects, drawingLook, pictureOutline } from "./drawings"

// What a translated block of WordprocessingML means, as a string two blocks share exactly when the reader shows them
// alike: paragraph and run properties as they take effect (docDefaults, the style chain and direct formatting
// merged, values that mean "nothing" dropped), text joined across runs of the same effect, ids that only number
// things replaced by what they name (lists by the order they first come in, notes and comments by their content,
// relationships by their targets). The ODT writer compares what the edit made with what its file reads back as.

// On/off properties (ECMA-376 Part 1 §17.7.3): absent means off.
const TOGGLES = new Set([
	"b",
	"bCs",
	"i",
	"iCs",
	"caps",
	"smallCaps",
	"strike",
	"dstrike",
	"outline",
	"shadow",
	"emboss",
	"imprint",
	"noProof",
	"vanish",
	"rtl",
	"keepNext",
	"keepLines",
	"pageBreakBefore",
	"widowControl",
	"suppressLineNumbers",
	"suppressAutoHyphens",
	"bidi",
	"snapToGrid",
	"contextualSpacing",
	"cantSplit",
	"tblHeader",
	"noWrap",
	"titlePg",
	"bidiVisual",
	"webHidden",
	"specVanish"
])
const OFF = new Set(["0", "false", "off"])
// Run properties nothing on a page shows (proofing, Web layout) and ODF has no form for: neither read nor written.
const UNSHOWN = new Set(["noProof", "webHidden"])
const REVISIONS = new Set(["ins", "del", "rPrChange"])
// Values that say what an absent property says, as propsText writes them.
const NEUTRAL = new Set([
	'<color val="auto">',
	'<u val="none">',
	'<vertAlign val="baseline">',
	'<position val="0">',
	'<spacing val="0">',
	'<w val="100">',
	'<highlight val="none">',
	'<kern val="0">',
	'<em val="none">',
	'<textAlignment val="auto">'
])
// A paragraph's border side drawing no line, apart from its neighbours' or holding the text off: no border there, as in
// a table (tables.ts), whether named or not.
const NO_LINE = /^(?=.* val="(?:nil|none)")(?!.* (?:frame|shadow)="1")(?!.* space="(?!0")[^"]*")/u
const BORDER_SIDE = /<([a-zA-Z]+)[^>]*>/gu
const TAB_STOP = /<tab(?= )[^>]* pos="([^"]*)"[^>]*>/gu
// Attributes merged one by one down the style chain (the rest of a property is replaced whole, borders side by side,
// tab stops position by position).
const MERGED = new Set(["ind", "spacing", "rFonts", "lang"])
// Attributes that never carry meaning: revision sessions, Word 2010+ ids, theme references (a translation has no
// theme: the faces and colours beside them, or inherited, are what shows), hints.
const DROPPED =
	/^(w:rsid|w14:|w15:|w:themeColor$|w:themeShade$|w:themeTint$|w:themeFill|w:asciiTheme$|w:hAnsiTheme$|w:eastAsiaTheme$|w:cstheme$|w:hint$)/u
const SKIPPED = new Set(["proofErr", "lastRenderedPageBreak"])
export const SUPERSCRIPT: PropertyValue = { attributes: new Map([["val", "superscript"]]), children: "" }
const TEXT = new Set(["t", "delText", "instrText", "delInstrText"])
const HIGHLIGHTS: Readonly<Record<string, string>> = {
	black: "000000",
	blue: "0000FF",
	cyan: "00FFFF",
	green: "00FF00",
	magenta: "FF00FF",
	red: "FF0000",
	yellow: "FFFF00",
	white: "FFFFFF",
	darkBlue: "000080",
	darkCyan: "008080",
	darkGreen: "008000",
	darkMagenta: "800080",
	darkRed: "800000",
	darkYellow: "808000",
	darkGray: "808080",
	lightGray: "C0C0C0"
}

export type Props = Map<string, PropertyValue>

export interface PropertyValue {
	readonly attributes: Map<string, string>
	readonly children: string
}

// A revision's w:date as its ODF dc:date reads back (Part 3 §5.5.2 office:change-info): the zone designator "Z" and
// fractions of a second dropped, a date alone at its midnight.
function revisionDate(value: string | undefined): string {
	const trimmed = (value ?? "")
		.trim()
		.replace(/Z$/u, "")
		.replace(/\.\d+$/u, "")

	return /^\d{4}-\d{2}-\d{2}$/u.test(trimmed) ? `${trimmed}T00:00:00` : trimmed
}

export interface WrittenTabStop {
	readonly text: string
	// In twips.
	readonly position: number
	// Takes away the style's stop there.
	readonly clear: boolean
}

// The w:tab children of a w:tabs, in order.
export function tabStops(value: PropertyValue | undefined): WrittenTabStop[] {
	return [...(value?.children ?? "").matchAll(TAB_STOP)].map(([text, position]) => ({
		text,
		position: Number(position),
		clear: text.includes(' val="clear"')
	}))
}

function stopsByPosition(value: PropertyValue): Map<number, WrittenTabStop> {
	const out = new Map<number, WrittenTabStop>()

	// A stop cleared and set at once is set.
	for (const stop of tabStops(value)) if (!out.has(stop.position) || !stop.clear) out.set(stop.position, stop)

	return out
}

// The stops of a paragraph's or style's properties that show: a "clear" with no stop to remove says nothing.
export function shownTabs(props: Props): string {
	const tabs = props.get("tabs")

	return tabs === undefined ? "" : sortedStops(new Map([...stopsByPosition(tabs)].filter(([, stop]) => !stop.clear)))
}

// Whether two styles' properties show the same tab stops, counted from the same indent (`relative`: TabsRelativeToIndent).
export function sameTabs(a: Props, b: Props, relative: boolean): boolean {
	const left = (props: Props): number => Number(props.get("ind")?.attributes.get("left") ?? "0")

	return shownTabs(a) === shownTabs(b) && (!relative || left(a) === left(b))
}

function sortedStops(stops: ReadonlyMap<number, WrittenTabStop>): string {
	return [...stops]
		.sort(([a], [b]) => a - b)
		.map(([, stop]) => stop.text)
		.join("")
}

// w:tabs over what the properties below give: stops add up, one at the position of another replaces it ("clear" removes
// it, kept as such for what comes below still).
export function mergeTabs(below: PropertyValue, over: PropertyValue): PropertyValue {
	return { attributes: over.attributes, children: sortedStops(new Map([...stopsByPosition(below), ...stopsByPosition(over)])) }
}

// w:numPr over what the properties below give: its list and its level each its own where it states one, else theirs.
function mergeNumbering(below: PropertyValue, over: PropertyValue): PropertyValue {
	const kept = (local: "ilvl" | "numId"): string =>
		over.children.includes(`<${local} `) ? "" : (new RegExp(`<${local} val="[^"]*">`, "u").exec(below.children)?.[0] ?? "")

	return { attributes: over.attributes, children: `${kept("ilvl")}${over.children}${kept("numId")}` }
}

// A paragraph's border sides over those the properties below give.
function mergeBorders(below: PropertyValue, over: PropertyValue): PropertyValue {
	const sides = new Map<string, string>()

	for (const [side, name] of `${below.children}${over.children}`.matchAll(BORDER_SIDE)) sides.set(name ?? "", side)

	return { attributes: over.attributes, children: [...sides.values()].join("") }
}

// Sets property `local` over what `into` has of it, as the docx stack merges them (docx/styles/merge.ts).
export function mergeProperty(into: Props, local: string, value: PropertyValue): void {
	const known = into.get(local)

	if (known !== undefined && MERGED.has(local) && value.children === "")
		into.set(local, { attributes: new Map([...known.attributes, ...value.attributes]), children: "" })
	else if (known !== undefined && local === "numPr") into.set(local, mergeNumbering(known, value))
	else if (known !== undefined && local === "pBdr") into.set(local, mergeBorders(known, value))
	else into.set(local, known !== undefined && local === "tabs" ? mergeTabs(known, value) : value)
}

// Run properties ODF has one attribute for, two by two.
export const SHARED: Readonly<Record<string, string>> = {
	strike: "dstrike",
	dstrike: "strike",
	emboss: "imprint",
	imprint: "emboss",
	position: "vertAlign",
	vertAlign: "position"
}

// Whether a run property of SHARED is on.
export function shows(local: string, value: PropertyValue): boolean {
	const val = value.attributes.get("val")

	return local === "position"
		? Number(val ?? "0") !== 0
		: local === "vertAlign"
			? val === "superscript" || val === "subscript"
			: val !== "off"
}

// The run properties of one layer (a style, direct formatting) into those below it. One of SHARED that is on takes the
// other's place, as the attribute both are does: superscript and subscript that of a raise beside them too.
function mergeRun(props: Props, over: Props): void {
	const align = over.get("vertAlign")
	const raised = align === undefined || !shows("vertAlign", align)

	for (const [local, value] of over) {
		const other = SHARED[local]

		if (other !== undefined && shows(local, value) && (!over.has(other) || local === "vertAlign")) props.delete(other)
		if (raised || local !== "position") mergeProperty(props, local, value)
	}
}

function attributesOf(document: XmlDocument, node: number): Map<string, string> {
	const out = new Map<string, string>()

	for (const attribute of document.attributes(node)) {
		const name = attribute.name

		if (name.startsWith("xmlns") || name === "xml:space" || DROPPED.test(name)) continue

		out.set(name.startsWith("w:") ? name.slice(2) : name, attribute.value)
	}

	return out
}

// An element as a canonical string: attributes sorted, child elements canonical and sorted, its text.
export function canonicalElement(document: XmlDocument, node: number): string {
	const local = document.localName(node)
	const attributes = attributesOf(document, node)
	const children: string[] = []
	let text = ""

	if (TOGGLES.has(local)) {
		const value = attributes.get("val")

		attributes.delete("val")

		if (value !== undefined && OFF.has(value)) attributes.set("val", "off")
	}

	for (let child = document.firstChild(node); child >= 0; child = document.nextSibling(child)) {
		const kind = document.kind(child)

		if (kind === NodeKind.Element) children.push(canonicalElement(document, child))
		else if (kind === NodeKind.Text || kind === NodeKind.CData) text += document.text(child)
	}

	return `<${local}${attributeText(attributes)}>${children.sort().join("")}${children.length > 0 ? text.trim() : text}`
}

function attributeText(attributes: ReadonlyMap<string, string>): string {
	if (attributes.size === 0) return ""

	return ` ${[...attributes]
		.map(([name, value]) => `${name}=${JSON.stringify(value)}`)
		.sort()
		.join(" ")}`
}

export function readProps(document: XmlDocument, container: number, into: Props, skip?: ReadonlySet<string>): void {
	// Highlighting covers the shading stated beside it.
	let highlighted = false

	for (let child = document.firstChildElement(container); child >= 0; child = document.nextSiblingElement(child)) {
		const local = document.localName(child)

		if (skip?.has(local) === true || UNSHOWN.has(local) || (highlighted && local === "shd")) continue

		const attributes = attributesOf(document, child)
		let children = ""

		// A revision of the run or paragraph mark (w:ins, w:del, w:rPrChange) means its author and date: its id is
		// the part's own, and a formatting change's former properties are none an ODF one records (Part 3 §5.5.6
		// text:format-change).
		if (REVISIONS.has(local)) {
			into.set(local, {
				attributes: new Map([
					["author", attributes.get("author") ?? ""],
					["date", revisionDate(attributes.get("date"))]
				]),
				children: ""
			})

			continue
		}

		for (let inner = document.firstChildElement(child); inner >= 0; inner = document.nextSiblingElement(inner)) {
			const text = canonicalElement(document, inner)

			children += local === "pBdr" ? borderSide(text) : text
		}

		if (TOGGLES.has(local)) {
			const value = attributes.get("val")

			attributes.clear()

			if (value !== undefined && OFF.has(value)) attributes.set("val", "off")
		}

		if (local === "ind") {
			// start/end are left/right; a hanging indent is a negative first line.
			const start = attributes.get("start")
			const end = attributes.get("end")
			const hanging = attributes.get("hanging")

			if (start !== undefined) attributes.set("left", start)
			if (end !== undefined) attributes.set("right", end)
			if (hanging !== undefined) attributes.set("firstLine", String(-Number(hanging)))

			attributes.delete("start")
			attributes.delete("end")
			attributes.delete("hanging")
		} else if (local === "jc") {
			const value = attributes.get("val")

			if (value === "start") attributes.set("val", "left")
			else if (value === "end") attributes.set("val", "right")
		} else if (local === "highlight") {
			// Highlighting shows as shading of its colour (ODF has one background for text).
			const hex = HIGHLIGHTS[attributes.get("val") ?? ""]

			if (hex !== undefined) {
				highlighted = true
				into.set("shd", {
					attributes: new Map([
						["val", "clear"],
						["color", "auto"],
						["fill", hex]
					]),
					children: ""
				})

				continue
			}
		}

		// A stop's leader of none is none.
		if (local === "tabs") children = sortedStops(stopsByPosition({ attributes, children: children.replaceAll(' leader="none"', "") }))

		mergeProperty(into, local, { attributes, children })
	}
}

// A paragraph's border side as ODF has it: left or right, an automatic colour (or none) as black, as in a table
// (tables.ts).
function borderSide(text: string): string {
	return text
		.replace(/^<start(?=[ >])/u, "<left")
		.replace(/^<end(?=[ >])/u, "<right")
		.replace(/^(<[a-zA-Z]+)(?: color="auto")?(?=[ >])(?! color=)/u, '$1 color="000000"')
}

// `direct` spacing (w:spacing) with the space above and below as it takes effect: ODF consumers read the two as one
// setting, one given alone making the other 0 (props.ts), where WordprocessingML's other falls back to `inherited`.
export function spacingOver(inherited: PropertyValue | undefined, direct: PropertyValue): PropertyValue {
	const above = direct.attributes.has("before")

	if (above === direct.attributes.has("after")) return direct

	const other = above ? "after" : "before"
	const value = inherited?.attributes.get(other)

	return value === undefined ? direct : { attributes: new Map([...direct.attributes, [other, value]]), children: direct.children }
}

// Indent and spacing attributes whose 0 says what their absence does.
const ZERO_DEFAULT = new Set(["left", "right", "firstLine", "before", "after"])

function propsText(props: Props): string {
	const out: string[] = []

	for (const [local, value] of props) {
		if (local === "rStyle" || local === "pStyle") continue

		const form = `<${local}${attributeText(value.attributes)}>${value.children}`

		if (TOGGLES.has(local) && value.attributes.get("val") === "off") continue
		if (NEUTRAL.has(form)) continue
		if (local === "shd" && value.attributes.get("fill") === "auto" && value.attributes.get("val") === "clear") continue
		if (local === "rFonts" && value.attributes.size === 0) continue
		if (local === "ind" && [...value.attributes.values()].every(item => item === "0")) continue
		if (local === "pBdr") {
			const lines = [...value.children.matchAll(BORDER_SIDE)].map(([side]) => side).filter(side => !NO_LINE.test(side))

			if (lines.length > 0)
				out.push(
					`<pBdr>${lines
						.map(side => side.replace(' space="0"', ""))
						.sort()
						.join("")}`
				)

			continue
		}

		if (local === "tabs") {
			const stops = shownTabs(props)

			if (stops !== "") out.push(`<tabs>${stops}`)

			continue
		}

		// A row height of 0 sets none.
		if (local === "trHeight" && Number(value.attributes.get("val") ?? "0") === 0) continue
		// At least the height is what one says without a rule too.
		if (local === "trHeight" && value.attributes.get("hRule") !== "exact") {
			out.push(`<trHeight val="${value.attributes.get("val") ?? ""}">`)

			continue
		}

		// A side of 0 is no indent, absent or given.
		if (local === "ind" || local === "spacing") {
			const kept = new Map([...value.attributes].filter(([name, item]) => item !== "0" || !ZERO_DEFAULT.has(name)))

			if (kept.size === 0) continue

			out.push(`<${local}${attributeText(kept)}>${value.children}`)

			continue
		}

		out.push(form)
	}

	return out.sort().join("")
}

// A run's character style and effective properties. The translation names a character style of the file "T_" and its
// name; one the edit made is written under its own id.
function runText(styleId: string | undefined, props: Props): string {
	return `[${styleId?.replace(/^T_/u, "") ?? ""}|${propsText(props)}]`
}

interface StyleEntry {
	readonly type: string
	readonly basedOn: string | undefined
	readonly node: number
}

// Styles as the docx stack resolves them: docDefaults, then the chain from the root style down.
export class StyleChains {
	private readonly document: XmlDocument | undefined
	private readonly entries = new Map<string, StyleEntry>()
	private readonly defaultParagraph: string | undefined
	private readonly defaultTable: string | undefined
	private readonly paragraphCache = new Map<string, { readonly pPr: Props; readonly rPr: Props }>()
	private readonly characterCache = new Map<string, Props>()
	private readonly defaultPPr: Props = new Map()
	private readonly defaultRPr: Props = new Map()

	constructor(document: XmlDocument | undefined) {
		this.document = document

		let defaultParagraph: string | undefined
		let defaultTable: string | undefined

		if (document !== undefined) {
			const root = document.documentElement()

			for (let child = document.firstChildElement(root); child >= 0; child = document.nextSiblingElement(child)) {
				const local = document.localName(child)

				if (local === "docDefaults") {
					for (let part = document.firstChildElement(child); part >= 0; part = document.nextSiblingElement(part)) {
						const inner = document.firstChildElement(part)

						if (inner < 0) continue
						if (document.localName(part) === "rPrDefault") readProps(document, inner, this.defaultRPr)
						else if (document.localName(part) === "pPrDefault") readProps(document, inner, this.defaultPPr)
					}
				} else if (local === "style") {
					const id = document.attribute(child, "w:styleId") ?? ""
					const type = document.attribute(child, "w:type") ?? "paragraph"
					let basedOn: string | undefined

					for (let inner = document.firstChildElement(child); inner >= 0; inner = document.nextSiblingElement(inner)) {
						if (document.localName(inner) === "basedOn") basedOn = document.attribute(inner, "w:val")
					}

					if (!this.entries.has(id)) this.entries.set(id, { type, basedOn, node: child })

					const isDefault = document.attribute(child, "w:default")

					if (type === "paragraph" && (isDefault === "1" || isDefault === "true")) defaultParagraph ??= id
					if (type === "table" && (isDefault === "1" || isDefault === "true")) defaultTable ??= id
				}
			}
		}

		this.defaultParagraph = defaultParagraph
		this.defaultTable = defaultTable
	}

	has(id: string): boolean {
		return this.entries.has(id)
	}

	// The style a style is based on.
	basedOn(id: string): string | undefined {
		return this.entries.get(id)?.basedOn
	}

	// The w:style of a style id; -1 for none.
	node(id: string): number {
		return this.entries.get(id)?.node ?? -1
	}

	// Whether a style is Word's own for a note's reference and mark.
	notesReference(id: string | undefined): boolean {
		const entry = id === undefined ? undefined : this.entries.get(id)
		const name = entry === undefined || this.document === undefined ? -1 : childNamed(this.document, entry.node, "name")

		return name >= 0 && /^(?:foot|end)note reference$/iu.test(this.document?.attribute(name, "w:val") ?? "")
	}

	get defaultParagraphStyle(): string | undefined {
		return this.defaultParagraph
	}

	// The effective paragraph and run properties a paragraph of `styleId` starts from.
	paragraph(styleId: string | undefined): { readonly pPr: Props; readonly rPr: Props } {
		const id = styleId !== undefined && this.entries.get(styleId)?.type === "paragraph" ? styleId : this.defaultParagraph
		const key = id ?? ""
		let found = this.paragraphCache.get(key)

		if (found !== undefined) return found

		const pPr: Props = new Map(this.defaultPPr)
		const rPr: Props = new Map(this.defaultRPr)

		for (const node of this.chain(id)) {
			this.read(node, "pPr", pPr)
			this.read(node, "rPr", rPr)
		}

		found = { pPr, rPr }
		this.paragraphCache.set(key, found)

		return found
	}

	// The paragraph properties a style based on `basedOn` starts from: the document's defaults alone where that is none.
	inherited(basedOn: string | undefined): Props {
		return basedOn !== undefined && this.entries.get(basedOn)?.type === "paragraph" ? this.paragraph(basedOn).pPr : this.defaultPPr
	}

	// The indents of a paragraph numbered by its style, where they are not the list level's (`level`) over the style's:
	// what is stated from the style that numbers it on is over the level's. Undefined where they are.
	numberedIndent(styleId: string | undefined, level: PropertyValue | undefined): PropertyValue | undefined {
		const id = styleId !== undefined && this.entries.get(styleId)?.type === "paragraph" ? styleId : this.defaultParagraph
		const own = this.chain(id).map(node => {
			const props: Props = new Map()

			this.read(node, "pPr", props)

			return props
		})
		const numbers = own.findLastIndex(props => props.get("numPr")?.children.includes("<numId ") === true)

		if (numbers < 0 || !own.slice(numbers).some(props => props.has("ind"))) return undefined

		const attributes = new Map(this.defaultPPr.get("ind")?.attributes ?? [])

		own.forEach((props, k) => {
			if (k === numbers) for (const [name, value] of level?.attributes ?? []) attributes.set(name, value)
			for (const [name, value] of props.get("ind")?.attributes ?? []) attributes.set(name, value)
		})

		const under = new Map([...(this.paragraph(id).pPr.get("ind")?.attributes ?? []), ...(level?.attributes ?? [])])

		return [...new Set([...under.keys(), ...attributes.keys()])].every(
			name => Number(under.get(name) ?? "0") === Number(attributes.get(name) ?? "0")
		)
			? undefined
			: { attributes, children: "" }
	}

	// Table properties (tblPr) of a table style's chain, or the default table style's.
	table(styleId: string | undefined): Props {
		const id = styleId !== undefined && this.entries.get(styleId)?.type === "table" ? styleId : this.defaultTable
		const props: Props = new Map()

		for (const node of this.chain(id)) this.read(node, "tblPr", props)

		return props
	}

	// Whether a table style's chain formats parts of a table conditionally (tblStylePr).
	conditional(styleId: string | undefined): boolean {
		const document = this.document
		const id = styleId !== undefined && this.entries.get(styleId)?.type === "table" ? styleId : this.defaultTable

		if (document === undefined) return false

		return this.chain(id).some(node => {
			for (let child = document.firstChildElement(node); child >= 0; child = document.nextSiblingElement(child)) {
				if (document.localName(child) === "tblStylePr") return true
			}

			return false
		})
	}

	// Run properties of a character style's chain.
	character(styleId: string | undefined): Props {
		const key = styleId ?? ""
		let found = this.characterCache.get(key)

		if (found !== undefined) return found

		found = new Map()

		if (styleId !== undefined && this.entries.get(styleId)?.type === "character") {
			for (const node of this.chain(styleId)) this.read(node, "rPr", found)
		}

		this.characterCache.set(key, found)

		return found
	}

	private chain(id: string | undefined): number[] {
		const out: number[] = []
		const seen = new Set<string>()

		for (let at = id; at !== undefined && !seen.has(at);) {
			const entry = this.entries.get(at)

			if (entry === undefined) break

			seen.add(at)
			out.push(entry.node)
			at = entry.basedOn
		}

		return out.reverse()
	}

	private read(style: number, local: string, into: Props): void {
		const document = this.document

		if (document === undefined) return

		for (let child = document.firstChildElement(style); child >= 0; child = document.nextSiblingElement(child)) {
			if (document.localName(child) !== local) continue
			if (local === "rPr") {
				const own: Props = new Map()

				readProps(document, child, own)
				mergeRun(into, own)
			} else readProps(document, child, into, local === "pPr" ? PARAGRAPH_SKIPPED : undefined)
		}
	}
}

export const PARAGRAPH_SKIPPED = new Set(["rPr", "sectPr", "pPrChange"])

export interface MeaningParts {
	// Without the page breaks, tab stops and directions of paragraphs; a continuous section whose first block breaks the page
	// is as one that starts on a new page.
	readonly loose?: boolean
	readonly styles: XmlDocument | undefined
	readonly numbering: XmlDocument | undefined
	readonly footnotes: XmlDocument | undefined
	readonly endnotes: XmlDocument | undefined
	readonly comments: XmlDocument | undefined
	// Relationship id in the part `document` is -> what it names (an external target, a media part's content key).
	readonly target: (id: string, document: XmlDocument) => string
	// A header or footer part's relationship id -> the meaning of its blocks.
	readonly story?: (id: string) => string
	// For an edit: the body it started from, which has the custom marks its notes had (customMarks).
	readonly source?: XmlDocument
	// The document's w:evenAndOddHeaders; undefined reads even pages' references as they are.
	readonly evenAndOdd?: boolean
	// How the document's settings number notes (DocumentSettings.notes); undefined: the defaults.
	readonly notes?: NotesNumbering
	// Whether a header or footer part's relationship id shows nothing (blankStory): an even or a first page's one reads as
	// BLANK_STORY then, the same as none named under w:evenAndOddHeaders or w:titlePg.
	readonly blank?: (id: string) => boolean
	// What each block's meaning is kept as (a digest of it: a long document's meanings are compared, not read).
	readonly compact?: (text: string) => string
	// Takes the meanings of the body's tables in parts.
	readonly tables?: TableMeanings
}

// Each table of the body, by its index among the body's blocks: its paragraphs, those of nested tables too, in order,
// and all it is besides.
export type TableMeanings = Map<number, { readonly frame: string; readonly paragraphs: readonly string[] }>

// What an even pages' header or footer showing nothing means (see blankStory): none named, or a blank one.
export const BLANK_STORY = "blank"

// Paragraph properties that show on an empty paragraph, or set how much room it takes.
const VISIBLE_PARAGRAPH = new Set(["pBdr", "shd", "numPr", "spacing"])
// What an empty story may hold besides paragraph and run properties.
const BLANK_PARTS = new Set(["p", "r", "bookmarkStart", "bookmarkEnd", "proofErr", "lastRenderedPageBreak"])

// Whether a header or footer part shows nothing: an empty paragraph of no spacing or size of its own at most, but for the
// space beside it. Read so for even and first pages' (MeaningParts.blank), where Word shows none in its place, and for
// another beside an even page's that shows something (ODF has that beside a regular one alone): else an odd page's keeps
// its meaning.
export function blankStory(document: XmlDocument): boolean {
	const stack: number[] = []
	const root = document.documentElement()

	for (let block = document.firstChildElement(root); block >= 0; block = document.nextSiblingElement(block))
		if (spacerGap(document, block) === 0) stack.push(block)

	if (stack.length > 1) return false

	for (let node = stack.pop(); node !== undefined; node = stack.pop()) {
		const local = document.localName(node)

		if (local === "pPr") {
			for (let child = document.firstChildElement(node); child >= 0; child = document.nextSiblingElement(child)) {
				if (VISIBLE_PARAGRAPH.has(document.localName(child))) return false
				if (document.localName(child) !== "rPr") continue

				for (let run = document.firstChildElement(child); run >= 0; run = document.nextSiblingElement(run))
					if (document.localName(run) === "sz") return false
			}

			continue
		}

		if (local === "rPr") continue
		if (!BLANK_PARTS.has(local)) return false

		for (let child = document.firstChildElement(node); child >= 0; child = document.nextSiblingElement(child)) stack.push(child)
	}

	return true
}

// How notes of a kind are numbered (w:numFmt, w:numStart, w:numRestart values), the defaults where none is named.
// ODF numbers each kind document-wide (text:notes-configuration, Part 3 §16.29.3): a section's own numbering is read
// as the whole document's would be (sectionNotes).
export interface NoteNumbering {
	readonly format: string
	readonly start: string
	readonly restart: string
}

export type NotesNumbering = Readonly<Record<"footnote" | "endnote", NoteNumbering>>

export const NOTE_PROPERTIES: ReadonlyMap<string, "footnote" | "endnote"> = new Map([
	["footnotePr", "footnote"],
	["endnotePr", "endnote"]
])
const NOTE_NUMBERING = new Set(["numFmt", "numStart", "numRestart"])
export const DEFAULT_NUMBERING: NoteNumbering = { format: "decimal", start: "1", restart: "continuous" }
export const DEFAULT_NOTES: NotesNumbering = { footnote: DEFAULT_NUMBERING, endnote: DEFAULT_NUMBERING }

// `base` with what a w:footnotePr or w:endnotePr (`node`) numbers otherwise; its other children (`other`, canonical).
export function noteNumberingOf(document: XmlDocument, node: number, base: NoteNumbering, other?: (child: number) => void): NoteNumbering {
	let { format, start, restart } = base

	for (let item = document.firstChildElement(node); item >= 0; item = document.nextSiblingElement(item)) {
		const local = document.localName(item)
		const value = document.attribute(item, "w:val")

		if (!NOTE_NUMBERING.has(local)) other?.(item)
		else if (value === undefined) continue
		else if (local === "numFmt") format = value
		else if (local === "numStart") start = value
		else restart = value
	}

	return { format, start, restart }
}

// Note numbering of a section (`sectPr`): its own over the document's (`base`, settings); its other note properties
// (a w:pos of its own) as `other` canonical elements.
export function sectionNotes(document: XmlDocument, sectPr: number, base: NotesNumbering, other?: (text: string) => void): NotesNumbering {
	let footnote = base.footnote
	let endnote = base.endnote

	for (let child = document.firstChildElement(sectPr); child >= 0; child = document.nextSiblingElement(child)) {
		const kind = NOTE_PROPERTIES.get(document.localName(child))

		if (kind === undefined) continue

		let rest = ""
		const read = noteNumberingOf(document, child, kind === "footnote" ? footnote : endnote, item => {
			rest += canonicalElement(document, item)
		})

		if (kind === "footnote") footnote = read
		else endnote = read

		if (rest !== "") other?.(`<${document.localName(child)}>${rest}`)
	}

	return footnote === base.footnote && endnote === base.endnote ? base : { footnote, endnote }
}

export function notesKey(notes: NotesNumbering): string {
	const key = (numbering: NoteNumbering): string => `${numbering.format} ${numbering.start} ${numbering.restart}`

	return `footnotes:${key(notes.footnote)} endnotes:${key(notes.endnote)}`
}

// A canonical w:pgMar with its `edge` no nearer the page's than its `region` is (a negative one is exact).
function pastRegion(margins: string, region: "header" | "footer", edge: "top" | "bottom"): string {
	const start = Number(new RegExp(` ${region}="([^"]*)"`, "u").exec(margins)?.[1] ?? "0")

	return margins.replace(new RegExp(` ${edge}="(\\d+)"`, "u"), (found, value: string) =>
		Number(value) < start ? ` ${edge}="${start}"` : found
	)
}

const PAGE_PROPERTIES = new Set(["headerReference", "footerReference", "pgSz", "pgMar", "pgBorders", "pgNumType", "titlePg", "vAlign"])

// A section's properties as what they mean: header and footer references by their content.
function sectionText(
	document: XmlDocument,
	node: number,
	parts: MeaningParts,
	// The relationship ids of the headers and footers the sections up to it named last.
	inherited: Map<string, string>,
	// Whether its first block breaks the page: a continuous one then starts on the next page all the same (MeaningParts.loose).
	broken: boolean
): string {
	const out: string[] = []
	let continuous = false
	let titled = false

	for (let child = document.firstChildElement(node); child >= 0; child = document.nextSiblingElement(child)) {
		const local = document.localName(child)

		if (local === "type" && document.attribute(child, "w:val") === "continuous") continuous = true
		if (local === "titlePg") titled = !["0", "false", "off"].includes(document.attribute(child, "w:val") ?? "true")
	}

	const paged = continuous && broken

	if (paged) continuous = false

	// A header or footer a section does not name is the previous section's (ECMA-376 Part 1 §17.10.5).
	for (let child = document.firstChildElement(node); child >= 0; child = document.nextSiblingElement(child)) {
		const local = document.localName(child)

		if (!continuous && (local === "headerReference" || local === "footerReference"))
			inherited.set(`${local}:${document.attribute(child, "w:type") ?? "default"}`, document.attribute(child, "r:id") ?? "")
	}

	const stories = new Map<string, string>()

	// In one order, and none that no page shows: reading one numbers its lists.
	for (const type of ["default", "even", "first"]) {
		if ((type === "even" && parts.evenAndOdd === false) || (type === "first" && !titled)) continue

		for (const kind of ["headerReference", "footerReference"]) {
			const key = `${kind}:${type}`
			const id = inherited.get(key)

			if (id === undefined) continue

			const blank = parts.blank?.(id) === true

			if (blank && type !== "default") {
				// A blank one of even pages beside none of the others' is as none.
				if (type === "even" && stories.has(`${kind}:default`)) stories.set(key, BLANK_STORY)

				continue
			}

			const story = parts.story?.(id) ?? id

			// An empty one is as none: it stands where the section before has one.
			if (story !== NO_REGION) stories.set(key, blank ? `${story} ${BLANK_STORY}` : story)
		}
	}

	// A first page that shows what the others do is one of them: a page style for one side of the paper, which says where the
	// section starts, is another than its pages' (style:next-style-name) whatever it shows. (Regions it has for even pages,
	// which it may be, are not read.)
	if (titled) {
		const shown = (key: string): string => {
			const story = stories.get(key) ?? BLANK_STORY

			return story.endsWith(` ${BLANK_STORY}`) ? BLANK_STORY : story
		}

		titled = ["headerReference", "footerReference"].some(kind => shown(`${kind}:first`) !== shown(`${kind}:default`))
	}

	// A first page's headers and footers show only under w:titlePg (§17.10.6), even pages' only under
	// w:evenAndOddHeaders (in settings).
	const shows = (key: string): boolean => {
		if (key.endsWith(":first")) return titled
		if (key.endsWith(":even")) return parts.evenAndOdd !== false

		const even = stories.get(key.replace(/default$/u, "even"))

		return (
			parts.evenAndOdd === false ||
			even === undefined ||
			even === BLANK_STORY ||
			stories.get(key)?.endsWith(` ${BLANK_STORY}`) !== true
		)
	}
	const headed = [...stories.keys()].some(key => key.startsWith("headerReference") && shows(key))
	const footed = [...stories.keys()].some(key => key.startsWith("footerReference") && shows(key))

	for (let child = document.firstChildElement(node); child >= 0; child = document.nextSiblingElement(child)) {
		const local = document.localName(child)

		// A section on the page before it (an ODF text:section) shows that page: its page properties are the page's.
		if ((continuous && PAGE_PROPERTIES.has(local)) || (local === "titlePg" && !titled)) continue

		if (local === "headerReference" || local === "footerReference" || NOTE_PROPERTIES.has(local)) continue
		else if (local !== "sectPrChange") {
			const form = local === "type" && paged ? '<type val="nextPage">' : canonicalElement(document, child)

			// A section starts on a new page unless it says otherwise (ECMA-376 Part 1 §17.6.22). On an odd or even
			// one only as its page style is for one side only (style:page-usage): the page style's, which the writer
			// keeps and refuses to change, not the section's.
			if (form === '<type val="nextPage">' || form === '<type val="oddPage">' || form === '<type val="evenPage">') continue

			// Header and footer distances place a header or footer: without one they show nothing.
			// Columns of unequal widths: ODF states them only as shares of the width there is (Part 3 §19.514
			// style:rel-width), so their widths follow the page; their count is what they mean.
			const columns = local === "cols" ? (document.attribute(child, "w:num") ?? "1") : undefined

			if (columns !== undefined && document.attribute(child, "w:equalWidth") === "0") {
				out.push(`<cols equalWidth="0" num="${document.attribute(child, "w:num") ?? ""}">`)
			} else if (columns === "1") {
				// One column is none, whatever stands between columns.
				continue
			} else if (local === "pgMar") {
				let margins = form

				if (!headed) margins = margins.replace(/ header="[^"]*"/u, "")
				if (!footed) margins = margins.replace(/ footer="[^"]*"/u, "")

				// Text that starts before the header (after the footer) does goes on past it all the same.
				if (headed) margins = pastRegion(margins, "header", "top")
				if (footed) margins = pastRegion(margins, "footer", "bottom")

				out.push(margins)
			} else out.push(form)
		}
	}

	// Notes as numbered there: the section's own numbering over the document's (ODF's is the whole document's).
	out.push(notesKey(sectionNotes(document, node, parts.notes ?? DEFAULT_NOTES, text => out.push(text))))

	if (!continuous) {
		for (const [key, story] of stories) if (shows(key)) out.push(`${key}:${story}`)

		// Under it, even pages a section names no header or footer for show an empty one.
		if (parts.evenAndOdd === true) {
			for (const kind of ["headerReference", "footerReference"])
				if (stories.has(`${kind}:default`) && !stories.has(`${kind}:even`)) out.push(`${kind}:even:${BLANK_STORY}`)
		}
	}

	return out.sort().join("")
}

// A merged cell's properties but for the merge itself; `across`: nor the columns it spans.
function mergedLook(props: Props, across = true): string {
	const look: Props = new Map(props)

	look.delete("vMerge")

	if (across) look.delete("gridSpan")

	return propsText(look)
}

// A drop cap's text paragraph's own properties (`direct`) with the page break its letters' paragraph (`cap`) says, the
// two being one: a "no" of its own there says nothing.
export function withCapBreak(document: XmlDocument, cap: number, direct: Props, chains: StyleChains): Props {
	const breaks = (props: Props): boolean | undefined => {
		const value = props.get("pageBreakBefore")

		return value === undefined ? undefined : value.attributes.get("val") !== "off"
	}
	const inherited = (props: Props): boolean => breaks(chains.paragraph(props.get("pStyle")?.attributes.get("val")).pPr) === true

	if (breaks(direct) === true) return direct

	const letters: Props = new Map()

	readProps(document, childNamed(document, cap, "pPr"), letters)

	// Where one of the two styles starts a page and the other does not, the paragraph starts one.
	const starts =
		breaks(letters) ?? (inherited(letters) === inherited(direct) ? undefined : inherited(letters) || breaks(direct) !== false)
	const props: Props = new Map(direct)

	if (starts === undefined) props.delete("pageBreakBefore")
	else props.set("pageBreakBefore", { attributes: new Map(starts ? [] : [["val", "off"]]), children: "" })

	return props
}

// Whether a cell holds one paragraph alone, with nothing in it.
function holdsNothing(document: XmlDocument, cell: number): boolean {
	const paragraph = childNamed(document, cell, "p")

	if (paragraph < 0) return false

	for (let child = document.firstChildElement(cell); child >= 0; child = document.nextSiblingElement(child))
		if (child !== paragraph && document.localName(child) !== "tcPr") return false

	const pPr = childNamed(document, paragraph, "pPr")

	for (let child = document.firstChildElement(paragraph); child >= 0; child = document.nextSiblingElement(child))
		if (child !== pPr) return false

	return pPr < 0 || (childNamed(document, pPr, "sectPr") < 0 && childNamed(document, pPr, "numPr") < 0)
}

// What reading a story's blocks in order carries on: the headers and footers sections take from the ones before
// (sectionText), and the section the last block ended (undefined: none).
interface SectionReading {
	readonly inherited: Map<string, string>
	ended: string | undefined
	// Whether the first block of the section being read breaks the page (undefined: not read yet).
	broken: boolean | undefined
}

// The first paragraph of a block, or of one of a table's rows or cells.
export function firstParagraph(document: XmlDocument, node: number): number {
	return node < 0 || document.localName(node) === "p" ? node : descendant(document, node, "p")
}

// Whether a paragraph (or the drop cap one with it) or table breaks the page before it: a table's first paragraph does
// (tables.ts).
export function breaksPageBefore(document: XmlDocument, block: number): boolean {
	const first = firstParagraph(document, block)

	return [first, first < 0 ? -1 : capBefore(document, first)].some(paragraph => {
		const pPr = paragraph < 0 ? -1 : childNamed(document, paragraph, "pPr")
		const mark = pPr < 0 ? -1 : childNamed(document, pPr, "pageBreakBefore")

		return mark >= 0 && canonicalElement(document, mark) === "<pageBreakBefore>"
	})
}

// Whether the section block `node` is in starts on the page of the one before it.
function continuesPage(document: XmlDocument, node: number): boolean {
	for (let next = node; next >= 0; next = document.nextSiblingElement(next)) {
		const local = document.localName(next)
		const section = local === "sectPr" ? next : local === "p" ? sectionOf(document, next) : -1

		if (section >= 0) return document.attribute(childNamed(document, section, "type"), "w:val") === "continuous"
	}

	return false
}

// The meanings of a story's blocks, with what numbering and notes they refer to resolved.
export class Meaning {
	private readonly parts: MeaningParts
	private readonly chains: StyleChains
	private readonly numbered = new Map<string, NumberedList>()
	// The counts of the story being read, by definition, and the levels each w:num restarted there.
	private counts = new Map<string, (number | undefined)[]>()
	private restarted = new Map<string, number>()
	// Each w:num's levels' paragraph properties (indents, tabs), between the style's and the paragraph's own.
	private readonly levelProps = new Map<string, Map<string, Props>>()
	private readonly notes = new Map<string, Map<string, number>>()
	private readonly commentNodes: Map<string, number>
	private readonly bookmarks = new Map<string, string>()
	// Bookmarks started between blocks (the paragraph that held the start was deleted): they start at the next
	// paragraph, as a writer puts them there, but for one no element is written for.
	private pendingStarts: string[] = []

	constructor(parts: MeaningParts) {
		this.parts = parts
		this.chains = new StyleChains(parts.styles)

		for (const kind of ["footnote", "endnote"] as const) {
			const document = kind === "footnote" ? parts.footnotes : parts.endnotes
			const byId = new Map<string, number>()

			if (document !== undefined) {
				const root = document.documentElement()

				for (let note = document.firstChildElement(root); note >= 0; note = document.nextSiblingElement(note)) {
					byId.set(document.attribute(note, "w:id") ?? "", note)
				}
			}

			this.notes.set(kind, byId)
		}

		this.commentNodes = new Map()

		if (parts.comments !== undefined) {
			const document = parts.comments
			const root = document.documentElement()

			for (let comment = document.firstChildElement(root); comment >= 0; comment = document.nextSiblingElement(comment)) {
				this.commentNodes.set(document.attribute(comment, "w:id") ?? "", comment)
			}
		}

		this.readNumbering()
	}

	// The blocks of a container (w:body, w:hdr...) in order, each its meaning, and the sections: the index of the
	// block ending each (-1 for the body's last w:sectPr) with its properties.
	body(document: XmlDocument, container: number): { readonly blocks: string[]; readonly sections: string[] } {
		const blocks: string[] = []
		const sections: string[] = []

		const reading: SectionReading = { inherited: new Map(), ended: undefined, broken: undefined }

		for (let child = document.firstChildElement(container); child >= 0; child = document.nextSiblingElement(child)) {
			this.bodyBlock(document, child, blocks, sections, reading)
		}

		return { blocks, sections }
	}

	// As body, a turn given between blocks (`turn`, when its slice is up).
	async bodyIn(
		document: XmlDocument,
		container: number,
		turn: (() => Promise<void>) | undefined
	): Promise<{ readonly blocks: string[]; readonly sections: string[] }> {
		if (turn === undefined) return this.body(document, container)

		const blocks: string[] = []
		const sections: string[] = []

		const reading: SectionReading = { inherited: new Map(), ended: undefined, broken: undefined }

		for (let child = document.firstChildElement(container); child >= 0; child = document.nextSiblingElement(child)) {
			await turn()
			this.bodyBlock(document, child, blocks, sections, reading)
		}

		return { blocks, sections }
	}

	private bodyBlock(document: XmlDocument, child: number, blocks: string[], sections: string[], reading: SectionReading): void {
		const local = document.localName(child)
		const compact = this.parts.compact ?? ((text: string) => text)

		if (this.parts.loose === true && (local === "p" || local === "tbl")) reading.broken ??= breaksPageBefore(document, child)

		if (local === "p") {
			// A drop cap's paragraph is one block with the paragraph after it.
			if (isAttachedCap(document, child)) return

			const cap = capBefore(document, child)

			// Letters a deletion took with the mark before them are text of it, as any paragraph's.
			this.deletedLetters = cap >= 0 && this.markDeleted && descendant(document, cap, "t") < 0

			const meaning = this.paragraph(document, child, cap, reading.ended !== undefined && !continuesPage(document, child))

			this.markDeleted = childNamed(document, childNamed(document, childNamed(document, child, "pPr"), "rPr"), "del") >= 0

			// One holding no text (its letters deleted) shows nothing.
			blocks.push(compact(cap < 0 || descendant(document, cap, "t") < 0 ? meaning : `${this.cap(document, cap)}\u2029${meaning}`))

			const section = sectionOf(document, child)

			reading.ended = section < 0 ? undefined : sectionText(document, section, this.parts, reading.inherited, reading.broken === true)

			if (reading.ended !== undefined) reading.broken = undefined
			if (reading.ended !== undefined) sections.push(compact(`${blocks.length - 1}§${reading.ended}`))
		} else if (local === "tbl") {
			const tables = this.storyDepth === 0 ? this.parts.tables : undefined
			const cells = { frame: "", paragraphs: [] as string[] }

			this.cells = tables === undefined ? undefined : cells
			tables?.set(blocks.length, cells)
			blocks.push(compact(this.table(document, child)))
			this.cells = undefined
			cells.frame = compact(cells.frame)
			reading.ended = undefined
		} else if (local === "sectPr") {
			// A last section without a block shows no page: the one before it is the last.
			if (reading.ended !== undefined) sections.pop()

			sections.push(
				compact(`-1§${reading.ended ?? sectionText(document, child, this.parts, reading.inherited, reading.broken === true)}`)
			)
		} else if (local === "bookmarkStart") this.startPending(document, child)
		else if (!SKIPPED.has(local) && local !== "bookmarkEnd") {
			blocks.push(compact(canonicalElement(document, child)))
		}
	}

	// A bookmark starting between blocks: it starts in the next paragraph (emit.ts startsBefore).
	private startPending(document: XmlDocument, start: number): void {
		const name = document.attribute(start, "w:name") ?? ""

		this.bookmarks.set(document.attribute(start, "w:id") ?? "", name)
		this.pendingStarts.push(name)
	}

	// How deep in other stories than the body's the reading is, and the table of the body being read in parts.
	private storyDepth = 0
	private cells: { frame: string; readonly paragraphs: string[] } | undefined = undefined

	// A story's blocks and sections as one list. One met in a drop cap's letters (a comment, a note) is not theirs.
	story(document: XmlDocument, container: number): string[] {
		const { capRun, loneCap, counts, restarted, cells, markDeleted, afterLetters, pendingStarts } = this

		this.storyDepth++
		this.cells = undefined
		this.capRun = false
		this.loneCap = false
		this.markDeleted = false
		this.afterLetters = false
		// Each numbers on its own.
		this.counts = new Map()
		this.restarted = new Map()
		this.pendingStarts = []

		try {
			const { blocks, sections } = this.body(document, container)

			return [...blocks, ...sections]
		} finally {
			this.storyDepth--
			this.cells = cells
			this.capRun = capRun
			this.loneCap = loneCap
			this.markDeleted = markDeleted
			this.afterLetters = afterLetters
			this.counts = counts
			this.restarted = restarted
			this.pendingStarts = pendingStarts
		}
	}

	// `cap`: its drop cap's paragraph, one with it, which may say the page break before the two. `opensPage`: a section
	// that starts a page starts with it.
	paragraph(document: XmlDocument, paragraph: number, cap = -1, opensPage = false): string {
		let direct: Props = new Map()
		const mark: Props = new Map()
		let styleId: string | undefined
		let numId: string | undefined
		let ilvl = "0"

		for (let child = document.firstChildElement(paragraph); child >= 0; child = document.nextSiblingElement(child)) {
			if (document.localName(child) !== "pPr") continue

			for (let property = document.firstChildElement(child); property >= 0; property = document.nextSiblingElement(property)) {
				const local = document.localName(property)

				if (local === "pStyle") styleId = document.attribute(property, "w:val")
				else if (local === "rPr") readProps(document, property, mark)
			}

			readProps(document, child, direct, PARAGRAPH_SKIPPED)
		}

		if (cap >= 0) direct = withCapBreak(document, cap, direct, this.chains)

		// On a new page already: a page break before it breaks nothing.
		if (opensPage && !["0", "false", "off"].includes(direct.get("pageBreakBefore")?.attributes.get("val") ?? "true"))
			direct.delete("pageBreakBefore")

		// A drop cap paragraph apart from any text shows as a plain paragraph: its frame, line spacing and letters'
		// size are the drop cap's.
		const lone = isLoneCap(document, paragraph)

		if (lone) {
			direct.delete("framePr")
			direct.delete("spacing")
			mark.delete("sz")
			mark.delete("szCs")
		}

		const base = this.chains.paragraph(styleId)
		const pPr: Props = new Map(base.pPr)
		const own = direct.get("numPr")
		const inherited = base.pPr.get("numPr")
		const numbered = own === undefined || inherited === undefined ? (own ?? inherited) : mergeNumbering(inherited, own)
		const listed = numbered === undefined ? undefined : /<numId val="([^"]*)">/u.exec(numbered.children)?.[1]
		const listLevel = numbered === undefined ? "0" : (/<ilvl val="([^"]*)">/u.exec(numbered.children)?.[1] ?? "0")
		const levelPPr = listed === undefined ? undefined : this.levelProps.get(listed)?.get(listLevel)

		for (const [local, value] of levelPPr ?? []) mergeProperty(pPr, local, value)

		for (const [local, value] of direct) mergeProperty(pPr, local, value)

		// A drop cap's page break is its text's (withCapBreak).
		if (isAttachedCap(document, paragraph) || this.parts.loose === true) pPr.delete("pageBreakBefore")
		if (this.parts.loose === true) for (const local of ["tabs", "bidi"]) pPr.delete(local)

		const numPr = pPr.get("numPr")

		pPr.delete("numPr")

		if (numPr !== undefined) {
			const match = /<numId val="([^"]*)">/u.exec(numPr.children)
			const level = /<ilvl val="([^"]*)">/u.exec(numPr.children)

			numId = match?.[1]
			ilvl = level?.[1] ?? "0"
		}

		const numbering =
			numId === undefined || numId === "0"
				? ""
				: `#${this.listOf(numId)}:${ilvl}:${this.count(numId, Math.max(0, Math.min(8, Math.trunc(Number(ilvl)) || 0)))}`
		const starts = this.pendingStarts.length === 0 || unwrittenCarrier(document, paragraph) ? [] : this.pendingStarts.splice(0)
		const content: string[] = starts.map(name => `@bookmark:${name}`)

		const outer = this.loneCap
		const lacked = this.lacked
		const fields = this.fields
		const letters = this.deletedLetters

		this.deletedLetters = false

		this.loneCap = lone
		this.lacked = LackedMark.of(mark)
		this.fields = []

		let held: Props

		try {
			if (letters) {
				this.loneCap = true
				this.content(document, cap, "", base.rPr, content)
				this.loneCap = lone
				this.afterLetters = true
			}

			this.content(document, paragraph, "", base.rPr, content)

			// A field going on past the paragraph (a table of contents' first).
			if (this.fields.length > 0) content.push(`@fieldOpen${this.inCode() ? ":code" : ""}${this.fieldPath()}`)

			held = this.lacked?.held ?? mark
		} finally {
			this.loneCap = outer
			this.lacked = lacked
			this.fields = fields
			this.afterLetters = false
		}

		// No style is the default paragraph style.
		return `P${styleId ?? this.chains.defaultParagraphStyle ?? ""}${numbering}|${propsText(pPr)}|M${propsText(mergeRuns(base.rPr, held))}|${content.join("\u0001")}`
	}

	// What the texts of the paragraph being read show none of its mark's.
	private lacked: LackedMark | undefined

	// Whether a tracked deletion took the mark of the paragraph before; whether the paragraph to read is one with deleted
	// letters of a drop cap after it, and whether what is read next follows them.
	private markDeleted = false
	private deletedLetters = false
	private afterLetters = false
	// Run meanings are a drop cap's letters'.
	private capRun = false
	// Run meanings are a lone drop cap paragraph's letters' (isLoneCap): their own size is the drop cap's.
	private loneCap = false

	// A drop cap paragraph as it shows: its frame's lines and distance, and its letters but for their size (the drop
	// cap sizes them). Its other paragraph properties show nothing: a drop cap has its paragraph's.
	private cap(document: XmlDocument, cap: number): string {
		const pPr = childNamed(document, cap, "pPr")
		const style = childNamed(document, pPr, "pStyle")
		const frame = childNamed(document, pPr, "framePr")
		const content: string[] = []

		this.capRun = true

		try {
			this.content(document, cap, "", this.chains.paragraph(style < 0 ? undefined : document.attribute(style, "w:val")).rPr, content)
		} finally {
			this.capRun = false
		}

		return `C${document.attribute(frame, "w:lines") ?? ""}:${document.attribute(frame, "w:hSpace") ?? ""}|${content.join("\u0001")}`
	}

	// A list as what it numbers, its levels interned (a long document's paragraphs would each hold them again).
	private listOf(numId: string): number | string {
		const levels = this.numbered.get(numId)?.text

		if (levels === undefined) return "?"

		let interned = this.levelTexts.get(levels)

		if (interned === undefined) {
			interned = this.levelTexts.size
			this.levelTexts.set(levels, interned)
		}

		return interned
	}

	private readonly levelTexts = new Map<string, number>()

	// Counts a paragraph of a list as it is laid out (docx/numbering NumberingCounters): the numbers its label shows, ""
	// for a bullet's. Which w:num counts it shows nowhere.
	private count(numId: string, ilvl: number): string {
		const list = this.numbered.get(numId)

		if (list === undefined) return ""

		const { levels, restarts } = list
		const start = (level: number): number => restarts.get(level) ?? levels[level]?.start ?? 0
		let values = this.counts.get(list.abstract)

		if (values === undefined) {
			values = []
			this.counts.set(list.abstract, values)
		}

		const restarted = this.restarted.get(numId) ?? 0
		const last = restarts.has(ilvl) && (restarted & (1 << ilvl)) === 0 ? undefined : values[ilvl]

		// Deeper levels start again.
		values.length = ilvl
		values[ilvl] = last === undefined ? start(ilvl) : last + 1
		this.restarted.set(numId, restarted | (1 << ilvl))

		return (levels[ilvl]?.shown ?? []).map(level => values[level] ?? start(level)).join(".")
	}

	// Fields (simple, or complex begun in the paragraph being read) around what is read, innermost last: a field's code
	// shows nothing, its result is read inside it. Simple and complex fields of one code read alike.
	private fields: { code: boolean; instruction: string }[] = []

	private fieldPath(): string {
		let path = ""

		for (const field of this.fields) if (!field.code) path += `/field(${field.instruction.trim().replace(/\s+/gu, " ")})`

		return path
	}

	private inCode(): boolean {
		return this.fields.some(field => field.code)
	}

	// `before`: the key the text before has, which text of the same key goes on from (one change's text may be parted by
	// what a run is broken at, a tab, into wrappers side by side). What its last text has.
	private content(document: XmlDocument, node: number, wrapper: string, base: Props, out: string[], before = ""): string {
		let last = before

		for (let child = document.firstChildElement(node); child >= 0; child = document.nextSiblingElement(child)) {
			const local = document.localName(child)

			if (local === "pPr" || SKIPPED.has(local)) continue

			if (local === "r") {
				last = this.run(document, child, wrapper, base, out, last)

				continue
			}

			const previous = last

			last = ""

			if (this.inCode()) continue

			const path = `${wrapper}${this.fieldPath()}`

			if (local === "hyperlink") {
				const id = document.attribute(child, "r:id")
				const anchor = document.attribute(child, "w:anchor")
				const key = `link(${id === undefined ? "" : this.parts.target(id, document)}#${anchor ?? ""})`

				this.content(document, child, `${wrapper}/${key}`, base, out)
			} else if (local === "fldSimple") {
				// The number of another page is the current one's where a copy left what the source has of it behind.
				const field = { code: false, instruction: (document.attribute(child, "w:instr") ?? "").replace(OTHER_PAGE_SWITCH, "") }

				this.fields.push(field)

				try {
					this.content(document, child, wrapper, base, out)
				} finally {
					this.fields.splice(this.fields.lastIndexOf(field), 1)
				}
			} else if (
				local === "ins" ||
				local === "del" ||
				local === "smartTag" ||
				local === "customXml" ||
				local === "dir" ||
				local === "bdo"
			) {
				last = this.content(
					document,
					child,
					`${wrapper}/${local}(${document.attribute(child, "w:author") ?? ""})`,
					base,
					out,
					previous
				)
			} else if (local === "bookmarkStart") {
				const name = document.attribute(child, "w:name") ?? ""

				this.bookmarks.set(document.attribute(child, "w:id") ?? "", name)
				out.push(`${path}@bookmark:${name}`)
			} else if (local === "bookmarkEnd") {
				out.push(`${path}@bookmarkEnd:${this.bookmarks.get(document.attribute(child, "w:id") ?? "") ?? "?"}`)
			} else if (local === "commentRangeStart" || local === "commentRangeEnd") {
				out.push(`${path}@${local}:${this.comment(document.attribute(child, "w:id") ?? "")}`)
			} else {
				out.push(`${path}@${canonicalElement(document, child)}`)
			}
		}

		return last
	}

	private run(document: XmlDocument, run: number, wrapper: string, base: Props, out: string[], last: string): string {
		const direct: Props = new Map()
		let styleId: string | undefined

		for (let child = document.firstChildElement(run); child >= 0; child = document.nextSiblingElement(child)) {
			if (document.localName(child) !== "rPr") continue

			for (let property = document.firstChildElement(child); property >= 0; property = document.nextSiblingElement(property)) {
				if (document.localName(property) === "rStyle") styleId = document.attribute(property, "w:val")
			}

			readProps(document, child, direct)
		}

		if (this.loneCap) {
			direct.delete("sz")
			direct.delete("szCs")
		}

		let effective = mergeRuns(mergeRuns(base, this.chains.character(styleId)), direct)

		// A drop cap's letters are sized by it.
		if (this.capRun && (effective.has("sz") || effective.has("szCs"))) {
			effective = new Map(effective)
			effective.delete("sz")
			effective.delete("szCs")
		}

		const lacked = this.capRun || this.loneCap ? undefined : this.lacked
		const own = runText(styleId, effective)
		let props = this.markRun === run ? this.citation(styleId, base, direct, effective) : own

		this.markRun = -1

		let path = `${wrapper}${this.fieldPath()}`
		let key = `${path}${props}`
		let current = last
		const lead = this.lead?.document === document ? this.lead : undefined

		for (let child = document.firstChildElement(run); child >= 0; child = document.nextSiblingElement(child)) {
			const local = document.localName(child)

			if (local === "rPr" || SKIPPED.has(local)) continue

			if (local === "fldChar") {
				const type = document.attribute(child, "w:fldCharType")
				const field = this.fields[this.fields.length - 1]

				// An end without its begin in the paragraph closes a field begun in an earlier one (a table of contents).
				if (type === "begin") this.fields.push({ code: true, instruction: "" })
				else if (field !== undefined && type === "separate") field.code = false
				else if (field !== undefined && type === "end") this.fields.pop()
				else if (type === "end") out.push(`${path}@fieldEnd`)

				path = `${wrapper}${this.fieldPath()}`
				key = `${path}${props}`
				current = ""

				continue
			}

			if (local === "instrText" || local === "delInstrText") {
				const field = this.fields[this.fields.length - 1]

				if (field?.code === true) field.instruction += document.textContent(child)

				continue
			}

			if (this.inCode()) continue

			let text: string | undefined

			if (TEXT.has(local)) text = document.textContent(child)
			else if (local === "softHyphen") text = "­"
			else if (local === "noBreakHyphen") text = "‑"
			else if (local === "tab") text = "\t"

			// ODF keeps the number or mark with the note, not with its text, and the translation always writes it: how it is
			// formatted, where it stands, or that the edit took it or its space out, is nothing a file holds.
			if (local === "footnoteRef" || local === "endnoteRef") continue

			if (text !== undefined) {
				if (lead !== undefined) text = withoutLead(lead, child, text)

				if (text === "") continue

				lacked?.note(effective)

				const textKey = `${key}${local === "delText" ? "del" : ""}`

				if (
					(current === textKey && out.length > 0) ||
					(this.afterLetters && out[out.length - 1]?.startsWith(`${textKey}#`) === true)
				)
					out[out.length - 1] += text
				else out.push(`${textKey}#${text}`)

				this.afterLetters = false

				current = textKey

				continue
			}

			current = ""

			switch (local) {
				case "footnoteReference":
				case "endnoteReference": {
					const kind = local === "footnoteReference" ? "footnote" : "endnote"
					const follows = document.attribute(child, "w:customMarkFollows") === "1"
					const label = follows ? customMarkOf(document, run, child) : undefined
					const cited = this.citation(styleId, base, direct, effective)

					out.push(
						`${path}${cited}@${kind}${follows ? ":custom" : ""}:${this.note(kind, document.attribute(child, "w:id") ?? "", label?.text)}`
					)

					if (label?.run === run) {
						props = cited
						key = `${path}${props}`
					} else this.markRun = label !== undefined && isMark(document, label.run, this.chains) ? label.run : -1

					break
				}
				// A comment's anchor and its mark in its text: ODF formats neither (an office:annotation and its text, Part 3
				// §14.1), so their run properties mean nothing.
				case "commentReference":
					out.push(`${wrapper}@commentReference`)
					break
				case "annotationRef":
					break
				case "drawing":
					// Without the run's properties: an ODF frame carries none of its own (Part 3 §10.4.2).
					out.push(`${wrapper}[]@${this.drawing(document, child)}`)
					break
				default:
					if (local === "br" || local === "cr") lacked?.note(effective)

					out.push(`${key}@${canonicalElement(document, child)}`)
			}
		}

		return current
	}

	// The next run where it is the custom mark of the reference just read (-1: none).
	private markRun = -1
	// What the note being read begins with that is not its text.
	private lead: NoteLead | undefined = undefined

	// The properties of a note's reference or custom mark (`shown`, as any run's). The translation makes it superscript, the
	// edit gives one it made the note reference style: ODF keeps that look in text:notes-configuration, so the two show
	// alike, and it takes the place of any raise of the text there.
	private citation(styleId: string | undefined, base: Props, direct: Props, shown: Props): string {
		const own = direct.has("vertAlign")
		const style = !own && this.chains.notesReference(styleId) ? undefined : styleId
		const props: Props = new Map(
			own ? shown : mergeRuns(mergeRuns(base, this.chains.character(style)), new Map([...direct, ["vertAlign", SUPERSCRIPT]]))
		)

		props.delete("position")

		return runText(style, props)
	}

	private sourceMarks: ReadonlyMap<string, string> | undefined

	// The custom mark a note had before the edit (noteLead's `former`).
	private formerMark(kind: "footnote" | "endnote", id: string): string | null | undefined {
		if (this.parts.source === undefined) return null

		this.sourceMarks ??= customMarks(this.parts.source)

		return this.sourceMarks.get(`${kind}:${id}`)
	}

	private note(kind: "footnote" | "endnote", id: string, label: string | undefined): string {
		const document = kind === "footnote" ? this.parts.footnotes : this.parts.endnotes
		const node = this.notes.get(kind)?.get(id)

		if (document === undefined || node === undefined) return "?"

		const lead = this.lead

		this.lead = noteLead(
			document,
			document.firstChildElement(node),
			label,
			label === undefined ? undefined : this.formerMark(kind, id),
			this.chains
		)

		try {
			return `{${this.story(document, node).join("\u0002")}}`
		} finally {
			this.lead = lead
		}
	}

	private comment(id: string): string {
		const document = this.parts.comments
		const node = this.commentNodes.get(id)

		if (document === undefined || node === undefined) return "?"

		return `{${document.attribute(node, "w:author") ?? ""}|${document.attribute(node, "w:initials") ?? ""}|${(document.attribute(node, "w:date") ?? "").replace(/Z$/u, "")}|${this.story(document, node).join("\u0002")}}`
	}

	// A drawing as its markup without the ids that only number drawings, relationships as their targets.
	private drawing(document: XmlDocument, node: number): string {
		const target = (id: string): string => this.parts.target(id, document)
		const picture =
			inlinePicture(document, node, target) ??
			drawingLook(document, node, target, content => this.story(document, content).join("\u0002"))

		if (picture !== undefined) return picture

		const walk = (at: number): string => {
			const local = document.localName(at)
			const out: string[] = []

			for (const attribute of document.attributes(at)) {
				const name = attribute.name

				if (name.startsWith("xmlns")) continue
				if ((local === "docPr" || local === "cNvPr") && (name === "id" || name === "name")) continue
				if (local === "anchor" && name === "relativeHeight") continue

				out.push(
					name === "r:embed" || name === "r:link" || name === "r:id"
						? `${name}=${target(attribute.value)}`
						: `${name}=${attribute.value}`
				)
			}

			let children = ""

			for (let child = document.firstChild(at); child >= 0; child = document.nextSibling(child)) {
				const kind = document.kind(child)

				if (kind === NodeKind.Element) {
					const childLocal = document.localName(child)

					// What an editor may not do with it.
					if (childLocal === "picLocks") continue
					// None around it is what one without it has.
					if (childLocal === "effectExtent" && document.attributes(child).every(({ value }) => value === "0")) continue

					// Text box content is a story of its own.
					children += childLocal === "txbxContent" ? `{${this.story(document, child).join("\u0002")}}` : walk(child)
				} else if (kind === NodeKind.Text) children += document.text(child).trim()
			}

			return `<${local} ${out.sort().join(" ")}>${children}`
		}

		return walk(node)
	}

	private table(document: XmlDocument, table: number): string {
		const effective = effectiveTable(document, table, this.chains)
		let out = ""
		const add = (text: string): void => {
			out += text

			if (this.cells !== undefined) this.cells.frame += text
		}

		add(
			`T${tableProperties(effective)}${this.chains.conditional(effective.tblPr.get("tblStyle")?.attributes.get("val")) ? " conditional" : ""}`
		)

		// The cell each column's vertical merge starts at.
		const merged = new Map<number, EffectiveCell>()

		for (const [index, row] of effective.rows.entries()) {
			add(`|R${propsText(row.trPr)}`)

			for (const cell of row.cells) {
				const merge = cell.props.get("vMerge")

				if (merge !== undefined && merge.attributes.get("val") !== "restart") {
					// A cell the one above goes on in looks as that one does, as ODF has it (table:covered-table-cell), unless it
					// states otherwise.
					const first = merged.get(cell.column)

					add(
						`Cmerged${cell.span}${cell.stated.size === 0 || (first !== undefined && looksAs(cell, first)) ? "" : mergedLook(cell.props)}`
					)
				} else {
					// (A merge that has lost its other rows is none.)
					const below = effective.rows[index + 1]?.cells.find(item => item.column === cell.column)?.props.get("vMerge")
					const alone = merge !== undefined && (below === undefined || below.attributes.get("val") === "restart")

					add(`C${alone ? mergedLook(cell.props, false) : propsText(cell.props)}`)

					if (merge !== undefined) merged.set(cell.column, cell)
				}

				// Nor does the empty paragraph such a cell holds show anything, whatever its style.
				if (merge !== undefined && merge.attributes.get("val") !== "restart" && holdsNothing(document, cell.node)) {
					out += "{}"
					this.cells?.paragraphs.push((this.parts.compact ?? String)(""))

					continue
				}

				for (let inner = document.firstChildElement(cell.node); inner >= 0; inner = document.nextSiblingElement(inner)) {
					const innerName = document.localName(inner)

					if (innerName === "p") {
						const paragraph = isAttachedCap(document, inner)
							? this.cap(document, inner)
							: this.paragraph(document, inner, capBefore(document, inner))

						out += `{${paragraph}}`
						this.cells?.paragraphs.push((this.parts.compact ?? String)(paragraph))
					} else if (innerName === "tbl") out += `{${this.table(document, inner)}}`
					else if (innerName === "bookmarkStart") this.startPending(document, inner)
					else if (innerName !== "tcPr" && innerName !== "bookmarkEnd" && !SKIPPED.has(innerName))
						add(canonicalElement(document, inner))
				}
			}
		}

		return out
	}

	// Each w:num as what it numbers: its abstract definition's levels (with the num's overrides) as they show.
	private readNumbering(): void {
		const document = this.parts.numbering

		if (document === undefined) return

		const root = document.documentElement()
		const abstracts = new Map<string, Map<string, ListLevel>>()
		const abstractProps = new Map<string, Map<string, Props>>()

		for (let child = document.firstChildElement(root); child >= 0; child = document.nextSiblingElement(child)) {
			if (document.localName(child) !== "abstractNum") continue

			const levels = new Map<string, ListLevel>()
			const props = new Map<string, Props>()

			for (let level = document.firstChildElement(child); level >= 0; level = document.nextSiblingElement(level)) {
				if (document.localName(level) !== "lvl") continue

				const ilvl = document.attribute(level, "w:ilvl") ?? "0"

				levels.set(ilvl, listLevel(document, level))

				for (let inner = document.firstChildElement(level); inner >= 0; inner = document.nextSiblingElement(inner)) {
					if (document.localName(inner) !== "pPr") continue

					const levelPPr: Props = new Map()

					readProps(document, inner, levelPPr, PARAGRAPH_SKIPPED)
					props.set(ilvl, levelPPr)
				}
			}

			abstracts.set(document.attribute(child, "w:abstractNumId") ?? "", levels)
			abstractProps.set(document.attribute(child, "w:abstractNumId") ?? "", props)
		}

		for (let child = document.firstChildElement(root); child >= 0; child = document.nextSiblingElement(child)) {
			if (document.localName(child) !== "num") continue

			let abstractId = ""
			let abstract: Map<string, ListLevel> | undefined
			let abstractLevelProps: Map<string, Props> | undefined
			const restarts = new Map<number, number>()
			// Levels the w:num redefines (w:lvlOverride/w:lvl, §17.9.8): they show in place of the definition's.
			const redefined = new Map<string, ListLevel>()
			const redefinedProps = new Map<string, Props>()

			for (let inner = document.firstChildElement(child); inner >= 0; inner = document.nextSiblingElement(inner)) {
				const local = document.localName(inner)

				if (local === "abstractNumId") {
					abstractId = document.attribute(inner, "w:val") ?? ""
					abstract = abstracts.get(abstractId)
					abstractLevelProps = abstractProps.get(abstractId)
				} else if (local === "lvlOverride") {
					const ilvl = document.attribute(inner, "w:ilvl") ?? "0"

					for (let start = document.firstChildElement(inner); start >= 0; start = document.nextSiblingElement(start)) {
						const name = document.localName(start)

						if (name === "startOverride") {
							restarts.set(Number(ilvl), Number(document.attribute(start, "w:val") ?? "0"))
						} else if (name === "lvl") {
							redefined.set(ilvl, listLevel(document, start))

							const levelPPr = childNamed(document, start, "pPr")
							const props: Props = new Map()

							if (levelPPr >= 0) readProps(document, levelPPr, props, PARAGRAPH_SKIPPED)

							redefinedProps.set(ilvl, props)
						}
					}
				}
			}

			this.levelProps.set(
				document.attribute(child, "w:numId") ?? "",
				redefinedProps.size === 0 ? (abstractLevelProps ?? new Map()) : new Map([...(abstractLevelProps ?? []), ...redefinedProps])
			)

			const defined = Array.from({ length: 9 }, (_unused, level) => redefined.get(String(level)) ?? abstract?.get(String(level)))
			const levels = defined.map((level, ilvl): ShownLevel | undefined => {
				if (level === undefined) return undefined

				// The levels above as this w:num has them.
				const label =
					level.format === "bullet" ? level.label : shownLabel(level.label, k => k > ilvl || defined[k - 1]?.format !== "none")
				const numbers = level.format === "bullet" ? [] : [...label.matchAll(/%([1-9])/gu)].map(match => Number(match[1]) - 1)

				return { text: `${label}|${level.look}`, start: level.start, shown: numbers.filter(shown => shown <= ilvl) }
			})

			this.numbered.set(document.attribute(child, "w:numId") ?? "", {
				abstract: abstractId,
				text: levels.map(level => `[${level?.text ?? ""}]`).join(""),
				levels,
				restarts
			})
		}
	}
}

// A w:num: its definition, how its levels show, and the values it restarts levels at (w:startOverride) by ilvl.
interface NumberedList {
	readonly abstract: string
	readonly text: string
	readonly levels: readonly (ShownLevel | undefined)[]
	readonly restarts: ReadonlyMap<number, number>
}

// A w:lvl: its w:numFmt, its label (w:lvlText), how it shows besides (levelLook) and its start value.
interface ListLevel {
	readonly format: string
	readonly label: string
	readonly look: string
	readonly start: number
}

// A level of a w:num: how it shows, its start value, and the levels, up to its own, its label shows the numbers of (%1 to
// %9; none for a bullet).
interface ShownLevel {
	readonly text: string
	readonly start: number
	readonly shown: readonly number[]
}

function listLevel(document: XmlDocument, level: number): ListLevel {
	const value = (local: string): string => document.attribute(childNamed(document, level, local), "w:val") ?? ""
	const format = document.attribute(levelNumberFormat(document, level), "w:val") ?? "decimal"

	return { format, label: value("lvlText"), look: levelLook(document, level, format), start: Number(value("start")) }
}

// What a note's text begins with that is not its text, as the translator writes it first: its number (or its custom mark)
// and a space, wherever a tracked change holds them. `marks`: the element that is or holds it, or those a custom mark
// formatted in parts is split over; `cut`: the characters of each that are the custom mark (and the space typed in one with
// it); `space`: the text element the space after the mark begins (-1: none does).
export interface NoteLead {
	readonly document: XmlDocument
	readonly marks: readonly number[]
	readonly cut: readonly [from: number, to: number]
	readonly space: number
}

// The text of an element of the note `lead` was read from, without what is not the note's.
export function withoutLead(lead: NoteLead, element: number, text: string): string {
	if (lead.marks.includes(element)) return text.slice(0, lead.cut[0]) + text.slice(lead.cut[1])

	return element === lead.space ? text.slice(1) : text
}

const SYMBOLS = /^[^\p{L}\p{N}\s]+$/u

// Whether a run looks as a note's reference and mark do.
function isMark(document: XmlDocument, run: number, chains: StyleChains): boolean {
	const rPr = childNamed(document, run, "rPr")

	if (rPr < 0) return false

	const align = childNamed(document, rPr, "vertAlign")
	const style = childNamed(document, rPr, "rStyle")

	return (
		(align >= 0 && document.attribute(align, "w:val") === "superscript") ||
		(style >= 0 && chains.notesReference(document.attribute(style, "w:val")))
	)
}

// `block`: the note's first. `label`: the custom mark its reference has; `former`: the one it had before the edit (undefined:
// none, as a new note; null: not known). The translator writes the mark in the note's first paragraph outside tables; an
// edit may have put empty ones before that one.
export function noteLead(
	document: XmlDocument,
	block: number,
	label: string | undefined,
	former: string | null | undefined,
	chains: StyleChains
): NoteLead | undefined {
	const found: { readonly element: number; readonly run: number; readonly inserted: boolean }[] = []
	const walk = (node: number, inserted: boolean): void => {
		for (let at = document.firstChildElement(node); at >= 0; at = document.nextSiblingElement(at)) {
			const local = document.localName(at)

			if (local === "r" || local === "ins" || local === "del") walk(at, inserted || local === "ins")
			else if (local !== "rPr" && local !== "pPr" && !SKIPPED.has(local)) found.push({ element: at, run: node, inserted })
		}
	}
	let paragraphs = 0

	for (let at = block; at >= 0 && found.length === 0; at = document.nextSiblingElement(at)) {
		if (document.localName(at) !== "p") continue

		paragraphs++
		walk(at, false)
	}

	const textAt = (index: number): string | undefined => {
		const element = found[index]?.element ?? -1
		const local = element < 0 ? undefined : document.localName(element)

		return local === "t" || local === "delText" ? document.textContent(element) : undefined
	}
	const lead = (index: number, from: number, to: number, spaced: boolean, last = index): NoteLead => ({
		document,
		marks: found.slice(index, last + 1).map(({ element }) => element),
		cut: [from, to],
		space: spaced && textAt(last + 1)?.startsWith(" ") === true ? (found[last + 1]?.element ?? -1) : -1
	})
	// The last of the elements from the first (its text `joined`) that together are the custom mark `whole`, each run
	// looking as one; 0 for none.
	const markEnd = (joined: string, whole: string): number => {
		for (let last = 1; joined.length < whole.length; last++) {
			const next = textAt(last)

			if (next === undefined || next === "" || !isMark(document, found[last]?.run ?? -1, chains)) return 0

			joined += next

			if (joined === whole) return last
		}

		return 0
	}
	const first = found[0]

	if (first === undefined) return undefined

	const local = document.localName(first.element)

	if (local === "footnoteRef" || local === "endnoteRef") return lead(0, 0, 0, true)

	const text = textAt(0)

	if (label === undefined || text === undefined || text === "") return undefined

	const mark = isMark(document, first.run, chains)

	if (mark || paragraphs === 1) {
		if (text === label) return lead(0, 0, label.length, true)
		if (text.startsWith(`${label} `)) return lead(0, 0, label.length + 1, false)
	}

	if (mark) {
		for (const whole of [label, former]) {
			if (typeof whole !== "string") continue

			const last = markEnd(text, whole)

			// The former one as below: before its space alone.
			if (last > 0 && (whole === label || textAt(last + 1)?.startsWith(" ") === true)) return lead(0, 0, whole.length, true, last)
		}

		// The mark as it was before the edit changed the reference's: ODF keeps one for both. Other text put in its place is
		// the note's. Not known, it is told by its look: symbols or one character.
		const was =
			text === former ||
			(typeof former !== "string" && label.includes(text)) ||
			(former === null && (SYMBOLS.test(text) || [...text].length === 1))

		if (was && textAt(1)?.startsWith(" ") === true) return lead(0, 0, text.length, true)
		// Text typed beside the mark is the note's; a mark of letters may be part of a word, and is left in it.
		if (text.startsWith(label) && /[^\p{L}\p{N}]/u.test(label)) return lead(0, 0, label.length, false)
		if (text.endsWith(label) && SYMBOLS.test(label)) return lead(0, text.length - label.length, text.length, false)
	}

	// Text inserted before the mark with changes tracked.
	const own = first.inserted ? found.findIndex(item => !item.inserted) : -1

	return own > 0 && textAt(own) === label && isMark(document, found[own]?.run ?? -1, chains)
		? lead(own, 0, label.length, false)
		: undefined
}

// The custom marks of the notes a document refers to, by kind and id ("footnote:1").
export function customMarks(document: XmlDocument): ReadonlyMap<string, string> {
	const marks = new Map<string, string>()
	const walk = (node: number): void => {
		for (let child = document.firstChildElement(node); child >= 0; child = document.nextSiblingElement(child)) {
			const local = document.localName(child)

			if (local !== "footnoteReference" && local !== "endnoteReference") walk(child)
			else if (document.attribute(child, "w:customMarkFollows") === "1") {
				const mark = customMarkOf(document, node, child)?.text

				if (mark !== undefined)
					marks.set(`${local === "footnoteReference" ? "footnote" : "endnote"}:${document.attribute(child, "w:id") ?? ""}`, mark)
			}
		}
	}

	walk(document.documentElement())

	return marks
}

// A custom mark (w:customMarkFollows) of the note reference `reference` in `run`: the text after it in its run, else the
// next run's when that holds text only (its text and tabs, as LibreOffice reads them); undefined for none. `run`: the run it
// is the rest of (the reference's own), or the whole of.
export function customMarkOf(
	document: XmlDocument,
	run: number,
	reference: number
): { readonly text: string; readonly run: number } | undefined {
	const own = markText(document, document.nextSiblingElement(reference))

	if (own !== undefined && own !== "") return { text: own, run }

	const next = document.nextSiblingElement(run)
	const text = next >= 0 && document.localName(next) === "r" ? markText(document, document.firstChildElement(next)) : undefined

	return text === undefined || text === "" ? undefined : { text, run: next }
}

// The text and tabs of a run's children from `first`; undefined when anything else is among them.
function markText(document: XmlDocument, first: number): string | undefined {
	let out = ""

	for (let at = first; at >= 0; at = document.nextSiblingElement(at)) {
		const local = document.localName(at)

		if (local === "t" || local === "delText") out += document.textContent(at)
		else if (local === "tab") out += "\t"
		else if (local !== "rPr") return undefined
	}

	return out
}

// The empty paragraph a translation adds after a table to end a section: no paragraph of the source.
export function sectionCarrier(document: XmlDocument, paragraph: number): boolean {
	const pPr = document.firstChildElement(paragraph)

	return (
		pPr >= 0 &&
		document.localName(pPr) === "pPr" &&
		document.nextSiblingElement(pPr) < 0 &&
		document.localName(document.firstChildElement(pPr)) === "sectPr" &&
		document.nextSiblingElement(document.firstChildElement(pPr)) < 0
	)
}

// Whether it is one no element is written for: the translation adds it again after a table.
export function unwrittenCarrier(document: XmlDocument, paragraph: number): boolean {
	if (!sectionCarrier(document, paragraph)) return false

	let before = ""

	for (let at = document.firstChildElement(document.parent(paragraph)); at >= 0 && at !== paragraph; at = document.nextSiblingElement(at))
		if (!document.localName(at).startsWith("bookmark")) before = document.localName(at)

	return before === "tbl"
}

// The first child element of `node` named `local`, or -1.
export function childNamed(document: XmlDocument, node: number, local: string): number {
	for (let child = document.firstChildElement(node); child >= 0; child = document.nextSiblingElement(child)) {
		if (document.localName(child) === local) return child
	}

	return -1
}

export function descendant(document: XmlDocument, node: number, local: string): number {
	for (let child = document.firstChildElement(node); child >= 0; child = document.nextSiblingElement(child)) {
		if (document.localName(child) === local) return child

		const found = descendant(document, child, local)

		if (found >= 0) return found
	}

	return -1
}

// pictureOutline of none.
const NO_OUTLINE = JSON.stringify("none")

// An inline picture as what it shows: its size, its picture (by the entry it reads), crop, alternative text and what
// its shape properties add to place and plain geometry.
function inlinePicture(document: XmlDocument, drawing: number, target: (id: string) => string): string | undefined {
	const inline = descendant(document, drawing, "inline")
	const data = inline < 0 ? -1 : descendant(document, inline, "graphicData")

	if (data < 0 || document.attribute(data, "uri") !== "http://schemas.openxmlformats.org/drawingml/2006/picture") return undefined

	const extent = descendant(document, inline, "extent")
	const docPr = descendant(document, inline, "docPr")
	const blip = descendant(document, data, "blip")
	const crop = descendant(document, data, "srcRect")
	const spPr = descendant(document, data, "spPr")
	const shape: string[] = []

	for (let child = spPr < 0 ? -1 : document.firstChildElement(spPr); child >= 0; child = document.nextSiblingElement(child)) {
		const local = document.localName(child)

		if (local === "xfrm") {
			for (const name of ["rot", "flipH", "flipV"]) {
				if ((document.attribute(child, name) ?? "0") !== "0") shape.push(`${name}=${document.attribute(child, name) ?? ""}`)
			}
		} else if (!(local === "prstGeom" && document.attribute(child, "prst") === "rect")) {
			const element = (local === "ln" ? pictureOutline(document, spPr) : undefined) ?? canonicalElement(document, child)

			// No outline or fill reads as none stated.
			if (element !== NO_OUTLINE && element !== "<noFill>") shape.push(element)
		}
	}

	const cropped = crop < 0 ? "" : canonicalElement(document, crop)

	return `picture ${JSON.stringify([
		document.attribute(extent, "cx"),
		document.attribute(extent, "cy"),
		blip < 0 ? null : target(document.attribute(blip, "r:embed") ?? ""),
		blipEffects(document, blip),
		cropped === "<srcRect>" ? "" : cropped,
		docPr < 0 ? "" : (document.attribute(docPr, "descr") ?? ""),
		shape
	])}`
}

// Run properties ODF states of text but has no form to take off: text a paragraph's style gives one has it. Those that hold
// several (faces, languages of scripts) go by each.
const STAYING = ["rFonts", "lang", "sz", "szCs"]
const PARTED: ReadonlySet<string> = new Set(["rFonts", "lang"])

// What of a paragraph mark's own such properties some text of it shows none of (`note`, for each text with what it shows).
export class LackedMark {
	private readonly lacked = new Set<string>()
	private readonly mark: Props

	private constructor(mark: Props) {
		this.mark = mark
	}

	static of(mark: Props): LackedMark | undefined {
		return STAYING.some(local => mark.has(local)) ? new LackedMark(mark) : undefined
	}

	note(shown: Props): void {
		for (const local of STAYING) {
			const value = this.mark.get(local)

			if (value === undefined) continue

			const has = shown.get(local)

			if (!PARTED.has(local)) {
				if (has === undefined) this.lacked.add(local)

				continue
			}

			for (const name of value.attributes.keys()) if (has?.attributes.has(name) !== true) this.lacked.add(`${local} ${name}`)
		}
	}

	// The mark's properties without those: a file holds them for the mark alone nowhere.
	get held(): Props {
		if (this.lacked.size === 0) return this.mark

		const out: Props = new Map()

		for (const [local, value] of this.mark) {
			if (this.lacked.has(local)) continue

			const attributes = PARTED.has(local)
				? new Map([...value.attributes].filter(([name]) => !this.lacked.has(`${local} ${name}`)))
				: value.attributes

			if (attributes.size === value.attributes.size) out.set(local, value)
			else if (attributes.size > 0) out.set(local, { ...value, attributes })
		}

		return out
	}
}

export function mergeRuns(base: Props, over: Props): Props {
	if (over.size === 0) return base

	const out: Props = new Map(base)

	mergeRun(out, over)

	return out
}

// A level as it shows but for its label: format, start, label alignment and following, indents, a bullet's face and size.
function levelLook(document: XmlDocument, level: number, format: string): string {
	const values = new Map<string, string>()
	let indent = ""
	let tab = ""
	let font = ""
	let size = ""

	for (let child = document.firstChildElement(level); child >= 0; child = document.nextSiblingElement(child)) {
		const local = document.localName(child)

		if (local === "start" || local === "suff" || local === "lvlJc" || local === "lvlRestart") {
			values.set(local, document.attribute(child, "w:val") ?? "")
		} else if (local === "pPr") {
			const props: Props = new Map()

			readProps(document, child, props)

			const ind = props.get("ind")

			if (ind !== undefined) indent = `${ind.attributes.get("left") ?? "0"}/${ind.attributes.get("firstLine") ?? "0"}`

			const tabs = props.get("tabs")
			const position = tabs === undefined ? undefined : /<tab pos="(-?\d+)" val="num">/u.exec(tabs.children)

			if (position !== undefined && position !== null) tab = position[1] ?? ""
		} else if (local === "rPr") {
			const props: Props = new Map()

			readProps(document, child, props)
			font = props.get("rFonts")?.attributes.get("ascii") ?? ""
			size = props.get("sz")?.attributes.get("val") ?? ""
		}
	}

	return `${format}|${values.get("start") ?? "0"}|${values.get("suff") ?? "tab"}|${values.get("lvlJc") ?? "left"}|${indent}|${tab}|${format === "bullet" ? font : ""}|${size}`
}

function sectionOf(document: XmlDocument, paragraph: number): number {
	for (let child = document.firstChildElement(paragraph); child >= 0; child = document.nextSiblingElement(child)) {
		if (document.localName(child) !== "pPr") continue

		for (let property = document.firstChildElement(child); property >= 0; property = document.nextSiblingElement(property)) {
			if (document.localName(property) === "sectPr") return property
		}
	}

	return -1
}
