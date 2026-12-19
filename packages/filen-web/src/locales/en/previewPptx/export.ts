// "preview" namespace, presentations: exports from the File menu (PDF of slides, notes pages or handouts; images of
// slides) and Print. Spread into preview.ts; same catalog rules.
export const previewPptxExport = {
	/** Presentation File menu submenu: exports the presentation as a PDF, as it is now (unsaved changes included) */
	previewPptxExportPdf: "Export as PDF",
	/** Export as PDF submenu item: one slide per page */
	previewPptxExportPdfSlides: "Slides",
	/** Export as PDF submenu item: each slide with its speaker notes below it */
	previewPptxExportPdfNotes: "Notes pages",
	/** Export as PDF submenu: handouts, several slides per page (opens the choice of how many) */
	previewPptxExportPdfHandouts: "Handouts",
	/** Export as PDF ▸ Handouts item: the number of slides on each page; count is 1, 2, 3, 4, 6 or 9 */
	previewPptxExportPerPage_one: "{{count}} slide per page",
	/** Export as PDF ▸ Handouts item: the number of slides on each page; count is 1, 2, 3, 4, 6 or 9 */
	previewPptxExportPerPage_other: "{{count}} slides per page",
	/** Export as PDF submenu item: opens the print dialog, where the layout and the slides are chosen and Save as PDF exports them */
	previewPptxExportPdfChoose: "Choose slides…",
	/** Export as PDF submenu check item: hidden slides go into the PDF too */
	previewPptxExportIncludeHidden: "Include hidden slides",
	/** Export as PDF submenu note for a password-protected presentation */
	previewPptxExportProtected: "Protected with the presentation's password",
	/** Presentation File menu submenu: exports slides as PNG or JPEG images */
	previewPptxExportImages: "Export as images",
	/** Export as images submenu item: the slide on show as one image; format is PNG or JPEG */
	previewPptxExportImageCurrent: "Current slide as {{format}}",
	/** Export as images submenu item: every slide as an image, saved together in one .zip file; format is PNG or JPEG */
	previewPptxExportImageAll: "All slides as {{format}} (.zip)",
	/** Export as images submenu: label of the image width choices */
	previewPptxExportWidth: "Image width",
	/** Export as images submenu: one image width choice, in pixels */
	previewPptxExportWidthOption: "{{width}} px",
	/** Presentation File menu item: prints the slides with the browser's print dialog */
	previewPptxExportPrint: "Print…",
	/** Export toast while the export starts */
	previewPptxExportPreparing: "Preparing export…",
	/** Export as PDF toast: progress by page */
	previewPptxExportPdfProgress: "Making PDF… page {{done}} of {{total}}",
	/** Export as images toast: progress by slide */
	previewPptxExportImagesProgress: "Making images… slide {{done}} of {{total}}",
	/** Export and print toasts: action cancelling the work */
	previewPptxExportCancel: "Cancel",
	/** Error toast: the export failed */
	previewPptxExportFailed: "The export couldn't be made.",
	/** Error toast: the presentation's password cannot be used to protect a PDF */
	previewPptxExportPasswordUnsupported: "The PDF couldn't be made: this presentation's password can't protect a PDF.",
	/** Error toast: printing failed */
	previewPptxPrintFailed: "The slides couldn't be printed.",
	/** Notice when the print shortcut is pressed on a shared link whose owner turned off downloads */
	previewPptxPrintNotAllowed: "The link's owner doesn't allow downloads, so the slides can't be printed.",
	/** Presentation print dialog title */
	previewPptxPrintTitle: "Print",
	/** Presentation print dialog description */
	previewPptxPrintDescription: "Choose what prints and which slides.",
	/** Presentation print dialog: label of the layout choice (full-page slides, notes pages or handouts) */
	previewPptxPrintLayout: "Print layout",
	/** Presentation print dialog layout choice: one slide per sheet */
	previewPptxPrintLayoutSlides: "Full page slides",
	/** Presentation print dialog layout choice: each slide with its speaker notes below it */
	previewPptxPrintLayoutNotes: "Notes pages",
	/** Presentation print dialog layout choice: several slides per sheet */
	previewPptxPrintLayoutHandouts: "Handouts",
	/** Presentation print dialog: label of the number of slides per handout sheet */
	previewPptxPrintPerPage: "Slides per page",
	/** Presentation print dialog: label of which slides print */
	previewPptxPrintSlides: "Slides",
	/** Presentation print dialog slide choice: every slide */
	previewPptxPrintAll: "All slides",
	/** Presentation print dialog slide choice: the slide on show; number is its slide number */
	previewPptxPrintCurrent: "Current slide ({{number}})",
	/** Presentation print dialog slide choice: slide numbers typed in the field beside it */
	previewPptxPrintRange: "Custom range",
	/** Presentation print dialog: accessible label of the slide numbers field */
	previewPptxPrintRangeLabel: "Slide numbers to print",
	/** Presentation print dialog: placeholder of the slide numbers field */
	previewPptxPrintRangePlaceholder: "e.g. 1-3, 7",
	/** Presentation print dialog error: the typed slide numbers are not slides of the presentation; last is its last slide number */
	previewPptxPrintRangeInvalid: "Type slide numbers from 1 to {{last}}, such as 1-3, 7.",
	/** Presentation print dialog switch: hidden slides print too */
	previewPptxPrintHidden: "Print hidden slides",
	/** Presentation print dialog switch: prints in shades of gray */
	previewPptxPrintGrayscale: "Grayscale",
	/** Presentation print dialog switch: draws a thin frame around each slide */
	previewPptxPrintFrame: "Frame slides",
	/** Presentation print dialog: the number of sheets the print makes */
	previewPptxPrintSheets_one: "{{count}} page",
	/** Presentation print dialog: the number of sheets the print makes */
	previewPptxPrintSheets_other: "{{count}} pages",
	/** Presentation print dialog: the choices take no slide (all are hidden, or none is current) */
	previewPptxPrintNothing: "No slides to print.",
	/** Presentation print dialog button: prepares the slides and opens the browser's print dialog */
	previewPptxPrintButton: "Print…",
	/** Presentation print dialog button: exports the chosen layout and slides as a PDF instead of printing them */
	previewPptxPrintSaveAsPdf: "Save as PDF",
	/** Presentation print dialog note while Grayscale or Frame slides is on: those apply to printing only, so Save as PDF waits until they are off */
	previewPptxPrintPdfPrintOnly: "Grayscale and frames are for printing only. Turn them off to save as PDF.",
	/** Presentation print dialog button while the slides are prepared */
	previewPptxPrintProgress: "Preparing slide {{done}} of {{total}}…"
}
