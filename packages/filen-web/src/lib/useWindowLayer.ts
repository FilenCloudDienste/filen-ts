import { useEffect, useEffectEvent, useRef } from "react"
import { pushWindowLayer, type WindowLayer, type WindowLayerSurface } from "@/lib/desktop"

// Declares a full-window layer for the window chrome while mounted with a surface (null = no layer). The layer keeps
// its stacking place when the surface changes; only opening and closing push and remove it. One call per full-window
// surface: a mode change (viewing to editing) goes through the surface argument, never a nested call, since a child and
// parent mounting in the same commit push in child-first effect order.
export function useWindowLayer(surface: WindowLayerSurface | null): void {
	const layer = useRef<WindowLayer | null>(null)
	const open = surface !== null
	const background = surface?.background
	const dark = surface?.dark
	const headerHeight = surface?.headerHeight
	const push = useEffectEvent(() => (surface === null ? null : pushWindowLayer(surface)))

	useEffect(() => {
		const pushed = push()

		if (pushed === null) {
			return
		}

		layer.current = pushed

		return () => {
			pushed.remove()
			layer.current = null
		}
	}, [open])

	useEffect(() => {
		if (background === undefined || dark === undefined) {
			return
		}

		layer.current?.update({ background, dark, headerHeight })
	}, [background, dark, headerHeight])
}
