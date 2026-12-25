import {
	Alignment,
	LineRule,
	TabAlignment,
	TabLeader,
	TabStops,
	type Exclusions,
	type ParagraphGeometry,
	type TabStop
} from "../../text/index"
import type { LineSpacingRule } from "../../fonts/index"
import type { DocxSettings } from "../model/settings"
import type { ResolvedBorder, ResolvedParagraphProps, ResolvedSectionProps } from "../props/types"
import { PAGE_MIN_TWIPS } from "../styles/resolve"
import { borderWidth } from "./styles"
import { points, spacingTwips, twips } from "./units"

// Paragraph and page geometry in px from resolved properties.

// A reusable ParagraphGeometry.
export class Geometry implements ParagraphGeometry {
	left = 0
	width = 0
	startIndent = 0
	endIndent = 0
	firstLineIndent = 0
	rtl = false
	alignment: Alignment = Alignment.START
	tabs: TabStops | null = null
	defaultTabStop = 48
	lineRule: LineRule = LineRule.AUTO
	lineSpacing = 1
	expandLineBreaks = true
	hangingIndentTab = true
	exclusions: Exclusions | null = null
	decimalSeparator = 0x2e
	markSizesObjectLines = true
	libreOfficeSpacing = false
	gridPitch = 0
}

export interface LayoutCompat {
	readonly defaultTabStop: number
	readonly expandLineBreaks: boolean
	readonly hangingIndentTab: boolean
	readonly decimalSeparator: number
	readonly compatibilityMode: number
	// w:doNotUseHTMLParagraphAutoSpacing is not set.
	readonly htmlSpacing: boolean
	// w:suppressSpBfAfterPgBrk: no space before at the top of a page after a page or column break.
	readonly suppressSpaceAfterBreak: boolean
	// w:suppressTopSpacing: the first line of a page ignores exact and at-least line heights.
	readonly suppressTopSpacing: boolean
	readonly mirrorMargins: boolean
	readonly gutterAtTop: boolean
	readonly evenAndOddHeaders: boolean
	// w:noColumnBalance: a continuous section break leaves the columns above it unbalanced.
	readonly noColumnBalance: boolean
	// Floats stay on the page their anchor is on (ODF 1.3 Part 3 §20.267 style:flow-with-text false), asked for by
	// a document translated from OpenDocument: WordprocessingML lets them run off it.
	readonly floatsOnAnchorPage: boolean
	// The paragraph mark's font sizes a last line holding only inline objects (Word); false, asked for by a document
	// translated from OpenDocument: such a line is as tall as its objects (LibreOffice, measured).
	readonly markSizesObjectLines: boolean
	// Paragraph borders as LibreOffice lays them out, asked for by a document translated from OpenDocument
	// (ODF_PADDING): inside the indents, and joined: neighbours whose lines (not the spacing above and below them) and
	// text edges agree share one box, and so do paragraphs without borders (measured).
	readonly joinsBoxes: boolean
	// Lines measured and spaced, and table borders given room in their rows, as LibreOffice does, asked for by a
	// document translated from OpenDocument (ODF_LINE_GAP).
	readonly libreOfficeSpacing: boolean
	// Automatic hyphenation (w:autoHyphenation) of paragraphs without w:suppressAutoHyphens: the room a line may
	// leave before its next word is hyphenated (px; w:hyphenationZone, 0.25" when absent, ECMA-376 §17.15.1.53), the
	// most consecutive lines ending in a hyphen (w:consecutiveHyphenLimit; 0 any), whether words in capitals are
	// hyphenated (no w:doNotHyphenateCaps), and the fewest characters before and after a break and in a word
	// hyphenated (ODF_HYPHENATION; undefined: the patterns' own).
	readonly autoHyphenation: boolean
	readonly hyphenationZone: number
	readonly hyphenLimit: number
	readonly hyphenateCaps: boolean
	readonly hyphenationChars: readonly [left: number, right: number, word: number] | undefined
}

