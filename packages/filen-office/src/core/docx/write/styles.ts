import { XmlEditor, decodeUtf8, encodeUtf8, escapeAttribute, parseXml, type XmlDocument } from "../../xml/index"
import type { DocxStyleDefinition } from "../edit/commands/styles"
import { builtInStyleType } from "../edit/formats"
import type { DocxStyleChange, DocxStyleChanges } from "../edit/styleChanges"
import type { DocxStyles } from "../styles/index"
import type { SpacingOverride } from "../styles/styles"
import { Ns } from "../model/namespaces"
import { partReader, type PartReader } from "../model/reader"
import { Names, Out, freshContainer, spliceChildren } from "./markup"
import { PARAGRAPH_PROPERTIES, RUN_PROPERTIES } from "./order.generated"
import { W_NAMESPACE } from "./story"

// A built-in style commands add: w:pPr and w:rPr content (prefix "w:" replaced by the part's own), its
// w:uiPriority and the flags Word gives it. Paragraph styles are based on the document's default paragraph
// style (w:next it too unless `ownNext`), character styles on its default character style.
interface Definition {
	readonly priority: number
	readonly pPr: string
	readonly rPr: string
	readonly qFormat: boolean
	readonly hidden?: boolean
	readonly ownNext?: boolean
	// w:unhideWhenUsed on a style that is not quick-format (default true).
	readonly unhide?: boolean
}

// Twips of text a US Letter page with 1" margins holds: the width Header and Footer tabs fall back to.
const LETTER_TEXT_WIDTH = 9360

// The values are Word's built-in defaults (current Office theme) as observed in documents Word 16 wrote, in the
// public test corpus (corpus/manifest.json): the paragraph styles from SHA-256
// 599533082406a29a6238b5a1799c5395d884a8506feafd455fe91d4554218b62, the comment styles from
// c27159ed00e2bcaf3d15f4ff3b3df2db55e8590869aad93303984fb652d1ce86, Placeholder Text from
// 122f53311702e32affbc0ec99ced129990e6728a9b4b6df30f5684f73a20247f, table of figures from
// 0926dc45f45b7c427b8be7f7eb08956e1b9c793b394a4730f340f2bcdcb91bdd; no third-party code is copied.
const DEFINITIONS: Readonly<Record<string, Definition>> = {
	title: {
		priority: 10,
		pPr: '<w:spacing w:after="80" w:line="240" w:lineRule="auto"/><w:contextualSpacing/>',
		rPr: '<w:rFonts w:asciiTheme="majorHAnsi" w:eastAsiaTheme="majorEastAsia" w:hAnsiTheme="majorHAnsi" w:cstheme="majorBidi"/><w:spacing w:val="-10"/><w:kern w:val="28"/><w:sz w:val="56"/><w:szCs w:val="56"/>',
		qFormat: true
	},
	subtitle: {
		priority: 11,
		pPr: '<w:numPr><w:ilvl w:val="1"/></w:numPr>',
		rPr: '<w:rFonts w:eastAsiaTheme="majorEastAsia" w:cstheme="majorBidi"/><w:color w:val="595959" w:themeColor="text1" w:themeTint="A6"/><w:spacing w:val="15"/><w:sz w:val="28"/><w:szCs w:val="28"/>',
		qFormat: true
	},
	quote: {
		priority: 29,
		pPr: '<w:spacing w:before="160"/><w:jc w:val="center"/>',
		rPr: '<w:i/><w:iCs/><w:color w:val="404040" w:themeColor="text1" w:themeTint="BF"/>',
		qFormat: true
	},
	"heading 1": heading(0, '<w:spacing w:before="360" w:after="80"/>', "major", "", "0F4761", 40),
	"heading 2": heading(1, '<w:spacing w:before="160" w:after="80"/>', "major", "", "0F4761", 32),
	"heading 3": heading(2, '<w:spacing w:before="160" w:after="80"/>', "", "", "0F4761", 28),
	"heading 4": heading(3, '<w:spacing w:before="80" w:after="40"/>', "", "<w:i/><w:iCs/>", "0F4761", 0),
	"heading 5": heading(4, '<w:spacing w:before="80" w:after="40"/>', "", "", "0F4761", 0),
	"heading 6": heading(5, '<w:spacing w:before="40" w:after="0"/>', "", "<w:i/><w:iCs/>", "595959", 0),
	"heading 7": heading(6, '<w:spacing w:before="40" w:after="0"/>', "", "", "595959", 0),
	"heading 8": heading(7, '<w:spacing w:after="0"/>', "", "<w:i/><w:iCs/>", "272727", 0),
	"heading 9": heading(8, '<w:spacing w:after="0"/>', "", "", "272727", 0),
	"annotation text": {
		priority: 99,
		pPr: '<w:spacing w:line="240" w:lineRule="auto"/>',
		rPr: '<w:sz w:val="20"/><w:szCs w:val="20"/>',
		qFormat: false,
		ownNext: true
	},
	"annotation reference": { priority: 99, pPr: "", rPr: '<w:sz w:val="16"/><w:szCs w:val="16"/>', qFormat: false, hidden: true },
	"Placeholder Text": { priority: 99, pPr: "", rPr: '<w:color w:val="666666"/>', qFormat: false, hidden: true, unhide: false },
	// What bullets and numbering give a Normal paragraph (no w:next: the next item keeps it).
	"List Paragraph": { priority: 34, pPr: '<w:ind w:left="720"/><w:contextualSpacing/>', rPr: "", qFormat: true, ownNext: true },
	"table of figures": { priority: 99, pPr: '<w:spacing w:after="0"/>', rPr: "", qFormat: false, hidden: true },
	// Insert Caption's paragraphs: 9 points, italic, the theme's second text colour.
	caption: {
		priority: 35,
		pPr: '<w:spacing w:after="200" w:line="240" w:lineRule="auto"/>',
		rPr: '<w:i/><w:iCs/><w:color w:val="0E2841" w:themeColor="text2"/><w:sz w:val="18"/><w:szCs w:val="18"/>',
		qFormat: true
	},
	// What Word gives a link it inserts (the current Office theme's hyperlink colour; the theme colour rules).
	Hyperlink: { priority: 99, pPr: "", rPr: '<w:color w:val="467886" w:themeColor="hyperlink"/><w:u w:val="single"/>', qFormat: false },
	header: headerFooter(LETTER_TEXT_WIDTH),
	footer: headerFooter(LETTER_TEXT_WIDTH),
	"footnote text": noteText(),
	"endnote text": noteText(),
	"footnote reference": noteReference(),
	"endnote reference": noteReference(),
	...Object.fromEntries(
		[1, 2, 3, 4, 5, 6, 7, 8, 9].map(level => [
			`toc ${String(level)}`,
			{
				priority: 39,
				pPr: `<w:spacing w:after="100"/>${level > 1 ? `<w:ind w:left="${String(220 * (level - 1))}"/>` : ""}`,
				rPr: "",
				qFormat: false
			}
		])
	)
}

