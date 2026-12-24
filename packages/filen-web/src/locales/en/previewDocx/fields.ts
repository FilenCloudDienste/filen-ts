// "preview" namespace, Word document editor — fields and tables of contents while editing. Spread into preview.ts; same catalog rules.
export const previewDocxFields = {
	// ── Commands ─────────────────────────────────────────────────────────────
	/** Docx editor — command and chip button recomputing the field at the cursor (F9) */
	previewDocxUpdateField: "Update field",
	/** Docx editor — command and Insert menu item recomputing every field in the document */
	previewDocxUpdateAllFields: "Update all fields",
	/** Docx editor — command turning the fields at the cursor or in the selection into their results as plain text (Ctrl+Shift+F9) */
	previewDocxUnlinkFields: "Unlink fields",
	/** Docx editor — command and Insert menu item: a table of contents built from the headings (opens a dialog) */
	previewDocxInsertToc: "Table of contents…",
	/** Docx editor — command and chip button rebuilding the table of contents at the cursor */
	previewDocxUpdateToc: "Update table",
	/** Docx editor — command and Insert menu item: the current page's number */
	previewDocxInsertPageNumber: "Page number",
	/** Docx editor — command and Insert menu item: the document's number of pages */
	previewDocxInsertPageCount: "Number of pages",
	/** Docx editor — command and Insert menu item: a date field (opens the date format dialog) */
	previewDocxInsertDate: "Date and time…",
	/** Docx editor — command and Insert menu item: any field by its code (opens the field dialog) */
	previewDocxInsertField: "Field…",
	/** Docx editor — command and Insert menu item: bookmarks at the cursor (opens the bookmark dialog) */
	previewDocxBookmark: "Bookmark…",
	/** Docx editor — command deleting a bookmark */
	previewDocxBookmarkDelete: "Delete bookmark",
	/** Docx editor — command renaming a bookmark */
	previewDocxBookmarkRename: "Rename bookmark",
	/** Docx editor — References tab command: a numbered caption such as "Figure 1" above or below the item at the cursor (opens a dialog) */
	previewDocxInsertCaption: "Insert caption…",
	/** Docx editor — References tab command: a list of the document's figure or table captions with their pages (opens a dialog) */
	previewDocxInsertFigures: "Insert table of figures…",
	/** Docx editor — References tab command: a reference to a heading, bookmark, caption or note that stays up to date (opens a dialog) */
	previewDocxInsertCrossReference: "Cross-reference…",
	/** Docx editor — References tab command: marks the selected text as an index entry (opens a dialog); Word's "Mark Entry" */
	previewDocxMarkIndexEntry: "Mark entry…",
	/** Docx editor — References tab command: an alphabetical index of the marked entries with their pages */
	previewDocxInsertIndex: "Insert index",
	/** Docx editor — References tab command: cites a source at the cursor, e.g. "(Smith, 2020)" (opens a dialog) */
	previewDocxInsertCitation: "Insert citation…",
	/** Docx editor — References tab command: a list of the document's sources, formatted as references */
	previewDocxInsertBibliography: "Bibliography",
	/** Docx editor — References tab command: a mail merge field such as «First_Name» at the cursor (opens a dialog) */
	previewDocxInsertMergeField: "Insert merge field…",
	/** Docx editor — References tab command: choose a CSV or text file whose rows are the mail merge recipients (opens a dialog) */
	previewDocxSelectRecipients: "Select recipients…",
	/** Docx editor — References tab command: show a recipient's values in the merge fields (opens a dialog) */
	previewDocxPreviewResults: "Preview results…",
	/** Docx editor — Insert menu submenu holding page numbers and the page count */
	previewDocxInsertPageNumbers: "Page numbers",

	// ── Field chip ───────────────────────────────────────────────────────────
	/** Docx editor — chip at a table of contents: what its Update menu offers; Word's "Update Table of Contents" */
	previewDocxTocUpdatePages: "Update page numbers only",
	/** Docx editor — chip at a table of contents: rebuild every entry */
	previewDocxTocUpdateAll: "Update entire table",
	/** Docx editor — accessible name of the chip at a field or note reference */
	previewDocxFieldChip: "Field actions",

	// ── Table of contents dialog ─────────────────────────────────────────────
	/** Docx editor — table of contents dialog title */
	previewDocxTocTitle: "Table of contents",
	/** Docx editor — table of contents dialog description */
	previewDocxTocDescription: "Builds a table from the document's headings at the cursor.",
	/** Docx editor — table of contents dialog: how many heading levels it lists */
	previewDocxTocLevels: "Show levels",
	/** Docx editor — table of contents dialog: entries link to their headings */
	previewDocxTocHyperlinks: "Link entries to their headings",

	// ── Date dialog ──────────────────────────────────────────────────────────
	/** Docx editor — date dialog title */
	previewDocxDateTitle: "Date and time",
	/** Docx editor — date dialog description */
	previewDocxDateDescription: "Inserts today's date in the format you pick.",
	/** Docx editor — date dialog switch: inserts a date field that shows the date it was last updated, instead of the date as text */
	previewDocxDateUpdateAutomatically: "Update automatically",
	/** Docx editor — accessible label of the date dialog's list of formats */
	previewDocxDateFormats: "Formats",

	// ── Field dialog ─────────────────────────────────────────────────────────
	/** Docx editor — field dialog title */
	previewDocxFieldTitle: "Field",
	/** Docx editor — field dialog description */
	previewDocxFieldDescription: "Pick a field and edit its code if you need to.",
	/** Docx editor — field dialog: the kind of field */
	previewDocxFieldType: "Field",
	/** Docx editor — field dialog: the field's code (Word's field code) */
	previewDocxFieldCode: "Field code",
	/** Docx editor — field dialog: the code is not one this field type takes */
	previewDocxFieldCodeInvalid: "This field code can't be inserted.",
	/** Docx editor — field type: the page number (PAGE) */
	previewDocxFieldPage: "Page number",
	/** Docx editor — field type: the number of pages (NUMPAGES) */
	previewDocxFieldNumPages: "Number of pages",
	/** Docx editor — field type: the pages in the section (SECTIONPAGES) */
	previewDocxFieldSectionPages: "Pages in section",
	/** Docx editor — field type: the section's number (SECTION) */
	previewDocxFieldSection: "Section number",
	/** Docx editor — field type: the date (DATE) */
	previewDocxFieldDate: "Date",
	/** Docx editor — field type: the time (TIME) */
	previewDocxFieldTime: "Time",
	/** Docx editor — field type: a bookmark's text (REF) */
	previewDocxFieldRef: "Bookmark text",
	/** Docx editor — field type: the page a bookmark is on (PAGEREF) */
	previewDocxFieldPageRef: "Bookmark page",
	/** Docx editor — field type: a numbered sequence such as figures or tables (SEQ) */
	previewDocxFieldSeq: "Sequence",
	/** Docx editor — field type: the text of the nearest paragraph in a style, such as a running head (STYLEREF) */
	previewDocxFieldStyleRef: "Heading text",
	/** Docx editor — field type: the number of the footnote or endnote a bookmark holds (NOTEREF) */
	previewDocxFieldNoteRef: "Footnote number",
	/** Docx editor — field type: a calculation such as a table total (= SUM(ABOVE)) */
	previewDocxFieldFormula: "Formula",
	/** Docx editor — field type: text chosen by comparing two values (IF) */
	previewDocxFieldIf: "Condition",
	/** Docx editor — field type: 1 or 0 depending on whether a comparison holds (COMPARE) */
	previewDocxFieldCompare: "Comparison",
	/** Docx editor — field type: a property of the document such as its company (DOCPROPERTY) */
	previewDocxFieldDocProperty: "Document property",
	/** Docx editor — field type: a variable stored in the document (DOCVARIABLE) */
	previewDocxFieldDocVariable: "Document variable",
	/** Docx editor — field type: the document's author (AUTHOR) */
	previewDocxFieldAuthor: "Author",
	/** Docx editor — field type: the document's title (TITLE) */
	previewDocxFieldDocTitle: "Title",
	/** Docx editor — field type: the document's subject (SUBJECT) */
	previewDocxFieldSubject: "Subject",
	/** Docx editor — field type: the document's keywords (KEYWORDS) */
	previewDocxFieldKeywords: "Keywords",
	/** Docx editor — field type: the comments in the document's properties (COMMENTS) */
	previewDocxFieldComments: "Comments",
	/** Docx editor — field type: who saved the document last (LASTSAVEDBY) */
	previewDocxFieldLastSavedBy: "Last saved by",
	/** Docx editor — field type: how many times the document was saved (REVNUM) */
	previewDocxFieldRevNum: "Revision number",
	/** Docx editor — field type: the template the document is based on (TEMPLATE) */
	previewDocxFieldTemplate: "Template",
	/** Docx editor — field type: when the document was created (CREATEDATE) */
	previewDocxFieldCreateDate: "Date created",
	/** Docx editor — field type: when the document was last saved (SAVEDATE) */
	previewDocxFieldSaveDate: "Date saved",
	/** Docx editor — field type: when the document was last printed (PRINTDATE) */
	previewDocxFieldPrintDate: "Date printed",
	/** Docx editor — field type: the document's file name (FILENAME) */
	previewDocxFieldFileName: "File name",
	/** Docx editor — field type: the document's word count (NUMWORDS) */
	previewDocxFieldNumWords: "Number of words",
	/** Docx editor — field type: the document's character count without spaces (NUMCHARS) */
	previewDocxFieldNumChars: "Number of characters",
	/** Docx editor — field type: the author name you set for comments and changes (USERNAME) */
	previewDocxFieldUserName: "Your name",
	/** Docx editor — field type: the initials you set for comments (USERINITIALS) */
	previewDocxFieldUserInitials: "Your initials",
	/** Docx editor — field type: an alphabetical index of the marked entries (INDEX) */
	previewDocxFieldIndex: "Index",

	// ── Caption dialog ───────────────────────────────────────────────────────
	/** Docx editor — caption dialog title */
	previewDocxCaptionTitle: "Caption",
	/** Docx editor — caption dialog description */
	previewDocxCaptionDescription: "Adds a numbered caption to the picture, table or paragraph at the cursor.",
	/** Docx editor — caption dialog: the text after the label and number */
	previewDocxCaptionText: "Caption text",
	/** Docx editor — caption dialog: the label such as Figure or Table */
	previewDocxCaptionLabel: "Label",
	/** Docx editor — caption dialog: a label of your own instead of the chosen one */
	previewDocxCaptionNewLabel: "New label",
	/** Docx editor — caption dialog: error under the new label when it holds characters a label can't */
	previewDocxCaptionLabelInvalid: "A label starts with a letter and holds letters, digits and spaces, 40 at most.",
	/** Docx editor — caption dialog: what goes between the number and the caption text */
	previewDocxCaptionSeparator: "Separator",
	/** Docx editor — caption separator: a colon */
	previewDocxCaptionSeparatorColon: "Colon",
	/** Docx editor — caption separator: a period */
	previewDocxCaptionSeparatorPeriod: "Period",
	/** Docx editor — caption separator: a dash */
	previewDocxCaptionSeparatorDash: "Dash",
	/** Docx editor — caption separator: a space */
	previewDocxCaptionSeparatorSpace: "Space",
	/** Docx editor — caption dialog: where the caption goes */
	previewDocxCaptionPosition: "Position",
	/** Docx editor — caption position: below the selected item */
	previewDocxCaptionBelow: "Below selected item",
	/** Docx editor — caption position: above the selected item */
	previewDocxCaptionAbove: "Above selected item",
	/** Docx editor — caption dialog: how captions are numbered */
	previewDocxCaptionNumbering: "Numbering",
	/** Docx editor — caption dialog: the caption has the number without the label */
	previewDocxCaptionExcludeLabel: "Exclude label from caption",

	// ── Table of figures dialog ──────────────────────────────────────────────
	/** Docx editor — table of figures dialog title */
	previewDocxFiguresTitle: "Table of figures",
	/** Docx editor — table of figures dialog description */
	previewDocxFiguresDescription: "Lists the captions of a label with their pages at the cursor.",

	// ── Cross-reference dialog ───────────────────────────────────────────────
	/** Docx editor — cross-reference dialog title */
	previewDocxRefTitle: "Cross-reference",
	/** Docx editor — cross-reference dialog description */
	previewDocxRefDescription: "Refers to a place in the document; update fields to bring it up to date.",
	/** Docx editor — cross-reference dialog: what kind of item to refer to */
	previewDocxRefKind: "Reference type",
	/** Docx editor — reference type: headings */
	previewDocxRefKindHeading: "Heading",
	/** Docx editor — reference type: numbered paragraphs */
	previewDocxRefKindNumbered: "Numbered item",
	/** Docx editor — reference type: bookmarks */
	previewDocxRefKindBookmark: "Bookmark",
	/** Docx editor — reference type: footnotes */
	previewDocxRefKindFootnote: "Footnote",
	/** Docx editor — reference type: endnotes */
	previewDocxRefKindEndnote: "Endnote",
	/** Docx editor — cross-reference dialog: what the reference shows */
	previewDocxRefShow: "Insert reference to",
	/** Docx editor — reference shows: the item's text */
	previewDocxRefShowText: "Text",
	/** Docx editor — reference shows: the paragraph's number relative to where the reference is */
	previewDocxRefShowNumber: "Paragraph number",
	/** Docx editor — reference shows: the paragraph's number alone */
	previewDocxRefShowNumberNoContext: "Paragraph number (no context)",
	/** Docx editor — reference shows: the paragraph's number with every level */
	previewDocxRefShowNumberFullContext: "Paragraph number (full context)",
	/** Docx editor — reference shows: the page the item is on */
	previewDocxRefShowPage: "Page number",
	/** Docx editor — reference shows: "above" or "below" */
	previewDocxRefShowPosition: "Above/below",
	/** Docx editor — reference shows: the note's number */
	previewDocxRefShowNote: "Note number",
	/** Docx editor — reference shows: the note's number formatted as a note mark */
	previewDocxRefShowNoteFormatted: "Note number (formatted)",
	/** Docx editor — reference shows: the whole caption */
	previewDocxRefShowCaption: "Entire caption",
	/** Docx editor — reference shows: the caption's label and number */
	previewDocxRefShowCaptionLabel: "Only label and number",
	/** Docx editor — reference shows: the caption's text */
	previewDocxRefShowCaptionText: "Only caption text",
	/** Docx editor — cross-reference dialog: accessible label of the list of items */
	previewDocxRefItems: "For which item",
	/** Docx editor — cross-reference dialog: the document has no items of the type */
	previewDocxRefNone: "Nothing of this type in the document.",
	/** Docx editor — cross-reference dialog: the reference links to the item */
	previewDocxRefHyperlink: "Insert as hyperlink",
	/** Docx editor — cross-reference dialog: adds "above" or "below" after the reference */
	previewDocxRefIncludePosition: "Include above/below",
	/** Docx editor — cross-reference dialog: the selection is in or touches the item's text, where the reference cannot go */
	previewDocxRefSelf: "A reference can't go inside the text it refers to. Place the cursor elsewhere first.",

	// ── Mark index entry dialog ──────────────────────────────────────────────
	/** Docx editor — mark index entry dialog title */
	previewDocxIndexTitle: "Mark index entry",
	/** Docx editor — mark index entry dialog description */
	previewDocxIndexDescription: "Lists this place in the index under the entry; insert or update the index to see it.",
	/** Docx editor — mark index entry dialog: the entry's text */
	previewDocxIndexEntry: "Main entry",
	/** Docx editor — mark index entry dialog: an entry under the main one */
	previewDocxIndexSubentry: "Subentry",
	/** Docx editor — mark index entry dialog: refer to another entry instead of a page ("See …") */
	previewDocxIndexSee: "Cross-reference (See …)",
	/** Docx editor — mark index entry dialog: error under an entry, subentry or cross-reference holding a character it can't */
	previewDocxIndexTextInvalid: "An entry can't contain a colon, a quotation mark or a backslash.",
	/** Docx editor — mark index entry dialog: the page number is bold */
	previewDocxIndexBold: "Bold page number",
	/** Docx editor — mark index entry dialog: the page number is italic */
	previewDocxIndexItalic: "Italic page number",
	/** Docx editor — mark index entry dialog: marks the entry */
	previewDocxIndexMarkAction: "Mark",

	// ── Insert citation dialog ───────────────────────────────────────────────
	/** Docx editor — insert citation dialog title */
	previewDocxCitationTitle: "Insert citation",
	/** Docx editor — insert citation dialog description */
	previewDocxCitationDescription: "Cite a source of this document, or add a new one. Citations and the bibliography use the APA style.",
	/** Docx editor — insert citation dialog: choose between an existing source and a new one */
	previewDocxCitationSource: "Source",
	/** Docx editor — insert citation dialog: cite a source already in the document */
	previewDocxCitationExisting: "Existing source",
	/** Docx editor — insert citation dialog: add a new source and cite it */
	previewDocxCitationNew: "New source",
	/** Docx editor — insert citation dialog: the document's sources are still being read */
	previewDocxCitationLoading: "Loading sources…",
	/** Docx editor — insert citation dialog: the document has no sources and none can be added */
	previewDocxCitationNone: "This document has no sources.",
	/** Docx editor — insert citation dialog: accessible label of the list of the document's sources */
	previewDocxCitationSources: "Sources in this document",
	/** Docx editor — insert citation dialog: the document's sources name a citation style other than APA */
	previewDocxCitationOtherStyle: "This document's sources use another citation style. New citations are formatted in the APA style.",
	/** Docx editor — toast after Insert Bibliography: the document's sources name a citation style other than APA */
	previewDocxBibliographyOtherStyle:
		"This document's sources use another citation style. The bibliography is formatted in the APA style.",
	/** Docx editor — insert citation dialog: the pages cited, e.g. "12" or "12-14" (optional) */
	previewDocxCitationPages: "Pages cited (optional)",
	/** Docx editor — insert citation dialog: the kind of source */
	previewDocxSourceType: "Type of source",
	/** Docx editor — source type */
	previewDocxSourceTypeBook: "Book",
	/** Docx editor — source type: a chapter or section of a book */
	previewDocxSourceTypeBookSection: "Book section",
	/** Docx editor — source type */
	previewDocxSourceTypeJournalArticle: "Journal article",
	/** Docx editor — source type: an article in a magazine or newspaper */
	previewDocxSourceTypePeriodical: "Article in a periodical",
	/** Docx editor — source type */
	previewDocxSourceTypeConference: "Conference proceedings",
	/** Docx editor — source type */
	previewDocxSourceTypeReport: "Report",
	/** Docx editor — source type */
	previewDocxSourceTypeWebSite: "Website",
	/** Docx editor — source type */
	previewDocxSourceTypeWebDocument: "Document from a website",
	/** Docx editor — source type: anything else */
	previewDocxSourceTypeMisc: "Miscellaneous",
	/** Docx editor — new source: the authors */
	previewDocxSourceAuthors: "Authors",
	/** Docx editor — new source: how to type several authors */
	previewDocxSourceAuthorsHint: "Last, First; Last, First",
	/** Docx editor — new source: the author is an organization, not people */
	previewDocxSourceCorporate: "Corporate author",
	/** Docx editor — new source: the organization that is the author */
	previewDocxSourceCorporateAuthor: "Corporate author",
	/** Docx editor — new source: the title */
	previewDocxSourceTitle: "Title",
	/** Docx editor — new source: the year published */
	previewDocxSourceYear: "Year",
	/** Docx editor — new source: the journal, periodical, book, conference or website the source is in */
	previewDocxSourceContainer: "Published in",
	/** Docx editor — new source: volume number */
	previewDocxSourceVolume: "Volume",
	/** Docx editor — new source: issue number */
	previewDocxSourceIssue: "Issue",
	/** Docx editor — new source: page range */
	previewDocxSourcePages: "Pages",
	/** Docx editor — new source: web address */
	previewDocxSourceUrl: "URL",
	/** Docx editor — new source: city of publication */
	previewDocxSourceCity: "City",
	/** Docx editor — new source: publisher */
	previewDocxSourcePublisher: "Publisher",

	// ── Mail merge dialogs ───────────────────────────────────────────────────
	/** Docx editor — insert merge field dialog title */
	previewDocxMergeFieldTitle: "Insert merge field",
	/** Docx editor — insert merge field dialog description */
	previewDocxMergeFieldDescription: "The field shows each recipient's value when you preview results.",
	/** Docx editor — insert merge field dialog: accessible label of the recipient list's field names */
	previewDocxMergeFieldList: "Fields of the recipient list",
	/** Docx editor — insert merge field dialog: the field's name */
	previewDocxMergeFieldName: "Field name",
	/** Docx editor — insert merge field dialog: why the typed name can't be used */
	previewDocxMergeFieldNameInvalid: "A name starts with a letter and holds letters, digits, spaces and underscores, 40 at most.",
	/** Docx editor — select recipients dialog title */
	previewDocxRecipientsTitle: "Select recipients",
	/** Docx editor — select recipients dialog description */
	previewDocxRecipientsDescription:
		"Choose a CSV or text file: its first row names the fields, each other row is a recipient. The list stays on this device and is not saved with the document.",
	/** Docx editor — select recipients dialog: the file picker */
	previewDocxRecipientsFile: "Recipient list",
	/** Docx editor — select recipients dialog: the file could not be read as a list */
	previewDocxRecipientsInvalid: "This file can't be used as a recipient list.",
	/** Docx editor — select recipients dialog: no list chosen yet */
	previewDocxRecipientsNone: "No recipient list selected.",
	/** Docx editor — select recipients dialog: how many recipients and fields the list has; either number can be 1, so keep a form that reads right for any count ("Recipients: 1, fields: 1.") */
	previewDocxRecipientsLoaded: "Recipients: {{records}}, fields: {{fields}}.",
	/** Docx editor — select recipients dialog: lets go of the list */
	previewDocxRecipientsRemove: "Remove list",
	/** Docx editor — mail merge dialogs: closes the dialog */
	previewDocxRecipientsDone: "Done",
	/** Docx editor — preview results dialog title */
	previewDocxMergePreviewTitle: "Preview results",
	/** Docx editor — preview results dialog description */
	previewDocxMergePreviewDescription: "Show a recipient's values in the merge fields.",
	/** Docx editor — preview results dialog: switch between recipients' values and field names */
	previewDocxMergePreviewShow: "Preview results",
	/** Docx editor — preview results dialog: the previous recipient */
	previewDocxMergePreviewPrevious: "Previous",
	/** Docx editor — preview results dialog: the next recipient */
	previewDocxMergePreviewNext: "Next",
	/** Docx editor — preview results dialog: which recipient shows */
	previewDocxMergePreviewRecord: "Recipient {{record}} of {{count}}",
	/** Docx editor — preview results dialog: the merge fields show their names */
	previewDocxMergePreviewNames: "Showing field names",

	// ── Bookmark dialog ──────────────────────────────────────────────────────
	/** Docx editor — bookmark dialog title */
	previewDocxBookmarkTitle: "Bookmarks",
	/** Docx editor — bookmark dialog description */
	previewDocxBookmarkDescription: "Name the place at the cursor to link to it, or rename, delete and go to bookmarks.",
	/** Docx editor — bookmark dialog: the name field */
	previewDocxBookmarkName: "Bookmark name",
	/** Docx editor — bookmark dialog: why the typed name can't be used */
	previewDocxBookmarkNameInvalid: "A name starts with a letter and holds letters, digits and underscores, 40 at most.",
	/** Docx editor — bookmark dialog: the typed name is taken */
	previewDocxBookmarkNameTaken: "A bookmark with this name already exists.",
	/** Docx editor — bookmark dialog: adds a bookmark with the typed name at the cursor */
	previewDocxBookmarkAdd: "Add",
	/** Docx editor — bookmark dialog: gives the selected bookmark the typed name */
	previewDocxBookmarkRenameAction: "Rename",
	/** Docx editor — bookmark dialog: deletes the selected bookmark */
	previewDocxBookmarkDeleteAction: "Delete",
	/** Docx editor — bookmark dialog: moves the cursor to the selected bookmark */
	previewDocxBookmarkGoTo: "Go to",
	/** Docx editor — bookmark dialog: accessible label of the list of the document's bookmarks */
	previewDocxBookmarkList: "Bookmarks in this document",
	/** Docx editor — bookmark dialog: the document has none */
	previewDocxBookmarkNone: "No bookmarks yet."
} as const
