import { escapeAttribute } from "../xml/index"
import { encodeXstring } from "../xlsx/edit/document"
import { EXTENDED_COLOR, type XlsBorder, type XlsFont, type XlsGlobals, type XlsXf } from "./workbook"

// A BIFF8 workbook's FORMAT, FONT and XF records as a SpreadsheetML styles part (ECMA-376 §18.8). Every XF keeps its
// index as a cellXfs record, so a cell's ixfe is its style index; fills and borders are shared where equal. Colors are
// written as RGB from the workbook's palette.

// Number formats SpreadsheetML has built in with the same id and code in every locale (§18.8.30); any other id a
// FORMAT record defines is written out, at its own id when that is 164 or more, else at a new one. An id below 164
// with no FORMAT record (an East Asian locale's built-in date format) keeps its id, which names the same format.
const BUILT_IN = new Set([0, 1, 2, 3, 4, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 37, 38, 39, 40, 45, 46, 47, 48, 49])
const FIRST_CUSTOM = 164

const PATTERNS = [
	"none",
	"solid",
	"mediumGray",
	"darkGray",
	"lightGray",
	"darkHorizontal",
	"darkVertical",
	"darkDown",
	"darkUp",
	"darkGrid",
	"darkTrellis",
	"lightHorizontal",
	"lightVertical",
	"lightDown",
	"lightUp",
	"lightGrid",
	"lightTrellis",
	"gray125",
	"gray0625"
]

const BORDER_STYLES = [
	"",
	"thin",
	"medium",
	"dashed",
	"dotted",
	"thick",
	"double",
	"hair",
	"mediumDashed",
	"dashDot",
	"mediumDashDot",
	"dashDotDot",
	"mediumDashDotDot",
	"slantDashDot"
]

const HORIZONTAL = ["general", "left", "center", "right", "fill", "justify", "centerContinuous", "distributed"]
const VERTICAL = ["top", "center", "bottom", "justify", "distributed"]
const UNDERLINE: Readonly<Record<number, string>> = { 1: "single", 2: "double", 0x21: "singleAccounting", 0x22: "doubleAccounting" }

function hex(rgb: number): string {
	return `FF${rgb.toString(16).toUpperCase().padStart(6, "0")}`
}

export type ColorMarkup = (icv: number, auto: boolean) => string

// An icv as a <color>: RGB from the palette, or an extended color as given; the automatic color when `auto` (a
// border's), else nothing.
export function colorMarkup(globals: XlsGlobals): ColorMarkup {
	return (icv, auto) => {
		const extended = icv >= EXTENDED_COLOR ? globals.extendedColors[icv - EXTENDED_COLOR] : undefined

		if (extended !== undefined) return `<color ${extended}/>`

		const rgb = globals.color(icv)

		if (rgb !== undefined) return `<color rgb="${hex(rgb)}"/>`

		return auto ? '<color auto="1"/>' : ""
	}
}

export interface XlsStyles {
	readonly xml: string
	// SpreadsheetML's numFmtId for a BIFF ifmt.
	readonly formatId: (ifmt: number) => number
}

export function stylesXml(globals: XlsGlobals): XlsStyles {
	const color = colorMarkup(globals)

	// Number formats.
	const ids = new Map<number, number>()
	let nextId = FIRST_CUSTOM

	for (const ifmt of globals.formats.keys()) if (ifmt >= FIRST_CUSTOM) nextId = Math.max(nextId, ifmt + 1)

	let numFmts = ""
	let numFmtCount = 0

	for (const [ifmt, code] of globals.formats) {
		if (BUILT_IN.has(ifmt)) continue

		const id = ifmt >= FIRST_CUSTOM ? ifmt : nextId++

		ids.set(ifmt, id)
		numFmts += `<numFmt numFmtId="${String(id)}" formatCode="${escapeAttribute(encodeXstring(code))}"/>`
		numFmtCount++
	}

	const formatId = (ifmt: number): number => ids.get(ifmt) ?? (ifmt < FIRST_CUSTOM ? ifmt : 0)

	// Fonts: BIFF8 has no font 4, so an XF's ifnt past 3 is one less here.
	const fonts = globals.fonts.length === 0 ? [defaultFont()] : globals.fonts
	const fontXml = fonts.map(font => fontMarkup(font, color)).join("")

	// Fills: none and gray125 first, as SpreadsheetML reserves them.
	const fills = new Map<string, number>([
		['<fill><patternFill patternType="none"/></fill>', 0],
		['<fill><patternFill patternType="gray125"/></fill>', 1]
	])
	const borders = new Map<string, number>([["<border><left/><right/><top/><bottom/><diagonal/></border>", 0]])
	const index = (table: Map<string, number>, markup: string): number => {
		const known = table.get(markup)

		if (known !== undefined) return known

		table.set(markup, table.size)

		return table.size - 1
	}

	const xfs = globals.xfs
	let cellXfs = ""

	for (const xf of xfs) {
		const fontId = Math.min(globals.fontIndex(xf.font), fonts.length - 1)
		const fillId = index(fills, fillMarkup(xf, color))
		const borderId = index(borders, borderMarkup(xf, color))

		cellXfs +=
			`<xf numFmtId="${String(formatId(xf.format))}" fontId="${String(fontId)}" fillId="${String(fillId)}" ` +
			`borderId="${String(borderId)}" xfId="0" applyNumberFormat="1" applyFont="1" applyFill="1" applyBorder="1" ` +
			`applyAlignment="1" applyProtection="1"${xf.quotePrefix ? ' quotePrefix="1"' : ""}>` +
			alignmentMarkup(xf) +
			protectionMarkup(xf) +
			"</xf>"
	}

	if (xfs.length === 0) cellXfs = '<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>'

	const xml =
		'<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\r\n' +
		'<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
		(numFmtCount > 0 ? `<numFmts count="${String(numFmtCount)}">${numFmts}</numFmts>` : "") +
		`<fonts count="${String(fonts.length)}">${fontXml}</fonts>` +
		`<fills count="${String(fills.size)}">${[...fills.keys()].join("")}</fills>` +
		`<borders count="${String(borders.size)}">${[...borders.keys()].join("")}</borders>` +
		'<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>' +
		`<cellXfs count="${String(Math.max(1, xfs.length))}">${cellXfs}</cellXfs>` +
		'<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>' +
		'<dxfs count="0"/>' +
		"</styleSheet>"

	return { xml, formatId }
}

