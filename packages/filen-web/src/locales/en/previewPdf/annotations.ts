// "preview" namespace, PDF editor — annotations: the annotation tools, the annotation popover, keyboard placement and
// attachments. Spread into preview.ts; same catalog rules.
export const previewPdfAnnotations = {
	/** Annotation tool: select, move and resize annotations on a PDF page */
	previewPdfAnnotToolSelect: "Select",
	/** Annotation tool: a box of typed text on a PDF page */
	previewPdfAnnotToolTextBox: "Text box",
	/** Annotation tool: freehand drawing on a PDF page */
	previewPdfAnnotToolDraw: "Draw",
	/** Annotation tool: highlight text on a PDF page */
	previewPdfAnnotToolHighlight: "Highlight",
	/** Annotation tool: underline text on a PDF page */
	previewPdfAnnotToolUnderline: "Underline",
	/** Annotation tool: strike through text on a PDF page */
	previewPdfAnnotToolStrikeOut: "Strikethrough",
	/** Annotation tool: a wavy underline under text on a PDF page */
	previewPdfAnnotToolSquiggly: "Squiggly underline",
	/** Annotation tool: a rectangle shape on a PDF page */
	previewPdfAnnotToolRectangle: "Rectangle",
	/** Annotation tool: an ellipse shape on a PDF page */
	previewPdfAnnotToolEllipse: "Ellipse",
	/** Annotation tool: a straight line on a PDF page */
	previewPdfAnnotToolLine: "Line",
	/** Annotation tool: a straight line with an arrowhead on a PDF page */
	previewPdfAnnotToolArrow: "Arrow",
	/** Annotation tool: a closed shape of straight edges, drawn a click per corner on a PDF page */
	previewPdfAnnotToolPolygon: "Polygon",
	/** Annotation tool: an open path of straight segments, drawn a click per point on a PDF page */
	previewPdfAnnotToolPolyline: "Polyline",
	/** Annotation tool: a closed shape with a scalloped, cloud-like border, drawn a click per corner on a PDF page */
	previewPdfAnnotToolCloud: "Cloud",
	/** Annotation tool: a text box with a line pointing at a spot on a PDF page */
	previewPdfAnnotToolCallout: "Callout",
	/** Annotation tool with a menu of measurements (distance, perimeter, area) of a PDF page at its real size */
	previewPdfAnnotToolMeasure: "Measure",
	/** Measure tool: the length between two points on a PDF page */
	previewPdfAnnotToolDistance: "Distance",
	/** Measure tool: the length of a path of straight segments on a PDF page */
	previewPdfAnnotToolPerimeter: "Perimeter",
	/** Measure tool: the area enclosed by a shape drawn on a PDF page */
	previewPdfAnnotToolArea: "Enclosed area",
	/** Annotation tool: place a picture (from the device or from Filen) on a PDF page */
	previewPdfAnnotToolImage: "Image",
	/** Annotation tool: place a standard stamp ("Approved", "Draft", …) on a PDF page */
	previewPdfAnnotToolStamp: "Stamp",
	/** Annotation tool: a sticky note (an icon with a comment) on a PDF page */
	previewPdfAnnotToolNote: "Note",
	/** Accessible name of the floating toolbar of the selected annotation */
	previewPdfAnnotPopover: "Annotation",
	/** Button in the annotation toolbar opening the colour picker */
	previewPdfAnnotColor: "Color",
	/** Label of the font picker for text: a text box's in the annotation toolbar, and Fill & Sign text's in its bar */
	previewPdfAnnotFont: "Font",
	/** Font picker entry: the standard Helvetica font every PDF reader has (nothing embedded) */
	previewPdfAnnotFontHelv: "Helvetica",
	/** Font picker entry: the standard Times font every PDF reader has (nothing embedded) */
	previewPdfAnnotFontTiRo: "Times",
	/** Font picker entry: the standard Courier font every PDF reader has (nothing embedded) */
	previewPdfAnnotFontCour: "Courier",
	/** Font picker entry: the Arimo font (a font name, embedded in the PDF) */
	previewPdfAnnotFontArimo: "Arimo",
	/** Font picker entry: the Tinos font (a font name, embedded in the PDF) */
	previewPdfAnnotFontTinos: "Tinos",
	/** Font picker entry: the Cousine font (a font name, embedded in the PDF) */
	previewPdfAnnotFontCousine: "Cousine",
	/** Font picker entry: the Carlito font (a font name, embedded in the PDF) */
	previewPdfAnnotFontCarlito: "Carlito",
	/** Font picker entry: the Caladea font (a font name, embedded in the PDF) */
	previewPdfAnnotFontCaladea: "Caladea",
	/** Label of the annotation's opacity slider */
	previewPdfAnnotOpacity: "Opacity",
	/** The opacity slider's value read by assistive technology. {{percent}}: 0 to 100 */
	previewPdfAnnotOpacityValue: "{{percent}}%",
	/** Label of the slider setting the width of an annotation's lines, in points */
	previewPdfAnnotWidth: "Line width",
	/** The line width slider's value read by assistive technology. {{width}}: a number of points (1 pt = 1/72 inch) */
	previewPdfAnnotWidthValue: "{{width}} pt",
	/** Button in the annotation toolbar opening the annotation's comment thread */
	previewPdfAnnotComment: "Comment",
	/** Button in the annotation toolbar deleting the annotation */
	previewPdfAnnotDelete: "Delete",
	/** Shown in the annotation toolbar when the annotation can't be changed */
	previewPdfAnnotLocked: "This annotation is locked.",
	/** Accessible name of the field for typing a text box's text on a PDF page */
	previewPdfAnnotTextBoxEditor: "Text box text",
	/** Live region while placing an annotation from the keyboard. {{tool}}: the tool's name; positions and sizes in points from the page's top-left corner */
	previewPdfAnnotPlacement: "{{tool}} at {{x}}, {{y}}, {{width}} by {{height}} points",
	/** How keyboard placement works: the description of a page while a placing tool is chosen (read when the page is focused) */
	previewPdfAnnotPlacementHint:
		"Press Enter to start. Arrow keys move it, Alt and arrow keys resize it, Enter places it, Escape cancels.",
	/** Accessible name of a page while a placing tool (text box, shape, stamp, note) is chosen. {{tool}}: the tool's name; {{page}}: the page number */
	previewPdfAnnotPlaceOnPage: "Place {{tool}} on page {{page}}",
	/** Kind of an existing annotation, in its accessible name: a freehand drawing */
	previewPdfAnnotKindInk: "Drawing",
	/** Kind of an existing annotation, in its accessible name: a file attached at a spot on the page */
	previewPdfAnnotKindAttachment: "Attached file",
	/** Kind of an existing annotation, in its accessible name: an area marked for redaction, not yet applied */
	previewPdfAnnotKindRedact: "Redaction mark",
	/** Accessible name of an existing annotation on the page (focusable; Enter selects it). {{kind}}: what it is, e.g. "Highlight" */
	previewPdfAnnotLabel: "{{kind}}",
	/** Accessible name of an existing annotation. {{kind}}: what it is; {{author}}: who added it */
	previewPdfAnnotLabelAuthor: "{{kind}} by {{author}}",
	/** Accessible name of an existing annotation. {{kind}}: what it is; {{text}}: the start of its note */
	previewPdfAnnotLabelText: "{{kind}}: {{text}}",
	/** Accessible name of an existing annotation. {{kind}}: what it is; {{author}}: who added it; {{text}}: the start of its note */
	previewPdfAnnotLabelAuthorText: "{{kind}} by {{author}}: {{text}}",
	/** Save option: draw every annotation into its page, so it can no longer be changed or removed */
	previewPdfAnnotFlatten: "Flatten annotations",
	/** Explains the flatten save option */
	previewPdfAnnotFlattenBody: "Draws the annotations into the pages. They can't be changed or removed afterwards.",
	/** Button downloading a file attached to the PDF. {{name}}: the file name as stored in the PDF */
	previewPdfAnnotAttachmentDownload: "Download {{name}}",
	/** Standard stamp name */
	previewPdfAnnotStampApproved: "Approved",
	/** Standard stamp name */
	previewPdfAnnotStampExperimental: "Experimental",
	/** Standard stamp name */
	previewPdfAnnotStampNotApproved: "Not approved",
	/** Standard stamp name */
	previewPdfAnnotStampAsIs: "As is",
	/** Standard stamp name */
	previewPdfAnnotStampExpired: "Expired",
	/** Standard stamp name */
	previewPdfAnnotStampNotForPublicRelease: "Not for public release",
	/** Standard stamp name */
	previewPdfAnnotStampConfidential: "Confidential",
	/** Standard stamp name */
	previewPdfAnnotStampFinal: "Final",
	/** Standard stamp name */
	previewPdfAnnotStampSold: "Sold",
	/** Standard stamp name */
	previewPdfAnnotStampDepartmental: "Departmental",
	/** Standard stamp name */
	previewPdfAnnotStampForComment: "For comment",
	/** Standard stamp name */
	previewPdfAnnotStampTopSecret: "Top secret",
	/** Standard stamp name */
	previewPdfAnnotStampDraft: "Draft",
	/** Standard stamp name */
	previewPdfAnnotStampForPublicRelease: "For public release",
	/** Annotation tool: drag the pages to move around them */
	previewPdfAnnotToolHand: "Hand",
	/** Annotation tool with a menu of shapes (rectangle, ellipse, line, arrow, polygon, polyline, cloud) to draw on a PDF page */
	previewPdfAnnotToolShapes: "Shapes",
	/** Ribbon: the button opening a tool's menu of variants. {{tool}}: the tool's name, e.g. "Highlight" */
	previewPdfToolVariants: "{{tool}} options",
	/** Ribbon group of the PDF annotation tools (select, hand, text box, draw, highlight, shapes, image and stamps) */
	previewPdfRibbonGroupAnnotate: "Annotate",
	/** Ribbon group of the PDF comment tools (new comment, the Comments panel, attachments) */
	previewPdfRibbonGroupComment: "Comment",
	/** Shortcuts list — the PDF editor's key choosing the Select tool */
	previewPdfKeyToolSelect: "Select tool (PDF)",
	/** Shortcuts list — the PDF editor's key choosing the Hand tool (drag to move around the pages) */
	previewPdfKeyToolHand: "Hand tool (PDF)",
	/** Shortcuts list — the PDF editor's key choosing the Text box tool */
	previewPdfKeyToolTextBox: "Text box tool (PDF)",
	/** Shortcuts list — the PDF editor's key choosing the Draw tool (freehand) */
	previewPdfKeyToolDraw: "Draw tool (PDF)",
	/** Shortcuts list — the PDF editor's key choosing the Highlight tool (and its underline, strikethrough and squiggly variants) */
	previewPdfKeyToolHighlight: "Highlight tool (PDF)",
	/** Shortcuts list — the PDF editor's key choosing the Comment tool (places a sticky note) */
	previewPdfKeyToolNote: "Comment tool (PDF)",
	/** Image stamp: a picture from the user's Filen drive, placed on a PDF page */
	previewPdfAnnotImageFromFilen: "Image from Filen",
	/** Image stamp: the description of the Filen picture picker */
	previewPdfAnnotImageFromFilenBody: "Choose a picture to place on the page.",
	/** Image stamp: the picture could not be read or is too large */
	previewPdfAnnotImageFailed: "This picture couldn't be added.",
	/** Ribbon button and dialog title listing the files attached to a PDF */
	previewPdfAnnotAttachments: "Attachments",
	/** Attachments dialog: what it lists and what it does with them */
	previewPdfAnnotAttachmentsBody: "Files attached to this PDF. They are downloaded, never opened here.",
	/** Attachments dialog: while the list is read */
	previewPdfAnnotAttachmentsLoading: "Reading attachments…",
	/** Attachments dialog: the list could not be read, or the PDF editor did not start */
	previewPdfAnnotAttachmentsFailed: "The attachments of this PDF could not be read.",
	/** Attachments dialog: the PDF has no attached files */
	previewPdfAnnotAttachmentsEmpty: "This PDF has no attachments.",
	/** Toast when a file attached to a PDF couldn't be downloaded (an error) */
	previewPdfAnnotAttachmentFailed: "The attachment couldn't be downloaded.",
	/** Toast when a file attached to a PDF is empty or no longer in the document */
	previewPdfAnnotAttachmentMissing: "This attachment is empty or no longer in the file.",
	/** Annotation toolbar: downloads the file a file attachment annotation carries */
	previewPdfAnnotAttachmentDownloadAny: "Download attachment",
	/** Attachments dialog: button that attaches a file from this device to the PDF */
	previewPdfAnnotAttachmentAdd: "Add file…",
	/** Attachments dialog: button removing one attached file from the PDF. {{name}} is the file's name */
	previewPdfAnnotAttachmentRemove: "Remove {{name}}",
	/** Annotation tool: places a file attachment (a pin icon carrying a file) on a PDF page, then asks for the file */
	previewPdfAnnotToolAttachFile: "Attach file",
	/** Toast when a file chosen to attach to a PDF is too large */
	previewPdfAnnotAttachTooLarge: "This file is too large to attach.",
	/** Toast when a file chosen to attach to a PDF is empty */
	previewPdfAnnotAttachEmpty: "An empty file can't be attached.",
	/** Toast when a file chosen to attach to a PDF couldn't be read */
	previewPdfAnnotAttachFailed: "This file couldn't be attached.",
	/** Ribbon button: adds the comments of an XFDF file (comments exported by another PDF editor) to the PDF */
	previewPdfCommentsImport: "Import comments",
	/** Ribbon button: saves the PDF's comments as an XFDF file other PDF editors can import */
	previewPdfCommentsExport: "Export comments",
	/** Toast after the comments of an XFDF file were added to the PDF */
	previewPdfCommentsImported: "Comments imported.",
	/** Toast when every comment of an XFDF file is already in the PDF */
	previewPdfCommentsImportNothingNew: "These comments are already in this PDF.",
	/** Toast when an XFDF file holds no comments that can be imported */
	previewPdfCommentsImportEmpty: "This file has no comments to import.",
	/** Toast when the chosen file is not an XFDF comments file or is too large */
	previewPdfCommentsImportInvalid: "This isn't a comments file (XFDF) that can be imported.",
	/** Toast when the PDF's comments couldn't be exported */
	previewPdfCommentsExportFailed: "The comments couldn't be exported.",
	/** Ribbon button (Tools tab) for drawing links on PDF pages and changing where existing links go */
	previewPdfLinkTool: "Link",
	/** Accessible name of a PDF page while the Link tool is active. {{page}} is the page number */
	previewPdfLinkSurface: "Page {{page}}: drag to draw a link, or press Enter to place one",
	/** Screen reader hint on a PDF page while the Link tool is active */
	previewPdfLinkHint:
		"Arrow keys move the new link, Alt with the arrows resizes it, Enter confirms it and Escape cancels. Tab to a link to change it, or press Delete to remove it.",
	/** Accessible name of a link on a PDF page that opens a web or email address. {{url}} is the address */
	previewPdfLinkToUrl: "Link to {{url}}",
	/** Accessible name of a link on a PDF page that goes to another page. {{page}} is the page number */
	previewPdfLinkToPage: "Link to page {{page}}",
	/** Accessible name of a link on a PDF page whose destination can't be opened here (refused or broken) */
	previewPdfLinkToNone: "Link without a destination that can be opened",
	/** Tooltip on a link on a PDF page that the document doesn't allow to be changed */
	previewPdfLinkLocked: "This link is locked",
	/** Title of the dialog shown after drawing a new link on a PDF page */
	previewPdfLinkAddTitle: "Add link",
	/** Title of the dialog that changes an existing link on a PDF page */
	previewPdfLinkEditTitle: "Edit link",
	/** Description in the link dialog */
	previewPdfLinkDescription: "Choose where the link goes when it's clicked.",
	/** Label of the choice of link destination in the link dialog */
	previewPdfLinkKind: "Link to",
	/** Link destination choice: a web or email address */
	previewPdfLinkKindUrl: "Web or email address",
	/** Link destination choice: a page of this PDF */
	previewPdfLinkKindPage: "Page in this PDF",
	/** Link destination choice: where a bookmark of this PDF goes */
	previewPdfLinkKindBookmark: "Bookmark",
	/** Label of the address field in the link dialog */
	previewPdfLinkUrlLabel: "Address",
	/** Placeholder of the address field in the link dialog (an example address, not translated) */
	previewPdfLinkUrlPlaceholder: "https://example.com",
	/** Error under the address field when the address can't be used for a link */
	previewPdfLinkUrlInvalid: "Enter a web address (https://…) or an email address.",
	/** Label of the page number field in the link dialog */
	previewPdfLinkPageLabel: "Page number",
	/** Error under the page number field. {{last}} is the number of the PDF's last page */
	previewPdfLinkPageInvalid: "Enter a page number from 1 to {{last}}.",
	/** Label of the bookmark picker in the link dialog */
	previewPdfLinkBookmarkLabel: "Bookmark",
	/** Placeholder of the bookmark picker in the link dialog before one is chosen */
	previewPdfLinkBookmarkPlaceholder: "Choose a bookmark",
	/** Link dialog: placeholder and accessible name of the field that narrows the bookmark list by title */
	previewPdfLinkBookmarkFilter: "Filter bookmarks",
	/** Link dialog: bookmark list entry shown when no bookmark title holds the filter text */
	previewPdfLinkBookmarkNoMatch: "No bookmark matches",
	/** Link dialog: last bookmark list entry when more bookmarks match than the list shows; count = how many are left out */
	previewPdfLinkBookmarkMore: "Bookmarks not listed: {{count}}. Filter to find them.",
	/** Link dialog button that removes the link from the page */
	previewPdfLinkRemove: "Remove link",
	/** Link dialog button that adds the new link */
	previewPdfLinkAdd: "Add",
	/** Link dialog button that saves the changes to the link */
	previewPdfLinkSave: "Save"
} as const
