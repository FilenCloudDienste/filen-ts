import { DEFAULT_SLIDE_GRID, type DeckOp, type SlideViewAids } from "@filen/office/core/presentation"
import type { OpenInfo } from "@filen/office/dom/presentation"
import type { DocxLengthUnit } from "@/features/preview/components/docxEditor.logic"

// The Grid and Guides dialog's arithmetic: the deck's aids as OpenInfo has them, the op that saves new ones, and the
// grid spacing typed in inches or centimetres.

const EMU_PER_INCH = 914_400
const EMU_PER_CM = 360_000
// The spacing a grid may be given here: 0.01 in to 2 in (PowerPoint's range).
export const MIN_GRID_EMU = 9_144
export const MAX_GRID_EMU = 1_828_800

const NO_GUIDES: SlideViewAids["guides"] = []

export function viewAidsOf(info: Pick<OpenInfo, "grid" | "guides" | "showGuides">): SlideViewAids {
	return { grid: info.grid ?? DEFAULT_SLIDE_GRID, guides: info.guides ?? NO_GUIDES, showGuides: info.showGuides ?? false }
}

export function viewAidsOp(aids: SlideViewAids): DeckOp {
	return { family: "presentation", kind: "setViewAids", aids }
}

function emuPer(unit: DocxLengthUnit): number {
	return unit === "in" ? EMU_PER_INCH : EMU_PER_CM
}

// EMU as `unit`, at most three decimals.
export function gridSpacingText(emu: number, unit: DocxLengthUnit): string {
	return String(Math.round((emu / emuPer(unit)) * 1000) / 1000)
}

// Typed spacing as EMU; undefined for text that is no number or outside MIN_GRID_EMU..MAX_GRID_EMU.
export function parseGridSpacing(text: string, unit: DocxLengthUnit): number | undefined {
	const trimmed = text.trim().replace(",", ".")

	if (!/^\d*\.?\d+$/u.test(trimmed)) return undefined

	const emu = Math.round(Number(trimmed) * emuPer(unit))

	return emu >= MIN_GRID_EMU && emu <= MAX_GRID_EMU ? emu : undefined
}

// The spacing a submitted text gives: the deck's own while the text still shows it (a file's value outside the
// range typed here is kept), else the typed one.
export function submittedSpacing(text: string, current: number, unit: DocxLengthUnit): number | undefined {
	return text.trim() === gridSpacingText(current, unit) ? current : parseGridSpacing(text, unit)
}

// A length (EMU, its sign dropped) in `unit` for the rulers' and guides' readouts: the number as the browser's region
// writes it, the unit in the UI language.
export function lengthReadout(emu: number, unit: DocxLengthUnit, language: string): string {
	const length = Math.abs(emu) / emuPer(unit)
	const number = new Intl.NumberFormat(undefined, { maximumFractionDigits: 2 }).format(length)

	// Ungrouped, so the integer is one part; the same decimals as `number`, so the unit has its plural.
	return new Intl.NumberFormat(language, {
		style: "unit",
		unit: unit === "in" ? "inch" : "centimeter",
		maximumFractionDigits: 2,
		useGrouping: false
	})
		.formatToParts(length)
		.map(({ type, value }) => (type === "integer" ? number : type === "decimal" || type === "fraction" ? "" : value))
		.join("")
}
