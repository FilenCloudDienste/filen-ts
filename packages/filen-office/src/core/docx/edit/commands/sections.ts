import {
	MAX_TWIPS,
	boolArg,
	choiceArg,
	field,
	hasControl,
	hexArg,
	intArg,
	optional,
	stringArg,
	type DocxCommandInfo,
	type DocxCommandParser
} from "./base"
import { DOCX_BORDER_STYLES, MAX_BORDER_SIZE, MAX_BORDER_SPACE, MIN_BORDER_SIZE, type DocxBorderStyle } from "./formatting"
import { PAGE_MIN_TWIPS } from "../../styles/resolve"

// Headers and footers, section breaks and page setup.

export const DOCX_SECTION_BREAKS = ["nextPage", "continuous", "evenPage", "oddPage"] as const

export type DocxSectionBreak = (typeof DOCX_SECTION_BREAKS)[number]
export type DocxOrientation = "portrait" | "landscape"
// ST_NumberFormat values Word offers for page numbers.
export const DOCX_PAGE_NUMBER_FORMATS = ["decimal", "upperRoman", "lowerRoman", "upperLetter", "lowerLetter", "numberInDash"] as const

export type DocxPageNumberFormat = (typeof DOCX_PAGE_NUMBER_FORMATS)[number]

// Where the text of a page sits between its top and bottom margins (w:vAlign, ECMA-376 Part 1 §17.6.23): "both"
// spreads its paragraphs over the page.
export const DOCX_PAGE_ALIGNMENTS = ["top", "center", "both", "bottom"] as const

export type DocxPageAlignment = (typeof DOCX_PAGE_ALIGNMENTS)[number]

// One side of a page border: its style, width in eighths of a point, colour ("auto" or "RRGGBB") and distance in
// points from the page edge or the text (offsetFrom).
export interface DocxPageBorder {
	readonly style: DocxBorderStyle
	readonly size: number
	readonly color: string
	readonly space: number
}

export const DOCX_PAGE_BORDER_SIDES = ["top", "left", "bottom", "right"] as const

export type DocxPageBorderSide = (typeof DOCX_PAGE_BORDER_SIDES)[number]

// Page borders (w:pgBorders, §17.6.10): a side left out has none. Measured from the page edge by default, as
// Word's Borders and Shading dialog does; on every page of the section unless `display` says otherwise.
export type DocxPageBorders = { readonly [Side in DocxPageBorderSide]?: DocxPageBorder } & {
	readonly offsetFrom?: "page" | "text"
	readonly display?: "allPages" | "firstPage" | "notFirstPage"
}

// A column of unequal columns: its width and the space after it, in twips.
export interface DocxColumnWidth {
	readonly width: number
	readonly space: number
}

// Twips throughout. Fields left out stay as they are.
export interface DocxPageSetup {
	readonly size?: { readonly width: number; readonly height: number }
	readonly orientation?: DocxOrientation
	readonly margins?: {
		readonly top?: number
		readonly bottom?: number
		readonly left?: number
		readonly right?: number
		readonly header?: number
		readonly footer?: number
		readonly gutter?: number
	}
	// `widths`: unequal columns (w:equalWidth off), one per column (the last one's space unused); `count` is theirs.
	readonly columns?: {
		readonly count: number
		readonly space?: number
		readonly separator?: boolean
		readonly widths?: readonly DocxColumnWidth[]
	}
	readonly verticalAlignment?: DocxPageAlignment
	// null: none.
	readonly pageBorders?: DocxPageBorders | null
	// `start` null: numbering continues from the previous section.
	readonly pageNumbers?: { readonly start?: number | null; readonly format?: DocxPageNumberFormat }
	// Line numbers in the margin (null: none): every `countBy`th line, from `start`, `distance` from the text.
	readonly lineNumbers?: {
		readonly countBy: number
		readonly start?: number
		readonly distance?: number
		readonly restart?: DocxLineNumberRestart
	} | null
	// Mirror margins (Word's Multiple pages "Mirror margins"): left and right are inside and outside, swapped on
	// facing pages (w:mirrorMargins in settings, ECMA-376 Part 1 §17.15.1.57). Document-wide, whatever `scope`.
	readonly mirrorMargins?: boolean
	// The caret's section (default) or every section, as Word's "Apply to".
	readonly scope?: "section" | "document"
}

