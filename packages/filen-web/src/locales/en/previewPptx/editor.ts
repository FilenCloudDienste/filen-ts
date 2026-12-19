// "preview" namespace, presentation editor: its File menu, the save state and autosave, the slide list's menu and
// keys, section names, and what it says when a change can't be made. Spread into preview.ts; same catalog rules.
export const previewPptxEditor = {
	/** Slide list — accessible name of the first slide of a section: the section's name, then the slide's own name ({{slide}}, e.g. "Slide 3 of 12") */
	previewPptxEditorSectionStart: "Section {{section}}, {{slide}}",
	/** Presentation editor — the File menu's button, first in the ribbon */
	previewPptxEditorFileMenu: "File",
	/** Presentation editor — File menu item: saves the changes to the file now (also its Save key) */
	previewPptxEditorSave: "Save",
	/** Presentation editor — File menu item: downloads the file as it is saved in the drive */
	previewPptxEditorDownload: "Download",
	/** Presentation editor — File menu item: opens the dialog that adds a password needed to open the presentation */
	previewPptxEditorProtect: "Encrypt with password…",
	/** Presentation editor — File menu item on a password-protected presentation: opens the dialog that changes or removes its password */
	previewPptxEditorProtectChange: "Change password…",
	/** Encrypt with password dialog — title */
	previewPptxEditorProtectTitle: "Encrypt with password",
	/** Encrypt with password dialog — description */
	previewPptxEditorProtectBody: "Anyone who opens the presentation will need this password. It can't be recovered if you forget it.",
	/** Encrypt with password dialog — label of the new password */
	previewPptxEditorProtectPassword: "Password",
	/** Encrypt with password dialog — label of the field repeating the new password */
	previewPptxEditorProtectConfirm: "Confirm password",
	/** Encrypt with password dialog — error when the two passwords differ */
	previewPptxEditorProtectMismatch: "The passwords don't match.",
	/** Encrypt with password dialog — checkbox that shows the typed passwords */
	previewPptxEditorProtectShow: "Show passwords",
	/** Encrypt with password dialog — submit button */
	previewPptxEditorProtectSubmit: "Encrypt",
	/** Encrypt with password dialog — button on a protected presentation: saves it without a password from now on */
	previewPptxEditorProtectRemove: "Remove password",
	/** Toast — the password was set; the presentation is saved with it */
	previewPptxEditorProtectDone: "The presentation will be saved with this password.",
	/** Toast — the password was removed; the presentation is saved without one */
	previewPptxEditorProtectRemoved: "The presentation will be saved without a password.",
	/** Toast — the password could not be set or removed */
	previewPptxEditorProtectFailed: "The password couldn't be changed.",
	/** Presentation editor — File menu checkbox: saves changes by itself a while after the last one (the same setting as Settings → Documents) */
	previewPptxEditorAutosave: "Save automatically",
	/** Presentation editor — under the File menu's autosave checkbox when this presentation is too large to save by itself */
	previewPptxEditorAutosaveOffLarge: "Off for presentations over 256 MB",
	/** Presentation editor — under the File menu's autosave checkbox when this presentation is password-protected and large */
	previewPptxEditorAutosaveOffEncrypted: "Off for password-protected presentations over 64 MB",
	/** Presentation editor — notice strip: why this presentation never saves by itself; {{shortcut}} is the Save key as the user bound it (e.g. "Ctrl+S", "⌘S") */
	previewPptxEditorAutosaveOffLargeNotice:
		"This presentation is too large to save automatically. Save your changes with {{shortcut}} or File → Save.",
	/** Presentation editor — the same notice when the user has no key bound to Save (Settings → Keyboard) */
	previewPptxEditorAutosaveOffLargeNoticeNoKey:
		"This presentation is too large to save automatically. Save your changes with File → Save.",
	/** Presentation editor — notice strip: why this password-protected presentation never saves by itself; {{shortcut}} is the Save key as the user bound it (e.g. "Ctrl+S", "⌘S") */
	previewPptxEditorAutosaveOffEncryptedNotice:
		"This password-protected presentation is too large to save automatically. Save your changes with {{shortcut}} or File → Save.",
	/** Presentation editor — the same notice when the user has no key bound to Save (Settings → Keyboard) */
	previewPptxEditorAutosaveOffEncryptedNoticeNoKey:
		"This password-protected presentation is too large to save automatically. Save your changes with File → Save.",
	/** Presentation editor — status at the end of the tab row while changes are not saved yet */
	previewPptxEditorUnsaved: "Unsaved changes",
	/** Presentation editor — status at the end of the tab row while the changes are being saved */
	previewPptxEditorSaving: "Saving…",
	/** Presentation editor — badge at the end of the tab row when the presentation can only be viewed */
	previewPptxEditorViewOnly: "View only",
	/** Presentation editor — heading of the popover opened from the "View only" badge */
	previewPptxEditorViewOnlyTitle: "This presentation can only be viewed",
	/** Presentation editor — view-only reason: a PowerPoint 97–2003 (.ppt) file */
	previewPptxEditorViewOnlyLegacy: "It's in the PowerPoint 97–2003 format, which can only be viewed here.",
	/** Toast — a change to the presentation could not be made */
	previewPptxEditorRefused: "That change couldn't be made.",
	/** Toast — a change was refused because it holds something the file cannot store (such as a control character in text) */
	previewPptxEditorRefusedMalformed: "That change holds something the presentation can't store.",
	/** Toast — a change was refused because the presentation can only be viewed */
	previewPptxEditorRefusedViewOnly: "This presentation can only be viewed, so it can't be changed.",
	/** Toast — a change was refused because what it changes is locked in the file */
	previewPptxEditorRefusedLocked: "That part of the presentation is locked and can't be changed here.",
	/** Toast — a change was refused because editing that kind of content isn't supported yet */
	previewPptxEditorRefusedUnsupported: "Changing this isn't supported here yet.",
	/** Toast — a change was refused because the result would be too large */
	previewPptxEditorRefusedTooLarge: "That change would make the presentation too large.",
	/** Toast — a change was refused because the slide changed meanwhile (another change, a save); trying again works */
	previewPptxEditorRefusedStale: "The presentation changed meanwhile. Try again.",
	/** Ribbon button and menu item (Home ▸ Clipboard) — removes the selected objects or slides and puts them on the clipboard */
	previewPptxClipboardCut: "Cut",
	/** Ribbon button and menu item (Home ▸ Clipboard) — puts the selected objects or slides on the clipboard */
	previewPptxClipboardCopy: "Copy",
	/** Ribbon button and menu item (Home ▸ Clipboard) — puts what is on the clipboard on the slide (objects) or after it (slides) */
	previewPptxClipboardPaste: "Paste",
	/** Toast — Cut or Copy refused: something selected can't be copied (an object of an OpenDocument presentation that holds data of its own, or a video or a SmartArt picture added since the last save) */
	previewPptxClipboardNotCopied: "Something you selected can't be copied here.",
	/** Toast — Paste refused: what was copied can't go into this presentation (objects or slides between different file formats, or a link to a slide of the other presentation) */
	previewPptxClipboardNotHere: "What you copied can't be pasted into this presentation.",
	/** Toast — Paste refused: what was copied is gone (its presentation was closed, or its slides were deleted) */
	previewPptxClipboardGone: "What you copied is no longer available. Copy it again.",
	/** Toast — Paste refused: the copied pictures and media are too large to bring into this presentation */
	previewPptxClipboardTooLarge: "What you copied is too large to paste here.",
	/** Toast (loading) — slides copied from an OpenDocument or 97–2003 presentation are being converted before they are pasted */
	previewPptxClipboardPreparing: "Preparing the slides to paste…",
	/** Toast — a ribbon or menu Cut, Copy or Paste the browser blocked; {{shortcut}} is the keyboard shortcut that still works, e.g. "Ctrl+V" */
	previewPptxClipboardBlocked: "The browser blocked the clipboard. Press {{shortcut}} instead.",
	/** Ribbon menu button (Home ▸ Clipboard, beside Paste) — opens the paste options: Paste and Paste Special */
	previewPptxPasteOptions: "Paste options",
	/** Menu item (Home ▸ Clipboard ▸ Paste options) — opens a dialog to choose how the clipboard's content is pasted */
	previewPptxPasteSpecialMenu: "Paste special…",
	/** Dialog title — choosing how the clipboard's content is pasted */
	previewPptxPasteSpecialTitle: "Paste special",
	/** Dialog description (Paste special) */
	previewPptxPasteSpecialBody: "Choose how to paste what's on the clipboard.",
	/** Label of the choices in the Paste special dialog */
	previewPptxPasteSpecialAs: "Paste as",
	/** Button — pastes with the choice made in the Paste special dialog */
	previewPptxPasteSpecialApply: "Paste",
	/** Paste special choice — the content takes the presentation's fonts and colors */
	previewPptxPasteSpecialDestination: "Use destination theme",
	/** Description of the "Use destination theme" choice */
	previewPptxPasteSpecialDestinationBody: "Keeps bold, italics, lists, tables and links, and uses this presentation's fonts and colors.",
	/** Paste special choice — text pasted from another app keeps its own fonts, sizes and colors */
	previewPptxPasteSpecialSource: "Keep source formatting",
	/** Description of the "Keep source formatting" choice */
	previewPptxPasteSpecialSourceBody: "Keeps the fonts, sizes and colors the text has in the app it came from.",
	/** Description of the "Use destination theme" choice for slides copied from another presentation */
	previewPptxPasteSpecialSlidesDestinationBody: "The slides take this presentation's theme and its matching layouts.",
	/** Description of the "Keep source formatting" choice for slides copied from another presentation */
	previewPptxPasteSpecialSlidesSourceBody: "The slides keep the theme, layouts and background of the presentation they came from.",
	/** Paste special choice — only the text is pasted, without formatting */
	previewPptxPasteSpecialText: "Keep text only",
	/** Description of the "Keep text only" choice */
	previewPptxPasteSpecialTextBody: "Pastes the text alone, a line to a paragraph.",
	/** Paste special choice — the clipboard's picture is pasted as a picture */
	previewPptxPasteSpecialPicture: "Picture",
	/** Description of the "Picture" choice */
	previewPptxPasteSpecialPictureBody: "Pastes the clipboard's picture as a picture.",
	/** Toast — Paste special found nothing on the clipboard it can paste */
	previewPptxPasteSpecialNothing: "There's nothing on the clipboard that can be pasted here.",
	/** Menu item (Home ▸ New slide menu) — inserts slides of a presentation chosen on this device */
	previewPptxReuseFromDevice: "Reuse slides from this device…",
	/** Menu item (Home ▸ New slide menu) — inserts slides of a presentation chosen in the drive */
	previewPptxReuseFromDrive: "Reuse slides from Drive…",
	/** Drive picker title — choosing a presentation whose slides are reused */
	previewPptxReuseDriveTitle: "Reuse slides",
	/** Drive picker description — choosing a presentation whose slides are reused */
	previewPptxReuseDriveDescription: "Choose a presentation whose slides you want to insert.",
	/** Dialog title — choosing slides of another presentation to insert */
	previewPptxReuseTitle: "Reuse slides",
	/** Dialog description; {{name}} is the other presentation's file name */
	previewPptxReuseBody: "Choose the slides of {{name}} to insert after the current slide.",
	/** Switch in the Reuse slides dialog — the inserted slides keep their own theme instead of this presentation's */
	previewPptxReuseKeepSource: "Keep source formatting",
	/** Dialog status while the other presentation opens */
	previewPptxReuseOpening: "Opening the presentation…",
	/** Button — selects every slide in the Reuse slides dialog */
	previewPptxReuseSelectAll: "Select all",
	/** Button — clears the selection in the Reuse slides dialog */
	previewPptxReuseSelectNone: "Select none",
	/** Accessible name of the slide list in the Reuse slides dialog */
	previewPptxReuseSlides: "Slides",
	/** Accessible name of a slide in the Reuse slides dialog; {{number}} is its number */
	previewPptxReuseSlide: "Slide {{number}}",
	/** Button — inserts the chosen slides; {{count}} is how many */
	previewPptxReuseInsert_one: "Insert {{count}} slide",
	/** Button — inserts the chosen slides; {{count}} is how many */
	previewPptxReuseInsert_other: "Insert {{count}} slides",
	/** Error in the Reuse slides dialog — the chosen file is not a presentation */
	previewPptxReuseNotPresentation: "That file isn't a presentation.",
	/** Error in the Reuse slides dialog — the chosen presentation is protected with a password */
	previewPptxReuseProtected: "Slides of a password-protected presentation can't be reused.",
	/** Error in the Reuse slides dialog — the presentation could not be opened or its slides inserted */
	previewPptxReuseFailed: "The slides couldn't be inserted.",
	/** Toast — after a save: changes that could not be written safely were undone; {{count}} is how many */
	previewPptxEditorSaveReverted_one: "{{count}} change couldn't be saved and was undone.",
	/** Toast — after a save: changes that could not be written safely were undone; {{count}} is how many */
	previewPptxEditorSaveReverted_other: "{{count}} changes couldn't be saved and were undone.",
	/** Toast — after deleting slides: links that went to them now go to the next slide; {{count}} is how many */
	previewPptxEditorJumpsRewritten_one: "{{count}} link to a deleted slide now goes to the next slide.",
	/** Toast — after deleting slides: links that went to them now go to the next slide; {{count}} is how many */
	previewPptxEditorJumpsRewritten_other: "{{count}} links to deleted slides now go to the next slide.",
	/** Slide list menu — adds a slide after the selected one */
	previewPptxEditorMenuNewSlide: "New slide",
	/** Slide list menu — a copy of the selected slides after them */
	previewPptxEditorMenuDuplicate: "Duplicate slide",
	/** Slide list menu — deletes the selected slides */
	previewPptxEditorMenuDelete: "Delete slide",
	/** Slide list menu — hides the selected slides in the slide show */
	previewPptxEditorMenuHide: "Hide slide",
	/** Slide list menu — submenu of the layouts for the selected slides */
	previewPptxEditorMenuLayout: "Layout",
	/** Slide list menu — puts the selected slides' placeholders back as their layout has them */
	previewPptxEditorMenuReset: "Reset slide",
	/** Slide canvas menu — opens the right-clicked shape's text for editing */
	previewPptxEditorMenuEditText: "Edit text",
	/** Slide list menu — submenu moving the selected slides */
	previewPptxEditorMenuMove: "Move slide",
	/** Slide list menu → Move slide — to the start of the presentation */
	previewPptxEditorMenuMoveFirst: "To the start",
	/** Slide list menu → Move slide — one place up */
	previewPptxEditorMenuMoveUp: "Up",
	/** Slide list menu → Move slide — one place down */
	previewPptxEditorMenuMoveDown: "Down",
	/** Slide list menu → Move slide — to the end of the presentation */
	previewPptxEditorMenuMoveLast: "To the end",
	/** Slide list menu and Section menu — starts a new section at the selected slide */
	previewPptxEditorAddSection: "Add section",
	/** Slide list menu and Section menu — renames the section the selected slide is in */
	previewPptxEditorRenameSection: "Rename section",
	/** Slide list menu and Section menu — removes the section the selected slide is in (its slides stay, in the section before) */
	previewPptxEditorRemoveSection: "Remove section",
	/** Section dialog — title when adding a section */
	previewPptxEditorAddSectionTitle: "Add section",
	/** Section dialog — title when renaming a section */
	previewPptxEditorRenameSectionTitle: "Rename section",
	/** Section dialog — explanation when adding a section */
	previewPptxEditorAddSectionBody: "The new section starts at the selected slide.",
	/** Section dialog — explanation when renaming a section; {{name}} is its name now */
	previewPptxEditorRenameSectionBody: "Give “{{name}}” a new name.",
	/** Section dialog — label of the section name field */
	previewPptxEditorSectionName: "Section name",
	/** Section dialog — the add button */
	previewPptxEditorSectionAdd: "Add",
	/** Section dialog — the rename button */
	previewPptxEditorSectionRename: "Rename",
	/** The name of the first section when sections are added to a presentation that had none (PowerPoint's own name for it) */
	previewPptxEditorDefaultSection: "Default Section",
	/** The suggested name of a new section */
	previewPptxEditorUntitledSection: "Untitled Section",
	/** Shortcuts list — adds a slide after the current one in the presentation editor */
	previewPptxEditorKeyNewSlide: "New slide (presentations)",
	/** Shortcuts list — duplicates the selected slides in the presentation editor */
	previewPptxEditorKeyDuplicate: "Duplicate slide (presentations)",
	/** Shortcuts list — deletes the selected slides from the slide list of the presentation editor */
	previewPptxEditorKeyDelete: "Delete slide (presentations)",
	/** Shortcuts list — moves the selected slides one place up */
	previewPptxEditorKeyMoveUp: "Move slide up (presentations)",
	/** Shortcuts list — moves the selected slides one place down */
	previewPptxEditorKeyMoveDown: "Move slide down (presentations)",
	/** Shortcuts list — moves the selected slides to the start */
	previewPptxEditorKeyMoveFirst: "Move slide to the start (presentations)",
	/** Shortcuts list — moves the selected slides to the end */
	previewPptxEditorKeyMoveLast: "Move slide to the end (presentations)",
	/** Shortcuts list — undoes the last change in the presentation editor */
	previewPptxEditorKeyUndo: "Undo (presentations)",
	/** Shortcuts list — does again the change last undone in the presentation editor */
	previewPptxEditorKeyRedo: "Redo (presentations)",
	/** Shortcuts list — selects every slide in the slide list of the presentation editor */
	previewPptxEditorKeySelectAll: "Select all slides (presentations)",
	/** Presentation editor — toast when a save is refused because the written file did not pass the check; the changes that failed it were undone, other edits stay open and unsaved (cf. the document editor's previewDocxSaveRefused) */
	previewPptxSaveRefusedCheck:
		"The presentation couldn't be saved without risking damage to it. The changes that couldn't be saved were undone; your other changes are still unsaved.",
	/** Presentation editor — toast when a save is refused because a change can't be written in the file's format yet */
	previewPptxSaveRefusedUnsupported: "This presentation has a change that can't be saved in this format yet.",
	/** Presentation editor — toast when a save is refused because the file changed on the drive while it saved */
	previewPptxSaveRefusedStale: "The file changed while saving. Try again.",
	/** Presentation editor — screen-reader hint on the slide's speaker notes as they are read (not edited): how to start editing them */
	previewPptxNotesEditHint: "Speaker notes. Press Enter to edit them."
}
