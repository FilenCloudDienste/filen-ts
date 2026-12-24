import type { PagedEditor } from "@filen/office/core/docx/paged"
import type { ReviewLayout } from "@/features/preview/components/docxReview.logic"

// Space between a change's card and what it stands at, and between the card and the view's sides (px).
const CARD_GAP = 6
const CARD_EDGE = 8

// What a change's card stands at, in content px: the caret's line, or a box around the pointer.
export interface CardAnchor {
	readonly x: number
	readonly top: number
	readonly height: number
}

interface CardView {
	readonly left: number
	readonly top: number
	readonly width: number
	readonly height: number
}

// The caret in the scrolled content, or undefined while its page is not among the pages in view.
export function caretAnchor(editor: PagedEditor, layout: ReviewLayout, zoom: number): CardAnchor | undefined {
	const caret = editor.caret()
	const frame = caret === undefined ? undefined : layout.frames.find(candidate => candidate.index === caret.page)

	return caret === undefined || frame === undefined
		? undefined
		: { x: frame.left + caret.x * zoom, top: frame.top + caret.top * zoom, height: caret.height * zoom }
}

// Where a card of `size` stands: below its anchor, above it where the view has no room below but has above, inside
// the view's sides. Its top is not kept inside the view: the view may be about to scroll to the anchor.
export function placeChangeCard(
	anchor: CardAnchor,
	size: { readonly width: number; readonly height: number },
	view: CardView
): { left: number; top: number } {
	const below = anchor.top + anchor.height + CARD_GAP
	const above = anchor.top - CARD_GAP - size.height

	return {
		left: Math.max(view.left + CARD_EDGE, Math.min(anchor.x, view.left + view.width - size.width - CARD_EDGE)),
		top: below + size.height > view.top + view.height && above >= view.top ? above : below
	}
}
