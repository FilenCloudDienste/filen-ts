// "preview" namespace, PDF viewer: reading the file on demand. Spread into preview.ts; same catalog rules as
// preview.ts.
export const previewPdfView = {
	/** PDF viewer — error shown when part of the file could not be downloaded while the document was open or opening (a dropped connection); a Retry button follows */
	previewPdfReadFailed: "This PDF couldn't be read. Check your connection and try again.",
	/** PDF viewer — title of the confirmation asked before an action that downloads the whole (large) file, such as searching every page or printing every page */
	previewPdfFullReadTitle: "Read the whole file?",
	/** PDF viewer — body of the confirmation before searching a large PDF: the viewer otherwise downloads only the pages shown. {{size}} is the file size, e.g. "612 MB" */
	previewPdfFullReadFind: "Searching all pages reads the whole file ({{size}}).",
	/** PDF viewer — body of the confirmation before printing every page of a large PDF: the viewer otherwise downloads only the pages shown. {{size}} is the file size, e.g. "612 MB" */
	previewPdfFullReadPrint: "Printing all pages reads the whole file ({{size}}).",
	/** PDF viewer — confirmation button: go ahead and download the whole file */
	previewPdfFullReadContinue: "Continue",
	/** PDF viewer — confirmation button: do not download the whole file */
	previewPdfFullReadCancel: "Cancel",
	/** PDF viewer — title and accessible name of the side pane listing the document's bookmarks (outline), and of the bar button that shows or hides it */
	previewPdfOutlinePane: "Outline",
	/** PDF viewer — bar menu button and title of the menu choosing how pages are laid out: one below another, or two side by side */
	previewPdfPageDisplay: "Page display",
	/** PDF viewer — Page display menu item: one page per row */
	previewPdfPageDisplaySingle: "Single page",
	/** PDF viewer — Page display menu item: two pages side by side, pages 1-2, 3-4 and so on */
	previewPdfPageDisplayTwo: "Two pages",
	/** PDF viewer — Page display menu item: two pages side by side with page 1 shown alone as a book's cover, then 2-3, 4-5 */
	previewPdfPageDisplayCover: "Two pages with cover",
	/** PDF viewer — bar button: shows the document full screen one page at a time; arrow keys move between pages and Esc ends it */
	previewPdfPresentation: "Presentation",
	/** PDF viewer — bar menu button and title of the menu listing the document's layers (optional content, as in CAD drawings and maps), each with a check box that shows or hides it */
	previewPdfLayers: "Layers",
	/** PDF viewer — accessible name of the button closing the outline pane */
	previewPdfOutlinePaneClose: "Close outline",
	/** PDF editor — tab of the left rail showing the page thumbnails */
	previewPdfOutlineTabPages: "Pages",
	/** PDF editor — tab of the left rail showing the document's bookmarks (outline) */
	previewPdfOutlineTabOutline: "Outline",
	/** PDF viewer — last line of the bookmarks menu on a small screen when the document has more bookmarks than the menu lists. {{count}} is how many are left out */
	previewPdfOutlineMenuMore: "Bookmarks not listed: {{count}}",
	/** PDF editor — button above the outline and dialog title: adds a bookmark going to the page shown */
	previewPdfOutlineAdd: "Add bookmark",
	/** PDF editor — body of the Add bookmark dialog. {{page}} is the page number the new bookmark goes to */
	previewPdfOutlineAddBody: "The bookmark goes to page {{page}}.",
	/** PDF editor — submit button of the Add bookmark dialog */
	previewPdfOutlineAddSubmit: "Add",
	/** PDF editor — label of the bookmark name field in the Add and Rename bookmark dialogs */
	previewPdfOutlineName: "Name",
	/** PDF editor — outline context menu item and submit button: renames the bookmark */
	previewPdfOutlineRename: "Rename",
	/** PDF editor — title of the Rename bookmark dialog */
	previewPdfOutlineRenameTitle: "Rename bookmark",
	/** PDF editor — body of the Rename bookmark dialog */
	previewPdfOutlineRenameBody: "The bookmark keeps its place and the page it goes to.",
	/** PDF editor — outline context menu item: changes the bookmark's target to the page shown; an edit of the bookmark, it does not navigate */
	previewPdfOutlineSetPage: "Point to current page",
	/** PDF editor — outline context menu item: moves the bookmark above the one before it */
	previewPdfOutlineMoveUp: "Move up",
	/** PDF editor — outline context menu item: moves the bookmark below the one after it */
	previewPdfOutlineMoveDown: "Move down",
	/** PDF editor — outline context menu item: puts the bookmark under the one before it, one level deeper */
	previewPdfOutlineIndent: "Indent",
	/** PDF editor — outline context menu item: moves the bookmark one level up, after the bookmark it was under */
	previewPdfOutlineOutdent: "Outdent",
	/** PDF editor — outline context menu item: deletes the bookmark and the bookmarks under it */
	previewPdfOutlineDelete: "Delete",
	/** PDF editor — shown in the outline tab of a document without bookmarks */
	previewPdfOutlineEmpty: "No bookmarks"
} as const
