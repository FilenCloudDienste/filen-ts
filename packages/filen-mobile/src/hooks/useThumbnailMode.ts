import { useSyncExternalStore } from "react"
import thumbnailPolicy, { type ThumbnailMode } from "@/lib/thumbnailPolicy"

/** What thumbnails may be generated right now (lib/thumbnailPolicy.ts), re-rendering the caller only when that changes. */
export default function useThumbnailMode(): ThumbnailMode {
	return useSyncExternalStore(thumbnailPolicy.subscribe, thumbnailPolicy.getMode)
}
