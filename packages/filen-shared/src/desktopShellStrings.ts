/**
 * The desktop shell's own text (macOS menu, tray, main-process notifications and dialogs), in English. The web app's
 * settings catalog spreads these keys so they are translated with the rest of the UI; the page sends main the text
 * in the chosen language (DesktopApp.setShellStrings) and main falls back to these. `{{name}}` placeholders follow
 * i18next's syntax. Import-free; reachable only through "@filen/shared/desktopShellStrings".
 */
export const DESKTOP_SHELL_STRINGS = {
	/** macOS menu bar menu with Close. */
	shellMenuFile: "File",
	/** macOS menu bar menu with undo, the clipboard and selection. */
	shellMenuEdit: "Edit",
	/** macOS menu bar menu with zoom, full screen, the theme and the panels. */
	shellMenuView: "View",
	/** macOS menu bar menu with minimize, zoom and the list of open windows. */
	shellMenuWindow: "Window",
	/** macOS menu bar menu with the keyboard shortcuts, the website and the system's help search. */
	shellMenuHelp: "Help",
	/** macOS app menu item that shows the app's name, version and copyright. */
	shellMenuAbout: "About Filen",
	/** macOS app menu submenu listing the system's services for the selection. */
	shellMenuServices: "Services",
	/** macOS app menu item that hides the app's windows. */
	shellMenuHide: "Hide Filen",
	/** macOS app menu item that hides every other app's windows. */
	shellMenuHideOthers: "Hide Others",
	/** macOS app menu item that shows every hidden app again. */
	shellMenuShowAll: "Show All",
	/** macOS Edit menu item that undoes the last change. */
	shellMenuUndo: "Undo",
	/** macOS Edit menu item that redoes the last undone change. */
	shellMenuRedo: "Redo",
	/** macOS Edit menu item that cuts the selection to the clipboard. */
	shellMenuCut: "Cut",
	/** macOS Edit menu item that copies the selection to the clipboard. */
	shellMenuCopy: "Copy",
	/** macOS Edit menu item that pastes the clipboard. */
	shellMenuPaste: "Paste",
	/** macOS Edit menu item that pastes the clipboard's text in the surrounding text's style. */
	shellMenuPasteAndMatchStyle: "Paste and Match Style",
	/** macOS Edit menu item that deletes the selection. */
	shellMenuDelete: "Delete",
	/** macOS Edit menu item that selects everything in the focused field or page. */
	shellMenuSelectAll: "Select All",
	/** macOS Edit menu submenu of the system's typing substitutions. */
	shellMenuSubstitutions: "Substitutions",
	/** macOS Substitutions submenu item that opens the system's substitutions panel. */
	shellMenuShowSubstitutions: "Show Substitutions",
	/** macOS Substitutions submenu toggle that turns straight quotes into curly ones while typing. */
	shellMenuSmartQuotes: "Smart Quotes",
	/** macOS Substitutions submenu toggle that turns double hyphens into dashes while typing. */
	shellMenuSmartDashes: "Smart Dashes",
	/** macOS Substitutions submenu toggle that applies the system's text replacements while typing. */
	shellMenuTextReplacement: "Text Replacement",
	/** macOS Edit menu submenu that reads the selection aloud. */
	shellMenuSpeech: "Speech",
	/** macOS Speech submenu item that starts reading the selection aloud. */
	shellMenuStartSpeaking: "Start Speaking",
	/** macOS Speech submenu item that stops reading aloud. */
	shellMenuStopSpeaking: "Stop Speaking",
	/** macOS View menu item that resets the window's zoom to 100%. */
	shellMenuActualSize: "Actual Size",
	/** macOS View menu item that zooms the window in. */
	shellMenuZoomIn: "Zoom In",
	/** macOS View menu item that zooms the window out. */
	shellMenuZoomOut: "Zoom Out",
	/** macOS View menu item that enters or leaves full screen. */
	shellMenuToggleFullScreen: "Toggle Full Screen",
	/** macOS Window menu item that minimizes the window to the Dock. */
	shellMenuMinimize: "Minimize",
	/** macOS Window menu item that grows or restores the window (the green button's zoom, not the page's). */
	shellMenuZoom: "Zoom",
	/** macOS Window menu item that brings all of the app's windows to the front. */
	shellMenuBringAllToFront: "Bring All to Front",
	/** macOS app menu item that opens Settings; the ellipsis marks that it opens a window. */
	shellMenuSettings: "Settings…",
	/** macOS Help menu item that lists the keyboard shortcuts. */
	shellMenuShortcuts: "Keyboard Shortcuts",
	/** macOS View menu item that switches between the light and dark theme. */
	shellMenuToggleTheme: "Toggle Theme",
	/** macOS View menu item that shows or hides the assistant panel. */
	shellMenuToggleAssistant: "Toggle Assistant",
	/** macOS View menu item that opens the transfers list. */
	shellMenuTransfers: "Transfers",
	/** Menu and tray item that locks the app behind its PIN right away. */
	shellLock: "Lock Filen",
	/** macOS Help menu item that opens the Filen website in the browser. */
	shellWebsite: "Filen Website",
	/** Tray menu item that brings the app window to the front. */
	shellOpen: "Open Filen",
	/** Tray menu item that quits the app. */
	shellQuit: "Quit Filen",
	/** Tray menu item that opens the mounted network drive in the file manager. */
	shellOpenNetworkDrive: "Open network drive",
	/** Tray status line: the sync engine stopped after an error. */
	shellTraySyncStopped: "Sync stopped",
	/** Tray status line: a sync pair waits for the user (a conflict, held deletions). */
	shellTraySyncAttention: "Sync needs attention",
	/** Tray status line: every running sync pair waits for the server to be reachable again. */
	shellTraySyncOffline: "Sync offline",
	/** Tray status line while files are syncing. */
	shellTraySyncing: "Syncing…",
	/** Tray status line when every sync pair is in sync. */
	shellTraySyncUpToDate: "Sync up to date",
	/** Tray status line: a mount (network drive or a server) failed. */
	shellTrayMountsAttention: "Mounts need attention",
	/** Tray status line while the network drive still uploads files written to it. */
	shellTrayDriveUploading: "Uploading from the network drive…",
	/** Tray status line naming where the network drive is mounted; {{path}} is a drive letter or a directory path. */
	shellTrayDriveMounted: "Network drive: mounted at {{path}}",
	/** Tray menu's top item while a downloaded update waits; it restarts the app to install it. {{version}} is the new version. */
	shellTrayRestartToUpdate: "Restart to update ({{version}})",
	/** Notification: the sync engine stopped after an error. */
	shellNotifySyncStopped: "Sync stopped. Open Filen to see why.",
	/** Notification: a sync pair waits for the user (a conflict, held deletions). */
	shellNotifySyncAttention: "A sync pair needs your attention.",
	/** Notification: several mounts stopped at once. */
	shellNotifyMountsStopped: "Mounts stopped. Open Filen to see why.",
	/** Notification: the network drive mount stopped. */
	shellNotifyDriveStopped: "The network drive stopped. Open Filen to see why.",
	/** Notification: the local WebDAV server stopped. */
	shellNotifyWebdavStopped: "The WebDAV server stopped. Open Filen to see why.",
	/** Notification: the local S3 server stopped. */
	shellNotifyS3Stopped: "The S3 server stopped. Open Filen to see why.",
	/** Notification: the local FTP server stopped. */
	shellNotifyFtpStopped: "The FTP server stopped. Open Filen to see why.",
	/** Notification: the local SFTP server stopped. */
	shellNotifySftpStopped: "The SFTP server stopped. Open Filen to see why.",
	/** Notification: the local HTTP server stopped. */
	shellNotifyHttpStopped: "The HTTP server stopped. Open Filen to see why.",
	/** Notification: the local restic server stopped. */
	shellNotifyResticStopped: "The restic server stopped. Open Filen to see why.",
	/** Notification: the local NFS server stopped. */
	shellNotifyNfsStopped: "The NFS server stopped. Open Filen to see why.",
	/** Notification (Windows): switching Filen in File Explorer off or signing out kept one item that had not synced. */
	shellCloudFilesKept_one: "{{count}} item that had not finished syncing was kept beside your Filen directory.",
	/** Notification (Windows): switching Filen in File Explorer off or signing out kept several items that had not synced. */
	shellCloudFilesKept_other: "{{count}} items that had not finished syncing were kept beside your Filen directory.",
	/** Notification (Windows): signing out or the app lock switched Filen in File Explorer off, but Filen could not remove the Filen directory from File Explorer yet; meanwhile files not on this PC cannot be opened from it. */
	shellCloudFilesSwitchOffHeld:
		"Filen couldn't remove your Filen directory from File Explorer yet and tries again from time to time. Until then it stays listed there, but files that aren't on this PC can't be opened from it.",
	/** Notification (Windows): one file in the Filen directory changed on this PC and in the drive at once; the drive's version kept the name. */
	shellCloudFilesConflicts_one:
		"{{count}} item in your Filen directory was changed on this PC and in your drive at once. Both are kept: your copy from this PC is beside it under a new name.",
	/** Notification (Windows): several files in the Filen directory changed on this PC and in the drive at once. */
	shellCloudFilesConflicts_other:
		"{{count}} items in your Filen directory were changed on this PC and in your drive at once. Both versions of each are kept: your copies from this PC are beside them under new names.",
	/** Notification (Windows): one item in the Filen directory was removed from the drive elsewhere but held changes from this PC, so it was kept and uploaded again. */
	shellCloudFilesKeptLocal_one:
		"{{count}} item in your Filen directory was removed from your drive, but it held changes from this PC that weren't uploaded yet. It was kept and is uploaded again.",
	/** Notification (Windows): several items in the Filen directory were removed from the drive elsewhere but held changes from this PC. */
	shellCloudFilesKeptLocal_other:
		"{{count}} items in your Filen directory were removed from your drive, but they held changes from this PC that weren't uploaded yet. They were kept and are uploaded again.",
	/** File Explorer context menu (Windows): the submenu holding Filen's commands on items in the Filen directory; the
	 * app's name, usually kept as is. No % and no leading @. */
	shellExplorerMenu: "Filen",
	/** File Explorer context menu command (Windows): opens Filen's dialog to create or manage the item's public link. */
	shellExplorerShare: "Share / create public link",
	/** File Explorer context menu command (Windows): opens the item's directory on Filen's website in the browser. */
	shellExplorerWeb: "View on filen.io",
	/** File Explorer context menu command (Windows, files only): opens Filen's dialog listing the file's versions. */
	shellExplorerVersions: "Version history",
	/** Dialog (Windows) after a File Explorer command on an item that has not reached the drive yet. */
	shellExplorerNotSynced: "This item is not synced with Filen yet.",
	/** Dialog (Windows) after a File Explorer command while Filen in File Explorer is not running for a signed-in user. */
	shellExplorerNotReady: "Filen in File Explorer is not running. Sign in to Filen and switch it on, then try again.",
	/** Dialog (Windows) after a File Explorer command on an item the drive no longer holds (moved away or deleted). */
	shellExplorerGone: "Filen cannot find this item in your drive. It may have been moved or deleted.",
	/** Dialog (Windows) after "Share / create public link" on the Filen directory itself. */
	shellExplorerRoot: "The Filen directory itself has no public link or versions.",
	/** Dialog title when signing out, or turning off the network drive or a server, while the drive still uploads. */
	shellSignOutUploadingTitle: "The network drive is still uploading",
	/** Dialog body when signing out while one file still uploads from the network drive. */
	shellSignOutUploadingDetail_one:
		"{{count}} file is not uploaded yet. If you sign out now, it finishes uploading when you sign in again.",
	/** Dialog body when signing out while several files still upload from the network drive. */
	shellSignOutUploadingDetail_other:
		"{{count}} files are not uploaded yet. If you sign out now, they finish uploading when you sign in again.",
	/** Dialog title when signing out while files from the network drive still wait to upload but nothing uploads them: the
	 * drive and the servers are off or read-only. */
	shellSignOutParkedTitle: "Files from the network drive are not uploaded yet",
	/** Dialog body under shellSignOutParkedTitle for one file. */
	shellSignOutParkedDetail_one:
		"{{count}} file is not uploaded yet. If you sign out now, it stays on this device and uploads when you sign in again and turn on the network drive or a server that is not read-only.",
	/** Dialog body under shellSignOutParkedTitle for several files. */
	shellSignOutParkedDetail_other:
		"{{count}} files are not uploaded yet. If you sign out now, they stay on this device and upload when you sign in again and turn on the network drive or a server that is not read-only.",
	/** Dialog body under shellSignOutUploadingTitle when turning off the network drive, or the server that uploads, while one file
	 * still uploads. */
	shellTurnOffUploadingDetail_one:
		"{{count}} file is not uploaded yet. If you turn this off now, it stays on this device and uploads when the network drive or a server that is not read-only is on again.",
	/** Dialog body under shellSignOutUploadingTitle when turning off the network drive, or the server that uploads, while several
	 * files still upload. */
	shellTurnOffUploadingDetail_other:
		"{{count}} files are not uploaded yet. If you turn this off now, they stay on this device and upload when the network drive or a server that is not read-only is on again.",
	/** Dialog button that turns off the network drive, the server or Filen in Finder anyway; shellWait keeps it on. */
	shellTurnOffAnyway: "Turn off anyway",
	/** Dialog title (Windows) when signing out while Filen in File Explorer still has changes to upload. */
	shellSignOutCloudFilesTitle: "Filen in File Explorer is still uploading",
	/** Dialog body (Windows) when one change in the Filen directory is not uploaded yet. A sign-out keeps it beside the
	 * directory once the directory is removed; when the removal fails (the changed file is not on this PC and cannot be
	 * downloaded, a file is open in another program, the helper failed) the directory is held: it stays in File Explorer,
	 * nothing is kept beside it yet, and Filen tries again while it runs. */
	shellSignOutCloudFilesDetail_one:
		"{{count}} change in your Filen directory is not uploaded yet. If you sign out now, it is kept beside the directory, not uploaded, once the directory is removed from File Explorer. If it can't be removed now, for example because a changed file isn't fully on this PC and can't be downloaded, it stays in File Explorer with nothing kept yet, and Filen tries again while it runs. Until then, files not on this PC can't be opened from it; signing in again makes them available.",
	/** Dialog body (Windows) when several changes in the Filen directory are not uploaded yet; kept or held as for one. */
	shellSignOutCloudFilesDetail_other:
		"{{count}} changes in your Filen directory are not uploaded yet. If you sign out now, they are kept beside the directory, not uploaded, once the directory is removed from File Explorer. If it can't be removed now, for example because a changed file isn't fully on this PC and can't be downloaded, it stays in File Explorer with nothing kept yet, and Filen tries again while it runs. Until then, files not on this PC can't be opened from it; signing in again makes them available.",
	/** Dialog body (Windows) when Filen in File Explorer did not say in time whether changes are not uploaded yet; kept or
	 * held as for a known count. */
	shellSignOutCloudFilesBusyDetail:
		"Changes in your Filen directory may not be uploaded yet. If you sign out now, they are kept beside the directory, not uploaded, once the directory is removed from File Explorer. If it can't be removed now, for example because a changed file isn't fully on this PC and can't be downloaded, it stays in File Explorer with nothing kept yet, and Filen tries again while it runs. Until then, files not on this PC can't be opened from it; signing in again makes them available.",
	/** Notification (macOS): Filen in Finder was switched off, by the user, a sign-out or an app lock PIN, and files that were
	 * not uploaded yet stay on this Mac. {{path}} is the directory they are in; a click opens it. */
	shellFinderKept: "Files in Finder that weren't uploaded to Filen yet were kept on this Mac, in {{path}}.",
	/** Dialog title (macOS) when turning Filen in Finder off or signing out while it has changes to upload, or may have. */
	shellFinderUploadingTitle: "Filen in Finder may still have files to upload",
	/** Dialog title (macOS) when setting an app lock PIN, which switches Filen in Finder off, while it has changes to upload,
	 * or may have. */
	shellFinderPinTitle: "Setting a PIN turns off Filen in Finder, which may still have files to upload",
	/** Dialog body (macOS) under shellFinderUploadingTitle or shellFinderPinTitle for one item in Finder. */
	shellFinderPendingDetail_one:
		"{{count}} item in Finder hasn't finished syncing. If you don't wait, files that aren't uploaded yet stay on this Mac only, and Filen shows you where they are.",
	/** Dialog body (macOS) under shellFinderUploadingTitle or shellFinderPinTitle for several items in Finder. */
	shellFinderPendingDetail_other:
		"{{count}} items in Finder haven't finished syncing. If you don't wait, files that aren't uploaded yet stay on this Mac only, and Filen shows you where they are.",
	/** Dialog body (macOS) under shellFinderUploadingTitle or shellFinderPinTitle when macOS didn't say how many items haven't
	 * finished syncing, or whether any haven't. */
	shellFinderPendingBusyDetail:
		"Some files in Finder may not be uploaded yet. If you don't wait, those stay on this Mac only, and Filen shows you where they are.",
	/** Dialog button (macOS) under shellFinderPinTitle that sets the PIN anyway; shellWait sets none. */
	shellFinderSetPin: "Set PIN anyway",
	/** Dialog button that keeps everything as it is until uploads finish. */
	shellWait: "Wait",
	/** Dialog button that signs out anyway. */
	shellSignOut: "Sign out",
	/** Dialog button that closes the dialog without doing anything. */
	shellCancel: "Cancel",
	/** Dialog title: an app update was downloaded but its installer did not start. */
	shellUpdateFailedTitle: "The update could not be installed",
	/** Dialog body under shellUpdateFailedTitle. */
	shellUpdateFailedDetail: "Filen keeps running on this version and tries again later.",
	/** Dialog title when quitting, leaving or restarting while work would be lost. */
	shellBusyTitle: "Filen is still working",
	/** Dialog body under shellBusyTitle. */
	shellBusyDetail: "Transfers are running or changes are not saved yet. They stop if you continue.",
	/** Dialog body under shellBusyTitle when only edits of files opened from Filen in another app are not saved yet (some
	 * wait to be saved, some wait for the user in Needs attention). */
	shellBusyOpenCopiesDetail: "Edits of files opened in other apps are not saved to Filen yet. They are kept on this device.",
	/** Sentence of the dialog body under shellBusyTitle when a sync pass runs (neutral: a pass may be downloading too).
	 * Followed by the other running items' sentences and shellBusyResumes. */
	shellBusySyncing: "Filen is syncing.",
	/** Sentence of the dialog body under shellBusyTitle when the network drive still uploads from its cache. */
	shellBusyMountUploading: "The network drive is still uploading.",
	/** Sentence of the dialog body under shellBusyTitle when changes in Filen in File Explorer (Windows) are not uploaded
	 * yet. */
	shellBusyCloudFilesUploading: "Filen in File Explorer is still uploading changes.",
	/** Last sentence of the dialog body under shellBusyTitle, after shellBusySyncing, shellBusyMountUploading or
	 * shellBusyCloudFilesUploading (one or more of them): the work they name continues at the next start. */
	shellBusyResumes: "Everything picks up where it stopped the next time Filen starts.",
	/** Dialog button that quits the app anyway. */
	shellBusyQuit: "Quit",
	/** Dialog button that leaves the page anyway (the window closes or navigates). */
	shellBusyLeave: "Leave",
	/** Dialog button that restarts the app anyway. */
	shellBusyRestart: "Restart",
	/** Save dialog title for exporting the app's diagnostic logs. */
	shellExportLogsTitle: "Export logs",
	/** File type name in the save dialog's filter for .txt files. */
	shellTextFiles: "Text",
	/** Error dialog shown when the app fails to start; the technical error follows on the next lines. */
	shellStartFailed: "Filen could not start.",
	/** Directory chooser title when adding a sync pair. */
	shellChooseSyncDirectory: "Choose a directory to sync",
	/** Directory chooser title when picking where the network drive is mounted. */
	shellChooseMountPoint: "Choose where to mount the network drive",
	/** macOS File menu item that closes the open dialog (a file preview), or the window when none is open. */
	shellMenuClose: "Close",
	/** macOS menu bar menu holding the audio player's transport (play, pause, next, previous, shuffle, repeat, smooth
	 * transitions). */
	shellMenuControls: "Controls",
	/** Controls menu and tray menu item that starts or resumes the audio player. */
	shellPlay: "Play",
	/** Controls menu and tray menu item that pauses the audio player. */
	shellPause: "Pause",
	/** Controls menu and tray menu item that skips to the next track. */
	shellNextTrack: "Next Track",
	/** Controls menu and tray menu item that goes back to the previous track. */
	shellPreviousTrack: "Previous Track",
	/** Controls menu and tray menu item that turns shuffle on or off. */
	shellShuffle: "Shuffle",
	/** Controls menu and tray menu item that switches the repeat mode (off, all, one). */
	shellRepeat: "Repeat",
	/** Controls menu and tray menu item that turns on or off blending the end of each track into the next one (a
	 * crossfade; it never picks songs). */
	shellSmoothTransitions: "Smooth Transitions",
	/** Windows taskbar button's accessible description when one item is unread (the overlay is a dot without a number;
	 * screen readers read this). */
	shellBadgeUnread_one: "{{count}} unread",
	/** Windows taskbar button's accessible description when several items are unread. */
	shellBadgeUnread_other: "{{count}} unread",
	/** Finder's alert when an item dragged from Filen onto Finder could not be downloaded there. */
	shellDragOutFailed: "Filen could not download this item.",
	/** Notification title when edited files opened from Filen in another app need the user (Needs attention). */
	shellOpenInAppAttentionTitle: "Some edits need your attention",
	/** Notification body when one edited file opened from Filen could not be saved back; it is kept on this device. */
	shellOpenInAppAttentionBody_one: "{{count}} edited file could not be saved to Filen. Open Filen to choose what to do.",
	/** Notification body when several edited files opened from Filen could not be saved back; they are kept on this device. */
	shellOpenInAppAttentionBody_other: "{{count}} edited files could not be saved to Filen. Open Filen to choose what to do.",
	/** Notification body when the file changed in Filen while it was open in another app, so the edit was saved beside it
	 * under a new name (`copyName`) instead of replacing it. */
	shellOpenInAppEditedCopyBody: "{{name}} changed in Filen while it was open, so your changes were saved as {{copyName}}.",
	/** Notification body when one edited file changed in Filen while it was open in another app, so the edit was saved beside
	 * it as a copy; shellOpenInAppAttentionBody follows when other edits could not be saved. */
	shellOpenInAppEditedCopiesBody_one: "{{count}} edited file changed in Filen while it was open, so your changes were saved as a copy.",
	/** Notification body when several edited files changed in Filen while they were open in another app, so the edits were
	 * saved beside them as copies; shellOpenInAppAttentionBody follows when other edits could not be saved. */
	shellOpenInAppEditedCopiesBody_other:
		"{{count}} edited files changed in Filen while they were open, so your changes were saved as copies.",
	/** Notification body for one edited file whose file was removed from Filen while it was open; as the page's Needs
	 * attention entry says it. */
	shellOpenInAppFileGoneBody: "{{name}} was removed from Filen. Your edits are kept on this device.",
	/** Notification body for one edited file whose directory was removed from Filen; as the page's Needs attention entry. */
	shellOpenInAppParentGoneBody: "The directory of {{name}} was removed from Filen. Your edits are kept on this device.",
	/** Notification body for one edited file not saved because the storage is full; as the page's Needs attention entry. */
	shellOpenInAppStorageFullBody: "{{name}} could not be saved: your storage is full.",
	/** Notification body for one edited file Filen refused to save; as the page's Needs attention entry. */
	shellOpenInAppRefusedBody: "{{name}} could not be saved to Filen.",
	/** Notification body for one edited file whose file in Filen could not be read; as the page's Needs attention entry. */
	shellOpenInAppUnreadableBody: "{{name}} could not be read in Filen. Your edits are kept on this device.",
	/** Notification body for one edited file whose copy on this device can no longer be found; as the page's Needs
	 * attention entry. */
	shellOpenInAppCopyMissingBody:
		"The copy of {{name}} on this device can no longer be found, so edits not yet saved to Filen can't be saved.",
	/** Dialog title when signing out while edits of files opened from Filen in another app are not saved to Filen yet. */
	shellOpenInAppSignOutTitle: "Edited files haven't been saved to Filen yet",
	/** Dialog body under shellOpenInAppSignOutTitle for one edited file; the directory is shellOpenInAppUnsavedDirectory. */
	shellOpenInAppSignOutDetail_one:
		"{{count}} edited file hasn't been saved to Filen yet. If you sign out now, it is moved to Filen unsaved edits in your Downloads.",
	/** Dialog body under shellOpenInAppSignOutTitle for several edited files; the directory is shellOpenInAppUnsavedDirectory. */
	shellOpenInAppSignOutDetail_other:
		"{{count}} edited files haven't been saved to Filen yet. If you sign out now, they are moved to Filen unsaved edits in your Downloads.",
	/** Dialog button under shellOpenInAppSignOutTitle that signs out anyway, moving the edits to Downloads. */
	shellOpenInAppSignOutAnyway: "Sign out anyway",
	/** Name of the directory in Downloads that edits not saved to Filen are moved to at sign-out. */
	shellOpenInAppUnsavedDirectory: "Filen unsaved edits",
	/** Notification after a sign-out moved edits not saved to Filen to shellOpenInAppUnsavedDirectory in Downloads. */
	shellOpenInAppMovedToDownloads: "Edited files that weren't saved to Filen were moved to Filen unsaved edits in your Downloads.",
	/** Notification after a sign-out when one edited file not saved to Filen could not be moved to
	 * shellOpenInAppUnsavedDirectory, usually because the app it was opened in still has it open. */
	shellOpenInAppKept_one:
		"{{count}} edited file that wasn't saved to Filen could not be moved and is still on this device. Close the app that has it open.",
	/** Notification after a sign-out when several edited files not saved to Filen could not be moved to
	 * shellOpenInAppUnsavedDirectory, usually because the apps they were opened in still have them open. */
	shellOpenInAppKept_other:
		"{{count}} edited files that weren't saved to Filen could not be moved and are still on this device. Close the apps that have them open.",
	/** Dialog title before a file that can run programs (an app, a script, an installer) is opened from Filen. */
	shellOpenInAppExecutableTitle: "Open {{name}}?",
	/** Dialog body under shellOpenInAppExecutableTitle. */
	shellOpenInAppExecutableDetail: "This file can run programs on your computer. Open it only if you trust where it came from.",
	/** Dialog button under shellOpenInAppExecutableTitle that opens the file. */
	shellOpenInAppExecutableOpen: "Open"
} as const

