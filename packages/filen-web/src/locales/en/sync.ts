// English source catalog — "sync" namespace: the desktop app's directory sync (the Sync section, its pair detail
// and the add-pair dialog). Same typed-catalog rules as every other namespace: flat `as const` object, camelCase
// keys, no literal '.' or ':'. "directory" never "folder"; the remote side is "the cloud".
export const sync = {
	// ── Sidebar ─────────────────────────────────────────────────────────
	/** Sidebar — add button and add-pair dialog title */
	syncAddPair: "Add sync pair",
	/** Sidebar — accessible name of the width drag handle */
	syncSidebarResize: "Resize sidebar",
	/** Sidebar — accessible name of the pair list */
	syncListLabel: "Sync pairs",
	/** Sidebar — no pairs yet */
	syncEmptyTitle: "No sync pairs",
	/** Sidebar — no pairs yet, under the title */
	syncEmptyDescription: "Keep a directory on this device and one in the cloud the same.",
	/** Sidebar row — a remote directory whose name could not be read */
	syncRemoteUnknown: "Unknown directory",

	/** Rail — accessible name of the Sync entry when a pair needs attention */
	railAttention: "Sync, needs attention",
	/** Rail — accessible name of the Sync entry while syncing */
	railSyncing: "Sync, syncing",

	// ── Host state banner ───────────────────────────────────────────────
	/** Host banner — the sync process is starting */
	hostStarting: "Starting sync…",
	/** Host banner — the sync process stopped and restarts on its own */
	hostRestarting: "Sync stopped unexpectedly and restarts shortly.",
	/** Host banner — the sync process kept crashing and was turned off */
	hostCrashLoop: "Sync kept stopping unexpectedly, so Filen turned it off.",
	/** Host banner — the sync component is missing from this install */
	hostAddonMissing: "Sync can't run because part of Filen is missing. Reinstall Filen if this keeps happening.",
	/** Host banner — another running Filen holds the sync data */
	hostBaselineInUse: "Another copy of Filen is using this account's sync data. Quit it and try again.",
	/** Host banner — the session could not be read from the system keychain */
	hostKeychainLocked: "Filen couldn't read your session from the system keychain. Unlock it and try again.",
	/** Host banner — retry button */
	hostRetry: "Try again",

	// ── Phases ──────────────────────────────────────────────────────────
	/** Pair phase — nothing to do */
	phaseIdle: "Up to date",
	/** Pair phase — a pass is running */
	phaseSyncing: "Syncing",
	/** Pair phase — paused by the user */
	phasePaused: "Paused",
	/** Pair phase — a pair moved from the previous app waits for the cloud directory to be read before it starts */
	phasePreparing: "Preparing",
	/** Pair phase — kept paused until the user checks its first run */
	phaseReview: "Needs review",
	/** Pair phase — its local directory is missing */
	phaseWaitingForRoot: "Directory missing",
	/** Pair phase — the engine refused it */
	phaseUnsupported: "Can't be synced",
	/** Pair phase — the last pass failed */
	phaseError: "Error",
	/** Pair phase — a pass waits for the cloud directory to be read */
	phaseWaitingForCloud: "Waiting for the cloud",
	/** Pair phase — a pass reads the local directory before syncing */
	phaseIndexing: "Indexing",
	/** Pair phase — the last pass couldn't reach the server */
	phaseOffline: "Offline",
	/** Pair phase — its cloud directory was deleted or moved to the trash */
	phaseRemoteRootDeleted: "Cloud directory deleted",

	// ── Modes ───────────────────────────────────────────────────────────
	/** Sync mode — two-way */
	modeTwoWay: "Two-way",
	/** Sync mode — two-way, description */
	modeTwoWayDescription: "Changes on either side sync to the other, deletions too.",
	/** Sync mode — local to cloud */
	modeLocalToRemote: "This device to the cloud",
	/** Sync mode — local to cloud, description; the second sentence warns that what exists or changed only in the cloud is lost */
	modeLocalToRemoteDescription:
		"Changes on this device sync to the cloud, deletions too. Anything added or changed only in the cloud is deleted or overwritten.",
	/** Sync mode — cloud to local */
	modeRemoteToLocal: "The cloud to this device",
	/** Sync mode — cloud to local, description; the second sentence warns that what exists or changed only on this device is lost */
	modeRemoteToLocalDescription:
		"Changes in the cloud sync to this device, deletions too. Anything added or changed only on this device is deleted or overwritten.",
	/** Sync mode — local backup */
	modeLocalBackup: "Back up this device",
	/** Sync mode — local backup, description */
	modeLocalBackupDescription: "Files on this device are copied to the cloud. Nothing is ever deleted in the cloud.",
	/** Sync mode — cloud backup */
	modeRemoteBackup: "Back up the cloud",
	/** Sync mode — cloud backup, description */
	modeRemoteBackupDescription: "Files in the cloud are copied to this device. Nothing is ever deleted on this device.",

	/** Sync mode — two-way, short label on the pair page between its two directories */
	modeShortTwoWay: "Two-way",
	/** Sync mode — local to cloud, short label */
	modeShortLocalToRemote: "Upload",
	/** Sync mode — cloud to local, short label */
	modeShortRemoteToLocal: "Download",
	/** Sync mode — local backup, short label */
	modeShortLocalBackup: "Backup",
	/** Sync mode — cloud backup, short label */
	modeShortRemoteBackup: "Backup",

	// ── Detail ──────────────────────────────────────────────────────────
	/** Index — no pair selected */
	detailSelectPrompt: "Select a sync pair",
	/** Index — no pair selected, under the title */
	detailSelectPromptDescription: "Its activity, issues and settings show here.",
	/** Detail — a pair id that no longer exists */
	detailMissingTitle: "This sync pair no longer exists",
	/** Detail — tab bar accessible name */
	detailTabsLabel: "Sync pair sections",
	/** Detail — Activity tab */
	tabActivity: "Activity",
	/** Detail — Issues tab */
	tabIssues: "Issues",
	/** Detail — Ignored tab */
	tabIgnored: "Ignored",
	/** Detail — Settings tab */
	tabSettings: "Settings",
	/** Detail — progress of the running pass */
	detailProgress: "{{done}} of {{total}}",
	/** Detail — the local read before a pass; {{hashed}} of {{toHash}} files whose content is read, {{size}} read so far */
	detailIndexing: "{{hashed}} of {{toHash}} files read ({{size}})",
	/** Detail — the local read before a pass, before it found any file to read; {{count}} items listed */
	detailIndexingListed_one: "{{count}} item found",
	/** Detail — the local read before a pass, before it found any file to read; {{count}} items listed */
	detailIndexingListed_other: "{{count}} items found",
	/** Detail — when the last pass finished; {{time}} is relative ("5 minutes ago") */
	detailLastSynced: "Last synced {{time}}",
	/** Detail — the local watcher reported an error once and may miss changes from then on, so periodic passes also run; the system's reason is shown under it */
	detailDegradedLocal: "Filen missed a change in this directory once, so it also checks it every few minutes.",
	/** Detail — the remote watcher fell back to periodic passes until it reconnects; the reason is shown under it */
	detailDegradedRemote: "Filen can't follow changes in the cloud directory live, so it checks it every few minutes instead.",
	/** Detail — the local directory is missing */
	detailWaitingForRoot: "The directory on this device is missing. Filen starts syncing it again once it's back.",
	/** Detail — the pair's cloud directory was deleted or moved to the trash */
	detailRootDeleted:
		"The cloud directory of this sync was deleted. The files on this device are kept, and Filen syncs again once the directory is restored from the trash.",
	/** Detail — remove the pair whose cloud directory was deleted */
	detailRootDeletedRemove: "Remove sync",
	/** Detail — pick another cloud directory for the pair */
	detailRootDeletedChoose: "Choose another cloud directory",
	/** Detail — pause the pair */
	detailPause: "Pause",
	/** Detail — resume the pair */
	detailResume: "Resume",
	/** Detail — sync now */
	detailSyncNow: "Sync now",
	/** Detail — local directory label */
	detailLocal: "On this device",
	/** Detail — remote directory label */
	detailRemote: "In the cloud",
	/** Detail — the local directory's tile, accessible name; opens it in the system file manager */
	detailOpenLocal: "Open {{name}} on this device",
	/** Detail — the cloud directory's tile, accessible name; opens it in Cloud Drive */
	detailOpenRemote: "Open {{name}} in Cloud Drive",
	/** Detail — open issues beside the pair's status */
	detailIssues_one: "{{count}} issue",
	/** Detail — open issues beside the pair's status */
	detailIssues_other: "{{count}} issues",

	// ── Notices ─────────────────────────────────────────────────────────
	/** Notice — the local directory of a pair the previous app synced can't be a sync root */
	noticeRefusedLocalRoot:
		"Filen can't sync this pair from the previous app: its directory on this device can't be synced. Add it again with another directory.",
	/** Notice — the cloud directory of a pair the previous app synced is gone */
	noticeRefusedRemoteMissing:
		"Filen can't sync this pair from the previous app: its cloud directory no longer exists. Add it again with another cloud directory.",
	/** Notice — the local directory overlaps another pair's */
	noticeRefusedLocalOverlap:
		"Filen can't sync this pair: its directory on this device is, contains or is inside another pair's directory.",
	/** Notice — the cloud directory overlaps another pair's */
	noticeRefusedRemoteOverlap: "Filen can't sync this pair: its cloud directory is, contains or is inside another pair's cloud directory.",
	/** Notice — a pair of the previous app syncs the whole drive, which overlaps every other pair */
	noticeRefusedWholeDrive:
		"Filen can't sync this pair from the previous app: it syncs your whole drive, which overlaps your other pairs. Remove it, or remove the other pairs and add it again.",
	/** Notice — the previous app had two pairs of the same directories in different modes */
	noticeRefusedModeConflict: "Filen can't sync this pair: another pair syncs the same directories in another mode.",
	/** Notice — remove the pair a refusal notice is about */
	noticeRemove: "Remove pair",
	/** Notice — the pair's bin is new to the user: the previous app kept no local trash for it */
	infoLocalTrashNowOn:
		"Files this pair replaces or deletes on this device now go to its bin first, where they stay for 30 days. The previous app deleted them right away.",
	/** Notice — hide an informational notice for good */
	syncNoticeDismiss: "Dismiss",
	/** Notice — pairs of the previous app that couldn't be read */
	importNoteDropped_one: "{{count}} pair from the previous version couldn't be read.",
	/** Notice — pairs of the previous app that couldn't be read */
	importNoteDropped_other: "{{count}} pairs from the previous version couldn't be read.",
	/** Notice — pairs of the previous app with the same directories, merged into one */
	importNoteMerged_one: "{{count}} duplicate pair from the previous version was merged.",
	/** Notice — pairs of the previous app with the same directories, merged into one */
	importNoteMerged_other: "{{count}} duplicate pairs from the previous version were merged.",

	// ── Holds ───────────────────────────────────────────────────────────
	/** Hold — the pair's root .filenignore can't be written */
	holdRuleFileUnwritable:
		"Filen can't write the ignore rules this pair had in the previous app to its .filenignore, so the pair waits. Make the directory writable, then try again.",
	/** Hold — the pair's root .filenignore isn't text Filen can read */
	holdRuleFileUndecodable:
		"This pair's .filenignore isn't UTF-8 text, so Filen can't add the ignore rules the pair had in the previous app. Save it as UTF-8, then try again.",
	/** Hold — the pair syncs the whole drive */
	holdDriveRoot: "This pair syncs your whole drive, which can take a long time and a lot of memory. It starts when you start it.",
	/** Hold — the cloud directory takes long to read; informational, Filen keeps going on its own */
	holdCloudListingSlow:
		"Still reading this directory in the cloud. Large directories can take a while; syncing starts on its own once it's read.",
	/** Hold — try again now */
	holdRetry: "Try again",
	/** Hold — start a whole-drive pair */
	holdStartAnyway: "Start anyway",

	// ── Activity ────────────────────────────────────────────────────────
	/** Activity — a file was uploaded */
	activityUploaded: "Uploaded",
	/** Activity — a file was downloaded */
	activityDownloaded: "Downloaded",
	/** Activity — a directory was created in the cloud */
	activityCreatedRemoteDirectory: "Created in the cloud",
	/** Activity — a directory was created on this device */
	activityCreatedLocalDirectory: "Created on this device",
	/** Activity — moved to the cloud trash */
	activityTrashedRemote: "Moved to the cloud trash",
	/** Activity — deleted on this device */
	activityDeletedLocal: "Deleted on this device",
	/** Activity — moved in the cloud */
	activityMovedRemote: "Moved in the cloud",
	/** Activity — moved on this device */
	activityMovedLocal: "Moved on this device",
	/** Activity — a replaced or deleted local file went to the pair's bin */
	activityBinned: "Moved to the bin",
	/** Activity — an item failed */
	activityFailed: "Failed",
	/** Activity — a conflict was found */
	activityConflict: "Conflict",
	/** Activity — deletions were held for approval */
	activityDeletionsHeld: "Deletions held for approval",
	/** Activity — a pass failed */
	activityPassFailed: "Sync failed",
	/** Activity — a pass finished */
	activityPassCompleted: "Sync finished",
	/** Activity — list accessible name */
	activityListLabel: "Recent activity",
	/** Activity — nothing yet */
	activityEmptyTitle: "No activity yet",
	/** Activity — nothing yet, under the title */
	activityEmptyDescription: "What Filen syncs while it runs shows up here.",
	/** Activity — heading over the transfers in progress */
	activityNowSyncing: "Now syncing",
	/** Activity — a move's destination */
	activityMovedTo: "to {{path}}",

	// ── Issues ──────────────────────────────────────────────────────────
	/** Issues — nothing to resolve */
	issuesEmptyTitle: "No issues",
	/** Issues — nothing to resolve, under the title */
	issuesEmptyDescription: "Conflicts, held deletions and items that can't be synced show up here.",
	/** Issues — the last pass's error */
	issuesLastError: "Last error",
	/** Issues — section listing what is wrong with the pair, as far as its syncs have met */
	problemsTitle: "Problems",
	/** Issues — the pair has more problems than Filen keeps track of, so not all are listed */
	problemsMore: "and more that aren't listed",
	/** Issues — copy the listed problems */
	problemsCopy: "Copy",
	/** Toast — the listed problems were copied */
	problemsCopied: "Problems copied to clipboard",
	/** Toast — a retry's sync ended and no problem is left */
	retryResolved: "All problems resolved.",
	/** Toast — a retry's sync ended with problems left */
	retryRemaining: "Retry finished. Some issues still need attention.",
	/** Toast — a retry's sync stopped early */
	retryFailed: "The retry couldn't finish.",
	/** Problems — cause: the operating system denies access to the item; the engine's own words follow */
	problemCauseAccessDenied: "This device denies access to it.",
	/** Problems — cause: another program has the file open (Windows); the engine's own words follow */
	problemCauseFileInUse: "Another app has it open.",
	/** Problems — cause: Windows refused to replace, move or delete the item: access denied or open in another program; the engine's own words follow */
	problemCauseWriteRefused: "Windows refused to change it: access is denied, or another app has it open.",
	/** Problems — cause: the disk is read-only; the engine's own words follow */
	problemCauseReadOnlyDisk: "The disk is read-only.",
	/** Problems — cause: the file changed while it was synced, three times running or more; the engine's own words follow */
	problemCauseFileChanging: "It kept changing while Filen synced it.",
	/** Problems — cause: a link that leads nowhere, or back onto a directory above it; the engine's own words follow */
	problemCauseLinkUnusable: "It's a link that leads nowhere, or back to a directory above it.",
	/** Problems — cause: writing was refused as a link on its path leads outside the pair's local directory; the engine's own words follow */
	problemCauseOutsideLink: "A link on its path leads outside the synced directory, so Filen didn't write it.",
	/** Problems — cause: a local name the cloud cannot store; the engine's own words follow */
	problemCauseNameNotAllowed: "Its name isn't allowed in the cloud.",
	/** Problems — cause: another item in the same directory has the same name but for its case; the engine's own words follow */
	problemCauseNameCollision: "Another item in its directory has the same name except for case.",
	/** Problems — cause: a cloud name this device cannot store; the engine's own words follow */
	problemCauseNameUnusableHere: "Its cloud name can't be stored on this device.",
	/** Problems — cause: a cloud item that cannot be read, placed or named; the engine's own words follow */
	problemCauseRemoteItemUnreadable: "The cloud item can't be read.",
	/** Problems — cause: the cloud content does not match its checksum; the engine's own words follow */
	problemCauseContentMismatch: "Its cloud content doesn't match its stored checksum.",
	/** Problems — cause: the server answered but failed this item; the engine's own words follow */
	problemCauseServerError: "The server couldn't process it.",
	/** Problems — cause: a line of an ignore file is not a pattern and is skipped; the engine's own words follow */
	problemCauseIgnoreLineInvalid: "A line of this ignore file isn't a valid pattern, so it's skipped.",
	/** Problems — cause: an ignore file cannot be used, so nothing it applies to is synced; the engine's own words follow */
	problemCauseIgnoreFileUnusable: "This ignore file can't be used, so nothing it applies to is synced.",
	/** Problems — cause: the pair's local directory is missing or cannot be read; the engine's own words follow */
	problemCauseSyncFolderUnavailable: "The directory on this device is missing or can't be read.",
	/** Problems — cause: the pair's cloud directory is gone or in the trash; the engine's own words follow */
	problemCauseCloudFolderMissing: "The cloud directory is gone or in the trash.",
	/** Problems — cause: the local disk is full; the engine's own words follow */
	problemCauseDeviceFull: "This device's disk is full.",
	/** Problems — cause: the account's storage is full; the engine's own words follow */
	problemCauseAccountFull: "Your cloud storage is full.",
	/** Problems — cause: the server could not be reached or is unavailable; the engine's own words follow */
	problemCauseServerUnreachable: "The server can't be reached.",
	/** Problems — cause: the server's certificate was rejected; the engine's own words follow */
	problemCauseCertificateRejected: "The server's certificate was rejected.",
	/** Problems — cause: the server no longer accepts this session; the engine's own words follow */
	problemCauseSignedOut: "The server no longer accepts this session.",
	/** Problems — cause: the account's drive lock could not be taken (another device is changing the drive), or was lost; the engine's own words follow */
	problemCauseDriveBusy: "Another device was changing your drive.",
	/** Problems — cause: the cloud listing is not ready yet; the engine's own words follow */
	problemCauseCloudLoading: "The cloud listing isn't ready yet.",
	/** Problems — cause: the sync engine itself failed; the engine's own words follow */
	problemCauseInternal: "The sync engine failed.",
	/** Problems — cause: nothing more specific is known; the engine's own words follow; the engine's own words follow */
	problemCauseUnknown: "Something went wrong.",
	/** Issues — conflicts section */
	issuesConflictsTitle: "Conflicts",
	/** Issues — retry every item that failed */
	issuesRetryAll: "Retry all",
	/** Issues — the last pass was refused; the reason follows */
	issuesRefused: "The last sync was refused.",
	/** Issues — conflicts section description */
	issuesConflictsDescription: "These changed on both sides. Choose which version to keep.",
	/** Conflict — changed on both sides */
	conflictBoth: "Changed on both sides",
	/** Conflict — deleted on this device, changed in the cloud */
	conflictLocalDeleted: "Deleted on this device, changed in the cloud",
	/** Conflict — deleted in the cloud, changed on this device */
	conflictRemoteDeleted: "Deleted in the cloud, changed on this device",
	/** Conflict — keep the local version */
	conflictKeepLocal: "Keep this device's",
	/** Conflict — keep the cloud version */
	conflictKeepRemote: "Keep the cloud's",
	/** Conflict — keep both */
	conflictKeepBoth: "Keep both",
	/** Toast — the conflict resolved to the local version */
	conflictKeptLocal: "Kept this device's version.",
	/** Toast — the conflict resolved to the cloud version, with no local copy to set aside */
	conflictKeptRemote: "Kept the cloud's version.",
	/** Toast — the conflict resolved to the cloud version; path is where the local copy went in the pair's bin */
	conflictKeptRemoteBinned: "Kept the cloud's version. This device's version is in the pair's bin: {{path}}",
	/** Toast — the conflict resolved keeping both versions */
	conflictKeptBoth: "Kept both versions.",
	/** Toast — the conflict resolved keeping both versions; path is the name this device's copy was kept under */
	conflictKeptBothAs: "Kept both; this device's version is {{path}}",
	/** Conflicts — resolve every conflict with the local version */
	conflictsKeepAllLocal: "Keep all this device's",
	/** Conflicts — resolve every conflict with the cloud version */
	conflictsKeepAllRemote: "Keep all the cloud's",
	/** Conflicts — resolve every conflict keeping both versions */
	conflictsKeepAllBoth: "Keep both for all",
	/** Conflicts — confirm title for resolving every conflict */
	conflictsResolveAllTitle: "Resolve every conflict?",
	/** Conflicts — confirm body, keeping the local versions */
	conflictsKeepAllLocalBody_one: "This device's version replaces the cloud's for {{count}} item.",
	/** Conflicts — confirm body, keeping the local versions */
	conflictsKeepAllLocalBody_other: "This device's version replaces the cloud's for {{count}} items.",
	/** Conflicts — confirm body, keeping the cloud versions */
	conflictsKeepAllRemoteBody_one:
		"The cloud's version replaces this device's for {{count}} item. This device's version goes to the pair's bin.",
	/** Conflicts — confirm body, keeping the cloud versions */
	conflictsKeepAllRemoteBody_other:
		"The cloud's version replaces this device's for {{count}} items. This device's versions go to the pair's bin.",
	/** Conflicts — confirm body, keeping both versions */
	conflictsKeepAllBothBody_one: "Both versions of {{count}} item are kept, this device's under a new name.",
	/** Conflicts — confirm body, keeping both versions */
	conflictsKeepAllBothBody_other: "Both versions of {{count}} items are kept, this device's under a new name.",
	/** Toast — resolving every conflict; count is how many are left */
	conflictsResolvingAll_one: "Resolving {{count}} conflict…",
	/** Toast — resolving every conflict; count is how many are left */
	conflictsResolvingAll_other: "Resolving {{count}} conflicts…",
	/** Toast — every conflict resolved to the local version */
	conflictsKeptAllLocal_one: "Kept this device's version of {{count}} item.",
	/** Toast — every conflict resolved to the local version */
	conflictsKeptAllLocal_other: "Kept this device's version of {{count}} items.",
	/** Toast — every conflict resolved to the cloud version */
	conflictsKeptAllRemote_one: "Kept the cloud's version of {{count}} item. This device's version is in the pair's bin.",
	/** Toast — every conflict resolved to the cloud version */
	conflictsKeptAllRemote_other: "Kept the cloud's version of {{count}} items. This device's versions are in the pair's bin.",
	/** Toast — every conflict resolved keeping both versions */
	conflictsKeptAllBoth_one: "Kept both versions of {{count}} item.",
	/** Toast — every conflict resolved keeping both versions */
	conflictsKeptAllBoth_other: "Kept both versions of {{count}} items.",
	/** Toast — conflicts a bulk resolution could not resolve; they stay listed */
	conflictsResolveAllFailed_one: "{{count}} conflict couldn't be resolved.",
	/** Toast — conflicts a bulk resolution could not resolve; they stay listed */
	conflictsResolveAllFailed_other: "{{count}} conflicts couldn't be resolved.",
	/** Conflict — the pair's own .filenignore, after it stopped only downloading */
	conflictRuleFileHint:
		"This is the pair's .filenignore. Its copy on this device was never uploaded while the pair only downloaded; keep both to merge the rules by hand.",
	/** Issues — held deletions section */
	heldTitle: "Held deletions",
	/** Issues — approve the held deletions */
	heldApprove: "Approve deletions",
	/** Held deletions — confirm title */
	heldApproveTitle: "Approve these deletions?",
	/** Held deletions — confirm body */
	heldApproveBody_one:
		"{{count}} item is deleted on the other side. This device's deletions go to the pair's bin, the cloud's to the cloud trash.",
	/** Held deletions — confirm body */
	heldApproveBody_other:
		"{{count}} items are deleted on the other side. This device's deletions go to the pair's bin, the cloud's to the cloud trash.",
	/** Held deletions — approved while the pair is paused */
	heldApprovedPaused: "Approved. Applies when you resume.",
	/** Issues — keep the held items instead of deleting them */
	heldRestore: "Keep them",
	/** Held deletions — keep confirm title */
	heldRestoreTitle: "Keep these items?",
	/** Held deletions — keep confirm body */
	heldRestoreBody_one:
		"{{count}} item deleted on one side is put back from the other side's copy, so it stays on both. Nothing is deleted.",
	/** Held deletions — keep confirm body */
	heldRestoreBody_other:
		"{{count}} items deleted on one side are put back from the other side's copy, so they stay on both. Nothing is deleted.",
	/** Toast — Filen is about to try to put the held items back; it may not be able to */
	heldRestored: "Keeping them. Filen tries to put them back on the side they were deleted from.",
	/** Held deletions — kept while the pair is paused */
	heldRestoredPaused: "Kept. Applies when you resume.",
	/** Held deletions — shown above the list: none of the approved deletions is applied yet; Filen applies them later without being asked again */
	heldApprovalRefused:
		"The deletions you approved aren't applied yet. Filen applies them on its own once it can trust what it reads from the cloud directory.",
	/** Held deletions — shown above the list: the deletions still listed were approved but not applied; possibly none was applied */
	heldApprovalPartial: "Some or all of the deletions you approved couldn't be applied, because parts of the directory couldn't be read.",
	/** Held deletions — shown above the list: the items the user chose to keep were not put back */
	heldRestoreRefused: "Filen couldn't put these items back, so their deletions are still held.",
	/** Held deletions — how many more are not listed */
	heldMore: "and {{count}} more",
	/** Held reason — a scan did not finish */
	heldScanIncomplete: "Filen held these deletions because a scan didn't finish.",
	/** Held reason — the first sync would delete */
	heldFirstSyncWithDeletions: "Filen held these deletions because they're part of this pair's first sync.",
	/** Held reason — the cloud side was not fully read */
	heldRemoteUnconverged: "Filen held these deletions because it hadn't fully read the cloud directory.",
	/** Held reason — the cloud directory was emptied */
	heldRemoteEmptied: "Filen held these deletions because the cloud directory was emptied.",
	/** Held reason — too many at once */
	heldExceededThreshold: "Filen held these deletions because there are unusually many at once.",
	/** Held reason — items the user chose to keep are not all back yet */
	heldRestoreUnfinished:
		"Filen held these deletions because putting back the items you kept hasn't finished. Keep them to try again, or approve the deletions.",
	/** Held deletions — the paths the scan couldn't read, which held the deletions */
	scanGapsTitle: "Not read in the last scan",
	/** Held deletions — paths past the listed ones */
	scanGapsMore: "and {{count}} more",
	/** Scan gap — unreadable; {{kind}} is the system's error name */
	scanGapUnreadable: "Couldn't be read ({{kind}}).",
	/** Scan gap — changed while it was read */
	scanGapChangedDuringScan: "Changed while Filen read it.",
	/** Scan gap — a name that isn't valid UTF-8 */
	scanGapNonUtf8Name: "Its name isn't valid text.",
	/** Halt — the device ran out of room */
	haltLocalStorageFull: "This device is out of space, so Filen held back what it would write.",
	/** Halt — the account ran out of storage */
	haltRemoteStorageFull: "Your Filen storage is full, so Filen held back what it would upload.",
	/** Halt — the server couldn't be reached */
	haltOffline: "Filen can't reach the server right now. It syncs again once it can.",
	/** Halt — the server's certificate failed the system's verification (an intercepting proxy or security software, or a certificate authority this device does not trust) */
	haltCertificateUnverified:
		"A secure connection to Filen couldn't be verified. A proxy or security software may be intercepting it, or this device is missing a certificate it needs. It syncs again once the connection can be verified.",
	/** Halt — the pair's cloud directory was deleted or moved to the trash */
	haltRemoteRootDeleted: "The cloud directory of this sync was deleted. Filen syncs again once it's restored from the trash.",
	/** Issues — unsyncable section */
	unsyncableTitle: "Can't be synced",
	/** Unsyncable — retry one item */
	unsyncableRetry: "Retry",
	/** Unsyncable — invalid local name */
	unsyncableInvalidName: "Its name isn't allowed in the cloud.",
	/** Unsyncable — kept failing */
	unsyncableRepeatedFailure: "It failed several times in a row.",
	/** Unsyncable — the cloud item cannot be decrypted */
	unsyncableRemoteUndecodable: "The cloud item can't be decrypted.",
	/** Unsyncable — invalid cloud name */
	unsyncableRemoteInvalidName: "Its cloud name isn't allowed on this device.",
	/** Unsyncable — the cloud name can't be stored on this device's file system; the system's reason follows */
	unsyncableRemoteNameNotStorable: "Its cloud name can't be stored on this device.",
	/** Unsyncable — its cloud parent is broken */
	unsyncableRemoteBrokenParent: "The cloud directory it's in can't be read.",
	/** Unsyncable — another local item in its directory has the same name ignoring case or Unicode form */
	unsyncableLocalNameCollision:
		"Another item in its directory on this device has the same name when case is ignored. Rename one of them; until then neither syncs or moves.",
	/** Unsyncable — another cloud item in its directory has the same name ignoring case or Unicode form */
	unsyncableRemoteNameCollision:
		"Another item in its cloud directory has the same name when case and Unicode form are ignored. Rename one of them; until then neither syncs or moves.",
	/** Unsyncable — the cloud file's content does not match its stored checksum, so it is not downloaded until it changes; the download's error follows */
	unsyncableRemoteContentHashMismatch: "Its cloud content doesn't match its stored checksum, so it isn't downloaded until it changes.",
	/** Issues — the muted section, collapsed by default, listing local directory symlinks whose directory syncs under another path; no issue */
	skippedSymlinksTitle_one: "Skipped symlink ({{count}})",
	/** Issues — the muted section, collapsed by default, listing local directory symlinks whose directory syncs under another path; no issue */
	skippedSymlinksTitle_other: "Skipped symlinks ({{count}})",
	/** Issues — under the skipped symlinks title: the directory a link leads to syncs once, under another path, and the link is left alone */
	skippedSymlinksDescription: "Synced once under another path.",
	/** Skipped symlink row — under the link's path, the path of the directory it leads to, relative to the synced directory; flip the arrow for right-to-left scripts */
	skippedSymlinkTarget: "→ {{target}}",
	/** Paged lists — load the next page */
	listLoadMore: "Load more",
	/** Paged lists — load failure */
	listLoadError: "Couldn't load this list.",
	/** Paged lists — empty */
	listEmpty: "Nothing here",

	// ── Ignored ─────────────────────────────────────────────────────────
	/** Ignored — this pair's ignored paths */
	ignoredTitle: "Ignored in this pair",
	/** Ignored — section description */
	ignoredDescription: "These paths aren't synced because a rule matches them.",
	/** Ignored — built-in rule */
	ignoredLevelDefault: "Built-in rule",
	/** Ignored — the user's device-wide rule */
	ignoredLevelUser: "Your rule",
	/** Ignored — a .filenignore file; {{dir}} is its directory in the pair */
	ignoredLevelFile: ".filenignore in {{dir}}",
	/** Ignored — the .filenignore in the pair's own directory */
	ignoredLevelFileRoot: ".filenignore in the pair's directory",
	/** Ignored — the path was synced before the rule */
	ignoredTracked: "Synced before",
	/** Device-wide ignore rules — title */
	userIgnoreTitle: "Ignore rules",
	/** Device-wide ignore rules — description */
	userIgnoreDescription: "Applies to every sync pair on this device. One rule per line, written like a .gitignore.",
	/** Device-wide ignore rules — the built-in rules, read-only */
	userIgnoreDefaults: "Built-in rules",
	/** Device-wide ignore rules — save */
	userIgnoreSave: "Save rules",
	/** Toast — rules saved */
	userIgnoreSaved: "Ignore rules saved",
	/** Device-wide ignore rules — a line that does not parse */
	userIgnoreInvalidLine: "Line {{line}} isn't a valid rule.",

	// ── Settings tab ────────────────────────────────────────────────────
	/** Settings — pair group */
	settingsGroupPair: "Pair",
	/** Settings — syncing group */
	settingsGroupSyncing: "Syncing",
	/** Settings — danger group */
	settingsGroupDanger: "Remove",
	/** Settings — name row */
	settingsName: "Name",
	/** Settings — save the name */
	settingsNameSave: "Rename",
	/** Settings — local directory row */
	settingsLocal: "Directory on this device",
	/** Settings — remote directory row */
	settingsRemote: "Directory in the cloud",
	/** Settings — show the local directory */
	settingsRevealAction: "Show",
	/** Settings — the pair's bin row */
	settingsBin: "Bin",
	/** Settings — the pair's bin description */
	settingsBinDescription:
		"Items the sync replaces or deletes on this device are filed by date in .filen-sync-trash in the pair's directory and deleted permanently after 30 days.",
	/** Settings — mode row */
	settingsMode: "Sync mode",
	/** Settings — pause row */
	settingsPause: "Pause syncing",
	/** Settings — pause row description */
	settingsPauseDescription: "A paused pair keeps its state and catches up when it resumes.",
	/** Settings — pause button */
	settingsPauseAction: "Pause",
	/** Settings — resume button */
	settingsResumeAction: "Resume",
	/** Settings — sync now row */
	settingsSyncNow: "Sync now",
	/** Settings — sync now row description */
	settingsSyncNowDescription: "Check both sides for changes right away.",
	/** Settings — remove row */
	settingsRemove: "Remove sync pair",
	/** Settings — remove row description */
	settingsRemoveDescription: "Stop syncing these directories. The files stay on both sides.",
	/** Settings — remove button */
	settingsRemoveAction: "Remove",

	// ── Remove dialog ───────────────────────────────────────────────────
	/** Remove dialog — title; {{name}} is the pair */
	removeTitle: "Remove {{name}}?",
	/** Remove dialog — body */
	removeBody: "Filen stops syncing this pair. The files stay on this device and in the cloud.",

	// ── Backlog dialog ──────────────────────────────────────────────────
	/** Backlog dialog — title */
	backlogTitle: "Leave backup mode",
	/** Backlog dialog — description */
	backlogDescription:
		"As a backup, this pair kept copies in the destination of files you deleted from the source. What should happen to them?",
	/** Backlog — propagate the deletions the backup held back */
	backlogPropagate: "Delete them from the destination",
	/** Backlog — propagate, description */
	backlogPropagateDescription: "The destination matches the source after the next sync. Large deletions still ask first.",
	/** Backlog — adopt the destination's standing copies */
	backlogAdoptDestination: "Keep them in the destination",
	/** Backlog — adopt, description */
	backlogAdoptDestinationDescription: "The kept copies stay where they are and are not deleted or copied back to the source.",
	/** Backlog dialog — confirm */
	backlogConfirm: "Change mode",

	// ── Review card ─────────────────────────────────────────────────────
	/** Review — title for a new pair */
	reviewTitleNew: "Before the first sync",
	/** Review — description for a new pair: what the check of the directory on this device found */
	surveyDescription:
		"This is what's in the directory on this device. Filen hasn't compared it with the cloud yet. Nothing changes until you start.",
	/** Check of a new pair's directory — title while it runs */
	surveyCheckingTitle: "Checking the directory",
	/** Check of a new pair's directory — description while it runs */
	surveyCheckingDescription: "A large directory can take a few minutes. Nothing is added yet.",
	/** Check of a new pair's directory — items found so far */
	surveyFound_one: "{{count}} item found",
	/** Check of a new pair's directory — items found so far */
	surveyFound_other: "{{count}} items found",
	/** Check of a new pair's directory — how many directories it holds */
	surveyDirectories_one: "{{count}} directory",
	/** Check of a new pair's directory — how many directories it holds */
	surveyDirectories_other: "{{count}} directories",
	/** Check of a new pair's directory — how many files it holds */
	surveyFiles_one: "{{count}} file",
	/** Check of a new pair's directory — how many files it holds */
	surveyFiles_other: "{{count}} files",
	/** Check of a new pair's directory — links that lead to a directory outside the chosen one; what is in it syncs too */
	surveyOutside_one: "{{count}} link leads outside this directory, and what it leads to syncs too",
	/** Check of a new pair's directory — links that lead to a directory outside the chosen one; what is in it syncs too */
	surveyOutside_other: "{{count}} links lead outside this directory, and what they lead to syncs too",
	/** Check of a new pair's directory — directories on another drive or a network share */
	surveyOtherDevice_one: "{{count}} directory is on another drive or a network share",
	/** Check of a new pair's directory — directories on another drive or a network share */
	surveyOtherDevice_other: "{{count}} directories are on another drive or a network share",
	/** Check of a new pair's directory — items the app may not read */
	surveyUnreadable_one: "{{count}} item can't be read and won't sync",
	/** Check of a new pair's directory — items the app may not read */
	surveyUnreadable_other: "{{count}} items can't be read and won't sync",
	/** Check of a new pair's directory — items whose name another one took, as they differ only by upper and lower case or accents */
	surveyCollisions_one: "{{count}} item won't sync because its name is too similar to another",
	/** Check of a new pair's directory — items whose name another one took, as they differ only by upper and lower case or accents */
	surveyCollisions_other: "{{count}} items won't sync because their names are too similar to others",
	/** Check of a new pair's directory — items whose name the cloud does not allow */
	surveyInvalidNames_one: "{{count}} item has a name that isn't allowed in the cloud and won't sync",
	/** Check of a new pair's directory — items whose name the cloud does not allow */
	surveyInvalidNames_other: "{{count}} items have names that aren't allowed in the cloud and won't sync",
	/** Check of a new pair's directory — ignore rules that could not be used */
	surveyRuleErrors_one: "{{count}} ignore rule isn't valid and has no effect",
	/** Check of a new pair's directory — ignore rules that could not be used */
	surveyRuleErrors_other: "{{count}} ignore rules aren't valid and have no effect",
	/** Check of a new pair's directory — links that lead back to a parent directory */
	surveyLoops_one: "{{count}} link leads back to a parent directory and is skipped",
	/** Check of a new pair's directory — links that lead back to a parent directory */
	surveyLoops_other: "{{count}} links lead back to a parent directory and are skipped",
	/** Check of a new pair's directory — items the user's own ignore rules hide */
	surveyIgnored_one: "{{count}} item is hidden by your ignore rules",
	/** Check of a new pair's directory — items the user's own ignore rules hide */
	surveyIgnored_other: "{{count}} items are hidden by your ignore rules",
	/** Check of a new pair's directory — in a list of items that can't be read: the chosen directory itself */
	surveyRootEntry: "This directory",
	/** Check of a new pair's directory — some of it could not be read; how much is unknown */
	surveyIncomplete: "Some of this directory couldn't be read, so deletions may be held",
	/** Check of a new pair's directory — the cloud directory could not be checked, for example offline */
	surveyRemoteUnverified: "The cloud directory couldn't be checked",
	/** Check of a new pair's directory — under an item whose name is too similar to another: {{path}} is the one that syncs */
	surveyCollisionWith: "Too similar to {{path}}",
	/** Review — title for a pair moved from the previous desktop app */
	reviewTitleMigrated: "Check this pair before it starts",
	/** Review — description for a moved pair */
	reviewDescriptionMigrated:
		"Filen brought this pair over from the previous desktop app and kept it paused, because its first sync would replace a lot of what is already on the other side.",
	/** Review — title after the sync state was rebuilt */
	reviewTitleBaselineReset: "Check this pair before it starts again",
	/** Review — description after the sync state was rebuilt */
	reviewDescriptionBaselineReset:
		"Filen had to rebuild this pair's sync state, so it kept the pair paused until you check its next sync.",
	/** Finding — uploads */
	findingUploads: "It uploads more than a few small files.",
	/** Finding — downloads */
	findingDownloads: "It downloads more than a few small files.",
	/** Finding — conflicts */
	findingConflicts: "Some items changed on both sides.",
	/** Finding — held deletions */
	findingHeldDeletions: "It deletes items.",
	/** Finding — refused */
	findingRefused: "It can't sync as it is.",
	/** Finding — unconverged */
	findingUnconverged: "Filen hadn't fully read the cloud directory yet.",
	/** Finding — a one-way pair moved from the previous app would overwrite many files on its destination */
	findingOverwrites: "It overwrites a lot of files already on the other side.",
	/** Review — changes count */
	reviewActions_one: "{{count}} change",
	/** Review — changes count */
	reviewActions_other: "{{count}} changes",
	/** Review — bytes to upload */
	reviewUpload: "{{size}} to upload",
	/** Review — bytes to download */
	reviewDownload: "{{size}} to download",
	/** Review — held deletions count */
	reviewHeld_one: "{{count}} deletion held for approval",
	/** Review — held deletions count */
	reviewHeld_other: "{{count}} deletions held for approval",
	/** Review — conflicts count */
	reviewConflicts_one: "{{count}} conflict",
	/** Review — conflicts count */
	reviewConflicts_other: "{{count}} conflicts",
	/** Review — unsyncable count */
	reviewUnsyncable_one: "{{count}} item can't be synced",
	/** Review — unsyncable count */
	reviewUnsyncable_other: "{{count}} items can't be synced",
	/** Review — local symlinks to a directory inside the synced directory, skipped because that directory syncs under its own path; no problem */
	reviewSkippedSymlinks_one: "{{count}} symlink skipped",
	/** Review — local symlinks to a directory inside the synced directory, skipped because that directory syncs under its own path; no problem */
	reviewSkippedSymlinks_other: "{{count}} symlinks skipped",
	/** Review — ignored count */
	reviewIgnored_one: "{{count}} item ignored",
	/** Review — ignored count */
	reviewIgnored_other: "{{count}} items ignored",
	/** Refusal — two cloud items map to one local path */
	refusedRemoteCollision: "Two items in the cloud directory would get the same name on this device. Rename one of them first.",
	/** Refusal — two local items map to one cloud path */
	refusedLocalCollision: "Two items in this directory would get the same name in the cloud. Rename one of them first.",
	/** Review — no plan yet */
	reviewUnconverged: "Filen is still reading the cloud directory, so what the first sync does isn't known yet.",
	/** Review — a very large first sync; {{formatted}} is the formatted number of changes */
	reviewLarge: "This sync makes {{formatted}} changes. It can take a long time and use a lot of bandwidth.",
	/** Review — start */
	reviewStart: "Start syncing",
	/** Review — keep paused */
	reviewKeepPaused: "Keep paused",
	/** Review — remove */
	reviewRemove: "Remove pair",
	/** Review — show what the plan does */
	reviewShowDetails: "Show changes",
	/** Review — fetch a new preview */
	reviewRefresh: "Refresh",
	/** Review — plan lists accessible name */
	reviewListsLabel: "Planned changes",
	/** Plan list — changes */
	planListActions: "Changes",
	/** Plan list — held deletions */
	planListHeld: "Held deletions",
	/** Plan list — conflicts */
	planListConflicts: "Conflicts",
	/** Plan list — unsyncable */
	planListUnsyncable: "Can't be synced",
	/** Plan list — local symlinks to a directory inside the synced directory, which syncs under its own path */
	planListSkippedSymlinks: "Skipped symlinks",
	/** Plan list — ignored */
	planListIgnored: "Ignored",
	/** Plan action — upload */
	actionUpload: "Upload",
	/** Plan action — download */
	actionDownload: "Download",
	/** Plan action — create a cloud directory */
	actionCreateRemoteDirectory: "Create in the cloud",
	/** Plan action — create a local directory */
	actionCreateLocalDirectory: "Create on this device",
	/** Plan action — move in the cloud */
	actionMoveRemote: "Move in the cloud",
	/** Plan action — move on this device */
	actionMoveLocal: "Move on this device",
	/** Plan action — cloud trash */
	actionTrashRemote: "Move to the cloud trash",
	/** Plan action — local delete */
	actionDeleteLocal: "Delete on this device",
	/** Plan action — already the same on both sides */
	actionAdoptBaseline: "Already the same",

	// ── Errors ──────────────────────────────────────────────────────────
	/** Error — the sync process is not running */
	errorHostUnavailable: "Sync isn't running right now.",
	/** Error — no answer in time */
	errorTimeout: "Sync didn't answer in time. Try again.",
	/** Error — the session was rejected */
	errorUnauthenticated: "Your session expired. Sign in again.",
	/** Error — unknown pair */
	errorPairNotFound: "This sync pair no longer exists.",
	/** Error — the preview expired */
	errorPlanExpired: "This preview expired. Try again to refresh it.",
	/** Error — the chosen local directory expired */
	errorRootExpired: "The chosen directory expired. Choose it again.",
	/** Error — the local directory was refused */
	errorRootRefused: "This directory can't be synced.",
	/** Error — the local directory is gone */
	errorLocalRootMissing: "The directory on this device is missing.",
	/** Toast — the pair's bin can't be shown because nothing was moved to it yet */
	errorBinMissing: "This pair's bin is empty.",
	/** Error — the local directory's path has characters sync can't read */
	errorLocalRootUnsupported: "The path of the directory on this device can't be read. Rename it or choose another.",
	/** Error — another directory took the place of the chosen one after it was checked */
	errorLocalRootChanged: "The directory on this device was replaced. Choose it again.",
	/** Error — the cloud directory is gone */
	errorRemoteRootMissing: "The cloud directory no longer exists.",
	/** Error — local directory used by another pair */
	errorLocalRootInUse: "Another sync pair already uses this directory.",
	/** Error — local directory inside another pair */
	errorLocalRootNested: "This directory is inside another sync pair's directory.",
	/** Error — local directory contains another pair */
	errorLocalRootContains: "This directory contains another sync pair's directory.",
	/** Error — cloud directory used by another pair */
	errorRemoteRootInUse: "Another sync pair already uses this cloud directory.",
	/** Error — cloud directory inside another pair */
	errorRemoteRootNested: "This cloud directory is inside another sync pair's cloud directory.",
	/** Error — cloud directory contains another pair */
	errorRemoteRootContains: "This cloud directory contains another sync pair's cloud directory.",
	/** Error — the mode change cannot apply */
	errorModeConflict: "The pair can't switch to this mode right now.",
	/** Error — an ignore rule does not parse */
	errorInvalidIgnore: "An ignore rule isn't valid.",
	/** Error — the chosen resolution can't clear this conflict (a backup's file-versus-directory conflict) */
	errorResolutionRefused: "In this sync mode, this choice can't resolve a conflict between a file and a directory. Choose another.",
	/** Error — the check of a new pair's directory no longer counts (sync restarted) */
	errorPreparationExpired: "Check the directory again before you start syncing.",
	/** Error — the check of a new pair's directory was canceled */
	errorCanceled: "Canceled.",
	/** Error — anything else */
	errorUnknown: "Something went wrong with sync.",

	// ── Local directory problems and warnings ───────────────────────────
	/** Local directory refused — not a directory */
	problemNotDirectory: "This isn't a directory.",
	/** Local directory refused — read-only */
	problemNotWritable: "Filen can't write to this directory.",
	/** Local directory refused — a drive's root */
	problemFilesystemRoot: "A whole drive can't be synced. Choose a directory on it.",
	/** Local directory refused — the home directory itself */
	problemHomeDirectory: "Your home directory can't be synced. Choose a directory inside it.",
	/** Local directory refused — app data */
	problemAppData: "Directories that apps keep their data in can't be synced.",
	/** Local directory refused — temporary files */
	problemTemporary: "Temporary directories can't be synced.",
	/** Local directory refused — inside another pair */
	problemInsidePair: "This directory is inside another sync pair's directory.",
	/** Local directory refused — contains another pair */
	problemContainsPair: "This directory contains another sync pair's directory.",
	/** Local directory refused — inside a network drive */
	problemInsideMount: "This directory is inside a Filen network drive.",
	/** Local directory refused — contains a network drive */
	problemContainsMount: "This directory contains a Filen network drive.",
	/** Local directory refused — inside or around the directory Filen in File Explorer uses (Windows) */
	problemFileProviderRoot: "This directory overlaps the Filen directory File Explorer shows.",
	/** Local directory warning — iCloud Drive */
	warningICloud: "This directory is in iCloud Drive. iCloud and Filen would both sync its files, which can cause conflicts.",
	/** Local directory warning — another cloud app (macOS CloudStorage) */
	warningCloudStorage: "Another cloud storage app syncs this directory. Both apps would sync its files, which can cause conflicts.",
	/** Local directory warning — OneDrive */
	warningOneDrive: "This directory is in OneDrive. OneDrive and Filen would both sync its files, which can cause conflicts.",

	// ── Add-pair dialog ─────────────────────────────────────────────────
	/** Add — step counter */
	addStep: "Step {{step}} of {{total}}",
	/** Add — local step title */
	addLocalTitle: "Directory on this device",
	/** Add — local step description */
	addLocalDescription: "Choose the directory to keep in sync.",
	/** Add — choose the local directory */
	addChooseLocal: "Choose directory",
	/** Add — choose a different local directory */
	addChooseOtherLocal: "Choose another",
	/** Add — remote step title */
	addRemoteTitle: "Directory in the cloud",
	/** Add — remote step description */
	addRemoteDescription:
		"Open the directory in your Cloud Drive to sync with, or choose your whole drive. Double-click a directory to open it.",
	/** Add — remote filter placeholder */
	addRemoteFilter: "Filter directories",
	/** Add — the remote pick */
	addRemotePick: "Syncs with {{name}}",
	/** Add — no remote picked yet */
	addRemotePickNone: "Open a directory to sync with, or choose your whole drive.",
	/** Add — pick the whole drive as the remote */
	addRemoteWholeDrive: "Sync my whole drive",
	/** Add — the whole drive is picked as the remote */
	addRemoteWholeDriveWarning: "The first sync lists your entire drive, which can take a long time and a lot of memory.",
	/** Add — mode step title */
	addModeTitle: "Sync mode",
	/** Add — mode step description */
	addModeDescription: "Choose how changes move between the two directories. You can change this later.",
	/** Add — name step title */
	addNameTitle: "Name",
	/** Add — name step description */
	addNameDescription: "Shown in the sync list.",
	/** Add — next step */
	addNext: "Next",
	/** Add — previous step */
	addBack: "Back",
	/** Add — check the directory on this device, the step before the sync starts */
	addCheck: "Check directory",
	/** Toast — the pair started */
	addStarted: "Sync started",
	/** Toast — the pair was added but could not start */
	addNotStarted: "The sync pair was added but couldn't start. Resume it to try again.",
	/** Add — eyebrow of the dialog that moves a pair to another cloud directory */
	replaceRemoteTitle: "Choose another cloud directory",
	/** Add — confirm the cloud directory a pair moves to */
	replaceRemoteConfirm: "Use this directory",
	/** Add — toast: the pair was removed but could not be added on the new cloud directory; {{reason}} is the error */
	replaceRemoteRemoved: "The sync pair was removed but couldn't be added on the new cloud directory: {{reason}}",
	/** Add — description once a pair moved to another cloud directory and waits to be started */
	replaceRemoteReady: "The sync pair is set up with the new cloud directory. Start it when you're ready.",
	/** Add — under that description */
	replaceRemoteReviewNote:
		"The old sync pair is already removed. Closing without starting leaves no sync pair; the files on this device stay.",
	/** Add — toast: the review of a move to another cloud directory was closed without starting */
	replaceRemoteCancelled: "The sync pair was removed. The files on this device are kept, and you can set up the sync again anytime.",
	// Keyboard shortcuts (Settings → Keyboard and the ? dialog)
	/** Keyboard shortcut — opens the add-pair dialog */
	syncCommandAddPair: "Add sync pair",
	/** Keyboard shortcut — opens the pair above the open one in the sidebar */
	syncCommandPreviousPair: "Previous sync pair",
	/** Keyboard shortcut — opens the pair below the open one in the sidebar */
	syncCommandNextPair: "Next sync pair",
	/** Keyboard shortcut — pauses the open pair, or resumes it when paused */
	syncCommandTogglePause: "Pause or resume sync pair",
	/** Keyboard shortcut — runs the open pair's sync right away */
	syncCommandSyncNow: "Sync pair now",
	/** Keyboard shortcut — asks to remove the open pair */
	syncCommandRemovePair: "Remove sync pair",
	/** Keyboard shortcut — starts a pair kept paused for review */
	syncCommandStartReview: "Start reviewed sync pair",
	/** Keyboard shortcut — saves the ignore rules being edited */
	syncCommandSaveIgnoreRules: "Save ignore rules",
	/** Keyboard shortcuts list — where the shortcut works: in the ignore rules editor */
	syncCommandHintIgnoreEditor: "In the ignore rules editor",
	/** Keyboard shortcut — shows the open pair's Activity tab */
	syncCommandTabActivity: "Show sync activity",
	/** Keyboard shortcut — shows the open pair's Issues tab */
	syncCommandTabIssues: "Show sync issues",
	/** Keyboard shortcut — shows the open pair's Ignored tab */
	syncCommandTabIgnored: "Show ignored items",
	/** Keyboard shortcut — shows the open pair's Settings tab */
	syncCommandTabSettings: "Show sync pair settings"
} as const