// Header and footer, notes' text and number marks: as Word 16 defines them in docx4j__loadAndSave.docx (SHA-256
// 122f53311702e32affbc0ec99ced129990e6728a9b4b6df30f5684f73a20247f). Header and footer have a centre tab at half
// and a right tab at the whole text width of the section their story is made for (4513/9026 on A4 with 1"
// margins in Word-saved files), a US Letter page's with 1" margins without one.
function headerFooter(width: number): Definition {
	return {
		priority: 99,
		pPr: `<w:tabs><w:tab w:val="center" w:pos="${String(Math.round(width / 2))}"/><w:tab w:val="right" w:pos="${String(width)}"/></w:tabs><w:spacing w:after="0" w:line="240" w:lineRule="auto"/>`,
		rPr: "",
		qFormat: false,
		ownNext: true
	}
}

function noteText(): Definition {
	return {
		priority: 99,
		pPr: '<w:spacing w:after="0" w:line="240" w:lineRule="auto"/>',
		rPr: '<w:sz w:val="20"/><w:szCs w:val="20"/>',
		qFormat: false,
		hidden: true,
		ownNext: true
	}
}

function noteReference(): Definition {
	return { priority: 99, pPr: "", rPr: '<w:vertAlign w:val="superscript"/>', qFormat: false, hidden: true }
}

