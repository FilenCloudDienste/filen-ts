// "preview" namespace, Word document editor — the editor's font, size, color and paragraph controls. Spread into preview.ts; same catalog rules.
export const previewDocxFormat = {
	/** Docx editor — toolbar toggle/menu item: raises the selected text as superscript */
	previewDocxSuperscript: "Superscript",
	/** Docx editor — toolbar toggle/menu item: lowers the selected text as subscript */
	previewDocxSubscript: "Subscript",
	/** Docx editor — formatting menu item: double strikethrough */
	previewDocxDoubleStrikethrough: "Double strikethrough",
	/** Docx editor — formatting menu item: small capitals */
	previewDocxSmallCaps: "Small caps",
	/** Docx editor — formatting menu item: all capitals */
	previewDocxAllCaps: "All caps",
	/** Docx editor — formatting command: double underline */
	previewDocxDoubleUnderline: "Double underline",
	/** Docx editor — formatting command: cycles the selected text through lower case, title case and upper case */
	previewDocxChangeCase: "Change case",
	/** Docx editor — formatting menu item: removes all formatting and resets the paragraphs to the Normal style */
	previewDocxClearAllFormatting: "Clear all formatting",
	/** Docx editor — font picker label */
	previewDocxFont: "Font",
	/** Docx editor — font size picker label */
	previewDocxFontSize: "Font size",
	/** Docx editor — toolbar button: one font size larger */
	previewDocxFontGrow: "Increase font size",
	/** Docx editor — toolbar button: one font size smaller */
	previewDocxFontShrink: "Decrease font size",
	/** Docx editor — formatting command: font size one point larger */
	previewDocxFontGrowPoint: "Increase font size by 1 point",
	/** Docx editor — formatting command: font size one point smaller */
	previewDocxFontShrinkPoint: "Decrease font size by 1 point",
	/** Docx editor — formatting submenu: spacing between characters */
	previewDocxCharacterSpacing: "Character spacing",
	/** Docx editor — character spacing step: condensed by 3 points */
	previewDocxSpacingVeryTight: "Very tight",
	/** Docx editor — character spacing step: condensed by 1.5 points */
	previewDocxSpacingTight: "Tight",
	/** Docx editor — character spacing step: normal */
	previewDocxSpacingNormal: "Normal",
	/** Docx editor — character spacing step: expanded by 1.5 points */
	previewDocxSpacingLoose: "Loose",
	/** Docx editor — character spacing step: expanded by 3 points */
	previewDocxSpacingVeryLoose: "Very loose",
	/** Docx editor — toolbar button: text color picker */
	previewDocxFontColor: "Font color",
	/** Docx editor — toolbar button: highlighter color picker */
	previewDocxHighlightColor: "Highlight color",
	/** Docx editor — ⋯ submenu: line spacing */
	previewDocxLineSpacing: "Line spacing",
	/** Docx editor — line spacing option; {{value}} is the multiple, e.g. 1.15 */
	previewDocxLineSpacingValue: "{{value, number}}",
	/** Docx editor — label of the space before/after paragraph command */
	previewDocxParagraphSpacing: "Paragraph spacing",
	/** Docx editor — label of the paragraph indent command */
	previewDocxIndents: "Indents",
	/** Docx editor — label of the hanging indent command (Ctrl+T / Ctrl+Shift+T) */
	previewDocxHangingIndent: "Hanging indent",
	/** Docx editor — label of the tab stops command (the Tabs dialog) */
	previewDocxTabs: "Tabs",
	/** Docx editor — Paragraph dialog button opening the Tabs dialog */
	previewDocxTabsAction: "Tabs…",
	/** Docx editor — Tabs dialog title */
	previewDocxTabsTitle: "Tabs",
	/** Docx editor — Tabs dialog description */
	previewDocxTabsBody: "Tab stops of the selected paragraphs. Type a position, then set or clear the stop there.",
	/** Docx editor — Tabs dialog field: the tab stop position; {{unit}} is in or cm */
	previewDocxTabPosition: "Tab stop position ({{unit}})",
	/** Docx editor — Tabs dialog: accessible name of the list of tab stops */
	previewDocxTabList: "Tab stops",
	/** Docx editor — Tabs dialog: the paragraphs have no tab stops (or differ) */
	previewDocxTabNone: "No tab stops",
	/** Docx editor — Tabs dialog list entry: a stop's position ({{position}} {{unit}}), alignment and leader */
	previewDocxTabStopEntry: "{{position}} {{unit}} · {{alignment}} · {{leader}}",
	/** Docx editor — Tabs dialog field: the stop's alignment */
	previewDocxTabAlignment: "Alignment",
	/** Docx editor — tab stop alignment */
	previewDocxTabLeft: "Left",
	/** Docx editor — tab stop alignment */
	previewDocxTabCenter: "Center",
	/** Docx editor — tab stop alignment */
	previewDocxTabRight: "Right",
	/** Docx editor — tab stop alignment: aligns numbers on their decimal point */
	previewDocxTabDecimal: "Decimal",
	/** Docx editor — tab stop alignment: draws a vertical bar */
	previewDocxTabBar: "Bar",
	/** Docx editor — Tabs dialog field: the characters filling the space before the stop */
	previewDocxTabLeader: "Leader",
	/** Docx editor — tab leader */
	previewDocxTabLeaderNone: "None",
	/** Docx editor — tab leader */
	previewDocxTabLeaderDot: "Dots ……",
	/** Docx editor — tab leader */
	previewDocxTabLeaderHyphen: "Dashes ------",
	/** Docx editor — tab leader */
	previewDocxTabLeaderUnderscore: "Underline ______",
	/** Docx editor — tab leader */
	previewDocxTabLeaderHeavy: "Heavy line",
	/** Docx editor — tab leader */
	previewDocxTabLeaderMiddleDot: "Middle dots ·······",
	/** Docx editor — Tabs dialog button: adds the stop at the typed position */
	previewDocxTabSet: "Set",
	/** Docx editor — Tabs dialog button: removes the stop at the typed position */
	previewDocxTabClear: "Clear",
	/** Docx editor — Tabs dialog button: removes every stop */
	previewDocxTabClearAll: "Clear all",
	/** Docx editor — Tabs dialog error: the position is no number within 22 inches, or there are too many stops */
	previewDocxTabInvalid: "Enter a position within 22 inches (55.88 cm); a paragraph holds at most 64 tab stops.",
	/** Docx editor — label of applying the format painter's formatting */
	previewDocxPasteFormatting: "Paste formatting",
	/** Docx editor — toolbar menu holding the other character formatting (sub/superscript, caps, spacing) */
	previewDocxMoreFormatting: "More formatting",
	/** Docx editor — font picker group: the theme's fonts */
	previewDocxFontsTheme: "Theme fonts",
	/** Docx editor — font picker group: fonts the document uses */
	previewDocxFontsDocument: "In this document",
	/** Docx editor — font picker group: common fonts */
	previewDocxFontsCommon: "Common fonts",
	/** Docx editor — the theme's heading font in the font picker; {{name}} is the font */
	previewDocxFontHeadings: "{{name}} (Headings)",
	/** Docx editor — the theme's body font in the font picker; {{name}} is the font */
	previewDocxFontBody: "{{name}} (Body)",
	/** Docx editor — font or size picker value while the selection has several */
	previewDocxValueMixed: "Several",
	/** Docx editor — highlighter color name */
	previewDocxHighlightYellow: "Yellow",
	/** Docx editor — highlighter color name */
	previewDocxHighlightGreen: "Bright green",
	/** Docx editor — highlighter color name */
	previewDocxHighlightCyan: "Turquoise",
	/** Docx editor — highlighter color name */
	previewDocxHighlightMagenta: "Pink",
	/** Docx editor — highlighter color name */
	previewDocxHighlightBlue: "Blue",
	/** Docx editor — highlighter color name */
	previewDocxHighlightRed: "Red",
	/** Docx editor — highlighter color name */
	previewDocxHighlightDarkBlue: "Dark blue",
	/** Docx editor — highlighter color name */
	previewDocxHighlightDarkCyan: "Teal",
	/** Docx editor — highlighter color name */
	previewDocxHighlightDarkGreen: "Green",
	/** Docx editor — highlighter color name */
	previewDocxHighlightDarkMagenta: "Violet",
	/** Docx editor — highlighter color name */
	previewDocxHighlightDarkRed: "Dark red",
	/** Docx editor — highlighter color name */
	previewDocxHighlightDarkYellow: "Dark yellow",
	/** Docx editor — highlighter color name */
	previewDocxHighlightDarkGray: "Gray 50%",
	/** Docx editor — highlighter color name */
	previewDocxHighlightLightGray: "Gray 25%",
	/** Docx editor — highlighter color name */
	previewDocxHighlightBlack: "Black",
	/** Docx editor — ⋯ menu item opening the Paragraph dialog (indents and spacing) */
	previewDocxParagraphAction: "Paragraph…",
	/** Docx editor — Paragraph dialog title */
	previewDocxParagraphTitle: "Paragraph",
	/** Docx editor — Paragraph dialog description */
	previewDocxParagraphBody: "Indents, spacing and page breaks of the selected paragraphs. Fields left as they are don't change.",
	/** Docx editor — Paragraph dialog field: indent before the text (left in left-to-right text); {{unit}} is in or cm */
	previewDocxIndentStart: "Indent before text ({{unit}})",
	/** Docx editor — Paragraph dialog field: indent after the text; {{unit}} is in or cm */
	previewDocxIndentEnd: "Indent after text ({{unit}})",
	/** Docx editor — Paragraph dialog field: first line / hanging indent */
	previewDocxIndentSpecial: "Special indent",
	/** Docx editor — special indent option */
	previewDocxIndentNone: "None",
	/** Docx editor — special indent option */
	previewDocxIndentFirstLine: "First line",
	/** Docx editor — special indent option */
	previewDocxIndentHanging: "Hanging",
	/** Docx editor — Paragraph dialog field: by how much the special indent goes; {{unit}} is in or cm */
	previewDocxIndentBy: "By ({{unit}})",
	/** Docx editor — Paragraph dialog field: space before the paragraph, points */
	previewDocxSpaceBefore: "Space before (pt)",
	/** Docx editor — Paragraph dialog field: space after the paragraph, points */
	previewDocxSpaceAfter: "Space after (pt)",
	/** Docx editor — Paragraph dialog field: line spacing rule */
	previewDocxLineSpacingRule: "Line spacing",
	/** Docx editor — line spacing rule: a multiple of a line */
	previewDocxLineSpacingMultiple: "Multiple",
	/** Docx editor — line spacing rule: at least this many points */
	previewDocxLineSpacingAtLeast: "At least",
	/** Docx editor — line spacing rule: exactly this many points */
	previewDocxLineSpacingExact: "Exactly",
	/** Docx editor — Paragraph dialog field: the line spacing value (lines for a multiple, else points) */
	previewDocxLineSpacingAt: "At",
	/** Docx editor — Paragraph dialog error: a field holds no valid number */
	previewDocxInvalidNumber: "Some values aren't valid numbers.",
	/** Docx editor — label of the command setting how paragraphs break across pages (Word's Line and Page Breaks) */
	previewDocxParagraphFlow: "Line and page breaks",
	/** Docx editor — Paragraph dialog tab: indents, spacing and outline level */
	previewDocxParagraphIndentsTab: "Indents and spacing",
	/** Docx editor — Paragraph dialog tab: how the paragraphs break across pages */
	previewDocxParagraphBreaksTab: "Line and page breaks",
	/** Docx editor — Paragraph dialog switch: no single line of a paragraph left alone at the top or bottom of a page */
	previewDocxWidowControl: "Widow/orphan control",
	/** Docx editor — Paragraph dialog switch: the paragraph stays on the page of the next one */
	previewDocxKeepNext: "Keep with next",
	/** Docx editor — Paragraph dialog switch: the paragraph's lines stay on one page */
	previewDocxKeepLines: "Keep lines together",
	/** Docx editor — Paragraph dialog switch: the paragraph starts a new page */
	previewDocxPageBreakBefore: "Page break before",
	/** Docx editor — Paragraph dialog switch: no space between paragraphs of the same style */
	previewDocxContextualSpacing: "Don't add space between paragraphs of the same style",
	/** Docx editor — Paragraph dialog field: the paragraphs' outline level */
	previewDocxOutlineLevel: "Outline level",
	/** Docx editor — outline level option: no level */
	previewDocxOutlineBodyText: "Body text",
	/** Docx editor — outline level option; {{level}} is 1 to 9 */
	previewDocxOutlineLevelValue: "Level {{level}}",
	/** Docx editor — Paragraph group menu: the paragraphs' borders */
	previewDocxParagraphBorders: "Borders",
	/** Docx editor — Borders menu item: a border below the paragraphs */
	previewDocxBorderBottom: "Bottom border",
	/** Docx editor — Borders menu item: a border above the paragraphs */
	previewDocxBorderTop: "Top border",
	/** Docx editor — Borders menu item: a border before the text (left in left-to-right text) */
	previewDocxBorderStart: "Left border",
	/** Docx editor — Borders menu item: a border after the text (right in left-to-right text) */
	previewDocxBorderEnd: "Right border",
	/** Docx editor — Borders menu item: removes every border */
	previewDocxBorderNone: "No border",
	/** Docx editor — Borders menu item: borders on every side and between the paragraphs */
	previewDocxBorderAll: "All borders",
	/** Docx editor — Borders menu item: a box around the paragraphs */
	previewDocxBorderOutside: "Outside borders",
	/** Docx editor — Borders menu item: borders between the paragraphs */
	previewDocxBorderInside: "Inside horizontal border",
	/** Docx editor — Paragraph group button: the paragraphs' background colour */
	previewDocxParagraphShading: "Shading",
	/** Docx editor — Paragraph group button: the paragraphs read left to right (Word's Left-to-Right Text Direction) */
	previewDocxLeftToRight: "Left-to-right text direction",
	/** Docx editor — Paragraph group button: the paragraphs read right to left, as Arabic or Hebrew (Word's Right-to-Left Text Direction) */
	previewDocxRightToLeft: "Right-to-left text direction",
	/** Docx editor — Review tab button and dialog title: the language the selected text is checked in (Word's Language, Set Proofing Language) */
	previewDocxLanguage: "Language",
	/** Docx editor — Language dialog description */
	previewDocxLanguageBody: "Spelling checks the selected text in this language.",
	/** Docx editor — Language dialog field: the language picked for the selected text */
	previewDocxLanguageMark: "Mark selected text as",
	/** Docx editor — Language dialog field placeholder: the selection holds several languages or none */
	previewDocxLanguageMixed: "Choose a language",
	/** Docx editor — Language dialog switch: spelling skips the selected text (w:noProof) */
	previewDocxLanguageNoProof: "Do not check spelling",
	/** Docx editor — formatting command: hides the selected text (hidden text, shown only with formatting marks) */
	previewDocxHidden: "Hidden",
	/** Docx editor — Font dialog title and the label of its command */
	previewDocxFontDialog: "Font",
	/** Docx editor — formatting menu item opening the Font dialog */
	previewDocxFontDialogAction: "Font…",
	/** Docx editor — Font dialog description */
	previewDocxFontDialogBody: "Underline, effects and character spacing of the selected text.",
	/** Docx editor — Font dialog choice shown where the selected text holds several values */
	previewDocxFontMixed: "Mixed",
	/** Docx editor — Font dialog field */
	previewDocxUnderlineStyle: "Underline style",
	/** Docx editor — Font dialog field */
	previewDocxUnderlineColor: "Underline color",
	/** Docx editor — underline style: no underline */
	previewDocxUnderlineNone: "None",
	/** Docx editor — underline style */
	previewDocxUnderlineSingle: "Single",
	/** Docx editor — underline style: underlines words, not the spaces between them */
	previewDocxUnderlineWords: "Words only",
	/** Docx editor — underline style */
	previewDocxUnderlineDouble: "Double",
	/** Docx editor — underline style */
	previewDocxUnderlineThick: "Thick",
	/** Docx editor — underline style */
	previewDocxUnderlineDotted: "Dotted",
	/** Docx editor — underline style */
	previewDocxUnderlineDottedHeavy: "Dotted heavy",
	/** Docx editor — underline style */
	previewDocxUnderlineDash: "Dashed",
	/** Docx editor — underline style */
	previewDocxUnderlineDashedHeavy: "Dashed heavy",
	/** Docx editor — underline style */
	previewDocxUnderlineDashLong: "Long dashes",
	/** Docx editor — underline style */
	previewDocxUnderlineDashLongHeavy: "Long dashes heavy",
	/** Docx editor — underline style */
	previewDocxUnderlineDotDash: "Dot dash",
	/** Docx editor — underline style */
	previewDocxUnderlineDashDotHeavy: "Dot dash heavy",
	/** Docx editor — underline style */
	previewDocxUnderlineDotDotDash: "Dot dot dash",
	/** Docx editor — underline style */
	previewDocxUnderlineDashDotDotHeavy: "Dot dot dash heavy",
	/** Docx editor — underline style */
	previewDocxUnderlineWave: "Wave",
	/** Docx editor — underline style */
	previewDocxUnderlineWavyHeavy: "Wave heavy",
	/** Docx editor — underline style */
	previewDocxUnderlineWavyDouble: "Double wave",
	/** Docx editor — Font dialog section heading */
	previewDocxFontEffects: "Effects",
	/** Docx editor — Font dialog effect: outlined letters */
	previewDocxFontOutline: "Outline",
	/** Docx editor — Font dialog effect: letters with a shadow */
	previewDocxFontShadow: "Shadow",
	/** Docx editor — Font dialog effect: letters raised off the page */
	previewDocxFontEmboss: "Emboss",
	/** Docx editor — Font dialog effect: letters pressed into the page */
	previewDocxFontEngrave: "Engrave",
	/** Docx editor — Font dialog section heading: scale, spacing, position, kerning */
	previewDocxFontAdvanced: "Advanced",
	/** Docx editor — Font dialog field: horizontal scale of the characters, percent */
	previewDocxFontScale: "Scale (%)",
	/** Docx editor — Font dialog character spacing choice */
	previewDocxFontSpacingNormal: "Normal",
	/** Docx editor — Font dialog character spacing choice */
	previewDocxFontSpacingExpanded: "Expanded",
	/** Docx editor — Font dialog character spacing choice */
	previewDocxFontSpacingCondensed: "Condensed",
	/** Docx editor — Font dialog field: amount in points of the spacing or position beside it */
	previewDocxFontBy: "By (pt)",
	/** Docx editor — Font dialog field: baseline position of the text */
	previewDocxFontPosition: "Position",
	/** Docx editor — Font dialog position choice */
	previewDocxFontPositionNormal: "Normal",
	/** Docx editor — Font dialog position choice: text above the baseline */
	previewDocxFontPositionRaised: "Raised",
	/** Docx editor — Font dialog position choice: text below the baseline */
	previewDocxFontPositionLowered: "Lowered",
	/** Docx editor — Font dialog switch */
	previewDocxFontKerning: "Kerning for fonts",
	/** Docx editor — Font dialog field: smallest font size kerned, points */
	previewDocxFontKernFrom: "Points and above",
	/** Docx editor — Change case menu item: capitalizes each sentence's first letter */
	previewDocxCaseSentence: "Sentence case.",
	/** Docx editor — Change case menu item */
	previewDocxCaseLower: "lowercase",
	/** Docx editor — Change case menu item */
	previewDocxCaseUpper: "UPPERCASE",
	/** Docx editor — Change case menu item */
	previewDocxCaseTitle: "Capitalize Each Word",
	/** Docx editor — Change case menu item: swaps the case of every letter */
	previewDocxCaseToggle: "tOGGLE cASE",
	/** Docx editor — formatting command: moves the selected paragraphs up or down */
	previewDocxMoveParagraph: "Move paragraph",
	/** Docx editor — keyboard shortcut: moves the selected paragraphs above the one before */
	previewDocxKeyMoveParagraphUp: "Move paragraph up",
	/** Docx editor — keyboard shortcut: moves the selected paragraphs below the one after */
	previewDocxKeyMoveParagraphDown: "Move paragraph down",
	/** Docx editor — keyboard shortcut */
	previewDocxKeyNonBreakingSpace: "Insert nonbreaking space",
	/** Docx editor — keyboard shortcut */
	previewDocxKeyNonBreakingHyphen: "Insert nonbreaking hyphen"
} as const
