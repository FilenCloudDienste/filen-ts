import type { DocxCommandLabels } from "@/features/preview/components/docxEditor.logic"

// Home > Paragraph's list menus offer them (docxListMenus.tsx).
export const LISTS_LABELS: Required<DocxCommandLabels<"lists">> = {
	"list.library": "previewDocxListLibrary",
	"list.define": "previewDocxDefineListAction",
	"list.restart": "previewDocxRestartNumbering",
	"list.continue": "previewDocxContinueNumbering"
}
