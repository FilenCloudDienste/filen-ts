// Notes feature vocabulary — the notes list/tags views (src/components/notes/**) and the
// note/tag detail routes (src/routes/note/[uuid].tsx, noteHistory, noteParticipants, noteTags).
// Truly-shared keys (cancel, create, delete, trash, restore, archive, pin/unpin,
// favorite/unfavorite, leave, rename, export, participants, history, view, select/deselect,
// select_all/deselect_all, remove, save, add, type, the `selected` plural pair, …) live in
// common.ts and must NOT be redefined here.
//
// NOTE-TYPE KEYS: a note's type is rendered two ways — from a static submenu and from a
// dynamic `Record<typeString, key>` lookup. The five canonical type keys below are the single
// source of truth for both paths. The runtime once produced two divergent labels for the same
// type ("rich"→richtext-dynamic vs "richtext"-static, "md"→markdown-dynamic vs
// "markdown"-static); both now resolve to ONE key (note_type_richtext / note_type_markdown)
// via the map in each call site, so the label is identical regardless of path.
export const notes = {
	// ── List / view titles ────────────────────────────────────────────────────
	/** Notes tab — list header title (the notes list) */
	notes: "Notes",
	/** Notes tab — list header title while showing the tags view */
	tags: "Tags",
	untagged: "Untagged",
	/** Empty-state message shown when the user has no notes */
	no_notes: "No notes",
	/** Empty-state message shown when the user has no tags */
	no_tags: "No tags",
	/** Search bar placeholder while browsing the notes list */
	search_notes: "Search notes",
	/** Search bar placeholder while browsing the tags list */
	search_tags: "Search tags",
	/** Menu action that toggles between the notes view and the tags view */
	view_mode: "View",
	/** View-mode submenu entry: show the flat list of notes */
	notes_view: "Notes",
	/** View-mode submenu entry: show notes grouped by tag */
	tags_view: "Tags",
	/** View-mode submenu entry, and list title: show only the notes kept on this device */
	offline_view: "Offline",
	/** View-mode submenu entry, and list title: show only the notes shared with someone — in either direction */
	shared_view: "Shared",

	// ── Note-type labels (canonical — used by both static and dynamic paths) ──
	/** Note type: plain text */
	note_type_text: "Text",
	/** Note type: checklist (to-do list) */
	note_type_checklist: "Checklist",
	/** Note type: code (syntax-highlighted) */
	note_type_code: "Code",
	/** Note type: Markdown */
	note_type_markdown: "Markdown",
	/** Note type: rich text (formatted) */
	note_type_richtext: "Rich text",

	// ── Create / import notes ─────────────────────────────────────────────────
	/** Menu action: copy the note's text content to the clipboard */
	copy_content: "Copy content",
	/** Menu action / dialog title: create a new note */
	create_note: "Create note",
	/** Input dialog message asking for the new note's name */
	enter_note_name: "Enter a name for the note",
	/** Menu action / dialog title: import a note from a text file */
	import_note: "Import note",
	/** Editor placeholder shown in an empty note body */
	note_editor_placeholder: "Start writing…",
	/** Checklist editor — header menu toggle that hides completed (checked) items from view (client-side only, never edits the note) */
	hide_completed_items: "Hide completed items",
	/** Error toast when the picked file to import could not be found */
	import_file_not_found: "File not found",
	/** Error toast when the picked file to import is missing or empty */
	import_file_not_found_or_empty: "File not found or empty",
	/** Error toast when the text of the picked file is longer than a note can hold */
	import_file_too_large: "This file is too large to import as a note",

	// ── Per-note destructive / state confirmations ────────────────────────────
	/** Confirmation dialog title before trashing a single note */
	trash_note: "Trash note",
	/** Confirmation dialog message before trashing a single note */
	are_you_sure_trash_note: "Are you sure you want to move this note to the trash? You can restore it later.",
	/** Confirmation dialog title before permanently deleting a single note */
	delete_note: "Delete note",
	/** Confirmation dialog message before permanently deleting a single note */
	are_you_sure_delete_note: "Are you sure you want to permanently delete this note? This cannot be undone.",
	/** Confirmation dialog title before leaving a shared note */
	leave_note: "Leave note",
	/** Confirmation dialog message before leaving a shared note */
	are_you_sure_leave_note: "Are you sure you want to leave this note?",
	/** Input dialog title when renaming a note */
	rename_note: "Rename note",
	// enter_new_name lives in common.ts.

	// ── Remote-edit reload prompt (note/content) ──────────────────────────────
	/** Remote-change alert title, shown while the open note is being edited and a newer version of it is saved elsewhere (another participant, or this account on another device); the buttons are Save mine as copy / Load theirs / Keep mine */
	note_edited: "This note changed elsewhere",
	/** Remote-change alert message for the open note */
	note_edited_message: "A newer version of this note was saved while you were editing it. What should happen to your changes?",
	/** Title of the note the local changes are written to by the remote-change alert's "Save mine as copy"; {{title}} is the note's title, {{date}} the current date and time */
	note_conflict_copy_title: "{{title}} (conflicted copy {{date}})",
	/** Toast after the local changes were written to a new note; {{title}} is its title */
	note_saved_as_copy: "Saved your changes as “{{title}}”.",
	/** Confirm button that reloads the note's content from the server */
	reload: "Reload",

	// ── In-flight content sync (note/content + sync) ──────────────────────────
	/** Toast after a queued local edit was synced OVER newer remote changes — the buried version stays in the note's history. {{name}} is the note title */
	note_overwrote_newer_remote_changes: "\"{{name}}\" had newer changes — the previous version is in the note's history",
	/** Error banner when the server kept rejecting a queued edit and the app gave up on it — the edit is lost once it is off the screen. Shows wherever the user is, also when the note is not open. {{name}} is the note title */
	note_edit_not_synced: "Your latest changes to \"{{name}}\" couldn't be saved. If you still see them in the note, copy them now.",
	/** Error banner when a typed edit could not be persisted to device storage (it survives in memory only until synced) */
	note_edit_not_saved_to_device: "Your edit could not be saved on this device. Keep the app open until it has synced.",
	/** Shown in place of the editor when a note's content isn't cached and can't be fetched offline — read-only so an empty seed can't overwrite the real note */
	note_content_unavailable_offline: "This note's content isn't available offline. Connect to the internet to load it.",

	// ── Offline availability (note/menu + note row) ───────────────────────────
	/** Notes-list badge, and the toast confirming a note was marked from inside the editor (where no badge is visible) */
	note_available_offline: "Available offline",
	/** Error banner when marking a note available offline is attempted without a connection — its content has to be fetched first */
	note_offline_requires_connection: "Connect to the internet to make this note available offline.",
	/** Error banner when a note can't be kept offline because its content could not be decrypted */
	note_offline_content_undecryptable: "This note's content could not be decrypted, so it can't be kept on this device.",
	/** Confirmation dialog message before removing every selected note from offline storage */
	confirm_remove_notes_offline_selected: "Are you sure you want to remove the selected notes from offline storage? They stay in your account.",
	/** Error banner when removing a note from offline storage failed — it stays marked so it can be retried */
	note_offline_remove_failed: "Couldn't remove this note from offline storage. It's still available offline — try again.",

	// ── Bulk note actions (multi-select toolbar) ──────────────────────────────
	/** Bulk action: pin every selected note */
	pin_selected: "Pin selected",
	/** Bulk action: unpin every selected note */
	unpin_selected: "Unpin selected",
	// favorite_selected and unfavorite_selected live in common.ts.
	/** Bulk action: change the type of every selected note */
	type_change_selected: "Change type of selection",
	/** Bulk action: add or remove tags across every selected note */
	bulk_tag_selected: "Tag selection",
	/** Bulk action: duplicate every selected note */
	duplicate_selected: "Duplicate selected",
	/** Bulk action: export every selected note */
	export_selected: "Export selected",
	/** Bulk action: archive every selected note */
	archive_selected: "Archive selected",
	// restore_selected and trash_selected live in common.ts.
	/** Bulk action: leave every selected shared note */
	leave_selected: "Leave selected",
	/** Confirmation dialog message before trashing every selected note */
	are_you_sure_trash_selected_notes: "Are you sure you want to move the selected notes to the trash? You can restore them later.",
	/** Confirmation dialog message before permanently deleting every selected note */
	are_you_sure_delete_selected_notes: "Are you sure you want to permanently delete the selected notes? This cannot be undone.",
	/** Confirmation dialog message before leaving every selected shared note */
	are_you_sure_leave_selected_notes: "Are you sure you want to leave the selected notes?",

	// ── Tags: create / rename / favorite / delete ─────────────────────────────
	/** Menu action / dialog title: create a new tag */
	create_tag: "Create tag",
	/** Input dialog message asking for the new tag's name */
	enter_tag_name: "Enter a name for the tag",
	/** Menu action / dialog title: rename a tag */
	rename_tag: "Rename tag",
	/** Input dialog title when creating a tag */
	new_tag_name: "New tag name",
	/** Confirmation dialog title before deleting a single tag */
	delete_tag: "Delete tag",
	/** Confirmation dialog message before deleting a single tag */
	are_you_sure_delete_tag: "Are you sure you want to delete this tag? It will be removed from all notes.",
	/** Confirmation dialog title before deleting every selected tag */
	delete_all_tags_title: "Delete tags",
	/** Confirmation dialog message before deleting every selected tag */
	delete_all_tags_confirmation: "Are you sure you want to delete the selected tags? They will be removed from all notes.",
	/** Tag row subtitle (exactly one note): {{count}} is the note count, {{date}} the last-edited date */
	tag_notes_count_and_date_one: "{{count}} note, {{date}}",
	/** Tag row subtitle (plural): {{count}} is the note count, {{date}} the last-edited date */
	tag_notes_count_and_date_other: "{{count}} notes, {{date}}",

	// ── Note tags screen (add/remove tags to one or many notes) ───────────────
	/** Tags screen — error-state message when the tags query fails after retries */
	note_tags_error: "Couldn't load tags",
	/** Tags screen — header title when tagging a single note */
	note_tags: "Tags",
	/** Tags screen — header title when tagging multiple selected notes */
	note_tags_selected: "Tag selected notes",
	/** Tag toggle: remove this tag from the single open note */
	remove_tag: "Remove tag",
	/** Tag toggle: remove this tag from every selected note */
	remove_tag_from_selected: "Remove from selected",
	/** Tag toggle: add this tag to the notes that don't yet carry it */
	add_tag_to_remaining: "Add to remaining",
	/** Tag toggle: add this tag to the single open note */
	add_tag: "Add tag",
	/** Tag toggle: add this tag to every selected note */
	add_tag_to_selected: "Add to selected",

	// ── Note history ──────────────────────────────────────────────────────────
	/** History screen — header title (a note's version history) */
	note_history: "Note history",
	/** History screen — error-state message when the history query fails after retries */
	note_history_error: "Couldn't load history",
	/** History screen — empty-state message when a note has no past versions */
	no_note_history: "No history",
	/** History row — fallback text when a version has no content preview */
	no_preview_history: "No preview",
	/** Confirmation dialog title before restoring the open note to a past version */
	restore_note: "Restore note",
	/** Confirmation dialog message before restoring a note to a past version (editor and history list) */
	are_you_sure_restore_note: "Are you sure you want to restore the note to this version?",
	/** Confirmation dialog title before restoring a selected history version */
	restore_history: "Restore version",

	// ── Note participants ─────────────────────────────────────────────────────
	/** Participants screen — header title (a note's collaborators) */
	note_participants: "Participants",
	/** Participants screen — empty-state message when a note has no other participants */
	no_note_participants: "No participants",
	/** Participant menu: open the read/write permission submenu */
	permissions: "Permissions",
	/** Permission option: read-only access */
	permission_read: "Read",
	/** Permission option: read & write access */
	permission_write: "Write",
	/** Editor header chip + notes-list badge — a note shared to you without write access (view only) */
	note_view_only: "View only",
	// remove_participant and remove_selected live in common.ts.
	/** Confirmation dialog message before removing a single participant from a note */
	remove_participant_confirmation_note: "Are you sure you want to remove this participant from the note?",
	/** Confirmation dialog message before removing every selected participant from a note */
	remove_selected_participants_confirmation_note: "Are you sure you want to remove the selected participants from the note?",

	// ── Empty-state subtitles (ListEmpty descriptions) ────────────────────────
	/** Notes list — empty-state subtitle when no notes exist yet */
	no_notes_description: "Create a note to get started.",
	/** Offline view — empty-state title when the user has not kept any note on the device */
	no_offline_notes: "No offline notes",
	/** Offline view — empty-state subtitle explaining how a note gets here */
	no_offline_notes_description: "Notes you make available offline stay readable without a connection, and appear here.",
	/** Shared view — empty-state title when no note has anyone else on it */
	no_shared_notes: "No shared notes",
	/** Shared view — empty-state subtitle explaining how a note gets here */
	no_shared_notes_description: "Notes you share with others, and notes others share with you, appear here.",
	/** Tags — empty-state subtitle when no tags exist yet */
	no_tags_description: "Create tags to organize your notes.",
	/** Note history — empty-state subtitle when the note has no past versions */
	no_note_history_description: "Edits you make to this note will appear here.",
	/** Note participants — empty-state subtitle when the note has no other participants */
	no_note_participants_description: "Add people to collaborate on this note.",
	/** Tags view — sort submenu group: by most recently edited note in the tag */
	sort_last_activity: "Last activity",
	/** Tags view — sort option: most recently active tags first */
	sort_last_activity_newest: "Last activity (newest)",
	/** Tags view — sort option: least recently active tags first */
	sort_last_activity_oldest: "Last activity (oldest)",
	/** Tags view — sort submenu group: by how many notes carry the tag */
	sort_note_count: "Number of notes",
	/** Tags view — sort option: tags with the most notes first */
	sort_note_count_most: "Most notes",
	/** Tags view — sort option: tags with the fewest notes first */
	sort_note_count_fewest: "Fewest notes",

	// ── Load errors ───────────────────────────────────────────────────────────
	/** Notes list — error-state title shown when the notes could not be loaded */
	could_not_load_notes: "Couldn't load your notes"
} as const
