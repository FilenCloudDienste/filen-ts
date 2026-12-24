// English source catalog — "drive" namespace: My Drive plus the recents/favorites/trash roots —
// the toolbar, sidebar, empty states, sort/view controls, breadcrumb, and create-directory dialog.
// Same typed-catalog rules as common/errors/auth: flat `as const` object, camelCase keys, no
// literal '.' or ':' (real i18next namespaces, keySeparator/nsSeparator both ON).
//
// Consolidates the drive-listing copy that used to live in the "common" namespace (driveMyDrive,
// driveRecents/Favorites/Trash, driveNew, driveView*, driveEmpty*, driveSearch) so every listing
// string lives in one place; `moduleDrive` stays in "common" (a rail label alongside the other
// module* keys, not listing-surface copy), and the sharing/link sidebar destinations stay in
// "common" too until their own listing surface ships.
//
// Several keys below (sort menu, column headers, new-directory dialog, breadcrumb) are declared
// ahead of the components that will render them, so no literal string has to land in those
// components later. "directory" never "folder" — binding across every key here.
import { driveDownloadAs } from "@/locales/en/driveDownloadAs"

export const drive = {
	// ── Toolbar ──────────────────────────────────────────────────────────────
	/** Directory item menu — submenu holding New directory, New text file, Upload files and Upload directory for that directory */
	driveNew: "New",
	/** Drive toolbar — search input placeholder/aria-label of the local name filter on every listing but Cloud
	 * Drive's own (favorites/recents/trash/sharedIn/sharedOut/links), and of Cloud Drive's search while the open
	 * directory's name is still resolving. */
	driveSearch: "Search",
	/** Drive toolbar — Cloud Drive's search input placeholder/aria-label; it searches the open directory and
	 * everything below it. {{directory}} = the open directory's name, or "Cloud Drive" at the root */
	driveSearchIn: "Search in {{directory}}",
	/** Drive toolbar — accessible label on the list-view toggle button */
	driveViewList: "List view",
	/** Drive toolbar — accessible label on the grid-view toggle button */
	driveViewGrid: "Grid view",
	/** Drive toolbar — trigger of the display dropdown holding the list/grid choice */
	driveDisplay: "Display",
	/** Display menu — checkbox controlling whether dot-prefixed items are listed; also interpolated as {{setting}} in the hidden-items notices below */
	driveShowHiddenItems: "Show hidden items",
	/** Display menu checkbox: show the details side panel beside the listing while items are selected */
	driveShowDetailsPanel: "Show details panel",
	/** Drive listing footer — count of dot-prefixed rows the display filter removed; {{count}} = how many */
	driveHiddenItemsNotShown_one: "{{count}} hidden item is not shown",
	/** Drive listing footer — plural form of the hidden-row count */
	driveHiddenItemsNotShown_other: "{{count}} hidden items are not shown",
	/** Drive listing empty state — title when the hidden-items filter removed every row in this directory */
	driveHiddenItemsAllHiddenTitle: "Everything here is hidden",
	/** Drive listing empty state — body of the all-hidden state; {{setting}} = driveShowHiddenItems, {{display}} = driveDisplay */
	driveHiddenItemsAllHiddenBody: "Turn on {{setting}} under {{display}} to see them.",
	/** Listing — title when a link or bookmark opens a directory that is in the trash, or inside a trashed directory */
	driveRouteTrashedTitle: "This directory is in the trash",
	/** Listing — under the in-trash title when the directory itself was trashed */
	driveRouteTrashedDescription: "Restore it to open it again.",
	/** Listing — under the in-trash title when a directory holding this one was trashed; {{name}} is that directory */
	driveRouteTrashedAboveDescription: "{{name}}, which holds it, is in the trash. Restore it to open this directory again.",
	/** Listing — button restoring the trashed directory that holds the one the link opens; {{name}} is that directory */
	driveRouteRestoreAbove: "Restore {{name}}",
	/** Listing — button opening the Trash from the in-trash state */
	driveRouteOpenTrash: "Open Trash",
	/** Listing — title when a link or bookmark opens a directory that was deleted or never existed (Cloud Drive, Shared with others) */
	driveRouteMissingTitle: "This directory no longer exists",
	/** Listing — under the no-longer-exists title */
	driveRouteMissingDescription: "It was deleted, or the link is wrong.",
	/** Listing — button leaving a gone directory's state for the top of its section; {{section}} is Cloud Drive, Shared with me or Shared with others */
	driveRouteOpenSection: "Go to {{section}}",
	/** Listing (Shared with others) — title when a directory on the link or bookmark is in the user's drive but no longer shared */
	driveRouteUnsharedTitle: "This directory is no longer shared",
	/** Listing (Shared with others) — under the no-longer-shared title */
	driveRouteUnsharedDescription: "It is still in your Cloud Drive.",
	/** Listing (Shared with others) — button opening the no-longer-shared directory in Cloud Drive */
	driveRouteOpenInDrive: "Open in Cloud Drive",
	/** Listing (Shared with me) — title when a shared directory can no longer be opened */
	driveRouteUnavailableTitle: "This directory is no longer available",
	/** Listing (Shared with me) — under the no-longer-available title; which of the two happened is not known */
	driveRouteUnavailableDescription: "It was deleted, or is no longer shared with you.",
	/** Toast after creating a dot-prefixed directory or text file while the hidden-items filter is on; {{setting}} = driveShowHiddenItems, {{display}} = driveDisplay */
	driveCreatedItemHiddenToast: "Created — it won't be listed until you turn on {{setting}} under {{display}}.",
	/** Toast after renaming an item to a dot-prefixed name while the hidden-items filter is on; {{setting}} = driveShowHiddenItems, {{display}} = driveDisplay */
	driveRenamedItemHiddenToast: "Renamed — it won't be listed until you turn on {{setting}} under {{display}}.",

	// ── New menu (opened via driveNew) ──────────────────────────────────────
	/** New menu — entry opening the browser file picker to upload one or more files into the current directory */
	driveUploadFiles: "Upload files",
	/** New menu — entry opening the browser directory picker to upload an entire directory tree into the current directory */
	driveUploadDirectory: "Upload directory",
	/** Upload menu — entry opening the new-text-file name dialog */
	driveNewTextFile: "New text file",
	/** New menu — submenu holding the blank office documents a directory can be given */
	driveNewOffice: "Office",
	/** New menu ▸ Office — entry opening the name dialog for a blank Word document */
	driveNewOfficeDocx: "Document (.docx)",
	/** New menu ▸ Office — entry opening the name dialog for a blank Excel workbook */
	driveNewOfficeXlsx: "Spreadsheet (.xlsx)",
	/** New menu ▸ Office — entry opening the name dialog for a blank PowerPoint presentation */
	driveNewOfficePptx: "Presentation (.pptx)",

	// ── Upload ───────────────────────────────────────────────────────────────
	/** Drive toolbar — trigger button opening the New menu (new directory and files, upload files or a directory) */
	driveNewMenuTrigger: "New",
	/** Drive listing — overlay hint shown over the listing area while dragging files over it */
	driveUploadDropHint: "Drop files to upload",
	/** Drive listing — the same hint while the drag rests on a directory, which the drop uploads into */
	driveUploadDropHintInto: "Drop to upload into {{name}}",
	/** Drive listing — the upload overlay's bottom strip, a drop target for the directory on screen */
	driveUploadDropHereHintInto: "Drop here to upload into {{name}}",
	/** Drive listing — the same strip when the directory's name isn't known */
	driveUploadDropHereHint: "Drop here to upload into this directory",

	// ── Sidebar ──────────────────────────────────────────────────────────────
	/** Drive sidebar — root item for the user's own drive */
	driveMyDrive: "Cloud Drive",
	/** Drive sidebar — item listing recent files */
	driveRecents: "Recents",
	/** Drive sidebar — item listing favorited files and directories */
	driveFavorites: "Favorites",
	/** Drive sidebar — item for trashed files and directories */
	driveTrash: "Trash",
	/** Drive sidebar — group header over the recents/favorites/trash rows */
	driveGroupOther: "Other",
	/** Drive sidebar — group header over the sharing and public-link rows */
	driveGroupShared: "Shared",
	/** Drive sidebar tree — accessible name for the collapsible directory tree itself (ARIA tree) */
	driveTreeLabel: "Directory tree",
	/** Drive sidebar tree — accessible label on the chevron that expands a directory node; {{name}} = directory name */
	driveTreeExpandNode: "Expand {{name}}",
	/** Drive sidebar tree — accessible label on the chevron that collapses a directory node; {{name}} = directory name */
	driveTreeCollapseNode: "Collapse {{name}}",
	/** Drive sidebar — accessible label on the trailing-edge drag handle that resizes the sidebar */
	driveSidebarResize: "Resize sidebar",

	// ── Empty state ──────────────────────────────────────────────────────────
	// One bespoke icon+title+body pair per listing surface (mobile parity — filen-mobile's own
	// DRIVE_EMPTY_STATE_ICON/TITLE_KEY/DESCRIPTION_KEY tables) rather than one generic pair reused
	// everywhere; emptyState.logic.ts's driveEmptyStateCopy is the lookup table these back.
	/** Drive page — empty-state title for a directory (or the move/copy picker) with no content */
	driveEmptyTitle: "Nothing here yet",
	/** Drive page — empty-state body under the title, for a directory (or the move/copy picker) */
	driveEmptyBody: "Files and directories you add will appear here.",
	/** Drive page — empty-state body for a directory the user can write into, where files can be dropped */
	driveEmptyDropBody: "Drag files here to upload them, or use New to add files and directories.",
	/** Drive file picker (a picture for a document, a chat attachment) — the open directory has content, but no file of the kind asked for */
	drivePickerNoMatchingFiles: "No matching files",
	/** Trash — empty-state title when nothing is trashed */
	driveEmptyTrashTitle: "Trash is empty",
	/** Trash — empty-state body under the title */
	driveEmptyTrashBody: "Items you move to the trash will appear here.",
	/** Favorites — empty-state title when nothing is favorited */
	driveEmptyFavoritesTitle: "No favorites yet",
	/** Favorites — empty-state body under the title */
	driveEmptyFavoritesBody: "Files and directories you favorite will appear here.",
	/** Recents — empty-state title when nothing has been uploaded recently */
	driveEmptyRecentsTitle: "No recent files",
	/** Recents — empty-state body under the title */
	driveEmptyRecentsBody: "Files you upload will show up here.",
	/** Shared-with-me — empty-state title when nobody has shared anything with the user */
	driveEmptySharedInTitle: "Nothing shared with you",
	/** Shared-with-me — empty-state body under the title */
	driveEmptySharedInBody: "Items other users share with you will appear here.",
	/** Shared-with-others — empty-state title when the user hasn't shared anything */
	driveEmptySharedOutTitle: "Nothing shared with others",
	/** Shared-with-others — empty-state body under the title */
	driveEmptySharedOutBody: "Items you share with other users will appear here.",
	/** Links — empty-state title when the user has no active public links */
	driveEmptyLinksTitle: "No public links",
	/** Links — empty-state body under the title */
	driveEmptyLinksBody: "Items you enable a public link for will appear here.",

	// ── Sort menu ────────────────────────────────────────────────────────────
	/** Drive toolbar — sort menu trigger label */
	driveSortBy: "Sort by",
	/** Drive sort menu — sort-by-name option label */
	driveSortName: "Name",
	/** Drive sort menu — sort-by-size option label */
	driveSortSize: "Size",
	/** Drive sort menu — sort-by-type option label (file MIME type; directories always group first) */
	driveSortType: "Type",
	/** Drive sort menu — sort-by-upload-date option label */
	driveSortUploadDate: "Upload date",
	/** Drive sort menu — sort-by-last-modified option label */
	driveSortLastModified: "Last modified",
	/** Drive sort menu — ascending direction label, paired with the active sort field */
	driveSortAscending: "Ascending",
	/** Drive sort menu — descending direction label, paired with the active sort field */
	driveSortDescending: "Descending",

	// ── List view column headers ────────────────────────────────────────────
	/** Drive list view — name column header */
	driveColumnName: "Name",
	/** Drive list view — size column header */
	driveColumnSize: "Size",
	/** Drive list view — last-modified column header */
	driveColumnModified: "Modified",
	/** Drive list view — screen-reader state after the sorted column header's label */
	driveColumnSortedAscending: "sorted ascending",
	/** Drive list view — screen-reader state after the sorted column header's label */
	driveColumnSortedDescending: "sorted descending",

	// ── New-directory dialog ─────────────────────────────────────────────────
	/** New-directory dialog — title */
	driveNewDirectoryTitle: "New directory",
	/** New-directory dialog — body under the title */
	driveNewDirectoryBody: "Enter a name for the new directory.",
	/** New-directory dialog — name field label */
	driveNewDirectoryLabel: "Name",
	/** New-directory dialog — name field placeholder */
	driveNewDirectoryPlaceholder: "Untitled directory",
	/** New-directory dialog — submit button label */
	driveNewDirectorySubmit: "Create",

	// ── New-text-file dialog ─────────────────────────────────────────────────
	/** New-text-file dialog — title */
	driveNewTextFileTitle: "New text file",
	/** New-text-file dialog — body under the title */
	driveNewTextFileBody: "Enter a name for the new text file.",
	/** New-text-file dialog — name field label */
	driveNewTextFileLabel: "Name",
	/** New-text-file dialog — name field placeholder */
	driveNewTextFilePlaceholder: "Untitled",
	/** New-text-file dialog — submit button label */
	driveNewTextFileSubmit: "Create",
	/** New-file name dialogs — inline error under the name field when a file or directory of that name (any letter case) is already in the directory; creating it would replace that file's content */
	driveNewFileNameTaken: "A file or directory with this name already exists here.",

	// ── New-office-file dialog ───────────────────────────────────────────────
	/** New-office-file dialog — title for a blank Word document */
	driveNewDocxTitle: "New document",
	/** New-office-file dialog — body under the title for a blank Word document */
	driveNewDocxBody: "Enter a name for the new document.",
	/** New-office-file dialog — the name the field starts with for a blank Word document; ".docx" is added */
	driveNewDocxUntitled: "Untitled document",
	/** New-office-file dialog — title for a blank Excel workbook */
	driveNewXlsxTitle: "New spreadsheet",
	/** New-office-file dialog — body under the title for a blank Excel workbook */
	driveNewXlsxBody: "Enter a name for the new spreadsheet.",
	/** New-office-file dialog — the name the field starts with for a blank Excel workbook; ".xlsx" is added */
	driveNewXlsxUntitled: "Untitled spreadsheet",
	/** New-office-file dialog — title for a blank presentation */
	driveNewPptxTitle: "New presentation",
	/** New-office-file dialog — body under the title for a blank presentation */
	driveNewPptxBody: "Enter a name for the new presentation.",
	/** New-office-file dialog — the name the field starts with for a blank presentation; ".pptx" or ".odp" is added */
	driveNewPptxUntitled: "Untitled presentation",
	/** The first sheet's name in a new blank workbook, as Excel names it in this language (at most 31 characters, none of \ / ? * [ ] :) */
	driveNewXlsxSheetName: "Sheet1",
	/** New-office-file dialog — name field label */
	driveNewOfficeFileLabel: "Name",
	/** New-office-file dialog — submit button label */
	driveNewOfficeFileSubmit: "Create",

	// ── Breadcrumb ───────────────────────────────────────────────────────────
	/** Drive breadcrumb — accessible label on the breadcrumb navigation landmark */
	driveBreadcrumbLabel: "Breadcrumb",
	/** Drive breadcrumb — accessible label on the "…" button that lists the ancestor directories a narrow trail hides */
	driveBreadcrumbHidden: "Show hidden directories",

	// ── Listing ──────────────────────────────────────────────────────────────
	/** Drive listing — accessible name for the list/grid region (ARIA listbox) */
	driveListLabel: "Directory contents",

	// ── Pending transfers (components/pendingUploads.tsx) ─────────────────────
	// Rows above a directory's items while uploads, copies and archive jobs into it run: up to three get a
	// row each, more fold into one summary row; failed uploads stay, in red, until dismissed. Scrolled out
	// of view, they show as one bar pinned to the top of the listing.
	/** Pending transfers — accessible name of the list of transfers (uploads, copies, compress and extract jobs) shown above a directory's items */
	drivePendingUploadsLabel: "Transfers into this directory",
	/** Pending transfers — screen-reader status while uploads, copies or archive jobs into the directory on screen run */
	drivePendingUploadsRunningStatus: "Transferring into this directory",
	/** Pending transfers — screen-reader status while failed uploads into the directory on screen are listed */
	drivePendingUploadsFailedStatus: "Some uploads into this directory failed",
	/** Pending transfers — summary row (or pinned bar) for running uploads only; {{count}} = files still uploading; singular */
	drivePendingUploadsUploading_one: "Uploading {{count}} file",
	/** Pending transfers — summary row (or pinned bar) for running uploads only; {{count}} = files still uploading; plural */
	drivePendingUploadsUploading_other: "Uploading {{count}} files",
	/** Pending transfers — summary row (or pinned bar) when copies or archive jobs run too; {{count}} = files still uploading plus jobs running; singular */
	drivePendingTransfersRunning_one: "{{count}} transfer in progress",
	/** Pending transfers — summary row (or pinned bar) when copies or archive jobs run too; {{count}} = files still uploading plus jobs running; plural */
	drivePendingTransfersRunning_other: "{{count}} transfers in progress",
	/** Pending transfers — summary row (or pinned bar) for four or more failed uploads; singular */
	drivePendingUploadsFailed_one: "{{count}} upload failed",
	/** Pending transfers — summary row (or pinned bar) for four or more failed uploads; plural */
	drivePendingUploadsFailed_other: "{{count}} uploads failed",
	/** Pending transfers — accessible label of the bar pinned to the listing's top while the rows are scrolled away; it scrolls back to them */
	drivePendingShowTransfers: "Show transfers into this directory",
	/** Pending transfers — accessible label on a failed row's button removing it (and its transfer) from the list */
	drivePendingUploadsDismiss: "Dismiss",
	/** Pending transfers — title of the confirm dialog the summary row's Cancel opens */
	drivePendingUploadsCancelAllTitle: "Cancel transfers?",
	/** Pending transfers — body of the summary row's Cancel confirm for uploads only; {{count}} = files still uploading into this directory; singular */
	drivePendingUploadsCancelAllBody_one: "{{count}} file still uploading into this directory will stop. This can't be undone.",
	/** Pending transfers — body of the summary row's Cancel confirm for uploads only; {{count}} = files still uploading into this directory; plural */
	drivePendingUploadsCancelAllBody_other: "{{count}} files still uploading into this directory will stop. This can't be undone.",
	/** Pending transfers — body of the summary row's Cancel confirm when copies or archive jobs run too, followed by what the jobs leave; {{count}} = files uploading plus jobs running; singular */
	drivePendingTransfersCancelAllBody_one: "{{count}} transfer into this directory will stop.",
	/** Pending transfers — body of the summary row's Cancel confirm when copies or archive jobs run too, followed by what the jobs leave; {{count}} = files uploading plus jobs running; plural */
	drivePendingTransfersCancelAllBody_other: "{{count}} transfers into this directory will stop.",
	/** Pending transfers — appended to the Cancel confirm when only copies run among the jobs */
	drivePendingTransfersCancelKeptCopied: "Items already copied are kept.",
	/** Pending transfers — appended to the Cancel confirm when only extracts run among the jobs */
	drivePendingTransfersCancelKeptExtracted: "Items already extracted are kept.",
	/** Pending transfers — appended to the Cancel confirm when both copies and extracts run */
	drivePendingTransfersCancelKeptCopiedOrExtracted: "Items already copied or extracted are kept.",
	/** Pending transfers — appended to the Cancel confirm when exactly one compress runs: a stopped compress leaves nothing */
	drivePendingTransfersCancelArchiveDiscardedSingle: "The unfinished archive is discarded.",
	/** Pending transfers — appended to the Cancel confirm when several compresses run: a stopped compress leaves nothing; {{count}} = compresses running */
	drivePendingTransfersCancelArchiveDiscarded_one: "Unfinished archives are discarded.",
	/** Pending transfers — appended to the Cancel confirm when compresses run: a stopped compress leaves nothing; {{count}} = compresses running; plural */
	drivePendingTransfersCancelArchiveDiscarded_other: "Unfinished archives are discarded.",
	/** Drive listing — title shown when a directory listing fails to load */
	driveLoadError: "Couldn't load this directory",
	/** Drive listing row — visually-hidden label announcing a favorited item's star indicator */
	driveFavorited: "Favorited",
	/** Drive listing row and grid tile — visually-hidden label and tooltip of the badge on an item kept on this device for offline use */
	driveAvailableOffline: "Available offline",
	/** Grid tile — visually-hidden label announcing the selection checkmark badge shown on a selected tile, in addition to its selection ring */
	driveItemSelected: "Selected",
	/** Grid tile — visually-hidden label announcing the play-glyph badge shown on a video item's tile */
	driveVideoItem: "Video",
	/** Drag-to-move drag image — multi-item badge count; {{count}} = items being dragged; singular */
	driveDragItemCount_one: "{{count}} item",
	/** Drag-to-move drag image — multi-item badge count; {{count}} = items being dragged; plural */
	driveDragItemCount_other: "{{count}} items",

	// ── Search ───────────────────────────────────────────────────────────────
	/** Drive search input — accessible label on the button clearing the current search text */
	driveSearchClear: "Clear search",
	/** Drive search — status text shown next to a spinner while zero matches have converged yet but the search is still actively running */
	driveSearchStillSearching: "Still searching…",
	/** Drive search — error empty-state title once the search has given up (the underlying session died or timed out with nothing back) */
	driveSearchUnavailable: "Search is unavailable right now",
	/** Drive search — footer note shown when more matches exist than are currently displayed; {{shown}} = matches loaded so far, {{total}} = total matches found */
	driveSearchShowingOf: "Showing {{shown}} of {{total}}",
	/** Drive search — the same footer note once more matches exist than the search counts exactly; {{shown}} = matches loaded so far, {{total}} = the count it stopped past */
	driveSearchShowingOfMoreThan: "Showing {{shown}} of more than {{total}}",

	// ── Shared identity ──────────────────────────────────────────────────────
	/** Drive listing row/tile (shared-with-me surface) — muted secondary label naming who shared an item with the user; {{name}} = the sharer's email */
	driveSharedByLabel: "Shared by {{name}}",
	/** Drive listing row/tile (shared-with-others surface) — muted secondary label naming who the user shared an item with; {{name}} = the recipient's email */
	driveSharedWithLabel: "Shared with {{name}}",

	// ── Keymap commands ──────────────────────────────────────────────────────
	/** Keymap registry — description for the drive.newDirectory command */
	driveCommandNewDirectory: "New directory",
	/** Keymap registry — description for the drive.selectAll command */
	driveCommandSelectAll: "Select all",
	/** Keymap registry — description for the drive.toggleView command */
	driveCommandToggleView: "Toggle view",
	/** Keymap registry — description for the drive.rename command */
	driveCommandRename: "Rename",
	/** Keymap registry — description for the drive.trash command */
	driveCommandTrash: "Trash",
	/** Keymap registry — description for the drive.download command */
	driveCommandDownload: "Download",
	/** Keymap registry — description for the drive.search command */
	driveCommandSearch: "Search",
	/** Keymap registry — description for the drive.copy command: marks the selection to be copied by a later paste (drive's own clipboard, not the system one) */
	driveCommandCopy: "Copy",
	/** Keymap registry — description for the drive.cut command: marks the selection to be moved by a later paste */
	driveCommandCut: "Cut",
	/** Keymap registry — description for the drive.paste command: copies or moves the copied/cut items into the directory on screen */
	driveCommandPaste: "Paste",
	/** Keymap registry — description for the drive.goUp command: opens the directory holding the one on screen */
	driveCommandGoUp: "Open the parent directory",
	/** Keymap registry — description for the drive.openItemMenu command: opens the focused item's action menu, as a right-click does */
	driveCommandOpenItemMenu: "Show item actions",
	/** Keymap registry — description for the drive.toggleFavorite command: favorites the selection, or unfavorites it when it already is */
	driveCommandToggleFavorite: "Favorite or unfavorite",
	/** Keymap registry — where the drive.trash command does something else: it stops sharing in the shared views and disables the public link in Links */
	driveCommandTrashHint: "Stops sharing in shared views and disables the link in Links",
	/** Keymap registry — where a command works: on the item that has keyboard focus in a file list */
	driveCommandHintFocusedItem: "With an item focused in the list",
	/** Keymap registry — where a command works: in the Trash listing */
	driveCommandHintTrash: "In the trash",
	/** Keymap registry — where a command works: on a search result focused in the list */
	driveCommandHintSearchHit: "With a search result focused",
	/** Keymap registry — where a command works: on the selected items, through the selection bar's menu of that name */
	driveCommandHintSelection: "On the selection",
	/** Keymap registry — description for the drive.invertSelection command: selects every unselected item and deselects the rest */
	driveCommandInvertSelection: "Invert selection",
	/** Keymap registry — description for the drive.focusListing command: moves keyboard focus to the file list's current item */
	driveCommandFocusListing: "Focus the file list",
	/** Keymap registry — description for the drive.copyTo command: copies the selection into a directory picked in a dialog */
	driveCommandCopyTo: "Copy to",
	/** Keymap registry — description for the drive.downloadAs command: opens the menu of formats the selection exports to */
	driveCommandDownloadAs: "Download as",
	/** Keymap registry — description for the drive.cycleSort command: switches the listing to the next sort order */
	driveCommandCycleSort: "Next sort order",
	/** Keymap registry — description for the drive.refresh command: reloads the listing on screen */
	driveCommandRefresh: "Refresh",
	/** Keymap registry — description for the drive.newDocx command */
	driveCommandNewDocx: "New document (.docx)",
	/** Keymap registry — description for the drive.newXlsx command */
	driveCommandNewXlsx: "New spreadsheet (.xlsx)",
	/** Keymap registry — description for the drive.newPptx command */
	driveCommandNewPptx: "New presentation (.pptx)",
	/** Keymap registry — description for the drive.newOdt command */
	driveCommandNewOdt: "New document (.odt)",
	/** Keymap registry — description for the drive.newOds command */
	driveCommandNewOds: "New spreadsheet (.ods)",
	/** Keymap registry — description for the drive.newOdp command */
	driveCommandNewOdp: "New presentation (.odp)",

	// ── Item action menu ─────────────────────────────────────────────────────
	/** Item menu — accessible label for the ⋯ button opening the per-item action menu */
	driveItemMenuTrigger: "More actions",
	//
	// Per-item and bulk-selection context-menu entries. Imperative verbs (menu actions), not
	// descriptions of state — see driveActionFavorite/driveActionUnfavorite in particular.
	/** Item menu — rename the selected item; opens the rename dialog */
	driveActionRename: "Rename",
	/** Item menu — move the selected item(s): a submenu in the item menus (driveMoveChooseDestination plus a directory tree), the destination picker (driveMoveDialogTitle) from the bulk bar */
	driveActionMove: "Move",
	/** Item menu — first entry of the Move submenu; opens the destination picker (driveMoveDialogTitle) */
	driveMoveChooseDestination: "Choose destination…",
	/** Item menu — disabled row in a directory-tree submenu (Move) when the directory has no subdirectories; also the move/copy picker's line for a directory holding files only */
	driveTreeMenuNoDirectories: "No directories",
	/** Item menu — last row of a directory-tree submenu level (Move, Copy, Extract to) holding more subdirectories than it lists; opens the destination picker at that directory */
	driveTreeMenuMore: "More…",
	/** Item menu — move the selected item(s) to the trash; also the trash-confirm dialog's confirm button */
	driveActionTrash: "Trash",
	/** Item menu — restore the selected item(s) out of the trash; also the bulk-restore confirm dialog's confirm button */
	driveActionRestore: "Restore",
	/** Item menu (trash view) — permanently delete the selected item(s); also the delete-confirm dialog's confirm button */
	driveActionDeletePermanently: "Delete permanently",
	/** Item menu — add the selected item(s) to favorites */
	driveActionFavorite: "Favorite",
	/** Item menu — remove the selected item(s) from favorites */
	driveActionUnfavorite: "Unfavorite",
	/** Item menu — open the directory-color swatch dialog (directories only) */
	driveActionColor: "Color",
	/** Item menu — open the file-version history panel (files only) */
	driveActionVersions: "Versions",
	/** Item menu — open the info panel for the selected item */
	driveActionInfo: "Info",
	/** Sidebar directory tree's context menu — first entry: navigate into the right-clicked directory */
	driveActionOpen: "Open",
	/** Item menu — shown for a file of a type nothing can preview: opens it read-only in the text viewer */
	driveActionOpenAsText: "Open as text",
	/** Item menu (desktop app) — open the file in the app this computer opens its type with; edits of an own file are saved back to Filen */
	driveActionOpenInDefaultApp: "Open in default app",
	/** Toast (desktop app) — an edit of a file opened in its default app was saved back to Filen */
	driveOpenInAppSaved: "Saved to Filen: {{name}}",
	/** Toast (desktop app) — a file shared with the user opened in its default app; edits there stay on this computer */
	driveOpenInAppReadOnly: "Opened read-only: changes to this file are not saved to Filen",
	/** Item menu — copy the item's ID (its uuid) to the clipboard, e.g. for a support request */
	driveActionCopyId: "Copy ID",
	/** Item menu — toast after Copy ID wrote the item's ID to the clipboard */
	driveCopyIdToast: "ID copied to clipboard",
	/** Item menu (search results only) — navigate to the directory a search hit lives in and reveal the row there */
	driveActionOpenContainingDirectory: "Open containing directory",
	/** Item menu — download the selected item(s) to disk; a directory or a multi-selection downloads as one zip */
	driveActionDownload: "Download",
	/** Item menu (desktop app) — keep a copy of the selected file(s) or directory(ies) on this computer so they open without a connection */
	driveActionMakeOffline: "Make available offline",
	/** Item menu (desktop app) — delete this computer's copy of an item made available offline; the item itself stays in the drive */
	driveActionRemoveOffline: "Remove offline copy",
	/** Item menu — copy the selected item(s) into your own drive: a submenu in the item menus (driveMoveChooseDestination plus a directory tree), the destination picker (driveCopyDialogTitle) from the bulk bar; offered wherever the item can be read */
	driveActionCopy: "Copy",
	/** Item menu — submenu packing the selected item(s) into one archive: ZIP, 7-Zip and tarball at once, or every format and option in the compress dialog */
	driveActionCompress: "Compress",
	/** Item menu — submenu unpacking the selected archive(s): next to it, into a picked directory, or with options in the extract dialog */
	driveActionExtract: "Extract",
	/** Item menu — open the public-link dialog for the selected item */
	driveActionPublicLink: "Public link",
	/** Item menu — copy the selected item's existing public-link URL to the clipboard */
	driveActionCopyLink: "Copy link",
	/** Item menu — share the selected item(s) with a Filen contact; opens the contact picker. Also the picker's own submit button */
	driveActionShare: "Share",
	/** Item menu (shared-with-me/shared-with-others root only) — stop sharing the selected shared-root item(s); opens the unshare-confirm dialog */
	driveActionUnshare: "Unshare",
	/** Trash toolbar — permanently delete every item currently in the trash; also the empty-trash confirm dialog's confirm button */
	driveActionEmptyTrash: "Empty trash",
	/** Item menu (only when the item or selection holds a playable song) — submenu adding the song(s) to one of the user's playlists; other items are skipped */
	driveActionAddToPlaylist: "Add to playlist",
	/** Item menu (only when the item or selection holds a playable song) — queue the song(s) right after the track playing; other items are skipped */
	driveActionPlayNext: "Play next",
	/** Item menu (only when the item or selection holds a playable song) — queue the song(s) at the end of the play queue; other items are skipped */
	driveActionAddToQueue: "Add to queue",
	/** Add to playlist submenu — last entry: create a playlist (opens its name dialog) and add the song(s) to it */
	driveAddToNewPlaylist: "New playlist…",
	/** Add to playlist submenu — shown when the playlists list could not be loaded */
	driveAddToPlaylistLoadError: "Couldn't load playlists",

	// ── Rename dialog ────────────────────────────────────────────────────────
	/** Rename dialog — body under the title (driveActionRename doubles as both the dialog title and its submit button, matching the new-directory dialog's own title/submit pairing) */
	driveRenameDialogBody: "Enter a new name.",

	// ── Permanent-delete confirm ─────────────────────────────────────────────
	/** Delete-permanently confirm dialog — title; the confirm button reuses driveActionDeletePermanently */
	driveDeletePermanentlyConfirmTitle: "Delete permanently?",
	/** Delete-permanently confirm dialog — body for a single item */
	driveDeletePermanentlyConfirmBodySingle: "Are you sure you want to permanently delete this item? This cannot be undone.",
	/** Delete-permanently confirm dialog — body for multiple items; {{count}} = items being deleted */
	driveDeletePermanentlyConfirmBody_one: "Are you sure you want to permanently delete {{count}} item? This cannot be undone.",
	/** Delete-permanently confirm dialog — body for multiple items; {{count}} = items being deleted */
	driveDeletePermanentlyConfirmBody_other: "Are you sure you want to permanently delete these {{count}} items? This cannot be undone.",

	// ── Empty-trash confirm (typed) ──────────────────────────────────────────
	/** Empty-trash confirm dialog — title; the confirm button reuses driveActionEmptyTrash */
	driveEmptyTrashConfirmTitle: "Empty trash?",
	/** Empty-trash confirm dialog — body instructing the user to type the confirmation phrase; {{phrase}} interpolates driveEmptyTrashTypedConfirmPhrase */
	driveEmptyTrashConfirmBody: 'Type "{{phrase}}" below to permanently delete everything in the trash. This cannot be undone.',
	/** Empty-trash confirm dialog — the phrase the user must type EXACTLY (character for character, including case) to confirm; translate as a short, natural phrase a user can type in your language — it is compared verbatim against what they type */
	driveEmptyTrashTypedConfirmPhrase: "EMPTY TRASH",
	/** Empty-trash confirm dialog — extra sentence appended to the body when the trash holds the .filen directory; {{name}} = ".filen", never translated */
	driveEmptyTrashDotFilenNote: "{{name}} is in the trash; emptying it deletes your synced settings.",

	// ── .filen confirm (typed) ───────────────────────────────────────────────
	// ".filen" and {{name}} (always ".filen") name a directory and are never translated.
	/** .filen confirm dialog — title before trashing the root .filen directory; {{name}} = ".filen" */
	driveDotFilenTrashTitle: "Trash the {{name}} directory?",
	/** .filen confirm dialog — title before permanently deleting the root .filen directory; {{name}} = ".filen" */
	driveDotFilenDeleteTitle: "Delete the {{name}} directory permanently?",
	/** .filen confirm dialog — title before moving the root .filen directory; {{name}} = ".filen" */
	driveDotFilenMoveTitle: "Move the {{name}} directory?",
	/** .filen confirm dialog — title before renaming the root .filen directory; {{name}} = ".filen" */
	driveDotFilenRenameTitle: "Rename the {{name}} directory?",
	/** .filen confirm dialog — title before trashing several selected items, .filen among them (the body says so) */
	driveDotFilenTrashTitleSelection: "Trash these items?",
	/** .filen confirm dialog — title before permanently deleting several selected items, .filen among them (the body says so) */
	driveDotFilenDeleteTitleSelection: "Delete these items permanently?",
	/** .filen confirm dialog — title before moving several selected items, .filen among them (the body says so) */
	driveDotFilenMoveTitleSelection: "Move these items?",
	/** .filen confirm dialog — body when .filen is the only item; {{name}} = ".filen" */
	driveDotFilenBody: "{{name}} holds the settings Filen syncs between your devices (videos, playlists, office…).",
	/** .filen confirm dialog — body when .filen is one of several selected items; {{name}} = ".filen" */
	driveDotFilenBodySelection:
		"Your selection includes {{name}}, which holds the settings Filen syncs between your devices (videos, playlists, office…). Proceeding includes it.",
	/** .filen confirm dialog — label of the input the user types the directory name into; {{name}} = ".filen", which must be typed exactly */
	driveDotFilenMatchLabel: "Type {{name}} to confirm:",
	/** .filen confirm dialog — destructive button of the trash variant */
	driveDotFilenTrashConfirm: "Trash anyway",
	/** .filen confirm dialog — destructive button of the permanent-delete variant */
	driveDotFilenDeleteConfirm: "Delete anyway",
	/** .filen confirm dialog — destructive button of the move variant */
	driveDotFilenMoveConfirm: "Move anyway",
	/** .filen confirm dialog — destructive button of the rename variant */
	driveDotFilenRenameConfirm: "Rename anyway",

	// ── Bulk-restore confirm ─────────────────────────────────────────────────
	/** Bulk-restore confirm dialog — title; the confirm button reuses driveActionRestore. A single restored item needs no confirm (mobile parity) — this dialog is bulk-selection only */
	driveRestoreSelectedConfirmTitle: "Restore items?",
	/** Bulk-restore confirm dialog — body for a single selected item */
	driveRestoreSelectedConfirmBodySingle: "Are you sure you want to restore this item?",
	/** Bulk-restore confirm dialog — body for multiple selected items; {{count}} = items being restored */
	driveRestoreSelectedConfirmBody_one: "Are you sure you want to restore {{count}} item?",
	/** Bulk-restore confirm dialog — body for multiple selected items; {{count}} = items being restored */
	driveRestoreSelectedConfirmBody_other: "Are you sure you want to restore these {{count}} items?",

	// ── Unshare confirm ──────────────────────────────────────────────────────
	/** Unshare confirm dialog — title (shared-with-me/shared-with-others root only); the confirm button reuses driveActionUnshare */
	driveUnshareConfirmTitle: "Stop sharing?",
	/** Unshare confirm dialog — body for a single item */
	driveUnshareConfirmBodySingle: "Are you sure you want to stop sharing this item?",
	/** Unshare confirm dialog — body for multiple items; {{count}} = items being unshared */
	driveUnshareConfirmBody_one: "Are you sure you want to stop sharing {{count}} item?",
	/** Unshare confirm dialog — body for multiple items; {{count}} = items being unshared */
	driveUnshareConfirmBody_other: "Are you sure you want to stop sharing these {{count}} items?",

	// ── Bulk disable-link confirm (links root only) ──────────────────────────
	/** Bulk disable-link confirm dialog — title; the confirm button reuses driveLinkDisableAction */
	driveLinkDisableSelectedConfirmTitle: "Disable public links?",
	/** Bulk disable-link confirm dialog — body for a single selected item */
	driveLinkDisableSelectedConfirmBodySingle: "Are you sure you want to disable the public link for this item?",
	/** Bulk disable-link confirm dialog — body for multiple selected items; {{count}} = items being disabled */
	driveLinkDisableSelectedConfirmBody_one: "Are you sure you want to disable the public link for {{count}} item?",
	/** Bulk disable-link confirm dialog — body for multiple selected items; {{count}} = items being disabled */
	driveLinkDisableSelectedConfirmBody_other: "Are you sure you want to disable the public links for these {{count}} items?",

	// ── Single-link disable confirm (public-link dialog's own Disable button) ─
	/** Public-link dialog — disable-confirm title, guarding the dialog's own Disable button */
	driveLinkDisableConfirmTitle: "Disable this public link?",
	/** Public-link dialog — disable-confirm body: destructive framing (the URL stops working immediately) */
	driveLinkDisableConfirmBody: "The link will stop working immediately, and anyone who has it will lose access to this item.",

	// ── Move dialog ──────────────────────────────────────────────────────────
	/** Move dialog — title of the destination-directory picker */
	driveMoveDialogTitle: "Select destination",
	/** Move dialog — confirm button moving the selection into the currently open directory; also the Move submenu's per-directory entry */
	driveMoveHereAction: "Move here",
	/** Move/copy dialog — filter box placeholder and aria-label over the currently listed directories (shared with the copy dialog below, same picker component) */
	driveMoveDialogFilterPlaceholder: "Filter directories",
	/** Every directory picker (move, copy, save or extract to, Photos/Videos directories, sync remote directory) — footer button opening a name row for a new directory inside the one currently open in the picker */
	driveMoveDialogNewDirectory: "New directory",
	/** Every directory picker — aria-label of the name field in the new-directory row at the top of the listing */
	drivePickerNewDirectoryName: "Name of the new directory",

	// ── Copy dialog (the move dialog's destination picker in its copy mode, see moveTargetDialog.tsx) ──
	/** Copy dialog — title of the destination-directory picker (driveActionCopy) */
	driveCopyDialogTitle: "Copy to",
	/** Copy dialog and the Copy submenu's directory tree — button copying the item(s) into the directory currently open or picked; the copy gets a free name if the directory already holds one of that name */
	driveCopyHereAction: "Copy here",

	// ── Drive clipboard (in-app copy/cut/paste; never the system clipboard) ──
	/** Copy submenu — first entry: marks the item(s) to be copied into whichever directory the user pastes into later (driveClipboardPaste) */
	driveClipboardCopy: "Copy",
	/** Move submenu — first entry: marks the item(s) to be moved into whichever directory the user pastes into later (driveClipboardPaste) */
	driveClipboardCut: "Cut",
	/** Upload menu and the listing's empty-space menu — copies or moves the copied/cut item(s) into the directory on screen */
	driveClipboardPaste: "Paste",
	/** Upload menu and the listing's empty-space menu, under Paste — forgets the copied/cut item(s) without pasting them; disabled when nothing is copied or cut */
	driveClipboardClear: "Clear clipboard",
	/** File name (without extension) given to an image pasted from the system clipboard that has no name of its own, e.g. a screenshot; uploaded into the directory on screen. {{time}} is the local date and time, e.g. "2026-11-20 14.03.05" */
	driveClipboardPastedImageName: "Pasted image {{time}}",
	/** File name (without extension) given to a file other than an image pasted from the system clipboard that has no name of its own; uploaded into the directory on screen. {{time}} is the local date and time, e.g. "2026-11-20 14.03.05" */
	driveClipboardPastedFileName: "Pasted file {{time}}",
	/** Toast after Copy (driveClipboardCopy or its shortcut) */
	driveClipboardCopiedToast_one: "{{count}} item ready to paste",
	/** Toast after Copy (driveClipboardCopy or its shortcut) */
	driveClipboardCopiedToast_other: "{{count}} items ready to paste",
	/** Toast after Cut (driveClipboardCut or its shortcut); pasting moves the item */
	driveClipboardCutToast_one: "{{count}} item cut — paste it to move it",
	/** Toast after Cut (driveClipboardCut or its shortcut); pasting moves the items */
	driveClipboardCutToast_other: "{{count}} items cut — paste them to move them",
	/** Toast when a paste, looking the copied or cut items up again after live updates were missed (e.g. a dropped connection), finds one was moved, trashed or deleted meanwhile; the paste leaves it out */
	driveClipboardItemsGoneToast_one: "{{count}} item was moved or deleted and won't be pasted",
	/** Toast when a paste, looking the copied or cut items up again after live updates were missed (e.g. a dropped connection), finds some were moved, trashed or deleted meanwhile; the paste leaves them out */
	driveClipboardItemsGoneToast_other: "{{count}} items were moved or deleted and won't be pasted",

	// ── Share dialog (contact picker) ────────────────────────────────────────
	/** Share dialog — title of the contact picker (opened via driveActionShare); the submit button reuses driveActionShare */
	driveShareDialogTitle: "Share with contacts",
	/** Share dialog — body under the title for a single item */
	driveShareDialogBodySingle: "Select the contacts to share this item with.",
	/** Share dialog — body under the title for multiple items; {{count}} = items being shared */
	driveShareDialogBody_one: "Select the contacts to share {{count}} item with.",
	/** Share dialog — body under the title for multiple items; {{count}} = items being shared */
	driveShareDialogBody_other: "Select the contacts to share these {{count}} items with.",

	// ── Color dialog ─────────────────────────────────────────────────────────
	/** Color dialog — title (opened via driveActionColor) */
	driveColorDialogTitle: "Directory color",

	// ── Directory colors ─────────────────────────────────────────────────────
	// Swatch names shown in the color dialog (driveColorDialogTitle) and as each swatch's accessible label.
	/** Directory color swatch — the default (uncolored) state */
	driveColorDefault: "Default",
	/** Directory color swatch */
	driveColorBlue: "Blue",
	/** Directory color swatch */
	driveColorGreen: "Green",
	/** Directory color swatch */
	driveColorPurple: "Purple",
	/** Directory color swatch */
	driveColorRed: "Red",
	/** Directory color swatch */
	driveColorGray: "Gray",
	/** Directory color swatch */
	driveColorOrange: "Orange",
	/** Directory color swatch */
	driveColorYellow: "Yellow",
	/** Directory color swatch */
	driveColorLime: "Lime",
	/** Directory color swatch */
	driveColorMint: "Mint",
	/** Directory color swatch */
	driveColorTeal: "Teal",
	/** Directory color swatch */
	driveColorCyan: "Cyan",
	/** Directory color swatch */
	driveColorIndigo: "Indigo",
	/** Directory color swatch */
	driveColorPink: "Pink",
	/** Directory color swatch */
	driveColorBrown: "Brown",
	/** Directory color swatch */
	driveColorMaroon: "Maroon",
	/** Directory color swatch */
	driveColorSlate: "Slate",
	/** Color dialog — accessible name of the swatch group */
	driveColorSwatchesLabel: "Colors",
	/** Color dialog — label on the swatch opening the custom color picker, and on the picker itself */
	driveColorCustomLabel: "Custom color",
	/** Color dialog — label of the hex text field in the custom color picker */
	driveColorHexLabel: "Hex value",
	/** Color dialog — accessible name of the row of recently used custom colors */
	driveColorRecentLabel: "Recent colors",
	/** Color dialog — button applying the currently entered custom hex to the directory */
	driveColorCustomApply: "Apply",

	// ── Versions panel ───────────────────────────────────────────────────────
	/** Versions panel — heading (opened via driveActionVersions) */
	driveVersionsPanelTitle: "Versions",
	/** Versions panel — empty state when a file has no earlier versions */
	driveVersionsEmpty: "No previous versions",
	/** Versions panel — badge marking the file's current (live) version among its history */
	driveVersionsCurrentBadge: "Current",
	/** Versions panel — per-row action restoring that specific version's content (rotates the file's uuid) */
	driveVersionsRestoreAction: "Restore this version",
	/** Versions panel — per-row action permanently deleting that specific version */
	driveVersionsDeleteAction: "Delete this version",

	// ── Version restore confirm ──────────────────────────────────────────────
	/** Version restore confirm dialog — title; restoring rotates the file onto this version's uuid, replacing its current live content (mobile parity: restore confirms too, not just delete) */
	driveVersionsRestoreConfirmTitle: "Restore this version?",
	/** Version restore confirm dialog — body; the confirm button reuses driveVersionsRestoreAction */
	driveVersionsRestoreConfirmBody: "Are you sure you want to restore this version? It will replace the file's current content.",

	// ── Version delete confirm ───────────────────────────────────────────────
	/** Version delete confirm dialog — title; deleting a single version is permanent, unlike trashing an item */
	driveVersionsDeleteConfirmTitle: "Delete this version?",
	/** Version delete confirm dialog — body; the confirm button reuses driveVersionsDeleteAction */
	driveVersionsDeleteConfirmBody: "Are you sure you want to permanently delete this version? This cannot be undone.",

	// ── Versions panel — bulk selection ──────────────────────────────────────
	/** Versions panel — button entering multi-select mode */
	driveVersionsSelectAction: "Select",
	/** Versions panel (select mode) — toggle selecting/deselecting every selectable (non-current) version */
	driveVersionsSelectAllAction: "Select all",
	/** Versions panel (select mode) — deletes every currently selected version */
	driveVersionsDeleteSelectedAction: "Delete selected",
	/** Versions panel — deletes every non-current version in one action; hidden when there are none */
	driveVersionsDeleteAllAction: "Delete all",

	// ── Versions bulk-delete confirm ──────────────────────────────────────────
	/** Bulk version-delete confirm dialog — title (both "delete selected" and "delete all"); the confirm button reuses driveVersionsDeleteSelectedAction/driveVersionsDeleteAllAction */
	driveVersionsBulkDeleteConfirmTitle: "Delete these versions?",
	/** Bulk version-delete confirm dialog — body when exactly one version is being deleted; {{count}} = versions being deleted (1); the title above it stays driveVersionsBulkDeleteConfirmTitle */
	driveVersionsBulkDeleteConfirmBody_one: "Are you sure you want to permanently delete {{count}} version? This cannot be undone.",
	/** Bulk version-delete confirm dialog — body; {{count}} = versions being deleted */
	driveVersionsBulkDeleteConfirmBody_other: "Are you sure you want to permanently delete {{count}} versions? This cannot be undone.",

	// ── Version delete guard ─────────────────────────────────────────────────
	/** File-versions defense-in-depth guard — surfaced only if a caller reaches the delete-version action helper directly on the file's own live version (its uuid IS the file's current content, so deleting it would destroy the file, not just history); the panel's own per-row disabled state already keeps the UI from reaching this, so this message is a last-resort backstop */
	driveVersionsDeleteLiveBlocked: "This is the current version and can't be deleted.",

	// ── Details panel ────────────────────────────────────────────────────────
	/** Details side panel — its heading and the selection bar toggle's label */
	driveDetailsTitle: "Details",
	/** Keymap action: shows or hides the details side panel */
	driveCommandToggleDetails: "Show or hide details",
	/** Details panel — heading for a selection of several items; {{count}} = items selected */
	driveDetailsSelectionTitle_one: "{{count}} item selected",
	/** Details panel — heading for a selection of several items; {{count}} = items selected */
	driveDetailsSelectionTitle_other: "{{count}} items selected",
	/** Details panel — row label: the item's ID (uuid), with a copy button */
	driveDetailsId: "ID",
	/** Details panel — copy button label for the item's ID */
	driveDetailsCopyId: "Copy ID",
	/** Details panel — section heading: what the picture's header says (dimensions, capture date, camera) */
	driveDetailsPhoto: "Photo",
	/** Details panel — row label: an image's pixel dimensions */
	driveDetailsDimensions: "Dimensions",
	/** Details panel — dimensions value; {{width}} × {{height}} in pixels */
	driveDetailsDimensionsValue: "{{width}} × {{height}}",
	/** Details panel — row label: when the photo was taken (Exif) */
	driveDetailsTaken: "Taken",
	/** Details panel — row label: the camera that took the photo (Exif make and model) */
	driveDetailsCamera: "Camera",
	/** Details panel — row label: the lens the photo was taken with (Exif) */
	driveDetailsLens: "Lens",
	/** Details panel — row label: the aperture, as "f/1.8" */
	driveDetailsAperture: "Aperture",
	/** Details panel — row label: the exposure time, as "1/120 s" */
	driveDetailsExposure: "Exposure",
	/** Details panel — row label: the ISO sensitivity */
	driveDetailsIso: "ISO",
	/** Details panel — row label: the focal length, with its 35 mm equivalent when the camera recorded one */
	driveDetailsFocalLength: "Focal length",
	/** Details panel — row label: whether the flash fired */
	driveDetailsFlash: "Flash",
	/** Details panel — Flash row value: the flash fired */
	driveDetailsFlashFired: "Fired",
	/** Details panel — Flash row value: the flash did not fire */
	driveDetailsFlashOff: "Did not fire",
	/** Details panel — row label: where the photo was taken, as latitude and longitude */
	driveDetailsGps: "Location",
	/** Details panel — copy button label for the photo's coordinates */
	driveDetailsCopyGps: "Copy coordinates",
	/** Toast after copying the photo's coordinates */
	driveDetailsGpsCopied: "Coordinates copied to clipboard",
	/** Details panel — section heading: the item's public link */
	driveDetailsPublicLink: "Public link",
	/** Details panel — public link status: a link exists */
	driveDetailsLinkOn: "Anyone with the link can access this item.",
	/** Details panel — public link status: no link */
	driveDetailsLinkOff: "No public link",
	/** Details panel — button opening the public link dialog */
	driveDetailsManage: "Manage",
	/** Details panel — section heading: who the item is shared with */
	driveDetailsSharedWith: "Shared with",
	/** Details panel — shown when the item is shared with nobody */
	driveDetailsNotShared: "Not shared with anyone",
	/** Details panel — button label removing one recipient; {{email}} = the recipient */
	driveDetailsRemoveRecipient: "Stop sharing with {{email}}",
	/** Details panel — confirm body before removing one recipient; {{email}} = the recipient */
	driveDetailsRemoveRecipientBody: "{{email}} will lose access to this item.",
	/** Details panel — section heading: a file's previous versions */
	driveDetailsVersions: "Versions",
	/** Details panel — button that loads the version list */
	driveDetailsShowVersions: "Show versions",
	/** Details panel — row label: files in the selection */
	driveDetailsFiles: "Files",
	/** Details panel — row label: directories in the selection */
	driveDetailsDirectories: "Directories",
	/** Details panel — row label: the selection's total size */
	driveDetailsTotalSize: "Total size",
	/** Details panel — total size while some directories' sizes are unknown; {{size}} = the known part */
	driveDetailsAtLeast: "At least {{size}}",
	/** Details panel — button that reads the selected directories' sizes */
	driveDetailsCalculate: "Calculate",
	/** Details panel — section heading: the actions the whole selection offers */
	driveDetailsActions: "Actions",

	// ── Info panel ───────────────────────────────────────────────────────────
	/** Info panel — row label: the item's directory path (breadcrumb ancestors) */
	driveInfoPath: "Location",
	/** Info panel — row label: size on disk (a directory's is the recursive aggregate) */
	driveInfoSize: "Size",
	/** Info panel — row label: number of files inside a directory */
	driveInfoFileCount: "Files",
	/** Info panel — row label: number of sub-directories inside a directory */
	driveInfoDirectoryCount: "Directories",
	/** Info panel — row label: creation date */
	driveInfoCreated: "Created",
	/** Info panel — row label: last-modified date */
	driveInfoModified: "Modified",
	/** Info panel — row label on a "Shared with me" root item; the value is the sharing account's email */
	driveInfoSharedBy: "Shared by",
	/** Info panel — row label on a "Shared with others" root item; the value is the recipient account's email */
	driveInfoSharedWith: "Shared with",
	/** Info panel — row label: MIME type of a file */
	driveInfoMimeType: "MIME type",
	/** Info panel — row label: upload date (raw server timestamp, distinct from Created/Modified) */
	driveInfoUploaded: "Uploaded",
	/** Info panel — row label: a file's preview kind (the Kind row value comes from drivePreviewKind*) */
	driveInfoKind: "Kind",
	/** Info panel — hero type label under a file's name */
	driveItemTypeFile: "File",
	/** Info panel — hero type label under a directory's name */
	driveItemTypeDirectory: "Directory",
	/** Info panel — Kind row value: an image file */
	drivePreviewKindImage: "Image",
	/** Info panel — Kind row value: an undeveloped camera RAW file (NEF, CR3, ARW, DNG, …) */
	drivePreviewKindRawImage: "RAW image",
	/** Info panel — Kind row value: a video file */
	drivePreviewKindVideo: "Video",
	/** Info panel — Kind row value: an audio file */
	drivePreviewKindAudio: "Audio",
	/** Info panel — Kind row value: a PDF document */
	drivePreviewKindPdf: "PDF document",
	/** Info panel — Kind row value: a Word document */
	drivePreviewKindDocx: "Word document",
	/** Info panel — Kind row value for a CSV, TSV or Excel file */
	drivePreviewKindSpreadsheet: "Spreadsheet",
	/** Info panel — Kind row value for a PowerPoint or OpenDocument presentation */
	drivePreviewKindPresentation: "Presentation",
	/** Info panel — Kind row value: an e-book (EPUB, MOBI or FB2) */
	drivePreviewKindEbook: "E-book",
	/** Info panel — Kind row value: a plain-text file */
	drivePreviewKindText: "Text",
	/** Info panel — Kind row value: a source-code file */
	drivePreviewKindCode: "Code",
	/** Info panel — Kind row value: a Markdown file */
	drivePreviewKindMarkdown: "Markdown",
	/** Info panel — Kind row value: an archive or compressed file (zip, 7z, tar, gz, …) */
	drivePreviewKindArchive: "Archive",
	/** Info panel — Kind row value: a comic book archive (.cbz, .cbr, .cb7, .cbt) */
	drivePreviewKindComic: "Comic book",
	/** Info panel — Kind row value: an Apple Pages, Numbers or Keynote document */
	drivePreviewKindIwork: "iWork document",
	/** Info panel — Kind row value: a font file (ttf, otf, woff, woff2) */
	drivePreviewKindFont: "Font",
	/** Info panel — Kind row value: a SQLite database file */
	drivePreviewKindSqlite: "SQLite database",
	/** Info panel — Kind row value: a GPS track or map shapes file (gpx, kml, kmz, geojson) */
	drivePreviewKindGeo: "Map track",
	/** Info panel — Kind row value: a 3D model (stl, obj, gltf, glb, 3mf, ply) */
	drivePreviewKindModel3d: "3D model",
	/** Info panel — Kind row value: a CAD drawing exchange file (.dxf) */
	drivePreviewKindCad: "CAD drawing",
	/** Info panel — Kind row value: a DICOM medical image file (dcm, dicom) */
	drivePreviewKindDicom: "DICOM image",
	/** Info panel — Kind row value: a BitTorrent metadata file (.torrent) */
	drivePreviewKindTorrent: "Torrent",
	/** Info panel — Kind row value: an e-mail message (.eml) */
	drivePreviewKindEmail: "Email message",
	drivePreviewKindNotebook: "Notebook",
	/** Info panel — Kind row value: a mailbox file (.mbox) */
	drivePreviewKindMailbox: "Mailbox",
	/** Info dialog "Kind" value — a subtitle file */
	drivePreviewKindSubtitle: "Subtitles",
	/** Info dialog "Kind" value — a calendar file (ics) */
	drivePreviewKindCalendar: "Calendar",
	/** Info dialog "Kind" value — a contact file (vcf) */
	drivePreviewKindContact: "Contacts",
	/** Info dialog "Kind" value — an executable or a disk image (exe, dll, so, dylib, dmg, iso) */
	drivePreviewKindBinaryInfo: "Program or disk image",
	/** Info dialog "Kind" value — a Mermaid diagram file (mmd, mermaid) */
	drivePreviewKindMermaid: "Mermaid diagram",

	// ── Public link dialog ───────────────────────────────────────────────────
	/** Public-link dialog — title (opened via driveActionPublicLink) */
	driveLinkDialogTitle: "Public link",
	/** Public-link dialog — button creating a new public link for an item that doesn't have one yet */
	driveLinkEnableAction: "Create public link",
	/** Public-link dialog — button disabling and removing the item's existing public link */
	driveLinkDisableAction: "Disable public link",
	/** Public-link dialog — label for the optional password field protecting the link */
	driveLinkPasswordLabel: "Password",
	/** Public-link dialog — placeholder for the password field when the link has no password set */
	driveLinkPasswordPlaceholder: "No password",
	/** Public-link dialog — label for the link-expiration field */
	driveLinkExpirationLabel: "Expires",
	/** Public-link dialog — label for the toggle allowing downloads through the link */
	driveLinkDownloadableLabel: "Allow downloads",
	/** Public-link dialog — label for the link-URL field shown next to the copy button */
	driveLinkUrlLabel: "Link",
	/** Public-link dialog — empty-state title shown before a link has been created for this item */
	driveLinkNoLinkTitle: "No public link",
	/** Public-link dialog — empty-state description under driveLinkNoLinkTitle */
	driveLinkNoLinkDescription: "Create a link to share this item with anyone.",
	/** Public-link dialog — error toast: a change found the link disabled on another device; nothing was saved */
	driveLinkGoneElsewhere: "This link was disabled on another device, so your changes were not saved.",
	/** Public-link dialog — error toast: a change found the link replaced by a new one on another device; the dialog now shows the new link */
	driveLinkReplacedElsewhere: "This link was replaced on another device, so your changes were not saved. Its current settings are shown.",
	/** Public-link dialog — muted note under driveLinkNoLinkDescription: the key rides the URL fragment */
	driveLinkEncryptionNote: "End-to-end encrypted: the key after # in the link never reaches Filen's servers.",
	/** Public-link dialog — muted line under the expiration select; {{date}} = the link's actual expiry date and time */
	driveLinkExpiresAt: "Expires {{date}}",
	/** Public-link dialog — password-removal confirm title */
	driveLinkPasswordRemoveConfirmTitle: "Remove the password?",
	/** Public-link dialog — password-removal confirm body */
	driveLinkPasswordRemoveConfirmBody: "Anyone with the link will be able to open this item without a password.",
	/** Public-link dialog — premium-gate title shown to a non-subscribed account instead of the link form */
	driveLinkPremiumRequiredTitle: "Feature requires a subscription",
	/** Public-link dialog — premium-gate description under driveLinkPremiumRequiredTitle */
	driveLinkPremiumRequiredDescription: "Public links are available on a paid plan. Upgrade your account to share this item with a link.",
	/** Public-link dialog — premium-gate button linking to the billing settings page */
	driveLinkUpgradeAction: "Upgrade",
	/** Public-link dialog — item-hero size/type line for a file; {{size}} = formatted byte size (e.g. "1.2 MB") */
	driveLinkHeroFileMeta: "File · {{size}}",
	/** Public-link dialog — toast shown after the link URL is copied to the clipboard */
	driveLinkUrlCopiedToast: "Link copied to clipboard",
	/** Public-link dialog — status text shown next to the password field when a password is already set (the field itself never shows the plaintext) */
	driveLinkPasswordSetStatus: "Password set",
	/** Public-link dialog — button revealing the password field to set the link's first password */
	driveLinkPasswordSetAction: "Set password",
	/** Public-link dialog — button revealing the password field to replace an already-set password */
	driveLinkPasswordChangeAction: "Change password",
	/** Public-link dialog — button removing the link's password entirely */
	driveLinkPasswordRemoveAction: "Remove password",
	/** Public-link dialog — button confirming a typed password while the password field is open */
	driveLinkPasswordSaveAction: "Save",
	/** Progress text while a directory's tree is read before it is linked or shared */
	driveDirectoryReading: "Reading directory…",
	/** Public-link dialog — progress text while a directory's items are linked; {{done}} linked so far of {{count}} (the directory itself counted) */
	driveLinkCreatingItems_one: "Linking {{done}} of {{count}} item",
	/** Public-link dialog — progress text while a directory's items are linked; {{done}} linked so far of {{count}} (the directory itself counted) */
	driveLinkCreatingItems_other: "Linking {{done}} of {{count}} items",
	/** Public-link dialog — expiration option: the link never expires */
	driveLinkExpirationNever: "Never",
	/** Public-link dialog — expiration option: 1 hour */
	driveLinkExpirationOneHour: "1 hour",
	/** Public-link dialog — expiration option: 6 hours */
	driveLinkExpirationSixHours: "6 hours",
	/** Public-link dialog — expiration option: 1 day */
	driveLinkExpirationOneDay: "1 day",
	/** Public-link dialog — expiration option: 3 days */
	driveLinkExpirationThreeDays: "3 days",
	/** Public-link dialog — expiration option: 1 week */
	driveLinkExpirationOneWeek: "1 week",
	/** Public-link dialog — expiration option: 2 weeks */
	driveLinkExpirationTwoWeeks: "2 weeks",
	/** Public-link dialog — expiration option: 30 days */
	driveLinkExpirationThirtyDays: "30 days",

	// ── Activity toasts (lib/activity) ──────────────────────────────────────
	// The running line of an action and how it ended, in the toast that shows it. `Named` names the one
	// item, `_other` counts them; a partial result counts the ones that succeeded.
	/** Activity toast — moving to trash running; one item named ({{name}}) */
	driveTrashRunningNamed: "Moving {{name}} to trash",
	/** Activity toast — moving to trash running; {{count}} items */
	driveTrashRunning_one: "Moving {{count}} item to trash",
	/** Activity toast — moving to trash running; {{count}} items */
	driveTrashRunning_other: "Moving {{count}} items to trash",
	/** Activity toast — moving to trash finished; one item named ({{name}}) */
	driveTrashDoneNamed: "Moved {{name}} to trash",
	/** Activity toast — moving to trash finished; {{count}} items */
	driveTrashDone_one: "Moved {{count}} item to trash",
	/** Activity toast — moving to trash finished; {{count}} items */
	driveTrashDone_other: "Moved {{count}} items to trash",
	/** Activity toast — moving to trash failed for every item; one item named ({{name}}) */
	driveTrashFailedNamed: "Couldn't move {{name}} to trash",
	/** Activity toast — moving to trash failed for every item; {{count}} items */
	driveTrashFailed_one: "Couldn't move {{count}} item to trash",
	/** Activity toast — moving to trash failed for every item; {{count}} items */
	driveTrashFailed_other: "Couldn't move {{count}} items to trash",
	/** Activity toast — moving to trash partly failed; {{count}} succeeded, {{failed}} failed */
	driveTrashPartial_one: "Moved {{count}} item to trash, {{failed}} failed",
	/** Activity toast — moving to trash partly failed; {{count}} succeeded, {{failed}} failed */
	driveTrashPartial_other: "Moved {{count}} items to trash, {{failed}} failed",
	/** Activity toast — deleting permanently running; one item named ({{name}}) */
	driveDeletePermanentlyRunningNamed: "Deleting {{name}}",
	/** Activity toast — deleting permanently running; {{count}} items */
	driveDeletePermanentlyRunning_one: "Deleting {{count}} item",
	/** Activity toast — deleting permanently running; {{count}} items */
	driveDeletePermanentlyRunning_other: "Deleting {{count}} items",
	/** Activity toast — deleting permanently finished; one item named ({{name}}) */
	driveDeletePermanentlyDoneNamed: "Deleted {{name}}",
	/** Activity toast — deleting permanently finished; {{count}} items */
	driveDeletePermanentlyDone_one: "Deleted {{count}} item",
	/** Activity toast — deleting permanently finished; {{count}} items */
	driveDeletePermanentlyDone_other: "Deleted {{count}} items",
	/** Activity toast — deleting permanently failed for every item; one item named ({{name}}) */
	driveDeletePermanentlyFailedNamed: "Couldn't delete {{name}}",
	/** Activity toast — deleting permanently failed for every item; {{count}} items */
	driveDeletePermanentlyFailed_one: "Couldn't delete {{count}} item",
	/** Activity toast — deleting permanently failed for every item; {{count}} items */
	driveDeletePermanentlyFailed_other: "Couldn't delete {{count}} items",
	/** Activity toast — deleting permanently partly failed; {{count}} succeeded, {{failed}} failed */
	driveDeletePermanentlyPartial_one: "Deleted {{count}} item, {{failed}} failed",
	/** Activity toast — deleting permanently partly failed; {{count}} succeeded, {{failed}} failed */
	driveDeletePermanentlyPartial_other: "Deleted {{count}} items, {{failed}} failed",
	/** Activity toast — restoring from trash running; one item named ({{name}}) */
	driveRestoreRunningNamed: "Restoring {{name}}",
	/** Activity toast — restoring from trash running; {{count}} items */
	driveRestoreRunning_one: "Restoring {{count}} item",
	/** Activity toast — restoring from trash running; {{count}} items */
	driveRestoreRunning_other: "Restoring {{count}} items",
	/** Activity toast — restoring from trash finished; one item named ({{name}}) */
	driveRestoreDoneNamed: "Restored {{name}}",
	/** Activity toast — restoring from trash finished; {{count}} items */
	driveRestoreDone_one: "Restored {{count}} item",
	/** Activity toast — restoring from trash finished; {{count}} items */
	driveRestoreDone_other: "Restored {{count}} items",
	/** Activity toast — restoring from trash failed for every item; one item named ({{name}}) */
	driveRestoreFailedNamed: "Couldn't restore {{name}}",
	/** Activity toast — restoring from trash failed for every item; {{count}} items */
	driveRestoreFailed_one: "Couldn't restore {{count}} item",
	/** Activity toast — restoring from trash failed for every item; {{count}} items */
	driveRestoreFailed_other: "Couldn't restore {{count}} items",
	/** Activity toast — restoring from trash partly failed; {{count}} succeeded, {{failed}} failed */
	driveRestorePartial_one: "Restored {{count}} item, {{failed}} failed",
	/** Activity toast — restoring from trash partly failed; {{count}} succeeded, {{failed}} failed */
	driveRestorePartial_other: "Restored {{count}} items, {{failed}} failed",
	/** Activity toast — stopping a share running; one item named ({{name}}) */
	driveUnshareRunningNamed: "Stopping sharing {{name}}",
	/** Activity toast — stopping a share running; {{count}} items */
	driveUnshareRunning_one: "Stopping sharing {{count}} item",
	/** Activity toast — stopping a share running; {{count}} items */
	driveUnshareRunning_other: "Stopping sharing {{count}} items",
	/** Activity toast — stopping a share finished; one item named ({{name}}) */
	driveUnshareDoneNamed: "Stopped sharing {{name}}",
	/** Activity toast — stopping a share finished; {{count}} items */
	driveUnshareDone_one: "Stopped sharing {{count}} item",
	/** Activity toast — stopping a share finished; {{count}} items */
	driveUnshareDone_other: "Stopped sharing {{count}} items",
	/** Activity toast — stopping a share failed for every item; one item named ({{name}}) */
	driveUnshareFailedNamed: "Couldn't stop sharing {{name}}",
	/** Activity toast — stopping a share failed for every item; {{count}} items */
	driveUnshareFailed_one: "Couldn't stop sharing {{count}} item",
	/** Activity toast — stopping a share failed for every item; {{count}} items */
	driveUnshareFailed_other: "Couldn't stop sharing {{count}} items",
	/** Activity toast — stopping a share partly failed; {{count}} succeeded, {{failed}} failed */
	driveUnsharePartial_one: "Stopped sharing {{count}} item, {{failed}} failed",
	/** Activity toast — stopping a share partly failed; {{count}} succeeded, {{failed}} failed */
	driveUnsharePartial_other: "Stopped sharing {{count}} items, {{failed}} failed",
	/** Activity toast — disabling public links running; one item named ({{name}}) */
	driveDisableLinkRunningNamed: "Disabling the link to {{name}}",
	/** Activity toast — disabling public links running; {{count}} items */
	driveDisableLinkRunning_one: "Disabling {{count}} link",
	/** Activity toast — disabling public links running; {{count}} items */
	driveDisableLinkRunning_other: "Disabling {{count}} links",
	/** Activity toast — disabling public links finished; one item named ({{name}}) */
	driveDisableLinkDoneNamed: "Disabled the link to {{name}}",
	/** Activity toast — disabling public links finished; {{count}} items */
	driveDisableLinkDone_one: "Disabled {{count}} link",
	/** Activity toast — disabling public links finished; {{count}} items */
	driveDisableLinkDone_other: "Disabled {{count}} links",
	/** Activity toast — disabling public links failed for every item; one item named ({{name}}) */
	driveDisableLinkFailedNamed: "Couldn't disable the link to {{name}}",
	/** Activity toast — disabling public links failed for every item; {{count}} items */
	driveDisableLinkFailed_one: "Couldn't disable {{count}} link",
	/** Activity toast — disabling public links failed for every item; {{count}} items */
	driveDisableLinkFailed_other: "Couldn't disable {{count}} links",
	/** Activity toast — disabling public links partly failed; {{count}} succeeded, {{failed}} failed */
	driveDisableLinkPartial_one: "Disabled {{count}} link, {{failed}} failed",
	/** Activity toast — disabling public links partly failed; {{count}} succeeded, {{failed}} failed */
	driveDisableLinkPartial_other: "Disabled {{count}} links, {{failed}} failed",
	/** Activity toast — moving: stands in for {{destination}} when the target directory's name isn't known */
	driveMoveDestinationFallback: "another directory",
	/** Activity toast — moving to a directory ({{destination}}) running; one item named ({{name}}) */
	driveMoveRunningNamed: "Moving {{name}} to {{destination}}",
	/** Activity toast — moving to a directory ({{destination}}) running; {{count}} items */
	driveMoveRunning_one: "Moving {{count}} item to {{destination}}",
	/** Activity toast — moving to a directory ({{destination}}) running; {{count}} items */
	driveMoveRunning_other: "Moving {{count}} items to {{destination}}",
	/** Activity toast — moving to a directory ({{destination}}) finished; one item named ({{name}}) */
	driveMoveDoneNamed: "Moved {{name}} to {{destination}}",
	/** Activity toast — moving to a directory ({{destination}}) finished; {{count}} items */
	driveMoveDone_one: "Moved {{count}} item to {{destination}}",
	/** Activity toast — moving to a directory ({{destination}}) finished; {{count}} items */
	driveMoveDone_other: "Moved {{count}} items to {{destination}}",
	/** Activity toast — moving to a directory ({{destination}}) failed for every item; one item named ({{name}}) */
	driveMoveFailedNamed: "Couldn't move {{name}} to {{destination}}",
	/** Activity toast — moving to a directory ({{destination}}) failed for every item; {{count}} items */
	driveMoveFailed_one: "Couldn't move {{count}} item to {{destination}}",
	/** Activity toast — moving to a directory ({{destination}}) failed for every item; {{count}} items */
	driveMoveFailed_other: "Couldn't move {{count}} items to {{destination}}",
	/** Activity toast — moving to a directory ({{destination}}) partly failed; {{count}} succeeded, {{failed}} failed */
	driveMovePartial_one: "Moved {{count}} item to {{destination}}, {{failed}} failed",
	/** Activity toast — moving to a directory ({{destination}}) partly failed; {{count}} succeeded, {{failed}} failed */
	driveMovePartial_other: "Moved {{count}} items to {{destination}}, {{failed}} failed",
	/** Activity toast — a move's Undo, taking the items back to the directories they came from, running; one item named ({{name}}) */
	driveMoveBackRunningNamed: "Moving {{name}} back",
	/** Activity toast — a move's Undo running; {{count}} items */
	driveMoveBackRunning_one: "Moving {{count}} item back",
	/** Activity toast — a move's Undo running; {{count}} items */
	driveMoveBackRunning_other: "Moving {{count}} items back",
	/** Activity toast — a move's Undo finished; one item named ({{name}}) */
	driveMoveBackDoneNamed: "Moved {{name}} back",
	/** Activity toast — a move's Undo finished; {{count}} items */
	driveMoveBackDone_one: "Moved {{count}} item back",
	/** Activity toast — a move's Undo finished; {{count}} items */
	driveMoveBackDone_other: "Moved {{count}} items back",
	/** Activity toast — a move's Undo failed for every item; one item named ({{name}}) */
	driveMoveBackFailedNamed: "Couldn't move {{name}} back",
	/** Activity toast — a move's Undo failed for every item; {{count}} items */
	driveMoveBackFailed_one: "Couldn't move {{count}} item back",
	/** Activity toast — a move's Undo failed for every item; {{count}} items */
	driveMoveBackFailed_other: "Couldn't move {{count}} items back",
	/** Activity toast — a move's Undo partly failed; {{count}} succeeded, {{failed}} failed */
	driveMoveBackPartial_one: "Moved {{count}} item back, {{failed}} failed",
	/** Activity toast — a move's Undo partly failed; {{count}} succeeded, {{failed}} failed */
	driveMoveBackPartial_other: "Moved {{count}} items back, {{failed}} failed",
	/** Activity toast — renaming several items at once running; one item named ({{name}}) */
	driveRenameRunningNamed: "Renaming {{name}}",
	/** Activity toast — renaming several items at once running; {{count}} items */
	driveRenameRunning_one: "Renaming {{count}} item",
	/** Activity toast — renaming several items at once running; {{count}} items */
	driveRenameRunning_other: "Renaming {{count}} items",
	/** Activity toast — renaming several items at once finished; one item named ({{name}}, its old name) */
	driveRenameDoneNamed: "Renamed {{name}}",
	/** Activity toast — renaming several items at once finished; {{count}} items */
	driveRenameDone_one: "Renamed {{count}} item",
	/** Activity toast — renaming several items at once finished; {{count}} items */
	driveRenameDone_other: "Renamed {{count}} items",
	/** Activity toast — renaming several items at once failed for every item; one item named ({{name}}) */
	driveRenameFailedNamed: "Couldn't rename {{name}}",
	/** Activity toast — renaming several items at once failed for every item; {{count}} items */
	driveRenameFailed_one: "Couldn't rename {{count}} item",
	/** Activity toast — renaming several items at once failed for every item; {{count}} items */
	driveRenameFailed_other: "Couldn't rename {{count}} items",
	/** Activity toast — renaming several items at once partly failed; {{count}} succeeded, {{failed}} failed */
	driveRenamePartial_one: "Renamed {{count}} item, {{failed}} failed",
	/** Activity toast — renaming several items at once partly failed; {{count}} succeeded, {{failed}} failed */
	driveRenamePartial_other: "Renamed {{count}} items, {{failed}} failed",
	/** Activity toast — sorting a directory's ({{destination}}) files into subdirectories by date running; one item named ({{name}}) */
	driveSortByDateRunningNamed: "Sorting {{name}} into a subdirectory of {{destination}}",
	/** Activity toast — sorting a directory's ({{destination}}) files into subdirectories by date running; {{count}} items */
	driveSortByDateRunning_one: "Sorting {{count}} item into subdirectories of {{destination}}",
	/** Activity toast — sorting a directory's ({{destination}}) files into subdirectories by date running; {{count}} items */
	driveSortByDateRunning_other: "Sorting {{count}} items into subdirectories of {{destination}}",
	/** Activity toast — sorting into subdirectories by date finished; one item named ({{name}}) */
	driveSortByDateDoneNamed: "Sorted {{name}} into a subdirectory of {{destination}}",
	/** Activity toast — sorting into subdirectories by date finished; {{count}} items */
	driveSortByDateDone_one: "Sorted {{count}} item into subdirectories of {{destination}}",
	/** Activity toast — sorting into subdirectories by date finished; {{count}} items */
	driveSortByDateDone_other: "Sorted {{count}} items into subdirectories of {{destination}}",
	/** Activity toast — sorting into subdirectories by date failed for every item; one item named ({{name}}) */
	driveSortByDateFailedNamed: "Couldn't sort {{name}} into a subdirectory of {{destination}}",
	/** Activity toast — sorting into subdirectories by date failed for every item; {{count}} items */
	driveSortByDateFailed_one: "Couldn't sort {{count}} item into subdirectories of {{destination}}",
	/** Activity toast — sorting into subdirectories by date failed for every item; {{count}} items */
	driveSortByDateFailed_other: "Couldn't sort {{count}} items into subdirectories of {{destination}}",
	/** Activity toast — sorting into subdirectories by date partly failed; {{count}} succeeded, {{failed}} failed */
	driveSortByDatePartial_one: "Sorted {{count}} item into subdirectories of {{destination}}, {{failed}} failed",
	/** Activity toast — sorting into subdirectories by date partly failed; {{count}} succeeded, {{failed}} failed */
	driveSortByDatePartial_other: "Sorted {{count}} items into subdirectories of {{destination}}, {{failed}} failed",
	/** Activity toast — adding to favorites running; one item named ({{name}}) */
	driveFavoriteRunningNamed: "Adding {{name}} to favorites",
	/** Activity toast — adding to favorites running; {{count}} items */
	driveFavoriteRunning_one: "Adding {{count}} item to favorites",
	/** Activity toast — adding to favorites running; {{count}} items */
	driveFavoriteRunning_other: "Adding {{count}} items to favorites",
	/** Activity toast — adding to favorites finished; one item named ({{name}}) */
	driveFavoriteDoneNamed: "Added {{name}} to favorites",
	/** Activity toast — adding to favorites finished; {{count}} items */
	driveFavoriteDone_one: "Added {{count}} item to favorites",
	/** Activity toast — adding to favorites finished; {{count}} items */
	driveFavoriteDone_other: "Added {{count}} items to favorites",
	/** Activity toast — adding to favorites failed for every item; one item named ({{name}}) */
	driveFavoriteFailedNamed: "Couldn't add {{name}} to favorites",
	/** Activity toast — adding to favorites failed for every item; {{count}} items */
	driveFavoriteFailed_one: "Couldn't add {{count}} item to favorites",
	/** Activity toast — adding to favorites failed for every item; {{count}} items */
	driveFavoriteFailed_other: "Couldn't add {{count}} items to favorites",
	/** Activity toast — adding to favorites partly failed; {{count}} succeeded, {{failed}} failed */
	driveFavoritePartial_one: "Added {{count}} item to favorites, {{failed}} failed",
	/** Activity toast — adding to favorites partly failed; {{count}} succeeded, {{failed}} failed */
	driveFavoritePartial_other: "Added {{count}} items to favorites, {{failed}} failed",
	/** Activity toast — removing from favorites running; one item named ({{name}}) */
	driveUnfavoriteRunningNamed: "Removing {{name}} from favorites",
	/** Activity toast — removing from favorites running; {{count}} items */
	driveUnfavoriteRunning_one: "Removing {{count}} item from favorites",
	/** Activity toast — removing from favorites running; {{count}} items */
	driveUnfavoriteRunning_other: "Removing {{count}} items from favorites",
	/** Activity toast — removing from favorites finished; one item named ({{name}}) */
	driveUnfavoriteDoneNamed: "Removed {{name}} from favorites",
	/** Activity toast — removing from favorites finished; {{count}} items */
	driveUnfavoriteDone_one: "Removed {{count}} item from favorites",
	/** Activity toast — removing from favorites finished; {{count}} items */
	driveUnfavoriteDone_other: "Removed {{count}} items from favorites",
	/** Activity toast — removing from favorites failed for every item; one item named ({{name}}) */
	driveUnfavoriteFailedNamed: "Couldn't remove {{name}} from favorites",
	/** Activity toast — removing from favorites failed for every item; {{count}} items */
	driveUnfavoriteFailed_one: "Couldn't remove {{count}} item from favorites",
	/** Activity toast — removing from favorites failed for every item; {{count}} items */
	driveUnfavoriteFailed_other: "Couldn't remove {{count}} items from favorites",
	/** Activity toast — removing from favorites partly failed; {{count}} succeeded, {{failed}} failed */
	driveUnfavoritePartial_one: "Removed {{count}} item from favorites, {{failed}} failed",
	/** Activity toast — removing from favorites partly failed; {{count}} succeeded, {{failed}} failed */
	driveUnfavoritePartial_other: "Removed {{count}} items from favorites, {{failed}} failed",
	/** Activity toast — progress text while a directory's items are shared with a contact; {{done}} shared so far of {{count}} (the directory itself counted) */
	driveShareItemsProgress_one: "Sharing {{done}} of {{count}} item",
	/** Activity toast — progress text while a directory's items are shared with a contact; {{done}} shared so far of {{count}} (the directory itself counted) */
	driveShareItemsProgress_other: "Sharing {{done}} of {{count}} items",
	/** Activity toast — sharing with contacts ({{recipients}}: the one contact's name, or driveShareRecipients) running; one item named ({{name}}) */
	driveShareRunningNamed: "Sharing {{name}} with {{recipients}}",
	/** Activity toast — sharing with contacts ({{recipients}}: the one contact's name, or driveShareRecipients) running; {{count}} items */
	driveShareRunning_one: "Sharing {{count}} item with {{recipients}}",
	/** Activity toast — sharing with contacts ({{recipients}}: the one contact's name, or driveShareRecipients) running; {{count}} items */
	driveShareRunning_other: "Sharing {{count}} items with {{recipients}}",
	/** Activity toast — sharing with contacts ({{recipients}}: the one contact's name, or driveShareRecipients) finished; one item named ({{name}}) */
	driveShareDoneNamed: "Shared {{name}} with {{recipients}}",
	/** Activity toast — sharing with contacts ({{recipients}}: the one contact's name, or driveShareRecipients) finished; {{count}} items */
	driveShareDone_one: "Shared {{count}} item with {{recipients}}",
	/** Activity toast — sharing with contacts ({{recipients}}: the one contact's name, or driveShareRecipients) finished; {{count}} items */
	driveShareDone_other: "Shared {{count}} items with {{recipients}}",
	/** Activity toast — sharing with contacts ({{recipients}}: the one contact's name, or driveShareRecipients) failed for every item; one item named ({{name}}) */
	driveShareFailedNamed: "Couldn't share {{name}} with {{recipients}}",
	/** Activity toast — sharing with contacts ({{recipients}}: the one contact's name, or driveShareRecipients) failed for every item; {{count}} items */
	driveShareFailed_one: "Couldn't share {{count}} item with {{recipients}}",
	/** Activity toast — sharing with contacts ({{recipients}}: the one contact's name, or driveShareRecipients) failed for every item; {{count}} items */
	driveShareFailed_other: "Couldn't share {{count}} items with {{recipients}}",
	/** Activity toast — sharing with contacts ({{recipients}}: the one contact's name, or driveShareRecipients) partly failed; {{count}} succeeded, {{failed}} failed */
	driveSharePartial_one: "Shared {{count}} item with {{recipients}}, {{failed}} failed",
	/** Activity toast — sharing with contacts ({{recipients}}: the one contact's name, or driveShareRecipients) partly failed; {{count}} succeeded, {{failed}} failed */
	driveSharePartial_other: "Shared {{count}} items with {{recipients}}, {{failed}} failed",
	/** Activity toast — who a share goes to when it is several contacts; {{count}} contacts */
	driveShareRecipients_one: "{{count}} contact",
	/** Activity toast — who a share goes to when it is several contacts; {{count}} contacts */
	driveShareRecipients_other: "{{count}} contacts",
	/** Activity toast — deleting file versions (an item is a version, named by its date) running; one item named ({{name}}) */
	driveDeleteVersionsRunningNamed: "Deleting the version from {{name}}",
	/** Activity toast — deleting file versions (an item is a version, named by its date) running; {{count}} items */
	driveDeleteVersionsRunning_one: "Deleting {{count}} version",
	/** Activity toast — deleting file versions (an item is a version, named by its date) running; {{count}} items */
	driveDeleteVersionsRunning_other: "Deleting {{count}} versions",
	/** Activity toast — deleting file versions (an item is a version, named by its date) finished; one item named ({{name}}) */
	driveDeleteVersionsDoneNamed: "Deleted the version from {{name}}",
	/** Activity toast — deleting file versions (an item is a version, named by its date) finished; {{count}} items */
	driveDeleteVersionsDone_one: "Deleted {{count}} version",
	/** Activity toast — deleting file versions (an item is a version, named by its date) finished; {{count}} items */
	driveDeleteVersionsDone_other: "Deleted {{count}} versions",
	/** Activity toast — deleting file versions (an item is a version, named by its date) failed for every item; one item named ({{name}}) */
	driveDeleteVersionsFailedNamed: "Couldn't delete the version from {{name}}",
	/** Activity toast — deleting file versions (an item is a version, named by its date) failed for every item; {{count}} items */
	driveDeleteVersionsFailed_one: "Couldn't delete {{count}} version",
	/** Activity toast — deleting file versions (an item is a version, named by its date) failed for every item; {{count}} items */
	driveDeleteVersionsFailed_other: "Couldn't delete {{count}} versions",
	/** Activity toast — deleting file versions (an item is a version, named by its date) partly failed; {{count}} succeeded, {{failed}} failed */
	driveDeleteVersionsPartial_one: "Deleted {{count}} version, {{failed}} failed",
	/** Activity toast — deleting file versions (an item is a version, named by its date) partly failed; {{count}} succeeded, {{failed}} failed */
	driveDeleteVersionsPartial_other: "Deleted {{count}} versions, {{failed}} failed",

	// ── Drag-out (desktop) ───────────────────────────────────────────────────
	/** Toast — drive items dragged out of the window are past what a drag can copy (size); its action is driveDragOutDownloadTo */
	driveDragOutTooLarge: "Too large to drag out. Use Download to… instead.",
	/** Toast — drive items dragged out of the window are past what a drag can copy (item count); its action is driveDragOutDownloadTo */
	driveDragOutTooMany: "Too many items to drag out. Use Download to… instead.",
	/** Toast — a dragged-out item's path would be past Windows' path length limit */
	driveDragOutPathTooLong: "A path is too long for Windows.",
	/** Toast — drive items dragged out of the window while offline */
	driveDragOutOffline: "You're offline.",
	/** Toast — dragging drive items out of the window failed or the app cannot do it now (signed out, the native part missing) */
	driveDragOutUnavailable: "Dragging out isn't available right now.",
	/** Toast — drive items were released outside the window before the app finished preparing them for the drag */
	driveDragOutPreparing: "Still preparing…",
	/** Toast action — downloads the dragged items into a directory the user picks instead */
	driveDragOutDownloadTo: "Download to…",

	// ── Name conflicts (upload, move) ────────────────────────────────────────
	/** Name conflict dialog — title when one uploaded or moved item clashes; {{name}} = the item's name, {{destination}} = the directory it goes into */
	driveConflictTitleSingle: "“{{name}}” already exists in {{destination}}",
	/** Name conflict dialog — title when several items clash; {{count}} = clashing items, {{destination}} = the directory they go into */
	driveConflictTitle_one: "{{count}} item already exists in {{destination}}",
	/** Name conflict dialog — title when several items clash; {{count}} = clashing items, {{destination}} = the directory they go into */
	driveConflictTitle_other: "{{count}} items already exist in {{destination}}",
	/** Name conflict dialog — the clash being decided when there are several; {{name}} = its name, {{position}} of {{count}} */
	driveConflictItem: "“{{name}}” ({{position}} of {{count}})",
	/** Name conflict dialog — what holds the name: a file */
	driveConflictExistingFile: "A file with this name is already there.",
	/** Name conflict dialog — what holds the name: a directory */
	driveConflictExistingDirectory: "A directory with this name is already there.",
	/** Name conflict dialog — button: the item becomes the existing file's new version */
	driveConflictReplace: "Replace",
	/** Name conflict dialog — what Replace does while the account keeps file versions */
	driveConflictReplaceVersioned: "Replace keeps the existing file as a previous version in Versions.",
	/** Name conflict dialog — what Replace does while file versioning is off in the account settings */
	driveConflictReplaceUnversioned: "Replace overwrites the existing file. File versioning is off, so no previous version is kept.",
	/** Name conflict dialog — button: an uploaded directory's contents go into the existing directory */
	driveConflictMerge: "Merge",
	/** Name conflict dialog — what Merge does */
	driveConflictMergeHint: "Merge adds its contents to the existing directory.",
	/** Name conflict dialog — label of the choice for files a merged directory already holds */
	driveConflictNestedLabel: "Files that already exist inside",
	/** Name conflict dialog — nested choice: those files get a new version */
	driveConflictNestedReplace: "Replace them",
	/** Name conflict dialog — nested choice: those files are not uploaded */
	driveConflictNestedSkip: "Skip them",
	/** Name conflict dialog — nested choice: those files are uploaded under a numbered name, "name (1).ext" */
	driveConflictNestedKeepBoth: "Keep both",
	/** Name conflict dialog — button: the item is written under a numbered name, "name (1).ext" */
	driveConflictKeepBoth: "Keep both",
	/** Name conflict dialog — button: the item is left out */
	driveConflictSkip: "Skip",
	/** Name conflict dialog — checkbox: the choice made applies to every remaining clash; {{count}} = remaining clashes */
	driveConflictApplyToAll_one: "Do this for the {{count}} remaining conflict",
	/** Name conflict dialog — checkbox: the choice made applies to every remaining clash; {{count}} = remaining clashes */
	driveConflictApplyToAll_other: "Do this for all {{count}} remaining conflicts",

	// ── Name field checks (rename, new directory) ───────────────────────────
	/** Rename and New directory dialogs — the name is used by another file there */
	driveNameTakenByFile: "A file with this name already exists here.",
	/** Rename and New directory dialogs — the name is used by another directory there */
	driveNameTakenByDirectory: "A directory with this name already exists here.",
	/** Rename dialog — soft warning when the new name changes a file's extension; {{from}} and {{to}} = old and new extension, e.g. ".txt" (empty shown as "none") */
	driveRenameExtensionChange: "This changes the file type from {{from}} to {{to}}. The file may not open the same way.",
	/** Rename dialog — how a missing extension is named in driveRenameExtensionChange */
	driveRenameExtensionNone: "none",
	// ── Offline section (desktop app) ───────────────────────────────────────
	/** Sidebar entry and Offline section title — files and directories kept on this device for offline use (desktop app) */
	driveOffline: "Offline",
	/** Offline section — empty state title when nothing is kept on this device */
	driveOfflineEmpty: "Nothing is available offline yet",
	/** Offline section — empty state hint naming the menu action that keeps an item on this device */
	driveOfflineEmptyHint: "Choose Make available offline on a file or directory to keep a copy on this device.",
	/** Offline section header — button re-checking every offline item against the cloud now */
	driveOfflineSyncNow: "Sync now",
	/** Offline section — status cell button and row menu item downloading a failed offline item again */
	driveOfflineRetry: "Retry",
	/** Offline section — column header: the item's name */
	driveOfflineColumnName: "Name",
	/** Offline section — column header: bytes kept on this device */
	driveOfflineColumnSize: "Size",
	/** Offline section — column header: a directory's files kept on this device out of its files */
	driveOfflineColumnFiles: "Files",
	/** Offline section — column header: whether the item is up to date, downloading or failed */
	driveOfflineColumnStatus: "Status",
	/** Offline section — status: the item's copy on this device is current */
	driveOfflineStatusReady: "Up to date",
	/** Offline section — status: the item's copy is being downloaded to this device */
	driveOfflineStatusDownloading: "Downloading",
	/** Offline section — line under the list; {{size}} = bytes kept, formatted; {{count}} = items listed; singular */
	driveOfflineTotal_one: "Total {{size}} · {{count}} item",
	/** Offline section — line under the list; {{size}} = bytes kept, formatted; {{count}} = items listed; plural */
	driveOfflineTotal_other: "Total {{size}} · {{count}} items",
	/** Offline section — Files cell of a directory; {{stored}} = files kept on this device, {{total}} = its files */
	driveOfflineFilesStored: "{{stored}} / {{total}}",
	/** Offline section — empty state of an offline directory with no children */
	driveOfflineDirectoryEmpty: "This directory is empty",
	/** Drive search while offline — heading over the offline items the search found that its other results leave out */
	driveOfflineSearchSection: "Also available offline",
	/** Toast after Make available offline on a Shared by me item that was deleted meanwhile; {{count}} = such items; singular */
	driveOfflineMarkGone_one: "{{count}} item is no longer in your drive",
	/** Toast after Make available offline on Shared by me items that were deleted meanwhile; {{count}} = such items; plural */
	driveOfflineMarkGone_other: "{{count}} items are no longer in your drive",
	/** Sidebar Offline entry — screen-reader text of the badge counting failed offline items; {{count}} = failed items; singular */
	driveOfflineFailedCount_one: "{{count}} failed",
	/** Sidebar Offline entry — screen-reader text of the badge counting failed offline items; {{count}} = failed items; plural */
	driveOfflineFailedCount_other: "{{count}} failed",
	...driveDownloadAs
} as const
