import type * as Mupdf from "mupdf"
import type { CropMargins } from "../../../core/pdfedit/crop"
import type { RedactionMark } from "../../../core/pdfedit/redactVerify"
import { referenceAnnotations } from "../annotations/shared"
import { cropPages, cropPagesToContent, outsideCropRects } from "../pages/index"
import { takeIndex } from "../redact/documentIndex"
import { applyPageRedactions, markArea, markText, pageRedactionMarks, removeRedactionMark } from "../redact/index"
import { recordRedaction, type RedactedRegions } from "./redact"
import type { MupdfModule } from "../protocol"
import { isPageList, isRecord, type PdfCommandTable } from "./types"

// Cropping: a crop box set from margins (points off each side of each page as it shows), each page fitted to what it
// draws ("Remove white margins"), and a crop that also deletes what lies outside it. Cropping alone hides content
// (it stays in the file); the deleting one marks the outside as redaction areas and applies them through the
// redaction block (drawings touching the outside go whole, text and image pixels there go), then crops. Pending
// redaction marks the user made on those pages are set aside meanwhile and put back, so only the outside is applied.

// Points: a margin or padding no page reaches (MuPDF's page limit is 14 400 pt a side).
const MAX_POINTS = 100_000

export interface PdfCropCommands {
	"crop.set": { readonly pages: readonly number[]; readonly margins: CropMargins }
	"crop.toContent": { readonly pages: readonly number[]; readonly padding: number }
	"crop.removeOutside": { readonly pages: readonly number[]; readonly margins: CropMargins }
}

function isPoints(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= MAX_POINTS
}

function parsePages(args: unknown): readonly number[] | null {
	if (!isRecord(args)) return null

	const pages = args["pages"]

	return isPageList(pages) ? pages : null
}

function parseMargins(args: unknown): { readonly pages: readonly number[]; readonly margins: CropMargins } | null {
	const pages = parsePages(args)
	const margins = isRecord(args) ? args["margins"] : undefined

	if (pages === null || !isRecord(margins)) return null

	const { left, top, right, bottom } = margins

	return isPoints(left) && isPoints(top) && isPoints(right) && isPoints(bottom) ? { pages, margins: { left, top, right, bottom } } : null
}

// Deletes what lies outside `margins`' crop on each page; returns the pages that changed (a form field's other widgets
// on other pages lose a removed value too) and the regions redacted on each, which the save's redaction check proves
// gone like any area redaction.
function removeOutside(
	mupdf: MupdfModule,
	document: Mupdf.PDFDocument,
	pages: readonly number[],
	margins: CropMargins
): { readonly changed: number[]; readonly redacted: RedactedRegions[] } {
	const changed = new Set<number>()
	const redacted: RedactedRegions[] = []
	const { index: shared, keep } = takeIndex(document)

	for (const [index, rects] of outsideCropRects(document, pages, margins)) {
		if (rects.length === 0) continue

		referenceAnnotations(document, index)

		let page = document.loadPage(index)
		const pending: RedactionMark[] = pageRedactionMarks(page, index)

		for (const mark of pending) removeRedactionMark(page, mark.id)
		for (const rect of rects) markArea(page, rect)

		page.destroy()

		const applied = applyPageRedactions(mupdf, document, index, { removeAnnotations: true }, shared)

		for (const other of applied.pages) changed.add(other)

		redacted.push({ page: index, regions: applied.regions, hidden: applied.hidden })

		page = document.loadPage(index)

		for (const mark of pending) {
			if (mark.kind === "text") markText(page, mark.quads)
			else markArea(page, mark.rect)
		}

		page.destroy()
		changed.add(index)
	}

	shared.emptyAllRemoved()

	if (redacted.length > 0) keep()

	return { changed: [...changed], redacted }
}

function sorted(pages: Iterable<number>): number[] {
	return [...new Set(pages)].sort((a, b) => a - b)
}

export const CROP_COMMANDS: PdfCommandTable<PdfCropCommands> = {
	"crop.set": {
		tool: "pages",
		parse: parseMargins,
		run: (context, { pages, margins }) => [...cropPages(context.document, pages, margins).touched]
	},
	"crop.toContent": {
		tool: "pages",
		parse: args => {
			const pages = parsePages(args)
			const padding = isRecord(args) ? args["padding"] : undefined

			return pages !== null && isPoints(padding) ? { pages, padding } : null
		},
		run: (context, { pages, padding }) => [...cropPagesToContent(context.mupdf, context.document, pages, padding).touched]
	},
	"crop.removeOutside": {
		tool: "content",
		// What was outside stays in the file's earlier versions.
		removesContent: true,
		parse: parseMargins,
		run: (context, args) => {
			const { pages, margins } = args
			const removed = removeOutside(context.mupdf, context.document, pages, margins)

			recordRedaction(context.document, args, removed.redacted)

			return sorted([...removed.changed, ...cropPages(context.document, pages, margins).touched])
		}
	}
}