export type DocxLineNumberRestart = "newPage" | "newSection" | "continuous"

export const DOCX_WATERMARK_LAYOUTS = ["diagonal", "horizontal"] as const

export type DocxWatermarkLayout = (typeof DOCX_WATERMARK_LAYOUTS)[number]

// The longest watermark text and font name taken (Word's font names are at most 31 characters).
export const MAX_WATERMARK_TEXT = 255
export const MAX_WATERMARK_FONT = 31
// The largest scale of a picture watermark, in percent of its natural size.
export const MAX_WATERMARK_SCALE = 500

// A watermark (Word's Design > Watermark): text sized to fit the margins, in `font` (default Calibri) and `color`
// (RRGGBB, default silver), half transparent unless `semitransparent` is false, turned 45 degrees up unless laid out
// level; or a picture (a media handle; left out: the picture watermark the pages show keeps its picture) at `scale`
// percent of its natural size (left out: fitted to the margins), washed out unless `washout` is false. `keepSize`
// keeps the picture the pages show at the size it has there (without a picture: a new one takes `scale`).
export type DocxWatermark =
	| {
			readonly kind: "text"
			readonly text: string
			readonly font?: string
			readonly color?: string
			readonly semitransparent?: boolean
			readonly layout?: DocxWatermarkLayout
	  }
	| {
			readonly kind: "picture"
			readonly media?: number
			readonly scale?: number
			readonly keepSize?: boolean
			readonly washout?: boolean
	  }

export type SectionCommand =
	| { readonly type: "insert.sectionBreak"; readonly kind: DocxSectionBreak }
	| { readonly type: "header.edit" }
	| { readonly type: "footer.edit" }
	| { readonly type: "header.differentFirst" }
	| { readonly type: "header.differentOddEven" }
	| { readonly type: "header.linkToPrevious" }
	// The header (footer) of the caret's page goes: its section shows the one before it has, if any.
	| { readonly type: "header.remove" }
	| { readonly type: "footer.remove" }
	// The section break ending the caret's section goes: its text joins the section after it.
	| { readonly type: "section.deleteBreak" }
	| ({ readonly type: "page.setup" } & DocxPageSetup)
	// The page colour of every page (w:background, §17.2.1), six hex digits; null: none (Word's Design > Page Color).
	| { readonly type: "page.color"; readonly color: string | null }
	// The watermark behind the text of every page, in every section's headers; null: none.
	| { readonly type: "page.watermark"; readonly watermark: DocxWatermark | null }

const document = { write: true, scope: "document" } as const

export const SECTION_COMMANDS: readonly DocxCommandInfo<SectionCommand["type"]>[] = [
	{
		type: "insert.sectionBreak",
		labelKey: "docx.insert.sectionBreak",
		icon: "section-break",
		group: "section",
		input: "sectionBreak",
		...document
	},
	// Entering a header or footer changes nothing until one has to be made.
	{ type: "header.edit", labelKey: "docx.header.edit", icon: "header", group: "header", context: "header", ...document },
	{ type: "footer.edit", labelKey: "docx.footer.edit", icon: "footer", group: "header", context: "header", ...document },
	{
		type: "header.differentFirst",
		labelKey: "docx.header.differentFirst",
		icon: "header-first",
		group: "header",
		context: "header",
		...document
	},
	{
		type: "header.differentOddEven",
		labelKey: "docx.header.differentOddEven",
		icon: "header-odd-even",
		group: "header",
		context: "header",
		...document
	},
	{
		type: "header.linkToPrevious",
		labelKey: "docx.header.linkToPrevious",
		icon: "header-link",
		group: "header",
		context: "header",
		...document
	},
	{ type: "header.remove", labelKey: "docx.header.remove", icon: "header-remove", group: "header", context: "header", ...document },
	{ type: "footer.remove", labelKey: "docx.footer.remove", icon: "footer-remove", group: "header", context: "header", ...document },
	{ type: "section.deleteBreak", labelKey: "docx.section.deleteBreak", icon: "section-break-delete", group: "section", ...document },
	// No key of Word's; one a user binds opens the host's dialog.
	{
		type: "page.setup",
		labelKey: "docx.page.setup",
		icon: "page-setup",
		hostShortcut: true,
		group: "section",
		input: "pageSetup",
		...document
	},
	{ type: "page.color", labelKey: "docx.page.color", icon: "page-color", group: "section", input: "color", ...document },
	{ type: "page.watermark", labelKey: "docx.page.watermark", icon: "watermark", group: "section", input: "watermark", ...document }
]

