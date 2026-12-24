// "preview" namespace, Word document editor — the editor itself: its toolbar row, clipboard and spelling menu, locked
// parts, saving and the author prompt. Spread into preview.ts; same catalog rules.
export const previewDocxEditor = {
	/** Docx editor — toolbar button: undo the last change */
	previewDocxUndo: "Undo",
	/** Docx editor — toolbar button: redo the change last undone */
	previewDocxRedo: "Redo",
	/** Docx editor — toolbar button: bold text */
	previewDocxBold: "Bold",
	/** Docx editor — toolbar button: italic text */
	previewDocxItalic: "Italic",
	/** Docx editor — toolbar button: underlined text */
	previewDocxUnderline: "Underline",
	/** Docx editor — toolbar button: struck-through text */
	previewDocxStrikethrough: "Strikethrough",
	/** Docx editor — toolbar button: remove direct character formatting */
	previewDocxClearFormatting: "Clear formatting",
	/** Docx editor — accessible name of the paragraph style picker */
	previewDocxParagraphStyle: "Paragraph style",
	/** Docx editor — paragraph style picker shows this when the selected paragraphs have different styles */
	previewDocxStyleMixed: "Several styles",
	/** Docx editor — paragraph style: Word's Normal style */
	previewDocxStyleNormal: "Normal",
	/** Docx editor — paragraph style: Word's Title style */
	previewDocxStyleTitle: "Title",
	/** Docx editor — paragraph style: Word's Subtitle style */
	previewDocxStyleSubtitle: "Subtitle",
	/** Docx editor — paragraph style: a heading level */
	previewDocxStyleHeading: "Heading {{level}}",
	/** Docx editor — paragraph style: Word's Quote style */
	previewDocxStyleQuote: "Quote",
	/** Docx editor — command name: apply one of the document's styles */
	previewDocxApplyStyle: "Apply style",
	/** Docx editor — command name: create a new style */
	previewDocxNewStyle: "New style",
	/** Docx editor — command name: change a style's definition */
	previewDocxModifyStyle: "Modify style",
	/** Docx editor — the Styles pane (lists every style of the document); also its toggle button */
	previewDocxStylesPane: "Styles",
	/** Docx editor — Styles pane: close button */
	previewDocxStylesPaneClose: "Close styles pane",
	/** Docx editor — Styles pane: filter box placeholder */
	previewDocxStylesFilter: "Filter styles",
	/** Docx editor — Styles pane: no style matches the filter */
	previewDocxStylesNone: "No matching styles",
	/** Docx editor — Styles pane: accessible name of a style's menu button */
	previewDocxStyleActions: "Actions for {{name}}",
	/** Docx editor — Styles pane menu: open the Modify Style dialog */
	previewDocxModifyStyleAction: "Modify…",
	/** Docx editor — Styles pane menu: make the style look like the selected text */
	previewDocxUpdateStyleToMatch: "Update to match selection",
	/** Docx editor — Styles pane menu note under the disabled Modify and Update items: an RTF file's own styles can't be changed (new styles can) */
	previewDocxStyleKeptInRtf: "RTF files keep their own styles as they are. Create a new style to change the look.",
	/** Docx editor — Styles pane button: open the New Style dialog */
	previewDocxNewStyleAction: "New style…",
	/** Docx editor — New Style dialog: the name a new style starts with, numbered so no style has it ("Style1") */
	previewDocxNewStyleName: "Style{{number}}",
	/** Docx editor — New Style dialog title */
	previewDocxNewStyleTitle: "Create new style",
	/** Docx editor — Modify Style dialog title */
	previewDocxModifyStyleTitle: "Modify style",
	/** Docx editor — New/Modify Style dialog description */
	previewDocxStyleDialogBody: "Changes apply to all text in this style.",
	/** Docx editor — New Style dialog: submit button */
	previewDocxNewStyleSubmit: "Create",
	/** Docx editor — style dialog field: the style's name */
	previewDocxStyleName: "Name",
	/** Docx editor — style dialog field: paragraph or character style */
	previewDocxStyleType: "Style type",
	/** Docx editor — style type: formats whole paragraphs */
	previewDocxStyleTypeParagraph: "Paragraph",
	/** Docx editor — style type: formats selected characters */
	previewDocxStyleTypeCharacter: "Character",
	/** Docx editor — style dialog field: the style this one inherits from */
	previewDocxStyleBasedOn: "Based on",
	/** Docx editor — style dialog "Based on" choice: inherits from no style */
	previewDocxStyleNoBase: "(no style)",
	/** Docx editor — style dialog "Based on" choice for a character style: the document's default character formatting */
	previewDocxStyleDefaultCharacterBase: "Default Paragraph Font",
	/** Docx editor — style dialog field: the style of the paragraph after one in this style */
	previewDocxStyleNext: "Style for following paragraph",
	/** Docx editor — style dialog "following paragraph" choice: the same style again */
	previewDocxStyleNextSame: "(this style)",
	/** Docx editor — style dialog field: font name */
	previewDocxStyleFont: "Font",
	/** Docx editor — style dialog field: font size in points */
	previewDocxStyleSize: "Size (pt)",
	/** Docx editor — style dialog: text colour button */
	previewDocxStyleColor: "Font color",
	/** Docx editor — style dialog field: paragraph alignment */
	previewDocxStyleAlignment: "Alignment",
	/** Docx editor — style dialog alignment choice: as the style it is based on */
	previewDocxStyleAlignInherit: "As based on",
	/** Docx editor — style dialog: a field holds no valid value or the name is empty */
	previewDocxStyleInvalid: "Check the name and the values.",
	/** Docx editor — style dialog: another style (or a built-in one) already has the name typed */
	previewDocxStyleNameTaken: "A style with this name already exists.",
	/** Docx editor — toolbar button: align paragraph to the start (left in left-to-right text) */
	previewDocxAlignStart: "Align left",
	/** Docx editor — toolbar button: center paragraph */
	previewDocxAlignCenter: "Center",
	/** Docx editor — toolbar button: align paragraph to the end (right in left-to-right text) */
	previewDocxAlignEnd: "Align right",
	/** Docx editor — toolbar button: justify paragraph */
	previewDocxAlignJustify: "Justify",
	/** Docx editor — toolbar button: bulleted list */
	previewDocxBulletList: "Bulleted list",
	/** Docx editor — toolbar button: numbered list */
	previewDocxNumberedList: "Numbered list",
	/** Docx editor — toolbar button: move list item one level in */
	previewDocxIndent: "Increase indent",
	/** Docx editor — toolbar button: move list item one level out */
	previewDocxOutdent: "Decrease indent",
	/** Docx editor — command name: give the list a format from the bullet, numbering or multilevel library */
	previewDocxListLibrary: "List format",
	/** Docx editor — toolbar menu: bullet glyphs for a bulleted list */
	previewDocxBulletLibrary: "Bullet library",
	/** Docx editor — toolbar menu: number formats for a numbered list, and restarting or continuing its numbers */
	previewDocxNumberingLibrary: "Numbering library",
	/** Docx editor — toolbar menu: list formats numbering every level (1, 1.1, 1.1.1) */
	previewDocxMultilevelList: "Multilevel list",
	/** Docx editor — accessible name of a list format in a library menu; {{sample}} shows its first markers, e.g. "1. 2. 3." */
	previewDocxListFormatSample: "List format {{sample}}",
	/** Docx editor — menu item: number this list item 1 again (Word's "Restart at 1") */
	previewDocxRestartNumbering: "Restart at 1",
	/** Docx editor — menu item: join this list item to the numbered list before it (Word's "Continue Numbering") */
	previewDocxContinueNumbering: "Continue numbering",
	/** Docx editor — menu item opening the dialog that sets a list item's number */
	previewDocxSetNumberingValueAction: "Set numbering value…",
	/** Docx editor — Set numbering value dialog title */
	previewDocxSetNumberingValueTitle: "Set numbering value",
	/** Docx editor — Set numbering value dialog text */
	previewDocxSetNumberingValueBody: "The number this list item shows. The items after it count on from it.",
	/** Docx editor — Set numbering value dialog field label */
	previewDocxSetNumberingValueLabel: "Set value to",
	/** Docx editor — Set numbering value dialog error: {{max}} is the largest number allowed */
	previewDocxSetNumberingValueInvalid: "Enter a whole number from 0 to {{max}}.",
	/** Docx editor — Set numbering value dialog submit button */
	previewDocxSetNumberingValueSubmit: "Set value",
	/** Docx editor — command name: give the list a bullet, number format or multilevel definition of the user's own */
	previewDocxDefineListAction: "Define new list format",
	/** Docx editor — bullet library menu item opening the dialog to define a bullet */
	previewDocxDefineBulletAction: "Define new bullet…",
	/** Docx editor — numbering library menu item opening the dialog to define a number format */
	previewDocxDefineNumberAction: "Define new number format…",
	/** Docx editor — multilevel list menu item opening the dialog to define every level of a list */
	previewDocxDefineMultilevelAction: "Define new multilevel list…",
	/** Docx editor — Define new bullet dialog title */
	previewDocxDefineBulletTitle: "Define new bullet",
	/** Docx editor — Define new bullet dialog text */
	previewDocxDefineBulletBody: "Pick the character the list items start with.",
	/** Docx editor — Define new number format dialog title */
	previewDocxDefineNumberTitle: "Define new number format",
	/** Docx editor — Define new number format dialog text */
	previewDocxDefineNumberBody: "Choose how the list items are numbered.",
	/** Docx editor — Define new multilevel list dialog title */
	previewDocxDefineMultilevelTitle: "Define new multilevel list",
	/** Docx editor — Define new multilevel list dialog text */
	previewDocxDefineMultilevelBody: "Pick a level, then choose how its items are numbered and indented.",
	/** Docx editor — list definition dialog field label: the bullet character */
	previewDocxDefineBulletCharacter: "Bullet character",
	/** Docx editor — accessible name of the grid of bullet characters to pick from */
	previewDocxDefineBulletSymbols: "Bullet characters",
	/** Docx editor — list definition dialog button: pick a picture from this device as the bullet */
	previewDocxDefineBulletPicture: "Picture…",
	/** Docx editor — list definition dialog button: pick another picture for the bullet */
	previewDocxDefineBulletPictureChange: "Change picture…",
	/** Docx editor — list definition dialog button: use the bullet character instead of the picture */
	previewDocxDefineBulletPictureRemove: "Remove picture",
	/** Docx editor — alternative text of the picture chosen as the bullet */
	previewDocxDefineBulletPictureAlt: "Picture bullet",
	/** Docx editor — list definition dialog note under a picture bullet */
	previewDocxDefineBulletPictureHint: "The bullet character shows where the picture cannot.",
	/** Docx editor — list definition dialog error: the bullet field holds more than one character or a % sign */
	previewDocxDefineBulletInvalid: "Enter one character, not %.",
	/** Docx editor — list definition dialog field label: the numbering style (1, 2, 3 or a, b, c and so on) */
	previewDocxDefineNumberStyle: "Number style",
	/** Docx editor — list definition dialog field label: the first number of the list */
	previewDocxDefineStartAt: "Start at",
	/** Docx editor — list definition dialog field label: text shown before the number, e.g. "(" */
	previewDocxDefineTextBefore: "Text before number",
	/** Docx editor — list definition dialog field label: text shown after the number, e.g. "." */
	previewDocxDefineTextAfter: "Text after number",
	/** Docx editor — list definition dialog switch: show the numbers of the levels above before this level's, e.g. 1.2.3 */
	previewDocxDefineWithAbove: "Include numbers of the levels above",
	/** Docx editor — list definition dialog field label: where the number sits relative to its position */
	previewDocxDefineAlignment: "Number alignment",
	/** Docx editor — list definition dialog field label: the indent of the item's text; {{unit}} is in or cm */
	previewDocxDefineTextIndent: "Text indent ({{unit}})",
	/** Docx editor — list definition dialog field label: how far the number hangs before the text; {{unit}} is in or cm */
	previewDocxDefineHanging: "Hanging ({{unit}})",
	/** Docx editor — accessible name of the row of level buttons in the multilevel list dialog */
	previewDocxDefineLevel: "Level",
	/** Docx editor — accessible name of one level button; {{level}} is 1 to 9 */
	previewDocxDefineLevelNumber: "Level {{level}}",
	/** Docx editor — list definition dialog heading of the sample markers */
	previewDocxDefinePreview: "Preview",
	/** Docx editor — list definition dialog error when a field holds a value no list can take */
	previewDocxDefineInvalid:
		"Check the fields: a number needs a start from 0 to 32767, text without %, and indents up to 22 inches (55.88 cm).",
	/** Docx editor — number style: a bullet instead of a number */
	previewDocxListFormatBullet: "Bullet",
	/** Docx editor — number style: 1, 2, 3 */
	previewDocxListFormatDecimal: "1, 2, 3",
	/** Docx editor — number style: 01, 02, 03 */
	previewDocxListFormatDecimalZero: "01, 02, 03",
	/** Docx editor — number style: I, II, III */
	previewDocxListFormatUpperRoman: "I, II, III",
	/** Docx editor — number style: i, ii, iii */
	previewDocxListFormatLowerRoman: "i, ii, iii",
	/** Docx editor — number style: A, B, C */
	previewDocxListFormatUpperLetter: "A, B, C",
	/** Docx editor — number style: a, b, c */
	previewDocxListFormatLowerLetter: "a, b, c",
	/** Docx editor — number style: 1st, 2nd, 3rd (English ordinals as Word writes them) */
	previewDocxListFormatOrdinal: "1st, 2nd, 3rd",
	/** Docx editor — number style: numbers spelled out (One, Two, Three) */
	previewDocxListFormatCardinalText: "One, Two, Three",
	/** Docx editor — number style: ordinals spelled out (First, Second, Third) */
	previewDocxListFormatOrdinalText: "First, Second, Third",
	/** Docx editor — number style: no number, only the text before and after it */
	previewDocxListFormatNone: "(none)",
	/** Docx editor — overflow menu checkbox: save changes automatically after a pause in editing */
	previewDocxAutosave: "Save automatically",
	/** Docx editor — toolbar button opening find with the replace field */
	previewDocxFindReplaceAction: "Find and replace",
	/** Docx editor — toast after Replace all, for one replacement */
	previewDocxReplacedCount_one: "Replaced {{count}} match",
	/** Docx editor — as previewDocxReplacedCount_one, for several */
	previewDocxReplacedCount_other: "Replaced {{count}} matches",
	/** Docx editor — toast when Replace all finds matches but every one is in locked content or deleted text */
	previewDocxReplaceAllUnreplaceable: "None of these matches can be replaced: they are in locked content or deleted text.",
	/** Docx editor — toast when Replace all finds too many matches in content controls to replace them at once */
	previewDocxReplaceAllTooLarge: "Too many of these matches are in content controls to replace them all at once.",
	/** Docx editor — context and touch menu: cut the selection */
	previewDocxCut: "Cut",
	/** Docx editor — context and touch menu: copy the selection */
	previewDocxCopy: "Copy",
	/** Docx editor — context and touch menu: paste the clipboard */
	previewDocxPaste: "Paste",
	/** Docx editor — context and touch menu: select the whole document */
	previewDocxSelectAll: "Select all",
	/** Docx editor — context menu on a hyperlink: open its web page, or go to the place in the document it points to */
	previewDocxOpenLink: "Open link",
	/** Docx editor — context menu, beside Open link: the click that follows a link; {{modifier}} is Ctrl, or ⌘ on a Mac */
	previewDocxOpenLinkClick: "{{modifier}}+Click",
	/** Docx editor — toast when the browser refuses access to the clipboard; names the keyboard shortcut that still works */
	previewDocxClipboardBlocked: "Access to the clipboard was blocked. Use {{shortcut}} instead.",
	/** Docx editor — context menu while spelling suggestions load */
	previewDocxSpellingLoading: "Looking for suggestions…",
	/** Docx editor — context menu when a misspelled word has no suggestions */
	previewDocxSpellingNone: "No suggestions",
	/** Docx editor — context menu: stop marking this word in this document */
	previewDocxSpellingIgnoreAll: "Ignore all",
	/** Docx editor — context menu: add the word to the user's own dictionary (synced across devices) */
	previewDocxSpellingAdd: "Add to dictionary",
	/** Docx editor — context menu on a word repeated right after itself: delete the repetition */
	previewDocxSpellingDeleteRepeated: "Delete repeated word",
	/** Docx editor — context menu on a repeated word: stop flagging this repetition */
	previewDocxSpellingIgnoreRepeated: "Ignore",
	/** Docx editor — toast after opening: blocks the save check could not prove safe stay as they are, for one */
	previewDocxLockedBlocks_one: "{{count}} paragraph or table can't be edited without changing how it is stored, so it stays as it is.",
	/** Docx editor — as previewDocxLockedBlocks_one, for several */
	previewDocxLockedBlocks_other:
		"{{count}} paragraphs or tables can't be edited without changing how they are stored, so they stay as they are.",
	/** Docx editor — toolbar badge while the cursor is in a part that can't be edited */
	previewDocxLocked: "Can't edit here",
	/** Docx editor — locked part popover title */
	previewDocxLockedTitle: "This part stays as it is",
	/** Docx editor — locked part reason: Word marks the content as locked */
	previewDocxLockedContent: "It's locked in Word.",
	/** Docx editor — locked part reason: editing it here could change how Word stores it */
	previewDocxLockedProof: "Editing it here could change how it's stored, so it's left untouched.",
	/** Docx editor — locked part reason: a structure the editor can't change yet (fields across paragraphs, unusual tables...) */
	previewDocxLockedStructure: "It uses a structure this editor can't change yet.",
	/** Docx editor — toast when saving refuses because the written file did not pass the check; the edits stay open and unsaved, with an action copying the document's text */
	previewDocxSaveRefused:
		"The document couldn't be saved without risking damage to it. It stays open with your changes, unsaved; copy its text to keep them.",
	/** Docx editor — toast when saving an RTF file refuses because it holds a reply to a comment or a resolved comment, which RTF comments cannot have; the edits stay open and unsaved */
	previewDocxSaveRefusedRtfComments:
		"RTF files can't keep replies to comments or resolved comments. Delete the replies and reopen the comments to save, or use Download as to keep them in a Word document.",
	/** Docx editor — toast when saving an RTF file refuses because an edit changed a style the file defines, which RTF cannot hold (each paragraph states its style's formatting); the edits stay open and unsaved */
	previewDocxSaveRefusedRtfStyles:
		"RTF files can't keep changes to their own styles. Undo the style changes to save, or use Download as to keep them in a Word document.",
	/** Docx editor — toast once an OpenDocument save is stored: the file's older format version (ODF 1.0/1.1) can't mark which text a comment covers, so the comment was saved at the start of that text, for one */
	previewDocxSaveCommentPoint_one:
		"This document's older OpenDocument version can't mark which text a comment covers, so {{count}} comment was saved at the start of its text.",
	/** Docx editor — as previewDocxSaveCommentPoint_one, for several */
	previewDocxSaveCommentPoint_other:
		"This document's older OpenDocument version can't mark which text a comment covers, so {{count}} comments were saved at the start of their text.",
	/** Docx editor — action on the save-refused toast: copies the document's text as edited */
	previewDocxSaveRefusedCopy: "Copy text",
	/** Docx editor — toast once a save is stored: edited parts the save check refused were saved as they were last saved, and went back to that in the editor (undo brings the edits back), for one */
	previewDocxSaveLocked_one:
		"{{count}} paragraph or table couldn't be saved with your latest changes, so it was saved as it was before them and is back to that here. Undo brings your changes back.",
	/** Docx editor — as previewDocxSaveLocked_one, for several */
	previewDocxSaveLocked_other:
		"{{count}} paragraphs or tables couldn't be saved with your latest changes, so they were saved as they were before them and are back to that here. Undo brings your changes back.",
	/** Docx editor — as previewDocxSaveLocked when the editor could not take all of them back (some were edited while the file was stored), for one */
	previewDocxSaveLockedKept_one:
		"{{count}} paragraph or table couldn't be saved with your latest changes, so the file has it as it was before those changes. If you changed it while it saved, your changes are still here, unsaved; otherwise undo brings them back.",
	/** Docx editor — as previewDocxSaveLockedKept_one, for several */
	previewDocxSaveLockedKept_other:
		"{{count}} paragraphs or tables couldn't be saved with your latest changes, so the file has them as they were before those changes. Any you changed while it saved keep your changes here, unsaved; undo brings back the others.",
	/** Docx editor — toast while a save looks for the changes the save check refuses (the editor waits meanwhile) */
	previewDocxSaveSearching: "Checking which changes can be saved…",
	/** Docx editor — notice under the toolbar while autosave is held because the save check refused the document; {{shortcut}} is the save shortcut, e.g. ⌘S */
	previewDocxAutosaveHeld: "Changes aren't being saved automatically: this document needs a save by you. Press {{shortcut}} to save.",
	/** Docx editor — the same notice when the user has no key bound to Save (Settings → Keyboard): points to the Save button instead */
	previewDocxAutosaveHeldNoKey:
		"Changes aren't being saved automatically: this document needs a save by you. Use the Save button to save.",
	/** Docx editor — tooltip of the thin bar along the top of the pages while their layout is being redone */
	previewDocxLayoutUpdating: "Laying out pages…",
	/** Docx editor — action on the save-locked toast: copies the text the user had typed into those parts */
	previewDocxSaveLockedCopy: "Copy my changes",
	/** Docx editor — toast when a command that runs in the background (updating fields, inserting a picture) failed */
	previewDocxCommandFailed: "That change couldn't be made.",
	/** Docx editor — ⋯ menu switch: every field shows its code instead of its result (Word's Alt+F9) */
	previewDocxShowFieldCodes: "Show field codes",
	/** Docx editor — context menu item on a field: shows its code instead of its result, or back (Word's Shift+F9) */
	previewDocxToggleFieldCode: "Toggle field code",
	/** Docx editor — Home > Paragraph toggle button: shows paragraph marks, spaces, tabs, breaks and hidden text (Word's "Show/Hide ¶", Ctrl+Shift+8) */
	previewDocxShowFormattingMarks: "Show/Hide ¶",
	/** Docx editor, formatting marks shown — label on the dotted line drawn for a page break (as Word labels it) */
	previewDocxMarkPageBreak: "Page Break",
	/** Docx editor, formatting marks shown — label on the dotted line drawn for a column break */
	previewDocxMarkColumnBreak: "Column Break",
	/** Docx editor, formatting marks shown — label on the double dotted line of a section break after which the next section starts on a new page */
	previewDocxMarkSectionNextPage: "Section Break (Next Page)",
	/** Docx editor, formatting marks shown — label of a section break after which the next section continues on the same page */
	previewDocxMarkSectionContinuous: "Section Break (Continuous)",
	/** Docx editor, formatting marks shown — label of a section break after which the next section starts on the next even-numbered page */
	previewDocxMarkSectionEvenPage: "Section Break (Even Page)",
	/** Docx editor, formatting marks shown — label of a section break after which the next section starts on the next odd-numbered page */
	previewDocxMarkSectionOddPage: "Section Break (Odd Page)",
	/** Docx editor, formatting marks shown — label of a section break after which the next section starts in the next column */
	previewDocxMarkSectionNextColumn: "Section Break (Next Column)",
	/** Docx editor — what a screen reader announces for a footnote reference in the text, followed by its number (e.g. "Footnote 1") */
	previewDocxReadFootnote: "Footnote",
	/** Docx editor — what a screen reader announces for an endnote reference in the text, followed by its number (e.g. "Endnote 1") */
	previewDocxReadEndnote: "Endnote",
	/** Docx editor — what a screen reader announces where a comment is anchored in the text */
	previewDocxReadComment: "Comment",
	/** Docx editor — screen reader description of the document's editing area: Tab works as in Word instead of moving focus, Escape leaves (from a header, footer or note it first goes back to the body text) */
	previewDocxEditorKeys: "Tab inserts a tab or moves to the next table cell. Press Escape to leave the editor.",
	/** Docx editor — bar above a document Word protects with a password to modify (w:writeProtection): it opens view-only until the password is given */
	previewDocxWritePassword: "This document needs a password to be edited. You can view it without one.",
	/** Docx editor — the same bar when the password uses a hash method the app can't check (e.g. MD5): it stays view-only */
	previewDocxWritePasswordUnsupported:
		"This document needs a password to be edited, and its password can't be checked here, so it can only be viewed.",
	/** Docx editor — bar above a document its author recommends opening read-only (Word's "Read-only recommended"), with no password */
	previewDocxWriteRecommended: "The author recommends opening this document read-only.",
	/** Docx editor — button in that bar: edit the document anyway, as Word offers */
	previewDocxWriteEditAnyway: "Edit anyway",
	/** Docx editor — button in the password bar: asks for the password to modify */
	previewDocxWriteEnterPassword: "Edit…",
	/** Docx editor — title of the prompt for a document's password to modify */
	previewDocxWritePasswordTitle: "Password to edit",
	/** Docx editor — body of that prompt; name is the file's name */
	previewDocxWritePasswordBody: "Enter the password to edit “{{name}}”. The document keeps its password.",
	/** Docx editor — that prompt's submit button and status while the password is checked */
	previewDocxWritePasswordChecking: "Checking…",
	/** Docx editor — under that prompt's field after a wrong password; the document stays view-only */
	previewDocxWritePasswordWrong: "That password isn't right. Try again, or cancel to keep viewing.",
	/** Docx editor — label of the prompt's password field */
	previewDocxWritePasswordLabel: "Password",
	/** Docx editor — submit button of that prompt */
	previewDocxWritePasswordSubmit: "Edit",
	/** Docx editor — View tab button: zoom to 100 % */
	previewDocxZoom100Action: "Zoom to 100%",
	/** Docx editor — accessible name of the status bar's page indicator, which opens Go To */
	previewDocxPageIndicatorAction: "Page {{current}} of {{total}}, go to a page",
	/** Docx editor — Go To popover: label of the page number field */
	previewDocxGoToPage: "Enter page number",
	/** Docx editor — Go To popover: button that goes to the page typed */
	previewDocxGoToAction: "Go to",
	/** Docx editor — Home tab Find menu: Word's "Advanced Find", the find bar above the document (Find opens the Navigation pane) */
	previewDocxFindAdvanced: "Advanced find…",
	/** Docx editor — View tab toggle and title of the pane left of the pages listing the headings, page thumbnails and search results (Word's "Navigation Pane") */
	previewDocxNavigation: "Navigation",
	/** Docx editor — View tab: label of the toggle showing the Navigation pane (Word's "Navigation Pane" check box) */
	previewDocxNavigationPane: "Navigation pane",
	/** Docx editor — View tab toggle showing the rulers above and left of the pages (Word's "Ruler" check box); accessible name of the horizontal ruler */
	previewDocxRuler: "Ruler",
	/** Docx editor — accessible name of the vertical ruler left of the pages */
	previewDocxRulerVertical: "Vertical ruler",
	/** Docx editor, ruler — the marker setting the first line's indent */
	previewDocxRulerFirstLine: "First line indent",
	/** Docx editor, ruler — the marker setting the indent of the lines after the first */
	previewDocxRulerHanging: "Hanging indent",
	/** Docx editor, ruler — the marker setting the paragraph's left indent */
	previewDocxRulerLeftIndent: "Left indent",
	/** Docx editor, ruler — the marker setting the paragraph's right indent */
	previewDocxRulerRightIndent: "Right indent",
	/** Docx editor, ruler — the boundary setting the page's left margin */
	previewDocxRulerMarginLeft: "Left margin",
	/** Docx editor, ruler — the boundary setting the page's right margin */
	previewDocxRulerMarginRight: "Right margin",
	/** Docx editor, ruler — the boundary setting the page's top margin */
	previewDocxRulerMarginTop: "Top margin",
	/** Docx editor, ruler — the boundary setting the page's bottom margin */
	previewDocxRulerMarginBottom: "Bottom margin",
	/** Docx editor, ruler — a tab stop marker; {{alignment}} is Left, Center, Right, Decimal or Bar */
	previewDocxRulerTabStop: "{{alignment}} tab stop",
	/** Docx editor, ruler — the button left of the ruler choosing the kind of tab stop a click on the ruler sets; {{alignment}} is the current kind */
	previewDocxRulerTabSelector: "Tab stop type: {{alignment}}. Click to change it, click the ruler to set a stop",
	/** Docx editor, ruler — a marker's position; {{unit}} is in or cm */
	previewDocxRulerValue: "{{value}} {{unit}}",
	/** Docx editor, Navigation pane — button closing the pane */
	previewDocxNavigationClose: "Close navigation pane",
	/** Docx editor, Navigation pane — placeholder and accessible name of the search box (Ctrl+F focuses it) */
	previewDocxNavigationSearch: "Search document",
	/** Docx editor, Navigation pane — tab listing the document's headings */
	previewDocxNavigationHeadings: "Headings",
	/** Docx editor, Navigation pane — tab showing a thumbnail of each page */
	previewDocxNavigationPages: "Pages",
	/** Docx editor, Navigation pane — tab listing each search match with the text around it */
	previewDocxNavigationResults: "Results",
	/** Docx editor, Navigation pane — under the search box: which match is selected, of how many */
	previewDocxNavigationResultOf: "Result {{current, number}} of {{total, number}}",
	/** Docx editor, Navigation pane — as previewDocxNavigationResultOf when there are more matches than are listed */
	previewDocxNavigationResultCapped: "Result {{current, number}} of more than {{total, number}}",
	/** Docx editor, Navigation pane — the search found nothing */
	previewDocxNavigationNoMatches: "No matches",
	/** Docx editor, Navigation pane — button going to the previous search match */
	previewDocxNavigationPrevious: "Previous result",
	/** Docx editor, Navigation pane — button going to the next search match */
	previewDocxNavigationNext: "Next result",
	/** Docx editor, Navigation pane — Results tab before anything is searched */
	previewDocxNavigationSearchHint: "Search the document to list each match here.",
	/** Docx editor, Navigation pane — Headings tab of a document with no headings */
	previewDocxNavigationNoHeadings: "No headings. Apply a heading style on the Home tab to list a heading here.",
	/** Docx editor, Navigation pane — accessible name of the button showing a heading's subheadings; heading is its text */
	previewDocxNavigationExpand: "Expand “{{heading}}”",
	/** Docx editor, Navigation pane — accessible name of the button hiding a heading's subheadings; heading is its text */
	previewDocxNavigationCollapse: "Collapse “{{heading}}”",
	/** Docx editor, Navigation pane — accessible name of a page thumbnail, which goes to that page */
	previewDocxNavigationPage: "Page {{page, number}}",
	/** Docx editor, Navigation pane — Results tab: label before a match found in a page header */
	previewDocxNavigationInHeader: "Header",
	/** Docx editor, Navigation pane — Results tab: label before a match found in a page footer */
	previewDocxNavigationInFooter: "Footer",
	/** Docx editor, Navigation pane — Results tab: label before a match found in a footnote */
	previewDocxNavigationInFootnote: "Footnote",
	/** Docx editor, Navigation pane — Results tab: label before a match found in an endnote */
	previewDocxNavigationInEndnote: "Endnote",
	/** Docx editor, Navigation pane — Results tab: label before a match found in a text box */
	previewDocxNavigationInTextBox: "Text box",
	/** Docx editor — status bar: the document's word count (Word's) */
	previewDocxWordCountStatus_one: "{{count, number}} word",
	/** Docx editor — as previewDocxWordCountStatus_one, for several */
	previewDocxWordCountStatus_other: "{{count, number}} words",
	/** Docx editor — status bar with a selection: words selected of the document's word count */
	previewDocxWordCountSelected_one: "{{selected, number}} of {{count, number}} word",
	/** Docx editor — as previewDocxWordCountSelected_one, for several */
	previewDocxWordCountSelected_other: "{{selected, number}} of {{count, number}} words",
	/** Docx editor — accessible name of the status bar's word count, which opens the Word Count dialog; status is its text */
	previewDocxWordCountAction: "{{status}}, word count",
	/** Docx editor — Review tab button and title of Word's Word Count dialog */
	previewDocxWordCountTitle: "Word count",
	/** Docx editor, Word Count dialog — heading of the statistics list */
	previewDocxWordCountStatistics: "Statistics:",
	/** Docx editor, Word Count dialog — row: pages */
	previewDocxWordCountPages: "Pages",
	/** Docx editor, Word Count dialog — row: words */
	previewDocxWordCountWords: "Words",
	/** Docx editor, Word Count dialog — row: characters, spaces left out */
	previewDocxWordCountCharactersNoSpaces: "Characters (no spaces)",
	/** Docx editor, Word Count dialog — row: characters, spaces included */
	previewDocxWordCountCharacters: "Characters (with spaces)",
	/** Docx editor, Word Count dialog — row: paragraphs */
	previewDocxWordCountParagraphs: "Paragraphs",
	/** Docx editor, Word Count dialog — row: lines */
	previewDocxWordCountLines: "Lines",
	/** Docx editor, Word Count dialog — check box: whether text boxes, footnotes and endnotes count (Word's) */
	previewDocxWordCountIncludeNotes: "Include text boxes, footnotes and endnotes",
	/** Docx editor, Word Count dialog — button closing it */
	previewDocxWordCountClose: "Close",
	/** Docx editor — Review tab ribbon group: spelling and word count (Word's "Proofing") */
	previewDocxRibbonProofing: "Proofing",
	/** Docx editor — Review tab ribbon group holding Read Aloud (Word's "Speech") */
	previewDocxRibbonSpeech: "Speech",
	/** Docx editor — Review tab toggle: reads the selection, or from the cursor on, out loud with the device's voice (Word's "Read Aloud") */
	previewDocxReadAloud: "Read Aloud",
	/** Docx editor — toast: Read Aloud found no speech voice installed on the device (network voices are never used) */
	previewDocxReadAloudNoVoice: "Read Aloud needs a speech voice installed on this device.",

	// ── Keyboard shortcuts list (Settings → Keyboard, Word group) ───────────
	/** Shortcuts list, Word — key that gives the paragraphs Word's Normal style */
	previewDocxKeyStyleNormal: "Normal style",
	/** Shortcuts list, Word — key that gives the paragraphs the Heading 1 style */
	previewDocxKeyHeading1: "Heading 1 style",
	/** Shortcuts list, Word — key that gives the paragraphs the Heading 2 style */
	previewDocxKeyHeading2: "Heading 2 style",
	/** Shortcuts list, Word — key that gives the paragraphs the Heading 3 style */
	previewDocxKeyHeading3: "Heading 3 style",
	/** Shortcuts list, Word — key for single line spacing */
	previewDocxKeyLineSpacing1: "Single line spacing",
	/** Shortcuts list, Word — key for double line spacing */
	previewDocxKeyLineSpacing2: "Double line spacing",
	/** Shortcuts list, Word — key for 1.5 line spacing */
	previewDocxKeyLineSpacing15: "1.5 line spacing",
	/** Shortcuts list, Word — key that takes back a hanging indent (Word's Unhang) */
	previewDocxKeyUnhang: "Reduce hanging indent",
	/** Shortcuts list, Word — key that inserts a DATE field */
	previewDocxKeyDateField: "Insert the date",
	/** Shortcuts list, Word — key that inserts a TIME field */
	previewDocxKeyTimeField: "Insert the time",
	/** Shortcuts list, Word — key that inserts a PAGE field */
	previewDocxKeyPageNumber: "Insert page number",
	/** Shortcuts list, Word — key that inserts a page break */
	previewDocxKeyPageBreak: "Insert page break",
	/** Shortcuts list, Word — key that inserts a column break */
	previewDocxKeyColumnBreak: "Insert column break",
	/** Shortcuts list, Word — key that inserts a section break starting on the next page */
	previewDocxKeySectionBreak: "Insert section break (next page)",
	/** Shortcuts list, Word — key that inserts a footnote */
	previewDocxKeyFootnote: "Insert footnote",
	/** Shortcuts list, Word — key that inserts an endnote */
	previewDocxKeyEndnote: "Insert endnote",
	/** Shortcuts list, Word — key that opens the Insert table dialog */
	previewDocxKeyTable: "Insert table",
	/** Shortcuts list, Word — key that opens the symbol picker */
	previewDocxKeySymbol: "Insert symbol",
	/** Shortcuts list, Word — key that updates the tables of contents */
	previewDocxKeyUpdateToc: "Update table of contents",
	/** Shortcuts list, Word — key that copies the selection's formatting (Word's Copy Formatting) */
	previewDocxKeyCopyFormatting: "Copy formatting",
	/** Shortcuts list, Word — key that opens Go To (go to a page) */
	previewDocxKeyGoTo: "Go to page",
	/** Shortcuts list, Word — key that repeats the last action (Word's Repeat) */
	previewDocxKeyRepeat: "Repeat the last action",
	/** Shortcuts list, Word — zoom in key, in the editor and the viewer */
	previewDocxKeyZoomIn: "Zoom in (Word)",
	/** Shortcuts list, Word — zoom out key, in the editor and the viewer */
	previewDocxKeyZoomOut: "Zoom out (Word)",
	/** Shortcuts list, Word — key that sets the zoom to 100 % */
	previewDocxKeyZoomReset: "Actual size (Word)",
	/** Shortcuts list, Word — key that opens the Word Count dialog */
	previewDocxKeyWordCount: "Word count",
	/** Shortcuts list, Word — key that shows or hides the Navigation pane */
	previewDocxKeyNavigationPane: "Show or hide the navigation pane",
	/** Shortcuts list, Word — key that switches between the pages and the mobile view */
	previewDocxKeyMobileView: "Switch mobile view on or off",
	/** Shortcuts list, Word — key that downloads the document as a PDF */
	previewDocxKeyDownloadPdf: "Download as PDF"
} as const
