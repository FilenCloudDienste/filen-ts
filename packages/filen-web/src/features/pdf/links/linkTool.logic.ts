import type { PdfLinkDestination, PdfLinkInfo, PdfLinkTarget, PdfRect } from "@filen/office/core/pdfedit/annotations"
import { outlinePath, type PdfOutlineItem } from "@filen/office/dom/pdf"
import type { RectSize } from "@filen/office/react/pdfedit/tools"
import { classifyLink } from "@filen/shared/linkPolicy"
import { pdfToolState } from "@/features/pdf/tools/toolState"

// The link tool's choices: where a link goes, read from and written to its dialog's fields, and the link being made or
// changed (shared by the tool's page overlays and its panel, which holds the dialog).

// A link drawn by a click or placed from the keyboard, in points.
export const LINK_SIZE: RectSize = { width: 120, height: 24 }

export type LinkKind = "uri" | "page" | "bookmark"

export const LINK_KINDS: readonly LinkKind[] = ["uri", "page", "bookmark"]

export interface LinkForm {
	readonly kind: LinkKind
	readonly uri: string
	// The 1-based page number as typed.
	readonly page: string
	// The chosen bookmark's place in the flattened outline, null before one is chosen.
	readonly bookmark: number | null
}

// The dialog's link: a new one over `rect` of `page`, or one of the page's links.
export type LinkEditing =
	| { readonly kind: "new"; readonly page: number; readonly rect: PdfRect }
	| { readonly kind: "edit"; readonly link: PdfLinkInfo }

export const linkEditing = pdfToolState<LinkEditing | null>(null)

// The fields as a link's current target fills them (a new link: an empty address).
export function linkForm(target: PdfLinkTarget | null): LinkForm {
	if (target?.kind === "page") return { kind: "page", uri: "", page: String(target.page + 1), bookmark: null }

	return { kind: "uri", uri: target?.kind === "uri" ? target.uri : "", page: "", bookmark: null }
}

// A host name typed without a scheme ("example.com/docs"): a web address.
const BARE_HOST = /^[\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)+(?::\d+)?(?:[/?#]\S*)?$/u
// An email address typed without "mailto:".
const BARE_EMAIL = /^[^\s@/:]+@[^\s@/:]+\.[^\s@/:]+$/u

// The address as the link takes it: the shared link policy's URL, "https://" before a bare host name and "mailto:"
// before a bare email address; null when the policy refuses it.
export function linkUrl(typed: string): string | null {
	const value = typed.trim()
	const candidate = BARE_EMAIL.test(value) ? `mailto:${value}` : BARE_HOST.test(value) ? `https://${value}` : value
	const verdict = classifyLink(candidate)

	return verdict.kind === "external" ? verdict.url : null
}

// The 0-based page a typed page number names, null when it is not one of the document's.
export function linkPage(typed: string, pageCount: number): number | null {
	const value = typed.trim()

	if (!/^\d+$/u.test(value)) return null

	const page = Number(value)

	return page >= 1 && page <= pageCount ? page - 1 : null
}

// Where the fields say the link goes, null while they name nowhere valid.
export function linkDestination(form: LinkForm, pageCount: number, bookmarks: readonly PdfOutlineItem[]): PdfLinkDestination | null {
	switch (form.kind) {
		case "uri": {
			const uri = linkUrl(form.uri)

			return uri === null ? null : { kind: "uri", uri }
		}
		case "page": {
			const page = linkPage(form.page, pageCount)

			return page === null ? null : { kind: "page", page }
		}
		case "bookmark": {
			const item = form.bookmark === null ? undefined : bookmarks[form.bookmark]

			return form.bookmark === null || item?.dest == null
				? null
				: { kind: "bookmark", path: outlinePath(bookmarks, form.bookmark), was: item.title }
		}
	}
}

// The most bookmarks the dialog's list offers at once: an outline may hold far more, and a plain list mounts every
// entry. The filter field reaches the rest.
export const LINK_BOOKMARK_LIMIT = 1000

export interface LinkBookmarkChoice {
	readonly item: PdfOutlineItem
	// Its place in the flattened outline.
	readonly index: number
}

// The bookmarks a link may go to (those with a destination) whose title holds `filter` (any case): the first
// LINK_BOOKMARK_LIMIT of them, how many more match, and how many there are in all.
export function linkBookmarkChoices(
	bookmarks: readonly PdfOutlineItem[],
	filter: string
): {
	readonly choices: readonly LinkBookmarkChoice[]
	readonly more: number
	readonly total: number
} {
	const needle = filter.trim().toLocaleLowerCase()
	const choices: LinkBookmarkChoice[] = []
	let more = 0
	let total = 0

	for (const [index, item] of bookmarks.entries()) {
		if (item.dest === null) continue

		total++

		if (needle !== "" && !item.title.toLocaleLowerCase().includes(needle)) continue

		if (choices.length < LINK_BOOKMARK_LIMIT) choices.push({ item, index })
		else more++
	}

	return { choices, more, total }
}

// A link moved by `dx`, `dy` (page space), kept on the page.
export function movedLinkRect(rect: PdfRect, dx: number, dy: number, box: PdfRect): PdfRect {
	const width = rect[2] - rect[0]
	const height = rect[3] - rect[1]
	const x = Math.min(Math.max(rect[0] + dx, box[0]), Math.max(box[0], box[2] - width))
	const y = Math.min(Math.max(rect[1] + dy, box[1]), Math.max(box[1], box[3] - height))

	return [x, y, x + width, y + height]
}
