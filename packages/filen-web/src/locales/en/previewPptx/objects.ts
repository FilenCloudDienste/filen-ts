// "preview" namespace, presentation editor: inserting objects (Insert tab: table, pictures, shapes, text box) and the
// contextual Shape Format, Picture and Table tabs. Spread into preview.ts; same catalog rules.
export const previewPptxObjects = {
	/** Presentation editor — Insert tab group and button: insert a table */
	previewPptxInsertTable: "Table",
	/** Presentation editor — Insert ▸ Table grid: the size of the table under the pointer, e.g. "3 × 2 table" (columns × rows) */
	previewPptxInsertTableGrid: "{{cols}} × {{rows}} table",
	/** Presentation editor — Insert ▸ Table menu item opening a dialog for any size */
	previewPptxInsertTableCustom: "Insert table…",
	/** Presentation editor — Insert table dialog title */
	previewPptxInsertTableTitle: "Insert table",
	/** Presentation editor — Insert table dialog description */
	previewPptxInsertTableDescription: "Choose how many rows and columns the table has.",
	/** Presentation editor — Insert table dialog field */
	previewPptxInsertTableRows: "Rows",
	/** Presentation editor — Insert table dialog field */
	previewPptxInsertTableColumns: "Columns",
	/** Presentation editor — Insert table dialog error: a count outside the allowed range */
	previewPptxInsertTableRange: "Enter a number from 1 to {{max}}.",
	/** Presentation editor — dialog submit button that inserts the object */
	previewPptxInsertApply: "Insert",
	/** Presentation editor — dialog cancel button */
	previewPptxInsertCancel: "Cancel",
	/** Presentation editor — Insert tab group and menu: insert pictures */
	previewPptxInsertPictures: "Pictures",
	/** Presentation editor — Insert ▸ Pictures: from a file on this device */
	previewPptxInsertPictureDevice: "This device…",
	/** Presentation editor — Insert ▸ Pictures: from the user's Filen drive */
	previewPptxInsertPictureDrive: "From Filen…",
	/** Presentation editor — title of the drive picker for a picture */
	previewPptxInsertPictureDriveTitle: "Insert a picture",
	/** Presentation editor — description of the drive picker for a picture */
	previewPptxInsertPictureDriveDescription: "Choose a picture from your drive.",
	/** Presentation editor — error toast: a picture over the 25 MB limit was not taken */
	previewPptxPictureTooLarge: "This picture is larger than 25 MB, the most a picture in a presentation can be.",
	/** Presentation editor — error toast: a picture with too many pixels was not taken; {{max}} is the limit in megapixels, e.g. "50" */
	previewPptxPicturePixels: "This picture has more than {{max}} megapixels, the most a picture in a presentation can have.",
	/** Presentation editor — error toast: the file is not a picture a presentation can show */
	previewPptxPictureFormat: "This file isn't a picture presentations can show. Use a PNG, JPEG, GIF, SVG or WebP picture.",
	/** Presentation editor — error toast: an HEIC/HEIF picture (iPhone photos) was not taken */
	previewPptxPictureHeic: "HEIC pictures can't be shown in presentations. Convert it to JPEG or PNG first.",
	/** Presentation editor — error toast: an AVIF picture was not taken */
	previewPptxPictureAvif: "AVIF pictures can't be shown in presentations. Convert it to JPEG or PNG first.",
	/** Presentation editor — Insert tab group and menu: insert a shape */
	previewPptxInsertShapes: "Shapes",
	/** Presentation editor — Insert tab button: insert an equation typed as LaTeX (PowerPoint's Insert ▸ Equation), or edit the equation selected */
	previewPptxInsertEquation: "Equation",
	/** Presentation editor — title of the dialog where a new equation is typed as LaTeX */
	previewPptxEquationInsertTitle: "Insert equation",
	/** Presentation editor — title of the dialog where the selected equation is changed as LaTeX */
	previewPptxEquationEditTitle: "Edit equation",
	/** Presentation editor — Insert tab button: insert a text box */
	previewPptxInsertTextBox: "Text box",
	/** Presentation editor — Insert tab group and button: the date, footer and slide number the slides show */
	previewPptxInsertHeaderFooter: "Header & footer",
	/** Presentation editor — Insert tab button: the date (a field at the caret in text, else the Header and footer dialog) */
	previewPptxInsertDateTime: "Date & time",
	/** Presentation editor — Insert tab button: the slide number (a field at the caret in text, else the Header and footer dialog) */
	previewPptxInsertSlideNumber: "Slide number",
	/** Presentation editor — Header and footer dialog title */
	previewPptxHeaderFooterTitle: "Header and footer",
	/** Presentation editor — Header and footer dialog description */
	previewPptxHeaderFooterBody: "Choose what the slides show in their footer area.",
	/** Presentation editor — Header and footer dialog switch: show the date and time */
	previewPptxHeaderFooterDate: "Date and time",
	/** Presentation editor — Header and footer dialog option: the date updates to the current date */
	previewPptxHeaderFooterDateAuto: "Update automatically",
	/** Presentation editor — Header and footer dialog option: the date is text that does not change */
	previewPptxHeaderFooterDateFixed: "Fixed",
	/** Presentation editor — Header and footer dialog field: the date format */
	previewPptxHeaderFooterDateFormat: "Format",
	/** Presentation editor — Header and footer dialog field: the fixed date text */
	previewPptxHeaderFooterDateFixedText: "Date text",
	/** Presentation editor — Header and footer dialog switch: show the slide number */
	previewPptxHeaderFooterSlideNumber: "Slide number",
	/** Presentation editor — Header and footer dialog switch: show a footer */
	previewPptxHeaderFooterFooter: "Footer",
	/** Presentation editor — Header and footer dialog field: the footer's text */
	previewPptxHeaderFooterFooterText: "Footer text",
	/** Presentation editor — Header and footer dialog switch: title slides show none of these */
	previewPptxHeaderFooterNotOnTitle: "Don't show on title slide",
	/** Presentation editor — Header and footer dialog button: apply to the selected slides */
	previewPptxHeaderFooterApply: "Apply",
	/** Presentation editor — Header and footer dialog button: apply to every slide */
	previewPptxHeaderFooterApplyAll: "Apply to all",
	/** Presentation editor — Shapes gallery section */
	previewPptxShapesLines: "Lines",
	/** Presentation editor — Shapes gallery section */
	previewPptxShapesRectangles: "Rectangles",
	/** Presentation editor — Shapes gallery section */
	previewPptxShapesBasic: "Basic shapes",
	/** Presentation editor — Shapes gallery section */
	previewPptxShapesArrows: "Block arrows",
	/** Presentation editor — Shapes gallery section */
	previewPptxShapesEquation: "Equation shapes",
	/** Presentation editor — Shapes gallery section */
	previewPptxShapesFlowchart: "Flowchart",
	/** Presentation editor — Shapes gallery section */
	previewPptxShapesStarsBanners: "Stars and banners",
	/** Presentation editor — Shapes gallery section */
	previewPptxShapesCallouts: "Callouts",
	/** Presentation editor — Shapes gallery section */
	previewPptxShapesActionButtons: "Action buttons",
	/** Presentation editor — shape name in the Shapes gallery */
	previewPptxShapeLine: "Line",
	/** Presentation editor — shape name in the Shapes gallery */
	previewPptxShapeElbowConnector: "Elbow connector",
	/** Presentation editor — shape name in the Shapes gallery */
	previewPptxShapeCurvedConnector: "Curved connector",
	/** Presentation editor — shape name in the Shapes gallery */
	previewPptxShapeRect: "Rectangle",
	/** Presentation editor — shape name in the Shapes gallery */
	previewPptxShapeRoundRect: "Rounded rectangle",
	/** Presentation editor — shape name in the Shapes gallery */
	previewPptxShapeEllipse: "Oval",
	/** Presentation editor — shape name in the Shapes gallery */
	previewPptxShapeTriangle: "Triangle",
	/** Presentation editor — shape name in the Shapes gallery */
	previewPptxShapeRtTriangle: "Right triangle",
	/** Presentation editor — shape name in the Shapes gallery */
	previewPptxShapeParallelogram: "Parallelogram",
	/** Presentation editor — shape name in the Shapes gallery */
	previewPptxShapeTrapezoid: "Trapezoid",
	/** Presentation editor — shape name in the Shapes gallery */
	previewPptxShapeDiamond: "Diamond",
	/** Presentation editor — shape name in the Shapes gallery */
	previewPptxShapePentagon: "Pentagon",
	/** Presentation editor — shape name in the Shapes gallery */
	previewPptxShapeHexagon: "Hexagon",
	/** Presentation editor — shape name in the Shapes gallery */
	previewPptxShapeOctagon: "Octagon",
	/** Presentation editor — shape name in the Shapes gallery */
	previewPptxShapePlus: "Cross",
	/** Presentation editor — shape name in the Shapes gallery */
	previewPptxShapeDonut: "Ring",
	/** Presentation editor — shape name in the Shapes gallery */
	previewPptxShapeFrame: "Frame",
	/** Presentation editor — shape name in the Shapes gallery */
	previewPptxShapeHeart: "Heart",
	/** Presentation editor — shape name in the Shapes gallery */
	previewPptxShapeSmileyFace: "Smiley face",
	/** Presentation editor — shape name in the Shapes gallery */
	previewPptxShapeCloud: "Cloud",
	/** Presentation editor — shape name in the Shapes gallery */
	previewPptxShapeRightArrow: "Right arrow",
	/** Presentation editor — shape name in the Shapes gallery */
	previewPptxShapeLeftArrow: "Left arrow",
	/** Presentation editor — shape name in the Shapes gallery */
	previewPptxShapeUpArrow: "Up arrow",
	/** Presentation editor — shape name in the Shapes gallery */
	previewPptxShapeDownArrow: "Down arrow",
	/** Presentation editor — shape name in the Shapes gallery */
	previewPptxShapeStar5: "5-point star",
	/** Presentation editor — shape name in the Shapes gallery */
	previewPptxShapeLineArrow: "Line arrow",
	/** Presentation editor — shape name in the Shapes gallery */
	previewPptxShapeLineDoubleArrow: "Line arrow: double",
	/** Presentation editor — shape name in the Shapes gallery */
	previewPptxShapeElbowArrow: "Elbow arrow connector",
	/** Presentation editor — shape name in the Shapes gallery */
	previewPptxShapeElbowDoubleArrow: "Elbow double-arrow connector",
	/** Presentation editor — shape name in the Shapes gallery */
	previewPptxShapeCurvedArrow: "Curved arrow connector",
	/** Presentation editor — shape name in the Shapes gallery */
	previewPptxShapeCurvedDoubleArrow: "Curved double-arrow connector",
	/** Presentation editor — shape name in the Shapes gallery */
	previewPptxShapeSnip1Rect: "Rectangle: single corner snipped",
	/** Presentation editor — shape name in the Shapes gallery */
	previewPptxShapeSnip2SameRect: "Rectangle: top corners snipped",
	/** Presentation editor — shape name in the Shapes gallery */
	previewPptxShapeSnip2DiagRect: "Rectangle: diagonal corners snipped",
	/** Presentation editor — shape name in the Shapes gallery */
	previewPptxShapeSnipRoundRect: "Rectangle: top corners one rounded and one snipped",
	/** Presentation editor — shape name in the Shapes gallery */
	previewPptxShapeRound1Rect: "Rectangle: single corner rounded",
	/** Presentation editor — shape name in the Shapes gallery */
	previewPptxShapeRound2SameRect: "Rectangle: top corners rounded",
	/** Presentation editor — shape name in the Shapes gallery */
	previewPptxShapeRound2DiagRect: "Rectangle: diagonal corners rounded",
	/** Presentation editor — shape name in the Shapes gallery */
	previewPptxShapeHeptagon: "Heptagon",
	/** Presentation editor — shape name in the Shapes gallery */
	previewPptxShapeDecagon: "Decagon",
	/** Presentation editor — shape name in the Shapes gallery */
	previewPptxShapeDodecagon: "Dodecagon",
	/** Presentation editor — shape name in the Shapes gallery */
	previewPptxShapePie: "Partial circle",
	/** Presentation editor — shape name in the Shapes gallery */
	previewPptxShapeChord: "Chord",
	/** Presentation editor — shape name in the Shapes gallery */
	previewPptxShapeTeardrop: "Teardrop",
	/** Presentation editor — shape name in the Shapes gallery */
	previewPptxShapeHalfFrame: "Half frame",
	/** Presentation editor — shape name in the Shapes gallery */
	previewPptxShapeCorner: "L-shape",
	/** Presentation editor — shape name in the Shapes gallery */
	previewPptxShapeDiagStripe: "Diagonal stripe",
	/** Presentation editor — shape name in the Shapes gallery */
	previewPptxShapePlaque: "Plaque",
	/** Presentation editor — shape name in the Shapes gallery */
	previewPptxShapeCan: "Cylinder",
	/** Presentation editor — shape name in the Shapes gallery */
	previewPptxShapeCube: "Cube",
	/** Presentation editor — shape name in the Shapes gallery */
	previewPptxShapeBevel: "Bevel",
	/** Presentation editor — shape name in the Shapes gallery */
	previewPptxShapeNoSmoking: '"No" symbol',
	/** Presentation editor — shape name in the Shapes gallery */
	previewPptxShapeBlockArc: "Block arc",
	/** Presentation editor — shape name in the Shapes gallery */
	previewPptxShapeFoldedCorner: "Folded corner",
	/** Presentation editor — shape name in the Shapes gallery */
	previewPptxShapeLightningBolt: "Lightning bolt",
	/** Presentation editor — shape name in the Shapes gallery */
	previewPptxShapeSun: "Sun",
	/** Presentation editor — shape name in the Shapes gallery */
	previewPptxShapeMoon: "Moon",
	/** Presentation editor — shape name in the Shapes gallery */
	previewPptxShapeArc: "Arc",
	/** Presentation editor — shape name in the Shapes gallery */
	previewPptxShapeBracketPair: "Double bracket",
	/** Presentation editor — shape name in the Shapes gallery */
	previewPptxShapeBracePair: "Double brace",
	/** Presentation editor — shape name in the Shapes gallery */
	previewPptxShapeLeftBracket: "Left bracket",
	/** Presentation editor — shape name in the Shapes gallery */
	previewPptxShapeRightBracket: "Right bracket",
	/** Presentation editor — shape name in the Shapes gallery */
	previewPptxShapeLeftBrace: "Left brace",
	/** Presentation editor — shape name in the Shapes gallery */
	previewPptxShapeRightBrace: "Right brace",
	/** Presentation editor — shape name in the Shapes gallery */
	previewPptxShapeLeftRightArrow: "Left-right arrow",
	/** Presentation editor — shape name in the Shapes gallery */
	previewPptxShapeUpDownArrow: "Up-down arrow",
	/** Presentation editor — shape name in the Shapes gallery */
	previewPptxShapeQuadArrow: "Quad arrow",
	/** Presentation editor — shape name in the Shapes gallery */
	previewPptxShapeLeftRightUpArrow: "Left-right-up arrow",
	/** Presentation editor — shape name in the Shapes gallery */
	previewPptxShapeBentArrow: "Bent arrow",
	/** Presentation editor — shape name in the Shapes gallery */
	previewPptxShapeUturnArrow: "U-turn arrow",
	/** Presentation editor — shape name in the Shapes gallery */
	previewPptxShapeLeftUpArrow: "Left-up arrow",
	/** Presentation editor — shape name in the Shapes gallery */
	previewPptxShapeBentUpArrow: "Bent-up arrow",
	/** Presentation editor — shape name in the Shapes gallery */
	previewPptxShapeCurvedRightArrow: "Curved right arrow",
	/** Presentation editor — shape name in the Shapes gallery */
	previewPptxShapeCurvedLeftArrow: "Curved left arrow",
	/** Presentation editor — shape name in the Shapes gallery */
	previewPptxShapeCurvedUpArrow: "Curved up arrow",
	/** Presentation editor — shape name in the Shapes gallery */
	previewPptxShapeCurvedDownArrow: "Curved down arrow",
	/** Presentation editor — shape name in the Shapes gallery */
	previewPptxShapeStripedRightArrow: "Striped right arrow",
	/** Presentation editor — shape name in the Shapes gallery */
	previewPptxShapeNotchedRightArrow: "Notched right arrow",
	/** Presentation editor — shape name in the Shapes gallery */
	previewPptxShapeHomePlate: "Pentagon arrow",
	/** Presentation editor — shape name in the Shapes gallery */
	previewPptxShapeChevron: "Chevron",
	/** Presentation editor — shape name in the Shapes gallery */
	previewPptxShapeRightArrowCallout: "Right arrow callout",
	/** Presentation editor — shape name in the Shapes gallery */
	previewPptxShapeDownArrowCallout: "Down arrow callout",
	/** Presentation editor — shape name in the Shapes gallery */
	previewPptxShapeLeftArrowCallout: "Left arrow callout",
	/** Presentation editor — shape name in the Shapes gallery */
	previewPptxShapeUpArrowCallout: "Up arrow callout",
	/** Presentation editor — shape name in the Shapes gallery */
	previewPptxShapeLeftRightArrowCallout: "Left-right arrow callout",
	/** Presentation editor — shape name in the Shapes gallery */
	previewPptxShapeQuadArrowCallout: "Quad arrow callout",
	/** Presentation editor — shape name in the Shapes gallery */
	previewPptxShapeCircularArrow: "Circular arrow",
	/** Presentation editor — shape name in the Shapes gallery */
	previewPptxShapeMathPlus: "Plus sign",
	/** Presentation editor — shape name in the Shapes gallery */
	previewPptxShapeMathMinus: "Minus sign",
	/** Presentation editor — shape name in the Shapes gallery */
	previewPptxShapeMathMultiply: "Multiplication sign",
	/** Presentation editor — shape name in the Shapes gallery */
	previewPptxShapeMathDivide: "Division sign",
	/** Presentation editor — shape name in the Shapes gallery */
	previewPptxShapeMathEqual: "Equals",
	/** Presentation editor — shape name in the Shapes gallery */
	previewPptxShapeMathNotEqual: "Not equal",
	/** Presentation editor — shape name in the Shapes gallery */
	previewPptxShapeFlowChartProcess: "Flowchart: process",
	/** Presentation editor — shape name in the Shapes gallery */
	previewPptxShapeFlowChartAlternateProcess: "Flowchart: alternate process",
	/** Presentation editor — shape name in the Shapes gallery */
	previewPptxShapeFlowChartDecision: "Flowchart: decision",
	/** Presentation editor — shape name in the Shapes gallery */
	previewPptxShapeFlowChartInputOutput: "Flowchart: data",
	/** Presentation editor — shape name in the Shapes gallery */
	previewPptxShapeFlowChartPredefinedProcess: "Flowchart: predefined process",
	/** Presentation editor — shape name in the Shapes gallery */
	previewPptxShapeFlowChartInternalStorage: "Flowchart: internal storage",
	/** Presentation editor — shape name in the Shapes gallery */
	previewPptxShapeFlowChartDocument: "Flowchart: document",
	/** Presentation editor — shape name in the Shapes gallery */
	previewPptxShapeFlowChartMultidocument: "Flowchart: multidocument",
	/** Presentation editor — shape name in the Shapes gallery */
	previewPptxShapeFlowChartTerminator: "Flowchart: terminator",
	/** Presentation editor — shape name in the Shapes gallery */
	previewPptxShapeFlowChartPreparation: "Flowchart: preparation",
	/** Presentation editor — shape name in the Shapes gallery */
	previewPptxShapeFlowChartManualInput: "Flowchart: manual input",
	/** Presentation editor — shape name in the Shapes gallery */
	previewPptxShapeFlowChartManualOperation: "Flowchart: manual operation",
	/** Presentation editor — shape name in the Shapes gallery */
	previewPptxShapeFlowChartConnector: "Flowchart: connector",
	/** Presentation editor — shape name in the Shapes gallery */
	previewPptxShapeFlowChartOffpageConnector: "Flowchart: off-page connector",
	/** Presentation editor — shape name in the Shapes gallery */
	previewPptxShapeFlowChartPunchedCard: "Flowchart: card",
	/** Presentation editor — shape name in the Shapes gallery */
	previewPptxShapeFlowChartPunchedTape: "Flowchart: punched tape",
	/** Presentation editor — shape name in the Shapes gallery */
	previewPptxShapeFlowChartSummingJunction: "Flowchart: summing junction",
	/** Presentation editor — shape name in the Shapes gallery */
	previewPptxShapeFlowChartOr: "Flowchart: or",
	/** Presentation editor — shape name in the Shapes gallery */
	previewPptxShapeFlowChartCollate: "Flowchart: collate",
	/** Presentation editor — shape name in the Shapes gallery */
	previewPptxShapeFlowChartSort: "Flowchart: sort",
	/** Presentation editor — shape name in the Shapes gallery */
	previewPptxShapeFlowChartExtract: "Flowchart: extract",
	/** Presentation editor — shape name in the Shapes gallery */
	previewPptxShapeFlowChartMerge: "Flowchart: merge",
	/** Presentation editor — shape name in the Shapes gallery */
	previewPptxShapeFlowChartOnlineStorage: "Flowchart: stored data",
	/** Presentation editor — shape name in the Shapes gallery */
	previewPptxShapeFlowChartDelay: "Flowchart: delay",
	/** Presentation editor — shape name in the Shapes gallery */
	previewPptxShapeFlowChartMagneticTape: "Flowchart: sequential access storage",
	/** Presentation editor — shape name in the Shapes gallery */
	previewPptxShapeFlowChartMagneticDisk: "Flowchart: magnetic disk",
	/** Presentation editor — shape name in the Shapes gallery */
	previewPptxShapeFlowChartMagneticDrum: "Flowchart: direct access storage",
	/** Presentation editor — shape name in the Shapes gallery */
	previewPptxShapeFlowChartDisplay: "Flowchart: display",
	/** Presentation editor — shape name in the Shapes gallery */
	previewPptxShapeIrregularSeal1: "Explosion: 8 points",
	/** Presentation editor — shape name in the Shapes gallery */
	previewPptxShapeIrregularSeal2: "Explosion: 14 points",
	/** Presentation editor — shape name in the Shapes gallery */
	previewPptxShapeStar4: "4-point star",
	/** Presentation editor — shape name in the Shapes gallery */
	previewPptxShapeStar6: "6-point star",
	/** Presentation editor — shape name in the Shapes gallery */
	previewPptxShapeStar7: "7-point star",
	/** Presentation editor — shape name in the Shapes gallery */
	previewPptxShapeStar8: "8-point star",
	/** Presentation editor — shape name in the Shapes gallery */
	previewPptxShapeStar10: "10-point star",
	/** Presentation editor — shape name in the Shapes gallery */
	previewPptxShapeStar12: "12-point star",
	/** Presentation editor — shape name in the Shapes gallery */
	previewPptxShapeStar16: "16-point star",
	/** Presentation editor — shape name in the Shapes gallery */
	previewPptxShapeStar24: "24-point star",
	/** Presentation editor — shape name in the Shapes gallery */
	previewPptxShapeStar32: "32-point star",
	/** Presentation editor — shape name in the Shapes gallery */
	previewPptxShapeRibbon2: "Ribbon: tilted up",
	/** Presentation editor — shape name in the Shapes gallery */
	previewPptxShapeRibbon: "Ribbon: tilted down",
	/** Presentation editor — shape name in the Shapes gallery */
	previewPptxShapeEllipseRibbon2: "Ribbon: curved and tilted up",
	/** Presentation editor — shape name in the Shapes gallery */
	previewPptxShapeEllipseRibbon: "Ribbon: curved and tilted down",
	/** Presentation editor — shape name in the Shapes gallery */
	previewPptxShapeVerticalScroll: "Vertical scroll",
	/** Presentation editor — shape name in the Shapes gallery */
	previewPptxShapeHorizontalScroll: "Horizontal scroll",
	/** Presentation editor — shape name in the Shapes gallery */
	previewPptxShapeWave: "Wave",
	/** Presentation editor — shape name in the Shapes gallery */
	previewPptxShapeDoubleWave: "Double wave",
	/** Presentation editor — shape name in the Shapes gallery */
	previewPptxShapeWedgeRectCallout: "Speech bubble: rectangle",
	/** Presentation editor — shape name in the Shapes gallery */
	previewPptxShapeWedgeRoundRectCallout: "Speech bubble: rounded rectangle",
	/** Presentation editor — shape name in the Shapes gallery */
	previewPptxShapeWedgeEllipseCallout: "Speech bubble: oval",
	/** Presentation editor — shape name in the Shapes gallery */
	previewPptxShapeCloudCallout: "Thought bubble: cloud",
	/** Presentation editor — shape name in the Shapes gallery */
	previewPptxShapeBorderCallout1: "Callout: line",
	/** Presentation editor — shape name in the Shapes gallery */
	previewPptxShapeBorderCallout2: "Callout: bent line",
	/** Presentation editor — shape name in the Shapes gallery */
	previewPptxShapeBorderCallout3: "Callout: double bent line",
	/** Presentation editor — shape name in the Shapes gallery */
	previewPptxShapeAccentCallout1: "Callout: line with accent bar",
	/** Presentation editor — shape name in the Shapes gallery */
	previewPptxShapeAccentCallout2: "Callout: bent line with accent bar",
	/** Presentation editor — shape name in the Shapes gallery */
	previewPptxShapeAccentCallout3: "Callout: double bent line with accent bar",
	/** Presentation editor — shape name in the Shapes gallery */
	previewPptxShapeCallout1: "Callout: line with no border",
	/** Presentation editor — shape name in the Shapes gallery */
	previewPptxShapeCallout2: "Callout: bent line with no border",
	/** Presentation editor — shape name in the Shapes gallery */
	previewPptxShapeCallout3: "Callout: double bent line with no border",
	/** Presentation editor — shape name in the Shapes gallery */
	previewPptxShapeAccentBorderCallout1: "Callout: line with border and accent bar",
	/** Presentation editor — shape name in the Shapes gallery */
	previewPptxShapeAccentBorderCallout2: "Callout: bent line with border and accent bar",
	/** Presentation editor — shape name in the Shapes gallery */
	previewPptxShapeAccentBorderCallout3: "Callout: double bent line with border and accent bar",
	/** Presentation editor — shape name in the Shapes gallery */
	previewPptxShapeActionButtonBackPrevious: "Action button: back or previous",
	/** Presentation editor — shape name in the Shapes gallery */
	previewPptxShapeActionButtonForwardNext: "Action button: forward or next",
	/** Presentation editor — shape name in the Shapes gallery */
	previewPptxShapeActionButtonBeginning: "Action button: go to beginning",
	/** Presentation editor — shape name in the Shapes gallery */
	previewPptxShapeActionButtonEnd: "Action button: go to end",
	/** Presentation editor — shape name in the Shapes gallery */
	previewPptxShapeActionButtonHome: "Action button: go home",
	/** Presentation editor — shape name in the Shapes gallery */
	previewPptxShapeActionButtonInformation: "Action button: get information",
	/** Presentation editor — shape name in the Shapes gallery */
	previewPptxShapeActionButtonReturn: "Action button: go back",
	/** Presentation editor — shape name in the Shapes gallery */
	previewPptxShapeActionButtonMovie: "Action button: video",
	/** Presentation editor — shape name in the Shapes gallery */
	previewPptxShapeActionButtonDocument: "Action button: document",
	/** Presentation editor — shape name in the Shapes gallery */
	previewPptxShapeActionButtonSound: "Action button: sound",
	/** Presentation editor — shape name in the Shapes gallery */
	previewPptxShapeActionButtonHelp: "Action button: help",
	/** Presentation editor — shape name in the Shapes gallery */
	previewPptxShapeActionButtonBlank: "Action button: blank",
	/** Presentation editor — Shapes gallery, Lines section: a drawing tool for a shape of curves through clicked points */
	previewPptxShapeToolCurve: "Curve",
	/** Presentation editor — Shapes gallery, Lines section: a drawing tool for a shape of straight segments (click) and freehand runs (drag) */
	previewPptxShapeToolFreeform: "Freeform: shape",
	/** Presentation editor — Shapes gallery, Lines section: a drawing tool for one freehand stroke */
	previewPptxShapeToolScribble: "Freeform: scribble",
	/** Presentation editor — Shapes gallery: how to finish the curve and freeform drawing tools */
	previewPptxShapeDrawHint: "Double-click or press Enter to finish; click the start to close the shape; Esc cancels.",
	/** Presentation editor, slide — accessible name of the slide while a freeform shape is being drawn */
	previewPptxShapeDrawing:
		"Drawing a shape. Click to add points, or move with the arrow keys and press Space to add one; drag to draw freehand; Enter finishes, Escape cancels.",
	/** Presentation editor — Shape Format tab group */
	previewPptxShapeStyles: "Shape styles",
	/** Presentation editor — Shape Format menu: change the selected shapes' outline or edit its points */
	previewPptxShapeEditShape: "Edit shape",
	/** Presentation editor — Edit Shape menu: replace the selected shapes' outline with another preset shape */
	previewPptxShapeChangeShape: "Change shape",
	/** Presentation editor — Edit Shape menu: drag the points of the selected shape's outline */
	previewPptxShapeEditPoints: "Edit points",
	/** Presentation editor — toast: Edit Points was chosen on a shape whose outline is not one path it can edit */
	previewPptxShapeEditPointsUnavailable: "The points of this shape's outline can't be edited.",
	/** Presentation editor — Shape Format menu: combine the outlines of the selected shapes into new ones */
	previewPptxShapeMerge: "Merge shapes",
	/** Presentation editor — Merge Shapes menu: one shape covering everything the selected shapes cover */
	previewPptxShapeMergeUnion: "Union",
	/** Presentation editor — Merge Shapes menu: one shape covering the selected shapes, their overlaps cut out */
	previewPptxShapeMergeCombine: "Combine",
	/** Presentation editor — Merge Shapes menu: the selected shapes cut into a shape for every piece their outlines bound */
	previewPptxShapeMergeFragment: "Fragment",
	/** Presentation editor — Merge Shapes menu: one shape covering only where all the selected shapes overlap */
	previewPptxShapeMergeIntersect: "Intersect",
	/** Presentation editor — Merge Shapes menu: the first selected shape with the others cut out of it */
	previewPptxShapeMergeSubtract: "Subtract",
	/** Presentation editor — toast: a merge left nothing (the shapes do not overlap where it needs them to) */
	previewPptxShapeMergeEmpty: "Merging these shapes leaves nothing.",
	/** Presentation editor — toast: a shape's outline could not be read or is too detailed to merge */
	previewPptxShapeMergeUnavailable: "These shapes can't be merged.",
	/** Presentation editor, slide — accessible name of the slide while a shape's points are edited */
	previewPptxShapeEditingPoints:
		"Editing shape points. Drag a point or click the outline to add one; Tab moves between points, arrow keys move the point, Delete removes it, Escape ends.",
	/** Presentation editor — Shape Format button: the fill colour of the selected shapes */
	previewPptxShapeFill: "Shape fill",
	/** Presentation editor — Shape Format: remove the fill */
	previewPptxShapeNoFill: "No fill",
	/** Presentation editor — Shape Format button: the outline of the selected shapes */
	previewPptxShapeOutline: "Shape outline",
	/** Presentation editor — Shape Format: remove the outline */
	previewPptxShapeNoOutline: "No outline",
	/** Presentation editor — Shape Format menu: the outline's thickness */
	previewPptxShapeOutlineWeight: "Weight",
	/** Presentation editor — an outline thickness in points, e.g. "1.5 pt" */
	previewPptxShapeOutlinePoints: "{{points, number}} pt",
	/** Presentation editor — Shape Fill menu: open Format Shape at its fill (gradient, picture, pattern, transparency) */
	previewPptxShapeMoreFill: "More fill options…",
	/** Presentation editor — Shape Outline menu: open Format Shape at its line */
	previewPptxShapeMoreLine: "More line options…",
	/** Presentation editor — Format Shape dialog title */
	previewPptxShapeFormatShape: "Format shape",
	/** Presentation editor — Format Shape dialog description */
	previewPptxShapeFormatShapeBody: "Set the fill or the line of the selected shapes.",
	/** Presentation editor — Format Shape dialog tab and field: the shape's fill */
	previewPptxShapeFormatFill: "Fill",
	/** Presentation editor — Format Shape dialog tab and field: the shape's outline */
	previewPptxShapeFormatLine: "Line",
	/** Presentation editor — Format Shape: a solid line (as opposed to no line) */
	previewPptxShapeSolidLine: "Solid line",
	/** Presentation editor — Format Shape field: transparency in percent (0 opaque, 100 invisible) */
	previewPptxShapeTransparency: "Transparency (%)",
	/** Presentation editor — Format Shape field: line width in points */
	previewPptxShapeLineWidth: "Width (pt)",
	/** Presentation editor — Shape Outline menu section and Format Shape field: the line's dash style */
	previewPptxShapeDashes: "Dashes",
	/** Presentation editor — dash style: an unbroken line */
	previewPptxShapeDashSolid: "Solid",
	/** Presentation editor — dash style */
	previewPptxShapeDashRoundDot: "Round dot",
	/** Presentation editor — dash style */
	previewPptxShapeDashSquareDot: "Square dot",
	/** Presentation editor — dash style */
	previewPptxShapeDashDash: "Dash",
	/** Presentation editor — dash style */
	previewPptxShapeDashDashDot: "Dash dot",
	/** Presentation editor — dash style */
	previewPptxShapeDashLongDash: "Long dash",
	/** Presentation editor — dash style */
	previewPptxShapeDashLongDashDot: "Long dash dot",
	/** Presentation editor — dash style */
	previewPptxShapeDashLongDashDotDot: "Long dash dot dot",
	/** Presentation editor — Shape Outline menu section: arrowheads at the line's ends */
	previewPptxShapeArrows: "Arrows",
	/** Presentation editor — Shape Outline arrow preset: {{begin}} and {{end}} are arrowhead names, e.g. "None – Triangle" */
	previewPptxShapeArrowPair: "{{begin}} – {{end}}",
	/** Presentation editor — Format Shape field: the arrowhead at the line's start */
	previewPptxShapeArrowBegin: "Begin arrow",
	/** Presentation editor — Format Shape field: the arrowhead at the line's end */
	previewPptxShapeArrowEnd: "End arrow",
	/** Presentation editor — arrowhead type: none */
	previewPptxShapeArrowNone: "None",
	/** Presentation editor — arrowhead type: a filled triangle */
	previewPptxShapeArrowTriangle: "Triangle",
	/** Presentation editor — arrowhead type: an open (line) arrow */
	previewPptxShapeArrowOpen: "Open arrow",
	/** Presentation editor — arrowhead type: a stealth (notched) arrow */
	previewPptxShapeArrowStealth: "Stealth arrow",
	/** Presentation editor — arrowhead type */
	previewPptxShapeArrowDiamond: "Diamond",
	/** Presentation editor — arrowhead type */
	previewPptxShapeArrowOval: "Oval",
	/** Presentation editor — Shape Format menu: shadow, glow, soft edges and reflection */
	previewPptxShapeEffects: "Shape effects",
	/** Presentation editor — Shape Effects submenu */
	previewPptxShapeShadow: "Shadow",
	/** Presentation editor — Shape Effects: remove the shadow */
	previewPptxShapeNoShadow: "No shadow",
	/** Presentation editor — Shadow submenu section: shadows outside the shape */
	previewPptxShapeShadowOuter: "Outer",
	/** Presentation editor — Shadow submenu section: shadows inside the shape */
	previewPptxShapeShadowInner: "Inner",
	/** Presentation editor — outer shadow preset: offset towards the bottom right */
	previewPptxShapeShadowOuter_bottomRight: "Offset: bottom right",
	/** Presentation editor — outer shadow preset */
	previewPptxShapeShadowOuter_bottom: "Offset: bottom",
	/** Presentation editor — outer shadow preset */
	previewPptxShapeShadowOuter_bottomLeft: "Offset: bottom left",
	/** Presentation editor — outer shadow preset */
	previewPptxShapeShadowOuter_right: "Offset: right",
	/** Presentation editor — outer shadow preset */
	previewPptxShapeShadowOuter_left: "Offset: left",
	/** Presentation editor — outer shadow preset */
	previewPptxShapeShadowOuter_topRight: "Offset: top right",
	/** Presentation editor — outer shadow preset */
	previewPptxShapeShadowOuter_top: "Offset: top",
	/** Presentation editor — outer shadow preset */
	previewPptxShapeShadowOuter_topLeft: "Offset: top left",
	/** Presentation editor — inner shadow preset */
	previewPptxShapeShadowInner_topLeft: "Inside: top left",
	/** Presentation editor — inner shadow preset */
	previewPptxShapeShadowInner_top: "Inside: top",
	/** Presentation editor — inner shadow preset */
	previewPptxShapeShadowInner_bottomRight: "Inside: bottom right",
	/** Presentation editor — inner shadow preset */
	previewPptxShapeShadowInner_center: "Inside: center",
	/** Presentation editor — Shape Effects submenu */
	previewPptxShapeGlow: "Glow",
	/** Presentation editor — Shape Effects: remove the glow */
	previewPptxShapeNoGlow: "No glow",
	/** Presentation editor — a glow choice; {{color}} is a theme colour name, {{points}} its size */
	previewPptxShapeGlowVariation: "Glow: {{points}} pt, {{color}}",
	/** Presentation editor — Shape Effects submenu */
	previewPptxShapeSoftEdges: "Soft edges",
	/** Presentation editor — Shape Effects: remove the soft edges */
	previewPptxShapeNoSoftEdges: "No soft edges",
	/** Presentation editor — Shape Effects submenu */
	previewPptxShapeReflection: "Reflection",
	/** Presentation editor — Shape Effects: remove the reflection */
	previewPptxShapeNoReflection: "No reflection",
	/** Presentation editor — reflection preset: a short reflection touching the shape */
	previewPptxShapeReflectionTight: "Tight reflection",
	/** Presentation editor — reflection preset */
	previewPptxShapeReflectionHalf: "Half reflection",
	/** Presentation editor — reflection preset */
	previewPptxShapeReflectionFull: "Full reflection",
	/** Presentation editor — Shape Effects submenu: a raised edge drawn around the shape */
	previewPptxShapeBevelEffect: "Bevel",
	/** Presentation editor — Shape Effects: remove the bevel */
	previewPptxShapeNoBevel: "No bevel",
	/** Presentation editor — bevel preset (PowerPoint's name) */
	previewPptxShapeBevel_circle: "Circle",
	/** Presentation editor — bevel preset (PowerPoint's name) */
	previewPptxShapeBevel_relaxedInset: "Relaxed inset",
	/** Presentation editor — bevel preset (PowerPoint's name) */
	previewPptxShapeBevel_cross: "Cross",
	/** Presentation editor — bevel preset (PowerPoint's name) */
	previewPptxShapeBevel_coolSlant: "Cool slant",
	/** Presentation editor — bevel preset (PowerPoint's name) */
	previewPptxShapeBevel_angle: "Angle",
	/** Presentation editor — bevel preset (PowerPoint's name) */
	previewPptxShapeBevel_softRound: "Soft round",
	/** Presentation editor — bevel preset (PowerPoint's name) */
	previewPptxShapeBevel_convex: "Convex",
	/** Presentation editor — bevel preset (PowerPoint's name) */
	previewPptxShapeBevel_slope: "Slope",
	/** Presentation editor — bevel preset (PowerPoint's name) */
	previewPptxShapeBevel_divot: "Divot",
	/** Presentation editor — bevel preset (PowerPoint's name) */
	previewPptxShapeBevel_riblet: "Riblet",
	/** Presentation editor — bevel preset (PowerPoint's name) */
	previewPptxShapeBevel_hardEdge: "Hard edge",
	/** Presentation editor — bevel preset (PowerPoint's name) */
	previewPptxShapeBevel_artDeco: "Art deco",
	/** Presentation editor — Shape Format menu: preset fill, line and effect combinations in theme colours */
	previewPptxShapeStyleGallery: "Shape style gallery",
	/** Presentation editor — Shape style gallery row: white fill with a coloured outline */
	previewPptxShapeStyleOutline: "Colored outline",
	/** Presentation editor — Shape style gallery row: coloured fill */
	previewPptxShapeStyleFill: "Colored fill",
	/** Presentation editor — Shape style gallery row: light coloured fill with a coloured outline */
	previewPptxShapeStyleLight: "Light fill",
	/** Presentation editor — Shape style gallery row: gradient fill with a shadow */
	previewPptxShapeStyleIntense: "Intense effect",
	/** Presentation editor — a Shape style gallery item; {{style}} is the row, {{color}} a theme colour name */
	previewPptxShapeStyleItem: "{{style}}: {{color}}",
	/** Presentation editor — Shape Format, Picture and SmartArt Format group with the selection's height and width */
	previewPptxSize: "Size",
	/** Presentation editor — Size group: height of the selection; {{unit}} is "cm" or "in" */
	previewPptxSizeHeight: "Height ({{unit}})",
	/** Presentation editor — Size group: width of the selection; {{unit}} is "cm" or "in" */
	previewPptxSizeWidth: "Width ({{unit}})",
	/** Presentation editor — Picture tab group */
	previewPptxPictureAdjust: "Adjust",
	/** Presentation editor — Picture tab button and dialog: change brightness, contrast, colour and transparency */
	previewPptxPictureCorrections: "Corrections",
	/** Presentation editor — picture corrections dialog description */
	previewPptxPictureCorrectionsDescription: "Change the picture's brightness, contrast and color.",
	/** Presentation editor — picture corrections field, a percentage from -100 to 100 */
	previewPptxPictureBrightness: "Brightness (%)",
	/** Presentation editor — picture corrections field, a percentage from -100 to 100 */
	previewPptxPictureContrast: "Contrast (%)",
	/** Presentation editor — picture corrections field, a percentage from 0 to 100 */
	previewPptxPictureTransparency: "Transparency (%)",
	/** Presentation editor — picture corrections switch: show the picture in shades of grey */
	previewPptxPictureGrayscale: "Grayscale",
	/** Presentation editor — Picture tab button: take every correction off the picture */
	previewPptxPictureReset: "Reset picture",
	/** Presentation editor — Picture tab button: put another image in the picture's place */
	previewPptxPictureChange: "Change picture",
	/** Presentation editor — Picture tab group and button: cut the picture's edges */
	previewPptxPictureCrop: "Crop",
	/** Presentation editor — crop dialog description */
	previewPptxPictureCropDescription: "Enter how much to cut from each edge of the picture.",
	/** Presentation editor — crop dialog field, percent of the picture's width or height */
	previewPptxPictureCropLeft: "Left (%)",
	/** Presentation editor — crop dialog field */
	previewPptxPictureCropTop: "Top (%)",
	/** Presentation editor — crop dialog field */
	previewPptxPictureCropRight: "Right (%)",
	/** Presentation editor — crop dialog field */
	previewPptxPictureCropBottom: "Bottom (%)",
	/** Presentation editor — crop dialog error: the edges cut more than the whole picture */
	previewPptxPictureCropTooMuch: "The edges together must leave part of the picture.",
	/** Presentation editor — Picture tab menu: recolor the picture */
	previewPptxPictureColor: "Color",
	/** Presentation editor — Color menu heading for the colour modes */
	previewPptxPictureRecolor: "Recolor",
	/** Presentation editor — Color menu item: the picture's own colours */
	previewPptxPictureRecolorNone: "No recolor",
	/** Presentation editor — Color menu item: brown tones of an old photograph */
	previewPptxPictureRecolorSepia: "Sepia",
	/** Presentation editor — Color menu item: very light and low contrast, for a picture behind text */
	previewPptxPictureRecolorWashout: "Washout",
	/** Presentation editor — Color menu item: black and white only, a quarter of the tones black */
	previewPptxPictureRecolorBlackWhite25: "Black and white: 25%",
	/** Presentation editor — Color menu item: black and white only, half of the tones black */
	previewPptxPictureRecolorBlackWhite50: "Black and white: 50%",
	/** Presentation editor — Color menu item: black and white only, three quarters of the tones black */
	previewPptxPictureRecolorBlackWhite75: "Black and white: 75%",
	/** Presentation editor — Color menu heading for the theme colour variations */
	previewPptxPictureRecolorVariations: "Variations",
	/** Presentation editor — Color menu item: the picture in dark tones of a theme colour; {{color}} its name */
	previewPptxPictureRecolorDark: "{{color}} dark",
	/** Presentation editor — Color menu item: the picture in light tones of a theme colour; {{color}} its name */
	previewPptxPictureRecolorLight: "{{color}} light",
	/** Presentation editor — Picture tab group and gallery of frames, shadows and edges */
	previewPptxPictureStyles: "Picture styles",
	/** Presentation editor — Picture style: a thin white frame */
	previewPptxPictureStyleSimpleWhite: "Simple frame, white",
	/** Presentation editor — Picture style: a thin black frame */
	previewPptxPictureStyleSimpleBlack: "Simple frame, black",
	/** Presentation editor — Picture style: a wide black frame */
	previewPptxPictureStyleThickBlack: "Thick frame, black",
	/** Presentation editor — Picture style: a shadow below and to the right */
	previewPptxPictureStyleDropShadow: "Drop shadow rectangle",
	/** Presentation editor — Picture style: a soft shadow all around */
	previewPptxPictureStyleCenterShadow: "Center shadow rectangle",
	/** Presentation editor — Picture style: edges fading out */
	previewPptxPictureStyleSoftEdge: "Soft edge rectangle",
	/** Presentation editor — Picture style: rounded corners with a reflection below */
	previewPptxPictureStyleReflectedRounded: "Reflected rounded rectangle",
	/** Presentation editor — Picture style: two opposite corners rounded, a white frame */
	previewPptxPictureStyleRoundedWhite: "Rounded diagonal corner, white",
	/** Presentation editor — Picture style: an oval with a white frame and a shadow */
	previewPptxPictureStyleOval: "Oval",
	/** Presentation editor — Picture tab menu: the picture's outline colour, weight and dashes */
	previewPptxPictureBorder: "Picture border",
	/** Presentation editor — Picture tab menu: shadow, glow, soft edges, reflection and bevel */
	previewPptxPictureEffects: "Picture effects",
	/** Presentation editor — Picture tab menu beside Crop */
	previewPptxPictureCropOptions: "Crop options",
	/** Presentation editor — Crop options submenu: cut the picture to a shape's outline */
	previewPptxPictureCropToShape: "Crop to shape",
	/** Presentation editor — Crop options submenu: cut the picture to width:height proportions */
	previewPptxPictureAspectRatio: "Aspect ratio",
	/** Presentation editor — Aspect ratio item; {{width}} and {{height}} are small whole numbers, e.g. 16:9 */
	previewPptxPictureAspectRatioItem: "{{width}}:{{height}}",
	/** Presentation editor — Crop options item: fill the picture's box, cutting what overflows */
	previewPptxPictureFill: "Fill",
	/** Presentation editor — Crop options item: show the whole picture, the box fitted to it */
	previewPptxPictureFit: "Fit",
	/** Presentation editor — Crop options item opening the crop dialog */
	previewPptxPictureCropEdges: "Crop by edges",
	/** Presentation editor — dialog field error: a value outside its range */
	previewPptxValueRange: "Enter a number from {{min}} to {{max}}.",
	/** Presentation editor — dialog submit button applying the change */
	previewPptxObjectsApply: "Apply",
	/** Presentation editor — Table tab group */
	previewPptxTableRowsColumns: "Rows & columns",
	/** Presentation editor — Table tab command */
	previewPptxTableInsertAbove: "Insert above",
	/** Presentation editor — Table tab command */
	previewPptxTableInsertBelow: "Insert below",
	/** Presentation editor — Table tab command */
	previewPptxTableInsertLeft: "Insert left",
	/** Presentation editor — Table tab command */
	previewPptxTableInsertRight: "Insert right",
	/** Presentation editor — Table tab menu */
	previewPptxTableDelete: "Delete",
	/** Presentation editor — Table tab command */
	previewPptxTableDeleteRows: "Delete rows",
	/** Presentation editor — Table tab command */
	previewPptxTableDeleteColumns: "Delete columns",
	/** Presentation editor — Table tab command */
	previewPptxTableDeleteTable: "Delete table",
	/** Presentation editor — Table tab group */
	previewPptxTableMerge: "Merge",
	/** Presentation editor — Table tab command */
	previewPptxTableMergeCells: "Merge cells",
	/** Presentation editor — Table tab command */
	previewPptxTableSplitCells: "Split cells",
	/** Presentation editor — announced when a range of table cells is selected (Shift+click or Shift+drag), e.g. "2 × 3 cells selected" */
	previewPptxTableRangeSelected: "{{rows}} × {{cols}} cells selected",
	/** Presentation editor — Table tab group */
	previewPptxTableCellSize: "Cell size",
	/** Presentation editor — Table tab command: make the selected rows the same height */
	previewPptxTableDistributeRows: "Distribute rows",
	/** Presentation editor — Table tab command: make the selected columns the same width */
	previewPptxTableDistributeColumns: "Distribute columns",
	/** Presentation editor — Table tab group and menu */
	previewPptxTableStyles: "Table styles",
	/** Presentation editor — a table style in the gallery; {{accent}} is 1–6 */
	previewPptxTableStyleAccent: "Medium Style 2 – Accent {{accent}}",
	/** Presentation editor — a table style in the gallery */
	previewPptxTableStyleDark: "Medium Style 2",
	/** Presentation editor — table style gallery item: a table without a style */
	previewPptxTableStyleNone: "No style",
	/** Presentation editor — Table tab group */
	previewPptxTableOptions: "Style options",
	/** Presentation editor — table style option */
	previewPptxTableHeaderRow: "Header row",
	/** Presentation editor — table style option */
	previewPptxTableTotalRow: "Total row",
	/** Presentation editor — table style option */
	previewPptxTableBandedRows: "Banded rows",
	/** Presentation editor — table style option */
	previewPptxTableFirstColumn: "First column",
	/** Presentation editor — table style option */
	previewPptxTableLastColumn: "Last column",
	/** Presentation editor — table style option */
	previewPptxTableBandedColumns: "Banded columns",
	/** Presentation editor — Table tab button: the fill of the selected cells */
	previewPptxTableShading: "Shading",
	/** Presentation editor — Table shading: no fill */
	previewPptxTableNoShading: "No shading",
	/** Presentation editor — Table tab group: the cells' border lines and the pen they are drawn with */
	previewPptxTableDrawBorders: "Draw borders",
	/** Presentation editor — Table tab menu: which sides of the selected cells get the pen's line */
	previewPptxTableBorders: "Borders",
	/** Presentation editor — Borders menu item */
	previewPptxTableBordersAll: "All borders",
	/** Presentation editor — Borders menu item */
	previewPptxTableBordersOutside: "Outside borders",
	/** Presentation editor — Borders menu item */
	previewPptxTableBordersInside: "Inside borders",
	/** Presentation editor — Borders menu item: removes every border of the selected cells */
	previewPptxTableBordersNone: "No border",
	/** Presentation editor — Borders menu item */
	previewPptxTableBordersTop: "Top border",
	/** Presentation editor — Borders menu item */
	previewPptxTableBordersBottom: "Bottom border",
	/** Presentation editor — Borders menu item */
	previewPptxTableBordersLeft: "Left border",
	/** Presentation editor — Borders menu item */
	previewPptxTableBordersRight: "Right border",
	/** Presentation editor — Borders menu item: the lines between the selected rows */
	previewPptxTableBordersInsideH: "Inside horizontal border",
	/** Presentation editor — Borders menu item: the lines between the selected columns */
	previewPptxTableBordersInsideV: "Inside vertical border",
	/** Presentation editor — Borders menu item: a line from the top left to the bottom right corner of each cell */
	previewPptxTableBordersDiagonalDown: "Diagonal down border",
	/** Presentation editor — Borders menu item: a line from the bottom left to the top right corner of each cell */
	previewPptxTableBordersDiagonalUp: "Diagonal up border",
	/** Presentation editor — Table tab menu: the width of the line the Borders menu draws */
	previewPptxTablePenWeight: "Pen weight",
	/** Presentation editor — Table tab button: the colour of the line the Borders menu draws */
	previewPptxTablePenColor: "Pen color",
	/** Presentation editor — Table tab group: where the cells' text sits */
	previewPptxTableAlignment: "Alignment",
	/** Presentation editor — Table tab button: the cells' text at their top */
	previewPptxTableAlignTop: "Align top",
	/** Presentation editor — Table tab button: the cells' text centred between their top and bottom */
	previewPptxTableAlignMiddle: "Center vertically",
	/** Presentation editor — Table tab button: the cells' text at their bottom */
	previewPptxTableAlignBottom: "Align bottom",
	/** Presentation editor — Table tab menu: which way the cells' text runs */
	previewPptxTableTextDirection: "Text direction",
	/** Presentation editor — Text direction option */
	previewPptxTableTextHorizontal: "Horizontal",
	/** Presentation editor — Text direction option: the text turned to run top to bottom */
	previewPptxTableTextRotate90: "Rotate all text 90°",
	/** Presentation editor — Text direction option: the text turned to run bottom to top */
	previewPptxTableTextRotate270: "Rotate all text 270°",
	/** Presentation editor — Table tab menu: the space between the cells' edges and their text */
	previewPptxTableCellMargins: "Cell margins",
	/** Presentation editor — Cell margins preset */
	previewPptxTableMarginsNormal: "Normal",
	/** Presentation editor — Cell margins preset */
	previewPptxTableMarginsNone: "None",
	/** Presentation editor — Cell margins preset */
	previewPptxTableMarginsNarrow: "Narrow",
	/** Presentation editor — Cell margins preset */
	previewPptxTableMarginsWide: "Wide",
	/** Presentation editor — Cell margins menu item opening the dialog */
	previewPptxTableMarginsCustom: "Custom margins…",
	/** Presentation editor — Cell margins dialog description */
	previewPptxTableMarginsDescription: "The space between the edges of the selected cells and their text.",
	/** Presentation editor — Cell margins dialog field; {{unit}} is in or cm */
	previewPptxTableMarginLeft: "Left ({{unit}})",
	/** Presentation editor — Cell margins dialog field; {{unit}} is in or cm */
	previewPptxTableMarginRight: "Right ({{unit}})",
	/** Presentation editor — Cell margins dialog field; {{unit}} is in or cm */
	previewPptxTableMarginTop: "Top ({{unit}})",
	/** Presentation editor — Cell margins dialog field; {{unit}} is in or cm */
	previewPptxTableMarginBottom: "Bottom ({{unit}})"
} as const
