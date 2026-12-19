import { RulerIcon } from "lucide-react"
import { MeasureOverlay } from "@/features/pdf/annotations/annotationOverlays"
import { placingKey } from "@/features/pdf/annotations/annotationKeys"
import { MEASURE_VARIANTS } from "@/features/pdf/annotations/annotationTools.logic"
import { toolEnabled, type PdfTool } from "@/features/pdf/tools/registry"

// Home › Measure ▾: a distance (drag between two points; Shift snaps to 45°), a perimeter or an area (a click per
// vertex; a double click or Enter ends it). Measured at the page's real size, in inches or millimetres as the device's
// locale measures; the value is the annotation's text (a distance shows it on its line).

export const MEASURE_TOOL: PdfTool = {
	id: "annotations.measure",
	ribbon: { tab: "home", group: "annotate", order: 550 },
	labelKey: "previewPdfAnnotToolMeasure",
	icon: RulerIcon,
	toolClass: "annotate",
	actions: [],
	enabledWhen: policy => toolEnabled("annotate", policy),
	commands: ["annotations.measure"],
	variants: MEASURE_VARIANTS,
	onKey: placingKey,
	Overlay: MeasureOverlay
}