// The compatibility settings an OpenDocument translation writes: style:flow-with-text, how tall a line of only
// as-char objects is (ODF_OBJECT_LINES), and padding beside no line as borders that draw nothing (ODF_PADDING, see
// StyleSettings.paddingBorders) joined as LibreOffice joins borders, and how a line's height is measured
// (ODF_LINE_GAP: "below" or "none", see lineSpacingRule).
export const ODF_STYLE_NS = "urn:oasis:names:tc:opendocument:xmlns:style:1.0"
export const ODF_OBJECT_LINES = "object-line-height"
export const ODF_PADDING = "paragraph-padding"
export const ODF_LINE_GAP = "line-gap"
// "<remain> <push> <word>": fo:hyphenation-remain-char-count, fo:hyphenation-push-char-count and
// loext:hyphenation-word-char-count, which WordprocessingML has no setting for.
export const ODF_HYPHENATION = "hyphenation-chars"
// The character style LibreOffice gives a link that names none (a translation's style id is "T_" and its name), and the
// colour, underlined, such a link has where the document lacks it.
export const ODF_LINK_STYLE = "Internet_20_link"
export const ODF_LINK_COLOR = "000080"

function hyphenationChars(settings: DocxSettings): readonly [number, number, number] | undefined {
	const value = settings.compatSettings.find(setting => setting.name === ODF_HYPHENATION && setting.uri === ODF_STYLE_NS)?.value
	const counts = value?.split(" ").map(Number)

	if (counts?.length !== 3 || !counts.every(count => Number.isInteger(count) && count >= 0)) return undefined

	return [counts[0] ?? 0, counts[1] ?? 0, counts[2] ?? 0]
}

// How the layout measures a font's line: Word's way, or LibreOffice's for a translation that asks (ODF_LINE_GAP).
export function lineSpacingRule(settings: DocxSettings): LineSpacingRule {
	const gap = settings.compatSettings.find(setting => setting.name === ODF_LINE_GAP && setting.uri === ODF_STYLE_NS)?.value

	return gap === "below" ? "hheaGapBelow" : gap === "none" ? "hhea" : "gdi"
}

// Whether the document is a translation from OpenDocument, which always says how its lines are measured
// (ODF_LINE_GAP): laid out, and edited, as LibreOffice does.
export function openDocumentTranslation(settings: DocxSettings): boolean {
	return lineSpacingRule(settings) !== "gdi"
}

export function layoutCompat(settings: DocxSettings): LayoutCompat {
	const legacy = new Set(settings.legacyCompat)

	return {
		defaultTabStop: twips(settings.defaultTabStop ?? 720) || 48,
		expandLineBreaks: !legacy.has("doNotExpandShiftReturn"),
		hangingIndentTab: !legacy.has("doNotUseIndentAsNumberingTabStop"),
		decimalSeparator: (settings.decimalSymbol ?? ".").charCodeAt(0) || 0x2e,
		compatibilityMode: settings.compatibilityMode ?? 11,
		htmlSpacing: !legacy.has("doNotUseHTMLParagraphAutoSpacing"),
		suppressSpaceAfterBreak: legacy.has("suppressSpBfAfterPgBrk"),
		suppressTopSpacing: legacy.has("suppressTopSpacing"),
		mirrorMargins: settings.mirrorMargins,
		gutterAtTop: settings.gutterAtTop,
		evenAndOddHeaders: settings.evenAndOddHeaders,
		noColumnBalance: legacy.has("noColumnBalance"),
		floatsOnAnchorPage: settings.compatSettings.some(
			setting => setting.name === "flow-with-text" && setting.uri === ODF_STYLE_NS && setting.value === "false"
		),
		markSizesObjectLines: !settings.compatSettings.some(
			setting => setting.name === ODF_OBJECT_LINES && setting.uri === ODF_STYLE_NS && setting.value === "objects"
		),
		joinsBoxes: odfPadding(settings),
		libreOfficeSpacing: openDocumentTranslation(settings),
		autoHyphenation: settings.autoHyphenation,
		hyphenationZone: twips(Math.max(0, settings.hyphenationZone ?? 360)),
		hyphenLimit: Math.max(0, settings.consecutiveHyphenLimit ?? 0),
		hyphenateCaps: !settings.doNotHyphenateCaps,
		hyphenationChars: hyphenationChars(settings)
	}
}

// How far a start or end border sets the text in from the indent under LayoutCompat.joinsBoxes, which draws it inside
// the indents (LibreOffice) where Word draws it outside: its width and spacing, in px.
export function borderInset(border: ResolvedBorder | undefined): number {
	return border === undefined ? 0 : borderWidth(border) + points(border.space)
}

