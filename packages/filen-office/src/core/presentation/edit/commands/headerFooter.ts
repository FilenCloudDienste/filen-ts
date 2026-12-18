import type { SlideRef } from "../../model"
import type { SlideRender } from "../../output"
import type { DeckOp, FooterPlaceholderType, HeaderFooterSettings } from "../ops"
import { fieldText } from "../../text/fields"

export { dateFieldFormat } from "../apply/headerFooter"

// Header and Footer (PowerPoint's Insert ▸ Header & Footer, Slide Number, Date & Time) from what the page holds: the
// thirteen date formats of the Date and Time list, what the slide in view shows, and the op for the chosen slides.

// a:fld types of the Date and Time list (ECMA-376 §21.1.2.2.4), in its order.
export const DATE_FIELD_TYPES: readonly string[] = Array.from({ length: 13 }, (_, index) => `datetime${String(index + 1)}`)

// A date format as the list shows it, at `now` in `locale` (else as US English writes it).
export function dateFieldPreview(type: string, now: Date, locale?: string): string {
	return fieldText(type, "", { now }, locale)
}

// The footer placeholders the slide shows (its own, as its render's boxes name them).
export function shownFooters(render: SlideRender | undefined): ReadonlySet<FooterPlaceholderType> {
	const out = new Set<FooterPlaceholderType>()

	for (const layer of render?.layers ?? []) {
		const type = layer.box?.placeholder?.type

		if (type === "dt" || type === "ftr" || type === "sldNum") out.add(type)
	}

	return out
}

// The op for `slides` (the selected ones for Apply, every slide for Apply to All); undefined when there are none.
export function headerFooterOp(slides: readonly SlideRef[], settings: HeaderFooterSettings): DeckOp | undefined {
	return slides.length === 0 ? undefined : { family: "slide", kind: "setHeaderFooter", slides: [...slides], settings }
}
