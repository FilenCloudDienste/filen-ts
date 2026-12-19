// The lines of a multi-line border (ST_Border, ECMA-376 Part 1 §17.18.2) across its drawn width (borderWidth):
// alternating line and gap shares summing to 1, in order from the top (horizontal) or left (vertical) edge,
// whichever side of a box the border is on, as Word draws them. Undefined for styles a single stroke (or CSS
// double) draws. Word does not publish the shares: thin and thick lines keep a fixed proportion per gap size.
const THIN_THICK_SMALL_GAP: readonly number[] = [0.25, 0.125, 0.625]
const THIN_THICK_MEDIUM_GAP: readonly number[] = [0.25, 0.25, 0.5]
const THIN_THICK_LARGE_GAP: readonly number[] = [0.2, 0.5, 0.3]
const THICK_THIN_SMALL_GAP: readonly number[] = [0.625, 0.125, 0.25]
const THICK_THIN_MEDIUM_GAP: readonly number[] = [0.5, 0.25, 0.25]
const THICK_THIN_LARGE_GAP: readonly number[] = [0.3, 0.5, 0.2]
const TRIPLE: readonly number[] = [0.2, 0.2, 0.2, 0.2, 0.2]
// An art border's band, its picture not drawn: outlined by a thin line along each edge.
const ART: readonly number[] = [0.1, 0.8, 0.1]

// The ST_Border line styles; every other value names an art border, a picture repeated along a page border
// (w:pgBorders), whose w:sz is in points (1 to 31) rather than eighths of a point.
const LINE_STYLES: ReadonlySet<string> = new Set([
	"nil",
	"none",
	"single",
	"thick",
	"double",
	"dotted",
	"dashed",
	"dotDash",
	"dotDotDash",
	"triple",
	"thinThickSmallGap",
	"thickThinSmallGap",
	"thinThickThinSmallGap",
	"thinThickMediumGap",
	"thickThinMediumGap",
	"thinThickThinMediumGap",
	"thinThickLargeGap",
	"thickThinLargeGap",
	"thinThickThinLargeGap",
	"wave",
	"doubleWave",
	"dashSmallGap",
	"dashDotStroked",
	"threeDEmboss",
	"threeDEngrave",
	"outset",
	"inset"
])

export function artBorder(style: string): boolean {
	return !LINE_STYLES.has(style)
}

export function borderLines(style: string): readonly number[] | undefined {
	switch (style) {
		case "triple":
			return TRIPLE
		case "thinThickSmallGap":
			return THIN_THICK_SMALL_GAP
		case "thickThinSmallGap":
			return THICK_THIN_SMALL_GAP
		case "thinThickMediumGap":
			return THIN_THICK_MEDIUM_GAP
		case "thickThinMediumGap":
			return THICK_THIN_MEDIUM_GAP
		case "thinThickLargeGap":
			return THIN_THICK_LARGE_GAP
		case "thickThinLargeGap":
			return THICK_THIN_LARGE_GAP
		default:
			return artBorder(style) ? ART : undefined
	}
}
