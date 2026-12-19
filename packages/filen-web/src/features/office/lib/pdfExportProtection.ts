import { useSyncExternalStore } from "react"
import type { PdfProtection } from "@filen/office/core/pdfwrite"

// Encrypt with password beside an editor's PDF export: while it is on (this tab only, never stored), each export first
// asks for passwords and permissions in the one dialog mounted at the root (pdfProtectionDialog.tsx), since the menu
// that started it is closed by then. The passwords go with that export only; nothing here keeps them.

let encrypt = false
let asking: PdfProtectionAsk | null = null
const listeners = new Set<() => void>()

function publish(): void {
	for (const listener of listeners) listener()
}

function subscribe(listener: () => void): () => void {
	listeners.add(listener)

	return () => {
		listeners.delete(listener)
	}
}

function currentEncrypt(): boolean {
	return encrypt
}

export function usePdfEncrypt(): boolean {
	return useSyncExternalStore(subscribe, currentEncrypt, currentEncrypt)
}

export function setPdfEncrypt(next: boolean): void {
	if (next === encrypt) return

	encrypt = next
	publish()
}

export interface PdfProtectionAsk {
	// The dialog went: the protection chosen, or null (cancelled).
	readonly settle: (protection: PdfProtection | null) => void
}

export function currentPdfProtectionAsk(): PdfProtectionAsk | null {
	return asking
}

export function usePdfProtectionAsk(): PdfProtectionAsk | null {
	return useSyncExternalStore(subscribe, currentPdfProtectionAsk, currentPdfProtectionAsk)
}

// The protection an export starts with: undefined while Encrypt with password is off, else what the dialog chose, or
// null when it was cancelled (nothing is exported). An ask made while another shows cancels that one.
export function exportPdfProtection(): Promise<PdfProtection | null | undefined> {
	if (!encrypt) return Promise.resolve(undefined)

	asking?.settle(null)

	return new Promise(resolve => {
		const ask: PdfProtectionAsk = {
			settle: protection => {
				if (asking !== ask) return

				asking = null
				publish()
				resolve(protection)
			}
		}

		asking = ask
		publish()
	})
}
