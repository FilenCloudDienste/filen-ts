import type { ChartText } from "@filen/office/core/drawingml"
import { i18n } from "@/lib/i18n"

// What charts show where the file names nothing (an unnamed series, an automatic chart or axis title, a waterfall's
// legend) in the app's language, as the chart renderer takes them ("{n}" filled in with the series' position).
export function officeChartText(): ChartText {
	return {
		series: i18n.t("preview:previewOfficeChartSeriesName", { n: "{n}" }),
		chartTitle: i18n.t("preview:previewOfficeChartTitle"),
		axisTitle: i18n.t("preview:previewOfficeChartAxisTitle"),
		displayUnits: {
			hundreds: i18n.t("preview:previewOfficeChartUnitHundreds"),
			thousands: i18n.t("preview:previewOfficeChartUnitThousands"),
			millions: i18n.t("preview:previewOfficeChartUnitMillions"),
			billions: i18n.t("preview:previewOfficeChartUnitBillions"),
			trillions: i18n.t("preview:previewOfficeChartUnitTrillions")
		},
		other: i18n.t("preview:previewOfficeChartOther"),
		increase: i18n.t("preview:previewOfficeChartIncrease"),
		decrease: i18n.t("preview:previewOfficeChartDecrease"),
		total: i18n.t("preview:previewOfficeChartTotal")
	}
}