/**
 * Shell text the web app already translates in another namespace, so the page sends it from there instead of a copy
 * in the settings catalog: the native host's chat and contact notifications read as the page's used to. `english`
 * is main's fallback and matches the web's English catalog.
 */
export const DESKTOP_SHELL_BORROWED_STRINGS = {
	/** Title of a chat notification whose conversation did not decrypt. */
	shellChatUndecryptable: { namespace: "chats", key: "chatUndecryptable", english: "Encrypted conversation" },
	/** Title of a chat notification in a conversation everyone else left. */
	shellChatJustYou: { namespace: "chats", key: "chatJustYou", english: "Just you" },
	/** Body of a chat notification whose message did not decrypt. */
	shellChatMessageUndecryptable: { namespace: "chats", key: "chatMessageUndecryptable", english: "Message could not be decrypted" },
	/** Title of a contact request notification; the sender's name is the body. */
	shellContactRequestTitle: { namespace: "contacts", key: "contactsRequestNotificationTitle", english: "New contact request" }
} as const

export type DesktopShellBorrowedStringKey = keyof typeof DESKTOP_SHELL_BORROWED_STRINGS

export type DesktopShellStringKey = keyof typeof DESKTOP_SHELL_STRINGS | DesktopShellBorrowedStringKey

export type DesktopShellStrings = Record<DesktopShellStringKey, string>

// The settings catalog's keys; the borrowed ones are DESKTOP_SHELL_BORROWED_STRINGS's.
export const DESKTOP_SHELL_STRING_KEYS = Object.keys(DESKTOP_SHELL_STRINGS) as (keyof typeof DESKTOP_SHELL_STRINGS)[]

// What the page sends main: the UI language and its text per key, plural keys in every form the language selects
// (`shellSignOutUploadingDetail_few`). Main falls back to English for any key it lacks.
export interface DesktopShellStringsPayload {
	language: string
	strings: Record<string, string>
}

// Longest text main accepts per string from the page. Translations run well past the English length.
export const DESKTOP_SHELL_STRING_MAX_LENGTH = 2048

/** `{{name}}` placeholders filled from `values`; an unknown placeholder stays as written. */
export function formatShellString(template: string, values: Readonly<Record<string, string | number>>): string {
	return template.replace(/\{\{\s*(\w+)\s*\}\}/g, (match, name: string) => {
		const value = values[name]

		return value === undefined ? match : String(value)
	})
}