// Whether a translation from OpenDocument asks for its padding borders (ODF_PADDING).
export function odfPadding(settings: DocxSettings): boolean {
	return settings.compatSettings.some(
		setting => setting.name === ODF_PADDING && setting.uri === ODF_STYLE_NS && setting.value === "borders"
	)
}

const TAB_ALIGNMENTS: Readonly<Record<string, TabAlignment>> = {
	start: TabAlignment.START,
	center: TabAlignment.CENTER,
	end: TabAlignment.END,
	decimal: TabAlignment.DECIMAL,
	bar: TabAlignment.BAR,
	num: TabAlignment.START
}

export const TAB_LEADERS: Readonly<Record<string, TabLeader>> = {
	dot: TabLeader.DOT,
	hyphen: TabLeader.HYPHEN,
	underscore: TabLeader.UNDERSCORE,
	heavy: TabLeader.HEAVY,
	middleDot: TabLeader.MIDDLE_DOT
}

const tabCache = new WeakMap<ResolvedParagraphProps, { readonly end: number; readonly stops: TabStops | null }>()

// A paragraph's tab stops for a line ending at `end` (px from the column's start). A right, centre or
// decimal stop past the end aligns there: Word keeps the text after it on the line, running into the margin
// rather than wrapping (tables of contents set their page number stop a hair past the margin).
function tabStops(props: ResolvedParagraphProps, end: number): TabStops | null {
	const cached = tabCache.get(props)

	if (cached !== undefined && cached.end === end) return cached.stops

	const stops =
		props.tabs.length === 0
			? null
			: new TabStops(
					props.tabs.map((tab): TabStop => {
						const alignment = TAB_ALIGNMENTS[tab.alignment] ?? TabAlignment.START
						const position = twips(tab.position)

						return {
							position: alignment !== TabAlignment.START && alignment !== TabAlignment.BAR && position > end ? end : position,
							alignment,
							leader: TAB_LEADERS[tab.leader] ?? TabLeader.NONE
						}
					})
				)

	tabCache.set(props, { end, stops })

	return stops
}

function alignmentOf(props: ResolvedParagraphProps): Alignment {
	switch (props.alignment) {
		case "center":
			return Alignment.CENTER
		case "end":
		case "right":
			return Alignment.END
		case "both":
			return Alignment.BOTH
		// The three kashida lengths are not told apart: every line takes the most whole tatweels that fit.
		case "mediumKashida":
		case "highKashida":
		case "lowKashida":
			return Alignment.KASHIDA
		case "thaiDistribute":
			return Alignment.THAI_DISTRIBUTE
		case "distribute":
			return Alignment.DISTRIBUTE
		default:
			return Alignment.START
	}
}

// Fills `g` for a paragraph in a column [left, left + width). `gridPitch` > 0 snaps auto-spaced lines to
// the document grid: whole rows, at least the spacing multiple of one.
export function paragraphGeometry(
	g: Geometry,
	props: ResolvedParagraphProps,
	left: number,
	width: number,
	compat: LayoutCompat,
	gridPitch: number
): Geometry {
	const indent = props.indent
	const spacing = props.spacing

	g.left = left
	g.width = width
	g.startIndent = twips(indent.start) + (compat.joinsBoxes ? borderInset(props.borders?.start) : 0)
	g.endIndent = twips(indent.end) + (compat.joinsBoxes ? borderInset(props.borders?.end) : 0)
	g.firstLineIndent = twips(indent.firstLine)
	g.rtl = props.bidi
	g.alignment = alignmentOf(props)
	g.tabs = tabStops(props, width - twips(indent.end))
	g.defaultTabStop = compat.defaultTabStop
	g.expandLineBreaks = compat.expandLineBreaks
	g.hangingIndentTab = compat.hangingIndentTab
	g.decimalSeparator = compat.decimalSeparator
	g.markSizesObjectLines = compat.markSizesObjectLines
	g.libreOfficeSpacing = compat.libreOfficeSpacing
	g.exclusions = null
	g.gridPitch = gridPitch

	if (spacing.lineRule === "exact") {
		g.lineRule = LineRule.EXACT
		g.lineSpacing = twips(Math.abs(spacing.line))
	} else if (spacing.lineRule === "atLeast") {
		g.lineRule = LineRule.AT_LEAST
		g.lineSpacing = twips(spacing.line)
	} else {
		const multiple = spacing.line > 0 ? spacing.line / 240 : 1

		if (gridPitch > 0 && props.snapToGrid) {
			g.lineRule = LineRule.GRID
			g.lineSpacing = gridPitch * multiple
		} else {
			g.lineRule = LineRule.AUTO
			g.lineSpacing = multiple
		}
	}

	return g
}

