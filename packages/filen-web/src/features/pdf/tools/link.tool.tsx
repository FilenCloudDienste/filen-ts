import { LinkIcon } from "lucide-react"
import { LinkOverlay, LinkPanel } from "@/features/pdf/links/linkTool"
import { toolEnabled, whileActive, type PdfTool } from "@/features/pdf/tools/registry"

// Tools › Link (links/linkTool.tsx): draw a link over part of a page, or change where an existing one goes (a web or
// email address, a page, a bookmark), move it or remove it. Links are annotations, as the signature policy and the
// author's restrictions see them.

export const LINK_TOOL: PdfTool = {
	id: "links.edit",
	ribbon: { tab: "tools", group: "link", order: 250 },
	labelKey: "previewPdfLinkTool",
	icon: LinkIcon,
	toolClass: "annotate",
	actions: [],
	enabledWhen: policy => toolEnabled("annotate", policy),
	commands: ["links.add", "links.set", "links.delete"],
	Overlay: LinkOverlay,
	Panel: whileActive(LinkPanel)
}
