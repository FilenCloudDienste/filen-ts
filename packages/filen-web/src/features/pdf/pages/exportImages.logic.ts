import { parsePageRanges, pageRangesPages } from "@filen/office/core/pdfedit/pageRanges"
import type { PdfPageImageFormat } from "@filen/office/core/pdfedit"

// The Export as images dialog's form: which pages (all, the rail's selection, typed ranges), the picture format and
// the resolution.

export type ExportImagesSource = "all" | "selected" | "range"

export const PDF_EXPORT_IMAGE_DPIS: readonly number[] = [72, 150, 300]

export interface ExportImagesForm {
	readonly source: ExportImagesSource
	readonly range: string
	readonly format: PdfPageImageFormat
	readonly dpi: number
}

export function defaultExportImagesForm(hasSelection: boolean): ExportImagesForm {
	return { source: hasSelection ? "selected" : "all", range: "", format: "png", dpi: 150 }
}

// The 0-based pages to export, in page order; null when none are chosen or the typed pages cannot be read.
export function exportImagesPages(form: ExportImagesForm, count: number, selected: readonly number[]): number[] | null {
	if (form.source === "all") return count > 0 ? Array.from({ length: count }, (_, index) => index) : null
	if (form.source === "selected") return selected.length > 0 ? [...new Set(selected)].sort((a, b) => a - b) : null

	const parsed = parsePageRanges(form.range, count)

	if (!parsed.ok || parsed.ranges.length === 0) return null

	return Array.from(pageRangesPages(parsed.ranges), page => page - 1)
}
