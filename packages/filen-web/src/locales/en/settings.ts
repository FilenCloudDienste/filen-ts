import { settingsStorage } from "@/locales/en/settings/storage"
import { settingsAnnouncements } from "@/locales/en/settings/announcements"
import { settingsLanguage } from "@/locales/en/settings/language"
import { settingsAccountFixes } from "@/locales/en/settings/accountFixes"
import { settingsBilling } from "@/locales/en/settings/billing"
import { settingsDesktopPrefs } from "@/locales/en/settings/desktopPrefs"
import { settingsOffice } from "@/locales/en/settings/office"
import { settingsOfficePdf } from "@/locales/en/settings/officePdf"
import { settingsKeyboard } from "@/locales/en/settings/keyboard"
import { settingsAudio } from "@/locales/en/settings/audio"
import { settingsAssistant } from "@/locales/en/settings/assistant"
// English source catalog — "settings" namespace: the settings sidebar (Account / Security /
// Appearance / Events / Billing sections) plus the Account and Appearance section content. The
// "auth" namespace keeps the Security section's own copy (forms, dialogs, row titles it already had);
// this namespace only adds that page's group titles and row-layout labels, and never duplicates
// those keys. Same typed-catalog rules as every other namespace:
// flat `as const` object, camelCase keys, no literal '.' or ':' (real i18next namespaces,
// keySeparator/nsSeparator both ON).
export const settings = {
	// ── Sidebar section nav ────────────────────────────────────────────
	/** Settings sidebar — Account section nav label and that section's page heading */
	settingsSectionAccount: "Account",
	/** Settings sidebar — Security section nav label and that section's page heading */
	settingsSectionSecurity: "Security",
	/** Settings sidebar — Appearance section nav label and that section's page heading */
	settingsSectionAppearance: "Appearance",
	/** Settings sidebar — Keyboard section nav label and that section's page heading */
	settingsSectionKeyboard: "Keyboard",
	/** Settings sidebar — Events section nav label and that section's page heading */
	settingsSectionEvents: "Events",
	/** Settings sidebar — Billing section nav label and that section's page heading */
	settingsSectionBilling: "Billing",
	/** Settings sidebar — Advanced section nav label and that section's page heading */
	settingsSectionAdvanced: "Advanced",
	/** Settings sidebar — Desktop section nav label and that section's page heading (desktop app only) */
	settingsSectionDesktop: "Desktop",

	// ── Sidebar search ───────────────────────────────────────────────────
	/** Settings sidebar — placeholder and accessible name of the search box above the section list */
	settingsSearchPlaceholder: "Search settings",
	/** Settings sidebar — accessible name of the list of settings matching the search */
	settingsSearchResultsLabel: "Matching settings",
	/** Settings sidebar — shown in place of the results when no setting matches the search */
	settingsSearchNoResults: "No matching settings",
	/** Account, Billing and Security pages — error-state title when the account query (getUserInfo) fails to load; paired with common:tryAgain */
	settingsAccountLoadError: "Couldn't load your account",

	// ── Page layout: group titles and shared row actions ──────────────────────
	/** Group titles — small uppercase labels above each panel of rows */
	settingsGroupProfile: "Profile",
	settingsGroupYourData: "Your data",
	settingsGroupGeneral: "General",
	settingsGroupSignIn: "Sign-in",
	settingsGroupRecovery: "Recovery",
	settingsGroupPlan: "Plan",
	/** Account and Security pages — the irreversible, account-wide actions */
	settingsGroupDangerZone: "Danger zone",
	/** Row button that opens a dialog to change the value the row shows (email, password); its accessible name is the specific action */
	settingsRowChangeAction: "Change…",
	/** Row button that opens a dialog to edit several fields at once */
	settingsRowEditAction: "Edit…",

	// ── Account: avatar ──────────────────────────────────────────────────────
	/** Profile header — accessible name of the avatar, which is itself the button that opens the file picker */
	settingsAvatarChangeAction: "Change picture",
	settingsAvatarUploadSuccess: "Your profile picture has been updated.",
	/** Avatar upload — rejected file type (only JPEG/PNG accepted, mirrors the file input's own `accept`) */
	settingsAvatarInvalidType: "Please choose a JPEG or PNG image.",
	/** Avatar upload — rejected file size; {{max}} is a pre-formatted byte size (e.g. "2 MB") */
	settingsAvatarTooLarge: "Images must be smaller than {{max}}.",
	/** Avatar upload — rejected pixel dimensions: too many pixels, or one side more than 100 times the other */
	settingsAvatarInvalidDimensions: "This image has more than 16 megapixels or is extremely long and thin. Please choose another one.",

	// ── Account: email ───────────────────────────────────────────────────────
	settingsEmailTitle: "Email address",
	settingsEmailDescription: "The address you sign in with",
	settingsChangeEmailAction: "Change email",
	settingsChangeEmailNew: "New email",
	settingsChangeEmailConfirm: "Confirm new email",
	settingsChangeEmailPassword: "Password",
	settingsChangeEmailInvalid: "Enter a valid email address.",
	settingsChangeEmailMismatch: "The email addresses don't match.",
	/** Change-email dialog — success toast; {{email}} is the new address the confirmation link was sent to. Nothing changes until the user clicks that link */
	settingsChangeEmailSuccess:
		"We have sent a confirmation email to {{email}} if it can be used. Please click the link in the email to confirm your new email address. Make sure to also check your spam folder.",

	// ── Account: nickname ────────────────────────────────────────────────────
	settingsNicknameTitle: "Nickname",
	settingsNicknameDescription: "An optional display name shown to your contacts instead of your email",
	settingsNicknamePlaceholder: "No nickname set",
	settingsNicknameSave: "Save",
	settingsNicknameSuccess: "Your nickname has been updated.",

	// ── Account: personal information ────────────────────────────────────────
	settingsPersonalTitle: "Personal information",
	settingsPersonalDescription: "Optional billing/invoice details — never shown to other users",
	/** Accessible name of the personal-information row's "Edit…" button */
	settingsPersonalEditAction: "Edit personal information",
	settingsPersonalFirstName: "First name",
	settingsPersonalLastName: "Last name",
	settingsPersonalCompanyName: "Company name",
	settingsPersonalVatId: "VAT ID",
	settingsPersonalStreet: "Street",
	settingsPersonalStreetNumber: "Street number",
	settingsPersonalCity: "City",
	settingsPersonalPostalCode: "Postal code",
	settingsPersonalCountry: "Country",
	/** Personal-info country select — the sentinel item that clears the field, and the trigger's own placeholder */
	settingsPersonalCountryUnset: "Not set",
	settingsPersonalSave: "Save",
	settingsPersonalSuccess: "Your personal information has been updated.",

	// ── Account: storage breakdown ───────────────────────────────────────────
	settingsStorageTitle: "Storage",
	settingsStorageFiles: "Files",
	settingsStorageVersioned: "Versioned files",
	settingsStorageFree: "Free",

	// ── Security: row-layout labels (the rest of the page's copy lives in "auth") ──
	/** Password row title; the row's button opens the "auth:changePasswordTitle" dialog */
	settingsPasswordRowTitle: "Password",
	/** Two-factor row — current state, shown beside the row's button */
	settingsTwoFactorOn: "On",
	settingsTwoFactorOff: "Off",
	/** Two-factor row button that opens the setup dialog (QR code + secret) */
	settingsTwoFactorSetUpAction: "Set up…",
	settingsTwoFactorSetUpDescription:
		"Scan this QR code with your authenticator app, or copy the secret into it, then continue to enter the code it shows.",
	/** Setup dialog button — closes it and opens the code prompt that actually enables two-factor */
	settingsTwoFactorContinue: "Continue",
	settingsMasterKeysRowTitle: "Master keys",
	/** Master-keys row button; its accessible name is "auth:exportMasterKeysAction" */
	settingsMasterKeysExportAction: "Export…",

	// ── Account: GDPR export ─────────────────────────────────────────────────
	settingsGdprTitle: "Export your data",
	settingsGdprDescription: "Download a copy of your account and activity data as a JSON file",
	settingsGdprExportAction: "Export data",
	settingsGdprSuccess: "Your data export has started downloading.",

	// ── Appearance: theme ────────────────────────────────────────────────────
	settingsThemeTitle: "Theme",
	settingsThemeDescription: "Choose how Filen looks on this device",
	settingsThemeLight: "Light",
	settingsThemeDark: "Dark",
	settingsThemeSystem: "System",

	// ── Appearance: icon rail order ──────────────────────────────────────────
	settingsRailTitle: "Navigation",
	settingsRailDescription:
		"Drag the icons in the bar on the far left to reorder them, or press Alt+Up/Down on a focused icon. The order is saved on this device.",
	settingsRailReset: "Reset order",
	settingsRailResetDescription: "Put the navigation icons back in their default order",
	settingsRailResetSuccess: "Navigation order reset",

	// ── Appearance: drive sort/view memory ───────────────────────────────────
	settingsDriveMemoryTitle: "Cloud Drive organization",
	settingsDriveMemoryDescription: "Control how sort order and view mode are remembered across directories",
	settingsRememberSortPerDirectory: "Remember sort per directory",
	settingsRememberSortPerDirectoryDescription: "Keep a separate sort order for each directory, instead of one order everywhere",
	settingsResetSort: "Reset sort",
	settingsResetSortDescription: "Reset the global sort order and clear every saved per-directory override",
	settingsResetSortConfirmBody: "This resets the global sort order and clears every saved per-directory override. This cannot be undone.",
	settingsResetSortSuccess: "Sort order has been reset.",
	settingsRememberViewPerDirectory: "Remember view mode per directory",
	settingsRememberViewPerDirectoryDescription: "Keep a separate list/grid view for each directory, instead of one view everywhere",
	settingsResetView: "Reset view",
	settingsResetViewDescription: "Reset the global view mode and clear every saved per-directory override",
	settingsResetViewConfirmBody: "This resets the global view mode and clears every saved per-directory override. This cannot be undone.",
	settingsResetViewSuccess: "View mode has been reset.",

	// ── Appearance: start screen ──────────────────────────────────────────────
	settingsStartScreenTitle: "Start screen",
	settingsStartScreenDescription: "Choose which section Filen opens to when it starts",
	settingsStartScreenDrive: "Cloud Drive",
	settingsStartScreenNotes: "Notes",
	settingsStartScreenChats: "Chats",
	settingsStartScreenContacts: "Contacts",

	// ── Account: preferences (versioning / login alerts) ────────────────────
	settingsPreferencesTitle: "Preferences",
	settingsVersioningTitle: "File versioning",
	settingsVersioningDescription: "Keep previous versions of files when they're overwritten",
	settingsLoginAlertsTitle: "Login alerts",
	settingsLoginAlertsDescription: "Get an email whenever a new device signs in to your account",

	// ── Account: destructive data controls ──────────────────────────────
	settingsDeleteAllVersionsTitle: "Delete all versioned files",
	/** Delete-versions row description, one versioned file; {{count}} is the number of versioned files, {{size}} a pre-formatted byte size */
	settingsDeleteAllVersionsDescription_one: "Permanently delete {{count}} versioned file, freeing up {{size}}. This cannot be undone.",
	/** Delete-versions row description; {{count}} is the number of versioned files, {{size}} a pre-formatted byte size */
	settingsDeleteAllVersionsDescription_other: "Permanently delete {{count}} versioned files, freeing up {{size}}. This cannot be undone.",
	settingsDeleteAllVersionsSubmit: "Delete versioned files",
	/** Delete-versions confirm dialog — the phrase the user must type EXACTLY (character for character, including case) to confirm; translate as a short, natural phrase a user can type in your language, different from settingsDeleteAllItemsTypedConfirmPhrase — it is compared verbatim against what they type */
	settingsDeleteAllVersionsTypedConfirmPhrase: "DELETE VERSIONS",
	/** {{phrase}} interpolates settingsDeleteAllVersionsTypedConfirmPhrase */
	settingsDeleteAllVersionsConfirmBody: 'Type "{{phrase}}" below to permanently delete every versioned file. This cannot be undone.',
	settingsDeleteAllVersionsSuccess: "All versioned files have been deleted.",
	settingsDeleteAllItemsTitle: "Delete all files and directories",
	/** Delete-everything row description; {{size}} is a pre-formatted byte size */
	settingsDeleteAllItemsDescription:
		"Permanently delete every file and directory in your account ({{size}} total). This cannot be undone.",
	settingsDeleteAllItemsSubmit: "Delete everything",
	/** Delete-everything confirm dialog — the phrase the user must type EXACTLY (character for character, including case) to confirm; translate as a short, natural phrase a user can type in your language, different from settingsDeleteAllVersionsTypedConfirmPhrase — it is compared verbatim against what they type */
	settingsDeleteAllItemsTypedConfirmPhrase: "DELETE EVERYTHING",
	/** {{phrase}} interpolates settingsDeleteAllItemsTypedConfirmPhrase */
	settingsDeleteAllItemsConfirmBody: 'Type "{{phrase}}" below to permanently delete every file and directory. This cannot be undone.',
	settingsDeleteAllItemsSuccess: "Everything has been deleted.",

	// ── Billing ───────────────────────────────────────────────────────────
	/** Tier label rule (account-plans-stack): derived from isProAccount(subs) only, never a raw plan name or isPremium */
	settingsBillingTierFree: "Free",
	settingsBillingTierPro: "Pro",
	settingsBillingCurrentPlanTitle: "Current plan",
	settingsBillingSubscriptionsTitle: "Subscriptions",
	settingsBillingSubscriptionsDescription: "Every plan contributing to your account's total storage",
	settingsBillingSubscriptionsEmptyTitle: "No subscriptions",
	settingsBillingSubscriptionsEmptyDescription: "Active subscriptions will be listed here.",
	settingsBillingInvoicesTitle: "Invoices",
	settingsBillingInvoicesDescription: "Your billing history",
	settingsBillingInvoicesEmptyTitle: "No invoices",
	settingsBillingInvoicesEmptyDescription: "Invoices will be listed here once you have a paid subscription.",
	settingsBillingColumnPlan: "Plan",
	settingsBillingColumnStorage: "Storage",
	settingsBillingColumnCost: "Cost",
	settingsBillingColumnStarted: "Started",
	settingsBillingColumnDate: "Date",
	settingsBillingColumnGateway: "Method",
	settingsBillingColumnStatus: "Status",
	settingsBillingStatusActive: "Active",
	settingsBillingStatusCancelled: "Cancelled",
	settingsBillingStatusPending: "Pending",
	settingsBillingReferralTitle: "Invite friends",
	settingsBillingReferralLinkLabel: "Your referral link",
	/** One referral; {{earned}} is a pre-formatted byte size, {{count}} the number of people referred */
	settingsBillingReferralEarned_one: "{{earned}} earned from {{count}} referral",
	/** {{earned}} is a pre-formatted byte size, {{count}} the number of people referred */
	settingsBillingReferralEarned_other: "{{earned}} earned from {{count}} referrals",
	settingsBillingReferralCopy: "Copy link",
	settingsBillingReferralCopied: "Referral link copied to clipboard.",

	// ── Advanced: web transfer limits ────────────────────────────────────────
	/** Advanced group — scoped explicitly to THIS browser tab's own uploads/downloads, since the same
	 *  app also serves as the Electron desktop frontend, whose sync and network drives carry their own settings */
	settingsAdvancedTransferTitle: "Transfers",
	settingsAdvancedTransferDescription:
		"How fast Filen uploads and downloads in this browser. Desktop sync and network drives have their own settings.",
	/** Select row — the transfer preset, one of the named speeds below */
	settingsAdvancedTransferPreset: "Speed",
	/** Transfer preset: one file at a time, for slow or unstable connections */
	settingsAdvancedPresetSlowConnection: "Gentle",
	/** Transfer preset: two files at a time with little memory */
	settingsAdvancedPresetBatterySaver: "Light",
	settingsAdvancedPresetBalanced: "Balanced",
	/** Transfer preset: six files at a time, for fast connections */
	settingsAdvancedPresetPerformance: "Fast",
	/** Transfer preset: every file at once, as fast as the connection allows */
	settingsAdvancedPresetMaximum: "Fastest",
	/** Transfer preset: a number of parallel pieces per file the user entered themselves under Advanced; shown, never picked, in the Speed select */
	settingsAdvancedPresetCustom: "Custom",
	/** Number input under the Transfers card's Advanced section: how many pieces (chunks) of each file upload or download at once */
	settingsAdvancedTransferChunks: "Parallel pieces per file",
	/** Description under Parallel pieces per file */
	settingsAdvancedTransferChunksDescription:
		"How many pieces of each file move at once. Fewer is steadier on slow or unstable connections.",
	/** Under the Speed select while Gentle is chosen (files at once has its own row, so no file count here) */
	settingsTransferSpeedDescriptionGentle: "Slow and steady. For slow or unstable connections.",
	/** Under the Speed select while Light is chosen */
	settingsTransferSpeedDescriptionLight: "Uses little memory. Easy on battery and older devices.",
	/** Under the Speed select while Balanced is chosen */
	settingsTransferSpeedDescriptionBalanced: "Right for most connections.",
	/** Under the Speed select while Fast is chosen */
	settingsTransferSpeedDescriptionFast: "For fast, stable connections.",
	/** Under the Speed select while Fastest is chosen */
	settingsTransferSpeedDescriptionFastest: "As fast as your connection allows.",
	/** Under the Speed select while a custom number of parallel pieces is set under Advanced */
	settingsTransferSpeedDescriptionCustom: "Your own number of parallel pieces per file, set under Advanced.",
	/** Segmented row: how many files upload or download at the same time */
	settingsTransferFilesAtOnce: "Files at once",
	/** Description under Files at once */
	settingsTransferFilesAtOnceDescription: "How many files upload or download at the same time. The others wait their turn.",
	/** Files at once segment that follows the chosen speed; {{value}} is the number of files that speed runs at once (a digit, not a plural) */
	settingsTransferFilesAtOnceAuto: "Auto ({{value}})",
	/** Files at once segment that follows the chosen speed, while that speed has no limit on files at once */
	settingsTransferFilesAtOnceAutoNoLimit: "Auto (no limit)",
	/** Select row — the highest upload speed */
	settingsTransferUploadLimit: "Upload limit",
	/** Select row — the highest download speed */
	settingsTransferDownloadLimit: "Download limit",
	/** Upload or download limit option: no limit */
	settingsTransferLimitUnlimited: "Unlimited",
	/** Upload or download limit option; {{value}} is a whole number of megabytes per second */
	settingsTransferLimitMbps: "{{value}} MB/s",
	/** Last Files at once segment and last upload or download limit option: reveals a field for a number of the user's own */
	settingsTransferCustom: "Custom",
	/** Accessible name of the field the Custom Files at once segment reveals */
	settingsTransferFilesAtOnceCustomField: "Custom number of files at once",
	/** Unit after the field the Custom Files at once segment reveals: the number typed is a count of files */
	settingsTransferFilesAtOnceUnit: "files",
	/** Accessible name of the field the Custom upload limit option reveals */
	settingsTransferUploadLimitCustomField: "Custom upload limit in MB/s",
	/** Accessible name of the field the Custom download limit option reveals */
	settingsTransferDownloadLimitCustomField: "Custom download limit in MB/s",
	/** Unit after the field the Custom upload or download limit option reveals: megabytes per second */
	settingsTransferLimitUnitMbps: "MB/s",
	/** Button that opens the Transfers card's collapsed section of finer settings */
	settingsTransferAdvanced: "Advanced",
	/** Placeholder of the empty Parallel pieces per file input: the chosen speed decides */
	settingsTransferPiecesAutomatic: "Automatic",
	/** Toast: a stored transfer preset could not be applied to the running client; it applies the next time Filen starts */
	settingsAdvancedTransferApplyFailed: "Couldn't apply this now. It takes effect the next time Filen starts.",
	/** Shown after a change to a setting read only at startup (archive memory) */
	settingsAdvancedRestartRequired: "This takes effect the next time Filen starts.",

	// ── Advanced: archives ───────────────────────────────────────────────────
	/** Advanced group — compressing and extracting archives in this browser tab */
	settingsAdvancedArchiveTitle: "Archives",
	settingsAdvancedArchiveDescription: "How Filen compresses and extracts archives",
	/** Select row — the memory one archive job's codecs may use */
	settingsAdvancedArchiveMemory: "Archive memory",
	/** Row description; followed by settingsAdvancedRestartRequired. The tab keeps memory it grew into (wasm memory never shrinks) */
	settingsAdvancedArchiveMemoryDescription:
		"Memory one archive job may use. More allows higher compression levels and opening archives made with bigger dictionaries. Once used, the memory stays reserved until Filen is reloaded or closed.",
	/** Row description, after settingsAdvancedArchiveMemoryDescription; {{size}} is the largest option in mebibytes. Filen's memory in one tab is capped at 1 GiB, shared with transfers and thumbnails */
	settingsAdvancedArchiveMemoryHighHint:
		"Filen can use at most 1 GiB of memory, so {{size}} MiB next to heavy transfers or thumbnails can run out. Choose it only for archives that need it.",
	/** Select option; {{size}} is a whole number of mebibytes */
	settingsAdvancedArchiveMemoryOption: "{{size}} MiB",
	/** Select option for the default value; {{size}} is a whole number of mebibytes */
	settingsAdvancedArchiveMemoryOptionDefault: "{{size}} MiB (default)",
	/** Appended to the row description while the saved value awaits the next load; {{size}} is a whole number of mebibytes */
	settingsAdvancedArchiveMemoryInEffect: "In effect now: {{size}} MiB.",

	/** Settings — toast when a setting (Advanced rows, Office settings, rail order) could not be saved */
	settingsDocumentsSaveFailed: "The setting couldn't be saved. Try again.",

	// ── Advanced: uploads ────────────────────────────────────────────────────
	settingsAdvancedUploadsTitle: "Uploads",
	settingsAdvancedUploadsDescription: "How files are prepared before they are uploaded",
	/** Switch — re-encode HEIC/HEIF photos as JPG before upload; off by default */
	settingsConvertHeicToJpg: "Convert HEIC/HEIF to JPG",
	settingsConvertHeicToJpgDescription: "Upload HEIC and HEIF photos as JPG, so they open on devices and apps without HEIC support",

	// ── Advanced: drive ──────────────────────────────────────────────────────
	settingsAdvancedDriveTitle: "Drive",
	settingsAdvancedDriveDescription: "What your drive lists",
	/** Switch — list the .filen directory at the drive root; off by default. ".filen" is a directory name, never translated */
	settingsShowDotFilen: "Show .filen directory",
	settingsShowDotFilenDescription:
		"The .filen directory holds the settings Filen syncs between your devices. While this is off, it is left out of your drive, search and directory pickers",

	// ── Advanced: privacy (web only) ─────────────────────────────────────────
	settingsPrivacyTitle: "Privacy",
	/** Switch — opt in to anonymous page statistics; the same choice as the consent card */
	settingsAnalytics: "Analytics",
	settingsAnalyticsDescription:
		"Share anonymous page statistics to help improve Filen. Addresses are sent without file, directory, note, chat or link IDs",

	// ── Advanced: diagnostic logs ─────────────────────────────────────────────
	settingsLogsTitle: "Diagnostic logs",
	/** {{count}} is the ring buffer's max size (500) */
	settingsLogsDescription: "The last {{count}} log entries from this session, kept in memory for troubleshooting",
	settingsLogsEmpty: "No log entries yet.",
	settingsLogsRefresh: "Refresh",
	settingsLogsExport: "Export logs",
	settingsLogsExportSuccess: "Your logs have started downloading.",

	// ── Desktop (desktop app only) ─────────────────────────────────────────────
	/** Desktop settings — group title over the startup rows */
	settingsDesktopStartupTitle: "Startup",
	/** Desktop settings — toggle: start the app when the user signs in to the computer */
	settingsDesktopLaunchAtLogin: "Open at login",
	settingsDesktopLaunchAtLoginDescription: "Start Filen in the background when you sign in to your computer.",
	/** Desktop settings — toggle: start without opening a window */
	settingsDesktopStartMinimized: "Start minimized",
	settingsDesktopStartMinimizedDescription: "Start Filen without opening its window. Open it from the tray icon.",
	/** Desktop settings — group title over the window rows (Windows and Linux only) */
	settingsDesktopWindowTitle: "Window",
	/** Desktop settings — toggle: closing the window keeps the app running in the system tray (Windows and Linux) */
	settingsDesktopMinimizeToTray: "Keep running in the tray",
	settingsDesktopMinimizeToTrayDescription: "Closing the window keeps Filen running in the tray instead of quitting.",
	/** Desktop settings — group title over the notification rows */
	settingsDesktopNotificationsTitle: "Notifications",
	/** Desktop settings — toast when a desktop setting could not be saved */
	settingsDesktopSaveFailed: "Couldn't save this setting",

	// ── Advanced: about / legal ────────────────────────────────────────────────
	settingsAboutTitle: "About",
	/** Advanced settings — About row label next to the build identifier of the web app */
	settingsVersionTitle: "Version",
	/** Advanced settings — Version row value for a build made outside the release pipeline */
	settingsVersionLocal: "Local build",
	/** Advanced settings — aria-label of the button copying the version */
	settingsVersionCopy: "Copy version",
	/** Advanced settings — toast after the version was copied */
	settingsVersionCopied: "Version copied",

	// ── Advanced: third party notices ─────────────────────────────────────────
	/** Advanced settings — row title for the third-party attribution surface */
	settingsThirdPartyNoticesTitle: "Third party notices",
	/** Advanced settings — row description explaining what the list contains */
	settingsThirdPartyNoticesDescription: "The third-party packages Filen includes, with their licenses.",
	/** Advanced settings — button opening the licenses dialog */
	settingsNoticesOpen: "View licenses",
	/** Licenses dialog — filter box placeholder and aria-label */
	settingsNoticesFilterPlaceholder: "Filter packages",
	/** Licenses dialog — subtitle showing how many packages are listed; singular */
	settingsNoticesCount_one: "{{count}} package",
	/** Licenses dialog — subtitle showing how many packages are listed; plural */
	settingsNoticesCount_other: "{{count}} packages",
	/** Licenses dialog — empty state when the filter matches nothing */
	settingsNoticesEmpty: "No packages match your filter.",
	/** Licenses dialog — back button returning from one package's notice to the full list */
	settingsNoticesBack: "Back to all packages",
	/** Licenses dialog — shown for a package that shipped no license file; its SPDX id and repository are listed instead of another package's copyright */
	settingsNoticesNoLicenseText: "This package did not ship a license file. Its license and repository are listed above.",
	settingsNoticesNoCopyrightLine: "Its license file names no copyright holder.",
	...settingsStorage,
	...settingsAnnouncements,
	...settingsLanguage,
	...settingsAccountFixes,
	...settingsBilling,
	...settingsDesktopPrefs,
	...settingsOffice,
	...settingsOfficePdf,
	...settingsKeyboard,
	...settingsAudio,
	...settingsAssistant
} as const
