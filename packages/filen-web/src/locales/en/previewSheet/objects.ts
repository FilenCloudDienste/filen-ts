// "preview" namespace, spreadsheet viewer — pictures, shapes and other drawing objects. Spread
// into preview.ts; same catalog rules.
export const previewSheetObjects = {
	/** Spreadsheet Insert menu — opens the link dialog for the selection, as Ctrl/Cmd+K does */
	previewSheetInsertLink: "Link…",
	/** Spreadsheet Insert menu — adds a note to the active cell (or opens its note), as Shift+F2 does */
	previewSheetInsertNote: "Note",
	/** Spreadsheet Insert menu and grid menu — inserts a picture from this device at the active cell */
	previewSheetObjectImageFromFile: "Image from file…",
	/** Spreadsheet Insert menu and grid menu — inserts a picture from the user's Filen drive at the active cell */
	previewSheetObjectImageFromDrive: "Image from drive…",
	/** Spreadsheet grid menu — submenu holding the two ways to insert a picture */
	previewSheetObjectInsertImage: "Insert image",
	/** Drive picker for a spreadsheet picture — title */
	previewSheetObjectDriveTitle: "Insert an image from your drive",
	/** Drive picker for a spreadsheet picture — description */
	previewSheetObjectDriveDescription: "Pick an image to place at the active cell.",
	/** Spreadsheet grid menu, with a picture or shape selected — opens the alt text dialog */
	previewSheetObjectAltText: "Edit alt text…",
	/** Alt text dialog for a picture, shape or chart — title */
	previewSheetObjectAltTextTitle: "Alt text",
	/** Alt text dialog — what the field is for */
	previewSheetObjectAltTextDescription: "Describe the object for people who can't see it.",
	/** Alt text dialog — the field's label */
	previewSheetObjectAltTextLabel: "Description",
	/** Alt text dialog — saves the text */
	previewSheetObjectAltTextApply: "Apply",
	/** Spreadsheet grid menu, with a picture or shape selected — deletes it */
	previewSheetObjectDelete: "Delete object",
	/** Spreadsheet grid menu, with a group of shapes selected — makes each of its shapes an object of its own */
	previewSheetObjectUngroup: "Ungroup",
	/** Accessible name of a picture with neither alt text nor a name */
	previewSheetObjectPicture: "Picture",
	/** Accessible name of a shape or text box with neither alt text nor a name */
	previewSheetObjectShape: "Shape",
	/** Accessible name of a chart with neither alt text nor a name */
	previewSheetObjectChart: "Chart",
	/** Accessible name of any other drawing object with neither alt text nor a name */
	previewSheetObjectOther: "Object",
	/** Toast — the picture is over the size a workbook takes */
	previewSheetObjectTooLarge: "This image is larger than 25 MB, the most an image in a workbook can be.",
	/** Toast — the picture has too many pixels */
	previewSheetObjectPixels: "This image has more than 20 megapixels, the most an image in a workbook can have.",
	/** Toast — the file is not a picture a workbook shows */
	previewSheetObjectFormat: "This file isn't an image a workbook can show. Use a PNG, JPEG, GIF, BMP, TIFF, SVG or WebP image.",
	/** Toast — HEIC pictures are refused by name */
	previewSheetObjectHeic: "HEIC images can't be shown in a workbook. Convert the image to JPEG or PNG first.",
	/** Toast — AVIF pictures are refused by name */
	previewSheetObjectAvif: "AVIF images can't be shown in a workbook. Convert the image to JPEG or PNG first.",
	/** Toast — the picture's bytes do not read */
	previewSheetObjectCorrupt: "This image couldn't be read. It may be damaged.",
	/** Toast — reading, converting or inserting the picture failed */
	previewSheetObjectFailed: "The image couldn't be inserted.",
	/** Toast — an animated picture went in as its first frame */
	previewSheetObjectAnimated: "This image is animated. Its first frame was inserted.",
	/** Toast — the file locks the object against moving or resizing */
	previewSheetObjectLocked: "This object is locked in the file and can't be moved or resized.",
	/** Spreadsheet Insert ribbon — opens the gallery of shapes to insert at the active cell */
	previewSheetShapesMenu: "Shapes",
	/** Spreadsheet Insert ribbon — inserts a text box at the active cell */
	previewSheetTextBox: "Text box",
	/** Spreadsheet Insert ribbon — opens the list of WordArt looks to insert at the active cell */
	previewSheetWordArt: "WordArt",
	/** WordArt list — dark text with a shadow */
	previewSheetWordArtDark: "Fill: Text color; Shadow",
	/** WordArt list — text in the theme's first accent colour with a shadow */
	previewSheetWordArtAccent1: "Fill: Accent 1; Shadow",
	/** WordArt list — light text outlined in the theme's second accent colour */
	previewSheetWordArtAccent2Outline: "Fill: Background; Outline: Accent 2",
	/** WordArt list — text in the theme's fourth accent colour with a shadow */
	previewSheetWordArtAccent4: "Fill: Accent 4; Shadow",
	/** WordArt list — text shaded from the first accent colour to the fifth */
	previewSheetWordArtGradient: "Gradient fill: Accent 1 to Accent 5",
	/** WordArt list — light text outlined in the theme's fifth accent colour */
	previewSheetWordArtAccent5Outline: "Fill: Background; Outline: Accent 5",
	/** Spreadsheet Insert ribbon — opens the icon picker */
	previewSheetIcons: "Icons",
	/** Icon picker — title */
	previewSheetIconsTitle: "Insert icon",
	/** Icon picker — description */
	previewSheetIconsDescription: "Pick an icon to place at the active cell as a picture.",
	/** Icon picker — the search field's label and placeholder */
	previewSheetIconsSearch: "Search icons",
	/** Icon picker — no icon matches the search */
	previewSheetIconsNone: "No icons match your search.",
	/** Icon picker — more icons match than are shown */
	previewSheetIconsMore: "Only the first 240 matches are shown. Type more to narrow the list.",
	/** The text a new WordArt holds until it is changed */
	previewSheetWordArtText: "Your text here",
	/** Spreadsheet grid menu, with a shape or text box selected — opens the dialog editing its text */
	previewSheetShapeEditText: "Edit text…",
	/** Shape text dialog — title */
	previewSheetShapeTextTitle: "Shape text",
	/** Shape text dialog — the field's label; each line is a paragraph */
	previewSheetShapeTextLabel: "Text",
	/** Shape text dialog — saves the text */
	previewSheetShapeTextApply: "Apply",
	/** Toast — shapes and text boxes can't be added to or edited in an OpenDocument spreadsheet */
	previewSheetShapeOds: "Shapes and text boxes can't be added or edited in OpenDocument spreadsheets. Save as .xlsx to change them.",
	/** Toast — the sheet's drawing part is damaged, so its objects can't be shown or changed */
	previewSheetDrawingUnavailable: "The pictures and shapes on this sheet couldn't be read, so they can't be changed."
}
