import { loadPdfOutline, resolveDestination, type PdfDocument } from "@filen/office/dom/pdf"
import { cropScopePages, type CropMargins, type CropRect } from "@filen/office/core/pdfedit/crop"
import type { PdfCropDraft, PdfCropOptions } from "@/features/pdf/pages/pagesController"

// Plain helpers of the page surfaces: where the top-level bookmarks start (Split by bookmarks), the browser's file
// picker opened from a click, the crop drawn on a turned view as the page's own margins, and the pages it applies to.

// Top-level bookmarks looked up past one per page: a few bookmarks sharing a page are common, thousands are not.
export const BOOKMARK_STARTS_SLACK = 1000

// The 0-based first page of each top-level bookmark, in order, without repeats (bookmarks going nowhere skipped). Each
// lookup is a round trip to the document, so it stops once every page starts one, or after one lookup per page plus
// BOOKMARK_STARTS_SLACK.
export async function bookmarkStarts(document: PdfDocument): Promise<number[]> {
	const outline = await loadPdfOutline(document).catch(() => [])
	const pages: number[] = []
	const seen = new Set<number>()
	let lookups = document.numPages + BOOKMARK_STARTS_SLACK

	for (const item of outline) {
		if (pages.length >= document.numPages || lookups <= 0) break
		if (item.depth !== 0 || item.dest === null) continue

		lookups--

		const target = await resolveDestination(document, item.dest)

		if (target !== null && !seen.has(target.page - 1)) {
			seen.add(target.page - 1)
			pages.push(target.page - 1)
		}
	}

	return pages
}

// Opens the browser's file picker (from a click, which lets it open) and hands on the file chosen.
export function pickFile(accept: string, onPick: (file: File) => void): void {
	const input = document.createElement("input")

	input.type = "file"
	input.accept = accept
	input.addEventListener(
		"change",
		() => {
			const file = input.files?.[0]

			if (file !== undefined) onPick(file)
		},
		{ once: true }
	)
	input.click()
}

// Whether page `index` (0-based) shows in the pages' scroller at all.
export function pageShown(scroller: HTMLElement | null, index: number): boolean {
	const page = scroller?.querySelector(`[data-page="${String(index + 1)}"]`)

	if (scroller === null || page === null || page === undefined) return false

	const box = page.getBoundingClientRect()
	const view = scroller.getBoundingClientRect()

	return box.bottom > view.top && box.top < view.bottom
}

// The margins a crop drawn on the page as the view shows it (turned by `viewRotation` on top of the page's own
// rotation) takes off the page as it shows without the view's turn: a quarter turn clockwise brings the page's top edge
// to the right, and so on.
export function unrotateMargins(margins: CropMargins, viewRotation: number): CropMargins {
	const turn = (((Math.round(viewRotation / 90) * 90) % 360) + 360) % 360
	const { left, top, right, bottom } = margins

	switch (turn) {
		case 90:
			return { top: right, right: bottom, bottom: left, left: top }
		case 180:
			return { top: bottom, right: left, bottom: top, left: right }
		case 270:
			return { top: left, left: bottom, bottom: right, right: top }
		default:
			return margins
	}
}

// The margins `rect` leaves of `bounds`, rounded to a hundredth of a point and never negative.
export function cropMargins(bounds: CropRect, rect: CropRect): CropMargins {
	const round = (value: number): number => Math.max(0, Math.round(value * 100) / 100)

	return {
		left: round(rect[0] - bounds[0]),
		top: round(rect[1] - bounds[1]),
		right: round(bounds[2] - rect[2]),
		bottom: round(bounds[3] - rect[3])
	}
}

export function hasMargins(margins: CropMargins): boolean {
	return margins.left > 0 || margins.top > 0 || margins.right > 0 || margins.bottom > 0
}

// The crop drawn on `page` in the view's present turn, null when none is: one drawn on another page, or before the view
// was turned, says nothing about this page as it shows.
export function pageCrop(crop: PdfCropDraft | null, page: number, viewRotation: number): PdfCropDraft | null {
	return crop?.page === page && crop.viewRotation === viewRotation ? crop : null
}

// Points two readings of one page's box differ by at most (pdf.js's and the editor's).
const BOX_TOLERANCE = 0.5

export function sameBox(a: CropRect, b: CropRect): boolean {
	return a.every((value, index) => Math.abs(value - (b[index] ?? 0)) <= BOX_TOLERANCE)
}

// The scope in effect: "selected" is offered for two pages or more, and is this page once fewer are selected.
export function cropScope(options: PdfCropOptions, selected: readonly number[]): PdfCropOptions["scope"] {
	return options.scope === "selected" && selected.length < 2 ? "current" : options.scope
}

// The 0-based pages the crop bar's choices mean, null when the typed range cannot be read.
export function cropPages(options: PdfCropOptions, count: number, current: number, selected: readonly number[]): number[] | null {
	const kind = cropScope(options, selected)

	return cropScopePages(kind === "range" ? { kind, text: options.range } : { kind }, count, current, selected)
}
