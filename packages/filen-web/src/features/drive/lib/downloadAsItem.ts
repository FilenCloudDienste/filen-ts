import { createContext, use } from "react"
import type { DriveItem } from "@/features/drive/lib/item"

// The file an editor's File menu acts on (Download as, Embedded files), given by its viewer.
export const DownloadAsItemContext = createContext<DriveItem | null>(null)

// The File menu's file; null outside a DownloadAsItemProvider.
export function useDownloadAsItem(): DriveItem | null {
	return use(DownloadAsItemContext)
}
