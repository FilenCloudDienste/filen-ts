// "preview" namespace, Word document viewer and editor — the File menu and Download as PDF. Spread into preview.ts;
// same catalog rules.
export const previewDocxPdf = {
	/** Docx viewer and editor — accessible label and tooltip of the toolbar's File menu button */
	previewDocxFileMenu: "File",
	/** Docx File menu — submenu of the formats the document can be downloaded as (a local download; the file in the drive is unchanged) */
	previewDocxDownloadAs: "Download as",
	/** Docx File menu → Download as — item downloading the document as a PDF file */
	previewDocxDownloadPdf: "PDF document (.pdf)",
	/** Docx File menu — item on a template (.dotx, .dotm, .ott): saves a new document made from it beside it and opens that document; the template stays as it is */
	previewDocxNewFromTemplate: "New document from template",
	/** Docx File menu — item on a document (.docx, .docm, .odt): saves a copy of it as a template (.dotx, .dotm, .ott) beside it; the document stays as it is */
	previewDocxSaveAsTemplate: "Save as template",
	/** Docx File menu — hint under New document from template / Save as template while the document has unsaved edits (the copy is made from the saved file) */
	previewDocxTemplateSaveFirst: "Save your changes first",
	/** Toast after New document from template: the new document's file name */
	previewDocxCreatedFromTemplate: "Created {{name}}",
	/** Toast after Save as template: the template's file name */
	previewDocxSavedAsTemplate: "Saved as {{name}}",
	/** Toast when New document from template failed */
	previewDocxNewFromTemplateFailed: "Could not create a document from this template",
	/** Toast when Save as template failed */
	previewDocxSaveAsTemplateFailed: "Could not save this document as a template",
	/** Toast while the PDF is being made, before the page count is known */
	previewDocxPdfPreparing: "Preparing PDF…",
	/** Toast while the PDF is being made: pages written so far of all */
	previewDocxPdfProgress: "Making PDF… page {{done}} of {{total}}",
	/** Toast action stopping the PDF export */
	previewDocxPdfCancel: "Cancel",
	/** Toast after the PDF was downloaded, when some characters had no font to draw them (they show as boxes) */
	previewDocxPdfMissingGlyphs: "Some characters could not be drawn in the PDF",
	/** Toast after the PDF was downloaded, when content of the file that no page of it draws (shapes, equations, embedded objects without a picture of them, text in an unsupported code page) was left out */
	previewDocxPdfContentLeftOut: "Some content could not be included in the PDF",
	/** Toast after the PDF was downloaded, when pictures the PDF cannot carry (unreadable or unsupported images, placeholders) were left out */
	previewDocxPdfSimplified: "Some pictures could not be included in the PDF",
	/** Toast after the PDF was downloaded, when shape effects shown on screen (shadows, glows, reflections, soft edges, blurs) were left out of it */
	previewDocxPdfEffectsLeftOut: "Shadows and other shape effects are not included in the PDF",
	/** Toast after the PDF was downloaded, when WordArt text that follows a curve or slant (a text warp) is drawn with a simpler shape or straight */
	previewDocxPdfWarpApproximated: "Some WordArt text in the PDF is drawn with a simpler shape than in the document",
	/** Toast after the PDF was downloaded, when some text was drawn without its font's shaping (ligatures, joined or reordered letters) because the font asked for more work than allowed */
	previewDocxPdfUnshaped: "Some text in the PDF is drawn without its font's letter shaping",
	/** Toast when the PDF export failed */
	previewDocxPdfFailed: "The PDF could not be made",
	/** Toast when the PDF export failed because a password-protected document's password cannot protect a PDF (PDF passwords may not mix right-to-left and left-to-right letters, nor hold certain control or private characters) */
	previewDocxPdfPasswordUnsupported: "The PDF could not be made: this document's password cannot protect a PDF",
	/** Toast when the PDF export failed because none of the pages typed in Download as PDF's dialog exist in the document */
	previewDocxPdfNoPages: "The PDF could not be made: the document has none of those pages",
	/** Download as PDF dialog — title */
	previewDocxPdfOptionsTitle: "Download as PDF",
	/** Download as PDF dialog — description under the title */
	previewDocxPdfOptionsDescription: "Choose which pages go into the PDF.",
	/** Download as PDF dialog — label of the choice of pages */
	previewDocxPdfOptionsPages: "Pages",
	/** Download as PDF dialog — every page of the document */
	previewDocxPdfOptionsAll: "All",
	/** Download as PDF dialog — the pages typed in the field next to it */
	previewDocxPdfOptionsRange: "Pages",
	/** Download as PDF dialog — accessible name of the field for the pages to include */
	previewDocxPdfOptionsRangeLabel: "Pages to include",
	/** Download as PDF dialog — error under the pages field when it cannot be read */
	previewDocxPdfOptionsRangeInvalid: "Enter page numbers such as 1-3, 7, 10-",
	/** Download as PDF dialog — button starting the download */
	previewDocxPdfOptionsSubmit: "Download",
	/** Download as PDF dialog — label of the choice of what the PDF shows of tracked changes and comments (as in Word's "Document showing markup") */
	previewDocxPdfOptionsMarkup: "Markup",
	/** Download as PDF dialog — the document's final text, without tracked changes or comments */
	previewDocxPdfOptionsFinal: "Final document",
	/** Download as PDF dialog — the document as its review mode shows it, its comments as PDF comments */
	previewDocxPdfOptionsShowingMarkup: "Document showing markup",
	/** Download as PDF dialog — hint under "Document showing markup": tracked changes as the review mode shows them, comments as notes a PDF reader opens */
	previewDocxPdfOptionsShowingMarkupHint: "Tracked changes as the document shows them now, comments as PDF comments"
} as const
