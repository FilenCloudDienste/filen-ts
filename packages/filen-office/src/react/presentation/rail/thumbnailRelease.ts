import { useEffect, useEffectEvent } from "react"
import type { SlideRef } from "../../../core/presentation/model"

// A rail that unmounts asks for no thumbnails: the store stops drawing them and trims what it keeps to its budget. A
// rail mounted in the same commit asks for its own after this (React runs every effect cleanup first).
export function useThumbnailRelease(requestThumbnails: (refs: readonly SlideRef[], widthPx: number) => void): void {
	const release = useEffectEvent((): void => requestThumbnails([], 0))

	useEffect(() => () => release(), [])
}