// Auto spacing (w:beforeAutospacing / w:afterAutospacing), before and after in px: under
// w:doNotUseHTMLParagraphAutoSpacing a fixed 5 pt before and 10 pt after (ECMA-376 Part 4); otherwise
// HTML-style values the layout tuning gives.
export interface AutoSpacing {
	readonly before: number
	readonly after: number
}

export const FIXED_AUTO_SPACING: AutoSpacing = { before: points(5), after: points(10) }

export function spaceBefore(props: ResolvedParagraphProps, auto: AutoSpacing): number {
	const spacing = props.spacing

	if (spacing.beforeAutospacing) return auto.before

	return twips(Math.max(0, spacingTwips(spacing.before, spacing.beforeLines)))
}

export function spaceAfter(props: ResolvedParagraphProps, auto: AutoSpacing): number {
	const spacing = props.spacing

	if (spacing.afterAutospacing) return auto.after

	return twips(Math.max(0, spacingTwips(spacing.after, spacing.afterLines)))
}

// A page of a section in px.
export interface PageGeometry {
	readonly width: number
	readonly height: number
	readonly left: number
	readonly right: number
	// Text area top and bottom edges before headers and footers push them.
	readonly top: number
	readonly bottom: number
	// Negative margins fix the edge however tall the header or footer is.
	readonly topFixed: boolean
	readonly bottomFixed: boolean
	readonly header: number
	readonly footer: number
	// Columns: offsets from `left` and widths.
	readonly columnX: readonly number[]
	readonly columnWidths: readonly number[]
	readonly separator: boolean
	readonly gridPitch: number
	// The character grid (w:docGrid linesAndChars or snapToChars, ECMA-376 §17.6.5): "none", "chars" (each character
	// widened by `charSpace`) or "snap" (East Asian characters fill whole grid cells as well).
	readonly charGrid: "none" | "chars" | "snap"
	// The character pitch minus the document's default font size (w:charSpace, 4096ths of a point), in px.
	readonly charSpace: number
}

// A w:col gap in px, at most the text width (a huge one would push later columns off the page).
const columnSpace = (space: number | undefined, textWidth: number): number => Math.min(textWidth, Math.max(0, twips(space ?? 0)))

// The columns of a section's text area `textWidth` px wide: offsets from its start and widths.
function columnsOf(section: ResolvedSectionProps, textWidth: number): { columnX: number[]; columnWidths: number[]; count: number } {
	const columns = section.columns
	// No column narrower than the least text width (a file's 45 columns spaced 22" apart would be 1 px each).
	const minColumn = twips(PAGE_MIN_TWIPS)
	const count = Math.max(1, Math.min(columns.count, 45, Math.floor(textWidth / minColumn)))
	const columnX: number[] = []
	const columnWidths: number[] = []

	const explicit = columns.equalWidth ? undefined : columns.columns
	const explicitCount = explicit === undefined ? 0 : Math.min(count, explicit.length)

	if (explicitCount > 1 && explicit !== undefined) {
		// The file's widths (at least minColumn) and gaps, fitted into the text width: gaps shrink first, then
		// the widths above minColumn (count leaves room for minColumn each).
		let widthSum = 0
		let spaceSum = 0

		for (let c = 0; c < explicitCount; c++) {
			const column = explicit[c]
			const w = Math.min(textWidth, Math.max(minColumn, twips(column?.width ?? 0)))

			columnWidths.push(w)
			widthSum += w

			if (c < explicitCount - 1) spaceSum += columnSpace(column?.space, textWidth)
		}

		const room = textWidth - widthSum
		const spaceFactor = room >= spaceSum ? 1 : spaceSum > 0 ? Math.max(0, room / spaceSum) : 0
		const minSum = explicitCount * minColumn
		const widthFactor = room >= 0 || widthSum <= minSum ? 1 : Math.max(0, (textWidth - minSum) / (widthSum - minSum))
		let x = 0

		for (let c = 0; c < explicitCount; c++) {
			const w = minColumn + ((columnWidths[c] ?? minColumn) - minColumn) * widthFactor

			columnWidths[c] = w
			columnX.push(x)
			x += w + columnSpace(explicit[c]?.space, textWidth) * spaceFactor
		}
	} else {
		const space = count > 1 ? Math.min(twips(columns.space), (textWidth - count * minColumn) / (count - 1)) : 0
		const w = Math.max(1, (textWidth - space * (count - 1)) / count)

		for (let c = 0; c < count; c++) {
			columnX.push(c * (w + space))
			columnWidths.push(w)
		}
	}

	if (section.bidi) {
		for (let c = 0; c < columnX.length; c++) columnX[c] = textWidth - (columnX[c] ?? 0) - (columnWidths[c] ?? 0)
	}

	return { columnX, columnWidths, count }
}

