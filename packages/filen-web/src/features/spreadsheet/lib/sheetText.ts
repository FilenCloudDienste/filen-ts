import type { SheetText } from "@filen/office/core/sheet"
import { i18n } from "@/lib/i18n"

// What a new pivot table and a table's first total row are labelled with in the app's language, as the workbook session
// takes them ("{function}" and "{field}" filled in with the data field's). A count of numbers is a count here, as in
// Excel, which names both alike.
export function sheetText(): SheetText {
	const count = i18n.t("preview:previewSheetPivotFnCount")

	return {
		pivot: {
			rowLabels: i18n.t("preview:previewSheetPivotRowLabels"),
			columnLabels: i18n.t("preview:previewSheetPivotColumnLabels"),
			grandTotal: i18n.t("preview:previewSheetSubtotalGrandLabel"),
			values: i18n.t("preview:previewSheetPivotAreaValues"),
			dataField: i18n.t("preview:previewSheetPivotDataField", { function: "{function}", field: "{field}" }),
			functions: {
				sum: i18n.t("preview:previewSheetPivotFnSum"),
				count,
				average: i18n.t("preview:previewSheetPivotFnAverage"),
				max: i18n.t("preview:previewSheetPivotFnMax"),
				min: i18n.t("preview:previewSheetPivotFnMin"),
				product: i18n.t("preview:previewSheetPivotFnProduct"),
				countNums: count,
				stdDev: i18n.t("preview:previewSheetPivotFnStdDev"),
				stdDevp: i18n.t("preview:previewSheetPivotFnStdDevp"),
				var: i18n.t("preview:previewSheetPivotFnVar"),
				varp: i18n.t("preview:previewSheetPivotFnVarp")
			}
		},
		tableTotal: i18n.t("preview:previewSheetTableTotalLabel")
	}
}
