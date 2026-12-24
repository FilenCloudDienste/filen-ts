import { CheckIcon, CircleIcon, SignatureIcon, TypeIcon, TypeOutlineIcon, XIcon, type LucideIcon } from "lucide-react"
import type { PdfToolClass } from "@filen/office/core/pdfedit"
import type { PdfCommandName } from "@filen/office/dom/pdfedit"
import {
	FillSignInitialsPanel,
	FillSignSignaturePanel,
	FillSignStartPanel,
	FillSignTextPanel,
	FillSignToolOverlay
} from "@/features/pdf/fillSign/fillSignPlacement"
import { toolEnabled, whileActive, type PdfTool } from "@/features/pdf/tools/registry"
import type { PreviewKey } from "@/lib/i18n"
import type { ActionDef } from "@/lib/keymap/registry"
import { pdfToolAction } from "@/features/pdf/lib/toolKeys"

// The Fill & Sign tab's placing tools: Add text, the check / cross / dot marks, and Sign (signature, initials). Each is
// a mode tool: its overlay (one for all, the mode from FILL_SIGN_MODES) makes every page shown a surface to place on
// (pointer or keyboard), its panel starts the editor (Add text's, a bar above the pages, also picks the face; Sign's
// asks for the signature first). Text and marks are annotations; a visual signature is the "visualSign" kind of change
// (a picture of a signature, never a certificate signature).

function fillSignTool(
	id: string,
	group: string,
	order: number,
	labelKey: PreviewKey,
	icon: LucideIcon,
	toolClass: PdfToolClass,
	command: PdfCommandName,
	Panel: NonNullable<PdfTool["Panel"]>,
	// Its letter on the page surface, if it has one.
	key?: ActionDef
): PdfTool {
	return {
		id,
		ribbon: { tab: "fillSign", group, order },
		labelKey,
		icon,
		toolClass,
		actions: key === undefined ? [] : [key],
		enabledWhen: policy => toolEnabled(toolClass, policy),
		commands: [command],
		Overlay: FillSignToolOverlay,
		// Its panel starts the editor (and Sign asks for the signature) when it mounts.
		Panel: whileActive(Panel)
	}
}

export const FILL_SIGN_TOOLS: readonly PdfTool[] = [
	{
		...fillSignTool("fillSign.text", "fill", 100, "previewPdfFillText", TypeIcon, "annotate", "fillSign.text", FillSignTextPanel),
		panelSlot: "top"
	},
	fillSignTool("fillSign.check", "fill", 110, "previewPdfFillCheck", CheckIcon, "annotate", "fillSign.mark", FillSignStartPanel),
	fillSignTool("fillSign.cross", "fill", 120, "previewPdfFillCross", XIcon, "annotate", "fillSign.mark", FillSignStartPanel),
	fillSignTool("fillSign.dot", "fill", 130, "previewPdfFillDot", CircleIcon, "annotate", "fillSign.mark", FillSignStartPanel),
	fillSignTool(
		"fillSign.signature",
		"sign",
		200,
		"previewPdfFillSignature",
		SignatureIcon,
		"visualSign",
		"fillSign.signature",
		FillSignSignaturePanel,
		pdfToolAction("pdf.tool.sign", "s", "preview:previewPdfKeyToolSign")
	),
	fillSignTool(
		"fillSign.initials",
		"sign",
		210,
		"previewPdfFillInitials",
		TypeOutlineIcon,
		"visualSign",
		"fillSign.signature",
		FillSignInitialsPanel
	)
]
