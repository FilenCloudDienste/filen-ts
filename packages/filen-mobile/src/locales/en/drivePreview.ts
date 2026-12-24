// Drive preview feature vocabulary — the full-screen gallery (images/video/audio/text/pdf/docx),
// the floating-bar audio slot, and the public-link / file-versions / linked-file modal routes.
// Components: src/components/drivePreview/{gallery,galleryItem,header,previewAudio,previewPdf,previewText}.tsx,
// src/components/floatingBar/audioSlot.tsx, src/routes/{publicLink,fileVersions,linkedFile}/index.tsx.
//
// Shared keys (cancel, ok, save, edit, password, select, deselect, select_all, deselect_all,
// delete, restore, delete_selected, selected_one/_other, file, directory, enabled,
// open_external_link, open_external_link_message, open_trust, cannot_open_link) live in common.ts
// and must NOT be redefined here.
export const drivePreview = {
	// ── Gallery (gallery.tsx / galleryItem.tsx) ───────────────────────────────
	/** Gallery empty state shown when there is nothing to preview */
	no_preview: "No preview available",
	/** Gallery item state — the file can't be shown because the device is offline and it isn't cached locally */
	unavailable_offline: "This file is not available offline",
	/** Title of the alert shown when leaving the editable text/code preview or a settings screen with unsaved changes */
	unsaved_changes: "Unsaved changes",
	/** Body of the unsaved-changes alert (text/code preview); the buttons are Save / Discard / Cancel */
	unsaved_changes_message: "You have unsaved changes to this file. Save them before leaving?",
	// unknown_artist lives in media.ts.

	// ── Gallery header (header.tsx) — external-link menu ───────────────────────
	/** Header menu action for an external (non-Filen) preview item: open the linked URL in the browser */
	open_link: "Open link",

	// ── PDF preview (previewPdf.tsx) ───────────────────────────────────────────
	// password_required lives in common.ts.
	/** Password prompt message asking the user to type the password of a protected PDF or public link */
	enter_the_password: "Enter password",
	/** Error toast shown when a PDF file is corrupt or not a valid document */
	invalid_pdf: "This PDF could not be opened",
	/** Error toast shown when a PDF file could not be loaded from disk */
	unable_to_load_pdf: "Unable to load this PDF",
	/** Button shown after the user dismissed the password prompt — re-opens the prompt to enter the PDF password */
	enter_pdf_password: "Enter password",
	/** Password prompt message shown on a second attempt, after the previously entered PDF password was rejected */
	incorrect_pdf_password: "Incorrect password. Try again",
	/** Error state body shown when a PDF is larger than the viewer will open */
	pdf_too_large: "This PDF is too large to preview",
	/** Error state body shown when this device's system WebView is too old to render PDFs */
	pdf_preview_unsupported: "PDFs can't be previewed on this device",

	// ── Text / code preview (previewText.tsx) ──────────────────────────────────
	/** Error state body shown when a text file is larger than the editor will open */
	text_file_too_large: "This file is too large to preview",
	/** Error toast shown when saving a text file whose encoding (e.g. Windows-1252) can't store a typed character. {{char}} is the character, {{line}} its line number; the file is not saved and the edits stay in the editor */
	text_file_character_not_supported: "This file's text encoding can't store “{{char}}” (line {{line}}). Remove it and save again.",
	/** Shown instead of the text editor when the system stopped it before the unsaved edits were saved */
	text_file_edits_lost: "The editor stopped unexpectedly and your unsaved changes were lost. Open the file again to continue.",

	// ── Word document preview (previewDocx.tsx) ────────────────────────────────
	/** Error state body shown when a Word document is larger than the viewer will open */
	document_too_large: "This document is too large to preview",
	/** Error state body shown when a file with a .docx extension is not a Word document */
	invalid_document: "This document could not be opened",

	// ── Shared preview error states (previewText.tsx / previewDocx.tsx / previewPdf.tsx) ──────
	/** Error state body shown when a file preview failed to load */
	preview_load_failed: "Could not load this file",
	/** Shown instead of the text editor when a file with a text extension contains binary data */
	preview_not_text: "This file is not a text file and can't be displayed",
	/** Button label to retry a failed file preview load */
	retry: "Retry",

	// ── Text preview (previewText.tsx) ─────────────────────────────────────────
	/** Placeholder shown in the text editor when the previewed file is empty */
	placeholder: "Empty",

	// ── Floating-bar audio slot (audioSlot.tsx) ────────────────────────────────
	// unknown_title and not_playing live in media.ts.

	// ── Public link route (publicLink/index.tsx) ───────────────────────────────
	/** Public-link screen header title */
	public_link: "Public link",
	/** Public-link metadata row label: when the link expires */
	expiration: "Expiration",
	/** Public-link toggle label: whether recipients are allowed to download the shared item */
	downloadable: "Downloadable",
	/** Public-link empty state title shown when no public link exists yet for this item */
	public_link_disabled: "No public link",
	/** Public-link empty state subtitle describing what enabling a public link does */
	public_link_description: "Create a link to share this item with anyone",
	/** Button that creates / turns on a public link for the item */
	enable_public_link: "Enable public link",
	/** Empty state title shown when public links require a paid plan the user doesn't have */
	feature_requires_subscription: "This feature requires a subscription",
	/** Empty state subtitle explaining that public links are a paid feature */
	feature_requires_subscription_public_links_description: "Upgrade your account to share items with public links",
	/** Public-link expiration option: the link never expires */
	never: "Never",
	// one_hour lives in common.ts.
	/** Public-link expiration option: 6 hours from now */
	six_hours: "6 hours",
	/** Public-link expiration option: 1 day from now */
	one_day: "1 day",
	/** Public-link expiration option: 3 days from now */
	three_days: "3 days",
	/** Public-link expiration option: 1 week from now */
	one_week: "1 week",
	/** Public-link expiration option: 2 weeks from now */
	two_weeks: "2 weeks",
	/** Public-link expiration option: 30 days from now */
	thirty_days: "30 days",
	/** Error shown when the public link could not be built for sharing */
	public_link_generate_failed: "Could not create the public link. Please try again.",
	/** Error shown when saving public-link settings finds the link was disabled on another device; nothing was saved */
	public_link_gone_elsewhere: "This link was disabled on another device, so your changes were not saved.",
	/** Error shown when saving public-link settings finds the link was replaced by a new one on another device; the screen now shows the new link */
	public_link_replaced_elsewhere:
		"This link was replaced on another device, so your changes were not saved. Its current settings are shown.",

	// ── File versions route (fileVersions/index.tsx) ───────────────────────────
	/** File-versions screen header title (the history of past versions of a file) */
	file_versions: "File versions",
	/** File-versions empty state shown when the file has no previous versions */
	no_file_versions: "No file versions",
	/** Confirmation dialog title shown before restoring a single past file version */
	restore_version: "Restore version",
	/** Confirmation dialog message shown before restoring a single past file version */
	restore_version_confirmation: "Are you sure you want to restore this version?",
	/** Confirmation dialog title shown before deleting a single past file version */
	delete_version: "Delete version",
	/** Confirmation dialog message shown before deleting a single past file version */
	delete_version_confirmation: "Are you sure you want to delete this version?",
	/** Confirmation dialog message shown before deleting every selected file version */
	delete_selected_versions_confirmation: "Are you sure you want to delete the selected versions?",
	// delete_all lives in common.ts.
	/** Confirmation dialog title shown before deleting every past version of the file */
	delete_all_versions: "Delete all versions",
	/** Confirmation dialog message shown before deleting every past version of the file */
	delete_all_versions_confirmation: "Are you sure you want to delete all versions of this file?",

	// ── Empty-state subtitles (ListEmpty descriptions) ────────────────────────
	/** Gallery — empty-state subtitle when there is nothing to preview */
	no_preview_description: "There's nothing here to preview.",
	/** File versions — empty-state subtitle when the file has no previous versions */
	no_file_versions_description: "Older versions of this file will appear here as you change it.",
	/** Public link — error-state title shown when the link status could not be loaded */
	could_not_load_link: "Couldn't load this link",

	// ── Changes made elsewhere (useRemoteRevisions.ts) ──────────────────────────
	/** Remote-change alert — title, shown while an open text/code/PDF file has unsaved edits and a newer version of it is saved elsewhere (another device, the web app, or a version restore) */
	remote_change_title: "This file changed elsewhere",
	/** Remote-change alert — message; {{name}} is the file name */
	remote_change_message: "A newer version of {{name}} was saved while you were editing it. What should happen to your unsaved changes?",
	/** Remote-change alert — keeps editing the unsaved changes; saving them then makes them the newest version. Also what dismissing the alert does */
	remote_change_keep_mine: "Keep mine",
	/** Remote-change alert — discards the unsaved changes and shows the newer version */
	remote_change_load_theirs: "Load theirs",
	/** Remote-change alert — writes the unsaved changes to a new file next to this one, then shows the newer version */
	remote_change_save_copy: "Save mine as copy",
	/** Name of the file the unsaved changes are written to; {{base}} is the original name without its extension, {{ext}} the extension with its dot (may be empty), {{date}} the current date and time */
	remote_change_copy_name: "{{base}} (conflicted copy {{date}}){{ext}}",
	/** Toast after the unsaved changes were written to a new file; {{name}} is its name */
	remote_change_saved_as_new: "Saved your changes as {{name}}.",
	/** Toast when the open file, with no unsaved edits, now shows a newer version saved elsewhere */
	remote_change_updated: "Updated with changes saved elsewhere.",
	/** Toast when a save from this device landed right after a version saved elsewhere, which it replaced */
	remote_change_save_replaced:
		"Your save replaced changes saved elsewhere moments before. With file versioning on, they're in the file's version history.",
	/** Alert title when a save from this device landed right after a version saved elsewhere, which it replaced (its message is remote_change_save_replaced) */
	remote_change_save_replaced_title: "Your save replaced newer changes",
	/** Alert title when this device's save could not go into the file it was editing, which changed elsewhere while it uploaded */
	remote_change_saved_elsewhere_title: "Your changes were saved elsewhere",
	/** Alert message: another file replaced the one being saved while the save uploaded, so the save became a version of that file; {{name}} is the file name */
	remote_change_saved_over_replacement:
		"While you saved, another file replaced {{name}}. Your changes are now the newest version of that file. With file versioning on, what it held before is in its version history.",
	/** Alert message: the file being saved was trashed or deleted elsewhere while the save uploaded, so the save made a new file; {{name}} is the file name */
	remote_change_saved_after_deletion:
		"{{name}} was deleted elsewhere while you saved, so your changes were saved as a new file named {{name}}.",
	/** Alert message: the file being saved was moved to another directory elsewhere while the save uploaded, so the save made a new file where it was; {{name}} is the file name */
	remote_change_saved_after_move:
		"{{name}} was moved to another directory while you saved, so your changes were saved as a new file named {{name}} in the directory it was in.",
	/** Alert message: the file being saved changed elsewhere in some way this device did not learn while the save uploaded; {{name}} is the file name */
	remote_change_saved_as_other_file:
		"{{name}} changed elsewhere while you saved. Your changes are now the newest version of the file named {{name}}.",
	/** Remote-deletion alert — title, shown while an open file has unsaved edits and it is trashed or deleted elsewhere */
	remote_deleted_title: "This file was deleted elsewhere",
	/** Remote-deletion alert — message; {{name}} is the file name */
	remote_deleted_message: "{{name}} was moved to the trash or deleted while you were editing it. Your changes are still here.",
	/** Error banner when a save did not happen because the file kept changing elsewhere while it was checked */
	remote_change_save_not_checked: "The file kept changing elsewhere, so it wasn't saved. Try again.",
	/** Remote-replacement alert — title, shown while an open file has unsaved edits and another file replaces it under its name elsewhere */
	remote_replaced_title: "This file was replaced elsewhere",
	/** Remote-replacement alert — message; {{name}} is the file name */
	remote_replaced_message:
		"Another file replaced {{name}} while you were editing it. Your changes are still here; saving them makes them the newest version of that file.",
	/** Remote-deletion alert — writes the unsaved changes to a new file in the same directory */
	remote_deleted_save_new: "Save as new file",
	/** Remote-deletion alert — discards the unsaved changes and closes the file */
	remote_deleted_discard: "Discard my changes"
} as const
