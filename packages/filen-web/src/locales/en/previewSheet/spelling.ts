// "preview" namespace, spreadsheet editor — the Spelling dialog (Review tab, F7). Spread into preview.ts; same catalog
// rules.
export const previewSheetSpelling = {
	/** Spreadsheet ribbon (Review tab) — group holding Spelling (Excel's "Proofing") */
	previewSheetRibbonProofing: "Proofing",
	/** Spreadsheet ribbon (Review tab) — button opening the Spelling dialog; also the dialog's title */
	previewSheetSpelling: "Spelling",
	/** Spelling dialog — description under the title */
	previewSheetSpellingDescription: "Checks the text in the cells, from the active cell on.",
	/** Spelling dialog — label above the cell's text when its marked word is not in the dictionary */
	previewSheetSpellingNotInDictionary: "Not in dictionary",
	/** Spelling dialog — label above the cell's text when its marked word repeats the word before it */
	previewSheetSpellingRepeated: "Repeated word",
	/** Spelling dialog — label of the field holding the word to put in place of the marked one */
	previewSheetSpellingChangeTo: "Change to",
	/** Spelling dialog — label of the list of suggested words */
	previewSheetSpellingSuggestions: "Suggestions",
	/** Spelling dialog — the suggestions list while suggestions load */
	previewSheetSpellingSuggestionsLoading: "Looking for suggestions…",
	/** Spelling dialog — the suggestions list when there are none */
	previewSheetSpellingNoSuggestions: "No suggestions",
	/** Spelling dialog — shown while the next word is looked for */
	previewSheetSpellingChecking: "Checking…",
	/** Spelling dialog — button: skip this occurrence of the word */
	previewSheetSpellingIgnoreOnce: "Ignore once",
	/** Spelling dialog — button: skip the word everywhere while the file is open */
	previewSheetSpellingIgnoreAll: "Ignore all",
	/** Spelling dialog — button: add the word to the user's own dictionary (synced across devices) */
	previewSheetSpellingAdd: "Add to dictionary",
	/** Spelling dialog — button: put the Change to word in place of the marked one */
	previewSheetSpellingChange: "Change",
	/** Spelling dialog — button: as Change, and every later occurrence of the word too */
	previewSheetSpellingChangeAll: "Change all",
	/** Spelling dialog — button on a repeated word: delete the repetition */
	previewSheetSpellingDelete: "Delete",
	/** Spelling dialog — button closing it */
	previewSheetSpellingClose: "Close",
	/** Toast when the spelling check went once round the sheet (or the selection) */
	previewSheetSpellingDone: "The spelling check is complete.",
	/** Toast when no dictionary checks the proofing language; {{language}} is its name or tag */
	previewSheetSpellingNoDictionary: "No dictionary checks {{language}}.",
	/** Toast when spelling is turned off in the settings, which downloads no dictionaries */
	previewSheetSpellingOff: "Spelling is turned off. Turn on Check spelling as you type in Settings, Office.",
	/** Toast when the spelling check stopped on an error (a dictionary that did not load, the file closing) */
	previewSheetSpellingFailed: "The spelling check stopped. Try again."
}
