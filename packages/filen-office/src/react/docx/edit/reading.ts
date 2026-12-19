// How the editing views read to assistive technology: the words for references the text shows as no text, and a
// paragraph's heading level.

// What a screen reader announces for references the editing views hold as no text.
export interface DocxReadingLabels {
	readonly footnote: string
	readonly endnote: string
	readonly comment: string
}

export const DOCX_READING_LABELS: DocxReadingLabels = { footnote: "Footnote", endnote: "Endnote", comment: "Comment" }

export function sameReadingLabels(a: DocxReadingLabels, b: DocxReadingLabels): boolean {
	return a === b || (a.footnote === b.footnote && a.endnote === b.endnote && a.comment === b.comment)
}

// A paragraph with an outline level (w:outlineLvl 0–8) is a heading of that level; 9 or none is body text. The
// element is written only when its level changed.
export function showHeadingLevel(dom: HTMLElement, level: number | undefined): void {
	const shown = level !== undefined && level >= 0 && level < 9 ? String(level + 1) : null

	if (dom.getAttribute("aria-level") === shown) return

	if (shown === null) {
		dom.removeAttribute("role")
		dom.removeAttribute("aria-level")
	} else {
		dom.setAttribute("role", "heading")
		dom.setAttribute("aria-level", shown)
	}
}
