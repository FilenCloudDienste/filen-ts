// "preview" namespace, presentation editor: editing the text of a shape, and the Home tab's Font and Paragraph
// groups. Spread into preview.ts; same catalog rules. Commands Word's ribbon names the same (bold, italic, sizes,
// colours, spacing, alignment) reuse the previewDocx keys.
export const previewPptxText = {
	/** Presentation editor — accessible name of the text box being edited on the slide */
	previewPptxTextEditorLabel: "Slide text",
	/** Presentation editor — Home tab group: font, size, bold, colours */
	previewPptxTextFontGroup: "Font",
	/** Presentation editor — Home tab group: bullets, numbering, levels, alignment, spacing */
	previewPptxTextParagraphGroup: "Paragraph",
	/** Presentation editor — font picker entry: the theme's heading font */
	previewPptxTextThemeHeadings: "Headings (theme font)",
	/** Presentation editor — font picker entry: the theme's body font */
	previewPptxTextThemeBody: "Body (theme font)",
	/** Presentation editor — font picker: the font the selection shows is not one the deck's fonts list */
	previewPptxTextFontMixed: "Several fonts",
	/** Presentation editor — menu of underline styles */
	previewPptxTextUnderlineStyle: "Underline style",
	/** Presentation editor — underline style */
	previewPptxTextUnderlineNone: "No underline",
	/** Presentation editor — underline style */
	previewPptxTextUnderlineSingle: "Single",
	/** Presentation editor — underline style: only the words, not the spaces between them */
	previewPptxTextUnderlineWords: "Words only",
	/** Presentation editor — underline style */
	previewPptxTextUnderlineDouble: "Double",
	/** Presentation editor — underline style */
	previewPptxTextUnderlineHeavy: "Heavy",
	/** Presentation editor — underline style */
	previewPptxTextUnderlineDotted: "Dotted",
	/** Presentation editor — underline style */
	previewPptxTextUnderlineDottedHeavy: "Dotted heavy",
	/** Presentation editor — underline style */
	previewPptxTextUnderlineDash: "Dashed",
	/** Presentation editor — underline style */
	previewPptxTextUnderlineDashHeavy: "Dashed heavy",
	/** Presentation editor — underline style */
	previewPptxTextUnderlineDashLong: "Long dashes",
	/** Presentation editor — underline style */
	previewPptxTextUnderlineDashLongHeavy: "Long dashes heavy",
	/** Presentation editor — underline style */
	previewPptxTextUnderlineDotDash: "Dot dash",
	/** Presentation editor — underline style */
	previewPptxTextUnderlineDotDashHeavy: "Dot dash heavy",
	/** Presentation editor — underline style */
	previewPptxTextUnderlineDotDotDash: "Dot dot dash",
	/** Presentation editor — underline style */
	previewPptxTextUnderlineDotDotDashHeavy: "Dot dot dash heavy",
	/** Presentation editor — underline style */
	previewPptxTextUnderlineWavy: "Wavy",
	/** Presentation editor — underline style */
	previewPptxTextUnderlineWavyHeavy: "Wavy heavy",
	/** Presentation editor — underline style */
	previewPptxTextUnderlineWavyDouble: "Double wavy",
	/** Presentation editor — menu of more text formats: strikethrough kinds, case, character spacing */
	previewPptxTextMoreFormats: "More text formats",
	/** Presentation editor — menu section and command: how letters are cased */
	previewPptxTextCase: "Change case",
	/** Presentation editor — letter case: as typed */
	previewPptxTextCaseNone: "As typed",
	/** Presentation editor — menu section: space between letters */
	previewPptxTextCharacterSpacing: "Character spacing",
	/** Presentation editor — bullets gallery: no bullet */
	previewPptxTextBulletNone: "None",
	/** Presentation editor — bullets gallery entry */
	previewPptxTextBulletFilledRound: "Filled round bullets",
	/** Presentation editor — bullets gallery entry */
	previewPptxTextBulletHollowRound: "Hollow round bullets",
	/** Presentation editor — bullets gallery entry */
	previewPptxTextBulletFilledSquare: "Filled square bullets",
	/** Presentation editor — bullets gallery entry */
	previewPptxTextBulletCheck: "Check mark bullets",
	/** Presentation editor — bullets gallery entry */
	previewPptxTextBulletArrow: "Arrow bullets",
	/** Presentation editor — numbering gallery entry, e.g. "1. 2. 3." */
	previewPptxTextNumberArabicPeriod: "1. 2. 3.",
	/** Presentation editor — numbering gallery entry */
	previewPptxTextNumberArabicParenR: "1) 2) 3)",
	/** Presentation editor — numbering gallery entry */
	previewPptxTextNumberRomanUcPeriod: "I. II. III.",
	/** Presentation editor — numbering gallery entry */
	previewPptxTextNumberRomanLcPeriod: "i. ii. iii.",
	/** Presentation editor — numbering gallery entry */
	previewPptxTextNumberAlphaUcPeriod: "A. B. C.",
	/** Presentation editor — numbering gallery entry */
	previewPptxTextNumberAlphaLcParenR: "a) b) c)",
	/** Presentation editor — numbering gallery entry */
	previewPptxTextNumberAlphaLcPeriod: "a. b. c.",
	/** Presentation editor — numbering gallery: no numbering */
	previewPptxTextNumberNone: "None",
	/** Presentation editor — button: moves the paragraph one list level up */
	previewPptxTextLevelDecrease: "Decrease list level",
	/** Presentation editor — button: moves the paragraph one list level down */
	previewPptxTextLevelIncrease: "Increase list level",
	/** Presentation editor — alignment: spreads the letters over the whole line */
	previewPptxTextAlignDistributed: "Distributed",
	/** Presentation editor — menu: the direction text runs in the box */
	previewPptxTextDirection: "Text direction",
	/** Presentation editor — text direction */
	previewPptxTextDirectionHorizontal: "Horizontal",
	/** Presentation editor — text direction: turned a quarter clockwise */
	previewPptxTextDirectionRotate90: "Rotate all text 90°",
	/** Presentation editor — text direction: turned a quarter anticlockwise */
	previewPptxTextDirectionRotate270: "Rotate all text 270°",
	/** Presentation editor — text direction: letters stacked top to bottom */
	previewPptxTextDirectionStacked: "Stacked",
	/** Presentation editor — menu: where the text sits in its box, top to bottom */
	previewPptxTextAnchor: "Align text",
	/** Presentation editor — text placement in its box */
	previewPptxTextAnchorTop: "Top",
	/** Presentation editor — text placement in its box */
	previewPptxTextAnchorMiddle: "Middle",
	/** Presentation editor — text placement in its box */
	previewPptxTextAnchorBottom: "Bottom",
	/** Presentation editor — menu: how many columns the text box has */
	previewPptxTextColumns: "Columns",
	/** Presentation editor — number of text columns, e.g. "2 columns" */
	previewPptxTextColumnsCount_one: "{{count}} column",
	/** Presentation editor — number of text columns, e.g. "2 columns" */
	previewPptxTextColumnsCount_other: "{{count}} columns",
	/** Presentation editor — toggle: the paragraph runs right to left */
	previewPptxTextRightToLeft: "Right-to-left text",
	/** Presentation editor — button and dialog: a link on the selected text */
	previewPptxTextLink: "Link",
	/** Presentation editor — link dialog description */
	previewPptxTextLinkDescription: "Link the selected text to a web address or to a slide in this presentation.",
	/** Presentation editor — link dialog: what the link goes to */
	previewPptxTextLinkKind: "Link to",
	/** Presentation editor — link dialog choice */
	previewPptxTextLinkWeb: "Web or email address",
	/** Presentation editor — link dialog choice */
	previewPptxTextLinkSlide: "Slide in this presentation",
	/** Presentation editor — link dialog field */
	previewPptxTextLinkAddress: "Address",
	/** Presentation editor — link dialog field error */
	previewPptxTextLinkAddressInvalid: "Links can go to web (http, https) and email (mailto) addresses only.",
	/** Presentation editor — link dialog button: takes the link off the text */
	previewPptxTextLinkRemove: "Remove link",
	/** Presentation editor — link dialog button */
	previewPptxTextLinkApply: "Apply",
	/** Presentation editor — link dialog button */
	previewPptxTextLinkCancel: "Cancel",
	/** Shortcut description — presentation editor: underline the selected text */
	previewPptxShortcutUnderline: "Underline",
	/** Shortcut description — presentation editor: lowers the selected text below the line, again removes it */
	previewPptxShortcutSubscript: "Subscript",
	/** Shortcut description — presentation editor: raises the selected text above the line, again removes it */
	previewPptxShortcutSuperscript: "Superscript",
	/** Shortcut description — presentation editor: removes the selected text's character formatting */
	previewPptxShortcutClearFormatting: "Clear formatting",
	/** Shortcut description — presentation editor: the next larger font size */
	previewPptxShortcutGrowFont: "Increase font size",
	/** Shortcut description — presentation editor: the next smaller font size */
	previewPptxShortcutShrinkFont: "Decrease font size",
	/** Shortcut description — presentation editor */
	previewPptxShortcutAlignLeft: "Align text left",
	/** Shortcut description — presentation editor */
	previewPptxShortcutAlignCenter: "Center text",
	/** Shortcut description — presentation editor */
	previewPptxShortcutAlignRight: "Align text right",
	/** Shortcut description — presentation editor */
	previewPptxShortcutJustify: "Justify text",
	/** Shortcut description — presentation editor: a new line in the same paragraph */
	previewPptxShortcutLineBreak: "Line break",
	/** Shortcut description — presentation editor: one list level down (at a paragraph's start) */
	previewPptxShortcutLevelDown: "Increase list level",
	/** Shortcut description — presentation editor: one list level up */
	previewPptxShortcutLevelUp: "Decrease list level",
	/** Shortcut description — presentation editor: the paragraph one level up */
	previewPptxShortcutPromote: "Promote paragraph",
	/** Shortcut description — presentation editor: the paragraph one level down */
	previewPptxShortcutDemote: "Demote paragraph",
	/** Shortcut description — presentation editor: the selected paragraphs above the one before them */
	previewPptxShortcutMoveParagraphUp: "Move paragraphs up",
	/** Shortcut description — presentation editor: the selected paragraphs below the one after them */
	previewPptxShortcutMoveParagraphDown: "Move paragraphs down",
	/** Shortcut description — presentation editor: the next title or body placeholder, or a new slide after the last */
	previewPptxShortcutNextPlaceholder: "Next placeholder",
	/** Presentation editor Home tab button opening the Paragraph dialog (indents, spacing, tab stops) */
	previewPptxTextParagraphAction: "Paragraph…",
	/** Presentation editor Paragraph dialog description */
	previewPptxTextParagraphDescription: "Indents, spacing and tab stops of the selected paragraphs. Fields left as they are don't change.",
	/** Presentation editor Paragraph dialog and Text box dialog button: applies the changes */
	previewPptxTextDialogApply: "Apply",
	/** Presentation editor line spacing rule: one line */
	previewPptxTextLineSingle: "Single",
	/** Presentation editor line spacing rule: one and a half lines */
	previewPptxTextLineOnePointFive: "1.5 lines",
	/** Presentation editor line spacing rule: two lines */
	previewPptxTextLineDouble: "Double",
	/** Presentation editor Paragraph dialog field: the spacing of the default tab stops; {{unit}} is in or cm */
	previewPptxTextDefaultTab: "Default tab stops ({{unit}})",
	/** Presentation editor Paragraph dialog list entry: a tab stop's position ({{position}} {{unit}}) and alignment */
	previewPptxTextTabStopEntry: "{{position}} {{unit}} · {{alignment}}",
	/** Presentation editor Paragraph dialog error: the tab stop position is no valid length, or the list is full */
	previewPptxTextTabInvalid: "Enter a valid position; a paragraph holds at most 32 tab stops.",
	/** Presentation editor Paragraph dialog note: the selected paragraphs hold different tab stops */
	previewPptxTextTabsMixed: "The paragraphs have different tab stops. Stops set here are added to each paragraph's own.",
	/** Presentation editor Home tab button opening the Text box dialog (autofit, wrapping, margins) */
	previewPptxTextBoxAction: "Text box options…",
	/** Presentation editor Text box dialog title */
	previewPptxTextBoxTitle: "Text box",
	/** Presentation editor Text box dialog description */
	previewPptxTextBoxDescription: "How the text fits the selected shapes, and the space between the text and the shape's edges.",
	/** Presentation editor Text box dialog: label of the autofit choice */
	previewPptxTextAutofit: "Autofit",
	/** Presentation editor autofit choice: the text keeps its size and may overflow */
	previewPptxTextAutofitNone: "Do not autofit",
	/** Presentation editor autofit choice: the text gets smaller when it overflows the shape */
	previewPptxTextAutofitShrink: "Shrink text on overflow",
	/** Presentation editor autofit choice: the shape grows or shrinks to fit its text */
	previewPptxTextAutofitResize: "Resize shape to fit text",
	/** Presentation editor Text box dialog: label of the wrapping choice */
	previewPptxTextWrapping: "Wrapping",
	/** Presentation editor wrapping choice: lines break at the shape's width */
	previewPptxTextWrap: "Wrap text in shape",
	/** Presentation editor wrapping choice: each line runs on past the shape's width */
	previewPptxTextNoWrap: "Do not wrap text",
	/** Presentation editor Text box dialog: label of the internal margins */
	previewPptxTextMargins: "Internal margins",
	/** Presentation editor Text box dialog field: left internal margin; {{unit}} is in or cm */
	previewPptxTextMarginLeft: "Left ({{unit}})",
	/** Presentation editor Text box dialog field: right internal margin; {{unit}} is in or cm */
	previewPptxTextMarginRight: "Right ({{unit}})",
	/** Presentation editor Text box dialog field: top internal margin; {{unit}} is in or cm */
	previewPptxTextMarginTop: "Top ({{unit}})",
	/** Presentation editor Text box dialog field: bottom internal margin; {{unit}} is in or cm */
	previewPptxTextMarginBottom: "Bottom ({{unit}})",
	/** Presentation editor Shape Format tab: the ribbon group styling the text itself (fill, outline, effects) */
	previewPptxWordArtStyles: "WordArt Styles",
	/** Presentation editor WordArt Styles: the gallery of ready-made text styles */
	previewPptxWordArtGallery: "WordArt",
	/** Presentation editor WordArt gallery: remove the text fill, outline and effects the text was given */
	previewPptxWordArtClear: "Clear WordArt",
	/** Presentation editor WordArt Styles: the colour or gradient inside the letters */
	previewPptxWordArtTextFill: "Text fill",
	/** Presentation editor Text fill: transparent letters */
	previewPptxWordArtNoFill: "No fill",
	/** Presentation editor Text fill: heading of the gradient choices */
	previewPptxWordArtGradients: "Gradients",
	/** Presentation editor Text fill: a gradient choice; {{color}} is a theme colour name */
	previewPptxWordArtGradientItem: "Gradient: {{color}}",
	/** Presentation editor WordArt Styles: the line drawn around the letters */
	previewPptxWordArtTextOutline: "Text outline",
	/** Presentation editor Text outline: remove the outline */
	previewPptxWordArtNoOutline: "No outline",
	/** Presentation editor WordArt Styles: shadow, reflection and glow of the letters */
	previewPptxWordArtTextEffects: "Text effects",
	/** Presentation editor WordArt gallery item; {{fill}} is a theme colour name */
	previewPptxWordArtFillShadow: "Fill: {{fill}}; Shadow",
	/** Presentation editor WordArt gallery item; {{fill}} and {{outline}} are theme colour names */
	previewPptxWordArtFillOutline: "Fill: {{fill}}; Outline: {{outline}}",
	/** Presentation editor WordArt gallery item; {{fill}} and {{outline}} are theme colour names */
	previewPptxWordArtFillOutlineShadow: "Fill: {{fill}}; Outline: {{outline}}; Shadow",
	/** Presentation editor WordArt gallery item; {{fill}}, {{outline}} and {{glow}} are theme colour names */
	previewPptxWordArtFillOutlineGlow: "Fill: {{fill}}; Outline: {{outline}}; Glow: {{glow}}",
	/** Presentation editor WordArt gallery item; {{fill}} is a theme colour name */
	previewPptxWordArtGradient: "Gradient fill: {{fill}}",
	/** Presentation editor WordArt gallery item; {{fill}} is a theme colour name */
	previewPptxWordArtFillReflection: "Fill: {{fill}}; Reflection"
}