function heading(level: number, spacing: string, fonts: "major" | "", toggles: string, color: string, size: number): Definition {
	const theme =
		color === "0F4761"
			? 'w:themeColor="accent1" w:themeShade="BF"'
			: color === "595959"
				? 'w:themeColor="text1" w:themeTint="A6"'
				: 'w:themeColor="text1" w:themeTint="D8"'
	const rFonts =
		fonts === "major"
			? '<w:rFonts w:asciiTheme="majorHAnsi" w:eastAsiaTheme="majorEastAsia" w:hAnsiTheme="majorHAnsi" w:cstheme="majorBidi"/>'
			: '<w:rFonts w:eastAsiaTheme="majorEastAsia" w:cstheme="majorBidi"/>'

	return {
		priority: 9,
		pPr: `<w:keepNext/><w:keepLines/>${spacing}<w:outlineLvl w:val="${level}"/>`,
		rPr: `${rFonts}${toggles}<w:color w:val="${color}" ${theme}/>${size > 0 ? `<w:sz w:val="${size}"/><w:szCs w:val="${size}"/>` : ""}`,
		qFormat: true
	}
}

export function hasStyleDefinition(name: string): boolean {
	return name in DEFINITIONS
}

function withPrefix(markup: string, names: Names): string {
	return names.w === "w"
		? markup
		: markup.replace(/(<\/?)w:/g, `$1${names.w === "" ? "" : `${names.w}:`}`).replace(/ w:/g, names.w === "" ? " " : ` ${names.w}:`)
}

// Built-in styles whose definition depends on the text width of the section they were added for.
const SIZED: Readonly<Record<string, (width: number) => Definition>> = { header: headerFooter, footer: headerFooter }

// The w:style element for a built-in style content uses, based on the document's default style of its type
// (`based`: their ids); `width`: the twips of text width a style that depends on it is defined for.
export function styleDefinition(
	names: Names,
	id: string,
	name: string,
	based: { readonly paragraph: string | undefined; readonly character: string | undefined },
	width?: number
): string {
	const definition = (width === undefined ? undefined : SIZED[name]?.(width)) ?? DEFINITIONS[name]

	if (definition === undefined) throw new RangeError(`No definition for ${name}`)

	const type = builtInStyleType(name)
	const { priority, pPr, rPr, qFormat, hidden, ownNext, unhide } = definition
	const basedOn = type === "paragraph" ? based.paragraph : based.character
	const pPrMarkup = type === "paragraph" && pPr !== "" ? `<${names.el("pPr")}>${withPrefix(pPr, names)}</${names.el("pPr")}>` : ""

	return (
		`<${names.el("style")} ${names.attr("type")}="${type}" ${names.attr("styleId")}="${escapeAttribute(id)}">${names.val("name", name)}` +
		(basedOn === undefined ? "" : names.val("basedOn", basedOn)) +
		(type === "paragraph" && based.paragraph !== undefined && ownNext !== true ? names.val("next", based.paragraph) : "") +
		names.val("uiPriority", String(priority)) +
		(hidden === true ? names.empty("semiHidden") : "") +
		(qFormat ? names.empty("qFormat") : unhide === false ? "" : names.empty("unhideWhenUsed")) +
		`${pPrMarkup}<${names.el("rPr")}>${withPrefix(rPr, names)}</${names.el("rPr")}></${names.el("style")}>`
	)
}

// A styles part holding only the definitions of built-in styles `missing` (style id -> name), based on the default
// styles of `styles`: what each looks like before a command adds it.
export function builtInDefinitions(styles: DocxStyles, missing: ReadonlyMap<string, string>): Uint8Array {
	const names = new Names("w", "")
	const based = { paragraph: styles.defaultOf("paragraph")?.id, character: styles.defaultOf("character")?.id }
	let markup = ""

	for (const [id, name] of missing) markup += styleDefinition(names, id, name, based)

	return encodeUtf8(`<w:styles xmlns:w="${W_NAMESPACE}">${markup}</w:styles>`)
}

export const STYLES_CONTENT_TYPE = "application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"

