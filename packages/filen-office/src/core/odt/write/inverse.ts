import type { OdfStyle, OdfStyleSheet } from "../../odf/index"
import { borderReading } from "../props"
import { mergeTabs, SHARED, shows, type PropertyValue, type Props } from "./meaning"

// WordprocessingML run and paragraph properties as the ODF attributes the translator reads them from (props.ts, in
// reverse): each property element on its own, so a style can be patched where only some changed. A property with no
// ODF form returns undefined (the writer then refuses the block). `neutral` gives what turns a property off where a
// style below would otherwise show through.

const UNDERLINES: Readonly<
	Record<string, readonly [style: string, type?: string | undefined, width?: string | undefined, mode?: string | undefined]>
> = {
	single: ["solid"],
	words: ["solid", undefined, undefined, "skip-white-space"],
	double: ["solid", "double"],
	thick: ["solid", undefined, "bold"],
	dotted: ["dotted"],
	dottedHeavy: ["dotted", undefined, "bold"],
	dash: ["dash"],
	dashedHeavy: ["dash", undefined, "bold"],
	dashLong: ["long-dash"],
	dashLongHeavy: ["long-dash", undefined, "bold"],
	dotDash: ["dot-dash"],
	dashDotHeavy: ["dot-dash", undefined, "bold"],
	dotDotDash: ["dot-dot-dash"],
	dashDotDotHeavy: ["dot-dot-dash", undefined, "bold"],
	wave: ["wave"],
	wavyHeavy: ["wave", undefined, "bold"],
	wavyDouble: ["wave", "double"]
}

const BORDER_STYLES: Readonly<Record<string, string>> = {
	single: "solid",
	dotted: "dotted",
	dashed: "dashed",
	threeDEngrave: "groove",
	threeDEmboss: "ridge",
	inset: "inset",
	outset: "outset",
	dotDash: "dash-dot",
	dotDotDash: "dash-dot-dot"
}

function on(value: PropertyValue): boolean {
	return value.attributes.get("val") !== "off"
}

function hex(value: string | undefined): string | undefined {
	return value !== undefined && /^[0-9a-fA-F]{6}$/u.test(value) ? `#${value.toLowerCase()}` : undefined
}

function points(twips: string | undefined): string | undefined {
	const value = Number(twips)

	return twips === undefined || !Number.isFinite(value) ? undefined : `${round(value / 20)}pt`
}

// Twips as points ("12.5pt").
export function twipsPoints(twips: number): string {
	return `${round(twips / 20)}pt`
}

function round(value: number): string {
	return String(Math.round(value * 10_000) / 10_000)
}

// A face the document declares (style:font-face) for a family, else the family itself.
export interface FontFaces {
	face(family: string): string
}

