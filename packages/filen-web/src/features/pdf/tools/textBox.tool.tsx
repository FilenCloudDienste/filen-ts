import { TypeIcon } from "lucide-react"
import { TextBoxOverlay } from "@/features/pdf/annotations/annotationOverlays"
import { placingKey } from "@/features/pdf/annotations/annotationKeys"
import { TEXT_BOX_VARIANTS } from "@/features/pdf/annotations/annotationTools.logic"
import { pdfToolAction } from "@/features/pdf/lib/toolKeys"
import { toolEnabled, type PdfTool } from "@/features/pdf/tools/registry"

// Home › Text box ▾ (T): drag, click or place from the keyboard (Enter), then type; Mod+Enter or a press outside ends
// the box, Escape drops it. Callout: press on the spot it points at and drag to where the box goes.

export const TEXT_BOX_TOOL: PdfTool = {
	id: "annotations.textBox",
	ribbon: { tab: "home", group: "annotate", order: 200 },
	labelKey: "previewPdfAnnotToolTextBox",
	icon: TypeIcon,
	toolClass: "annotate",
	actions: [pdfToolAction("annotations.textBox", "t", "preview:previewPdfKeyToolTextBox")],
	enabledWhen: policy => toolEnabled("annotate", policy),
	commands: ["annotations.textBox", "annotations.callout", "annotations.text", "annotations.delete"],
	variants: TEXT_BOX_VARIANTS,
	onKey: placingKey,
	Overlay: TextBoxOverlay
}
