// Drive feature vocabulary covering:
//   src/components/drive/index.tsx (sort menu, bulk actions, header titles, empty states, upload actions)
//   src/components/drive/item/menu.tsx (per-item context menu actions and confirmation dialogs)
//   src/components/driveSelectToolbar.tsx (move/select destination toolbar)
//   src/routes/driveItemInfo/index.tsx (item information sheet metadata labels)
//   src/routes/changeDirectoryColor/index.tsx (directory color picker screen)
//   src/routes/tabs/_layout.tsx (bottom tab labels)
//   src/routes/offline/_layout.tsx (offline sync indicator)
//
// Shared keys (cancel, create, rename, move, share, download, upload, import, export, copy,
// remove, delete, trash, restore, favorite, unfavorite, open, info, settings, select, deselect,
// select_all, deselect_all, selected_one, selected_other, delete_selected, type, file, directory,
// no_permissions_enable_manually, disable, enable) live in common.ts — never redefine them here.
//
// "Filen" is a brand name and must NOT be translated. The literal string "Filen" in
// copyToMediaStore `parentFolder` is intentionally left as a code constant, not a key.
//
// Sort keys also live here because buildSortMenuButton is defined in
// drive/components/headerMenuBuilders.ts (the sort.ts file currently covers
// notes-grouping labels only).
export const drive = {
	// ── Public-link password prompts (src/lib/drive.ts openLinkedDirectory / openLinkedFile) ──
	// password_required lives in common.ts.
	/** Public-link password prompt — dialog message asking for a protected directory link's password */
	enter_public_link_directory_password: "Enter the password for this directory link",
	/** Public-link password prompt — dialog message asking for a protected file link's password */
	enter_public_link_file_password: "Enter the password for this file link",

	// ── Sort menu (buildSortMenuButton in drive/components/headerMenuBuilders.ts) ──
	/** Sort menu top-level button title */
	sort_by: "Sort by",
	/** Sort submenu group: sort by name */
	sort_name: "Name",
	/** Sort option: sort by name A → Z */
	sort_name_asc: "Name (A–Z)",
	/** Sort option: sort by name Z → A */
	sort_name_desc: "Name (Z–A)",
	/** Sort submenu group: sort by file size */
	sort_size: "Size",
	/** Sort option: sort by size smallest first */
	sort_size_asc: "Size (small first)",
	/** Sort option: sort by size largest first */
	sort_size_desc: "Size (large first)",
	/** Sort submenu group: sort by item type / MIME */
	sort_type: "Type",
	/** Sort option: sort by type A → Z */
	sort_type_asc: "Type (A–Z)",
	/** Sort option: sort by type Z → A */
	sort_type_desc: "Type (Z–A)",
	/** Sort submenu group: sort by last-modified date */
	sort_modified: "Modified",
	/** Sort option: sort by modified date oldest first */
	sort_modified_asc: "Modified (oldest first)",
	/** Sort option: sort by modified date newest first */
	sort_modified_desc: "Modified (newest first)",
	/** Sort submenu group: sort by upload date */
	sort_uploaded: "Uploaded",
	/** Sort option: sort by upload date oldest first */
	sort_uploaded_asc: "Uploaded (oldest first)",
	/** Sort option: sort by upload date newest first */
	sort_uploaded_desc: "Uploaded (newest first)",
	/** Sort submenu group: sort by creation date */
	sort_created: "Created",
	/** Sort option: sort by creation date oldest first */
	sort_created_asc: "Created (oldest first)",
	/** Sort option: sort by creation date newest first */
	sort_created_desc: "Created (newest first)",

	// ── View menu (buildViewModeMenuButton in drive/components/headerMenuBuilders.ts) ──
	// Note: the top-level "View" title reuses the generic `view` key from common.ts.
	/** View submenu option: list layout */
	view_list: "List",
	/** View submenu option: grid layout */
	view_grid: "Grid",

	// ── Header / navigation section titles ────────────────────────────────────
	/** Header title for the root drive view and breadcrumb fallback */
	drive: "Drive",
	/** Header title for the offline files view */
	offline: "Offline",
	/** Header title for the shared-with-me view */
	shared_with_me: "Shared with you",
	/** Header title for the shared-with-others view */
	shared_with_others: "Shared with others",
	/** Header title for the public links view */
	links: "Links",
	/** Header title for the favorites view */
	favorites: "Favorites",
	/** Header title for the linked (public link directory) view */
	linked: "Linked",
	/** Header title for the recents view */
	recents: "Recents",

	// ── Header search bar ─────────────────────────────────────────────────────
	/** Search bar placeholder in the drive header */
	search_drive: "Search",
	/** Search bar placeholder inside a directory: the search covers only it and its subdirectories. {{name}} = the directory name */
	search_in_directory: "Search in {{name}}",
	/** Empty-state subtitle under no_results for a search scoped to a directory. {{name}} = the directory name */
	search_no_results_in_directory: "Nothing in {{name}} or its subdirectories matches. Search from Drive to look everywhere.",
	/** Empty-state title when the cache-backed search can't run (worker wedged / cache unavailable / root removed) */
	search_unavailable: "Search unavailable",
	/** Empty-state subtitle under search_unavailable. Names no action: pull to refresh is off in this state */
	search_unavailable_description: "Couldn't search right now. Try again later.",
	/** Footer shown when the match count exceeds the result cap; {{shown}} and {{total}} are counts */
	search_results_truncated: "Showing the first {{shown}} of {{total}} matches (alphabetical). Refine your search to narrow it down.",
	/** Footer shown instead of search_results_truncated once more matches exist than the search counts exactly; {{shown}} and {{total}} are counts, {{total}} the count it stopped past */
	search_results_truncated_more_than:
		"Showing the first {{shown}} of more than {{total}} matches (alphabetical). Refine your search to narrow it down.",
	/** Empty-state title when every item in a directory listing was withheld by the hide-hidden-items preference */
	all_items_hidden: "All items are hidden",
	/** Empty-state subtitle under all_items_hidden. {{setting}} = the toggle's own label, {{path}} = where it lives — both interpolated from their real keys so translations stay in step */
	all_items_hidden_description: "Everything here is a hidden item. Turn off {{setting}} under {{path}} to show them.",
	/** Empty-state title when a search DID match, but every match was withheld by the hide-hidden-items preference */
	all_matches_hidden: "All matches are hidden",
	/** Empty-state subtitle under all_matches_hidden. {{setting}} / {{path}} as above */
	all_matches_hidden_description: "Every match here is hidden. Turn off {{setting}} under {{path}} to show them.",
	/** Empty-state subtitle under all_matches_hidden when the match set was ALSO capped by the search window, so a narrower term genuinely helps. {{setting}} / {{path}} as above */
	all_matches_hidden_truncated_description:
		"Every match loaded so far is hidden. There are more matches than the search can load at once — try a more specific term, or turn off {{setting}} under {{path}}.",
	/** Toast after creating a directory or file whose name makes it hidden while the preference is on. {{setting}} = the toggle's own label */
	created_item_is_hidden: "Created, but it won't be listed while {{setting}} is on.",
	/** Toast after renaming an item to a name that makes it hidden while the preference is on. {{setting}} = the toggle's own label */
	renamed_item_is_hidden: "Renamed, but it won't be listed while {{setting}} is on.",
	/** Footer line under a listing where the hide-hidden-items preference withheld some (not all) rows. {{count}} = how many, {{setting}} = the toggle's label, {{path}} = where it lives */
	hidden_items_not_shown_one: "{{count}} hidden item is not shown. Turn off {{setting}} under {{path}} to show it.",
	/** Plural form of hidden_items_not_shown */
	hidden_items_not_shown_other: "{{count}} hidden items are not shown. Turn off {{setting}} under {{path}} to show them.",
	/** Empty-state title while the search has no matches yet but is still streaming the subtree in (resync converging) */
	no_results_yet: "No results yet",
	/** Empty-state subtitle under no_results_yet — conveys the search is still working, not finished */
	still_searching_description: "Still searching your drive…",

	// ── Picker-mode header titles (drive/index.tsx headerTitle switch) ────────
	/** Picker header: select the destination directory for a move operation */
	select_destination: "Select destination",
	/** Picker header: choose a single item (any type) */
	select_item: "Select item",
	/** Picker header: choose multiple items (any type) */
	select_items: "Select items",
	/** Picker header: choose a single directory */
	select_directory: "Select directory",
	/** Picker header: choose multiple directories */
	select_directories: "Select directories",
	/** Picker header: choose a single file */
	select_file: "Select file",
	/** Picker header: choose multiple files */
	select_files: "Select files",

	// ── Upload sub-menu actions ────────────────────────────────────────────────
	/** Upload sub-menu group button title */
	upload_files: "Upload files",
	/** Upload sub-menu item: pick photos or videos from the device library */
	upload_photos_or_videos: "Upload photos or videos",
	// take_photo_or_video lives in common.ts.
	/** Upload sub-menu item: scan a physical document using the device camera */
	scan_document: "Scan document",
	/** Upload sub-menu item: create a new empty text file */
	create_text_file: "Create text file",
	/** Success toast after an upload batch (all succeeded). {{count}} = files uploaded */
	upload_complete_one: "Uploaded {{count}} file",
	/** Success toast after an upload batch (all succeeded, plural) */
	upload_complete_other: "Uploaded {{count}} files",
	/** Toast after an upload batch where some uploads failed. {{count}} = succeeded, {{failed}} = failed */
	upload_complete_with_failures_one: "Uploaded {{count}} file, {{failed}} failed",
	/** Toast after an upload batch where some uploads failed (plural) */
	upload_complete_with_failures_other: "Uploaded {{count}} files, {{failed}} failed",

	// ── Create directory prompt ────────────────────────────────────────────────
	/** Create-directory dialog title and menu button label */
	create_directory: "Create directory",
	/** Create-directory dialog message */
	enter_directory_name: "Enter a name for the new directory",

	// ── Create text file prompt ────────────────────────────────────────────────
	/** Create-text-file dialog message */
	enter_text_file_name: "Enter a name for the new text file",

	/** Error shown when the name typed for a new file is already taken by a file or directory in that directory */
	name_already_taken: "A file or directory with this name already exists here.",

	// ── Name conflicts (moving or uploading onto taken names) ─────────────────
	/** Name conflict prompt — title when one uploaded or moved item clashes; {{name}} = its name, {{destination}} = the directory it goes into */
	name_conflict_title: "“{{name}}” already exists in {{destination}}",
	/** Name conflict prompt — title when several items clash; {{count}} = clashing items, {{destination}} = the directory they go into */
	name_conflicts_title_one: "{{count}} item already exists in {{destination}}",
	/** Name conflict prompt — title when several items clash (plural) */
	name_conflicts_title_other: "{{count}} items already exist in {{destination}}",
	/** Name conflict prompt — button: the item becomes the existing file's new version */
	name_conflict_replace: "Replace",
	/** Name conflict prompt — button: the item is written under a numbered name, "name (1).ext" */
	name_conflict_keep_both: "Keep both",
	/** Name conflict prompt — button: the item is left out */
	name_conflict_skip: "Skip",
	/** Name conflict prompt — what Replace does while the account keeps file versions */
	name_conflict_replace_versioned: "Replace keeps the existing file as a previous version in its version history.",
	/** Name conflict prompt — what Replace does while file versioning is off in the account settings */
	name_conflict_replace_unversioned: "Replace overwrites the existing file. File versioning is off, so no previous version is kept.",
	/** Name conflict prompt — several items clash and Replace is not possible for all of them (directories) */
	name_conflict_replace_partly: "Items that can't replace a file, such as directories, are kept under a new name.",

	// ── Camera and scan files that did not upload (drive/driveUpload.ts) ──────
	/** Prompt title after photos, videos or scans made in the app did not upload; {{count}} = files */
	captures_not_uploaded_title_one: "{{count}} file was not uploaded",
	/** Prompt title after photos, videos or scans made in the app did not upload (plural) */
	captures_not_uploaded_title_other: "{{count}} files were not uploaded",
	/** Prompt message after photos, videos or scans made in the app did not upload: the files exist nowhere else */
	captures_not_uploaded_message: "You took these photos, videos or scans in Filen. They are only stored in the app until you decide.",
	/** Button of that prompt: upload the files again */
	captures_retry: "Retry",
	/** Button of that prompt: save the files to the device's photo library */
	captures_save_to_device: "Save to device",
	/** Button of that prompt: delete the files */
	captures_discard: "Discard",
	/** Toast after the files were saved to the device's photo library */
	captures_saved_to_device: "Saved to device",

	// ── Scanned document filename base (drive/index.tsx) ─────────────────────
	// The component appends an ISO-8601 timestamp and ".jpg" to form the final filename.
	// Translators: keep it filename-safe (no slashes, colons, or special characters).
	/** Base name for a scanned document file — a timestamp is appended to make it unique */
	scanned_document_name: "Scanned document",

	// ── Transfers / sync menu actions ─────────────────────────────────────────
	/** Menu button that triggers an immediate offline-cache sync */
	sync_now: "Sync now",
	/** Disabled menu button / offline indicator shown while syncing is in progress */
	syncing: "Syncing…",

	// ── Offline sync errors (features/offline screens/syncErrors.tsx + offline listing) ──
	/** Header title of the offline sync errors screen */
	offline_sync_errors: "Sync errors",
	/** Pressable list-header row on the offline root listing that opens the sync errors screen. {{count}} = number of sync errors */
	offline_sync_errors_count_one: "{{count}} sync error",
	/** Pressable list-header row on the offline root listing that opens the sync errors screen. {{count}} = number of sync errors */
	offline_sync_errors_count_other: "{{count}} sync errors",
	/** Empty state of the sync errors screen when the last sync pass produced no errors */
	no_offline_sync_errors: "No sync errors",
	/** Empty-state subtitle on the offline sync-errors screen when no errors are listed. Must not claim that everything is synced: the list also empties before a retry has run */
	no_offline_sync_errors_description: "Problems with syncing offline files will appear here.",
	/** Per-row indicator on the offline listing for an item whose last sync attempt failed */
	offline_sync_failed: "Sync failed",
	/** Sync error kind label: downloading the file's content failed */
	offline_sync_error_kind_download: "Download",
	/** Sync error kind label: listing the directory's contents failed */
	offline_sync_error_kind_listing: "Listing",
	/** Sync error kind label: verifying the stored file's integrity failed */
	offline_sync_error_kind_verify: "Verification",
	/** Sync error kind label: storing the file to the offline cache failed */
	offline_sync_error_kind_store: "Storage",

	// ── Bulk-selection actions (drive/index.tsx Header) ───────────────────────
	// restore_selected, favorite_selected, unfavorite_selected, download_selected,
	// make_available_offline_selected and trash_selected live in common.ts.
	/** Bulk action: permanently delete all selected items */
	delete_selected_permanently: "Delete selected permanently",
	/** Bulk action: move all selected items to a new location */
	move_selected: "Move selected",
	/** Bulk action: stop sharing all selected outgoing-share items */
	stop_sharing_selected: "Stop sharing selected",
	/** Bulk action: remove all selected incoming-share items. Names the view exactly as shared_with_me titles it */
	remove_share_selected: "Remove from Shared with you",
	/** Bulk action: disable public link for all selected items */
	disable_public_link_selected: "Disable public link for selected",

	// ── Bulk confirmation dialogs ─────────────────────────────────────────────
	/** Confirmation body for bulk restore */
	are_you_sure_restore_selected: "Are you sure you want to restore the selected items?",
	/** Confirmation body for bulk permanent delete */
	are_you_sure_delete_selected_permanently: "Are you sure you want to permanently delete the selected items? This cannot be undone.",
	/** Confirmation body for bulk trash (drive and photos) */
	are_you_sure_trash_selected: "Are you sure you want to move the selected items to the trash? You can restore them later.",
	/** Confirmation body for bulk stop-sharing */
	are_you_sure_stop_sharing_selected: "Are you sure you want to stop sharing the selected items?",
	/** Confirmation body for bulk remove-share. Names the view exactly as shared_with_me titles it */
	are_you_sure_remove_share_selected: "Are you sure you want to remove the selected items from Shared with you?",
	/** Confirmation body for bulk disable-public-link */
	are_you_sure_disable_public_link_selected: "Are you sure you want to disable the public link for the selected items?",
	/** Confirmation body for bulk remove-offline */
	confirm_remove_offline_selected: "Are you sure you want to remove the selected items from offline storage?",
	/** Remove-from-offline action: menu item, confirmation title and confirm button (single and bulk) */
	remove_offline: "Remove from offline",

	// ── Empty trash actions / confirmation ────────────────────────────────────
	/** Menu button and dialog title: permanently delete every item in the trash */
	empty_trash: "Empty trash",
	/** Confirmation body for emptying the trash */
	are_you_sure_empty_trash: "Are you sure you want to permanently delete everything in the trash? This cannot be undone.",
	/** Confirm button for the empty-trash dialog */
	empty: "Empty",

	// ── Empty-state titles (ListEmpty component) ──────────────────────────────
	/** Empty state when the trash contains no items */
	trash_is_empty: "Trash is empty",
	/** Empty state when the user has no favorited items */
	no_favorites: "No favorites",
	/** Empty state when there are no recent items */
	no_recents: "No recents",
	/** Empty state when no items have been shared with the user */
	no_shared_in_items: "Nothing shared with you",
	/** Empty state when the user has not shared any items */
	no_shared_out_items: "Nothing shared with others",
	/** Empty state when the user has no public links */
	no_links: "No links",
	/** Empty state when no items are available offline */
	no_offline_items: "No offline items",
	/** Empty state for a directory that contains no items */
	folder_is_empty: "This directory is empty",
	/** Empty-state subtitle for an empty directory (ListEmpty) */
	folder_is_empty_description: "Upload files or create a directory to fill it.",
	/** Empty-state subtitle for the trash view */
	trash_is_empty_description: "Items you move to the trash will appear here.",
	/** Empty-state subtitle for the favorites view */
	no_favorites_description: "Items you mark as favorites will appear here.",
	/** Empty-state subtitle for the recents view, which lists recently uploaded files, not opened ones */
	no_recents_description: "Files you upload will appear here.",
	/** Empty-state subtitle for the shared-with-you view */
	no_shared_in_items_description: "Items others share with you will appear here.",
	/** Empty-state subtitle for the shared-with-others view */
	no_shared_out_items_description: "Items you share will appear here.",
	/** Empty-state subtitle for the public-links view */
	no_links_description: "Public links you create will appear here.",
	/** Empty-state subtitle for the offline-files view */
	no_offline_items_description: "Files you make available offline will appear here.",
	/** Error-state title shown when a directory listing fails to load */
	could_not_load_directory: "Couldn't load this directory",
	/** Error-state title shown when the photos tab fails to load */
	could_not_load_photos: "Couldn't load your photos",
	/** Error-state title shown when a file's earlier versions fail to load */
	could_not_load_file_versions: "Couldn't load file versions",

	// ── Per-item context menu actions (drive/item/menu.tsx) ───────────────────
	/** Per-item context menu (search results): navigate to the directory that holds this item */
	open_containing_directory: "Open containing directory",
	/** Per-item context menu, files of an unrecognised type only: view the file's content as plain text (read-only) */
	open_as_text: "Open as text",
	/** Per-item context menu: download item to the device filesystem */
	download_to_device: "Download to device",
	/** Menu action (single and bulk, drive/photos/notes): make the item(s) available when offline */
	make_available_offline: "Make available offline",
	/** Menu action (single and bulk): save image or video items to the device photo library */
	save_to_photos: "Save to photos",
	/** Per-item context menu (Android): download the file, then open it in a third-party app via the native chooser (read-only) */
	open_with: "Open with…",
	/** Error shown when no installed app can open the file's type */
	no_app_to_open_file: "No app available to open this file type",
	/** Per-item context menu sub-item: create a shareable public link */
	share_public_link: "Share public link",
	/** Menu action (single and bulk): share with another Filen user */
	share_filen_user: "Share with Filen user",
	/** Remove an item someone shared with the current user: menu item, confirmation title and confirm button */
	remove_share: "Remove share",
	/** Stop sharing an item the current user owns: menu item, confirmation title and confirm button */
	stop_sharing: "Stop sharing",
	/** Per-item context menu: disable the public link for this item */
	disable_public_link: "Disable public link",
	/** Per-item context menu (links screen): open the public-link screen to edit the link's settings */
	edit_public_link: "Edit public link",
	/** Per-item context menu (links screen): copy the public link URL to the clipboard */
	copy_link: "Copy link",
	/** Copy submenu (item and bulk menus): mark the items to be moved by a later paste */
	cut: "Cut",
	/** Copy submenu (item and bulk menus): pick a directory and copy the items into it */
	copy_to: "Copy to…",
	/** Header, empty-state and directory-row menus: paste the one item on the drive clipboard here */
	paste: "Paste",
	/** Header and empty-state menus: paste the items on the drive clipboard here (singular) */
	paste_items_one: "Paste {{count}} item",
	/** Header and empty-state menus: paste the items on the drive clipboard here (plural) */
	paste_items_other: "Paste {{count}} items",
	/** Directory-row menu: paste the drive clipboard into this directory */
	paste_into: "Paste into",
	/** Header and empty-state menus: empty the drive clipboard */
	clear_clipboard: "Clear clipboard",
	/** Accessibility label of the drive header's "…" menu button */
	more_actions: "More actions",
	/** Public-link views (header, rows, linked file, preview): copy the link's item into the user's own drive */
	save_to_cloud_drive: "Save to Cloud Drive",
	/** Public-link views, selection menu: copy the selected items into the user's own drive */
	save_selected_to_cloud_drive: "Save selected to Cloud Drive",
	/** Per-item context menu: view file version history */
	versions: "Versions",
	/** Per-item context menu: change the directory icon color */
	color: "Color",
	/** Per-item context menu: permanently delete the item (trash view only) */
	delete_permanently: "Delete permanently",

	// rename and enter_new_name (the rename prompt) live in common.ts.

	// ── Per-item confirmation dialogs ─────────────────────────────────────────
	/** Confirmation body for permanently deleting a single item */
	confirm_delete_permanently: "Are you sure you want to permanently delete this item? This cannot be undone.",
	/** Confirmation dialog title for trashing a single item */
	trash_item: "Trash",
	/** Confirmation body for trashing a single item */
	confirm_trash: "Are you sure you want to move this item to the trash? You can restore it later.",
	/** Confirmation body for removing a single item from offline storage */
	confirm_remove_offline: "Are you sure you want to remove this item from offline storage?",
	/** Confirmation body for removing a single incoming share */
	confirm_remove_share: "Are you sure you want to remove this share?",
	/** Confirmation body for stopping outgoing share of a single item */
	confirm_stop_sharing: "Are you sure you want to stop sharing this item?",
	/** Confirmation dialog title and button for disabling a public link */
	confirm_disable_public_link: "Are you sure you want to disable the public link for this item?",

	// ── Root .filen confirmation (dotFilenGuard.ts) ───────────────────────────
	// ".filen" and {{name}} (always ".filen") name a directory and are never translated.
	/** Typed-confirmation title before trashing the root .filen directory; {{name}} = ".filen" */
	dot_filen_trash_title: "Trash the {{name}} directory?",
	/** Typed-confirmation title before permanently deleting the root .filen directory; {{name}} = ".filen" */
	dot_filen_delete_title: "Delete the {{name}} directory permanently?",
	/** Typed-confirmation title before moving the root .filen directory; {{name}} = ".filen" */
	dot_filen_move_title: "Move the {{name}} directory?",
	/** Typed-confirmation title before renaming the root .filen directory; {{name}} = ".filen" */
	dot_filen_rename_title: "Rename the {{name}} directory?",
	/** Typed-confirmation title before trashing several selected items, .filen among them (the body says so) */
	dot_filen_trash_title_selection: "Trash these items?",
	/** Typed-confirmation title before permanently deleting several selected items, .filen among them (the body says so) */
	dot_filen_delete_title_selection: "Delete these items permanently?",
	/** Typed-confirmation title before moving several selected items, .filen among them (the body says so) */
	dot_filen_move_title_selection: "Move these items?",
	/** Typed-confirmation body when .filen is the only item; ends with the instruction to type its name into the field below; {{name}} = ".filen" */
	dot_filen_message: "{{name}} holds the settings Filen syncs between your devices (videos, playlists, office…).\n\nType {{name}} to confirm:",
	/** Typed-confirmation body when .filen is one of several selected items; {{name}} = ".filen" */
	dot_filen_message_selection:
		"Your selection includes {{name}}, which holds the settings Filen syncs between your devices (videos, playlists, office…). Proceeding includes it.\n\nType {{name}} to confirm:",
	/** Typed-confirmation destructive button, trash variant */
	dot_filen_trash_confirm: "Trash anyway",
	/** Typed-confirmation destructive button, permanent-delete variant */
	dot_filen_delete_confirm: "Delete anyway",
	/** Typed-confirmation destructive button, move variant */
	dot_filen_move_confirm: "Move anyway",
	/** Typed-confirmation destructive button, rename variant */
	dot_filen_rename_confirm: "Rename anyway",
	/** Empty-trash confirmation — extra paragraph when the trash holds the .filen directory; {{name}} = ".filen" */
	empty_trash_dot_filen_note: "{{name}} is in the trash; emptying it deletes your synced settings.",
	/** Toast when the typed text did not match .filen, so nothing happened; {{name}} = ".filen" */
	dot_filen_confirm_mismatch: "That didn't match {{name}}, so nothing was changed.",

	// ── DriveSelectToolbar (driveSelectToolbar.tsx) ───────────────────────────
	/** Confirm button in the move toolbar: moves selected items into the current directory */
	move_here: "Move here",
	/** Destination picker confirm button for a copy: copy the chosen items into the directory being shown */
	copy_here: "Copy here",
	/** Select toolbar confirm button shown when a root directory is selected with no item selected */
	select_root: "Select this directory",
	/** Select toolbar confirm button: select {{count}} items (singular) */
	select_n_items_one: "Select {{count}} item",
	/** Select toolbar confirm button: select {{count}} items (plural) */
	select_n_items_other: "Select {{count}} items",

	// ── Drive item info sheet (driveItemInfo/index.tsx) ───────────────────────
	/** Info-sheet section heading */
	information: "Information",
	/** Info-sheet row label: MIME type of the file */
	mime: "MIME type",
	/** Info-sheet row label: how the file can be previewed in the app */
	preview_type: "Preview type",
	/** Info-sheet row label: size on disk */
	size: "Size",
	/** Info-sheet row label: number of files inside a directory */
	files: "Files",
	/** Info-sheet row label: number of sub-directories inside a directory */
	directories: "Directories",
	/** Info-sheet row label: creation date */
	created: "Created",
	/** Info-sheet row label: last-modified date */
	modified: "Modified",
	/** Info-sheet row label: upload date */
	uploaded: "Uploaded",
	/** Info-sheet row label: whether the item is cached for offline use */
	offline_status: "Available offline",
	/** Header title of the item-info sheet */
	item_info: "Info",

	// ── Preview-type values in the info sheet ─────────────────────────────────
	/** Preview type label: audio file (plays in the in-app audio player) */
	preview_type_audio: "Audio",
	/** Preview type label: source code file (shown with syntax highlighting) */
	preview_type_code: "Code",
	/** Preview type label: Word document (.docx) rendered via DOCX viewer */
	preview_type_docx: "Document",
	/** Preview type label: PDF file */
	preview_type_pdf: "PDF",
	/** Preview type label: image file */
	preview_type_image: "Image",
	/** Preview type label: plain-text file */
	preview_type_text: "Text",
	/** Preview type label: video file */
	preview_type_video: "Video",
	/** Preview type label: file type not supported for in-app preview */
	preview_type_unknown: "Not previewable",

	// ── Change directory color screen (changeDirectoryColor/index.tsx) ────────
	/** Header title for the directory-color picker screen */
	change_directory_color: "Change color",

	/** Accessibility label for the custom hex color input on the directory-color picker screen */
	change_directory_color_hex_input: "Hex color code",

	// ── Download partial-failure toast (driveDownload.ts) ────────────────────
	/** Toast shown when a directory download succeeds for some files but fails for others.
	 *  {{failed}} = number of files that failed, {{total}} = total files attempted */
	download_partial_failure: "{{failed}} of {{total}} files could not be saved to Downloads",
	/** Error shown when a directory download-to-device resolved but the SDK reported per-entry
	 *  failures — the saved directory is missing {{count}} file (singular) */
	download_missing_files_one: "Downloaded with {{count}} missing file",
	/** Error shown when a directory download-to-device resolved but the SDK reported per-entry
	 *  failures — the saved directory is missing {{count}} files (plural) */
	download_missing_files_other: "Downloaded with {{count}} missing files",
	/** Error shown when a directory download-to-device stopped because the phone or tablet has no free space left;
	 *  the files downloaded before that are kept */
	download_device_storage_full: "Your device's storage is full. Only part of the directory was downloaded.",

	// ── Bottom tab labels (routes/tabs/_layout.tsx) ───────────────────────────
	/** Bottom tab label and start-screen option for the drive (files) tab */
	tab_drive: "Drive",
	/** Bottom tab label and start-screen option for the photos tab */
	tab_photos: "Photos",
	/** Bottom tab label and start-screen option for the notes tab */
	tab_notes: "Notes",
	/** Bottom tab label and start-screen option for the chats tab */
	tab_chats: "Chats",
	/** Bottom tab label and start-screen option for the more (settings) tab */
	tab_more: "More"
} as const
