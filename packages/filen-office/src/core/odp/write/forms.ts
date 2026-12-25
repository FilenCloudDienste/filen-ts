import { refused, type ParaProps, type Refused } from "../../presentation/model"
import { NEAR_NUMBERINGS, NUMBERING_ALIASES, ODF_NUMBERINGS } from "../read/text"
import { escapeAttribute } from "../../xml/index"
import { isRefused } from "../../presentation/refusal"
import { hexColor, percent } from "./styles"

// Which values of a text and a table cell ODF has a form for, and that form: what the emitters write them by and what a
// command is judged by before it is applied (core/presentation/edit/odpRefusal.ts).

const TAB = 0x09

// Characters XML 1.0 cannot hold (§2.2), and line breaks inside a run (a break is a br run).
export const UNWRITABLE = {
	test(text: string): boolean {
		for (let k = 0; k < text.length; k++) {
			const code = text.charCodeAt(k)

			if ((code < 0x20 && code !== TAB) || code === 0xfffe || code === 0xffff) return true
		}

		return false
	}
}

const FIELD_ELEMENTS: Readonly<Record<string, string>> = {
	slidenum: "text:page-number",
	"odf:page-count": "text:page-count"
}

export function fieldElement(type: string): string | undefined {
	if (FIELD_ELEMENTS[type] !== undefined) return FIELD_ELEMENTS[type]
	// datetime10 to datetime13 are time formats (ST_TextField); the rest, date plus time included, are dates.
	if (/^datetime1[0-3]$/u.test(type)) return "text:time"
	if (/^datetime(?:\d*|FigureOut)$/u.test(type)) return "text:date"
	if (/^odf:[a-z-]+$/u.test(type)) return `text:${type.slice(4)}`

	return undefined
}

// ST_TextAutonumberScheme values ODF numbering reads back as (read/text.ts ODF_NUMBERINGS): format, prefix, suffix.
// A scheme held only as another is refused (the conversion writes it as that one, emit through fresh.ts).
export const SCHEMES: ReadonlyMap<string, readonly [string, string, string]> = new Map(
	[...ODF_NUMBERINGS].filter(([scheme]) => !NEAR_NUMBERINGS.has(scheme) && !NUMBERING_ALIASES.has(scheme))
)

// What a list label's text properties are made from.
type Label = { readonly [K in "bullet" | "buClr" | "buSz" | "buFont"]?: ParaProps[K] | undefined }

// The text properties (as attributes) of a list label: its colour, a character's font and its size.
export function labelAttributes({ bullet, buClr, buSz, buFont }: Label): string[] | Refused {
	const out: string[] = []

	if (bullet === undefined || bullet.kind === "none") return out

	if (buClr !== undefined && buClr !== "text") {
		const color = hexColor(buClr)

		if (isRefused(color)) return color

		out.push(`fo:color="${color}"`)
	}

	if (bullet.kind === "char" && buFont !== undefined && buFont !== "text")
		out.push(`fo:font-family="${escapeAttribute(buFont.typeface)}"`)

	// The label's size as its text properties' fo:font-size (§20.183), a percentage of the text's: LibreOffice Impress
	// reads a label's size there only (it ignores text:bullet-relative-size, and draws a bullet or number without one
	// tiny), so a label the size of its text is written 100%.
	if (buSz !== undefined && buSz !== "text") {
		if (!("pct" in buSz)) return refused("unsupported", "a bullet size in points")

		out.push(`fo:font-size="${percent(buSz.pct / 1000)}"`)
	} else if (bullet.kind === "char" || bullet.kind === "autoNum") out.push('fo:font-size="100%"')

	return out
}

// A table cell's text direction as the turn of its text (§20.339 style:rotation-angle, counter-clockwise degrees).
export const CELL_ROTATIONS: ReadonlyMap<string, string> = new Map([
	["horz", "0"],
	["vert", "270"],
	["eaVert", "270"],
	["mongolianVert", "270"],
	["vert270", "90"]
])