// styles.xml with the definitions of `missing` (style id -> built-in name) appended after the last style and the
// style definitions edits created or changed (`changes`), or a new part holding only them; `widths`: the text
// width (twips) a style that depends on it was added for, by id. Null when there is nothing to write.
export function stylesWithDefinitions(
	document: XmlDocument | undefined,
	styles: DocxStyles,
	missing: ReadonlyMap<string, string>,
	widths?: ReadonlyMap<string, number>,
	changes?: DocxStyleChanges
): Uint8Array | null {
	const changed = changes === undefined ? [] : Object.entries(changes)

	if (missing.size === 0 && changed.length === 0) return null

	const based = { paragraph: styles.defaultOf("paragraph")?.id, character: styles.defaultOf("character")?.id }
	const above: OverrideAbove = (id, property) => overrideAbove(styles, changes, id, property)
	const created = (names: Names): string =>
		changed
			.filter(([, change]) => change.created)
			.map(([id, change]) => createdDefinition(names, id, change, above))
			.join("")
	// A built-in style a command added that an edit changed since: its definition as changed.
	const builtIn = (names: Names, id: string, name: string): string => {
		const markup = styleDefinition(names, id, name, based, widths?.get(id))
		const change = changes?.[id]

		return change === undefined || change.created ? markup : changedMarkup(names, markup, id, change, above)
	}
	const added = (names: Names): string => [...missing].map(([id, name]) => builtIn(names, id, name)).join("") + created(names)

	if (document === undefined) {
		return encodeUtf8(
			`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\r\n<w:styles xmlns:w="${W_NAMESPACE}">${added(new Names("w", ""))}</w:styles>`
		)
	}

	const reader = partReader(document)
	const root = document.documentElement()
	const names = new Names(reader.namespaces.prefixFor(root, W_NAMESPACE) ?? "", "")
	const editor = new XmlEditor(document)
	const modified = new Map(changed.filter(([, change]) => !change.created))

	if (modified.size > 0) {
		// The first definition of an id is the one in effect (DocxStyles).
		const seen = new Set<string>()

		for (let child = document.firstChildElement(root); child >= 0; child = document.nextSiblingElement(child)) {
			if (!reader.is(child, Ns.W, "style")) continue

			const id = wordAttr(reader, child, "styleId")
			const change = id === undefined || seen.has(id) ? undefined : modified.get(id)

			if (id !== undefined) seen.add(id)
			if (id !== undefined && change !== undefined) editor.replace(child, modifiedDefinition(reader, names, child, id, change, above))
		}
	}

	const appended = added(names)

	if (appended !== "") editor.append(root, appended)

	return editor.serialize()
}

// ---- edited definitions ------------------------------------------------------------------------------------

// CT_Style (ECMA-376 Part 1 §17.7.4.17).
const STYLE_CHILDREN: readonly string[] = [
	"name",
	"aliases",
	"basedOn",
	"next",
	"link",
	"autoRedefine",
	"hidden",
	"uiPriority",
	"semiHidden",
	"unhideWhenUsed",
	"qFormat",
	"locked",
	"personal",
	"personalCompose",
	"personalReply",
	"rsid",
	"pPr",
	"rPr",
	"tblPr",
	"trPr",
	"tcPr",
	"tblStylePr"
]

// A WordprocessingML attribute: qualified, or unqualified in a part that binds the namespace as its default.
function wordAttr(reader: PartReader, node: number, local: string): string | undefined {
	return reader.attr(node, Ns.W, local) ?? reader.attr(node, Ns.None, local)
}

type Attributes = readonly (readonly [string, string | null | undefined])[]

// An element's attributes as written (WordprocessingML ones), by local name.
function attributesOf(reader: PartReader, node: number, locals: readonly string[]): Map<string, string> {
	const out = new Map<string, string>()

	if (node < 0) return out

	for (const local of locals) {
		const value = wordAttr(reader, node, local)

		if (value !== undefined) out.set(local, value)
	}

	return out
}

const FONT_ATTRIBUTES = ["ascii", "hAnsi", "eastAsia", "cs", "hint", "asciiTheme", "hAnsiTheme", "eastAsiaTheme", "cstheme"]
const SPACING_ATTRIBUTES = ["before", "beforeLines", "beforeAutospacing", "after", "afterLines", "afterAutospacing", "line", "lineRule"]

function element(names: Names, local: string, attributes: ReadonlyMap<string, string>): string {
	return attributes.size === 0 ? "" : names.empty(local, [...attributes] as Attributes)
}

// A toggle property (§17.7.3): on, explicitly off (over a style it is based on that turns it on), or none.
function toggle(names: Names, local: string, value: boolean | null): string {
	return value === null ? "" : value ? names.empty(local) : names.val(local, "0")
}

