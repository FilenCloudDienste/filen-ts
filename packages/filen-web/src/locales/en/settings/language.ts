import { DESKTOP_SHELL_STRINGS } from "@filen/shared/desktopShellStrings"

// "settings" namespace — the language picker and the default note type (Appearance), and the desktop shell's own
// text (menu, tray, notifications and dialogs main shows; its English and the context of each key live in
// @filen/shared/desktopShellStrings). Spread into settings.ts; same catalog rules (flat, camelCase, keys unique
// across the namespace's files, no literal '.' or ':').
export const settingsLanguage = {
	...DESKTOP_SHELL_STRINGS,
	/** Appearance → General — label of the select that picks the app's language */
	settingsLanguageTitle: "Language",
	/** Appearance → General — description under the language select; dates and numbers keep the browser's format */
	settingsLanguageDescription: "The language of the app. Dates and numbers follow your browser's region.",
	/** Appearance → General — settingsLanguageDescription in the desktop app, where dates and numbers keep the format of the operating system's language */
	settingsLanguageDescriptionDesktop: "The language of the app. Dates and numbers follow your system's language.",
	/** Appearance → General — language select option that follows the browser's preferred languages instead of a fixed pick */
	settingsLanguageSystem: "Browser default",
	/** Appearance → General — settingsLanguageSystem in the desktop app: follows the operating system's preferred languages */
	settingsLanguageSystemDesktop: "System default",
	/** Appearance → General — error toast when the picked language's text could not be downloaded; the app stays in English until a reload */
	settingsLanguageLoadFailed: "The language couldn't be loaded. Check your connection and reload the page.",
	/** Appearance — title of the group holding note settings */
	settingsNotesTitle: "Notes",
	/** Appearance → Notes — label of the select that picks the type new notes get */
	settingsDefaultNoteTypeTitle: "Default note type",
	/** Appearance → Notes — description under the default note type select */
	settingsDefaultNoteTypeDescription: "The type a new note starts with. You can change it on each note later."
} as const