function defaultFont(): XlsFont {
	return {
		height: 200,
		italic: false,
		strike: false,
		outline: false,
		shadow: false,
		color: 0x7fff,
		bold: false,
		script: 0,
		underline: 0,
		family: 2,
		charset: 0,
		name: "Arial"
	}
}

// A font's properties as the children of a <font> or a rich run's <rPr> (`name` is "name" or "rFont").
export function fontProperties(font: XlsFont, color: ColorMarkup, name: string): string {
	return (
		(font.bold ? "<b/>" : "") +
		(font.italic ? "<i/>" : "") +
		(font.strike ? "<strike/>" : "") +
		(font.outline ? "<outline/>" : "") +
		(font.shadow ? "<shadow/>" : "") +
		(UNDERLINE[font.underline] === undefined
			? ""
			: font.underline === 1
				? "<u/>"
				: `<u val="${UNDERLINE[font.underline] ?? "single"}"/>`) +
		(font.script === 1 ? '<vertAlign val="superscript"/>' : font.script === 2 ? '<vertAlign val="subscript"/>' : "") +
		`<sz val="${String(font.height / 20)}"/>` +
		color(font.color, false) +
		`<${name} val="${escapeAttribute(encodeXstring(font.name))}"/>` +
		(font.family > 0 && font.family < 6 ? `<family val="${String(font.family)}"/>` : "") +
		(font.charset > 0 ? `<charset val="${String(font.charset)}"/>` : "") +
		(font.scheme === 1 ? '<scheme val="major"/>' : font.scheme === 2 ? '<scheme val="minor"/>' : "")
	)
}

function fontMarkup(font: XlsFont, color: ColorMarkup): string {
	return `<font>${fontProperties(font, color, "name")}</font>`
}

function fillMarkup(xf: XlsXf, color: ColorMarkup): string {
	const pattern = PATTERNS[xf.pattern]

	if (pattern === undefined || pattern === "none") return '<fill><patternFill patternType="none"/></fill>'

	const fore = color(xf.fore, false)
	const back = color(xf.back, false)

	if (fore === "" && back === "") return `<fill><patternFill patternType="${pattern}"/></fill>`

	return (
		`<fill><patternFill patternType="${pattern}">` +
		(fore === "" ? "" : fore.replace("<color", "<fgColor")) +
		(back === "" ? "" : back.replace("<color", "<bgColor")) +
		"</patternFill></fill>"
	)
}

function edge(tag: string, border: XlsBorder, color: ColorMarkup): string {
	const style = BORDER_STYLES[border.style] ?? ""

	return style === "" ? `<${tag}/>` : `<${tag} style="${style}">${color(border.color, true)}</${tag}>`
}

function borderMarkup(xf: XlsXf, color: ColorMarkup): string {
	const diagonal = xf.diagonals === 0 ? { style: 0, color: 0 } : xf.diagonal
	const attributes = ((xf.diagonals & 1) !== 0 ? ' diagonalDown="1"' : "") + ((xf.diagonals & 2) !== 0 ? ' diagonalUp="1"' : "")

	return (
		`<border${attributes}>` +
		edge("left", xf.left, color) +
		edge("right", xf.right, color) +
		edge("top", xf.top, color) +
		edge("bottom", xf.bottom, color) +
		edge("diagonal", diagonal, color) +
		"</border>"
	)
}

function alignmentMarkup(xf: XlsXf): string {
	let attributes = ""

	if (xf.horizontal > 0) attributes += ` horizontal="${HORIZONTAL[xf.horizontal] ?? "general"}"`
	if (xf.vertical !== 2) attributes += ` vertical="${VERTICAL[xf.vertical] ?? "bottom"}"`
	if (xf.rotation > 0 && (xf.rotation <= 180 || xf.rotation === 255)) attributes += ` textRotation="${String(xf.rotation)}"`
	if (xf.wrap) attributes += ' wrapText="1"'
	if (xf.indent > 0) attributes += ` indent="${String(xf.indent)}"`
	if (xf.shrink) attributes += ' shrinkToFit="1"'
	if (xf.readingOrder > 0 && xf.readingOrder < 3) attributes += ` readingOrder="${String(xf.readingOrder)}"`

	return attributes === "" ? "" : `<alignment${attributes}/>`
}

function protectionMarkup(xf: XlsXf): string {
	if (xf.locked && !xf.hidden) return ""

	return `<protection${xf.locked ? "" : ' locked="0"'}${xf.hidden ? ' hidden="1"' : ""}/>`
}