const BREAKS = new Set<string>(DOCX_SECTION_BREAKS)
const ORIENTATIONS = new Set<string>(["portrait", "landscape"])
const FORMATS = new Set<string>(DOCX_PAGE_NUMBER_FORMATS)
const LINE_RESTARTS = new Set<string>(["newPage", "newSection", "continuous"])
const SCOPES = new Set<string>(["section", "document"])
const ALIGNMENTS = new Set<string>(DOCX_PAGE_ALIGNMENTS)
const BORDER_STYLES = new Set<string>(DOCX_BORDER_STYLES)
const OFFSETS = new Set<string>(["page", "text"])
const DISPLAYS = new Set<string>(["allPages", "firstPage", "notFirstPage"])

function object(value: object, key: string): object | null | undefined {
	const out = field(value, key)

	if (out === undefined) return undefined

	return typeof out === "object" && out !== null && !Array.isArray(out) ? out : null
}

const margin = (holder: object, key: string) => intArg(holder, key, -MAX_TWIPS, MAX_TWIPS)

function margins(value: object): DocxPageSetup["margins"] | null | undefined {
	const holder = object(value, "margins")

	if (holder === undefined || holder === null) return holder

	const out: Record<string, number> = {}

	for (const key of ["top", "bottom", "left", "right", "header", "footer", "gutter"]) {
		const parsed = optional(holder, key, key === "top" || key === "bottom" ? margin : (h, k) => intArg(h, k, 0, MAX_TWIPS))

		if (!parsed.ok) return null
		if (parsed.value !== undefined) out[key] = parsed.value
	}

	return Object.keys(out).length === 0 ? null : out
}

function pageBorder(holder: object, key: string): DocxPageBorder | null | undefined {
	const border = object(holder, key)

	if (border === undefined || border === null) return border

	const style = choiceArg<DocxBorderStyle>(border, "style", BORDER_STYLES)
	const size = intArg(border, "size", MIN_BORDER_SIZE, MAX_BORDER_SIZE)
	const color = field(border, "color") === "auto" ? "auto" : hexArg(border, "color")
	const space = intArg(border, "space", 0, MAX_BORDER_SPACE)

	return style === undefined || size === undefined || color === undefined || space === undefined ? null : { style, size, color, space }
}

// Page borders; null where they do not hold, undefined for none given.
function pageBorders(value: object): DocxPageBorders | null | undefined {
	const holder = object(value, "pageBorders")

	if (holder === undefined || holder === null) return holder

	const out: { -readonly [K in keyof DocxPageBorders]: DocxPageBorders[K] } = {}

	for (const side of DOCX_PAGE_BORDER_SIDES) {
		const border = pageBorder(holder, side)

		if (border === null) return null
		if (border !== undefined) out[side] = border
	}

	const offsetFrom = optional(holder, "offsetFrom", (h, key) => choiceArg<"page" | "text">(h, key, OFFSETS))
	const display = optional(holder, "display", (h, key) => choiceArg<"allPages" | "firstPage" | "notFirstPage">(h, key, DISPLAYS))

	if (!offsetFrom.ok || !display.ok || DOCX_PAGE_BORDER_SIDES.every(side => out[side] === undefined)) return null
	if (offsetFrom.value !== undefined) out.offsetFrom = offsetFrom.value
	if (display.value !== undefined) out.display = display.value

	return out
}

// Word allows 45 columns.
const MAX_COLUMNS = 45

const twipsWithin = (value: number, min: number): boolean => Number.isInteger(value) && value >= min && value <= MAX_TWIPS

// Whether page.setup takes `widths` as unequal columns: two to 45, each at least one twip wide.
export function acceptedColumnWidths(widths: readonly DocxColumnWidth[]): boolean {
	return (
		widths.length >= 2 &&
		widths.length <= MAX_COLUMNS &&
		widths.every(column => twipsWithin(column.width, 1) && twipsWithin(column.space, 0))
	)
}