// The ODF attributes of one run property (rPr child). `fontSize`: the size in effect, in points (for w:position).
export function runAttributes(local: string, value: PropertyValue, fonts: FontFaces, fontSize: number): [string, string][] | undefined {
	const attributes = value.attributes
	const val = attributes.get("val")

	switch (local) {
		case "rStyle":
			return []
		case "rFonts": {
			const out: [string, string][] = []
			const ascii = attributes.get("ascii") ?? attributes.get("hAnsi")

			if (ascii !== undefined) out.push(["style:font-name", fonts.face(ascii)])
			if (attributes.get("eastAsia") !== undefined) out.push(["style:font-name-asian", fonts.face(attributes.get("eastAsia") ?? "")])
			if (attributes.get("cs") !== undefined) out.push(["style:font-name-complex", fonts.face(attributes.get("cs") ?? "")])

			return out
		}
		// w:b, w:i and w:sz apply to East Asian text too (ECMA-376 Part 1 §17.3.2.1, §17.3.2.16, §17.3.2.38).
		case "b":
			return [
				["fo:font-weight", on(value) ? "bold" : "normal"],
				["style:font-weight-asian", on(value) ? "bold" : "normal"]
			]
		case "bCs":
			return [["style:font-weight-complex", on(value) ? "bold" : "normal"]]
		case "i":
			return [
				["fo:font-style", on(value) ? "italic" : "normal"],
				["style:font-style-asian", on(value) ? "italic" : "normal"]
			]
		case "iCs":
			return [["style:font-style-complex", on(value) ? "italic" : "normal"]]
		case "caps":
			return [["fo:text-transform", on(value) ? "uppercase" : "none"]]
		case "smallCaps":
			return [["fo:font-variant", on(value) ? "small-caps" : "normal"]]
		case "strike":
			// The type too: LibreOffice states "none" for it beside a style of "none", which a paragraph's style may hold.
			return on(value)
				? [
						["style:text-line-through-style", "solid"],
						["style:text-line-through-type", "single"]
					]
				: [["style:text-line-through-style", "none"]]
		case "dstrike":
			return on(value)
				? [
						["style:text-line-through-style", "solid"],
						["style:text-line-through-type", "double"]
					]
				: [["style:text-line-through-style", "none"]]
		case "outline":
			return [["style:text-outline", on(value) ? "true" : "false"]]
		case "shadow":
			return [["fo:text-shadow", on(value) ? "1pt 1pt" : "none"]]
		case "emboss":
			return on(value) ? [["style:font-relief", "embossed"]] : [["style:font-relief", "none"]]
		case "imprint":
			return on(value) ? [["style:font-relief", "engraved"]] : [["style:font-relief", "none"]]
		case "vanish":
			return on(value) ? [["text:display", "none"]] : [["text:display", "true"]]
		case "color":
			if (val === "auto") return [["style:use-window-font-color", "true"]]

			return hex(val) === undefined ? undefined : [["fo:color", hex(val) ?? ""]]
		case "spacing": {
			const twips = Number(val)

			if (!Number.isFinite(twips)) return undefined

			return [["fo:letter-spacing", twips === 0 ? "normal" : `${round(twips / 20)}pt`]]
		}
		case "w":
			return val === undefined ? undefined : [["style:text-scale", `${val}%`]]
		case "position": {
			const halfPoints = Number(val)

			if (!Number.isFinite(halfPoints) || fontSize <= 0) return undefined

			return [["style:text-position", halfPoints === 0 ? "0% 100%" : `${round((halfPoints * 50) / fontSize)}% 100%`]]
		}
		case "vertAlign":
			return val === "superscript"
				? [["style:text-position", "super 58%"]]
				: val === "subscript"
					? [["style:text-position", "sub 58%"]]
					: [["style:text-position", "0% 100%"]]
		case "sz":
			return Number.isFinite(Number(val))
				? [
						["fo:font-size", `${round(Number(val) / 2)}pt`],
						["style:font-size-asian", `${round(Number(val) / 2)}pt`]
					]
				: undefined
		case "szCs":
			return Number.isFinite(Number(val)) ? [["style:font-size-complex", `${round(Number(val) / 2)}pt`]] : undefined
		case "u": {
			// Without a kind (a colour alone) the styles' stays.
			if (val === undefined) return []
			if (val === "none") return [["style:text-underline-style", "none"]]

			const form = UNDERLINES[val]

			if (form === undefined) return undefined

			const [style, type, width, mode] = form
			const out: [string, string][] = [["style:text-underline-style", style]]

			if (type !== undefined) out.push(["style:text-underline-type", type])
			if (width !== undefined) out.push(["style:text-underline-width", width])
			if (mode !== undefined) out.push(["style:text-underline-mode", mode])

			const color = hex(attributes.get("color"))

			out.push(["style:text-underline-color", color ?? "font-color"])

			return out
		}
		case "shd": {
			if (attributes.get("val") !== "clear" && attributes.get("val") !== "nil") return undefined

			const fill = attributes.get("fill")

			return [["fo:background-color", fill === undefined || fill === "auto" ? "transparent" : (hex(fill) ?? "transparent")]]
		}
		case "em":
			return [["style:text-emphasize", val === "circle" ? "circle above" : val === "none" ? "none" : "dot above"]]
		case "lang": {
			const out: [string, string][] = []
			const add = (tag: string | undefined, language: string, country: string): void => {
				if (tag === undefined) return

				const [lang = "", region] = tag.split("-")

				out.push([language, lang])
				out.push([country, region ?? "none"])
			}

			add(attributes.get("val"), "fo:language", "fo:country")
			add(attributes.get("eastAsia"), "style:language-asian", "style:country-asian")
			add(attributes.get("bidi"), "style:language-complex", "style:country-complex")

			return out
		}
		case "noProof":
		case "webHidden":
		case "snapToGrid":
			// Proofing, web view and grid snapping have no ODF form and nothing shows of them on a page.
			return on(value) ? undefined : []
		default:
			return undefined
	}
}

