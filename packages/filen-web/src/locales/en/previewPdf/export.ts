// "preview" namespace, PDF editor — exporting: Reduce file size (a smaller copy) and Export as images (pages saved as
// picture files). Spread into preview.ts; same catalog rules.
export const previewPdfExport = {
	/** PDF editor — Tools tab button that opens the Reduce file size dialog */
	previewPdfReduceMenu: "Reduce file size…",
	/** Reduce file size dialog — title */
	previewPdfReduceTitle: "Reduce file size",
	/** Reduce file size dialog — description under the title: a smaller copy is saved, this PDF stays */
	previewPdfReduceDescription:
		"Saves a smaller copy beside this PDF: pictures are scaled down to the quality chosen and recompressed. This PDF doesn't change.",
	/** Reduce file size dialog — label of the choice of picture quality */
	previewPdfReduceQuality: "Picture quality",
	/** Reduce file size dialog — the highest quality choice */
	previewPdfReduceHigh: "High (300 ppi)",
	/** Reduce file size dialog — note under the high quality choice */
	previewPdfReduceHighNote: "For printing.",
	/** Reduce file size dialog — the middle quality choice */
	previewPdfReduceBalanced: "Balanced (150 ppi)",
	/** Reduce file size dialog — note under the middle quality choice */
	previewPdfReduceBalancedNote: "For reading on screen.",
	/** Reduce file size dialog — the smallest file choice */
	previewPdfReduceSmall: "Smallest (96 ppi)",
	/** Reduce file size dialog — note under the smallest file choice */
	previewPdfReduceSmallNote: "For sharing by email. Small text in pictures may blur.",
	/** Reduce file size dialog — what the copy does not carry over */
	previewPdfReduceKeeps:
		"The copy keeps the pages, form fields, links, bookmarks, layers, page numbering and document properties, but not attached files, accessibility tags or document scripts.",
	/** Reduce file size dialog — the button that makes the smaller copy */
	previewPdfReduceSubmit: "Save smaller copy",
	/** Reduce file size dialog — the submit button while the copy is made */
	previewPdfReducePreparing: "Reducing…",
	/** Name of the smaller copy, in parentheses after the original name: "report (reduced).pdf" */
	previewPdfReduceSuffix: "reduced",
	/** Success toast after saving a smaller copy; {{name}} is its file name, {{size}} its size and {{original}} the original's, like "1.2 MB" */
	previewPdfReduceSaved: "Saved {{name}} ({{size}}, was {{original}})",
	/** Toast: the copy would not be smaller than the PDF, so nothing was saved */
	previewPdfReduceNotSmaller: "This PDF can't be made smaller at this quality, so no copy was saved.",
	/** Error toast: making the smaller copy failed */
	previewPdfReduceFailed: "The smaller copy couldn't be made.",

	/** PDF editor — Pages tab button that opens the Export as images dialog */
	previewPdfExportImagesMenu: "Export as images…",
	/** Export as images dialog — title */
	previewPdfExportImagesTitle: "Export as images",
	/** Export as images dialog — description under the title */
	previewPdfExportImagesDescription: "Each page is saved as a picture beside this PDF. This PDF doesn't change.",
	/** Export as images dialog — label of the choice of pages */
	previewPdfExportImagesPages: "Pages",
	/** Export as images dialog — export every page */
	previewPdfExportImagesAll: "All pages",
	/** Export as images dialog — export the pages typed in the field next to it */
	previewPdfExportImagesRange: "Pages",
	/** Export as images dialog — accessible name of the field for the pages to export */
	previewPdfExportImagesRangeLabel: "Pages to export",
	/** Export as images dialog — label of the picture format choice */
	previewPdfExportImagesFormat: "Format",
	/** Export as images dialog — PNG: lossless, sharp text */
	previewPdfExportImagesPng: "PNG (sharp text, larger files)",
	/** Export as images dialog — JPEG: smaller files, for photographs */
	previewPdfExportImagesJpeg: "JPEG (smaller files)",
	/** Export as images dialog — label of the resolution choice */
	previewPdfExportImagesResolution: "Resolution",
	/** Export as images dialog — a resolution choice; {{dpi}} is a number of dots per inch */
	previewPdfExportImagesDpi: "{{dpi}} dpi",
	/** Export as images dialog — the button that exports */
	previewPdfExportImagesSubmit: "Export",
	/** Error toast: exporting pages as pictures failed */
	previewPdfExportImagesFailed: "The pages couldn't be exported as images."
} as const
