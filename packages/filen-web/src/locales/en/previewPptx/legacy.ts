// "preview" namespace, PowerPoint 97–2003 decks (.ppt, .pps, .pot): what the viewer says about a deck in the legacy
// binary format, which opens to be looked at only, and its Save as .pptx. Spread into preview.ts; same catalog rules.
export const previewPptxLegacy = {
	/** Presentation viewer — note over a PowerPoint 97–2003 deck (.ppt, .pps, .pot): it is shown, not edited */
	previewPptxLegacyViewOnly: "PowerPoint 97–2003 presentation. It can be viewed but not edited here.",
	/** Presentation viewer — note over a PowerPoint 97–2003 deck where a .pptx copy can be saved (the way to edit it) */
	previewPptxLegacyViewOnlySaveAs: "PowerPoint 97–2003 presentation. It can be viewed here; save it as .pptx to get a copy you can edit.",
	/** Presentation viewer — accessible name of the note about the legacy PowerPoint 97–2003 format */
	previewPptxLegacyLabel: "Legacy format",
	/** Presentation viewer — button in the legacy note: save a PowerPoint 97–2003 deck as a .pptx file next to it (the first save of a session asks first) */
	previewPptxSaveAsPptx: "Save as .pptx",
	/** Presentation viewer — button in the legacy note, as previewPptxSaveAsPptx, for a deck whose new file is a macro-enabled .pptm (it keeps the deck's VBA project) */
	previewPptxSaveAsPptm: "Save as .pptm",
	/** Presentation viewer — title of the dialog before the first save of a PowerPoint 97–2003 deck in a session: the format can't be written, so it is saved in the current one */
	previewPptxLegacySaveTitle: "Save in the current PowerPoint format?",
	/** Presentation viewer — the first-save dialog's body: why the deck is saved as a new file; {{from}} is the deck's extension (ppt, pps or pot), {{to}} the new file's (pptx, or pptm when it keeps the deck's macros) */
	previewPptxLegacySaveBody:
		"PowerPoint 97–2003 (.{{from}}) files can't be written here, so this presentation is saved as PowerPoint (.{{to}}).",
	/** Presentation viewer — the first-save dialog's body, after previewPptxLegacySaveBody: what each of its two buttons does; {{from}} and {{to}} as there */
	previewPptxLegacySaveChoices:
		"Save as new keeps the .{{from}} file and saves the new file next to it, which then opens. Replace does the same and moves the .{{from}} file to the Trash once the new file is saved.",
	/** Presentation viewer — the first-save dialog's body in place of previewPptxLegacySaveChoices where only Save as new is offered; {{from}} as in previewPptxLegacySaveBody */
	previewPptxLegacySaveKeepOnly: "The .{{from}} file is kept, and the new file is saved next to it.",
	/** Presentation viewer — the first-save dialog's main button: save a new file next to the deck and keep the deck; {{to}} is the new file's extension */
	previewPptxLegacySaveKeep: "Save as new .{{to}}",
	/** Presentation viewer — the first-save dialog's other button: save the new file, then move the deck to the Trash; {{from}} and {{to}} as in previewPptxLegacySaveBody */
	previewPptxLegacySaveReplace: "Replace the .{{from}} with .{{to}}",
	/** Toast — after Replace in the first-save dialog: the new file was saved and opened, but the original deck could not be moved to the Trash (it is still there) */
	previewPptxLegacyReplaceTrashFailed: "The new file was saved, but the original couldn't be moved to the Trash.",
	/** Presentation viewer — the first-save dialog and the dialog after the save, added for a deck opened with its password */
	previewPptxSaveAsPptxPassword: "The new file is protected with the same password.",
	/** Presentation viewer — toast, and the title of the dialog listing what the copy holds differently, after Save as .pptx; {{name}} is the new file's name */
	previewPptxSavedAsPptx: "Saved as {{name}}",
	/** Presentation viewer — the dialog after Save as .pptx: heading of the list of what the copy holds differently from the original */
	previewPptxSavedDifferently: "Kept differently in the copy:",
	/** Presentation viewer — the dialog after Save as .pptx: button that opens the saved copy */
	previewPptxOpenCopy: "Open the copy",
	/** Presentation viewer — the dialog after Replace in the first-save dialog, when the copy holds something differently: button that closes it and leaves the original deck where it is (not moved to the Trash) */
	previewPptxKeepOriginal: "Keep the original",
	/** Presentation viewer — the dialog after Replace in the first-save dialog, when the copy holds something differently: what its two buttons do (previewPptxOpenCopy, previewPptxKeepOriginal) */
	previewPptxSavedReplaceChoice:
		"Open the copy opens it and moves the original to the Trash. Keep the original leaves the original where it is, next to the copy.",
	/** Presentation viewer — toast when Save as .pptx failed */
	previewPptxSaveAsPptxFailed: "This presentation could not be saved as .pptx",
	/** Save as .pptx — kept differently: embedded objects that are linked, are controls or are damaged; the copy shows their pictures where they have one */
	previewPptxLossOleObject_one: "{{count}} embedded object that can't be opened in the copy",
	/** Save as .pptx — as previewPptxLossOleObject_one, for several */
	previewPptxLossOleObject_other: "{{count}} embedded objects that can't be opened in the copy",
	/** Save as .pptx — kept differently: sounds or movies that could not be carried over; the copy shows their pictures where they have one */
	previewPptxLossMedia_one: "{{count}} sound or movie that won't play in the copy",
	/** Save as .pptx — as previewPptxLossMedia_one, for several */
	previewPptxLossMedia_other: "{{count}} sounds or movies that won't play in the copy",
	/** Save as .pptx — kept differently: slides whose animations were too large, damaged, or held values the current format cannot */
	previewPptxLossAnimation_one: "Animations on {{count}} slide, not kept in full",
	/** Save as .pptx — as previewPptxLossAnimation_one, for several */
	previewPptxLossAnimation_other: "Animations on {{count}} slides, not kept in full",
	/** Save as .pptx — kept differently: slide transitions of a kind the current format does not have */
	previewPptxLossTransition_one: "{{count}} slide transition, left out",
	/** Save as .pptx — as previewPptxLossTransition_one, for several */
	previewPptxLossTransition_other: "{{count}} slide transitions, left out",
	/** Save as .pptx — kept differently: slides whose comments could not be read (damaged) */
	previewPptxLossComment_one: "Comments on {{count}} slide, left out",
	/** Save as .pptx — as previewPptxLossComment_one, for several */
	previewPptxLossComment_other: "Comments on {{count}} slides, left out",
	/** Save as .pptx, and a converted copy — a click or hover action the copy can't hold (the shape is kept) */
	previewPptxLossAction_one: "{{count}} click or hover action, left out",
	/** Save as .pptx, and a converted copy — as previewPptxLossAction_one, for several */
	previewPptxLossAction_other: "{{count}} click or hover actions, left out",
	/** Save as .pptx — kept differently: WordArt (decorative text) kept as plain text in a box */
	previewPptxLossWordArt_one: "{{count}} WordArt item, kept as plain text",
	/** Save as .pptx — as previewPptxLossWordArt_one, for several */
	previewPptxLossWordArt_other: "{{count}} WordArt items, kept as plain text",
	/** Save as .pptx — kept differently: curved parts of custom shapes drawn with straight lines */
	previewPptxLossCustomGeometry_one: "{{count}} custom shape, drawn with straight lines",
	/** Save as .pptx — as previewPptxLossCustomGeometry_one, for several */
	previewPptxLossCustomGeometry_other: "{{count}} custom shapes, drawn with straight lines",
	/** Save as .pptx — kept differently: pictures that could not be read or shown */
	previewPptxLossPicture_one: "{{count}} picture that could not be read",
	/** Save as .pptx — as previewPptxLossPicture_one, for several */
	previewPptxLossPicture_other: "{{count}} pictures that could not be read",
	/** Save as .pptx — kept differently: slides with a colour scheme of their own whose master shapes keep the master's colours */
	previewPptxLossSlideColorScheme_one: "{{count}} slide's own colors, not used on its master's shapes",
	/** Save as .pptx — as previewPptxLossSlideColorScheme_one, for several */
	previewPptxLossSlideColorScheme_other: "{{count}} slides' own colors, not used on their master's shapes",
	/** Save as .pptx — kept differently: pattern fills drawn as an even mix of their two colours */
	previewPptxLossPatternFill_one: "{{count}} pattern fill, drawn as a pattern of its two colors",
	/** Save as .pptx — as previewPptxLossPatternFill_one, for several */
	previewPptxLossPatternFill_other: "{{count}} pattern fills, drawn as patterns of their two colors",
	/** Save as .pptx — kept differently: parts of a damaged file that could not be read */
	previewPptxLossDamaged: "Some damaged content could not be read"
} as const