// Unequal columns' widths; null where they do not hold, undefined for none given.
function columnWidths(holder: object): readonly DocxColumnWidth[] | null | undefined {
	const list = field(holder, "widths")

	if (list === undefined) return undefined
	if (!Array.isArray(list) || list.length > MAX_COLUMNS) return null

	const out: DocxColumnWidth[] = []

	for (const item of list as unknown[]) {
		if (typeof item !== "object" || item === null) return null

		const width = field(item, "width")
		const space = field(item, "space")

		if (typeof width !== "number" || typeof space !== "number") return null

		out.push({ width, space })
	}

	return acceptedColumnWidths(out) ? out : null
}

function pageSetup(value: object): DocxPageSetup | undefined {
	const out: { -readonly [K in keyof DocxPageSetup]: DocxPageSetup[K] } = {}
	const size = object(value, "size")

	if (size === null) return undefined

	if (size !== undefined) {
		const width = intArg(size, "width", PAGE_MIN_TWIPS, MAX_TWIPS)
		const height = intArg(size, "height", PAGE_MIN_TWIPS, MAX_TWIPS)

		if (width === undefined || height === undefined) return undefined

		out.size = { width, height }
	}

	const orientation = optional(value, "orientation", (holder, key) => choiceArg<DocxOrientation>(holder, key, ORIENTATIONS))

	if (!orientation.ok) return undefined
	if (orientation.value !== undefined) out.orientation = orientation.value

	const marginsOf = margins(value)

	if (marginsOf === null) return undefined
	if (marginsOf !== undefined) out.margins = marginsOf

	const columns = object(value, "columns")

	if (columns === null) return undefined

	if (columns !== undefined) {
		const count = intArg(columns, "count", 1, MAX_COLUMNS)
		const space = optional(columns, "space", (holder, key) => intArg(holder, key, 0, MAX_TWIPS))
		const separator = optional(columns, "separator", boolArg)
		const widths = columnWidths(columns)

		if (count === undefined || !space.ok || !separator.ok || widths === null || (widths !== undefined && widths.length !== count))
			return undefined

		out.columns = {
			count,
			...(space.value === undefined ? {} : { space: space.value }),
			...(separator.value === undefined ? {} : { separator: separator.value }),
			...(widths === undefined ? {} : { widths })
		}
	}

	const alignment = optional(value, "verticalAlignment", (holder, key) => choiceArg<DocxPageAlignment>(holder, key, ALIGNMENTS))

	if (!alignment.ok) return undefined
	if (alignment.value !== undefined) out.verticalAlignment = alignment.value

	if (field(value, "pageBorders") === null) {
		out.pageBorders = null
	} else {
		const borders = pageBorders(value)

		if (borders === null) return undefined
		if (borders !== undefined) out.pageBorders = borders
	}

	const numbers = object(value, "pageNumbers")

	if (numbers === null) return undefined

	if (numbers !== undefined) {
		const start =
			field(numbers, "start") === null
				? { ok: true, value: null }
				: optional(numbers, "start", (holder, key) => intArg(holder, key, 0, 32767))
		const format = optional(numbers, "format", (holder, key) => choiceArg<DocxPageNumberFormat>(holder, key, FORMATS))

		if (!start.ok || !format.ok || (start.value === undefined && format.value === undefined)) return undefined

		out.pageNumbers = {
			...(start.value === undefined ? {} : { start: start.value }),
			...(format.value === undefined ? {} : { format: format.value })
		}
	}

	const lines = field(value, "lineNumbers")

	if (lines === null) {
		out.lineNumbers = null
	} else if (lines !== undefined) {
		const holder = object(value, "lineNumbers")

		if (holder === null || holder === undefined) return undefined

		// Word counts by 1 to 100, starts at 1 to 32767 and sets the distance up to 22 inches.
		const countBy = intArg(holder, "countBy", 1, 100)
		const start = optional(holder, "start", (h, key) => intArg(h, key, 1, 32767))
		const distance = optional(holder, "distance", (h, key) => intArg(h, key, 0, MAX_TWIPS))
		const restart = optional(holder, "restart", (h, key) => choiceArg<DocxLineNumberRestart>(h, key, LINE_RESTARTS))

		if (countBy === undefined || !start.ok || !distance.ok || !restart.ok) return undefined

		out.lineNumbers = {
			countBy,
			...(start.value === undefined ? {} : { start: start.value }),
			...(distance.value === undefined ? {} : { distance: distance.value }),
			...(restart.value === undefined ? {} : { restart: restart.value })
		}
	}

	const mirror = optional(value, "mirrorMargins", boolArg)

	if (!mirror.ok) return undefined
	if (mirror.value !== undefined) out.mirrorMargins = mirror.value

	if (Object.keys(out).length === 0) return undefined

	const scope = optional(value, "scope", (holder, key) => choiceArg<"section" | "document">(holder, key, SCOPES))

	if (!scope.ok) return undefined
	if (scope.value !== undefined) out.scope = scope.value

	return out
}