// The property of `props` that states the ODF attributes of `local`: the one sharing them where it shows and `local` does
// not, or where `local` is not there.
export function statedBy(local: string, props: Props): string {
	const other = SHARED[local]
	const value = other === undefined ? undefined : props.get(other)
	const own = props.get(local)

	return other !== undefined && value !== undefined && (own === undefined || (shows(other, value) && !shows(local, own))) ? other : local
}

// The ODF attributes of run property `local` of text or a style with `props` of its own, `shown` being those over what
// the styles below give: its own value or its partner's (statedBy), else what the styles below show there, else off.
export function statedRun(local: string, props: Props, shown: Props, fonts: FontFaces, fontSize: number): [string, string][] | undefined {
	const stating = statedBy(local, shown)
	const own = props.get(stating)

	if (own !== undefined) return runAttributes(stating, own, fonts, fontSize)

	const below = shown.get(stating)

	// What the styles below show may have no ODF form: off then.
	return (below === undefined ? undefined : runAttributes(stating, below, fonts, fontSize)) ?? neutralRun(local, fonts, fontSize)
}

// What turns a run property off: the attributes whose run property says what an absent one does.
function neutralRun(local: string, fonts: FontFaces, fontSize: number): [string, string][] | undefined {
	switch (local) {
		case "b":
		case "bCs":
		case "i":
		case "iCs":
		case "caps":
		case "smallCaps":
		case "strike":
		case "dstrike":
		case "outline":
		case "shadow":
		case "emboss":
		case "imprint":
		case "vanish":
			return runAttributes(local, { attributes: new Map([["val", "off"]]), children: "" }, fonts, fontSize)
		case "color":
			return [["style:use-window-font-color", "true"]]
		case "u":
			return [["style:text-underline-style", "none"]]
		case "position":
		case "vertAlign":
			return [["style:text-position", "0% 100%"]]
		case "shd":
			return [["fo:background-color", "transparent"]]
		case "spacing":
			return [["fo:letter-spacing", "normal"]]
		case "w":
			return [["style:text-scale", "100%"]]
		case "em":
			return [["style:text-emphasize", "none"]]
		default:
			// A face, a size and a language have no off.
			return undefined
	}
}

// Where a border written anew may be stated already.
export interface StatedBorders {
	// The source's styles, for a double line (undefined: none has one).
	readonly sheet: OdfStyleSheet | undefined
	// The paragraph or table-cell properties of what has the borders, as the source gives them.
	readonly own?: ReadonlyMap<string, string> | undefined
	// The nearest double line that reads as `reading` on a side of a table's cell.
	readonly near?: ((side: string, reading: string) => StatedLine | undefined) | undefined
}

export interface StatedLine {
	readonly border: string
	readonly lineWidths: string | undefined
	// borderReading
	readonly reading: string
}

export function statedLine(attributes: ReadonlyMap<string, string> | undefined, side: string): StatedLine | undefined {
	const border = attributes?.get(`fo:border-${side}`)
	const lineWidths = attributes?.get(`style:border-line-width-${side}`)
	const reading = border === undefined ? undefined : borderReading(border, lineWidths)

	return border === undefined || reading === undefined ? undefined : { border, lineWidths, reading }
}

