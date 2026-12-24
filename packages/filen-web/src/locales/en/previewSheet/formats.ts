// "preview" namespace, spreadsheet viewer — the formats a spreadsheet opens as beyond .xlsx,
// CSV and TSV. Spread into preview.ts; same catalog rules.
export const previewSheetFormats = {
	/** Spreadsheet viewer — note beside the cell contents for a legacy Excel template (.xlt), which opens view-only; the "Save as .xlsx" button beside it makes an editable copy */
	previewSheetReadOnlyXlt: "Old .xlt template format — view only.",
	/** Spreadsheet viewer — confirm dialog body before a legacy Excel template (.xlt) is saved as an .xlsx copy: what the conversion keeps and loses */
	previewSheetSaveAsXlsxXltBody:
		"An editable .xlsx copy is saved in the same directory, and the .xlt stays as it is. Values, formulas, formatting, column widths, row heights and named ranges come along; charts, pictures, conditional formatting, data validation, pivot tables, macros and other content the copy cannot hold are left out. An Excel 5.0/95 file keeps only its values.",
	/** Spreadsheet viewer — note beside the cell contents for an Excel binary workbook (.xlsb), which opens view-only; the "Save as .xlsx" button beside it makes an editable copy */
	previewSheetReadOnlyXlsb: "Excel binary .xlsb format — view only.",
	/** Spreadsheet viewer — confirm dialog body before an Excel binary workbook (.xlsb) is saved as an .xlsx copy: what the conversion keeps and loses */
	previewSheetSaveAsXlsxXlsbBody:
		"An editable .xlsx copy is saved in the same directory, and the .xlsb stays as it is. Values, formulas, formatting, column widths, row heights and named ranges come along; charts, pictures, conditional formatting and other content the copy cannot hold are left out."
}
