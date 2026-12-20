import { useSyncExternalStore } from "react"
import type { PdfFillFont } from "@filen/office/core/pdfedit/textFonts"
import type { PdfSignatureRole, PdfVisualSignature } from "@filen/office/core/pdfedit/visualSignature"

// The signature or initials chosen in the signature dialog and waiting to be placed on a page: set by the Sign tool's
// panel, read by its page overlays, dropped once placed or when the tool ends. One preview shows at a time. Also the
// face Fill in text types in, picked in its bar, kept while the page is open.

export interface FillSignChoice {
	readonly role: PdfSignatureRole
	readonly signature: PdfVisualSignature
}

let chosen: FillSignChoice | null = null
let textFont: PdfFillFont = "sans"
const listeners = new Set<() => void>()

function subscribe(listener: () => void): () => void {
	listeners.add(listener)

	return () => {
		listeners.delete(listener)
	}
}

// The choice now.
export function fillSignChoice(): FillSignChoice | null {
	return chosen
}

export function setFillSignChoice(next: FillSignChoice | null): void {
	if (chosen === next) return

	chosen = next

	for (const listener of listeners) listener()
}

export function useFillSignChoice(): FillSignChoice | null {
	return useSyncExternalStore(subscribe, fillSignChoice, fillSignChoice)
}

export function fillTextChoice(): PdfFillFont {
	return textFont
}

export function setFillTextChoice(next: PdfFillFont): void {
	if (textFont === next) return

	textFont = next

	for (const listener of listeners) listener()
}

export function useFillTextChoice(): PdfFillFont {
	return useSyncExternalStore(subscribe, fillTextChoice, fillTextChoice)
}
