import { GitCompareArrowsIcon } from "lucide-react"
import { ComparePanel } from "@/features/pdf/compare/comparePanel"
import { whileActive, type PdfTool } from "@/features/pdf/tools/registry"

// Tools › Compare (compare/comparePanel.tsx): the text differences from an earlier version of the file. It reads and
// changes nothing in the document, so only being online matters (the earlier version is read from Filen); a stopped
// editor leaves the viewer's document to compare.

export const COMPARE_TOOL: PdfTool = {
	id: "compare.versions",
	ribbon: { tab: "tools", group: "compare", order: 500 },
	labelKey: "previewPdfCompare",
	icon: GitCompareArrowsIcon,
	toolClass: "annotate",
	actions: [],
	enabledWhen: policy => (policy.online ? { enabled: true } : { enabled: false, reasonKey: "previewPdfToolOffline" }),
	commands: [],
	Panel: whileActive(ComparePanel)
}
