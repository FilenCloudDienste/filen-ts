// "preview" namespace, PDF editor — Compare: the text differences between the document shown and an earlier version of
// the file. Spread directly into preview.ts; same catalog rules.
export const previewPdfCompare = {
	/** Tools tab button opening the Compare panel (text differences from an earlier version of the file) */
	previewPdfCompare: "Compare",
	/** Title and accessible name of the Compare side panel */
	previewPdfCompareTitle: "Compare with an earlier version",
	/** Accessible label of the button closing the Compare panel */
	previewPdfCompareClose: "Close Compare",
	/** What the panel compares, above the list of earlier versions */
	previewPdfCompareIntro: "Pick an earlier version to see what text was added, removed or changed since.",
	/** Shown instead of the versions for a file outside the user's own drive (shared with them, or a public link) */
	previewPdfCompareNoVersioning: "Earlier versions are only kept for files in your own drive.",
	/** Shown when the file has no earlier version */
	previewPdfCompareNoVersions: "This file has no earlier versions.",
	/** The list of earlier versions could not be read */
	previewPdfCompareVersionsFailed: "Earlier versions couldn't be loaded.",
	/** Accessible name of the list of earlier versions */
	previewPdfCompareVersions: "Earlier versions",
	/** Progress while the pages' text is read; {{read}} and {{total}} are page counts */
	previewPdfCompareReading: "Reading pages… {{read}} of {{total}}",
	/** Button stopping a running comparison */
	previewPdfCompareCancel: "Cancel",
	/** Heading of the results; {{date}} is when the earlier version was saved */
	previewPdfCompareAgainst: "Changes since {{date}}",
	/** How many differences were found */
	previewPdfCompareCount_one: "{{count}} difference",
	/** How many differences were found */
	previewPdfCompareCount_other: "{{count}} differences",
	/** More differences than the list shows; {{count}} is how many it shows */
	previewPdfCompareCapped: "Showing the first {{count}} differences.",
	/** The two versions have the same text (images, layout and annotations are not compared) */
	previewPdfCompareSame: "The text is the same in both versions. Images, layout and annotations aren't compared.",
	/** Neither version has text to compare (scanned pages) */
	previewPdfCompareNoText: "Neither version has text to compare. Scanned pages can be made searchable with Recognize text.",
	/** Under the results: what is compared */
	previewPdfCompareTextOnly: "Only text is compared, including unsaved changes.",
	/** Kind of one difference: text that is only in the current version */
	previewPdfCompareAdded: "Added",
	/** Kind of one difference: text that is only in the earlier version */
	previewPdfCompareRemoved: "Removed",
	/** Kind of one difference: text replaced by other text */
	previewPdfCompareChanged: "Changed",
	/** Accessible label of one difference in the list; {{kind}} is Added, Removed or Changed, {{page}} the page number, {{text}} what changed */
	previewPdfCompareChangeLabel: "{{kind}} on page {{page}}: {{text}}",
	/** How a changed text reads in the accessible label: {{removed}} became {{added}} */
	previewPdfCompareChangedText: "“{{removed}}” to “{{added}}”",
	/** Button back to the list of earlier versions */
	previewPdfCompareOther: "Pick another version",
	/** Button reading both versions again (after more edits) */
	previewPdfCompareAgain: "Compare again",
	/** The earlier version is password-protected with another password */
	previewPdfCompareFailedPassword: "That version is protected with a different password, so it can't be compared.",
	/** The documents have too much text to compare in the browser */
	previewPdfCompareFailedTooLarge: "These documents have too much text to compare here.",
	/** The earlier version could not be read */
	previewPdfCompareFailed: "That version couldn't be read."
} as const