const WATERMARK_LAYOUTS = new Set<string>(DOCX_WATERMARK_LAYOUTS)
// What a font name may not hold: it goes into a VML style as a quoted value.
const FONT_UNSAFE = /["';:\\<>&\p{Cc}\p{Zl}\p{Zp}]/u
// Controls and line or paragraph separators: a watermark is one line.
const LINE_BREAK = /[\p{Cc}\p{Zl}\p{Zp}]/u

function watermark(value: object): DocxWatermark | null | undefined {
	if (field(value, "watermark") === null) return null

	const holder = object(value, "watermark")

	if (holder === undefined || holder === null) return undefined

	const kind = field(holder, "kind")

	if (kind === "picture") {
		const media = optional(holder, "media", (h, key) => intArg(h, key, 1, Number.MAX_SAFE_INTEGER))
		const scale = optional(holder, "scale", (h, key) => intArg(h, key, 1, MAX_WATERMARK_SCALE))
		const keepSize = optional(holder, "keepSize", boolArg)
		const washout = optional(holder, "washout", boolArg)

		if (!media.ok || !scale.ok || !keepSize.ok || !washout.ok) return undefined

		return {
			kind,
			...(media.value === undefined ? {} : { media: media.value }),
			...(scale.value === undefined ? {} : { scale: scale.value }),
			...(keepSize.value === undefined ? {} : { keepSize: keepSize.value }),
			...(washout.value === undefined ? {} : { washout: washout.value })
		}
	}

	if (kind !== "text") return undefined

	const text = stringArg(holder, "text", MAX_WATERMARK_TEXT, 1)
	const font = optional(holder, "font", (h, key) => stringArg(h, key, MAX_WATERMARK_FONT, 1))
	const color = optional(holder, "color", hexArg)
	const semitransparent = optional(holder, "semitransparent", boolArg)
	const layout = optional(holder, "layout", (h, key) => choiceArg<DocxWatermarkLayout>(h, key, WATERMARK_LAYOUTS))

	// One line of text that shows something, all of it text XML holds.
	if (text === undefined || text.trim() === "" || LINE_BREAK.test(text) || hasControl(text)) return undefined
	if (!font.ok || !color.ok || !semitransparent.ok || !layout.ok) return undefined
	if (font.value !== undefined && (font.value.trim() === "" || FONT_UNSAFE.test(font.value) || hasControl(font.value))) return undefined

	return {
		kind,
		text,
		...(font.value === undefined ? {} : { font: font.value.trim() }),
		...(color.value === undefined ? {} : { color: color.value }),
		...(semitransparent.value === undefined ? {} : { semitransparent: semitransparent.value }),
		...(layout.value === undefined ? {} : { layout: layout.value })
	}
}

export const parseSectionCommand: DocxCommandParser<SectionCommand> = (type, value) => {
	switch (type) {
		case "insert.sectionBreak": {
			const kind = choiceArg<DocxSectionBreak>(value, "kind", BREAKS)

			return kind === undefined ? undefined : { type, kind }
		}
		case "page.setup": {
			const setup = pageSetup(value)

			return setup === undefined ? undefined : { type, ...setup }
		}
		case "page.color": {
			if (field(value, "color") === null) return { type, color: null }

			const color = hexArg(value, "color")

			return color === undefined ? undefined : { type, color }
		}
		case "page.watermark": {
			const parsed = watermark(value)

			return parsed === undefined ? undefined : { type, watermark: parsed }
		}
		default:
			return { type }
	}
}