// The w:rPr children a definition sets ("" takes one out), from the element as written (`rPr`, -1 for none).
function runChanges(reader: PartReader | undefined, rPr: number, names: Names, definition: DocxStyleDefinition): Map<string, string> {
	const changes = new Map<string, string>()
	const child = (local: string): number => (reader === undefined || rPr < 0 ? -1 : reader.child(rPr, Ns.W, local))

	if (definition.font !== undefined) {
		const fonts = reader === undefined ? new Map<string, string>() : attributesOf(reader, child("rFonts"), FONT_ATTRIBUTES)

		// The Latin slots (Word's Modify Style font): a theme font there would win over the name.
		for (const local of ["ascii", "hAnsi", "asciiTheme", "hAnsiTheme"]) fonts.delete(local)

		if (definition.font !== null) {
			fonts.set("ascii", definition.font)
			fonts.set("hAnsi", definition.font)
		}

		changes.set("rFonts", element(names, "rFonts", fonts))
	}

	if (definition.bold !== undefined) {
		changes.set("b", toggle(names, "b", definition.bold))
		changes.set("bCs", toggle(names, "bCs", definition.bold))
	}

	if (definition.italic !== undefined) {
		changes.set("i", toggle(names, "i", definition.italic))
		changes.set("iCs", toggle(names, "iCs", definition.italic))
	}

	if (definition.strike !== undefined) {
		changes.set("strike", toggle(names, "strike", definition.strike))

		// One of strikethrough and double strikethrough (§17.3.2.9).
		if (definition.strike === true) changes.set("dstrike", "")
	}

	if (definition.color !== undefined) changes.set("color", definition.color === null ? "" : names.val("color", definition.color))

	if (definition.size !== undefined) {
		const size = definition.size === null ? "" : String(definition.size)

		changes.set("sz", size === "" ? "" : names.val("sz", size))
		changes.set("szCs", size === "" ? "" : names.val("szCs", size))
	}

	if (definition.underline !== undefined)
		changes.set("u", definition.underline === null ? "" : names.val("u", definition.underline ? "single" : "none"))

	return changes
}

const JC = { start: "left", center: "center", end: "right", justify: "both" } as const

// Whether the styles style `id` is based on, the document defaults or a table style space with `property`, which would
// win over the style's own amount in twips.
type OverrideAbove = (id: string, property: SpacingOverride) => boolean

// OverrideAbove over the file's styles as `changes` redefine them. A style neither defines is a built-in one being added,
// based on the default paragraph style.
function overrideAbove(styles: DocxStyles, changes: DocxStyleChanges | undefined, id: string, property: SpacingOverride): boolean {
	const key = property === "beforeLines" || property === "beforeAutospacing" ? "spaceBefore" : "spaceAfter"
	const seen = new Set<string>()
	const baseOf = (of: string): string | undefined => {
		const style = styles.byId(of)
		const base = changes?.[of]?.definition.basedOn

		if (base !== undefined) return base ?? undefined

		return style === undefined ? styles.defaultOf("paragraph")?.id : style.basedOn
	}

	for (let base = baseOf(id); base !== undefined && !seen.has(base); base = baseOf(base)) {
		seen.add(base)

		const set = changes?.[base]?.definition[key]

		// Set in twips, both are off.
		if (typeof set === "number") return false

		const value = set === null ? undefined : styles.byId(base)?.paragraph.spacing?.[property]

		if (value !== undefined) return Boolean(value)
	}

	return Boolean(styles.defaultParagraph.spacing?.[property]) || styles.tableStylesSpace(property)
}

// The w:pPr children a definition of style `id` sets.
function paragraphChanges(
	reader: PartReader | undefined,
	pPr: number,
	names: Names,
	id: string,
	definition: DocxStyleDefinition,
	above: OverrideAbove
): Map<string, string> {
	const changes = new Map<string, string>()

	if (definition.align !== undefined) changes.set("jc", definition.align === null ? "" : names.val("jc", JC[definition.align]))

	const { spaceBefore, spaceAfter, lineSpacing } = definition

	if (spaceBefore !== undefined || spaceAfter !== undefined || lineSpacing !== undefined) {
		const spacing =
			reader === undefined || pPr < 0
				? new Map<string, string>()
				: attributesOf(reader, reader.child(pPr, Ns.W, "spacing"), SPACING_ATTRIBUTES)
		const edge = (side: "before" | "after", value: number | null | undefined): void => {
			if (value === undefined) return

			// Lines and auto spacing win over twips (§17.3.1.33): a set value replaces them, and turns off those from
			// a base style (MS-OI29500 §2.1.60).
			const overrides = [`${side}Lines`, `${side}Autospacing`] as const

			for (const local of [side, ...overrides]) spacing.delete(local)

			if (value === null) return

			spacing.set(side, String(value))

			for (const local of overrides) if (above(id, local)) spacing.set(local, "0")
		}

		edge("before", spaceBefore)
		edge("after", spaceAfter)

		if (lineSpacing !== undefined) {
			spacing.delete("line")
			spacing.delete("lineRule")

			if (lineSpacing !== null) {
				spacing.set("line", String(lineSpacing.value))
				spacing.set("lineRule", lineSpacing.rule)
			}
		}

		changes.set("spacing", element(names, "spacing", spacing))
	}

	return changes
}

