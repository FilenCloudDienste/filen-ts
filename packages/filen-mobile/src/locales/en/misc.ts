// Miscellaneous cross-cutting UI vocabulary for root-layout background components and the
// rich-text editor toolbar:
//   - accountReminders.tsx  (master-keys export reminder, storage-exceeded notice)
//   - biometric.tsx         (biometric / passcode unlock overlay)
//   - cannotDecryptScreen.tsx (decryption-failure body copy)
//   - offlineBanner.tsx     (offline / back-online indicator)
//   - textEditor/richText/toolbar.tsx (link editor prompts + format menu labels)
//   - features/notes/components/content/checklist (checklist note editor)
//   - features/audio/components/passedOverNotice.tsx (tracks the player could not play)
// Shared keys (cancel, close, open, edit, remove, later, ok) live in common.ts and must not be
// redefined here.
export const misc = {
	// ── Account reminders (accountReminders.tsx) ──────────────────────────────
	/** Reminder dialog title prompting the user to export (back up) their master keys */
	master_keys_reminder_title: "Back up your master keys",
	/** Reminder dialog message explaining why exporting master keys matters; shown when the user has never exported them */
	master_keys_reminder_message:
		"Your master keys are the only way to recover your data if you forget your password. Export and store them somewhere safe.",
	/** Reminder dialog confirm button that opens the security screen to export master keys now */
	export_now: "Export now",
	/** Dialog title shown when the account has used more storage than its plan allows */
	storage_exceeded_title: "Storage limit reached",
	/** Dialog message shown when storage is over the limit; tells the user to free up space or upgrade */
	storage_exceeded_message: "You've reached your storage limit. Delete some files or upgrade your plan to keep uploading.",

	// ── Biometric / passcode unlock overlay (biometric.tsx) ────────────────────────
	/** Biometric prompt title and lock-overlay heading: asks the user to authenticate */
	authenticate: "Authenticate",
	/** Biometric system-prompt description explaining why authentication is required */
	authenticate_to_access_app: "Authenticate to access the app",
	/** Lock-overlay subtitle prompting the user to unlock to continue using the app */
	unlock_to_continue: "Unlock to continue",
	/** Action / fallback button label that switches from biometrics to passcode entry */
	use_pin: "Use passcode",
	/** Passcode prompt title */
	pin_code: "Passcode",
	/** Passcode prompt message asking for the app passcode the user chose for Filen (same term as fallback_password in security.ts), not the device's own passcode */
	enter_pin: "Enter your app passcode",
	/** Error toast shown after an incorrect passcode is entered */
	invalid_pin: "Incorrect passcode",
	/** Lock-overlay heading shown while the app is temporarily locked after failed attempts */
	app_locked: "App locked",
	/** Lock-overlay subtitle explaining the temporary lock is due to too many failed attempts */
	too_many_failed_attempts: "Too many failed attempts. Please try again shortly.",

	// ── Offline banner (offlineBanner.tsx) ────────────────────────────────────
	/** Global banner text shown while the device has no internet connection */
	youre_offline: "You're offline",
	/** Global banner text shown briefly after the connection is restored */
	back_online: "Back online",
	/** Short floating-bar status: the device is online, but the server's security certificate failed verification (e.g. a network intercepting traffic) */
	connection_unverified: "Connection not verified",

	// ── Cannot-decrypt screen (cannotDecryptScreen.tsx) ───────────────────────
	/** Explanatory body shown under a "could not decrypt" placeholder, telling the user the item couldn't be decrypted on this device */
	cannot_decrypt_body: "This item could not be decrypted. It may have been created with a different account or key.",

	// ── Rich-text editor: link prompts (textEditor/richText/toolbar.tsx) ──────
	/** Dialog title for editing the URL of an existing link */
	edit_link: "Edit link",
	/** Dialog title for inserting a new link */
	insert_link: "Insert link",
	/** Dialog message for the link editor, asking the user to enter a web address */
	enter_url: "Enter a URL",
	/** Confirm button for the insert-link dialog */
	insert: "Insert",

	// ── Rich-text editor: format menu labels (textEditor/richText/toolbar.tsx) ─
	/** Header-style menu item that removes heading formatting (back to normal paragraph text) */
	normal: "Normal",
	/** List-style menu item: numbered / ordered list */
	ordered_list: "Numbered list",
	/** List-style menu item: bulleted list */
	bullet_list: "Bulleted list",
	/** List-style menu item: checklist (tappable checkboxes) */
	checklist: "Checklist",
	/** Screen reader name of the toolbar button that makes the selected line a heading */
	format_heading: "Heading",
	/** Screen reader name of the heading button while the caret is in a heading. {{level}} is its level, 1 to 6 */
	format_heading_level: "Heading {{level}}",
	/** Screen reader name of the bold toolbar button */
	format_bold: "Bold",
	/** Screen reader name of the italic toolbar button */
	format_italic: "Italic",
	/** Screen reader name of the underline toolbar button */
	format_underline: "Underline",
	/** Screen reader name of the toolbar button that formats lines as a block of code */
	format_code_block: "Code block",
	/** Screen reader name of the toolbar button that adds or changes a web link */
	format_link: "Link",
	/** Screen reader name of the toolbar button that formats lines as a quotation */
	format_quote: "Quote",
	/** Screen reader name of the toolbar button that chooses a list style (numbered, bulleted or checklist) */
	format_list: "List",

	// ── Checklist note editor (features/notes/components/content/checklist) ───
	/** Screen reader name of the checkbox of a checklist item that has no text yet */
	checklist_toggle_item: "Toggle item",
	/** Screen reader name of the floating checkmark button above the keyboard, which closes the keyboard */
	hide_keyboard: "Hide keyboard",

	// ── Root-layout setup-failure screen (routes/_layout.tsx) ─────────────────
	/** Title shown when app initialization fails on launch */
	setup_failed_title: "Could not start the app",
	/** Body explaining the setup failure and inviting a retry */
	setup_failed_description: "Something went wrong while starting the app. Please try again.",
	/** Button label that retries app setup after a failure */
	try_again: "Try again",

	// ── Home screen shortcuts (features/homeScreen, Android) ──────────────────
	/** Menu action on a note, chat or directory: pins a shortcut to it on the Android home screen */
	add_to_home_screen: "Add to home screen",
	/** Error shown when the phone's launcher could not add the shortcut */
	add_to_home_screen_failed: "Couldn't add this to your home screen",
	/** Generic name of a home screen shortcut to a note, shown in place of the note's title for privacy */
	home_screen_note: "Note",
	/** Generic name of a home screen shortcut to a chat, shown in place of the chat's name for privacy */
	home_screen_chat: "Chat",
	/** Error shown when a home screen shortcut's note, chat or directory was deleted or can no longer be accessed */
	home_screen_item_gone: "This item is no longer available",
	/** Toast shown when a home screen shortcut was tapped while a file or settings screen has unsaved edits, which it would have to close */
	home_screen_unsaved_edits: "Save or discard your changes to open the shortcut",
	/** Error shown when a home screen shortcut's item is not on the device and the device is offline */
	home_screen_item_offline: "Connect to the internet to open this item",

	// ── Audio player notice (features/audio/components/passedOverNotice.tsx) ──
	/** Toast: the player skipped one track the device can't play; {{name}} is its file name */
	audio_track_skipped: "Skipped {{name}}. This device can't play it.",
	/** Toast: the player skipped several tracks the device can't play; {{count}} is how many */
	audio_tracks_skipped_one: "Skipped {{count}} track. This device can't play it.",
	/** Plural form of audio_tracks_skipped_one */
	audio_tracks_skipped_other: "Skipped {{count}} tracks. This device can't play them.",
	/** Toast: playback stopped at a track the device can't play; {{name}} is its file name */
	audio_track_unplayable: "This device can't play {{name}}.",
	/** Toast: playback stopped because the device can't play the last {{count}} tracks */
	audio_tracks_unplayable_one: "This device can't play {{count}} track.",
	/** Plural form of audio_tracks_unplayable_one */
	audio_tracks_unplayable_other: "This device can't play {{count}} tracks."
} as const
