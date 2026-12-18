import type { DocxCommandLabels } from "@/features/preview/components/docxEditor.logic"

export const STYLES_LABELS: Required<DocxCommandLabels<"styles">> = {
	"style.apply": "previewDocxApplyStyle",
	"style.create": "previewDocxNewStyle",
	"style.modify": "previewDocxModifyStyle"
}
