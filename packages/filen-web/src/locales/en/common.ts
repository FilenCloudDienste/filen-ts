// English source catalog — "common" namespace: vocabulary shared across the app (boot screen, theme, icon rail,
// shared buttons and states); each feature area keeps its own namespace file beside this one.
// Flat `as const` object: i18next's default `keySeparator` ('.') and `nsSeparator` (':') stay ON
// here (unlike mobile, which disables both to run one flat namespace) — this app declares real
// namespaces, so keys must avoid literal '.' or ':' characters.
export const common = {
	/** Product name — rendered beside the logo on the boot screen and as the icon rail's accessible home label; brand, never translated */
	appName: "Filen",
	/** Boot failure screen — title shown when the app could not start */
	bootErrorTitle: "Filen could not start",
	/** Shared reload action label: boot failure screen button, /no-coi and /no-opfs page buttons, and the update toast's action */
	reload: "Reload",
	/** Dialog primitive (ui/dialog.tsx) — screen-reader label on the icon-only close button, and the text label on the optional footer close button */
	close: "Close",
	/** Generic dialog cancel button — shared by every ConfirmDialog/TypedConfirmDialog consumer (e.g. the reset page's skip-master-keys ceremony) */
	cancel: "Cancel",
	/** Generic confirm button for a "reset to defaults" ConfirmDialog (e.g. the drive appearance settings' reset-sort/reset-view actions) */
	reset: "Reset",
	/** Generic retry button for a failed data load (e.g. the security settings page's account query) — shared by any future error-state view */
	tryAgain: "Try again",
	/** Shared no-results empty state (NoResultsMessage) — title once a search or list filter matched nothing */
	searchNoResults: "No matches",
	/** Shared list filter box (ListFilterInput) — screen-reader label on the icon-only button clearing the typed filter */
	clearFilter: "Clear filter",
	/** Floating selection bar (selectionActionBar.tsx) — accessible name of the toolbar; also the docx editor's touch menu (cut, copy, paste, select all) */
	selectionActionsLabel: "Selection actions",
	/** Floating selection bar — the clear-selection button's label; also every surface's Escape command description */
	clearSelection: "Clear selection",
	/** Floating selection bar — selected row count; singular */
	selectedCount_one: "{{count}} selected",
	/** Floating selection bar — selected row count; plural */
	selectedCount_other: "{{count}} selected",
	/** Typed-confirm dialog (TypedConfirmDialog) — label on the input the user types the confirmation phrase into */
	confirmationPhrase: "Confirmation phrase",
	/** Shared in-progress announcement: the spinner primitive's default screen-reader label */
	loading: "Loading",
	/** Toast primitive — screen-reader label on the dismiss button every toast carries */
	toastDismiss: "Dismiss notification",
	/** Toast primitive — screen-reader name of the region in the corner that holds the notifications */
	toastRegion: "Notifications",
	/** Activity toast (lib/activity) — accessible name of the bar showing how far a running action is */
	activityProgress: "Progress",
	/** Activity toast — how many items of a running bulk action have finished; {{settled}} of {{total}} */
	activityProgressCount: "{{settled}} of {{total}}",
	/** Activity toast — button on a result with several failures, opening the list of what failed */
	activityDetails: "Details",
	/** Activity toast — button on a result that can be reversed (a trash, a move, a note archived), putting the items back as they were */
	undo: "Undo",
	/** Activity details dialog — line under the title, above the list of failed items and why each failed */
	activityDetailsDescription: "These items failed:",
	/** /no-coi error page — title shown when the page loaded without the required cross-origin isolation */
	noCoiTitle: "Unable to start Filen securely",
	/** /no-coi error page — body explaining the missing isolation and suggesting a reload */
	noCoiBody:
		"Your browser did not load this page with the isolation features Filen requires. Try reloading the page, or contact support if the problem continues.",
	/** /no-coi error page in the desktop app, in place of noCoiBody: the app itself served the page without isolation */
	desktopNoCoiBody: "Filen could not load with the isolation features it requires. Reload, or reinstall Filen if the problem continues.",
	/** /no-opfs error page — title shown when the browser could not provide the persistent storage Filen requires */
	noOpfsTitle: "Persistent storage is unavailable",
	/** /no-opfs error page — body explaining OPFS is required and suggesting how to fix it (enable it, use a supported browser) */
	noOpfsBody:
		"Filen needs your browser's private, persistent file storage (OPFS) to keep your data on this device. It may be disabled or blocked in a private/incognito window. Enable it, or switch to a recent version of Chrome, Edge, or Safari, then reload the page.",
	/** /no-opfs error page in the desktop app, in place of noOpfsBody: its local storage could not be opened */
	desktopNoOpfsBody:
		"Filen could not open its storage on this device. Reload, or quit and restart Filen; contact support if the problem continues.",
	/** Theme toggle — icon rail button tooltip/accessible label and the keymap action description shown in shortcut UI */
	toggleTheme: "Toggle theme",
	/** Assistant toggle — icon rail button tooltip/accessible label and the keymap action description shown in shortcut UI */
	toggleAssistant: "Assistant",
	/** Keymap action description shown in shortcut UI — opens the assistant's rewrite menu for the selected text */
	assistantTransformShortcut: "Rewrite selection with assistant",
	// Rail modules
	/** Icon rail — narrow-viewport only: opens the drawer holding the current module's sidebar (hidden at desktop widths) */
	openNavigation: "Open navigation",
	/** Drive module — icon rail tooltip/accessible label and the drive page heading */
	moduleDrive: "Cloud Drive",
	/** Notes module — icon rail tooltip/accessible label */
	moduleNotes: "Notes",
	/** Chats module — icon rail tooltip/accessible label */
	moduleChats: "Chats",
	/** Chats module — icon rail accessible label when there are unread messages (singular) */
	chatsUnreadBadge_one: "Chats, {{count}} unread message",
	/** Chats module — icon rail accessible label when there are unread messages (plural) */
	chatsUnreadBadge_other: "Chats, {{count}} unread messages",
	/** Contacts module — icon rail tooltip/accessible label */
	moduleContacts: "Contacts",
	/** Contacts module — icon rail accessible label when there are pending incoming requests (singular) */
	contactRequestsBadge_one: "Contacts, {{count}} pending request",
	/** Contacts module — icon rail accessible label when there are pending incoming requests (plural) */
	contactRequestsBadge_other: "Contacts, {{count}} pending requests",
	/** Transfers module — icon rail tooltip/accessible label */
	moduleTransfers: "Transfers",
	/** Playlists module — icon rail tooltip/accessible label, and the /playlists screen's own heading */
	modulePlaylists: "Playlists",
	/** Photos module — icon rail tooltip/accessible label, and the /photos screen's own heading once a root is chosen */
	modulePhotos: "Photos",
	/** Videos module — icon rail tooltip/accessible label, the Videos sidebar title and its screens' heading */
	moduleVideos: "Videos",
	/** Sync module (desktop app only) — icon rail tooltip/accessible label and the Sync sidebar title */
	moduleSync: "Sync",
	/** Mounts module (desktop app only) — icon rail tooltip/accessible label and the Mounts sidebar title */
	moduleMounts: "Mounts",
	/** Icon rail group holding Photos, Videos and Playlists — accessible label and the heading of its flyout */
	moduleMedia: "Media",
	/** Icon rail group holding Sync and Mounts (desktop app only) — accessible label and the heading of its flyout */
	moduleComputer: "Computer",
	/** Icon rail group — accessible label while a child module shows a status dot; {{group}} is the group name, {{status}} the child's own status label (e.g. "Sync, needs attention") */
	railGroupWithStatus: "{{group}}: {{status}}",
	// Account menu
	/** Account menu — trigger's accessible label and the dropdown's heading */
	account: "Account",
	/** Icon rail — settings item tooltip/accessible label; opens the settings page (security: change password, two-factor authentication, master-keys export, delete account) */
	settings: "Settings",
	/** Account menu — item that signs the user out; the sign-out confirm dialog reuses it as its confirm button */
	signOut: "Sign out",
	/** Icon rail — tooltip + accessible label on the storage-usage meter */
	storage: "Storage",
	/** Drive sidebar storage meter caption, settings profile header, storage breakdown and current-plan rows; {{used}} and {{total}} are pre-formatted byte sizes (e.g. "1.2 GB of 100 GB used") */
	storageUsage: "{{used}} of {{total}} used",
	/** Drive sidebar — heading of the bottom usage block (above the storage meter) */
	usage: "Usage",
	// Sharing and public-link destinations: drive sidebar items, their routes' titles and the drive
	// breadcrumb's root label
	/** Drive sidebar item and breadcrumb root — content other users shared with the user */
	driveSharedIn: "Shared with me",
	/** Drive sidebar item and breadcrumb root — content the user shared with others */
	driveSharedOut: "Shared with others",
	/** Drive sidebar item and breadcrumb root — the user's items that carry a public link */
	driveLinks: "Links",
	// Legal links: the auth screens' footer and settings → Advanced → About
	/** Link to the Terms of Service */
	legalTerms: "Terms of Service",
	/** Link to the Privacy Policy */
	legalPrivacy: "Privacy Policy",
	// Global offline indicator — a fixed, non-blocking pill mounted once at the app root so it covers
	// every route (authed shell and the unauthenticated sign-in/register/reset pages alike)
	/** Offline indicator — shown while the device has no connection or Filen does not answer */
	offline: "Offline",
	/** Offline indicator — transient confirmation shown for a few seconds after connectivity returns */
	backOnline: "Back online",
	/** Offline indicator — Filen's server certificate failed verification (an intercepting proxy or captive portal); shown instead of "Offline" */
	connectionUnverified: "Connection not verified",
	/** Disabled-control tooltip/title suffix — appended wherever a mutating action is disabled purely because the app is offline */
	offlineActionDisabled: "Unavailable while offline",
	/** Empty state title — a list or view that has nothing cached and cannot load until the connection returns */
	unavailableOffline: "Unavailable offline",
	/** Empty state description under "Unavailable offline" — fits both no connection and Filen unreachable or unverified */
	unavailableOfflineDescription: "Can't reach Filen right now.",
	// Undecryptable-item explainer — shown in place of the normal content wherever an item whose
	// metadata never decrypted can still be reached (note editor pane, drive info dialog)
	/** Cannot-decrypt explainer — heading */
	cannotDecryptTitle: "Cannot decrypt",
	/** Cannot-decrypt explainer — reason line */
	cannotDecryptBody: "This item could not be decrypted. It may have been created with a different account or key.",
	// Service worker update prompt
	/** Update toast — title raised when a new version has been installed and is waiting */
	updateReadyTitle: "Update ready",
	/** Update toast — body; the toast's action button reloads the page to apply the update */
	updateReadyBody: "A new version of Filen has been downloaded. Reload to use it.",
	/** Update toast — body shown after Reload was pressed while a download or media stream is still running; the page reloads by itself once it ends */
	updateAfterDownload: "The update will apply once the running download finishes.",

	// Relative timestamps — the shared lib/relativeTime.ts helper (note rows today; chat/events rows
	// later). Plural via i18next's own _one/_other pipeline.
	/** Relative time — a timestamp under a minute old */
	relativeJustNow: "Just now",
	/** Relative time — minutes ago; singular */
	relativeMinutesAgo_one: "{{count}} minute ago",
	/** Relative time — minutes ago; plural */
	relativeMinutesAgo_other: "{{count}} minutes ago",
	/** Relative time — hours ago; singular */
	relativeHoursAgo_one: "{{count}} hour ago",
	/** Relative time — hours ago; plural */
	relativeHoursAgo_other: "{{count}} hours ago",
	/** Relative time — days ago; singular */
	relativeDaysAgo_one: "{{count}} day ago",
	/** Relative time — days ago; plural */
	relativeDaysAgo_other: "{{count}} days ago",
	/** Relative time inside a sentence, after words such as "Updated" or "Last synced", so written as in the middle of a sentence — under a minute old */
	relativeJustNowInline: "just now",
	/** Relative time inside a sentence, after words such as "Updated" or "Last synced", so written as in the middle of a sentence — minutes ago; singular */
	relativeMinutesAgoInline_one: "{{count}} minute ago",
	/** Relative time inside a sentence, after words such as "Updated" or "Last synced", so written as in the middle of a sentence — minutes ago; plural */
	relativeMinutesAgoInline_other: "{{count}} minutes ago",
	/** Relative time inside a sentence, after words such as "Updated" or "Last synced", so written as in the middle of a sentence — hours ago; singular */
	relativeHoursAgoInline_one: "{{count}} hour ago",
	/** Relative time inside a sentence, after words such as "Updated" or "Last synced", so written as in the middle of a sentence — hours ago; plural */
	relativeHoursAgoInline_other: "{{count}} hours ago",
	/** Relative time inside a sentence, after words such as "Updated" or "Last synced", so written as in the middle of a sentence — days ago; singular */
	relativeDaysAgoInline_one: "{{count}} day ago",
	/** Relative time inside a sentence, after words such as "Updated" or "Last synced", so written as in the middle of a sentence — days ago; plural */
	relativeDaysAgoInline_other: "{{count}} days ago",

	// Not-found page — the router's global 404, also the browser tab title for any unmatched URL
	/** Not-found page — heading shown when a URL matches no route */
	notFoundTitle: "Page not found",
	/** Not-found page — body explaining the URL is wrong or the item is gone */
	notFoundBody: "This page doesn't exist, or the item it pointed to has been moved or deleted.",
	/** Not-found page — action returning the visitor to the app (or sign-in when signed out) */
	notFoundAction: "Go to Filen",

	// Command palette (features/palette) — Mod+K's searchable list of actions, places, files, notes and chats
	/** Command palette — the shortcut's name in the shortcuts list, and the dialog's accessible title */
	commandPalette: "Command palette",
	/** Command palette — placeholder and accessible name of the search box */
	commandPalettePlaceholder: "Search actions, places, files, notes and chats",
	/** Command palette — accessible name of the results list */
	commandPaletteResults: "Results",
	/** Command palette — shown when nothing matches the typed words */
	commandPaletteNoResults: "Nothing matches",
	/** Command palette — group heading: what the user picked here lately */
	commandPaletteGroupRecent: "Recent",
	/** Command palette — group heading: actions available on this screen */
	commandPaletteGroupActions: "Actions",
	/** Command palette — group heading: app sections and settings */
	commandPaletteGroupNavigation: "Go to",
	/** Command palette — group heading: directories and files from the listings already loaded */
	commandPaletteGroupFiles: "Directories and files",
	/** Command palette — group heading: notes */
	commandPaletteGroupNotes: "Notes",
	/** Command palette — group heading: chats */
	commandPaletteGroupChats: "Chats",
	/** Command palette — the last row while words are typed: hands them to Cloud Drive's own search */
	commandPaletteSearchDrive: "Search Cloud Drive for “{{query}}”",
	/** Command palette — a settings section row's detail line */
	commandPaletteSettingsDetail: "Settings",
	/** Command palette — detail line of a directory or file in Cloud Drive's root */
	commandPaletteInDriveRoot: "In Cloud Drive",
	/** Command palette — detail line of a directory or file: the directory holding it */
	commandPaletteInDirectory: "In {{name}}",

	// Keyboard shortcuts — the ? overlay and the Settings → Keyboard section render the same list
	/** Keyboard shortcuts surface — title of both the overlay and the settings card, and the account-menu entry that opens it */
	shortcutsTitle: "Keyboard shortcuts",
	/** Keyboard shortcuts surface — description under the title */
	shortcutsDescription: "Every keyboard shortcut in Filen, grouped by where it applies. Select keys to change them, or + to add more.",
	/** Keyboard shortcuts — group heading for shortcuts that work on every screen */
	shortcutsScopeGlobal: "Everywhere",
	/** Keyboard shortcuts — group heading for shortcuts that work while editing a file */
	shortcutsScopeEditor: "Editor",
	/** Keyboard shortcuts — group heading for the audio player's transport shortcuts */
	shortcutsScopeAudio: "Audio player",
	/** Keyboard shortcuts — group heading for shortcuts that work on a shared link's page (a file or directory someone shared publicly) */
	shortcutsScopePublicLinks: "Shared links",
	/** Keyboard shortcuts — group heading for the keys of the video and audio players, while one has focus */
	shortcutsScopeMedia: "Media",
	/** Keyboard shortcuts — shown instead of a key badge for a shortcut with no combo assigned */
	shortcutsUnbound: "Not set",
	/** Keyboard shortcuts — prompt shown on the row while its new combo is being recorded */
	shortcutsRecording: "Press the keys you want to use",
	/** Keyboard shortcuts — button that drops a user's override and restores the built-in combo */
	shortcutsResetToDefault: "Reset to default",
	/** Chat and note participants dialogs — title (list mode) */
	participantsDialogTitle: "Participants",
	/** Participants dialogs — owner-only button that opens the add-participants picker */
	participantsAddAction: "Add participants",
	/** Participants panels — the label on the owner's row */
	participantOwnerBadge: "Owner",
	/** Participants dialogs — the blocked-contact record moved (e.g. unblocked in another tab) between render and click */
	participantBlockStale: "This contact's block status just changed. Please try again.",
	/** Participants dialogs — remove confirm title */
	participantRemoveDialogTitle: "Remove participant?",
	/** Participants dialogs — remove confirm button (also the bulk remove confirm's) */
	participantRemoveDialogConfirm: "Remove",
	/** Participants dialogs — title in add mode */
	participantsAddDialogTitle: "Add participants",
	/** Participants dialogs — add-mode submit button */
	participantsAddSubmit: "Add",
	/** Participants dialogs — add-mode empty state when every contact is already a participant, or the account has no contacts */
	participantsAddEmpty: "No contacts available to add",

	// ── Media controls (shared by every player) ──────────────────────────────
	/** Seek slider — spoken position; {{current}} and {{total}} are clock times such as 1:05 */
	mediaTimeOf: "{{current}} of {{total}}",
	/** Media seek slider — the position, in a chapter; and a chapter's name, untitled and titled */
	mediaTimeOfInChapter: "{{current}} of {{total}}, {{chapter}}",
	mediaChapter: "Chapter {{number}}",
	mediaChapterTitled: "Chapter {{number}}: {{title}}",
	/** Volume slider — spoken level; {{percent}} is 0-100 */
	mediaVolumePercent: "{{percent}}%",

	// ── External-link trust confirmation (chats, documents, markdown, PDF) ──────
	/** Dialog title, shown once per not-yet-trusted domain */
	linkTrustTitle: "Open external link?",
	/** Body, {{domain}} is the link's own hostname */
	linkTrustBody: "This link leads to {{domain}}, outside Filen. You won't be asked again for this domain.",
	/** Confirm button (opens the link in a new tab and remembers the domain) */
	linkTrustConfirm: "Open link",
	/** Analytics consent card (bottom-right, web only): its text */
	cookieConsentDescription: "This site uses cookies to measure and improve your experience.",
	/** Analytics consent card: declines analytics */
	cookieConsentOnlyNeeded: "Only needed",
	/** Analytics consent card: allows analytics */
	cookieConsentAccept: "Accept"
} as const
