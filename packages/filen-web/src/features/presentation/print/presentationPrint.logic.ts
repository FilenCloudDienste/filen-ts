import { pageRangesPages, parsePageRanges } from "@filen/office/core/pdfedit/pageRanges"
import type { HandoutsPerPage, SlideRef } from "@filen/office/core/presentation"
import type { PrintLayout } from "@/features/presentation/print/printDeck"

// The presentation print dialog's choices and the slides they take: what prints (full-page slides, notes pages,
// handouts of 1, 2, 3, 4, 6 or 9 per page), which slides (all, the current one, typed numbers such as "1-3, 7"),
// whether hidden ones print, grayscale and a frame around each slide.

export type PrintWhat = "slides" | "notes" | "handouts"

export type PrintScope = "all" | "current" | "range"

export interface PresentationPrintForm {
	readonly what: PrintWhat
	readonly perPage: HandoutsPerPage
	readonly scope: PrintScope
	readonly range: string
	readonly hidden: boolean
	readonly grayscale: boolean
	readonly frame: boolean
}

export const DEFAULT_PRINT_FORM: PresentationPrintForm = {
	what: "slides",
	perPage: 6,
	scope: "all",
	range: "",
	hidden: false,
	grayscale: false,
	frame: false
}

export interface PrintableSlide {
	readonly ref: SlideRef
	readonly hidden: boolean
}

// The slides the choices take, in deck order (numbers count every slide, hidden ones too); null where they take none
// or the typed numbers are not slides of the deck. The current slide prints even when hidden, as it was asked for by
// name; all and typed numbers leave hidden slides out unless they are asked for.
export function printedSlides(
	form: PresentationPrintForm,
	slides: readonly PrintableSlide[],
	current: SlideRef | undefined
): readonly SlideRef[] | null {
	if (form.scope === "current") return current !== undefined && slides.some(slide => slide.ref === current) ? [current] : null

	const out: SlideRef[] = []
	const take = (slide: PrintableSlide | undefined): void => {
		if (slide !== undefined && (form.hidden || !slide.hidden)) out.push(slide.ref)
	}

	if (form.scope === "all") {
		for (const slide of slides) take(slide)
	} else {
		const parsed = parsePageRanges(form.range, slides.length)

		if (!parsed.ok) return null

		for (const number of pageRangesPages(parsed.ranges)) take(slides[number - 1])
	}

	return out.length === 0 ? null : out
}

export function printLayout(form: PresentationPrintForm): PrintLayout {
	return form.what === "handouts" ? { kind: "handouts", perPage: form.perPage } : { kind: form.what }
}

// Sheets the print makes of `count` slides.
export function printSheets(form: PresentationPrintForm, count: number): number {
	return form.what === "handouts" ? Math.ceil(count / form.perPage) : count
}