const doubleLines = new WeakMap<OdfStyleSheet, ReadonlyMap<string, StatedLine | null>>()

// The double lines the source's paragraphs and cells have, as it states them, by what they read as: the translation
// holds a third of their whole width, its fraction telling close widths apart, not the width of each line and of the
// gap. Null: several read the same.
function doubleLinesOf(sheet: OdfStyleSheet): ReadonlyMap<string, StatedLine | null> {
	const known = doubleLines.get(sheet)

	if (known !== undefined) return known

	const out = new Map<string, StatedLine | null>()
	const read = (style: OdfStyle | undefined, family: string): void => {
		const attributes = style?.properties.get(family)?.attributes

		for (const side of attributes === undefined ? [] : SIDES) {
			const line = statedLine(attributes, side)

			if (line?.reading.startsWith("double ") !== true) continue

			const other = out.get(line.reading)

			if (other === undefined) out.set(line.reading, line)
			else if (other?.border !== line.border || other.lineWidths !== line.lineWidths) out.set(line.reading, null)
		}
	}

	for (const family of ["table-cell", "paragraph"]) {
		for (const scope of ["content", "styles"] as const)
			for (const name of sheet.automaticNames(family, scope)) read(sheet.style(family, name, scope), family)

		for (const style of sheet.commonStyles(family)) read(style, family)
	}

	doubleLines.set(sheet, out)

	return out
}

function border(
	value: PropertyValue | undefined,
	side: string,
	stated: StatedBorders
): { border: string; padding: string; lineWidths?: string | undefined } | undefined {
	if (value === undefined) return undefined

	const kind = value.attributes.get("val") ?? "single"

	// The space a style below keeps from its text would show through a side leaving it out.
	const padding = kind === "nil" ? "0pt" : `${value.attributes.get("space") ?? "0"}pt`

	// None may keep the text off too: the translation's padding beside no line.
	if (kind === "nil" || kind === "none") return { border: "none", padding }

	const style = BORDER_STYLES[kind]
	const size = Number(value.attributes.get("sz") ?? "4")
	const color = value.attributes.get("color")
	const reading = `${kind} ${String(size)} ${color === undefined || color === "auto" ? "000000" : color.toLowerCase()}`
	const own = statedLine(stated.own, side)
	// The side's line as it is, else a double one as the nearest of its table's or the source's others are.
	const line =
		own?.reading === reading
			? own
			: kind === "double"
				? (stated.near?.(side, reading) ?? (stated.sheet === undefined ? undefined : doubleLinesOf(stated.sheet).get(reading)))
				: undefined

	if (line) return { border: line.border, lineWidths: line.lineWidths, padding }

	if (style === undefined || !Number.isFinite(size)) return undefined

	return {
		border: `${round(size / 8)}pt ${style} ${color === undefined || color === "auto" ? "#000000" : (hex(color) ?? "#000000")}`,
		padding
	}
}

// Borders of a paragraph or cell (pBdr, tcBorders children): fo:border-* (and fo:padding-* for a paragraph's). A double
// line only as the source states one.
export function borderAttributes(children: string, withPadding: boolean, stated: StatedBorders): [string, string][] | undefined {
	const out: [string, string][] = []

	for (const side of ["top", "left", "bottom", "right"] as const) {
		const match = new RegExp(
			`<(?:${side}|${side === "left" ? "start" : side === "right" ? "end" : side})((?: [a-zA-Z:]+="[^"]*")*)>`,
			"u"
		).exec(children)

		if (match === null) continue

		const attributes = new Map<string, string>()

		for (const pair of (match[1] ?? "").matchAll(/ ([a-zA-Z:]+)="([^"]*)"/gu))
			attributes.set(pair[1] ?? "", JSON.parse(`"${pair[2] ?? ""}"`) as string)

		const found = border({ attributes, children: "" }, side, stated)

		if (found === undefined) return undefined

		out.push([`fo:border-${side}`, found.border])

		if (found.lineWidths !== undefined) out.push([`style:border-line-width-${side}`, found.lineWidths])

		if (withPadding) out.push([`fo:padding-${side}`, found.padding])
	}

	return out
}

