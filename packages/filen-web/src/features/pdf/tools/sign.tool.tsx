import { FileKeyIcon } from "lucide-react"
import { SignOverlay, SignPanel } from "@/features/pdf/signing/signingTool"
import { SIGN_CERTIFICATE_TOOL_ID, signKey } from "@/features/pdf/signing/signPhase"
import { toolEnabled, whileActive, type PdfTool } from "@/features/pdf/tools/registry"

// Protect › Sign with certificate (signing/signingTool.tsx; S is Fill & Sign's signature): the certificate dialog, then the signature placed on
// a page (dragged, with the keyboard, or an empty signature field) and signed as the last step of a save.

export const SIGN_CERTIFICATE_TOOL: PdfTool = {
	id: SIGN_CERTIFICATE_TOOL_ID,
	ribbon: { tab: "protect", group: "signatures", order: 300 },
	labelKey: "previewPdfSigningTool",
	icon: FileKeyIcon,
	toolClass: "sign",
	actions: [],
	enabledWhen: policy => toolEnabled("sign", policy),
	commands: ["sign.addField"],
	onKey: signKey,
	Overlay: SignOverlay,
	Panel: whileActive(SignPanel),
	panelSlot: "top"
}