// `odd`: the page number is odd (mirrored margins swap the inside and outside on even pages).
export function pageGeometry(section: ResolvedSectionProps, compat: LayoutCompat, odd: boolean): PageGeometry {
	const width = twips(section.pageWidth)
	const height = twips(section.pageHeight)
	const margins = section.margins
	const gutter = twips(Math.max(0, margins.gutter))
	let left = twips(margins.left)
	let right = twips(margins.right)
	let top = twips(Math.abs(margins.top))
	const bottomMargin = twips(Math.abs(margins.bottom))

	if (compat.mirrorMargins && !odd) [left, right] = [right, left]

	// resolveSection fits the gutter to the width; at the top it leaves the page its least text height.
	if (compat.gutterAtTop) top += Math.min(gutter, Math.max(0, height - top - bottomMargin - twips(PAGE_MIN_TWIPS)))
	else if (section.rtlGutter) right += gutter
	else if (compat.mirrorMargins && !odd) right += gutter
	else left += gutter

	const textWidth = Math.max(1, width - left - right)
	const { columnX, columnWidths, count } = columnsOf(section, textWidth)
	const grid = section.docGrid

	return {
		width,
		height,
		left,
		right,
		top,
		bottom: height - bottomMargin,
		topFixed: margins.top < 0,
		bottomFixed: margins.bottom < 0,
		header: twips(margins.header),
		footer: twips(margins.footer),
		columnX,
		columnWidths,
		separator: section.columns.separator && count > 1,
		gridPitch:
			(grid.type === "lines" || grid.type === "linesAndChars" || grid.type === "snapToChars") &&
			grid.linePitch !== undefined &&
			grid.linePitch > 0
				? twips(grid.linePitch)
				: 0,
		charGrid: grid.type === "linesAndChars" ? "chars" : grid.type === "snapToChars" ? "snap" : "none",
		charSpace: Number.isFinite(grid.charSpace) ? points((grid.charSpace ?? 0) / 4096) : 0
	}
}

// The body of a page whose text runs sideways (a section's w:textDirection, ST_TextDirection ECMA-376 §17.18.93): the frame the body is
// laid out in before it is drawn turned by `angle` onto the page (layout/turns.ts), as a page of its own: as wide as
// the page is tall, its left margin the page's top (90: text runs top to bottom, lines follow each other right to
// left) or bottom (270). `textTop` and `textBottom`: where the page's text area starts and ends once the header and
// footer, which stay horizontal, have pushed it.
export function turnedPageGeometry(
	page: PageGeometry,
	section: ResolvedSectionProps,
	angle: 90 | 270,
	textTop: number,
	textBottom: number
): PageGeometry {
	const width = page.height
	const height = page.width
	const left = angle === 90 ? textTop : page.height - textBottom
	const right = angle === 90 ? page.height - textBottom : textTop
	const top = angle === 90 ? page.right : page.left
	const bottom = height - (angle === 90 ? page.left : page.right)
	const { columnX, columnWidths, count } = columnsOf(section, Math.max(1, width - left - right))

	return {
		...page,
		width,
		height,
		left,
		right,
		top,
		bottom,
		topFixed: true,
		bottomFixed: true,
		columnX,
		columnWidths,
		separator: section.columns.separator && count > 1
	}
}
