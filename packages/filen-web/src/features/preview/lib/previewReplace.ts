import { createContext, use } from "react"
import type { DriveItem } from "@/features/drive/lib/item"

// Makes a file and opens it in the preview in place of the one on screen, whose unsaved edits it does not carry
// (File ▸ New presentation, New document from template, a PDF's saved copy): the overlay asks about them first, as
// before close, previous and next, and runs `make` only once they may go; `make` opens what it made with `open`,
// whenever it is ready. `open` asks about edits made since, and does nothing once the file on screen is another one or a
// question is up. `make` calls `settled` when it is done, opened or not: edits discarded for a file that never opened are
// guarded again. Undefined outside an overlay.
export type PreviewReplaceMake = (open: (item: DriveItem) => void, settled: () => void) => void

export const PreviewReplaceContext = createContext<((make: PreviewReplaceMake) => void) | undefined>(undefined)

export function usePreviewReplace(): ((make: PreviewReplaceMake) => void) | undefined {
	return use(PreviewReplaceContext)
}
