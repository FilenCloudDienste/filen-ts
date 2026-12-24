import type { PdfVisualSignature } from "@filen/office/core/pdfedit/visualSignature"
import type { PdfEditSwap } from "@/features/pdf/session/swap"
import type { PdfCertificateSigning } from "@/features/pdf/signing/signing.logic"
import type { PdfToolContext, PdfToolKeyEvent } from "@/features/pdf/tools/registry"
import { pdfToolState } from "@/features/pdf/tools/toolState"

// How far Sign with certificate is, shared by its panel, its page overlays and its keys (signing/signingTool.tsx).

export const SIGN_CERTIFICATE_TOOL_ID = "sign.certificate"

export type SignPhase =
	| { readonly kind: "dialog" }
	// The visual signature is drawn first ("My signature" without a saved one).
	| { readonly kind: "drawing"; readonly signing: PdfCertificateSigning }
	| { readonly kind: "placing"; readonly signing: PdfCertificateSigning; readonly visual: PdfVisualSignature | null }
	// The signature placed on `page` (0-based) is written, in the viewer of `swap`. It outlives the panel: one mounted
	// again meanwhile (the reader reopened) shows it.
	| { readonly kind: "signing"; readonly swap: PdfEditSwap; readonly page: number }
	// Written or failed; the tool is ending.
	| { readonly kind: "ended" }

export const phaseState = pdfToolState<SignPhase>({ kind: "dialog" })

// Whether a signature is being written in the viewer of `swap`.
export function signingIn(phase: SignPhase, swap: PdfEditSwap): phase is Extract<SignPhase, { kind: "signing" }> {
	return phase.kind === "signing" && phase.swap === swap
}

// Escape on the pages while the signature is written: taken, so it neither ends the tool halfway nor closes the viewer.
export function signKey(event: PdfToolKeyEvent, context: PdfToolContext): boolean {
	return event.kind === "down" && event.key === "Escape" && signingIn(phaseState.get(), context.swap)
}
