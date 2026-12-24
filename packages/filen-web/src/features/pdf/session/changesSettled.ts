import type { PdfEditSwap } from "@/features/pdf/session/swap"
import type { PdfPagesController } from "@/features/pdf/pages/pagesController"

// Waits for the changes the editor runs now, so a save writes them. False when one of them takes as long as the user or
// an upload does (extracted pages open as a new document, a second PDF asking for its password, files being made): a
// save is refused then instead of waiting with it.
export function changesSettled(swap: PdfEditSwap, pages: PdfPagesController): Promise<boolean> {
	if (!swap.waiting()) return Promise.resolve(true)

	const { draft, password, progress } = pages.getSnapshot()

	if (draft !== null || password !== null || progress !== undefined) return Promise.resolve(false)

	return new Promise(resolve => {
		// Only a running insertion can still come to wait for the user.
		const unsubscribe = pages.subscribe(() => {
			if (pages.getSnapshot().password !== null) end(false)
		})
		const end = (ended: boolean): void => {
			unsubscribe()
			resolve(ended)
		}

		void swap.settled().then(() => {
			end(true)
		})
	})
}
