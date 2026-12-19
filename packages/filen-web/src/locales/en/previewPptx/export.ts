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
	/** Presentation File menu submenu: exports the slides played as a video or an animated GIF, each slide with its transition */
	previewPptxExportVideo: "Export as video",
	/** Export as video submenu item: an MP4 video file */
	previewPptxExportVideoMp4: "MP4 video",
	/** Export as video submenu item: an animated GIF image */
	previewPptxExportVideoGif: "Animated GIF",
	/** Export as video submenu: label of the frame height choices */
	previewPptxExportVideoQuality: "Resolution",
	/** Export as video submenu: one frame height choice; height is in pixels (480, 720, 1080) */
	previewPptxExportVideoQualityOption: "{{height}}p",
	/** Export as video submenu: label of how long each slide is shown when it has no timing of its own */
	previewPptxExportVideoSeconds: "Seconds per slide (without its own timing)",
	/** Export as video submenu: one choice of seconds each slide is shown */
	previewPptxExportVideoSecondsOption_one: "{{count}} second",
	/** Export as video submenu: one choice of seconds each slide is shown */
	previewPptxExportVideoSecondsOption_other: "{{count}} seconds",
	/** Export as video submenu note: what the video leaves out */
	previewPptxExportVideoNote: "Hidden slides, animations and sounds are not included.",
	/** Presentation File menu submenu: exports the presentation as a Rich Text Format document for a word processor */
	previewPptxExportRtf: "Export as document (RTF)",
	/** Export as document submenu item: each slide's title and body text as an outline */
	previewPptxExportRtfOutline: "Outline",
	/** Export as document submenu item: each slide's picture with its speaker notes beside it */
	previewPptxExportRtfHandouts: "Slides with notes",
	/** Presentation File menu item: prints the slides with the browser's print dialog */
	previewPptxExportPrint: "Print…",
	/** Export toast while the export starts */
	previewPptxExportPreparing: "Preparing export…",
	/** Export as PDF toast: progress by page */
	previewPptxExportPdfProgress: "Making PDF… page {{done}} of {{total}}",
	/** Export as video toast: progress by slide */
	previewPptxExportVideoProgress: "Making video… slide {{done}} of {{total}}",
	/** Export as document toast: progress by slide */
	previewPptxExportRtfProgress: "Making document… slide {{done}} of {{total}}",
	/** Export as images toast: progress by slide */
	previewPptxExportImagesProgress: "Making images… slide {{done}} of {{total}}",
	/** Export and print toasts: action cancelling the work */
	previewPptxExportCancel: "Cancel",
	/** Error toast: the export failed */
	previewPptxExportFailed: "The export couldn't be made.",
	/** Error toast: this browser cannot make the export (it has no video encoder for it) */
	previewPptxExportUnsupported: "This browser can't make this export.",
	/** Error toast: the slides' timings add up to a video longer than an export makes (two hours) */
	previewPptxExportVideoTooLong: "The video couldn't be made: the slideshow runs longer than two hours.",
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