export const NO_STOPS: PropertyValue = { attributes: new Map(), children: "" }

// The w:tabs to write where the edit moved the stops a style's own style:tab-stops had replaced (`own`: undefined where it
// has none left). Without the element those of the styles below show, but where they count from its indent (`relative`).
export function restatedTabs(own: PropertyValue | undefined, relative: boolean): PropertyValue | undefined {
	return own ?? (relative ? NO_STOPS : undefined)
}

// The tab stops a paragraph or style shows: its own w:tabs over those the styles it is based on give (`inherited`), which
// ODF states whole. Inherited kinds ODF has no form for are left out.
export function effectiveTabs(inherited: PropertyValue | undefined, own: PropertyValue): PropertyValue {
	if (inherited === undefined) return own

	return mergeTabs(
		{ attributes: inherited.attributes, children: inherited.children.replace(/<tab(?: [a-zA-Z:]+="[^"]*")* val="(?:bar|num)">/gu, "") },
		own
	)
}

// style:tab-stops of `tabs` markup: an empty one keeps a style's stops from showing, none leaves them.
export function tabStopsMarkup(tabs: string | undefined): string {
	return tabs === undefined ? "" : tabs === "" ? "<style:tab-stops/>" : `<style:tab-stops>${tabs}</style:tab-stops>`
}

// What one paragraph property is in ODF: style:paragraph-properties attributes, tab stops as `tabs` markup, and the
// paragraph style's style:text-properties attributes it is (`text`).
export interface ParagraphAttributes {
	readonly attributes: [string, string][]
	readonly tabs?: string
	readonly text?: [string, string][]
}

// The ODF attributes of one paragraph property (pPr child).
export function paragraphAttributes(
	local: string,
	value: PropertyValue,
	context: { readonly tabsRelativeToIndent: boolean; readonly marginLeft: number; readonly stated?: StatedBorders | undefined }
): ParagraphAttributes | undefined {
	const attributes = value.attributes
	const val = attributes.get("val")

	switch (local) {
		case "pStyle":
		case "numPr":
		case "outlineLvl":
		case "rPr":
		case "sectPr":
			return { attributes: [] }
		case "keepNext":
			return { attributes: [["fo:keep-with-next", on(value) ? "always" : "auto"]] }
		case "keepLines":
			return { attributes: [["fo:keep-together", on(value) ? "always" : "auto"]] }
		case "pageBreakBefore":
			return { attributes: [["fo:break-before", on(value) ? "page" : "auto"]] }
		case "widowControl":
			return {
				attributes: [
					["fo:widows", on(value) ? "2" : "0"],
					["fo:orphans", on(value) ? "2" : "0"]
				]
			}
		case "pBdr": {
			const borders = borderAttributes(value.children, true, context.stated ?? { sheet: undefined })

			return borders === undefined ? undefined : { attributes: borders }
		}
		case "shd": {
			if (attributes.get("val") !== "clear" && attributes.get("val") !== "nil") return undefined

			const fill = attributes.get("fill")

			return {
				attributes: [["fo:background-color", fill === undefined || fill === "auto" ? "transparent" : (hex(fill) ?? "transparent")]]
			}
		}
		case "tabs": {
			let tabs = ""

			for (const stop of value.children.matchAll(/<tab((?: [a-zA-Z:]+="[^"]*")*)>/gu)) {
				const tab = new Map<string, string>()

				for (const pair of (stop[1] ?? "").matchAll(/ ([a-zA-Z:]+)="([^"]*)"/gu)) tab.set(pair[1] ?? "", pair[2] ?? "")

				const kind = tab.get("val") ?? "left"

				if (kind === "clear") continue
				if (kind === "bar" || kind === "num") return undefined

				const type =
					kind === "center" ? "center" : kind === "right" || kind === "end" ? "right" : kind === "decimal" ? "char" : "left"
				const at = Number(tab.get("pos") ?? "0") / 20 - (context.tabsRelativeToIndent ? context.marginLeft : 0)
				const leader = tab.get("leader")
				const leaderText =
					leader === "dot"
						? "."
						: leader === "hyphen"
							? "-"
							: leader === "underscore"
								? "_"
								: leader === "middleDot"
									? "·"
									: undefined

				tabs += `<style:tab-stop style:position="${round(at)}pt"${type === "left" ? "" : ` style:type="${type}"`}${type === "char" ? ' style:char="."' : ""}${leaderText === undefined ? "" : ` style:leader-style="solid" style:leader-text="${leaderText}"`}/>`
			}

			return { attributes: [], tabs }
		}
		case "suppressAutoHyphens":
			// A text property in ODF (fo:hyphenate on style:text-properties): the paragraph style's.
			return { attributes: [], text: [["fo:hyphenate", on(value) ? "false" : "true"]] }
		case "bidi":
			return { attributes: [["style:writing-mode", on(value) ? "rl-tb" : "lr-tb"]] }
		case "spacing": {
			const out: [string, string][] = []
			const before = points(attributes.get("before"))
			const after = points(attributes.get("after"))

			if (
				attributes.has("beforeAutospacing") ||
				attributes.has("afterAutospacing") ||
				attributes.has("beforeLines") ||
				attributes.has("afterLines")
			) {
				return undefined
			}

			if (before !== undefined) out.push(["fo:margin-top", before])
			if (after !== undefined) out.push(["fo:margin-bottom", after])

			const line = attributes.get("line")
			const rule = attributes.get("lineRule") ?? "auto"

			if (line !== undefined) {
				if (rule === "auto") out.push(["fo:line-height", `${round(Number(line) / 2.4)}%`])
				else if (rule === "exact") out.push(["fo:line-height", points(line) ?? "0pt"])
				else out.push(["style:line-height-at-least", points(line) ?? "0pt"])
			}

			return { attributes: out }
		}
		case "ind": {
			const left = Number(attributes.get("left") ?? "0") / 20
			const right = Number(attributes.get("right") ?? "0") / 20
			const first = Number(attributes.get("firstLine") ?? "0") / 20

			if (
				attributes.has("leftChars") ||
				attributes.has("rightChars") ||
				attributes.has("firstLineChars") ||
				attributes.has("hangingChars")
			) {
				return undefined
			}

			return {
				attributes: [
					["fo:margin-left", `${round(left)}pt`],
					["fo:margin-right", `${round(right)}pt`],
					["fo:text-indent", `${round(first)}pt`]
				]
			}
		}
		case "contextualSpacing":
			return { attributes: [["style:contextual-spacing", on(value) ? "true" : "false"]] }
		case "jc": {
			// Left and right as they are (a right-to-left paragraph's start is its right, Part 3 §20.223 fo:text-align):
			// the translation reads them back the same whatever the direction.
			const align =
				val === "center"
					? "center"
					: val === "both" || val === "distribute"
						? "justify"
						: val === "right" || val === "left" || val === "end"
							? val
							: "start"

			if (val === "distribute") return undefined

			return { attributes: [["fo:text-align", align]] }
		}
		case "textAlignment":
			return {
				attributes: [
					[
						"style:vertical-align",
						val === "center"
							? "middle"
							: val === "bottom"
								? "bottom"
								: val === "top"
									? "top"
									: val === "baseline"
										? "baseline"
										: "auto"
					]
				]
			}
		case "suppressLineNumbers":
			return { attributes: [["text:number-lines", on(value) ? "false" : "true"]] }
		case "snapToGrid":
		case "adjustRightInd":
		case "autoSpaceDE":
		case "autoSpaceDN":
		case "kinsoku":
		case "wordWrap":
		case "overflowPunct":
		case "topLinePunct":
			return on(value) ? undefined : { attributes: [] }
		default:
			return undefined
	}
}

// The paragraph style's text properties a paragraph property element is read from.
export function paragraphTextSources(local: string): readonly string[] {
	return local === "suppressAutoHyphens" ? ["fo:hyphenate"] : []
}

// The ODF attributes a paragraph property element is read from (removing it removes them).
export function paragraphSources(local: string): readonly string[] {
	switch (local) {
		case "keepNext":
			return ["fo:keep-with-next"]
		case "keepLines":
			return ["fo:keep-together"]
		case "pageBreakBefore":
			return ["fo:break-before"]
		case "widowControl":
			return ["fo:widows", "fo:orphans"]
		case "suppressLineNumbers":
			return ["text:number-lines"]
		case "pBdr":
			return SIDES.flatMap(side => [`fo:border-${side}`, `fo:padding-${side}`, `style:border-line-width-${side}`])
		case "shd":
			return ["fo:background-color"]
		case "suppressAutoHyphens":
			// Where earlier saves put it (no ODF attribute there); its own place is paragraphTextSources'.
			return ["fo:hyphenate"]
		case "bidi":
			return ["style:writing-mode"]
		case "spacing":
			return ["fo:margin-top", "fo:margin-bottom", "fo:line-height", "style:line-height-at-least", "style:line-spacing"]
		case "ind":
			return ["fo:margin-left", "fo:margin-right", "fo:text-indent"]
		case "contextualSpacing":
			return ["style:contextual-spacing", "loext:contextual-spacing"]
		case "jc":
			return ["fo:text-align"]
		case "textAlignment":
			return ["style:vertical-align"]
		default:
			return []
	}
}

export const SIDES = ["top", "left", "bottom", "right"] as const

// The ODF attributes a run property element is read from.
export function runSources(local: string): readonly string[] {
	switch (local) {
		case "rFonts":
			return [
				"style:font-name",
				"fo:font-family",
				"style:font-family-generic",
				"style:font-pitch",
				"style:font-charset",
				"style:font-name-asian",
				"style:font-family-asian",
				"style:font-family-generic-asian",
				"style:font-pitch-asian",
				"style:font-name-complex",
				"style:font-family-complex",
				"style:font-family-generic-complex",
				"style:font-pitch-complex"
			]
		case "b":
			return ["fo:font-weight", "style:font-weight-asian"]
		case "bCs":
			return ["style:font-weight-complex"]
		case "i":
			return ["fo:font-style", "style:font-style-asian"]
		case "iCs":
			return ["style:font-style-complex"]
		case "caps":
			return ["fo:text-transform"]
		case "smallCaps":
			return ["fo:font-variant"]
		case "strike":
		case "dstrike":
			return [
				"style:text-line-through-style",
				"style:text-line-through-type",
				"style:text-line-through-width",
				"style:text-line-through-color",
				"style:text-line-through-mode"
			]
		case "outline":
			return ["style:text-outline"]
		case "shadow":
			return ["fo:text-shadow"]
		case "emboss":
		case "imprint":
			return ["style:font-relief"]
		case "vanish":
			return ["text:display"]
		case "color":
			return ["fo:color", "style:use-window-font-color"]
		case "spacing":
			return ["fo:letter-spacing"]
		case "w":
			return ["style:text-scale"]
		case "position":
		case "vertAlign":
			return ["style:text-position"]
		case "sz":
			return ["fo:font-size", "style:font-size-asian"]
		case "szCs":
			return ["style:font-size-complex"]
		case "u":
			return [
				"style:text-underline-style",
				"style:text-underline-type",
				"style:text-underline-width",
				"style:text-underline-color",
				"style:text-underline-mode"
			]
		case "shd":
			return ["fo:background-color"]
		case "em":
			return ["style:text-emphasize"]
		case "lang":
			return [
				"fo:language",
				"fo:country",
				"fo:script",
				"style:language-asian",
				"style:country-asian",
				"style:language-complex",
				"style:country-complex",
				"style:rfc-language-tag"
			]
		default:
			return []
	}
}
