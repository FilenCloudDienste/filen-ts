// "preview" namespace — strings both office editors use (DOCX editing and the spreadsheet viewer).
// Spread into preview.ts; same catalog rules.
export const previewOfficeShared = {
	/** Office editors — dialog title asking for the name comments, notes and tracked changes are signed with */
	previewOfficeAuthorNameTitle: "Your name in documents",
	/** Office editors — dialog body asking for the author name; it is synced and can be changed in settings */
	previewOfficeAuthorNameBody: "Comments and tracked changes show this name. You can change it later in settings.",
	/** Docx editor — body of the name prompt when an edit was not made because track changes needs the author's name */
	previewOfficeAuthorNameTrackBody:
		"Track changes is on, so every edit carries your name. Give it to keep editing, or turn track changes off.",
	/** Office editors — author name field label */
	previewOfficeAuthorNameLabel: "Name",
	/** Office editors — author name dialog submit button */
	previewOfficeAuthorNameSave: "Save",
	/** Docx editor — button in the name prompt turning track changes off instead of giving a name */
	previewOfficeTurnOffTracking: "Turn off track changes",
	/** Office editors — colour picker: automatic text colour (black on light, white on dark) */
	previewOfficeColorAutomatic: "Automatic",
	/** Office editors — colour picker: no highlight or shading */
	previewOfficeColorNone: "No color",
	/** Office editors — colour picker section heading */
	previewOfficeColorThemeColors: "Theme colors",
	/** Office editors — colour picker section heading */
	previewOfficeColorStandardColors: "Standard colors",
	/** Office editors — a theme colour variation's name; {{color}} is the colour, {{percent}} how much lighter */
	previewOfficeColorLighter: "{{color}}, lighter {{percent}}%",
	/** Office editors — a theme colour variation's name; {{color}} is the colour, {{percent}} how much darker */
	previewOfficeColorDarker: "{{color}}, darker {{percent}}%",
	/** Office editors — theme colour name */
	previewOfficeColorBackground1: "Background 1",
	/** Office editors — theme colour name */
	previewOfficeColorText1: "Text 1",
	/** Office editors — theme colour name */
	previewOfficeColorBackground2: "Background 2",
	/** Office editors — theme colour name */
	previewOfficeColorText2: "Text 2",
	/** Office editors — theme colour name */
	previewOfficeColorAccent1: "Accent 1",
	/** Office editors — theme colour name */
	previewOfficeColorAccent2: "Accent 2",
	/** Office editors — theme colour name */
	previewOfficeColorAccent3: "Accent 3",
	/** Office editors — theme colour name */
	previewOfficeColorAccent4: "Accent 4",
	/** Office editors — theme colour name */
	previewOfficeColorAccent5: "Accent 5",
	/** Office editors — theme colour name */
	previewOfficeColorAccent6: "Accent 6",
	/** Office editors — standard colour name */
	previewOfficeColorDarkRed: "Dark red",
	/** Office editors — standard colour name */
	previewOfficeColorRed: "Red",
	/** Office editors — standard colour name */
	previewOfficeColorOrange: "Orange",
	/** Office editors — standard colour name */
	previewOfficeColorYellow: "Yellow",
	/** Office editors — standard colour name */
	previewOfficeColorLightGreen: "Light green",
	/** Office editors — standard colour name */
	previewOfficeColorGreen: "Green",
	/** Office editors — standard colour name */
	previewOfficeColorLightBlue: "Light blue",
	/** Office editors — standard colour name */
	previewOfficeColorBlue: "Blue",
	/** Office editors — standard colour name */
	previewOfficeColorDarkBlue: "Dark blue",
	/** Office editors — standard colour name */
	previewOfficeColorPurple: "Purple",
	/** Office editors — Download as PDF of a password-protected file: title of the prompt asking the file's password first */
	previewOfficePdfPasswordTitle: "Protect the PDF",
	/** Office editors — that prompt's body: the PDF gets the file's own password */
	previewOfficePdfPasswordBody: "The PDF is protected with the document's password. Enter it to continue.",
	/** Office editors — that prompt's field label */
	previewOfficePdfPasswordLabel: "Document password",
	/** Office editors — that prompt's submit button */
	previewOfficePdfPasswordSubmit: "Download PDF",
	/** Office editors — that prompt, while the password is checked */
	previewOfficePdfPasswordChecking: "Checking password…",
	/** Office editors — that prompt, under the field after a wrong password */
	previewOfficePdfPasswordWrong: "That is not the document's password",
	/** Office editors — Download as PDF menu checkbox: the PDF is written as an archival PDF/A file (ISO 19005); off by default, unavailable for a password-protected file */
	previewOfficePdfA: "PDF/A (archival)",
	/** Office editors — Download as PDF menu checkbox: each PDF export first asks for passwords and permissions and encrypts the PDF with them; an archival PDF/A file can't be encrypted */
	previewOfficePdfEncrypt: "Encrypt with password",
	/** Office editors — title of the dialog choosing the passwords and permissions of an exported PDF */
	previewOfficePdfProtectTitle: "Encrypt the PDF",
	/** Office editors — that dialog's description under the title */
	previewOfficePdfProtectBody: "Choose who can open the PDF and what readers can do without the permissions password.",
	/** Office editors — that dialog: label of the password needed to open the PDF */
	previewOfficePdfProtectOpen: "Open password",
	/** Office editors — that dialog: hint under the open password */
	previewOfficePdfProtectOpenHint: "Leave empty to let anyone open the PDF; the restrictions below still apply.",
	/** Office editors — that dialog: label of the password that lifts the restrictions (the PDF's owner password) */
	previewOfficePdfProtectOwner: "Permissions password",
	/** Office editors — that dialog: hint under the permissions password */
	previewOfficePdfProtectOwnerHint: "Needed to restrict anything below; whoever enters it can do everything.",
	/** Office editors — that dialog: checkbox showing the typed passwords as plain text */
	previewOfficePdfProtectShow: "Show passwords",
	/** Office editors — that dialog: heading of the permission choices */
	previewOfficePdfProtectAllowed: "Allowed without the permissions password",
	/** Office editors — that dialog: label of the printing choice */
	previewOfficePdfProtectPrint: "Printing",
	/** Office editors — that dialog: printing choice, printing not allowed */
	previewOfficePdfProtectPrintNone: "Not allowed",
	/** Office editors — that dialog: printing choice, only a degraded low-resolution print */
	previewOfficePdfProtectPrintLow: "Low resolution",
	/** Office editors — that dialog: printing choice, full-quality printing */
	previewOfficePdfProtectPrintHigh: "High resolution",
	/** Office editors — that dialog: checkbox allowing changes to the content */
	previewOfficePdfProtectModify: "Editing",
	/** Office editors — that dialog: checkbox allowing copying text and images */
	previewOfficePdfProtectCopy: "Copying text and images",
	/** Office editors — that dialog: checkbox allowing adding comments and filling in forms */
	previewOfficePdfProtectAnnotate: "Comments",
	/** Office editors — that dialog: checkbox allowing filling in form fields */
	previewOfficePdfProtectFillForms: "Filling in forms",
	/** Office editors — that dialog: checkbox allowing inserting, rotating and deleting pages */
	previewOfficePdfProtectAssemble: "Inserting, rotating and deleting pages",
	/** Office editors — that dialog: error under a password PDF encryption refuses (it holds a prohibited character) */
	previewOfficePdfProtectRefused: "This password has a character PDF encryption can't use.",
	/** Office editors — that dialog: error when a permission is restricted without a permissions password */
	previewOfficePdfProtectOwnerRequired: "Set a permissions password to restrict what readers can do.",
	/** Office editors — that dialog: error when the permissions password equals the open password */
	previewOfficePdfProtectSame: "The permissions password must differ from the open password.",
	/** Office editors — that dialog: hint while there is nothing to protect yet */
	previewOfficePdfProtectNothing: "Set an open password or restrict a permission.",
	/** Office editors — that dialog: restrictions are only a request to other apps (exact wording); AES-256 is the encryption method, keep it as is */
	previewOfficePdfProtectAdvisory: "The PDF is encrypted with AES-256. Restrictions ask other apps to limit what readers do.",
	/** Office editors — that dialog's submit button, which starts the export */
	previewOfficePdfProtectSubmit: "Export",
	/** Office editors — error toast when a PDF export's permissions password was missing or equal to the open password */
	previewOfficePdfProtectionInvalid: "The permissions password must be set and differ from the open password.",
	/** Office documents — drawn in a chart as the name of a data series the file leaves unnamed; {{n}} is its position (1, 2, …), written without a space as Excel does */
	previewOfficeChartSeriesName: "Series{{n}}",
	/** Office documents — drawn as a chart's title where the file asks for an automatic one and names none */
	previewOfficeChartTitle: "Chart Title",
	/** Office documents — drawn as a chart axis's title where the file shows one without its text */
	previewOfficeChartAxisTitle: "Axis Title",
	/** Office documents — drawn beside a chart's value axis whose labels are shown in hundreds */
	previewOfficeChartUnitHundreds: "Hundreds",
	/** Office documents — drawn beside a chart's value axis whose labels are shown in thousands */
	previewOfficeChartUnitThousands: "Thousands",
	/** Office documents — drawn beside a chart's value axis whose labels are shown in millions */
	previewOfficeChartUnitMillions: "Millions",
	/** Office documents — drawn beside a chart's value axis whose labels are shown in billions (10^9) */
	previewOfficeChartUnitBillions: "Billions",
	/** Office documents — drawn beside a chart's value axis whose labels are shown in trillions (10^12) */
	previewOfficeChartUnitTrillions: "Trillions",
	/** Office documents — drawn as the label of the pie slice that joins the small values a bar-of-pie or pie-of-pie chart shows in its second plot */
	previewOfficeChartOther: "Other",
	/** Office documents — drawn in a waterfall chart's legend beside the colour of the bars that raise the running total */
	previewOfficeChartIncrease: "Increase",
	/** Office documents — drawn in a waterfall chart's legend beside the colour of the bars that lower the running total */
	previewOfficeChartDecrease: "Decrease",
	/** Office documents — drawn in a waterfall chart's legend beside the colour of the bars that show a total */
	previewOfficeChartTotal: "Total",
	/** Office editors — File menu submenu listing the files embedded in the document (an attached PDF, an embedded workbook), each saved as a download */
	previewOfficeEmbeddedFiles: "Embedded files",
	/** Office editors — Embedded files submenu while the document is read for its embedded files */
	previewOfficeEmbeddedFilesLoading: "Looking for embedded files…",
	/** Office editors — Embedded files submenu when the document holds no embedded file that can be saved */
	previewOfficeEmbeddedFilesNone: "No embedded files",
	/** Office editors — Embedded files submenu for a password-protected document, whose embedded files are sealed in it */
	previewOfficeEmbeddedFilesProtected: "Not available for a password-protected file",
	/** Office editors — Embedded files submenu when the document could not be read */
	previewOfficeEmbeddedFilesFailed: "The embedded files could not be read",
	/** Office editors — under an embedded file's name in the Embedded files submenu: opening the saved file (a program or script) can run code */
	previewOfficeEmbeddedFileExecutable: "Program or script: can run code when opened",
	/** Office editors — error toast when an embedded file could not be saved */
	previewOfficeEmbeddedFileSaveFailed: "The embedded file could not be saved",
	/** Office editors — toast after Replace all, for one replacement */
	previewOfficeReplacedCount_one: "Replaced {{count}} match",
	/** Office editors — as previewOfficeReplacedCount_one, for several */
	previewOfficeReplacedCount_other: "Replaced {{count}} matches"
}