function spliced(reader: PartReader, node: number, changes: ReadonlyMap<string, string>, order: readonly string[]): string {
	const out = new Out()

	spliceChildren(out, reader, node, changes, order)

	return decodeUtf8(out.finish())
}

// A property container (w:pPr, w:rPr) of a style with `changes`: the one written spliced, else a new one.
function container(
	reader: PartReader,
	style: number,
	names: Names,
	local: string,
	changes: Map<string, string>,
	order: readonly string[]
): string {
	const node = reader.child(style, Ns.W, local)

	return node >= 0 ? spliced(reader, node, changes, order) : freshContainer(names, local, changes, order)
}

// A style the file defines, as `change` redefines it: everything else in its w:style stays as written.
function modifiedDefinition(
	reader: PartReader,
	names: Names,
	style: number,
	id: string,
	change: DocxStyleChange,
	above: OverrideAbove
): string {
	const definition = change.definition
	const changes = new Map<string, string>()

	if (definition.name !== undefined) changes.set("name", names.val("name", definition.name))
	if (definition.basedOn !== undefined)
		changes.set("basedOn", definition.basedOn === null ? "" : names.val("basedOn", definition.basedOn))
	if (change.kind === "paragraph" && definition.next !== undefined)
		changes.set("next", definition.next === null ? "" : names.val("next", definition.next))

	const pPr = reader.child(style, Ns.W, "pPr")
	const rPr = reader.child(style, Ns.W, "rPr")
	const paragraph = change.kind === "paragraph" ? paragraphChanges(reader, pPr, names, id, definition, above) : new Map<string, string>()
	const run = runChanges(reader, rPr, names, definition)

	if (paragraph.size > 0) changes.set("pPr", container(reader, style, names, "pPr", paragraph, PARAGRAPH_PROPERTIES))
	if (run.size > 0) changes.set("rPr", container(reader, style, names, "rPr", run, RUN_PROPERTIES))

	return spliced(reader, style, changes, STYLE_CHILDREN)
}

// A w:style written here (`markup`, in `names`' prefix) as `change` redefines it.
function changedMarkup(names: Names, markup: string, id: string, change: DocxStyleChange, above: OverrideAbove): string {
	const declaration = names.w === "" ? `xmlns="${W_NAMESPACE}"` : `xmlns:${names.w}="${W_NAMESPACE}"`
	const document = parseXml(encodeUtf8(`<${names.el("styles")} ${declaration}>${markup}</${names.el("styles")}>`))
	const style = document.firstChildElement(document.documentElement())

	return style < 0 ? markup : modifiedDefinition(partReader(document), names, style, id, change, above)
}

// A style an edit created: a custom quick style (w:customStyle, w:qFormat) with what it defines.
function createdDefinition(names: Names, id: string, change: DocxStyleChange, above: OverrideAbove): string {
	const definition = change.definition
	const paragraph = change.kind === "paragraph"
	const pPr = paragraph
		? freshContainer(names, "pPr", paragraphChanges(undefined, -1, names, id, definition, above), PARAGRAPH_PROPERTIES)
		: ""
	const rPr = freshContainer(names, "rPr", runChanges(undefined, -1, names, definition), RUN_PROPERTIES)

	return (
		`<${names.el("style")} ${names.attr("type")}="${change.kind}" ${names.attr("customStyle")}="1" ${names.attr("styleId")}="${escapeAttribute(id)}">` +
		names.val("name", definition.name ?? id) +
		(definition.basedOn === undefined || definition.basedOn === null ? "" : names.val("basedOn", definition.basedOn)) +
		(paragraph && definition.next !== undefined && definition.next !== null ? names.val("next", definition.next) : "") +
		names.empty("qFormat") +
		`${pPr}${rPr}</${names.el("style")}>`
	)
}
